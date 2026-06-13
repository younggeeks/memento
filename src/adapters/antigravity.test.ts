import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {extractProtoStrings, parseAntigravitySteps} from "./antigravity.js";

/** Hand-encode a tiny protobuf: field 1 = string, field 2 = submessage(field 1 = string). */
function protoFixture(): Buffer {
    const str = (field: number, text: string): Buffer => {
        const body = Buffer.from(text, "utf8");
        return Buffer.concat([Buffer.from([(field << 3) | 2, body.length]), body]);
    };
    const inner = str(1, "nested hello world");
    const sub = Buffer.concat([Buffer.from([(2 << 3) | 2, inner.length]), inner]);
    return Buffer.concat([str(1, "top-level message text"), sub]);
}

describe("antigravity proto walker", () => {
    it("extracts strings from top level and nested submessages", () => {
        const strings = extractProtoStrings(protoFixture());
        assert.ok(strings.includes("top-level message text"));
        assert.ok(strings.includes("nested hello world"));
    });

    it("returns nothing for garbage instead of throwing", () => {
        assert.deepEqual(extractProtoStrings(Buffer.from([0xff, 0xff, 0xff])), []);
        assert.deepEqual(extractProtoStrings(Buffer.alloc(0)), []);
    });
});

describe("antigravity step mapping", () => {
    it("maps user/model/tool steps using the empirical step_type table", () => {
        const ledger = parseAntigravitySteps([
            {stepType: 14, status: 3, hasError: false, strings: [
                "aac1e64b-cee4-484f-87cc-8d4a1c742888",
                "file:///Users/dev/proj/NOTES.md",
                "Add request tracing to the worker and keep the public API stable",
            ]},
            {stepType: 21, status: 3, hasError: false, strings: [
                "{\"CommandLine\":\"pnpm test\",\"Cwd\":\"/Users/dev/proj\",\"toolAction\":\"Running tests\"}",
                "3 passing, 0 failing — all good here",
            ]},
            {stepType: 8, status: 3, hasError: true, strings: [
                "{\"AbsolutePath\":\"/Users/dev/proj/src/worker.ts\",\"toolAction\":\"Viewing worker\"}",
                "ENOENT: no such file or directory",
            ]},
            {stepType: 15, status: 3, hasError: false, strings: [
                "f3bbb136-25d5-4fac-8a89-720c45b8c622",
                "Tracing added to the worker; tests green. Next: wire the exporter.",
            ]},
            {stepType: 98, status: 3, hasError: false, strings: ["# Conversation History injected"]},
        ], "/fake/abc123.db");

        assert.equal(ledger.agent, "antigravity");
        assert.equal(ledger.sessionId, "abc123");
        assert.equal(ledger.cwd, "/Users/dev/proj");

        const types = ledger.events.map((event) => event.type);
        assert.equal(types[0], "task.started");
        assert.equal(types.filter((type) => type === "tool.called").length, 2);
        assert.equal(types.filter((type) => type === "tool.completed").length, 1);
        assert.equal(types.filter((type) => type === "tool.failed").length, 1);

        // The attachment URI must not displace the prose.
        const user = ledger.events.find((event) => event.type === "message.user");
        assert.match(user?.content ?? "", /request tracing/);

        const run = ledger.events.find((event) => event.type === "tool.completed");
        assert.equal(run?.tool?.name, "run_command");
        assert.equal(run?.tool?.target, "pnpm test");
        assert.match(run?.tool?.outcome ?? "", /3 passing/);

        const failed = ledger.events.find((event) => event.type === "tool.failed");
        assert.equal(failed?.tool?.name, "view_file");

        // History-injection steps (98) never become messages.
        assert.equal(
            ledger.events.some((event) => event.content?.includes("Conversation History")),
            false,
        );
    });
});
