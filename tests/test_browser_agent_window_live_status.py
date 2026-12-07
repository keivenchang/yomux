# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""A window that is not the current one shows its agent's live status without a reload."""

import json
import os
import sys
from pathlib import Path

import pytest

from selenium.webdriver.support.ui import WebDriverWait

from tests.browser_helpers.browser_layout import browser  # noqa: F401
from tests.isolated_dev_server import isolated_dev_server_factory  # noqa: F401
from tests.tmux_runtime import run_isolated_tmux


pytestmark = pytest.mark.browser

REPO_ROOT = Path(__file__).resolve().parents[1]
# The synthetic collector inventory takes an agent's kind from the last word of the session name.
MOCK_CLAUDE = f"exec -a claude {sys.executable} {REPO_ROOT / 'tools/mockers/claude.py'} --mock"

PAGE_WINDOW_STATE_SCRIPT = """
  const session = arguments[0], windowIndex = arguments[1];
  const rows = (autoApproveStates.get(session)?.agent_windows || []).filter(row => String(row.window_index) === windowIndex);
  const button = [...document.querySelectorAll('[data-window-session][data-window-index]')]
    .find(node => node.dataset.windowSession === session && node.dataset.windowIndex === windowIndex);
  return {rows: rows.map(row => row.state), working: Boolean(button?.querySelector('.status-indicator--working'))};
"""


def collector_environment(root):
    claude, codex = root / "claude", root / "codex"
    claude.mkdir(parents=True)
    codex.mkdir()
    return {
        "YOMUX_STATS_DISABLE_COLLECTORS": "0", "YOLOMUX_STATS_DISABLE_COLLECTORS": "0",
        "YOMUX_STATS_SYNTHETIC_HOST": "1", "YOMUX_STATS_SYNTHETIC_INVENTORY": "1",
        "YOMUX_CLAUDE_TRANSCRIPT_ROOT": str(claude), "YOMUX_CODEX_TRANSCRIPT_ROOT": str(codex),
        "YOMUX_OPENCODE_DATABASE": str(root / "absent-opencode.db"),
    }


def tmux(server, *args):
    result = run_isolated_tmux(server.tmux, *args)
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


def server_window_states(server, session, window):
    _status, _headers, body = server.request("/api/auto-approve")
    rows = json.loads(body)["sessions"].get(session, {}).get("agent_windows", [])
    return [row["state"] for row in rows if str(row["window_index"]) == window]


def start_mock_working(server, target):
    # The collector can list the window before the mock agent draws its composer. Keys typed in that
    # gap land on the bare terminal and the agent never reads them, so wait for its composer footer,
    # type the command, and submit it once the composer shows it.
    command = "mock working_labelled_composer"
    session, window = target.lstrip("=").rsplit(":", 1)
    WebDriverWait(server, 30).until(lambda owner: "? for shortcuts" in tmux(owner, "capture-pane", "-p", "-t", target))
    tmux(server, "send-keys", "-t", target, "-l", command)
    WebDriverWait(server, 30).until(lambda owner: command in tmux(owner, "capture-pane", "-p", "-t", target))
    tmux(server, "send-keys", "-t", target, "Enter")
    WebDriverWait(server, 30).until(lambda owner: server_window_states(owner, session, window) == ["working"])


def test_agent_started_in_a_background_window_after_load_shows_working_without_reload(
        browser, isolated_dev_server_factory, request, tmp_path):
    server = isolated_dev_server_factory("agent-window-live", env_overrides=collector_environment(tmp_path / "sources"))
    request.addfinalizer(lambda: browser.get('about:blank'))
    session = f"yt-{os.getpid()}-claude"
    tmux(server, "new-session", "-d", "-s", session, "-x", "120", "-y", "36", MOCK_CLAUDE)
    browser.get(server.base_url + "/?sessions=" + session)
    WebDriverWait(browser, 30).until(lambda driver: driver.execute_script(
        "return clientEventTransportState.connected === true && transcriptMetadataState.loaded === true"
        " && Boolean(autoApproveStates.get(arguments[0])?.agent_windows?.length)", session))
    browser.execute_script("window.__noReloadMarker = true")

    # The agent starts after the page loaded, in a window that is not the current one.
    tmux(server, "new-window", "-d", "-t", f"={session}:", "-n", "background", MOCK_CLAUDE)
    start_mock_working(server, f"={session}:1")

    WebDriverWait(browser, 30).until(lambda driver: driver.execute_script(PAGE_WINDOW_STATE_SCRIPT, session, "1") == {
        "rows": ["working"], "working": True,
    })
    assert browser.execute_script("return window.__noReloadMarker") is True


def test_background_window_that_finishes_while_pushes_are_missed_shows_idle_after_reconnect(
        browser, isolated_dev_server_factory, request, tmp_path):
    server = isolated_dev_server_factory("agent-window-missed", env_overrides=collector_environment(tmp_path / "sources"))
    request.addfinalizer(lambda: browser.get('about:blank'))
    session = f"yt-{os.getpid()}-claude"
    tmux(server, "new-session", "-d", "-s", session, "-x", "120", "-y", "36", MOCK_CLAUDE)
    browser.get(server.base_url + "/?sessions=" + session)
    WebDriverWait(browser, 30).until(lambda driver: driver.execute_script(
        "return clientEventTransportState.connected === true && transcriptMetadataState.loaded === true"
        " && Boolean(autoApproveStates.get(arguments[0])?.agent_windows?.length)", session))
    tmux(server, "new-window", "-d", "-t", f"={session}:", "-n", "background", MOCK_CLAUDE)
    start_mock_working(server, f"={session}:1")
    WebDriverWait(browser, 30).until(lambda driver: driver.execute_script(PAGE_WINDOW_STATE_SCRIPT, session, "1") == {
        "rows": ["working"], "working": True,
    })
    browser.execute_script("window.__noReloadMarker = true")

    # A frozen tab or a sleeping laptop receives no pushes while the agent finishes.
    browser.execute_script("clientEventTransportState.enabled = false; closeClientEventStream()")
    tmux(server, "respawn-pane", "-k", "-t", f"={session}:1", MOCK_CLAUDE)
    WebDriverWait(server, 30).until(lambda owner: server_window_states(owner, session, "1") == ["idle"])
    assert browser.execute_script(PAGE_WINDOW_STATE_SCRIPT, session, "1") == {"rows": ["working"], "working": True}

    # The stream comes back, as it does when the tab wakes up.
    browser.execute_script("installClientEventStream()")
    WebDriverWait(browser, 30).until(lambda driver: driver.execute_script(PAGE_WINDOW_STATE_SCRIPT, session, "1") == {
        "rows": ["idle"], "working": False,
    })
    assert browser.execute_script("return window.__noReloadMarker") is True


