import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {performHandoff} from "./handoff.js";
import type {Packet} from "./packet.js";

/**
 * Claude Code lifecycle capture (spec §7.1/§7.2). Two pieces:
 *
 *  - installClaudeHooks: writes PreCompact + SessionEnd hooks into the
 *    workspace's .claude/settings.json, each invoking `memento hook`.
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
    command = "memento hook",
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
            entry.hooks?.some((hook) => hook.command?.includes("memento")));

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

export interface CodexInstallResult {
    configPath: string;
    installed: boolean;
}

/**
 * Register Memento as an MCP server in ~/.codex/config.toml so Codex can call
 * memento_resume/memento_handoff natively. TOML is appended textually (no parser
 * dependency): idempotent via a literal [mcp_servers.memento] check — the rest
 * of the user's config is never rewritten.
 */
export function installCodexMcp(home: string = homedir()): CodexInstallResult {
    const dir = join(home, ".codex");
    const configPath = join(dir, "config.toml");
    mkdirSync(dir, {recursive: true});

    const existing = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";

    if (existing.includes("[mcp_servers.memento]")) {
        return {configPath, installed: false};
    }

    const block = [
        "",
        "# Added by `memento install-hooks codex` — cross-agent session continuity.",
        "[mcp_servers.memento]",
        "command = \"memento\"",
        "args = [\"mcp\"]",
        "",
    ].join("\n");

    appendFileSync(configPath, existing.length > 0 && !existing.endsWith("\n") ? `\n${block}` : block);

    return {configPath, installed: true};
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
        const reason = REASON_BY_EVENT[payload.hook_event_name ?? ""] ?? "operator_switch";

        const result = await performHandoff({
            workspaceDir,
            agent: "claude-code",
            reason,
            ...(payload.transcript_path && existsSync(payload.transcript_path)
                ? {transcript: payload.transcript_path}
                : {}),
        });

        return {
            ok: true,
            message: `memento hook: sealed ${result.packet.packet.id} (${reason}) → ${result.artifacts.markdownPath}`,
            packet: result.packet,
        };
    } catch (error) {
        // Hooks run inside someone's live session: degrade, never disrupt.
        return {
            ok: false,
            message: `memento hook: ${error instanceof Error ? error.message : String(error)}`,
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
