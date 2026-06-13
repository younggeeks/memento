import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {parseCodexRollout, resolveCodexToolNames} from "./codex.js";

/**
 * Fixture mirrors REAL rollout lines (codex cli 0.104.x, captured 2026):
 * {timestamp, type, payload}; function_call.arguments is a JSON STRING;
 * failures are detectable via "Process exited with code N" in the output.
 */
const FIXTURE = [
    {timestamp: "2026-06-01T10:00:00.000Z", type: "session_meta", payload: {
        id: "019c946a-aaaa-bbbb-cccc-000000000001", cwd: "/Users/dev/proj",
        originator: "codex", cli_version: "0.104.0", model_provider: "openai"}},
    {timestamp: "2026-06-01T10:00:01.000Z", type: "event_msg", payload: {
        type: "task_started", turn_id: "t-1", model_context_window: 258400}},
    {timestamp: "2026-06-01T10:00:02.000Z", type: "event_msg", payload: {
        type: "user_message", message: "Add input validation to the signup form"}},
    {timestamp: "2026-06-01T10:00:03.000Z", type: "event_msg", payload: {
        type: "agent_message", message: "Checking the form component first.", phase: "commentary"}},
    {timestamp: "2026-06-01T10:00:04.000Z", type: "response_item", payload: {
        type: "function_call", name: "exec_command",
        arguments: "{\"cmd\":\"rg -n validate src/forms\",\"workdir\":\"/Users/dev/proj\"}",
        call_id: "call_AAA"}},
    {timestamp: "2026-06-01T10:00:05.000Z", type: "response_item", payload: {
        type: "function_call_output", call_id: "call_AAA",
        output: "Command: rg -n validate src/forms\nProcess exited with code 0\nOutput:\nsrc/forms/signup.tsx:12: validate()"}},
    {timestamp: "2026-06-01T10:00:06.000Z", type: "response_item", payload: {
        type: "function_call", name: "exec_command",
        arguments: "{\"cmd\":\"pnpm test forms\",\"workdir\":\"/Users/dev/proj\"}",
        call_id: "call_BBB"}},
    {timestamp: "2026-06-01T10:00:07.000Z", type: "response_item", payload: {
        type: "function_call_output", call_id: "call_BBB",
        output: "Command: pnpm test forms\nProcess exited with code 1\nOutput:\n1 failing: signup validates email"}},
    // Developer/system context messages must NOT become ledger messages.
    {timestamp: "2026-06-01T10:00:08.000Z", type: "response_item", payload: {
        type: "message", role: "developer", content: [{type: "input_text", text: "<permissions instructions>"}]}},
    {timestamp: "2026-06-01T10:00:09.000Z", type: "event_msg", payload: {
        type: "token_count", total: 12345}},
    // In-flight: a call with no output yet.
    {timestamp: "2026-06-01T10:00:10.000Z", type: "response_item", payload: {
        type: "function_call", name: "apply_patch",
        arguments: "{\"file_path\":\"src/forms/signup.tsx\"}", call_id: "call_CCC"}},
    {timestamp: "2026-06-01T10:00:11.000Z", type: "unknown_future_type", payload: {whatever: true}},
].map((line) => JSON.stringify(line)).join("\n");

describe("codex adapter", () => {
    it("normalizes a rollout into the ledger vocabulary", () => {
        const ledger = resolveCodexToolNames(parseCodexRollout(FIXTURE, "/fake/rollout.jsonl"));

        assert.equal(ledger.agent, "codex");
        assert.equal(ledger.sessionId, "019c946a-aaaa-bbbb-cccc-000000000001");
        assert.equal(ledger.cwd, "/Users/dev/proj");

        const types = ledger.events.map((event) => event.type);
        assert.equal(types[0], "task.started");
        assert.equal(types.filter((type) => type === "message.user").length, 1);
        assert.equal(types.filter((type) => type === "message.assistant").length, 1);
        assert.equal(types.filter((type) => type === "tool.called").length, 3);
        assert.equal(types.filter((type) => type === "tool.completed").length, 1);
        assert.equal(types.filter((type) => type === "tool.failed").length, 1);
    });

    it("parses the arguments JSON string and detects nonzero exit codes", () => {
        const ledger = resolveCodexToolNames(parseCodexRollout(FIXTURE));

        const failed = ledger.events.find((event) => event.type === "tool.failed");
        assert.equal(failed?.tool?.name, "exec_command");
        assert.equal(failed?.tool?.target, "pnpm test forms");
        assert.match(failed?.tool?.outcome ?? "", /1 failing/);

        const ok = ledger.events.find((event) => event.type === "tool.completed");
        assert.equal(ok?.tool?.target, "rg -n validate src/forms");
    });

    it("skips developer context and reasoning noise, keeps the in-flight call dangling", () => {
        const ledger = resolveCodexToolNames(parseCodexRollout(FIXTURE));

        // No ledger message contains the developer permissions blob.
        assert.equal(
            ledger.events.some((event) => event.content?.includes("permissions instructions")),
            false,
        );

        // call_CCC (apply_patch) has no output → stays unresolved for the
        // compiler's in-flight detection.
        const calls = ledger.events.filter((event) => event.type === "tool.called");
        assert.equal(calls[2]?.tool?.callId, "call_CCC");
        assert.equal(calls[2]?.tool?.target, "src/forms/signup.tsx");
        const resolved = ledger.events.filter(
            (event) => (event.type === "tool.completed" || event.type === "tool.failed")
                && event.tool?.callId === "call_CCC",
        );
        assert.equal(resolved.length, 0);
    });
});
