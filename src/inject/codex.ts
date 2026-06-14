import {appendFileSync, mkdirSync, writeFileSync, existsSync} from "node:fs";
import {createRequire} from "node:module";
import {homedir} from "node:os";
import {join, resolve} from "node:path";
import {randomUUID} from "node:crypto";
import type {Packet} from "../packet.js";
import {renderResumePrompt} from "../render.js";
import {loadClaudeLedger} from "../adapters/claude-code.js";
import {loadCodexLedger} from "../adapters/codex.js";
import {loadAntigravityLedger} from "../adapters/antigravity.js";
import {loadGeminiLedger} from "../adapters/gemini.js";

export interface InjectResult {
    sessionId: string;
    rolloutPath: string;
    sqliteUpdated: boolean;
}

function translateToolCall(
    name: string,
    input: any,
    localCwd: string
): { name: string; arguments: string } {
    let targetName = name;
    let targetArgs: Record<string, unknown> = {};

    const cleanInput = (input && typeof input === "object") ? input : {};

    if (name === "run_command" || name === "bash" || name === "execute_command") {
        targetName = "exec_command";
        targetArgs = {
            cmd: cleanInput.CommandLine || cleanInput.cmd || cleanInput.CommandLineInput || "",
            workdir: cleanInput.Cwd || localCwd,
            yield_time_ms: 1000,
            max_output_tokens: 20000
        };
    } else if (name === "view_file" || name === "read_file" || name === "view_file_content") {
        targetName = "exec_command";
        const filePath = cleanInput.AbsolutePath || cleanInput.path || cleanInput.TargetFile || "";
        targetArgs = {
            cmd: `cat ${filePath}`,
            workdir: localCwd,
            yield_time_ms: 1000,
            max_output_tokens: 20000
        };
    } else if (name === "list_dir" || name === "list_directory") {
        targetName = "exec_command";
        const dirPath = cleanInput.DirectoryPath || cleanInput.path || "";
        targetArgs = {
            cmd: `ls -la ${dirPath}`,
            workdir: localCwd,
            yield_time_ms: 1000,
            max_output_tokens: 20000
        };
    } else if (name === "grep_search" || name === "grep") {
        targetName = "exec_command";
        const query = cleanInput.Query || cleanInput.query || "";
        const searchPath = cleanInput.SearchPath || localCwd;
        targetArgs = {
            cmd: `rg ${query}`,
            workdir: searchPath,
            yield_time_ms: 1000,
            max_output_tokens: 20000
        };
    } else if (name === "write_file" || name === "write_to_file" || name === "create_file" || name === "CODE_ACTION" || name === "replace_file_content" || name === "multi_replace_file_content") {
        targetName = "exec_command";
        const filePath = cleanInput.TargetFile || cleanInput.path || "";
        const content = cleanInput.CodeContent || cleanInput.content || cleanInput.ReplacementContent || "";
        targetArgs = {
            cmd: `cat << 'EOF' > ${filePath}\n${content}\nEOF`,
            workdir: localCwd,
            yield_time_ms: 1000,
            max_output_tokens: 20000
        };
    } else {
        // Fallback to exec_command with a generic print or placeholder if unknown
        targetName = "exec_command";
        targetArgs = {
            cmd: `echo "Called tool: ${name}"`,
            workdir: localCwd,
            yield_time_ms: 1000,
            max_output_tokens: 20000
        };
    }

    return {
        name: targetName,
        arguments: JSON.stringify(targetArgs)
    };
}

