import {describe, it, before, after} from "node:test";
import assert from "node:assert/strict";
import {mkdirSync, readFileSync, rmSync, writeFileSync, existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {injectClaudeCode} from "./inject/claude-code.js";
import {injectSession, injectFromWorkspace} from "./inject.js";
import type {Packet} from "./packet.js";
import {sealPacket} from "./packet.js";

// ── Fixture packet ─────────────────────────────────────────────────────────────

function makePacket(): Packet {
    return sealPacket({
        memento: "1.0",
        packet: {
            id: "cp_TEST00001",
            taskId: "task_TEST00001",
            workspaceId: "ws_test",
            scope: "personal",
            seq: 0,
            parent: null,
            reason: "context_exhaustion",
            createdAt: "2026-06-12T12:00:00.000Z",
            from: {peer: "peer_test", agent: "claude-code"},
        },
        task: {
            title: "implement greet()",
            objective: "Write a greet function in greeting.js",
            constraints: ["do not touch version.js"],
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
        next: ["implement farewell()"],
        warnings: [],
        memory: {inline: []},
        fidelity: "narrative",
        redaction: {applied: false, count: 0, rules: []},
    });
}

// ── Claude Code injection ──────────────────────────────────────────────────────

describe("injectClaudeCode", () => {
    let tmpHome: string;
    let workspace: string;

    before(() => {
        tmpHome = join(tmpdir(), `memento-inject-cc-test-${Date.now()}`);
        workspace = join(tmpHome, "my-project");
        mkdirSync(workspace, {recursive: true});
    });

    after(() => {
        rmSync(tmpHome, {recursive: true, force: true});
    });

    it("writes a session JSONL in ~/.claude/projects/<encoded-cwd>/", () => {
        const packet = makePacket();
        const result = injectClaudeCode(packet, workspace, tmpHome);

        assert.match(result.sessionFile, /\.claude[/\\]projects[/\\]/);
        assert.ok(existsSync(result.sessionFile), "session file must exist");

        const lines = readFileSync(result.sessionFile, "utf8").trim().split("\n");
        assert.ok(lines.length >= 4, "at least 4 lines");

        const enqueue = JSON.parse(lines[0]);
        assert.equal(enqueue.type, "queue-operation");
        assert.equal(enqueue.operation, "enqueue");

        const dequeue = JSON.parse(lines[1]);
        assert.equal(dequeue.type, "queue-operation");
        assert.equal(dequeue.operation, "dequeue");

        const user = JSON.parse(lines[2]);
        assert.equal(user.type, "user");
        assert.equal(user.message.role, "user");
        assert.match(user.message.content, /continuing a task/i);
        assert.equal(user.parentUuid, null);

        const lastPrompt = JSON.parse(lines[3]);
        assert.equal(lastPrompt.type, "last-prompt");
        assert.equal(lastPrompt.leafUuid, user.uuid);
        assert.equal(lastPrompt.sessionId, user.sessionId);
    });
});

// ── injectSession dispatcher ───────────────────────────────────────────────────

describe("injectSession dispatcher (claude-code)", () => {
    let tmpHome: string;
    let workspace: string;

    before(() => {
        tmpHome = join(tmpdir(), `memento-inject-disp-${Date.now()}`);
        workspace = join(tmpHome, "ws");
        mkdirSync(workspace, {recursive: true});
    });

    after(() => {
        rmSync(tmpHome, {recursive: true, force: true});
    });

    it("routes to claude-code and returns the session file", () => {
        const packet = makePacket();
        const result = injectSession(packet, "claude-code", workspace, tmpHome);

        assert.equal(result.target, "claude-code");
        assert.ok(existsSync(result.sessionFile));
        assert.match(result.hint, /claude code/i);
    });
});

// ── injectFromWorkspace ────────────────────────────────────────────────────────

describe("injectFromWorkspace", () => {
    let tmpHome: string;
    let workspace: string;

    before(() => {
        tmpHome = join(tmpdir(), `memento-inject-ws-${Date.now()}`);
        workspace = join(tmpHome, "testws");
        mkdirSync(workspace, {recursive: true});
    });

    after(() => {
        rmSync(tmpHome, {recursive: true, force: true});
    });

    it("throws when no packet exists", () => {
        assert.throws(() => injectFromWorkspace(workspace, "claude-code", tmpHome), /no packet/i);
    });

    it("writes the session file when a packet exists", () => {
        const packet = makePacket();
        const mementoDir = join(workspace, ".memento");
        mkdirSync(mementoDir, {recursive: true});
        writeFileSync(join(mementoDir, "handoff.json"), JSON.stringify(packet), "utf8");

        const result = injectFromWorkspace(workspace, "claude-code", tmpHome);
        assert.ok(existsSync(result.sessionFile));
    });
});
