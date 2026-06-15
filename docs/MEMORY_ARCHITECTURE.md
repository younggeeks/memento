# memento — Memory Architecture

> Execution memory for coding agents. Oracle-shaped interface; a working-memory
> layer you can **run** and **verify**, not just read.

![memento memory architecture: capture into a Ledger, store six typed records (the state record highlighted), retrieve via recall/restore/verify, consumed by any agent](memory-architecture.svg)

## 1. Thesis

The agent-memory category (mem0, Honcho, Hindsight, Holographic, Oracle's Agent
Memory SDK) has converged on one thing: **semantic/episodic memory of facts about
users and conversations.** The unit is a *message*; the value is fact recall
across sessions.

That leaves a gap. Oracle's own taxonomy names four memory types — **semantic**
(facts), **episodic** (timestamped events), **procedural** (workflows), and
**working** (active task state). Everyone is excellent at *semantic*. Almost no
one implements *working* memory as anything more than the live context window.

memento owns working memory for **coding work**: the live task, the plan, the
in-flight tool calls, and — uniquely — the **git working tree, uncommitted files
and all**. We adopt Oracle's record model and scoping discipline so we are
spec-familiar, then win on the one record type the incumbents can't express:
memory you can **restore** and **verify**, not merely retrieve.

> RAG helps an agent *answer*; memory helps it *learn and adapt*. We ship both —
> with the "resume the actual work" half that no one else implements.

## 2. Record model

Six typed records. The first five mirror Oracle's Agent Memory SDK
(policy→`guideline`, preferences→`preference`, facts→`fact`, episodic→`memory`,
traces→`message`); the sixth is memento's.

| Record | Cognitive type | Meaning (coding context) | Backed by (today) |
|---|---|---|---|
| `fact` | semantic | Durable codebase facts: architecture, where things live | decisions in the Packet; AGENTS.md ingestion |
| `preference` | semantic | Team/user conventions: pnpm, conventional commits | derived from session + repo config |
| `guideline` | procedural / policy | Constraints & rules: "never touch prod config" | operator-blocked tools (already in the Packet) |
| `memory` | episodic | Past sessions/handoffs, timestamped; decisions, what was tried/failed | Ledger events + handoff chain (`parent`, `seq`) |
| `message` | trace | Raw tool calls and outputs | `tool.called` / `tool.completed` / `tool.failed` events |
| **`state`** ⭐ | **working** | The live task + plan + in-flight tools + **git working-tree snapshot** | the sealed Packet + `refs/memento/<id>` |

The first five make us familiar to anyone coming from Oracle/mem0. `state` is the
differentiator and the rest of this doc is mostly about it.

## 3. Scope model

Adopt Oracle's discipline verbatim: every record carries required scope columns,
and **scope is a hard predicate at every retrieval site** — a missing filter is a
*query error*, never a silent cross-tenant leak. We extend the scope with the two
code dimensions the Ledger already captures:

```
scope = { tenant, user, agent, repo, branch }
                                   └─ Ledger.cwd ──┴─ Ledger.gitBranch
```

Retrieval helpers refuse to run without a fully-bound scope. This is both a
safety property and a correctness one: work-state for `repo=A,branch=feature/x`
must never resurface against `branch=main`.

## 4. The `state` record — the advantage

`state` is not retrievable text. It is a record with two operations no other
memory system has:

- **`restore(scope)`** — materialize the stored working tree (uncommitted +
  untracked files) into a checkout. Implemented today by `restoreWorkspace()` in
  `src/git.ts` via a temporary index + `checkout-index` (real index/HEAD
  untouched; non-destructive — refuses to clobber diverging local edits without
  `--force`).
- **`verify(scope)`** — drift between the stored state and the live workspace
  (`verifyWorkspace()` in `src/git.ts`): HEAD moved, branch changed, dirty-digest
  mismatch, files appeared/vanished.

`state` schema (already the Packet, restated as a memory record):

