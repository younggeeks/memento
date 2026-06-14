import {
    firstUserMessage,
    inFlightCalls,
    truncate,
    type Ledger,
} from "./ledger.js";
import type {Packet} from "./packet.js";

/**
 * The compiler's narrative half (spec §7.2): deterministic fields are
 * extracted, narrative fields are summarized. Summarizer is pluggable so an
 * LLM can write better prose later — Phase 0 ships a heuristic that needs no
 * network and no model, keeping `memento compile` fully offline.
 */

export interface Summary {
    objective: string;
    planSteps: Packet["plan"]["steps"];
    decisions: Packet["decisions"];
    next: string[];
    warnings: string[];
}

export interface Summarizer {
    readonly id: string;
    summarize(ledger: Ledger): Summary | Promise<Summary>;
}

export class HeuristicSummarizer implements Summarizer {
    readonly id = "heuristic";

    summarize(ledger: Ledger): Summary {
        const objective = truncate(
            firstUserMessage(ledger) ?? "(no user message captured in this session)",
            400,
        );

        const next: string[] = [];
        const warnings: string[] = [];

        // In-flight tool calls: the receiver must re-derive, never assume.
        for (const event of inFlightCalls(ledger)) {
            const what = [event.tool?.name, event.tool?.target].filter(Boolean).join(" ");
            warnings.push(
                `In-flight at capture (NOT applied — re-derive from the working tree): ${what}`,
            );
        }

        // Failures near the tail are usually the live problem.
        const failures = ledger.events.filter((event) => event.type === "tool.failed");
        const lastFailure = failures[failures.length - 1];

        if (lastFailure?.tool) {
            const what = [lastFailure.tool.name, lastFailure.tool.target].filter(Boolean).join(" ");
            next.push(`Investigate the last failure: ${what} — ${truncate(lastFailure.tool.outcome ?? "no output", 160)}`);
        }

        if (failures.length > 1) {
            warnings.push(`${failures.length} tool call(s) failed during this session — see ledger for details.`);
        }

        // The last assistant message is the best statement of "where we were".
        const assistantMessages = ledger.events.filter((event) => event.type === "message.assistant");
        const lastAssistant = assistantMessages[assistantMessages.length - 1];

        if (lastAssistant?.content) {
            next.push(`Pick up from the previous agent's last status: "${truncate(lastAssistant.content, 220)}"`);
        }

        const compactions = ledger.events.filter((event) => event.type === "compaction");

        if (compactions.length > 0) {
            warnings.push(
                `Session was compacted ${compactions.length} time(s); early detail lives only in the source transcript.`,
            );
        }

        next.push("Verify workspace state against the packet (memento verify) before editing anything.");

        return {
            objective,
            planSteps: [],
            decisions: [],
            next,
            warnings,
        };
    }
}

export interface LlmSummarizerOptions {
    provider?: "openai" | "anthropic";
    apiKey?: string;
    model?: string;
    baseURL?: string;
}

export class LlmSummarizer implements Summarizer {
    readonly id = "llm";
    private options: LlmSummarizerOptions;

    constructor(options: LlmSummarizerOptions = {}) {
        this.options = options;
    }

    async summarize(ledger: Ledger): Promise<Summary> {
        const provider = this.options.provider ??
            (process.env.ANTHROPIC_API_KEY ? "anthropic" : "openai");
        const apiKey = this.options.apiKey ??
            (provider === "anthropic" ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY);
        const model = this.options.model ??
            (provider === "anthropic" ? "claude-3-5-haiku-latest" : "gpt-4o-mini");

        if (!apiKey) {
            return new HeuristicSummarizer().summarize(ledger);
        }

        const eventsText = formatLedgerForPrompt(ledger);
        const prompt = `You are compiling a Continuation Packet from an agent session ledger.
Analyze the chronological events below and extract:
1. The overall task objective (concise).
2. The current plan steps, their numbers, descriptions, and statuses (done, in_progress, pending). Note any progress or details.
3. Key decisions made during the session (what was decided, why, and a reference line or tool/event context).
4. The immediate next steps to continue this task.
5. Critical warnings or constraints.

Output a valid JSON object matching this schema exactly (do not output any other text or markdown wrappers):
{
  "objective": "overall objective",
  "planSteps": [
    { "n": 1, "desc": "Step description", "status": "done" | "in_progress" | "pending", "note": "optional details" }
  ],
  "decisions": [
    { "what": "decision description", "why": "rationale for decision", "ref": "optional reference context" }
  ],
  "next": ["next step 1", "next step 2"],
  "warnings": ["warning 1"]
}

Ledger Events:
${eventsText}`;

        try {
            let jsonText = "";

            if (provider === "anthropic") {
                const baseURL = this.options.baseURL ?? "https://api.anthropic.com";
                const res = await fetch(`${baseURL}/v1/messages`, {
                    method: "POST",
                    headers: {
                        "x-api-key": apiKey,
                        "anthropic-version": "2023-06-01",
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model,
                        max_tokens: 4000,
                        messages: [{role: "user", content: prompt}],
                    }),
                });

                if (!res.ok) {
                    throw new Error(`Anthropic API returned status ${res.status}`);
                }

                const data = await res.json() as any;
                const text = data?.content?.[0]?.text as string;
                jsonText = extractJson(text || "");
            } else {
                const baseURL = this.options.baseURL ?? "https://api.openai.com/v1";
                const res = await fetch(`${baseURL}/chat/completions`, {
                    method: "POST",
                    headers: {
                        "Authorization": `Bearer ${apiKey}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model,
                        messages: [{role: "user", content: prompt}],
                        response_format: {type: "json_object"},
                    }),
                });

                if (!res.ok) {
                    throw new Error(`OpenAI API returned status ${res.status}`);
                }

                const data = await res.json() as any;
                const text = data?.choices?.[0]?.message?.content as string;
                jsonText = text || "";
            }

            const parsed = JSON.parse(jsonText) as Partial<Summary>;
            
            return {
                objective: parsed.objective || new HeuristicSummarizer().summarize(ledger).objective,
                planSteps: Array.isArray(parsed.planSteps) ? parsed.planSteps : [],
                decisions: Array.isArray(parsed.decisions) ? parsed.decisions : [],
                next: Array.isArray(parsed.next) ? parsed.next.map(String) : new HeuristicSummarizer().summarize(ledger).next,
                warnings: Array.isArray(parsed.warnings) ? parsed.warnings.map(String) : new HeuristicSummarizer().summarize(ledger).warnings,
            };
        } catch {
            return new HeuristicSummarizer().summarize(ledger);
        }
    }
}

function formatLedgerForPrompt(ledger: Ledger): string {
    return ledger.events.map((e) => {
        const at = e.at ? ` [${e.at}]` : "";
        let detail = "";
        if (e.type === "message.user" || e.type === "message.assistant" || e.type === "task.started") {
            detail = `: ${e.content}`;
        } else if (e.type === "tool.called" && e.tool) {
            detail = `: ${e.tool.name}(${JSON.stringify(e.tool.input ?? {})})`;
        } else if ((e.type === "tool.completed" || e.type === "tool.failed") && e.tool) {
            detail = `: ${e.tool.name} -> ${e.tool.outcome}`;
        }
        return `[${e.seq}] ${e.type}${at}${detail}`;
    }).join("\n");
}

function extractJson(text: string): string {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end !== -1 && end > start) {
        return text.substring(start, end + 1);
    }
    return text;
}
