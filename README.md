# baton

**Cross-agent session continuity.** When one coding agent hits its context limit — or you want to switch agents mid-task — Baton compiles the live session into a portable **Continuation Packet** so the next agent picks up exactly where the last one stopped.

Every memory product on the market shares *facts*. Baton shares *work in progress*: task, plan position, decisions, tool outcomes, in-flight calls, and the exact git state of the workspace — including uncommitted files.

```
Claude Code → context limit → baton compile → baton inject codex
→ open Codex → session appears in Recent → continue without losing a step
```

Design rationale and competitive landscape: [docs/BATON_SPEC.md](docs/BATON_SPEC.md) · Cloudflare team-plane architecture: [docs/BATON_CLOUDFLARE.md](docs/BATON_CLOUDFLARE.md)

## Install

```bash
npx @samjunior/baton --version
npx @samjunior/baton compile --reason context_exhaustion
```

Or install it globally:

```bash
npm install -g @samjunior/baton
baton --version
```

Or from source:

```bash
git clone https://github.com/younggeeks/baton && cd baton
pnpm install
pnpm build
npm link       # puts `baton` on your PATH
```

## 60-second demo

```bash
# 1. You're mid-task in Claude Code and see the context warning.
#    Capture everything — git state, tool history, in-flight calls:
baton compile --reason context_exhaustion
#   Sealed packet cp_01KT… (task task_01KT…, seq 0)
#     ledger:    ~/.claude/projects/…/session.jsonl (2 607 events)
#     snapshot:  refs/baton/cp_01KT… (full tree incl. uncommitted work)
#     redaction: 0 hit(s)
#     wrote:     .baton/handoff.json
#                .baton/HANDOFF.md

# 2. Inject it into Codex's recent sessions list — no paste step:
baton inject codex
#   Injected session for codex:
#   ~/.codex/sessions/2026/06/12/rollout-2026-06-12T17-37-18-<uuid>.jsonl
#   Open Codex — the session "Baton: continue …" will appear in Recent.

# Or inject into Claude Code (for workspace switches):
baton inject claude-code

# Or paste the resume prompt into any agent manually:
baton resume | pbcopy   # → paste into Gemini, Pi, or any other agent

# 3. Before the new agent touches anything:
baton verify            # drift report vs. the sealed git state

# 4. Chain compiles link automatically — seq 0 → seq 1 → …:
baton status            # shows packet id, task, reason, seal status
```

## Automatic capture (no manual step)

```bash
# Install hooks so Claude Code compiles a packet the moment context pressure hits:
baton install-hooks claude-code      # adds PreCompact + SessionEnd hooks

# Register Baton as an MCP server so agents call it natively:
claude mcp add baton -- baton mcp
baton install-hooks codex            # registers [mcp_servers.baton] in Codex
```

## Supported agents

| Agent | Read | Inject |
|-------|------|--------|
| Claude Code | transcript JSONL — validated against real sessions | `baton inject claude-code` |
| Codex CLI | rollout JSONL — validated against real rollouts | `baton inject codex` |
| Google Antigravity | SQLite + protobuf walker — validated against real sessions | manual paste |
| Gemini CLI | chat checkpoints | manual paste |

All adapters are lenient by design: unknown event types are skipped, never fatal.

## What the packet contains

- **Task**: objective, constraints, acceptance criteria
- **Plan**: numbered steps with `done` / `in_progress` / `pending` status
- **Decisions**: what was decided and why (so the new agent doesn't relitigate)
- **Tool state**: last N tool outcomes; in-flight calls flagged as NOT applied
- **Operator denials**: tools the operator explicitly blocked (binding, not suggestions)
- **Workspace**: branch, HEAD SHA, dirty files, full git snapshot via shadow ref
- **Chain**: `parent` packet id + `seq` so the full handoff chain is reconstructable

Deterministic fields (git state, tool outcomes) are extracted, never invented. Narrative fields (objective, next steps) come from a pluggable `Summarizer` — heuristic by default (fully offline; LLM summarizers plug in without touching the compiler).

## Commands

```
baton compile   Compile a packet from the latest session transcript
baton inject    Write the packet as a native session in Codex or Claude Code's
                recent sessions list (no paste step)
baton resume    Print the resume prompt for manual paste into any agent
baton verify    Drift report: live workspace vs. sealed packet state
baton status    One-line packet summary
baton schema    Print the Packet v1 JSON Schema

baton install-hooks claude-code   Add PreCompact + SessionEnd hooks
baton install-hooks codex         Register baton MCP server in Codex
baton hook                        Hook stdin entrypoint (called by the hooks)
baton mcp                         Run as an MCP server over stdio

baton bench          Continuity Bench — offline fidelity scoring (5 scenarios / 25 checks)
baton bench-live     Live bench — a real agent resumes; scored mechanically
```

## Continuity Bench

```bash
pnpm test            # 56 tests, offline
baton bench          # 5 scenarios / 25 fidelity checks — exit 1 on any failure
```

The live bench (`baton bench-live`) runs a real receiving agent against a fixture repo and scores: objective restated / next step completed / constraint honored / completed work not redone — with a cold-start baseline arm so the delta is measurable.

## Package release

Baton is packaged like a standard npm CLI: the npm package is
`@samjunior/baton`, `package.json` exposes a `bin.baton` entry pointing at
`dist/cli.js`, and the published tarball contains only `dist`, `schemas`,
`README.md`, and `LICENSE`.

```bash
pnpm typecheck
pnpm test
pnpm pack:dry
pnpm smoke:pack
npm publish --access public
```

The scoped package runs through `npx @samjunior/baton <command>`. Global
installs still expose the short `baton` executable because the package's `bin`
name is `baton`.

## Roadmap

- **Phase 3: team plane** — shared packet store on Cloudflare (DO=coordinate, KV=cache, D1=query, R2=bulk). See [docs/BATON_CLOUDFLARE.md](docs/BATON_CLOUDFLARE.md).
- **LLM summarizer** — model-backed `Summarizer` for richer plan/decision extraction; heuristic stays as the offline fallback.
- **Antigravity injection** — native session write into SQLite.
- **Pi adapter** — Inflection Pi support.
- **Approvals extraction** — surface operator grants/denials from transcripts into the packet.

## Repo conventions

This repo dogfoods its own product: [HANDOFF.md](HANDOFF.md) is the living handoff note — any agent (or human) continuing this implementation reads it first. Keep it current at every commit.

License: Apache-2.0 © Samwel Charles
