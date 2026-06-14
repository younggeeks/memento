import {describe, it, before, after} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {handleHookPayload, installClaudeHooks, installCodexMcp} from "./hooks.js";

describe("installCodexMcp", () => {
    it("appends [mcp_servers.memento] once, preserving existing config", () => {
        const home = mkdtempSync(join(tmpdir(), "memento-codexhome-"));
        mkdirSync(join(home, ".codex"), {recursive: true});
        writeFileSync(join(home, ".codex", "config.toml"),
            "model = \"gpt-5.5\"\n\n[mcp_servers.shadcn]\ncommand = \"npx\"\n");

        const first = installCodexMcp(home);
        assert.equal(first.installed, true);

        const config = readFileSync(join(home, ".codex", "config.toml"), "utf8");
        assert.match(config, /model = "gpt-5\.5"/);
        assert.match(config, /\[mcp_servers\.shadcn\]/);
        assert.match(config, /\[mcp_servers\.memento\]\ncommand = "memento"\nargs = \["mcp"\]/);

        const second = installCodexMcp(home);
        assert.equal(second.installed, false);
        assert.equal(
            (readFileSync(join(home, ".codex", "config.toml"), "utf8").match(/mcp_servers\.memento/g) ?? []).length,
            1,
        );

        rmSync(home, {recursive: true, force: true});
    });
});

describe("installClaudeHooks", () => {
    it("adds PreCompact and SessionEnd, preserving existing settings, idempotently", () => {
        const dir = mkdtempSync(join(tmpdir(), "memento-hooks-"));

        // Pre-existing settings with an unrelated hook must survive.
        const claudeDir = join(dir, ".claude");
        mkdirSync(claudeDir, {recursive: true});
        writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({
            model: "opus",
            hooks: {PreToolUse: [{matcher: "Bash", hooks: [{type: "command", command: "echo hi"}]}]},
        }));

        const first = installClaudeHooks(dir);
        assert.deepEqual(first.installed.sort(), ["PreCompact", "SessionEnd"]);

        const settings = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"));
        assert.equal(settings.model, "opus");
        assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, "echo hi");
        assert.equal(settings.hooks.PreCompact[0].hooks[0].command, "memento hook");
        assert.equal(settings.hooks.SessionEnd[0].hooks[0].command, "memento hook");

        // Second run installs nothing new.
        const second = installClaudeHooks(dir);
        assert.deepEqual(second.installed, []);
        assert.deepEqual(second.skipped.sort(), ["PreCompact", "SessionEnd"]);

        rmSync(dir, {recursive: true, force: true});
    });
});

describe("handleHookPayload", () => {
    let repo: string;
    let transcript: string;

    before(() => {
        repo = mkdtempSync(join(tmpdir(), "memento-hookrun-"));
        execFileSync("git", ["-C", repo, "init", "-q"]);
        execFileSync("git", ["-C", repo, "config", "user.email", "t@e.com"]);
        execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
        writeFileSync(join(repo, "x.txt"), "x\n");
        execFileSync("git", ["-C", repo, "add", "."]);
        execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);

        transcript = join(repo, "fake-transcript.jsonl");
        writeFileSync(transcript, [
            JSON.stringify({type: "user", sessionId: "s1", cwd: repo,
                message: {role: "user", content: "Fix the flaky test in x.txt"}}),
            JSON.stringify({type: "assistant", message: {role: "assistant", content: [
                {type: "text", text: "Looking at it now."}]}}),
        ].join("\n"));
    });

    after(() => rmSync(repo, {recursive: true, force: true}));

    it("compiles a packet from the payload's transcript with the event-mapped reason", async () => {
        const outcome = await handleHookPayload(JSON.stringify({
            hook_event_name: "PreCompact",
            transcript_path: transcript,
            cwd: repo,
        }));

        assert.equal(outcome.ok, true, outcome.message);
        assert.equal(outcome.packet?.packet.reason, "context_exhaustion");
        assert.match(outcome.packet?.task.objective ?? "", /flaky test/);
        assert.equal(existsSync(join(repo, ".memento", "handoff.json")), true);
        assert.equal(existsSync(join(repo, ".memento", "HANDOFF.md")), true);
    });

    it("never throws: bad payloads come back as ok:false messages", async () => {
        const garbage = await handleHookPayload("not json at all");
        assert.equal(garbage.ok, false);

        const noTranscript = await handleHookPayload(JSON.stringify({
            hook_event_name: "SessionEnd",
            cwd: mkdtempSync(join(tmpdir(), "memento-empty-")),
        }));
        assert.equal(noTranscript.ok, false);
        assert.match(noTranscript.message, /transcript/i);
    });
});
