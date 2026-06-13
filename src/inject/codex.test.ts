import {describe, it, before, after} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync, existsSync, mkdirSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {injectCodexSession} from "./codex.js";
import type {Packet} from "../packet.js";
import {createRequire} from "node:module";

const dummyPacket: Packet = {
    baton: "1.0",
    packet: {
        id: "cp_test",
        taskId: "task_test",
        workspaceId: "ws_test",
        scope: "workspace",
        createdAt: new Date().toISOString(),
        reason: "operator_switch",
        from: {
            peer: "peer_test",
            agent: "test-agent",
        },
        seq: 0,
        parent: null,
    },
    task: {
        title: "Test Task Title",
        objective: "Test Task Objective",
        constraints: [],
        acceptance: [],
    },
    plan: {steps: []},
    decisions: [],
    workspace: {},
    toolState: {
        completed: [],
        inFlight: [],
        approvals: {granted_session: [], pending: [], denied: []},
    },
    memory: {inline: []},
    next: ["Do next step"],
    warnings: [],
    fidelity: "structural",
    redaction: {applied: false, rules: [], count: 0},
};

describe("Codex Session Injection", () => {
    let mockHome: string;

    before(() => {
        mockHome = mkdtempSync(join(tmpdir(), "baton-inject-"));
        
        // Initialize mock SQLite database
        const codexDir = join(mockHome, ".codex");
        mkdirSync(codexDir, {recursive: true});
        const dbPath = join(codexDir, "state_5.sqlite");
        
        const require = createRequire(import.meta.url);
        const {DatabaseSync} = require("node:sqlite");
        const db = new DatabaseSync(dbPath);
        
        db.prepare(`
            CREATE TABLE threads (
                id TEXT PRIMARY KEY,
                rollout_path TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                source TEXT NOT NULL,
                model_provider TEXT NOT NULL,
                cwd TEXT NOT NULL,
                title TEXT NOT NULL,
                sandbox_policy TEXT NOT NULL,
                approval_mode TEXT NOT NULL,
                tokens_used INTEGER NOT NULL DEFAULT 0,
                has_user_event INTEGER NOT NULL DEFAULT 0,
                archived INTEGER NOT NULL DEFAULT 0,
                archived_at INTEGER,
                git_sha TEXT,
                git_branch TEXT,
                git_origin_url TEXT,
                cli_version TEXT NOT NULL DEFAULT '',
                first_user_message TEXT NOT NULL DEFAULT '',
                agent_nickname TEXT,
                agent_role TEXT,
                memory_mode TEXT NOT NULL DEFAULT 'enabled',
                model TEXT,
                reasoning_effort TEXT,
                agent_path TEXT,
                created_at_ms INTEGER,
                updated_at_ms INTEGER,
                thread_source TEXT,
                preview TEXT NOT NULL DEFAULT ''
            );
        `).run();
        db.close();
    });

    after(() => rmSync(mockHome, {recursive: true, force: true}));

    it("injects rollout JSONL, sqlite row, and index entry successfully", () => {
        const result = injectCodexSession(dummyPacket, mockHome, mockHome);

        assert.ok(result.sessionId);
        assert.ok(result.rolloutPath);
        assert.ok(existsSync(result.rolloutPath));
        assert.equal(result.sqliteUpdated, true);

        // Verify Rollout contents
        const content = readFileSync(result.rolloutPath, "utf8").trim().split("\n");
        assert.equal(content.length, 3);
        
        const meta = JSON.parse(content[0]);
        assert.equal(meta.type, "session_meta");
        assert.equal(meta.payload.id, result.sessionId);

        const msg = JSON.parse(content[1]);
        assert.equal(msg.type, "event_msg");
        assert.ok(msg.payload.message.includes("continuing a task another agent started"));

        const turn = JSON.parse(content[2]);
        assert.equal(turn.type, "turn_context");

        // Verify SQLite record
        const require = createRequire(import.meta.url);
        const {DatabaseSync} = require("node:sqlite");
        const db = new DatabaseSync(join(mockHome, ".codex", "state_5.sqlite"), {readOnly: true});
        const rows = db.prepare("SELECT * FROM threads WHERE id = ?").all(result.sessionId) as any[];
        db.close();

        assert.equal(rows.length, 1);
        assert.equal(rows[0].rollout_path, result.rolloutPath);
        assert.equal(rows[0].title, "Baton Handoff: Test Task Title");

        // Verify session index
        const indexContent = readFileSync(join(mockHome, ".codex", "session_index.jsonl"), "utf8").trim();
        const indexData = JSON.parse(indexContent);
        assert.equal(indexData.id, result.sessionId);
        assert.equal(indexData.thread_name, "Baton Handoff: Test Task Title");
    });

    it("translates ledger events (user messages, tool calls, and outcomes) to Codex formats", () => {
        // Create a temporary transcript JSONL to simulate ledgerRef loading
        const tempLedgerDir = join(mockHome, "temp-ledger");
        mkdirSync(tempLedgerDir, {recursive: true});
        const ledgerPath = join(tempLedgerDir, "transcript.jsonl");

        const lines = [
            JSON.stringify({
                step_index: 0,
                source: "USER_EXPLICIT",
                type: "USER_INPUT",
                status: "DONE",
                content: "Run test"
            }),
            JSON.stringify({
                step_index: 1,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                content: "I will call run_command",
                tool_calls: [{
                    name: "run_command",
                    args: {CommandLine: "pnpm test", Cwd: mockHome}
                }]
            }),
            JSON.stringify({
                step_index: 2,
                source: "MODEL",
                type: "RUN_COMMAND",
                status: "DONE",
                content: "1 passing"
            }),
            JSON.stringify({
                step_index: 3,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                content: "I will view file",
                tool_calls: [{
                    name: "view_file",
                    args: {AbsolutePath: "src/cli.ts"}
                }]
            }),
            JSON.stringify({
                step_index: 4,
                source: "MODEL",
                type: "VIEW_FILE",
                status: "ERROR",
                content: "file not found"
            })
        ];
        writeFileSync(ledgerPath, lines.join("\n") + "\n");

        const packetWithLedger: Packet = {
            ...dummyPacket,
            ledgerRef: ledgerPath,
            packet: {
                ...dummyPacket.packet,
                from: {
                    peer: "peer_test",
                    agent: "antigravity"
                }
            }
        };

        const result = injectCodexSession(packetWithLedger, mockHome, mockHome);
        const content = readFileSync(result.rolloutPath, "utf8").trim().split("\n");

        // The rollout should contain:
        // 1. session_meta
        // 2. event_msg (user message: Run test)
        // 3. event_msg (agent message: I will call run_command)
        // 4. response_item (function_call: exec_command with cmd: pnpm test)
        // 5. response_item (function_call_output: Process exited with code 0)
        // 6. event_msg (agent message: I will view file)
        // 7. response_item (function_call: exec_command with cmd: cat src/cli.ts)
        // 8. response_item (function_call_output: Process exited with code 1)
        // 9. event_msg (resume message)
        // 10. turn_context

        assert.equal(content.length, 10);

        const userMsg = JSON.parse(content[1]);
        assert.equal(userMsg.payload.message, "Run test");

        const agentMsg = JSON.parse(content[2]);
        assert.equal(agentMsg.payload.message, "I will call run_command");

        const toolCall1 = JSON.parse(content[3]);
        assert.equal(toolCall1.payload.type, "function_call");
        assert.equal(toolCall1.payload.name, "exec_command");
        const args1 = JSON.parse(toolCall1.payload.arguments);
        assert.equal(args1.cmd, "pnpm test");

        const output1 = JSON.parse(content[4]);
        assert.equal(output1.payload.type, "function_call_output");
        assert.ok(output1.payload.output.startsWith("Process exited with code 0"));
        assert.ok(output1.payload.output.includes("1 passing"));

        const toolCall2 = JSON.parse(content[6]);
        assert.equal(toolCall2.payload.type, "function_call");
        assert.equal(toolCall2.payload.name, "exec_command");
        const args2 = JSON.parse(toolCall2.payload.arguments);
        assert.equal(args2.cmd, "cat src/cli.ts");

        const output2 = JSON.parse(content[7]);
        assert.equal(output2.payload.type, "function_call_output");
        assert.ok(output2.payload.output.startsWith("Process exited with code 1"));
        assert.ok(output2.payload.output.includes("file not found"));
    });
});
