import {createHash} from "node:crypto";
import {z} from "zod";

/**
 * Continuation Packet v1 (spec §5.3) — the portable execution-state snapshot.
 * This zod schema is the single source of truth: runtime validation AND the
 * published JSON Schema artifact (schemas/packet.v1.schema.json) derive from it.
 */

export const PlanStep = z.object({
    n: z.number().int().positive(),
    desc: z.string(),
    status: z.enum(["done", "in_progress", "pending"]),
    note: z.string().optional(),
});

export const Decision = z.object({
    what: z.string(),
    why: z.string(),
    ref: z.string().optional(),
});

export const DirtyFile = z.object({
    path: z.string(),
    state: z.string(),
});

export const GitState = z.object({
    remote: z.string().nullable(),
    branch: z.string().nullable(),
    headSha: z.string().nullable(),
    /** Shadow ref holding a snapshot of the FULL tree incl. uncommitted work. */
    snapshotRef: z.string().nullable(),
    /** sha256 of porcelain status + diff at capture time; drift detector input. */
    dirtyDigest: z.string(),
    dirty: z.array(DirtyFile),
});

export const ToolOutcome = z.object({
    tool: z.string(),
    target: z.string().optional(),
    outcome: z.string(),
});

export const InFlightTool = z.object({
    tool: z.string(),
    target: z.string().optional(),
    intent: z.string().optional(),
    /** Always present: tells the receiver an in-flight call was NOT applied. */
    disposition: z.string(),
});

export const Approvals = z.object({
    granted_session: z.array(z.string()),
    pending: z.array(z.string()),
    denied: z.array(z.object({
        tool: z.string(),
        target: z.string().optional(),
        note: z.string().optional(),
    })),
});

export const LastRun = z.object({
    cmd: z.string(),
    result: z.string(),
    at: z.string().optional(),
});

export const PacketSchema = z.object({
    memento: z.literal("1.0"),
    packet: z.object({
        id: z.string(),
        taskId: z.string(),
        workspaceId: z.string(),
        scope: z.enum(["personal", "workspace", "team", "org"]),
        createdAt: z.string(),
        reason: z.enum([
            "context_exhaustion",
            "operator_switch",
            "session_end",
            "scheduled",
            "team_handoff",
        ]),
        from: z.object({
            peer: z.string(),
            agent: z.string(),
            model: z.string().optional(),
            human: z.string().optional(),
        }),
        seq: z.number().int().nonnegative(),
        parent: z.string().nullable(),
    }),
    task: z.object({
        title: z.string(),
        objective: z.string(),
        constraints: z.array(z.string()),
        acceptance: z.array(z.string()),
    }),
    plan: z.object({steps: z.array(PlanStep)}),
    decisions: z.array(Decision),
    workspace: z.object({
        git: GitState.optional(),
        commands: z.record(z.string(), z.string()).optional(),
        lastRun: LastRun.optional(),
    }),
    toolState: z.object({
        completed: z.array(ToolOutcome),
        inFlight: z.array(InFlightTool),
        approvals: Approvals,
    }),
    memory: z.object({
        inline: z.array(z.string()),
        query: z.string().optional(),
    }),
    next: z.array(z.string()),
    warnings: z.array(z.string()),
    ledgerRef: z.string().optional(),
    fidelity: z.enum(["narrative", "structural", "native"]),
    redaction: z.object({
        applied: z.boolean(),
        rules: z.array(z.string()),
        count: z.number().int().nonnegative(),
    }),
    seal: z.object({
        alg: z.literal("sha256"),
        digest: z.string(),
        sig: z.string().nullable(),
    }).optional(),
});

export type Packet = z.infer<typeof PacketSchema>;
export type PacketGitState = z.infer<typeof GitState>;

/** Stable stringify: objects serialized with sorted keys, recursively. */
export function canonicalStringify(value: unknown): string {
    return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(sortValue);
    }

    if (value !== null && typeof value === "object") {
        const sorted: Record<string, unknown> = {};

        for (const key of Object.keys(value as Record<string, unknown>).sort()) {
            sorted[key] = sortValue((value as Record<string, unknown>)[key]);
        }

        return sorted;
    }

    return value;
}

/** Seal = sha256 over the canonical JSON of everything except the seal itself. */
export function sealPacket(packet: Packet): Packet {
    const {seal: _ignored, ...rest} = packet;
    const digest = createHash("sha256").update(canonicalStringify(rest)).digest("hex");

    return {...packet, seal: {alg: "sha256", digest, sig: null}};
}

export function verifySeal(packet: Packet): boolean {
    if (!packet.seal) {
        return false;
    }

    const {seal, ...rest} = packet;
    const digest = createHash("sha256").update(canonicalStringify(rest)).digest("hex");

    return digest === seal.digest;
}

export function packetJsonSchema(): unknown {
    return z.toJSONSchema(PacketSchema);
}
