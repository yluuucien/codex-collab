#!/usr/bin/env python3
"""
Antigravity Orchestrator -> OpenAI Codex CLI wrapper (Windows / macOS / Linux).

Features:
- Locates and probes native Codex CLI candidates from overrides, PATH, npm, and Windows Store.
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
import json
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from collections import defaultdict
from collections.abc import Iterator
from contextlib import contextmanager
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
CREATE_SUSPENDED = 0x00000004
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9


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


def _windows_store_candidates() -> list[str]:
    installs = []
    try:
        query = subprocess.run(
            ["powershell.exe", "-NoProfile", "-Command",
             "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending).InstallLocation"],
            capture_output=True, text=True, timeout=6,
        )
    except (subprocess.TimeoutExpired, FileNotFoundError, PermissionError):
        query = None
    if query is not None and query.returncode == 0:
        installs.extend(line.strip() for line in query.stdout.splitlines() if line.strip())
    try:
        entries = list(Path(r"C:\Program Files\WindowsApps").iterdir())
    except (FileNotFoundError, PermissionError, NotADirectoryError):
        entries = []
    installs.extend(str(entry) for entry in entries if entry.name.lower().startswith("openai.codex_"))
    return [os.path.join(root, "app", "resources", "codex.exe")
            for root in sorted(installs, key=_parse_version_tuple, reverse=True)]


def find_codex_candidates() -> Iterator[str]:
    windows = os.name == "nt"
    directories = [entry.strip('"') for entry in os.environ.get("PATH", "").split(os.pathsep) if entry]
    name = "codex.exe" if windows else "codex"
    entries = [os.environ.get("CODEX_EXE"), os.environ.get("CODEX_CLI_PATH"),
               *(os.path.join(directory, name) for directory in directories)]
    if windows:
        arch = "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x64"
        target = ("aarch64" if arch == "arm64" else "x86_64") + "-pc-windows-msvc"
        appdata = os.environ.get("APPDATA")
        prefixes = [os.environ.get("npm_config_prefix"), os.path.join(appdata, "npm") if appdata else None,
                    *directories]
        entries.extend(os.path.join(prefix, "node_modules", "@openai", package, "vendor", target, layout, name)
                       for prefix in prefixes if prefix for package in (f"codex-win32-{arch}", "codex")
                       for layout in ("bin", "codex"))
        entries.extend(_windows_store_candidates())

    config = Path.home() / ".codex" / "config.toml"
    try:
        text = config.read_text(encoding="utf-8")
    except (FileNotFoundError, PermissionError, NotADirectoryError):
        text = ""
    match = re.search(r"""CODEX_CLI_PATH\s*=\s*['"]([^'"]+codex(?:\.exe)?)['"]""", text, re.IGNORECASE)
    if match:
        entries.append(match.group(1))

    seen = set()
    for entry in entries:
        if not entry:
            continue
        candidate = os.path.abspath(entry)
        key = os.path.normcase(candidate)
        if key in seen or (windows and Path(candidate).suffix.lower() != ".exe"):
            continue
        seen.add(key)
        try:
            if Path(candidate).is_file() and (windows or os.access(candidate, os.X_OK)):
                yield candidate
        except PermissionError:
            continue


def probe_codex() -> tuple[str, str]:
    failures = []
    for candidate in find_codex_candidates():
        try:
            with tempfile.TemporaryFile() as output:
                result = subprocess.run([candidate, "--version"], env=build_child_env(candidate),
                                        stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                                        timeout=5)
                output.seek(0)
                version = output.read(8192).decode("utf-8", errors="replace").strip()
        except (OSError, subprocess.TimeoutExpired) as error:
            failures.append(f"{candidate}: {error}")
            continue
        if result.returncode == 0 and re.search(r"(?im)^codex(?:-cli)?\s+\d", version):
            return candidate, version
        failures.append(f"{candidate}: exit {result.returncode}: {version or '(no version output)'}")
    detail = "\n".join(failures) if failures else "Install Codex or set CODEX_EXE or CODEX_CLI_PATH."
    raise FileNotFoundError(f"Could not locate a usable Codex CLI.\n{detail}")


def find_codex_exe() -> str:
    return probe_codex()[0]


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


class _WindowsJob:
    """Own the child tree even if its original PID exits before taskkill runs."""

    def __init__(self) -> None:
        import ctypes
        from ctypes import wintypes

        class BasicLimitInformation(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class IoCounters(ctypes.Structure):
            _fields_ = [(name, ctypes.c_uint64) for name in (
                "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                "ReadTransferCount", "WriteTransferCount", "OtherTransferCount",
            )]

        class ExtendedLimitInformation(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", BasicLimitInformation),
                ("IoInfo", IoCounters),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        self.nt = ctypes.WinDLL("ntdll")
        self.kernel.CreateJobObjectW.argtypes = [wintypes.LPVOID, wintypes.LPCWSTR]
        self.kernel.CreateJobObjectW.restype = wintypes.HANDLE
        self.kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]
        self.kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        self.kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
        self.kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        self.nt.NtResumeProcess.argtypes = [wintypes.HANDLE]
        self.nt.NtResumeProcess.restype = wintypes.LONG
        self.win_error = ctypes.WinError
        self.handle = self.kernel.CreateJobObjectW(None, None)
        if not self.handle:
            raise self.win_error()
        limits = ExtendedLimitInformation()
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self.kernel.SetInformationJobObject(
            self.handle, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, ctypes.byref(limits), ctypes.sizeof(limits)
        ):
            error = self.win_error()
            self.close()
            raise error
        self.assigned = False

    def start(self, proc: subprocess.Popen) -> None:
        if not self.kernel.AssignProcessToJobObject(self.handle, int(proc._handle)):
            raise self.win_error()
        self.assigned = True
        # Popen closes the primary thread handle, so resume using the process handle.
        status = self.nt.NtResumeProcess(int(proc._handle))
        if status != 0:
            raise OSError(f"NtResumeProcess failed (NTSTATUS 0x{status & 0xFFFFFFFF:08X})")

    def terminate(self) -> None:
        if not self.kernel.TerminateJobObject(self.handle, 124):
            raise self.win_error()

    def close(self) -> None:
        self.kernel.CloseHandle(self.handle)


def _collect_posix_descendants(root_pid: int) -> set[int]:
    """Collect descendant PIDs across all process groups on POSIX (Linux /proc or ps fallback)."""
    children: dict[int, list[int]] = defaultdict(list)
    proc_dir = Path("/proc")
    if proc_dir.is_dir():
        for entry in proc_dir.iterdir():
            if not entry.name.isdigit():
                continue
            try:
                stat = (entry / "stat").read_text(encoding="utf-8", errors="ignore")
                rparen = stat.rfind(")")
                if rparen < 0:
                    continue
                parts = stat[rparen + 2 :].split()
                if len(parts) >= 2:
                    children[int(parts[1])].append(int(entry.name))
            except (OSError, ValueError):
                continue
    else:
        try:
            ps = subprocess.run(
                ["ps", "-eo", "pid=,ppid="],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                errors="replace",
                timeout=3,
            )
            if ps.returncode == 0:
                for line in ps.stdout.splitlines():
                    parts = line.split()
                    if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                        children[int(parts[1])].append(int(parts[0]))
        except (OSError, subprocess.SubprocessError):
            pass

    found: set[int] = set()
    stack = [root_pid]
    while stack:
        current = stack.pop()
        for child in children.get(current, ()):
            if child != root_pid and child not in found:
                found.add(child)
                stack.append(child)
    return found


def _kill_process_tree(proc: subprocess.Popen, job: _WindowsJob | None) -> str:
    if job is not None:
        diagnosis = ""
        try:
            killed = subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                errors="replace",
                timeout=10,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            if killed.returncode != 0:
                diagnosis = f"taskkill exited {killed.returncode}: {(killed.stderr or killed.stdout).strip()}"
        except (OSError, subprocess.SubprocessError) as exc:
            diagnosis = f"taskkill failed: {exc}"
        job.terminate()
        return f"{diagnosis}\nWindows Job Object terminated the process tree.\n" if diagnosis else ""

    descendants = _collect_posix_descendants(proc.pid)
    try:
        group = os.getpgid(proc.pid)
    except ProcessLookupError:
        group = proc.pid  # start_new_session makes the child's PID its process group ID.

    group_alive = True
    try:
        os.killpg(group, signal.SIGTERM)
    except ProcessLookupError:
        group_alive = False
    for pid in descendants:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    if not group_alive and not descendants:
        return ""
    try:
        time.sleep(0.5)
    finally:
        # Refresh descendants in case a child spawned a process right before SIGTERM
        descendants |= _collect_posix_descendants(proc.pid)
        try:
            os.killpg(group, signal.SIGKILL)
        except ProcessLookupError:
            pass  # The group already exited after SIGTERM.
        for pid in descendants:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    return ""


@contextmanager
def codex_io_directory() -> Iterator[Path]:
    directory = tempfile.TemporaryDirectory(prefix="codex_io_")
    try:
        yield Path(directory.name)
    finally:
        deadline = time.monotonic() + 5
        while True:
            try:
                directory.cleanup()
                break
            except PermissionError as exc:
                # Job termination is asynchronous and inherited IO handles may still be closing.
                if getattr(exc, "winerror", None) != 32 or time.monotonic() >= deadline:
                    raise
                time.sleep(0.01)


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
    with codex_io_directory() as tmp:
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
        returncode = None
        cleanup_diagnosis = ""
        job = None
        proc = None
        try:
            is_windows = os.name == "nt"
            job = _WindowsJob() if is_windows else None
            proc = subprocess.Popen(
                cmd,
                stdin=stdin_fh if stdin_fh is not None else subprocess.DEVNULL,
                stdout=stdout_fh,
                stderr=stderr_fh,
                cwd=cwd,
                env=env,
                start_new_session=not is_windows,
                creationflags=CREATE_SUSPENDED if is_windows else 0,
            )
            if job is not None:
                job.start(proc)
            try:
                returncode = proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                timed_out = True
                returncode = 124
        finally:
            try:
                if proc is not None and (timed_out or returncode is None):
                    try:
                        if job is not None and not job.assigned:
                            proc.kill()  # The suspended root was never added to the job.
                        else:
                            cleanup_diagnosis = _kill_process_tree(proc, job)
                    finally:
                        if job is not None:
                            job.close()
                            job = None
                        proc.wait(timeout=5)
            finally:
                try:
                    if job is not None:
                        job.close()
                finally:
                    if stdin_fh is not None:
                        stdin_fh.close()
                    stdout_fh.close()
                    stderr_fh.close()

        stdout_text = stdout_path.read_text(encoding="utf-8", errors="replace") if stdout_path.is_file() else ""
        stderr_text = stderr_path.read_text(encoding="utf-8", errors="replace")
        if cleanup_diagnosis:
            stderr_text = f"{stderr_text.rstrip()}\n{cleanup_diagnosis}".lstrip("\n")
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
    logs = []
    for log in DIAG_LOG_DIR.glob("*.log"):
        try:
            logs.append((log.stat().st_mtime_ns, log))
        except FileNotFoundError:
            continue  # Another runner already pruned this file.
    for _, old in sorted(logs, reverse=True)[MAX_DIAG_LOGS:]:
        try:
            old.unlink(missing_ok=True)
        except PermissionError as exc:
            if getattr(exc, "winerror", None) != 32:
                raise
            # The writer prunes after it closes its log.


def save_diag_log(prefix: str, stdout: str, stderr: str) -> str:
    DIAG_LOG_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    content = f"=== STDOUT ===\n{stdout}\n\n=== STDERR ===\n{stderr}\n"
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", errors="replace", delete=False,
                                     dir=DIAG_LOG_DIR, prefix=f"{prefix}_{stamp}_", suffix=".log") as log:
        log.write(content)
    _prune_diag_logs()
    return log.name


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
            elif itype == "file_change" and item.get("status") == "completed":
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
    exe, version = probe_codex()
    env = build_child_env(exe)
    rg_path = shutil.which("rg", path=env.get("PATH"))
    print(f"codex_exe: {exe}")
    print(f"version:   {version}")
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
    return 0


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


def read_ledger_records() -> Iterator[tuple[datetime, dict[str, Any]]]:
    try:
        ledger = SESSIONS_LOG.open(encoding="utf-8", errors="replace")
    except FileNotFoundError:
        return
    with ledger:
        for line in ledger:
            try:
                item = json.loads(line)
                timestamp = datetime.fromisoformat(item["ts"].replace("Z", "+00:00"))
            except (ValueError, KeyError, TypeError, AttributeError):
                continue
            if timestamp.tzinfo is None:
                timestamp = timestamp.replace(tzinfo=timezone.utc)
            yield timestamp, item


def _codex_rollout_model(session_id: str) -> str | None:
    """Inspect Codex's own session rollout JSONL for the latest active model (handles Codex Desktop switches)."""
    sessions_root = Path.home() / ".codex" / "sessions"
    if not sessions_root.is_dir():
        return None
    matches = sorted(
        sessions_root.rglob(f"*{session_id}*.jsonl"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    for path in matches[:2]:
        found: str | None = None
        try:
            with path.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if '"model"' not in line:
                        continue
                    try:
                        ev = json.loads(line)
                    except ValueError:
                        continue
                    payload = ev.get("payload") if isinstance(ev, dict) else None
                    if not isinstance(payload, dict):
                        continue
                    val = payload.get("model")
                    if isinstance(val, str) and val.strip():
                        found = val.strip()
        except OSError:
            continue
        if found:
            return found
    return None


def last_session_model(session_id: str | None) -> str:
    if not session_id:
        return "unknown"
    rollout_model = _codex_rollout_model(session_id)
    if rollout_model:
        return rollout_model
    latest = None
    model = "unknown"
    for timestamp, item in read_ledger_records():
        value = item.get("model")
        candidate = value.strip() if isinstance(value, str) else ""
        if (item.get("session_id") == session_id and candidate not in ("", "(inherited)", "unknown") and
                (latest is None or timestamp >= latest)):
            latest, model = timestamp, candidate
    return model


def cmd_stats(args: argparse.Namespace) -> int:
    """Attribute increases above each session's cumulative high-water marks."""
    if not SESSIONS_LOG.is_file():
        print("No recorded sessions yet.")
        return 0

    now = datetime.now(timezone.utc)
    cutoff = now - timedelta(days=args.days) if args.days > 0 else None
    cwd_filter = (args.cwd or "").strip().lower()
    records = sorted(enumerate(read_ledger_records()), key=lambda entry: entry[1][0])

    fields = {
        "input": "input_tokens",
        "cached": "cached_input_tokens",
        "output": "output_tokens",
        "reasoning": "reasoning_output_tokens",
    }

    def bucket() -> dict[str, Any]:
        return {"sessions": set(), "turns": 0, "timeouts": 0, **dict.fromkeys(fields, 0)}

    baselines: dict[str | int, dict[str, int]] = {}
    grouped = defaultdict(bucket)
    grand = bucket()
    for index, (timestamp, item) in records:
        session_id = item.get("session_id")
        sid = session_id if session_id and session_id != "(none)" else index
        usage = item.get("usage")
        delta = dict.fromkeys(fields, 0)
        if usage:
            previous = baselines.setdefault(sid, {})
            for key, field in fields.items():
                value = usage.get(field)
                if value is not None:
                    current = int(value)
                    baseline = previous.get(key, 0)
                    if current > baseline:
                        delta[key] = current - baseline
                        previous[key] = current

        if (cutoff is not None and timestamp < cutoff) or timestamp > now:
            continue
        if cwd_filter and cwd_filter not in str(item.get("cwd", "")).lower():
            continue
        key = f"{item.get('role', 'unknown')} / {item.get('model', 'unknown')}"
        for totals in (grouped[key], grand):
            totals["sessions"].add(sid)
            totals["turns"] += 1
            totals["timeouts"] += bool(item.get("timed_out"))
            for metric, increment in delta.items():
                totals[metric] += increment

    window_label = f"last {args.days} days" if args.days else "all time"
    if cwd_filter:
        window_label += f", cwd~'{args.cwd}'"
    print(f"=== CODEX USAGE STATS ({window_label}, usage deltas by session) ===")
    if not grand["turns"]:
        print("No calls in selected window.")
        return 0

    def describe(totals: dict[str, Any]) -> str:
        uncached = max(0, totals["input"] - totals["cached"])
        timeouts = f", timeouts={totals['timeouts']}" if totals["timeouts"] else ""
        return (
            f"sessions={len(totals['sessions'])} (turns={totals['turns']}{timeouts}) | "
            f"new_in={uncached:,} | cached_in={totals['cached']:,} | "
            f"out={totals['output']:,} (reasoning={totals['reasoning']:,})"
        )

    for key, totals in sorted(grouped.items()):
        print(f"- {key:28s}: {describe(totals)}")
    print(f"TOTAL: {describe(grand)}")
    return 0


def _emit_turn_output(
    *,
    role: str,
    model: str | None,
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
    if model is None:
        model = last_session_model(sid)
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
        cmd.extend(["-c", 'web_search="live"'])
    if args.ephemeral:
        cmd.append("--ephemeral")
    for img in args.image or []:
        cmd.extend(["-i", os.path.abspath(img)])
    for add_dir in args.add_dir or []:
        cmd.extend(["--add-dir", os.path.abspath(os.path.join(cwd, add_dir))])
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
        model=args.model,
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
    sandbox = preset["sandbox"]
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
            "-c",
            f'sandbox_mode="{sandbox}"',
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
