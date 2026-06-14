import {describe, it, before, after} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {parseClaudeTranscript, resolveToolNames} from "./adapters/claude-code.js";
import {compilePacket} from "./compile.js";
import {verifySeal} from "./packet.js";
import {renderMarkdown, renderResumePrompt} from "./render.js";

/**
 * Inline fixture shaped like a real Claude Code transcript: a user task,
 * three tool round-trips (read ok, edit ok, bash FAILS), one in-flight edit
 * with no result, an assistant status, and a planted secret that must not
 * survive into the packet.
 */
const FIXTURE = [
    {type: "user", uuid: "u1", timestamp: "2026-06-12T10:00:00Z", sessionId: "sess-1", cwd: "/tmp/x", gitBranch: "main",
        message: {role: "user", content: "Migrate src/auth to async/await. Do not touch the public API."}},
    {type: "assistant", uuid: "a1", message: {role: "assistant", content: [
        {type: "text", text: "Reading the auth module first."},
        {type: "tool_use", id: "t1", name: "Read", input: {file_path: "src/auth/session.ts"}}]}},
    {type: "user", uuid: "u2", message: {role: "user", content: [
        {type: "tool_result", tool_use_id: "t1", content: "export function refresh(cb) { ... }"}]}},
    {type: "assistant", uuid: "a2", message: {role: "assistant", content: [
        {type: "tool_use", id: "t2", name: "Edit", input: {file_path: "src/auth/session.ts"}}]}},
    {type: "user", uuid: "u3", message: {role: "user", content: [
        {type: "tool_result", tool_use_id: "t2", content: "Edit applied: refresh() converted"}]}},
    {type: "assistant", uuid: "a3", message: {role: "assistant", content: [
        {type: "tool_use", id: "t3", name: "Bash", input: {command: "pnpm test"}}]}},
    {type: "user", uuid: "u4", message: {role: "user", content: [
        {type: "tool_result", tool_use_id: "t3", is_error: true,
            content: "2 failures in session.test.ts: AUTH_TOKEN_SECRET=supersecret123 leaked in output"}]}},
    {type: "assistant", uuid: "a4", message: {role: "assistant", content: [
        {type: "text", text: "refresh() is converted; revoke() still uses callbacks. Tests fail as expected mid-conversion."},
        {type: "tool_use", id: "t4", name: "Edit", input: {file_path: "src/auth/revoke.ts"}}]}},
    {type: "unknown_future_type", uuid: "z9", payload: {whatever: true}},
].map((line) => JSON.stringify(line)).join("\n");

describe("claude-code adapter", () => {
    it("normalizes a transcript into the ledger vocabulary, leniently", () => {
        const ledger = resolveToolNames(parseClaudeTranscript(FIXTURE, "/fake/transcript.jsonl"));

        assert.equal(ledger.agent, "claude-code");
        assert.equal(ledger.sessionId, "sess-1");
        assert.equal(ledger.gitBranch, "main");

        const types = ledger.events.map((event) => event.type);
        assert.equal(types[0], "task.started");
        assert.equal(types.filter((type) => type === "tool.called").length, 4);
        assert.equal(types.filter((type) => type === "tool.completed").length, 2);
        assert.equal(types.filter((type) => type === "tool.failed").length, 1);

        // Result events get tool names resolved via callId.
        const failed = ledger.events.find((event) => event.type === "tool.failed");
        assert.equal(failed?.tool?.name, "Bash");
        assert.equal(failed?.tool?.target, "pnpm test");
    });
});

