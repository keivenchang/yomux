# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

from tests.helpers.fixture_tools import fixture_environment, fixture_executable, fixture_script
from tests.helpers.bazel_filegroups import literal_filegroup_sources
import ast
from contextlib import contextmanager
import errno
import hashlib
import importlib.util
import json
import math
import multiprocessing
import os
import platform
import re
import select
import shlex
import signal
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import replace
from pathlib import Path
from tools.tmux_paths import short_temp_base, short_temp_prefix
from types import SimpleNamespace

import pytest

from tests import latency_calibration
from tests._git_helpers import git, init_repo
from tests.browser_helpers import webdriver_lease
from tests.source_inventory import parsed_python_source
from tests.source_inventory import python_source_paths
from tools import static_build
from tools import tabber_browser_journey
from tools import bazel_execution_contract
from tools.browser_runtime import BrowserUnavailable
from tools import bazel_go_browser_e2e as fixture
from tools import instance_isolation
from tools.instance_isolation import synthetic_test_environment
from tools import test_catalog
from tools import test_plan
from tools import pytest_catalog_plugin
from tools.python_sources import developer_python_files
from tools.test_catalog import discover_pytest_phase_files
from tools.tool_guard import container_command_with_host_tool_guard, terminate_process_group
from tools.product_environment import product_env_name
from tools.product_environment import product_env_suffix
from tools.product_environment import product_env_names
from tools.infra.background_scheduler import pid_is_alive as background_scheduler_pid_is_alive
from tools.infra.host_identity import process_state
from tests.helpers.timing_budget import assert_timing


REPO_ROOT = Path(__file__).resolve().parents[1]
CHECK_PATH = REPO_ROOT / "tools" / "check.py"


def load_check_module():
    spec = importlib.util.spec_from_file_location("yomux_check", CHECK_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def declared_native_agent_tools(monkeypatch, tmp_path):
    """Mocked gate lanes still require an explicitly admitted native tool PATH."""
    tool_directory = tmp_path / "native-agent-tools"
    tool_directory.mkdir()
    for name in bazel_execution_contract.NATIVE_AGENT_TOOLS:
        executable = tool_directory / name
        executable.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        executable.chmod(0o700)
    monkeypatch.setenv("PATH", str(tool_directory) + os.pathsep + os.environ.get("PATH", ""))


@pytest.mark.parametrize("state", ["unstaged", "staged", "release"])
def test_whitespace_lane_rejects_pending_and_committed_release_whitespace(tmp_path, monkeypatch, state):
    check = load_check_module()
    monkeypatch.setattr(check, "YOMUX_VERSION", "1.2.3")
    init_repo(tmp_path)
    (tmp_path / "version.yaml").write_text('version: "1.2.3"\n')
    source = tmp_path / "candidate.js"
    source.write_text("const candidate = 1;\n")
    git(tmp_path, "add", ".")
    git(tmp_path, "commit", "-qm", "base")
    source.write_text("const candidate = 2;  \n")
    if state != "unstaged":
        git(tmp_path, "add", "candidate.js")
    if state == "release":
        git(tmp_path, "commit", "-qm", "YOmux 1.2.3 Faster startup and Finder fixes")

    legacy = subprocess.run(["git", "diff", "--check"], cwd=tmp_path, capture_output=True, text=True)
    assert (legacy.returncode == 0) == (state != "unstaged")
    step = check.step_catalog(whitespace_base=check.whitespace_revision(tmp_path))[check.StepId.WHITESPACE]
    result = subprocess.run(step.args, cwd=tmp_path, capture_output=True, text=True)
    assert result.returncode != 0
    assert "candidate.js:1: trailing whitespace" in result.stdout
    source.write_text("const candidate = 2;\n")
    assert subprocess.run(step.args, cwd=tmp_path, capture_output=True).returncode == 0


@pytest.mark.parametrize("subject_version, expected_parent", [("1.2.3", "^"), ("1.2.2", "")])
def test_canonical_command_pins_the_release_whitespace_baseline(monkeypatch, capsys, subject_version, expected_parent):
    check = load_check_module()
    monkeypatch.setattr(check, "YOMUX_VERSION", "1.2.3")
    revision = "a" * 40
    monkeypatch.setattr(check.bazel_execution_contract, "repository_release_context", lambda _root: {
        "revision": revision, "commit_subject": f"YOmux {subject_version} Faster startup and Finder fixes",
    })
    assert check.main(["--lane", "whitespace", "--list-lanes"]) == 0
    whitespace = next(line for line in capsys.readouterr().out.splitlines() if line.startswith("whitespace\t"))
    command = shlex.split(whitespace.split("\t", 2)[2])
    assert command[-3:] == ["--check", revision + expected_parent, "--"]



@pytest.fixture
def linux_reference_platform(monkeypatch):
    """Recorded Linux populations must use their own kernel profile on every runner."""
    monkeypatch.setattr(latency_calibration.platform, "system", lambda: "Linux")

def test_python_imports_are_module_scoped():
    roots = [
        REPO_ROOT / "yomux_lib",
        REPO_ROOT / "tools",
        REPO_ROOT / "tests",
    ]
    paths = [path for root in roots for path in python_source_paths(str(root))]
    violations = []
    for path in paths:
        _source, tree = parsed_python_source(path)
        parents = {
            child: parent
            for parent in ast.walk(tree)
            for child in ast.iter_child_nodes(parent)
        }
        for node in ast.walk(tree):
            if not isinstance(node, (ast.Import, ast.ImportFrom)):
                continue
            parent = parents.get(node)
            while parent is not None and not isinstance(parent, (ast.FunctionDef, ast.AsyncFunctionDef)):
                parent = parents.get(parent)
            if parent is not None:
                violations.append(f"{path.relative_to(REPO_ROOT)}:{node.lineno}: {ast.unparse(node)}")
    assert violations == []


def test_runtime_and_tool_function_bodies_are_not_exact_duplicates():
    functions = {}
    duplicates = []
    for root in (REPO_ROOT / "yomux_lib", REPO_ROOT / "tools"):
        for path in python_source_paths(str(root)):
            _source, tree = parsed_python_source(path)
            for node in ast.walk(tree):
                if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) or len(node.body) < 2:
                    continue
                body = ast.dump(ast.Module(body=node.body, type_ignores=[]), include_attributes=False)
                location = f"{path.relative_to(REPO_ROOT)}:{node.lineno}:{node.name}"
                if body in functions:
                    duplicates.append((functions[body], location))
                else:
                    functions[body] = location
    assert duplicates == []


@pytest.mark.shared_tooling
def test_check_runner_reuses_background_scheduler_process_liveness():
    check = load_check_module()
    assert check.pid_is_alive is background_scheduler_pid_is_alive


def test_check_lock_is_one_per_user_across_worktrees_and_tmpdirs(monkeypatch, tmp_path):
    monkeypatch.delenv("YOLOMUX_TOOL_LOCK_PATH", raising=False)
    monkeypatch.chdir(tmp_path)
    check = load_check_module()
    assert check.DEFAULT_TOOL_LOCK_PATH == Path.home() / ".cache" / "yolomux" / "expensive-tools.lock"


def test_parent_check_lock_ownership_is_inherited_by_pytest(monkeypatch, tmp_path):
    check = load_check_module()
    lock_path = tmp_path / "shared" / "expensive-tools.lock"
    command = ["python3", "-m", "pytest"]
    for name in product_env_names("CHECK_TOOL_LOCK_OWNER"):
        monkeypatch.delenv(name, raising=False)

    with check.expensive_tool_lock(lock_path=lock_path):
        assert os.environ["YOLOMUX_CHECK_TOOL_LOCK_OWNER"] == f"{os.getpid()}:{lock_path}"
        assert container_command_with_host_tool_guard(
            command,
            lock_path=lock_path,
            collect_only=False,
            environ=dict(os.environ),
            parent_pid=os.getpid(),
        ) == command
        assert container_command_with_host_tool_guard(
            command,
            lock_path=lock_path,
            collect_only=False,
            environ=dict(os.environ),
            parent_pid=os.getpid() + 1,
        ) == ["flock", str(lock_path), *command]

    assert "YOLOMUX_CHECK_TOOL_LOCK_OWNER" not in os.environ


def test_default_check_lanes_keep_full_pytest_gate():
    check = load_check_module()
    nonbrowser_workers, browser_workers, e2e_workers = check.pytest_worker_counts()
    browser_phase_workers = check.pytest_browser_phase_worker_count()
    nonbrowser_cpu, browser_cpu, e2e_cpu = check.pytest_cpu_limits((nonbrowser_workers, browser_workers, e2e_workers))
    browser_single_cpu = check.pytest_cpu_limit(1, per_worker=2, minimum=2)
    lanes = check.lanes()
    default_names = [lane.name for lane in lanes if lane.default]
    assert default_names == ["py-compile", "static", "node-syntax", "node-layout", "bazel-go", "pytest", "pytest-browser", "pytest-e2e", "pytest-gate-serial", "whitespace"]
    static_lane = next(lane for lane in lanes if lane.name == "static")
    assert static_lane.steps == (
        check.Step("static_build --check", ["python3", "tools/static_build.py", "--check"]),
        check.Step("public reference guard", ["python3", "tools/public_reference_guard.py"]),
        check.Step("textshape_assertion_guard", ["python3", "tools/textshape_assertion_guard.py"]),
        check.Step("architecture budgets", ["python3", "tools/architecture_budgets.py"]),
        check.Step("local-service type gate", ["python3", "tools/check_local_service_types.py"]),
    )
    pytest_lane = next(lane for lane in lanes if lane.name == "pytest")
    # The default pytest lane runs the Python test suite EXCEPT node_bridge, e2e, and retired Python
    # product-server tests: test_node_suite.py shells
    # out to the same launcher the always-on node-layout lane runs (so including
    # it ran that ~20s node suite twice concurrently), e2e tests launch real tmux + mock agents, and
    # browser tests need Selenium/Chrome. Each slow class has its own default lane so failures name the
    # failing subsystem instead of hiding under "pytest full".
    assert pytest_lane.steps[0].args == ["python3", "-m", "pytest", *check.pytest_files("nonbrowser"), "-n", nonbrowser_workers, "-m", "not node_bridge and not gate_serial and not e2e and not browser", "-q"]
    assert pytest_lane.steps[0].env == (("YOMUX_CHECK_GO_ONLY", "1"), ("YOMUX_TEST_CPU_COUNT", nonbrowser_cpu), ("YOMUX_TEST_MEMORY_MB", check.pytest_memory_limit_mb(int(nonbrowser_workers), phase="phase-one")))
    assert check.MOCK_TRANSCRIPT_FILES == ("tests/test_mock_transcripts.py",)
    assert set(check.MOCK_TRANSCRIPT_FILES).issubset(check.pytest_files("nonbrowser"))
    node_lane = next(lane for lane in lanes if lane.name == "node-layout")
    assert node_lane.steps[0].args == ["node", "tests/layout_url.test.js", *check.NODE_LAYOUT_FILES]
    # The lane passes these as argv, which OVERRIDES the launcher's own default list, so a shard
    # missing here runs in no gate lane at all: test_node_suite.py runs the bare launcher but carries
    # the node_bridge marker the default pytest lane excludes.
    assert "tests/cross_surface_state.test.js" in check.NODE_LAYOUT_FILES
    boot_lane = next(lane for lane in lanes if lane.name == "pytest-boot")
    assert boot_lane.default is False
    assert boot_lane.steps[0].args == ["python3", "-m", "pytest", *check.pytest_files("boot"), "-m", "boot", "-q"]
    assert boot_lane.steps[0].env == (("YOMUX_CHECK_GO_ONLY", "1"), ("YOMUX_TEST_CPU_COUNT", browser_single_cpu), ("YOMUX_TEST_MEMORY_MB", check.pytest_memory_limit_mb(1, phase="phase-one")))
    browser_lane = next(lane for lane in lanes if lane.name == "pytest-browser")
    assert browser_lane.default is True
    assert browser_lane.steps[0].args == ["python3", "-m", "pytest", *check.pytest_files("boot"), "-m", "boot", "-q"]
    assert browser_lane.steps[0].env == (("YOMUX_CHECK_GO_ONLY", "1"), ("YOMUX_TEST_CPU_COUNT", browser_single_cpu), ("YOMUX_TEST_MEMORY_MB", check.pytest_memory_limit_mb(1, phase="phase-one")))
    assert browser_lane.steps[2].args == ["python3", "-m", "pytest", *check.pytest_files("browser"), "-n", browser_phase_workers, "--dist", "worksteal", "-m", "browser and not e2e and not boot and not visual_golden and not real_agent_urls", "-q"]
    assert browser_lane.steps[2].env == (("YOMUX_CHECK_GO_ONLY", "1"), ("YOMUX_TEST_CPU_COUNT", str(check.pytest_browser_phase_cpu_quota())), ("YOMUX_TEST_MEMORY_MB", check.pytest_memory_limit_mb(int(browser_phase_workers), phase="browser")), ("YOMUX_CHECK_CAPTURE_CPU_SECONDS", "1"))
    assert browser_lane.steps[3].args == ["python3", "-m", "pytest", *check.pytest_files("golden"), "-m", "visual_golden", "-q"]
    assert browser_lane.steps[3].env == (("YOMUX_CHECK_GO_ONLY", "1"), ("YOMUX_TEST_CPU_COUNT", browser_single_cpu), ("YOMUX_TEST_MEMORY_MB", check.pytest_memory_limit_mb(1, phase="browser")), ("YOMUX_CHECK_CAPTURE_CPU_SECONDS", "1"))
    gate_serial_lane = next(lane for lane in lanes if lane.name == "pytest-gate-serial")
    assert gate_serial_lane.run_last is True
    assert not check.pytest_files("gate_serial")
    assert "No enabled tests" in gate_serial_lane.steps[0].args[-1]
    e2e_lane = next(lane for lane in lanes if lane.name == "pytest-e2e")
    assert e2e_lane.default is True
    assert e2e_lane.steps[0].args == [
        "python3", "-m", "pytest", *check.pytest_files("e2e"), "-n", e2e_workers, "-m", "e2e",
        *[arg for nodeid in test_plan.BAZEL_GO_BROWSER_TESTS for arg in ("--deselect", nodeid)], "-q",
    ]
    assert e2e_lane.steps[0].env == (("YOMUX_CHECK_GO_ONLY", "1"), ("YOMUX_TEST_CPU_COUNT", e2e_cpu), ("YOMUX_TEST_MEMORY_MB", check.pytest_memory_limit_mb(int(e2e_workers), phase="phase-one")))
    assert "pytest-unit" not in {lane.name for lane in lanes}
    assert "pytest-socket" not in {lane.name for lane in lanes}
    bazel_lane = next(lane for lane in lanes if lane.name == "bazel-go")
    assert bazel_lane.steps[0].args == ["tools/run_bazel_tests.sh", "--jobs", check.bazel_job_count(), "--memory-mb", check.bazel_memory_limit_mb()]


def test_every_default_pytest_step_enforces_the_go_only_server_boundary():
    check = load_check_module()
    pytest_ids = (
        check.StepId.PYTEST_NONBROWSER,
        check.StepId.PYTEST_GATE_SERIAL,
        check.StepId.PYTEST_BOOT,
        check.StepId.PYTEST_BROWSER,
        check.StepId.PYTEST_BROWSER_GOLDEN,
        check.StepId.PYTEST_REAL_AGENT_URLS,
        check.StepId.PYTEST_E2E,
    )
    steps = check.step_catalog()
    for step_id in pytest_ids:
        step = steps[step_id]
        if step.args[:3] != ["python3", "-m", "pytest"]:
            assert "No enabled tests" in step.args[-1]
            continue
        assert ("YOMUX_CHECK_GO_ONLY", "1") in step.env, (step_id, step.env)
        cpu_limit = dict(step.env)["YOMUX_TEST_CPU_COUNT"]
        assert cpu_limit.isdigit() and int(cpu_limit) > 0, (step_id, step.env)


def test_heavy_lane_admission_includes_bazel_from_the_shared_lane_name_rule(monkeypatch):
    check = load_check_module()
    selected = [
        check.Lane("bazel-go", "Bazel", ()),
        check.Lane("pytest-e2e", "pytest", ()),
        check.Lane("node-layout", "Node", ()),
        check.Lane("whitespace", "Whitespace", ()),
    ]
    assert check.heavy_lane_names(selected) == ["bazel-go", "pytest-e2e"]

    verdict = SimpleNamespace(admitted=True)
    monkeypatch.setattr(check, "inotify_capacity_verdict", lambda: verdict)
    monkeypatch.setattr(check.latency_calibration, "platform_profile", lambda: {"uses_inotify_capacity": True})
    assert check.admit_inotify_capacity(selected) is verdict


def test_functional_host_diagnostics_reuses_shared_qualification_and_retains_evidence(monkeypatch, tmp_path):
    check = load_check_module()
    selected = [check.Lane("bazel-go", "Bazel", ())]
    qualification = {
        "qualified": False,
        "reasons": [{"signal": "cpu_stall_some_fraction", "measured": 0.5, "limit": 0.067}],
        "measurement": {"cpu_stall_some_fraction": 0.5},
    }
    calls = []

    def qualify(*, evidence_root):
        calls.append(evidence_root)
        return qualification

    monkeypatch.setattr(check.latency_calibration, "host_qualification", qualify)
    admission = check.measure_functional_host(selected, evidence_dir=tmp_path)

    assert admission is not None
    assert admission["required_by"] == ["bazel-go"]
    assert admission["qualified"] is False
    assert calls == [tmp_path]
    artifact = Path(admission["artifact"])
    assert artifact.is_file()
    assert json.loads(artifact.read_text(encoding="utf-8")) == {
        "nodeid": "tools/check.py::functional_host_diagnostics",
        "required_by": ["bazel-go"],
        "qualification": qualification,
        "stage": "functional_host_diagnostics",
    }


def test_every_node_shard_runs_in_the_gate_unless_one_owner_excludes_it():
    """A shard may leave the gate only through NODE_LAYOUT_EXCLUDED_FILES, in both list owners.

    The gate lane passes NODE_LAYOUT_FILES as argv and the launcher applies
    defaultGateExcludedSuiteFiles only when run bare, so these were two hand-maintained copies of one
    list. They drifted: share_theme.test.js and share_file_surface_replay.test.js ran in neither
    default lane while the gate still reported green.
    """

    shards = {path.name for path in (REPO_ROOT / "tests").glob("*.test.js")}
    shards.discard(Path(test_catalog.NODE_SHARD_LAUNCHER).name)
    excluded = set(test_catalog.NODE_LAYOUT_EXCLUDED_FILES)

    assert set(test_catalog.NODE_LAYOUT_FILES) == {f"tests/{name}" for name in shards} - excluded
    assert excluded <= {f"tests/{name}" for name in shards}, "excluding a shard that does not exist"

    launcher = (REPO_ROOT / "tests" / "layout_url.test.js").read_text(encoding="utf-8")
    _all_suite_files, excluded_block = launcher.split("const defaultGateExcludedSuiteFiles", 1)
    launcher_excluded = set(re.findall(r"'(tests/[^']+\.test\.js)'", excluded_block.split("]);", 1)[0]))
    assert launcher_excluded == excluded, "the launcher and the check catalog exclude different shards"


