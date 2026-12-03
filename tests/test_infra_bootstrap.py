# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Foundation imports preserve root admission and one host-local artifact owner."""

import ast
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

from tools.instance_isolation import synthetic_test_environment


ROOT = Path(__file__).resolve().parents[1]


def subprocess_environment(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    environment = synthetic_test_environment({"HOME": str(home), "YOMUX_RUNTIME_DIR": str(tmp_path / "runtime")})
    environment.pop("PYTHONDONTWRITEBYTECODE", None)
    return environment


@pytest.mark.parametrize("module", ["tools.infra", "tools.auth", "yomux_lib"])
@pytest.mark.parametrize("rooted", [False, True])
def test_foundation_import_rejects_invalid_roots_before_creating_artifacts(tmp_path, module, rooted):
    environment = subprocess_environment(tmp_path)
    root = tmp_path / "product-root"
    if rooted:
        environment["YOMUX_ROOT"] = str(root)
        environment["YOMUX_RUNTIME_DIR"] = str(root / "runtime")
        environment["YOMUX_CONFIG_DIR"] = str(tmp_path / "outside-config")
    else:
        environment["YOMUX_CONFIG_DIR"] = "relative-config"
    result = subprocess.run([sys.executable, "-B", "-c", "import " + module], cwd=ROOT, env=environment,
                            capture_output=True, text=True, timeout=10)
    assert result.returncode != 0
    assert "YOMUX_CONFIG_DIR" in result.stderr
    assert not root.exists()
    assert not (tmp_path / "runtime").exists()
    assert not (tmp_path / "outside-config").exists()


def test_canonical_modules_and_persisted_hook_share_one_bootstrap(tmp_path):
    script = """
import importlib, json, sys
import tools.infra
from tools.infra import worktree_writer
prefix = sys.pycache_prefix
calls = []
worktree_writer.configure_host_local_artifacts = lambda *args, **kwargs: calls.append(args)
import yomux_lib
for leaf in ('atomic_file', 'background_scheduler', 'cache', 'host_identity', 'runtime_env', 'types'):
    canonical = importlib.import_module('tools.infra.' + leaf)
    assert canonical.__name__ == 'tools.infra.' + leaf
import tools.auth
import yomux_lib.claude_permission_hook
assert not calls, calls
assert sys.pycache_prefix == prefix
print(json.dumps({'prefix': prefix, 'legacy_loaded': 'yomux_lib' in sys.modules}))
"""
    result = subprocess.run([sys.executable, "-B", "-c", script], cwd=ROOT, env=subprocess_environment(tmp_path),
                            capture_output=True, text=True, timeout=10, check=True)
    assert json.loads(result.stdout)["legacy_loaded"] is True


def test_declared_minimal_bazel_bootstrap_routes_bytecode_to_the_exact_worktree_owner(tmp_path):
    declarations = ast.parse((ROOT / "BUILD.bazel").read_text(encoding="utf-8"))
    groups = [node for node in ast.walk(declarations) if isinstance(node, ast.Call)
              and isinstance(node.func, ast.Name) and node.func.id == "filegroup"
              and any(field.arg == "name" and isinstance(field.value, ast.Constant)
                      and field.value.value == "python_infra_bootstrap" for field in node.keywords)]
    assert len(groups) == 1
    sources = ast.literal_eval(next(field.value for field in groups[0].keywords if field.arg == "srcs"))
    checkout = tmp_path / "minimal-runfiles"
    for relative in sources:
        target = checkout / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / relative, target)
    # Admitted entrypoints suppress bytecode before loading the package itself. Bootstrap can
    # then enable the host-local prefix; reload a dependency initially loaded under suppression.
    script = """
import importlib, json, os, sys
assert sys.dont_write_bytecode
import tools.infra
assert not sys.dont_write_bytecode
from tools.infra import numeric
importlib.reload(numeric)
print(json.dumps({'prefix': sys.pycache_prefix, 'git_locks': os.environ['GIT_OPTIONAL_LOCKS']}))
"""
    environment = subprocess_environment(tmp_path)
    result = subprocess.run([sys.executable, "-B", "-c", script], cwd=checkout, env=environment,
                            capture_output=True, text=True, timeout=10, check=True)
    payload = json.loads(result.stdout)
    identity = hashlib.sha256(str(checkout.resolve()).encode()).hexdigest()[:16]
    expected = tmp_path / "runtime" / "yomux-worktree-artifacts" / ("w-" + identity) / "python-cache"
    assert Path(payload["prefix"]) == expected
    assert payload["git_locks"] == "0"
    assert list(checkout.rglob("*.pyc")) == []
    assert list(checkout.rglob("__pycache__")) == []
    assert list(expected.rglob("numeric*.pyc"))
