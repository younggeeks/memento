import {readdirSync, statSync} from "node:fs";
import {createRequire} from "node:module";
import {homedir} from "node:os";
import {join, resolve} from "node:path";
import type {Ledger, LedgerEvent, LedgerToolInfo} from "../ledger.js";
import {truncate} from "../ledger.js";
import {extractTarget} from "./claude-code.js";

/**
 * Google Antigravity adapter: normalizes an agent conversation
 * (~/.gemini/antigravity/conversations/<uuid>.db, SQLite) into a ledger.
 *
 * The step payloads are protobuf blobs with NO published schema, so this
 * adapter is best-effort by construction: a generic wire-format walker
 * extracts leaf strings, and the `steps.step_type` COLUMN (not the blob)
 * classifies each step. The step_type map below was derived empirically
 * from real local conversations (Antigravity 2026.x):
 *
 *   14  user message            15  model/assistant step
 *   5   file write/replace      7   grep_search        8  view file
 *   9   list_dir                21  run_command (args carry Cwd!)
 *   31  read_url_content        33  search_web         132 manage_task
 *   17  model error             98  injected conversation history
 *   101 inter-agent messages    138 ask_question
 *
 * Tool steps embed a JSON args object (toolAction/toolSummary keys) followed
 * by output text — one step carries BOTH call and result. Legacy `.pb`
 * conversation files (pre-SQLite) are not supported.
 *
 * Requires node:sqlite (Node >= 22.5).
 */

const OUTCOME_MAX = 400;
const MESSAGE_MAX = 2000;

const TOOL_STEP_NAMES: Record<number, string> = {
    5: "write_file",
    7: "grep_search",
    8: "view_file",
    9: "list_dir",
    21: "run_command",
    31: "read_url_content",
    33: "search_web",
    132: "manage_task",
};

const UUID_LIKE = /^[0-9a-f-]{32,40}$/i;

/** Walk protobuf wire format without a schema, collecting leaf strings. */
export function extractProtoStrings(buffer: Buffer, depth = 0): string[] {
    const out: string[] = [];

    if (depth > 6) {
        return out;
    }

    let offset = 0;

    while (offset < buffer.length) {
        const key = readVarint(buffer, offset);

        if (!key) {
            return out;
        }

        offset = key.next;
        const wire = Number(key.value & 7n);

        if (wire === 0) {
            const v = readVarint(buffer, offset);

            if (!v) {
                return out;
            }

            offset = v.next;
        } else if (wire === 1) {
            offset += 8;
        } else if (wire === 5) {
            offset += 4;
        } else if (wire === 2) {
            const len = readVarint(buffer, offset);

            if (!len || Number(len.value) < 0) {
                return out;
            }

            const start = len.next;
            const end = start + Number(len.value);

            if (end > buffer.length) {
                return out;
            }

            const slice = buffer.subarray(start, end);
            // Length-delimited = string OR submessage; recurse first, and if
            // the slice is not valid wire format, treat it as a string.
            const nested = slice.length > 1 ? extractProtoStrings(slice, depth + 1) : [];

            if (nested.length > 0) {
                out.push(...nested);
            } else {
                const text = decodePrintable(slice);

                if (text) {
                    out.push(text);
                }
            }

            offset = end;
        } else {
            return out; // invalid wire type → not a message
        }
    }

    return out;
}

function readVarint(buffer: Buffer, offset: number): {value: bigint; next: number} | undefined {
    let value = 0n;
    let shift = 0n;
    let pos = offset;

    while (pos < buffer.length && shift < 64n) {
        const byte = buffer[pos] ?? 0;
        value |= BigInt(byte & 0x7f) << shift;
        pos += 1;

        if ((byte & 0x80) === 0) {
            return {value, next: pos};
        }

        shift += 7n;
    }

    return undefined;
}

function decodePrintable(slice: Buffer): string | undefined {
    const text = slice.toString("utf8");

    if (text.length < 3 || text.includes("�")) {
        return undefined;
    }

    let printable = 0;

    for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0;

        if (code >= 0x20 || code === 10 || code === 9) {
            printable += 1;
        }
    }

    return printable / text.length > 0.95 ? text : undefined;
}

interface StepRow {
    idx: number;
    step_type: number;
    status: number;
    step_payload: Uint8Array | null;
    error_details: Uint8Array | null;
}

function readSteps(dbPath: string): StepRow[] {
    // Lazy require: node:sqlite needs Node >= 22.5; fail with guidance, not
    // a module-load crash, and only when this adapter is actually used.
    let DatabaseSync: new (path: string, options?: {readOnly?: boolean}) => {
        prepare(sql: string): {all(): unknown[]};
        close(): void;
    };

    try {
        ({DatabaseSync} = createRequire(import.meta.url)("node:sqlite"));
    } catch {
        throw new Error("The antigravity adapter needs node:sqlite (Node >= 22.5).");
    }

    const db = new DatabaseSync(dbPath, {readOnly: true});

    try {
        return db
            .prepare("SELECT idx, step_type, status, step_payload, error_details FROM steps ORDER BY idx")
            .all() as unknown as StepRow[];
    } finally {
        db.close();
    }
}

