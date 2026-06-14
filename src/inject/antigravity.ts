import {mkdirSync, writeFileSync, existsSync} from "node:fs";
import {createRequire} from "node:module";
import {homedir} from "node:os";
import {join, resolve} from "node:path";
import {randomUUID} from "node:crypto";
import type {Packet} from "../packet.js";
import {loadClaudeLedger} from "../adapters/claude-code.js";
import {loadCodexLedger} from "../adapters/codex.js";
import {loadAntigravityLedger} from "../adapters/antigravity.js";
import {loadGeminiLedger} from "../adapters/gemini.js";

export interface InjectResult {
    sessionId: string;
    transcriptPath: string;
    sqliteUpdated?: boolean;
}

function mapToolToAntigravity(name: string, args: any): { type: string; name: string; args: any } {
    const cleanArgs = (args && typeof args === "object") ? args : {};

    if (name === "exec_command") {
        const cmd = cleanArgs.cmd || "";
        if (cmd.startsWith("cat << 'EOF' > ")) {
            const filePathMatch = cmd.match(/cat << 'EOF' > (\S+)/);
            const filePath = filePathMatch ? filePathMatch[1] : "";
            const lines = cmd.split("\n");
            const content = lines.slice(1, -1).join("\n");
            return {
                type: "CODE_ACTION",
                name: "write_file",
                args: { TargetFile: filePath, CodeContent: content }
            };
        } else if (cmd.startsWith("cat ")) {
            const filePath = cmd.substring(4).trim();
            return {
                type: "VIEW_FILE",
                name: "view_file",
                args: { AbsolutePath: filePath }
            };
        } else if (cmd.startsWith("ls -la ")) {
            const dirPath = cmd.substring(7).trim();
            return {
                type: "LIST_DIRECTORY",
                name: "list_dir",
                args: { DirectoryPath: dirPath }
            };
        } else if (cmd.startsWith("rg ")) {
            const query = cmd.substring(3).trim();
            return {
                type: "GREP_SEARCH",
                name: "grep_search",
                args: { Query: query }
            };
        } else {
            return {
                type: "RUN_COMMAND",
                name: "run_command",
                args: { CommandLine: cmd, Cwd: cleanArgs.workdir }
            };
        }
    }

    let type = "GENERIC";
    if (name === "run_command" || name === "bash") type = "RUN_COMMAND";
    else if (name === "view_file" || name === "read_file") type = "VIEW_FILE";
    else if (name === "list_dir" || name === "list_directory") type = "LIST_DIRECTORY";
    else if (name === "grep_search" || name === "grep") type = "GREP_SEARCH";
    else if (name === "write_file" || name === "write_to_file" || name === "CODE_ACTION") type = "CODE_ACTION";
    else if (name === "ask_question") type = "ASK_QUESTION";

    return { type, name, args: cleanArgs };
}

