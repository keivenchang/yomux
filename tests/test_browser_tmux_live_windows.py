# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Window changes made inside or outside the GUI reach every open page without a reload."""

import pytest

from selenium.webdriver import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from tests.browser_helpers.browser_layout import WebDriverWait

from tests.browser_helpers.browser_layout import browser  # noqa: F401
from tests.isolated_dev_server import isolated_dev_server_factory  # noqa: F401
from tests.tmux_runtime import run_isolated_tmux


pytestmark = pytest.mark.browser

WINDOW_INDEXES_SCRIPT = """
  const session = arguments[0];
  return [...new Set([...document.querySelectorAll('[data-window-session][data-window-index]')]
    .filter(node => node.dataset.windowSession === session)
    .map(node => node.dataset.windowIndex))].sort();
"""


def window_indexes(driver, session):
    return driver.execute_script(WINDOW_INDEXES_SCRIPT, session)


def open_session(browser, server, session):
    browser.get(server.base_url + '/?sessions=' + session)
    WebDriverWait(browser, 20).until(lambda driver: driver.execute_script(
        "return typeof tmuxSignalState !== 'undefined' && document.querySelector('.terminal .xterm') !== null"
        " && clientEventTransportState.connected === true"))


def tmux(server, *args):
    result = run_isolated_tmux(server.tmux, *args)
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


def test_window_created_outside_the_gui_appears_without_reload(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('live-windows-outside')
    request.addfinalizer(lambda: browser.get('about:blank'))
    session = server.tmux.sessions[0]
    open_session(browser, server, session)
    browser.execute_script('window.__liveWindowsMarker = true')
    tmux(server, 'new-window', '-d', '-t', f'={session}:', '-n', 'second', '/bin/bash')
    WebDriverWait(browser, 20).until(lambda driver: '1' in window_indexes(driver, session))
    assert browser.execute_script('return window.__liveWindowsMarker') is True
    tmux(server, 'kill-window', '-t', f'={session}:1')
    WebDriverWait(browser, 20).until(lambda driver: '1' not in window_indexes(driver, session))


def test_ctrl_b_c_typed_in_the_gui_terminal_adds_a_window(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('live-windows-ctrl-b-c')
    request.addfinalizer(lambda: browser.get('about:blank'))
    session = server.tmux.sessions[0]
    open_session(browser, server, session)
    browser.find_element(By.CSS_SELECTOR, '.terminal .xterm').click()
    ActionChains(browser).key_down(Keys.CONTROL).send_keys('b').key_up(Keys.CONTROL).send_keys('c').perform()
    WebDriverWait(browser, 20).until(lambda driver: '1' in window_indexes(driver, session))
    assert tmux(server, 'list-windows', '-t', f'={session}:', '-F', '#{window_index}').split() == ['0', '1']


def test_two_pages_both_see_a_new_window(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('live-windows-two-pages')
    request.addfinalizer(lambda: browser.get('about:blank'))
    session = server.tmux.sessions[0]
    first = browser.current_window_handle
    open_session(browser, server, session)
    browser.switch_to.new_window('window')
    second = browser.current_window_handle
    request.addfinalizer(lambda: (browser.switch_to.window(second), browser.close(), browser.switch_to.window(first)))
    open_session(browser, server, session)
    tmux(server, 'new-window', '-d', '-t', f'={session}:', '-n', 'both', '/bin/bash')
    for handle in (second, first):
        browser.switch_to.window(handle)
        WebDriverWait(browser, 20).until(lambda driver: '1' in window_indexes(driver, session))


def test_gui_does_not_count_its_control_client_as_attached(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('live-windows-hidden-control')
    request.addfinalizer(lambda: browser.get('about:blank'))
    session = server.tmux.sessions[0]
    open_session(browser, server, session)

    def clients():
        rows = tmux(server, 'list-clients', '-F', '#{client_control_mode}').split()
        return rows.count('1'), rows.count('0')

    # The server's own control client is attached and the GUI terminal is the one viewer.
    WebDriverWait(browser, 20).until(lambda driver: clients() == (1, 1))
    tmux(server, 'new-window', '-d', '-t', f'={session}:', '-n', 'second', '/bin/bash')
    WebDriverWait(browser, 20).until(lambda driver: '1' in window_indexes(driver, session))
    state = browser.execute_script("""
      const windows = tmuxSignalState.windows.filter(item => item.session === arguments[0]);
      return {clients: tmuxSignalState.clients.map(client => client.control_mode === true),
        attached: windows.map(item => item.session_attached), active: windows.map(item => item.active_clients)};
    """, session)
    assert state['clients'] == [False], state
    assert set(state['attached']) == {1}, state
    assert set(state['active']) <= {0, 1}, state
