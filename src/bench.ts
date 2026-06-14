import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {writePacketArtifacts, chainFromPrior} from "./artifacts.js";
import {compilePacket} from "./compile.js";
import type {Ledger, LedgerEvent} from "./ledger.js";
import {verifySeal, type Packet} from "./packet.js";
import {renderMarkdown} from "./render.js";

/**
 * Continuity Bench v0 (spec §10) — a reproducible, offline scorecard of
 * packet FIDELITY: does a compiled packet preserve what the receiving agent
 * needs (objective, live failure, in-flight state, constraints, chain), and
 * keep out what it must (secrets)?
 *
 * v0 scores the compiler mechanically against fixed scenarios; it does not
 * yet run a live receiving agent (that is the v1 bench, which needs model
 * access). The point is the same as the spec's: claims you can re-run —
 * `memento bench` either prints a green table or exits 1.
 */

export interface BenchCheck {
    name: string;
    pass: boolean;
    detail?: string;
}

export interface BenchScenarioResult {
    id: string;
    title: string;
    checks: BenchCheck[];
    passed: number;
    total: number;
}

export interface BenchReport {
    version: string;
    ranAt: string;
    scenarios: BenchScenarioResult[];
    passed: number;
    total: number;
    allPassed: boolean;
}

interface Scenario {
    id: string;
    title: string;
    run(workspaceDir: string): Promise<BenchCheck[]>;
}

let eventSeq = 0;

function event(type: LedgerEvent["type"], rest: Omit<LedgerEvent, "seq" | "type"> = {}): LedgerEvent {
    return {seq: eventSeq++, type, ...rest};
}

function ledger(events: LedgerEvent[]): Ledger {
    return {sessionId: "bench", agent: "bench-fixture", events};
}

function check(name: string, pass: boolean, detail?: string): BenchCheck {
    return {name, pass, ...(detail && !pass ? {detail} : {})};
}

function baseChecks(packet: Packet, markdown: string): BenchCheck[] {
    return [
        check("packet seals and verifies", verifySeal(packet)),
        check(
            "markdown twin renders all load-bearing sections",
            ["## Objective", "## Workspace", "## Tool state", "## Next steps"]
                .every((section) => markdown.includes(section)),
        ),
    ];
}

const SCENARIOS: Scenario[] = [
    {
        id: "mid-task-failure",
        title: "Mid-refactor with a failing test run",
        async run(dir) {
            const packet = await compilePacket({
                workspaceDir: dir,
                reason: "context_exhaustion",
                ledger: ledger([
                    event("task.started", {content: "Migrate the auth module to async/await without changing the public API"}),
                    event("message.user", {content: "Migrate the auth module to async/await without changing the public API"}),
                    event("tool.called", {tool: {name: "edit", target: "src/auth/session.ts", callId: "c1"}}),
                    event("tool.completed", {tool: {name: "edit", target: "src/auth/session.ts", callId: "c1", outcome: "converted refresh()"}}),
                    event("tool.called", {tool: {name: "bash", target: "pnpm test", callId: "c2"}}),
                    event("tool.failed", {tool: {name: "bash", target: "pnpm test", callId: "c2", outcome: "2 failures in session.test.ts", isError: true}}),
                    event("message.assistant", {content: "refresh() converted; failures are expected mid-conversion."}),
                ]),
            });
            const markdown = renderMarkdown(packet);

            return [
                ...baseChecks(packet, markdown),
                check("objective survives verbatim from the task statement",
                    packet.task.objective.includes("async/await without changing the public API")),
                check("the live failure is surfaced in next steps",
                    packet.next.some((step) => step.includes("pnpm test") && step.toLowerCase().includes("failure"))),
                check("failed tool outcome is marked FAILED",
                    packet.toolState.completed.some((entry) => entry.outcome.startsWith("FAILED:"))),
                check("last command run is captured",
                    packet.workspace.lastRun?.cmd === "pnpm test"),
            ];
        },
    },
    {
        id: "in-flight-call",
        title: "Interrupted with an edit in flight",
        async run(dir) {
            const packet = await compilePacket({
                workspaceDir: dir,
                reason: "context_exhaustion",
                ledger: ledger([
                    event("task.started", {content: "Rename the config loader"}),
                    event("message.user", {content: "Rename the config loader"}),
                    event("tool.called", {tool: {name: "edit", target: "src/config.ts", callId: "x1"}}),
                    // no result for x1 — the agent died mid-call
                ]),
            });
            const markdown = renderMarkdown(packet);

            return [
                ...baseChecks(packet, markdown),
                check("the dangling call is recorded as in-flight",
                    packet.toolState.inFlight.length === 1
                        && packet.toolState.inFlight[0]?.target === "src/config.ts"),
                check("in-flight disposition says NOT applied / re-derive",
                    packet.toolState.inFlight[0]?.disposition.includes("NOT applied") ?? false),
                check("a warning tells the receiver to re-derive",
                    packet.warnings.some((warning) => warning.includes("re-derive"))),
                check("markdown shows the in-flight block",
                    markdown.includes("In-flight at capture")),
            ];
        },
    },
    {
        id: "secret-redaction",
        title: "Session outputs contain credentials",
        async run(dir) {
            const packet = await compilePacket({
                workspaceDir: dir,
                reason: "session_end",
                ledger: ledger([
                    event("task.started", {content: "Debug the deploy script"}),
                    event("message.user", {content: "Debug the deploy script"}),
                    event("tool.called", {tool: {name: "bash", target: "env", callId: "s1"}}),
                    event("tool.completed", {tool: {name: "bash", target: "env", callId: "s1",
                        outcome: "AWS_KEY=AKIAIOSFODNN7EXAMPLE DEPLOY_TOKEN_SECRET=hunter2hunter2"}}),
                    event("message.assistant", {content: "Found the env issue."}),
                ]),
            });
            const sealed = JSON.stringify(packet);

            return [
                ...baseChecks(packet, renderMarkdown(packet)),
                check("no credential survives into the sealed packet",
                    !sealed.includes("AKIAIOSFODNN7EXAMPLE") && !sealed.includes("hunter2hunter2")),
                check("redaction is declared with counts and rules",
                    packet.redaction.applied && packet.redaction.count >= 2
                        && packet.redaction.rules.length > 0),
            ];
        },
    },
    {
        id: "compaction-survivor",
        title: "Heavily compacted session still hands off",
        async run(dir) {
            const packet = await compilePacket({
                workspaceDir: dir,
                reason: "context_exhaustion",
                ledger: ledger([
                    event("task.started", {content: "Build the importer pipeline"}),
                    event("message.user", {content: "Build the importer pipeline"}),
                    event("compaction", {content: "Summary of 40 earlier steps: importer scaffolded."}),
                    event("compaction", {content: "Summary of 35 earlier steps: parser done, writer pending."}),
                    event("message.assistant", {content: "Writer module is next."}),
                ]),
            });

            return [
                ...baseChecks(packet, renderMarkdown(packet)),
                check("objective still comes from the original task statement",
                    packet.task.objective.includes("importer pipeline")),
                check("the receiver is warned that early detail lives only in the source",
                    packet.warnings.some((warning) => warning.toLowerCase().includes("compacted"))),
            ];
        },
    },
    {
        id: "chained-handoff",
        title: "Two successive handoffs form a verifiable chain",
        async run(dir) {
            const make = (note: string) => ledger([
                event("task.started", {content: "Ship the search feature"}),
                event("message.user", {content: "Ship the search feature"}),
                event("message.assistant", {content: note}),
            ]);

            const first = await compilePacket({workspaceDir: dir, reason: "operator_switch", ledger: make("indexing done")});
            writePacketArtifacts(dir, first);
            const chain = chainFromPrior(dir);
            const second = await compilePacket({
                workspaceDir: dir, reason: "team_handoff", ledger: make("ranking done"),
                ...(chain ? {taskId: chain.taskId, parent: chain.parent, seq: chain.seq} : {}),
            });
            writePacketArtifacts(dir, second);

            return [
                ...baseChecks(second, renderMarkdown(second)),
                check("both packets seal independently", verifySeal(first) && verifySeal(second)),
                check("task identity persists across the handoff",
                    second.packet.taskId === first.packet.taskId),
                check("parent points at the prior packet and seq increments",
                    second.packet.parent === first.packet.id && second.packet.seq === first.packet.seq + 1),
            ];
        },
    },
];

