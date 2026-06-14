import {readdirSync, readFileSync, statSync} from "node:fs";
import {homedir} from "node:os";
import {join, resolve} from "node:path";
import type {Ledger, LedgerEvent, LedgerToolInfo} from "../ledger.js";
import {truncate, cleanUserMessage} from "../ledger.js";

/**
 * Claude Code adapter: normalizes a transcript JSONL
 * (~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl) into a Memento ledger.
 *
 * The transcript event-type enum is OPEN — Anthropic adds line types across
 * versions — so this parser is deliberately lenient: unknown line types and
 * malformed lines are skipped, never thrown on. Losing one exotic event is
 * fine; losing the handoff is not.
 */

const OUTCOME_MAX = 400;
const MESSAGE_MAX = 2000;

interface TranscriptLine {
    type?: string;
    uuid?: string;
    timestamp?: string;
    sessionId?: string;
    cwd?: string;
    gitBranch?: string;
    isCompactSummary?: boolean;
    summary?: string;
    message?: {
        role?: string;
        content?: unknown;
    };
}

export function parseClaudeTranscript(jsonl: string, sourcePath?: string): Ledger {
    const events: LedgerEvent[] = [];
    let sessionId = "unknown";
    let cwd: string | undefined;
    let gitBranch: string | undefined;
    let seq = 0;
    let sawUserMessage = false;

    const push = (event: Omit<LedgerEvent, "seq">): void => {
        events.push({...event, seq: seq++});
    };

    for (const raw of jsonl.split("\n")) {
        const trimmed = raw.trim();

        if (!trimmed) {
            continue;
        }

        let line: TranscriptLine;

        try {
            line = JSON.parse(trimmed) as TranscriptLine;
        } catch {
            continue;
        }

        if (line.sessionId && sessionId === "unknown") {
            sessionId = line.sessionId;
        }

        cwd = cwd ?? line.cwd;
        gitBranch = gitBranch ?? line.gitBranch;
        const at = line.timestamp;

        if (line.type === "summary" || line.isCompactSummary) {
            const content = line.summary ?? textFromContent(line.message?.content);

            if (content) {
                push({type: "compaction", content: truncate(content, MESSAGE_MAX), ...(at ? {at} : {})});
            }

            continue;
        }

        if (line.type === "user") {
            for (const event of userEvents(line.message?.content)) {
                if (event.type === "message.user" && !sawUserMessage) {
                    sawUserMessage = true;
                    push({type: "task.started", ...(event.content ? {content: event.content} : {}), ...(at ? {at} : {})});
                }

                push({...event, ...(at ? {at} : {})});
            }

            continue;
        }

        if (line.type === "assistant") {
            for (const event of assistantEvents(line.message?.content)) {
                push({...event, ...(at ? {at} : {})});
            }
        }

        // Unknown types: skipped by design.
    }

    return {
        sessionId,
        agent: "claude-code",
        ...(sourcePath ? {sourcePath} : {}),
        ...(cwd ? {cwd} : {}),
        ...(gitBranch ? {gitBranch} : {}),
        events,
    };
}

type PartialEvent = Omit<LedgerEvent, "seq" | "at">;

function userEvents(content: unknown): PartialEvent[] {
    if (typeof content === "string") {
        const text = cleanUserMessage(content);
        return text ? [{type: "message.user", content: truncate(text, MESSAGE_MAX)}] : [];
    }

    if (!Array.isArray(content)) {
        return [];
    }

    const out: PartialEvent[] = [];

    for (const block of content as Array<Record<string, unknown>>) {
        if (block?.type === "tool_result") {
            const outcome = truncate(textFromContent(block.content) ?? "(no output)", OUTCOME_MAX);
            const isError = block.is_error === true;
            const tool: LedgerToolInfo = {
                name: "(pending-match)",
                outcome,
                isError,
                ...(typeof block.tool_use_id === "string" ? {callId: block.tool_use_id} : {}),
            };
            out.push({type: isError ? "tool.failed" : "tool.completed", tool});
        } else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
            const cleanedText = cleanUserMessage(block.text);
            if (cleanedText) {
                out.push({type: "message.user", content: truncate(cleanedText, MESSAGE_MAX)});
            }
        }
    }

    return out;
}

