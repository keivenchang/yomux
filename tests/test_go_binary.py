# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import ast
from pathlib import Path
import shutil
import shlex
import subprocess
import sys

import pytest

from tools.go_binary import find_go_backend_binary
from tools.go_binary import go_backend_binary_candidates
from tools.go_binary import go_test_server_binary
from tools.instance_isolation import synthetic_test_environment
from tools.product_environment import product_env_names
from tools import go_binary


@pytest.mark.parametrize("failure", [FileNotFoundError("go is missing"), subprocess.CalledProcessError(2, ["go", "env"], stderr="broken Go installation")])
def test_go_fixture_names_unavailable_builder(tmp_path, monkeypatch, failure):
    for name in product_env_names("GO_BINARY"):
        monkeypatch.delenv(name, raising=False)

    def unavailable(*_args, **_kwargs):
        raise failure

    monkeypatch.setattr(go_binary.subprocess, "check_output", unavailable)
    with pytest.raises(RuntimeError, match="Go test-server fixture.*go") as error:
        go_test_server_binary(tmp_path)
    assert error.value.__cause__ is failure


def test_pytest_python_only_collection_does_not_require_go(tmp_path, monkeypatch):
    root = Path(__file__).resolve().parents[1]
    git = shutil.which("git")
    assert git is not None
    subprocess.run([git, "init", "-q", str(tmp_path)], check=True)
    git_wrapper = tmp_path / "git"
    git_wrapper.write_bytes(("#!/bin/sh\nexec " + shlex.quote(git) + ' "$@"\n').encode())
    git_wrapper.chmod(0o700)
    (tmp_path / "tests").mkdir()
    for source, destination in ((root / "conftest.py", tmp_path / "conftest.py"), (root / "tests/conftest.py", tmp_path / "tests/conftest.py")):
        shutil.copyfile(source, destination)
    fixture = tmp_path / "tests/test_selection.py"
    fixture.write_bytes(b"from tools.go_binary import go_test_server_binary\ndef test_python_only():\n    assert 2 + 2 == 4\ndef test_go_backed():\n    go_test_server_binary(__import__('pathlib').Path.cwd())\n")
    environment = synthetic_test_environment()
    environment.update(PATH=str(tmp_path), PYTHONPATH=str(root), PYTEST_DISABLE_PLUGIN_AUTOLOAD="1", YOMUX_CHECK_CONTAINER="0")
    for name in product_env_names("GO_BINARY"):
        environment.pop(name, None)
    collected = subprocess.run([sys.executable, "-m", "pytest", "--collect-only", "-q", str(fixture)], env=environment, cwd=tmp_path, capture_output=True, text=True, timeout=30)
    assert collected.returncode == 0, collected.stdout + collected.stderr
    assert "2 tests collected" in collected.stdout
    selected = subprocess.run([sys.executable, "-m", "pytest", "-q", str(fixture), "-k", "python_only"], env=environment, cwd=tmp_path, capture_output=True, text=True, timeout=30)
    assert selected.returncode == 0, selected.stdout + selected.stderr
    backed = subprocess.run([sys.executable, "-m", "pytest", "-q", str(fixture), "-k", "go_backed"], env=environment, cwd=tmp_path, capture_output=True, text=True, timeout=30)
    assert backed.returncode == 1
    assert "Go test-server fixture requires a working 'go' executable" in backed.stdout


