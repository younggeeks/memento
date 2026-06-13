import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {parseGeminiCheckpoint} from "./gemini.js";

/** GenAI Content array as written by /chat save (research-derived shape). */
const FIXTURE = JSON.stringify([
    {role: "user", parts: [{text: "Add rate limiting to the API gateway"}]},
    {role: "model", parts: [
        {text: "I'll check the middleware setup first."},
        {functionCall: {name: "read_file", args: {path: "src/middleware.ts"}}},
    ]},
    {role: "user", parts: [
        {functionResponse: {name: "read_file", response: {output: "export const middleware = [...]"}}},
    ]},
    {role: "model", parts: [
        {functionCall: {name: "run_shell_command", args: {command: "npm test"}}},
    ]},
    {role: "user", parts: [
        {functionResponse: {name: "run_shell_command", response: {error: "3 tests failed: rate-limit.test.ts"}}},
    ]},
    {role: "model", parts: [
        // In-flight: a call with no response yet.
        {functionCall: {name: "write_file", args: {path: "src/rate-limit.ts"}}},
    ]},
]);

describe("gemini adapter", () => {
    it("normalizes a checkpoint into the ledger vocabulary", () => {
        const ledger = parseGeminiCheckpoint(FIXTURE, "/fake/checkpoint-tag.json");

        assert.equal(ledger.agent, "gemini-cli");
        assert.equal(ledger.sessionId, "checkpoint-tag");

        const types = ledger.events.map((event) => event.type);
        assert.equal(types[0], "task.started");
        assert.equal(types.filter((type) => type === "message.user").length, 1);
        assert.equal(types.filter((type) => type === "message.assistant").length, 1);
        assert.equal(types.filter((type) => type === "tool.called").length, 3);
        assert.equal(types.filter((type) => type === "tool.completed").length, 1);
        assert.equal(types.filter((type) => type === "tool.failed").length, 1);
    });

    it("correlates responses to calls by name and detects error responses", () => {
        const ledger = parseGeminiCheckpoint(FIXTURE);

        const completed = ledger.events.find((event) => event.type === "tool.completed");
        assert.equal(completed?.tool?.name, "read_file");
        assert.match(completed?.tool?.outcome ?? "", /middleware/);

        const failed = ledger.events.find((event) => event.type === "tool.failed");
        assert.equal(failed?.tool?.name, "run_shell_command");
        assert.match(failed?.tool?.outcome ?? "", /3 tests failed/);

        // Both resolved pairs share a callId between call and result.
        const calls = ledger.events.filter((event) => event.type === "tool.called");
        assert.equal(calls[0]?.tool?.callId, completed?.tool?.callId);
        assert.equal(calls[1]?.tool?.callId, failed?.tool?.callId);

        // write_file never got a response → dangles for in-flight detection.
        assert.equal(calls[2]?.tool?.name, "write_file");
        assert.equal(calls[2]?.tool?.target, "src/rate-limit.ts");
    });

    it("tolerates wrapped and malformed inputs", () => {
        const wrapped = parseGeminiCheckpoint(JSON.stringify({
            history: [{role: "user", parts: [{text: "hello"}]}],
        }));
        assert.equal(wrapped.events.filter((event) => event.type === "message.user").length, 1);

        assert.equal(parseGeminiCheckpoint("not json").events.length, 0);
        assert.equal(parseGeminiCheckpoint("{}").events.length, 0);
    });
});