```jsonc
{
  "type": "state",
  "scope": { "tenant": "...", "user": "...", "agent": "claude-code",
             "repo": "/work/api", "branch": "feature/x" },
  "at": "2026-06-15T…Z",
  "task": "…", "plan": [{ "step": "…", "status": "done|active|todo" }],
  "inflight": [{ "tool": "edit_file", "target": "src/server.ts", "applied": false }],
  "git": {
    "headSha": "…", "branch": "feature/x",
    "snapshotRef": "refs/memento/<id>",     // full tree incl. uncommitted+untracked
    "dirtyDigest": "sha256:…", "dirty": [{ "path": "…", "status": "modified" }]
  },
  "seal": "sha256:…"   // tamper-evident; restore/verify refuse an altered record
}
```

Properties carried over from the Packet: **sealed** (tamper-evident — a modified
record is refused), **redacted** (secrets stripped before write), and **chained**
(`parent` + `seq`, so a long relay across agents/sessions stays reconstructable).

## 5. SDK surface

Oracle's add/retrieve, plus memento's superpowers:

```ts
memory.write(record, scope)            // typed: fact|preference|guideline|memory|message|state
memory.recall(query, scope, types?)    // RAG side: semantic retrieval over fact|memory|message
memory.restore(scope)                  // ← unique: rebuild the working tree
memory.verify(scope)                   // ← unique: drift check vs live workspace
```

- `recall` is the RAG/semantic half (retrieval over facts, episodes, traces).
- `state` + `restore` is the learn/adapt/resume half.
- Exposed three ways, all already present in skeleton: **CLI** (`memento
  compile|restore|verify|…`), **MCP** (`memento_handoff|restore|resume|verify|status`),
  and a **TS SDK** (the productized wrapper, to build).

## 6. Architecture layers

Oracle's stateful layers (capture → store → retrieve), with memento's
code-native capture:

- **Capture** — 6 read adapters (claude-code, codex, gemini-cli, antigravity, pi,
  opencode) + PreCompact/SessionEnd hooks normalize each agent's session into the
  **Ledger** vocabulary. Incumbents capture chat; we capture *work*.
- **Store** — typed, scoped, sealed, redacted records. `state` is backed by a
  git snapshot in `refs/memento/*`. Local files today; Postgres + vector index +
  object store later (mirrors Oracle's scoped DB; vector index powers `recall`).
- **Retrieve** — scope-bound and type-aware: **semantic recall** for
  fact/memory/message, **exact materialization** (`restore`) for `state`,
  **drift check** (`verify`) against the live tree.

## 7. Non-goals (integrate, don't rebuild)

- We do **not** out-build mem0/Honcho on semantic fact recall. If the `recall`
  layer needs heavy semantic memory, wrap an existing store/embedding provider.
  All engineering leverage goes to `state` + `restore`/`verify` + cross-agent
  capture — the defensible 20%.
- We do **not** become a general "agent memory" layer. The lane is **coding
  agents / dev work-state**, and we are unbeatable there before we are broad.

## 8. Credibility wedge: a resumption-fidelity benchmark

This category lives on benchmarks (LongMem, BEAM, LoCoMo) — all recall benchmarks.
None measure *work resumption*. **`memento bench-resume`** (src/bench-resume.ts)
is that eval: a receiving agent continues half-finished tasks across three arms —
**memento** (full state + working-tree restore), **notes** (plain handoff prose),
**cold** (nothing) — scored mechanically on next-step-done, constraint-honored,
no-redo, and uncommitted-work-carried-over. The memento-vs-notes delta is the
product thesis. (Even a no-op agent scores higher under memento, purely because
`restore` materializes the in-progress files the other arms never see.) A
differentiated eval no incumbent runs, and a portfolio artifact in its own right.

## 9. Phasing

1. **Spec + diagram** (this doc) — positioning and design of record.
2. **Typed records + scope guard** — generalize the Packet into the six record
   types; enforce scope as a hard predicate.
3. **`recall`** — semantic retrieval over fact/memory/message (local first).
4. **SDK** — TS wrapper over CLI/MCP; the productized surface.
5. **Resumption-fidelity benchmark** — ✅ shipped: `memento bench-resume`.
6. **Cloud** — Postgres + vector + object store; scoped multi-tenant API.

---

Lineage: Oracle, *From RAG to Memory Systems* (record model + scoping discipline);
memento contributes the materializable, verifiable `state` record.
