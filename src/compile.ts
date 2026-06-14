import {inFlightCalls, truncate, type Ledger} from "./ledger.js";
import {newPacketId, newTaskId, workspaceId} from "./ids.js";
import {captureGitState} from "./git.js";
import {
    PacketSchema,
    sealPacket,
    type Packet,
} from "./packet.js";
import {redactDeep} from "./redact.js";
import {HeuristicSummarizer, type Summarizer} from "./summarize.js";

/**
 * The packet compiler (spec §7.2). Deterministic fields (git state, tool
 * outcomes, in-flight calls) are EXTRACTED from the ledger and workspace;
 * narrative fields (objective, next, warnings) come from the pluggable
 * summarizer. The LLM — when one is configured — only ever writes prose
 * around verified facts, never the facts themselves.
 */

export interface CompilePacketOptions {
    ledger: Ledger;
    workspaceDir: string;
    reason: Packet["packet"]["reason"];
    peer?: string;
    human?: string;
    model?: string;
    taskId?: string;
    parent?: string | null;
    seq?: number;
    scope?: Packet["packet"]["scope"];
    summarizer?: Summarizer;
    /** Skip the refs/memento/* snapshot (e.g. read-only checkouts). */
    noSnapshot?: boolean;
    now?: () => Date;
}

const COMPLETED_MAX = 14;
const OUTCOME_MAX = 200;

export async function compilePacket(options: CompilePacketOptions): Promise<Packet> {
    let summarizer = options.summarizer;
    if (!summarizer) {
        if (process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY) {
            try {
                const {LlmSummarizer} = await import("./summarize.js");
                summarizer = new LlmSummarizer();
            } catch {
                summarizer = new HeuristicSummarizer();
            }
        } else {
            summarizer = new HeuristicSummarizer();
        }
    }
    const now = options.now ?? (() => new Date());
    const packetId = newPacketId();

    const git = await captureGitState(options.workspaceDir, {
        ...(options.noSnapshot ? {} : {snapshotPacketId: packetId}),
    });

    const finalSummarizer = summarizer || new HeuristicSummarizer();
    const summary = await finalSummarizer.summarize(options.ledger);
    const toolState = extractToolState(options.ledger);
    const lastRun = extractLastRun(options.ledger);

    // Redact everything narrative or tool-derived BEFORE assembly; git paths
    // and ids are structural and stay as-is.
    const redacted = redactDeep({
        objective: summary.objective,
        planSteps: summary.planSteps,
        decisions: summary.decisions,
        next: summary.next,
        warnings: summary.warnings,
        toolState,
        lastRun,
    });

    const r = redacted.value;
    const title = truncate(r.objective.split(/[.!?\n]/)[0] ?? r.objective, 80);

    const packet: Packet = {
        memento: "1.0",
        packet: {
            id: packetId,
            taskId: options.taskId ?? newTaskId(),
            workspaceId: workspaceId(git?.remote ?? options.workspaceDir),
            scope: options.scope ?? "workspace",
            createdAt: now().toISOString(),
            reason: options.reason,
            from: {
                peer: options.peer ?? `peer_${options.ledger.agent}`,
                agent: options.ledger.agent,
                ...(options.model ? {model: options.model} : {}),
                ...(options.human ? {human: options.human} : {}),
            },
            seq: options.seq ?? 0,
            parent: options.parent ?? null,
        },
        task: {
            title,
            objective: r.objective,
            constraints: [],
            acceptance: [],
        },
        plan: {steps: r.planSteps},
        decisions: r.decisions,
        workspace: {
            ...(git ? {git} : {}),
            ...(r.lastRun ? {lastRun: r.lastRun} : {}),
        },
        toolState: r.toolState,
        memory: {inline: []},
        next: r.next,
        warnings: r.warnings,
        ...(options.ledger.sourcePath ? {ledgerRef: options.ledger.sourcePath} : {}),
        fidelity: "structural",
        redaction: {
            applied: redacted.count > 0,
            rules: redacted.rulesHit,
            count: redacted.count,
        },
        ...(options.ledger.sourcePath ? {ledgerRef: options.ledger.sourcePath} : {}),
    };

    // Validate against the schema before sealing — a packet that does not
    // parse is a bug here, not a surprise for the receiving agent.
    return sealPacket(PacketSchema.parse(packet));
}

