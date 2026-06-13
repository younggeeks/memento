# baton

**Cross-agent session continuity.** When one coding agent runs out of context
— or you simply want a different one — Baton compiles the session's *execution
state* into a portable **Continuation Packet** so the next agent (Claude Code,
Codex, Gemini CLI, Pi, …) picks the task up as if nothing changed.

Every memory product on the market shares *facts*. Baton shares *work in
progress*: task, plan position, decisions, tool outcomes, in-flight calls,
and the exact git state of the workspace. Design rationale and competitive
landscape: [docs/BATON_SPEC.md](docs/BATON_SPEC.md) · team-plane architecture:
[docs/BATON_CLOUDFLARE.md](docs/BATON_CLOUDFLARE.md).

## Install

```bash
git clone <this-repo> && cd baton.ai
pnpm install         # `prepare` builds dist/ automatically
npm link             # puts `baton` on your PATH (works from any directory)
baton --version
```

## Status — Phase 1 complete

```bash
pnpm test            # 28 tests, offline
baton bench          # Continuity Bench: 5 scenarios / 25 fidelity checks
pnpm typecheck

# In ANY workspace where Claude Code has been working:
baton compile --reason context_exhaustion
#   → .baton/handoff.json  (canonical, sealed)
#   → .baton/HANDOFF.md    (markdown twin)
#   → refs/baton/<cp_id>   (git snapshot incl. uncommitted + untracked work;
#                           recover any file: git show refs/baton/<cp_id>:path)

# Or capture automatically at the moment of context pressure:
baton install-hooks claude-code      # PreCompact + SessionEnd hooks

# Hand the task to a different agent:
codex exec "$(baton resume)"         # or paste `baton resume` output anywhere

# Or skip the paste entirely — Baton is an MCP server:
claude mcp add baton -- baton mcp    # agents call baton_resume/baton_handoff
                                     # /baton_verify/baton_status natively

# Receiving side, before any edit:
baton verify         # drift report vs. the packet's recorded git state
baton status
baton schema         # Packet v1 JSON Schema (also in schemas/)
```

`compile` auto-discovers the newest Claude Code transcript for the workspace
(`~/.claude/projects/<encoded-cwd>/*.jsonl`); pass `--transcript <path>` to
choose one explicitly.

## What it does today

- **Four adapters** — Claude Code (transcript JSONL, validated against real
  sessions), Codex CLI (rollout JSONL, validated against real rollouts;
  `--agent codex`), Google Antigravity (SQLite conversations via a
  schemaless protobuf walker, validated against real sessions;
  `--agent antigravity`), Gemini CLI (chat checkpoints;
  `--agent gemini-cli`). All lenient by design: unknown event types are
  skipped, never fatal.
- **Continuity Bench** — `baton bench`: reproducible offline scoring of
  packet fidelity (objective survival, failure surfacing, in-flight state,
  redaction, chain integrity). Exit 1 on any failed check.
- **Live bench** — `baton bench-live --exec "<agent cmd>" --baseline`: a real
  receiving agent resumes a half-finished task from a packet; what it does is
  scored mechanically against a cold-start baseline.
- **Deterministic compiler** — git state, tool outcomes, in-flight calls are
  *extracted*, never invented. Narrative fields come from a pluggable
  `Summarizer` (heuristic by default — fully offline; LLM summarizers can
  plug in without touching the compiler).
- **Git snapshotter** — full working tree (uncommitted + untracked) captured
  to `refs/baton/<packetId>` via a temporary index; your real index, HEAD and
  working tree are never touched.
- **Secret redaction** — AWS/GitHub/Slack tokens, JWTs, PEM blocks, bearer
  headers, `KEY=value` assignments are stripped before sealing.
- **Sealed packets** — sha256 over canonical JSON; `resume` refuses a packet
  that fails seal verification.
- **Drift detection** — `verify` compares the live workspace against the
  packet (HEAD, branch, dirty digest, per-file) and reports exactly what moved.

## Roadmap (spec §11)

Phase 2: live-agent Continuity Bench (agent B actually resumes; resume
fidelity / re-work / constraint retention vs. cold start) · approvals in
packets · LLM summarizer · Pi adapter. Phase 3: team plane on Cloudflare
([docs/BATON_CLOUDFLARE.md](docs/BATON_CLOUDFLARE.md)).

## Repo conventions

This repo dogfoods its own product: [HANDOFF.md](HANDOFF.md) is the living
handoff note — any agent (or human) continuing this implementation reads it
first. Keep it current at every commit.

License: Apache-2.0 © Samwel Charles