function assistantEvents(content: unknown): PartialEvent[] {
    if (!Array.isArray(content)) {
        return [];
    }

    const out: PartialEvent[] = [];
    const texts: string[] = [];

    for (const block of content as Array<Record<string, unknown>>) {
        if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
            texts.push(block.text);
        } else if (block?.type === "tool_use" && typeof block.name === "string") {
            const input = block.input;
            const tool: LedgerToolInfo = {
                name: block.name,
                input,
                ...(typeof block.id === "string" ? {callId: block.id} : {}),
                ...(extractTarget(input) ? {target: extractTarget(input)} : {}),
            };
            out.push({type: "tool.called", tool});
        }
        // "thinking" blocks are intentionally dropped: internal reasoning is
        // not part of the portable execution state.
    }

    if (texts.length > 0) {
        out.unshift({type: "message.assistant", content: truncate(texts.join("\n"), MESSAGE_MAX)});
    }

    return out;
}

/** The one human-meaningful argument: path, command, url, pattern… (shared across adapters) */
export function extractTarget(input: unknown): string | undefined {
    if (input === null || typeof input !== "object") {
        return undefined;
    }

    const record = input as Record<string, unknown>;

    for (const key of ["file_path", "path", "command", "cmd", "url", "pattern", "query", "notebook_path"]) {
        const value = record[key];

        if (typeof value === "string" && value.trim()) {
            return truncate(value, 160);
        }
    }

    return undefined;
}

function textFromContent(content: unknown): string | undefined {
    if (typeof content === "string") {
        return content;
    }

    if (Array.isArray(content)) {
        const texts = (content as Array<Record<string, unknown>>)
            .filter((block) => block?.type === "text" && typeof block.text === "string")
            .map((block) => block.text as string);

        return texts.length > 0 ? texts.join("\n") : undefined;
    }

    return undefined;
}

/**
 * Resolve the matching tool name onto tool.completed/failed events by callId.
 * Transcripts carry the name only on tool_use; results reference the id.
 */
export function resolveToolNames(ledger: Ledger): Ledger {
    const nameById = new Map<string, {name: string; target?: string}>();

    for (const event of ledger.events) {
        if (event.type === "tool.called" && event.tool?.callId) {
            nameById.set(event.tool.callId, {
                name: event.tool.name,
                ...(event.tool.target ? {target: event.tool.target} : {}),
            });
        }
    }

    const events = ledger.events.map((event) => {
        if ((event.type === "tool.completed" || event.type === "tool.failed") && event.tool?.callId) {
            const match = nameById.get(event.tool.callId);

            if (match) {
                return {
                    ...event,
                    tool: {...event.tool, name: match.name, ...(match.target ? {target: match.target} : {})},
                };
            }
        }

        return event;
    });

    return {...ledger, events};
}

/** ~/.claude/projects/<encoded-cwd>: every non [a-zA-Z0-9-] char becomes "-". */
export function claudeProjectDir(workspaceDir: string, home: string = homedir()): string {
    const encoded = resolve(workspaceDir).replace(/[^a-zA-Z0-9-]/g, "-");
    return join(home, ".claude", "projects", encoded);
}

/** Newest transcript JSONL for a workspace, or undefined when none exists. */
export function latestClaudeTranscript(
    workspaceDir: string,
    home: string = homedir(),
): string | undefined {
    const dir = claudeProjectDir(workspaceDir, home);

    let entries: string[];

    try {
        entries = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
    } catch {
        return undefined;
    }

    const newest = entries
        .map((name) => ({name, mtime: statSync(join(dir, name)).mtimeMs}))
        .sort((a, b) => b.mtime - a.mtime)[0];

    return newest ? join(dir, newest.name) : undefined;
}

export function loadClaudeLedger(transcriptPath: string): Ledger {
    const jsonl = readFileSync(transcriptPath, "utf8");
    return resolveToolNames(parseClaudeTranscript(jsonl, transcriptPath));
}
