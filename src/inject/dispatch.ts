import type {Packet} from "../packet.js";

export type InjectTarget = "codex" | "antigravity" | "claude-code";

export const INJECT_TARGETS: readonly InjectTarget[] = ["codex", "antigravity", "claude-code"];

export function isInjectTarget(value: string): value is InjectTarget {
    return (INJECT_TARGETS as readonly string[]).includes(value);
}

/**
 * Write the packet as a native session for the target agent. Shared by the
 * `inject` and `handoff` CLI commands and the `memento_handoff` MCP tool, so the
 * per-agent logic lives in exactly one place. Returns human-readable summary
 * lines; the caller decides how to surface them.
 */
export async function injectPacket(
    target: InjectTarget,
    packet: Packet,
    workspace: string,
): Promise<string[]> {
    if (target === "codex") {
        const {injectCodexSession} = await import("./codex.js");
        const r = injectCodexSession(packet, workspace);
        return [
            "Injected Codex session:",
            `  id:      ${r.sessionId}`,
            `  rollout: ${r.rolloutPath}`,
            `  sqlite:  ${r.sqliteUpdated ? "updated" : "skipped/unavailable"}`,
            "  Open Codex — the session will appear in Recent.",
        ];
    }

    if (target === "antigravity") {
        const {injectAntigravitySession} = await import("./antigravity.js");
        const r = injectAntigravitySession(packet, workspace);
        return [
            "Injected Antigravity session:",
            `  id:         ${r.sessionId}`,
            `  transcript: ${r.transcriptPath}`,
            `  sqlite:     ${r.sqliteUpdated ? "updated" : "skipped/unavailable"}`,
            "  Open Antigravity — the session will appear in the sidebar.",
        ];
    }

    const {injectClaudeCode} = await import("./claude-code.js");
    const r = injectClaudeCode(packet, workspace);
    return [
        "Injected Claude Code session:",
        `  file: ${r.sessionFile}`,
        "  Open Claude Code in this workspace — the continuation will appear in Recent.",
    ];
}
