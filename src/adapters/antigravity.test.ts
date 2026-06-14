import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {extractProtoStrings, parseAntigravitySteps, loadAntigravityJsonlLedger, cleanAntigravityContent} from "./antigravity.js";
import {writeFileSync, mkdirSync, rmSync} from "node:fs";
import {join} from "node:path";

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

describe("antigravity JSONL parsing", () => {
    it("parses JSONL lines into a ledger structure correctly", () => {

        const tempDir = join(process.cwd(), "temp_brain", "test-uuid-1234", ".system_generated", "logs");
        mkdirSync(tempDir, {recursive: true});

        const filePath = join(tempDir, "transcript.jsonl");
        const lines = [
            JSON.stringify({
                step_index: 0,
                source: "USER_EXPLICIT",
                type: "USER_INPUT",
                status: "DONE",
                created_at: "2026-06-12T18:39:46Z",
                content: "Implement subtraction function"
            }),
            JSON.stringify({
                step_index: 1,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                created_at: "2026-06-12T18:39:47Z",
                content: "I will call run_command",
                tool_calls: [{
                    name: "run_command",
                    args: {CommandLine: "\"pnpm test\"", Cwd: "\"/Users/dev/proj\""},
                    toolAction: "Running tests"
                }]
            }),
            JSON.stringify({
                step_index: 2,
                source: "MODEL",
                type: "RUN_COMMAND",
                status: "DONE",
                created_at: "2026-06-12T18:39:48Z",
                content: "1 passing"
            }),
            JSON.stringify({
                step_index: 3,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                created_at: "2026-06-12T18:39:49Z",
                content: "Complete!"
            })
        ];

        writeFileSync(filePath, lines.join("\n") + "\n");

        try {
            const ledger = loadAntigravityJsonlLedger(filePath);
            assert.equal(ledger.agent, "antigravity");
            assert.equal(ledger.sessionId, "test-uuid-1234");
            assert.equal(ledger.cwd, "/Users/dev/proj");
            assert.equal(ledger.events.length, 6);

            assert.equal(ledger.events[0].type, "task.started");
            assert.equal(ledger.events[1].type, "message.user");
            
            assert.equal(ledger.events[2].type, "message.assistant");
            assert.equal(ledger.events[2].content, "I will call run_command");

            assert.equal(ledger.events[3].type, "tool.called");
            assert.equal(ledger.events[3].tool?.name, "run_command");
            assert.equal(ledger.events[3].tool?.input?.CommandLine, "pnpm test");

            assert.equal(ledger.events[4].type, "tool.completed");
            assert.equal(ledger.events[4].tool?.name, "run_command");
            assert.equal(ledger.events[4].tool?.outcome, "1 passing");

            assert.equal(ledger.events[5].type, "message.assistant");
            assert.equal(ledger.events[5].content, "Complete!");
        } finally {
            try {
                rmSync(join(process.cwd(), "temp_brain"), {recursive: true, force: true});
            } catch {}
        }
    });
});

describe("antigravity content cleaning", () => {
    it("extracts content inside <USER_REQUEST> tags", () => {
        const raw = `<USER_REQUEST>\nHello World!\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nInfo\n</ADDITIONAL_METADATA>`;
        assert.equal(cleanAntigravityContent(raw), "Hello World!");
    });

    it("strips system tags when no <USER_REQUEST> is present", () => {
        const raw = `Raw message text\n<ADDITIONAL_METADATA>some data</ADDITIONAL_METADATA>`;
        assert.equal(cleanAntigravityContent(raw), "Raw message text");
    });

    it("cleans Memento markdown resume prompt template", () => {
        const raw = `You are continuing a task another agent started. The handoff packet
below is the authoritative state. Before doing anything else:

1. Verify the workspace: run git status and git diff --stat
...

## Objective

Migrate auth module from callbacks to async/await

## Constraints
- Constraint 1
`;
        assert.equal(cleanAntigravityContent(raw), "Migrate auth module from callbacks to async/await");
    });

    it("cleans Memento prose label continuation prompt template", () => {
        const raw = `You are continuing a task another agent started. Here is the objective and immediate next steps:

Objective:
Implement subtract function

Next steps:
1. Step one
`;
        assert.equal(cleanAntigravityContent(raw), "Implement subtract function");
    });
});