def test_editor_settings_shard_waits_for_its_async_catalog_before_summary():
    result = subprocess.run(
        ["node", "-e", """
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function(name, parent, main) {
  if (name === './browser_helpers/editor_preview_suite') {
    return {runEditorPreviewSuite: () => new Promise(resolve => setImmediate(() => {
      console.log('ASYNC_EDITOR_CATALOG_SETTLED');
      resolve();
    }))};
  }
  return originalLoad.apply(this, arguments);
};
require('./tests/editor_preview_settings.test.js');
"""],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert "ASYNC_EDITOR_CATALOG_SETTLED" in result.stdout, result.stdout
    assert "layout suite:" in result.stdout, result.stdout
    assert result.stdout.index("ASYNC_EDITOR_CATALOG_SETTLED") < result.stdout.index("layout suite:"), result.stdout


def test_editor_catalog_shards_own_each_unit_once_and_await_graph_metadata():
    result = subprocess.run(
        ["node", "-e", """
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
const registrations = [];
let pending = 0;
const test = label => registrations.push(label);
const testAsync = label => {
  registrations.push(label);
  pending++;
  return new Promise(resolve => setImmediate(() => { pending--; resolve(); }));
};
Module._load = function(name, parent, main) {
  if (name === './layout_test_helper') return {test, testAsync};
  return originalLoad.apply(this, arguments);
};
const {runEditorPreviewSuite} = require('./tests/browser_helpers/editor_preview_suite');
assert.equal(registrations.length, 0, 'importing a shared catalog cannot execute test units');
(async () => {
  for (let shardIndex = 0; shardIndex < 3; shardIndex++) {
    await runEditorPreviewSuite({shardIndex, shardCount: 3});
    assert.equal(pending, 0, 'the shard must await every async unit');
  }
  assert.ok(registrations.length > 0);
  assert.equal(new Set(registrations).size, registrations.length, 'each catalog unit belongs to exactly one shard');
  const {runEditorPreviewInfoGraphSuite} = require('./tests/browser_helpers/editor_preview_info_graph_suite');
  await runEditorPreviewInfoGraphSuite(test, testAsync);
  assert.equal(pending, 0, 'the graph helper must await its metadata unit');
})().catch(error => { console.error(error); process.exitCode = 1; });
"""],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.parametrize("mutation, expected_failure", [
    ("actual", ""),
    ("import", "cannot start unowned async units on import"),
    ("middle", "each async unit waits for its async predecessor"),
    ("return", "must await every async unit before returning"),
])
def test_layout_async_units_belong_to_their_awaited_suite(mutation, expected_failure):
    result = subprocess.run(
        ["node", "-e", """
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
const mutation = process.argv[1];
let pending = 0;
let count = 0;
Module._load = function(name) {
  if (name === './browser_helpers/layout_test_helper') return {
    test() { assert.equal(pending, 0, "each unit waits for its async predecessor"); },
    testAsync() {
      assert.equal(pending, 0, "each async unit waits for its async predecessor");
      count++;
      pending++;
      return new Promise(resolve => setImmediate(() => { pending--; resolve(); }));
    },
  };
  if (name === './tests/layout_async.test.js' && mutation !== 'actual') {
    const filename = require.resolve(name);
    let source = require('node:fs').readFileSync(filename, 'utf8');
    if (mutation === 'import') source += String.fromCharCode(10) + "testAsync('unowned import', async () => {});";
    if (mutation === 'middle') source = source.replace('await testAsync(', 'testAsync(');
    if (mutation === 'return') source += `
const originalOwner = module.exports.runLayoutAsyncSuite;
module.exports.runLayoutAsyncSuite = async () => {
  await originalOwner();
  testAsync('unowned final unit', async () => {});
};`;
    const catalog = new Module(filename, module);
    catalog.filename = filename;
    catalog.paths = Module._nodeModulePaths(require('node:path').dirname(filename));
    catalog._compile(source, filename);
    return catalog.exports;
  }
  return originalLoad.apply(this, arguments);
};
(async () => {
  for (const [path, owner] of [
    ['./tests/layout_async.test.js', 'runLayoutAsyncSuite'],
    ['./tests/tabber.test.js', 'runTabberSuite'],
    ['./tests/layout_restore.test.js', 'runLayoutRestoreSuite'],
  ]) {
    const catalog = require(path);
    assert.equal(pending, 0, `${path} cannot start unowned async units on import`);
    const before = count;
    await catalog[owner]();
    assert.ok(count > before, `${path} must retain its async units`);
    assert.equal(pending, 0, `${path} must await every async unit before returning`);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
""", mutation],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    if expected_failure:
        assert result.returncode == 1, result.stdout + result.stderr
        assert expected_failure in result.stderr
    else:
        assert result.returncode == 0, result.stdout + result.stderr


def test_removed_pane_drag_browser_gate_rejects_a_handle_in_the_loaded_product(tmp_path):
    source = REPO_ROOT / "tests/test_browser_dockview.py"
    target = next(node for node in ast.parse(source.read_text()).body
                  if isinstance(node, ast.FunctionDef) and node.name == "test_dockview_pane_drag_removed")
    loaded = False

    def load_product(*_args, **_kwargs):
        nonlocal loaded
        loaded = True

    browser = SimpleNamespace(execute_script=lambda *_args: int(loaded))
    scope = {
        "load_dockview_runtime_boot_fixture": load_product,
        "wait_for_dockview": lambda *_args, **_kwargs: None,
        "wait_for_dockview_tab_geometry": lambda *_args, **_kwargs: None,
    }
    exec(compile(ast.Module(body=[target], type_ignores=[]), str(source), "exec"), scope)
    with pytest.raises(AssertionError):
        scope[target.name](browser, tmp_path)
    assert loaded, "the browser gate must inspect the product instead of an empty document"


def test_focused_pytest_lanes_retain_only_nonduplicated_entry_points():
    check = load_check_module()
    lanes = {lane.name: lane for lane in check.lanes()}
    assert "pytest-unit" not in lanes
    assert "pytest-socket" not in lanes
    assert "pytest-browser-behavior" not in lanes
    assert lanes["pytest-boot"].steps[0].args == [
        "python3",
        "-m",
        "pytest",
        *check.pytest_files("boot"),
        "-m",
        "boot",
        "-q",
    ]
    assert lanes["pytest-boot"].steps[0] is lanes["pytest-browser"].steps[0]

def test_lane_specs_are_the_one_owner_of_names_defaults_and_shared_steps():
    check = load_check_module()
    built = check.lanes()
    assert [(lane.name, lane.label, lane.default) for lane in built] == [
        (spec.name, spec.label, spec.default) for spec in test_plan.LANE_SPECS
    ]
    browser_spec = test_plan.lane_spec("pytest-browser")
    assert browser_spec.prerequisites == ("pytest-boot",)
    assert browser_spec.phases == ("boot", "real_agent_urls", "browser", "golden")
    assert browser_spec.worker_class == "pytest-mixed"
    assert test_plan.resolved_lane_step_ids(browser_spec) == (
        "pytest-boot",
        "pytest-real-agent-urls",
        "pytest-browser",
        "pytest-browser-golden",
    )
    browser = next(lane for lane in built if lane.name == "pytest-browser")
    boot = next(lane for lane in built if lane.name == "pytest-boot")
    timing = next(lane for lane in built if lane.name == "pytest-gate-serial")
    assert browser.steps[0] is boot.steps[0]
    assert timing.run_last is True
    assert not check.pytest_files("gate_serial")
    assert "No enabled tests" in timing.steps[0].args[-1]
    gate_serial_nodes = {
        nodeid
        for relative in test_catalog.PYTEST_PHASE_FILES["gate_serial"]
        for nodeid, phase in test_catalog.test_definitions(REPO_ROOT / relative)
        if phase == "gate_serial"
    }
    assert gate_serial_nodes == set()

    default_step_owners = {}
    for spec in test_plan.LANE_SPECS:
        if not spec.default:
            continue
        for step_id in test_plan.resolved_lane_step_ids(spec):
            assert step_id not in default_step_owners, (
                step_id,
                default_step_owners.get(step_id),
                spec.name,
            )
            default_step_owners[step_id] = spec.name


def test_lane_spec_prerequisite_cycle_fails_closed(monkeypatch):
    cyclic = (
        test_plan.LaneSpec("first", "first", (), prerequisites=("second",)),
        test_plan.LaneSpec("second", "second", (), prerequisites=("first",)),
    )
    monkeypatch.setattr(test_plan, "LANE_SPECS", cyclic)
    with pytest.raises(ValueError, match="prerequisite cycle"):
        test_plan.resolved_lane_step_ids(cyclic[0])


def test_lane_registry_references_are_typed_total_and_fail_closed(monkeypatch):
    check = load_check_module()
    catalog = check.step_catalog()
    original_specs = test_plan.LANE_SPECS
    assert set(catalog) == set(test_plan.StepId)
    test_plan.validate_lane_specs(catalog)

    missing = dict(catalog)
    missing.pop(test_plan.StepId.WHITESPACE)
    with pytest.raises(ValueError, match="missing executable step IDs: whitespace"):
        test_plan.validate_lane_specs(missing)

    with pytest.raises(ValueError, match="duplicate step ID in executable catalog"):
        test_plan.validate_lane_specs([*catalog, test_plan.StepId.WHITESPACE])

    with pytest.raises(ValueError, match="extra executable step IDs: invented"):
        test_plan.validate_lane_specs([*catalog, "invented"])

    duplicated = (*test_plan.LANE_SPECS, test_plan.LaneSpec("second-whitespace", "second", (test_plan.StepId.WHITESPACE,)))
    monkeypatch.setattr(test_plan, "LANE_SPECS", duplicated)
    with pytest.raises(ValueError, match="duplicate step ID whitespace"):
        test_plan.validate_lane_specs(catalog)

    unknown_step = (test_plan.LaneSpec("unknown", "unknown", ("invented",)),)
    monkeypatch.setattr(test_plan, "LANE_SPECS", unknown_step)
    with pytest.raises(ValueError, match="unknown step ID in lane unknown"):
        test_plan.validate_lane_specs(catalog)

    drifted = tuple(
        replace(spec, phases=("browser",)) if spec.name == "pytest" else spec
        for spec in original_specs
    )
    monkeypatch.setattr(test_plan, "LANE_SPECS", drifted)
    with pytest.raises(ValueError, match="test phase drift in lane pytest"):
        test_plan.validate_lane_specs(catalog)


def test_browser_capability_preflight_names_missing_dependency_browser_and_driver(monkeypatch, tmp_path):
    check = load_check_module()
    monkeypatch.setattr(check.docker_image, "container_available", lambda _root, **_kwargs: (False, "host-only test"))
    monkeypatch.setattr(check.importlib.util, "find_spec", lambda _name: None)
    assert check.browser_capability_preflight().component == "dependency"

    monkeypatch.setattr(check.importlib.util, "find_spec", lambda _name: object())
    def missing_browser():
        raise BrowserUnavailable("browser", "browser unavailable")

    monkeypatch.setattr(check, "resolve_browser_executables", missing_browser)
    assert check.browser_capability_preflight().component == "browser"

    def missing_driver():
        raise BrowserUnavailable("driver", "driver unavailable")

    monkeypatch.setattr(check, "resolve_browser_executables", missing_driver)
    assert check.browser_capability_preflight().component == "driver"


def test_browser_capability_preflight_runs_in_the_container_execution_environment(monkeypatch):
    check = load_check_module()
    monkeypatch.setattr(check.docker_image, "container_available", lambda _root, **_kwargs: (True, "docker"))
    completed = subprocess.CompletedProcess(
        args=[],
        returncode=0,
        stdout=check.BrowserCapabilityDiagnostic(True, "ready", "container capabilities").json_text() + "\n",
        stderr="",
    )
    monkeypatch.setattr(check.subprocess, "run", lambda *args, **kwargs: completed)

    diagnostic = check.browser_capability_preflight()

    assert diagnostic == check.BrowserCapabilityDiagnostic(True, "ready", "container capabilities")


def test_browser_capability_preflight_reports_container_probe_failure(monkeypatch):
    check = load_check_module()
    monkeypatch.setattr(check.docker_image, "container_available", lambda _root, **_kwargs: (True, "docker"))
    completed = subprocess.CompletedProcess(args=[], returncode=2, stdout="", stderr="docker probe failed\n")
    monkeypatch.setattr(check.subprocess, "run", lambda *args, **kwargs: completed)

    diagnostic = check.browser_capability_preflight()

    assert diagnostic.component == "environment"
    assert diagnostic.detail == "isolated test environment probe failed: docker probe failed"


def test_requested_browser_lane_preflight_refuses_before_any_step(monkeypatch, capsys, tmp_path):
    check = load_check_module()
    monkeypatch.setattr(check, "measure_functional_host", lambda _selected, *, evidence_dir: {"qualified": True})
    monkeypatch.setattr(
        check,
        "browser_capability_preflight",
        lambda _execution: check.BrowserCapabilityDiagnostic(False, "driver", "missing exact driver"),
    )
    monkeypatch.setattr(check, "run_parallel", lambda _lanes: pytest.fail("lane must not start"))
    monkeypatch.setattr(check, "run_with_early_browser_phases", lambda *_args, **_kwargs: pytest.fail("lane must not start"))
    report = check.performance_report_path("")
    assert check.main(["--lane", "pytest-browser", "--no-tool-guard", "--performance-report", str(report)]) == check.EXIT_LANE_FAILED
    payload = json.loads(report.read_text())
    assert payload["preflight"]["available"] is False
    assert payload["lanes"] == []
    assert "BROWSER PREFLIGHT FAILED [driver]: missing exact driver" in capsys.readouterr().err


def test_qualified_native_browser_lane_memory_preflight_refuses_before_admission(monkeypatch, capsys, tmp_path):
    check = load_check_module()
    monkeypatch.setattr(check, "schedulable_memory_bytes", lambda: int(1.249 * 1024**3))
    monkeypatch.setattr(check, "measure_functional_host", lambda _selected, *, evidence_dir: {"qualified": True})
    monkeypatch.setattr(check, "browser_capability_preflight", lambda *_args: pytest.fail("qualified-native must not probe Docker"))
    monkeypatch.setattr(check.bazel_execution_contract.bazel_native, "NativeGateSession", lambda *_args, **_kwargs: pytest.fail("memory preflight must precede native admission"))
    monkeypatch.setattr(check, "run_functional_lanes", lambda *_args, **_kwargs: pytest.fail("memory preflight must precede lanes"))
    report = tmp_path / "report.json"

    result = check.main([
        "--execution", "qualified-native", "--lane", "pytest-browser", "--no-tool-guard",
        "--performance-report", str(report),
    ])

    assert result == check.EXIT_LANE_FAILED
    payload = json.loads(report.read_text())
    assert payload["preflight"] == {
        "available": False,
        "component": "memory",
        "detail": "browser tests need at least 1024 MiB within the 80% memory budget",
    }
    assert payload["lanes"] == []
    assert "CHECK REFUSED: browser tests need at least 1024 MiB" in capsys.readouterr().err


def test_catalog_and_collection_share_filename_marker_owner():
    assert test_catalog.automatic_test_markers is test_plan.automatic_test_markers
    assert test_catalog.PHASE_MARKER_PRECEDENCE is test_plan.PHASE_MARKER_PRECEDENCE
    assert test_plan.automatic_test_markers("test_browser_new.py") == ("browser", "socket")
    assert test_plan.automatic_test_markers("test_new.py") == ()


def test_html_viewedit_regressions_are_mandatory_in_default_browser_phase():
    path = "tests/test_browser_html_viewedit.py"
    assert path in test_catalog.pytest_files("browser")
    markers = dict(test_catalog.test_metadata(REPO_ROOT / path))
    phases = dict(test_catalog.test_definitions(REPO_ROOT / path))
    for name in (
        "test_html_example_can_be_edited_in_viewedit",
        "test_touch_html_example_places_caret_in_rendered_text_without_the_keyboard_popup",
        "test_html_viewedit_shows_the_page_while_editing_loads",
        "test_html_viewedit_caret_does_not_reflow_textedit_wrap",
        "test_html_viewedit_and_textedit_mirror_selections",
        "test_html_viewedit_and_textedit_mirror_across_inline_markup",
    ):
        node_id = f"{path}::{name}"
        assert phases[node_id] == "browser"
        assert "required_browser" in markers[node_id]
    markdown_path = "tests/test_browser_editor.py"
    markdown_node = f"{markdown_path}::test_markdown_viewedit_and_textedit_mirror_selections"
    assert dict(test_catalog.test_definitions(REPO_ROOT / markdown_path))[markdown_node] == "browser"
    assert "required_browser" in dict(test_catalog.test_metadata(REPO_ROOT / markdown_path))[markdown_node]


def test_check_runner_shares_one_concurrent_cpu_budget_between_pytest_and_bazel(monkeypatch):
    check = load_check_module()
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS", raising=False)
    monkeypatch.delenv("YOLOMUX_CHECK_CPU_PERCENT", raising=False)
    monkeypatch.setattr(check.platform, "system", lambda: "Linux")

    # Pytest and Bazel split the total schedulable CPU budget evenly.
    expected = {
        4: ("1", "1", "1"),
        10: ("2", "1", "2"),
        14: ("3", "2", "2"),
        32: ("8", "5", "3"),
    }
    for cores, counts in expected.items():
        monkeypatch.setattr(check.os, "cpu_count", lambda: 64)
        monkeypatch.setattr(check.os, "sched_getaffinity", lambda _pid, cores=cores: set(range(cores)), raising=False)
        assert check.pytest_worker_counts() == counts

    monkeypatch.setenv("YOLOMUX_PYTEST_WORKERS", "5,3,1")
    assert check.pytest_worker_counts() == ("5", "3", "1")

    # The platform no longer changes the shared-box default.
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS", raising=False)
    monkeypatch.setattr(check.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(check.os, "cpu_count", lambda: 8)
    monkeypatch.setattr(check.os, "sched_getaffinity", lambda _pid: set(range(8)), raising=False)
    assert check.pytest_worker_counts() == ("2", "1", "1")

    monkeypatch.setattr(check.os, "sched_getaffinity", lambda _pid: (_ for _ in ()).throw(OSError("unavailable")), raising=False)
    assert check.pytest_worker_counts() == ("2", "1", "1")


def test_check_runner_cpu_percent_knob_tunes_the_worker_budget(monkeypatch):
    check = load_check_module()
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS", raising=False)
    monkeypatch.delenv("YOLOMUX_CHECK_CPU_PERCENT", raising=False)
    monkeypatch.setattr(check.platform, "system", lambda: "Linux")
    monkeypatch.setattr(check.os, "cpu_count", lambda: 32)
    monkeypatch.setattr(check.os, "sched_getaffinity", lambda _pid: set(range(32)), raising=False)

    # Explicit argument (the --cpu-percent flag path) wins.
    assert check.pytest_worker_counts(cpu_percent=50) == ("4", "2", "2")
    assert check.pytest_worker_counts(cpu_percent=100) == ("8", "5", "3")
    assert check.bazel_job_count(cpu_percent=50) == "6"
    assert check.bazel_job_count(cpu_percent=100) == "16"

    # Environment knob applies when no explicit argument is given.
    monkeypatch.setenv("YOLOMUX_CHECK_CPU_PERCENT", "25")
    assert check.pytest_worker_counts() == ("2", "1", "1")
    assert check.bazel_job_count() == "2"

    # The floor keeps every pool alive at tiny percentages.
    monkeypatch.setenv("YOLOMUX_CHECK_CPU_PERCENT", "1")
    assert check.pytest_worker_counts() == ("1", "1", "1")

    # Serial still forces one worker per pool regardless of percent.
    assert check.pytest_worker_counts(serial=True, cpu_percent=100) == ("1", "1", "1")

    for invalid in ("0", "101", "abc", "-5"):
        monkeypatch.setenv("YOLOMUX_CHECK_CPU_PERCENT", invalid)
        with pytest.raises(ValueError):
            check.pytest_worker_counts()


def test_bazel_job_count_is_explicit_and_serializable(monkeypatch):
    check = load_check_module()
    monkeypatch.delenv("YOLOMUX_BAZEL_JOBS", raising=False)
    monkeypatch.setattr(check, "schedulable_cpu_count", lambda: 24)
    assert check.bazel_job_count() == "12"
    assert check.bazel_job_count(cpu_percent=50) == "5"
    assert check.bazel_job_count(cpu_percent=1) == "1"
    assert check.bazel_job_count(serial=True) == "1"

    monkeypatch.setenv("YOLOMUX_BAZEL_JOBS", "4")
    assert check.bazel_job_count() == "4"
    monkeypatch.delenv("YOLOMUX_BAZEL_JOBS")
    monkeypatch.setenv("YOLOMUX_PYTEST_WORKERS", "5,3,1")
    assert check.bazel_job_count() == "15"
    monkeypatch.setenv("YOLOMUX_BAZEL_JOBS", "4")
    assert check.pytest_worker_counts() == ("5", "3", "1")
    assert check.bazel_job_count(serial=True) == "1"

    # An explicit resource override wins over the default aggregate budget.
    monkeypatch.setattr(check, "schedulable_cpu_count", lambda: 24)
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS")
    monkeypatch.setenv("YOLOMUX_BAZEL_JOBS", "23")
    assert check.pytest_worker_counts() == ("1", "1", "1")
    assert check.bazel_job_count() == "23"
    monkeypatch.setenv("YOLOMUX_BAZEL_JOBS", "1")
    monkeypatch.setenv("YOLOMUX_PYTEST_WORKERS", "20,5,1")
    assert check.pytest_worker_counts() == ("20", "5", "1")
    assert check.bazel_job_count() == "1"

    for invalid in ("0", "-1", "abc"):
        monkeypatch.setenv("YOLOMUX_BAZEL_JOBS", invalid)
        with pytest.raises(ValueError):
            check.bazel_job_count()


@pytest.mark.parametrize("total_budget,bazel_jobs,expected_workers", [
    (24, 4, ("10", "6", "4")),
    (24, 10, ("6", "4", "3")),
    (32, 13, ("9", "6", "4")),
    (4, 1, ("1", "1", "1")),
])
def test_explicit_bazel_jobs_keep_pytest_worker_allocation_with_owned_container_cpu(monkeypatch, total_budget, bazel_jobs, expected_workers):
    check = load_check_module()
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS", raising=False)
    monkeypatch.setattr(check, "concurrent_test_cpu_budget", lambda _percent=None: total_budget)
    monkeypatch.setenv("YOLOMUX_BAZEL_JOBS", str(bazel_jobs))
    workers = check.pytest_worker_counts()
    assert workers == expected_workers
    assert check.bazel_job_count() == str(bazel_jobs)
    catalog = check.step_catalog()
    pool_ids = (check.StepId.PYTEST_NONBROWSER, check.StepId.PYTEST_BROWSER, check.StepId.PYTEST_E2E)
    cpu_limits = tuple(dict(catalog[step_id].env)["YOMUX_TEST_CPU_COUNT"] for step_id in pool_ids)
    nonbrowser, browser, e2e = map(int, workers)
    browser_phase_quota = check.pytest_browser_phase_cpu_quota()
    assert cpu_limits == (str(nonbrowser), str(browser_phase_quota), str(e2e * 2))
    phase_one_cpu = check.phase_one_pytest_cpu_quota(workers) + bazel_jobs
    browser_phase_cpu = browser_phase_quota + 4
    assert phase_one_cpu <= max(6, total_budget)
    if total_budget - bazel_jobs >= 5:
        assert phase_one_cpu == total_budget
    assert browser_phase_cpu <= max(6, total_budget)


def test_explicit_bazel_default_pytest_quota_property_matrix(monkeypatch):
    check = load_check_module()
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS", raising=False)
    for total_budget in range(1, 65):
        monkeypatch.setattr(check, "concurrent_test_cpu_budget", lambda _percent=None: total_budget)
        for bazel_jobs in range(1, total_budget + 5):
            monkeypatch.setenv("YOLOMUX_BAZEL_JOBS", str(bazel_jobs))
            workers = check.pytest_worker_counts()
            nonbrowser, browser, e2e = map(int, workers)
            quota = check.phase_one_pytest_cpu_quota(workers)
            remaining = total_budget - bazel_jobs
            assert check.bazel_job_count() == str(bazel_jobs)
            assert min(nonbrowser, browser, e2e) >= 1
            if remaining < 5:
                assert workers == ("1", "1", "1")
                assert quota == 5
            else:
                assert quota <= remaining, (total_budget, bazel_jobs, workers)


def test_explicit_bazel_quota_fit_preserves_default_and_explicit_pytest_workers(monkeypatch):
    check = load_check_module()
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS", raising=False)
    monkeypatch.delenv("YOLOMUX_BAZEL_JOBS", raising=False)
    monkeypatch.setattr(check, "concurrent_test_cpu_budget", lambda _percent=None: 32)
    assert check.pytest_worker_counts() == ("8", "5", "3")
    assert check.pytest_cpu_limits(check.pytest_worker_counts()) == ("8", "10", "6")
    assert check.bazel_job_count() == "16"
    monkeypatch.setenv("YOLOMUX_BAZEL_JOBS", "4")
    for override, expected in (("7", ("7", "7", "7")), ("20,5,1", ("20", "5", "1"))):
        monkeypatch.setenv("YOLOMUX_PYTEST_WORKERS", override)
        assert check.pytest_worker_counts() == expected
        assert check.bazel_job_count() == "4"
    assert check.pytest_worker_counts(serial=True) == ("1", "1", "1")
    assert check.bazel_job_count(serial=True) == "1"


def test_bazel_memory_limit_shares_the_test_budget_and_honors_override(monkeypatch):
    check = load_check_module()
    monkeypatch.delenv("YOMUX_BAZEL_MEMORY_MB", raising=False)
    monkeypatch.delenv("YOLOMUX_BAZEL_MEMORY_MB", raising=False)
    monkeypatch.delenv("YOMUX_BAZEL_JOBS", raising=False)
    monkeypatch.delenv("YOLOMUX_BAZEL_JOBS", raising=False)
    monkeypatch.delenv("YOMUX_TEST_MEMORY_MB", raising=False)
    monkeypatch.setattr(check, "schedulable_cpu_count", lambda: 24)
    monkeypatch.setattr(check, "schedulable_memory_bytes", lambda: 16 * 1024 * 1024 * 1024)

    assert check.bazel_memory_limit_mb() == "7489"
    # A 50% CPU budget also lowers this action's share of the parallel memory budget.
    assert check.bazel_memory_limit_mb(cpu_percent=50) == "6553"
    assert check.bazel_memory_limit_mb(serial=True) == "13107"

    monkeypatch.setenv("YOLOMUX_BAZEL_JOBS", "4")
    # The first phase accounts for its four Bazel jobs, Python pools, and one-worker boot smoke.
    assert check.bazel_memory_limit_mb() == "2759"
    monkeypatch.setenv("YOLOMUX_BAZEL_MEMORY_MB", "2048")
    assert check.bazel_memory_limit_mb() == "2048"
    monkeypatch.setenv("YOLOMUX_BAZEL_MEMORY_MB", "512")
    with pytest.raises(ValueError):
        check.bazel_memory_limit_mb()

    monkeypatch.delenv("YOLOMUX_BAZEL_JOBS")
    monkeypatch.delenv("YOLOMUX_BAZEL_MEMORY_MB")
    monkeypatch.delenv("YOLOMUX_TEST_MEMORY_MB", raising=False)
    assert check.pytest_memory_limit_mb(6) == "3744"
    assert check.pytest_memory_limit_mb(4) == "2496"
    assert check.pytest_memory_limit_mb(2) == "1248"
    assert check.pytest_memory_limit_mb(1, serial=True) == "13107"
    monkeypatch.setenv("YOLOMUX_TEST_MEMORY_MB", "2048")
    assert check.pytest_memory_limit_mb(6) == "2048"
    monkeypatch.setenv("YOLOMUX_TEST_MEMORY_MB", "512")
    with pytest.raises(ValueError):
        check.pytest_memory_limit_mb(6)


@pytest.mark.parametrize("native", [False, True])
def test_bazel_e2e_actions_install_private_agent_environment(tmp_path, request, native):
    """The shared Bazel helper must replace inherited client roots per action."""
    action_tmp = tmp_path / "bazel-test-tmp"
    action_tmp.mkdir()
    foreign_root = tmp_path / "foreign-host-root"
    environment = fixture_environment(request, {
        "TEST_TMPDIR": str(action_tmp),
        "HOME": str(foreign_root / "home"),
        "XDG_CONFIG_HOME": str(foreign_root / "config"),
        "XDG_DATA_HOME": str(foreign_root / "data"),
        "XDG_STATE_HOME": str(foreign_root / "state"),
        "CODEX_HOME": str(foreign_root / "codex"),
    }, native=native)
    use_short_fixture = "YOMUX_NATIVE_SHORT_TMPDIR" in environment
    assert not native or use_short_fixture
    if use_short_fixture:
        native_root = Path(environment["YOMUX_NATIVE_SHORT_TMPDIR"])
        assert native_root.parent == short_temp_base()
    script = (
        "set -eu; . tools/bazel_test_common.sh; bazel_test_prepare_environment; "
        "printf '%s\\n' "
        '"HOME=$HOME" "XDG_CONFIG_HOME=$XDG_CONFIG_HOME" "XDG_DATA_HOME=$XDG_DATA_HOME" '
        '"XDG_STATE_HOME=$XDG_STATE_HOME" "XDG_CACHE_HOME=$XDG_CACHE_HOME" "CODEX_HOME=$CODEX_HOME" '
        '"CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_DIR" "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" "TMPDIR=$TMPDIR" '
        '"YOLOMUX_BAZEL_TMPDIR=$YOLOMUX_BAZEL_TMPDIR" '
        '"YOLOMUX_BAZEL_TEST=$YOLOMUX_BAZEL_TEST"'
    )
    completed = subprocess.run(
        [fixture_executable("bash"), "-c", script], cwd=REPO_ROOT, env=environment, capture_output=True, text=True, check=False
    )
    assert completed.returncode == 0, completed.stderr
    values = dict(line.split("=", 1) for line in completed.stdout.splitlines())
    expected_root = native_root if use_short_fixture else action_tmp / "yolomux-agent-environment"
    expected = {
        "HOME": expected_root / "home",
        "XDG_CONFIG_HOME": expected_root / "xdg-config",
        "XDG_DATA_HOME": expected_root / "xdg-data",
        "XDG_STATE_HOME": expected_root / "xdg-state",
        "XDG_CACHE_HOME": expected_root / "xdg-cache",
        "CODEX_HOME": expected_root / "codex-home",
        "CLAUDE_CONFIG_DIR": expected_root / "claude-config",
        "XDG_RUNTIME_DIR": expected_root / "xdg-runtime",
    }
    assert {name: Path(value) for name, value in values.items() if name not in {"YOLOMUX_BAZEL_TEST", "TMPDIR", "YOLOMUX_BAZEL_TMPDIR"}} == expected
    assert values["TMPDIR"] == values["YOLOMUX_BAZEL_TMPDIR"]
    short_tmpdir = Path(values["TMPDIR"])
    assert short_tmpdir.parent == (native_root if use_short_fixture else short_temp_base())
    assert len(os.fsencode(short_tmpdir)) < 80
    assert not short_tmpdir.exists(), "the action-owned short temp root must be removed at shell exit"
    assert values["YOLOMUX_BAZEL_TEST"] == "1"
    assert all(path.is_dir() and path.stat().st_mode & 0o777 == 0o700 for path in expected.values())
    assert not foreign_root.exists()


@pytest.mark.parametrize("mode,reuse", [("native", "no"), ("native", "yes"), ("container", "no"), ("container", "yes")])
def test_bazel_action_environment_contract_runs_in_each_mode(tmp_path, request, mode, reuse):
    environment = fixture_environment(request, {
        "PATH": os.environ["PATH"],
        "TEST_TMPDIR": str(tmp_path),
        "YOMUX_BAZEL_EXECUTION": mode,
        "YOMUX_BAZEL_REUSE_TEST_RESULTS": reuse,
        "GOWORK": "off", "GO111MODULE": "on", "GOTOOLCHAIN": "local",
        "GOPROXY": "https://proxy.golang.org,direct" if mode == "native" else "off",
        "GOSUMDB": "sum.golang.org" if mode == "native" else "off",
        "YOMUX_TEST_CONTAINER": "0" if mode == "native" else "1",
        "GOPATH": "", "GOCACHE": "", "GOMODCACHE": "",
    })
    if mode == "container":
        prefix = "/tmp/yomux-bazel-private"
        environment.update({
            "GOPATH": prefix + "/go-path",
            "GOCACHE": prefix + "/go-cache",
            "GOMODCACHE": "/opt/yomux-go-mod-cache",
        })
    result = subprocess.run([fixture_executable("bash"), "tools/bazel_action_environment_test.sh"], cwd=REPO_ROOT, env=environment, capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr


def test_bazel_browser_and_agent_wrappers_use_the_shared_action_environment():
    for relative in (
        "tools/bazel_agent_status_docker_e2e.sh",
        "tools/bazel_go_stats_browser_docker_e2e.sh",
        "tools/run_go_browser_e2e.sh",
    ):
        source = (REPO_ROOT / relative).read_text(encoding="utf-8")
        assert "bazel_test_prepare_environment" in source, relative


def test_docker_backed_bazel_wrappers_prepare_only_inside_the_disposable_container():
    for relative in (
        "tools/bazel_agent_status_docker_e2e.sh",
        "tools/bazel_go_stats_browser_docker_e2e.sh",
    ):
        source = (REPO_ROOT / relative).read_text(encoding="utf-8")
        assert "bazel_test_prepare_environment" in source, relative
        assert "if bazel_test_in_container" not in source, relative
        assert "docker run" not in source, relative


def test_module_bazel_uses_pinned_sdk_and_supported_platform_checksums():
    module = (REPO_ROOT / "MODULE.bazel").read_text(encoding="utf-8")
    assert 'version = "1.27.1"' in module
    assert 'version = "0.64.0"' in module
    assert 'version = "0.54.0"' in module
    for platform, sha256 in (
        ("linux_amd64", "63d339f0da5ab53635a56f2490a7984dfe12dfcff22ad749f63edaf590168445"),
        ("linux_arm64", "3450b45a3f9ee8568792736a5c5e70a1f2e9b36c35a8f74958c03e51d7d92bec"),
        ("darwin_amd64", "8f8f52c6649542cf027bbc9b9c68d1ec042f9f34808a40413f0b8b3f66f3caa4"),
        ("darwin_arm64", "ee215d57e0ec269c60cc9ceca68e6bda321ba9ee5afe24f4b0988703c2d87d12"),
    ):
        assert f'"{platform}":' in module and sha256 in module
    assert 'bazel_dep(name = "rules_shell"' in module
    assert Path("MODULE.bazel.lock").is_file()
    assert not Path("WORKSPACE").exists()


@pytest.mark.parametrize("freshness, expected", [([], "no"), (["--reuse-test-results"], "auto"), (["--rerun-tests"], "no"), (["--cache=off", "--reuse-test-results"], "no")])
def test_bazel_runner_removes_private_output_root_after_bazel_exits(tmp_path, freshness, expected):
    fake_bin = tmp_path / "bin"
    fake_bin.mkdir()
    probe_path = tmp_path / "bazel-root"
    cache_probe = tmp_path / "bazel-cache-mode"
    fake_bazel = fake_bin / "bazel"
    fake_bazel.write_text(
        fixture_script("#!/bin/sh\n"
        'if [ "$1" = --version ]; then printf "bazel 9.2.0\\n"; exit 0; fi\n'
        "symlink_prefix=\"\"\n"
        "for argument in \"$@\"; do\n"
        "  case \"$argument\" in\n"
        '    --cache_test_results=*) printf "%s\\n" "$argument" >> "$BAZEL_FRESHNESS_PROBE" ;;\n'
        "    --symlink_prefix=*) symlink_prefix=\"${argument#--symlink_prefix=}\"; printf '%s\\n' \"$symlink_prefix\" > \"$BAZEL_CLEANUP_PROBE\" ;;\n"
        "  esac\n"
        "done\n"
        "output_root=\"${symlink_prefix%/*}\"\n"
        "mkdir -p \"$output_root/readonly/nested\"\n"
        "printf '%s\\n' generated >\"$output_root/readonly/nested/file\"\n"
        "chmod 0555 \"$output_root/readonly\"\n"
        "exit 0\n"),
        encoding="utf-8",
    )
    fake_bazel.chmod(0o700)
    environment = {
        **os.environ,
        "PATH": f"{fake_bin}:{os.environ['PATH']}",
        "BAZEL_CLEANUP_PROBE": str(probe_path),
        "BAZEL_FRESHNESS_PROBE": str(cache_probe),
        "YOMUX_TEST_CONTAINER": "0",
        "YOLOMUX_TEST_CONTAINER": "0",
    }
    completed = subprocess.run(
        ["tools/run_bazel_tests.sh", "--execution", "native", "--jobs", "1", "--target", "//:go_tests", *freshness, "--", "--cache_test_results=yes"],
        cwd=REPO_ROOT,
        env=environment,
        text=True,
        capture_output=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr or completed.stdout
    symlink_prefix = Path(probe_path.read_text(encoding="utf-8").strip())
    assert symlink_prefix.name == "bazel-"
    output_root = symlink_prefix.parent
    assert not output_root.exists(), completed.stdout
    assert cache_probe.read_text().splitlines()[-1] == "--cache_test_results=" + expected


@pytest.mark.parametrize("missing", ["MODULE.bazel", "MODULE.bazel.lock", "go.mod", "go.sum"])
def test_native_wrapper_refuses_missing_identity_input_before_bazel_execution(tmp_path, missing):
    checkout = tmp_path / "checkout"
    tools = checkout / "tools"
    tools.mkdir(parents=True)
    for name in ("run_bazel_tests.sh", "bazel_test_common.sh", "product_environment.sh"):
        shutil.copy2(REPO_ROOT / "tools" / name, tools / name)
    for name in (".bazelversion", "MODULE.bazel", "MODULE.bazel.lock", "go.mod", "go.sum"):
        if name != missing:
            (checkout / name).write_bytes((REPO_ROOT / name).read_bytes())
    command_directory = tmp_path / "bin"
    command_directory.mkdir()
    bazel = command_directory / "bazel"
    version = (checkout / ".bazelversion").read_text().strip()
    bazel.write_text(fixture_script("#!/bin/sh\n"
        'if [ "$1" = --version ]; then printf "bazel ' + version + '\\n"; exit 0; fi\n'
        'printf "unexpected build\\n" > "$NATIVE_INPUT_BUILD_PROBE"\n'), encoding="utf-8")
    bazel.chmod(0o700)
    build_probe = tmp_path / "unexpected-build"
    environment = dict(os.environ, PATH=str(command_directory) + ":" + os.environ["PATH"],
        NATIVE_INPUT_BUILD_PROBE=str(build_probe), YOMUX_TEST_CONTAINER="0", YOLOMUX_TEST_CONTAINER="0")
    wrapper = str(tools / "run_bazel_tests.sh")
    help_result = subprocess.run([wrapper, "--help"], cwd=checkout, env=environment, capture_output=True, text=True)
    assert help_result.returncode == 0, help_result.stderr
    result = subprocess.run([wrapper, "--execution", "native", "--jobs", "1", "--target", "//:go_tests"],
        cwd=checkout, env=environment, capture_output=True, text=True)
    assert result.returncode != 0
    assert str(checkout / missing) in result.stderr
    assert not build_probe.exists()


def test_bazel_runner_uses_a_persistent_action_cache_and_private_output_roots():
    runner = (REPO_ROOT / "tools" / "run_bazel_tests.sh").read_text(encoding="utf-8")
    outer = (REPO_ROOT / "docker" / "run-tests.sh").read_text(encoding="utf-8")
    build = (REPO_ROOT / "BUILD.bazel").read_text(encoding="utf-8")
    assert 'mktemp -d /tmp/yomux-bazel-run.' in runner
    assert 'if [ "$execution" != native ] && ! bazel_test_in_container; then' in runner
    assert 'native_sdk_args+=("--@rules_go//go/toolchain:sdk_version=$native_sdk_version")' in runner
    assert 'native_test_filter_args+=(--test_tag_filters=-requires_chrome)' in runner
    assert '"requires_chrome"' in build
    assert '--disk_cache=/var/cache/yomux-bazel' in runner
    assert 'test_result_cache="$(python3 "$REPO_ROOT/tools/bazel_execution_contract.py" --test-result-cache "$reuse_test_results")"' in runner
    assert 'reuse_test_results=yes' in runner
    assert '--cache_test_results="$test_result_cache"' in runner
    assert 'product_env_assign "BAZEL_CPU_COUNT=$jobs"' in runner
    assert 'product_env_print BAZEL_CACHE' in outer
    assert 'cpu_args+=(--cpu-period=10000 --cpu-quota="${cpu_limit}0000")' in outer
    assert 'product_env_print TEST_CPU_COUNT' in outer
    assert 'product_env_print BAZEL_CPU_COUNT' in outer
    assert 'product_env_print TEST_MEMORY_MB' in outer
    assert 'product_env_print BAZEL_MEMORY_MB' in outer
    assert '--memory="$memory_limit_bytes"' in outer
    assert '--memory-swap="$memory_limit_bytes"' in outer
    assert 'cache_parent="/tmp/yomux-bazel-cache-' in outer
    assert '--cap-add=CHOWN' in outer
    assert '--network none' in outer
    assert 'flock -x "$cache_parent/.partition-provision.lock" docker run' in outer
    assert 'cache_provision_user=0:0' in outer
    assert 'if [ "$rootless_docker" = 0 ]; then' in outer
    assert 'product_env_print IMAGE_RUNNER_UID' in outer
    assert 'product_env_print IMAGE_RUNNER_GID' in outer
    assert '--user="$cache_provision_user"' in outer
    assert '".partition-init-"+uuid.uuid4().hex' in outer
    assert 'os.chown(staging,uid,gid)' in outer
    assert 'os.rename(staging,path)' in outer


def test_bazel_runner_rejects_conflicting_freshness_options():
    completed = subprocess.run(
        ["tools/run_bazel_tests.sh", "--rerun-tests", "--reuse-test-results"],
        cwd=REPO_ROOT,
        text=True,
        capture_output=True,
        check=False,
    )
    assert completed.returncode == 2
    assert "conflicting freshness options" in completed.stderr


def test_every_declared_go_test_is_in_the_canonical_bazel_test_suites():
    """A Go test must not build successfully while escaping //:go_tests."""

    root_build = (REPO_ROOT / "BUILD.bazel").read_text(encoding="utf-8")
    suite_text = root_build.split('name = "go_unit_tests"', 1)[1].split('name = "go_tests"', 1)[0]
    race_text = root_build.split('name = "go_race_tests"', 1)[1].split('name = "go_tests"', 1)[0]
    aggregate_text = root_build.split('name = "go_tests"', 1)[1].split("\n)\n", 1)[0]
    go_files: list[Path] = []

    def fail_walk(error: OSError) -> None:
        raise error

    for parent, directories, filenames in os.walk(REPO_ROOT, onerror=fail_walk):
        directories[:] = [
            name
            for name in directories
            if name != ".git" and not name.startswith("bazel-") and ".agent-edit.lock" not in name
        ]
        go_files.extend(Path(parent) / name for name in filenames if name.endswith(".go"))
    declared_packages = sorted({path.parent for path in go_files})
    assert declared_packages
    for package in declared_packages:
        package_build = package / "BUILD.bazel"
        assert package_build.is_file(), f"Go package has no Bazel BUILD file: {package}"
        package_text = package_build.read_text(encoding="utf-8")
        for test_name in re.findall(r'go_test\(\s*name = "([^"]+)"', package_text, re.DOTALL):
            label = f'"//{package.relative_to(REPO_ROOT).as_posix()}:{test_name}"'
            assert label in suite_text or label in race_text or label in aggregate_text, label


def test_check_runner_launches_slowest_lanes_first(monkeypatch):
    check = load_check_module()
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS", raising=False)
    monkeypatch.delenv("YOLOMUX_CHECK_CPU_PERCENT", raising=False)

    default_lanes = [lane for lane in check.lanes() if lane.default]
    ordered = [lane.name for lane in check.slowest_first(default_lanes)]

    assert ordered[0] == "pytest-browser"
    assert ordered[1] == "pytest-e2e"
    assert ordered[2] == "pytest"
    assert ordered[3] == "bazel-go"
    assert ordered[-2] == "whitespace"
    assert ordered[-1] == "pytest-gate-serial"
    # Every default lane survives the reordering exactly once.
    assert sorted(ordered) == sorted(lane.name for lane in default_lanes)
    events = []
    parallel_lane = check.Lane("parallel", "parallel", ())
    final_lane = check.Lane("timing", "timing", (), run_last=True)

    def run(mode):
        def record(selected, **_kwargs):
            events.append((mode, [lane.name for lane in selected]))
            return [check.LaneResult(lane.name, lane.label, True, 0.0, "") for lane in selected]
        return record

    monkeypatch.setattr(check, "run_parallel", run("parallel"))
    monkeypatch.setattr(check, "run_serial", run("serial"))
    results = check.run_functional_lanes([parallel_lane, final_lane], serial=False)
    assert events == [("parallel", ["parallel"]), ("serial", ["timing"])]
    assert [result.name for result in results] == ["parallel", "timing"]


def test_full_gate_starts_browser_steps_after_boot_smoke_in_parallel(monkeypatch, tmp_path):
    check = load_check_module()
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS", raising=False)
    for name in product_env_names("TEST_MEMORY_MB"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(check, "concurrent_test_cpu_budget", lambda _percent=None: 24)
    selected_lanes = {lane.name: lane for lane in check.lanes()}
    selected = [selected_lanes[name] for name in ("pytest", "pytest-browser", "pytest-gate-serial")]
    selected = [
        check.instrument_lane_for_evidence(lane, tmp_path / "evidence")
        for lane in selected
    ]
    monkeypatch.setattr(check, "schedulable_memory_bytes", lambda: 128 * 1024**3)
    events = []

    def fake_run_lane(lane, *, output_root=None):
        events.append(lane.name)
        return check.LaneResult(
            lane.name,
            lane.label,
            True,
            1.0,
            "",
            tuple(check.StepResult(step.label, check.command_text(step.args), 1.0, 0) for step in lane.steps),
        )

    def fake_serial(lanes, *, output_root=None):
        events.append(("serial", [lane.name for lane in lanes]))
        return [check.LaneResult(lane.name, lane.label, True, 1.0, "") for lane in lanes]

    monkeypatch.setattr(check, "run_lane", fake_run_lane)
    monkeypatch.setattr(check, "run_parallel", lambda *_args, **_kwargs: pytest.fail("phases overlap in one pool"))
    monkeypatch.setattr(check, "run_serial", fake_serial)
    results = check.run_functional_lanes(selected, serial=False)

    phase_lanes = ["pytest-browser-real-agent-urls", "pytest-browser-suite", "pytest-browser-golden"]
    assert sorted(events[:5]) == sorted(["pytest", "pytest-browser-boot", *phase_lanes])
    assert all(events.index("pytest-browser-boot") < events.index(name) for name in phase_lanes)
    assert events[5:] == [("serial", ["pytest-gate-serial"])]
    browser_result = next(result for result in results if result.name == "pytest-browser")
    assert [step.label for step in browser_result.steps] == [
        "pytest boot smoke",
        "pytest real Codex and Claude URL menus",
        "pytest browser",
        "pytest browser visual goldens",
    ]
    paths = [
        dict(step.env)[product_env_name("E2E_EVIDENCE_DIR")]
        for step in next(lane for lane in selected if lane.name == "pytest-browser").steps[1:]
    ]
    assert len(paths) == len(set(paths)) == 3
    assert [Path(path).name for path in paths] == ["1", "2", "3"]


def test_browser_phases_start_when_boot_passes_while_phase_one_runs(monkeypatch):
    check = load_check_module()
    for key in ("PYTEST_WORKERS", "BAZEL_JOBS", "TEST_MEMORY_MB", "BAZEL_MEMORY_MB", "CHECK_CPU_PERCENT"):
        for name in product_env_names(key):
            monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(check, "schedulable_cpu_count", lambda: 32)
    monkeypatch.setattr(check, "schedulable_memory_bytes", lambda: 128 * 1024**3)

    catalog = check.step_catalog()
    cpu_name = product_env_name("TEST_CPU_COUNT")
    phase_one_steps = (
        catalog[check.StepId.PYTEST_NONBROWSER],
        catalog[check.StepId.PYTEST_E2E],
        catalog[check.StepId.PYTEST_BOOT],
    )
    browser_steps = (
        catalog[check.StepId.PYTEST_REAL_AGENT_URLS],
        catalog[check.StepId.PYTEST_BROWSER],
        catalog[check.StepId.PYTEST_BROWSER_GOLDEN],
    )
    bazel_step = catalog[check.StepId.BAZEL_GO]
    bazel_jobs = int(bazel_step.args[bazel_step.args.index("--jobs") + 1])

    def quota(steps):
        return sum(int(dict(step.env)[cpu_name]) for step in steps)

    # Each phase's declared CPU quota fits the host on its own; the phases may overlap.
    host_cpus = check.schedulable_cpu_count()
    assert quota(phase_one_steps) + bazel_jobs <= host_cpus
    assert quota(browser_steps) <= host_cpus

    selected = [lane for lane in check.lanes() if lane.name in {"pytest", "bazel-go", "pytest-browser"}]
    budget_mb = 128 * 1024 * 80 // 100
    release_boot = threading.Event()
    release_pytest = threading.Event()
    browser_started = threading.Event()
    lock = threading.Lock()
    live = {}
    failures = []

    def fake_run_lane(lane, *, output_root=None):
        with lock:
            live[lane.name] = check.lane_memory_limit_mb(lane)
            if lane.name.startswith("pytest-browser") and lane.name != "pytest-browser-boot":
                if "pytest-browser-boot" in live:
                    failures.append("browser phase started before boot smoke finished")
                if sum(live.values()) > budget_mb:
                    failures.append(f"live memory limits exceed the budget: {live}")
                browser_started.set()
        if lane.name == "pytest-browser-boot" and not release_boot.wait(timeout=5):
            failures.append("boot smoke was not released")
        if lane.name == "pytest" and not release_pytest.wait(timeout=5):
            failures.append("phase one was not released")
        with lock:
            live.pop(lane.name)
        return check.LaneResult(
            lane.name,
            lane.label,
            True,
            1.0,
            "",
            tuple(check.StepResult(step.label, check.command_text(step.args), 1.0, 0) for step in lane.steps),
        )

    monkeypatch.setattr(check, "run_lane", fake_run_lane)
    result_errors = []

    def run_phases():
        try:
            check.run_functional_lanes(selected, serial=False)
        except Exception as error:
            result_errors.append(error)

    runner = threading.Thread(target=run_phases)
    runner.start()
    started_before_boot = browser_started.wait(timeout=0.5)
    release_boot.set()
    started_while_phase_one_runs = browser_started.wait(timeout=5)
    release_pytest.set()
    runner.join(timeout=5)

    assert not started_before_boot
    assert started_while_phase_one_runs
    assert not runner.is_alive()
    assert result_errors == []
    assert failures == []


def test_browser_phases_wait_until_phase_one_frees_their_memory(monkeypatch):
    check = load_check_module()
    for name in product_env_names("TEST_MEMORY_MB"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(check, "schedulable_memory_bytes", lambda: 128 * 1024**3)
    selected = [lane for lane in check.lanes() if lane.name == "pytest-browser"]
    browser = selected[0]
    boot_lane = check.Lane("pytest-browser-boot", "boot", (browser.steps[0],))
    phases = [check.Lane(f"phase-{index}", step.label, (step,)) for index, step in enumerate(browser.steps[1:])]
    budget_mb = 128 * 1024 * 80 // 100
    hog = check.Lane("hog", "hog", (check.Step("hog", ["true"], env=((product_env_name("TEST_MEMORY_MB"), str(budget_mb - 2048)),)),))
    release_hog = threading.Event()
    order = []

    def fake_run_lane(lane, *, output_root=None):
        order.append(("start", lane.name))
        if lane.name == "hog":
            assert release_hog.wait(timeout=5)
        order.append(("end", lane.name))
        return check.LaneResult(lane.name, lane.label, True, 1.0, "")

    monkeypatch.setattr(check, "run_lane", fake_run_lane)
    timer = threading.Timer(0.3, release_hog.set)
    timer.start()
    results, phase_results = check.run_with_early_browser_phases([hog, boot_lane], phases, boot_lane.name)
    timer.join()

    first_phase = min(order.index(("start", lane.name)) for lane in phases)
    assert order.index(("end", "hog")) < first_phase
    assert {result.name for result in phase_results} == {lane.name for lane in phases}
    assert check.browser_phases_within_memory(phases, 2048) is None


def test_early_browser_phases_never_squeeze_a_worker_below_its_measured_memory(monkeypatch):
    check = load_check_module()
    for name in product_env_names("TEST_MEMORY_MB"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(check, "schedulable_memory_bytes", lambda: 128 * 1024**3)
    browser = next(lane for lane in check.lanes() if lane.name == "pytest-browser")
    phases = [check.Lane(f"phase-{index}", step.label, (step,)) for index, step in enumerate(browser.steps[1:])]

    def workers(lane):
        args = lane.steps[0].args
        return int(args[args.index("-n") + 1]) if "-n" in args else 1

    # The failing gate: Bazel still held its share, so 20 Chrome workers got about 40 GiB and crashed.
    floors = [min(check.lane_memory_limit_mb(lane), workers(lane) * check.BROWSER_WORKER_MEMORY_FLOOR_MB) for lane in phases]
    enough = sum(workers(lane) for lane in phases) * check.BROWSER_WORKER_MEMORY_FLOOR_MB
    assert check.browser_phases_within_memory(phases, enough - 1024) is None
    sized = check.browser_phases_within_memory(phases, enough)
    assert sized is not None
    assert all(check.lane_memory_limit_mb(lane) >= floor for lane, floor in zip(sized, floors))


def test_browser_phase_cpu_and_memory_quotas_fit_released_24_cpu_budget(monkeypatch):
    check = load_check_module()
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS", raising=False)
    monkeypatch.delenv("YOLOMUX_BAZEL_JOBS", raising=False)
    for name in product_env_names("TEST_MEMORY_MB"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(check, "concurrent_test_cpu_budget", lambda _percent=None: 24)
    monkeypatch.setattr(check, "schedulable_memory_bytes", lambda: 16 * 1024 * 1024 * 1024)
    assert check.pytest_browser_phase_worker_count() == "10"
    assert check.concurrent_test_worker_slots(phase="browser") == 12
    catalog = check.step_catalog()
    browser_ids = (check.StepId.PYTEST_REAL_AGENT_URLS, check.StepId.PYTEST_BROWSER, check.StepId.PYTEST_BROWSER_GOLDEN)
    cpu = [int(dict(catalog[step_id].env)[product_env_name("TEST_CPU_COUNT")]) for step_id in browser_ids]
    memory = [int(dict(catalog[step_id].env)[product_env_name("TEST_MEMORY_MB")]) for step_id in browser_ids]
    assert cpu == [2, 20, 2]
    assert sum(memory) <= 16 * 1024 * 80 // 100


@pytest.mark.parametrize("memory_gib,expected_workers,parallel", [
    (16, "10", True),
    (8, "4", True),
    (5, "2", True),
    (4, "1", True),
    (3.5, "2", False),
    (2, "1", False),
    (1, "1", False),
])
def test_browser_phase_memory_admission_caps_workers_or_serializes(monkeypatch, memory_gib, expected_workers, parallel):
    check = load_check_module()
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS", raising=False)
    for name in product_env_names("TEST_MEMORY_MB"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(check, "concurrent_test_cpu_budget", lambda _percent=None: 24)
    monkeypatch.setattr(check, "schedulable_memory_bytes", lambda: int(memory_gib * 1024**3))
    assert check.pytest_browser_phase_worker_count() == expected_workers
    steps = {step.label: step for lane in check.lanes() if lane.name == "pytest-browser" for step in lane.steps[1:]}
    memory = tuple(dict(steps[label].env)[product_env_name("TEST_MEMORY_MB")] for label in (
        "pytest real Codex and Claude URL menus", "pytest browser", "pytest browser visual goldens",
    ))
    assert check.browser_phase_parallel_memory_fits(memory) is parallel
    if not parallel and memory_gib >= 2:
        assert int(check.pytest_memory_limit_mb(1, phase="browser-serial")) <= int(memory_gib * 1024 * 80 // 100)
    assert check.browser_phase_has_minimum_memory() is (memory_gib >= 1.25)


def test_browser_phase_falls_back_to_serial_containers_when_memory_does_not_fit(monkeypatch):
    check = load_check_module()
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS", raising=False)
    for name in product_env_names("TEST_MEMORY_MB"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(check, "concurrent_test_cpu_budget", lambda _percent=None: 24)
    monkeypatch.setattr(check, "schedulable_memory_bytes", lambda: 2 * 1024**3)
    selected = [next(lane for lane in check.lanes() if lane.name == "pytest-browser")]
    events = []

    def fake_parallel(lanes, *, output_root=None):
        events.append(("parallel", [lane.name for lane in lanes]))
        return [check.LaneResult(lane.name, lane.label, True, 1.0, "", tuple(
            check.StepResult(step.label, check.command_text(step.args), 1.0, 0) for step in lane.steps
        )) for lane in lanes]

    def fake_serial(lanes, *, output_root=None):
        events.append(("serial", [lane.name for lane in lanes]))
        events.append(("memory", [dict(lane.steps[0].env)[product_env_name("TEST_MEMORY_MB")] for lane in lanes]))
        return [check.LaneResult(lane.name, lane.label, True, 1.0, "", tuple(
            check.StepResult(step.label, check.command_text(step.args), 1.0, 0) for step in lane.steps
        )) for lane in lanes]

    monkeypatch.setattr(check, "run_parallel", fake_parallel)
    monkeypatch.setattr(check, "run_serial", fake_serial)
    results = check.run_functional_lanes(selected, serial=False)
    assert events[0] == ("parallel", ["pytest-browser-boot"])
    assert events[1] == ("serial", ["pytest-browser-real-agent-urls", "pytest-browser-suite", "pytest-browser-golden"])
    assert events[2] == ("memory", ["1638", "1638", "1638"])
    assert next(result for result in results if result.name == "pytest-browser").ok


def test_phase_one_bazel_quota_fills_cpu_budget_after_browser_moves_later(monkeypatch):
    check = load_check_module()
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS", raising=False)
    monkeypatch.delenv("YOLOMUX_BAZEL_JOBS", raising=False)
    monkeypatch.setattr(check, "concurrent_test_cpu_budget", lambda _percent=None: 24)
    workers = check.pytest_worker_counts()
    assert workers == ("6", "4", "2")
    assert check.phase_one_pytest_cpu_quota(workers) == 12
    assert check.bazel_job_count() == "12"
    assert check.phase_one_pytest_cpu_quota(workers) + int(check.bazel_job_count()) == 24


@pytest.mark.parametrize(("command_status", "update_cpu_stat"), [(0, True), (23, True), (0, False), (23, False)])
def test_browser_container_cpu_capture_reports_usage_and_preserves_exit_status(tmp_path, command_status, update_cpu_stat):
    check = load_check_module()
    lanes = {lane.name: lane for lane in check.lanes()}
    browser_steps = lanes["pytest-browser"].steps[1:]
    assert all(dict(step.env)[product_env_name("CHECK_CAPTURE_CPU_SECONDS")] == "1" for step in browser_steps)
    cpu_stat = tmp_path / "cpu.stat"
    cpu_stat.write_text("usage_usec 1000000\nuser_usec 0\n", encoding="ascii")
    update = (
        "from pathlib import Path; import sys; "
        "Path(sys.argv[1]).write_text('usage_usec 4123456\\nuser_usec 0\\n', encoding='ascii') "
        "if sys.argv[3] == '1' else None; raise SystemExit(int(sys.argv[2]))"
    )
    result = subprocess.run(
        [
            str(REPO_ROOT / "docker" / "run-tests.sh"),
            "--cpu-capture-command",
            str(cpu_stat),
            "--",
            sys.executable,
            "-c",
            update,
            str(cpu_stat),
            str(command_status),
            str(int(update_cpu_stat)),
        ],
        cwd=REPO_ROOT,
        env={"HOME": str(tmp_path), "PATH": os.environ["PATH"]},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == command_status
    assert result.stdout == ""
    lines = [line.removeprefix("YOMUX_CPU_SECONDS ") for line in result.stderr.splitlines() if line.startswith("YOMUX_CPU_SECONDS ")]
    assert len(lines) == 1, result.stderr
    capture = json.loads(lines[0])
    if update_cpu_stat:
        assert capture == {
            "available": True,
            "source": "cgroup-v2",
            "usage_usec": 3123456,
            "cpu_seconds": 3.123456,
        }
    else:
        assert capture == {
            "available": False,
            "source": "cgroup-v2",
            "reason": "cpu.stat unavailable or unchanged",
        }


def test_serial_check_gate_forces_every_pytest_pool_to_one_worker(monkeypatch):
    check = load_check_module()
    monkeypatch.setenv("YOLOMUX_PYTEST_WORKERS", "8,8,8")

    pytest_steps = {
        lane.name: lane.steps
        for lane in check.lanes(serial=True)
        if lane.name in {"pytest", "pytest-browser", "pytest-e2e"}
    }
    assert check.pytest_worker_counts(serial=True) == ("1", "1", "1")
    for steps in pytest_steps.values():
        for step in steps:
            assert "-n" not in step.args
            assert "--dist" not in step.args


def test_expensive_tool_lock_refuses_independent_contender_without_queueing(tmp_path):
    lock_path = tmp_path / "shared" / "expensive-tools.lock"
    holder = subprocess.Popen(
        [
            sys.executable,
            "-c",
            (
                "import importlib.util,time;"
                f"s=importlib.util.spec_from_file_location('check_holder',{str(CHECK_PATH)!r});"
                "m=importlib.util.module_from_spec(s);"
                "__import__('sys').modules[s.name]=m;s.loader.exec_module(m);"
                f"c=m.expensive_tool_lock(lock_path=m.Path({str(lock_path)!r}));"
                "c.__enter__();print('locked',flush=True);time.sleep(5);c.__exit__(None,None,None)"
            ),
        ],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert holder.stdout is not None
        assert holder.stdout.readline().strip() == "locked"
        check = load_check_module()
        try:
            with check.expensive_tool_lock(lock_path=lock_path):
                raise AssertionError("contender unexpectedly acquired the lock")
        except check.ToolGuardBusy:
            pass
    finally:
        holder.terminate()
        holder.wait(timeout=5)


def test_canonical_catalog_covers_every_collected_node_once(tmp_path):
    test_config = sys.modules["conftest"]
    output_path = tmp_path / "collection.json"
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "--collect-only",
            "-q",
            "-p",
            "tools.pytest_catalog_plugin",
            f"--yolomux-catalog-output={output_path}",
            "tests",
        ],
        cwd=REPO_ROOT,
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    collection_rows = json.loads(output_path.read_text(encoding="utf-8"))
    collected = {row["nodeid"] for row in collection_rows}
    collected_base = {nodeid.split("[", 1)[0] for nodeid in collected}
    enabled_static = {nodeid for path in (REPO_ROOT / "tests").glob("test_*.py")
                      for nodeid, _phase in test_catalog.test_definitions(path)}
    missing = [nodeid for nodeid in test_config.SLOWEST_FIRST_TESTS if nodeid in enabled_static and nodeid not in collected_base]
    assert missing == []
    check = load_check_module()
    catalog_files = {phase: set(paths) for phase, paths in check.PYTEST_PHASE_FILES.items()}
    phase_rows = {phase: [] for phase in catalog_files}
    for row in collection_rows:
        phase = test_plan.phase_for_markers(set(row["markers"]))
        phase_rows[phase].append(row["nodeid"])
    ownership_errors = []
    for phase, nodeids in phase_rows.items():
        for nodeid in nodeids:
            path = nodeid.split("::", 1)[0]
            if path not in catalog_files[phase]:
                ownership_errors.append(f"{nodeid} belongs to {phase}, but {path} is absent from its catalog")
    assert ownership_errors == []
    assert set().union(*map(set, phase_rows.values())) == collected
    for phase, rows in phase_rows.items():
        owner_order = list(dict.fromkeys(nodeid.split("::", 1)[0] for nodeid in rows))
        assert owner_order == check.pytest_files(phase)


def test_pytest_catalog_discovers_new_files_and_mixed_phases(tmp_path):
    test_root = tmp_path / "tests"
    test_root.mkdir()
    mixed_path = test_root / "test_new_contract.py"
    mixed_path.write_text(
        "def test_unit():\n"
        "    pass\n\n"
        "@pytest.mark.browser\n"
        "def test_browser():\n"
        "    pass\n\n"
        "@pytest.mark.e2e\n"
        "def test_e2e():\n"
        "    pass\n",
        encoding="utf-8",
    )
    automatic_browser_path = test_root / "test_browser_new_surface.py"
    automatic_browser_path.write_text("def test_surface():\n    pass\n", encoding="utf-8")

    catalog = discover_pytest_phase_files(test_root, repo_root=tmp_path)

    assert "tests/test_new_contract.py" in catalog["nonbrowser"]
    assert "tests/test_new_contract.py" in catalog["browser"]
    assert "tests/test_new_contract.py" in catalog["e2e"]
    assert "tests/test_browser_new_surface.py" in catalog["browser"]
    assert "tests/test_browser_new_surface.py" not in catalog["nonbrowser"]


def test_pytest_catalog_ignores_marker_values_inside_parametrize_arguments(tmp_path):
    test_root = tmp_path / "tests"
    test_root.mkdir()
    path = test_root / "test_marker_values.py"
    path.write_text(
        "import pytest\n\n"
        "@pytest.mark.parametrize('marker', [pytest.mark.browser.mark, pytest.mark.no_browser.mark])\n"
        "def test_marker_value(marker): pass\n",
        encoding="utf-8",
    )

    assert test_catalog.test_definitions(path, repo_root=tmp_path) == (
        ("tests/test_marker_values.py::test_marker_value", "nonbrowser"),
    )
    assert discover_pytest_phase_files(test_root, repo_root=tmp_path)["browser"] == ()


def test_phase_catalog_and_runtime_share_slowest_first_owner_order(tmp_path):
    test_root = tmp_path / "tests"
    test_root.mkdir()
    # The slowest promoted browser test's file sorts after test_browser_heavy.py, so only the
    # promotion can put it first.
    slow_path, slow_name = test_plan.SLOWEST_FIRST_TESTS[0].split("::")
    slow_file = Path(slow_path).name
    assert slow_file > "test_browser_heavy.py"
    for name, body in {
        "test_browser_heavy.py": "import pytest\npytestmark = pytest.mark.browser\ndef test_generated_surface_matrix(): pass\ndef test_after(): pass\n",
        slow_file: f"import pytest\npytestmark = pytest.mark.browser\ndef {slow_name}(): pass\ndef test_after_slow(): pass\n",
        "test_plain.py": "def test_plain(): pass\n",
    }.items():
        (test_root / name).write_text(body, encoding="utf-8")

    catalog = discover_pytest_phase_files(test_root, repo_root=tmp_path)

    assert catalog["browser"] == (
        slow_path,
        "tests/test_browser_heavy.py",
    )
    assert catalog["nonbrowser"] == ("tests/test_plain.py",)


def test_non_drag_browser_actions_use_the_shared_fast_pointer_helper():
    paths = [
        REPO_ROOT / "tests" / "test_browser_layout.py",
        REPO_ROOT / "tests" / "test_browser_dockview.py",
    ]
    direct_uses = []
    for path in paths:
        source = path.read_text(encoding="utf-8")
        direct_uses.extend((path.name, line) for line in source.splitlines() if "ActionChains(browser)" in line)
    assert direct_uses == []


def test_active_yomux_server_records_reads_the_instance_lease(monkeypatch, tmp_path):
    check = load_check_module()
    (tmp_path / "instance.lock").write_text(json.dumps({"pid": 100, "paths": {"root": str(tmp_path)}}), encoding="utf-8")
    monkeypatch.setattr(check, "pid_is_alive", lambda pid: pid != 102)

    records = check.active_yomux_server_records(state_dir=tmp_path, now=55.0, stale_seconds=30.0)

    assert records == [{"pid": 100, "paths": {"root": str(tmp_path)}}]


def test_active_yomux_server_records_reads_the_root_compatibility_lease(monkeypatch, tmp_path):
    check = load_check_module()
    product_root = tmp_path / "product"
    product_root.mkdir()
    (product_root / "instance.lock").write_text(json.dumps({"pid": 101, "paths": {"root": str(product_root)}}), encoding="utf-8")
    monkeypatch.setenv("YOLOMUX_ROOT", str(product_root))
    monkeypatch.setattr(check, "pid_is_alive", lambda pid: pid == 101)

    records = check.active_yomux_server_records(state_dir=product_root / "state")

    assert records == [{"pid": 101, "paths": {"root": str(product_root)}}]


def test_explicit_certification_uses_guard_without_lowering_priority(monkeypatch, capsys, declared_native_agent_tools):
    check = load_check_module()
    for name in product_env_names("TEST_MEMORY_MB"):
        monkeypatch.delenv(name, raising=False)
    events = []

    @contextmanager
    def fake_expensive_tool_lock(enabled=True, lock_path=check.DEFAULT_TOOL_LOCK_PATH):
        events.append(("lock", enabled, lock_path))
        yield enabled

    def fake_run_parallel(selected, *, output_root=None):
        events.append(("run", [lane.name for lane in selected]))
        return [check.LaneResult(lane.name, lane.label, True, 0.0, "") for lane in selected]

    def fake_run_serial(selected, *, output_root=None):
        events.append(("serial", [lane.name for lane in selected]))
        return [check.LaneResult(lane.name, lane.label, True, 0.0, "") for lane in selected]

    def fake_certification_phase(*, evidence_dir, expected_containers=False, inherited_descendants=None):
        events.append(("certify", str(evidence_dir)))
        return {
            "result": "certified",
            "reason": "all_units_certified_on_a_qualified_host",
            "evidence": {},
            "wall_seconds": 1.0,
            "evidence_dir": str(evidence_dir),
        }, None

    monkeypatch.setattr(check, "expensive_tool_lock", fake_expensive_tool_lock)
    monkeypatch.setattr(check, "active_yomux_server_records", lambda: [{"port": 7772}, {"port": 7770}])
    monkeypatch.setattr(check.os, "nice", lambda _value: pytest.fail("development must not lower process priority"))
    monkeypatch.setattr(check, "run_parallel", fake_run_parallel)
    monkeypatch.setattr(
        check,
        "run_with_early_browser_phases",
        lambda parallel, phases, _boot, **_kwargs: (fake_run_parallel(parallel), fake_run_parallel(phases)),
    )
    monkeypatch.setattr(check, "run_serial", fake_run_serial)
    monkeypatch.setattr(check, "run_certification_phase", fake_certification_phase)
    monkeypatch.setattr(check, "measure_functional_host", lambda _selected, *, evidence_dir: {"qualified": True})

    assert check.main(["--certify"]) == 0

    assert events[0] == ("lock", True, check.DEFAULT_TOOL_LOCK_PATH)
    assert events[1][0] == "run"
    assert events[1][1] == ["pytest-e2e", "pytest", "bazel-go", "node-layout", "static", "node-syntax", "py-compile", "whitespace", "pytest-browser-boot"]
    assert events[2] == ("run", ["pytest-browser-real-agent-urls", "pytest-browser-suite", "pytest-browser-golden"])
    assert events[3] == ("serial", ["pytest-gate-serial"])
    # The exclusive phase belongs to the canonical command, and it runs after the parallel lanes.
    assert events[4][0] == "certify", events
    output = capsys.readouterr().out
    assert "Acquiring YOmux expensive-tool lock" in output
    assert "lowered check priority" not in output
    assert "CERTIFIED" in output


def test_development_checks_run_under_pressure_without_latency_certification(monkeypatch, capsys, declared_native_agent_tools):
    check = load_check_module()
    ran = []

    def run_lanes(selected, **_kwargs):
        ran.extend(lane.name for lane in selected)
        return [check.LaneResult(lane.name, lane.label, True, 0.0, "") for lane in selected]

    monkeypatch.setattr(check, "run_parallel", run_lanes)
    monkeypatch.setattr(
        check, "run_with_early_browser_phases", lambda parallel, phases, _boot, **_kwargs: (run_lanes(parallel), run_lanes(phases))
    )
    monkeypatch.setattr(check, "run_serial", run_lanes)
    monkeypatch.setattr(check, "run_certification_phase", lambda **_kwargs: pytest.fail("development must not request certification"))
    diagnostics = {
        "qualified": False,
        "reasons": [{"signal": "cpu_stall_some_fraction", "measured": 0.9, "limit": 0.067}],
        "artifact": "/tmp/functional-host-diagnostics.json",
    }
    monkeypatch.setattr(check, "measure_functional_host", lambda _selected, *, evidence_dir: diagnostics)
    assert check.main(["--no-tool-guard"]) == 0
    expected = {lane.name for lane in check.lanes() if lane.default} - {"pytest-browser"}
    expected.update({"pytest-browser-boot", "pytest-browser-real-agent-urls", "pytest-browser-suite", "pytest-browser-golden"})
    assert set(ran) == expected
    output = capsys.readouterr().out
    assert "Functional host diagnostics (not admission)" in output
    assert "cpu_stall_some_fraction" in output
    assert "CHECK PASSED" in output
    assert "NOT CERTIFIED" in output


@pytest.mark.parametrize("reason", ["dirty_start_checkout", "start_state_unobservable"])
def test_default_check_gate_exits_nonzero_when_exact_sha_is_not_admitted(monkeypatch, capsys, reason, declared_native_agent_tools):
    check = load_check_module()
    monkeypatch.setattr(check, "active_yomux_server_records", lambda: [])
    passed = lambda selected, **_kwargs: [check.LaneResult(lane.name, lane.label, True, 0.0, "") for lane in selected]  # noqa: E731
    monkeypatch.setattr(check, "run_parallel", passed)
    monkeypatch.setattr(check, "run_with_early_browser_phases", lambda parallel, phases, _boot, **_kwargs: (passed(parallel), passed(phases)))
    monkeypatch.setattr(check, "run_serial", passed)
    monkeypatch.setattr(check, "measure_functional_host", lambda _selected, *, evidence_dir: {"qualified": True})
    monkeypatch.setattr(
        check,
        "run_certification_phase",
        lambda *, evidence_dir, expected_containers=False, inherited_descendants=None: (
            {
                "result": "certified",
                "reason": "all_units_certified_on_a_qualified_host",
                "evidence": {},
                "wall_seconds": 1.0,
                "evidence_dir": str(evidence_dir),
                "release": {"exact_sha_certification": {"admitted": False, "reason": reason}},
            },
            None,
        ),
    )

    assert check.main(["--no-tool-guard", "--certify"]) == check.EXIT_NOT_CERTIFIABLE
    output = capsys.readouterr().out
    assert "exact_sha_certification_rejected" in output
    assert "CHECK PASSED" not in output


def test_focused_cheap_lane_skips_live_server_priority_work(monkeypatch):
    check = load_check_module()
    events = []
    report_path = short_temp_base() / f"yomux-check-runner-{os.getpid()}.json"

    @contextmanager
    def fake_expensive_tool_lock(enabled=True, lock_path=check.DEFAULT_TOOL_LOCK_PATH):
        events.append(("lock", enabled))
        yield enabled

    def fail_active_records():
        raise AssertionError("cheap focused lanes should not probe live YOmux server state")

    monkeypatch.setattr(check, "expensive_tool_lock", fake_expensive_tool_lock)
    monkeypatch.setattr(check, "active_yomux_server_records", fail_active_records)
    monkeypatch.setattr(check, "run_parallel", lambda selected, **_kwargs: [check.LaneResult(selected[0].name, selected[0].label, True, 0.0, "")])
    monkeypatch.setattr(check, "performance_report_path", lambda _value: report_path)

    def fail_certification(*, evidence_dir):
        raise AssertionError("a focused lane selection is not a certification and must not run the phase")

    monkeypatch.setattr(check, "run_certification_phase", fail_certification)

    assert check.main(["--lane", "whitespace"]) == 0

    assert events == [("lock", False)]
    payload = json.loads(report_path.read_text(encoding="utf-8"))
    assert payload["schema"] == 5
    assert payload["certification"] is None
    assert payload["selected_lanes"] == ["whitespace"]


def test_performance_report_captures_steps_resources_and_worker_budget(tmp_path):
    check = load_check_module()
    lane = check.Lane("demo", "demo lane", ())
    result = check.LaneResult(
        "demo",
        "demo lane",
        True,
        1.25,
        "",
        (check.StepResult("demo step", "python3 -m demo", 0.75, 0),),
    )

    payload = check.performance_report_payload(
        selected=[lane],
        results=[result],
        serial=False,
        elapsed=1.5,
        child_usage={"user_seconds": 0.5, "system_seconds": 0.25, "max_rss": 1024, "max_rss_unit": "KiB"},
        certification={"result": "certified", "reason": "all_units_certified_on_a_qualified_host"},
    )
    path = tmp_path / "report.json"
    check.write_performance_report(path, payload)

    assert json.loads(path.read_text(encoding="utf-8")) == {
        "certification": {"reason": "all_units_certified_on_a_qualified_host", "result": "certified"},
        "child_usage": {"max_rss": 1024, "max_rss_unit": "KiB", "system_seconds": 0.25, "user_seconds": 0.5},
        "cpu_percent": check.check_cpu_percent(),
        "interrupted": False,
        "lanes": [{"execution": [], "label": "demo lane", "name": "demo", "ok": True, "steps": [{"command": "python3 -m demo", "label": "demo step", "returncode": 0, "test_durations": [], "wall_seconds": 0.75}], "wall_seconds": 1.25}],
        "mode": "parallel",
        "pytest_workers": {"browser": check.pytest_browser_phase_worker_count(), "e2e": check.pytest_worker_counts()[2], "nonbrowser": check.pytest_worker_counts()[0]},
        "schema": 5,
        "selected_lanes": ["demo"],
        "wall_seconds": 1.5,
    }


def test_serial_lanes_report_preserves_normal_worker_policy():
    check = load_check_module()
    lane = check.Lane("demo", "demo lane", ())

    payload = check.performance_report_payload(
        selected=[lane],
        results=[check.LaneResult("demo", "demo lane", True, 0.0, "")],
        serial=False,
        serial_lanes=True,
        elapsed=0.0,
        child_usage={"user_seconds": 0.0, "system_seconds": 0.0, "max_rss": 0, "max_rss_unit": "KiB"},
    )

    assert payload["mode"] == "serial-lanes"
    assert payload["pytest_workers"] == dict(
        zip(("nonbrowser", "browser", "e2e"), (check.pytest_worker_counts()[0], check.pytest_browser_phase_worker_count(), check.pytest_worker_counts()[2]), strict=True)
    )


def test_serial_lanes_separates_lane_scheduling_from_pytest_workers(monkeypatch):
    check = load_check_module()
    monkeypatch.setenv("YOLOMUX_PYTEST_WORKERS", "8,5,3")
    normal = {lane.name: lane for lane in check.lanes()}
    serial = {lane.name: lane for lane in check.lanes(serial=True)}

    assert normal["pytest"].steps[0].args[normal["pytest"].steps[0].args.index("-n") + 1] == "8"
    assert normal["pytest-browser"].steps[2].args[normal["pytest-browser"].steps[2].args.index("-n") + 1] == "5"
    assert normal["pytest-e2e"].steps[0].args[normal["pytest-e2e"].steps[0].args.index("-n") + 1] == "3"
    assert "-n" not in serial["pytest"].steps[0].args
    assert "-n" not in serial["pytest-browser"].steps[2].args
    assert "-n" not in serial["pytest-e2e"].steps[0].args


def test_serial_and_serial_lanes_are_mutually_exclusive(monkeypatch):
    check = load_check_module()
    monkeypatch.setattr(sys, "argv", ["check.py"])

    with pytest.raises(SystemExit) as error:
        check.main(["--serial", "--serial-lanes"])

    assert error.value.code == 2


def test_performance_report_path_is_tmp_only(monkeypatch, tmp_path):
    check = load_check_module()
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(check.os, "getpid", lambda: 4321)
    monkeypatch.setattr(check.time, "time_ns", lambda: 123456789)

    assert check.performance_report_path("") == Path(os.environ["YOLOMUX_TEST_ROOT"]) / "check" / "check-123456789.json"
    assert check.performance_report_path("/tmp/yomux-report.json") == Path("/tmp/yomux-report.json")
    with pytest.raises(ValueError, match="under /tmp"):
        check.performance_report_path("report.json")


def test_check_state_dir_uses_rooted_owner_and_refuses_outside_override(monkeypatch, tmp_path):
    check = load_check_module()
    root = tmp_path / "root"
    monkeypatch.setenv("YOLOMUX_ROOT", str(root))
    monkeypatch.delenv("YOLOMUX_STATE_DIR", raising=False)

    assert check.state_dir_from_env() == root / "state"

    monkeypatch.setenv("YOLOMUX_STATE_DIR", str(tmp_path / "outside"))
    with pytest.raises(ValueError, match="YOMUX_STATE_DIR resolves outside YOMUX_ROOT"):
        check.state_dir_from_env()


def test_expensive_tool_lock_refuses_direct_worktree_path(monkeypatch, tmp_path):
    check = load_check_module()
    worktree = tmp_path / "worktree"
    worktree.mkdir()
    lock_path = worktree / "tool.lock"
    monkeypatch.setattr(instance_isolation, "REPO_ROOT", worktree)

    with pytest.raises(ValueError, match="shared worktree"):
        with check.expensive_tool_lock(lock_path=lock_path):
            pass

    assert not lock_path.exists()


def test_performance_instrumentation_adds_bounded_pytest_durations_and_parses_them():
    check = load_check_module()
    lane = check.Lane("demo", "demo", (check.Step("pytest", ["python3", "-m", "pytest", "tests", "-q"]), check.Step("node", ["node", "--check", "static/yomux.js"])))

    instrumented = check.instrument_lane_for_performance(lane)

    assert instrumented.steps[0].args[-2:] == ["--durations=0", "--durations-min=0"]
    assert instrumented.steps[1] == lane.steps[1]
    assert check.pytest_duration_phases("0.52s call tests/test_demo.py::test_fast\n0.00s setup tests/test_demo.py::test_fast\n") == (
        {"seconds": 0.52, "phase": "call", "nodeid": "tests/test_demo.py::test_fast"},
        {"seconds": 0.0, "phase": "setup", "nodeid": "tests/test_demo.py::test_fast"},
    )


def test_instrumented_pytest_step_records_every_phase_beyond_ten_rows(tmp_path):
    check = load_check_module()
    probe = tmp_path / "test_duration_probe.py"
    probe.write_text(
        "\n".join(f"def test_probe_{index}():\n    assert True" for index in range(12)) + "\n",
        encoding="utf-8",
    )
    lane = check.instrument_lane_for_performance(
        check.Lane(
            "duration-probe",
            "duration probe",
            (check.Step("pytest duration probe", ["python3", "-m", "pytest", str(probe), "-n", "2", "-q"]),),
        )
    )

    result = check.run_lane(lane)

    assert result.ok, result.output
    rows = result.steps[0].test_durations
    assert len(rows) == 36
    assert {row["phase"] for row in rows} == {"setup", "call", "teardown"}
    assert len({row["nodeid"] for row in rows}) == 12


def test_run_lane_exports_its_identity_to_every_step():
    check = load_check_module()
    result = check.run_lane(
        check.Lane(
            "pytest-e2e",
            "e2e",
            (check.Step("probe", [sys.executable, "-c", "import os; print(os.environ['YOLOMUX_CHECK_LANE'])"]),),
        )
    )

    assert result.ok
    assert result.output.endswith("pytest-e2e\n")


def test_group_retirement_reaps_its_finished_leader_before_waiting_for_descendants(monkeypatch):
    check = load_check_module()
    reaped = False

    def poll():
        nonlocal reaped
        reaped = True
        return -signal.SIGTERM

    def signal_group(_pid, number):
        if number != signal.SIGTERM and reaped:
            raise ProcessLookupError

    process = SimpleNamespace(pid=123, poll=poll, wait=lambda **_kwargs: -signal.SIGTERM)
    monkeypatch.setattr(check.os, "killpg", signal_group)
    monkeypatch.setattr(check.time, "sleep", lambda _seconds: pytest.fail("a reaped empty group must not consume the grace window"))
    check.terminate_process_group(process, 10.0)
    assert reaped


def test_run_lane_terminates_a_timed_out_launcher_and_its_pipe_holding_child(monkeypatch, tmp_path):
    """A launcher that exits while its child owns stdout must not hang the gate."""

    check = load_check_module()
    monkeypatch.setattr(check, "LANE_STEP_TIMEOUT_SECONDS", 0.2)
    monkeypatch.setattr(check, "LANE_STEP_TERMINATE_GRACE_SECONDS", 0.2)
    child_pid_path = tmp_path / "child.pid"
    probe = tmp_path / "pipe_holding_launcher.py"
    probe.write_text(
        "import os\n"
        "import signal\n"
        "import subprocess\n"
        "import sys\n"
        "child = subprocess.Popen([sys.executable, '-c', 'import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print(\"child-ready\", flush=True); time.sleep(60)'])\n"
        "with open(sys.argv[1], 'w', encoding='utf-8') as handle:\n"
        "    handle.write(str(child.pid))\n"
        "    handle.flush()\n"
        "print('launcher-exited', flush=True)\n"
        "os._exit(0)\n",
        encoding="utf-8",
    )
    original_popen = subprocess.Popen
    started = None
    child_pid = 0

    def start_ready_launcher(args, **kwargs):
        nonlocal started, child_pid
        process = original_popen(args, **kwargs)
        if str(probe) not in args:
            return process
        assert process.stdout is not None
        # The timeout must measure pipe retirement, after the child owns stdout and has
        # installed its TERM handler. Interpreter scheduling is a separate startup boundary.
        deadline = time.monotonic() + 5.0
        markers = set()
        buffered = b""
        try:
            while markers != {b"launcher-exited", b"child-ready"}:
                remaining = deadline - time.monotonic()
                assert remaining > 0, f"launcher startup markers missing: {markers!r}"
                readable, _, _ = select.select([process.stdout], [], [], remaining)
                assert readable, f"launcher startup markers missing: {markers!r}"
                chunk = os.read(process.stdout.fileno(), 4096)
                assert chunk, f"launcher stdout closed before startup markers: {markers!r}"
                buffered += chunk
                while b"\n" in buffered:
                    marker, buffered = buffered.split(b"\n", 1)
                    markers.add(marker)
            assert process.wait(timeout=max(0.0, deadline - time.monotonic())) == 0
            child_pid = int(child_pid_path.read_text(encoding="utf-8"))
        except (AssertionError, OSError, subprocess.TimeoutExpired):
            check.terminate_process_group(process, check.LANE_STEP_TERMINATE_GRACE_SECONDS)
            process.communicate(timeout=1.0)
            raise
        started = time.monotonic()
        return process

    monkeypatch.setattr(check.subprocess, "Popen", start_ready_launcher)
    try:
        result = check.run_lane(
            check.Lane(
                "timeout-probe",
                "timeout probe",
                (check.Step("pipe holder", [sys.executable, str(probe), str(child_pid_path)]),),
            )
        )
        child_pid = int(child_pid_path.read_text(encoding="utf-8"))
        exit_deadline = time.monotonic() + 0.5
        child_state = process_state(child_pid)
        while child_state not in {"", "Z"} and time.monotonic() < exit_deadline:
            time.sleep(0.01)
            child_state = process_state(child_pid)
        assert child_state in {"", "Z"}
    finally:
        if child_pid_path.exists() and child_pid == 0:
            child_pid = int(child_pid_path.read_text(encoding="utf-8"))
        if child_pid > 1 and check.pid_is_alive(child_pid):
            os.kill(child_pid, signal.SIGKILL)
    assert started is not None
    assert_timing(time.monotonic() - started < 3.0)
    assert result.ok is False
    assert result.steps[-1].returncode != 0
    assert "check step timed out after 0.2s" in result.output


@pytest.mark.parametrize(("returncode", "expected_ok"), ((0, True), (7, False)))
def test_run_lane_retains_complete_private_output_with_hash_and_true_exit(
    tmp_path, returncode, expected_ok
):
    check = load_check_module()
    probe = tmp_path / "lane_probe.py"
    stdout = "stdout-begin\n" + ("o" * 8192) + "\nstdout-end\n"
    stderr = "stderr-begin\n" + ("e" * 8192) + "\nstderr-end\n"
    probe.write_text(
        "import sys\n"
        f"sys.stdout.write({stdout!r})\n"
        f"sys.stderr.write({stderr!r})\n"
        f"raise SystemExit({returncode})\n",
        encoding="utf-8",
    )
    output_root = check.lane_output_root(short_temp_base() / f"check-retention-{tmp_path.name}.json")
    lane = check.Lane("pytest-browser", "browser", (check.Step("probe", [sys.executable, str(probe)]),))

    result = check.run_lane(lane, output_root=output_root)

    assert result.ok is expected_ok
    assert result.steps[-1].returncode == returncode
    assert result.output_artifact is not None
    artifact_path = Path(result.output_artifact.path)
    retained = artifact_path.read_text(encoding="utf-8")
    assert stdout in retained and stderr in retained
    assert retained == result.output
    assert result.output_artifact.bytes == len(retained.encode("utf-8"))
    assert result.output_artifact.sha256 == hashlib.sha256(retained.encode("utf-8")).hexdigest()
    assert artifact_path.parent == output_root
    assert artifact_path.stat().st_mode & 0o777 == 0o600
    assert output_root.stat().st_mode & 0o777 == 0o700
    if returncode:
        assert retained.endswith(f"exit {returncode}: probe\n")

    payload = check.performance_report_payload(
        selected=[lane],
        results=[result],
        serial=True,
        elapsed=1.0,
        child_usage={"user_seconds": 0.0, "system_seconds": 0.0, "max_rss": 1, "max_rss_unit": "KiB"},
    )
    lane_payload = payload["lanes"][0]
    assert lane_payload["output_artifact"] == {
        "path": str(artifact_path),
        "sha256": result.output_artifact.sha256,
        "bytes": result.output_artifact.bytes,
    }
    assert "output" not in lane_payload
    assert len(json.dumps(payload)) < len(retained)


def test_run_lane_retains_primary_pytest_failure_and_teardown_gate_error(tmp_path):
    check = load_check_module()
    probe = tmp_path / "test_teardown_probe.py"
    primary_sentinel = "primary-failure-sentinel"
    teardown_sentinel = "teardown-gate-sentinel"
    probe.write_text(
        "import pytest\n"
        "@pytest.fixture\n"
        "def gate():\n"
        "    yield\n"
        f"    raise RuntimeError({teardown_sentinel!r})\n"
        "def test_primary(gate):\n"
        f"    raise AssertionError({primary_sentinel!r})\n",
        encoding="utf-8",
    )
    output_root = check.lane_output_root(short_temp_base() / f"check-teardown-{tmp_path.name}.json")

    result = check.run_lane(
        check.Lane(
            "pytest-browser",
            "browser",
            (check.Step("pytest browser", [sys.executable, "-m", "pytest", "-q", str(probe)]),),
        ),
        output_root=output_root,
    )

    assert result.ok is False and result.steps[-1].returncode == 1
    retained = Path(result.output_artifact.path).read_text(encoding="utf-8")
    assert primary_sentinel in retained
    assert teardown_sentinel in retained
    assert result.output_artifact.sha256 == hashlib.sha256(retained.encode("utf-8")).hexdigest()


def test_run_lane_reports_insufficient_space_without_changing_a_passing_verdict(monkeypatch, tmp_path):
    check = load_check_module()
    output_root = check.lane_output_root(tmp_path / "runtime.json")
    monkeypatch.setattr(
        check.shutil,
        "disk_usage",
        lambda _path: SimpleNamespace(free=check.LANE_OUTPUT_FREE_SPACE_RESERVE_BYTES),
    )

    result = check.run_lane(
        check.Lane("probe", "probe", (check.Step("probe", [sys.executable, "-c", "print('ok')"]),)),
        output_root=output_root,
    )

    assert result.ok is True and result.steps[-1].returncode == 0
    assert result.output_artifact is None
    failure = result.output_retention_failure
    assert failure is not None
    assert failure.reason == "insufficient_space"
    assert failure.attempted_bytes == len(result.output.encode("utf-8"))
    assert failure.free_bytes == failure.reserve_bytes == check.LANE_OUTPUT_FREE_SPACE_RESERVE_BYTES
    assert not (output_root / "probe.txt").exists()
    assert check.lane_output_report_fields(result) == {
        "output_retention_failure": {
            "reason": "insufficient_space",
            "error_type": "OSError",
            "detail": "retention would cross the reserved free-space floor",
            "attempted_bytes": failure.attempted_bytes,
            "free_bytes": check.LANE_OUTPUT_FREE_SPACE_RESERVE_BYTES,
            "reserve_bytes": check.LANE_OUTPUT_FREE_SPACE_RESERVE_BYTES,
        }
    }


def test_lane_output_root_is_isolated_under_tmp():
    check = load_check_module()

    assert check.lane_output_root(Path("/tmp/yomux-check-runs/check-1.json")) == Path(
        "/tmp/yomux-check-runs/check-1.json.artifacts"
    )
    assert check.lane_output_root(Path("/tmp/report.artifacts")) == Path(
        "/tmp/report.artifacts.artifacts"
    )
    with pytest.raises(ValueError, match="under /tmp"):
        check.lane_output_root(Path("/var/yomux-check.json"))


@pytest.mark.parametrize(("child_returncode", "expected_main"), ((0, 0), (9, 1)))
def test_main_wires_lane_artifact_into_report_without_false_green(
    monkeypatch, tmp_path, child_returncode, expected_main
):
    check = load_check_module()
    report = tmp_path / "runtime.json"
    probe = tmp_path / "runner_probe.py"
    sentinel = "full-output-sentinel"
    probe.write_text(
        f"print({sentinel!r})\n" f"raise SystemExit({child_returncode})\n",
        encoding="utf-8",
    )
    lane = check.Lane(
        "retention-probe",
        "retention probe",
        (
            check.Step(
                "probe",
                [
                    sys.executable,
                    str(probe),
                ],
            ),
        ),
    )

    monkeypatch.setattr(check, "lanes", lambda **_kwargs: [lane])
    monkeypatch.setattr(check, "performance_report_path", lambda _value: report)
    monkeypatch.setattr(check.docker_image, "container_available", lambda _root, **_kwargs: (False, ""))

    @contextmanager
    def writer(*_args, **_kwargs):
        yield None

    monkeypatch.setattr(check.worktree_writer, "acquire_worktree_writer", writer)

    assert check.main(["--lane", "retention-probe", "--serial", "--no-tool-guard"]) == expected_main

    payload = json.loads(report.read_text(encoding="utf-8"))
    lane_payload = payload["lanes"][0]
    artifact = lane_payload["output_artifact"]
    artifact_path = Path(artifact["path"])
    retained = artifact_path.read_text(encoding="utf-8")
    assert artifact_path.parent == check.lane_output_root(report)
    assert sentinel in retained
    assert artifact["sha256"] == hashlib.sha256(retained.encode("utf-8")).hexdigest()
    assert lane_payload["steps"][0]["returncode"] == child_returncode
    assert lane_payload["ok"] is (child_returncode == 0)
    assert sentinel not in report.read_text(encoding="utf-8")


def test_main_report_named_artifacts_stays_json_beside_a_separate_artifact_directory(
    monkeypatch, tmp_path
):
    check = load_check_module()
    report = tmp_path / "report.artifacts"
    probe = tmp_path / "runner_probe.py"
    probe.write_text("raise SystemExit(9)\n", encoding="utf-8")
    lane = check.Lane(
        "retention-probe",
        "retention probe",
        (check.Step("probe", [sys.executable, str(probe)]),),
    )
    monkeypatch.setattr(check, "lanes", lambda **_kwargs: [lane])
    monkeypatch.setattr(check, "performance_report_path", lambda _value: report)
    monkeypatch.setattr(check.docker_image, "container_available", lambda _root, **_kwargs: (False, ""))

    @contextmanager
    def writer(*_args, **_kwargs):
        yield None

    monkeypatch.setattr(check.worktree_writer, "acquire_worktree_writer", writer)

    assert check.main(["--lane", "retention-probe", "--serial", "--no-tool-guard"]) == 1

    artifact_root = tmp_path / "report.artifacts.artifacts"
    assert report.is_file() and artifact_root.is_dir()
    payload = json.loads(report.read_text(encoding="utf-8"))
    lane_payload = payload["lanes"][0]
    assert lane_payload["ok"] is False
    assert lane_payload["steps"][0]["returncode"] == 9
    assert Path(lane_payload["output_artifact"]["path"]).parent == artifact_root


@pytest.mark.parametrize(
    ("write_error", "expected_error_type"),
    (
        (PermissionError("permission-denied-" + ("x" * 1000)), "PermissionError"),
        (OSError(errno.ENOSPC, "disk-full-" + ("x" * 1000)), "OSError"),
    ),
)
def test_main_reports_bounded_retention_write_failure_without_masking_child_failure(
    monkeypatch, tmp_path, write_error, expected_error_type
):
    check = load_check_module()
    report = tmp_path / "runtime.json"
    child_sentinel = "completed-child-failure"
    probe = tmp_path / "runner_probe.py"
    probe.write_text(
        f"print({child_sentinel!r})\nraise SystemExit(9)\n",
        encoding="utf-8",
    )
    lane = check.Lane(
        "retention-probe",
        "retention probe",
        (check.Step("probe", [sys.executable, str(probe)]),),
    )
    monkeypatch.setattr(check, "lanes", lambda **_kwargs: [lane])
    monkeypatch.setattr(check, "performance_report_path", lambda _value: report)
    monkeypatch.setattr(check.docker_image, "container_available", lambda _root, **_kwargs: (False, ""))
    monkeypatch.setattr(
        check,
        "atomic_write_text",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(write_error),
    )

    @contextmanager
    def writer(*_args, **_kwargs):
        yield None

    monkeypatch.setattr(check.worktree_writer, "acquire_worktree_writer", writer)

    assert check.main(["--lane", "retention-probe", "--serial", "--no-tool-guard"]) == 1

    payload = json.loads(report.read_text(encoding="utf-8"))
    lane_payload = payload["lanes"][0]
    assert lane_payload["ok"] is False
    assert lane_payload["steps"][0]["returncode"] == 9
    failure = lane_payload["output_retention_failure"]
    assert failure["reason"] == "write_failed"
    assert failure["error_type"] == expected_error_type
    assert len(failure["detail"]) == check.LANE_OUTPUT_FAILURE_DETAIL_CHARS
    assert failure["attempted_bytes"] > len(child_sentinel)
    assert failure["free_bytes"] is None
    assert failure["reserve_bytes"] == check.LANE_OUTPUT_FREE_SPACE_RESERVE_BYTES
    assert "output_artifact" not in lane_payload and "output" not in lane_payload


def test_collection_assigns_class_specific_timeout_ceilings(tmp_path):
    test_config = sys.modules["conftest"]

    class Item:
        def __init__(self, name, markers=()):
            self.path = tmp_path / name
            self.path.write_text("", encoding="utf-8")
            self.nodeid = f"{name}::test_probe"
            self.markers = list(markers)

        def add_marker(self, marker, append=True):
            if append:
                self.markers.append(marker.mark)
            else:
                self.markers.insert(0, marker.mark)

        def get_closest_marker(self, name):
            return next((marker for marker in self.markers if marker.name == name), None)

    items = [
        Item("test_unit_probe.py"),
        Item("test_browser_probe.py"),
        Item("test_e2e_probe.py", (pytest.mark.e2e.mark,)),
    ]

    test_config.pytest_collection_modifyitems(None, items)

    timeout_by_nodeid = {
        item.nodeid: item.get_closest_marker("timeout").args[0]
        for item in items
    }
    assert timeout_by_nodeid == {
        "test_unit_probe.py::test_probe": 180,
        "test_browser_probe.py::test_probe": 300,
        "test_e2e_probe.py::test_probe": 600,
    }


def test_pytest_timeout_fails_loudly_with_faulthandler_stack(tmp_path):
    probe = tmp_path / "test_timeout_probe.py"
    probe.write_text(
        "import time\n\ndef test_timeout_probe():\n    time.sleep(1)\n",
        encoding="utf-8",
    )
    environment = dict(os.environ)
    environment["YOLOMUX_CHECK_CONTAINER"] = "0"
    completed = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            str(probe),
            "-n",
            "2",
            "--timeout=0.3",
            "-o",
            "faulthandler_timeout=0.1",
            "-q",
        ],
        cwd=REPO_ROOT,
        env=environment,
        text=True,
        capture_output=True,
        check=False,
    )
    output = completed.stdout + completed.stderr
    assert completed.returncode == 1, output
    assert "Timeout (0:00:00.100000)!" in output, output
    assert "test_timeout_probe" in output, output
    assert "Failed: Timeout" in output, output


# ---------------------------------------------------------------------------
# The exclusive latency-certification phase
# ---------------------------------------------------------------------------


def _certification_env_allowlist() -> list[str]:
    """Read the forwarded-environment allowlist docker/run-tests.sh actually applies."""

    text = (REPO_ROOT / "docker" / "run-tests.sh").read_text(encoding="utf-8")
    block = re.search(r"FORWARDED_TEST_ENV=\(\n(.*?)\n\)", text, re.DOTALL)
    assert block, text
    return [line.strip() for line in block.group(1).splitlines() if line.strip()]


def test_docker_run_tests_forwards_every_certification_admission_variable():
    """pytest re-executes inside the container, which passes only this allowlist.

    A certification variable missing here does not fail loudly: the node is silently skipped and the
    run still reports green. That is the exact quiet failure the phase exists to remove, so the
    allowlist is asserted against the one owner of those names.
    """

    allowlist = _certification_env_allowlist()
    for name in latency_calibration.CERTIFICATION_ENV_NAMES:
        assert product_env_suffix(name) in allowlist, (name, allowlist)
    # The pre-existing forwards must survive; the loop replaced two hand-written ifs.
    assert {"TEST_CPU_COUNT", "TEST_MEMORY_MB", "TEST_MOCK_TRANSCRIPTS", "WORKTREE_WRITER_TOKEN"} <= set(allowlist), allowlist
    source = (REPO_ROOT / "docker/run-tests.sh").read_text()
    controls = re.search(r'^for runner_setting in (.*?)\; do$', source, re.MULTILINE)
    assert controls
    assert {"BAZEL_CPU_COUNT", "BAZEL_MEMORY_MB"} <= set(controls.group(1).split())
    assert len(allowlist) == len(set(allowlist)), allowlist


def _forwarding_loop(allowlist: list[str], environ: dict[str, str]) -> list[str]:
    """Run docker/run-tests.sh's OWN forwarding loop against a supplied allowlist.

    The loop is extracted from the script rather than restated, so this exercises the real
    admission logic. Only the allowlist differs between the two calls below.
    """

    text = (REPO_ROOT / "docker" / "run-tests.sh").read_text(encoding="utf-8")
    common = REPO_ROOT / "tools" / "product_environment.sh"
    loop = re.search(
        r'^(for forwarded_setting in "\$\{FORWARDED_TEST_ENV\[@\]\}"; do\n(?:.|\n)*?^done)$',
        text,
        re.MULTILINE,
    )
    assert loop, text
    script = (
        "set -u\n"
        + "source " + shlex.quote(str(common)) + "\n"
        + "yomux_normalize_environment\n"
        + "FORWARDED_TEST_ENV=(" + " ".join(shlex.quote(name) for name in allowlist) + ")\n"
        + "test_env=()\n"
        + loop.group(1) + "\n"
        + 'printf "%s\\n" "${test_env[@]:-}"\n'
    )
    completed = subprocess.run(
        [fixture_executable("bash"), "-c", script], capture_output=True, text=True, check=True,
        env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), **environ},
    )
    return [line for line in completed.stdout.split("\n") if line]


# Shared tooling/fixture safety contract; this does not validate Python backend product behavior.


def test_docker_run_tests_forwards_the_go_stats_browser_selector():
    suffix = "GO_STATS_BROWSER_TEST"
    name = product_env_name(suffix)
    allowlist = _certification_env_allowlist()
    assert suffix in allowlist
    assert _forwarding_loop(allowlist, {name: "production_python_and_go_stats"}) == ["-e", name]
    assert _forwarding_loop([item for item in allowlist if item != suffix], {name: "production_python_and_go_stats"}) == []


def test_docker_run_tests_forwards_go_only_server_guard():
    suffix = "CHECK_GO_ONLY"
    name = product_env_name(suffix)
    allowlist = _certification_env_allowlist()
    assert suffix in allowlist
    assert _forwarding_loop(allowlist, {name: "1"}) == ["-e", name]
    assert _forwarding_loop([item for item in allowlist if item != suffix], {name: "1"}) == []


# Shared tooling/fixture safety contract; this does not validate Python backend product behavior.


def test_certification_step_runs_every_named_unit_serially_with_its_admission_env():
    check = load_check_module()
    step = check.certification_step(Path("/tmp/yomux-certification-probe"))

    assert "tests/test_browser_differ_history.py::test_differ_history_latency_certification" in check.CERTIFICATION_NODE_IDS
    assert "tests/test_gate_interaction.py::test_i3_calibration_probe_moves_under_independent_browser_pressure" in check.CERTIFICATION_NODE_IDS

    for nodeid in check.CERTIFICATION_NODE_IDS:
        assert nodeid in step.args, (nodeid, step.args)
    # Serial by construction: the phase must never hand its units to an xdist pool.
    assert "-n" not in step.args, step.args
    assert ["-p", "no:xdist"] == step.args[step.args.index("-p"):step.args.index("-p") + 2], step.args
    assert f"--junit-xml=/tmp/yomux-certification-probe/{check.CERTIFICATION_JUNIT_NAME}" in step.args, step.args
    # xunit2, the pytest default, omits the `file` attribute the outcome reader matches on.
    assert ["-o", "junit_family=xunit1"] == step.args[step.args.index("-o"):step.args.index("-o") + 2], step.args
    environment = dict(step.env)
    assert environment[product_env_name("E2E_EVIDENCE_DIR")] == "/tmp/yomux-certification-probe"
    assert environment[check.CHECK_LANE_ENV] == ""
    for name in latency_calibration.CERTIFICATION_ENV_NAMES:
        assert environment[name] == "1", environment


def test_differ_history_uses_one_workload_and_preserves_both_fixed_view_ceilings():
    _source, tree = parsed_python_source(REPO_ROOT / "tests/test_browser_differ_history.py")
    functions = {node.name: node for node in tree.body if isinstance(node, ast.FunctionDef)}
    for name in ("test_differ_home_history_preparation_and_cached_refresh", "test_differ_history_latency_certification"):
        assert any(isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "_differ_history_workload"
                   for node in ast.walk(functions[name])), name
    calls = [node for node in ast.walk(functions["_certify_differ_history_view"])
             if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "assert_fixed_ceiling"]
    assert len(calls) == 1
    ceiling = next(keyword.value for keyword in calls[0].keywords if keyword.arg == "ceiling_ms")
    assert isinstance(ceiling, ast.Constant) and ceiling.value == 250
    labels = {node.args[1].value for node in ast.walk(functions["_differ_history_workload"])
              if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "_certify_differ_history_view"}
    assert labels == {"cold-view", "prepared-view"}


def test_certification_node_ids_all_resolve_to_a_defined_test():
    """A renamed or deleted unit must break the phase loudly instead of certifying nothing."""

    check = load_check_module()
    missing = []
    for nodeid in check.CERTIFICATION_NODE_IDS:
        relative, _, name = nodeid.partition("::")
        _source, tree = parsed_python_source(REPO_ROOT / relative)
        defined = {node.name for node in ast.walk(tree) if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))}
        if name not in defined:
            missing.append(nodeid)
    assert missing == [], missing


def _junit_document(cases: list[tuple[str, str, str]]) -> str:
    body = "".join(
        f'<testcase classname="c" file="{file}" name="{name}" time="1.0">'
        + ("" if outcome == "passed" else f'<{outcome} message="synthetic {outcome}">detail</{outcome}>')
        + "</testcase>"
        for file, name, outcome in cases
    )
    return f'<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" tests="{len(cases)}">{body}</testsuite></testsuites>'


_ADMISSION_EXPECTED = ("tests/test_a.py::test_one", "tests/test_b.py::test_two")


def _write_junit(tmp_path, xml: str) -> Path:
    junit = tmp_path / "certification-junit.xml"
    junit.write_text(xml, encoding="utf-8")
    return junit


def test_certification_junit_admission_accepts_a_well_formed_document(tmp_path):
    check = load_check_module()
    junit = _write_junit(tmp_path, _junit_document([("tests/test_a.py", "test_one", "passed"), ("tests/test_b.py", "test_two", "skipped")]))
    admission = check.certification_junit_admission(junit, _ADMISSION_EXPECTED)
    assert admission["admitted"] is True, admission
    assert admission["outcomes"]["tests/test_a.py::test_one"]["outcome"] == "passed"
    assert admission["outcomes"]["tests/test_b.py::test_two"]["outcome"] == "skipped"


def test_certification_junit_admission_defers_an_absent_document_to_did_not_run(tmp_path):
    """Absent is the ordinary did-not-run the not-collected path owns, not a structural rejection."""

    check = load_check_module()
    admission = check.certification_junit_admission(tmp_path / "absent.xml", _ADMISSION_EXPECTED)
    assert admission["admitted"] is True, admission
    assert all(row["outcome"] == "not-collected" for row in admission["outcomes"].values()), admission


def test_certification_junit_admission_rejects_a_malformed_document(tmp_path):
    check = load_check_module()
    junit = _write_junit(tmp_path, "<testsuite><testcase file='tests/test_a.py' name='test_one' time='1.0'>")
    admission = check.certification_junit_admission(junit, _ADMISSION_EXPECTED)
    assert admission["admitted"] is False and admission["reason"] == "junit_malformed", admission


def test_certification_junit_admission_rejects_a_row_without_identity(tmp_path):
    check = load_check_module()
    junit = _write_junit(tmp_path, '<?xml version="1.0"?><testsuite><testcase classname="c" name="test_one" time="1.0"/></testsuite>')
    admission = check.certification_junit_admission(junit, _ADMISSION_EXPECTED)
    assert admission["admitted"] is False and admission["reason"] == "junit_missing_identity", admission


def test_certification_junit_admission_rejects_an_unexpected_row(tmp_path):
    check = load_check_module()
    junit = _write_junit(tmp_path, _junit_document([("tests/test_a.py", "test_one", "passed"), ("tests/other.py", "test_strange", "passed")]))
    admission = check.certification_junit_admission(junit, _ADMISSION_EXPECTED)
    assert admission["admitted"] is False and admission["reason"] == "junit_unexpected_row", admission
    assert admission["detail"] == "tests/other.py::test_strange", admission


def test_certification_junit_admission_rejects_duplicate_rows(tmp_path):
    check = load_check_module()
    junit = _write_junit(tmp_path, _junit_document([("tests/test_a.py", "test_one", "passed"), ("tests/test_a.py", "test_one", "failure")]))
    admission = check.certification_junit_admission(junit, _ADMISSION_EXPECTED)
    assert admission["admitted"] is False and admission["reason"] == "junit_duplicate_row", admission


def test_certification_junit_admission_rejects_missing_or_nonfinite_timing(tmp_path):
    check = load_check_module()
    missing = _write_junit(tmp_path, '<?xml version="1.0"?><testsuite><testcase classname="c" file="tests/test_a.py" name="test_one"/></testsuite>')
    assert check.certification_junit_admission(missing, _ADMISSION_EXPECTED)["reason"] == "junit_timing_missing"

    invalid = _write_junit(tmp_path, '<?xml version="1.0"?><testsuite><testcase classname="c" file="tests/test_a.py" name="test_one" time="fast"/></testsuite>')
    assert check.certification_junit_admission(invalid, _ADMISSION_EXPECTED)["reason"] == "junit_timing_invalid"

    for spelling in ("inf", "nan", "-1.0"):
        nonfinite = _write_junit(tmp_path, f'<?xml version="1.0"?><testsuite><testcase classname="c" file="tests/test_a.py" name="test_one" time="{spelling}"/></testsuite>')
        assert check.certification_junit_admission(nonfinite, _ADMISSION_EXPECTED)["reason"] == "junit_timing_non_finite", spelling


def test_certification_junit_admission_rejects_contradictory_or_unknown_outcome_children(tmp_path):
    check = load_check_module()
    contradictory = _write_junit(
        tmp_path,
        '<?xml version="1.0"?><testsuite><testcase classname="c" file="tests/test_a.py" name="test_one" time="1.0">'
        '<failure message="breach"/><skipped message="also"/></testcase></testsuite>',
    )
    assert check.certification_junit_admission(contradictory, _ADMISSION_EXPECTED)["reason"] == "junit_contradictory_outcome"

    duplicate_failure = _write_junit(
        tmp_path,
        '<?xml version="1.0"?><testsuite><testcase classname="c" file="tests/test_a.py" name="test_one" time="1.0">'
        '<failure message="first"/><failure message="second"/></testcase></testsuite>',
    )
    assert check.certification_junit_admission(duplicate_failure, _ADMISSION_EXPECTED)["reason"] == "junit_contradictory_outcome"

    unknown = _write_junit(
        tmp_path,
        '<?xml version="1.0"?><testsuite><testcase classname="c" file="tests/test_a.py" name="test_one" time="1.0">'
        '<rerun message="what"/></testcase></testsuite>',
    )
    assert check.certification_junit_admission(unknown, _ADMISSION_EXPECTED)["reason"] == "junit_unknown_outcome_child"

    # system-out/system-err are captured stdio, never an outcome, and must not trip the guard.
    with_stdio = _write_junit(
        tmp_path,
        '<?xml version="1.0"?><testsuite><testcase classname="c" file="tests/test_a.py" name="test_one" time="1.0">'
        '<system-out>logs</system-out></testcase></testsuite>',
    )
    admitted = check.certification_junit_admission(with_stdio, _ADMISSION_EXPECTED)
    assert admitted["admitted"] is True and admitted["outcomes"]["tests/test_a.py::test_one"]["outcome"] == "passed", admitted


def test_certification_verdict_refuses_an_inadmissible_junit_before_reading_outcomes(tmp_path):
    """A rejected document outranks the outcomes; the phase never certifies from a file it distrusts."""

    check = load_check_module()
    qualified = {"qualified": True, "reasons": []}
    retired = {"retired": True, "survivors": []}
    passed = {"tests/test_a.py::test_one": {"outcome": "passed", "detail": "", "seconds": 1.0}}
    rejected = {"admitted": False, "reason": "junit_duplicate_row", "detail": "tests/test_a.py::test_one", "outcomes": {}}
    verdict = check.certification_verdict(retirement=retired, preflight=qualified, postflight=qualified, outcomes=passed, returncode=0, junit_admission=rejected)
    assert (verdict["result"], verdict["reason"]) == ("not-certifiable", "certification_junit_rejected"), verdict
    assert verdict["evidence"]["junit_reason"] == "junit_duplicate_row", verdict

    # An admitted document leaves every existing outcome precedence exactly as it was.
    admitted = {"admitted": True, "reason": "", "detail": "", "outcomes": passed}
    green = check.certification_verdict(retirement=retired, preflight=qualified, postflight=qualified, outcomes=passed, returncode=0, junit_admission=admitted)
    assert green["result"] == "certified", green


def test_certification_outcomes_report_a_skipped_node_as_skipped_not_as_green(tmp_path):
    """The vacuous green this phase exists to prevent: pytest exits 0 while every unit skipped."""

    check = load_check_module()
    expected = ("tests/test_a.py::test_one", "tests/test_b.py::test_two", "tests/test_c.py::test_three")
    junit = tmp_path / "junit.xml"
    junit.write_text(
        _junit_document(
            [
                ("tests/test_a.py", "test_one", "skipped"),
                ("tests/test_b.py", "test_two", "passed"),
            ]
        ),
        encoding="utf-8",
    )
    outcomes = check.certification_outcomes(junit, expected)
    assert [outcomes[nodeid]["outcome"] for nodeid in expected] == ["skipped", "passed", "not-collected"]

    verdict = check.certification_verdict(
        retirement={"retired": True, "survivors": []},
        preflight={"qualified": True, "reasons": []},
        postflight={"qualified": True, "reasons": []},
        outcomes=outcomes,
        returncode=0,
    )
    assert verdict["result"] == "not-certifiable", verdict
    assert verdict["reason"] == "certification_unit_did_not_run", verdict
    assert set(verdict["evidence"]) == {"tests/test_a.py::test_one", "tests/test_c.py::test_three"}, verdict


def test_certification_outcomes_of_a_missing_junit_are_not_certifiable(tmp_path):
    check = load_check_module()
    expected = ("tests/test_a.py::test_one",)
    outcomes = check.certification_outcomes(tmp_path / "absent.xml", expected)
    assert outcomes["tests/test_a.py::test_one"]["outcome"] == "not-collected"


def test_certification_verdict_precedence_never_reaches_green_through_a_refusal():
    check = load_check_module()
    qualified = {"qualified": True, "reasons": []}
    unqualified = {"qualified": False, "reasons": [{"signal": "disk_busy_fraction_max", "measured": 0.7, "limit": 0.2}]}
    passed = {"tests/test_a.py::test_one": {"outcome": "passed", "detail": "", "seconds": 1.0}}
    breached = {"tests/test_a.py::test_one": {"outcome": "failure", "detail": "ceiling", "seconds": 1.0}}
    not_retired = {"retired": False, "survivors": [{"pid": 1, "ppid": 0, "command": "chrome"}]}
    retired = {"retired": True, "survivors": []}

    cases = [
        ((not_retired, qualified, qualified, passed, 0), "not-certifiable", "owned_processes_not_retired"),
        ((retired, unqualified, None, None, None), "not-certifiable", "host_unqualified_preflight"),
        ((retired, qualified, unqualified, passed, 0), "not-certifiable", "host_unqualified_postflight"),
        # A breach measured on a host that went unqualified is a void measurement, not evidence
        # about the product; it must not be reported as a product failure.
        ((retired, qualified, unqualified, breached, 1), "not-certifiable", "host_unqualified_postflight"),
        ((retired, qualified, qualified, breached, 1), "failed", "certification_unit_failed"),
        ((retired, qualified, qualified, passed, 3), "failed", "certification_command_failed"),
        ((retired, qualified, qualified, passed, 0), "certified", "all_units_certified_on_a_qualified_host"),
    ]
    for (retirement, preflight, postflight, outcomes, returncode), result, reason in cases:
        verdict = check.certification_verdict(
            retirement=retirement,
            preflight=preflight,
            postflight=postflight,
            outcomes=outcomes,
            returncode=returncode,
        )
        assert (verdict["result"], verdict["reason"]) == (result, reason), (verdict, result, reason)


def test_certification_verdict_reports_a_units_own_refusal_as_not_certifiable():
    """A unit that refused its own host is a void measurement, not a product failure.

    The phase preflight is taken before the whole serial run; each unit re-qualifies at the moment
    it runs, which is the only measurement that describes the host that unit competed with. Without
    this branch that refusal was reported as `certification_unit_failed` and blamed on the product.
    """

    check = load_check_module()
    qualified = {"qualified": True, "reasons": []}
    retired = {"retired": True, "survivors": []}
    refused = {
        "tests/test_a.py::test_one": {
            "outcome": "error",
            "detail": f'failed on setup with "NotCertifiableError: {latency_calibration.NOT_CERTIFIABLE}: '
            '{\\"reasons\\": [{\\"signal\\": \\"procs_running_p75\\", \\"measured\\": 40.0, \\"limit\\": 12.0}]}"',
            "seconds": 2.0,
        },
        "tests/test_b.py::test_two": {"outcome": "passed", "detail": "", "seconds": 1.0},
    }
    verdict = check.certification_verdict(retirement=retired, preflight=qualified, postflight=qualified, outcomes=refused, returncode=1)
    assert (verdict["result"], verdict["reason"]) == ("not-certifiable", "certification_unit_not_certifiable"), verdict
    assert set(verdict["evidence"]["refused"]) == {"tests/test_a.py::test_one"}, verdict
    assert verdict["evidence"]["also_failed"] == {}, verdict

    # A breach that is NOT a refusal still reads as a product failure; the new branch must not
    # launder every red into "not certifiable".
    breached = {"tests/test_a.py::test_one": {"outcome": "failure", "detail": "I3b dockview_load_layout breached its fixed ceiling", "seconds": 1.0}}
    breach_verdict = check.certification_verdict(retirement=retired, preflight=qualified, postflight=qualified, outcomes=breached, returncode=1)
    assert (breach_verdict["result"], breach_verdict["reason"]) == ("failed", "certification_unit_failed"), breach_verdict

    # One unit refusing must never hide a DIFFERENT unit's genuine red. Observed exactly once in a
    # real --certification-only run: the phase's own control refused on the retired
    # cpu_work_p75_ms while S1 failed on its terminal-pressure warm-up, and only the refusal
    # reached the printed evidence.
    mixed = {
        "tests/test_a.py::test_one": refused["tests/test_a.py::test_one"],
        "tests/test_d.py::test_four": {"outcome": "failure", "detail": "breached its fixed ceiling", "seconds": 1.0},
        "tests/test_c.py::test_three": {"outcome": "passed", "detail": "", "seconds": 1.0},
    }
    mixed_verdict = check.certification_verdict(retirement=retired, preflight=qualified, postflight=qualified, outcomes=mixed, returncode=1)
    assert (mixed_verdict["result"], mixed_verdict["reason"]) == ("not-certifiable", "certification_unit_not_certifiable"), mixed_verdict
    assert set(mixed_verdict["evidence"]["refused"]) == {"tests/test_a.py::test_one"}, mixed_verdict
    assert set(mixed_verdict["evidence"]["also_failed"]) == {"tests/test_d.py::test_four"}, mixed_verdict


def _certification_unit_modules():
    check = load_check_module()
    return sorted({nodeid.partition("::")[0] for nodeid in check.CERTIFICATION_NODE_IDS})


def test_no_certification_unit_keeps_a_private_host_qualifier_or_admission():
    """One owner for "may this host certify". A second owner can veto the better one.

    Measured on keivenc-linux1: 20 s after 40 spinners exited, `os.getloadavg()[0]` still read
    35.34 against the private 16.0 limit that used to live in test_chat_store.py, while the
    windowed owner measured procs_running p75 7 and cpu some-stall 0.0074 and correctly qualified
    the host. The same estimator failed 2 of 6 full gate runs at 17.31 and 17.52 after the parallel
    lanes it was measuring had already retired.
    """

    banned_calls = {"getloadavg"}
    offenders = {}
    for relative in [*_certification_unit_modules(), "tools/check.py", "tests/latency_calibration.py"]:
        _source, tree = parsed_python_source(REPO_ROOT / relative)
        called = {
            node.func.attr
            for node in ast.walk(tree)
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in banned_calls
        }
        # latency_calibration records the lagging averages as evidence and asserts nothing on them.
        if relative == "tests/latency_calibration.py":
            assert called == {"getloadavg"}, called
            assert "lagging_load_average" not in latency_calibration.HOST_QUALIFICATION_LIMITS
            continue
        if called:
            offenders[relative] = sorted(called)
        # The private admission helper each unit used to carry, sharing only the env-var name.
        private = {
            node.name
            for node in ast.walk(tree)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in {"_certification_phase_requested", "certification_phase_only"}
        }
        if private:
            offenders.setdefault(relative, []).extend(sorted(private))
        # And no private threshold on a host signal, under any name.
        thresholds = {
            target.id
            for node in ast.walk(tree)
            if isinstance(node, ast.Assign)
            for target in node.targets
            if isinstance(target, ast.Name) and ("LOAD_PER_CORE" in target.id or target.id.endswith("_MAX_LOAD"))
        }
        if thresholds:
            offenders.setdefault(relative, []).extend(sorted(thresholds))
    assert offenders == {}, offenders


def test_every_certification_unit_asks_the_shared_owner_before_it_measures():
    """Each unit requests `certification_phase_only`, and gets it from the one factory.

    It must also be the FIRST fixture in the signature: it decides admission and host fitness, and
    both decisions have to be made before the unit's own browser/server fixtures load the machine
    they are about to describe.
    """

    check = load_check_module()
    factory_modules = set()
    for nodeid in check.CERTIFICATION_NODE_IDS:
        relative, _, name = nodeid.partition("::")
        _source, tree = parsed_python_source(REPO_ROOT / relative)
        definitions = [node for node in ast.walk(tree) if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name]
        assert len(definitions) == 1, (nodeid, len(definitions))
        parameters = [argument.arg for argument in definitions[0].args.args]
        assert parameters and parameters[0] == "certification_phase_only", (nodeid, parameters)
        assigned = [
            node
            for node in ast.walk(tree)
            if isinstance(node, ast.Assign)
            and any(isinstance(target, ast.Name) and target.id == "certification_phase_only" for target in node.targets)
            and isinstance(node.value, ast.Call)
            and (getattr(node.value.func, "attr", None) or getattr(node.value.func, "id", None)) == "certification_phase_fixture"
        ]
        assert len(assigned) == 1, (relative, "certification_phase_only must come from certification_phase_fixture()")
        factory_modules.add(relative)
    assert factory_modules == set(_certification_unit_modules()), factory_modules


def test_require_qualified_host_refuses_instead_of_skipping_and_names_every_reason(linux_reference_platform):
    """Negative control: an unqualified host reds the node with the literal and its evidence.

    A skip is the failure mode this whole phase exists to remove - it is a green a reader cannot
    tell apart from a certification.
    """

    limits = latency_calibration.HOST_QUALIFICATION_LIMITS
    loaded = {signal: limit * 4 for signal, limit in limits.items()}
    with pytest.raises(latency_calibration.NotCertifiableError) as refusal:
        latency_calibration.require_qualified_host(
            nodeid="tests/test_check_runner.py::negative-control",
            label="negative control",
            measurement=loaded,
            evidence_root=Path("/tmp/yomux-latency-evidence"),
        )
    assert latency_calibration.NOT_CERTIFIABLE in str(refusal.value)
    assert {reason["signal"] for reason in refusal.value.evidence["reasons"]} == set(limits), refusal.value.evidence
    assert refusal.value.evidence["stage"] == "host_qualification"
    artifact = json.loads(Path(refusal.value.evidence["artifact"]).read_text(encoding="utf-8"))
    assert artifact["qualification"]["qualified"] is False and artifact["qualification"]["reasons"], artifact

    # It is an AssertionError, so it reds the node; it is NOT a Skipped, so nothing reports green.
    assert isinstance(refusal.value, AssertionError)
    assert not isinstance(refusal.value, pytest.skip.Exception)

    # A qualified host returns the measurement rather than raising, and returns the same dict shape
    # the phase runner reads.
    inside = {signal: limit / 2 for signal, limit in limits.items()}
    qualified = latency_calibration.require_qualified_host(nodeid="n", label="l", measurement=inside)
    assert qualified["qualified"] is True and qualified["reasons"] == []


def test_certification_host_qualification_requires_two_clean_windows_after_a_transient(monkeypatch, linux_reference_platform):
    limits = latency_calibration.HOST_QUALIFICATION_LIMITS
    red = latency_calibration.host_qualification({signal: limit * 4 for signal, limit in limits.items()})
    green = latency_calibration.host_qualification({signal: limit / 4 for signal, limit in limits.items()})
    windows = iter((red, green, green))
    calls = []

    def qualify(**kwargs):
        calls.append(kwargs)
        return next(windows)

    monkeypatch.setattr(latency_calibration, "host_qualification", qualify)
    recovered = latency_calibration.certification_host_qualification()

    assert recovered["qualified"] is True
    assert len(calls) == 3
    assert recovered["confirmation"]["recovered_transient"] is True
    assert [window["qualified"] for window in recovered["confirmation"]["windows"]] == [False, True, True]
    assert recovered["confirmation"]["maximum_windows"] == latency_calibration.HOST_QUALIFICATION_MAX_WINDOWS


def test_certification_host_qualification_converges_after_the_observed_post_gate_red_green_red(monkeypatch, linux_reference_platform):
    limits = latency_calibration.HOST_QUALIFICATION_LIMITS
    red = latency_calibration.host_qualification({signal: limit * 4 for signal, limit in limits.items()})
    green = latency_calibration.host_qualification({signal: limit / 4 for signal, limit in limits.items()})
    sequence = (False, True, False, True, True)
    windows = iter(green if qualified else red for qualified in sequence)
    monkeypatch.setattr(latency_calibration, "host_qualification", lambda **_kwargs: next(windows))

    recovered = latency_calibration.certification_host_qualification()

    assert recovered["qualified"] is True
    assert recovered["confirmation"]["recovered_transient"] is True
    assert [window["qualified"] for window in recovered["confirmation"]["windows"]] == list(sequence)


@pytest.mark.parametrize(
    "sequence",
    [
        (False, False, False, False, False),
        (False, True, False, True, False),
        (False, False, True, False, True),
    ],
)
def test_certification_host_qualification_never_recovers_without_two_clean_confirmations(monkeypatch, sequence, linux_reference_platform):
    limits = latency_calibration.HOST_QUALIFICATION_LIMITS
    red = latency_calibration.host_qualification({signal: limit * 4 for signal, limit in limits.items()})
    green = latency_calibration.host_qualification({signal: limit / 4 for signal, limit in limits.items()})
    windows = iter(green if qualified else red for qualified in sequence)
    monkeypatch.setattr(latency_calibration, "host_qualification", lambda **_kwargs: next(windows))

    refused = latency_calibration.certification_host_qualification()

    assert refused["qualified"] is False
    assert refused["confirmation"]["recovered_transient"] is False
    assert [window["qualified"] for window in refused["confirmation"]["windows"]] == list(sequence)


def test_certification_phase_fixture_skips_when_unasked_and_refuses_on_an_unqualified_host(monkeypatch, linux_reference_platform):
    """The two outcomes of the shared fixture are deliberately different, and neither is a pass."""

    class _Node:
        name = "test_probe_certification_unit"
        nodeid = "tests/test_probe.py::test_probe_certification_unit"

    class _Request:
        node = _Node()

        class config:
            class invocation_params:
                args = ("tests/",)

    fixture_function = latency_calibration.certification_phase_fixture("YOLOMUX_PROBE_CERTIFICATION").__wrapped__

    # Not asked for: a skip, which the phase runner reports as certification_unit_did_not_run.
    monkeypatch.delenv("YOLOMUX_PROBE_CERTIFICATION", raising=False)
    with pytest.raises(pytest.skip.Exception) as skipped:
        fixture_function(_Request())
    assert "YOLOMUX_PROBE_CERTIFICATION" in str(skipped.value)

    # Asked for on an unqualified host: NOT CERTIFIABLE, never a skip.
    monkeypatch.setenv("YOLOMUX_PROBE_CERTIFICATION", "1")
    limits = latency_calibration.HOST_QUALIFICATION_LIMITS
    monkeypatch.setattr(
        latency_calibration,
        "measure_host_resources",
        lambda **_kwargs: {signal: limit * 5 for signal, limit in limits.items()},
    )
    with pytest.raises(latency_calibration.NotCertifiableError) as refusal:
        fixture_function(_Request())
    assert latency_calibration.NOT_CERTIFIABLE in str(refusal.value)
    assert refusal.value.evidence["nodeid"] == _Node.nodeid

    # Asked for on a qualified host: the measurement is handed to the unit, not swallowed.
    monkeypatch.setattr(
        latency_calibration,
        "measure_host_resources",
        lambda **_kwargs: {signal: limit / 3 for signal, limit in limits.items()},
    )
    assert fixture_function(_Request())["qualified"] is True


def test_certify_verdicts_cannot_reach_green_through_a_refusal(tmp_path):
    """Negative control: every verdict inside its ceiling still refuses on an unqualified host.

    The measurement here is comfortably green. Only the host decides the outcome, and the refusal
    carries the raw verdicts it declined to certify rather than discarding them.
    """

    evidence_root = Path("/tmp") / "yomux-latency-evidence"
    green = [latency_calibration.fixed_ceiling_verdict(label=f"op-{index}", raw_measured_ms=1.0, ceiling_ms=100.0) for index in range(3)]
    assert all(verdict["passed"] for verdict in green)

    unqualified = {
        "qualified": False,
        "reasons": [
            {
                "signal": "cpu_stall_some_fraction",
                "measured": 0.42,
                "limit": latency_calibration.HOST_QUALIFICATION_LIMITS["cpu_stall_some_fraction"],
                "reason": "over_limit",
            }
        ],
    }
    with pytest.raises(latency_calibration.NotCertifiableError) as refusal:
        latency_calibration.certify_verdicts(
            nodeid="tests/test_check_runner.py::negative-control",
            label="negative control",
            verdicts=green,
            qualification=unqualified,
            evidence_root=evidence_root,
        )
    assert latency_calibration.NOT_CERTIFIABLE in str(refusal.value)
    assert [verdict["passed"] for verdict in refusal.value.evidence["verdicts"]] == [True, True, True]
    assert refusal.value.evidence["reasons"] == unqualified["reasons"]

    # And a qualified host with one breach is a breach, not a refusal: the ceiling never moves.
    qualified = {"qualified": True, "reasons": []}
    breach = [*green, latency_calibration.fixed_ceiling_verdict(label="op-slow", raw_measured_ms=101.0, ceiling_ms=100.0)]
    with pytest.raises(AssertionError) as failure:
        latency_calibration.certify_verdicts(nodeid="n", label="breach", verdicts=breach, qualification=qualified, evidence_root=evidence_root)
    assert not isinstance(failure.value, latency_calibration.NotCertifiableError)
    assert "op-slow" in str(failure.value)
    assert latency_calibration.certify_verdicts(nodeid="n", label="green", verdicts=green, qualification=qualified, evidence_root=evidence_root)["verdicts"] == green


CERTIFICATION_LOAD_FILE_BYTES = 262_144


def _burn_cpu_and_disk(deadline_monotonic, scratch):
    """One fixed load unit: a busy CPU loop plus repeated fsynced writes, until the deadline."""

    value = 1
    payload = b"x" * CERTIFICATION_LOAD_FILE_BYTES
    with open(scratch, "wb", buffering=0) as handle:
        while time.monotonic() < deadline_monotonic:
            for index in range(200_000):
                value = (value ^ index) * 2654435761 & 0xFFFFFFFF
            handle.seek(0)
            handle.write(payload)
            os.fsync(handle.fileno())


certification_phase_only = latency_calibration.certification_phase_fixture()


def test_certification_host_qualifier_refuses_a_genuinely_loaded_host(certification_phase_only, tmp_path):
    """Prove the qualifier still separates its own qualified baseline from real CPU and fsync load.
    The refusal must name a signal this load moved, so ambient load cannot satisfy the control.
    """

    baseline = certification_phase_only["measurement"]
    scratch_filesystem = os.statvfs(tmp_path)
    available_disk_bytes = scratch_filesystem.f_bavail * scratch_filesystem.f_frsize
    # Keep one file span in reserve per worker so the negative control cannot consume all scratch.
    disk_worker_limit = available_disk_bytes // (2 * CERTIFICATION_LOAD_FILE_BYTES)
    assert disk_worker_limit >= 1, f"negative control scratch has only {available_disk_bytes} free bytes"
    workers = min(4 * (os.cpu_count() or 1), 96, disk_worker_limit)
    deadline = time.monotonic() + 6.0
    scratch_paths = [tmp_path / f"load-{index}.bin" for index in range(workers)]
    processes = [
        multiprocessing.Process(target=_burn_cpu_and_disk, args=(deadline, str(scratch_path)))
        for scratch_path in scratch_paths
    ]
    try:
        for process in processes:
            process.start()
        loaded = latency_calibration.measure_host_resources(evidence_root=Path("/tmp/yomux-latency-evidence"), sample_seconds=1.5)
    finally:
        for process in processes:
            process.join(timeout=30)
            if process.is_alive():
                process.terminate()
                process.join(timeout=10)
        for scratch_path in scratch_paths:
            with scratch_path.open("r+b", buffering=0) as handle:
                os.fsync(handle.fileno())
            scratch_path.unlink()
        io_signals = ("io_stall_full_fraction", "io_stall_some_fraction")
        io_limits = {signal: latency_calibration.HOST_QUALIFICATION_LIMITS[signal] for signal in io_signals}
        io_drain = latency_calibration.certification_host_qualification(
            evidence_root=Path("/tmp/yomux-latency-evidence"), limits=io_limits
        )
    assert io_drain["qualified"], io_drain
    refusal = latency_calibration.host_qualification(loaded)
    reported = [*latency_calibration.HOST_QUALIFICATION_LIMITS, *latency_calibration.HOST_QUALIFICATION_EVIDENCE_ONLY]
    evidence = {
        "workers": workers,
        "baseline": {signal: baseline.get(signal) for signal in reported},
        "loaded": {signal: loaded.get(signal) for signal in reported},
        "evidence_only": refusal["evidence_only"],
        "reasons": refusal["reasons"],
    }
    artifact = latency_calibration.write_latency_evidence(
        nodeid="tests/test_check_runner.py::test_certification_host_qualifier_refuses_a_genuinely_loaded_host", label="host-qualifier-negative-control", payload=evidence,
    )
    print(f"host qualifier negative control: {evidence}; artifact={artifact}")

    assert refusal["qualified"] is False, {**evidence, "artifact": str(artifact)}
    moved = [
        reason["signal"]
        for reason in refusal["reasons"]
        if reason["reason"] == "over_limit"
        and baseline.get(reason["signal"]) is not None
        and float(reason["measured"]) > float(baseline[reason["signal"]])
    ]
    assert moved, {**evidence, "artifact": str(artifact)}
    # Require both CPU signals so one fragile signal cannot carry the control; up to 96 workers moved them from 4-17 to 95-120 and 0.0018-0.0100 to 0.483-0.842.
    # Disk signals are not required because container scratch differs from the host volumes measured by /proc/diskstats; host-side probes of this load read 0.918-0.980.
    # disk_in_flight_max remains evidence-only because qualified hosts reach higher values than saturated ones.
    over_limit = {reason["signal"] for reason in refusal["reasons"] if reason["reason"] == "over_limit"}
    assert {"procs_running_p75", "cpu_stall_some_fraction"} <= over_limit, {
        **evidence,
        "over_limit": sorted(over_limit),
        "artifact": str(artifact),
    }
    assert "disk_in_flight_max" not in over_limit, sorted(over_limit)
    assert "disk_in_flight_max" in latency_calibration.HOST_QUALIFICATION_EVIDENCE_ONLY
    # The dropped signal remains measured on both sides, and identical limits apply in both directions.
    assert baseline["disk_in_flight_max"] is not None and loaded["disk_in_flight_max"] is not None
    assert refusal["limits"] == latency_calibration.host_qualification(baseline)["limits"] == dict(latency_calibration.HOST_QUALIFICATION_LIMITS)


def test_certification_refusal_prints_the_literal_not_certifiable_with_its_evidence(capsys):
    check = load_check_module()
    payload = {
        "result": "not-certifiable",
        "reason": "host_unqualified_preflight",
        "evidence": [{"signal": "io_stall_some_fraction", "measured": 0.31, "limit": 0.05}],
        "wall_seconds": 2.0,
        "evidence_dir": "/tmp/yomux-certification/probe",
    }
    check.print_certification(payload, None)
    output = capsys.readouterr().out
    assert latency_calibration.NOT_CERTIFIABLE in output, output
    assert "io_stall_some_fraction" in output and "0.31" in output, output
    assert "/tmp/yomux-certification/probe" in output, output


def test_certification_exit_code_is_distinct_from_a_lane_failure():
    check = load_check_module()
    assert check.EXIT_NOT_CERTIFIABLE == 4
    assert len({check.EXIT_LANE_FAILED, check.EXIT_USAGE, check.EXIT_REFUSED, check.EXIT_NOT_CERTIFIABLE}) == 4


@contextmanager
def owned_process_tree():
    """One process that owns one child, so assertions never depend on the caller's own tree.

    The pytest process running this test has its own descendants, and inside the gate it has many.
    A retirement assertion made against `os.getpid()` therefore measures the suite, not the code.
    """

    owner = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import subprocess, sys, time; "
            "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
            "time.sleep(60)",
        ],
        start_new_session=True,
    )
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and not descendant_pids_of(owner.pid):
            time.sleep(0.05)
        yield owner
    finally:
        terminate_process_group(owner, grace_seconds=0.5)


def descendant_pids_of(pid):
    check = load_check_module()
    return [process["pid"] for process in check.descendant_processes(pid)]


def test_owned_process_tree_retires_child_before_losing_parent_relationship():
    children = []
    try:
        with owned_process_tree() as owner:
            children = descendant_pids_of(owner.pid)
            assert children
        assert all(process_state(pid) in {"", "Z"} for pid in children)
    finally:
        for pid in children:
            if process_state(pid) not in {"", "Z"}:
                os.kill(pid, signal.SIGKILL)


def test_retirement_joins_a_real_owned_child_and_reports_a_survivor_by_deadline(monkeypatch):
    """Retirement is a join on a measured predicate, and a breach names the surviving process."""

    check = load_check_module()
    # The container half has its own tests below; this one is about the process walk, and the gate
    # itself runs inside the test image where no docker client exists at all.
    monkeypatch.setattr(check, "running_test_containers", lambda: {"available": True, "reason": "", "image": "probe", "containers": []})
    with owned_process_tree() as owner:
        grandchildren = descendant_pids_of(owner.pid)
        assert grandchildren, "the owner process never started its child"
        breach = check.retire_owned_processes(pid=owner.pid, deadline_seconds=0.5)
        assert breach["retired"] is False, breach
        assert set(grandchildren) <= {process["pid"] for process in breach["survivors"]}, breach
        assert breach["seconds"] >= 0.5, breach
        assert breach["owner_pid"] == owner.pid

    joined = check.retire_owned_processes(pid=owner.pid, deadline_seconds=10)
    assert joined["retired"] is True and joined["survivors"] == [], joined
    assert joined["sync_seconds"] >= 0, joined


def test_certification_evidence_dir_must_stay_under_tmp():
    check = load_check_module()
    assert check.certification_evidence_dir("/tmp/yomux-certification/explicit") == Path("/tmp/yomux-certification/explicit")
    assert str(check.certification_evidence_dir(None)).startswith(f"{os.environ['YOLOMUX_TEST_ROOT']}/certification/")
    with pytest.raises(ValueError):
        check.certification_evidence_dir("/var/yomux-certification")


def test_certification_only_refuses_a_lane_selection():
    """--certification-only runs no lanes, so combining it with --lane is a usage error, not a silent win."""

    check = load_check_module()
    with pytest.raises(SystemExit) as exit_info:
        check.main(["--certification-only", "--lane", "whitespace"])
    assert exit_info.value.code == check.EXIT_USAGE


def test_host_qualification_refuses_over_limit_signals_and_names_each_one():
    """Every unqualified signal is reported with its measured value and its limit, never summarised."""

    limits = dict(latency_calibration.HOST_QUALIFICATION_LIMITS)
    inside = {signal: limit / 2 for signal, limit in limits.items()}
    assert latency_calibration.host_qualification(inside, limits=limits)["qualified"] is True

    over = {**inside, "disk_busy_fraction_max": limits["disk_busy_fraction_max"] * 3, "procs_running_p75": limits["procs_running_p75"] * 4}
    refusal = latency_calibration.host_qualification(over, limits=limits)
    assert refusal["qualified"] is False
    assert {reason["signal"] for reason in refusal["reasons"]} == {"disk_busy_fraction_max", "procs_running_p75"}
    assert all(reason["reason"] == "over_limit" and reason["measured"] > reason["limit"] for reason in refusal["reasons"])

    # Fail closed: a signal this kernel does not expose is an unqualified host, never a silent pass.
    absent = {**inside, "io_stall_some_fraction": None}
    unavailable = latency_calibration.host_qualification(absent, limits=limits)
    assert unavailable["qualified"] is False
    assert unavailable["reasons"] == [{"signal": "io_stall_some_fraction", "measured": None, "limit": limits["io_stall_some_fraction"], "reason": "signal_unavailable"}]


def test_global_memory_psi_is_diagnostic_and_does_not_refuse_the_host():
    limits = dict(latency_calibration.HOST_QUALIFICATION_LIMITS)
    measurement = {signal: limit / 2 for signal, limit in limits.items()}
    measurement["memory_stall_full_fraction"] = 0.9

    qualification = latency_calibration.host_qualification(measurement, limits=limits)

    assert qualification["qualified"] is True, qualification
    assert qualification["reasons"] == []
    assert "memory_stall_full_fraction" not in qualification["limits"]
    assert qualification["evidence_only"]["memory_stall_full_fraction"].startswith("unvalidated_global_signal:")


def test_host_qualification_measures_this_host_with_windowed_and_instantaneous_signals():
    """The real probe must return every asserted signal; a decaying average is evidence only."""

    measurement = latency_calibration.measure_host_resources(evidence_root=Path("/tmp/yomux-latency-evidence"))
    for signal in latency_calibration.HOST_QUALIFICATION_LIMITS:
        assert signal in measurement, (signal, sorted(measurement))
    assert measurement["window_seconds"] >= latency_calibration.HOST_SAMPLE_SECONDS
    # Never "at least 2": the instantaneous samples are taken in whatever is left of the window
    # after the two work units, which is least when the host is busiest. A 2026-08-08 probe under
    # 96-worker saturation came back with ONE procs_running sample and reported its p75 from it.
    if platform.system() == "Linux":
        assert measurement["procs_running_samples"] >= latency_calibration.HOST_INSTANT_SAMPLE_MINIMUM, measurement
    else:
        assert measurement["procs_running_samples"] == 0, measurement
        assert latency_calibration.host_qualification(measurement)["qualified"] is False
    assert len(measurement["cpu_work_samples_ms"]) == latency_calibration.HOST_CPU_WORK_SAMPLES
    assert len(measurement["storage_work_samples_ms"]) == latency_calibration.HOST_STORAGE_WORK_SAMPLES
    assert measurement["cpu_work_median_ms"] == round(latency_calibration.work_unit_statistic(measurement["cpu_work_samples_ms"]), 3)
    assert measurement["storage_work_median_ms"] == round(latency_calibration.work_unit_statistic(measurement["storage_work_samples_ms"]), 3)
    # Recorded, never asserted.
    assert "lagging_load_average" in measurement
    assert "lagging_load_average" not in latency_calibration.HOST_QUALIFICATION_LIMITS

    # Same for every signal the placement rule retired from the limits: measured, reported, and
    # reported with the detail that disqualified it. `disk_in_flight_max` is a literal maximum over
    # instantaneous queue depths, so its own p75 and per-device split are what show the maximum to
    # be a lone instant on a stacked device-mapper volume rather than a busy host.
    for signal, reason in latency_calibration.HOST_QUALIFICATION_EVIDENCE_ONLY.items():
        assert signal in measurement, (signal, sorted(measurement))
        assert signal not in latency_calibration.HOST_QUALIFICATION_LIMITS, signal
        assert reason and reason.split(":")[0].isidentifier(), (signal, reason)
    if platform.system() == "Linux":
        assert measurement["disk_in_flight_p75"] is not None and measurement["disk_in_flight_samples"] >= latency_calibration.HOST_INSTANT_SAMPLE_MINIMUM
    else:
        assert measurement["disk_in_flight_p75"] is None and measurement["disk_in_flight_samples"] == 0
    if measurement["disk_in_flight_p75"] is not None:
        assert measurement["disk_in_flight_p75"] <= measurement["disk_in_flight_max"], measurement
    assert set(measurement["disk_in_flight_max_per_device"]) == set(measurement["disk_devices"]), measurement

    # And a qualification carries the same reasons, so one artifact is enough to audit the drop.
    qualification = latency_calibration.host_qualification(measurement)
    assert qualification["evidence_only"] == dict(latency_calibration.HOST_QUALIFICATION_EVIDENCE_ONLY)
    assert {reason["signal"] for reason in qualification["reasons"]} & set(qualification["evidence_only"]) == set()
    # A caller that supplies its own limits covering one of these names DID assert it, so the
    # payload must stop claiming it was left unasserted rather than repeat the module constant.
    asserted_instead = latency_calibration.host_qualification(measurement, limits={"disk_in_flight_max": 8.0})
    assert asserted_instead["evidence_only"] == {
        signal: reason for signal, reason in latency_calibration.HOST_QUALIFICATION_EVIDENCE_ONLY.items()
        if signal != "disk_in_flight_max"
    }, asserted_instead["evidence_only"]


def test_host_qualification_initializes_storage_probe_before_measured_counters(monkeypatch, tmp_path):
    """A fresh evidence root must not count its own SQLite initialization as host load."""

    evidence_root = tmp_path / "host-qualification"
    probe_path = latency_calibration.host_storage_probe_path(evidence_root)
    events = []
    original_storage_work = latency_calibration._storage_work_samples_ms

    def read_pressure():
        events.append(("pressure", probe_path.exists()))
        return None

    def read_disk():
        events.append(("disk", probe_path.exists()))
        return {}

    def storage_work(path):
        events.append(("storage-before", path.exists()))
        samples = original_storage_work(path)
        events.append(("storage-after", path.exists()))
        return samples

    monkeypatch.setattr(latency_calibration, "_read_pressure_totals", read_pressure)
    monkeypatch.setattr(latency_calibration, "_read_disk_counters", read_disk)
    monkeypatch.setattr(latency_calibration, "_read_procs_running", lambda: None)
    monkeypatch.setattr(latency_calibration, "_cpu_work_samples_ms", lambda: [1.0] * latency_calibration.HOST_CPU_WORK_SAMPLES)
    monkeypatch.setattr(latency_calibration, "_storage_work_samples_ms", storage_work)
    monkeypatch.setattr(latency_calibration, "HOST_INSTANT_SAMPLE_MINIMUM", 1)

    measurement = latency_calibration.measure_host_resources(evidence_root=evidence_root, sample_seconds=0)

    assert probe_path.exists()
    assert events == [
        ("pressure", True),
        ("disk", True),
        ("disk", True),
        ("storage-before", True),
        ("storage-after", True),
        ("pressure", True),
        ("disk", True),
    ]
    assert len(measurement["storage_work_samples_ms"]) == latency_calibration.HOST_STORAGE_WORK_SAMPLES


def _with_outliers(samples: list[float], count: int, value: float = 10_000.0) -> list[float]:
    replaced = sorted(samples)
    for index in range(count):
        replaced[-(index + 1)] = value
    return replaced


def test_no_host_qualifier_statistic_is_moved_by_a_minority_of_its_samples():
    """The defect class this whole module exists to avoid: a statistic that is effectively a maximum.

    `cpu_work_p75_ms` used to be `nearest_rank(7 samples, 0.75)`, which selects the 6th of 7. Two
    scheduler excursions out of seven therefore set the reported value, and on 2026-08-08 that
    refused this box twice while every other signal sat at baseline. A statistic a minority of its
    own samples can move reports the worst instants of a probe, not what the probe measured.
    """

    for sample_count in (latency_calibration.HOST_CPU_WORK_SAMPLES, latency_calibration.HOST_STORAGE_WORK_SAMPLES):
        quiet = [10.0 + index / 1000 for index in range(sample_count)]
        at_baseline = latency_calibration.work_unit_statistic(quiet)
        minority = (sample_count - 1) // 2
        assert minority >= 3, sample_count
        assert latency_calibration.work_unit_statistic(_with_outliers(quiet, minority)) == at_baseline, sample_count
        # Not a constant either: a MAJORITY of starved samples still moves it, so the guard fires.
        assert latency_calibration.work_unit_statistic(_with_outliers(quiet, minority + 1)) > at_baseline, sample_count

    # procs_running keeps nearest-rank p75 - measured as a real p75, not a near-maximum, because
    # HOST_INSTANT_SAMPLE_MINIMUM keeps a quarter of the samples above the selected index.
    instants = [1.0] * latency_calibration.HOST_INSTANT_SAMPLE_MINIMUM
    selected_index = math.ceil(len(instants) * 0.75) - 1
    assert latency_calibration.outliers_required_to_move(len(instants), selected_index) >= 5
    assert latency_calibration.nearest_rank(_with_outliers(instants, 4), 0.75) == 1.0
    # The retired shape, kept as an executable statement of what was wrong: 7 samples needed 2.
    assert latency_calibration.outliers_required_to_move(7, math.ceil(7 * 0.75) - 1) == 2


def test_the_instantaneous_sample_floor_still_terminates_when_the_kernel_exposes_nothing(monkeypatch, linux_reference_platform):
    """Fail closed, and above all do not hang: the floor counts READS, not collected values.

    `HOST_INSTANT_SAMPLE_MINIMUM` keeps `procs_running_p75` an actual p75 when the work units eat
    the window. Spelling that floor as "until enough samples exist" would spin forever on any host
    without /proc/stat - every macOS run of this same module - instead of refusing it.
    """

    monkeypatch.setattr(latency_calibration, "_read_procs_running", lambda: None)
    started = time.monotonic()
    measurement = latency_calibration.measure_host_resources(evidence_root=Path("/tmp/yomux-latency-evidence"), sample_seconds=0.2)
    assert_timing(time.monotonic() - started < 60.0)
    assert measurement["procs_running_p75"] is None and measurement["procs_running_samples"] == 0, measurement
    refusal = latency_calibration.host_qualification(measurement)
    assert refusal["qualified"] is False
    unavailable_limit = latency_calibration.HOST_QUALIFICATION_LIMITS["procs_running_p75"]
    assert {"signal": "procs_running_p75", "measured": None, "limit": unavailable_limit, "reason": "signal_unavailable"} in refusal["reasons"], refusal["reasons"]


def test_recorded_baseline_samples_qualify_while_recorded_saturated_samples_still_refuse(linux_reference_platform):
    """Red before green, on the exact raw samples that were measured on this box on 2026-08-08.

    The first vector is the certification-phase refusal the user hit: five rounds clustered near
    12 ms and two excursions. Its median is 12.48 ms and every other signal in that run was at
    baseline, so the host was fit and the statistic said otherwise. The second is a real probe from
    the 96-worker load the phase's own negative control drives, and it must still refuse.
    """

    recorded_false_refusal_ms = [12.28, 12.26, 12.28, 12.48, 16.29, 21.52, 22.42]
    recorded_saturated_ms = [29.88, 17.06, 54.08, 52.86, 52.14, 35.88, 31.84, 61.99, 58.06, 52.36, 86.64, 40.82, 16.97, 40.4, 32.22]
    limits = latency_calibration.HOST_QUALIFICATION_LIMITS
    elsewhere_at_baseline = {signal: limit / 4 for signal, limit in limits.items()}

    fit = latency_calibration.host_qualification(
        {**elsewhere_at_baseline, "cpu_work_median_ms": latency_calibration.work_unit_statistic(recorded_false_refusal_ms)}
    )
    assert fit["qualified"] is True, fit["reasons"]
    # And the retired statistic on the same samples is what refused it.
    assert latency_calibration.nearest_rank(recorded_false_refusal_ms, 0.75) > 20.0

    refused = latency_calibration.host_qualification(
        {**elsewhere_at_baseline, "cpu_work_median_ms": latency_calibration.work_unit_statistic(recorded_saturated_ms)}
    )
    assert refused["qualified"] is False
    assert [reason["signal"] for reason in refused["reasons"]] == ["cpu_work_median_ms"], refused["reasons"]
    assert refused["reasons"][0]["reason"] == "over_limit"


def test_recorded_post_lane_refusals_now_qualify_while_a_recorded_saturated_probe_still_refuses(linux_reference_platform):
    """Red before green on whole measurements, not one signal at a time.

    The first vector is verbatim the probe that refused
    tests/test_gate_interaction.py::test_i3b_certification_dockview_load_layout_holds_the_fixed_ceiling
    inside a real exclusive phase on 2026-08-08, artifact
    test_i3b...-host-qualification-7-1786202890311143193-6509da16.json. Every signal in it sits
    between 3x and 12x inside its own limit and the host was refused anyway, on a single
    instantaneous device-mapper queue depth of 21 against a limit of 8. Two of three canonical gate
    attempts and one of two measured here died exactly this way.

    The second is the least extreme of 12 probes measured under the negative control's own
    96-worker CPU+fsync load, chosen deliberately: if the weakest saturated probe still refuses,
    every one of them does.
    """

    recorded_i3b_refusal = {
        "procs_running_p75": 8.0,
        "cpu_stall_some_fraction": 0.007364,
        "io_stall_some_fraction": 0.005838,
        "io_stall_full_fraction": 0.004946,
        "memory_stall_full_fraction": 0.0,
        "disk_busy_fraction_max": 0.109894,
        "disk_in_flight_max": 21,
        "cpu_work_median_ms": 12.2,
        "storage_work_median_ms": 2.76,
    }
    # The other canonical attempt, refused mid-run on cpu some-stall while its limit sat inside the
    # range an idle box already reaches.
    recorded_cpu_stall_refusal = {**recorded_i3b_refusal, "disk_in_flight_max": 1, "cpu_stall_some_fraction": 0.033485}
    weakest_saturated_probe = {
        "procs_running_p75": 104.0,
        "cpu_stall_some_fraction": 0.482971,
        "io_stall_some_fraction": 0.220091,
        "io_stall_full_fraction": 0.105317,
        "memory_stall_full_fraction": 0.0,
        "disk_busy_fraction_max": 0.917673,
        "disk_in_flight_max": 68,
        "cpu_work_median_ms": 16.225,
        "storage_work_median_ms": 9.647,
    }

    for recorded in (recorded_i3b_refusal, recorded_cpu_stall_refusal):
        # Red before: the retired set refused these, and on exactly the signals it was refused on.
        retired = latency_calibration.host_qualification(recorded, limits={**latency_calibration.HOST_QUALIFICATION_LIMITS, "disk_in_flight_max": 8.0, "cpu_stall_some_fraction": 0.030})
        assert retired["qualified"] is False, recorded
        # Green after.
        qualified = latency_calibration.host_qualification(recorded)
        assert qualified["qualified"] is True, qualified["reasons"]
        # The dropped signal is still measured and still reported, with its reason attached.
        assert qualified["measurement"]["disk_in_flight_max"] == recorded["disk_in_flight_max"]
        assert "disk_in_flight_max" in qualified["evidence_only"], qualified["evidence_only"]

    refused = latency_calibration.host_qualification(weakest_saturated_probe)
    assert refused["qualified"] is False
    fired = sorted(reason["signal"] for reason in refused["reasons"])
    # Never one signal away from a gate that cannot fail, and never carried by the dropped one.
    assert len(fired) >= 4, fired
    assert "disk_in_flight_max" not in fired, fired
    assert {"procs_running_p75", "cpu_stall_some_fraction", "io_stall_some_fraction", "disk_busy_fraction_max"} <= set(fired), fired


def test_every_asserted_limit_keeps_its_declared_margin_over_the_post_lane_population():
    """A threshold is answerable to a recorded population, not to the red it was asked to remove.

    And to the RIGHT population: the exclusive phase runs after `retire_owned_processes()`, never
    on an idle box, so `post_lane` is what every limit is placed against. Two properties, one
    margin constant, checked for every signal so the two sets cannot drift from the data:

    * safety - an asserted limit sits at or above GUARD_MARGIN x the highest value the statistic
      reached post-lane. Below that it refuses hosts the phase routinely runs on, which is what the
      retired set did: replayed over 84 post-lane probes it refused 12 of them.
    * reachability - a signal whose safety floor lands at or above the highest value real
      saturation produces cannot both stop refusing a fit host and still refuse a loaded one. It
      carries no threshold and appears in HOST_QUALIFICATION_EVIDENCE_ONLY with its reason.
    """

    populations = latency_calibration.HOST_QUALIFICATION_MEASURED_POPULATIONS
    limits = latency_calibration.HOST_QUALIFICATION_LIMITS
    evidence_only = latency_calibration.HOST_QUALIFICATION_EVIDENCE_ONLY
    margin = latency_calibration.HOST_QUALIFICATION_GUARD_MARGIN
    measured_signals = set(limits) | set(evidence_only)
    assert set(limits) & set(evidence_only) == set(), "a signal is asserted or it is evidence, never both"

    for name in ("post_lane", "baseline", "gate_loaded", "saturated"):
        recorded = populations[name]
        assert recorded["probes"] >= 19, (name, recorded["probes"])
        missing = [signal for signal in measured_signals if signal not in recorded]
        assert missing == [], (name, missing)
        for signal in measured_signals:
            low, high = recorded[signal]
            assert low <= high, (name, signal, low, high)

    for signal in sorted(measured_signals):
        floor = margin * populations["post_lane"][signal][1]
        saturated_high = populations["saturated"][signal][1]
        if signal in evidence_only:
            if evidence_only[signal].startswith("unvalidated_global_signal:"):
                assert signal == "memory_stall_full_fraction", signal
                assert saturated_high == 0.0, (signal, saturated_high)
                continue
            # The rule itself makes the drop, so the drop cannot be a preference. Both halves are
            # asserted: no safe limit is reachable, AND the inversion that causes it is recorded.
            assert floor >= saturated_high, (signal, floor, saturated_high)
            assert populations["post_lane"][signal][1] > populations["saturated"][signal][0], signal
            assert evidence_only[signal].startswith("populations_inverted"), signal
            continue
        assert limits[signal] >= floor, (signal, limits[signal], floor)

    for signal in ("cpu_work_median_ms", "storage_work_median_ms"):
        # A guard that a real gate trips is a discriminator with a badly placed limit, and this box
        # has already shown it is neither: keep the limit above the whole recorded gate population.
        assert limits[signal] > populations["gate_loaded"][signal][1], (signal, limits[signal])

    # Every asserted limit the negative control's load can reach must still be reachable by it, so
    # nothing survives here as a threshold that can no longer refuse anything.
    for signal in sorted(limits):
        saturated_high = populations["saturated"][signal][1]
        assert limits[signal] < saturated_high, (signal, limits[signal], saturated_high)


def test_host_qualification_cli_exits_four_with_the_literal_on_an_unqualified_host(tmp_path):
    """The same refusal, reachable as a standalone command for an operator or another runner."""

    environment = dict(os.environ)
    completed = subprocess.run(
        [sys.executable, "-m", "tests.latency_calibration", "--evidence-root", "/tmp/yomux-latency-evidence"],
        cwd=REPO_ROOT,
        env=environment,
        text=True,
        capture_output=True,
        check=False,
    )
    assert completed.returncode in (0, 4), completed.stdout + completed.stderr
    payload, _end = json.JSONDecoder().raw_decode(completed.stdout)
    assert payload["qualified"] is (completed.returncode == 0)
    if completed.returncode == 4:
        assert latency_calibration.NOT_CERTIFIABLE in completed.stdout
        assert payload["reasons"], payload


def test_retirement_probe_does_not_observe_itself(monkeypatch):
    """The snapshot is taken by a child process, so an unfiltered table can never retire.

    Observed exactly once as `owned_processes_not_retired` naming `ps -eo pid=,ppid=,command=` as
    the sole survivor: the probe was measuring the measurement.
    """

    check = load_check_module()
    monkeypatch.setattr(check, "running_test_containers", lambda: {"available": True, "reason": "", "image": "probe", "containers": []})
    quiet = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        owned = check.descendant_processes(quiet.pid)
        assert owned == [], owned
        assert [process for process in check.descendant_processes(os.getpid()) if "ps -eo" in str(process["command"])] == []
        joined = check.retire_owned_processes(pid=quiet.pid, deadline_seconds=5)
        assert joined["retired"] is True, joined
        assert_timing(joined["seconds"] < 5, joined)
    finally:
        quiet.kill()
        quiet.wait(timeout=10)


def test_retirement_counts_live_test_containers_the_process_walk_cannot_see(monkeypatch):
    """pytest re-executes inside the test image, so the lanes' real work is not our descendant.

    A retirement check that only walked the process tree reported "retired" while a full browser
    suite was still winding down inside a container, and the qualifier then measured that wind-down
    as ambient load.
    """

    check = load_check_module()
    image = check.docker_image.image_name(check.REPO_ROOT)
    monkeypatch.setattr(check.docker_image, "image_name", lambda _root: image)
    observed_command = []

    class Completed:
        returncode = 0
        stdout = "abc123\tUp 12 seconds\ndef456\tUp 3 seconds\n"

    def fake_run(command, **_kwargs):
        observed_command.append(command)
        return Completed()

    for name in product_env_names("CHECK_RUN_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(check.subprocess, "run", fake_run)
    probe = check.running_test_containers()
    assert observed_command[0] == ["docker", "ps", "--filter", f"ancestor={image}", "--format", "{{.ID}}\t{{.Status}}"]
    assert probe["available"] is True and probe["image"] == image
    assert [entry["container"] for entry in probe["containers"]] == ["abc123", "def456"]

    monkeypatch.setattr(check, "descendant_processes", lambda _pid: [])
    monkeypatch.setattr(check, "running_test_containers", lambda: probe)
    retirement = check.retire_owned_processes(deadline_seconds=0.3)
    assert retirement["retired"] is False, retirement
    assert retirement["container_probe"] == probe
    assert retirement["sync_seconds"] >= 0

    verdict = check.certification_verdict(retirement=retirement, preflight=None, postflight=None, outcomes=None, returncode=None)
    assert verdict["reason"] == "owned_processes_not_retired"
    assert verdict["evidence"]["container_probe"] == probe


def test_running_test_containers_reports_why_it_could_not_observe_docker(monkeypatch):
    """An unobservable docker client must carry its reason, never look like a proven-clean result.

    The gate's own tests execute inside the test image, which has no docker client: the first
    version raised FileNotFoundError straight through the phase and failed this suite in all four
    A/B runs.
    """

    check = load_check_module()
    image = check.docker_image.image_name(check.REPO_ROOT)
    monkeypatch.setattr(check.docker_image, "image_name", lambda _root: image)
    for name in product_env_names("CHECK_RUN_TOKEN"):
        monkeypatch.delenv(name, raising=False)

    class Failed:
        returncode = 1
        stdout = ""
        stderr = "Cannot connect to the Docker daemon"

    monkeypatch.setattr(check.subprocess, "run", lambda command, **_kwargs: Failed())
    refused = check.running_test_containers()
    assert refused == {"available": False, "reason": "Cannot connect to the Docker daemon", "image": image, "containers": []}

    def missing_binary(command, **_kwargs):
        raise FileNotFoundError(2, "No such file or directory", "docker")

    monkeypatch.setattr(check.subprocess, "run", missing_binary)
    absent = check.running_test_containers()
    assert absent["available"] is False and absent["containers"] == []
    assert "docker client unavailable" in absent["reason"], absent

    # And retirement still completes on such a host rather than raising through the phase.
    monkeypatch.setattr(check, "descendant_processes", lambda _pid: [])
    retirement = check.retire_owned_processes(deadline_seconds=0.3)
    assert retirement["retired"] is True, retirement
    assert retirement["container_probe"]["available"] is False


def test_running_test_containers_tracks_exact_run_owned_ids_by_token_label(monkeypatch):
    """A run that minted a token filters on its exact owner label, never the shared image ancestor.

    A foreign agent's container built from the identical test image carries no owner label, so it
    can neither block this run's certification nor falsely clear it.
    """

    check = load_check_module()
    image = check.docker_image.image_name(check.REPO_ROOT)
    observed = []

    class Completed:
        returncode = 0
        stdout = "owned123\tUp 4 seconds\n"

    monkeypatch.setattr(check.subprocess, "run", lambda command, **_kwargs: observed.append(command) or Completed())

    # With a token, ownership is proven by the exact label; the ancestor filter never appears.
    monkeypatch.setenv(check.CHECK_RUN_TOKEN_ENV, "tok-abc")
    owned = check.running_test_containers()
    assert observed[-1] == ["docker", "ps", "--filter", f"label={check.CONTAINER_OWNER_LABEL}=tok-abc", "--format", "{{.ID}}\t{{.Status}}"], observed[-1]
    assert [entry["container"] for entry in owned["containers"]] == ["owned123"]

    # An explicit token argument overrides the environment.
    check.running_test_containers(run_token="tok-explicit")
    assert observed[-1][3] == f"label={check.CONTAINER_OWNER_LABEL}=tok-explicit", observed[-1]

    # No token anywhere: image-ancestor discovery remains the fallback for a bare invocation.
    monkeypatch.delenv(check.CHECK_RUN_TOKEN_ENV, raising=False)
    monkeypatch.delenv("YOLOMUX_CHECK_RUN_TOKEN", raising=False)
    check.running_test_containers()
    assert observed[-1] == ["docker", "ps", "--filter", f"ancestor={image}", "--format", "{{.ID}}\t{{.Status}}"], observed[-1]


def test_retirement_refuses_when_docker_is_unobservable_after_the_gate_used_containers(monkeypatch):
    """An unobservable client cannot prove an owned container is gone; only a host-only run clears."""

    check = load_check_module()
    monkeypatch.setattr(check, "descendant_processes", lambda _pid: [])
    unobservable = {"available": False, "reason": "docker daemon is not reachable", "image": "probe", "containers": []}
    monkeypatch.setattr(check, "running_test_containers", lambda: unobservable)

    # The gate routed into Docker: absence is not proved, so retirement refuses and names the cause.
    refused = check.retire_owned_processes(deadline_seconds=0.3, expected_containers=True)
    assert refused["retired"] is False, refused
    assert refused["docker_unobservable"] is True, refused
    verdict = check.certification_verdict(retirement=refused, preflight=None, postflight=None, outcomes=None, returncode=None)
    assert verdict["reason"] == "owned_processes_not_retired", verdict
    assert verdict["evidence"]["docker_unobservable"] is True, verdict

    # The gate never used Docker (host run, or units running inside the image where there is no
    # client at all): there is no owned container to prove absent, and the process walk covered
    # what ran, so an unobservable client does not block.
    cleared = check.retire_owned_processes(deadline_seconds=0.3, expected_containers=False)
    assert cleared["retired"] is True and cleared["docker_unobservable"] is False, cleared


def test_retirement_shares_the_lease_start_key_owner_for_its_member_proof():
    """One owner of the reuse-proof identity: the barrier reads the WebDriver lease's start key.

    A second copy of process-start-key logic is exactly the divergence that lets one path guard a
    signal while another does not; this pins that the barrier imports the lease's owner, not a fork.
    """

    check = load_check_module()
    assert check.process_start_key is webdriver_lease.process_start_key


def test_retirement_authorizes_a_survivor_only_by_its_immutable_start_key(monkeypatch):
    """A PID whose start key changed was reused; the barrier proves the owned process gone, not alive.

    A bare descendant walk sees PID 5000 present on every poll and never retires. The proof-guarded
    barrier captures the key it first observed and, when `identity_fn` later reads a different key,
    knows the process it owned exited and the number belongs to someone else - so it retires and
    never treats the new occupant as its survivor.
    """

    check = load_check_module()
    monkeypatch.setattr(check, "running_test_containers", lambda: {"available": True, "reason": "", "image": "probe", "containers": []})
    # The descendant walk keeps reporting PID 5000 as present with the key we first captured.
    monkeypatch.setattr(check, "descendant_processes", lambda _pid: [{"pid": 5000, "ppid": 1, "command": "chrome", "start_key": "gen-A"}])

    # While the key still holds, the member is a proven survivor and retirement refuses by deadline.
    held = check.retire_owned_processes(pid=999, deadline_seconds=0.3, identity_fn=lambda _pid: "gen-A")
    assert held["retired"] is False, held
    assert [member["pid"] for member in held["survivors"]] == [5000], held

    # The PID is now reused (its key changed): the process we owned is gone. We must not keep waiting
    # on, nor ever signal, the new occupant under the stale proof - the barrier retires.
    reused = check.retire_owned_processes(pid=999, deadline_seconds=2.0, identity_fn=lambda _pid: "someone-elses-key")
    assert reused["retired"] is True, reused
    assert reused["survivors"] == [], reused
    assert_timing(reused["seconds"] < 2.0, reused)


def test_retirement_proves_a_reparented_or_exited_member_gone_without_a_bare_pid_match(monkeypatch):
    """A reparented-away or exited PID reads no key at all: proven gone, never a lingering survivor."""

    check = load_check_module()
    monkeypatch.setattr(check, "running_test_containers", lambda: {"available": True, "reason": "", "image": "probe", "containers": []})
    monkeypatch.setattr(check, "descendant_processes", lambda _pid: [{"pid": 5000, "ppid": 1, "command": "chrome", "start_key": "gen-A"}])
    retirement = check.retire_owned_processes(pid=999, deadline_seconds=2.0, identity_fn=lambda _pid: None)
    assert retirement["retired"] is True, retirement
    assert retirement["survivors"] == [], retirement


def test_retirement_excludes_an_inherited_login_shell_child_but_not_its_reused_pid(monkeypatch):
    """An exec-preserved shell child predates the gate; a later PID occupant does not."""

    check = load_check_module()
    monkeypatch.setattr(check, "running_test_containers", lambda: {"available": True, "reason": "", "image": "probe", "containers": []})
    member = {"pid": 5000, "ppid": 999, "command": "ambient-helper", "start_key": "old-life"}
    monkeypatch.setattr(check, "descendant_processes", lambda _pid: [member])

    inherited = check.retire_owned_processes(
        pid=999,
        deadline_seconds=0.3,
        identity_fn=lambda _pid: "old-life",
        inherited_descendants={5000: "old-life"},
    )
    assert inherited["retired"] is True and inherited["survivors"] == [], inherited

    member["start_key"] = "new-life"
    reused = check.retire_owned_processes(
        pid=999,
        deadline_seconds=0.3,
        identity_fn=lambda _pid: "new-life",
        inherited_descendants={5000: "old-life"},
    )
    assert reused["retired"] is False and [row["pid"] for row in reused["survivors"]] == [5000], reused


def test_platform_profile_owner_keeps_linux_and_fails_closed_off_it():
    """One owner of which signals a platform certifies. Linux keeps them; Darwin omits and refuses."""

    linux = latency_calibration.platform_profile("Linux")
    assert linux["certifiable"] is True
    assert linux["limits"] == dict(latency_calibration.HOST_QUALIFICATION_LIMITS)
    assert linux["uses_inotify_capacity"] is True and linux["omitted_signals"] == []

    darwin = latency_calibration.platform_profile("Darwin")
    assert darwin["certifiable"] is False
    assert darwin["reason_code"] == "no_recorded_platform_reference_population"
    assert darwin["limits"] == {}
    # Every Linux-only kernel signal is explicitly omitted, never asserted against an absent surface.
    assert set(darwin["omitted_signals"]) == set(latency_calibration.LINUX_ONLY_SIGNALS)
    assert darwin["uses_inotify_capacity"] is False

    # PSI stalls, procs_running and the disk signals are all Linux /proc surfaces.
    assert {"cpu_stall_some_fraction", "procs_running_p75", "disk_busy_fraction_max"} <= set(latency_calibration.LINUX_ONLY_SIGNALS)


def test_darwin_profile_is_admitted_only_by_retained_discriminating_populations(monkeypatch):
    populations = {
        "quiet": {"probes": 20, "cpu_work_median_ms": [4.0, 5.0], "storage_work_median_ms": [2.0, 3.0]},
        "post_lane": {"probes": 20, "cpu_work_median_ms": [5.0, 6.0], "storage_work_median_ms": [3.0, 4.0]},
        "saturated": {"probes": 20, "cpu_work_median_ms": [20.0, 30.0], "storage_work_median_ms": [12.0, 18.0]},
    }
    monkeypatch.setattr(latency_calibration, "DARWIN_HOST_QUALIFICATION_MEASURED_POPULATIONS", populations)

    profile = latency_calibration.platform_profile("Darwin")
    assert profile["certifiable"] is True, profile
    assert profile["limits"] == {"cpu_work_median_ms": 12.0, "storage_work_median_ms": 8.0}
    assert profile["reference_populations"] == ["quiet", "post_lane", "saturated"]
    assert profile["uses_inotify_capacity"] is False


def test_darwin_profile_rejects_present_but_non_discriminating_populations(monkeypatch):
    populations = {
        "quiet": {"probes": 20, "cpu_work_median_ms": [4.0, 5.0], "storage_work_median_ms": [2.0, 3.0]},
        "post_lane": {"probes": 20, "cpu_work_median_ms": [5.0, 6.0], "storage_work_median_ms": [3.0, 4.0]},
        "saturated": {"probes": 20, "cpu_work_median_ms": [10.0, 30.0], "storage_work_median_ms": [12.0, 18.0]},
    }
    monkeypatch.setattr(latency_calibration, "DARWIN_HOST_QUALIFICATION_MEASURED_POPULATIONS", populations)
    profile = latency_calibration.platform_profile("Darwin")
    assert profile["certifiable"] is False, profile
    assert profile["reason_code"] == "darwin_reference_population_not_discriminating"


def test_host_qualification_fails_closed_on_an_unprofiled_platform(monkeypatch):
    """An unprofiled platform (no recorded reference population) is NOT CERTIFIABLE, never a silent pass."""

    monkeypatch.setattr(latency_calibration.platform, "system", lambda: "Darwin")
    # Even handed a measurement that would satisfy every Linux limit, an unprofiled platform refuses.
    inside = {signal: limit / 2 for signal, limit in latency_calibration.HOST_QUALIFICATION_LIMITS.items()}
    qualification = latency_calibration.host_qualification(inside)
    assert qualification["qualified"] is False, qualification
    assert qualification["reasons"] == [{"signal": "platform", "measured": "Darwin", "limit": None, "reason": "no_recorded_platform_reference_population"}], qualification
    assert qualification["platform_profile"]["system"] == "Darwin"

    # An explicit limit set is a deliberate override and still qualifies - the owner only governs the
    # default profile, so a caller measuring a known signal set is never blocked by the platform gate.
    explicit = latency_calibration.host_qualification(inside, limits=dict(latency_calibration.HOST_QUALIFICATION_LIMITS))
    assert explicit["qualified"] is True, explicit


def test_certification_release_context_reports_sha_platform_and_generated_bundle_hashes():
    check = load_check_module()
    context = check.certification_release_context(REPO_ROOT)
    sha = context["full_sha"]
    assert sha is None or (len(sha) == 40 and all(c in "0123456789abcdef" for c in sha)), sha
    assert context["platform"]["system"] and context["platform"]["machine"], context
    assert set(context["generated_bundle_hashes"]) == set(static_build.ASSETS), context["generated_bundle_hashes"]
    for asset, digest in context["generated_bundle_hashes"].items():
        assert digest is None or (len(digest) == 64 and all(c in "0123456789abcdef" for c in digest)), (asset, digest)


def test_working_tree_clean_state_names_every_tracked_and_untracked_path(tmp_path):
    check = load_check_module()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.email", "t@t"], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.name", "t"], check=True)
    (repo / "tracked.txt").write_text("one\n", encoding="utf-8")
    subprocess.run(["git", "-C", str(repo), "add", "tracked.txt"], check=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-qm", "init"], check=True)

    clean = check.working_tree_clean_state(repo)
    assert clean == {"observable": True, "clean": True, "reason": "", "tracked": [], "untracked": [], "transient_untracked": []}, clean

    (repo / "tracked.txt").write_text("two\n", encoding="utf-8")
    (repo / "new.txt").write_text("x\n", encoding="utf-8")
    dirty = check.working_tree_clean_state(repo)
    assert dirty["clean"] is False and dirty["observable"] is True, dirty
    assert dirty["tracked"] == ["tracked.txt"] and dirty["untracked"] == ["new.txt"], dirty


def test_release_certification_ignores_untracked_progress_scratchpads(tmp_path):
    """A STATUS-REPORT or DOIT file the agent keeps its own progress in is not a build input, so an
    UNTRACKED one must not cost a release its exact-SHA certificate. Refusing over it bought no
    safety: the operator's only remedy was to move the file out of the tree and put it back after.
    A tracked modification is still refused -- that one really does change what the SHA names."""

    check = load_check_module()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "-C", str(repo), "init", "-q"], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.email", "t@example.com"], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.name", "t"], check=True)
    (repo / "app.py").write_text("x = 1\n", encoding="utf-8")
    subprocess.run(["git", "-C", str(repo), "add", "app.py"], check=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-qm", "seed"], check=True)
    assert check.working_tree_clean_state(repo)["clean"] is True

    (repo / "STATUS-REPORT.md").write_text("progress\n", encoding="utf-8")
    (repo / "queues").mkdir()
    (repo / "queues" / "DOIT.7.md").write_text("queue\n", encoding="utf-8")
    excused = check.working_tree_clean_state(repo)
    assert excused["clean"] is True, excused
    # Excused, never hidden: the evidence still names every path the certificate chose to ignore.
    assert sorted(excused["transient_untracked"]) == ["STATUS-REPORT.md", "queues/DOIT.7.md"], excused
    assert excused["untracked"] == [], excused

    # A name that merely starts with the same letters is NOT a scratchpad, and still refuses.
    (repo / "DOITNOT.py").write_text("real = 1\n", encoding="utf-8")
    assert check.working_tree_clean_state(repo)["clean"] is False

    # A tracked edit changes what the SHA names, so it refuses even for a scratchpad name.
    (repo / "DOITNOT.py").unlink()
    subprocess.run(["git", "-C", str(repo), "add", "STATUS-REPORT.md"], check=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-qm", "track it"], check=True)
    (repo / "STATUS-REPORT.md").write_text("edited\n", encoding="utf-8")
    tracked_edit = check.working_tree_clean_state(repo)
    assert tracked_edit["clean"] is False, tracked_edit
    assert tracked_edit["tracked"] == ["STATUS-REPORT.md"], tracked_edit


def test_exact_sha_certification_requires_a_fresh_checkout_at_both_ends():
    check = load_check_module()
    clean = {"observable": True, "clean": True, "reason": "", "tracked": [], "untracked": []}
    dirty = {"observable": True, "clean": False, "reason": "", "tracked": ["a.py"], "untracked": ["b.py"]}
    unobservable = {"observable": False, "clean": False, "reason": "no git", "tracked": [], "untracked": []}

    assert check.exact_sha_certification_admission(start_state=clean, end_state=clean)["admitted"] is True
    assert check.exact_sha_certification_admission(start_state=dirty, end_state=clean)["reason"] == "dirty_start_checkout"
    # A tree the run itself dirtied no longer certifies the exact SHA either.
    assert check.exact_sha_certification_admission(start_state=clean, end_state=dirty)["reason"] == "dirty_end_checkout"
    refused = check.exact_sha_certification_admission(start_state=dirty, end_state=clean)
    assert set(refused["detail"]) == {"tracked", "untracked"}, refused
    # Fail closed: an unobservable git state is never a clean one.
    assert check.exact_sha_certification_admission(start_state=unobservable, end_state=clean)["reason"] == "start_state_unobservable"


def test_run_certification_phase_records_the_release_context(monkeypatch, tmp_path):
    """Every certification payload carries SHA, platform, start/end clean state and bundle hashes."""

    check = load_check_module()
    monkeypatch.setattr(check, "retire_owned_processes", lambda **_kwargs: {"retired": False, "survivors": [{"pid": 1, "ppid": 0, "command": "x"}], "container_probe": {}, "docker_unobservable": False})
    payload, _lane = check.run_certification_phase(evidence_dir=tmp_path / "cert")
    release = payload["release"]
    assert set(release) >= {"full_sha", "platform", "generated_bundle_hashes", "start_clean_state", "end_clean_state", "exact_sha_certification"}, release
    assert release["start_clean_state"]["observable"] in (True, False)
    assert "admitted" in release["exact_sha_certification"], release


def test_run_certification_phase_refuses_a_certified_result_when_exact_sha_is_dirty(monkeypatch, tmp_path):
    check = load_check_module()
    clean = {"observable": True, "clean": True, "reason": "", "tracked": [], "untracked": []}
    dirty = {"observable": True, "clean": False, "reason": "", "tracked": ["x.py"], "untracked": []}
    states = iter((dirty, clean))
    monkeypatch.setattr(check, "working_tree_clean_state", lambda: next(states))
    monkeypatch.setattr(check, "retire_owned_processes", lambda **_kwargs: {"retired": True, "survivors": []})
    monkeypatch.setattr(check.latency_calibration, "host_qualification", lambda **_kwargs: {"qualified": True, "reasons": []})
    monkeypatch.setattr(check, "run_lane", lambda _lane, **_kwargs: check.LaneResult("certification", "latency certification", True, 0.0, "", (check.StepResult("s", "c", 0.0, 0),)))
    monkeypatch.setattr(check, "certification_junit_admission", lambda _path: {"admitted": True, "reason": "", "detail": "", "outcomes": {nodeid: {"outcome": "passed", "detail": "", "seconds": 0.1} for nodeid in check.CERTIFICATION_NODE_IDS}})

    payload, _lane = check.run_certification_phase(evidence_dir=tmp_path / "cert")
    assert (payload["result"], payload["reason"]) == ("not-certifiable", "exact_sha_certification_rejected"), payload
    assert payload["evidence"]["reason"] == "dirty_start_checkout"


def test_run_tests_sh_stamps_the_owner_label_only_when_a_run_token_is_present():
    """docker/run-tests.sh must label the container it launches with this run's ownership token."""

    check = load_check_module()
    text = (REPO_ROOT / "docker" / "run-tests.sh").read_text(encoding="utf-8")
    assert 'product_env_print CHECK_RUN_TOKEN' in text, text
    assert f'--label "{check.CONTAINER_OWNER_LABEL}=$(product_env_print CHECK_RUN_TOKEN)"' in text, text
    # The label array is threaded into the real docker run, not built and dropped.
    assert '"${owner_label[@]+"${owner_label[@]}"}"' in text, text


def test_run_tests_sh_keeps_go_and_writer_state_inside_each_container():
    """Docker tests must not write the linked checkout or require host Go clients."""

    text = (REPO_ROOT / "docker" / "run-tests.sh").read_text(encoding="utf-8")
    assert '-v "$REPO_ROOT:/w:ro"' in text, text
    assert "--network none" in text, text
    assert 'product_env_name GO_BINARY)"=/tmp/yolomux-go-binary' in text, text
    assert 'product_env_name WORKTREE_WRITER_SLOT)=/tmp/yolomux-writer-${BASHPID}' in text, text
    assert 'product_env_print WORKTREE_WRITER_CONTAINER_SLOT' in text, text
    assert "command -v claude" not in text, text
    assert "command -v codex" not in text, text
    assert '"/usr/share/fonts:/usr/share/fonts:ro"' not in text, text


def test_run_tests_sh_rejects_a_workdir_that_escapes_the_source_mount(tmp_path):
    """A relative parent path must not turn the container working directory into `/`."""

    fake_docker = tmp_path / "docker"
    fake_docker.write_text(
        fixture_script("#!/bin/sh\n"
        "case \"$1\" in\n"
        "  info) case \"$*\" in *MemTotal*) printf '%s\\n' 8589934592 ;; *) printf '%s\\n' '[]' ;; esac ;;\n"
        "  image) exit 0 ;;\n"
            "  run)\n"
            "    if printf '%s\\n' \"$*\" | grep -q -- 'python3 -c'; then exit 0; fi\n"
            "    echo 'docker run must not be reached' >&2; exit 99 ;;\n"
        "  *) echo \"unexpected docker command: $*\" >&2; exit 99 ;;\n"
        "esac\n"),
        encoding="utf-8",
    )
    fake_docker.chmod(0o700)
    environment = {
        **os.environ,
        "PATH": f"{tmp_path}:{os.environ.get('PATH', '')}",
        "YOMUX_TEST_IMAGE": "yomux-test:contract",
    }
    completed = subprocess.run(
        [str(REPO_ROOT / "docker" / "run-tests.sh"), "--workdir", "../", "--", "true"],
        cwd=REPO_ROOT,
        env=environment,
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 2, completed.stderr
    assert "workdir must remain inside /w" in completed.stderr, completed.stderr
    assert "docker run must not be reached" not in completed.stderr, completed.stderr


@pytest.mark.parametrize("root_suffix", ["/created-by-wrapper", "/", "////", "/./"])
def test_run_tests_sh_rejects_a_symlinked_test_root_before_creating_outside_it(tmp_path, root_suffix):
    """A symlinked parent must not receive test state before /tmp containment is proven."""

    fake_docker = tmp_path / "docker"
    fake_docker.write_text(
        fixture_script("#!/bin/sh\n"
        "case \"$1\" in\n"
        "  info) case \"$*\" in *MemTotal*) printf '%s\\n' 8589934592 ;; *) printf '%s\\n' '[]' ;; esac ;;\n"
        "  image) exit 0 ;;\n"
        "  run)\n"
        "    if printf '%s\\n' \"$*\" | grep -q -- 'python3 -c'; then exit 0; fi\n"
        "    echo 'docker run must not be reached' >&2; exit 99 ;;\n"
        "  *) echo \"unexpected docker command: $*\" >&2; exit 99 ;;\n"
        "esac\n"),
        encoding="utf-8",
    )
    fake_docker.chmod(0o700)
    outside = tmp_path / "outside-target"
    outside.mkdir()
    outside_mode = outside.stat().st_mode
    try:
        escaped_parent = tmp_path / "escaped-parent"
        escaped_parent.symlink_to(outside, target_is_directory=True)
        test_root = str(escaped_parent) + root_suffix
        environment = {
            **os.environ,
            "PATH": f"{tmp_path}:{os.environ.get('PATH', '')}",
            "YOMUX_TEST_IMAGE": "yomux-test:contract",
            "YOMUX_TEST_ROOT": test_root,
            "YOMUX_E2E_EVIDENCE_DIR": "",
            "YOMUX_BAZEL_CACHE": "off",
        }
        environment.pop("YOMUX_TEST_MEMORY_MB", None)
        environment.pop("YOMUX_BAZEL_MEMORY_MB", None)
        environment.pop("YOLOMUX_TEST_MEMORY_MB", None)
        environment.pop("YOLOMUX_BAZEL_MEMORY_MB", None)
        completed = subprocess.run(
            [str(REPO_ROOT / "docker" / "run-tests.sh"), "--", "true"],
            cwd=REPO_ROOT,
            env=environment,
            capture_output=True,
            text=True,
            check=False,
        )

        assert completed.returncode == 2, completed.stderr
        assert "must not contain a symlink" in completed.stderr, completed.stderr
        assert not list(outside.iterdir()), "validation created state through a symlinked parent"
        assert outside.stat().st_mode == outside_mode, "validation changed a symlink target's mode"
        assert not (outside / "created-by-wrapper").exists(), "validation escaped its intended root"
        assert "docker run must not be reached" not in completed.stderr, completed.stderr
    finally:
        shutil.rmtree(outside)


@pytest.mark.parametrize(("docker_status", "should_retain"), ((0, False), (7, True)))
def test_run_tests_sh_retains_auto_evidence_only_after_a_failed_container(tmp_path, docker_status, should_retain):
    """A passing disposable run must not poison its parent root with debug evidence."""

    fake_docker = tmp_path / "docker"
    fake_docker.write_text(
        fixture_script("#!/bin/sh\n"
        "case \"$1\" in\n"
        "  info) case \"$*\" in *MemTotal*) printf '%s\\n' 8589934592 ;; *) printf '%s\\n' '[]' ;; esac ;;\n"
        "  image) exit 0 ;;\n"
        "  run)\n"
        "    if printf '%s\\n' \"$*\" | grep -q -- '--user=0:0'; then\n"
        "      evidence=\"\"\n"
        "      previous=\"\"\n"
        "      for argument in \"$@\"; do\n"
        "        if [ \"$previous\" = '-v' ]; then evidence=\"${argument#*:}\"; fi\n"
        "        previous=\"$argument\"\n"
        "      done\n"
        "      chmod u+rwx \"$evidence/latency-calibration\"\n"
        "      rm -rf -- \"$evidence/latency-calibration\" \"$evidence/probe.txt\"\n"
        "      exit 0\n"
        "    fi\n"
        "    evidence=\"\"\n"
        "    for argument in \"$@\"; do\n"
        "      case \"$argument\" in YOMUX_E2E_EVIDENCE_DIR=*) evidence=\"${argument#*=}\" ;; esac\n"
        "    done\n"
        "    test -n \"$evidence\"\n"
        "    mkdir -p \"$evidence/latency-calibration\"\n"
        "    printf '%s\\n' evidence >\"$evidence/probe.txt\"\n"
        "    printf '%s\\n' evidence >\"$evidence/latency-calibration/probe.txt\"\n"
        "    chmod 0555 \"$evidence/latency-calibration\"\n"
        f"    exit {docker_status}\n"
        "    ;;\n"
        "  *) exit 99 ;;\n"
        "esac\n"),
        encoding="utf-8",
    )
    fake_docker.chmod(0o700)
    # tmp_path may be backed by a host bind mount whose numeric owner differs from the image runner.
    # Use a container-local root so this contract tests evidence cleanup rather than the wrapper's
    # deliberate ownership refusal for an explicitly foreign directory.
    with tempfile.TemporaryDirectory(prefix=short_temp_prefix("run-tests-evidence-"), dir=short_temp_base()) as temporary_root:
        test_root = Path(temporary_root)
        environment = {
            **os.environ,
            "PATH": f"{tmp_path}:{os.environ.get('PATH', '')}",
            "YOMUX_TEST_IMAGE": "yomux-test:contract",
            "YOMUX_TEST_ROOT": str(test_root),
            "YOMUX_E2E_EVIDENCE_DIR": "",
            "YOMUX_BAZEL_CACHE": "off",
        }
        environment.pop("YOMUX_TEST_MEMORY_MB", None)
        environment.pop("YOMUX_BAZEL_MEMORY_MB", None)
        environment.pop("YOLOMUX_TEST_MEMORY_MB", None)
        environment.pop("YOLOMUX_BAZEL_MEMORY_MB", None)
        completed = subprocess.run(
            [str(REPO_ROOT / "docker" / "run-tests.sh"), "--", "true"],
            cwd=REPO_ROOT,
            env=environment,
            capture_output=True,
            text=True,
            check=False,
        )

        assert completed.returncode == docker_status, completed.stderr
        if should_retain:
            evidence_dirs = list(test_root.glob("evidence.*"))
            assert len(evidence_dirs) == 1, evidence_dirs
            assert (evidence_dirs[0] / "probe.txt").read_text(encoding="utf-8") == "evidence\n"
            assert "Retaining non-empty E2E evidence directory" in completed.stderr
        else:
            assert list(test_root.iterdir()) == [], list(test_root.iterdir())
            assert "Retaining non-empty E2E evidence directory" not in completed.stderr


def test_run_tests_sh_fails_when_successful_run_evidence_cleanup_fails(tmp_path):
    """A cleanup-container failure must not turn a successful test into a false green."""

    fake_docker = tmp_path / "docker"
    fake_docker.write_text(
        fixture_script("#!/bin/sh\n"
        "case \"$1\" in\n"
        "  info) case \"$*\" in *MemTotal*) printf '%s\\n' 8589934592 ;; *) printf '%s\\n' '[]' ;; esac ;;\n"
        "  image) exit 0 ;;\n"
            "  run)\n"
            "    if printf '%s\\n' \"$*\" | grep -q -- 'python3 -c'; then exit 0; fi\n"
            "    if printf '%s\\n' \"$*\" | grep -q -- 'sh -c'; then exit 23; fi\n"
        "    evidence=\"\"\n"
        "    for argument in \"$@\"; do\n"
        "      case \"$argument\" in YOMUX_E2E_EVIDENCE_DIR=*) evidence=\"${argument#*=}\" ;; esac\n"
        "    done\n"
        "    test -n \"$evidence\"\n"
        "    mkdir -p \"$evidence/latency-calibration\"\n"
        "    printf '%s\\n' evidence >\"$evidence/latency-calibration/probe.txt\"\n"
        "    chmod 0555 \"$evidence/latency-calibration\"\n"
        "    exit 0\n"
        "    ;;\n"
        "  *) exit 99 ;;\n"
        "esac\n"),
        encoding="utf-8",
    )
    fake_docker.chmod(0o700)
    with tempfile.TemporaryDirectory(prefix=short_temp_prefix("run-tests-cleanup-"), dir=short_temp_base()) as temporary_root:
        test_root = Path(temporary_root)
        environment = {
            **os.environ,
            "PATH": f"{tmp_path}:{os.environ.get('PATH', '')}",
            "YOMUX_TEST_IMAGE": "yomux-test:contract",
            "YOMUX_TEST_ROOT": str(test_root),
            "YOMUX_E2E_EVIDENCE_DIR": "",
            "YOMUX_BAZEL_CACHE": "off",
        }
        environment.pop("YOMUX_TEST_MEMORY_MB", None)
        environment.pop("YOMUX_BAZEL_MEMORY_MB", None)
        environment.pop("YOLOMUX_TEST_MEMORY_MB", None)
        environment.pop("YOLOMUX_BAZEL_MEMORY_MB", None)
        completed = subprocess.run(
            [str(REPO_ROOT / "docker" / "run-tests.sh"), "--", "true"],
            cwd=REPO_ROOT,
            env=environment,
            capture_output=True,
            text=True,
            check=False,
        )

        assert completed.returncode == 1, completed.stderr
        assert "Could not remove E2E evidence directory" in completed.stderr, completed.stderr


def test_run_tests_sh_preserves_the_image_non_root_user_for_rootless_docker():
    """Rootless Docker must not turn the test container into a root cache writer."""

    text = (REPO_ROOT / "docker" / "run-tests.sh").read_text(encoding="utf-8")
    assert "name=rootless" in text, text
    assert "run_user" not in text, text
    assert "--user 0" not in text, text
    test_launch = text.split("docker run --rm --init", 1)[1].split("status=$?", 1)[0]
    assert "--user" not in test_launch, test_launch
    assert "--user=0:0" in text, text


def test_dockerfile_keeps_expensive_dependency_layers_above_go_source_copies():
    """The dependency image contains tools and seeds, never product source or binaries."""

    text = (REPO_ROOT / "docker" / "Dockerfile.test").read_text(encoding="utf-8")
    image = importlib.import_module("tools.docker_image")
    assert "npm install --global" not in text
    assert "COPY cmd " not in text and "COPY internal " not in text
    assert "COPY go.mod go.sum /opt/yomux-bazel-seed/" not in text
    assert "bazel build" not in text
    assert text.index("COPY docker/requirements-test.txt /opt/requirements-test.txt") < text.index("RUN pip install --no-cache-dir")
    assert "--requirement /opt/requirements-test.txt" in text
    assert '"watchfiles>=1.2.0"' not in text
    assert "COPY docker/agent-clients/package.json docker/agent-clients/package-lock.json" in text
    assert "COPY package.json package-lock.json /opt/xterm/" in text
    assert "npm ci --ignore-scripts" in text
    assert "ENV PATH=/opt/yomux-agent-clients/node_modules/.bin:${PATH}" in text
    image_inputs = {path.as_posix() for path in image.IMAGE_INPUT_FILES}
    assert not any(path.startswith(("cmd/", "internal/", "static_src/", "tests/")) for path in image_inputs)
    assert {"go.mod", "go.sum", "MODULE.bazel", "MODULE.bazel.lock"} <= image_inputs


def test_docker_test_dependency_lock_contains_only_exact_versions():
    """The network-enabled image build must consume a reviewable exact Python lock."""

    requirements = (REPO_ROOT / "docker" / "requirements-test.txt").read_text(encoding="utf-8").splitlines()
    entries = [line for line in requirements if line and not line.startswith("#")]
    assert entries, requirements
    assert all("==" in line and not any(operator in line.split("==", 1)[0] for operator in (">", "<", "~", "=")) for line in entries), entries
    assert "Pillow==12.3.0" in entries
    assert "PySocks==1.7.1" in entries
    assert "iniconfig==2.3.0" in entries
    assert "watchfiles==1.2.0" in entries


def test_docker_test_os_dependencies_and_go_toolchain_are_pinned():
    package_lines = [line for line in (REPO_ROOT / "docker/debian-packages.txt").read_text().splitlines() if line and not line.startswith("#")]
    assert all(line.count("=") >= 1 for line in package_lines)
    dockerfile = (REPO_ROOT / "docker/Dockerfile.test").read_text()
    assert "ARG BAZEL_VERSION" in dockerfile
    assert "ARG BAZEL_SHA256" in dockerfile
    assert "ARG GO_VERSION" in dockerfile
    assert "COPY --from=go-mod-cache build-inputs/bazel" in dockerfile
    assert "COPY --from=go-mod-cache build-inputs/go.tar.gz" in dockerfile
    assert "curl --fail" not in dockerfile
    assert "COPY cmd /opt/yomux-bazel-seed/cmd" not in dockerfile
    assert "bazel build" not in dockerfile


def test_bazel_go_race_declares_every_runtime_fixture_root():
    """The race action must invalidate when any dynamically-read fixture or Python owner changes."""

    root_text = (REPO_ROOT / "BUILD.bazel").read_text(encoding="utf-8")
    stats_text = (REPO_ROOT / "internal" / "stats" / "BUILD.bazel").read_text(encoding="utf-8")
    fixture_block = root_text.split('name = "browser_scenario_fixture_inputs"', 1)[1].split("\n)\n\n", 1)[0]
    tool_block = root_text.split('name = "integration_python_tools"', 1)[1].split("\n)\n\n", 1)[0]
    python_support_block = root_text.split('name = "python_test_support"', 1)[1].split("\n)\n\n", 1)[0]
    stats_pair = stats_text.split('name = "stats",', 1)[1].split("\n)", 1)[0]
    assert '"tests/fixtures/current_model_usage/**/*.jsonl"' in fixture_block
    assert '"//tools/versiongen:main.go"' in tool_block
    assert 'tools/**/*.py' not in tool_block
    assert '"tools/static_build.py"' in tool_block
    assert '":developer_python_modules"' in python_support_block
    developer_block = root_text.split('name = "developer_python_modules"', 1)[1].split("\n)\n\n", 1)[0]
    assert '":python_infra_bootstrap"' in developer_block
    assert "DEVELOPER_PYTHON_FILES" in developer_block
    assert "glob(DEVELOPER_PYTHON_GLOBS)" in developer_block
    declared_python = {path.relative_to(REPO_ROOT).as_posix() for path in developer_python_files(REPO_ROOT)}
    for source in ("yomux_lib/claude_permission_hook.py", "tools/stats_current/storage.py", "tools/workspace/session_files.py"):
        assert source in declared_python
    assert '"//:go_stats_test_support"' in stats_pair
    assert 'glob(["testdata/**"])' in stats_pair


def test_bazel_stats_integration_has_explicit_normal_and_race_owners():
    """The live tmux agent-status integration test must run under both normal and race builds."""

    stats_text = (REPO_ROOT / "internal" / "stats" / "BUILD.bazel").read_text(encoding="utf-8")
    assert 'name = "agent_status_integration",' in stats_text
    assert 'srcs = ["agent_status_integration_test.go"]' in stats_text
    assert '"//internal/testsupport:testsupport_lib"' in stats_text
    assert 'go_test_pair(' in stats_text
    root_text = (REPO_ROOT / "BUILD.bazel").read_text(encoding="utf-8")
    unit_block = root_text.split('name = "go_unit_tests"', 1)[1].split('name = "go_race_tests"', 1)[0]
    race_block = root_text.split('name = "go_race_tests"', 1)[1].split('name = "go_tests"', 1)[0]
    assert '"//internal/stats:agent_status_integration_test"' in unit_block
    assert '"//internal/stats:agent_status_integration_race_test"' in race_block


def test_bazel_runtime_trees_are_consumer_scoped_and_frontend_is_generated():
    text = (REPO_ROOT / "BUILD.bazel").read_text(encoding="utf-8")
    assert 'name = "go_cmd_test_support"' in text
    cmd_lean_tree = text.split('name = "go_cmd_lean_test_support"', 1)[1].split("\n)\n\n", 1)[0]
    assert 'srcs = [":go_cmd_lean_test_support_inputs"]' in cmd_lean_tree
    assert 'frontend = ":go_test_locale_assets"' in cmd_lean_tree
    locale_assets = text.split('name = "go_test_locale_assets"', 1)[1].split("\n)", 1)[0]
    assert "locales_only = True" in locale_assets
    assert 'glob(["static_src/locales/*.json"])' in locale_assets
    assert "frontend_source_inputs" not in locale_assets
    cmd_lean_inputs = text.split('name = "go_cmd_lean_test_support_inputs"', 1)[1].split("\n)", 1)[0]
    assert set(re.findall(r'"([^"]+)"', cmd_lean_inputs)) == {
        ":go_test_runtime_inputs", "//internal/yoagent:builtin_files",
    }
    stats_inputs = text.split('name = "go_stats_test_support_inputs"', 1)[1].split("\n)", 1)[0]
    assert '":go_stats_python_support"' in stats_inputs
    assert '":go_cmd_test_support_inputs"' not in stats_inputs
    assert 'name = "go_stats_test_support"' in text
    assert 'name = "testsupport_runfiles"' in text
    assert 'name = "stats_browser_runtime"' in text
    assert 'name = "go_browser_runtime"' in text
    assert 'name = "agent_status_runtime"' in text
    assert 'name = "frontend_assets"' in text
    assert 'name = "docker_bazel_test_data"' not in text
    assert 'glob(["static_src/**"])' in text
    browser_support = text.split('name = "browser_test_support"', 1)[1].split("\n)\n\n", 1)[0]
    for required_owner in (
        '"tests/test_browser_stats_widen.py"',
        '":integration_python_tools"',
        '":browser_scenario_fixture_inputs"',
    ):
        assert required_owner in browser_support, required_owner
    assert '"tests/**/*.py"' not in browser_support
    assert '"tools/**/*.py"' not in browser_support
    # The shell enters this physical tree; outer sh_test data cannot satisfy its imports.
    go_browser_inputs = text.split('name = "go_browser_runtime_inputs"', 1)[1].split("\n)\n\n", 1)[0]
    integration_tools = text.split('name = "integration_python_tools"', 1)[1].split("\n)\n\n", 1)[0]
    pending = list(re.findall(r'"(tools/[^"*]+\.py)"', integration_tools))
    visited = set()
    required_helpers = {"tests/browser_helpers/__init__.py"}
    while pending:
        relative = pending.pop()
        if relative in visited:
            continue
        visited.add(relative)
        for node in ast.walk(ast.parse((REPO_ROOT / relative).read_text(encoding="utf-8"))):
            modules = [alias.name for alias in node.names] if isinstance(node, ast.Import) else []
            if isinstance(node, ast.ImportFrom) and node.module:
                modules.append(node.module)
            for module in modules:
                if module.startswith("tests.browser_helpers."):
                    imported = module.replace(".", "/") + ".py"
                    required_helpers.add(imported)
                    pending.append(imported)
    for relative in sorted(required_helpers):
        assert f'"{relative}"' in go_browser_inputs, relative
    agent_status_runner = (REPO_ROOT / "tools" / "bazel_agent_status_docker_e2e.sh").read_text()
    assert "tests/test_agent_status_docker.py" in agent_status_runner
    assert "tests/test_fake_llm_server.py" not in agent_status_runner
    agent_status_target = text.split('name = "agent_status_docker_e2e"', 1)[1].split("\n)\n\n", 1)[0]
    assert '":agent_status_runtime"' in agent_status_target
    assert '":browser_runtime"' not in agent_status_target
    for relative in ("cmd/yomux-go/BUILD.bazel", "internal/stats/BUILD.bazel"):
        assert '"//:go_cmd_test_support"' in (REPO_ROOT / relative).read_text() or '"//:go_stats_test_support"' in (REPO_ROOT / relative).read_text()


def test_go_module_closure_declares_go_sources_and_tool_imports_separately():
    text = (REPO_ROOT / "BUILD.bazel").read_text(encoding="utf-8")
    inputs = text.split('name = "go_module_closure_inputs"', 1)[1].split("\n)\n\n", 1)[0]
    runtime = text.split('name = "go_module_closure_runtime"', 1)[1].split("\n)\n\n", 1)[0]
    tool_sources = literal_filegroup_sources(REPO_ROOT, "go_module_closure_tool_support")
    target = text.split('name = "go_module_closure_test"', 1)[1].split("\n)\n\n", 1)[0]
    assert '"go.mod"' in inputs and '"go.sum"' in inputs
    declared_go_directories = set(re.findall(r'"//([^:\"]+):qualified_sources"', inputs))
    actual_go_directories = {
        path.parent.relative_to(REPO_ROOT).as_posix()
        for parent in ("cmd", "internal", "tools")
        for path in (REPO_ROOT / parent).rglob("*.go")
        if path.name != "product_version_generated.go"
    }
    assert declared_go_directories == actual_go_directories
    assert "static_src" not in inputs and "qualified_gate_sources" not in inputs
    assert 'srcs = [":go_module_closure_inputs"]' in runtime
    for source in (
        '"tools/bazel_generate.py"',
        '"tools/bazel_native.py"',
        '"tools/docker_image.py"',
        '"tools/native_darwin_launcher.py"',
        '"tools/product_environment.py"',
        '"tools/product_namespace.json"',
        '"tests/browser_helpers/webdriver_lease.py"',
        '"yomux_lib/__init__.py"',
        '"tools/infra/worktree_writer.py"',
        '"tools/local_services/runtime.py"',
    ):
        assert source.strip('"') in tool_sources, source
    assert 'data = [":go_module_closure_tool_support"]' in target
    assert 'tree = ":go_module_closure_runtime"' in target
    assert 'runtime_groups = ["go"]' in target
    assert 'qualified_gate_runtime' not in target
    script = (REPO_ROOT / "tools/bazel_go_module_closure.py").read_text(encoding="utf-8")
    assert "candidate = Path(os.environ[\"TEST_SRCDIR\"])" not in script


def test_go_gate_excludes_deprecated_backend_comparison():
    integration = (REPO_ROOT / "cmd/yomux-go/BUILD.bazel").read_text()
    assert 'name = "external_parity_test"' not in integration
    assert 'name = "external_parity_race_test"' not in integration
    browser = (REPO_ROOT / "tools/bazel_go_stats_browser_docker_e2e.sh").read_text()
    assert 'go" test -count=1' not in browser
    assert "BAZEL_GO_BROWSER_TESTS" in browser
    assert "tests/test_browser_stats_coverage.py" not in browser
    native_suite = (REPO_ROOT / "BUILD.bazel").read_text().split('name = "go_native_tests"', 1)[1].split("\n)\n\n", 1)[0]
    assert "external_parity" not in native_suite
    assert "external_parity" not in integration
    assert 'tests = [":go_tests"]' in native_suite
    complete_suite = (REPO_ROOT / "BUILD.bazel").read_text().split('name = "go_tests"', 1)[1].split("\n)\n\n", 1)[0]
    assert ":yomux_go_stats_browser_docker_e2e" in complete_suite
    stats_browser_target = (REPO_ROOT / "BUILD.bazel").read_text().split('name = "yomux_go_stats_browser_docker_e2e"', 1)[1].split("\n)\n\n", 1)[0]
    assert '"requires_chrome"' in stats_browser_target
    assert test_plan.BAZEL_GO_BROWSER_TESTS == (
        "tests/test_browser_stats_widen.py::test_go_stats_capabilities_validate_and_load_fifteen_minute_history",
        "tests/test_browser_stats_widen.py::test_go_collectors_drive_browser_stats_without_seeded_facts",
    )


def test_go_stats_browser_cleanup_retires_page_before_listener():
    """The custom Go listener must outlive the page that owns its transports."""

    text = (REPO_ROOT / "tests" / "test_browser_stats_widen.py").read_text(encoding="utf-8")
    cleanup = text.split("    finally:\n", 1)[1].split("\n\ndef _go_server_is_ready", 1)[0]
    assert cleanup.index('browser.get("about:blank")') < cleanup.index("process.terminate()"), cleanup
    assert "process.kill()" in cleanup, cleanup


def test_docker_image_fingerprint_changes_when_any_image_input_changes(tmp_path):
    docker_image = importlib.import_module("tools.docker_image")
    shadow_root = tmp_path / "image-source"
    original_bytes = {}
    for relative in docker_image.image_input_paths(REPO_ROOT):
        source = REPO_ROOT / relative
        target = shadow_root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        original_bytes[relative] = source.read_bytes()
        target.write_bytes(original_bytes[relative])

    baseline = docker_image.image_fingerprint(shadow_root)
    for relative, original in original_bytes.items():
        target = shadow_root / relative
        target.write_bytes(original + b"\n# image fingerprint mutation\n")
        assert docker_image.image_fingerprint(shadow_root) != baseline, relative
        target.write_bytes(original)


def test_docker_image_fingerprint_includes_runner_identity(monkeypatch, tmp_path):
    docker_image = importlib.import_module("tools.docker_image")
    shadow_root = tmp_path / "image-source"
    for relative in docker_image.image_input_paths(REPO_ROOT):
        source = REPO_ROOT / relative
        target = shadow_root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(source.read_bytes())

    monkeypatch.setenv("YOLOMUX_IMAGE_RUNNER_UID", "1000")
    monkeypatch.setenv("YOLOMUX_IMAGE_RUNNER_GID", "1000")
    baseline = docker_image.image_fingerprint(shadow_root)
    monkeypatch.setenv("YOLOMUX_IMAGE_RUNNER_UID", "1001")
    assert docker_image.image_fingerprint(shadow_root) != baseline
    monkeypatch.setenv("YOLOMUX_IMAGE_RUNNER_UID", "1000")
    monkeypatch.setenv("YOLOMUX_IMAGE_RUNNER_GID", "1001")
    assert docker_image.image_fingerprint(shadow_root) != baseline


def test_docker_image_default_identity_matches_rootless_launcher(monkeypatch):
    docker_image = importlib.import_module("tools.docker_image")
    monkeypatch.delenv("YOLOMUX_IMAGE_RUNNER_UID", raising=False)
    monkeypatch.delenv("YOLOMUX_IMAGE_RUNNER_GID", raising=False)
    monkeypatch.setattr(docker_image.shutil, "which", lambda name: "/usr/bin/docker" if name == "docker" else None)

    def rootless_probe(arguments, **_kwargs):
        assert arguments == ["docker", "info", "--format", "{{json .SecurityOptions}}"]
        return subprocess.CompletedProcess(arguments, 0, '["name=rootless"]', "")

    monkeypatch.setattr(docker_image.subprocess, "run", rootless_probe)
    assert docker_image.image_runner_identity() == ("1000", "1000")


def test_container_detection_requires_a_container_root_mount(monkeypatch, tmp_path):
    docker_image = importlib.import_module("tools.docker_image")
    marker = tmp_path / "dockerenv"
    mountinfo = tmp_path / "mountinfo"
    image_marker = tmp_path / "test-image-marker"
    marker.touch()
    image_marker.write_text(f"{docker_image.TEST_IMAGE_MARKER}\n", encoding="ascii")
    monkeypatch.setattr(docker_image, "CONTAINER_MARKER_PATH", marker)
    monkeypatch.setattr(docker_image, "CONTAINER_MOUNTINFO_PATH", mountinfo)
    monkeypatch.setattr(docker_image, "TEST_IMAGE_MARKER_PATH", image_marker)
    monkeypatch.setenv(docker_image.TEST_CONTAINER_ENV, "1")

    mountinfo.write_text("1 2 0:1 / / rw,relatime - ext4 /dev/root rw\n", encoding="utf-8")
    assert docker_image.running_inside_container() is False
    mountinfo.write_text("1 2 0:1 / / rw,relatime - overlay overlay rw\n", encoding="utf-8")
    assert docker_image.running_inside_container() is True


def test_container_detection_does_not_trust_a_generic_dockerenv_marker(monkeypatch, tmp_path):
    docker_image = importlib.import_module("tools.docker_image")
    marker = tmp_path / "dockerenv"
    mountinfo = tmp_path / "mountinfo"
    image_marker = tmp_path / "test-image-marker"
    marker.touch()
    image_marker.write_text("not-yomux-test-image\n", encoding="ascii")
    mountinfo.write_text("1 2 0:1 / / rw,relatime - overlay overlay rw\n", encoding="utf-8")
    monkeypatch.setattr(docker_image, "CONTAINER_MARKER_PATH", marker)
    monkeypatch.setattr(docker_image, "CONTAINER_MOUNTINFO_PATH", mountinfo)
    monkeypatch.setattr(docker_image, "TEST_IMAGE_MARKER_PATH", image_marker)
    monkeypatch.setenv(docker_image.TEST_CONTAINER_ENV, "1")
    assert docker_image.running_inside_container() is False


def test_linux_cpu_budget_is_the_same_number_in_code_help_text_and_docs(monkeypatch, capsys):
    """Development consumes the same full CPU budget advertised in help and docs."""

    check = load_check_module()
    monkeypatch.delenv("YOLOMUX_PYTEST_WORKERS", raising=False)
    monkeypatch.delenv("YOLOMUX_CHECK_CPU_PERCENT", raising=False)
    monkeypatch.setattr(check.platform, "system", lambda: "Linux")
    monkeypatch.setattr(check.os, "cpu_count", lambda: 32)
    monkeypatch.setattr(check.os, "sched_getaffinity", lambda _pid: set(range(24)), raising=False)

    percent = check.check_cpu_percent()
    counts = check.pytest_worker_counts()
    assert percent == 100
    assert counts == ("6", "4", "2")
    assert sum(int(count) for count in counts) == 12
    assert check.bazel_job_count() == "12"

    with pytest.raises(SystemExit):
        check.main(["--help"])
    help_text = " ".join(capsys.readouterr().out.split())
    assert f"default: {percent}" in help_text, help_text

    documentation = " ".join((REPO_ROOT / "docs" / "DEVELOPMENT.md").read_text(encoding="utf-8").split())
    assert f"Linux budgets pytest workers and Bazel jobs against {percent}% of schedulable capacity" in documentation
    assert "Pytest containers receive hard CPU quotas from the worker allocation" in documentation
    assert f"32 logical but 24 schedulable Linux CPUs produce {counts[0]}/{counts[1]}/{counts[2]} pytest workers and 12 Bazel jobs in phase one, then 10 main-browser workers with one worker each for URLs and goldens" in documentation


def _instr_lane(check, probe, extra=()):
    """A pytest lane carrying the duration instrumentation the gate applies.

    `--durations=0` publishes the exact node IDs the report resolves against, so
    a lane without it cannot yield exact identity by design.
    """
    lane = check.Lane("pytest", "pytest probe", (check.Step(
        "pytest", ["python3", "-m", "pytest", str(probe), "-q", "-p", "no:randomly", *extra]),))
    return check.instrument_lane_for_performance(lane)


def _probe(tmp_path, name, body):
    path = tmp_path / name
    path.write_text(body, encoding="utf-8")
    return path


def _run_output(node_ids, failed, reasons=True):
    """One synthetic transcript: duration table (exact IDs) plus summary rows."""
    return ("".join(f"0.01s call {n}\n" for n in node_ids)
            + "=========================== short test summary info ====================\n"
            + "".join(f"FAILED {n}{' - boom' if reasons else ''}\n" for n in failed))


def _tails(node_ids, stem):
    return {n.split(stem + "::")[-1] for n in node_ids}


def _usage():
    return {"user_seconds": 0.0, "system_seconds": 0.0, "max_rss": 0, "max_rss_unit": "KiB"}


def test_failed_pytest_lane_persists_exact_ordered_node_ids_with_parameters(tmp_path):
    """Params survive verbatim, including one containing pytest's own ` - ` separator."""
    check = load_check_module()
    probe = _probe(tmp_path, "test_np.py",
                   "import pytest\n"
                   "@pytest.mark.parametrize('v', [1, 2, 'a-b c', 'has - dash'])\n"
                   "def test_param(v):\n    assert v == 1\n"
                   "def test_plain():\n    assert False\n"
                   "def test_passes():\n    assert True\n")
    result = check.run_lane(_instr_lane(check, probe))
    failed = result.failed_nodes
    assert result.ok is False and failed is not None and failed.unavailable == ""
    # Sorted, so the field is stable under xdist's nondeterministic completion order.
    assert list(failed.node_ids) == sorted(failed.node_ids)
    assert _tails(failed.node_ids, "test_np.py") == {
        "test_param[2]", "test_param[a-b c]", "test_param[has - dash]", "test_plain"}
    assert not any(n.endswith("::test_passes") for n in failed.node_ids)
    assert (failed.total, failed.unresolved_rows) == (4, 0)


def test_failed_node_ids_survive_ansi_colored_lane_output(tmp_path):
    """Escapes wrap the test name INSIDE the node ID, not merely the row prefix."""
    check = load_check_module()
    probe = _probe(tmp_path, "test_ansi.py",
                   "import pytest\n@pytest.mark.parametrize('v', [1, 'has - dash'])\n"
                   "def test_param(v):\n    assert v == 0\n"
                   "def test_plain():\n    assert False\n")
    result = check.run_lane(_instr_lane(check, probe, ("--color=yes",)))
    failed = result.failed_nodes
    # The retained transcript keeps its ANSI on purpose; only the parsers normalize.
    assert "\x1b[" in result.output and result.ok is False
    assert failed is not None and failed.unavailable == ""
    assert _tails(failed.node_ids, "test_ansi.py") == {"test_param[1]", "test_param[has - dash]", "test_plain"}
    # No escape may survive into a node ID, or every later query silently misses.
    assert all("\x1b" not in n for n in failed.node_ids) and failed.unresolved_rows == 0


def test_bracket_characters_in_parameters_survive_byte_for_byte(tmp_path):
    """No text heuristic can split these; identity comes from the duration table."""
    check = load_check_module()
    probe = _probe(tmp_path, "test_br.py",
                   "import pytest\n"
                   "@pytest.mark.parametrize('v', ['a', 'b'], ids=['has ] - dash', 'has [ - dash'])\n"
                   "def test_bracket(v):\n    assert False\n")
    failed = check.run_lane(_instr_lane(check, probe)).failed_nodes
    assert failed is not None and failed.unavailable == ""
    assert _tails(failed.node_ids, "test_br.py") == {"test_bracket[has ] - dash]", "test_bracket[has [ - dash]"}
    assert failed.unresolved_rows == 0


def test_failed_node_ids_resolve_only_against_ids_the_run_published():
    """Dedup across FAILED/ERROR, keep distinct params, never split on a param's ` - `."""
    check = load_check_module()
    ids = ["t.py::test_one", "t.py::test_two[a]", "t.py::test_two[b]", "t.py::test_three[has - dash]", "t.py::test_four"]
    output = _run_output(ids, ids) + "ERROR t.py::test_one - teardown too\n"
    assert check.resolve_failed_node_ids(output) == (tuple(sorted(ids)), 0)


def test_an_unresolvable_summary_row_is_counted_never_guessed():
    """A row naming a node the run never published is counted, not invented."""
    check = load_check_module()
    output = _run_output(["t.py::test_known"], ["t.py::test_known"]) + "FAILED t.py::test_ghost[who - knows] - boom\n"
    assert check.resolve_failed_node_ids(output) == (("t.py::test_known",), 1)


def test_a_published_id_quoted_inside_a_failure_reason_is_not_the_identity():
    """Searching from the right matched the copy in the reason and kept the whole row."""
    check = load_check_module()
    output = ("0.01s call test_probe.py::test_bad\n"
              "FAILED ../../../../tmp/probe/test_probe.py::test_bad"
              " - AssertionError: expected test_probe.py::test_bad\n")
    assert check.resolve_failed_node_ids(output) == (("../../../../tmp/probe/test_probe.py::test_bad",), 0)


def test_relative_path_spelling_difference_between_producers_still_resolves():
    """Durations print the short spelling; the summary prints the rootdir-relative one."""
    check = load_check_module()
    output = "0.01s call test_probe.py::test_bad\nFAILED ../../../../tmp/probe/test_probe.py::test_bad - boom\n"
    assert check.resolve_failed_node_ids(output) == (("../../../../tmp/probe/test_probe.py::test_bad",), 0)


def test_failed_node_extraction_ignores_banner_and_indented_rows():
    """Section banners and indented traceback echoes are not summary rows at all."""
    check = load_check_module()
    output = _run_output(["tests/test_real.py::test_real"], []) + (
        "==================================== ERRORS ==========================\n"
        "______________________ ERROR at setup of test_setup_error ____________\n"
        "    FAILED indented/not/a/row.py::test_indented - boom\n"
        "FAILED tests/test_real.py::test_real - boom\n")
    assert check.resolve_failed_node_ids(output) == (("tests/test_real.py::test_real",), 0)


def test_summary_rows_without_an_exact_producer_report_unavailable():
    """Uninstrumented lane, collection error, or interrupt: say so, never guess."""
    check = load_check_module()
    lane = check.Lane("pytest", "pytest", (check.Step("pytest", ["python3", "-m", "pytest"]),))
    for output in ("FAILED tests/t.py::test_one - boom\n", "ERROR tests/test_broken_import.py\n"):
        failed = check.lane_failed_nodes(lane, False, output)
        assert failed is not None
        assert (failed.unavailable, failed.unresolved_rows, failed.node_ids) == ("no_exact_node_id_source", 1, ())


def test_failed_pytest_lane_without_a_summary_reports_an_explicit_unavailable_reason():
    """Distinct from "rows we refused to guess at": there were no rows at all."""
    check = load_check_module()
    lane = check.Lane("pytest", "pytest probe", (check.Step(
        "pytest", ["python3", "-m", "pytest", "--this-flag-does-not-exist"]),))
    result = check.run_lane(lane)
    assert result.ok is False and result.failed_nodes is not None
    assert result.failed_nodes.unavailable == "no_pytest_summary_in_output"
    assert check.failed_nodes_report_field(result) == {
        "failed_nodes": {"unavailable": "no_pytest_summary_in_output", "unresolved_rows": 0}}


def test_failed_non_pytest_lane_uses_a_distinct_not_applicable_state():
    """"Could never name node IDs" must not read like "should have and did not"."""
    check = load_check_module()
    lane = check.Lane("whitespace", "whitespace", (check.Step("p", [sys.executable, "-c", "raise SystemExit(3)"]),))
    result = check.run_lane(lane)
    assert result.ok is False and result.failed_nodes is not None
    assert result.failed_nodes.unavailable == "lane_is_not_pytest"


def test_passing_lane_carries_no_failed_node_field(tmp_path):
    check = load_check_module()
    probe = _probe(tmp_path, "test_green.py", "def test_ok():\n    assert True\n")
    result = check.run_lane(_instr_lane(check, probe))
    assert result.ok is True and result.failed_nodes is None
    assert check.failed_nodes_report_field(result) == {}
    assert "failed_nodes" not in check.lane_output_report_fields(result)


def test_failed_node_bounds_are_enforced_and_their_counters_are_independent():
    """An over-long ID is dropped and counted, never truncated into a wrong ID."""
    check = load_check_module()
    lane = check.Lane("pytest", "pytest", (check.Step("pytest", ["python3", "-m", "pytest"]),))
    oversize = "tests/t.py::test_big[" + "x" * check.MAX_FAILED_NODE_ID_BYTES + "]"
    many = [f"tests/t.py::test_{i}" for i in range(check.MAX_FAILED_NODE_IDS + 25)] + [oversize]
    over = check.lane_failed_nodes(lane, False, _run_output(many, many))
    assert over is not None and over.unavailable == ""
    assert len(over.node_ids) == check.MAX_FAILED_NODE_IDS and over.truncated is True
    assert over.oversize_dropped == 1 and oversize not in over.node_ids
    assert over.total == check.MAX_FAILED_NODE_IDS + 26
    assert all(len(n.encode("utf-8")) <= check.MAX_FAILED_NODE_ID_BYTES for n in over.node_ids)
    # Under the cardinality cap, dropped is set while truncated stays false.
    few = ["tests/t.py::test_small", oversize]
    under = check.lane_failed_nodes(lane, False, _run_output(few, few))
    assert under is not None and under.node_ids == ("tests/t.py::test_small",)
    assert (under.total, under.oversize_dropped, under.truncated) == (2, 1, False)


def test_failed_nodes_reach_both_final_and_interrupted_report_payloads():
    """One serializer feeds both paths, so neither can silently lose the field."""
    check = load_check_module()
    lane = check.Lane("pytest", "pytest", (check.Step("pytest", ["python3", "-m", "pytest"]),))
    result = check.LaneResult("pytest", "pytest", False, 1.0, "", (), None, None,
                              check.FailedNodes(node_ids=("tests/t.py::test_one",), total=1))
    expected = {"node_ids": ["tests/t.py::test_one"], "total": 1, "truncated": False,
                "oversize_dropped": 0, "unresolved_rows": 0}
    payloads = [check.performance_report_payload(selected=[lane], results=[result], serial=True,
                                                 elapsed=1.0, child_usage=_usage(), interrupted=flag)
                for flag in (False, True)]
    assert [p["lanes"][0]["failed_nodes"] for p in payloads] == [expected, expected]
    assert payloads[1]["interrupted"] is True


def test_failed_nodes_do_not_disturb_retained_artifact_fields_or_verdicts(tmp_path):
    """The pre-existing artifact contract is unchanged; the new field rides alongside."""
    check = load_check_module()
    root = check.lane_output_root(tmp_path / "runtime.json")
    probe = _probe(tmp_path, "test_ret.py", "def test_bad():\n    assert False\n")
    result = check.run_lane(_instr_lane(check, probe), output_root=root)
    fields = check.lane_output_report_fields(result)
    art = result.output_artifact
    assert result.ok is False and art is not None
    assert fields["output_artifact"] == {"path": art.path, "sha256": art.sha256, "bytes": art.bytes}
    assert "output_retention_failure" not in fields
    ids = fields["failed_nodes"]["node_ids"]
    assert len(ids) == 1 and ids[0].endswith("test_ret.py::test_bad")


def test_both_extractors_normalize_through_the_repo_wide_ansi_owner():
    """The gate must not grow a second ANSI stripper beside `strip_ansi_sgr`."""
    check = load_check_module()
    # The bound function IS the repo-wide owner, proven by where it is defined.
    assert check.strip_ansi_sgr.__module__ == "tools.tmux.agent_tui"
    assert not hasattr(check, "strip_ansi"), "a second ANSI helper reappeared in the check runner"
    colored = "\x1b[31mFAILED\x1b[0m tests/t.py::\x1b[1mtest_one\x1b[0m - boom\n"
    assert check.strip_ansi_sgr(colored) == "FAILED tests/t.py::test_one - boom\n"
    assert check.pytest_duration_phases("\x1b[32m0.52s\x1b[0m call tests/t.py::test_one\n") == (
        {"seconds": 0.52, "phase": "call", "nodeid": "tests/t.py::test_one"},)
    assert check.pytest_failed_node_ids("\x1b[32m0.01s\x1b[0m call tests/t.py::test_one\n" + colored) == (
        "tests/t.py::test_one",)


def test_pytest_step_predicate_is_one_shared_owner():
    """Instrumentation routes through the predicate rather than re-spelling it."""
    check = load_check_module()
    pytest_step = check.Step("pytest", ["python3", "-m", "pytest", "tests", "-q"])
    other = check.Step("node", ["node", "--check", "static/yomux.js"])
    assert check.is_pytest_step(pytest_step) is True and check.is_pytest_step(other) is False
    instrumented = check.instrument_lane_for_performance(check.Lane("d", "d", (pytest_step, other)))
    assert instrumented.steps[0].args[-2:] == ["--durations=0", "--durations-min=0"]
    assert instrumented.steps[1] == other


def test_schema_is_five_and_no_retired_owner_was_revived():
    """Owner identity is asserted through the module, never through its source text."""
    check = load_check_module()
    assert check.performance_report_payload(
        selected=[], results=[], serial=True, elapsed=0.0, child_usage=_usage())["schema"] == 5
    # The removed text heuristic and the parallel ANSI helper must stay removed.
    for retired in ("strip_ansi", "_failed_node_id"):
        assert not hasattr(check, retired), f"{retired} was revived in the check runner"
    assert callable(check.is_pytest_step) and callable(check.strip_ansi_sgr)


def test_no_duplicate_module_level_helper_shadows_another():
    """A late duplicate definition silently rebinds the earlier one.

    A second `_junit_document` here made `passed` an XML child and changed three
    certification-admission tests without touching them.
    """
    for path in (Path(__file__), CHECK_PATH):
        names = [n.name for n in ast.parse(path.read_text(encoding="utf-8")).body
                 if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
        assert sorted({n for n in names if names.count(n) > 1}) == [], f"{path.name} rebinds a module-level name"


def test_certification_failed_nodes_come_from_its_junit_not_summary_text(tmp_path):
    """Certification is never instrumented, so JUnit attributes carry its identity."""
    check = load_check_module()
    junit = tmp_path / check.CERTIFICATION_JUNIT_NAME
    junit.write_text(_junit_document([("tests/t.py", "test_slow[has ] - dash]", "failure"),
                                      ("tests/t.py", "test_broken", "error"),
                                      ("tests/t.py", "test_fine", "passed")]), encoding="utf-8")
    failed = check.certification_failed_nodes(junit, lane_ok=False)
    assert failed is not None and failed.unavailable == ""
    assert failed.node_ids == ("tests/t.py::test_broken", "tests/t.py::test_slow[has ] - dash]")
    assert (failed.total, failed.unresolved_rows) == (2, 0)
    assert check.certification_failed_nodes(junit, lane_ok=True) is None


def test_certification_junit_problems_report_typed_reasons(tmp_path):
    """xunit2 drops `file`, which is why the step pins xunit1; refuse, never half-read."""
    check = load_check_module()
    cases = {}
    cases["junit_absent"] = tmp_path / "absent.xml"
    for name, text in (("junit_malformed", "<testsuites><testsuite>"),
                       ("junit_missing_identity",
                        '<testsuites><testsuite><testcase name="t"><failure/></testcase></testsuite></testsuites>'),
                       ("junit_named_no_failure", _junit_document([("tests/t.py", "test_ok", "passed")]))):
        path = tmp_path / f"{name}.xml"
        path.write_text(text, encoding="utf-8")
        cases[name] = path
    for reason, path in cases.items():
        assert check.certification_failed_nodes(path, lane_ok=False).unavailable == reason


@pytest.mark.parametrize("reason", ["junit_malformed", "junit_timing_invalid"])
def test_certification_phase_retains_typed_junit_rejections_without_reparsing(monkeypatch, tmp_path, reason):
    check = load_check_module()
    evidence = tmp_path / "cert"
    evidence.mkdir()
    file, name = check.CERTIFICATION_NODE_IDS[0].split("::", 1)
    xml = "<testsuites>" if reason == "junit_malformed" else _junit_document([(file, name, "passed")]).replace('time="1.0"', 'time="invalid"')
    (evidence / check.CERTIFICATION_JUNIT_NAME).write_text(xml)
    monkeypatch.setattr(check, "retire_owned_processes", lambda **_kwargs: {"retired": True})
    monkeypatch.setattr(check.latency_calibration, "certification_host_qualification", lambda **_kwargs: {"qualified": True})
    monkeypatch.setattr(check, "run_lane", lambda _lane, **_kwargs: check.LaneResult("certification", "certification", True, 0, ""))

    payload, _lane = check.run_certification_phase(evidence_dir=evidence)
    assert payload["result"] == "not-certifiable"
    assert payload["reason"] == "certification_junit_rejected"
    assert payload["evidence"]["junit_reason"] == reason
    assert payload["outcomes"] == {}


def test_run_certification_phase_payload_carries_exact_failed_nodes_from_its_junit(monkeypatch, tmp_path):
    """The real certification path with bounded stubs, not a serializer spread."""
    check = load_check_module()
    evidence = tmp_path / "cert"
    evidence.mkdir(parents=True, exist_ok=True)
    failing = check.CERTIFICATION_NODE_IDS[0]
    rows = [(n.split("::")[0], n.split("::", 1)[1], "failure" if n == failing else "passed")
            for n in dict.fromkeys(check.CERTIFICATION_NODE_IDS)]
    (evidence / check.CERTIFICATION_JUNIT_NAME).write_text(_junit_document(rows), encoding="utf-8")
    clean = {"observable": True, "clean": True, "reason": "", "tracked": [], "untracked": []}
    monkeypatch.setattr(check, "working_tree_clean_state", lambda: clean)
    monkeypatch.setattr(check, "retire_owned_processes", lambda **_k: {"retired": True, "survivors": []})
    monkeypatch.setattr(check.latency_calibration, "certification_host_qualification",
                        lambda **_k: {"qualified": True, "reasons": []})
    monkeypatch.setattr(check, "run_lane", lambda _l, **_k: check.LaneResult(
        "certification", "latency certification", False, 1.0, f"FAILED {failing} - boom\n",
        (check.StepResult("s", "c", 1.0, 1),)))
    payload, lane_result = check.run_certification_phase(evidence_dir=evidence)
    # Identity came from JUnit attributes, never from the lane's summary text.
    assert lane_result is not None and lane_result.failed_nodes is not None
    assert payload["failed_nodes"] == {"node_ids": [failing], "total": 1, "truncated": False,
                                       "oversize_dropped": 0, "unresolved_rows": 0}


def test_main_interrupted_inside_lanes_writes_a_report_with_no_lanes_and_exits_130(monkeypatch, tmp_path, capsys):
    """`main()` binds `results` only when `run_functional_lanes` RETURNS.

    An interrupt inside it leaves the initial empty list, so the written report is
    honest but lane-less: partial lane results are NOT persisted. This regression
    keeps that limitation visible rather than implied.
    """
    check = load_check_module()
    report = tmp_path / "interrupted.json"

    def _interrupt(*_a, **_k):
        raise KeyboardInterrupt

    monkeypatch.setattr(check, "active_yomux_server_records", lambda: [])
    monkeypatch.setattr(check, "run_functional_lanes", _interrupt)
    exit_code = check.main(["--no-tool-guard", "--lane", "whitespace", "--performance-report", str(report)])
    assert exit_code == 130 and "CHECK INTERRUPTED" in capsys.readouterr().err
    payload = json.loads(report.read_text(encoding="utf-8"))
    assert payload["interrupted"] is True and payload["selected_lanes"] == ["whitespace"]
    # No lane returned, so no failed node IDs can exist for work already done.
    assert payload["lanes"] == []


def test_bazel_source_root_keeps_runfiles_path_before_resolving_symlinks(tmp_path):
    """A runfile symlink must not redirect E2E code to undeclared checkout files."""

    runfiles_root = tmp_path / "runfiles"
    logical_root = runfiles_root / "__main__"
    (logical_root / "docker").mkdir(parents=True)
    (logical_root / "tools").mkdir()
    (logical_root / "docker" / "Dockerfile.test").write_text("", encoding="utf-8")
    script = logical_root / "tools" / "runner.sh"
    script.symlink_to(REPO_ROOT / "tools" / "bazel_go_stats_browser_docker_e2e.sh")
    environment = {
        key: value
        for key, value in os.environ.items()
        if key not in {"BUILD_WORKSPACE_DIRECTORY", "YOLOMUX_TEST_SOURCE_ROOT", "TEST_SRCDIR", "RUNFILES_DIR"}
    }
    environment["RUNFILES_DIR"] = str(runfiles_root)
    completed = subprocess.run(
        [fixture_executable("bash"), "-c", ". tools/bazel_test_common.sh; bazel_test_source_root \"$1\"", "bash", str(script)],
        cwd=REPO_ROOT,
        env=environment,
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
    assert Path(completed.stdout.strip()) == logical_root


def test_bazel_source_root_materializes_symlinked_docker_context(tmp_path):
    """A symlinked Dockerfile is copied into an action-owned context, never resolved to checkout."""

    runfiles_root = tmp_path / "runfiles"
    logical_root = runfiles_root / "__main__"
    (logical_root / "docker").mkdir(parents=True)
    (logical_root / "tools").mkdir()
    (logical_root / "docker" / "Dockerfile.test").symlink_to(REPO_ROOT / "docker" / "Dockerfile.test")
    (logical_root / "docker" / "run-tests.sh").symlink_to(REPO_ROOT / "docker" / "run-tests.sh")
    script = logical_root / "tools" / "runner.sh"
    script.write_text(fixture_script("#!/usr/bin/env bash\n"), encoding="utf-8")
    environment = {
        key: value
        for key, value in os.environ.items()
        if key not in {"BUILD_WORKSPACE_DIRECTORY", "YOLOMUX_TEST_SOURCE_ROOT", "TEST_SRCDIR", "RUNFILES_DIR"}
    }
    environment["RUNFILES_DIR"] = str(runfiles_root)
    environment["TEST_TMPDIR"] = str(tmp_path / "test-tmp")
    Path(environment["TEST_TMPDIR"]).mkdir()
    completed = subprocess.run(
        [fixture_executable("bash"), "-c", ". tools/bazel_test_common.sh; bazel_test_source_root \"$1\"", "bash", str(script)],
        cwd=REPO_ROOT,
        env=environment,
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
    materialized = Path(completed.stdout.strip())
    assert materialized != logical_root
    assert materialized != REPO_ROOT
    assert materialized.parent == Path(environment["TEST_TMPDIR"])
    assert materialized.stat().st_mode & 0o755 == 0o755
    assert (materialized / "docker" / "Dockerfile.test").is_file()
    assert not (materialized / "docker" / "Dockerfile.test").is_symlink()
    run_tests = materialized / "docker" / "run-tests.sh"
    assert run_tests.is_file()
    assert os.access(run_tests, os.X_OK)


@pytest.mark.parametrize("canonical_empty", [False, True])
def test_check_tool_lock_canonical_precedence_and_empty_value(monkeypatch, tmp_path, canonical_empty):
    private_lock = tmp_path / "canonical" / "expensive-tools.lock"
    monkeypatch.setenv("YOMUX_TOOL_LOCK_PATH", "" if canonical_empty else str(private_lock))
    monkeypatch.setenv("YOLOMUX_TOOL_LOCK_PATH", str(tmp_path / "legacy" / "expensive-tools.lock"))
    expected = Path.home() / ".cache" / "yolomux" / "expensive-tools.lock" if canonical_empty else private_lock
    assert load_check_module().default_tool_lock_path() == expected


@pytest.mark.parametrize("name", ["YOMUX_TOOL_LOCK_PATH", "YOLOMUX_TOOL_LOCK_PATH"])
def test_check_tool_lock_preserves_explicit_private_path(monkeypatch, tmp_path, name):
    monkeypatch.delenv("YOMUX_TOOL_LOCK_PATH", raising=False)
    monkeypatch.delenv("YOLOMUX_TOOL_LOCK_PATH", raising=False)
    private_lock = tmp_path / "private" / "expensive-tools.lock"
    monkeypatch.setenv(name, str(private_lock))
    assert load_check_module().default_tool_lock_path() == private_lock


def test_default_check_lock_contends_with_legacy_host_guard(tmp_path):
    home = tmp_path / "home"
    legacy_lock = home / ".cache" / "yolomux" / "expensive-tools.lock"
    legacy_lock.parent.mkdir(parents=True)
    holder = subprocess.Popen(
        [sys.executable, "-c", "import fcntl,sys; handle=open(sys.argv[1], 'a+'); fcntl.flock(handle, fcntl.LOCK_EX); print('locked', flush=True); sys.stdin.read()", str(legacy_lock)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert holder.stdout is not None
        assert holder.stdout.readline().strip() == "locked"
        code = """from tools.check import expensive_tool_lock, ToolGuardBusy
import sys
try:
    with expensive_tool_lock():
        print('admitted')
except ToolGuardBusy:
    print('refused')
    sys.exit(3)
"""
        contender = subprocess.run(
            [sys.executable, "-c", code],
            cwd=REPO_ROOT,
            env=synthetic_test_environment({"HOME": str(home), "PYTHONPATH": os.pathsep.join(sys.path)}),
            text=True,
            capture_output=True,
            check=False,
        )
        assert contender.returncode == 3, contender.stdout + contender.stderr
        assert contender.stdout.strip() == "refused"
    finally:
        holder.terminate()
        holder.wait(timeout=5)


def test_docker_image_runner_identity_prefers_canonical_environment(monkeypatch):
    docker_image = importlib.import_module("tools.docker_image")
    monkeypatch.setenv("YOMUX_IMAGE_RUNNER_UID", "1001")
    monkeypatch.setenv("YOLOMUX_IMAGE_RUNNER_UID", "1000")
    monkeypatch.setenv("YOMUX_IMAGE_RUNNER_GID", "1002")
    monkeypatch.setenv("YOLOMUX_IMAGE_RUNNER_GID", "1000")
    assert docker_image.image_runner_identity() == ("1001", "1002")


@pytest.mark.parametrize("name", ["YOMUX_TOOL_LOCK_PATH", "YOLOMUX_TOOL_LOCK_PATH"])
def test_pytest_captures_parent_custom_tool_lock_before_fallback_isolation(tmp_path, name):
    check = load_check_module()
    lock_path = tmp_path / "custom" / "expensive-tools.lock"
    code = """import json,os,runpy
from pathlib import Path
from tools.tool_guard import container_command_with_host_tool_guard
captured = runpy.run_path('conftest.py')['HOST_EXPENSIVE_TOOL_LOCK']
command = ['python3', '-m', 'pytest']
guarded = container_command_with_host_tool_guard(command, lock_path=captured,
    collect_only=False, environ=os.environ, parent_pid=os.getppid())
print(json.dumps({'captured':str(captured), 'command':guarded}))
"""
    with check.expensive_tool_lock(lock_path=lock_path):
        environment = synthetic_test_environment({
            "HOME": str(tmp_path / "home"), "PYTHONPATH": os.pathsep.join(sys.path),
            name: str(lock_path), "YOLOMUX_CHECK_TOOL_LOCK_OWNER": os.environ["YOLOMUX_CHECK_TOOL_LOCK_OWNER"],
        })
        result = subprocess.run([sys.executable, "-c", code], cwd=REPO_ROOT,
            env=environment, capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stdout + result.stderr
    captured = json.loads(result.stdout)
    assert captured["captured"] == str(lock_path)
    assert captured["command"] == ["python3", "-m", "pytest"]


def test_tabber_reload_probe_records_convergence_before_webdriver_reads():
    _, source = parsed_python_source(REPO_ROOT / "tools" / "bazel_go_browser_e2e.py")
    owner = next(node for node in source.body if isinstance(node, ast.FunctionDef) and node.name == "tabber_reload_trace_source")
    namespace = {"json": json}
    exec(compile(ast.Module(body=[owner], type_ignores=[]), "tabber-reload-probe", "exec"), namespace)
    probe = namespace["tabber_reload_trace_source"]("fixture")
    script = r"""
const vm = require('node:vm');
const assert = require('node:assert/strict');
async function scenario(stale, applyAt) {
  let now = 0;
  let visible = false;
  const frames = [];
  const state = {generation: 4, payload: {sessions: {fixture: {work_graph: {version: 1}}}}};
  const body = {cache: {hit: true, stale, refreshing: stale, generation: 4}, sessions: {fixture: {work_graph: {version: 1}}}};
  const context = {URL, location: {href: 'https://fixture.invalid/'}, performance: {now: () => now}, transcriptMetadataState: state,
    document: {querySelectorAll: () => visible ? [{textContent: 'fixture'}] : []},
    MutationObserver: class {constructor(callback) {this.callback = callback;} observe() {}},
    requestAnimationFrame: callback => frames.push(callback),
    fetch: async () => {now = 30; return {status: 200, clone: () => ({json: async () => body})};},
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(process.argv[1], context);
  await context.fetch('/api/activity');
  await Promise.resolve();
  const frame = at => {now = at; for (const callback of frames.splice(0)) callback();};
  visible = true;
  frame(80);
  if (applyAt !== null) {state.generation = 5; frame(applyAt);}
  else frame(500);
  // The WebDriver command can arrive after the product's entire deadline.
  now = 1000;
  return context.__tabberReloadTrace.metadataConvergence;
}
(async () => {
  const pending = [];
  const context = {URL, location: {href: 'https://fixture.invalid/'}, performance: {now: () => 2},
    document: {querySelectorAll: () => []}, MutationObserver: class {observe() {}}, requestAnimationFrame: () => {},
    fetch: async () => ({status: 200, clone: () => ({json: () => new Promise(resolve => pending.push(resolve))})}),
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(process.argv[1], context);
  await context.fetch('/api/activity');
  pending[0]({name: 'A'});
  await Promise.resolve();
  await context.fetch('/api/activity');
  assert.equal(context.__tabberReloadTrace.activity.body.name, 'A');
  await context.fetch('/api/activity');
  pending[2]({name: 'C'});
  await Promise.resolve();
  pending[1]({name: 'B'});
  await Promise.resolve();
  assert.equal(context.__tabberReloadTrace.activity.body.name, 'C');
  const current = await scenario(false, null);
  assert.equal(current.at, 30);
  assert.equal(current.skipped, 'cache is current');
  assert.equal(current.error, undefined);
  const timely = await scenario(true, 140);
  assert.equal(timely.at, 140);
  assert.equal(timely.generation, 5);
  assert.equal(timely.error, undefined);
  const stuck = await scenario(true, null);
  assert.match(stuck.error, /within 500ms/);
  assert.equal(stuck.at, 500);
  console.log(JSON.stringify({current, timely, stuck}));
})().catch(error => {console.error(error); process.exitCode = 1;});
"""
    result = subprocess.run(["node", "-e", script, probe], capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stdout + result.stderr
    outcomes = json.loads(result.stdout)
    assert outcomes["current"]["at"] == 30
    assert outcomes["timely"]["at"] == 140
    assert outcomes["stuck"]["at"] == 500


@pytest.mark.parametrize(("line", "anchor", "numbers", "matches"), [
    ("95 ", "95", ["95"], True), ("95", "95", ["95"], True), ("95     ", "95", ["95"], True),
    ("96 ", "95", ["96"], False), ("195", "95", ["195"], False), (" 95", "95", [], False),
    ("95\t", "95", [], False), ("95\u00a0", "95", [], False), ("95 prompt", "95", [], False),
])
def test_native_tabber_history_ignores_only_trailing_ascii_cell_padding(line, anchor, numbers, matches):
    script = tabber_browser_journey.NUMERIC_VISIBLE_HISTORY_SOURCE + r"""
const [line, anchor] = JSON.parse(process.argv[1]);
const term = {rows:1, buffer:{active:{viewportY:0,
  getLine:() => ({translateToString:() => line})}}};
const numbers = numericVisibleHistoryLines(term);
console.log(JSON.stringify({numbers, matches:numbers.includes(anchor)}));
"""
    result = subprocess.run([fixture_executable("node"), "-e", script, json.dumps([line, anchor])],
                            capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stdout + result.stderr
    observation = json.loads(result.stdout)
    assert observation["matches"] is matches
    assert observation["numbers"] == numbers


def test_execution_report_preserves_admission_and_malformed_failures():
    check = load_check_module()
    events = check.execution_evidence('YOMUX_EXECUTION {"admission":"failed","failure_phase":"image-preparation"}\nYOMUX_EXECUTION broken\n')
    assert events[0]['failure_phase'] == 'image-preparation'
    assert events[1]['admission'] == 'failed'
    assert events[1]['hermetic'] is False


def test_complete_native_coverage_requires_each_scope_and_success():
    check = load_check_module()
    available = check.lanes()
    results = []
    for lane in available:
        if not lane.default:
            continue
        scopes = ["//:go_tests" if step == check.StepId.BAZEL_GO else "//:qualified_" + str(step).replace("-", "_")
                  for step in check.resolved_lane_step_ids(check.lane_spec(lane.name)) if step not in check.HOST_ONLY_STEPS]
        output = "\n".join("YOMUX_EXECUTION " + json.dumps({"effective": "qualified-native", "admission": "passed",
            "coverage_scope": scope, "platform": check.platform.system(),
            **check.bazel_execution_contract.native_execution_scope(check.platform.system()),
            "isolation": {"external_network_blocked": True}}) for scope in scopes)
        results.append(check.LaneResult(lane.name, lane.label, True, 0, output))
    assert check.qualified_coverage_complete(available, results)
    assert not check.qualified_coverage_complete(available, results[:-1])
    first = results[0]
    assert not check.qualified_coverage_complete(available, [check.LaneResult(first.name, first.label, True, 0, ""), *results[1:]])
    assert not check.qualified_coverage_complete(available, [check.LaneResult(first.name, first.label, False, 0, first.output), *results[1:]])


@pytest.mark.parametrize("field,value", [("sandbox_scope", "invocation"), ("setup_os_sandboxed", True),
                                        ("non_test_actions_os_sandboxed", True), ("platform", "Other")])
def test_qualified_coverage_refuses_mismatched_scope(monkeypatch, field, value):
    check = load_check_module()
    monkeypatch.setattr(check.platform, "system", lambda: "Darwin")
    lane = check.lane_spec("bazel-go")
    record = {"effective": "qualified-native", "admission": "passed", "platform": "Darwin",
              "coverage_scope": "//:go_tests", "isolation": {},
              **check.bazel_execution_contract.native_execution_scope("Darwin")}
    record[field] = value
    result = check.LaneResult(lane.name, lane.label, True, 0, "YOMUX_EXECUTION " + json.dumps(record))
    assert not check.qualified_coverage_complete([lane], [result])


def test_qualified_coverage_refuses_other_platform(monkeypatch):
    check = load_check_module()
    monkeypatch.setattr(check.platform, "system", lambda: "Darwin")
    lane = check.lane_spec("bazel-go")
    record = {"effective": "qualified-native", "admission": "passed", "platform": "Linux",
              "coverage_scope": "//:go_tests", "isolation": {},
              **check.bazel_execution_contract.native_execution_scope("Linux")}
    result = check.LaneResult(lane.name, lane.label, True, 0, "YOMUX_EXECUTION " + json.dumps(record))
    assert not check.qualified_coverage_complete([lane], [result])


@pytest.mark.parametrize("matching", [False, True])
def test_native_main_requires_scope_evidence_for_selected_lane(monkeypatch, tmp_path, capsys, matching):
    monkeypatch.setenv("YOMUX_NATIVE_BUNDLE", str(tmp_path / "bundle"))
    check = load_check_module()
    lane = check.lane_spec("node-syntax")
    steps = check.resolved_lane_step_ids(lane)
    record = {"effective": "qualified-native", "admission": "passed", "platform": platform.system(),
              "isolation": {}, **check.bazel_execution_contract.native_execution_scope(platform.system())}
    if not matching:
        record["sandbox_scope"] = "obsolete"
    output = "\n".join("YOMUX_EXECUTION " + json.dumps(dict(record,
        coverage_scope="//:qualified_" + str(step).replace("-", "_"))) for step in steps)

    @contextmanager
    def admitted_gate(*_args):
        yield SimpleNamespace(path=tmp_path / "session.json", admit=lambda _targets: None)

    monkeypatch.setattr(check.bazel_execution_contract.bazel_native, "NativeGateSession", admitted_gate)
    monkeypatch.setattr(check, "measure_functional_host", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(check, "admit_inotify_capacity", lambda _selected: None)
    monkeypatch.setattr(check, "active_yomux_server_records", lambda: [])
    monkeypatch.setattr(check, "run_functional_lanes", lambda *_args, **_kwargs:
                        [check.LaneResult(lane.name, lane.label, True, 0, output)])
    result = check.main(["--execution", "qualified-native", "--lane", lane.name, "--no-tool-guard",
                         "--performance-report", str(tmp_path / "report.json")])
    assert result == (0 if matching else check.EXIT_NOT_CERTIFIABLE)
    text = capsys.readouterr().out
    assert ("CHECK PASSED" in text) is matching


def test_macos_auto_routes_python_and_go_natively_without_docker_probe(monkeypatch, tmp_path):
    check = load_check_module()
    monkeypatch.setattr(check.shutil, "which", lambda name: "/fixture/bin/" + name)
    package_root = tmp_path / "packages"
    for path in check.bazel_execution_contract.xterm_fixture_paths(package_root).values():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"fixture")
    monkeypatch.setenv("YOMUX_XTERM_PACKAGE_ROOT", str(package_root))
    monkeypatch.setattr(check.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(check.docker_image, "running_inside_container", lambda: False)
    monkeypatch.setattr(check.docker_image, "container_available", lambda *_args: pytest.fail("native gate probed Docker"))
    monkeypatch.setattr(check, "measure_functional_host", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(check, "admit_inotify_capacity", lambda _selected: None)
    monkeypatch.setattr(check, "active_yomux_server_records", lambda: [])
    selected = []

    def capture_lanes(lanes, **_kwargs):
        selected.extend(lanes)
        return [check.LaneResult(lane.name, lane.label, True, 0, '') for lane in lanes]

    monkeypatch.setattr(check, "run_functional_lanes", capture_lanes)
    assert check.main(["--lane", "pytest", "--lane", "bazel-go", "--no-tool-guard",
                       "--performance-report", str(tmp_path / "report.json")]) == 0
    python_steps = [step for lane in selected for step in lane.steps if step.args[:3] == ["python3", "-m", "pytest"]]
    go_steps = [step for lane in selected for step in lane.steps if step.args[:1] == ["tools/run_bazel_tests.sh"]]
    assert python_steps and go_steps
    assert all(dict(step.env)["YOMUX_CHECK_CONTAINER"] == "0" for step in python_steps)
    assert all(step.args[step.args.index("--execution") + 1] == "native" for step in go_steps)


def test_native_gate_refuses_missing_fixture_before_starting_lanes(monkeypatch, tmp_path, capsys):
    check = load_check_module()
    monkeypatch.setenv("YOMUX_XTERM_PACKAGE_ROOT", str(tmp_path / "missing"))
    monkeypatch.setattr(check, "run_functional_lanes", lambda *_args, **_kwargs: pytest.fail("missing fixture started lanes"))
    assert check.main(["--execution", "native", "--lane", "pytest"]) == check.EXIT_USAGE
    assert "native xterm package fixture is missing" in capsys.readouterr().err


def test_native_gate_refuses_missing_agent_before_starting_lanes(monkeypatch, capsys):
    check = load_check_module()
    monkeypatch.setattr(check.shutil, "which", lambda name: None if name == "opencode" else "/fixture/bin/" + name)
    monkeypatch.setattr(check, "run_functional_lanes", lambda *_args, **_kwargs: pytest.fail("missing client started lanes"))
    assert check.main(["--execution", "native", "--lane", "bazel-go"]) == check.EXIT_USAGE
    assert "native agent clients are missing from PATH: opencode" in capsys.readouterr().err


def test_native_retirement_does_not_contact_docker(monkeypatch):
    check = load_check_module()
    monkeypatch.setattr(check, "descendant_processes", lambda _pid: [])
    monkeypatch.setattr(check, "running_test_containers", lambda: pytest.fail("native retirement contacted Docker"))
    monkeypatch.setattr(check.os, "sync", lambda: None)
    assert check.retire_owned_processes(observe_containers=False)["retired"] is True


def test_functional_evidence_is_owned_by_the_gate_and_partitioned_per_step(tmp_path):
    check = load_check_module()
    lane = check.Lane("browser", "browser", (check.Step("boot", ["boot"]), check.Step("suite", ["suite"])))
    observed = check.instrument_lane_for_evidence(lane, tmp_path)
    paths = [dict(step.env)[product_env_name("E2E_EVIDENCE_DIR")] for step in observed.steps]
    assert paths == [str(tmp_path / "browser" / "0"), str(tmp_path / "browser" / "1")]


def test_real_agent_url_sample_has_one_required_default_gate_owner():
    check = load_check_module()
    lane = next(lane for lane in check.lanes() if lane.name == "pytest-browser")
    step = check.step_catalog()[check.StepId.PYTEST_REAL_AGENT_URLS]
    assert lane.default and lane.steps.count(step) == 1
    assert step.args == [
        "python3", "-m", "pytest", "tests/test_browser_real_agent_urls.py",
        "-m", "real_agent_urls", "-q",
    ]
    assert dict(step.env)["YOMUX_URL_WIDTHS"] == "75"
    assert dict(step.env)["YOMUX_URL_RANDOM"] == "0"
    assert dict(step.env)["YOMUX_URL_NEGATIVE_CONTROL"] == "0"
    assert dict(step.env)["YOMUX_BROWSER_BLOCK_EXTERNAL_DNS"] == "1"
    assert "not real_agent_urls" in lane.steps[2].args[-2]
    assert {"BROWSER_BLOCK_EXTERNAL_DNS", "URL_WIDTHS", "URL_RANDOM", "URL_NEGATIVE_CONTROL"} <= set(_certification_env_allowlist())


@pytest.mark.parametrize("when", ["setup", "call", "teardown"])
@pytest.mark.parametrize("required", [False, True])
def test_required_real_client_sample_cannot_pass_by_skipping(pytestconfig, monkeypatch, when, required):
    plugin = pytestconfig.pluginmanager.getplugin(str(REPO_ROOT / "tests/conftest.py"))
    assert plugin is not None
    monkeypatch.setattr(plugin, "_defect2_attribution_path", lambda: None)
    item = SimpleNamespace(
        nodeid="test_real_agent_url_menu[75-codex]",
        get_closest_marker=lambda name: object() if required and name == "real_agent_urls" else None,
        stash=pytest.Stash(),
    )
    report = SimpleNamespace(skipped=True, outcome="skipped", longrepr="client unavailable", when=when)
    hook = plugin.pytest_runtest_makereport(item, None)
    next(hook)
    with pytest.raises(StopIteration):
        hook.send(SimpleNamespace(get_result=lambda: report))
    assert report.outcome == ("failed" if required else "skipped")
    if required:
        assert "required real-client URL sample did not run" in report.longrepr


@pytest.mark.parametrize("failure", ["spawn", "readiness", "cleanup"])
def test_native_browser_fixture_retires_private_tmux_after_server_spawn_failure(tmp_path, monkeypatch, failure):

    source = tmp_path / "source"
    for name in ("static", "tools", "yomux_lib", "assets/runtime"):
        (source / name).mkdir(parents=True)
    for name in ("yomux.js", "yomux.css"):
        (source / "static" / name).write_bytes(b"fixture asset")
    socket = fixture.short_tmux_socket_path("startup-failure")
    socket_dir = socket.parent
    monkeypatch.setattr(fixture, "resolve_source_root", lambda: source)
    monkeypatch.setattr(fixture, "short_tmux_socket_path", lambda _prefix: socket)
    binary = tmp_path / "unexecutable-binary"
    binary.write_bytes(b"not executable")
    binary.chmod(0o600)
    logs = []
    original_open = Path.open

    def open_file(path, *args, **kwargs):
        stream = original_open(path, *args, **kwargs)
        if path.name.startswith("server-") and path.suffix == ".txt":
            logs.append(stream)
        return stream

    monkeypatch.setattr(Path, "open", open_file)
    processes = []
    original_popen = subprocess.Popen
    original_run = subprocess.run
    if failure == "readiness":
        def start_process(command, **kwargs):
            if command[0] == str(binary):
                process = original_popen([sys.executable, "-c", "import time; time.sleep(60)"], **kwargs)
                processes.append(process)
                return process
            return original_popen(command, **kwargs)

        def fail_readiness(*_args, **_kwargs):
            raise ValueError("readiness failure")

        monkeypatch.setattr(subprocess, "Popen", start_process)
        monkeypatch.setattr(fixture.urllib.request, "urlopen", fail_readiness)
    elif failure == "cleanup":
        def fail_cleanup(command, **kwargs):
            if command == ("tmux", "-S", str(socket), "kill-server"):
                return subprocess.CompletedProcess(command, 2, "", "injected cleanup failure")
            return original_run(command, **kwargs)

        monkeypatch.setattr(subprocess, "run", fail_cleanup)
    try:
        expected_error = ValueError if failure == "readiness" else SystemExit if failure == "cleanup" else PermissionError
        with pytest.raises(expected_error) as raised:
            fixture.main(str(binary))
        if failure == "cleanup":
            assert "injected cleanup failure" in str(raised.value)
        else:
            probe = original_run(["tmux", "-S", str(socket), "list-sessions"], capture_output=True, check=False)
            assert probe.returncode == 1, probe.stdout
            assert not socket_dir.exists()
        assert all(process.poll() is not None for process in processes)
        assert logs and all(stream.closed for stream in logs)
    finally:
        for process in processes:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=5)
        original_run(["tmux", "-S", str(socket), "kill-server"], capture_output=True, check=False)
        shutil.rmtree(socket_dir, ignore_errors=True)


@pytest.mark.parametrize("value", [float("nan"), float("inf"), -1, True, "1", 10**1000], ids=["nan", "infinity", "negative", "boolean", "string", "oversized"])
def test_calibration_numeric_boundaries_reject_malformed_evidence(value):
    host = latency_calibration.host_qualification({"signal": value}, limits={"signal": 1.0})
    assert host["qualified"] is False
    assert host["reasons"][0]["reason"] == "signal_malformed"
    invalid_limit = latency_calibration.host_qualification({"signal": 0.0}, limits={"signal": value})
    assert invalid_limit["qualified"] is False
    assert invalid_limit["reasons"][0]["reason"] == "limit_malformed"
    with pytest.raises(ValueError, match="finite and positive"):
        latency_calibration.browser_calibration_qualification({"calibrationNowMs": value})
    with pytest.raises(ValueError, match="finite and positive"):
        latency_calibration.browser_calibration_qualification({"calibrationNowMs": 1.0}, admission_ms=value)
    with pytest.raises(ValueError, match="finite and positive"):
        latency_calibration.fixed_ceiling_verdict(label="invalid", raw_measured_ms=value, ceiling_ms=100.0)
    with pytest.raises(ValueError, match="finite and positive"):
        latency_calibration.calibration_pressure_verdict(quiet_samples_ms=[1.0, 1.0, value], busy_samples_ms=[2.0] * 3)
    with pytest.raises(ValueError, match="finite and positive"):
        latency_calibration.calibration_pressure_verdict(quiet_samples_ms=[1.0] * 3, busy_samples_ms=[2.0] * 3, move_ratio=value)


@pytest.mark.parametrize("sample_count", [1, 7, 15])
def test_outlier_count_includes_the_maximum_order_statistic(sample_count):
    assert latency_calibration.outliers_required_to_move(sample_count, sample_count - 1) == 1
    for index in range(sample_count):
        assert latency_calibration.outliers_required_to_move(sample_count, index) == sample_count - index


@pytest.mark.parametrize("value", [float("nan"), float("inf"), -1, 0, True, "1", 10**1000], ids=["nan", "infinity", "negative", "zero", "boolean", "string", "oversized"])
def test_calibration_probe_and_platform_references_reject_malformed_numbers(value):
    class ProbeBrowser:
        def set_window_size(self, *_args):
            pass

        def get(self, _url):
            pass

        def execute_async_script(self, *_args):
            return {"calibrationNowMs": value, "samplesMs": [value] * latency_calibration.CALIBRATION_SAMPLE_COUNT}

    with pytest.raises(AssertionError):
        latency_calibration.run_browser_latency_calibration(ProbeBrowser())
    populations = {name: {"probes": 1, "cpu_work_median_ms": [1.0, 1.0], "storage_work_median_ms": [1.0, 1.0]} for name in ("quiet", "post_lane", "saturated")}
    populations['saturated'].update(cpu_work_median_ms=[3.0, 3.0], storage_work_median_ms=[3.0, 3.0])
    populations['quiet']['cpu_work_median_ms'] = [value, value]
    assert latency_calibration._darwin_platform_profile(populations)["certifiable"] is False


@pytest.mark.parametrize(("quiet", "busy"), [([1e308, 1e308], [1e308, 1e308]), ([1e-308], [1e308])], ids=["median-overflow", "ratio-overflow"])
def test_calibration_pressure_rejects_arithmetic_overflow(quiet, busy):
    with pytest.raises(ValueError, match="finite and positive"):
        latency_calibration.calibration_pressure_verdict(quiet_samples_ms=quiet, busy_samples_ms=busy)


def test_qualified_static_keeps_tracked_inventory_on_host(monkeypatch, tmp_path):
    monkeypatch.setenv(product_env_name("NATIVE_BUNDLE"), str(tmp_path / "bundle"))
    check = load_check_module()
    ordinary = next(lane for lane in check.lanes() if lane.name == "static")
    lane = check.qualified_lane(ordinary)
    host = check.step_catalog()[check.StepId.PUBLIC_REFERENCES]
    assert host in lane.steps
    requests = check.native_lane_steps(lane)
    targets = [request["target"] for request in requests]
    assert "//:qualified_public_references" not in targets
    assert len(requests) == len(lane.steps) - 1
    monkeypatch.setenv(product_env_name("NATIVE_GATE_SESSION"), str(tmp_path / "session.json"))
    calls = []

    def run(step, **_kwargs):
        calls.append(step)
        output = "" if step == host else "\n".join("YOMUX_NATIVE_STEP " + json.dumps({
            "index": index, "seconds": 0.1, "returncode": 0,
        }) for index in range(len(requests)))
        return subprocess.CompletedProcess(step.args, 0, output, "")

    monkeypatch.setattr(check, "run_lane_step", run)
    result = check.run_lane(lane)
    assert result.ok
    assert calls[0] == host and len(calls) == 2
    assert {step.label for step in result.steps} == {step.label for step in lane.steps}


def test_qualified_static_host_guard_failure_stops_native_work(monkeypatch, tmp_path):
    monkeypatch.setenv(product_env_name("NATIVE_BUNDLE"), str(tmp_path / "bundle"))
    check = load_check_module()
    lane = check.qualified_lane(next(lane for lane in check.lanes() if lane.name == "static"))
    monkeypatch.setenv(product_env_name("NATIVE_GATE_SESSION"), str(tmp_path / "session.json"))
    calls = []

    def reject(step, **_kwargs):
        calls.append(step)
        return subprocess.CompletedProcess(step.args, 1, "internal reference rejected", "")

    monkeypatch.setattr(check, "run_lane_step", reject)
    result = check.run_lane(lane)
    assert not result.ok
    assert len(calls) == 1 and calls[0].args == ["python3", "tools/public_reference_guard.py"]