export function injectAntigravitySession(
    packet: Packet,
    workspaceDir: string,
    home: string = homedir(),
): InjectResult {
    const uuid = randomUUID();
    const dirPath = join(home, ".gemini", "antigravity-ide", "brain", uuid, ".system_generated", "logs");
    const transcriptPath = join(dirPath, "transcript.jsonl");

    mkdirSync(dirPath, {recursive: true});

    const nowIso = new Date().toISOString();

    let ledgerEvents: any[] = [];
    if (packet.ledgerRef && existsSync(packet.ledgerRef)) {
        try {
            const agent = packet.packet.from.agent;
            let ledger;
            if (agent === "codex") {
                ledger = loadCodexLedger(packet.ledgerRef);
            } else if (agent === "gemini-cli") {
                ledger = loadGeminiLedger(packet.ledgerRef);
            } else if (agent === "antigravity") {
                ledger = loadAntigravityLedger(packet.ledgerRef);
            } else {
                ledger = loadClaudeLedger(packet.ledgerRef);
            }
            if (ledger && Array.isArray(ledger.events)) {
                ledgerEvents = ledger.events;
            }
        } catch (error) {
            console.warn("Could not load ledger from ledgerRef:", error);
        }
    }

    const lines: string[] = [];
    let stepIndex = 0;

    // Map events chronologically
    for (let i = 0; i < ledgerEvents.length; i++) {
        const event = ledgerEvents[i];
        const at = event.at ?? nowIso;

        if (event.type === "task.started") {
            // Ignore task.started to avoid duplicate user messages in UI
            continue;
        }

        if (event.type === "message.user") {
            lines.push(JSON.stringify({
                step_index: stepIndex++,
                source: "USER_EXPLICIT",
                type: "USER_INPUT",
                status: "DONE",
                created_at: at,
                content: `<USER_REQUEST>\n${event.content}\n</USER_REQUEST>`
            }));
        } else if (event.type === "message.assistant") {
            // Look ahead for subsequent tool calls to bundle them together
            const toolCalls: any[] = [];
            while (i + 1 < ledgerEvents.length && ledgerEvents[i + 1].type === "tool.called") {
                const callEvent = ledgerEvents[i + 1];
                const mapped = mapToolToAntigravity(callEvent.tool.name, callEvent.tool.input);
                toolCalls.push({
                    name: mapped.name,
                    args: mapped.args,
                    toolAction: `Executing ${mapped.name}`,
                    toolSummary: `Executing ${mapped.name}`
                });
                i++; // advance loop
            }

            lines.push(JSON.stringify({
                step_index: stepIndex++,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                created_at: at,
                content: event.content,
                ...(toolCalls.length > 0 ? {tool_calls: toolCalls} : {})
            }));
        } else if (event.type === "tool.called") {
            // Standalone tool call without preceding assistant message
            const mapped = mapToolToAntigravity(event.tool.name, event.tool.input);
            lines.push(JSON.stringify({
                step_index: stepIndex++,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                created_at: at,
                content: "",
                tool_calls: [{
                    name: mapped.name,
                    args: mapped.args,
                    toolAction: `Executing ${mapped.name}`,
                    toolSummary: `Executing ${mapped.name}`
                }]
            }));
        } else if (event.type === "tool.completed" || event.type === "tool.failed") {
            const isError = event.type === "tool.failed" || event.tool.isError;
            const mapped = mapToolToAntigravity(event.tool.name, {});
            
            let cleanOutcome = event.tool.outcome ?? "";
            const prefixMatch = cleanOutcome.match(/^Process exited with code \d+\s+Output:\s*([\s\S]*)$/i);
            if (prefixMatch) {
                cleanOutcome = prefixMatch[1];
            }

            lines.push(JSON.stringify({
                step_index: stepIndex++,
                source: "MODEL",
                type: mapped.type,
                status: isError ? "ERROR" : "DONE",
                created_at: at,
                content: cleanOutcome
            }));
        }
    }

    // Append final resumption prompt as a new user request
    const continuationMessage = [
        "You are continuing a task another agent started. Here is the objective and immediate next steps:",
        "",
        "Objective:",
        packet.task.objective,
        "",
        "Next steps:",
        packet.next.map((step, idx) => `${idx + 1}. ${step}`).join("\n"),
    ].join("\n");

    lines.push(JSON.stringify({
        step_index: stepIndex++,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: nowIso,
        content: `<USER_REQUEST>\n${continuationMessage}\n</USER_REQUEST>`
    }));

    writeFileSync(transcriptPath, lines.join("\n") + "\n");

    // Also write a dummy .pb file in conversations/ to ensure the listing works
    const pbPath = join(home, ".gemini", "antigravity-ide", "conversations", `${uuid}.pb`);
    try {
        mkdirSync(join(home, ".gemini", "antigravity-ide", "conversations"), {recursive: true});
        writeFileSync(pbPath, "");
    } catch {
        // Ignored
    }

    // Update global state.vscdb database so that the session appears in the Antigravity sidebar
    const localCwd = resolve(workspaceDir);
    const workspaceUri = `file://${localCwd}`;
    const workspacePath = `file://${localCwd}`;
    const title = `Memento Handoff: ${packet.task.title || "Resumed Task"}`;

    let gitInfo: { slug: string; remote: string; branch: string } | undefined;
    if (packet.workspace.git) {
        let slug = "";
        const remote = packet.workspace.git.remote || "";
        const match = remote.match(/[:/]([^/]+\/[^/]+?)(?:\.git)?$/);
        if (match && match[1]) {
            slug = match[1];
        }
        gitInfo = {
            slug,
            remote,
            branch: packet.workspace.git.branch || "main",
        };
    }

    const sqliteUpdated = getGlobalStateDbPaths(home)
        .map((dbPath) => updateGlobalStateDb(dbPath, uuid, title, workspaceUri, workspacePath, gitInfo))
        .some(Boolean);

    return {
        sessionId: uuid,
        transcriptPath,
        sqliteUpdated,
    };
}

// Protobuf helper encoders for generating Antigravity conversation summaries

function encodeVarint(val: number): Buffer {
    const res = [];
    let v = val;
    while (v >= 0x80) {
        res.push((v & 0x7f) | 0x80);
        v >>>= 7;
    }
    res.push(v & 0x7f);
    return Buffer.from(res);
}

function encodeLengthDelimited(field: number, body: Buffer): Buffer {
    const header = Buffer.concat([
        encodeVarint((field << 3) | 2),
        encodeVarint(body.length)
    ]);
    return Buffer.concat([header, body]);
}

function encodeString(field: number, text: string): Buffer {
    return encodeLengthDelimited(field, Buffer.from(text, "utf8"));
}

function encodeInt32(field: number, val: number): Buffer {
    return Buffer.concat([
        encodeVarint((field << 3) | 0),
        encodeVarint(val)
    ]);
}

function encodeTimestamp(field: number, dateMs: number): Buffer {
    const seconds = Math.floor(dateMs / 1000);
    const nanos = (dateMs % 1000) * 1000000;
    const inner = Buffer.concat([
        encodeInt32(1, seconds),
        encodeInt32(2, nanos)
    ]);
    return encodeLengthDelimited(field, inner);
}

