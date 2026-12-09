# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""A JavaScript error in one tab reaches the server log, so YO!Stats > Logs shows it everywhere."""

import json

import pytest

from tests.browser_helpers.browser_console import acknowledge_and_consume_only_expected_js_debug_failures, read_browser_console_log
from tests.browser_helpers.browser_layout import WebDriverWait
from tests.browser_helpers.browser_layout import browser  # noqa: F401
from tests.isolated_dev_server import isolated_dev_server_factory  # noqa: F401


pytestmark = pytest.mark.browser


def browser_log_entries(server):
    _status, _headers, body = server.request('/api/logs')
    return [entry for entry in json.loads(body)['logs'] if entry.get('source') == 'browser']


def test_a_page_javascript_error_reaches_the_server_log_and_the_stats_logs_list(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('client-error-reports')
    request.addfinalizer(lambda: browser.get('about:blank'))
    session = server.tmux.sessions[0]
    browser.get(server.base_url + f'/?sessions={session}')
    WebDriverWait(browser, 30).until(lambda driver: driver.execute_script('return clientEventTransportState.connected === true'))

    # Chrome mutes errors from test-injected code, so the throw runs from a same-origin script,
    # loaded the way the page loads its editor bundles.
    browser.execute_script("""
      const source = "setTimeout(() => { throw new Error('client error report probe'); }, 0);";
      const script = document.createElement('script');
      script.src = URL.createObjectURL(new Blob([source], {type: 'text/javascript'}));
      document.head.appendChild(script);
    """)
    entries = WebDriverWait(browser, 15).until(lambda _: browser_log_entries(server))
    assert [(entry['level'], entry['category']) for entry in entries] == [('error', 'js')], entries
    assert entries[0]['message'].startswith('client error report probe\n'), entries

    # YO!Stats > Logs reads the same server list, so any tab shows it, not only the one that failed.
    shown = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      pollDebugLogs({force: true}).then(() => done(debugMergedLogRecords()
        .filter(record => record.source === 'browser' && record.owner === 'server')
        .map(record => ({level: record.level, category: record.category, message: record.message}))));
    """)
    assert shown == [{'level': 'error', 'category': 'js', 'message': entries[0]['message']}], shown

    errors = browser.execute_script("return jsDebugEvents.filter(event => event.type === 'error')")
    assert len(errors) == 1 and 'client error report probe' in json.dumps(errors[0]), errors
    acknowledge_and_consume_only_expected_js_debug_failures(browser, errors)
    console = [entry for entry in read_browser_console_log(browser) if entry['level'] in ('SEVERE', 'WARNING')]
    assert len(console) == 1 and 'client error report probe' in console[0]['message'], console
