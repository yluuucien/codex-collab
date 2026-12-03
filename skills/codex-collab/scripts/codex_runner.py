#!/usr/bin/env python3
"""
Antigravity Orchestrator -> OpenAI Codex CLI wrapper (Windows / macOS / Linux).

Features:
- Dynamically locates OpenAI Codex CLI (CODEX_CLI_PATH, PATH, or WindowsApps latest version).
- Injects Codex's sibling directory into child PATH (for bundled `rg.exe` on Windows) and sets PYTHONUTF8=1.
- Uses file-backed stdin/stdout/stderr (zero OS pipes) + process-tree kill on timeout,
  preventing inherited-handle pipe deadlocks when Codex spawns child/sandbox processes.
- Timeout recovery: even on timeout, parses partial JSONL to surface session_id, completed step
  count, last agent message, and workspace git status so the orchestrator can seamlessly `resume`.
- Lean headless mode by default (--ignore-user-config) across run/resume/review to strip
  desktop/CUA/browser plugin & node_repl MCP bloat.
- Stores runtime state (`sessions.jsonl` & auto-pruned `logs/`) outside the plugin bundle at
  `~/.gemini/state/codex-collab/`.
- Strips UTF-8 BOM from `--prompt-file` (common with Windows PowerShell 5.1 Set-Content).
- Post-exec `git -c core.quotepath=false status --short` summary (UTF-8 filenames intact).
- Deduplicated per-session token stats (`stats`) separating uncached vs cached input tokens.
- Avoids `codex exec review` mutually-exclusive flag conflicts; defaults `review` to `--ephemeral`.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

# Ensure UTF-8 stdout/stderr on Windows
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

PRESETS: dict[str, dict[str, Any]] = {
    "plan": {
        "model": "gpt-6.2-astra",
        "effort": "high",
        "sandbox": "read-only",
        "description": "Deep architecture/research methodology planning and task breakdown (read-only).",
    },
    "audit": {
        "model": "gpt-6.2-astra",
        "effort": "high",
        "sandbox": "read-only",
        "description": "Critical P0/P1 plan, code, math/formula, or paper methodology audit (read-only).",
    },
    "exec": {
        "model": "gpt-6.2-sol",
        "effort": "medium",
        "sandbox": "workspace-write",
        "description": "Backend / algorithm / research script implementation and refactoring in workspace.",
    },
    "review": {
        "model": "gpt-6.2-sol",
        "effort": "high",
        "sandbox": "read-only",
        "description": "Non-interactive git diff / commit code review via `codex exec review`.",
    },
}

SKILL_DIR = Path(__file__).resolve().parent.parent
STATE_DIR = Path.home() / ".gemini" / "state" / "codex-collab"
SESSIONS_LOG = STATE_DIR / "sessions.jsonl"
DIAG_LOG_DIR = STATE_DIR / "logs"
MAX_DIAG_LOGS = 20


def _parse_version_tuple(path_str: str) -> tuple[int, ...]:
    match = re.search(r"OpenAI\.Codex_([0-9.]+)_", path_str, re.IGNORECASE)
    if not match:
        return (0,)
    parts = []
    for seg in match.group(1).split("."):
        try:
            parts.append(int(seg))
        except ValueError:
            parts.append(0)
    return tuple(parts)


def find_codex_exe() -> str:
    env_path = os.environ.get("CODEX_CLI_PATH")
    if env_path and Path(env_path).is_file():
        return env_path

    which_path = shutil.which("codex")
    if which_path:
        return which_path

    if os.name == "nt":
        candidates = glob.glob(
            r"C:\Program Files\WindowsApps\OpenAI.Codex_*\app\resources\codex.exe"
        )
        if candidates:
            candidates.sort(key=_parse_version_tuple, reverse=True)
            for cand in candidates:
                if Path(cand).is_file():
                    return cand

    config_toml = Path.home() / ".codex" / "config.toml"
    if config_toml.is_file():
        text = config_toml.read_text(encoding="utf-8", errors="ignore")
        m = re.search(r"CODEX_CLI_PATH\s*=\s*['\"]([^'\"]+codex(?:\.exe)?)['\"]", text)
        if m and Path(m.group(1)).is_file():
            return m.group(1)

    raise FileNotFoundError(
        "Could not locate codex CLI. Ensure OpenAI Codex Desktop or Codex CLI is installed "
        "and on PATH, or set CODEX_CLI_PATH."
    )


def validate_cwd(raw_cd: str | None) -> str:
    cwd = os.path.abspath(raw_cd or os.getcwd())
    if not Path(cwd).is_dir():
        raise NotADirectoryError(f"Working directory does not exist: {cwd}")
    return cwd


def build_child_env(codex_exe: str) -> dict[str, str]:
    env = os.environ.copy()
    codex_dir = str(Path(codex_exe).resolve().parent)
    existing_path = env.get("PATH", "")
    path_entries = [p for p in existing_path.split(os.pathsep) if p]
    if codex_dir.lower() not in {p.lower() for p in path_entries}:
        env["PATH"] = codex_dir + os.pathsep + existing_path
    env.setdefault("PYTHONUTF8", "1")
    env.setdefault("PYTHONIOENCODING", "utf-8")
    return env


def _append_lean_flags(cmd: list[str], lean_mode: bool) -> None:
    if not lean_mode:
        return
    cmd.append("--ignore-user-config")
    if os.name == "nt":
        cmd.extend(["-c", 'windows.sandbox="unelevated"'])


def _kill_process_tree(pid: int) -> None:
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=10,
            )
            return
        except (OSError, subprocess.SubprocessError):
            pass


def run_codex_subprocess(
    cmd: list[str],
    cwd: str,
    env: dict[str, str],
    timeout: int,
    prompt_text: str | None = None,
) -> tuple[int, str, str, bool]:
    """
    Execute Codex using temporary files for stdin/stdout/stderr (no OS pipes).
    Returns: (returncode, stdout_text, stderr_text, timed_out).
    """
    with tempfile.TemporaryDirectory(prefix="codex_io_") as tmpdir:
        tmp = Path(tmpdir)
        stdout_path = tmp / "stdout.txt"
        stderr_path = tmp / "stderr.txt"
        stdin_path = tmp / "stdin.txt"

        if prompt_text is not None:
            stdin_path.write_text(prompt_text, encoding="utf-8")
            stdin_fh = stdin_path.open("rb")
        else:
            stdin_fh = None

        stdout_fh = stdout_path.open("wb")
        stderr_fh = stderr_path.open("wb")

        timed_out = False
        returncode = -1
        try:
            proc = subprocess.Popen(
                cmd,
                stdin=stdin_fh if stdin_fh is not None else subprocess.DEVNULL,
                stdout=stdout_fh,
                stderr=stderr_fh,
                cwd=cwd,
                env=env,
            )
            try:
                returncode = proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                timed_out = True
                returncode = 124
                _kill_process_tree(proc.pid)
                try:
                    proc.kill()
                except OSError:
                    pass
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
        finally:
            if stdin_fh is not None:
                stdin_fh.close()
            stdout_fh.close()
            stderr_fh.close()

        stdout_text = stdout_path.read_text(encoding="utf-8", errors="replace") if stdout_path.is_file() else ""
        stderr_text = stderr_path.read_text(encoding="utf-8", errors="replace") if stderr_path.is_file() else ""
        return returncode, stdout_text, stderr_text, timed_out


def load_prompt(prompt: str | None, prompt_file: str | None, required: bool = True) -> str:
    if prompt_file:
        return Path(prompt_file).read_text(encoding="utf-8-sig")
    if prompt == "-":
        return sys.stdin.read().lstrip("\ufeff")
    if prompt is not None:
        return prompt.lstrip("\ufeff")
    if required:
        raise ValueError("Prompt is required. Pass --prompt, --prompt-file, or `--prompt -` for stdin.")
    return ""


def get_git_status_short(cwd: str) -> list[str] | None:
    try:
        inside = subprocess.run(
            ["git", "rev-parse", "--is-inside-work-tree"],
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
        )
        if inside.returncode != 0 or inside.stdout.strip().lower() != "true":
            return None
        st = subprocess.run(
            ["git", "-c", "core.quotepath=false", "status", "--short"],
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
        )
        if st.returncode != 0:
            return None
        return [ln for ln in st.stdout.splitlines() if ln.strip()]
    except (OSError, subprocess.SubprocessError):
        return None


def _prune_diag_logs() -> None:
    try:
        logs = sorted(
            DIAG_LOG_DIR.glob("*.log"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        for old in logs[MAX_DIAG_LOGS:]:
            old.unlink(missing_ok=True)
    except OSError:
        pass


def save_diag_log(prefix: str, stdout: str, stderr: str) -> str:
    DIAG_LOG_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    log_path = DIAG_LOG_DIR / f"{prefix}_{stamp}.log"
    content = f"=== STDOUT ===\n{stdout}\n\n=== STDERR ===\n{stderr}\n"
    log_path.write_text(content, encoding="utf-8", errors="replace")
    _prune_diag_logs()
    return str(log_path)


def record_session(
    session_id: str | None,
    role: str,
    model: str,
    effort: str,
    cwd: str,
    prompt_preview: str,
    usage: dict[str, Any] | None = None,
    lean_mode: bool = True,
    timed_out: bool = False,
    sandbox: str | None = None,
) -> None:
    if not session_id and not usage:
        return
    entry = {
        "ts": datetime.now(timezone.utc).isoformat(),
        "session_id": session_id or "(none)",
        "role": role,
        "model": model,
        "effort": effort,
        "sandbox": sandbox,
        "lean": lean_mode,
        "timed_out": timed_out,
        "cwd": cwd,
        "usage": usage,
        "preview": " ".join(prompt_preview.strip().split())[:120],
    }
    try:
        SESSIONS_LOG.parent.mkdir(parents=True, exist_ok=True)
        with SESSIONS_LOG.open("a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except OSError:
        pass


def parse_jsonl_events(stdout_text: str) -> dict[str, Any]:
    session_id: str | None = None
    messages: list[str] = []
    usage: dict[str, Any] | None = None
    errors: list[str] = []
    items_completed = 0
    touched_files: list[str] = []

    for raw_line in stdout_text.splitlines():
        line = raw_line.strip()
        if not line or not line.startswith("{"):
            continue
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue

        ev_type = ev.get("type", "")
        if not session_id:
            session_id = (
                ev.get("thread_id")
                or ev.get("session_id")
                or (ev.get("thread") or {}).get("id")
            )

        if ev_type == "item.completed":
            items_completed += 1
            item = ev.get("item") or {}
            itype = item.get("type")
            if itype == "agent_message":
                text = item.get("text")
                if text:
                    messages.append(text)
            elif itype == "file_change":
                for ch in item.get("changes") or []:
                    p = ch.get("path")
                    if p and p not in touched_files:
                        touched_files.append(p)
        elif ev_type == "item.updated":
            item = ev.get("item") or {}
            if item.get("type") == "agent_message":
                text = item.get("text")
                if text:
                    messages.append(text)
        elif ev_type == "turn.completed" and ev.get("usage"):
            usage = ev.get("usage")
        elif ev_type in ("error", "turn.failed"):
            msg = (
                ev.get("message")
                or (ev.get("error") or {}).get("message")
                or json.dumps(ev, ensure_ascii=False)
            )
            errors.append(str(msg))

    return {
        "session_id": session_id,
        "last_message": messages[-1] if messages else "",
        "usage": usage,
        "errors": errors,
        "items_completed": items_completed,
        "touched_files": touched_files,
    }


def cmd_doctor(_args: argparse.Namespace) -> int:
    exe = find_codex_exe()
    env = build_child_env(exe)
    rg_path = shutil.which("rg", path=env.get("PATH"))
    rc, out, err, _ = run_codex_subprocess([exe, "--version"], os.getcwd(), env, timeout=15)
    print(f"codex_exe: {exe}")
    print(f"version:   {out.strip() or err.strip()}")
    print(f"rg_exe:    {rg_path or '(not found)'}")
    print(f"state_dir: {STATE_DIR}")
    print("io_mode:   file-backed (zero OS pipe deadlock risk, BOM-safe)")
    lean_desc = "--ignore-user-config + windows.sandbox=unelevated" if os.name == "nt" else "--ignore-user-config"
    print(f"lean_mode: enabled by default ({lean_desc})")
    print("presets:")
    for name, cfg in PRESETS.items():
        print(
            f"  - {name:6s}: model={cfg['model']}, effort={cfg['effort']}, sandbox={cfg['sandbox']}"
        )
    return rc


def cmd_sessions(args: argparse.Namespace) -> int:
    if not SESSIONS_LOG.is_file():
        print("No recorded sessions yet.")
        return 0
    cwd_filter = (args.cwd or "").strip().lower()
    matched: list[dict[str, Any]] = []
    for line in SESSIONS_LOG.read_text(encoding="utf-8", errors="ignore").splitlines():
        try:
            item = json.loads(line)
        except json.JSONDecodeError:
            continue
        if cwd_filter and cwd_filter not in str(item.get("cwd", "")).lower():
            continue
        matched.append(item)

    if not matched:
        print("No matching sessions found.")
        return 0

    for item in matched[-args.limit :]:
        usage = item.get("usage") or {}
        tok_info = ""
        if usage:
            in_tok = int(usage.get("input_tokens") or 0)
            cached_tok = int(usage.get("cached_input_tokens") or 0)
            uncached_tok = max(0, in_tok - cached_tok)
            tok_info = (
                f" | in={in_tok:,}(new={uncached_tok:,}, cached={cached_tok:,})"
                f" out={int(usage.get('output_tokens') or 0):,}"
            )
        to_tag = " [TIMEOUT]" if item.get("timed_out") else ""
        sb_tag = " [FULL-ACCESS]" if item.get("sandbox") == "danger-full-access" else ""
        cwd_short = Path(item.get("cwd", "")).name if item.get("cwd") else ""
        cwd_tag = f" [{cwd_short}]" if cwd_short else ""
        print(
            f"{item.get('ts','')} | {item.get('session_id','')} | "
            f"{item.get('role','')}{to_tag}{sb_tag} ({item.get('model','')}/{item.get('effort','')}){cwd_tag}"
            f"{tok_info} | {item.get('preview','')}"
        )
    return 0


def cmd_stats(args: argparse.Namespace) -> int:
    """
    Summarize deduplicated token usage.
    Codex `resume` reports cumulative thread totals in `turn.completed.usage`,
    so we track per-session high-water marks to avoid double-counting resumed turns.
    """
    if not SESSIONS_LOG.is_file():
        print("No recorded sessions yet.")
        return 0

    cutoff = None
    if args.days and args.days > 0:
        cutoff = datetime.now(timezone.utc) - timedelta(days=args.days)

    cwd_filter = (args.cwd or "").strip().lower()

    # Track per-session stats so cumulative `resume` totals are not double-counted
    sessions: dict[str, dict[str, Any]] = {}
    turn_counts = defaultdict(lambda: {"turns": 0, "timeouts": 0})
    total_turns = 0
    total_timeouts = 0

    for idx, line in enumerate(SESSIONS_LOG.read_text(encoding="utf-8", errors="ignore").splitlines()):
        try:
            item = json.loads(line)
        except json.JSONDecodeError:
            continue
        if cutoff and item.get("ts"):
            try:
                ts = datetime.fromisoformat(item["ts"])
                if ts < cutoff:
                    continue
            except ValueError:
                pass
        if cwd_filter and cwd_filter not in str(item.get("cwd", "")).lower():
            continue

        sid = item.get("session_id") or f"(anon-{idx})"
        if sid == "(none)":
            sid = f"(anon-{idx})"

        role = item.get("role", "unknown")
        model = item.get("model", "unknown")
        usage = item.get("usage") or {}
        in_tok = int(usage.get("input_tokens") or 0)
        cached_tok = int(usage.get("cached_input_tokens") or 0)
        out_tok = int(usage.get("output_tokens") or 0)
        reason_tok = int(usage.get("reasoning_output_tokens") or 0)

        total_turns += 1
        if item.get("timed_out"):
            total_timeouts += 1

        if sid not in sessions:
            sessions[sid] = {
                "role": role,
                "model": model,
                "turns": 0,
                "timeouts": 0,
                "input": 0,
                "cached": 0,
                "output": 0,
                "reasoning": 0,
            }

        s = sessions[sid]
        s["turns"] += 1
        if item.get("timed_out"):
            s["timeouts"] += 1
        # Prefer concrete role/model over "(inherited)"
        if s["role"] == "resume" and role != "resume":
            s["role"] = role
        if s["model"] in ("(inherited)", "unknown") and model not in ("(inherited)", "unknown"):
            s["model"] = model

        # High-water mark prevents overcounting cumulative usage across resumes
        if in_tok >= s["input"]:
            s["input"] = in_tok
            s["cached"] = cached_tok
        if out_tok >= s["output"]:
            s["output"] = out_tok
            s["reasoning"] = reason_tok

        turn_counts[f"{role} / {model}"]["turns"] += 1
        if item.get("timed_out"):
            turn_counts[f"{role} / {model}"]["timeouts"] += 1

    window_label = f"last {args.days} days" if args.days else "all time"
    if cwd_filter:
        window_label += f", cwd~'{args.cwd}'"
    print(f"=== CODEX USAGE STATS ({window_label}, deduplicated by session) ===")
    if total_turns == 0:
        print("No calls in selected window.")
        return 0

    grouped = defaultdict(
        lambda: {"sessions": 0, "turns": 0, "timeouts": 0, "input": 0, "cached": 0, "output": 0, "reasoning": 0}
    )
    grand = {"sessions": 0, "turns": 0, "timeouts": 0, "input": 0, "cached": 0, "output": 0, "reasoning": 0}

    for s in sessions.values():
        key = f"{s['role']} / {s['model']}"
        for bucket in (grouped[key], grand):
            bucket["sessions"] += 1
            bucket["turns"] += s["turns"]
            bucket["timeouts"] += s["timeouts"]
            bucket["input"] += s["input"]
            bucket["cached"] += s["cached"]
            bucket["output"] += s["output"]
            bucket["reasoning"] += s["reasoning"]

    for key, b in sorted(grouped.items()):
        uncached = max(0, b["input"] - b["cached"])
        to_str = f", timeouts={b['timeouts']}" if b["timeouts"] else ""
        print(
            f"- {key:28s}: sessions={b['sessions']:2d} (turns={b['turns']:2d}{to_str}) | "
            f"new_in={uncached:,} | cached_in={b['cached']:,} | "
            f"out={b['output']:,} (reasoning={b['reasoning']:,})"
        )

    grand_uncached = max(0, grand["input"] - grand["cached"])
    to_grand = f", timeouts={grand['timeouts']}" if grand["timeouts"] else ""
    print(
        f"TOTAL: sessions={grand['sessions']} (turns={grand['turns']}{to_grand}) | "
        f"new_in={grand_uncached:,} | cached_in={grand['cached']:,} | "
        f"out={grand['output']:,} (reasoning={grand['reasoning']:,})"
    )
    return 0


def _emit_turn_output(
    *,
    role: str,
    model: str,
    effort: str,
    sandbox: str | None,
    service_tier: str,
    lean_mode: bool,
    cwd: str,
    rc: int,
    timed_out: bool,
    timeout: int,
    stdout_text: str,
    stderr_text: str,
    out_path: str,
    prompt_preview: str,
    fallback_session_id: str | None = None,
    extra_meta: dict[str, Any] | None = None,
) -> int:
    parsed = parse_jsonl_events(stdout_text)
    final_msg = ""
    if Path(out_path).is_file():
        final_msg = Path(out_path).read_text(encoding="utf-8", errors="replace").strip()
        Path(out_path).unlink(missing_ok=True)
    if not final_msg:
        final_msg = parsed["last_message"].strip()

    sid = parsed["session_id"] or fallback_session_id
    record_session(
        sid,
        role,
        model,
        effort,
        cwd,
        prompt_preview,
        usage=parsed["usage"],
        lean_mode=lean_mode,
        timed_out=timed_out,
        sandbox=sandbox,
    )

    git_changes = get_git_status_short(cwd) if (sandbox != "read-only" and role in ("exec", "resume")) else None
    diag_path = None
    if timed_out:
        diag_path = save_diag_log(f"timeout_{role}", stdout_text, stderr_text)
    elif rc != 0:
        diag_path = save_diag_log(f"error_{role}", stdout_text, stderr_text)

    touched = parsed["touched_files"]
    meta: dict[str, Any] = {
        "role": role,
        "model": model,
        "effort": effort,
        "sandbox": sandbox,
        "service_tier": service_tier,
        "lean_mode": lean_mode,
        "cwd": cwd,
        "session_id": sid,
        "exit_code": rc,
        "timed_out": timed_out,
        "items_completed": parsed["items_completed"],
        "touched_files": (touched[:30] + [f"...(+{len(touched) - 30} more)"]) if len(touched) > 30 else (touched or None),
        "usage": parsed["usage"],
        "changed_files_count": len(git_changes) if git_changes is not None else None,
        "diag_log": diag_path,
    }
    if extra_meta:
        meta.update(extra_meta)

    print("=== CODEX META ===")
    print(json.dumps(meta, ensure_ascii=False))
    if timed_out:
        print(f"=== CODEX RESPONSE (PARTIAL BEFORE {timeout}s TIMEOUT — RESUMABLE VIA session_id) ===")
        if final_msg:
            print(final_msg)
        else:
            print(
                f"(Timed out after {timeout}s with {parsed['items_completed']} completed steps; "
                f"see diag_log or resume with session_id={sid})"
            )
    else:
        print("=== CODEX RESPONSE ===")
        if final_msg:
            print(final_msg)
        elif parsed["errors"]:
            print("\n".join(parsed["errors"]))
        else:
            print(stdout_text.strip() or stderr_text.strip() or "(empty response)")

    if git_changes is not None:
        print("=== WORKSPACE GIT STATUS ===")
        if not git_changes:
            print("(clean working tree)")
        elif len(git_changes) > 50:
            print("\n".join(git_changes[:50]))
            print(f"... (+{len(git_changes) - 50} more entries; run `git status` to inspect all)")
        else:
            print("\n".join(git_changes))

    if (rc != 0 or timed_out) and stderr_text.strip():
        print("=== CODEX STDERR ===", file=sys.stderr)
        print(stderr_text.strip(), file=sys.stderr)
    return rc


def cmd_run(args: argparse.Namespace) -> int:
    preset = PRESETS[args.role]
    model = args.model or preset["model"]
    effort = args.effort or preset["effort"]
    sandbox = args.sandbox or preset["sandbox"]
    service_tier = "priority" if args.fast else "default"
    lean_mode = not args.with_user_config
    cwd = validate_cwd(args.cd)
    prompt = load_prompt(args.prompt, args.prompt_file, required=True)

    exe = find_codex_exe()
    env = build_child_env(exe)
    with tempfile.NamedTemporaryFile(prefix="codex_out_", suffix=".md", delete=False) as tf:
        out_path = tf.name

    cmd = [exe, "exec"]
    _append_lean_flags(cmd, lean_mode)
    cmd.extend(
        [
            "-m",
            model,
            "-c",
            f'model_reasoning_effort="{effort}"',
            "-c",
            f'service_tier="{service_tier}"',
            "-s",
            sandbox,
            "-C",
            cwd,
            "--skip-git-repo-check",
            "--json",
            "-o",
            out_path,
        ]
    )
    if args.worktree:
        cmd.append("--worktree")
    if args.search:
        cmd.append("--search")
    if args.ephemeral:
        cmd.append("--ephemeral")
    for img in args.image or []:
        cmd.extend(["-i", os.path.abspath(img)])
    for add_dir in args.add_dir or []:
        cmd.extend(["--add-dir", os.path.abspath(add_dir)])
    cmd.append("-")

    rc, stdout_text, stderr_text, timed_out = run_codex_subprocess(
        cmd, cwd=cwd, env=env, timeout=args.timeout, prompt_text=prompt
    )
    return _emit_turn_output(
        role=args.role,
        model=model,
        effort=effort,
        sandbox=sandbox,
        service_tier=service_tier,
        lean_mode=lean_mode,
        cwd=cwd,
        rc=rc,
        timed_out=timed_out,
        timeout=args.timeout,
        stdout_text=stdout_text,
        stderr_text=stderr_text,
        out_path=out_path,
        prompt_preview=prompt,
    )


def cmd_resume(args: argparse.Namespace) -> int:
    cwd = validate_cwd(args.cd)
    prompt = load_prompt(args.prompt, args.prompt_file, required=True)
    lean_mode = not args.with_user_config
    service_tier = "priority" if args.fast else "default"
    exe = find_codex_exe()
    env = build_child_env(exe)

    with tempfile.NamedTemporaryFile(prefix="codex_resume_", suffix=".md", delete=False) as tf:
        out_path = tf.name

    cmd = [exe, "exec", "resume"]
    _append_lean_flags(cmd, lean_mode)
    if args.model:
        cmd.extend(["-m", args.model])
    if args.effort:
        cmd.extend(["-c", f'model_reasoning_effort="{args.effort}"'])
    cmd.extend(["-c", f'service_tier="{service_tier}"'])
    if args.sandbox:
        cmd.extend(["-c", f'sandbox_mode="{args.sandbox}"'])
    cmd.extend(["--skip-git-repo-check", "--json", "-o", out_path])
    for img in args.image or []:
        cmd.extend(["-i", os.path.abspath(img)])

    if args.last:
        cmd.append("--last")
    else:
        cmd.append(args.session)
    cmd.append("-")

    rc, stdout_text, stderr_text, timed_out = run_codex_subprocess(
        cmd, cwd=cwd, env=env, timeout=args.timeout, prompt_text=prompt
    )
    return _emit_turn_output(
        role="resume",
        model=args.model or "(inherited)",
        effort=args.effort or "(inherited)",
        sandbox=args.sandbox,
        service_tier=service_tier,
        lean_mode=lean_mode,
        cwd=cwd,
        rc=rc,
        timed_out=timed_out,
        timeout=args.timeout,
        stdout_text=stdout_text,
        stderr_text=stderr_text,
        out_path=out_path,
        prompt_preview=prompt,
        fallback_session_id=args.session,
    )


def cmd_review(args: argparse.Namespace) -> int:
    preset = PRESETS["review"]
    model = args.model or preset["model"]
    effort = args.effort or preset["effort"]
    service_tier = "priority" if args.fast else "default"
    lean_mode = not args.with_user_config
    ephemeral = not args.persist
    cwd = validate_cwd(args.cd)
    prompt = load_prompt(args.prompt, args.prompt_file, required=False).strip()

    exe = find_codex_exe()
    env = build_child_env(exe)
    with tempfile.NamedTemporaryFile(prefix="codex_review_", suffix=".md", delete=False) as tf:
        out_path = tf.name

    cmd = [exe, "exec", "review"]
    _append_lean_flags(cmd, lean_mode)
    cmd.extend(
        [
            "-m",
            model,
            "-c",
            f'model_reasoning_effort="{effort}"',
            "-c",
            f'service_tier="{service_tier}"',
            "--json",
            "-o",
            out_path,
        ]
    )
    if ephemeral:
        cmd.append("--ephemeral")

    # Note: codex exec review forbids combining --uncommitted/--base/--commit with [PROMPT].
    target_label = args.base or args.commit or "uncommitted"
    effective_prompt = prompt
    if effective_prompt:
        if args.base:
            effective_prompt = (
                f"Focus your code review on changes against base branch `{args.base}` "
                f"(inspect `git diff {args.base}...HEAD`).\n\n{effective_prompt}"
            )
        elif args.commit:
            effective_prompt = (
                f"Focus your code review on commit `{args.commit}` "
                f"(inspect `git show {args.commit}`).\n\n{effective_prompt}"
            )
        else:
            effective_prompt = (
                "Focus your code review on current uncommitted changes "
                "(inspect `git status` and `git diff` / `git diff --cached`).\n\n"
                f"{effective_prompt}"
            )
        cmd.append("-")
    else:
        if args.base:
            cmd.extend(["--base", args.base])
        elif args.commit:
            cmd.extend(["--commit", args.commit])
        else:
            cmd.append("--uncommitted")
        if args.title:
            cmd.extend(["--title", args.title])

    rc, stdout_text, stderr_text, timed_out = run_codex_subprocess(
        cmd,
        cwd=cwd,
        env=env,
        timeout=args.timeout,
        prompt_text=effective_prompt if effective_prompt else None,
    )
    return _emit_turn_output(
        role="review",
        model=model,
        effort=effort,
        sandbox="read-only",
        service_tier=service_tier,
        lean_mode=lean_mode,
        cwd=cwd,
        rc=rc,
        timed_out=timed_out,
        timeout=args.timeout,
        stdout_text=stdout_text,
        stderr_text=stderr_text,
        out_path=out_path,
        prompt_preview=effective_prompt or f"[review:{target_label}]",
        extra_meta={"target": target_label, "custom_prompt": bool(effective_prompt), "ephemeral": ephemeral},
    )


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Antigravity -> Codex CLI wrapper")
    sub = p.add_subparsers(dest="command", required=True)

    sub.add_parser("doctor", help="Verify codex CLI discovery, rg, state_dir, version, and presets")

    ps = sub.add_parser("sessions", help="List recent Codex sessions recorded by this runner")
    ps.add_argument("--limit", type=int, default=15, help="Number of recent sessions to display")
    ps.add_argument("--cwd", help="Filter sessions whose working directory contains this substring")

    pst = sub.add_parser("stats", help="Summarize deduplicated Codex session counts and token usage")
    pst.add_argument("--days", type=int, default=0, help="Filter to last N days (0 = all time)")
    pst.add_argument("--cwd", help="Filter stats to sessions whose cwd contains this substring")

    pr = sub.add_parser("run", help="Run a non-interactive Codex task with role preset")
    pr.add_argument("--role", choices=["plan", "audit", "exec"], required=True)
    pr.add_argument("--prompt", help="Prompt text, or '-' to read from stdin")
    pr.add_argument("--prompt-file", help="Path to UTF-8 text/markdown file containing the prompt")
    pr.add_argument("--cd", help="Working directory for Codex (default: current directory)")
    pr.add_argument("--model", help="Override model slug (e.g., gpt-6.2-astra, gpt-6.2-sol)")
    pr.add_argument(
        "--effort",
        choices=["low", "medium", "high", "xhigh", "max", "ultra"],
        help="Override reasoning effort",
    )
    pr.add_argument(
        "--sandbox",
        choices=["read-only", "workspace-write", "danger-full-access"],
        help="Override sandbox mode",
    )
    pr.add_argument("--fast", action="store_true", help="Enable priority/fast tier (uses more quota)")
    pr.add_argument(
        "--with-user-config",
        action="store_true",
        help="Load ~/.codex/config.toml plugins/MCPs instead of lean headless mode",
    )
    pr.add_argument("--worktree", action="store_true", help="Run in a managed Git worktree")
    pr.add_argument("--search", action="store_true", help="Enable live web search inside Codex")
    pr.add_argument("--ephemeral", action="store_true", help="Do not persist session file on disk")
    pr.add_argument("--image", action="append", help="Attach image file(s) to prompt")
    pr.add_argument("--add-dir", action="append", help="Additional writable directory")
    pr.add_argument("--timeout", type=int, default=900, help="Subprocess timeout in seconds (default: 900)")

    pres = sub.add_parser("resume", help="Continue an existing Codex session by session_id or --last")
    g = pres.add_mutually_exclusive_group(required=True)
    g.add_argument("--session", help="Session/thread UUID returned by a previous `run`")
    g.add_argument("--last", action="store_true", help="Resume the most recent Codex session in cwd")
    pres.add_argument("--prompt", help="Follow-up prompt text, or '-' to read from stdin")
    pres.add_argument("--prompt-file", help="Path to UTF-8 prompt file")
    pres.add_argument("--cd", help="Working directory (default: current directory)")
    pres.add_argument("--model", help="Optional model override")
    pres.add_argument(
        "--effort",
        choices=["low", "medium", "high", "xhigh", "max", "ultra"],
        help="Optional effort override",
    )
    pres.add_argument("--sandbox", choices=["read-only", "workspace-write", "danger-full-access"], help="Optional sandbox override")
    pres.add_argument("--fast", action="store_true", help="Enable priority/fast tier")
    pres.add_argument(
        "--with-user-config",
        action="store_true",
        help="Load ~/.codex/config.toml plugins/MCPs instead of lean headless mode",
    )
    pres.add_argument("--image", action="append", help="Attach image file(s)")
    pres.add_argument("--timeout", type=int, default=900, help="Subprocess timeout in seconds (default: 900)")

    prev = sub.add_parser("review", help="Run non-interactive `codex exec review` on a git repository")
    prev.add_argument("--cd", help="Git repository directory (default: current directory)")
    prev.add_argument("--base", help="Review diff against base branch")
    prev.add_argument("--commit", help="Review a specific commit SHA")
    prev.add_argument("--title", help="Optional title for the review summary")
    prev.add_argument("--prompt", help="Optional custom review instructions (or '-' for stdin)")
    prev.add_argument("--prompt-file", help="Optional UTF-8 file with review instructions")
    prev.add_argument("--model", help="Override model slug (default: gpt-6.2-sol)")
    prev.add_argument(
        "--effort",
        choices=["low", "medium", "high", "xhigh", "max", "ultra"],
        help="Override effort (default: high)",
    )
    prev.add_argument("--fast", action="store_true", help="Enable priority/fast tier")
    prev.add_argument(
        "--with-user-config",
        action="store_true",
        help="Load ~/.codex/config.toml plugins/MCPs instead of lean headless mode",
    )
    prev.add_argument(
        "--persist",
        action="store_true",
        help="Persist review session in Codex history (default is ephemeral to keep Codex Desktop sidebar clean)",
    )
    prev.add_argument("--timeout", type=int, default=600, help="Subprocess timeout in seconds (default: 600)")

    return p


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        if args.command == "doctor":
            return cmd_doctor(args)
        if args.command == "sessions":
            return cmd_sessions(args)
        if args.command == "stats":
            return cmd_stats(args)
        if args.command == "run":
            return cmd_run(args)
        if args.command == "resume":
            return cmd_resume(args)
        if args.command == "review":
            return cmd_review(args)
    except (FileNotFoundError, NotADirectoryError, ValueError) as exc:
        print(f"[codex_runner] ERROR: {exc}", file=sys.stderr)
        return 2
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
