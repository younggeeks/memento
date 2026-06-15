# Resumption-Fidelity Bench — running it

`memento bench-resume` measures how well a receiving agent **continues** a
half-finished task across three arms — `memento` (full state + working-tree
restore), `notes` (plain handoff prose), `cold` (nothing). Scoring is mechanical
(file state + checks), never LLM judgment. See
[../docs/MEMORY_ARCHITECTURE.md](../docs/MEMORY_ARCHITECTURE.md) §8.

## Any agent CLI

The executor is any shell command that reads the prompt on stdin and edits files
in the cwd:

```bash
memento bench-resume --exec "claude -p --permission-mode acceptEdits" --json out.json
memento bench-resume --exec "codex exec --full-auto" --json out.json
```

## Across models, via OpenRouter

`openrouter-exec.mjs` is a minimal coding executor: it asks an OpenRouter model
to return the full contents of any file it changes, and applies them. Run the
same benchmark across the marketplace and compare:

```bash
export OPENROUTER_API_KEY=sk-or-...

for m in openai/gpt-5.5 anthropic/claude-opus-4.8 google/gemini-3-pro \
         deepseek/deepseek-v4-pro moonshotai/kimi-k2.6; do
  memento bench-resume \
    --exec "node bench/openrouter-exec.mjs --model $m" \
    --json "results/$(echo "$m" | tr '/' '-').json"
done
```

Each report carries per-arm fidelity. The **memento − notes** delta is the
headline (executable state beats notes); **memento − cold** is the floor. Because
scoring is mechanical, results are reproducible and model-comparable.
