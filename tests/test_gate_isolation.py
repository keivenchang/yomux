# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""O7 regression-gate guards for writable-root isolation."""

import ast
import copy
import ctypes
import ctypes.util
from http.client import HTTPConnection
import json
import os
from pathlib import Path
from tools.tmux_paths import short_temp_base
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from types import SimpleNamespace

import pytest

from tests.helpers.route_contract import ALL_ROUTES
from tests.helpers.route_contract import RESPONSE_SSE
from tests.helpers.route_contract import RESPONSE_WEBSOCKET
from tools.server_logs import ServerLogRing
from tools.infra.inotify_capacity import UNMEASURED_LIMIT
from tests import gate_harness as gate_harness_module
from tests.browser_helpers import browser_console
from tools import browser_diagnostic_receipts
from tests.browser_helpers import browser_layout
from tests.browser_helpers.browser_layout import _live_runtime_boot_fixture_html
from tools.local_services import registry as local_service_registry
from tools.workspace import workdir as workdir_module
from tools.instance_isolation import GENERATED_PYTHON_CACHE_PREFIX_ENV
from tests.gate_harness import assert_no_surviving_local_service_daemons
from tests.gate_harness import assert_writable_paths_beneath
from tests.gate_harness import bootstrap_writable_paths
from tests.gate_harness import assert_fixture_inotify_returned_to_baseline
from tests.gate_harness import capture_fixture_self_baseline
from tests.gate_harness import capture_resource_ledger
from tests.gate_harness import FIXTURE_INOTIFY_NOT_RETURNED_CODE
from tests.gate_harness import gate_runtime_paths
from tests.gate_harness import local_service_daemons_beneath
from tests.gate_harness import retire_local_service_daemons_beneath
from tests.gate_harness import remove_fixture_runtime_root
from tests.gate_harness import LOCAL_SERVICE_DAEMON_SURVIVED_CODE
from tests.gate_harness import resolved_gate_writable_paths
from tests.gate_harness import stop_fixture_app_runtime
from tests.gate_harness import wait_for_fixture_api_quiescence


def clean_browser_receipt_barrier(*, accepted=0):
    return {
        "epoch": "all",
        "accepted": accepted,
        "pending": 0,
        "retrying": 0,
        "rejected": 0,
        "dropped": 0,
        "quiescent": True,
        "blocking": [],
    }


def normal_browser_receipt_blocker():
    return {
        "key": "fixture:1",
        "epoch": "fixture",
        "eventId": 1,
        "requestId": "r-fixture",
        "source": "/fixture",
        "route": "/fixture",
        "event": "fixture-error",
        "wallTime": "2026-08-06 00:00:00 PDT",
        "deliveryOutcome": "failed",
        "httpStatus": None,
        "status": "pending",
    }


def browser_receipt_barrier_with_blocker(blocker):
    barrier = clean_browser_receipt_barrier()
    barrier[blocker["status"]] = 1
    barrier["quiescent"] = False
    barrier["blocking"] = [blocker]
    return barrier


def storage_failure_browser_receipt_blocker():
    return {
        "key": "__yolomux_receipt_storage_failure__",
        "epoch": "*",
        "eventId": None,
        "requestId": "",
        "source": "/",
        "route": "/",
        "event": "receipt_storage_failure",
        "wallTime": "",
        "deliveryOutcome": "failed",
        "httpStatus": None,
        "status": "dropped",
        "globalBlocker": True,
        "storageFailure": "write_failed",
    }


def overflow_browser_receipt_blocker():
    return {
        "key": "__yolomux_receipt_journal_overflow__",
        "epoch": "*",
        "eventId": None,
        "requestId": "",
        "source": "/",
        "route": "/",
        "event": "receipt_journal_overflow",
        "wallTime": "",
        "deliveryOutcome": "dropped",
        "httpStatus": None,
        "status": "dropped",
        "globalBlocker": True,
        "journalOverflow": True,
        "omitted": 1,
    }


class _RetainedJsLifecycleDriver:
    def execute_script(self, source):
        if "retireBackgroundProducers" in source:
            return {"available": True, "state": {"watchRootsRetired": True}}
        if "return lifecycle ? {diagnosticMode" in source:
            return {"diagnosticMode": "retained-js"}
        assert "return {available: true, diagnosticMode: lifecycle.diagnosticMode}" in source
        return {"available": True, "diagnosticMode": "retained-js"}


@pytest.fixture(autouse=True)
def _route_fixture_retirement_through_legacy_test_drivers(monkeypatch):
    """Keep fixture-lifecycle fakes focused on ordering; atomicity has direct tests below."""

    monkeypatch.setattr(
        gate_harness_module,
        "retire_browser_after_strict_diagnostic_gate",
        lambda driver, **_kwargs: driver.get("about:blank"),
    )


def test_collection_time_writable_roots_stay_beneath_generated_test_root():
    root, writable_paths = bootstrap_writable_paths()
    assert_writable_paths_beneath(root, writable_paths)


@pytest.mark.parametrize("canonical", ["1", ""])
def test_fixture_http_app_owns_service_idle_setting(monkeypatch, canonical):
    monkeypatch.setenv("YOMUX_LOCAL_SERVICE_IDLE_SECONDS", canonical)
    monkeypatch.setenv("YOLOMUX_LOCAL_SERVICE_IDLE_SECONDS", "0.1")
    gate_harness_module.prepare_fixture_http_app(monkeypatch, SimpleNamespace())
    values = gate_harness_module.normalize_yomux_environment(os.environ)
    assert values["YOMUX_LOCAL_SERVICE_IDLE_SECONDS"] == gate_harness_module.GATE_LOCAL_SERVICE_IDLE_SECONDS
    assert values["YOLOMUX_LOCAL_SERVICE_IDLE_SECONDS"] == gate_harness_module.GATE_LOCAL_SERVICE_IDLE_SECONDS




def test_browser_runtime_paths_override_inherited_canonical_roots(monkeypatch, tmp_path):
    for suffix in ("ROOT", "CONFIG_DIR", "STATE_DIR", "RUNTIME_DIR"):
        monkeypatch.setenv("YOMUX_" + suffix, str(tmp_path / "inherited" / suffix))
        monkeypatch.setenv("YOLOMUX_" + suffix, str(tmp_path / "legacy" / suffix))
    paths = browser_layout.isolate_browser_runtime_paths(monkeypatch, tmp_path)
    try:
        for suffix, expected in {
            "ROOT": "",
            "CONFIG_DIR": str(paths.config_dir),
            "STATE_DIR": str(paths.state_dir),
            "RUNTIME_DIR": str(paths.runtime_dir.parent),
        }.items():
            assert os.environ["YOMUX_" + suffix] == expected
            assert os.environ["YOLOMUX_" + suffix] == expected
        resolved = browser_layout.common.runtime_root()
        assert resolved.is_relative_to(paths.runtime_dir.parent)
        assert "inherited" not in resolved.parts
    finally:
        browser_layout.cleanup_isolated_browser_runtime_paths(paths)


def test_gate_runtime_paths_ignore_deep_run_root_for_product_sockets(monkeypatch, tmp_path, request):
    deep_root = tmp_path / ("long-run-root-" + "x" * 96)
    deep_root.mkdir()
    with pytest.raises(browser_layout.common.YomuxRootError, match="too deep for product socket"):
        browser_layout.common.resolve_yomux_roots({"YOMUX_ROOT": str(deep_root)})
    gate_harness_module.patch_isolated_product_environment(
        monkeypatch, {"YOMUX_TEST_ROOT": str(deep_root)},
    )
    paths = request.getfixturevalue("gate_runtime_paths")
    assert not paths.root.is_relative_to(deep_root)
    roots = browser_layout.common.resolve_yomux_roots()
    assert roots.root == paths.root.resolve()
    sockets = browser_layout.common.runtime_socket_candidates(roots)
    assert sockets
    assert all(len(os.fsencode(str(path))) <= browser_layout.common.LOCAL_RPC_SOCKET_PATH_BYTES for path in sockets)
    assert_writable_paths_beneath(paths.root, resolved_gate_writable_paths(paths))


def test_gate_runtime_paths_and_imported_constants_are_fixture_owned(gate_runtime_paths):
    resolved = resolved_gate_writable_paths(gate_runtime_paths)
    assert_writable_paths_beneath(gate_runtime_paths.root, resolved)

    artifact_paths = {
        name: Path(os.environ[name])
        for name in ("PYTHONPYCACHEPREFIX", "PIP_CACHE_DIR", "NPM_CONFIG_CACHE", "COVERAGE_FILE")
    }
    assert_writable_paths_beneath(gate_runtime_paths.root, artifact_paths)
    assert os.environ[GENERATED_PYTHON_CACHE_PREFIX_ENV] == os.environ["PYTHONPYCACHEPREFIX"]

    assert gate_runtime_paths.config_dir.is_dir()
    assert gate_runtime_paths.state_dir.is_dir()
    assert gate_runtime_paths.cache_dir.is_dir()
    assert os.environ["YOLOMUX_CONFIG_DIR"] == str(gate_runtime_paths.config_dir)
    assert os.environ["YOLOMUX_STATE_DIR"] == str(gate_runtime_paths.state_dir)
    assert os.environ["YOLOMUX_CACHE_DIR"] == str(gate_runtime_paths.cache_dir)

    patched_labels = {label for label, _path in gate_runtime_paths.patched_module_paths}
    assert "tools.infra.common.CONFIG_DIR" in patched_labels
    assert "tools.auth.CONFIG_DIR" in patched_labels


def test_gate_browser_boundary_waits_for_preexisting_async_api_work():
    class PendingApiDriver:
        def __init__(self):
            self.states = [
                {"available": True, "diagnosticMode": "retained-js", "pending": ["op-fixture"], "watchDiffPendingOperationIds": [], "batchQueued": 0, "batchPending": 0, "batchOperations": 0, "watchDiffBatchQueued": 0, "watchDiffBatchPending": 0, "watchDiffBatchOperations": 0, "watchDiffBatchOperationIds": [], "activityRefreshing": False, "watchRootsPending": False},
                {"available": True, "diagnosticMode": "retained-js", "pending": [], "watchDiffPendingOperationIds": [], "batchQueued": 0, "batchPending": 0, "batchOperations": 0, "watchDiffBatchQueued": 0, "watchDiffBatchPending": 0, "watchDiffBatchOperations": 0, "watchDiffBatchOperationIds": [], "activityRefreshing": True, "watchRootsPending": False},
                {"available": True, "diagnosticMode": "retained-js", "pending": [], "watchDiffPendingOperationIds": [], "batchQueued": 0, "batchPending": 0, "batchOperations": 0, "watchDiffBatchQueued": 0, "watchDiffBatchPending": 0, "watchDiffBatchOperations": 0, "watchDiffBatchOperationIds": [], "activityRefreshing": False, "watchRootsPending": False},
            ]
            self.receipt_barriers = [
                browser_receipt_barrier_with_blocker(normal_browser_receipt_blocker()),
                clean_browser_receipt_barrier(accepted=1),
            ]

        def execute_script(self, script):
            if "statsWriterFence" in script:
                return True
            return self.states.pop(0)

        def execute_async_script(self, script):
            assert "flushJsDebugCurrentObservations" in script
            pending = self.receipt_barriers.pop(0)
            assert pending["quiescent"] is False
            return self.receipt_barriers.pop(0)

    driver = PendingApiDriver()
    settled = wait_for_fixture_api_quiescence(driver, timeout=1)

    assert settled == {
        "available": True,
        "diagnosticMode": "retained-js",
        "pending": [],
        "watchDiffPendingOperationIds": [],
        "batchQueued": 0,
        "batchPending": 0,
        "batchOperations": 0,
        "watchDiffBatchQueued": 0,
        "watchDiffBatchPending": 0,
        "watchDiffBatchOperations": 0,
        "watchDiffBatchOperationIds": [],
        "activityRefreshing": False,
        "watchRootsPending": False,
        "browserReceiptBarrier": clean_browser_receipt_barrier(accepted=1),
    }
    assert driver.states == []
    assert driver.receipt_barriers == []


def test_gate_browser_boundary_waits_for_a_request_before_its_202_operation_receipt():
    class StartupRequestDriver:
        def __init__(self):
            self.states = [
                {
                    "available": True,
                    "diagnosticMode": "browser-console",
                    "pending": [],
                    "startupActive": 1,
                    "startupQueued": 0,
                },
                {
                    "available": True,
                    "diagnosticMode": "browser-console",
                    "pending": ["op-after-startup-fetch"],
                    "startupActive": 0,
                    "startupQueued": 0,
                },
                {
                    "available": True,
                    "diagnosticMode": "browser-console",
                    "pending": [],
                    "startupActive": 0,
                    "startupQueued": 0,
                },
            ]

        def execute_script(self, _script):
            return self.states.pop(0)

    driver = StartupRequestDriver()
    settled = wait_for_fixture_api_quiescence(driver, timeout=1)

    assert settled["startupActive"] == 0
    assert settled["pending"] == []
    assert driver.states == []


def test_gate_browser_boundary_waits_for_held_watch_root_registration():
    class HeldWatchRootsDriver:
        def __init__(self):
            self.states = [
                {
                    "available": True,
                    "diagnosticMode": "browser-console",
                    "pending": [],
                    "watchRootsPending": True,
                },
                {
                    "available": True,
                    "diagnosticMode": "browser-console",
                    "pending": [],
                    "watchRootsPending": False,
                },
            ]

        def execute_script(self, _script):
            return self.states.pop(0)

    driver = HeldWatchRootsDriver()
    settled = wait_for_fixture_api_quiescence(driver, timeout=1)

    assert settled["watchRootsPending"] is False
    assert driver.states == []


def test_gate_browser_boundary_allows_browser_console_without_watch_root_owner():
    class StatsOnlyDriver:
        def execute_script(self, _script):
            return {
                "available": True,
                "diagnosticMode": "browser-console",
                "pending": [],
            }

    settled = wait_for_fixture_api_quiescence(StatsOnlyDriver(), timeout=1)

    assert settled == {
        "available": True,
        "diagnosticMode": "browser-console",
        "pending": [],
    }


def test_gate_browser_boundary_requires_retained_js_watch_root_owner():
    class MissingWatchRootOwnerDriver:
        def execute_script(self, _script):
            return {
                "available": True,
                "diagnosticMode": "retained-js",
                "pending": [],
            }

    with pytest.raises(AssertionError, match="watch-root state is malformed"):
        wait_for_fixture_api_quiescence(MissingWatchRootOwnerDriver(), timeout=1)


def test_gate_browser_boundary_rejects_missing_full_app_lifecycle_adapter():
    class MissingLifecycleDriver:
        def execute_script(self, _script):
            return {"available": False}

    with pytest.raises(AssertionError, match="fixture lifecycle operation state is unreachable"):
        wait_for_fixture_api_quiescence(MissingLifecycleDriver(), timeout=1)


def test_gate_browser_boundary_timeout_names_the_owned_pending_work():
    class StuckApiDriver:
        def execute_script(self, _script):
            return {
                "available": True,
                "diagnosticMode": "retained-js",
                "pending": ["op-stuck"],
                "watchDiffPendingOperationIds": [],
                "batchQueued": 0,
                "batchPending": 0,
                "batchOperations": 0,
                "watchDiffBatchQueued": 0,
                "watchDiffBatchPending": 0,
                "watchDiffBatchOperations": 0,
                "watchDiffBatchOperationIds": [],
                "activityRefreshing": False,
                "watchRootsPending": False,
                "finderWatchReady": True,
            }

    with pytest.raises(AssertionError, match="fixture API work did not quiesce.*op-stuck"):
        wait_for_fixture_api_quiescence(StuckApiDriver(), timeout=0.01)


# Shared tooling/fixture safety contract; this does not validate Python backend product behavior.
@pytest.mark.shared_tooling
def test_minimal_fixture_finite_work_reaches_gate_retirement_and_cleanup(monkeypatch):
    calls = []
    ring = ServerLogRing(capacity=8)

    class MinimalFixtureDriver:
        current_url = "http://127.0.0.1:43210/stats"

        def __init__(self):
            self.operation_states = [
                {"available": True, "diagnosticMode": "browser-console", "pending": ["1:fetch:/api/stats-snapshot"], "watchRootsPending": False},
                {"available": True, "diagnosticMode": "browser-console", "pending": [], "watchRootsPending": False},
            ]

        def execute_script(self, source):
            if "lifecycle.operationState()" in source:
                calls.append("operation-state")
                return self.operation_states.pop(0)
            if "return {available: true, diagnosticMode: lifecycle.diagnosticMode}" in source:
                return {"available": True, "diagnosticMode": "browser-console"}
            if "return lifecycle ? {diagnosticMode" in source:
                return {"diagnosticMode": "browser-console"}
            raise AssertionError(source)

        def get_log(self, kind):
            assert kind == "browser"
            return []

    driver = MinimalFixtureDriver()

    def gate(current, **options):
        assert current is driver
        calls.append(("gate", options.get("require_js_debug_store")))
        return {"serverLogCursor": ring.payload()}

    def retire(current, **options):
        assert current is driver
        calls.append(("retire", options.get("require_js_debug_store")))

    monkeypatch.setattr(gate_harness_module, "assert_browser_journey_error_free", gate)
    monkeypatch.setattr(gate_harness_module, "retire_browser_after_strict_diagnostic_gate", retire)

    browser_layout.finish_browser_fixture_boundary(
        driver,
        "http://127.0.0.1:43210",
        lambda: calls.append("cleanup"),
        server_log_reader=ring.payload,
    )

    assert calls == [
        "operation-state",
        "operation-state",
        ("gate", False),
        ("retire", False),
        "cleanup",
    ]


def test_browser_visual_profile_uses_explicit_viewport_instead_of_native_window():
    calls = []
    driver = SimpleNamespace(
        get_window_size=lambda: {"width": 500, "height": 700},
        execute_cdp_cmd=lambda method, arguments: calls.append((method, arguments)),
        execute_script=lambda *_args: {"theme": "light", "dpr": 1},
    )
    browser_layout.set_browser_visual_profile(driver, theme="light", viewport=(390, 700))
    assert calls == [("Emulation.setDeviceMetricsOverride", {
        "width": 390, "height": 700, "deviceScaleFactor": 1.0, "mobile": False,
    })]


@pytest.mark.parametrize("viewport", [(0, 700), (390, -1)])
def test_browser_visual_profile_rejects_invalid_viewport(viewport):
    with pytest.raises(ValueError, match="dimensions must be positive"):
        browser_layout.set_browser_visual_profile(SimpleNamespace(), viewport=viewport)


class BrowserLogDriver:
    def __init__(self, entries):
        self.entries = list(entries)

    def get_log(self, kind):
        assert kind == "browser"
        entries, self.entries = self.entries, []
        return entries


def browser_log_entry(level, source, message):
    return {"level": level, "source": source, "message": message, "timestamp": 1}


def test_exact_browser_warning_consumer_accepts_one_anchored_warning():
    expected = browser_log_entry(
        "WARNING",
        "console-api",
        'http://127.0.0.1:7000/static/yomux.js 10:2 "fixture warning" Error: exact correlation\n    at fixture',
    )

    assert browser_console.assert_only_expected_browser_warning(
        BrowserLogDriver((expected,)),
        message="fixture warning",
        correlation="Error: exact correlation",
    ) == expected


@pytest.mark.parametrize("status", [None, 409, 410])
def test_browser_network_errors_require_the_declared_status(status):
    url = "http://127.0.0.1:7000/api/fixture/chat?id=fixture"
    entries = [] if status is None else [browser_log_entry("SEVERE", "network", f"{url} - Failed to load resource: the server responded with a status of {status}")]
    driver = BrowserLogDriver(entries)
    if status == 410:
        assert len(browser_console.assert_only_expected_browser_network_errors(driver, expected={url: 410}, required={url: 1})) == 1
    else:
        with pytest.raises(AssertionError, match="expected browser network errors"):
            browser_console.assert_only_expected_browser_network_errors(driver, expected={url: 410}, required={url: 1})


def test_exact_browser_warning_consumer_rejects_an_additional_severe_failure():
    entries = (
        browser_log_entry(
            "WARNING",
            "console-api",
            'http://127.0.0.1:7000/static/yomux.js 10:2 "fixture warning" Error: exact correlation',
        ),
        browser_log_entry("SEVERE", "network", "http://127.0.0.1:7000/unexpected - Failed to load resource"),
    )

    with pytest.raises(AssertionError, match="matching browser warning"):
        browser_console.assert_only_expected_browser_warning(
            BrowserLogDriver(entries),
            message="fixture warning",
            correlation="Error: exact correlation",
        )


def test_exact_browser_http_error_consumer_rejects_an_unrelated_warning():
    entries = (
        browser_log_entry(
            "SEVERE",
            "network",
            "http://127.0.0.1:7000/api/fixture?item=one - Failed to load resource: the server responded with a status of 409 (Conflict)",
        ),
        browser_log_entry("WARNING", "console-api", 'http://127.0.0.1:7000/ 1:1 "unrelated warning" Object'),
    )

    with pytest.raises(AssertionError, match="matching browser HTTP error"):
        browser_console.assert_only_expected_browser_http_error(
            BrowserLogDriver(entries),
            path="/api/fixture",
            status=409,
            query={"item": "one"},
        )