function extractToolState(ledger: Ledger): Packet["toolState"] {
    const completed: Packet["toolState"]["completed"] = [];
    const seen = new Set<string>();

    // Walk backwards: the most recent outcome per tool+target wins, and the
    // packet keeps only the freshest COMPLETED_MAX.
    for (let i = ledger.events.length - 1; i >= 0; i -= 1) {
        const event = ledger.events[i];

        if (!event || (event.type !== "tool.completed" && event.type !== "tool.failed") || !event.tool) {
            continue;
        }

        const key = `${event.tool.name} ${event.tool.target ?? ""}`;

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        completed.unshift({
            tool: event.tool.name,
            ...(event.tool.target ? {target: event.tool.target} : {}),
            outcome: `${event.type === "tool.failed" ? "FAILED: " : ""}${truncate(event.tool.outcome ?? "(no output)", OUTCOME_MAX)}`,
        });

        if (completed.length >= COMPLETED_MAX) {
            break;
        }
    }

    const inFlight: Packet["toolState"]["inFlight"] = inFlightCalls(ledger).map((event) => ({
        tool: event.tool?.name ?? "unknown",
        ...(event.tool?.target ? {target: event.tool.target} : {}),
        disposition: "NOT applied — re-derive from the actual working tree, do not assume this ran.",
    }));

    return {
        completed,
        inFlight,
        approvals: extractApprovals(ledger),
    };
}

function extractApprovals(ledger: Ledger): Packet["toolState"]["approvals"] {
    const grantedSessionSet = new Set<string>();
    const pendingRequests = new Map<string, { tool: string; target?: string }>();
    const denied: Packet["toolState"]["approvals"]["denied"] = [];

    // Map to find request details for a resolved event
    const requestedById = new Map<string, { tool: string; target?: string; reason?: string }>();

    for (const event of ledger.events) {
        if (event.type === "approval.requested" && event.tool) {
            const approvalId = (event.meta?.approvalId as string) ?? String(event.seq);
            const detail = {
                tool: event.tool.name,
                target: event.tool.target,
                reason: event.content,
            };
            requestedById.set(approvalId, detail);
            pendingRequests.set(approvalId, detail);
        } else if (event.type === "approval.resolved" && event.tool) {
            const approvalId = (event.meta?.approvalId as string) ?? String(event.seq);
            const status = event.meta?.status as string;
            const scope = event.meta?.scope as string;

            // Remove from pending as it is resolved
            pendingRequests.delete(approvalId);

            const req = requestedById.get(approvalId);
            const tool = event.tool.name || req?.tool || "unknown";
            const target = event.tool.target || req?.target;

            if (status === "approved" && scope === "session") {
                const key = target ? `${tool}:${target}` : tool;
                grantedSessionSet.add(key);
            } else if (status === "denied") {
                denied.push({
                    tool,
                    ...(target ? {target} : {}),
                    ...(event.content ? {note: event.content} : req?.reason ? {note: req.reason} : {}),
                });
            }
        }
    }

    const pending = Array.from(pendingRequests.values()).map((req) => {
        return req.target ? `${req.tool}:${req.target}` : req.tool;
    });

    return {
        granted_session: Array.from(grantedSessionSet),
        pending,
        denied,
    };
}

function extractLastRun(ledger: Ledger): Packet["workspace"]["lastRun"] | undefined {
    for (let i = ledger.events.length - 1; i >= 0; i -= 1) {
        const event = ledger.events[i];

        if (
            event
            && (event.type === "tool.completed" || event.type === "tool.failed")
            && event.tool?.name.toLowerCase() === "bash"
            && event.tool.target
        ) {
            return {
                cmd: event.tool.target,
                result: truncate(event.tool.outcome ?? "(no output)", OUTCOME_MAX),
                ...(event.at ? {at: event.at} : {}),
            };
        }
    }

    return undefined;
}
