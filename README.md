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

One command does it — compile the source session and inject it into the target:

```bash
baton handoff codex claude-code      # move your Codex session into Claude Code
baton handoff claude-code codex      # ...or the other way
```

Or run the steps individually:

```bash
baton compile             # capture the current session into a packet
baton inject codex        # write it as a native Codex session
baton resume | pbcopy     # or paste the resume prompt into Gemini, Pi, anything
baton verify              # check the workspace hasn't drifted from the packet
baton status              # one-line summary
```

## Supported agents

| agent | read session | inject natively |
|---|---|---|
| Claude Code | yes | yes |
| Codex | yes | yes |
| Antigravity | yes | yes |
| Gemini CLI | yes | paste |
| Pi | yes | paste |
| opencode | yes | paste |

Adapters are lenient: unknown event types are skipped, never fatal. Pi and
opencode are read sources today — `baton handoff pi claude-code` or
`baton resume` to move their work into any native target.

## Examples per agent

`baton handoff <from> <to>` compiles the source session and injects it into the
target in one step; `baton resume` prints a prompt to paste into an agent with no
native injector.

### Claude Code

```bash
# Hand the current session to Codex when context runs low:
baton handoff claude-code codex --reason context_exhaustion

# Continue in another Claude Code workspace (compile here, inject there):
baton compile --agent claude-code
baton inject claude-code --workspace ../other-checkout
```

### Codex

```bash
# Move a Codex session into Claude Code:
baton handoff codex claude-code

# Or pipe the resume prompt straight into a fresh Codex run:
baton compile --agent codex && codex exec "$(baton resume)"
```

### Antigravity

```bash
baton handoff claude-code antigravity   # native session (transcript + SQLite)
```

### Gemini CLI

```bash
# Gemini has no native injector — paste the resume prompt:
baton compile --agent gemini-cli
baton resume | pbcopy
```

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
pnpm test          # 62 tests, offline
baton bench        # 5 scenarios, 25 fidelity checks
```

License: Apache-2.0 © Samwel Charles
