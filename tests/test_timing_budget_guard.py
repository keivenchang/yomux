# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Every timing upper bound in the Python suite goes through assert_timing, so it gets its retries."""

import ast
from pathlib import Path
import re

TESTS = Path(__file__).resolve().parent
# A measured duration: elapsed, fooMs, foo_ms, foo_seconds, a latency percentile, or a clock read.
TIMING_NAME = re.compile(r"elapsed|[a-z]Ms\b|_ms\b|_seconds\b|[\"']seconds[\"']|latency|\bp9[59]\b|[a-z]P9[59]\b|attributableMax|HeartbeatGap|monotonic\(|perf_counter\(|duration")
# Bounds that cannot be starved by a busy host, so a retry would only hide a real defect.
NOT_WALL_CLOCK = {
    # A fake clock the test advances itself.
    ("test_local_services_launch.py", "elapsed <= LOCAL_SERVICE_RETIRE_GRACE_SECONDS + harness.poll_seconds"),
    ("test_local_services_launch.py", "elapsed <= 2 * poll"),
    # A ratio between two measurements of the same run, not a limit.
    ("test_local_services_rpc.py", 'latency["total_ms"] < 2 * latency["max_ms"]'),
    # Synthetic resource samples written by the test.
    ("test_resource_ab_compare.py", 'entry["burst_seconds"] <= 30.0'),
    # A served Retry-After header value, not a measured duration.
    ("test_gate_stats.py", "1 <= retry_after_seconds <= 60"),
    # A CSS animation-delay value read from the page, not a measured duration.
    ("test_browser_layout.py", '-duration_seconds <= float(sample["animationDelay"].removesuffix("s")) <= 0'),
}


def _bare_timing_upper_bounds(path):
    source = path.read_text(encoding="utf-8")
    for node in ast.walk(ast.parse(source)):
        if not isinstance(node, ast.Assert):
            continue
        pending = [node.test]
        while pending:
            test = pending.pop()
            if isinstance(test, ast.BoolOp):
                pending.extend(test.values)
                continue
            if not isinstance(test, ast.Compare):
                continue
            operands = [test.left, *test.comparators]
            for left, operator in zip(operands, test.ops):
                if isinstance(operator, (ast.Lt, ast.LtE)) and TIMING_NAME.search(ast.get_source_segment(source, left) or ""):
                    segment = ast.get_source_segment(source, test)
                    if (path.name, segment) not in NOT_WALL_CLOCK:
                        yield f"{path.relative_to(TESTS.parent)}:{node.lineno}: assert {segment}"
                    break


def test_timing_upper_bounds_use_assert_timing():
    offenders = [line for path in sorted(TESTS.rglob("*.py")) for line in _bare_timing_upper_bounds(path)]
    assert not offenders, (
        "a bare timing upper bound gets no retry on a busy host; state it with "
        "tests.helpers.timing_budget.assert_timing:\n" + "\n".join(offenders)
    )
