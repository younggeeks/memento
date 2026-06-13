#!/usr/bin/env node
import {existsSync, readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {join, resolve} from "node:path";
import {latestClaudeTranscript, loadClaudeLedger} from "./adapters/claude-code.js";
import {writePacketArtifacts} from "./artifacts.js";
import {compilePacket} from "./compile.js";
import {verifyWorkspace} from "./git.js";
import {handleHookPayload, installClaudeHooks, readStdin} from "./hooks.js";
import {PacketSchema, packetJsonSchema, verifySeal, type Packet} from "./packet.js";
import {renderResumePrompt} from "./render.js";

const HELP = `baton — cross-agent session continuity

Usage:
  baton compile [--agent claude-code] [--transcript <path>] [--workspace <dir>]
                [--reason <reason>] [--task <taskId>] [--no-snapshot]
      Compile a Continuation Packet from an agent session and write it to
      <workspace>/.baton/handoff.json + HANDOFF.md.
      --transcript defaults to the newest Claude Code transcript for the
      workspace. --reason: context_exhaustion | operator_switch | session_end
      | scheduled | team_handoff (default: operator_switch).

  baton resume [--workspace <dir>]
      Print the resume prompt (instructions + packet) for pasting into, or
      piping to, the next agent:  codex exec "$(baton resume)"

  baton verify [--workspace <dir>]
      Compare the live workspace against the packet's recorded git state.
      Exit 0 when clean, 1 on drift.

  baton status [--workspace <dir>]
      Summarize the current packet.

  baton schema
      Print the Packet v1 JSON Schema.

  baton install-hooks claude-code [--workspace <dir>] [--command <cmd>]
      Add PreCompact + SessionEnd hooks to <workspace>/.claude/settings.json
      so a packet is compiled automatically the moment context pressure hits.
      --command defaults to "baton hook" (requires baton on PATH).

  baton hook
      Hook entrypoint: reads the Claude Code hook payload from stdin and
      compiles a packet from the session's own transcript. Always exits 0.
`;

function flag(args: string[], name: string): string | undefined {
    const index = args.indexOf(name);
    return index !== -1 ? args[index + 1] : undefined;
}

function batonDir(workspace: string): string {
    return join(workspace, ".baton");
}

function readPacket(workspace: string): Packet {
    const path = join(batonDir(workspace), "handoff.json");

    if (!existsSync(path)) {
        console.error(`No packet found at ${path} — run \`baton compile\` first.`);
        process.exit(1);
    }

    return PacketSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

const REASONS = ["context_exhaustion", "operator_switch", "session_end", "scheduled", "team_handoff"] as const;

async function main(): Promise<void> {
    const [command, ...args] = process.argv.slice(2);
    const workspace = resolve(flag(args, "--workspace") ?? process.cwd());

    if (command === "version" || command === "--version" || command === "-v") {
        // ../package.json resolves from both src/ (tsx dev) and dist/ (built).
        const pkg = createRequire(import.meta.url)("../package.json") as {version: string};
        console.log(`baton ${pkg.version}`);
        return;
    }

    switch (command) {
        case "compile": {
            const agent = flag(args, "--agent") ?? "claude-code";

            if (agent !== "claude-code") {
                console.error(`Adapter "${agent}" is not implemented yet (claude-code only in Phase 0).`);
                process.exit(1);
            }

            const transcript = flag(args, "--transcript") ?? latestClaudeTranscript(workspace);

            if (!transcript || !existsSync(transcript)) {
                console.error(
                    `No transcript found for ${workspace}.\n` +
                    `Pass one explicitly: baton compile --transcript ~/.claude/projects/<dir>/<session>.jsonl`,
                );
                process.exit(1);
            }

            const reasonInput = flag(args, "--reason") ?? "operator_switch";

            if (!(REASONS as readonly string[]).includes(reasonInput)) {
                console.error(`Unknown --reason "${reasonInput}". One of: ${REASONS.join(", ")}`);
                process.exit(1);
            }

            const ledger = loadClaudeLedger(transcript);
            const taskId = flag(args, "--task");
            const packet = await compilePacket({
                ledger,
                workspaceDir: workspace,
                reason: reasonInput as Packet["packet"]["reason"],
                ...(taskId ? {taskId} : {}),
                ...(args.includes("--no-snapshot") ? {noSnapshot: true} : {}),
            });

            const artifacts = writePacketArtifacts(workspace, packet);

            console.log(`Sealed packet ${packet.packet.id} (task ${packet.packet.taskId})`);
            console.log(`  ledger:    ${transcript} (${ledger.events.length} events)`);
            console.log(`  snapshot:  ${packet.workspace.git?.snapshotRef ?? "(none)"}`);
            console.log(`  redaction: ${packet.redaction.count} hit(s)`);
            console.log(`  wrote:     ${artifacts.jsonPath}`);
            console.log(`             ${artifacts.markdownPath}`);
            return;
        }

        case "install-hooks": {
            const agent = args.find((arg) => !arg.startsWith("--")) ?? "claude-code";

            if (agent !== "claude-code") {
                console.error(`Hook installer for "${agent}" is not implemented yet (claude-code only).`);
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
            const p = packet.packet;
            console.log(`packet   ${p.id} (seq ${p.seq}${p.parent ? `, parent ${p.parent}` : ""})`);
            console.log(`task     ${p.taskId} — ${packet.task.title}`);
            console.log(`from     ${p.from.peer} (${p.from.agent}) · reason ${p.reason} · ${p.createdAt}`);
            console.log(`seal     ${packet.seal ? (verifySeal(packet) ? "verified" : "INVALID") : "missing"}`);
            console.log(`next     ${packet.next[0] ?? "(none)"}`);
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