@pytest.mark.parametrize("batches, succeeds", [
    ([[], [browser_log_entry("INFO", "console-api", "ready")], [browser_log_entry("SEVERE", "network", "http://127.0.0.1/api/fixture?item=one - Failed to load resource: status of 409")]], True),
    ([[browser_log_entry("WARNING", "console-api", "unrelated")], [browser_log_entry("SEVERE", "network", "http://127.0.0.1/api/fixture?item=one - Failed to load resource: status of 409")]], False),
    ([[browser_log_entry("SEVERE", "network", "http://127.0.0.1/api/fixture?item=one - Failed to load resource: status of 409")] * 2], False),
    ([[], []], False),
])
def test_exact_browser_http_error_waits_for_delivery_without_losing_failures(monkeypatch, batches, succeeds):
    class BatchedDriver:
        def __init__(self):
            self.batches = iter(batches)

        def get_log(self, kind):
            assert kind == "browser"
            return next(self.batches, [])

    class ImmediateWait:
        def __init__(self, driver, timeout, poll_frequency):
            self.driver = driver

        def until(self, predicate):
            for _ in batches:
                if predicate(self.driver):
                    return True
            raise browser_console.TimeoutException("fixture exhausted")

    monkeypatch.setattr(browser_console, "WebDriverWait", ImmediateWait)
    driver = BatchedDriver()
    if succeeds:
        assert browser_console.assert_only_expected_browser_http_error(
            driver, path="/api/fixture", status=409, query={"item": "one"},
        )["source"] == "network"
    else:
        with pytest.raises(AssertionError, match="matching browser HTTP error"):
            browser_console.assert_only_expected_browser_http_error(
                driver, path="/api/fixture", status=409, query={"item": "one"},
            )


def test_exact_browser_network_error_consumer_rejects_an_unrelated_warning():
    entries = (
        browser_log_entry(
            "SEVERE",
            "network",
            "https://example.test/image.png - Failed to load resource: net::ERR_NAME_NOT_RESOLVED",
        ),
        browser_log_entry("WARNING", "console-api", 'http://127.0.0.1:7000/ 1:1 "unrelated warning" Object'),
    )

    with pytest.raises(AssertionError, match="matching browser network error"):
        browser_console.assert_only_expected_browser_network_error(
            BrowserLogDriver(entries),
            url="https://example.test/image.png",
            reason="net::ERR_NAME_NOT_RESOLVED",
        )


@pytest.mark.parametrize('unexpected', [
    browser_log_entry('SEVERE', 'network', 'http://127.0.0.1:7000/api/chat/delta - Failed to load resource: net::ERR_NAME_NOT_RESOLVED'),
    browser_log_entry('SEVERE', 'network', 'https://example.test/clicked/other - Failed to load resource: net::ERR_NAME_NOT_RESOLVED'),
    browser_log_entry('SEVERE', 'network', 'https://example.test/clicked - Failed to load resource: net::ERR_CONNECTION_REFUSED'),
    browser_log_entry('WARNING', 'console-api', 'application warning'),
])
def test_cancelled_browser_network_error_consumer_rejects_other_failures(unexpected):
    with pytest.raises(AssertionError, match='matching browser network error'):
        browser_console.assert_only_expected_browser_network_error(
            BrowserLogDriver((unexpected,)), url=('https://example.test/clicked',),
            reason='net::ERR_NAME_NOT_RESOLVED', count=None,
        )


@pytest.mark.parametrize('count', [0, 1, 2])
def test_cancelled_browser_network_error_consumer_records_actual_count(count):
    entry = browser_log_entry('SEVERE', 'network', 'https://example.test/clicked - Failed to load resource: net::ERR_NAME_NOT_RESOLVED')
    assert browser_console.assert_only_expected_browser_network_error(
        BrowserLogDriver((entry,) * count), url=('https://example.test/clicked',),
        reason='net::ERR_NAME_NOT_RESOLVED', count=None,
    ) == (entry,) * count
    if count != 1:
        with pytest.raises(AssertionError, match='matching browser network error'):
            browser_console.assert_only_expected_browser_network_error(
                BrowserLogDriver((entry,) * count), url='https://example.test/clicked', reason='net::ERR_NAME_NOT_RESOLVED',
            )


def test_full_browser_gate_keeps_network_ring_404_fatal():
    class Driver:
        def execute_script(self, source, *_args):
            if "const isArray = Array.isArray(jsDebugEvents)" in source:
                return {
                    "reachable": True,
                    "isArray": True,
                    "events": [],
                    "errors": [],
                    "receiptBarrier": clean_browser_receipt_barrier(),
                }
            if "const state = window.__yomuxBrowserJourneyGate" in source:
                return {"reachable": False, "visitedSurfaces": []}
            if "return [...state.consumedServerLogIds]" in source:
                return []
            raise AssertionError(f"unexpected browser script: {source}")

        def execute_async_script(self, source):
            assert "/api/logs" in source
            return {"reachable": True, "status": 404, "payload": None, "parseError": ""}

        def get_log(self, kind):
            assert kind == "browser"
            return []

    with pytest.raises(AssertionError, match="returned HTTP 404"):
        browser_console.assert_browser_journey_error_free(Driver())


@pytest.mark.parametrize(
    ("label", "barrier"),
    (
        ("partial", {"quiescent": True}),
        ("missing", {key: value for key, value in clean_browser_receipt_barrier().items() if key != "accepted"}),
        ("extra", {**clean_browser_receipt_barrier(), "hidden": 1}),
        ("wrong-type", {**clean_browser_receipt_barrier(), "accepted": True}),
        ("unsafe", {**clean_browser_receipt_barrier(), "accepted": 2**53}),
        ("negative", {**clean_browser_receipt_barrier(), "accepted": -1}),
        ("count-mismatch", {**clean_browser_receipt_barrier(), "pending": 1}),
        (
            "malformed-blocker",
            {**clean_browser_receipt_barrier(), "pending": 1, "quiescent": False, "blocking": [{"status": "pending"}]},
        ),
        ("malformed-epoch", {**clean_browser_receipt_barrier(), "epoch": ""}),
        (
            "false-quiescent",
            {
                **clean_browser_receipt_barrier(),
                "pending": 1,
                "blocking": [{
                    "key": "fixture:1",
                    "epoch": "fixture",
                    "eventId": 1,
                    "requestId": "r-fixture",
                    "source": "/fixture",
                    "route": "/fixture",
                    "event": "error",
                    "wallTime": "2026-08-06 00:00:00 PDT",
                    "deliveryOutcome": "failed",
                    "httpStatus": None,
                    "status": "pending",
                }],
            },
        ),
    ),
)
def test_full_browser_gate_fails_closed_on_malformed_receipt_barrier(label, barrier):
    class Driver:
        def execute_script(self, source, *_args):
            if "const isArray = Array.isArray(jsDebugEvents)" in source:
                return {
                    "reachable": True,
                    "isArray": True,
                    "events": [],
                    "errors": [],
                    "receiptBarrier": barrier,
                }
            if "const state = window.__yomuxBrowserJourneyGate" in source:
                return {"reachable": False, "visitedSurfaces": []}
            if "return [...state.consumedServerLogIds]" in source:
                return []
            raise AssertionError(f"unexpected browser script for {label}: {source}")

        def get_log(self, kind):
            assert kind == "browser"
            return []

    payload = {
        "ok": True,
        "epoch": "fixture-ring",
        "sequence": 0,
        "capacity": 8,
        "logs": [],
        "dropped": {"count": 0, "first_id": None, "last_id": None, "by_level": {}},
    }
    with pytest.raises(AssertionError, match="receipt barrier"):
        browser_console.assert_browser_journey_error_free(Driver(), server_log_reader=lambda: payload)


def test_browser_receipt_acknowledgement_uses_the_strict_barrier_validator():
    class Driver:
        def execute_script(self, source):
            assert "statsWriterFence" in source
            return True

        def execute_async_script(self, source):
            assert "flushJsDebugCurrentObservations" in source
            return {"quiescent": True}

    with pytest.raises(AssertionError, match="receipt barrier"):
        browser_console.acknowledge_browser_diagnostic_receipts(Driver())


def test_browser_receipt_acknowledgement_calls_the_shared_production_owner(monkeypatch):
    receipt = clean_browser_receipt_barrier()
    calls = []

    class Driver:
        def execute_script(self, source):
            assert "statsWriterFence" in source
            return True

        def execute_async_script(self, source):
            assert "flushJsDebugCurrentObservations" in source
            return receipt

    def validate(value):
        calls.append(value)
        return dict(value)

    monkeypatch.setattr(browser_diagnostic_receipts, "validate_browser_receipt_barrier", validate)

    assert browser_console.acknowledge_browser_diagnostic_receipts(Driver()) == receipt
    assert calls == [receipt]


class ExpectedJsDebugFailureDriver:
    def __init__(self, events, *, enrich=None):
        self.events = copy.deepcopy(list(events))
        self.enrich = enrich or (lambda retained: None)

    def execute_script(self, source, *args):
        if "const eventsDefined = typeof jsDebugEvents" in source:
            return {
                "reachable": True,
                "isArray": True,
                "events": copy.deepcopy(self.events),
                "errors": copy.deepcopy(self.events),
                "receiptBarrier": clean_browser_receipt_barrier(accepted=len(self.events)),
            }
        if "statsWriterFence" in source:
            return True
        if "const ids = new Set(arguments[0])" in source:
            event_ids = set(args[0])
            retired = copy.deepcopy([event for event in self.events if event.get("id") in event_ids])
            self.events = [event for event in self.events if event.get("id") not in event_ids]
            return retired
        raise AssertionError(f"unexpected browser script: {source}")

    def execute_async_script(self, source):
        assert "flushJsDebugCurrentObservations" in source
        self.enrich(self.events)
        return clean_browser_receipt_barrier(accepted=len(self.events))


def expected_js_debug_failure(**overrides):
    return {
        "id": 7,
        "type": "api",
        "method": "POST",
        "url": "/api/rename-session",
        "status": 409,
        "ok": False,
        "error": "session already exists",
        **overrides,
    }


@pytest.mark.parametrize(
    "enrichment",
    (
        {"phaseTimings": {"applyRenderMs": 19.1}},
        {"responseBytes": 128},
        {"connectionProtocol": "h2"},
        {
            "responseBytes": 128,
            "connectionProtocol": "http/1.1",
            "phaseTimings": {
                "queueMs": 1.0,
                "connectMs": 2.0,
                "tlsMs": 3.0,
                "ttfbMs": 4.0,
                "downloadMs": 5.0,
                "applyRenderMs": 6.0,
            },
        },
    ),
)
def test_expected_js_debug_failure_retirement_allows_only_product_enrichment(enrichment):
    expected = expected_js_debug_failure()
    driver = ExpectedJsDebugFailureDriver(
        (expected,),
        enrich=lambda events: events[0].update(enrichment),
    )

    retired = browser_console.acknowledge_and_consume_only_expected_js_debug_failures(driver, (expected,))

    assert retired == ({**expected, **enrichment},)
    assert driver.events == []


def test_expected_js_debug_failure_retirement_allows_enrichment_before_initial_recheck():
    expected = expected_js_debug_failure()
    enriched = {**expected, "phaseTimings": {"applyRenderMs": 19.1}}
    driver = ExpectedJsDebugFailureDriver((enriched,))

    retired = browser_console.acknowledge_and_consume_only_expected_js_debug_failures(driver, (expected,))

    assert retired == (enriched,)


@pytest.mark.parametrize(
    "mutate",
    (
        lambda event: event.update(status=500),
        lambda event: event.update(unknownEnrichment="not-owned"),
        lambda event: event["phaseTimings"].update(queueMs=99.0),
        lambda event: event["phaseTimings"].update(otherMs=1.0),
    ),
)
def test_expected_js_debug_failure_retirement_rejects_semantic_mutation_or_unknown_enrichment(mutate):
    expected = expected_js_debug_failure(phaseTimings={"queueMs": 1.0})

    def enrich(events):
        mutate(events[0])

    driver = ExpectedJsDebugFailureDriver((expected,), enrich=enrich)

    with pytest.raises(AssertionError, match="retirement changed"):
        browser_console.acknowledge_and_consume_only_expected_js_debug_failures(driver, (expected,))


@pytest.mark.parametrize("value", (-1, float("inf"), True, "19.1", 86_400_000.1))
def test_expected_js_debug_failure_retirement_rejects_invalid_added_phase_timing(value):
    expected = expected_js_debug_failure()
    driver = ExpectedJsDebugFailureDriver(
        (expected,),
        enrich=lambda events: events[0].update(phaseTimings={"applyRenderMs": value}),
    )

    with pytest.raises(AssertionError, match="retirement changed"):
        browser_console.acknowledge_and_consume_only_expected_js_debug_failures(driver, (expected,))


def test_expected_js_debug_failure_retirement_keeps_added_unexpected_failure_blocking():
    expected = expected_js_debug_failure()

    def enrich(events):
        events.append(expected_js_debug_failure(id=8, url="/api/unexpected"))

    driver = ExpectedJsDebugFailureDriver((expected,), enrich=enrich)

    with pytest.raises(AssertionError, match="unexpected JS debug failures remained"):
        browser_console.acknowledge_and_consume_only_expected_js_debug_failures(driver, (expected,))


@pytest.mark.parametrize(
    "events",
    (
        (expected_js_debug_failure(id="7"),),
        (expected_js_debug_failure(id=7), expected_js_debug_failure(id=7, url="/api/other")),
    ),
)
def test_expected_js_debug_failure_retirement_rejects_noninteger_or_duplicate_ids(events):
    driver = ExpectedJsDebugFailureDriver(events)

    with pytest.raises(AssertionError, match="unique integer IDs"):
        browser_console.acknowledge_and_consume_only_expected_js_debug_failures(driver, events)


@pytest.mark.parametrize(
    "blocker",
    (
        {**normal_browser_receipt_blocker(), "globalBlocker": False},
        {**normal_browser_receipt_blocker(), "storageFailure": "write_failed"},
        {**normal_browser_receipt_blocker(), "journalOverflow": False},
        {**storage_failure_browser_receipt_blocker(), "journalOverflow": False},
        {**overflow_browser_receipt_blocker(), "storageFailure": "write_failed"},
    ),
)
def test_browser_receipt_barrier_rejects_hybrid_blocker_shapes(blocker):
    with pytest.raises(AssertionError, match="receipt barrier"):
        browser_diagnostic_receipts.validate_browser_receipt_barrier(browser_receipt_barrier_with_blocker(blocker))


@pytest.mark.parametrize("status", ([], {}))
@pytest.mark.parametrize("projection", (False, True))
def test_browser_receipt_rejects_unhashable_status_with_typed_diagnostic(status, projection):
    blocker = {**normal_browser_receipt_blocker(), "status": status}
    barrier = browser_receipt_barrier_with_blocker(normal_browser_receipt_blocker())
    if projection:
        value = {"receipts": [blocker], "barrier": barrier}
        validate = browser_diagnostic_receipts.validate_browser_receipt_projection
    else:
        barrier["blocking"] = [blocker]
        value = barrier
        validate = browser_diagnostic_receipts.validate_browser_receipt_barrier
    with pytest.raises(browser_diagnostic_receipts.BrowserReceiptBarrierValidationError):
        validate(value)


@pytest.mark.parametrize(
    ("field", "value"),
    (
        ("key", "other:1"),
        ("epoch", "*"),
        ("eventId", None),
        ("requestId", "r" * 129),
        ("requestId", "bad\nrequest"),
        ("source", ""),
        ("source", "/" + "s" * 240),
        ("route", "bad\x00route"),
        ("event", "bad event"),
        ("event", "e" * 65),
        ("wallTime", "w" * 65),
        ("deliveryOutcome", "bad outcome"),
        ("deliveryOutcome", "d" * 33),
    ),
)
def test_browser_receipt_barrier_rejects_malformed_normal_correlation(field, value):
    blocker = {**normal_browser_receipt_blocker(), field: value}
    with pytest.raises(AssertionError, match="receipt barrier"):
        browser_diagnostic_receipts.validate_browser_receipt_barrier(browser_receipt_barrier_with_blocker(blocker))


@pytest.mark.parametrize(
    "blocker",
    (
        normal_browser_receipt_blocker(),
        storage_failure_browser_receipt_blocker(),
        overflow_browser_receipt_blocker(),
    ),
)
def test_browser_receipt_barrier_accepts_exact_discriminated_blocker_shapes(blocker):
    barrier = browser_receipt_barrier_with_blocker(blocker)
    assert browser_diagnostic_receipts.validate_browser_receipt_barrier(barrier) == barrier


@pytest.mark.parametrize(
    ("mutate", "code"),
    (
        (lambda barrier: barrier.update(pending=2), "blocker_counts"),
        (lambda barrier: barrier.update(quiescent=True), "quiescence"),
        (lambda barrier: barrier.update(accepted=2**53), "counts"),
        (lambda barrier: barrier.update(accepted=2**53 - 1), "count_total"),
        (lambda barrier: barrier.update(epoch="*"), "epoch"),
        (lambda barrier: barrier.update(epoch="selected"), "blocker_epoch"),
        (lambda barrier: barrier["blocking"].append(dict(barrier["blocking"][0])), "duplicate_blocker_key"),
    ),
)
def test_browser_receipt_barrier_rejects_accounting_safe_integer_epoch_and_key_defects(mutate, code):
    barrier = browser_receipt_barrier_with_blocker(normal_browser_receipt_blocker())
    mutate(barrier)

    with pytest.raises(browser_diagnostic_receipts.BrowserReceiptBarrierValidationError) as failure:
        browser_diagnostic_receipts.validate_browser_receipt_barrier(barrier)

    assert failure.value.code == code


def test_browser_receipt_barrier_returns_fresh_plain_copies():
    barrier = browser_receipt_barrier_with_blocker(normal_browser_receipt_blocker())

    validated = browser_diagnostic_receipts.validate_browser_receipt_barrier(barrier)

    assert type(validated) is dict
    assert type(validated["blocking"]) is list
    assert type(validated["blocking"][0]) is dict
    assert validated is not barrier
    assert validated["blocking"] is not barrier["blocking"]
    assert validated["blocking"][0] is not barrier["blocking"][0]


def test_browser_receipt_barrier_errors_do_not_echo_payload_secrets():
    barrier = browser_receipt_barrier_with_blocker(normal_browser_receipt_blocker())
    barrier["blocking"][0]["secret"] = "do-not-echo"

    with pytest.raises(browser_diagnostic_receipts.BrowserReceiptBarrierValidationError) as failure:
        browser_diagnostic_receipts.validate_browser_receipt_barrier(barrier)

    assert "do-not-echo" not in str(failure.value)


@pytest.mark.parametrize(
    ("source", "accepted"),
    (
        ("/" + "😀" * 119 + "a", True),
        ("/" + "😀" * 120, False),
    ),
)
def test_browser_receipt_barrier_counts_utf16_code_units_like_javascript(source, accepted):
    blocker = {**normal_browser_receipt_blocker(), "source": source}
    barrier = browser_receipt_barrier_with_blocker(blocker)
    if accepted:
        assert browser_diagnostic_receipts.validate_browser_receipt_barrier(barrier) == barrier
    else:
        with pytest.raises(browser_diagnostic_receipts.BrowserReceiptBarrierValidationError) as failure:
            browser_diagnostic_receipts.validate_browser_receipt_barrier(barrier)
        assert failure.value.code == "blocker_shape"


def test_browser_receipt_barrier_accepts_lone_surrogates_without_leaking_raw_unicode_errors():
    blocker = {**normal_browser_receipt_blocker(), "source": "/\ud800"}
    barrier = browser_receipt_barrier_with_blocker(blocker)

    assert browser_diagnostic_receipts.validate_browser_receipt_barrier(barrier) == barrier


def test_browser_receipt_barrier_rejects_unsafe_reconstructed_overflow_total():
    pending = normal_browser_receipt_blocker()
    overflow = {**overflow_browser_receipt_blocker(), "omitted": 2**53 - 1}
    barrier = clean_browser_receipt_barrier()
    barrier.update(pending=1, dropped=1, quiescent=False, blocking=[pending, overflow])

    with pytest.raises(browser_diagnostic_receipts.BrowserReceiptBarrierValidationError) as failure:
        browser_diagnostic_receipts.validate_browser_receipt_barrier(barrier)

    assert failure.value.code == "overflow_total"


