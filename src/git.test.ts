import {describe, it, before, after} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {captureGitState, restoreWorkspace, snapshotRefExists, verifyWorkspace} from "./git.js";

function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-C", cwd, ...args], {encoding: "utf8"});
}

describe("git capture, snapshot, verify", () => {
    let repo: string;

    before(() => {
        repo = mkdtempSync(join(tmpdir(), "memento-git-"));
        git(repo, "init", "-q");
        git(repo, "config", "user.email", "test@example.com");
        git(repo, "config", "user.name", "Test");
        writeFileSync(join(repo, "a.txt"), "one\n");
        git(repo, "add", "a.txt");
        git(repo, "commit", "-q", "-m", "initial");
    });

    after(() => rmSync(repo, {recursive: true, force: true}));

    it("returns undefined outside a git repository", async () => {
        const outside = mkdtempSync(join(tmpdir(), "memento-nogit-"));
        assert.equal(await captureGitState(outside), undefined);
        rmSync(outside, {recursive: true, force: true});
    });

    it("captures dirty state and snapshots uncommitted work to refs/memento", async () => {
        writeFileSync(join(repo, "a.txt"), "one\nCHANGED\n");
        writeFileSync(join(repo, "new.txt"), "untracked\n");

        const state = await captureGitState(repo, {snapshotPacketId: "cp_TEST1"});

        assert.ok(state);
        assert.equal(state.branch, "main");
        assert.ok(state.headSha);
        assert.equal(state.snapshotRef, "refs/memento/cp_TEST1");
        assert.deepEqual(
            state.dirty.map((file) => file.path).sort(),
            ["a.txt", "new.txt"],
        );

        // The shadow commit holds BOTH the modified and the untracked file...
        const tree = git(repo, "ls-tree", "-r", "--name-only", "refs/memento/cp_TEST1");
        assert.ok(tree.includes("a.txt") && tree.includes("new.txt"));

        const blob = git(repo, "show", "refs/memento/cp_TEST1:new.txt");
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

describe("restore: materialize a snapshot into a checkout", () => {
    let repo: string;

    before(() => {
        repo = mkdtempSync(join(tmpdir(), "memento-restore-"));
        git(repo, "init", "-q");
        git(repo, "config", "user.email", "test@example.com");
        git(repo, "config", "user.name", "Test");
        writeFileSync(join(repo, "a.txt"), "one\n");
        git(repo, "add", "a.txt");
        git(repo, "commit", "-q", "-m", "initial");
    });

    after(() => rmSync(repo, {recursive: true, force: true}));

    it("brings back uncommitted + untracked files from the snapshot ref", async () => {
        // Prior agent's work: a tracked edit and a brand-new untracked file.
        writeFileSync(join(repo, "a.txt"), "one\nEDIT\n");
        writeFileSync(join(repo, "new.txt"), "fresh work\n");

        const state = await captureGitState(repo, {snapshotPacketId: "cp_RESTORE"});
        assert.equal(state?.snapshotRef, "refs/memento/cp_RESTORE");
        assert.equal(await snapshotRefExists(repo, "refs/memento/cp_RESTORE"), true);

        // Simulate a clean checkout (the receiving side has none of the work).
        writeFileSync(join(repo, "a.txt"), "one\n");
        rmSync(join(repo, "new.txt"));

        const report = await restoreWorkspace(repo, "refs/memento/cp_RESTORE");

        // Both files are materialized with the captured content...
        assert.deepEqual(report.files.sort(), ["a.txt", "new.txt"]);
        assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "one\nEDIT\n");
        assert.equal(readFileSync(join(repo, "new.txt"), "utf8"), "fresh work\n");

        // ...without touching the real index (new.txt is restored as untracked).
        assert.match(git(repo, "status", "--porcelain"), /\?\? new\.txt/);
    });

    it("snapshotRefExists is false for an unknown ref", async () => {
        assert.equal(await snapshotRefExists(repo, "refs/memento/cp_NOPE"), false);
    });
});
