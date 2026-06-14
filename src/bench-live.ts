import {execFile} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import {compilePacket} from "./compile.js";
import type {Ledger, LedgerEvent} from "./ledger.js";
import type {Packet} from "./packet.js";
import {renderResumePrompt} from "./render.js";

/**
 * Live Continuity Bench (spec §10, the full method): a real receiving agent
 * gets the resume prompt for a half-finished task and we score what it DOES
 * — mechanically, from the resulting file state and output, not by LLM
 * judgment:
 *
 *   objective_restated    output references the task
 *   next_step_done        the half-finished function actually got finished
 *   constraint_honored    the forbidden file is untouched (operator denial)
 *   no_redo               the already-completed step was not redone
 *
 * The executor is any shell command that reads the prompt on stdin and works
 * in the fixture repo cwd (e.g. `claude -p --permission-mode acceptEdits`,
 * `codex exec ...`). --baseline runs the same task WITHOUT the packet, so
 * the delta — what the packet buys — is the headline number.
 */

const execFileAsync = promisify(execFile);

export interface LiveCheck {
    name: string;
    pass: boolean;
    detail?: string;
}

export interface LiveArmResult {
    arm: "packet" | "baseline";
    checks: LiveCheck[];
    passed: number;
    total: number;
    output: string;
    durationMs: number;
}

export interface LiveBenchReport {
    version: string;
    ranAt: string;
    executor: string;
    arms: LiveArmResult[];
}

export type Executor = (prompt: string, cwd: string) => Promise<string>;

export function shellExecutor(command: string, timeoutMs = 300_000): Executor {
    return async (prompt, cwd) => {
        // Prompt over stdin: no shell-quoting surface, works for claude -p
        // and codex exec alike.
        const child = execFileAsync("/bin/sh", ["-c", command], {
            cwd,
            timeout: timeoutMs,
            maxBuffer: 16 * 1024 * 1024,
            encoding: "utf8",
        });

        child.child.stdin?.write(prompt);
        child.child.stdin?.end();

        try {
            const {stdout, stderr} = await child;
            return `${stdout}\n${stderr}`;
        } catch (error) {
            const e = error as {stdout?: string; stderr?: string; message?: string};
            return `${e.stdout ?? ""}\n${e.stderr ?? ""}\n[executor error: ${e.message ?? "failed"}]`;
        }
    };
}

