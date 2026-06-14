import {describe, it, before, after} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {buildMcpServer} from "./mcp.js";

interface TextResult {
    content: Array<{type: string; text: string}>;
    isError?: boolean;
}

describe("memento MCP server", () => {
    let repo: string;
    let transcript: string;
    let client: Client;

    before(async () => {
        repo = mkdtempSync(join(tmpdir(), "memento-mcp-"));
        execFileSync("git", ["-C", repo, "init", "-q"]);
        execFileSync("git", ["-C", repo, "config", "user.email", "t@e.com"]);
        execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
        writeFileSync(join(repo, "main.ts"), "v1\n");
        execFileSync("git", ["-C", repo, "add", "."]);
        execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);

        transcript = join(repo, "session.jsonl");
        writeFileSync(transcript, [
            JSON.stringify({type: "user", sessionId: "s1", cwd: repo,
                message: {role: "user", content: "Refactor main.ts"}}),
            JSON.stringify({type: "assistant", message: {role: "assistant", content: [
                {type: "text", text: "Starting the refactor."}]}}),
        ].join("\n"));

        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const server = buildMcpServer();
        client = new Client({name: "test-client", version: "0.0.0"});
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    });

    after(async () => {
        await client.close();
        rmSync(repo, {recursive: true, force: true});
    });

    it("lists the continuity tools", async () => {
        const {tools} = await client.listTools();
        assert.deepEqual(
            tools.map((tool) => tool.name).sort(),
            ["memento_handoff", "memento_restore", "memento_resume", "memento_status", "memento_verify"],
        );
    });

    it("memento_resume errors helpfully before any packet exists", async () => {
        const result = await client.callTool({
            name: "memento_resume",
            arguments: {workspace: repo},
        }) as TextResult;

        assert.equal(result.isError, true);
        assert.match(result.content[0]?.text ?? "", /No packet found/);
    });

    it("memento_handoff compiles a packet, then resume/verify/status work", async () => {
        const handoff = await client.callTool({
            name: "memento_handoff",
            arguments: {workspace: repo, transcript, reason: "team_handoff"},
        }) as TextResult;

        assert.notEqual(handoff.isError, true, handoff.content[0]?.text);
        assert.match(handoff.content[0]?.text ?? "", /Sealed packet cp_/);

        const resume = await client.callTool({
            name: "memento_resume",
            arguments: {workspace: repo},
        }) as TextResult;
        assert.notEqual(resume.isError, true);
        assert.match(resume.content[0]?.text ?? "", /continuing a task another agent started/);
        assert.match(resume.content[0]?.text ?? "", /Refactor main\.ts/);

        const verify = await client.callTool({
            name: "memento_verify",
            arguments: {workspace: repo},
        }) as TextResult;
        assert.notEqual(verify.isError, true);
        assert.match(verify.content[0]?.text ?? "", /safe to continue/);

        const status = await client.callTool({
            name: "memento_status",
            arguments: {workspace: repo},
        }) as TextResult;
        assert.match(status.content[0]?.text ?? "", /seal\s+verified/);
    });

    it("memento_verify flags drift with isError", async () => {
        writeFileSync(join(repo, "drift.txt"), "surprise\n");

        const verify = await client.callTool({
            name: "memento_verify",
            arguments: {workspace: repo},
        }) as TextResult;

        assert.equal(verify.isError, true);
        assert.match(verify.content[0]?.text ?? "", /Drift detected/);
        assert.match(verify.content[0]?.text ?? "", /drift\.txt/);

        rmSync(join(repo, "drift.txt"));
    });
});
