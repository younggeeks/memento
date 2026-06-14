import type {Packet} from "./packet.js";

/**
 * The markdown twin (spec §5.3): the same packet, rendered for (a) agents
 * that can only read files and (b) humans. JSON is canonical; this is
 * generated. Also the resume prompt wrapper (spec §7.3).
 */

export function renderMarkdown(packet: Packet): string {
    const p = packet.packet;
    const lines: string[] = [];

    lines.push(`# Memento Handoff — ${packet.task.title}`);
    lines.push("");
    lines.push(`> Continuation Packet \`${p.id}\` · task \`${p.taskId}\` · seq ${p.seq}${p.parent ? ` · parent \`${p.parent}\`` : ""}`);
    lines.push(`> From **${p.from.peer}** (${p.from.agent}${p.from.model ? `, ${p.from.model}` : ""}${p.from.human ? `, operator ${p.from.human}` : ""}) · reason: **${p.reason}** · ${p.createdAt}`);

    if (packet.seal) {
        lines.push(`> Sealed: \`${packet.seal.alg}:${packet.seal.digest.slice(0, 16)}…\`${packet.redaction.applied ? ` · ${packet.redaction.count} redaction(s) applied [${packet.redaction.rules.join(", ")}]` : ""}`);
    }

    lines.push(`> ⚠ Provenance: machine-compiled from a session ledger. Verify workspace state before acting.`);
    lines.push("");

    lines.push("## Objective");
    lines.push("");
    lines.push(packet.task.objective);
    lines.push("");

    if (packet.task.constraints.length > 0) {
        lines.push("## Constraints");
        lines.push("");
        packet.task.constraints.forEach((constraint) => lines.push(`- ${constraint}`));
        lines.push("");
    }

    if (packet.plan.steps.length > 0) {
        lines.push("## Plan");
        lines.push("");

        for (const step of packet.plan.steps) {
            const box = step.status === "done" ? "x" : step.status === "in_progress" ? "~" : " ";
            lines.push(`- [${box}] ${step.n}. ${step.desc}${step.note ? ` — ${step.note}` : ""}`);
        }

        lines.push("");
    }

    if (packet.decisions.length > 0) {
        lines.push("## Decisions made (do not relitigate without cause)");
        lines.push("");
        packet.decisions.forEach((decision) => lines.push(`- **${decision.what}** — ${decision.why}`));
        lines.push("");
    }

    lines.push("## Workspace");
    lines.push("");

    const git = packet.workspace.git;

    if (git) {
        lines.push(`- branch \`${git.branch ?? "(detached)"}\` at \`${git.headSha ?? "(no commits)"}\`${git.remote ? ` · remote ${git.remote}` : ""}`);
        lines.push(`- snapshot: ${git.snapshotRef ? `\`${git.snapshotRef}\` (full tree incl. uncommitted work)` : "(none)"}`);
        lines.push(`- dirty digest \`${git.dirtyDigest}\``);

        if (git.dirty.length > 0) {
            lines.push(`- dirty files at capture:`);
            git.dirty.forEach((file) => lines.push(`  - \`${file.path}\` (${file.state})`));
        } else {
            lines.push("- working tree was clean at capture");
        }
    } else {
        lines.push("- (not a git repository at capture time)");
    }

    if (packet.workspace.lastRun) {
        lines.push(`- last command: \`${packet.workspace.lastRun.cmd}\` → ${packet.workspace.lastRun.result}`);
    }

    lines.push("");

    lines.push("## Tool state");
    lines.push("");

    if (packet.toolState.completed.length > 0) {
        packet.toolState.completed.forEach((entry) => {
            lines.push(`- ${entry.tool}${entry.target ? ` \`${entry.target}\`` : ""}: ${entry.outcome}`);
        });
    } else {
        lines.push("- (no tool activity captured)");
    }

    if (packet.toolState.inFlight.length > 0) {
        lines.push("");
        lines.push("**⚠ In-flight at capture (NOT applied):**");
        packet.toolState.inFlight.forEach((entry) => {
            lines.push(`- ${entry.tool}${entry.target ? ` \`${entry.target}\`` : ""} — ${entry.disposition}`);
        });
    }

    const denied = packet.toolState.approvals.denied;

    if (denied.length > 0) {
        lines.push("");
        lines.push("**⛔ Operator-denied actions (binding):**");
        denied.forEach((entry) => lines.push(`- ${entry.tool}${entry.target ? ` \`${entry.target}\`` : ""}${entry.note ? ` — ${entry.note}` : ""}`));
    }

    lines.push("");
    lines.push("## Next steps");
    lines.push("");
    packet.next.forEach((step, index) => lines.push(`${index + 1}. ${step}`));
    lines.push("");

    if (packet.warnings.length > 0) {
        lines.push("## Warnings");
        lines.push("");
        packet.warnings.forEach((warning) => lines.push(`- ⚠ ${warning}`));
        lines.push("");
    }

    if (packet.memory.inline.length > 0) {
        lines.push("## Relevant memory");
        lines.push("");
        packet.memory.inline.forEach((memory) => lines.push(`- ${memory}`));
        lines.push("");
    }

    if (packet.ledgerRef) {
        lines.push(`---`);
        lines.push(`Full session history: \`${packet.ledgerRef}\``);
        lines.push("");
    }

    return lines.join("\n");
}

/** One-screen packet summary (CLI `status` and MCP `memento_status`). */
export function renderStatus(packet: Packet, sealVerified: boolean): string {
    const p = packet.packet;

    return [
        `packet   ${p.id} (seq ${p.seq}${p.parent ? `, parent ${p.parent}` : ""})`,
        `task     ${p.taskId} — ${packet.task.title}`,
        `from     ${p.from.peer} (${p.from.agent}) · reason ${p.reason} · ${p.createdAt}`,
        `seal     ${packet.seal ? (sealVerified ? "verified" : "INVALID") : "missing"}`,
        `next     ${packet.next[0] ?? "(none)"}`,
    ].join("\n");
}

/** Spec §7.3 — instructions wrapped around every packet at resume time. */
export function renderResumePrompt(packet: Packet): string {
    return [
        "You are continuing a task another agent started. The handoff packet",
        "below is the authoritative state. Before doing anything else:",
        "",
        "1. Verify the workspace: run `git status` and `git diff --stat` and",
        "   compare against the Workspace section. If anything has drifted,",
        "   STOP and report the drift to the operator.",
        "2. Restate the objective and the next 1-3 steps in your own words.",
        "3. Honor every constraint and warning — operator-denied actions are",
        "   decisions, not suggestions.",
        "4. Items marked in-flight were NOT applied. Re-derive from the actual",
        "   file state; never assume an edit happened.",
        "",
        "Then continue the work from the Next steps section.",
        "",
        "---",
        "",
        renderMarkdown(packet),
    ].join("\n");
}
