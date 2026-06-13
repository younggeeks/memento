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
14. [ ] Phase 1a: Codex adapter (`~/.codex/sessions/**/rollout-*.jsonl`, RolloutLine/RolloutItem; see spec research — EventMsg types UserMessage/AgentMessage/TokenCount/TurnComplete; SessionMeta carries cwd)
15. [ ] Phase 1b: Gemini adapter (`~/.gemini/tmp/<hash>/chats/*.json`, role/parts arrays)
16. [x] Phase 1c: `baton install-hooks claude-code` + `baton hook` stdin entrypoint
    (PreCompact→context_exhaustion, SessionEnd→session_end; merge-preserving,
    idempotent; hook always exits 0 so capture failures never disrupt a session)
17. [ ] Phase 1d: MCP server (stdio): tools baton_handoff/resume/verify/status over the same core
18. [ ] Phase 1e: Continuity Bench v0 (5 fixture tasks, resume-fidelity metrics; spec §10)
19. [ ] Phase 1f: task chain persistence — `.baton/chain.jsonl` so seq/parent auto-increment instead of CLI flags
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

## Next steps

1. Phase 1a (Codex adapter): mirror the shape of
   `src/adapters/claude-code.ts` — produce a `Ledger`, reuse everything else
   unchanged. Rollouts live at `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`;
   lines wrap RolloutItems ({type, payload}): session_meta (has cwd),
   response_item (Responses-API items: message / function_call /
   function_call_output — note arguments is a JSON STRING), event_msg
   (user_message/agent_message), compacted. Validate against a REAL local
   rollout before trusting field names — they are research-derived.
   Add an inline fixture test like compile.test.ts's FIXTURE.
2. Phase 1f (chain persistence) is small and high-value: read prior
   .baton/handoff.json at compile time → auto taskId/parent/seq.
3. Keep this file updated at every commit. Run `pnpm typecheck && pnpm test`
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
