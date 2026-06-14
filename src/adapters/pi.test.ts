import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {parsePiSession, resolvePiToolNames} from "./pi.js";

/** Pi SessionEntry JSONL (research-derived shape). One entry per line. */
const FIXTURE = [
    {type: "message", sessionId: "pi-abc123", cwd: "/work/repo", timestamp: "2026-06-14T10:00:00.000Z",
        message: {role: "user", content: "Add rate limiting to the API gateway"}},
    {type: "message", timestamp: "2026-06-14T10:00:01.000Z",
        message: {role: "assistant", content: [
            {type: "text", text: "I'll read the middleware first."},
            {type: "toolCall", id: "call_1", name: "read_file", arguments: {path: "src/middleware.ts"}},
        ]}},
    {type: "message", timestamp: "2026-06-14T10:00:02.000Z",
        message: {role: "toolResult", toolCallId: "call_1", content: [
            {type: "text", text: "export const middleware = [...]"},
        ]}},
    {type: "message", timestamp: "2026-06-14T10:00:03.000Z",
        message: {role: "user", content: [{type: "text", text: "looks good, continue"}]}},
    {type: "message", timestamp: "2026-06-14T10:00:04.000Z",
        message: {role: "assistant", content: [
            // In-flight: a call with no matching toolResult yet.
            {type: "toolCall", id: "call_2", name: "write_file", arguments: {path: "src/rate-limit.ts"}},
        ]}},
].map((entry) => JSON.stringify(entry)).join("\n");

describe("pi adapter", () => {
    it("normalizes a session into the ledger vocabulary", () => {
        const ledger = parsePiSession(FIXTURE, "/fake/pi-abc123.jsonl");

        assert.equal(ledger.agent, "pi");
        // sessionId from the entry wins over the filename.
        assert.equal(ledger.sessionId, "pi-abc123");
        assert.equal(ledger.cwd, "/work/repo");
        assert.equal(ledger.sourcePath, "/fake/pi-abc123.jsonl");

        const types = ledger.events.map((event) => event.type);
        assert.equal(types[0], "task.started");
        assert.equal(types.filter((type) => type === "message.user").length, 1);
        assert.equal(types.filter((type) => type === "message.assistant").length, 1);
        assert.equal(types.filter((type) => type === "tool.called").length, 2);
        assert.equal(types.filter((type) => type === "tool.completed").length, 1);
    });

    it("carries timestamps and string-or-parts user content", () => {
        const ledger = parsePiSession(FIXTURE);
        const started = ledger.events[0];
        assert.equal(started?.at, "2026-06-14T10:00:00.000Z");
        assert.equal(started?.content, "Add rate limiting to the API gateway");

        const secondUser = ledger.events.find((event) => event.type === "message.user");
        assert.equal(secondUser?.content, "looks good, continue");
    });

    it("resolves tool.completed names from the matching call by callId", () => {
        const ledger = resolvePiToolNames(parsePiSession(FIXTURE));

        const completed = ledger.events.find((event) => event.type === "tool.completed");
        assert.equal(completed?.tool?.callId, "call_1");
        // Name back-filled from the tool.called sharing the callId.
        assert.equal(completed?.tool?.name, "read_file");
        assert.match(completed?.tool?.outcome ?? "", /middleware/);

        // The in-flight write_file call has no completion → dangles.
        const calls = ledger.events.filter((event) => event.type === "tool.called");
        assert.equal(calls[1]?.tool?.name, "write_file");
        assert.equal(ledger.events.filter((event) => event.type === "tool.completed").length, 1);
    });

    it("tolerates blank lines and malformed entries", () => {
        const messy = `\n${JSON.stringify({type: "message", message: {role: "user", content: "hi"}})}\nnot json\n{}\n`;
        const ledger = parsePiSession(messy);
        assert.equal(ledger.events.filter((event) => event.type === "task.started").length, 1);

        assert.equal(parsePiSession("").events.length, 0);
        assert.equal(parsePiSession("not json at all").events.length, 0);
    });
});
