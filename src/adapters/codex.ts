import {readdirSync, readFileSync, statSync} from "node:fs";
import {homedir} from "node:os";
import {join, resolve} from "node:path";
import type {Ledger, LedgerEvent, LedgerToolInfo} from "../ledger.js";
import {truncate, cleanUserMessage} from "../ledger.js";
import {extractTarget} from "./claude-code.js";

/**
 * Codex CLI adapter: normalizes a rollout JSONL
 * (~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl) into a Memento ledger.
 *
 * Field names validated against REAL local rollouts (cli 0.104.x, 2026):
 *   line            = {timestamp, type, payload}
 *   session_meta    → payload.{id, cwd, ...}
 *   event_msg       → payload.type: user_message | agent_message | token_count
 *                     | agent_reasoning | task_started ... ({message} on the
 *                     first two)
 *   response_item   → payload.type: function_call {name, arguments: JSON
 *                     STRING, call_id} | function_call_output {call_id,
 *                     output} | message | reasoning
 *   compacted       → payload.{message}
 *
 * Messages are taken from event_msg only (response_item "message" duplicates
 * them and also carries developer/system context). Like the Claude adapter,
 * unknown types are skipped, never fatal — the enum is open across versions.
 */

const OUTCOME_MAX = 400;
const MESSAGE_MAX = 2000;
const EXIT_CODE_PATTERN = /(?:Process exited with code|exited with code|exit code[:=]?)\s+(\d+)/i;

interface RolloutLine {
    timestamp?: string;
    type?: string;
    payload?: Record<string, unknown>;
}

export function parseCodexRollout(jsonl: string, sourcePath?: string): Ledger {
    const events: LedgerEvent[] = [];
    let sessionId = "unknown";
    let cwd: string | undefined;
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

        let line: RolloutLine;

        try {
            line = JSON.parse(trimmed) as RolloutLine;
        } catch {
            continue;
        }

        const payload = line.payload;

        if (!payload || typeof payload !== "object") {
            continue;
        }

        const at = line.timestamp;

        if (line.type === "session_meta") {
            if (typeof payload.id === "string" && sessionId === "unknown") {
                sessionId = payload.id;
            }

            if (typeof payload.cwd === "string") {
                cwd = cwd ?? payload.cwd;
            }

            continue;
        }

        if (line.type === "compacted") {
            const message = typeof payload.message === "string" ? payload.message : undefined;

            if (message) {
                push({type: "compaction", content: truncate(message, MESSAGE_MAX), ...(at ? {at} : {})});
            }

            continue;
        }

        if (line.type === "event_msg") {
            const kind = payload.type;
            const message = typeof payload.message === "string" ? payload.message : undefined;

            if (kind === "user_message" && message) {
                const cleanedText = cleanUserMessage(message);
                if (cleanedText) {
                    if (!sawUserMessage) {
                        sawUserMessage = true;
                        push({type: "task.started", content: truncate(cleanedText, MESSAGE_MAX), ...(at ? {at} : {})});
                    }

                    push({type: "message.user", content: truncate(cleanedText, MESSAGE_MAX), ...(at ? {at} : {})});
                }
            } else if (kind === "agent_message" && message) {
                push({type: "message.assistant", content: truncate(message, MESSAGE_MAX), ...(at ? {at} : {})});
            }

            // token_count / agent_reasoning / task_started etc.: skipped.
            continue;
        }

        if (line.type === "response_item") {
            const kind = payload.type;

            if (kind === "function_call" && typeof payload.name === "string") {
                const input = parseArguments(payload.arguments);
                const tool: LedgerToolInfo = {
                    name: payload.name,
                    ...(input !== undefined ? {input} : {}),
                    ...(typeof payload.call_id === "string" ? {callId: payload.call_id} : {}),
                    ...(extractTarget(input) ? {target: extractTarget(input)} : {}),
                };
                push({type: "tool.called", tool, ...(at ? {at} : {})});
            } else if (kind === "function_call_output") {
                const output = outputText(payload.output);
                const exitMatch = EXIT_CODE_PATTERN.exec(output);
                const isError = exitMatch ? exitMatch[1] !== "0" : false;
                const tool: LedgerToolInfo = {
                    name: "(pending-match)",
                    outcome: truncate(output || "(no output)", OUTCOME_MAX),
                    isError,
                    ...(typeof payload.call_id === "string" ? {callId: payload.call_id} : {}),
                };
                push({type: isError ? "tool.failed" : "tool.completed", tool, ...(at ? {at} : {})});
            }

            // "message" (covered by event_msg) and "reasoning": skipped.
        }
    }

    return {
        sessionId,
        agent: "codex",
        ...(sourcePath ? {sourcePath} : {}),
        ...(cwd ? {cwd} : {}),
        events,
    };
}

