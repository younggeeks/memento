# memento — Hermes memory provider

A [Hermes](https://hermes-agent.nousresearch.com) memory provider that gives the
agent **working memory**, not just fact recall. Every other provider (Honcho,
Mem0, Hindsight, Holographic, …) stores facts to remember. memento captures the
**task, plan, and a snapshot of the uncommitted working tree**, then lets the
agent **restore** that tree into a checkout and **verify** it against the live
workspace — a verb no other provider has.

## Install

```bash
npm i -g @samjurnio_/memento          # the memento CLI must be on PATH
cp -r integrations/hermes <hermes>/plugins/memory/memento
```

Then set the provider in `$HERMES_HOME/config.yaml`:

```yaml
memory:
  provider: memento
plugins:
  memento:
    workspace: ""        # repo to scope memory to; empty = cwd
    memento_bin: memento # path to the CLI
```

## What it does

| Hermes hook | memento behavior |
|---|---|
| `on_pre_compress` | capture working state (task/plan + git working-tree snapshot) before context is compacted |
| `on_session_end` | capture final state (non-blocking) |
| `prefetch` | inject the current continuation context if a packet exists |
| `memento_restore` tool | materialize the captured working tree into the checkout |
| `memento_verify` tool | drift check vs the live workspace |
| `memento_status` tool | summarize the current packet |

Capture is bridged through memento's **Pi adapter**: the Hermes transcript is
serialized to Pi-format JSONL and passed to `memento compile --agent pi`, which
derives the task/plan/tool-state and snapshots the working tree. No native
Hermes adapter is required.

## Notes / roadmap

- Hermes allows **one** external provider at a time. memento is the
  *working-memory* choice; it does not (yet) do semantic fact recall. A native
  `recall()` over memento's typed records is planned — once it lands, `prefetch`
  will inject a ranked subset instead of the whole resume prompt.
- The differentiator is `memento_restore`: it brings back the prior session's
  actual files. See [../../docs/MEMORY_ARCHITECTURE.md](../../docs/MEMORY_ARCHITECTURE.md).
