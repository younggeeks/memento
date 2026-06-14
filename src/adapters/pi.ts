import {readdirSync, readFileSync, statSync} from "node:fs";
import {homedir} from "node:os";
import {basename, join} from "node:path";
import {type Ledger, type LedgerEvent, truncate} from "../ledger.js";

const MESSAGE_MAX = 4000;
const DISCOVERY_SCAN_LIMIT = 50;

/**
 * Pi (github.com/earendil-works/pi) persists a session as JSONL of SessionEntry
 * objects. Message entries are `{ type: "message", message: Message }` where a
 * Message is one of:
 *   - { role: "user",       content: string | Part[] }
 *   - { role: "assistant",  content: Part[] }   (text, thinking, and toolCall parts)
 *   - { role: "toolResult", toolCallId, content: Part[] }
 * Text parts are `{ type: "text", text }`; tool calls are parts on the assistant
 * message carrying a name + arguments + id.
 */

function partsToText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter((p) => p && typeof p === "object" && typeof (p as {text?: unknown}).text === "string")
        .map((p) => (p as {text: string}).text)
        .join("\n")
        .trim();
}

function isToolCallPart(part: unknown): part is {type: string; id?: string; name?: string; arguments?: unknown; input?: unknown} {
    if (!part || typeof part !== "object") return false;
    const p = part as {type?: unknown; name?: unknown};
    return (p.type === "toolCall" || p.type === "tool_call" || p.type === "tool-call") && typeof p.name === "string";
}

export function parsePiSession(jsonl: string, sourcePath?: string): Ledger {
    const events: LedgerEvent[] = [];
    let seq = 0;
    const push = (event: Omit<LedgerEvent, "seq">): void => {
        events.push({...event, seq: seq++});
    };

    let sessionId = sourcePath ? basename(sourcePath).replace(/\.jsonl$/, "") : "pi-session";
    let cwd: string | undefined;
    let sawUser = false;

    for (const line of jsonl.split("\n")) {
        const t = line.trim();
        if (!t) continue;
        let entry: {type?: string; message?: {role?: string; content?: unknown; toolCallId?: string}; sessionId?: string; cwd?: string; timestamp?: string};
        try {
            entry = JSON.parse(t);
        } catch {
            continue;
        }

        if (typeof entry.sessionId === "string") sessionId = entry.sessionId;
        if (typeof entry.cwd === "string") cwd = entry.cwd;
        if (entry.type !== "message" || !entry.message) continue;

        const msg = entry.message;
        const at = typeof entry.timestamp === "string" ? {at: entry.timestamp} : {};

        if (msg.role === "user") {
            const text = partsToText(msg.content);
            if (!text) continue;
            if (!sawUser) {
                push({type: "task.started", content: truncate(text, MESSAGE_MAX), ...at});
                sawUser = true;
            } else {
                push({type: "message.user", content: truncate(text, MESSAGE_MAX), ...at});
            }
        } else if (msg.role === "assistant") {
            const parts = Array.isArray(msg.content) ? msg.content : [];
            const text = partsToText(parts);
            if (text) push({type: "message.assistant", content: truncate(text, MESSAGE_MAX), ...at});
            for (const part of parts) {
                if (isToolCallPart(part)) {
                    push({
                        type: "tool.called",
                        tool: {
                            name: part.name ?? "tool",
                            ...(part.id ? {callId: part.id} : {}),
                            input: part.arguments ?? part.input,
                        },
                        ...at,
                    });
                }
            }
        } else if (msg.role === "toolResult") {
            const outcome = partsToText(msg.content);
            push({
                type: "tool.completed",
                tool: {name: "", ...(msg.toolCallId ? {callId: msg.toolCallId} : {}), outcome: truncate(outcome, MESSAGE_MAX)},
                ...at,
            });
        }
    }

    return {
        sessionId,
        agent: "pi",
        ...(sourcePath ? {sourcePath} : {}),
        ...(cwd ? {cwd} : {}),
        events,
    };
}

/** Fill tool.completed names from the tool.called that shares its callId. */
export function resolvePiToolNames(ledger: Ledger): Ledger {
    const nameById = new Map<string, string>();
    for (const event of ledger.events) {
        if (event.type === "tool.called" && event.tool?.callId) {
            nameById.set(event.tool.callId, event.tool.name);
        }
    }
    for (const event of ledger.events) {
        if (event.type === "tool.completed" && event.tool && !event.tool.name && event.tool.callId) {
            const name = nameById.get(event.tool.callId);
            if (name) event.tool.name = name;
        }
    }
    return ledger;
}

function piSessionsDir(home: string): string {
    const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent");
    return join(agentDir, "sessions");
}

export function latestPiSession(workspaceDir: string, home: string = homedir()): string | undefined {
    const dir = piSessionsDir(home);
    let entries: string[];
    try {
        entries = readdirSync(dir);
    } catch {
        return undefined;
    }

    const candidates = entries
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => {
            const full = join(dir, f);
            try {
                return {path: full, mtime: statSync(full).mtimeMs};
            } catch {
                return undefined;
            }
        })
        .filter((c): c is {path: string; mtime: number} => c !== undefined)
        .sort((a, b) => b.mtime - a.mtime);

    // Prefer a session whose recorded cwd matches the workspace; else newest.
    for (const candidate of candidates.slice(0, DISCOVERY_SCAN_LIMIT)) {
        const ledger = parsePiSession(readFileSafe(candidate.path), candidate.path);
        if (ledger.cwd && ledger.cwd === workspaceDir) return candidate.path;
    }
    return candidates[0]?.path;
}

function readFileSafe(path: string): string {
    try {
        return readFileSync(path, "utf8");
    } catch {
        return "";
    }
}

export function loadPiLedger(sessionPath: string): Ledger {
    return resolvePiToolNames(parsePiSession(readFileSync(sessionPath, "utf8"), sessionPath));
}
