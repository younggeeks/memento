#!/usr/bin/env node
import {createRequire} from "node:module";
import {resolve} from "node:path";
import {loadPacket} from "./artifacts.js";
import {verifyWorkspace} from "./git.js";
import {AGENTS, performHandoff, REASONS} from "./handoff.js";
import {handleHookPayload, installClaudeHooks, readStdin} from "./hooks.js";
import {runMcpServer} from "./mcp.js";
import {packetJsonSchema, verifySeal, type Packet} from "./packet.js";
import {renderResumePrompt, renderStatus} from "./render.js";
import {INJECT_TARGETS, injectPacket, isInjectTarget} from "./inject/dispatch.js";

const HELP = `baton — cross-agent session continuity

Usage:
  baton compile [--agent claude-code|codex|gemini-cli|antigravity|pi|opencode]
                [--transcript <path>] [--workspace <dir>] [--reason <reason>]
                [--task <taskId>] [--no-snapshot]
      Compile a Continuation Packet from an agent session and write it to
      <workspace>/.baton/handoff.json + HANDOFF.md.
      --reason: context_exhaustion | operator_switch | session_end |
      scheduled | team_handoff  (default: operator_switch)

  baton inject codex|antigravity|claude-code [--workspace <dir>]
      Write the compiled packet as a native session in the target agent's
      sessions directory so it appears in their Recent list — no paste step.
        codex        → ~/.codex/sessions/<date>/rollout-*.jsonl  + SQLite index
        antigravity  → brain logs + SQLite
        claude-code  → ~/.claude/projects/<workspace>/<uuid>.jsonl

  baton handoff <from> <to> [--workspace <dir>] [--reason <reason>]
      One shot: compile the latest <from> session and inject it as a native
      <to> session — the whole point of baton.
        <from>: claude-code | codex | gemini-cli | antigravity | pi | opencode
        <to>:   codex | claude-code | antigravity
      e.g.  baton handoff codex claude-code

  baton resume [--workspace <dir>]
      Print the resume prompt for pasting into any agent:
      codex exec "$(baton resume)"

  baton verify [--workspace <dir>]
      Compare the live workspace against the packet's recorded git state.
      Exit 0 when clean, 1 on drift.

  baton status [--workspace <dir>]
      One-line packet summary.

  baton schema
      Print the Packet v1 JSON Schema.

  baton install-hooks claude-code [--workspace <dir>] [--command <cmd>]
      Add PreCompact + SessionEnd hooks to <workspace>/.claude/settings.json
      so a packet is compiled automatically at context pressure.
      --command defaults to "baton hook" (requires baton on PATH).

  baton install-hooks codex
      Register [mcp_servers.baton] in ~/.codex/config.toml so Codex calls
      baton_resume / baton_handoff natively. Idempotent, append-only.

  baton hook
      Hook stdin entrypoint: reads the Claude Code hook payload and compiles
      a packet from the session's own transcript. Always exits 0.

  baton mcp
      Run Baton as an MCP server over stdio, exposing baton_handoff,
      baton_resume, baton_verify, baton_status as native agent tools.
      Register: claude mcp add baton -- baton mcp

  baton bench [--json <path>]
      Continuity Bench: fixed scenarios scoring packet fidelity
      (objective survival, failure surfacing, in-flight state, redaction,
      chain integrity). Offline, reproducible. Exit 1 on any failed check.

  baton bench-live [--exec "<cmd>"] [--baseline] [--json <path>]
      Live bench: a REAL receiving agent gets the resume prompt on stdin in
      a fixture repo; what it does is scored mechanically (next step done,
      constraint honored, completed work not redone). --baseline adds a
      cold-start arm — the delta is what the packet buys.
      Default executor: claude -p --permission-mode acceptEdits
`;

function flag(args: string[], name: string): string | undefined {
    const index = args.indexOf(name);
    return index !== -1 ? args[index + 1] : undefined;
}

