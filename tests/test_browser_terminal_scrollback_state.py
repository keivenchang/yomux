# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import pytest
from selenium.common.exceptions import TimeoutException
from tests.browser_helpers.browser_layout import WebDriverWait

from tests.browser_helpers.browser_layout import *  # noqa: F401,F403
from tests.browser_helpers.browser_layout import browser  # noqa: F401
from tests.isolated_dev_server import isolated_dev_server_factory  # noqa: F401
from tests.tmux_runtime import run_isolated_tmux

# Scroll routing reads the pane's alternate-screen state from the browser's tmux signal
# inventory. That inventory must describe every live session from page load on: a missing or
# partial inventory sends an alternate-screen pane's scroll into tmux copy-mode, which has no
# history there, so the user sees an empty position and cannot scroll until a window switch.

ROUTE_PROBE = '''
  const session = arguments[0];
  const item = terminals.get(session);
  const frames = [];
  const socket = item.socket;
  const send = socket.send;
  socket.send = function(data) { try { frames.push(JSON.parse(data)); } catch (_) { frames.push({raw: true}); } return send.call(this, data); };
  try {
    const handled = routeTerminalScrollLines(session, item.term, item.container, -3, {source: 'touch'});
    return {handled, frames: frames.map(frame => frame.type || 'raw'),
      queuedTmuxScroll: Boolean(item.scrollTimer) || Number(item.pendingScrollLines || 0) !== 0};
  } finally {
    socket.send = send;
    if (item.scrollTimer) { clearTimeout(item.scrollTimer); item.scrollTimer = null; }
    item.pendingScrollLines = 0;
  }
'''


@pytest.mark.browser
def test_alternate_screen_scroll_state_is_known_without_window_switch(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('scrollback-state', session_count=2)
    request.addfinalizer(lambda: browser.get('about:blank'))
    viewed, other = server.tmux.sessions[0], server.tmux.sessions[1]
    wait = WebDriverWait(browser, 20)

    def tmux(*args):
        result = run_isolated_tmux(server.tmux, *args)
        assert result.returncode == 0, result.stderr
        return result.stdout.strip()

    # Both panes run an alternate-screen program, as an agent TUI does.
    for session in (viewed, other):
        tmux('respawn-pane', '-k', '-t', f'={session}:', "printf '\\033[?1049h'; exec sleep 600")
    for session in (viewed, other):
        WebDriverWait(None, 10).until(lambda _, s=session: tmux('display-message', '-p', '-t', f'={s}:', '#{alternate_on}') == '1')

    browser.get(server.base_url + f'/?sessions={viewed}')
    wait.until(lambda driver: driver.execute_script('''
      return initialAppShellPainted && terminals.get(arguments[0])?.socket?.readyState===WebSocket.OPEN
        && terminals.get(arguments[0])?.term?.element?.classList.contains('xterm');
    ''', viewed))

    def alternate_known(session):
        return browser.execute_script('return sessionPaneIsAlternateScreen(arguments[0])', session)

    try:
        wait.until(lambda _: alternate_known(viewed) and alternate_known(other))
    except TimeoutException as error:
        raise AssertionError(browser.execute_script('''
          return {state: tmuxSignalState === null ? null : (tmuxSignalState.windows || []).map(w => w.session)};
        ''')) from error

    before = browser.execute_script(ROUTE_PROBE, viewed)
    assert before['handled'] is True, before
    assert 'tmux-scroll' not in before['frames'] and before['queuedTmuxScroll'] is False, before
    assert before['frames'], before

    # A window switch in another session reads back only that session. It must not erase what the
    # browser knows about the viewed session.
    browser.execute_async_script('''
      const done = arguments[arguments.length - 1];
      refreshTmuxWindowActiveFromSignals(arguments[0], {}).then(result => done(result), error => done(String(error)));
    ''', other)
    after_state = browser.execute_script('''
      return {viewed: sessionPaneIsAlternateScreen(arguments[0]), other: sessionPaneIsAlternateScreen(arguments[1]),
        sessions: Array.from(new Set((tmuxSignalState?.windows || []).map(w => w.session))).sort()};
    ''', viewed, other)
    assert after_state['viewed'] is True and after_state['other'] is True, after_state
    assert after_state['sessions'] == sorted([viewed, other]), after_state

    after = browser.execute_script(ROUTE_PROBE, viewed)
    assert 'tmux-scroll' not in after['frames'] and after['queuedTmuxScroll'] is False, after
    assert tmux('display-message', '-p', '-t', f'={viewed}:', '#{pane_in_mode}') == '0'