@pytest.mark.parametrize(
    ("events", "errors", "receipt_barrier", "failure_text"),
    (
        (
            [{"id": 7, "type": "error", "level": "warning", "message": "late browser warning"}],
            [{"id": 7, "type": "error", "level": "warning", "message": "late browser warning"}],
            clean_browser_receipt_barrier(),
            "late browser warning",
        ),
        (
            [],
            [],
            browser_receipt_barrier_with_blocker(normal_browser_receipt_blocker()),
            "fixture-error",
        ),
        (
            [],
            [],
            browser_receipt_barrier_with_blocker(storage_failure_browser_receipt_blocker()),
            "receipt_storage_failure",
        ),
    ),
)
def test_atomic_browser_retirement_snapshots_and_blanks_in_one_task(
    events,
    errors,
    receipt_barrier,
    failure_text,
):
    calls = []

    class Driver:
        retirement_urls = iter(("http://127.0.0.1:43210/app", "about:blank"))

        @property
        def current_url(self):
            calls.append(("url",))
            return next(self.retirement_urls)

        def execute_script(self, source):
            calls.append(("snapshot", source))
            return {
                "jsDebug": {
                    "reachable": True,
                    "isArray": True,
                    "events": events,
                    "errors": errors,
                    "receiptBarrier": receipt_barrier,
                },
                "journey": {"reachable": False, "visitedSurfaces": []},
            }

        def get_log(self, kind):
            assert kind == "browser"
            calls.append(("log", kind))
            return []

    with pytest.raises(AssertionError, match=failure_text):
        browser_console.retire_browser_after_strict_diagnostic_gate(Driver())

    assert [call[0] for call in calls] == ["snapshot", "url", "url", "log"]
    script = calls[0][1]
    assert script.index("jsDebugCurrentObservationReceiptBarrier()") < script.index(
        "window.location.replace('about:blank')"
    )
    assert script.index("captureBrowserRetirementDiagnostics()") < script.index(
        "removeDirtyFileNavigationGuardForRetirement()"
    ) < script.index("window.location.replace('about:blank')")


def test_clean_browser_baseline_snapshot_and_retirement_use_one_browser_task():
    calls = []
    event = {"id": 18, "type": "api", "level": "info", "message": "clean startup"}

    class Driver:
        def execute_async_script(self, source):
            calls.append("paint")
            assert "requestAnimationFrame" in source
            return True

        def execute_script(self, source):
            calls.append("atomic")
            assert "const snapshot = Array.from(jsDebugEvents" in source
            assert "jsDebugFailureEvents()" in source
            assert "jsDebugEvents.splice(index, 1)" in source
            return {"failures": [], "retired": [event]}

    assert browser_console.retire_only_nonfailure_js_debug_events(Driver()) == (event,)
    assert calls == ["paint", "atomic"]


def test_browser_gate_uses_strict_in_process_ring_reader_without_opening_http_logs():
    class Driver:
        ring_requests = 0

        def execute_script(self, source, *_args):
            if "const isArray = Array.isArray(jsDebugEvents)" in source:
                return {
                    "reachable": True,
                    "isArray": True,
                    "events": [],
                    "errors": [],
                    "receiptBarrier": clean_browser_receipt_barrier(),
                }
            if "return [...state.consumedServerLogIds]" in source:
                return []
            if "const state = window.__yomuxBrowserJourneyGate" in source:
                return {"reachable": False, "visitedSurfaces": []}
            raise AssertionError(f"unexpected browser script: {source}")

        def execute_async_script(self, source):
            assert "/api/logs" in source
            self.ring_requests += 1
            return {"reachable": True, "status": 403, "payload": None, "parseError": ""}

        def get_log(self, kind):
            assert kind == "browser"
            return []

    payload = {
        "ok": True,
        "epoch": "browser-fixture-ring",
        "sequence": 1,
        "capacity": 8,
        "logs": [{
            "id": 1,
            "level": "warning",
            "source": "browser-fixture",
            "category": "server",
            "message": "browser fixture retained ring warning",
        }],
        "dropped": {"count": 0, "first_id": None, "last_id": None, "by_level": {}},
    }
    driver = Driver()
    with pytest.raises(AssertionError, match="browser fixture retained ring warning"):
        browser_console.assert_browser_journey_error_free(
            driver,
            server_log_reader=lambda: payload,
        )
    assert driver.ring_requests == 0

    with pytest.raises(AssertionError, match="returned HTTP 403"):
        browser_console.assert_browser_journey_error_free(driver)
    assert driver.ring_requests == 1


# Shared tooling/fixture safety contract; this does not validate Python backend product behavior.
@pytest.mark.shared_tooling
def test_full_browser_gate_scopes_shared_ring_to_server_epoch_sequence_boundary():
    ring = ServerLogRing(capacity=8)

    class Driver:
        def __init__(self):
            self.server_log_epoch = None
            self.consumed_server_log_ids = []

        def execute_script(self, source, *_args):
            if "const isArray = Array.isArray(jsDebugEvents)" in source:
                return {
                    "reachable": True,
                    "isArray": True,
                    "events": [],
                    "errors": [],
                    "receiptBarrier": clean_browser_receipt_barrier(),
                }
            if "const existing = window.__yomuxBrowserJourneyGate" in source:
                return {"malformed": False, "visitedSurfaces": []}
            if "for (const id of arguments[1])" in source:
                epoch, event_ids = _args
                if self.server_log_epoch != epoch:
                    return False
                self.consumed_server_log_ids.extend(
                    event_id for event_id in event_ids if event_id not in self.consumed_server_log_ids
                )
                return True
            if "return [...state.consumedServerLogIds]" in source:
                epoch = _args[0]
                if self.server_log_epoch != epoch:
                    self.server_log_epoch = epoch
                    self.consumed_server_log_ids.clear()
                return list(self.consumed_server_log_ids)
            if "const state = window.__yomuxBrowserJourneyGate" in source:
                return {"reachable": False, "visitedSurfaces": []}
            raise AssertionError(f"unexpected browser script: {source}")

        def execute_async_script(self, source):
            assert "/api/logs" in source
            return {"reachable": True, "status": 200, "payload": ring.payload(), "parseError": ""}

        def get_log(self, kind):
            assert kind == "browser"
            return []

    expected = {
        "level": "warning",
        "source": "peer-server",
        "category": "server",
        "message": "warning predating this fixture server",
    }
    ring.emit(expected["level"], expected["source"], expected["message"])
    driver = Driver()
    retired = browser_console.consume_only_expected_server_log_errors(driver, (expected,))
    assert [entry["message"] for entry in retired] == [expected["message"]]
    boundary = ring.payload()
    ring.emit("info", "fixture-server", "fixture server started")

    clean = browser_console.assert_browser_journey_error_free(
        driver,
        server_log_reader=ring.payload,
        server_log_boundary=boundary,
    )
    assert clean["serverLogEntryCount"] == 1
    assert clean["serverLogErrors"] == []

    ring.emit("warning", "fixture-server", "warning after this fixture server started")
    with pytest.raises(AssertionError, match="warning after this fixture server started"):
        browser_console.assert_browser_journey_error_free(
            driver,
            server_log_reader=ring.payload,
            server_log_boundary=boundary,
        )


@pytest.mark.parametrize(
    ("method_name", "path"),
    (
        ("do_GET", "/api/ping"),
        ("do_GET", "/fixture-unknown"),
        ("do_POST", "/api/watch/roots"),
        ("do_HEAD", "/"),
    ),
)
def test_fixture_finite_http_methods_finish_before_app_runtime_stops(monkeypatch, method_name, path):
    handler_started = threading.Event()
    release_handler = threading.Event()
    handler_finished = threading.Event()
    shutdown_called = threading.Event()
    calls = []
    stop_errors = []

    class Handler:
        close_connection = False

        def run_finite_request(self):
            handler_started.set()
            release_handler.wait()
            handler_finished.set()

        def do_GET(self):
            self.run_finite_request()

        def do_POST(self):
            self.run_finite_request()

        def do_HEAD(self):
            self.run_finite_request()

    class Server:
        RequestHandlerClass = Handler

        def shutdown(self):
            calls.append("shutdown")
            shutdown_called.set()

        def server_close(self):
            calls.append("server-close")

    class ServerThread:
        def join(self, timeout):
            calls.append(("acceptor-join", timeout))

        def is_alive(self):
            return False

    server = Server()
    gate_harness_module.track_fixture_http_requests(server)
    handler = server.RequestHandlerClass()
    handler.path = path
    request_thread = threading.Thread(target=vars(type(handler))[method_name], args=(handler,), daemon=True)
    request_thread.start()
    assert handler_started.wait(timeout=1)

    def stop_app(_app, *, label):
        assert label == "finite fixture handler"
        assert handler_finished.is_set()
        calls.append("stop-app")

    def stop_server():
        try:
            gate_harness_module.stop_fixture_http_app(
                object(),
                server,
                ServerThread(),
                label="finite fixture handler",
            )
        except BaseException as error:
            stop_errors.append(error)

    monkeypatch.setattr(gate_harness_module, "stop_fixture_app_runtime", stop_app)
    stop_thread = threading.Thread(target=stop_server, daemon=True)
    stop_thread.start()
    assert shutdown_called.wait(timeout=1)
    assert "stop-app" not in calls
    release_handler.set()
    request_thread.join(timeout=1)
    stop_thread.join(timeout=1)

    assert not request_thread.is_alive()
    assert not stop_thread.is_alive()
    assert stop_errors == []
    assert calls == ["shutdown", "stop-app", "server-close", ("acceptor-join", 3)]


def test_fixture_active_finite_paths_fail_closed_before_app_runtime_stops(monkeypatch):
    handler_started = threading.Event()
    release_handler = threading.Event()
    calls = []

    class Handler:
        path = "/api/ping"
        close_connection = False

        def do_GET(self):
            handler_started.set()
            release_handler.wait()

        def do_POST(self):
            return None

        def do_HEAD(self):
            return None

    class Server:
        RequestHandlerClass = Handler

        def shutdown(self):
            calls.append("shutdown")

        def server_close(self):
            calls.append("server-close")

    class ServerThread:
        def join(self, timeout):
            calls.append(("acceptor-join", timeout))

        def is_alive(self):
            return False

    server = Server()
    gate_harness_module.track_fixture_http_requests(server)
    handler = server.RequestHandlerClass()
    request_thread = threading.Thread(target=handler.do_GET, daemon=True)
    request_thread.start()
    assert handler_started.wait(timeout=1)

    wait_for_quiescence = gate_harness_module.wait_for_fixture_http_quiescence
    monkeypatch.setattr(
        gate_harness_module,
        "wait_for_fixture_http_quiescence",
        lambda current_server: wait_for_quiescence(current_server, timeout=0),
    )
    monkeypatch.setattr(
        gate_harness_module,
        "stop_fixture_app_runtime",
        lambda _app, *, label: calls.append(("stop-app", label)),
    )

    try:
        with pytest.raises(AssertionError, match=r"retained 1 active finite request.*GET /api/ping"):
            gate_harness_module.stop_fixture_http_app(
                object(),
                server,
                ServerThread(),
                label="active fixture handler",
            )
        assert calls == [
            "shutdown",
            ("stop-app", "active fixture handler"),
            "server-close",
            ("acceptor-join", 3),
        ]
    finally:
        release_handler.set()
        request_thread.join(timeout=1)

    assert not request_thread.is_alive()


@pytest.mark.parametrize(
    ("method_name", "path"),
    (
        ("do_GET", "/api/ping"),
        ("do_POST", "/api/watch/roots"),
        ("do_HEAD", "/"),
    ),
)
def test_fixture_finite_http_handler_entering_after_seal_is_refused_and_reported(
    monkeypatch,
    method_name,
    path,
):
    app_called = threading.Event()
    late_handler = None
    calls = []

    class Handler:
        close_connection = False

        def do_GET(self):
            app_called.set()

        def do_POST(self):
            app_called.set()

        def do_HEAD(self):
            app_called.set()

    class Server:
        RequestHandlerClass = Handler

        def shutdown(self):
            nonlocal late_handler
            calls.append("shutdown")
            late_handler = self.RequestHandlerClass()
            late_handler.path = path
            thread = threading.Thread(target=getattr(late_handler, method_name), daemon=True)
            thread.start()
            thread.join(timeout=1)
            assert not thread.is_alive()

        def server_close(self):
            calls.append("server-close")

    class ServerThread:
        def join(self, timeout):
            calls.append(("acceptor-join", timeout))

        def is_alive(self):
            return False

    server = Server()
    gate_harness_module.track_fixture_http_requests(server)
    monkeypatch.setattr(
        gate_harness_module,
        "stop_fixture_app_runtime",
        lambda _app, *, label: calls.append(("stop-app", label)),
    )

    http_method = method_name.removeprefix("do_")
    with pytest.raises(AssertionError, match=rf"late finite request.*{http_method} {path}"):
        gate_harness_module.stop_fixture_http_app(
            object(),
            server,
            ServerThread(),
            label="late fixture handler",
        )

    assert not app_called.is_set()
    assert late_handler is not None and late_handler.close_connection is True
    assert calls == [
        "shutdown",
        ("stop-app", "late fixture handler"),
        "server-close",
        ("acceptor-join", 3),
    ]


def test_fixture_keep_alive_connection_thread_is_not_part_of_finite_request_wait(monkeypatch):
    request_finished = threading.Event()
    release_connection = threading.Event()
    calls = []

    class Handler:
        path = "/api/ping"
        close_connection = False

        def do_GET(self):
            return None

        def do_POST(self):
            return None

        def do_HEAD(self):
            return None

    class Server:
        RequestHandlerClass = Handler

        def shutdown(self):
            calls.append("shutdown")

        def server_close(self):
            calls.append("server-close")

    class ServerThread:
        def join(self, timeout):
            calls.append(("acceptor-join", timeout))

        def is_alive(self):
            return False

    server = Server()
    gate_harness_module.track_fixture_http_requests(server)
    handler = server.RequestHandlerClass()

    def keep_alive_connection():
        handler.do_GET()
        request_finished.set()
        release_connection.wait()

    connection_thread = threading.Thread(target=keep_alive_connection, daemon=True)
    connection_thread.start()
    assert request_finished.wait(timeout=1)
    monkeypatch.setattr(
        gate_harness_module,
        "stop_fixture_app_runtime",
        lambda _app, *, label: calls.append(("stop-app", label)),
    )
    gate_harness_module.stop_fixture_http_app(
        object(),
        server,
        ServerThread(),
        label="keep-alive fixture handler",
    )

    assert connection_thread.is_alive()
    assert calls == [
        "shutdown",
        ("stop-app", "keep-alive fixture handler"),
        "server-close",
        ("acceptor-join", 3),
    ]
    release_connection.set()
    connection_thread.join(timeout=1)
    assert not connection_thread.is_alive()


def test_fixture_connection_retirement_wakes_idle_keep_alive_owner():
    class Handler:
        def do_GET(self):
            return None

        def do_POST(self):
            return None

        def do_HEAD(self):
            return None

    class Server:
        RequestHandlerClass = Handler

    server = Server()
    gate_harness_module.track_fixture_http_requests(server)
    activity = server._fixture_http_request_activity
    server_connection, client_connection = socket.socketpair()
    owner_started = threading.Event()

    def own_connection():
        with server_connection.makefile("rb", buffering=0) as reader:
            with activity.condition:
                activity.connections.add(server_connection)
                activity.condition.notify_all()
            owner_started.set()
            try:
                assert reader.read(1) == b""
            finally:
                server_connection.close()
                with activity.condition:
                    activity.connections.discard(server_connection)
                    activity.condition.notify_all()

    owner = threading.Thread(target=own_connection, daemon=True)
    owner.start()
    assert owner_started.wait(timeout=1)
    try:
        gate_harness_module.retire_fixture_http_connections(server, timeout=1)
        owner.join(timeout=1)
        assert not owner.is_alive()
        assert client_connection.recv(1) == b""
    finally:
        client_connection.close()


def test_http_port_reserve_reuses_time_wait_from_reusable_server_owner():
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    port = listener.getsockname()[1]
    client = socket.create_connection(("127.0.0.1", port))
    server_connection, _client_address = listener.accept()
    server_connection.shutdown(socket.SHUT_RDWR)
    server_connection.close()
    assert client.recv(1) == b""
    client.close()
    listener.close()

    non_reusable = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        with pytest.raises(OSError):
            non_reusable.bind(("127.0.0.1", port))
    finally:
        non_reusable.close()

    lease = gate_harness_module.HttpPortLease.reserve(ports=(port,))
    try:
        assert lease.port == port
        assert lease.reserved
    finally:
        lease.release()


def test_http_port_reserve_refuses_an_active_listener_even_with_reuse_enabled():
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    port = listener.getsockname()[1]
    try:
        with pytest.raises(OSError, match="no requested HTTP port could be reserved"):
            gate_harness_module.HttpPortLease.reserve(ports=(port,))
    finally:
        listener.close()


def test_fixture_connection_is_owned_before_handler_setup_starts():
    handler_release = threading.Event()
    handler_started = threading.Event()
    handler_threads = []

    class Handler:
        def do_GET(self):
            return None

        def do_POST(self):
            return None

        def do_HEAD(self):
            return None

    class Server:
        RequestHandlerClass = Handler

        def process_request(self, request_socket, _client_address):
            def paused_before_setup():
                handler_started.set()
                handler_release.wait()
                self.shutdown_request(request_socket)

            thread = threading.Thread(target=paused_before_setup, daemon=True)
            thread.start()
            handler_threads.append(thread)

        def shutdown_request(self, request_socket):
            request_socket.close()

    server = Server()
    gate_harness_module.track_fixture_http_requests(server)
    server_connection, client_connection = socket.socketpair()
    server.process_request(server_connection, ("fixture", 1))
    assert handler_started.wait(timeout=1)
    assert server_connection in server._fixture_http_request_activity.connections

    retirement_errors = []

    def retire():
        try:
            gate_harness_module.retire_fixture_http_connections(server, timeout=1)
        except BaseException as error:
            retirement_errors.append(error)

    retirement = threading.Thread(target=retire, daemon=True)
    retirement.start()
    try:
        assert client_connection.recv(1) == b""
        handler_release.set()
        retirement.join(timeout=1)
        assert not retirement.is_alive()
        assert retirement_errors == []
        assert server._fixture_http_request_activity.connections == set()
    finally:
        handler_release.set()
        client_connection.close()
        for thread in handler_threads:
            thread.join(timeout=1)


def test_preseal_accepted_connection_entering_after_seal_is_refused_without_false_late_request():
    app_called = threading.Event()

    class Handler:
        def do_GET(self):
            app_called.set()

        def do_POST(self):
            app_called.set()

        def do_HEAD(self):
            app_called.set()

    class Server:
        RequestHandlerClass = Handler

        def process_request(self, _request_socket, _client_address):
            return None

        def shutdown_request(self, request_socket):
            request_socket.close()

    server = Server()
    gate_harness_module.track_fixture_http_requests(server)
    server_connection, client_connection = socket.socketpair()
    try:
        server.process_request(server_connection, ("fixture", 1))
        gate_harness_module.seal_fixture_http_requests(server)
        handler = server.RequestHandlerClass()
        handler.path = "/api/client-events"
        handler.connection = server_connection
        handler.close_connection = False

        handler.do_GET()

        assert not app_called.is_set()
        assert handler.close_connection is True
        assert server._fixture_http_request_activity.late_request_paths == []
        gate_harness_module.wait_for_fixture_http_quiescence(server, timeout=1)
        server.shutdown_request(server_connection)
    finally:
        client_connection.close()


def test_fixture_connection_retirement_waits_for_handler_exit_after_socket_close():
    close_observed = threading.Event()
    reader_ready = threading.Event()
    handler_release = threading.Event()
    handler_threads = []

    class Handler:
        def do_GET(self):
            return None

        def do_POST(self):
            return None

        def do_HEAD(self):
            return None

    class Server:
        RequestHandlerClass = Handler

        def process_request(self, request_socket, client_address):
            def run_handler():
                try:
                    self.finish_request(request_socket, client_address)
                finally:
                    self.shutdown_request(request_socket)

            thread = threading.Thread(target=run_handler, daemon=True)
            thread.start()
            handler_threads.append(thread)

        def finish_request(self, request_socket, _client_address):
            # A real HTTP handler owns a stream until it exits, even after socket.close().
            with request_socket.makefile("rb", buffering=0) as reader:
                reader_ready.set()
                assert reader.read(1) == b""
                close_observed.set()
                handler_release.wait()

        def shutdown_request(self, request_socket):
            request_socket.close()

    server = Server()
    gate_harness_module.track_fixture_http_requests(server)
    server_connection, client_connection = socket.socketpair()
    server.process_request(server_connection, ("fixture", 1))
    retirement_errors = []

    def retire():
        try:
            gate_harness_module.retire_fixture_http_connections(server, timeout=0.1)
        except BaseException as error:
            retirement_errors.append(error)

    retirement = threading.Thread(target=retire, daemon=True)
    try:
        assert reader_ready.wait(timeout=1)
        retirement.start()
        assert close_observed.wait(timeout=1)
        retirement.join(timeout=1)
        assert not retirement.is_alive()
        assert len(retirement_errors) == 1
        assert "retained 1 accepted connection" in str(retirement_errors[0])
        assert handler_threads[0].is_alive()
    finally:
        handler_release.set()
        client_connection.close()
        for thread in handler_threads:
            thread.join(timeout=1)
    assert server._fixture_http_request_activity.connections == set()
    assert not handler_threads[0].is_alive()


