import {execFile} from "node:child_process";
import {createHash, randomBytes} from "node:crypto";
import {rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import type {PacketGitState} from "./packet.js";

/**
 * Git is the file-state transport (spec §3.2). All commands run through
 * execFile with argv arrays — no shell, no injection surface. Snapshots are
 * written to refs/memento/* via a TEMPORARY index so the user's real index,
 * HEAD, and working tree are never touched.
 */

const execFileAsync = promisify(execFile);

async function git(
    dir: string,
    args: string[],
    env?: NodeJS.ProcessEnv,
): Promise<string> {
    const {stdout} = await execFileAsync("git", ["-C", dir, ...args], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        env: env ?? process.env,
    });
    return stdout;
}

async function tryGit(dir: string, args: string[]): Promise<string | null> {
    try {
        return await git(dir, args);
    } catch {
        return null;
    }
}

export interface CaptureGitStateOptions {
    /** Create a refs/memento/<packetId> snapshot of the full tree. Default true. */
    snapshotPacketId?: string;
}

/**
 * Capture the workspace's git state for a packet. Returns undefined when the
 * directory is not a git repository (packets allow workspace.git to be absent).
 */
export async function captureGitState(
    dir: string,
    options: CaptureGitStateOptions = {},
): Promise<PacketGitState | undefined> {
    const inside = await tryGit(dir, ["rev-parse", "--is-inside-work-tree"]);

    if (inside?.trim() !== "true") {
        return undefined;
    }

    const remote = (await tryGit(dir, ["remote", "get-url", "origin"]))?.trim() ?? null;
    const branch = (await tryGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]))?.trim() ?? null;
    const headSha = (await tryGit(dir, ["rev-parse", "--short", "HEAD"]))?.trim() ?? null;

    // .memento/ is excluded from dirty-state capture: writing the handoff
    // artifacts must not make every subsequent verify report drift.
    const rawPorcelain = (await tryGit(dir, ["status", "--porcelain=v1", "--", ":(exclude).memento"])) ?? "";
    const porcelain = rawPorcelain
        .split("\n")
        .filter((line) => line.trim().length > 0 && !line.slice(3).trim().startsWith(".memento"))
        .join("\n");
    const diff = headSha
        ? ((await tryGit(dir, ["diff", "HEAD", "--no-color", "--", ":(exclude).memento"])) ?? "")
        : "";
    const dirtyDigest = digestDirtyState(porcelain, diff);

    const dirty = porcelain
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => ({
            path: line.slice(3).trim(),
            state: describePorcelainCode(line.slice(0, 2)),
        }));

    let snapshotRef: string | null = null;

    if (options.snapshotPacketId) {
        snapshotRef = await snapshotWorkspace(dir, options.snapshotPacketId, headSha);
    }

    return {remote, branch, headSha, snapshotRef, dirtyDigest, dirty};
}

export function digestDirtyState(porcelain: string, diff: string): string {
    return `sha256:${createHash("sha256").update(`${porcelain}\n${diff}`).digest("hex").slice(0, 24)}`;
}

function describePorcelainCode(code: string): string {
    const map: Record<string, string> = {
        "M": "modified",
        "A": "added",
        "D": "deleted",
        "R": "renamed",
        "C": "copied",
        "U": "unmerged",
        "?": "untracked",
    };
    const x = map[code[0] ?? " "] ?? "";
    const y = map[code[1] ?? " "] ?? "";
    return [x, y].filter(Boolean).join("+") || "changed";
}

/**
 * Snapshot the FULL working tree (incl. uncommitted and untracked files) into
 * a shadow commit at refs/memento/<packetId>. Uses GIT_INDEX_FILE so the user's
 * staging area is untouched. Returns the ref name, or null on failure —
 * snapshot failure must never block packet compilation.
 */
