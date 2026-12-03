# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""HTTP-served browser coverage for the current render-only YO!stats client."""

import inspect
import json

from selenium.webdriver.common.by import By
from selenium.webdriver.common.actions.wheel_input import ScrollOrigin

from tests.browser_helpers.browser_layout import *  # noqa: F401,F403
from tests.helpers.browser_stats_coverage import _current_stats_fixture_html
from tools.stats_current import resolution as stats_resolution


def test_current_stats_fixture_uses_canonical_resolution_policy():
    source = inspect.getsource(_current_stats_fixture_html)
    assert "const matrix = [" not in source
    assert "window.__statsFixtureCapabilities" in source


# Shared tooling/fixture safety contract; this does not validate Python backend product behavior.
@pytest.mark.shared_tooling
def test_live_runtime_boot_fixture_exposes_exact_stats_capabilities_before_logs_render(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?debug=1&sessions=debug")
    observed = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        Promise.all([
          fetch('/api/stats-capabilities', {cache: 'no-store'}).then(response => response.json()),
          (async () => {
            document.querySelector('[data-js-debug-subtab="logs"]')?.click();
            return window.__yomuxTestWaitFor(
              () => {
                const view = document.querySelector('[data-js-debug-subview="logs"]');
                return view && !view.hidden && view.querySelector('.js-debug-logs-toolbar')
                  && view.querySelector('.js-debug-log-list') ? true : false;
              },
              {timeoutMs: 2000, intervalMs: 10, description: 'fixture Logs rendered assertion path'},
            );
          })(),
        ]).then(([capabilities, logsRendered]) => done({capabilities, logsRendered}))
          .catch(error => done({error: String(error?.stack || error)}));
        """
    )
    assert observed.get("error") is None, observed
    assert observed["capabilities"] == json.loads(json.dumps(stats_resolution.wire_capabilities()))
    assert observed["logsRendered"] is True, observed


def test_js_debug_client_work_counter_columns_align_in_visible_report(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?debug=1&sessions=debug")
    WebDriverWait(browser, 8).until(
        lambda driver: driver.execute_script(
            "return typeof debugClientPerfHtml === 'function' && typeof clientPerfSummary === 'function';"
        )
    )
    result = browser.execute_script(
        """
        const originalSummary = clientPerfSummary;
        clientPerfSummary = () => [
          {name:'focusSet',count:14,avgMs:1.9,maxMs:9.8},
          {name:'tabActivationPaint',count:3,avgMs:61.7,maxMs:122.7},
          {name:'tabberFullRefresh',count:419,avgMs:0.1,maxMs:0.5},
          {name:'tabberLayoutSync',count:1,avgMs:0.1,maxMs:0.1,rows:8},
          {name:'statsNoDataSweep',count:3054,avgMs:0,maxMs:0.8,rows:488028},
          {name:'sessionFilesRefresh',count:9,rows:42573,nodes:130,skipped:3},
        ];
        const host = document.createElement('div');
        host.style.width = '1000px';
        host.innerHTML = debugClientPerfHtml();
        document.body.append(host);
        const grid = host.querySelector('.js-debug-client-perf-grid');
        grid.style.gridTemplateColumns = '1fr';
        const rows = [...host.querySelectorAll('.js-debug-client-perf-row')];
        const offsets = marker => rows.map(row => {
          const text = row.firstChild;
          const start = text.textContent.indexOf(marker);
          const range = document.createRange();
          range.setStart(text, start);
          range.setEnd(text, start + marker.length);
          return range.getBoundingClientRect().left;
        });
        const result = {
          rows: rows.length,
          font: getComputedStyle(rows[0]).fontFamily,
          count: offsets('n='),
          average: offsets('avg='),
          maximum: offsets('max='),
        };
        host.remove();
        clientPerfSummary = originalSummary;
        return result;
        """
    )
    assert result["rows"] == 6, result
    assert "mono" in result["font"].lower(), result
    for column in ("count", "average", "maximum"):
        assert max(result[column]) - min(result[column]) < 0.1, {column: result[column]}


def test_stats_only_boot_keeps_stats_ready_without_unrelated_route_traffic(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?debug=1&sessions=debug&layout=left&tabs=left:__debug__",
        sessions=("debug",),
        terminal_only=True,
        stats_only=True,
    )
    result = WebDriverWait(browser, 15, poll_frequency=0.05).until(
        lambda driver: driver.execute_script(
            """
            if (typeof jsDebugHistoryReadiness === 'undefined'
                || jsDebugHistoryReadiness.phase !== 'ready') return false;
            const graph = document.querySelector('[data-js-debug-graph]');
            const rect = graph?.getBoundingClientRect();
            return graph && rect.width > 0 && rect.height > 0
              ? {
                  statsOnly: window.__fixtureStatsOnly === true,
                  graphWidth: rect.width,
                  graphHeight: rect.height,
                  statsFetches: window.__bootFetches.filter(item => item.path.startsWith('/api/stats')).length,
                  agentStatusFetches: window.__bootFetches.filter(item => item.path === '/api/stats-agent-status').length,
                }
              : false;
            """
        )
    )
    assert result["statsOnly"] is True, result
    assert result["statsFetches"] > 0, result
    assert result["agentStatusFetches"] > 0, result
    detail = browser.execute_script(
        """
        const node = document.querySelector('[data-js-debug-agent-window-detail="activity"]');
        return {text: node?.textContent?.trim() || '', state: node?.dataset?.jsDebugAgentWindowDetailState || null, body: document.body.innerText.slice(0, 1200)};
        """
    )
    assert detail["state"] == "current" and "2 agent windows across 1 sessions" in detail["text"], {"result": result, "detail": detail}
    non_stats_boot_fetches = browser.execute_script(
        """
        return window.__bootFetches.filter(item => !item.path.startsWith('/api/stats-'));
        """
    )
    assert non_stats_boot_fetches == [{
        "body": None,
        "method": "GET",
        "path": "/api/activity",
        "search": "?hours=24&visible=1&scope=all",
    }], non_stats_boot_fetches
    boot_failures = browser.execute_script(
        """
        return (typeof jsDebugFailureEvents === 'function' ? jsDebugFailureEvents() : []).filter(event => event.type === 'api');
        """
    )
    assert not boot_failures, boot_failures
    unrelated = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const paths = [
          '/api/settings', '/api/session-metadata', '/api/background/status',
          '/api/auto-approve', '/api/fs/index-status', '/api/watched-prs',
          '/api/update-status', '/api/chat/bootstrap', '/api/transcripts',
          '/api/unrelated-boot-route',
        ];
        Promise.all(paths.map(path => fetch(path, {cache: 'no-store'}).then(response =>
          response.json().then(body => ({path, status: response.status, body})))))
          .then(results => done(results))
          .catch(error => done({error: String(error)}));
        """
    )
    assert isinstance(unrelated, list), unrelated
    assert all(item["status"] == 404 and item["body"]["error"] == "stats-only fixture rejects unrelated route" for item in unrelated), unrelated
    unknown = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        apiFetchJson('/api/unrelated-boot-route', {cache: 'no-store'})
          .then(() => done({error: 'unexpected success'}))
          .catch(error => done({message: String(error?.message || error), status: error?.status || null}));
        """
    )
    assert unknown["status"] == 404, unknown
    unknown_failures = browser.execute_script(
        """
        return (typeof jsDebugFailureEvents === 'function' ? jsDebugFailureEvents() : [])
          .filter(event => event.endpoint === '/api/unrelated-boot-route');
        """
    )
    assert unknown_failures and unknown_failures[-1]["status"] == 404, unknown_failures
    readiness_after_unrelated_404 = browser.execute_script(
        """
        const graph = document.querySelector('[data-js-debug-graph]');
        const rect = graph?.getBoundingClientRect();
        return {
          phase: typeof jsDebugHistoryReadiness !== 'undefined' ? jsDebugHistoryReadiness.phase : null,
          graphWidth: rect?.width || 0,
          graphHeight: rect?.height || 0,
        };
        """
    )
    assert readiness_after_unrelated_404["phase"] == "ready", readiness_after_unrelated_404
    assert readiness_after_unrelated_404["graphWidth"] > 0 and readiness_after_unrelated_404["graphHeight"] > 0, readiness_after_unrelated_404
    browser.execute_script("clearJsDebugEvents();")


def test_current_stats_graph_keeps_vertical_scroll_across_owner_refresh(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?debug=1&sessions=debug")
    WebDriverWait(browser, 8).until(
        lambda driver: driver.execute_script(
            "return typeof recordJsDebugStatsSample === 'function' && document.querySelector('[data-js-debug-graph]') !== null"
        )
    )
    result = browser.execute_script(
        """
        const graph = document.querySelector('.js-debug-panel [data-js-debug-graph]');
        const view = graph.closest('.js-debug-graph-view');
        view.style.height = '220px';
        view.style.maxHeight = '220px';
        view.style.flex = '0 0 220px';
        const savedBuckets = new Map(jsDebugGraphBuckets);
        const maxTop = view.scrollHeight - view.clientHeight;
        if (maxTop < 80) return {ready: false, scrollHeight: view.scrollHeight, clientHeight: view.clientHeight};
        view.scrollTop = Math.max(0, maxTop - 10);
        const before = view.scrollTop;
        // A new server owner clears old history before the replacement snapshot arrives.
        clearJsDebugGraphData();
        refreshDebugGraphElement(graph, {force: true});
        const afterEmpty = view.scrollTop;
        savedBuckets.forEach((bucket, key) => jsDebugGraphBuckets.set(key, bucket));
        refreshDebugGraphElement(graph, {force: true});
        const afterReload = view.scrollTop;
        view.scrollTop = Math.max(0, view.scrollHeight - view.clientHeight - 10);
        const beforeUserInput = view.scrollTop;
        clearJsDebugGraphData();
        refreshDebugGraphElement(graph, {force: true});
        const afterEmptyInput = view.scrollTop;
        view.dispatchEvent(new WheelEvent('wheel', {bubbles: true, deltaY: 40}));
        savedBuckets.forEach((bucket, key) => jsDebugGraphBuckets.set(key, bucket));
        refreshDebugGraphElement(graph, {force: true});
        return {ready: true, before, afterEmpty, afterReload, beforeUserInput, afterEmptyInput, afterUserInput: view.scrollTop, maxTop};
        """
    )
    assert result["ready"] is True, result
    assert result["afterReload"] == result["before"], result
    assert result["afterUserInput"] == result["afterEmptyInput"] <= result["beforeUserInput"], result


def test_stats_only_graph_renders_live_green_edge_pulse(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?debug=1&sessions=debug&layout=left&tabs=left:__debug__",
        sessions=("debug",),
        terminal_only=True,
        stats_only=True,
    )
    result = WebDriverWait(browser, 15, poll_frequency=0.05).until(
        lambda driver: driver.execute_script(
            """
            const graph = document.querySelector('[data-js-debug-graph]');
            if (!graph || typeof jsDebugHistoryReadiness === 'undefined' || jsDebugHistoryReadiness.phase !== 'ready') return false;
            const pulse = graph.querySelectorAll('[data-js-debug-live-pulse]');
            const node = pulse[0];
            const style = node ? getComputedStyle(node) : null;
            return {
              pulseCount: pulse.length,
              animationName: style?.animationName || '',
              fill: style?.fill || '',
              pulseWidth: node?.getBoundingClientRect().width || 0,
              graphHidden: graph.offsetParent === null,
            };
            """
        )
    )
    assert result["pulseCount"] > 0, result
    assert result["animationName"] == "agent-status-opacity-pulse", result
    assert result["fill"] != "none", result
    assert result["pulseWidth"] >= 2, result
    assert result["graphHidden"] is False, result


def test_stats_only_activity_adopts_working_codex_marker_for_visible_terminal(browser, tmp_path):
    load_live_runtime_boot_fixture(
        browser,
        tmp_path,
        "?debug=1&sessions=1,debug&layout=left&tabs=left:__debug__,1",
        sessions=("1", "debug"),
        terminal_only=True,
        stats_only=True,
        auto_approve_payload={
            "agent_window_snapshot_revision": 1,
            "session_order": ["1"],
            "sessions": {
                "1": {
                    "target": "1",
                    "enabled": False,
                    "agent_windows": [{
                        "kind": "codex",
                        "state": "working",
                        "window_index": 0,
                        "window_label": "0:codex",
                        "pane_target": "%73",
                        "current": True,
                    }],
                },
            },
        },
    )
    result = WebDriverWait(browser, 15, poll_frequency=0.05).until(
        lambda driver: driver.execute_script(
            """
            const tab = document.querySelector('[data-pane-tab="1"]');
            const marker = tab?.querySelector('.session-agent-activity-marker');
            const dot = marker?.querySelector('.agent-window-status-dot');
            if (!tab || !marker || !dot) return false;
            return {
              state: dot.className,
              animationName: getComputedStyle(dot).animationName,
              ringAnimationName: getComputedStyle(dot, '::before').animationName,
              reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
              color: getComputedStyle(dot).color,
            };
            """
        )
    )
    assert "status-indicator--working" in result["state"], result
    assert "heartbeat-pulse" in result["state"], result
    # Working is the blue spinner: the dot stays still and its ::before ring rotates.
    assert "agent-window-status-dot--spinner" in result["state"], result
    assert result["animationName"] == "none", result
    assert result["ringAnimationName"] == ("none" if result["reducedMotion"] else "agent-status-spinner-rotate"), result


def test_current_stats_chromium_merges_historical_view_alias_tokens_under_source_tmux_names(browser, tmp_path):
    load_static_html_fixture(browser, tmp_path, "current-stats-aliases.html", _current_stats_fixture_html())
    browser.execute_script(
        """
        const fixture = window.__statsFixture;
        window.YOmuxStatsCurrent.setSessionAliases({
          '__yomux_view_7110_3a5ed04792596e3a0e3f43d1': 'yo7111',
          '__yomux_view_7110_6617c41d89676ea351c22c43': 'yo7110',
        });
        fixture.snapshotTransform = snapshot => {
          for (const bucket of snapshot.buckets) {
            const value = Number(Object.entries(bucket.series).find(([name]) => name.startsWith('agent_tokens_per_minute:'))?.[1].value || 0);
            const series = Object.fromEntries(Object.entries(bucket.series).filter(([name]) => !name.startsWith('agent_tokens_per_minute:')));
            Object.assign(series, {
              'agent_tokens_per_minute:yo7111': {value: 20, source_count: 1, first_timestamp: bucket.start, last_timestamp: bucket.start},
              'agent_tokens_per_minute:__yomux_view_7110_3a5ed04792596e3a0e3f43d1|1|%65|codex': {value: 30, source_count: 1, first_timestamp: bucket.start, last_timestamp: bucket.start},
              'agent_tokens_per_minute:__yomux_view_7110_6617c41d89676ea351c22c43|0|%55|codex': {value, source_count: 1, first_timestamp: bucket.start, last_timestamp: bucket.start},
            });
            bucket.series = series;
          }
          return snapshot;
        };
        """
    )
    started = browser.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        const fixture = window.__statsFixture;
        const root = document.getElementById('stats-root');
        fixture.start('stats').then(() => done({ok: true})).catch(error => done({
          error: String(error?.stack || error),
          generations: fixture.generationEvents.map(item => JSON.parse(item.dataset).requested_resolution),
          status: root.querySelector('[data-stats-current-state]')?.textContent || '',
          charts: [...root.querySelectorAll('[data-stats-chart]')].map(chart => chart.dataset.statsChart),
          rootHtml: root.innerHTML.slice(0, 1500),
          aliasSetter: typeof window.YOmuxStatsCurrent.setSessionAliases,
          failures: typeof jsDebugFailureEvents === 'function' ? jsDebugFailureEvents() : [],
        }));
        """
    )
    assert started.get("error") is None, started
    result = browser.execute_script(
        """
        const root = document.getElementById('stats-root');
        return {
          series: [...root.querySelectorAll('[data-stats-chart="agent-tokens"] [data-series]')].map(item => ({
            key: item.dataset.series,
            label: item.querySelector('title')?.textContent || '',
            values: [...item.querySelectorAll('[data-series-point]')].map(point => Number(point.dataset.pointValue)),
          })),
          legend: [...root.querySelectorAll('[data-stats-chart="agent-tokens"] [data-series-legend]')].map(item => item.textContent),
        };
        """
    )
    keys = {row["key"] for row in result["series"]}
    assert "agent_tokens_per_minute:yo7111" in keys, result
    assert "agent_tokens_per_minute:yo7110" in keys, result
    assert not any("__yomux_view_" in key for key in keys), result
    assert {"yo7110", "yo7111"}.issubset(set(result["legend"])), result


