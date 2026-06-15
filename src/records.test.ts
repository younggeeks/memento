import {describe, it} from "node:test";
import assert from "node:assert/strict";
import type {Packet} from "./packet.js";
import {recallRecords, recordsFromPacket, requireScope, scopeFromPacket, selectRecords} from "./records.js";

function fixturePacket(): Packet {
    return {
        memento: "1.0",
        packet: {
            id: "cp_TEST", taskId: "task_TEST", workspaceId: "ws_abc",
            scope: "workspace", createdAt: "2026-06-15T10:00:00.000Z",
            reason: "operator_switch",
            from: {peer: "peer_claude", agent: "claude-code", human: "sam"},
            seq: 0, parent: null,
        },
        task: {title: "Add healthcheck", objective: "Add a /health endpoint", constraints: ["no new deps"], acceptance: []},
        plan: {steps: [{n: 1, desc: "wire route", status: "in_progress"}]},
        decisions: [{what: "use express", why: "already a dep"}],
        workspace: {
            git: {remote: null, branch: "main", headSha: "abc123", snapshotRef: "refs/memento/cp_TEST", dirtyDigest: "sha256:x", dirty: [{path: "src/server.ts", state: "modified"}]},
            commands: {test: "pnpm test"},
        },
        toolState: {
            completed: [{tool: "read_file", target: "src/server.ts", outcome: "const app = express()"}],
            inFlight: [{tool: "edit_file", target: "src/server.ts", disposition: "not applied"}],
            approvals: {granted_session: [], pending: [], denied: [{tool: "bash", target: "rm -rf", note: "blocked"}]},
        },
        memory: {inline: []},
        next: ["finish the route"],
        warnings: [],
        fidelity: "structural",
        redaction: {applied: true, rules: [], count: 0},
    };
}

describe("typed memory records", () => {
    it("projects a packet into the six-type record model", () => {
        const records = recordsFromPacket(fixturePacket());
        const byType = (t: string): number => records.filter((r) => r.type === t).length;

        // state is always present; the rest reflect what the session carried.
        assert.equal(byType("state"), 1);
        assert.equal(byType("guideline"), 2);  // 1 constraint + 1 denied tool
        assert.equal(byType("memory"), 1);     // 1 decision
        assert.equal(byType("message"), 1);    // 1 completed tool
        assert.equal(byType("preference"), 1); // 1 workspace command
        assert.equal(byType("fact"), 0);       // reserved for AGENTS.md ingestion

        const state = records.find((r) => r.type === "state");
        assert.equal(state?.type, "state");
        if (state?.type === "state") {
            assert.equal(state.task, "Add a /health endpoint");
            assert.equal(state.git?.snapshotRef, "refs/memento/cp_TEST");
            assert.equal(state.inflight[0]?.tool, "edit_file");
        }
    });

    it("carries agent as provenance, not scope", () => {
        const records = recordsFromPacket(fixturePacket());
        assert.ok(records.every((r) => r.agent === "claude-code"));
        // agent is NOT a scope field.
        const scope = scopeFromPacket(fixturePacket());
        assert.deepEqual(Object.keys(scope).sort(), ["branch", "repo", "tenant", "user"]);
        assert.equal(scope.repo, "ws_abc");
        assert.equal(scope.branch, "main");
        assert.equal(scope.user, "sam");
    });

    it("enforces scope as a hard predicate", () => {
        // missing branch key throws (null is allowed, absent is not).
        assert.throws(() => requireScope({tenant: "local", user: "sam", repo: "ws_abc"}, "test"), /missing branch/);
        // empty repo throws.
        assert.throws(() => requireScope({tenant: "local", user: "sam", repo: "", branch: null}, "test"), /missing repo/);
        // detached HEAD (branch: null) is valid.
        assert.doesNotThrow(() => requireScope({tenant: "local", user: "sam", repo: "ws_abc", branch: null}, "test"));
    });

    it("selects by scope, with agent as an optional provenance filter", () => {
        const records = recordsFromPacket(fixturePacket());
        const scope = scopeFromPacket(fixturePacket());

        // exact scope returns everything...
        assert.equal(selectRecords(records, scope).length, records.length);

        // ...a different branch returns nothing (hard predicate).
        assert.equal(selectRecords(records, {...scope, branch: "feature/x"}).length, 0);

        // type filter narrows.
        assert.equal(selectRecords(records, scope, {types: ["state"]}).length, 1);

        // cross-agent: querying as a DIFFERENT agent still returns claude-code's
        // work — scope has no agent, so the handoff surfaces.
        assert.equal(selectRecords(records, scope).every((r) => r.agent === "claude-code"), true);
        // but an explicit provenance filter can exclude it.
        assert.equal(selectRecords(records, scope, {agent: "codex"}).length, 0);

        // selecting without a complete scope is a query error.
        assert.throws(() => selectRecords(records, {tenant: "local"}), /incomplete scope/);
    });

    it("recalls records ranked by query relevance", () => {
        const records = recordsFromPacket(fixturePacket());
        const scope = scopeFromPacket(fixturePacket());

        // "express" appears in the decision (memory) and the read_file outcome (message).
        const hits = recallRecords(records, "express", scope);
        assert.ok(hits.length >= 2);
        assert.ok(hits.every((h) => h.score > 0));
        assert.ok(hits.some((h) => h.record.type === "memory"));
        assert.ok(hits.some((h) => h.record.type === "message"));
        // an unrelated token matches nothing.
        assert.equal(recallRecords(records, "kubernetes", scope).length, 0);
    });

    it("with no query, surfaces working memory first", () => {
        const records = recordsFromPacket(fixturePacket());
        const scope = scopeFromPacket(fixturePacket());
        const hits = recallRecords(records, "", scope, {limit: 3});
        assert.equal(hits[0]?.record.type, "state");
    });

    it("recall honors the scope predicate", () => {
        const records = recordsFromPacket(fixturePacket());
        const scope = scopeFromPacket(fixturePacket());
        assert.equal(recallRecords(records, "express", {...scope, branch: "other"}).length, 0);
    });
});