export async function snapshotWorkspace(
    dir: string,
    packetId: string,
    headSha: string | null,
): Promise<string | null> {
    const tmpIndex = join(tmpdir(), `memento-index-${randomBytes(6).toString("hex")}`);
    const env = {...process.env, GIT_INDEX_FILE: tmpIndex};

    try {
        if (headSha) {
            await git(dir, ["read-tree", "HEAD"], env);
        }

        await git(dir, ["add", "-A", "."], env);
        const treeSha = (await git(dir, ["write-tree"], env)).trim();

        const commitArgs = ["commit-tree", treeSha, "-m", `memento snapshot ${packetId}`];

        if (headSha) {
            commitArgs.push("-p", "HEAD");
        }

        const commitSha = (await git(dir, commitArgs, env)).trim();
        const ref = `refs/memento/${packetId}`;
        await git(dir, ["update-ref", ref, commitSha]);

        return ref;
    } catch {
        return null;
    } finally {
        rmSync(tmpIndex, {force: true});
    }
}

export interface DriftReport {
    clean: boolean;
    drift: string[];
}

/**
 * The continuity check (spec §7.4): compare the live workspace against the
 * git state recorded in a packet. Drift is surfaced, never auto-resolved.
 */
export async function verifyWorkspace(
    dir: string,
    expected: PacketGitState,
): Promise<DriftReport> {
    const current = await captureGitState(dir);
    const drift: string[] = [];

    if (!current) {
        return {clean: false, drift: ["directory is not a git repository"]};
    }

    if (expected.headSha && current.headSha !== expected.headSha) {
        drift.push(`HEAD moved: packet expects ${expected.headSha}, workspace is at ${current.headSha ?? "(none)"}`);
    }

    if (expected.branch && current.branch !== expected.branch) {
        drift.push(`branch changed: packet expects "${expected.branch}", workspace is on "${current.branch ?? "(detached)"}"`);
    }

    if (current.dirtyDigest !== expected.dirtyDigest) {
        const expectedPaths = new Set(expected.dirty.map((file) => file.path));
        const currentPaths = new Set(current.dirty.map((file) => file.path));
        const appeared = [...currentPaths].filter((path) => !expectedPaths.has(path));
        const vanished = [...expectedPaths].filter((path) => !currentPaths.has(path));

        drift.push("working-tree contents differ from capture (dirty digest mismatch)");
        appeared.forEach((path) => drift.push(`  changed since capture: ${path}`));
        vanished.forEach((path) => drift.push(`  no longer dirty: ${path}`));
    }

    return {clean: drift.length === 0, drift};
}

/** True if `ref` resolves in this repo (snapshots live only where captured). */
export async function snapshotRefExists(dir: string, ref: string): Promise<boolean> {
    return (await tryGit(dir, ["rev-parse", "--verify", "--quiet", ref])) !== null;
}

export interface RestoreReport {
    /** Paths written into the working tree from the snapshot. */
    files: string[];
}

/**
 * Materialize a packet's working-tree snapshot (refs/memento/<id>) back into
 * `dir` — the receiving agent gets the prior agent's actual uncommitted AND
 * untracked files, not just a description of them. This is what makes a memento
 * carry executable state rather than notes.
 *
 * Uses a TEMPORARY index + checkout-index so the real index and HEAD are never
 * touched. Existing files are overwritten (-f); files absent from the snapshot
 * are left in place (non-deleting by design — restore is additive, never
 * destructive to work the snapshot didn't know about).
 */
export async function restoreWorkspace(dir: string, snapshotRef: string): Promise<RestoreReport> {
    const tmpIndex = join(tmpdir(), `memento-restore-${randomBytes(6).toString("hex")}`);
    const env = {...process.env, GIT_INDEX_FILE: tmpIndex};

    try {
        await git(dir, ["read-tree", snapshotRef], env);
        const files = (await git(dir, ["ls-files"], env))
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
        await git(dir, ["checkout-index", "-a", "-f"], env);
        return {files};
    } finally {
        rmSync(tmpIndex, {force: true});
    }
}
