const {
  assert,
  fs,
  UI_PINS,
  vm,
  FILE_EXPLORER_OPEN_INTENT_STORAGE_KEY_FOR_TEST,
  DEFAULT_TEST_SETTINGS,
  TestClassList,
  TestStyle,
  testDatasetKeyForAttribute,
  TestElement,
  TestFile,
  TestFormData,
  assertNoStandalonePrBadge,
  assertSingleCiBadge,
  loadYomux,
  fileExplorerClosedOptions,
  loadYomuxWithFileExplorerClosed,
  treeKeyEvent,
  tabElement,
  tabStrip,
  dragEvent,
  fileDragEvent,
  jsonResponse,
  flushAsyncWork,
  terminalLine,
  nestedSlots,
  parseUrl,
  canonical,
  makeFileTree,
  test,
  testAsync,
  runSuites,
  finishSuite,
} = require('./browser_helpers/layout_test_helper');

function layoutItemsAfterQueryRoundTrip(api, slots) {
  return [...api.layoutTabStatesFromParam(new URLSearchParams(`tabs=${api.layoutTabsParamValue(slots)}`).get('tabs')).values()].flatMap(state => state.tabs);
}

async function runLayoutRestoreSuite() {
  await testAsync('single event posts share retired-session acknowledgement and fenced batch refresh', async () => {
    const source = fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8');
    const start = source.indexOf('function postEvent(');
    const end = source.indexOf('\nfunction normalizeRole', start);
    const requests = [];
    const refreshes = [];
    let incarnation = 1;
    let missing = false;
    let responseOK = true;
    let release = null;
    let deferred = false;
    const context = vm.createContext({
      Promise, JSON,
      tmuxSessionLifecycleToken: session => ({session, incarnation}),
      tmuxSessionLifecycleTokenIsCurrent: token => token.incarnation === incarnation,
      apiFetch: (url, options) => {
        const body = JSON.parse(options.body);
        requests.push({url, body});
        const response = {
          ok: responseOK && (url === '/api/events' || !missing),
          json: async () => ({ok: true, events: missing ? [] : body.events,
            rejected_rows: missing ? [{index: 0, error: 'unknown session', session: 'one'}] : [],
            event_log_refresh_required: deferred}),
        };
        return deferred ? new Promise(resolve => { release = () => resolve(response); }) : Promise.resolve(response);
      },
      refreshEventLogsFromPush: target => { refreshes.push(target); return Promise.resolve([]); },
      refreshOpenEventLogs: () => { refreshes.push('unscoped'); return Promise.resolve([]); },
      console: {warn() {}},
    });
    vm.runInContext(source.slice(start, end), context);
    for (missing of [false, true]) {
      requests.length = 0;
      assert.equal(await context.postEvent('one', 'terminal_disconnected', 'closed', {}), true);
      assert.deepStrictEqual(canonical(requests), [{url: '/api/events', body: {events: [
        {session: 'one', type: 'terminal_disconnected', message: 'closed', details: {}},
      ]}}], 'an already removed session uses the batch acknowledgement instead of a failing single-event request');
    }
    responseOK = false;
    assert.equal(await context.postEvent('one', 'terminal_disconnected', 'closed', {}), false);
    responseOK = true;
    missing = false;
    deferred = true;
    refreshes.length = 0;
    const pending = context.postEvent('one', 'terminal_disconnected', 'old owner', {});
    assert.equal(typeof release, 'function');
    incarnation += 1;
    release();
    assert.equal(await pending, true, 'the server acknowledgement still settles the old event');
    assert.deepStrictEqual(refreshes, [], 'old completion cannot refresh the replacement session');
    const current = context.postEvent('one', 'terminal_disconnected', 'current owner', {});
    release();
    assert.equal(await current, true);
    assert.deepStrictEqual(canonical(refreshes), [{sessions: ['one']}], 'current owner retains the existing publication fallback');
  });

  test('topbar activity renders one fresh count snapshot per update', () => {
    const source = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    const htmlStart = source.indexOf('function globalActivityStatusLineHtml(');
    const htmlEnd = source.indexOf('\nfunction topbarActivityUsesMobileCountBalls(', htmlStart);
    const updateStart = source.indexOf('function updateTopbarActivityStatus(');
    const updateEnd = source.indexOf('\nconst attentionAnimationDelayProperty', updateStart);
    let calculations = 0;
    let running = 1;
    const node = {classList: {toggle() {}}, innerHTML: '', hidden: false};
    const context = vm.createContext({
      globalActivityCounts: () => { calculations += 1; return {total: 3, running, ask: 0, blocked: 0, attention: 0, idle: 3 - running}; },
      topbarActivityCountBallHtml: (count, tone) => `${tone}:${count}`,
      statusIndicatorInlineClasses: () => '', esc: String, t: (_key, args) => args.count,
      STATE_KEY: {working: 'working'}, document: {getElementById: () => node},
      topbarActivityUsesMobileCountBalls: () => false, topbarActivityVisibleCount: () => 3,
      syncTopbarActivityPlacement() {}, scheduleTopbarActionCapacity() {},
    });
    vm.runInContext(source.slice(htmlStart, htmlEnd) + '\n' + source.slice(updateStart, updateEnd), context);
    context.updateTopbarActivityStatus();
    assert.equal(calculations, 1, 'one update must not classify every agent window twice');
    assert.ok(node.innerHTML.startsWith('working:1'));
    running = 2;
    context.updateTopbarActivityStatus();
    assert.equal(calculations, 2, 'the next update must read a fresh snapshot');
    assert.ok(node.innerHTML.startsWith('working:2'));
    assert.ok(context.globalActivityStatusLineHtml().startsWith('working:2'));
    assert.equal(calculations, 3, 'standalone formatting still owns its snapshot');
  });

  test('JSONL rows preserve own prototype-named fields and keep missing cells empty', () => {
    const api = loadYomux();
    const source = '{"constructor":"explicit","__proto__":{"value":9}}\n{"ordinary":1}';
    const preview = api.jsonLinesTablePreview('/repo/keys.jsonl', source);
    assert.equal(preview.rows[1].cells[0].text, '');
    assert.equal(preview.rows[1].cells[1].text, '');
    const overflow = api.jsonLinesTablePreview('/repo/keys.jsonl', source, {maxColumns: 1});
    assert.equal(overflow.rows[0].overflow.title, '{"__proto__":{"value":9}}');
  });
  test('legacy browser storage keys migrate before reads and remain coordinated during transition', () => {
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      localStorage: {
        'yolomux.fileExplorerMode.v1': 'diff',
        'yomux.fileExplorerMode.v1': 'files',
        'yolomux.unknownState.v9': '{"opaque":true}',
        'yomux.conflictingState.v1': '{"canonical":true}',
        'yolomux.conflictingState.v1': '{"legacy":true}',
      },
      sessionStorage: {'yolomux.browserClient': 'existing-browser-id'},
    });
    assert.equal(api.fileExplorerModeForTest(), 'files', 'the canonical value wins when both storage namespaces exist');
    assert.equal(api.storageValueForTest('yomux.fileExplorerMode.v1'), 'files');
    assert.equal(api.storageValueForTest('yolomux.fileExplorerMode.v1'), 'diff', 'legacy keys remain available to open old tabs');
    assert.equal(api.storageValueForTest('yomux.unknownState.v9'), '{"opaque":true}', 'unknown opaque values copy without reinterpretation');
    assert.equal(api.storageValueForTest('yomux.conflictingState.v1'), '{"canonical":true}', 'canonical unknown values win over stale legacy values');
    assert.equal(api.sessionStorageValueForTest('yomux.browserClient'), 'existing-browser-id');
    api.rememberFileExplorerOpenIntentForTest(false);
    assert.equal(api.sessionStorageValueForTest('yomux.fileExplorerOpen.v1'), '0');
    assert.equal(api.sessionStorageValueForTest('yolomux.fileExplorerOpen.v1'), '0', 'new writes keep old tabs coordinated');
  });

  test('new bundle reads a cached legacy bootstrap element ID', () => {
    const api = loadYomux('', ['legacy-dom'], 'http:', 'Linux x86_64', 'admin', {
      bootstrapElementId: 'yolomux-bootstrap',
    });
    assert.deepStrictEqual([...api.sessionsForTest()], ['legacy-dom'], 'the legacy page identifier remains readable during cached-page transition');
  });

  test('paste upload lock observes an old tab lease written after namespace migration', () => {
    const legacyLock = {session: 'old-tab', expiresAt: Date.now() + 5000};
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      localStorage: {'yolomux.pasteUploadLock.v1': JSON.stringify(legacyLock)},
    });

    assert.equal(api.storageValueForTest('yomux.pasteUploadLock.v1'), JSON.stringify(legacyLock), 'bootstrap copies the legacy lease');
    api.storageSetForTest('yomux.pasteUploadLock.v1', JSON.stringify({session: 'new-tab', expiresAt: 0}));
    api.storageSetForTest('yolomux.pasteUploadLock.v1', JSON.stringify(legacyLock));
    assert.equal(api.beginPasteUploadForTest('new-tab'), false, 'a legacy-only refresh still blocks a new tab');
  });

  test('dynamic Git history tabs clean runtime state on close and restore from encoded URL items', () => {
    const api = loadYomux('', ['1']), item = api.gitDiffItemFor('/repo/src');
    assert.equal(api.resolveLayoutItem(item), item, 'encoded gitdiff URL items register through the dynamic descriptor');
    api.setGitDiffTabStateForTest(item, {path: '/repo/src', head: 'a'.repeat(40), commits: [{sha: 'a'.repeat(40)}]});
    const opened = api.layoutWithItems(api.emptyLayoutSlots(), [item]);
    assert.deepStrictEqual(layoutItemsAfterQueryRoundTrip(api, opened), [item], 'the real query decoder and per-tab decoder preserve the canonical encoded item exactly');
    api.applyLayoutSlotsForTest(opened, {focusSession: item, prune: false});
    assert.deepStrictEqual([api.dynamicVirtualLayoutItemsForTest().includes(item), api.gitDiffTabStateForTest(item)?.head], [true, 'a'.repeat(40)], 'URL restoration registers the item and preserves its history state');
    api.minimizePaneFromLayout(item);
    assert.deepStrictEqual([api.itemInLayout(item), api.dynamicVirtualLayoutItemsForTest().includes(item), api.gitDiffTabStateForTest(item)?.head], [false, true, 'a'.repeat(40)], 'minimize keeps the open Repo Diff and its history in Tabber');
    api.closeLayoutTabItem(item);
    assert.deepStrictEqual([api.dynamicVirtualLayoutItemsForTest().includes(item), api.gitDiffTabStateForTest(item)], [false, null], 'closing the last layout owner disposes the item and retained history state');
    assert.equal(api.resolveLayoutItem(item), item, 'Back or URL restore can recreate a disposed encoded item');
  });

  test('historical Editor URL state reconstructs immutable tuple state without touching the working-tree file state', () => {
    const api = loadYomux('', ['1']);
    const path = '/repo/src/app.js', fromRef = '1'.repeat(40), toRef = '2'.repeat(40);
    const item = api.historicalFileEditorItemFor(path, fromRef, toRef);
    const returnToItem = api.gitDiffItemFor('/repo');
    assert.equal(api.resolveLayoutItem(item), item);
    assert.deepStrictEqual(layoutItemsAfterQueryRoundTrip(api, api.layoutWithItems(api.emptyLayoutSlots(), [item])), [item], 'historical Editor tuple IDs survive both URL decoding layers');
    api.setOpenFileStateForTest(path, {kind: 'text', content: 'working', original: 'working', dirty: true});
    const restored = api.applyLayoutUrlEditorModeEntryForTest({path, item, mode: 'diff', diffFromRef: fromRef, diffToRef: toRef, historicalComparisonKind: 'merge-first-parent', returnToItem});
    assert.deepStrictEqual(canonical(restored), {path, item, mode: 'diff'});
    const historical = api.fileEditorStateForItemForTest(path, item);
    assert.deepStrictEqual([historical.historical, historical.diffPinnedFromRef, historical.diffPinnedToRef, historical.historicalComparisonKind], [true, fromRef, toRef, 'merge-first-parent']);
    assert.equal(historical.closeReturnToItem, returnToItem, 'historical URL restoration retains its originating Diff repo tab');
    api.applyLayoutSlotsForTest(api.layoutWithItems(api.emptyLayoutSlots(), [returnToItem, item]), {focusSession: item, prune: false});
    const snapshotMode = api.layoutUrlStateSnapshotForTest().editor.modes.find(mode => mode.item === item);
    assert.equal(snapshotMode.returnToItem, returnToItem, 'historical URL serialization retains its originating Diff repo tab');
    assert.equal(api.openFileStateForTest(path).content, 'working', 'historical URL restoration cannot overwrite unsaved working-tree content');
  });

  await testAsync('layout URL state restores the frozen Git history identity and disclosure focus through first scope binding', async () => {
    const api = loadYomux('', ['1']);
    const item = api.gitDiffItemFor('/repo/src');
    const sha = 'a'.repeat(40), head = 'f'.repeat(40);
    const state = api.setGitDiffTabStateForTest(item, {path: '/repo/src', head, snapshotCursor: 'opaque-zero', focusedSha: sha, loaded: true, loadAttempted: true});
    state.expanded.add(sha);
    api.gitDiffCommitRecordForTest(state, sha).collapsedDirectories = new Set(['/repo/src/lib']);
    api.resolveLayoutItem(item);
    api.applyLayoutSlotsForTest(api.layoutWithItems(api.emptyLayoutSlots(), [item]), {focusSession: item, prune: false});
    const snapshot = api.layoutUrlStateSnapshotForTest();
    assert.ok(snapshot.gitDiff, 'the shared layout state carries Git history tab identity');
    const restored = loadYomux('', ['1']);
    restored.applyLayoutUrlStateSeedForTest(snapshot);
    restored.resolveLayoutItem(item);
    const restoredState = restored.gitDiffTabStateForTest(item);
    assert.deepStrictEqual([restoredState.head, restoredState.snapshotCursor, restoredState.focusedSha], [head, 'opaque-zero', sha]);
    assert.deepStrictEqual([...restoredState.expanded], [sha]);
    assert.deepStrictEqual([...restoredState.commitRecords.get(sha).collapsedDirectories], ['/repo/src/lib']);
    assert.equal(restoredState.commitRecords.get(sha).detailKey, JSON.stringify(['', '', '', sha, '']));
    restored.setFetchForTest(() => Promise.resolve(jsonResponse({
      path: '/repo/src', repo: '/repo', relative_path: 'src', shallow_boundary: 'first-boundary', head,
      commits: [{sha, short: 'aaaaaaaaa', subject: 'restored'}], next_cursor: '', truncated: false,
    })));
    await restored.refreshGitDiffHistoryForTest(item, {refresh: true});
    const refined = restored.gitDiffTabStateForTest(item);
    assert.deepStrictEqual([...refined.expanded], [sha], 'the first history payload can bind an unresolved restored record without a repository identity');
    assert.deepStrictEqual([...refined.commitRecords.get(sha).collapsedDirectories], ['/repo/src/lib'], 'scope binding preserves restored directory disclosure state');
    assert.equal(refined.focusedSha, sha, 'scope binding preserves restored commit focus');
    assert.equal(refined.commitRecords.get(sha).detail, null, 'the unresolved scope has no detail payload to carry into the bound scope');
  });

  test('server-projected agent auth availability preserves the client tri-state decision', () => {
    const cases = [
      {loggedIn: true, available: true, disabled: false, detail: ''},
      {loggedIn: false, available: false, disabled: true, detail: 'Run codex login'},
      {loggedIn: null, available: true, disabled: false, detail: ''},
      {loggedIn: false, available: true, disabled: false, detail: ''},
      {loggedIn: true, available: false, disabled: true, detail: 'Run codex login'},
    ];
    for (const expected of cases) {
      const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
        availableAgents: ['codex'],
        agentAuth: {
          codex: {installed: true, logged_in: expected.loggedIn, available: expected.available},
        },
      });
      const fileMenu = api.appMenuTree().find(menu => menu.id === 'file');
      const codex = fileMenu.items.find(item => item.type === 'command-pair' && item.primary.label === 'new Codex').primary;
      assert.equal(codex.disabled, expected.disabled, `logged_in=${expected.loggedIn} uses available=${expected.available}`);
      assert.equal(codex.detail, expected.detail, `logged_in=${expected.loggedIn} renders the projected availability detail`);
    }
  });

  await testAsync('activity summary is fail-closed across missing and malformed bootstrap values', async () => {
    for (const activitySummary of [undefined, null, {}, {enabled: false}, {enabled: 1}, {enabled: 'true'}]) {
      const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {bootstrapOverrides: {activitySummary}});
      const requests = [];
      api.setFetchForTest((url) => {
        requests.push(String(url));
        return Promise.resolve(jsonResponse({sessions: {}, global: {lines: []}, session_order: []}));
      });
      assert.equal(api.activitySummaryEnabledForTest(), false);
      assert.equal(api.clientServerWatchStateForTest().activity_summary.visible, false);
      assert.equal(await api.refreshActivitySummaryForTest({force: true}), false);
      assert.equal(api.applyActivitySummaryPayloadFromPushForTest({sessions: {unexpected: {}}}), false);
      assert.deepEqual(requests, []);
      assert.equal(api.activitySummaryStateForTest().refreshing, false);
    }
  });

  test('activity-summary refresh triggers share one fail-closed owner', () => {
    const sources = [
      fs.readFileSync('static_src/js/yomux/05_i18n.js', 'utf8'),
      fs.readFileSync('static_src/js/yomux/80_info_panel.js', 'utf8'),
      fs.readFileSync('static_src/js/yomux/81_yoagent_panel.js', 'utf8'),
      fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8'),
      fs.readFileSync('static_src/js/yomux/99_client_event_transport.js', 'utf8'),
    ].join('\n');
    for (const trigger of ['localeChange', 'setInfoSessionFileLookbackHours', 'createYoagentPanel', 'activateYoagentPanel', 'clearYoagentConversation', 'repairClientEventReadyChannels', "type === 'activity_summary_ready'", "type === 'yoagent_skills_changed'"]) {
      assert.ok(sources.includes(trigger), `missing activity-summary trigger coverage for ${trigger}`);
    }
    assert.ok(/async function refreshActivitySummary[\s\S]*?if \(!activitySummaryEnabled\)[\s\S]*?return false;/.test(sources));
    assert.ok(/function applyActivitySummaryPayloadFromPush[\s\S]*?if \(!activitySummaryEnabled\) return false;/.test(sources));
  });

  test('focused-notification suppression posts a nonempty event message', () => {
    const source = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    assert.ok(/postEvent\(session, 'agent_window_transition_notification_suppressed_visible',\s*'[^']+'/.test(source));
  });

  test('JS debug failure classifier rejects stats warnings and errors but keeps info', () => {
    const api = loadYomux();
    api.clearJsDebugEventsForTest();
    api.recordJsDebugEventForTest('stats_history', {level: 'warning', message: 'stats warning'});
    api.recordJsDebugEventForTest('stats_history', {level: 'error', message: 'stats error'});
    api.recordJsDebugEventForTest('stats_history', {level: 'info', message: 'stats info'});

    const failures = api.jsDebugFailureEventsForTest().map(event => [event.type, event.level, event.message]);
    assert.deepStrictEqual(canonical(failures), [
      ['stats_history', 'warning', 'stats warning'],
      ['stats_history', 'error', 'stats error'],
    ]);
    assert.deepStrictEqual(canonical(api.jsDebugFailureEventsForTest('rejection')), []);
  });

  test('API and page-load observations retain bounded attribution and phase timings', () => {
    const api = loadYomux('', ['1'], 'http:', 'Mozilla/5.0 Chrome/140.0', 'admin', {
      bootstrapOverrides: {clientRevision: 'a25ff8ff3'},
    });
    const apiObservation = api.jsDebugCurrentObservationFromEventForTest({
      key: 'page-1:7',
      event: {
        type: 'api',
        ts: '2026-08-03T18:25:08.000Z',
        method: 'GET',
        url: '/api/session-metadata?force=1',
        requestId: 'r-web-page-1-7',
        status: 200,
        durationMs: 8553.6,
        requestBytes: 44,
        responseBytes: 1900000,
        connectionProtocol: 'h2',
        phaseTimings: {queueMs: 1.5, connectMs: 2.5, tlsMs: 1.25, ttfbMs: 8400, downloadMs: 100, applyRenderMs: 49.35},
      },
    });
    assert.deepStrictEqual(canonical(apiObservation.payload), {
      kind: 'api', endpoint: '/api/session-metadata', method: 'GET', request_id: 'r-web-page-1-7', status: 200,
      latency_ms: 8553.6, bytes: 1900044, queue_ms: 1.5, connect_ms: 2.5, tls_ms: 1.25,
      ttfb_ms: 8400, download_ms: 100, apply_render_ms: 49.35, connection_protocol: 'h2',
      journey_id: api.reloadJourneyIdForTest(), code_revision: 'a25ff8ff3', browser_family: 'chromium',
    });

    const pageObservation = api.jsDebugCurrentObservationFromEventForTest({
      key: 'page-1:load',
      event: {
        type: 'page_load',
        ts: '2026-08-03T18:25:09.000Z',
        url: '/?sessions=finder,debug',
        phaseTimings: {
          navigationMs: 4, bundleParseEvalMs: 31, firstPaintMs: 35,
          firstContentfulPaintMs: 38, firstApiMs: 42, fanoutMs: 80,
          interactiveMs: 240, appReadyMs: 240,
        },
        fanoutCount: 9,
        maxConcurrency: 6,
      },
    });
    assert.deepStrictEqual(canonical(pageObservation.payload), {
      kind: 'page_load', endpoint: '/', navigation_ms: 4, bundle_parse_eval_ms: 31,
      first_paint_ms: 35, first_contentful_paint_ms: 38, first_api_ms: 42,
      fanout_ms: 80, interactive_ms: 240, app_ready_ms: 240, fanout_count: 9,
      max_concurrency: 6, journey_id: api.reloadJourneyIdForTest(),
      code_revision: 'a25ff8ff3', browser_family: 'chromium',
    });
  });

  test('perceptual, operation, long-task, and upload-health observations are durable and path-free', () => {
    const api = loadYomux('', ['1'], 'http:', 'Mozilla/5.0 Firefox/142.0', 'admin', {
      bootstrapOverrides: {clientRevision: 'revision-7'},
    });
    const common = {
      journey_id: 'j-action-7', code_revision: 'revision-7', browser_family: 'firefox',
    };
    const cases = [
      [{type: 'finder_usable', ts: '2026-08-03T18:25:08.000Z', journeyId: 'j-action-7', durationMs: 120, entryCount: 4}, {kind: 'finder_usable', latency_ms: 120, entry_count: 4, ...common}],
      [{type: 'interaction', ts: '2026-08-03T18:25:08.000Z', journeyId: 'j-action-7', durationMs: 180, inputDelayMs: 70, processingMs: 50, presentationDelayMs: 60, interactionType: 'click'}, {kind: 'interaction', latency_ms: 180, input_delay_ms: 70, processing_ms: 50, presentation_delay_ms: 60, interaction_type: 'click', ...common}],
      [{type: 'operation_wait', ts: '2026-08-03T18:25:08.000Z', journeyId: 'j-action-7', durationMs: 3200, operationKind: 'session_files', outcome: 'ready', requestId: 'r-web-7'}, {kind: 'operation_wait', latency_ms: 3200, operation_kind: 'session_files', outcome: 'ready', request_id: 'r-web-7', ...common}],
      [{type: 'long_task', ts: '2026-08-03T18:25:08.000Z', journeyId: 'j-action-7', durationMs: 88.5}, {kind: 'long_task', latency_ms: 88.5, ...common}],
      [{type: 'heartbeat', ts: '2026-08-03T18:25:08.000Z', journeyId: 'j-action-7', durationMs: 8, bytes: 100, uploadQueueDepth: 17, uploadDrops: 2, uploadRetries: 3, instrumentationCostMs: 0.42}, {kind: 'heartbeat', latency_ms: 8, bytes: 100, upload_queue_depth: 17, upload_drops: 2, upload_retries: 3, instrumentation_cost_ms: 0.42, ...common}],
    ];
    for (const [event, expected] of cases) {
      const observation = api.jsDebugCurrentObservationFromEventForTest({key: `page:${event.type}`, event});
      assert.deepStrictEqual(canonical(observation.payload), expected);
      assert.equal(JSON.stringify(observation.payload).includes('/home/'), false);
      assert.equal(JSON.stringify(observation.payload).includes('?'), false);
    }
  });

  test('page milestones, Finder paint, input timing, and accepted-operation wait use browser monotonic time', () => {
    let now = 10;
    const api = loadYomux('', ['1'], 'http:', 'Mozilla/5.0 Chrome/140.0', 'admin', {
      performance: {
        now: () => now,
        getEntriesByType: type => type === 'paint' ? [
          {name: 'first-paint', startTime: 18},
          {name: 'first-contentful-paint', startTime: 24},
        ] : [],
      },
      bootstrapOverrides: {clientRevision: 'revision-8'},
    });
    api.setPageLoadProfileStateForTest({
      bundleEvalStartedAt: 5, bundleEvalEndedAt: 15, firstApiStartedAt: null,
      lastApiStartedAt: null, apiCount: 0, activeApiCount: 0, maxConcurrency: 0,
      emitted: false,
    });
    api.notePageLoadApiStartedForTest(30);
    api.notePageLoadApiStartedForTest(35);
    api.notePageLoadApiCompletedForTest();
    api.notePageLoadApiCompletedForTest();
    const page = api.pageLoadProfileEventForTest(200);
    assert.deepStrictEqual(canonical(page.phaseTimings), {
      navigationMs: 0, bundleParseEvalMs: 10, firstPaintMs: 18,
      firstContentfulPaintMs: 24, firstApiMs: 30, fanoutMs: 5,
      interactiveMs: 200, appReadyMs: 200,
    });
    assert.equal(page.fanoutCount, 2);
    assert.equal(page.maxConcurrency, 2);

    api.clearJsDebugEventsForTest();
    now = 300;
    const finderJourney = api.newFinderUsableJourneyForTest();
    now = 425;
    assert.equal(api.scheduleFinderUsableObservationForTest(new TestElement('finder-tree'), [{name: 'a'}], finderJourney), true);
    const finderEvent = api.jsDebugEventsForTest().find(event => event.type === 'finder_usable');
    assert.equal(finderEvent.durationMs, 125);
    assert.equal(finderEvent.entryCount, 1);

    const interaction = api.clientPerfInteractionEventForTest({
      name: 'click', startTime: 100, processingStart: 160, processingEnd: 220, duration: 180,
    });
    assert.deepStrictEqual(canonical({...interaction, journeyId: 'bounded'}), {
      journeyId: 'bounded', durationMs: 180, inputDelayMs: 60, processingMs: 60,
      presentationDelayMs: 60, interactionType: 'click',
    });

    api.clearJsDebugEventsForTest();
    now = 500;
    const record = api.registerApiOperationReceiptForTest({
      request: {id: 'r-web-operation-1'},
      operation: {id: 'operation-1', kind: 'test_operation', context: {}, cursor: {epoch: 'operation-epoch-1', seq: 0}},
    });
    now = 3700;
    assert.equal(api.applyApiOperationTerminalForTest({
      operation: {id: record.id, cursor: {epoch: 'operation-epoch-1', seq: 1}}, result: {state: 'ready'},
    }), true);
    const waitEvent = api.jsDebugEventsForTest().find(event => event.type === 'operation_wait');
    assert.equal(waitEvent.durationMs, 3200);
    assert.equal(waitEvent.operationKind, 'test_operation');
    assert.equal(waitEvent.requestId, 'r-web-operation-1');
  });

  test('long-task and Event Timing observers upload only bounded exemplars', () => {
    const observers = [];
    const pendingExemplars = [];
    class TestPerformanceObserver {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe(options) { this.options = options; }
    }
    const api = loadYomux('', ['1'], 'http:', 'Mozilla/5.0 Chrome/140.0', 'admin', {
      PerformanceObserver: TestPerformanceObserver,
      setTimeout(callback) { if (callback.name === "flushClientPerfDurableExemplar") pendingExemplars.push(callback); return 1; },
    });
    assert.deepStrictEqual(observers.map(observer => observer.options.type || observer.options.entryTypes[0]), ['longtask', 'event']);
    const longTaskObserver = observers.find(observer => observer.options.entryTypes?.[0] === 'longtask');
    const inputObserver = observers.find(observer => observer.options.type === 'event');
    longTaskObserver.callback({getEntries: () => Array.from({length: 30}, (_, index) => ({duration: 50 + index, name: 'self'}))});
    inputObserver.callback({getEntries: () => Array.from({length: 30}, (_, index) => ({duration: 16 + index, name: 'click', interactionId: index + 1}))});
    assert.equal(pendingExemplars.length, 2);
    pendingExemplars.forEach(callback => callback());
    const events = api.jsDebugEventsForTest();
    assert.equal(events.filter(event => event.type === 'long_task').length, 1);
    assert.equal(events.filter(event => event.type === 'interaction').length, 1);
  });

  test('resource timing never borrows a retained entry for a newer request', () => {
    const retained = {startTime: 100, responseEnd: 110, initiatorType: 'fetch'};
    const api = loadYomux('', ['1'], 'http:', 'Linux', 'admin', {
      performance: {now: () => 10000, getEntriesByName: () => [retained]},
    });
    assert.equal(api.jsDebugResourceTimingEntryForTest('/api/ping', {start: 10000, end: 10001}), null);
  });

  test('shared status writers retire overlay styles and preserve HTML markup', () => {
    const api = loadYomux();
    const status = api.testElementForId('status');
    api.showLayoutStatusForTest('blocked', 'danger');
    assert.equal(api.timedStatusNoticesForTest().at(-1), 'blocked', 'refusals use the existing timed notice');
    assert.equal(status.classList.contains('layout-status-danger'), false);
    api.showLayoutStatusForTest('Saved');
    assert.equal(api.statusKindForTest(), '');
    assert.equal(status.classList.contains('layout-status-visible'), false);
    assert.equal(status.getAttribute('aria-live'), 'polite');
    api.showLayoutStatusForTest('blocked', 'danger');
    api.setStatusHtmlForTest('<a href="/example">saved &amp; linked</a>');
    assert.equal(api.statusHtmlForTest(), '<a href="/example">saved &amp; linked</a>');
    assert.equal(api.statusKindForTest(), '');
    assert.equal(status.getAttribute('aria-live'), null);
  });

  await testAsync('shared index reconciliation is silent while operator add and remove use timed notices', async () => {
    const api = loadYomux();
    api.setFetchForTest(() => Promise.resolve(jsonResponse({status: 'ready', ok: true})));
    api.setClientSettingsPatchForTest({file_explorer: {indexed_dirs: ['/repo']}});
    api.reconcileIndexedDirsFromSettingForTest({initial: true});
    await flushAsyncWork();
    assert.deepStrictEqual([...api.timedStatusNoticesForTest()], [], 'startup reconciliation has no operator notice');
    api.setClientSettingsPatchForTest({file_explorer: {indexed_dirs: ['/other']}});
    api.reconcileIndexedDirsFromSettingForTest();
    await flushAsyncWork();
    assert.deepStrictEqual([...api.timedStatusNoticesForTest()], [], 'shared settings add/remove has no operator notice');
    api.setFileExplorerDirectoryIndexedForTest('/explicit', true);
    api.setFileExplorerDirectoryIndexedForTest('/explicit', false);
    assert.equal(api.timedStatusNoticesForTest().length, 2);
    assert.ok(api.timedStatusNoticesForTest()[0].includes('Indexed /explicit'));
    assert.ok(api.timedStatusNoticesForTest()[1].includes('/explicit'));
    await flushAsyncWork();
  });

  test('resource timing associates only one completed fetch within its native call window', () => {
    let entries = [];
    let now = 100;
    const api = loadYomux('', ['1'], 'http:', 'Linux', 'admin', {
      performance: {now: () => now, getEntriesByName: () => entries},
    });
    api.setFetchForTest(() => { now += 1; return Promise.resolve(); });
    const first = {};
    api.fetchApiRequestWithTimingForTest('/api/ping', {}, first);
    now = 10000;
    const second = {};
    api.fetchApiRequestWithTimingForTest('/api/ping', {}, second);
    const earlier = {startTime: 100.5, responseEnd: 20000, initiatorType: 'fetch'};
    const later = {startTime: 10000.5, responseEnd: 10010, initiatorType: 'fetch'};
    entries = [later];
    assert.equal(api.jsDebugResourceTimingEntryForTest('/api/ping', first), null, 'a later sibling may finish first');
    assert.equal(api.jsDebugResourceTimingEntryForTest('/api/ping', second), later);
    entries = [later, earlier];
    assert.equal(api.jsDebugResourceTimingEntryForTest('/api/ping', first), earlier);
    assert.equal(api.jsDebugResourceTimingEntryForTest('/api/ping', second), later);
    for (const invalid of [[], [{...later, responseEnd: 0}], [{...later, initiatorType: 'img'}],
      [{...later, startTime: NaN}], [later, {...later}]]) {
      entries = invalid;
      assert.equal(api.jsDebugResourceTimingEntryForTest('/api/ping', second), null);
    }
    entries = [later];
    const event = {};
    api.updateApiDebugResourcePhasesForTest(event, '/api/ping', 50, first);
    assert.equal(event.phaseTimings, undefined, 'header probes must not borrow a sibling while current headers/body are incomplete');
    assert.equal(event.connectionProtocol, undefined);
    assert.equal(api.jsDebugResourceTimingEntryForTest('/api/ping', undefined), null, 'synthetic responses have no native fetch window');
  });

  await testAsync('quiet requests and coarse-clock overlap never lend their entry to a sibling', async () => {
    let now = 2000;
    const entries = [{startTime: 2000, responseEnd: 2010, initiatorType: 'fetch'}];
    const api = loadYomux('', ['1'], 'http:', 'Linux', 'admin', {
      performance: {now: () => now, getEntriesByName: () => entries},
    });
    api.setFetchForTest(() => Promise.resolve(jsonResponse({ok: true})));
    await api.apiFetchJsonQuietForTest('/api/ping', {startupImmediate: true});
    const observed = {};
    api.fetchApiRequestWithTimingForTest('/api/ping', {}, observed);
    assert.equal(observed.ambiguous, true, 'debug suppression does not suppress native request ownership');
    assert.equal(api.jsDebugResourceTimingEntryForTest('/api/ping', observed), null);
    now = 3000;
    const separated = {};
    api.fetchApiRequestWithTimingForTest('/api/ping', {}, separated);
    entries[0] = {...entries[0], startTime: 3000};
    assert.equal(api.jsDebugResourceTimingEntryForTest('/api/ping', separated), entries[0]);
  });

  test('resource timing phases are non-overlapping and observation uploads stay below the route limit', () => {
    const api = loadYomux();
    const phases = api.jsDebugResourcePhaseTimingsForTest({
      startTime: 10, fetchStart: 12, connectStart: 13, secureConnectionStart: 14,
      connectEnd: 18, requestStart: 19, responseStart: 29, responseEnd: 39,
    }, 5);
    assert.deepStrictEqual(canonical(phases), {queueMs: 7, connectMs: 1, tlsMs: 4, ttfbMs: 10, downloadMs: 10});

    const entries = Array.from({length: 1000}, (_, index) => ({
      key: `page:${index}`,
      event: {
        type: 'api', ts: '2026-08-03T18:25:08.000Z', method: 'GET',
        url: `/api/session-metadata?force=1&padding=${'x'.repeat(400)}`,
        requestId: `r-web-page-${index}`, status: 200, durationMs: index,
        phaseTimings: {ttfbMs: index},
      },
    }));
    const batch = api.jsDebugObservationBatchForEntriesForTest(entries, {protocolVersion: 1, schemaGeneration: 1});
    assert.ok(batch.observations.length > 0 && batch.observations.length < entries.length);
    assert.ok(Buffer.byteLength(JSON.stringify(batch)) < 128 * 1024);
  });

  test('normal API requests carry distinct correlatable request ids', () => {
    const api = loadYomux();
    const first = {};
    const second = {};
    const firstId = api.applyApiRequestIdHeaderForTest('/api/ping', first);
    const secondId = api.applyApiRequestIdHeaderForTest('/api/ping', second);
    assert.match(firstId, /^r-web-/);
    assert.match(secondId, /^r-web-/);
    assert.notEqual(firstId, secondId);
    assert.equal(first.headers['X-YOmux-Request-ID'], firstId);
    assert.equal(second.headers['X-YOmux-Request-ID'], secondId);
    const supplied = {headers: {'X-YOmux-Request-ID': 'r-existing'}};
    assert.equal(api.applyApiRequestIdHeaderForTest('/api/ping', supplied), 'r-existing');
    assert.equal(supplied.headers['X-YOmux-Request-ID'], 'r-existing');
    const lowercaseCanonical = {headers: {'x-yomux-request-id': 'r-lowercase'}};
    assert.equal(api.applyApiRequestIdHeaderForTest('/api/ping', lowercaseCanonical), 'r-lowercase');
    assert.deepStrictEqual(Object.keys(lowercaseCanonical.headers), ['x-yomux-request-id'], 'plain header objects preserve canonical IDs case-insensitively without adding a duplicate key');
    const legacy = {headers: {'X-YOLOmux-Request-ID': 'r-legacy'}};
    assert.equal(api.applyApiRequestIdHeaderForTest('/api/ping', legacy), 'r-legacy', 'plain header objects accept valid transitional request IDs');
    assert.equal(legacy.headers['X-YOmux-Request-ID'], 'r-legacy', 'legacy request IDs are forwarded under the canonical header');
    const conflict = {headers: {'x-yomux-request-id': 'r-canonical', 'x-yolomux-request-id': 'r-legacy'}};
    assert.equal(api.applyApiRequestIdHeaderForTest('/api/ping', conflict), 'r-canonical', 'the canonical header wins a conflicting transitional value');
    assert.equal(api.applyApiRequestIdHeaderForTest('/static/codemirror.js', {}), '');
  });

  test('shared button builder owns attributes, accessibility state, dataset, and events', () => {
    const api = loadYomux();
    const clicks = [];
    const contexts = [];
    const button = api.makeButtonForTest({
      id: 'shared-button',
      className: 'shared-button-class',
      role: 'menuitemcheckbox',
      label: 'Shared',
      title: 'Shared title',
      ariaLabel: 'Shared aria',
      pressed: true,
      checked: true,
      disabled: true,
      hidden: true,
      dataset: {action: 'shared'},
      attributes: {'aria-haspopup': 'true', 'aria-expanded': 'false'},
      onClick: event => clicks.push(event.type),
      events: {contextmenu: event => contexts.push(event.type)},
    });
    assert.equal(button.id, 'shared-button');
    assert.equal(button.className, 'btn-base shared-button-class');
    assert.equal(button.type, 'button');
    assert.equal(button.textContent, 'Shared');
    assert.equal(button.title, 'Shared title');
    assert.equal(button.getAttribute('role'), 'menuitemcheckbox');
    assert.equal(button.getAttribute('aria-label'), 'Shared aria');
    assert.equal(button.getAttribute('aria-pressed'), 'true');
    assert.equal(button.getAttribute('aria-checked'), 'true');
    assert.equal(button.getAttribute('aria-haspopup'), 'true');
    assert.equal(button.getAttribute('aria-expanded'), 'false');
    assert.equal(button.dataset.action, 'shared');
    assert.equal(button.dataset.checked, 'true');
    assert.equal(button.disabled, true);
    assert.equal(button.hidden, true);
    button.listeners.get('click')[0]({type: 'click'});
    button.listeners.get('contextmenu')[0]({type: 'contextmenu'});
    assert.deepStrictEqual(clicks, ['click']);
    assert.deepStrictEqual(contexts, ['contextmenu']);
  });

  test('bindOnce keeps implementation sentinels out of DOM and supports disposal plus remount', () => {
    const api = loadYomux();
    const root = new TestElement('bind-once-root');
    const events = [];
    const install = () => {
      events.push('install');
      return () => events.push('dispose');
    };
    const first = api.bindOnceForTest(root, 'owner', install);
    const duplicate = api.bindOnceForTest(root, 'owner', install);
    assert.strictEqual(duplicate, first);
    assert.deepStrictEqual(events, ['install']);
    assert.deepStrictEqual({...root.dataset}, {}, 'implementation-only ownership is not serialized into replay DOM');
    assert.equal(first(), true);
    assert.equal(first(), false);
    const remounted = api.bindOnceForTest(root, 'owner', install);
    assert.notStrictEqual(remounted, first);
    assert.deepStrictEqual(events, ['install', 'dispose', 'install']);
  });

  test('scoped bind-once owns listeners across double-bind, dispose, and reconstructed DOM', () => {
    const api = loadYomux();
    const bind = root => api.bindScopedOnceForTest(root, 'click-owner', scope => (
      scope.ownEvent('click', root, 'click', () => { root.clickCount = (root.clickCount || 0) + 1; })
    ));
    const root = new TestElement('scoped-bind-root');
    const first = bind(root);
    assert.strictEqual(bind(root), first);
    assert.equal(root.listeners.get('click').length, 1);
    root.listeners.get('click')[0]();
    assert.equal(root.clickCount, 1);
    assert.deepStrictEqual({...root.dataset}, {});
    assert.equal(first(), true);
    assert.equal(root.listeners.get('click').length, 0);
    const reconstructed = new TestElement('scoped-bind-root');
    bind(reconstructed);
    assert.equal(reconstructed.listeners.get('click').length, 1);
    assert.deepStrictEqual({...reconstructed.dataset}, {}, 'replayed DOM carries no ownership sentinel');
  });

  test('shared control normalization covers raw app buttons without replacing component classes', () => {
    const api = loadYomux();
    const root = new TestElement('control-root');
    const primary = new TestElement('primary', 'button');
    primary.classList.add('component-action');
    const secondary = new TestElement('secondary', 'button');
    root.append(primary, secondary);
    assert.equal(api.normalizeAppOwnedControlsForTest(root).length, 2);
    assert.equal(primary.className, 'component-action btn-base');
    assert.equal(secondary.className, 'btn-base');
    api.normalizeAppOwnedControlsForTest(root);
    assert.equal(primary.className, 'component-action btn-base', 'normalization is idempotent');
  });

  test('panel-body reconciliation normalizes reconstructed controls before afterReplace', () => {
    const api = loadYomux();
    const body = new TestElement('reconstructed-panel-body');
    let observed = '';
    api.reconcilePanelBodyForTest({
      body,
      html: '<button>rebuilt</button>',
      replace(root) {
        root.children = [];
        root.appendChild(new TestElement('rebuilt-action', 'button'));
      },
      afterReplace(root) { observed = root.querySelector('button').className; },
    });
    assert.equal(observed, 'btn-base');
    assert.equal(body.querySelector('button').className, 'btn-base');
  });

  test('hover popovers use one child binding and dispose anchor plus child listeners', () => {
    const api = loadYomux();
    const anchor = new TestElement('hover-anchor');
    const popover = new TestElement('hover-child');
    const controller = api.createHoverPopoverForTest({anchor, popover, showDelay: 0, hideDelay: 0});
    assert.equal(anchor.listeners.get('pointerenter').length, 1);
    assert.equal(popover.listeners.get('pointerenter').length, 1);
    controller.openNow({});
    assert.equal(popover.listeners.get('pointerenter').length, 1, 'first open reuses the initial child binding');
    controller.dispose();
    assert.equal(anchor.listeners.get('pointerenter').length, 0);
    assert.equal(popover.listeners.get('pointerenter').length, 0);
  });

  test('panel popover bind-once disposal removes listeners before remount', () => {
    const api = loadYomux();
    const panel = new TestElement('panel-popover-owner');
    const zone = new TestElement('panel-popover-zone');
    zone.classList.add('panel-popover-zone');
    panel.appendChild(zone);
    const first = api.bindPanelPopoverForTest(panel);
    assert.strictEqual(api.bindPanelPopoverForTest(panel), first);
    assert.equal(zone.listeners.get('pointerenter').length, 1);
    first();
    assert.equal(zone.listeners.get('pointerenter').length, 0);
    api.bindPanelPopoverForTest(panel);
    assert.equal(zone.listeners.get('pointerenter').length, 1);
  });

  test('legacy DOM and expando binding sentinels cannot return', () => {
    const sources = fs.readdirSync('static_src/js/yomux')
      .filter(name => name.endsWith('.js'))
      .map(name => fs.readFileSync(`static_src/js/yomux/${name}`, 'utf8'))
      .join('\n');
    const retired = [
      'mdTaskBound', 'mdLinkBound', '__yomuxPreviewControlsBound', '__yomuxInfoPanelBound',
      '__yomuxEmptySpaceContextMenuBound', '__yomuxPaneDragBound', 'linkContextMenuBound',
      'fileExplorerHeaderActionsBound', 'clipboardPasteBound', 'hoverPopoverBound',
      'tabInteractionBound', 'pathInputBound', 'imagePreviewBound', 'tabberChromeBound',
      'tabberBound', 'popoverBound', 'changesBound', 'yoagentSessionLinksBound', 'terminalHandlersBound',
    ];
    for (const sentinel of retired) assert.equal(sources.includes(sentinel), false, `${sentinel} stays retired`);
    assert.equal((sources.match(/document\.createElement\(['"]button['"]\)/g) || []).length, 1, 'makeButton remains the only raw DOM button constructor');
    const dispatcher = fs.readFileSync('static_src/js/yomux/76_panel_dom_actions.js', 'utf8');
    assert.match(dispatcher, /function bindActionDispatcher[\s\S]*?normalizeAppOwnedControls\(parent\)/, 'delegated action roots normalize their controls');
  });

  test('frontend orchestration facades expose the registered runtime families', () => {
    const api = loadYomux();
    const debugPanel = api.debugRuntimeFacadeForTest('panel');
    assert.deepStrictEqual(Object.keys(debugPanel).sort(), ['createDebugPanel', 'renderDebugPanels', 'renderYoCostPanels']);
    assert.ok(Object.values(debugPanel).every(value => typeof value === 'function'));
    assert.deepStrictEqual(Object.keys(api.debugRuntimeFacadeForTest('observation')).sort(), [
      'disposeJsDebugCurrentObservationLifecycle',
      'flushJsDebugCurrentObservations',
      'installJsDebugCurrentObservationLiveness',
      'queueJsDebugCurrentObservation',
      'recordJsDebugClientEventsConnectionState',
      'recordJsDebugStatsSample',
      'scheduleJsDebugCurrentObservationFlush',
    ]);

    const mobileActions = api.terminalRuntimeFacadeForTest('mobile-accessory-actions');
    assert.deepStrictEqual(canonical(mobileActions), {
      primary: ['tmux-prefix', 'upload', 'backspace', 'more'],
      side: ['tab', 'shift', 'ctrl'],
      dpad: ['copy', 'command-v', 'arrow-up', 'tmux-scroll-up', 'arrow-left', 'enter', 'arrow-right', 'alt', 'arrow-down', 'tmux-scroll-down'],
    });
    assert.deepStrictEqual(Object.keys(api.terminalRuntimeFacadeForTest('panel')).sort(), ['createPanel', 'panelControlsHtml', 'relocalizeTerminalPanelChrome']);
    assert.deepStrictEqual(Object.keys(api.terminalRuntimeFacadeForTest('transport')).sort(), ['connectTerminalSocket', 'installClientEventStream', 'startSummaryStream', 'startTranscriptStream']);
    assert.deepStrictEqual(Object.keys(api.terminalRuntimeFacadeForTest('client-events')).sort(), ['disposeClientEventTransportLifecycle', 'handleClientPushEvent', 'installClientEventStream', 'queueClientPushEvent', 'syncClientEventDemand']);
    assert.deepStrictEqual(Object.keys(api.terminalRuntimeFacadeForTest('boot')).sort(), ['boot', 'installDevAutoReload', 'installReconnectResyncHandlers']);
  });

  test('migrated framed-panel binders dispose and remount one listener without DOM sentinels', () => {
    const api = loadYomux('', ['1']);
    const panel = api.appRootForTest().constructor === TestElement ? new TestElement('framed-panel') : api.appRootForTest();
    const first = api.bindPaneFrameControlsForTest(panel, '1');
    const duplicate = api.bindPaneFrameControlsForTest(panel, '1');
    assert.strictEqual(duplicate, first);
    assert.equal(panel.listeners.get('click').length, 1);
    assert.deepStrictEqual({...panel.dataset}, {});
    assert.equal(first(), true);
    assert.equal(panel.listeners.get('click').length, 0);
    api.bindPaneFrameControlsForTest(panel, '1');
    assert.equal(panel.listeners.get('click').length, 1);

    const history = new TestElement('history-panel');
    const historyFirst = api.bindSearchHistoryPanelForTest(history);
    const historyDuplicate = api.bindSearchHistoryPanelForTest(history);
    assert.strictEqual(historyDuplicate, historyFirst);
    assert.equal(history.listeners.get('submit').length, 1);
    assert.equal(history.listeners.get('click').length, 1);
    assert.deepStrictEqual({...history.dataset}, {});
    historyFirst();
    assert.equal(history.listeners.get('submit').length, 0);
    assert.equal(history.listeners.get('click').length, 0);
    api.bindSearchHistoryPanelForTest(history);
    assert.equal(history.listeners.get('submit').length, 1);
    assert.equal(history.listeners.get('click').length, 1);
  });

  test('saved Preferences layout state does not translate before i18n initialization', () => {
    const state = encodeURIComponent(JSON.stringify({
      v: 1,
      preferences: {collapsedSections: ['Appearance', 'File Explorer']},
    }));
    const api = loadYomux(`?state=${state}`, ['1']);
    assert.equal(api.i18nActiveLocaleId(), 'en');
  });

  test('HTTP transport warning recommends self-signed HTTPS', () => {
    const api = loadYomux();
    api.renderTransportWarning();
    const warning = api.httpsWarningForTest();
    assert.equal(warning.hidden, false);
    assert.ok(warning.dataset.tip.includes('Highly recommend that you restart with'));
    assert.ok(warning.dataset.tip.includes('./boot.sh --force 7770'));
    assert.ok(warning.dataset.tip.includes('./boot.sh --force 7770 --cert /path/fullchain.pem --key /path/privkey.pem'));
    assert.ok(!warning.dataset.tip.includes('python'));
    assert.ok(!warning.dataset.tip.includes('--self-signed'));
    assert.equal(warning.dataset.tip.includes('--host 0.0.0.0'), false);

    const secureApi = loadYomux('', ['1'], 'https:');
    secureApi.renderTransportWarning();
    assert.equal(secureApi.httpsWarningForTest().hidden, true);
  });

  test('session-file lookback options are one shared source', () => {
    const api = loadYomux('', ['1']);
    const expectedHours = [0.5, 1, 2, 4, 8, 12, 24, 48, 72, 96, 120, 144, 168, 192, 216, 240, 264, 288, 312, 336];
    const localJson = value => JSON.parse(JSON.stringify(value));
    assert.equal(api.sessionFileLookbackDefaultHoursForTest, 24);
    assert.deepStrictEqual(localJson(api.sessionFileLookbackHourValuesForTest), expectedHours);
    assert.deepStrictEqual(localJson(api.sessionFileLookbackOptionsForTest().map(option => option.hours)), expectedHours);
    assert.deepStrictEqual(localJson(api.sessionFileLookbackOptionsForTest().map(option => option.label)), ['30 min', '1 hour', '2 hours', '4 hours', '8 hours', '12 hours', '1 day', '2 days', '3 days', '4 days', '5 days', '6 days', '7 days', '8 days', '9 days', '10 days', '11 days', '12 days', '13 days', '14 days']);
    assert.equal(api.sessionFileLookbackLabelForTest(0.5), '30 min');
    assert.equal(api.normalizeSessionFileLookbackHoursForTest('336'), 336);
    assert.equal(api.normalizeSessionFileLookbackHoursForTest('0.5'), 0.5);
    assert.equal(api.normalizeSessionFileLookbackHoursForTest('365'), 24);
    assert.equal(api.normalizeSessionFileLookbackHoursForTest('365', 336), 336);
  });

  test('layout, terminal, YO!Agent, and popout chrome use locale keys', () => {
    const layoutStateSource = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    const layoutSource = fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8');
    const fileActionsSource = fs.readFileSync('static_src/js/yomux/45_file_explorer_actions.js', 'utf8');
    const panelSource = fs.readFileSync('static_src/js/yomux/78_panel_shell.js', 'utf8');
    const agentSource = fs.readFileSync('static_src/js/yomux/81_yoagent_panel.js', 'utf8');
    const markdownSource = fs.readFileSync('static_src/js/yomux/88_markdown_preview.js', 'utf8');
    const previewSource = fs.readFileSync('static_src/js/yomux/91_preview_popout.js', 'utf8');
    const panePopoutSource = fs.readFileSync('static_src/js/yomux/90_pane_popout.js', 'utf8');
    const terminalBootSource = [
      fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8'),
      fs.readFileSync('static_src/js/yomux/99_terminal_shortcuts_boot.js', 'utf8'),
    ].join('\n');

    for (const key of ['hidden', 'minimized', 'expanded', 'autoClosed', 'swapped']) {
      assert.ok(layoutSource.includes(`t('layout.status.${key}'`), `layout status ${key} resolves through the active locale`);
    }
    assert.ok(panelSource.includes("t('layout.status.hiddenNoRoom'"), 'layout overflow status resolves through the active locale');
    assert.ok(/function layoutModeStatusMessage[\s\S]*t\(`menu\.view\.layout\.\$\{normalized\}`\)/.test(layoutSource), 'layout mode status reuses the existing menu labels');
    assert.ok(/function dropPreviewLabel[\s\S]*layout\.drop\.swap[\s\S]*layout\.drop\.fullZone[\s\S]*layout\.drop\.fullSpan[\s\S]*layout\.drop\.takeOver/.test(layoutSource), 'drop-preview labels resolve through one localized semantic helper');
    assert.equal(/const stateDefs = \{[\s\S]*label: ['"]Needs approval/.test(layoutStateSource), false, 'state definitions do not retain a duplicate raw-English label source beside locale keys');
    assert.ok(/function summaryContextHtml[\s\S]*t\('common\.agentLabel'\)[\s\S]*t\('common\.transcript'\)[\s\S]*t\('yoagent\.action\.row\.pane'\)[\s\S]*t\('common\.field\.branch'\)[\s\S]*t\('popover\.repo'\)[\s\S]*t\('pref\.section\.github'\)[\s\S]*t\('info\.field\.linear'\)/.test(layoutSource), 'summary context reuses shared localized field labels');
    assert.ok(/function summaryAgentContextText[\s\S]*summary\.agentDetailsWithStatus[\s\S]*summary\.agentDetails/.test(layoutSource), 'summary agent details localize pid and status through one semantic template family');
    assert.ok(layoutSource.includes("summaryContextLine(t('popover.worktree'), worktreeDisplayText(git.worktree))"), 'summary context reuses the shared plain worktree formatter');
    assert.ok(panelSource.includes("return t('tab.terminal.short');") && panelSource.includes("t('terminal.tab.title'"), 'terminal labels resolve through shared locale keys');
    assert.ok(panelSource.includes("t('terminal.window.title', {name: label})") && panelSource.includes("t('terminal.window.previous')") && panelSource.includes("t('terminal.window.next')"), 'tmux direct and step controls localize from one window-label family');
    assert.ok(panelSource.includes("t('terminal.window.unnamed', {index: pane?.window ?? ''})") && panelSource.includes("t('terminal.window.pid', {pid: Math.floor(value)})"), 'tmux window fallbacks and PID metadata use semantic locale keys');
    assert.ok(panelSource.includes("window.prompt(t('common.renameNamed', {name: currentName}), currentName)"), 'fallback file rename prompt reuses the existing localized rename title');
    assert.ok(panelSource.includes('paneTabCloseLabel(item)') && panelSource.includes("t('finder.hideFromLayout', {name: itemLabel(item)})") && panelSource.includes('ariaLabel: label'), 'pane-tab close and hide labels share existing localized templates for title and aria text');
    assert.equal(/`(?:Close|hide|Hide) \$\{itemLabel\(item\)\}/.test(panelSource), false, 'pane-tab controls retain no raw-English close or hide label');
    assert.ok(fileActionsSource.includes("fileErrorMessageSnapshot(null, 'common.pathNotFound', {path: normalized})"), 'file inspection retains the shared missing-path locale descriptor for relocalization');
    assert.equal(fileActionsSource.includes('`path not found: ${path}`'), false, 'file inspection retains no raw-English missing-path copy');
    assert.ok(fileActionsSource.includes("tPlural('editor.status.selections', selections)") && fileActionsSource.includes("tPlural('editor.status.selectedChars', selectedChars)"), 'cursor selection counts use plural-aware locale families');
    assert.ok(fileActionsSource.includes("tPlural('editor.status.characters', count)"), 'text-file status uses the shared plural character family');
    assert.ok(/function codeMirrorPhraseValues\(\)[\s\S]*Find: t\('common\.find'\)[\s\S]*'replace all': t\('editor\.search\.replaceAll'\)[\s\S]*function codeMirrorLocaleExtensions[\s\S]*EditorState\.phrases\.of\(codeMirrorPhraseValues\(\)\)/.test(fileActionsSource), 'CodeMirror search chrome resolves through one phrase-map parent');
    const codeMirrorEditorSource = fs.readFileSync('static_src/js/yomux/92_codemirror_editor.js', 'utf8');
    assert.ok(/_cmLocaleCompartment[\s\S]*reconfigureCodeMirrorPanelLocale/.test(codeMirrorEditorSource), 'mounted CodeMirror editors reconfigure localized phrases without rebuilding the editor');
    assert.ok(/function trackCodeMirrorViews\(panel, api, views\)[\s\S]*panel\._cmViews = views\.filter\(Boolean\)/.test(codeMirrorEditorSource)
      && (codeMirrorEditorSource.match(/Array\.isArray\(panel\?\._cmViews\)/g) || []).length === 4
      && !/_cm(?:Theme|Blame|EditorOption|Locale)Views/.test(codeMirrorEditorSource), 'theme, blame, editor-option, and locale compartments consume one shared live CodeMirror view list');
    const preservationSource = codeMirrorEditorSource.slice(codeMirrorEditorSource.indexOf('function updateCodeMirrorViewPreservingState('), codeMirrorEditorSource.indexOf('\nfunction syncCodeMirrorDocument('));
    assert.ok(/function updateCodeMirrorViewPreservingState[\s\S]*view\.scrollSnapshot[\s\S]*update\(selection, scrollSnapshot\)[\s\S]*view\.dispatch\(\{selection/.test(preservationSource) && /function syncCodeMirrorDocument[\s\S]*updateCodeMirrorViewPreservingState[\s\S]*scrollSnapshot[\s\S]*function reconfigureCodeMirrorPanelLocale[\s\S]*updateCodeMirrorViewPreservingState[\s\S]*scrollSnapshot/.test(codeMirrorEditorSource), 'document sync and locale compartment refresh share one atomic selection/scroll preservation parent');
    assert.equal(/requestMeasure|requestAnimationFrame/.test(preservationSource), false, 'passive CodeMirror preservation has no deferred scroll restore race');
    assert.ok(/function codeMirrorSearchScrollFix[\s\S]*const scrollTop = view\.scrollDOM\?\.scrollTop \|\| 0;[\s\S]*view\.state\.selection\.main\.head !== head[\s\S]*scrollTop\) > 1[\s\S]*scrollIntoView\(head/.test(fileActionsSource), 'a delayed Find centering pass yields to a newer manual scroll or selection');
    assert.ok(/\.cm-searchMatch-selected[\s\S]*backgroundColor: 'var\(--editor-cursor\)'/.test(fileActionsSource), 'selected Find match reuses the live editor cursor color');
    const changesEditorSource = fs.readFileSync('static_src/js/yomux/86_changes_editor.js', 'utf8');
    assert.ok(/function preserveFileEditorPanelPassiveViewState[\s\S]*const scrollTop = scrollDOM.scrollTop[\s\S]*scrollDOM.scrollTop = scrollTop[\s\S]*captureFileEditorPanelViewState[\s\S]*function restoreFileEditorPanelViewState\(item, panel, options = \{\}\)[\s\S]*options\.restoreFocused !== true && options\.restoreFresh !== true[\s\S]*preserveFileEditorPanelPassiveViewState\(item, panel\)/.test(changesEditorSource), 'ordinary editor rerenders keep every live selection/scroll authoritative through the shared passive owner');
    assert.equal((fileActionsSource.match(/restoreFileEditorPanelViewState\(item, panel, \{restoreFocused: true\}\)/g) || []).length, 2, 'explicit disk replacement alone opts into restoring the captured focused editor snapshot');
    assert.ok(fileActionsSource.includes("t('editor.codemirrorBundleLoadFailed', {url})") && fileActionsSource.includes("t('editor.codemirrorBundleMissingExports')") && fileActionsSource.includes("t('editor.codemirrorBundleUnavailable', {detail, path: '/static/codemirror.js'})"), 'CodeMirror loader errors localize each leaf reason while retaining URL and path parameters');
    assert.equal(/CodeMirror bundle failed to load:|CodeMirror bundle missing critical exports|CodeMirror local bundle is unavailable or incomplete/.test(fileActionsSource), false, 'CodeMirror loader retains no raw-English visible reason');
    assert.ok(agentSource.includes("t('yoagent.details.auxiliaryTruncated')") && agentSource.includes("t('yoagent.intro.now')") && agentSource.includes("key: 'yoagent.details.backend'") && agentSource.includes("t('yoagent.recent.tmuxActivity'"), 'YO!Agent intro and recent chrome localize eagerly while detail rows retain locale descriptors');
    assert.ok(agentSource.includes("t('yoagent.tooltip.cwd'") && agentSource.includes("t('yoagent.tooltip.tmuxSilenceAlert')"), 'YO!Agent recent-session tooltip fields are localized');
    assert.ok(/const errorDescriptor = userMessageSnapshot[\s\S]*detail_messages: \[\{[\s\S]*key: 'status\.activitySummaryFailed',[\s\S]*params: \{error: errorDescriptor\}/.test(agentSource), 'activity-summary failures retain the shared localized status descriptor and nested server error');
    assert.equal(agentSource.includes('`activity summary unavailable: ${String(error)}`'), false, 'activity-summary fallback retains no raw-English headline');
    assert.ok(/function markdownImageUnavailableMessage\(path\)[\s\S]*t\('preview\.markdown\.imageUnavailable', \{path\}\)/.test(markdownSource), 'Markdown image failures share the existing localized fallback owner');
    assert.equal(markdownSource.includes('`Image unavailable: ${target.path || original}`'), false, 'Markdown image fallback retains no raw-English duplicate');
    assert.ok(previewSource.includes("doc.title = t('preview.popout.title', {name: basenameOf(path)});"), 'preview popout title reuses its existing locale key');
    assert.ok(/function panePopoutDefaultTitle[\s\S]*t\('pane\.popout\.title'[\s\S]*function writePanePopoutDocument[\s\S]*panePopoutDefaultTitle\(\)/.test(panePopoutSource), 'generic pane popouts share one localized fallback-title owner');
    assert.match(panePopoutSource, /window\.open\(`\/pane-popout\?item=\$\{encodeURIComponent\(item\)\}`, `yomux-pane-\$\{encodeURIComponent\(item\)\}`/, 'pane popouts use the renamed browser window namespace');
    assert.ok(/function writePanePopoutDocument[\s\S]*document\.querySelector\('meta\[name="viewport"\]'\)[\s\S]*viewport-fit=cover[\s\S]*<meta name="viewport" content="\$\{esc\(viewportContent\)\}">/.test(panePopoutSource), 'pane popouts inherit the shared mobile safe-area viewport contract');
    assert.ok(/function terminalTmuxWindowShortcut\(key, options = \{\}\)[\s\S]*terminalTmuxWindowShortcutDefs[\s\S]*t\(definition\.labelKey\)/.test(terminalBootSource), 'tmux prefix and Alt shortcuts share one lazy localized semantic classifier');
    assert.ok(/function terminalTmuxPrefixWindowShortcut[\s\S]*terminalTmuxWindowShortcut\(key, \{includePrefixOnly: true, includeNumbers: true\}\)[\s\S]*function terminalTmuxAltWindowShortcut[\s\S]*terminalTmuxWindowShortcut\(key\)/.test(terminalBootSource), 'tmux prefix and Alt wrappers contain no duplicated shortcut labels');
    assert.ok(/function infoDimensionCountText[\s\S]*tPlural\(infoDimensionCountKeys\[key\]/.test(terminalBootSource), 'YO!info child counts use plural-aware locale keys');
    for (const key of ['summary.stream.starting', 'summary.stream.summarizing', 'summary.stream.projectInventory', 'summary.stream.error', 'events.empty', 'events.loadFailedWithError', 'transcript.meta', 'transcript.lookupFailedWithError', 'status.devBundleReloading']) {
      assert.ok(terminalBootSource.includes(`'${key}'`), `${key} is resolved through the active locale`);
    }
    assert.equal(/No matches for|no events yet|failed to load events|transcript lookup failed:|dev: bundle changed|Starting structured Codex summary/.test(terminalBootSource), false, 'terminal boot user chrome contains no parallel raw-English copies from the audited paths');

    const sourceEnglish = JSON.parse(fs.readFileSync('static_src/locales/en.json', 'utf8'));
    assert.deepStrictEqual({
      bundleLoad: sourceEnglish['editor.codemirrorBundleLoadFailed'],
      bundleExports: sourceEnglish['editor.codemirrorBundleMissingExports'],
      bundleUnavailable: sourceEnglish['editor.codemirrorBundleUnavailable'],
      selectedOne: sourceEnglish['editor.status.selectedChars.one'],
      selectedOther: sourceEnglish['editor.status.selectedChars.other'],
      charactersOne: sourceEnglish['editor.status.characters.one'],
      charactersOther: sourceEnglish['editor.status.characters.other'],
      selectionOne: sourceEnglish['editor.status.selections.one'],
      selectionOther: sourceEnglish['editor.status.selections.other'],
    }, {
      bundleLoad: 'CodeMirror bundle failed to load: {url}',
      bundleExports: 'CodeMirror bundle is missing required exports',
      bundleUnavailable: 'CodeMirror local bundle is unavailable or incomplete: {detail}. Check {path}.',
      selectedOne: '{count} selected char',
      selectedOther: '{count} selected chars',
      charactersOne: '{count} character',
      charactersOther: '{count} characters',
      selectionOne: '{count} selection',
      selectionOther: '{count} selections',
    }, 'new CodeMirror and cursor-status locale families preserve their parameter contracts');

    const codeMirrorLocaleApi = loadYomux('', ['1']);
    codeMirrorLocaleApi.i18nSetCatalogForTest('cm-test', {
      'editor.search.all': 'ALL-T',
      'common.find': 'FIND-T',
      'editor.search.matchCase': 'CASE-T',
      'editor.search.regexp': 'REGEXP-T',
      'common.replace': 'REPLACE-T',
      'editor.search.replaceAll': 'REPLACE-ALL-T',
      'editor.search.wholeWord': 'WORD-T',
      'editor.search.wholeWordShort': 'WORD-SHORT-T',
      'editor.status.characters.one': '{count} glyph-T',
      'editor.status.characters.other': '{count} glyphs-T',
      'preview.find.close': 'CLOSE-T',
      'preview.find.next': 'NEXT-T',
      'preview.find.previous': 'PREVIOUS-T',
    });
    codeMirrorLocaleApi.setActiveLocaleForTest('cm-test');
    assert.deepStrictEqual(canonical(codeMirrorLocaleApi.codeMirrorPhraseValues()), {
      Find: 'FIND-T',
      Replace: 'REPLACE-T',
      next: 'NEXT-T',
      previous: 'PREVIOUS-T',
      all: 'ALL-T',
      'match case': 'CASE-T',
      regexp: 'REGEXP-T',
      'by word': 'WORD-T',
      'whole word short': 'WORD-SHORT-T',
      replace: 'REPLACE-T',
      'replace all': 'REPLACE-ALL-T',
      close: 'CLOSE-T',
    });
    assert.equal(codeMirrorLocaleApi.openFileStatus({kind: 'text', original: 'x'}).message, '1 glyph-T');
    assert.equal(codeMirrorLocaleApi.openFileStatus({kind: 'text', original: 'xy'}).message, '2 glyphs-T');

    const api = loadYomux('', ['1']);
    api.i18nSetCatalogForTest('terminal-test', {
      'common.tabs.one': '{count} tab test',
      'common.tabs.other': '{count} tabs test',
      'common.pathCount.one': '{count} path test',
      'common.pathCount.other': '{count} paths test',
      'terminal.window.next': 'next test',
      'terminal.window.previous': 'previous test',
      'terminal.window.last': 'last test',
    });
    api.setActiveLocaleForTest('terminal-test');
    assert.equal(api.infoDimensionCountTextForTest('tab', 2), '2 tabs test');
    assert.equal(api.infoDimensionCountTextForTest('path', 1), '1 path test');
    assert.equal(api.terminalTmuxAltWindowShortcutForTest('n').label, 'next test');
    assert.equal(api.terminalTmuxPrefixWindowShortcutForTest('p').label, 'previous test');
    assert.equal(api.terminalTmuxPrefixWindowShortcutForTest('l').label, 'last test');
    assert.equal(api.terminalTmuxAltWindowShortcutForTest('l'), null);
  });

  test('YO!info activity-summary lookback state uses shared options and refreshes activity summary', () => {
    const requests = [];
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      bootstrapOverrides: {activitySummary: {enabled: true}},
    });
    assert.equal(api.infoSessionFileLookbackHoursForTest(), 24, 'Info activity-summary lookback defaults to 24 hours');
    api.setTranscriptSessionOrderForTest(['external', '1']);
    api.setTranscriptInfoForTest('external', {
      project: {
        git: {
          root: '/repo/external',
          branch: 'main',
          other_branches: {branches: [{name: 'main', current: true, updated_ts: 20, subject: 'external tmux session'}]},
        },
      },
    });
    assert.deepStrictEqual(canonical(api.infoBranchRows().map(row => row.session)), ['external / no AI'], 'YO!info branch rows can render tabs outside the initial tab list');
    api.setFetchForTest(url => {
      requests.push(String(url));
      return Promise.resolve(jsonResponse({sessions: {}, global: {lines: []}, session_order: [], session_file_hours: 336}));
    });
    api.setInfoSessionFileLookbackHoursForTest(336);
    assert.equal(api.infoSessionFileLookbackHoursForTest(), 336);
    assert.ok(requests.some(url => {
      const parsed = new URL(url, 'http://localhost');
      return parsed.pathname === '/api/activity-summary'
        && parsed.searchParams.get('force') === '1'
        && parsed.searchParams.get('scope') === 'all'
        && parsed.searchParams.get('hours') === '336';
    }), 'changing Info lookback refreshes all-session activity summary with selected hours');
  });

  test('default layout places Finder beside three sessions', () => {
    const api = loadYomux('', ['1', '2', '3']);
    const layout = api.defaultLayoutForTest();
    assert.deepStrictEqual(canonical(layout), {
      tree: {split: 'row', pct: 22, children: [{slot: 'slot1'}, {split: 'row', pct: 50, children: [{slot: 'left'}, {slot: 'right'}]}]},
      panes: {
        slot1: {tabs: ['__finder__', '__differ__', '__tabber__'], active: '__finder__'},
        left: {tabs: ['1', '2'], active: '1'},
        right: {tabs: ['3'], active: '3'},
      },
    });
    const url = api.syncInitialLayoutUrlForTest();
    const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    assert.equal(params.get('sessions'), 'finder,1,3');
    assert.equal(params.get('layout'), 'row@22(slot1,row@50(left,right))');
    assert.equal(params.get('tabs'), 'slot1:@side-left,finder,differ,tabber;left:1,2;right:3');
  });

  test('empty default layout retains a Finder and placeholder pane', () => {
    const api = loadYomux('', []);
    const layout = api.defaultLayoutForTest();
    assert.deepStrictEqual(canonical(layout), {
      tree: {split: 'row', pct: 22, children: [{slot: 'slot1'}, {slot: 'left'}]},
      panes: {
        slot1: {tabs: ['__finder__', '__differ__', '__tabber__'], active: '__finder__'},
        left: {tabs: [], active: null, placeholder: true},
      },
    });
    const url = api.syncInitialLayoutUrlForTest();
    const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    assert.equal(params.get('layout'), 'row@22(slot1,left)');
    assert.equal(params.get('tabs'), 'slot1:@side-left,finder,differ,tabber;left:__empty_pane_v2__');
  });

  test('session URL order restores the active pane layout', () => {
    const api = loadYomux('?sessions=3,2,1', ['1', '2', '3']);
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {split: 'row', pct: 22, children: [{slot: 'slot1'}, {split: 'row', pct: 50, children: [{slot: 'left'}, {slot: 'right'}]}]},
      panes: {
        slot1: {tabs: ['__finder__', '__differ__', '__tabber__'], active: '__finder__'},
        left: {tabs: ['3', '2'], active: '3'},
        right: {tabs: ['1'], active: '1'},
      },
    });
  });

  test('legacy layout URL modes migrate to independent Finder Differ Tabber tabs', () => {
    for (const [mode, active] of [['files', '__finder__'], ['diff', '__differ__'], ['tabber', '__tabber__']]) {
      const restored = loadYomux(
        `?sessions=files,1&layout=row@22(slot1,left)&tabs=slot1:files;left:1&finder=${mode}`,
        ['1'],
        'http:',
        'Linux x86_64',
        'admin',
        {localStorage: {'yolomux.fileExplorerMode.v1': mode === 'tabber' ? 'files' : 'tabber'}},
      );
      assert.deepStrictEqual(canonical(restored.serialize(restored.currentSlots()).panes.slot1), {
        tabs: ['__finder__', '__differ__', '__tabber__'],
        active,
      }, `${mode} selects the matching independent file-surface tab ahead of localStorage`);
      const params = parseUrl(restored.syncInitialLayoutUrlForTest());
      assert.equal(params.has('finder'), false, 'new independent layouts no longer persist the merged-pane mode');
      const tabs = {
        __finder__: 'finder,differ,tabber',
        __differ__: 'finder,differ*,tabber',
        __tabber__: 'finder,differ,tabber*',
      }[active];
      assert.ok(params.get('tabs').includes(`slot1:@side-left,${tabs}`), `${mode} remains the active independent tab after serialization`);
    }

    const noFinder = loadYomuxWithFileExplorerClosed('?sessions=1&layout=left&tabs=left:1&finder=tabber', ['1']);
    const noFinderParams = parseUrl(noFinder.syncInitialLayoutUrlForTest());
    assert.equal(noFinderParams.has('finder'), false, 'closed Finder/Differ/Tabber state is omitted from the URL');
  });

  await testAsync('renamed tmux tab survives stale session rosters and queued Dockview adoption', async () => {
    const api = loadYomuxWithFileExplorerClosed('?sessions=1&layout=left&tabs=left:1', ['1', '2']);
    api.queueDockviewLayoutAdoptionForTest(api.dockviewJsonFromLayoutSlots(api.currentSlots()));
    api.replaceTmuxSessionInClient('1', '8002b', ['2']);
    const renamedPanes = {left: {tabs: ['8002b'], active: '8002b'}};
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), renamedPanes, 'rename immediately keeps the renamed tab open even when the returned roster omits it');
    await api.applyTranscriptsPayloadForTest({session_order: ['2'], sessions: {'2': {panes: []}}}, {refreshAuto: false, refreshContext: false, refreshActivity: false});
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), renamedPanes, 'a stale transcript push cannot drop the pending renamed tab');
    await api.applyTranscriptsPayloadForTest({session_order: ['2', '8002b'], sessions: {'2': {panes: []}, '8002b': {panes: []}}}, {refreshAuto: false, refreshContext: false, refreshActivity: false});
    assert.deepStrictEqual(canonical(api.pendingTmuxSessionNamesForTest()), ['8002b'], 'fresh server roster does not end the renamed-session grace window before tmux/socket state settles');
    api.adoptQueuedDockviewLayoutForTest();
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), renamedPanes, 'a stale queued Dockview adoption cannot restore the retired session identity');
  });

  await testAsync('session rename resolves only after its delayed layout realization', async () => {
    const api = loadYomuxWithFileExplorerClosed('?sessions=1&layout=left&tabs=left:1', ['1']);
    api.setFetchForTest(url => {
      const parsed = new URL(String(url), 'http://localhost');
      if (parsed.pathname === '/api/rename-session') {
        return Promise.resolve(jsonResponse({new_session: 'renamed', sessions: ['renamed'], ok: true}));
      }
      if (parsed.pathname === '/api/ensure-session') {
        return Promise.resolve(jsonResponse({session: 'renamed', created: false, ok: true}));
      }
      if (parsed.pathname === '/api/session-metadata') {
        return Promise.resolve(jsonResponse({session_order: ['renamed'], sessions: {renamed: {panes: []}}}));
      }
      return Promise.resolve(jsonResponse({ok: true}));
    });
    api.setDragSessionForTest('held-render');
    let resolved = false;
    const rename = api.renameTmuxSessionForTest('1', 'renamed').then(result => {
      resolved = true;
      return result;
    });
    await flushAsyncWork();

    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {
      left: {tabs: ['renamed'], active: 'renamed'},
    }, 'rename commits the desired layout while rendering is held');
    assert.equal(api.pendingPanelsRenderForTest(), true, 'the renamed layout still has a pending realization');
    assert.deepStrictEqual(canonical(api.layoutMutationSnapshotForTest()), {
      generation: 1,
      completed: 0,
      pending: 0,
    }, 'rename owns one consumed but incomplete layout receipt while realization is held');
    assert.equal(resolved, false, 'rename does not report success before the shared layout receipt');

    api.applyLayoutSlotsForTest(api.currentSlots());
    assert.equal(
      api.pendingLayoutRenderForTest().options.completionGeneration,
      1,
      'a generation-less render merged behind rename cannot erase its pending completion receipt',
    );

    api.endSessionDrag({});
    await flushAsyncWork();
    assert.equal(await rename, true, 'rename resolves after the pending layout render completes');
    assert.equal(api.pendingPanelsRenderForTest(), false, 'the shared scheduler consumed the renamed layout');
    assert.deepStrictEqual(canonical(api.layoutMutationSnapshotForTest()), {
      generation: 1,
      completed: 1,
      pending: 0,
    }, 'the realized layout publishes the same receipt generation');
  });

  await testAsync('session rename keeps a target pending when the returned roster is stale', async () => {
    const api = loadYomuxWithFileExplorerClosed('?sessions=source&layout=left&tabs=left:source', ['source']);
    api.setFetchForTest(url => {
      const parsed = new URL(String(url), 'http://localhost');
      if (parsed.pathname === '/api/rename-session') {
        return Promise.resolve(jsonResponse({new_session: 'missing-target', sessions: ['source'], ok: true}));
      }
      if (parsed.pathname === '/api/session-metadata') {
        return Promise.resolve(jsonResponse({session_order: ['unrelated'], sessions: {unrelated: {panes: []}}}));
      }
      if (parsed.pathname === '/api/auto-approve') {
        return Promise.resolve(jsonResponse({session_order: ['unrelated'], sessions: {}, rules: {}}));
      }
      return Promise.resolve(jsonResponse({ok: true}));
    });

    const result = await api.renameTmuxSessionForTest('source', 'missing-target');
    assert.equal(result, true, 'the successful rename commits while its roster confirmation is pending');
    // A roster read that started before the rename can complete after it with the old name.
    api.replaceTmuxSessionInClient('source', 'missing-target', ['source', 'missing-target']);
    assert.deepStrictEqual(canonical(api.sessionsForTest()), ['missing-target'], 'the stale source identity is retired while the new target remains pending');
    assert.deepStrictEqual(canonical(api.pendingTmuxSessionNamesForTest()), ['missing-target'], 'the renamed identity stays pending until an authoritative roster arrives');
    await api.applySessionMetadataPayloadForTest({
      session_order: ['source'],
      sessions: {source: {panes: []}},
    }, {refreshAuto: false, refreshActivity: false, refreshContext: false});
    assert.deepStrictEqual(canonical(api.sessionsForTest()), ['missing-target'], 'a delayed stale metadata response cannot restore the retired source');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {
      left: {tabs: ['missing-target'], active: 'missing-target'},
    }, 'the renamed tab remains usable while roster confirmation is pending');
  });

  test('authoritative rename roster drops the retired source identity', () => {
    const api = loadYomuxWithFileExplorerClosed('?sessions=source&layout=left&tabs=left:source', ['source']);
    const mutation = api.beginTmuxSessionLifecycleMutationForTest('rename', {session: 'source', newName: 'missing-target'});
    api.commitTmuxSessionLifecycleMutationForTest(mutation, {newName: 'missing-target'});
    api.replaceTmuxSessionInClient('source', 'missing-target', ['source', 'missing-target'], {authoritativeRoster: true});
    assert.deepStrictEqual(canonical(api.sessionsForTest()), ['missing-target'], 'the retired source is filtered while the renamed target remains pending');
  });

  await testAsync('successful session rename closes its dialog after layout realization', async () => {
    const source = fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8');
    assert.ok(
      /waitForLayoutMutationCompletion\(layoutGeneration\),[\s\S]*?ensureTerminalRunning\(renamed\)[\s\S]*?closeSessionRenameDialog\(\)/.test(source),
      'successful rename closes the popup only after layout and terminal convergence',
    );
  });

  await testAsync('layout mutation completion reports refusals and bounds every waiter', async () => {
    const timers = new Map();
    let nextTimer = 1;
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, milliseconds) {
        const id = nextTimer++;
        timers.set(id, {callback, milliseconds});
        return id;
      },
      clearTimeout(id) { timers.delete(id); },
    });
    const generation = api.beginLayoutMutationCompletionForTest();
    let resolutions = 0;
    const completion = api.waitForLayoutMutationCompletionForTest(generation, {timeoutMs: 25}).then(value => {
      resolutions += 1;
      return value;
    });
    assert.deepStrictEqual(canonical(api.completeLayoutMutationGenerationForTest(generation)), {
      generation,
      accepted: true,
      reason: 'completed',
    });
    assert.equal(await completion, generation);
    assert.equal(resolutions, 1, 'one begun generation resolves its waiter exactly once');
    assert.deepStrictEqual(canonical(api.completeLayoutMutationGenerationForTest(generation)), {
      generation,
      accepted: false,
      reason: 'already_settled',
    }, 'a refused duplicate completion is observable');
    assert.deepStrictEqual(canonical(api.completeLayoutMutationGenerationForTest(undefined)), {
      generation: 0,
      accepted: false,
      reason: 'invalid_generation',
    }, 'an invalid completion is reported instead of dropped');

    const pendingGeneration = api.beginLayoutMutationCompletionForTest();
    const layoutTimeout = api.waitForLayoutMutationCompletionForTest(pendingGeneration, {timeoutMs: 25});
    const layoutTimer = Array.from(timers.values()).find(timer => timer.milliseconds === 25);
    assert.ok(layoutTimer, 'layout waiter owns a deadline timer');
    layoutTimer.callback();
    await assert.rejects(layoutTimeout, error => error?.code === 'client_deadline_expired');

    const terminalTimeout = api.promiseWithDeadlineForTest(new Promise(() => {}), 40, 'terminal startup for renamed');
    const terminalTimer = Array.from(timers.values()).find(timer => timer.milliseconds === 40);
    assert.ok(terminalTimer, 'terminal convergence owns an independent deadline timer');
    terminalTimer.callback();
    await assert.rejects(terminalTimeout, error => error?.code === 'client_deadline_expired' && error?.subject === 'terminal startup for renamed');
  });

  await testAsync('server-successful superseded rename remains a committed mutation outcome', async () => {
    const api = loadYomux('', ['1', '2']);
    api.setFetchForTest(url => {
      const parsed = new URL(String(url), 'http://localhost');
      if (parsed.pathname === '/api/session-metadata') {
        return Promise.resolve(jsonResponse({session_order: ['renamed', '2'], sessions: {renamed: {panes: []}, '2': {panes: []}}}));
      }
      if (parsed.pathname === '/api/auto-approve') {
        return Promise.resolve(jsonResponse({session_order: ['renamed', '2'], sessions: {}, rules: {}}));
      }
      return Promise.resolve(jsonResponse({ok: true}));
    });
    let resolveRequest;
    let clientCommits = 0;
    const result = api.runTmuxSessionMutationForTest(
      'rename',
      {session: '1', newName: 'renamed'},
      () => new Promise(resolve => { resolveRequest = resolve; }),
      async () => { clientCommits += 1; },
    );
    await flushAsyncWork();
    const replacement = api.beginTmuxSessionLifecycleMutationForTest('kill', {session: '2'});
    api.commitTmuxSessionLifecycleMutationForTest(replacement);
    resolveRequest({new_session: 'renamed', sessions: ['renamed', '2']});
    assert.equal(api.applyTmuxRosterPayloadForTest({
      server_epoch: 'rename-server',
      session_order: ['renamed', '2'],
      roster_generation: 1,
      topology_generation: 1,
      renames: [{old_session: '1', new_session: 'renamed'}],
    }), true, 'the backend roster push converges the committed rename');
    const outcome = await result;
    assert.equal(outcome.committed, true, 'the successful server response remains committed');
    assert.equal(outcome.clientCommitted, false, 'the superseded client transaction does not overwrite newer topology');
    assert.equal(outcome.superseded, true);
    assert.equal(clientCommits, 0);
  });

  test('renaming a tmux tab preserves a YO!stats tab in its existing Vertical Side Pane', () => {
    const api = loadYomuxWithFileExplorerClosed('?sessions=5&layout=left&tabs=left:5', ['5']);
    api.setLayoutSlotsForTest({
      [api.layoutTreeKey]: {split: 'row', pct: 28, children: [api.leafNode('side'), api.leafNode('main')]},
      side: api.paneStateWithTabs([api.finderItemId, api.debugPaneItemId], api.debugPaneItemId, {kind: api.paneRoleSide, side: api.paneSideLeft}),
      main: api.paneStateWithTabs(['5'], '5'),
    });
    const topologyBefore = JSON.stringify(api.currentSlots()[api.layoutTreeKey]);

    api.replaceTmuxSessionInClient('5', 'Yi Qin', ['Yi Qin']);

    const slots = api.currentSlots();
    assert.equal(JSON.stringify(slots[api.layoutTreeKey]), topologyBefore, 'a rename preserves the existing pane tree and split sizes');
    assert.deepStrictEqual(canonical(api.serialize(slots).panes), {
      side: {tabs: [api.finderItemId, api.debugPaneItemId], active: api.debugPaneItemId},
      main: {tabs: ['Yi Qin'], active: 'Yi Qin'},
    }, 'a rename changes only the tmux item identity, not side-pane membership');
    const role = api.paneRoleForSlot('side', slots);
    assert.equal(role.kind, api.paneRoleSide, 'the shared replacement helper keeps the side-pane role');
    assert.equal(role.side, api.paneSideLeft, 'the shared replacement helper keeps the side-pane side');
  });

  await testAsync('new Claude/Codex tab opens before delayed discovery lists it', async () => {
    const api = loadYomuxWithFileExplorerClosed('?sessions=1&layout=left&tabs=left:1', ['1']);
    let createRequest = null;
    api.setFetchForTest(url => {
      const parsed = new URL(String(url), 'http://localhost');
      if (parsed.pathname === '/api/create-session-plan') {
        return Promise.resolve(jsonResponse({session: '2', generation: 7, ok: true}));
      }
      if (parsed.pathname === '/api/create-session') {
        createRequest = parsed;
        return Promise.resolve(jsonResponse({session: '2', sessions: ['1'], agent: parsed.searchParams.get('agent') || 'codex', created: true, ok: true}));
      }
      if (parsed.pathname === '/api/ensure-session') {
        return Promise.resolve(jsonResponse({session: parsed.searchParams.get('session'), created: false, ok: true}));
      }
      if (parsed.pathname === '/api/session-metadata') {
        return Promise.resolve(jsonResponse({session_order: ['1'], sessions: {'1': {panes: []}}}));
      }
      return Promise.resolve(jsonResponse({ok: true}));
    });

    await api.createNextSessionForTest('codex', {dangerouslyYolo: true});
    await flushAsyncWork();
    assert.ok(createRequest, api.statusHtmlForTest());
    assert.equal(createRequest.searchParams.get('dangerously_yolo'), '1', 'full-access Codex launches explicitly request its bypass flags');
    assert.equal(createRequest.searchParams.get('session'), '2', 'create commits the server-reserved session name');
    assert.equal(createRequest.searchParams.get('generation'), '7', 'create commits the server-reserved lifecycle generation');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {
      left: {tabs: ['1', '2'], active: '2'},
    }, 'new session tab opens even when create-session returns the old roster');

    await api.applyTranscriptsPayloadForTest({session_order: ['1'], sessions: {'1': {panes: []}}}, {refreshAuto: false, refreshContext: false, refreshActivity: false});
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {
      left: {tabs: ['1', '2'], active: '2'},
    }, 'stale transcript metadata cannot close the pending new session tab');

    await api.applyTranscriptsPayloadForTest({session_order: ['1', '2'], sessions: {'1': {panes: []}, '2': {panes: []}}}, {refreshAuto: false, refreshContext: false, refreshActivity: false});
    assert.deepStrictEqual(canonical(api.pendingTmuxSessionNamesForTest()), ['2'], 'fresh server roster does not end the new-session grace window before tmux/socket state settles');
  });

  await testAsync('server-reserved create identity seals metadata and status until the matching response commits', async () => {
    const api = loadYomuxWithFileExplorerClosed('?sessions=1&layout=left&tabs=left:1', ['1']);
    let resolveCreate;
    const createResponse = new Promise(resolve => { resolveCreate = resolve; });
    api.setFetchForTest(url => {
      const parsed = new URL(String(url), 'http://localhost');
      if (parsed.pathname === '/api/create-session-plan') return Promise.resolve(jsonResponse({session: '2', generation: 41, ok: true}));
      if (parsed.pathname === '/api/create-session') return createResponse;
      if (parsed.pathname === '/api/ensure-session') return Promise.resolve(jsonResponse({session: '2', created: false, ok: true}));
      if (parsed.pathname === '/api/session-metadata') return Promise.resolve(jsonResponse({session_order: ['1', '2'], sessions: {'1': {panes: []}, '2': {panes: []}}}));
      return Promise.resolve(jsonResponse({session_order: ['1'], sessions: {'1': {}}}));
    });

    const creating = api.createNextSessionForTest('codex');
    await flushAsyncWork();
    assert.ok(api.tmuxSessionLifecycleRecordForTest('2'), api.statusHtmlForTest());
    assert.equal(api.tmuxSessionLifecycleRecordForTest('2').phase, 'creating');
    await api.applySessionMetadataPayloadForTest({session_order: ['1', '2'], sessions: {'1': {panes: []}, '2': {panes: []}}}, {refreshAuto: false, refreshActivity: false, refreshContext: false});
    api.applyAutoApprovePayloadForTest({session_order: ['1', '2'], sessions: {'1': {}, '2': {target: '2', marker: 'premature'}}}, {render: false});
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {left: {tabs: ['1'], active: '1'}}, 'metadata cannot expose the reserved generation before create commits');
    assert.equal(api.autoApproveStateForTest('2'), undefined, 'status cannot expose the reserved generation before create commits');

    resolveCreate(jsonResponse({session: '2', generation: 41, sessions: ['1', '2'], agent: 'codex', created: true, ok: true}));
    await creating;
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {left: {tabs: ['1', '2'], active: '2'}}, 'the matching create response commits exactly one visible tab');
  });

  await testAsync('new Xterm tab stays active when create-session is fresh but transcripts lag', async () => {
    const api = loadYomuxWithFileExplorerClosed('?sessions=1&layout=left&tabs=left:1', ['1']);
    let createRequest = null;
    api.setFetchForTest(url => {
      const parsed = new URL(String(url), 'http://localhost');
      if (parsed.pathname === '/api/create-session-plan') {
        return Promise.resolve(jsonResponse({session: '2', generation: 8, ok: true}));
      }
      if (parsed.pathname === '/api/create-session') {
        createRequest = parsed;
        return Promise.resolve(jsonResponse({session: '2', sessions: ['1', '2'], agent: 'term', created: true, ok: true}));
      }
      if (parsed.pathname === '/api/ensure-session') {
        return Promise.resolve(jsonResponse({session: parsed.searchParams.get('session'), created: false, ok: true}));
      }
      if (parsed.pathname === '/api/session-metadata') {
        return Promise.resolve(jsonResponse({session_order: ['1'], sessions: {'1': {panes: []}}}));
      }
      return Promise.resolve(jsonResponse({ok: true}));
    });

    await api.createNextSessionForTest('term', {terminal: 'tsh'});
    await flushAsyncWork();
    assert.ok(createRequest, api.statusHtmlForTest());
    assert.equal(createRequest.searchParams.get('dangerously_yolo'), '0', 'normal launches explicitly retain the default permission behavior');
    assert.equal(createRequest.searchParams.get('terminal'), 'tsh', 'an explicit Xterm command is sent as a named server-validated choice');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {
      left: {tabs: ['1', '2'], active: '2'},
    }, 'new Xterm tab opens even when create-session already includes it in the roster');
    assert.deepStrictEqual(canonical(api.pendingTmuxSessionNamesForTest()), ['2'], 'create-session roster does not confirm the pending Xterm before transcript metadata catches up');

    await api.applyTranscriptsPayloadForTest({session_order: ['1'], sessions: {'1': {panes: []}}}, {refreshAuto: false, refreshContext: false, refreshActivity: false});
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {
      left: {tabs: ['1', '2'], active: '2'},
    }, 'stale transcript metadata cannot minimize the freshly created Xterm tab');

    await api.applyTranscriptsPayloadForTest({session_order: ['1', '2'], sessions: {'1': {panes: []}, '2': {panes: []}}}, {refreshAuto: false, refreshContext: false, refreshActivity: false});
    assert.deepStrictEqual(canonical(api.pendingTmuxSessionNamesForTest()), ['2'], 'fresh transcript metadata does not end the new Xterm grace window before tmux/socket state settles');
  });

  test('layout URL parser round-trips and clamps invalid splits', () => {
    const api = loadYomux('?keep=1');
    assert.equal(api.layoutFromParam('', ''), null, 'empty layout param falls back to default layout');
    assert.equal(api.layoutFromParam(null, ''), null, 'null layout param falls back to default layout');
    assert.equal(api.layoutFromParam('not-a-layout', ''), null, 'garbage layout param falls back to default layout');
    api.rememberFileExplorerOpenIntentForTest(false);
    const slots = nestedSlots(api);
    const url = api.setLayoutSlotsForTest(slots);
    const params = parseUrl(url);
    assert.equal(params.get('sessions'), '6,1,3');
    assert.equal(params.get('layout'), 'row@37.5(left,col@62.5(slot1,slot2))');
    assert.equal(params.get('tabs'), 'left:5,6*;slot1:1;slot2:3');
    assert.equal(params.get('keep'), '1');

    const decoded = api.layoutFromParam(params.get('layout'), params.get('tabs'));
    assert.deepStrictEqual(canonical(api.serialize(decoded)), canonical(api.serialize(slots)));

    const duplicateAcrossSlots = api.layoutFromParam('row@0(left,slot1)', 'left:1;slot1:1,2*');
    assert.deepStrictEqual(canonical(api.serialize(duplicateAcrossSlots)), {
      tree: {split: 'row', pct: 5, children: [{slot: 'left'}, {slot: 'slot1'}]},
      panes: {
        left: {tabs: ['1'], active: '1'},
        slot1: {tabs: ['2'], active: '2'},
      },
    }, 'layout parser dedupes duplicate sessions across slots and clamps low split percentages');
    const highPctLayout = api.layoutFromParam('row@120(left,slot1)', 'left:1;slot1:2');
    assert.equal(api.serialize(highPctLayout).tree.pct, 95, 'layout parser clamps high split percentages');

    const reloaded = loadYomuxWithFileExplorerClosed(`?${url.split('?')[1] || ''}`);
    assert.deepStrictEqual(canonical(reloaded.serialize(reloaded.currentSlots())), canonical(api.serialize(slots)));
  });

  test('legacy tree layouts migrate to the current slot model', () => {
    const api = loadYomuxWithFileExplorerClosed();
    const oldPayload = {
      tree: {
        split: 'row',
        children: [
          {slot: 'left'},
          {split: 'column', children: [{slot: 'slot1'}, {slot: 'slot2'}]},
        ],
      },
      slots: {
        left: {tabs: ['5', '6'], active: '6'},
        slot1: {tabs: ['1'], active: '1'},
        slot2: {tabs: ['3'], active: '3'},
      },
    };
    const decoded = api.layoutFromParam(`tree:${JSON.stringify(oldPayload)}`, '');
    const url = api.setLayoutSlotsForTest(decoded);
    const params = parseUrl(url);
    assert.equal(params.get('layout'), 'row@50(left,col@50(slot1,slot2))');
    assert.equal(params.get('tabs'), 'left:5,6*;slot1:1;slot2:3');

    const encodedOldSearch = `?sessions=6%2C1%2C3&layout=${encodeURIComponent(`tree:${JSON.stringify(oldPayload)}`)}`;
    const reloaded = loadYomuxWithFileExplorerClosed(encodedOldSearch);
    assert.deepStrictEqual(canonical(reloaded.serialize(reloaded.currentSlots())), canonical(api.serialize(decoded)));

    const oldFourPanePayload = {
      tree: {
        split: 'row',
        children: [
          {split: 'column', children: [{slot: 'leftTop'}, {slot: 'leftBottom'}]},
          {split: 'column', children: [{slot: 'rightTop'}, {slot: 'rightBottom'}]},
        ],
      },
      slots: {
        leftTop: {tabs: ['4'], active: '4'},
        leftBottom: {tabs: ['1'], active: '1'},
        rightTop: {tabs: ['changes'], active: 'changes'},
        rightBottom: {tabs: ['2', '3'], active: '3'},
      },
    };
    const fourPane = api.layoutFromParam(`tree:${JSON.stringify(oldFourPanePayload)}`, '');
    assert.deepStrictEqual(canonical(api.serialize(fourPane)), {
      tree: {
        split: 'row',
        pct: 22,
        children: [
          {slot: 'left'},
          {
            split: 'row',
            pct: 50,
            children: [
              {split: 'column', pct: 50, children: [{slot: 'leftTop'}, {slot: 'leftBottom'}]},
              {slot: 'rightBottom'},
            ],
          },
        ],
      },
      panes: {
        left: {tabs: ['__differ__'], active: '__differ__'},
        leftBottom: {tabs: ['1'], active: '1'},
        leftTop: {tabs: ['4'], active: '4'},
        rightBottom: {tabs: ['2', '3'], active: '3'},
      },
    });
    assert.equal(api.fileExplorerModeForTest(), 'diff', 'legacy changes inside an old four-pane URL still selects Finder diff mode');
  });

  test('layout URL carries editor viewport line state across reload', () => {
    const api = loadYomux('', ['1']);
    const path = '/home/test/yolomux.dev8002/docs/specs/GUI.md';
    const item = api.registerFileEditorLayoutItemForTest(path);
    api.setOpenFileStateForTest(path, {mtime: 1, size: 64, kind: 'text', original: 'one\ntwo\nthree\nfour\n', content: 'one\ntwo\nthree\nfour\n', dirty: false});
    api.setLayoutSlotsForTest({
      [api.layoutTreeKey]: api.leafNode('left'),
      left: api.paneStateWithTabs([item], item),
    });
    const panel = new TestElement('editor-panel');
    panel.dataset.layoutItem = item;
    panel.dataset.filePath = path;
    const scrollDOM = {scrollTop: 420, scrollLeft: 7, clientHeight: 200};
    const doc = {
      length: 19,
      lines: 4,
      lineAt(pos) {
        if (Number(pos) >= 14) return {number: 4, from: 14};
        if (Number(pos) >= 8) return {number: 3, from: 8};
        if (Number(pos) >= 4) return {number: 2, from: 4};
        return {number: 1, from: 0};
      },
    };
    panel._cmView = {
      scrollDOM,
      visibleRanges: [{from: 8, to: 14}],
      state: {doc, selection: {main: {anchor: 16, head: 16}, ranges: [{from: 16, to: 16, anchor: 16, head: 16}]}},
      scrollSnapshot() { return {kind: 'not-json-url-state'}; },
    };
    api.captureFileEditorPanelViewStateForTest(item, panel);
    const params = parseUrl(api.syncInitialLayoutUrlForTest());
    const state = JSON.parse(params.get('state'));
    const mode = state.editor.modes.find(entry => entry.item === item);
    assert.equal(mode.viewState.line, 3, 'URL editor state records the first visible CodeMirror line');
    assert.equal(mode.viewState.top, 420, 'URL editor state keeps the scroll offset fallback');

    const restored = loadYomux(`?${params.toString()}`, ['1']);
    assert.equal(restored.fileEditorViewStateForTest(item).line, 3, 'reload seeds the editor view-state line from URL state');
    assert.equal(restored.pendingFileEditorLineTargetForTest(item), 3, 'reload schedules the saved line through the shared editor line-target path');
  });

  test('layout URL keeps independent PDF pages and modes for duplicate editor tabs', () => {
    const api = loadYomux('', ['1']);
    const path = '/repo/multipage.tex';
    const item = api.registerFileEditorLayoutItemForTest(path);
    const copy = api.registerFileEditorLayoutItemForTest(path, {item: `filecopy:copy:${path}`});
    api.setOpenFileStateForTest(path, {kind: 'text', content: 'source', original: 'source'});
    api.applyLayoutUrlEditorModeEntryForTest({path, item, mode: 'split', pdfPage: 3, pdfSidebarView: 2, pdfSidebarOpen: false});
    api.applyLayoutUrlEditorModeEntryForTest({path, item: copy, mode: 'preview', pdfPage: 2, pdfSidebarView: 1, pdfSidebarOpen: true});
    api.setLayoutSlotsForTest({[api.layoutTreeKey]: api.leafNode('left'), left: api.paneStateWithTabs([item, copy], item)});
    api.setFileEditorViewMode(path, 'edit', item);
    const params = parseUrl(api.lastUrlForTest());
    const restored = loadYomux(`?${params.toString()}`, ['1']);
    restored.setOpenFileStateForTest(path, {kind: 'text', content: 'source', original: 'source'});
    assert.equal(restored.editorViewModeFor(path, item), 'edit', 'mode clicks update URL synchronously');
    assert.equal(restored.editorViewModeFor(path, copy), 'preview');
    assert.equal(restored.fileEditorViewStateForTest(item).pdfPage, 3);
    assert.equal(restored.fileEditorViewStateForTest(copy).pdfPage, 2);
    assert.equal(restored.fileEditorViewStateForTest(item).pdfSidebarView, 2, 'closed sidebar retains its selected view');
    assert.equal(restored.fileEditorViewStateForTest(item).pdfSidebarOpen, false);
    assert.equal(restored.fileEditorViewStateForTest(copy).pdfSidebarView, 1);
    assert.equal(restored.fileEditorViewStateForTest(copy).pdfSidebarOpen, true);
    for (const invalid of [0, -1, 5, 1.5, '1', null]) {
      restored.applyLayoutUrlEditorModeEntryForTest({path, item, mode: 'edit', pdfSidebarView: invalid});
      assert.equal(restored.fileEditorViewStateForTest(item).pdfSidebarView, 2);
    }
    restored.applyLayoutUrlEditorModeEntryForTest({path, item, mode: 'edit', pdfSidebarOpen: 'true'});
    assert.equal(restored.fileEditorViewStateForTest(item).pdfSidebarOpen, false);
    for (const invalid of [0, -1, 1.5, '4', Number.MAX_SAFE_INTEGER + 1]) {
      restored.applyLayoutUrlEditorModeEntryForTest({path, item, mode: 'edit', pdfPage: invalid});
      assert.equal(restored.fileEditorViewStateForTest(item).pdfPage, 3);
    }
  });

  test('legacy compact session layout restores without Finder', () => {
    const api = loadYomuxWithFileExplorerClosed('?sessions=3&layout=left&tabs=left:3,2');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {slot: 'left'},
      panes: {
        left: {tabs: ['3', '2'], active: '3'},
      },
    });
  });

  test('legacy Changes tokens migrate to Finder diff mode', () => {
  for (const legacyChangesToken of ['changes', '__changes__']) {
    const api = loadYomux(`?layout=left&tabs=left:${legacyChangesToken}`, ['1']);
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {split: 'row', pct: 22, children: [{slot: 'left'}, {slot: 'main'}]},
      panes: {
        left: {tabs: ['__differ__', '__finder__', '__tabber__'], active: '__differ__'},
        main: {tabs: [], active: null, placeholder: true},
      },
    });
    assert.equal(api.fileExplorerModeForTest(), 'diff', 'legacy changes-only URLs restore Finder diff mode');
  }
  });

  test('legacy YO!Agent tokens migrate to the chat tab', () => {
  for (const yoagentToken of ['yoagent', '__yoagent__', '__yosup__']) {
    const api = loadYomuxWithFileExplorerClosed(`?sessions=${yoagentToken}&layout=left&tabs=left:${yoagentToken}`, ['1']);
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {slot: 'left'},
      panes: {left: {tabs: ['__yoagent__'], active: '__yoagent__'}},
    });
    assert.equal(api.itemParam(api.yoagentItemId), 'yoagent', `${yoagentToken} deep-link opens the standalone YO!Agent tab`);
  }
  });

  test('file tabs survive URL layout restoration', () => {
    const search = '?sessions=files,file%3A%2Fhome%2Ftester%2FAGENTS.md,5&layout=row@20.7(slot2,row@42(slot3,slot1))&tabs=slot2:files;slot3:file%3A%2Fhome%2Ftester%2FAGENTS.md;slot1:5';
    const api = loadYomux(search, ['5']);
    const serialized = api.serialize(api.currentSlots());
    assert.deepStrictEqual(canonical(serialized.panes), {
      slot1: {tabs: ['5'], active: '5'},
      slot2: {tabs: ['__finder__', '__differ__', '__tabber__'], active: '__finder__'},
      slot3: {tabs: ['file:/home/tester/AGENTS.md'], active: 'file:/home/tester/AGENTS.md'},
    });
    const url = api.syncInitialLayoutUrlForTest();
    const params = parseUrl(url);
    assert.equal(params.get('layout'), 'row@20.7(slot2,row@42(slot3,slot1))');
    assert.equal(params.get('tabs'), 'slot2:@side-left,finder,differ,tabber;slot3:file:/home/tester/AGENTS.md;slot1:5');
  });

  test('mixed virtual and file tabs restore from URL state', () => {
    const search = '?sessions=files,6&layout=row@22(slot2,slot3)&tabs=slot2:files;slot3:prefs,6*,file%3A%2Fhome%2Ftester%2FAGENTS.md,ant,file%3A%2Fhome%2Ftester%2Fyolomux.dev%2FTODO.md,file%3A%2Fhome%2Ftester%2Fcomponents_metrics_README.md,file%3A%2Fhome%2Ftester%2Fyolomux.dev%2F20260528-022.png';
    const api = loadYomux(search, ['6', 'ant']);
    const agentsItem = 'file:/home/tester/AGENTS.md';
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {split: 'row', pct: 22, children: [{slot: 'slot2'}, {slot: 'slot3'}]},
      panes: {
        slot2: {tabs: ['__finder__', '__differ__', '__tabber__'], active: '__finder__'},
        slot3: {
          tabs: [
            '__prefs__',
            '6',
            agentsItem,
            'ant',
            'file:/home/tester/yolomux.dev/TODO.md',
            'file:/home/tester/components_metrics_README.md',
            'file:/home/tester/yolomux.dev/20260528-022.png',
          ],
          active: '6',
        },
      },
    });
    api.activatePaneTab('slot3', agentsItem);
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {split: 'row', pct: 22, children: [{slot: 'slot2'}, {slot: 'slot3'}]},
      panes: {
        slot2: {tabs: ['__finder__', '__differ__', '__tabber__'], active: '__finder__'},
        slot3: {
          tabs: [
            '__prefs__',
            '6',
            agentsItem,
            'ant',
            'file:/home/tester/yolomux.dev/TODO.md',
            'file:/home/tester/components_metrics_README.md',
            'file:/home/tester/yolomux.dev/20260528-022.png',
          ],
          active: agentsItem,
        },
      },
    });
    const activeParams = parseUrl(api.syncInitialLayoutUrlForTest());
    assert.equal(activeParams.get('sessions'), 'finder,file:/home/tester/AGENTS.md');
    assert.equal(activeParams.get('tabs').includes('slot2:@side-left,finder,differ,tabber;slot3:prefs,6,file:/home/tester/AGENTS.md*'), true);

    const terminalToolbarBeforeFinderFocus = api.panelControlsHtml('6');
    api.setFocusedPanelItem('__finder__');
    api.activatePaneTab('slot2', '__finder__');
    assert.equal(api.panelControlsHtml('6'), terminalToolbarBeforeFinderFocus);
    assert.ok(terminalToolbarBeforeFinderFocus.includes('data-tab-name="terminal"'));
    assert.equal((terminalToolbarBeforeFinderFocus.match(/pane-actions-dots/g) || []).length, 1);
    assert.equal(terminalToolbarBeforeFinderFocus.includes('data-tab-name="summary"'), false);
    const agentInfo = {agents: [{kind: 'codex', transcript: '/tmp/codex.jsonl'}], selected_pane: {process_label: 'codex'}};
    api.setTranscriptInfoForTest('6', agentInfo);
    assert.equal(api.terminalTabLabel('6', agentInfo), 'Term', 'terminal tab visible label is static');
    assert.equal(api.terminalTabTitle('6', agentInfo), 'terminal: codex', 'terminal tab title keeps the active process detail');
    const agentToolbar = api.panelControlsHtml('6');
    assert.ok(agentToolbar.includes('>Term</button>'), 'terminal top row shows the generic terminal label');
    assert.equal(agentToolbar.includes('>codex</button>') || agentToolbar.includes('>Codex</button>'), false, 'terminal top row does not render the agent marker as the terminal tab text');
    const sessionSource = fs.readFileSync('static/yomux.js', 'utf8');
    assert.equal(sessionSource.includes('panel-agent-slot'), false, 'DOIT.57 T1: the agent badge is removed from the Info Bar (the window buttons carry the agent fact)');
    assert.equal(/function sessionAgentBadgeHtml/.test(sessionSource), false, 'DOIT.57 T1: the unused agent-badge helper is gone');
    assert.ok(/function terminalTabDisplayLabel\(session, info\)[\s\S]*?if \(tabberView\) return sessionLabel\(session\);[\s\S]*?return t\('tab\.terminal\.short'\);/.test(sessionSource), 'ordinary terminal tabs keep the localized label while Tabber window views use the source session label');
    assert.ok(/function terminalTabTitle\(session, info\)[\s\S]*terminalTabDetailLabel\(session, info\)/.test(sessionSource), 'DOIT.56 N3: terminal tab title still uses process/window detail');
  });

  test('Finder preserves its split width when peers close', () => {
    // Dockview round-trip parity: slots -> Dockview JSON -> slots is idempotent on the compacted
    // form. The pane rewrite's bidirectional sync hinges on dockviewJsonFromLayoutSlots and
    // layoutSlotsFromDockviewJson being exact inverses (up to compaction); any drift silently
    // reshuffles panes/tabs on a Dockview-driven relayout, and is the single most fragile invariant
    // in the rewrite. See docs/specs/GUI.md (pane layout model).
    const api = loadYomux('', ['1', '2', '3', '4']);
    const base = api.emptyLayoutSlots();
    base[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 22);
    base.left = api.paneStateWithTabs(['__files__'], '__files__');
    base.slot1 = api.paneStateWithTabs(['1', '2', '3'], '2');
    // Binary-tree shapes round-trip EXACTLY (tree + panes). For every layout shape, the pane->tabs
    // assignment is the invariant that must hold.
    const binaryTreeModes = new Set(['single', 'split', 'grid']);
    for (const mode of ['single', 'split', 'grid']) {
      api.setLayoutSlotsForTest(base);
      api.setFocusedPanelItem('2');
      api.applyLayoutMode(mode);
      const slots = api.currentSlots();
      const dockviewJson = api.dockviewJsonFromLayoutSlots(slots);
      for (const panel of Object.values(dockviewJson.panels)) {
        assert.equal(panel.contentComponent, 'yomux-panel', 'Dockview uses the canonical content component ID');
        assert.equal(panel.tabComponent, 'yomux-tab', 'Dockview uses the canonical tab component ID');
      }
      const compacted = api.serialize(api.compactLayoutSlots(slots));
      const roundTripped = api.serialize(api.layoutSlotsFromDockviewJson(dockviewJson));
      assert.equal(JSON.stringify(compacted).includes('yolomux-panel'), false, 'component IDs do not enter persisted app layout state');
      assert.equal(JSON.stringify(compacted).includes('yolomux-tab'), false, 'component IDs do not enter persisted app layout state');
      assert.deepStrictEqual(
        canonical(roundTripped.panes),
        canonical(compacted.panes),
        `slots -> dockview JSON -> slots preserves every pane's tabs + active tab (${mode} layout)`
      );
      if (binaryTreeModes.has(mode)) {
        assert.deepStrictEqual(
          canonical(roundTripped.tree),
          canonical(compacted.tree),
          `binary-tree layout round-trips the split tree exactly (${mode} layout)`
        );
        assert.equal(
          api.layoutSlotsSignature(api.layoutSlotsFromDockviewJson(api.dockviewJsonFromLayoutSlots(slots))),
          api.layoutSlotsSignature(api.compactLayoutSlots(slots)),
          `binary-tree layout round-trips the full normalized signature (${mode} layout)`
        );
      }
    }
  });

  test('file editor tabs use file identity chrome', () => {
    const api = loadYomux('', ['1', '2']);
    const item = 'file:/home/tester/review.json';
    const paneTab = api.fileEditorPaneTabHtml(item);
    assert.ok(paneTab.includes('review.json'));
    assert.equal(paneTab.includes('agent-icon file'), false);
    api.setOpenFileOwner('/home/tester/review.json', item, {ownerSession: '1'});
    assert.ok(api.fileEditorPaneTabHtml(item).includes('file-tab-owner'), 'file tabs show owning session when known');
    assert.ok(api.fileEditorPaneTabHtml(item).includes('>1</span>'), 'single owning session is shown in file tab');
    api.setOpenFileOwner('/home/tester/review.json', item, {ownerSession: '2'});
    assert.ok(api.fileEditorPaneTabHtml(item).includes('>multi</span>'), 'multi-session file tabs distinguish duplicate names');
    assert.equal(api.TAB_TYPES.some(type => type.key === 'file-preview'), false, 'side-preview file tabs are removed; preview uses the pop-out window');
    const duplicateParents = api.fileTabParentDisambiguators([
      api.fileEditorItemFor('/repo/app/src/config.json'),
      api.fileEditorItemFor('/repo/lib/src/config.json'),
      api.fileEditorItemFor('/repo/app/README.md'),
    ]);
    assert.deepStrictEqual([...duplicateParents.entries()].map(entry => entry.join('=')).sort(), [
      '/repo/app/src/config.json=app/src',
      '/repo/lib/src/config.json=lib/src',
    ], 'duplicate file tabs use the shortest unique parent suffix');
    const displayContext = api.paneTabDisplayContext([
      api.fileEditorItemFor('/repo/app/src/config.json'),
      api.fileEditorItemFor('/repo/lib/src/config.json'),
    ]);
    assert.equal(displayContext.fileParentLabels.get('/repo/app/src/config.json'), 'app/src');
    assert.ok(api.fileEditorPaneTabHtml(api.fileEditorItemFor('/repo/app/src/config.json'), {parentLabel: 'app/src'}).includes('file-tab-parent'), 'duplicate file tabs render the parent suffix in a muted slot');
    const loadingState = api.ensureFileTabStateForItem(api.fileEditorItemFor('/repo/app/src/pending.txt'));
    assert.equal(loadingState.kind, 'file', 'path-backed tabs use a file placeholder type, not literal "loading"');
    assert.equal(loadingState.loading, true, 'path-backed tabs still expose loading status until the file is fetched');
    const paneTabSource = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(/bindTabInteraction\(\{[\s\S]*anchor: tab,[\s\S]*popover:[\s\S]*maybeLoadFileTabForPopover\(tab, session\)/.test(paneTabSource), 'file tab popovers load stale/missing file state through the shared tab interaction controller detail hook');
    assert.ok(/function loadFileEditorState[\s\S]*if \(panel\) renderFileEditorPanel\(panel, item\)/.test(paneTabSource), 'inactive file-tab hover loads can fetch without a mounted editor panel');

    assert.ok(api.markdownSyntaxHtml('# TITLE\n**bold**').includes('md-heading-1'));
    assert.ok(api.markdownSyntaxHtml('# TITLE\n**bold**').includes('md-bold'));
    const anchoredMarkdown = api.markdownTextWithSourceAnchors('| A | B |\n|---|---|\n| 1 | 2 |\n\n---');
    assert.equal(anchoredMarkdown.includes('markdown-source-anchor'), false, 'Markdown source is not mutated before marked parses GFM tables and rules');
    assert.ok(anchoredMarkdown.includes('|---|---|'), 'GFM table delimiter rows stay intact before parsing');
    assert.ok(anchoredMarkdown.includes('\n---'), 'thematic breaks stay intact before parsing');
    assert.deepStrictEqual(canonical(api.markdownTaskLineEntries('- [ ] Open\n- [x] Done\ntext')), [
      {line: 1, checked: false, inlineNumber: null, inlineNumberText: '', inlineDelimiter: ''},
      {line: 2, checked: true, inlineNumber: null, inlineNumberText: '', inlineDelimiter: ''},
    ], 'Markdown task lines are detected in source order for Preview checkbox binding');
    assert.equal(api.markdownTextWithTaskLineToggled('- [ ] Open\n- [x] Done', 1, true), '- [x] Open\n- [x] Done', 'Preview can toggle an unchecked task line to checked source');
    assert.equal(api.markdownTextWithTaskLineToggled('- [ ] Open\n- [x] Done', 2, false), '- [ ] Open\n- [ ] Done', 'Preview can toggle a checked task line to unchecked source');
    assert.equal(api.markdownTextWithTaskLineToggled('plain text', 1, true), null, 'Preview task toggles reject non-task source lines');
    assert.equal(api.previewKindForPath('/repo/README.md'), 'markdown', 'Markdown paths route to Markdown Preview');
    assert.equal(api.previewKindForPath('/repo/page.html'), 'html', 'HTML paths route to sandboxed HTML Preview');
    assert.equal(api.previewKindForPath('/repo/diagram.svg'), 'image', 'SVG paths route to image Preview, not trusted inline DOM');
    assert.equal(api.previewKindForPath('/repo/animation.apng'), 'image', 'APNG paths route to browser image Preview');
    assert.equal(api.previewKindForPath('/repo/photo.avif'), 'image', 'AVIF paths are image Preview candidates');
    assert.equal(api.previewKindForPath('/repo/spec.pdf'), 'pdf', 'PDF paths route to raw PDF Preview');
    assert.equal(api.previewKindForPath('/repo/chart.mmd'), 'mermaid', 'Mermaid source files route to Mermaid Preview');
    assert.equal(api.previewKindForPath('/repo/chart.dot'), 'graphviz');
    assert.equal(api.previewKindForPath('/repo/chart.gv'), 'graphviz');
    assert.equal(api.previewKindForPath('/repo/data.sqlite3'), 'sqlite');
    assert.equal(api.previewKindForPath('/repo/config.json'), 'structured', 'JSON paths route to structured Preview');
    assert.equal(api.previewKindForPath('/repo/events.jsonl'), 'table', 'JSONL paths route to table Preview');
    assert.equal(api.previewKindForPath('/repo/events.ndjson'), 'table', 'NDJSON paths route to table Preview');
    assert.equal(api.previewKindForPath('/repo/map.geojson'), 'structured', 'GeoJSON paths route to structured Preview');
    assert.equal(api.previewKindForPath('/repo/notebook.ipynb'), 'structured', 'notebooks route to safe structured Preview');
    assert.equal(api.previewKindForPath('/repo/diagram.drawio'), 'structured', 'Draw.io XML routes to structured Preview');
    assert.equal(api.previewKindForPath('/repo/.env'), 'structured', 'env/config files route to bounded config Preview');
    assert.equal(api.previewKindForPath('/repo/config.yaml'), 'structured', 'YAML paths route to structured Preview');
    assert.equal(api.previewKindForPath('/repo/config.toml'), 'structured', 'TOML paths route to structured Preview');
    assert.equal(api.previewKindForPath('/repo/table.csv'), 'table', 'CSV paths route to table Preview');
    assert.equal(api.previewKindForPath('/repo/table.tsv'), 'table', 'TSV paths route to table Preview');
    assert.equal(api.previewKindForPath('/repo/sound.mp3'), 'audio', 'audio paths route to native audio Preview');
    assert.equal(api.previewKindForPath('/repo/movie.mp4'), 'video', 'video paths route to native video Preview');
    assert.equal(api.previewKindForPath('/repo/photo.tiff'), 'unsupported', 'TIFF is recognized as unsupported-in-browser fallback');
    assert.equal(api.previewKindForPath('/repo/photo.heic'), 'unsupported', 'HEIC is recognized as unsupported-in-browser fallback');
    assert.equal(api.previewKindForPath('/repo/book.xlsx'), 'unsupported', 'Office files are recognized fallback, not fake text');
    assert.equal(api.previewKindForPath('/repo/data.parquet'), 'unsupported', 'Parquet is recognized fallback, not fake text');
    assert.equal(api.previewKindForPath('/repo/archive.zip'), 'unsupported', 'archives are recognized fallback, not unpacked');
    assert.equal(api.previewKindForPath('/repo/app.py'), 'text', 'known code files get the code-preview fallback');
    assert.equal(api.previewRendererForPath('/repo/config.json').id, 'structured', 'preview dispatch comes from the shared renderer registry');
    assert.equal(api.previewRendererForPath('/repo/events.jsonl').id, 'json-lines-table', 'JSONL table dispatch comes from the shared renderer registry');
    assert.equal(api.defaultFileEditorViewModeForPath('/repo/README.md', 'text'), 'preview', 'Markdown opens in ViewEdit by default');
    assert.equal(api.defaultFileEditorViewModeForPath('/repo/page.html', 'text'), 'preview', 'HTML opens in ViewEdit by default');
    for (const extension of ['tex', 'ltx']) {
      const path = `/repo/paper.${extension}`;
      assert.equal(api.defaultFileEditorViewModeForPath(path, 'text'), 'preview');
      assert.equal(api.editorViewModeFor(path), 'preview', 'URL-opened TeX tabs share the registry default');
      for (const mode of ['edit', 'split', 'preview', 'diff']) {
        api.setFileEditorViewMode(path, mode);
        assert.equal(api.editorViewModeFor(path), mode, 'explicit view choices override the default');
      }
    }
    assert.equal(api.defaultFileEditorViewModeForPath('/repo/app.py', 'text'), 'edit', 'other text files keep the TextEditor default');
    assert.equal(api.defaultFileEditorViewModeForPath('/repo/photo.png', 'image'), 'preview', 'non-text preview defaults remain registry-owned');
    assert.equal(api.defaultFileEditorViewModeForPath('/repo/events.jsonl', 'text'), 'preview', 'JSONL opens in table Preview by default');
    assert.equal(api.defaultFileEditorViewModeForPath('/repo/events.ndjson', 'text'), 'preview', 'NDJSON opens in table Preview by default');
    assert.equal(api.previewPathIsPreviewable('/repo/app.py'), true, 'generic code uses the shared syntax-highlighted Preview mode');
    assert.equal(api.previewPathIsPreviewable('/repo/notes.txt'), true, 'plain text uses the shared syntax-highlighted Preview mode');
    assert.equal(api.previewPathIsPreviewable('/repo/config.json'), true, 'structured JSON preview stays available because it differs from the editor');
    assert.equal(api.previewRendererForPath('/repo/notes.txt').previewable, true, 'text Preview availability is owned by the renderer registry flag');
    assert.equal(api.previewRendererForPath('/repo/photo.tiff').id, 'unsupported-image', 'recognized image fallbacks are registry-owned');
    assert.equal(api.previewRendererForPath('/repo/archive.zip').id, 'unsupported-archive', 'recognized archive fallbacks are registry-owned');
    const previewRendererSamples = {
      'examples/10-markdown.md': 'markdown',
      'examples/11-html.html': 'html',
      'examples/12-image.svg': 'image',
      'examples/13-pdf.pdf': 'pdf',
      'examples/14-mermaid.mmd': 'mermaid',
      'examples/15-structured.json': 'structured',
      'examples/16-structured.jsonl': 'json-lines-table',
      'examples/17-notebook.ipynb': 'structured',
      'examples/18-structured.yaml': 'structured',
      'examples/19-structured.toml': 'structured',
      'examples/20-structured.drawio': 'structured',
      'examples/21-config.properties': 'structured',
      'examples/22-table.csv': 'table',
      'examples/23-table.tsv': 'table',
      'examples/28-diagram.dot': 'graphviz',
      'examples/29-database.sqlite': 'sqlite',
    };
    for (const [samplePath, rendererId] of Object.entries(previewRendererSamples)) {
      assert.equal(fs.existsSync(samplePath), true, `${rendererId} renderer has an example file`);
      assert.equal(api.previewRendererForPath(`/repo/${samplePath}`).id, rendererId, `${samplePath} routes to ${rendererId}`);
    }
    const transcriptPreview = api.jsonLinesTablePreview('/repo/transcript.jsonl', [
      JSON.stringify({type: 'session_meta', session: {id: 's1'}}),
      JSON.stringify({type: 'user', message: {role: 'user', content: 'hello'}}),
      JSON.stringify({type: 'assistant', tokens: {input: 10, output: 4}}),
      JSON.stringify({type: 'tool', tool_name: 'shell', result: ['ok']}),
      '{malformed',
    ].join('\n'));
    assert.deepStrictEqual(canonical(transcriptPreview.columns), ['type', 'session', 'message', 'tokens', 'tool_name', 'result'], 'heterogeneous JSONL columns preserve first-seen key order');
    assert.equal(transcriptPreview.rows.length, 5, 'JSONL produces one table row per non-empty input line');
    assert.equal(transcriptPreview.rows[1].cells[2].text, '{"role":"user","content":"hello"}', 'nested JSONL values render compactly');
    assert.equal(transcriptPreview.rows[4].parsed, false, 'malformed JSONL remains as a raw fallback row');
    assert.equal(transcriptPreview.rows[4].raw, '{malformed', 'malformed JSONL raw text is preserved');
    const longJsonl = api.jsonLinesTablePreview('/repo/long.jsonl', JSON.stringify({payload: 'x'.repeat(300)}));
    assert.equal(longJsonl.rows[0].cells[0].text.endsWith('…'), true, 'long JSONL values are compacted in the visible cell');
    assert.equal(longJsonl.rows[0].cells[0].title.length, 300, 'the complete JSONL value remains available on hover');
    const boundedJsonl = api.jsonLinesTablePreview('/repo/large.jsonl', Array.from({length: 260}, (_, index) => JSON.stringify({index})).join('\n'));
    assert.equal(boundedJsonl.rows.length, 200, 'large JSONL rendering is capped');
    assert.equal(boundedJsonl.total, 260, 'large JSONL still reports the full non-empty line count');
    assert.equal(boundedJsonl.truncated, true, 'large JSONL reports truncation');
    const wideJsonl = api.jsonLinesTablePreview('/repo/wide.jsonl', JSON.stringify(Object.fromEntries(Array.from({length: 44}, (_, index) => [`key${index}`, index]))));
    assert.equal(wideJsonl.columns.length, 40, 'JSONL column count is capped');
    assert.equal(wideJsonl.overflowColumns.length, 4, 'JSONL retains overflow keys behind one affordance');
    [
      'examples/36-audio.wav',
      'examples/37-video.mp4',
      'examples/38-text.log',
      'examples/39-diff.patch',
      'examples/40-plantuml.puml',
      'examples/41-unsupported-image.tiff',
      'examples/42-unsupported-document.xlsx',
      'examples/43-unsupported-data.parquet',
      'examples/44-unsupported-archive.zip',
      'examples/45-unsupported.unknown',
    ].forEach(samplePath => {
      assert.equal(fs.existsSync(samplePath), false, `${samplePath} stays out of the curated preview sample set`);
    });
    assert.equal(api.previewMediaKindForPath('/repo/a.png'), 'image', 'image media kind is shared');
    assert.equal(api.previewMediaKindForPath('/repo/a.pdf'), 'pdf', 'PDF media kind is shared');
    assert.equal(api.previewMediaKindForPath('/repo/a.mp3'), 'audio', 'audio media kind is shared');
    assert.equal(api.previewMimeForPath('/repo/a.apng'), 'image/apng', 'APNG MIME is known to the preview dispatcher');
    assert.equal(api.previewMimeForPath('/repo/a.svg'), 'image/svg+xml', 'SVG MIME is known to the preview dispatcher');
    assert.equal(api.previewMimeForPath('/repo/a.pdf'), 'application/pdf', 'PDF MIME is known to the preview dispatcher');
    assert.equal(api.previewMimeForPath('/repo/a.mp4'), 'video/mp4', 'video MIME is known to the preview dispatcher');
    assert.equal(api.previewMimeForPath('/repo/a.heic'), 'image/heic', 'HEIC MIME is known even though preview falls back');
    assert.equal(api.previewMimeForPath('/repo/a.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Office MIME is known for fallback display');
    assert.ok(api.markdownPreviewHtml('# Offline\n\n![local](./a.png)\n\n```js\nconst x = 1;\n```').includes('<h1>Offline</h1>'), 'Markdown Preview has a local parser fallback when marked is unavailable');
    assert.equal(/IMAGE_EXTENSIONS\.has|PDF_EXTENSIONS\.has|MERMAID_EXTENSIONS\.has/.test(fs.readFileSync('static/yomux.js', 'utf8')), false, 'preview routing call sites use shared registry helpers instead of direct extension-set checks');
    assert.ok(/function sniffedRawPreviewFileState[\s\S]*rawPreviewFileStateFromMime/.test(fs.readFileSync('static/yomux.js', 'utf8')), 'binary text-read failures recover through sniffed MIME and the shared renderer registry');
    assert.equal(api.markdownPreviewImageTarget('./asset dir/a%20b.png?cache=1#frag', '/repo/docs/README.md').src, '/api/fs/raw?path=%2Frepo%2Fdocs%2Fasset%20dir%2Fa%20b.png', 'relative Markdown image URLs resolve against the Markdown file and strip query/fragment from the filesystem path');
    assert.ok(api.markdownPreviewHtml('![plot](./asset(dir)/a(1).png "Plot title")').includes('src="./asset(dir)/a(1).png"'), 'offline Markdown fallback preserves image URLs with parentheses');
    assert.ok(api.markdownPreviewHtml('[doc](./notes(2026).md "Doc title")').includes('href="./notes(2026).md"'), 'offline Markdown fallback preserves link URLs with parentheses');
    assert.equal(api.markdownPreviewImageTarget('../img.svg', '/repo/docs/README.md').path, '/repo/img.svg', 'parent-relative Markdown images normalize before raw-file routing');
    assert.equal(api.markdownPreviewImageTarget('/repo/logo.gif', '/repo/docs/README.md').src, '/api/fs/raw?path=%2Frepo%2Flogo.gif', 'absolute local Markdown images route through raw-file serving');
    assert.equal(api.markdownPreviewImageTarget('https://example.test/image.png', '/repo/docs/README.md').external, true, 'safe external Markdown image URLs are not rewritten');
    assert.equal(api.markdownPreviewImageTarget('//example.test/image.png', '/repo/docs/README.md'), null, 'protocol-relative Markdown images stay blocked');
    assert.equal(api.markdownPreviewImageTarget('data:image/svg+xml,<svg></svg>', '/repo/docs/README.md'), null, 'SVG data image URLs stay blocked');
    assert.equal(api.markdownPreviewImageTarget('data:image/png;base64,abc', '/repo/docs/README.md').external, true, 'safe raster data images remain external data URLs');
    assert.equal(api.markdownPreviewImageTarget('javascript:alert(1)', '/repo/docs/README.md'), null, 'unsafe Markdown image URLs stay blocked');
    assert.equal(api.isMermaidFenceLanguage('mermaid'), true, 'Mermaid fences are detected');
    assert.equal(api.isMermaidFenceLanguage('mmd'), true, 'mmd fences are detected');
    assert.equal(api.isMermaidFenceLanguage('javascript'), false, 'non-Mermaid fences stay code preview');
    const unsafeSvg = '<svg onclick="evil()"><script>alert(1)</script><foreignObject>x</foreignObject><image href="https://evil.test/a.png"/><a href="#local">ok</a><style>@import url(https://evil.test/x.css); .a { fill: red; }</style></svg>';
    const sanitizedSvg = api.sanitizeStandaloneSvg(unsafeSvg);
    assert.equal(/<script|foreignObject|onclick=|evil\.test|@import|url\(/i.test(sanitizedSvg), false, 'Mermaid SVG sanitizer removes scripts, event handlers, external references, and stylesheet imports');
    assert.equal(sanitizedSvg.includes('href="#local"'), true, 'Mermaid SVG sanitizer keeps local fragment references');
    const standaloneSvgBlockedTags = api.standaloneSvgBlockedTagsForTest();
    standaloneSvgBlockedTags.forEach(tag => {
      const tagName = tag === 'foreignobject' ? 'foreignObject' : tag;
      const source = `<svg><a href="#local">ok</a><${tagName}>blocked-${tag}</${tagName}></svg>`;
      const blockedTag = new RegExp(`<\\s*${tagName}\\b`, 'i');
      const stringSanitized = api.sanitizeStandaloneSvgString(source);
      assert.equal(blockedTag.test(stringSanitized), false, `string SVG sanitizer removes ${tagName}`);
      assert.equal(stringSanitized.includes('href="#local"'), true, `string SVG sanitizer preserves local fragments while removing ${tagName}`);
    });
    const standaloneSvgSanitizerSource = fs.readFileSync('static_src/js/yomux/88_markdown_preview.js', 'utf8');
    assert.ok(/STANDALONE_SVG_BLOCKED_TAG_SET = new Set\(STANDALONE_SVG_BLOCKED_TAGS\)/.test(standaloneSvgSanitizerSource), 'DOM SVG sanitizer consumes the shared blocked-tag owner');
    assert.ok(/STANDALONE_SVG_BLOCKED_TAG_PATTERN = STANDALONE_SVG_BLOCKED_TAGS\.map\(escapeRegExpLiteral\)\.join\('\|'\)/.test(standaloneSvgSanitizerSource), 'string SVG sanitizer derives its regex source from the shared blocked-tag owner');
    assert.equal(/\(\?:script\|foreignObject\|iframe\|object\|embed\|audio\|video\|canvas\|link\|meta\)/.test(standaloneSvgSanitizerSource), false, 'SVG sanitizer has no copied blocked-tag regex alternation');
    assert.ok(/function mermaidPreviewConfig[\s\S]*htmlLabels:\s*false[\s\S]*flowchart:\s*\{[\s\S]*htmlLabels:\s*false/.test(fs.readFileSync('static/yomux.js', 'utf8')), 'Mermaid emits native SVG labels so strict sanitization never rewrites its layout output');
    assert.ok(/function svgForeignObjectTextNode[\s\S]*createElementNS\('http:\/\/www\.w3\.org\/2000\/svg', 'text'\)[\s\S]*node\.textContent = text/.test(fs.readFileSync('static/yomux.js', 'utf8')), 'Standalone foreignObject input still converts to safe SVG text in browser runtime');
    assert.ok(/tagName === 'foreignobject'[\s\S]*svgForeignObjectTextNode\(child\)[\s\S]*child\.replaceWith\(textNode\)/.test(fs.readFileSync('static/yomux.js', 'utf8')), 'Standalone foreignObject input is converted before stripping');
    assert.equal(api.markdownPreviewBlockedTagsForTest().includes('input'), false, 'Markdown sanitizer preserves checkbox inputs for task-list Preview controls');
    assert.ok(/bindMarkdownTaskCheckboxes\(container, text, markdownPath\)/.test(fs.readFileSync('static/yomux.js', 'utf8')), 'Markdown Preview wires rendered task checkboxes after parsing');
    assert.ok(/tagName === 'input'[\s\S]*getAttribute\('type'\)[\s\S]*checkbox/.test(fs.readFileSync('static/yomux.js', 'utf8')), 'Markdown sanitizer removes non-checkbox inputs while allowing task checkboxes');
    const editorCss = fs.readFileSync('static/yomux.css', 'utf8');
    assert.ok(editorCss.includes('.markdown-body th { background: var(--panel2); font-weight: 700; }'), 'Markdown table headers get a readable preview background');
    assert.ok(editorCss.includes('.markdown-body hr { border: 0; border-top: 1px solid var(--line); margin: var(--space-12) 0; }'), 'Markdown thematic breaks render as preview rules');
    assert.ok(editorCss.includes('.markdown-body li.task-list-item > input[type="checkbox"]'), 'Markdown Preview task checkboxes have visible interactive styling');
    assert.ok(/\.markdown-body img\.markdown-preview-image\s*\{[\s\S]*max-width:\s*100%[\s\S]*height:\s*auto[\s\S]*object-fit:\s*contain[\s\S]*\}/.test(editorCss), 'Markdown Preview images keep document sizing instead of direct-image viewport fitting');
    assert.equal(/\.markdown-body img\.markdown-preview-image\s*\{[^}]*max-height:/.test(editorCss), false, 'Markdown Preview images are not height-clamped because that changes width for different aspect ratios');
    assert.ok(/\.file-editor-preview-pane(?:-panel)?\.vanilla-preview-body[\s\S]*background:\s*var\(--paint-white\)[\s\S]*color:\s*var\(--markdown-html-light-text\)/.test(editorCss), 'vanilla preview uses the shared opaque-white paint and stable neutral email-friendly text token');
    assert.ok(/\.prosemirror-editor\.vanilla-preview-body[\s\S]*background:\s*var\(--paint-white\)[\s\S]*color:\s*var\(--markdown-html-light-text\)/.test(editorCss), 'ViewEdit Vanilla uses the regular white/black surface');
    assert.ok(!/body\.editor-theme-light \.file-editor-panel \.file-editor-title/.test(editorCss), 'editor theme does not recolor app-chrome editor titles');
    assert.ok(/body\.theme-light \.yomux-dockview[\s\S]*\.session-button-name[\s\S]*color:\s*var\(--chrome-text-strong\) !important/.test(editorCss), 'light-mode active tab titles remain dark on white theme surfaces');
    assert.ok(/body\.theme-light :is\(\.file-editor-content, \.file-preview-popout-shell\) \.markdown-body[\s\S]*color:\s*var\(--light-readable-text\) !important/.test(editorCss), 'light-mode Markdown content remains dark on white surfaces');
    assert.ok(/body\.theme-light \.panel \.pane-tab:not\(\.active\)[\s\S]*color:\s*var\(--light-readable-text\) !important/.test(editorCss), 'light-mode inactive tabs remain dark on light surfaces');
    assert.ok(/body\.theme-light \.yomux-dockview \.yomux-dockview-core[\s\S]*--dv-activegroup-visiblepanel-tab-color:\s*var\(--light-readable-text\)/.test(editorCss), 'light-mode Dockview tabs remain dark on light surfaces');
    assert.ok(!/body\.editor-(?:theme|contrast)-light \.yomux-dockview/.test(editorCss), 'editor theme does not recolor Dockview chrome');
    assert.ok(/body\.editor-scheme-yomux-light \.file-editor-raw-panel \.md-heading[\s\S]*color:\s*var\(--light-readable-text\) !important/.test(editorCss), 'Moon White light editor headings remain dark');
    assert.ok(/\.file-editor-preview-pane(?:-panel)?\.vanilla-preview-body h1[\s\S]*color:\s*var\(--markdown-html-light-text\)[\s\S]*background:\s*transparent/.test(editorCss), 'vanilla preview headings do not use YOmux accent coloring');
    assert.ok(/--vanilla-preview-link:\s*#0645ad/.test(editorCss) && /\.file-editor-preview-pane(?:-panel)?\.vanilla-preview-body a[\s\S]*color:\s*var\(--vanilla-preview-link\)/.test(editorCss), 'vanilla preview links use one conventional-blue token instead of copied scheme colors');
    assert.ok(/\.file-editor-preview-pane(?:-panel)?\.vanilla-preview-body pre code \*[\s\S]*color:\s*inherit !important/.test(editorCss), 'vanilla preview strips syntax token colors inside code blocks');
    assert.ok(/\.markdown-body pre code \.hljs-keyword,[\s\S]*color:\s*var\(--code-keyword\) !important/.test(editorCss), 'themed markdown preview owns Highlight.js keyword color instead of relying on the external stylesheet');
    assert.ok(/\.markdown-body pre code \.hljs-string,[\s\S]*color:\s*var\(--code-string\) !important/.test(editorCss), 'themed markdown preview owns Highlight.js string color');
    const fileExplorerSource = (fs.readFileSync('static_src/js/yomux/40_file_explorer_files.js', 'utf8') + fs.readFileSync('static_src/js/yomux/45_file_explorer_actions.js', 'utf8'));
    const highlightStart = fileExplorerSource.indexOf('function codeMirrorHighlightExtension');
    const highlightEnd = fileExplorerSource.indexOf('function codeMirrorThemeExtension');
    const highlightBlock = fileExplorerSource.slice(highlightStart, highlightEnd);
    assert.ok(highlightBlock.includes("keyword: 'var(--code-keyword)'"), 'CodeMirror keywords use the same parent syntax variable as Preview');
    assert.ok(highlightBlock.includes("control: 'var(--code-control)'"), 'CodeMirror control keywords use the same parent syntax variable as Preview');
    assert.ok(highlightBlock.includes("string: 'var(--code-string)'"), 'CodeMirror strings use the same parent syntax variable as Preview');
    assert.ok(highlightBlock.includes("function: 'var(--code-function)'"), 'CodeMirror functions use the same parent syntax variable as Preview');
    assert.equal(highlightBlock.includes('scheme.syntax'), false, 'CodeMirror highlighting does not duplicate literal syntax colors outside the shared CSS variables');
    assert.ok(api.simpleCodeSyntaxHtml('bash', '# comment\necho $HOME').includes('code-comment'));
    assert.ok(api.simpleCodeSyntaxHtml('bash', '# comment\necho $HOME').includes('code-variable'));
    assert.ok(api.simpleCodeSyntaxHtml('json', '{"name": "yolomux", "ok": true}').includes('code-attr'));
    assert.ok(api.simpleCodeSyntaxHtml('json', '{"name": "yolomux", "ok": true}').includes('code-constant'));
    assert.ok(api.simpleCodeSyntaxHtml('python', 'class ToolParser:\n    def extract_tool_calls(self, model_output: str) -> DeltaMessage | None:').includes('<span class="code-type">ToolParser</span>'), 'Python class declarations use the shared type token');
    assert.ok(api.simpleCodeSyntaxHtml('python', 'class ToolParser:\n    def extract_tool_calls(self, model_output: str) -> DeltaMessage | None:').includes('<span class="code-type">str</span>'), 'Python annotations use the shared type token');
    assert.ok(api.simpleCodeSyntaxHtml('rust', 'pub struct Tool { pub name: String, }').includes('<span class="code-control">pub</span>'), 'Rust pub uses the shared control token');
    assert.ok(api.simpleCodeSyntaxHtml('rust', 'pub struct Tool { pub name: String, }').includes('<span class="code-type">String</span>'), 'Rust field types use the shared type token');

    assert.deepStrictEqual(Array.from(api.editorVisualLineFragments('abcdefghijkl', 5, true)), ['abcde', 'fghij', 'kl']);
    assert.deepStrictEqual(Array.from(api.editorVisualLineFragments('abcdefghijkl', 5, false)), ['abcdefghijkl']);
    const gutterHtml = api.editorVisualHighlightHtml('bash', 'echo 1\nabcdefghijkl', {wrap: true, lineNumbers: true, columnCount: 5});
    assert.ok(gutterHtml.includes('editor-line-number">1</span'));
    assert.ok(gutterHtml.includes('editor-line-number">2</span'));
    assert.ok(gutterHtml.includes('editor-soft-wrap-marker">↪</span'));
    assert.ok(gutterHtml.includes('code-number'));
    const semanticRanges = [];
    const fakeApi = {
      Decoration: {
        mark(options) {
          return {
            range(from, to) {
              return {from, to, style: options.attributes.style};
            },
          };
        },
        set(ranges) {
          semanticRanges.push(...ranges);
          return ranges;
        },
      },
      ViewPlugin: {
        fromClass(Plugin) {
          const text = '<p><strong>bold</strong> <em>em</em></p>';
          const view = {
            visibleRanges: [{from: 0, to: text.length}],
            state: {
              doc: {
                length: text.length,
                sliceString(from, to) {
                  return text.slice(from, to);
                },
              },
            },
          };
          return new Plugin(view).decorations;
        },
      },
    };
    api.codeMirrorHtmlSemanticEmphasisExtension(fakeApi, '/home/test/index.html');
    assert.deepStrictEqual(semanticRanges.map(range => [range.from, range.to]), [[11, 15], [29, 31]]);
    assert.ok(semanticRanges[0].style.includes('font-weight:700'));
    assert.ok(semanticRanges[1].style.includes('font-style:italic'));

    class FakeLanguageSupport {
      constructor(language) {
        this.language = language;
      }
    }
    const streamLanguageApi = {
      LanguageDescription: {of(config) { return config; }},
      LanguageSupport: FakeLanguageSupport,
      StreamLanguage: {define(mode) { return {parser: mode}; }},
      shell: {name: 'shell'},
      toml: {name: 'toml'},
    };
    const streamDescriptions = api.codeMirrorMarkdownCodeLanguages(streamLanguageApi);
    assert.deepStrictEqual([...streamDescriptions].map(description => description.name), ['Shell', 'TOML'], 'Markdown fenced stream languages retain both registered modes');
    assert.ok(streamDescriptions.every(description => description.support instanceof FakeLanguageSupport), 'Markdown fenced stream modes are LanguageSupport values with parser-bearing languages');

    const brokenLanguageApi = {
      javascript() { throw new TypeError("Cannot read properties of undefined (reading 'parser')"); },
      markdown() { throw new TypeError("Cannot read properties of undefined (reading 'parser')"); },
      LanguageSupport: class {},
      LanguageDescription: {
        of() { throw new TypeError("Cannot read properties of undefined (reading 'parser')"); },
      },
      StreamLanguage: {
        define() { throw new TypeError("Cannot read properties of undefined (reading 'parser')"); },
      },
    };
    assert.deepStrictEqual(canonical(api.codeMirrorLanguageExtension(brokenLanguageApi, '/home/test/app.js')), [], 'broken JS language support falls back to editable plain text');
    assert.deepStrictEqual(canonical(api.codeMirrorLanguageExtension(brokenLanguageApi, '/home/test/README.md')), [], 'broken Markdown language support falls back to editable plain text');
    assert.deepStrictEqual(canonical(api.codeMirrorMarkdownCodeLanguages(brokenLanguageApi)), [], 'broken fenced-code language descriptions are skipped');
    assert.deepStrictEqual(canonical(api.codeMirrorHighlightExtension({})), [], 'missing highlight support falls back without crashing');
    const editorApi = {
      Compartment: class {},
      EditorState: {create() {}, readOnly: {of() {}}},
      EditorView: {theme() {}, editable: {of() {}}, contentAttributes: {of() {}}},
      EditorSelection: {range() {}},
      RectangleMarker: {forRange() {}},
      keymap: {of() {}},
      layer() {},
      drawSelection() {},
      highlightActiveLine() {},
      search() {},
      openSearchPanel() {},
      LanguageSupport: class {},
    };
    assert.equal(api.codeMirrorApiIsUsable(editorApi), true, 'CodeMirror API validation accepts critical editor exports');
    assert.equal(api.codeMirrorApiIsUsable({...editorApi, layer: undefined}), false, 'CodeMirror API validation rejects a stale bundle without the caret overlay');
    assert.equal(api.codeMirrorApiIsUsable({...editorApi, EditorView: {...editorApi.EditorView, contentAttributes: undefined}}), false, 'CodeMirror API validation rejects bundles without line-wrapping support');
    assert.equal(api.codeMirrorApiIsUsable({EditorState: {create() {}}, EditorView: {theme() {}}}), false, 'CodeMirror API validation rejects partial bundles');
    const codeMirrorBundlePackage = JSON.parse(fs.readFileSync('tools/codemirror-bundle/package.json', 'utf8'));
    const codeMirrorBundleLock = JSON.parse(fs.readFileSync('tools/codemirror-bundle/package-lock.json', 'utf8'));
    const codeMirrorDirectVersions = {
      '@codemirror/collab': '6.1.1',
      '@codemirror/commands': '6.10.3',
      '@codemirror/lang-css': '6.3.1',
      '@codemirror/lang-html': '6.4.11',
      '@codemirror/lang-javascript': '6.2.5',
      '@codemirror/lang-json': '6.0.2',
      '@codemirror/lang-markdown': '6.5.0',
      '@codemirror/lang-python': '6.2.1',
      '@codemirror/lang-rust': '6.0.2',
      '@codemirror/lang-xml': '6.1.0',
      '@codemirror/lang-yaml': '6.1.3',
      '@codemirror/language': '6.12.3',
      '@codemirror/legacy-modes': '6.5.3',
      '@codemirror/merge': '6.12.1',
      '@codemirror/search': '6.7.0',
      '@codemirror/state': '6.6.0',
      '@codemirror/view': '6.43.0',
      'codemirror': '6.0.2',
      'esbuild': '0.28.0',
    };
    assert.deepEqual(codeMirrorBundlePackage.dependencies, codeMirrorDirectVersions, 'vendored CodeMirror manifest records exact direct versions');
    assert.deepEqual(codeMirrorBundleLock.packages[''].dependencies, codeMirrorDirectVersions, 'vendored CodeMirror lockfile root matches the exact direct versions');
    assert.equal(codeMirrorBundleLock.packages['node_modules/@codemirror/autocomplete'].version, '6.20.2', 'CodeMirror transitive autocomplete version is recorded');
    assert.equal(codeMirrorBundleLock.packages['node_modules/@codemirror/lint'].version, '6.9.6', 'CodeMirror transitive lint version is recorded');
    assert.equal(codeMirrorBundleLock.packages['node_modules/@lezer/highlight'].version, '1.2.3', 'Lezer highlight version is recorded');
    assert.equal(codeMirrorBundleLock.packages['node_modules/style-mod'].version, '4.1.3', 'style-mod version is recorded');
    assert.equal(codeMirrorBundleLock.packages['node_modules/w3c-keyname'].version, '2.2.8', 'w3c-keyname version is recorded');
    assert.ok(fs.readFileSync('tools/codemirror-bundle/codemirror-entry.js', 'utf8').includes('cd tools/codemirror-bundle'), 'CodeMirror rebuild instructions use the checked-in bundle manifest');
    const parserCrashApi = {
      EditorState: {
        create(config) {
          if (JSON.stringify(config.extensions).includes('bad-language')) {
            throw new TypeError("Cannot read properties of undefined (reading 'parser')");
          }
          return {
            doc: {toString: () => String(config.doc || ''), length: String(config.doc || '').length},
            selection: {main: {head: 0}, ranges: []},
            extensions: config.extensions,
          };
        },
        readOnly: {of(value) { return ['readOnly', value]; }},
      },
      EditorView: {
        theme() { return 'theme'; },
        lineWrapping: 'wrap',
        editable: {of(value) { return ['editable', value]; }},
        updateListener: {of(listener) { return ['listener', listener]; }},
      },
      Compartment: class {
        of(extension) { return ['compartment', extension]; }
        reconfigure(extension) { return ['reconfigure', extension]; }
      },
      keymap: {of(entries) { return ['keymap', entries]; }},
      history() { return 'history'; },
      drawSelection() { return 'drawSelection'; },
      dropCursor() { return 'dropCursor'; },
      rectangularSelection() { return 'rectangularSelection'; },
      crosshairCursor() { return 'crosshairCursor'; },
      indentOnInput() { return 'indentOnInput'; },
      bracketMatching() { return 'bracketMatching'; },
      foldGutter() { return 'foldGutter'; },
      highlightActiveLine() { return 'highlightActiveLine'; },
      lineNumbers() { return 'lineNumbers'; },
      highlightActiveLineGutter() { return 'highlightActiveLineGutter'; },
      search() { return 'search'; },
      highlightSelectionMatches() { return 'highlightSelectionMatches'; },
      indentWithTab: 'indentWithTab',
      defaultKeymap: [],
      historyKeymap: [],
      searchKeymap: [],
      openSearchPanel() { return true; },
      markdown() { return 'bad-language'; },
    };
    const parserCrashPanel = {};
    const fallbackState = api.createEditableCodeMirrorState(parserCrashApi, parserCrashPanel, '/home/test/DOIT.2.md', '```bash\\necho hi\\n```');
    assert.equal(fallbackState.plain, true, 'CodeMirror parser crashes retry as plain editable state');
    assert.equal(fallbackState.state.doc.toString(), '```bash\\necho hi\\n```');
    assert.equal(JSON.stringify(fallbackState.state.extensions).includes('bad-language'), false, 'plain retry removes the failing language extension');
    assert.ok(api.codeMirrorPlainEditableExtensions(parserCrashApi, {}, '/home/test/DOIT.2.md').length > 0, 'plain editable fallback keeps editor controls available');

    const compareRows = canonical(api.lineDiffRows('one\ntwo\nfour', 'one\nthree\nfour'));
    assert.deepStrictEqual(compareRows.map(row => [row.leftKind, row.rightKind]), [
      ['same', 'same'],
      ['added', 'blank'],
      ['blank', 'removed'],
      ['same', 'same'],
    ], 'conflict compare dialog uses a real line diff');
    const compareHtml = api.fileConflictCompareHtml('one\ntwo', 'one\nthree');
    assert.ok(compareHtml.includes('file-compare-line added'), 'editor-only lines are marked green');
    assert.ok(compareHtml.includes('file-compare-line removed'), 'disk-only lines are marked red');
    assert.ok(compareHtml.includes('data-file-compare-scroll'), 'compare columns expose synchronized scroll targets');
  });

  test('preview-capable file types expose preview mode', () => {
    const api = loadYomux('', ['1']);
    assert.equal(api.editorPreviewModeAvailable('/home/test/README.md'), true);
    assert.equal(api.editorPreviewModeAvailable('/home/test/index.html'), true);
    assert.equal(api.editorPreviewModeAvailable('/home/test/app.py'), true);
    assert.equal(api.editorPreviewModeAvailable('/home/test/notes.txt'), true);
    assert.equal(api.editorPreviewModeAvailable('/home/test/config.json'), true);
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(source.includes('function sanitizeMarkdownPreviewHtml'), 'Markdown previews pass through a sanitizer');
    assert.ok(source.includes('MARKDOWN_PREVIEW_BLOCKED_TAGS'), 'Markdown sanitizer blocks executable/embedded HTML tags');
    assert.equal(source.includes('container.innerHTML = window.marked.parse'), false, 'Markdown previews are not inserted with unsanitized marked HTML');
    // previews still insert ONLY sanitized nodes — sanitize into a fragment, linkify bare URLs
    // on that already-sanitized fragment (so linkify can't reintroduce unsafe markup), then replaceChildren.
    assert.ok(source.includes('const frag = sanitizeMarkdownPreviewHtml(html);'), 'Markdown previews sanitize into a fragment');
    assert.ok(source.includes('linkifyBareUrls(frag);'), 'Markdown previews linkify bare URLs on the sanitized fragment');
    assert.ok(source.includes('container.replaceChildren(frag);'), 'Markdown previews replace DOM with the sanitized (+linkified) nodes');
    assert.ok(/function linkifyBareUrls[\s\S]*markdownPreviewUrlAllowed\(url, 'a'\)/.test(source), 'linkifyBareUrls only links URLs that pass markdownPreviewUrlAllowed (safe schemes)');
    const htmlPreview = new TestElement('html-preview');
    htmlPreview.scrollTop = 37;
    htmlPreview.scrollLeft = 6;
    api.renderEditorPreviewPane(htmlPreview, '/home/test/index.html', '<style>h1{color:red}</style><h1>Hello</h1><script>window.bad = true</script>');
    assert.equal(htmlPreview.classList.contains('html-preview-body'), true);
    assert.equal(htmlPreview.classList.contains('code-preview-body'), false);
    assert.equal(htmlPreview.children.length, 2);
    const [trigger, popover] = htmlPreview.children[0].children;
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(popover.hidden, true);
    const link = popover.children[0].children[1];
    assert.equal(link.href, '/api/batch/html-preview?path=%2Fhome%2Ftest%2Findex.html');
    assert.equal(link.dataset.htmlPreviewAuth, '1');
    assert.equal((link.listeners.get('click') || []).length, 1);
    assert.equal(htmlPreview.children[1].className, 'file-editor-html-preview');
    assert.equal(htmlPreview.children[1].attributes.sandbox, 'allow-same-origin', 'HTML preview iframe keeps scripts disabled while exposing its native scroll owner to the parent');
    assert.equal((htmlPreview.children[1].listeners.get('load') || []).length, 1, 'HTML preview load binds its nested touch and scroll owner');
    assert.ok(htmlPreview.children[1].srcdoc.includes('<h1>Hello</h1>'), 'HTML preview renders markup through srcdoc');
    assert.equal(htmlPreview.scrollTop, 37, 'HTML preview refresh preserves vertical scroll');
    assert.equal(htmlPreview.scrollLeft, 6, 'HTML preview refresh preserves horizontal scroll');
    const htmlFrame = htmlPreview.children[1];
    api.renderEditorPreviewPane(htmlPreview, '/home/test/index.html', '<style>h1{color:red}</style><h1>Hello</h1><script>window.bad = true</script>');
    assert.equal(htmlPreview.children[1], htmlFrame, 'an unchanged passive HTML render preserves the iframe and its native internal scroll owner');
    const embeddedScroller = new TestElement('html-document-scroller');
    embeddedScroller.scrollTop = 123;
    embeddedScroller.scrollLeft = 4;
    const embeddedListeners = new Map();
    htmlFrame.contentDocument = {
      URL: 'about:srcdoc',
      querySelectorAll: () => [],
      scrollingElement: embeddedScroller,
      documentElement: embeddedScroller,
      addEventListener(type, listener) {
        if (!embeddedListeners.has(type)) embeddedListeners.set(type, []);
        embeddedListeners.get(type).push(listener);
      },
      removeEventListener(type, listener) {
        embeddedListeners.set(type, (embeddedListeners.get(type) || []).filter(callback => callback !== listener));
      },
      dispatchEvent(event) {
        for (const listener of embeddedListeners.get(event.type) || []) listener(event);
        return true;
      },
    };
    htmlFrame.listeners.get('load')[0]();
    embeddedListeners.get('touchstart')[0]({target: embeddedScroller, touches: [{identifier: 8, clientX: 10, clientY: 20}]});
    embeddedListeners.get('touchmove')[0]({target: embeddedScroller, touches: [{identifier: 8, clientX: 10, clientY: 34}]});
    assert.equal(api.previewScrollUserOwnershipGenerationForTest(htmlPreview), 1, 'an iframe touch claims the outer Preview render owner');
    assert.equal(api.previewScrollUserOwnershipGenerationForTest(embeddedScroller), 1, 'the same iframe touch claims its native scroll geometry owner');
    assert.equal(api.renderEditorPreviewPane(htmlPreview, '/home/test/index.html', '<h1>Changed while touching</h1>'), false);
    assert.equal(htmlPreview.children[1], htmlFrame, 'active iframe touch ownership defers changed HTML instead of replacing the document');
    api.expirePreviewScrollOwnershipForTest();
    api.renderEditorPreviewPane(htmlPreview, '/home/test/index.html', '<h1>Changed</h1>');
    assert.equal(htmlPreview.querySelector('.file-editor-html-preview'), htmlFrame, 'the loaded iframe stays visible');
    assert.notEqual(htmlPreview.children.at(-1), htmlFrame, 'changed HTML still replaces the sandboxed document');
    const pendingFrame = htmlPreview.children.at(-1);
    pendingFrame.contentDocument = {URL: 'about:blank', scrollingElement: new TestElement('pending-html-scroller')};
    pendingFrame.listeners.get('load')[0]();
    assert.equal(htmlPreview.querySelector('.file-editor-html-preview'), htmlFrame, 'about:blank cannot publish');
    api.renderEditorPreviewPane(htmlPreview, '/home/test/index.html', '<h1>Changed again</h1>');
    const replacementFrame = htmlPreview.children.at(-1);
    assert.notEqual(replacementFrame, pendingFrame);
    pendingFrame.contentDocument.URL = 'about:srcdoc';
    pendingFrame.listeners.get('load')[0]();
    assert.equal(htmlPreview.querySelector('.file-editor-html-preview'), htmlFrame, 'an obsolete load cannot publish');
    const replacementScroller = new TestElement('replacement-html-document-scroller');
    replacementFrame.contentDocument = {
      URL: 'about:srcdoc',
      querySelectorAll: () => [],
      scrollingElement: replacementScroller,
      documentElement: replacementScroller,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
    };
    replacementFrame.listeners.get('load')[0]();
    assert.equal(htmlPreview.querySelector('.file-editor-html-preview'), replacementFrame);
    assert.deepStrictEqual(
      {top: replacementScroller.scrollTop, left: replacementScroller.scrollLeft},
      {top: 123, left: 4},
      'changed HTML restores the nested document position through the same deferred owner',
    );
    const pdfPath = '/home/test/manual.pdf';
    const pdfPreview = new TestElement('pdf-preview');
    api.setOpenFileStateForTest(pdfPath, {kind: 'pdf', mtime_ns: 11, size: 4567});
    api.renderEditorPreviewPane(pdfPreview, pdfPath, '');
    const pdfFrame = pdfPreview.querySelector('.file-editor-pdf-preview');
    api.renderEditorPreviewPane(pdfPreview, pdfPath, '');
    assert.equal(pdfPreview.querySelector('.file-editor-pdf-preview'), pdfFrame, 'an unchanged passive PDF render preserves the iframe native scroll owner');
    api.setOpenFileStateForTest(pdfPath, {kind: 'pdf', mtime_ns: 12, size: 4567});
    api.renderEditorPreviewPane(pdfPreview, pdfPath, '');
    assert.notEqual(pdfPreview.querySelector('.file-editor-pdf-preview'), pdfFrame, 'a changed PDF version replaces the retained iframe');
    api.setFileEditorViewMode('/home/test/app.py', 'split');
    assert.equal(api.editorViewModeFor('/home/test/app.py'), 'split', 'generic code shares Preview and Split through the current Editor renderer');
    api.setFileEditorViewMode('/home/test/README.md', 'split');
    assert.equal(api.editorViewModeFor('/home/test/README.md'), 'split');
    const changedPath = '/repo/app/README.md';
    const changedItem = api.fileEditorItemFor(changedPath);
    api.setOpenFileOwner(changedPath, changedItem, {ownerSession: '1'});
    api.setFileEditorViewMode(changedPath, 'edit', changedItem);
    api.setOpenFileOwner(changedPath, changedItem, {ownerSession: '1'});
    api.setFileEditorViewMode(changedPath, 'diff', changedItem);
    assert.equal(api.filePanelItemsForPath(changedPath).join(','), changedItem, 'Finder and Modified-files reuse one editor item for the same path');
    assert.equal(api.editorViewModeFor(changedPath, changedItem), 'diff', 'opening from Modified files flips the shared editor item to diff mode');
    assert.equal(api.openFileDiffAvailable({kind: 'text', diffLoaded: true, diff: ''}), false, 'unchanged files are not diffable');
    assert.equal(api.openFileDiffAvailable({kind: 'text', diffLoaded: true, diff: 'diff --git a/a b/a'}), true, 'changed repo files are diffable');
    assert.equal(api.openFileDiffAvailable({kind: 'text', diffLoaded: true, untracked: true, diff: 'diff --git a/a b/a'}), true, 'untracked/all-added files can render as Differ row diffs');
    assert.equal(api.openFileDiffAvailable({kind: 'text', diffLoaded: true, diffOriginal: '', diff: 'diff --git a/a b/a\n--- /dev/null\n+++ b/a\n@@\n+one'}), true, 'new-file diffs can render as Differ row diffs');
    const unavailableDiffState = {kind: 'text', diffLoaded: false, diffLoading: true, diff: 'stale'};
    api.markOpenFileDiffUnavailable(unavailableDiffState, 'not tracked');
    assert.equal(unavailableDiffState.diffLoaded, true, 'diff-unavailable is a completed attempt');
    assert.equal(unavailableDiffState.diffUnavailable, true);
    assert.equal(unavailableDiffState.diff, '');
    assert.equal(api.openFileDiffAvailable(unavailableDiffState), false);
    const diffButton = new TestElement('diff-button');
    const fileHistory = [
      {ref: 'abc123def456', short: 'abc123d', subject: 'update file'},
      {ref: '987654321000', short: '9876543', subject: 'create file'},
    ];
    const trackedHistoryState = extra => ({kind: 'text', gitRoot: '/repo/app', gitTracked: true, gitHasHistory: true, gitHistory: fileHistory, ...extra});
    api.setFileEditorViewMode(changedPath, 'edit', changedItem);
    api.updateFileEditorDiffButton(diffButton, changedPath, trackedHistoryState({diffLoaded: true, diff: ''}), changedItem);
    assert.equal(diffButton.hidden, true, 'unchanged files do not show a Diff button');
    api.updateFileEditorDiffButton(diffButton, changedPath, trackedHistoryState({diffLoaded: true, diff: 'diff --git a/a b/a'}), changedItem);
    assert.equal(diffButton.hidden, false, 'changed repo files show a Diff button');
    assert.equal(diffButton.disabled, false, 'changed repo Diff button is clickable');
    api.setFileEditorViewMode(changedPath, 'diff', changedItem);
    api.updateFileEditorDiffButton(diffButton, changedPath, trackedHistoryState({diffLoading: true}), changedItem);
    assert.equal(diffButton.hidden, false, 'active diff view keeps a loading Diff button while refs load');
    assert.equal(diffButton.disabled, false, 'active diff view keeps Exit diff clickable while refs load');
    const codePath = '/repo/app/app.py';
    const codeItem = api.fileEditorItemFor(codePath);
    api.setFileEditorViewMode(codePath, 'diff', codeItem);
    api.updateFileEditorDiffButton(diffButton, codePath, trackedHistoryState({diffLoaded: true, diff: ''}), codeItem);
    assert.equal(diffButton.hidden, false, 'code files stuck in diff still show an Exit diff button');
    assert.equal(diffButton.disabled, false, 'Exit diff stays clickable even when no code-file diff is available');
    // #25: a .py (non-md/html) in NORMAL mode with no diff loaded yet still offers a clickable Diff
    // toggle, which lazily loads the diff on click (it only hides once a load confirms there is none).
    api.setFileEditorViewMode(codePath, 'edit', codeItem);
    api.updateFileEditorDiffButton(diffButton, codePath, trackedHistoryState({}), codeItem);
    assert.equal(diffButton.hidden, false, '#25: a code file with no diff loaded yet still offers a Diff toggle');
    assert.equal(diffButton.disabled, false, '#25: the Diff toggle is clickable so it can lazily load the diff');
    // A file git does not track (untracked / outside any repo) has no committed version to diff against,
    // so the Diff button stays hidden regardless of view mode (gitTracked falsey).
    api.updateFileEditorDiffButton(diffButton, codePath, {kind: 'text', gitTracked: false}, codeItem);
    assert.equal(diffButton.hidden, true, 'untracked files never show a Diff button');
    assert.equal(api.fileEditorGitActionControlsVisible(codePath, {kind: 'text', gitTracked: false}, codeItem), false, 'non-git files show neither Diff nor Blame');
    api.updateFileEditorDiffButton(diffButton, codePath, {kind: 'text', gitTracked: true, gitHasHistory: true, gitHistory: fileHistory}, codeItem);
    assert.equal(diffButton.hidden, true, 'files with no repo root never show a Differ button even if stale history metadata exists');
    assert.equal(diffButton.disabled, true, 'hidden no-repo Differ button is not clickable');
    assert.equal(api.fileEditorGitActionControlsVisible(codePath, {kind: 'text', gitTracked: true, gitHasHistory: false}, codeItem), false, 'creation-only files show neither Diff nor Blame');
    assert.equal(api.fileEditorGitActionControlsVisible(codePath, {kind: 'text', gitTracked: true, gitHasHistory: true}, codeItem), false, 'stale history booleans without file-level history show neither Diff nor Blame');
    assert.equal(api.fileEditorGitActionControlsVisible(codePath, trackedHistoryState({diffLoaded: true, diff: ''}), codeItem), false, 'files with history but no diff hide Diff after the no-diff result is known');
    assert.equal(api.fileEditorBlameControlsVisible(codePath, trackedHistoryState({diffLoaded: true, diff: ''}), codeItem), true, 'clean files with useful history still offer Blame in normal edit mode');
    assert.equal(api.fileEditorGitActionControlsVisible(codePath, trackedHistoryState({}), codeItem), true, 'files with history and unknown diff state show the Diff control');
    const blameButton = new TestElement('blame-button');
    api.setFileEditorViewMode(codePath, 'edit', codeItem);
    api.updateFileEditorBlameButton(blameButton, codePath, trackedHistoryState({}), codeItem);
    assert.equal(blameButton.hidden, false, 'Blame is visible in normal edit mode for files with useful history');
    assert.equal(blameButton.disabled, false, 'Blame is clickable only in normal edit mode');
    api.updateFileEditorBlameButton(blameButton, codePath, trackedHistoryState({diffLoaded: true, diff: ''}), codeItem);
    assert.equal(blameButton.hidden, false, 'Blame remains visible for clean files with useful history');
    assert.equal(blameButton.disabled, false, 'Blame remains clickable in normal edit mode after Diff confirms a clean file');
    api.setFileEditorViewMode(codePath, 'diff', codeItem);
    api.updateFileEditorBlameButton(blameButton, codePath, trackedHistoryState({diffLoaded: true, diff: ''}), codeItem);
    assert.equal(blameButton.hidden, false, 'Blame stays visible for files with useful history');
    assert.equal(blameButton.disabled, true, 'Blame is not clickable in diff mode');
    const mdPath = '/repo/app/README.md';
    const mdItem = api.fileEditorItemFor(mdPath);
    api.setFileEditorViewMode(mdPath, 'split', mdItem);
    api.updateFileEditorBlameButton(blameButton, mdPath, trackedHistoryState({}), mdItem);
    assert.equal(blameButton.disabled, true, 'Blame is not clickable in split mode');
    api.setFileEditorViewMode(mdPath, 'preview', mdItem);
    api.updateFileEditorBlameButton(blameButton, mdPath, trackedHistoryState({}), mdItem);
    assert.equal(blameButton.disabled, true, 'Blame is not clickable in preview mode');
    api.setFileEditorViewMode(codePath, 'diff', codeItem);
    assert.equal(api.fileEditorGitActionControlsVisible(codePath, trackedHistoryState({diffLoaded: true, diff: ''}), codeItem), true, 'active diff mode keeps the paired git controls visible so Exit diff remains available');
    // (RECURRING): pressing DIFF on a git-tracked file with useful history but a CLEAN working tree
    // (empty HEAD-vs-working diff) must NOT force-exit diff mode — the FROM/TO sha ref picker has to stay
    // reachable so the user can compare ARBITRARY refs. A clean README.md (many commits, no working changes)
    // used to snap back to edit and hide the picker entirely. codePath is in diff mode here.
    assert.equal(api.fileStateCanRenderDiffView(codePath, trackedHistoryState({diffLoaded: true, diff: ''})), true, 'a clean file WITH useful git history can still render the Diff editor shell and ref picker');
    assert.equal(api.fileStateCanRenderDiffView(codePath, trackedHistoryState({diffLoaded: true, diffUnavailable: true, diff: ''})), false, 'a diff transport/error state does not render the Diff editor shell just because history exists');
    assert.equal(api.diffModeShouldFallBackToEdit(codePath, trackedHistoryState({diffLoaded: true, diff: ''}), codeItem), false, 'a clean file WITH useful git history stays in diff mode so the FROM/TO ref picker stays reachable');
    assert.equal(api.diffModeShouldFallBackToEdit(codePath, {kind: 'text', gitRoot: '/repo/app', gitTracked: true, gitHasHistory: false, gitHistory: [], diffLoaded: true, diff: ''}, codeItem), true, 'a file WITHOUT useful history still falls back to edit when its diff is empty');
    assert.equal(api.diffModeShouldFallBackToEdit(codePath, {kind: 'text', gitTracked: true, gitHasHistory: true, gitHistory: fileHistory, diffLoaded: true, diff: 'diff --git a/a b/a'}, codeItem), true, 'files outside a repo cannot remain in Differ mode even with stale useful-history metadata');
    assert.equal(api.diffModeShouldFallBackToEdit(codePath, trackedHistoryState({diffLoaded: true, diff: 'diff --git a/a b/a'}), codeItem), false, 'a file with a real diff stays in diff mode (control)');
    assert.ok(/async function enterFileEditorDiffMode[\s\S]*!fileStateHasRepo\(path, state\)[\s\S]*fileStateHasRepo\(path, current\) && \(openFileDiffAvailable\(current\) \|\| fileStateHasUsefulGitHistory\(current\)\)[\s\S]*setFileEditorViewMode\(path, 'diff', item\)/.test(source), 'pressing Diff keeps clean files with useful history in diff mode after the default diff load finishes, but only for files under a repo');
    api.updateFileEditorDiffButton(diffButton, codePath, {kind: 'text', gitTracked: false, diffLoaded: true, diff: 'diff --git a/a b/a'}, codeItem);
    assert.equal(diffButton.hidden, true, 'untracked files stay diff-button-free even in diff mode');
    const diffExpandButton = new TestElement('diff-expand-button');
    api.setFileEditorViewMode(codePath, 'edit', codeItem);
    api.updateFileEditorDiffExpandButton(diffExpandButton, codePath, {kind: 'text', gitTracked: true, diffLoaded: true, diff: 'diff --git a/a b/a'}, codeItem);
    assert.equal(diffExpandButton.hidden, true, 'Expand unchanged is hidden outside Diff mode');
    api.setFileEditorViewMode(codePath, 'diff', codeItem);
    api.updateFileEditorDiffExpandButton(diffExpandButton, codePath, {kind: 'text', gitTracked: true, diffLoading: true}, codeItem);
    assert.equal(diffExpandButton.hidden, true, 'Expand unchanged is hidden while the diff is still loading');
    api.updateFileEditorDiffExpandButton(diffExpandButton, codePath, {kind: 'text', gitTracked: true, diffLoaded: true, diff: ''}, codeItem);
    assert.equal(diffExpandButton.hidden, true, 'Expand unchanged is hidden when the loaded diff has no unchanged-context folds to control');
    api.updateFileEditorDiffExpandButton(diffExpandButton, codePath, {kind: 'text', gitTracked: true, diffLoaded: true, diff: 'diff --git a/a b/a'}, codeItem);
    assert.equal(diffExpandButton.hidden, false, 'Expand unchanged is shown only for an active loaded diff');
    assert.equal(diffExpandButton.disabled, false, 'Expand unchanged is clickable for an active loaded diff');
    assert.equal(diffExpandButton.attributes['aria-pressed'], 'false', 'Expand unchanged reflects the persisted toggle state');
    assert.ok(/updateFileEditorDiffExpandButton\(diffExpandButton, path, state, item\);\s*syncEditorDiffRefPanel/.test(source), 'rendering leaves Expand unchanged visibility owned by its dedicated updater');
    const noHistoryPath = '/repo/app/DOIT.37.md';
    api.setOpenFileStateForTest(noHistoryPath, {kind: 'text', gitTracked: true, gitHasHistory: false, gitHistory: []});
    assert.deepStrictEqual([...api.fileDiffRefHistoryItems(noHistoryPath)], [], 'file editor ref history is empty when the file has no file-level history');
    assert.deepStrictEqual([...api.diffRefFromSuggestions('/repo/app', noHistoryPath)], [], 'file editor FROM picker does not show unrelated repo history for a no-history file');
    const historyPath = '/repo/app/src/history.md';
    api.setOpenFileStateForTest(historyPath, {
      kind: 'text',
      gitTracked: true,
      gitHasHistory: true,
      gitHistory: [
        {ref: 'abc123def456', short: 'abc123d', subject: 'touch history.md'},
        {ref: '987654321000', short: '9876543', subject: 'create history.md'},
      ],
    });
    assert.deepStrictEqual(Array.from(api.diffRefFromSuggestions('/repo/app', historyPath)).map(item => item.short), ['HEAD', 'abc123d', '9876543'], 'file editor FROM picker uses file-specific history when it exists');
    assert.ok(api.diffRefControlsHtml({compact: true, repo: '/repo/app', path: historyPath}).includes(`data-diff-ref-path="${historyPath}"`), 'editor FROM/TO controls carry the file path for file-scoped history');
    api.setFileExplorerSessionFilesPayloadForTest({
      session: '8002',
      loaded: true,
      files: [],
      repos: [{repo: '/home/test/yolomux.dev8002'}],
      refs_by_repo: {'/home/test/yolomux.dev8002': [
        {ref: 'HEAD', short: 'HEAD', subject: 'base commit'},
        {ref: 'current', short: 'current', subject: 'working tree'},
        {ref: 'ec78c03adedae7e925692238da9cfad23eb03c5f', short: 'ec78c03a', subject: 'Stabilize tab lifecycle and stats guides'},
      ]},
      errors: [],
    });
    const differRefs = api.diffRefFromSuggestions('~/yolomux.dev8002');
    assert.deepStrictEqual(canonical(differRefs.map(item => item.short)), ['HEAD', 'ec78c03a'], 'Differ FROM picker finds previous SHA even when repo keys need home-path normalization');
    assert.deepStrictEqual(canonical(api.diffRefPopoverItems('HEAD', {suggestions: differRefs, showAll: true}).map(item => item.short)), ['HEAD', 'ec78c03a'], 'opening the Differ FROM picker shows the previous SHA instead of filtering to only HEAD');
    assert.notEqual(
      api.codeMirrorConfigSignature(codePath, {mode: 'diff', expand: false}),
      api.codeMirrorConfigSignature(codePath, {mode: 'diff', expand: true}),
      'Diff expand/collapse changes the CodeMirror signature so the merge view rebuilds',
    );
    const editConfigSignature = JSON.parse(api.codeMirrorConfigSignature(codePath, {mode: 'edit'}));
    const diffConfigSignature = JSON.parse(api.codeMirrorConfigSignature(codePath, {mode: 'diff'}));
    assert.equal(Object.prototype.hasOwnProperty.call(editConfigSignature, 'wrap'), false, 'word wrap is live-reconfigured, not part of the CodeMirror rebuild signature');
    assert.equal(Object.prototype.hasOwnProperty.call(editConfigSignature, 'lineNumbers'), false, 'line numbers are live-reconfigured, not part of the CodeMirror rebuild signature');
    assert.equal(Object.prototype.hasOwnProperty.call(diffConfigSignature, 'wrap'), false, 'word wrap cannot force a diff editor rebuild');
    api.setFileEditorViewMode(codePath, 'edit', codeItem);
  });

  test('runtime interval delay normalizes invalid values', () => {
    const api = loadYomux('', ['1']);
    assert.equal(api.runtimeIntervalDelay(3000), 3000);
    assert.equal(api.runtimeIntervalDelay(1250), 1250);
    assert.equal(api.runtimeIntervalDelay(0), 1);
  });

  test('every production runtime interval has one source-of-truth classification', () => {
    const api = loadYomux('', ['1']);
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    const names = Array.from(source.matchAll(/resetRuntimeInterval\('([^']+)'/g), match => match[1]);
    const expected = [
      'latency', 'events-fallback', 'auto-approve', 'tabber-activity-fallback', 'file-index-refresh',
      'file-index-building', 'debug-stats', 'debug-system', 'debug-logs',
      'chat-relative-times',
    ].sort();
    assert.deepStrictEqual([...new Set(names)].sort(), expected, 'the source audit must name every production resetRuntimeInterval owner');
    for (const name of expected) {
      const entry = canonical(api.runtimeIntervalCatalogForTest(name));
      assert.ok(entry, `${name} has an explicit timer classification`);
      assert.ok(Array.isArray(entry.classes) && entry.classes.length > 0, `${name} names at least one reason`);
      for (const timerClass of entry.classes) assert.ok(api.runtimeTimerClassCatalogForTest()[timerClass], `${name} uses a named timer class`);
      assert.equal(typeof entry.source, 'string');
      assert.ok(entry.source.length > 20, `${name} records its source of truth`);
    }
    for (const timerClass of ['poll:no-change', 'sample', 'lease', 'external-reconcile', 'repair', 'fallback', 'local-display']) {
      assert.equal(typeof api.runtimeTimerClassCatalogForTest()[timerClass], 'string', `${timerClass} remains a distinct timer class`);
    }
    assert.ok(/function syncFileIndexStatusPollInterval\(\)[\s\S]*clientEventTransportState\.connected === true[\s\S]*clearRuntimeInterval\('file-index-refresh'\)[\s\S]*resetRuntimeInterval\('file-index-refresh', refreshAllIndexedDirsStatus/.test(source), 'full indexed-root reconciliation remains disconnected-transport repair');
    assert.ok(/if \(!fileIndexStatusPollRoots\.size\)[\s\S]*clearRuntimeInterval\('file-index-building'\)[\s\S]*resetRuntimeInterval\('file-index-building', refreshBuildingFileIndexStatuses/.test(source), 'building roots keep targeted read-only status checks until their badges settle');
    assert.deepStrictEqual(canonical(api.runtimeIntervalCatalogForTest('events')), null, 'the normal event-log discovery loop remains retired');
  });

  await testAsync('named runtime intervals wait for async work before scheduling the next run', async () => {
    const scheduled = [];
    const cleared = new Set();
    let nextTimer = 1;
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, delay) {
        const timer = nextTimer++;
        scheduled.push({timer, callback, delay});
        return timer;
      },
      clearTimeout(timer) { cleared.add(timer); },
    });
    let finishWork;
    const work = new Promise(resolve => { finishWork = resolve; });
    let runs = 0;
    api.resetRuntimeIntervalForTest('unit-runtime-loop', () => {
      runs += 1;
      return work;
    }, 1237);
    assert.deepStrictEqual(canonical(api.runtimeIntervalStateForTest('unit-runtime-loop')), {active: true, delay: 1237, timer: scheduled.find(item => item.delay === 1237).timer});
    const first = scheduled.filter(item => item.delay === 1237);
    assert.equal(first.length, 1, 'one named loop owns one pending timer');
    first[0].callback();
    await flushAsyncWork();
    assert.equal(runs, 1, 'the pending timer invokes its callback once');
    assert.equal(scheduled.filter(item => item.delay === 1237).length, 1, 'no next timer is scheduled while async work is unresolved');
    finishWork();
    await flushAsyncWork();
    await flushAsyncWork();
    const afterSettle = scheduled.filter(item => item.delay === 1237);
    assert.equal(afterSettle.length, 2, 'the next full delay starts only after async work settles');
    api.resetRuntimeIntervalForTest('unit-runtime-loop', () => {}, 1237);
    assert.equal(scheduled.filter(item => item.delay === 1237).length, 2, 'resetting the same named cadence updates the callback without adding a timer');
    assert.equal(api.clearRuntimeIntervalForTest('unit-runtime-loop'), true);
    assert.equal(api.runtimeIntervalActiveForTest('unit-runtime-loop'), false);
    assert.equal(cleared.has(afterSettle[1].timer), true, 'clearing the named loop cancels its pending timer');
  });

  await testAsync('runtime interval diagnostics distinguish useful work from no-change work', async () => {
    const scheduled = [];
    let nextTimer = 1;
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, delay) {
        const timer = nextTimer++;
        scheduled.push({timer, callback, delay});
        return timer;
      },
      clearTimeout() {},
    });
    api.resetRuntimeIntervalForTest('latency', () => null, 10);
    const first = scheduled.filter(item => item.delay === 10);
    assert.equal(first.length, 1);
    first[0].callback();
    await flushAsyncWork();
    await flushAsyncWork();
    let diagnostic = canonical(api.runtimeIntervalDiagnosticsForTest('latency')[0]);
    assert.equal(diagnostic.lastResult, 'no-change');
    assert.equal(diagnostic.lastUsefulAtMs, 0);
    api.resetRuntimeIntervalForTest('latency', () => ({latencyMs: 3}), 10);
    const second = scheduled.filter(item => item.delay === 10);
    assert.equal(second.length, 2);
    second[1].callback();
    await flushAsyncWork();
    await flushAsyncWork();
    diagnostic = canonical(api.runtimeIntervalDiagnosticsForTest('latency')[0]);
    assert.equal(diagnostic.lastResult, 'useful');
    assert.ok(diagnostic.lastUsefulAtMs > 0);
  });

  test('CodeMirror search supports literal and regexp options', () => {
    const api = loadYomux('', ['1']);
    assert.deepStrictEqual(canonical(api.codeMirrorSearchMatches('foo bar foo', 'foo')), [
      {from: 0, to: 3},
      {from: 8, to: 11},
    ]);
    assert.equal(api.codeMirrorSearchMatchSummary('foo bar foo', 'foo', {from: 8, to: 11, head: 11}).text, '2/2');
    assert.equal(api.codeMirrorSearchMatchSummary('Foo foo', 'foo', {head: 0}, {caseSensitive: true}).text, '1/1');
    assert.equal(api.codeMirrorSearchMatchSummary('food foo', 'foo', {head: 0}, {wholeWord: true}).text, '1/1');
    assert.equal(api.codeMirrorSearchMatchSummary('abc', '[', {head: 0}, {regexp: true}).text, '0/0');
    assert.deepStrictEqual(canonical(api.codeMirrorSearchMatches('vsrv_rust: v0.22.0 0b3ba (/home/tester/vortex/vsrv-0.22.0)', '/home/tester/vortex/vsrv-0.22.0')), [
      {from: 26, to: 57},
    ], 'absolute paths with dots and hyphens are searched as literal text');
  });

  test('menu and refresh state share guarded runtime owners', () => {
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    const menuStart = source.indexOf('function bindAppMenuHover(');
    const menuEnd = source.indexOf('function openAppMenu(', menuStart);
    assert.ok(menuStart > 0 && menuEnd > menuStart, 'could not locate bindAppMenuHover body');
    const menuBody = source.slice(menuStart, menuEnd);
    assert.ok(menuBody.includes('canOpen: event => autoFocusCanFollowCursor(event) || appMenuIsOpen()'), 'menu hover-open shares the cursor-capability gate but still switches while a menu is manually open');
    assert.ok(menuBody.includes('openAppMenuId === menuId'), 'old menu hover-close timers must not close a newer open menu');
    const activePreferenceStart = source.indexOf('function activePreferenceControl(');
    const activePreferenceEnd = source.indexOf('function clampPreferenceNumber(', activePreferenceStart);
    assert.ok(activePreferenceStart > 0 && activePreferenceEnd > activePreferenceStart, 'could not locate activePreferenceControl body');
    const activePreferenceBody = source.slice(activePreferenceStart, activePreferenceEnd);
    assert.ok(activePreferenceBody.includes('[data-preference-section-toggle]'), 'preference section buttons are preserved through search focusout');
    assert.ok(activePreferenceBody.includes('[data-preferences-reset-all]'), 'global reset button is preserved through search focusout');
    assert.ok(activePreferenceBody.includes('[data-preferences-reset-confirm]'), 'global reset confirmation button is preserved through focusout');
    assert.equal(source.includes('let sessionFilesRequestId = 0;'), false, 'standalone Changes request id is removed');
    assert.ok(/const fileExplorerSessionFilesState = \{[\s\S]*guard: makeGenerationGuard\(\)/.test(source), 'Finder diff payload, signature, loading, and stale-response guard share one record');
    assert.ok(source.includes('const requestIsCurrent = state.guard.begin();'), 'Finder and Differ fetches reject stale responses through their destination record guard');
    assert.ok(source.includes('function activeChangesControl'), 'Finder diff renders can detect active controls');
    assert.ok(source.includes('!activeChangesControl(panel)'), 'background Changes renders preserve active selects and ref controls');
    assert.ok(source.includes('function sessionFilesRenderOptions'), 'modified-file fetch rendering distinguishes silent polls from explicit user refreshes');
    assert.ok(source.includes('const loadingPromise = (async () => {'), 'editor file loading keeps a promise handle for guarded cleanup');
    assert.ok(source.includes('if (state.loadingPromise === loadingPromise) delete state.loadingPromise;'), 'editor file loading retires only the promise owned by its captured state');
    assert.ok(source.includes('const activitySummaryState = {') && source.includes('guard: makeGenerationGuard()'), 'activity summary payload and refresh generation share one record');
    assert.ok(source.includes('if (activitySummaryState.refreshing && options.force !== true) return;'), 'activity summary polling skips overlapping non-forced refreshes');
    assert.ok(source.includes('const transcriptMetadataState = {') && source.includes('guard: makeGenerationGuard()'), 'metadata payload and request generation share one record');
    assert.ok(source.includes('if (transcriptMetadataState.request && options.force !== true) return transcriptMetadataState.request;'), 'metadata refreshes dedupe ordinary overlap while explicit forced mutations can supersede stale work');
    const reconnectStart = source.indexOf('function scheduleReconnectResync(');
    const reconnectEnd = source.indexOf('function resyncVisibleTerminalRemoteSizes(', reconnectStart);
    assert.ok(reconnectStart > 0 && reconnectEnd > reconnectStart, 'could not locate reconnect resync body');
    const reconnectBody = source.slice(reconnectStart, reconnectEnd);
    assert.ok(reconnectBody.includes('refreshAll({forceMetadata: false, settleTerminalResize: false});'), 'reconnect resync uses ordinary metadata convergence without the manual-refresh settle claim');
    assert.equal(reconnectBody.includes('refreshAll();'), false, 'reconnect resync cannot invoke the forced metadata path');
    assert.ok(source.includes('transcriptMetadataState.loading = true;'), 'metadata refreshes expose a loading state');
    assert.ok(source.includes('infoMetadataLoadingHtml()'), 'YO!info renders an explicit repo-metadata loading state');
    assert.ok(source.includes('const notificationLastSentLimit = 512;'), 'notification signature cache has a bounded size');
    assert.ok(source.includes('const sessionStatusRecords = new Map();'), 'session status, notification throttle, working tone, and badge pulse state share one session-keyed owner');
    assert.ok(source.includes('setLimitedMapEntry(record.notificationLastSent, key, sentAt, notificationLastSentLimit);'), 'per-session notification signatures use the shared bounded-map helper');
    assert.ok(source.includes('const watchedPrRecords = new Map();'), 'watched-PR status and notification throttles share one PR-keyed owner');
    assert.ok(source.includes('setLimitedMapEntry(record.notificationLastSent, key, now, notificationLastSentLimit);'), 'watched-PR notification transition keys use the shared bounded-map helper');
    assert.equal(/\b(?:openFiles|fileIdentityByPath|openFilePathByIdentity|fileOpenPromisesByPath)\b/.test(source), false, 'open-file content, identity, and in-flight state have no parallel legacy maps or aliases');
    assert.ok(/function readNotificationDelivery\(\)[\s\S]*safeJsonParse\(/.test(source) && /function clientEventEnvelope\(event\)[\s\S]*safeJsonParse\(/.test(source), 'stored notification and client-event JSON reads reuse the safe parser');
    assert.ok(/function chatRelativeTimesVisibleConsumer\(\)[\s\S]*document\.visibilityState !== 'hidden'[\s\S]*itemInLayout\(chatItemId\)[\s\S]*itemIsActivePaneTab\(chatItemId\)/.test(source), 'chat relative-time refresh has one foreground active-panel consumer predicate');
    assert.ok(/function syncChatRelativeTimesRefresh\(\)[\s\S]*resetRuntimeInterval\('chat-relative-times',[\s\S]*!chatRelativeTimesVisibleConsumer\(\)\) return null;[\s\S]*refreshChatRelativeTimes\(\)/.test(source), 'chat relative-time timer skips the DOM query without a visible consumer');
    assert.ok(/function latencyVisibleConsumer\(\)[\s\S]*topbar-pack-hide-latency[\s\S]*jsDebugStatsPanelVisible[\s\S]*document\.visibilityState !== 'hidden'/.test(source), 'latency work has one topbar-or-stats visible-consumer predicate');
    assert.ok(/resetRuntimeInterval\('latency',[\s\S]*!latencyVisibleConsumer\(\)\) return null;[\s\S]*return updateLatency\(\)/.test(source), 'latency timer skips ping, JSON sizing, and DOM rendering without a visible consumer');
    assert.equal(/const (?:sessionStateKeys|notificationLastSent|workingAgentNotificationTones|workingAgentTransitionNotificationPending|metadataBadgePulseUntil) = new Map\(\)/.test(source), false, 'parallel session status maps cannot return');
    assert.ok(source.includes('const toastRecords = new Map();'), 'toast nodes and numeric-ID timers share one record owner');
    assert.equal(/const attentionAlertTimers = new Map\(\)|function replaceSessionMetadata[\s\S]*?toastRecords,/.test(source), false, 'toast records are not split into a parallel timer map or passed through session-key rekeying');
    assert.ok(source.includes('const attentionAcknowledgementRecords = new Map();'), 'acknowledgement cache, timer, and pending state share one key record');
    assert.equal(/const (?:promptAttentionClears|attentionAcknowledgementTimers) = new Map\(\)|const attentionAcknowledgementPendingKeys = new Set\(\)/.test(source), false, 'parallel acknowledgement containers cannot return');
    // General form of the same rule: NO top-level `attentionAcknowledgement*` (or
    // `promptAttention*`) Map/Set may exist besides the one canonical `attentionAcknowledgementRecords`
    // owner -- catches any future differently-named parallel container (e.g. a permanently-rejected
    // key set), not just the two specific historical names above.
    assert.deepEqual(
      [...source.matchAll(/^const ((?:attentionAcknowledgement|promptAttention)\w*) = new (?:Map|Set)\(\);/gm)]
        .map(match => match[1])
        .filter(name => name !== 'attentionAcknowledgementRecords'),
      [],
      'no parallel attention-acknowledgement Map/Set may exist beside attentionAcknowledgementRecords',
    );
    assert.ok(/function clearSessionEphemeralRuntimeState\(session\)[\s\S]*tmuxWindowNavigationRecords\.delete\(session\)[\s\S]*terminalTmuxInputStates\.delete\(session\)[\s\S]*altScreenWheelRemainder\.delete\(session\)[\s\S]*clearAgentWindowActivityRecordsForSession\(session\)[\s\S]*clearSessionAttentionAcknowledgementRecords\(session\)/.test(source), 'one detach helper clears every in-flight session runtime family');
    assert.equal((source.match(/pendingPaneViewStateCaptures\.delete\(session\)/g) || []).length, 1, 'pending pane-view captures have one session lifecycle owner');
    assert.ok(/function detachSessionUi\(session\)[\s\S]*pendingPaneViewStateCaptures\.delete\(session\)[\s\S]*function clearSessionUiState/.test(source), 'detach owns pending pane-view capture cleanup before durable session state is cleared or migrated');
    assert.ok(/function dismissNotificationsForTarget\(item, options = \{\}\)[\s\S]*for \(const \[id, record\] of toastRecords\.entries\(\)\)[\s\S]*function dismissSessionToasts\(session, options = \{\}\)[\s\S]*dismissNotificationsForTarget\(session, options\)/.test(source), 'session toast cleanup delegates to the shared target-notification record owner');
    assert.equal(/moveAttentionAlertsForSession|querySelectorAll\(['"]\.toast\[data-toast-kind=/.test(source), false, 'toast cleanup has no metadata-only rename path or parallel DOM scan');
    assert.ok(source.includes('existing?.delay === normalizedDelay'), 'runtime intervals keep their timer phase when refresh delays are unchanged');
    const bootBody = source.slice(source.indexOf('async function boot()'), source.indexOf('\nboot();'));
    assert.ok(bootBody.indexOf('bindClipboardPaste();') > bootBody.indexOf('const initialAutoStatusesPromise = loadAutoStatuses().catch'), 'image paste binding is installed after starting the background auto-status refresh');
    assert.ok(bootBody.indexOf('bindClipboardPaste();') < bootBody.indexOf('await refreshTranscripts({refreshAuto: false})'), 'image paste binding does not wait on background auto-status refresh');
    // C12 F3: terminal fit scheduling collapsed from rAF + 80ms + 250ms (three fits) to one rAF + a single
    // trailing fit; the redundant middle timer (fitFinalTimer) is gone.
    assert.equal(source.includes('item.fitFinalTimer'), false, 'C12 F3: the redundant third fit timer is removed');
    assert.ok(/function scheduleFit[\s\S]*?requestAnimationFrame\([\s\S]*?item\.fitTimer = setTimeout/.test(source), 'C12 F3: fit scheduling is one rAF plus a single trailing timeout');
    const terminalFunctionBody = (name, nextName) => {
      const start = source.indexOf(`function ${name}(`);
      const end = source.indexOf(`function ${nextName}(`, start);
      assert.ok(start > 0 && end > start, `could not locate ${name} body`);
      return source.slice(start, end);
    };
    assert.ok(/--mono-font[\s\S]*terminalFontFamily/.test(terminalFunctionBody('terminalProbeFontFamily', 'terminalContentSize')), 'terminal fallback cell measurement uses the shared bundled mono font token');
    assert.equal(source.includes("probe.style.font = '13px ui-monospace"), false, 'terminal fallback cell measurement must not use a hardcoded fallback font stack');
    assert.ok(/contentWidth[\s\S]*cellWidth[\s\S]*terminalFontSize[\s\S]*terminalFontFamily/.test(terminalFunctionBody('terminalFitSignature', 'terminalFitIsUnchanged')), 'terminal fit skips are keyed by pane size, cell metrics, and terminal font settings');
    const fitBody = terminalFunctionBody('fitTerminal', 'sendRemoteResize');
    const fitGuard = /terminalFitIsUnchanged\(item, size\)[\s\S]*return[\s\S]*if \(changed\) item\.term\.resize/;
    assert.ok(fitGuard.test(fitBody), 'terminal fit drops duplicate observer echoes before calling term.resize again');
    assert.equal(fitGuard.test(fitBody.replace('if (options.force !== true && !claim && unchanged) return;', '')), false, 'the contract rejects a missing early return');
    assert.equal(fitGuard.test(fitBody.replace('if (changed) item.term.resize', 'item.term.resize')), false, 'the contract rejects an unconditional resize');
    const dockviewSource = fs.readFileSync('static_src/js/yomux/75_dockview_layout.js', 'utf8');
    assert.ok(/function dockviewScheduleLayoutToHost\(api = dockviewLayoutState\.api, host = dockviewLayoutState\.host\)[\s\S]*requestAnimationFrame\(\(\) => \{[\s\S]*dockviewLayoutToHost\(api, host\)/.test(dockviewSource), 'Dockview host ResizeObserver layout work is coalesced to one layout per frame');
    assert.equal(source.includes('esm.sh'), false, 'CodeMirror loading never falls back to a third-party CDN');
    const codeMirrorLoaderSource = fs.readFileSync('static_src/js/yomux/45_file_explorer_actions.js', 'utf8');
    assert.ok(codeMirrorLoaderSource.includes("t('editor.codemirrorBundleUnavailable', {detail, path: '/static/codemirror.js'})"), 'CodeMirror loading reports local bundle failures through a localized reason');
    assert.ok(source.includes('maybeHandleServerVersionChange(transcriptMetadataState.payload.server_version, transcriptMetadataState.payload.client_revision)'), 'the metadata poll checks the live server version and client bundle revision');
    // #39: the new-session picker greys an installed-but-logged-out agent and names its login command;
    // the metadata poll refreshes agentAuth so it re-enables after the user logs in.
    assert.ok(/function agentLoggedIn\(agent\)[\s\S]*entry\.available !== false/.test(source), '#39: agentLoggedIn consumes the server-owned tri-state availability decision');
    assert.ok(source.includes('const loggedOut = available && !agentLoggedIn(agent);'), '#39: the new-session picker computes a logged-out state per agent');
    assert.ok(/disabled: readOnlyMode \|\| !available \|\| loggedOut \|\| capped/.test(source), '#39: a logged-out agent is disabled in the picker');
    assert.ok(/loggedOut[\s\S]*?t\('menu\.tmux\.runLogin', \{command: agentLoginCommand\(agent\)\}\)/.test(source), '#39: a logged-out agent shows its login command as the menu detail (via t())');
    assert.equal(JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'))['menu.tmux.runLogin'], 'Run {command}', '#39/#121: the login-command detail renders "Run <command>" in English');
    assert.ok(/function agentUnavailableReason\(agent\)[\s\S]*unavailable_reason/.test(source), '#62: unavailable agents carry a server-provided reason');
    assert.ok(/agentUnavailableReason\(agent\) === 'not-on-path'[\s\S]*t\('menu\.tmux\.agentUnavailablePath'\)/.test(source), '#62: missing agent CLIs show the server-PATH detail');
    assert.equal(JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'))['menu.tmux.agentUnavailablePath'], 'Not on server PATH', '#62: missing-agent detail is localized in English');
    assert.ok(/function applyAgentAvailabilityPayload[\s\S]*payload\.agentAuth[\s\S]*payload\.availableAgents/.test(source) && source.includes('applyAgentAvailabilityPayload(transcriptMetadataState.payload)'), '#39: the metadata poll refreshes agent login and installed-agent status');
    // #41: the frontend mirrors the server's auto backend resolution (codex -> claude -> deterministic)
    // so the chat input enables to match what the backend will run, and defaults to auto.
    assert.ok(/const YOAGENT_CHAT_BACKENDS = agentClientKindsWithCapability\('managedChat'\)/.test(source) && /function yoagentResolvedBackend\(\)[\s\S]*?for \(const agent of YOAGENT_CHAT_BACKENDS\)[\s\S]*?yoagentBackendUsable\(agent\)/.test(source), '#41: yoagentResolvedBackend prefers configured managed chat clients');
    assert.ok(source.includes("initialSetting('yoagent.backend', 'auto')"), '#41: the YO!Agent backend default is auto');
    assert.ok(/function yoagentChatEnabled\(\)[\s\S]*YOAGENT_CHAT_BACKENDS\.includes\(yoagentResolvedBackend\(\)\)/.test(source), '#41/#72: chat-enabled tracks only usable model-backed chat');
    assert.ok(/maybeHandleServerVersionChange[\s\S]*normalizedServerVersion !== bootVersion[\s\S]*updateNotificationAllowsVersion\(bootVersion, normalizedServerVersion\)/.test(source), 'server/client-version reload is gated on the boot version and the reload_on_update threshold');
    assert.ok(/function updateNotificationAllowsVersion\([^)]*\)[\s\S]*cleanLevel === 'none'[\s\S]*targetParts\[1\] !== currentParts\[1\][\s\S]*cleanLevel === 'patch'[\s\S]*targetParts\[2\] !== currentParts\[2\][\s\S]*cleanLevel === 'patch'/.test(source), 'update notification threshold follows SemVer major/minor/patch mismatches');
    assert.ok(/maybeHandleServerVersionChange[\s\S]*boolSetting\('general\.reload_on_update_auto'[\s\S]*reloadIsSafe\(\)/.test(source), 'auto-reload only fires when enabled and reloadIsSafe()');
    const updateApi = loadYomux('', ['1']);
    assert.equal(updateApi.normalizeUpdateNotificationLevelForTest(true), 'patch', 'legacy true maps to patch notifications');
    assert.equal(updateApi.normalizeUpdateNotificationLevelForTest(false), 'none', 'legacy false maps to no update notifications');
    assert.equal(updateApi.updateNotificationAllowsVersionForTest('0.3.25', '0.3.26', 'patch'), true, 'patch threshold notifies for patch updates');
    assert.equal(updateApi.updateNotificationAllowsVersionForTest('0.3.25', '0.3.26', 'minor'), false, 'minor threshold suppresses patch-only updates');
    assert.equal(updateApi.updateNotificationAllowsVersionForTest('0.3.25', '0.4.0', 'major'), false, 'major threshold suppresses minor-only updates');
    assert.equal(updateApi.updateNotificationAllowsVersionForTest('0.3.25', '0.4.0', 'minor'), true, 'minor threshold notifies for minor updates');
    assert.equal(updateApi.updateNotificationAllowsVersionForTest('0.3.25', '1.0.0', 'minor'), true, 'minor threshold includes major updates');
    assert.equal(updateApi.updateNotificationAllowsVersionForTest('0.3.25', '1.0.0', 'major'), true, 'major threshold notifies for major updates');
    assert.equal(updateApi.updateNotificationAllowsVersionForTest('0.3.25', '0.3.24', 'patch'), true, 'patch threshold prompts for server/client patch rollback mismatches');
    assert.equal(updateApi.updateNotificationAllowsVersionForTest('0.3.25', '0.2.0', 'minor'), true, 'minor threshold prompts for server/client minor rollback mismatches');
    assert.equal(updateApi.updateNotificationAllowsVersionForTest('1.0.0', '0.9.0', 'major'), true, 'major threshold prompts for server/client major rollback mismatches');
    assert.equal(updateApi.updateNotificationAllowsVersionForTest('0.3.25', '0.3.24', 'minor'), false, 'minor threshold still suppresses patch-only mismatches');
    assert.equal(updateApi.updateNotificationAllowsVersionForTest('0.3.25', '1.0.0', 'none'), false, 'none threshold suppresses update notifications');
    assert.ok(/function applyUpdateAvailable\(status, revision = null\)[\s\S]*status\.notify === false[\s\S]*return/.test(source), 'origin/main update cue respects the server-side notify threshold');
    assert.ok(/function reloadIsSafe\(\)[\s\S]*file\?\.dirty[\s\S]*isContentEditable/.test(source), 'reloadIsSafe refuses when an editor buffer is dirty or the user is typing');
    // YO!info and YO!Agent are independent virtual tabs. YO!info owns repo metadata; YO!Agent owns chat/activity.
    const createInfoPanelSource = source.slice(source.indexOf('function createInfoPanel()'), source.indexOf('function createYoagentPanel()'));
    const createYoagentPanelSource = source.slice(source.indexOf('function createYoagentPanel()'), source.indexOf('function bindYoagentPanel('));
    assert.ok(/function createInfoPanel\(\)[\s\S]*?id="info-content"[\s\S]*?info-tree-list/.test(source), 'YO!info panel hosts the relationship tree container');
    assert.equal(createInfoPanelSource.includes('id="info-watched"'), false, 'YO!info no longer hosts the old watched-PR table container');
    assert.equal(createInfoPanelSource.includes('yoagent-content'), false, 'YO!info panel does not host YO!Agent content');
    assert.ok(/function createYoagentPanel\(\)[\s\S]*?id="yoagent-content"/.test(source), 'YO!Agent has its own standalone panel content container');
    assert.equal(source.includes('class="info-subtabs"'), false, 'YO!info/YO!Agent no longer render an inner sub-tab toggle');
    assert.equal(createInfoPanelSource.includes('class="panel-detail-row"'), false, 'YO!info panel still avoids a redundant title/info bar');
    assert.equal(createInfoPanelSource.includes('id="meta-'), false, 'YO!info panel still avoids a subtitle meta bar');
    assert.equal(/class="transcript-head info-head"/.test(source), false, '#40: the duplicate sub-view title bar is gone');
    assert.ok(/renderAttached:\s*\(\) => \{[\s\S]*?renderInfoPanel\(\);[\s\S]*?\}/.test(source), 'YO!info registry hook renders only YO!info on attach');
    assert.ok(/key:\s*'yoagent'[\s\S]*?renderAttached:\s*\(\) => \{[\s\S]*?renderYoagentPanel\(\{preserveDraft: true, scrollBottom: false\}\);[\s\S]*?prewarmYoagent\(\);[\s\S]*?\}/.test(source), 'YO!Agent registry hook renders and prewarms its own panel');
    assert.ok(/function renderAttachedPanelContent\(item\)[\s\S]*?tabTypeForItem\(item\)\?\.renderAttached[\s\S]*?renderAttached\(item\)/.test(source), 'pooled panel attach dispatches through TAB_TYPES');
    assert.ok(/function renderDropSlot\(slot, session\)[\s\S]*?node\.appendChild\(panel\);\s*renderAttachedPanelContent\(session\);/.test(source), 'initial drop-slot attach renders virtual panels before metadata polling');
    assert.ok(/function syncActivePanelsInPlace\(previousActive = \[\]\)[\s\S]*?dropSlot\.replaceChildren\(desired\);[\s\S]*?updatePanelSlot\(desired, item, slot\);[\s\S]*?renderAttachedPanelContent\(item\);/.test(source), 'in-place panel swaps also render attached virtual panels');
    assert.ok(source.includes('function createYoagentPanel('), 'standalone YO!Agent panel builder exists');
    assert.ok(source.includes('function setInfoSubTab(') && source.includes('function applyInfoSubTab(') && source.includes('async function openInfoSubTab('), 'legacy sub-tab compatibility helpers remain');
    assert.ok(/function openInfoSubTab[\s\S]*?selectSession\(infoPanelSubTab === 'yoagent' \? yoagentItemId : infoItemId\)/.test(source), 'legacy YO!Agent opener activates the standalone YO!Agent tab');
    assert.ok(/function openYoagentRightPane\(\)[\s\S]*rightmostExistingPaneSlot\(\)[\s\S]*moveSessionToSlot\(yoagentItemId, targetSlot[\s\S]*splitVirtualItemToRightPane\(yoagentItemId, sourceSlot\)/.test(source), 'YO!Agent shortcut places the standalone YO!Agent tab in the right pane');
    const infoTabTypeSource = source.slice(source.indexOf("key: 'info'"), source.indexOf("key: 'yoagent'"));
    const yoagentTabTypeSource = source.slice(source.indexOf("key: 'yoagent'"), source.indexOf("key: 'files'"));
    assert.ok(/relocalize:\s*\(_item, panel\)[\s\S]*?renderInfoPanel\(\{force: true\}\)[\s\S]*?relocalizeInfoPanelChrome\(panel\)/.test(infoTabTypeSource), 'YO!info owns its forced locale repaint through the shared tab-type relocalizer');
    assert.ok(/relocalize:\s*\(_item, panel, options = \{\}\)[\s\S]*?renderYoagentPanel\(\{preserveDraft: true, allowBusyRebuild: options\.localeChange === true\}\)[\s\S]*?relocalizeYoagentPanelChrome\(panel\)/.test(yoagentTabTypeSource), 'YO!Agent owns its locale repaint and busy rebuild through the shared tab-type relocalizer');
    assert.ok(/function rerenderForLocale\(options = \{\}\)[\s\S]*?relocalizeMountedPanels\(options\)[\s\S]*?localeGlobalSurfaceHooks\.forEach\(run => run\(options\)\)/.test(source), 'a language switch dispatches mounted panels and global chrome through the shared locale registries');
    const terminalFacadeSource = fs.readFileSync('static_src/js/yomux/98_terminal_runtime_facade.js', 'utf8');
    assert.equal(/function virtualPanelControlsHtml\(session\)[\s\S]*terminal-tab/.test(terminalFacadeSource), false, '#40: Preferences and YO!info virtual pane controls do not render a redundant active-tab pill');
    assert.ok(/function relocalizeInfoPanelChrome[\s\S]*?data-info-refresh/.test(source), 'YO!info refresh chrome is localized in place');
    assert.ok(/function relocalizeYoagentPanelChrome[\s\S]*?data-yoagent-refresh/.test(source), 'YO!Agent refresh chrome is localized in place');
    assert.equal(/function relocalizeInfoPanelChrome[\s\S]*?info\.subtitle/.test(source), false, '#40/#50: no removed YO!info subtitle bar remains to relocalize');
    assert.ok(/let i18nApplyLocaleRequestId = 0/.test(source) && /async function applyLocale[\s\S]*?\+\+i18nApplyLocaleRequestId[\s\S]*?if \(requestId !== i18nApplyLocaleRequestId\) return/.test(source), '#50: overlapping language transitions cannot let an older catalog load repaint after the newer language choice');
    // Phase 1: the YO marker glyph is i18n-keyed (renders 優/优 under Chinese), not a hardcoded "YO".
    assert.ok(source.includes("esc(t('brand.marker'))"), 'the YO marker glyph renders via t(brand.marker)');
    // #81: a failed autosave-on-close falls through to the explicit save/discard/cancel dialog instead of
    // silently aborting the close.
    assert.ok(/if \(result\?\.saved === true\) return savedCloseState\(result\);[\s\S]*?showFileEditorDecisionDialog/.test(source), '#81: autosave-on-close failure falls back to the close dialog after checking the completed state');
    // #85/#86/#87/#88: toast removal honors countdownMs; reconnect confirmation is single-in-flight; the
    // repo popover is viewport-clamped; an equal-mtime unknown-size entry is treated as changed (re-stat).
    assert.ok(/scheduleToastRemoval\(id, node, options\.countdownMs \|\| toastDurationMs\)/.test(source), '#85: toast removal uses options.countdownMs through the shared scheduler');
    assert.ok(/function confirmSessionGoneOrReconnect[\s\S]*?if \(item\.confirmingGone\) return;[\s\S]*?item\.confirmingGone = true/.test(source), '#86: reconnect confirmation has an in-flight guard');
    assert.ok(/function showFileTreeRepoPopover[\s\S]*?clampToViewport\(/.test(source), '#87: the repo popover is clamped to the viewport');
    assert.ok(/function fileTreeRepoHoverController\(row, path\)[\s\S]*?createHoverPopover\([\s\S]*?canOpen: \(\) => row\.dataset\.isRepo === 'true' \|\| Boolean\(row\.dataset\.syncTargetTitle\)[\s\S]*?onOpen: \(\) => \{ if \(row\.dataset\.isRepo === 'true'\) void showRepoRowHoverPopover\(row, path\); \}/.test(source), '#87: repo and starred Finder rows use the shared delayed hover controller');
    assert.equal(source.includes('row.onmouseenter = () => showRepoRowHoverPopover(row, fullPath);'), false, '#87: repo directory hover must not open the popover immediately on mouseenter');
    assert.ok(/function fileEntryChanged[\s\S]*?state\.size == null \|\| entry\.size == null\) return true/.test(source), '#88: unknown-size equal-mtime entries are treated as changed');
    // #73: the item-keyed editor maps are cleaned up on close + migrated on rename (no unbounded growth),
    // and the per-pane LRU timestamp survives a session rename.
    assert.ok(/function removeFilePanelOwner[\s\S]*?forgetFileEditorViewState\(item\)[\s\S]*?tabLastActivatedAt\.delete\(item\)/.test(source), '#73: editor view-state + LRU timestamp are dropped on tab close');
    assert.ok(/function forgetFileEditorViewState\(item\) \{[^}]*storePdfReloadViewport\(item, null\)[^}]*fileEditorViewState\.delete\(item\)/.test(source), 'closing a PDF retires its browser reload checkpoint');
    assert.ok(/function renameOpenFilePath[\s\S]*?for \(const map of \[state\.viewMode, state\.previewZoom, fileEditorViewState, fileEditorDiffExpandOverrides, tabLastActivatedAt, tabActivationOrder\]\)[\s\S]*?map\.set\(newKey, map\.get\(oldKey\)\)/.test(source), '#73: editor view-state, LRU timestamp, and activation order are migrated on rename');
    assert.ok(/function replaceSessionMetadata[\s\S]*?tabLastActivatedAt,\s*tabActivationOrder,\s*\n\s*\]\)/.test(source), '#73: the LRU timestamp and activation order are rekeyed across a session rename');
    const infoCss = fs.readFileSync('static/yomux.css', 'utf8');
    assert.equal(/\.info-subview\s*\{/.test(infoCss), false, 'old merged sub-view CSS is removed');
    assert.equal(/\.info-subtab\.active\s*\{/.test(infoCss), false, 'old merged sub-tab active CSS is removed');
    assert.equal(/\.info-subtabs\s*\{/.test(infoCss), false, 'old merged sub-tab bar CSS is removed');
    assert.ok(/\.info-actions-bar\s*\{[\s\S]*?background:\s*var\(--pane-bar-bg/.test(infoCss), 'virtual panel action bars use the shared pane bar background token');
    assert.ok(/\.info-subtab-actions\s*\{[\s\S]*?margin-inline-start:\s*auto/.test(infoCss), 'refresh actions sit at the right side of the action bar');
    assert.ok(/\.info-list\s*\{[\s\S]*?background:\s*var\(--info-pane-bg\)/.test(infoCss), '#40: the light-mode YO!info body uses the shared pane surface token');
    assert.equal(infoCss.includes('border-bottom: 1px solid #263044'), false, 'YO!info rows do not hardcode the old dark separator');
    assert.equal(/\.info-row\s*\{/.test(infoCss), false, 'old YO!info table row CSS is removed');
    assert.equal(infoCss.includes('info-server-role'), false, 'YO!info server-role strip CSS is removed');
    assert.ok(/\.info-tree-record\s*\{[\s\S]*?border:\s*1px solid var\(--info-tree-record-border\)/.test(infoCss), 'YO!info tree records use the shared tree border token');
    assert.ok(/\.info-tree-group-children > \.info-tree-item::before\s*\{[\s\S]*?background:\s*var\(--info-tree-line\)/.test(infoCss), 'YO!info tree connectors use the shared tree line token');
    assert.equal(infoCss.includes('--info-column-resizer-hit-width'), false, 'old YO!info column resize tokens are removed');
    assert.ok(/\.preferences-panel,[\s\S]*?\.panel,[\s\S]*?\.summary\s*\{[^}]*grid-template-rows:\s*var\(--three-row-panel-layout\)/.test(infoCss), 'info-style panels inherit the shared three-row action scaffold');
    assert.ok(/\.info-panel\.details-collapsed\s*\{[^}]*grid-template-rows:\s*var\(--three-row-panel-layout\)/.test(infoCss), 'action row survives a collapsed detail header through the shared scaffold token');
    // #50: a language switch force-re-renders every localized surface and fires applyLocale optimistically.
    assert.ok(/function rerenderForLocale\(options = \{\}\)[\s\S]*?renderPreferencesPanels\(\{force: true\}\)[\s\S]*?renderBrandWordmark\(\)/.test(source), '#50: rerenderForLocale force-re-renders Preferences + the wordmark');
    assert.ok(/if \(path === 'general\.language'\) applyLocale\(resolveLocalePref\(value\)\)/.test(source), '#50: the language select switches locale optimistically, not on the poll');
    // #52: the Y-only wordmark highlight localizes its first glyph (優 / 优) via t(brand.wordmark.*).
    assert.ok(/function renderBrandWordmark\(\)[\s\S]*?t\('brand\.wordmark\.initial'\)[\s\S]*?t\('brand\.wordmark\.second'\)/.test(source), '#52: renderBrandWordmark localizes the product mark glyphs');
    assert.ok(/function topbarBackendVersionTitle\(\)[\s\S]*bootstrap\.backendLabel \|\| bootstrap\.backend[\s\S]*bootstrap\.versionStatus[\s\S]*function topbarBrandTitle\(\)[\s\S]*topbarBackendVersionTitle\(\)[\s\S]*topbarServerUptimeTitle\(\)/.test(source), 'top-left brand hover prefers the explicit backend label and release status before uptime');
    assert.ok(/function updateBrandTitles\(\)[\s\S]*brand\.title = topbarBrandTitle\(\)[\s\S]*version\.title = topbarVersionTitle\(\)/.test(source), 'top-left brand hover shows backend identity while version hover shows the commit SHA');
    assert.ok(/function topbarVersionTitle\(\)[\s\S]*lines\.push\(topbarBackendVersionTitle\(\)\)[\s\S]*bootstrap\.postReleaseCommits[\s\S]*t\('menu\.help\.about\.sha', \{sha\}\)[\s\S]*t\('menu\.help\.about\.commits', \{count: commitCount\}\)/.test(source), 'version hover starts with release identity and shows post-release commits, SHA, and commit count');
    assert.ok(/return `\$\{version\} \[\$\{backend\}\]`/.test(source), 'version hover formats release status before bracketed backend/runtime identity');
    // #47: tab drags use the native drag image (no JS clone-follow), and the drop-placement path reuses
    // cached tab rects during a drag instead of forcing sync layout (getBoundingClientRect) per move.
    assert.ok(/function startSessionDrag[\s\S]*?options\.dragImage \|\| source[\s\S]*?setDragImage\(dragImageSource/.test(source), '#47: tab drags default to the native tab drag image while allowing shared callers to override it');
    // C12 F2: dragstart must NOT force a layout reflow with getBoundingClientRect (it stalled the cold first drag).
    const startDragBody = source.slice(source.indexOf('function startSessionDrag'), source.indexOf('function endSessionDrag'));
    assert.equal(/\.getBoundingClientRect\(/.test(startDragBody), false, 'C12 F2: dragstart computes the grab offset without a getBoundingClientRect reflow');
    assert.ok(startDragBody.includes('event.offsetX') && startDragBody.includes('event.offsetY'), 'C12 F2: dragstart uses event.offsetX/offsetY for the drag-image offset');
    // User navigation is visual-first even for a cold tmux session; the rendered terminal owner
    // performs readiness reconciliation after applyLayoutSlots acknowledges the action.
    const activateExistingBody = source.slice(source.indexOf('async function activateTabInExistingPane'), source.indexOf('function filesOnlySlotForSession'));
    const moveSessionBody = source.slice(source.indexOf('async function moveSessionToSlot'), source.indexOf('async function dropSessionWithIntent'));
    assert.equal(activateExistingBody.includes('await ensureSession'), false, 'tab activation never awaits the backend before its first layout acknowledgement');
    assert.equal(moveSessionBody.includes('await ensureSession'), false, 'tab movement never awaits the backend before applying the target layout');
    assert.equal(source.includes('function sessionTerminalIsLive('), false, 'the retired pre-visual liveness fork is gone');
    const layoutActionsSource = fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8');
    assert.equal(layoutActionsSource.includes('await ensureSession'), false, 'no pane-tab move/split/drop action waits for tmux readiness before applying its visual layout');
    for (const [name, nextName] of [
      ['closeLayoutTabItem', 'function layoutWithReplacedItem'],
      ['minimizePaneFromLayout', 'function layoutWithExpandedPane'],
      ['expandPaneFromLayout', 'function closePaneFromLayout'],
      ['focusPanel', 'function focusTerminalFromUserAction'],
    ]) {
      const start = source.indexOf(`function ${name}`);
      const end = source.indexOf(nextName, start + 1);
      const body = source.slice(start, end > start ? end : start + 2500);
      assert.equal(/await\s|apiFetch/.test(body), false, `${name} remains synchronous-local before its visual acknowledgement`);
    }
    assert.equal(source.includes('function startCustomDragPreview'), false, '#47: the tab clone-follow preview is removed');
    assert.ok(/function paneTabDropPlacement[\s\S]*?dragMeasureStrip\(strip\)/.test(source), '#47: drop placement measures the strip via the per-drag cache');
    assert.ok(/function dragMeasureStrip\([\s\S]*?dragState\.item != null[\s\S]*?dragState\.tabRectCache/.test(source), '#47: the record-owned rect cache is only active during a live drag');
    assert.ok(source.includes('id="summary-${session}" class="summary-preview markdown-body"'), 'the YO!summary panel is a markdown-body container, not a raw <pre>');
    assert.ok(/transcript-head">\$\{esc\(t\('menu\.tmux\.aiTranscript'/.test(source), 'the YO!summary panel head names the session via the localized aiTranscript key');
    assert.ok(/function startSummaryStream[\s\S]*renderMarkdownPreviewInto\(node, raw\)/.test(source), 'the YO!summary stream renders accumulated text through the markdown pipeline');
    assert.ok(/function createTopbarSearch[\s\S]*openFileQuickOpen\(\)/.test(source), 'the topbar universal search opens the unified quick-open/command palette (no forked logic)');
    assert.ok(/function createTopbarCenterTools\(\)[\s\S]*createTopbarSearch\(\)/.test(source) && /renderSessionButtons[\s\S]*appendChild\(createTopbarCenterTools\(\)\)/.test(source), 'the topbar search is mounted in the shared menubar middle group');
    assert.ok(/refreshFileIndexStatus[\s\S]{0,400}\/api\/fs\/index-status\?root=/.test(source), '#30/#31: the client warms the backend index and tracks build status via /api/fs/index-status');
    assert.ok(source.includes("status === 'too_large' ? '!' : (status === 'error' ? '×' : (status === 'stale' ? t('finder.index.staleBadge') : t('finder.index.indexed')))"), 'the indexed badge distinguishes partial coverage, terminal index errors, and a snapshot nobody is updating');
    assert.equal(/function fileExplorerIndexBadgeText\(path\) \{[\s\S]*?fileExplorerTreeDateMode !== 'none'[\s\S]*?return ''/.test(source), false, '#31: Date/Ago rows retain the readable index status beside the date');
    assert.ok(/function fileExplorerIndexBadgeTitle\(path\)[\s\S]*?status === 'too_large'[\s\S]*?finder\.index\.partial/.test(source), 'the indexed badge title reports partial coverage');
    assert.ok(/function fileIndexStatusFromPayload\(payload\)[\s\S]*payload\.too_large === true[\s\S]*if \(payload\.ready === true \|\| state === 'ready'\) return 'ready'/.test(source), 'partial coverage wins over the generic ready state');
    assert.ok(/function showFileIndexPartialCoverageWarning[\s\S]*emitNotification\('indexCoverage'[\s\S]*finder\.index\.partial/.test(source), 'partial indexes emit a persistent user-facing warning');
    assert.ok(/payload\.role === 'search-index'[\s\S]*payload\.root[\s\S]*refreshFileIndexStatus\(payload\.root\)/.test(source), 'search-index build completion checks coverage even when Finder and Quick Open are closed');
    assert.ok(/function reconcileIndexedDirsFromSetting[\s\S]*options\.initial[\s\S]*for \(const root of desired\)[\s\S]*refreshFileIndexStatus\(root\)/.test(source), 'initial browser startup checks every configured index for partial coverage');
    assert.ok(/fileExplorerIndexStatus\.set\(normalized, 'building'\);\s*refreshFileIndexStatus\(normalized\)/.test(source), '#30: indexing a directory eagerly warms its backend index (no cold first-query live walk)');
    const loadAutoStatusesFn = source.slice(source.indexOf('function loadAutoStatuses'), source.indexOf('function renderAutoApproveStatusSurfaces'));
    const autoStatusRenderFn = source.slice(source.indexOf('function renderAutoApproveStatusSurfaces'), source.indexOf('function applyAutoApprovePayload'));
    assert.ok(loadAutoStatusesFn.includes('renderAutoApproveStatusSurfaces(result)') && autoStatusRenderFn.includes('updateDocumentTitle();') && autoStatusRenderFn.includes('renderAutoApproveButtons(changedSessions);') && source.includes('const result = {applied: true, sessionsChanged, previousActive, changedSessions,'), '#46: the auto-status poll preserves keyed changed-session scope through the shared renderer, which re-syncs the title and changed YO markers together so a done pane stops spinning on the same poll');
    assert.ok(/preferenceSettingItem\('file_explorer\.indexed_dirs', \{type: 'list'\}\)/.test(source), '#32: Preferences exposes indexed directories through the shared setting builder');
    assert.equal(/preferenceSettingItem\('file_explorer\.index_exclude_dir_names'/.test(source), false, 'Preferences does not expose a second directory-name exclusion control');
    assert.ok(/preferenceSettingItem\('file_explorer\.index_exclude_paths', \{type: 'list', wide: true, rows: 20, autosize: true\}\)/.test(source), 'Preferences exposes one autosizing Quick Open exclusions control');
    assert.ok(/function quickOpenExclusionSettingPatch\(entries\)[\s\S]*index_exclude_dir_names:[\s\S]*index_exclude_paths:/.test(source), 'the combined Quick Open control preserves the two compatible backend fields');
    assert.ok(/preferenceSettingItem\('file_explorer\.index_max_files', \{type: 'number'/.test(source), 'Preferences exposes the Quick Open file cap');
    assert.ok(/function reconcileIndexedDirsFromSetting[\s\S]*setFileExplorerDirectoryIndexed\(dir, true\)[\s\S]*setFileExplorerDirectoryIndexed\(dir, false\)/.test(source), '#32: editing the indexed-dirs setting adds/removes indexed dirs (bi-directional sync)');
    assert.ok(source.includes('/api/fs/unindex?root='), '#32: removing an indexed dir wires to the backend unindex');
    // C11: the indexed-dirs setting save MERGES a single add/remove into the shared list instead of
    // overwriting it with this page's set, so two browser origins don't clobber each other's indexed dirs.
    assert.ok(/persistIndexedDirsSetting\(indexed \? \{add: normalized\} : \{remove: normalized\}\)/.test(source), 'C11: indexed-dir save passes the single add/remove op (merge, not overwrite)');
    assert.ok(/function persistIndexedDirsSetting\(op = \{\}\)[\s\S]*?if \(op\.add\) set\.add\(op\.add\)[\s\S]*?if \(op\.remove\) set\.delete\(op\.remove\)/.test(source), 'C11: persistIndexedDirsSetting merges the op into the current shared setting');
    // C11 #3: the localStorage->setting migration is one-time (marker), so a stale per-origin cache can't
    // re-seed the durable shared setting after migration — the setting is the sole desired-root source.
    assert.ok(source.includes("storageSet(fileExplorerIndexedDirsMigratedKey, '1')"), 'C11 #3: indexed-dirs migration from localStorage is recorded as one-time');
    assert.ok(/if \(options\.initial && !migrated\)/.test(source), 'C11 #3: migration runs once, guarded by the marker');
    const focusPreferencesStart = source.indexOf('function focusPreferencesSearch(');
    const focusPreferencesEnd = source.indexOf('function preferencesScrollIsActive(', focusPreferencesStart);
    assert.ok(focusPreferencesStart > 0 && focusPreferencesEnd > focusPreferencesStart, 'could not locate focusPreferencesSearch body');
    assert.ok(source.slice(focusPreferencesStart, focusPreferencesEnd).includes("focusPanelSearchInput(panel, '[data-preferences-search]', {panelSelector: '.preferences-panel', ...options})"), 'Preferences delegates focus and rendered-panel fallback to the shared search-input helper');
    assert.equal(source.includes('function focusPreferencesSearchSoon('), false, 'Preferences no longer has delayed search auto-focus');
    assert.equal(source.includes('function focusFreshPreferencesSearchSoon('), false, 'Preferences no longer has fresh-pane search auto-focus');
    const focusedPanelStart = source.indexOf('function setFocusedPanelItem(');
    const focusedPanelEnd = source.indexOf('function clearPendingFileEditorFocusExcept(', focusedPanelStart);
    assert.ok(focusedPanelStart > 0 && focusedPanelEnd > focusedPanelStart, 'could not locate setFocusedPanelItem body');
    const focusedPanelBody = source.slice(focusedPanelStart, focusedPanelEnd);
    assert.equal(focusedPanelBody.includes('focusPreferencesSearch'), false, 'shared pane focus does not steal focus into Preferences search');
    assert.ok(focusedPanelBody.includes('updateFocusOnlyChrome()'), 'shared pane focus refreshes every pane focus ring through the shared focus-chrome parent');
    const panelShellStart = source.indexOf('function bindPanelShell(');
    const panelShellEnd = source.indexOf('function eventTargetIsTerminalFocusSurface(', panelShellStart);
    assert.ok(panelShellStart > 0 && panelShellEnd > panelShellStart, 'could not locate bindPanelShell body');
    const panelShellBody = source.slice(panelShellStart, panelShellEnd);
    assert.equal(panelShellBody.includes('focusPreferencesSearch'), false, 'panel pointer/focus events do not steal focus into Preferences search');
    assert.equal(source.includes('function preferenceFocusTargetIsInteractive'), false, 'the old Preferences search auto-focus target helper is removed');
    const resetAllStart = source.indexOf('function resetAllPreferences(');
    const resetAllEnd = source.indexOf('function createFileExplorerPanel(', resetAllStart);
    assert.ok(resetAllStart > 0 && resetAllEnd > resetAllStart, 'could not locate resetAllPreferences body');
    assert.equal(source.slice(resetAllStart, resetAllEnd).includes('focusSearch: true'), false, 'reset all is a settings interaction and does not re-arm fresh search focus');
    const refreshStart = source.indexOf('async function refreshOpenFilesIfChanged(');
    const refreshEnd = source.indexOf('function watchedFileExplorerDirectories(', refreshStart);
    assert.ok(refreshStart > 0 && refreshEnd > refreshStart, 'could not locate refreshOpenFilesIfChanged body');
    const refreshBody = source.slice(refreshStart, refreshEnd);
    assert.ok(refreshBody.includes('const fetched = await fetchFileEntryStatus(path, {fresh: requested && options.fresh === true});'), 'open-file refresh uses a structured file lookup');
    assert.ok(refreshBody.includes('refreshOpenFileFromFetchedStatus(path, state, fetched, relocationRevision, options)'), 'open-file polling routes structured status and its relocation fence through the shared refresh helper');
    const statusRefreshStart = source.indexOf('async function refreshOpenFileFromFetchedStatus(');
    const statusRefreshEnd = source.indexOf('async function refreshOpenFilesIfChanged(', statusRefreshStart);
    assert.ok(statusRefreshStart > 0 && statusRefreshEnd > statusRefreshStart, 'could not locate refreshOpenFileFromFetchedStatus body');
    const statusRefreshBody = source.slice(statusRefreshStart, statusRefreshEnd);
    assert.ok(statusRefreshBody.includes('if (fetched.missing)'), 'open-file refresh only marks missing after an explicit missing result');
    assert.ok(statusRefreshBody.includes('markOpenFileExternalError'), 'open-file refresh keeps network/list errors separate from deletion');
    assert.ok(statusRefreshBody.includes('openFileBackgroundReloadShouldDefer(path, state)'), 'background open-file refresh defers reload while the edited file has focus or was just saved');
    assert.ok(source.includes('function fileEditorPathHasFocus(path)') && source.includes('fileEditorPanelsForPath(path).some(panel => panel?.contains?.(active))'), 'background reload deferral detects focus inside any same-file editor panel');
    assert.ok(source.includes('function markOpenFileReloadDeferred(path, state, entry)') && source.includes('state.externalReloadDeferred'), 'deferred background reload marks external state instead of replacing the active document');
  });

  test('tab popovers close on panel focus transitions', () => {
    const api = loadYomux('', ['1']);
    const tab = new TestElement('tab');
    const popover = new TestElement('popover');
    tab.className = 'pane-tab popover-open';
    tab.classList.add('pane-tab', 'popover-open');
    tab.dataset.paneTab = '1';
    tab.dataset.popoverHoverState = 'closing';
    tab.querySelector = selector => selector.includes('session-popover') ? popover : null;
    assert.equal(api.paneTabShouldPreserve(tab), true);
    const detachedTab = new TestElement('detached-tab');
    const detachedPopover = new TestElement('detached-popover');
    detachedTab.classList.add('pane-tab', 'dockview-pane-tab', 'popover-open');
    detachedTab.dataset.paneTab = '1';
    detachedTab.dataset.popoverHoverState = 'open';
    detachedTab.__yomuxDetachedPopover = detachedPopover;
    detachedTab.querySelector = () => null;
    assert.equal(api.paneTabShouldPreserve(detachedTab), true, 'Dockview detached popovers keep their tab renderer from rebuilding');

    const fresh = new TestElement('fresh');
    fresh.className = 'pane-tab active';
    fresh.role = 'button';
    fresh.tabIndex = 0;
    fresh.draggable = true;
    fresh.dataset.paneTab = '1';
    fresh.getAttribute = name => name === 'aria-label' ? 'Session 1' : undefined;
    api.syncPreservedPaneTab(tab, fresh);
    assert.ok(tab.className.includes('popover-open'));
    assert.equal(tab.dataset.popoverHoverState, 'closing');
    assert.equal(tab.getAttribute('aria-label'), 'Session 1');
  });

  test('global activity counts aggregate agent state', () => {
    // GLOBAL activity status line: cross-session YOLO-screen working / attention / blocked / idle rollup.
    const api = loadYomux('', ['1', '2', '3', '4']);
    const css = fs.readFileSync('static/yomux.css', 'utf8');
    api.setAutoApproveStateForTest('1', {enabled: true, screen: {key: 'idle'}});
    api.setAutoApproveStateForTest('2', {enabled: true});
    const idleEnabledCounts = api.globalActivityCounts();
    assert.equal(idleEnabledCounts.running, 0, 'YOLO enabled but idle does not count as running');
    assert.equal(idleEnabledCounts.ask, 0, 'YOLO enabled but idle does not count as attention');
    assert.equal(idleEnabledCounts.blocked, 0, 'YOLO enabled but idle does not count as blocked');
    assert.equal(api.browserFaviconBadgeCount(idleEnabledCounts), 0, 'favicon badge is 0 when enabled sessions are idle');
    const idleHtml = api.globalActivityStatusLineHtml();
    assert.ok(/topbar-activity-working[\s\S]*topbar-activity-count-number">0<[\s\S]*status-indicator--working/.test(idleHtml), 'status line shows explicit zero working count with a green ball');
    assert.ok(/topbar-activity-ask[\s\S]*topbar-activity-count-number">0<[\s\S]*status-indicator--attention/.test(idleHtml), 'status line shows explicit zero attention count with a red ball');
    assert.ok(/topbar-activity-blocked[\s\S]*topbar-activity-count-number">0<[\s\S]*status-indicator--cooldown/.test(idleHtml), 'status line shows explicit zero blocked count with a yellow blocked ball');
    api.setAutoApproveStateForTest('1', {enabled: true, screen: {key: 'working'}});
    api.setAutoApproveStateForTest('2', {enabled: true, screen: {key: 'needs-input'}});
    api.setAutoApproveStateForTest('3', {enabled: true, screen: {key: 'blocked'}});
    api.setAutoApproveStateForTest('4', {enabled: true, screen: {key: 'idle'}});
    const counts = api.globalActivityCounts();
    assert.equal(counts.running, 1, 'one working session counts as running');
    assert.equal(counts.ask, 1, 'one needs-input session counts as attention');
    assert.equal(counts.blocked, 1, 'one blocked session counts as blocked');
    assert.equal(counts.attention, 2, 'attention is input-needed plus blocked');
    assert.equal(counts.idle, 1, 'the remaining session is idle');
    assert.equal(counts.total, 4, 'all tmux sessions are counted');
    assert.equal(api.browserFaviconBadgeCount(counts), 1, 'favicon badge counts actively running sessions only');
    assert.equal(api.browserFaviconBadgeCount({running: 0, attention: 1}), 0, 'favicon badge does not count attention-only sessions as active');
    assert.equal(api.browserFaviconBadgeCount({running: 0, attention: 0}), 0, 'favicon badge renders 0 when all sessions are idle');
    assert.equal(api.browserFaviconBadgeLabel(0), '0', 'favicon badge explicitly shows 0 when idle');
    assert.equal(api.browserFaviconBadgeLabel(107), '99+', 'favicon badge clamps large counts to a short label');
    const tabberCountsApi = loadYomux('', ['1', '2', '3', '4']);
    tabberCountsApi.setTranscriptSessionOrderForTest(['1', '2', '3', '4']);
    for (const [session, kind] of [['1', 'claude'], ['2', 'codex'], ['3', 'claude'], ['4', 'codex']]) {
      tabberCountsApi.setAutoApproveStateForTest(session, {enabled: true, screen: {key: 'idle'}});
      tabberCountsApi.setTranscriptInfoForTest(session, {
        panes: [{window: '0', window_index: 0, window_name: kind, active: true, window_active: true}],
        agents: [],
      });
    }
    tabberCountsApi.setTabberActivityForTest({
      activity: {},
      agents: [],
      agent_windows: {
        '1': [{kind: 'claude', state: 'working', window: '0', window_index: 0, window_label: '0:claude'}],
        '2': [{kind: 'codex', state: 'needs-input', window: '0', window_index: 0, window_label: '0:codex'}],
        '3': [{kind: 'claude', state: 'idle', window: '0', window_index: 0, window_label: '0:claude', working_stopped_ts: 100}],
        '4': [{kind: 'codex', state: 'idle', window: '0', window_index: 0, window_label: '0:codex'}],
      },
    });
    tabberCountsApi.setAutoApproveStateForTest('1', {enabled: true, screen: {key: 'idle'}, agent_windows: [{kind: 'claude', state: 'working', window: '0', window_index: 0, window_label: '0:claude'}]});
    tabberCountsApi.setAutoApproveStateForTest('2', {enabled: true, screen: {key: 'idle'}, agent_windows: [{kind: 'codex', state: 'needs-input', window: '0', window_index: 0, window_label: '0:codex'}]});
    tabberCountsApi.setAutoApproveStateForTest('3', {enabled: true, screen: {key: 'idle'}, agent_windows: [{kind: 'claude', state: 'idle', window: '0', window_index: 0, window_label: '0:claude', working_stopped_ts: 100}]});
    tabberCountsApi.setAutoApproveStateForTest('4', {enabled: true, screen: {key: 'idle'}, agent_windows: [{kind: 'codex', state: 'idle', window: '0', window_index: 0, window_label: '0:codex'}]});
    const tabberCounts = tabberCountsApi.globalActivityCounts();
    assert.deepStrictEqual(
      {running: tabberCounts.running, ask: tabberCounts.ask, blocked: tabberCounts.blocked, unavailable: tabberCounts.unavailable, idle: tabberCounts.idle, total: tabberCounts.total},
      {running: 1, ask: 1, blocked: 1, unavailable: 0, idle: 1, total: 4},
      'topbar counts reflect the same per-window states displayed by Tabber instead of stale session-level screen keys',
    );
    const signalApi = loadYomux('', ['1', '2']);
    signalApi.setDocumentTitleNowForTest(200000);
    signalApi.setTmuxSignalStateForTest({
      windows: [
        {session: 'background-agent', window_index: '0', activity_ts: 199, panes: [{session: 'background-agent', window_index: '0', current_command: 'codex', dead: false}]},
        {session: 'old-agent', window_index: '0', activity_ts: 10, panes: [{session: 'old-agent', window_index: '0', current_command: 'claude', dead: false}]},
        {session: 'old-output', window_index: '0', activity_ts: 10, panes: [{session: 'old-output', window_index: '0', current_command: 'bash', dead: false}]},
      ],
    });
    signalApi.setAutoApproveStateForTest('1', {enabled: true, screen: {key: 'working'}});
    signalApi.setAutoApproveStateForTest('2', {enabled: true, screen: {key: 'blocked'}});
    const signalCounts = signalApi.globalActivityCounts();
    assert.equal(signalCounts.running, 2, 'server-wide tmux signals count a recent active agent window outside the current tab plus YO-active sessions');
    assert.equal(signalCounts.blocked, 1, 'attention counts still come from YO screen state');
    assert.equal(signalCounts.total, 4, 'agent signal windows and configured YO sessions share one total without counting plain tmux windows');
    assert.equal(signalCounts.idle, 1, 'an old tmux sub-window outside the activity window remains idle');
    assert.equal(signalApi.browserFaviconBadgeCount(signalCounts), 2, 'favicon badge counts server-wide active windows');
    signalApi.setTmuxSignalStateForTest({
      windows: [
        {key: 'background-agent:0', session: 'background-agent', window_index: '0', activity_ts: 10, bell_flag: true, panes: [{session: 'background-agent', window_index: '0', current_command: 'claude', dead: false}]},
      ],
    });
    const bellCounts = signalApi.globalActivityCounts();
    assert.equal(bellCounts.ask, 1, 'tmux bell windows count as attention');
    assert.equal(bellCounts.attention, 2, 'tmux bell attention combines with YO blocked attention');
    signalApi.setTmuxSignalStateForTest({
      windows: [{
        key: 'codex-action:0',
        session: 'codex-action',
        window_index: '0',
        activity_ts: 10,
        bell_flag: false,
        panes: [{
          window_key: 'codex-action:0',
          session: 'codex-action',
          window_index: '0',
          current_command: 'node',
          title: '[ . ] Action Required | yolomux.dev8001',
          dead: false,
        }],
      }],
    });
    const actionRequiredCounts = signalApi.globalActivityCounts();
    assert.equal(actionRequiredCounts.ask, 1, 'Codex action-required pane titles count as attention');
    assert.equal(actionRequiredCounts.attention, 2, 'Codex action-required attention combines with YO blocked attention');
    const signalClearApi = loadYomux('', ['1']);
    signalClearApi.setAutoApproveStateForTest('1', {
      enabled: true,
      prompt: {visible: true, yes_selected: true, text: 'Would you like to run sleep 10?', signature: 'codex-sleep-10'},
      screen: {key: 'approval'},
    });
    signalClearApi.setTmuxSignalStateForTest({
      windows: [{
        key: '1:0',
        session: '1',
        window_index: '0',
        activity_ts: 10,
        bell_flag: false,
        panes: [{
          window_key: '1:0',
          session: '1',
          window_index: '0',
          current_command: 'node',
          title: '[ . ] Action Required | yolomux.dev8001',
          dead: false,
        }],
      }],
    });
    assert.equal(signalClearApi.globalActivityCounts().ask, 1, 'tmux title and prompt payload for the same session count once');
    assert.equal(signalClearApi.clearPromptAttentionForSessionForTest('1'), true, 'manual clear records the signal-backed prompt signature');
    assert.equal(signalClearApi.globalActivityCounts().ask, 0, 'manual clear suppresses signal-backed prompt attention');
    const approvalApi = loadYomux('', ['1', '2', '3']);
    approvalApi.setAutoApproveStateForTest('1', {
      enabled: true,
      prompt: {visible: true, yes_selected: true, text: 'Would you like to run sleep 10?', signature: 'codex-sleep-10'},
      screen: {key: 'idle'},
    });
    approvalApi.setAutoApproveStateForTest('2', {
      enabled: true,
      prompt: {visible: true, yes_selected: false, text: 'Which backend should I use?', signature: 'question-backend'},
      screen: {key: 'idle'},
    });
    approvalApi.setAutoApproveStateForTest('3', {
      enabled: true,
      screen: {key: 'approval', text: 'Do you want to proceed?', signature: 'screen-approval'},
    });
    const approvalCounts = approvalApi.globalActivityCounts();
    assert.equal(approvalCounts.ask, 3, 'visible approval prompts and questions all count as attention');
    approvalApi.setTmuxSignalStateForTest({
      windows: [{
        key: '1:0',
        session: '1',
        window_index: '0',
        activity_ts: 10,
        bell_flag: false,
        panes: [{
          window_key: '1:0',
          session: '1',
          window_index: '0',
          current_command: 'node',
          title: '[ . ] Action Required | yolomux.dev8001',
          dead: false,
        }],
      }],
    });
    const dedupedApprovalCounts = approvalApi.globalActivityCounts();
    assert.equal(dedupedApprovalCounts.ask, 3, 'tmux action-required title and prompt payload for the same session count once');
    approvalApi.setTmuxSignalStateForTest({windows: []});
    const approvalState = approvalApi.sessionState('1', {agents: [{kind: 'codex'}], panes: []});
    assert.equal(approvalState.key, 'needs-approval', 'auto-enabled visible approval still surfaces attention until it is handled');
    assert.equal(approvalState.short, '');
    const approvalBadge = approvalApi.sessionStateHtml(approvalState);
    assert.equal(approvalBadge, '', 'approval prompt attention does not render a redundant text badge');
    const attentionSource = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(/STATE_CLASS\.needsInputPane, state\.key === STATE_KEY\.needsInput && state\.attention === true/.test(attentionSource), 'pane input ring only appears for uncleared attention');
    assert.ok(/STATE_CLASS\.needsExecPane, state\.key === STATE_KEY\.needsApproval && state\.attention === true/.test(attentionSource), 'pane approval ring only appears for uncleared attention');
    assert.equal(approvalApi.clearPromptAttentionForSessionForTest('1'), true, 'manual clear records the current prompt signature');
    assert.equal(approvalApi.globalActivityCounts().ask, 2, 'manual clear removes only the acknowledged prompt from attention count');
    const clearedState = approvalApi.sessionState('1', {agents: [{kind: 'codex'}], panes: []});
    assert.equal(clearedState.attention, false, 'manual clear suppresses the current attention signal');
    assert.equal(approvalApi.sessionStateHtml(clearedState), '', 'manual clear keeps the current attention badge hidden');
    approvalApi.setAutoApproveStateForTest('1', {
      enabled: true,
      prompt: {visible: true, yes_selected: true, text: 'Would you like to run pwd?', signature: 'codex-pwd'},
      screen: {key: 'idle'},
    });
    assert.equal(approvalApi.globalActivityCounts().ask, 3, 'changed prompt signature re-arms attention');
    assert.equal(approvalApi.sessionStateHtml(approvalApi.sessionState('1', {agents: [{kind: 'codex'}], panes: []})), '', 'changed prompt still omits the redundant text badge');
    assert.equal(approvalApi.clearPromptAttentionForSessionForTest('1'), true, 'manual clear handles the re-armed prompt');
    assert.equal(approvalApi.globalActivityCounts().ask, 2, 'manual clear removes the re-armed prompt attention');
    const promptClearHandlerStart = attentionSource.indexOf('function handlePromptAttentionClearEvent(event)');
    const promptClearHandlerEnd = attentionSource.indexOf("document.addEventListener('click', handlePromptAttentionClearEvent)", promptClearHandlerStart);
    assert.ok(promptClearHandlerStart > 0 && promptClearHandlerEnd > promptClearHandlerStart, 'manual attention clear handler is present in the boot bundle');
    const promptClearHandlerBody = attentionSource.slice(promptClearHandlerStart, promptClearHandlerEnd);
    assert.ok(promptClearHandlerBody.includes('clearPromptAttentionForSession'), 'manual attention clear uses the prompt-attention clear path');
    assert.equal(/socket\.send|handleTerminalData|insertIntoTerminal|paste/.test(promptClearHandlerBody), false, 'manual attention clear handler does not send keystrokes or paste frames to tmux');
    const falsePositiveApi = loadYomux('', ['1', '2', '3', '4', '8001', '8002', '8003', '9']);
    for (const session of ['1', '2', '3', '4', '8001', '8002', '8003', '9']) {
      falsePositiveApi.setAutoApproveStateForTest(session, {screen: {key: 'idle'}});
      falsePositiveApi.setTranscriptInfoForTest(session, {agents: [], panes: [{active: true, window_active: true}]});
    }
    const idlePaneCounts = falsePositiveApi.globalActivityCounts();
    assert.equal(idlePaneCounts.running, 0, 'tmux selected panes are not active work');
    assert.equal(idlePaneCounts.idle, 0, 'idle selected panes without detected agents are not counted as AI idle work');
    assert.equal(falsePositiveApi.browserFaviconBadgeCount(idlePaneCounts), 0, 'favicon does not show 8 for idle tmux sessions');
    const plainSignalApi = loadYomux('', ['1']);
    plainSignalApi.setDocumentTitleNowForTest(200000);
    plainSignalApi.setTmuxSignalStateForTest({windows: Array.from({length: 20}, (_unused, index) => ({
      session: `plain-${index}`,
      window_index: '0',
      activity_ts: 10,
      panes: [{session: `plain-${index}`, window_index: '0', current_command: 'bash', dead: false}],
    }))});
    const plainSignalCounts = plainSignalApi.globalActivityCounts();
    assert.equal(plainSignalCounts.total, 0, 'plain tmux signal windows do not inflate the AI activity total');
    assert.equal(plainSignalCounts.idle, 0, 'plain tmux signal windows do not show as idle AI agents');
    const openCodeSignalApi = loadYomux('', ['open']);
    openCodeSignalApi.setDocumentTitleNowForTest(200000);
    openCodeSignalApi.setTmuxSignalStateForTest({windows: [{
      session: 'open', window_index: '0', activity_ts: 199,
      panes: [{session: 'open', window_index: '0', current_command: 'opencode', dead: false}],
    }]});
    const unrosteredOpenCodeCounts = openCodeSignalApi.globalActivityCounts();
    assert.equal(unrosteredOpenCodeCounts.total, 0, 'OpenCode command text alone is not an agent signal');
    openCodeSignalApi.setAutoApproveStateForTest('open', {enabled: true, screen: {key: 'idle'}, agent_windows: [
      {kind: 'opencode', pane_target: '%open', window_index: 0, state: 'working'},
    ]});
    openCodeSignalApi.setTmuxSignalStateForTest({windows: [{
      session: 'open', window_index: '0', activity_ts: 199,
      panes: [{session: 'open', window_index: '0', target: '%open', current_command: 'opencode', dead: false}],
    }]});
    const rosteredOpenCodeCounts = openCodeSignalApi.globalActivityCounts();
    assert.equal(rosteredOpenCodeCounts.total, 1, 'authoritative OpenCode roster admits the signal pane as one agent');
    assert.equal(rosteredOpenCodeCounts.running, 1, 'an authoritative OpenCode roster may admit matching signal activity');
    const threeToneApi = loadYomux('', ['working', 'attention', 'blocked', 'unavailable']);
    for (const [session, state] of [['working', 'working'], ['attention', 'needs-input'], ['blocked', 'blocked']]) {
      threeToneApi.setTranscriptInfoForTest(session, {
        panes: [{window: '0', window_index: 0, target: `%${session}`, process_label: 'opencode'}],
        agents: [{kind: 'opencode', pane_target: `%${session}`, window_index: 0}],
      });
      threeToneApi.setAutoApproveStateForTest(session, {
        enabled: true,
        agent_windows: [{kind: 'opencode', pane_target: `%${session}`, window_index: 0, state}],
      });
    }
    threeToneApi.setTranscriptInfoForTest('unavailable', {
      panes: [{window: '0', window_index: 0, target: '%unavailable', process_label: 'opencode'}],
      agents: [{kind: 'opencode', pane_target: '%unavailable', window_index: 0}],
    });
    threeToneApi.setAutoApproveStateForTest('unavailable', {enabled: true, agent_windows: []});
    const threeToneCounts = threeToneApi.globalActivityCounts();
    assert.deepStrictEqual(
      {running: threeToneCounts.running, ask: threeToneCounts.ask, blocked: threeToneCounts.blocked, unavailable: threeToneCounts.unavailable, idle: threeToneCounts.idle, total: threeToneCounts.total},
      {running: 1, ask: 1, blocked: 1, unavailable: 1, idle: 0, total: 4},
      'unavailable status remains separately counted without changing the three visible activity categories',
    );
    const threeToneHtml = threeToneApi.globalActivityStatusLineHtml();
    assert.equal((threeToneHtml.match(/topbar-activity-count[^\"]* active/g) || []).length, 3, 'topbar renders one ball per established status tone');
    assert.match(threeToneHtml, /topbar-activity-ask active[\s\S]*topbar-activity-count-number">1</, 'unavailable rows do not join the red attention count');
    assert.equal(threeToneHtml.includes('topbar-activity-unavailable'), false, 'topbar does not render an unavailable ball');
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    const layoutStateSource = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    assert.match(layoutStateSource, /data-yomux-favicon/);
    assert.match(layoutStateSource, /dataset\.yomuxFavicon/);
    assert.doesNotMatch(layoutStateSource, /data-yolomux-favicon|dataset\.yolomuxFavicon/);
    assert.ok(source.includes('browserFaviconRoundedRect(ctx, 2, 2, 60, 60, 10)') && source.includes('ctx.fillStyle = faviconAccent.bg') && source.includes("getPropertyValue('--active-accent')") && source.includes("'#99d441'"), 'favicon fills the icon with the active-accent tile (theme/active-color driven, legacy lime as fallback) instead of a dark border');
    assert.ok(source.includes('ctx.fillStyle = faviconAccent.text') && source.includes("getPropertyValue('--active-accent-text')"), 'favicon Y uses the theme-aware contrast color (dark on light accents, light on dark accents like blue)');
    assert.ok(source.includes("ctx.font = '900 86px Arial, sans-serif'") && source.includes('ctx.scale(1.22, 1)') && source.includes("ctx.fillText('Y', 0, 0)"), 'favicon fills the tile with a large Y');
    assert.ok(source.includes("ctx.font = label.length > 2 ? '900 24px Arial, sans-serif' : label.length > 1 ? '900 32px Arial, sans-serif' : '900 42px Arial, sans-serif'") && source.includes("ctx.strokeText(label, 62, 50)") && source.includes("ctx.fillText(label, 62, 50)"), 'favicon overlays a prominent active count at the bottom-right');
    const html = api.globalActivityStatusLineHtml();
    assert.ok(/topbar-activity-working active[\s\S]*topbar-activity-count-number">1<[\s\S]*status-indicator--working/.test(html), 'status line shows running count with the shared green ball');
    assert.ok(/topbar-activity-ask active[\s\S]*topbar-activity-count-number">1<[\s\S]*status-indicator--attention/.test(html), 'status line shows attention count with the shared red ball');
     assert.ok(/topbar-activity-blocked active[\s\S]*topbar-activity-count-number">1<[\s\S]*status-indicator--cooldown/.test(html), 'status line shows blocked count with the shared yellow ball');
    assert.equal(/status-indicator[^"]*topbar-activity-ask[^"]*attention-pulse/.test(html), false, 'topbar attention count stays static when continuous status pulsing is disabled');
    assert.equal(/status-indicator[^"]*topbar-activity-blocked[^"]*attention-pulse/.test(html), false, 'topbar blocked count stays static when continuous status pulsing is disabled');
    assert.ok(/1 idle/.test(html), 'status line shows the idle count');
    assert.ok(/\.topbar-activity\s*\{/.test(css), 'the top-bar activity line is styled');
	    assert.ok(/\.topbar-activity\s*\{[\s\S]*gap:\s*var\(--space-4\)[\s\S]*padding:\s*0 var\(--space-6\)/.test(css), 'topbar activity pill uses the narrower shared spacing contract');
	    assert.ok(/\.topbar-activity-count\s*\{[\s\S]*display:\s*inline-flex/.test(css), 'activity counts align their number and shared status ball');
	    assert.ok(/\.topbar-activity-count\s*\{[\s\S]*gap:\s*var\(--space-2\)/.test(css), 'topbar activity count keeps number-to-dot spacing compact');
	    assert.ok(/\.topbar-activity-sep\s*\{[\s\S]*margin-inline:\s*calc\(-1 \* var\(--space-1\)\)/.test(css), 'topbar activity separator adds no extra horizontal padding');
	    assert.ok(/\.topbar-activity-ball\.agent-window-activity\s*\{[\s\S]*--agent-status-ball-size:\s*var\(--agent-status-ball-size-base\)[\s\S]*width:\s*var\(--agent-status-ball-size\)/.test(css), 'topbar activity balls reuse the shared status-ball size parent');
	    assert.ok(/\.topbar-activity--mobile-count-balls \.topbar-activity-count:not\(\.active\),[\s\S]*?\.topbar-activity-idle,[\s\S]*?\.topbar-activity-sep\s*\{[\s\S]*display:\s*none/.test(css), 'compact activity hides zero tones and the idle label through the measured packing state');
	    assert.equal(/\.topbar-activity\.has-attention\s*\{/.test(css), false, 'the informational activity summary stays neutral while its state dots retain their colors');
  });

  test('session teardown distinguishes confirmed removals', () => {
    // Event-driven session-kill: a terminal WS close checks tmux existence once vs transient disconnect.
    const api = loadYomux('', ['1', '2', '3']);
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    assert.equal(api.sessionConfirmedGone('2', ['1', '3']), true, 'a tmux session absent from the roster is confirmed gone');
    assert.equal(api.sessionConfirmedGone('2', ['1', '2', '3']), false, 'a session still in the roster is a transient disconnect, not gone');
    assert.equal(api.sessionConfirmedGone('2', null), false, 'a failed/empty roster fetch never declares a session gone (reconnect instead)');
    assert.equal(api.sessionConfirmedGone(api.fileEditorItemFor('/x/y.txt'), []), false, 'non-tmux items are never roster-pruned');
    api.markPendingTmuxSessionForTest('4');
    assert.equal(api.sessionConfirmedGone('4', ['1', '2', '3']), false, 'a stale roster cannot prune a pending new or renamed tmux session');
    assert.ok(source.includes('confirmSessionGoneOrReconnect(session, item, event, lifecycleToken);'), 'terminal WS close passes the close event and generation token into the exit lifecycle decision');
    assert.ok(/function tmuxSessionExistsForReconnect\(session\)[\s\S]*\/api\/tmux-session-exists\?session=/.test(source), 'terminal close uses the read-only tmux existence endpoint');
    assert.equal(/function tmuxSessionExistsForReconnect\(session\)[\s\S]*\/api\/ensure-session\?session=/.test(source), false, 'terminal close no longer routes through the mutating ensure-session endpoint');
    assert.equal(source.includes('terminalSocketCloseLooksFinal'), false, 'terminal close codes do not decide tmux-session lifetime');
    assert.ok(/const exists = await tmuxSessionExistsForReconnect\(session\)[\s\S]*if \(exists === false\)[\s\S]*pruneDeadSession\(session\);/.test(source), 'only a negative live tmux existence result prunes a session');
    assert.ok(source.includes('scheduleTerminalReconnect(session, item, lifecycleToken);'), 'a transient disconnect reconnects only through the current generation token');
  });

  test('terminal teardown cannot leave a disposed xterm live in the session map', () => {
    const api = loadYomux('', ['1']);
    const socket = {readyState: WebSocket.OPEN, closeCount: 0, close() { this.closeCount += 1; }};
    const term = {disposeCount: 0, dispose() { this.disposeCount += 1; }};
    const item = api.registerTerminalForTest('1', term, socket);

    api.closeTerminalItemForTest('1', item);

    assert.equal(api.terminalItemForTest('1'), null, 'teardown removes the item before xterm is disposed');
    assert.equal(socket.closeCount, 1);
    assert.equal(term.disposeCount, 1);
  });

  test('terminal sizing falls back safely after xterm has disposed its renderer', () => {
    const api = loadYomux('', ['1']);
    const renderService = {_renderer: undefined};
    Object.defineProperty(renderService, 'dimensions', {
      get() { throw new TypeError('disposed renderer dimensions getter'); },
    });
    const container = api.testElementForId('terminal-pane-1');
    container.clientWidth = 800;
    container.clientHeight = 400;

    const size = api.estimateTerminalSizeForTest(container, {_core: {_renderService: renderService}});

    assert.ok(size.cols >= 40);
    assert.ok(size.rows >= 10);
    assert.equal(size.measuredCell, 'probe');
  });

  await testAsync('exited Xterm tab prunes through read-only tmux existence without stale roster fallback', async () => {
    const api = loadYomuxWithFileExplorerClosed('?sessions=1,2&layout=left&tabs=left:1,2*', ['1', '2']);
    const fetches = [];
    api.setFetchForTest(url => {
      const parsed = new URL(String(url), 'http://localhost');
      fetches.push(parsed.pathname + parsed.search);
      if (parsed.pathname === '/api/tmux-session-exists') {
        return Promise.resolve(jsonResponse({session: parsed.searchParams.get('session'), exists: false, ok: true}));
      }
      if (parsed.pathname === '/api/auto-approve') {
        return Promise.resolve(jsonResponse({
          session_order: ['1', '2'],
          sessions: {
            '1': {target: '1', enabled: false, last_action: 'off'},
            '2': {target: '2', enabled: false, last_action: 'off'},
          },
          rules: {path: '/tmp/yolo-rules.yaml', source: 'default', rules: [], errors: []},
        }));
      }
      return Promise.resolve(jsonResponse({ok: true}));
    });
    const socket = {readyState: WebSocket.CLOSED, closeCount: 0, close() { this.closeCount += 1; }};
    const term = {disposeCount: 0, dispose() { this.disposeCount += 1; }};
    const item = api.registerTerminalForTest('2', term, socket);

    await api.confirmSessionGoneOrReconnectForTest('2', item);
    await flushAsyncWork();

    assert.ok(fetches.includes('/api/tmux-session-exists?session=2'), 'websocket close checks exact tmux existence without creating or reviving a session');
    assert.equal(fetches.some(path => path.startsWith('/api/ensure-session')), false, 'websocket close never calls ensure-session');
    assert.equal(fetches.includes('/api/auto-approve'), false, 'stale auto-approve roster is not consulted once tmux says the session is gone');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {
      left: {tabs: ['1'], active: '1'},
    }, 'dead Xterm tab is removed instead of staying on the last [exited] terminal frame');
    assert.equal(socket.closeCount, 1, 'dead terminal socket is closed during prune');
    assert.equal(term.disposeCount, 1, 'dead terminal xterm instance is disposed during prune');
  });

  await testAsync('clean terminal close checks tmux before deciding whether to prune', async () => {
    const api = loadYomuxWithFileExplorerClosed('?sessions=1,2&layout=left&tabs=left:1,2*', ['1', '2']);
    const fetches = [];
    api.setFetchForTest(url => {
      fetches.push(String(url));
      if (String(url).includes('/api/tmux-session-exists')) {
        return Promise.resolve(jsonResponse({session: '2', exists: true, ok: true}));
      }
      return Promise.resolve(jsonResponse({ok: true}));
    });
    const socket = {readyState: WebSocket.CLOSED, closeCount: 0, close() { this.closeCount += 1; }};
    const term = {disposeCount: 0, dispose() { this.disposeCount += 1; }};
    const item = api.registerTerminalForTest('2', term, socket);
    api.setShowToastForTest(() => {});

    await api.confirmSessionGoneOrReconnectForTest('2', item, {wasClean: true, code: 1000});
    await flushAsyncWork();

    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {
      left: {tabs: ['1', '2'], active: '2'},
    }, 'a live tmux session survives a clean terminal transport close');
    assert.ok(fetches.some(path => path.includes('/api/tmux-session-exists?session=2')), 'clean close checks live tmux existence');
    assert.equal(socket.closeCount, 0, 'a live-session disconnect does not tear down the replacement path');
    assert.equal(term.disposeCount, 0, 'a live-session disconnect preserves the terminal instance for reconnect');
    const removals = api.jsDebugEventsForTest().filter(event => event.type === 'terminal_removal');
    assert.equal(removals.length, 0, 'a live-session disconnect records no terminal removal');
    const summary = api.terminalRemovalLatencySummaryForTest();
    assert.equal(summary.count, 0, 'live-session disconnects do not add removal-latency samples');

    await api.confirmSessionGoneOrReconnectForTest('2', item, {wasClean: true, code: 1000});
    await flushAsyncWork();
    assert.equal(fetches.filter(path => path.includes('/api/tmux-session-exists?session=2')).length, 1, 'duplicate close delivery does not issue a second existence check');
  });

  test('tmux signal removed window records pane-death removal latency', () => {
    const api = loadYomux('', ['1']);
    const eventAt = Date.now() / 1000 - 0.25;
    api.setTmuxSignalStateForTest({
      ok: true,
      windows: [
        {session: '1', window_index: 0, key: '1:0'},
        {session: '1', window_index: 1, key: '1:1'},
      ],
    });

    const data = api.applyTmuxSignalsPayloadForTest({
      patch: true,
      collection: 'windows',
      changes: {},
      removed_keys: ['1:1'],
      fields: {
        removed_window_keys: ['1:1'],
        removed_window_event_at: eventAt,
        removed_window_event_type: 'pane-exited',
        ok: true,
        window_count: 1,
      },
      removed_fields: [],
    });

    assert.deepStrictEqual([...data.windows.map(windowRecord => windowRecord.key)], ['1:0'], 'tmux signal patch removes the dead window');
    const summary = api.terminalRemovalLatencySummaryForTest();
    assert.equal(summary.count, 1, 'tmux signal window removal records one latency sample');
    assert.equal(summary.last.targetKind, 'window', 'tmux signal latency is recorded as a window removal');
    assert.equal(summary.last.target, '1:1', 'tmux signal latency names the removed window key');
    assert.equal(summary.last.origin, 'pane-exited', 'tmux signal latency starts at the pane-exit event');
    assert.ok(summary.last.durationMs >= 0, 'tmux signal latency records elapsed time to client removal');
    const removalEvents = api.jsDebugEventsForTest().filter(event => event.type === 'terminal_removal');
    assert.equal(removalEvents.length, 1, 'the current browser-observation source retains one removal event for private upload');
    assert.equal(removalEvents[0].target, '1:1', 'the private removal observation names the removed window key');

    api.clearJsDebugEventsForTest();
    api.setTmuxSignalStateForTest({
      ok: true,
      windows: [
        {session: '1', window_index: 0, key: '1:0'},
        {session: '1', window_index: 2, key: '1:2'},
      ],
    });
    api.applyTmuxSignalsPayloadForTest({
      ok: true,
      windows: [{session: '1', window_index: 0, key: '1:0'}],
      removed_window_keys: ['1:2'],
      removed_window_event_at: Date.now() / 1000 - 0.1,
      removed_window_event_type: 'pane-died',
    });
    const fullSummary = api.terminalRemovalLatencySummaryForTest();
    assert.equal(fullSummary.count, 1, 'full tmux signal snapshots also record removed-window latency');
    assert.equal(fullSummary.last.target, '1:2', 'full snapshot latency names the removed window key');
    assert.equal(fullSummary.last.origin, 'pane-died', 'full snapshot latency keeps the pane-death origin');
  });

  test('session teardown clears runtime records and toasts', () => {
    // T5: stopping a session clears every session-keyed UI map and closes live streams.
    const cleared = [];
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {clearTimeout(id) { cleared.push(id); }});
    api.registerTerminalForTest('1', {dispose() {}}, {readyState: 1, close() {}});
    const closed = api.seedSessionTeardownStateForTest('1');
    const alertId = api.seedSessionToastForTest('1', 'attention', 71);
    const connectionId = api.seedSessionToastForTest('1', 'terminal-connection', 72);
    api.stopSessionUiForTest('1');
    assert.deepEqual(api.sessionTeardownStateForTest('1'), {
      terminal: false,
      transcript: false,
      summary: false,
      uploads: false,
      uploadTimer: false,
      statusRecord: false,
      trackedState: '',
      notificationCount: 0,
      toneCount: 0,
      pendingTransitionCount: 0,
      pendingTransitionSessions: '',
      pulseCount: 0,
      autoApprove: false,
      paneScrollTop: null,
      pasteCount: null,
      repoDisplayRoot: '',
      lastActivatedAt: null,
      tmuxStatusMode: '',
      clipboardText: '',
      navigation: false,
      terminalInput: false,
      wheelRemainder: false,
      agentActivityCount: 0,
      acknowledgementCount: 0,
    }, 'stopSessionUi clears all session-keyed UI state');
    assert.equal(api.toastStateForTest(alertId), null, 'stopSessionUi removes the session attention toast and its numeric-ID timer');
    assert.equal(api.toastStateForTest(connectionId), null, 'stopSessionUi removes the session connection toast through the same record owner');
    for (const timer of [71, 72, 81, 82, 83, 84, 123]) assert.equal(cleared.includes(timer), true, `stopSessionUi clears timer ${timer}`);
    assert.deepEqual(closed, {transcript: 1, summary: 1}, 'stopSessionUi closes both EventSource streams');
  });

  test('attention acknowledgement records own timer replacement, session cleanup, and their bound', () => {
    const timers = new Map();
    const cleared = [];
    let nextTimer = 1;
    const api = loadYomux('', ['1', '2'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, milliseconds) {
        const id = nextTimer++;
        timers.set(id, {callback, milliseconds});
        return id;
      },
      clearTimeout(id) {
        cleared.push(id);
        timers.delete(id);
      },
    });
    const firstKey = '["prompt","1","first"]';
    const secondKey = '["prompt","2","second"]';
    const timerCountBefore = timers.size;
    assert.equal(api.acknowledgeAttentionKeysForTest([firstKey], {delayMs: 25, localOnly: true}), true);
    const firstTimer = api.attentionAcknowledgementRecordForTest(firstKey).timer;
    assert.equal(api.acknowledgeAttentionKeysForTest([firstKey], {delayMs: 25, localOnly: true}), true);
    assert.equal(timers.size, timerCountBefore + 1, 'repeated delayed acknowledgement reuses its record timer');
    assert.deepEqual(api.attentionAcknowledgementRecordForTest(firstKey), {recordedAt: null, timer: firstTimer, pending: false, rejected: false});
    const staleTimer = timers.get(firstTimer).callback;

    api.acknowledgeAttentionKeysForTest([secondKey], {delayMs: 25, localOnly: true});
    const secondTimer = api.attentionAcknowledgementRecordForTest(secondKey).timer;
    api.clearSessionAttentionAcknowledgementRecordsForTest('1');
    assert.deepEqual(cleared, [firstTimer], 'session cleanup cancels only its delayed acknowledgement');
    assert.equal(api.attentionAcknowledgementRecordForTest(firstKey), null);
    assert.deepEqual(api.attentionAcknowledgementRecordForTest(secondKey), {recordedAt: null, timer: secondTimer, pending: false, rejected: false});
    staleTimer();
    assert.equal(api.attentionAcknowledgementRecordForTest(firstKey), null, 'a stale cleared timer cannot recreate its session record');

    timers.get(secondTimer).callback();
    const completed = api.attentionAcknowledgementRecordForTest(secondKey);
    assert.equal(completed.timer, null);
    assert.equal(completed.pending, false);
    assert.ok(Number.isFinite(completed.recordedAt), 'the surviving timer records the acknowledgement on completion');
    for (let index = 0; index < 1025; index += 1) {
      api.applyAttentionAcknowledgementResponseForTest({acknowledged: [`["prompt","bound","${index}"]`]});
    }
    assert.equal(api.attentionAcknowledgementRecordCountForTest(), 1024, 'completed acknowledgement facts retain only the newest 1,024 keys');
  });

  await testAsync('late acknowledgement response cannot recreate a detached session record', async () => {
    const api = loadYomux('', ['1']);
    const key = '["agent-window","1","0","%1","codex","needs-input","late"]';
    let resolveFetch;
    api.setFetchForTest(() => new Promise(resolve => { resolveFetch = resolve; }));
    assert.equal(api.postAttentionAcknowledgementKeysForTest([key], {localOnly: false}), true);
    assert.deepEqual(api.attentionAcknowledgementRecordForTest(key), {recordedAt: null, timer: null, pending: true, rejected: false});
    api.stopSessionUiForTest('1');
    assert.equal(api.attentionAcknowledgementRecordForTest(key), null);
    resolveFetch(jsonResponse({acknowledged: [key]}));
    await flushAsyncWork();
    await flushAsyncWork();
    assert.equal(api.attentionAcknowledgementRecordForTest(key), null, 'the resolved request filters keys whose session detached while it was in flight');
  });

  await testAsync('a permanent 400 suppresses repeat POSTs of the same key while a transient failure still retries', async () => {
    // Forces the retry-loop bug red before the fix: a permanently-invalid key (the server will
    // never accept it) must not be resubmitted on every later acknowledgement attempt, while an
    // ordinary transient failure (network blip, 5xx) must still be retried -- this is a backstop
    // against a still-malformed key, not a general "stop retrying acknowledgements" switch.
    const api = loadYomux('', ['1']);
    const rejectedKey = '["prompt","1","permanently-rejected"]';
    const transientKey = '["prompt","1","transient-failure"]';
    let rejectedCalls = 0;
    let transientCalls = 0;
    api.setFetchForTest((url, options) => {
      if (!String(url).includes('/api/attention-ack')) return Promise.resolve(jsonResponse({}));
      const body = JSON.parse(options?.body || '{}');
      if (Array.isArray(body.keys) && body.keys.includes(rejectedKey)) {
        rejectedCalls += 1;
        return Promise.resolve(jsonResponse({error: 'attention acknowledgement keys required'}, 400));
      }
      transientCalls += 1;
      return Promise.reject(new Error('network blip'));
    });

    assert.equal(api.postAttentionAcknowledgementKeysForTest([rejectedKey], {localOnly: false}), true);
    await flushAsyncWork();
    await flushAsyncWork();
    assert.equal(rejectedCalls, 1);
    assert.equal(api.attentionAcknowledgementRecordForTest(rejectedKey)?.rejected, true, 'a 400 marks the key rejected on its one shared record');

    // A second acknowledgement attempt for the SAME rejected key must not POST again.
    assert.equal(api.postAttentionAcknowledgementKeysForTest([rejectedKey], {localOnly: false}), true);
    await flushAsyncWork();
    assert.equal(rejectedCalls, 1, 'a permanently-rejected key is not resubmitted');

    // A transient failure (not a 400) must NOT be marked rejected, and must retry on the next attempt.
    assert.equal(api.postAttentionAcknowledgementKeysForTest([transientKey], {localOnly: false}), true);
    await flushAsyncWork();
    await flushAsyncWork();
    assert.equal(transientCalls, 1);
    assert.notEqual(api.attentionAcknowledgementRecordForTest(transientKey)?.rejected, true, 'a transient failure does not mark the key rejected');
    assert.equal(api.postAttentionAcknowledgementKeysForTest([transientKey], {localOnly: false}), true);
    await flushAsyncWork();
    await flushAsyncWork();
    assert.equal(transientCalls, 2, 'a transient failure is retried on the next acknowledgement attempt');
  });

  test('upload result entries and cleanup timer share one session record', () => {
    const timers = new Map();
    const cleared = [];
    let nextTimer = 1;
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, milliseconds) {
        const id = nextTimer++;
        timers.set(id, {callback, milliseconds});
        return id;
      },
      clearTimeout(id) {
        cleared.push(id);
        timers.delete(id);
      },
    });
    const uploadNode = api.testElementForId('upload-1');
    const uploadBody = new TestElement('upload-body');
    uploadBody.className = 'toast-body';
    uploadNode.appendChild(uploadBody);
    const files = Array.from({length: 10}, (_value, index) => ({
      name: `file-${index + 1}.txt`,
      path: `/tmp/file-${index + 1}.txt`,
    }));

    api.showUploadResultForTest('1', {files, target_dir: '/tmp'}, true);
    let record = api.uploadResultRecordForTest('1');
    assert.equal(record.entries.length, 8, 'one upload record bounds accumulated lines to the newest eight');
    assert.deepEqual(record.entries.map(entry => entry.path), files.slice(-8).map(file => file.path), 'the bounded record retains the newest upload paths');
    assert.equal(timers.has(record.cleanupTimer), true, 'render schedules cleanup on the same upload record');
    assert.equal(uploadNode.hidden, false, 'a non-empty upload record shows its toast');

    const scheduledTimer = record.cleanupTimer;
    api.keepUploadResultForTest('1');
    record = api.uploadResultRecordForTest('1');
    assert.equal(record.cleanupTimer, null, 'Keep clears the record-owned cleanup timer');
    assert.equal(record.entries.every(entry => entry.expiresAt === Number.POSITIVE_INFINITY), true, 'Keep makes every retained upload line persistent');
    assert.equal(cleared.includes(scheduledTimer), true, 'Keep clears the active platform timer');
    api.renderUploadResultForTest('1');
    assert.equal(api.uploadResultRecordForTest('1').cleanupTimer, null, 'persistent upload lines do not schedule an infinite-delay cleanup loop');

    api.hideUploadResultForTest('1');
    assert.equal(api.uploadResultRecordForTest('1'), null, 'Hide deletes the whole upload record');
    assert.equal(uploadNode.hidden, true, 'Hide also clears the visible toast');

    api.showUploadResultForTest('1', {files: [files[0]], target_dir: '/tmp'}, false);
    record = api.uploadResultRecordForTest('1');
    const expiryTimer = record.cleanupTimer;
    record.entries[0].expiresAt = 0;
    timers.get(expiryTimer).callback();
    assert.equal(api.uploadResultRecordForTest('1'), null, 'expiry rendering deletes an empty upload record');
    assert.equal(uploadNode.hidden, true, 'expiry rendering hides the empty toast');

    const source = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(/const uploadResultRecords = new Map\(\)/.test(source), 'upload entries and cleanup timer have one session-keyed map owner');
    assert.equal(/uploadResultsBySession|uploadCleanupTimers/.test(source), false, 'parallel upload entry and timer maps are removed');
    const uploadFlow = source.match(/async function uploadFiles\(session, fileList, options = \{\}\) \{([\s\S]*?)\n\}\n\nasync function uploadEditorFiles/);
    assert.ok(uploadFlow, 'terminal upload flow remains a single source owner');
    assert.doesNotMatch(uploadFlow[1], /emitNotification\(['"]uploadResult/, 'successful terminal uploads do not show the redundant Uploaded toast');
  });

  test('session rename moves the whole upload result record before old-session teardown', () => {
    const cleared = [];
    let nextTimer = 100;
    const api = loadYomux('?sessions=1&layout=left&tabs=left:1', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout() { return nextTimer++; },
      clearTimeout(id) { cleared.push(id); },
    });
    const renamedBody = new TestElement('renamed-upload-body');
    renamedBody.className = 'toast-body';
    api.testElementForId('upload-renamed').appendChild(renamedBody);
    api.seedUploadResultRecordForTest('1', [{text: 'uploaded', path: '/tmp/file.txt', expiresAt: Date.now() + 5000}], 77);

    api.replaceTmuxSessionInClient('1', 'renamed', ['renamed']);

    assert.equal(api.uploadResultRecordForTest('1'), null, 'rename removes the old upload record key');
    const renamed = api.uploadResultRecordForTest('renamed');
    assert.equal(renamed.entries.length, 1, 'rename preserves upload entries under the new session');
    assert.notEqual(renamed.cleanupTimer, 77, 'rename replaces the stale old-session timer');
    assert.equal(cleared.includes(77), true, 'rename clears the old-session platform timer before teardown');
  });

  await testAsync('rename that resolves to the original session preserves metadata and lifecycle state', async () => {
    const api = loadYomux('?sessions=source&layout=left&tabs=left:source', ['source']);
    const sourceInfo = {panes: [{pane_id: '%1'}], session_identity: 'stable-source', marker: 'keep'};
    await api.applySessionMetadataPayloadForTest({
      session_order: ['source'],
      sessions: {source: sourceInfo},
    }, {refreshAuto: false, refreshActivity: false, refreshContext: false});
    api.seedSessionLifecycleStateForTest('source');
    const metadataBefore = canonical(api.transcriptMetadataStateForTest().payload.sessions.source);
    const {trackedState: _trackedStateBefore, ...lifecycleBefore} = canonical(api.sessionLifecycleStateForTest('source'));
    api.setFetchForTest(url => {
      const parsed = new URL(String(url), 'http://localhost');
      if (parsed.pathname === '/api/rename-session') {
        return Promise.resolve(jsonResponse({session: 'source', new_session: 'source', renamed: true, sessions: ['source'], topology_generation: 2, ok: true}));
      }
      if (parsed.pathname === '/api/ensure-session') return Promise.resolve(jsonResponse({session: 'source', created: false, ok: true}));
      if (parsed.pathname === '/api/session-metadata') {
        return Promise.resolve(jsonResponse({session_order: ['source'], sessions: {source: sourceInfo}}));
      }
      if (parsed.pathname === '/api/auto-approve') return Promise.resolve(jsonResponse({session_order: ['source'], sessions: {}, rules: {}}));
      return Promise.resolve(jsonResponse({ok: true}));
    });

    assert.equal(await api.renameTmuxSessionForTest('source', 'intermediate'), true, 'the server can report that the live identity returned to its original name');

    assert.deepStrictEqual(canonical(api.transcriptMetadataStateForTest().payload.sessions.source), metadataBefore, 'A to B to A reconciliation keeps the original transcript metadata');
    const {trackedState: _trackedStateAfter, ...lifecycleAfter} = canonical(api.sessionLifecycleStateForTest('source'));
    assert.deepStrictEqual(lifecycleAfter, lifecycleBefore, 'same-name reconciliation leaves keyed lifecycle state intact');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {
      left: {tabs: ['source'], active: 'source'},
    }, 'same-name reconciliation leaves the existing tab in place');
    assert.deepStrictEqual(canonical(api.layoutMutationSnapshotForTest()), {
      generation: 1,
      completed: 1,
      pending: 0,
    }, 'same-name reconciliation completes the rename layout receipt');
  });

  test('session rename migrates the one lifecycle record instead of deleting or partially rekeying it', () => {
    const api = loadYomux('?sessions=1&layout=left&tabs=left:1', ['1']);
    api.seedSessionLifecycleStateForTest('1');
    const alertId = api.seedSessionToastForTest('1');

    api.replaceTmuxSessionInClient('1', 'renamed', ['renamed']);

    assert.deepEqual(api.sessionLifecycleStateForTest('1'), {
      statusRecord: false,
      trackedState: '',
      notificationCount: 0,
      toneCount: 0,
      pendingTransitionCount: 0,
      pendingTransitionSessions: '',
      pulseCount: 0,
      autoApprove: false,
      paneScrollTop: null,
      pasteCount: null,
      repoDisplayRoot: '',
      lastActivatedAt: null,
      tmuxStatusMode: '',
      clipboardText: '',
      navigation: false,
      terminalInput: false,
      wheelRemainder: false,
      agentActivityCount: 0,
      acknowledgementCount: 0,
    }, 'rename leaves no state under the old session');
    assert.deepEqual(api.sessionLifecycleStateForTest('renamed'), {
      statusRecord: true,
      trackedState: 'needs-input',
      notificationCount: 1,
      toneCount: 1,
      pendingTransitionCount: 1,
      pendingTransitionSessions: 'renamed',
      pulseCount: 1,
      autoApprove: true,
      paneScrollTop: 9,
      pasteCount: 4,
      repoDisplayRoot: '/repo/test',
      lastActivatedAt: 100,
      tmuxStatusMode: 'top',
      clipboardText: 'copied text',
      navigation: false,
      terminalInput: false,
      wheelRemainder: false,
      agentActivityCount: 1,
      acknowledgementCount: 0,
    }, 'rename preserves every lifecycle field under the new session');
    const renderedIdle = api.agentWindowActivityRecordForTest('renamed:0::codex');
    assert.equal(renderedIdle.activity.state, 'idle', 'rendering creates only a fresh enabled-idle bootstrap record');
    assert.equal(renderedIdle.activity.seenWorking, false, 'the old working history was retired');
    assert.equal(renderedIdle.stoppedRefreshUntilMs, 0);
    assert.equal(renderedIdle.transitionPulseRefreshUntilMs, 0);
    assert.equal(renderedIdle.acknowledgementVisual, null, 'the old acknowledgment visual was retired');
    assert.equal(api.toastStateForTest(alertId), null, 'rename discards transient toasts whose click handlers captured the old session');
  });

  test('Finder repo metadata renders shared sync markers', () => {
    // Git-aware Finder: repo-dir inline annotation (branch + ahead/behind/dirty) + hover popover.
    const api = loadYomux('', ['1']);
    const css = fs.readFileSync('static/yomux.css', 'utf8');
    api.setFileExplorerRepoInfoForTest('/repo/app', {root: '/repo/app', name: 'app', branch: 'feature/x', upstream: 'origin/feature/x', ahead: 2, behind: 1, dirty_count: 3});
    const status = api.fileTreeRepoStatus('/repo/app');
    const sync = status.sync.map(part => part.text);
    assert.equal(status.branch, 'feature/x', 'Finder and Tabber share branch normalization');
    assert.deepStrictEqual([...sync], ['↑2', '↓1', '●3'], 'repo sync meta shows ahead/behind/dirty markers');
    const clean = api.gitRepositoryStatusParts({branch: 'main', ahead: 0, behind: 0, dirty_count: 0}, {includeClean: true});
    assert.equal(clean.branch, 'main');
    assert.deepStrictEqual([...clean.sync.map(part => part.text)], ['✓'], 'Tabber marks a verified clean worktree through the shared status owner');
    const unknown = api.gitRepositoryStatusParts({branch: 'main', ahead: 0, behind: 0, dirty_count: null}, {includeClean: true});
    assert.deepStrictEqual([...unknown.sync], [], 'unknown repository status never appears clean');
    const parts = api.fileTreeDisplayParts('/repo/app', {kind: 'dir', is_repo: true, name: 'app'});
    assert.ok(parts.html.includes('file-tree-repo-branch') && parts.html.includes('feature/x'), 'repo dir annotation shows the branch');
    assert.ok(parts.html.includes('file-tree-repo-ahead') && parts.html.includes('↑2'), 'repo dir annotation shows ahead count inline');
    assert.ok(parts.html.includes('file-tree-repo-dirty') && parts.html.includes('●3'), 'repo dir annotation shows dirty count inline');
    api.cacheFileExplorerRepoInfoForTest('/tmp/repo-alias', {root: '/private/tmp/repo-alias', name: 'repo-alias', branch: 'alias-branch'});
    const aliasParts = api.fileTreeDisplayParts('/tmp/repo-alias', {kind: 'dir', is_repo: true, name: 'repo-alias'});
    assert.ok(aliasParts.html.includes('alias-branch'), 'a macOS lexical /tmp Finder row retains metadata from its /private/tmp Git root');
    api.setFileExplorerRepoInfoForTest('/repo/unknown-head', {root: '/repo/unknown-head', name: 'unknown-head', branch: ''});
    const unknownHeadParts = api.fileTreeDisplayParts('/repo/unknown-head', {kind: 'dir', is_repo: true, name: 'unknown-head'});
    assert.equal(unknownHeadParts.text, 'unknown-head', 'missing Git branch metadata never invents a detached Finder badge');
    api.setFileExplorerRepoInfoForTest('/repo/detached-head', {root: '/repo/detached-head', name: 'detached-head', branch: '', detached: true});
    const detachedHeadParts = api.fileTreeDisplayParts('/repo/detached-head', {kind: 'dir', is_repo: true, name: 'detached-head'});
    assert.equal(detachedHeadParts.text, 'detached-head [detached]', 'a positively identified detached HEAD keeps its Finder badge');
    // Rich hover popover (replaces the native title tooltip) carries branch / upstream / stat / path.
    const headSha = '0123456789abcdef0123456789abcdef01234567';
    const pop = api.repoInfoPopoverHtml({root: '/repo/app', name: 'app', branch: 'feature/x', upstream: 'origin/feature/x', ahead: 2, behind: 1, dirty_count: 3, head_sha: headSha});
    assert.ok(pop.includes('feature/x') && pop.includes('2 ahead') && pop.includes('1 behind') && pop.includes('3 dirty'), 'repo popover shows branch + ahead/behind/dirty');
    assert.ok(pop.includes(`SHA: ${headSha}`), 'repo popover shows the repository HEAD SHA');
    assert.ok(pop.includes('/repo/app'), 'repo popover shows the repo root path');
    assert.equal(api.repoInfoPopoverHtml({}), '', 'no popover html without a repo root');
    assert.ok(/\.file-tree-repo-popover\s*\{[^}]*position:\s*fixed/.test(css), 'the repo hover popover is a styled floating element');
    assert.ok(/\.session-popover\s*\{[\s\S]*background:\s*var\(--panel2\)[\s\S]*border:\s*1px solid var\(--active-control-soft-border\)/.test(css), 'session/tab popovers use a neutral card with theme-accent border, not a hardcoded green card');
    assert.ok(/\.popover-label\s*\{[\s\S]*color:\s*var\(--active-accent-bright\)/.test(css), 'session/tab popover labels follow the active theme color');
    assert.equal(/#081f08|#bddcaf|#a2c98d|rgba\(118,\s*185,\s*0,\s*0\.72\)/.test(css), false, 'old hardcoded green popup palette is gone');
    assert.ok(/\.file-tree-repo-ahead/.test(css) && /\.file-tree-repo-dirty/.test(css), 'inline ahead/dirty markers are styled');
  });

  await testAsync('per-pane tab cap normalizes, refuses, and applies settings', async () => {
    // Max tabs per pane + LRU eviction (Preference).
    const api = loadYomux('', ['1', '2', '3', '4', '5', 'file:/x/draft.txt']);
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    assert.equal(api.maxTabsPerPane(), 12, 'tab cap defaults to twelve tabs per pane');
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 3}});
    assert.equal(api.maxTabsPerPane(), 3, 'tab cap reads appearance.max_tabs_per_pane');
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 999}});
    assert.equal(api.maxTabsPerPane(), 30, 'tab cap is clamped to 30');
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 1}});
    assert.equal(api.maxTabsPerPane(), 2, 'tab cap is clamped to a minimum of 2');
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 3}});
    // Five tmux tabs, '5' is the active/newest; evict the 2 least-recently-used others.
    const tabs = ['1', '2', '3', '4', '5'];
    api.setTabLastActivatedForTest('1', 10);
    api.setTabLastActivatedForTest('2', 50);
    api.setTabLastActivatedForTest('3', 20);
    api.setTabLastActivatedForTest('4', 90);
    api.setTabLastActivatedForTest('5', 100);
    assert.deepStrictEqual([...api.tabsToEvictForCap(tabs, '5')], ['1', '3'], 'LRU eviction drops the two oldest non-active tabs');
    assert.deepStrictEqual([...api.tabsToEvictForCap(['1', '2'], '2')], [], 'no eviction when the pane is within the cap');
    // A dirty editor tab is never evicted; the next LRU tab goes instead.
    const editorItem = api.fileEditorItemFor('/x/draft.txt');
    api.setOpenFileStateForTest('/x/draft.txt', {kind: 'text', dirty: true, content: 'x', original: ''});
    api.setTabLastActivatedForTest(editorItem, 1);  // oldest, but dirty -> protected
    const withDirty = ['1', '2', editorItem, '5'];
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 2}});
    const evicted = api.tabsToEvictForCap(withDirty, '5');
    assert.ok(!evicted.includes(editorItem), 'a dirty/unsaved editor tab is never auto-closed');
    assert.ok(evicted.includes('1'), 'the oldest non-dirty tab is evicted instead of the dirty editor');
    api.setPinnedTabsForTest(['1']);
    assert.deepStrictEqual([...api.paneStateWithTabs(['2', '1', '3'], '3').tabs], ['1', '2', '3'], 'pinned tabs normalize to the front of their pane');
    assert.deepStrictEqual([...api.orderPaneTabs(['2', '1', '3'])], ['1', '2', '3'], 'shared tab-order helper preserves pinned-first ordering');
    const rawPinnedSlots = api.emptyLayoutSlots();
    rawPinnedSlots[api.layoutTreeKey] = api.leafNode('left');
    rawPinnedSlots.left = {tabs: ['2', '1', '3'], active: '3'};
    assert.deepStrictEqual([...api.normalizeLayoutSlots(rawPinnedSlots).left.tabs], ['1', '2', '3'], 'raw layout normalization also enforces pinned-first ordering');
    assert.ok(api.pinnedTabIconHtml('1').includes('pane-tab-pin-icon'), 'pinned tabs render a pin icon helper');
    for (const item of ['1', '2']) {
      const controls = api.paneTabDismissControlHtml(item);
      assert.match(controls, /data-pane-tab-minimize[\s\S]*data-pane-tab-close/, 'pinned and unpinned terminals show minimize before kill');
    }
    assert.deepStrictEqual([...api.tabsToEvictForCap(['1', '2', '3', '4'], '4')], ['3', '2'], 'LRU eviction skips pinned tabs');
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 3}});
    rawPinnedSlots.left = {tabs: ['1', '2', '3'], active: '3'};
    assert.deepStrictEqual(canonical(api.paneCapacityCheckForInsert('left', ['4'], '4', rawPinnedSlots)), {
      cap: 3,
      evicted: ['3'],
      finalTabs: ['1', '2', '4'],
      ok: true,
      overflow: 1,
      reason: '',
    }, 'the shared capacity helper returns final tabs and LRU evictions');
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 2}});
    rawPinnedSlots.left = {tabs: ['1', '2'], active: '1'};
    api.setPinnedTabsForTest(['1', '2']);
    assert.deepStrictEqual(canonical(api.paneCapacityCheckForInsert('left', ['3'], '3', rawPinnedSlots)), {
      cap: 2,
      evicted: [],
      finalTabs: ['1', '2', '3'],
      ok: false,
      overflow: 1,
      reason: 'all-pinned',
    }, 'the shared capacity helper refuses an over-cap pane whose residents are all pinned');
    rawPinnedSlots.left = {tabs: ['1', editorItem], active: '1'};
    api.setPinnedTabsForTest(['1']);
    assert.deepStrictEqual(canonical(api.paneCapacityCheckForInsert('left', ['3'], '3', rawPinnedSlots)), {
      cap: 2,
      evicted: [],
      finalTabs: ['1', editorItem, '3'],
      ok: false,
      overflow: 1,
      reason: 'nothing-evictable',
    }, 'the shared capacity helper refuses mixed unevictable residents with a distinct reason');
    assert.equal(api.isPinnableTab(api.fileExplorerItemId), false, 'Finder/Differ is not pinnable');
    assert.equal(api.isPinnableTab('2'), true, 'normal tmux tabs are pinnable');
    api.setPinnedTabsForTest([]);
    assert.ok(/function tabsToEvictForCap\(tabs, keepItem\)[\s\S]*paneCapacityCheckForInsert\('', \[\], keepItem/.test(source), 'legacy eviction helper delegates to the shared capacity owner');
    assert.equal((source.match(/tabsToEvictForCap\(/g) || []).length, 1, 'product code has no direct cap-eviction callers outside the compatibility wrapper');
    assert.ok(/function paneCapacityRefusalStatus\(item, capacity, targetSlot = ''\)[\s\S]*layout\.status\.paneFullPinned[\s\S]*layout\.status\.nothingEvictable[\s\S]*pane: targetSlot[\s\S]*limit: capacity/.test(source), 'cap refusals use dedicated localized pinned/cap status keys and name the target pane plus cap');
    assert.ok(/const capacity = paneCapacityCheckForInsert\(targetSlot, \[\], session, next, \{tabs\}\);[\s\S]*if \(!capacity\.ok\)[\s\S]*showLayoutStatus\(paneCapacityRefusalStatus\(session, capacity, targetSlot\), 'danger'\)[\s\S]*return false;[\s\S]*next\[targetSlot\] = paneStateWithTabsForSlot/.test(source), 'moveSessionToSlot refuses over-cap inserts before applying a changed layout');
    assert.ok(/function dropIntentCapacityCheckForSession\(session, intent, sourceSlot = null\)[\s\S]*paneCapacityCheckForInsert\(intent\.targetSlot, \[session\], session, layoutSlots\)[\s\S]*function dropIntentCapacityAllowsSession/.test(source), 'drag preview capacity checks reuse the shared capacity owner');
    assert.ok(/function dockviewTrackRootBoundaryOverlay\(event\)[\s\S]*dropIntentCapacityRefusalStatus\(paneInfo\.item, paneInfo\.intent, paneInfo\.intent\.sourceSlot\)[\s\S]*dockviewSetInvalidTabDropPreview\(invalidTabDrop \|\| Boolean\(capacityRefusal\)\)/.test(source), 'Dockview preview paints capacity refusals through the existing invalid-drop danger state');
    assert.ok(/function dockviewDropClassification\(event, options = \{\}\)[\s\S]*dockviewDragRegionForEvent\(pointerEvent\)[\s\S]*classification\.owner/.test(source), 'Dockview routes every coordinate through one semantic drop classifier');
    assert.ok(/function dockviewCommitOwnedDrop\(event, intent, commit\)[\s\S]*event\?\.preventDefault\?\.\(\)[\s\S]*dockviewLayoutState\.tabDropHandledAt/.test(source), 'Dockview commits and claims app-owned drops through one owner');
    assert.ok(/function dockviewPaneContentDropIntent\(event\)[\s\S]*return dockviewPaneContentSplitAllowed\(info\) \? info\.intent : null/.test(source), 'pane-content intent resolution does not claim rejected drops');
    assert.ok(/if \(classification\.owner === 'content'\)[\s\S]*dockviewClearRootBoundaryPreview\(\)[\s\S]*dockviewClearTabInsertionPreview\(\)[\s\S]*return;/.test(source), 'native pane-content preview preserves Dockview ownership');
    assert.ok(/function dockviewCommitPaneDrop\(event, intent\)[\s\S]*dockviewCommitOwnedDrop\(event, intent/.test(source), 'pane center and split commits share the Dockview commit owner');
    assert.ok(/const capacityRefusal = paneInfo\?\.intent\?\.zone === 'middle'[\s\S]*showLayoutStatus\(capacityRefusal, 'danger'\)[\s\S]*return;[\s\S]*Dockview's default center-drop mutates/.test(source), 'Dockview release prevents capacity-refused drops and shows the shared danger status');
    const moveSlots = api.emptyLayoutSlots();
    moveSlots[api.layoutTreeKey] = {type: 'split', direction: 'row', children: [{type: 'leaf', slot: 'left'}, {type: 'leaf', slot: 'right'}]};
    moveSlots.left = api.paneStateWithTabs(['3'], '3');
    moveSlots.right = api.paneStateWithTabs(['1', '2'], '1');
    api.setPinnedTabsForTest(['1', '2']);
    api.setLayoutSlotsForTest(moveSlots);
    api.setStatusTitleForTest('1 of 2 terminal sockets connected');
    const refused = await api.moveSessionToSlot('3', 'right', 'left', 2);
    const afterRefusal = api.serialize(api.layoutSlotsForTest());
    assert.equal(refused, false, 'moveSessionToSlot reports a refused full-pinned target');
    assert.deepStrictEqual([...afterRefusal.panes.left.tabs], ['3'], 'refused move leaves the source pane unchanged');
    assert.deepStrictEqual([...afterRefusal.panes.right.tabs], ['1', '2'], 'refused move leaves the target pane unchanged');
    const refusalNotice = api.timedStatusNoticesForTest().at(-1);
    assert.ok(refusalNotice.includes('tab limit 2'), 'refused move notice names the active cap');
    assert.ok(refusalNotice.includes('right'), 'refused move notice names the target pane');
    assert.equal(api.statusKindForTest(), '', 'refused move has no persistent danger status');
    assert.equal(api.statusClassForTest().includes('layout-status-visible'), false, 'refused move does not create a floating status banner');
    assert.equal(api.statusTitleForTest(), '', 'layout refusal retires the older terminal-connection tooltip owner');
    api.updateStatusForTest();
    assert.equal(api.timedStatusNoticesForTest().at(-1), refusalNotice, 'terminal connection refresh leaves the timed refusal notice independent');
    assert.equal(api.statusKindForTest(), '', 'terminal connection refresh has no persistent error owner');
    assert.equal(api.dropIntentAllowsSession('3', {targetSlot: 'right', zone: 'middle'}, {sourceSlot: 'left'}), false, 'drag preview refuses a cross-pane drop into a full all-pinned target');
    moveSlots.right = api.paneStateWithTabs(['1', editorItem], '1');
    api.setLayoutSlotsForTest(moveSlots);
    assert.equal(api.dropIntentAllowsSession('3', {targetSlot: 'right', zone: 'middle'}, {sourceSlot: 'left'}), false, 'drag preview refuses a cross-pane drop into a mixed unevictable target');
    moveSlots.right = api.paneStateWithTabs(['1', '2'], '1');
    api.setPinnedTabsForTest(['1']);
    api.setLayoutSlotsForTest(moveSlots);
    assert.equal(api.dropIntentAllowsSession('3', {targetSlot: 'right', zone: 'middle'}, {sourceSlot: 'left'}), true, 'drag preview allows an at-cap target when an unpinned LRU tab can be evicted');
    assert.equal(api.dropIntentAllowsSession('2', {targetSlot: 'right', zone: 'middle'}, {sourceSlot: 'right'}), true, 'same-pane reorder stays allowed even when the pane is at the cap');
    api.setPinnedTabsForTest([]);
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 2}});
    assert.deepStrictEqual([...api.tabsToEvictForCap(['1', '2', '3', '4'], '4')], ['1', '2'], 'never-activated LRU ties evict in pane order');
    api.setTabLastActivatedForTest('1', 50);
    api.setTabLastActivatedForTest('2', 60);
    api.setTabLastActivatedForTest('3', 70);
    api.setTabLastActivatedForTest('4', 0);
    assert.deepStrictEqual([...api.tabsToEvictForCap(['1', '2', '3', '4'], '4')], ['1', '2'], 'the kept incoming/active tab is never evicted even when it has the oldest timestamp');
    const minimizeSlots = api.emptyLayoutSlots();
    minimizeSlots[api.layoutTreeKey] = {type: 'split', direction: 'row', children: [{type: 'leaf', slot: 'left'}, {type: 'leaf', slot: 'right'}]};
    minimizeSlots.left = api.paneStateWithTabs(['1', '2', '3'], '3');
    minimizeSlots.right = api.paneStateWithTabs(['4'], '4');
    api.setPinnedTabsForTest(['1']);
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 10}});
    api.setLayoutSlotsForTest(minimizeSlots);
    assert.ok(api.panelControlsHtml('3').includes('data-pane-minimize="3"'), 'mixed generic pane keeps the minimize affordance visible');
    api.minimizePaneFromLayout('3');
    let afterMinimize = api.serialize(api.layoutSlotsForTest());
    assert.deepStrictEqual([...afterMinimize.panes.right.tabs], ['1', '4', '2', '3'], 'mixed generic minimize moves pinned and unpinned tabs together with their pane');
    minimizeSlots.left = api.paneStateWithTabs(['1', '2'], '1');
    minimizeSlots.right = api.paneStateWithTabs(['3'], '3');
    api.setPinnedTabsForTest(['1', '2']);
    api.setLayoutSlotsForTest(minimizeSlots);
    assert.ok(api.panelControlsHtml('1').includes('data-pane-minimize="1"'), 'all-pinned generic pane keeps its normal pane minimize affordance');
    api.minimizePaneFromLayout('1');
    afterMinimize = api.serialize(api.layoutSlotsForTest());
    assert.deepStrictEqual([...afterMinimize.panes.right.tabs], ['1', '2', '3'], 'all-pinned generic minimize moves its complete pane without a pin-specific refusal');
    assert.notEqual(api.statusKindForTest(), 'danger', 'all-pinned generic minimize has no pin-specific danger status');
    const sideMinimizeSlots = api.emptyLayoutSlots();
    sideMinimizeSlots[api.layoutTreeKey] = {type: 'split', direction: 'row', children: [{type: 'leaf', slot: 'left'}, {type: 'leaf', slot: 'right'}]};
    sideMinimizeSlots.left = api.paneStateWithTabs([api.infoItemId], api.infoItemId, api.paneRoleDefinition(api.paneRoleSide, api.paneSideLeft));
    sideMinimizeSlots.right = api.paneStateWithTabs(['3'], '3');
    api.setPinnedTabsForTest([api.infoItemId]);
    api.setLayoutSlotsForTest(sideMinimizeSlots);
    assert.ok(api.panelControlsHtml(api.infoItemId).includes(`data-pane-minimize="${api.infoItemId}"`), 'pinned side-pane resident keeps the pane minimize affordance');
    api.minimizePaneFromLayout(api.infoItemId);
    const afterSideMinimize = api.serialize(api.layoutSlotsForTest());
    assert.equal(afterSideMinimize.panes.left, undefined, 'side-pane minimize removes a pinned side pane like any other side pane');
    assert.notEqual(api.statusKindForTest(), 'danger', 'side-pane pinned minimize has no pin-specific danger status');
    minimizeSlots.left = api.paneStateWithTabs(['3', '4'], '3');
    minimizeSlots.right = api.paneStateWithTabs(['1', '2'], '1');
    api.setPinnedTabsForTest(['1', '2']);
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 2}});
    api.setLayoutSlotsForTest(minimizeSlots);
    api.minimizePaneFromLayout('3');
    afterMinimize = api.serialize(api.layoutSlotsForTest());
    assert.deepStrictEqual([...afterMinimize.panes.left.tabs], ['3', '4'], 'minimize into an all-pinned full target refuses without changing the source');
    assert.deepStrictEqual([...afterMinimize.panes.right.tabs], ['1', '2'], 'minimize into an all-pinned full target refuses without changing the target');
    api.setPinnedTabsForTest([]);
    api.setLayoutSlotsForTest(minimizeSlots);
    api.minimizePaneFromLayout('3');
    afterMinimize = api.serialize(api.layoutSlotsForTest());
    assert.deepStrictEqual([...afterMinimize.panes.right.tabs], ['3', '4'], 'minimize target capacity evicts target-side LRU tabs and keeps the minimized tabs');
    const expandSlots = api.emptyLayoutSlots();
    expandSlots[api.layoutTreeKey] = {type: 'split', direction: 'row', children: [{type: 'leaf', slot: 'left'}, {type: 'split', direction: 'row', children: [{type: 'leaf', slot: 'middle'}, {type: 'leaf', slot: 'right'}]}]};
    expandSlots.left = api.paneStateWithTabs(['1'], '1');
    expandSlots.middle = api.paneStateWithTabs(['2', '3'], '3');
    expandSlots.right = api.paneStateWithTabs(['4'], '4');
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 10}});
    api.setPinnedTabsForTest(['2']);
    api.setLayoutSlotsForTest(expandSlots);
    api.expandPaneFromLayout('1');
    const afterExpand = api.serialize(api.layoutSlotsForTest());
    assert.deepStrictEqual([...afterExpand.panes.left.tabs], ['1', '3', '4'], 'expand gathers only unpinned tabs into the target');
    assert.deepStrictEqual([...afterExpand.panes.middle.tabs], ['2'], 'expand leaves pinned tabs in their original pane');
    expandSlots.left = api.paneStateWithTabs(['1', '2'], '1');
    expandSlots.middle = api.paneStateWithTabs(['3'], '3');
    api.setPinnedTabsForTest(['1', '2']);
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 2}});
    api.setLayoutSlotsForTest(expandSlots);
    const beforeRefusedExpand = api.serialize(api.layoutSlotsForTest());
    api.expandPaneFromLayout('1');
    const refusedExpand = api.serialize(api.layoutSlotsForTest());
    assert.deepStrictEqual([...refusedExpand.panes.left.tabs], [...beforeRefusedExpand.panes.left.tabs], 'expand into an all-pinned full target refuses instead of silently evicting the incoming tab');
    assert.deepStrictEqual([...refusedExpand.panes.middle.tabs], [...beforeRefusedExpand.panes.middle.tabs], 'refused expand leaves source panes unchanged');
    assert.equal(api.statusKindForTest(), '', 'refused expand has no persistent danger status');
    assert.ok(api.timedStatusNoticesForTest().at(-1).includes('tab limit 2'), 'refused expand reports its cap through a timed notice');
    api.setLayoutSlotsForTest(minimizeSlots);
    api.setPinnedTabsForTest(['1']);
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 2}});
    api.setTabPinned('2', true);
    assert.equal(api.statusKindForTest(), '', 'pinning up to the cap does not leave a fixed advisory overlay');
    assert.ok(api.timedStatusNoticesForTest().at(-1).includes('tab limit 2'), 'pin-at-cap timed notice names the active cap');
    api.setTabPinned('2', false);
    assert.equal(api.statusKindForTest(), '', 'unpinning clears the advisory layout status');
    const loweredCapSlots = api.emptyLayoutSlots();
    loweredCapSlots[api.layoutTreeKey] = {type: 'split', direction: 'row', children: [{type: 'leaf', slot: 'left'}, {type: 'leaf', slot: 'right'}]};
    loweredCapSlots.left = api.paneStateWithTabs(['1', '2', '3'], '1');
    loweredCapSlots.right = api.paneStateWithTabs(['4'], '4');
    api.setPinnedTabsForTest(['1', '2', '3']);
    api.setClientSettingsPatchForTest({appearance: {max_tabs_per_pane: 2}});
    api.setLayoutSlotsForTest(loweredCapSlots);
    const overCapBefore = api.serialize(api.layoutSlotsForTest());
    assert.deepStrictEqual([...overCapBefore.panes.left.tabs], ['1', '2', '3'], 'lowering the cap below pinned count preserves the over-cap pinned pane');
    assert.equal(api.statusKindForTest(), '', 'loading/restoring an over-cap pinned pane does not spam an error status');
    const lowerCapMove = await api.moveSessionToSlot('4', 'left', 'right', 3);
    const overCapAfter = api.serialize(api.layoutSlotsForTest());
    assert.equal(lowerCapMove, false, 'incoming moves into a cap-lowered over-pinned pane are refused');
    assert.deepStrictEqual([...overCapAfter.panes.left.tabs], ['1', '2', '3'], 'refused incoming move keeps the over-cap pinned pane intact');
    assert.deepStrictEqual([...overCapAfter.panes.right.tabs], ['4'], 'refused incoming move keeps the source pane intact');
    assert.equal(api.statusKindForTest(), '', 'incoming move into cap-lowered over-pinned pane has no persistent error owner');
    assert.ok(api.timedStatusNoticesForTest().at(-1).includes('tab limit 2'), 'the refused incoming move uses a timed notice');
  });

  test('pull request review badges render review outcomes', () => {
    // the session popover shows review status AND who reviewed.
    const api = loadYomux('', ['5']);
    const approved = api.pullRequestReviewInlineHtml({number: 12, review_decision: 'APPROVED', review_reviewers: [{login: 'alice', state: 'APPROVED'}]});
    assert.ok(/Approved by alice/.test(approved) && /pr-status-passing/.test(approved), 'popover shows "Approved by <login>"');
    const changes = api.pullRequestReviewInlineHtml({number: 12, review_decision: 'CHANGES_REQUESTED', review_reviewers: [{login: 'bob', state: 'CHANGES_REQUESTED'}]});
    assert.ok(/Changes requested by bob/.test(changes) && /pr-status-failing/.test(changes), 'popover shows "Changes requested by <login>"');
    const required = api.pullRequestReviewInlineHtml({number: 12, review_decision: 'REVIEW_REQUIRED', review_reviewers: []});
    assert.ok(/Review required/.test(required), 'popover shows "Review required" when unreviewed');
    assert.equal(api.pullRequestReviewInlineHtml({number: 12}), '', 'no review part without a decision');
    // Approved with no reviewer login still renders the status without a dangling "by".
    const approvedNoWho = api.pullRequestReviewInlineHtml({number: 12, review_decision: 'APPROVED', review_reviewers: []});
    assert.ok(/Approved</.test(approvedNoWho) && !/ by /.test(approvedNoWho), 'approved with no reviewer omits the "by" clause');
  });

  test('mixed ASK and BLK target the same current child and suppress stale session fallback', () => {
    const timers = [];
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {setTimeout(callback, ms) {timers.push({callback, ms}); return timers.length;}, clearTimeout() {}});
    const info = {agents: [
      {kind: 'codex', state: 'needs-input', window_index: 0, attention_key: 'go:attention:ask'},
      {kind: 'codex', state: 'blocked', window_index: 1, current: true, attention_key: 'go:attention:blk'},
    ]};
    api.setTranscriptInfoForTest('1', info);
    api.setAutoApproveStateForTest('1', {agent_windows: info.agents, prompt: {visible: true, signature: 'stale-session-question'}, prompt_attention_key: 'go:attention:stale-session'});
    const render = () => api.tmuxPaneTabHtml('1', info, api.sessionState('1', info), false);
    assert.match(render(), />BLK<\/span>/);
    assert.equal(api.acknowledgeTerminalAttentionFromUserActionForTest('1', null, {localOnly: true, refresh: false, acknowledgeAgentWindowDelayMs: 0}), true);
    assert.equal(api.attentionAcknowledgementKeyIsRecordedForTest('go:attention:blk'), true);
    assert.equal(api.attentionAcknowledgementKeyIsRecordedForTest('go:attention:ask'), false);
    timers.findLast(timer => timer.ms === 1550).callback();
    assert.match(render(), />ASK<\/span>/);
    api.acknowledgeTerminalAttentionFromUserActionForTest('1', 0, {localOnly: true, refresh: false, acknowledgeAgentWindowDelayMs: 0});
    timers.findLast(timer => timer.ms === 1550).callback();
    assert.equal(render().includes('status-indicator--attention'), false, 'cleared attributed events cannot revive the stale session prompt');
  });

  test('yellow completion becomes steady after sixty seconds and survives refresh', () => {
    const api = loadYomux('', ['1']);
    api.setWorkflowTransitionGlowSecondsForTest(60);
    const stoppedAt = Date.now() / 1000 - 61;
    const options = {session: '1', window_index: 9, working_stopped_ts: stoppedAt, scheduleRefresh: false};
    const flashing = api.agentWindowActivityIconForTest('codex', 'idle', 0, {...options, nowSeconds: stoppedAt + 1});
    assert.equal(flashing.state, 'cooldown');
    assert.equal(flashing.transitionPulseActive, true);
    for (const elapsed of [60, 61, 300]) {
      const steady = api.agentWindowActivityIconForTest('codex', 'idle', 0, {...options, nowSeconds: stoppedAt + elapsed});
      assert.equal(steady.state, 'cooldown');
      assert.equal(steady.transitionPulseActive, false);
      assert.equal(steady.acknowledged, false);
    }
  });

  test('ASK and BLK share their event dot acknowledgement and queued ASK preserves green', () => {
    const timers = [];
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, ms) { timers.push({callback, ms}); return timers.length; },
      clearTimeout() {},
    });
    api.registerTerminalForTest('1', {focus() {}}, {readyState: 1, send() {}});
    for (const [state, queued, label] of [['needs-input', false, 'ASK'], ['blocked', false, 'BLK'], ['working', true, 'ASK']]) {
      const key = `go:attention:${state}`;
      const info = {agents: [{kind: 'codex', state, window_index: 0, pane_target: '%1', queued_followup_question: queued, attention_key: key}]};
      api.setTranscriptInfoForTest('1', info);
      api.setAutoApproveStateForTest('1', {agent_windows: info.agents});
      const render = () => api.tmuxPaneTabHtml('1', info, api.sessionState('1', info), false);
      assert.ok(render().includes(`>${label}</span>`), `${state} arrives without interaction`);
      const clicked = api.acknowledgeTerminalAttentionFromUserActionForTest('1', null, {localOnly: true, refresh: false, acknowledgeAgentWindowDelayMs: 0});
      assert.equal(clicked, !queued, queued ? 'viewing a queued question does not mark it read' : 'viewing a blocker or untyped ask still acknowledges it');
      if (queued) {
        assert.equal(api.handleTerminalDataForTest('1', 'answer', {attentionOptions: {localOnly: true, refresh: false}}), true);
        assert.equal(api.attentionAcknowledgementKeyIsRecordedForTest(key), false, 'draft text leaves the queued ASK visible');
        assert.equal(api.handleTerminalDataForTest('1', '\r', {attentionOptions: {localOnly: true, refresh: false}}), true);
      }
      const gray = render();
      assert.match(gray, /session-tab-(?:state-marker|queued-question)[^>]*status-indicator--acknowledged|status-indicator--acknowledged[^>]*session-tab-(?:state-marker|queued-question)/);
      if (queued) assert.match(gray, /status-indicator--working/);
      const fade = timers.findLast(timer => timer.ms === 1550);
      assert.ok(fade); fade.callback();
      assert.equal(render().includes(`>${label}</span>`), false, `${state} retires its badge`);
      if (queued) assert.match(render(), /status-indicator--working/);
    }
  });

  test('review-required badge has one readable theme owner', () => {
    // #1/#2/#3: tab badge legibility (light), drop the redundant PR pill, no duplicate tooltip.
    const api = loadYomux('', ['5']);
    const css = fs.readFileSync('static/yomux.css', 'utf8');
    // #1: light-theme overrides exist for the badge chips, incl. a readable (non-transparent) review-required.
    assert.ok(/:root\s*\{[\s\S]*--20-sessions-popovers-ci-indicator-fg-20:\s*#172033/.test(css) && /\.ci-indicator\.pr-review-required\s*\{[^}]*color:\s*var\(--20-sessions-popovers-ci-indicator-fg-20\)[\s\S]*background:\s*#e7ebf1[\s\S]*opacity:\s*1/.test(css), '#6: review-required chip is filled with centralized dark text, readable on bright active tabs');
    assert.ok(/body\.theme-light\s*\{[\s\S]*--20-sessions-popovers-ci-indicator-fg-20:\s*#41506a/.test(css) && /\.ci-indicator\.pr-review-required\s*\{[^}]*color:\s*var\(--20-sessions-popovers-ci-indicator-fg-20\)/.test(css), '#6: review-required chip consumes the centralized readable light-theme text token');
    assert.equal((css.match(/background:\s*#e7ebf1/g) || []).length, 1, '#6: review-required fill has one shared owner instead of a repeated light-theme copy');
    assert.ok(/body\.theme-light\s*\{[\s\S]*--20-sessions-popovers-ci-indicator-fg-7:\s*var\(--paint-white\)[\s\S]*--20-sessions-popovers-ci-indicator-fg-8:\s*#06340f/.test(css), '#6: centralized light tokens cover number + review chips');
    // #2: the ready-review "PR" state pill is dropped (PR chips convey it now); queued Codex questions add attention without changing Working.
    assert.equal(api.sessionStateHtml({key: 'ready-review', short: 'PR', label: 'Ready for review', reason: 'checks pass'}), '', '#7: the redundant ready-review PR pill is suppressed');
    assert.equal(api.sessionStateHtml({key: 'idle', short: '-', label: 'Idle', reason: 'no active work'}), '', '#7: idle state does not add a meaningless dash before branch metadata');
    const queuedQuestionInfo = {agents: [{kind: 'codex', state: 'working', window_index: 0, pane_target: '%1', queued_followup_question: true}]};
    const queuedQuestionTab = api.tmuxPaneTabHtml('5', queuedQuestionInfo, {key: 'working', label: 'Working', reason: 'agent is working'}, false);
    const queuedQuestionLeading = queuedQuestionTab.match(/<span class="session-tab-leading-activity">([\s\S]*?)<\/span><span class="session-button-prefix">/)?.[1] || '';
    assert.match(queuedQuestionLeading, /session-tab-status-and-markers[\s\S]*session-tab-queued-question[^>]*>ASK</, '#7: queued Codex questions place red ASK in the leading status group');
    assert.ok(queuedQuestionLeading.indexOf('agent-window-status-dot') < queuedQuestionLeading.indexOf('ASK'), '#7: ASK follows the status circle');
    assert.ok(queuedQuestionTab.indexOf('ASK') < queuedQuestionTab.indexOf('session-button-prefix'), '#7: ASK appears before the session title text');
    api.setAutoApproveStateForTest('5', {
      enabled: true,
      worker_state: 'manual-approval',
      last_action: 'left prompt for manual approval: multiline Codex command',
    });
    const manualApprovalTab = api.tmuxPaneTabHtml('5', queuedQuestionInfo, {key: 'needs-approval', label: 'Needs approval', reason: 'approval is waiting'}, true);
    assert.match(manualApprovalTab, /session-yolo-marker active[^>]*title="YOLO on here for 5; left prompt for manual approval: multiline Codex command"/, 'enabled YO marker explains the Go worker’s manual approval status');
    const noQueuedQuestionTab = api.tmuxPaneTabHtml('5', {agents: [{kind: 'codex', state: 'working'}]}, {key: 'working', label: 'Working', reason: 'agent is working'}, false);
    assert.equal(noQueuedQuestionTab.includes('ASK'), false, '#7: working Codex panes without a queued question keep the normal title');
    for (const [key, label, marker] of [['blocked', 'Blocked', 'BLK'], ['tests-running', 'Tests running', 'TEST'], ['disconnected', 'Disconnected', 'OFF'], ['yolo-approval', 'YOLO pending approval', 'YOLO?']]) {
      if (key === 'blocked') api.setAutoApproveStateForTest('5', {screen: {key: 'blocked', text: 'Current blocker'}});
      else api.setAutoApproveStateForTest('5', {});
      const tab = api.tmuxPaneTabHtml('5', {}, {key, label, reason: 'state reason'}, false);
      const leading = tab.match(/<span class="session-tab-leading-activity">([\s\S]*?)<\/span><span class="session-button-prefix">/)?.[1] || '';
      assert.ok(leading.includes(`>${marker}</span>`), `#7: ${key} renders ${marker} beside the status circle`);
      assert.ok(leading.indexOf('agent-window-status-dot') < leading.indexOf(marker), `#7: ${marker} follows the status circle`);
      assert.ok(tab.indexOf(marker) < tab.indexOf('session-button-prefix'), `#7: ${marker} precedes the session title`);
      assert.equal(tab.slice(tab.indexOf('session-button-text')).includes(marker), false, `#7: ${marker} is not repeated after the title`);
    }
    assert.equal(api.sessionStateHtml({key: 'tests-running', short: 'TEST', label: 'Tests running', reason: 'active'}, {leadingTab: true}), '', '#7: TEST is emitted through the shared leading marker group');
    assert.equal(api.sessionStateHtml({key: 'tests-running', short: 'TEST', label: 'Tests running', reason: 'active'}), '', '#7: TEST remains absent from the trailing title badge path');
    assert.equal(api.sessionStateHtml({key: 'needs-input', short: '?', label: 'Needs input', reason: 'waiting'}), '', '#7: generic screen asks keep their existing title treatment');
    // #3: tab badge chips carry no native title (the custom popover is the single source).
    assert.ok(!api.pullRequestNumberIndicatorHtml('5', {number: 123}).includes('title='), '#8: the PR number chip has no native title tooltip');
    assert.ok(!api.pullRequestApprovalIndicatorHtml('5', {number: 123, state: 'open', review_decision: 'APPROVED'}).includes('title='), '#8: the approval chip has no native title tooltip');
    assert.ok(!api.pullRequestCompactBadgesHtml('5', {number: 123, state: 'open', review_decision: 'APPROVED'}).includes('title='), '#8: the compact PR badge row has no native title tooltips');
    const mergedBadges = api.pullRequestCompactBadgesHtml('5', {number: 123, merged: true});
    assert.ok(/pr-number-chip pr-status-merged/.test(mergedBadges) && />#123</.test(mergedBadges), 'merged PR tab uses one purple #number chip');
    assert.equal(mergedBadges.includes('MERGED'), false, 'merged PR tab omits the redundant MERGED text badge');
    assert.equal(api.pullRequestLinkLabel({number: 123, merged: true}), '#123', 'merged PR inline labels omit redundant MERGED text');
    assert.equal(api.pullRequestLinkLabel({number: 123, state: 'open'}), '#123', 'open PR inline labels omit redundant OPEN text');
  });

  test('approval indicators reflect review state', () => {
    // #38: tab APPROVAL badge driven by GitHub reviewDecision.
    const api = loadYomux('', ['5']);
    const css = fs.readFileSync('static/yomux.css', 'utf8');
    const approved = api.pullRequestApprovalIndicatorHtml('5', {number: 12345, state: 'open', review_decision: 'APPROVED'});
    assert.ok(/pr-review-approved/.test(approved) && />Approved</.test(approved), '#38: approved PR shows a green Approved badge');
    const changes = api.pullRequestApprovalIndicatorHtml('5', {number: 12345, state: 'open', review_decision: 'CHANGES_REQUESTED'});
    assert.ok(/pr-review-changes/.test(changes) && />Changes</.test(changes), '#38: changes-requested PR shows a red Changes badge');
    const required = api.pullRequestApprovalIndicatorHtml('5', {number: 12345, state: 'open', review_decision: 'REVIEW_REQUIRED'});
    assert.ok(/pr-review-required/.test(required) && />Review</.test(required), '#38: review-required PR shows the neutral/crossed-out badge');
    // No badge without a PR, without a decision, or once merged.
    assert.equal(api.pullRequestApprovalIndicatorHtml('5', {number: 12345, state: 'open'}), '', '#38: no review badge when reviewDecision is absent');
    assert.equal(api.pullRequestApprovalIndicatorHtml('5', null), '', '#38: no review badge without a PR');
    assert.equal(api.pullRequestApprovalIndicatorHtml('5', {number: 12345, merged: true, review_decision: 'APPROVED'}), '', '#38: no review badge once the PR is merged');
    // The compact badge row carries the approval badge alongside #/CI.
    assert.ok(/pr-review-approved/.test(api.pullRequestCompactBadgesHtml('5', {number: 12345, state: 'open', review_decision: 'APPROVED'})), '#38: the compact PR badge row includes the approval badge');
    assert.ok(/\.ci-indicator\.pr-review-approved/.test(css), '#38: approval badge has an approved (green) color class');
    assert.ok(/\.ci-indicator\.pr-review-required[\s\S]*?line-through/.test(css), '#38: the review-required badge is crossed out');
  });

  test('debug mobile capture names Preview scroll writers and terminal input transitions', () => {
    const api = loadYomux('?debug=1', ['1']);
    const preview = new TestElement('preview');
    preview.className = 'file-editor-preview-pane-panel markdown-body';
    preview.scrollTop = 19;
    preview.scrollLeft = 3;
    preview.scrollHeight = 900;
    preview.scrollWidth = 700;
    preview.clientHeight = 200;
    preview.clientWidth = 300;
    api.clearJsDebugEventsForTest();
    api.writeOwnedElementScrollForTest(preview, {top: 41, left: 7}, 'preview-render-restore', {
      previewSurface: 'markdown', renderGeneration: 5,
    });
    api.recordTerminalMobileInputTraceForTest('1', 'touch-focus-attempt', {
      gesture: 'tap', textareaFocused: false,
    });
    const events = api.jsDebugEventsForTest();
    const scroll = events.find(event => event.type === 'preview_scroll_trace');
    const terminal = events.find(event => event.type === 'terminal_mobile_input_trace');
    assert.deepStrictEqual(canonical({
      owner: scroll.owner,
      surface: scroll.surface,
      beforeTop: scroll.beforeTop,
      top: scroll.top,
      beforeLeft: scroll.beforeLeft,
      left: scroll.left,
      renderGeneration: scroll.renderGeneration,
    }), {
      owner: 'preview-render-restore', surface: 'markdown', beforeTop: 19, top: 41,
      beforeLeft: 3, left: 7, renderGeneration: 5,
    });
    assert.deepStrictEqual(canonical({
      session: terminal.session,
      phase: terminal.phase,
      gesture: terminal.gesture,
      textareaFocused: terminal.textareaFocused,
    }), {session: '1', phase: 'touch-focus-attempt', gesture: 'tap', textareaFocused: false});

    const quiet = loadYomux('', ['1']);
    const quietPreview = new TestElement('quiet-preview');
    quietPreview.className = 'file-editor-preview-pane-panel';
    quiet.clearJsDebugEventsForTest();
    quiet.writeOwnedElementScrollForTest(quietPreview, {top: 12}, 'preview-render-restore', {previewSurface: 'markdown'});
    quiet.recordTerminalMobileInputTraceForTest('1', 'touch-focus-attempt', {textareaFocused: false});
    assert.deepStrictEqual(canonical(quiet.jsDebugEventsForTest()), [], 'mobile capture has zero retention cost without explicit debug mode');

    const coreSource = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const layoutSource = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    const terminalTouchSource = fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8');
    const previewSource = fs.readFileSync('static_src/js/yomux/89_preview_renderers.js', 'utf8');
    const popoutSource = fs.readFileSync('static_src/js/yomux/91_preview_popout.js', 'utf8');
    const splitSource = fs.readFileSync('static_src/js/yomux/92_codemirror_editor.js', 'utf8');
    const terminalSource = fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8');
    assert.ok(/function bindPreviewScrollOwnershipCapture[\s\S]*touchstart[\s\S]*touchmove[\s\S]*touchend[\s\S]*scroll/.test(coreSource), 'the shared owner captures the native touch/scroll sequence in both parent and embedded documents');
    assert.ok(/function boot\(\)[\s\S]*installPreviewScrollOwnershipCapture\(\)/.test(terminalSource), 'boot installs the native Preview scroll owner');
    assert.ok(/function restorePaneElementScrollState[\s\S]*writeDeferredElementScrollIfOwned[\s\S]*pane-view-state-restore/.test(layoutSource), 'pane restore names its Preview scroll writes');
    assert.ok(/function renderEditorPreviewPane[\s\S]*restoreElementScrollPosition[\s\S]*preview-render-restore/.test(previewSource), 'Preview rerender names immediate and deferred restore writes');
    assert.ok(/function scheduleMarkdownImageFallbackAfterUserScroll[\s\S]*schedulePreviewDeferredWorkAfterUserScroll/.test(fs.readFileSync('static_src/js/yomux/88_markdown_preview.js', 'utf8')), 'Markdown image failure uses the shared Preview deferred-work owner');
    assert.ok(/function renderNativeMediaPreviewInto[\s\S]*scheduleRawMediaFallbackAfterUserScroll/.test(previewSource), 'audio and video failure use the shared Preview deferred-work owner');
    assert.ok(/function renderEditorPreviewPane[\s\S]*_previewTraceRenderGeneration[\s\S]*renderGeneration/.test(previewSource), 'Preview capture correlates stale restores with the render generation that scheduled them');
    assert.ok(/function applyPreviewZoomSurface[\s\S]*writeDeferredElementScrollIfOwned[\s\S]*preview-zoom-apply/.test(previewSource), 'zoom hydration names its deferred writes');
    assert.ok(/function applyPreviewZoomSurface[\s\S]*_previewZoomApplyGeneration[\s\S]*zoomGeneration/.test(previewSource), 'zoom capture correlates deferred fit writes with their scheduling generation');
    assert.ok(/function createDeferredElementScrollOwner[\s\S]*function createPassiveDeferredElementScrollOwner[\s\S]*function deferredElementScrollOwnerOwnsElement[\s\S]*function writeDeferredElementScrollIfOwned/.test(coreSource), 'deferred restores and geometry share one live-coordinate and gesture-generation ownership check');
    assert.ok(/function createPassiveDeferredElementScrollOwner[\s\S]*previewScrollUserOwnsElementNow[\s\S]*state\.superseded\.add/.test(coreSource), 'passive restores scheduled after a claimed gesture begin superseded instead of adopting the user position');
    assert.ok(/previewScrollGestureMaxActiveMs = 30000[\s\S]*startedAt: Date\.now/.test(coreSource), 'a lost mobile touch-end cannot hold Preview work forever');
    assert.ok(/function writeOwnedElementScroll[\s\S]*gesture[\s\S]*gestureEndedMs/.test(coreSource), 'every product scroll write is correlated with the active or just-ended touch gesture');
    assert.ok(/function recordJsDebugEvent\(type, payload = \{\}, options = \{\}\)[\s\S]*options\.graph !== false[\s\S]*options\.refresh !== false/.test(coreSource), 'debug events share one retention owner with explicit graph and refresh controls');
    assert.ok(/recordJsDebugEvent\('preview_scroll_trace',[\s\S]*\{graph: false, refresh: false\}\)/.test(coreSource), 'high-frequency Preview capture cannot feed chart observations or rerender Debug during a gesture');
    assert.ok(/recordJsDebugEvent\('terminal_mobile_input_trace',[\s\S]*\{graph: false, refresh: false\}\)/.test(coreSource), 'terminal metadata capture stays out of chart observations and cannot rerender Debug while native input is arriving');
    assert.ok(/function syncFilePreviewPopoutFromPanel[\s\S]*syncScrollPositionByRatio\([^)]*preview-popout-panel-reflection/.test(popoutSource), 'popout reflection names its Preview writes');
    assert.ok(/function writeFileEditorSplitScrollIfOwned[\s\S]*writeDeferredElementScrollIfOwned[\s\S]*preview-split-reflection/.test(splitSource), 'queued split reflections yield through the shared Preview scroll owner');
    assert.ok(/function sourceSpanIsIgnoredComment[\s\S]*_pmIgnoredCommentRanges[\s\S]*function previewScrollTopForSourcePosition[\s\S]*sourceSpanIsIgnoredComment[\s\S]*fraction/.test(splitSource), 'split scroll holds across hidden comments but interpolates smoothly across rendered content');
    assert.ok(/function applyPendingLayoutUrlState[\s\S]*createPassiveDeferredElementScrollOwner[\s\S]*applyLayoutUrlScrollSnapshot\(state\.scroll, scrollOwner\)/.test(layoutSource), 'repeated layout URL restores share the same passive scroll owner');
    for (const phase of ['touch-start', 'touch-decision', 'touch-focus-attempt', 'touch-focus-result', 'focusin', 'keydown', 'beforeinput', 'compositionstart', 'compositionend', 'on-data']) {
      assert.ok(terminalTouchSource.includes(`'${phase}'`) || terminalSource.includes(`'${phase}'`) || coreSource.includes(`'${phase}'`), `terminal mobile capture includes ${phase}`);
    }
  });

  test('debug mobile capture exports raw browser-local evidence without Web Inspector', () => {
    const api = loadYomux('?debug=1', ['1']);
    api.clearJsDebugEventsForTest();
    api.recordJsDebugEventForTest('preview_scroll_trace', {
      phase: 'owned-write', owner: 'preview-render-restore', gesture: 7,
      beforeTop: 148, top: 100, renderGeneration: 5,
    }, {graph: false, refresh: false});
    api.recordTerminalMobileInputTraceForTest('1', 'beforeinput', {
      inputType: 'insertText', textareaFocused: true,
    });
    const snapshot = api.debugMobileCaptureSnapshotForTest();
    assert.equal(snapshot.debugArmed, true);
    assert.equal(snapshot.url.includes('debug=1'), true);
    assert.deepStrictEqual(canonical(snapshot.layout.activeItems), [
      {item: '__finder__', slot: 'slot1'},
      {item: '1', slot: 'left'},
    ], 'mobile capture retains every active pane and its current slot');
    assert.equal(snapshot.layout.slots.left.active, '1', 'mobile capture retains the normalized live tabs/active layout instead of relying on the original URL');
    assert.equal(snapshot.layout.focusedItem, '', 'mobile capture distinguishes an active tab from the pane that most recently owned focus');
    assert.equal(snapshot.events.length, 2);
    assert.deepStrictEqual(canonical(snapshot.events.map(event => ({
      type: event.type,
      phase: event.phase,
      owner: event.owner || '',
      beforeTop: event.beforeTop ?? null,
      top: event.top ?? null,
      renderGeneration: event.renderGeneration ?? null,
      inputType: event.inputType || '',
    }))), [
      {
        type: 'preview_scroll_trace', phase: 'owned-write', owner: 'preview-render-restore',
        beforeTop: 148, top: 100, renderGeneration: 5, inputType: '',
      },
      {
        type: 'terminal_mobile_input_trace', phase: 'beforeinput', owner: '',
        beforeTop: null, top: null, renderGeneration: null, inputType: 'insertText',
      },
    ]);
    assert.deepStrictEqual(JSON.parse(api.debugMobileCaptureTextForClipboardForTest(snapshot)), canonical(snapshot));
    const source = fs.readFileSync('static_src/js/yomux/84_debug_observation.js', 'utf8');
    const panelSource = fs.readFileSync('static_src/js/yomux/85_debug_panel.js', 'utf8');
    assert.ok(/data-js-debug-mobile-copy/.test(source), 'debug events view exposes one raw mobile-capture copy action');
    assert.ok(/'debug-mobile': \(\) => debugMobileCaptureTextForClipboard\(\)/.test(panelSource), 'the generic copy route keeps the raw JSON owner');
    assert.ok(/closest\('\[data-copy-feedback-key\]'\)/.test(panelSource), 'all debug copy buttons share one delegated handler');
  });

  for (const input of ['touch', 'wheel', 'keyboard', 'scrollbar']) {
    test(`embedded Preview ${input} cancels its inner restore before geometry moves`, () => {
      const frames = [];
      const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
        requestAnimationFrame(callback) { frames.push(callback); return frames.length; },
      });
      const preview = new TestElement('embedded-owner-preview');
      api.renderEditorPreviewPane(preview, '/repo/input-owner.html', '<p>Input owner</p>');
      const frame = preview.querySelector('.file-editor-html-preview');
      const inner = new TestElement('embedded-owner-scroller');
      const listeners = new Map();
      frame.contentDocument = {URL: 'about:srcdoc', querySelectorAll: () => [], scrollingElement: inner, documentElement: inner,
        dispatchEvent(event) {
          for (const listener of listeners.get(event.type) || []) listener(event);
          return true;
        },
        addEventListener(type, listener) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(listener);
        },
        removeEventListener(type, listener) {
          listeners.set(type, (listeners.get(type) || []).filter(callback => callback !== listener));
        },
      };
      frame.listeners.get('load')[0]();
      frames.length = 0;
      api.restoreElementScrollPositionForTest(inner, 400, 0);
      let top = inner.scrollTop;
      let writes = 0;
      Object.defineProperty(inner, 'scrollTop', {get() { return top; }, set(value) { writes += 1; top = value; }});
      const send = (type, event) => listeners.get(type).forEach(listener => listener({target: inner, ...event, type}));
      if (input === 'touch') {
        send('touchstart', {touches: [{identifier: 8, clientX: 20, clientY: 30}]});
        send('touchmove', {touches: [{identifier: 8, clientX: 20, clientY: 42}]});
      } else if (input === 'wheel') send('wheel', {deltaY: 12});
      else if (input === 'keyboard') send('keydown', {key: 'PageDown'});
      else send('pointerdown', {pointerId: 8});
      assert.ok(api.previewScrollUserOwnershipGenerationForTest(preview) > 0, 'input claims the wrapper');
      assert.ok(api.previewScrollUserOwnershipGenerationForTest(inner) > 0, 'input also claims the actual scroller');
      frames.splice(0).forEach(callback => callback());
      assert.equal(writes, 0, 'the pending restore retires before issuing a stale write');
      assert.equal(top, 400, 'no geometry change was needed to cancel restoration');
    });
  }

  test('deferred Preview restore yields when native scroll takes ownership', () => {
    const frames = [];
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      requestAnimationFrame(callback) {
        frames.push(callback);
        return frames.length;
      },
    });
    const preview = new TestElement('preview-scroll-owner');
    preview.className = 'file-editor-preview-pane-panel markdown-body';
    preview.scrollTop = 100;
    preview.scrollLeft = 4;

    api.restoreElementScrollPositionForTest(preview, 100, 4, {
      owner: 'preview-render-restore', previewSurface: 'markdown', renderGeneration: 8,
    });
    assert.equal(frames.length, 1, 'Preview restore schedules one geometry-settling frame');
    preview.scrollTop = 148;
    preview.scrollLeft = 9;
    frames.shift()();

    assert.deepStrictEqual(
      {top: preview.scrollTop, left: preview.scrollLeft},
      {top: 148, left: 9},
      'the deferred restore cannot overwrite coordinates changed by native scrolling',
    );
  });

  test('Preview reflections and layout clamping do not claim user input', () => {
    const api = loadYomux('?debug=1', ['1']);
    const preview = new TestElement('preview-layout-owner');
    preview.className = 'file-editor-preview-pane-panel markdown-body';
    api.installPreviewScrollOwnershipCaptureForTest();
    api.writeOwnedElementScrollForTest(preview, {top: 2745}, 'preview-split-reflection');
    api.dispatchDocumentEventForTest('scroll', {target: preview});
    preview.scrollTop = 1173;
    api.dispatchDocumentEventForTest('scroll', {target: preview});
    assert.equal(api.previewScrollUserOwnershipGenerationForTest(preview), 0, 'neither an owned reflection nor a native layout clamp is user intent');
    assert.equal(api.jsDebugEventsForTest().some(event => event.phase === 'ownership-claimed'), false);
  });

  test('explicit Preview scroll inputs cancel deferred work without requiring geometry changes', () => {
    for (const input of [
      {type: 'wheel', deltaY: 1},
      {type: 'keydown', key: 'PageDown'},
      {type: 'pointerdown', button: 0, pointerType: 'mouse', pointerId: 1},
    ]) {
      const frames = [];
      const api = loadYomux('?debug=1', ['1'], 'http:', 'Linux x86_64', 'admin', {
        requestAnimationFrame(callback) { frames.push(callback); return frames.length; },
      });
      const preview = new TestElement(`preview-${input.type}-owner`);
      preview.className = 'file-editor-preview-pane-panel markdown-body';
      preview.clientHeight = 100;
      preview.scrollHeight = 1000;
      api.restoreElementScrollPositionForTest(preview, 100, 0, {previewSurface: 'markdown'});
      api.installPreviewScrollOwnershipCaptureForTest();
      api.clearJsDebugEventsForTest();
      api.dispatchDocumentEventForTest(input.type, {...input, target: preview});
      frames.shift()();
      assert.equal(api.previewScrollUserOwnershipGenerationForTest(preview), 1, input.type);
      assert.equal(api.jsDebugEventsForTest().some(event => event.phase === 'owned-write'), false, `${input.type} cancels the older write`);
      api.expirePreviewScrollOwnershipForTest();
      api.dispatchDocumentEventForTest('scroll', {target: preview});
      assert.equal(api.previewScrollUserOwnershipGenerationForTest(preview), 1, 'a later bare scroll cannot revive expired input');
    }
  });

  test('content clicks and editing keys do not claim Preview scrolling', () => {
    const api = loadYomux('', ['1']);
    const preview = new TestElement('preview-nonscroll-input');
    preview.className = 'file-editor-preview-pane-panel markdown-body';
    preview.clientHeight = 100;
    preview.scrollHeight = 1000;
    const summary = new TestElement('', 'SUMMARY');
    preview.append(summary);
    api.installPreviewScrollOwnershipCaptureForTest();
    api.dispatchDocumentEventForTest('pointerdown', {type: 'pointerdown', target: summary, button: 0});
    for (const tag of ['SUMMARY', 'BUTTON', 'A']) {
      const control = new TestElement('', tag);
      preview.append(control);
      api.dispatchDocumentEventForTest('keydown', {type: 'keydown', target: control, key: ' '});
    }
    api.dispatchDocumentEventForTest('wheel', {type: 'wheel', target: preview, ctrlKey: true, deltaY: 1});
    api.dispatchDocumentEventForTest('keydown', {type: 'keydown', target: preview, key: 'Enter'});
    api.dispatchDocumentEventForTest('keydown', {type: 'keydown', target: preview, key: 'PageDown', defaultPrevented: true});
    preview.isContentEditable = true;
    api.dispatchDocumentEventForTest('keydown', {type: 'keydown', target: preview, key: 'ArrowDown'});
    assert.equal(api.previewScrollUserOwnershipGenerationForTest(preview), 0);
  });

  test('Preview input retirement is scoped to the owning document', () => {
    const api = loadYomux('?debug=1', ['1']);
    const makeDocument = () => {
      const inputs = new Map();
      const lifecycle = new Map();
      return {inputs, lifecycle, addEventListener(type, listener) { inputs.set(type, listener); },
        defaultView: {addEventListener(type, listener) { lifecycle.set(type, listener); }}};
    };
    const first = makeDocument();
    const embedded = makeDocument();
    const preview = new TestElement('preview-pointer-retirement');
    preview.className = 'file-editor-preview-pane-panel markdown-body';
    preview.clientHeight = 100;
    preview.scrollHeight = 1000;
    const container = new TestElement('embedded-preview-retirement');
    const scroller = new TestElement('embedded-native-retirement');
    preview.ownerDocument = first;
    container.ownerDocument = first;
    scroller.ownerDocument = embedded;
    api.bindPreviewScrollOwnershipCaptureForTest(first, () => ({element: preview, traceElement: preview}));
    api.bindPreviewScrollOwnershipCaptureForTest(embedded, () => ({element: container, traceElement: scroller}));
    first.inputs.get('pointerdown')({type: 'pointerdown', target: preview, button: 0, pointerId: 3});
    embedded.inputs.get('wheel')({type: 'wheel', target: scroller, deltaY: 1});
    assert.equal(api.previewScrollUserOwnershipGenerationForTest(container), 1);
    assert.equal(api.previewScrollUserOwnershipGenerationForTest(scroller), 1, 'embedded input claims both shared owners');
    embedded.inputs.get('pointerup')({type: 'pointerup', pointerId: 3});
    embedded.inputs.get('touchend')({type: 'touchend', changedTouches: [{identifier: 42}]});
    first.inputs.get('touchend')({type: 'touchend', changedTouches: [{identifier: 42}]});
    assert.equal(api.previewScrollUserOwnsElementNowForTest(preview), true, 'another document cannot retire this pointer');
    embedded.lifecycle.get('blur')();
    assert.equal(api.previewScrollUserOwnsElementNowForTest(container), false);
    assert.equal(api.previewScrollUserOwnsElementNowForTest(scroller), false);
    assert.equal(api.previewScrollUserOwnsElementNowForTest(preview), true, 'another document keeps its active pointer owner');
    first.inputs.get('lostpointercapture')({type: 'lostpointercapture', pointerId: 3});
    assert.equal(api.activeElementScrollInputCountForTest(), 0, 'lost capture releases the shared strong input record');
    embedded.inputs.get('pointerdown')({type: 'pointerdown', target: scroller, button: 0, pointerId: 4});
    assert.equal(api.activeElementScrollInputCountForTest(), 1);
    embedded.inputs.get('pointerup')({type: 'pointerup', pointerId: 4});
    assert.equal(api.activeElementScrollInputCountForTest(), 0, 'embedded release retires the shared input owner');
    embedded.inputs.get('pointerdown')({type: 'pointerdown', target: scroller, button: 0, pointerId: 5});
    embedded.lifecycle.get('pagehide')();
    assert.equal(api.activeElementScrollInputCountForTest(), 0, 'frame disposal releases the shared input owner');
    first.lifecycle.get('pagehide')();
    assert.equal(api.previewScrollUserOwnsElementNowForTest(preview), false, 'lost pointer release cannot hold passive work after pagehide');
    first.inputs.get('touchstart')({target: preview, touches: [{identifier: 9, clientX: 0, clientY: 0}]});
    const beforeTouch = api.previewScrollUserOwnershipGenerationForTest(preview);
    first.inputs.get('touchmove')({target: preview, touches: [{identifier: 42, clientX: 0, clientY: 20}]});
    assert.equal(api.previewScrollUserOwnershipGenerationForTest(preview), beforeTouch, 'another finger cannot claim this gesture');
    first.inputs.get('touchmove')({target: preview, touches: [{identifier: 9, clientX: 0, clientY: 20}]});
    assert.equal(api.previewScrollUserOwnershipGenerationForTest(preview), beforeTouch + 1);
    api.clearJsDebugEventsForTest();
    first.inputs.get('touchend')({type: 'touchend', changedTouches: [{identifier: 42}]});
    assert.equal(api.jsDebugEventsForTest().some(event => event.phase === 'touchend'), false, 'another finger cannot end this gesture');
    first.inputs.get('touchend')({type: 'touchend', changedTouches: [{identifier: 9}]});
    assert.equal(api.jsDebugEventsForTest().some(event => event.phase === 'touchend'), true);
  });

  test('a native vertical Preview gesture invalidates deferred writes before geometry moves', () => {
    const frames = [];
    const api = loadYomux('?debug=1', ['1'], 'http:', 'Linux x86_64', 'admin', {
      requestAnimationFrame(callback) {
        frames.push(callback);
        return frames.length;
      },
    });
    const preview = new TestElement('preview-touch-owner');
    preview.className = 'file-editor-preview-pane-panel markdown-body';
    preview.scrollTop = 100;
    preview.scrollLeft = 4;
    api.restoreElementScrollPositionForTest(preview, 100, 4, {
      owner: 'preview-render-restore', previewSurface: 'markdown', renderGeneration: 11,
    });
    api.installPreviewScrollOwnershipCaptureForTest();
    const touchstart = event => api.dispatchDocumentEventForTest('touchstart', event);
    const touchmove = event => api.dispatchDocumentEventForTest('touchmove', event);
    touchstart({
      target: preview,
      touches: [{identifier: 7, clientX: 20, clientY: 30}],
    });
    touchmove({
      target: preview,
      touches: [{identifier: 7, clientX: 21, clientY: 42}],
    });
    assert.ok(
      api.jsDebugEventsForTest().some(event => event.type === 'preview_scroll_trace' && event.phase === 'ownership-claimed'),
      'the real touch listener claims a vertical gesture before the deferred frame',
    );
    api.clearJsDebugEventsForTest();
    frames.shift()();
    assert.equal(
      api.jsDebugEventsForTest().some(event => event.type === 'preview_scroll_trace' && event.phase === 'owned-write'),
      false,
      'gesture generation blocks the stale frame even before scrollTop changes',
    );
  });

  test('a native Preview scroll claims ownership before touch slop is crossed', () => {
    const frames = [];
    const api = loadYomux('?debug=1', ['1'], 'http:', 'Linux x86_64', 'admin', {
      requestAnimationFrame(callback) {
        frames.push(callback);
        return frames.length;
      },
    });
    const preview = new TestElement('preview-native-scroll-owner');
    preview.className = 'file-editor-preview-pane-panel markdown-body';
    preview.scrollTop = 100;
    api.restoreElementScrollPositionForTest(preview, 100, 0, {
      owner: 'preview-render-restore', previewSurface: 'markdown', renderGeneration: 13,
    });
    api.installPreviewScrollOwnershipCaptureForTest();
    api.dispatchDocumentEventForTest('touchstart', {
      target: preview,
      touches: [{identifier: 12, clientX: 20, clientY: 30}],
    });
    preview.scrollTop = 101;
    api.documentListenersForTest('scroll').at(-1)({target: preview});
    frames.shift()();

    assert.equal(preview.scrollTop, 101, 'the native one-pixel movement cancels the stale restore');
    assert.ok(
      api.jsDebugEventsForTest().some(event => (
        event.type === 'preview_scroll_trace'
        && event.phase === 'ownership-claimed'
        && event.claimSource === 'native-scroll'
      )),
      'the native scroll boundary names the short-gesture claim',
    );
  });

  test('a passive Preview restore scheduled after touch ownership cannot adopt the gesture', () => {
    const frames = [];
    const api = loadYomux('?debug=1', ['1'], 'http:', 'Linux x86_64', 'admin', {
      requestAnimationFrame(callback) {
        frames.push(callback);
        return frames.length;
      },
    });
    const preview = new TestElement('preview-touch-already-owned');
    preview.className = 'file-editor-preview-pane-panel markdown-body';
    preview.scrollTop = 148;
    preview.scrollLeft = 9;
    api.installPreviewScrollOwnershipCaptureForTest();
    const touchstart = event => api.dispatchDocumentEventForTest('touchstart', event);
    const touchmove = event => api.dispatchDocumentEventForTest('touchmove', event);
    touchstart({target: preview, touches: [{identifier: 10, clientX: 20, clientY: 30}]});
    touchmove({target: preview, touches: [{identifier: 10, clientX: 20, clientY: 42}]});

    api.restoreElementScrollPositionForTest(preview, 100, 4, {
      owner: 'preview-render-restore', previewSurface: 'markdown', renderGeneration: 12,
    });
    assert.deepStrictEqual(
      {top: preview.scrollTop, left: preview.scrollLeft},
      {top: 148, left: 9},
      'a restore created after ownership was claimed cannot perform even its first stale write',
    );
    frames.shift()();
    assert.deepStrictEqual(
      {top: preview.scrollTop, left: preview.scrollLeft},
      {top: 148, left: 9},
      'the same superseded owner also blocks the later frame',
    );
  });

  test('a passive Preview rerender waits until touch ownership settles', () => {
    const timers = [];
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, delay) {
        timers.push({callback, delay: Number(delay)});
        return timers.length;
      },
    });
    const preview = new TestElement('preview-render-touch-owned');
    preview.className = 'file-editor-preview-pane-panel markdown-body';
    api.renderEditorPreviewPane(preview, '/repo/touch-owned.md', '# Before');
    const renderedChild = preview.children[0];
    api.installPreviewScrollOwnershipCaptureForTest();
    api.dispatchDocumentEventForTest('touchstart', {
      target: preview,
      touches: [{identifier: 11, clientX: 20, clientY: 30}],
    });
    api.dispatchDocumentEventForTest('touchmove', {
      target: preview,
      touches: [{identifier: 11, clientX: 20, clientY: 42}],
    });

    assert.equal(api.renderEditorPreviewPane(preview, '/repo/touch-owned.md', '# After'), false);
    assert.equal(preview.children[0], renderedChild, 'an async content refresh cannot replace Preview beneath the active finger');
    assert.equal(timers.filter(timer => timer.delay === 100).length, 1, 'the latest Preview render is coalesced behind one ownership retry');
  });

  test('the shared Preview redraw wrapper defers all redraw side effects during native touch ownership', () => {
    const timers = [];
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, delay) {
        timers.push({callback, delay: Number(delay)});
        return timers.length;
      },
    });
    const host = new TestElement('preview-redraw-host');
    const preview = new TestElement('preview-redraw-owner');
    preview.className = 'file-editor-preview-pane-panel markdown-body';
    host.appendChild(preview);
    api.renderEditorPreviewPane(preview, '/repo/redraw.md', '# Before');
    const renderedChild = preview.firstElementChild;
    api.installPreviewScrollOwnershipCaptureForTest();
    api.dispatchDocumentEventForTest('touchstart', {
      target: preview,
      touches: [{identifier: 31, clientX: 20, clientY: 30}],
    });
    api.dispatchDocumentEventForTest('touchmove', {
      target: preview,
      touches: [{identifier: 31, clientX: 20, clientY: 44}],
    });
    preview.scrollTop = 260;

    assert.equal(api.renderFileEditorPreviewSurfaceForTest(host, preview, '/repo/redraw.md', '# After'), false);
    assert.equal(preview.firstElementChild, renderedChild, 'the wrapper cannot refresh Find or replace Preview beneath the finger');
    assert.equal(preview.scrollTop, 260, 'the wrapper preserves the user-owned position');
    assert.equal(timers.filter(timer => timer.delay === 100).length, 1, 'the wrapper owns one deferred redraw');
  });

  await testAsync('Mermaid completion waits for native Preview touch ownership', async () => {
    const timers = new Map();
    let nextTimer = 1;
    let resolveRender;
    let renderStarted;
    const renderStartedPromise = new Promise(resolve => { renderStarted = resolve; });
    const renderPromise = new Promise(resolve => { resolveRender = resolve; });
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, delay) {
        const timer = nextTimer++;
        timers.set(timer, {callback, delay: Number(delay)});
        return timer;
      },
      clearTimeout(timer) { timers.delete(timer); },
    });
    api.setMermaidApiForTest({
      initialize() {},
      render() {
        renderStarted();
        return renderPromise;
      },
    });
    const preview = new TestElement('mermaid-preview-owner');
    preview.className = 'file-editor-preview-pane-panel markdown-body';
    const host = new TestElement('mermaid-host');
    host.className = 'mermaid-preview-host';
    preview.appendChild(host);
    const completion = api.renderMermaidSourceIntoForTest(host, 'graph TD; A-->B', {
      path: '/repo/graph.mmd',
      isCurrent: () => preview.contains(host),
    });
    await renderStartedPromise;
    const loading = host.firstElementChild;
    api.installPreviewScrollOwnershipCaptureForTest();
    api.dispatchDocumentEventForTest('touchstart', {
      target: preview,
      touches: [{identifier: 21, clientX: 20, clientY: 30}],
    });
    preview.scrollTop = 1;
    api.documentListenersForTest('scroll').at(-1)({target: preview});
    resolveRender({svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>A</text></svg>'});
    await flushAsyncWork();
    await flushAsyncWork();

    assert.equal(host.firstElementChild, loading, 'Mermaid success cannot replace its loading node beneath the active finger');
    const held = Array.from(timers.values()).filter(timer => timer.delay === 100);
    assert.equal(held.length, 1, 'Mermaid completion owns one shared Preview retry');
    api.expirePreviewScrollOwnershipForTest();
    held[0].callback();
    assert.equal(await completion, true);
    assert.ok(host.classList.contains('file-editor-preview-zoom-shell'), 'the deferred Mermaid completion applies after touch ownership ends');
  });

  await testAsync('embedded Mermaid completions keep independent deferred-work owners', async () => {
    const timers = [];
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, delay) {
        timers.push({callback, delay: Number(delay)});
        return timers.length;
      },
    });
    const preview = new TestElement('embedded-mermaid-owner');
    preview.className = 'file-editor-preview-pane-panel markdown-body';
    const firstHost = new TestElement('first-mermaid-host');
    const secondHost = new TestElement('second-mermaid-host');
    preview.append(firstHost, secondHost);
    api.installPreviewScrollOwnershipCaptureForTest();
    api.dispatchDocumentEventForTest('touchstart', {
      target: preview,
      touches: [{identifier: 23, clientX: 20, clientY: 30}],
    });
    preview.scrollTop = 1;
    api.documentListenersForTest('scroll').at(-1)({target: preview});
    const applied = [];
    const staleFirst = api.schedulePreviewDeferredWorkAfterUserScrollForTest(firstHost, 'mermaid-completion', () => applied.push('stale-first'));
    const first = api.schedulePreviewDeferredWorkAfterUserScrollForTest(firstHost, 'mermaid-completion', () => applied.push('first'));
    const second = api.schedulePreviewDeferredWorkAfterUserScrollForTest(secondHost, 'mermaid-completion', () => applied.push('second'));

    const held = timers.filter(timer => timer.delay === 100);
    assert.equal(held.length, 2, 'separate embedded Mermaid hosts do not coalesce each other');
    assert.equal(first, staleFirst, 'the same Mermaid host coalesces to its latest completion');
    api.expirePreviewScrollOwnershipForTest();
    held.forEach(timer => timer.callback());
    await Promise.all([first, second]);
    assert.deepStrictEqual(applied, ['first', 'second']);
  });

  await testAsync('Mermaid SVG cache retries rejected renders and reuses completed SVG', async () => {
    let renderCalls = 0;
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin');
    api.setMermaidApiForTest({
      initialize() {},
      render() {
        renderCalls += 1;
        if (renderCalls === 1) return Promise.reject(new Error('transient Mermaid failure'));
        return {svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>cached</text></svg>'};
      },
    });
    const source = 'graph TD; RetryA-->RetryB';
    const failedHost = new TestElement('mermaid-rejected-first');
    const retryHost = new TestElement('mermaid-rejected-retry');
    const cachedHost = new TestElement('mermaid-cached-retry');
    assert.equal(await api.renderMermaidSourceIntoForTest(failedHost, source), false);
    assert.equal(await api.renderMermaidSourceIntoForTest(retryHost, source), true);
    assert.equal(await api.renderMermaidSourceIntoForTest(cachedHost, source), true);
    assert.equal(renderCalls, 2, 'a rejected render is removed and completed SVG is cached');
  });

  await testAsync('Mermaid SVG cache coalesces concurrent identical renders', async () => {
    let renderCalls = 0;
    let resolveRenderStarted;
    let resolveRenderResult;
    const renderStarted = new Promise(resolve => { resolveRenderStarted = resolve; });
    const renderResult = new Promise(resolve => { resolveRenderResult = resolve; });
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin');
    api.setMermaidApiForTest({
      initialize() {},
      render() {
        renderCalls += 1;
        resolveRenderStarted();
        return renderResult;
      },
    });
    const firstHost = new TestElement('mermaid-concurrent-first');
    const secondHost = new TestElement('mermaid-concurrent-second');
    const first = api.renderMermaidSourceIntoForTest(firstHost, 'graph TD; SameA-->SameB');
    const second = api.renderMermaidSourceIntoForTest(secondHost, 'graph TD; SameA-->SameB');

    await renderStarted;
    assert.equal(renderCalls, 1, 'identical concurrent Mermaid renders share one in-flight promise');
    resolveRenderResult({svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>concurrent</text></svg>'});
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.ok(firstHost.querySelector('.mermaid-preview-image'));
    assert.ok(secondHost.querySelector('.mermaid-preview-image'));
  });

  await testAsync('raw image failure fallback waits for native Preview touch ownership', async () => {
    const timers = new Map();
    let nextTimer = 1;
    let resolveFetch;
    const fetchPromise = new Promise(resolve => { resolveFetch = resolve; });
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, delay) {
        const timer = nextTimer++;
        timers.set(timer, {callback, delay: Number(delay)});
        return timer;
      },
      clearTimeout(timer) { timers.delete(timer); },
    });
    api.setFetchForTest(() => fetchPromise);
    const preview = new TestElement('raw-image-preview-owner');
    preview.className = 'file-editor-preview-pane-panel image-preview-body';
    api.renderRawImagePreviewIntoForTest(preview, '/repo/missing.png', {size: 512, mtime_ns: 7});
    const renderedSurface = preview.firstElementChild;
    const completion = preview._previewAsync;
    api.installPreviewScrollOwnershipCaptureForTest();
    api.dispatchDocumentEventForTest('touchstart', {
      target: preview,
      touches: [{identifier: 22, clientX: 20, clientY: 30}],
    });
    preview.scrollTop = 1;
    api.documentListenersForTest('scroll').at(-1)({target: preview});
    resolveFetch(jsonResponse({error: 'missing'}, 404));
    await flushAsyncWork();
    await flushAsyncWork();

    assert.equal(preview.firstElementChild, renderedSurface, 'raw-media failure cannot replace Preview beneath the active finger');
    const held = Array.from(timers.values()).filter(timer => timer.delay === 100);
    assert.equal(held.length, 1, 'raw-media failure owns one shared Preview retry');
    let trackedAsyncSettled = false;
    preview._previewAsync.then(() => { trackedAsyncSettled = true; });
    await flushAsyncWork();
    assert.equal(trackedAsyncSettled, false, '_previewAsync remains pending while the fallback is held');
    api.expirePreviewScrollOwnershipForTest();
    held[0].callback();
    await completion;
    await preview._previewAsync;
    assert.equal(trackedAsyncSettled, true, '_previewAsync settles after the deferred fallback applies');
    assert.ok(preview.querySelector('.file-editor-preview-fallback'), 'the deferred raw-media fallback applies after touch ownership ends');
  });

  await testAsync('direct image-pane failure keeps its zoom surface through native touch ownership', async () => {
    const timers = new Map();
    let nextTimer = 1;
    let resolveFetch;
    const fetchPromise = new Promise(resolve => { resolveFetch = resolve; });
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, delay) {
        const timer = nextTimer++;
        timers.set(timer, {callback, delay: Number(delay)});
        return timer;
      },
      clearTimeout(timer) { timers.delete(timer); },
    });
    api.setFetchForTest(() => fetchPromise);
    const imagePane = new TestElement('direct-image-pane-owner');
    imagePane.className = 'file-editor-image-panel';
    api.renderFileEditorImagePaneForTest(imagePane, '/repo/missing.png', {size: 512, mtime_ns: 7}, () => {});
    const renderedSurface = imagePane.firstElementChild;
    const viewport = imagePane.querySelector('.file-editor-preview-zoom-viewport');
    api.installPreviewScrollOwnershipCaptureForTest();
    api.dispatchDocumentEventForTest('touchstart', {
      target: viewport,
      touches: [{identifier: 33, clientX: 20, clientY: 30}],
    });
    api.dispatchDocumentEventForTest('touchmove', {
      target: viewport,
      touches: [{identifier: 33, clientX: 20, clientY: 44}],
    });
    resolveFetch(jsonResponse({error: 'missing'}, 404));
    await flushAsyncWork();
    await flushAsyncWork();

    assert.equal(imagePane.firstElementChild, renderedSurface, 'late failure cannot remove the user-owned zoom viewport');
    const held = Array.from(timers.values()).filter(timer => timer.delay === 100);
    assert.equal(held.length, 1, 'direct image failure reuses the shared Preview deferred-work owner');
    api.expirePreviewScrollOwnershipForTest();
    held[0].callback();
    await imagePane._previewAsync;
    assert.ok(imagePane.querySelector('.file-editor-empty-state'), 'the fallback applies after touch ownership ends');
  });

  test('every repeated Preview restore yields after live coordinates change', () => {
    const frames = [];
    const timers = [];
    let captureTimers = false;
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      requestAnimationFrame(callback) {
        frames.push(callback);
        return frames.length;
      },
      setTimeout(callback, delay) {
        if (captureTimers && Number(delay) === 0) timers.push(callback);
        return timers.length || 1;
      },
    });
    captureTimers = true;
    const panel = new TestElement('preview-panel');
    const preview = new TestElement('preview-scroll-container');
    preview.className = 'file-editor-preview-pane-panel markdown-body';
    preview.clientWidth = 320;
    preview.clientHeight = 240;
    panel.appendChild(preview);

    const hiddenSibling = new TestElement('hidden-summary');
    hiddenSibling.className = 'summary-preview';
    Object.defineProperty(hiddenSibling, 'scrollTop', {get() {throw new Error('unrelated hidden scroll surface was measured');}});
    panel.appendChild(hiddenSibling);

    api.restorePaneElementScrollStateForTest(panel, {
      scrollContainers: [{key: 'id:preview-scroll-container', scrollTop: 80, scrollLeft: 2}],
    });
    assert.deepStrictEqual({top: preview.scrollTop, left: preview.scrollLeft}, {top: 80, left: 2});
    preview.scrollTop = 133;
    preview.scrollLeft = 6;
    while (frames.length) frames.shift()();
    while (timers.length) timers.shift()();
    assert.deepStrictEqual(
      {top: preview.scrollTop, left: preview.scrollLeft},
      {top: 133, left: 6},
      'rAF, nested-rAF, and timeout restores all surrender together',
    );
  });

  test('deferred Preview zoom yields when native scroll takes ownership', () => {
    const frames = [];
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      requestAnimationFrame(callback) {
        frames.push(callback);
        return frames.length;
      },
    });
    const shell = new TestElement('preview-zoom-shell');
    const viewport = new TestElement('preview-zoom-viewport');
    const content = new TestElement('preview-zoom-content');
    viewport.className = 'file-editor-preview-zoom-viewport';
    viewport.clientWidth = 320;
    viewport.clientHeight = 240;
    viewport.scrollWidth = 900;
    viewport.scrollHeight = 700;
    viewport.scrollTop = 40;
    viewport.scrollLeft = 8;
    content.naturalWidth = 800;
    content.naturalHeight = 600;
    shell._previewZoomState = {mode: 'fit', scale: 1};
    shell.appendChild(viewport);

    api.applyPreviewZoomSurfaceForTest(shell, content, {zoomKey: 'image'});
    assert.equal(frames.length, 1, 'zoom hydration schedules one positioning frame');
    viewport.scrollTop = 96;
    viewport.scrollLeft = 12;
    frames.shift()();
    assert.deepStrictEqual(
      {top: viewport.scrollTop, left: viewport.scrollLeft},
      {top: 96, left: 12},
      'deferred fit positioning cannot overwrite native movement',
    );

    viewport.scrollTop = 55;
    viewport.scrollLeft = 5;
    api.applyPreviewZoomSurfaceForTest(shell, content, {zoomKey: 'image'});
    api.applyPreviewZoomSurfaceForTest(shell, content, {zoomKey: 'image'});
    assert.equal(frames.length, 2, 'two zoom applications expose both scheduled generations');
    frames.shift()();
    assert.deepStrictEqual(
      {top: viewport.scrollTop, left: viewport.scrollLeft},
      {top: 55, left: 5},
      'an older zoom generation cannot apply after a newer one is scheduled',
    );
    frames.shift()();
    assert.deepStrictEqual(
      {top: viewport.scrollTop, left: viewport.scrollLeft},
      {top: 0, left: 0},
      'the newest unchanged fit generation still applies its requested position',
    );
  });

  test('Preview zoom hydration keeps its pre-gesture owner through delayed fit work', () => {
    const frames = [];
    const api = loadYomux('?debug=1', ['1'], 'http:', 'Linux x86_64', 'admin', {
      requestAnimationFrame(callback) {
        frames.push(callback);
        return frames.length;
      },
    });
    const shell = new TestElement('preview-hydration-shell');
    const toolbar = new TestElement('preview-hydration-toolbar');
    const viewport = new TestElement('preview-hydration-viewport');
    const content = new TestElement('preview-hydration-content');
    toolbar.className = 'file-editor-preview-zoom-toolbar';
    viewport.className = 'file-editor-preview-zoom-viewport';
    viewport.clientWidth = 320;
    viewport.clientHeight = 240;
    viewport.scrollWidth = 900;
    viewport.scrollHeight = 700;
    viewport.scrollTop = 40;
    viewport.scrollLeft = 8;
    content.naturalWidth = 800;
    content.naturalHeight = 600;
    shell._previewZoomState = {mode: 'fit', scale: 1};
    shell.appendChild(toolbar);
    shell.appendChild(viewport);

    assert.equal(api.hydratePreviewZoomSurfaceForTest(shell, content, {zoomKey: 'image'}), true);
    api.installPreviewScrollOwnershipCaptureForTest();
    const touchstart = event => api.dispatchDocumentEventForTest('touchstart', event);
    const touchmove = event => api.dispatchDocumentEventForTest('touchmove', event);
    touchstart({target: viewport, touches: [{identifier: 9, clientX: 20, clientY: 30}]});
    touchmove({target: viewport, touches: [{identifier: 9, clientX: 20, clientY: 42}]});
    viewport.scrollTop = 96;
    viewport.scrollLeft = 12;

    assert.equal(frames.length, 1, 'hydration schedules its initial apply before the gesture');
    frames.shift()();
    assert.equal(frames.length, 0, 'the delayed apply cannot schedule a fit-write frame after the gesture claims geometry');
    assert.deepStrictEqual(
      {top: viewport.scrollTop, left: viewport.scrollLeft},
      {top: 96, left: 12},
      'load/resize hydration cannot adopt an already-claimed gesture and reset it to fit',
    );

    assert.equal(api.applyPreviewZoomSurfaceForTest(shell, content, {zoomKey: 'image'}), false);
    assert.equal(frames.length, 0, 'later passive refits cannot schedule geometry or coordinate writes');
    assert.deepStrictEqual(
      {top: viewport.scrollTop, left: viewport.scrollLeft},
      {top: 96, left: 12},
      'later passive refits keep yielding through the same hydration lifecycle',
    );

    api.applyPreviewZoomSurfaceForTest(shell, content, {zoomKey: 'image'}, {userInitiated: true});
    frames.shift()();
    assert.deepStrictEqual(
      {top: viewport.scrollTop, left: viewport.scrollLeft},
      {top: 0, left: 0},
      'an explicit zoom action starts a fresh owner and may move to the requested fit position',
    );
  });

  test('a new post-gesture resize gets a fresh passive Preview zoom owner', () => {
    const frames = [];
    const observers = [];
    class TestResizeObserver {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe() {}
      disconnect() {}
    }
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      ResizeObserver: TestResizeObserver,
      requestAnimationFrame(callback) {
        frames.push(callback);
        return frames.length;
      },
    });
    const shell = new TestElement('preview-resize-shell');
    const toolbar = new TestElement('preview-resize-toolbar');
    const viewport = new TestElement('preview-resize-viewport');
    const stage = new TestElement('preview-resize-stage');
    const content = new TestElement('preview-resize-content');
    toolbar.className = 'file-editor-preview-zoom-toolbar';
    viewport.className = 'file-editor-preview-zoom-viewport';
    stage.className = 'file-editor-preview-zoom-stage';
    content.className = 'file-editor-preview-zoom-content';
    viewport.clientWidth = 320;
    viewport.clientHeight = 240;
    content.naturalWidth = 800;
    content.naturalHeight = 600;
    shell._previewZoomState = {mode: 'fit', scale: 1};
    shell.append(toolbar, viewport);
    viewport.appendChild(stage);
    stage.appendChild(content);

    assert.equal(api.hydratePreviewZoomSurfaceForTest(shell, content, {zoomKey: 'image'}), true);
    api.installPreviewScrollOwnershipCaptureForTest();
    api.dispatchDocumentEventForTest('touchstart', {
      target: viewport,
      touches: [{identifier: 32, clientX: 20, clientY: 30}],
    });
    api.dispatchDocumentEventForTest('touchmove', {
      target: viewport,
      touches: [{identifier: 32, clientX: 20, clientY: 44}],
    });
    frames.shift()();
    assert.equal(frames.length, 0, 'the pre-gesture apply yields without queuing a positioning write');

    api.expirePreviewScrollOwnershipForTest();
    viewport.clientWidth = 640;
    viewport.clientHeight = 480;
    observers[0].callback();
    frames.shift()();
    assert.equal(frames.length, 1, 'the post-gesture resize captures a new owner and schedules fit positioning');
    frames.shift()();
    assert.equal(content.style.width, '608px', 'the new viewport geometry converges without a manual zoom click');
    assert.equal(content.style.height, '456px');
  });

  test('Preview zoom fit cannot mutate geometry after native touch claims the surface', () => {
    const frames = [];
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      requestAnimationFrame(callback) {
        frames.push(callback);
        return frames.length;
      },
    });
    const shell = new TestElement('preview-geometry-shell');
    const viewport = new TestElement('preview-geometry-viewport');
    const stage = new TestElement('preview-geometry-stage');
    const content = new TestElement('preview-geometry-content');
    viewport.className = 'file-editor-preview-zoom-viewport';
    stage.className = 'file-editor-preview-zoom-stage';
    viewport.clientWidth = 320;
    viewport.clientHeight = 240;
    viewport.scrollWidth = 900;
    viewport.scrollHeight = 700;
    viewport.scrollTop = 40;
    content.naturalWidth = 800;
    content.naturalHeight = 600;
    content.style.width = '800px';
    content.style.height = '600px';
    stage.style.width = '900px';
    stage.style.height = '700px';
    shell._previewZoomState = {mode: 'fit', scale: 1};
    shell.appendChild(viewport);
    viewport.appendChild(stage);
    stage.appendChild(content);

    api.installPreviewScrollOwnershipCaptureForTest();
    const touchstart = event => api.dispatchDocumentEventForTest('touchstart', event);
    const touchmove = event => api.dispatchDocumentEventForTest('touchmove', event);
    touchstart({target: viewport, touches: [{identifier: 4, clientX: 20, clientY: 30}]});
    touchmove({target: viewport, touches: [{identifier: 4, clientX: 20, clientY: 45}]});

    assert.equal(api.applyPreviewZoomSurfaceForTest(shell, content, {zoomKey: 'image'}), false);
    assert.deepStrictEqual(canonical({
      contentWidth: content.style.width,
      contentHeight: content.style.height,
      stageWidth: stage.style.width,
      stageHeight: stage.style.height,
      frameCount: frames.length,
    }), {
      contentWidth: '800px', contentHeight: '600px', stageWidth: '900px', stageHeight: '700px', frameCount: 0,
    }, 'claimed touch ownership freezes fit geometry as well as scroll coordinates');
  });

  test('rehydrating a Preview zoom surface invalidates its already queued apply frame', () => {
    const frames = [];
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      requestAnimationFrame(callback) {
        frames.push(callback);
        return frames.length;
      },
    });
    const shell = new TestElement('preview-rehydrate-shell');
    const toolbar = new TestElement('preview-rehydrate-toolbar');
    const viewport = new TestElement('preview-rehydrate-viewport');
    const content = new TestElement('preview-rehydrate-content');
    toolbar.className = 'file-editor-preview-zoom-toolbar';
    viewport.className = 'file-editor-preview-zoom-viewport';
    viewport.clientWidth = 320;
    viewport.clientHeight = 240;
    viewport.scrollWidth = 900;
    viewport.scrollHeight = 700;
    viewport.scrollTop = 40;
    viewport.scrollLeft = 8;
    content.naturalWidth = 800;
    content.naturalHeight = 600;
    shell._previewZoomState = {mode: 'fit', scale: 1};
    shell.appendChild(toolbar);
    shell.appendChild(viewport);

    assert.equal(api.hydratePreviewZoomSurfaceForTest(shell, content, {zoomKey: 'image'}), true);
    frames.shift()();
    assert.equal(frames.length, 1, 'the first hydration has queued its inner fit write');
    viewport.scrollTop = 96;
    viewport.scrollLeft = 12;
    assert.equal(api.hydratePreviewZoomSurfaceForTest(shell, content, {zoomKey: 'image'}), true);
    frames.shift()();
    assert.deepStrictEqual(
      {top: viewport.scrollTop, left: viewport.scrollLeft},
      {top: 96, left: 12},
      'the disconnected lifecycle invalidates its held inner write before the replacement hydration runs',
    );
  });

  await testAsync('popout snapshot refresh coalesces behind active touch ownership without dropping the latest content', async () => {
    const timers = new Map();
    let nextTimer = 1;
    const setTestTimeout = (callback, delay) => {
      const timer = nextTimer++;
      timers.set(timer, {callback, delay: Number(delay)});
      return timer;
    };
    const clearTestTimeout = timer => { timers.delete(timer); };
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout: setTestTimeout,
      clearTimeout: clearTestTimeout,
    });
    const previewWindow = {
      setTimeout: setTestTimeout,
      clearTimeout: clearTestTimeout,
    };
    const record = {window: previewWindow};
    const applied = [];
    api.beginFilePreviewPopoutScrollInputForTest(record, 'touch');
    const stale = api.scheduleFilePreviewPopoutApplyWhenIdleForTest(record, () => {
      applied.push('stale');
      return true;
    });
    const latest = api.scheduleFilePreviewPopoutApplyWhenIdleForTest(record, () => {
      applied.push('latest');
      return true;
    });
    assert.equal(await stale, false, 'a newer snapshot retires the older held apply');
    assert.deepStrictEqual(applied, [], 'neither snapshot replaces the popout DOM beneath an active touch');
    const heldSnapshotTimers = Array.from(timers.values()).filter(timer => timer.delay === 100);
    assert.equal(heldSnapshotTimers.length, 1, 'the latest snapshot owns one bounded retry');

    api.endFilePreviewPopoutScrollInputForTest(record, 'touch');
    record.popupScrollInputUntil = -1;
    const retry = heldSnapshotTimers[0].callback;
    timers.clear();
    retry();
    assert.equal(await latest, true);
    assert.deepStrictEqual(applied, ['latest'], 'the latest content applies once after touch ownership ends');

    api.beginFilePreviewPopoutScrollInputForTest(record, 'pointer');
    record.popupScrollActiveUntil = -1;
    record.popupScrollInputUntil = -1;
    const afterLostPointerEnd = api.scheduleFilePreviewPopoutApplyWhenIdleForTest(record, () => {
      applied.push('bounded');
      return true;
    });
    assert.equal(await afterLostPointerEnd, true, 'a missing pointer-end event cannot hold snapshot replacement forever');
    assert.deepStrictEqual(applied, ['latest', 'bounded']);
  });

  test('tab popover placement follows the owning tab', () => {
    const api = loadYomux('', ['1']);
    const strip = new TestElement('strip');
    const tab = new TestElement('tab');
    const popover = new TestElement('popover');
    strip.className = 'pane-tabs';
    tab.className = 'pane-tab popover-open';
    tab.dataset.paneTab = '1';
    tab.dataset.popoverHoverState = 'open';
    popover.className = 'session-popover';
    strip.appendChild(tab);
    tab.appendChild(popover);
    api.restorePaneTabPopover(strip, '1');
    assert.equal(api.paneTabPopoverItemToRestore(strip), '1');
    assert.equal(api.bodyChildren().length, 0);
    assert.equal(api.paneTabShouldPreserve(tab), true);
  });

  test('image preview uses delayed shared hover timing', () => {
    const api = loadYomux('', ['1']);
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    const css = fs.readFileSync('static/yomux.css', 'utf8');
    assert.ok(source.includes('Math.max(Number(popoverShowDelayMs)'), 'image previews use the shared hover-open delay');
    assert.equal(source.includes('fileImagePreviewMinShowDelayMs'), false, 'image previews do not keep a separate hover threshold');
    assert.ok(css.includes('--file-image-preview-max-size: 320px'), 'Finder image preview default max size is tokenized');
    assert.ok(/\.file-image-preview-popover[\s\S]*pointer-events:\s*none/.test(css), 'Finder image previews cannot keep themselves hovered over terminals');
    assert.ok(source.includes('function installPreviewZoomSurface'), 'visual previews share one zoom installer');
    assert.ok(source.includes('const previewZoomPolicy = Object.freeze'), 'visual preview zoom limits are owned by one policy object');
    assert.ok(source.includes('const previewZoomActions = Object.freeze'), 'visual preview zoom toolbar actions are owned by one action table');
    assert.ok(/function previewZoomButton[\s\S]*return makeButton\(\{[\s\S]*dataset: \{previewZoomAction: action\.id\}/.test(source), 'visual preview zoom buttons come from the shared button helper');
    assert.ok(source.includes('function previewZoomOptionsForKind'), 'visual preview fit caps come from one renderer options helper');
    assert.ok(/mermaidFull: Object\.freeze\(\{[\s\S]*panDrag: true/.test(source), 'Mermaid preview zoom owns drag pan through renderer defaults');
    assert.equal(source.includes('wheelZoom'), false, 'visual previews leave every wheel gesture to native scrolling');
    assert.equal(source.includes("bind(viewport, 'wheel'"), false, 'visual preview surfaces do not intercept native wheel scrolling');
    assert.ok(/function bindPreviewZoomDragPan[\s\S]*pointerdown[\s\S]*pointermove[\s\S]*writeOwnedElementScroll[\s\S]*preview-zoom-drag-pan/.test(source), 'Mermaid preview drag pan is routed through the shared zoom surface');
    assert.ok(source.includes('function bindPreviewZoomDragPan(shell, viewport, bind, options)'), 'Mermaid drag pan receives the zoom surface identity it records');
    assert.ok(source.includes('bindPreviewZoomDragPan(shell, viewport, bind, resolvedOptions)'), 'zoom hydration passes its resolved surface identity into drag pan');
    assert.ok(source.includes('function previewZoomScopedKey'), 'visual preview zoom state is scoped by surface context');
    assert.ok(source.includes('function svgReadableEdgeColor'), 'Mermaid SVG edges are restyled through one readable color helper');
    assert.ok(source.includes('function svgCssStyleValue'), 'Mermaid SVG color repair reads Mermaid class-based style rules');
    assert.ok(source.includes('function svgApplyReadableLabelStyle'), 'Mermaid SVG labels are restyled through one readable label helper');
    assert.ok(/function installPreviewZoomSurface[\s\S]*viewport\.className = 'file-editor-preview-zoom-viewport'/.test(source), 'visual previews share one scroll viewport');
    assert.ok(/function renderFileEditorImagePane[\s\S]*previewZoomOptionsForKind\('imagePane', \{path\}\)[\s\S]*installPreviewZoomSurface\(imagePane, img, zoomOptions\)/.test(source), 'image-file tabs use the shared zoom surface');
    assert.ok(/async function renderMermaidSourceInto[\s\S]*previewZoomOptionsForKind\(fullPreview \? 'mermaidFull' : 'mermaidInline'/.test(source), 'Mermaid previews use shared renderer zoom policy');
    assert.ok(/function disconnectPreviewZoomSurface\(shell, options = \{\}\)[\s\S]*resetPreviewZoomSurfaceClasses/.test(source), 'visual preview zoom cleanup uses one reset helper');
    assert.ok(/function hydratePreviewZoomSurface[\s\S]*data-preview-zoom-action[\s\S]*setPreviewZoomSurfaceState/.test(source), 'visual preview zoom controls can hydrate existing markup');
    assert.ok(source.includes("renderProseMirrorPreviewMode(panel, item, path, state, parts)"), 'Split Preview keeps its own preview zoom context through the ProseMirror renderer');
    assert.ok(source.includes("hydratePreviewZoomSurfaces(doc.querySelector('[data-preview-root]') || doc)"), 'preview pop-out rehydrates zoom controls after snapshot writes');
    assert.ok(source.includes('.file-preview-popout-window .file-editor-preview-pane-panel.file-editor-preview-zoom-shell'), 'preview pop-out preserves zoom-shell layout');
    assert.equal(source.includes('fileEditorImageModeForPath'), false, 'visual previews do not keep the obsolete imageMode state path');
    assert.ok(/function setFileState[\s\S]*previewZoom[\s\S]*previous\.previewZoom/.test(source), 'visual preview zoom state survives file-state replacement');
    assert.ok(/\.file-editor-preview-zoom-viewport\s*\{[\s\S]*overflow:\s*auto/.test(css), 'visual preview zoom surface owns a scrollable viewport');
    assert.ok(source.includes('capturePaneViewState(item, panel)'), 'file-editor renders use the shared pane viewport capture before pane/tab renders');
    assert.ok(source.includes('restoreFileEditorPanelViewState(item, panel)'), 'CodeMirror editor viewport is restored after pane/tab renders');
    assert.ok(/function renderFileEditorPanelShouldCaptureViewState\(options = \{\}\)[\s\S]*return options\.captureViewState !== false/.test(source), 'file editor render has one shared view-state capture gate');
    assert.ok(/function renderFileEditorPanel\(panel, item, options = \{\}\)[\s\S]*if \(renderFileEditorPanelShouldCaptureViewState\(options\)\) capturePaneViewState\(item, panel\)/.test(source), 'file editor render capture is routed through the shared pane capture gate');
    assert.ok(source.includes('refreshOpenEditorThemePanels'), 'global/editor theme changes update already-open CodeMirror panels');
    assert.ok(source.includes('function reconfigureCodeMirrorPanelTheme'), 'open CodeMirror panels reconfigure their theme compartment');
    assert.ok(source.includes('&& api?.Compartment'), 'CodeMirror API validation requires Compartment for in-place theme updates');
    assert.equal(source.includes("panel?._cmPlainFallback ? [codeMirrorThemeExtension(api)]"), false, 'plain CodeMirror fallback theme toggles keep Markdown fallback syntax decorations');
    assert.equal(source.includes('scheme: activeEditorScheme().id'), false, 'CodeMirror config signatures do not force panel rebuilds on theme-only changes');
    assert.ok(source.includes('function yoagentChatNetworkError'), 'YO!Agent chat distinguishes network failures from normal HTTP errors');
    assert.ok(source.includes('let yoagentFocusSerial = 0'), 'YO!Agent chat tracks whether focus was abandoned while a request is pending');
    assert.ok(/focusInput:\s*shouldRestoreFocus && focusSerial === yoagentFocusSerial && yoagentDocumentHasFocus\(\)/.test(source), 'YO!Agent responses only refocus when the user did not move away');
    assert.ok(/if \(options\.summaryOnly && refreshYoagentSummaryRegions\(node\)\) \{[\s\S]*?restoreYoagentChatInputFocus/.test(source), 'YO!Agent summary refresh restores an already-focused composer input');
    assert.ok(source.includes('function refreshYoagentSummaryRegions'), 'YO!Agent metadata refresh can update summaries without rebuilding the chat input');
    assert.equal(source.includes('function yoagentAutoRefreshStatusHtml'), false, 'YO!Agent no longer renders a continuous background-summary status notice');
    assert.ok(source.includes('summaryOnly: true'), 'YO!Agent metadata refresh requests summary-only panel updates');
    assert.ok(source.includes("params.set('locale', i18nActiveLocaleId())"), 'YO!Agent activity-summary requests carry the active UI locale');
    assert.ok(source.includes("params.set('scope', 'all')"), 'YO!Agent activity-summary requests all visible tmux sessions');
    assert.ok(source.includes("scope: 'all'"), 'server watch-state keeps pushed activity-summary refreshes on all visible tmux sessions');
    assert.ok(source.includes('function yoagentSessionFromHref'), 'YO!Agent Markdown session links parse the target session from the query string');
    assert.ok(/function handleYoagentSessionLinkClick[\s\S]*?selectSession\(session, \{userInitiated: true\}\)/.test(source), 'YO!Agent Markdown session links select the matching tab');
    assert.ok(source.includes('function installYoagentSessionLinks'), 'YO!Agent Markdown session links install a scoped click handler');
    assert.ok(/function linkYoagentSessionCodeReferences[\s\S]*?sessions\.includes\(session\)[\s\S]*?\(tmux\\s\+\)\?session\\s\*\$[\s\S]*?link\.href = `\?yoagent-session=\$\{encodeURIComponent\(session\)\}`/.test(source), 'YO!Agent inline `tmux session `code`` references are converted to clickable session links');
    assert.ok(/function renderConversationMessageMarkdown[\s\S]*?renderMarkdownPreviewInto\(body, yoagentTightMarkdown[\s\S]*?installYoagentSessionLinks\(body\)/.test(source), 'shared conversation Markdown rendering makes session links clickable after sanitization');
    assert.ok(/const localeGlobalSurfaceHooks = Object\.freeze\(\[[\s\S]*?options\.localeChange === true[\s\S]*?refreshActivitySummary\(\{force: true, silent: true, localeChange: true\}\)[\s\S]*?\]\)/.test(source), 'the global locale registry forces the activity summary through the new locale');
    assert.ok(/key:\s*'yoagent'[\s\S]*?relocalize:\s*\(_item, panel, options = \{\}\)[\s\S]*?allowBusyRebuild: options\.localeChange === true/.test(source), 'the YO!Agent tab-type relocalizer rebuilds busy UI on language changes');
    // #45: assistant replies are structured Markdown — flag the body and render it through marked.js.
    assert.ok(source.includes('function renderConversationMessageMarkdown'), '#45: YO!Agent and YO!chat assistant replies share one Markdown render pass');
    assert.ok(source.includes('data-yoagent-global-markdown'), 'YO!Agent global summary lines are flagged for markdown rendering');
    assert.ok(/\.yoagent-global \[data-yoagent-global-markdown\][\s\S]*?renderMarkdownPreviewInto\(body, yoagentTightMarkdown/.test(source), 'YO!Agent global summary markdown is rendered through the sanitizer');
    assert.ok(/\.yoagent-message\.assistant \[data-yoagent-markdown\]/.test(source), '#45: the markdown render pass targets flagged assistant message nodes, including split agent-result blocks');
    assert.ok(/renderMarkdownPreviewInto\(body, yoagentTightMarkdown\(body\.textContent/.test(source), '#45/#129: assistant message Markdown is rendered (tightened) from the escaped-text fallback');
    assert.ok(source.includes("roleClass === 'assistant' ? 'conversation-message-body yoagent-message-body markdown-body'"), '#45: assistant message bodies inherit the shared conversation body and markdown formatting classes');
    // #42: editor controls (# / wrap / find / FROM-TO / diff / theme / save) move OFF the tab strip
    // onto a dedicated toolbar line below the tabs; the tab strip keeps only tabs + frame controls.
    const editorToolbarIdx = source.indexOf('function fileEditorToolbarHtml(');
    const editorToolbarEnd = source.indexOf('function createFileEditorPanel(', editorToolbarIdx);
    assert.ok(editorToolbarIdx > -1 && editorToolbarEnd > editorToolbarIdx, 'editor toolbar HTML is built by the shared toolbar helper caller');
    const editorToolbarTemplate = source.slice(editorToolbarIdx, editorToolbarEnd);
    const editorLeftZoneIdx = editorToolbarTemplate.indexOf('file-editor-toolbar-left');
    const editorCenterZoneIdx = editorToolbarTemplate.indexOf('file-editor-toolbar-center');
    const editorRightZoneIdx = editorToolbarTemplate.indexOf('file-editor-toolbar-right');
    const editorFrameActionsIdx = source.indexOf('file-editor-frame-actions');
    const editorFrameControlsEnd = source.indexOf('afterHeadHtml: fileEditorToolbarHtml(item)', editorFrameActionsIdx);
    const editorGutterIdx = editorToolbarTemplate.indexOf("className: 'file-editor-gutter-panel'");
    assert.ok(editorToolbarIdx > -1, '#42: editor controls render on a dedicated .file-editor-toolbar line');
    assert.ok(editorGutterIdx > -1, '#42: the # / line-numbers control lives in the toolbar row, not the tab strip');
    assert.ok(editorLeftZoneIdx > -1 && editorLeftZoneIdx < editorCenterZoneIdx && editorCenterZoneIdx < editorRightZoneIdx, 'editor toolbar renders shared left/center/right parent zones');
    assert.ok(/panelFrameHtml\(\{[\s\S]*afterHeadHtml: fileEditorToolbarHtml\(item\)/.test(source), 'createFileEditorPanel mounts the helper-built toolbar through the shared panel frame');
    assert.ok(source.includes('function createToolbarButton(') && source.includes('function createSegmentedControl(') && source.includes('function createActionRow('), 'R9: panel buttons, segmented controls, and rows share DOM builders');
    assert.ok(source.includes('function bindActionDispatcher(') && source.includes("bindActionDispatcher(panel, {"), 'R9: toolbar clicks use delegated data-action dispatch');
    const editorLeftTemplate = editorToolbarTemplate.slice(editorLeftZoneIdx, editorCenterZoneIdx);
    const editorRightTemplate = editorToolbarTemplate.slice(editorRightZoneIdx);
    assert.ok(
      editorLeftTemplate.indexOf("className: 'file-editor-gutter-panel'") < editorLeftTemplate.indexOf("className: 'file-editor-wrap-panel'")
        && editorLeftTemplate.indexOf("className: 'file-editor-wrap-panel'") < editorLeftTemplate.indexOf("className: 'file-editor-diff-panel'"),
      'editor toolbar left/front controls render as #, wrap icon, Differ'
    );
    assert.equal(editorRightTemplate.includes('file-editor-wrap-panel'), false, 'editor toolbar no longer renders the redundant right-side wrap icon');
    assert.ok(
      editorToolbarTemplate.indexOf("className: 'file-editor-theme-panel'") < editorToolbarTemplate.indexOf("dataset: {editorMode: 'edit'}"),
      'editor toolbar renders the Bright/Dark/Vanilla selector immediately before Edit'
    );
    assert.ok(
      editorToolbarTemplate.indexOf("className: 'file-editor-reload-panel'") > editorToolbarTemplate.indexOf("dataset: {editorMode: 'edit'}"),
      'editor toolbar keeps Reload with the trailing command buttons'
    );
    assert.equal(source.includes("cycleEditorThemeMode({includeVanilla: mode === 'preview' || mode === 'split'})"), false, 'editor theme button never falls back to two-state dark/light based on view mode');
    assert.ok(/'editor-theme': \(\) => cycleEditorThemeMode\(\{includeVanilla: fileEditorPanelState\(panel\)\?\.kind === 'text'\}\)/.test(source), 'editor theme button selects vanilla only for text previews');
    assert.ok(/function updateImageViewerThemeButton\(button\)[\s\S]*updateEditorThemeButton\(button, \{includeVanilla: false\}\)/.test(source), 'image editor theme button renders two-state labels');
    assert.ok(!/file-editor-gutter-panel|file-editor-find-panel|file-editor-diff-ref-panel|file-editor-wrap-panel/.test(source.slice(editorFrameActionsIdx, editorFrameControlsEnd)), '#42: only frame controls remain before the shared toolbar slot');
    assert.ok(/\.preferences-panel,[\s\S]*?\.panel,[\s\S]*?\.summary\s*\{[^}]*grid-template-rows:\s*var\(--three-row-panel-layout\)/.test(css), '#42: the editor panel inherits the shared three-row toolbar scaffold');
    assert.equal(/\.panel\.file-editor-panel\s*\{[^}]*grid-template-rows:/.test(css), false, '#42: the editor panel does not restate the shared grid locally');
    assert.ok(/\.file-editor-toolbar\[hidden\]\s*\{\s*display:\s*none/.test(css), '#42: the editor toolbar row collapses when no controls are visible');
    // Editor toolbar alignment: left/center/right are owned by parent groups, not per-button spacer hacks.
    assert.ok(/\.file-editor-toolbar-zone\s*\{[^}]*display:\s*inline-flex[\s\S]*align-items:\s*center/.test(css), 'editor toolbar children inherit shared zone behavior');
    assert.ok(/\.file-editor-toolbar-left\s*\{[^}]*flex:\s*1 1 auto[^}]*min-width:\s*0/.test(css), 'editor toolbar left controls can shrink before wrapping to keep mode controls in narrow panes');
    assert.ok(editorLeftTemplate.includes("className: 'file-editor-path'"), 'editor toolbar left zone includes the absolute file path slot');
    assert.ok(/\.file-editor-path\s*\{[^}]*direction:\s*ltr/.test(css), 'editor toolbar path text renders as a left-to-right absolute path');
    assert.ok(/\.file-editor-toolbar-center\s*\{[^}]*position:\s*static[\s\S]*flex:\s*0 0 auto/.test(css), 'editor toolbar font-size controls stay in normal flow so they cannot overlap sibling controls');
    assert.ok(/\.file-editor-toolbar\.file-editor-toolbar-labels-fit \.file-editor-mode-label\s*\{\s*display:\s*inline/.test(css), 'TextEdit and ViewEdit labels appear only when the measured whole toolbar fits');
    assert.ok(source.includes('function updateFileEditorToolbarModeLabels('), 'editor mode labels measure the complete toolbar and observe pane width changes');
    assert.ok(/\.file-editor-toolbar-right\s*\{[^}]*margin-inline-start:\s*auto[\s\S]*justify-content:\s*flex-end/.test(css), 'editor toolbar right zone is the only spacer-backed zone');
    assert.ok(/\.file-editor-diff-panel\s*\{[^}]*min-width:\s*44px/.test(css), 'editor toolbar gives Differ text-button width');
    assert.ok(/\.file-editor-gutter-panel,\s*\n\.file-editor-wrap-panel,\s*\n\.file-editor-find-panel,\s*\n\.file-editor-diff-expand-panel/.test(css), 'editor toolbar gives Wrap around the same compact icon-button sizing as # and Search');
    assert.ok(/\.file-editor-toolbar\s*\{[^}]*justify-content:\s*flex-start/.test(css), 'editor toolbar left-aligns # and Differ by default, including after browser refresh');
    const toolbarCssStart = css.indexOf('.file-editor-toolbar {');
    const toolbarCssEnd = css.indexOf('.file-editor-preview-font-panel button', toolbarCssStart);
    assert.equal(css.slice(toolbarCssStart, toolbarCssEnd).includes('margin-inline-end: auto'), false, 'editor toolbar has no per-button end-spacer rules that can move Differ');
    assert.ok(/\.file-editor-toolbar\s*\{[^}]*background:\s*var\(--pane-bar-bg\)/.test(css), '#3: editor toolbar background matches the pane chrome bar (--pane-bar-bg: bright focused / gray unfocused)');
    assert.ok(/\.file-editor-diff-panel\.active,[\s\S]*?\.file-editor-diff-panel\[aria-pressed="true"\]\s*\{[\s\S]*?background:\s*var\(--pane-ctl-pressed-bg/.test(css), 'Diff active state uses the shared pressed control color');
    const editorPressedStart = css.indexOf('.file-editor-mode-control-panel button.active');
    const editorPressedBlock = css.slice(editorPressedStart, css.indexOf('{', editorPressedStart));
    assert.ok(editorPressedBlock.includes('.file-editor-gutter-panel.active') && editorPressedBlock.includes('.file-editor-find-panel[aria-pressed="true"]') && editorPressedBlock.includes('.file-editor-wrap-panel[aria-pressed="true"]'), '#, Search, and wrap active states share the pressed control treatment');
    assert.ok(/className: 'file-editor-diff-panel'[\s\S]*label: t\('brand\.tab\.changes'\)/.test(editorToolbarTemplate), 'editor Diff toolbar button renders through the localized Differ title');
    assert.ok(/className: 'file-editor-wrap-panel'[\s\S]*file-editor-icon-wrap/.test(editorToolbarTemplate), 'editor Wrap toolbar button renders the original icon in the left zone');
    assert.ok(/function updateEditorWrapButton\(button\)[\s\S]*setFileEditorIcon\(button, 'file-editor-icon-wrap'\)/.test(source), 'wrap button renderer preserves the original icon');
    assert.ok(source.includes('toggleEditorFind(panel);'), 'Search toolbar button toggles the CodeMirror search panel');
    const tabTypesSource = fs.readFileSync('static_src/js/yomux/00_bootstrap_state.js', 'utf8');
    assert.ok(source.includes('function handleFocusedPanelSearchShortcut'), 'Cmd/Ctrl-F has one focused-panel search dispatcher');
    assert.ok(source.includes('const focusSearch = tabTypeForItem(item)?.focusSearch;'), 'the shortcut dispatches through the focused tab type rather than a per-panel branch');
    assert.ok(tabTypesSource.includes("focusSearch: (_item, panel) => focusPanelSearchInput(panel, '[data-info-search]', {panelSelector: '.info-tree-panel', select: true})"), 'YO!info registers its existing search control with the shared shortcut dispatcher');
    assert.ok(tabTypesSource.includes("focusSearch: (_item, panel) => focusPanelSearchInput(panel, '[data-search-history-query]', {panelSelector: '.search-history-panel', select: true})"), 'Search & Runs registers its existing search control with the shared shortcut dispatcher');
    assert.ok(tabTypesSource.includes('focusSearch: (_item, panel) => focusPreferencesSearch(panel, {select: true})'), 'Preferences registers its existing search control with the shared shortcut dispatcher');
    assert.ok(tabTypesSource.includes('focusSearch: (_item, panel) => focusFileEditorSearch(panel)'), 'text editor/preview registers its existing find control with the shared shortcut dispatcher');
    assert.ok(source.includes('const currentText = String(state.content || \'\');'), 'plain CodeMirror editor mode owns its current text value');
    assert.ok(source.includes('function setLimitedMapEntry'), 'long-lived frontend maps share a bounded LRU setter');
    assert.ok(source.includes('fileExplorerMemoryCacheLimit = 512'), 'file explorer memory caches are capped');
    assert.ok(source.includes('commandPaletteRecentKeyLimit = 100'), 'command palette recent-key cache is capped');
    assert.ok(/\.file-tree-row\.tabber-row \.tabber-window-text,\s*\.file-tree-row\.tabber-row \.tabber-normal-description,\s*\.file-tree-row\.tabber-row \.tabber-repo-status > \.file-tree-repo-branch,\s*\.command-palette-group,\s*\.repo-chip-menu \.repo-chip-branch[\s\S]*?overflow:\s*hidden;[\s\S]*?text-overflow:\s*ellipsis;[\s\S]*?white-space:\s*nowrap;/.test(css), 'advanced window labels, Normal Tabber descriptions, and repository branch labels use the shared single-line ellipsis owner');
    // The preview fixture above asserts restored vertical and horizontal scroll state.  Avoid
    // coupling that behavior to one helper call spelling.
    assert.equal(source.includes("const signature = codeMirrorConfigSignature(path, {mode: 'diff', layout, original, from: state.diffFromRef, to: state.diffToRef});\n  installCodeMirrorDiffResizeObserver"), false, 'diff resize observer is not installed before the rebuild decision');
    assert.ok(/function openFileQuickOpenPath\(path, options = \{\}\)[\s\S]*const targetSlot = fileQuickOpenTargetSlot\(\);[\s\S]*openedItem = await openFileInEditor\(path, \{name: label\}, targetSlot[\s\S]*\? \{targetSlot, userInitiated: true\}[\s\S]*: \{userInitiated: true\}\)/.test(source), 'quick-open normal file opens pass the active pane target slot');
    assert.ok(/function fileQuickOpenTargetSlot\(\)[\s\S]*commandPaletteState\.targetSlot[\s\S]*layoutSlotKeys\(\)\.includes\(requested\)[\s\S]*return focusedActivationSlot\(\);/.test(source), 'quick-open keeps the shared focused-pane fallback while an empty pane can request its exact destination');
    assert.ok(/function fileEditorActivationSlot\(\)[\s\S]*focusedActivationSlot\(\)[\s\S]*lastActiveNonFileExplorerPaneItem[\s\S]*slotForSession\(lastActiveNonFileExplorerPaneItem\)/.test(source), 'DOIT.56 N2: file opens remember the last active non-Finder pane when Differ itself has focus');
    assert.ok(/function slotForTabActivation\(item\)\s*\{[\s\S]*return fileEditorActivationSlot\(\) \|\| largestNonFileExplorerPaneSlot\(\)/.test(source), 'DOIT.56 N2: new virtual/file tabs prefer the focused non-Finder pane before largest-pane fallback');
    assert.ok(/async function openFileEditorPane\(path, options = \{\}\)[\s\S]*const activationSlot = slotForTabActivation\(item\);[\s\S]*await moveSessionToSlot\(item, activationSlot/.test(source), 'DOIT.56 N2: generic file opens share the same focused-pane activation target');
    assert.ok(/if \(options\.split === true\)[\s\S]*targetZone: targetSlot \? 'middle' : 'right'/.test(source), 'quick-open split-open keeps its explicit split behavior');
    assert.ok(source.includes('focusQuickOpenedFile(openedItem);'), 'quick-open focuses the opened file after the async open resolves');
    assert.ok(source.includes('await Promise.resolve(action?.());'), 'command palette selection awaits async run handlers before focus settles');
    assert.ok(source.includes('function focusCommandPaletteTarget'), 'command palette has one shared post-run focus helper');
    assert.ok(source.includes('focusCommandPaletteTarget(item);'), 'command palette applies deterministic focus after async tab/session actions');
    assert.ok(source.includes('targetItem: item,'), 'command palette tab entries carry their layout focus target');
    assert.ok(source.includes("const defaultLightEditorScheme = 'yomux-light';"), 'light editor defaults to the brand YOmux Light scheme');
    assert.ok(source.includes('function defaultFileEditorViewModeForPath(path, kind)')
      && source.includes("return previewRendererForPath(path)?.defaultMode || 'edit';")
      && source.includes('openOptions.initialViewMode = options.viewMode || defaultFileEditorViewModeForPath(fullPath, kind);'), 'new tabs choose their requested/default mode after state installation while ordinary reopens keep their selected mode');
    assert.ok(source.includes('applyMarkdownSourceLines(container, text);'), 'Markdown preview source anchors are attached after parsing');
    assert.ok(source.includes('function codeMirrorMarkdownFallbackSyntaxExtension'), 'Markdown edit mode has a parser-independent CodeMirror coloring fallback');
    assert.ok(/function codeMirrorThemeExtensions[\s\S]*codeMirrorMarkdownFallbackSyntaxExtension\(api, path\)/.test(source), 'Markdown fallback coloring is wired into live CodeMirror edit views');
    assert.ok(css.includes('.cm-content .md-heading'), 'Markdown fallback color classes apply inside CodeMirror edit content');
    assert.ok(/gutterButton\.hidden = state\.kind !== 'text' \|\| mode === 'preview'/.test(source), 'preview mode hides the line-number button because no CodeMirror gutter is shown');
    assert.ok(/wrapButton\.hidden = state\.kind !== 'text' \|\| mode === 'preview'/.test(source), 'preview mode hides the wrap button because no CodeMirror editor is shown');
    assert.ok(source.includes("if (fileEditorSearchSurfaceForHost(host) === 'preview')"), 'Search routes to the active preview surface');
    assert.ok(source.includes("if (mode !== 'preview' && mode !== 'split') closePreviewFind(panel);"), 'leaving Preview clears rendered-preview search highlights');
    assert.equal(source.includes('file-editor-pure-preview'), false, 'old side-preview-only editor mode class is removed');
    assert.equal(source.includes('isFilePreviewItem'), false, 'old file-preview tab type is removed from runtime');
    assert.ok(/function updatePanelSlot[\s\S]*panel\.dataset\.layoutItem = session[\s\S]*isFileEditorItem\(session\)[\s\S]*renderFileEditorPanel\(panel, session, \{updateActiveFile: !dockviewLayoutActive\(\), captureViewState: false\}\)/.test(source), 'switching a pane to a file editor tab re-renders editor chrome without making Dockview background renders active or overwriting saved scroll');
  });

  test('file editor pane reattach does not overwrite saved CodeMirror scroll state', () => {
    const api = loadYomux('', ['1']);
    const path = '/home/test/notes.md';
    const item = api.registerFileEditorLayoutItemForTest(path);
    const contentText = Array.from({length: 120}, (_, index) => `line ${index + 1}`).join('\n');
    api.setOpenFileStateForTest(path, {mtime: 1, size: contentText.length, kind: 'text', original: contentText, content: contentText, dirty: false});
    api.setFileEditorViewMode(path, 'edit', item);
    const panel = new TestElement('editor-panel');
    panel.dataset.layoutItem = item;
    panel.dataset.filePath = path;
    panel.classList.add('panel', 'file-editor-panel');
    const rawPane = new TestElement('', 'pre');
    rawPane.classList.add('file-editor-raw-panel');
    rawPane.appendChild(new TestElement('', 'code'));
    const previewPane = new TestElement('', 'div');
    previewPane.classList.add('file-editor-preview-pane-panel');
    const imagePane = new TestElement('', 'div');
    imagePane.classList.add('file-editor-image-panel');
    const content = new TestElement('', 'div');
    content.classList.add('file-editor-content');
    content.append(rawPane, previewPane, imagePane);
    const status = new TestElement('', 'div');
    status.classList.add('file-editor-status-panel');
    const message = new TestElement('', 'span');
    message.classList.add('file-editor-status-message');
    const cursor = new TestElement('', 'span');
    cursor.classList.add('file-editor-cursor-status');
    status.append(message, cursor);
    panel.append(content, status);
    const scrollDOM = {scrollTop: 420, scrollLeft: 7};
    const doc = {
      length: contentText.length,
      toString() { return contentText; },
      lineAt(pos) { return {number: 1, from: Math.max(0, Math.min(Number(pos) || 0, contentText.length))}; },
    };
    panel._cmView = {
      scrollDOM,
      state: {doc, selection: {main: {anchor: 11, head: 13}, ranges: [{from: 11, to: 13, anchor: 11, head: 13}]}},
      dispatch(update) { this.lastDispatch = update; },
    };
    api.captureFileEditorPanelViewStateForTest(item, panel);
    assert.equal(api.fileEditorViewStateForTest(item).scrollTop, 420, 'the focused editor saves its real scroll before tab switch');
    assert.equal(api.fileEditorViewStateForTest(item).scrollLeft, 7);
    const hiddenPath = '/home/test/hidden-first-capture.md';
    const hiddenItem = api.registerFileEditorLayoutItemForTest(hiddenPath);
    const hiddenPanel = new TestElement('hidden-editor-panel');
    hiddenPanel.dataset.layoutItem = hiddenItem;
    hiddenPanel.dataset.filePath = hiddenPath;
    hiddenPanel._cmView = {
      scrollDOM: {clientHeight: 0, clientWidth: 0, scrollTop: 999, scrollLeft: 17},
      state: {doc, selection: {main: {anchor: 11, head: 13}}},
    };
    api.captureFileEditorPanelViewStateForTest(hiddenItem, hiddenPanel);
    assert.equal(api.fileEditorViewStateForTest(hiddenItem), null, 'a first capture from a hidden zero-height editor is ignored');
    panel.isConnected = false;
    scrollDOM.clientHeight = 0;
    scrollDOM.scrollTop = 0;
    scrollDOM.scrollLeft = 0;
    api.captureFileEditorPanelViewStateForTest(item, panel);
    assert.equal(api.fileEditorViewStateForTest(item).scrollTop, 420, 'detached zero-height editor captures must not clobber a saved scroll position');
    assert.equal(api.fileEditorViewStateForTest(item).scrollLeft, 7);
    panel.isConnected = true;
    scrollDOM.clientHeight = 200;
    scrollDOM.scrollTop = 0;
    scrollDOM.scrollLeft = 0;
    panel._cmView.state.selection = {main: {anchor: 0, head: 0}, ranges: [{from: 0, to: 0, anchor: 0, head: 0}]};
    assert.equal(api.renderFileEditorPanelShouldCaptureViewStateForTest({captureViewState: false}), false);
    api.renderFileEditorPanel(panel, item, {updateActiveFile: false, captureViewState: false});
    assert.equal(api.fileEditorViewStateForTest(item).scrollTop, 420, 'pane reattach render must not replace saved scroll with detached zero scroll');
    assert.equal(api.fileEditorViewStateForTest(item).scrollLeft, 7);
  });

  test('Find count follows the first visible result after a manual editor scroll', () => {
    const api = loadYomux('', ['1']);
    const text = 'Legal one\n'.repeat(1) + 'filler\n'.repeat(20) + 'Legal two\n' + 'filler\n'.repeat(20) + 'Legal three\n';
    const matches = api.codeMirrorSearchMatches(text, 'Legal');
    assert.equal(matches.length, 3);
    assert.equal(
      api.codeMirrorSearchVisibleMatchIndex(matches, {from: matches[0].from, to: matches[0].to}, [{from: matches[0].from, to: matches[0].to + 5}]),
      0,
      'the selected match remains current while it is visible',
    );
    assert.equal(
      api.codeMirrorSearchVisibleMatchIndex(matches, {from: matches[0].from, to: matches[0].to}, [{from: matches[1].from, to: matches[1].to + 5}]),
      1,
      'manual scroll to another visible Find result advances the current index without a scroll effect',
    );
    assert.equal(
      api.codeMirrorSearchVisibleMatchIndex(matches, {from: 0, to: 0}, [{from: matches[1].from, to: matches[1].to + 5}]),
      -1,
      'ordinary non-Find text selections retain ownership rather than being replaced by a visible match',
    );
  });

  test('file editor save hygiene helper respects the two opt-in settings', () => {
    const api = loadYomux('', ['1']);
    const source = 'alpha  \n beta\t\nlast';
    assert.equal(
      api.normalizeFileEditorSaveContentForTest(source, {trimTrailingWhitespace: false, ensureFinalNewline: false}),
      source,
      'save hygiene leaves content unchanged when both settings are off',
    );
    assert.equal(
      api.normalizeFileEditorSaveContentForTest(source, {trimTrailingWhitespace: true, ensureFinalNewline: false}),
      'alpha\n beta\nlast',
      'trim-on-save removes only spaces and tabs at line ends',
    );
    assert.equal(
      api.normalizeFileEditorSaveContentForTest(source, {trimTrailingWhitespace: true, ensureFinalNewline: true}),
      'alpha\n beta\nlast\n',
      'final-newline-on-save adds one newline after trimming',
    );
    assert.equal(
      api.normalizeFileEditorSaveContentForTest('', {trimTrailingWhitespace: true, ensureFinalNewline: true}),
      '',
      'empty files stay empty',
    );
  });

  test('file editor status counts update from the live editor document', () => {
    const api = loadYomux('', ['1']);
    const path = '/home/test/counts.txt';
    const panel = new TestElement('editor-counts-panel');
    panel.dataset.filePath = path;
    const status = new TestElement('', 'div');
    status.classList.add('file-editor-status-panel');
    const message = new TestElement('', 'span');
    message.classList.add('file-editor-status-message');
    const cursor = new TestElement('', 'span');
    cursor.classList.add('file-editor-cursor-status');
    status.append(message, cursor);
    panel.appendChild(status);
    api.setOpenFileStateForTest(path, {mtime: 1, size: 13, kind: 'text', original: 'one two\nthree', content: 'one two\nthree', dirty: false});
    const doc = {
      length: 13,
      toString() { return 'one two\nthree'; },
      lineAt(pos) { return Number(pos) >= 8 ? {number: 2, from: 8} : {number: 1, from: 0}; },
    };
    panel._cmView = {
      state: {doc, selection: {main: {head: 10}, ranges: [{from: 10, to: 10, anchor: 10, head: 10}]}},
    };

    api.setFileEditorPanelStatusForTest(panel, 'loaded', '');
    assert.equal(status.querySelector('.file-editor-count-status').textContent, '2 lines · 3 words · 13 chars');
    assert.equal(status.querySelector('.file-editor-cursor-status').textContent, '2:3');

    const updatedDoc = {
      length: 19,
      toString() { return 'one two\nthree four\n'; },
      lineAt(pos) {
        if (Number(pos) >= 19) return {number: 3, from: 19};
        return Number(pos) >= 8 ? {number: 2, from: 8} : {number: 1, from: 0};
      },
    };
    panel._cmView.state = {
      doc: updatedDoc,
      selection: {main: {head: 19}, ranges: [{from: 0, to: 3, anchor: 0, head: 3}]},
    };
    api.updateCodeMirrorCursorStatusForTest(panel);
    assert.equal(status.querySelector('.file-editor-count-status').textContent, '3 lines · 4 words · 19 chars');
    assert.equal(status.querySelector('.file-editor-cursor-status').textContent, '3:1 · 1 selection · 3 selected chars');

    panel._cmView.state.selection = {
      main: {head: 19},
      ranges: [{from: 0, to: 3, anchor: 0, head: 3}, {from: 3, to: 4, anchor: 3, head: 4}],
    };
    api.updateCodeMirrorCursorStatusForTest(panel);
    assert.equal(status.querySelector('.file-editor-cursor-status').textContent, '3:1 · 2 selections · 4 selected chars');
  });

  test('file editor restore dispatches CodeMirror scroll snapshot for long documents', () => {
    const animationFrames = [];
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      requestAnimationFrame(callback) {
        animationFrames.push(callback);
        return animationFrames.length;
      },
    });
    const path = '/home/test/2026.md';
    const item = api.registerFileEditorLayoutItemForTest(path);
    const panel = new TestElement('editor-panel');
    panel.dataset.layoutItem = item;
    const scrollDOM = {scrollTop: 960, scrollLeft: 12};
    const scrollSnapshot = {kind: 'cm-scroll-snapshot'};
    const dispatches = [];
    panel._cmView = {
      scrollDOM,
      scrollSnapshot() { return scrollSnapshot; },
      state: {
        doc: {length: 120000},
        selection: {main: {anchor: 80000, head: 80000}, ranges: [{from: 80000, to: 80000, anchor: 80000, head: 80000}]},
      },
      dispatch(update) { dispatches.push(update); },
      requestMeasure(request) { request.write(null, this); },
    };
    api.captureFileEditorPanelViewStateForTest(item, panel);
    const saved = api.fileEditorViewStateForTest(item);
    assert.equal(saved.scrollTop, 960);
    assert.equal(saved.scrollLeft, 12);
    assert.strictEqual(saved.scrollSnapshot, scrollSnapshot, 'capture stores CodeMirror scrollSnapshot so long-file restore has a line anchor');
    scrollDOM.scrollTop = 0;
    scrollDOM.scrollLeft = 0;
    api.restoreFileEditorPanelViewStateForTest(item, panel, {restoreFresh: true});
    assert.equal(dispatches[0].selection.anchor, 80000);
    assert.strictEqual(dispatches[0].effects, scrollSnapshot, 'restore dispatches CodeMirror scrollSnapshot instead of relying only on raw scrollTop');
    assert.equal(scrollDOM.scrollTop, 960);
    assert.equal(scrollDOM.scrollLeft, 12);
    // The first restore is deliberate.  Subsequent measured frames must not snap a user who has
    // scrolled while a diff/editor render was still settling back to the old position.
    scrollDOM.scrollTop = 481;
    scrollDOM.scrollLeft = 3;
    while (animationFrames.length) animationFrames.shift()();
    assert.equal(scrollDOM.scrollTop, 481, 'delayed CodeMirror restore does not overwrite user scroll');
    assert.equal(scrollDOM.scrollLeft, 3, 'delayed CodeMirror restore preserves user horizontal scroll');
  });

  test('split geometry honors shared pane minimums', () => {
    const api = loadYomux('', ['1']);
    const section = new TestElement('section');
    section.rect = {left: 0, top: 0, right: 1000, bottom: 500, width: 1000, height: 500};
    const row = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 50);
    assert.equal(api.splitPercentForPointer(section, row, {clientX: 10, clientY: 0}), 30);
    assert.equal(api.splitPercentForPointer(section, row, {clientX: 990, clientY: 0}), 70);
    const nested = api.splitNode('row', api.leafNode('left'), api.splitNode('row', api.leafNode('slot1'), api.leafNode('slot2'), 50), 50);
    assert.equal(api.layoutNodeMinWidth(nested), 900);
    const css = fs.readFileSync('static/yomux.css', 'utf8');
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(css.includes('--min-split-pane-width: 300px'));
    assert.ok(css.includes('--min-split-pane-height: 220px'));
    assert.equal(api.minSplitPaneWidthPx(), 300, 'minSplitPaneWidthPx follows the CSS token/fallback value');
    assert.equal(api.minSplitPaneHeightPx(), 220, 'minSplitPaneHeightPx follows the CSS token/fallback value');
    assert.equal(/rootCssLengthPx\('--min-split-pane-(width|height)'\)\s*\|\|\s*(320|220)/.test(source), false, 'min split-pane fallback literals stay behind shared helpers');
  });

  await testAsync('directional tab split retains an explicit empty peer and Fill workspace restores the saved layout', async () => {
    const api = loadYomuxWithFileExplorerClosed('', ['1', '2', '3', '4']);
    const slots = api.emptyLayoutSlots();
    slots[api.layoutTreeKey] = api.leafNode('left');
    slots.left = api.paneStateWithTabs(['__info__'], '__info__');
    api.setLayoutSlotsForTest(slots);
    api.setLayoutColumnRectsForTest({
      left: {left: 0, top: 0, right: 960, bottom: 640, width: 960, height: 640},
    });

    assert.deepStrictEqual(canonical(api.tabSplitCapabilities('__info__', 'left')), {
      left: true, right: true, top: true, bottom: true,
    }, 'a roomy desktop pane advertises all four shared directional actions');
    assert.equal(await api.splitLayoutItemDirectional('__info__', 'left', 'right'), true);
    const split = api.layoutSlotsForTest();
    const itemSlot = api.layoutSlotKeys(split).find(slot => api.paneTabs(slot, split).includes('__info__'));
    assert.ok(itemSlot && itemSlot !== 'left', split);
    assert.equal(api.paneIsPlaceholder('left', split), true, 'moving the only tab leaves an intentional add/drop peer');
    assert.deepStrictEqual(canonical(split[api.layoutTreeKey]), {
      split: 'row', pct: 50, children: [{slot: 'left'}, {slot: itemSlot}],
    }, 'Split right puts the selected tab on the requested right side');

    assert.equal(api.tabCanFillWorkspace('__info__'), true);
    assert.equal(api.toggleTabWorkspaceFill('__info__'), true);
    const filled = api.layoutSlotsForTest();
    assert.deepStrictEqual(canonical(filled[api.layoutTreeKey]), {slot: itemSlot}, 'Fill workspace keeps the selected pane and its tabs, not browser fullscreen');
    assert.equal(api.tabWorkspaceIsFilled('__info__'), true);
    assert.equal(api.toggleTabWorkspaceFill('__info__'), true);
    const restored = api.layoutSlotsForTest();
    assert.deepStrictEqual(canonical(restored[api.layoutTreeKey]), canonical(split[api.layoutTreeKey]), 'Restore returns the exact saved pane topology');
    assert.equal(api.paneIsPlaceholder('left', restored), true);
  });

  await testAsync('a visually single pane can Move left or right despite a retained empty Dockview group', async () => {
    const api = loadYomuxWithFileExplorerClosed('', ['1']);
    const stale = api.emptyLayoutSlots();
    stale[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('stale'));
    stale.left = api.paneStateWithTabs(['__info__'], '__info__');
    stale.stale = api.emptyPlaceholderPaneState();
    api.setLayoutSlotsForTest(stale);
    api.setLayoutColumnRectsForTest({
      left: {left: 0, top: 0, right: 960, bottom: 640, width: 960, height: 640},
    });

    const capabilities = canonical(api.tabDirectionalActionCapabilities('__info__', 'left'));
    assert.equal(capabilities.move.left, true);
    assert.equal(capabilities.move.right, true);
    assert.equal(await api.moveLayoutItemDirectional('__info__', 'left', 'left'), true);
    const moved = api.layoutSlotsForTest();
    const itemSlot = api.layoutSlotKeys(moved).find(slot => api.paneTabs(slot, moved).includes('__info__'));
    assert.ok(itemSlot && itemSlot !== 'left');
    assert.deepStrictEqual(canonical(moved[api.layoutTreeKey]), {
      split: 'row', pct: 50, children: [{slot: itemSlot}, {slot: 'left'}],
    });
    assert.equal(moved.stale, undefined, 'the invisible prior placeholder must not survive as a third pane');
  });

  await testAsync('an unrendered Dockview content group cannot disable a visually single pane split', async () => {
    const api = loadYomuxWithFileExplorerClosed('', ['1', '2']);
    const stale = api.emptyLayoutSlots();
    stale[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('hidden'));
    stale.left = api.paneStateWithTabs(['__info__'], '__info__');
    stale.hidden = api.paneStateWithTabs(['2'], '2');
    api.setLayoutSlotsForTest(stale);
    api.setLayoutColumnRectsForTest({
      left: {left: 0, top: 0, right: 960, bottom: 640, width: 960, height: 640},
    });

    assert.deepStrictEqual(canonical(api.tabDirectionalActionCapabilities('__info__', 'left').move), {
      left: true, right: true, top: true, bottom: true,
    });
  });

  await testAsync('a vertical pair still offers a local left or right Move when a hidden row group is stale', async () => {
    const api = loadYomuxWithFileExplorerClosed('', ['1', '2']);
    const stale = api.emptyLayoutSlots();
    stale[api.layoutTreeKey] = api.splitNode('row',
      api.splitNode('column', api.leafNode('top'), api.leafNode('bottom')),
      api.leafNode('stale'),
    );
    stale.top = api.paneStateWithTabs(['__info__'], '__info__');
    stale.bottom = api.paneStateWithTabs(['2'], '2');
    stale.stale = api.emptyPlaceholderPaneState();
    api.setLayoutSlotsForTest(stale);
    api.setLayoutColumnRectsForTest({
      top: {left: 0, top: 0, right: 960, bottom: 318, width: 960, height: 318},
      bottom: {left: 0, top: 322, right: 960, bottom: 640, width: 960, height: 318},
    });

    const capabilities = canonical(api.tabDirectionalActionCapabilities('__info__', 'top'));
    assert.deepStrictEqual(capabilities.move, {left: true, right: true, top: false, bottom: true});
    assert.equal(await api.moveLayoutItemDirectional('__info__', 'top', 'right'), true);
    const moved = api.layoutSlotsForTest();
    const itemSlot = api.layoutSlotKeys(moved).find(slot => api.paneTabs(slot, moved).includes('__info__'));
    assert.ok(itemSlot && itemSlot !== 'top');
    assert.deepStrictEqual(canonical(moved[api.layoutTreeKey]), {
      split: 'column', pct: 50, children: [
        {split: 'row', pct: 50, children: [{slot: 'top'}, {slot: itemSlot}]},
        {slot: 'bottom'},
      ],
    });
    assert.equal(moved.stale, undefined);
  });

  await testAsync('a docked Finder is a reserved boundary, not a blocker for local terminal left or right Move', async () => {
    const api = loadYomux('', ['1']);
    const slots = api.emptyLayoutSlots();
    slots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('finder'), api.leafNode('content'));
    slots.finder = api.paneStateWithTabs([api.fileExplorerItemId], api.fileExplorerItemId);
    slots.content = api.paneStateWithTabs(['__info__'], '__info__');
    api.setLayoutSlotsForTest(slots);
    api.setLayoutColumnRectsForTest({
      finder: {left: 0, top: 0, right: 240, bottom: 640, width: 240, height: 640},
      content: {left: 244, top: 0, right: 1000, bottom: 640, width: 756, height: 640},
    });

    const capabilities = canonical(api.tabDirectionalActionCapabilities('__info__', 'content'));
    assert.deepStrictEqual(capabilities.move, {left: true, right: true, top: true, bottom: true});
    assert.deepStrictEqual(capabilities.targets, {left: null, right: null, top: null, bottom: null});
    assert.equal(await api.moveLayoutItemDirectional('__info__', 'content', 'left'), true);
    const moved = api.layoutSlotsForTest();
    const itemSlot = api.layoutSlotKeys(moved).find(slot => api.paneTabs(slot, moved).includes('__info__'));
    assert.ok(itemSlot && itemSlot !== 'content');
    assert.deepStrictEqual(canonical(moved[api.layoutTreeKey]), {
      split: 'row', pct: api.clampSidePaneWidthPercent(50), children: [
        {slot: 'finder'},
        {split: 'row', pct: 50, children: [{slot: itemSlot}, {slot: 'content'}]},
      ],
    });
  });

  await testAsync('directional Move and Swap use visible leaf geometry, retain local nesting, and reject ambiguous targets', async () => {
    const api = loadYomuxWithFileExplorerClosed('', ['1', '2', '3', '4']);
    const horizontalRects = {
      left: {left: 0, top: 0, right: 500, bottom: 700, width: 500, height: 700},
      right: {left: 504, top: 0, right: 1004, bottom: 700, width: 500, height: 700},
    };
    const horizontal = () => {
      const slots = api.emptyLayoutSlots();
      slots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('right'));
      slots.left = api.paneStateWithTabs(['__info__'], '__info__');
      slots.right = api.paneStateWithTabs(['2'], '2');
      return slots;
    };

    api.setLayoutSlotsForTest(horizontal());
    api.setLayoutColumnRectsForTest(horizontalRects);
    assert.deepStrictEqual(canonical(api.tabDirectionalActionCapabilities('__info__', 'left')), {
      move: {left: false, right: true, top: true, bottom: true},
      swap: {left: false, right: true, top: false, bottom: false},
      targets: {left: null, right: 'right', top: null, bottom: null},
    });
    assert.equal(await api.moveLayoutItemDirectional('__info__', 'left', 'top'), true);
    let next = api.layoutSlotsForTest();
    const movedSlot = api.layoutSlotKeys(next).find(slot => api.paneTabs(slot, next).includes('__info__'));
    assert.equal(next[api.layoutTreeKey].split, 'row');
    assert.equal(next[api.layoutTreeKey].children[0].split, 'column', 'local top Move nests only in A\'s former leaf');
    assert.equal(next[api.layoutTreeKey].children[1].slot, 'right', 'B remains a full-height sibling, not a forced grid cell');
    assert.equal(api.paneIsPlaceholder('left', next), true);
    assert.ok(movedSlot && movedSlot !== 'left');

    api.setLayoutSlotsForTest(horizontal());
    api.setLayoutColumnRectsForTest(horizontalRects);
    assert.equal(await api.moveLayoutItemDirectional('__info__', 'left', 'right'), true);
    next = api.layoutSlotsForTest();
    assert.equal(api.paneIsPlaceholder('left', next), true, 'Move into B preserves the vacated source slot');
    assert.deepStrictEqual([...api.paneTabs('right', next)], ['__info__', '2']);

    api.setLayoutSlotsForTest(horizontal());
    api.setLayoutColumnRectsForTest(horizontalRects);
    assert.equal(await api.swapLayoutItemDirectional('__info__', 'left', 'right'), true);
    next = api.layoutSlotsForTest();
    assert.deepStrictEqual([...api.paneTabs('left', next)], ['2']);
    assert.deepStrictEqual([...api.paneTabs('right', next)], ['__info__']);

    api.setLayoutSlotsForTest(horizontal());
    api.setLayoutColumnRectsForTest(horizontalRects);
    api.setPinnedTabsForTest(['__info__']);
    const pinnedSource = api.tabDirectionalActionCapabilities('__info__', 'left');
    assert.deepStrictEqual(canonical(pinnedSource.move), {left: false, right: false, top: false, bottom: false});
    assert.deepStrictEqual(canonical(pinnedSource.swap), {left: false, right: false, top: false, bottom: false});

    api.setPinnedTabsForTest(['2']);
    const pinnedTarget = api.tabDirectionalActionCapabilities('__info__', 'left');
    assert.equal(pinnedTarget.move.right, true, 'Move can join a stack containing a pinned tab without relocating it');
    assert.equal(pinnedTarget.swap.right, false, 'Swap cannot relocate the pinned target tab');
    api.setPinnedTabsForTest([]);

    const gridRects = {
      a: {left: 0, top: 0, right: 500, bottom: 348, width: 500, height: 348},
      b: {left: 504, top: 0, right: 1004, bottom: 348, width: 500, height: 348},
      c: {left: 0, top: 352, right: 500, bottom: 700, width: 500, height: 348},
      d: {left: 504, top: 352, right: 1004, bottom: 700, width: 500, height: 348},
    };
    const gridSlots = tree => {
      const slots = api.emptyLayoutSlots();
      slots[api.layoutTreeKey] = tree;
      for (const slot of ['a', 'b', 'c', 'd']) slots[slot] = api.paneStateWithTabs([{a: '1', b: '2', c: '3', d: '4'}[slot]], {a: '1', b: '2', c: '3', d: '4'}[slot]);
      return slots;
    };
    const rowsThenColumns = api.splitNode('column',
      api.splitNode('row', api.leafNode('a'), api.leafNode('b')),
      api.splitNode('row', api.leafNode('c'), api.leafNode('d')),
    );
    const columnsThenRows = api.splitNode('row',
      api.splitNode('column', api.leafNode('a'), api.leafNode('c')),
      api.splitNode('column', api.leafNode('b'), api.leafNode('d')),
    );
    api.setLayoutColumnRectsForTest(gridRects);
    api.setLayoutSlotsForTest(gridSlots(rowsThenColumns));
    const firstGrid = canonical(api.tabDirectionalActionCapabilities('1', 'a'));
    api.setLayoutSlotsForTest(gridSlots(columnsThenRows));
    const secondGrid = canonical(api.tabDirectionalActionCapabilities('1', 'a'));
    assert.deepStrictEqual(firstGrid, secondGrid, 'equivalent rendered grids do not expose tree-dependent actions');
    assert.deepStrictEqual(firstGrid, {
      move: {left: false, right: true, top: false, bottom: true},
      swap: {left: false, right: true, top: false, bottom: true},
      targets: {left: null, right: 'b', top: null, bottom: 'c'},
    });

    const ambiguous = api.emptyLayoutSlots();
    ambiguous[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.splitNode('column', api.leafNode('upper'), api.leafNode('lower')));
    ambiguous.left = api.paneStateWithTabs(['__info__'], '__info__');
    ambiguous.upper = api.paneStateWithTabs(['2'], '2');
    ambiguous.lower = api.paneStateWithTabs(['3'], '3');
    api.setLayoutSlotsForTest(ambiguous);
    api.setLayoutColumnRectsForTest({
      left: {left: 0, top: 0, right: 500, bottom: 700, width: 500, height: 700},
      upper: {left: 504, top: 0, right: 1004, bottom: 348, width: 500, height: 348},
      lower: {left: 504, top: 352, right: 1004, bottom: 700, width: 500, height: 348},
    });
    const ambiguousCaps = api.tabDirectionalActionCapabilities('__info__', 'left');
    assert.equal(ambiguousCaps.move.right, false);
    assert.equal(ambiguousCaps.swap.right, false);
    assert.equal(await api.moveLayoutItemDirectional('__info__', 'left', 'right'), false);
  });

  test('editor focus restoration preserves CodeMirror selection', () => {
    const api = loadYomux('', ['1']);
    const item = api.registerFileEditorLayoutItem('/home/test/focus.js');
    api.setOpenFileStateForTest('/home/test/focus.js', {kind: 'text', content: '', original: '', dirty: false});
    api.setFileEditorViewMode('/home/test/focus.js', 'edit', item);
    let focusCount = 0;
    const panel = {
      _cmView: {
        focus() {
          focusCount += 1;
        },
      },
    };
    const emptyPanel = {
      _cmView: null,
    };
    api.setAutoFocusEnabledForTest(true);
    api.setFocusedPanelItem('1');
    api.requestFileEditorPanelFocus(item);
    assert.equal(api.focusFileEditorPanelIfReady(emptyPanel, item), false);
    assert.equal(focusCount, 0);

    api.setFocusedPanelItem(item);
    assert.equal(api.focusFileEditorPanelIfReady(panel, item), true);
    assert.equal(focusCount, 1);
    assert.equal(api.focusFileEditorPanelIfReady(panel, item), false);

    api.requestFileEditorPanelFocus(item);
    assert.equal(api.focusFileEditorPanelIfReady(emptyPanel, item), false);
    assert.equal(focusCount, 1);

    api.setAutoFocusEnabledForTest(false);
    api.setFocusedPanelItem(item);
    api.requestFileEditorPanelFocus(item);
    assert.equal(api.focusFileEditorPanelIfReady(panel, item), false);
    assert.equal(focusCount, 1);

    api.setAutoFocusEnabledForTest(true);
    api.requestFileEditorPanelFocus(item);
    assert.equal(api.focusFileEditorPanelIfReady(panel, item), true);
    assert.equal(focusCount, 2);
  });

  test('auto-focus only follows hover when enabled', () => {
    const api = loadYomux('', ['1']);
    assert.equal(api.autoFocusEnabledForTest(), false, 'auto-focus is off by default');
    api.testElementForId('terminal-pane-1').classList.add('active');
    api.setAutoFocusEnabledForTest(false);
    api.selectPanelOnHover('1');
    assert.equal(api.focusedPanelItemForTest(), null);
    api.selectPanelOnHover('__files__');
    assert.equal(api.focusedPanelItemForTest(), null);

    const enabledApi = loadYomux('', ['1']);
    enabledApi.setAutoFocusEnabledForTest(true);
    enabledApi.testElementForId('terminal-pane-1').classList.add('active');
    enabledApi.selectPanelOnHover('1');
    assert.equal(enabledApi.focusedPanelItemForTest(), '1');
  });

  test('explicit pane focus focuses terminal input', () => {
    const api = loadYomux('', ['1']);
    let focusCount = 0;
    api.registerTerminalForTest('1', {focus() { focusCount += 1; }, refresh() {}});
    api.setAutoFocusEnabledForTest(false);
    api.focusPanel('1');
    assert.equal(api.focusedPanelItemForTest(), '1');
    assert.equal(focusCount, 0);
    api.focusPanel('1', {userInitiated: true});
    assert.equal(api.focusedPanelItemForTest(), '1');
    assert.equal(focusCount, 1);
    api.selectSession('1', {userInitiated: true});
    assert.equal(api.focusedPanelItemForTest(), '1');
    assert.equal(focusCount, 2, 'selecting an already visible tmux tab is an explicit user focus action');
  });

  test('shared textarea autosizing preserves a long list scroll position', () => {
    const api = loadYomux();
    const textarea = new TestElement('excluded-directory-names', 'textarea');
    textarea.scrollTop = 184;
    textarea.scrollHeight = 960;
    const height = api.conversationAutosizeTextareaForTest(textarea, 410);
    assert.equal(height, 410, 'shared autosize honors the multiline display limit');
    assert.equal(textarea.scrollTop, 184, 'collapsing for measurement restores the textarea’s own scroll position');
    assert.equal(textarea.style.overflowY, 'auto', 'content beyond the display limit stays internally scrollable');
  });

  test('terminal blur keeps visual active pane state', () => {
    const api = loadYomux('', ['1']);
    api.setFocusedTerminal('1');
    assert.equal(api.focusedPanelItemForTest(), '1');
    assert.equal(api.lastActivePaneItemForTest(), '1');
    assert.equal(api.visualActivePaneItemForTest(), '1');
    api.clearFocusedTerminal('1');
    assert.equal(api.focusedPanelItemForTest(), null, 'terminal blur clears keyboard pane focus');
    assert.equal(api.lastActivePaneItemForTest(), '1', 'terminal blur keeps the visual active pane');
    assert.equal(api.visualActivePaneItemForTest(), '1', 'visual active pane survives terminal blur');
  });
}

module.exports = {runLayoutRestoreSuite};

if (require.main === module) {
  runSuites([runLayoutRestoreSuite]);
}
