import {existsSync, readdirSync, readFileSync, statSync} from "node:fs";
import {homedir} from "node:os";
import {basename, join} from "node:path";
import {type Ledger, type LedgerEvent, truncate} from "../ledger.js";

const MESSAGE_MAX = 4000;

/**
 * opencode (github.com/sst/opencode) stores a session as many JSON files, not a
 * single transcript:
 *   <storage>/message/<sessionID>/msg_*.json  → { id, sessionID, role, time }
 *   <storage>/part/<messageID>/prt_*.json     → { type: "text", text }  or
 *                                                { type: "tool", tool, callID, state }
 * The adapter's "path" is therefore the session's message directory; we read its
 * messages (ordered by time.created) and each message's parts.
 */

function storageRootFor(messageDir: string): string {
    // <storage>/message/<sessionID>  →  <storage>
    return join(messageDir, "..", "..");
}

function readJson(path: string): Record<string, unknown> | undefined {
    try {
        return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch {
        return undefined;
    }
}

function partsForMessage(storageRoot: string, messageId: string): Record<string, unknown>[] {
    const dir = join(storageRoot, "part", messageId);
    let files: string[];
    try {
        files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    } catch {
        return [];
    }
    return files.map((f) => readJson(join(dir, f))).filter((p): p is Record<string, unknown> => p !== undefined);
}

export function loadOpencodeLedger(messageDir: string): Ledger {
    const sessionId = basename(messageDir);
    const storageRoot = storageRootFor(messageDir);

    let msgFiles: string[];
    try {
        msgFiles = readdirSync(messageDir).filter((f) => f.endsWith(".json"));
    } catch {
        msgFiles = [];
    }

    const messages = msgFiles
        .map((f) => readJson(join(messageDir, f)))
        .filter((m): m is Record<string, unknown> => m !== undefined)
        .sort((a, b) => {
            const ta = ((a.time as {created?: number})?.created) ?? 0;
            const tb = ((b.time as {created?: number})?.created) ?? 0;
            if (ta !== tb) return ta - tb;
            return String(a.id).localeCompare(String(b.id));
        });

    const events: LedgerEvent[] = [];
    let seq = 0;
    const push = (event: Omit<LedgerEvent, "seq">): void => {
        events.push({...event, seq: seq++});
    };
    let sawUser = false;

    for (const msg of messages) {
        const role = msg.role;
        const created = (msg.time as {created?: number})?.created;
        const at = typeof created === "number" ? {at: new Date(created).toISOString()} : {};
        const parts = partsForMessage(storageRoot, String(msg.id));

        for (const part of parts) {
            if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
                const text = truncate(part.text.trim(), MESSAGE_MAX);
                if (role === "user") {
                    if (!sawUser) {
                        push({type: "task.started", content: text, ...at});
                        sawUser = true;
                    } else {
                        push({type: "message.user", content: text, ...at});
                    }
                } else if (role === "assistant") {
                    push({type: "message.assistant", content: text, ...at});
                }
            } else if (part.type === "tool") {
                const state = (part.state as {status?: string; input?: unknown; output?: string}) ?? {};
                const name = typeof part.tool === "string" ? part.tool : "tool";
                const callId = typeof part.callID === "string" ? part.callID : undefined;
                push({type: "tool.called", tool: {name, ...(callId ? {callId} : {}), input: state.input}, ...at});
                if (state.status && state.status !== "running" && state.status !== "pending") {
                    const isError = state.status === "error";
                    push({
                        type: isError ? "tool.failed" : "tool.completed",
                        tool: {name, ...(callId ? {callId} : {}), outcome: truncate(String(state.output ?? ""), MESSAGE_MAX), ...(isError ? {isError: true} : {})},
                        ...at,
                    });
                }
            }
        }
    }

    return {sessionId, agent: "opencode", sourcePath: messageDir, events};
}

function opencodeStorage(home: string): string {
    return join(home, ".local", "share", "opencode", "storage");
}

export function latestOpencodeSession(_workspaceDir: string, home: string = homedir()): string | undefined {
    // opencode discovery is not workspace-scoped (sessions live in a global
    // store); pass an explicit session message dir to target a specific one.
    const messageRoot = join(opencodeStorage(home), "message");
    if (!existsSync(messageRoot)) return undefined;

    let sessionDirs: string[];
    try {
        sessionDirs = readdirSync(messageRoot).filter((d) => d.startsWith("ses_"));
    } catch {
        return undefined;
    }

    let best: {path: string; mtime: number} | undefined;
    for (const d of sessionDirs) {
        const full = join(messageRoot, d);
        try {
            // newest mtime across the session's message files
            const files = readdirSync(full);
            let m = 0;
            for (const f of files) m = Math.max(m, statSync(join(full, f)).mtimeMs);
            if (!best || m > best.mtime) best = {path: full, mtime: m};
        } catch {
            continue;
        }
    }
    return best?.path;
}
