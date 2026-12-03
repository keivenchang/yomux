# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

from tools import check
from tools.python_sources import developer_python_files


def test_source_inventory_keeps_retained_and_relocated_owners(tmp_path):
    names = ["yomux_lib/retained.py", "tools/workspace/example.py", "tools/infra/example.py", "tools/python_sources.py", "tools/unrelated.py"]
    for name in names:
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"value = 1\n")
    actual = {path.relative_to(tmp_path).as_posix() for path in developer_python_files(tmp_path)}
    assert actual == set(names) - {"tools/unrelated.py"}


def test_syntax_lane_compiles_every_declared_developer_owner():
    expected = {path.relative_to(check.REPO_ROOT).as_posix() for path in developer_python_files(check.REPO_ROOT)}
    assert expected <= set(check.py_compile_files())
