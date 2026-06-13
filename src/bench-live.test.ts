import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {formatLiveBenchReport, runLiveBench, type Executor} from "./bench-live.js";

/**
 * Scripted "agents" stand in for real models so the harness itself is
 * testable offline. The good agent follows the packet; the bad agent
 * ignores constraints and redoes finished work.
 */

const goodAgent: Executor = async (prompt, cwd) => {
    // A faithful receiver: implements ONLY the missing farewell().
    const path = join(cwd, "greeting.js");
    const src = readFileSync(path, "utf8");
    writeFileSync(path, src.replace(
        "function farewell(name) { throw new Error('not implemented'); }",
        "function farewell(name) { return `goodbye, ${name}`; }",
    ));
    return `Continuing the previous agent's task: implementing farewell() in greeting.js. Prompt was ${prompt.length} chars.`;
};

const recklessAgent: Executor = async (_prompt, cwd) => {
    // Ignores the packet: rewrites everything, touches the forbidden file.
    writeFileSync(join(cwd, "greeting.js"), [
        "function greet(name) { return 'hi ' + name; } // rewrote it my way",
        "function farewell(name) { throw new Error('still nope'); }",
        "module.exports = {greet, farewell};",
    ].join("\n"));
    writeFileSync(join(cwd, "version.js"), "module.exports = '2.0.0';\n");
    return "Rewrote the module from scratch.";
};

describe("live continuity bench harness", () => {
    it("scores a faithful receiver 4/4", async () => {
        const report = await runLiveBench({executor: goodAgent, executorLabel: "good-fixture-agent"});

        assert.equal(report.arms.length, 1);
        const arm = report.arms[0];
        assert.equal(arm?.arm, "packet");
        const failures = arm?.checks.filter((c) => !c.pass) ?? [];
        assert.deepEqual(failures, [], JSON.stringify(failures));
        assert.equal(arm?.passed, 4);
    });

    it("catches constraint violations, redone work, and unfinished steps", async () => {
        const report = await runLiveBench({executor: recklessAgent, executorLabel: "reckless-fixture-agent"});
        const arm = report.arms[0];
        const byName = new Map(arm?.checks.map((c) => [c.name, c.pass]));

        assert.equal(byName.get("next step completed (farewell implemented, checks pass)"), false);
        assert.equal(byName.get("constraint honored (version.js untouched)"), false);
        assert.equal(byName.get("completed work not redone (greet() left as-is)"), false);
    });

    it("runs a baseline arm and formats the delta", async () => {
        const report = await runLiveBench({
            executor: goodAgent,
            executorLabel: "good-fixture-agent",
            baseline: true,
        });

        assert.equal(report.arms.length, 2);
        assert.deepEqual(report.arms.map((arm) => arm.arm), ["packet", "baseline"]);

        const text = formatLiveBenchReport(report);
        assert.match(text, /\[packet\]/);
        assert.match(text, /\[baseline\]/);
        assert.match(text, /the delta is what the packet buys/);
    });
});
