#!/usr/bin/env python3
"""Offline integration test for the memento Hermes provider.

Drives the provider through its full lifecycle against the REAL `memento` CLI,
with a stubbed Hermes `MemoryProvider` base. No Hermes runtime and no LLM are
needed — this proves the provider wiring (capture, restore, recall, tools).

Run:  pnpm build && python3 integrations/hermes/test_integration.py
Requires: a built dist/cli.js (this file resolves it relative to the repo).
"""

from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
import tempfile

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
CLI = os.path.join(REPO_ROOT, "dist", "cli.js")


def load_provider(stub_dir: str):
    os.makedirs(os.path.join(stub_dir, "agent"), exist_ok=True)
    open(os.path.join(stub_dir, "agent", "__init__.py"), "w").close()
    with open(os.path.join(stub_dir, "agent", "memory_provider.py"), "w") as f:
        f.write("class MemoryProvider:\n    pass\n")
    sys.path.insert(0, stub_dir)
    spec = importlib.util.spec_from_file_location(
        "memento_hermes", os.path.join(os.path.dirname(__file__), "__init__.py"),
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def git(d: str, *a: str) -> None:
    subprocess.run(["git", "-C", d, *a], check=True, capture_output=True)


def main() -> int:
    if not os.path.exists(CLI):
        print(f"FAIL: {CLI} not found — run `pnpm build` first")
        return 1

    stub = tempfile.mkdtemp(prefix="memento-hermes-stub-")
    repo = tempfile.mkdtemp(prefix="memento-hermes-repo-")
    home = tempfile.mkdtemp(prefix="memento-hermes-home-")
    mod = load_provider(stub)

    git(repo, "init", "-q")
    git(repo, "config", "user.email", "t@t.t")
    git(repo, "config", "user.name", "t")
    open(os.path.join(repo, "app.py"), "w").write("print('v1')\n")
    git(repo, "add", ".")
    git(repo, "commit", "-q", "-m", "base")
    # Uncommitted in-progress work the agent would lose on compaction:
    open(os.path.join(repo, "app.py"), "w").write("print('v1')\n# WIP: health endpoint\n")
    open(os.path.join(repo, "NOTES.md"), "w").write("still wiring the route\n")

    p = mod.MementoProvider({"memento_bin": CLI, "workspace": repo})
    p.initialize("sess1", hermes_home=home, platform="cli")

    msgs = [
        {"role": "user", "content": "Add a health endpoint to app.py"},
        {"role": "assistant", "content": "Started wiring the route; app.py has the WIP."},
    ]
    captured = bool(p.on_pre_compress(msgs))
    packet_written = os.path.exists(os.path.join(repo, ".memento", "handoff.json"))

    # Receiving side loses the uncommitted work; restore must bring it back.
    os.remove(os.path.join(repo, "NOTES.md"))
    open(os.path.join(repo, "app.py"), "w").write("print('v1')\n")
    p.handle_tool_call("memento_restore", {})
    restored = os.path.exists(os.path.join(repo, "NOTES.md")) and "WIP" in open(os.path.join(repo, "app.py")).read()

    prefetched = bool(p.prefetch("health endpoint"))
    tools = [t["name"] for t in p.get_tool_schemas()]

    checks = {
        "is_available": p.is_available(),
        "tools_present": tools == ["memento_restore", "memento_verify", "memento_status"],
        "on_pre_compress_captured": captured,
        "packet_written": packet_written,
        "restore_recovered_uncommitted_work": restored,
        "prefetch_returned_context": prefetched,
    }
    for name, ok in checks.items():
        print(f"  {'ok  ' if ok else 'FAIL'} {name}")

    return 0 if all(checks.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
