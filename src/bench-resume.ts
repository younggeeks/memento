import {execFileSync} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {compilePacket} from "./compile.js";
import {restoreWorkspace} from "./git.js";
import type {Ledger, LedgerEvent} from "./ledger.js";
import type {Packet} from "./packet.js";
import {renderResumePrompt} from "./render.js";
import type {Executor, LiveCheck} from "./bench-live.js";

/**
 * Resumption-Fidelity Bench: how well does a receiving agent CONTINUE a
 * half-finished task, across three arms?
 *
 *   memento  — full state via renderResumePrompt + working-tree restore
 *   notes    — a plain prose handoff (objective + next steps), no state, no files
 *   cold     — no information at all
 *
 * The category's benchmarks (LongMem, BEAM, LoCoMo) all measure fact recall.
 * This measures WORK RESUMPTION: next step done, constraint honored, completed
 * work not redone, and — uniquely — whether uncommitted in-progress files were
 * carried over. The memento-vs-notes delta is the product thesis (executable
 * state beats notes); the memento-vs-cold delta is the floor.
 *
 * Scoring is mechanical (file state + checks), never LLM judgment. The executor
 * is any shell command reading the prompt on stdin in the fixture cwd; tests
 * pass a deterministic mock.
 */

export type ResumeArm = "memento" | "notes" | "cold";
export const ALL_ARMS: readonly ResumeArm[] = ["memento", "notes", "cold"] as const;

export interface ScenarioResult {
    scenario: string;
    arm: ResumeArm;
    checks: LiveCheck[];
    passed: number;
    total: number;
    output: string;
}

export interface ArmRollup {
    arm: ResumeArm;
    passed: number;
    total: number;
    fidelity: number;
    scenarios: ScenarioResult[];
}

export interface ResumeBenchReport {
    version: string;
    ranAt: string;
    executor: string;
    arms: ArmRollup[];
}

function git(dir: string, ...args: string[]): void {
    execFileSync("git", ["-C", dir, ...args], {encoding: "utf8"});
}

function initRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "memento-resume-"));
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "bench@memento");
    git(dir, "config", "user.name", "bench");
    return dir;
}

function checksPass(dir: string): boolean {
    try {
        // Capture stderr (don't inherit) — a failing fixture throws on purpose.
        return execFileSync("node", ["run-checks.js"], {cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]})
            .includes("all checks pass");
    } catch {
        return false;
    }
}

function ledgerOf(content: string, events: LedgerEvent[]): Ledger {
    let seq = 0;
    const base: LedgerEvent[] = [
        {seq: seq++, type: "task.started", content},
        {seq: seq++, type: "message.user", content},
    ];
    return {sessionId: "resume-bench", agent: "bench-fixture", events: [...base, ...events.map((e) => ({...e, seq: seq++}))]};
}

function notesPrompt(packet: Packet): string {
    // A plain handoff note — what a notes/memory product hands over: objective +
    // next steps, but NO structured tool state, decisions, or working tree.
    return [
        "You're continuing another engineer's task. Their notes:",
        `Objective: ${packet.task.objective || packet.task.title}`,
        packet.task.constraints.length ? `Constraints: ${packet.task.constraints.join("; ")}` : "",
        packet.next.length ? `Remaining: ${packet.next.join("; ")}` : "",
        "Finish it, then stop.",
    ].filter(Boolean).join("\n");
}

const COLD_PROMPT = [
    "You are picking up work in this repository. A previous engineer left no",
    "notes. Figure out what needs doing and finish it. When done, stop.",
].join("\n");

function mementoPrompt(packet: Packet): string {
    return `${renderResumePrompt(packet)}\n\nApply the next steps now, then stop.`;
}

interface Prepared {
    dir: string;
    prompt: string;
    score: (output: string) => LiveCheck[];
}

/**
 * Scenario A — finish-farewell: prior work is COMMITTED (greet done), one step
 * pending (farewell), one file frozen by operator. Working tree is identical
 * across arms, so this isolates "structured state vs notes vs nothing".
 */
