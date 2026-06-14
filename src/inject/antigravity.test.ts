import {describe, it, before, after} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync, existsSync, mkdirSync, writeFileSync} from "node:fs";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {injectAntigravitySession} from "./antigravity.js";
import type {Packet} from "../packet.js";

function readVarint(buffer: Buffer, offset: number): {value: number; offset: number} {
    let value = 0;
    let shift = 0;

    while (offset < buffer.length) {
        const byte = buffer[offset++];
        value |= (byte & 0x7f) << shift;

        if ((byte & 0x80) === 0) {
            return {value, offset};
        }

        shift += 7;
    }

    throw new Error("Unterminated varint");
}

function readLengthDelimited(buffer: Buffer, offset: number): {value: Buffer; offset: number} {
    const length = readVarint(buffer, offset);
    const end = length.offset + length.value;
    return {value: buffer.subarray(length.offset, end), offset: end};
}

function readFirstSummaryWrapper(encodedSummaries: Buffer): {summaryB64: string; summaryLength: number} {
    const entryTag = readVarint(encodedSummaries, 0);
    assert.equal(entryTag.value, (1 << 3) | 2);

    const entry = readLengthDelimited(encodedSummaries, entryTag.offset);
    let offset = 0;
    let wrapper: Buffer | undefined;

    while (offset < entry.value.length) {
        const tag = readVarint(entry.value, offset);
        const field = tag.value >> 3;
        const wireType = tag.value & 0x07;
        offset = tag.offset;

        if (field === 2 && wireType === 2) {
            const result = readLengthDelimited(entry.value, offset);
            wrapper = result.value;
            offset = result.offset;
        } else if (wireType === 2) {
            offset = readLengthDelimited(entry.value, offset).offset;
        } else if (wireType === 0) {
            offset = readVarint(entry.value, offset).offset;
        } else {
            throw new Error(`Unsupported wire type ${wireType}`);
        }
    }

    assert.ok(wrapper);

    const summaryTag = readVarint(wrapper, 0);
    assert.equal(summaryTag.value, (1 << 3) | 2);
    const summary = readLengthDelimited(wrapper, summaryTag.offset);

    const lengthTag = readVarint(wrapper, summary.offset);
    assert.equal(lengthTag.value, (2 << 3) | 0);
    const summaryLength = readVarint(wrapper, lengthTag.offset);

    return {summaryB64: summary.value.toString("utf8"), summaryLength: summaryLength.value};
}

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

