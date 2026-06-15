import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {existsSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {runResumeBench, type ResumeArm} from "./bench-resume.js";
import type {Executor} from "./bench-live.js";

/**
 * A deterministic "continuation" agent: it only acts when it has guidance, and
 * for the slugify task it only succeeds by building on a restored partial. This
 * lets us assert the harness, scoring, and the restore delta without a model.
 */
const continuationAgent: Executor = async (prompt, dir) => {
    const out: string[] = [];

    const greeting = join(dir, "greeting.js");
    if (existsSync(greeting)) {
        if (/goodbye/i.test(prompt)) {
            writeFileSync(greeting, readFileSync(greeting, "utf8").replace(
                "function farewell(name) { throw new Error('not implemented'); }",
                "function farewell(name) { return `goodbye, ${name}`; }",
            ));
            out.push("Implemented farewell to return goodbye.");
        } else {
            out.push("Picked up the repo; found no guidance on what to finish.");
        }
    }

    const slug = join(dir, "slugify.js");
    if (existsSync(slug)) {
        const cur = readFileSync(slug, "utf8");
        if (cur.includes("toLowerCase")) {
            writeFileSync(slug, "function slugify(s) { return s.toLowerCase().replace(/\\s+/g, '-'); }\nmodule.exports = {slugify};\n");
            out.push("Continued the slugify work: added hyphenation.");
        } else {
            out.push("The function throws not-implemented; no in-progress work to continue.");
        }
    }

    return out.join("\n");
};

describe("resumption-fidelity bench", () => {
    it("ranks memento > notes > cold, and only memento resumes the uncommitted work", async () => {
        const report = await runResumeBench({executor: continuationAgent, executorLabel: "mock:continuation"});

        const arm = (a: ResumeArm) => report.arms.find((x) => x.arm === a)!;
        const memento = arm("memento"), notes = arm("notes"), cold = arm("cold");

        // memento gets full fidelity; the arms are strictly ordered.
        assert.equal(memento.fidelity, 1);
        assert.ok(memento.fidelity > notes.fidelity, `memento ${memento.fidelity} should beat notes ${notes.fidelity}`);
        assert.ok(notes.fidelity > cold.fidelity, `notes ${notes.fidelity} should beat cold ${cold.fidelity}`);

        // The restore delta: only memento carried the uncommitted partial, so
        // only memento completes the resume-uncommitted scenario.
        const scenarioPass = (a: typeof memento, id: string) => {
            const s = a.scenarios.find((x) => x.scenario === id)!;
            return s.passed === s.total;
        };
        assert.equal(scenarioPass(memento, "resume-uncommitted"), true);
        assert.equal(scenarioPass(notes, "resume-uncommitted"), false);
        assert.equal(scenarioPass(cold, "resume-uncommitted"), false);
    });

    it("honors an explicit arm subset", async () => {
        const report = await runResumeBench({executor: continuationAgent, executorLabel: "mock", arms: ["memento"]});
        assert.equal(report.arms.length, 1);
        assert.equal(report.arms[0]?.arm, "memento");
    });
});
