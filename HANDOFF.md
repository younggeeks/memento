# HANDOFF — baton.ai implementation

> Living handoff note for whichever agent continues this work (Claude Code,
> Codex, Gemini, Pi, human). Updated at every commit. This file IS the manual
> version of the product being built — read it fully before acting.
> Authoritative design: [docs/BATON_SPEC.md](docs/BATON_SPEC.md) (read §5–§7
> first), Cloudflare team plane in [docs/BATON_CLOUDFLARE.md](docs/BATON_CLOUDFLARE.md).

## Objective

Implement **Baton Phase 0 → Phase 1** (spec §11): a TypeScript CLI that
compiles a **Continuation Packet v1** from a real agent session (Claude Code
transcript JSONL first), renders the markdown twin, snapshots workspace state
via git, redacts secrets, and can verify/resume on the receiving side.
Offline, no daemon, no LLM required (heuristic summarizer; LLM summarizer is a
pluggable interface for later).

## Constraints

- Toolchain: Node 22 (`~/.nvm/versions/node/v22.13.1/bin`), pnpm, ESM,
  TypeScript strict, zod v4, `node:test` via tsx. No other runtime deps.
- Commits: author **Samwel Charles <hi@samjunior.dev>** only. NO AI
  co-author trailers.
- Every feature lands with tests. `pnpm typecheck` and `pnpm test` must be
  green before each commit.
- Deterministic fields are never LLM/heuristic-invented: git state, tool
  outcomes, approvals come from the ledger/workspace only (spec §7.2).

## Plan

1. [x] Scaffold repo (package.json, tsconfig, license, specs copied to docs/)
2. [x] `src/ids.ts` — ULID ids (`task_/cp_/bses_/ws_`), workspaceId from git remote hash
3. [x] `src/ledger.ts` — normalized ledger event vocabulary (spec §5.2)
4. [x] `src/packet.ts` — Packet v1 zod schema + canonical-JSON sha256 seal/verify
5. [x] `src/redact.ts` — secret redaction (AWS/GitHub/JWT/PEM/Slack/Bearer/KEY=)
6. [x] `src/git.ts` — capture state, shadow snapshot to `refs/baton/<cpId>` via temp index, drift verify
7. [x] `src/summarize.ts` — Summarizer interface + HeuristicSummarizer (no LLM)
8. [x] `src/adapters/claude-code.ts` — transcript JSONL → ledger (+ auto-discovery under ~/.claude/projects)
9. [x] `src/compile.ts` — ledger + workspace → sealed packet
10. [x] `src/render.ts` — markdown twin + resume prompt (spec §7.3 wording)
11. [x] `src/cli.ts` — `compile | resume | verify | status | schema`
12. [x] Tests: redact, git (temp repo), adapter (inline fixture), compile e2e — **11/11 green**
13. [x] `schemas/packet.v1.schema.json` generated artifact + README
14. [x] Phase 1a: Codex adapter — field names VALIDATED against real local
    rollouts (cli 0.104.x): {timestamp,type,payload}; messages from event_msg
    only (response_item "message" = duplicates + developer context, skipped);
    arguments is a JSON STRING; failure = "Process exited with code N"≠0;
    discovery matches session_meta.cwd over newest ~60 rollouts.
    Smoke-tested against a real 181-event rollout.
15. [x] Phase 1b: Gemini adapter — GenAI Content arrays ({role, parts} with
    text/functionCall/functionResponse); no call ids → name-based correlation
    with synthetic ids; no cwd → discovery is global-newest, prefer
    --transcript. ⚠ STILL UNVALIDATED against a real ~/.gemini checkpoint
    (none on this machine) — diff the first real one against the fixture in
    src/adapters/gemini.test.ts.
16. [x] Phase 1c: `baton install-hooks claude-code` + `baton hook` stdin entrypoint
    (PreCompact→context_exhaustion, SessionEnd→session_end; merge-preserving,
    idempotent; hook always exits 0 so capture failures never disrupt a session)
17. [x] Phase 1d: MCP server (`baton mcp`, stdio) — baton_handoff/resume/
    verify/status as native agent tools. Built on the SDK's LOW-LEVEL Server
    API with plain JSON Schema inputs (deliberate: avoids zod v4 ↔ SDK's
    bundled zod interop). All entry points (CLI, hook, MCP) now run through
    one shared performHandoff() in src/handoff.ts. Tested with a real SDK
    Client over InMemoryTransport. Register:
    `claude mcp add baton -- baton mcp` / codex `[mcp_servers.baton]`.