/** function_call.arguments is a JSON STRING in rollouts; be lenient anyway. */
function parseArguments(value: unknown): unknown {
    if (typeof value !== "string") {
        return value ?? undefined;
    }

    try {
        return JSON.parse(value);
    } catch {
        return {raw: value};
    }
}

function outputText(value: unknown): string {
    if (typeof value === "string") {
        return value;
    }

    if (value !== null && typeof value === "object") {
        const record = value as Record<string, unknown>;

        if (typeof record.output === "string") {
            return record.output;
        }

        if (typeof record.content === "string") {
            return record.content;
        }

        return JSON.stringify(value);
    }

    return "";
}

/** Resolve tool names onto outputs by call_id (names only ride function_call). */
export function resolveCodexToolNames(ledger: Ledger): Ledger {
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

const DISCOVERY_SCAN_LIMIT = 60;

/**
 * Newest rollout whose session_meta.cwd matches the workspace. Rollouts for
 * ALL projects live in one date-partitioned tree, so we scan the most recent
 * files and read only their first line(s) to match cwd. Compressed (.zst)
 * cold files are skipped — recent sessions are always plain JSONL.
 */
export function latestCodexRollout(
    workspaceDir: string,
    home: string = homedir(),
): string | undefined {
    const root = join(home, ".codex", "sessions");
    const target = resolve(workspaceDir);
    const candidates: Array<{path: string; mtime: number}> = [];

    const walk = (dir: string): void => {
        let entries: string[];

        try {
            entries = readdirSync(dir);
        } catch {
            return;
        }

        for (const name of entries) {
            const full = join(dir, name);

            try {
                const stat = statSync(full);

                if (stat.isDirectory()) {
                    walk(full);
                } else if (name.startsWith("rollout-") && name.endsWith(".jsonl")) {
                    candidates.push({path: full, mtime: stat.mtimeMs});
                }
            } catch {
                continue;
            }
        }
    };

    walk(root);
    candidates.sort((a, b) => b.mtime - a.mtime);

    for (const candidate of candidates.slice(0, DISCOVERY_SCAN_LIMIT)) {
        if (rolloutCwd(candidate.path) === target) {
            return candidate.path;
        }
    }

    return undefined;
}

/** Read just the head of a rollout to find its session_meta.cwd. */
function rolloutCwd(path: string): string | undefined {
    let head: string;

    try {
        head = readFileSync(path, "utf8").slice(0, 16384);
    } catch {
        return undefined;
    }

    for (const raw of head.split("\n").slice(0, 5)) {
        try {
            const line = JSON.parse(raw) as RolloutLine;

            if (line.type === "session_meta" && typeof line.payload?.cwd === "string") {
                return resolve(line.payload.cwd);
            }
        } catch {
            continue;
        }
    }

    return undefined;
}

export function loadCodexLedger(rolloutPath: string): Ledger {
    const jsonl = readFileSync(rolloutPath, "utf8");
    return resolveCodexToolNames(parseCodexRollout(jsonl, rolloutPath));
}
