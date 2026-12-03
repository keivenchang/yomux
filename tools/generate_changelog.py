#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Generate release notes from published version tags and their commit bodies."""

from __future__ import annotations

import argparse
from pathlib import Path
import re
import subprocess


def published_releases(root: Path) -> list[tuple[str, str]]:
    refs = subprocess.check_output(["git", "ls-remote", "--tags", "origin"], cwd=root, text=True)
    releases = {}
    for line in refs.splitlines():
        sha, ref = line.split()
        tag = ref.removeprefix("refs/tags/").removesuffix("^{}")
        if re.fullmatch(r"v\d+\.\d+\.\d+", tag) and (tag not in releases or ref.endswith("^{}")):
            releases[tag] = sha
    return sorted(releases.items(), key=lambda release: tuple(map(int, release[0][1:].split("."))), reverse=True)


def render_changelog(root: Path) -> str:
    sections = ["# Changelog", "Release tags published to origin determine this list. Each entry uses the tagged commit's message."]
    for tag, remote_sha in published_releases(root):
        local_sha = subprocess.check_output(["git", "rev-parse", tag + "^{commit}"], cwd=root, text=True).strip()
        if local_sha != remote_sha:
            raise ValueError(f"local {tag} does not match its published commit")
        message = subprocess.check_output(["git", "show", "-s", "--format=%B", local_sha], cwd=root, text=True).strip()
        sections.extend([f"## {tag}", f"Commit `{local_sha}`.", message])
    return "\n\n".join(sections) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.write_text(render_changelog(Path(__file__).resolve().parents[1]), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