SET_PAGE_VISIBILITY_SCRIPT = """
  const state = arguments[0];
  if (!window.__visibilityOverride) {
    window.__visibilityOverride = true;
    Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => window.__pageVisibility});
    Object.defineProperty(document, 'hidden', {configurable: true, get: () => window.__pageVisibility === 'hidden'});
  }
  window.__pageVisibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
"""


@pytest.mark.parametrize("system_notifications", [False, True], ids=["quiet", "notifying"])
def test_background_window_that_finishes_while_the_tab_is_hidden_shows_idle_when_shown(
        browser, isolated_dev_server_factory, request, tmp_path, system_notifications):
    server = isolated_dev_server_factory("agent-window-hidden", env_overrides=collector_environment(tmp_path / "sources"))
    request.addfinalizer(lambda: browser.get('about:blank'))
    session = f"yt-{os.getpid()}-claude"
    tmux(server, "new-session", "-d", "-s", session, "-x", "120", "-y", "36", MOCK_CLAUDE)
    browser.get(server.base_url + "/?sessions=" + session)
    WebDriverWait(browser, 30).until(lambda driver: driver.execute_script(
        "return clientEventTransportState.connected === true && transcriptMetadataState.loaded === true"
        " && Boolean(autoApproveStates.get(arguments[0])?.agent_windows?.length)", session))
    if system_notifications:
        browser.execute_script("notificationDelivery.system = true")
    tmux(server, "new-window", "-d", "-t", f"={session}:", "-n", "background", MOCK_CLAUDE)
    start_mock_working(server, f"={session}:1")
    WebDriverWait(browser, 30).until(lambda driver: driver.execute_script(PAGE_WINDOW_STATE_SCRIPT, session, "1") == {
        "rows": ["working"], "working": True,
    })
    browser.execute_script("window.__noReloadMarker = true")

    browser.execute_script(SET_PAGE_VISIBILITY_SCRIPT, "hidden")
    tmux(server, "respawn-pane", "-k", "-t", f"={session}:1", MOCK_CLAUDE)
    WebDriverWait(server, 30).until(lambda owner: server_window_states(owner, session, "1") == ["idle"])

    browser.execute_script(SET_PAGE_VISIBILITY_SCRIPT, "visible")
    WebDriverWait(browser, 30).until(lambda driver: driver.execute_script(PAGE_WINDOW_STATE_SCRIPT, session, "1") == {
        "rows": ["idle"], "working": False,
    })
    assert browser.execute_script("return window.__noReloadMarker") is True


def test_background_window_that_finishes_behind_another_browser_tab_shows_idle_when_shown(
        browser, isolated_dev_server_factory, request, tmp_path):
    server = isolated_dev_server_factory("agent-window-behind", env_overrides=collector_environment(tmp_path / "sources"))
    request.addfinalizer(lambda: browser.get('about:blank'))
    session = f"yt-{os.getpid()}-claude"
    tmux(server, "new-session", "-d", "-s", session, "-x", "120", "-y", "36", MOCK_CLAUDE)
    browser.get(server.base_url + "/?sessions=" + session)
    WebDriverWait(browser, 30).until(lambda driver: driver.execute_script(
        "return clientEventTransportState.connected === true && transcriptMetadataState.loaded === true"
        " && Boolean(autoApproveStates.get(arguments[0])?.agent_windows?.length)", session))
    tmux(server, "new-window", "-d", "-t", f"={session}:", "-n", "background", MOCK_CLAUDE)
    start_mock_working(server, f"={session}:1")
    WebDriverWait(browser, 30).until(lambda driver: driver.execute_script(PAGE_WINDOW_STATE_SCRIPT, session, "1") == {
        "rows": ["working"], "working": True,
    })
    browser.execute_script("window.__noReloadMarker = true; window.__visibilityLog = [];"
                           " document.addEventListener('visibilitychange', () => window.__visibilityLog.push(document.visibilityState))")
    page = browser.current_window_handle
    browser.switch_to.new_window("tab")
    request.addfinalizer(lambda: browser.switch_to.window(page))
    tmux(server, "respawn-pane", "-k", "-t", f"={session}:1", MOCK_CLAUDE)
    WebDriverWait(server, 30).until(lambda owner: server_window_states(owner, session, "1") == ["idle"])
    browser.close()
    browser.switch_to.window(page)
    WebDriverWait(browser, 30).until(lambda driver: driver.execute_script(PAGE_WINDOW_STATE_SCRIPT, session, "1") == {
        "rows": ["idle"], "working": False,
    })
    assert browser.execute_script("return window.__visibilityLog") == ["hidden", "visible"]
    assert browser.execute_script("return window.__noReloadMarker") is True