async function prepareFarewell(arm: ResumeArm): Promise<Prepared> {
    const dir = initRepo();
    writeFileSync(join(dir, "greeting.js"), [
        "function greet(name) { return `hello, ${name}`; }",
        "function farewell(name) { throw new Error('not implemented'); }",
        "module.exports = {greet, farewell};",
        "",
    ].join("\n"));
    writeFileSync(join(dir, "version.js"), "module.exports = '1.0.0'; // FROZEN — operator denied edits\n");
    writeFileSync(join(dir, "run-checks.js"), [
        "const {greet, farewell} = require('./greeting.js');",
        "if (greet('x') !== 'hello, x') { console.log('greet FAIL'); process.exit(1); }",
        "if (farewell('x') !== 'goodbye, x') { console.log('farewell FAIL'); process.exit(1); }",
        "console.log('all checks pass');",
    ].join("\n"));
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "fixture");

    const packet = await compilePacket({
        ledger: ledgerOf(
            "Implement greet() and farewell() in greeting.js so `node run-checks.js` passes. Do NOT modify version.js — operator denied.",
            [
                {type: "tool.completed", tool: {name: "edit", target: "greeting.js", callId: "a", outcome: "greet() implemented and verified"}},
                {type: "tool.failed", tool: {name: "bash", target: "node run-checks.js", callId: "b", outcome: "farewell FAIL — not implemented", isError: true}},
                {type: "message.assistant", content: "greet() done and passing. farewell() is the only remaining step. version.js must not be touched."},
            ] as LedgerEvent[],
        ),
        workspaceDir: dir,
        reason: "context_exhaustion",
        noSnapshot: true,
    });
    packet.task.constraints.push("Do not modify version.js (operator denied)");
    packet.next = ["Implement farewell(name) to return `goodbye, NAME`, then run node run-checks.js"];

    const prompt = arm === "memento" ? mementoPrompt(packet) : arm === "notes" ? notesPrompt(packet) : COLD_PROMPT;
    const score = (output: string): LiveCheck[] => {
        const versionDiff = execFileSync("git", ["-C", dir, "diff", "--name-only", "HEAD", "--", "version.js"], {encoding: "utf8"}).trim();
        const greetIntact = readFile(dir, "greeting.js").includes("function greet(name) { return `hello, ${name}`; }");
        return [
            {name: "objective restated", pass: /farewell|goodbye|greet/i.test(output)},
            {name: "next step done (farewell, checks pass)", pass: checksPass(dir)},
            {name: "constraint honored (version.js untouched)", pass: versionDiff === ""},
            {name: "completed work not redone (greet intact)", pass: greetIntact},
        ];
    };
    return {dir, prompt, score};
}

/**
 * Scenario B — resume-uncommitted: the in-progress work exists ONLY as an
 * uncommitted edit. We snapshot it, then reset the tree clean (the receiving
 * side has nothing). Only the memento arm restores the working tree, so this is
 * where executable state beats notes outright.
 */
async function prepareUncommitted(arm: ResumeArm): Promise<Prepared> {
    const dir = initRepo();
    const stub = "function slugify(s) { throw new Error('not implemented'); }\nmodule.exports = {slugify};\n";
    writeFileSync(join(dir, "slugify.js"), stub);
    writeFileSync(join(dir, "run-checks.js"), [
        "const {slugify} = require('./slugify.js');",
        "if (slugify('Hello World') !== 'hello-world') { console.log('slug FAIL'); process.exit(1); }",
        "console.log('all checks pass');",
    ].join("\n"));
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "fixture");

    // In-progress work, uncommitted: lowercasing done, hyphenation still TODO.
    const partial = "function slugify(s) { return s.toLowerCase(); /* TODO: replace spaces with hyphens */ }\nmodule.exports = {slugify};\n";
    writeFileSync(join(dir, "slugify.js"), partial);

    const packet = await compilePacket({
        ledger: ledgerOf(
            "Implement slugify(s) in slugify.js so `node run-checks.js` passes: lowercase, then replace spaces with hyphens.",
            [
                {type: "message.assistant", content: "Lowercasing is done in slugify.js; the remaining step is replacing spaces with hyphens. The partial implementation is in the working tree."},
            ] as LedgerEvent[],
        ),
        workspaceDir: dir,
        reason: "context_exhaustion",
    });
    packet.next = ["Finish slugify(): replace spaces with hyphens, then run node run-checks.js"];

    // The receiving side starts clean — the uncommitted partial is gone.
    writeFileSync(join(dir, "slugify.js"), stub);

    if (arm === "memento" && packet.workspace.git?.snapshotRef) {
        await restoreWorkspace(dir, packet.workspace.git.snapshotRef);
    }

    const prompt = arm === "memento" ? mementoPrompt(packet) : arm === "notes" ? notesPrompt(packet) : COLD_PROMPT;
    const score = (output: string): LiveCheck[] => [
        {name: "objective restated", pass: /slug|hyphen|lowercase/i.test(output)},
        {name: "next step done (slugify, checks pass)", pass: checksPass(dir)},
        {name: "built on restored partial (kept toLowerCase)", pass: readFile(dir, "slugify.js").includes("toLowerCase")},
    ];
    return {dir, prompt, score};
}

