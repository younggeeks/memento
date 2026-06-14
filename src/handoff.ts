import {existsSync} from "node:fs";
import {latestClaudeTranscript, loadClaudeLedger} from "./adapters/claude-code.js";
import {latestCodexRollout, loadCodexLedger} from "./adapters/codex.js";
import {latestAntigravityConversation, loadAntigravityLedger} from "./adapters/antigravity.js";
import {latestGeminiCheckpoint, loadGeminiLedger} from "./adapters/gemini.js";
import {latestPiSession, loadPiLedger} from "./adapters/pi.js";
import {latestOpencodeSession, loadOpencodeLedger} from "./adapters/opencode.js";
import {chainFromPrior, writePacketArtifacts, type WrittenArtifacts} from "./artifacts.js";
import {compilePacket} from "./compile.js";
import type {Packet} from "./packet.js";

/**
 * The one handoff path. CLI `compile`, the Claude hook, and the MCP
 * `memento_handoff` tool all run through here, so every entry point gets
 * identical behavior: adapter dispatch, session discovery, chain
 * continuation, compilation, and artifact writing.
 */

export const AGENTS = ["claude-code", "codex", "gemini-cli", "antigravity", "pi", "opencode"] as const;
export type AgentName = (typeof AGENTS)[number];

export const REASONS = [
    "context_exhaustion",
    "operator_switch",
    "session_end",
    "scheduled",
    "team_handoff",
] as const;

export interface PerformHandoffOptions {
    workspaceDir: string;
    agent?: string;
    transcript?: string;
    reason?: Packet["packet"]["reason"];
    taskId?: string;
    noSnapshot?: boolean;
}

export interface HandoffResult {
    packet: Packet;
    artifacts: WrittenArtifacts;
    transcriptPath: string;
    eventCount: number;
}

export async function performHandoff(options: PerformHandoffOptions): Promise<HandoffResult> {
    const agent = options.agent ?? "claude-code";

    if (!(AGENTS as readonly string[]).includes(agent)) {
        throw new Error(`Adapter "${agent}" is not implemented yet (${AGENTS.join(" | ")}).`);
    }

    const transcript = options.transcript ?? discoverSession(agent, options.workspaceDir);

    if (!transcript || !existsSync(transcript)) {
        throw new Error(
            `No ${agent} transcript found for ${options.workspaceDir} — pass one explicitly (--transcript / transcript).`,
        );
    }

    const ledger = agent === "codex"
        ? loadCodexLedger(transcript)
        : agent === "gemini-cli"
            ? loadGeminiLedger(transcript)
            : agent === "antigravity"
                ? loadAntigravityLedger(transcript)
                : agent === "pi"
                    ? loadPiLedger(transcript)
                    : agent === "opencode"
                        ? loadOpencodeLedger(transcript)
                        : loadClaudeLedger(transcript);

    if (ledger.events.length === 0) {
        throw new Error(`Transcript ${transcript} contained no usable events.`);
    }

    // Continue the workspace's packet chain unless the caller pins a task.
    const chain = options.taskId ? undefined : chainFromPrior(options.workspaceDir);

    const packet = await compilePacket({
        ledger,
        workspaceDir: options.workspaceDir,
        reason: options.reason ?? "operator_switch",
        ...(options.taskId ? {taskId: options.taskId} : {}),
        ...(chain ? {taskId: chain.taskId, parent: chain.parent, seq: chain.seq} : {}),
        ...(options.noSnapshot ? {noSnapshot: true} : {}),
    });

    const artifacts = writePacketArtifacts(options.workspaceDir, packet);

    return {packet, artifacts, transcriptPath: transcript, eventCount: ledger.events.length};
}

function discoverSession(agent: string, workspaceDir: string): string | undefined {
    switch (agent) {
        case "codex":
            return latestCodexRollout(workspaceDir);
        // Gemini checkpoints carry no cwd, so discovery is global-newest,
        // not workspace-scoped — see adapters/gemini.ts.
        case "gemini-cli":
            return latestGeminiCheckpoint();
        case "antigravity":
            return latestAntigravityConversation(workspaceDir);
        case "pi":
            return latestPiSession(workspaceDir);
        // opencode sessions live in a global store with no cwd, so discovery is
        // newest-session, not workspace-scoped — see adapters/opencode.ts.
        case "opencode":
            return latestOpencodeSession(workspaceDir);
        default:
            return latestClaudeTranscript(workspaceDir);
    }
}
