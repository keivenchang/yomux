#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Fast local check runner for YOmux.

The default run starts independent lanes in parallel so agents and humans do not
serialize py_compile, static checks, Node checks, full pytest, and whitespace
checks by hand. Use --serial when debugging order or when interleaved process
load makes a failure hard to read. Focused pytest lanes are available with
--lane. Defaults select Go/backend drivers, frontend, and required tooling; all tests drive current Go behavior or developer tools.

Development runs record host pressure without refusing functional tests. Use
--certify to add the exclusive latency-certification phase, or --certification-only
to run it alone. Only explicit certification qualifies the host against the
declared resource envelope and exits 4 with NOT CERTIFIABLE when it cannot
measure the fixed latency budgets.

Usage:
  python3 tools/check.py
   python3 tools/check.py --serial
   python3 tools/check.py --serial-lanes
  python3 tools/check.py --lane pytest-boot
  python3 tools/check.py --certification-only
  python3 tools/check.py --no-tool-guard

Exit codes:
  0   every selected lane passed; any requested certification also certified
  1   a lane failed, or a certification unit breached its fixed ceiling
  2   usage error
  3   another expensive check or worktree writer owns this checkout
  4   NOT CERTIFIABLE - the host was unqualified, owned processes did not
      retire, or a certification unit did not actually run
  130 interrupted
"""

from __future__ import annotations

import argparse
import concurrent.futures
from contextlib import ExitStack, contextmanager
import fcntl
import hashlib
import importlib.util
import json
import math
import os
import platform
import re
import resource
import shlex
import signal
import shutil
import subprocess
import sys
import threading
import time
import uuid
import xml.etree.ElementTree as ElementTree
from dataclasses import dataclass
from dataclasses import replace
from pathlib import Path
from pathlib import PurePosixPath
from typing import Callable, Final

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
sys.dont_write_bytecode = True

from tools.product_environment import product_env, product_env_name
from tools.browser_runtime import BrowserExecutables, BrowserUnavailable, admit_browser_environment, resolve_browser_executables
from tools.instance_isolation import resolved_product_path
from tools.instance_isolation import apply_yomux_environment_assignments
from tools.instance_isolation import clear_yomux_environment_assignments
from tools.instance_isolation import normalize_yomux_environment
from tools.instance_isolation import resolved_state_dir
from tools.instance_isolation import validate_product_root_environment
from tools.instance_isolation import YomuxRootError
from tools.tool_guard import host_expensive_tool_lock_path


def default_tool_lock_path() -> Path:
    return host_expensive_tool_lock_path(os.environ)


try:
    validate_product_root_environment(os.environ)
    DEFAULT_TOOL_LOCK_PATH = default_tool_lock_path()
except YomuxRootError as error:
    if __name__ == "__main__":
        print(f"CHECK REFUSED: {error}", file=sys.stderr, flush=True)
        raise SystemExit(2)
    raise

# tests/latency_calibration.py is the sole owner of host qualification, the declared reference
# envelopes and the fixed-ceiling verdict. The phase runner and the certification units read the
# same module so a threshold cannot drift between the gate and the test that it admits.
from tests import latency_calibration
from tests.browser_helpers.webdriver_lease import process_start_key
from tools import docker_image
from tools import bazel_execution_contract
from tools import static_build
from tools.infra.atomic_file import atomic_write_text
from tools.infra.background_scheduler import pid_is_alive
# Reuse the repo's existing ANSI owner rather than growing a second copy in the
# gate. It sits here, below `validate_product_root_environment`, because that
# gate is what establishes the environment; importing the product/TUI chain
# above it would claim safety before the check that is meant to prove it.
from tools.tmux.agent_tui import strip_ansi_sgr
from tools.filesystem.io_ops import read_json_file
from tools.product_version import YOMUX_VERSION
from tools.infra import worktree_writer
from tools.test_catalog import MOCK_TRANSCRIPT_FILES  # noqa: F401 - check-runner compatibility export
from tools.test_catalog import NODE_LAYOUT_FILES
from tools.test_catalog import PYTEST_PHASE_FILES  # noqa: F401 - check-runner compatibility export
from tools.test_catalog import pytest_files
from tools.test_plan import LANE_SPECS
from tools.test_plan import CHECK_LANE_ENV
from tools.test_plan import BAZEL_GO_BROWSER_TESTS
from tools.test_plan import STEP_PHASES
from tools.test_plan import StepId
from tools.test_plan import HOST_ONLY_STEPS
from tools.python_sources import developer_python_files
from tools.test_plan import resolved_lane_step_ids
from tools.test_plan import lane_spec
from tools.test_plan import validate_lane_specs
from tools.tool_guard import TOOL_LOCK_OWNER_ENV
from tools.tool_guard import tool_lock_owner_marker
from tools.tool_guard import terminate_process_group
from tools.infra.inotify_capacity import InotifyCapacityVerdict
from tools.infra.inotify_capacity import inotify_capacity_verdict
TOOL_GUARD_STATE_STALE_SECONDS = 30.0
EXPENSIVE_TOOL_LANES = frozenset({"node-layout", "bazel-go", "pytest", "pytest-boot", "pytest-browser", "pytest-e2e", "pytest-gate-serial"})

EXIT_LANE_FAILED = 1
EXIT_USAGE = 2
EXIT_REFUSED = 3
EXIT_NOT_CERTIFIABLE = 4

# The exclusive phase's units. Each is a user-visible wall-latency claim that a parallel lane
# cannot measure: an oversubscribed renderer or a contended disk reports the machine. Every unit
# qualifies its host through the one owner in tests/latency_calibration.py, the same one this
# runner uses for preflight and postflight, so order no longer has to compensate for a private
# decaying estimator inside a unit.
#
# The last entry is the phase's own negative control: it proves the qualifier still separates a
# quiet host from a loaded one on this box. It runs last because it deliberately loads the host.
CERTIFICATION_NODE_IDS = (
    "tests/test_browser_finder.py::test_finder_saved_restore_latency_certification",
    "tests/test_browser_differ_history.py::test_differ_history_latency_certification",
    "tests/test_gate_tmux.py::test_go_activation_certification_meets_highlight_paint_and_echo_budgets",
    "tests/test_gate_interaction.py::test_i3a_certification_drag_preview_holds_the_fixed_ceiling",
    "tests/test_gate_interaction.py::test_i3b_certification_dockview_load_layout_holds_the_fixed_ceiling",
    "tests/test_gate_interaction.py::test_i3c_certification_terminal_navigation_ack_holds_the_fixed_ceiling",
    "tests/test_gate_interaction.py::test_i3_calibration_probe_moves_under_independent_browser_pressure",
    "tests/test_check_runner.py::test_certification_host_qualifier_refuses_a_genuinely_loaded_host",
)
CERTIFICATION_JUNIT_NAME = "certification-junit.xml"
# A join, not a settle wait: the phase blocks until every process this gate started has exited,
# then measures once. It never waits for the machine to become quiet.
RETIREMENT_DEADLINE_SECONDS = 30.0
RETIREMENT_POLL_SECONDS = 0.2
LANE_OUTPUT_FREE_SPACE_RESERVE_BYTES = 1024 * 1024 * 1024
LANE_OUTPUT_FAILURE_DETAIL_CHARS = 256
LANE_OUTPUT_WRITE_LOCK = threading.Lock()
# The child test tools have their own class-specific pytest ceilings, but the gate itself must not
# wait forever when a launcher exits while a descendant retains stdout/stderr. This is deliberately
# much larger than any normal focused lane and is only the final process-lifecycle safety net.
LANE_STEP_TIMEOUT_SECONDS = 1800.0
LANE_STEP_TERMINATE_GRACE_SECONDS = 10.0
LANE_STEP_TIMEOUT_RETURN_CODE = 124

# One token minted per gate run and exported so docker/run-tests.sh stamps every container this run
# starts with `--label CONTAINER_OWNER_LABEL=<token>`. The retirement probe then filters on that
# exact label instead of the image ancestor, so a foreign agent's container built from the identical
# test image is never mistaken for one this run owns and never blocks - or falsely clears - our
# certification. Image-wide discovery is the fallback only when no run owns the gate.
CHECK_RUN_TOKEN_ENV = product_env_name('CHECK_RUN_TOKEN')
CONTAINER_OWNER_LABEL = "yolomux.check.run"


class ToolGuardBusy(RuntimeError):
    pass


@dataclass(frozen=True)
class Step:
    label: str
    args: list[str]
    # Extra environment for this step only. The certification units are admitted by env flag and
    # docker/run-tests.sh forwards a fixed allowlist, so the names here must appear in it.
    env: tuple[tuple[str, str], ...] = ()


@dataclass(frozen=True)
class Lane:
    name: str
    label: str
    steps: tuple[Step, ...]
    default: bool = False
    run_last: bool = False


@dataclass(frozen=True)
class BrowserCapabilityDiagnostic:
    available: bool
    component: str
    detail: str
    execution: tuple[dict[str, object], ...] = ()
    # Native admission carries the exact pair into child lanes; container paths stay scoped there.
    browser_tools: BrowserExecutables | None = None

    def refusal_text(self) -> str:
        return f"BROWSER PREFLIGHT FAILED [{self.component}]: {self.detail}"

    def json_text(self) -> str:
        return json.dumps(
            {
                "available": self.available,
                "execution": self.execution,
                "component": self.component,
                "detail": self.detail,
            },
            sort_keys=True,
        )


@dataclass(frozen=True)
class LaneResult:
    name: str
    label: str
    ok: bool
    seconds: float
    output: str
    steps: tuple["StepResult", ...] = ()
    output_artifact: "LaneOutputArtifact | None" = None
    output_retention_failure: "LaneOutputRetentionFailure | None" = None
    failed_nodes: "FailedNodes | None" = None


@dataclass(frozen=True)
class LaneOutputArtifact:
    """One complete retained lane transcript, referenced rather than embedded in JSON."""

    path: str
    sha256: str
    bytes: int


@dataclass(frozen=True)
class FailedNodes:
    """Which pytest node IDs a failed lane reported, or a bounded reason none are available.

    A failed lane that yields nothing must say so explicitly. Reporting an empty
    list would be indistinguishable from a lane that failed with zero failed
    tests, which is exactly the ambiguity that made the retained gate outputs
    unusable for measuring a real in-gate denominator.
    """

    node_ids: tuple[str, ...] = ()
    total: int = 0
    truncated: bool = False
    oversize_dropped: int = 0
    # Summary rows that named a failure the run's own duration table did not
    # publish. Never silently dropped: an unexplained row is reported as a count
    # so a consumer can see the evidence is incomplete.
    unresolved_rows: int = 0
    unavailable: str = ""


@dataclass(frozen=True)
class LaneOutputRetentionFailure:
    """Bounded evidence that a completed lane transcript could not be retained."""

    reason: str
    error_type: str
    detail: str
    attempted_bytes: int
    free_bytes: int | None
    reserve_bytes: int


class LaneOutputRetentionError(RuntimeError):
    def __init__(self, failure: LaneOutputRetentionFailure):
        super().__init__(failure.detail)
        self.failure = failure


@dataclass(frozen=True)
class StepResult:
    """One completed command within a check lane."""

    label: str
    command: str
    seconds: float
    returncode: int
    test_durations: tuple[dict[str, object], ...] = ()


def py_compile_files() -> list[str]:
    return [
        "tools/tmux_wall.py",
        "tools/auto_approve_tmux.py",
        "tools/yostats_active_browser_window.py",
        *(str(path.relative_to(REPO_ROOT)) for path in developer_python_files(REPO_ROOT)),
    ]


def check_cpu_percent(cpu_percent: int | None = None) -> int:
    """Fraction of host CPUs test lanes may claim, 1-100.

    Precedence: explicit --cpu-percent, then YOMUX_CHECK_CPU_PERCENT or its
    legacy YOLOMUX_CHECK_CPU_PERCENT name, then
    full schedulable CPU capacity. An explicit override may reduce the worker
    budget, but development does not reserve a fraction of the host by default.
    """
    raw = str(cpu_percent) if cpu_percent is not None else product_env('CHECK_CPU_PERCENT', "", environ=os.environ).strip()
    if raw:
        if not raw.isdigit() or not 1 <= int(raw) <= 100:
            raise ValueError("CPU percent must be an integer 1-100")
        return int(raw)
    return 100


def schedulable_cpu_count() -> int:
    """Return CPUs this process may schedule on, falling back to host visibility."""

    logical = max(1, os.cpu_count() or 1)
    try:
        return max(1, len(os.sched_getaffinity(0)))
    except (AttributeError, OSError):
        return logical


def concurrent_test_cpu_budget(cpu_percent: int | None = None) -> int:
    """Return one CPU budget shared by the concurrently scheduled test lanes."""

    return max(1, (schedulable_cpu_count() * check_cpu_percent(cpu_percent)) // 100)


def schedulable_memory_bytes() -> int:
    """Return the host or container memory ceiling available to test lanes."""

    for path in (Path("/sys/fs/cgroup/memory.max"), Path("/sys/fs/cgroup/memory/memory.limit_in_bytes")):
        try:
            raw = path.read_text(encoding="ascii").strip()
        except OSError:
            continue
        if raw == "max":
            continue
        try:
            limit = int(raw)
        except ValueError:
            continue
        if 0 < limit < (1 << 60):
            return limit
    try:
        for line in Path("/proc/meminfo").read_text(encoding="ascii").splitlines():
            if line.startswith("MemTotal:"):
                return int(line.split()[1]) * 1024
    except (OSError, ValueError, IndexError):
        pass
    return int(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES"))


def concurrent_test_worker_slots(*, serial: bool = False, cpu_percent: int | None = None, phase: str | None = None) -> int:
    """Count the maximum concurrent worker/memory slots for one scheduling phase."""

    if serial:
        return 1
    nonbrowser_workers, _browser_workers, e2e_workers = map(int, pytest_worker_counts(cpu_percent=cpu_percent))
    phase_one = int(bazel_job_count(cpu_percent=cpu_percent)) + nonbrowser_workers + e2e_workers + 1
    browser_phase = int(pytest_browser_phase_worker_count(cpu_percent=cpu_percent)) + 2
    if phase == "phase-one":
        return phase_one
    if phase == "browser":
        return browser_phase
    if phase == "browser-serial":
        return 1
    if phase is not None:
        raise ValueError(f"unknown check worker phase: {phase}")
    return max(phase_one, browser_phase)


def bazel_memory_limit_mb(*, serial: bool = False, cpu_percent: int | None = None) -> str:
    """Give Bazel its CPU-proportional share of an 80% memory budget."""

    override = product_env('BAZEL_MEMORY_MB', "", environ=os.environ).strip()
    if override:
        if not override.isdigit() or int(override) < 1024:
            raise ValueError("YOMUX_BAZEL_MEMORY_MB must be an integer of at least 1024")
        return override
    bazel_jobs = int(bazel_job_count(serial=serial, cpu_percent=cpu_percent))
    memory_budget = schedulable_memory_bytes() * 80 // 100
    total_slots = concurrent_test_worker_slots(serial=serial, cpu_percent=cpu_percent, phase="phase-one")
    return str(max(1024, memory_budget * min(total_slots, bazel_jobs) // total_slots // (1024 * 1024)))


def pytest_memory_limit_mb(workers: int, *, serial: bool = False, cpu_percent: int | None = None, phase: str | None = None) -> str:
    """Give one pytest container its CPU-proportional share of the memory budget."""

    override = product_env('TEST_MEMORY_MB', "", environ=os.environ).strip()
    if override:
        if not override.isdigit() or int(override) < 1024:
            raise ValueError("YOMUX_TEST_MEMORY_MB must be an integer of at least 1024")
        return override
    memory_budget = schedulable_memory_bytes() * 80 // 100
    total_slots = concurrent_test_worker_slots(serial=serial, cpu_percent=cpu_percent, phase=phase)
    return str(max(1024, memory_budget * min(total_slots, max(1, workers)) // total_slots // (1024 * 1024)))


def pytest_cpu_limit(workers: int, *, per_worker: int = 1, minimum: int = 1) -> str:
    """Reserve CPU for each pytest worker's browser and fixture-server processes."""

    return str(max(minimum, workers * per_worker))


