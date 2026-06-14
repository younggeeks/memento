import {describe, it, before, after} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync, existsSync, mkdirSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {injectCodexSession} from "./codex.js";
import type {Packet} from "../packet.js";
import {createRequire} from "node:module";

const dummyPacket: Packet = {
    memento: "1.0",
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
        mockHome = mkdtempSync(join(tmpdir(), "memento-inject-"));
        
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

        // Verify rollout contents by structure (not fixed positions)
        const records = readFileSync(result.rolloutPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));

        const meta = records[0];
        assert.equal(meta.type, "session_meta");
        assert.equal(meta.payload.id, result.sessionId);
        // session_meta must carry the fields Codex needs to resume
        assert.equal(meta.payload.model_provider, "openai");

        // The resume prompt must reach the MODEL as a response_item message —
        // not only the TUI event log — or the continuing agent sees nothing.
        const resumeItem = records.find(
            (r: any) => r.type === "response_item" && r.payload?.type === "message" &&
                r.payload.role === "user" &&
                JSON.stringify(r.payload.content).includes("continuing a task another agent started"),
        );
        assert.ok(resumeItem, "resume prompt must be a response_item message, not just event_msg");

        // It should also appear in the TUI event log, and a turn_context must close it
        assert.ok(records.some((r: any) => r.type === "event_msg" && r.payload?.message?.includes("continuing a task")));
        assert.ok(records.some((r: any) => r.type === "turn_context"));

        // Verify SQLite record
        const require = createRequire(import.meta.url);
        const {DatabaseSync} = require("node:sqlite");
        const db = new DatabaseSync(join(mockHome, ".codex", "state_5.sqlite"), {readOnly: true});
        const rows = db.prepare("SELECT * FROM threads WHERE id = ?").all(result.sessionId) as any[];
        db.close();

        assert.equal(rows.length, 1);
        assert.equal(rows[0].rollout_path, result.rolloutPath);
        assert.equal(rows[0].title, "Memento Handoff: Test Task Title");

        // Verify session index
        const indexContent = readFileSync(join(mockHome, ".codex", "session_index.jsonl"), "utf8").trim();
        const indexData = JSON.parse(indexContent);
        assert.equal(indexData.id, result.sessionId);
        assert.equal(indexData.thread_name, "Memento Handoff: Test Task Title");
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
        const records = readFileSync(result.rolloutPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));

        // Messages must reach the model as response_item messages (the resume
        // context), in addition to the TUI event_msg log.
        const msgItems = records.filter((r: any) => r.type === "response_item" && r.payload?.type === "message");
        const textOf = (m: any) => m.payload.content.map((c: any) => c.text).join("");
        assert.ok(msgItems.some((m: any) => m.payload.role === "user" && textOf(m) === "Run test"));
        assert.ok(msgItems.some((m: any) => m.payload.role === "assistant" && textOf(m).includes("I will call run_command")));
        assert.ok(msgItems.some((m: any) => m.payload.role === "assistant" && textOf(m).includes("I will view file")));

        // Tool calls translate to exec_command function_calls
        const calls = records.filter((r: any) => r.type === "response_item" && r.payload?.type === "function_call");
        const cmds = calls.map((c: any) => JSON.parse(c.payload.arguments).cmd);
        assert.ok(cmds.includes("pnpm test"));
        assert.ok(cmds.includes("cat src/cli.ts"));

        // Outcomes translate to function_call_output with exit codes
        const outs = records
            .filter((r: any) => r.type === "response_item" && r.payload?.type === "function_call_output")
            .map((o: any) => o.payload.output);
        assert.ok(outs.some((o: string) => o.startsWith("Process exited with code 0") && o.includes("1 passing")));
        assert.ok(outs.some((o: string) => o.startsWith("Process exited with code 1") && o.includes("file not found")));

        // TUI event log still carries the user/agent messages
        assert.ok(records.some((r: any) => r.type === "event_msg" && r.payload?.type === "user_message"));
    });
});
