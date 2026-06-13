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
 * network and no model, keeping `baton compile` fully offline.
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

        next.push("Verify workspace state against the packet (baton verify) before editing anything.");

        return {
            objective,
            planSteps: [],
            decisions: [],
            next,
            warnings,
        };
    }
}
