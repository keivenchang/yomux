#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Reject internal issue and service references in tracked public files."""

from __future__ import annotations

from pathlib import Path
import re
import subprocess


INTERNAL_REFERENCE = re.compile(
    rb"nvbugs" rb"wb|nvidia\.enterprise\.slack|linear\.app/" rb"nvidia|ai-" rb"dynamo/|\bDIS-" rb"[0-9]{3,}\b",
    re.IGNORECASE,
)


def violations(path: str, content: bytes) -> list[str]:
    # Public vendor names (including nvidia-smi and vendored licenses) are permitted.
    return [f"{path}:{number}: internal reference {match.group().decode('ascii')}"
            for number, line in enumerate(content.splitlines(), 1)
            for match in INTERNAL_REFERENCE.finditer(line)]


def check_tracked_files(root: Path) -> list[str]:
    paths = subprocess.check_output(["git", "ls-files", "-z"], cwd=root).split(b"\0")
    failures = []
    for raw_path in paths:
        if not raw_path:
            continue
        path = raw_path.decode("utf-8", errors="surrogateescape")
        source = root / path
        if source.is_file() and not source.is_symlink():
            failures.extend(violations(path, source.read_bytes()))
    return failures


def main() -> int:
    failures = check_tracked_files(Path(__file__).resolve().parents[1])
    for failure in failures:
        print(failure)
    return bool(failures)


if __name__ == "__main__":
    raise SystemExit(main())
