import {describe, it, before, after} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {loadOpencodeLedger, latestOpencodeSession} from "./opencode.js";

/**
 * opencode stores a session as many JSON files:
 *   <storage>/message/<sessionID>/msg_*.json
 *   <storage>/part/<messageID>/prt_*.json
 * We materialize a synthetic store on disk and point the adapter at the
 * session's message directory.
 */
let home: string;
let storage: string;
let sessionDir: string;

function writeJson(path: string, value: unknown): void {
    writeFileSync(path, JSON.stringify(value));
}

function message(dir: string, id: string, role: string, created: number, parts: unknown[]): void {
    writeJson(join(dir, `${id}.json`), {id, sessionID: "ses_abc", role, time: {created}});
    const partDir = join(storage, "part", id);
    mkdirSync(partDir, {recursive: true});
    parts.forEach((part, i) => writeJson(join(partDir, `prt_${i}.json`), part));
}

before(() => {
    home = mkdtempSync(join(tmpdir(), "memento-opencode-"));
    storage = join(home, ".local", "share", "opencode", "storage");
    sessionDir = join(storage, "message", "ses_abc");
    mkdirSync(sessionDir, {recursive: true});

    // Written out of time order to prove the adapter sorts by time.created.
    message(sessionDir, "msg_2", "assistant", 2000, [
        {type: "text", text: "I'll read the middleware first."},
        {type: "tool", tool: "read", callID: "call_1",
            state: {status: "completed", input: {path: "src/middleware.ts"}, output: "export const middleware = [...]"}},
    ]);
    message(sessionDir, "msg_1", "user", 1000, [{type: "text", text: "Add rate limiting"}]);
    message(sessionDir, "msg_3", "user", 3000, [{type: "text", text: "continue"}]);
    message(sessionDir, "msg_4", "assistant", 4000, [
        {type: "tool", tool: "bash", callID: "call_2",
            state: {status: "error", input: {command: "npm test"}, output: "3 tests failed"}},
        // In-flight: still running, so no completion/failure event.
        {type: "tool", tool: "write", callID: "call_3", state: {status: "running", input: {path: "src/rate-limit.ts"}}},
    ]);
});

after(() => rmSync(home, {recursive: true, force: true}));

describe("opencode adapter", () => {
    it("normalizes a file-per-message session into the ledger vocabulary", () => {
        const ledger = loadOpencodeLedger(sessionDir);

        assert.equal(ledger.agent, "opencode");
        assert.equal(ledger.sessionId, "ses_abc");
        assert.equal(ledger.sourcePath, sessionDir);

        const types = ledger.events.map((event) => event.type);
        // First user message (sorted by time) becomes task.started.
        assert.equal(types[0], "task.started");
        assert.equal(ledger.events[0]?.content, "Add rate limiting");
        assert.equal(types.filter((type) => type === "message.user").length, 1);
        assert.equal(types.filter((type) => type === "message.assistant").length, 1);
        assert.equal(types.filter((type) => type === "tool.called").length, 3);
        assert.equal(types.filter((type) => type === "tool.completed").length, 1);
        assert.equal(types.filter((type) => type === "tool.failed").length, 1);
    });

    it("maps tool state.status to completed/failed and skips running calls", () => {
        const ledger = loadOpencodeLedger(sessionDir);

        const completed = ledger.events.find((event) => event.type === "tool.completed");
        assert.equal(completed?.tool?.name, "read");
        assert.equal(completed?.tool?.callId, "call_1");
        assert.match(completed?.tool?.outcome ?? "", /middleware/);

        const failed = ledger.events.find((event) => event.type === "tool.failed");
        assert.equal(failed?.tool?.name, "bash");
        assert.equal(failed?.tool?.isError, true);
        assert.match(failed?.tool?.outcome ?? "", /3 tests failed/);

        // The running write call was emitted as called but has no terminal event.
        const writeCall = ledger.events.find((event) => event.type === "tool.called" && event.tool?.name === "write");
        assert.ok(writeCall);
    });

    it("discovers the newest session by message mtime", () => {
        const found = latestOpencodeSession("/irrelevant", home);
        assert.equal(found, sessionDir);
    });

    it("returns undefined when no store exists", () => {
        assert.equal(latestOpencodeSession("/irrelevant", join(home, "nope")), undefined);
    });
});
