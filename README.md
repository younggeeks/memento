# baton

[![npm](https://img.shields.io/npm/v/@samjurnio_/baton)](https://www.npmjs.com/package/@samjurnio_/baton)
[![license](https://img.shields.io/npm/l/@samjurnio_/baton)](LICENSE)

Hand off a coding task between agents without losing your place. When Claude Code
(or Codex, Gemini, Pi) runs out of context mid-task, baton captures the live
session — task, plan, decisions, recent tool results, and the exact git state
including uncommitted files — and hands it to the next agent as a session you can
continue from immediately.

## The automatic flow

Set it up once:

```bash
npm install -g @samjurnio_/baton
baton install-hooks claude-code      # capture automatically when context runs low
claude mcp add baton -- baton mcp    # let the agent call baton itself
```

Now you don't type anything during work. When Claude Code runs low on context,
baton captures the whole session on its own. Move it to the next agent with one
command and open that agent — the handed-off session is already in your Recent
list, mid-task, with your workspace intact:

```bash
baton inject codex
```

```
Claude Code runs out of context  →  baton captures (auto)  →  baton inject codex  →  open Codex: "Baton: continue …" is waiting
```

No copy-paste, no re-explaining what you were doing.

## By hand

```bash
baton compile            # capture the current session into a packet
baton inject codex        # write it as a native Codex session
baton inject claude-code  # or back into Claude Code (workspace switches)
baton resume | pbcopy     # or paste the resume prompt into Gemini, Pi, anything
baton verify              # check the workspace hasn't drifted from the packet
baton status              # one-line summary
```

## Supported agents

| agent | read session | inject natively |
|---|---|---|
| Claude Code | yes | yes |
| Codex | yes | yes |
| Gemini CLI | yes | paste |
| Antigravity | yes | paste |

Adapters are lenient: unknown event types are skipped, never fatal.

## What carries over

Task and constraints, the plan with per-step status, decisions (so the next agent
doesn't relitigate them), recent tool results with in-flight calls flagged as not
applied, operator-blocked tools, and the workspace: branch, HEAD, dirty files, and
a full git snapshot including uncommitted work — plus the handoff chain so a long
relay stays reconstructable.

Git state and tool outcomes are read from the real session, never invented. The
narrative parts (objective, next steps) come from a pluggable summarizer —
heuristic and fully offline by default; swap in an LLM one if you want.

## Develop

```bash
git clone https://github.com/younggeeks/baton && cd baton
pnpm install && pnpm build && npm link
pnpm test          # 56 tests, offline
baton bench        # 5 scenarios, 25 fidelity checks
```

Design notes and the planned Cloudflare team store: [docs/BATON_SPEC.md](docs/BATON_SPEC.md), [docs/BATON_CLOUDFLARE.md](docs/BATON_CLOUDFLARE.md).

License: Apache-2.0 © Samwel Charles