def test_native_fixture_resolves_host_cache_with_every_go_command_offline(tmp_path, monkeypatch):
    for name in product_env_names("GO_BINARY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("GOMODCACHE", raising=False)
    monkeypatch.setenv("GOPROXY", "https://network.invalid")
    monkeypatch.setenv("GOTOOLCHAIN", "auto")
    is_dir = Path.is_dir
    monkeypatch.setattr(Path, "is_dir", lambda path: False if path == Path("/opt/yomux-go-mod-cache") else is_dir(path))
    monkeypatch.setattr(go_binary.tempfile, "gettempdir", lambda: str(tmp_path / "cache"))
    (tmp_path / "version.yaml").write_bytes(b'version: "1.2.3"\n')
    calls = []

    def output(command, *, env, **_kwargs):
        calls.append(command)
        assert env["GOPROXY"] == env["GOSUMDB"] == env["GOWORK"] == "off"
        assert env["GOTOOLCHAIN"] == "local"
        return str(tmp_path / "modules") if command == ["go", "env", "GOMODCACHE"] else "fixture toolchain"

    def build(command, *, env, **_kwargs):
        assert env["GOPROXY"] == "off" and env["GOTOOLCHAIN"] == "local"
        assert env["GOMODCACHE"] == str(tmp_path / "modules")
        Path(command[command.index("-o") + 1]).write_bytes(b"fixture")
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr(go_binary.subprocess, "check_output", output)
    monkeypatch.setattr(go_binary.subprocess, "run", build)
    assert go_test_server_binary(tmp_path).is_file()
    assert calls[0] == ["go", "env", "GOMODCACHE"]


def test_native_fixture_names_go_build_launch_failure(tmp_path, monkeypatch):
    for name in product_env_names("GO_BINARY") + product_env_names("TEST_GO_CACHE"):
        monkeypatch.delenv(name, raising=False)
    (tmp_path / "version.yaml").write_bytes(b'version: "1.2.3"\n')
    monkeypatch.setenv("YOMUX_TEST_ROOT", str(tmp_path / "run"))
    monkeypatch.setenv("GOMODCACHE", str(tmp_path / "module-cache"))
    monkeypatch.setattr(go_binary.subprocess, "check_output", lambda *_args, **_kwargs: '{"go":"fixture"}')
    failure = FileNotFoundError(2, "No such file or directory", "go")

    def fail_build(*_args, **_kwargs):
        raise failure

    monkeypatch.setattr(go_binary.subprocess, "run", fail_build)

    with pytest.raises(RuntimeError, match="Go test-server fixture.*'go build'") as error:
        go_test_server_binary(tmp_path)
    assert error.value.__cause__ is failure


def test_native_fixture_reuses_persistent_binary_and_go_build_caches_across_runs(tmp_path, monkeypatch):
    for name in product_env_names("GO_BINARY"):
        monkeypatch.delenv(name, raising=False)
    cache_root = tmp_path / "test-only-go-cache"
    cache_root.mkdir()
    (tmp_path / "version.yaml").write_bytes(b'version: "1.2.3"\n')
    monkeypatch.setenv("YOMUX_TEST_GO_CACHE", str(cache_root))
    monkeypatch.setenv("GOMODCACHE", str(tmp_path / "module-cache"))
    monkeypatch.setenv("GOPROXY", "https://network.invalid")
    monkeypatch.setenv("GOTOOLCHAIN", "auto")
    build_environments = []

    monkeypatch.setattr(go_binary.subprocess, "check_output", lambda *_args, **_kwargs: "fixture toolchain")

    def build(command, *, env, **_kwargs):
        build_environments.append(env)
        Path(command[command.index("-o") + 1]).write_bytes(b"fixture")
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr(go_binary.subprocess, "run", build)
    monkeypatch.setenv("YOMUX_TEST_ROOT", str(tmp_path / "run-one"))
    first = go_test_server_binary(tmp_path)
    monkeypatch.setenv("YOMUX_TEST_ROOT", str(tmp_path / "run-two"))
    second = go_test_server_binary(tmp_path)

    assert first == second
    assert first.is_file()
    assert len(build_environments) == 1
    assert build_environments[0]["GOCACHE"] == str(cache_root / "build")
    assert str(first).startswith(str(cache_root / "server-binaries"))


def test_native_fixture_keeps_per_run_binary_cache_fallback(tmp_path, monkeypatch):
    for name in product_env_names("GO_BINARY"):
        monkeypatch.delenv(name, raising=False)
    for name in product_env_names("TEST_GO_CACHE"):
        monkeypatch.delenv(name, raising=False)
    (tmp_path / "version.yaml").write_bytes(b'version: "1.2.3"\n')
    run_root = tmp_path / "one-run"
    run_root.mkdir()
    monkeypatch.setenv("YOMUX_TEST_ROOT", str(run_root))
    monkeypatch.setenv("GOMODCACHE", str(tmp_path / "module-cache"))
    monkeypatch.setattr(go_binary.subprocess, "check_output", lambda *_args, **_kwargs: "fixture toolchain")

    def build(command, **_kwargs):
        Path(command[command.index("-o") + 1]).write_bytes(b"fixture")
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr(go_binary.subprocess, "run", build)
    binary = go_test_server_binary(tmp_path)
    assert binary.is_file()
    assert binary.is_relative_to(run_root / "yomux-go-test-binaries")


@pytest.mark.parametrize("prefix", ["YOMUX", "YOLOMUX"])
def test_go_fixture_binary_uses_shared_namespace_owner(tmp_path, monkeypatch, prefix):
    for name in product_env_names("GO_BINARY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv(prefix + "_GO_BINARY", " " + sys.executable + " ")
    monkeypatch.setattr("tools.go_binary.subprocess.check_output", lambda *_args, **_kwargs: pytest.fail("configured binary was ignored"))
    assert go_test_server_binary(tmp_path) == Path(sys.executable)


def test_go_discovery_imports_with_only_declared_test_tool_inputs(tmp_path, monkeypatch):
    monkeypatch.setenv("YOMUX_GO_BINARY", sys.executable)
    source_root = Path(__file__).resolve().parents[1]
    declarations = ast.parse((source_root / "BUILD.bazel").read_text(encoding="utf-8"))
    group = next(
        node for node in ast.walk(declarations)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "filegroup"
        and any(keyword.arg == "name" and isinstance(keyword.value, ast.Constant)
                and keyword.value.value == "go_test_tool_inputs" for keyword in node.keywords)
    )
    inputs = next(keyword.value for keyword in group.keywords if keyword.arg == "srcs")
    for entry in inputs.elts:
        relative = Path(entry.value)
        destination = tmp_path / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source_root / relative, destination)
    result = subprocess.run(
        [sys.executable, "-I", str(tmp_path / "tools/go_binary.py"), str(tmp_path)],
        cwd=tmp_path, env=synthetic_test_environment(), capture_output=True, text=True, timeout=20,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout == ""


@pytest.mark.parametrize("relative", [
    "bazel-bin/cmd/yomux-go/yomux-go_/yomux-go",
    "bazel-bin/yomux-go",
    "yomux-go",
    "bazel-bin/cmd/yolomux-go/yolomux_go_/yolomux_go",
    "bazel-bin/cmd/yomux-go/yolomux_go_/yolomux_go",
    "yolomux-go",
    "bazel-bin/yolomux-go",
])
def test_go_binary_discovers_each_supported_output(tmp_path, relative):
    binary = tmp_path / relative
    binary.parent.mkdir(parents=True, exist_ok=True)
    binary.write_bytes(b"fixture")
    binary.chmod(0o700)
    assert find_go_backend_binary(go_backend_binary_candidates(tmp_path, {})) == binary


def test_go_binary_prefers_canonical_bazel_output_over_flat_and_legacy(tmp_path):
    candidates = go_backend_binary_candidates(tmp_path, {})
    for binary in candidates:
        binary.parent.mkdir(parents=True, exist_ok=True)
        binary.write_bytes(b"fixture")
        binary.chmod(0o700)
    assert find_go_backend_binary(candidates) == tmp_path / "bazel-bin/cmd/yomux-go/yomux-go_/yomux-go"


@pytest.mark.parametrize(("environment", "configured"), [
    ({"YOMUX_GO_BINARY": " /canonical ", "YOLOMUX_GO_BINARY": "/legacy"}, "/canonical"),
    ({"YOLOMUX_GO_BINARY": "/legacy"}, "/legacy"),
    ({"YOMUX_GO_BINARY": "", "YOLOMUX_GO_BINARY": "/legacy"}, None),
    ({"YOMUX_GO_BINARY": "   ", "YOLOMUX_GO_BINARY": "/legacy"}, None),
])
def test_go_binary_environment_precedence_and_empty_values(tmp_path, environment, configured):
    candidates = go_backend_binary_candidates(tmp_path, environment)
    if configured:
        assert candidates == [Path(configured)]
    else:
        assert candidates == go_backend_binary_candidates(tmp_path, {})


def test_go_binary_missing_override_never_selects_default(tmp_path):
    default = tmp_path / "yomux-go"
    default.write_bytes(b"fixture")
    default.chmod(0o700)
    candidates = go_backend_binary_candidates(tmp_path, {"YOMUX_GO_BINARY": str(tmp_path / "missing")})
    assert find_go_backend_binary(candidates) is None
    assert candidates == [tmp_path / "missing"]


def test_go_binary_requires_an_executable_file(tmp_path):
    directory = tmp_path / "directory"
    directory.mkdir()
    non_executable = tmp_path / "non-executable"
    non_executable.write_bytes(b"fixture")
    non_executable.chmod(0o600)
    assert find_go_backend_binary([directory, non_executable]) is None
