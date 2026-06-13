/**
 * The Session Ledger (spec §5.2): every agent's native session format is
 * normalized into this one event vocabulary. Adapters produce ledgers;
 * the compiler consumes them. The ledger is the raw material — packets are
 * compiled FROM it, never invented beside it.
 */

export type LedgerEventType =
    | "task.started"
    | "message.user"
    | "message.assistant"
    | "tool.called"
    | "tool.completed"
    | "tool.failed"
    | "approval.requested"
    | "approval.resolved"
    | "plan.updated"
    | "decision.made"
    | "compaction"
    | "handoff.initiated"
    | "handoff.completed";

export interface LedgerToolInfo {
    name: string;
    /** Primary argument worth showing a human: file path, command, url… */
    target?: string;
    /** Correlates tool.called with its tool.completed/failed. */
    callId?: string;
    input?: unknown;
    /** For completed/failed events: truncated observable result. */
    outcome?: string;
    isError?: boolean;
}

export interface LedgerEvent {
    seq: number;
    type: LedgerEventType;
    /** ISO 8601 when the source format provides one. */
    at?: string;
    /** Human-readable payload: message text, summary text, decision text. */
    content?: string;
    tool?: LedgerToolInfo;
    meta?: Record<string, unknown>;
}

export interface Ledger {
    sessionId: string;
    /** Producing agent, e.g. "claude-code", "codex", "gemini-cli", "pi". */
    agent: string;
    sourcePath?: string;
    cwd?: string;
    gitBranch?: string;
    events: LedgerEvent[];
}

/** Truncate observable output for packet/ledger embedding. */
export function truncate(text: string, max: number): string {
    const collapsed = text.replace(/\s+/g, " ").trim();
    return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}

/** First user message = the task statement, by convention. */
export function firstUserMessage(ledger: Ledger): string | undefined {
    return ledger.events.find((event) => event.type === "message.user")?.content;
}

/** tool.called events that never got a completed/failed with the same callId. */
export function inFlightCalls(ledger: Ledger): LedgerEvent[] {
    const resolved = new Set(
        ledger.events
            .filter((e) => e.type === "tool.completed" || e.type === "tool.failed")
            .map((e) => e.tool?.callId)
            .filter((id): id is string => Boolean(id)),
    );

    return ledger.events.filter(
        (e) => e.type === "tool.called" && (!e.tool?.callId || !resolved.has(e.tool.callId)),
    );
}
