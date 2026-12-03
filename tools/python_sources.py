# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Read the same developer-source inventory used by Bazel."""

import ast
from pathlib import Path

SOURCE_MANIFEST = Path(__file__).with_name("developer_python_sources.bzl")


def developer_python_files(root: Path) -> list[Path]:
    manifest = ast.parse(SOURCE_MANIFEST.read_text(encoding="utf-8"))
    values = {node.targets[0].id: ast.literal_eval(node.value) for node in manifest.body if isinstance(node, ast.Assign)}
    paths = {root / name for name in values["DEVELOPER_PYTHON_FILES"]}
    for pattern in values["DEVELOPER_PYTHON_GLOBS"]:
        paths.update(root.glob(pattern))
    return sorted(path for path in paths if path.is_file())
