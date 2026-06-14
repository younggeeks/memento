import {mkdirSync, writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {join, resolve} from "node:path";
import {randomUUID} from "node:crypto";
import {claudeProjectDir} from "../adapters/claude-code.js";
import type {Packet} from "../packet.js";
import {renderResumePrompt} from "../render.js";

/**
 * Inject a Memento packet as a native Claude Code session file so it appears
 * in the Recent sessions list when the operator opens Claude Code in this
 * workspace.
 *
 * Format: ~/.claude/projects/<encoded-cwd>/<uuid>.jsonl
 * Minimal valid session: queue-operation enqueue/dequeue + user message +
 * last-prompt marker. Claude Code reads these on startup.
 */

export interface ClaudeInjectResult {
    sessionFile: string;
    sessionId: string;
}

export function injectClaudeCode(
    packet: Packet,
    workspaceDir: string,
    home: string = homedir(),
): ClaudeInjectResult {
    const projectDir = claudeProjectDir(workspaceDir, home);
    mkdirSync(projectDir, {recursive: true});

    const iso = new Date().toISOString();
    const sessionId = randomUUID();
    const messageUuid = randomUUID();
    const promptId = randomUUID();
    const cwd = resolve(workspaceDir);
    const resumePrompt = renderResumePrompt(packet);
    const title = `Memento: continue "${packet.task.title}" (${packet.packet.id})`;

    const lines = [
        JSON.stringify({
            type: "queue-operation",
            operation: "enqueue",
            timestamp: iso,
            sessionId,
            content: title,
        }),
        JSON.stringify({
            type: "queue-operation",
            operation: "dequeue",
            timestamp: iso,
            sessionId,
        }),
        JSON.stringify({
            parentUuid: null,
            isSidechain: false,
            promptId,
            type: "user",
            message: {role: "user", content: resumePrompt},
            uuid: messageUuid,
            timestamp: iso,
            sessionId,
            cwd,
        }),
        JSON.stringify({
            type: "last-prompt",
            lastPrompt: title,
            leafUuid: messageUuid,
            sessionId,
        }),
    ];

    const sessionFile = join(projectDir, `${sessionId}.jsonl`);
    writeFileSync(sessionFile, lines.join("\n") + "\n", "utf8");

    return {sessionFile, sessionId};
}
