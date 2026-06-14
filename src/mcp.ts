import {resolve} from "node:path";
import {Server} from "@modelcontextprotocol/sdk/server/index.js";
import {StdioServerTransport} from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {loadPacket} from "./artifacts.js";
import {verifyWorkspace} from "./git.js";
import {AGENTS, performHandoff, REASONS} from "./handoff.js";
import {INJECT_TARGETS, injectPacket, isInjectTarget} from "./inject/dispatch.js";
import {verifySeal, type Packet} from "./packet.js";
import {renderResumePrompt, renderStatus} from "./render.js";

/**
 * Baton as an MCP server (spec §6.3, stdio transport): the same tool
 * vocabulary every agent CLI can call natively, removing the paste step from
 * cross-agent handoff. Built on the SDK's low-level Server API with plain
 * JSON Schema inputs — deliberately avoiding the high-level zod bridge so
 * Baton's zod v4 never has to interoperate with the SDK's bundled zod.
 *
 * Register (examples):
 *   claude mcp add baton -- baton mcp
 *   codex config: [mcp_servers.baton] command = "baton" args = ["mcp"]
 */

const WORKSPACE_PROP = {
    workspace: {
        type: "string",
        description: "Workspace directory. Defaults to the server process cwd.",
    },
} as const;

const TOOLS = [
    {
        name: "baton_handoff",
        description:
            "Compile a sealed Continuation Packet from the workspace's latest agent session " +
            "(or an explicit transcript) and write .baton/handoff.json + HANDOFF.md. " +
            "Pass `to` to also inject it as a native session for that agent in one step. " +
            "Successive calls chain automatically (same task, parent pointer, seq+1).",
        inputSchema: {
            type: "object",
            properties: {
                ...WORKSPACE_PROP,
                agent: {type: "string", enum: [...AGENTS], description: "Which agent's session to capture (default claude-code)."},
                to: {type: "string", enum: [...INJECT_TARGETS], description: "Optional: also inject the packet as a native session for this agent."},
                transcript: {type: "string", description: "Explicit session file; defaults to newest for the workspace."},
                reason: {type: "string", enum: [...REASONS], description: "Why the handoff is happening (default operator_switch)."},
            },
        },
    },
    {
        name: "baton_resume",
        description:
            "Return the resume prompt for the workspace's current packet: continuation " +
            "instructions plus the full handoff. Refuses packets whose seal fails verification. " +
            "Call this FIRST when continuing another agent's task.",
        inputSchema: {type: "object", properties: {...WORKSPACE_PROP}},
    },
    {
        name: "baton_verify",
        description:
            "Continuity check: compare the live workspace git state against the packet. " +
            "Returns a drift report; isError is set when drift is detected. " +
            "Run before editing anything after a resume.",
        inputSchema: {type: "object", properties: {...WORKSPACE_PROP}},
    },
    {
        name: "baton_status",
        description: "Summarize the workspace's current packet: ids, chain position, seal, next step.",
        inputSchema: {type: "object", properties: {...WORKSPACE_PROP}},
    },
];

interface ToolReply {
    text: string;
    isError?: boolean;
}

function requirePacket(workspace: string): Packet {
    const packet = loadPacket(workspace);

    if (!packet) {
        throw new Error(`No packet found in ${workspace}/.baton — run baton_handoff first.`);
    }

    return packet;
}

async function dispatch(name: string, args: Record<string, unknown>): Promise<ToolReply> {
    const workspace = resolve(typeof args.workspace === "string" ? args.workspace : process.cwd());

    switch (name) {
        case "baton_handoff": {
            const reason = typeof args.reason === "string" ? args.reason : undefined;

            if (reason && !(REASONS as readonly string[]).includes(reason)) {
                throw new Error(`Unknown reason "${reason}". One of: ${REASONS.join(", ")}`);
            }

            const to = typeof args.to === "string" ? args.to : undefined;
            if (to && !isInjectTarget(to)) {
                throw new Error(`Unknown target "${to}". One of: ${INJECT_TARGETS.join(", ")}`);
            }

            const result = await performHandoff({
                workspaceDir: workspace,
                ...(typeof args.agent === "string" ? {agent: args.agent} : {}),
                ...(typeof args.transcript === "string" ? {transcript: args.transcript} : {}),
                ...(reason ? {reason: reason as Packet["packet"]["reason"]} : {}),
            });

            const out = [
                `Sealed packet ${result.packet.packet.id} (task ${result.packet.packet.taskId}, seq ${result.packet.packet.seq})`,
                `ledger: ${result.transcriptPath} (${result.eventCount} events)`,
                `snapshot: ${result.packet.workspace.git?.snapshotRef ?? "(none)"}`,
                `redaction: ${result.packet.redaction.count} hit(s)`,
                `wrote: ${result.artifacts.jsonPath}`,
            ];

            if (to && isInjectTarget(to)) {
                out.push("", ...(await injectPacket(to, result.packet, workspace)));
            }

            return {text: out.join("\n")};
        }

        case "baton_resume": {
            const packet = requirePacket(workspace);

            if (!verifySeal(packet)) {
                throw new Error("Packet seal does not verify — it was modified after sealing. Refusing.");
            }

            return {text: renderResumePrompt(packet)};
        }

        case "baton_verify": {
            const packet = requirePacket(workspace);

            if (!packet.workspace.git) {
                return {text: "Packet carries no git state; nothing to verify."};
            }

            const report = await verifyWorkspace(workspace, packet.workspace.git);

            if (report.clean) {
                return {text: `Workspace matches packet ${packet.packet.id} — safe to continue.`};
            }

            return {
                text: [`Drift detected against packet ${packet.packet.id}:`, ...report.drift].join("\n"),
                isError: true,
            };
        }

        case "baton_status": {
            const packet = requirePacket(workspace);
            return {text: renderStatus(packet, verifySeal(packet))};
        }

        default:
            throw new Error(`Unknown tool "${name}".`);
    }
}

export function buildMcpServer(): Server {
    const server = new Server(
        {name: "baton", version: "0.1.0"},
        {capabilities: {tools: {}}},
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({tools: TOOLS}));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        try {
            const reply = await dispatch(
                request.params.name,
                (request.params.arguments ?? {}) as Record<string, unknown>,
            );

            return {
                content: [{type: "text", text: reply.text}],
                ...(reply.isError ? {isError: true} : {}),
            };
        } catch (error) {
            return {
                content: [{type: "text", text: error instanceof Error ? error.message : String(error)}],
                isError: true,
            };
        }
    });

    return server;
}

export async function runMcpServer(): Promise<void> {
    await buildMcpServer().connect(new StdioServerTransport());
    // stdio transport keeps the process alive until the client disconnects.
}
