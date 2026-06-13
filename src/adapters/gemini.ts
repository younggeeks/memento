import {readdirSync, readFileSync, statSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import type {Ledger, LedgerEvent, LedgerToolInfo} from "../ledger.js";
import {truncate, cleanUserMessage} from "../ledger.js";
import {extractTarget} from "./claude-code.js";

/**
 * Gemini CLI adapter: normalizes a /chat-save checkpoint
 * (~/.gemini/tmp/<project_hash>/chats/checkpoint-<tag>.json) into a ledger.
 *
 * Format (GenAI Content array — research-derived, NOT yet validated against
 * a real local file; none existed on the dev machine):
 *   [{role: "user"|"model", parts: [{text} | {functionCall: {name, args}}
 *     | {functionResponse: {name, response}}]}]
 *
 * Caveats vs the other adapters:
 *  - No call ids: functionResponse is correlated to the oldest unmatched
 *    functionCall with the same name (synthetic callIds by arrival order).
 *  - No cwd in the format: workspace-scoped auto-discovery is impossible
 *    (the project-hash derivation is undocumented), so discovery returns the
 *    newest checkpoint across ALL projects — prefer --transcript here.
 */

const OUTCOME_MAX = 400;
const MESSAGE_MAX = 2000;

interface GeminiPart {
    text?: string;
    functionCall?: {name?: string; args?: unknown};
    functionResponse?: {name?: string; response?: unknown};
}

interface GeminiContent {
    role?: string;
    parts?: GeminiPart[];
}

export function parseGeminiCheckpoint(json: string, sourcePath?: string): Ledger {
    const events: LedgerEvent[] = [];
    let seq = 0;
    let sawUserMessage = false;
    let callCounter = 0;
    // name → queue of unmatched synthetic callIds, oldest first.
    const pendingByName = new Map<string, string[]>();

    const push = (event: Omit<LedgerEvent, "seq">): void => {
        events.push({...event, seq: seq++});
    };

    let contents: GeminiContent[];

    try {
        const parsed = JSON.parse(json) as unknown;
        contents = Array.isArray(parsed)
            ? parsed as GeminiContent[]
            // Some versions wrap the array: {history: [...]} / {messages: [...]}
            : (parsed as Record<string, GeminiContent[]>).history
                ?? (parsed as Record<string, GeminiContent[]>).messages
                ?? [];
    } catch {
        contents = [];
    }

    for (const content of contents) {
        if (!content || !Array.isArray(content.parts)) {
            continue;
        }

        const role = content.role === "model" ? "model" : "user";

        for (const part of content.parts) {
            if (typeof part?.text === "string" && part.text.trim()) {
                if (role === "user") {
                    const cleanedText = cleanUserMessage(part.text);
                    if (cleanedText) {
                        if (!sawUserMessage) {
                            sawUserMessage = true;
                            push({type: "task.started", content: truncate(cleanedText, MESSAGE_MAX)});
                        }

                        push({type: "message.user", content: truncate(cleanedText, MESSAGE_MAX)});
                    }
                } else {
                    push({type: "message.assistant", content: truncate(part.text, MESSAGE_MAX)});
                }

                continue;
            }

            if (part?.functionCall?.name) {
                const callId = `gem_${callCounter++}`;
                const queue = pendingByName.get(part.functionCall.name) ?? [];
                queue.push(callId);
                pendingByName.set(part.functionCall.name, queue);

                const tool: LedgerToolInfo = {
                    name: part.functionCall.name,
                    callId,
                    ...(part.functionCall.args !== undefined ? {input: part.functionCall.args} : {}),
                    ...(extractTarget(part.functionCall.args)
                        ? {target: extractTarget(part.functionCall.args)}
                        : {}),
                };
                push({type: "tool.called", tool});
                continue;
            }

            if (part?.functionResponse?.name) {
                const name = part.functionResponse.name;
                const callId = pendingByName.get(name)?.shift();
                const {outcome, isError} = describeResponse(part.functionResponse.response);

                const tool: LedgerToolInfo = {
                    name,
                    outcome,
                    isError,
                    ...(callId ? {callId} : {}),
                };
                push({type: isError ? "tool.failed" : "tool.completed", tool});
            }
        }
    }

    return {
        sessionId: sourcePath ? basenameNoExt(sourcePath) : "unknown",
        agent: "gemini-cli",
        ...(sourcePath ? {sourcePath} : {}),
        events,
    };
}

function describeResponse(response: unknown): {outcome: string; isError: boolean} {
    if (response === null || response === undefined) {
        return {outcome: "(no output)", isError: false};
    }

    if (typeof response === "string") {
        return {outcome: truncate(response, OUTCOME_MAX), isError: false};
    }

    const record = response as Record<string, unknown>;
    const isError = record.error !== undefined && record.error !== null;
    const body = record.output ?? record.content ?? record.error ?? response;
    const text = typeof body === "string" ? body : JSON.stringify(body);

    return {outcome: truncate(text, OUTCOME_MAX), isError};
}

function basenameNoExt(path: string): string {
    const base = path.split("/").pop() ?? path;
    return base.replace(/\.json$/, "");
}

/**
 * Newest checkpoint across ALL Gemini projects. The checkpoint format
 * carries no cwd and the project-hash derivation is undocumented, so this
 * cannot be workspace-scoped — pass an explicit --transcript when precision
 * matters.
 */
export function latestGeminiCheckpoint(home: string = homedir()): string | undefined {
    const root = join(home, ".gemini", "tmp");
    const candidates: Array<{path: string; mtime: number}> = [];

    let hashes: string[];

    try {
        hashes = readdirSync(root);
    } catch {
        return undefined;
    }

    for (const hash of hashes) {
        for (const dir of [join(root, hash, "chats"), join(root, hash)]) {
            let entries: string[];

            try {
                entries = readdirSync(dir);
            } catch {
                continue;
            }

            for (const name of entries) {
                if (!name.endsWith(".json")) {
                    continue;
                }

                const full = join(dir, name);

                try {
                    const stat = statSync(full);

                    if (stat.isFile()) {
                        candidates.push({path: full, mtime: stat.mtimeMs});
                    }
                } catch {
                    continue;
                }
            }
        }
    }

    candidates.sort((a, b) => b.mtime - a.mtime);
    return candidates[0]?.path;
}

export function loadGeminiLedger(checkpointPath: string): Ledger {
    return parseGeminiCheckpoint(readFileSync(checkpointPath, "utf8"), checkpointPath);
}
