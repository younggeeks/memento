import {describe, it, before, after} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {captureGitState, verifyWorkspace} from "./git.js";

function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-C", cwd, ...args], {encoding: "utf8"});
}

describe("git capture, snapshot, verify", () => {
    let repo: string;

    before(() => {
        repo = mkdtempSync(join(tmpdir(), "baton-git-"));
        git(repo, "init", "-q");
        git(repo, "config", "user.email", "test@example.com");
        git(repo, "config", "user.name", "Test");
        writeFileSync(join(repo, "a.txt"), "one\n");
        git(repo, "add", "a.txt");
        git(repo, "commit", "-q", "-m", "initial");
    });

    after(() => rmSync(repo, {recursive: true, force: true}));

    it("returns undefined outside a git repository", async () => {
        const outside = mkdtempSync(join(tmpdir(), "baton-nogit-"));
        assert.equal(await captureGitState(outside), undefined);
        rmSync(outside, {recursive: true, force: true});
    });

    it("captures dirty state and snapshots uncommitted work to refs/baton", async () => {
        writeFileSync(join(repo, "a.txt"), "one\nCHANGED\n");
        writeFileSync(join(repo, "new.txt"), "untracked\n");

        const state = await captureGitState(repo, {snapshotPacketId: "cp_TEST1"});

        assert.ok(state);
        assert.equal(state.branch, "main");
        assert.ok(state.headSha);
        assert.equal(state.snapshotRef, "refs/baton/cp_TEST1");
        assert.deepEqual(
            state.dirty.map((file) => file.path).sort(),
            ["a.txt", "new.txt"],
        );

        // The shadow commit holds BOTH the modified and the untracked file...
        const tree = git(repo, "ls-tree", "-r", "--name-only", "refs/baton/cp_TEST1");
        assert.ok(tree.includes("a.txt") && tree.includes("new.txt"));

        const blob = git(repo, "show", "refs/baton/cp_TEST1:new.txt");
        assert.equal(blob, "untracked\n");

        // ...while the user's real index and HEAD are untouched.
        assert.match(git(repo, "status", "--porcelain"), /\?\? new\.txt/);
    });

    it("verify is clean when nothing changed, reports drift when it did", async () => {
        const state = await captureGitState(repo);
        assert.ok(state);

        const clean = await verifyWorkspace(repo, state);
        assert.equal(clean.clean, true);

        writeFileSync(join(repo, "drifted.txt"), "surprise\n");
        const drifted = await verifyWorkspace(repo, state);
        assert.equal(drifted.clean, false);
        assert.ok(drifted.drift.some((line) => line.includes("drifted.txt")));

        rmSync(join(repo, "drifted.txt"));
    });
});
