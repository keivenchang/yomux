# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Timing-budget misses rerun up to three attempts from fresh fixtures; other failures never rerun."""

import os
from pathlib import Path
import subprocess
import sys

import pytest

REPO = Path(__file__).resolve().parents[1]

SAMPLE = '''
from pathlib import Path

import pytest

from tests.helpers.timing_budget import assert_timing

HERE = Path(__file__).parent


def bump(name):
    path = HERE / name
    count = int(path.read_text()) + 1 if path.exists() else 1
    path.write_text(str(count))
    return count


@pytest.fixture
def fresh():
    bump("setups")
    yield
    bump("teardowns")


def test_recovers_on_third_attempt(fresh):
    attempt = bump("recovers")
    assert_timing(attempt >= 3, f"took too long on attempt {attempt}")


def test_always_slow():
    attempt = bump("slow")
    assert_timing(False, f"slow attempt {attempt}")


def test_behavior_failure_is_not_rerun():
    bump("behavior")
    assert 1 == 2, "real bug"
'''


def run_sample(tmp_path, *extra):
    (tmp_path / "test_sample.py").write_text(SAMPLE)
    (tmp_path / "pytest.ini").write_text("[pytest]\n")
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(filter(None, [str(REPO), os.environ.get("PYTHONPATH", "")]))}
    result = subprocess.run(
        [sys.executable, "-m", "pytest", "-p", "tests.helpers.timing_budget", "-p", "no:cacheprovider",
         "-c", str(tmp_path / "pytest.ini"), "--rootdir", str(tmp_path), "-rA", *extra, str(tmp_path / "test_sample.py")],
        cwd=tmp_path, env=env, capture_output=True, text=True, timeout=120,
    )
    counts = {name: int((tmp_path / name).read_text()) for name in ("setups", "teardowns", "recovers", "slow", "behavior")}
    return result, counts


@pytest.mark.parametrize("workers", [[], ["-n", "2"]], ids=["serial", "xdist"])
def test_timing_misses_rerun_three_times_and_other_failures_do_not(tmp_path, workers):
    result, counts = run_sample(tmp_path, *workers)
    output = result.stdout + result.stderr
    assert result.returncode == 1, output
    assert "PASSED" in output and "test_recovers_on_third_attempt" in output, output
    assert counts == {"setups": 3, "teardowns": 3, "recovers": 3, "slow": 3, "behavior": 1}, (counts, output)
    assert "FAILED" in output and "test_always_slow" in output and "slow attempt 3" in output, output
    assert "timing budget retries" in output and "attempt 1: " in output, output
    assert "TimingRetryWarning" in output, output
    assert "test_behavior_failure_is_not_rerun" in output and "real bug" in output, output