@pytest.mark.shared_tooling
def test_fixture_persistent_route_protocols_are_not_counted_as_finite_requests():
    called = []

    class Handler:
        close_connection = False

        def do_GET(self):
            called.append(self.path)

        def do_POST(self):
            called.append(self.path)

        def do_HEAD(self):
            called.append(self.path)

    class Server:
        RequestHandlerClass = Handler

    server = Server()
    gate_harness_module.track_fixture_http_requests(server)
    activity = server._fixture_http_request_activity
    persistent_routes = [
        route
        for route in ALL_ROUTES
        if route.protocol in {RESPONSE_SSE, RESPONSE_WEBSOCKET}
    ]

    assert persistent_routes
    persistent_paths = [route.path.replace("*", "fixture") for route in persistent_routes]
    for route in persistent_routes:
        handler = server.RequestHandlerClass()
        handler.path = route.path.replace("*", "fixture")
        vars(type(handler))[f"do_{route.method}"](handler)
        assert activity.active_finite == 0
        assert activity.active_paths == {}

    assert called == persistent_paths

    gate_harness_module.seal_fixture_http_requests(server)
    called.clear()
    late_handlers = []
    for route in persistent_routes:
        handler = server.RequestHandlerClass()
        handler.path = route.path.replace("*", "fixture")
        late_handlers.append(handler)
        vars(type(handler))[f"do_{route.method}"](handler)

    assert called == []
    assert all(handler.close_connection is True for handler in late_handlers)
    assert activity.late_request_paths == [
        f"{route.method} {path}"
        for route, path in zip(persistent_routes, persistent_paths, strict=True)
    ]


def test_fixture_request_tracker_wraps_inherited_handler_methods():
    calls = []

    class ParentHandler:
        def do_GET(self):
            calls.append(self.path)

        def do_POST(self):
            calls.append(self.path)

        def do_HEAD(self):
            calls.append(self.path)

    class Handler(ParentHandler):
        pass

    class Server:
        RequestHandlerClass = Handler

    server = Server()
    gate_harness_module.track_fixture_http_requests(server)
    handler = server.RequestHandlerClass()
    handler.path = "/api/ping"
    handler.do_GET()

    assert calls == ["/api/ping"]


@pytest.mark.shared_tooling
def test_browser_fixture_closes_every_persistent_route_before_finite_teardown(monkeypatch):
    persistent_routes = [
        route
        for route in ALL_ROUTES
        if route.protocol in {RESPONSE_SSE, RESPONSE_WEBSOCKET}
    ]
    persistent_paths = [route.path.replace("*", "fixture") for route in persistent_routes]
    release_transports = threading.Event()
    started = {path: threading.Event() for path in persistent_paths}
    finished = {path: threading.Event() for path in persistent_paths}
    calls = []

    class Handler:
        close_connection = False

        def do_GET(self):
            started[self.path].set()
            release_transports.wait()
            finished[self.path].set()

        def do_POST(self):
            raise AssertionError("the route registry currently owns no persistent POST route")

        def do_HEAD(self):
            raise AssertionError("HEAD must remain finite")

    class Server:
        RequestHandlerClass = Handler
        server_address = ("127.0.0.1", 43210)
        app = object()

        def shutdown(self):
            calls.append("shutdown")

        def server_close(self):
            calls.append("server-close")

    class ServerThread:
        def join(self, timeout):
            calls.append(("acceptor-join", timeout))

        def is_alive(self):
            return False

    class FixtureBrowser(_RetainedJsLifecycleDriver):
        current_url = "http://127.0.0.1:43210/persistent"

        def get(self, url):
            calls.append(("navigate", url))
            release_transports.set()

        def get_log(self, kind):
            assert kind == "browser"
            return []

    server = Server()
    gate_harness_module.track_fixture_http_requests(server)
    handler_threads = []
    for path in persistent_paths:
        handler = server.RequestHandlerClass()
        handler.path = path
        thread = threading.Thread(target=handler.do_GET, daemon=True)
        thread.start()
        handler_threads.append(thread)
    assert persistent_paths
    assert all(event.wait(timeout=1) for event in started.values())
    assert server._fixture_http_request_activity.active_finite == 0

    monkeypatch.setattr(
        gate_harness_module,
        "wait_for_fixture_api_quiescence",
        lambda _browser: calls.append("quiesce") or {"diagnosticMode": "retained-js"},
    )
    monkeypatch.setattr(
        gate_harness_module,
        "assert_browser_journey_error_free",
        lambda _browser: calls.append("gate"),
    )

    def stop_app(_app, *, label):
        assert label == "persistent fixture handler"
        assert all(event.wait(timeout=1) for event in finished.values())
        calls.append("stop-app")

    monkeypatch.setattr(gate_harness_module, "stop_fixture_app_runtime", stop_app)
    browser_layout.finish_browser_fixture_boundary(
        FixtureBrowser(),
        "http://127.0.0.1:43210",
        lambda: gate_harness_module.stop_fixture_http_app(
            server.app,
            server,
            ServerThread(),
            label="persistent fixture handler",
        ),
    )

    for thread in handler_threads:
        thread.join(timeout=1)
        assert not thread.is_alive()
    assert calls == [
        "quiesce",
        "gate",
        ("navigate", "about:blank"),
        "shutdown",
        "stop-app",
        "server-close",
        ("acceptor-join", 3),
    ]


def test_browser_fixture_gate_failure_disconnects_before_app_cleanup_and_preserves_the_gate(monkeypatch):
    calls = []
    gate_failure = AssertionError("retained browser journey failure")

    class FixtureBrowser(_RetainedJsLifecycleDriver):
        current_url = "http://127.0.0.1:43210/predecessor"

        def get(self, url):
            calls.append(("navigate", url))

        def get_log(self, kind):
            assert kind == "browser"
            return []

    class FixtureServer:
        server_address = ("127.0.0.1", 43210)
        app = object()

    browser = FixtureBrowser()
    server = FixtureServer()
    thread = object()

    def fail_gate(current):
        calls.append(("gate", current))
        raise gate_failure

    monkeypatch.setattr(
        gate_harness_module,
        "wait_for_fixture_api_quiescence",
        lambda current: calls.append(("quiesce", current)) or {"diagnosticMode": "retained-js"},
    )
    monkeypatch.setattr(gate_harness_module, "assert_browser_journey_error_free", fail_gate)
    monkeypatch.setattr(
        browser_layout,
        "stop_fixture_http_app",
        lambda app, current_server, current_thread, *, label: calls.append(
            ("stop", app, current_server, current_thread, label)
        ),
    )

    with pytest.raises(AssertionError) as caught:
        browser_layout.stop_browser_server(server, thread, browser=browser)

    assert caught.value is gate_failure
    assert calls == [
        ("quiesce", browser),
        ("gate", browser),
        ("navigate", "about:blank"),
        ("stop", server.app, server, thread, "isolated browser"),
    ]


# Shared tooling/fixture safety contract; this does not validate Python backend product behavior.
@pytest.mark.shared_tooling
def test_browser_fixture_finish_reads_ring_before_stop_and_rejects_late_warning(monkeypatch):
    calls = []
    ring = ServerLogRing(capacity=8)

    class FixtureBrowser(_RetainedJsLifecycleDriver):
        current_url = "http://127.0.0.1:43210/live"

        def get(self, url):
            calls.append(("navigate", url))

        def get_log(self, kind):
            assert kind == "browser"
            return []

    monkeypatch.setattr(
        gate_harness_module,
        "wait_for_fixture_api_quiescence",
        lambda _browser: calls.append("quiesce") or {"diagnosticMode": "retained-js"},
    )
    monkeypatch.setattr(
        gate_harness_module,
        "assert_browser_journey_error_free",
        lambda _browser, **_kwargs: calls.append("full-gate"),
    )

    def cleanup():
        calls.append("stop")
        ring.emit("warning", "fixture-cleanup", "warning emitted while fixture owners stopped")

    with pytest.raises(AssertionError, match="warning emitted while fixture owners stopped"):
        browser_layout.finish_browser_fixture_boundary(
            FixtureBrowser(),
            "http://127.0.0.1:43210",
            cleanup,
            server_log_reader=ring.payload,
        )

    assert calls == ["quiesce", "full-gate", ("navigate", "about:blank"), "stop"]


def test_browser_fixture_finish_retires_page_before_settling_delayed_app_work(monkeypatch):
    calls = []
    settlement_started = threading.Event()
    release_settlement = threading.Event()

    class FixtureBrowser(_RetainedJsLifecycleDriver):
        current_url = "http://127.0.0.1:43210/live"

        def get(self, url):
            calls.append(("navigate", url))

        def get_log(self, kind):
            assert kind == "browser"
            return []

    monkeypatch.setattr(
        gate_harness_module,
        "wait_for_fixture_api_quiescence",
        lambda _browser: calls.append("browser-quiescent") or {"diagnosticMode": "retained-js"},
    )
    monkeypatch.setattr(
        gate_harness_module,
        "assert_browser_journey_error_free",
        lambda _browser, **_kwargs: calls.append("strict-evidence"),
    )

    def settle_app():
        calls.append("settlement-started")
        settlement_started.set()
        assert release_settlement.wait(timeout=1)
        calls.append("settlement-complete")

    worker = threading.Thread(
        target=browser_layout.finish_browser_fixture_boundary,
        args=(FixtureBrowser(), "http://127.0.0.1:43210", lambda: calls.append("cleanup")),
        kwargs={"settle_app": settle_app},
    )
    worker.start()
    assert settlement_started.wait(timeout=1)
    assert calls[:3] == [
        "browser-quiescent",
        "strict-evidence",
        ("navigate", "about:blank"),
    ]
    release_settlement.set()
    worker.join(timeout=1)
    assert not worker.is_alive()
    assert calls == [
        "browser-quiescent",
        "strict-evidence",
        ("navigate", "about:blank"),
        "settlement-started",
        "settlement-complete",
        "cleanup",
    ]


def test_fixture_evidence_settlement_joins_watcher_then_session_files_then_batchd():
    calls = []
    watcher_stop = threading.Event()

    def watcher_worker():
        watcher_stop.wait()
        calls.append("tmux-signal-joined")

    watcher_thread = threading.Thread(target=watcher_worker)
    watcher_thread.start()

    class SessionFilesService:
        def wait_for_idle(self, timeout):
            calls.append(("session-files", timeout))
            return True

    class FixtureApp:
        def __init__(self):
            self.tmux_signal_event_watcher = SimpleNamespace(thread=watcher_thread)
            self.session_files_service = SessionFilesService()
            self.queued_delivery_ledger = SimpleNamespace()

        def stop_client_event_watcher(self):
            calls.append("client-event-watcher")
            watcher_stop.set()

        def wait_for_batchd_operations_terminal(self, timeout):
            calls.append(("batchd-operations", timeout))

    gate_harness_module.settle_fixture_app_evidence_boundary(
        FixtureApp(),
        label="fixture evidence",
    )

    assert calls == [
        "client-event-watcher",
        "tmux-signal-joined",
        ("session-files", 3),
        (
            "batchd-operations",
            gate_harness_module.FIXTURE_ACCEPTED_OPERATION_SETTLE_TIMEOUT_SECONDS,
        ),
    ]


def test_browser_fixture_finish_rejects_warning_between_full_gate_and_pre_stop_snapshot(monkeypatch):
    clean = {
        "ok": True,
        "epoch": "fixture-ring",
        "sequence": 0,
        "capacity": 8,
        "logs": [],
        "dropped": {"count": 0, "first_id": None, "last_id": None, "by_level": {}},
    }
    warning = {
        **clean,
        "sequence": 1,
        "logs": [{
            "id": 1,
            "level": "warning",
            "source": "fixture-server",
            "category": "server",
            "message": "warning after full gate before pre-stop snapshot",
        }],
    }
    reads = iter((clean, warning, warning))

    class FixtureBrowser(_RetainedJsLifecycleDriver):
        current_url = "http://127.0.0.1:43210/app"

        def get(self, url):
            assert url == "about:blank"

        def get_log(self, kind):
            assert kind == "browser"
            return []

    monkeypatch.setattr(
        gate_harness_module,
        "wait_for_fixture_api_quiescence",
        lambda _browser: {"diagnosticMode": "retained-js"},
    )

    def gate(_browser, **options):
        payload = options["server_log_reader"]()
        return {"serverLogCursor": payload}

    monkeypatch.setattr(gate_harness_module, "assert_browser_journey_error_free", gate)
    with pytest.raises(AssertionError, match="warning after full gate before pre-stop snapshot"):
        browser_layout.finish_browser_fixture_boundary(
            FixtureBrowser(),
            "http://127.0.0.1:43210",
            lambda: None,
            server_log_reader=lambda: next(reads),
        )


def test_browser_fixture_finish_rejects_browser_warning_at_atomic_retirement(monkeypatch):
    calls = []
    late_warning = AssertionError("browser warning after full gate before retirement")

    class FixtureBrowser(_RetainedJsLifecycleDriver):
        current_url = "http://127.0.0.1:43210/app"

        def get(self, url):
            calls.append(("legacy-navigate", url))

        def get_log(self, kind):
            assert kind == "browser"
            return []

    monkeypatch.setattr(
        gate_harness_module,
        "wait_for_fixture_api_quiescence",
        lambda _browser: calls.append("quiesce") or {"diagnosticMode": "retained-js"},
    )
    monkeypatch.setattr(
        gate_harness_module,
        "assert_browser_journey_error_free",
        lambda _browser, **_kwargs: calls.append("full-gate"),
    )

    def retire(_browser):
        calls.append("atomic-retirement")
        raise late_warning

    monkeypatch.setattr(
        gate_harness_module,
        "retire_browser_after_strict_diagnostic_gate",
        retire,
        raising=False,
    )

    with pytest.raises(AssertionError) as raised:
        browser_layout.finish_browser_fixture_boundary(
            FixtureBrowser(),
            "http://127.0.0.1:43210",
            lambda: calls.append("stop"),
        )

    assert raised.value is late_warning
    assert calls == ["quiesce", "full-gate", "atomic-retirement", "stop"]


# Shared tooling/fixture safety contract; this does not validate Python backend product behavior.
@pytest.mark.shared_tooling
def test_browser_fixture_finish_gates_and_blanks_every_owned_driver(monkeypatch):
    calls = []
    viewer_failure = AssertionError("viewer retained JS failure")
    ring = ServerLogRing(capacity=8)

    class FixtureBrowser(_RetainedJsLifecycleDriver):
        def __init__(self, name):
            self.name = name
            self.current_url = f"http://127.0.0.1:43210/{name}"

        def get(self, url):
            calls.append(("navigate", self.name, url))

        def get_log(self, kind):
            assert kind == "browser"
            return []

    host = FixtureBrowser("host")
    viewer = FixtureBrowser("viewer")
    monkeypatch.setattr(
        gate_harness_module,
        "wait_for_fixture_api_quiescence",
        lambda current: calls.append(("quiesce", current.name)) or {"diagnosticMode": "retained-js"},
    )

    def gate(current, **_kwargs):
        calls.append(("gate", current.name))
        if current is viewer:
            raise viewer_failure

    monkeypatch.setattr(gate_harness_module, "assert_browser_journey_error_free", gate)

    with pytest.raises(AssertionError) as raised:
        browser_layout.finish_browser_fixture_boundary(
            (host, viewer),
            "http://127.0.0.1:43210",
            lambda: calls.append("stop"),
            server_log_reader=ring.payload,
        )

    assert raised.value is viewer_failure
    assert calls == [
        ("quiesce", "host"),
        ("quiesce", "viewer"),
        ("gate", "host"),
        ("gate", "viewer"),
        ("navigate", "host", "about:blank"),
        ("navigate", "viewer", "about:blank"),
        "stop",
    ]


# Shared tooling/fixture safety contract; this does not validate Python backend product behavior.
@pytest.mark.shared_tooling
def test_browser_fixture_finish_uses_process_ring_and_never_fetches_for_off_origin_browser():
    ring = ServerLogRing(capacity=8)
    boundary = ring.payload()
    ring.emit("warning", "fixture-server", "fixture teardown retained process warning")

    class FixtureViewer:
        current_url = "http://127.0.0.1:43210/external/fixture#t=secret"
        ring_requests = 0

        def execute_script(self, source, *_args):
            if "return lifecycle ? {diagnosticMode" in source:
                return {"diagnosticMode": "retained-js"}
            if "const isArray = Array.isArray(jsDebugEvents)" in source:
                return {
                    "reachable": True,
                    "isArray": True,
                    "events": [],
                    "errors": [],
                    "receiptBarrier": clean_browser_receipt_barrier(),
                }
            if "return [...state.consumedServerLogIds]" in source:
                return []
            if "const state = window.__yomuxBrowserJourneyGate" in source:
                return {"reachable": False, "visitedSurfaces": []}
            raise AssertionError(f"unexpected browser script: {source}")

        def execute_async_script(self, source):
            assert "/api/logs" in source
            self.ring_requests += 1
            return {"reachable": True, "status": 403, "payload": None, "parseError": ""}

        def get_log(self, kind):
            assert kind == "browser"
            return []

        def get(self, url):
            assert url == "about:blank"

    viewer = FixtureViewer()
    stopped = []
    with pytest.raises(AssertionError, match="fixture teardown retained process warning"):
        browser_layout.finish_browser_fixture_boundary(
            viewer,
            "http://127.0.0.1:43210",
            lambda: stopped.append(True),
            server_log_reader=ring.payload,
            server_log_boundary=boundary,
            wait_for_api_quiescence=False,
        )
    assert viewer.ring_requests == 0
    assert stopped == [True]


def test_browser_fixture_origin_ownership_requires_exact_port(monkeypatch):
    calls = []

    class BrowserOnDifferentPort:
        current_url = "http://127.0.0.1:43210/app"

        def get(self, url):
            calls.append(("navigate", url))

    monkeypatch.setattr(
        gate_harness_module,
        "assert_browser_journey_error_free",
        lambda *_args, **_kwargs: pytest.fail("different-port browser must not be gated"),
    )
    browser_layout.finish_browser_fixture_boundary(
        BrowserOnDifferentPort(),
        "http://127.0.0.1:4321",
        lambda: calls.append("stop"),
    )
    assert calls == ["stop"]


# Shared tooling/fixture safety contract; this does not validate Python backend product behavior.
@pytest.mark.shared_tooling
def test_browser_fixture_start_boundary_warning_is_aggregated_with_exact_origin_failure():
    ring = ServerLogRing(capacity=8)
    boundary = ring.payload()
    ring.emit("warning", "fixture-regression", "start-boundary warning survives off-origin browser")

    class BrowserOutsideFixtureOrigin:
        current_url = "data:text/html,off-origin"

    with pytest.raises(AssertionError, match="exact live origin") as caught:
        browser_layout.finish_browser_fixture_boundary(
            BrowserOutsideFixtureOrigin(),
            "http://127.0.0.1:43210",
            lambda: None,
            server_log_reader=ring.payload,
            server_log_boundary=boundary,
            require_owned_browsers=True,
        )

    assert caught.value.__cause__ is not None
    assert "start-boundary warning survives off-origin browser" in str(caught.value.__cause__)


def test_stop_browser_server_rejects_singular_and_plural_browser_inputs_after_cleanup(monkeypatch):
    cleaned = []

    class Server:
        server_address = ("127.0.0.1", 43210)
        app = object()

    def finish(_browsers, _base_url, cleanup, **_kwargs):
        cleanup()

    monkeypatch.setattr(browser_layout, "finish_browser_fixture_boundary", finish)
    monkeypatch.setattr(
        browser_layout,
        "stop_fixture_http_app",
        lambda app, server, thread, *, label: cleaned.append((app, server, thread, label)),
    )
    with pytest.raises(ValueError, match="either browser or browsers"):
        browser_layout.stop_browser_server(
            Server(),
            object(),
            browser=object(),
            browsers=(object(),),
        )
    assert len(cleaned) == 1
    assert cleaned[0][0] is Server.app
    assert cleaned[0][3] == "isolated browser"






def test_stateful_journey_stop_preserves_gate_failure_when_port_reacquire_fails(monkeypatch):
    gate_failure = AssertionError("fixture gate failure")
    reacquire_failure = OSError("port became unavailable")
    journey = object.__new__(gate_harness_module.FixtureStatefulJourney)
    journey.app = object()
    journey.server = object()
    journey.thread = object()
    journey.server_log_boundary = {"epoch": "fixture"}
    journey.port = 43210
    journey.request = SimpleNamespace(node=SimpleNamespace(funcargs={"browser": None}))
    journey.port_lease = SimpleNamespace(reacquire=lambda: (_ for _ in ()).throw(reacquire_failure))

    monkeypatch.setattr(
        gate_harness_module,
        "finish_browser_fixture_boundary",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(gate_failure),
    )

    with pytest.raises(AssertionError) as caught:
        journey.stop()

    assert caught.value is gate_failure
    assert caught.value.__cause__ is reacquire_failure


def test_stateful_journey_start_rolls_back_background_scheduler_failure_and_reacquires_port(monkeypatch):
    calls = []

    class App:
        def start_background_scheduler(self, **_kwargs):
            raise RuntimeError("injected background scheduler failure")

        def stop_client_event_watcher(self):
            calls.append("client-watcher")

        def stop_batchd_operation_service(self):
            calls.append("batchd-operations")

        def stop_background_scheduler(self):
            calls.append("background-scheduler")

        def stop_auto_approve_all(self):
            calls.append("auto-approve")

    class Server:
        def __init__(self, *_args):
            pass

        def server_close(self):
            calls.append("server-close")

    journey = object.__new__(gate_harness_module.FixtureStatefulJourney)
    journey.request = SimpleNamespace()
    journey.monkeypatch = monkeypatch
    journey.tmux = SimpleNamespace(sessions=("fixture",))
    journey.port_lease = SimpleNamespace(
        release=lambda: calls.append("release"),
        reacquire=lambda: calls.append("reacquire"),
    )
    journey.port = 43210
    journey.app = None
    journey.server = None
    journey.thread = None
    journey.server_log_boundary = None
    journey.starts = 0

    journey.create_fixture_app = lambda _sessions: App()
    monkeypatch.setattr(gate_harness_module, "FixtureHTTPServer", Server)
    monkeypatch.setattr(gate_harness_module, "track_fixture_http_requests", lambda _server: None)
    monkeypatch.setattr(gate_harness_module, "prepare_fixture_http_app", lambda *_args: None)

    with pytest.raises(RuntimeError, match="injected background scheduler failure"):
        journey.start()

    assert calls == [
        "release", "client-watcher", "batchd-operations", "background-scheduler", "auto-approve", "server-close", "reacquire",
    ]
    assert journey.app is None and journey.server is None and journey.thread is None