def pytest_cpu_limits(workers: tuple[str, str, str]) -> tuple[str, str, str]:
    nonbrowser, browser, e2e = map(int, workers)
    return pytest_cpu_limit(nonbrowser), pytest_cpu_limit(browser, per_worker=2), pytest_cpu_limit(e2e, per_worker=2)


def split_pytest_worker_budget(budget: int) -> tuple[str, str, str]:
    nonbrowser = max(1, budget // 2)
    browser = max(1, budget // 3)
    e2e = max(1, budget - nonbrowser - browser)
    return str(nonbrowser), str(browser), str(e2e)


def pytest_worker_override() -> tuple[str, str, str] | None:
    """Parse the explicit pytest worker override shared with Bazel budgeting."""

    override = product_env('PYTEST_WORKERS', "", environ=os.environ).strip()
    if not override:
        return None
    parts = [part.strip() for part in override.split(",")]
    if len(parts) == 1 and parts[0].isdigit() and int(parts[0]) > 0:
        return parts[0], parts[0], parts[0]
    if len(parts) == 3 and all(part.isdigit() and int(part) > 0 for part in parts):
        return parts[0], parts[1], parts[2]
    raise ValueError("YOMUX_PYTEST_WORKERS must be N or nonbrowser,browser,e2e")


def bazel_jobs_override() -> str | None:
    """Parse the explicit Bazel jobs override shared with pytest budgeting."""

    override = product_env('BAZEL_JOBS', "", environ=os.environ).strip()
    if not override:
        return None
    if not override.isdigit() or int(override) < 1:
        raise ValueError("YOMUX_BAZEL_JOBS must be a positive integer")
    return override


def default_pytest_cpu_budget(total_budget: int, *, bazel_jobs: str | None = None) -> int:
    """Split phase-one capacity, while preserving all explicit worker overrides.

    The non-browser and E2E pools plus the boot smoke retain at least one worker.
    If an explicit Bazel override leaves fewer CPUs than those phase-one minima
    require, it wins and the resulting workload may exceed the default budget.
    """

    if bazel_jobs is not None:
        remaining = total_budget - int(bazel_jobs)
        budget = max(3, remaining)
        # Browser workers run after Bazel retires. Phase one contains non-browser,
        # E2E, and the boot smoke's browser/fixture-server pair.
        while budget > 3 and phase_one_pytest_cpu_quota(split_pytest_worker_budget(budget)) > remaining:
            budget -= 1
        return budget
    return max(3, total_budget // 2)


def pytest_worker_counts(*, serial: bool = False, cpu_percent: int | None = None) -> tuple[str, str, str]:
    """Divide pytest's share of the aggregate CPU budget across concurrent pools."""
    if serial:
        return "1", "1", "1"
    override = pytest_worker_override()
    if override is not None:
        return override
    total_budget = concurrent_test_cpu_budget(cpu_percent)
    bazel_jobs = bazel_jobs_override()
    budget = default_pytest_cpu_budget(total_budget, bazel_jobs=bazel_jobs)
    # These pools run concurrently. Keep the established 1/2, 1/3, remainder
    # split inside pytest's share so every phase retains workers.
    return split_pytest_worker_budget(budget)


def phase_one_pytest_cpu_quota(workers: tuple[str, str, str]) -> int:
    """CPU quota for the concurrently scheduled Python pools and boot smoke."""

    nonbrowser, _browser, e2e = map(int, workers)
    return nonbrowser + 2 * e2e + 2


# CPU tenths one main-suite browser worker (Chromium plus its fixture server) is planned at. Workers
# mostly wait on pages, saves and servers: on 32 CPUs, 14 workers used about 145 CPU-minutes over a
# 11.9-minute suite (about 0.9 CPU each). Planning 1.4 CPUs gives 20 workers there, which measured
# 10.1 minutes with every case passing; 24 workers gained only 0.3 minutes more.
BROWSER_WORKER_CPU_TENTHS = 14


def pytest_browser_phase_cpu_quota(*, cpu_percent: int | None = None) -> int:
    """CPUs for the main browser suite; the URL and golden phases beside it keep two each."""

    return max(2, concurrent_test_cpu_budget(cpu_percent) - 4)


def pytest_browser_phase_worker_count(*, serial: bool = False, cpu_percent: int | None = None) -> str:
    """Allocate browser workers after phase-one lanes have retired."""

    if serial:
        return "1"
    override = pytest_worker_override()
    if override is not None:
        cpu_workers = int(override[1])
    else:
        cpu_workers = max(1, pytest_browser_phase_cpu_quota(cpu_percent=cpu_percent) * 10 // BROWSER_WORKER_CPU_TENTHS)
    memory_slots = schedulable_memory_bytes() * 80 // 100 // (1024 * 1024 * 1024)
    available_workers = memory_slots - 2 if memory_slots >= 3 else memory_slots
    return str(max(1, min(cpu_workers, available_workers)))


def browser_phase_has_minimum_memory() -> bool:
    """Whether one browser container can fit its enforced 1-GiB minimum."""

    memory_budget_mb = schedulable_memory_bytes() * 80 // 100 // (1024 * 1024)
    return memory_budget_mb >= 1024


def browser_phase_parallel_memory_fits(memory_limits_mb: tuple[str, ...]) -> bool:
    """Whether the three browser containers fit within their aggregate 80% memory budget."""

    if not browser_phase_has_minimum_memory() or len(memory_limits_mb) != 3:
        return False
    limits_mb = tuple(map(int, memory_limits_mb))
    budget_mb = schedulable_memory_bytes() * 80 // 100 // (1024 * 1024)
    return min(limits_mb) >= 1024 and sum(limits_mb) <= budget_mb


def pytest_xdist_args(workers: str, *, serial: bool = False, worksteal: bool = False) -> list[str]:
    if serial:
        return []
    args = ["-n", workers]
    if worksteal:
        args.extend(["--dist", "worksteal"])
    return args


def bazel_job_count(*, serial: bool = False, cpu_percent: int | None = None) -> str:
    """Return the Bazel action budget for one isolated test container."""

    if serial:
        return "1"
    override = bazel_jobs_override()
    if override:
        return override
    total_budget = concurrent_test_cpu_budget(cpu_percent)
    pytest_workers = pytest_worker_counts(cpu_percent=cpu_percent)
    # Browser and E2E workers own Chromium plus a fixture server; reserve two
    # CPUs per worker before assigning the remaining capacity to Bazel actions.
    pytest_cpu_budget = phase_one_pytest_cpu_quota(pytest_workers)
    return str(max(1, total_budget - pytest_cpu_budget))


def whitespace_revision(repo_root: Path = REPO_ROOT) -> str:
    context = bazel_execution_contract.repository_release_context(repo_root)
    revision = context["revision"]
    # A release gate must inspect the committed release as well as pending edits.
    return revision + "^" if bazel_execution_contract.is_release_subject(context["commit_subject"], YOMUX_VERSION) else revision


def step_catalog(*, serial: bool = False, cpu_percent: int | None = None, whitespace_base: str = "HEAD") -> dict[StepId, Step]:
    nonbrowser_workers, browser_workers, e2e_workers = pytest_worker_counts(serial=serial, cpu_percent=cpu_percent)
    browser_phase_workers = pytest_browser_phase_worker_count(serial=serial, cpu_percent=cpu_percent)
    bazel_jobs = bazel_job_count(serial=serial, cpu_percent=cpu_percent)
    bazel_memory = bazel_memory_limit_mb(serial=serial, cpu_percent=cpu_percent)
    nonbrowser_memory = pytest_memory_limit_mb(int(nonbrowser_workers), serial=serial, cpu_percent=cpu_percent, phase="phase-one")
    browser_memory = pytest_memory_limit_mb(int(browser_phase_workers), serial=serial, cpu_percent=cpu_percent, phase="browser")
    e2e_memory = pytest_memory_limit_mb(int(e2e_workers), serial=serial, cpu_percent=cpu_percent, phase="phase-one")
    phase_one_single_worker_memory = pytest_memory_limit_mb(1, serial=serial, cpu_percent=cpu_percent, phase="phase-one")
    browser_single_worker_memory = pytest_memory_limit_mb(1, serial=serial, cpu_percent=cpu_percent, phase="browser")
    final_serial_memory = pytest_memory_limit_mb(1, serial=True, cpu_percent=cpu_percent)
    # Worker counts do not cap their subprocesses; enforce the same CPU shares in each container.
    nonbrowser_cpu_limit, browser_cpu_limit, e2e_cpu_limit = pytest_cpu_limits(
        (nonbrowser_workers, browser_workers, e2e_workers)
    )
    single_cpu_limit = pytest_cpu_limit(1)
    browser_single_cpu = pytest_cpu_limit(1, per_worker=2, minimum=2)
    catalog = {
        StepId.PY_COMPILE: Step("py_compile", ["python3", "-m", "py_compile", *py_compile_files()]),
        StepId.STATIC_BUILD: Step("static_build --check", ["python3", "tools/static_build.py", "--check"]),
        StepId.PUBLIC_REFERENCES: Step("public reference guard", ["python3", "tools/public_reference_guard.py"]),
        StepId.TEXTSHAPE: Step("textshape_assertion_guard", ["python3", "tools/textshape_assertion_guard.py"]),
        StepId.ARCHITECTURE_BUDGETS: Step("architecture budgets", ["python3", "tools/architecture_budgets.py"]),
        StepId.LOCAL_SERVICE_TYPES: Step("local-service type gate", ["python3", "tools/check_local_service_types.py"]),
        StepId.NODE_YOMUX_SYNTAX: Step("node --check static/yomux.js", ["node", "--check", "static/yomux.js"]),
        StepId.NODE_WALL_SYNTAX: Step("node --check static/tmux-wall.js", ["node", "--check", "static/tmux-wall.js"]),
        StepId.NODE_LAYOUT: Step("node tests/layout_url.test.js", ["node", "tests/layout_url.test.js", *NODE_LAYOUT_FILES]),
        StepId.BAZEL_GO: Step(lane_spec("bazel-go").label, ["tools/run_bazel_tests.sh", "--jobs", bazel_jobs, "--memory-mb", bazel_memory]),
        StepId.PYTEST_NONBROWSER: Step("pytest non-browser", ["python3", "-m", "pytest", *pytest_files("nonbrowser"), *pytest_xdist_args(nonbrowser_workers, serial=serial), "-m", "not node_bridge and not gate_serial and not e2e and not browser", "-q"], env=(("YOMUX_CHECK_GO_ONLY", "1"), (product_env_name('TEST_CPU_COUNT'), nonbrowser_cpu_limit), (product_env_name('TEST_MEMORY_MB'), nonbrowser_memory))),
        StepId.PYTEST_GATE_SERIAL: Step("pytest timing-sensitive serial", ["python3", "-m", "pytest", *pytest_files("gate_serial"), "-m", "gate_serial", "-q"], env=(("YOMUX_CHECK_GO_ONLY", "1"), (product_env_name('TEST_CPU_COUNT'), single_cpu_limit), (product_env_name('TEST_MEMORY_MB'), final_serial_memory))),
        StepId.PYTEST_BOOT: Step("pytest boot smoke", ["python3", "-m", "pytest", *pytest_files("boot"), "-m", "boot", "-q"], env=(("YOMUX_CHECK_GO_ONLY", "1"), (product_env_name('TEST_CPU_COUNT'), browser_single_cpu), (product_env_name('TEST_MEMORY_MB'), phase_one_single_worker_memory))),
        StepId.PYTEST_BROWSER: Step("pytest browser", ["python3", "-m", "pytest", *pytest_files("browser"), *pytest_xdist_args(browser_phase_workers, serial=serial, worksteal=True), "-m", "browser and not e2e and not boot and not visual_golden and not real_agent_urls", "-q"], env=(("YOMUX_CHECK_GO_ONLY", "1"), (product_env_name('TEST_CPU_COUNT'), str(pytest_browser_phase_cpu_quota(cpu_percent=cpu_percent)) if not serial else pytest_cpu_limit(1, per_worker=2, minimum=2)), (product_env_name('TEST_MEMORY_MB'), browser_memory), (product_env_name('CHECK_CAPTURE_CPU_SECONDS'), "1"))),
        StepId.PYTEST_REAL_AGENT_URLS: Step("pytest real Codex and Claude URL menus", ["python3", "-m", "pytest", *pytest_files("real_agent_urls"), "-m", "real_agent_urls", "-q"], env=(("YOMUX_CHECK_GO_ONLY", "1"), ("YOMUX_BROWSER_BLOCK_EXTERNAL_DNS", "1"), ("YOMUX_URL_WIDTHS", "75"), ("YOMUX_URL_RANDOM", "0"), ("YOMUX_URL_NEGATIVE_CONTROL", "0"), (product_env_name('TEST_CPU_COUNT'), browser_single_cpu), (product_env_name('TEST_MEMORY_MB'), browser_single_worker_memory), (product_env_name('CHECK_CAPTURE_CPU_SECONDS'), "1"))),
        StepId.PYTEST_BROWSER_GOLDEN: Step("pytest browser visual goldens", ["python3", "-m", "pytest", *pytest_files("golden"), "-m", "visual_golden", "-q"], env=(("YOMUX_CHECK_GO_ONLY", "1"), (product_env_name('TEST_CPU_COUNT'), browser_single_cpu), (product_env_name('TEST_MEMORY_MB'), browser_single_worker_memory), (product_env_name('CHECK_CAPTURE_CPU_SECONDS'), "1"))),
        StepId.PYTEST_E2E: Step("pytest e2e", ["python3", "-m", "pytest", *pytest_files("e2e"), *pytest_xdist_args(e2e_workers, serial=serial), "-m", "e2e", *[arg for nodeid in BAZEL_GO_BROWSER_TESTS for arg in ("--deselect", nodeid)], "-q"], env=(("YOMUX_CHECK_GO_ONLY", "1"), (product_env_name('TEST_CPU_COUNT'), e2e_cpu_limit), (product_env_name('TEST_MEMORY_MB'), e2e_memory))),
        StepId.WHITESPACE: Step("git diff --check", ["git", "-c", f"safe.directory={REPO_ROOT}", "diff", "--check", whitespace_base, "--"]),
    }

    for step_id, phases in STEP_PHASES.items():
        if phases and not any(pytest_files(phase) for phase in phases):
            catalog[step_id] = Step(catalog[step_id].label, ["python3", "-c", "print('No enabled tests in this phase')"])
    return catalog


def lanes(*, serial: bool = False, cpu_percent: int | None = None, whitespace_base: str = "HEAD") -> list[Lane]:
    # Commands are built once and referenced through typed IDs. Focused aliases,
    # prerequisites, and phase ownership therefore cannot drift into copies.
    catalog = step_catalog(serial=serial, cpu_percent=cpu_percent, whitespace_base=whitespace_base)
    validate_lane_specs(catalog)
    return [
        Lane(
            spec.name,
            spec.label,
            tuple(catalog[step_id] for step_id in resolved_lane_step_ids(spec)),
            spec.default,
            spec.run_last,
        )
        for spec in LANE_SPECS
    ]


def selected_needs_browser(selected: list[Lane]) -> bool:
    browser_lanes = {
        spec.name
        for spec in LANE_SPECS
        if set(spec.phases) & {"browser", "golden"}
    }
    return any(lane.name in browser_lanes for lane in selected)


def ambient_browser_capability_preflight() -> BrowserCapabilityDiagnostic:
    """Resolve browser gate prerequisites in this process environment.

    This intentionally performs no install or download. A requested browser
    lane must either have all three ambient capabilities or fail before pytest,
    where importorskip and fixture skips could otherwise turn absence green.
    """

    if importlib.util.find_spec("selenium") is None:
        return BrowserCapabilityDiagnostic(False, "dependency", "Python package 'selenium' is unavailable")

    try:
        tools = resolve_browser_executables()
    except BrowserUnavailable as error:
        return BrowserCapabilityDiagnostic(False, error.component, str(error))
    return BrowserCapabilityDiagnostic(True, "ready", f"selenium, {tools.chrome}, and {tools.chromedriver}", browser_tools=tools)


def browser_capability_preflight(execution="auto") -> BrowserCapabilityDiagnostic:
    """Resolve prerequisites in the environment which will execute pytest."""

    container_available, _reason = docker_image.container_available(REPO_ROOT, execution=execution)
    if not container_available:
        return ambient_browser_capability_preflight()

    probe = subprocess.run(
        [
            str(REPO_ROOT / "docker" / "run-tests.sh"),
            "--",
            "python3",
            "-c",
            (
                "from tools.check import ambient_browser_capability_preflight; "
                "print(ambient_browser_capability_preflight().json_text())"
            ),
        ],
        cwd=REPO_ROOT,
        text=True,
        capture_output=True,
        check=False,
    )
    if probe.returncode != 0:
        detail = (probe.stderr or probe.stdout or f"probe exited {probe.returncode}").strip().splitlines()[-1]
        return BrowserCapabilityDiagnostic(False, "environment", f"isolated test environment probe failed: {detail}", tuple(execution_evidence(probe.stdout)))
    try:
        payload = json.loads(probe.stdout.strip().splitlines()[-1])
        return BrowserCapabilityDiagnostic(
            bool(payload["available"]),
            str(payload["component"]),
            str(payload["detail"]),
            tuple(payload.get("execution", ())),
        )
    except (IndexError, KeyError, TypeError, ValueError, json.JSONDecodeError) as error:
        return BrowserCapabilityDiagnostic(False, "environment", f"isolated test environment returned an invalid diagnostic: {error}")


def command_text(args: list[str]) -> str:
    return shlex.join(args)


def _process_output_text(value: str | bytes | None) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode(errors="replace")
    return value


def run_lane_step(step: Step, *, environment: dict[str, str], timeout_seconds: float | None = None) -> subprocess.CompletedProcess[str]:
    """Run one lane step with a private process group and a bounded timeout."""

    timeout_seconds = LANE_STEP_TIMEOUT_SECONDS if timeout_seconds is None else timeout_seconds
    process = subprocess.Popen(
        step.args,
        cwd=REPO_ROOT,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=environment,
        start_new_session=True,
    )
    timed_out = False
    try:
        stdout, stderr = process.communicate(timeout=timeout_seconds)
    except subprocess.TimeoutExpired as error:
        timed_out = True
        initial_stdout = _process_output_text(error.output)
        initial_stderr = _process_output_text(error.stderr)
        terminate_process_group(process, LANE_STEP_TERMINATE_GRACE_SECONDS)
        try:
            stdout, stderr = process.communicate(timeout=LANE_STEP_TERMINATE_GRACE_SECONDS)
        except subprocess.TimeoutExpired as final_error:
            # A child that called setsid() is outside our session. Do not wait forever on its copy
            # of the pipe; retain the bounded output already collected and close our read ends.
            stdout = _process_output_text(final_error.output) or initial_stdout
            stderr = _process_output_text(final_error.stderr) or initial_stderr
            if process.stdout is not None:
                process.stdout.close()
            if process.stderr is not None:
                process.stderr.close()
            if process.poll() is None:
                process.kill()
            try:
                process.wait(timeout=LANE_STEP_TERMINATE_GRACE_SECONDS)
            except subprocess.TimeoutExpired:
                pass
    if timed_out:
        stderr = (
            f"{stderr.rstrip()}\n" if stderr else ""
        ) + f"check step timed out after {timeout_seconds:.1f}s; process group terminated\n"
    return subprocess.CompletedProcess(
        step.args,
        LANE_STEP_TIMEOUT_RETURN_CODE if timed_out else process.returncode,
        stdout,
        stderr,
    )


def state_dir_from_env() -> Path:
    return resolved_state_dir(os.environ)


def active_yomux_server_records(
    *,
    state_dir: Path | None = None,
    now: float | None = None,
    stale_seconds: float = TOOL_GUARD_STATE_STALE_SECONDS,
) -> list[dict[str, object]]:
    root = Path(state_dir) if state_dir is not None else state_dir_from_env()
    lock_paths = [root / "instance.lock"]
    configured_root = product_env('ROOT', environ=os.environ)
    if configured_root:
        lock_paths.append(Path(configured_root).expanduser().resolve(strict=False) / "instance.lock")
    timestamp = time.time() if now is None else float(now)
    try:
        paths = [path for path in lock_paths if path.exists()]
    except OSError:
        return []
    records: list[dict[str, object]] = []
    for path in paths:
        record = read_json_file(path, None, exceptions=(OSError, json.JSONDecodeError))
        if record is None:
            continue
        if not isinstance(record, dict):
            continue
        try:
            pid = int(record.get("pid") or 0)
            heartbeat = float(record.get("last_heartbeat") or timestamp)
        except (TypeError, ValueError):
            continue
        if not pid_is_alive(pid):
            continue
        if heartbeat <= 0.0 or timestamp - heartbeat > stale_seconds:
            continue
        records.append(record)
    return records



HEAVY_LANE_NAME_PREFIXES = ("pytest", "bazel")


def heavy_lane_names(selected: list[Lane]) -> list[str]:
    """Return selected lanes that can materially load the host before certification."""

    return [lane.name for lane in selected if lane.name.startswith(HEAVY_LANE_NAME_PREFIXES)]


def admit_inotify_capacity(
    selected: list[Lane], *, profile: dict[str, object] | None = None
) -> InotifyCapacityVerdict | None:
    """Admit this host's inotify capacity before any heavy lane is created.

    The check runs here, not after the lanes retire: every watch daemon and
    browser the gate starts consumes the same uid-wide ceiling, so a refusal is
    only actionable while the capacity still has to be reserved.  Lanes that
    create no watchers are not gated on it.
    """

    resolved_profile = latency_calibration.platform_profile() if profile is None else profile
    if not heavy_lane_names(selected) or not resolved_profile["uses_inotify_capacity"]:
        return None
    return inotify_capacity_verdict()


def measure_functional_host(
    selected: list[Lane], *, evidence_dir: Path
) -> dict[str, object] | None:
    """Record host pressure once without imposing development admission limits."""

    required_by = heavy_lane_names(selected)
    if not required_by:
        return None
    qualification = latency_calibration.host_qualification(evidence_root=evidence_dir)
    artifact = latency_calibration.write_latency_evidence(
        nodeid="tools/check.py::functional_host_diagnostics",
        label="functional host diagnostics",
        payload={"stage": "functional_host_diagnostics", "required_by": required_by, "qualification": qualification},
        evidence_root=evidence_dir,
    )
    return {
        "required_by": required_by,
        "qualified": bool(qualification["qualified"]),
        "reasons": qualification["reasons"],
        "qualification": qualification,
        "artifact": str(artifact),
    }


def selected_needs_tool_guard(selected: list[Lane], explicit_lane_names: list[str] | None) -> bool:
    selected_names = {lane.name for lane in selected}
    if explicit_lane_names is None:
        return True
    return bool(selected_names & EXPENSIVE_TOOL_LANES)


@contextmanager
def expensive_tool_lock(enabled: bool = True, lock_path: Path | None = None):
    if not enabled:
        yield False
        return
    lock_path = default_tool_lock_path() if lock_path is None else resolved_product_path(
        {**os.environ, product_env_name('TOOL_LOCK_PATH'): str(lock_path)},
        product_env_name('TOOL_LOCK_PATH'),
        lock_path,
    )
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("a+", encoding="utf-8") as handle:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ToolGuardBusy(f"another expensive YOmux check already owns {lock_path}") from exc
        previous_owner = normalize_yomux_environment(os.environ).get(TOOL_LOCK_OWNER_ENV)
        apply_yomux_environment_assignments(os.environ, {TOOL_LOCK_OWNER_ENV: tool_lock_owner_marker(lock_path)})
        try:
            yield True
        finally:
            if previous_owner is None:
                clear_yomux_environment_assignments(os.environ, TOOL_LOCK_OWNER_ENV)
            else:
                apply_yomux_environment_assignments(os.environ, {TOOL_LOCK_OWNER_ENV: previous_owner})
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


@contextmanager
def check_run_token_environment(token: str | None = None):
    """Export one run token so docker/run-tests.sh can stamp this run's containers, then restore it.

    In a real gate the process exits and the variable dies with it; scoping it keeps an in-process
    caller - the check-runner's own tests, which call main() repeatedly - from leaking a token into a
    later run's container probe and turning its ancestor fallback into a stale label filter.
    """

    previous = product_env('CHECK_RUN_TOKEN', environ=os.environ)
    minted = token or uuid.uuid4().hex
    os.environ[CHECK_RUN_TOKEN_ENV] = minted
    try:
        yield minted
    finally:
        if previous is None:
            os.environ.pop(CHECK_RUN_TOKEN_ENV, None)
        else:
            os.environ[CHECK_RUN_TOKEN_ENV] = previous


def _tmp_only_path(path: Path, *, label: str) -> Path:
    resolved = path.resolve()
    if not path.is_absolute() or not resolved.is_relative_to(Path("/tmp").resolve()):
        raise ValueError(f"{label} must be under /tmp")
    return path


def lane_output_root(report_path: Path) -> Path:
    """Derive one private per-run artifact directory beside the runtime report."""

    _tmp_only_path(report_path, label="runtime report")
    return _tmp_only_path(
        report_path.with_name(report_path.name + ".artifacts"), label="lane output root"
    )


def lane_output_retention_failure(
    reason: str,
    error: BaseException,
    *,
    attempted_bytes: int,
    free_bytes: int | None = None,
) -> LaneOutputRetentionFailure:
    """Describe a retention failure without embedding the transcript or an unbounded error."""

    return LaneOutputRetentionFailure(
        reason=reason,
        error_type=type(error).__name__[:64],
        detail=str(error)[:LANE_OUTPUT_FAILURE_DETAIL_CHARS],
        attempted_bytes=attempted_bytes,
        free_bytes=free_bytes,
        reserve_bytes=LANE_OUTPUT_FREE_SPACE_RESERVE_BYTES,
    )


def retain_lane_output(output_root: Path, lane_name: str, output: str) -> LaneOutputArtifact:
    """Persist a complete lane transcript with private permissions and a content identity."""

    encoded = output.encode("utf-8")
    try:
        with LANE_OUTPUT_WRITE_LOCK:
            _tmp_only_path(output_root, label="lane output root")
            if re.fullmatch(r"[A-Za-z0-9_.-]+", lane_name) is None:
                raise ValueError(f"invalid lane artifact name: {lane_name!r}")
            output_root.mkdir(parents=True, exist_ok=True, mode=0o700)
            output_root.chmod(0o700)
            path = output_root / f"{lane_name}.txt"
            try:
                free_bytes = shutil.disk_usage(output_root).free
            except OSError as error:
                raise LaneOutputRetentionError(
                    lane_output_retention_failure(
                        "space_check_failed", error, attempted_bytes=len(encoded)
                    )
                ) from error
            if len(encoded) > max(0, free_bytes - LANE_OUTPUT_FREE_SPACE_RESERVE_BYTES):
                error = OSError("retention would cross the reserved free-space floor")
                raise LaneOutputRetentionError(
                    lane_output_retention_failure(
                        "insufficient_space",
                        error,
                        attempted_bytes=len(encoded),
                        free_bytes=free_bytes,
                    )
                )
            atomic_write_text(path, output, mode=0o600)
    except LaneOutputRetentionError:
        raise
    except (OSError, ValueError) as error:
        reason = "unsafe_path" if isinstance(error, ValueError) else "write_failed"
        raise LaneOutputRetentionError(
            lane_output_retention_failure(reason, error, attempted_bytes=len(encoded))
        ) from error
    return LaneOutputArtifact(str(path), hashlib.sha256(encoded).hexdigest(), len(encoded))


def native_lane_steps(lane):
    requests = []
    for step in lane.steps:
        if step.args[:1] != ["tools/run_bazel_tests.sh"]:
            continue
        arguments = list(step.args[1:])
        boundary = arguments.index("--") if "--" in arguments else len(arguments)
        index = arguments.index("--execution", 0, boundary)
        del arguments[index:index + 2]
        arguments = [value for value in arguments if value != "--reuse-test-results"]
        if "--rerun-tests" in arguments:
            arguments.remove("--rerun-tests")
            arguments[:0] = ["--reuse", "no"]
        args = bazel_execution_contract.bazel_native.native_arguments(arguments, bazel_execution_contract)
        requests.append({"target": args.target, "options": args.options, "jobs": args.jobs, "memory_mb": args.memory_mb,
                         "cache": args.cache, "reuse": args.cache == "on" and args.reuse != "no"})
    return requests


def native_lane_step(lane, session_path, requests):
    path = Path(session_path).parent / (lane.name + ".json")
    path.write_bytes(json.dumps(requests).encode())
    path.chmod(0o600)
    return Step(lane.label, [sys.executable, str(REPO_ROOT / "tools/bazel_execution_contract.py"), "--qualified-native", "--",
                            "--session", session_path, "--lane", str(path)])


def run_lane(lane: Lane, *, output_root: Path | None = None) -> LaneResult:
    started = time.monotonic()
    chunks: list[str] = []
    step_results: list[StepResult] = []
    ok = True
    session_path = os.environ.get(product_env_name("NATIVE_GATE_SESSION"))
    requests = native_lane_steps(lane) if session_path else []
    native_originals = tuple(step for step in lane.steps if step.args[:1] == ["tools/run_bazel_tests.sh"])
    host_steps = tuple(step for step in lane.steps if step.args[:1] != ["tools/run_bazel_tests.sh"])
    native_step = native_lane_step(lane, session_path, requests) if requests else None
    steps = (*host_steps, native_step) if requests else lane.steps
    for step in steps:
        chunks.append(f"$ {command_text(step.args)}\n")
        step_started = time.monotonic()
        environment = {**os.environ, **dict(step.env)}
        apply_yomux_environment_assignments(environment, {CHECK_LANE_ENV: lane.name})
        if step is native_step:
            result = run_lane_step(step, environment=environment, timeout_seconds=LANE_STEP_TIMEOUT_SECONDS * (len(requests) + 2))
        else:
            result = run_lane_step(step, environment=environment)
        if step is native_step:
            records = [json.loads(line.removeprefix("YOMUX_NATIVE_STEP ")) for line in result.stdout.splitlines() if line.startswith("YOMUX_NATIVE_STEP ")]
            if result.returncode == 0 and [record["index"] for record in records] != list(range(len(requests))):
                result = subprocess.CompletedProcess(result.args, 1, result.stdout, "native lane omitted required step results\n")
            for original, record in zip(native_originals, records):
                step_results.append(StepResult(original.label, command_text(original.args), record["seconds"], record["returncode"], ()))
            if result.returncode and (not records or records[-1]["returncode"] == 0):
                step_results.append(StepResult(step.label, command_text(step.args), time.monotonic() - step_started, result.returncode, ()))
        else:
            step_results.append(StepResult(step.label, command_text(step.args), time.monotonic() - step_started, result.returncode, pytest_duration_phases(result.stdout)))
        if result.stdout:
            chunks.append(result.stdout)
            if not result.stdout.endswith("\n"):
                chunks.append("\n")
        if result.stderr:
            chunks.append(result.stderr)
            if not result.stderr.endswith("\n"):
                chunks.append("\n")
        if result.returncode != 0:
            chunks.append(f"exit {result.returncode}: {step.label}\n")
            ok = False
            break
    seconds = time.monotonic() - started
    output = "".join(chunks)
    artifact = None
    retention_failure = None
    if output_root is not None:
        try:
            artifact = retain_lane_output(output_root, lane.name, output)
        except LaneOutputRetentionError as error:
            retention_failure = error.failure
    return LaneResult(
        lane.name,
        lane.label,
        ok,
        seconds,
        output,
        tuple(step_results),
        artifact,
        retention_failure,
        lane_failed_nodes(lane, ok, output),
    )


def child_usage_snapshot() -> dict[str, float | int | str]:
    """Return portable aggregate direct-child accounting for an entire gate."""

    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    return {
        "user_seconds": usage.ru_utime,
        "system_seconds": usage.ru_stime,
        "max_rss": usage.ru_maxrss,
        "max_rss_unit": "bytes" if platform.system() == "Darwin" else "KiB",
    }


_PYTEST_DURATION_RE = re.compile(r"^\s*([0-9.]+)s\s+(call|setup|teardown)\s+(.+)$", re.MULTILINE)

# A lane inheriting PY_COLORS=1 captures colored pytest output, and the escapes
# do not merely prefix the summary row - they also wrap the test name INSIDE the
# node ID, e.g.
#   '\x1b[31mFAILED\x1b[0m path.py::\x1b[1mtest_name\x1b[0m - assert ...'
# so a lenient anchor would still yield an ID with escapes embedded in it.
# Normalization therefore runs before extraction, on the whole text, through the
# repo's existing `strip_ansi_sgr` owner. Retained lane transcripts keep their
# ANSI on purpose; only the two parsers below read through the normalizer.


def pytest_duration_phases(output: str) -> tuple[dict[str, object], ...]:
    """Extract every pytest duration row for the persistent per-run report."""

    return tuple(
        {"seconds": float(seconds), "phase": phase, "nodeid": nodeid.strip()}
        for seconds, phase, nodeid in _PYTEST_DURATION_RE.findall(strip_ansi_sgr(output))
    )


# pytest's short-summary block is the canonical durable source for WHICH tests
# failed. The `--durations` table above names every test that ran, passed and
# failed alike, so it cannot answer that question. Measured against pytest under
# the exact `-q` the lanes use: the summary is emitted by default, node IDs keep
# their parameters verbatim, and an over-wide line drops the trailing reason
# rather than truncating the node ID.
_PYTEST_SUMMARY_RE = re.compile(r"^(?:FAILED|ERROR)\s+(\S[^\n]*)$", re.MULTILINE)

# Bounds against malformed or hostile output. Neither is a normal-run limit: a
# gate lane that legitimately fails 200 distinct tests is already a red wall.
MAX_FAILED_NODE_IDS = 200
MAX_FAILED_NODE_ID_BYTES = 512


def is_pytest_step(step: Step) -> bool:
    """One predicate for `is this step a pytest invocation`, shared by every caller."""

    return list(step.args[:3]) == ["python3", "-m", "pytest"]


def pytest_known_node_ids(output: str) -> frozenset[str]:
    """Every node ID the run itself reported, taken from the duration table.

    This is the exact producer. A duration row is `<seconds>s <phase> <nodeid>`
    with the ID running to end of line and nothing appended after it, so the ID
    is unambiguous no matter what characters the parameters contain. Measured:
    the rows carry `test_bracket[has ] - dash]` intact, and xdist emits the same
    rows for every worker.
    """

    return frozenset(str(row["nodeid"]) for row in pytest_duration_phases(output) if row["nodeid"])


def resolve_failed_node_ids(output: str) -> tuple[tuple[str, ...], int]:
    """Resolve each failure summary row against the exact node IDs the run reported.

    pytest composes a summary row as an unescaped node ID followed by an optional
    unescaped ` - <reason>` (`_pytest/terminal.py`), so the row ALONE cannot say
    where the ID ends: a parameter may contain ` - `, `[` or `]`, and a reason may
    end in `]`. Every bracket-balancing or trailing-character heuristic is wrong
    on some measured real row, and a wrong node ID is worse than no node ID,
    because it silently corrupts any later query.

    So the row is never parsed for identity. It is matched against the IDs the
    run already published, longest first so an ID that prefixes another cannot
    win by accident. A row that matches nothing is counted as unresolved rather
    than guessed at.

    Returns the resolved IDs and the number of rows that could not be resolved.
    """

    plain = strip_ansi_sgr(output)
    known = sorted(pytest_known_node_ids(plain), key=len, reverse=True)
    resolved: set[str] = set()
    unresolved = 0
    for rest in _PYTEST_SUMMARY_RE.findall(plain):
        match = _resolved_summary_row(rest, known)
        if match is None:
            unresolved += 1
        else:
            resolved.add(match)
    return tuple(sorted(resolved)), unresolved


def _resolved_summary_row(rest: str, known: list[str]) -> str | None:
    """Find where a summary row's node ID ends, anchored on an ID the run published.

    The two producers do not always spell the path the same way. Measured with a
    probe outside the repo: the duration table printed
    `test_probe.py::test_bad` while the summary row printed
    `../../../../tmp/.../test_probe.py::test_bad` for the same test, because the
    summary is rendered relative to pytest's rootdir. So a published ID is
    matched as a SUFFIX of the row's identity, not by equality.

    The row's own text is still never used to decide where the ID ends: the end
    is wherever a published ID finishes and the row either stops or continues
    with pytest's ` - ` reason separator. Returns the row's full spelling of the
    ID, which is what a reader can paste back into pytest.
    """

    for node_id in known:
        start = rest.find(node_id)
        while start != -1:
            prefix = rest[:start]
            # The identity must begin where the row begins, or exactly after a
            # path separator that is still part of the row's leading path. Once
            # ` - ` has appeared the remainder is pytest's reason, and a
            # published ID quoted inside a reason is not this row's identity.
            at_identity_boundary = (start == 0 or prefix.endswith("/")) and " - " not in prefix
            if at_identity_boundary:
                end = start + len(node_id)
                if end == len(rest) or rest[end:].startswith(" - "):
                    return rest[:end]
            start = rest.find(node_id, start + 1)
    return None


def pytest_failed_node_ids(output: str) -> tuple[str, ...]:
    """The exactly-resolved failed/errored node IDs, deduplicated and ordered.

    Deduplication is exact, so two parameters of one test remain two entries; a
    node reported as both ERROR and FAILED collapses to one. Sorting makes the
    field stable under xdist, which completes tests in nondeterministic order.
    """

    return resolve_failed_node_ids(output)[0]


def bounded_failed_nodes(node_ids: tuple[str, ...], *, unresolved_rows: int = 0) -> FailedNodes:
    """Apply the cardinality and per-ID byte bounds. One owner for every producer.

    An over-long ID is dropped and counted rather than truncated, because a
    truncated node ID is a wrong node ID that silently poisons a later query.
    """

    bounded = [node_id for node_id in node_ids if len(node_id.encode("utf-8")) <= MAX_FAILED_NODE_ID_BYTES]
    return FailedNodes(
        node_ids=tuple(bounded[:MAX_FAILED_NODE_IDS]),
        total=len(node_ids),
        truncated=len(bounded) > MAX_FAILED_NODE_IDS,
        oversize_dropped=len(node_ids) - len(bounded),
        unresolved_rows=unresolved_rows,
    )


def junit_failed_node_ids(junit_path: Path) -> tuple[tuple[str, ...], str]:
    """Exact failed/errored node IDs from a JUnit document, or a typed reason there are none.

    JUnit carries identity structurally in the `file` and `name` attributes, so
    no text is parsed and no parameter content can be misread. `junit_family` is
    pinned to xunit1 by the certification step precisely because xunit2 omits
    `file`; a document without that attribute is refused rather than guessed at.
    """

    if not junit_path.exists():
        return (), "junit_absent"
    try:
        tree = ElementTree.parse(junit_path)
    except ElementTree.ParseError:
        return (), "junit_malformed"
    failed: set[str] = set()
    for case in tree.iter("testcase"):
        file_attr = case.get("file")
        name_attr = case.get("name")
        if not file_attr or not name_attr:
            return (), "junit_missing_identity"
        if any(child.tag in {"failure", "error"} for child in case):
            failed.add(f"{file_attr}::{name_attr}")
    return tuple(sorted(failed)), ""


def certification_failed_nodes(junit_path: Path, lane_ok: bool) -> FailedNodes | None:
    """The certification lane's failed IDs, taken from its JUnit rather than its text.

    The functional-lane performance wrapper never instruments this lane, so the
    duration table that resolves the other lanes does not exist here. JUnit is
    this phase's own unambiguous producer and is already written for admission.
    """

    if lane_ok:
        return None
    node_ids, reason = junit_failed_node_ids(junit_path)
    if reason:
        return FailedNodes(unavailable=reason)
    if not node_ids:
        return FailedNodes(unavailable="junit_named_no_failure")
    return bounded_failed_nodes(node_ids)


def lane_failed_nodes(lane: Lane, result_ok: bool, output: str) -> FailedNodes | None:
    """Decide the one failed-node outcome for a completed lane.

    A passing lane carries nothing. A failed lane that cannot run pytest at all
    carries a distinct not-applicable state, so a consumer can tell "this lane
    could never name node IDs" apart from "this pytest lane lost them".
    """

    if result_ok:
        return None
    if not any(is_pytest_step(step) for step in lane.steps):
        return FailedNodes(unavailable="lane_is_not_pytest")
    node_ids, unresolved = resolve_failed_node_ids(output)
    if not node_ids:
        # Rows present but none resolvable means the exact producer is missing -
        # an uninstrumented lane, a collection error that never ran a test, or an
        # interrupted lane. Say which; do not infer an ID from an ambiguous row.
        if unresolved:
            return FailedNodes(unavailable="no_exact_node_id_source", unresolved_rows=unresolved)
        return FailedNodes(unavailable="no_pytest_summary_in_output")
    return bounded_failed_nodes(node_ids, unresolved_rows=unresolved)


def instrument_lane_for_evidence(lane: Lane, evidence_root: Path) -> Lane:
    # The gate owns these paths; pytest's temporary-root cleanup must not remove failure evidence.
    return replace(lane, steps=tuple(
        replace(step, env=(*step.env, (product_env_name('E2E_EVIDENCE_DIR'), str(evidence_root / lane.name / str(index)))))
        for index, step in enumerate(lane.steps)
    ))


def instrument_lane_for_performance(lane: Lane) -> Lane:
    """Ask every pytest step for the timing table persisted in the run report."""

    steps = tuple(
        Step(step.label, [*step.args, "--durations=0", "--durations-min=0"] if is_pytest_step(step) else step.args, step.env)
        for step in lane.steps
    )
    return Lane(lane.name, lane.label, steps, lane.default, lane.run_last)


def child_usage_delta(before: dict[str, float | int | str], after: dict[str, float | int | str]) -> dict[str, float | int | str]:
    """Calculate gate child CPU totals; RSS remains the high-water mark."""

    return {
        "user_seconds": round(float(after["user_seconds"]) - float(before["user_seconds"]), 6),
        "system_seconds": round(float(after["system_seconds"]) - float(before["system_seconds"]), 6),
        "max_rss": after["max_rss"],
        "max_rss_unit": after["max_rss_unit"],
    }


def failed_nodes_report_field(result: LaneResult | None) -> dict[str, object]:
    """Serialize the failed-node outcome, or nothing when the lane carries none."""

    if result is None or result.failed_nodes is None:
        return {}
    failed = result.failed_nodes
    if failed.unavailable:
        return {"failed_nodes": {"unavailable": failed.unavailable, "unresolved_rows": failed.unresolved_rows}}
    return {
        "failed_nodes": {
            "node_ids": list(failed.node_ids),
            "total": failed.total,
            "truncated": failed.truncated,
            "oversize_dropped": failed.oversize_dropped,
            "unresolved_rows": failed.unresolved_rows,
        }
    }


def lane_output_report_fields(result: LaneResult | None) -> dict[str, object]:
    """Serialize one lane's output-derived evidence without embedding raw lane output.

    This is the single owner reached by the final, interrupted, and certification
    report payloads, so extending it here is what makes failed node IDs appear in
    all three rather than only the path someone remembered to update.
    """

    if result is None:
        return {}
    fields: dict[str, object] = dict(failed_nodes_report_field(result))
    if result.output_artifact is not None:
        fields["output_artifact"] = {
            "path": result.output_artifact.path,
            "sha256": result.output_artifact.sha256,
            "bytes": result.output_artifact.bytes,
        }
        return fields
    failure = result.output_retention_failure
    if failure is None:
        return fields
    fields["output_retention_failure"] = {
        "reason": failure.reason,
        "error_type": failure.error_type,
        "detail": failure.detail,
        "attempted_bytes": failure.attempted_bytes,
        "free_bytes": failure.free_bytes,
        "reserve_bytes": failure.reserve_bytes,
    }
    return fields


def execution_evidence(output: str) -> list[dict[str, object]]:
    records = []
    for line in output.splitlines():
        if line.startswith("YOMUX_EXECUTION "):
            try:
                record = json.loads(line.removeprefix("YOMUX_EXECUTION "))
                if not isinstance(record, dict):
                    raise ValueError("execution record must be an object")
            except (ValueError, json.JSONDecodeError):
                record = {"admission": "failed", "hermetic": False, "failure_phase": "execution-report", "detail": "malformed execution record"}
            records.append(record)
    for executed, total, summary in re.findall(r"Executed (\d+) out of (\d+) tests?: ([^\n]+)", output):
        records.append({"executed_tests": int(executed), "total_tests": int(total), "cached_or_unexecuted_tests": int(total) - int(executed), "summary": summary})
    return records


def execution_failed(output: str) -> bool:
    return any(record.get("admission") == "failed" or record.get("failure_phase") for record in execution_evidence(output))


def qualified_coverage_complete(available: list[Lane], results: list[LaneResult]) -> bool:
    required = {lane.name for lane in available if lane.default}
    measured = {result.name for result in results}
    if not required.issubset(measured) or len(measured) != len(results):
        return False
    for result in results:
        if not result.ok or execution_failed(result.output):
            return False
        steps = resolved_lane_step_ids(lane_spec(result.name))
        expected = {"//:go_tests" if step == StepId.BAZEL_GO else "//:qualified_" + str(step).replace("-", "_")
                    for step in steps if step not in HOST_ONLY_STEPS}
        admitted = {record.get("coverage_scope") for record in execution_evidence(result.output)
                    if record.get("effective") == "qualified-native" and record.get("admission") == "passed"
                    and isinstance(record.get("isolation"), dict)
                    and record.get("platform") == platform.system()
                    and all(record.get(key) == value for key, value in
                            bazel_execution_contract.native_execution_scope(record["platform"]).items())}
        if not expected.issubset(admitted):
            return False
    return True


def qualified_lane(lane: Lane, *, serial: bool = False, cpu_percent: int | None = None) -> Lane:
    steps = []
    for step_id, step in zip(resolved_lane_step_ids(lane_spec(lane.name)), lane.steps, strict=True):
        if step_id in HOST_ONLY_STEPS:
            steps.append(step)
        elif step.args[:1] == ["tools/run_bazel_tests.sh"]:
            steps.append(replace(step, args=bazel_execution_arguments(step.args, "qualified-native")))
        else:
            target = "//:qualified_" + str(step_id).replace("-", "_")
            descriptor = json.dumps({"args": step.args, "env": step.env}, separators=(",", ":"))
            steps.append(replace(step, args=["tools/run_bazel_tests.sh", "--execution", "qualified-native", "--target", target,
                                            "--jobs", bazel_job_count(serial=serial, cpu_percent=cpu_percent),
                                            "--", "--test_arg=" + descriptor]))
    return replace(lane, steps=tuple(steps))


def bazel_execution_arguments(arguments, execution):
    boundary = arguments.index("--") if "--" in arguments else len(arguments)
    return [*arguments[:boundary], "--execution", execution, *arguments[boundary:]]


def performance_report_payload(*, selected: list[Lane], results: list[LaneResult], serial: bool, elapsed: float, child_usage: dict[str, float | int | str], interrupted: bool = False, cpu_percent: int | None = None, certification: dict[str, object] | None = None, serial_lanes: bool = False) -> dict[str, object]:
    """Create stable opt-in machine output without adding noise to normal checks."""

    nonbrowser_workers, _browser_workers, e2e_workers = pytest_worker_counts(serial=serial, cpu_percent=cpu_percent)
    worker_counts = {
        "nonbrowser": nonbrowser_workers,
        "browser": pytest_browser_phase_worker_count(serial=serial, cpu_percent=cpu_percent),
        "e2e": e2e_workers,
    }
    return {
        "schema": 5,
        "certification": certification,
        "interrupted": interrupted,
        "mode": "serial" if serial else "serial-lanes" if serial_lanes else "parallel",
        "cpu_percent": None if serial else check_cpu_percent(cpu_percent),
        "wall_seconds": round(elapsed, 6),
        "pytest_workers": worker_counts,
        "child_usage": child_usage,
        "lanes": [
            {
                "name": result.name,
                "label": result.label,
                "ok": result.ok and not execution_failed(result.output),
                "execution": execution_evidence(result.output),
                "wall_seconds": round(result.seconds, 6),
                **lane_output_report_fields(result),
                "steps": [
                    {
                        "label": step.label,
                        "command": step.command,
                        "wall_seconds": round(step.seconds, 6),
                        "returncode": step.returncode,
                        "test_durations": step.test_durations,
                    }
                    for step in result.steps
                ],
            }
            for result in results
        ],
        "selected_lanes": [lane.name for lane in selected],
    }


def performance_report_path(value: str) -> Path:
    """Limit raw machine evidence to /tmp, never the source tree or docs."""

    path = Path(value) if value else Path(product_env('TEST_ROOT', f"/tmp/yomux-test-{os.getpid()}-{os.getuid()}", environ=os.environ)) / "check" / f"check-{time.time_ns()}.json"
    _tmp_only_path(path, label="--performance-report")
    # Keep the caller-visible `/tmp/...` spelling on macOS, where resolving the path turns it
    # into `/private/tmp/...`; the resolved value above remains the security check.
    return path


def write_performance_report(path: Path, payload: dict[str, object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def print_result(result: LaneResult) -> None:
    state = "PASS" if result.ok else "FAIL"
    print(f"{state}: {result.label} ({result.seconds:.2f}s)", flush=True)
    if not result.ok or "WARNING:" in result.output:
        print(result.output, end="" if result.output.endswith("\n") else "\n", flush=True)


# Launch order by expected wall-clock, slowest first: the long-pole lanes
# (Selenium browser, then e2e, then the pytest pools) must start while the
# machine is unloaded so the gate's makespan is the longest lane, not the
# longest lane plus whatever queued ahead of it. Unknown lanes sort last.
LANE_LAUNCH_ORDER = (
    "pytest-browser",
    "pytest-e2e",
    "pytest",
    "bazel-go",
    "pytest-boot",
    "node-layout",
    "static",
    "node-syntax",
    "py-compile",
    "whitespace",
    "pytest-gate-serial",
)


def slowest_first(selected: list[Lane]) -> list[Lane]:
    rank = {name: index for index, name in enumerate(LANE_LAUNCH_ORDER)}
    return sorted(selected, key=lambda lane: rank.get(lane.name, len(rank)))


def run_parallel(selected: list[Lane], *, output_root: Path | None = None) -> list[LaneResult]:
    results: list[LaneResult] = []
    workers = min(len(selected), 8)
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as executor:
        future_to_lane = {
            executor.submit(run_lane, lane, output_root=output_root): lane for lane in selected
        }
        for future in concurrent.futures.as_completed(future_to_lane):
            result = future.result()
            results.append(result)
            print_result(result)
    return results


def run_serial(selected: list[Lane], *, output_root: Path | None = None) -> list[LaneResult]:
    results = []
    for lane in selected:
        result = run_lane(lane, output_root=output_root)
        results.append(result)
        print_result(result)
    return results


def lane_memory_limit_mb(lane: Lane) -> int:
    """The largest container memory limit any step of a lane declares; 0 when none is declared."""

    limits = []
    for step in lane.steps:
        declared = dict(step.env).get(product_env_name("TEST_MEMORY_MB"))
        if declared is None and "--memory-mb" in step.args:
            declared = step.args[step.args.index("--memory-mb") + 1]
        if declared is not None:
            limits.append(int(declared))
    return max(limits, default=0)


# The 20-worker browser suite peaked at 44.1 GiB alone (2026-12-06), about 2.2 GiB per worker,
# and Chrome tabs crashed when an early start squeezed it to about 40 GiB. A container is never
# resized below this floor per worker; if that does not fit, the browser phases wait.
BROWSER_WORKER_MEMORY_FLOOR_MB: Final[int] = 3072


def browser_phases_within_memory(lanes: list[Lane], available_mb: int) -> list[Lane] | None:
    """Resize browser containers to the memory phase-one lanes leave free, or None if they do not fit.

    Each container keeps at most its own declared limit and at least its workers' measured need.
    """

    workers = [
        int(lane.steps[0].args[lane.steps[0].args.index("-n") + 1]) if "-n" in lane.steps[0].args else 1
        for lane in lanes
    ]
    limits = [
        min(lane_memory_limit_mb(lane), available_mb * count // sum(workers))
        for lane, count in zip(lanes, workers)
    ]
    floors = [max(1024, count * BROWSER_WORKER_MEMORY_FLOOR_MB) for count in workers]
    if any(limit < min(floor, lane_memory_limit_mb(lane)) for limit, floor, lane in zip(limits, floors, lanes)) \
            or sum(limits) > available_mb:
        return None
    memory_name = product_env_name("TEST_MEMORY_MB")
    resized = []
    for lane, limit in zip(lanes, limits):
        step = lane.steps[0]
        environment = tuple((name, str(limit) if name == memory_name else value) for name, value in step.env)
        resized.append(replace(lane, steps=(replace(step, env=environment),)))
    return resized


def run_with_early_browser_phases(
    parallel_lanes: list[Lane],
    browser_phases: list[Lane],
    boot_result_name: str,
    *,
    output_root: Path | None = None,
) -> tuple[list[LaneResult], list[LaneResult]]:
    """Run phase one, and start the browser phases once boot smoke passes and their memory fits.

    Browser tests need only the boot smoke to pass, not the rest of phase one. Starting them then
    overlaps the slow non-browser and e2e pools with the browser suite instead of leaving most CPUs
    idle while those pools finish. Memory limits of all live containers stay within the 80% budget;
    CPU quotas may overlap, since browser workers use about 0.9 of their planned 1.4 CPUs.
    """

    budget_mb = schedulable_memory_bytes() * 80 // 100 // (1024 * 1024)
    phase_names = {lane.name for lane in browser_phases}
    results: list[LaneResult] = []
    phase_results: list[LaneResult] = []
    boot_ok = False
    started = False
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(parallel_lanes) + len(browser_phases)) as executor:
        pending = {executor.submit(run_lane, lane, output_root=output_root): lane for lane in parallel_lanes}
        live_memory = {lane.name: lane_memory_limit_mb(lane) for lane in parallel_lanes}
        while pending:
            done, _ = concurrent.futures.wait(pending, return_when=concurrent.futures.FIRST_COMPLETED)
            for future in done:
                lane = pending.pop(future)
                result = future.result()
                live_memory.pop(lane.name, None)
                (phase_results if lane.name in phase_names else results).append(result)
                print_result(result)
                if lane.name == boot_result_name:
                    boot_ok = result.ok
            if boot_ok and not started:
                sized = browser_phases_within_memory(browser_phases, budget_mb - sum(live_memory.values()))
                if sized is not None:
                    print("Starting browser phases: boot smoke passed and their memory fits", flush=True)
                    started = True
                    for lane in sized:
                        live_memory[lane.name] = lane_memory_limit_mb(lane)
                        pending[executor.submit(run_lane, lane)] = lane
    return results, phase_results


def run_functional_lanes(
    selected: list[Lane], *, serial: bool, output_root: Path | None = None
) -> list[LaneResult]:
    """Run pytest browser steps in a separate resource phase after phase one retires."""

    if serial:
        return run_serial(selected, output_root=output_root)

    browser_lane = next((lane for lane in selected if lane.name == "pytest-browser"), None)
    if browser_lane is None:
        parallel_lanes = [lane for lane in selected if not lane.run_last]
        final_lanes = [lane for lane in selected if lane.run_last]
        results = run_parallel(parallel_lanes, output_root=output_root) if parallel_lanes else []
        if final_lanes:
            print(
                "Running final serial lane(s): " + ", ".join(lane.name for lane in final_lanes),
                flush=True,
            )
            results.extend(run_serial(final_lanes, output_root=output_root))
        return results

    # pytest-browser resolves the boot prerequisite into its first step. Run that
    # smoke in phase one with the other non-browser work, then let the remaining
    # three isolated browser consumers use the available browser CPU quota together.
    browser_steps = list(browser_lane.steps)
    if not browser_steps or browser_steps[0].label != "pytest boot smoke":
        raise ValueError("pytest-browser must begin with its pytest boot prerequisite")
    boot_step = browser_steps.pop(0)
    boot_lane = Lane("pytest-browser-boot", "pytest browser boot smoke", (boot_step,))
    parallel_lanes = [lane for lane in selected if lane.name != browser_lane.name and not lane.run_last]
    if not any(lane.name == "pytest-boot" for lane in selected):
        parallel_lanes.append(boot_lane)
    final_lanes = [lane for lane in selected if lane.run_last]

    step_names = {
        "pytest real Codex and Claude URL menus": "pytest-browser-real-agent-urls",
        "pytest browser": "pytest-browser-suite",
        "pytest browser visual goldens": "pytest-browser-golden",
    }
    browser_phases = [
        Lane(step_names.get(step.label, f"pytest-browser-step-{index}"), step.label, (step,))
        for index, step in enumerate(browser_steps, start=1)
    ]
    boot_result_name = "pytest-boot" if any(lane.name == "pytest-boot" for lane in selected) else boot_lane.name
    browser_memory_limits = tuple(
        dict(lane.steps[0].env)[product_env_name("TEST_MEMORY_MB")]
        for lane in browser_phases
    )
    overlap = bool(browser_phases) and browser_phase_parallel_memory_fits(browser_memory_limits)
    phase_results: list[LaneResult] = []
    if overlap:
        results, phase_results = run_with_early_browser_phases(
            parallel_lanes, browser_phases, boot_result_name, output_root=output_root
        )
    else:
        results = run_parallel(parallel_lanes, output_root=output_root) if parallel_lanes else []
    boot_result = next(result for result in results if result.name == boot_result_name)
    if boot_result_name == boot_lane.name:
        results = [result for result in results if result.name != boot_lane.name]
    if browser_phases and boot_result.ok and not overlap:
        if not browser_phase_has_minimum_memory():
            raise ValueError("browser tests need at least 1024 MiB within the 80% memory budget")
        print("Browser phase memory is limited; running browser containers one at a time", flush=True)
        serial_browser_phases = []
        for lane in browser_phases:
            step = lane.steps[0]
            workers = step.args[step.args.index("-n") + 1] if "-n" in step.args else "1"
            memory_limit = pytest_memory_limit_mb(int(workers), phase="browser-serial")
            environment = tuple(
                (name, memory_limit if name == product_env_name("TEST_MEMORY_MB") else value)
                for name, value in step.env
            )
            serial_browser_phases.append(replace(lane, steps=(replace(step, env=environment),)))
        phase_results = run_serial(serial_browser_phases)
    phase_results_by_name = {result.name: result for result in phase_results}
    phase_results = [phase_results_by_name[lane.name] for lane in browser_phases if lane.name in phase_results_by_name]
    phase_output = boot_result.output + "".join(result.output for result in phase_results)
    phase_steps = (*boot_result.steps, *(step for result in phase_results for step in result.steps))
    browser_ok = boot_result.ok and all(result.ok for result in phase_results)
    browser_result = LaneResult(
        browser_lane.name,
        browser_lane.label,
        browser_ok,
        boot_result.seconds + max((result.seconds for result in phase_results), default=0.0),
        phase_output,
        phase_steps,
        failed_nodes=lane_failed_nodes(browser_lane, browser_ok, phase_output),
    )
    if output_root is not None:
        try:
            browser_result = replace(
                browser_result,
                output_artifact=retain_lane_output(output_root, browser_lane.name, phase_output),
            )
        except LaneOutputRetentionError as error:
            browser_result = replace(browser_result, output_retention_failure=error.failure)
    results.append(browser_result)
    if final_lanes:
        print(
            "Running final serial lane(s): " + ", ".join(lane.name for lane in final_lanes),
            flush=True,
        )
        results.extend(run_serial(final_lanes, output_root=output_root))
    return results


def process_table() -> list[tuple[int, int, str]]:
    """One snapshot of every live process as (pid, ppid, command), portable across Linux and macOS.

    The snapshot is produced by a child process, so an unfiltered table always contains at least one
    live descendant of the caller and retirement could never complete. Excluding that pid is the
    difference between measuring the gate and measuring the measurement.
    """

    with subprocess.Popen(["ps", "-eo", "pid=,ppid=,command="], stdout=subprocess.PIPE) as probe:
        stdout, _stderr = probe.communicate()
        probe_pid = probe.pid
    rows: list[tuple[int, int, str]] = []
    for line in os.fsdecode(stdout).splitlines():
        fields = line.split(None, 2)
        if len(fields) < 2 or not fields[0].isdigit() or not fields[1].isdigit():
            continue
        if int(fields[0]) == probe_pid:
            continue
        rows.append((int(fields[0]), int(fields[1]), fields[2] if len(fields) > 2 else ""))
    return rows


def descendant_processes(pid: int, rows: list[tuple[int, int, str]] | None = None) -> list[dict[str, object]]:
    """Every live descendant of pid, each stamped with the one immutable proof of its identity.

    A PID is not an identity: the kernel reuses a PID the instant its process exits, so a bare
    descendant walk can re-observe the same number as an unrelated process and either hang retirement
    on it or authorize a signal against it. Each member therefore carries `start_key` - the kernel
    start time from the SAME `process_start_key` owner the WebDriver lease uses to guard its signals -
    captured at the moment of observation. The retirement barrier authorizes a survivor only while
    that captured key still holds, so a reused or reparented PID is proven gone, never signalled.
    """

    table = process_table() if rows is None else rows
    children: dict[int, list[tuple[int, str]]] = {}
    for child_pid, parent_pid, command in table:
        children.setdefault(parent_pid, []).append((child_pid, command))
    found: list[dict[str, object]] = []
    seen = {pid}
    frontier = [pid]
    while frontier:
        current = frontier.pop()
        for child_pid, command in children.get(current, ()):
            if child_pid in seen:
                continue
            seen.add(child_pid)
            frontier.append(child_pid)
            found.append({"pid": child_pid, "ppid": current, "command": command, "start_key": process_start_key(child_pid)})
    return found


def running_test_containers(run_token: str | None = None) -> dict[str, object]:
    """Live containers this run owns, or why they could not be observed.

    pytest re-executes itself inside the test image, so the lanes' real work does NOT run as a
    descendant of this runner: those processes belong to the container runtime. A retirement check
    that only walks the process tree therefore reports "retired" while a full browser suite is
    still winding down. When this run minted a token (default from CHECK_RUN_TOKEN_ENV) the probe
    filters on the exact `CONTAINER_OWNER_LABEL=<token>` stamped by docker/run-tests.sh, so a
    foreign agent's container from the identical image is neither counted nor cleared here; without
    a token it falls back to image-ancestor discovery. An unobservable docker client is not a
    failure of this probe - it carries its reason so an empty result is never mistaken for a
    proven-clean one, and the retirement owner decides whether that reason blocks a run that
    actually started containers.
    """

    image = docker_image.image_name(REPO_ROOT)
    token = run_token if run_token is not None else (product_env('CHECK_RUN_TOKEN', environ=os.environ) or None)
    scope_filter = ["--filter", f"label={CONTAINER_OWNER_LABEL}={token}"] if token else ["--filter", f"ancestor={image}"]
    try:
        completed = subprocess.run(
            ["docker", "ps", *scope_filter, "--format", "{{.ID}}\t{{.Status}}"],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError as exc:
        # An expected outcome carrying its reason, not a crash. The gate's own tests execute INSIDE
        # that image, where there is no docker client at all, so this probe must report "cannot
        # observe" rather than raise through the phase or claim an empty, clean result.
        return {"available": False, "reason": f"docker client unavailable: {exc}", "image": image, "containers": []}
    if completed.returncode != 0:
        return {"available": False, "reason": (completed.stderr or "docker ps failed").strip()[:500], "image": image, "containers": []}
    return {
        "available": True,
        "reason": "",
        "image": image,
        "containers": [
            {"container": fields[0], "status": fields[1] if len(fields) > 1 else ""}
            for fields in (line.split("\t") for line in completed.stdout.splitlines())
            if fields and fields[0]
        ],
    }


def retire_owned_processes(
    *,
    pid: int | None = None,
    deadline_seconds: float = RETIREMENT_DEADLINE_SECONDS,
    expected_containers: bool = False,
    observe_containers: bool = True,
    identity_fn: Callable[[int | None], str | None] = process_start_key,
    inherited_descendants: dict[int, str | None] | None = None,
) -> dict[str, object]:
    """Join everything the parallel lanes started before anything is measured.

    A join on measured predicates - zero surviving descendants and zero live test containers - not
    a settle wait for a quiet machine. `os.sync()` then completes the writeback those lanes caused
    instead of leaving the qualifier to observe it as ambient disk load; the gate finishes its own
    I/O rather than waiting for the kernel to get around to it. A deadline breach is a
    machine-readable refusal carrying the survivors, never a longer wait and never a silent continue.

    An exec-ing login shell can leave an ambient helper as a child of the process slot that becomes
    this runner. `inherited_descendants` is the identity snapshot taken before the gate starts; a
    matching member is ambient rather than gate-owned. If its PID is reused, its identity no longer
    matches and the new process is tracked normally.

    The survivor set is otherwise decided by the SAME per-member proof the WebDriver lease uses, not a bare
    PID walk. Each descendant's immutable start key is captured the first time we see that PID and is
    never recaptured; a member is authorized as a live owned survivor only while `identity_fn` still
    reads that exact key. A PID whose key changed was reused by another process - the one we owned
    exited - and a reparented-away or exited PID reads no key at all. Either way it is proven gone
    and is never counted as a survivor, nor, on the shared signal path, ever signalled. The proof is
    what authorizes membership and what proves the exit; a bare number never does either.

    When this gate actually routed its lanes into Docker (`expected_containers`), an unobservable
    docker client is NOT proof of absence: a container this run started could still be draining
    while the client we would ask about it has gone away. That is a refusal, not a clear. When the
    gate never used Docker - it ran on the host, or the units run INSIDE the image where there is no
    client at all - an unobservable client carries no owned container to prove absent, and the
    process walk already covers what ran, so it does not block.
    """

    owner = os.getpid() if pid is None else pid
    started = time.monotonic()
    inherited = dict(inherited_descendants or {})
    # pid -> the one immutable proof captured the first time we saw that number, never recomputed.
    proofs: dict[int, dict[str, object]] = {}

    def unproved(probe: dict[str, object]) -> bool:
        return expected_containers and not probe["available"]

    def proven_survivors() -> list[dict[str, object]]:
        for member in descendant_processes(owner):
            if inherited.get(member["pid"]) == member.get("start_key"):
                continue
            proofs.setdefault(member["pid"], member)
        live: list[dict[str, object]] = []
        for member_pid, proof in proofs.items():
            current = identity_fn(member_pid)
            if current is not None and current == proof.get("start_key"):
                live.append(proof)
        return live

    survivors = proven_survivors()
    def observe_owned_containers():
        return running_test_containers() if observe_containers else {"available": False, "containers": [], "reason": "native execution selected"}

    container_probe = observe_owned_containers()
    while (survivors or container_probe["containers"] or unproved(container_probe)) and time.monotonic() - started < deadline_seconds:
        time.sleep(RETIREMENT_POLL_SECONDS)
        survivors = proven_survivors()
        container_probe = observe_owned_containers()
    joined_seconds = time.monotonic() - started
    docker_unobservable = unproved(container_probe)
    sync_started = time.monotonic()
    os.sync()
    return {
        "owner_pid": owner,
        "retired": not survivors and not container_probe["containers"] and not docker_unobservable,
        "seconds": round(joined_seconds, 6),
        "sync_seconds": round(time.monotonic() - sync_started, 6),
        "deadline_seconds": deadline_seconds,
        "expected_containers": expected_containers,
        "docker_unobservable": docker_unobservable,
        "survivors": survivors,
        "container_probe": container_probe,
    }


def certification_evidence_dir(explicit: str | None = None) -> Path:
    """One /tmp directory holding the junit outcomes and every raw latency artifact.

    docker/run-tests.sh bind-mounts YOMUX_E2E_EVIDENCE_DIR at the identical absolute path, so
    evidence written by the containerized run is readable here without a second transport.
    """

    path = Path(explicit) if explicit else Path(product_env('TEST_ROOT', f"/tmp/yomux-test-{os.getpid()}-{os.getuid()}", environ=os.environ)) / "certification" / f"cert-{time.time_ns()}"
    return _tmp_only_path(path, label="certification evidence dir")


def certification_step(evidence_dir: Path) -> Step:
    """One serial pytest invocation naming every certification node id explicitly."""

    junit_path = evidence_dir / CERTIFICATION_JUNIT_NAME
    return Step(
        "certification units",
        # junit_family=xunit1 is pinned because the default xunit2 omits the `file` attribute, and
        # without it no reported case can be matched back to a requested node id. That failure is
        # fail-closed - every unit reads as not-collected and the phase refuses - but it refuses a
        # run whose units all actually passed, so the family is pinned rather than inferred.
        ["python3", "-m", "pytest", *CERTIFICATION_NODE_IDS, "-p", "no:xdist", "-o", "junit_family=xunit1", f"--junit-xml={junit_path}", "-rs", "-q"],
        tuple(
            [(name, "1") for name in latency_calibration.CERTIFICATION_ENV_NAMES]
            + [
                (product_env_name('E2E_EVIDENCE_DIR'), str(evidence_dir)),
                # Certification runs alone and owns the complete port range; a synthetic lane
                # name would be rejected by gate_http_port_candidates before any unit runs.
                (CHECK_LANE_ENV, ""),
            ]
        ),
    )


# The only children a certification testcase may carry. The three outcome tags are the answer to
# "what did this unit do"; the rest are captured stdio/metadata. A child outside this set is an
# outcome vocabulary this reader does not understand, and a document it cannot fully read is not a
# document it may certify from.
_JUNIT_OUTCOME_TAGS = frozenset({"skipped", "failure", "error"})
_JUNIT_NON_OUTCOME_TAGS = frozenset({"system-out", "system-err", "properties"})


def certification_junit_admission(junit_path: Path, expected: tuple[str, ...] = CERTIFICATION_NODE_IDS) -> dict[str, object]:
    """Validate the certification JUnit structurally before any outcome is trusted. Fail closed.

    A present document is the phase's evidence, and evidence that is malformed, duplicated,
    mis-timed, contradictory, identity-less, or carries a row nobody asked for is a void input, not
    a green. Each such document is refused here - with a machine-readable reason and the offending
    identity - so a number is never read out of a file the phase cannot trust. An ABSENT document is
    NOT a rejection: it is the ordinary "did not run" the not-collected path already refuses through
    `certification_unit_did_not_run`, so admission defers to that owner and reports admitted.
    """

    expected_set = set(expected)
    if not junit_path.exists():
        return {"admitted": True, "reason": "", "detail": f"{junit_path} absent; deferred to did-not-run", "outcomes": certification_outcomes(junit_path, expected)}
    try:
        tree = ElementTree.parse(junit_path)
    except ElementTree.ParseError as exc:
        return {"admitted": False, "reason": "junit_malformed", "detail": f"{junit_path}: {exc}", "outcomes": {}}
    seen: dict[str, dict[str, object]] = {}
    for case in tree.iter("testcase"):
        file_attr = case.get("file")
        name_attr = case.get("name")
        if not file_attr or not name_attr:
            return {"admitted": False, "reason": "junit_missing_identity", "detail": f"file={file_attr!r} name={name_attr!r}", "outcomes": {}}
        nodeid = f"{file_attr}::{name_attr}"
        if nodeid not in expected_set:
            return {"admitted": False, "reason": "junit_unexpected_row", "detail": nodeid, "outcomes": {}}
        if nodeid in seen:
            return {"admitted": False, "reason": "junit_duplicate_row", "detail": nodeid, "outcomes": {}}
        time_raw = case.get("time")
        if time_raw is None:
            return {"admitted": False, "reason": "junit_timing_missing", "detail": nodeid, "outcomes": {}}
        try:
            seconds = float(time_raw)
        except (TypeError, ValueError):
            return {"admitted": False, "reason": "junit_timing_invalid", "detail": f"{nodeid}: time={time_raw!r}", "outcomes": {}}
        if not math.isfinite(seconds) or seconds < 0:
            return {"admitted": False, "reason": "junit_timing_non_finite", "detail": f"{nodeid}: time={time_raw!r}", "outcomes": {}}
        child_tags = [child.tag for child in case]
        unknown = [tag for tag in child_tags if tag not in _JUNIT_OUTCOME_TAGS and tag not in _JUNIT_NON_OUTCOME_TAGS]
        if unknown:
            return {"admitted": False, "reason": "junit_unknown_outcome_child", "detail": f"{nodeid}: {sorted(set(unknown))}", "outcomes": {}}
        outcome_children = [child for child in case if child.tag in _JUNIT_OUTCOME_TAGS]
        if len(outcome_children) > 1:
            return {"admitted": False, "reason": "junit_contradictory_outcome", "detail": f"{nodeid}: {[child.tag for child in outcome_children]}", "outcomes": {}}
        if outcome_children:
            child = outcome_children[0]
            outcome = "skipped" if child.tag == "skipped" else child.tag
            detail = (child.get("message") or child.text or "").strip()
        else:
            outcome, detail = "passed", ""
        seen[nodeid] = {"outcome": outcome, "detail": detail[:2000], "seconds": seconds}
    outcomes = {
        nodeid: seen.get(nodeid, {"outcome": "not-collected", "detail": f"absent from {junit_path}", "seconds": 0.0})
        for nodeid in expected
    }
    return {"admitted": True, "reason": "", "detail": "", "outcomes": outcomes}


def certification_outcomes(junit_path: Path, expected: tuple[str, ...] = CERTIFICATION_NODE_IDS) -> dict[str, dict[str, object]]:
    """Read what each named node actually did. A node that did not run is never counted green."""

    reported: dict[str, dict[str, object]] = {}
    if junit_path.exists():
        for case in ElementTree.parse(junit_path).iter("testcase"):
            nodeid = f"{case.get('file')}::{case.get('name')}"
            outcome, detail = "passed", ""
            for child in case:
                if child.tag in {"skipped", "failure", "error"}:
                    outcome = "skipped" if child.tag == "skipped" else child.tag
                    detail = (child.get("message") or child.text or "").strip()
                    break
            reported[nodeid] = {"outcome": outcome, "detail": detail[:2000], "seconds": float(case.get("time") or 0.0)}
    return {
        nodeid: reported.get(nodeid, {"outcome": "not-collected", "detail": f"absent from {junit_path}", "seconds": 0.0})
        for nodeid in expected
    }


def certification_verdict(
    *,
    retirement: dict[str, object],
    preflight: dict[str, object] | None,
    postflight: dict[str, object] | None,
    outcomes: dict[str, dict[str, object]] | None,
    returncode: int | None,
    junit_admission: dict[str, object] | None = None,
) -> dict[str, object]:
    """Resolve one phase outcome with an explicit precedence, and name the machine-readable reason.

    Precedence, strongest refusal first. A void measurement outranks a unit failure: a ceiling
    breach measured on a host that was not qualified is not evidence about the product, so it is
    reported as NOT CERTIFIABLE with the unit evidence attached rather than blamed on the code. A
    JUnit document the admission owner refused is the same class of void input - a number read out
    of a malformed, duplicated or contradictory file is not evidence about the product either.
    """

    if not retirement["retired"]:
        return {
            "result": "not-certifiable",
            "reason": "owned_processes_not_retired",
            "evidence": {
                "survivors": retirement["survivors"],
                "container_probe": retirement.get("container_probe"),
                "docker_unobservable": retirement.get("docker_unobservable"),
            },
        }
    if preflight is not None and not preflight["qualified"]:
        return {"result": "not-certifiable", "reason": "host_unqualified_preflight", "evidence": preflight["reasons"]}
    if postflight is not None and not postflight["qualified"]:
        return {"result": "not-certifiable", "reason": "host_unqualified_postflight", "evidence": postflight["reasons"]}
    if junit_admission is not None and not junit_admission["admitted"]:
        return {
            "result": "not-certifiable",
            "reason": "certification_junit_rejected",
            "evidence": {"junit_reason": junit_admission["reason"], "detail": junit_admission.get("detail")},
        }
    did_not_run = {nodeid: outcome for nodeid, outcome in (outcomes or {}).items() if outcome["outcome"] in {"skipped", "not-collected"}}
    if did_not_run:
        return {"result": "not-certifiable", "reason": "certification_unit_did_not_run", "evidence": did_not_run}
    # A unit that refused because its own host qualification failed is not evidence about the
    # product either, so it outranks a breach for the same reason the preflight does. The units
    # qualify their host at the moment they run, which the phase's preflight - taken before the
    # whole serial run - cannot; without this branch that refusal would be reported as a product
    # failure. NOT_CERTIFIABLE is the literal every refusal carries, in the runner and in a unit.
    #
    # The refusal changes the verdict but never hides the other reds: a unit that refused and a
    # DIFFERENT unit that failed are two facts, and reporting only the first would discard the
    # second. Both sets are carried, so a reader always sees every non-passing unit.
    not_passed = {nodeid: outcome for nodeid, outcome in (outcomes or {}).items() if outcome["outcome"] != "passed"}
    refused = {nodeid: outcome for nodeid, outcome in not_passed.items() if latency_calibration.NOT_CERTIFIABLE in str(outcome["detail"])}
    if refused:
        return {
            "result": "not-certifiable",
            "reason": "certification_unit_not_certifiable",
            "evidence": {"refused": refused, "also_failed": {nodeid: outcome for nodeid, outcome in not_passed.items() if nodeid not in refused}},
        }
    if not_passed:
        return {"result": "failed", "reason": "certification_unit_failed", "evidence": not_passed}
    if returncode not in (None, 0):
        return {"result": "failed", "reason": "certification_command_failed", "evidence": {"returncode": returncode}}
    return {"result": "certified", "reason": "all_units_certified_on_a_qualified_host", "evidence": outcomes or {}}


def git_head_sha(repo_root: Path = REPO_ROOT) -> str | None:
    """The full 40-character HEAD SHA, or None when git cannot answer. Never the short form."""

    return bazel_execution_contract.repository_head_sha(repo_root, declared=True)


# Local, transient progress scratchpads: a STATUS-REPORT the agent keeps its own progress in, and the
# DOIT work-queue files. An untracked one is not an input to any build or test. Tracked modifications
# are deliberately not excused because those do change the subject the SHA names.
CERTIFICATION_TRANSIENT_UNTRACKED_PREFIXES = ("STATUS-REPORT", "DOIT")


def untracked_path_is_transient_scratchpad(path: str) -> bool:
    """Return whether an untracked path is a transient release scratchpad.

    The prefix must end at a name boundary, so `DOIT.7.md` and `STATUS-REPORT-old.txt` are excused
    while an unrelated `DOITNOT` directory is not. Matched on the basename, at any depth.
    """

    name = PurePosixPath(path.rstrip("/")).name
    return any(
        name == prefix or name.startswith(f"{prefix}.") or name.startswith(f"{prefix}-") or name.startswith(f"{prefix}_")
        for prefix in CERTIFICATION_TRANSIENT_UNTRACKED_PREFIXES
    )


def working_tree_clean_state(repo_root: Path = REPO_ROOT) -> dict[str, object]:
    """Every tracked modification and every untracked path, so clean is a proven fact not a hope.

    A certification report that named only the SHA would describe a checkout that may carry
    uncommitted edits the SHA cannot see; the exact-SHA release certification is answerable to this,
    not to the commit id alone.
    """

    try:
        completed = subprocess.run(["git", "-C", str(repo_root), "status", "--porcelain", "--untracked-files=all"],
            env=bazel_execution_contract.repository_git_environment(), capture_output=True, text=True, check=False)
    except OSError as exc:
        return {"observable": False, "clean": False, "reason": f"git status unavailable: {exc}", "tracked": [], "untracked": []}
    if completed.returncode != 0:
        return {"observable": False, "clean": False, "reason": (completed.stderr or "git status failed").strip()[:500], "tracked": [], "untracked": []}
    tracked: list[str] = []
    untracked: list[str] = []
    transient_untracked: list[str] = []
    for line in completed.stdout.splitlines():
        if not line.strip():
            continue
        path = line[3:]
        if not line.startswith("??"):
            tracked.append(path)
        elif untracked_path_is_transient_scratchpad(path):
            transient_untracked.append(path)
        else:
            untracked.append(path)
    # Reported, never silently dropped: the evidence still names every excused path.
    return {
        "observable": True,
        "clean": not tracked and not untracked,
        "reason": "",
        "tracked": tracked,
        "untracked": untracked,
        "transient_untracked": transient_untracked,
    }


def generated_bundle_hashes(repo_root: Path = REPO_ROOT) -> dict[str, str | None]:
    """A content hash of every generated static bundle static_build.py owns. None when one is absent.

    Read from the one owner of the generated set, so a new bundle is hashed automatically rather
    than by a second hand-maintained list that would drift.
    """

    hashes: dict[str, str | None] = {}
    for asset in sorted(static_build.ASSETS):
        path = repo_root / "static" / asset
        try:
            hashes[asset] = hashlib.sha256(path.read_bytes()).hexdigest()
        except OSError:
            hashes[asset] = None
    return hashes


def certification_release_context(repo_root: Path = REPO_ROOT) -> dict[str, object]:
    """The candidate identity every certification report carries: SHA, platform, and generated hashes."""

    return {
        "full_sha": git_head_sha(repo_root),
        "platform": {"system": platform.system(), "machine": platform.machine()},
        "generated_bundle_hashes": generated_bundle_hashes(repo_root),
    }


def exact_sha_certification_admission(*, start_state: dict[str, object], end_state: dict[str, object]) -> dict[str, object]:
    """Exact-SHA (release) certification runs only from a fresh checkout with no tracked or untracked files.

    Both ends are checked: a tree that was clean at the start but dirtied by the run itself no longer
    certifies the exact SHA either. Fail closed - an unobservable git state is not a clean one.
    """

    for name, state in (("start", start_state), ("end", end_state)):
        if not state.get("observable", False):
            return {"admitted": False, "reason": f"{name}_state_unobservable", "detail": state.get("reason", "")}
        if not state["clean"]:
            return {"admitted": False, "reason": f"dirty_{name}_checkout", "detail": {"tracked": state["tracked"], "untracked": state["untracked"]}}
    return {"admitted": True, "reason": ""}


def run_certification_phase(
    *,
    evidence_dir: Path,
    expected_containers: bool = False,
    inherited_descendants: dict[int, str | None] | None = None,
) -> tuple[dict[str, object], LaneResult | None]:
    """Retire, qualify, certify serially, qualify again. Exclusive by construction, never by hope."""

    evidence_dir.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    start_clean_state = working_tree_clean_state()
    retirement = retire_owned_processes(
        expected_containers=expected_containers,
        observe_containers=expected_containers,
        inherited_descendants=inherited_descendants,
    )
    preflight = latency_calibration.certification_host_qualification(evidence_root=evidence_dir) if retirement["retired"] else None
    lane_result: LaneResult | None = None
    postflight: dict[str, object] | None = None
    outcomes: dict[str, dict[str, object]] | None = None
    junit_admission: dict[str, object] | None = None
    returncode: int | None = None
    if preflight is not None and preflight["qualified"]:
        lane_result = run_lane(
            Lane("certification", "latency certification", (certification_step(evidence_dir),)),
            output_root=_tmp_only_path(
                evidence_dir / "lane-output", label="certification lane output root"
            ),
        )
        # This lane is not instrumented with `--durations=0`, so its failed IDs
        # come from its own JUnit rather than from summary text.
        lane_result = replace(
            lane_result,
            failed_nodes=certification_failed_nodes(evidence_dir / CERTIFICATION_JUNIT_NAME, lane_result.ok),
        )
        returncode = lane_result.steps[-1].returncode if lane_result.steps else None
        postflight = latency_calibration.certification_host_qualification(evidence_root=evidence_dir)
        junit_admission = certification_junit_admission(evidence_dir / CERTIFICATION_JUNIT_NAME)
        outcomes = junit_admission["outcomes"]
    verdict = certification_verdict(retirement=retirement, preflight=preflight, postflight=postflight, outcomes=outcomes, returncode=returncode, junit_admission=junit_admission)
    end_clean_state = working_tree_clean_state()
    exact_sha_admission = exact_sha_certification_admission(start_state=start_clean_state, end_state=end_clean_state)
    release = {
        **certification_release_context(),
        "start_clean_state": start_clean_state,
        "end_clean_state": end_clean_state,
        "exact_sha_certification": exact_sha_admission,
    }
    if verdict["result"] == "certified" and not exact_sha_admission["admitted"]:
        verdict = {
            "result": "not-certifiable",
            "reason": "exact_sha_certification_rejected",
            "evidence": exact_sha_admission,
        }
    payload = {
        **verdict,
        "wall_seconds": round(time.monotonic() - started, 6),
        "evidence_dir": str(evidence_dir),
        "node_ids": list(CERTIFICATION_NODE_IDS),
        "release": release,
        "retirement": retirement,
        "preflight": preflight,
        "postflight": postflight,
        "outcomes": outcomes,
        "junit_admission": junit_admission,
        "returncode": returncode,
        **lane_output_report_fields(lane_result),
    }
    return payload, lane_result


def print_certification(payload: dict[str, object], lane_result: LaneResult | None) -> None:
    result = payload["result"]
    if result == "certified":
        print(f"CERTIFIED: {len(CERTIFICATION_NODE_IDS)} unit(s) on a qualified host ({payload['wall_seconds']:.2f}s)", flush=True)
    elif result == "not-certifiable":
        print(f"{latency_calibration.NOT_CERTIFIABLE}: {payload['reason']}", flush=True)
        print(json.dumps(payload["evidence"], indent=2, sort_keys=True, default=str), flush=True)
    else:
        print(f"CERTIFICATION FAILED: {payload['reason']}", flush=True)
        print(json.dumps(payload["evidence"], indent=2, sort_keys=True, default=str), flush=True)
    if lane_result is not None and result != "certified":
        print(lane_result.output, end="" if lane_result.output.endswith("\n") else "\n", flush=True)
    release = payload.get("release")
    if isinstance(release, dict):
        exact = release.get("exact_sha_certification", {})
        clean = "exact-SHA certifiable (fresh checkout)" if exact.get("admitted") else f"NOT exact-SHA certifiable: {exact.get('reason')}"
        print(f"Candidate: sha={release.get('full_sha')} platform={release.get('platform', {}).get('system')}/{release.get('platform', {}).get('machine')}; {clean}", flush=True)
    print(f"Certification evidence: {payload['evidence_dir']}", flush=True)


def main(argv: list[str] | None = None) -> int:
    available = lanes()
    lane_names = [lane.name for lane in available]
    parser = argparse.ArgumentParser(description=__doc__)
    scheduling = parser.add_mutually_exclusive_group()
    scheduling.add_argument("--serial", action="store_true", help="run lanes one at a time with one pytest worker per lane")
    scheduling.add_argument("--serial-lanes", action="store_true", help="run lanes one at a time while preserving each lane's normal pytest worker policy")
    parser.add_argument("--cpu-percent", type=int, default=None, metavar="1-100", help="fraction of schedulable CPUs shared by pytest and Bazel (default: 100; env YOMUX_CHECK_CPU_PERCENT, with legacy YOLOMUX_CHECK_CPU_PERCENT fallback). Explicit worker/job overrides may exceed it.")
    parser.add_argument("--lane", action="append", choices=lane_names, help="run only this lane; may be repeated")
    parser.add_argument("--list-lanes", action="store_true", help="print lane names and exit")
    parser.add_argument("--no-tool-guard", action="store_true", help="skip the expensive-tool lock")
    parser.add_argument("--performance-report", nargs="?", const="", metavar="/tmp/REPORT.json", help="override the automatic per-run timing report path under /tmp")
    parser.add_argument("--certify", action="store_true", help="run functional checks followed by explicit controlled-load latency certification")
    parser.add_argument("--certification-only", action="store_true", help="run only the exclusive latency-certification phase, skipping every functional lane")
    parser.add_argument("--certification-evidence-dir", default=None, metavar="/tmp/DIR", help="override the automatic certification evidence directory under /tmp")
    parser.add_argument("--execution", choices=bazel_execution_contract.EXECUTION_MODES, default="auto",
                        help="execution backend; native is diagnostic, qualified-native requires a verified offline bundle")
    args = parser.parse_args(argv)
    args.execution = bazel_execution_contract.resolve_execution(
        args.execution, in_container=docker_image.running_inside_container())
    # Capture children inherited from the invoking login shell before this runner creates any work.
    # Some desktop helpers survive `bash` -> Python exec and retain the runner PID as their parent.
    inherited_descendants = {
        int(member["pid"]): member.get("start_key")
        for member in descendant_processes(os.getpid())
    }

    if args.certification_only and args.lane:
        parser.error("--certification-only runs no lanes; drop --lane")
    if args.execution == "qualified-native" and (args.certify or args.certification_only):
        parser.error("qualified native functional gates do not yet admit latency certification")

    try:
        check_cpu_percent(args.cpu_percent)
    except ValueError as exc:
        parser.error(str(exc))

    available = lanes(serial=args.serial, cpu_percent=args.cpu_percent, whitespace_base=whitespace_revision())

    if args.list_lanes:
        for lane in available:
            selections = [command_text(step.args) for step in lane.steps]
            if lane.name == "node-layout":
                selections.extend(NODE_LAYOUT_FILES)
            print(f"{lane.name}\t{lane.label}\t{' ; '.join(selections)}")
        return 0

    selected_names = set() if args.certification_only else set(args.lane or [lane.name for lane in available if lane.default])
    selected = slowest_first([lane for lane in available if lane.name in selected_names])
    if args.execution == "qualified-native":
        selected = [qualified_lane(lane, serial=args.serial, cpu_percent=args.cpu_percent) for lane in selected]
    elif args.execution in {"native", "docker"}:
        selected = [replace(lane, steps=tuple(
            replace(step, args=bazel_execution_arguments(step.args, args.execution))
            if step.args[:1] == ["tools/run_bazel_tests.sh"] else
            replace(step, env=(*step.env, ("YOMUX_CHECK_CONTAINER", "0" if args.execution == "native" else "1")))
            if step.args[:3] == ["python3", "-m", "pytest"] else step
            for step in lane.steps
        )) for lane in selected]
    if not selected and not args.certification_only:
        print("no lanes selected", file=sys.stderr)
        return 2
    if args.execution == "native" and any(lane.name == "pytest" for lane in selected):
        fixtures = bazel_execution_contract.xterm_fixture_paths(bazel_execution_contract.diagnostic_xterm_package_root(args.execution))
        if not all(path.is_file() for path in fixtures.values()):
            print("CHECK REFUSED: native xterm package fixture is missing; prepare it with tools/native_bundle_acquire.py --prepare-xterm (see docs/DEVELOPMENT.md), or set YOMUX_XTERM_PACKAGE_ROOT", file=sys.stderr)
            return EXIT_USAGE
    if args.execution == "native" and any(lane.name == "bazel-go" for lane in selected):
        missing = [name for name in bazel_execution_contract.NATIVE_AGENT_TOOLS if shutil.which(name) is None]
        if missing:
            print("CHECK REFUSED: native agent clients are missing from PATH: " + ", ".join(missing) + "; prepare tools/native_bundle_acquire.py --prepare-agents (see docs/DEVELOPMENT.md)", file=sys.stderr)
            return EXIT_USAGE

    # Development correctness checks run under ambient load; timing certification is explicit.
    certify = args.certification_only or args.certify
    try:
        report_path = performance_report_path(args.performance_report or "")
        evidence_dir = certification_evidence_dir(args.certification_evidence_dir)
    except ValueError as exc:
        print(f"CHECK REFUSED: {exc}", file=sys.stderr, flush=True)
        return 2
    output_root = lane_output_root(report_path)
    selected = [instrument_lane_for_performance(instrument_lane_for_evidence(lane, output_root / "evidence")) for lane in selected]

    inotify_capacity = admit_inotify_capacity(selected)
    if inotify_capacity is not None and not inotify_capacity.admitted:
        print(inotify_capacity.refusal_text(), file=sys.stderr, flush=True)
        return 4

    guard_enabled = (certify or selected_needs_tool_guard(selected, args.lane)) and not args.no_tool_guard
    try:
        tool_lock_path = default_tool_lock_path()
    except YomuxRootError as exc:
        print(f"CHECK REFUSED: {exc}", file=sys.stderr, flush=True)
        return EXIT_USAGE
    if guard_enabled:
        print(f"Acquiring YOmux expensive-tool lock: {tool_lock_path}", flush=True)

    # `expected_containers` records whether the lanes will actually route into Docker: only then is
    # an unobservable client at retirement a refusal rather than a clear, because only then could an
    # owned container still be draining.
    expected_containers = args.execution == "docker" and docker_image.container_available(REPO_ROOT, execution=args.execution)[0]

    started = time.monotonic()
    usage_before = child_usage_snapshot()
    results: list[LaneResult] = []
    certification: dict[str, object] | None = None
    certification_lane: LaneResult | None = None
    try:
        # One run token, exported so docker/run-tests.sh stamps every container this run launches
        # with the owner label, and restored on exit so a later in-process run is never mistaken for
        # this one's owner.
        with check_run_token_environment(), worktree_writer.acquire_worktree_writer(REPO_ROOT, purpose="test-gate"), ExitStack() as native_cleanup:
            if not args.certification_only and args.execution != "qualified-native":
                generated = static_build.build_once(sorted(static_build.ASSETS))
                if generated:
                    print("Generated static assets before checks: " + ", ".join(generated), flush=True)
            with expensive_tool_lock(enabled=guard_enabled, lock_path=tool_lock_path):
                functional_diagnostics = measure_functional_host(selected, evidence_dir=evidence_dir)
                if functional_diagnostics is not None:
                    print("Functional host diagnostics (not admission): " + json.dumps(functional_diagnostics, sort_keys=True), flush=True)
                if selected_needs_browser(selected) and not browser_phase_has_minimum_memory():
                    detail = "browser tests need at least 1024 MiB within the 80% memory budget"
                    print(f"CHECK REFUSED: {detail}", file=sys.stderr, flush=True)
                    elapsed = time.monotonic() - started
                    payload = performance_report_payload(selected=selected, results=[], serial=args.serial, serial_lanes=args.serial_lanes, elapsed=elapsed, child_usage=child_usage_delta(usage_before, child_usage_snapshot()), cpu_percent=args.cpu_percent)
                    payload["preflight"] = {"available": False, "component": "memory", "detail": detail}
                    payload["ok"] = False
                    write_performance_report(report_path, payload)
                    print(f"Test runtime report: {report_path}", flush=True)
                    return EXIT_LANE_FAILED
                if selected_needs_browser(selected) and args.execution != "qualified-native":
                    browser_capability = browser_capability_preflight(args.execution)
                    if not browser_capability.available:
                        print(browser_capability.refusal_text(), file=sys.stderr, flush=True)
                        elapsed = time.monotonic() - started
                        payload = performance_report_payload(selected=selected, results=[], serial=args.serial, serial_lanes=args.serial_lanes, elapsed=elapsed, child_usage=child_usage_delta(usage_before, child_usage_snapshot()), cpu_percent=args.cpu_percent)
                        payload["preflight"] = json.loads(browser_capability.json_text())
                        payload["ok"] = False
                        write_performance_report(report_path, payload)
                        print(f"Test runtime report: {report_path}", flush=True)
                        return EXIT_LANE_FAILED
                    if browser_capability.browser_tools is not None:
                        previous_browser_environment = {name:os.environ.get(name) for name in browser_capability.browser_tools.environment()}
                        def restore_browser_environment():
                            for name, value in previous_browser_environment.items():
                                if value is None:
                                    os.environ.pop(name, None)
                                else:
                                    os.environ[name] = value
                        native_cleanup.callback(restore_browser_environment)
                        admit_browser_environment(os.environ, browser_tools=browser_capability.browser_tools)
                if args.execution == "qualified-native":
                    gate = native_cleanup.enter_context(bazel_execution_contract.bazel_native.NativeGateSession(
                        ["--jobs", bazel_job_count(serial=args.serial, cpu_percent=args.cpu_percent)], bazel_execution_contract))
                    gate.admit([request["target"] for lane in selected for request in native_lane_steps(lane)])
                    previous_session = os.environ.get(product_env_name("NATIVE_GATE_SESSION"))
                    def restore_native_session():
                        if previous_session is None:
                            os.environ.pop(product_env_name("NATIVE_GATE_SESSION"), None)
                        else:
                            os.environ[product_env_name("NATIVE_GATE_SESSION")] = previous_session
                    native_cleanup.callback(restore_native_session)
                    os.environ[product_env_name("NATIVE_GATE_SESSION")] = str(gate.path)
                cross_lane_serial = args.serial or args.serial_lanes
                mode = "serial" if args.serial else "serial lanes (xdist preserved)" if args.serial_lanes else "parallel plus final serial" if any(lane.run_last for lane in selected) else "parallel"
                if selected:
                    print(f"Running {len(selected)} check lane(s) in {mode}: {', '.join(lane.name for lane in selected)}", flush=True)
                    results = run_functional_lanes(
                        selected, serial=cross_lane_serial, output_root=output_root
                    )
                # Always, even when a lane already failed. A phase that only runs on an otherwise
                # green gate cannot be trusted on a box where some lane is usually red: its own
                # regressions would never be observed.
                if certify:
                    print(f"Retiring lane processes, then running the exclusive certification phase: {len(CERTIFICATION_NODE_IDS)} unit(s)", flush=True)
                    certification, certification_lane = run_certification_phase(
                        evidence_dir=evidence_dir,
                        expected_containers=expected_containers,
                        inherited_descendants=inherited_descendants,
                    )
                    print_certification(certification, certification_lane)
                elapsed = time.monotonic() - started
    except worktree_writer.WorktreeWriterBusy as exc:
        print(f"CHECK REFUSED: {exc}", file=sys.stderr, flush=True)
        return 3
    except (ValueError, OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
        print(f"CHECK REFUSED: {exc}", file=sys.stderr, flush=True)
        return EXIT_LANE_FAILED
    except ToolGuardBusy as exc:
        print(f"CHECK REFUSED: {exc}", file=sys.stderr, flush=True)
        return 3
    except KeyboardInterrupt:
        elapsed = time.monotonic() - started
        print("CHECK INTERRUPTED", file=sys.stderr, flush=True)
        write_performance_report(report_path, performance_report_payload(selected=selected, results=results, serial=args.serial, serial_lanes=args.serial_lanes, elapsed=elapsed, child_usage=child_usage_delta(usage_before, child_usage_snapshot()), interrupted=True, cpu_percent=args.cpu_percent))
        print(f"Test runtime report: {report_path}", file=sys.stderr, flush=True)
        return 130

    write_performance_report(report_path, performance_report_payload(selected=selected, results=results, serial=args.serial, serial_lanes=args.serial_lanes, elapsed=elapsed, child_usage=child_usage_delta(usage_before, child_usage_snapshot()), cpu_percent=args.cpu_percent, certification=certification))
    print(f"Test runtime report: {report_path}", flush=True)
    native_diagnostics = any(record.get("effective") == "native" for result in results for record in execution_evidence(result.output))
    if native_diagnostics and not certify and all(result.ok and not execution_failed(result.output) for result in results):
        print("NATIVE DIAGNOSTICS PASSED - NON-HERMETIC; canonical Docker acceptance remains unverified", flush=True)
        return 0


    failed = [result.label for result in results if not result.ok or execution_failed(result.output)]
    if args.execution == "qualified-native":
        records = [record for result in results for record in execution_evidence(result.output)
                   if record.get("effective") == "qualified-native" and record.get("admission") == "passed"]
        complete = qualified_coverage_complete(available, results)
        admitted_selection = qualified_coverage_complete([replace(lane, default=True) for lane in selected], results)
        isolation = [record["isolation"] for record in records if "isolation" in record]
        bazel_execution_contract.execution_event(effective="qualified-native", result="failed" if failed or not admitted_selection else "passed",
            coverage_complete=complete, lanes=[result.name for result in results], isolation=isolation,
            **bazel_execution_contract.native_execution_scope(platform.system()),
            linux_isolation_parity=bool(isolation) and all(all(guarantee.values()) for guarantee in isolation))
    print("\n" + ("=" * 40))
    if failed:
        # A failed lane is a definite product red and outranks "could not be measured"; the
        # certification verdict was still printed above and is in the run report either way.
        certification_note = f"; certification: {certification['result']}" if certification else ""
        print(f"CHECK FAILED in {elapsed:.2f}s: " + ", ".join(failed) + certification_note)
        return EXIT_LANE_FAILED
    if args.execution == "qualified-native" and not admitted_selection:
        print("CHECK REFUSED: selected native coverage lacks matching sandbox scope evidence", flush=True)
        return EXIT_NOT_CERTIFIABLE
    if not certify:
        print(f"CHECK PASSED in {elapsed:.2f}s (development checks: NOT CERTIFIED, latency certification was not requested)")
        return 0
    exact_sha = certification.get("release", {}).get("exact_sha_certification", {})
    if exact_sha and not exact_sha.get("admitted", False):
        print(f"CHECK {latency_calibration.NOT_CERTIFIABLE} in {elapsed:.2f}s: exact_sha_certification_rejected")
        return EXIT_NOT_CERTIFIABLE
    if certification["result"] == "not-certifiable":
        print(f"CHECK {latency_calibration.NOT_CERTIFIABLE} in {elapsed:.2f}s: {certification['reason']}")
        return EXIT_NOT_CERTIFIABLE
    if certification["result"] != "certified":
        print(f"CHECK FAILED in {elapsed:.2f}s: {certification['reason']}")
        return EXIT_LANE_FAILED
    if native_diagnostics:
        print("NATIVE DIAGNOSTICS PASSED - NON-HERMETIC; canonical Docker acceptance remains unverified", flush=True)
        return EXIT_NOT_CERTIFIABLE
    print(f"CHECK PASSED in {elapsed:.2f}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