18. [x] Phase 1e: Continuity Bench v0 — `baton bench [--json <path>]`: 5
    scenarios, 25 checks scoring packet FIDELITY (objective survival,
    failure surfacing, in-flight state, redaction, compaction warnings,
    chain integrity). Offline + reproducible; exit 1 on any failed check.
    v0 scores the compiler mechanically; the live-agent resume bench
    (spec §10 full method: agent B actually resumes, measure re-work/
    constraint retention vs cold start) is the v1 bench and needs model
    access — that is the headline Phase 2 item.
19. [x] Phase 1f: chain persistence — chainFromPrior() reads the existing
    .baton/handoff.json: next compile keeps taskId, sets parent to the prior
    packet id, increments seq. Wired into both CLI compile (unless --task
    overrides) and the hook path. Corrupt prior packet → fresh chain, never
    a failed compile. (No separate chain.jsonl needed — the packet IS the
    chain head; full chains arrive with the team plane.)
20. [x] Phase 1g: global packaging — `prepare: tsc` builds on install,
    `npm link` puts `baton` on PATH (lands in the active nvm node's bin dir),
    `baton --version` reads ../package.json via createRequire (works from
    both src/ and dist/). Verified end-to-end from an unrelated temp dir:
    compile → verify → resume → `git show refs/baton/<cp>:file` returned the
    UNCOMMITTED file content.

## Verified working (2026-06-12)

- Full pipeline against a REAL Claude Code transcript (2,607 events): parse →
  compile → seal → snapshot → render. `verify` clean; `resume` prints prompt;
  `status` shows seal verified.
- Snapshot proven to capture untracked files while leaving the user's index
  untouched (asserted in git.test.ts).

## Decisions made

- **No LLM in Phase 0 compile.** `Summarizer` is an interface; default is
  heuristic (objective = first user message; next-steps from ledger tail).
  Keeps the CLI offline and testable. (spec §7.2 allows this split.)
- **Git snapshot via temp `GIT_INDEX_FILE`**, `read-tree HEAD` + `add -A` +
  `write-tree` + `commit-tree` + `update-ref refs/baton/<cpId>` — captures
  uncommitted+untracked WITHOUT touching the user's index or HEAD.
- **Claude transcript path encoding:** `~/.claude/projects/` + cwd with
  `[^a-zA-Z0-9-]` → `-` (verified against a real local project dir name).
- **zod v4** (`z.toJSONSchema`) so the JSON Schema artifact is generated from
  the same source of truth as runtime validation.
- Apache-2.0 (spec §3.8 — packet format is meant to be an open standard).

## Workspace facts

- Repo: `/Users/samjunior/Desktop/HARNESS_ENGINEERING/baton.ai` (this repo)
- Sibling reference impl. patterns: `/Users/samjunior/Desktop/HARNESS_ENGINEERING/mini-flue-week-1-starter`
  (agent harness; its `packages/ai/src/tools/git-tools.ts`, `memory-provider.ts`
  show the house style: execFile-no-shell, additive mirrors, node:test).
- Commands: `pnpm typecheck` · `pnpm test` · `pnpm dev <cmd>` · `pnpm schema`

## PHASE 1 COMPLETE (2026-06-12)

All of plan items 1–20 are done: three adapters (claude-code validated
against real transcripts, codex validated against real rollouts, gemini
fixture-only), sealed packets + markdown twin, git snapshots + drift verify,
redaction, chain persistence, lifecycle-hook capture, MCP server, global
packaging, Continuity Bench v0. 28 tests, all entry points share
performHandoff().

## Phase 2 progress (2026-06-12, same day)

- [x] **Antigravity adapter** — real-file validated (SQLite + schemaless
  protobuf walker; step_type map empirical; discovery via run_command Cwd).
  `--agent antigravity`. Legacy .pb conversations unsupported.
- [x] **Codex MCP registration** — `baton install-hooks codex` appends
  `[mcp_servers.baton]` to ~/.codex/config.toml (append-only, idempotent).
- [x] **Live Continuity Bench harness** (`baton bench-live`) — fixture repo +
  half-finished task; REAL receiving agent gets the resume prompt on stdin;
  scored mechanically (objective restated / next step done / constraint
  honored / completed work not redone), with a `--baseline` cold-start arm.
  Harness PROVEN offline with scripted good/reckless agents (faithful → 4/4,
  reckless → constraint+redo+unfinished all caught).
- [x] **Approvals in packets** — implemented `extractApprovals` in `compile.ts` to parse granted session, pending, and denied approvals from the ledger.
- [x] **LLM summarizer** — model-backed `LlmSummarizer` in `summarize.ts` calling OpenAI/Anthropic APIs, with heuristic fallback.
- [x] **Codex Session Injection** — implemented `injectCodexSession` in `src/inject/codex.ts` to write rollout JSONL files and update SQLite database/index so session shows up in Codex recent list.
- [x] **Active Antigravity JSONL Support** — implemented `loadAntigravityJsonlLedger` to parse active JSONL transcripts and updated discovery to scan brain directories for active session logs.
- [x] **Antigravity Session Injection** — implemented `injectAntigravitySession` in `src/inject/antigravity.ts` to write brain logs, dummy `.pb` files, and update Antigravity IDE/hub global SQLite `state.vscdb` stores using a custom protobuf encoder so injected sessions show up in the Antigravity sidebar list.
- [ ] **Real-model live run — BLOCKED by environment, not by Baton:**
  1. The installed Claude Code build has a `-p`-mode bug: any multi-turn
     tool flow dies with API 400 "tool_use ids must be unique".
     Repro: `cd $(mktemp -d) && echo "Create t.txt containing: hi" | claude -p --permission-mode acceptEdits`
     (the file IS created; the next turn crashes). Not model-specific,
     not env-leak (reproduced with sanitized env), prompt instructions
     don't prevent it. Retry after the CLI updates.
  2. Codex account usage limit was exhausted at the time
     (`codex exec` itself works — note the binary on PATH is broken; use
     `/Applications/Codex.app/Contents/Resources/codex exec --skip-git-repo-check -`).
     Retry: `baton bench-live --exec "/Applications/Codex.app/Contents/Resources/codex exec --skip-git-repo-check -" --baseline`
     — this is also the perfect demo: a CODEX agent resuming a task via a
     Baton packet.

- [x] **Claude Code session injection** — `baton inject claude-code` writes a
  synthetic session JSONL to `~/.claude/projects/<workspace>/` so the
  continuation appears in Claude Code's Recent sessions list.
  Implemented in `src/inject/claude-code.ts`. All three targets now unified
  under `baton inject codex|antigravity|claude-code`.
- [x] **npm publish ready** — `publishConfig: {access: "public"}`,
  `keywords`, `repository` field added. `npm publish` will push to the
  public registry.
- [x] **54 tests, 0 fail** — 54 passing after consolidation.

## Next steps (remaining)

1. Run the live bench for real once an executor unblocks (see Phase 2
   progress above — Claude -p bug + Codex usage limit); publish the
   packet-vs-baseline delta in README.
2. **npm publish** — `npm publish` from the repo root once the GitHub repo
   is public. Users can then `npm install -g baton`.
3. **Validate the Gemini adapter** against a real `~/.gemini` checkpoint
   (none on this machine — diff against the fixture in gemini.test.ts).
4. Dogfood: `baton install-hooks claude-code` in active workspaces. NOTE:
   Antigravity's terminal doesn't load nvm — `command not found: baton`;
   add PATH setup instructions for Antigravity users.
5. Keep this file updated at every commit. Run `pnpm typecheck && pnpm test`
   before committing. Commits: author Samwel Charles only, no AI trailers.

## Warnings

- Real Claude transcripts have an OPEN event-type enum — the adapter must
  skip unknown line types silently, never throw on a weird line.
- `git add -A` under a temp index in a repo with unborn HEAD: skip
  `read-tree`, omit `-p` from `commit-tree`.
- zod v4 `.optional()` + TS `strict`: build packet objects with conditional
  spreads, not `undefined` assignments.
- `.baton/` must stay EXCLUDED from dirty-state capture (git.ts uses
  `:(exclude).baton` pathspecs) — found by dogfooding: writing the handoff
  dirtied the tree and made every verify report drift. Don't regress this.
- `.baton/` is gitignored in THIS repo (test artifacts); end users choose.