export function injectCodexSession(
    packet: Packet,
    workspaceDir: string,
    home: string = homedir(),
): InjectResult {
    const now = new Date();
    const yyyy = String(now.getFullYear());
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");

    const uuid = randomUUID();
    const timestampStr = now.toISOString().replace(/:/g, "-").replace(/\..*$/, "");
    const rolloutName = `rollout-${timestampStr}-${uuid}.jsonl`;
    const dirPath = join(home, ".codex", "sessions", yyyy, mm, dd);
    const rolloutPath = join(dirPath, rolloutName);

    mkdirSync(dirPath, {recursive: true});

    const nowIso = now.toISOString();
    const localCwd = resolve(workspaceDir);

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

    // 1. Write session_meta
    lines.push(JSON.stringify({
        timestamp: nowIso,
        type: "session_meta",
        payload: {
            id: uuid,
            timestamp: nowIso,
            cwd: localCwd,
            originator: "memento",
            cli_version: "0.140.0-alpha.2",
            source: "vscode",
            // Codex rebuilds model context from response_items and needs these
            // meta fields to resume cleanly; omitting them leaves the session
            // un-resumable ("nothing carried over").
            model_provider: "openai",
            base_instructions: null,
            dynamic_tools: [],
            git: packet.workspace.git ? {
                commit_hash: packet.workspace.git.headSha,
                branch: packet.workspace.git.branch,
                repository_url: packet.workspace.git.remote,
            } : null,
        },
    }));

    // 2. Write historical events from ledger
    for (const event of ledgerEvents) {
        const at = event.at ?? nowIso;
        if (event.type === "message.user") {
            // event_msg drives the TUI scrollback; response_item drives the
            // model's conversation history on resume. Both are required.
            lines.push(JSON.stringify({
                timestamp: at,
                type: "event_msg",
                payload: {
                    type: "user_message",
                    message: event.content,
                    kind: "plain",
                },
            }));
            lines.push(JSON.stringify({
                timestamp: at,
                type: "response_item",
                payload: {
                    type: "message",
                    role: "user",
                    content: [{type: "input_text", text: event.content}],
                },
            }));
        } else if (event.type === "message.assistant") {
            lines.push(JSON.stringify({
                timestamp: at,
                type: "event_msg",
                payload: {
                    type: "agent_message",
                    message: event.content,
                    phase: "final_answer",
                },
            }));
            lines.push(JSON.stringify({
                timestamp: at,
                type: "response_item",
                payload: {
                    type: "message",
                    role: "assistant",
                    content: [{type: "output_text", text: event.content}],
                },
            }));
        } else if (event.type === "tool.called" && event.tool) {
            const translated = translateToolCall(event.tool.name, event.tool.input, localCwd);
            lines.push(JSON.stringify({
                timestamp: at,
                type: "response_item",
                payload: {
                    type: "function_call",
                    name: translated.name,
                    arguments: translated.arguments,
                    call_id: event.tool.callId || `call_${Math.random().toString(36).substring(7)}`,
                },
            }));
        } else if ((event.type === "tool.completed" || event.type === "tool.failed") && event.tool) {
            const isError = event.type === "tool.failed" || event.tool.isError;
            const formattedOutput = `Process exited with code ${isError ? 1 : 0}\nOutput:\n${event.tool.outcome ?? ""}`;
            lines.push(JSON.stringify({
                timestamp: at,
                type: "response_item",
                payload: {
                    type: "function_call_output",
                    call_id: event.tool.callId || `call_${Math.random().toString(36).substring(7)}`,
                    output: formattedOutput,
                },
            }));
        }
    }

    // 3. Write final resume message
    const codexResumeMessage = [
        "You are continuing a task another agent started. Here is the objective and immediate next steps:",
        "",
        "Objective:",
        packet.task.objective,
        "",
        "Next steps:",
        packet.next.map((step, idx) => `${idx + 1}. ${step}`).join("\n"),
    ].join("\n");

    lines.push(JSON.stringify({
        timestamp: nowIso,
        type: "event_msg",
        payload: {
            type: "user_message",
            message: codexResumeMessage,
            kind: "plain",
        },
    }));
    // The resume prompt must reach the model, so it also goes in as a
    // response_item message — without this, the continuing agent never sees
    // the objective or next steps.
    lines.push(JSON.stringify({
        timestamp: nowIso,
        type: "response_item",
        payload: {
            type: "message",
            role: "user",
            content: [{type: "input_text", text: codexResumeMessage}],
        },
    }));

    // 4. Write turn_context
    lines.push(JSON.stringify({
        timestamp: nowIso,
        type: "turn_context",
        payload: {
            cwd: localCwd,
            approval_policy: "never",
            sandbox_policy: {
                mode: "danger-full-access",
            },
        },
    }));

    writeFileSync(rolloutPath, lines.join("\n") + "\n");

    // Insert row into sqlite state_5.sqlite
    let sqliteUpdated = false;
    const dbPath = join(home, ".codex", "state_5.sqlite");
    
    if (existsSync(dbPath)) {
        try {
            const require = createRequire(import.meta.url);
            const {DatabaseSync} = require("node:sqlite");
            const db = new DatabaseSync(dbPath);
            try {
                const nowSec = Math.floor(now.getTime() / 1000);
                const nowMs = now.getTime();
                const title = `Memento Handoff: ${packet.task.title}`;

                db.prepare(`
                    INSERT OR REPLACE INTO threads (
                        id, rollout_path, created_at, updated_at, source, model_provider, cwd, title,
                        sandbox_policy, approval_mode, tokens_used, has_user_event, archived, cli_version,
                        first_user_message, preview, created_at_ms, updated_at_ms, thread_source
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    uuid,
                    rolloutPath,
                    nowSec,
                    nowSec,
                    "vscode",
                    "openai",
                    localCwd,
                    title,
                    '{"type":"danger-full-access"}',
                    "never",
                    0,
                    1,
                    0,
                    "0.140.0-alpha.2",
                    packet.task.objective,
                    title,
                    nowMs,
                    nowMs,
                    "user",
                );
                sqliteUpdated = true;
            } finally {
                db.close();
            }
        } catch (error) {
            console.warn("Could not insert session into Codex SQLite database:", error);
        }
    }

    // Append to session_index.jsonl
    const indexPath = join(home, ".codex", "session_index.jsonl");
    const indexLine = JSON.stringify({
        id: uuid,
        thread_name: `Memento Handoff: ${packet.task.title}`,
        updated_at: nowIso,
    }) + "\n";
    try {
        appendFileSync(indexPath, indexLine);
    } catch (error) {
        console.warn("Could not append session to session_index.jsonl:", error);
    }

    return {
        sessionId: uuid,
        rolloutPath,
        sqliteUpdated,
    };
}
