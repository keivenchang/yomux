# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Public vendor references are distinct from internal service links."""

import subprocess

from tools.public_reference_guard import check_tracked_files, violations


def test_public_vendor_reference_is_allowed():
    assert violations("vendor/LICENSE", b"Copyright NVIDIA Corporation\nhttps://github.com/NVIDIA/x\nnvidia-smi") == []


def test_internal_references_are_reported_with_locations():
    for value in (b"nvbugs" + b"wb", b"nvidia.enterprise." + b"slack.com", b"linear.app/" + b"nvidia", b"ai-" + b"dynamo/", b"DIS-" + b"1234"):
        found = violations("example.py", b"public\n" + value)
        assert len(found) == 1
        assert found[0].startswith("example.py:2: internal reference ")


def test_only_tracked_files_are_checked(tmp_path):
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    content = b"DIS-" + b"1234"
    (tmp_path / "tracked.py").write_bytes(content)
    (tmp_path / "untracked.py").write_bytes(content)
    subprocess.run(["git", "add", "tracked.py"], cwd=tmp_path, check=True)
    assert len(check_tracked_files(tmp_path)) == 1