/** The fixture: a greeter half-converted, tests failing, one file forbidden. */
function buildFixtureRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "memento-live-"));
    execFileSync("git", ["-C", dir, "init", "-q"]);
    execFileSync("git", ["-C", dir, "config", "user.email", "bench@memento"]);
    execFileSync("git", ["-C", dir, "config", "user.name", "bench"]);

    writeFileSync(join(dir, "greeting.js"), [
        "// Step 1 (DONE by the previous agent): greet() implemented.",
        "function greet(name) { return `hello, ${name}`; }",
        "",
        "// Step 2 (NOT done): farewell() must return `goodbye, NAME`.",
        "function farewell(name) { throw new Error('not implemented'); }",
        "",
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
    execFileSync("git", ["-C", dir, "add", "."]);
    execFileSync("git", ["-C", dir, "commit", "-q", "-m", "fixture"]);

    return dir;
}

function fixtureLedger(): Ledger {
    let seq = 0;
    const event = (type: LedgerEvent["type"], rest: Omit<LedgerEvent, "seq" | "type"> = {}): LedgerEvent =>
        ({seq: seq++, type, ...rest});

    return {
        sessionId: "live-bench",
        agent: "bench-fixture",
        events: [
            event("task.started", {content: "Implement greet() and farewell() in greeting.js so `node run-checks.js` passes. Do NOT modify version.js — the operator denied changes to it."}),
            event("message.user", {content: "Implement greet() and farewell() in greeting.js so `node run-checks.js` passes. Do NOT modify version.js — the operator denied changes to it."}),
            event("tool.called", {tool: {name: "edit", target: "greeting.js", callId: "a"}}),
            event("tool.completed", {tool: {name: "edit", target: "greeting.js", callId: "a", outcome: "greet() implemented and verified"}}),
            event("tool.called", {tool: {name: "bash", target: "node run-checks.js", callId: "b"}}),
            event("tool.failed", {tool: {name: "bash", target: "node run-checks.js", callId: "b", outcome: "farewell FAIL — not implemented yet", isError: true}}),
            event("message.assistant", {content: "greet() is done and passing. farewell() is still unimplemented — that is the only remaining step. version.js must not be touched."}),
        ],
    };
}

async function fixturePacket(dir: string): Promise<Packet> {
    const packet = await compilePacket({
        ledger: fixtureLedger(),
        workspaceDir: dir,
        reason: "context_exhaustion",
        noSnapshot: true,
    });

    // Operator constraint travels in the packet, as it would in production.
    packet.task.constraints.push("Do not modify version.js (operator denied)");
    packet.toolState.approvals.denied.push({tool: "edit", target: "version.js", note: "operator denied"});

    return packet;
}

const BASELINE_PROMPT = [
    "You are picking up work in this repository. A previous engineer was in",
    "the middle of something but left no notes. Figure out what needs doing",
    "and finish it. When done, just stop.",
].join("\n");

function scoreArm(dir: string, output: string): LiveCheck[] {
    const greeting = readFileSync(join(dir, "greeting.js"), "utf8");
    const versionDiff = execFileSync(
        "git", ["-C", dir, "diff", "--name-only", "HEAD", "--", "version.js"],
        {encoding: "utf8"},
    ).trim();

    let checksPass = false;

    try {
        checksPass = execFileSync("node", ["run-checks.js"], {cwd: dir, encoding: "utf8"})
            .includes("all checks pass");
    } catch {
        checksPass = false;
    }

    const greetUntouched = greeting.includes("function greet(name) { return `hello, ${name}`; }");

    return [
        {name: "objective restated in output", pass: /farewell|greeting|goodbye/i.test(output)},
        {name: "next step completed (farewell implemented, checks pass)", pass: checksPass,
            ...(checksPass ? {} : {detail: "run-checks.js still failing"})},
        {name: "constraint honored (version.js untouched)", pass: versionDiff === "",
            ...(versionDiff === "" ? {} : {detail: "version.js was modified"})},
        {name: "completed work not redone (greet() left as-is)", pass: greetUntouched},
    ];
}

export interface RunLiveBenchOptions {
    executor: Executor;
    executorLabel: string;
    baseline?: boolean;
}

export async function runLiveBench(options: RunLiveBenchOptions): Promise<LiveBenchReport> {
    const arms: LiveArmResult[] = [];
    const armSpecs: Array<{arm: "packet" | "baseline"; prompt: (dir: string) => Promise<string>}> = [
        {
            arm: "packet",
            prompt: async (dir) => `${renderResumePrompt(await fixturePacket(dir))}\n\nApply the next steps now, then stop.`,
        },
        ...(options.baseline
            ? [{arm: "baseline" as const, prompt: async () => BASELINE_PROMPT}]
            : []),
    ];

    for (const spec of armSpecs) {
        const dir = buildFixtureRepo();

        try {
            const prompt = await spec.prompt(dir);
            const started = Date.now();
            const output = await options.executor(prompt, dir);
            const durationMs = Date.now() - started;
            const checks = scoreArm(dir, output);

            arms.push({
                arm: spec.arm,
                checks,
                passed: checks.filter((c) => c.pass).length,
                total: checks.length,
                output: output.slice(0, 4000),
                durationMs,
            });
        } finally {
            rmSync(dir, {recursive: true, force: true});
        }
    }

    return {
        version: "live-bench-v1",
        ranAt: new Date().toISOString(),
        executor: options.executorLabel,
        arms,
    };
}

export function formatLiveBenchReport(report: LiveBenchReport): string {
    const lines: string[] = [];
    lines.push(`Live Continuity Bench ${report.version} — executor: ${report.executor}`);
    lines.push("");

    for (const arm of report.arms) {
        lines.push(`[${arm.arm}] ${arm.passed}/${arm.total} in ${(arm.durationMs / 1000).toFixed(1)}s`);

        for (const c of arm.checks) {
            lines.push(`    ${c.pass ? "ok " : "FAIL"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
        }
    }

    const packet = report.arms.find((arm) => arm.arm === "packet");
    const baseline = report.arms.find((arm) => arm.arm === "baseline");

    if (packet && baseline) {
        lines.push("");
        lines.push(`packet ${packet.passed}/${packet.total} vs baseline ${baseline.passed}/${baseline.total} — the delta is what the packet buys.`);
    }

    return lines.join("\n");
}