def test_gate_server_start_rolls_back_thread_creation_failure_and_reacquires_port(monkeypatch):
    calls = []

    class App:
        def __init__(self):
            # The shared fixture scheduler-lease seam: setup pins this exact client and teardown's
            # demote releases it, so the rollback path can prove exactly-once release of the pin.
            self.job_client = gate_harness_module.RecordingSchedulerClient()

        def stop_client_event_watcher(self):
            calls.append("client-watcher")

        def stop_batchd_operation_service(self):
            calls.append("batchd-operations")

        def stop_background_scheduler(self):
            # Production's ``stop_background_scheduler`` releases the batchd scheduler lease here; the
            # fake models that release so the rollback teardown cannot leak the pinned lease.
            self.job_client.stop_for_scheduler()
            calls.append("background-scheduler")

        def stop_auto_approve_all(self):
            # ``stop_auto_approve_all`` also calls ``stop_for_scheduler`` in production; the fake
            # models that second, idempotent call so the test proves it does NOT double-release.
            self.job_client.stop_for_scheduler()
            calls.append("auto-approve")

    class Server:
        def __init__(self, *_args):
            pass

        def server_close(self):
            calls.append("server-close")

        def serve_forever(self):
            raise AssertionError("thread construction must fail first")

    class FailingThread:
        def __init__(self, **_kwargs):
            raise RuntimeError("injected thread construction failure")

    port_lease = SimpleNamespace(
        address=("127.0.0.1", 43210),
        release=lambda: calls.append("release"),
        reacquire=lambda: calls.append("reacquire"),
    )
    created_apps = []
    monkeypatch.setattr(gate_harness_module, "FixtureHTTPServer", Server)
    monkeypatch.setattr(gate_harness_module, "track_fixture_http_requests", lambda _server: None)
    monkeypatch.setattr(gate_harness_module, "prepare_fixture_http_app", lambda *_args: None)
    harness_threading = SimpleNamespace(**vars(threading))
    harness_threading.Thread = FailingThread
    monkeypatch.setattr(gate_harness_module, "threading", harness_threading)
    foreign_finished = threading.Event()
    foreign_thread = threading.Thread(target=foreign_finished.set)
    foreign_thread.start()
    foreign_thread.join(timeout=2.0)
    assert foreign_finished.is_set() is True
    assert foreign_thread.is_alive() is False

    def make_app(_sessions):
        app = App()
        created_apps.append(app)
        return app

    generator = gate_harness_module.serve_fixture_lifecycle(
        SimpleNamespace(node=SimpleNamespace(funcargs={})),
        monkeypatch,
        make_app,
        SimpleNamespace(),
        port_lease,
        SimpleNamespace(sessions=("fixture",)),
    )
    with pytest.raises(RuntimeError, match="injected thread construction failure"):
        next(generator)

    assert calls == [
        "release", "client-watcher", "batchd-operations", "background-scheduler", "auto-approve", "server-close", "reacquire",
    ]
    # The pin was taken before the thread-construction failure, and the rollback released it
    # exactly once -- no leaked lease, no double release -- even though two teardown owners each
    # call the idempotent release.
    [app] = created_apps
    assert app.job_client.start_for_scheduler_calls == 1
    assert app.job_client.stop_for_scheduler_calls == 2
    assert app.job_client.releases == 1
    assert app.job_client.holds_scheduler_lease is False


def test_browser_fixture_ring_rejects_changed_logs_without_sequence_increment(monkeypatch):
    calls = []
    clean = {
        "ok": True,
        "epoch": "fixture-ring",
        "sequence": 1,
        "capacity": 8,
        "logs": [{
            "id": 1,
            "level": "info",
            "source": "fixture-server",
            "category": "server",
            "message": "clean sequence one",
        }],
        "dropped": {"count": 0, "first_id": None, "last_id": None, "by_level": {}},
    }
    changed = {
        **clean,
        "logs": [{
            "id": 1,
            "level": "warning",
            "source": "fixture-cleanup",
            "category": "server",
            "message": "warning reused sequence one",
        }],
    }
    reads = iter((clean, clean, changed))

    class FixtureBrowser(_RetainedJsLifecycleDriver):
        current_url = "http://127.0.0.1:43210/app"

        def get(self, url):
            calls.append(("navigate", url))

        def get_log(self, kind):
            assert kind == "browser"
            return []

    monkeypatch.setattr(
        gate_harness_module,
        "wait_for_fixture_api_quiescence",
        lambda _browser: calls.append("quiesce") or {"diagnosticMode": "retained-js"},
    )
    monkeypatch.setattr(
        gate_harness_module,
        "assert_browser_journey_error_free",
        lambda _browser, **options: options["server_log_reader"](),
    )
    with pytest.raises(AssertionError, match="without advancing sequence"):
        browser_layout.finish_browser_fixture_boundary(
            FixtureBrowser(),
            "http://127.0.0.1:43210",
            lambda: calls.append("stop"),
            server_log_reader=lambda: next(reads),
        )
    assert calls == ["quiesce", ("navigate", "about:blank"), "stop"]


def test_browser_fixture_ring_rejects_mutated_retained_entry_when_sequence_advances(monkeypatch):
    clean = {
        "ok": True,
        "epoch": "fixture-ring",
        "sequence": 1,
        "capacity": 8,
        "logs": [{
            "id": 1,
            "level": "info",
            "source": "fixture-server",
            "category": "server",
            "message": "immutable retained entry",
        }],
        "dropped": {"count": 0, "first_id": None, "last_id": None, "by_level": {}},
    }
    mutated = {
        **clean,
        "sequence": 2,
        "logs": [
            {
                "id": 1,
                "level": "warning",
                "source": "fixture-server",
                "category": "server",
                "message": "mutated retained entry",
            },
            {
                "id": 2,
                "level": "info",
                "source": "fixture-server",
                "category": "server",
                "message": "new retained entry",
            },
        ],
    }
    reads = iter((clean, clean, mutated))

    class FixtureBrowser(_RetainedJsLifecycleDriver):
        current_url = "http://127.0.0.1:43210/app"

        def get(self, url):
            assert url == "about:blank"

        def get_log(self, kind):
            assert kind == "browser"
            return []

    monkeypatch.setattr(
        gate_harness_module,
        "wait_for_fixture_api_quiescence",
        lambda _browser: {"diagnosticMode": "retained-js"},
    )

    def gate(_browser, **options):
        payload = options["server_log_reader"]()
        return {"serverLogCursor": payload}

    monkeypatch.setattr(gate_harness_module, "assert_browser_journey_error_free", gate)
    with pytest.raises(AssertionError, match="mutated retained entry"):
        browser_layout.finish_browser_fixture_boundary(
            FixtureBrowser(),
            "http://127.0.0.1:43210",
            lambda: None,
            server_log_reader=lambda: next(reads),
        )


@pytest.mark.parametrize(
    "payload",
    (
        {
            "ok": True,
            "epoch": "ring",
            "sequence": 2,
            "capacity": 1,
            "logs": [{"id": 1}, {"id": 2}],
            "dropped": {"count": 0, "first_id": None, "last_id": None, "by_level": {}},
        },
        {
            "ok": True,
            "epoch": "ring",
            "sequence": 2,
            "capacity": 4,
            "logs": [{"id": 2}, {"id": 2}],
            "dropped": {"count": 0, "first_id": None, "last_id": None, "by_level": {}},
        },
        {
            "ok": True,
            "epoch": "ring",
            "sequence": 2,
            "capacity": 4,
            "logs": [{"id": 3}],
            "dropped": {"count": 0, "first_id": None, "last_id": None, "by_level": {}},
        },
        {
            "ok": True,
            "epoch": "ring",
            "sequence": 4,
            "capacity": 4,
            "logs": [{"id": 4}],
            "dropped": {"count": 2, "first_id": 1, "last_id": 3, "by_level": {"warning": 1}},
        },
        {
            "ok": True,
            "epoch": "ring",
            "sequence": 3,
            "capacity": 4,
            "logs": [{"id": 1}, {"id": 3}],
            "dropped": {"count": 0, "first_id": None, "last_id": None, "by_level": {}},
        },
    ),
)
def test_server_ring_validator_rejects_malformed_continuity(payload):
    with pytest.raises(AssertionError, match="continuity"):
        browser_console.validate_server_log_ring_payload(payload)


def test_fixture_stops_accepted_batchd_operations_before_demoting_local_services():
    calls = []

    class FixtureApp:
        def __init__(self):
            self.queued_delivery_ledger = SimpleNamespace()

        def stop_client_event_watcher(self):
            calls.append("client-watcher")

        def wait_for_batchd_operations_terminal(self, timeout):
            assert timeout == gate_harness_module.FIXTURE_ACCEPTED_OPERATION_SETTLE_TIMEOUT_SECONDS
            calls.append("batchd-operations-terminal")

        def stop_batchd_operation_service(self):
            calls.append("batchd-operations")

        def stop_background_scheduler(self):
            calls.append("background-demotion")

        def stop_auto_approve_all(self):
            self.stop_batchd_operation_service()
            calls.append("auto-approve")

    stop_fixture_app_runtime(FixtureApp(), label="fixture accepted-operation ordering")

    assert calls.index("batchd-operations-terminal") < calls.index("batchd-operations")
    assert calls.index("batchd-operations") < calls.index("background-demotion")


def test_fixture_joins_metadata_product_worker_after_retiring_local_services():
    stop_event = threading.Event()
    worker_finished = threading.Event()

    def metadata_product_worker():
        stop_event.wait()
        worker_finished.set()

    worker = threading.Thread(target=metadata_product_worker, name="fixture-metadata-product")
    worker.start()

    class MetadataWarmRecord:
        pass

    record = MetadataWarmRecord()
    record.stop_event = stop_event
    record.worker = worker

    class FixtureApp:
        def __init__(self):
            self.metadata_warm_lock = threading.Lock()
            self.metadata_warm_record = record

        def stop_client_event_watcher(self):
            pass

        def stop_batchd_operation_service(self):
            assert not worker_finished.is_set()

        def stop_background_scheduler(self):
            # The worker runs in batchd. It must stay joinable while batchd and its
            # local services retire, then be joined before fixture teardown returns.
            assert not worker_finished.is_set()

        def stop_auto_approve_all(self):
            pass

    try:
        stop_fixture_app_runtime(FixtureApp(), label="fixture metadata-product ordering")
    finally:
        stop_event.set()
        worker.join(timeout=1)

    assert not worker.is_alive()
    assert worker_finished.is_set()


def _fixture_spawn_ownership(pid, *members):
    identities = members or ((pid, pid + 1000),)
    return SimpleNamespace(
        leader_pid=pid,
        process_group=pid,
        session_id=pid,
        generation_marker=f"{pid:032x}",
        member_identities=tuple((member_pid, f"proc:{start_time}") for member_pid, start_time in identities),
    )


def _fixture_process_table(pid, *members):
    identities = members or ((pid, pid + 1000),)
    return {
        member_pid: SimpleNamespace(
            pgid=pid,
            session_id=pid,
            start_time=start_time,
            start_identity=f"proc:{start_time}",
            command="python fixture-local-service",
            spawn_generation=f"{pid:032x}",
        )
        for member_pid, start_time in identities
    }


def test_fixture_app_writers_stop_before_single_pass_root_removal(tmp_path, monkeypatch):
    root = tmp_path / "owned-runtime"
    root.mkdir()
    release_writer = threading.Event()
    writer_finished = threading.Event()

    def late_write():
        release_writer.wait()
        (root / "last-owned-write").write_text("complete", encoding="utf-8")
        writer_finished.set()

    writer = threading.Thread(target=late_write, name="fixture-late-writer", daemon=True)
    writer.start()

    class FixtureProcess:
        pid = 43211

        def poll(self):
            return 0 if writer_finished.is_set() else None

        def wait(self, timeout):
            writer.join(timeout=timeout)
            assert not writer.is_alive()
            return 0

    class FixtureRegistry:
        def __init__(self):
            self.process = FixtureProcess()
            self.spawn_ownership = _fixture_spawn_ownership(self.process.pid)

        def _reap_exited_child(self, process):
            assert process is self.process
            assert writer_finished.is_set()
            self.process = None

    class FixtureClient:
        def __init__(self):
            self.registry = FixtureRegistry()

    class FixtureApp:
        def __init__(self):
            self.status_client = FixtureClient()

        def stop_client_event_watcher(self):
            pass

        def stop_batchd_operation_service(self):
            pass

        def stop_background_scheduler(self):
            pass

        def stop_auto_approve_all(self):
            pass

    monkeypatch.setattr(gate_harness_module.os, "getpgid", lambda pid: pid)
    monkeypatch.setattr(gate_harness_module, "bounded_process_table", lambda: _fixture_process_table(43211))

    def stop_group(_process_group, signal_number):
        if signal_number == 0:
            if writer_finished.is_set():
                raise ProcessLookupError
            return
        assert signal_number == gate_harness_module.signal.SIGTERM
        release_writer.set()

    monkeypatch.setattr(gate_harness_module.os, "killpg", stop_group)

    stop_fixture_app_runtime(FixtureApp(), label="fixture isolation regression")
    shutil.rmtree(root)

    assert not root.exists()


def test_fixture_runtime_seals_local_service_demand_before_late_producer_can_replace_generation(monkeypatch):
    initial_ownership = _fixture_spawn_ownership(43209)
    replacement_ownership = _fixture_spawn_ownership(43219)
    stopped_ownership = []

    class FixtureRegistry:
        def __init__(self):
            self.process = SimpleNamespace(pid=initial_ownership.leader_pid)
            self.spawn_ownership = initial_ownership
            self.starts_sealed = False

        def seal_starts(self):
            self.starts_sealed = True

        def ensure_started(self):
            if self.starts_sealed:
                return False
            self.spawn_ownership = replacement_ownership
            self.process = SimpleNamespace(pid=replacement_ownership.leader_pid)
            return True

        def refresh_spawn_ownership(self):
            return self.spawn_ownership

    registry = FixtureRegistry()

    class FixtureApp:
        def __init__(self):
            self.job_client = SimpleNamespace(registry=registry)

        def stop_client_event_watcher(self):
            pass

        def stop_batchd_operation_service(self):
            pass

        def stop_background_scheduler(self):
            assert registry.ensure_started() is False

        def stop_auto_approve_all(self):
            pass

    def stop_service(owner, *, label):
        assert label == "fixture late local-service demand"
        stopped_ownership.append(owner.ownership)
        assert owner.ownership == initial_ownership
        assert registry.spawn_ownership == initial_ownership

    monkeypatch.setattr(gate_harness_module, "stop_fixture_local_service_process", stop_service)

    stop_fixture_app_runtime(FixtureApp(), label="fixture late local-service demand")

    assert registry.starts_sealed is True
    assert stopped_ownership == [initial_ownership]


def test_fixture_runtime_seals_every_sibling_local_service_registry_before_demoting():
    class FixtureRegistry:
        process = None
        spawn_ownership = None

        def __init__(self):
            self.starts_sealed = False

        def seal_starts(self):
            self.starts_sealed = True

    registries = [FixtureRegistry() for _index in range(6)]

    class FixtureApp:
        def __init__(self):
            self.approval_client = SimpleNamespace(registry=registries[0])
            self.job_client = SimpleNamespace(registry=registries[1])
            self.search_indexer = SimpleNamespace(registry=registries[2])
            self.status_client = SimpleNamespace(registry=registries[3])
            self.watch_client = SimpleNamespace(registry=registries[4])
            self.stats_current_client = SimpleNamespace(
                _transport=SimpleNamespace(registry=registries[5])
            )

        def stop_client_event_watcher(self):
            pass

        def stop_batchd_operation_service(self):
            pass

        def stop_background_scheduler(self):
            assert all(registry.starts_sealed for registry in registries)

        def stop_auto_approve_all(self):
            pass

    stop_fixture_app_runtime(FixtureApp(), label="fixture sibling local-service seal")

    assert all(registry.starts_sealed for registry in registries)


def test_fixture_stops_whole_owned_local_service_group_before_waiting(monkeypatch):
    state = {"group_stopped": False, "leader_terminated": False, "signals": []}

    class FixtureProcess:
        pid = 43210
        args = ["python3", "-m", "yomux_lib.batchd", "--serve"]

        def poll(self):
            return -15 if state["group_stopped"] else None

        def terminate(self):
            state["leader_terminated"] = True

        def wait(self, timeout):
            if not state["group_stopped"]:
                raise gate_harness_module.subprocess.TimeoutExpired(self.args, timeout)
            return -15

    class FixtureRegistry:
        def __init__(self):
            self.process = FixtureProcess()
            self.spawn_ownership = _fixture_spawn_ownership(self.process.pid)

        def _reap_exited_child(self, process):
            assert process is self.process
            assert state["group_stopped"]
            self.process = None

    class FixtureApp:
        def __init__(self):
            self.job_client = SimpleNamespace(registry=FixtureRegistry())

        def stop_client_event_watcher(self):
            pass

        def stop_batchd_operation_service(self):
            pass

        def stop_background_scheduler(self):
            pass

        def stop_auto_approve_all(self):
            pass

    monkeypatch.setattr(gate_harness_module.os, "getpgid", lambda pid: pid)
    monkeypatch.setattr(gate_harness_module, "bounded_process_table", lambda: _fixture_process_table(43210))

    def stop_group(process_group, signal_number):
        if signal_number == 0:
            if state["group_stopped"]:
                raise ProcessLookupError(process_group)
            return
        state["signals"].append((process_group, signal_number))
        state["group_stopped"] = True

    monkeypatch.setattr(gate_harness_module.os, "killpg", stop_group)

    stop_fixture_app_runtime(FixtureApp(), label="fixture local-service group")

    assert state["signals"] == [(43210, gate_harness_module.signal.SIGTERM)]
    assert state["leader_terminated"] is False


def test_fixture_runtime_keeps_each_processless_registry_owner(monkeypatch):
    first_registry = SimpleNamespace(process=None, spawn_ownership=_fixture_spawn_ownership(43220))
    second_registry = SimpleNamespace(process=None, spawn_ownership=_fixture_spawn_ownership(43221))
    stopped = []

    class FixtureApp:
        def __init__(self):
            self.job_client = SimpleNamespace(registry=first_registry)
            self.status_client = SimpleNamespace(registry=second_registry)

        def stop_client_event_watcher(self):
            pass

        def stop_batchd_operation_service(self):
            pass

        def stop_background_scheduler(self):
            pass

        def stop_auto_approve_all(self):
            pass

    monkeypatch.setattr(
        gate_harness_module,
        "stop_fixture_local_service_process",
        lambda owner, **_kwargs: stopped.append(owner.registry),
    )

    stop_fixture_app_runtime(FixtureApp(), label="fixture processless registries")

    assert stopped == [first_registry, second_registry]


def test_fixture_stops_retained_service_group_after_its_leader_already_exited(monkeypatch):
    state = {"group_exists": True, "signals": [], "reaped": False}

    class FixtureProcess:
        pid = 43212

        def poll(self):
            return 0

        def wait(self, timeout):
            return 0

    class FixtureRegistry:
        def __init__(self):
            self.process = FixtureProcess()
            self.spawn_ownership = _fixture_spawn_ownership(self.process.pid, (43219, 44219))

        def _reap_exited_child(self, process):
            assert process is self.process
            state["reaped"] = True

    class FixtureApp:
        def __init__(self):
            self.job_client = SimpleNamespace(registry=FixtureRegistry())

        def stop_client_event_watcher(self):
            pass

        def stop_batchd_operation_service(self):
            pass

        def stop_background_scheduler(self):
            pass

        def stop_auto_approve_all(self):
            pass

    def stop_group(process_group, signal_number):
        if signal_number == 0:
            if not state["group_exists"]:
                raise ProcessLookupError(process_group)
            return
        state["signals"].append((process_group, signal_number))
        state["group_exists"] = False

    monkeypatch.setattr(gate_harness_module.os, "killpg", stop_group)
    monkeypatch.setattr(
        gate_harness_module,
        "bounded_process_table",
        lambda: _fixture_process_table(43212, (43219, 44219)),
    )

    stop_fixture_app_runtime(FixtureApp(), label="fixture exited leader")

    assert state["signals"] == [(43212, gate_harness_module.signal.SIGTERM)]
    assert state["reaped"] is True


