"""Run with python src/codex-runner.test.py from repo/mcp-server."""

import concurrent.futures
import contextlib
import importlib.util
import io
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import call, patch


SCRIPT = Path(__file__).resolve().parents[2] / "skills/codex-collab/scripts/codex_runner.py"
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("codex_runner", SCRIPT)
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


def process_alive(pid):
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.OpenProcess(0x100000, False, pid)  # SYNCHRONIZE
        if not handle:
            if ctypes.get_last_error() == 87:
                return False
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            return kernel.WaitForSingleObject(handle, 3000) == 258  # WAIT_TIMEOUT
        finally:
            kernel.CloseHandle(handle)
    state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True, check=False)
    return state.returncode == 0 and not state.stdout.strip().startswith("Z")


class RunnerTest(unittest.TestCase):
    def assert_tree_timeout(self, taskkill_failure=False):
        leaf = "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"
        child = (
            "import os,subprocess,sys,time; "
            f"leaf=subprocess.Popen([sys.executable,'-c',{leaf!r}]); "
            "print(os.getpid(),leaf.pid,flush=True); time.sleep(60)"
        )
        parent = (
            "import subprocess,sys,time; "
            f"subprocess.Popen([sys.executable,'-c',{child!r}]); time.sleep(60)"
        )
        simulate = patch.object(runner.subprocess, "run", return_value=subprocess.CompletedProcess(
            ["taskkill"], 1, "", "fixture denial",
        )) if taskkill_failure else contextlib.nullcontext()
        with simulate:
            rc, stdout, stderr, timeout = runner.run_codex_subprocess(
                [sys.executable, "-c", parent], os.getcwd(), os.environ.copy(), 2,
            )
        self.assertEqual((rc, timeout), (124, True))
        pids = [int(value) for value in stdout.split()]
        self.assertEqual(len(pids), 2)
        self.assertFalse(any(process_alive(pid) for pid in pids), f"Surviving descendant among {pids}")
        if taskkill_failure:
            self.assertIn("taskkill exited 1: fixture denial", stderr)
            self.assertIn("Windows Job Object terminated the process tree.", stderr)

    def test_C01_timeout_terminates_child_and_grandchild(self):
        self.assert_tree_timeout()

    @unittest.skipUnless(os.name == "nt", "Windows Job Object fallback")
    def test_C01_taskkill_failure_uses_job_and_reports_failure(self):
        self.assert_tree_timeout(taskkill_failure=True)

    def test_C01_interrupt_and_exception_terminate_live_descendants(self):
        original_wait = subprocess.Popen.wait
        for exception in (KeyboardInterrupt, RuntimeError):
            with self.subTest(exception=exception.__name__), tempfile.TemporaryDirectory() as scratch:
                pid_file = Path(scratch) / "tree.txt"
                child = (
                    "import os,pathlib,subprocess,sys,time; "
                    "leaf=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)']); "
                    f"pathlib.Path({str(pid_file)!r}).write_text(f'{{os.getpid()}} {{leaf.pid}}'); time.sleep(60)"
                )
                parent = (
                    "import subprocess,sys,time; "
                    f"subprocess.Popen([sys.executable,'-c',{child!r}]); time.sleep(60)"
                )
                pids = []

                def interrupted_wait(proc, timeout=None):
                    if timeout == 7:
                        deadline = time.monotonic() + 4
                        while len(pids) < 2 and time.monotonic() < deadline:
                            if pid_file.exists():
                                pids[:] = [int(part) for part in pid_file.read_text().split()]
                            if len(pids) < 2:
                                time.sleep(0.02)
                        self.assertEqual(len(pids), 2, "Fixture descendants never started")
                        raise exception("fixture interruption")
                    return original_wait(proc, timeout)

                with patch.object(subprocess.Popen, "wait", interrupted_wait), self.assertRaises(exception):
                    runner.run_codex_subprocess([sys.executable, "-c", parent], scratch, os.environ.copy(), 7)
                self.assertFalse(any(process_alive(pid) for pid in pids), f"Surviving descendants among {pids}")

    def test_C01_posix_escalates_group_signals_if_grace_period_is_interrupted(self):
        proc = subprocess.CompletedProcess([], 0)
        proc.pid = 123
        with (patch.object(runner.os, "getpgid", return_value=123, create=True) as getpgid,
              patch.object(runner.os, "killpg", create=True) as killpg,
              patch.object(runner.signal, "SIGKILL", 9, create=True),
              patch.object(runner.time, "sleep", side_effect=KeyboardInterrupt),
              self.assertRaises(KeyboardInterrupt)):
            runner._kill_process_tree(proc, None)
        getpgid.assert_called_once_with(123)
        self.assertEqual(killpg.call_args_list, [call(123, runner.signal.SIGTERM), call(123, 9)])

    @unittest.skipUnless(os.name == "nt", "Windows Job Object kill-on-close")
    def test_C01_success_waits_for_descendants_to_release_io(self):
        parent = (
            "import subprocess,sys; "
            "leaf=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)']); print(leaf.pid)"
        )
        with patch.object(runner, "_kill_process_tree", side_effect=AssertionError("Unexpected explicit termination")):
            rc, stdout, stderr, timed_out = runner.run_codex_subprocess(
                [sys.executable, "-c", parent], os.getcwd(), os.environ.copy(), 5,
            )
        self.assertEqual((rc, timed_out), (0, False), stderr)
        self.assertFalse(process_alive(int(stdout.strip())))

    @unittest.skipUnless(os.name == "nt", "Windows Job Object kill-on-close")
    def test_C01_job_handle_close_alone_terminates_descendants(self):
        parent = (
            "import subprocess,sys,time; "
            "leaf=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)']); "
            "print(leaf.pid,flush=True); time.sleep(60)"
        )
        job = runner._WindowsJob()
        try:
            proc = subprocess.Popen([sys.executable, "-c", parent], stdout=subprocess.PIPE, text=True,
                                    creationflags=runner.CREATE_SUSPENDED)
        except BaseException:
            job.close()
            raise
        with proc:
            try:
                job.start(proc)
                leaf_pid = int(proc.stdout.readline())
                self.assertTrue(process_alive(leaf_pid))
            finally:
                if not job.assigned:
                    proc.kill()
                job.close()
                proc.wait(timeout=5)
        self.assertFalse(process_alive(leaf_pid))

    def assert_cli_help_syntax(self, command, heading):
        # --help checks argument parsing only. It does not evaluate configuration or execute a turn.
        checked = subprocess.run([*command, "--help"], capture_output=True, text=True,
                                 encoding="utf-8", errors="replace", timeout=15)
        self.assertEqual(checked.returncode, 0, checked.stderr)
        self.assertIn(heading, checked.stdout)

    def test_C02_C05_search_override_and_add_dir_argv(self):
        exe = runner.find_codex_exe()
        lean = ["--ignore-user-config", *(["-c", 'windows.sandbox="unelevated"'] if os.name == "nt" else [])]
        with tempfile.TemporaryDirectory() as scratch:
            cwd = Path(scratch) / "project"
            cwd.mkdir()
            absolute = Path(scratch) / "absolute"
            args = runner.build_parser().parse_args([
                "run", "--role", "plan", "--cd", str(cwd), "--prompt", "test",
                "--search", "--add-dir", "../relative", "--add-dir", str(absolute),
            ])
            with (patch.object(runner, "find_codex_exe", return_value=exe),
                  patch.object(runner, "run_codex_subprocess", return_value=(0, "", "", False)) as run,
                  contextlib.redirect_stdout(io.StringIO())):
                self.assertEqual(runner.cmd_run(args), 0)
            command = run.call_args.args[0]
            self.assertEqual(run.call_args.kwargs["cwd"], str(cwd))
            out_path = Path(command[command.index("-o") + 1])
            self.assertRegex(out_path.name, r"^codex_out_.+\.md$")
            self.assertEqual(command, [
                exe, "exec", *lean, "-m", "gpt-6.2-astra", "-c", 'model_reasoning_effort="high"',
                "-c", 'service_tier="default"', "-s", "read-only", "-C", str(cwd), "--skip-git-repo-check",
                "--json", "-o", str(out_path), "-c", 'web_search="live"',
                "--add-dir", str(Path(scratch) / "relative"), "--add-dir", str(absolute), "-",
            ])
            self.assert_cli_help_syntax(command, "Run Codex non-interactively")

    def test_P1_5_review_argv_and_output_match_ledger_with_and_without_user_config(self):
        exe = runner.find_codex_exe()
        self.assert_cli_help_syntax([exe, "review", "-c", 'sandbox_mode="read-only"'], "Run a code review")
        lean = ["--ignore-user-config", *(["-c", 'windows.sandbox="unelevated"'] if os.name == "nt" else [])]
        start = json.dumps({"type": "thread.started", "thread_id": "review-session"})
        with tempfile.TemporaryDirectory() as scratch:
            ledger = Path(scratch) / "ledger.jsonl"
            for flags, expected_lean in [([], lean), (["--with-user-config"], [])]:
                with self.subTest(flags=flags):
                    args = runner.build_parser().parse_args(["review", "--cd", scratch, "--base", "main", *flags])
                    with (patch.object(runner, "find_codex_exe", return_value=exe),
                          patch.object(runner, "SESSIONS_LOG", ledger),
                          patch.object(runner, "run_codex_subprocess", return_value=(0, start, "", False)) as run,
                          contextlib.redirect_stdout(io.StringIO()) as out):
                        self.assertEqual(runner.cmd_review(args), 0)
                    run.assert_called_once()
                    command = run.call_args.args[0]
                    out_path = command[command.index("-o") + 1]
                    self.assertEqual(command, [
                        exe, "exec", "review", *expected_lean, "-m", "gpt-6.2-sol", "-c",
                        'model_reasoning_effort="high"', "-c", 'service_tier="default"', "-c",
                        'sandbox_mode="read-only"', "--json", "-o", out_path, "--ephemeral", "--base", "main",
                    ])
                    self.assert_cli_help_syntax(command, "Run a code review")
                    result = json.loads(out.getvalue().splitlines()[1])
                    saved = json.loads(ledger.read_text(encoding="utf-8").splitlines()[-1])
                    for key, value in [("sandbox", "read-only"), ("model", "gpt-6.2-sol"), ("effort", "high")]:
                        self.assertEqual((result[key], saved[key]), (value, value))

    @unittest.skipUnless(os.name == "nt", "Windows candidate layout")
    def test_P1_6_native_candidate_order_and_version_probe_before_task(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            override = root / "override.exe"
            wrapper = root / "codex.cmd"
            direct = root / "path" / "codex.exe"
            npm = root / "npm" / "node_modules" / "@openai" / "codex-win32-x64" / "vendor" / "x86_64-pc-windows-msvc" / "bin" / "codex.exe"
            store = root / "store" / "codex.exe"
            for file in (override, wrapper, direct, npm, store):
                file.parent.mkdir(parents=True, exist_ok=True)
                file.touch()
            candidates = [str(file) for file in (override, direct, npm, store)]
            probes = []

            def version(command, **kwargs):
                probes.append(command)
                self.assertGreater(kwargs["timeout"], 0)
                if command[0] == str(override):
                    raise subprocess.TimeoutExpired(command, kwargs["timeout"])
                if command[0] == str(direct):
                    return subprocess.CompletedProcess(command, 1)
                kwargs["stdout"].write(b"codex-cli 1.2.3\n")
                return subprocess.CompletedProcess(command, 0)

            with (patch.dict(os.environ, {"CODEX_EXE": str(override), "CODEX_CLI_PATH": str(wrapper),
                                          "PATH": str(direct.parent), "npm_config_prefix": str(root / "npm")}),
                  patch.object(runner.platform, "machine", return_value="AMD64"),
                  patch.object(runner, "_windows_store_candidates", return_value=[str(store)]),
                  patch.object(runner.subprocess, "run", side_effect=version),
                  patch.object(runner, "run_codex_subprocess", return_value=(0, "", "", False)) as run,
                  contextlib.redirect_stdout(io.StringIO()) as out):
                self.assertEqual(list(runner.find_codex_candidates())[:4], candidates)
                self.assertEqual(runner.cmd_doctor(runner.build_parser().parse_args(["doctor"])), 0)
                self.assertIn(f"codex_exe: {npm}", out.getvalue())
                self.assertEqual(probes, [[file, "--version"] for file in candidates[:3]])
                probes.clear()
                args = runner.build_parser().parse_args(["run", "--role", "plan", "--cd", scratch, "--prompt", "once"])
                self.assertEqual(runner.cmd_run(args), 0)
                self.assertEqual(probes, [[file, "--version"] for file in candidates[:3]])
                run.assert_called_once()
                self.assertEqual(run.call_args.args[0][0], str(npm))

    def test_C03_out_of_order_ledger_window_and_model_changes(self):
        now = datetime.now(timezone.utc)

        def record(hours_ago, model, counters, cwd="project", timed_out=False):
            keys = ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens"]
            return {"ts": (now - timedelta(hours=hours_ago)).isoformat(), "session_id": "same",
                    "role": "resume", "model": model, "cwd": cwd, "timed_out": timed_out,
                    "usage": dict(zip(keys, counters)) if counters else None}

        records = [
            record(1, "B", (180, 60, 44, 11)), record(48, "A", (100, 20, 20, 5), "other"),
            record(3, "A", (150, 35, 35, 8)), record(2, "B", None, timed_out=True),
            record(-1, "C", (190, 60, 50, 12)),
        ]
        with tempfile.TemporaryDirectory() as scratch:
            ledger = Path(scratch) / "sessions.jsonl"
            ledger.write_text("\n".join(map(json.dumps, records)), encoding="utf-8")
            args = runner.build_parser().parse_args(["stats", "--days", "1", "--cwd", "project"])
            with patch.object(runner, "SESSIONS_LOG", ledger), contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(runner.cmd_stats(args), 0)
        self.assertRegex(out.getvalue(), r"resume / A\s+: sessions=1 \(turns=1\) \| new_in=35 \| cached_in=15 \| out=15 \(reasoning=3\)")
        self.assertRegex(out.getvalue(), r"resume / B\s+: sessions=1 \(turns=2, timeouts=1\) \| new_in=5 \| cached_in=25 \| out=9 \(reasoning=3\)")
        self.assertNotIn("resume / C", out.getvalue())
        self.assertIn("TOTAL: sessions=1 (turns=3, timeouts=1) | new_in=40 | cached_in=40 | out=24 (reasoning=6)", out.getvalue())

    def test_C03_zero_missing_and_lower_ledger_samples_keep_the_high_water_mark(self):
        now = datetime.now(timezone.utc)
        samples = [
            {"input_tokens": 100, "output_tokens": 30}, {"input_tokens": 0}, None,
            {"input_tokens": 80, "output_tokens": 0}, {"input_tokens": 120, "output_tokens": 39},
        ]
        with tempfile.TemporaryDirectory() as scratch:
            ledger = Path(scratch) / "sessions.jsonl"
            ledger.write_text("\n".join(json.dumps({
                "session_id": "same", "role": "resume", "model": "test", "usage": sample,
                "ts": (now - timedelta(hours=48 if i == 0 else 10 - i)).isoformat(),
            }) for i, sample in enumerate(samples)), encoding="utf-8")
            with patch.object(runner, "SESSIONS_LOG", ledger):
                for flags, turns, totals in [([], 5, "120 | cached_in=0 | out=39"),
                                             (["--days", "1"], 4, "20 | cached_in=0 | out=9")]:
                    args = runner.build_parser().parse_args(["stats", *flags])
                    with contextlib.redirect_stdout(io.StringIO()) as out:
                        self.assertEqual(runner.cmd_stats(args), 0)
                    self.assertIn(f"TOTAL: sessions=1 (turns={turns}) | new_in={totals} ", out.getvalue())

    def test_resume_uses_latest_valid_model_for_session_and_last(self):
        now = datetime.now(timezone.utc)
        records = [(2, "same", "newer"), (3, "same", "older"), (1, "same", "(inherited)"), (0, "other", "other-model")]
        with tempfile.TemporaryDirectory() as scratch:
            ledger = Path(scratch) / "sessions.jsonl"
            for flags, model in [(["--session", "same"], "newer"), (["--last"], "newer"),
                                 (["--session", "same", "--model", "override"], "override")]:
                ledger.write_text("\n".join(json.dumps({
                    "session_id": sid, "model": value, "ts": (now - timedelta(hours=hours)).isoformat(),
                }) for hours, sid, value in records) + "\n", encoding="utf-8")
                args = runner.build_parser().parse_args(["resume", *flags, "--cd", scratch,
                                                         "--prompt", "continue", "--sandbox", "read-only"])
                start = json.dumps({"type": "thread.started", "thread_id": "same"}) if "--last" in flags else ""
                with (patch.object(runner, "SESSIONS_LOG", ledger),
                      patch.object(runner, "run_codex_subprocess", return_value=(0, start, "", False)) as run,
                      contextlib.redirect_stdout(io.StringIO()) as out):
                    self.assertEqual(runner.cmd_resume(args), 0)
                self.assertEqual(json.loads(out.getvalue().splitlines()[1])["model"], model)
                saved = json.loads(ledger.read_text(encoding="utf-8").splitlines()[-1])
                self.assertEqual((saved["session_id"], saved["model"]), ("same", model))
                self.assertEqual("-m" in run.call_args.args[0], "--model" in flags)

    def test_file_change_only_records_completed_patches(self):
        packets = [
            {"type": "item.completed", "item": {"type": "file_change", "status": status,
             "changes": [{"path": f"{status}.txt"}]}}
            for status in ("failed", "declined", "in_progress", None, "completed")
        ]
        parsed = runner.parse_jsonl_events("\n".join(map(json.dumps, packets)))
        self.assertEqual(parsed["touched_files"], ["completed.txt"])

    def test_C04_concurrent_log_names_and_retention(self):
        with tempfile.TemporaryDirectory() as scratch, patch.object(runner, "DIAG_LOG_DIR", Path(scratch)):
            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
                logs = list(pool.map(lambda i: runner.save_diag_log("test", f"stdout {i}", ""), range(12)))
            self.assertEqual(len(set(logs)), 12)
            for i, file in enumerate(logs):
                self.assertIn(f"stdout {i}\n", Path(file).read_text(encoding="utf-8"))
            for i in range(20):
                runner.save_diag_log("new", str(i), "")
            self.assertEqual(len(list(Path(scratch).glob("*.log"))), 20)
            self.assertFalse(list(Path(scratch).glob("test_*.log")))


if __name__ == "__main__":
    unittest.main(verbosity=2)