describe("Antigravity Session Injection", () => {
    let mockHome: string;

    before(() => {
        mockHome = mkdtempSync(join(tmpdir(), "memento-inject-agy-"));
    });

    after(() => rmSync(mockHome, {recursive: true, force: true}));

    it("injects transcript and pb file successfully", () => {
        const result = injectAntigravitySession(dummyPacket, mockHome, mockHome);

        assert.ok(result.sessionId);
        assert.ok(result.transcriptPath);
        assert.ok(existsSync(result.transcriptPath));
        assert.ok(existsSync(join(mockHome, ".gemini", "antigravity-ide", "conversations", `${result.sessionId}.pb`)));

        // Verify Transcript contents
        const content = readFileSync(result.transcriptPath, "utf8").trim().split("\n");
        assert.equal(content.length, 1); // 1 continuation user message request
        
        const turn = JSON.parse(content[0]);
        assert.equal(turn.type, "USER_INPUT");
        assert.ok(turn.content.includes("continuing a task another agent started"));
    });

    it("translates ledger events back to Antigravity format", () => {
        // Create a temporary rollout JSONL to simulate ledgerRef loading
        const tempLedgerDir = join(mockHome, "temp-ledger-codex");
        mkdirSync(tempLedgerDir, {recursive: true});
        const ledgerPath = join(tempLedgerDir, "rollout.jsonl");

        const lines = [
            JSON.stringify({
                timestamp: "2026-06-12T18:59:03.688Z",
                type: "event_msg",
                payload: {
                    type: "user_message",
                    message: "Run tests"
                }
            }),
            JSON.stringify({
                timestamp: "2026-06-12T18:59:03.688Z",
                type: "event_msg",
                payload: {
                    type: "agent_message",
                    message: "I will execute pnpm test"
                }
            }),
            JSON.stringify({
                timestamp: "2026-06-12T18:59:03.688Z",
                type: "response_item",
                payload: {
                    type: "function_call",
                    name: "exec_command",
                    arguments: JSON.stringify({
                        cmd: "pnpm test",
                        workdir: "/fake"
                    }),
                    call_id: "call_1"
                }
            }),
            JSON.stringify({
                timestamp: "2026-06-12T18:59:03.688Z",
                type: "response_item",
                payload: {
                    type: "function_call_output",
                    call_id: "call_1",
                    output: "Process exited with code 0\nOutput:\n3 passing"
                }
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
                    agent: "codex"
                }
            }
        };

        const result = injectAntigravitySession(packetWithLedger, mockHome, mockHome);
        const content = readFileSync(result.transcriptPath, "utf8").trim().split("\n");

        // The transcript should contain:
        // 1. USER_INPUT (Run tests)
        // 2. PLANNER_RESPONSE (I will execute pnpm test + tool_calls)
        // 3. RUN_COMMAND (3 passing)
        // 4. USER_INPUT (continuation instructions)
        assert.equal(content.length, 4);

        const step0 = JSON.parse(content[0]);
        assert.equal(step0.type, "USER_INPUT");
        assert.ok(step0.content.includes("Run tests"));

        const step1 = JSON.parse(content[1]);
        assert.equal(step1.type, "PLANNER_RESPONSE");
        assert.equal(step1.content, "I will execute pnpm test");
        assert.equal(step1.tool_calls.length, 1);
        assert.equal(step1.tool_calls[0].name, "run_command");
        assert.equal(step1.tool_calls[0].args.CommandLine, "pnpm test");

        const step2 = JSON.parse(content[2]);
        assert.equal(step2.type, "RUN_COMMAND");
        assert.equal(step2.content, "3 passing");
        assert.equal(step2.status, "DONE");
    });

    it("updates global state vscdb database when it exists", () => {
        const dbDir = process.platform === "darwin"
            ? join(mockHome, "Library", "Application Support", "Antigravity IDE", "User", "globalStorage")
            : process.platform === "win32"
                ? join(mockHome, "AppData", "Roaming", "Antigravity IDE", "User", "globalStorage")
                : join(mockHome, ".config", "Antigravity IDE", "User", "globalStorage");

        mkdirSync(dbDir, {recursive: true});
        const dbPath = join(dbDir, "state.vscdb");

        // Create a mock state.vscdb sqlite database
        const require = createRequire(import.meta.url);
        const {DatabaseSync} = require("node:sqlite");
        const db = new DatabaseSync(dbPath);
        db.prepare("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)").run();
        // Insert empty base64 for trajectorySummaries
        db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
            .run("antigravityUnifiedStateSync.trajectorySummaries", "");
        db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
            .run("unifiedStateSync.trajectorySummaries", "");
        db.close();

        const result = injectAntigravitySession(dummyPacket, mockHome, mockHome);
        assert.equal(result.sqliteUpdated, true);

        // Verify database has the entry
        const dbVerify = new DatabaseSync(dbPath);
        const row = dbVerify.prepare("SELECT value FROM ItemTable WHERE key = ?")
            .get("unifiedStateSync.trajectorySummaries") as {value: string};
        dbVerify.close();

        assert.ok(row && row.value.length > 0);
        // The value should decode as valid base64
        const decoded = Buffer.from(row.value, "base64");
        assert.ok(decoded.length > 0);

        const wrapper = readFirstSummaryWrapper(decoded);
        assert.equal(wrapper.summaryLength, wrapper.summaryB64.length);
        assert.ok(Buffer.from(wrapper.summaryB64, "base64").toString("utf8").includes("Memento Handoff: Test Task Title"));
    });
});
