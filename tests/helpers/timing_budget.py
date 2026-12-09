# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Timing-budget assertions and the bounded rerun that every timing restriction gets.

A test states a timing restriction (a wall-clock cap, a latency or activation budget) with
`assert_timing`. A miss raises `TimingBudgetExceeded`, and the protocol below reruns that test from
fresh function fixtures up to `TIMING_ATTEMPTS` times. A shared host can starve one attempt of CPU
without the product doing any extra work. Every other failure reports at once: only speed gets
another attempt, never behavior, and a test that misses its budget on every attempt still fails.
"""

import warnings

import pytest
from _pytest.runner import runtestprotocol

TIMING_ATTEMPTS = 3


class TimingBudgetExceeded(AssertionError):
    """A measured duration missed the test's timing budget."""


class TimingRetryWarning(pytest.PytestWarning):
    """A test missed its timing budget on an earlier attempt and was rerun."""


def assert_timing(condition, detail=None):
    if not condition:
        raise TimingBudgetExceeded(detail if detail is not None else "timing budget exceeded")


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    report = outcome.get_result()
    # A JSON-safe flag, so the decision survives pytest-xdist's report transport.
    report.yomux_timing_miss = bool(call.excinfo is not None and call.excinfo.errisinstance(TimingBudgetExceeded))


def _restart_test_timeout(item):
    # pytest-timeout arms one timer around the whole protocol; each attempt gets the full budget.
    timeout = item.config.pluginmanager.get_plugin("timeout")
    if timeout is None:
        return
    settings = timeout._get_item_settings(item)
    if settings.timeout and not settings.func_only:
        item.ihook.pytest_timeout_cancel_timer(item=item)
        item.ihook.pytest_timeout_set_timer(item=item, settings=settings)


@pytest.hookimpl(tryfirst=True)
def pytest_runtest_protocol(item, nextitem):
    item.ihook.pytest_runtest_logstart(nodeid=item.nodeid, location=item.location)
    misses = []
    for attempt in range(1, TIMING_ATTEMPTS + 1):
        if attempt > 1:
            _restart_test_timeout(item)
        reports = runtestprotocol(item, nextitem=nextitem, log=False)
        miss = next((report for report in reports if report.when == "call" and report.failed and getattr(report, "yomux_timing_miss", False)), None)
        if miss is None or attempt == TIMING_ATTEMPTS:
            break
        misses.append(f"attempt {attempt}: {miss.longreprtext.strip().splitlines()[-1] if miss.longreprtext.strip() else 'timing budget exceeded'}")
    if misses:
        summary = "\n".join(misses)
        for report in reports:
            if report.when == "call":
                report.sections.append(("timing budget retries", summary))
                report.user_properties.append(("timing_attempts", len(misses) + 1))
        warnings.warn(TimingRetryWarning(f"{item.nodeid} missed its timing budget and was rerun:\n{summary}"))
    for report in reports:
        item.ihook.pytest_runtest_logreport(report=report)
    item.ihook.pytest_runtest_logfinish(nodeid=item.nodeid, location=item.location)
    return True