function encodeGitInfo(repoSlug: string, remoteUrl: string): Buffer {
    return Buffer.concat([
        encodeString(1, repoSlug),
        encodeString(2, remoteUrl)
    ]);
}

function encodeWorkspaceInfo(field: number, uri: string, path: string, git?: { slug: string; remote: string; branch: string }): Buffer {
    const parts: Buffer[] = [
        encodeString(1, uri),
        encodeString(2, path)
    ];
    if (git) {
        const gitInfoBytes = encodeGitInfo(git.slug, git.remote);
        parts.push(encodeLengthDelimited(3, gitInfoBytes));
        parts.push(encodeString(4, git.branch));
    }
    return encodeLengthDelimited(field, Buffer.concat(parts));
}

function encodeTrajectorySummary(
    title: string,
    uuid: string,
    workspaceUri: string,
    workspacePath: string,
    git?: { slug: string; remote: string; branch: string }
): Buffer {
    const nowMs = Date.now();
    const parts = [
        encodeString(1, title),
        encodeInt32(2, 1),
        encodeTimestamp(3, nowMs),
        encodeString(4, uuid),
        encodeInt32(5, 1),
        encodeTimestamp(7, nowMs),
        encodeWorkspaceInfo(9, workspaceUri, workspacePath, git),
        encodeTimestamp(10, nowMs),
        encodeString(15, ""),
        encodeInt32(16, 0)
    ];
    return Buffer.concat(parts);
}

function encodeEntry(
    uuid: string,
    title: string,
    workspaceUri: string,
    workspacePath: string,
    git?: { slug: string; remote: string; branch: string }
): Buffer {
    const summaryBytes = encodeTrajectorySummary(title, uuid, workspaceUri, workspacePath, git);
    const summaryB64 = summaryBytes.toString("base64");
    const summaryWrapperBytes = Buffer.concat([
        encodeString(1, summaryB64),
        encodeInt32(2, summaryB64.length)
    ]);
    const entryBytes = Buffer.concat([
        encodeString(1, uuid),
        encodeLengthDelimited(2, summaryWrapperBytes)
    ]);
    return encodeLengthDelimited(1, entryBytes);
}

function decodeStoredSummaryBytes(value: string | Buffer | Uint8Array | null | undefined): Buffer {
    if (!value) {
        return Buffer.alloc(0);
    }

    if (typeof value === "string") {
        return Buffer.from(value, "base64");
    }

    const bytes = Buffer.from(value);
    const asText = bytes.toString("utf8");

    if (/^[A-Za-z0-9+/]+={0,2}$/.test(asText.trim())) {
        return Buffer.from(asText, "base64");
    }

    return bytes;
}

function getGlobalStateDbPaths(home: string): string[] {
    if (process.platform === "darwin") {
        return [
            join(home, "Library", "Application Support", "Antigravity IDE", "User", "globalStorage", "state.vscdb"),
            join(home, "Library", "Application Support", "Antigravity", "User", "globalStorage", "state.vscdb"),
        ];
    } else if (process.platform === "win32") {
        const appData = process.env.APPDATA || join(home, "AppData", "Roaming");
        return [
            join(appData, "Antigravity IDE", "User", "globalStorage", "state.vscdb"),
            join(appData, "Antigravity", "User", "globalStorage", "state.vscdb"),
        ];
    } else {
        return [
            join(home, ".config", "Antigravity IDE", "User", "globalStorage", "state.vscdb"),
            join(home, ".config", "Antigravity", "User", "globalStorage", "state.vscdb"),
        ];
    }
}

function updateGlobalStateDb(
    dbPath: string,
    uuid: string,
    title: string,
    workspaceUri: string,
    workspacePath: string,
    git?: { slug: string; remote: string; branch: string }
): boolean {
    if (!existsSync(dbPath)) {
        return false;
    }

    try {
        const require = createRequire(import.meta.url);
        const {DatabaseSync} = require("node:sqlite");
        const db = new DatabaseSync(dbPath);

        try {
            const entryBytes = encodeEntry(uuid, title, workspaceUri, workspacePath, git);

            for (const key of ["antigravityUnifiedStateSync.trajectorySummaries", "unifiedStateSync.trajectorySummaries"]) {
                const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(key) as {value: string | Buffer | Uint8Array | null} | undefined;
                let newValueB64: string;

                if (row && row.value) {
                    const existingBytes = decodeStoredSummaryBytes(row.value);
                    const combinedBytes = Buffer.concat([existingBytes, entryBytes]);
                    newValueB64 = combinedBytes.toString("base64");
                } else {
                    newValueB64 = entryBytes.toString("base64");
                }

                db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)").run(key, newValueB64);
            }
            return true;
        } finally {
            db.close();
        }
    } catch (error) {
        console.warn("Could not update global state database:", error);
        return false;
    }
}