def test_fixture_teardown_uses_one_snapshot_when_same_generation_member_replaces_leader(tmp_path, monkeypatch):
    generation = "a" * 32
    state = {"term_sent": False, "killed": False, "signals": [], "barriers": []}
    registry = local_service_registry.LocalServiceRegistry(
        tmp_path,
        local_service_registry.LocalServiceSpec("fixture", "fixture.module", "fixture.sock", 1),
    )

    class FixtureProcess:
        pid = 43230

        def poll(self):
            return -9 if state["killed"] else None

        def wait(self, timeout=None):
            if not state["killed"]:
                raise gate_harness_module.subprocess.TimeoutExpired("fixture-service", timeout)
            return -9

    process = FixtureProcess()
    initial_ownership = local_service_registry.SpawnProcessOwnership(
        leader_pid=process.pid,
        process_group=process.pid,
        session_id=process.pid,
        generation_marker=generation,
        member_identities=((process.pid, "proc:44230"),),
    )
    registry.process = process
    registry.spawn_ownership = initial_ownership

    leader_table = _fixture_process_table(process.pid, (process.pid, 44230))
    replacement_table = _fixture_process_table(process.pid, (43231, 44231))

    def registry_process_table():
        if state["killed"]:
            return {}
        return replacement_table if state["term_sent"] else leader_table

    monkeypatch.setattr(local_service_registry, "bounded_process_table", registry_process_table)
    monkeypatch.setattr(local_service_registry, "process_spawn_generation", lambda _pid: generation)
    monkeypatch.setattr(gate_harness_module, "bounded_process_table", lambda: replacement_table)
    monkeypatch.setattr(gate_harness_module.os, "getpgid", lambda _pid: process.pid)

    class ExitBarrier:
        def __init__(self, identities):
            self.identities = tuple(identities)

        def wait(self, timeout):
            state["barriers"].append((self.identities, timeout))
            return state["killed"]

        def close(self):
            pass

        def __enter__(self):
            return self

        def __exit__(self, _error_type, _error, _traceback):
            pass

    monkeypatch.setattr(gate_harness_module, "FixtureMemberExitBarrier", ExitBarrier)

    def signal_group(process_group, signal_number):
        assert process_group == process.pid
        if signal_number == 0:
            return
        state["signals"].append(signal_number)
        if signal_number == gate_harness_module.signal.SIGTERM:
            state["term_sent"] = True
        elif signal_number == gate_harness_module.signal.SIGKILL:
            state["killed"] = True

    monkeypatch.setattr(gate_harness_module.os, "killpg", signal_group)

    gate_harness_module.stop_fixture_local_service_process(
        gate_harness_module.FixtureLocalServiceProcess(registry, process, initial_ownership),
        label="fixture same-generation replacement",
    )

    assert state["signals"] == [gate_harness_module.signal.SIGTERM, gate_harness_module.signal.SIGKILL]
    assert [identities for identities, _timeout in state["barriers"]] == [
        ((process.pid, "proc:44230"),),
        ((43231, "proc:44231"),),
    ]
    assert registry.spawn_ownership.member_identities == ((43231, "proc:44231"),)


def test_fixture_teardown_retires_worker_after_leader_exits_between_snapshot_and_probe(tmp_path, monkeypatch):
    """A worker left by a vanished leader remains proven and receives fixture retirement."""

    generation = "a" * 32
    state = {"term_sent": False, "signals": [], "reaped": False}
    registry = local_service_registry.LocalServiceRegistry(
        tmp_path,
        local_service_registry.LocalServiceSpec("fixture", "fixture.module", "fixture.sock", 1),
    )

    class FixtureProcess:
        pid = 43260

        def poll(self):
            return 0

        def wait(self, timeout=None):
            return 0

    process = FixtureProcess()
    registry.process = process
    registry.spawn_ownership = local_service_registry.SpawnProcessOwnership(
        leader_pid=process.pid,
        process_group=process.pid,
        session_id=process.pid,
        generation_marker=generation,
        member_identities=((process.pid, "proc:leader"),),
    )
    leader = local_service_registry.ProcessTableEntry(1, process.pid, 0.0, "leader", 100, process.pid, "proc:leader")
    worker = local_service_registry.ProcessTableEntry(process.pid, process.pid, 0.0, "worker", 101, process.pid, "proc:worker")
    monkeypatch.setattr(
        local_service_registry,
        "bounded_process_table",
        lambda: {} if state["term_sent"] else {process.pid: leader, 43261: worker},
    )
    monkeypatch.setattr(
        local_service_registry,
        "process_start_identity",
        lambda pid: None if pid == process.pid else "proc:worker",
    )
    monkeypatch.setattr(
        local_service_registry,
        "process_spawn_generation",
        lambda pid: None if pid == process.pid else generation,
    )

    class ExitBarrier:
        def __init__(self, _identities):
            pass

        def wait(self, _timeout):
            return True

        def close(self):
            pass

        def __enter__(self):
            return self

        def __exit__(self, _error_type, _error, _traceback):
            pass

    def signal_group(_group, signal_number):
        state["signals"].append(signal_number)
        state["term_sent"] = True

    monkeypatch.setattr(gate_harness_module, "FixtureMemberExitBarrier", ExitBarrier)
    monkeypatch.setattr(gate_harness_module, "signal_fixture_process_group", signal_group)
    monkeypatch.setattr(registry, "_reap_exited_child", lambda child: state.__setitem__("reaped", child is process))

    gate_harness_module.stop_fixture_local_service_process(
        gate_harness_module.FixtureLocalServiceProcess(registry, process, registry.spawn_ownership),
        label="snapshot-to-probe worker",
    )

    assert state["signals"] == [gate_harness_module.signal.SIGTERM]
    assert state["reaped"] is True


def test_fixture_retirement_reclaims_late_spawned_worker_by_private_tmpdir(tmp_path, monkeypatch):
    """A pool worker has no daemon socket, but its inherited fixture root is exact ownership."""

    root = tmp_path / "fixture"
    (root / "tmp").mkdir(parents=True)
    generation = "b" * 32
    worker_pid = 43270
    state = {"alive": True, "signals": []}
    worker = local_service_registry.ProcessTableEntry(1, worker_pid, 0.0, "worker", 101, worker_pid, "proc:worker")

    monkeypatch.setattr(
        gate_harness_module,
        "bounded_process_table",
        lambda: {worker_pid: worker} if state["alive"] else {},
    )
    monkeypatch.setattr(
        gate_harness_module,
        "process_start_identity",
        lambda pid: "proc:worker" if state["alive"] and pid == worker_pid else None,
    )
    monkeypatch.setattr(
        gate_harness_module,
        "process_spawn_generation",
        lambda pid: generation if state["alive"] and pid == worker_pid else None,
    )
    monkeypatch.setattr(
        gate_harness_module,
        "_fixture_process_tmpdir",
        lambda pid: root / "tmp" if state["alive"] and pid == worker_pid else None,
    )

    class ExitBarrier:
        def __init__(self, _identities):
            pass

        def wait(self, _timeout):
            return True

        def close(self):
            pass

        def __enter__(self):
            return self

        def __exit__(self, _error_type, _error, _traceback):
            pass

    def signal_process(pid, signal_number):
        state["signals"].append((pid, signal_number))
        state["alive"] = False

    monkeypatch.setattr(gate_harness_module, "FixtureMemberExitBarrier", ExitBarrier)
    monkeypatch.setattr(gate_harness_module.os, "kill", signal_process)

    retired = gate_harness_module.retire_fixture_spawned_processes_beneath_tmpdir(root, label="late worker")

    assert retired == (gate_harness_module.FixtureSpawnedProcessIdentity(worker_pid, "proc:worker", generation),)
    assert state["signals"] == [(worker_pid, gate_harness_module.signal.SIGTERM)]


def test_fixture_worker_tmpdir_disappearance_cannot_split_one_identity_check(tmp_path, monkeypatch):
    process = gate_harness_module.FixtureSpawnedProcessIdentity(43270, "proc:worker", "generation")
    reads = []
    def tmpdir(_pid):
        reads.append(_pid)
        return tmp_path / "tmp" if len(reads) == 1 else None
    monkeypatch.setattr(gate_harness_module, "process_start_identity", lambda _pid: process.start_identity)
    monkeypatch.setattr(gate_harness_module, "process_spawn_generation", lambda _pid: process.generation_marker)
    monkeypatch.setattr(gate_harness_module, "_fixture_process_tmpdir", tmpdir)
    assert gate_harness_module._fixture_spawned_process_still_running(process, tmp_path) is True
    assert reads == [process.pid]


def test_fixture_escalates_stubborn_owned_service_group_within_original_bound(monkeypatch):
    state = {"group_exists": True, "signals": [], "waits": [], "reaped": False}

    class FixtureProcess:
        pid = 43214

        def poll(self):
            return None if state["group_exists"] else -9

        def wait(self, timeout):
            state["waits"].append(timeout)
            if state["group_exists"]:
                raise gate_harness_module.subprocess.TimeoutExpired("fixture-service", timeout)
            return -9

    class FixtureRegistry:
        def __init__(self):
            self.process = FixtureProcess()
            self.spawn_ownership = _fixture_spawn_ownership(self.process.pid)

        def _reap_exited_child(self, process):
            assert process is self.process
            state["reaped"] = True

    class FixtureApp:
        def __init__(self):
            self.job_client = SimpleNamespace(registry=FixtureRegistry())

        def stop_client_event_watcher(self):
            pass

        def stop_batchd_operation_service(self):
            pass

        def stop_background_scheduler(self):
            pass

        def stop_auto_approve_all(self):
            pass

    monkeypatch.setattr(gate_harness_module.os, "getpgid", lambda pid: pid)
    monkeypatch.setattr(gate_harness_module, "bounded_process_table", lambda: _fixture_process_table(43214))

    def stop_group(process_group, signal_number):
        if signal_number == 0:
            if not state["group_exists"]:
                raise ProcessLookupError(process_group)
            return
        state["signals"].append((process_group, signal_number))
        if signal_number == gate_harness_module.signal.SIGKILL:
            state["group_exists"] = False

    monkeypatch.setattr(gate_harness_module.os, "killpg", stop_group)

    stop_fixture_app_runtime(FixtureApp(), label="fixture stubborn service")

    assert state["signals"] == [
        (43214, gate_harness_module.signal.SIGTERM),
        (43214, gate_harness_module.signal.SIGKILL),
    ]
    assert len(state["waits"]) == 1
    assert 0 < state["waits"][0] <= 2
    assert state["reaped"] is True


def test_fixture_kill_waits_for_exact_owned_descendant_exit_event(tmp_path, monkeypatch):
    generation = "a" * 32
    state = {"owned": True, "signals": [], "barriers": []}
    registry = local_service_registry.LocalServiceRegistry(
        tmp_path,
        local_service_registry.LocalServiceSpec("fixture", "fixture.module", "fixture.sock", 1),
    )

    class ExitedLeader:
        pid = 43250

        def poll(self):
            return 0

        def wait(self, timeout=None):
            return 0

    process = ExitedLeader()
    initial_ownership = local_service_registry.SpawnProcessOwnership(
        leader_pid=process.pid,
        process_group=process.pid,
        session_id=process.pid,
        generation_marker=generation,
        member_identities=((process.pid, "proc:44250"),),
    )
    registry.process = process
    registry.spawn_ownership = initial_ownership

    def process_table():
        if not state["owned"]:
            return {}
        return _fixture_process_table(process.pid, (43251, 44251))

    class ExitBarrier:
        def __init__(self, identities):
            self.identities = tuple(identities)

        def wait(self, timeout):
            state["barriers"].append((self.identities, timeout))
            if len(state["barriers"]) == 2:
                state["owned"] = False
            return not state["owned"]

        def close(self):
            pass

        def __enter__(self):
            return self

        def __exit__(self, _error_type, _error, _traceback):
            pass

    monkeypatch.setattr(local_service_registry, "bounded_process_table", process_table)
    monkeypatch.setattr(local_service_registry, "process_spawn_generation", lambda _pid: generation)
    monkeypatch.setattr(gate_harness_module, "FixtureMemberExitBarrier", ExitBarrier)
    monkeypatch.setattr(
        gate_harness_module,
        "signal_fixture_process_group",
        lambda process_group, signal_number: state["signals"].append((process_group, signal_number)),
    )

    gate_harness_module.stop_fixture_local_service_process(
        gate_harness_module.FixtureLocalServiceProcess(registry, process, initial_ownership),
        label="fixture delayed descendant exit",
    )

    assert state["signals"] == [
        (process.pid, gate_harness_module.signal.SIGTERM),
        (process.pid, gate_harness_module.signal.SIGKILL),
    ]
    assert [identities for identities, _timeout in state["barriers"]] == [
        ((43251, "proc:44251"),),
        ((43251, "proc:44251"),),
    ]
    assert 0 < state["barriers"][0][1] <= 2.0
    assert 0 < state["barriers"][1][1] <= 1.0


@pytest.mark.parametrize(
    "failure_phase",
    ("client-watcher", "batchd-operations", "background-demotion", "auto-approve"),
)
def test_fixture_runtime_attempts_every_later_owner_after_one_phase_fails(monkeypatch, failure_phase):
    calls = []

    class FixtureProcess:
        pid = 43213

        def poll(self):
            return 0

        def wait(self, timeout):
            return 0

    class FixtureRegistry:
        def __init__(self):
            self.process = FixtureProcess()
            self.spawn_ownership = _fixture_spawn_ownership(self.process.pid)

        def _reap_exited_child(self, process):
            assert process is self.process
            calls.append("local-service")

    class FixtureApp:
        def __init__(self):
            self.job_client = SimpleNamespace(registry=FixtureRegistry())

        def phase(self, name):
            calls.append(name)
            if name == failure_phase:
                raise RuntimeError(f"injected {name} failure")

        def stop_client_event_watcher(self):
            self.phase("client-watcher")

        def stop_batchd_operation_service(self):
            self.phase("batchd-operations")

        def stop_background_scheduler(self):
            self.phase("background-demotion")

        def stop_auto_approve_all(self):
            self.phase("auto-approve")

    monkeypatch.setattr(
        gate_harness_module.os,
        "killpg",
        lambda process_group, signal_number: (_ for _ in ()).throw(ProcessLookupError(process_group)),
    )

    with pytest.raises(RuntimeError, match=f"injected {failure_phase} failure"):
        stop_fixture_app_runtime(FixtureApp(), label="fixture phase continuation")

    assert calls == ["client-watcher", "batchd-operations", "background-demotion", "auto-approve", "local-service"]


def test_fixture_runtime_raises_structured_group_after_attempting_all_failed_phases():
    calls = []

    class FixtureApp:
        def fail(self, name):
            calls.append(name)
            raise RuntimeError(f"injected {name} failure")

        def stop_client_event_watcher(self):
            self.fail("client-watcher")

        def stop_batchd_operation_service(self):
            self.fail("batchd-operations")

        def stop_background_scheduler(self):
            self.fail("background-demotion")

        def stop_auto_approve_all(self):
            self.fail("auto-approve")

    with pytest.raises(BaseExceptionGroup) as failure:
        stop_fixture_app_runtime(FixtureApp(), label="fixture grouped failures")

    assert calls == ["client-watcher", "batchd-operations", "background-demotion", "auto-approve"]
    assert [str(error) for error in failure.value.exceptions] == [
        "injected client-watcher failure",
        "injected batchd-operations failure",
        "injected background-demotion failure",
        "injected auto-approve failure",
    ]


def test_fixture_runtime_attempts_each_captured_service_after_one_process_stop_fails(monkeypatch):
    calls = []

    class FixtureProcess:
        def __init__(self, pid, failure=""):
            self.pid = pid
            self.failure = failure

        def poll(self):
            return 0

        def wait(self, timeout):
            calls.append(f"wait-{self.pid}")
            if self.failure:
                raise RuntimeError(self.failure)
            return 0

    class FixtureRegistry:
        def __init__(self, process):
            self.process = process
            self.spawn_ownership = _fixture_spawn_ownership(process.pid)

        def _reap_exited_child(self, process):
            assert process is self.process
            calls.append(f"reap-{process.pid}")

    class FixtureApp:
        def __init__(self):
            self.approval_client = SimpleNamespace(
                registry=FixtureRegistry(FixtureProcess(43215, "injected approvald stop failure"))
            )
            self.job_client = SimpleNamespace(registry=FixtureRegistry(FixtureProcess(43216)))

        def stop_client_event_watcher(self):
            pass

        def stop_batchd_operation_service(self):
            pass

        def stop_background_scheduler(self):
            pass

        def stop_auto_approve_all(self):
            pass

    monkeypatch.setattr(
        gate_harness_module.os,
        "killpg",
        lambda process_group, signal_number: (_ for _ in ()).throw(ProcessLookupError(process_group)),
    )

    with pytest.raises(RuntimeError, match="injected approvald stop failure"):
        stop_fixture_app_runtime(FixtureApp(), label="fixture service continuation")

    assert calls == ["wait-43215", "wait-43216", "reap-43216"]


def test_fixture_refuses_recycled_foreign_service_group_without_signalling(monkeypatch):
    signals = []

    class FixtureProcess:
        pid = 43217

        def poll(self):
            return 0

        def wait(self, timeout):
            return 0

    class FixtureRegistry:
        def __init__(self):
            self.process = FixtureProcess()
            self.spawn_ownership = SimpleNamespace(
                leader_pid=43217,
                process_group=43217,
                session_id=43217,
                generation_marker=f"{43217:032x}",
                member_identities=((43218, "proc:111"),),
            )

        def _reap_exited_child(self, process):
            raise AssertionError("foreign group must not be reaped as fixture-owned")

    class FixtureApp:
        def __init__(self):
            self.job_client = SimpleNamespace(registry=FixtureRegistry())

        def stop_client_event_watcher(self):
            pass

        def stop_batchd_operation_service(self):
            pass

        def stop_background_scheduler(self):
            pass

        def stop_auto_approve_all(self):
            pass

    monkeypatch.setattr(
        gate_harness_module,
        "bounded_process_table",
        lambda: {43218: SimpleNamespace(
            pgid=43217,
            session_id=43217,
            start_time=222,
            start_identity="proc:222",
            command="python fixture-local-service",
            spawn_generation=f"{43217:032x}",
        )},
        raising=False,
    )

    def record_signal(process_group, signal_number):
        if signal_number != 0:
            signals.append((process_group, signal_number))

    monkeypatch.setattr(gate_harness_module.os, "killpg", record_signal)

    with pytest.raises(AssertionError, match="ownership"):
        stop_fixture_app_runtime(FixtureApp(), label="fixture recycled group")

    assert signals == []


def test_fixture_real_registry_refuses_foreign_generation_group_without_signalling(tmp_path, monkeypatch):
    generation = "a" * 32
    foreign_generation = "b" * 32
    signals = []
    registry = local_service_registry.LocalServiceRegistry(
        tmp_path,
        local_service_registry.LocalServiceSpec("fixture", "fixture.module", "fixture.sock", 1),
    )

    class FixtureProcess:
        pid = 43218

        def poll(self):
            return 0

        def wait(self, timeout=None):
            return 0

    process = FixtureProcess()
    registry.process = process
    registry.spawn_ownership = local_service_registry.SpawnProcessOwnership(
        leader_pid=process.pid,
        process_group=process.pid,
        session_id=process.pid,
        generation_marker=generation,
        member_identities=((process.pid, "proc:44218"),),
    )

    foreign_table = {
        43219: local_service_registry.ProcessTableEntry(
            ppid=1,
            pgid=process.pid,
            cpu_seconds=0.0,
            command="python foreign-service",
            start_time=44219,
            session_id=process.pid,
            start_identity="proc:44219",
            spawn_generation=foreign_generation,
        ),
    }
    monkeypatch.setattr(local_service_registry, "bounded_process_table", lambda: foreign_table)
    monkeypatch.setattr(local_service_registry, "process_spawn_generation", lambda _pid: foreign_generation)
    monkeypatch.setattr(
        gate_harness_module.os,
        "killpg",
        lambda process_group, signal_number: signals.append((process_group, signal_number)),
    )

    class FixtureApp:
        def __init__(self):
            self.job_client = SimpleNamespace(registry=registry)

        def stop_client_event_watcher(self):
            pass

        def stop_batchd_operation_service(self):
            pass

        def stop_background_scheduler(self):
            pass

        def stop_auto_approve_all(self):
            pass

    # A live occupant carrying a readable, different generation is proof the
    # group is not this fixture's. That stays a hard refusal; only the separate
    # case of an occupant that exited mid-proof was reclassified.
    with pytest.raises(AssertionError, match=gate_harness_module.LOCAL_SERVICE_OWNERSHIP_DISPROVEN_CODE):
        stop_fixture_app_runtime(FixtureApp(), label="fixture foreign-generation group")

    assert signals == []


def test_fixture_treats_zombie_only_process_group_as_settled(monkeypatch):
    ownership = _fixture_spawn_ownership(43219)

    monkeypatch.setattr(gate_harness_module, "bounded_process_table", lambda: {})
    monkeypatch.setattr(gate_harness_module.os, "killpg", lambda _process_group, _signal_number: None)

    assert not gate_harness_module.fixture_owned_process_group_exists(
        ownership,
        label="fixture zombie-only group",
    )


def test_fixture_refuses_service_process_without_spawn_ownership(monkeypatch):
    signals = []

    class FixtureProcess:
        pid = 43220

        def poll(self):
            return None

    class FixtureRegistry:
        def __init__(self):
            self.process = FixtureProcess()

    class FixtureApp:
        def __init__(self):
            self.job_client = SimpleNamespace(registry=FixtureRegistry())

        def stop_client_event_watcher(self):
            pass

        def stop_batchd_operation_service(self):
            pass

        def stop_background_scheduler(self):
            pass

        def stop_auto_approve_all(self):
            pass

    monkeypatch.setattr(
        gate_harness_module.os,
        "killpg",
        lambda process_group, signal_number: signals.append((process_group, signal_number)),
    )

    with pytest.raises(AssertionError, match="no durable spawn ownership"):
        stop_fixture_app_runtime(FixtureApp(), label="fixture missing ownership")

    assert signals == []


