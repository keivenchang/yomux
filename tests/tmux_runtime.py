"""Selenium-free private tmux runtime and observable wait helpers for integration tests."""

from __future__ import annotations

from collections.abc import Callable, Iterable
from pathlib import Path
import os
import shutil
import subprocess
import sys
import threading
import time
from types import SimpleNamespace
import json
import shlex
import uuid

import pytest

from tests.helpers.fixture_tools import fixture_command
from tools.mockers.transcript import write_records
from tools.product_environment import apply_yomux_environment_assignments
from tools.product_environment import product_env
from tools.product_environment import product_env_names
from tools.infra.background_scheduler import pid_is_alive
from tools.infra.host_identity import process_start_identity, process_state
from tools.tmux.tmux_utils import PRODUCT_TMUX_SOCKET_ENV


TMUX_WAIT_INITIAL_POLL_SECONDS = 0.05
TMUX_WAIT_MAX_POLL_SECONDS = 0.4
TMUX_WAIT_FAST_ATTEMPTS = 4
TMUX_PROCESS_EXIT_TIMEOUT_SECONDS = 5.0
TMUX_PROCESS_EXIT_POLL_SECONDS = 0.01
_TMUX_PROCESS_EXIT_POLL = threading.Event()


def patch_isolated_product_environment(monkeypatch, assignments: dict[str, str]) -> None:
    """Own canonical settings, compatibility aliases, and provenance as one fixture change."""
    environment = dict(os.environ)
    apply_yomux_environment_assignments(environment, assignments)
    for name, value in environment.items():
        if os.environ.get(name) != value:
            monkeypatch.setenv(name, value)


def clear_isolated_product_environment(monkeypatch, *settings: str) -> None:
    """Clear every spelling of selected product settings in the active test environment."""
    for setting in settings:
        for name in product_env_names(setting):
            monkeypatch.delenv(name, raising=False)


def adaptive_tmux_poll_interval(attempt: int, *, initial: float = TMUX_WAIT_INITIAL_POLL_SECONDS, maximum: float = TMUX_WAIT_MAX_POLL_SECONDS, fast_attempts: int = TMUX_WAIT_FAST_ATTEMPTS) -> float:
    """Return a bounded fast-then-backoff interval for test-only tmux observations."""

    safe_initial = max(0.0, float(initial))
    safe_maximum = max(safe_initial, float(maximum))
    exponent = max(0, int(attempt) - max(0, int(fast_attempts)))
    return min(safe_maximum, safe_initial * (2**exponent))