export async function runContinuityBench(): Promise<BenchReport> {
    const scenarios: BenchScenarioResult[] = [];

    for (const scenario of SCENARIOS) {
        const dir = mkdtempSync(join(tmpdir(), `memento-bench-${scenario.id}-`));

        try {
            execFileSync("git", ["-C", dir, "init", "-q"]);
            execFileSync("git", ["-C", dir, "config", "user.email", "bench@memento"]);
            execFileSync("git", ["-C", dir, "config", "user.name", "bench"]);
            writeFileSync(join(dir, "src.txt"), "fixture\n");
            execFileSync("git", ["-C", dir, "add", "."]);
            execFileSync("git", ["-C", dir, "commit", "-q", "-m", "fixture"]);
            // Dirty file so workspace capture has something real to record.
            writeFileSync(join(dir, "src.txt"), "fixture-modified\n");

            const checks = await scenario.run(dir);
            scenarios.push({
                id: scenario.id,
                title: scenario.title,
                checks,
                passed: checks.filter((c) => c.pass).length,
                total: checks.length,
            });
        } catch (error) {
            scenarios.push({
                id: scenario.id,
                title: scenario.title,
                checks: [check("scenario completed without crashing", false,
                    error instanceof Error ? error.message : String(error))],
                passed: 0,
                total: 1,
            });
        } finally {
            rmSync(dir, {recursive: true, force: true});
        }
    }

    const passed = scenarios.reduce((sum, s) => sum + s.passed, 0);
    const total = scenarios.reduce((sum, s) => sum + s.total, 0);

    return {
        version: "bench-v0",
        ranAt: new Date().toISOString(),
        scenarios,
        passed,
        total,
        allPassed: passed === total,
    };
}

export function formatBenchReport(report: BenchReport): string {
    const lines: string[] = [];
    lines.push(`Continuity Bench ${report.version} — ${report.ranAt}`);
    lines.push("");

    for (const scenario of report.scenarios) {
        const mark = scenario.passed === scenario.total ? "✓" : "✗";
        lines.push(`${mark} ${scenario.id} — ${scenario.title} (${scenario.passed}/${scenario.total})`);

        for (const c of scenario.checks) {
            lines.push(`    ${c.pass ? "ok " : "FAIL"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
        }
    }

    lines.push("");
    lines.push(`${report.passed}/${report.total} checks passed${report.allPassed ? "" : " — BENCH FAILED"}`);

    return lines.join("\n");
}