@pytest.mark.parametrize("failure_phase", ("seal", "shutdown", "quiescence", "app", "close", "join"))
def test_fixture_http_stop_attempts_every_later_boundary_after_one_phase_fails(monkeypatch, failure_phase):
    calls = []

    def phase(name):
        calls.append(name)
        if name == failure_phase:
            raise RuntimeError(f"injected {name} failure")

    class Server:
        def shutdown(self):
            phase("shutdown")

        def server_close(self):
            phase("close")

    class Thread:
        def join(self, timeout):
            phase("join")

        def is_alive(self):
            return False

    monkeypatch.setattr(gate_harness_module, "seal_fixture_http_requests", lambda _server: phase("seal"))
    monkeypatch.setattr(gate_harness_module, "wait_for_fixture_http_quiescence", lambda _server: phase("quiescence"))
    monkeypatch.setattr(gate_harness_module, "stop_fixture_app_runtime", lambda _app, *, label: phase("app"))

    with pytest.raises(RuntimeError, match=f"injected {failure_phase} failure"):
        gate_harness_module.stop_fixture_http_app(object(), Server(), Thread(), label="fixture HTTP phases")

    assert calls == ["seal", "shutdown", "quiescence", "app", "close", "join"]


def test_fixture_cleanup_phases_raise_ordered_group_after_multiple_failures():
    calls = []

    def fail(name):
        calls.append(name)
        raise RuntimeError(f"injected {name} failure")

    with pytest.raises(BaseExceptionGroup) as failure:
        gate_harness_module.run_fixture_cleanup_phases(
            "fixture grouped outer cleanup",
            (
                ("first", lambda: fail("first")),
                ("second", lambda: fail("second")),
            ),
        )

    assert calls == ["first", "second"]
    assert [str(error) for error in failure.value.exceptions] == [
        "injected first failure",
        "injected second failure",
    ]


def test_runtime_root_removal_begins_only_after_registry_reaper_settlement(tmp_path, monkeypatch):
    calls = []

    class Registry(local_service_registry.LocalServiceRegistry):
        @property
        def service_dir(self):
            return tmp_path / "services"

        def seal_starts(self):
            calls.append("seal")

        def settle_reaper_threads(self):
            calls.append("settle")

    registry = object.__new__(Registry)
    ledger = gate_harness_module.FixtureLocalServiceLedger()
    ledger.record_registry(registry)
    monkeypatch.setattr(
        gate_harness_module,
        "capture_fixture_local_service_processes",
        lambda registries: calls.append("capture") or (),
    )
    monkeypatch.setattr(
        gate_harness_module,
        "stop_fixture_local_service_processes",
        lambda owners, *, label: calls.append("stop"),
    )
    monkeypatch.setattr(
        gate_harness_module,
        "retire_local_service_daemons_beneath",
        lambda root, *, label: calls.append("retire-unowned") or (),
    )
    monkeypatch.setattr(
        gate_harness_module,
        "assert_no_surviving_local_service_daemons",
        lambda root, *, label: calls.append("prove-zero"),
    )

    gate_harness_module.retire_fixture_local_services(ledger, tmp_path, label="fixture root")
    calls.append("remove-root")

    assert calls == ["seal", "capture", "stop", "retire-unowned", "prove-zero", "settle", "remove-root"]


def test_fixture_retirement_fences_admission_and_joins_admitted_auth_refresh(tmp_path, monkeypatch):
    start_entered = threading.Event()
    allow_start = threading.Event()
    refresh_started = threading.Event()
    release_refresh = threading.Event()
    join_started = threading.Event()
    refresh_finished = threading.Event()
    starter_results = []
    cleanup_results = []
    worker_errors = []

    class ControlledThread(threading.Thread):
        def start(self):
            start_entered.set()
            assert allow_start.wait(2.0)
            super().start()

        def join(self, timeout=None):
            join_started.set()
            super().join(timeout)

    def blocked_refresh(*, preserve_previous_known):
        assert preserve_previous_known
        refresh_started.set()
        release_refresh.wait()
        refresh_finished.set()
        return {}

    def start_refresh():
        try:
            starter_results.append(workdir_module.start_agent_auth_status_refresh(force=True))
        except BaseException as exc:
            worker_errors.append(exc)

    def cleanup_refresh():
        try:
            gate_harness_module.settle_fixture_agent_auth_refresh(tmp_path, label="fixture root")
            cleanup_results.append(True)
        except BaseException as exc:
            worker_errors.append(exc)

    monkeypatch.setattr(workdir_module, "_agent_auth_refresh_admission_closed", False)
    monkeypatch.setattr(workdir_module, "_agent_auth_refreshing", False)
    monkeypatch.setattr(workdir_module, "_agent_auth_refresh_thread", None)
    monkeypatch.setattr(workdir_module, "_agent_auth_status", None)
    monkeypatch.setattr(workdir_module, "_refresh_agent_auth_status", blocked_refresh)
    monkeypatch.setattr(workdir_module, "threading", SimpleNamespace(
        Thread=ControlledThread,
        current_thread=threading.current_thread,
    ))
    starter = threading.Thread(target=start_refresh, name="auth-refresh-starter-test")
    starter.start()
    assert start_entered.wait(1.0)
    waiter = threading.Thread(target=cleanup_refresh, name="fixture-cleanup-test")
    waiter.start()
    try:
        assert not join_started.wait(0.05)
        allow_start.set()
        assert join_started.wait(1.0)
        assert waiter.is_alive()
        assert refresh_started.wait(1.0)
        admitted_worker = workdir_module._agent_auth_refresh_thread
        assert admitted_worker is not None and admitted_worker.is_alive()
        workdir_module._clear_agent_auth_status_cache_for_tests()
        assert workdir_module._agent_auth_refresh_thread is admitted_worker
        assert workdir_module._agent_auth_refreshing
        release_refresh.set()
        starter.join(2.0)
        waiter.join(2.0)
        assert not starter.is_alive()
        assert not waiter.is_alive()
        assert not workdir_module._agent_auth_refreshing
        assert workdir_module._agent_auth_refresh_thread is None
        # With the worker finished, only the teardown admission fence can reject this.
        assert not workdir_module.start_agent_auth_status_refresh(force=True)
    finally:
        release_refresh.set()
        allow_start.set()
        starter.join(2.0)
        waiter.join(2.0)

    assert not waiter.is_alive()
    assert not starter.is_alive()
    assert refresh_finished.is_set()
    assert starter_results == [True]
    assert cleanup_results == [True]
    assert worker_errors == []


def test_registry_reaper_settlement_failure_precedes_runtime_root_removal(tmp_path, monkeypatch):
    removed = []

    class Registry(local_service_registry.LocalServiceRegistry):
        @property
        def service_dir(self):
            return tmp_path / "services"

        def seal_starts(self):
            pass

        def settle_reaper_threads(self):
            raise RuntimeError("injected reaper settlement failure")

    ledger = gate_harness_module.FixtureLocalServiceLedger()
    ledger.record_registry(object.__new__(Registry))
    monkeypatch.setattr(gate_harness_module, "capture_fixture_local_service_processes", lambda _registries: ())
    monkeypatch.setattr(gate_harness_module, "stop_fixture_local_service_processes", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(gate_harness_module, "retire_local_service_daemons_beneath", lambda *_args, **_kwargs: ())
    monkeypatch.setattr(gate_harness_module, "assert_no_surviving_local_service_daemons", lambda *_args, **_kwargs: None)

    monkeypatch.setattr(gate_harness_module.shutil, "rmtree", lambda _root: removed.append("removed"))

    with pytest.raises(RuntimeError, match="injected reaper settlement failure"):
        gate_harness_module.remove_fixture_runtime_root(ledger, tmp_path, label="fixture root")

    assert removed == []


# Shared tooling/fixture safety contract; this does not validate Python backend product behavior.


# Shared tooling/fixture safety contract; this does not validate Python backend product behavior.


def test_adopted_app_cleanup_attempts_every_private_socket_root(monkeypatch, tmp_path):
    class Registry(local_service_registry.LocalServiceRegistry):
        def __init__(self, service_dir, socket_path):
            self._test_service_dir = service_dir
            self._test_socket_path = socket_path

        @property
        def service_dir(self):
            return self._test_service_dir

        @property
        def socket_path(self):
            return self._test_socket_path

        @property
        def _adopted_reaper_pid(self):
            return 1234

    first_socket = tmp_path / "one" / "statusd.sock"
    second_socket = tmp_path / "two" / "statusd.sock"
    first = Registry(first_socket.parent, first_socket)
    second = Registry(second_socket.parent, second_socket)
    gate_harness_module.patch_isolated_product_environment(monkeypatch, {gate_harness_module.product_env_name("TEST_ROOT"): str(tmp_path)})
    attempted = []

    def retire(socket_path, *, label):
        attempted.append(socket_path)
        if socket_path == first_socket:
            raise RuntimeError(f"injected retirement failure for {label}")

    monkeypatch.setattr(gate_harness_module, "retire_adopted_local_service_socket", retire)
    app = SimpleNamespace(
        job_client=SimpleNamespace(registry=first),
        status_client=SimpleNamespace(registry=second),
    )
    with pytest.raises(RuntimeError, match="injected retirement failure"):
        gate_harness_module.retire_fixture_app_local_services(app, label="multiple adopted roots")

    assert attempted == [first_socket.resolve(), second_socket.resolve()]


@pytest.mark.parametrize("failure_phase", ("app", "tmux", "paths"))
def test_isolated_browser_app_stop_attempts_every_later_owner_after_one_phase_fails(monkeypatch, failure_phase):
    calls = []

    def phase(name):
        calls.append(name)
        if name == failure_phase:
            raise RuntimeError(f"injected {name} failure")

    monkeypatch.setattr(browser_layout, "stop_fixture_app_runtime", lambda _app, *, label: phase("app"))
    monkeypatch.setattr(browser_layout, "stop_isolated_tmux_runtime", lambda _tmux: phase("tmux"))
    monkeypatch.setattr(browser_layout, "cleanup_isolated_browser_runtime_paths", lambda _paths: phase("paths"))
    runtime = SimpleNamespace(app=object(), tmux=object(), paths=object())

    with pytest.raises(RuntimeError, match=f"injected {failure_phase} failure"):
        browser_layout.stop_isolated_browser_app(runtime)

    assert calls == ["app", "tmux", "paths"]


def test_live_runtime_logs_fixture_has_an_epoch_without_masking_explicit_payloads():
    fixture = _live_runtime_boot_fixture_html()

    assert "epoch: 'fixture-server-log-epoch'" in fixture
    assert "jsonResponse(window.__fixtureServerLogsPayload)" in fixture
    assert "window.__fixtureServerLogsPayload ||" not in fixture


def test_browser_boot_scenario_facade_preserves_selected_fixture_bytes():
    kwargs = {
        "settings": {"appearance": {"theme": "light"}},
        "sessions": ["7", "8"],
        "auto_approve_payload": {"sessions": {"7": {"enabled": True}}},
        "access_role": "readonly",
        "wrap_app_root": True,
        "grid_width": 812,
        "grid_height": 477,
    }
    scenario = browser_layout.BrowserBootScenario(
        settings=kwargs["settings"],
        sessions=tuple(kwargs["sessions"]),
        auto_approve_payload=kwargs["auto_approve_payload"],
        access_role=kwargs["access_role"],
        wrap_app_root=kwargs["wrap_app_root"],
        grid_width=kwargs["grid_width"],
        grid_height=kwargs["grid_height"],
    )

    assert _live_runtime_boot_fixture_html(**kwargs) == browser_layout.render_browser_boot_scenario(scenario)


def test_browser_boot_route_registry_has_one_handler_and_matches_gate_contract():
    fixture = browser_layout.render_browser_boot_scenario(
        browser_layout.BROWSER_BOOT_PRESETS["default"]
    )

    assert len(browser_layout.BROWSER_BOOT_ROUTES) == 37
    assert len({route.path for route in browser_layout.BROWSER_BOOT_ROUTES}) == 37
    for route in browser_layout.BROWSER_BOOT_ROUTES:
        assert fixture.count(f"url.pathname === '{route.path}'") == 1
        assert json.dumps(route.path) in fixture
        for method in route.methods:
            assert browser_layout.route_for_request(method, route.path) is not None
    events = next(route for route in browser_layout.BROWSER_BOOT_ROUTES if route.path == "/api/events")
    assert events.methods == ("GET", "POST")
    share = next(route for route in browser_layout.BROWSER_BOOT_ROUTES if route.path == "/api/share")
    assert share.methods == ("GET",)
    assert "payload.invite_urls = {}" in fixture
    assert "fixture method not allowed" in fixture


def test_browser_boot_route_validation_rejects_missing_and_duplicate_handlers():
    routes = browser_layout.BROWSER_BOOT_ROUTES
    complete = "\n".join(f"url.pathname === '{route.path}'" for route in routes)

    browser_layout.validate_browser_boot_routes(complete)
    with pytest.raises(AssertionError, match="exactly one fake handler"):
        browser_layout.validate_browser_boot_routes(complete.replace(
            f"url.pathname === '{routes[0].path}'",
            "",
        ))
    with pytest.raises(AssertionError, match="exactly one fake handler"):
        browser_layout.validate_browser_boot_routes(
            complete + f"\nurl.pathname === '{routes[0].path}'"
        )


def test_browser_bootstrap_contract_compares_fixture_keys_with_native_go_keys():
    bootstrap = browser_layout.build_browser_bootstrap(
        browser_layout.BROWSER_BOOT_PRESETS["default"]
    )
    native = json.loads(json.dumps(bootstrap))
    native["goOwnedPageValue"] = None

    assert browser_layout.browser_boot_production_contract_errors(bootstrap, native) == (
        "changed:goOwnedPageValue", "missing:goOwnedPageValue",
    )
    assert set(browser_layout.BROWSER_BOOT_PRESETS) == {"default", "readonly"}
    assert bootstrap["settingsPayload"]["settings"]["general"]["startup_tips"] is False
    without_sessions = dict(bootstrap)
    del without_sessions["sessions"]
    assert browser_layout.browser_boot_production_contract_errors(without_sessions, native) == (
        "changed:goOwnedPageValue", "missing:goOwnedPageValue", "missing:sessions",
    )
    explicit = browser_layout.build_browser_bootstrap(browser_layout.BrowserBootScenario(
        settings={"general": {"startup_tips": True, "default_tabber_mode": "normal"}},
    ))
    assert explicit["settingsPayload"]["settings"]["general"] == {"startup_tips": True, "default_tabber_mode": "normal"}


def test_browser_bootstrap_scenario_merge_preserves_go_fields_and_allows_only_documented_paths():
    scenario = browser_layout.BrowserBootScenario(
        settings={"appearance": {"theme": "light"}}, sessions=("fixture",),
        access_role="readonly", session_mutations_allowed=False,
        cpu_topology={"logical_cpus": 8, "physical_cores": 4}, terminal_commands=("bash",),
    )
    native = browser_layout.build_browser_bootstrap(browser_layout.BROWSER_BOOT_PRESETS["default"])
    native["capabilities"] = {"serverOwned": ["kept"]}
    native["version"] = "go-version"
    native["numericContract"] = 1
    native["cpuTopology"] = {"logical_cpus": 32, "physical_cores": 24}
    native["terminalCommands"] = ["native-shell"]
    native["settingsPayload"]["settings"]["nativeOnly"] = True
    merged = browser_layout.browser_bootstrap_with_scenario_overrides(native, scenario)

    assert merged["sessions"] == ["fixture"]
    assert merged["accessRole"] == "readonly"
    assert merged["settingsPayload"]["settings"]["appearance"]["theme"] == "light"
    assert merged["settingsPayload"]["settings"]["nativeOnly"] is True
    assert merged["capabilities"] == {"serverOwned": ["kept"]}
    assert merged["version"] == "go-version"
    assert merged["cpuTopology"] == {"logical_cpus": 8, "physical_cores": 4}
    assert merged["terminalCommands"] == ["bash"]
    assert browser_layout.browser_boot_production_contract_errors(
        merged, native, browser_layout.browser_boot_allowed_override_paths(scenario),
    ) == ()

    corrupted = dict(merged)
    corrupted["version"] = "scenario-version"
    assert "changed:version" in browser_layout.browser_boot_production_contract_errors(corrupted, native)

    corrupted_type = dict(merged)
    corrupted_type["numericContract"] = True
    assert "changed:numericContract" in browser_layout.browser_boot_production_contract_errors(corrupted_type, native)
    assert browser_layout.browser_boot_production_contract_errors(merged, native, ((),)) == (
        "invalid:empty-override-path",
    )


def test_browser_boot_scenario_is_deeply_immutable_at_its_mapping_boundaries():
    settings = {"appearance": {"theme": "dark"}}
    scenario = browser_layout.BrowserBootScenario(settings=settings)

    settings["other"] = True
    assert "other" not in scenario.settings
    with pytest.raises(TypeError):
        scenario.settings["other"] = True










def test_resource_ledger_measures_the_uid_wide_inotify_limit_not_only_the_fd_table(tmp_path):
    """The ledger records the limit that actually refuses a watcher under load."""

    snapshot = capture_resource_ledger(tmp_path, phase="before")

    assert snapshot.phase == "before"
    assert snapshot.worker_pid == os.getpid()
    assert snapshot.fd_count >= 1 if sys.platform.startswith("linux") else snapshot.fd_count == 0
    assert snapshot.rlimit_nofile_soft >= 1
    if sys.platform.startswith("linux"):
        assert snapshot.inotify_max_user_instances >= 1
        assert snapshot.inotify_max_user_watches >= 1
    else:
        assert snapshot.inotify_max_user_instances == snapshot.inotify_max_user_watches == UNMEASURED_LIMIT
    # One snapshot must be internally consistent. Separate snapshots are not
    # compared because ambient processes can change the uid-wide total.
    if not sys.platform.startswith("linux"):
        assert snapshot.inotify_instances_user == UNMEASURED_LIMIT
        assert snapshot.inotify_census_error == ""
    elif snapshot.inotify_instances_user == UNMEASURED_LIMIT:
        assert snapshot.inotify_census_error
        assert snapshot.inotify_instances_by_pid == {}
        assert snapshot.inotify_instances_self >= 0
    else:
        assert snapshot.inotify_census_error == ""
        assert snapshot.inotify_instances_user == sum(snapshot.inotify_instances_by_pid.values())
        assert snapshot.inotify_instances_self == snapshot.inotify_instances_by_pid.get(os.getpid(), 0)
    # An empty root owns no daemons, so the ledger must not invent one.
    assert snapshot.local_service_daemons == ()
    assert snapshot.as_reason()["inotify_max_user_instances"] == snapshot.inotify_max_user_instances


def test_unreadable_uid_census_keeps_daemon_leak_attribution(tmp_path, monkeypatch):
    daemon = gate_harness_module.LocalServiceDaemonIdentity(
        pid=4321,
        ppid=1,
        process_group=4321,
        service="tests.fixture_service",
        socket_path=str(tmp_path / "runtime" / "service.sock"),
        spawn_generation="fixture-generation",
        inotify_instances=UNMEASURED_LIMIT,
    )

    def unreadable_census():
        raise PermissionError("ambient same-uid process is unreadable")

    monkeypatch.setattr(gate_harness_module, "inotify_instance_census", unreadable_census)
    monkeypatch.setattr(
        gate_harness_module,
        "local_service_daemons_beneath",
        lambda _root, *, inotify_by_pid=None: (daemon,),
    )

    with pytest.raises(AssertionError) as failure:
        gate_harness_module.assert_no_surviving_local_service_daemons(tmp_path, label="permission-repro")

    reason = json.loads(str(failure.value))
    assert reason["error_code"] == gate_harness_module.LOCAL_SERVICE_DAEMON_SURVIVED_CODE
    assert reason["label"] == "permission-repro"
    assert reason["root"] == str(tmp_path)
    assert reason["surviving"] == [daemon.as_reason()]
    assert reason["surviving"][0]["inotify_instances"] == UNMEASURED_LIMIT
    assert reason["ledger"]["inotify_census_error"] == (
        "PermissionError: ambient same-uid process is unreadable"
    )


def test_local_service_daemon_count_is_unknown_without_a_census(tmp_path, monkeypatch):
    pid = 4321
    socket_path = tmp_path / "runtime" / "service.sock"
    entry = SimpleNamespace(
        ppid=1,
        pgid=pid,
        command=f"python -m tests.fixture_service --serve --socket {socket_path}",
    )
    monkeypatch.setattr(gate_harness_module, "bounded_process_table", lambda: {pid: entry})
    monkeypatch.setattr(gate_harness_module, "process_spawn_generation", lambda _pid: "generation")

    daemon = gate_harness_module.local_service_daemons_beneath(tmp_path)[0]

    assert daemon.pid == pid
    assert daemon.inotify_instances == UNMEASURED_LIMIT
    assert daemon.as_reason()["inotify_instances"] == UNMEASURED_LIMIT
    assert gate_harness_module.local_service_daemons_beneath(
        tmp_path,
        inotify_by_pid={pid: 2},
    )[0].inotify_instances == 2


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="requires Linux inotify kernel API")
def test_worker_inotify_baseline_guard_fires_on_a_real_leaked_instance():
    """Negative control: a genuinely retained inotify instance must fail its fixture."""

    libc = ctypes.CDLL(ctypes.util.find_library("c") or "libc.so.6", use_errno=True)
    baseline = capture_fixture_self_baseline()
    descriptor = libc.inotify_init1(0o4000)
    assert descriptor >= 0, os.strerror(ctypes.get_errno())
    try:
        with pytest.raises(AssertionError) as failure:
            assert_fixture_inotify_returned_to_baseline(baseline, label="negative-control")
        reason = json.loads(str(failure.value))
        assert reason["error_code"] == FIXTURE_INOTIFY_NOT_RETURNED_CODE, reason
        assert reason["leaked_instances"] == 1, reason
        assert reason["after"]["inotify_instances"] == baseline.inotify_instances + 1, reason
    finally:
        os.close(descriptor)

    # And it stays green once the instance is returned.
    assert assert_fixture_inotify_returned_to_baseline(baseline, label="negative-control") is None