def test_graph_refresh_preserves_scroll_before_native_wheel(browser, tmp_path):
    load_live_runtime_boot_fixture(browser, tmp_path, "?debug=1&sessions=debug")
    WebDriverWait(browser, 8).until(lambda driver: driver.execute_script("return typeof refreshDebugGraphElement === 'function' && document.querySelector('.js-debug-panel [data-js-debug-graph]') !== null"))
    before = browser.execute_script("""
      const graph = document.querySelector('.js-debug-panel [data-js-debug-graph]');
      const owner = graph.closest('.js-debug-graph-view');
      owner.style.height = '240px'; owner.style.maxHeight = '240px'; owner.style.width = '240px';
      graph.style.minHeight = '1400px'; graph.style.minWidth = '1000px';
      owner.scrollTop = 180; owner.scrollLeft = 65;
      const before = {top:owner.scrollTop, left:owner.scrollLeft};
      const original = restoreElementScrollPosition;
      let deferredCalls = 0;
      restoreElementScrollPosition = function(...args) {deferredCalls++; return original(...args);};
      try {refreshDebugGraphElement(graph, {force:true});} finally {restoreElementScrollPosition = original;}
      window.__graphScrollAudit = {owner, before};
      return {before, after:{top:owner.scrollTop,left:owner.scrollLeft}, deferredCalls};
    """)
    assert before['before']['top'] == 180 and before['before']['left'] == 65, before
    assert before['after'] == before['before'] and before['deferredCalls'] == 0, before
    owner = browser.find_element(By.CSS_SELECTOR, '.js-debug-graph-view')
    ActionChains(browser).scroll_from_origin(ScrollOrigin.from_element(owner), 0, 140).perform()
    WebDriverWait(browser, 5).until(lambda driver: driver.execute_script("return window.__graphScrollAudit.owner.scrollTop > window.__graphScrollAudit.before.top"))
    after = browser.execute_async_script("""
      const done = arguments[arguments.length-1], owner = window.__graphScrollAudit.owner;
      const top = owner.scrollTop, left = owner.scrollLeft;
      requestAnimationFrame(() => requestAnimationFrame(() => done({top,left,settledTop:owner.scrollTop,settledLeft:owner.scrollLeft})));
    """)
    assert after['top'] > 180 and after['settledTop'] == after['top'] and after['settledLeft'] == after['left'], after
