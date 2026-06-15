#!/usr/bin/env node
import {createRequire} from "node:module";
import {resolve} from "node:path";
import {loadPacket} from "./artifacts.js";
import {captureGitState, restoreWorkspace, snapshotRefExists, verifyWorkspace} from "./git.js";
import {AGENTS, performHandoff, REASONS} from "./handoff.js";
import {handleHookPayload, installClaudeHooks, readStdin} from "./hooks.js";
import {runMcpServer} from "./mcp.js";
import {packetJsonSchema, verifySeal, type Packet} from "./packet.js";
import {renderResumePrompt, renderStatus} from "./render.js";
import {INJECT_TARGETS, injectPacket, isInjectTarget} from "./inject/dispatch.js";
import {RECORD_TYPES, recallRecords, recordText, recordsFromPacket, scopeFromPacket} from "./records.js";

const HELP = `memento — cross-agent session continuity

Usage:
  memento compile [--agent claude-code|codex|gemini-cli|antigravity|pi|opencode]
                [--transcript <path>] [--workspace <dir>] [--reason <reason>]
                [--task <taskId>] [--no-snapshot]
      Compile a Continuation Packet from an agent session and write it to
      <workspace>/.memento/handoff.json + HANDOFF.md.
      --reason: context_exhaustion | operator_switch | session_end |
      scheduled | team_handoff  (default: operator_switch)

  memento inject codex|antigravity|claude-code [--workspace <dir>]
      Write the compiled packet as a native session in the target agent's
      sessions directory so it appears in their Recent list — no paste step.
        codex        → ~/.codex/sessions/<date>/rollout-*.jsonl  + SQLite index
        antigravity  → brain logs + SQLite
        claude-code  → ~/.claude/projects/<workspace>/<uuid>.jsonl

  memento handoff <from> <to> [--workspace <dir>] [--reason <reason>]
      One shot: compile the latest <from> session and inject it as a native
      <to> session — the whole point of memento.
        <from>: claude-code | codex | gemini-cli | antigravity | pi | opencode
        <to>:   codex | claude-code | antigravity
      e.g.  memento handoff codex claude-code

  memento resume [--workspace <dir>]
      Print the resume prompt for pasting into any agent:
      codex exec "$(memento resume)"

  memento verify [--workspace <dir>]
      Compare the live workspace against the packet's recorded git state.
      Exit 0 when clean, 1 on drift.

  memento restore [--workspace <dir>] [--force]
      Materialize the packet's working-tree snapshot into the workspace — the
      prior agent's actual uncommitted + untracked files, not just a summary.
      Refuses to overwrite diverging local edits unless --force.

  memento status [--workspace <dir>]
      One-line packet summary.

  memento records [--type fact|preference|guideline|memory|message|state] [--json]
      Project the current packet into typed memory records (the memory model:
      docs/MEMORY_ARCHITECTURE.md). 'state' is the working-memory record.

  memento recall [query...] [--type <t>] [--limit N] [--json]
      Scope-bound, query-ranked recall over the records (offline lexical rank).
      No query → most relevant by type (working memory first). Powers prefetch.

  memento schema
      Print the Packet v1 JSON Schema.

  memento install-hooks claude-code [--workspace <dir>] [--command <cmd>]
      Add PreCompact + SessionEnd hooks to <workspace>/.claude/settings.json
      so a packet is compiled automatically at context pressure.
      --command defaults to "memento hook" (requires memento on PATH).

  memento install-hooks codex
      Register [mcp_servers.memento] in ~/.codex/config.toml so Codex calls
      memento_resume / memento_handoff natively. Idempotent, append-only.

  memento hook
      Hook stdin entrypoint: reads the Claude Code hook payload and compiles
      a packet from the session's own transcript. Always exits 0.

  memento mcp
      Run Memento as an MCP server over stdio, exposing memento_handoff,
      memento_resume, memento_verify, memento_status as native agent tools.
      Register: claude mcp add memento -- memento mcp

  memento bench [--json <path>]
      Continuity Bench: fixed scenarios scoring packet fidelity
      (objective survival, failure surfacing, in-flight state, redaction,
      chain integrity). Offline, reproducible. Exit 1 on any failed check.

  memento bench-live [--exec "<cmd>"] [--baseline] [--json <path>]
      Live bench: a REAL receiving agent gets the resume prompt on stdin in
      a fixture repo; what it does is scored mechanically (next step done,
      constraint honored, completed work not redone). --baseline adds a
      cold-start arm — the delta is what the packet buys.
      Default executor: claude -p --permission-mode acceptEdits

  memento bench-resume [--exec "<cmd>"] [--arms memento,notes,cold] [--json <path>]
      Resumption-Fidelity Bench: a real agent continues half-finished tasks
      across three arms — memento (full state + working-tree restore), notes
      (plain handoff prose), cold (nothing). Scores next-step done, constraint
      honored, no-redo, and uncommitted-work carried over. The memento-vs-notes
      delta is the headline: executable state beats notes.
`;

