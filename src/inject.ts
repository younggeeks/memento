/**
 * Public re-export surface for the inject sub-modules. Consumers can either
 * import from this file (unified API) or from the individual adapters in
 * src/inject/ (for tree-shaking or CLI lazy imports).
 */
export {injectCodexSession} from "./inject/codex.js";
export type {InjectResult as CodexInjectResult} from "./inject/codex.js";
export {injectAntigravitySession} from "./inject/antigravity.js";
export type {InjectResult as AntigravityInjectResult} from "./inject/antigravity.js";
export {injectClaudeCode} from "./inject/claude-code.js";
export type {ClaudeInjectResult} from "./inject/claude-code.js";

import {homedir} from "node:os";
import {loadPacket} from "./artifacts.js";
import {injectCodexSession} from "./inject/codex.js";
import {injectAntigravitySession} from "./inject/antigravity.js";
import {injectClaudeCode} from "./inject/claude-code.js";
import type {Packet} from "./packet.js";

export type InjectTarget = "codex" | "antigravity" | "claude-code";

export interface InjectResult {
    target: InjectTarget;
    sessionFile: string;
    hint: string;
}

/** Inject a sealed packet into the given target agent's sessions directory. */
export function injectSession(
    packet: Packet,
    target: InjectTarget,
    workspaceDir: string,
    home: string = homedir(),
): InjectResult {
    if (target === "codex") {
        const r = injectCodexSession(packet, workspaceDir, home);
        return {
            target,
            sessionFile: r.rolloutPath,
            hint: `Open Codex — the session will appear in Recent.`,
        };
    }

    if (target === "antigravity") {
        const r = injectAntigravitySession(packet, workspaceDir, home);
        return {
            target,
            sessionFile: r.transcriptPath,
            hint: `Open Antigravity — the session will appear in the sidebar.`,
        };
    }

    const r = injectClaudeCode(packet, workspaceDir, home);
    return {
        target,
        sessionFile: r.sessionFile,
        hint: `Open Claude Code in this workspace — the continuation will appear in Recent.`,
    };
}

/** Convenience: load packet from workspace and inject. */
export function injectFromWorkspace(
    workspaceDir: string,
    target: InjectTarget,
    home: string = homedir(),
): InjectResult {
    const packet = loadPacket(workspaceDir);

    if (!packet) {
        throw new Error(`No packet found in ${workspaceDir}/.memento — run \`memento compile\` first.`);
    }

    return injectSession(packet, target, workspaceDir, home);
}