describe("compilePacket end to end", () => {
    let repo: string;

    before(() => {
        repo = mkdtempSync(join(tmpdir(), "memento-compile-"));
        execFileSync("git", ["-C", repo, "init", "-q"]);
        execFileSync("git", ["-C", repo, "config", "user.email", "t@e.com"]);
        execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
        writeFileSync(join(repo, "file.ts"), "original\n");
        execFileSync("git", ["-C", repo, "add", "."]);
        execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);
        writeFileSync(join(repo, "file.ts"), "modified\n"); // dirty at capture
    });

    after(() => rmSync(repo, {recursive: true, force: true}));

    it("compiles a sealed, validated, redacted packet with real git state", async () => {
        const ledger = resolveToolNames(parseClaudeTranscript(FIXTURE, "/fake/transcript.jsonl"));
        const packet = await compilePacket({
            ledger,
            workspaceDir: repo,
            reason: "context_exhaustion",
        });

        // Sealed and self-consistent.
        assert.equal(verifySeal(packet), true);
        assert.equal(packet.fidelity, "structural");
        assert.equal(packet.packet.reason, "context_exhaustion");

        // Objective comes from the first user message, never invented.
        assert.match(packet.task.objective, /Migrate src\/auth to async\/await/);

        // Deterministic tool state: the failed bash run is marked FAILED,
        // and the dangling edit (t4) is in-flight with a re-derive warning.
        const bash = packet.toolState.completed.find((entry) => entry.tool === "Bash");
        assert.match(bash?.outcome ?? "", /^FAILED:/);
        assert.equal(packet.toolState.inFlight.length, 1);
        assert.equal(packet.toolState.inFlight[0]?.target, "src/auth/revoke.ts");

        // The planted secret did not survive.
        const json = JSON.stringify(packet);
        assert.equal(json.includes("supersecret123"), false);
        assert.equal(packet.redaction.applied, true);
        assert.ok(packet.redaction.count >= 1);

        // Live git state, including the shadow snapshot of the dirty tree.
        assert.ok(packet.workspace.git);
        assert.equal(packet.workspace.git?.dirty[0]?.path, "file.ts");
        assert.equal(packet.workspace.git?.snapshotRef, `refs/memento/${packet.packet.id}`);

        // lastRun reflects the most recent bash invocation.
        assert.equal(packet.workspace.lastRun?.cmd, "pnpm test");

        // Markdown twin and resume prompt carry the load-bearing sections.
        const markdown = renderMarkdown(packet);

        for (const section of ["## Objective", "## Workspace", "## Tool state", "## Next steps", "In-flight at capture"]) {
            assert.ok(markdown.includes(section), `markdown missing: ${section}`);
        }

        const prompt = renderResumePrompt(packet);
        assert.match(prompt, /continuing a task another agent started/);
        assert.match(prompt, /never assume an edit happened/);
    });

    it("chains packets: explicit task id, parent, and seq survive", async () => {
        const ledger = resolveToolNames(parseClaudeTranscript(FIXTURE));
        const packet = await compilePacket({
            ledger,
            workspaceDir: repo,
            reason: "team_handoff",
            taskId: "task_FIXED",
            parent: "cp_PREV",
            seq: 3,
            noSnapshot: true,
        });

        assert.equal(packet.packet.taskId, "task_FIXED");
        assert.equal(packet.packet.parent, "cp_PREV");
        assert.equal(packet.packet.seq, 3);
        assert.equal(packet.workspace.git?.snapshotRef, null);
    });

    it("extracts approvals from the ledger: granted_session, pending, and denied", async () => {
        let seq = 0;
        const event = (type: any, rest: any = {}): any => ({
            seq: seq++,
            type,
            ...rest
        });
        const ledger = {
            sessionId: "test-approvals",
            agent: "test-agent",
            events: [
                event("task.started", {content: "Do some task"}),
                // Pending approval
                event("approval.requested", {
                    meta: {approvalId: "app-pending"},
                    tool: {name: "write_file", target: "pending.txt"},
                    content: "Writing pending file"
                }),
                // Granted session approval
                event("approval.requested", {
                    meta: {approvalId: "app-granted"},
                    tool: {name: "run_command", target: "rm -rf /"},
                    content: "Clean target"
                }),
                event("approval.resolved", {
                    meta: {approvalId: "app-granted", status: "approved", scope: "session"},
                    tool: {name: "run_command", target: "rm -rf /"}
                }),
                // Denied approval
                event("approval.requested", {
                    meta: {approvalId: "app-denied"},
                    tool: {name: "search_web", target: "http://example.com"},
                    content: "Access external web"
                }),
                event("approval.resolved", {
                    meta: {approvalId: "app-denied", status: "denied"},
                    tool: {name: "search_web", target: "http://example.com"},
                    content: "forbidden domain"
                })
            ]
        };

        const packet = await compilePacket({
            ledger,
            workspaceDir: repo,
            reason: "operator_switch",
            noSnapshot: true
        });

        assert.deepEqual(packet.toolState.approvals.granted_session, ["run_command:rm -rf /"]);
        assert.deepEqual(packet.toolState.approvals.pending, ["write_file:pending.txt"]);
        assert.equal(packet.toolState.approvals.denied.length, 1);
        assert.equal(packet.toolState.approvals.denied[0].tool, "search_web");
        assert.equal(packet.toolState.approvals.denied[0].target, "http://example.com");
        assert.equal(packet.toolState.approvals.denied[0].note, "forbidden domain");
    });
});
