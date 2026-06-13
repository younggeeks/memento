import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {formatBenchReport, runContinuityBench} from "./bench.js";

describe("continuity bench", () => {
    it("all five scenarios pass every check", async () => {
        const report = await runContinuityBench();

        assert.equal(report.scenarios.length, 5);
        assert.deepEqual(
            report.scenarios.map((scenario) => scenario.id),
            ["mid-task-failure", "in-flight-call", "secret-redaction", "compaction-survivor", "chained-handoff"],
        );

        const failures = report.scenarios.flatMap((scenario) =>
            scenario.checks.filter((c) => !c.pass).map((c) => `${scenario.id}: ${c.name}${c.detail ? ` (${c.detail})` : ""}`));
        assert.deepEqual(failures, [], `bench failures:\n${failures.join("\n")}`);
        assert.equal(report.allPassed, true);
        assert.ok(report.total >= 20, `expected a meaningful check count, got ${report.total}`);
    });

    it("formats a readable report", async () => {
        const report = await runContinuityBench();
        const text = formatBenchReport(report);

        assert.match(text, /Continuity Bench bench-v0/);
        assert.match(text, /✓ secret-redaction/);
        assert.match(text, new RegExp(`${report.total}/${report.total} checks passed`));
    });
});