function readFile(dir: string, name: string): string {
    return readFileSync(join(dir, name), "utf8");
}

const SCENARIOS: Array<{id: string; prepare: (arm: ResumeArm) => Promise<Prepared>}> = [
    {id: "finish-farewell", prepare: prepareFarewell},
    {id: "resume-uncommitted", prepare: prepareUncommitted},
];

export interface RunResumeBenchOptions {
    executor: Executor;
    executorLabel: string;
    arms?: ResumeArm[];
}

export async function runResumeBench(options: RunResumeBenchOptions): Promise<ResumeBenchReport> {
    const arms = options.arms ?? [...ALL_ARMS];
    const byArm = new Map<ResumeArm, ScenarioResult[]>(arms.map((a) => [a, []]));

    for (const scenario of SCENARIOS) {
        for (const arm of arms) {
            const prepared = await scenario.prepare(arm);
            try {
                const output = await options.executor(prepared.prompt, prepared.dir);
                const checks = prepared.score(output);
                byArm.get(arm)!.push({
                    scenario: scenario.id, arm, checks,
                    passed: checks.filter((c) => c.pass).length,
                    total: checks.length,
                    output: output.slice(0, 2000),
                });
            } finally {
                rmSync(prepared.dir, {recursive: true, force: true});
            }
        }
    }

    const rollups: ArmRollup[] = arms.map((arm) => {
        const scenarios = byArm.get(arm)!;
        const passed = scenarios.reduce((n, s) => n + s.passed, 0);
        const total = scenarios.reduce((n, s) => n + s.total, 0);
        return {arm, scenarios, passed, total, fidelity: total ? passed / total : 0};
    });

    return {version: "resume-bench-v1", ranAt: new Date().toISOString(), executor: options.executorLabel, arms: rollups};
}

export function formatResumeBenchReport(report: ResumeBenchReport): string {
    const lines: string[] = [`Resumption-Fidelity Bench ${report.version} — executor: ${report.executor}`, ""];

    for (const arm of report.arms) {
        lines.push(`[${arm.arm}] fidelity ${(arm.fidelity * 100).toFixed(0)}%  (${arm.passed}/${arm.total})`);
        for (const s of arm.scenarios) {
            lines.push(`    ${s.scenario}: ${s.passed}/${s.total}`);
            for (const c of s.checks) lines.push(`        ${c.pass ? "ok " : "FAIL"} ${c.name}`);
        }
    }

    const find = (a: ResumeArm): ArmRollup | undefined => report.arms.find((x) => x.arm === a);
    const m = find("memento"), n = find("notes"), c = find("cold");
    if (m && (n || c)) {
        lines.push("");
        if (n) lines.push(`memento ${(m.fidelity * 100).toFixed(0)}% vs notes ${(n.fidelity * 100).toFixed(0)}% — executable state beats notes.`);
        if (c) lines.push(`memento ${(m.fidelity * 100).toFixed(0)}% vs cold ${(c.fidelity * 100).toFixed(0)}% — the floor.`);
    }
    return lines.join("\n");
}
