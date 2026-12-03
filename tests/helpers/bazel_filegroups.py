# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Resolve literal root-package filegroups for minimized runfiles fixtures."""

import ast
from pathlib import Path


def literal_filegroup_sources(root: Path, name: str) -> tuple[str, ...]:
    declarations = ast.parse((root / "BUILD.bazel").read_text(encoding="utf-8"))
    groups = {}
    for node in ast.walk(declarations):
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Name) or node.func.id != "filegroup":
            continue
        fields = {field.arg: field.value for field in node.keywords}
        groups[ast.literal_eval(fields["name"])] = fields["srcs"]

    def expand(group: str, active: tuple[str, ...]) -> set[str]:
        if group in active:
            raise ValueError(f"cyclic literal filegroup: {' -> '.join((*active, group))}")
        if group not in groups:
            raise ValueError(f"missing literal filegroup: {group}")
        try:
            entries = ast.literal_eval(groups[group])
        except (ValueError, TypeError) as error:
            raise ValueError(f"nonliteral filegroup sources: {group}") from error
        if not isinstance(entries, list) or not all(isinstance(entry, str) for entry in entries):
            raise ValueError(f"nonliteral filegroup sources: {group}")
        sources = set()
        for entry in entries:
            if entry.startswith(":"):
                sources.update(expand(entry[1:], (*active, group)))
            elif entry.startswith(("//", "@")):
                raise ValueError(f"nonlocal literal filegroup source: {entry}")
            else:
                sources.add(entry)
        return sources

    return tuple(sorted(expand(name, ())))
