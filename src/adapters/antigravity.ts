import {readdirSync, statSync, readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {homedir} from "node:os";
import {join, resolve} from "node:path";
import type {Ledger, LedgerEvent, LedgerToolInfo} from "../ledger.js";
import {truncate, cleanUserMessage} from "../ledger.js";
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
                const cleanedText = cleanAntigravityContent(text);
                if (!sawUserMessage) {
                    sawUserMessage = true;
                    push({type: "task.started", content: truncate(cleanedText, MESSAGE_MAX)});
                }

                push({type: "message.user", content: truncate(cleanedText, MESSAGE_MAX)});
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
    if (dbPath.endsWith(".jsonl")) {
        return loadAntigravityJsonlLedger(dbPath);
    }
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

function cleanValue(val: unknown): unknown {
    if (typeof val === "string") {
        const s = val.trim();
        if (s.startsWith('"') && s.endsWith('"')) {
            try {
                return JSON.parse(s);
            } catch {
                return s.slice(1, -1);
            }
        }
        return s;
    }
    return val;
}

function mapJsonlTypeToToolName(type: string): string {
    switch (type) {
        case "RUN_COMMAND": return "run_command";
        case "LIST_DIRECTORY": return "list_dir";
        case "VIEW_FILE": return "view_file";
        case "GREP_SEARCH": return "grep_search";
        case "CODE_ACTION": return "write_file";
        case "ASK_QUESTION": return "ask_question";
        default: return "unknown";
    }
}

export function cleanAntigravityContent(content: string): string {
    return cleanUserMessage(content);
}

export function loadAntigravityJsonlLedger(filePath: string): Ledger {
    const content = readFileSync(filePath, "utf8");
    const lines = content.split("\n").filter((line) => line.trim().length > 0);
    const events: LedgerEvent[] = [];
    let seq = 0;
    let sawUserMessage = false;
    let callCounter = 0;
    let cwd: string | undefined;

    const push = (event: Omit<LedgerEvent, "seq">): void => {
        events.push({...event, seq: seq++});
    };

    interface ToolCall {
        name: string;
        args?: Record<string, unknown>;
        callId: string;
    }

    const pendingToolCalls: ToolCall[] = [];

    for (const line of lines) {
        let step: any;
        try {
            step = JSON.parse(line);
        } catch {
            continue;
        }

        const type = step.type;
        const status = step.status;

        if (type === "CONVERSATION_HISTORY" || type === "KNOWLEDGE_ARTIFACTS" || type === "SYSTEM_MESSAGE") {
            continue;
        }

        if (type === "USER_INPUT") {
            const text = step.content || "";
            if (text) {
                const cleanedText = cleanAntigravityContent(text);
                if (!sawUserMessage) {
                    sawUserMessage = true;
                    push({type: "task.started", content: truncate(cleanedText, MESSAGE_MAX)});
                }
                push({type: "message.user", content: truncate(cleanedText, MESSAGE_MAX)});
            }
        } else if (type === "PLANNER_RESPONSE") {
            const text = step.content || "";
            if (text) {
                push({type: "message.assistant", content: truncate(text, MESSAGE_MAX)});
            }

            if (Array.isArray(step.tool_calls)) {
                for (const tc of step.tool_calls) {
                    const toolName = tc.name;
                    const rawArgs = tc.args;
                    const cleanArgs: Record<string, unknown> = {};
                    if (rawArgs && typeof rawArgs === "object") {
                        for (const [k, v] of Object.entries(rawArgs)) {
                            cleanArgs[k] = cleanValue(v) as any;
                        }
                    }

                    if (typeof cleanArgs.Cwd === "string") {
                        cwd = cwd ?? cleanArgs.Cwd;
                    }

                    const callId = `agy_${callCounter++}`;
                    const tool: LedgerToolInfo = {
                        name: toolName,
                        callId,
                        ...(rawArgs ? {input: cleanArgs} : {}),
                        ...(antigravityTarget(cleanArgs) ? {target: antigravityTarget(cleanArgs)} : {}),
                    };

                    push({type: "tool.called", tool});
                    pendingToolCalls.push({name: toolName, args: cleanArgs, callId});
                }
            }
        } else if (["RUN_COMMAND", "LIST_DIRECTORY", "VIEW_FILE", "GREP_SEARCH", "CODE_ACTION", "ASK_QUESTION", "ERROR_MESSAGE", "GENERIC"].includes(type)) {
            const pending = pendingToolCalls.shift();
            const toolName = pending?.name ?? mapJsonlTypeToToolName(type);
            const callId = pending?.callId ?? `agy_${callCounter++}`;
            const target = pending ? antigravityTarget(pending.args) : undefined;
            const outcome = step.content || "";
            const isError = status === "ERROR" || type === "ERROR_MESSAGE";

            push({
                type: isError ? "tool.failed" : "tool.completed",
                tool: {
                    name: toolName,
                    callId,
                    outcome: truncate(outcome ?? "(no output captured)", OUTCOME_MAX),
                    isError,
                    ...(target ? {target} : {}),
                },
            });
        }
    }

    const parts = filePath.split("/").filter(Boolean);
    const sessionId = parts[parts.length - 4] ?? "unknown";

    return {
        sessionId,
        agent: "antigravity",
        sourcePath: filePath,
        ...(cwd ? {cwd} : {}),
        events,
    };
}

const DISCOVERY_SCAN_LIMIT = 25;

/**
 * Newest Antigravity conversation whose tool steps reference the workspace
 * (via run_command Cwd or file-path args). Checks both the main install and
 * the IDE-profile location. Legacy .pb conversations are skipped, but
 * active .jsonl transcripts are supported.
 */
export function latestAntigravityConversation(
    workspaceDir: string,
    home: string = homedir(),
): string | undefined {
    const target = resolve(workspaceDir);
    const candidates: Array<{path: string; mtime: number}> = [];

    // 1. Scan SQLite DB files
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

    // 2. Scan active JSONL brain logs
    for (const root of [
        join(home, ".gemini", "antigravity", "brain"),
        join(home, ".gemini", "antigravity-ide", "brain"),
    ]) {
        let entries: string[];

        try {
            entries = readdirSync(root);
        } catch {
            continue;
        }

        for (const name of entries) {
            const transcriptPath = join(root, name, ".system_generated", "logs", "transcript.jsonl");
            try {
                candidates.push({path: transcriptPath, mtime: statSync(transcriptPath).mtimeMs});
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
