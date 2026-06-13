import {describe, it, before, after} from "node:test";
import assert from "node:assert/strict";
import {LlmSummarizer} from "./summarize.js";
import type {Ledger} from "./ledger.js";

const dummyLedger: Ledger = {
    sessionId: "test-sess",
    agent: "test-agent",
    events: [
        {seq: 0, type: "task.started", content: "Implement addition function"},
        {seq: 1, type: "message.user", content: "Implement addition function"},
    ],
};

const openaiResponse = {
    choices: [
        {
            message: {
                content: JSON.stringify({
                    objective: "Implement addition function",
                    planSteps: [{n: 1, desc: "Write add function", status: "in_progress"}],
                    decisions: [{what: "Used standard + operator", why: "Simplicity"}],
                    next: ["Write unit tests"],
                    warnings: ["Ensure no overflow"],
                }),
            },
        },
    ],
};

const anthropicResponse = {
    content: [
        {
            text: JSON.stringify({
                objective: "Implement addition function",
                planSteps: [{n: 1, desc: "Write add function", status: "in_progress"}],
                decisions: [{what: "Used standard + operator", why: "Simplicity"}],
                next: ["Write unit tests"],
                warnings: ["Ensure no overflow"],
            }),
        },
    ],
};

describe("LlmSummarizer", () => {
    let originalFetch: typeof globalThis.fetch;

    before(() => {
        originalFetch = globalThis.fetch;
    });

    after(() => {
        globalThis.fetch = originalFetch;
    });

    it("falls back to HeuristicSummarizer if no api key is present", async () => {
        const summarizer = new LlmSummarizer({apiKey: ""});
        const summary = await summarizer.summarize(dummyLedger);
        assert.equal(summary.objective, "Implement addition function");
        assert.deepEqual(summary.planSteps, []);
    });

    it("summarizes using OpenAI when specified", async () => {
        globalThis.fetch = async (url, init) => {
            assert.ok(String(url).includes("openai.com"));
            const body = JSON.parse(init?.body as string);
            assert.equal(body.model, "gpt-4o-mini");
            assert.deepEqual(body.response_format, {type: "json_object"});

            return {
                ok: true,
                status: 200,
                json: async () => openaiResponse,
            } as Response;
        };

        const summarizer = new LlmSummarizer({
            provider: "openai",
            apiKey: "sk-test",
        });

        const summary = await summarizer.summarize(dummyLedger);
        assert.equal(summary.objective, "Implement addition function");
        assert.equal(summary.planSteps.length, 1);
        assert.equal(summary.planSteps[0].desc, "Write add function");
        assert.deepEqual(summary.next, ["Write unit tests"]);
    });

    it("summarizes using Anthropic when specified", async () => {
        globalThis.fetch = async (url, init) => {
            assert.ok(String(url).includes("anthropic.com"));
            const body = JSON.parse(init?.body as string);
            assert.equal(body.model, "claude-3-5-haiku-latest");

            return {
                ok: true,
                status: 200,
                json: async () => anthropicResponse,
            } as Response;
        };

        const summarizer = new LlmSummarizer({
            provider: "anthropic",
            apiKey: "ant-test",
        });

        const summary = await summarizer.summarize(dummyLedger);
        assert.equal(summary.objective, "Implement addition function");
        assert.equal(summary.planSteps.length, 1);
        assert.equal(summary.planSteps[0].desc, "Write add function");
        assert.deepEqual(summary.next, ["Write unit tests"]);
    });

    it("falls back to HeuristicSummarizer on API error", async () => {
        globalThis.fetch = async () => {
            return {
                ok: false,
                status: 500,
            } as Response;
        };

        const summarizer = new LlmSummarizer({
            provider: "openai",
            apiKey: "sk-test",
        });

        const summary = await summarizer.summarize(dummyLedger);
        assert.equal(summary.objective, "Implement addition function");
        assert.deepEqual(summary.planSteps, []);
    });
});
