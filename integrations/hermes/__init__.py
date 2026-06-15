"""memento — a Hermes working-memory provider.

Every other Hermes memory provider (Honcho, Mem0, Hindsight, Holographic, …)
stores *facts* for recall. memento stores *working memory*: the task, the plan,
and a snapshot of the uncommitted working tree — and can RESTORE that tree into
a checkout and VERIFY it against the live workspace. No other provider has a
verb that materializes files.

This plugin is a thin Python wrapper over the `memento` CLI (Node/TypeScript):
captures are bridged through memento's Pi adapter (Hermes messages -> Pi-format
JSONL -> `memento compile --agent pi`), which also takes the git working-tree
snapshot. Restore/verify/status are exposed as agent tools.

Install: copy this directory to plugins/memory/memento/ in a Hermes checkout and
set `memory.provider: memento`. Requires the `memento` CLI on PATH
(`npm i -g @samjurnio_/memento`).

Config ($HERMES_HOME/config.yaml, profile-scoped):
  plugins:
    memento:
      workspace: ""        # repo to scope memory to; empty = cwd
      memento_bin: memento # path to the CLI
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import tempfile
import threading

from agent.memory_provider import MemoryProvider

logger = logging.getLogger(__name__)


RESTORE_SCHEMA = {
    "name": "memento_restore",
    "description": (
        "Materialize the captured working tree into this checkout — the prior "
        "session's actual uncommitted and untracked files, not a description of "
        "them. Use when continuing work that was interrupted. Refuses to "
        "overwrite diverging local edits unless force=true."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "force": {"type": "boolean", "description": "Overwrite local edits that diverge from the captured state."},
        },
        "required": [],
    },
}

VERIFY_SCHEMA = {
    "name": "memento_verify",
    "description": "Check whether the live workspace has drifted from the captured state (HEAD moved, branch changed, files differ). Run before editing after a restore.",
    "parameters": {"type": "object", "properties": {}, "required": []},
}

STATUS_SCHEMA = {
    "name": "memento_status",
    "description": "Summarize the current captured packet: task, chain position, seal, next step.",
    "parameters": {"type": "object", "properties": {}, "required": []},
}


def _load_plugin_config() -> dict:
    try:
        from hermes_constants import get_hermes_home
        from hermes_cli.config import cfg_get
        import yaml
        config_path = get_hermes_home() / "config.yaml"
        if not config_path.exists():
            return {}
        with open(config_path, encoding="utf-8-sig") as f:
            all_config = yaml.safe_load(f) or {}
        return cfg_get(all_config, "plugins", "memento", default={}) or {}
    except Exception:
        return {}


class MementoProvider(MemoryProvider):
    """Working-memory provider backed by the memento CLI."""

    def __init__(self, config: dict | None = None):
        self._config = config or _load_plugin_config()
        self._bin = str(self._config.get("memento_bin") or "memento")
        self._workspace = ""
        self._session_id = ""

    @property
    def name(self) -> str:
        return "memento"

    def is_available(self) -> bool:
        # Ready if the CLI is on PATH. No network calls.
        return shutil.which(self._bin) is not None

    def get_config_schema(self):
        return [
            {"key": "workspace", "description": "Repo workspace to scope memory to (empty = current directory)", "default": ""},
            {"key": "memento_bin", "description": "Path to the memento CLI", "default": "memento"},
        ]

    def save_config(self, values: dict, hermes_home: str) -> None:
        try:
            import yaml
            from pathlib import Path
            config_path = Path(hermes_home) / "config.yaml"
            existing = {}
            if config_path.exists():
                with open(config_path, encoding="utf-8-sig") as f:
                    existing = yaml.safe_load(f) or {}
            existing.setdefault("plugins", {})
            existing["plugins"]["memento"] = values
            with open(config_path, "w", encoding="utf-8") as f:
                yaml.dump(existing, f, default_flow_style=False)
        except Exception:
            logger.exception("memento: failed to save config")

    def initialize(self, session_id: str, **kwargs) -> None:
        self._session_id = session_id
        workspace = self._config.get("workspace") or ""
        self._workspace = os.path.abspath(workspace) if workspace else os.getcwd()

    # -- helpers -------------------------------------------------------------

    def _run(self, *args: str, timeout: int = 60) -> tuple[int, str, str]:
        try:
            proc = subprocess.run(
                [self._bin, *args, "--workspace", self._workspace],
                capture_output=True, text=True, timeout=timeout,
            )
            return proc.returncode, proc.stdout, proc.stderr
        except Exception as exc:  # noqa: BLE001 — a memory provider must never crash the agent
            return 1, "", str(exc)

    def _capture(self, messages) -> str:
        """Bridge Hermes messages through memento's Pi adapter, then compile.

        memento has no native Hermes adapter, but its Pi adapter reads simple
        SessionEntry JSONL — so we serialize the transcript into that shape and
        let `memento compile` derive the task/plan/tool-state and snapshot the
        working tree.
        """
        entries = []
        for m in messages or []:
            role = m.get("role") if isinstance(m, dict) else None
            content = m.get("content") if isinstance(m, dict) else None
            if role in ("user", "assistant") and isinstance(content, str) and content.strip():
                entries.append(json.dumps({"type": "message", "message": {"role": role, "content": content}}))
        if not entries:
            return ""

        path = ""
        try:
            fd, path = tempfile.mkstemp(suffix=".jsonl", prefix="memento-hermes-")
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write("\n".join(entries))
            _, out, _ = self._run("compile", "--agent", "pi", "--transcript", path)
            return out
        except Exception:  # noqa: BLE001
            logger.exception("memento: capture failed")
            return ""
        finally:
            if path and os.path.exists(path):
                try:
                    os.unlink(path)
                except OSError:
                    pass

    # -- recall / context ----------------------------------------------------

    def system_prompt_block(self) -> str:
        return (
            "# memento — working memory\n"
            "The previous session's task, plan, and a snapshot of the uncommitted "
            "working tree may be captured. Call memento_status to check, "
            "memento_restore to bring the prior working tree into this checkout, "
            "and memento_verify to detect drift before editing."
        )

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        # Ranked recall over the captured records (working memory first when the
        # query is empty). Falls back to nothing if no packet exists yet.
        args = ["recall", "--limit", "6"]
        if query:
            args.append(query)
        code, out, _ = self._run(*args)
        if code != 0 or not out.strip():
            return ""
        return "# memento — recalled working memory\n" + out.strip()[:2000]

    # -- capture hooks -------------------------------------------------------

    def on_pre_compress(self, messages) -> str:
        if self._capture(messages):
            return (
                "memento captured the working state (task, plan, and a snapshot of "
                "the uncommitted working tree) before compaction. Call "
                "memento_restore to recover the working tree, memento_verify for drift."
            )
        return ""

    def on_session_end(self, messages) -> None:
        # Non-blocking: a capture must never delay shutdown.
        threading.Thread(target=self._capture, args=(messages,), daemon=True).start()

    # -- tools ---------------------------------------------------------------

    def get_tool_schemas(self):
        return [RESTORE_SCHEMA, VERIFY_SCHEMA, STATUS_SCHEMA]

    def handle_tool_call(self, tool_name: str, args: dict, **kwargs) -> str:
        if tool_name == "memento_restore":
            extra = ["--force"] if (args or {}).get("force") else []
            _, out, err = self._run("restore", *extra)
            return out.strip() or err.strip() or "memento_restore: no output"
        if tool_name == "memento_verify":
            _, out, err = self._run("verify")
            return out.strip() or err.strip() or "memento_verify: no output"
        if tool_name == "memento_status":
            _, out, err = self._run("status")
            return out.strip() or err.strip() or "memento_status: no output"
        return f"memento: unknown tool {tool_name}"

    def shutdown(self) -> None:
        pass


def register(ctx) -> None:
    ctx.register_memory_provider(MementoProvider())
