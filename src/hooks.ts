import {existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {latestClaudeTranscript, loadClaudeLedger} from "./adapters/claude-code.js";
import {writePacketArtifacts} from "./artifacts.js";
import {compilePacket} from "./compile.js";
import type {Packet} from "./packet.js";

/**
 * Claude Code lifecycle capture (spec §7.1/§7.2). Two pieces:
 *
 *  - installClaudeHooks: writes PreCompact + SessionEnd hooks into the
 *    workspace's .claude/settings.json, each invoking `baton hook`.
 *    PreCompact is the flagship trigger — it fires at the exact moment of
 *    context pressure, which is when a continuation packet matters most.
 *
 *  - handleHookPayload: the receiving end. Claude Code pipes a JSON payload
 *    (hook_event_name, transcript_path, cwd, …) to the hook command's stdin;
 *    this compiles a packet from that exact transcript. It NEVER throws —
 *    a broken hook must not break the user's session.
 */

const HOOK_EVENTS = ["PreCompact", "SessionEnd"] as const;

interface HookEntry {
    matcher?: string;
    hooks: Array<{type: "command"; command: string}>;
}

export interface InstallResult {
    settingsPath: string;
    installed: string[];
    skipped: string[];
}

export function installClaudeHooks(
    workspaceDir: string,
    command = "baton hook",
): InstallResult {
    const dir = join(workspaceDir, ".claude");
    const settingsPath = join(dir, "settings.json");
    mkdirSync(dir, {recursive: true});

    let settings: Record<string, unknown> = {};

    if (existsSync(settingsPath)) {
        try {
            settings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
        } catch {
            throw new Error(`${settingsPath} is not valid JSON — fix or remove it first.`);
        }
    }

    const hooks = (settings.hooks ?? {}) as Record<string, HookEntry[]>;
    const installed: string[] = [];
    const skipped: string[] = [];

    for (const event of HOOK_EVENTS) {
        const entries = hooks[event] ?? [];
        const alreadyInstalled = entries.some((entry) =>
            entry.hooks?.some((hook) => hook.command?.includes("baton")));

        if (alreadyInstalled) {
            skipped.push(event);
            continue;
        }

        entries.push({hooks: [{type: "command", command}]});
        hooks[event] = entries;
        installed.push(event);
    }

    settings.hooks = hooks;
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

    return {settingsPath, installed, skipped};
}

interface HookPayload {
    hook_event_name?: string;
    transcript_path?: string;
    cwd?: string;
}

export interface HookOutcome {
    ok: boolean;
    message: string;
    packet?: Packet;
}

const REASON_BY_EVENT: Record<string, Packet["packet"]["reason"]> = {
    PreCompact: "context_exhaustion",
    SessionEnd: "session_end",
    Stop: "session_end",
};

export async function handleHookPayload(payloadJson: string): Promise<HookOutcome> {
    try {
        const payload = JSON.parse(payloadJson) as HookPayload;
        const workspaceDir = payload.cwd ?? process.cwd();
        const transcript = payload.transcript_path && existsSync(payload.transcript_path)
            ? payload.transcript_path
            : latestClaudeTranscript(workspaceDir);

        if (!transcript) {
            return {ok: false, message: `baton hook: no transcript found for ${workspaceDir}`};
        }

        const reason = REASON_BY_EVENT[payload.hook_event_name ?? ""] ?? "operator_switch";
        const ledger = loadClaudeLedger(transcript);

        if (ledger.events.length === 0) {
            return {ok: false, message: "baton hook: transcript contained no usable events"};
        }

        const packet = await compilePacket({ledger, workspaceDir, reason});
        const artifacts = writePacketArtifacts(workspaceDir, packet);

        return {
            ok: true,
            message: `baton hook: sealed ${packet.packet.id} (${reason}) → ${artifacts.markdownPath}`,
            packet,
        };
    } catch (error) {
        // Hooks run inside someone's live session: degrade, never disrupt.
        return {
            ok: false,
            message: `baton hook: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
}

export async function readStdin(): Promise<string> {
    const chunks: Buffer[] = [];

    for await (const chunk of process.stdin) {
        chunks.push(chunk as Buffer);
    }

    return Buffer.concat(chunks).toString("utf8");
}
