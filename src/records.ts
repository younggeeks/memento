import {z} from "zod";
import {GitState, InFlightTool, PlanStep, type Packet} from "./packet.js";

/**
 * Typed memory records (docs/MEMORY_ARCHITECTURE.md). The Packet is the capture
 * format; these are the retrieval units. Six types span the cognitive memory
 * taxonomy — fact/preference (semantic), guideline (policy/procedural), memory
 * (episodic), message (trace), and `state` (working memory: the materializable,
 * verifiable execution state that is memento's differentiator).
 *
 * Scope discipline follows Oracle's "scope is a hard predicate at every
 * retrieval site" — but with a deliberate divergence: the predicate is
 * tenant/user/repo/branch, NOT agent. Agent is provenance, never a filter, so
 * agent A's work resurfaces for agent B. That cross-agent recall is the point.
 */

export const MemoryScope = z.object({
    tenant: z.string().min(1),
    user: z.string().min(1),
    repo: z.string().min(1),
    /** null = detached HEAD; the key must still be present (see requireScope). */
    branch: z.string().nullable(),
});
export type MemoryScope = z.infer<typeof MemoryScope>;

export const RECORD_TYPES = ["fact", "preference", "guideline", "memory", "message", "state"] as const;
export type RecordType = (typeof RECORD_TYPES)[number];

const base = {
    id: z.string(),
    scope: MemoryScope,
    /** Who produced this record. Provenance only — never part of the scope predicate. */
    agent: z.string(),
    at: z.string().optional(),
} as const;

export const FactRecord = z.object({...base, type: z.literal("fact"), text: z.string(), ref: z.string().optional()});
export const PreferenceRecord = z.object({...base, type: z.literal("preference"), text: z.string()});
export const GuidelineRecord = z.object({...base, type: z.literal("guideline"), text: z.string()});
export const EpisodeRecord = z.object({...base, type: z.literal("memory"), text: z.string()});
export const MessageRecord = z.object({...base, type: z.literal("message"), tool: z.string(), target: z.string().optional(), outcome: z.string()});
export const StateRecord = z.object({
    ...base,
    type: z.literal("state"),
    task: z.string(),
    plan: z.array(PlanStep),
    inflight: z.array(InFlightTool),
    git: GitState.nullable(),
});

export const MemoryRecordSchema = z.discriminatedUnion("type", [
    FactRecord, PreferenceRecord, GuidelineRecord, EpisodeRecord, MessageRecord, StateRecord,
]);
export type MemoryRecord = z.infer<typeof MemoryRecordSchema>;

const REQUIRED_SCOPE = ["tenant", "user", "repo"] as const;

/**
 * Hard scope predicate. tenant/user/repo must be non-empty strings; `branch`
 * may be null but its key MUST be present. A missing scope is thrown as a query
 * error — never silently widened, which is how cross-tenant leaks happen.
 */
export function requireScope(scope: Partial<MemoryScope> | undefined, site: string): MemoryScope {
    const missing: string[] = [];

    for (const key of REQUIRED_SCOPE) {
        const value = scope?.[key];
        if (typeof value !== "string" || value.length === 0) missing.push(key);
    }

    if (!scope || !("branch" in scope)) missing.push("branch");

    if (missing.length > 0) {
        throw new Error(
            `memory: incomplete scope at ${site} — missing ${missing.join(", ")}. ` +
            "A missing scope filter is a query error, not a silent leak.",
        );
    }

    return scope as MemoryScope;
}

/** Derive the scope (tenant/user/repo/branch) a packet's records belong to. */
export function scopeFromPacket(packet: Packet, overrides: Partial<MemoryScope> = {}): MemoryScope {
    return requireScope({
        tenant: overrides.tenant ?? "local",
        user: overrides.user ?? packet.packet.from.human ?? "local",
        repo: overrides.repo ?? packet.packet.workspaceId,
        branch: "branch" in overrides ? overrides.branch ?? null : packet.workspace.git?.branch ?? null,
    }, "scopeFromPacket");
}

/**
 * Project a captured Packet into typed memory records. `state` is always
 * emitted (working memory); the rest depend on what the session carried. `fact`
 * is reserved for AGENTS.md/project-config ingestion and is not produced here.
 */