export function parseAntigravitySteps(
    steps: Array<{stepType: number; status: number; strings: string[]; hasError: boolean}>,
    sourcePath?: string,
): Ledger {
    const events: LedgerEvent[] = [];
    let seq = 0;
    let sawUserMessage = false;
    let callCounter = 0;
    let cwd: string | undefined;

    const push = (event: Omit<LedgerEvent, "seq">): void => {
        events.push({...event, seq: seq++});
    };

    for (const step of steps) {
        const toolName = TOOL_STEP_NAMES[step.stepType];

        if (toolName) {
            const argsJson = step.strings.find((s) => s.startsWith("{") && safeJson(s));
            const args = argsJson ? safeJson(argsJson) as Record<string, unknown> : undefined;

            if (typeof args?.Cwd === "string") {
                cwd = cwd ?? args.Cwd;
            }

            const callId = `agy_${callCounter++}`;
            const tool: LedgerToolInfo = {
                name: toolName,
                callId,
                ...(args ? {input: args} : {}),
                ...(antigravityTarget(args) ? {target: antigravityTarget(args)} : {}),
            };
            push({type: "tool.called", tool});

            // One step holds call AND result: the output is the longest
            // non-args, non-id string in the payload.
            const outcome = step.strings
                .filter((s) => s !== argsJson && !UUID_LIKE.test(s) && s.length > 8)
                .sort((a, b) => b.length - a.length)[0];

            push({
                type: step.hasError ? "tool.failed" : "tool.completed",
                tool: {
                    name: toolName,
                    callId,
                    outcome: truncate(outcome ?? "(no output captured)", OUTCOME_MAX),
                    isError: step.hasError,
                    ...(tool.target ? {target: tool.target} : {}),
                },
            });
            continue;
        }

        if (step.stepType === 14 || step.stepType === 15 || step.stepType === 17) {
            // Longest plausible prose string — excluding ids, JSON args, and
            // attachment URIs (a file:// mention must not displace the prose).
            const text = step.strings
                .filter((s) => !UUID_LIKE.test(s) && !s.startsWith("{")
                    && !s.startsWith("file://") && !/^[a-z]+:\/\/\S+$/.test(s)
                    && s.length >= 8)
                .sort((a, b) => b.length - a.length)[0];

            if (!text) {
                continue;
            }

            if (step.stepType === 14) {
                if (!sawUserMessage) {
                    sawUserMessage = true;
                    push({type: "task.started", content: truncate(text, MESSAGE_MAX)});
                }

                push({type: "message.user", content: truncate(text, MESSAGE_MAX)});
            } else if (step.stepType === 15) {
                push({type: "message.assistant", content: truncate(text, MESSAGE_MAX)});
            } else {
                push({
                    type: "tool.failed",
                    tool: {name: "model", outcome: truncate(text, OUTCOME_MAX), isError: true},
                });
            }
        }

        // 98 (history injection), 101 (inter-agent), 23, etc.: skipped.
    }

    return {
        sessionId: sourcePath ? (sourcePath.split("/").pop() ?? "unknown").replace(/\.db$/, "") : "unknown",
        agent: "antigravity",
        ...(sourcePath ? {sourcePath} : {}),
        ...(cwd ? {cwd} : {}),
        events,
    };
}

function antigravityTarget(args: Record<string, unknown> | undefined): string | undefined {
    if (!args) {
        return undefined;
    }

    for (const key of ["CommandLine", "AbsolutePath", "DirectoryPath", "SearchPath", "Url", "Query", "query", "TargetFile"]) {
        const value = args[key];

        if (typeof value === "string" && value.trim()) {
            return truncate(value, 160);
        }
    }

    return extractTarget(args);
}

function safeJson(text: string): unknown | undefined {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

export function loadAntigravityLedger(dbPath: string): Ledger {
    const rows = readSteps(dbPath);

    return parseAntigravitySteps(
        rows.map((row) => ({
            stepType: row.step_type,
            status: row.status,
            strings: row.step_payload ? extractProtoStrings(Buffer.from(row.step_payload)) : [],
            hasError: row.error_details !== null && row.error_details !== undefined
                && (row.error_details as Uint8Array).length > 0,
        })),
        dbPath,
    );
}

const DISCOVERY_SCAN_LIMIT = 25;

/**
 * Newest Antigravity conversation whose tool steps reference the workspace
 * (via run_command Cwd or file-path args). Checks both the main install and
 * the IDE-profile location. Legacy .pb conversations are skipped.
 */
export function latestAntigravityConversation(
    workspaceDir: string,
    home: string = homedir(),
): string | undefined {
    const target = resolve(workspaceDir);
    const candidates: Array<{path: string; mtime: number}> = [];

    for (const root of [
        join(home, ".gemini", "antigravity", "conversations"),
        join(home, ".gemini", "antigravity-ide", "conversations"),
    ]) {
        let entries: string[];

        try {
            entries = readdirSync(root);
        } catch {
            continue;
        }

        for (const name of entries) {
            if (!name.endsWith(".db")) {
                continue;
            }

            const full = join(root, name);

            try {
                candidates.push({path: full, mtime: statSync(full).mtimeMs});
            } catch {
                continue;
            }
        }
    }

    candidates.sort((a, b) => b.mtime - a.mtime);

    for (const candidate of candidates.slice(0, DISCOVERY_SCAN_LIMIT)) {
        try {
            const ledger = loadAntigravityLedger(candidate.path);
            const touchesWorkspace = ledger.cwd === target
                || ledger.events.some((event) =>
                    event.tool?.target?.startsWith(target)
                    || (typeof (event.tool?.input as Record<string, unknown>)?.Cwd === "string"
                        && ((event.tool?.input as Record<string, unknown>).Cwd as string) === target));

            if (touchesWorkspace) {
                return candidate.path;
            }
        } catch {
            continue;
        }
    }

    return undefined;
}