function flag(args: string[], name: string): string | undefined {
    const index = args.indexOf(name);
    return index !== -1 ? args[index + 1] : undefined;
}

function readPacket(workspace: string): Packet {
    const packet = loadPacket(workspace);

    if (!packet) {
        console.error(`No packet found in ${workspace}/.memento — run \`memento compile\` first.`);
        process.exit(1);
    }

    return packet;
}

async function main(): Promise<void> {
    const [command, ...args] = process.argv.slice(2);
    const workspace = resolve(flag(args, "--workspace") ?? process.cwd());

    if (command === "version" || command === "--version" || command === "-v") {
        const pkg = createRequire(import.meta.url)("../package.json") as {version: string};
        console.log(`memento ${pkg.version}`);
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
                console.error(`Usage: memento inject ${INJECT_TARGETS.join("|")} [--workspace <dir>]`);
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
            // of memento — pass the live session straight to the next agent.
            const positionals = args.filter((a) => !a.startsWith("--"));
            const from = positionals[0];
            const to = positionals[1];

            if (!from || !to || !(AGENTS as readonly string[]).includes(from) || !isInjectTarget(to)) {
                console.error(`Usage: memento handoff <from> <to>    e.g. memento handoff codex claude-code`);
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

        case "bench-resume": {
            const {runResumeBench, formatResumeBenchReport, ALL_ARMS} = await import("./bench-resume.js");
            const {shellExecutor} = await import("./bench-live.js");
            const command = flag(args, "--exec") ?? "claude -p --permission-mode acceptEdits";
            const armsFlag = flag(args, "--arms");
            const arms = armsFlag
                ? armsFlag.split(",").map((a) => a.trim()).filter((a) => (ALL_ARMS as readonly string[]).includes(a))
                : undefined;

            const report = await runResumeBench({
                executor: shellExecutor(command),
                executorLabel: command,
                ...(arms && arms.length ? {arms: arms as Array<"memento" | "notes" | "cold">} : {}),
            });

            console.log(formatResumeBenchReport(report));

            const out = flag(args, "--json");
            if (out) {
                const {writeFileSync} = await import("node:fs");
                writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
                console.log(`report: ${out}`);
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
                    ? `Registered [mcp_servers.memento] in ${result.configPath}`
                    : `Already registered in ${result.configPath} — left as-is.`);
                console.log(`Codex can now call memento_resume / memento_handoff / memento_verify / memento_status natively.`);
                return;
            }

            if (agent !== "claude-code") {
                console.error(`Installer for "${agent}" is not implemented yet (claude-code | codex).`);
                process.exit(1);
            }

            const command = flag(args, "--command") ?? "memento hook";
            const result = installClaudeHooks(workspace, command);

            console.log(`Updated ${result.settingsPath}`);
            result.installed.forEach((event) => console.log(`  + ${event} → ${command}`));
            result.skipped.forEach((event) => console.log(`  = ${event} (already installed, left as-is)`));

            if (command === "memento hook") {
                console.log(`\nNote: "memento" must be on PATH for hooks to fire (pnpm build && npm link).`);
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

        case "restore": {
            const packet = readPacket(workspace);
            const snapshotRef = packet.workspace.git?.snapshotRef;

            if (!snapshotRef) {
                console.error("Packet carries no working-tree snapshot — nothing to restore.");
                process.exit(1);
            }

            if (!(await snapshotRefExists(workspace, snapshotRef))) {
                console.error(`Snapshot ${snapshotRef} is not present in this repo.`);
                console.error("Restore runs where the packet was captured; cross-machine restore needs a bundle.");
                process.exit(1);
            }

            // Don't silently clobber the receiver's own uncommitted work: refuse
            // when the live tree has edits that diverge from the packet, unless
            // --force. A clean checkout (or one already matching the packet) is
            // safe — that's the primary "bring the work here" case.
            const force = args.includes("--force");

            if (!force && packet.workspace.git) {
                const current = await captureGitState(workspace);

                if (current && current.dirty.length > 0) {
                    const report = await verifyWorkspace(workspace, packet.workspace.git);

                    if (!report.clean) {
                        console.error("⚠ Workspace has uncommitted changes that diverge from the packet — restore would overwrite them.");
                        report.drift.forEach((line) => console.error(`  ${line}`));
                        console.error("Commit/stash your changes, or re-run with --force to overwrite.");
                        process.exit(1);
                    }
                }
            }

            const result = await restoreWorkspace(workspace, snapshotRef);
            console.log(`✓ Restored ${result.files.length} file(s) from ${snapshotRef} into ${workspace}.`);
            result.files.slice(0, 12).forEach((file) => console.log(`  ${file}`));

            if (result.files.length > 12) {
                console.log(`  … and ${result.files.length - 12} more`);
            }

            console.log("\nThe prior agent's working tree (uncommitted + untracked included) is now in place.");
            return;
        }

        case "recall": {
            const packet = readPacket(workspace);
            const typeFilter = flag(args, "--type");

            if (typeFilter && !(RECORD_TYPES as readonly string[]).includes(typeFilter)) {
                console.error(`Unknown --type "${typeFilter}". One of: ${RECORD_TYPES.join(", ")}`);
                process.exit(1);
            }

            const limitRaw = flag(args, "--limit");
            const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
            // Everything that isn't a flag or a flag value is the query.
            const flagValues = new Set([typeFilter, limitRaw, workspace].filter(Boolean) as string[]);
            const query = args
                .filter((a) => !a.startsWith("--") && !flagValues.has(a))
                .join(" ");

            const records = recordsFromPacket(packet);
            const hits = recallRecords(records, query, scopeFromPacket(packet), {
                ...(typeFilter ? {types: [typeFilter as (typeof RECORD_TYPES)[number]]} : {}),
                ...(limit && Number.isFinite(limit) ? {limit} : {}),
            });

            if (args.includes("--json")) {
                console.log(JSON.stringify(hits, null, 2));
                return;
            }

            console.log(`${hits.length} record(s)${query ? ` for "${query}"` : " (no query — by relevance)"}`);
            for (const {record, score} of hits) {
                const body = recordText(record);
                console.log(`  [${record.type}${score ? ` ·${score}` : ""}] ${body.length > 100 ? `${body.slice(0, 100)}…` : body}`);
            }
            return;
        }

        case "status": {
            const packet = readPacket(workspace);
            console.log(renderStatus(packet, verifySeal(packet)));
            return;
        }

        case "records": {
            const packet = readPacket(workspace);
            const typeFilter = flag(args, "--type");

            if (typeFilter && !(RECORD_TYPES as readonly string[]).includes(typeFilter)) {
                console.error(`Unknown --type "${typeFilter}". One of: ${RECORD_TYPES.join(", ")}`);
                process.exit(1);
            }

            const all = recordsFromPacket(packet);
            const records = typeFilter ? all.filter((r) => r.type === typeFilter) : all;

            if (args.includes("--json")) {
                console.log(JSON.stringify(records, null, 2));
                return;
            }

            const scope = records[0]?.scope;
            console.log(`${records.length} record(s)${scope ? ` · repo ${scope.repo} · branch ${scope.branch ?? "(detached)"}` : ""}`);

            for (const r of records) {
                const body = r.type === "state"
                    ? `task: ${r.task}`
                    : r.type === "message"
                        ? `${r.tool}${r.target ? ` ${r.target}` : ""} → ${r.outcome}`
                        : r.text;
                console.log(`  [${r.type}] ${body.length > 100 ? `${body.slice(0, 100)}…` : body}`);
            }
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