export function recordsFromPacket(packet: Packet, overrides: Partial<MemoryScope> = {}): MemoryRecord[] {
    const scope = scopeFromPacket(packet, overrides);
    const agent = packet.packet.from.agent;
    const at = packet.packet.createdAt;
    const id = (type: RecordType, key: string | number): string => `${packet.packet.id}:${type}:${key}`;
    const records: MemoryRecord[] = [];

    // working memory — the differentiator, always present.
    records.push({
        type: "state",
        id: id("state", 0),
        scope, agent, at,
        task: packet.task.objective || packet.task.title,
        plan: packet.plan.steps,
        inflight: packet.toolState.inFlight,
        git: packet.workspace.git ?? null,
    });

    // procedural/policy — constraints and operator-denied tools.
    packet.task.constraints.forEach((text, i) => records.push({type: "guideline", id: id("guideline", i), scope, agent, at, text}));
    packet.toolState.approvals.denied.forEach((d, i) => records.push({
        type: "guideline", id: id("guideline", `denied-${i}`), scope, agent, at,
        text: `do not use ${d.tool}${d.target ? ` on ${d.target}` : ""}${d.note ? ` (${d.note})` : ""}`,
    }));

    // episodic — decisions, with their rationale.
    packet.decisions.forEach((d, i) => records.push({
        type: "memory", id: id("memory", i), scope, agent, at,
        text: `${d.what} — ${d.why}`,
    }));

    // trace — completed tool outcomes.
    packet.toolState.completed.forEach((t, i) => records.push({
        type: "message", id: id("message", i), scope, agent, at,
        tool: t.tool, ...(t.target ? {target: t.target} : {}), outcome: t.outcome,
    }));

    // semantic preference — workspace commands ("how this repo does X").
    Object.entries(packet.workspace.commands ?? {}).forEach(([name, cmd], i) => records.push({
        type: "preference", id: id("preference", i), scope, agent, at, text: `${name}: ${cmd}`,
    }));

    return records;
}

export interface SelectOptions {
    /** Restrict to these record types. */
    types?: RecordType[];
    /** Optional provenance filter — keep records produced by this agent only. */
    agent?: string;
}

/** The searchable text of a record, regardless of type. */
export function recordText(record: MemoryRecord): string {
    switch (record.type) {
        case "state":
            return [record.task, ...record.plan.map((p) => p.desc), ...record.inflight.map((i) => `${i.tool} ${i.target ?? ""}`)].join(" ");
        case "message":
            return `${record.tool} ${record.target ?? ""} ${record.outcome}`;
        default:
            return record.text;
    }
}

// Working memory is the most useful default; facts the least urgent mid-task.
const TYPE_PRIORITY: Record<RecordType, number> = {
    state: 6, memory: 5, guideline: 4, message: 3, preference: 2, fact: 1,
};

function tokenize(text: string): string[] {
    return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

export interface RecalledRecord {
    record: MemoryRecord;
    score: number;
}

export interface RecallOptions extends SelectOptions {
    limit?: number;
}

/**
 * Scope-bound, query-ranked recall over records — the retrieval primitive
 * behind a Hermes-style prefetch. Offline and deterministic: ranking is lexical
 * token overlap (no embeddings, no network), tie-broken by type priority. An
 * empty query returns the most useful records by type (working memory first),
 * which is what a prefetch with no signal should surface.
 */
export function recallRecords(
    records: MemoryRecord[],
    query: string,
    scope: Partial<MemoryScope> | undefined,
    opts: RecallOptions = {},
): RecalledRecord[] {
    const scoped = selectRecords(records, scope, {...(opts.types ? {types: opts.types} : {}), ...(opts.agent ? {agent: opts.agent} : {})});
    const limit = opts.limit ?? 6;
    const queryTokens = new Set(tokenize(query));

    if (queryTokens.size === 0) {
        return [...scoped]
            .sort((a, b) => TYPE_PRIORITY[b.type] - TYPE_PRIORITY[a.type])
            .slice(0, limit)
            .map((record) => ({record, score: 0}));
    }

    return scoped
        .map((record) => {
            const textTokens = new Set(tokenize(recordText(record)));
            let overlap = 0;
            for (const t of queryTokens) if (textTokens.has(t)) overlap++;
            return {record, score: overlap};
        })
        .filter((s) => s.score > 0)
        .sort((a, b) => b.score - a.score || TYPE_PRIORITY[b.record.type] - TYPE_PRIORITY[a.record.type])
        .slice(0, limit);
}

/**
 * Retrieve records under a scope. The scope is a HARD predicate (tenant + user +
 * repo + exact branch); `agent` is an optional provenance filter, never required
 * — that is what lets one agent recall another's work. This is the non-semantic
 * core that recall() (Phase 3) will layer ranking on top of.
 */
export function selectRecords(records: MemoryRecord[], scope: Partial<MemoryScope> | undefined, opts: SelectOptions = {}): MemoryRecord[] {
    const s = requireScope(scope, "selectRecords");

    return records.filter((r) =>
        r.scope.tenant === s.tenant &&
        r.scope.user === s.user &&
        r.scope.repo === s.repo &&
        r.scope.branch === s.branch &&
        (!opts.types || opts.types.includes(r.type)) &&
        (!opts.agent || r.agent === opts.agent),
    );
}