def _vanished_group_snapshot(pid, generation):
    """A process-table snapshot that still lists a pid which has already exited."""

    return {
        pid: local_service_registry.ProcessTableEntry(
            ppid=1,
            pgid=pid,
            cpu_seconds=0.0,
            command="python vanished-service",
            start_time=44219,
            session_id=pid,
            start_identity="",
            spawn_generation="",
        ),
    }


def test_group_whose_occupants_all_exited_mid_proof_is_retired_not_unprovable(tmp_path, monkeypatch):
    """The exact gate failure: a daemon exiting between the snapshot and the live read.

    ``group_exists`` is derived from one ``ps`` snapshot while the spawn
    generation is read from ``/proc/<pid>/environ`` at a later instant.  A daemon
    that exits in between leaves the group listed with no occupant to classify,
    which previously raised "ownership could not be proven" and failed an
    otherwise clean test at teardown.
    """

    generation = "c" * 32
    signals = []
    registry = local_service_registry.LocalServiceRegistry(
        tmp_path,
        local_service_registry.LocalServiceSpec("fixture", "fixture.module", "fixture.sock", 1),
    )
    vanished_pid = 43220
    registry.spawn_ownership = local_service_registry.SpawnProcessOwnership(
        leader_pid=vanished_pid,
        process_group=vanished_pid,
        session_id=vanished_pid,
        generation_marker=generation,
        member_identities=((vanished_pid, "proc:44220"),),
    )
    monkeypatch.setattr(
        local_service_registry,
        "bounded_process_table",
        lambda: _vanished_group_snapshot(vanished_pid, generation),
    )
    # The process is gone, so both live reads fail.
    monkeypatch.setattr(local_service_registry, "process_spawn_generation", lambda _pid: None)
    monkeypatch.setattr(local_service_registry, "process_start_identity", lambda _pid: "")
    monkeypatch.setattr(
        gate_harness_module.os,
        "killpg",
        lambda process_group, signal_number: signals.append((process_group, signal_number)),
    )

    proof = registry.refresh_spawn_ownership_proof()

    # The stale snapshot still reports the group, and nothing was disproven.
    assert proof.group_exists is True
    assert proof.owned_member_identities == ()
    assert proof.disproven_occupants == ()

    owned = gate_harness_module.fixture_owned_process_group_exists(
        registry.spawn_ownership,
        label="fixture vanished group",
        proof=proof,
    )

    assert owned is False
    assert signals == []


def test_live_occupant_that_cannot_be_proven_still_refuses_to_signal(tmp_path, monkeypatch):
    """A still-present occupant is never signalled, and still fails closed."""

    generation = "d" * 32
    signals = []
    registry = local_service_registry.LocalServiceRegistry(
        tmp_path,
        local_service_registry.LocalServiceSpec("fixture", "fixture.module", "fixture.sock", 1),
    )
    live_pid = 43221
    registry.spawn_ownership = local_service_registry.SpawnProcessOwnership(
        leader_pid=live_pid,
        process_group=live_pid,
        session_id=live_pid,
        generation_marker=generation,
        member_identities=((live_pid, "proc:44221"),),
    )
    table = {
        43222: local_service_registry.ProcessTableEntry(
            ppid=1,
            pgid=live_pid,
            cpu_seconds=0.0,
            command="python unprovable-occupant",
            start_time=44222,
            session_id=live_pid,
            start_identity="proc:44222",
            spawn_generation="",
        ),
    }
    monkeypatch.setattr(local_service_registry, "bounded_process_table", lambda: table)
    # Generation unreadable, but the occupant is demonstrably still present.
    monkeypatch.setattr(local_service_registry, "process_spawn_generation", lambda _pid: None)
    monkeypatch.setattr(local_service_registry, "process_start_identity", lambda _pid: "proc:44222")
    monkeypatch.setattr(
        gate_harness_module.os,
        "killpg",
        lambda process_group, signal_number: signals.append((process_group, signal_number)),
    )

    proof = registry.refresh_spawn_ownership_proof()

    assert proof.owned_member_identities == ()
    assert proof.disproven_occupants == ((43222, "proc:44222"),)

    with pytest.raises(AssertionError) as failure:
        gate_harness_module.fixture_owned_process_group_exists(
            registry.spawn_ownership,
            label="fixture unprovable occupant",
            proof=proof,
        )

    reason = json.loads(str(failure.value))
    assert reason["error_code"] == gate_harness_module.LOCAL_SERVICE_OWNERSHIP_DISPROVEN_CODE
    assert reason["process_group"] == live_pid
    assert reason["disproven_occupants"] == [[43222, "proc:44222"]]
    assert signals == []


def test_browser_lease_blank_navigation_cannot_discard_diagnostics(monkeypatch):
    calls = []
    raw = SimpleNamespace(get=lambda url: calls.append(("raw navigation", url)))
    lease = object.__new__(browser_layout._BrowserDriverLease)
    object.__setattr__(lease, "_driver", raw)

    def reject(driver, **options):
        assert driver is lease
        assert options == {"require_js_debug_store": False}
        calls.append(("strict retirement",))
        raise AssertionError("retained JS canary")

    monkeypatch.setattr(browser_layout, "retire_browser_after_strict_diagnostic_gate", reject)
    with pytest.raises(AssertionError, match="retained JS canary"):
        lease.get("about:blank")
    assert calls == [("strict retirement",)]


def test_browser_lease_close_preserves_real_gesture_after_diagnostic_failure(monkeypatch):
    calls = []
    raw = SimpleNamespace(close=lambda: calls.append("real close"))
    lease = object.__new__(browser_layout._BrowserDriverLease)
    object.__setattr__(lease, "_driver", raw)

    def reject(driver, **options):
        assert driver is lease
        assert options == {"require_js_debug_store": False, "close_window": raw.close}
        calls.append("strict diagnostics")
        raw.close()
        raise AssertionError("secondary JS canary")

    monkeypatch.setattr(browser_layout, "retire_browser_after_strict_diagnostic_gate", reject)
    with pytest.raises(AssertionError, match="secondary JS canary"):
        lease.close()
    assert calls == ["strict diagnostics", "real close"]


def test_browser_reset_checks_every_secondary_realm_and_restores_primary(monkeypatch):
    current = ["primary"]
    calls = []
    raw = SimpleNamespace(window_handles=["primary", "bad", "clean"],
                          _yomux_primary_window_handle="primary")
    raw.switch_to = SimpleNamespace(window=lambda handle: current.__setitem__(0, handle))
    raw.close = lambda: calls.append(("real close", current[0]))
    lease = object.__new__(browser_layout._BrowserDriverLease)
    object.__setattr__(lease, "_driver", raw)

    def diagnose(_driver, **options):
        assert options == {"require_js_debug_store": False, "close_window": raw.close}
        calls.append(("diagnostics", current[0]))
        raw.close()
        if current[0] == "bad":
            raise AssertionError("secondary JS canary")

    monkeypatch.setattr(browser_layout, "retire_browser_after_strict_diagnostic_gate", diagnose)
    with pytest.raises(AssertionError, match="secondary JS canary"):
        browser_layout._reset_browser_windows(lease)
    assert calls == [("diagnostics", "bad"), ("real close", "bad"),
                     ("diagnostics", "clean"), ("real close", "clean")]
    assert current == ["primary"]


def test_browser_reset_preserves_primary_secondary_failures_and_replaces_invalid_driver(monkeypatch):
    calls = []
    lease = SimpleNamespace(execute_script=lambda _source: "http://fixture",
                            replace_after_invalid_session=lambda: calls.append("replace"))
    request = SimpleNamespace(node=SimpleNamespace(funcargs={"browser": lease}))

    def primary(*_args, **_options):
        calls.append("primary")
        raise browser_layout.WebDriverException("invalid session id")

    def profile(*_args, **_options):
        calls.append("profile")
        raise AssertionError("secondary diagnostic canary")

    monkeypatch.setattr(browser_layout, "retire_browser_after_strict_diagnostic_gate", primary)
    monkeypatch.setattr(browser_layout, "_reset_reused_browser_state", profile)
    with pytest.raises(BaseExceptionGroup) as failure:
        browser_layout.reset_reused_browser_after_test(request)
    assert failure.value.subgroup(browser_layout.WebDriverException) is not None
    assert failure.value.subgroup(AssertionError) is not None
    assert calls == ["primary", "profile", "replace"]


def test_browser_profile_cleanup_continues_after_secondary_diagnostic_failure(monkeypatch):
    calls = []
    driver = SimpleNamespace(_yomux_test_origins={"http://fixture"},
                             execute_cdp_cmd=lambda name, _args: calls.append(name),
                             delete_all_cookies=lambda: calls.append("cookies"),
                             get=lambda url: calls.append(url),
                             execute_script=lambda _source: calls.append("focus"),
                             set_window_size=lambda *_size: calls.append("size"))

    def fail_windows(_driver):
        calls.append("windows")
        raise AssertionError("secondary diagnostic canary")

    monkeypatch.setattr(browser_layout, "_reset_browser_windows", fail_windows)
    monkeypatch.setattr(browser_layout, "_FIXTURE_HTTP_BASE", None)
    monkeypatch.setattr(browser_layout, "remove_browser_test_new_document_scripts", lambda _driver: calls.append("scripts"))
    monkeypatch.setattr(browser_layout, "read_browser_console_log", lambda _driver: ())
    with pytest.raises(AssertionError, match="secondary diagnostic canary"):
        browser_layout._reset_reused_browser_state(driver, retired_origin="http://fixture")
    assert calls == ["scripts", "windows", "Storage.clearDataForOrigin", "cookies", "Browser.resetPermissions",
                     "Browser.setDownloadBehavior", "Emulation.setCPUThrottlingRate", "Emulation.clearDeviceMetricsOverride",
                     "Emulation.setEmulatedMedia", "about:blank", "focus", "size"]


@pytest.mark.parametrize("failed_target", [None, "primary", "secondary"])
def test_browser_document_script_registry_removes_on_own_target_and_preserves_failed_records(failed_target):
    class Driver:
        current_window_handle = "primary"
        window_handles = ["primary", "secondary"]

        def __init__(self):
            self.scripts = set()
            self.removed = []
            self.switch_to = SimpleNamespace(window=self.select)

        def select(self, handle):
            self.current_window_handle = handle

        def execute_cdp_cmd(self, command, payload):
            owner = (self.current_window_handle, "same-target-local-id")
            if command == "Page.addScriptToEvaluateOnNewDocument":
                self.scripts.add(owner)
                return {"identifier": owner[1]}
            assert command == "Page.removeScriptToEvaluateOnNewDocument"
            assert payload == {"identifier": owner[1]}
            if self.current_window_handle == failed_target:
                raise RuntimeError("target removal canary")
            assert owner in self.scripts, "wrong-target removal or duplicate cleanup"
            self.scripts.remove(owner)
            self.removed.append(owner)

    driver = Driver()
    identifier = browser_layout.register_browser_new_document_script(driver, "primary preload")
    driver.select("secondary")
    assert browser_layout.register_browser_new_document_script(driver, "secondary preload") == identifier
    with pytest.raises(AssertionError, match="expected one target owner"):
        browser_layout.remove_browser_new_document_script(driver, identifier)
    if failed_target is None:
        browser_layout.remove_browser_test_new_document_scripts(driver)
    else:
        with pytest.raises(RuntimeError, match="target removal canary"):
            browser_layout.remove_browser_test_new_document_scripts(driver)
    assert driver.current_window_handle == "secondary"
    expected = {(failed_target, identifier)} if failed_target else set()
    assert driver.scripts == expected
    assert set(driver._yomux_test_script_ids) == expected
    assert set(driver.removed) == {("primary", identifier), ("secondary", identifier)} - expected


def test_browser_document_script_registry_retires_closed_target_without_cdp_removal():
    calls = []

    class Driver:
        current_window_handle = "secondary"
        window_handles = ["primary", "secondary"]

        def execute_cdp_cmd(self, command, _payload):
            assert command == "Page.addScriptToEvaluateOnNewDocument"
            calls.append(("add", self.current_window_handle))
            return {"identifier": "secondary-preload"}

        def close(self):
            calls.append(("close", self.current_window_handle))
            self.window_handles = ["primary"]
            self.current_window_handle = "primary"

    driver = Driver()
    browser_layout.register_browser_new_document_script(driver, "secondary preload")
    driver.close()
    browser_layout.remove_browser_test_new_document_scripts(driver)
    assert driver._yomux_test_script_ids == []
    assert calls == [("add", "secondary"), ("close", "secondary")]


def test_stats_runtime_retires_every_target_before_server_after_page_failure():
    events = []

    class Browser:
        current_window_handle = "secondary"
        current_url = "http://fixture"
        window_handles = ["primary", "secondary"]

        def __init__(self):
            self.switch_to = SimpleNamespace(window=self.select)

        def select(self, target):
            self.current_window_handle = target

        def get(self, url):
            assert url == "about:blank"
            events.append(("retire", self.current_window_handle))
            self.current_url = url
            if self.current_window_handle == "primary":
                raise AssertionError("original retirement canary")

    class Process:
        def poll(self):
            return None

        def terminate(self):
            events.append(("server", "terminate"))

        def wait(self, timeout):
            events.append(("server", "wait"))

    class Wait:
        def __init__(self, driver, *_args, **_kwargs):
            self.driver = driver

        def until(self, predicate):
            assert predicate(self.driver)

    source = Path(__file__).with_name("test_browser_stats_widen.py").read_text()
    function = next(node for node in ast.parse(source).body
                    if isinstance(node, ast.FunctionDef) and node.name == "_retire_stats_runtime")
    scope = dict(browser_layout.__dict__, WebDriverWait=Wait,
                 stop_isolated_tmux_runtime=lambda _runtime: events.append(("tmux", "stop")))
    exec(compile(ast.Module(body=[function], type_ignores=[]), "stats-runtime-cleanup", "exec"), scope)
    with pytest.raises(AssertionError, match="original retirement canary"):
        scope["_retire_stats_runtime"](Browser(), SimpleNamespace(close=lambda: None), Process(), None, object())
    assert events == [("retire", "primary"), ("retire", "secondary"),
                      ("server", "terminate"), ("server", "wait"), ("tmux", "stop")]


@pytest.mark.parametrize("stage", ["headers", "body"])
@pytest.mark.parametrize("transition", ["dispose", "release", "publish"])
def test_refill_response_controller_fences_late_post_completion(stage, transition):
    source = Path(__file__).with_name("test_browser_stats_widen.py").read_text()
    owner = next(node for node in ast.parse(source).body
                 if isinstance(node, ast.FunctionDef) and node.name == "_assert_go_refill_browser_journey")
    assignment = next(node for node in owner.body if isinstance(node, ast.Assign)
                      and any(isinstance(target, ast.Name) and target.id == "controller_source" for target in node.targets))
    controller = ast.literal_eval(assignment.value.func.value).replace("__CONTROLLER_KEY__", json.dumps("fixture-control"))
    readiness_assignment = next(node for node in owner.body if isinstance(node, ast.Assign)
                                and any(isinstance(target, ast.Name) and target.id == "captured_response_script" for target in node.targets))
    readiness_source = ast.literal_eval(readiness_assignment.value)
    running_assignment = next(node for node in ast.walk(owner) if isinstance(node, ast.Assign)
                              and any(isinstance(target, ast.Name) and target.id == "running" for target in node.targets))
    assert isinstance(running_assignment.value, ast.Call) and running_assignment.value.func.attr == "until"
    assert any(isinstance(node, ast.Name) and node.id == "captured_response_script"
               for node in ast.walk(running_assignment.value.args[0]))
    runner = r"""
      const assert = require('node:assert/strict');
      const [source, readinessSource, stage, transition] = process.argv.slice(1);
      const deferred = () => {
        let resolve;
        const promise = new Promise(done => { resolve = done; });
        return {promise, resolve};
      };
      const watchdog = setTimeout(() => { throw new Error('refill response barrier did not complete'); }, 5000);
      (async () => {
        const headers = deferred(), body = deferred(), readingBody = deferred();
        const key = 'fixture-control';
        const storage = new Map([[key, JSON.stringify({held:true, running:null})]]);
        globalThis.window = globalThis;
        globalThis.location = new URL('http://fixture/');
        globalThis.localStorage = {
          getItem:name => storage.get(name) ?? null,
          setItem:(name,value) => storage.set(name,value),
          removeItem:name => storage.delete(name),
        };
        globalThis.fetch = () => headers.promise;
        new Function(source)();
        const readiness = () => new Function(readinessSource).call(window, key);
        const wrappedFetch = window.fetch;
        const response = {status:202, clone:() => ({text:() => {
          readingBody.resolve();
          return body.promise;
        }})};
        const pending = wrappedFetch('/api/stats-refill', {method:'POST'});
        if (stage === 'body') {
          headers.resolve(response);
          await readingBody.promise;
        }
        assert.equal(readiness(), false, 'optimistic pending UI cannot publish an operation while native response headers/body are held');
        if (transition === 'dispose') window[key]();
        if (transition === 'release') {
          const current = JSON.parse(localStorage.getItem(key));
          current.held = false;
          localStorage.setItem(key, JSON.stringify(current));
        }
        const acceptedBody = JSON.stringify({state:'running', operation_id:'actual-accepted-id'});
        headers.resolve(response);
        body.resolve(acceptedBody);
        assert.equal(await pending, response, 'native accepted response is always preserved');
        if (transition === 'dispose') {
          assert.equal(readiness(), false);
          assert.equal(localStorage.getItem(key), null, 'late response cannot resurrect retired controller');
          assert.notEqual(window.fetch, wrappedFetch, 'dispose restores the previous fetch owner');
        } else {
          const current = JSON.parse(localStorage.getItem(key));
          assert.equal(current.held, transition === 'publish', 'late body cannot undo explicit release');
          assert.equal(current.running, transition === 'publish' ? acceptedBody : null);
          if (transition === 'publish') {
            assert.deepEqual(readiness(), JSON.parse(acceptedBody), 'readiness publishes the exact native 202 operation only after capture');
            const replay = await wrappedFetch('/api/stats-refill');
            assert.equal(await replay.text(), acceptedBody, 'pending GET replays exact native accepted bytes');
          }
          window[key]();
          assert.equal(localStorage.getItem(key), null);
        }
      })().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => clearTimeout(watchdog));
    """
    result = subprocess.run(["node", "-e", runner, controller, readiness_source, stage, transition],
                            capture_output=True, text=True, timeout=10, check=False)
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.parametrize("failure", ["capture", "missing", "malformed", "duplicate", "console", "close"])
def test_close_diagnostic_failures_preserve_initial_evidence_and_actual_cleanup(failure):
    calls = []
    canary = {"type": "error", "message": "INITIAL_CLOSE_CANARY", "id": 1}
    snapshot = {"jsDebug": {"reachable": True, "isArray": True, "events": [canary], "errors": [canary],
                             "receiptBarrier": clean_browser_receipt_barrier()},
                "journey": {"reachable": False, "visitedSurfaces": []}}

    class Driver:
        prefix = ""

        def execute_script(self, _source, prefix):
            self.prefix = prefix
            if failure == "capture":
                raise RuntimeError("capture failure")
            return snapshot

        def get_log(self, _kind):
            if failure == "console":
                raise RuntimeError("console failure")
            if failure in {"capture", "missing"}:
                return []
            text = self.prefix + ("invalid" if failure == "malformed" else json.dumps(snapshot))
            entry = {"level": "INFO", "message": "console-api 1:1 " + json.dumps(text)}
            return [entry, entry] if failure == "duplicate" else [entry]

    def close():
        calls.append("actual close")
        if failure == "close":
            raise RuntimeError("close failure")

    with pytest.raises((AssertionError, BaseExceptionGroup)) as rejected:
        browser_console.retire_browser_after_strict_diagnostic_gate(Driver(), close_window=close)
    assert calls == ["actual close"]
    if failure != "capture":
        assert "INITIAL_CLOSE_CANARY" in repr(rejected.value)
    if failure in {"capture", "console", "close"}:
        assert failure + " failure" in repr(rejected.value)
