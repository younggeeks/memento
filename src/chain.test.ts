import {describe, it, before, after} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {parseClaudeTranscript, resolveToolNames} from "./adapters/claude-code.js";
import {chainFromPrior, writePacketArtifacts} from "./artifacts.js";
import {compilePacket} from "./compile.js";

const TRANSCRIPT = [
    {type: "user", sessionId: "s1", message: {role: "user", content: "Ship the feature"}},
    {type: "assistant", message: {role: "assistant", content: [{type: "text", text: "On it."}]}},
].map((line) => JSON.stringify(line)).join("\n");

describe("packet chain persistence", () => {
    let repo: string;

    before(() => {
        repo = mkdtempSync(join(tmpdir(), "memento-chain-"));
        execFileSync("git", ["-C", repo, "init", "-q"]);
        execFileSync("git", ["-C", repo, "config", "user.email", "t@e.com"]);
        execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
        writeFileSync(join(repo, "a.txt"), "a\n");
        execFileSync("git", ["-C", repo, "add", "."]);
        execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);
    });

    after(() => rmSync(repo, {recursive: true, force: true}));

    it("links successive compiles: same task, parent pointer, incremented seq", async () => {
        assert.equal(chainFromPrior(repo), undefined, "fresh workspace has no chain");

        const ledger = resolveToolNames(parseClaudeTranscript(TRANSCRIPT));
        const first = await compilePacket({ledger, workspaceDir: repo, reason: "session_end", noSnapshot: true});
        writePacketArtifacts(repo, first);

        const chain = chainFromPrior(repo);
        assert.ok(chain);
        assert.equal(chain.taskId, first.packet.taskId);
        assert.equal(chain.parent, first.packet.id);
        assert.equal(chain.seq, 1);

        const second = await compilePacket({
            ledger, workspaceDir: repo, reason: "context_exhaustion", noSnapshot: true,
            taskId: chain.taskId, parent: chain.parent, seq: chain.seq,
        });
        writePacketArtifacts(repo, second);

        assert.equal(second.packet.taskId, first.packet.taskId);
        assert.equal(second.packet.parent, first.packet.id);
        assert.equal(second.packet.seq, 1);

        const next = chainFromPrior(repo);
        assert.equal(next?.parent, second.packet.id);
        assert.equal(next?.seq, 2);
    });

    it("starts a fresh chain when the prior packet is unreadable", () => {
        writeFileSync(join(repo, ".memento", "handoff.json"), "{corrupted");
        assert.equal(chainFromPrior(repo), undefined);
    });
});