def run_isolated_tmux(runtime, *args: str, timeout: float = 8, declared_socket: bool = False):
    tmux_args = ["-S", str(runtime.socket_path)] if declared_socket else runtime.tmux_args
    return subprocess.run(
        [runtime.tmux_binary, "-f", os.devnull, *tmux_args, *args],
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def write_codex_rollout(sessions: Path, name: str, start_cwd: Path, records: Iterable[dict], *, padding: bytes = b"") -> Path:
    """Write a Codex rollout transcript into ``sessions``, normally ``$HOME/.codex/sessions``.

    ``start_cwd`` is only the session header directory. Differ never treats it as a repository;
    repositories come from the paths the records touch.
    """
    sessions.mkdir(parents=True, exist_ok=True)
    transcript = sessions / f"rollout-{name}.jsonl"
    lines = [{"type": "session_meta", "payload": {"cwd": str(start_cwd)}}, *records]
    write_records(transcript, lines)
    if padding:
        with transcript.open("ab") as stream:
            stream.write(padding)
    return transcript


def codex_exec_record(command: str, workdir: Path) -> dict:
    """One Codex ``exec_command`` call as recorded in a rollout transcript."""
    return {"type": "response_item", "payload": {"type": "function_call", "name": "exec_command",
            "arguments": {"cmd": command, "workdir": str(workdir)}}}


def respawn_pane_with_codex_agent(runtime, target: str, cwd: Path, transcript: Path, *, timeout: float = 8) -> None:
    """Respawn ``target`` as an interactive shell whose child is a stand-in live Codex agent.

    The child's argv[0] is ``codex`` and it keeps ``transcript`` open, which is how the server
    finds a live Codex pane's transcript. The shell stays interactive for terminal input. Returns
    once the stand-in holds the transcript open, so the first Differ request already sees it.
    """
    ready = transcript.with_name(f".{transcript.name}.open")
    ready.unlink(missing_ok=True)
    holder = ("import pathlib, sys, time; handle = open(sys.argv[1], 'rb'); "
              "pathlib.Path(sys.argv[2]).touch(); time.sleep(10**9)")
    script = (f"(exec -a codex {shlex.quote(sys.executable)} -c {shlex.quote(holder)} "
              f"{shlex.quote(str(transcript))} {shlex.quote(str(ready))}) & exec bash --noprofile --norc")
    result = run_isolated_tmux(runtime, "respawn-pane", "-k", "-t", target, "-c", str(cwd), "bash", "--noprofile", "--norc", "-c", script)
    assert result.returncode == 0, result.stderr
    deadline = time.monotonic() + timeout
    attempt = 0
    while not ready.exists():
        remaining = deadline - time.monotonic()
        assert remaining > 0, f"stand-in Codex agent in {target} did not open {transcript}"
        _TMUX_PROCESS_EXIT_POLL.wait(min(adaptive_tmux_poll_interval(attempt), remaining))
        attempt += 1


def create_isolated_tmux_session(
    runtime,
    session: str,
    *,
    columns: int,
    rows: int,
    command: str,
    session_cwd: str | Path | None = None,
) -> None:
    """Create one fixture-owned session beneath the runtime's declared cwd."""

    owned_cwd = Path(session_cwd) if session_cwd is not None else runtime.session_cwd
    result = run_isolated_tmux(
        runtime,
        "new-session",
        "-d",
        "-s",
        session,
        "-x",
        str(columns),
        "-y",
        str(rows),
        "-c",
        str(owned_cwd),
        command,
        timeout=10,
    )
    if result.returncode != 0:
        raise AssertionError(f"isolated tmux session failed: {result.stderr or result.stdout}")


def capture_isolated_tmux_pane_identities(runtime) -> tuple[tuple[int, str], ...]:
    """Capture the exact live pane processes whose exit effects teardown must own."""

    result = run_isolated_tmux(
        runtime,
        "list-panes",
        "-a",
        "-F",
        "#{pane_pid}",
        timeout=5,
        declared_socket=True,
    )
    if result.returncode != 0:
        if not runtime.socket_path.exists() and "no server running" in str(result.stderr or "").lower():
            return ()
        raise AssertionError(f"isolated tmux pane inventory failed: {result.stderr or result.stdout}")
    captured = []
    for raw_pid in str(result.stdout or "").splitlines():
        try:
            pid = int(raw_pid.strip())
        except ValueError as error:
            raise AssertionError(f"isolated tmux returned an invalid pane PID: {raw_pid!r}") from error
        identity = process_start_identity(pid)
        if identity is None:
            if pid_is_alive(pid):
                raise AssertionError(f"cannot establish isolated tmux pane start identity for PID {pid}")
            continue
        captured.append((pid, identity))
    return tuple(captured)


def wait_for_isolated_tmux_pane_exit(
    identities: Iterable[tuple[int, str]],
    *,
    timeout: float = TMUX_PROCESS_EXIT_TIMEOUT_SECONDS,
    clock: Callable[[], float] = time.monotonic,
) -> None:
    """Wait until each captured pane process has completed its exact exit lifecycle."""

    expected = tuple(identities)
    deadline = clock() + max(0.0, float(timeout))
    while True:
        retained = []
        unavailable = []
        for pid, identity in expected:
            current_identity = process_start_identity(pid)
            if current_identity == identity:
                retained.append((pid, identity))
            elif current_identity is None and pid_is_alive(pid):
                if sys.platform == "darwin" and process_state(pid) == "Z":
                    # libproc stops exposing birth identity once an exited child is a zombie;
                    # the matching identity was already captured before fixture shutdown.
                    continue
                # Some platforms temporarily stop exposing process birth identity while the
                # process is exiting. Keep polling the exact PID; do not treat uncertainty as
                # proof of exit, and still fail if it remains alive at the deadline.
                unavailable.append((pid, identity))
        if not retained and not unavailable:
            return
        remaining = deadline - clock()
        if remaining <= 0:
            if unavailable:
                raise AssertionError(
                    f"cannot prove isolated tmux pane PID {unavailable[0][0]} exited because its start identity is unavailable"
                )
            raise AssertionError(f"isolated tmux retained pane process identities after kill-server: {tuple(retained)}")
        _TMUX_PROCESS_EXIT_POLL.wait(min(TMUX_PROCESS_EXIT_POLL_SECONDS, remaining))


def remove_isolated_tmux_socket_dir(socket_dir: Path) -> None:
    try:
        shutil.rmtree(socket_dir)
    except FileNotFoundError:
        return
    assert not socket_dir.exists(), f"isolated tmux socket directory remained after cleanup: {socket_dir}"


def capture_isolated_tmux_pane(runtime, session: str, timeout: float = 8, *, join_wrapped_lines: bool = False) -> str:
    args = ["capture-pane", "-p"]
    if join_wrapped_lines:
        args.append("-J")
    return run_isolated_tmux(runtime, *args, "-t", f"{session}:", timeout=timeout).stdout or ""


def wait_for_isolated_tmux_panes(
    runtime,
    sessions: Iterable[str],
    predicate: Callable[[dict[str, str]], bool],
    timeout: float = 20,
    poll_interval: float | None = None,
    *,
    join_wrapped_lines: bool = False,
    clock: Callable[[], float] = time.monotonic,
    sleeper: Callable[[float], object] = time.sleep,
) -> tuple[bool, dict[str, str]]:
    """Capture all requested panes once per pass until their observable state is ready.

    The default starts with four 50ms observations, then backs off to the historic 400ms cap.
    A fixed ``poll_interval`` remains available for tests whose elapsed cadence is itself relevant.
    """

    session_names = list(sessions)
    deadline = clock() + max(0.0, float(timeout))
    panes: dict[str, str] = {}
    attempt = 0
    while True:
        panes = {
            session: capture_isolated_tmux_pane(runtime, session, join_wrapped_lines=join_wrapped_lines)
            for session in session_names
        }
        if predicate(panes):
            return True, panes
        remaining = deadline - clock()
        if remaining <= 0:
            return False, panes
        delay = float(poll_interval) if poll_interval is not None else adaptive_tmux_poll_interval(attempt)
        sleeper(min(max(0.0, delay), remaining))
        attempt += 1


def start_isolated_tmux_runtime(
    monkeypatch,
    tmp_path: Path,
    session_count: int = 1,
    *,
    session_commands: dict[str, str] | None = None,
    columns: int = 120,
    rows: int = 36,
    session_cwd: str | Path | None = None,
):
    tmux_binary = shutil.which("tmux")
    if not tmux_binary:
        pytest.skip("tmux is not installed")
    socket_dir = Path(product_env("TEST_ROOT", "") or "") / "tmux" / f"e-{os.getpid()}-{uuid.uuid4().hex[:4]}"
    socket_dir.parent.mkdir(mode=0o700, exist_ok=True)
    socket_dir.mkdir(mode=0o700)
    socket_path = socket_dir / "s"
    commands = dict(session_commands or {})
    session_names = list(commands) if session_commands is not None else [f"yt-{os.getpid()}-{uuid.uuid4().hex[:10]}-{index + 1}" for index in range(session_count)]
    if not session_names:
        remove_isolated_tmux_socket_dir(socket_dir)
        raise ValueError("at least one isolated tmux session is required")
    monkeypatch.delenv("TMUX", raising=False)
    monkeypatch.delenv("TMUX_PANE", raising=False)
    patch_isolated_product_environment(monkeypatch, {"YOMUX_TMUX_SOCKET": str(socket_path)})
    monkeypatch.setenv("HISTFILE", os.devnull)
    owned_cwd = Path(session_cwd) if session_cwd is not None else tmp_path
    runtime = SimpleNamespace(tmux_binary=tmux_binary, tmux_args=["-S", str(socket_path)], socket_path=socket_path, socket_dir=socket_dir, sessions=session_names, session_cwd=owned_cwd, stopped=False)
    try:
        for session in session_names:
            command = commands.get(session)
            create_isolated_tmux_session(
                runtime,
                session,
                columns=columns,
                rows=rows,
                command=command if command is not None else "exec " + fixture_command("bash", "--noprofile", "--norc"),
            )
            if command is None:
                run_isolated_tmux(runtime, "send-keys", "-t", f"{session}:", f"printf 'isolated {session}\\n'", "Enter", timeout=5)
        return runtime
    except Exception:
        stop_isolated_tmux_runtime(runtime)
        raise


def start_isolated_default_tmux_runtime(monkeypatch, tmp_path: Path, session_count: int = 1, *, columns: int = 120, rows: int = 36):
    """Start fixture-owned tmux's default server without exposing the user's default server.

    ``TMUX_TMPDIR`` changes tmux's default socket directory. The watcher under
    test therefore invokes exactly ``tmux -C attach-session`` with neither an
    inline socket nor ``YOLOMUX_TMUX_SOCKET``, while every client remains under
    this fixture's private directory.
    """

    tmux_binary = shutil.which("tmux")
    if not tmux_binary:
        pytest.skip("tmux is not installed")
    socket_dir = Path(product_env("TEST_ROOT", "") or "") / "tmux" / f"d-{os.getpid()}-{uuid.uuid4().hex[:4]}"
    socket_dir.parent.mkdir(mode=0o700, exist_ok=True)
    socket_dir.mkdir(mode=0o700)
    session_names = [f"yt-{os.getpid()}-{uuid.uuid4().hex[:10]}-{index + 1}" for index in range(session_count)]
    clear_isolated_product_environment(monkeypatch, "TMUX_SOCKET")
    monkeypatch.delenv("TMUX", raising=False)
    monkeypatch.delenv("TMUX_PANE", raising=False)
    monkeypatch.setenv("TMUX_TMPDIR", str(socket_dir))
    monkeypatch.setenv("HISTFILE", os.devnull)
    socket_path = socket_dir / f"tmux-{os.getuid()}" / "default"
    runtime = SimpleNamespace(tmux_binary=tmux_binary, tmux_args=[], socket_path=socket_path, socket_dir=socket_dir, sessions=session_names, session_cwd=tmp_path, stopped=False)
    try:
        for session in session_names:
            create_isolated_tmux_session(
                runtime,
                session,
                columns=columns,
                rows=rows,
                command="exec " + fixture_command("bash", "--noprofile", "--norc"),
            )
        return runtime
    except Exception:
        stop_isolated_tmux_runtime(runtime)
        raise


def stop_isolated_tmux_runtime(runtime) -> None:
    if runtime is None:
        return
    if runtime.stopped:
        return
    # Finalizers can run after monkeypatch restores TMUX_TMPDIR, so cleanup must
    # name the fixture-owned socket instead of resolving a new ambient default.
    pane_identities = capture_isolated_tmux_pane_identities(runtime)
    result = run_isolated_tmux(runtime, "kill-server", timeout=5, declared_socket=True)
    if result.returncode != 0:
        server_absent = (
            not runtime.socket_path.exists()
            and "no server running" in str(result.stderr or "").lower()
        )
        assert server_absent, f"isolated tmux kill-server failed: {result.stderr or result.stdout}"
    wait_for_isolated_tmux_pane_exit(pane_identities)
    remove_isolated_tmux_socket_dir(runtime.socket_dir)
    runtime.stopped = True