function readPacket(workspace: string): Packet {
    const packet = loadPacket(workspace);

    if (!packet) {
        console.error(`No packet found in ${workspace}/.baton — run \`baton compile\` first.`);
        process.exit(1);
    }

    return packet;
}

async function main(): Promise<void> {
    const [command, ...args] = process.argv.slice(2);
    const workspace = resolve(flag(args, "--workspace") ?? process.cwd());

    if (command === "version" || command === "--version" || command === "-v") {
        const pkg = createRequire(import.meta.url)("../package.json") as {version: string};
        console.log(`baton ${pkg.version}`);
        return;
    }

    switch (command) {
        case "compile": {
            const reasonInput = flag(args, "--reason") ?? "operator_switch";

            if (!(REASONS as readonly string[]).includes(reasonInput)) {
                console.error(`Unknown --reason "${reasonInput}". One of: ${REASONS.join(", ")}`);
                process.exit(1);
            }

            const agent = flag(args, "--agent");
            const transcript = flag(args, "--transcript");
            const taskId = flag(args, "--task");

            const result = await performHandoff({
                workspaceDir: workspace,
                reason: reasonInput as Packet["packet"]["reason"],
                ...(agent ? {agent} : {}),
                ...(transcript ? {transcript} : {}),
                ...(taskId ? {taskId} : {}),
                ...(args.includes("--no-snapshot") ? {noSnapshot: true} : {}),
            });

            const {packet, artifacts} = result;
            console.log(`Sealed packet ${packet.packet.id} (task ${packet.packet.taskId}, seq ${packet.packet.seq})`);
            console.log(`  ledger:    ${result.transcriptPath} (${result.eventCount} events)`);
            console.log(`  snapshot:  ${packet.workspace.git?.snapshotRef ?? "(none)"}`);
            console.log(`  redaction: ${packet.redaction.count} hit(s)`);
            console.log(`  wrote:     ${artifacts.jsonPath}`);
            console.log(`             ${artifacts.markdownPath}`);
            return;
        }

        case "inject": {
            const target = args.find((a) => !a.startsWith("--"));

            if (!target || !isInjectTarget(target)) {
                console.error(`Usage: baton inject ${INJECT_TARGETS.join("|")} [--workspace <dir>]`);
                process.exit(1);
            }

            const packet = readPacket(workspace);

            try {
                const lines = await injectPacket(target, packet, workspace);
                console.log(lines.join("\n"));
            } catch (err) {
                console.error(`Inject failed: ${err instanceof Error ? err.message : String(err)}`);
                process.exit(1);
            }
            return;
        }

        case "handoff": {
            // One shot: compile from <from>, inject into <to>. The whole point
            // of baton — pass the live session straight to the next agent.
            const positionals = args.filter((a) => !a.startsWith("--"));
            const from = positionals[0];
            const to = positionals[1];

            if (!from || !to || !(AGENTS as readonly string[]).includes(from) || !isInjectTarget(to)) {
                console.error(`Usage: baton handoff <from> <to>    e.g. baton handoff codex claude-code`);
                console.error(`  <from> (session to read): ${AGENTS.join(" | ")}`);
                console.error(`  <to>   (native target):   ${INJECT_TARGETS.join(" | ")}`);
                process.exit(1);
            }

            const reasonInput = flag(args, "--reason") ?? "operator_switch";
            if (!(REASONS as readonly string[]).includes(reasonInput)) {
                console.error(`Unknown --reason "${reasonInput}". One of: ${REASONS.join(", ")}`);
                process.exit(1);
            }

            const transcript = flag(args, "--transcript");
            const result = await performHandoff({
                workspaceDir: workspace,
                reason: reasonInput as Packet["packet"]["reason"],
                agent: from,
                ...(transcript ? {transcript} : {}),
                ...(args.includes("--no-snapshot") ? {noSnapshot: true} : {}),
            });
            console.log(`Compiled packet ${result.packet.packet.id} from ${from} (${result.eventCount} events).`);

            try {
                const lines = await injectPacket(to, result.packet, workspace);
                console.log(lines.join("\n"));
            } catch (err) {
                console.error(`Inject failed: ${err instanceof Error ? err.message : String(err)}`);
                process.exit(1);
            }
            console.log(`\nHanded off ${from} → ${to}.`);
            return;
        }

        case "mcp": {
            await runMcpServer();
            return;
        }

        case "bench-live": {
            const {runLiveBench, formatLiveBenchReport, shellExecutor} = await import("./bench-live.js");
            const command = flag(args, "--exec") ?? "claude -p --permission-mode acceptEdits";
            const report = await runLiveBench({
                executor: shellExecutor(command),
                executorLabel: command,
                ...(args.includes("--baseline") ? {baseline: true} : {}),
            });

            console.log(formatLiveBenchReport(report));

            const liveOut = flag(args, "--json");

            if (liveOut) {
                const {writeFileSync} = await import("node:fs");
                writeFileSync(liveOut, `${JSON.stringify(report, null, 2)}\n`);
                console.log(`report: ${liveOut}`);
            }
            return;
        }

        case "bench": {
            const {runContinuityBench, formatBenchReport} = await import("./bench.js");
            const report = await runContinuityBench();
            console.log(formatBenchReport(report));

            const out = flag(args, "--json");

            if (out) {
                const {writeFileSync} = await import("node:fs");
                writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
                console.log(`report: ${out}`);
            }

            if (!report.allPassed) {
                process.exit(1);
            }
            return;
        }

        case "install-hooks": {
            const agent = args.find((arg) => !arg.startsWith("--")) ?? "claude-code";

            if (agent === "codex") {
                const {installCodexMcp} = await import("./hooks.js");
                const result = installCodexMcp();
                console.log(result.installed
                    ? `Registered [mcp_servers.baton] in ${result.configPath}`
                    : `Already registered in ${result.configPath} — left as-is.`);
                console.log(`Codex can now call baton_resume / baton_handoff / baton_verify / baton_status natively.`);
                return;
            }

            if (agent !== "claude-code") {
                console.error(`Installer for "${agent}" is not implemented yet (claude-code | codex).`);
                process.exit(1);
            }

            const command = flag(args, "--command") ?? "baton hook";
            const result = installClaudeHooks(workspace, command);

            console.log(`Updated ${result.settingsPath}`);
            result.installed.forEach((event) => console.log(`  + ${event} → ${command}`));
            result.skipped.forEach((event) => console.log(`  = ${event} (already installed, left as-is)`));

            if (command === "baton hook") {
                console.log(`\nNote: "baton" must be on PATH for hooks to fire (pnpm build && npm link).`);
            }
            return;
        }

        case "hook": {
            const outcome = await handleHookPayload(await readStdin());
            console.error(outcome.message);
            // Always exit 0: a capture failure must never disrupt the
            // session it is trying to protect.
            return;
        }

        case "resume": {
            const packet = readPacket(workspace);

            if (!verifySeal(packet)) {
                console.error("⚠ Packet seal does not verify — it was modified after sealing. Refusing.");
                process.exit(1);
            }

            console.log(renderResumePrompt(packet));
            return;
        }

        case "verify": {
            const packet = readPacket(workspace);

            if (!packet.workspace.git) {
                console.log("Packet carries no git state; nothing to verify.");
                return;
            }

            const report = await verifyWorkspace(workspace, packet.workspace.git);

            if (report.clean) {
                console.log(`✓ Workspace matches packet ${packet.packet.id} — safe to continue.`);
                return;
            }

            console.error(`✗ Drift detected against packet ${packet.packet.id}:`);
            report.drift.forEach((line) => console.error(`  ${line}`));
            process.exit(1);
            // eslint-disable-next-line no-unreachable
            return;
        }

        case "status": {
            const packet = readPacket(workspace);
            console.log(renderStatus(packet, verifySeal(packet)));
            return;
        }

        case "schema": {
            console.log(JSON.stringify(packetJsonSchema(), null, 2));
            return;
        }

        default: {
            console.log(HELP);
            process.exit(command ? 1 : 0);
        }
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
