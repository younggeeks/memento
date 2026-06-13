import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {redactDeep, redactText} from "./redact.js";

describe("redactText", () => {
    it("redacts the common token shapes", () => {
        const cases: Array<[string, string]> = [
            ["key AKIAIOSFODNN7EXAMPLE ok", "aws"],
            ["token ghp_abcdefghijklmnopqrstuvwxyz0123456789 ok", "github"],
            ["xoxb-1234567890-abcdefghij ok", "slack"],
            ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.SflKxwRJSMeKKF2QT4 ok", "jwt"],
            ["Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456", "bearer"],
            ["OPENAI_API_KEY=sk-proj-abc123def456 rest", "assignment"],
        ];

        for (const [input, label] of cases) {
            const result = redactText(input);
            assert.ok(result.count >= 1, `${label}: expected a redaction in "${input}"`);
            assert.match(result.text, /REDACTED/, label);
        }
    });

    it("redacts PEM blocks entirely", () => {
        const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\nxyz\n-----END RSA PRIVATE KEY-----";
        const result = redactText(`before\n${pem}\nafter`);
        assert.equal(result.text.includes("MIIEpAIBAAKCAQEA"), false);
        assert.match(result.text, /\[REDACTED:pem\]/);
    });

    it("keeps the variable name on assignments", () => {
        const result = redactText("export DATABASE_PASSWORD=hunter2hunter2");
        assert.match(result.text, /DATABASE_PASSWORD=\[REDACTED:assignment\]/);
    });

    it("leaves ordinary text untouched", () => {
        const text = "Convert src/auth/session.ts to async/await and run pnpm test.";
        const result = redactText(text);
        assert.equal(result.text, text);
        assert.equal(result.count, 0);
    });
});

describe("redactDeep", () => {
    it("walks nested structures and counts every hit", () => {
        const result = redactDeep({
            next: ["use AKIAIOSFODNN7EXAMPLE for s3"],
            nested: {outcome: "set TOKEN_SECRET=abcdef123456 in env"},
            n: 3,
        });

        assert.equal(result.count, 2);
        assert.match(result.value.next[0] ?? "", /REDACTED/);
        assert.match(result.value.nested.outcome, /REDACTED/);
        assert.equal(result.value.n, 3);
    });
});
