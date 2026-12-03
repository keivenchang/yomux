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
const {registerCrossSurfaceQuickOpenSuite} = require('./browser_helpers/cross_surface_quick_open_suite');

async function runCrossSurfaceStateSuite() {
  await testAsync('settings revision gaps recover through the existing settings application', async () => {
    const api = loadYomux();
    let reads = 0;
    api.setApiFetchJsonForTest(async path => {
      if (path !== '/api/settings') return {};
      reads++;
      return {mtime_ns: 200, settings: {appearance: {editor_cursor_style: 'block'}}};
    });
    api.applyClientEventReadyEnvelopeForTest({epoch: 'settings-recovery'});
    api.repairClientEventResourcesForTest(['settings_changed'], {epoch: 'settings-recovery', resource_revisions: {settings_changed: 2}});
    await flushAsyncWork();
    assert.equal(reads, 1);
    assert.equal(api.fileEditorCursorStyleForTest(), 'block');
  });
  test('a stretched Differ result keeps its last activity through normalization and says how old it is', () => {
    const source = fs.readFileSync('static_src/js/yomux/86_changes_10_session_files.js', 'utf8');
    const context = {
      diffRefFrom: 'default', diffRefTo: 'base', Date: {now: () => 1000000 * 1000},
      t: (key, vars) => vars ? `${key}(${vars.rel ?? vars.session})` : key, tPlural: (key, count) => `${key}:${count}`,
      esc: value => String(value), sessionLabel: value => value, relativeTimeFormat: seconds => `${seconds}s ago`,
      sessionFilesRepoRoots: () => [], sessionFilesPayloadHasVisibleDifferResult: () => true, changesRepoCount: () => 1,
    };
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('function normalizedSessionFilesPayload('), source.indexOf('function sessionFilesPayloadIsRefreshing(')), context);
    vm.runInContext(source.slice(source.indexOf('function changesSummaryHtml('), source.indexOf('function changesLoadingHtml(')), context);
    const stretched = context.normalizedSessionFilesPayload({session: 's', stretched: true, last_activity: 1000000 - 108000});
    assert.equal(stretched.stretched, true);
    assert.equal(stretched.last_activity, 1000000 - 108000);
    assert.match(context.changesSummaryHtml(stretched, [], 's', false, true), /changes\.lastActivity\(108000s ago\)/);
    const fresh = context.normalizedSessionFilesPayload({session: 's', last_activity: 5});
    assert.equal(fresh.stretched, false);
    assert.doesNotMatch(context.changesSummaryHtml(fresh, [], 's', false, true), /lastActivity/);
  });
  test('pinned Tabber utility and terminal rows precede unpinned conversations', () => {
    const api = loadYomux('', ['one', 'two']);
    const utility = {name: 'Preferences', kind: 'file', mtime: 1, tabber: {type: 'tab', item: '__prefs__'}};
    const pinned = {name: 'one', kind: 'file', mtime: 2, tabber: {type: 'normal', normalPaneItem: 'one', session: 'one'}};
    const ordinary = {name: 'two', kind: 'file', mtime: 3, tabber: {type: 'normal', normalPaneItem: 'two', session: 'two'}};
    api.setTabPinned('one', true);
    api.setTabPinned('__prefs__', true);
    assert.ok(api.tabberEntryCompareForTest(utility, ordinary) < 0);
    assert.ok(api.tabberEntryCompareForTest(pinned, ordinary) < 0);
    assert.ok(api.tabberEntryCompareForTest(pinned, utility) < 0, 'pinned group retains newest sorting');
    api.setTabPinned('one', false);
    assert.ok(api.tabberEntryCompareForTest(utility, pinned) < 0);
  });
  test('deferred clipboard denial observes later payload failures', () => {
    const result = require('node:child_process').spawnSync(process.execPath, ['--unhandled-rejections=strict', '-e', `
      const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
      const source = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
      const itemStart = source.indexOf('function writeClipboardItem(');
      const deferredStart = source.indexOf('async function copyDeferredTextToClipboard(');
      const context = vm.createContext({Blob, ClipboardItem: class {}, showCopyFeedback() {}, copyTextWithFeedback() { throw Error('unexpected fallback'); }});
      vm.runInContext(source.slice(itemStart, source.indexOf('async function copyTextToClipboard(', itemStart))
        + source.slice(deferredStart, source.indexOf('// ROOT CAUSE:', deferredStart)) + ';this.copy = copyDeferredTextToClipboard;', context);
      (async () => {
        for (const synchronous of [false, true]) {
          context.navigator = {clipboard: {write() {
            const error = Error('native permission denied');
            if (synchronous) throw error;
            return Promise.reject(error);
          }}};
          let rejectPayload;
          const payload = new Promise((_resolve, reject) => { rejectPayload = reject; });
          const failure = Error('delayed payload failure');
          const outcome = context.copy(payload).then(() => { throw Error('unexpected success'); }, error => error);
          setImmediate(() => rejectPayload(failure));
          assert.equal(await outcome, failure);
          await new Promise(setImmediate);
        }
        console.log('deferred clipboard failures observed');
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `], {encoding: 'utf8', env: {}, timeout: 10000});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.signal, null);
    assert.equal(result.stdout.trim(), 'deferred clipboard failures observed');
  });

  await testAsync('accepted rename and kill transitions converge before reporting teardown failures', async () => {
    const core = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const source = fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8');
    for (const route of ['rename', 'kill', 'prune']) {
      const calls = [];
      const failure = new Error('terminal teardown failed');
      const context = {
        Map, sessions: ['one', 'two'], activeSessions: ['one'], readOnlyMode: false,
        focusedTerminal: 'one', focusedPanelItem: 'one', lastFocusedTmuxSession: 'one',
        normalizedSessionOrder: value => value, tmuxSessionLifecycleAllowsTopologySession: () => true,
        isTmuxSession: () => true, window: {confirm: () => true},
        tabberViewDescriptorForSession: item => item === 'window-view' ? {sourceSession: 'one'} : null,
        apiFetchJson(path) { context.requestPath = path; },
        replaceEditorNavItems() {}, clearPendingTmuxSession() {}, markPendingTmuxSession() {},
        detachSessionUi(session) { calls.push('detach-' + session); if (session === 'one') throw failure; },
        clearSessionUiState(session) { calls.push('state-' + session); },
        moveUploadResultRecords() {}, replaceSessionMetadataEntries() { calls.push('metadata'); },
        renameTabberSessionsInClient() {},
        setSessionOrder(value) { context.sessions = value; calls.push('roster'); },
        updateSessionList(value) { context.sessions = value; calls.push('roster'); return true; },
        layoutWithReplacedItems: value => value, applyLayoutSlots() { calls.push('layout'); },
        renderUploadResult() {}, adoptTopologyGeneration() {}, completeTerminalRemovalLatency() {},
        updateDocumentTitle() {}, renderSessionButtons() {}, renderPaneTabStrips() {}, renderAutoApproveButtons() {},
        renderPanels() { calls.push('render'); }, statusOk() {}, statusErr() {}, showLayoutStatus() {},
        t: value => value, localizedHtml: value => value, sessionLabel: value => value,
        async runTmuxSessionMutation(_kind, _options, request, commit) {
          await request();
          try { await commit({sessions: ['two']}); }
          catch (error) { context.commitError = error; }
          return {committed: true};
        },
      };
      vm.createContext(context);
      vm.runInContext(core.slice(core.indexOf('function createLifecycleScope('), core.indexOf('function createLatestResource(')), context);
      for (const fn of ['runSessionUiCleanup', 'stopSessionUi', route === 'rename' ? 'replaceTmuxSessionsInClient' : route === 'kill' ? 'killTmuxSession' : 'pruneDeadSession']) {
        const start = source.indexOf(`${fn === 'killTmuxSession' ? 'async ' : ''}function ${fn}(`);
        vm.runInContext(source.slice(start, source.indexOf('\nfunction ', start + 1)), context);
      }
      if (route === 'rename') {
        assert.throws(() => context.replaceTmuxSessionsInClient(new Map([['one', 'renamed-one'], ['two', 'renamed-two']]), ['one', 'two']),
          error => error === failure || error.errors?.[0] === failure);
        assert.deepStrictEqual([...context.sessions], ['renamed-one', 'renamed-two']);
        assert.deepStrictEqual(calls, ['detach-one', 'detach-two', 'metadata', 'roster', 'layout']);
        assert.equal(context.focusedTerminal, 'renamed-one');
      } else {
        if (route === 'kill') {
          assert.equal(await context.killTmuxSession('window-view'), true);
          assert.equal(context.requestPath, '/api/kill-session?session=one');
          assert.equal(context.commitError.errors[0], failure);
        } else assert.throws(() => context.pruneDeadSession('one'), error => error.errors[0] === failure);
        assert.deepStrictEqual([...context.sessions], ['two']);
        assert.deepStrictEqual(calls, ['detach-one', 'state-one', 'roster', 'render']);
      }
    }
  });

  test('both Dockview renderer owners release sibling subscriptions after a disposer fails', () => {
    const core = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const source = fs.readFileSync('static_src/js/yomux/75_dockview_layout.js', 'utf8');
    for (const name of ['createDockviewHeaderActionsRenderer', 'createDockviewTabRenderer']) {
      for (const failPopover of name === 'createDockviewTabRenderer' ? [false, true] : [false]) {
        const calls = [];
        const failure = new Error('dispose failed');
        const context = {
          document: {createElement: () => ({addEventListener() {}})},
          dockviewLayoutState: {applyingFromLayout: true}, normalTabberPaneTabStripHidden: () => false,
          slotForItem: () => 'left',
          cleanupDetachedPaneTabPopover() { if (failPopover) throw failure; },
          bindPaneTabDismissInteraction() {},
        };
        vm.createContext(context);
        vm.runInContext(core.slice(core.indexOf('function createLifecycleScope('), core.indexOf('function createLatestResource(')), context);
        for (const fn of ['disposeDockviewRendererResources', name]) {
          const start = source.indexOf(`function ${fn}(`);
          vm.runInContext(source.slice(start, source.indexOf('\nfunction ', start + 1)), context);
        }
        const subscribe = index => () => ({dispose() { calls.push(index); if (index === 1) throw failure; }});
        const renderer = context[name]();
        // Initial initialization has no retained resources or popover to retire.
        if (failPopover) context.cleanupDetachedPaneTabPopover = () => {};
        renderer.init({api: {onDidActivePanelChange: subscribe(1),
          onDidActiveChange: subscribe(name.includes('Header') ? 2 : 1),
          onDidTitleChange: subscribe(2), onDidParametersChange: subscribe(3)}});
        if (failPopover) context.cleanupDetachedPaneTabPopover = () => { throw failure; };
        assert.throws(() => renderer.dispose(), error => error.name === 'AggregateError' && error.errors.includes(failure));
        assert.deepStrictEqual(calls, name.includes('Header') ? [1, 2] : [1, 2, 3]);
        context.cleanupDetachedPaneTabPopover = () => {};
        renderer.dispose();
        assert.deepStrictEqual(calls, name.includes('Header') ? [1, 2] : [1, 2, 3], 'failed teardown relinquishes subscription ownership exactly once');
      }
    }
  });

  test('session detach and stop finish independent cleanup after disposer failures', () => {
    const core = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const actions = fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8');
    for (const failing of ['transcript', 'summary', 'terminal', 'panel']) {
      const calls = [];
      const failure = new Error(failing + ' failed');
      const cleanup = name => () => { calls.push(name); if (name === failing) throw failure; };
      const context = {
        stopTranscriptStream: cleanup('transcript'), stopSummaryStream: cleanup('summary'),
        terminals: new Map([['one', {}]]), closeTerminalItem: cleanup('terminal'),
        pendingPaneViewStateCaptures: new Map([['one', {}]]),
        panelNodes: new Map([['one', {remove: cleanup('panel')}]]),
        clearSessionEphemeralRuntimeState: cleanup('ephemeral'), dismissSessionToasts: cleanup('toasts'),
        clearSessionUiState: cleanup('state'),
      };
      vm.createContext(context);
      vm.runInContext(core.slice(core.indexOf('function createLifecycleScope('), core.indexOf('function createLatestResource(')), context);
      vm.runInContext(actions.slice(actions.indexOf('function runSessionUiCleanup('), actions.indexOf('function clearSessionUiState('))
        + actions.slice(actions.indexOf('function stopSessionUi('), actions.indexOf('function replaceSessionMetadataEntries(')), context);
      assert.throws(() => context.stopSessionUi('one'), error => error.name === 'AggregateError'
        && error.errors[0].errors[0] === failure);
      assert.deepStrictEqual(calls, ['transcript', 'summary', 'terminal', 'panel', 'ephemeral', 'toasts', 'state']);
      assert.equal(context.terminals.size, 0);
      assert.equal(context.panelNodes.size, 0);
      assert.equal(context.pendingPaneViewStateCaptures.size, 0);
    }
  });

  test('display bucket aggregation retains heartbeat-only client communication', () => {
    const observation = fs.readFileSync('static_src/js/yomux/84_debug_observation.js', 'utf8');
    const panel = fs.readFileSync('static_src/js/yomux/85_debug_panel.js', 'utf8');
    const context = {jsDebugStatsClientIdForRequest: () => 'one'};
    vm.createContext(context);
    for (const name of ['debugGraphNewBucket', 'debugGraphNewHostMetrics', 'debugGraphNewClientBucket', 'debugGraphMergeAgentTokenRates', 'debugGraphMergeBucket']) {
      const start = observation.indexOf(`function ${name}(`);
      vm.runInContext(observation.slice(start, observation.indexOf('\nfunction ', start + 1)), context);
    }
    vm.runInContext(panel.slice(panel.indexOf('function debugGraphCurrentClientRecord('), panel.indexOf('function debugGraphCurrentClientDisconnectedMs(')), context);
    for (const scale of [1, 0.5]) {
      const source = context.debugGraphNewBucket(0, 1000);
      const target = context.debugGraphNewBucket(0, 10000);
      source.heartbeatCount = 1;
      const client = context.debugGraphNewClientBucket();
      client.heartbeatCount = 1;
      source.clients.set('one', client);
      context.debugGraphMergeBucket(target, source, scale);
      assert.equal(target.heartbeatCount, scale);
      assert.equal(context.debugGraphCurrentClientCommunicationCount(target), scale);
    }
  });

  test('terminal teardown releases every resource after an underline disposer fails', () => {
    const core = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const actions = fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8');
    const calls = [];
    const failure = new Error('underline teardown failed');
    const item = {
      fileUnderlineController: {dispose() { calls.push('underline'); throw failure; }},
      containerBindingDispose: () => calls.push('binding'),
      socket: {close: () => calls.push('socket')}, term: {dispose: () => calls.push('term')},
      fitFrame: 1, fitTimer: 2, reconnectTimer: 3,
    };
    const context = {
      terminals: new Map([['one', item]]),
      resizeObservers: new Map([['one', {disconnect: () => calls.push('observer')}]]),
      clearTerminalRemovalLatency() {},
      tmuxSessionLifecycleReleaseSource: () => calls.push('source-release'),
      tmuxSessionLifecycleReleaseTimer: (_token, timer) => calls.push('release-' + timer),
      clearTimeout: timer => calls.push('timer-' + timer),
      cancelAnimationFrame: frame => calls.push('frame-' + frame),
    };
    vm.createContext(context);
    vm.runInContext(core.slice(core.indexOf('function createLifecycleScope('), core.indexOf('function createLatestResource(')), context);
    vm.runInContext(actions.slice(actions.indexOf('function closeTerminalItem('), actions.indexOf('function dismissTerminalConnectionToasts(')), context);
    assert.throws(() => context.closeTerminalItem('one', item), error => error.name === 'AggregateError' && error.errors[0] === failure);
    assert.deepStrictEqual(calls, ['source-release', 'release-3', 'timer-3', 'timer-2', 'frame-1', 'underline', 'binding', 'observer', 'socket', 'term']);
    assert.equal(context.terminals.size, 0);
    assert.equal(context.resizeObservers.size, 0);
    assert.equal(item.fileUnderlineController, null);
    assert.equal(item.fitFrame, 0);
    assert.equal(item.manualClose, true);
  });

  test('authentication retirement closes all transport groups when one fails', () => {
    const core = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const transport = fs.readFileSync('static_src/js/yomux/99_client_event_transport.js', 'utf8');
    const calls = [];
    const failure = new Error('summary cleanup failed');
    let retire;
    const context = {
      registerTerminalAuthenticationRetirement: (_key, callback) => { retire = callback; },
      clearRuntimeInterval: key => calls.push(key),
      jsDebugCurrentStatsClientState: {client: {stop: () => calls.push('stats')}, startPromise: {}},
      clientEventTransportState: {enabled: true},
      disposeClientEventTransportLifecycle: () => calls.push('events'),
      summaryLifecycleScopes: 'summary', transcriptLifecycleScopes: 'transcript',
      stopAllTmuxSessionStreamScopes(key) { calls.push(key); if (key === 'summary') throw failure; },
      devAutoReloadSource: {close: () => calls.push('reload')},
    };
    vm.createContext(context);
    vm.runInContext(core.slice(core.indexOf('function createLifecycleScope('), core.indexOf('function createLatestResource(')), context);
    const start = transport.indexOf("registerTerminalAuthenticationRetirement('long-lived-browser-transports'");
    vm.runInContext(transport.slice(start, transport.indexOf('\nif (typeof window', start)), context);
    assert.throws(retire, error => error.name === 'AggregateError' && error.errors[0] === failure);
    assert.deepStrictEqual(calls, ['latency', 'debug-stats', 'stats', 'events', 'summary', 'transcript', 'reload']);
    assert.equal(context.devAutoReloadSource, null);
    assert.equal(context.jsDebugCurrentStatsClientState.startPromise, null);
    assert.equal(context.clientEventTransportState.enabled, false);
  });

  await testAsync('late transcript HTTP results cannot replace newer context or a retired session', async () => {
    const boot = fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8');
    const bootstrap = fs.readFileSync('static_src/js/yomux/00_bootstrap_state.js', 'utf8');
    for (const transition of ['retired', 'replaced', 'superseded', 'window', 'push', 'current']) {
      for (const failed of [false, true]) {
        const pending = [];
        const original = {textContent: '', querySelector: () => null};
        let preview = original, generation = 1, pane = '%1';
        const paints = [];
        const context = {
          transcriptPreviewMessages: 20,
          tmuxSessionLifecycleToken: () => generation,
          tmuxSessionLifecycleTokenIsCurrent: token => token === generation,
          document: {getElementById: () => preview}, transcriptDomId: session => session,
          transcriptContextApiUrl: () => '/context?pane=' + pane,
          apiFetchJson: () => new Promise((resolve, reject) => pending.push({resolve, reject})),
          applyContextItemsPayloadFromPush: (_payload, options) => { paints.push(options.preview); return true; },
          isApiPendingResponse: () => false,
          userMessageSnapshot: error => ({message: error.message}),
          renderTranscriptContextLoadError: node => paints.push(node),
        };
        vm.createContext(context);
        vm.runInContext(bootstrap.slice(bootstrap.indexOf('function makeGenerationGuard('), bootstrap.indexOf('function fileEditorItemFor(')), context);
        vm.runInContext(boot.slice(boot.indexOf('async function refreshTranscriptPreview('), boot.indexOf('function applyContextItemsPayloadFromPush(')), context);
        const request = context.refreshTranscriptPreview('one', original);
        if (transition === 'retired') generation += 1;
        if (transition === 'replaced') preview = {};
        if (transition === 'superseded') context.refreshTranscriptPreview('one', original);
        if (transition === 'window') pane = '%2';
        if (transition === 'push') original._transcriptContextLoadGuard.invalidate();
        if (failed) pending[0].reject(new Error('old request failed'));
        else pending[0].resolve({session: 'one', path: '/old-context', items: []});
        await request;
        assert.equal(paints.length, transition === 'current' ? 1 : 0, `${transition}, failed=${failed}`);
        if (transition === 'current') assert.equal(paints[0], original);
      }
    }
  });

  test('authentication stream retirement attempts every session after a disposal failure', () => {
    const core = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const boot = fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8');
    const context = {};
    vm.createContext(context);
    vm.runInContext(core.slice(core.indexOf('function createLifecycleScope('), core.indexOf('function createLatestResource(')), context);
    vm.runInContext(boot.slice(boot.indexOf('function stopAllTmuxSessionStreamScopes('), boot.indexOf('function tmuxSessionStreamSurfaceVisible(')), context);
    const calls = [];
    const failure = new Error('session disposal failed');
    const scopes = new Map([
      ['one', {dispose(reason) { calls.push(['one', reason]); throw failure; }}],
      ['two', {dispose(reason) { calls.push(['two', reason]); return true; }}],
    ]);
    assert.throws(() => context.stopAllTmuxSessionStreamScopes(scopes, 'authentication_required'), error => error.name === 'AggregateError' && error.errors[0] === failure);
    assert.deepStrictEqual(calls, [['one', 'authentication_required'], ['two', 'authentication_required']]);
  });

  test('layout scroll restoration targets copied editors and independent file surfaces', () => {
    const source = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    const editor = (item, id) => ({dataset: {filePath: '/a.md', layoutItem: item}, _cmView: {scrollDOM: {id}}});
    const original = editor('file:/a.md', 'original');
    const copy = editor('copy:/a.md', 'copy');
    const surfaces = ['finder', 'differ', 'tabber'].map(view => {
      const panel = new TestElement('', 'section');
      panel.className = 'file-explorer-panel';
      panel.dataset.panelItem = view;
      const scroll = new TestElement('', 'div');
      scroll.className = view === 'finder' ? 'file-explorer-tree-panel' : 'file-explorer-changes-panel';
      panel.appendChild(scroll);
      return scroll;
    });
    const context = {
      fileExplorerMode: 'files', fileExplorerViewForItem: item => item,
      fileExplorerModeFromUrlParam: view => ({finder: 'files', differ: 'diff', tabber: 'tabber'})[view] || '',
      normalizeFileExplorerMode: mode => mode,
      document: {querySelectorAll: selector => selector === '.file-editor-panel' ? [original, copy]
        : surfaces.filter(node => selector === '.file-explorer-tree-panel' ? node === surfaces[0] : node !== surfaces[0])},
    };
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('function layoutUrlFileSurfaceMode('), source.indexOf('function layoutUrlScrollPayloadForElement(')), context);
    vm.runInContext(source.slice(source.indexOf('function layoutUrlScrollElementForPayload('), source.indexOf('function applyLayoutUrlScrollSnapshot(')), context);
    assert.equal(context.layoutUrlScrollElementForPayload({target: 'editor:copy:/a.md:editor', path: '/a.md', item: 'copy:/a.md'}).element.id, 'copy');
    assert.equal(context.layoutUrlScrollElementForPayload({target: 'editor:gone', path: '/a.md', item: 'gone'}), null);
    for (const [index, mode] of ['files', 'diff', 'tabber'].entries()) {
      const payload = context.layoutUrlScrollTargetForElement(surfaces[index]);
      assert.equal(payload.target, `finder:${mode}`);
      assert.equal(context.layoutUrlScrollElementForPayload(payload).element, surfaces[index]);
    }
  });

  test('failed scoped installation releases resources and preserves its original error', () => {
    const source = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const context = {};
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('const bindOnceRecords ='), source.indexOf('function createLatestResource(')), context);
    const root = {};
    const failure = new Error('installation failed');
    let cleaned = false;
    assert.throws(() => context.bindScopedOnce(root, 'fixture', scope => {
      scope.replace('resource', {}, () => { cleaned = true; });
      throw failure;
    }), error => error === failure);
    assert.equal(cleaned, true);
    assert.equal(typeof context.bindScopedOnce(root, 'fixture', () => {}), 'function');
  });

  test('session retirement uses the lifecycle owner to clean every resource after a failure', () => {
    const core = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const layout = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    const calls = [];
    const failure = new Error('scope teardown failed');
    const context = {DOMException, clearTimeout: timer => calls.push(timer)};
    vm.createContext(context);
    vm.runInContext(core.slice(core.indexOf('function createLifecycleScope('), core.indexOf('function createLatestResource(')), context);
    vm.runInContext(layout.slice(layout.indexOf('function retireTmuxSessionLifecycleRecord('), layout.indexOf('function reconcileSupersededTmuxSessionLifecycleMutation(')), context);
    const record = {phase: 'stable', controllers: new Set([{abort: () => calls.push('controller')}]),
      lifecycleScopes: new Set([{dispose() { calls.push('scope'); throw failure; }}]),
      sources: new Set([{close: () => calls.push('source')}]), timers: new Set(['timer'])};
    assert.throws(() => context.retireTmuxSessionLifecycleRecord(record), error => error.name === 'AggregateError' && error.errors[0].errors[0] === failure);
    assert.deepStrictEqual(calls, ['controller', 'scope', 'source', 'timer']);
    assert.equal(record.phase, 'retired');
    assert.equal(record.sources.size, 0);
    assert.equal(record.lifecycleScopes.size, 0);
  });

  test('Quick Open preserves distinct files with equal names and sizes', () => {
    const api = loadYomux();
    const files = [{path: '/one/a.py', size: 4}, {path: '/two/a.py', size: 4},
      {path: '/alias/a.py', realpath: '/one/a.py', size: 4}];
    assert.deepStrictEqual(Array.from(api.dedupeFileSearchResults(files), file => file.path), ['/one/a.py', '/two/a.py']);
  });

  test('lifecycle disposal retires every resource when a sibling cleanup fails', () => {
    const source = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const context = {};
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('const bindOnceRecords ='), source.indexOf('function createLatestResource(')), context);
    const calls = [];
    const failure = new Error('installer cleanup failed');
    const root = {};
    const dispose = context.bindScopedOnce(root, 'fixture', scope => {
      scope.replace('first', 1, () => calls.push('first'));
      scope.replace('second', 2, () => calls.push('second'));
      return () => { calls.push('installer'); throw failure; };
    });
    assert.throws(dispose, error => error.name === 'AggregateError' && error.errors[0] === failure);
    assert.deepStrictEqual(calls, ['installer', 'second', 'first']);
    assert.equal(dispose(), false);
    assert.equal(typeof context.bindScopedOnce(root, 'fixture', () => {}), 'function');
  });

  test('work summaries select the focused linked worktree before its shared repository', () => {
    const api = loadYomux();
    const graph = {
      version: 1,
      git_worktrees: {
        a: {id: 'a', root: '/repo/a', local_repository_id: 'r', current_branch_id: 'ba'},
        b: {id: 'b', root: '/repo/b', local_repository_id: 'r', current_branch_id: 'bb'},
      },
      local_repositories: {r: {id: 'r', local_branch_ids: ['ba', 'bb']}},
      local_branches: {ba: {id: 'ba', name: 'A'}, bb: {id: 'bb', name: 'B'}},
      hosted_repositories: {}, pull_requests: {}, linear_issues: {}, runtime_actors: {},
      tmux_sessions: {}, tmux_windows: {}, worktree_branch_activity: {},
      path_observations: {o: {git_worktree_id: 'b', path: '/repo/b', last_observed_at: 1}},
      tmux_panes: {p: {id: 'p', target: '%1', path_observation_ids: ['o']}},
    };
    const summary = api.sessionWorkSummaryForTest('session', {work_graph: graph}, {tmuxTarget: '%1'});
    assert.equal(summary.selectedRepo.root, '/repo/b');
    assert.equal(summary.git.branch, 'B');
  });

  test('fuzzy highlighting preserves original Unicode characters and their match positions', () => {
    const api = loadYomux();
    for (const [query, value, expected] of [
      ['a', '\u{1f600}a', '\u{1f600}<mark class="fuzzy-match">a</mark>'],
      ['\u{1f600}a', '\u{1f600} xa', '<mark class="fuzzy-match">\u{1f600}</mark> x<mark class="fuzzy-match">a</mark>'],
      ['x', '\u0130x', '\u0130<mark class="fuzzy-match">x</mark>'],
      ['i', '\u0130x', '<mark class="fuzzy-match">\u0130</mark>x'],
    ]) assert.equal(api.fuzzyHighlightHtml(query, value), expected);
  });

  test('refill confirmation warning uses the themed danger text treatment', () => {
    const dialogSource = fs.readFileSync('static_src/js/yomux/45_file_explorer_actions.js', 'utf8');
    const refillSource = fs.readFileSync('static_src/js/yomux/84_stats_current.js', 'utf8');
    const dialogCss = fs.readFileSync('static_src/css/yomux/60_editor_file_panels.css', 'utf8');
    const themeTokens = fs.readFileSync('static_src/css/yomux/00_tokens_base.css', 'utf8');
    assert.match(dialogSource, /options\.messageVariant === 'danger' \? ' danger' : ''/,
      'dialog message variant is allowlisted before it enters the body class');
    assert.match(refillSource, /confirm\(\{title, message: warning, messageVariant: 'danger'/,
      'refill warning opts into danger text');
    assert.match(dialogCss, /\.file-editor-dialog-body\.danger\s*\{[^}]*color:\s*var\(--danger-text-soft\)[^}]*font-weight:\s*700/s,
      'danger dialog copy is prominent and uses the theme-aware danger text token');
    assert.match(themeTokens, /--danger-text-soft:\s*#ffd8dc/,
      'dark theme danger text is a bright red');
    assert.match(themeTokens, /--danger-text-soft:\s*var\(--danger-light-text\)/,
      'light theme danger text uses the darker red token');
  });

  test('closing session popovers scans only open anchors and preserves the current one', () => {
    const source = fs.readFileSync('static_src/js/yomux/60_popovers_tabs.js', 'utf8');
    const anchor = new TestElement('', 'div');
    anchor.className = 'pane-tab popover-open';
    const current = new TestElement('', 'div');
    current.className = 'pane-tab popover-open';
    const popup = new TestElement('', 'div');
    popup.className = 'session-popover popover-open';
    anchor.__yomuxDetachedPopover = popup;
    let detailCloseCount = 0;
    const context = {
      document: {
        querySelectorAll() { throw new Error('popover closure scanned mounted trees'); },
        getElementsByClassName: () => [anchor, current, popup],
      },
      tabDescriptionOverlay: {close() { detailCloseCount++; }},
      popoverStillActive: () => false,
    };
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('function closeOtherSessionPopovers('), source.indexOf('function popoverLifecycleActive(')), context);
    context.closeOtherSessionPopovers(current, {force: true});
    assert.equal(detailCloseCount, 1);
    assert.equal(anchor.classList.contains('popover-open'), false);
    assert.equal(popup.classList.contains('popover-open'), false);
    assert.equal(current.classList.contains('popover-open'), true);
  });

  test('terminal focus uses xterm without document scroll measurements', () => {
    const source = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const window = {};
    for (const name of ['scrollX', 'scrollY']) {
      Object.defineProperty(window, name, {get() { throw new Error('terminal focus forced document layout'); }});
    }
    let focusCalls = 0;
    let deferredFocus;
    const textarea = {};
    const context = {
      window, document: {activeElement: textarea}, tabSwitchHighlightGeneration: 1, focusedPanelItem: '1',
      terminals: new Map([['1', {term: {focus() { focusCalls++; }}, container: {querySelector: () => textarea}}]]),
      recordTerminalMobileInputTrace() {}, setTimeout: callback => { deferredFocus = callback; },
    };
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('function focusTerminalDom('), source.indexOf('function clearFocusForInactiveLayout(')), context);
    context.focusTerminalDom('1');
    assert.equal(focusCalls, 0, 'an already focused textarea needs no second native focus');
    context.document.activeElement = null;
    context.focusTerminalDom('1');
    assert.equal(focusCalls, 1, 'a different input owner still transfers native focus');
    context.focusTerminalDom('1', 10);
    assert.equal(focusCalls, 1);
    deferredFocus();
    assert.equal(focusCalls, 2);
  });

  test('scoped session controls retain local controls without scanning other trees', () => {
    const api = loadYomux('', ['1']);
    const body = api.testElementForId('body');
    const panel = api.testElementForId('panel-1');
    const header = new TestElement('', 'div');
    const button = new TestElement('', 'button');
    button.dataset.yoloSession = '1';
    const bar = new TestElement('', 'div');
    bar.dataset.tmuxWindowBar = '1';
    header.appendChild(button);
    panel.appendChild(bar);
    body.append(panel, header);
    const originalQuery = body.querySelectorAll;
    body.querySelectorAll = () => { throw new Error('scoped controls scanned the document'); };
    try {
      const controls = api.collectSessionControlNodesForTest(['1'], [header, panel, header]).get('1');
      assert.deepStrictEqual([...controls.yoloButtons], [button]);
      assert.deepStrictEqual([...controls.windowBars], [bar]);
    } finally {
      body.querySelectorAll = originalQuery;
    }
    assert.deepStrictEqual([...api.collectSessionControlNodesForTest(['1']).get('1').windowBars], [bar]);
  });

  test('Finder working-tree request stays HEAD/current when Differ selects historical refs', () => {
    const requestApi = loadYomux('', ['1']);
    const slots = requestApi.emptyLayoutSlots();
    slots[requestApi.layoutTreeKey] = requestApi.splitNode('row', requestApi.leafNode('left'), requestApi.leafNode('right'));
    slots.left = requestApi.paneStateWithTabs([requestApi.finderItemId], requestApi.finderItemId);
    slots.right = {...requestApi.paneStateWithTabs([requestApi.differItemId], requestApi.differItemId), paneRole: 'side', side: 'right'};
    requestApi.setLayoutSlotsForTest(slots);
    requestApi.setFileExplorerChangesSelectedSessionForTest('1');
    requestApi.setFileExplorerFinderSelectedSessionForTest('1');
    requestApi.setFinderSessionFilesPayloadForTest({
      session: '1', loaded: true, from_ref: 'HEAD', to_ref: 'current', errors: [], repos: [{repo: '/repo/app', added: 2, removed: 1}],
      files: [{repo: '/repo/app', abs_path: '/repo/app/a.py', status: 'M', added: 2, removed: 1, diff_tracked: true}],
    });
    requestApi.setSessionFilesPayloadForTest({
      session: '1', loaded: true, from_ref: 'v0.7.4', to_ref: 'current', errors: [], repos: [{repo: '/repo/app', added: 200, removed: 100}],
      files: [{repo: '/repo/app', abs_path: '/repo/app/a.py', status: 'A', added: 200, removed: 100}],
    });
    requestApi.setGlobalDiffRefsForTest('v0.7.4', 'current');
    const requests = requestApi.clientSessionFilesWatchRequestsForTest();
    assert.equal(requests.length, 2, 'Finder and Differ publish independent session-files requests when their comparisons differ');
    assert.ok(requests.some(request => request.from_ref === 'HEAD' && request.to_ref === 'current'), 'Finder always requests uncommitted working-tree changes');
    assert.ok(requests.some(request => request.from_ref === 'v0.7.4' && request.to_ref === 'current'), 'Differ retains its selected historical comparison');
    const finderStats = new Map(requestApi.fileTreeChangedAncestorStatsForTest());
    assert.deepEqual(finderStats.get('/repo/app'), {count: 1, agents: [], mtime: 0, added: 2, removed: 1}, 'Finder annotations use only the fixed working-tree payload');
    assert.equal(requestApi.finderSessionFilesPayloadForTest().from_ref, 'HEAD', 'historical Differ state does not overwrite Finder refs');

    const cacheApi = loadYomux('', ['1']);
    cacheApi.setFinderSessionFilesCachePayloadForTest('1', {loaded: true, from_ref: 'HEAD', to_ref: 'current', repos: [{repo: '/repo/app'}], files: []});
    cacheApi.setSessionFilesCachePayloadForTest('1', {loaded: true, from_ref: 'HEAD', to_ref: 'current', repos: [{repo: '/repo/app'}], files: []});
    assert.deepEqual(cacheApi.sessionFilesCacheSizesForTest(), {finder: 1, differ: 1});
    cacheApi.setRepoDiffRefsForTest('/repo/app', 'v0.7.4', 'current');
    assert.deepEqual(cacheApi.sessionFilesCacheSizesForTest(), {finder: 1, differ: 0}, 'changing Differ refs invalidates only the Differ cache');
    assert.match(fs.readFileSync('static_src/js/yomux/86_changes_00_refs.js', 'utf8'), /function setRepoDiffRefs[\s\S]*invalidateSessionFilesCaches\('differ'\)[\s\S]*fetchSessionFiles\(\{destination: 'differ'/, 'the ref transition refreshes only Differ');
  });

  test('initial URL Git history state is applied before layout construction without a temporal-dead-zone failure', () => {
    const item = `gitdiff:${encodeURIComponent('/repo')}`;
    const sha = 'a'.repeat(40);
    const state = encodeURIComponent(JSON.stringify({
      v: 1,
      gitDiff: [{item, head: sha, snapshotCursor: 'opaque-zero', expanded: [sha]}],
    }));
    const api = loadYomux(`?state=${state}`, ['1']);
    const restored = api.gitDiffTabStateForTest(item);
    assert.deepStrictEqual([restored.head, restored.snapshotCursor, ...restored.expanded], [sha, 'opaque-zero', sha]);
  });

  test('Git diff directory and historical editor identities are deterministic and use the existing pane contracts', () => {
    const api = loadYomux('', ['1', '2']);
    const directoryPath = '/repo/space and % value/src';
    const directoryItem = api.gitDiffItemFor(directoryPath);
    assert.equal(api.gitDiffItemPath(directoryItem), directoryPath, 'gitdiff path encoding round-trips hostile URL characters');
    assert.equal(api.tabTypeForItem(directoryItem)?.key, 'git-diff', 'gitdiff items use one dedicated directory descriptor');
    const initialRootItem = api.gitDiffItemFor('/repo/space and % value');
    assert.equal(api.itemLabel(initialRootItem), 'Δspace and % value', 'initial Diff tabs use their encoded repository path before history loads');
    api.setGitDiffTabStateForTest(directoryItem, {repo: '/repo/space and % value', relativePath: 'src'});
    assert.equal(api.itemLabel(directoryItem), 'Δspace and % value;src');
    assert.equal(api.panePlacementForItem(directoryItem), api.panePlacementGenericOnly, 'repository history is Generic-Pane only');
    assert.equal(api.paneRoleAllowsItem({kind: api.paneRoleSide, side: api.paneSideLeft}, directoryItem, {allowCandidate: true}), false, 'repository history rejects Side panes');

    const path = '/repo/src/name with % value.js';
    const first = api.historicalFileEditorItemFor(path, 'a'.repeat(40), 'b'.repeat(40));
    const repeat = api.historicalFileEditorItemFor(path, 'a'.repeat(40), 'b'.repeat(40));
    const second = api.historicalFileEditorItemFor(path, 'c'.repeat(40), 'd'.repeat(40));
    assert.equal(first, repeat, 'the same path/FROM/TO tuple has one stable identity');
    assert.notEqual(first, second, 'another ref pair creates another historical Editor instance');
    assert.deepStrictEqual(canonical(api.historicalFileEditorIdentity(first)), {
      path,
      fromRef: 'a'.repeat(40),
      toRef: 'b'.repeat(40),
    });
    assert.equal(api.fileItemPath(first), path, 'the current Editor path owner decodes historical items');
    assert.equal(api.tabTypeForItem(first)?.key, 'file-editor', 'historical files remain the current Editor tab type');

    api.setHistoricalFileStateForTest(first, {kind: 'text', content: 'first', gitRoot: '/repo', diffFromRef: 'a'.repeat(40), diffToRef: 'b'.repeat(40)});
    api.setHistoricalFileStateForTest(second, {kind: 'text', content: 'second', diffFromRef: 'c'.repeat(40), diffToRef: 'd'.repeat(40)});
    assert.equal(api.fileEditorStateForItemForTest(path, first).content, 'first', 'first tuple owns its immutable content');
    assert.equal(api.fileEditorStateForItemForTest(path, second).content, 'second', 'second tuple cannot overwrite the first tuple');
    assert.equal(api.itemLabel(first), 'Δname with % value.js;repo/src', 'historical Preview and Diff retain one delta comparison title');
  });

  test('Finder builds the approved mode actions from one explicit registry', () => {
    const api = loadYomux('', ['1']);
    const menuState = {openInNewTabDisabled: false};
    const fileContext = {
      fullPath: '/repo/app.js',
      entry: {kind: 'file', name: 'app.js'},
      selectedPaths: ['/repo/app.js'],
      primaryInfo: {repo_root: '/repo', relative_path: 'app.js', git_tracked: true},
      menuState,
    };
    const fileActions = api.finderOpenInNewTabActionsForContext(fileContext);
    assert.deepStrictEqual([...fileActions.map(action => action.label)], ['Edit in new tab', 'Preview in new tab', 'ΔShow Diff']);
    assert.deepStrictEqual([...fileActions.map(action => action.mode)], ['edit', 'preview', 'diff']);
    assert.equal(fileActions.every(action => action.canonical === true), true, 'all Finder modes converge on the canonical working-tree tab');
    const unverifiedActions = api.finderOpenInNewTabActionsForContext({...fileContext, primaryInfo: null});
    assert.deepStrictEqual([...unverifiedActions.map(action => [action.mode, action.disabled])], [['edit', false], ['preview', false], ['diff', true]], 'an unverified file still opens readable modes immediately while only Diff waits for Git metadata');
    const nonRepoActions = api.finderOpenInNewTabActionsForContext({...fileContext, primaryInfo: {repo_root: '', relative_path: 'app.js'}});
    assert.deepStrictEqual([...nonRepoActions.map(action => [action.mode, action.disabled])], [['edit', false], ['preview', false], ['diff', true]], 'a proven non-repository file retains readable modes and disables only Diff');
    const binaryActions = api.finderOpenInNewTabActionsForContext({...fileContext, primaryInfo: {repo_root: '/repo', relative_path: 'app.js', size: 64, preview_mime: 'application/octet-stream'}});
    assert.equal(binaryActions.find(action => action.mode === 'diff').disabled, true, 'a proven binary file exposes Diff as disabled before opening a failing tab');
    const oversizedActions = api.finderOpenInNewTabActionsForContext({...fileContext, primaryInfo: {repo_root: '/repo', relative_path: 'app.js', size: 21 * 1024 * 1024, preview_mime: ''}});
    assert.equal(oversizedActions.find(action => action.mode === 'diff').disabled, true, 'a proven oversized file exposes Diff as disabled before opening a failing tab');

    const repoActions = api.finderOpenInNewTabActionsForContext({
      fullPath: '/repo',
      entry: {kind: 'dir', name: 'repo', is_repo: true},
      selectedPaths: ['/repo'],
      primaryInfo: null,
      menuState,
    });
    assert.deepStrictEqual([...repoActions.map(action => action.label)], ['ΔShow Diff']);
    assert.equal(repoActions[0].item, api.gitDiffItemFor('/repo'));
    assert.equal(repoActions[0].disabled, false, 'the listing-proven repository directory may open its Diff tab before deferred path metadata returns');
    const readonlyApi = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'readonly');
    const readonlyRepoAction = readonlyApi.finderOpenInNewTabActionsForContext({
      fullPath: '/repo',
      entry: {kind: 'dir', name: 'repo', is_repo: true},
      selectedPaths: ['/repo'],
      primaryInfo: null,
      menuState,
    })[0];
    assert.equal(readonlyRepoAction.disabled, false, 'read-only users can open repository history');
    assert.equal(readonlyRepoAction.item, readonlyApi.gitDiffItemFor('/repo'));
    assert.deepStrictEqual([...api.finderOpenInNewTabActionsForContext({
      ...fileContext,
      fullPath: '/unverified',
      entry: {kind: 'dir', name: 'unverified'},
      selectedPaths: ['/unverified'],
      primaryInfo: null,
    })], [], 'a directory without the listing repository marker omits Diff instead of showing a disabled fallback');
    assert.deepStrictEqual([...api.finderOpenInNewTabActionsForContext({...fileContext, selectedPaths: ['/repo/app.js', '/repo/other.js']})], [], 'multi-selection omits Finder open actions');
    assert.deepStrictEqual([...api.finderOpenInNewTabActionsForContext({
      ...fileContext,
      fullPath: '/plain',
      entry: {kind: 'dir', name: 'plain'},
      selectedPaths: ['/plain'],
      primaryInfo: {repo_root: '', relative_path: ''},
    })], [], 'a proven non-repository directory omits Diff repo');
  });

  await testAsync('Finder Diff resets stale refs and reuses the existing working Editor in its current pane', async () => {
    const api = loadYomux('', ['1']);
    const path = '/repo/app.js';
    const existingItem = api.fileEditorDiffPreviewItemFor(path);
    api.setOpenFileStateForTest(path, {
      kind: 'text', original: 'old\n', content: 'dirty\n', dirty: true,
      gitRoot: '/repo', gitTracked: true, gitHistory: [{ref: 'HEAD'}, {ref: 'old'}], gitHasHistory: true,
      diffLoaded: true, diffUnavailable: false, diff: 'stale', diffFromRef: 'old-from', diffToRef: 'old-to',
      diffPinnedFromRef: 'old-from', diffPinnedToRef: 'old-to',
    });
    api.resolveLayoutItem(existingItem);
    const slots = api.emptyLayoutSlots();
    slots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 50);
    slots.left = api.paneStateWithTabs(['1'], '1');
    slots.slot1 = api.paneStateWithTabs([existingItem], existingItem);
    api.applyLayoutSlotsForTest(slots, {focusSession: existingItem, prune: false});
    assert.equal(api.slotForItem(existingItem), 'slot1', 'the fixture starts with the working Editor in a non-default pane');
    const requests = [];
    api.setFetchForTest(url => {
      const parsed = new URL(String(url), 'https://yolomux.test');
      requests.push(parsed);
      if (parsed.pathname === '/api/fs/batch') return Promise.resolve(jsonResponse({responses: [{id: 1, ok: true, status: 200, payload: {path, kind: 'file', repo_root: '/repo', git_tracked: true, git_history: [{ref: 'HEAD'}, {ref: 'old'}], git_has_history: true}}]}));
      if (parsed.pathname === '/api/fs/read') return Promise.resolve(jsonResponse({path, content: 'old\n', size: 4, mtime: 1, git_root: '/repo', git_tracked: true, git_history: [{ref: 'HEAD'}, {ref: 'old'}], git_has_history: true}));
      if (parsed.pathname === '/api/fs/diff') return Promise.resolve(jsonResponse({repo: '/repo', relative_path: 'app.js', from_ref: parsed.searchParams.get('from'), to_ref: parsed.searchParams.get('to'), diff: 'fresh', original: 'old\n', working: 'dirty\n'}));
      throw new Error(`unexpected request ${parsed.pathname}`);
    });
    const action = api.finderOpenInNewTabActionsForContext({
      fullPath: path,
      entry: {kind: 'file', name: 'app.js'},
      selectedPaths: [path],
      primaryInfo: {repo_root: '/repo', relative_path: 'app.js', size: 8, preview_mime: ''},
      menuState: {openInNewTabDisabled: false},
    }).find(candidate => candidate.mode === 'diff');
    const opened = await action.action();
    await flushAsyncWork();
    const diffRequests = requests.filter(request => request.pathname === '/api/fs/diff');
    assert.equal(opened, existingItem, 'the canonical action retains the existing working Editor item instead of replacing it');
    assert.equal(api.slotForItem(existingItem), 'slot1', 'the existing Editor remains in its current pane');
    assert.deepStrictEqual(diffRequests.map(request => [request.searchParams.get('from'), request.searchParams.get('to')]), [['HEAD', 'current']], 'Finder Diff resets arbitrary pinned refs to HEAD/current');
    assert.equal(api.itemLabel(existingItem), 'Δapp.js;repo');
    api.setFileEditorViewMode(path, 'preview', existingItem);
    assert.equal(api.itemLabel(existingItem), 'app.js', 'the canonical Editor title drops delta when Preview is selected');
  });

  test('historical Editor chrome and close state are isolated from the working file record', () => {
    const api = loadYomux('', ['1']);
    const path = '/repo/app.js';
    const item = api.historicalFileEditorItemFor(path, 'a'.repeat(40), 'b'.repeat(40));
    api.setOpenFileStateForTest(path, {kind: 'text', original: 'working', content: 'dirty', dirty: true, externalMissing: true});
    api.setHistoricalFileStateForTest(item, {kind: 'text', original: 'old', content: 'new', dirty: false});
    const html = api.fileEditorPaneTabHtml(item);
    assert.equal(html.includes('file-tab-dirty'), false, 'historical chrome cannot inherit the working buffer dirty badge');
    assert.equal(html.includes('file-tab-missing-badge'), false, 'historical chrome cannot inherit the working path missing badge');
    assert.equal(api.paneTabAriaLabelForTest(item).includes('Missing'), false, 'historical accessible text cannot report working-path missing state');
  });

  await testAsync('a historical-only Editor tab closes without requiring working file state', async () => {
    const api = loadYomux('', ['1']);
    const path = '/repo/deleted.js';
    const item = api.historicalFileEditorItemFor(path, 'a'.repeat(40), 'b'.repeat(40));
    api.setHistoricalFileStateForTest(item, {kind: 'text', original: 'old', content: '', dirty: false});
    api.applyLayoutSlotsForTest(api.layoutWithItems(api.emptyLayoutSlots(), [item]), {focusSession: item, prune: false});
    assert.equal(await api.closeFileTabForTest(path, {item}), true, 'historical close succeeds without a path-global working state');
    assert.equal(api.itemInLayout(item, api.currentSlots()), false, 'historical close removes the exact tuple item');
    assert.equal(api.fileEditorStateForItemForTest(path, item), null, 'historical close retires the immutable tuple state');
  });

  test('hover surfaces share the 1300ms open and 120ms close/follow pair', () => {
    const source = fs.readFileSync('static_src/js/yomux/00_bootstrap_state.js', 'utf8')
      + fs.readFileSync('static_src/js/yomux/30_app_menus.js', 'utf8')
      + fs.readFileSync('static_src/js/yomux/40_file_explorer_files.js', 'utf8')
      + fs.readFileSync('static_src/js/yomux/60_popovers_tabs.js', 'utf8')
;
    assert.ok(source.includes("popoverShowDelayMs = initialSetting('performance.popover_show_delay_ms')"), 'one JS owner reads the shared hover-open setting');
    assert.ok(source.includes("popoverHideDelayMs = initialSetting('performance.popover_hide_delay_ms')"), 'one JS owner reads the shared hover-close/follow setting');
    for (const retiredName of ['hoverCloseDelayMs', 'menuHoverOpenDelayMs', 'menuHoverCloseDelayMs', 'tabPopoverShowDelayMs', 'tabPopoverFollowDelayMs', 'fileImagePreviewMinShowDelayMs']) {
      assert.equal(source.includes(retiredName), false, `${retiredName} cannot reintroduce a per-surface hover delay`);
    }
    const css = fs.readFileSync('static_src/css/yomux/00_tokens_base.css', 'utf8');
    assert.ok(css.includes('--popover-show-delay: 1300ms;'), 'CSS defaults to the shared open delay');
    assert.ok(css.includes('--popover-hide-delay: 120ms;'), 'CSS defaults to the shared close/follow delay');
    const runtime = fs.readFileSync('static_src/js/yomux/50_editor_settings_runtime.js', 'utf8');
    assert.ok(runtime.includes("root.setProperty('--popover-show-delay', `${popoverShowDelayMs}ms`);"), 'settings keep the CSS open-delay token synchronized');
    assert.ok(runtime.includes("root.setProperty('--popover-hide-delay', `${popoverHideDelayMs}ms`);"), 'settings keep the CSS close-delay token synchronized');
    const popoverCss = fs.readFileSync('static_src/css/yomux/20_sessions_popovers.css', 'utf8') + fs.readFileSync('static_src/css/yomux/40_layout_panes_tabs.css', 'utf8');
    assert.equal(popoverCss.includes('ease var(--popover-show-delay)'), false, 'CSS does not add a second hover-open wait');
    assert.equal(popoverCss.includes('ease var(--popover-hide-delay)'), false, 'CSS does not add a second hover-close wait');
  });
  // 'cross-surface host state survives layout, overlays, and terminal transitions' used to be ONE
  // test() spanning 7068 lines, so node reported the whole block as a single result and the first
  // failed assertion silently discarded every later contract in the same body: '9 passed, 1 failed'
  // for ~3500 top-level statements, with all of quick-open unreachable behind a stale menu
  // expectation. It is now an ordered sequence of named checkpoints. State that genuinely flows
  // between checkpoints is declared once in the block below rather than being implicit in one
  // function body; every other local stays inside its own checkpoint. A failed assertion now
  // fails ONLY its own checkpoint and every later checkpoint still runs and still reports.
  let api, changesHtml, changedFilesSource, fileExplorerSource, c9Src, filesTab;
  let appSource, changedOverviewStops, assertNoOverviewStopOverlap, makeOverviewFixtureLines, overview, preferencesCss;
  let diffBundle, preferencesHtml, selection, search, popoverForPosition, popoverStyle;
  let filePopover, diagnostics, menuLabels, menus, fileMenu, appearance;
  let hostPointer, source, css, helpMenu, terminalCopyApi, fetchCalls;
  let terminalSelection, copyShortcutHandler, clearSelectionCount, prevented, stopped, stoppedImmediate;
  let assertPaneTabTraversalRoundTrips, assertStaleTerminalHandlerRoundTrips, screenshotNavApi, screenshotEditor, screenshotNavSlots, rankingCases;
  let rankValues;
  let fileRootApi, contextMenu, detailsPanel, stableTerminalPane, stableFits, fits;
  let scrollContainer, tree, rows, symlinkTree, slots, next;
  let filled, extraPaneItem, finderOnly, finderDropHome, removed, closed;
  let moved, split, killedApi, killedNestedFinderSlots, fullSpanSlots, resizer;
  let event;

  appSource = fs.readFileSync('static/yomux.js', 'utf8');
  const parseOverviewStops = gradient => {
    const stops = [];
    const pattern = /(#[0-9a-f]{6}|transparent)\s+([0-9.]+)%\s+([0-9.]+)%/gi;
    let match = pattern.exec(String(gradient || ''));
    while (match) {
      stops.push({
        color: match[1].toLowerCase(),
        startText: match[2],
        endText: match[3],
        start: Number.parseFloat(match[2]),
        end: Number.parseFloat(match[3]),
      });
      match = pattern.exec(String(gradient || ''));
    }
    return stops;
  };
  changedOverviewStops = gradient => parseOverviewStops(gradient).filter(stop => stop.color !== 'transparent');
  assertNoOverviewStopOverlap = stops => {
    for (let index = 1; index < stops.length; index += 1) {
      assert.equal(stops[index - 1].end <= stops[index].start, true, 'adjacent diff overview stops never overlap');
    }
  };
  makeOverviewFixtureLines = (count, label) => Array.from({length: count}, (_, index) => `${label} ${String(index + 1).padStart(3, '0')}`);
  c9Src = appSource;
  changedFilesSource = appSource;
  fileExplorerSource = fs.readFileSync('static_src/js/yomux/40_file_explorer_files.js', 'utf8') + fs.readFileSync('static_src/js/yomux/45_file_explorer_actions.js', 'utf8');
  preferencesCss = fs.readFileSync('static/yomux.css', 'utf8');

  test('cross-surface host state 01: YO!info and YO!Agent are independent virtual tabs; legacy yoagent/yosup aliases open...', () => {
    api = loadYomux('', ['1', '2']);
    api.setFileExplorerTreeDateModeForTest('date');
    assert.equal(api.TAB_TYPES.map(type => type.key).join(','), 'info,yoagent,chat,chat-media,finder,differ,tabber,search-history,preferences,share,debug,git-diff,image-viewer,file-editor');
    const virtualItems = {
      info: api.infoItemId,
      yoagent: api.yoagentItemId,
      chat: api.chatItemId,
      'chat-media': 'chat-media:https://example.test/image.png',
      finder: api.finderItemId,
      differ: api.differItemId,
      tabber: api.tabberItemId,
      'search-history': api.searchHistoryItemId,
      preferences: api.prefsItemId,
      debug: api.debugPaneItemId,
    };
    const virtualTypes = api.TAB_TYPES.filter(type => Object.hasOwn(virtualItems, type.key));
    assert.equal(virtualTypes.length, Object.keys(virtualItems).length, 'all virtual panels are registered through the one descriptor factory');
    for (const type of virtualTypes) {
      const item = virtualItems[type.key];
      assert.equal(api.tabTypeForItem(item), type, `${type.key} retains its canonical item matcher`);
      for (const alias of type.aliases || []) assert.equal(api.tabTypeForParam(alias), type, `${type.key} retains URL alias ${alias}`);
      const descriptor = {
        param: type.param(item),
        label: type.label(item),
        shortLabel: type.shortLabel(item),
        terminalTitle: type.terminalTitle(item),
        detail: type.detail(item),
        className: type.className(item),
        icon: type.icon,
        minWidth: type.minWidth(item),
        prunePriority: type.prunePriority(item),
        rowHtml: type.rowHtml(item, {}).includes('pane-tab'),
        createPanel: typeof type.createPanel,
        relocalize: typeof type.relocalize,
        renderAttached: typeof type.renderAttached,
        cleanup: typeof type.cleanup,
        focusSearch: typeof type.focusSearch,
        popoutDisabledReason: typeof type.popoutDisabledReason === 'function' ? type.popoutDisabledReason(item) : '',
      };
      assert.ok(descriptor.label && descriptor.shortLabel && descriptor.terminalTitle && descriptor.detail, `${type.key} retains visible descriptor fields`);
      assert.equal(descriptor.rowHtml, true, `${type.key} keeps the shared virtual pane row renderer unless explicitly specialized`);
      assert.equal(descriptor.createPanel, 'function', `${type.key} retains its panel factory`);
      assert.equal(descriptor.minWidth > 0, true, `${type.key} retains a positive minimum width`);
      assert.equal(descriptor.prunePriority, 0, `${type.key} retains the virtual-pane prune priority`);
      if (!type.canPopout && !type.popoutRenderer && !type.openPopout) assert.ok(descriptor.popoutDisabledReason, `${type.key} inherits an interactive popout explanation`);
    }
    const englishDebugLabel = api.tabTypeForItem(api.debugPaneItemId).label(api.debugPaneItemId);
    api.i18nSetCatalogForTest('zh-Hant', JSON.parse(fs.readFileSync('static/locales/zh-Hant.json', 'utf8')));
    api.setActiveLocaleForTest('zh-Hant');
    assert.notEqual(api.tabTypeForItem(api.debugPaneItemId).label(api.debugPaneItemId), englishDebugLabel, 'virtual descriptor labels stay lazy across locale changes');
    api.setActiveLocaleForTest('en');
    assert.equal(api.debugModeEnabledForTest(), false, 'JS Debug pane is off without the debug=1 URL flag');
    assert.equal(api.resolveLayoutItem('debug'), api.debugPaneItemId, 'debug layout item resolves to the normal YO!stats tab');
    for (const legacy of ['cost', 'yocost', 'yo!cost', 'yo-cost', api.yocostItemId]) {
      assert.equal(api.resolveLayoutItem(legacy), api.debugPaneItemId, `legacy ${legacy} layout input migrates to YO!stats`);
    }
    assert.equal(api.tabTypeForItem(api.yocostItemId), null, 'the retired YO!cost item id is not a duplicate live tab type');
    assert.equal(api.fileIndexStatusFromPayloadForTest({ready: true, state: 'ready'}), 'ready', 'ready file indexes stop polling');
    assert.equal(api.fileIndexStatusFromPayloadForTest({ready: true, state: 'ready', freshness: 'fresh'}), 'ready', 'ready file indexes stop polling');
    assert.equal(api.fileIndexStatusFromPayloadForTest({ready: true, state: 'too_large', too_large: true, coverage: 'partial'}), 'too_large', 'capped file indexes remain visibly partial');
    assert.equal(api.fileIndexStatusFromPayloadForTest({ready: false, state: 'building'}), 'building', 'building file indexes keep polling');
    // YO!info and YO!Agent are independent virtual tabs; legacy yoagent/yosup aliases open YO!Agent.
    assert.equal(api.resolveLayoutItem('yoagent'), api.yoagentItemId, 'yoagent alias resolves to the standalone YO!Agent item');
    assert.equal(api.resolveLayoutItem('yosup'), api.yoagentItemId, 'legacy yosup URL param resolves to YO!Agent');
    assert.equal(api.resolveLayoutItem('__yosup__'), api.yoagentItemId, 'legacy yosup item id resolves to YO!Agent');
    assert.equal(api.resolveLayoutItem('__yoagent__'), api.yoagentItemId, 'legacy yoagent item id resolves to YO!Agent');
    api.setFileExplorerModeForTest('files');
    assert.equal(api.resolveLayoutItem('changes'), api.differItemId, 'legacy changes URL param resolves to the independent Differ tab');
    assert.equal(api.fileExplorerModeForTest(), 'diff', 'legacy changes URL param retains the compatibility diff view');
    api.setFileExplorerModeForTest('files');
    assert.equal(api.resolveLayoutItem('__changes__'), api.differItemId, 'legacy changes item id resolves to the independent Differ tab');
    assert.equal(api.fileExplorerModeForTest(), 'diff', 'legacy changes item id retains the compatibility diff view');
    assert.equal(api.resolveLayoutItem('files'), api.fileExplorerItemId, 'files alias still resolves to Finder');
    assert.equal(api.resolveLayoutItem('search'), api.searchHistoryItemId, 'search alias resolves to the Search & Runs pane');
    assert.equal(api.resolveLayoutItem('history'), api.searchHistoryItemId, 'history alias resolves to the Search & Runs pane');
    assert.equal(api.resolveLayoutItem('run-history'), api.searchHistoryItemId, 'run-history alias resolves to the Search & Runs pane');
    assert.equal(api.resolveLayoutItem('info2'), api.infoItemId, 'legacy info2 alias resolves to the one YO!info pane');
    assert.equal(api.resolveLayoutItem('__info2__'), api.infoItemId, 'legacy info2 item id resolves to the one YO!info pane');
    assert.equal(api.itemParam(api.infoItemId), 'info', 'the YO!info pane uses the info param');
    assert.equal(api.itemParam(api.yoagentItemId), 'yoagent', 'the YO!Agent pane uses the yoagent param');
    assert.equal(api.itemParam(api.searchHistoryItemId), 'search-history', 'the Search & Runs pane uses a stable URL param');
    assert.equal(api.tabTypeForItem('__files__'), null, 'legacy Files aliases are URL inputs, not duplicate live tab identities');
    assert.equal(api.tabTypeForItem(api.searchHistoryItemId).key, 'search-history');
    assert.equal(api.tabTypeForItem('__changes__'), null, 'legacy Changes aliases are URL inputs, not duplicate live tab identities');
    assert.equal(api.tabTypeForItem('image:/home/test/screen.png').key, 'image-viewer');
    assert.equal(api.tabTypeForItem('file:/home/test/README.md').key, 'file-editor');
    assert.equal(api.fileItemPath('image:/home/test/screen.png'), '/home/test/screen.png');
    const duplicateEditorItem = api.fileEditorCopyItemFor('/home/test/README.md');
    assert.notEqual(duplicateEditorItem, api.fileEditorItemFor('/home/test/README.md'), 'secondary editor tabs get their own layout item id');
    assert.equal(api.tabTypeForItem(duplicateEditorItem).key, 'file-editor');
    assert.equal(api.fileItemPath(duplicateEditorItem), '/home/test/README.md', 'secondary editor tabs still map to the same backing file path');
    assert.equal(api.resolveLayoutItem(duplicateEditorItem), duplicateEditorItem, 'secondary editor tab ids restore from the layout URL');
    const differPreviewItem = api.fileEditorDiffPreviewItemFor('/home/test/README.md');
    assert.equal(api.tabTypeForItem(differPreviewItem).key, 'file-editor');
    assert.equal(api.fileItemPath(differPreviewItem), '/home/test/README.md', 'Differ preview tabs map to the same backing file path');
    assert.equal(api.resolveLayoutItem(differPreviewItem), differPreviewItem, 'Differ preview tab ids restore from the layout URL');
    api.setSessionFilesPayloadForTest({
      session: '1',
      loaded: true,
      errors: [],
      refs_by_repo: {'/repo/app': [{ref: 'abc123def456', short: 'abc123d', subject: 'older base commit'}]},
      repos: [{repo: '/repo/app', count: 3, touched_count: 4, added: 12_345, removed: 555_000, behind: 0, ahead: 2}],
      files: [
        {session: '1', agent: 'codex', repo: '/repo/app', path: 'README.md', abs_path: '/repo/app/README.md', mtime: 100, added: 2, removed: 1},
        {session: '1', agent: 'codex', status: 'A', repo: '/repo/app', path: 'src/new.py', abs_path: '/repo/app/src/new.py', mtime: 200, added: 8, removed: 0, diff_tracked: true},
        {session: '1', agent: 'codex', status: '?', repo: '/repo/app', path: 'src/raw.txt', abs_path: '/repo/app/src/raw.txt', mtime: 220, added: 4, removed: 0, diff_tracked: false},
        {session: '1', agent: 'codex', status: 'T', repo: '/repo/app', path: 'src/touched-only.py', abs_path: '/repo/app/src/touched-only.py', mtime: 300, added: 0, removed: 0, source: 'transcript'},
      ],
    });
    api.setFileExplorerModeForTest('diff');
    changesHtml = api.fileExplorerChangesPanelHtml();
    assert.ok(changesHtml.includes('/repo/app'));
    const repoHeadStart = changesHtml.indexOf('changes-repo-head');
    const repoHead = changesHtml.slice(repoHeadStart, changesHtml.indexOf('</button>', repoHeadStart));
    assert.ok(/changes-repo-caret[\s\S]*changes-repo-title[^>]*>\/repo\/app<[\s\S]*changes-repo-totals[\s\S]*changes-diff-add[^>]*>\+12K<\/span>[\s\S]*changes-diff-remove[^>]*>-555K<\/span>[\s\S]*changes-repo-count[^>]*>3<\/span>/.test(repoHead), 'repo disclosure header shows repo name, consistently compacted line totals, and file count');
    assert.equal(/Behind|Ahead/.test(repoHead), false, 'ahead/behind stays out of the repo disclosure header');
    assert.ok(changesHtml.includes('1 repo, 3 files changed in &#39;1&#39;'), 'Finder diff summary names repo count, file count, and session explicitly');
    assert.ok(changesHtml.includes('Compare:'), 'Differ labels the inline ref controls as Compare');
    api.setSessionFilesLoadingForTest(true);
    const inlineLoadingHtml = api.fileExplorerChangesPanelHtml();
    assert.equal(inlineLoadingHtml.includes('class="changes-comparison-head"'), false, 'ref-change loading does not replace the Compare row with a top-level status');
    assert.match(inlineLoadingHtml, /changes-repo-refs-main[\s\S]*diff-ref-inline[\s\S]*diff-ref-inline-reset[\s\S]*changes-repo-refs-detail[\s\S]*changes-repo-inline-loading[\s\S]*changes-loading/, 'ref-change loading appears directly below the Compare and Reset row');
    api.setSessionFilesLoadingForTest(false);
    const comparisonSummaryStart = changesHtml.indexOf('class="changes-comparison-summary"');
    const comparisonSummary = changesHtml.slice(comparisonSummaryStart, changesHtml.indexOf('</div>', comparisonSummaryStart));
    assert.equal(/changes-summary-totals|changes-diff-add|changes-diff-remove|changes-repo-count/.test(comparisonSummary), false, 'Finder diff summary does not repeat global +line/-line/file totals');
  });

  test('cross-surface host state 02: D4: a per-agent transcript-missing message arrives in payload.warnings (NOT...', () => {
    const visibleSlots = api.emptyLayoutSlots();
    visibleSlots[api.layoutTreeKey] = api.leafNode('left');
    visibleSlots.left = api.paneStateWithTabs([api.differItemId], api.differItemId);
    api.setLayoutSlotsForTest(visibleSlots);
    // D4: a per-agent transcript-missing message arrives in payload.warnings (NOT payload.errors) and must
    // render as a non-blocking changes-warning notice while valid changed files/repos still render.
    api.setSessionFilesPayloadForTest({
      session: '3', loaded: true, errors: [],
      warnings: ['codex transcript not found by process fd or cwd'],
      refs_by_repo: {}, repos: [{repo: '/repo/app', count: 1, added: 1, removed: 0}],
      files: [{session: '3', agent: 'codex', repo: '/repo/app', path: 'a.py', abs_path: '/repo/app/a.py', mtime: 100, added: 1, removed: 0}],
    });
    api.setFileExplorerModeForTest('diff');
    const warnHtml = api.fileExplorerChangesPanelHtml();
    assert.ok(warnHtml.includes('<div class="changes-warning">codex transcript not found by process fd or cwd</div>'), 'a per-agent transcript-missing message renders as a non-blocking changes-warning notice');
    assert.equal(warnHtml.includes('class="changes-error"'), false, 'a non-blocking warning is NOT rendered as a red changes-error');
    assert.ok(warnHtml.includes('/repo/app'), 'the valid changed repo still renders alongside the warning (not blocked)');
    api.setSessionFilesPayloadForTest({session: '2', loaded: false, errors: [], refs_by_repo: {}, repos: [], files: []});
    api.setSessionFilesLoadingForTest(true);
    const loadingDifferHtml = api.fileExplorerChangesPanelHtml();
    assert.ok(/changes-loading[\s\S]*loading 2[\s\S]*moving-ellipsis changes-loading-dots/.test(loadingDifferHtml), 'Differ loading state uses the session label and shared moving dots');
    assert.equal(loadingDifferHtml.includes('changes-loading-yolo'), false, 'Differ loading state does not render a circular YO spinner');
    assert.equal(loadingDifferHtml.includes('not loaded'), false, 'Differ loading state does not flash "not loaded" while a session switch fetch is in flight');
    api.setSessionFilesPayloadForTest({
      session: '3',
      loaded: true,
      refreshing: true,
      errors: [],
      refs_by_repo: {},
      repos: [{repo: '/home/test/parser-toolkits3', count: 0, touched_count: 0, added: 0, removed: 0}],
      files: [],
    });
    api.setSessionFilesLoadingForTest(false);
    const refreshingHtml = api.fileExplorerChangesPanelHtml();
    assert.ok(/changes-loading[\s\S]*loading 3[\s\S]*moving-ellipsis changes-loading-dots/.test(refreshingHtml), 'Differ rooted local-refresh placeholders render as loading until real results arrive');
    assert.equal(refreshingHtml.includes('No Differ results for this session.'), false, 'Differ rooted local-refresh placeholders do not claim the dirty repo has a completed empty result');
    api.setSessionFilesPayloadForTest({
      session: '4',
      loaded: true,
      refreshing: true,
      errors: [],
      refs_by_repo: {},
      repos: [],
      files: [],
    });
    const rootlessRefreshingHtml = api.fileExplorerChangesPanelHtml();
    assert.ok(/changes-loading[\s\S]*loading 4[\s\S]*moving-ellipsis changes-loading-dots/.test(rootlessRefreshingHtml), 'Differ rootless local-refresh placeholders still render as loading instead of a misleading empty result');
    assert.equal(rootlessRefreshingHtml.includes('No Differ results for this session.'), false, 'Differ rootless local-refresh placeholders do not render a completed empty state');
    api.setSessionFilesLoadingForTest(false);
    api.setFileExplorerModeForTest('diff');
    api.setFileExplorerChangesSelectedSessionForTest('1');
    api.setSessionFilesCachePayloadForTest('2', {
      session: '2',
      loaded: true,
      errors: [],
      refs_by_repo: {},
      repos: [{repo: '/repo/cached', count: 1, touched_count: 1, added: 1, removed: 0}],
      files: [{session: '2', agent: 'codex', status: 'M', repo: '/repo/cached', path: 'cached-visible.py', abs_path: '/repo/cached/cached-visible.py', mtime: 500, added: 1, removed: 0}],
    });
    let cachedRefreshUrl = '';
    api.setFetchForTest(url => {
      cachedRefreshUrl = String(url);
      return new Promise(() => {});
    });
    const mountedChangesPanel = api.testElementForId('mounted-changes-panel');
    mountedChangesPanel.className = 'file-explorer-changes-panel';
    api.setDocumentQuerySelectorForTest(selector => selector === '.file-explorer-changes-panel' ? mountedChangesPanel : null);
    api.setDocumentQuerySelectorAllForTest(() => []);
    assert.equal(api.noteFileExplorerChangesSessionInteractionForTest('2'), true, 'cached Differ switch still changes the selected session');
    api.setDocumentQuerySelectorForTest(() => null);
    api.setDocumentQuerySelectorAllForTest(() => []);
    const cachedSwitchHtml = api.fileExplorerChangesPanelHtml();
    assert.equal(cachedSwitchHtml.includes('changes-loading'), false, 'cached Differ switch keeps rendered rows instead of showing the loading state');
    assert.ok(cachedSwitchHtml.includes('cached-visible.py'), 'cached Differ switch renders the cached changed-file rows immediately');
    assert.ok(cachedRefreshUrl.includes('/api/session-files?') && cachedRefreshUrl.includes('session=2') && !cachedRefreshUrl.includes('force=1'), 'cached Differ switch lets the server serve last-known-good and coalesce any stale refresh');
    api.setFileExplorerModeForTest('files');
    api.setFileExplorerChangesSelectedSessionForTest('1');
    api.setSessionFilesPayloadForTest({session: '1', loaded: true, errors: [], refs_by_repo: {}, repos: [{repo: '/repo/current'}], files: []});
    api.setSessionFilesCachePayloadForTest('2', {
      session: '2',
      loaded: true,
      errors: [],
      refs_by_repo: {},
      repos: [{repo: '/repo/cached-finder', count: 1, touched_count: 1, added: 1, removed: 0}],
      files: [{session: '2', agent: 'codex', status: 'M', repo: '/repo/cached-finder', path: 'cached-finder-visible.py', abs_path: '/repo/cached-finder/cached-finder-visible.py', mtime: 600, added: 1, removed: 0}],
    });
    let cachedFinderRefreshUrl = '';
    api.setFetchForTest(url => {
      cachedFinderRefreshUrl = String(url);
      return new Promise(() => {});
    });
    api.setDocumentQuerySelectorForTest(selector => selector === '.file-explorer-changes-panel' ? mountedChangesPanel : null);
    api.setDocumentQuerySelectorAllForTest(() => []);
    assert.equal(api.noteFileExplorerChangesSessionInteractionForTest('2'), true, 'cached Finder switch still changes the selected session');
    api.setDocumentQuerySelectorForTest(() => null);
    api.setDocumentQuerySelectorAllForTest(() => []);
    const cachedFinderPayload = api.sessionFilesPayloadForTest();
    assert.equal(cachedFinderPayload.session, '2', 'cached Finder switch applies the target session payload immediately');
    assert.equal(cachedFinderPayload.repos[0].repo, '/repo/cached-finder', 'cached Finder switch uses the cached target repo before the fresh fetch resolves');
    assert.ok(api.fileExplorerChangesPanelHtml().includes('cached-finder-visible.py'), 'cached Finder switch renders the embedded Differ rows immediately');
    assert.ok(cachedFinderRefreshUrl.includes('/api/session-files?') && cachedFinderRefreshUrl.includes('session=2') && !cachedFinderRefreshUrl.includes('force=1'), 'cached Finder switch lets the server serve last-known-good and coalesce any stale refresh');
    api.setSessionFilesPayloadForTest({session: '2', loaded: false, errors: [], refs_by_repo: {}, repos: [], files: []});
    api.setSessionFilesLoadingForTest(true);
    const loadingEmbeddedDifferHtml = api.fileExplorerChangesPanelHtml({view: 'finder'});
    assert.ok(/changes-comparison-head compact[\s\S]*changes-loading[\s\S]*loading 2[\s\S]*moving-ellipsis changes-loading-dots/.test(loadingEmbeddedDifferHtml), 'embedded Finder Differ loading header uses the same moving-dot indicator');
    assert.equal(loadingEmbeddedDifferHtml.includes('changes-loading-yolo'), false, 'embedded Finder Differ loading header does not render a circular YO spinner');
    assert.equal(loadingEmbeddedDifferHtml.includes('not loaded'), false, 'embedded Finder Differ loading header does not flash "not loaded"');
    api.setFileExplorerModeForTest('diff');
    api.setSessionFilesLoadingForTest(false);
    api.setSessionFilesPayloadForTest({
      session: '1',
      loaded: true,
      errors: [],
      refs_by_repo: {'/repo/app': [{ref: 'abc123def456', short: 'abc123d', subject: 'older base commit'}]},
      repos: [{repo: '/repo/app', count: 3, touched_count: 4, added: 10, removed: 1, behind: 0, ahead: 2}],
      files: [
        {session: '1', agent: 'codex', repo: '/repo/app', path: 'README.md', abs_path: '/repo/app/README.md', mtime: 100, added: 2, removed: 1},
        {session: '1', agent: 'codex', status: 'A', repo: '/repo/app', path: 'src/new.py', abs_path: '/repo/app/src/new.py', mtime: 200, added: 8, removed: 0, diff_tracked: true},
        {session: '1', agent: 'codex', status: '?', repo: '/repo/app', path: 'src/raw.txt', abs_path: '/repo/app/src/raw.txt', mtime: 220, added: 4, removed: 0, diff_tracked: false},
        {session: '1', agent: 'codex', status: 'T', repo: '/repo/app', path: 'src/touched-only.py', abs_path: '/repo/app/src/touched-only.py', mtime: 300, added: 0, removed: 0, source: 'transcript'},
      ],
    });
    assert.ok(/changes-repo-refs[\s\S]*changes-repo-compare-title[\s\S]*Compare:[\s\S]*data-diff-ref-from[\s\S]*to[\s\S]*data-diff-ref-to/.test(changesHtml), 'Finder diff shows a per-repo Compare row with inline FROM/TO controls');
    assert.equal((changesHtml.match(/repo, 3 files changed in &#39;1&#39;/g) || []).length, 1, '#24: the repo/file-count summary appears exactly once (in the comparison card), not duplicated in the toolbar');
    assert.equal(changesHtml.includes('class="changes-summary"'), false, '#24: the standalone toolbar summary duplicate is removed');
    assert.ok(changesHtml.includes('class="changes-comparison-summary"'), '#24: the summary lives in the comparison card');
    assert.equal(changesHtml.includes('touched-only.py'), false, 'Differ hides transcript-only T rows that have no real diff');
    const fullToolbarSlice = changesHtml.slice(changesHtml.indexOf('changes-toolbar'), changesHtml.indexOf('</div>', changesHtml.indexOf('changes-toolbar')));
    assert.equal(fullToolbarSlice.includes('data-session-files-session'), false, 'full Differ body toolbar no longer repeats the Session dropdown');
    assert.ok(/data-file-explorer-tree-sort[\s\S]*data-file-explorer-tree-dates[\s\S]*data-session-files-refresh/.test(fullToolbarSlice), 'full Differ body toolbar keeps Sort, date mode, and Reload');
    assert.ok(/data-file-explorer-tree-dates[\s\S]*data-file-tree-expand-collapse-all="expand"[\s\S]*data-file-tree-expand-collapse-all="collapse"[\s\S]*data-session-files-refresh/.test(fullToolbarSlice), 'full Differ body toolbar orders Date, Expand all, Collapse all, Reload');
    assert.ok(changesHtml.includes('Behind 0 commits'), 'Finder diff shows behind count');
    assert.ok(changesHtml.includes('Ahead 2 commits'), 'Finder diff shows ahead count');
    assert.ok(changesHtml.includes('file-tree-name">src'), 'Finder diff groups nested paths under folders');
    assert.ok(changesHtml.includes('data-changes-folder-toggle="/repo/app/src"'), 'Changes tree folders are collapsible by a stable key');
    assert.ok(changesHtml.includes('data-open-change-directory="/repo/app/src"'), 'Changes tree folders carry the absolute directory path for the context menu');
    assert.ok(changesHtml.includes('data-change-rel="src"'), 'Changes tree folders carry the relative directory path for copy');
    assert.ok(changesHtml.includes('data-open-change-file="/repo/app/src/new.py"'), 'file leaves keep the open-file action');
    assert.ok(changesHtml.includes('changes-diff-add">+8</span>'), 'changed-file rows include green added counts');
    assert.ok(changesHtml.includes('changes-diff-add-neutral">+4</span>'), 'non-git-diff raw added counts stay visible but neutral');
    assert.ok(changesHtml.includes('changes-file-agent'), 'changed-file rows show the agent icon slot');
    assert.ok(changesHtml.includes('file-tree-row kind-file git-modified has-agent'), 'changed-file rows use the shared file-tree row renderer and inline-agent layout');
    assert.ok(/file-tree-git-status"[^>]*title="M: modified"[^>]*aria-label="M: modified"[^>]*>M<\/span>/.test(changesHtml), 'changed-file rows show and label the M status badge in the shared file-tree status slot');
    assert.ok(/file-tree-git-status"[^>]*title="A: added"[^>]*aria-label="A: added"[^>]*>A<\/span>/.test(changesHtml), 'added changed-file rows label the A status badge');
    assert.ok(changesHtml.includes('changes-diff-file-label">files</span>'), 'Differ directories label their signed added/deleted file counts through the shared diff metadata slot');
    assert.equal(changesHtml.includes('file-tree-dir-count">2</span>'), false, 'a Differ directory with a signed file count does not repeat the same total as a bare count');
    assert.ok(changesHtml.includes('file-tree-icon'), 'changed-file rows show a file-type icon slot');
    assert.ok(changesHtml.includes('file-tree-date'), 'changed-file rows wrap the date for skinny styling');
    assert.ok(/class="file-tree-row kind-dir[^"]*"[^>]*data-path="\/repo\/app\/src"[\s\S]*<span class="file-tree-date"[^>]*>[^<]+<\/span>/.test(changesHtml), 'Differ directory rows show the same non-empty date slot as Finder');
    assert.ok(/class="[^"]*file-explorer-date-toggle[^"]*changes-date-toggle[^"]*active[^"]*"[^>]*data-file-explorer-tree-dates[^>]*>Date<\/button>/.test(changesHtml), 'Finder diff toolbar exposes the active-colored shared Finder date-mode button');
    const collapseToggleHtml = api.fileExplorerChangesCollapseToggleHtml();
    assert.ok(collapseToggleHtml.includes('data-session-files-collapse-toggle'), 'Differ collapse helper still exposes collapse/expand all behavior for legacy callers');
    assert.ok(collapseToggleHtml.includes('Collapse all'), 'Differ collapse helper starts in collapse-all state');
    assert.equal(collapseToggleHtml.includes('▤'), false, 'Differ collapse toggle does not use the old square-looking Finder icon');
    assert.equal(api.fileExplorerChangesAllReposCollapsedForTest(), false, 'Differ repos start expanded');
    api.toggleAllFileExplorerChangesForTest();
    assert.equal(api.fileExplorerChangesAllReposCollapsedForTest(), true, 'Differ collapse toggle collapses every repo');
    assert.equal(api.fileExplorerChangesPanelHtml().includes('data-open-change-file="/repo/app/src/new.py"'), false, 'collapsed Differ repo hides file leaves');
    assert.ok(api.fileExplorerChangesCollapseToggleHtml().includes('Expand all'), 'Differ collapse toggle switches to expand-all state');
    api.toggleAllFileExplorerChangesForTest();
    assert.equal(api.fileExplorerChangesAllReposCollapsedForTest(), false, 'Differ collapse toggle expands every repo again');
    assert.ok(api.fileExplorerChangesPanelHtml().includes('data-open-change-file="/repo/app/src/new.py"'), 'expanded Differ repo shows file leaves again');
    api.setChangesFolderCollapsedForTest(['/repo/app/src']);
    const collapsedChangesHtml = api.fileExplorerChangesPanelHtml();
    assert.ok(collapsedChangesHtml.includes('file-tree-row kind-dir collapsed'), 'collapsed changed-file folders keep their state');
    assert.equal(collapsedChangesHtml.includes('data-open-change-file="/repo/app/src/new.py"'), false, 'collapsed changed-file folders hide file leaves');
    const differExpandCollapseSource = {closest: selector => selector === '.file-explorer-changes-panel' ? {} : null};
    api.setAllFileTreeDirectoriesExpandedForTest(differExpandCollapseSource, false);
    assert.deepStrictEqual(canonical(api.changesRepoCollapsedForTest()), ['/repo/app'], 'Differ Collapse all collapses every repo root section');
    assert.deepStrictEqual(canonical(api.changesFolderCollapsedForTest()), ['/repo/app/src'], 'Differ Collapse all records every changed directory row as collapsed');
    assert.equal(api.fileExplorerChangesPanelHtml().includes('data-open-change-file="/repo/app/src/new.py"'), false, 'Differ Collapse all hides changed file leaves');
    api.setAllFileTreeDirectoriesExpandedForTest(differExpandCollapseSource, true);
    assert.deepStrictEqual(canonical(api.changesRepoCollapsedForTest()), [], 'Differ Expand all expands repo root sections');
    assert.deepStrictEqual(canonical(api.changesFolderCollapsedForTest()), [], 'Differ Expand all expands changed directory rows');
    assert.ok(api.fileExplorerChangesPanelHtml().includes('data-open-change-file="/repo/app/src/new.py"'), 'Differ Expand all shows changed file leaves');
    api.setChangesFolderCollapsedForTest([]);
    assert.ok(changesHtml.includes('data-diff-ref-from'), 'Finder diff exposes FROM ref picker');
    assert.ok(changesHtml.includes('data-diff-ref-to'), 'Finder diff exposes TO ref picker');
    assert.ok(changesHtml.includes('data-diff-ref-input'), 'Finder diff exposes text ref pickers');
    assert.ok(changesHtml.includes('data-diff-ref-reset'), 'Finder diff exposes the shared FROM/TO reset button');
    assert.ok(changesHtml.includes(`aria-label="${api.t('diff.ref.reset')}"`), 'Diff reset buttons carry an aria-label');
    assert.ok(/<input(?=[^>]*data-diff-ref-from)(?=[^>]*aria-haspopup="listbox")[^>]*>/.test(changesHtml), 'Finder diff FROM ref picker is a text input with the compact suggestion popup');
    assert.ok(/<input(?=[^>]*data-diff-ref-to)(?=[^>]*aria-haspopup="listbox")[^>]*>/.test(changesHtml), 'Finder diff TO ref picker is a text input with the compact suggestion popup');
    assert.equal(/<input(?=[^>]*data-diff-ref-from)(?=[^>]*list=)[^>]*>/.test(changesHtml), false, 'FROM ref picker does not use the browser-native datalist popup');
    assert.equal(/<datalist/.test(changesHtml), false, 'diff ref pickers render no native datalist menu');
  });

  test('cross-surface host state 03: C6: the FROM/TO controls are now scoped to each repo header (data-diff-ref-repo), not...', () => {
    // C6: the FROM/TO controls are now scoped to each repo header (data-diff-ref-repo), not one global pair.
    assert.ok(changesHtml.includes('data-diff-ref-repo="/repo/app"'), 'C6: each repo header carries its own scoped FROM/TO controls');
    const toolbarSlice = changesHtml.slice(changesHtml.indexOf('changes-toolbar'), changesHtml.indexOf('</div>', changesHtml.indexOf('changes-toolbar')));
    assert.equal(toolbarSlice.includes('data-diff-ref'), false, 'C6: the global FROM/TO pair is gone from the Changes toolbar (now per-repo)');
    assert.ok(changesHtml.includes('changes-repo-compare-title'), 'C6: each repo header shows its own comparison title');
    // C6: per-repo suggestions — an unknown repo offers only HEAD as a FROM base (no cross-repo SHAs).
    assert.equal(api.diffRefFromSuggestions('/no/such/repo').length, 1, 'C6: an unknown repo offers only HEAD as a FROM base');
    assert.equal(/<select[^>]*data-diff-ref-from/.test(changesHtml), false, 'FROM control is a text input, not a select');
    assert.equal(/<select[^>]*data-diff-ref-to/.test(changesHtml), false, 'TO control is a text input, not a select');
    assert.ok(api.diffRefFromSuggestions('/repo/app').some(item => item.subject === 'older base commit'), 'Finder diff FROM picker has recent commit subjects available to the popup');
    assert.equal(api.diffRefFromSuggestions().some(item => item.ref === 'current'), false, 'FROM picker does not suggest current as the older base');
    assert.equal(api.diffRefToSuggestions('HEAD').map(item => item.ref).join(','), 'current', 'TO picker only offers refs newer than the selected FROM base');
    api.setDiffRefsByRepoForTest('/repo/app', {from: '611d3bb', to: '56c8fc4'});
    assert.equal(api.fileRepoForPath('/repo/app/README.md'), '/repo/app', 'C6: editor diff refs use the exact changed-file repo when the file is in the Modified-files payload');
    api.setSessionFilesPayloadForTest({session: '1', loaded: true, errors: [], refs_by_repo: {}, repos: [{repo: '/repo/app'}], files: []});
    assert.equal(api.fileRepoForPath('/repo/app/src/unchanged.py'), '/repo/app', 'C6: editor diff refs can infer the repo from the Modified-files repo header even when the file row is absent');
    api.setSessionFilesPayloadForTest({session: '1', loaded: true, errors: [], refs_by_repo: {}, repos: [], files: []});
    api.setOpenFileStateForTest('/repo/app/src/unchanged.py', {kind: 'text', diffRepo: '/repo/app'});
    const loadedEditorRepo = api.fileRepoForPath('/repo/app/src/unchanged.py');
    assert.equal(loadedEditorRepo, '/repo/app', 'C6: editor diff refs fall back to the repo returned by a previous /api/fs/diff payload');
    assert.equal(api.diffRefParams(loadedEditorRepo).from, '611d3bb', 'C6: an editor-only diff repo still picks the repo-scoped FROM ref');
    assert.equal(api.diffRefParams(loadedEditorRepo).to, '56c8fc4', 'C6: an editor-only diff repo still picks the repo-scoped TO ref');
    const duplicateShaOptions = api.diffRefSelectOptionsHtml('abc123def4567890', {suggestions: [{ref: 'abc123d', short: 'abc123d', subject: 'same commit'}]});
    assert.equal((duplicateShaOptions.match(/<option/g) || []).length, 1, 'diff ref picker dedupes full SHA and short SHA for the same commit');
    assert.equal(duplicateShaOptions.includes('selected ref'), false, 'diff ref picker does not add a synthetic duplicate for a selected SHA already in suggestions');
    api.setDiffRefsByRepoForTest('/repo/app', null);
    api.setSessionFilesPayloadForTest({
      session: '1',
      loaded: true,
      errors: [],
      refs_by_repo: {'/repo/app': [
        {ref: 'HEAD', short: 'abc123d/HEAD origin/main main', subject: 'current head commit', commit: 'abc123def4567890', aliases: ['HEAD', 'origin/main', 'main']},
        {ref: 'abc123def4567890', short: 'abc123d/origin/main main', subject: 'current head commit', aliases: ['origin/main', 'main']},
        {ref: '9876543210000000', short: '9876543', subject: 'older commit'},
      ]},
      repos: [{repo: '/repo/app', count: 0, touched_count: 0, added: 0, removed: 0, from_ref: 'HEAD', to_ref: 'current'}],
      files: [],
    });
    const collapsedHeadRefs = api.diffRefFromSuggestions('/repo/app');
    assert.deepEqual(collapsedHeadRefs.map(item => item.short), ['abc123d/HEAD origin/main main', '9876543'], 'Differ FROM refs collapse duplicate HEAD and head-SHA entries into one labeled ref');
    assert.deepEqual(collapsedHeadRefs[0].aliases, ['HEAD', 'origin/main', 'main'], 'Differ FROM refs preserve all same-commit aliases on the collapsed HEAD row');
    assert.deepEqual(api.diffRefPopoverItems('origin/main', {compact: true, suggestions: collapsedHeadRefs}).map(item => item.short), ['abc123d/HEAD origin/main main'], 'Differ ref popup searches same-commit branch aliases');
    assert.equal(api.diffRefPopoverItems('', {compact: true, suggestions: collapsedHeadRefs, showAll: true}).some(item => item.short === 'abc123d'), false, 'Differ ref popup does not keep the duplicate short-SHA row for HEAD');
    const collapsedDifferHtml = api.fileExplorerChangesPanelHtml();
    assert.ok(/<input(?=[^>]*data-diff-ref-from)(?=[^>]*value="HEAD")[^>]*>/.test(collapsedDifferHtml), 'Differ comparison row keeps HEAD concise while its picker carries same-commit branch aliases');
    const historyHeadPath = '/repo/app/src/history-head.md';
    api.setOpenFileStateForTest(historyHeadPath, {
      kind: 'text',
      gitTracked: true,
      gitHasHistory: true,
      gitHistory: [
        {ref: 'HEAD', short: 'abc123d/HEAD origin/main main', subject: 'current head commit', commit: 'abc123def4567890', aliases: ['HEAD', 'origin/main', 'main']},
        {ref: 'abc123def4567890', short: 'abc123d/origin/main main', subject: 'current head commit', aliases: ['origin/main', 'main']},
        {ref: '9876543210000000', short: '9876543', subject: 'older commit'},
      ],
    });
    const collapsedEditorRefs = api.diffRefControlsHtml({compact: true, repo: '/repo/app', path: historyHeadPath});
    assert.ok(/<input(?=[^>]*data-diff-ref-from)(?=[^>]*value="HEAD")[^>]*>/.test(collapsedEditorRefs), 'Diff Editor ref toolbar keeps the collapsed HEAD label concise');
    assert.equal(collapsedEditorRefs.includes('/HEAD origin/main main'), false, 'Diff Editor ref toolbar does not show branch aliases in the selected control');
    assert.deepEqual(api.diffRefPopoverSubjectPartsForTest(collapsedHeadRefs[0]), {description: '[origin/main] [main] current head commit', pr: ''}, 'HEAD picker descriptions expose all same-commit branch aliases as bracketed labels');
    const manyDiffRefs = Array.from({length: 120}, (_, index) => ({ref: `${String(index).padStart(7, 'a')}abcdef`, short: `r${index}`, subject: `commit ${index}`}));
    changedFilesSource = fs.readFileSync('static/yomux.js', 'utf8');
    fileExplorerSource = (fs.readFileSync('static_src/js/yomux/40_file_explorer_files.js', 'utf8') + fs.readFileSync('static_src/js/yomux/45_file_explorer_actions.js', 'utf8'));
    assert.equal(api.diffRefPopoverItems('', {compact: true, suggestions: manyDiffRefs, showAll: true}).length, 12, 'compact diff-ref popups are capped to avoid huge menus');
    assert.equal(api.diffRefPopoverItems('', {compact: false, suggestions: manyDiffRefs, showAll: true}).length, 18, 'full diff-ref popups are capped to a compact menu size');
    assert.deepEqual(api.diffRefPopoverItems('commit 117', {compact: true, suggestions: manyDiffRefs}).map(item => item.subject), ['commit 117'], 'typing filters the diff-ref popup to matching refs/subjects');
    assert.ok(/function diffRefComparisonLineHtml[\s\S]*diffRefResetButtonHtml\(refs,\s*'diff-ref-inline-reset'\)/.test(changedFilesSource), 'Differ uses the shared reset button helper with its right-aligned row class');
    assert.ok(/function diffRefControlsHtml[\s\S]*diffRefResetButtonHtml\(refs\)/.test(changedFilesSource), 'compact Editor FROM/TO controls use the shared reset button helper');
    assert.ok(/function diffRefResetButtonHtml[\s\S]*t\('common\.reset'\)[\s\S]*<\/button>/.test(changedFilesSource), 'Diff reset button visibly says Reset');
    assert.equal(/function diffRefResetButtonHtml[\s\S]*>⇤<\/button>/.test(changedFilesSource), false, 'Diff reset button does not use a glyph-only label');
    assert.equal(/function diffRefResetButtonHtml[\s\S]*>↺<\/button>/.test(changedFilesSource), false, 'Diff reset button does not use the reload-looking circular arrow');
    assert.ok(/diffRefReset\.closest\('\[data-diff-ref-controls\]'\)[\s\S]*diffRefReset\.parentElement\?\.querySelector/.test(changedFilesSource), 'Differ reset continues to resolve its sibling controls after right alignment');
    assert.ok(/function commitDiffRefControls[\s\S]*dataset\?\.diffRefPath[\s\S]*setRepoDiffRefs\(repo, fromInput\?\.value, toInput\?\.value, \{path\}\)/.test(changedFilesSource), 'editor diff ref commits carry the file path so no-history files do not fall back to repo history');
    assert.ok(/function syncDiffRefControlValues[\s\S]*dataset\?\.diffRefPath[\s\S]*diffRefFromSuggestions\(repo, path\)[\s\S]*diffRefToSuggestions\(refs\.from, repo, path\)/.test(changedFilesSource), 'editor diff ref sync keeps using file-scoped history after rerenders');
    assert.ok(/status\.textContent !== statusText[\s\S]*date\.textContent !== dateText/.test(changedFilesSource), 'Differ/Finder metadata slots avoid rewriting unchanged status/date text');
    assert.ok(/setClassNameIfChanged\(icon,[\s\S]*file-icon-dir-indexed/.test(changedFilesSource), 'indexed directory icon class is not rewritten when unchanged');
    // the picker-open is now the shared openDiffRefPickerForInput helper (used by both the
    // changes panel and the file-editor diff-ref toolbar) instead of two inline copies.
    assert.ok(/function openDiffRefPickerForInput\([^)]*\)\s*\{[\s\S]*?showDiffRefPicker\(input, \{showAll: true\}\)/.test(changedFilesSource), 'clicking/focusing a filled ref input still shows available options (via shared openDiffRefPickerForInput)');
    assert.ok(changedFilesSource.includes('openDiffRefPickerForInput(diffRefInput, diffRefInput.closest('), 'changes panel routes ref-input focus/pointer through the shared picker-open helper');
    assert.ok(/const edgePadding = 24[\s\S]*const availableWidth = Math\.max\(280, viewportWidth - edgePadding \* 2\)/.test(changedFilesSource), 'diff-ref popup respects the available viewport width with an edge inset');
    assert.ok(/const width = Math\.min\(availableWidth, Math\.round\(viewportWidth \* \(2 \/ 3\)\)\)/.test(changedFilesSource), 'Differ and editor ref pickers share a responsive two-thirds-browser maximum so full commit descriptions remain readable');
    assert.ok(/document\.addEventListener\('scroll', event =>[\s\S]*const \{node, input\} = diffRefPopoverState[\s\S]*positionDiffRefPopover\(input, context\.compact\)/.test(changedFilesSource), 'scrolling around an open diff-ref popup repositions it instead of closing it');
    const scrollListenersBeforePopover = api.documentListenersForTest('scroll').length;
    const popoverNode = api.ensureDiffRefPopoverForTest();
    assert.equal(api.ensureDiffRefPopoverForTest(), popoverNode, 'diff-ref popover reuses one DOM node');
    assert.equal(api.documentListenersForTest('scroll').length, scrollListenersBeforePopover + 1, 'diff-ref popover installs global listeners once');
    const popoverInput = new TestElement('diff-ref-test-input', 'input');
    popoverInput.dataset.diffRefInput = '';
    popoverInput.dataset.diffRefFrom = '';
    api.setDiffRefPopoverStateForTest(popoverInput, collapsedHeadRefs, -1);
    const arrowEvent = {key: 'ArrowDown', preventDefault() { this.defaultPrevented = true; }};
    assert.equal(api.handleDiffRefPopoverKeydownForTest(arrowEvent, popoverInput), true, 'open popover owns arrow navigation');
    assert.equal(api.diffRefPopoverStateForTest().activeIndex, 0, 'arrow navigation advances the record cursor');
    api.hideDiffRefPopoverForTest();
    assert.deepEqual(canonical(api.diffRefPopoverStateForTest()), {
      activeIndex: -1,
      hasNode: true,
      hidden: true,
      input: null,
      itemCount: 0,
      listenersInstalled: true,
    }, 'hide clears input/items/cursor together while retaining the reusable node/listeners');
    api.setDiffRefPopoverStateForTest(popoverInput, collapsedHeadRefs, 0);
    popoverInput.isConnected = false;
    for (const listener of api.documentListenersForTest('scroll')) listener({target: new TestElement('outside')});
    assert.equal(api.diffRefPopoverStateForTest().input, null, 'scroll cleanup drops a detached owning input');
    for (const name of ['diffRefPopoverInput', 'diffRefPopoverItemsCurrent', 'diffRefPopoverActiveIndex', 'diffRefPopoverListenersInstalled']) {
      assert.equal(fs.readFileSync('static/yomux.js', 'utf8').includes(name), false, `${name} remains retired`);
    }
    assert.equal(changedFilesSource.includes('.showPicker('), false, 'diff refs do not use the browser-native popup API');
    api.setFileExplorerSessionFilesPayloadForTest({
      session: '1',
      loaded: true,
      errors: [],
      refs_by_repo: {'/repo/app': [{ref: 'HEAD', short: 'HEAD', subject: 'base commit'}, {ref: 'current', short: 'current', subject: 'working tree'}]},
      repos: [{repo: '/repo/app', count: 0, touched_count: 1, added: 0, removed: 0, from_ref: 'HEAD', to_ref: 'current', behind: 0, ahead: 0}],
      files: [],
    });
    const emptyExplicitRepoHtml = api.fileExplorerChangesPanelHtml();
    assert.ok(emptyExplicitRepoHtml.includes('/repo/app'), 'Differ keeps an explicit repo section visible even when the selected refs have zero file diffs');
    assert.ok(/changes-repo-refs[\s\S]*data-diff-ref-from[\s\S]*data-diff-ref-to/.test(emptyExplicitRepoHtml), 'empty explicit repo section still exposes FROM/TO controls');
    assert.ok(emptyExplicitRepoHtml.includes('No Differ results for this session.'), 'empty explicit repo section explains that the selected refs have no visible file rows');
    assert.equal(emptyExplicitRepoHtml.includes('data-open-change-file='), false, 'empty explicit repo section does not invent transcript-only file rows');
    api.setFileExplorerSessionFilesPayloadForTest({
      session: '3',
      loaded: true,
      errors: [],
      refs_by_repo: {'/home/test/parser-toolkits3': [{ref: 'HEAD', short: 'HEAD', subject: 'base commit'}, {ref: 'current', short: 'current', subject: 'working tree'}]},
      repos: [{repo: '/home/test/parser-toolkits3', count: 0, touched_count: 0, added: 0, removed: 0, from_ref: 'default', to_ref: 'base', behind: 0, ahead: 0}],
      files: [],
    });
    const emptySessionRepoHtml = api.fileExplorerChangesPanelHtml();
    assert.ok(emptySessionRepoHtml.includes('/home/test/parser-toolkits3'), 'Differ keeps the selected tab repo section visible even when the working-tree diff is empty');
    assert.ok(emptySessionRepoHtml.includes('1 repo, 0 files'), 'empty selected-tab repo still counts as a repo in the Differ summary');
    assert.ok(emptySessionRepoHtml.includes('No Differ results for this session.'), 'empty selected-tab repo explains that it has no visible file rows');
    assert.equal(changedFilesSource.includes("panel.addEventListener('dblclick', async event => {"), false, 'modified-file rows no longer require double-click to open');
    assert.ok(/scope\.ownEvent\('actions-click', panel, 'click', async event => \{[\s\S]*?data-open-change-file[\s\S]*?differTreeInteractionController\.handleClick\(event, panel, \{row\}\)/.test(changedFilesSource), 'single-clicking a Differ file row routes through the shared controller');
    assert.ok(/const differTreeInteractionController = createSharedTreeInteractionController\(\{[\s\S]*selectFromClick\(row, id, event\)[\s\S]*updateFileTreeSelectionFromClick\(row, id \|\| differTreeRowPath\(row\), event\)[\s\S]*activateRow\(row, event\)[\s\S]*openChangedFileInDiff/.test(changedFilesSource), 'the shared Differ controller selects first and opens the reusable diff tab unless it is a modifier-selection click');
    const compactChangeHtml = api.changesGroupsSnapshotHtmlForTest([
      {session: '1', agent: 'codex', status: 'M', repo: '/repo/app', path: 'README.md', abs_path: '/repo/app/README.md', mtime: 100, added: 2, removed: 1},
    ], {compact: true});
    const gitStatusClassCases = {
      A: 'git-untracked',
      U: 'git-untracked',
      '?': 'git-untracked',
      D: 'git-deleted',
      S: 'git-staged',
      M: 'git-modified',
      T: 'git-transcript',
    };
    for (const [status, expectedClass] of Object.entries(gitStatusClassCases)) {
      assert.equal(api.gitStatusRowClass(status), expectedClass, `shared git status row class for ${status}`);
    }
    assert.ok(/file-tree-name[^>]*>README\.md<\/span>[\s\S]*file-tree-agent[\s\S]*changes-file-agent[\s\S]*file-tree-diff[\s\S]*changes-diff-add[^>]*>\+2<\/span>[\s\S]*changes-diff-remove[^>]*>-1<\/span>[\s\S]*file-tree-dir-count[\s\S]*file-tree-git-status[^>]*>M<\/span>[\s\S]*file-tree-date/.test(compactChangeHtml), 'compact changed-file row order is file, AI icon, diff counts, file count, status, date');
    assert.ok(/file-tree-git-status[^>]*title="M: modified"[^>]*aria-label="M: modified"[^>]*>M<\/span>/.test(compactChangeHtml), 'compact changed-file M badge explains itself on hover');
    const missingChangeHtml = api.changesGroupsSnapshotHtmlForTest([
      {session: '1', agent: 'codex', status: 'M', repo: '/repo/app', path: 'docs/specs/GUI.md', abs_path: '/repo/app/docs/specs/GUI.md', mtime: 0, added: 1, removed: 0, missing: true},
    ], {compact: true});
    assert.ok(/file-tree-git-status[^>]*title="D: deleted"[^>]*aria-label="D: deleted"[^>]*>D<\/span>/.test(missingChangeHtml), 'stat-less changed-file rows display as missing/deleted instead of ordinary modified');
    assert.ok(/file-tree-date[^>]*>—<\/span>/.test(missingChangeHtml), 'stat-less changed-file rows keep the date column visible with a placeholder');
    assert.equal(changesHtml.includes('>codex<'), false, 'changed-file rows do not spell out the agent kind');
    assert.ok(changesHtml.includes('data-open-change-file="/repo/app/src/new.py"'));
    assert.ok(changesHtml.includes('data-open-change-status="A"'), 'changed-file clicks carry status for deleted-file diff opens');
    assert.equal(changedFilesSource.includes("const isTouchedOnly = normalizedStatus === 'T';"), false, 'touched-only transcript rows no longer hard-bypass the Diff editor');
    assert.ok(changedFilesSource.includes("const openDiffMode = options.openMode !== 'edit';"), 'ordinary Differ row opens build the CodeMirror diff view by default');
    assert.ok(changedFilesSource.includes("if (openDiffMode) setFileEditorDiffExpandUnchangedForItem(path, item, false);"), 'ordinary Differ row opens start collapsed without changing the global diff-expand preference');
    assert.ok(changedFilesSource.includes("const initialMode = openDiffMode ? 'diff' : 'edit';"), 'Differ rows start in Diff mode and fall back only after the diff payload proves unavailable');
    assert.ok(changedFilesSource.includes("viewMode: initialMode"), 'changed-file rows set the editor mode explicitly');
    assert.ok(/if \(!openDiffMode\) \{[\s\S]*?renderOpenFilePath\(resolvedPath\);[\s\S]*?void refreshOpenFileDiff\(resolvedPath, \{silent: true, renderOnComplete: false, \.\.\.payloadRepoRefs\}\);[\s\S]*?return;[\s\S]*?\}/.test(changedFilesSource), 'non-diffable rows prefetch diff data through the converged editor identity without the async repaint that can fight live scrolling');
    assert.ok(/diffReady && fileStateCanRenderDiffView\(resolvedPath, current\)[\s\S]*setFileEditorViewMode\(resolvedPath, 'diff', item\)[\s\S]*setFileEditorViewMode\(resolvedPath, 'edit', item\)[\s\S]*t\('editor\.diffUnavailable'/.test(changedFilesSource), 'failed or non-renderable diff opens visibly fall back to edit mode through the converged editor identity');
    const touchedOnlyHtml = api.changesGroupsSnapshotHtmlForTest([
      {session: '1', agent: 'codex', status: 'T', repo: '/repo/app', path: 'src/merged.py', abs_path: '/repo/app/src/merged.py', mtime: 100, source: 'transcript'},
    ], {compact: true, view: 'finder'});
    assert.ok(touchedOnlyHtml.includes('git-transcript') && touchedOnlyHtml.includes('>T</span>'), 'Finder touched-only transcript rows carry a neutral T status badge');
    assert.ok(/file-tree-git-status[^>]*title="T: touched by AI transcript"[^>]*aria-label="T: touched by AI transcript"[^>]*>T<\/span>/.test(touchedOnlyHtml), 'touched-only T badge explains itself on hover');
    const touchedOnlyDifferHtml = api.changesGroupsSnapshotHtmlForTest([
      {session: '1', agent: 'codex', status: 'T', repo: '/repo/app', path: 'src/merged.py', abs_path: '/repo/app/src/merged.py', mtime: 100, source: 'transcript'},
    ], {compact: true, view: 'differ'});
    assert.equal(touchedOnlyDifferHtml.includes('merged.py'), false, 'Differ excludes touched-only files with no Git changes');
  });

  test('Differ groups deleted files after live ones instead of interleaving them', () => {
    // Differ shows changed files, and a deleted file IS a change -- so it stays a visible child with
    // its D badge. What it must not do is interleave: a run of deletions mixed through the live edits
    // is what a reader has to skip past to reach the file they can still open. Ordering runs through
    // the one existing sort owner (`sortedFileTreeEntries`), not a second rendered list.
    const differFiles = [
      {session: '1', agents: [], status: 'D', repo: '/repo/app', path: 'src/gone_a.py', abs_path: '/repo/app/src/gone_a.py', mtime: 900, missing: true},
      {session: '1', agents: [], status: 'M', repo: '/repo/app', path: 'src/live_z.py', abs_path: '/repo/app/src/live_z.py', mtime: 100},
      {session: '1', agents: [], status: 'D', repo: '/repo/app', path: 'src/gone_b.py', abs_path: '/repo/app/src/gone_b.py', mtime: 800, missing: true},
      {session: '1', agents: [], status: 'M', repo: '/repo/app', path: 'src/live_a.py', abs_path: '/repo/app/src/live_a.py', mtime: 50},
    ];
    const orderedHtml = api.changesGroupsSnapshotHtmlForTest(differFiles, {});
    const renderedNames = [...orderedHtml.matchAll(/file-tree-name[^>]*>([^<]+)</g)].map(match => match[1]);
    assert.deepStrictEqual(renderedNames, ['src', 'live_z.py', 'live_a.py', 'gone_a.py', 'gone_b.py'],
      'every deleted file stays visible as a child and the deleted ones group after the live ones');
    assert.equal((orderedHtml.match(/file-tree-git-status[^>]*>D</g) || []).length, 2,
      'deleted children keep the ordinary D status badge rather than becoming an error row');
    const createdThenRemoved = api.changesGroupsSnapshotHtmlForTest([
      {session: '1', agents: [], status: 'A', repo: '/repo/app', path: 'src/scratch.py', abs_path: '/repo/app/src/scratch.py', mtime: 10, missing: true},
      {session: '1', agents: [], status: 'M', repo: '/repo/app', path: 'src/kept.py', abs_path: '/repo/app/src/kept.py', mtime: 5},
    ], {});
    // `sessionFileDisplayStatus` keeps an added-then-missing row as A, so it must NOT sort into the
    // deleted group either; the rows that show D and the rows that group at the bottom are one set.
    assert.deepStrictEqual([...createdThenRemoved.matchAll(/file-tree-name[^>]*>([^<]+)</g)].map(match => match[1]),
      ['src', 'scratch.py', 'kept.py'], 'a row that does not display as deleted is not moved into the deleted group');
  });

  test('a session repo that is gone renders one plain row with no comparison controls', () => {
    // Keiven's pane filled with ~900 rows for a /tmp worktree deleted the day before. A retired
    // root is ONE row: it has no working tree, so no FROM/TO controls, and it must not claim
    // "No Differ results for this session" -- nothing changed there, the repository is gone.
    const goneHtml = api.changesGroupsSnapshotHtmlForTest([
      {session: '1', agents: [], status: 'M', repo: '/repo/app', path: 'live.py', abs_path: '/repo/app/live.py', mtime: 5},
    ], {
      includeEmptyRepoSections: true,
      payload: {session: '1', loaded: true, files: [], repos: [
        {repo: '/repo/app', branch: 'main', count: 1, touched_count: 1, added: 1, removed: 0, from_ref: 'default', to_ref: 'base'},
        {repo: '/tmp/retired-worktree', missing: true, count: 0, touched_count: 907, added: 0, removed: 0, from_ref: '', to_ref: '', error: ''},
      ]},
    });
    assert.ok(goneHtml.includes('data-changes-repo="/tmp/retired-worktree" data-changes-repo-missing="true"'),
      'the retired worktree renders as exactly one repo section');
    assert.equal((goneHtml.match(/data-changes-repo="\/tmp\/retired-worktree"/g) || []).length, 1,
      'a gone repo never expands back into per-file children');
    const goneSection = goneHtml.slice(goneHtml.indexOf('data-changes-repo="/tmp/retired-worktree"'));
    assert.equal(goneSection.includes('changes-repo-refs'), false, 'a gone repo offers no FROM/TO comparison inputs');
    assert.equal(goneSection.includes('diff-ref-controls'), false, 'a gone repo offers no ref pickers');
    assert.ok(goneSection.includes('changes-repo-missing'), 'the gone repo body says the repo is missing on disk');
    assert.equal(goneSection.includes('No Differ results for this session.'), false,
      'a gone repo does not claim that nothing changed in it');
    assert.ok(/changes-repo-count[^>]*>907 files changed</.test(goneSection),
      'the gone row states how many remembered files it stood in for');
    assert.equal(goneHtml.includes('changes-error'), false, 'a gone repo is not an error row');
    assert.equal(goneHtml.includes('changes-warning'), false, 'a gone repo is not a warning row');
    assert.ok(goneHtml.includes('data-changes-repo="/repo/app" data-changes-repo-missing="false"'),
      'the repo that still exists keeps its own section');
    assert.ok(goneHtml.includes('data-open-change-file="/repo/app/live.py"'),
      'a retired worktree does not cost the user the live repo they opened Differ to see');
    // ONE visual row: no disclosure affordance that can never reveal anything, and no child list.
    assert.equal(goneSection.includes('changes-repo-caret'), false, 'a gone repo has no disclosure caret');
    assert.equal(goneSection.includes('data-changes-repo-toggle'), false, 'a gone repo is not collapsible');
    assert.equal(goneSection.includes('changes-file-list'), false, 'a gone repo renders no child file list');
    assert.equal(goneSection.includes('changes-empty'), false, 'a gone repo renders no empty-state prose line');
    assert.ok(goneSection.includes('>missing on disk<'), 'the one gone row says the repo is missing on disk');
  });

  test('the session-files signature sees a repo or file that has just gone missing', () => {
    // The signature decides whether an update is applied at all. A live-to-missing transition can
    // match on every other field, and then the fix is correct in the payload and invisible on screen.
    const baseRepo = {repo: '/repo/app', branch: 'main', count: 0, touched_count: 3, added: 0, removed: 0, from_ref: 'default', to_ref: 'base'};
    const livePayload = {session: '1', loaded: true, files: [], repos: [baseRepo], errors: [], warnings: []};
    const gonePayload = {...livePayload, repos: [{...baseRepo, missing: true, from_ref: '', to_ref: ''}]};
    assert.notEqual(api.sessionFilesPayloadSignatureForPayloadForTest(livePayload),
      api.sessionFilesPayloadSignatureForPayloadForTest(gonePayload),
      'a repo that just went missing changes the payload signature');
    const baseFile = {session: '1', agent: '', status: 'M', repo: '/repo/app', path: 'a.py', abs_path: '/repo/app/a.py', mtime: 1, added: 0, removed: 0};
    const liveFile = {session: '1', loaded: true, files: [baseFile], repos: [], errors: [], warnings: []};
    const goneFile = {...liveFile, files: [{...baseFile, missing: true}]};
    assert.notEqual(api.sessionFilesPayloadSignatureForPayloadForTest(liveFile),
      api.sessionFilesPayloadSignatureForPayloadForTest(goneFile),
      'a file that just went missing changes the payload signature');
    const comparedPayload = {
      session: '1', loaded: true, files: [{...baseFile, old_path: 'before.py', binary: false, counts_available: true, diff_tracked: true}],
      repos: [{...baseRepo, comparison_from_ref: 'aaaaaaaa', comparison_to_ref: 'current'}],
      refs_by_repo: {'/repo/app': [{ref: 'aaaaaaaa', short: 'aaaaaaa', subject: 'old branch'}]}, errors: [], warnings: [],
    };
    const updatedComparison = {
      ...comparedPayload,
      files: [{...comparedPayload.files[0], old_path: 'renamed.py', binary: true, counts_available: false, diff_tracked: false}],
      repos: [{...comparedPayload.repos[0], comparison_from_ref: 'bbbbbbbb'}],
      refs_by_repo: {'/repo/app': [{ref: 'bbbbbbbb', short: 'bbbbbbb', subject: 'new branch'}]},
    };
    assert.notEqual(api.sessionFilesPayloadSignatureForPayloadForTest(comparedPayload),
      api.sessionFilesPayloadSignatureForPayloadForTest(updatedComparison),
      'comparison refs, ref suggestions, and file display metadata participate in the canonical payload signature');
    assert.notEqual(api.sessionFilesPayloadSignatureForPayloadForTest({...comparedPayload, cache: {request_descriptor: 'a'.repeat(64)}}),
      api.sessionFilesPayloadSignatureForPayloadForTest({...comparedPayload, cache: {request_descriptor: 'b'.repeat(64)}}),
      'the request descriptor used by later push matching participates in the canonical payload signature');
    assert.equal(api.sessionFilesPayloadSignatureForPayloadForTest({...comparedPayload, cache: {request_descriptor: 'a'.repeat(64), hit: true, age_seconds: 0.2, refresh_seconds: 2}}),
      api.sessionFilesPayloadSignatureForPayloadForTest({...comparedPayload, cache: {request_descriptor: 'a'.repeat(64)}}),
      'volatile cache telemetry differences between HTTP and cache-view responses do not reapply identical canonical data');
    const reverseObjectKeys = value => {
      if (Array.isArray(value)) return value.map(reverseObjectKeys);
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(Object.keys(value).reverse().map(key => [key, reverseObjectKeys(value[key])]));
    };
    const keyReorderedPayload = reverseObjectKeys(comparedPayload);
    assert.equal(api.sessionFilesPayloadSignatureForPayloadForTest(comparedPayload),
      api.sessionFilesPayloadSignatureForPayloadForTest(keyReorderedPayload),
      'disk-cache key sorting preserves signatures when nested object keys are reordered');
    const twoFilePayload = {...comparedPayload, files: [...comparedPayload.files, {...comparedPayload.files[0], path: 'b.py'}]};
    const reversedFiles = {...twoFilePayload, files: [...twoFilePayload.files].reverse()};
    assert.notEqual(api.sessionFilesPayloadSignatureForPayloadForTest(twoFilePayload),
      api.sessionFilesPayloadSignatureForPayloadForTest(reversedFiles),
      'disk-cache key sorting preserves file array order');

    const updatedApi = loadYomux('', ['1']);
    const visibleSlots = updatedApi.emptyLayoutSlots();
    visibleSlots[updatedApi.layoutTreeKey] = updatedApi.leafNode('left');
    visibleSlots.left = updatedApi.paneStateWithTabs([updatedApi.differItemId], updatedApi.differItemId);
    updatedApi.setLayoutSlotsForTest(visibleSlots);
    updatedApi.setFileExplorerModeForTest('diff');
    updatedApi.setFileExplorerChangesSelectedSessionForTest('1');
    const comparisonRequest = {session: '1', hours: 24, from_ref: 'HEAD', to_ref: 'current'};
    assert.equal(updatedApi.applySessionFilesPayloadFromPushForTest(comparedPayload, comparisonRequest), true,
      'the initial comparison payload establishes the accepted signature');
    assert.equal(updatedApi.applySessionFilesPayloadFromPushForTest(updatedComparison,
      comparisonRequest), true,
    'a payload that changes only comparison metadata is accepted');
    assert.equal(updatedApi.sessionFilesPayloadForTest().repos[0].comparison_from_ref, 'bbbbbbbb',
      'the visible Differ adopts the updated comparison SHA');
    assert.equal(updatedApi.sessionFilesPayloadForTest().refs_by_repo['/repo/app'][0].subject, 'new branch',
      'the visible ref suggestions follow the accepted payload');
  });

  test('cross-surface host state 04: C5: agent attribution renders 0-to-N icons from item.agents (Claude before Codex), with...', () => {
    // C5: agent attribution renders 0-to-N icons from item.agents (Claude before Codex), with a screen-
    // reader label when more than one appears.
    const zeroAgentRow = api.changesGroupsSnapshotHtmlForTest([{session: '1', agents: [], status: 'M', repo: '/repo/app', path: 'a.txt', abs_path: '/repo/app/a.txt', mtime: 1}], {});
    assert.equal(zeroAgentRow.includes('changes-file-agent'), false, 'C5: a file with no transcript attribution renders zero agent icons');
    const oneAgentRow = api.changesGroupsSnapshotHtmlForTest([{session: '1', agents: ['codex'], status: 'M', repo: '/repo/app', path: 'a.txt', abs_path: '/repo/app/a.txt', mtime: 1}], {});
    assert.ok(oneAgentRow.includes('agent-icon codex') && !oneAgentRow.includes('agent-icon claude'), 'C5: one agent renders exactly one icon');
    assert.ok(/agent-icon codex"[^>]*aria-label="modified: Codex [^"]* ago"[^>]*title="modified: Codex [^"]* ago"/.test(oneAgentRow), 'C5: Codex icon hover names who modified the file and when');
    const twoAgentRow = api.changesGroupsSnapshotHtmlForTest([{session: '1', agents: ['codex', 'claude'], status: 'M', repo: '/repo/app', path: 'a.txt', abs_path: '/repo/app/a.txt', mtime: 1}], {});
    assert.ok(twoAgentRow.includes('agent-icon claude') && twoAgentRow.includes('agent-icon codex'), 'C5: a file touched by both agents renders both icons');
    assert.ok(twoAgentRow.indexOf('agent-icon claude') < twoAgentRow.indexOf('agent-icon codex'), 'C5: agent icons order Claude before Codex');
    assert.ok(/changes-file-agent(?![^>]*title=)[^>]*aria-label="modified: Claude [^"]* ago, modified: Codex [^"]* ago"/.test(twoAgentRow), 'C5: the multi-agent slot is labeled for screen readers without a generic native tooltip');
    assert.ok(/agent-icon claude"[^>]*title="modified: Claude [^"]* ago"/.test(twoAgentRow), 'C5: Claude icon hover names who modified the file and when');
    assert.ok(/agent-icon codex"[^>]*title="modified: Codex [^"]* ago"/.test(twoAgentRow), 'C5: Codex icon hover stays contextual in multi-agent rows');
    const legacyAgentRow = api.changesGroupsSnapshotHtmlForTest([{session: '1', agent: 'codex', status: 'M', repo: '/repo/app', path: 'a.txt', abs_path: '/repo/app/a.txt', mtime: 1}], {});
    assert.ok(legacyAgentRow.includes('agent-icon codex'), 'C5: legacy scalar agent payloads still render their icon');
    // C5: image rows carry size + relative path and DROP the native title (the rich hover preview replaces it);
    // non-image rows keep the full-path title.
    const imageRow = api.changesGroupsSnapshotHtmlForTest([{session: '1', agents: [], status: 'A', repo: '/repo/app', path: 'pic.png', abs_path: '/repo/app/pic.png', mtime: 1, size: 4096}], {});
    assert.ok(imageRow.includes('file-tree-row kind-file git-untracked'), 'C5: added uploaded rows use the same git-untracked class as Finder rows');
    assert.ok(/file-tree-git-status[^>]*title="A: added"[^>]*aria-label="A: added"[^>]*>A<\/span>/.test(imageRow), 'C5: added status badge explains itself on hover');
    assert.ok(imageRow.includes('data-change-size="4096"'), 'C5: image rows carry the file size for preview gating');
    assert.ok(imageRow.includes('data-change-rel="pic.png"'), 'C5: rows carry the relative path for Copy path');
    assert.equal(/title="[^"]*pic\.png"/.test(imageRow), false, 'C5: image rows drop the native title so it does not duplicate the hover preview');
    // Differ and Finder rows share image-preview binding during row updates; panel refreshes must
    // not rescan every retained Changed-files row after the shared renderer has already bound it.
    assert.equal(changedFilesSource.includes('function bindChangedFileRowBehaviors('), false, 'C5: Changed-files does not duplicate the shared per-row image-preview binding');
    assert.ok(/function bindFinderRowHandlers\([\s\S]*?state\.imagePreviewEligible\) bindFileImagePreview\(row, fullPath, entry\)/.test(fileExplorerSource), 'C5: shared tree-row updates bind eligible Finder and Differ image previews');
    assert.equal(changedFilesSource.includes('function selectChangedFileRow('), false, 'Differ no longer has bespoke single-row selected state');
    assert.equal(changedFilesSource.includes('function showChangedFileContextMenu('), false, 'Differ file rows no longer fork a safe-only context menu');
    assert.ok(/Single-clicks route through the shared tree controller[\s\S]{0,680}scope\.ownEvent\('tree-click', panel, 'click', event => \{[\s\S]*?const row = event\.target\.closest\('\.file-tree-row\[data-path\]'\)[\s\S]*?differTreeInteractionController\.handleClick\(event, panel, \{row\}\)/.test(changedFilesSource), 'Differ click selection routes through the shared tree controller');
    assert.ok(/selectFromClick\(row, id, event\)[\s\S]{0,180}updateFileTreeSelectionFromClick\(row, id \|\| differTreeRowPath\(row\), event\)/.test(changedFilesSource), 'Differ shared controller selection routes through the Finder selection parent');
    assert.equal(/Open file in editor|Open file in diff/.test(changedFilesSource), false, 'Differ file context menu no longer hardcodes the old labels');
    assert.ok(/function renderFileTreeContextMenu\([\s\S]*?const actionContext = \{fullPath, entry, selectedPaths, infos, primaryInfo: infos\[0\] \|\| null, menuState\};[\s\S]*?for \(const action of openInNewTabActions\)[\s\S]*?typeof action\.label === 'function'[\s\S]*?appendButton\(label \|\| t\('contextmenu\.openNewTab'\)[\s\S]*?appendButton\(t\(multiple \? 'contextmenu\.copyRelativePaths' : 'contextmenu\.copyRelativePath'\)/.test(fileExplorerSource), 'Finder/Differ file context menu lists localized Open actions first and resolves dynamic Open labels before localized Copy actions');
    assert.ok(/function showFileTreeContextMenu\([\s\S]*?renderFileTreeContextMenu\(menu, row, fullPath, entry, selectedPaths, \[\], pendingRelativeCopyEntries, options\);[\s\S]*?fileContextMenu\.open\(menu, x, y\);[\s\S]*?void refreshFileTreeContextMenu\(menu, row, fullPath, entry, selectedPaths, options\);/.test(fileExplorerSource), 'Finder context menus paint before deferred path metadata refreshes their actions');
    assert.equal(changedFilesSource.includes('contextmenu.openDifferent'), false, 'Differ file context menu no longer uses dynamic different-editor labels');
    assert.ok(/async function deleteFileTreePath[\s\S]*refreshVisibleSessionFilesSurfaces\(\{silent: true, force: true\}\)/.test(changedFilesSource), 'shared delete refreshes both Finder working-tree and Differ comparison records');
    assert.ok(changedFilesSource.includes('function showChangedDirectoryContextMenu('), 'C5: Modified-files folder rows have a right-click menu');
    const dirCtxStart = changedFilesSource.indexOf('function showChangedDirectoryContextMenu(');
    const dirCtxBody = changedFilesSource.slice(dirCtxStart, changedFilesSource.indexOf('\nfunction ', dirCtxStart + 1));
    for (const action of ["t('contextmenu.copyRelativePath')", "t('contextmenu.copyFullPath')", "t('contextmenu.expandInFinder'"]) {
      assert.ok(dirCtxBody.includes(action), `C5: the changed-directory menu routes ${action} through i18n`);
    }
    assert.ok(dirCtxBody.includes('copyChangedPath(rel || path'), 'C5: directory Copy relative path uses the folder-relative path when present');
    assert.ok(/function openChangedDirectoryInFinder\([\s\S]*?openFileExplorerPane\(\)[\s\S]*?setFileExplorerMode\('files'\)[\s\S]*?expandFileExplorerTreesToPath\(path\)[\s\S]*?selectFileTreePath\(path\)/.test(changedFilesSource), 'C5: Modified-files folder menu switches to Finder mode and expands the directory in-place');
    assert.equal(/'Open in new tab'|'Download'|'Rename'|'Delete'|"Open in new tab"|"Download"|"Rename"|"Delete"/.test(dirCtxBody), false, 'C5: the Modified-files folder menu stays directory-only and non-destructive');
    assert.ok(/contextmenu'[\s\S]*?data-open-change-file[\s\S]*?showFileTreeContextMenu[\s\S]*?data-open-change-directory[\s\S]*?showChangedDirectoryContextMenu/.test(changedFilesSource), 'right-click dispatches file rows through the shared Finder menu and folder rows through the directory menu');
    assert.ok(fileExplorerSource.includes("multiple ? 'contextmenu.copyFullPaths' : 'contextmenu.copyFullPath'"), 'Finder context menu uses the localized Copy full path label');
    assert.equal(/Copy raw paths?/.test(fileExplorerSource), false, 'Finder context menu no longer exposes a duplicate raw path action');
    api.setSessionFilesPayloadForTest({
      session: '1',
      loaded: true,
      errors: [],
      repos: [{repo: '/repo/app', count: 1, touched_count: 1, added: 2, removed: 1}],
      files: [
        {session: '1', agent: 'codex', status: 'M', repo: '/repo/app', path: 'README.md', abs_path: '/repo/app/README.md', mtime: 100, added: 2, removed: 1},
        {session: '1', agent: 'codex', status: 'A', repo: '/repo/app', path: '.uploads/20260531-028.png', abs_path: '/repo/app/.uploads/20260531-028.png', mtime: 200, added: 0, removed: 0, uploaded: true},
      ],
    });
    api.setFileExplorerModeForTest('diff');
    const uploadedCollapsedHtml = api.fileExplorerChangesPanelHtml();
    assert.equal(uploadedCollapsedHtml.includes('Uploaded files'), false, 'uploaded files do not render in a synthetic top-level group');
    assert.ok(uploadedCollapsedHtml.includes('/repo/app'), 'uploaded files stay under their repo section');
    assert.ok(uploadedCollapsedHtml.includes('data-changes-folder-toggle="/repo/app/.uploads"'), 'uploaded files render under the repo-local .uploads directory row');
    assert.ok(uploadedCollapsedHtml.includes('file-tree-row kind-dir collapsed'), 'repo-local .uploads directories are collapsed by default');
    assert.equal(uploadedCollapsedHtml.includes('20260531-028.png</span>'), false, 'default-collapsed .uploads hides uploaded leaves');
    api.setChangesFolderCollapsedForTest([]);
    const uploadedExpandedHtml = api.fileExplorerChangesPanelHtml();
    assert.ok(uploadedExpandedHtml.includes('20260531-028.png</span>'), 'expanded .uploads folder shows uploaded rows');
    assert.ok(uploadedExpandedHtml.includes('file-tree-icon file-icon-image'), 'uploaded image rows use the shared image icon class');
    assert.equal(uploadedExpandedHtml.includes('changes-file-row'), false, 'uploaded rows no longer use the legacy row renderer with separators');
    assert.equal(/changes-file-path[^>]*>20260531-028\.png</.test(uploadedExpandedHtml), false, 'uploaded Differ rows do not repeat the basename as the secondary path line');
    api.setFileExplorerModeForTest('files');
    api.setFileExplorerSessionFilesPayloadForTest({
      session: '1',
      loaded: true,
      errors: [],
      refs_by_repo: {'/repo/app': [{ref: 'abc123def456', short: 'abc123d', subject: 'older base commit'}]},
      repos: [{repo: '/repo/app', count: 2, touched_count: 2, added: 2, removed: 1, behind: 0, ahead: 1}],
      files: [
        {session: '1', agent: 'codex', status: 'M', repo: '/repo/app', path: 'README.md', abs_path: '/repo/app/README.md', mtime: 100, added: 2, removed: 1},
      ],
    });
    const embeddedDifferHtml = api.fileExplorerChangesPanelHtml({view: 'finder'});
    assert.ok(embeddedDifferHtml.includes('Differ:'), 'Finder embeds a Differ panel');
    assert.ok(/class="changes-title">Differ: &#39;1&#39;<\/span>/.test(embeddedDifferHtml), 'C7: the embedded Differ title uses the compact session title');
    api.setFileExplorerChangesSelectedSessionForTest('1');
    api.setFileExplorerModeForTest('diff');
    api.setDiffRefsByRepoForTest('/repo/app', {from: 'abc1111', to: 'current'});
    const firstDiffCacheKey = api.sessionFilesCacheKeyForTest('1');
    api.setDiffRefsByRepoForTest('/repo/app', {from: 'def2222', to: 'current'});
    const secondDiffCacheKey = api.sessionFilesCacheKeyForTest('1');
    assert.notEqual(firstDiffCacheKey, secondDiffCacheKey, 'Differ cache key changes when repo FROM/TO refs change for the same session');
    api.setDiffRefsByRepoForTest('/repo/app', null);
    api.setFileExplorerModeForTest('files');
  });

  test('Finder and Differ keep explicitly selected sessions scoped to their own surfaces', () => {
    const stickyApi = loadYomux('', ['1', '2']);
    stickyApi.setFileExplorerFinderSelectedSessionForTest('1');
    stickyApi.setFileExplorerChangesSelectedSessionForTest('1');
    assert.equal(stickyApi.fileExplorerFinderTargetSessionForTest(), '1', 'Finder starts from its committed session');
    assert.equal(stickyApi.fileExplorerSessionFilesTargetSessionForTest(), '1', 'Differ starts from its committed session');
    stickyApi.switchFileExplorerFinderSessionForTest('2');
    assert.equal(stickyApi.fileExplorerFinderTargetSessionForTest(), '2', 'Finder selector changes Finder only');
    assert.equal(stickyApi.fileExplorerSessionFilesTargetSessionForTest(), '1', 'Finder selector does not retarget Differ');
    stickyApi.noteFileExplorerChangesSessionInteractionForTest('2');
    assert.equal(stickyApi.fileExplorerFinderTargetSessionForTest(), '2', 'Differ interaction leaves Finder selected session intact');
    assert.equal(stickyApi.fileExplorerSessionFilesTargetSessionForTest(), '2', 'explicit Differ interaction updates Differ only');
  });
  test('Differ session selector remains authoritative after switching away and back', () => {
    const api = loadYomux('', ['1', '2']);
    api.setFileExplorerChangesSelectedSessionForTest('1');
    api.setFileExplorerSessionFilesPayloadForTest({session: '1', loaded: true, files: [], repos: [], errors: []});
    api.setFileExplorerChangesSelectedSessionForTest('2');
    assert.equal(api.fileExplorerSessionFilesTargetSessionForTest(), '2', 'Differ selector owns the target immediately');
    api.setFileExplorerSessionFilesPayloadForTest({session: '2', loaded: true, files: [], repos: [], errors: []});
    assert.equal(api.fileExplorerSessionFilesTargetSessionForTest(), '2', 'later payload reads do not restore the previous session');
  });
  test('Finder sync prefers live tmux path over transcript metadata', () => {
    const signalPathApi = loadYomux('', ['5']);
    signalPathApi.setTranscriptInfoForTest('5', {
      selected_pane: {current_path: '/home/test/stale-transcript-path'},
    });
    signalPathApi.setTmuxSignalStateForTest({
      windows: [{
        key: '5:0',
        session: '5',
        active: true,
        panes: [{session: '5', active: true, current_path: '/home/test/live-tmux-path'}],
      }],
    });
    assert.equal(signalPathApi.activeTmuxDirectoryPath('5'), '/home/test/live-tmux-path', 'Finder sync prefers direct tmux pane_current_path over stale transcript metadata');
  });
  await testAsync('passive Finder focus never commits the modified-files target', async () => {
    const hoverApi = loadYomux('', ['5', '6']);
    hoverApi.setTranscriptInfoForTest('5', {
      project: {git: {cwd: '/home/test/yolomux.dev/src', root: '/home/test/yolomux.dev'}},
      selected_pane: {current_path: '/home/test/yolomux.dev/src'},
    });
    hoverApi.setTranscriptInfoForTest('6', {
      project: {git: {cwd: '/home/test/other.dev/src', root: '/home/test/other.dev'}},
      selected_pane: {current_path: '/home/test/other.dev/src'},
    });
    hoverApi.setSessionFilesPayloadForTest({session: '5', repos: [{repo: '/home/test/yolomux.dev'}], files: []});
    hoverApi.noteFileExplorerChangesSessionInteractionForTest('5');
    hoverApi.setFileExplorerRootMode('sync', {sync: false});
    hoverApi.setAutoFocusEnabledForTest(true);
    hoverApi.selectPanelOnHover('6');
    assert.equal(hoverApi.fileExplorerSessionFilesTargetSessionForTest(), '5', 'hover/autofocus does not commit the Finder Modified-files target');
    assert.equal(hoverApi.activeTmuxDirectoryPath(), '/home/test/yolomux.dev/src', 'hover/autofocus does not become the Finder tmux-directory source');
    assert.deepStrictEqual(canonical(hoverApi.fileExplorerSyncPlanForTest()), {
      session: '5',
      root: '/home/test',
      affectedDirs: ['/home/test/yolomux.dev'],
      expandPaths: ['/home/test/yolomux.dev'],
    }, 'hover/autofocus keeps Finder Sync planned from the explicit session');
    hoverApi.setFocusedTerminal('6');
    assert.equal(hoverApi.activeTmuxDirectoryPath(), '/home/test/yolomux.dev/src', 'passive xterm focus does not become the Finder tmux-directory source');
    hoverApi.selectSession('6');
    assert.equal(hoverApi.fileExplorerSessionFilesTargetSessionForTest(), '5', 'passive selectSession does not commit the Finder Modified-files target');
    await hoverApi.selectSession('6', {userInitiated: true});
    assert.equal(hoverApi.fileExplorerSessionFilesTargetSessionForTest(), '6', 'explicit selectSession can commit the Finder Modified-files target');
    hoverApi.setFileExplorerChangesSelectedSessionForTest('5');
    hoverApi.noteFileExplorerChangesSessionInteractionForTest('6');
    assert.equal(hoverApi.fileExplorerSessionFilesTargetSessionForTest(), '6', 'explicit session interaction can still commit the Finder Modified-files target');
    // DOIT.58 D1/D2: the same guard must hold in full Differ mode — hover + passive xterm focus keep the
    // committed Differ target (which drives the title, session-select value, cache key, and fetch request),
    // and only explicit input/selection commits it.
    hoverApi.setFileExplorerChangesSelectedSessionForTest('5');
    hoverApi.noteFileExplorerChangesSessionInteractionForTest('5');
    hoverApi.setFileExplorerModeForTest('diff');
    hoverApi.selectPanelOnHover('6');
    hoverApi.setFocusedTerminal('6');
    assert.equal(hoverApi.fileExplorerSessionFilesTargetSessionForTest(), '5', 'D1: Differ mode hover + passive focus keep the committed Differ target on A');
    hoverApi.selectSession('6');
    assert.equal(hoverApi.fileExplorerSessionFilesTargetSessionForTest(), '5', 'D1: passive selectSession does not retarget the Differ in diff mode');
    hoverApi.selectSession('6', {userInitiated: true});
    assert.equal(hoverApi.fileExplorerSessionFilesTargetSessionForTest(), '6', 'D1: explicit selectSession commits the Differ target in diff mode');
    hoverApi.setFileExplorerModeForTest('files');
  });
  test('passive xterm mouse reports never acknowledge attention', () => {
    const mouseReportApi = loadYomux('', ['1', '8002']);
    mouseReportApi.setFileExplorerModeForTest('diff');
    mouseReportApi.noteFileExplorerChangesSessionInteractionForTest('1');
    mouseReportApi.noteFileExplorerChangesSessionInteractionForTest('8002');
    const socketMessages = [];
    mouseReportApi.registerTerminalForTest('1', {focus() {}}, {
      readyState: 1,
      send(message) { socketMessages.push(JSON.parse(message)); },
    });
    const attentionKey = '["agent-window","1","0","","claude","needs-input","waiting"]';
    mouseReportApi.setTranscriptInfoForTest('1', {panes: [{window: 0, active: true, window_active: true, process_label: 'claude'}]});
    mouseReportApi.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'claude', state: 'needs-input', window_index: 0, window_label: '0:claude', current: true, window_active: true, screen_text: 'waiting', attention_key: attentionKey},
    ]});
    assert.equal(mouseReportApi.terminalDataShouldAcknowledgeAttentionForTest('\x1b[<35;12;7M'), false, 'xterm mouse-report bytes are not treated as user text for attention acknowledgement');
    for (const page of ['\x1b[5~', '\x1b[6~', '\x1b[5;2~', '\x1b[6;5~']) {
      assert.equal(mouseReportApi.terminalDataShouldAcknowledgeAttentionForTest(page, {explicitInput: true}), false, 'native page navigation stays passive');
      assert.equal(mouseReportApi.terminalDataShouldAcknowledgeAttentionForTest(page + 'a', {explicitInput: true}), true, 'typing after navigation remains activity');
    }
    assert.equal(mouseReportApi.handleTerminalDataForTest('1', '\x1b[<35;12;7M'), true, 'xterm mouse-report bytes are still forwarded to the terminal backend');
    assert.equal(socketMessages[0]?.data, '\x1b[<35;12;7M', 'xterm mouse-report bytes stay a transport concern');
    assert.equal(mouseReportApi.attentionAcknowledgementKeyIsRecordedForTest(attentionKey), false, 'xterm mouse-report bytes do not acknowledge red/yellow agent attention');
    for (const report of ['\x1b[1;1R', '\x1b[?1;1R', '\x1b[0n', '\x1b[?2026;2$y', '\x1b[4;2$y', '\x1b[4;800;1200t', '\x1b[6;16;8t', '\x1b[8;24;80t', '\x1bP1$r0m\x1b\\', '\x1bP1$r1;24r\x1b\\', '\x1bP0$r\x1b\\', '\x1b]10;rgb:ffff/ffff/ffff\x1b\\', '\x1b]11;rgb:0000/0000/0000\x07', '\x1b]4;0;rgb:0000/0000/0000\x1b\\']) {
      assert.equal(mouseReportApi.terminalDataShouldAcknowledgeAttentionForTest(report), false, 'terminal query replies do not represent user input');
      assert.equal(mouseReportApi.handleTerminalDataForTest('1', report), true, 'cursor and color replies still reach the backend');
      assert.equal(socketMessages.at(-1)?.data, report);
      assert.equal(mouseReportApi.attentionAcknowledgementKeyIsRecordedForTest(attentionKey), false);
      assert.equal(mouseReportApi.terminalDataShouldAcknowledgeAttentionForTest(`${report}a`), true, 'explicit text mixed with a report still acknowledges');
    }
    assert.equal(mouseReportApi.fileExplorerSessionFilesTargetSessionForTest(), '8002', 'xterm hover/mouse-report bytes from pane 1 do not auto-select Differ session 1');
    assert.equal(mouseReportApi.terminalDataShouldAcknowledgeAttentionForTest('a'), true, 'printable terminal bytes are treated as user input for attention acknowledgement');
    assert.equal(mouseReportApi.handleTerminalDataForTest('1', 'a', {attentionOptions: {localOnly: true, acknowledgeAgentWindowDelayMs: 0}}), true, 'typed xterm bytes still forward while acknowledging attention');
    assert.equal(socketMessages.at(-1)?.data, 'a', 'typed xterm bytes are still sent to the terminal backend');
    assert.equal(mouseReportApi.attentionAcknowledgementKeyIsRecordedForTest(attentionKey), true, 'typed xterm bytes acknowledge the active red/yellow agent status');
    assert.equal(mouseReportApi.fileExplorerSessionFilesTargetSessionForTest(), '8002', 'typed xterm bytes acknowledge attention without retargeting Differ through the explicit-input helper');
  });
  test('question ASK stays visible through draft typing and clears when the next prompt is submitted', () => {
    const questionApi = loadYomux('', ['1']);
    const questionKey = '["agent-window","1","0","%1","codex","needs-input","question"]';
    questionApi.registerTerminalForTest('1', {focus() {}}, {readyState: 1, send() {}});
    questionApi.setTranscriptInfoForTest('1', {panes: [{window: 0, target: '%1', active: true, window_active: true, process_label: 'codex'}]});
    questionApi.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'codex', state: 'needs-input', attention_kind: 'question', window_index: 0, pane_target: '%1', current: true, window_active: true, attention_key: questionKey},
    ]});
    assert.equal(questionApi.sessionAgentWindowStatusModelForTest('1').agents[0]?.attention_kind, 'question', 'the canonical status retains the question subtype');
    const info = {agents: questionApi.sessionAgentWindowStatusModelForTest('1').agents};
    const render = () => questionApi.tmuxPaneTabHtml('1', info, questionApi.sessionState('1', info), false);
    assert.match(render(), />ASK<\/span>/, 'the current question renders its red ASK marker');
    const attentionOptions = {localOnly: true, acknowledgeAgentWindowDelayMs: 0};
    assert.equal(questionApi.acknowledgeAgentWindowActivityForTest('1', 0, attentionOptions), false, 'viewing a question does not mark it read');
    assert.equal(questionApi.handleTerminalDataForTest('1', 'answer', {attentionOptions}), true, 'draft response bytes still reach the terminal');
    assert.equal(questionApi.attentionAcknowledgementKeyIsRecordedForTest(questionKey), false, 'draft typing leaves ASK unacknowledged');
    assert.match(render(), />ASK<\/span>/, 'draft typing keeps the visible ASK marker');
    assert.equal(questionApi.handleTerminalDataForTest('1', '\r', {attentionOptions}), true, 'submitting the next prompt reaches the terminal');
    assert.equal(questionApi.attentionAcknowledgementKeyIsRecordedForTest(questionKey), true, 'prompt submission marks the question read');
    assert.match(render(), /status-indicator--acknowledged[^>]*>ASK<\/span>/, 'the submitted question changes to the acknowledged ASK marker');
  });
  test('typed input acknowledgement survives a stale cooldown snapshot', () => {
    const cooldownApi = loadYomux('', ['1']);
    const cooldownKey = '["agent-window","1","0","%1","codex","cooldown","4000"]';
    cooldownApi.registerTerminalForTest('1', {focus() {}}, {readyState: 1, send() {}});
    cooldownApi.setTranscriptInfoForTest('1', {panes: [{window: 0, target: '%1', active: true, window_active: true, process_label: 'codex'}]});
    const staleCooldownPayload = {agent_windows: [
      {kind: 'codex', state: 'idle', window_index: 0, pane_target: '%1', window_label: '0:codex', current: true, window_active: true, working_stopped_ts: 4000, cooldown_attention_key: cooldownKey, cooldown_acknowledged: false},
    ]};
    cooldownApi.setAutoApproveStateForTest('1', staleCooldownPayload);
    assert.equal(cooldownApi.handleTerminalDataForTest('1', 'a', {attentionOptions: {localOnly: true, acknowledgeAgentWindowDelayMs: 0}}), true, 'typed xterm bytes acknowledge the active yellow completion');
    assert.equal(cooldownApi.attentionAcknowledgementKeyIsRecordedForTest(cooldownKey), true, 'typing records the generated yellow completion key');
    cooldownApi.setAutoApproveStateForTest('1', staleCooldownPayload);
    assert.equal(cooldownApi.attentionAcknowledgementKeyIsRecordedForTest(cooldownKey, {cooldown_acknowledged: false}), true, 'a delayed pre-ack yellow snapshot cannot restore the active terminal badge');
  });
  test('attention acknowledgement coalesces unresolved transport requests', () => {
    const acknowledgementApi = loadYomux('', ['1']);
    const attentionKey = '["agent-window","1","0","%1","claude","needs-input","burst"]';
    acknowledgementApi.setTranscriptInfoForTest('1', {panes: [{window: 0, target: '%1', active: true, window_active: true, process_label: 'claude'}]});
    acknowledgementApi.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'claude', state: 'needs-input', window_index: 0, pane_target: '%1', current: true, window_active: true, attention_key: attentionKey},
    ]});
    const fetchCalls = [];
    acknowledgementApi.setFetchForTest((url, options = {}) => {
      fetchCalls.push({url: String(url), body: JSON.parse(options.body || '{}')});
      return new Promise(() => {});
    });
    acknowledgementApi.clearClientPerfCountersForTest();
    for (let index = 0; index < 25; index += 1) {
      assert.equal(acknowledgementApi.acknowledgeAgentWindowActivityForTest('1', 0, {localOnly: false, delayMs: 0}), true, 'repeated input remains covered by the first acknowledgement');
    }
    const perf = Object.fromEntries(acknowledgementApi.clientPerfSummaryForTest().map(counter => [counter.name, counter]));
    assert.deepStrictEqual(fetchCalls.filter(call => call.url === '/api/attention-ack'), [{url: '/api/attention-ack', body: {keys: [attentionKey]}}], 'an unresolved acknowledgement suppresses duplicate POSTs for the same attention event');
    assert.equal(perf.renderPanels?.count || 0, 0, 'an acknowledgement burst does not rebuild pane surfaces');
    assert.equal(perf.renderPaneTabStrips?.count || 0, 0, 'an acknowledgement burst does not rebuild complete pane-tab strips');
    assert.ok((perf.renderSessionButtons?.count || 0) <= 1, 'an acknowledgement burst permits at most one layout-induced topbar menu rebuild');
  });
  test('cross-surface host state 05: C15/C6: the redundant global "N files changed in \'1\'" summary and global comparison...', () => {
    // C15/C6: the redundant global "N files changed in '1'" summary and global comparison line are gone;
    // each repo owns its own compact comparison line instead.
    const compactFinderPanel = api.fileExplorerChangesPanelHtml({view: 'finder'});
    const compactHeadStart = compactFinderPanel.indexOf('changes-repo-head');
    const compactRepoHead = compactFinderPanel.slice(compactHeadStart, compactFinderPanel.indexOf('</button>', compactHeadStart));
    assert.ok(/changes-repo-totals[\s\S]*changes-diff-add[^>]*>\+2<\/span>[\s\S]*changes-diff-remove[^>]*>-1<\/span>[\s\S]*changes-repo-count[^>]*>2<\/span>/.test(compactRepoHead), 'Finder Modified-files repo header shows the repo aggregate totals');
    assert.equal(compactFinderPanel.includes('files changed in'), false, 'C15: the compact header drops the redundant file-count/session summary');
    assert.equal(/changes-comparison-head compact[\s\S]*?Comparing/.test(compactFinderPanel), false, 'C6: Finder Modified-files has no global comparison line');
    assert.ok(/changes-repo-refs compact[\s\S]*?diff-ref-inline[\s\S]*?data-diff-ref-from[\s\S]*?data-diff-ref-to/.test(compactFinderPanel), 'C6: Finder Modified-files exposes per-repo inline FROM/TO controls');
    assert.ok(/changes-repo-refs compact[\s\S]*?data-diff-ref-repo="\/repo\/app"/.test(compactFinderPanel), 'C6: the inline comparison inputs are scoped to the repo');
    assert.ok(/changes-repo-refs compact[\s\S]*?Ahead 1 commit/.test(compactFinderPanel), 'C6: ahead/behind lives on the repo comparison row');
    assert.equal(compactFinderPanel.includes('changes-repo-popover'), false, 'C6: repo comparison details are visible, not hidden in a hover popover');
    // C15: ahead/behind is hidden when 0 (the popover shows only the non-zero ahead, not "Behind 0 commits").
    assert.equal(compactFinderPanel.includes('Behind 0 commit'), false, 'C15: 0-commit ahead/behind is not printed');
    assert.ok(compactFinderPanel.includes('class="changes-title"'), 'Finder modified-files header has a responsive title cell');
    assert.ok(compactFinderPanel.includes('diff-ref-controls compact'), 'Finder modified-files panel exposes compact diff refs');
    // C8/C13 follow-up: Finder embedded Differ now uses the same compact select control pattern as Finder's
    // own A-Z/Z-A/recent/oldest sort control, defaulting to recent.
    const finderSortPanel = api.fileExplorerChangesPanelHtml({view: 'finder'});
    assert.ok(/<select class="[^"]*file-explorer-sort-select[^"]*changes-sort-select[^"]*changes-sort-select-compact[^"]*"[^>]*data-file-explorer-tree-sort/.test(finderSortPanel), 'Finder embedded Differ sort uses the shared compact select styling');
    assert.ok(/data-file-explorer-tree-dates[\s\S]*data-file-tree-expand-collapse-all="expand"[\s\S]*data-file-tree-expand-collapse-all="collapse"[\s\S]*data-session-files-refresh/.test(finderSortPanel), 'Finder embedded Differ header orders Date, Expand all, Collapse all, Reload');
    const sortLabels = {az: 'finder.sort.az', za: 'finder.sort.za', newest: 'common.sort.recent', oldest: 'finder.sort.oldest'};
    for (const [value, key] of Object.entries(sortLabels)) {
      const label = api.t(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      assert.ok(new RegExp(`<option value="${value}"[^>]*>${label}</option>`).test(finderSortPanel), `Finder embedded Differ sort offers ${value}`);
    }
    assert.ok(new RegExp(`<option value="newest"[^>]* selected[^>]*>${api.t('common.sort.recent')}</option>`).test(finderSortPanel), 'Finder embedded Differ sort defaults to recent');
    assert.equal(/changes-sort-toggle|changes-sort-seg|changes-sort-divider/.test(finderSortPanel), false, 'Finder embedded Differ no longer uses a separate segmented sort control');
    const sortItems = [
      {path: 'b.txt', repo: '/repo/app', mtime: 100},
      {path: 'a.txt', repo: '/repo/app', mtime: 200},
      {path: 'c.txt', repo: '/repo/app', mtime: 50},
    ];
    api.setSessionFilesSortModeForTest('az');
    assert.deepEqual(api.sortedSessionFiles(sortItems).map(item => item.path), ['a.txt', 'b.txt', 'c.txt'], 'Differ A-Z sorts by path ascending');
    api.setSessionFilesSortModeForTest('za');
    assert.deepEqual(api.sortedSessionFiles(sortItems).map(item => item.path), ['c.txt', 'b.txt', 'a.txt'], 'Differ Z-A sorts by path descending');
    api.setSessionFilesSortModeForTest('newest');
    assert.deepEqual(api.sortedSessionFiles(sortItems).map(item => item.path), ['a.txt', 'b.txt', 'c.txt'], 'Differ recent sorts by newest mtime first');
    api.setSessionFilesSortModeForTest('oldest');
    assert.deepEqual(api.sortedSessionFiles(sortItems).map(item => item.path), ['c.txt', 'b.txt', 'a.txt'], 'Differ oldest sorts by oldest mtime first');
    api.setSessionFilesSortModeForTest('mtime');
    assert.deepEqual(api.sortedSessionFiles(sortItems).map(item => item.path), ['a.txt', 'b.txt', 'c.txt'], 'legacy Differ mtime value maps to New');
    api.setSessionFilesSortModeForTest('name');
    assert.deepEqual(api.sortedSessionFiles(sortItems).map(item => item.path), ['a.txt', 'b.txt', 'c.txt'], 'legacy Differ name value maps to A-Z');
    const renderedSortItems = [
      {session: '1', agent: 'codex', status: 'M', repo: '/repo/app', path: 'b.txt', abs_path: '/repo/app/b.txt', mtime: 100},
      {session: '1', agent: 'codex', status: 'M', repo: '/repo/app', path: 'a.txt', abs_path: '/repo/app/a.txt', mtime: 200},
      {session: '1', agent: 'codex', status: 'M', repo: '/repo/app', path: 'c.txt', abs_path: '/repo/app/c.txt', mtime: 50},
    ];
    api.setFileExplorerSessionFilesPayloadForTest({
      session: '1',
      loaded: true,
      errors: [],
      refs_by_repo: {},
      repos: [{repo: '/repo/app', count: 3, touched_count: 3, added: 0, removed: 0}],
      files: renderedSortItems,
    });
    const renderedDifferOrder = () => Array.from(api.fileExplorerChangesPanelHtml().matchAll(/data-open-change-file="\/repo\/app\/([^"]+)"/g)).map(match => match[1]);
    api.setSessionFilesSortModeForTest('az');
    assert.deepEqual(renderedDifferOrder(), ['a.txt', 'b.txt', 'c.txt'], 'rendered Differ tree A-Z follows the Differ sort select');
    api.setSessionFilesSortModeForTest('za');
    assert.deepEqual(renderedDifferOrder(), ['c.txt', 'b.txt', 'a.txt'], 'rendered Differ tree Z-A follows the Differ sort select');
    api.setSessionFilesSortModeForTest('newest');
    assert.deepEqual(renderedDifferOrder(), ['a.txt', 'b.txt', 'c.txt'], 'rendered Differ tree New follows the Differ sort select');
    api.setSessionFilesSortModeForTest('oldest');
    assert.deepEqual(renderedDifferOrder(), ['c.txt', 'b.txt', 'a.txt'], 'rendered Differ tree Old follows the Differ sort select');
    api.setFileExplorerSessionFilesPayloadForTest({
      session: '1',
      loaded: true,
      errors: [],
      refs_by_repo: {'/repo/app': [{ref: 'abc123def456', short: 'abc123d', subject: 'older base commit'}]},
      repos: [{repo: '/repo/app', count: 2, touched_count: 2, added: 2, removed: 1, behind: 0, ahead: 1}],
      files: [
        {session: '1', agent: 'codex', status: 'M', repo: '/repo/app', path: 'README.md', abs_path: '/repo/app/README.md', mtime: 100, added: 2, removed: 1},
      ],
    });
    api.setSessionFilesSortModeForTest('newest');
    assert.ok(/class="[^"]*file-explorer-date-toggle[^"]*changes-date-toggle[^"]*active[^"]*"[^>]*data-file-explorer-tree-dates[^>]*>Date<\/button>/.test(finderSortPanel), 'Finder embedded Differ header exposes the active-colored shared date-mode button');
    assert.ok(/class="changes-refresh"[^>]*>Reload<\/button>/.test(finderSortPanel), 'C13: the Reload button reads "Reload" (via i18n, not hardcoded)');
    assert.ok(/<input(?=[^>]*data-diff-ref-from)(?=[^>]*aria-haspopup="listbox")[^>]*>/.test(api.fileExplorerChangesPanelHtml()), 'Finder compact modified-files header exposes the FROM text picker with the compact popup');
    assert.ok(/<input(?=[^>]*data-diff-ref-to)(?=[^>]*aria-haspopup="listbox")[^>]*>/.test(api.fileExplorerChangesPanelHtml()), 'Finder compact modified-files header exposes the TO text picker with the compact popup');
    assert.equal(/<datalist/.test(api.fileExplorerChangesPanelHtml()), false, 'Finder compact diff refs do not render native datalists');
    assert.equal(api.fileExplorerChangesPanelHtml().includes('data-session-files-display-toggle'), false, '#41: the modified-files density toggle is removed');
    assert.ok(api.fileExplorerChangesPanelHtml({view: 'finder'}).includes('file-tree-row kind-file compact'), '#41: the Finder modified-files panel is always compact');
    assert.ok(api.fileExplorerChangesPanelHtml({view: 'finder'}).includes('data-file-explorer-changes-close'), '#44: the Modified-files header has a close (X) button to hide the section');
    assert.equal(api.fileExplorerChangesPanelHtml().includes('>Compact</button>'), false, 'Finder density toggle is an icon, not paired text buttons');
    assert.ok(api.fileExplorerChangesPanelHtml().includes('changes-diff-add">+2</span>'), 'Finder modified-files panel shows green added counts');
    assert.ok(api.fileExplorerChangesPanelHtml().includes('changes-diff-remove">-1</span>'), 'Finder modified-files panel shows red removed counts');
    // C9: the per-session detail bar shows a repo carousel when the session touches more than one repo,
    // starts on the backend-provided first repo, and no control appears for a single-repo session.
    const multiRepoInfo = {
      agents: [{kind: 'shell', pane_target: '%repo-cycle'}], selected_pane: {target: '%repo-cycle', window: '0', pane: '0', current_path: '/repo/lib'},
      panes: [{target: '%repo-cycle', window: '0', pane: '0', active: true, window_active: true, current_path: '/repo/lib'}],
      project: {
        git: {root: '/repo/app', branch: 'main', dirty_count: 0}, pull_request: null, linear: [],
        repos: [
          {root: '/repo/lib', cwd: '/repo/lib', branch: 'feature', dirty_count: 2, ahead: 1, primary: true, activity_ts: 200},
          {root: '/repo/app', cwd: '/repo/app', branch: 'main', dirty_count: 0, primary: false, activity_ts: 100},
        ],
      },
    };
    const multiMetaHtml = api.projectMetaHtml('repo-cycle', multiRepoInfo);
    assert.ok(/data-repo-cycle="repo-cycle"/.test(multiMetaHtml), 'C9: a multi-repo session shows repo cycle arrows');
    assert.ok(/data-repo-chip="repo-cycle"/.test(multiMetaHtml), 'C9: the repo count still opens the repo menu');
    assert.ok(multiMetaHtml.includes('/repo/lib'), 'C9: the active TmuxPane selects its observed checkout');
    assert.ok(multiMetaHtml.includes('>2/2</button>'), 'C9: the repo control shows the active checkout position in backend order');
    assert.equal(multiMetaHtml.includes('1/2 repos'), false, 'C9: the repo control omits the repo label');
    assert.ok(multiMetaHtml.indexOf('data-repo-cycle="repo-cycle"') < multiMetaHtml.indexOf('/repo/lib'), 'C9: the repo carousel is the leftmost metadata control before path/description text');
    api.cycleSessionRepoDisplayForTest('repo-cycle', multiRepoInfo, 1);
    const cycledMetaHtml = api.projectMetaHtml('repo-cycle', multiRepoInfo);
    assert.ok(cycledMetaHtml.includes('/repo/app'), 'C9: the first next arrow advances from the displayed active checkout');
    assert.ok(cycledMetaHtml.includes('>1/2</button>'), 'C9: the repo control wraps from the final displayed checkout');
    api.cycleSessionRepoDisplayForTest('repo-cycle', multiRepoInfo, -1);
    assert.ok(api.projectMetaHtml('repo-cycle', multiRepoInfo).includes('>2/2</button>'), 'C9: previous returns to the final checkout');
    const secondaryPrInfo = {
      agents: [{kind: 'shell', pane_target: '%secondary-pr'}],
      selected_pane: {target: '%secondary-pr', window: '0', pane: '0', current_path: '/home/test/vortex/vortex4'},
      panes: [{target: '%secondary-pr', window: '0', pane: '0', active: true, window_active: true, current_path: '/home/test/vortex/vortex4'}],
      project: {
        git: {root: '/home/test/ai-config', cwd: '/home/test/ai-config', branch: 'master', dirty_count: 1},
        pull_request: null,
        linear: [{identifier: 'CFG-1', title: 'Config repo issue', state: 'Open'}],
        repos: [
          {
            root: '/home/test/vortex/vortex4',
            cwd: '/home/test/vortex/vortex4',
            branch: 'keivenchang/ABC-2228__lark3-coder-tool-calls-v2',
            dirty_count: 0,
            primary: true,
            other_branches: {
              branches: [
                {
                  name: 'keivenchang/ABC-2228__lark3-coder-tool-calls-v2',
                  current: true,
                  pull_request: {number: 10853, title: 'feat: gate Lark3-Coder tool calls'},
                },
              ],
            },
          },
          {root: '/home/test/ai-config', cwd: '/home/test/ai-config', branch: 'master', dirty_count: 1, primary: false},
        ],
      },
    };
    const secondaryPrHtml = api.paneInfoBarMetaHtml('secondary-pr', secondaryPrInfo);
    assert.ok(secondaryPrHtml.includes('#10853'), 'Info Bar shows a current-branch PR from the selected secondary repo');
    assert.ok(secondaryPrHtml.includes('feat: gate Lark3-Coder tool calls'), 'Info Bar uses the selected secondary repo PR title');
    assert.equal(secondaryPrHtml.includes('CFG-1'), false, 'secondary repo Info Bar does not inherit primary repo Linear metadata');
    const hostedBranch = secondaryPrInfo.project.repos[0].other_branches.branches[0];
    const github = 'https://github.com/team/project';
    const gitlab = 'https://gitlab.com/team/project';
    hostedBranch.pull_requests = [
      {number: 1, provider: 'github', state: 'merged', url: `${github}/pull/1`},
      {number: 2, provider: 'gitlab', state: 'open', url: `${gitlab}/-/merge_requests/2`},
      {number: 3, provider: 'github', state: 'closed', draft: true, url: `${github}/pull/3`},
      {number: 4, provider: 'gitlab', state: 'open', draft: true, url: `${gitlab}/-/merge_requests/4`},
    ];
    hostedBranch.github_issues = [{identifier: '#42', url: `${github}/issues/42`}];
    hostedBranch.linear = [{identifier: 'ABC-42', url: 'https://linear.app/team/issue/ABC-42'}];
    const hostedHtml = api.paneInfoBarMetaHtml('hosted', secondaryPrInfo);
    api.setTranscriptInfoForTest('hosted', secondaryPrInfo);
    const hostedTabHtml = api.tmuxPaneTabHtml('hosted', api.transcriptInfoForTest('hosted'), null, false);
    for (const [url, label, status] of [
      [`${github}/pull/1`, 'PR#1', 'merged'],
      [`${gitlab}/-/merge_requests/2`, 'MR#2', 'open'],
      [`${github}/pull/3`, 'PR#3', 'closed'],
      [`${gitlab}/-/merge_requests/4`, 'MR#4', 'draft'],
    ]) {
      assert.ok(hostedHtml.includes(`href="${url}"`) && hostedHtml.includes(label) && hostedHtml.includes(`pr-status-${status}`), hostedHtml);
      assert.ok(hostedTabHtml.includes(`hosted-request-number pr-status-${status}`) && hostedTabHtml.includes(`>${label}</span>`), hostedTabHtml);
    }
    assert.ok(hostedHtml.includes(`${github}/issues/42`) && hostedHtml.includes('https://linear.app/team/issue/ABC-42'), hostedHtml);
    const singleRepoInfo = {...multiRepoInfo, project: {...multiRepoInfo.project, git: multiRepoInfo.project.repos[0], repos: [multiRepoInfo.project.repos[0]]}};
    assert.equal(api.projectMetaHtml('single-repo-cycle', singleRepoInfo).includes('meta-repo-switch'), false, 'C9: a single-repo session shows no carousel');
    const windowScopedInfo = {
      agents: [{kind: 'codex', pane_target: '5:0.0'}],
      // The active TmuxPane and its RuntimeActor observe the same checkout.  Keeping this
      // fixture internally consistent is important: a pane CWD outside the checkout must not
      // inherit a different actor's repository merely because that actor is in the session.
      selected_pane: {target: '5:0.0', window: '0', pane: '0', current_path: '/repo/agent/src'},
      panes: [
        {target: '5:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/repo/agent/src'},
        {target: '5:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'bash', command: 'bash', current_path: '/tmp/shell'},
      ],
      project: {
        git: {root: '/repo/agent', cwd: '/repo/agent/src', branch: 'agent-work', dirty_count: 8}, pull_request: null, linear: [],
        repos: [{root: '/repo/agent', cwd: '/repo/agent/src', branch: 'agent-work', dirty_count: 8, primary: true}],
      },
    };
    const codexMetaHtml = api.projectMetaHtml('window-scope', windowScopedInfo);
    const bashWindowInfo = {
      ...windowScopedInfo,
      selected_pane: windowScopedInfo.panes[1],
      panes: windowScopedInfo.panes.map(pane => ({...pane, window_active: pane.window === '1'})),
    };
    const bashMetaHtml = api.projectMetaHtml('window-scope', bashWindowInfo);
    assert.ok(codexMetaHtml.includes('/repo/agent') && codexMetaHtml.includes('8 dirty'), 'active agent window keeps its canonical checkout metadata');
    assert.equal(bashMetaHtml.includes('/repo/agent'), false, 'non-agent active window outside the repo does not inherit the agent touched repo');
    assert.ok(bashMetaHtml.includes('/tmp/shell'), 'non-agent active window shows its own cwd in the Info Bar');
    const transcriptPrGit = {
      root: '/home/test/vortex/vortex3',
      cwd: '/home/test/vortex/vortex3',
      branch: 'keivenchang/ABC-2322__reasoning-force-nonempty-content',
      github_repo: {url: 'https://github.com/ai-vortex/vortex'},
      other_branches: {branches: [{name: 'keivenchang/ABC-2322__reasoning-force-nonempty-content', current: true, pull_request: {number: 11251, title: 'reasoning: force nonempty content'}}]},
    };
    const staleWindowGit = {
      root: '/home/test/vortex/parser-toolkits3',
      cwd: '/home/test/vortex/parser-toolkits3',
      branch: 'keivenchang/ABC-2323__cleanup-llm-tests',
      github_repo: {url: 'https://github.com/ai-vortex/vortex'},
      other_branches: {branches: [{name: 'keivenchang/ABC-2323__cleanup-llm-tests', current: true}]},
    };
    const transcriptPrInfo = {
      agents: [{kind: 'claude', pane_target: '3:0.0'}],
      // A TmuxPane's canonical PathObservation owns its repository context.  The historical
      // fixture used a stale Tabber CWD to contradict the actor's transcript checkout; model
      // the real, coherent observation instead and keep the stale value only in auto-approve
      // presentation data below.
      selected_pane: {target: '3:0.0', window: '0', pane: '0', current_path: transcriptPrGit.cwd},
      panes: [{target: '3:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'claude', command: 'claude', current_path: transcriptPrGit.cwd}],
      project: {
        git: transcriptPrGit,
        pull_request: {number: 11251, title: 'reasoning: force nonempty content', url: 'https://github.com/ai-vortex/vortex/pull/11251'},
        linear: [],
        repos: [{...transcriptPrGit, primary: true}, staleWindowGit],
      },
    };
    api.setAutoApproveStateForTest('transcript-pr', {
      agent_windows: [{kind: 'claude', window: '0', window_index: 0, current: true, window_active: true, path_entries: [{path: staleWindowGit.root, git: staleWindowGit}], git: staleWindowGit}],
    });
    const transcriptPrHtml = api.paneInfoBarMetaHtml('transcript-pr', transcriptPrInfo);
    assert.ok(transcriptPrHtml.includes('#11251') && transcriptPrHtml.includes('reasoning: force nonempty content'), 'Info Bar preserves the canonical transcript-selected PR when a stale active-window path has no PR');
    assert.equal(transcriptPrHtml.includes('ABC-2323__cleanup-llm-tests'), false, 'Info Bar does not let a stale Tabber/window path replace the transcript PR context');
    c9Src = fs.readFileSync('static/yomux.js', 'utf8');
    const c9Css = fs.readFileSync('static/yomux.css', 'utf8');
    assert.ok(c9Src.includes('function showRepoChipMenu('), 'C9: the repo count opens a popover');
    assert.ok(/showRepoChipMenu\([\s\S]*?sessionRepoDisplayRoot\.set\(session, root\)/.test(c9Src), 'C9: clicking a repo row switches the Info Bar to that repo (the <N/M> display)');
    assert.ok(multiMetaHtml.includes('class="btn-base meta-repo-cycle"'), 'CSS-2: repo arrow buttons use the shared button reset');
    assert.ok(multiMetaHtml.includes('class="btn-base chip-base meta-repo-chip"'), 'CSS-2: repo count button uses shared button reset and chip geometry');
    assert.ok(/\.btn-base,[\s\S]*?\{[\s\S]*display:\s*inline-flex;[\s\S]*align-items:\s*center;[\s\S]*border:\s*0;[\s\S]*background:\s*transparent;[\s\S]*cursor:\s*pointer;[\s\S]*font:\s*inherit;/.test(c9Css), 'CSS-2: shared btn-base owns the button reset cluster');
    assert.ok(/\.btn-base\[hidden\]\s*\{[\s\S]*display:\s*none;/.test(c9Css), 'CSS-2: the shared button reset preserves the native hidden contract');
    assert.ok(/\.control-active-hover:hover,\s*\.control-active-hover:focus-visible\s*\{[\s\S]*outline:\s*0;[\s\S]*color:\s*var\(--active-control-text\);[\s\S]*background:\s*var\(--active-control-bg\);/.test(c9Css), 'CSS-3: shared control-active-hover owns the active hover/focus recolor');
    assert.ok(/\.meta-repo-chip\s*\{[\s\S]*padding:\s*0 var\(--space-1\)/.test(c9Css), 'C9: the repo position button has at most 2px horizontal padding');
    assert.ok(/\.meta-repo-cycle\s*\{[\s\S]*width:\s*auto/.test(c9Css), 'C9: the repo arrow buttons are content-sized, not fixed-width');
    assert.ok(/\.meta-repo-cycle\s*\{[\s\S]*padding:\s*0 var\(--space-1\)/.test(c9Css), 'C9: the repo arrow buttons have at most 2px horizontal padding');
    assert.ok(/\.badge-base,\s*\.chip-base\s*\{[\s\S]*flex:\s*0 0 auto;[\s\S]*display:\s*inline-flex;[\s\S]*align-items:\s*center;/.test(c9Css), 'D7: badge-base and chip-base own compact inline geometry');
    assert.ok(/\.badge-base\s*\{[\s\S]*justify-content:\s*center;/.test(c9Css), 'D7: badge-base owns centered badge content');
    assert.ok(c9Src.includes('badge-base app-menu-button-badge'), 'D7: menu count badge uses the shared badge base');
    assert.ok(/const classes = \['badge-base', 'session-state-badge'\][\s\S]*if \(options\.tabSymbol !== false\) classes\.push\('tab-symbol'\)/.test(c9Src), 'D7: session-state badges use the shared badge base with an explicit tab-symbol opt-out for leading markers');
    assert.ok(c9Src.includes('chip-base command-palette-view-chip'), 'D7: command-palette view chips use the shared chip base');
    assert.ok(c9Src.includes('btn-base chip-base meta-repo-chip'), 'D7: repository switcher chips use the shared chip base');
  });

  test('cross-surface host state 06: C10: Finder delete shortcut — Command-Delete on Mac, plain Delete on PC, gated to the...', () => {
    // C10: Finder delete shortcut — Command-Delete on Mac, plain Delete on PC, gated to the Finder surface
    // and taking precedence over the global Mod+Delete tab-close.
    assert.ok(c9Src.includes('function handleFileExplorerDeleteShortcut('), 'C10: a Finder delete-shortcut handler exists');
    const globalShortcutBody = c9Src.slice(c9Src.indexOf('function handleGlobalShortcutKeydown(event)'), c9Src.indexOf("window.addEventListener('keydown', handleGlobalShortcutKeydown, true)"));
    assert.ok(globalShortcutBody.indexOf('handleFocusedTerminalCopyShortcut(event)') >= 0, 'terminal copy guard is part of the global shortcut path');
    assert.ok(globalShortcutBody.indexOf('handleFocusedTerminalCopyShortcut(event)') < globalShortcutBody.indexOf('handleFileExplorerDeleteShortcut(event)'), 'terminal copy guard runs before other global shortcuts');
    assert.ok(globalShortcutBody.indexOf('handleFileExplorerDeleteShortcut(event)') < globalShortcutBody.indexOf("if (mod && key === 'w')"), 'C10: Finder delete runs before the global tab-close shortcut');
    const c10Body = c9Src.slice(c9Src.indexOf('function handleFileExplorerDeleteShortcut('), c9Src.indexOf('function beginFileTreeRename('));
    assert.ok(c10Body.includes('isMacPlatform()') && c10Body.includes('event.metaKey === true'), 'C10: Mac requires Command (metaKey)');
    assert.ok(/key !== 'delete' \|\| event\.metaKey/.test(c10Body), 'C10: PC requires a plain Delete (no modifiers)');
    assert.ok(c10Body.includes('eventTargetIsFileExplorerSurface(event.target)'), 'C10: the shortcut is scoped to the Finder surface');
    assert.ok(c10Body.includes('globalShortcutTargetAllowsAppAction(event.target)'), 'C10: the shortcut is suppressed in text/rename inputs');
    assert.ok(c10Body.includes('fileExplorerSelectedPaths') && c10Body.includes('deleteFileTreePath('), 'C10: it deletes the selected paths via the existing delete flow');
    assert.ok(c10Body.includes('readOnlyMode'), 'C10: readonly is blocked through the existing delete guard');
    const changedFilesCss = fs.readFileSync('static/yomux.css', 'utf8');
    assert.ok(/\.file-tree-git-status\s*\{[\s\S]*width:\s*13px/.test(changedFilesCss), 'modified-file status chips use the shared skinny Finder badge');
    // #46: Modified-files rows match the Finder file tree — the row uses the file-explorer font size and
    // the filename carries no semibold/bold weight (regular, not big bold white).
    assert.equal(changedFilesCss.includes('.changes-file-row'), false, '#46: modified-file rows use shared Finder file-tree rows, not standalone changes-file-row CSS');
    assert.ok(/:root\s*\{[\s\S]*--changes-tree-row-hover-bg:\s*var\(--active-control-soft-bg\)[\s\S]*--changes-tree-indent-line:\s*rgba\(148,\s*163,\s*184,\s*0\.50\)[\s\S]*--changes-tree-icon-text:\s*#a7c7ff/.test(changedFilesCss), 'all Changes trees share the exact dark row-hover, indent-guide, and icon paints');
    assert.ok(/\.file-explorer-changes-panel \.changes-repo-head\s*\{[^}]*--changes-repo-head-bg:\s*var\(--pane-bar-bg,\s*var\(--panel2\)\)/.test(changedFilesCss), 'Differ/Finder changes repo headers read the same pane bar background as the Sort toolbar without passing focus colors to file rows');
    assert.ok(/body\.theme-light\s*\{[\s\S]*--changes-tree-row-hover-bg:\s*rgba\(31,\s*111,\s*235,\s*0\.08\)[\s\S]*--changes-tree-indent-line:\s*var\(--tree-indent-line\)[\s\S]*--changes-tree-icon-text:\s*var\(--menu-accent\)/.test(changedFilesCss) && /\.file-explorer-changes-panel \.changes-repo-head\s*\{[^}]*--changes-repo-head-bg:\s*var\(--pane-bar-bg,\s*var\(--panel2\)\)/.test(changedFilesCss), 'all Changes trees share the exact light paints while repo-header geometry remains unchanged');
    assert.ok(/\.ui-disclosure-triangle,[\s\S]*\.info-tree-group summary::before,[\s\S]*\.yoagent-message-details summary::before\s*\{[\s\S]*--disclosure-triangle-box-size:\s*1\.333333em[\s\S]*--disclosure-triangle-font-size:\s*100%[\s\S]*inline-size:\s*var\(--disclosure-triangle-box-size\)[\s\S]*color:\s*var\(--disclosure-triangle-collapsed-color\)[\s\S]*font-size:\s*var\(--disclosure-triangle-font-size\)/.test(changedFilesCss), 'all disclosure chevrons share the same scaled muted collapsed parent style');
    assert.ok(/\.ui-disclosure-triangle\[data-disclosure-expanded="true"\],[\s\S]*\.info-tree-group\[open\]\s*>\s*summary::before,[\s\S]*\.yoagent-message-details\[open\] summary::before\s*\{[\s\S]*color:\s*var\(--disclosure-triangle-expanded-color\)[\s\S]*transform:\s*rotate\(90deg\)/.test(changedFilesCss), 'expanded disclosure chevrons use the shared active color and rotate down');
    assert.ok(/\.changes-repo-caret\s*\{[\s\S]*margin-inline-end:\s*var\(--space-2\)/.test(changedFilesCss), 'Differ/Finder repo disclosure caret uses the shared disclosure triangle size instead of a bespoke larger width/font');
    assert.equal(/(?:^|\n)\.changes-file-name\s*\{[^}]*font-weight/.test(changedFilesCss), false, '#46: modified-file names carry no bold/semibold weight override');
    assert.equal(changedFilesCss.includes('.changes-tree-folder'), false, 'Differ folders use the shared Finder tree renderer, not a stale changes-tree-folder CSS path');
    assert.equal(changedFilesSource.includes('function changeFileRowHtml('), false, 'Differ rows are not rendered through the legacy standalone row builder');
    assert.ok(/\.changes-repo-title\s*\{[\s\S]*color:\s*var\(--accent-gold\)[\s\S]*font-weight:\s*800/.test(changedFilesCss), 'Modified-files repo names are gold and bold');
    assert.ok(/\.changes-repo-totals\s*\{[\s\S]*margin-inline-start:\s*auto/.test(changedFilesCss), 'Modified-files repo totals are pinned to the right side of the disclosure header');
    assert.ok(/\.file-explorer-changes-panel\s*\{[\s\S]*--changes-folder-text:\s*var\(--accent-gold\)/.test(changedFilesCss), 'Finder diff inherits the same gold subdirectory token');
    assert.ok(/body\.theme-light\b[\s\S]*?--tree-indent-line:\s*rgba\(100,\s*116,\s*139,\s*0\.12\)/.test(changedFilesCss), 'light-mode tree connector lines are subdued (shared --tree-indent-line token)');
    assert.ok(/\.file-tree-git-status\.file-tree-git-status-unknown\s*\{[\s\S]*?background:\s*var\(--50-terminal-file-tree-file-tree-git-status-bg-107\)/.test(changedFilesCss), 'shared Finder/Differ unknown status chips are faint-neutral in dark mode');
    // Purple is RESERVED for MERGED PR status: the untracked/unknown change badge must NOT be purple
    // (it was #a78bfa, reading as a merged indicator next to the PR badges); the merged PR status keeps it.
    assert.ok(/\.file-tree-row\.git-untracked:not\(\.selected\) \.file-tree-git-status:not\(\[hidden\]\)\s*\{[\s\S]*background:\s*var\(--git-untracked-badge\)/.test(changedFilesCss), 'untracked badge uses the shared git status token, not the merged PR token');
    assert.ok(/--input-bg\s*:/.test(changedFilesCss), 'input background token is defined instead of relying on a dark fallback');
    assert.equal(/var\(--input-bg,\s*#[0-9a-fA-F]{3,8}\)/.test(changedFilesCss), false, 'input controls do not hide dark literals inside token fallbacks');
    assert.equal(/z-index:\s*(?:260|220)\b/.test(changedFilesCss), false, 'file editor z-index collision literals are routed through named tokens');
    assert.equal(changedFilesCss.includes('#a78bfa'), false, 'the old untracked purple is gone — no non-merged status uses purple');
    assert.ok(/\.file-explorer-changes-panel\s*\{[\s\S]*overflow-y:\s*scroll/.test(changedFilesCss), 'Finder modified-files scrollbar stays visible');
    assert.ok(/\.file-explorer-changes-panel\s*\{[\s\S]*scrollbar-gutter:\s*stable/.test(changedFilesCss), 'Finder modified-files reserves scrollbar gutter');
    assert.ok(/\.file-explorer-changes-panel\s*\{[\s\S]*container-type:\s*inline-size/.test(changedFilesCss), 'Finder modified-files header uses pane-width container queries');
    assert.ok(changedFilesCss.includes('@container (max-width: 520px)'), 'Finder modified-files header wraps before narrow pane widths overlap');
    assert.ok(changedFilesCss.includes('grid-template-areas:'), 'Finder modified-files narrow header uses explicit row areas');
    assert.ok(changedFilesCss.includes('--50-terminal-file-tree-file-explorer-path-bg-95: rgba(255, 255, 255, 0.58);'), 'light theme explicitly restyles the Finder tree through shared tokens');
    assert.ok(changedFilesCss.includes('--changes-indent-line: var(--changes-tree-indent-line);'), 'each Changes tree consumes the shared component indent token');
    assert.equal(changedFilesCss.includes('--30-preferences-changes-file-explorer-changes-panel-changes-indent-line-30:'), false, 'retired per-selector Changes indent paint owner is absent');
    assert.ok(changedFilesCss.includes('.file-tree-row.kind-file .file-tree-name'), 'Finder filenames resolve to row text colors instead of inherited stale colors');
    assert.ok(/\.file-explorer-changes-panel \.changes-refresh::before[\s\S]*?\{\s*content:\s*"↻"/.test(changedFilesCss), 'Finder embedded Differ refresh paints a visible refresh icon');
    assert.ok(/\.file-explorer-refresh-cluster::before\s*\{[\s\S]*content:\s*"↻"/.test(changedFilesCss), 'Finder Reload control paints the same visible refresh icon (scoped to its own class after the header row swap)');
    assert.ok(changedFilesCss.includes('--file-hover-bg: #fff2a8'), 'light-mode Finder/Differ row hover uses a yellow highlighter fill');
    assert.ok(/\.file-tree-row:not\(\.selected\):hover\s*\{[\s\S]*background:\s*var\(--file-hover-bg\)[\s\S]*box-shadow:\s*inset 4px 0 0 var\(--file-hover-border\)/.test(changedFilesCss), 'Finder/Differ hover rows use the shared yellow highlighter tokens without overriding selected rows');
    assert.ok(/\.file-tree-row\.current-file:not\(\.selected\),\s*\.file-tree-row\.tabber-row\.tabber-active-normal:not\(\.selected\)\s*\{[\s\S]*color:\s*var\(--file-selection-text\)[\s\S]*background:\s*var\(--file-selection-bg\)[\s\S]*box-shadow:\s*inset 4px 0 0 var\(--file-selection-border\)/.test(changedFilesCss), 'Finder Sync and Normal Tabber current rows share the selected-row color tokens');
    assert.ok(c9Src.includes('function scheduleFileExplorerActiveFileReveal('), 'Finder active-file reveal uses a shared helper');
    assert.ok(/function showFileEditorPaneForPath\([\s\S]*?scheduleFileExplorerActiveFileReveal\(path\)/.test(c9Src), 'opening an editor file reveals it in the current Finder root');
    assert.ok(/const previousActiveFile = activeFile;[\s\S]*?if \(previousActiveFile !== path\) scheduleFileExplorerActiveFileReveal\(path\)/.test(c9Src), 'switching editor tabs reveals the newly active file without re-expanding on every render');
    assert.ok(changedFilesCss.includes('flex-wrap: wrap;'), 'Finder toolbar wraps instead of clipping quick-access controls');
    assert.ok(/\.file-explorer-path-row \.file-explorer-path-inline\s*\{[\s\S]*flex:\s*1 1 0[\s\S]*min-width:\s*0[\s\S]*min-inline-size:\s*0/.test(changedFilesCss), 'Finder path row lets the absolute path shrink without wrapping Sync or Copy');
    const fakeChangesScroll = {scrollTop: 45, scrollLeft: 3, innerHTML: ''};
    api.replaceHtmlPreservingScroll(fakeChangesScroll, '<div>updated</div>');
    assert.equal(fakeChangesScroll.innerHTML, '<div>updated</div>');
    assert.equal(fakeChangesScroll.scrollTop, 45, 'modified-files refresh preserves vertical scroll');
    assert.equal(fakeChangesScroll.scrollLeft, 3, 'modified-files refresh preserves horizontal scroll');
    // #149/#150: the edit view no longer auto-loads the diff or paints inline diff decorations.
    // Changes are shown ONLY in the explicit diff VIEW (the MergeView). The inline-decoration helpers and
    // the edit-mode auto-load are removed; parseUnifiedDiffLineClasses/codeMirrorDiffLineExtension are gone.
    const editSrc = fs.readFileSync('static/yomux.js', 'utf8');
    assert.equal(/function parseUnifiedDiffLineClasses/.test(editSrc), false, '#150: parseUnifiedDiffLineClasses is deleted (no inline diff decorations)');
    assert.equal(/function codeMirrorDiffLineExtension/.test(editSrc), false, '#150: codeMirrorDiffLineExtension is deleted');
    assert.equal(/state\.diffLineClasses/.test(editSrc), false, '#150: the dead state.diffLineClasses is removed');
    const renderPanelBody = editSrc.slice(editSrc.indexOf('function renderFileEditorPanel'), editSrc.indexOf('function renderFileEditorPanel') + 4000);
    assert.equal(/!state\.diffLoaded && !state\.diffLoading && !state\.diffUnavailable/.test(renderPanelBody), false, '#149: renderFileEditorPanel no longer auto-loads the diff on open/render');
    filesTab = api.fileExplorerPaneTabHtml();
    assert.equal(api.fileExplorerLabel(), 'File Explorer');
    assert.ok(filesTab.includes('File Explorer'));
    assert.ok(appSource.includes("const editorViewModes = new Set(['edit', 'preview', 'split', 'diff'])"), 'file editor registers diff as a real view mode');
    assert.equal(appSource.includes('new api.MergeView'), false, 'retired side-by-side renderer is removed');
    assert.ok(appSource.includes('api.unifiedMergeView'), 'diff mode uses CodeMirror unified merge view at every width');
    assert.ok(appSource.includes('function reconfigureCodeMirrorPanelEditorOptions'), 'word wrap and line-number toggles live-reconfigure CodeMirror instead of rebuilding');
    assert.ok(appSource.includes('function codeMirrorLineWrappingExtension'), 'word wrap has an explicit CodeMirror line-wrapping helper');
    assert.ok(appSource.includes("api.EditorView?.contentAttributes?.of?.({class: 'cm-lineWrapping'})"), 'word wrap falls back to CodeMirror contentAttributes when EditorView.lineWrapping is not exported');
    assert.ok(appSource.includes("&& (api?.EditorView?.lineWrapping || api?.EditorView?.contentAttributes?.of)"), 'CodeMirror API validation requires a usable wrapping extension path');
    assert.ok(/function codeMirrorWrapMarkerExtension\(api\)[\s\S]{0,140}const scheme = activeEditorScheme\(\)/.test(appSource), 'wrap marker plugin defines its active editor scheme before using scheme.dark');
    assert.equal(api.codeMirrorWrapMarkerRowsForBlock({type: 0, height: 60}, 20), 3, 'wrap marker counts visual rows for real text blocks');
    assert.equal(api.codeMirrorWrapMarkerRowsForBlock({type: 1, height: 60}, 20), 1, 'wrap marker skips widget-before blocks such as deleted diff chunks');
    assert.equal(api.codeMirrorWrapMarkerRowsForBlock({type: 3, height: 60}, 20), 1, 'wrap marker skips widget-range blocks such as replacement/deleted diff chunks');
    assert.equal(api.codeMirrorWrapMarkerRowsForBlock({height: 60, widget: {}}, 20), 1, 'wrap marker skips widget-backed blocks even when type metadata is missing');
    const wrapApplyStart = appSource.indexOf('function applyEditorWrapPreference');
    const wrapApplyBody = appSource.slice(wrapApplyStart, appSource.indexOf('function setEditorWrapEnabled', wrapApplyStart));
    assert.ok(wrapApplyBody.includes('syncOpenFileContentFromPanels(path)'), 'wrap toggles commit pending native documents through the canonical copied-buffer owner');
    assert.ok(wrapApplyBody.indexOf('syncOpenFileContentFromPanels(path)') < wrapApplyBody.indexOf('panels.forEach('), 'wrap toggles capture each shared document before reconfiguring any copy');
    assert.ok(wrapApplyBody.indexOf('reconfigureCodeMirrorPanelEditorOptions(panel)') > 0, 'wrap toggles try the live CodeMirror reconfigure path');
    assert.ok(wrapApplyBody.indexOf('reconfigureCodeMirrorPanelEditorOptions(panel)') < wrapApplyBody.indexOf('renderFileEditorPanel(panel'), 'wrap toggles reconfigure before falling back to a full render');
    assert.equal(appSource.includes('allowInlineDiffs: true'), false, 'unified diff uses native deleted chunks so removed lines are not editable doc lines');
    // #17: deleted rows carry NO line number and stay read-only — done structurally, not via a CSS
    // transparent-text hack. The unified diff edits the MODIFIED document and overlays the original
    // through unifiedMergeView, so deleted lines are merge-decoration widgets (read-only, unnumbered),
    // never real numbered document lines. (No real CodeMirror in this Node harness, so this guards the
    // construction that produces the rendered behaviour, which was verified visually.)
    assert.ok(appSource.includes('const unifiedMergeOptions = codeMirrorUnifiedMergeOptions(original,'), 'unified diff options carry the original document for deleted-line widgets');
    assert.ok(appSource.includes('doc: currentText,'), 'unified diff edits the modified/current document');
    assert.ok(appSource.includes('api.unifiedMergeView(unifiedMergeOptions)'), 'unified diff overlays the original via unifiedMergeView, so deleted rows are unnumbered read-only widgets');
    const diffGutterCss = fs.readFileSync('static/yomux.css', 'utf8');
    assert.equal(/\.cm-deletedLineGutter\s*\{[^}]*color:\s*transparent/.test(diffGutterCss), false, '#17: deleted-line numbers are suppressed natively by unifiedMergeView, not by a transparent-text gutter hack');
    // C6: editor diffs carry the FILE'S REPO refs (per-repo), not a single global pair.
    // When explicit fromRef/toRef are provided (e.g. from the Modified-files panel click), they take precedence;
    // otherwise falls back to diffRefQueryString(fileRepoForPath(path)) so per-repo selections still apply.
    assert.ok(appSource.includes('diffRefQueryString(fileRepoForPath(path))'), 'editor diff requests fall back to per-repo FROM/TO refs');
    assert.ok(appSource.includes("const explicitFromRef = options.fromRef || ''") && appSource.includes("const explicitToRef = options.toRef || ''"), 'editor diff accepts explicit FROM/TO override from Modified-files panel click');
    assert.ok(appSource.includes('state.diffPinnedFromRef = explicitFromRef ||') && appSource.includes('state.diffPinnedToRef = explicitToRef ||'), 'explicit Modified-files refs are pinned on the open file state');
    assert.ok(appSource.includes('state.diffPinnedFromRef || state.diffPinnedToRef'), 'later diff refreshes reuse explicit file-level refs instead of falling back to HEAD/current');
    assert.ok(appSource.includes("state.diffPinnedFromRef = '';") && appSource.includes("state.diffPinnedToRef = '';"), 'repo-level FROM/TO changes clear any file-level explicit ref pins');
    assert.ok(appSource.includes("const diffTargetIsCurrent = !state.diffToRef || state.diffToRef === 'current';"), 'diff editor editability follows TO=current after the FROM/TO flip');
    assert.ok(appSource.includes('const diffEditsAllowed = diffTargetIsCurrent && state.historical !== true;'), 'working-tree diffs allow edits on current while historical diffs remain read-only');
    assert.ok(/function destroyCodeMirrorPanel[\s\S]*\.cm-diff-overview'\)\?\.remove\(\)/.test(appSource), '#26: tearing down the CodeMirror panel removes the diff scrollbar overview so its red/green rail does not linger in edit/normal mode');
  });

  test('cross-surface host state 07: the right overview is one linear-gradient derived from CodeMirror\'s rendered diff-row...', () => {
    // the right overview is one linear-gradient derived from CodeMirror's rendered diff-row sequence.
    assert.ok(/function buildDiffOverviewGradientFromBands[\s\S]*linear-gradient\(to bottom/.test(appSource), 'diff overview builds one linear-gradient from non-overlapping row bands');
    assert.ok(/function diffOverviewCodeMirrorChunks[\s\S]*view\?\.state\?\.values[\s\S]*fromA[\s\S]*fromB/.test(appSource), 'diff overview reads CodeMirror merge chunks from the live EditorView state');
    assert.ok(/function updateCodeMirrorDiffOverview[\s\S]*const chunks = diffOverviewCodeMirrorChunks\(view\)[\s\S]*diffOverviewRowsFromCodeMirrorRenderedWeights\(view, chunks, currentText, original, container\)[\s\S]*\|\| diffOverviewRowsFromCodeMirrorChunks\(chunks, currentText, original\)/.test(appSource), 'diff overview derives the right rail from CodeMirror chunk rows, with text visual-row weights for wrap');
    assert.ok(/function updateCodeMirrorDiffOverview[\s\S]*if \(!chunkRows && view\) \{[\s\S]*scheduleDiffOverviewReadinessRebuild\(panel\);[\s\S]*return;/.test(appSource), '#50: live CodeMirror diff views wait for chunks instead of drawing the raw-diff fallback rail');
    assert.ok(/function diffOverviewScrollLooksCurrentOnly[\s\S]*scrollTarget\.scrollHeight[\s\S]*diffOverviewLineHeight[\s\S]*return scrollRows < threshold/.test(appSource), '#55/#56/#57: diff overview detects CodeMirror current-side-only scroll geometry before deleted widgets are mounted');
    assert.ok(/function updateCodeMirrorDiffOverview[\s\S]*diffOverviewScrollLooksCurrentOnly\(chunkRows, scrollTarget, view, container\)[\s\S]*scheduleDiffOverviewSettledRebuild\(panel\)[\s\S]*return;/.test(appSource), '#55/#56/#57: pre-snap current-side-only editors defer the rail until CodeMirror mounts deleted rows');
    assert.equal(appSource.includes('diffOverviewRowsFromCurrentSideOnly'), false, '#55/#56/#57: current-side-only pre-snap state does not draw a temporary green rail');
    assert.equal(appSource.includes('diffOverviewRowsFromCodeMirrorGeometry'), false, 'diff overview does not infer red bands from lineBlockAt pixel gaps');
    assert.ok(/function updateCodeMirrorDiffOverviewGeometry[\s\S]*scrollTarget\.clientHeight[\s\S]*overview\.style\.height/.test(appSource), 'diff overview rail is dynamically sized to the native vertical scrollbar track, excluding the horizontal scrollbar area');
    assert.ok(/function updateCodeMirrorDiffOverview[\s\S]*overview\.style\.background = gradient/.test(appSource), 'diff overview writes the gradient onto the rail itself');
    assert.equal(appSource.includes("cm-diff-overview-tick"), false, 'diff overview no longer creates per-chunk tick DOM');
    assert.equal(appSource.includes('diffOverviewRenderedRows'), false, 'diff overview no longer samples rendered DOM rows for color ticks');
    // ...and the neutral viewport indicator still REBUILDS when a fold expands/collapses (geometry/height change).
    assert.ok(/function codeMirrorDiffOverviewListener[\s\S]*?update\.geometryChanged \|\| update\.heightChanged[\s\S]*?scheduleDiffOverviewRebuild/.test(appSource), 'B3: a CM updateListener rebuilds the overview on geometry/fold change');
    assert.ok(/panel\._diffOverviewCtx = \{container, state, currentText, original\}/.test(appSource), 'B3: the overview build stores its context so the fold-rebuild can recompute from live geometry');
    const positionedDiff = [
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -11 +11 @@',
      '-old display row ten',
      '+new display row eleven',
    ].join('\n');
    const positionedGradient = api.buildDiffOverviewGradientForTest(positionedDiff, 100);
    assert.ok(positionedGradient.startsWith('linear-gradient(to bottom,'), 'diff overview gradient has the expected CSS function shape');
    const positionedStops = changedOverviewStops(positionedGradient);
    assert.deepEqual(positionedStops.map(stop => ({color: stop.color, start: stop.startText, end: stop.endText})), [
      {color: UI_PINS.diffOverviewDelete, start: '10.000', end: '11.000'},
      {color: UI_PINS.diffOverviewAdd, start: '11.000', end: '12.000'},
    ], 'diff overview maps consecutive removed/added rows to adjacent one-line gradient slices');
    assert.equal(positionedStops[0].endText, positionedStops[1].startText, 'consecutive red/green rows share one exact boundary');
    assertNoOverviewStopOverlap(positionedStops);
    assert.deepEqual([...new Set(positionedStops.map(stop => stop.color))].sort(), [UI_PINS.diffOverviewAdd, UI_PINS.diffOverviewDelete], 'diff overview uses only the red and green row colors for changed stops');
    assert.equal(/rgba|var\(|\bred\b|\bgreen\b/.test(positionedGradient), false, 'diff overview gradient uses literal row colors only');
    assert.equal(api.buildDiffOverviewGradientForTest('', 100), null, 'empty diffs do not draw an overview gradient');
    const makeLines = (count, label) => Array.from({length: count}, (_, index) => `${label} ${index + 1}`).join('\n');
    const largePrefix = `${makeLines(21, 'same')}\n`;
    const largeRemoved = makeLines(540, 'removed');
    const largeAdded = makeLines(199, 'added');
    const largeTail = makeLines(50, 'tail');
    const largeOriginal = `${largePrefix}${largeRemoved}\n${largeTail}`;
    const largeCurrent = `${largePrefix}${largeAdded}\n${largeTail}`;
    const largeChunk = {
      fromA: largePrefix.length,
      toA: largePrefix.length + largeRemoved.length,
      fromB: largePrefix.length,
      toB: largePrefix.length + largeAdded.length,
    };
    const largeRows = api.diffOverviewRowsFromCodeMirrorChunksForTest([largeChunk], largeCurrent, largeOriginal);
    assert.deepEqual(largeRows.bands, [
      {kind: 'remove', start: 21, end: 561},
      {kind: 'add', start: 561, end: 760},
    ], 'large CodeMirror replacement chunks render as normal prefix, red deleted widget rows, then green changed current rows');
    assert.equal(largeRows.currentLineCount, 270, 'large replacement current side includes all current rows');
    assert.equal(largeRows.deletedRows, 540, 'large replacement deleted CodeMirror widget rows are counted in the denominator');
    assert.equal(largeRows.totalRows, 810, 'large replacement overview denominator is current rows plus CodeMirror deleted widget rows');
    const currentOnlyView = {
      defaultLineHeight: 20,
      state: {doc: {lines: 270}},
      contentDOM: {classList: {contains: () => false}},
    };
    assert.equal(api.diffOverviewScrollLooksCurrentOnlyForTest(largeRows, {scrollHeight: 270 * 20}, currentOnlyView, null), true, '#55/#56/#57 live scroller height near current rows selects the pre-snap model');
    assert.equal(api.diffOverviewScrollLooksCurrentOnlyForTest(largeRows, {scrollHeight: 810 * 20}, currentOnlyView, null), false, '#55/#56/#57 full diff scroller height keeps the red+green model after CodeMirror mounts deleted widgets');
    const currentOnlyContainer = new TestElement('current-only-diff-container');
    const currentOnlyScroller = new TestElement('current-only-diff-scroller');
    currentOnlyScroller.className = 'cm-scroller';
    currentOnlyScroller.clientHeight = 400;
    currentOnlyScroller.scrollHeight = 270 * 20;
    currentOnlyContainer.appendChild(currentOnlyScroller);
    api.setDiffExpandUnchangedForTest(true);
    api.updateCodeMirrorDiffOverviewForTest(
      {
        _cmMode: 'diff',
        _diffOverviewWaitingForDeletedRows: true,
        _cmView: {
          scrollDOM: currentOnlyScroller,
          defaultLineHeight: 20,
          state: {doc: {lines: 270}, values: [[largeChunk]]},
          contentDOM: {classList: {contains: () => false}},
        },
      },
      currentOnlyContainer,
      {diff: ''},
      largeCurrent,
      largeOriginal,
    );
    assert.equal(currentOnlyContainer.querySelector('.cm-diff-overview'), null, '#55/#56/#57 current-side-only CodeMirror geometry draws no temporary rail before the deleted widgets settle');
    const largeStops = changedOverviewStops(api.buildDiffOverviewGradientFromBandsForTest(largeRows.bands, largeRows.totalRows));
    assert.deepEqual(largeStops.map(stop => ({color: stop.color, start: stop.startText, end: stop.endText})), [
      {color: UI_PINS.diffOverviewDelete, start: '2.593', end: '69.259'},
      {color: UI_PINS.diffOverviewAdd, start: '69.259', end: '93.827'},
    ], 'large replacement gradient allocates the green band CodeMirror paints, not only literal raw additions');
    assert.equal(largeStops[0].endText, largeStops[1].startText, 'large replacement red and green bands share one boundary and never overlap');
    assertNoOverviewStopOverlap(largeStops);
  });

  test('cross-surface host state 08: Screenshot #48 repro shape from: git diff 521bbfd 05f22a8 --...', () => {
    // Screenshot #48 repro shape from:
    //   git diff 521bbfd 05f22a8 -- static_src/js/yomux/99_terminal_boot.js
    // The hunk starts at line 164, removes 30 rows, then adds 80 current-side rows.
    const screenshotPrefix = makeOverviewFixtureLines(163, 'same');
    const screenshotRemoved = makeOverviewFixtureLines(30, 'removed');
    const screenshotAdded = makeOverviewFixtureLines(80, 'added');
    const screenshotTail = makeOverviewFixtureLines(40, 'tail');
    const screenshotOriginal = [...screenshotPrefix, ...screenshotRemoved, ...screenshotTail].join('\n');
    const screenshotCurrent = [...screenshotPrefix, ...screenshotAdded, ...screenshotTail].join('\n');
    const lineStartsForTest = text => {
      const starts = [0];
      for (let index = 0; index < text.length; index += 1) {
        if (text.charCodeAt(index) === 10) starts.push(index + 1);
      }
      return starts;
    };
    const offsetForLineForTest = (starts, lineNumber) => starts[Math.max(0, lineNumber - 1)] ?? starts[starts.length - 1] ?? 0;
    const screenshotOriginalStarts = lineStartsForTest(screenshotOriginal);
    const screenshotCurrentStarts = lineStartsForTest(screenshotCurrent);
    const screenshotChunk = {
      fromA: offsetForLineForTest(screenshotOriginalStarts, 164),
      toA: offsetForLineForTest(screenshotOriginalStarts, 194),
      fromB: offsetForLineForTest(screenshotCurrentStarts, 164),
      toB: offsetForLineForTest(screenshotCurrentStarts, 244),
    };
    const screenshotRows = api.diffOverviewRowsFromCodeMirrorChunksForTest([screenshotChunk], screenshotCurrent, screenshotOriginal);
    const expectedScreenshotStops = changedOverviewStops(api.buildDiffOverviewGradientFromBandsForTest(screenshotRows.bands, screenshotRows.totalRows));
    assert.deepEqual(screenshotRows.bands, [
      {kind: 'remove', start: 163, end: 193},
      {kind: 'add', start: 193, end: 273},
    ], '#48 exact 99_terminal_boot.js 521bbfd..05f22a8 renders red deleted rows followed immediately by green current rows');
    assert.equal(expectedScreenshotStops[0].endText, expectedScreenshotStops[1].startText, '#48 red/green bands share one exact boundary');
    const screenshotContainer = new TestElement('screenshot-diff-container');
    const screenshotScroller = new TestElement('screenshot-diff-scroller');
    screenshotScroller.className = 'cm-scroller';
    screenshotScroller.clientHeight = 400;
    screenshotScroller.scrollHeight = 20000;
    screenshotContainer.appendChild(screenshotScroller);
    const screenshotDoc = {
      length: screenshotCurrent.length,
      lines: screenshotCurrentStarts.length,
      line(number) {
        return {from: offsetForLineForTest(screenshotCurrentStarts, number)};
      },
    };
    const screenshotPanel = {
      _cmMode: 'diff',
      _cmView: {
        scrollDOM: screenshotScroller,
        state: {doc: screenshotDoc, values: [[screenshotChunk]]},
        contentHeight: 20000,
        lineBlockAt(pos) {
          const line = screenshotCurrentStarts.findIndex((start, index) => start <= pos && (screenshotCurrentStarts[index + 1] ?? Infinity) > pos) + 1;
          const lineNumber = Math.max(1, line);
          if (lineNumber < 164) return {top: (lineNumber - 1) * 20, bottom: lineNumber * 20};
          if (lineNumber <= 243) {
            const inflatedTop = 10000 + (lineNumber - 164) * 20;
            return {top: inflatedTop, bottom: inflatedTop + 20};
          }
          const tailTop = 11600 + (lineNumber - 244) * 20;
          return {top: tailTop, bottom: tailTop + 20};
        },
      },
    };
    api.setDiffExpandUnchangedForTest(true);
    api.updateCodeMirrorDiffOverviewForTest(screenshotPanel, screenshotContainer, {diff: ''}, screenshotCurrent, screenshotOriginal);
    const screenshotOverview = screenshotContainer.querySelector('.cm-diff-overview');
    const screenshotStops = changedOverviewStops(screenshotOverview?.style?.background || '');
    assert.deepEqual(
      screenshotStops.map(stop => ({color: stop.color, start: stop.startText, end: stop.endText})),
      expectedScreenshotStops.map(stop => ({color: stop.color, start: stop.startText, end: stop.endText})),
      '#48 production overview ignores misleading lineBlockAt gaps and matches the CodeMirror row stream exactly',
    );
    assertNoOverviewStopOverlap(screenshotStops);
    const wrappedCurrent = 'same\nwrapped current line\nnext';
    const wrappedOriginal = 'same\nold line\nnext';
    const wrappedCurrentStarts = lineStartsForTest(wrappedCurrent);
    const wrappedOriginalStarts = lineStartsForTest(wrappedOriginal);
    const wrappedChunk = {
      fromA: offsetForLineForTest(wrappedOriginalStarts, 2),
      toA: offsetForLineForTest(wrappedOriginalStarts, 3),
      fromB: offsetForLineForTest(wrappedCurrentStarts, 2),
      toB: offsetForLineForTest(wrappedCurrentStarts, 3),
    };
    const wrappedDoc = {
      length: wrappedCurrent.length,
      lines: wrappedCurrentStarts.length,
      line(number) {
        return {from: offsetForLineForTest(wrappedCurrentStarts, number)};
      },
    };
    const wrappedView = {
      defaultCharacterWidth: 8,
      defaultLineHeight: 20,
      contentDOM: {
        clientWidth: 64,
        classList: {contains: name => name === 'cm-lineWrapping'},
        getBoundingClientRect: () => ({width: 64}),
      },
      state: {doc: wrappedDoc},
      lineBlockAt(pos) {
        if (pos >= offsetForLineForTest(wrappedCurrentStarts, 3)) return {top: 80, bottom: 100};
        if (pos >= offsetForLineForTest(wrappedCurrentStarts, 2)) return {top: 20, bottom: 80};
        return {top: 0, bottom: 20};
      },
    };
    const wrappedRows = api.diffOverviewRowsFromCodeMirrorRenderedWeightsForTest(
      wrappedView,
      [wrappedChunk],
      wrappedCurrent,
      wrappedOriginal,
      null,
    );
    assert.deepEqual(wrappedRows.bands, [
      {kind: 'remove', start: 1, end: 2},
      {kind: 'add', start: 2, end: 5},
    ], '#49 wrap weights the green current line by its text visual-row estimate while keeping deleted rows explicit');
    assert.equal(wrappedRows.totalRows, 6, '#49 wrap denominator uses visual row weights: normal + red + wrapped green + normal');
    const deletedWrapCurrent = 'ok\nnew\nend';
    const deletedWrapOriginal = 'ok\nold deleted line\nend';
    const deletedWrapCurrentStarts = lineStartsForTest(deletedWrapCurrent);
    const deletedWrapOriginalStarts = lineStartsForTest(deletedWrapOriginal);
    const deletedWrapChunk = {
      fromA: offsetForLineForTest(deletedWrapOriginalStarts, 2),
      toA: offsetForLineForTest(deletedWrapOriginalStarts, 3),
      fromB: offsetForLineForTest(deletedWrapCurrentStarts, 2),
      toB: offsetForLineForTest(deletedWrapCurrentStarts, 3),
    };
    const deletedWrapDoc = {
      length: deletedWrapCurrent.length,
      lines: deletedWrapCurrentStarts.length,
      line(number) {
        return {from: offsetForLineForTest(deletedWrapCurrentStarts, number)};
      },
    };
    const deletedWrapView = {
      defaultCharacterWidth: 8,
      defaultLineHeight: 20,
      contentDOM: {
        clientWidth: 24,
        classList: {contains: name => name === 'cm-lineWrapping'},
        getBoundingClientRect: () => ({width: 24}),
      },
      state: {doc: deletedWrapDoc},
      lineBlockAt(pos) {
        if (pos >= offsetForLineForTest(deletedWrapCurrentStarts, 3)) return {top: 40, bottom: 60};
        if (pos >= offsetForLineForTest(deletedWrapCurrentStarts, 2)) return {top: 20, bottom: 40};
        return {top: 0, bottom: 20};
      },
    };
    const deletedWrapRows = api.diffOverviewRowsFromCodeMirrorRenderedWeightsForTest(
      deletedWrapView,
      [deletedWrapChunk],
      deletedWrapCurrent,
      deletedWrapOriginal,
      null,
    );
    assert.deepEqual(deletedWrapRows.bands, [
      {kind: 'remove', start: 1, end: 7},
      {kind: 'add', start: 7, end: 8},
    ], '#49 wrap estimates unmounted deleted rows from original text width instead of squeezing them to one row');
    assert.equal(deletedWrapRows.totalRows, 9, '#49 wrapped deleted rows contribute to the full rail denominator');
    assert.equal(appSource.includes("scrollTarget.addEventListener?.('scroll', rebuild"), false, '#51/#52: scrolling updates only the viewport box, not the red/green gradient');
    const notReadyContainer = new TestElement('not-ready-diff-container');
    const notReadyScroller = new TestElement('not-ready-diff-scroller');
    notReadyScroller.className = 'cm-scroller';
    notReadyContainer.appendChild(notReadyScroller);
    const notReadyPanel = {
      _cmMode: 'diff',
      _cmView: {scrollDOM: notReadyScroller, state: {doc: wrappedDoc, values: []}},
    };
    const notReadyDiff = [
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,3 +1,3 @@',
      '-old one',
      '-old two',
      '+new one',
      '+new two',
      ' context',
    ].join('\n');
    api.setDiffExpandUnchangedForTest(true);
    api.updateCodeMirrorDiffOverviewForTest(
      notReadyPanel,
      notReadyContainer,
      {diff: notReadyDiff},
      'new one\nnew two\ncontext',
      'old one\nold two\ncontext',
    );
    assert.equal(notReadyContainer.querySelector('.cm-diff-overview'), null, '#50: live CodeMirror diff with missing chunks does not draw the raw fallback rail before the settled rebuild');
    const multiHunkDiff = [
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -6 +6 @@',
      '-old near top',
      '+new near top',
      '@@ -50 +50 @@',
      '-old far down',
      '+new far down',
    ].join('\n');
    const multiHunkStops = changedOverviewStops(api.buildDiffOverviewGradientForTest(multiHunkDiff, 100));
    assert.deepEqual(multiHunkStops.map(stop => ({color: stop.color, start: stop.startText, end: stop.endText})), [
      {color: UI_PINS.diffOverviewDelete, start: '5.000', end: '6.000'},
      {color: UI_PINS.diffOverviewAdd, start: '6.000', end: '7.000'},
      {color: UI_PINS.diffOverviewDelete, start: '50.000', end: '51.000'},
      {color: UI_PINS.diffOverviewAdd, start: '51.000', end: '52.000'},
    ], 'diff overview leaves real uncolored gaps between separate hunks');
    assert.equal(multiHunkStops.some(stop => stop.start > 7 && stop.start < 50), false, 'diff overview does not color the unchanged gap between hunks');
    assertNoOverviewStopOverlap(multiHunkStops);
    const replacementDiff = [
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,3 +1,3 @@',
      '-old one',
      '-old two',
      '+new one',
      '+new two',
      ' context',
    ].join('\n');
    assert.equal(api.diffOverviewRemovedLineCountForTest(replacementDiff), 2, 'diff overview denominator includes deleted rows because they occupy editor rows');
    api.setDiffExpandUnchangedForTest(false);
    const overviewContainer = new TestElement('overview-container');
    api.updateCodeMirrorDiffOverviewForTest(null, overviewContainer, {diff: replacementDiff}, 'new one\nnew two\ncontext', 'old one\nold two\ncontext');
    assert.equal(overviewContainer.querySelector('.cm-diff-overview'), null, 'collapsed unchanged diff view omits the right overview colors entirely');
    api.setDiffExpandUnchangedForTest(true);
    api.updateCodeMirrorDiffOverviewForTest(null, overviewContainer, {diff: replacementDiff}, 'new one\nnew two\ncontext', 'old one\nold two\ncontext');
    overview = overviewContainer.querySelector('.cm-diff-overview');
    assert.ok(overview, 'diff overview renders a rail for replacement hunks');
    assert.ok(String(overview.style.background || '').includes('linear-gradient'), 'diff overview paints the red/green rail as one gradient');
    assert.equal(overview.querySelectorAll('.cm-diff-overview-tick').length, 0, 'diff overview creates no per-chunk tick children');
    const overviewStops = changedOverviewStops(overview.style.background);
    assert.deepEqual(overviewStops.map(stop => ({color: stop.color, start: stop.startText, end: stop.endText})), [
      {color: UI_PINS.diffOverviewDelete, start: '0.000', end: '40.000'},
      {color: UI_PINS.diffOverviewAdd, start: '40.000', end: '80.000'},
    ], 'diff overview replacement gradient follows rendered red rows, then rendered green rows, linearly');
    assertNoOverviewStopOverlap(overviewStops);
    const viewportContainer = new TestElement('viewport-container');
    const viewportScroller = new TestElement('viewport-scroller');
    viewportScroller.className = 'cm-scroller';
    viewportScroller.scrollTop = 50;
    viewportScroller.clientHeight = 100;
    viewportScroller.scrollHeight = 500;
    viewportContainer.appendChild(viewportScroller);
    api.updateCodeMirrorDiffOverviewForTest(null, viewportContainer, {diff: replacementDiff}, 'new one\nnew two\ncontext', 'old one\nold two\ncontext');
    const viewportOverview = viewportContainer.querySelector('.cm-diff-overview');
    const viewportIndicator = viewportOverview.querySelector('.cm-diff-overview-viewport');
    assert.ok(viewportIndicator, 'diff overview includes a viewport indicator when a scroll container is available');
    assert.equal(viewportIndicator.style.top, '10%', 'diff overview viewport indicator follows scrollTop / scrollHeight');
    assert.equal(viewportIndicator.style.height, '20%', 'diff overview viewport indicator follows clientHeight / scrollHeight');
    assert.equal(appSource.includes('splitLaneIndexes'), false, 'diff overview does not use an overlapping-lane model');
    assert.equal(appSource.includes('Math.max(0.8'), false, 'diff overview does not inflate one-line ticks in percent space, which made adjacent red/green bands overlap');
  });

  test('cross-surface host state 09: a diff-only toolbar toggle shows ALL context (omits collapseUnchanged) vs collapsing...', () => {
    // a diff-only toolbar toggle shows ALL context (omits collapseUnchanged) vs collapsing runs.
    assert.ok(appSource.includes('file-editor-diff-expand-panel'), 'B4: the diff toolbar has an expand/collapse-all-unchanged toggle');
    assert.ok(/function toggleFileEditorDiffExpandUnchangedForItem[\s\S]*?setFileEditorDiffExpandUnchangedForItem/.test(appSource), 'B4: the panel toggle flips diff context expansion for the current editor item');
    assert.ok(/expandUnchanged \? \{\} : \{collapseUnchanged: \{margin: 3, minSize: 8\}\}/.test(appSource), 'B4: expanded omits collapseUnchanged so every unchanged line shows (both diff layouts)');
    assert.ok(/mode: 'diff'[^;]*expand: expandUnchanged/.test(appSource), 'B4: the diff config signature includes the current item expansion state so toggling rebuilds the diff view');
    const diffLayoutFn = appSource.slice(appSource.indexOf('function codeMirrorDiffLayout('), appSource.indexOf('function codeMirrorDiffLayout(') + 800);
    assert.ok(diffLayoutFn.includes("return 'inline';"), '#33: the diff always uses the unified (inline) layout');
    assert.equal(diffLayoutFn.includes("'side'"), false, '#33: the wide-pane side-by-side layout (which numbered deleted rows) is no longer selected, so deleted rows are unnumbered widgets at every width');
    assert.equal(api.codeMirrorDiffLayout({getBoundingClientRect: () => ({width: 2000})}), 'inline', '#33: even a very wide pane uses the unified (inline) diff, so deleted rows are never numbered');
    assert.equal(api.codeMirrorDiffLayout({getBoundingClientRect: () => ({width: 300})}), 'inline', '#33: a narrow pane also uses the unified diff');
    assert.equal(appSource.includes('{wrap: false}'), false, '#47: expanded diff honors the live Word Wrap setting instead of forcing wrap off');
    assert.equal(appSource.includes('view.lineBlockAt(doc.line(line).from)'), false, '#48: diff overview must not infer deleted-row color from CodeMirror pixel gaps');
    assert.ok(/if \(state\.diffLoading && state\._diffLoadingPromise\) return state\._diffLoadingPromise/.test(appSource), '#43: concurrent diff loads are deduped (callers await one in-flight load), so the panel never renders against an un-loaded original');
    assert.ok(/if \(!state\.diffLoaded && !state\.diffUnavailable\) \{[\s\S]{0,360}await refreshOpenFileDiff\(path, \{item, state, silent: true, renderOnComplete: false\}\);[\s\S]{0,160}if \(panel\._cmGeneration !== generation\) return null/.test(appSource), '#43/Q4: unresolved item-scoped diffs await the deduped payload and continue in the same generation instead of flashing an edit view');
    const unresolvedDiffBranch = appSource.slice(appSource.indexOf('async function ensureCodeMirrorDiffPanel('), appSource.indexOf('if (!fileStateCanRenderDiffView(path, state))', appSource.indexOf('async function ensureCodeMirrorDiffPanel(')));
    assert.equal(unresolvedDiffBranch.includes("forceMode: 'edit'"), false, 'unresolved diff payloads must not bail to a temporary edit-mode CodeMirror view');
    assert.ok(/CodeMirror diff language parser failed; retrying plain diff editor/.test(appSource), 'diff CodeMirror build has the same parser-failure plain retry safety net as edit mode');
    const diffPanelBody = appSource.slice(appSource.indexOf('async function ensureCodeMirrorDiffPanel('), appSource.indexOf('async function ensureCodeMirrorPanel(', appSource.indexOf('async function ensureCodeMirrorDiffPanel(')));
    assert.ok(/catch \(error\) \{[\s\S]{0,360}CodeMirror diff editor unavailable; showing read-only raw text[\s\S]{0,260}container\.hidden = true;[\s\S]{0,260}return false;/.test(diffPanelBody), 'diff CodeMirror build failures fall back to raw text instead of leaving an emptied blank pane');
    const textCodeMode = appSource.slice(appSource.indexOf('function renderTextCodeMode('), appSource.indexOf('function renderTextEditorMode('));
    assert.ok(/\(sourceReady \|\| ensureCodeMirrorPanel\(panel, item, path, state\)\)\.then\(loaded => \{[\s\S]{0,160}renderFileEditorRawPane\(rawPane, path, state\.content\);[\s\S]{0,160}\}\)\.catch\(error => \{[\s\S]{0,360}renderFileEditorRawPane\(rawPane, path, state\.content\);/.test(textCodeMode), 'CodeMirror render promise rejections are caught and fall back to raw text');
    assert.equal(appSource.includes("fileEditorEmptyState('No diff'"), false, 'clean selected refs do not render a No diff empty state');
    assert.ok(/if \(!fileStateCanRenderDiffView\(path, state\)\)[\s\S]{0,360}return ensureCodeMirrorPanel\(panel, item, path, state, \{forceMode: 'edit'\}\)/.test(appSource), 'only truly unavailable diff views fall back to the normal editable CodeMirror view');
    assert.ok(/function diffModeShouldFallBackToEdit[\s\S]*!state\.diffLoading[\s\S]*!fileStateCanRenderDiffView\(path, state\)/.test(appSource), 'once a diff load confirms no renderable diff view, diff mode exits to edit; a file WITH history stays in diff mode so the FROM/TO ref picker is reachable');
    const refreshDiffStart = appSource.indexOf('async function refreshOpenFileDiff(');
    const openFileEditorStart = appSource.indexOf('async function openFileInEditor(', refreshDiffStart);
    assert.ok(refreshDiffStart > 0 && openFileEditorStart > refreshDiffStart, '#43: refreshOpenFileDiff body is locatable');
    const refreshDiffBody = appSource.slice(refreshDiffStart, openFileEditorStart);
    const diffLoadingClearIndex = refreshDiffBody.indexOf('state.diffLoading = false;');
    const diffPanelRenderIndex = refreshDiffBody.indexOf('renderFileEditorPanel(panel, panelItem);');
    assert.ok(diffLoadingClearIndex >= 0 && diffPanelRenderIndex > diffLoadingClearIndex, '#43: diff-load completion clears diffLoading before repainting the panel, so the expanded-context toolbar button is not left disabled');
    assert.ok(refreshDiffBody.includes("options.renderOnComplete !== false && editorViewModeFor(path, panelItem) === 'diff'"), 'awaited diff builders can suppress the completion re-render that otherwise supersedes their generation');
    assert.equal(api.openFileDiffAvailable({kind: 'text', diffLoaded: true, untracked: true, diff: 'diff --git a/a b/a\n--- /dev/null\n+++ b/a\n@@\n+x'}), true, '#43: an untracked/all-added Differ row reports a displayable diff');
    assert.ok(/function openDraggedFilesInEditor[\s\S]*await refreshOpenFileDiff\(path[\s\S]*openFileDiffAvailable\(draggedState\)[\s\S]*setFileEditorViewMode\(path, 'diff'/.test(appSource), '#39: a dragged CHANGED file opens in the same unified diff view as double-click (routes through the shared refreshOpenFileDiff/diff path)');
    assert.ok(appSource.includes('data-file-explorer-new-folder'), 'Finder header exposes new-folder action');
    const focusPanelBody = appSource.slice(appSource.indexOf('function setFocusedPanelItem('), appSource.indexOf('function clearPendingFileEditorFocusExcept('));
    assert.equal(/switchFileExplorerChangesSession/.test(focusPanelBody), false, 'passive focus/hover no longer switches the Finder Modified-files session');
    assert.ok(focusPanelBody.includes('previousItem !== item && !dockviewLayoutActive()'), 'global focus changes do not mark a different Dockview pane as pre-detached');
    assert.equal(appSource.includes('sessionFilesTargetSession({followActive: true})'), false, 'Finder Modified-files session selection never follows passive hover/autofocus');
    assert.ok(/function noteFileExplorerChangesSessionInteraction\(session\)/.test(appSource), 'explicit session interactions can commit the Finder Modified-files target');
    assert.ok(/function fileExplorerSelectedSessionForView\(view\)[\s\S]*surface === 'finder' \? fileExplorerFinderSelectedSession : fileExplorerChangesSelectedSession[\s\S]*function fileExplorerFinderTargetSession\(\)[\s\S]*fileExplorerSelectedSessionForView\('finder'\)[\s\S]*function fileExplorerSessionFilesTargetSession\(\)[\s\S]*fileExplorerSelectedSessionForView\('differ'\)/.test(appSource), 'Finder and Differ resolve only from their separate explicit selection state');
    const dockviewActivePanelStart = appSource.indexOf('api.onDidActivePanelChange(panel => {');
    assert.ok(dockviewActivePanelStart > 0, 'Dockview active-panel listener is locatable');
    const dockviewActivePanelBody = appSource.slice(dockviewActivePanelStart, appSource.indexOf('api.onWillShowOverlay', dockviewActivePanelStart));
    assert.ok(dockviewActivePanelBody.includes('if (dockviewLayoutState.applyingFromLayout) return;'), 'Dockview active-panel listener ignores programmatic layout application');
    assert.equal(dockviewActivePanelBody.includes('noteFileExplorerChangesSessionInteraction'), false, 'Dockview active-panel listener stays passive so hover focus does not retarget Differ');
    assert.equal(dockviewActivePanelBody.includes('userInitiated: true'), false, 'Dockview active-panel listener does not launder hover focus into a user interaction');
    assert.ok(dockviewActivePanelBody.includes('setFocusedPanelItem(item);') || appSource.includes('setFocusedPanelItem(item);'), 'Dockview active-panel changes retain passive focus updates through the shared focus owner');
    const dockviewTabRendererStart = appSource.indexOf('function createDockviewTabRenderer()');
    assert.ok(dockviewTabRendererStart > 0, 'Dockview tab renderer is locatable');
    const dockviewTabRendererBody = appSource.slice(dockviewTabRendererStart, appSource.indexOf('function createDockviewPanelRenderer()', dockviewTabRendererStart));
    assert.ok(/const pool = \(\) => \{[\s\S]*capturePaneViewState\(item, panel\);[\s\S]*panelPool\.appendChild\(panel\)/.test(appSource), 'Dockview panel hide has one pre-detach pane-state capture owner');
    assert.ok(/if \(canceled\) dockviewClearPreActivationCapture\(state\?\.item \|\| ''\)/.test(appSource), 'canceled Dockview gestures discard their unused pre-detach capture');
    assert.ok(/function captureDockviewPreviousPaneBeforeTabActivation\([\s\S]*?captureDockviewPaneBeforeDetach\(previous(?:, [^)]+)?\)[\s\S]*?function captureDockviewPaneBeforeDetach\([\s\S]*?capturePaneViewState\(item, panel\)/.test(appSource), 'Dockview tab activation has one pre-detach pane-state capture helper');
    assert.ok(/element\.addEventListener\('pointerdown'[\s\S]*?captureDockviewPreviousPaneBeforeTabActivation\(element, item(?:, [^)]+)?\)/.test(dockviewTabRendererBody), 'pointer tab activation captures editor state before Dockview detaches the old panel');
    assert.ok(/element\.addEventListener\('mousedown'[\s\S]*?captureDockviewPreviousPaneBeforeTabActivation\(element, item(?:, [^)]+)?\)/.test(dockviewTabRendererBody), 'mouse tab activation captures editor state before Dockview detaches the old panel');
    assert.ok(/element\.addEventListener\('keydown'[\s\S]*?captureDockviewPreviousPaneBeforeTabActivation\(element, item(?:, [^)]+)?\)/.test(dockviewTabRendererBody), 'keyboard tab activation captures editor state before Dockview detaches the old panel');
    assert.ok(/const commitExplicitTabInteraction = \([^)]*\) => \{[\s\S]*?dockviewCommitPanelActivation\(item, \{userInitiated: true, \.\.\.options\}\);[\s\S]*?\};/.test(dockviewTabRendererBody), 'Dockview tab gestures commit tmux Differ context through the shared explicit-activation owner');
    assert.ok(/element\.addEventListener\('click', async event => \{[\s\S]*?commitExplicitTabInteraction\(\{nativeEvent: event\}\);[\s\S]*?\}\);/.test(dockviewTabRendererBody), 'Dockview tab click shares its native intent with the activation owner');
    assert.ok(dockviewTabRendererBody.includes("element.addEventListener('keydown', event => {") && dockviewTabRendererBody.includes('commitExplicitTabInteraction({focusTerminal: true});') && dockviewTabRendererBody.includes('api?.setActive?.();'), 'Dockview tab Enter/Space activation commits an explicit interaction before setting the active panel');
    assert.ok(/if \(isTmuxSession\(panelItem\) && userInitiated && typeof focusTerminalFromUserAction === 'function'\)/.test(appSource), 'every explicit Dockview activation focuses tmux input even after pending-gesture expiry');
    const dockviewCommitStart = appSource.indexOf('function dockviewCommitPanelActivation(');
    const dockviewCommitBody = appSource.slice(dockviewCommitStart, appSource.indexOf('function dockviewSetPendingUserPanelActivation', dockviewCommitStart));
    assert.ok(dockviewCommitBody.includes('const focusOptions = isTmuxSession(panelItem) && userInitiated')
      && dockviewCommitBody.includes('acknowledgeUserTerminalTabActivation(panelItem, options, sharedGesture)')
      && dockviewCommitBody.includes('setFocusedPanelItem(panelItem, {...options, userInitiated, deferSideSync: userInitiated})')
      && dockviewCommitBody.includes('commitUserTerminalTabActivation(panelItem, focusOptions, generation, sharedGesture)'), 'Dockview focus reuses the already-acknowledged click through the shared activation owner');
    const paneActivationBody = appSource.slice(appSource.indexOf('function activatePaneTab('), appSource.indexOf('async function selectSession('));
    assert.ok(paneActivationBody.includes('commitUserTerminalTabActivation(session, focusOptions, generation)'), 'clicking a tmux pane tab routes through the shared deferred Finder owner');
    assert.ok(/function activatePaneTab\([^]*?isFileEditorItem\(session\)[^]*?changedFileOwnerSessionForPath\(path, \{owners\}\)[^]*?owners\.length === 1[^]*?noteFileExplorerChangesSessionInteraction\(owner\)/.test(appSource), 'clicking a file tab commits an exact-path Differ owner, falling back to a single owner only');
    const exactOwnerApi = loadYomux('', ['1', '2', '5']);
    const exactPath = '/home/test/parser-toolkits/tests/check/widgetkit/table.py';
    const similarPath = '/home/test/parser-toolkits/acceptance/utils/tests/check/widgetkit/table.py';
    const exactItem = exactOwnerApi.fileEditorItemFor(exactPath);
    exactOwnerApi.setFileExplorerSessionFilesPayloadForTest({session: '5', loaded: true, files: [], repos: [], errors: []});
    exactOwnerApi.setSessionFilesCachePayloadForTest('1', {loaded: true, files: [{abs_path: similarPath, status: 'M'}], repos: [], errors: []});
    exactOwnerApi.setSessionFilesCachePayloadForTest('2', {loaded: true, files: [{abs_path: exactPath, status: 'M'}], repos: [], errors: []});
    exactOwnerApi.setOpenFileOwner(exactPath, exactItem, {ownerSession: '1'});
    exactOwnerApi.setOpenFileOwner(exactPath, exactItem, {ownerSession: '2'});
    const exactOwnerSlots = exactOwnerApi.emptyLayoutSlots();
    exactOwnerSlots[exactOwnerApi.layoutTreeKey] = exactOwnerApi.leafNode('left');
    exactOwnerSlots.left = exactOwnerApi.paneStateWithTabs([exactItem, '5'], '5');
    exactOwnerApi.setLayoutSlotsForTest(exactOwnerSlots);
    exactOwnerApi.activatePaneTab('left', exactItem, {userInitiated: true});
    assert.equal(exactOwnerApi.fileExplorerSessionFilesTargetSessionForTest(), '2', 'file-tab click chooses the one session with the exact changed absolute path');
    exactOwnerApi.setSessionFilesCachePayloadForTest('1', {loaded: true, files: [{abs_path: exactPath, status: 'M'}], repos: [], errors: []});
    assert.equal(exactOwnerApi.changedFileOwnerSessionForPathForTest(exactPath, {owners: ['1', '2']}), '', 'same absolute file changed by multiple sessions remains ambiguous');
    const terminalInputStart = appSource.indexOf('function startTerminal(');
    const terminalInputEnd = appSource.indexOf('function updateTypingIndicator(', terminalInputStart);
    const terminalInputBody = appSource.slice(terminalInputStart, terminalInputEnd);
    const terminalContainerBindingStart = appSource.indexOf('function bindTerminalContainerForSession(');
    const terminalContainerBindingEnd = appSource.indexOf('function startTerminal(', terminalContainerBindingStart);
    const terminalContainerBindingBody = appSource.slice(terminalContainerBindingStart, terminalContainerBindingEnd);
    const terminalDataHandlerStart = appSource.indexOf('function handleTerminalData(');
    const terminalDataHandlerBody = appSource.slice(terminalDataHandlerStart, appSource.indexOf('function shellQuote(', terminalDataHandlerStart));
    assert.ok(/scope\.ownEvent\('keydown', container, 'keydown', (?:\(\)|event) => \{[\s\S]*noteTerminalExplicitInput\(session, event\);[\s\S]*\}, \{capture: true\}\);/.test(terminalContainerBindingBody) && !/scope\.ownEvent\('keydown'[\s\S]{0,300}dismissTerminalMobileAccessory/.test(terminalContainerBindingBody), 'terminal keydown keeps the touch key palette open while committing the Finder Modified-files target');
    assert.ok(/scope\.ownEvent\('paste', container, 'paste', (?:\(\)|event) => \{[\s\S]*noteTerminalExplicitInput\(session, event\);[\s\S]*\}, \{capture: true\}\);/.test(terminalContainerBindingBody) && !/scope\.ownEvent\('paste'[\s\S]{0,240}dismissTerminalMobileAccessory/.test(terminalContainerBindingBody), 'terminal paste keeps the touch key palette open while committing the Finder Modified-files target');
    assert.ok(terminalInputBody.includes('bindTerminalContainerForSession(session, term, container);'), 'startTerminal uses the shared terminal container binding path');
    assert.ok(/term\.onData\(data => \{[\s\S]*recordTerminalMobileInputTrace\(session, 'on-data'[\s\S]*handleTerminalData\(session, data\);[\s\S]*\}\);/.test(terminalInputBody), 'startTerminal traces metadata then routes terminal bytes through the shared terminal data handler');
    assert.ok(/allowProposedApi:\s*true/.test(terminalInputBody), 'xterm opts into the unicode service needed by the Unicode11 addon');
    assert.ok(/function applyTerminalUnicode11Addon\(term\)[\s\S]*new Unicode11AddonCtor\(\)[\s\S]*term\.loadAddon\(addon\)[\s\S]*term\.unicode\.activeVersion = '11'/.test(appSource), 'xterm terminals register Unicode 11 widths for emoji cell accounting');
    assert.ok(/const term = new TerminalCtor\([\s\S]*?\}\);[\s\S]*?applyTerminalUnicode11Addon\(term\);[\s\S]*?term\.open\(container\);/.test(terminalInputBody), 'xterm Unicode widths are selected before the first terminal paint');
    assert.equal(/term\.onData\(data => \{[^]*?noteFileExplorerChangesSessionInteraction\(session\)/.test(terminalInputBody), false, 'xterm data transport does not commit Finder because hover focus can emit focus/mouse reports');
    assert.equal(/term\.onData\(data => \{[^]*?noteTerminalExplicitInput\(session\)/.test(terminalInputBody), false, 'xterm data transport does not commit Finder indirectly through explicit-input helpers because hover mouse reports can emit terminal bytes');
    assert.equal(terminalDataHandlerBody.includes('noteTerminalExplicitInput'), false, 'terminal byte handling still avoids the explicit-input helper that commits Finder targets');
    assert.ok(/function terminalDataShouldAcknowledgeAttention\(data, options = \{\}\)[\s\S]*terminalDataWithoutPassiveReports\(data, options\)\.length > 0/.test(appSource), 'terminal byte handling filters passive xterm reports before acknowledging attention');
    assert.ok(/function handleTerminalData\(session, data, options = \{\}\)[\s\S]*acknowledgeTerminalAttentionFromTransportInput\(session, filtered, options\)/.test(appSource), 'terminal byte handling acknowledges red/yellow attention from real typed xterm input');
    // Never force on a session switch: the server answers from its cache, with or without a local copy.
    assert.ok(/fetchSessionFiles\(\{destination: 'differ', session, silent: true, background: cachedPayloadIsLoaded\}\)/.test(appSource), 'a Differ session switch keeps last-known-good rows and lets the server answer from its cache');
    assert.notEqual(api.sessionFilesCacheKeyForTest('8002'), api.sessionFilesCacheKeyForTest('8003'), 'session-files caches keep different sessions distinct');
    assert.ok(/const cached = fileExplorerSessionFilesCache\.get\(sessionFilesCacheKey\(session, 'differ'\)\)/.test(appSource), 'Differ session switches do not reuse payloads from a different ref pair');
    assert.ok(/function switchFileExplorerChangesSession\(session\)[\s\S]*if \(cachedPayloadIsLoaded\) \{[\s\S]*setSessionFilesPayloadForDestination\('differ', cached\.payload\)/.test(appSource), 'Differ session switches apply cached target payloads immediately before a coalesced refresh');
    assert.ok(/function switchFileExplorerChangesSession\(session\)[\s\S]*scheduleFileExplorerActiveTabSync\(session, \{explicit: true\}\);[\s\S]*if \(itemInLayout\(tabberItemId\) && focusedPanelItem === tabberItemId\)/.test(appSource), 'Finder session switches sync the root from tmux metadata before choosing the lightweight Tabber or session-files path');
    assert.ok(/sessionFilesCacheForDestination\(destination\)\.set\(sessionFilesCacheKey\(session, destination\), \{payload: nextPayload, signature\}\)/.test(appSource), 'each destination stores payloads under the same comparison-aware key it reads');
    assert.ok(/function applySessionFilesPayloadFromPush\([\s\S]*sessionFilesDestinationsForRequest\(request, session\)/.test(appSource), 'SSE session-files payloads route only to Finder or Differ records whose current request matches');
    const stalePushApi = loadYomux('', ['1']);
    stalePushApi.setFileExplorerModeForTest('diff');
    stalePushApi.setFileExplorerChangesSelectedSessionForTest('1');
    stalePushApi.setDiffRefsByRepoForTest('/home/test/vsrv-0.22.0', {from: '0b3ba88', to: 'current'});
    stalePushApi.setFileExplorerSessionFilesPayloadForTest({
      session: '1',
      loaded: true,
      files: [],
      repos: [{repo: '/home/test/vsrv-0.22.0', count: 8, added: 270, removed: 8}],
      errors: [],
    });
    const worktreeRequest = {
      session: '1',
      hours: 24,
      from_ref: 'HEAD',
      to_ref: 'current',
    };
    assert.equal(stalePushApi.sessionFilesRequestMatchesDestinationForTest(worktreeRequest, '1', 'differ'), false, 'a HEAD/current session-files push does not match active per-repo Differ refs');
    assert.equal(stalePushApi.sessionFilesRequestMatchesDestinationForTest(worktreeRequest, '1', 'finder'), true, 'the same HEAD/current push remains current for Finder');
    assert.equal(stalePushApi.applySessionFilesPayloadFromPushForTest(
      {session: '1', loaded: true, files: [], repos: [{repo: '/home/test/vsrv-0.22.0', count: 0, added: 0, removed: 0}]},
      worktreeRequest,
    ), true, 'the worktree push updates Finder even while Differ uses historical refs');
    assert.equal(stalePushApi.sessionFilesPayloadForTest().repos[0].added, 270, 'Finder worktree push leaves the visible historical Differ payload intact');
    assert.equal(stalePushApi.finderSessionFilesPayloadForTest().repos[0].added, 0, 'Finder receives the matching worktree payload');
    const rootlessDifferApi = loadYomux('', ['8002']);
    const yomuxRepo = '/home/tester/yolomux.dev8002';
    rootlessDifferApi.setFileExplorerModeForTest('diff');
    const rootlessSlots = rootlessDifferApi.emptyLayoutSlots();
    rootlessSlots[rootlessDifferApi.layoutTreeKey] = rootlessDifferApi.splitNode('row', rootlessDifferApi.leafNode('left'), rootlessDifferApi.leafNode('right'));
    rootlessSlots.left = rootlessDifferApi.paneStateWithTabs([rootlessDifferApi.finderItemId], rootlessDifferApi.finderItemId);
    rootlessSlots.right = {...rootlessDifferApi.paneStateWithTabs([rootlessDifferApi.differItemId], rootlessDifferApi.differItemId), paneRole: 'side', side: 'right'};
    rootlessDifferApi.setLayoutSlotsForTest(rootlessSlots);

    rootlessDifferApi.setFileExplorerChangesSelectedSessionForTest('8002');
    rootlessDifferApi.setFileExplorerSessionFilesPayloadForTest({
      session: '8002',
      loaded: true,
      files: [{session: '8002', repo: yomuxRepo, path: 'docs/DONE.md', abs_path: `${yomuxRepo}/docs/DONE.md`, status: 'M'}],
      repos: [{repo: yomuxRepo, count: 1, touched_count: 1, added: 4, removed: 0}],
      errors: [],
    });
    assert.equal(rootlessDifferApi.applySessionFilesPayloadFromPushForTest(
      {session: '8002', loaded: true, files: [], repos: [], errors: []},
      {session: '8002', hours: 24, from_ref: 'HEAD', to_ref: 'current'},
    ), true, 'rootless worktree push can update Finder without blanking a loaded same-session Differ repo');
    assert.equal(rootlessDifferApi.sessionFilesPayloadForTest().repos[0].repo, yomuxRepo, 'rootless Finder push leaves the yolomux.dev8002 Differ repo visible');
    assert.equal(rootlessDifferApi.applySessionFilesPayloadFromPushForTest(
      {session: '8002', loaded: true, refreshing: true, files: [], repos: [{repo: yomuxRepo, count: 0, touched_count: 0, added: 0, removed: 0}], errors: []},
      {session: '8002', hours: 24, from_ref: 'HEAD', to_ref: 'current'},
    ), true, 'local-refresh worktree placeholder can update Finder without replacing a loaded same-session Differ repo');
    assert.equal(rootlessDifferApi.sessionFilesPayloadForTest().repos[0].added, 4, 'Finder local-refresh placeholder leaves the visible Differ payload intact');
    assert.equal(rootlessDifferApi.sessionFilesPanelIsLoadingForTest(
      {session: '8002', loaded: true, refreshing: true, files: [], repos: [{repo: yomuxRepo, count: 0, touched_count: 0, added: 0, removed: 0}], errors: []},
    ), true, 'a rooted local-refresh placeholder renders as loading instead of a completed zero-diff result');
    assert.equal(rootlessDifferApi.applySessionFilesPayloadFromPushForTest(
      {session: '8002', loaded: true, files: [], repos: [{repo: yomuxRepo, count: 0, touched_count: 0, added: 0, removed: 0}], errors: []},
      {session: '8002', hours: 24, from_ref: 'HEAD', to_ref: 'current'},
    ), true, 'clean session-files push with the live repo root still clears Differ rows');
    assert.equal(rootlessDifferApi.sessionFilesPayloadForTest().repos[0].count, 0, 'clean rooted payload replaces the previous dirty count');
    const staleRefApi = loadYomux('', ['8002']);
    staleRefApi.setFileExplorerModeForTest('diff');
    staleRefApi.setFileExplorerChangesSelectedSessionForTest('8002');
    staleRefApi.setFileExplorerSessionFilesPayloadForTest({
      session: '8002',
      loaded: true,
      files: [{session: '8002', repo: yomuxRepo, path: 'docs/DONE.md', abs_path: `${yomuxRepo}/docs/DONE.md`, status: 'M'}],
      repos: [{repo: yomuxRepo, count: 1, touched_count: 1, added: 4, removed: 0}],
      errors: [],
    });
    staleRefApi.setDiffRefsByRepoForTest('/home/tester/yolomux.dev2', {from: 'HEAD', to: 'current'});
    staleRefApi.setDiffRefsByRepoForTest('/home/tester/vortex/vsrv-0.22.0', {from: '0b3ba88f165976e77ca5e6a7a3f5bba4562b80af', to: 'current'});
    staleRefApi.setDiffRefsByRepoForTest('/home/tester/vortex/vortex-utils.dev', {from: 'bc81c855a74be44b19941546d624bfb647f48055', to: 'current'});
    staleRefApi.setDiffRefsByRepoForTest(yomuxRepo, {from: 'HEAD', to: 'current'});
    assert.equal(staleRefApi.sessionFilesCacheKeyForTest('8002').includes('&refs='), false, 'session-files requests omit stale repo refs and global-equivalent HEAD/current overrides');
    staleRefApi.setDiffRefsByRepoForTest(yomuxRepo, {from: 'abc1234', to: 'current'});
    const sessionFilesQuery = staleRefApi.sessionFilesCacheKeyForTest('8002').split('\x1f')[1];
    const sessionFilesRefs = JSON.parse(new URLSearchParams(sessionFilesQuery).get('refs'));
    assert.deepStrictEqual(Object.keys(sessionFilesRefs), [yomuxRepo], 'session-files requests keep only the current Differ repo override');
    assert.deepStrictEqual(sessionFilesRefs[yomuxRepo], {from: 'abc1234', to: 'current'}, 'the current repo override remains intact');
    assert.ok(/function sessionFilesPayloadIsFinderWorktree\([\s\S]*from_ref \|\| 'HEAD'[\s\S]*to_ref \|\| 'current'/.test(appSource), 'Finder file mode can preserve an already-loaded HEAD/current payload for sync planning');
    assert.ok(/function sessionFilesPayloadShouldPreserveCurrent\([\s\S]*sessionFilesPayloadIsRootlessEmpty\(nextPayload\)[\s\S]*sessionFilesRepoRoots\(current\)\.length > 0/.test(appSource), 'Differ ignores rootless empty session-files pushes after a rooted payload is already visible');
    assert.ok(/function sessionFilesPayloadShouldPreserveCurrent\([\s\S]*sessionFilesPayloadIsRefreshing\(nextPayload\)[\s\S]*sessionFilesRepoRoots\(current\)\.length > 0/.test(appSource), 'Differ ignores local-refresh placeholders after a rooted payload is already visible');
    assert.ok(/function sessionFilesPayloadHasVisibleDifferResult\(payload, files = null\)[\s\S]*sessionFilesPayloadIsRefreshing\(payload\)[\s\S]*return false/.test(appSource), 'a rooted local-refresh placeholder remains loading until real files, warnings, or errors arrive');
    assert.ok(/function applySessionFilesPayloadToDestination\(destination, payload, request, session, options = \{\}\)[\s\S]*const wasLoading = sessionFilesLoadingForDestination\(destination\);[\s\S]*options\.clearLoading !== false && wasLoading[\s\S]*setSessionFilesLoadingForDestination\(destination, false\)/.test(appSource), 'accepted session-files pushes clear each destination stale foreground loading flag before rerendering');
    assert.ok(/if \(backgroundRefresh && sessionFilesPayloadShouldPreserveCurrent\(nextPayload, destination\)\) return;/.test(appSource), 'background refreshes cannot blank a rooted destination payload with a rootless empty result');
    staleRefApi.setSessionFilesPayloadForTest({session: '8002', loaded: false, repos: [], files: [], errors: []});
    const loadingRefs = JSON.parse(new URLSearchParams(staleRefApi.sessionFilesCacheKeyForTest('8002').split('\x1f')[1]).get('refs'));
    assert.deepStrictEqual(loadingRefs, sessionFilesRefs, 'retiring displayed rows preserves the same-session comparison scope');
    assert.equal(staleRefApi.sessionFilesRequestForDestinationForTest('differ', 'other-session').repo_refs, null, 'explicit requests cannot borrow another session comparison scope');
    assert.equal(new URLSearchParams(staleRefApi.sessionFilesCacheKeyForTest('other-session').split('\x1f')[1]).get('refs'), null, 'cache identities use the requested session scope');
    assert.ok(/function noteFileExplorerChangesSessionInteraction\(session\)[\s\S]*fileExplorerChangesSelectedSession = session;[\s\S]*document\.querySelector\('\.file-explorer-changes-panel'\)[\s\S]*switchFileExplorerChangesSession\(session\)/.test(appSource), 'committing a session refreshes the mounted Finder/Differ surface without a parallel global-mode branch');
    const finderRequest = staleRefApi.sessionFilesRequestForDestinationForTest('finder', '8002');
    assert.equal(finderRequest.from_ref, 'HEAD');
    assert.equal(finderRequest.to_ref, 'current');
    assert.equal(finderRequest.repo_refs, null, 'Finder remains independent of Differ comparison choices');
    assert.ok(/function sessionFilesRepoRoots\(payload = fileExplorerFinderSessionFilesState\.payload\)/.test(appSource), 'Finder Sync root planning defaults to the working-tree record rather than the active Differ comparison');
    assert.ok(/const destination = fileExplorerViewForItem\(panel\.dataset\.panelItem\) === 'finder' \? 'finder' : 'differ';[\s\S]*destination === 'finder' \? fileExplorerFinderTargetSession\(\) : fileExplorerSessionFilesTargetSession\(\)/.test(appSource), 'the shared Reload handler targets the mounted Finder or Differ record instead of treating both panels as Finder');
    assert.ok(/function setFileExplorerMode\(mode\)[\s\S]*fileExplorerItemForView\(mode\)[\s\S]*openFileSurface\(item\)/.test(appSource), 'the legacy mode entry point now activates the matching independent surface instead of maintaining a second renderer mode');
    assert.ok(/\[data-file-explorer-refresh\][\s\S]*refreshFileExplorerTrees\(\{fresh: true\}\);\s*fetchSessionFiles\(\{destination: 'finder', session: fileExplorerFinderTargetSession\(\), silent: true, force: true\}\)/.test(appSource), 'Finder Reload bypasses the directory cache and refreshes its working-tree overlay');
    assert.equal(appSource.includes("state.kind === 'text' && !fileEditorAutosaveEnabled"), false, 'clean external file changes auto-reload even when autosave is off');
    assert.equal(appSource.includes('data-file-editor-close'), false, 'pane frame close uses the pane-close path, not active file-tab close');
    assert.equal(filesTab.includes('agent-icon file'), false);
    assert.ok(api.menuTabCommand(api.finderItemId).html.includes('app-menu-ui-icon-finder'));
    assert.ok(api.menuTabCommand('__prefs__').html.includes('app-menu-ui-icon-gear'));
    assert.ok(api.menuTabCommand('__info__').html.includes('app-menu-ui-icon-branch-info'));
    assert.ok(api.menuTabCommand('__yoagent__').html.includes('app-menu-ui-icon-robot'), 'YO!Agent uses the shared robot icon');
    assert.ok(api.menuTabCommand('__chat__').html.includes('app-menu-ui-icon-chat-bubble'), 'YO!chat uses the shared speech-bubble icon');
    assert.ok(api.menuTabCommand('__debug__').html.includes('app-menu-ui-icon-chart'), 'YO!stats uses the shared chart icon');
    assert.equal(api.menuTabCommand('__changes__').html.includes('app-menu-ui-icon-changes'), false, 'retired standalone Differ no longer has a menu/tab icon');
    assert.ok(api.menuTabCommand('file:/home/test/README.md').html.includes('app-menu-ui-icon-document'));
    assert.equal(api.platformWindowControlClass('minimize'), 'pc-window-control pc-minimize');
    assert.equal(api.platformWindowControlClass('close'), 'pc-window-control pc-close');
    assert.equal(api.platformWindowControlClass('zoom'), 'pc-window-control pc-zoom');
    const pcSingleSlots = api.emptyLayoutSlots();
    pcSingleSlots[api.layoutTreeKey] = api.leafNode('left');
    pcSingleSlots.left = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(pcSingleSlots);
    const pcPaneControls = api.panelControlsHtml('1');
    assert.ok(pcPaneControls.includes('pane-minimize pc-window-control pc-minimize'));
    assert.ok(pcPaneControls.includes('pane-expand pc-window-control pc-zoom'));
    assert.ok(pcPaneControls.includes('panel-detail-toggle pane-detail-toggle pc-window-control pc-minimize'));
    assert.equal(pcPaneControls.includes('>Info</button>'), false);
    assert.ok(pcPaneControls.indexOf('pane-detail-toggle') < pcPaneControls.indexOf('pane-minimize'));
    assert.ok(pcPaneControls.indexOf('pane-expand') < pcPaneControls.indexOf('pane-minimize'), 'shared frame controls order the expand (+) before minimize (_)');
    assert.ok(/data-pane-expand="1"[^>]* hidden/.test(pcPaneControls), 'hidden pane-expand controls keep their dataset and explicit hidden state through the shared button builder');
    const expandablePcSlots = api.emptyLayoutSlots();
    expandablePcSlots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 50);
    expandablePcSlots.left = api.paneStateWithTabs(['1'], '1');
    expandablePcSlots.slot1 = api.paneStateWithTabs(['2'], '2');
    api.setLayoutSlotsForTest(expandablePcSlots);
    assert.equal(api.canPaneExpand('1'), true);
    assert.ok(api.panelControlsHtml('1').includes('pane-expand pc-window-control pc-zoom'));
    assert.equal(/data-pane-expand="1"[^>]* hidden/.test(api.panelControlsHtml('1')), false);
    const placeholderPcSlots = api.emptyLayoutSlots();
    placeholderPcSlots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 50);
    placeholderPcSlots.left = api.paneStateWithTabs(['1'], '1');
    placeholderPcSlots.slot1 = api.emptyPlaceholderPaneState();
    api.setLayoutSlotsForTest(placeholderPcSlots);
    assert.equal(api.canPaneExpand('1'), false);
    assert.ok(/data-pane-expand="1"[^>]* hidden/.test(api.panelControlsHtml('1')));

  });

  test('platform-specific Finder controls and fresh layout URLs retain their independent defaults', () => {
  const macApi = loadYomux('', ['1'], 'http:', 'MacIntel');
  assert.equal(macApi.fileExplorerLabel(), 'Finder');
  assert.equal(macApi.platformWindowControlClass('minimize'), 'pc-window-control pc-minimize');
  assert.equal(macApi.platformWindowControlClass('close'), 'pc-window-control pc-close');
  assert.equal(macApi.platformWindowControlClass('zoom'), 'pc-window-control pc-zoom');
  const macPaneControls = macApi.panelControlsHtml('1');
  assert.ok(macPaneControls.includes('data-pane-minimize="1"'));
  assert.ok(macPaneControls.includes('data-detail-toggle="1"'));
  assert.ok(macPaneControls.includes('pane-minimize pc-window-control pc-minimize'));
  assert.ok(macPaneControls.indexOf('pane-detail-toggle') < macPaneControls.indexOf('pane-minimize'));
  assert.ok(macPaneControls.includes('data-pane-expand="1"'));
  assert.ok(macPaneControls.includes('pane-expand pc-window-control pc-zoom'));
  assert.ok(macPaneControls.indexOf('pane-expand') < macPaneControls.indexOf('pane-minimize'), 'Mac frame controls use the shared + then _ order');
  assert.ok(/data-pane-expand="1"[^>]* hidden/.test(macPaneControls));
  const macFinderControls = macApi.panelControlsHtml(macApi.finderItemId);
  assert.ok(macFinderControls.includes(`data-pane-minimize="${macApi.finderItemId}"`));
  assert.equal(macFinderControls.includes('data-pane-close'), false);
  assert.equal(macFinderControls.includes('data-pane-expand'), false);
  const macFinderFields = macApi.tabSearchFields(macApi.fileExplorerItemId);
  assert.ok(macFinderFields.includes('Finder'), 'Finder tab indexes its visible macOS name');
  assert.ok(macFinderFields.includes('File Explorer'), 'Finder tab also indexes the File Explorer alias');
  assert.equal(macApi.commandPaletteMatches({group: 'Tabs', label: 'Finder', detail: '', searchFields: macFinderFields}, 'File Explorer'), true, 'typing File Explorer finds the Finder command palette row');

  const forcedPcApi = loadYomux('?platform=pc', ['1'], 'http:', 'MacIntel');
  assert.equal(forcedPcApi.fileExplorerLabel(), 'File Explorer');
  assert.ok(forcedPcApi.tabSearchFields(forcedPcApi.fileExplorerItemId).includes('Finder'), 'File Explorer tab also indexes the Finder alias');
  assert.equal(forcedPcApi.platformWindowControlClass('close'), 'pc-window-control pc-close');

  const forcedMacApi = loadYomux('?platform=mac', ['1'], 'http:', 'Linux x86_64');
  assert.equal(forcedMacApi.fileExplorerLabel(), 'Finder');
  assert.equal(forcedMacApi.platformWindowControlClass('close'), 'pc-window-control pc-close');

  const watchApi = loadYomux('', ['1']);
  const visiblePath = '/repo/README.md';
  const backgroundPath = '/repo/NOTES.md';
  const visibleItem = watchApi.registerFileEditorLayoutItem(visiblePath);
  const backgroundItem = watchApi.registerFileEditorLayoutItem(backgroundPath);
  const watchSlots = watchApi.emptyLayoutSlots();
  watchSlots[watchApi.layoutTreeKey] = watchApi.splitNode('row', watchApi.leafNode('left'), watchApi.leafNode('right'));
  watchSlots.left = watchApi.paneStateWithTabs([backgroundItem, visibleItem], visibleItem);
  watchSlots.right = watchApi.paneStateWithTabs(['1'], '1');
  watchApi.setLayoutSlotsForTest(watchSlots);
  watchApi.setOpenFileStateForTest(visiblePath, {dirty: false});
  watchApi.setOpenFileStateForTest(backgroundPath, {dirty: false});
  assert.deepStrictEqual([...watchApi.visibleFileEditorWatchFilesForTest()], [visiblePath], 'active visible editor files use the fast watch list');
  assert.deepStrictEqual([...watchApi.backgroundFileEditorWatchFilesForTest()], [], 'clean background editor tabs do not retain a watch');
  watchApi.setOpenFileStateForTest(backgroundPath, {dirty: true});
  assert.deepStrictEqual([...watchApi.backgroundFileEditorWatchFilesForTest()], [backgroundPath], 'dirty background editor tabs retain the slower conflict watch');
  assert.deepStrictEqual([...watchApi.clientServerWatchStateForTest().files], [visiblePath], 'watch payload sends active editor files under files');
  assert.deepStrictEqual([...watchApi.clientServerWatchStateForTest().background_files], [backgroundPath], 'watch payload sends background editor files separately');
  watchApi.activatePaneTab('left', backgroundItem, {userInitiated: true});
  assert.deepStrictEqual([...watchApi.visibleFileEditorWatchFilesForTest()], [backgroundPath], 'activating a background editor promotes it to the fast watch list');
  assert.deepStrictEqual([...watchApi.backgroundFileEditorWatchFilesForTest()], [], 'the previously visible clean editor does not move to the slower watch list');
  watchApi.setDocumentVisibilityForTest('hidden');
  assert.deepStrictEqual(canonical(watchApi.clientServerWatchStateForTest()), {
    client_id: watchApi.clientServerWatchStateForTest().client_id, roots: [], search_roots: [], root_surfaces_version: 2, root_surfaces: [], files: [], open_files: [], background_files: [], context_items: [], activity_summary: {visible: false}, session_files: [],
  }, 'hidden documents unregister pane polling and producer requests before file identities are loaded');
  watchApi.setOpenFileStateForTest(visiblePath, {dirty: false, fileId: '1:1'});
  watchApi.setOpenFileStateForTest(backgroundPath, {dirty: false, fileId: '1:2'});
  assert.deepStrictEqual(canonical(watchApi.clientServerWatchStateForTest().open_files), [
    {path: backgroundPath, file_id: '1:2', tracking_id: '', revision: 0},
    {path: visiblePath, file_id: '1:1', tracking_id: '', revision: 0},
  ], 'hidden documents retain clean foreground and background files for relocation');

  const transcriptWatchApi = loadYomux('', ['1', '2']);
  const transcriptWatchSlots = transcriptWatchApi.emptyLayoutSlots();
  transcriptWatchSlots[transcriptWatchApi.layoutTreeKey] = transcriptWatchApi.splitNode('row', transcriptWatchApi.leafNode('left'), transcriptWatchApi.leafNode('right'));
  transcriptWatchSlots.left = transcriptWatchApi.paneStateWithTabs(['1'], '1');
  transcriptWatchSlots.right = transcriptWatchApi.paneStateWithTabs(['2'], '2');
  transcriptWatchApi.setLayoutSlotsForTest(transcriptWatchSlots);
  assert.deepStrictEqual(canonical(transcriptWatchApi.clientServerWatchStateForTest().context_items), [], 'terminal tabs do not subscribe to transcript context payloads');
  transcriptWatchApi.activateTerminalDetailTabForTest('1', 'transcript');
  assert.deepStrictEqual(canonical(transcriptWatchApi.clientServerWatchStateForTest().context_items), [{session: '1', messages: 200, pane_target: ''}], 'only the visible transcript pane subscribes to context payloads');
  transcriptWatchApi.activateTerminalDetailTabForTest('1', 'terminal');
  assert.deepStrictEqual(canonical(transcriptWatchApi.clientServerWatchStateForTest().context_items), [], 'leaving the transcript pane removes the context subscription');

  const selfHealingFinderUrlApi = loadYomux('?sessions=1&layout=left&tabs=left:1,2,3,4,5,6,ant', ['1', '2', '3', '4', '5', '6', 'ant']);
  assert.deepStrictEqual([selfHealingFinderUrlApi.finderItemId, selfHealingFinderUrlApi.differItemId, selfHealingFinderUrlApi.tabberItemId].map(item => selfHealingFinderUrlApi.itemInLayout(item)), [false, false, false], 'an explicit file-surface-less URL remains authoritative');
  assert.deepStrictEqual(Array.from(selfHealingFinderUrlApi.layoutSlotKeys(selfHealingFinderUrlApi.currentSlots())), ['left']);
  const singlePaneUrlApi = loadYomux(
    '?sessions=1&layout=left&tabs=left:1,2,3,4,5,6,ant',
    ['1', '2', '3', '4', '5', '6', 'ant'],
    'http:',
    'Linux x86_64',
    'admin',
    fileExplorerClosedOptions(),
  );
  assert.deepStrictEqual(Array.from(singlePaneUrlApi.layoutSlotKeys(singlePaneUrlApi.currentSlots())), ['left']);
  assert.deepStrictEqual(Array.from(singlePaneUrlApi.paneTabs('left')), ['1', '2', '3', '4', '5', '6', 'ant']);
  assert.equal(singlePaneUrlApi.canPaneExpand('1'), false);
  assert.ok(/data-pane-expand="1"[^>]* hidden/.test(singlePaneUrlApi.panelControlsHtml('1')));

  const staleFinderWidthUrlApi = loadYomux(
    '?sessions=1,2&layout=row@22(left,slot1)&tabs=left:1;slot1:2',
    ['1', '2'],
    'http:',
    'Linux x86_64',
    'admin',
    fileExplorerClosedOptions(),
  );
  assert.deepStrictEqual(canonical(staleFinderWidthUrlApi.serialize(staleFinderWidthUrlApi.currentSlots())), {
    tree: {split: 'row', pct: 22, children: [{slot: 'left'}, {slot: 'slot1'}]},
    panes: {
      left: {tabs: ['1'], active: '1'},
      slot1: {tabs: ['2'], active: '2'},
    },
  }, 'explicit generic pane roles preserve their serialized 22% split');
  assert.equal(staleFinderWidthUrlApi.layoutParamValue(staleFinderWidthUrlApi.currentSlots()), 'row@22(left,slot1)');

  const finderBesideSinglePaneUrlApi = loadYomux(
    '?sessions=files,3&layout=row@22(slot1,left)&tabs=slot1:files;left:1,6,5,2,ant,4,3*',
    ['1', '2', '3', '4', '5', '6', 'ant'],
  );
  assert.deepStrictEqual(Array.from(finderBesideSinglePaneUrlApi.layoutSlotKeys(finderBesideSinglePaneUrlApi.currentSlots())), ['slot1', 'left']);
  assert.equal(finderBesideSinglePaneUrlApi.activeItemForSide('slot1'), finderBesideSinglePaneUrlApi.finderItemId);
  assert.deepStrictEqual(Array.from(finderBesideSinglePaneUrlApi.paneTabs('slot1')), [finderBesideSinglePaneUrlApi.finderItemId, finderBesideSinglePaneUrlApi.differItemId, finderBesideSinglePaneUrlApi.tabberItemId]);
  assert.deepStrictEqual(Array.from(finderBesideSinglePaneUrlApi.paneTabs('left')), ['1', '6', '5', '2', 'ant', '4', '3']);
  assert.equal(finderBesideSinglePaneUrlApi.activeItemForSide('left'), '3');
  assert.equal(finderBesideSinglePaneUrlApi.canPaneExpand('3'), false);
  assert.ok(/data-pane-expand="3"[^>]* hidden/.test(finderBesideSinglePaneUrlApi.panelControlsHtml('3')));

  const defaultFinderApi = loadYomux('', ['1', '2']);
  assert.equal(defaultFinderApi.itemInLayout(defaultFinderApi.finderItemId), true, 'param-less boot includes Finder');
  assert.equal(defaultFinderApi.itemInLayout(defaultFinderApi.differItemId), true, 'param-less boot includes Differ');
  assert.equal(defaultFinderApi.itemInLayout(defaultFinderApi.tabberItemId), true, 'param-less boot includes Tabber');
  assert.equal(defaultFinderApi.itemInLayout(defaultFinderApi.finderItemId, defaultFinderApi.defaultLayoutSlots()), true, 'defaultLayoutSlots includes the file-surface home');
  const sessionsOnlyFinderApi = loadYomux('?sessions=1', ['1', '2']);
  assert.equal(sessionsOnlyFinderApi.itemInLayout(sessionsOnlyFinderApi.finderItemId), true, 'sessions-only boot includes Finder');
  assert.equal(sessionsOnlyFinderApi.itemInLayout(sessionsOnlyFinderApi.differItemId), true, 'sessions-only boot includes Differ');
  assert.equal(sessionsOnlyFinderApi.itemInLayout(sessionsOnlyFinderApi.tabberItemId), true, 'sessions-only boot includes Tabber');
  });

  test('cross-surface host state 10: app shortcut hides all three file-surface tabs atomically', () => {
    const finderToggleSlots = api.emptyLayoutSlots();
    finderToggleSlots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('right'), 31);
    finderToggleSlots.left = api.paneStateWithTabs([api.finderItemId, api.differItemId, api.tabberItemId], api.finderItemId);
    finderToggleSlots.right = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(finderToggleSlots);
    api.setFocusedPanelItem('1');
    api.toggleFileExplorerShortcut();
    assert.equal([api.finderItemId, api.differItemId, api.tabberItemId].some(item => api.itemInLayout(item)), false, 'app shortcut hides all three file-surface tabs atomically');
    assert.equal(api.statusTextForTest(), `${api.fileExplorerLabel()} hidden - ${api.appShortcutText('B')} restores`, 'hiding Finder announces how to restore it');
    assert.equal(api.focusedPanelItemForTest(), '1', 'hiding Finder keeps focus on the active terminal');
    api.toggleFileExplorerShortcut();
    assert.deepStrictEqual([api.finderItemId, api.differItemId, api.tabberItemId].map(item => api.itemInLayout(item)), [true, true, true], 'app shortcut restores the complete triplet');
    assert.equal(api.layoutParamValue(api.currentSlots()), 'row@22(left,right)', 'app shortcut restores the documented default triplet home width');
    assert.equal(api.focusedPanelItemForTest(), api.finderItemId, 'restoring the triplet activates Finder');
    api.toggleFileExplorerShortcut();
    api.toggleFileExplorerShortcut();
    assert.deepStrictEqual([api.finderItemId, api.differItemId, api.tabberItemId].map(item => api.itemInLayout(item)), [true, true, true], 'app shortcut restoration needs no parallel layout snapshot');

    const focusedEditor = api.testElementForId('shortcut-editor');
    focusedEditor.className = 'cm-editor';
    api.setDocumentActiveElementForTest(focusedEditor);
    const shortcutListeners = api.windowListenersForTest('keydown');
    const shortcutEvent = {
      key: 'b',
      code: 'KeyB',
      metaKey: false,
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      target: focusedEditor,
      prevented: false,
      preventDefault() { this.prevented = true; },
      stopPropagation() {},
    };
    shortcutListeners.forEach(listener => listener(shortcutEvent));
    assert.equal(shortcutEvent.prevented, false, 'Cmd/Ctrl-B is not stolen while editor focus owns text formatting');
    assert.deepStrictEqual([api.finderItemId, api.differItemId, api.tabberItemId].map(item => api.itemInLayout(item)), [true, true, true], 'blocked Cmd/Ctrl-B does not hide the triplet from editor focus');
    api.setDocumentActiveElementForTest(null);
    const macFinderShortcutApi = loadYomux('?platform=mac', ['1'], 'http:', 'MacIntel');
    const macTerminalTarget = macFinderShortcutApi.testElementForId('mac-shortcut-xterm');
    macTerminalTarget.className = 'xterm';
    macFinderShortcutApi.setDocumentActiveElementForTest(macTerminalTarget);
    assert.equal(macFinderShortcutApi.globalShortcutTargetAllowsAppAction(macTerminalTarget), false, 'terminal focus is still blocked for generic app shortcuts');
    assert.equal(macFinderShortcutApi.globalShortcutTargetAllowsFinderShortcut(macTerminalTarget), true, 'Mac Cmd-B is allowed from terminal focus');
    assert.equal(macFinderShortcutApi.globalShortcutShouldToggleFinderForTest({
      key: 'b',
      code: 'KeyB',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      target: macTerminalTarget,
    }), true, 'Mac Cmd-B toggles Finder even when terminal focus owns the hidden xterm textarea');
    const pcTerminalTarget = api.testElementForId('pc-shortcut-xterm');
    pcTerminalTarget.className = 'xterm';
    api.setDocumentActiveElementForTest(pcTerminalTarget);
    assert.equal(api.globalShortcutShouldToggleFinderForTest({
      key: 'b',
      code: 'KeyB',
      metaKey: false,
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      target: pcTerminalTarget,
    }), false, 'PC/Linux Ctrl-B is not stolen from a focused terminal because tmux owns it');
    api.setDocumentActiveElementForTest(null);

    const fileEditorItem = api.registerFileEditorLayoutItem('/home/test/yolomux.dev/README.md');
    const fileEditorSlots = api.emptyLayoutSlots();
    fileEditorSlots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.splitNode('row', api.leafNode('slot1'), api.leafNode('slot2'), 50), 20);
    fileEditorSlots.left = api.paneStateWithTabs([api.finderItemId, api.differItemId, api.tabberItemId], api.finderItemId);
    fileEditorSlots.slot1 = api.paneStateWithTabs([fileEditorItem], fileEditorItem);
    fileEditorSlots.slot2 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(fileEditorSlots);
    api.setLayoutColumnRectsForTest({
      left: {left: 0, right: 220, top: 0, bottom: 800, width: 220, height: 800},
      slot1: {left: 230, right: 580, top: 0, bottom: 800, width: 350, height: 800},
      slot2: {left: 590, right: 1190, top: 0, bottom: 800, width: 600, height: 800},
    });
    assert.equal(api.largestPaneSlotForFileEditor(['slot1']), 'slot2', 'file editor helpers choose the next biggest existing non-Finder pane');

    const delayHtml = api.preferencesPanelHtmlForTest('delay', ['Performance']);
    assert.ok(delayHtml.includes('data-preference-section="performance"'), 'delay search shows Performance');
    assert.equal(/data-preference-section="performance"[\s\S]*preferences-settings" hidden/.test(delayHtml), false, 'search expands matching collapsed sections');
    assert.ok(delayHtml.includes('Server SSE: editor file-change poll'), 'delay search surfaces server SSE timing settings');
    assert.equal(api.preferenceItemMatches({label: 'Theme'}, '\u4e0d\u5b58\u5728'), false, 'unmatched Unicode search does not admit every setting');
    assert.equal(api.preferenceItemMatches({label: 'Theme'}, '???'), false, 'unmatched punctuation does not admit every setting');
    assert.equal(api.preferenceItemMatches({label: '\u4e3b\u9898 \u989c\u8272'}, '\u989c\u8272 \u4e3b\u9898'), true, 'Unicode search terms match independently of word order');
    preferencesCss = fs.readFileSync('static/yomux.css', 'utf8');
    const preferencesJs = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(preferencesCss.startsWith('/* GENERATED by tools/static_build.py from static_src/'), 'generated CSS has a do-not-edit header');
    assert.ok(/\.preferences-section-toggle\s*\{[\s\S]*color:\s*var\(--pane-tab-text\)[\s\S]*background:\s*var\(--pane-bar-bg,\s*var\(--panel2\)\)/.test(preferencesCss), 'Preferences section headers use the same background token as the pane tab container');
    assert.ok(/\.preferences-search-button\s*\{[\s\S]*font:\s*700 var\(--ui-font-size-sm\)\/1\.1 var\(--ui-font\)/.test(preferencesCss), 'Preferences search button uses the normal UI font, not condensed tab text');
    assert.ok(preferencesCss.includes('--file-explorer-changes-min-block-size: 96px'), 'modified-files resizer shares a stable min-size token');
    assert.ok(preferencesCss.includes('--drop-outline: var(--paint-white)'), '#40: dark-mode drag preview/outline consumes the shared white paint (light mode stays blue, asserted below)');
    assert.ok(preferencesCss.includes(`--text-selection-bg: ${UI_PINS.textSelectionBg}`), 'dark mode browser text selection uses a prominent blue fill');
    assert.ok(/body\.theme-light\s*\{[\s\S]*?--text-selection-bg:\s*#93c5fd/.test(preferencesCss), 'light mode browser text selection uses a visible blue fill');
    assert.ok(/::selection\s*\{(?=[^}]*background:\s*var\(--text-selection-bg\))(?![^}]*color:)[^}]*\}/.test(preferencesCss), 'browser text selection paints background only, preserving text color');
    assert.ok(/::-moz-selection\s*\{(?=[^}]*background:\s*var\(--text-selection-bg\))(?![^}]*color:)[^}]*\}/.test(preferencesCss), 'Firefox text selection paints background only, preserving text color');
    assert.equal(preferencesCss.includes('--text-selection-text'), false, 'global selection no longer defines selected-text color');
    assert.ok(/\.file-tree-repo-meta\s*\{[^}]*font-size: var\(--ui-font-size-2xs\)/.test(preferencesCss), '#37: the Finder repo/branch label is condensed to a smaller font so more files fit');
    assert.ok(/\.file-explorer-hidden-toggle,\s*\n\.file-explorer-root-mode-toggle,\s*\n\.file-explorer-header-action\s*\{[\s\S]*white-space:\s*nowrap/.test(preferencesCss), 'Finder toolbar text buttons never wrap localized labels vertically');
    assert.ok(/\.file-explorer-root-mode-toggle\s*\{[\s\S]*?width:\s*auto[\s\S]*?min-width:\s*38px[\s\S]*?flex:\s*0 0 auto/.test(preferencesCss), 'Finder root-mode button sizes to localized label content');
    assert.ok(/class="file-explorer-root-mode-toggle file-explorer-root-mode-toggle-panel/.test(preferencesJs), 'Finder panel root-mode button inherits the shared root-mode control class');
    assert.equal(/\.file-explorer-root-mode-toggle-panel\s*\{[^}]*?(?:width|min-width|flex):/.test(preferencesCss), false, 'Finder panel root-mode modifier does not duplicate shared sizing declarations');
    assert.ok(/\.file-explorer-toolbar\s*\{[\s\S]*flex-direction:\s*column[\s\S]*justify-content:\s*flex-start/.test(preferencesCss), 'Finder toolbar is a deliberate stacked-row column instead of one wrapping row');
    assert.ok(/\.file-explorer-toolbar-row\s*\{[\s\S]*inline-size:\s*100%/.test(preferencesCss), 'Finder toolbar rows span the pane width');
    assert.ok(/\.file-explorer-toolbar-spacer\s*\{[\s\S]*flex:\s*1 1 auto/.test(preferencesCss), 'Finder toolbar uses explicit spacers to pin right-side controls');
    assert.ok(/\.file-explorer-actions-row \.file-explorer-date-controls\s*\{[\s\S]*display:\s*inline-flex/.test(preferencesCss), 'Finder row 3 keeps date and tree expand/collapse grouped while Reload stays in the shared primary row');
    assert.ok(/\.file-explorer-date-toggle\[data-date-mode="none"\]\s*\{[\s\S]*text-decoration-line:\s*line-through/.test(preferencesCss), 'Finder/Differ None date mode renders as crossed-out Date');
    assert.ok(/\.file-explorer-path-row \.file-explorer-path-inline\s*\{[\s\S]*flex:\s*1 1 0[\s\S]*min-width:\s*0[\s\S]*min-inline-size:\s*0/.test(preferencesCss), 'Finder path fills the dedicated path row and can shrink without wrapping Sync or Copy');
    assert.equal(/body:not\(\.file-explorer-mode-diff\) \.file-explorer-primary-row \.file-explorer-toolbar-spacer/.test(preferencesCss), false, 'Finder files mode keeps the primary-row spacer so Session stays pinned right');
    assert.equal(/\.file-explorer-mode-(?:switcher|toggle|label)/.test(preferencesCss), false, 'retired in-panel mode-switcher CSS is removed now that Finder, Differ, and Tabber are pane tabs');
    assert.ok(/\.file-explorer-folder-icon\s*\{[\s\S]*border:\s*1\.5px solid currentColor[\s\S]*\.file-explorer-folder-icon::before/.test(preferencesCss), 'Finder new-folder button renders a folder icon instead of a square glyph');
    assert.ok(/\.file-explorer-path,[\s\S]*?\.file-explorer-path-inline\s*\{[\s\S]*color:\s*var\(--text\)[\s\S]*border:\s*1px solid var\(--line\)/.test(preferencesCss), 'Finder path uses normal text contrast and visible input chrome');
    const finderPanelBundle = fs.readFileSync('static/yomux.js', 'utf8');
    const finderPanelStart = finderPanelBundle.indexOf('function createFileExplorerPanel');
    const finderPanelSource = finderPanelBundle.slice(
      finderPanelStart,
      finderPanelBundle.indexOf('function bindFileExplorerPanel', finderPanelStart),
    );
    assert.ok(/file-explorer-toolbar-row file-explorer-path-row[\s\S]*file-explorer-toolbar-row file-explorer-primary-row[\s\S]*file-explorer-toolbar-row file-explorer-actions-row/.test(finderPanelSource), 'Finder panel toolbar renders path, Sync+Session (primary), and action rows in order');
    assert.equal(finderPanelSource.includes('file-explorer-diff-row'), false, 'Differ title is folded into the shared primary row');
    assert.equal(finderPanelSource.includes('file-explorer-panel-title'), false, 'Finder panel no longer prints redundant Finder/Differ title text');
    assert.equal(finderPanelSource.includes('fileExplorerModeSwitcherHtml()'), false, 'Finder panel uses the shared pane tabs instead of a second in-panel mode switcher');
    assert.ok(/file-explorer-toolbar-row file-explorer-primary-row[\s\S]*file-explorer-root-mode-toggle-panel[\s\S]*fileExplorerDiffSessionControlHtml\(fileExplorerFinderTargetSession\(\), 'finder'\)/.test(finderPanelSource), 'Finder panel primary row renders Sync then its own Session');
    assert.ok(/file-explorer-toolbar-row file-explorer-path-row[\s\S]*file-explorer-path-inline[\s\S]*file-explorer-path-copy-panel[\s\S]*reloadButtonHtml/.test(finderPanelSource), 'Finder panel path row renders the path input, copy, and Reload');
    assert.equal(finderPanelSource.includes('fileExplorerChangesCollapseToggleHtml()'), false, 'Finder panel primary row no longer renders a redundant Differ collapse/expand button next to close');
    const finderPathRowBlock = finderPanelSource.slice(finderPanelSource.indexOf('file-explorer-path-row'), finderPanelSource.indexOf('file-explorer-primary-row'));
    assert.equal(finderPathRowBlock.includes('file-explorer-root-mode-toggle-panel'), false, 'Sync toggle moved out of the path row into the Sync+Session (primary) row');
    assert.ok(/function fileExplorerDiffSessionControlHtml[\s\S]*file-explorer-diff-session-control file-explorer-mode-files-diff-only changes-control[\s\S]*common\.sessionLabel[\s\S]*sessionFilesSessionSelectHtml\(session/.test(finderPanelBundle), 'Finder and Differ keep the Session dropdown in the shared top row');
    assert.equal(finderPanelSource.includes('file-explorer-scope-row'), false, 'Finder no longer renders a separate scope row');
    assert.equal(finderPanelSource.includes('file-explorer-quick-access-panel'), false, 'Finder pane chrome no longer renders visible quick-root buttons');
    assert.ok(finderPanelBundle.includes("t('finder.toolbar.syncTitle')"), 'Finder Sync button has a dedicated tooltip/aria label string');
    assert.ok(finderPanelSource.includes('title="${esc(t(\'finder.toolbar.syncTitle\'))}"') && finderPanelSource.includes('${esc(t(\'finder.toolbar.syncLabel\'))}</button>'), 'Finder Sync panel button uses the full tooltip while keeping the compact visible label');
    assert.equal(finderPanelBundle.includes('fileExplorerQuickAccess'), false, 'legacy Finder quick-root code is removed instead of left inactive');
    assert.ok(/const fileExplorerTripletRegistry = Object\.freeze\([\s\S]*\[finderItemId\][\s\S]*\[differItemId\][\s\S]*\[tabberItemId\]/.test(finderPanelBundle) && /function fileExplorerModeSwitcherHtml\(\)\s*\{\s*return '';\s*\}/.test(finderPanelBundle), 'Finder, Differ, and Tabber use the fixed-identity registry with no duplicate in-panel mode switcher');
    assert.ok(finderPanelSource.includes("fileExplorerTreeDateButtonHtml('changes-date-toggle', 'finder')"), 'Finder panel toolbar uses the shared date-mode button helper with the Differ sizing class');
    assert.ok(/fileExplorerTreeSortSelectHtml\('', 'finder'\)[\s\S]*file-explorer-date-controls[\s\S]*fileExplorerTreeDateButtonHtml\('changes-date-toggle', 'finder'\)[\s\S]*fileTreeExpandCollapseAllButtonsHtml\('changes-date-toggle'\)/.test(finderPanelSource), 'Finder Date, Expand all, and Collapse all form a trailing action-row cluster while Reload stays in the primary row');
    assert.equal(finderPanelSource.includes('file-explorer-repo-summary'), false, 'Finder files-only action row no longer prints repo/path text between sort and date display');
    const finderActionsRowStart = finderPanelSource.indexOf('file-explorer-toolbar-row file-explorer-actions-row');
    const finderActionsRowSource = finderPanelSource.slice(finderActionsRowStart, finderPanelSource.indexOf('</div>', finderActionsRowStart));
    assert.ok(/data-file-explorer-new-file[\s\S]*data-file-explorer-new-folder[\s\S]*file-explorer-folder-icon/.test(finderActionsRowSource), 'Finder files-only action row renders new file, then a folder-icon new-folder button');
    assert.ok(/file-explorer-hidden-toggle file-explorer-hidden-toggle-panel[\s\S]*fileExplorerTreeSortSelectHtml\('', 'finder'\)/.test(finderActionsRowSource), 'Finder action row puts .* before the sort selector');
    assert.equal(finderActionsRowSource.includes('data-file-explorer-collapse'), false, 'Finder files-only action row no longer renders the old standalone left-side collapse button');
    const treeExpandCollapseButtons = api.fileTreeExpandCollapseAllButtonsHtml('changes-date-toggle');
    assert.ok(/data-file-tree-expand-collapse-all="expand"[\s\S]*data-file-tree-expand-collapse-all="collapse"/.test(treeExpandCollapseButtons), 'shared tree expand/collapse helper renders Expand all before Collapse all');
    assert.ok(/data-file-tree-expand-collapse-all="expand"[\s\S]*file-tree-expand-collapse-icon[\s\S]*data-file-tree-expand-collapse-all="collapse"[\s\S]*file-tree-expand-collapse-icon/.test(treeExpandCollapseButtons), 'shared tree expand/collapse helper renders toolbar SVG icons');
    assert.equal(treeExpandCollapseButtons.includes('▦') || treeExpandCollapseButtons.includes('▤'), false, 'shared tree expand/collapse helper does not use square text glyphs');
    assert.ok(/\.file-tree-expand-collapse-all\s*\{[\s\S]*box-sizing:\s*border-box[\s\S]*width:\s*16px[\s\S]*max-width:\s*16px[\s\S]*flex:\s*0 0 16px[\s\S]*padding:\s*0/.test(preferencesCss), 'shared tree expand/collapse toolbar icon buttons stay narrow');
    assert.ok(/\.file-explorer-header-action\.file-explorer-date-toggle:not\(\.file-tree-expand-collapse-all\)\s*\{[\s\S]*min-width:\s*42px/.test(preferencesCss), 'ordinary Finder date buttons own their label width without widening shared expand/collapse controls');
    assert.ok(/\.changes-toolbar \.file-tree-expand-collapse-all\.changes-date-toggle,[\s\S]*\.file-explorer-date-controls \.file-tree-expand-collapse-all\.changes-date-toggle\s*\{\s*height:\s*20px;\s*\}/.test(preferencesCss), 'Differ/Finder expand/collapse variants inherit fixed geometry and own only their contextual height');
    assert.equal(finderActionsRowSource.includes('data-file-explorer-mode-set'), false, 'Finder files-only action row no longer repeats the mode switcher');
    assert.equal(/data-file-explorer-refresh[\s\S]*file-explorer-collapse/.test(finderPanelSource), false, 'Finder no longer has a standalone left-side refresh button before collapse');
    assert.equal(preferencesCss.includes('--file-explorer-changes-size: 40%'), false, 'Finder diff mode no longer keeps the old 40% stacked Modified-files section cap');
    assert.ok(/body\.file-explorer-mode-files \.file-explorer-changes-panel[\s\S]*\.file-explorer-panel\[data-file-explorer-mode="files"\] \.file-explorer-changes-panel/.test(preferencesCss), 'files mode hides the Finder changes panel and resizer on the host and in DOM replay');
    assert.ok(/body\.file-explorer-mode-diff \.file-explorer-tree-panel[\s\S]*\.file-explorer-panel\[data-file-explorer-mode="diff"\] \.file-explorer-tree-panel/.test(preferencesCss), 'diff mode hides the Finder tree panel on the host and in DOM replay');
    assert.ok(/body\.file-explorer-mode-diff \.file-explorer-changes-panel[\s\S]*\.file-explorer-panel\[data-file-explorer-mode="diff"\] \.file-explorer-changes-panel[\s\S]*?\{[\s\S]*flex:\s*1 1 auto[\s\S]*max-block-size:\s*none/.test(preferencesCss), 'diff mode lets the Finder changes panel fill the pane on the host and in DOM replay');
    assert.ok(/body\.file-explorer-mode-diff \.file-explorer-mode-files-only,[\s\S]*body\.file-explorer-mode-tabber \.file-explorer-mode-files-only,[\s\S]*body:not\(\.file-explorer-mode-diff\) \.file-explorer-mode-diff-only,[\s\S]*body\.file-explorer-mode-tabber \.file-explorer-mode-files-diff-only,[\s\S]*\.file-explorer-panel\[data-file-explorer-mode="diff"\] \.file-explorer-mode-files-only,[\s\S]*\.file-explorer-panel\[data-file-explorer-mode="tabber"\] \.file-explorer-mode-files-only,[\s\S]*\.file-explorer-panel:not\(\[data-file-explorer-mode="diff"\]\) \.file-explorer-mode-diff-only,[\s\S]*\.file-explorer-panel\[data-file-explorer-mode="tabber"\] \.file-explorer-mode-files-diff-only\s*\{[\s\S]*?display:\s*none/.test(preferencesCss), 'Tabber hides Finder-only toolbar controls and Finder/Differ Session controls on the host and in DOM replay');
    assert.ok(/body\.file-explorer-mode-tabber \.file-explorer-changes-panel[\s\S]*\.file-explorer-panel\[data-file-explorer-mode="tabber"\] \.file-explorer-changes-panel/.test(preferencesCss), 'DOIT.58 B1: tabber mode fills the pane like diff (tree hidden, changes panel full)');
    assert.ok(/body\.file-explorer-mode-tabber \.file-explorer-tree-panel[\s\S]*\.file-explorer-panel\[data-file-explorer-mode="tabber"\] \.file-explorer-tree-panel/.test(preferencesCss), 'DOIT.58 B1: tabber mode hides the Finder tree panel');
    assert.ok(/\.file-explorer-changes-panel \.changes-comparison-head\s*\{[^}]*flex-wrap: nowrap/.test(preferencesCss), '#44(d): the Finder comparison header is compacted to one tight line (header chrome takes less height)');
    assert.ok(/\.grid\.drop-preview::before/.test(preferencesCss), 'root layout drops have a full-layout preview overlay');
    assert.ok(/\.grid\.drop-preview-gutter::before\s*\{[\s\S]*--drop-preview-left/.test(preferencesCss), 'split-bar drops use explicit full-span preview geometry');
  });

  test('cross-surface host state 11: C15: the Finder↔Modified-files resizer reuses the shared --pane-resizer-* tokens (thin...', () => {
    // C15: the Finder↔Modified-files resizer reuses the shared --pane-resizer-* tokens (thin yellow line at
    // rest, hover brightens) instead of its old special-cased hardcoded-green strip.
    const resizerStart = preferencesCss.indexOf('.file-explorer-changes-resizer {');
    const resizerBeforeStart = preferencesCss.indexOf('.file-explorer-changes-resizer::before', resizerStart);
    const resizerEnd = preferencesCss.indexOf('.file-explorer-changes-panel {', resizerBeforeStart);
    const resizerBlock = preferencesCss.slice(resizerStart, resizerEnd);
    assert.ok(resizerBlock.includes('var(--pane-resizer-bg)'), 'C15: the Finder resizer draws the shared thin yellow line at rest');
    assert.ok(resizerBlock.includes('var(--pane-resizer-hover-bg)'), 'C15: the Finder resizer brightens via the shared hover token');
    assert.ok(resizerBlock.includes('box-shadow: var(--pane-resizer-hover-shadow)'), 'C15: the Finder resizer hover uses the shared shadow-geometry token');
    assert.ok(preferencesCss.includes('--inactive-pane-overlay: rgb(var(--inactive-pane-overlay-rgb) / var(--inactive-pane-opacity));'), 'inactive panes share the theme-calibrated overlay');
    assert.equal(/inactive-pane-gradient/.test(preferencesCss), false, 'inactive-pane gradient CSS is removed until the feature is revisited');
    {
      // #261: a 0-20px pane spacing setting drives the inter-pane gap; the active pane's green box width
      // == that gap (--pane-split-gap), so it's 0 at spacing 0 and fills the active side up to the line.
      const paneSpacingSrc = fs.readFileSync('static/yomux.js', 'utf8');
      assert.ok(paneSpacingSrc.includes("numberSetting('appearance.pane_spacing', 3)"), 'runtime reads appearance.pane_spacing with a 3px fallback (matches the backend default)');
      assert.ok(paneSpacingSrc.includes("setProperty('--pane-split-gap'"), '#261: pane spacing drives the --pane-split-gap inter-pane gap');
      assert.equal(paneSpacingSrc.includes('paneSpacing / 5'), false, '#261: the active green box width is NOT a separate scaled value — it uses --pane-split-gap directly');
      assert.ok(/preferenceSettingItem\('appearance\.pane_spacing', \{type: 'number', min: 0, max: 20/.test(paneSpacingSrc), '#261: Preferences exposes a 0-20px pane spacing field through the shared setting builder');
      assert.equal(JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'))['pref.appearance.pane_spacing.label'], 'Pane spacing', '#261: the pane spacing field has a localized label');
      // Terminal follow mode names the same Global appearance control it follows.
      const enT = JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'));
      assert.equal(enT['pref.appearance.terminal_theme.follow-app'], 'Follow global appearance', 'terminal follow option reads "Follow global appearance"');
      assert.ok(enT['pref.appearance.terminal_theme.help'].includes('global appearance'), 'terminal theme help references the global appearance');
    }
    assert.ok(/\.grid\.drop-preview-root::before\s*\{[\s\S]*left:\s*var\(--drop-preview-left[\s\S]*width:\s*var\(--drop-preview-width[\s\S]*height:\s*var\(--drop-preview-height/.test(preferencesCss), '#36: root previews consume the one measured rectangle that preserves the triplet home branch');
    assert.ok(/\.layout-column\s*\{[\s\S]*gap:\s*var\(--pane-split-gap\)/.test(preferencesCss), 'pane split layout reads the compact gap token');
    // #261: the REAL inter-pane gap is the flex split container (the column grid gap is a no-op for a
    // single-panel column), so appearance.pane_spacing now actually changes the gap, not just the ring.
    assert.ok(/\.layout-split\s*\{[\s\S]*?gap:\s*0;/.test(preferencesCss), '#261: the flex split container has no gap — pane spacing is the pane border width instead');
    // image 046: the terminal has no horizontal padding, so its dark box meets the resizer flush (the old
    // 2px left/right padding showed a dark sliver between the terminal and the yellow seam). image 034:
    // the former `padding-top: 2px` gap was also removed so the terminal uses the full pane → `padding: 0`.
    assert.ok(/\.terminal\s*\{[^}]*padding:\s*0;/.test(preferencesCss), 'terminal box is flush to the pane edge (padding:0 — no horizontal sliver and no top gap)');
    // image 034: xterm.css defaults `.xterm-viewport` to background #000, which showed as a black line at
    // the top of the LIGHT terminal (the strip the canvas rows don't cover). Force it transparent so the
    // .terminal container's theme background shows through.
    assert.ok(/\.terminal \.xterm:not\(\.allow-transparency\) \.xterm-viewport\s*\{[^}]*background-color:\s*transparent/.test(preferencesCss), 'xterm viewport is transparent (no black #000 line at the top of the terminal)');
    assert.ok(/\.layout-resizer\s*\{[\s\S]*flex:\s*0 0 var\(--pane-resizer-size\)/.test(preferencesCss), 'pane splitters read the compact size token');
    assert.ok(/\.dv-sash::before,\s*\.resizer-row::before\s*\{[\s\S]*left:\s*calc\(50% - \(var\(--pane-resizer-line-size\) \/ 2\)\)/.test(preferencesCss), 'Dockview and fallback row splitters share one tokenized centered visible line');
    assert.ok(/\.resizer-row:hover::before,[\s\S]*var\(--pane-resizer-hover-line-size\)/.test(preferencesCss), 'row splitters widen on hover without increasing the resting seam');
    assert.ok(/\.layout-resizer:hover::before,[\s\S]*background:\s*transparent/.test(preferencesCss), 'resizer hover does not return to a solid fill');
    assert.ok(/\.resizer-row:hover::before,[^{]*\{[^}]*background: var\(--pane-resizer-hover-bg\)/.test(preferencesCss), '#27: row splitter hover is a solid straight yellow bar (no dashed gradient)');
    assert.ok(/\.resizer-column:hover::before,[^{]*\{[^}]*background: var\(--pane-resizer-hover-bg\)/.test(preferencesCss), '#27: column splitter hover is a solid straight yellow bar (no dashed gradient)');
    assert.ok(preferencesCss.includes('--pc-control-fg: var(--pane-tab-text)'), 'light mode pane action controls inherit the shared dark tab foreground');
    assert.ok(preferencesCss.includes('--pane-tab-panel-head-text: var(--pane-tab-text)'), 'light mode status text inherits the shared dark tab foreground');
    assert.ok(/\.tabs \.pane-actions,\s*\n\.tabs \.panel-tab-overflow\s*\{[\s\S]*color:\s*var\(--pc-control-fg\)/.test(preferencesCss), 'pane actions use the shared platform-control foreground');
    assert.ok(/\.meta-path\s*\{[\s\S]*color:\s*var\(--pane-meta-path\)/.test(preferencesCss), 'status path color is theme-tokenized');
    assert.ok(/function projectMetaPathHtml\(path\)[\s\S]*data-info-open-path/.test(fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8')), 'Info Bar paths use the shared Finder reveal action');
    assert.ok(/body\.theme-light\s*\{[\s\S]*--drop-outline:\s*var\(--drop-outline-light\)/.test(fs.readFileSync('static_src/css/yomux/00_tokens_base.css', 'utf8')), 'light editor panes switch drop-target outlines to readable blue through root theme tokens');
    assert.ok(/\.file-editor-panel-actions\s*\{[\s\S]*background:\s*color-mix\(in srgb, var\(--panel2\)/.test(preferencesCss), 'editor actions render as one compact gray toolbar');
    assert.ok(/\.file-editor-gutter-panel,\s*\n\.file-editor-wrap-panel,\s*\n\.file-editor-find-panel,\s*\n\.file-editor-diff-panel/.test(preferencesCss), 'diff button shares the compact editor toolbar sizing');
    assert.ok(preferencesCss.includes('--code-diff-add: #56d364'), 'dark diff add base is a brighter vivid green');
    assert.ok(preferencesCss.includes('--code-diff-remove: #ff7b72'), 'dark diff remove base is a brighter vivid red');
    assert.equal(preferencesCss.includes('--code-diff-add: #98c379'), false, 'muted one-dark diff green must not return as the YOmux dark default');
    assert.equal(preferencesCss.includes('--code-diff-remove: #e06c75'), false, 'muted one-dark diff red must not return as the YOmux dark default');
    assert.ok(preferencesCss.includes('--diff-remove-line-bg: #540c06'), '#250: dark diff removed-line fill matches the sampled deep maroon guide');
    assert.ok(preferencesCss.includes('--diff-add-line-bg: #2b5d16'), '#250: dark diff added-line fill matches the sampled deep green guide');
    assert.equal(preferencesCss.includes('preview-linked'), false, 'old paired side-preview ring styling is removed');
    assert.ok(/\.yoagent-global\s*\{[\s\S]*min-width:\s*0/.test(preferencesCss), 'YO!Agent global summary fits narrow panes');
    assert.ok(/\.yoagent-list\s*\{[\s\S]*display:\s*flex[\s\S]*flex-direction:\s*column/.test(preferencesCss), 'YO!Agent content column can push the chat section to the bottom');
    assert.ok(/\.yoagent-list\s*\{[\s\S]*overflow-x:\s*auto[\s\S]*overflow-y:\s*hidden/.test(preferencesCss), 'YO!Agent outer list keeps horizontal overflow but does not expose a competing vertical scrollbar');
    assert.ok(/\.yoagent-chat\s*\{[\s\S]*min-width:\s*0/.test(preferencesCss), 'YO!Agent chat fits narrow panes');
    assert.ok(/\.yoagent-chat\s*\{[\s\S]*margin-top:\s*auto/.test(preferencesCss), 'YO!Agent chat stays at the bottom of the summary view when there is spare height');
    assert.ok(preferencesCss.includes('--terminal-font-size: 13px'), 'terminal font size is exposed as a shared CSS variable');
    assert.ok(/\.yoagent-list\s*\{[\s\S]*font-size:\s*var\(--terminal-font-size\)/.test(preferencesCss), 'YO!Agent uses the terminal font-size setting');
    assert.ok(/\.yoagent-chat\s*\{[\s\S]*grid-template-rows:\s*auto minmax\(0, 1fr\) auto/.test(preferencesCss), 'YO!Agent transcript row stays compact while history owns spare height, including the Recent agents response');
    assert.ok(/\.yoagent-chat\.has-history\s*\{[\s\S]*flex:\s*1 1 auto/.test(preferencesCss), 'populated YO!Agent chat fills the pane so the composer stays pinned below the single history scroller');
    assert.ok(/\.yoagent-global\s*\{[\s\S]*border-inline-start:\s*3px solid var\(--active-accent-bright\)/.test(preferencesCss), 'YO!Agent global summary accent follows the active theme color');
    assert.equal(/\.yoagent-(?:global|refresh|session|chat|message|backend)[\s\S]{0,260}var\(--nv-green\)/.test(preferencesCss), false, 'YO!Agent summary/chat accents do not hardcode the green theme token');
    assert.ok(/\.yoagent-chat\.empty\s*\{[\s\S]*grid-template-rows:\s*auto auto auto/.test(preferencesCss), 'empty YO!Agent chat does not stretch an empty history row');
    assert.ok(preferencesCss.includes('body.editor-cursor-block .file-editor-codemirror .cm-cursor'), 'block cursor styling is available for CodeMirror');
    assert.ok(/\.preferences-setting-control\s*\{[^}]*--preferences-control-left-indent:\s*14px/.test(preferencesCss), 'Preferences controls share the 14px left inset');
    assert.ok(/\.preferences-setting-control\s*\{[^}]*--preferences-number-control-width:\s*20ch/.test(preferencesCss), 'Preferences number controls reserve room for seven-digit values beside the native spinner');
    assert.ok(/\.preferences-radio-group\s*\{[^}]*justify-content:\s*start[^}]*padding-inline-start:\s*var\(--preferences-control-left-indent\)/.test(preferencesCss), 'theme radio choices start from the left inset');
    assert.ok(/\.preferences-setting-control\.setting-type-text input\[type="text"\],\s*\n\.preferences-setting-control\.setting-type-select select\s*\{[^}]*justify-self:\s*start[^}]*margin-inline-start:\s*var\(--preferences-control-left-indent\)/.test(preferencesCss), 'select/text controls use the same left inset');
    assert.ok(/\.preferences-setting-control\.setting-type-number\s*\{[^}]*grid-template-columns:\s*calc\(var\(--preferences-control-left-indent\) \+ var\(--preferences-number-control-width\)\) auto minmax\(0, 1fr\) auto/.test(preferencesCss), 'number rows use the shared left inset with a flexible spacer before Reset');
    assert.ok(/\.preferences-setting-control\.setting-type-number input\[type="number"\]\s*\{[^}]*width:\s*var\(--preferences-number-control-width\)[^}]*justify-self:\s*start[^}]*margin-inline-start:\s*var\(--preferences-control-left-indent\)[^}]*padding-inline-end:\s*18px/.test(preferencesCss), 'number inputs start at the same left inset and leave room for the spinner');
    assert.ok(/\.preferences-setting-control\.setting-type-list textarea,\s*\n\.preferences-setting-control\.setting-type-textarea textarea\s*\{[^}]*margin-inline-start:\s*var\(--preferences-control-left-indent\)/.test(preferencesCss), 'list/textarea controls use the same left inset');
    assert.ok(preferencesCss.includes('.file-editor-dialog-backdrop'), 'editor conflict and close decisions use the shared editor dialog');
    assert.equal(preferencesCss.includes('.app-menu-search-input'), false, 'Tabs menu no longer renders a sticky search input');
    assert.ok(preferencesCss.includes('.command-palette-detail .fuzzy-match'), 'command palette highlights fuzzy matches in detail text');
    assert.ok(preferencesCss.includes('.file-editor-diff-codemirror .cm-deletedChunk .cm-chunkButtons'), 'diff merge controls are positioned in the chunk margin');
    assert.ok(preferencesCss.includes('inset-inline-end: 8px !important'), 'diff merge controls sit on the right edge');
    assert.ok(/\.file-editor-diff-codemirror \.cm-merge-revert\s*\{[^}]*display:\s*none/.test(preferencesCss), 'diff view hides the left-side merge/revert strip completely');
    assert.ok(/\.file-editor-diff-codemirror \.cm-diff-overview\s*\{[^}]*inset-block:\s*0[\s\S]*inset-inline-end:\s*14px[\s\S]*width:\s*4px[\s\S]*pointer-events:\s*none/.test(preferencesCss), 'diff overview ruler matches the scrollbar track height, sits left of the native scrollbar hit area, and does not intercept scrollbar input');
    assert.ok(/\.file-editor-diff-codemirror \.cm-diff-overview-viewport\s*\{[^}]*position:\s*absolute[\s\S]*border:\s*1px solid rgba\(226,\s*238,\s*248,\s*0\.18\)[\s\S]*background:\s*rgba\(226,\s*238,\s*248,\s*0\.045\)/.test(preferencesCss), 'diff overview shows a faint neutral viewport indicator over the red/green gradient');
    assert.equal(preferencesCss.includes('.cm-diff-overview-tick'), false, 'diff overview has no tick CSS because it paints one gradient on the rail');
    assert.equal(preferencesCss.includes('.cm-diff-overview-tick.split-lane'), false, 'diff overview uses one full-width color per rendered row band, not split lanes');
    assert.ok(/\.file-editor-diff-codemirror \.cm-changedLineGutter,\s*\n\.file-editor-diff-codemirror \.cm-deletedLineGutter\s*\{[^}]*color:\s*inherit[\s\S]*background:\s*transparent/.test(preferencesCss), 'diff left gutter stays neutral; only changed content rows and the right overview rail carry red/green diff color');
    assert.equal(/body\.editor-theme-light \.file-editor-diff-codemirror \.cm-(?:changed|deleted)LineGutter\s*\{[^}]*background:\s*#[0-9a-fA-F]+/.test(preferencesCss), false, 'light theme must not reintroduce red/green left-gutter diff indicators');
    assert.ok(/\.file-editor-codemirror \.cm-scroller,\s*\n\.file-editor-codemirror-panel \.cm-scroller\s*\{[^}]*scrollbar-gutter:\s*stable[\s\S]*--pane-scrollbar-size:\s*12px/.test(preferencesCss), 'CodeMirror keeps a stable, draggable native scrollbar gutter while using the shared pane scrollbar behavior');
    assert.ok(/\.panel:is\(\.focused-pane,\s*\.active-pane\):hover\s*\{[^}]*--pane-scrollbar-current-thumb:\s*var\(--pane-scrollbar-thumb-active\)[\s\S]*--pane-scrollbar-current-track:\s*var\(--pane-scrollbar-track-active\)/.test(preferencesCss), 'only focused/active pane hover flips the inherited shared scrollbar variables to the configured cursor-color hover token');
    assert.ok(preferencesCss.includes('Pane scrollbars must always inherit a shared pane scrollbar contract'), 'pane CSS documents that scrollbars must inherit the shared rule');
    assert.ok(preferencesCss.includes("YO!Agent's normal vertical owner is .yoagent-chat-history"), 'pane CSS documents the YO!Agent single vertical scroll owner');
    for (const selector of [
      '.preferences-scroll',
      '.terminal .xterm-viewport',
      '.transcript-preview',
      '.summary-preview',
      '.event-list',
      '.info-list',
      '.yoagent-chat-history',
      '.yoagent-chat .markdown-body pre',
      '.file-explorer-tree-panel',
      '.file-explorer-changes-panel',
      '.file-editor-raw-panel',
      '.file-editor-preview-pane',
      '.file-editor-preview-pane-panel',
      '.file-editor-image-panel',
      '.file-editor-dialog-body',
      '.file-editor-diff-codemirror .cm-mergeView',
      '.file-editor-codemirror .cm-scroller',
      '.file-editor-codemirror-panel .cm-scroller',
    ]) {
      assert.ok(preferencesCss.includes(selector), `shared pane scrollbar selector includes ${selector}`);
    }
    assert.ok(preferencesCss.includes('scrollbar-color: var(--pane-scrollbar-current-thumb, var(--pane-scrollbar-thumb)) var(--pane-scrollbar-current-track, var(--pane-scrollbar-track));'), 'shared scrollbar rule defaults to neutral gray and inherits configured cursor hover colors only from focused/active pane hover variables');
    assert.ok(/:where\([\s\S]*\)::\-webkit-scrollbar-thumb\s*\{[^}]*background:\s*var\(--pane-scrollbar-current-thumb,\s*var\(--pane-scrollbar-thumb\)\)/.test(preferencesCss), 'shared WebKit thumb uses the inherited current pane thumb token');
    assert.equal(/\.file-editor-panel:hover \.file-editor-codemirror-panel \.cm-scroller[\s\S]*?\{[\s\S]*?scrollbar-color:/.test(preferencesCss), false, 'editor pane no longer has local hover scrollbar coloring');
    assert.equal(/\.file-explorer-tree-panel:hover,[\s\S]*?\.file-explorer-tree-panel:focus-within\s*\{[\s\S]*?scrollbar-color:/.test(preferencesCss), false, 'Finder tree no longer has local hover scrollbar coloring');
    assert.equal(/\.file-explorer-changes-panel:hover,[\s\S]*?\.file-explorer-changes-panel:focus-within\s*\{[\s\S]*scrollbar-color:/.test(preferencesCss), false, 'Modified-files no longer has local hover scrollbar coloring');
    assert.equal(/\.panel\.changes-panel|\.changes-scroll/.test(preferencesCss), false, 'standalone Differ scrollbar CSS is removed');
    assert.equal(/\.panel:hover \.terminal \.xterm-viewport[\s\S]*?\{[\s\S]*?scrollbar-color:/.test(preferencesCss), false, 'terminal no longer has a local hover scrollbar color rule');
    assert.ok(/--diff-add-line-bg:\s*#2b5d16/.test(preferencesCss), '#250: diff added lines use the sampled opaque green fill over the dark bg');
    assert.ok(/\.file-editor-diff-codemirror \.cm-content \.cm-activeLine\s*\{[^}]*background:\s*var\(--diff-full-line-bg,\s*transparent\)/.test(preferencesCss), 'diff active lines keep the same red/green fill as their neighboring changed lines');
    assert.ok(/body\.theme-light\s*\{[\s\S]*--diff-add-line-bg:\s*#bfeac8/.test(fs.readFileSync('static_src/css/yomux/00_tokens_base.css', 'utf8')), 'light diff added lines use a more visible green fill through root theme tokens');
    assert.ok(/body\.theme-light\s*\{[\s\S]*--diff-remove-line-bg:\s*#f3b7b7/.test(fs.readFileSync('static_src/css/yomux/00_tokens_base.css', 'utf8')), 'light diff removed lines use a more visible red fill through root theme tokens');
    assert.ok(/body\.editor-theme-light \.file-editor-diff-codemirror \.cm-merge-a \.cm-changedLine,[\s\S]*?\.cm-deletedLine \*\s*\{[\s\S]*color:\s*#3b0a0a/.test(preferencesCss), 'light diff removed lines and descendants share one dark-red text rule on the stronger red fill');
    assert.ok(/body\.editor-theme-light \.file-editor-diff-codemirror \.cm-merge-a \.cm-changedText,[\s\S]*?\.cm-deletedChunk \.cm-deletedText\s*\{[\s\S]*color:\s*var\(--danger-light-text\)[\s\S]*background:\s*#f4b7b7/.test(preferencesCss), 'light diff removed inline text uses the danger text token on a distinct red fill (image 055)');
    assert.ok(/body\.editor-theme-light \.file-editor-diff-codemirror \.cm-merge-b \.cm-changedText\s*\{[\s\S]*color:\s*var\(--success-text-strong\)[\s\S]*background:\s*#b9e7c2/.test(preferencesCss), 'light diff added inline text uses dark green on a distinct green fill');
    assert.ok(/--diff-remove-line-bg:\s*#540c06/.test(preferencesCss), '#250: diff removed lines use the sampled opaque red fill over the dark bg');
  });

  test('cross-surface host state 12: a .panel-overlay-root must NOT be the scroll container (else the inactive-pane dim...', () => {
    // a .panel-overlay-root must NOT be the scroll container (else the inactive-pane dim
    // scrolls away). The overlay-root bodies are overflow:hidden; the scrolling lives on inner wrappers.
    assert.ok(/\.preferences-body\s*\{[^}]*overflow:\s*hidden/.test(preferencesCss), 'C3: .preferences-body (overlay-root) must not scroll (overflow:hidden)');
    assert.ok(!/\.preferences-body\s*\{[^}]*overflow:\s*auto/.test(preferencesCss), 'C3: .preferences-body must NOT be overflow:auto');
    assert.ok(/\.preferences-scroll\s*\{[^}]*overflow:\s*auto/.test(preferencesCss), 'C3: .preferences-scroll is the scroll container');
    assert.equal(/\.preferences-scroll\s*\{[^}]*scrollbar-color:/.test(preferencesCss), false, 'Preferences does not customize scrollbar colors locally');
    assert.equal(/\.preferences-scroll::\-webkit-scrollbar-thumb/.test(preferencesCss), false, 'Preferences does not customize WebKit scrollbar thumbs locally');
    assert.equal(/\.changes-body|\.changes-scroll/.test(preferencesCss), false, 'standalone Differ overlay/scroll containers are removed');
    assert.ok(/\.app-menu-ui-icon\.active,[\s\S]*\.file-editor-codemirror-panel \.cm-search label:has\(input:checked\)\s*\{[\s\S]*background:\s*var\(--active-control-bg\)/.test(preferencesCss), '#251: app-menu and CodeMirror checked controls consume the shared persistent active-control owner');
    assert.equal(/body\.theme-light \.app-menu-ui-icon\.active(?:,|\s*\{)|body\.editor-theme-light \.file-editor-codemirror(?:-panel)? \.cm-search label:has\(input:checked\)(?:,|\s*\{)/.test(preferencesCss), false, '#251: light themes do not copy the persistent active-control paint');
    assert.ok(/\.app-menu-tab-command,[\s\S]*\.app-menu-tab-command \.session-button-dir\s*\{[\s\S]*color:\s*var\(--menu-tab-rich-text\)/.test(preferencesCss), '#252: rich Tabs/Changes dropdown rows use the shared theme-aware text token');
    assert.equal(/\.cm-deletedLineGutter\s*\{[^}]*color:\s*transparent/.test(preferencesCss), false, 'deleted rows carry no number via unified-merge read-only widgets, not a transparent-text gutter hack');
    assert.ok(preferencesCss.includes('clip-path: inset(0 -100vw)'), 'diff line backgrounds extend to the full editor width');
    // Wrapped-line diff bug: the full-bleed box-shadow/clip-path trick is ONLY for BLOCK line elements.
    // In @codemirror/merge the inserted/deleted text are inline marks (<ins>/<del> with class
    // cm-insertedLine/cm-deletedLine). Applying clip-path to a soft-wrapped inline element let the parent
    // .cm-changedLine block band paint over the wrapped continuation rows, blanking their text. They must
    // reset box-shadow + clip-path so a long added/removed line that wraps shows text on every visual row.
    assert.ok(
      /\.file-editor-diff-codemirror \.cm-insertedLine,\s*\n\.file-editor-diff-codemirror \.cm-deletedLine\s*\{[^}]*box-shadow:\s*none[\s\S]*?clip-path:\s*none/.test(preferencesCss),
      'inline inserted/deleted diff marks reset box-shadow + clip-path so soft-wrapped continuation rows keep visible text',
    );
    const preferencesCssNoComments = preferencesCss.replace(/\/\*[\s\S]*?\*\//g, '');
    const fullBleedRule = /([^{};]*)\{\s*box-shadow:\s*-100vw 0 0 var\(--diff-full-line-bg\)[^}]*clip-path:\s*inset\(0 -100vw\)/.exec(preferencesCssNoComments);
    assert.ok(fullBleedRule, 'the full-bleed box-shadow/clip-path rule for block diff lines exists');
    assert.equal(/\.cm-insertedLine\b/.test(fullBleedRule[1]), false, 'the full-bleed box-shadow rule must not list the inline cm-insertedLine mark (it buries wrapped rows)');
    assert.equal(/\.cm-deletedLine\b/.test(fullBleedRule[1]), false, 'the full-bleed box-shadow rule must not list the inline cm-deletedLine mark (it buries wrapped rows)');
    // #44: diffs render as full-line red/green only (highlightChanges:false in the unified view). The old
    // YOmux intra-line token overlay stays gone; CodeMirror still emits its built-in changed/deleted
    // text spans, which we only style for light-theme contrast.
    diffBundle = fs.readFileSync('static/yomux.js', 'utf8');
    assert.equal((diffBundle.match(/highlightChanges: false/g) || []).length, 1, '#44: unified diff disables intra-line change highlighting');
    assert.equal(diffBundle.includes('highlightChanges: true'), false, '#44: no merge view re-enables intra-line highlighting');
    assert.equal(preferencesCss.includes('cm-insertedText'), false, '#44: the dead intra-line token rules are removed');
    assert.equal(preferencesCss.includes('--diff-add-text-bg'), false, '#44: the unused intra-line text-bg token is removed');
    assert.ok(preferencesCss.includes('.file-tree-row.repo-non-main'), 'Finder repo rows have non-main branch styling');
    api.setClientSettingsPatchForTest({performance: {server_event_poll_ms: 850, server_background_file_event_poll_ms: 5000, server_directory_event_poll_ms: 3000, tabber_activity_refresh_ms: 15000, remote_resize_delay_ms: 220}, updates: {notify_level: 'patch'}});
    preferencesHtml = api.preferencesPanelHtmlForTest('', []);
    const passwordHelp = preferencesHtml.match(/class="preferences-path-help"[^>]*>\s*<span>(.*?)<\/span>/)?.[1] ?? '';
    assert.ok(passwordHelp.includes('<code>yomux passwd</code>.'), 'Preferences places the password command in its note');
    assert.equal(passwordHelp.includes('<NAME>'), false, 'Preferences shows only the wizard command');
    assert.equal(passwordHelp.includes('auth.yaml'), false, 'Preferences keeps account storage details out of its hint');
    assert.ok(preferencesHtml.indexOf('preferences-search-row') < preferencesHtml.indexOf('preferences-path-rows'), 'preferences search is first');
    assert.ok(preferencesHtml.indexOf('preferences-path-rows') < preferencesHtml.indexOf('preferences-sections'), 'config paths and password help precede Preferences sections');
    assert.ok(/preferences-path-label">settings\.yaml<\/span>/.test(preferencesHtml), 'Preferences labels the settings file explicitly');
    assert.ok(/preferences-path-label">auth\.yaml<\/span>/.test(preferencesHtml), 'Preferences labels the authentication file explicitly');
    assert.ok(preferencesHtml.indexOf('settings.yaml') < preferencesHtml.indexOf('auth.yaml'), 'Preferences shows one YAML path per row in settings then auth order');
    assert.ok(preferencesHtml.includes('data-preferences-search-action>Search</button>'), 'preferences search has an explicit localized action');
    const globalPathRowsHtml = preferencesHtml.slice(preferencesHtml.indexOf('<div class="preferences-path-rows"'), preferencesHtml.indexOf('<div class="preferences-sections"'));
    assert.ok(/preferences-path-label">settings\.yaml<\/span>[\s\S]*settings\.yaml[\s\S]*loaded/.test(globalPathRowsHtml), 'Preferences settings path row shows the loaded age inline');
    assert.equal((globalPathRowsHtml.match(/class="preferences-path-row"/g) || []).length, 2, 'Preferences renders exactly two separate YAML path rows');
    assert.equal(globalPathRowsHtml.includes('YOLO rules'), false, 'global Preferences path rows no longer show the YOLO rules path');
    assert.equal(/class="preferences-status"/.test(preferencesHtml), false, 'Preferences does not render a separate loaded/status line');
    assert.ok(preferencesHtml.includes('preferences-status-pulse-example'), 'Status-pulse preference renders the reusable live glyph example');
    const pulseExampleStart = preferencesHtml.indexOf('<span class="preferences-status-pulse-example">');
    const pulseExampleEnd = preferencesHtml.indexOf('</label>', pulseExampleStart);
    const pulseExampleHtml = preferencesHtml.slice(pulseExampleStart, pulseExampleEnd);
    // Each distinct mark appears exactly once, in reading order, with no repeated surfaces.
    const exampleStates = [...pulseExampleHtml.matchAll(/data-status-pulse-example-state="([^"]+)"/g)].map(match => match[1]);
    assert.deepStrictEqual(exampleStates, ['working', 'cooldown', 'attention', 'unavailable'], 'Preferences shows the working ring, done dot, ASK pause, and error dot once each');
    assert.equal(/data-status-pulse-example="(subwindow|acknowledgement)"/.test(pulseExampleHtml), false, 'Preferences no longer repeats the marks per surface');
    const yoloSectionStart = preferencesHtml.indexOf('data-preference-section="yolo"');
    const yoloSectionEnd = preferencesHtml.indexOf('data-preference-section="', yoloSectionStart + 1);
    const yoloSectionHtml = preferencesHtml.slice(yoloSectionStart, yoloSectionEnd >= 0 ? yoloSectionEnd : undefined);
    assert.ok(yoloSectionHtml.includes('preferences-path-row preferences-path-row--section'), 'YOLO section contains the YOLO rules path row');
    assert.ok(yoloSectionHtml.includes('YOLO rules'), 'YOLO rules label is inside the YOLO section');
    assert.ok(/YOLO rules[\s\S]*data-copy-path=/.test(yoloSectionHtml), 'YOLO rules copy button is inside the YOLO section');
    assert.ok(yoloSectionHtml.includes('data-yolo-rule-open'), 'YOLO rule file open action remains inside the YOLO section');
    assert.ok(preferencesHtml.includes('preferences-global-reset'), 'preferences always expose Global reset so stale persisted settings can be rewritten');
    assert.ok(preferencesHtml.includes('data-preferences-reset-all'), 'preferences expose a global reset action even when values look default');
    api.setClientSettingsPatchForTest({general: {auto_focus: true}});
    const modifiedPreferencesHtml = api.preferencesPanelHtmlForTest('', []);
    assert.ok(modifiedPreferencesHtml.indexOf('preferences-global-reset') > modifiedPreferencesHtml.indexOf('preferences-sections'), 'preferences global reset is below the setting sections');
    assert.ok(modifiedPreferencesHtml.includes('Global reset'), 'preferences reset is labeled as global in normal-case text');
    assert.ok(modifiedPreferencesHtml.includes('resets every Preferences value'), 'preferences reset carries a broad warning');
    assert.ok(modifiedPreferencesHtml.includes('data-preferences-reset-all'), 'preferences expose a global reset action after a setting changes');
    assert.ok(/\.preferences-global-reset \.preferences-reset-all\s*\{[\s\S]*?color:\s*var\(--danger-action-text\)[\s\S]*?background:\s*var\(--30-preferences-changes-preferences-global-reset-bg-73\)[\s\S]*?border-color:\s*var\(--30-preferences-changes-preferences-global-reset-border-74\)[\s\S]*?font:\s*600 var\(--ui-font-size-sm\)\/1\.1 var\(--ui-font\)/.test(preferencesCss), 'preferences global reset button uses tokenized danger action colors and normal UI text');
    const resetTokenCss = fs.readFileSync('static_src/css/yomux/00_tokens_base.css', 'utf8');
    assert.ok(resetTokenCss.includes('--30-preferences-changes-preferences-global-reset-bg-73: var(--danger-strong);') && resetTokenCss.includes('--30-preferences-changes-preferences-global-reset-border-74: var(--danger-action-light-border);'), 'preferences global reset button uses light-specific danger surface tokens');
    assert.equal(preferencesHtml.includes('data-preferences-reset-confirm'), false, 'preferences do not show the destructive confirmation until requested');
    const resetConfirmHtml = api.preferencesResetConfirmHtmlForTest();
    assert.ok(resetConfirmHtml.includes('data-preferences-reset-confirm'), 'reset-all requires a second continue action');
    assert.ok(resetConfirmHtml.includes('Continue reset'), 'reset-all confirmation names the continue action');
    assert.ok(resetConfirmHtml.includes('preferences-global-reset confirming'), 'reset-all confirmation makes the warning visibly change');
    assert.ok(preferencesHtml.includes('preferences-setting-control setting-type-number'), 'number controls are identifiable for compact sizing');
    assert.ok(preferencesHtml.includes('data-setting-path="file_explorer.image_preview_max_px"'), 'preferences expose Finder image preview sizing');
    assert.ok(preferencesHtml.includes('data-setting-path="performance.server_event_poll_ms"'), 'Preferences expose the server SSE editor file-change poll interval');
    assert.ok(preferencesHtml.includes('data-setting-path="updates.notify_level"'), 'Preferences expose the origin/main update notification threshold');
    assert.equal(preferencesHtml.includes('data-setting-path="updates.check_enabled"'), false, 'Preferences do not expose a redundant origin/main update-check toggle');
    assert.ok(/value="major"[^>]*data-setting-path="updates\.notify_level"[\s\S]*value="minor"[^>]*data-setting-path="updates\.notify_level"[\s\S]*value="patch"[^>]*data-setting-path="updates\.notify_level"[^>]*checked[\s\S]*value="none"[^>]*data-setting-path="updates\.notify_level"/.test(preferencesHtml), 'Update notification threshold is a major/minor/patch/none radio group defaulting to patch');
    assert.ok(/data-setting-path="performance\.server_event_poll_ms"[\s\S]*?value="0\.850"[\s\S]*?min="0\.25"[\s\S]*?step="0\.05"[\s\S]*?preferences-setting-suffix">s</.test(preferencesHtml), 'server-side SSE editor file-change poll displays seconds with a 0.250s minimum');
    assert.ok(/data-setting-path="performance\.server_background_file_event_poll_ms"[\s\S]*?value="5\.000"[\s\S]*?preferences-setting-suffix">s</.test(preferencesHtml), 'server-side SSE background editor file-change poll defaults to 5 seconds');
    assert.ok(/data-setting-path="performance\.server_directory_event_poll_ms"[\s\S]*?value="3\.000"[\s\S]*?preferences-setting-suffix">s</.test(preferencesHtml), 'server-side SSE directory-change poll displays seconds');
    assert.ok(/data-setting-path="performance\.tabber_activity_refresh_ms"[\s\S]*?value="15"[\s\S]*?preferences-setting-suffix">s</.test(preferencesHtml), 'Tabber server poll interval defaults to 15 seconds in Preferences');
    assert.ok(/data-setting-path="performance\.agent_status_pulse_period_ms"[\s\S]*?value="1550"[\s\S]*?min="250"[\s\S]*?max="10000"[\s\S]*?step="250"[\s\S]*?preferences-setting-suffix">ms</.test(preferencesHtml), 'status ball pulse period defaults to 1550ms in Preferences');
    assert.ok(/data-setting-path="performance\.workflow_transition_glow_seconds"[\s\S]*?value="60"[\s\S]*?min="0"[\s\S]*?max="300"[\s\S]*?preferences-setting-suffix">s</.test(preferencesHtml), 'notification pulse duration defaults to 60 seconds in Preferences');
    assert.ok(/data-setting-path="performance\.latency_refresh_ms"[\s\S]*?preferences-setting-suffix">s</.test(preferencesHtml), 'latency refresh displays seconds instead of raw milliseconds');
    assert.ok(/data-setting-path="performance\.event_log_refresh_ms"[\s\S]*?preferences-setting-suffix">s</.test(preferencesHtml), 'event-log refresh displays seconds instead of raw milliseconds');
    assert.ok(/data-setting-path="performance\.popover_show_delay_ms"[\s\S]*?value="1300"[\s\S]*?preferences-setting-suffix">ms</.test(preferencesHtml), 'shared hover-open timing defaults to 1300ms in Preferences');
    assert.ok(/data-setting-path="performance\.popover_hide_delay_ms"[\s\S]*?value="120"[\s\S]*?preferences-setting-suffix">ms</.test(preferencesHtml), 'shared hover-close/follow timing defaults to 120ms in Preferences');
    for (const retiredPath of ['performance.menu_hover_open_delay_ms', 'performance.tab_popover_show_delay_ms', 'performance.tab_popover_follow_delay_ms']) assert.equal(preferencesHtml.includes(`data-setting-path="${retiredPath}"`), false, `${retiredPath} is not a divergent Preferences control`);
    assert.ok(/data-setting-path="performance\.remote_resize_delay_ms"[\s\S]*?value="220"[\s\S]*?min="50"[\s\S]*?max="2000"[\s\S]*?step="10"[\s\S]*?preferences-setting-suffix">ms</.test(preferencesHtml), 'remote resize client/server debounce displays milliseconds');
    const performanceHtml = preferencesHtml.slice(preferencesHtml.indexOf('data-preference-section="performance"'), preferencesHtml.indexOf('data-preference-section="github"'));
    const notificationsHtml = preferencesHtml.slice(preferencesHtml.indexOf('data-preference-section="notifications"'), preferencesHtml.indexOf('data-preference-section="file_explorer"'));
    assert.ok(performanceHtml.includes('Server SSE: editor file-change poll'), 'Performance labels the server-side SSE editor file-change interval');
    assert.ok(performanceHtml.includes('Server SSE: background editor file-change poll'), 'Performance labels the server-side SSE background editor interval');
    assert.ok(performanceHtml.includes('Server SSE: directory-change poll'), 'Performance labels the server-side SSE directory-change interval');
    assert.ok(performanceHtml.includes('Tabber server poll interval'), 'Performance labels the Tabber activity refresh as a server poll interval');
    assert.equal(performanceHtml.includes('Status ball pulse period'), false, 'Performance does not own the status ball pulse period');
    assert.equal(performanceHtml.includes('Notification pulse duration'), false, 'Performance does not own the notification pulse duration');
    assert.ok(notificationsHtml.includes('Status ball pulse period'), 'Notifications labels the status ball pulse period');
    assert.ok(notificationsHtml.includes('Notification pulse duration'), 'Notifications labels the shared notification pulse duration');
    assert.ok(notificationsHtml.includes('status changes and metadata badges pulse') && notificationsHtml.includes('Zero keeps status balls static'), 'Notifications explains the shared pulse duration and static option');
    assert.equal(performanceHtml.includes('Client pull: file-change/Differ fallback'), false, 'Performance no longer exposes the removed client file-change fallback interval');
    for (const removedPath of [
      'file_explorer.refresh_seconds',
      'file_explorer.session_files_refresh_seconds',
      'performance.activity_summary_refresh_ms',
      'performance.settings_refresh_ms',
      'performance.metadata_refresh_ms',
      'performance.watched_pr_refresh_ms',
      'performance.pane_state_refresh_ms',
    ]) {
      assert.equal(preferencesHtml.includes(`data-setting-path="${removedPath}"`), false, `${removedPath} is no longer exposed in Preferences`);
    }
    assert.ok(/data-setting-path="performance\.agent_status_pulse_period_ms"[\s\S]*data-setting-path="performance\.workflow_transition_glow_seconds"/.test(notificationsHtml), 'Notifications keeps the status pulse period before the shared notification pulse duration');
    assert.equal(notificationsHtml.includes('data-setting-path="appearance.metadata_badge_pulse_seconds"'), false, 'Notifications exposes no duplicate badge-pulse duration');
    assert.ok(/data-setting-path="performance\.server_event_poll_ms"[\s\S]*data-setting-path="performance\.server_background_file_event_poll_ms"[\s\S]*data-setting-path="performance\.server_directory_event_poll_ms"[\s\S]*data-setting-path="performance\.latency_refresh_ms"[\s\S]*data-setting-path="performance\.event_log_refresh_ms"[\s\S]*data-setting-path="performance\.tabber_activity_refresh_ms"/.test(performanceHtml), 'Performance order groups server SSE settings before remaining client timers');
    assert.equal(preferencesHtml.includes('data-setting-path="file_explorer.refresh_ms"'), false, 'Finder refresh interval no longer exposes the legacy millisecond setting');
    assert.equal(diffBundle.includes('fileExplorerRefreshMsFromSettings'), false, 'Finder client-pull refresh setting helper is removed');
    assert.equal(diffBundle.includes('sessionFilesRefreshMsFromSettings'), false, 'Changed-files client-pull refresh setting helper is removed');
    assert.equal(diffBundle.includes("initialSetting('file_explorer.refresh_seconds'"), false, 'JS no longer reads the removed Finder fallback setting');
    assert.equal(diffBundle.includes("initialSetting('file_explorer.session_files_refresh_seconds'"), false, 'Changed-files/Differ fallback does not read a separate setting');
    assert.ok(/preferenceSettingItem\('performance\.server_event_poll_ms', \{type: 'number',[^}]*displayDecimals: 3/.test(diffBundle), 'server file-change poll stores milliseconds but displays 0.850-style seconds');
    assert.ok(/preferenceSettingItem\('performance\.server_background_file_event_poll_ms', \{type: 'number',[^}]*displayDecimals: 3/.test(diffBundle), 'server background file-change poll stores milliseconds but displays 5.000-style seconds');
    assert.ok(/preferenceSettingItem\('performance\.server_directory_event_poll_ms', \{type: 'number',[^}]*displayDecimals: 3/.test(diffBundle), 'server directory-change poll stores milliseconds but displays 0.850-style seconds');
    assert.ok(diffBundle.includes("preferenceSettingItem('performance.tabber_activity_refresh_ms'") && diffBundle.includes("initialSetting('performance.tabber_activity_refresh_ms')"), 'Tabber activity refresh is backed by the Performance preference through settings defaults');
    assert.equal(diffBundle.includes("initialSetting('performance.tabber_activity_refresh_ms', 15000)"), false, 'Tabber activity refresh does not duplicate the server default in bootstrap JS');
    assert.equal(diffBundle.includes("numberSetting('performance.tabber_activity_refresh_ms', 15000)"), false, 'Tabber activity refresh does not duplicate the server default on settings reload');
    assert.ok(diffBundle.includes("preferenceSettingItem('performance.agent_status_pulse_period_ms'") && diffBundle.includes("initialSetting('performance.agent_status_pulse_period_ms')"), 'status ball pulse period is backed by settings defaults');
    assert.ok(diffBundle.includes("preferenceSettingItem('performance.workflow_transition_glow_seconds'") && diffBundle.includes("initialSetting('performance.workflow_transition_glow_seconds')"), 'workflow transition glow duration is backed by the Performance preference through settings defaults');
    assert.ok(preferencesHtml.includes('data-setting-path="uploads.max_bytes"'), 'preferences expose the file transfer size cap');
    assert.ok(preferencesHtml.includes('Uploads/Downloads'), 'preferences rename Uploads to Uploads/Downloads');
    assert.ok(
      preferencesHtml.indexOf('data-setting-path="uploads.max_bytes"') < preferencesHtml.indexOf('data-setting-path="uploads.filename_template"'),
      'file transfer size cap is the first Uploads/Downloads item',
    );
    api.setClientSettingsPatchForTest({uploads: {max_bytes: 64 * 1024 * 1024}});
    const largeUploadPreferencesHtml = api.preferencesPanelHtmlForTest('upload', []);
    assert.ok(largeUploadPreferencesHtml.includes('preferences-setting-advisory'), 'large upload cap shows an rsync recommendation');
    assert.ok(largeUploadPreferencesHtml.includes('rsync -avz'), 'large upload recommendation includes a copyable rsync command');
    assert.ok(/data-setting-path="uploads\.max_bytes"[\s\S]*?value="64"/.test(largeUploadPreferencesHtml), 'file transfer size cap displays in MB (64), not raw bytes');
    assert.ok(/data-setting-path="uploads\.max_bytes"[\s\S]*?max="512"/.test(largeUploadPreferencesHtml), 'file transfer size cap min/max are expressed in MB');
    assert.ok(/data-setting-path="uploads\.max_bytes"[\s\S]*?preferences-setting-suffix">MB</.test(largeUploadPreferencesHtml), 'file transfer size cap labels its unit as MB');
    assert.equal(/data-setting-path="uploads\.max_bytes"[\s\S]*?preferences-setting-suffix">bytes</.test(largeUploadPreferencesHtml), false, 'file transfer size cap no longer shows a raw bytes suffix');
    assert.ok(preferencesHtml.includes('Auto-focus active pane'), 'auto-focus setting names the whole active pane/view');
    assert.ok(preferencesHtml.includes('open menus on hover'), 'auto-focus help covers menu hover behavior');
    assert.ok(preferencesHtml.includes('Off by default'), 'auto-focus help explains the default');
    assert.equal(preferencesHtml.includes('Auto-focus terminals'), false, 'auto-focus setting is not terminal-only');
    assert.ok(preferencesHtml.includes('data-setting-path="appearance.theme"'), 'preferences expose the global app theme setting');
    assert.ok(preferencesHtml.includes('data-setting-path="appearance.terminal_theme"'), 'preferences expose the terminal color theme setting');
    assert.ok(preferencesHtml.includes('data-setting-path="appearance.date_time_hour_cycle"'), 'preferences expose the date/time clock setting');
    assert.ok(preferencesHtml.includes('data-setting-path="appearance.editor_dark_color_scheme"'), 'preferences expose the dark editor scheme setting');
    assert.ok(preferencesHtml.includes('data-setting-path="appearance.editor_light_color_scheme"'), 'preferences expose the light editor scheme setting');
    assert.ok(preferencesHtml.includes('data-setting-path="appearance.editor_cursor_style"'), 'preferences expose the editor cursor style setting');
  });

  test('cross-surface host state 13: Cursor color is a preference shared by the active terminal cursor, editor cursor, and...', () => {
    // Cursor color is a preference shared by the active terminal cursor, editor cursor, and pane scrollbar thumb.
    assert.ok(preferencesHtml.includes('data-setting-path="appearance.editor_cursor_color"'), 'preferences expose the editor cursor color setting');
    {
      const cursorSrc = fs.readFileSync('static/yomux.js', 'utf8');
      assert.ok(/const DEFAULT_CURSOR_COLOR\s*=\s*'yellow'/.test(cursorSrc), 'cursor color: yellow remains the named default');
      assert.ok(/const NEON_CURSOR_COLOR_CHOICES\s*=\s*\['neon-green', 'neon-cyan', 'neon-magenta', 'neon-orange'\]/.test(cursorSrc), 'cursor color: neon choices are cursor-only, not active-color choices');
      assert.ok(/'neon-green':\s*\{cursorLabelKey:\s*'pref\.appearance\.editor_cursor_color\.neon-green',\s*cursor:\s*\{dark:\s*'#ccff00',\s*light:\s*'#6b8f00'\}\}/.test(cursorSrc), 'cursor color: Neon green uses the laser-lime palette with a readable light-mode variant');
      assert.ok(cursorSrc.includes('return configuredCursorColorForMode(scheme?.dark === false);'), 'editor cursors resolve the shared choice using the editor appearance');
      assert.ok(cursorSrc.includes("return configuredCursorColorForMode(resolvedTerminalThemeMode() === 'light');"), 'terminal cursors resolve the same choice using the terminal appearance');
      const moonWhite = api.uiColorVisualPresetForTest('white', true);
      assert.equal(moonWhite.accent, '#64748b', 'Moon white uses a darker light-mode strip color instead of blending into the light app chrome');
      assert.equal(moonWhite.bright, '#aeb8c5', 'Moon white uses a darker light-mode active tab color');
      assert.equal(moonWhite.text, '#0b0e14', 'Moon white keeps dark text on its darker light-mode tab');
      assert.equal(moonWhite.tabMuted, '#d3dbe6', 'Moon white gives inactive tabs their own darker light-mode fill');
      assert.equal(moonWhite.tabMutedHover, '#c2ccd9', 'Moon white keeps inactive-tab hover visibly darker than the strip');
      assert.equal(moonWhite.tabMutedBorder, '#8290a3', 'Moon white keeps inactive-tab edges visible against light chrome');
      assert.ok(cursorSrc.includes("initialSetting('appearance.editor_cursor_color', DEFAULT_CURSOR_COLOR)"), 'editor cursor color defaults through the shared cursor default');
    }
    assert.ok(preferencesHtml.includes('data-setting-path="editor.autosave"'), 'preferences expose editor autosave');
    assert.ok(preferencesHtml.includes('data-setting-path="editor.autosave_delay_seconds"'), 'preferences expose editor autosave delay');
    assert.ok(preferencesHtml.includes('data-setting-path="yoagent.backend"'), 'preferences expose YO!Agent backend');
    assert.ok(preferencesHtml.includes('data-setting-path="yoagent.claude_model"'), 'preferences expose YO!Agent Claude model');
    assert.ok(preferencesHtml.includes('data-setting-path="yoagent.codex_model"'), 'preferences expose YO!Agent Codex model');
    assert.ok(preferencesHtml.includes('Claude model'), 'YO!Agent Claude model label is localized instead of showing a raw key');
    assert.ok(preferencesHtml.includes('Codex model'), 'YO!Agent Codex model label is localized instead of showing a raw key');
    assert.equal(preferencesHtml.includes('pref.yoagent.claude_model.label'), false, 'YO!Agent Claude model label does not fall back to the raw i18n key');
    assert.equal(preferencesHtml.includes('pref.yoagent.codex_model.label'), false, 'YO!Agent Codex model label does not fall back to the raw i18n key');
    assert.equal(/yoagent\.claude_model[\s\S]{0,220}wide:\s*true/.test(diffBundle), false, 'YO!Agent Claude model does not stretch across a full-width row');
    assert.equal(/yoagent\.codex_model[\s\S]{0,260}wide:\s*true/.test(diffBundle), false, 'YO!Agent Codex model does not stretch across a full-width row');
    assert.ok(/select\[data-setting-path="yoagent\.claude_model"\][\s\S]*select\[data-setting-path="yoagent\.codex_model"\]\s*\{[\s\S]*width:\s*min\(calc\(100% - var\(--preferences-control-left-indent\)\),\s*42ch\)/.test(preferencesCss), 'YO!Agent model selects are just wide enough for model labels, not full row width');
    assert.equal(preferencesHtml.includes('data-setting-path="yoagent.auto_refresh"'), false, 'YO!Agent background transcript summaries no longer expose an auto-refresh checkbox');
    assert.equal(preferencesHtml.includes('data-setting-path="yoagent.refresh_interval_seconds"'), false, 'YO!Agent background transcript summaries no longer expose an interval row');
    assert.ok(preferencesHtml.includes('data-setting-path="yoagent.system_prompt"'), 'preferences expose YO!Agent prompt');
    assert.ok(/preferences-setting-row preferences-setting-row--wide[\s\S]*data-setting-path="yoagent\.system_prompt"[\s\S]*data-setting-autosize="true"/.test(preferencesHtml), 'YO!Agent system prompt renders as an autosizing full-width row');
    assert.ok(/preferences-setting-row preferences-setting-row--wide[\s\S]*data-setting-path="yoagent\.intro"[\s\S]*data-setting-autosize="true"/.test(preferencesHtml), 'YO!Agent intro renders as an autosizing full-width row');
    assert.ok(/preferences-setting-row preferences-setting-row--wide[\s\S]*data-setting-path="yoagent\.format"[\s\S]*data-setting-autosize="true"/.test(preferencesHtml), 'YO!Agent format renders as an autosizing full-width row');
    assert.ok(/yoagent\.system_prompt[\s\S]*?alwaysEnableReset:\s*true/.test(diffBundle), 'YO!Agent system prompt keeps its row Reset button enabled to rewrite stale saved prompts');
    assert.ok(/yoagent\.intro[\s\S]*?alwaysEnableReset:\s*true/.test(diffBundle), 'YO!Agent intro keeps its row Reset button enabled to rewrite stale saved prompts');
    assert.ok(/yoagent\.format[\s\S]*?alwaysEnableReset:\s*true/.test(diffBundle), 'YO!Agent answer format keeps its row Reset button enabled to rewrite stale saved prompts');
    assert.ok(/const resetDisabled = preferencesReadOnlyVisual \|\| \(!item\.alwaysEnableReset && JSON\.stringify\(value\) === JSON\.stringify\(defaultValue\)\)/.test(diffBundle), 'alwaysEnableReset bypasses only the same-as-default disable rule');
    assert.ok(/data-setting-reset="yoagent\.system_prompt"(?! disabled)/.test(preferencesHtml), 'YO!Agent system prompt row Reset is visible and enabled at defaults');
    assert.ok(/data-setting-reset="yoagent\.intro"(?! disabled)/.test(preferencesHtml), 'YO!Agent intro row Reset is visible and enabled at defaults');
    assert.ok(/data-setting-reset="yoagent\.format"(?! disabled)/.test(preferencesHtml), 'YO!Agent answer format row Reset is visible and enabled at defaults');
    assert.equal(preferencesHtml.includes('file_explorer.quick_access_paths'), false, 'unused Quick paths is absent from Preferences');
    assert.ok(/data-setting-path="file_explorer\.index_exclude_paths"[\s\S]*data-setting-autosize="true"[\s\S]*rows="20"/.test(preferencesHtml), 'combined Quick Open exclusions grow through 20 lines before using their own scrollbar');
    assert.ok(/const rows = Number\.isFinite\(Number\(item\.rows\)\) \? Math\.max\(1, Math\.min\(20, Math\.floor\(Number\(item\.rows\)\)\)\) : 3;/.test(diffBundle), 'shared list controls permit a 20-line display ceiling without changing their item validation limit');
    assert.ok(/data-setting-path="uploads\.image_action_order"[\s\S]*data-setting-autosize="true"[\s\S]*data-setting-max-items="9"[\s\S]*rows="7"/.test(preferencesHtml), 'image paste action order autosizes from its readable list and caps shortcut-backed items at 9');
    api.setClientSettingsPatchForTest({uploads: {image_action_order: ['Extract the text (OCR): ; do OCR on this image and extract all of the text.']}});
    assert.ok(api.preferencesPanelHtmlForTest('image paste', []).includes('Extract the text (OCR): ; do OCR on this image and extract all of the text.'), 'image paste action order shows popup label plus the exact inserted prompt text');
    assert.ok(/\.preferences-setting-row--wide\s*\{[\s\S]*grid-template-columns:\s*minmax\(0, 1fr\)/.test(preferencesCss), 'wide preference rows stack to one column');
    assert.ok(/\.preferences-setting-row--wide \.preferences-setting-control textarea\s*\{[\s\S]*grid-column:\s*1 \/ -1[\s\S]*min-height:\s*5lh/.test(preferencesCss), 'wide textarea controls span the row with a compact autosize floor');
    assert.ok(/function autosizePreferenceTextarea\([\s\S]*scrollHeight/.test(diffBundle), 'Preferences autosize textareas resize from their content height');
    assert.ok(/textarea\[data-setting-autosize="true"\]\s*\{[^}]*overflow-y:\s*hidden/.test(preferencesCss), 'autosizing Preferences textareas do not show stale inner scrollbars');
    // #38: long-value text fields (upload filename template, YOLO rule path) render as full-width --wide
    // rows so the whole value shows instead of clipping at the old 24ch cap.
    assert.ok(/preferences-setting-row preferences-setting-row--wide"><label class="preferences-setting-label" for="preference-uploads-filename_template"/.test(preferencesHtml), '#38: the upload filename template is a full-width row so its long value is not clipped');
    assert.ok(/preferences-setting-row preferences-setting-row--wide"><label class="preferences-setting-label" for="preference-yolo-rule_file_path"/.test(preferencesHtml), '#38: the YOLO rule file path is a full-width row so the long path is not clipped');
    assert.ok(/\.preferences-setting-row--wide \.preferences-setting-control\.setting-type-text input\[type="text"\][\s\S]*?\.preferences-setting-row--wide \.preferences-setting-control\.setting-type-select select\s*\{[\s\S]*?width:\s*100%/.test(preferencesCss), '#38: text/select inputs fill the full width inside wide rows');
    const radioModePaths = new Map([
      ['general.default_layout', ['single', 'split', 'grid']],
      ['appearance.theme', ['system', 'dark', 'light']],
      ['appearance.active_color', ['green', 'blue', 'orange', 'yellow', 'purple', 'white']],
      ['appearance.separator_color', ['theme', 'green', 'blue', 'orange', 'yellow', 'purple', 'white']],
      ['appearance.terminal_theme', ['follow-app', 'dark', 'light']],
      ['appearance.date_time_hour_cycle', ['24', '12']],
      ['appearance.editor_cursor_style', ['line', 'block']],
      ['appearance.editor_cursor_color', ['neon-green', 'neon-cyan', 'neon-orange', 'yellow', 'neon-magenta', 'white', 'theme']],
      ['yolo.prompt_source', ['hybrid', 'pane']],
      ['file_explorer.root_mode', ['fixed', 'sync']],
      ['file_explorer.image_open_mode', ['same-tab', 'new-tab']],
      ['yoagent.backend', ['auto', 'codex', 'claude']],
      ['yoagent.invocation', ['cli']],
    ]);
    for (const [path, values] of radioModePaths) {
      const pathPattern = path.replace(/\./g, '\\.');
      assert.equal(new RegExp(`<select[^>]*data-setting-path="${pathPattern}"`).test(preferencesHtml), false, `${path} is a compact mode and renders as radios, not a select`);
      for (const value of values) {
        assert.ok(new RegExp(`type="radio"[^>]*value="${value}"[^>]*data-setting-path="${pathPattern}"`).test(preferencesHtml), `${path} radio renders ${value}`);
      }
    }
    assert.ok(preferencesHtml.includes('>Same tab<'), 'string radio labels use their localized descriptor');
    assert.equal(/data-setting-path="appearance\.theme"[\s\S]{0,180}preferences-radio-swatches/.test(preferencesHtml), false, 'Global color theme radios do not show color swatches');
    assert.ok(new RegExp(`preferences-radio-swatches joined[\\s\\S]*--preferences-radio-swatch:${UI_PINS.activeAccentBright}[\\s\\S]*--preferences-radio-swatch:${UI_PINS.activeAccentBrightLight}`).test(preferencesHtml), 'Active color Green radio shows joined actual dark/light accent swatches');
    assert.ok(/preferences-radio-swatches joined[\s\S]*--preferences-radio-swatch:#f97316[\s\S]*--preferences-radio-swatch:#b91c1c/.test(preferencesHtml), 'Active color Blood orange light swatch is redder than Solar gold');
    assert.ok(/preferences-radio-swatches joined[\s\S]*--preferences-radio-swatch:#eab308[\s\S]*--preferences-radio-swatch:#d6a400/.test(preferencesHtml), 'Active color Solar gold light swatch is a brighter gold');
    assert.ok(/\.preferences-radio-group\.has-swatches\s*\{[\s\S]*display:\s*grid[\s\S]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(148px,\s*1fr\)\)/.test(preferencesCss), 'swatched Preferences radio groups use a shared grid so wrapped rows align');
    assert.ok(/\.preferences-radio\.has-swatches\s*\{[\s\S]*grid-template-columns:\s*18px 34px minmax\(0,\s*1fr\)/.test(preferencesCss), 'swatched Preferences radios align radio, color chips, and label in fixed columns');
    assert.ok(/\.preferences-radio-swatch\s*\{[\s\S]*border-radius:\s*2px/.test(preferencesCss), 'Preferences color swatches are boxed, not round dots');
    assert.ok(/\.preferences-radio-swatches\.joined\s*\{[\s\S]*gap:\s*0/.test(preferencesCss), 'Preferences active-color swatches are connected into one segmented box');
    assert.ok(/\.keyboard-shortcuts-overlay\s*\{[\s\S]*align-items:\s*center[\s\S]*justify-items:\s*center[\s\S]*padding:\s*var\(--popover-edge-gap\)/.test(preferencesCss), 'Keyboard Shortcuts and Legends dialog is centered in the modal overlay');
    assert.ok(/\.keyboard-shortcuts-dialog\s*\{[\s\S]*width:\s*min\(var\(--dialog-wide-inline-size\),\s*var\(--popover-max-inline-size\)\)[\s\S]*max-height:\s*min\(92vh,\s*900px\)/.test(preferencesCss), 'Keyboard Shortcuts and Legends reuses the shared wide viewport-bounded dialog capacity');
    assert.ok(/\.keyboard-shortcuts-body\s*\{[\s\S]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(260px,\s*100%\),\s*1fr\)\)[\s\S]*gap:\s*var\(--space-8\) var\(--space-10\)[\s\S]*padding:\s*var\(--space-8\) var\(--space-10\) var\(--space-10\)/.test(preferencesCss), 'Keyboard Shortcuts and Legends packs balanced columns into three or four compact tracks');
    assert.ok(/\.keyboard-shortcuts-column\s*\{[\s\S]*display:\s*grid[\s\S]*align-content:\s*start[\s\S]*gap:\s*var\(--space-8\)/.test(preferencesCss), 'Keyboard Shortcuts and Legends stacks sections inside each column instead of leaving sparse row holes');
    assert.ok(/\.keyboard-shortcuts-section h3\s*\{[\s\S]*color:\s*var\(--active-accent-bright\)/.test(preferencesCss), 'Keyboard shortcuts section headers follow the active theme color');
    const topbarCss = fs.readFileSync('static_src/css/yomux/10_topbar_menus.css', 'utf8');
    assert.ok(/\.app-menu-button::before\s*\{[\s\S]*border-inline-start:\s*5px solid var\(--disclosure-triangle-collapsed-color\)[\s\S]*\.app-menu\.open > \.app-menu-button::before\s*\{[\s\S]*border-inline-start-color:\s*var\(--disclosure-triangle-expanded-color\)[\s\S]*transform:\s*rotate\(90deg\)/.test(topbarCss), 'topbar menu disclosure triangles lead the label, point right when closed, and rotate into the themed expanded direction');
    assert.equal(/\.app-menu-button::after\s*\{/.test(topbarCss), false, 'topbar menus have no trailing down-caret owner');
    assert.ok(/\.keyboard-legend-row\s*\{[\s\S]*grid-template-columns:\s*minmax\(34px,\s*max-content\) minmax\(0,\s*1fr\)[\s\S]*padding:\s*var\(--space-2\) 0/.test(preferencesCss), 'Keyboard legend rows use compact sample/detail columns');
    assert.ok(/\.session-yolo-marker\s*\{[^}]*border-radius:\s*var\(--radius-control\)/.test(preferencesCss), 'YO buttons use the shared square control radius, not a circular pill');
    assert.ok(/\.panel-session-label \.session-yolo-marker\s*\{[^}]*border-radius:\s*var\(--radius-control\)/.test(preferencesCss), 'Info Bar YO buttons use the same square control radius');
    assert.ok(/\.session-tab-status-and-markers > \.session-yolo-marker\s*\{[^}]*border-radius:\s*var\(--radius-control\)/.test(preferencesCss), 'pane tab YO buttons keep the same square control radius beside the status marker');
    assert.equal(/\.session-yolo-marker\s*\{[^}]*border-radius:\s*var\(--radius-pill\)/.test(preferencesCss), false, 'YO button base chrome must not use the circular pill radius');
    assert.ok(preferencesHtml.includes('>New tab<'), 'hyphenated string radio labels use their localized descriptor');
    // "No agent" (deterministic) is no longer a selectable backend — Auto still falls back to it internally,
    // but it is never offered as a pick in Preferences or the composer pill.
    assert.equal(/data-setting-path="yoagent\.backend"[\s\S]*?value="deterministic"/.test(preferencesHtml), false, 'Preferences no longer offer No agent (deterministic) as a backend option');
    assert.equal(preferencesHtml.includes('Deterministic'), false, 'Preferences do not expose the internal deterministic backend label');
    assert.equal(/data-setting-path="yoagent\.invocation"[\s\S]*?value="api-key"/.test(preferencesHtml), false, 'Preferences do not expose the reserved API-key invocation mode');
    assert.ok(/data-setting-path="yoagent\.invocation"[\s\S]*?>\s*<span>Local process<\/span>/.test(preferencesHtml), 'Preferences labels YO!Agent invocation as a local process transport, not a generic CLI toggle');
    assert.ok(preferencesHtml.includes('Codex keeps a local process running') && preferencesHtml.includes('Claude starts one per reply'), 'Preferences help briefly explains the local process behavior');
    // #41: the YO!Agent backend defaults to auto (codex -> claude -> No agent) and Preferences offers it.
    assert.ok(/value="auto"[^>]*data-setting-path="yoagent\.backend"[\s\S]*?>\s*<span>Auto \(Codex → Claude\)<\/span>/.test(preferencesHtml), '#41: the YO!Agent backend radios offer the Auto option');
    assert.equal(preferencesHtml.includes('data-setting-path="appearance.editor_color_scheme"'), false, 'preferences do not show the legacy single mixed editor scheme setting');
    assert.ok(preferencesHtml.includes('<optgroup label="Dark">'), 'dark editor schemes are grouped under Dark');
    assert.ok(preferencesHtml.includes('<optgroup label="Light">'), 'light editor schemes are grouped under Light');
    assert.ok(preferencesHtml.indexOf('YOmux Dark') < preferencesHtml.indexOf('Popular IDE Dark+'), 'YOmux dark scheme appears first');
    assert.ok(preferencesHtml.indexOf('Popular IDE Light+') < preferencesHtml.indexOf('YOmux Light'), 'Popular IDE Light+ is the first light scheme');
    assert.ok(preferencesHtml.indexOf('YOmux Light') < preferencesHtml.indexOf('GitHub Light'), 'YOmux light scheme remains ahead of GitHub Light');
    assert.equal(api.globalThemeModeForTest(), 'dark');
    assert.equal(api.globalThemeIsDark(), true, 'global theme defaults dark');
    assert.equal(api.globalThemeLabel(), 'Dark mode');
    assert.equal(api.nextGlobalThemeMode(), 'light');
    assert.equal(api.terminalThemeModeForTest(), 'follow-app', 'terminal theme defaults to follow-app (matches the global app theme)');
    assert.equal(api.terminalThemeForGlobalTheme('light').background, '#ffffff', 'follow-app default gives a light terminal in light app mode');
    assert.equal(api.dateTimeHourCycleForTest(), '24', 'date/time clock defaults to 24-hour');
    {
      const timestamp = Date.UTC(2026, 5, 4, 19, 17) / 1000;
      const hour24Text = api.sessionFileTimeText(timestamp);
      assert.equal(/[AP]\.?M\.?/i.test(hour24Text), false, '24-hour file dates do not show AM/PM');
      assert.ok(/\b\d{2}:\d{2}\b/.test(hour24Text), '24-hour file dates render a two-digit clock');
      api.setDateTimeHourCycleForTest('12');
      const hour12Text = api.sessionFileTimeText(timestamp);
      assert.ok(/[AP]\.?M\.?/i.test(hour12Text), '12-hour file dates show AM/PM');
      api.setDateTimeHourCycleForTest('bogus');
      assert.equal(api.dateTimeHourCycleForTest(), '24', 'invalid date/time clock values normalize to 24-hour');
      api.setFileExplorerTreeDateModeForTest('none');
      assert.equal(api.sessionFileDisplayTimeText(timestamp), '', 'file-tree date mode None hides Finder/Differ timestamps');
      assert.equal(api.fileExplorerTreeDateModeLabel('none'), 'None', 'file-tree date mode None label uses the source locale catalog');
      assert.equal(api.fileExplorerTreeDateModeButtonLabel('none'), 'Date', 'file-tree date mode None button shows crossed-out Date text');
      assert.equal(api.fileExplorerTreeDateModeLabel('date'), 'Date', 'file-tree date mode Date label uses the source locale catalog');
      assert.equal(api.fileExplorerTreeDateModeLabel('relative'), 'Ago', 'file-tree date mode Ago label uses the source locale catalog');
      assert.equal(api.fileExplorerTreeDateModeTitle('relative'), 'Date display: Ago. Click to cycle None, Date, Ago.', 'file-tree date mode tooltip uses localized catalog text');
      api.setFileExplorerTreeDateModeForTest('date');
      assert.equal(api.sessionFileDisplayTimeText(timestamp), api.sessionFileTimeText(timestamp), 'file-tree date mode Date uses the localized absolute timestamp');
      api.setFileExplorerTreeDateModeForTest('relative');
      assert.equal(api.sessionFileRelativeTimeText(1000, 999), 'now', 'file-tree relative dates localize the now case');
      assert.equal(api.sessionFileRelativeTimeText(1000, 1014), '<15 sec ago', 'file-tree relative dates localize the pulse-window case');
      assert.equal(api.sessionFileRelativeTimeText(1000, 1059), '<1 min ago', 'file-tree relative dates localize the sub-minute case after the pulse window');
      assert.equal(api.sessionFileRelativeTimeText(1000, 1060), '1 min ago', 'file-tree relative dates show minute age');
      assert.equal(api.sessionFileRelativeTimeText(1000, 19720), '5.2 hours ago', 'file-tree relative dates show decimal hour age');
      assert.equal(api.sessionFileRelativeTimeText(1000, 217000), '2.5 days ago', 'file-tree relative dates show decimal day age');
      assert.equal(api.sessionFileRelativeTimeText(1000, 1000 + (366 * 86400)), '1.0 year(s) ago', 'file-tree relative dates switch to decimal years after one year instead of continuing in days');
    }
    api.setTerminalThemeModeForTest('light');
    assert.equal(api.terminalThemeForGlobalTheme('dark').background, '#ffffff', 'terminal light theme is explicit opt-in');
    assert.equal(api.terminalThemeForGlobalTheme('dark').blue, '#0451a5');
    assert.equal(api.terminalThemeForGlobalTheme('dark').selectionBackground, '#93c5fd', 'light terminal selection uses a visible blue fill');
    assert.equal(api.terminalThemeForGlobalTheme('dark').selectionForeground, '#071327', 'light terminal selection forces readable selected text');
  });

  test('terminal construction and OSC reset keep the normal default through connection overlays', () => {
    const stateApi = loadYomux('', []);
    const session = 'cursor-construction';
    stateApi.setGlobalThemeModeForTest('dark');
    stateApi.setTerminalThemeModeForTest('dark');
    stateApi.setFocusedPanelItemValueForTest(session);
    const normal = stateApi.terminalCursorColorsForSession(session, undefined, {connection: false}).cursor;
    stateApi.setBadConnectionCursorState(true);
    const handlers = new Map();
    const term = {options: {theme: stateApi.terminalThemeForSession(session)}, parser: {registerOscHandler: (code, callback) => handlers.set(code, callback)}};
    const bad = term.options.theme.cursor;
    assert.notEqual(bad, normal);
    const item = stateApi.registerTerminalForTest(session, term);
    stateApi.installTerminalCursorOutput(session, item);
    assert.equal(item.terminalCursorResetDefault, normal, 'temporary failure paint is never the reset baseline');
    stateApi.setBadConnectionCursorState(false);
    handlers.get(12)('#a1b2c3');
    stateApi.setBadConnectionCursorState(false);
    assert.equal(term.options.theme.cursor, '#a1b2c3');
    assert.equal(handlers.get(112)(''), true);
    assert.equal(term.options.theme.cursor, normal, 'reset retires the application override');
    stateApi.setBadConnectionCursorState(true);
    handlers.get(112)('');
    assert.equal(term.options.theme.cursor, bad, 'reset keeps the temporary failure indicator visible');
    stateApi.setBadConnectionCursorState(false);
    assert.equal(term.options.theme.cursor, normal, 'recovery restores the underlying reset');
  });

  test('cross-surface host state 14: a light terminal preserves dark-tuned 24-bit hierarchy before its paint transform', () => {
    // The display stays white, while xterm measures and stores colors against the dark source theme.
    assert.equal(api.terminalMinimumContrastRatio('dark'), 4.5, '#32: light terminal raises the minimum contrast ratio');
    assert.equal(api.terminalThemeForGlobalTheme('dark').background, '#ffffff', 'light terminal keeps a white display background');
    assert.equal(api.terminalRenderThemeForGlobalTheme('dark').background, '#11151d', 'light terminal renders from the dark contrast reference');
    assert.notEqual(api.terminalRenderThemeForGlobalTheme('dark').foreground, api.terminalThemeForGlobalTheme('dark').foreground, 'light display and xterm source foreground stay separate');
    api.setTerminalThemeModeForTest('dark');
    assert.equal(api.terminalMinimumContrastRatio('dark'), 3, 'dark terminal uses a moderate 3:1 floor so a light-on-white agent composer (Codex input) is forced readable');
    assert.deepStrictEqual(api.terminalRenderThemeForGlobalTheme('dark'), api.terminalThemeForGlobalTheme('dark'), 'dark terminals need no paint conversion');
    api.setTerminalThemeModeForTest('light');
    api.setTerminalThemeModeForTest('follow-app');
    assert.equal(api.terminalThemeForGlobalTheme('light').background, '#ffffff', 'follow-app maps to the resolved app theme');
    assert.equal(api.terminalThemeForGlobalTheme('dark').background, '#11151d');
    assert.equal(api.terminalRenderThemeForGlobalTheme('light').background, '#11151d', 'follow-app light uses the dark xterm source theme');
    const previousFocusedItem = api.focusedPanelItemForTest();
    api.setGlobalThemeModeForTest('light');
    api.setFocusedPanelItemValueForTest('light-cursor-focused');
    const lightRenderTheme = api.terminalRenderThemeForGlobalTheme('light');
    const focusedLightTheme = api.terminalThemeForSession('light-cursor-focused', lightRenderTheme);
    const unfocusedLightTheme = api.terminalThemeForSession('light-cursor-unfocused', lightRenderTheme);
    assert.equal(focusedLightTheme.cursor, '#9a6700', 'focused light terminal uses the configured light cursor color');
    const lightAppearance = api.terminalFocusAppearance();
    assert.equal(lightAppearance.status_bg, '#5f9800', 'focus status colors use the light Global theme palette');
    assert.equal(lightAppearance.status_fg, '#071000');
    assert.equal(lightAppearance.cursor, '#9a6700', 'focus payload uses the resolved light terminal cursor');
    assert.equal(focusedLightTheme.cursorAccent, '#ffffff', 'focused light terminal keeps readable cursor glyph text');
    assert.equal(unfocusedLightTheme.cursor, '#0f172a', 'unfocused light terminal uses the visible light outline color');
    assert.equal(unfocusedLightTheme.cursorAccent, '#ffffff', 'unfocused light terminal keeps the complete light cursor pair');
    api.setFileEditorCursorColorForTest('theme');
    const themeFocusedLightTheme = api.terminalThemeForSession('light-cursor-focused', lightRenderTheme);
    assert.equal(themeFocusedLightTheme.cursor, '#9a6700', 'Inverse global theme uses the dark yellow cursor palette in light mode');
    assert.equal(themeFocusedLightTheme.cursorAccent, '#ffffff', 'Theme cursor and cursorAccent remain one readable light display pair');
    for (const [legacy, expected] of [['green', '#6b8f00'], ['blue', '#0e7490'], ['orange', '#b45309'], ['purple', '#a21caf'], ['laser-lime', '#6b8f00']]) {
      api.setFileEditorCursorColorForTest(legacy);
      assert.equal(api.terminalThemeForSession('light-cursor-focused', lightRenderTheme).cursor, expected, `${legacy} maps to the shared light cursor palette`);
    }
    api.setFileEditorCursorColorForTest('yellow');
    api.setFocusedPanelItemValueForTest(previousFocusedItem);
    assert.match(preferencesCss, /\.terminal\[data-terminal-theme="light"\] \.xterm-rows\s*\{[^}]*filter:\s*invert\(1\) hue-rotate\(180deg\)/, 'light terminal rows apply one hue-preserving lightness conversion');
    assert.match(preferencesCss, /\.terminal\[data-terminal-theme="light"\] :is\(\.xterm, \.xterm-viewport, \.xterm-screen\)\s*\{[^}]*background-color:\s*var\(--paint-white\) !important/, 'light terminal forces the xterm-owned paint layers to the white display background');
    assert.match(preferencesCss, /\.terminal\[data-terminal-theme="light"\] \.xterm-rows \.xterm-cursor\s*\{[^}]*filter:\s*invert\(1\) hue-rotate\(180deg\)/, 'light cursor applies the conversion twice and keeps its configured display color');
    {
      const refreshCalls = [];
      let textureClears = 0;
      const term = {
        rows: 24,
        cols: 80,
        options: {},
        refresh(start, end) { refreshCalls.push([start, end]); },
        clearTextureAtlas() { textureClears += 1; },
      };
      api.registerTerminalForTest('1', term);
      api.setGlobalThemeModeForTest('dark');
      api.applyGlobalThemeMode({updateEditor: false, updateTerminals: true});
      assert.equal(term.options.theme.background, '#11151d', 'terminal runtime theme follows the dark app theme');
      assert.deepStrictEqual(refreshCalls, [[0, 23]], 'terminal theme changes force an xterm repaint of already-painted cells');
      assert.equal(textureClears, 1, 'terminal theme changes clear cached glyph colors before repaint');
    }
    {
      const refreshCalls = [];
      let textureClears = 0;
      const term = {
        rows: 24,
        cols: 80,
        options: {},
        refresh(start, end) { refreshCalls.push([start, end]); },
        clearTextureAtlas() { textureClears += 1; },
      };
      const item = api.registerTerminalForTest('system-repaint', term);
      api.setTerminalThemeModeForTest('follow-app');
      api.setSystemPrefersDarkForTest(false);
      api.setGlobalThemeModeForTest('dark');
      api.applyGlobalThemeMode({updateEditor: false, updateTerminals: true});
      refreshCalls.length = 0;
      textureClears = 0;
      api.setGlobalThemeModeForTest('system');
      api.applyGlobalThemeMode({updateEditor: false, updateTerminals: true});
      assert.equal(term.options.theme.background, '#11151d', 'System keeps the dark xterm render reference when the display resolves light');
      assert.equal(item.container.style.background, '#ffffff', 'System repaints the terminal container to the OS-resolved white display from Dark');
      assert.equal(item.container.dataset.terminalTheme, 'light', 'System marks the container for the light row conversion');
      assert.deepStrictEqual(refreshCalls, [[0, 23]], 'System from Dark forces a terminal repaint');
      assert.equal(textureClears, 1, 'System from Dark clears cached glyph colors');
      refreshCalls.length = 0;
      textureClears = 0;
      api.setSystemPrefersDarkForTest(true);
      api.setGlobalThemeModeForTest('light');
      api.applyGlobalThemeMode({updateEditor: false, updateTerminals: true});
      refreshCalls.length = 0;
      textureClears = 0;
      api.setGlobalThemeModeForTest('system');
      api.applyGlobalThemeMode({updateEditor: false, updateTerminals: true});
      assert.equal(term.options.theme.background, '#11151d', 'System repaints follow-app terminals to the OS-resolved dark theme from Light');
      assert.deepStrictEqual(refreshCalls, [[0, 23]], 'System from Light forces a terminal repaint');
      assert.equal(textureClears, 1, 'System from Light clears cached glyph colors');
    }
    api.setSystemPrefersDarkForTest(false);
    api.setGlobalThemeModeForTest('system');
    api.applyGlobalThemeMode({updateEditor: true, updateTerminals: false});
    assert.ok(api.bodyClassListForTest().contains('theme-system'), 'system theme keeps the preference marker on the body');
    assert.ok(api.bodyClassListForTest().contains('theme-light'), 'system-resolved-light applies the same body class as explicit light');
    assert.ok(api.bodyClassListForTest().contains('theme-resolved-light'), 'system-resolved-light keeps the resolved marker for editor logic');
    api.setSystemPrefersDarkForTest(true);
    api.applyGlobalThemeMode({updateEditor: true, updateTerminals: false});
    assert.ok(api.bodyClassListForTest().contains('theme-system'), 'system theme keeps the preference marker after OS dark changes');
    assert.ok(api.bodyClassListForTest().contains('theme-dark'), 'system-resolved-dark applies the same body class as explicit dark');
    assert.ok(api.bodyClassListForTest().contains('theme-resolved-dark'), 'system-resolved-dark keeps the resolved marker for editor logic');
    api.setTerminalThemeModeForTest('dark');
    assert.equal(api.terminalThemeForGlobalTheme('dark').selectionBackground, UI_PINS.textSelectionBg, 'dark terminal selection uses a prominent blue fill');
    assert.equal(api.terminalThemeForGlobalTheme('dark').selectionForeground, '#ffffff', 'dark terminal selection forces readable selected text');
    api.setGlobalThemeModeForTest('light');
    api.applyGlobalThemeMode({updateEditor: true, updateTerminals: false});
    assert.ok(api.bodyClassListForTest().contains('theme-light'), 'global light theme marks the body');
    assert.ok(api.bodyClassListForTest().contains('theme-resolved-light'), 'global light theme tracks the resolved mode');
    assert.equal(api.activeEditorSchemeForTest().label, 'YOmux Light Mode', 'inherited editor theme follows global light (brand YOmux Light default)');
    assert.equal(api.configuredEditorSchemeForMode(true), 'dark');
    assert.equal(api.configuredEditorSchemeForMode(false), 'yomux-light');
    api.setGlobalThemeModeForTest('dark');
    api.applyGlobalThemeMode({updateEditor: true, updateTerminals: false});
    assert.equal(api.fileEditorThemeModeForTest(), 'inherit');
    assert.equal(api.activeEditorSchemeForTest().label, 'YOmux Dark mode');
    assert.equal(api.activeEditorSchemeForTest().activeLine, 'rgba(255, 255, 255, 0.04)');
    assert.equal(api.activeEditorSchemeForTest().selection, 'rgba(96, 165, 250, 0.38)');
    assert.equal(api.activeEditorSchemeForTest().diff.addFg, '#56d364');
    assert.equal(api.activeEditorSchemeForTest().diff.removeFg, '#ff7b72');
    assert.equal(api.activeEditorSchemeForTest().activeLine.includes('118, 185, 0'), false, 'YOmux dark active line is no longer green');
    assert.equal(api.activeEditorSchemeForTest().selection.includes('118, 185, 0'), false, 'YOmux dark selection is no longer green');
    const editorSelectionSource = fs.readFileSync('static/yomux.js', 'utf8');
    const editorSelectionCss = fs.readFileSync('static/yomux.css', 'utf8');
    assert.ok(editorSelectionSource.includes("&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground"), 'editor selection theme beats CodeMirror focused selection defaults');
    assert.ok(editorSelectionSource.includes("boxShadow: scheme.dark ? 'inset 0 0 0 1px rgba(191, 219, 254, 0.42)' : 'inset 0 0 0 1px rgba(29, 78, 216, 0.24)'"), 'editor selections get a visible edge without an opaque fill');
    assert.equal(editorSelectionSource.includes("'.cm-searchMatch-selected': {\n      backgroundColor: scheme.dark ? 'rgba(118, 185, 0, 0.84)'"), false, 'selected editor search matches are not green, so they remain visible on green active/highlighted rows');
    assert.ok(/'\.cm-searchMatch-selected': \{[\s\S]*backgroundColor: 'var\(--editor-cursor\)'[\s\S]*fontWeight: '800'/.test(editorSelectionSource), 'selected editor search matches reuse the configured cursor color with bold text');
    assert.ok(/\.file-editor-diff-codemirror \.cm-searchMatch\s*\{[\s\S]*z-index:\s*var\(--z-inline-control\)[\s\S]*background:\s*var\(--diff-search-match-bg\) !important/.test(editorSelectionCss), 'Differ search matches sit above green/red diff row fills');
    assert.ok(/\.file-editor-diff-codemirror \.cm-searchMatch-selected\s*\{[\s\S]*background:\s*var\(--diff-search-selected-bg\) !important[\s\S]*font-weight:\s*900/.test(editorSelectionCss), 'selected Differ search matches use a stronger non-green fill');
    assert.ok(editorSelectionSource.includes("}, {dark: scheme.dark});"), 'CodeMirror receives the active light/dark theme flag');
    assert.ok(editorSelectionSource.includes("backgroundColor: 'transparent !important'"), 'CodeMirror native editor selection background is suppressed so drawSelection owns the fill');
    assert.ok(/\.file-editor-codemirror \.cm-content ::selection,\s*\.file-editor-codemirror-panel \.cm-content ::selection\s*\{[^}]*color:\s*inherit !important;[^}]*background:\s*var\(--editor-native-selection-bg\) !important;/.test(editorSelectionCss), 'CodeMirror native selection uses one standard cross-browser selector owner and semantic transparent paint');
    assert.equal(editorSelectionCss.includes('.cm-content ::-moz-selection'), false, 'CodeMirror does not mix the legacy Mozilla pseudo-element into a Chrome-invalid selector list');
    assert.equal(/body\.editor-theme-light \.file-editor-codemirror \.cm-content,[\s\S]*?background:\s*var\(--editor-bg\) !important/.test(editorSelectionCss), false, 'light CodeMirror content stays transparent so the selection layer remains visible');
    for (const scheme of ['one-dark', 'dracula', 'monokai', 'popular-ide-dark-plus', 'nord']) {
      api.setFileEditorThemeMode(scheme);
      assert.equal(api.activeEditorSchemeForTest().selection, 'rgba(96, 165, 250, 0.38)', `${scheme} uses the audited dark editor selection fill`);
    }
    api.setFileEditorThemeMode('github-light');
    assert.equal(api.fileEditorThemeModeForTest(), 'github-light');
    assert.equal(api.activeEditorSchemeForTest().label, 'GitHub Light');
    assert.equal(api.activeEditorSchemeForTest().selection, 'rgba(37, 99, 235, 0.34)', 'light editor schemes use a visible blue selection fill');
    for (const scheme of ['yomux-light', 'popular-ide-light-plus', 'one-light', 'solarized-light']) {
      api.setFileEditorThemeMode(scheme);
      assert.equal(api.activeEditorSchemeForTest().selection, 'rgba(37, 99, 235, 0.34)', `${scheme} uses the audited light editor selection fill`);
    }
    const legacySchemePrefix = ['vs', 'code'].join('');
    api.setFileEditorThemeMode(`${legacySchemePrefix}-dark-plus`);
    assert.equal(api.fileEditorThemeModeForTest(), 'popular-ide-dark-plus', 'legacy dark scheme id migrates to the Popular IDE dark scheme');
    api.setFileEditorThemeMode('github-light');
    assert.equal(api.documentElementStyleForTest().getPropertyValue('--editor-scheme-bg'), '#ffffff');
    assert.equal(api.documentElementStyleForTest().getPropertyValue('--code-keyword'), '#cf222e');
    assert.equal(api.documentElementStyleForTest().getPropertyValue('--lt-markdown-heading'), api.activeEditorSchemeForTest().syntax.heading, 'light editor headings use the selected scheme syntax color');
    assert.equal(api.documentElementStyleForTest().getPropertyValue('--markdown-heading'), api.activeEditorSchemeForTest().syntax.heading, 'light editor headings use the selected scheme syntax color');
    assert.equal(api.documentElementStyleForTest().getPropertyValue('--lt-markdown-heading-bg'), 'transparent');
    assert.equal(api.documentElementStyleForTest().getPropertyValue('--markdown-heading-bg'), 'transparent');
    assert.equal(api.documentElementStyleForTest().getPropertyValue('--lt-code-inline'), '#a40e26');
    assert.equal(api.documentElementStyleForTest().getPropertyValue('--lt-code-inline-bg'), '#fff1d6');
    assert.notEqual(api.activeEditorSchemeForTest().syntax.heading, api.activeEditorSchemeForTest().syntax.link);
    assert.notEqual(api.activeEditorSchemeForTest().syntax.inlineCode, api.activeEditorSchemeForTest().syntax.heading);
    assert.equal(api.editorThemeLabel(), 'GitHub Light editor scheme');
    api.setFileEditorThemeMode('dark');
    assert.equal(api.editorPreviewThemeStateForTest(), 'dark');
    api.cycleEditorThemeMode();
    assert.equal(api.editorPreviewThemeStateForTest(), 'light', 'theme toggle moves dark preview to light preview');
    assert.equal(api.fileEditorPreviewDisplayModeForTest(), 'theme');
    api.cycleEditorThemeMode();
    assert.equal(api.editorPreviewThemeStateForTest(), 'vanilla', 'theme toggle moves light preview to vanilla preview');
    assert.equal(api.fileEditorPreviewDisplayModeForTest(), 'vanilla');
    assert.equal(api.editorThemeLabel(), 'Vanilla preview');
    api.cycleEditorThemeMode();
    assert.equal(api.editorPreviewThemeStateForTest(), 'dark', 'theme toggle moves vanilla preview back to dark preview');
    assert.equal(api.fileEditorPreviewDisplayModeForTest(), 'theme');
    assert.equal(api.fileEditorThemeModeForTest(), 'dark', 'the two-state toggle restores the dark editor scheme');
    api.setFileEditorThemeMode('dark');
    api.cycleEditorThemeMode({includeVanilla: false});
    assert.equal(api.editorPreviewThemeStateForTest(), 'light', 'edit/diff theme toggle moves dark to light');
    assert.equal(api.fileEditorPreviewDisplayModeForTest(), 'theme');
    api.cycleEditorThemeMode({includeVanilla: false});
    assert.equal(api.editorPreviewThemeStateForTest(), 'dark', 'edit/diff theme toggle moves light back to dark without vanilla');
    assert.equal(api.fileEditorPreviewDisplayModeForTest(), 'theme');
    api.setFileEditorThemeMode('yolomux-light');
    assert.equal(api.fileEditorThemeModeForTest(), 'yomux-light', 'legacy saved light scheme id maps to the YOmux Light default');
    assert.equal(api.storageValueForTest('yomux.fileEditorThemeMode.v1'), 'yomux-light', 'legacy saved light scheme id is rewritten with the canonical persisted value');
    assert.ok(api.bodyClassListForTest().contains('editor-scheme-yomux-light'), 'legacy saved light scheme id applies the canonical body class');
    assert.equal(api.bodyClassListForTest().contains('editor-scheme-yolomux-light'), false, 'legacy saved light scheme id does not retain the old body class');
    assert.equal(api.activeEditorSchemeForTest().bg, '#ffffff', 'YOmux Light uses a bright white editor background');
    assert.equal(api.activeEditorSchemeForTest().previewBg, '#ffffff', 'YOmux Light preview background is bright white');
    assert.equal(api.activeEditorSchemeForTest().syntax.comment, '#008000', 'YOmux Light uses Popular IDE-style green comments');
    assert.equal(api.activeEditorSchemeForTest().syntax.keyword, '#0000ff', 'YOmux Light uses Popular IDE-style blue language keywords');
    assert.equal(api.activeEditorSchemeForTest().syntax.control, '#af00db', 'YOmux Light uses Popular IDE-style magenta Rust control keywords');
    assert.equal(api.activeEditorSchemeForTest().syntax.function, '#267f2e', 'YOmux Light uses Popular IDE-style green function declarations');
    assert.equal(api.activeEditorSchemeForTest().syntax.type, '#008080', 'YOmux Light uses Popular IDE-style teal type declarations');
    assert.equal(api.activeEditorSchemeForTest().syntax.property, '#5f3b00', 'YOmux Light uses Popular IDE-style brown field and parameter names');
    api.setFileEditorPreviewDisplayMode('vanilla');
    assert.equal(api.fileEditorPreviewDisplayModeForTest(), 'vanilla', 'preview display mode can select the independent vanilla surface');
    api.setFileEditorThemeMode('github-light');
    assert.equal(api.fileEditorPreviewDisplayModeForTest(), 'theme', 'choosing a concrete editor theme exits vanilla preview mode');
    api.setFileEditorCursorStyleForTest('block');
    api.applyEditorCursorStyle();
    assert.ok(api.bodyClassListForTest().contains('editor-cursor-block'), 'block cursor style marks the body');
    api.setFileEditorCursorStyleForTest('line');
    api.applyEditorCursorStyle();
    assert.ok(api.bodyClassListForTest().contains('editor-cursor-line'), 'line cursor style marks the body');
    let focusedSearch = false;
    selection = null;
    search = {
      value: 'abc',
      focus(options) {
        focusedSearch = options?.preventScroll === true;
      },
      setSelectionRange(start, end) {
        selection = [start, end];
      },
    };
    assert.equal(api.focusPreferencesSearch({isConnected: true, querySelector: selector => selector === '[data-preferences-search]' ? search : null}), true);
    assert.equal(focusedSearch, true, 'Preferences search focus uses preventScroll');
    assert.deepStrictEqual(selection, [3, 3], 'Preferences search focus moves caret to the end');
    api.setPendingPreferencesRenderForTest(false);
    api.setPreferencesScrollActiveUntilForTest(Date.now() + 10000);
    api.renderPreferencesPanelsForTest();
    assert.equal(api.pendingPreferencesRenderForTest(), true, 'passive Preferences render is deferred while the user is scrolling');
    api.setPendingPreferencesRenderForTest(false);
    api.renderPreferencesPanelsForTest({force: true});
    assert.equal(api.pendingPreferencesRenderForTest(), false, 'forced Preferences render still runs during active scroll');
    const scrollNow = Date.now();
    api.setPreferencesScrollActiveUntilForTest(0);
    api.notePreferencesScrollActivityForTest(scrollNow);
    assert.ok(api.preferencesScrollActiveUntilForTest() >= scrollNow + 200, 'Preferences scroll activity creates a render-defer window');
    const hugeItem = {path: 'appearance.editor_font_size', label: 'Editor font size', help: 'Font size used by editor text.', suffix: 'px'};
    assert.equal(api.preferenceItemMatches(hugeItem, 'huge'), true, 'size aliases match font settings');
    const popupItem = {path: 'performance.tab_popover_show_delay_ms', label: 'Tab detail hover delay', help: 'Initial delay before details open.', suffix: 'ms'};
    assert.equal(api.preferenceItemMatches(popupItem, 'tooltip'), true, 'tooltip aliases match popover settings');
    assert.equal(api.preferenceSectionMatches({title: 'Notifications', items: []}, 'alerts'), true, 'section search uses aliases');

    const panelForPopover = {
      getBoundingClientRect() {
        return {left: 10, right: 500, top: 0, bottom: 500, width: 490, height: 500};
      },
    };
    popoverForPosition = new TestElement('positioned-tab-popover');
    popoverForPosition.rect = {left: 0, right: 520, top: 0, bottom: 300, width: 520, height: 300};
    api.positionPaneTabPopover({
      getBoundingClientRect() {
        return {left: 34, right: 274, top: 40, bottom: 68, width: 240, height: 28};
      },
      querySelector(selector) {
        assert.equal(selector, ':scope > .session-popover');
        return popoverForPosition;
      },
      closest(selector) {
        assert.equal(selector, '.panel');
        return panelForPopover;
      },
    });
    popoverStyle = api.documentElementStyleForTest();
    const popoverLeft = Number.parseInt(popoverStyle.getPropertyValue('--pane-tab-popover-left'), 10);
    assert.equal(popoverLeft, 10);
    assert.equal(popoverForPosition.style.left, '10px', 'session tab popovers align to the owning pane gutter instead of the narrow tab label');
    assert.equal(popoverForPosition.style.top, '71px', 'tab popovers carry replayable inline top instead of relying only on document CSS variables');
    assert.equal(popoverForPosition.style.width, '520px', 'session tab popovers may use a small amount beyond the owning pane when content needs it');
    assert.equal(popoverForPosition.style.maxWidth, '520px', 'the bounded session width remains the replayable inline maximum');
    assert.equal(popoverForPosition.style.height, '300px', 'tab popovers carry inline height so detached clients do not recompute wrapped popover height');
    assert.equal(popoverStyle.getPropertyValue('--pane-tab-popover-width'), '');
    assert.ok(popoverLeft + popoverForPosition.getBoundingClientRect().width <= 1200);
    assert.ok(Number.parseInt(popoverForPosition.style.width, 10) > panelForPopover.getBoundingClientRect().width);
    assert.ok(Number.parseInt(popoverForPosition.style.width, 10) <= panelForPopover.getBoundingClientRect().width + 64);
    filePopover = new TestElement('file-popover');
    filePopover.classList.add('file-popover');
    filePopover.rect = {left: 0, right: 340, top: 0, bottom: 220, width: 340, height: 220};
    api.positionPaneTabPopover({
      getBoundingClientRect() { return {left: 34, right: 274, top: 40, bottom: 68, width: 240, height: 28}; },
      querySelector() { return filePopover; },
      closest() { return panelForPopover; },
    }, filePopover);
  });

  test('cross-surface host state 15: #45: a needs-input popover near the top-right whose live width measures 0 (pre-paint)...', () => {
    assert.equal(filePopover.style.width, '340px', 'file preview popovers retain their measured content width');
    assert.equal(filePopover.style.maxWidth, '', 'file preview popovers retain their CSS maximum instead of the session inline cap');
    api.positionPaneTabPopover({
      getBoundingClientRect() {
        return {left: 1080, right: 1160, top: 40, bottom: 68, width: 80, height: 28};
      },
      querySelector() {
        return popoverForPosition;
      },
    });
    const clampedPopoverLeft = Number.parseInt(popoverStyle.getPropertyValue('--pane-tab-popover-left'), 10);
    assert.ok(clampedPopoverLeft + popoverForPosition.getBoundingClientRect().width <= 1200);
    assert.equal(popoverForPosition.style.left, `${clampedPopoverLeft}px`, 'clamped tab popover inline left matches the document CSS variable used by the live host');
    // #45: a needs-input popover near the top-right whose live width measures 0 (pre-paint) must still
    // clamp fully on-screen for its real rendered width — using the popover inline-size fallback, NOT the
    // tiny tab width (which let a wide popover overflow/clip off the right edge).
    const zeroWidthPopover = {getBoundingClientRect() { return {left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0}; }};
    api.positionPaneTabPopover({
      getBoundingClientRect() { return {left: 1080, right: 1160, top: 40, bottom: 68, width: 80, height: 28}; },
      querySelector() { return zeroWidthPopover; },
    });
    const zeroWidthLeft = Number.parseInt(popoverStyle.getPropertyValue('--pane-tab-popover-left'), 10);
    assert.ok(zeroWidthLeft + 520 <= 1200, '#45: an unmeasured generic popover still clamps on-screen for its fallback width');
    const viewportClamp = api.clampToViewport(1190, 790, 100, 100, {edgeGap: 8});
    assert.equal(viewportClamp.left, 1092);
    assert.equal(viewportClamp.top, 692);
    assert.deepEqual(canonical(api.appViewport()), {width: 1200, height: 800, w: 1200, h: 800}, 'M0: appViewport is the native browser viewport in normal mode');
    api.setNativeViewportForTest({width: 1024, height: 768, visualHeight: 488, scale: 1});
    assert.equal(api.syncNativeAppViewportForTest({force: true}), true, 'an unzoomed visual viewport reduction updates normal-mode app geometry');
    assert.deepEqual(canonical(api.appViewport()), {width: 1024, height: 488, w: 1024, h: 488}, 'keyboard geometry keeps layout width but adopts usable visual height');
    assert.equal(api.appRootForTest().style.getPropertyValue('--app-root-width'), '', 'normal-mode keyboard sizing never treats visual viewport width as responsive layout width');
    assert.equal(api.appRootForTest().style.getPropertyValue('--app-root-height'), '488px', 'normal-mode keyboard sizing publishes one shared app-root height');
    api.setNativeViewportForTest({width: 1024, height: 740, visualHeight: 768, scale: 1});
    api.syncNativeAppViewportForTest({force: true});
    assert.deepEqual(canonical(api.appViewport()), {width: 1024, height: 768, w: 1024, h: 768}, 'an unzoomed taller visual viewport repairs stale-short iPad Safari innerHeight so the app reaches the visible bottom edge');
    assert.equal(api.appRootForTest().style.getPropertyValue('--app-root-height'), '768px', 'the repaired Safari height remains the one published to the app root');
    api.setNativeViewportForTest({width: 1024, height: 768, visualHeight: 768, scale: 1});
    api.syncNativeAppViewportForTest({force: true});
    assert.equal(api.appRootForTest().style.getPropertyValue('--app-root-height'), '768px', 'visual viewport recovery restores the current measured layout height instead of Safari CSS 100vh');
    api.setNativeViewportForTest({width: 1024, height: 768, visualHeight: 488, scale: 1.25});
    api.syncNativeAppViewportForTest({force: true});
    assert.deepEqual(canonical(api.appViewport()), {width: 1024, height: 768, w: 1024, h: 768}, 'pinch scale does not impersonate a keyboard or change responsive app geometry');
    api.setNativeViewportForTest({width: 1200, height: 800, visualHeight: null});
    api.syncNativeAppViewportForTest({force: true});
    const coreSource = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    assert.ok(coreSource.includes("const APP_VIEWPORT_CHANGE_EVENT = 'yomux:app-viewport-change'"), 'one shared event owns downstream normal-mode viewport work');
    assert.ok(/function nativeUsableViewportHeight\([\s\S]*visualViewport\.scale[\s\S]*viewport\.height - visualHeight > KEYBOARD_MIN_REDUCTION_PX/.test(coreSource), 'visual viewport contributes only unzoomed usable height (large-reduction threshold)');
    assert.ok(/function installNativeAppViewportOwner\([\s\S]*visualViewport\?\.addEventListener\?\.\('resize'[\s\S]*visualViewport\?\.addEventListener\?\.\('scroll'[\s\S]*document\.addEventListener\('visibilitychange'[\s\S]*window\.addEventListener\('pageshow'/.test(coreSource), 'one owner remeasures visual-viewport geometry when a backgrounded tab returns');
    const diagnosticsApi = loadYomux('?debug=1', ['1']);
    diagnosticsApi.setNativeViewportForTest({width: 1366, height: 1024, visualHeight: 944, scale: 1});
    diagnostics = diagnosticsApi.viewportDiagnosticsSnapshotForTest();
    assert.deepEqual(canonical(diagnostics.layout), {width: 1366, height: 1024, w: 1366, h: 1024}, 'viewport diagnostics retain raw layout geometry');
    assert.deepEqual(canonical(diagnostics.visual), {width: 0, height: 944, top: 0, left: 0, scale: 1}, 'viewport diagnostics retain raw Safari visual geometry');
    assert.equal(diagnostics.reduction, 80, 'viewport diagnostics expose the toolbar-sized reduction instead of hiding it behind the keyboard classifier');
    assert.equal(diagnostics.keyboardCandidate, false, 'viewport diagnostics distinguish the toolbar-sized reduction from a keyboard candidate');
    assert.ok(diagnosticsApi.viewportDiagnosticsTextForTest(diagnostics).includes('delta 80px · keyboard no (>140px)'), 'the temporary iPad overlay states the exact threshold decision');
    const mobileApi = loadYomux('', ['old', 'recent', 'newest', 'older', 'created'], 'http:', 'iPhone', 'admin', {
      coarsePointer: true,
      viewport: {width: 390, height: 844},
      bootstrapOverrides: {recentSessions: ['newest', 'recent', 'old', 'older']},
    });
    assert.equal(mobileApi.mobileSinglePaneModeForTest(), true, 'a coarse-pointer phone viewport enables the mobile single-pane policy');
    assert.equal(mobileApi.phoneLikeMobileViewportForTest({width: 1366, height: 885}), false, 'the reported iPad Safari viewport stays out of the phone-only policy');
    assert.deepEqual(canonical(mobileApi.layoutSlotsForTest()), {
      __tree: {slot: 'left'},
      left: {active: 'newest', tabs: ['newest', 'recent', 'old']},
    }, 'fresh mobile boot opens up to three server-ranked recent tmux sessions in one pane, without Finder/Differ/Tabber');
    const launchedMobileSlots = mobileApi.emptyLayoutSlots();
    launchedMobileSlots[mobileApi.layoutTreeKey] = mobileApi.leafNode('left');
    launchedMobileSlots.left = mobileApi.paneStateWithTabs(['newest', 'recent', 'created'], 'created');
    assert.deepEqual(canonical(mobileApi.mobileSinglePaneLayoutSlotsForTest(launchedMobileSlots, {focusSession: 'created'})), {
      __tree: {slot: 'left'},
      left: {active: 'created', tabs: ['created', 'newest', 'recent']},
    }, 'a newly launched phone tab takes the three-tab budget and becomes active instead of being discarded behind older tabs');
    assert.deepEqual(mobileApi.availableLayoutModesForTest(), ['single'], 'mobile exposes no multi-pane layout mode');
    mobileApi.applyLayoutMode('grid');
    assert.equal(mobileApi.layoutSlotKeys(mobileApi.layoutSlotsForTest()).length, 1, 'direct layout-mode requests cannot recreate a mobile split');
    assert.equal(mobileApi.dropIntentAllowsSession('old', {targetSlot: 'left', zone: 'right'}), false, 'mobile edge drops cannot create a split');
    assert.equal(mobileApi.dropIntentAllowsSession('old', {targetSlot: 'left', zone: 'middle'}), true, 'mobile middle drops remain ordinary tab moves');
    const mobileViewMenu = mobileApi.appMenuTree().find(menu => menu.id === 'view');
    const mobileLayoutMenu = mobileViewMenu.items.find(item => item.type === 'submenu' && item.label === mobileApi.t('menu.view.layout'));
    assert.ok(mobileLayoutMenu, 'mobile keeps View > Layout visible so the one-column policy is explained rather than silently hiding split controls');
    assert.ok(mobileLayoutMenu.items.every(item => item.disabled === true && item.detail === mobileApi.t('menu.view.layout.narrow.detail')), 'mobile disables every layout command with the shared localized width hint');
    const mobileRestoredApi = loadYomux(
      '?sessions=old,recent,newest&layout=row@50(left,right)&tabs=left:old,recent;right:newest*',
      ['old', 'recent', 'newest'],
      'http:',
      'iPhone',
      'admin',
      {coarsePointer: true, viewport: {width: 390, height: 844}},
    );
    assert.deepEqual(canonical(mobileRestoredApi.layoutSlotsForTest()), {
      __tree: {slot: 'left'},
      left: {active: 'newest', tabs: ['old', 'recent', 'newest']},
    }, 'a desktop URL collapses through the shared phone owner without losing its restored active tab');
    const desktopRestoredApi = loadYomux(
      '?sessions=old,recent,newest&layout=row@50(left,right)&tabs=left:old,recent;right:newest*',
      ['old', 'recent', 'newest'],
      'http:',
      'Linux x86_64',
      'admin',
      {coarsePointer: false, viewport: {width: 1440, height: 900}},
    );
    assert.deepEqual(canonical(desktopRestoredApi.layoutSlotsForTest()), {
      __tree: {split: 'row', pct: 50, children: [{slot: 'left'}, {slot: 'right'}]},
      left: {active: 'old', tabs: ['old', 'recent']},
      right: {active: 'newest', tabs: ['newest']},
    }, 'the responsive owner leaves the same restored URL split intact on a desktop viewport');
    assert.ok(/function dispatchTouchContextMenu[\s\S]*function installTouchContextMenuOwner\([\s\S]*pointerType !== 'touch'[\s\S]*TOUCH_CONTEXT_MENU_DELAY_MS/.test(coreSource), 'a stationary touch routes through the existing custom context-menu handlers without duplicating their menus');
    assert.ok(coreSource.includes('event.yomuxTouchLongPress = true'), 'a bridged long press is marked for editor selection ownership');
    const baseCss = fs.readFileSync('static_src/css/yomux/00_tokens_base.css', 'utf8');
    assert.ok(/@media \(pointer: coarse\)\s*\{[\s\S]*--pane-resizer-hit-inset:\s*20px[\s\S]*:where\(input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\), textarea, select, \[contenteditable="true"\], \.xterm \.xterm-helper-textarea\)\s*\{\s*font-size:\s*var\(--touch-editable-font-size\)/.test(baseCss), 'coarse-pointer editable controls and xterm focus input share the 16px Safari zoom guard');
    const paneCss = fs.readFileSync('static_src/css/yomux/40_layout_panes_tabs.css', 'utf8');
    assert.ok(/--pane-resizer-hit-inset:\s*5px[\s\S]*--pane-resizer-touch-grip-length:\s*30px[\s\S]*--pane-resizer-touch-grip-thickness:\s*4px/.test(baseCss), 'touch resize uses shared hit-zone and centered-grip tokens');
    assert.ok(/\.dv-horizontal[^\{]*::after,\s*\.resizer-row::after\s*\{[\s\S]*?top:\s*50%;[\s\S]*?inset-inline:\s*calc\(-1 \* var\(--pane-resizer-hit-inset\)\);[\s\S]*?block-size:\s*var\(--pane-resizer-touch-handle-size\);[\s\S]*?transform:\s*translateY\(-50%\)/.test(paneCss), 'coarse horizontal dividers limit touch resizing to the centered 44px handle');
    assert.ok(/\.dv-vertical[^\{]*::after,\s*\.resizer-column::after\s*\{[\s\S]*?left:\s*50%;[\s\S]*?inset-block:\s*calc\(-1 \* var\(--pane-resizer-hit-inset\)\);[\s\S]*?inline-size:\s*var\(--pane-resizer-touch-handle-size\);[\s\S]*?transform:\s*translateX\(-50%\)/.test(paneCss), 'coarse vertical dividers limit touch resizing to the centered 44px handle');
    assert.ok(/\.dv-horizontal[^\{]*::before,\s*\.resizer-row::before\s*\{[\s\S]*?top:\s*calc\(50% - \(var\(--pane-resizer-touch-grip-length\) \/ 2\)\);[\s\S]*?left:\s*calc\(50% - \(var\(--pane-resizer-touch-grip-thickness\) \/ 2\)\)/.test(paneCss), 'coarse horizontal dividers show a centered shared grip');
    assert.ok(/\.dv-vertical[^\{]*::before,\s*\.resizer-column::before\s*\{[\s\S]*?left:\s*calc\(50% - \(var\(--pane-resizer-touch-grip-length\) \/ 2\)\);[\s\S]*?top:\s*calc\(50% - \(var\(--pane-resizer-touch-grip-thickness\) \/ 2\)\)/.test(paneCss), 'coarse vertical dividers show a centered shared grip');
    assert.deepEqual(canonical(api.setAppViewportOverrideForTest({w: 1440, h: 900})), {width: 1440, height: 900, w: 1440, h: 900}, 'M0: appViewport can be pinned to a host viewport shape');
    assert.equal(api.effectiveViewportWidthForTest({width: 0}), 1200, 'MV-7: missing viewport widths use one shared desktop fallback');
    assert.equal(api.effectiveViewportWidthForTest({width: 240}), 320, 'MV-7: viewport widths share the same minimum floor');
    const uiSource = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(/function effectiveViewportWidth\(/.test(uiSource), 'MV-7: effective viewport width is owned by one helper');
    assert.ok(/function positionDiffRefPopover[\s\S]*const viewportWidth = effectiveViewportWidth\(viewport\)/.test(uiSource), 'MV-7: diff-ref popover routes viewport width through the shared helper');
    assert.equal(/Math\.max\(320,\s*(?:Number\()?viewport\.width/.test(uiSource), false, 'MV-7: raw viewport width floors stay out of feature code');
    api.setAppViewportOverrideForTest(null);
    const hoverAnchor = new TestElement('hover-anchor');
    const hoverPopover = new TestElement('hover-popover');
    hoverAnchor.appendChild(hoverPopover);
    let hoverOpens = 0;
    let hoverCloses = 0;
    const hoverController = api.createHoverPopoverForTest({
      anchor: hoverAnchor,
      popover: hoverPopover,
      showDelay: 0,
      hideDelay: 0,
      onOpen: () => { hoverOpens += 1; },
      onClose: () => { hoverCloses += 1; },
    });
    hoverController.openNow();
    assert.equal(hoverOpens, 1, 'hover popover openNow calls its onOpen handler once');
    assert.ok(hoverAnchor.classList.contains('popover-open'));
    hoverController.closeNow();
    assert.equal(hoverCloses, 1, 'hover popover closeNow calls its onClose handler once');
    assert.equal(hoverAnchor.classList.contains('popover-open'), false, 'hover popover closeNow removes the state class');
    const staleAnchor = new TestElement('stale-anchor');
    const stalePopover = new TestElement('stale-popover');
    staleAnchor.appendChild(stalePopover);
    let staleOpens = 0;
    const staleController = api.createHoverPopoverForTest({
      anchor: staleAnchor,
      popover: stalePopover,
      showDelay: 0,
      hideDelay: 0,
      onOpen: () => { staleOpens += 1; },
    });
    staleAnchor.hovered = false;
    staleController.openNow({type: 'pointerenter'});
    assert.equal(staleOpens, 0, 'stale delayed hover opens are suppressed after the pointer leaves');
    staleAnchor.hovered = true;
    staleController.openNow({type: 'pointerenter'});
    assert.equal(staleOpens, 1, 'active hover opens still work');
    const appMenuAnchor = new TestElement('app-menu-anchor');
    appMenuAnchor.rect = {left: 900, right: 980, top: 0, bottom: 28, width: 80, height: 28};
    const appMenuWrapper = new TestElement('app-menu-wrapper');
    appMenuWrapper.querySelector = selector => {
      assert.equal(selector, ':scope > .app-menu-button, :scope > .app-menu-command');
      return appMenuAnchor;
    };
    const appMenuPopover = new TestElement('app-menu-popover');
    appMenuPopover.parentElement = appMenuWrapper;
    appMenuPopover.rect = {left: 900, right: 1380, top: 28, bottom: 400, width: 480, height: 372};
    api.fitAppMenuPopover(appMenuPopover);
    assert.equal(appMenuPopover.style.getPropertyValue('--app-menu-fit-width'), `${appMenuPopover.rect.width}px`, 'app menu fit width uses the measured popover width');
    assert.equal(appMenuPopover.style.getPropertyValue('--app-menu-fit-offset'), '-180px', 'app menu fit offset keeps the popover inside the viewport');
  });

  test('cross-surface host state 16: C14: the menu-width measurer must un-clip the command label + detail spans (they were...', () => {
    // C14: the menu-width measurer must un-clip the command label + detail spans (they were omitted, so the
    // menu measured to the LABELS and the longer detail sub-lines ellipsized with "…").
    const appMenuMeasureSrc = fs.readFileSync('static/yomux.js', 'utf8');
    const measureBody = appMenuMeasureSrc.slice(appMenuMeasureSrc.indexOf('function measureAppMenuContentWidth('), appMenuMeasureSrc.indexOf('function fitAppMenuPopover('));
    assert.ok(measureBody.includes(".app-menu-label'"), 'C14: the measurer neutralizes .app-menu-label truncation');
    assert.ok(measureBody.includes(".app-menu-detail'"), 'C14: the measurer neutralizes .app-menu-detail truncation');
    assert.ok(measureBody.includes("clone.classList?.contains('app-submenu-popover')"), 'C14: a standalone submenu clone is forced visible for measurement');
    assert.ok(measureBody.includes("querySelectorAll('.app-submenu-popover')"), 'C14: nested submenu widths are included in parent menu measurement');
    assert.ok(appMenuMeasureSrc.includes('_appMenuFontsRefit'), 'C14: a one-time fonts.ready re-fit corrects a cold first measurement');
    const topbarMenuCss = fs.readFileSync('static/yomux.css', 'utf8');
    assert.ok(/\.app-submenu-popover\s*\{[\s\S]*?max-width:\s*calc\(100% - var\(--app-submenu-inline-offset\)\)/.test(topbarMenuCss), 'C14: nested submenus clamp to the parent menu instead of clipping under overflow');
    assert.ok(/\.app-menu-detail\s*\{[\s\S]*?max-width:\s*min\(58ch/.test(topbarMenuCss), 'C14: app menu detail rows get enough width before ellipsizing');
    const tabMenuCommand = api.menuTabCommand('1', {detail: 'Minimized'});
    assert.equal(tabMenuCommand.title, undefined);
    assert.equal(tabMenuCommand.detail, '');
    assert.equal(tabMenuCommand.ariaLabel, '1 - Minimized');
    assert.equal(tabMenuCommand.html.includes(' title='), false);
    const appMenuButton = api.createAppMenuCommand({label: 'Rename session', detail: 'Focus a tmux session first'});
    assert.equal(appMenuButton.title, undefined);
    assert.equal(appMenuButton.hasAttribute('title'), false);
    assert.equal(appMenuButton.getAttribute('aria-label'), 'Rename session - Focus a tmux session first');
    const checkedAppMenuButton = api.createAppMenuCommand({label: 'Hide tab metadata', checked: true});
    assert.equal(checkedAppMenuButton.className.includes('has-check'), false);
    assert.equal(checkedAppMenuButton.innerHTML.includes('>*<'), false);
    assert.equal(checkedAppMenuButton.dataset.checked, 'true');
    const appMenuIconButton = api.createAppMenuCommand({label: '+ Codex', iconHtml: '<span title="Codex">C</span>'});
    assert.equal(appMenuIconButton.innerHTML.includes('title='), false);
    const noMinimizedSlots = api.emptyLayoutSlots();
    noMinimizedSlots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 22);
    noMinimizedSlots.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    noMinimizedSlots.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(noMinimizedSlots);
    const launchFileMenu = api.appMenuTree().find(menu => menu.id === 'file');
    const tabMenu = api.appMenuTree().find(menu => menu.id === 'tabs');
    menuLabels = item => item.type === 'command-pair'
      ? [item.primary.label, item.secondary.label]
      : (item.type === 'command-row' ? [item.label, ...item.items.map(command => command.label)] : [item.label]);
    const launchFileMenuLabels = launchFileMenu.items.flatMap(menuLabels).filter(Boolean);
    const tabMenuLabels = tabMenu.items.flatMap(menuLabels).filter(Boolean);
    assert.equal(api.menuTabCommand('1').html.includes('Loading...'), false, 'a fresh terminal tab omits unavailable transcript metadata instead of implying its interactive terminal is still loading');
    const claudeLaunchPair = launchFileMenu.items.find(item => item.type === 'command-pair' && item.primary.label === 'new Claude');
    const codexLaunchPair = launchFileMenu.items.find(item => item.type === 'command-pair' && item.primary.label === 'new Codex');
    assert.ok(launchFileMenuLabels.includes('new Claude'), 'File menu owns new Claude');
    assert.equal(claudeLaunchPair.secondary.label, 'new Claude (dangerously auto approve)', 'Claude presents normal and deliberately dangerous launches on one compact row');
    assert.equal(claudeLaunchPair.secondary.title, '+ --dangerously-skip-permissions', 'the dangerous-auto-approve action retains the exact Claude bypass flag as its tooltip');
    assert.ok(launchFileMenuLabels.includes('new Codex'), 'File menu owns new Codex');
    assert.equal(codexLaunchPair.secondary.label, 'new Codex (dangerously auto approve)', 'Codex uses the concise dangerous-auto-approve action label');
    assert.ok(codexLaunchPair.secondary.title.startsWith('+ --dangerously-bypass-approvals-and-sandbox'), 'the dangerous Codex action retains its bypass flags as its tooltip');
    const shellLaunchRow = launchFileMenu.items.find(item => item.type === 'command-row' && item.label === 'Shell:');
    assert.equal(shellLaunchRow.className, 'app-menu-command-row app-menu-command-row--shells', 'explicit shell commands use the shared compact shell-row layout');
    assert.equal(shellLaunchRow.separator, false, 'Shell choices omit visual separators to avoid wasting menu width');
    assert.deepEqual(shellLaunchRow.items.map(item => item.label), ['bash', 'tsh', 'zsh'], 'Shell commands are explicit and alphabetically sorted');
    assert.ok(shellLaunchRow.iconHtml.includes('app-menu-ui-icon-shell'), 'Shell uses the shared shell icon as a non-clickable row label');
    const normalServerApi = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {dangerouslyYolo: false});
    const normalServerFile = normalServerApi.appMenuTree().find(menu => menu.id === 'file');
    for (const agent of ['Claude', 'Codex']) {
      const pair = normalServerFile.items.find(item => item.type === 'command-pair' && item.primary.label === `new ${agent}`);
      assert.ok(pair, 'every server exposes both permission modes for each installed agent');
      assert.equal(pair.secondary.label, `new ${agent} (dangerously auto approve)`);
    }
    assert.equal(tabMenuLabels.includes('Active'), false);
    assert.equal(tabMenuLabels.includes('Inactive'), false);
    assert.equal(tabMenuLabels.includes('Minimized'), false);
    assert.equal(tabMenuLabels.some(label => label.startsWith('No ')), false);
    assert.equal(tabMenu.items.filter(item => item.type === 'separator').length, 1, 'Tabs menu separators only split populated tmux and YOmux tab groups');
    // Tabs has one fixed navigator order: all tmux sessions naturally sorted first, followed by
    // the YOmux/file tabs in label order. Status or a prior stored preference cannot reshuffle it.
    assert.deepEqual(api.sortTabItemsForMenu(['2', api.prefsItemId, '1', api.finderItemId]), ['1', '2', api.finderItemId, api.prefsItemId], 'Tabs puts naturally sorted tmux sessions before sorted YOmux tabs');
    const sortViewMenu = api.appMenuTree().find(menu => menu.id === 'view');
    const sortSubmenu = sortViewMenu.items.find(item => item.type === 'submenu' && item.label === api.t('menu.view.sortTabs'));
    assert.equal(sortSubmenu, undefined, 'Tabs has one deterministic order, so View does not expose conflicting sort modes');
    const layoutSubmenu = sortViewMenu.items.find(item => item.type === 'submenu' && item.label === api.t('menu.view.layout'));
    assert.ok(layoutSubmenu, 'View menu has a Layout submenu');
    assert.deepEqual(layoutSubmenu.items.map(item => item.label), api.layoutModeValues.map(mode => api.t(`menu.view.layout.${mode}`)), 'View layout options match the shared layout modes');
    assert.equal(layoutSubmenu.items.some(item => item.disabled), false, 'Every View layout option is implemented');
    menus = api.appMenuTree();
    assert.equal(menus.map(menu => menu.label).join(','), 'File,View,tmux,Tabs,Help');
    assert.ok(menus.find(menu => menu.id === 'file').items.some(item => item.label === 'YO!Share'));
    assert.equal(menus.some(menu => menu.id === 'yolo'), false);
    const aboutHelpMenu = menus.find(menu => menu.id === 'help');
    assert.equal(aboutHelpMenu.items.some(item => item.type === 'submenu' && item.label === 'About'), false, 'Help menu no longer nests About as a submenu');
    const aboutCommand = aboutHelpMenu.items[aboutHelpMenu.items.length - 1];
    assert.equal(aboutCommand.type, 'command', 'Help menu ends with an About command');
    assert.equal(aboutCommand.label, 'About', 'About stays at the bottom of Help');
    assert.equal(aboutCommand.action, api.showAboutModal, 'About command opens the modal');
    assert.ok(api.aboutBrandHtml().includes('about-brand-mark'), 'About brand includes the highlighted first glyph');
    assert.ok(api.aboutBrandHtml().includes('about-brand-second'), 'About brand includes the second wordmark glyph');
    assert.ok(api.aboutBrandHtml().includes('about-brand-x'), 'About brand includes the large x segment');
    api.showAboutModal();
    assert.ok(api.modalClassForTest().includes('open'), 'About opens the shared modal');
    assert.ok(api.modalClassForTest().includes('about-open'), 'About modal gets its compact layout class');
    assert.equal(api.modalTitleForTest(), api.t('menu.help.about'), 'About modal title is localized');
    assert.ok(api.modalBodyHtmlForTest().includes('about-brand-row'), 'About modal renders the large YOmux mark');
    assert.ok(api.modalBodyHtmlForTest().includes(`<dt>${api.t('menu.help.about.datetime')}</dt>`), 'About modal contains localized date metadata');
    assert.ok(api.modalBodyHtmlForTest().includes('<dt>SHA</dt>'), 'About modal contains SHA metadata');
    assert.ok(api.modalBodyHtmlForTest().includes(`<dt>${api.t('menu.help.about.version')}</dt>`), 'About modal contains localized version metadata');
    assert.ok(api.modalBodyHtmlForTest().includes('Keiven Chang'), 'About modal contains Keiven Chang');
    assert.ok(api.modalBodyHtmlForTest().includes('https://www.linkedin.com/in/keiven/'), 'Keiven Chang entry links to LinkedIn');
    assert.ok(fs.readFileSync('static/yomux.js', 'utf8').includes('https://www.linkedin.com/in/keiven/'), 'About LinkedIn URL is bundled');
    assert.ok(api.modalBodyHtmlForTest().includes('https://github.com/keivenchang/yomux'), 'DOIT.60: About modal links to the project GitHub repo');
    assert.ok(api.modalBodyHtmlForTest().includes('about-github'), 'DOIT.60: the GitHub link carries the about-github class');
    assert.ok(api.modalBodyHtmlForTest().includes(`>${api.t('menu.help.about.github')}</a>`), 'DOIT.60: the GitHub link uses the localized label');
    assert.ok(api.modalBodyHtmlForTest().includes('<span> - </span><a class="about-author about-github"'), 'About author and GitHub links render on one line');
    assert.equal(api.modalBodyHtmlForTest().includes('(to YOmux)'), false, 'About GitHub link no longer carries the old inline target suffix');
    assert.ok(api.modalBodyHtmlForTest().includes('https://polyformproject.org/licenses/noncommercial/1.0.0'), 'About modal links to the PolyForm Noncommercial license');
    assert.ok(api.modalBodyHtmlForTest().includes(`>${api.t('menu.help.about.license')}</a>`), 'About modal renders the localized license label');
    assert.ok(preferencesCss.includes('.modal.about-open .modal-dialog'), 'About modal has compact modal chrome through the shared dialog shell');
    assert.ok(/\.modal\s*\{[\s\S]*?z-index:\s*var\(--z-file-conflict-dialog\)/.test(preferencesCss), 'shared app modal sits above pane resizers, menus, and other pane-local overlays');
    assert.ok(/\.app-modal-overlay\s*\{[\s\S]*?position:\s*fixed[\s\S]*?inset:\s*0[\s\S]*?background:\s*var\(--app-modal-backdrop-bg\)/.test(preferencesCss), 'modal overlays share one dimmed full-viewport parent behavior');
    assert.ok(/\.modal\s*\{[\s\S]*?align-items:\s*center[\s\S]*?justify-items:\s*center[\s\S]*?padding:\s*var\(--popover-edge-gap\)/.test(preferencesCss), 'shared app modal centers dialogs in the viewport instead of top-anchoring them');
    assert.ok(/--app-modal-border-width:\s*max\(2px,\s*var\(--pane-split-gap\)\)/.test(preferencesCss), 'modal dialog borders use the shared pane-spacing-width token with a visible floor');
    assert.ok(/--app-modal-border-color:\s*color-mix\(in srgb,\s*var\(--pane-tab-panel-ring\) var\(--pane-active-ring-opacity\),\s*transparent\)/.test(preferencesCss), 'modal dialog borders use the same active pane ring color and opacity');
    assert.ok(/\.modal-dialog\s*\{[\s\S]*?border:\s*var\(--app-modal-border-width\) solid var\(--app-modal-border-color\)/.test(preferencesCss), 'shared app modal dialog uses the active-pane border token');
    assert.ok(/\.command-palette-dialog\s*\{[\s\S]*?border:\s*var\(--app-modal-border-width\) solid var\(--app-modal-border-color\)/.test(preferencesCss), 'command palette dialog uses the active-pane border token');
    assert.ok(/\.keyboard-shortcuts-dialog\s*\{[\s\S]*?border:\s*var\(--app-modal-border-width\) solid var\(--app-modal-border-color\)/.test(preferencesCss), 'keyboard shortcuts dialog uses the active-pane border token');
    assert.ok(/\.file-editor-dialog\s*\{[\s\S]*?border:\s*var\(--app-modal-border-width\) solid var\(--app-modal-border-color\)/.test(preferencesCss), 'file editor dialog uses the active-pane border token');
    assert.ok(/\.session-rename-dialog\s*\{[\s\S]*?border:\s*var\(--app-modal-border-width\) solid var\(--app-modal-border-color\)/.test(preferencesCss), 'rename dialog uses the active-pane border token');
    assert.ok(preferencesCss.includes('.about-brand-row'), 'About modal has a large brand row style');
    assert.equal(/\.about-brand-mark\s*\{[^}]*animation:\s*yolo-marker-rotate/.test(preferencesCss), false, 'About mark stays static');
    assert.ok(/\.about-brand-mark\s*\{[\s\S]*background:\s*var\(--pane-tab-yolo-bg\)/.test(preferencesCss), 'About mark follows the active theme color');
    assert.ok(/\.about-brand-second\s*\{[\s\S]*color:\s*var\(--brand-green\)/.test(preferencesCss), 'About second glyph stays brand green regardless of active color');
    const brandCss = fs.readFileSync('static/brand.css', 'utf8');
    assert.ok(/--brand-mark-bg:\s*var\(--active-control-bg,\s*var\(--brand-primary-green\)\)/.test(brandCss), 'topbar mark follows the active color with green fallback');
    assert.ok(/\.brand-title \.brand-mark\s*\{[\s\S]*background:\s*var\(--brand-mark-bg\)/.test(brandCss), 'topbar mark background uses the active-color brand token');
    assert.ok(/--brand-primary-green:\s*var\(--brand-green,\s*#76b900\)/.test(brandCss), 'topbar YOmux LO stays brand green regardless of active color');
    assert.equal(/--brand-primary-green:\s*var\(--active-control-bg/.test(brandCss), false, 'topbar YOmux LO is not routed through the active color preference');
    const shellHtml = fs.readFileSync('cmd/yomux-go/pages/home.gohtml', 'utf8');
    assert.ok(shellHtml.includes('<section id="modal" class="modal app-modal-overlay">'), 'HTML shell routes About and transcript through the shared modal overlay parent');
    assert.ok(shellHtml.includes('<div class="modal-dialog">'), 'HTML shell gives the shared app modal a bounded dialog child');
    assert.ok(/<button id="closeModal"[^>]*>X<\/button>/.test(shellHtml) && shellHtml.includes('{{t "common.close"}}'), 'HTML shell renders the modal close button as X with localized title and aria-label');
  });

  test('cross-surface host state 17: File/View/Tabs/Help menu labels localize; tmux (a tool name) stays as-is', () => {
    api.setClientSettingsPatchForTest({general: {enable_experimental_features: true}});
    menus = api.appMenuTree();
    // File/View/Tabs/Help menu labels localize; tmux (a tool name) stays as-is.
    const zhHantMenu = JSON.parse(fs.readFileSync('static/locales/zh-Hant.json', 'utf8'));
    api.i18nSetCatalogForTest('zh-Hant', zhHantMenu);
    api.setActiveLocaleForTest('zh-Hant');
    assert.equal(api.appMenuTree().map(menu => menu.label).join(','), '檔案,檢視,tmux,分頁,說明', 'menu bar localizes (tmux unchanged)');
    assert.ok(api.appMenuTree().find(menu => menu.id === 'file').items.some(item => item.label === '優!分享'));
    api.showAboutModal();
    assert.equal(api.modalTitleForTest(), zhHantMenu['menu.help.about'], 'About modal title localizes to Chinese');
    assert.ok(api.modalBodyHtmlForTest().includes('about-brand-mark') && api.modalBodyHtmlForTest().includes('>優<'), 'Traditional Chinese About brand uses 優');
    assert.equal(api.aboutBrandHtml().includes('about-brand-second'), false, 'Traditional Chinese About brand omits the empty second-glyph span so flex spacing remains continuous');
    assert.ok(api.aboutBrandHtml().includes('>優</span><span class="about-brand-m">m</span>'), 'Traditional Chinese About brand places mux directly after 優');
    assert.ok(api.modalBodyHtmlForTest().includes('about-brand-x'), 'Traditional Chinese About brand ends with x');
    assert.equal(api.modalBodyHtmlForTest().includes('>樂<'), false, 'Traditional Chinese product wordmark omits 樂');
    assert.ok(api.modalBodyHtmlForTest().includes(`<dt>${zhHantMenu['menu.help.about.datetime']}</dt>`), 'Traditional Chinese About date label is localized');
    assert.ok(api.modalBodyHtmlForTest().includes('<dt>SHA</dt>'), 'SHA remains literal in Chinese About');
    assert.ok(api.modalBodyHtmlForTest().includes(`<dt>${zhHantMenu['menu.help.about.version']}</dt>`), 'Traditional Chinese About version label is localized');
    assert.equal(api.testElementForId('closeModal').getAttribute('aria-label'), zhHantMenu['common.close'], 'About close button aria-label localizes');
    api.setActiveLocaleForTest('en');
    assert.equal(menus.some(menu => menu.id === 'settings'), false);
    fileMenu = menus.find(menu => menu.id === 'file');
    const fileMenuLabels = fileMenu.items.map(item => item.label).filter(Boolean);
    assert.equal(fileMenuLabels.includes('New tmux session'), false);
    assert.equal(fileMenuLabels.includes('Rename session'), false);
    assert.equal(fileMenuLabels.includes('Kill session'), false);
    assert.equal(fileMenuLabels.includes('Resume session'), false);
    assert.ok(fileMenuLabels.includes('YO!Info'));
    assert.ok(fileMenuLabels.includes('Search & Runs'));
    assert.ok(fileMenuLabels.includes('YO!Agent'));
    assert.ok(fileMenuLabels.includes('Preferences'));
    assert.ok(fileMenuLabels.includes('YO!Stats'));
    assert.ok(fileMenuLabels.indexOf('Preferences') < fileMenuLabels.indexOf('Log out'));
    assert.equal(fileMenu.items[0].primary.label, 'new Claude', 'File starts with session creation instead of putting it under Tabs');
    assert.equal(fileMenu.items[1].primary.label, 'new Codex');
    const destinationLabels = fileMenu.items
      .slice(fileMenu.items.findIndex(item => item.type === 'separator') + 1, fileMenu.items.findLastIndex(item => item.type === 'separator'))
      .map(item => item.label);
    assert.deepStrictEqual(canonical(destinationLabels), [api.fileSurfaceGroupLabel(), 'Open file', 'Preferences', 'Search & Runs', 'YO!Agent', 'YO!Chat', 'YO!Info', 'YO!Share', 'YO!Stats'], 'File navigation destinations are alphabetized by their localized visible labels');
    const yoLabels = destinationLabels.filter(label => label.startsWith('YO!'));
    assert.deepStrictEqual(canonical(yoLabels), ['YO!Agent', 'YO!Chat', 'YO!Info', 'YO!Share', 'YO!Stats'], 'File menu keeps the YO!* destinations in alphabetical order');
    assert.deepStrictEqual(canonical(fileMenu.items.slice(-2).map(item => item.type === 'separator' ? '---' : item.label)), ['---', 'Log out'], 'Log out remains in its own final group');
    const tripletLabel = api.fileSurfaceGroupLabel();
    for (const label of [tripletLabel, 'YO!Info', 'Search & Runs', 'YO!Agent', 'Open file', 'Preferences', 'YO!Stats', 'Log out']) {
      const item = fileMenu.items.find(candidate => candidate.label === label);
      assert.ok(item?.iconHtml, `File menu ${label} uses the shared icon row`);
      assert.equal(item.className || '', label === tripletLabel ? 'app-menu-file-destination' : '', `File menu ${label} uses only its intended destination styling`);
    }
    const finderMenuItem = fileMenu.items.find(candidate => candidate.label === tripletLabel);
    assert.equal(finderMenuItem.detail, api.t('menu.file.browseFiles'), 'wide File navigation explains the one-line triplet command');
    const macFileMenuApi = loadYomux('?platform=mac', ['1'], 'http:', 'MacIntel');
    const macFinderMenuItem = macFileMenuApi.appMenuTree().find(menu => menu.id === 'file')?.items.find(candidate => candidate.label === macFileMenuApi.fileSurfaceGroupLabel());
    assert.equal(macFinderMenuItem?.detail, macFileMenuApi.t('menu.file.browseFiles'), 'wide File navigation keeps the same compact triplet detail on Mac');
    assert.ok(fileMenu.items.find(candidate => candidate.label === 'YO!Agent').iconHtml.includes('app-menu-ui-icon-robot'));
    assert.ok(fileMenu.items.find(candidate => candidate.label === 'YO!Chat').iconHtml.includes('app-menu-ui-icon-chat-bubble'));
    assert.ok(fileMenu.items.find(candidate => candidate.label === 'YO!Stats').iconHtml.includes('app-menu-ui-icon-chart'));
    const renderedSource = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(renderedSource.includes("node.className = 'app-modal-overlay keyboard-shortcuts-overlay'"), 'keyboard shortcuts use the shared modal overlay parent');
    assert.ok(renderedSource.includes("node.className = 'app-modal-overlay command-palette'"), 'command palette uses the shared modal overlay parent');
    assert.ok(/backdrop\.className = `app-modal-overlay file-editor-dialog-backdrop/.test(renderedSource), 'file editor dialogs use the shared modal overlay parent');
    assert.ok(renderedSource.includes("overlay.className = 'app-modal-overlay session-rename-backdrop'"), 'rename dialog uses the shared modal overlay parent');
    assert.ok(/function appOverlayRootElement\(\)[\s\S]*overlay\.id = 'appOverlayRoot'[\s\S]*root\.appendChild\(overlay\)/.test(renderedSource), 'app-visible overlay DOM lives under #appRoot');
    assert.ok(/function createContextMenuController\(\)[\s\S]*appOverlayRootElement\(\)\.appendChild\(menu\)/.test(renderedSource), 'context menus mount under the app overlay root');
    assert.ok(/function detachPaneTabPopover\(tab, popover\)[\s\S]*const host = appOverlayRootElement\(\)[\s\S]*host\.appendChild\(popover\)/.test(renderedSource), 'detached tab popovers mount under the app overlay root');
    assert.ok(/function ensureDiffRefPopover\(\)[\s\S]*appOverlayRootElement\(\)\?\.appendChild\(popover\)/.test(renderedSource), 'diff ref popovers mount under the app overlay root');
    assert.ok(/function fileTreeRepoPopoverNode\(\)[\s\S]*appOverlayRootElement\(\)\.appendChild\(node\)/.test(renderedSource), 'repo hover popovers mount under the app overlay root');
    assert.ok(/function openFileImagePreview\(anchor, path, entry, point = null, options = \{\}\)[\s\S]*appOverlayRootElement\(\)\.appendChild\(popover\)/.test(renderedSource), 'image preview popovers mount under the app overlay root');
    assert.ok(/function showSessionRenameDialog\(session, descriptionWindow = null, descriptionWindowId = ''\)[\s\S]*appOverlayRootElement\(\)\.appendChild\(overlay\)/.test(renderedSource), 'rename dialogs mount under the app overlay root');
    assert.ok(/function showFileEditorDecisionDialog\(options = \{\}\)[\s\S]*appOverlayRootElement\(\)\.appendChild\(backdrop\)/.test(renderedSource), 'editor decision dialogs mount under the app overlay root');
    assert.ok(/function ensureCommandPalette\(\)[\s\S]*appOverlayRootElement\(\)\.appendChild\(node\)/.test(renderedSource), 'command palette DOM mounts under the app overlay root');
    const timingSource = fs.readFileSync('static_src/js/yomux/02_timing.js', 'utf8');
    const bootstrapSource = fs.readFileSync('static_src/js/yomux/00_bootstrap_state.js', 'utf8');
    assert.equal(/serverWatchRenew/.test(timingSource), false, 'SSE subscriber lifecycle owns watch-root retention; browser renewal cannot return');
    assert.ok(/fileExplorerFilesystemKeyframeMs = 60001/.test(bootstrapSource), 'filesystem watch keyframes retain their odd cadence');
    assert.ok(/autoApproveDisconnectedPollMs:\s*5003/.test(timingSource), 'the disconnected auto-approve fallback poll stays in the shared timing owner');
    assert.equal(/const autoApproveDisconnectedPollMs = 5003/.test(bootstrapSource), false, 'bootstrap does not duplicate the fallback timing literal');
    api.setClientSettingsPatchForTest({general: {enable_experimental_features: false}});
  });

  test('cross-surface host state 20: New-session items use explicit commands in File; Tabs is only the sorted tab navigator', () => {
    const tmuxMenu = menus.find(menu => menu.id === 'tmux');
    const tmuxMenuLabels = tmuxMenu.items.map(item => item.label).filter(Boolean);
    const launchMenuLabels = fileMenu.items.flatMap(menuLabels).filter(Boolean);
    const tabsMenu = menus.find(menu => menu.id === 'tabs');
    const tabsMenuLabels = tabsMenu.items.flatMap(menuLabels).filter(Boolean);
    assert.equal(tmuxMenu.items[0].label, 'YO (YOLO auto approve) tmux');
    assert.equal(tmuxMenu.items[0].keepOpen, true);
    assert.equal(tmuxMenuLabels.includes('YO!Info'), false, 'tmux menu omits the duplicate YO!Info entry that File already owns');
    assert.equal(tmuxMenuLabels.includes('New tmux session'), false);
    // New-session items use explicit commands in File; Tabs is only the sorted tab navigator.
    assert.equal(tmuxMenuLabels.includes('new Claude'), false);
    assert.equal(tmuxMenuLabels.includes('new Codex'), false);
    assert.equal(tmuxMenuLabels.includes('Shell:'), false);
    assert.equal(tabsMenuLabels.includes('new Claude'), false);
    assert.equal(tabsMenuLabels.includes('new Codex'), false);
    assert.equal(tabsMenuLabels.includes('Shell:'), false, 'Tabs is a navigator, not a session launcher');
    assert.ok(launchMenuLabels.includes('new Claude'));
    assert.ok(launchMenuLabels.includes('new Codex'));
    assert.ok(fileMenu.items.find(item => item.type === 'command-row' && item.label === 'Shell:').iconHtml.includes('app-menu-ui-icon-shell'), 'File -> Shell uses the shell symbol');
    assert.equal(tmuxMenuLabels.includes('+ --dangerously-skip-permissions'), false, 'launch choices remain in File, not the tmux menu');
    api.setAgentAuthForTest({claude: {installed: false, logged_in: false, unavailable_reason: 'not-on-path'}});
    const unavailableFileMenu = api.appMenuTree().find(menu => menu.id === 'file');
    const missingPathClaude = unavailableFileMenu.items.find(item => item.type === 'command-pair' && item.primary.label === 'new Claude').primary;
    assert.equal(missingPathClaude.disabled, true);
    assert.equal(missingPathClaude.detail, 'Not on server PATH');
    {
      const newSessionSrc = fs.readFileSync('static/yomux.js', 'utf8');
      const menuCss = fs.readFileSync('static/yomux.css', 'utf8');
      assert.ok(/function agentLaunchCommand\(agent, dangerouslyYolo = false\)[\s\S]*full_access[\s\S]*normal/.test(newSessionSrc), 'the server-owned normal/full-access launch-command helper exists');
      assert.ok(/const fullAccessFlags = dangerouslyYolo \? newTmuxSessionFullAccessFlags\(agent\) : ''[\s\S]*dangerouslyYolo \? newTmuxSessionLabel\(agent, true\)[\s\S]*createNextSession\(agent, \{dangerouslyYolo, terminal\}\)[\s\S]*title: fullAccessFlags/.test(newSessionSrc), 'new-session labels retain the exact dangerous-auto-approve bypass flags in their tooltip');
      assert.ok(/function shellLaunchLabel\(terminal\)[\s\S]*Shell: \$\{terminal\}[\s\S]*const terminals = terminalLaunchNames\(\);[\s\S]*agent === 'term'[\s\S]*terminals\.length[\s\S]*menuCommandRow\(terminals\.map\(terminal => launch\(false, terminal\)\),[\s\S]*label: 'Shell:',[\s\S]*separator: false[\s\S]*: null/.test(newSessionSrc), 'Shell offers compact explicit server-provided commands with no separator and never guesses a default Xterm shell');
      assert.ok(/function newTmuxSessionIcon\(agent\)[\s\S]*agent === 'term' \? appMenuUiIcon\('shell'\) : agentIcon\(agent\)/.test(newSessionSrc), 'Shell uses the shared shell icon path while Claude/Codex keep agent icons');
      assert.ok(/function tabMenuItems\(openItems[\s\S]*menuGroups\(\s*tmuxItems[\s\S]*yoloItems/.test(newSessionSrc) && /id: 'file',[\s\S]*items: menuGroups\(\s*newTmuxSessionItems\(\)/.test(newSessionSrc), 'File owns creation commands while Tabs remains the stable tab navigator');
      assert.ok(menuCss.includes('.app-menu-ui-icon-shell') && menuCss.includes('--icon-shell'), 'shell menu icon CSS is generated');
      assert.ok(/function newTmuxSessionFullAccessFlags\(agent\)[\s\S]*`\+ \$\{flags\}`/.test(newSessionSrc), 'the dangerous-auto-approve action retains the exact command flags for its tooltip and accessible name');
      assert.ok(menuCss.includes('.app-menu-command-pair') && /\.app-menu-command-group\s*\{[\s\S]*display:\s*flex[\s\S]*flex-wrap:\s*nowrap/.test(menuCss) && menuCss.includes('.app-menu-command-separator') && /function createAppMenuCommandPair\(item\)[\s\S]*separator: true/.test(newSessionSrc), 'paired launch actions stay compact on one line with a visible separator instead of wasting half the menu width');
      assert.ok(menuCss.includes('.app-menu-command-row') && /\.app-menu-command-group\s*\{[\s\S]*flex-wrap:\s*nowrap[\s\S]*overflow-x:\s*auto/.test(menuCss), 'Shell command rows stay on one line and scroll only as a final narrow-screen fallback');
      assert.ok(/app-phone-single-pane\.app-topbar-touch-compact \.app-menu > \.app-menu-popover\s*\{[\s\S]*position:\s*fixed[\s\S]*overflow:\s*auto/.test(menuCss) && /app-topbar-touch-compact \.app-menu-command-pair\s*\{[\s\S]*flex-wrap:\s*nowrap[\s\S]*overflow-x:\s*auto/.test(menuCss) && /app-menu-command-row--shells \.(?:app-menu-command-row-label|app-menu-command)[\s\S]*border-color:\s*transparent[\s\S]*background:\s*transparent/.test(menuCss), 'phone menus use a viewport-bounded sheet while tablet touch menus retain compact paired actions and separator-free shell text controls');
      const infoTreeCss = fs.readFileSync('static/yomux.css', 'utf8');
      assert.ok(infoTreeCss.includes('--info-pane-bg:') && infoTreeCss.includes('--info-tree-border:') && infoTreeCss.includes('--info-tree-line:') && infoTreeCss.includes('--info-tree-record-border:'), 'YO!info tree owns dedicated pane, border, record-outline, and connector tokens');
      assert.ok(/--info-tree-record-border:\s*var\(--info-tree-line\)/.test(infoTreeCss), 'YO!info leaf record outlines use the same visibility token as the left tree guides');
      assert.ok(/body\.theme-light\s*\{[\s\S]*--info-pane-bg:\s*var\(--paint-white\)[\s\S]*--info-tree-group-bg:\s*#f6f9fd/.test(infoTreeCss), 'YO!info light mode uses the shared opaque-white pane surface');
      assert.ok(/body\.theme-light\s*\{[\s\S]*--info-tree-border:\s*#8793a3[\s\S]*--info-tree-line:\s*rgb\(71 85 105 \/ 0\.42\)/.test(infoTreeCss), 'YO!info light mode keeps connector lines visibly dark enough against its white pane');
      assert.ok(/\.info-pane\s*\{[\s\S]*background:\s*var\(--info-pane-bg\)/.test(infoTreeCss) && /\.info-list\s*\{[\s\S]*background:\s*var\(--info-pane-bg\)/.test(infoTreeCss), 'YO!info pane and list surfaces inherit the theme-aware pane background');
      assert.ok(/\.info-tree\s*\{[\s\S]*--info-tree-connector-arm-start:\s*calc\(var\(--info-tree-connector-x\) \+ var\(--info-tree-connector-line-width\)\)[\s\S]*--info-tree-summary-connector-y:\s*13px[\s\S]*--info-tree-record-connector-y:\s*13px[\s\S]*\.info-tree-group-children > \.info-tree-item::before\s*\{[\s\S]*inset-inline-start:\s*var\(--info-tree-connector-arm-start\)[\s\S]*background:\s*var\(--info-tree-line\)[\s\S]*\.info-tree-group-children > \.info-tree-item::after\s*\{[\s\S]*inset-block-start:\s*calc\(\(var\(--info-tree-children-gap\) \/ -2\) - var\(--info-tree-connector-line-width\)\)[\s\S]*background:\s*var\(--info-tree-line\)[\s\S]*\.info-tree-group-children > \.info-tree-item-last::after\s*\{[\s\S]*height:\s*calc\(var\(--info-tree-record-connector-y\) \+ \(var\(--info-tree-connector-line-width\) \* 2\) \+ \(var\(--info-tree-children-gap\) \/ 2\)\)/.test(infoTreeCss), 'YO!info tree renders overlapping connector lines aligned to text midlines and stops the last item as a 90-degree angle');
      assert.ok(/\.info-tree-group summary\s*\{[\s\S]*border:\s*0[\s\S]*box-shadow:\s*none/.test(infoTreeCss), 'YO!info group summaries are compact sticky text rows, not boxed cards');
      assert.equal(infoTreeCss.includes('.info-tree-list::before'), false, 'YO!info does not reserve a fixed-height sticky mask that leaves blank space under a single sticky parent');
      assert.ok(/\.info-tree\s*\{[\s\S]*--info-tree-children-gap:\s*0px/.test(infoTreeCss), 'YO!info sibling leaf node boxes touch vertically without an inserted gap');
      assert.ok(/\.info-tree-record\s*\{[\s\S]*background:\s*transparent[\s\S]*border:\s*1px solid var\(--info-tree-record-border\)[\s\S]*border-radius:\s*var\(--radius-lg\)[\s\S]*box-shadow:\s*none/.test(infoTreeCss), 'YO!info leaf records use the shared large corner radius with a faint 1px outline and no card shadow');
    }
    assert.ok(tmuxMenuLabels.includes("Transcript for session '1'"));
    assert.ok(tmuxMenuLabels.includes("YO!Summary for session '1'"));
    assert.ok(tmuxMenuLabels.includes("Event log for session '1'"));
    assert.ok(tmuxMenuLabels.includes('Show/hide Info Bar'));
    assert.ok(tmuxMenuLabels.includes('tmux status bar'));
    assert.ok(tmuxMenuLabels.includes("Rename tmux session '1'"));
    assert.ok(tmuxMenuLabels.includes("Kill tmux session '1'"));
    assert.equal(tmuxMenuLabels.includes("Enable YOLO for Tmux Session '1'"), false);
    assert.ok(tmuxMenuLabels.includes('Resume session'));
    assert.equal(tmuxMenu.badgeText, undefined);
    assert.ok(tmuxMenuLabels.includes('YOLO'));
    assert.ok(tmuxMenuLabels.indexOf('YOLO') > tmuxMenuLabels.indexOf('Resume session'), 'YOLO submenu stays at the bottom after session actions');
    const yoloMenu = tmuxMenu.items.find(item => item.label === 'YOLO');
    assert.equal(yoloMenu.type, 'submenu');
    assert.equal(yoloMenu.items.some(item => item.path === 'appearance.red_reminder_ms'), false, 'YOLO submenu no longer exposes removed status pulse timing');
    assert.equal(yoloMenu.items.some(item => item.path === 'appearance.yolo_rotate_ms'), false);
    assert.ok(yoloMenu.items.some(item => item.label === 'Open rule file'));
    assert.ok(yoloMenu.items.some(item => item.label === 'Reload rules'));
    assert.equal(yoloMenu.items.some(item => item.label === 'Sessions'), false);
    assert.equal(tmuxMenu.items.find(item => item.label === "Rename tmux session '1'").disabled, false);
    assert.equal(tmuxMenu.items.find(item => item.label === "Rename tmux session '1'").detail, '');
    api.setAutoApproveStateForTest('1', {enabled: true});
    const idleYoloTabsMenu = api.appMenuTree().find(menu => menu.id === 'tabs');
    assert.equal(idleYoloTabsMenu.badgeText, undefined, 'Tabs does not render a running-YOLO circle while idle');
    assert.equal(idleYoloTabsMenu.badgeTitle, undefined, 'Tabs does not retain a circle tooltip while idle');
    api.setAutoApproveStateForTest('1', {enabled: true, screen: {key: 'working'}});
    const yoloTmuxMenu = api.appMenuTree().find(menu => menu.id === 'tmux');
    assert.equal(yoloTmuxMenu.badgeText, undefined);
    const yoloTabsMenu = api.appMenuTree().find(menu => menu.id === 'tabs');
    assert.equal(yoloTabsMenu.badgeText, undefined, 'Tabs does not render a running-YOLO circle while work is active');
    assert.equal(yoloTabsMenu.badgeTitle, undefined, 'Tabs does not retain a circle tooltip while work is active');
    const fallbackTerminalApi = loadYomux('', ['1'], 'https:', 'Linux x86_64', 'admin', {
      bootstrapOverrides: {availableAgents: ['term'], terminalCommands: []},
    });
    const fallbackFileMenu = fallbackTerminalApi.appMenuTree().find(menu => menu.id === 'file');
    assert.equal(fallbackFileMenu.items.some(item => item.type === 'command-row' && item.label === 'Shell:'), false, 'an empty terminal list does not guess a default shell command');
    assert.equal(yoloTmuxMenu.items[0].label, 'YO (YOLO auto approve) tmux');
    assert.equal(yoloTmuxMenu.items[0].keepOpen, true);
    assert.equal(yoloTmuxMenu.items[0].iconHtml.includes('session-yolo-marker'), true);
    assert.equal(yoloTmuxMenu.items.find(item => item.label === 'YOLO').items.some(item => item.label.startsWith('Sessions')), false);
    api.setAutoApproveStateForTest('1', {enabled: false});
    const filesOnlySlots = api.emptyLayoutSlots();
    filesOnlySlots[api.layoutTreeKey] = api.leafNode('left');
    filesOnlySlots.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    api.setLayoutSlotsForTest(filesOnlySlots);
    const filesOnlyTmuxMenu = api.appMenuTree().find(menu => menu.id === 'tmux');
    assert.equal(filesOnlyTmuxMenu.items.find(item => item.label === 'Rename tmux session').disabled, true);
    assert.equal(filesOnlyTmuxMenu.items.find(item => item.label === 'Rename tmux session').detail, 'No tmux tab focused');
    const multiTmuxSlots = api.emptyLayoutSlots();
    multiTmuxSlots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.splitNode('row', api.leafNode('slot1'), api.leafNode('slot2'), 50), 22);
    multiTmuxSlots.left = api.paneStateWithTabs([api.finderItemId, api.differItemId, api.tabberItemId], api.finderItemId);
    multiTmuxSlots.slot1 = api.paneStateWithTabs(['1'], '1');
    multiTmuxSlots.slot2 = api.paneStateWithTabs(['2'], '2');
    api.setLayoutSlotsForTest(multiTmuxSlots);
    api.setFocusedPanelItem('2');
    api.setFocusedPanelItem(api.finderItemId);
    assert.equal(api.currentSessionActionTarget(), '2');
    const explicitFocusApi = loadYomux('', ['1', '2']);
    const explicitFocusSlots = explicitFocusApi.emptyLayoutSlots();
    explicitFocusSlots[explicitFocusApi.layoutTreeKey] = explicitFocusApi.splitNode('row', explicitFocusApi.leafNode('left'), explicitFocusApi.leafNode('right'), 50);
    explicitFocusSlots.left = explicitFocusApi.paneStateWithTabs(['1'], '1');
    explicitFocusSlots.right = explicitFocusApi.paneStateWithTabs(['2'], '2');
    explicitFocusApi.setLayoutSlotsForTest(explicitFocusSlots);
    explicitFocusApi.setExplicitPaneFocusItemForTest('1');
    explicitFocusApi.setFocusedTerminal('2');
    assert.equal(explicitFocusApi.explicitPaneFocusItemForTest(), '1', 'passive terminal focus does not replace the shared explicit-pane state');
    assert.equal(explicitFocusApi.currentTmuxMenuTargetForTest(), '1', 'tmux menu follows the shared explicit-pane state instead of passive focus');
    explicitFocusApi.setFocusedTerminal('2', {userInitiated: true});
    assert.equal(explicitFocusApi.explicitPaneFocusItemForTest(), '2', 'clicking or typing in a terminal updates the shared explicit-pane state');
    assert.equal(explicitFocusApi.currentTmuxMenuTargetForTest(), '2', 'tmux menu updates to the newly explicit terminal');
    source = fs.readFileSync('static/yomux.js', 'utf8');
    css = fs.readFileSync('static/yomux.css', 'utf8');
    const currentTmuxMenuTargetBody = source.slice(source.indexOf('function currentTmuxMenuTarget()'), source.indexOf('function orderedPaneItems()'));
    assert.ok(currentTmuxMenuTargetBody.includes('explicitTmuxPaneFocusSession() || currentSessionActionTarget()'), 'tmux menus use the shared explicit pane state without changing global session actions');
    assert.equal(source.includes("menuNumberSetting('appearance.red_reminder_ms'"), false, 'YOLO submenu no longer exposes removed status pulse timing');
    assert.ok(/function createAppMenuNumberSetting[\s\S]*saveSettingsPatch\(settingPatch\(item\.path, next\)\)/.test(source), 'menu number-setting rows save through the shared settings API');
    assert.equal(/function applyAppMenuNumberSettingPreview[\s\S]*path === 'appearance\.red_reminder_ms'[\s\S]*applyCssSettings\(\)/.test(source), false, 'YOLO menu has no removed status pulse live-preview branch');
    assert.ok(css.includes('.app-menu-setting-control input[type="number"]'), 'menu number-setting rows have dedicated input styling');
    assert.ok(source.startsWith('/* GENERATED by tools/static_build.py from static_src/'), 'generated JS has a do-not-edit header');
    assert.ok(source.includes('const mod = appModifier(event);'), 'global app shortcuts use one platform modifier');
    assert.equal(source.includes('const mod = event.ctrlKey || event.metaKey;'), false, 'global app shortcuts do not claim both Ctrl and Cmd');
    assert.ok(source.includes('function globalShortcutTargetAllowsPlatformAction(target)'), 'platform app shortcuts use a shared focus guard');
    assert.ok(source.includes("return isMacPlatform() || globalShortcutTargetAllowsAppAction(target);"), 'Mac app shortcuts bypass terminal focus so Cmd+P cannot fall through to browser Print');
    assert.ok(source.includes("if (mod && key === 'p' && platformActionAllowed)"), 'file quick-open is bound through the platform shortcut guard');
    assert.ok(source.includes('if (event.shiftKey) openCommandPalette();'), 'Shift plus app modifier opens the command palette');
    assert.ok(source.includes('else openFileQuickOpen();'), 'Plain app modifier plus P opens file quick-open');
    assert.ok(/platformMod && event\.altKey && event\.code === 'KeyB'[\s\S]*openYoagentRightPane\(\)/.test(source), 'Cmd/Ctrl+Alt+B opens YO!Agent in the right pane');
    assert.ok(source.includes("if (event.key === ',')"), 'Preferences keeps best-effort comma shortcut in browser tabs');
    assert.ok(source.includes('selectSession(prefsItemId);'), 'Preferences shortcut opens the pane, while menu and palette remain fallbacks');
    assert.ok(source.includes('function startPinTabShortcutChord()'), 'Pin Tab shortcut uses an explicit chord starter');
    assert.ok(source.includes("pendingGlobalShortcutChord = 'pin-tab'"), 'Pin Tab shortcut records the pending chord');
    assert.ok(source.includes("if (pendingGlobalShortcutChord === 'pin-tab' && key === 'enter')"), 'Pin Tab shortcut completes on Enter');
    assert.ok(source.includes('toggleActiveTabPinned();'), 'Pin Tab shortcut toggles the active tab');
    assert.ok(source.includes("window.addEventListener('keydown', handleGlobalShortcutKeydown, true)"), 'global shortcuts run in capture phase before focused controls swallow them');
    assert.ok(source.includes("if (mod && key === 'w')"), 'Cmd/Ctrl+W is captured before browser/app defaults');
    assert.ok(source.includes('function itemCanCloseWithAppShortcut(item)'), 'global close shortcut is scoped through a shared item guard');
    assert.ok(source.includes('if (itemCanCloseWithAppShortcut(item)) closeLayoutTabItem(item);'), 'Cmd/Ctrl+W uses the shared tab close action for eligible items');
    assert.ok(source.includes("(key === 'backspace' || key === 'delete') && globalShortcutTargetAllowsAppAction(event.target)"), 'Backspace/Delete close fallback stays out of text editing contexts');
    assert.equal(source.includes('Ctrl/Cmd'), false, 'served UI strings do not show Ctrl/Cmd combined shortcuts');
    assert.ok(source.includes('showFileSaveConflictDialog'), 'editor saves route conflicts through the shared conflict dialog');
    assert.ok(source.includes('autoSaveFileEditor'), 'editor autosave is wired into the built client');
    assert.ok(source.includes('promptExternalChangeBeforeEditing'), 'editing a changed-on-disk buffer prompts before continuing');
  });

  test('cross-surface host state 21: A non-dirty editor reloads disk changes silently (the prompt is only for the genuine...', () => {
    // A non-dirty editor reloads disk changes silently (the prompt is only for the genuine unsaved-edits conflict).
    assert.ok(/function promptExternalChangeBeforeEditing[\s\S]*?if \(!state\.dirty\) \{[\s\S]*?reloadOpenFileFromDisk\(path, \{force: true\}\)/.test(source), 'a non-dirty editor reloads external disk changes silently (no dialog)');
    const textToggleIndex = source.indexOf("dataset: {editorMode: 'edit'}");
    const viewToggleIndex = source.indexOf("dataset: {editorMode: 'preview'}");
    const modeSeparatorIndex = source.indexOf("dataset: {editorToolbarSeparator: 'mode'}");
    assert.ok(textToggleIndex > 0 && viewToggleIndex > textToggleIndex && modeSeparatorIndex > viewToggleIndex, 'TextEdit and ViewEdit toggles remain in the editor mode group');
    assert.equal(source.includes("dataset: {editorMode: 'split'}"), false, 'the old separate Split button is removed');
    const modeControls = source.slice(textToggleIndex, modeSeparatorIndex);
    assert.ok(!modeControls.includes('editor-popout-'), 'file pop-out belongs to the tab header');
    assert.ok(source.includes('editor.autosave_delay_seconds'), 'editor autosave delay is a persisted preference');
    assert.ok(source.includes('(commandPaletteState.index + 1) % commandPaletteState.items.length'), 'command palette arrow navigation wraps down');
    assert.ok(source.includes('item.splitRun'), 'command palette supports split-open actions');
    assert.equal(source.includes('function updateLinkedFilePreviewRings()'), false, 'old side-preview ring updater is removed');
    assert.equal(source.includes("previewPanel.classList.add('preview-linked')"), false, 'focused editors no longer mark paired side-preview panes');
    assert.equal(source.includes("editorPanel.classList.add('preview-linked')"), false, 'old pure-preview pane ring marker is removed');
    const focusStart = source.indexOf('function setFocusedPanelItem(');
    const focusEnd = source.indexOf('function clearPendingFileEditorFocusExcept(', focusStart);
    const userFocusStart = source.indexOf('function applyUserInitiatedPanelFocus(');
    const userFocusEnd = source.indexOf('function setFocusedPanelItem(', userFocusStart);
    const userFocusBody = source.slice(userFocusStart, userFocusEnd);
    assert.ok(userFocusBody.includes('const explicitFinderSync = isTmuxSession(item) || isFileEditorItem(item);'), 'explicit Finder sync is driven by clicked tmux panes and clicked editors');
    assert.ok(userFocusBody.includes('if (!isFileExplorerItem(item) && options.deferSideSync !== true) scheduleFileExplorerActiveTabSync(item, {explicit: explicitFinderSync});'), 'tab activation can defer terminal-side sync without removing explicit editor sync');
    assert.ok(source.slice(focusStart, focusEnd).includes('applyUserInitiatedPanelFocus(item, previousItem, options);'), 'new and already-focused interactions share one user-focus side-effect owner');
    const finderSyncStart = source.indexOf('function scheduleFileExplorerActiveTabSync(');
    const finderSyncEnd = source.indexOf('function cancelPendingFileExplorerActiveSync(', finderSyncStart);
    const finderSyncBody = source.slice(finderSyncStart, finderSyncEnd);
    assert.ok(finderSyncBody.includes("if (fileExplorerRootMode !== 'sync') return;"), 'Finder ignores terminal/editor clicks when Sync is not pressed');
    assert.ok(finderSyncBody.includes('const fileSyncPath = explicit && isFileEditorItem(preferredItem) ? fileItemPath(preferredItem) : \'\';'), 'explicit editor clicks become Finder Sync file targets');
    assert.ok(/const syncItem = fileSyncPath \? preferredItem : \(isTmuxSession\(preferredItem\) \? preferredItem : explicitSession\);[\s\S]*if \(!syncItem \|\| \(!fileSyncPath && syncItem !== explicitSession\)\) return/.test(finderSyncBody), 'Finder Sync accepts clicked editor files without requiring a tmux target');
    assert.ok(finderSyncBody.includes('fileExplorerSyncPlanForFile(fileSyncPath)'), 'Finder Sync can plan from an explicit editor file');
    assert.ok(finderSyncBody.includes('syncFileExplorerRootToActiveFile(fileSyncPath, {force: explicit})'), 'Finder Sync can move the root to a clicked editor file and explicit sync forces a re-apply');
    assert.ok(/const rootEntries = await fetchDirectory\(normalizedRoot, \{force: true, user: options\.force === true\}\)[\s\S]*fetchFileExplorerSyncListings\([\s\S]*listingDirectories,[\s\S]*\{force: true, user: options\.force === true, isCurrent,[\s\S]*onIncomplete:[\s\S]*fetchedListings/.test(source), 'cold sync-driven Finder paints one fast root before bounded current-transaction descendants and fences incomplete ownership without entering the destructive root-open owner');
    assert.ok(finderSyncBody.includes('(explicit || !fileExplorerSyncPlanAlreadyApplied(syncPlan))'), '#automatic Finder Sync skips a repeated already-applied plan');
    const openFileExplorerAtStart = source.indexOf('async function openFileExplorerAt(');
    const openFileExplorerAtEnd = source.indexOf('function resetFileExplorerAppliedSyncPlan(', openFileExplorerAtStart);
    const facadeSource = fs.readFileSync('static_src/js/yomux/00_bootstrap_state.js', 'utf8');
    assert.ok(facadeSource.includes('class FileWorkspaceState'), 'Finder root opens have a dedicated state owner for async race cancellation');
    const openSource = source.slice(openFileExplorerAtStart, openFileExplorerAtEnd);
    const resolvedRootIndex = openSource.indexOf('const resolvedRoot = validateKind');
    const resolvedEntriesIndex = openSource.indexOf('const entries = Array.isArray(resolvedRoot.entries)', resolvedRootIndex);
    const resolvedGuardIndex = openSource.indexOf('if (!openStillCurrent()) return false;', resolvedEntriesIndex);
    assert.ok(openSource.includes('const openGeneration = fileWorkspaceState.beginOpen();')
      && openSource.includes('const openStillCurrent = () => fileWorkspaceState.openIsCurrent(openGeneration);')
      && resolvedRootIndex >= 0
      && resolvedEntriesIndex > resolvedRootIndex
      && resolvedGuardIndex > resolvedEntriesIndex, 'stale Finder root fetches are dropped before they can render');
    assert.ok(source.slice(openFileExplorerAtStart, openFileExplorerAtEnd).includes("if (options.syncSelection !== true) cancelPendingFileExplorerActiveSync({invalidateOpen: false});"), 'completed manual Finder opens cancel pending sync without invalidating their own open generation');
    const pendingRootIndex = openSource.indexOf('const showPendingRoot = options.manualSelection === true || options.showPending === true;');
    const pendingBlockEnd = openSource.indexOf('const validateKind =', pendingRootIndex);
    const pendingBlock = openSource.slice(pendingRootIndex, pendingBlockEnd);
    assert.ok(pendingBlock.includes('if (showPendingRoot) {')
      && pendingBlock.includes('setFileExplorerSelectionPin(options.manualSelection === true);')
      && pendingBlock.includes('renderFileExplorerTreeSearching(requestedRoot);'), 'manual and explicit Sync opens claim the Finder UI with a searching row before listing resolves');
    assert.equal(source.slice(source.indexOf('async function syncFileExplorerRootToPlan('), source.indexOf('async function syncFileExplorerToActiveTab(')).includes('openFileExplorerAt('), false, 'cache-first Finder Sync never tears down the root through the manual-open transaction');
    const pendingRenderIndex = openSource.indexOf('renderFileExplorerTreeSearching(requestedRoot);', pendingRootIndex);
    assert.ok(openSource.includes('if (options.manualSelection === true) {')
      && openSource.includes('cancelPendingFileExplorerActiveSync();')
      && pendingRootIndex >= 0
      && openSource.indexOf('setFileExplorerSelectionPin(options.manualSelection === true);', pendingRootIndex) > pendingRootIndex
      && openSource.indexOf('setFileExplorerPathDisplay(requestedRoot, {deferRepoInfo: true});', pendingRootIndex) > pendingRootIndex
      && pendingRenderIndex > pendingRootIndex
      && resolvedRootIndex > pendingRenderIndex
      && resolvedEntriesIndex > resolvedRootIndex, 'typed/manual Finder opens disable Sync, clear stale rows, and show searching before fast kind validation and directory listing without starting root Git enrichment');
    assert.ok(source.includes("textWithMovingEllipsisHtml('searching...', 'file-tree-searching-dots')"), 'Finder searching row reuses the shared moving ellipsis helper');
    assert.ok(/\.file-tree-status-row\s*\{[\s\S]*cursor:\s*default/.test(css), 'Finder searching row is styled as passive status, not an interactive path');
    assert.equal(finderSyncBody.includes('syncFileExplorerToActiveTab(preferredItem'), false, 'fixed Finder mode never follows explicit tmux/editor clicks');
    assert.ok(source.includes('function fileExplorerSyncPlanKey(plan)'), '#Finder Sync has one shared sync-plan key helper');
    assert.ok(source.includes('function fileExplorerSyncPlanAlreadyApplied(plan)'), '#Finder Sync has one shared already-applied helper');
    assert.ok(source.includes('function markFileExplorerSyncPlanApplied(plan)'), '#Finder Sync marks successful plan application');
    const finderCandidatesStart = source.indexOf('function finderCandidateItems(');
    const finderCandidatesEnd = source.indexOf('function firstFinderPath(', finderCandidatesStart);
    const finderCandidatesBody = source.slice(finderCandidatesStart, finderCandidatesEnd);
    assert.equal(finderCandidatesBody.includes('focusedPanelItem'), false, 'Finder candidates do not read passive focusedPanelItem');
    assert.equal(finderCandidatesBody.includes('focusedTerminal'), false, 'Finder candidates do not read passive focusedTerminal');
    assert.equal(finderCandidatesBody.includes('lastFocusedTmuxSession'), false, 'Finder candidates do not read passive lastFocusedTmuxSession');
    assert.ok(/function setFileExplorerManualRootMode\(\) \{[\s\S]*cancelPendingFileExplorerActiveSync\(\);[\s\S]*setFileExplorerRootMode\('fixed', \{sync: false, persist: true\}\)/.test(source), 'manual Finder scope buttons cancel pending Sync and leave Sync mode explicitly');
    assert.ok(/function cancelPendingFileExplorerActiveSync\(options = \{\}\) \{[\s\S]*fileWorkspaceState\.invalidateInteraction\(\{invalidateOpen: options\.invalidateOpen !== false\}\);[\s\S]*fileExplorerSyncState\.generation \+= 1;/.test(source), 'manual Finder actions invalidate stale root opens and stale tree expansion work');
    assert.ok(source.includes('const opened = await openFileExplorerManualRoot(target);'), 'Finder typed path opens are manual and disable Sync');
    assert.ok(source.includes("if (entry.kind === 'dir') openFileExplorerManualRoot(fullPath);"), 'Finder root navigation by double-click is manual and disables Sync');
    assert.ok(source.includes('fileExplorerSyncManualCollapsedPaths'), 'Finder Sync tracks manually collapsed auto-expanded paths');
    assert.ok(/function fileExplorerSyncExpansionPaths\(plan\)[\s\S]*filter\(path => !fileExplorerSyncPathSuppressed\(path\)\)/.test(source), 'Finder Sync filters manually collapsed paths out of future auto-expansion');
    assert.ok(source.includes('function fileExplorerSyncExpansionTargets(root, affectedDirs = [], repoRoots = [])'), 'Finder Sync expansion targets are centralized');
    assert.ok(source.includes('function ancestorPathsUnderRoot(root, path)') && source.includes('const candidates = ancestorPathsUnderRoot(normalizedRoot, commonRoot);'), 'Finder Sync expands only the ancestor chain to one common root');
    assert.ok(source.includes('const expansionPaths = fileExplorerSyncExpansionPaths(plan);'), 'explicit Finder Sync expansion shares manual-collapse suppression with automatic sync');
    assert.ok(source.includes('function commonAncestorPath(paths)') && source.includes('function focusedRepoRootForSync(focusedDir, repoRoots = sessionFilesRepoRoots())'), 'Finder Sync root selection is centralized through common-ancestor and focused-repo helpers');
    const viewMenu = menus.find(menu => menu.id === 'view');
    assert.equal(viewMenu.items.find(item => item.label === 'Hide tab metadata').iconHtml.includes('app-menu-ui-icon-tab-meta active'), true);
    assert.equal(viewMenu.items.find(item => item.label === 'Hide tab metadata').keepOpen, true);
    assert.equal(viewMenu.items.find(item => item.label === 'Alert').iconHtml.includes('app-menu-ui-icon-notify'), true);
    assert.equal(viewMenu.items.find(item => item.label === 'Alert').keepOpen, true);
    assert.equal(viewMenu.items.find(item => item.label === 'Refresh').iconHtml.includes('app-menu-ui-icon-refresh'), true);
    assert.equal(viewMenu.items.find(item => item.label === 'Refresh').keepOpen, undefined);
    assert.equal(viewMenu.items.find(item => item.label === 'Refresh').detail, undefined);
    helpMenu = menus.find(menu => menu.id === 'help');
    const helpMenuLabels = helpMenu.items.map(item => item.label).filter(Boolean);
    assert.ok(helpMenuLabels.includes('Keyboard Shortcuts and Legends'));
    assert.ok(helpMenuLabels.includes('Open README'));
    const shortcutsMenu = helpMenu.items.find(item => item.label === 'Keyboard Shortcuts and Legends');
    assert.equal(shortcutsMenu.type, 'command');
    assert.equal(shortcutsMenu.keybinding, '?');
    assert.ok(source.includes('function keyboardShortcutCatalog()'), 'shortcut help is driven from one catalog');
    assert.ok(api.keyboardShortcutsHtml().includes('Open YO!Agent in a right pane'), 'shortcut overlay documents the YO!Agent pane shortcut');
    assert.ok(api.keyboardShortcutsHtml().includes('Pin / unpin active tab'), 'shortcut overlay lists the Pin Tab chord');
    assert.ok(api.keyboardShortcutsHtml().includes('Ctrl+K Enter'), 'shortcut overlay renders the platform Pin Tab chord on PC/Linux');
    assert.ok(api.keyboardShortcutsHtml().includes('Previous / next tab') && api.keyboardShortcutsHtml().includes('Meta+← / Meta+→'), 'shortcut overlay documents Meta+Arrow pane-tab navigation');
    assert.ok(api.keyboardShortcutsHtml().includes('Page tmux scrollback') && api.keyboardShortcutsHtml().includes('Ctrl+↑ / Ctrl+↓'), 'shortcut overlay documents tmux page scrolling with the platform app modifier');
    const scrollHelp = JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'))['shortcuts.terminalScrollHelp'];
    assert.ok(api.keyboardShortcutsHtml().includes(scrollHelp), 'the initial keyboard help explains application and tmux-history scrolling');
    assert.ok(api.keyboardShortcutsHtml().includes('Exit tmux copy mode') && api.keyboardShortcutsHtml().includes('Esc'), 'reopening keyboard help explains how to leave tmux copy mode');
    assert.ok(api.keyboardShortcutsHtml().includes('Drag a tab'), 'shortcut overlay is honest that tab/pane layout changes are pointer-driven');
    assert.ok(api.keyboardShortcutsHtml().includes('Ctrl+Backspace / Ctrl+Delete'), 'shortcut overlay documents both close-tab fallback keys');
    assert.ok(api.keyboardShortcutsHtml().includes('Select all rows') && api.keyboardShortcutsHtml().includes('Ctrl+A'), 'shortcut overlay documents Finder/Differ select-all');
    assert.ok(api.keyboardShortcutsHtml().includes('Open selected quick-open file in a split') && api.keyboardShortcutsHtml().includes('Ctrl+Enter'), 'shortcut overlay documents the quick-open split keybinding');
    assert.ok(api.keyboardShortcutsHtml().includes('Choose numbered Tabber, drop, or paste item'), 'shortcut overlay documents numbered Tabber and drop-action shortcuts without duplicate key rows');
    assert.ok(api.keyboardShortcutsHtml().includes('Copy visible terminal selection'), 'shortcut overlay documents terminal selection copy');
    assert.ok(api.keyboardShortcutsHtml().includes('Color meanings'), 'shortcut overlay includes the color legend');
    assert.equal(api.keyboardShortcutsHtml().includes('Status labels and balls'), false, 'shortcut overlay omits stale text-badge status legend rows');
    assert.ok(api.keyboardShortcutsHtml().includes('YO button meanings'), 'shortcut overlay includes the YO button legend');
    assert.ok(/Working YO[\s\S]*YOLO is enabled while an agent window is working|session-yolo-marker active working[\s\S]*status-indicator--working[\s\S]*Working YO/.test(api.keyboardShortcutsHtml()), 'Working YO legend sample includes the green working status ball so it is distinct from Active YO');
    assert.equal(api.keyboardShortcutsHtml().includes('Finder/File Explorer or Differ tree.'), false, 'shortcut overlay omits self-explanatory Finder icon legend row');
    assert.equal(api.keyboardShortcutsHtml().includes('File editor, preview, image viewer, transcript, summary, or event document.'), false, 'shortcut overlay omits self-explanatory Document icon legend row');
    assert.ok(api.keyboardShortcutsHtml().includes('keyboard-shortcuts-column'), 'shortcut overlay renders balanced column wrappers to pack the help content vertically');
    assert.equal(/Move or split tab[\s\S]{0,120}(Ctrl|Cmd|Alt|Shift)\+/.test(api.keyboardShortcutsHtml()), false, 'shortcut overlay does not advertise keyboard tab/pane movement');
    assert.ok(api.keyboardShortcutsHtml().includes('outside text'), 'shortcut overlay scopes the Backspace close-tab fallback');
    assert.ok(/async function copyTextToClipboard\(text\)[\s\S]*?if \(globalThis\.isSecureContext !== false && clipboard\?\.writeText\) \{[\s\S]*?try \{[\s\S]*?await clipboard\.writeText\(value\);[\s\S]*?\} catch/.test(source), 'clipboard copy falls back when navigator.clipboard exists but rejects');
    assert.ok(source.includes('function copyTerminalSelectionToClipboardEvent(session, term, event, container = null)'), 'terminal copy has a DOM copy-event fallback');
    assert.ok(source.includes('function handleTerminalTmuxWindowShortcutKeydown(session, event)'), 'terminal Meta+Arrow navigation shares the terminal shortcut guard');
    assert.ok(/function terminalTmuxWindowShortcutItem\(session\)[\s\S]*?const activeItem = visualActivePaneItem\(\);[\s\S]*?return activeItem \|\| session/.test(source), 'terminal Meta+Arrow starts from the active pane tab even when a stale terminal handler still owns the key event');
    assert.ok(source.includes("grid?.querySelectorAll?.('.dv-groupview')"), 'Meta+Arrow traversal can read rendered Dockview group order');
    assert.ok(source.includes("record.group.querySelectorAll?.('.dockview-pane-tab')"), 'Meta+Arrow traversal can read rendered Dockview tab strip order');
    assert.ok(/function paneTabTraversalPositions\(slots = layoutSlots\)[\s\S]*const rendered = renderedPaneTabTraversalPositions\(slots\);[\s\S]*return rendered\.length \? rendered : layoutPaneTabTraversalPositions\(slots\);/.test(source), 'Meta+Arrow traversal follows rendered Dockview order and falls back to serialized layout order');
    assert.ok(/function selectAdjacentPaneTab\(direction, options = \{\}\)[\s\S]*adjacentPaneTabPosition\(direction, options\)[\s\S]*activatePaneTab\(target\.slot, target\.item, activationOptions\)/.test(source), 'terminal/global Meta+Arrow navigation shares the pane-tab activation parent');
    assert.ok(/const paneTabShortcutDirection = terminalTmuxWindowShortcutDirection\(event\);[\s\S]*if \(paneTabShortcutDirection && globalShortcutTargetAllowsAppAction\(event\.target\)\) \{[\s\S]*selectAdjacentPaneTab\(paneTabShortcutDirection, \{userInitiated: true\}\)/.test(source), 'global Meta+Arrow handler routes Finder/Differ/Tabber focus through the same pane-tab selector');
    assert.equal(source.includes('function selectAdjacentTmuxSession('), false, 'old tmux-session-only Meta+Arrow shortcut path is removed');
    assert.ok(source.includes("scope.ownEvent('copy', container, 'copy', event => {"), 'terminal container handles browser copy events');
    assert.ok(source.includes("event.clipboardData.setData('text/plain', selected);"), 'terminal copy-event fallback writes the xterm selection to clipboardData');
    assert.ok(source.includes('function copyTextToClipboardViaCopyEvent(text)'), 'terminal shortcut copy has a synchronous copy-event clipboard path');
    // the sync-then-async clipboard chain lives in ONE shared parent (writeTerminalTextToClipboard)
    // used by both the shortcut copy and the OSC 52 bridge.
    assert.ok(/const TERMINAL_COPY_ACTIONS = Object\.freeze\(\{[\s\S]*selected:[\s\S]*selectedDedent:[\s\S]*tmux:[\s\S]*osc52:/.test(source), 'terminal copy menu/status/cleanup choices are described by one action table');
    // The async leg goes through copyTextWithFeedback (323d1aad4) so a failed clipboard write reports an
    // error instead of being swallowed; copyTextWithFeedback still calls copyTextToClipboard, so the
    // sync-then-async ordering is unchanged. Both links are pinned so neither can be dropped silently.
    assert.ok(/function writeTerminalTextToClipboard\(text, options = \{\}\)[\s\S]*?terminalCopyStatusText\(action[\s\S]*?copyTextToClipboardViaCopyEvent\(text\)[\s\S]*?copyTextWithFeedback\(text, \{statusText: label\}\)/.test(source), 'terminal clipboard writes use the synchronous copy-event path before async clipboard fallback (shared parent)');
    assert.ok(/function copyTextWithFeedback\(text, options = \{\}\) \{[\s\S]*?copyTextToClipboard\(text\)/.test(source), 'the async fallback leg still reaches the async clipboard writer');
    assert.ok(/function copyTerminalSelectionFromShortcut\(session, term, options = \{\}, container = null\)[\s\S]*?writeTerminalTextToClipboard\(text, \{[\s\S]*?afterCopy: \(\) => clearTerminalVisibleSelection\(session, term, container, action\.reason\)/.test(source), 'terminal shortcut copy routes through the shared clipboard-write chain and visible-selection cleanup');
    // The bridge takes an options bag so the context-menu button can anchor copy feedback (a20cbebf8).
    assert.ok(source.includes('async function copyTmuxSelectionToClipboard(session, term = null, container = null, options = {})'), 'terminal tmux copy-mode selection can bridge to the browser clipboard and clear visible terminal selection');
    assert.ok(source.includes("apiFetchJson(`/api/tmux-copy-selection?session=${encodeURIComponent(session)}`, {method: 'POST'})"), 'tmux copy bridge calls the authenticated tmux-copy endpoint');
    assert.ok(source.includes("await writeClipboardItem({'text/plain': textBlob})"), 'tmux copy bridge starts deferred clipboard writes through the shared promise owner during the shortcut activation');
    assert.ok(/function terminalSelectedText\(term, container = null\)[\s\S]*browserSelectionTextInside\(container\)/.test(source), 'terminal copy shortcuts prefer visible browser selection before tmux copy-mode fallback');
    assert.ok(source.includes("container?.addEventListener?.('keydown'"), 'terminal copy guard runs in DOM capture before xterm/TUI handlers');
    assert.ok(/function handleFocusedTerminalCopyShortcut\(event\)[\s\S]*handleTerminalCopyShortcutKeydown\(session, item\.term, item\.container, event\)[\s\S]*stopImmediatePropagation/.test(source), 'focused-terminal copy guard runs at window capture before terminal internals');
    assert.ok(/function handleGlobalShortcutKeydown\(event\) \{[\s\S]*?if \(handleFocusedTerminalCopyShortcut\(event\)\) return/.test(source), 'global shortcuts first give focused terminal copy handling a chance');
    assert.ok(source.includes('const isTmuxCopyShortcut = event.altKey'), 'tmux copy-mode bridge is on a separate terminal shortcut');
    assert.ok(source.includes('appendContextMenuButton(menu, terminalCopyActionLabel(TERMINAL_COPY_ACTIONS.tmux), button => copyTmuxSelectionToClipboard(session, term, container, {button}), closeTerminalContextMenu)'), 'terminal context menu exposes explicit tmux copy through the shared action descriptor');
    assert.ok(/function withTerminalVisibleSelectionCleanup\(session, term, container, reason, handler\)[\s\S]*clearTerminalVisibleSelection\(session, term, container, reason\)/.test(source), 'terminal menu actions share one cleanup wrapper after consuming selected text');
    assert.ok(/function copyTerminalSelectionToClipboardEvent\(session, term, event, container = null\)[\s\S]*event\.clipboardData\.setData\('text\/plain', selected\)[\s\S]*clearTerminalVisibleSelection\(session, term, container, TERMINAL_COPY_ACTIONS\.selected\.reason\)/.test(source), 'terminal DOM copy-event path also clears visible terminal selection after capturing clipboard text');
    assert.ok(/function appendUrlContextMenuItems\(menu, href, closeMenu, options = \{\}\)[\s\S]*const action = \(reason, handler\) => \([\s\S]*consumeTerminalSelection\(options\.session, options\.term, options\.container, reason, handler\)[\s\S]*const openHandler = typeof options\.openHandler[\s\S]*const openLabel = options\.openLabel \|\| localizedLabel\('contextmenu\.openUrl'[\s\S]*appendContextMenuButton\(menu, openLabel, action\('open-url', openHandler\)[\s\S]*appendContextMenuButton\(menu, localizedLabel\('contextmenu\.copyUrl'[\s\S]*action\('copy-url'/.test(source), 'terminal URL menu open/copy actions route through visible-selection cleanup while allowing Markdown-specific open actions');
    assert.ok(/if \(!selected\) \{[\s\S]*?if \(isCmdC\) \{[\s\S]*?event\.preventDefault\(\);[\s\S]*?showLayoutStatus\(isMacPlatform\(\)[\s\S]*?t\('terminal\.copyHintMac'\)[\s\S]*?t\('terminal\.copyHintPc'\)[\s\S]*?return true;[\s\S]*?return false; \/\/ no selection: let Ctrl-C through as SIGINT/.test(source), 'Cmd-C without browser selection is swallowed with localized select/copy hints while Ctrl-C still falls through as SIGINT');
    assert.equal(source.includes("'Copy without indent'"), false, 'terminal copy menu labels are locale keys, not raw strings in the bundle');
    assert.equal(source.includes('copied ${text.length} chars'), false, 'terminal copied-count status text is locale/plural-key driven');
    assert.equal(source.includes('else copyTmuxSelectionToClipboard(session);'), false, 'Cmd-C no longer falls back to tmux copy-mode');
    assert.ok(/function appendContextMenuButton\(menu, label, handler, closeMenu, options = \{\}\)[\s\S]*\['control-active-hover', options\.className \|\| ''\]/.test(source), 'CSS-3: terminal context menu rows use the shared active hover/focus class');
    assert.ok(api.keyboardShortcutsHtml().includes('Copy tmux selection'), 'keyboard shortcuts list includes the explicit tmux copy shortcut');
    const cleanupContainer = new TestElement('terminal-cleanup-container');
    const cleanupAnchor = new TestElement('terminal-cleanup-anchor');
    cleanupContainer.appendChild(cleanupAnchor);
    let contextMenuClearCount = 0;
    api.setBrowserSelectionForTest('browser selected text', cleanupAnchor);
    api.rememberTerminalAppClipboardTextForTest('1', 'osc52 selected text');
    const cleanupResult = api.clearTerminalVisibleSelectionForTest('1', {
      getSelection: () => 'xterm selected text',
      clearSelection() { contextMenuClearCount += 1; },
    }, cleanupContainer, 'unit-test');
    assert.equal(cleanupResult.before.xtermChars, 'xterm selected text'.length, 'visible-selection classifier records xterm selection length');
    assert.equal(cleanupResult.before.browserChars, 'browser selected text'.length, 'visible-selection classifier records browser selection length inside the terminal container');
    assert.equal(cleanupResult.before.recentOsc52Chars, 'osc52 selected text'.length, 'visible-selection classifier records recent OSC 52 fallback length');
    assert.equal(cleanupResult.browserCleared, true, 'terminal selection cleanup clears browser selection only when it touches the terminal container');
    assert.equal(contextMenuClearCount, 1, 'terminal selection cleanup clears xterm selection');
    assert.equal(api.browserSelectionClearCountForTest(), 1, 'browser removeAllRanges is called exactly once for terminal-owned selection');
    api.clearBrowserSelectionForTest();
    const terminalContextMenuNode = () => api.testElementForId('appOverlayRoot').children.find(child => child.classList?.contains('terminal-context-menu'));
    const urlReference = {type: 'url', href: 'https://github.com/ai-vortex/vortex/pull/172'};
    api.showTerminalContextMenuForTest('1', {getSelection: () => ''}, 10, 10, {presetSelection: urlReference.href, reference: urlReference});
    let terminalUrlMenu = terminalContextMenuNode();
    let terminalUrlLabels = Array.from(terminalUrlMenu.children).map(child => child.textContent).filter(Boolean);
    assert.deepStrictEqual(canonical(terminalUrlLabels), ['Open URL in a new tab', 'Copy URL', 'Copy tmux selection', 'Copy without indent'], 'terminal URL menu puts the link action first and drops the redundant generic Copy row when the selection already equals the href');
    assert.equal(terminalUrlLabels.includes('Copy'), false, 'terminal URL menu does not show the ambiguous generic Copy row when it would duplicate Copy URL');
    api.showTerminalContextMenuForTest('1', {getSelection: () => ''}, 10, 10, {presetSelection: 'YOmux PR 172', reference: urlReference});
    terminalUrlMenu = terminalContextMenuNode();
    terminalUrlLabels = Array.from(terminalUrlMenu.children).map(child => child.textContent).filter(Boolean);
    assert.deepStrictEqual(canonical(terminalUrlLabels), ['Open URL in a new tab', 'Copy URL', 'Copy selected text', 'Copy tmux selection', 'Copy without indent'], 'terminal URL menu labels the selected-text copy path explicitly when the visible text differs from the href');
    assert.ok(/function appendUrlContextMenuItems\(menu, href, closeMenu, options = \{\}\)[\s\S]*appendContextMenuButton\(menu, openLabel, action\('open-url', openHandler\)[\s\S]*appendContextMenuButton\(menu, localizedLabel\('contextmenu\.copyUrl'[\s\S]*action\('copy-url'[\s\S]*if \(options\.includeSelectedText && selectedText && selectedText !== url\)[\s\S]*appendContextMenuButton\(menu, t\('contextmenu\.copySelectedText'\)/.test(source), 'link menus share one helper that orders the configured open action before copy actions and only shows Copy selected text when the selected text differs from the href');
    terminalCopyApi = loadYomux('?platform=mac', ['1'], 'https:', 'MacIntel');
    fetchCalls = [];
    terminalCopyApi.setFetchForTest((url, options = {}) => {
      fetchCalls.push({url: String(url), method: options.method || 'GET'});
      return new Promise(() => {});
    });
    terminalSelection = '';
    copyShortcutHandler = null;
    clearSelectionCount = 0;
    terminalCopyApi.installTerminalCopyShortcutForTest('1', {
      getSelection: () => terminalSelection,
      clearSelection: () => { clearSelectionCount += 1; },
      attachCustomKeyEventHandler(handler) { copyShortcutHandler = handler; },
    });
    assert.equal(typeof copyShortcutHandler, 'function', 'terminal copy shortcut installs an xterm custom key handler');
    prevented = 0;
    const cmdCResult = copyShortcutHandler({
      type: 'keydown',
      code: 'KeyC',
      key: 'c',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      preventDefault() { prevented += 1; },
    });
    assert.equal(cmdCResult, false, 'Mac Cmd-C with no browser/xterm selection is swallowed instead of reaching the PTY');
    assert.equal(prevented, 1, 'Mac Cmd-C with no browser/xterm selection prevents the terminal default');
    assert.deepStrictEqual(fetchCalls, [], 'Mac Cmd-C with no browser/xterm selection does not ask tmux for copy-mode text');
    for (const [key, code, handled] of [['c', 'KeyI', true], ['j', 'KeyC', false]]) {
      prevented = 0;
      const result = copyShortcutHandler({type: 'keydown', key, code, metaKey: true,
        ctrlKey: false, altKey: false, shiftKey: false, preventDefault() { prevented += 1; }});
      assert.equal(result, !handled, `Dvorak Cmd-${key.toUpperCase()} follows its character in the terminal`);
      assert.equal(prevented, handled ? 1 : 0, 'only the logical Copy shortcut is consumed');
    }
    let domKeydownHandler = null;
    let domKeydownOptions = null;
    let domCopyShortcutHandler = null;
    terminalCopyApi.installTerminalCopyShortcutForTest('1', {
      getSelection: () => '',
      clearSelection: () => { clearSelectionCount += 1; },
      scrollLines() {},
      attachCustomKeyEventHandler(handler) { domCopyShortcutHandler = handler; },
    }, {
      addEventListener(type, handler, options) {
        if (type === 'keydown') {
          domKeydownHandler = handler;
          domKeydownOptions = options;
        }
      },
    });
    assert.equal(typeof domCopyShortcutHandler, 'function', 'terminal DOM guard install keeps xterm handler available');
    assert.equal(domKeydownOptions?.capture, true, 'terminal DOM copy guard is installed in capture phase');
    fetchCalls.length = 0;
    prevented = 0;
    stopped = 0;
    stoppedImmediate = 0;
    domKeydownHandler({
      type: 'keydown',
      code: 'KeyC',
      key: 'c',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      preventDefault() { prevented += 1; },
      stopPropagation() { stopped += 1; },
      stopImmediatePropagation() { stoppedImmediate += 1; },
    });
    assert.equal(prevented, 1, 'terminal DOM copy guard prevents Cmd-C with no browser/xterm selection');
    assert.equal(stopped, 1, 'terminal DOM copy guard stops propagation before Claude/xterm');
    assert.equal(stoppedImmediate, 1, 'terminal DOM copy guard stops sibling handlers before Claude/xterm');
    assert.deepStrictEqual(fetchCalls, [], 'terminal DOM copy guard does not ask tmux for normal Cmd-C');
    for (const key of ['PageUp', 'PageDown']) {
      prevented = 0;
      stopped = 0;
      stoppedImmediate = 0;
      const xtermEvent = {
        type: 'keydown',
        code: key,
        key,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault() {},
        stopPropagation() {},
        stopImmediatePropagation() {},
      };
      assert.equal(domCopyShortcutHandler(xtermEvent), false, `${key} is claimed by the xterm handler for normal-screen tmux history`);
      const terminalEvent = {
        type: 'keydown',
        code: key,
        key,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault() { prevented += 1; },
        stopPropagation() { stopped += 1; },
        stopImmediatePropagation() { stoppedImmediate += 1; },
      };
      domKeydownHandler(terminalEvent);
      assert.equal(prevented, 1, `${key} is claimed by the capture-phase tmux history shortcut`);
      assert.equal(stopped, 1, `${key} does not reach xterm on a normal-screen pane`);
      assert.equal(stoppedImmediate, 1, `${key} stops sibling terminal handlers on a normal-screen pane`);
    }
  });

  test('cross-surface host state 22: focused terminal copy guard claims Cmd-C before Claude/xterm', () => {
    const pcPageApi = loadYomux('', ['1'], 'https:', 'Win32');
    for (const [name, api] of [['Mac', terminalCopyApi], ['PC', pcPageApi]]) {
      for (const key of ['ArrowUp', 'ArrowDown']) {
        let historyPrevented = 0;
        const localTerm = {
          rows: 30,
          scrollLines() {},
        };
        const isMac = name === 'Mac';
        assert.equal(api.handleTerminalTmuxHistoryNavigationKeydownForTest('missing-session', localTerm, {
          type: 'keydown',
          code: key,
          key,
          metaKey: isMac,
          ctrlKey: !isMac,
          altKey: false,
          shiftKey: false,
          preventDefault() { historyPrevented += 1; },
        }), true, `${name} app-modified ${key} is claimed by the tmux history guard`);
        assert.equal(historyPrevented, 1, `${name} app-modified ${key} suppresses browser scrolling`);
        assert.equal(Math.sign(localTerm.pendingWheelScrollLines), key === 'ArrowUp' ? -1 : 1, `${name} app-modified ${key} uses one local terminal page`);
      }
    }
    terminalCopyApi.registerTerminalForTest('1', {
      getSelection: () => '',
      clearSelection: () => { clearSelectionCount += 1; },
    });
    terminalCopyApi.setFocusedTerminal('1');
    fetchCalls.length = 0;
    prevented = 0;
    stopped = 0;
    stoppedImmediate = 0;
    const focusedGuardResult = terminalCopyApi.handleFocusedTerminalCopyShortcutForTest({
      type: 'keydown',
      code: 'KeyC',
      key: 'c',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      preventDefault() { prevented += 1; },
      stopPropagation() { stopped += 1; },
      stopImmediatePropagation() { stoppedImmediate += 1; },
    });
    assert.equal(focusedGuardResult, true, 'focused terminal copy guard claims Cmd-C before Claude/xterm');
    assert.equal(prevented, 1, 'focused terminal window guard prevents Cmd-C before Claude/xterm');
    assert.equal(stopped, 1, 'focused terminal window guard stops propagation before target handlers');
    assert.equal(stoppedImmediate, 1, 'focused terminal window guard stops sibling window handlers');
    assert.deepStrictEqual(fetchCalls, [], 'focused terminal window guard does not ask tmux for normal Cmd-C');
    prevented = 0;
    const tmuxCopyShortcutResult = copyShortcutHandler({
      type: 'keydown',
      code: 'KeyC',
      key: 'c',
      metaKey: true,
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      preventDefault() { prevented += 1; },
    });
    assert.equal(tmuxCopyShortcutResult, false, 'Mac Cmd-Option-C is handled as explicit tmux copy');
    assert.equal(prevented, 1, 'Mac Cmd-Option-C prevents the terminal default');
    assert.deepStrictEqual(fetchCalls, [{url: '/api/tmux-copy-selection?session=1', method: 'POST'}], 'Mac Cmd-Option-C asks tmux for copy-mode text');
    fetchCalls.length = 0;
    prevented = 0;
    clearSelectionCount = 0;
    terminalCopyApi.clearClipboardTextForTest();
    terminalSelection = 'selected xterm text';
    const selectedCmdCResult = copyShortcutHandler({
      type: 'keydown',
      code: 'KeyC',
      key: 'c',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      preventDefault() { prevented += 1; },
    });
    assert.equal(selectedCmdCResult, false, 'Mac Cmd-C with xterm selection is handled by browser copy');
    assert.equal(prevented, 1, 'Mac Cmd-C with xterm selection prevents the terminal default');
    assert.deepStrictEqual(fetchCalls, [], 'Mac Cmd-C with xterm selection does not ask tmux for copy-mode text');
    assert.equal(terminalCopyApi.clipboardTextForTest(), 'selected xterm text', 'Mac Cmd-C with xterm selection writes selected xterm text to clipboardData');
    assert.equal(clearSelectionCount, 1, 'Mac Cmd-C with xterm selection clears xterm selection after copying');
    const insideSelectionNode = {};
    const terminalContainer = {contains: node => node === insideSelectionNode};
    terminalSelection = '';
    terminalCopyApi.setBrowserSelectionForTest('selected browser text', insideSelectionNode);
    terminalCopyApi.installTerminalCopyShortcutForTest('1', {
      getSelection: () => terminalSelection,
      clearSelection: () => { clearSelectionCount += 1; },
      attachCustomKeyEventHandler(handler) { copyShortcutHandler = handler; },
    }, terminalContainer);
    fetchCalls.length = 0;
    prevented = 0;
    clearSelectionCount = 0;
    terminalCopyApi.clearClipboardTextForTest();
    const browserSelectedCmdCResult = copyShortcutHandler({
      type: 'keydown',
      code: 'KeyC',
      key: 'c',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      preventDefault() { prevented += 1; },
    });
    const browserSelectionClearCount = terminalCopyApi.browserSelectionClearCountForTest();
    terminalCopyApi.clearBrowserSelectionForTest();
    assert.equal(browserSelectedCmdCResult, false, 'Mac Cmd-C with browser selection inside the terminal is handled by browser copy');
    assert.equal(prevented, 1, 'Mac Cmd-C with browser selection prevents the terminal default');
    assert.deepStrictEqual(fetchCalls, [], 'Mac Cmd-C with browser selection does not ask tmux for copy-mode text');
    assert.equal(terminalCopyApi.clipboardTextForTest(), 'selected browser text', 'Mac Cmd-C with browser selection writes browser-selected terminal text to clipboardData');
    assert.equal(clearSelectionCount, 1, 'Mac Cmd-C with browser selection clears xterm selection state after copying');
    assert.equal(browserSelectionClearCount, 1, 'Mac Cmd-C with browser selection clears browser selection inside the terminal after copying');
    const cmdArrowEvent = direction => ({
      type: 'keydown',
      code: direction < 0 ? 'ArrowLeft' : 'ArrowRight',
      key: direction < 0 ? 'ArrowLeft' : 'ArrowRight',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() {},
      stopPropagation() {},
      stopImmediatePropagation() {},
    });
    assertPaneTabTraversalRoundTrips = (navApi, label) => {
      const positions = navApi.paneTabTraversalPositionsForTest();
      assert.ok(positions.length >= 2, `${label}: traversal has multiple tabs`);
      assert.equal(navApi.adjacentPaneTabPosition(-1, {item: positions[0].item}), null, `${label}: Cmd-Left stops at the first tab`);
      assert.equal(navApi.adjacentPaneTabPosition(1, {item: positions.at(-1).item}), null, `${label}: Cmd-Right stops at the last tab`);
      for (let index = 0; index < positions.length - 1; index += 1) {
        const current = positions[index];
        const next = positions[index + 1];
        assert.deepStrictEqual(canonical(navApi.adjacentPaneTabPosition(1, {item: current.item})), canonical(next), `${label}: Cmd-Right ${current.item} -> ${next.item}`);
        assert.deepStrictEqual(canonical(navApi.adjacentPaneTabPosition(-1, {item: next.item})), canonical(current), `${label}: Cmd-Left ${next.item} -> ${current.item}`);
        navApi.activatePaneTab(current.slot, current.item, {userInitiated: true});
        assert.equal(navApi.selectAdjacentPaneTab(1, {userInitiated: true}), true, `${label}: selector moves right from ${current.item}`);
        assert.equal(navApi.visualActivePaneItemForTest(), next.item, `${label}: selector lands on ${next.item}`);
        assert.equal(navApi.selectAdjacentPaneTab(-1, {userInitiated: true}), true, `${label}: selector moves left from ${next.item}`);
        assert.equal(navApi.visualActivePaneItemForTest(), current.item, `${label}: selector returns to ${current.item}`);
      }
    };
    assertStaleTerminalHandlerRoundTrips = (navApi, staleSession, label) => {
      let staleHandler = null;
      navApi.installTerminalCopyShortcutForTest(staleSession, {
        getSelection: () => '',
        attachCustomKeyEventHandler(handler) { staleHandler = handler; },
      });
      assert.equal(typeof staleHandler, 'function', `${label}: stale terminal handler was installed`);
      const positions = navApi.paneTabTraversalPositionsForTest();
      for (let index = 0; index < positions.length - 1; index += 1) {
        const current = positions[index];
        const next = positions[index + 1];
        navApi.activatePaneTab(current.slot, current.item, {userInitiated: true});
        assert.equal(staleHandler(cmdArrowEvent(1)), false, `${label}: stale handler owns Cmd-Right from ${current.item}`);
        assert.equal(navApi.visualActivePaneItemForTest(), next.item, `${label}: stale handler lands on ${next.item}`);
        assert.equal(staleHandler(cmdArrowEvent(-1)), false, `${label}: stale handler owns Cmd-Left from ${next.item}`);
        assert.equal(navApi.visualActivePaneItemForTest(), current.item, `${label}: stale handler returns to ${current.item}`);
      }
    };
    const terminalNavApi = loadYomux('?platform=mac', ['1', '2', '3'], 'https:', 'MacIntel');
    const terminalNavEditor = terminalNavApi.fileEditorItemFor('/repo/app/README.md');
    const terminalNavSlots = terminalNavApi.emptyLayoutSlots();
    terminalNavSlots[terminalNavApi.layoutTreeKey] = terminalNavApi.splitNode(
      'row',
      terminalNavApi.leafNode('left'),
      terminalNavApi.splitNode('column', terminalNavApi.leafNode('slot1'), terminalNavApi.leafNode('slot2'), 50),
      50,
    );
    terminalNavSlots.left = terminalNavApi.paneStateWithTabs([terminalNavApi.fileExplorerItemId, '1'], '1');
    terminalNavSlots.slot1 = terminalNavApi.paneStateWithTabs(['2', terminalNavApi.prefsItemId], '2');
    terminalNavSlots.slot2 = terminalNavApi.paneStateWithTabs([terminalNavEditor, '3'], terminalNavEditor);
    terminalNavApi.setLayoutSlotsForTest(terminalNavSlots);
    assert.equal(terminalNavApi.adjacentPaneTabPosition(1, {item: '1'}).item, '2', 'Meta+Right spills from the last tab in a pane to the next pane');
    assert.equal(terminalNavApi.adjacentPaneTabPosition(-1, {item: '1'}).item, terminalNavApi.fileExplorerItemId, 'Meta+Left moves within a mixed pane to the previous non-tmux tab');
    assert.equal(terminalNavApi.adjacentPaneTabPosition(1, {item: '3'}), null, 'Meta+Right stops at the last pane tab instead of wrapping back to the first visible tab');
    const roundTripApi = loadYomux('?platform=mac', ['1', '2', '3'], 'https:', 'MacIntel');
    const roundTripEditorA = roundTripApi.registerFileEditorLayoutItemForTest('/repo/app/README.md');
    const roundTripEditorB = roundTripApi.registerFileEditorLayoutItemForTest('/repo/app/settings.json');
    const roundTripSlots = roundTripApi.emptyLayoutSlots();
    roundTripSlots[roundTripApi.layoutTreeKey] = roundTripApi.splitNode(
      'row',
      roundTripApi.leafNode('left'),
      roundTripApi.splitNode('column', roundTripApi.leafNode('slot1'), roundTripApi.leafNode('slot2'), 50),
      50,
    );
    roundTripSlots.left = roundTripApi.paneStateWithTabs([roundTripApi.fileExplorerItemId, '1', roundTripEditorA], '1');
    roundTripSlots.slot1 = roundTripApi.paneStateWithTabs(['2', roundTripApi.prefsItemId, roundTripEditorB], '2');
    roundTripSlots.slot2 = roundTripApi.paneStateWithTabs(['3'], '3');
    roundTripApi.setLayoutSlotsForTest(roundTripSlots);
    assert.deepStrictEqual(
      canonical(roundTripApi.paneTabTraversalPositionsForTest().map(position => position.item)),
      [roundTripApi.fileExplorerItemId, '1', roundTripEditorA, '2', roundTripApi.prefsItemId, roundTripEditorB, '3'],
      'Meta+Arrow traversal is the pane list expanded as Pane1 tabs, then Pane2 tabs, then Pane3 tabs',
    );
    assertPaneTabTraversalRoundTrips(roundTripApi, 'serialized pane/tab structure');
    const staleRoundTripApi = loadYomux('?platform=mac', ['1', '2', '3'], 'https:', 'MacIntel');
    const staleRoundTripEditorA = staleRoundTripApi.registerFileEditorLayoutItemForTest('/repo/app/README.md');
    const staleRoundTripEditorB = staleRoundTripApi.registerFileEditorLayoutItemForTest('/repo/app/settings.json');
    const staleRoundTripSlots = staleRoundTripApi.emptyLayoutSlots();
    staleRoundTripSlots[staleRoundTripApi.layoutTreeKey] = staleRoundTripApi.splitNode(
      'row',
      staleRoundTripApi.leafNode('left'),
      staleRoundTripApi.splitNode('column', staleRoundTripApi.leafNode('slot1'), staleRoundTripApi.leafNode('slot2'), 50),
      50,
    );
    staleRoundTripSlots.left = staleRoundTripApi.paneStateWithTabs([staleRoundTripApi.fileExplorerItemId, '1', staleRoundTripEditorA], '1');
    staleRoundTripSlots.slot1 = staleRoundTripApi.paneStateWithTabs(['2', staleRoundTripApi.prefsItemId, staleRoundTripEditorB], '2');
    staleRoundTripSlots.slot2 = staleRoundTripApi.paneStateWithTabs(['3'], '3');
    staleRoundTripApi.setLayoutSlotsForTest(staleRoundTripSlots);
    assertStaleTerminalHandlerRoundTrips(staleRoundTripApi, '1', 'stale terminal handler across panes');
    let navShortcutHandler = null;
    terminalNavApi.installTerminalCopyShortcutForTest('1', {
      getSelection: () => '',
      attachCustomKeyEventHandler(handler) { navShortcutHandler = handler; },
    });
    prevented = 0;
    const navRightResult = navShortcutHandler({
      type: 'keydown',
      code: 'ArrowRight',
      key: 'ArrowRight',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() { prevented += 1; },
    });
    assert.equal(navRightResult, false, 'Mac Cmd-Right is handled by the terminal shortcut guard');
    assert.equal(prevented, 1, 'Mac Cmd-Right prevents the terminal/xterm default');
    assert.equal(terminalNavApi.currentSessionActionTarget(), '2', 'Mac Cmd-Right moves from session 1 to the next visible pane tab');
    terminalNavApi.registerTerminalForTest('2', {getSelection: () => ''});
    terminalNavApi.setFocusedTerminal('2');
    prevented = 0;
    stopped = 0;
    stoppedImmediate = 0;
    const focusedNavResult = terminalNavApi.handleFocusedTerminalCopyShortcutForTest({
      type: 'keydown',
      code: 'ArrowLeft',
      key: 'ArrowLeft',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() { prevented += 1; },
      stopPropagation() { stopped += 1; },
      stopImmediatePropagation() { stoppedImmediate += 1; },
    });
    assert.equal(focusedNavResult, true, 'focused terminal capture guard handles Mac Cmd-Left');
    assert.equal(prevented, 1, 'focused terminal Cmd-Left prevents browser/xterm defaults');
    assert.equal(stopped, 1, 'focused terminal Cmd-Left stops propagation before target handlers');
    assert.equal(stoppedImmediate, 1, 'focused terminal Cmd-Left stops sibling handlers');
    assert.equal(terminalNavApi.currentSessionActionTarget(), '1', 'Mac Cmd-Left moves back to the previous visible pane tab');
    screenshotNavApi = loadYomux('?platform=mac', ['8001', '8002', '8003'], 'https:', 'MacIntel');
    screenshotEditor = screenshotNavApi.fileEditorItemFor('/home/tester/yolomux.dev2/tests/TERMINAL_INVENTORY.md');
    screenshotNavSlots = screenshotNavApi.emptyLayoutSlots();
    screenshotNavSlots[screenshotNavApi.layoutTreeKey] = screenshotNavApi.splitNode(
      'row',
      screenshotNavApi.leafNode('left'),
      screenshotNavApi.splitNode(
        'row',
        screenshotNavApi.splitNode('column', screenshotNavApi.leafNode('slot1'), screenshotNavApi.leafNode('slot2'), 66),
        screenshotNavApi.leafNode('slot3'),
        66,
      ),
      20,
    );
  });

  test('cross-surface host state 23: stale terminal capture handles Cmd-Left from an active file tab', () => {
    screenshotNavSlots.left = screenshotNavApi.paneStateWithTabs([screenshotNavApi.fileExplorerItemId], screenshotNavApi.fileExplorerItemId);
    screenshotNavSlots.slot1 = screenshotNavApi.paneStateWithTabs(['8001', screenshotEditor], screenshotEditor);
    screenshotNavSlots.slot2 = screenshotNavApi.paneStateWithTabs(['8002'], '8002');
    screenshotNavSlots.slot3 = screenshotNavApi.paneStateWithTabs(['8003', screenshotNavApi.infoItemId], screenshotNavApi.infoItemId);
    screenshotNavApi.setLayoutSlotsForTest(screenshotNavSlots);
    let screenshotNavShortcutHandler = null;
    screenshotNavApi.installTerminalCopyShortcutForTest('8001', {
      getSelection: () => '',
      attachCustomKeyEventHandler(handler) { screenshotNavShortcutHandler = handler; },
    });
    prevented = 0;
    const fileBackResult = screenshotNavShortcutHandler({
      type: 'keydown',
      code: 'ArrowLeft',
      key: 'ArrowLeft',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() { prevented += 1; },
    });
    assert.equal(fileBackResult, false, 'stale terminal capture handles Cmd-Left from an active file tab');
    assert.equal(prevented, 1, 'stale terminal capture prevents the terminal default from an active file tab');
    assert.equal(screenshotNavApi.activeItemForSide('slot1'), '8001', 'Cmd-Left from TERMINAL_INVENTORY goes to 8001, not the previous pane boundary');
    screenshotNavApi.setFocusedPanelItem(screenshotNavApi.infoItemId);
    screenshotNavShortcutHandler = null;
    screenshotNavApi.installTerminalCopyShortcutForTest('8003', {
      getSelection: () => '',
      attachCustomKeyEventHandler(handler) { screenshotNavShortcutHandler = handler; },
    });
    prevented = 0;
    const infoBackResult = screenshotNavShortcutHandler({
      type: 'keydown',
      code: 'ArrowLeft',
      key: 'ArrowLeft',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() { prevented += 1; },
    });
    assert.equal(infoBackResult, false, 'stale terminal capture handles Cmd-Left from YO!info');
    assert.equal(prevented, 1, 'stale terminal capture prevents the terminal default from YO!info');
    assert.equal(screenshotNavApi.activeItemForSide('slot3'), '8003', 'Cmd-Left from YO!info goes to 8003 instead of reselecting YO!info');
    const noPingPongApi = loadYomux('?platform=mac', ['8002'], 'https:', 'MacIntel');
    const noPingPongSlots = noPingPongApi.emptyLayoutSlots();
    noPingPongSlots[noPingPongApi.layoutTreeKey] = noPingPongApi.leafNode('slot1');
    noPingPongSlots.slot1 = noPingPongApi.paneStateWithTabs(['8002', noPingPongApi.prefsItemId], '8002');
    noPingPongApi.setLayoutSlotsForTest(noPingPongSlots);
    let noPingPongShortcutHandler = null;
    noPingPongApi.installTerminalCopyShortcutForTest('8002', {
      getSelection: () => '',
      attachCustomKeyEventHandler(handler) { noPingPongShortcutHandler = handler; },
    });
    const cmdRightFrom8002 = {
      type: 'keydown',
      code: 'ArrowRight',
      key: 'ArrowRight',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() {},
    };
    assert.equal(noPingPongShortcutHandler(cmdRightFrom8002), false, 'stale terminal capture handles first Cmd-Right from 8002');
    assert.equal(noPingPongApi.activeItemForSide('slot1'), noPingPongApi.prefsItemId, 'first Cmd-Right moves 8002 to Preferences');
    assert.equal(noPingPongShortcutHandler(cmdRightFrom8002), false, 'stale terminal capture still owns the repeated Cmd-Right');
    assert.equal(noPingPongApi.activeItemForSide('slot1'), noPingPongApi.prefsItemId, 'repeated Cmd-Right stops on Preferences instead of toggling back to 8002');
    const renderedOrderApi = loadYomux('?platform=mac', ['8001', '8002', '8003'], 'https:', 'MacIntel');
    const renderedOrderSlots = renderedOrderApi.emptyLayoutSlots();
    renderedOrderSlots[renderedOrderApi.layoutTreeKey] = renderedOrderApi.splitNode(
      'row',
      renderedOrderApi.leafNode('left'),
      renderedOrderApi.splitNode('row', renderedOrderApi.leafNode('slot1'), renderedOrderApi.leafNode('slot3'), 66),
      20,
    );
    renderedOrderSlots.left = renderedOrderApi.paneStateWithTabs([renderedOrderApi.fileExplorerItemId], renderedOrderApi.fileExplorerItemId);
    renderedOrderSlots.slot1 = renderedOrderApi.paneStateWithTabs(['8001', '8002'], '8001');
    renderedOrderSlots.slot3 = renderedOrderApi.paneStateWithTabs(['8003'], '8003');
    renderedOrderApi.setLayoutSlotsForTest(renderedOrderSlots);
    const renderedTab = item => ({dataset: {paneTab: item}});
    const renderedGroup = (slot, left, items) => ({
      getBoundingClientRect: () => ({left, top: 0, width: 300, height: 600}),
      querySelector: selector => selector === '.dockview-panel-content > .panel' ? {dataset: {slot}} : null,
      querySelectorAll: selector => selector === '.dockview-pane-tab' ? items.map(renderedTab) : [],
    });
    renderedOrderApi.gridForTest().querySelectorAll = selector => selector === '.dv-groupview' ? [
      renderedGroup('left', 0, [renderedOrderApi.fileExplorerItemId]),
      renderedGroup('slot1', 400, ['8002', '8001']),
      renderedGroup('slot3', 900, ['8003']),
    ] : [];
    assert.deepStrictEqual(
      canonical(renderedOrderApi.paneTabTraversalPositionsForTest().map(position => position.item)),
      [renderedOrderApi.fileExplorerItemId, '8002', '8001', '8003'],
      'Meta+Arrow traversal follows the rendered Dockview tab order when serialized pane tabs are stale',
    );
    assertPaneTabTraversalRoundTrips(renderedOrderApi, 'rendered Dockview tab order');
    assertStaleTerminalHandlerRoundTrips(renderedOrderApi, '8001', 'stale terminal handler with rendered Dockview tab order');
    assert.equal(renderedOrderApi.adjacentPaneTabPosition(1, {item: renderedOrderApi.fileExplorerItemId}).item, '8002', 'Cmd-Right moves Finder to the first rendered middle tab');
    assert.equal(renderedOrderApi.adjacentPaneTabPosition(-1, {item: '8002'}).item, renderedOrderApi.fileExplorerItemId, 'Cmd-Left moves 8002 back to Finder');
    assert.equal(renderedOrderApi.adjacentPaneTabPosition(1, {item: '8002'}).item, '8001', 'Cmd-Right follows rendered middle tab order');
    assert.equal(renderedOrderApi.adjacentPaneTabPosition(-1, {item: '8001'}).item, '8002', 'Cmd-Left reverses rendered middle tab order');
    assert.equal(renderedOrderApi.adjacentPaneTabPosition(1, {item: '8003'}), null, 'Cmd-Right stops at the last rendered tab instead of wrapping to Finder');
    assert.equal(renderedOrderApi.adjacentPaneTabPosition(-1, {item: renderedOrderApi.fileExplorerItemId}), null, 'Cmd-Left stops at Finder instead of wrapping to the last rendered tab');
    const finderNavApi = loadYomux('?platform=mac', ['1', '2'], 'https:', 'MacIntel');
    const finderNavEditor = finderNavApi.fileEditorItemFor('/repo/app/notes.md');
    const finderNavSlots = finderNavApi.emptyLayoutSlots();
    finderNavSlots[finderNavApi.layoutTreeKey] = finderNavApi.splitNode('row', finderNavApi.leafNode('left'), finderNavApi.leafNode('slot1'), 50);
    finderNavSlots.left = finderNavApi.paneStateWithTabs([finderNavApi.fileExplorerItemId, '1'], finderNavApi.fileExplorerItemId);
    finderNavSlots.slot1 = finderNavApi.paneStateWithTabs([finderNavEditor, '2'], finderNavEditor);
    finderNavApi.setLayoutSlotsForTest(finderNavSlots);
    finderNavApi.setFocusedPanelItem(finderNavApi.fileExplorerItemId);
    assert.equal(finderNavApi.globalShortcutTargetAllowsAppAction(null), true, 'Finder focus is eligible for app-level Meta+Arrow');
    assert.equal(finderNavApi.selectAdjacentPaneTab(1, {userInitiated: true}), true, 'Finder Meta+Right uses the shared pane-tab selector');
    assert.equal(finderNavApi.activeItemForSide('left'), '1', 'Finder Cmd-Right moves to the next tab in the same pane');
    const cmActive = {closest: selector => selector === '.cm-editor' ? cmActive : null};
    finderNavApi.setDocumentActiveElementForTest(cmActive);
    finderNavApi.setFocusedPanelItem('1');
    assert.equal(finderNavApi.globalShortcutTargetAllowsAppAction(null), false, 'Cmd-Right remains native line navigation inside the code editor');
    assert.equal(finderNavApi.activeItemForSide('left'), '1', 'editor Cmd-Right does not move app pane tabs');
    fetchCalls.length = 0;
    prevented = 0;
    clearSelectionCount = 0;
    terminalSelection = '';
    const ctrlCResult = copyShortcutHandler({
      type: 'keydown',
      code: 'KeyC',
      key: 'c',
      metaKey: false,
      ctrlKey: true,
      altKey: false,
      preventDefault() { prevented += 1; },
    });
    assert.equal(ctrlCResult, true, 'Ctrl-C with no xterm selection still reaches the PTY as SIGINT');
    assert.equal(prevented, 0, 'Ctrl-C with no selection does not prevent the terminal default');
    assert.deepStrictEqual(fetchCalls, [], 'Ctrl-C with no selection does not hit the tmux copy bridge');
    assert.equal(clearSelectionCount, 0, 'Ctrl-C fallthrough does not mutate xterm selection state');
    assert.equal(source.includes("key === 'k' && platformActionAllowed"), false, 'Cmd+K no longer opens the command palette');
    assert.ok(source.includes("!mod && globalShortcutTargetAllowsAppAction(event.target) && (event.key === '?'"), 'question-mark shortcut does not fire while typing in editors or terminals');
    assert.equal(api.appModifier({ctrlKey: true, metaKey: false, altKey: false}), true, 'PC app modifier is Ctrl');
    assert.equal(api.appModifier({ctrlKey: false, metaKey: true, altKey: false}), false, 'PC app modifier ignores Cmd/meta');
    const macShortcutApi = loadYomux('?platform=mac', ['1'], 'http:', 'MacIntel');
    assert.equal(macShortcutApi.appModifier({ctrlKey: false, metaKey: true, altKey: false}), true, 'Mac app modifier is Cmd');
    assert.equal(macShortcutApi.appModifier({ctrlKey: true, metaKey: false, altKey: false}), false, 'Mac app modifier reserves Ctrl for tmux');
    assert.equal(macShortcutApi.appShortcutText('B'), '⌘+B');
    const pcOverrideShortcutApi = loadYomux('?platform=pc', ['1'], 'http:', 'MacIntel');
    assert.equal(pcOverrideShortcutApi.appShortcutText('B'), 'Ctrl+B', 'platform override can force PC shortcut labels');
    assert.ok(Number.isFinite(api.fuzzySubsequenceScore('xy', 'hello X and blah Y')), 'fuzzy matcher allows ordered gaps');
    assert.equal(Number.isFinite(api.fuzzySubsequenceScore('xz', 'hello X and blah Y')), false, 'fuzzy matcher rejects missing characters');
    assert.ok(api.fuzzySearchScore('hel', ['helloXandYyy']) > api.fuzzySearchScore('hel', ['h e l']), 'fuzzy matcher ranks contiguous matches higher');
    assert.ok(api.fuzzySearchScore('2223', ['ABC-2223']) > api.fuzzySearchScore('2223', ['hello22 23']), 'fuzzy matcher ranks raw contiguous numeric matches above separated numeric runs');
    assert.ok(api.fuzzySearchScore('2223', ['ABC-2223']) > api.fuzzySearchScore('2223', ['2-2-2-3']), 'fuzzy matcher ranks raw contiguous numeric matches above punctuation-separated numeric runs');
    assert.ok(api.fuzzySearchScore('READ', ['README.md']) > api.fuzzySearchScore('READ', ['src/README.md']), 'fuzzy matcher prefers primary field prefixes');
    assert.ok(api.fuzzySearchScore('yoagent', ['YO!Agent']) > api.fuzzySearchScore('yoagent', ['1', 'y o agent in details']), 'punctuation-insensitive label prefixes beat scattered detail matches');
    assert.deepStrictEqual(Array.from(api.fuzzySubsequenceMatch('xy', 'helloXandYyy').indexes), [5, 9], 'fuzzy matcher exposes matched indexes for result highlighting');
    assert.ok(api.fuzzyHighlightHtml('xy', 'helloXandYyy').includes('<mark class="fuzzy-match">X</mark>'), 'palette results highlight matched characters');
    assert.ok(api.fuzzyHighlightHtml('xy', 'helloXandYyy', {markClass: 'info-tree-search-match'}).includes('<mark class="info-tree-search-match">X</mark>'), 'shared fuzzy highlighter supports the Info tree mark class without a second matcher');
    const w5kPath = '~/vortex/notes/w5k/2026.md';
    assert.deepStrictEqual(Array.from(api.fuzzySubsequenceMatch('w5k', w5kPath).indexes), [15, 16, 17], 'fuzzy matcher selects the actual contiguous path occurrence instead of an earlier scattered subsequence');
    assert.ok(api.fuzzyHighlightHtml('w5k', w5kPath).includes('notes/<mark class="fuzzy-match">w5k</mark>/2026.md'), 'Quick Open highlights the contiguous w5k directory match rather than the t in notes');
    const stableId = api.sessionScopedIdForTest('test.stable-id', () => 'created-id');
    assert.equal(stableId, 'created-id', 'shared ID helper creates a missing session ID');
    assert.equal(api.sessionScopedIdForTest('test.stable-id', () => 'other-id'), 'created-id', 'shared ID helper preserves the existing ID');
    assert.equal(api.sessionStorageValueForTest('test.stable-id'), 'created-id', 'shared ID helper persists the created ID');
    const previewSource = fs.readFileSync('static_src/js/yomux/89_preview_renderers.js', 'utf8');
    assert.ok(/function previewFileActionLinks\(path,[\s\S]*rawFileUrl\(path\)[\s\S]*noopener noreferrer[\s\S]*rawFileDownloadUrl\(path\)/.test(previewSource), 'one preview-link helper owns safe Open and Download URLs');
    assert.ok(/previewFileActionLinks\(path, \{leadingSeparator: detailText \? ' · ' : ''\}\)/.test(previewSource) && /previewFileActionLinks\(path, \{leadingSeparator: ' '\}\)/.test(fs.readFileSync('static_src/js/yomux/88_markdown_preview.js', 'utf8')), 'general and Markdown preview fallbacks reuse the shared link helper');
    assert.ok(api.fuzzyHighlightHtml('10144', '#10144').includes('<mark class="fuzzy-match">10144</mark>'), 'contiguous fuzzy matches render as one box');
    assert.equal(api.commandPaletteMatches({group: 'Tabs', label: 'helloXandYyy', detail: ''}, 'xy'), true, 'command palette uses fuzzy matching');
    assert.equal(api.commandPaletteMatches({group: 'Tabs', label: 'helloXandYyy', detail: ''}, 'xz'), false, 'command palette rejects non-matches');
    assert.ok(api.searchRankWeights.paneNameContiguous.files > api.searchRankWeights.domainPrior.files.file, 'Cmd-P gives a contiguous pane name match priority over a comparable file match');
    assert.ok(api.searchRankWeights.domainPrior.command.pane > api.searchRankWeights.domainPrior.command.file, 'Shift-Cmd-P domain weights rank panes before files for comparable matches');
    assert.ok(
      api.commandPaletteItemScore({group: 'Tabs', label: 'YO!Agent', detail: '', searchFields: ['YO!Agent']}, 'yoagent') >
        api.commandPaletteItemScore({group: 'Tabs', label: '1', detail: 'y o agent buried in details', searchFields: ['1', 'y o agent buried in details']}, 'yoagent'),
      'command palette ranks YO!Agent first for punctuation-insensitive prefix queries'
    );
    const fileCandidate = (label, options = {}) => {
      const path = options.path || `/repo/current/${label}`;
      return {category: 'file', group: 'Files', label, detail: path, path, key: `file:${path}`, mtime: options.mtime || 0, sortBonus: options.sortBonus || 0, searchFields: [label, path]};
    };
    const commandCandidate = label => ({category: 'command', group: 'Menu', label, detail: '', searchFields: [label]});
    const prefixRankScores = [
      commandCandidate('new code'),
      commandCandidate('new Codex'),
      commandCandidate('Codex new'),
      commandCandidate('brandnew codebase'),
      fileCandidate('working_empty_prompt_below_counter__claude-code-2.1.186_20260623.yaml', {sortBonus: 1000000}),
    ].map(item => api.commandPaletteItemScore(item, 'new code'));
    assert.ok(prefixRankScores[0] > prefixRankScores[1], 'exact labels outrank ordered word prefixes');
    assert.ok(prefixRankScores[1] > prefixRankScores[2], 'ordered word prefixes outrank unordered word prefixes');
    assert.ok(prefixRankScores[2] > prefixRankScores[3], 'unordered word prefixes outrank contiguous embedded matches');
    assert.ok(prefixRankScores[3] > prefixRankScores[4], 'contiguous embedded matches outrank scattered matches even with a strong file bonus');
    const paneCandidate = (label, options = {}) => ({category: 'pane', group: 'Tabs', label, detail: options.detail || '', key: `pane:${label}`, mtime: options.mtime || 0, searchFields: [label, options.detail || '']});
    assert.ok(
      api.commandPaletteItemScore(paneCandidate('2', {detail: 'keivenchang/ABC-2223__zephyrus-reasoning-end-token-stream-split'}), '2223', {surface: 'files'}) >
        api.commandPaletteItemScore(fileCandidate('hello22 23.md'), '2223', {surface: 'files', focusedRepoRoots: ['/repo/current']}),
      'Cmd-P ranks contiguous branch-number matches above scattered numeric file-name matches'
    );
    assert.ok(
      api.commandPaletteItemScore(paneCandidate('2', {detail: 'keivenchang/ABC-2223__zephyrus-reasoning-end-token-stream-split'}), '2223', {surface: 'files'}) >
        api.commandPaletteItemScore(fileCandidate('2-2-2-3.md'), '2223', {surface: 'files', focusedRepoRoots: ['/repo/current']}),
      'Cmd-P ranks contiguous branch-number matches above punctuation-separated numeric file-name matches'
    );
    rankValues = (surface, query, candidates, options = {}) => api.commandPaletteRankItems(candidates, query, {
      surface,
      nowSeconds: options.nowSeconds || 300,
      focusedRepoRoots: options.focusedRepoRoots || ['/repo/current'],
    }).map(options.value || (item => item.label));
    const sixCandidates = [
      fileCandidate('6.md'),
      fileCandidate('6-plan.md'),
      fileCandidate('a6.txt'),
      paneCandidate('6 Fix same-strip'),
    ];
    const fileHeavySixCandidates = [
      fileCandidate('6-00.md'),
      fileCandidate('6-01.md'),
      fileCandidate('6-02.md'),
      fileCandidate('6-03.md'),
      fileCandidate('6-04.md'),
      fileCandidate('6-05.md'),
      paneCandidate('6 Fix same-strip'),
      fileCandidate('a6.txt'),
    ];
    const claudeCandidates = [paneCandidate('claude'), fileCandidate('claude_notes.md')];
    rankingCases = [
      {
        name: 'Cmd-P ranks a contiguous pane name before anchored files',
        surface: 'files',
        query: '6',
        candidates: sixCandidates,
        expected: ['6 Fix same-strip', '6.md', '6-plan.md', 'a6.txt'],
      },
      {
        name: 'Cmd-P keeps a matching pane mixed into a file-heavy first screen',
        surface: 'files',
        query: '6',
        candidates: fileHeavySixCandidates,
        expected: ['6 Fix same-strip', '6-00.md', '6-01.md', '6-02.md', '6-03.md'],
        limit: 5,
      },
      {
        name: 'Shift-Cmd-P ranks the anchored pane before anchored files',
        surface: 'command',
        query: '6',
        candidates: sixCandidates,
        expected: ['6 Fix same-strip', '6.md', '6-plan.md', 'a6.txt'],
      },
      {
        name: 'contiguous matches beat scattered subsequences',
        surface: 'files',
        query: '123',
        candidates: [fileCandidate('hello 123'), fileCandidate('1 a 2 b 3 c')],
        expected: ['hello 123', '1 a 2 b 3 c'],
      },
      {
        name: 'newer mtime wins among comparable file matches',
        surface: 'files',
        query: '123',
        candidates: [fileCandidate('x 123 y', {mtime: 200}), fileCandidate('z 123 y', {mtime: 100})],
        expected: ['x 123 y', 'z 123 y'],
      },
      {
        name: 'focused repo affinity wins only among comparable matches',
        surface: 'files',
        query: 'target',
        candidates: [
          fileCandidate('target.md', {path: '/other/repo/target.md', mtime: 100}),
          fileCandidate('target.md', {path: '/repo/current/target.md', mtime: 100}),
        ],
        expected: ['/repo/current/target.md', '/other/repo/target.md'],
        value: item => item.path,
      },
      {
        name: 'anchored old match beats non-anchored new match',
        surface: 'files',
        query: 'ab',
        candidates: [fileCandidate('ab.md', {mtime: 1}), fileCandidate('x-ab.md', {mtime: 299})],
        expected: ['ab.md', 'x-ab.md'],
      },
      {
        name: 'repo affinity never rescues a weaker scattered match',
        surface: 'files',
        query: '123',
        candidates: [
          fileCandidate('hello 123', {path: '/other/repo/hello-123.md'}),
          fileCandidate('1 a 2 b 3 c', {path: '/repo/current/scattered.md'}),
        ],
        expected: ['hello 123', '1 a 2 b 3 c'],
      },
      {
        name: 'word-start anchored match beats mid-word match',
        surface: 'files',
        query: 'do',
        candidates: [fileCandidate('docs/'), fileCandidate('weirdo')],
        expected: ['docs/', 'weirdo'],
      },
      {
        name: 'Shift-Cmd-P ranks matching panes before files',
        surface: 'command',
        query: 'claude',
        candidates: claudeCandidates,
        expected: ['claude', 'claude_notes.md'],
      },
      {
        name: 'Cmd-P ranks a contiguous matching pane name before files',
        surface: 'files',
        query: 'claude',
        candidates: claudeCandidates,
        expected: ['claude', 'claude_notes.md'],
      },
      {
        name: 'empty Cmd-P file results sort by recency',
        surface: 'files',
        query: '',
        candidates: [fileCandidate('old.md', {mtime: 100}), fileCandidate('new.md', {mtime: 200})],
        expected: ['new.md', 'old.md'],
      },
      {
        name: 'empty Shift-Cmd-P pane results sort by recency',
        surface: 'command',
        query: '',
        candidates: [paneCandidate('old pane', {mtime: 100}), paneCandidate('new pane', {mtime: 200})],
        expected: ['new pane', 'old pane'],
      },
    ];
  });

  test('cross-surface host state 24: YO!info, YO!Agent, Finder, Search & Runs, and Preferences are standalone virtual tabs', () => {
    for (const row of rankingCases) {
      const actual = [...rankValues(row.surface, row.query, row.candidates, row)];
      assert.deepStrictEqual(row.limit ? actual.slice(0, row.limit) : actual, row.expected, row.name);
    }
    // YO!info, YO!Agent, Finder, Search & Runs, and Preferences are standalone virtual tabs.
    api.setClientSettingsPatchForTest({general: {enable_experimental_features: true}});
    const paletteItems = api.commandPaletteCommandItems();
    const expectedVirtualLabels = [api.infoItemId, api.yoagentItemId, api.fileExplorerItemId, api.searchHistoryItemId, api.prefsItemId].map(api.itemLabel);
    const paletteVirtualLabels = paletteItems.filter(item => item.group === 'Tabs' && expectedVirtualLabels.includes(item.label));
    assert.equal(paletteVirtualLabels.length, expectedVirtualLabels.length, 'command palette lists each virtual tab once');
    assert.equal(expectedVirtualLabels.every(label => paletteVirtualLabels.some(item => item.label === label)), true, 'command palette includes all virtual tabs');
    assert.equal(paletteVirtualLabels.every(item => item.group === 'Tabs'), true, 'virtual tab palette entries come from the Tabs group, not duplicate menu commands');
    assert.equal(paletteItems.some(item => item.targetItem === '__changes__'), false, 'retired standalone Differ is absent from the command palette');
    assert.ok(paletteItems.some(item => item.group === 'Tabs' && item.targetItem === api.yoagentItemId), 'YO!Agent is a standalone palette tab');
    const finderPaletteItem = paletteItems.find(item => item.targetItem === api.fileExplorerItemId);
    assert.ok(finderPaletteItem, 'command palette has a Finder/File Explorer tab row');
    assert.ok(
      api.commandPaletteItemScore(finderPaletteItem, 'File') > api.commandPaletteItemScore(api.fileQuickOpenItem('/repo/app/File.md'), 'File'),
      'typing File in the command palette promotes Finder/File Explorer above ordinary file matches'
    );
    api.setFileQuickOpenCandidatesForTest('/repo/app', [
      {name: 'helloXandYyy.py', path: '/repo/app/src/helloXandYyy.py', relative_path: 'src/helloXandYyy.py'},
    ]);
    const quickItem = api.fileQuickOpenItems().find(item => item.label === 'helloXandYyy.py');
    assert.ok(quickItem, 'file quick-open uses the same command-palette item shell');
    assert.equal(api.commandPaletteMatches(quickItem, 'xy'), true, 'file quick-open uses fuzzy matching');
  });

  registerCrossSurfaceQuickOpenSuite(test);

  test('the redundant per-tick full re-query is retired for one delta path plus one explicit repair', () => {
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    // Step 8: an index-status transition / published-generation tick no longer re-issues the whole
    // query. The old `applyFileIndexStatusPayload(...) -> requeryOpenFileQuickOpenForIndexChange()`
    // per-tick call is gone; the warming-timer full-search owner is gone too.
    assert.ok(!/publishedGeneration > previousPublished\) requeryOpenFileQuickOpenForIndexChange/.test(source),
      'applyFileIndexStatusPayload no longer re-issues the full query on every index tick');
    assert.ok(!/scheduleFileQuickOpenIndexRetry/.test(source), 'the warming-timer full re-query owner is retired');
    // The incremental delta path and the single explicit repair helper both exist.
    assert.ok(/handleFileSearchProgressSignal/.test(source), 'the search_progress signal drives the incremental delta path');
    assert.ok(/&cursor=\$\{encodeURIComponent\(deltaRoot\.cursor\)\}/.test(source), 'delta reads issue a cursor-scoped /api/batch/search request');
    // Exactly one explicit full-snapshot repair helper survives.
    const repairDefs = (source.match(/function requeryOpenFileQuickOpenForIndexChange/g) || []).length;
    assert.equal(repairDefs, 1, 'exactly one explicit snapshot-repair helper remains');
  });

  test('quick-open ranks local numbered DOIT files over fuzzy indexed paths', () => {
  const doitApi = loadYomux('', ['1']);
  doitApi.setFileQuickOpenCandidatesForTest('/repo/yolomux', [
    {name: 'websocket.py', path: '/repo/yolomux/yomux_lib/websocket.py', relative_path: 'yomux_lib/websocket.py', kind: 'file'},
    {name: 'DOIT.53.md', path: '/repo/yolomux/DOIT.53.md', relative_path: 'DOIT.53.md', kind: 'file'},
    {name: 'DOIT.parser-performance-v2-audit.md', path: '/repo/yolomux/parser-toolkits/DOIT.parser-performance-v2-audit.md', relative_path: 'parser-toolkits/DOIT.parser-performance-v2-audit.md', kind: 'file'},
    {name: 'DOIT.51.md', path: '/repo/yolomux/DOIT.51.md', relative_path: 'DOIT.51.md', kind: 'file'},
    {name: 'events.py', path: '/repo/yolomux/yomux_lib/events.py', relative_path: 'yomux_lib/events.py', kind: 'file'},
  ]);
  doitApi.setCommandPaletteStateForTest('files', 'DOIT:');
  assert.equal(doitApi.fileQuickOpenSearchText('DOIT:'), 'DOIT', 'file quick-open ignores a trailing colon with no line number');
  assert.equal(doitApi.commandPaletteSearchQuery(), 'DOIT', 'command palette scores the normalized file query');
  const doitRows = doitApi.commandPaletteItems()
    .filter(item => item.category === 'file')
    .map((item, index) => ({...item, index, score: doitApi.commandPaletteItemScore(item, 'DOIT')}))
    .filter(item => Number.isFinite(item.score))
    .sort((left, right) => right.score - left.score || left.label.localeCompare(right.label) || left.index - right.index)
    .map(item => item.label);
  assert.deepStrictEqual(canonical(doitRows.slice(0, 2)), ['DOIT.51.md', 'DOIT.53.md'], 'DOIT-numbered files stay contiguous for a DOIT: query');
  doitApi.setFileQuickOpenCandidatesForTest('/repo/yolomux', [
    {name: 'DOIT.53.md', path: '/repo/yolomux/DOIT.53.md', relative_path: 'DOIT.53.md', kind: 'file'},
    {name: 'report.html', path: '/home/test/vortex/commits/logs/BA01C8.51e42e397/report.html', relative_path: 'commits/logs/BA01C8.51e42e397/report.html', indexed_root: '/home/test/vortex', kind: 'file'},
  ]);
  doitApi.setCommandPaletteStateForTest('files', 'DOIT.53');
  const exactDoitRows = doitApi.commandPaletteItems()
    .filter(item => item.category === 'file')
    .map((item, index) => ({...item, index, score: doitApi.commandPaletteItemScore(item, 'DOIT.53')}))
    .filter(item => Number.isFinite(item.score))
    .sort((left, right) => right.score - left.score || left.index - right.index);
  assert.equal(exactDoitRows[0]?.label, 'DOIT.53.md', 'S15: exact local DOIT.53.md stays first for a dotted filename query');
  assert.equal(exactDoitRows.some(item => item.label === 'report.html'), false, 'S15: external indexed full-path-only fuzzy noise is hidden for dotted filename queries');
  });
  test('external indexed search cannot assemble a filename match across unrelated path segments', () => {
  const indexedApi = loadYomux('', ['1']);
  const indexedRoot = '/Users/test/Library/Mobile Documents/com~apple~CloudDocs/ChangDerFamily';
  const scatteredPath = `${indexedRoot}/c/o/n/s/u/m/e/r-/l/a/w/s/Unit-2-Test-Attempt-review.pdf`;
  assert.ok(indexedApi.fuzzySubsequenceMatch('consumer-laws', scatteredPath), 'the generic fuzzy matcher reproduces the scattered full-path false positive');
  indexedApi.setFileQuickOpenCandidatesForTest('/repo/yolomux', [
    {name: 'consumer-laws.md', path: `${indexedRoot}/shared docs/consumer-laws.md`, relative_path: 'shared docs/consumer-laws.md', indexed_root: indexedRoot, kind: 'file'},
    {name: 'Unit-2-Test-Attempt-review.pdf', path: scatteredPath, relative_path: 'c/o/n/s/u/m/e/r-/l/a/w/s/Unit-2-Test-Attempt-review.pdf', indexed_root: indexedRoot, kind: 'file'},
  ]);
  indexedApi.setCommandPaletteStateForTest('files', 'consumer-laws');
  const indexedRows = indexedApi.fileQuickOpenItems().filter(item => item.category === 'file');
  assert.deepStrictEqual(canonical(indexedRows.map(item => item.label)), ['consumer-laws.md'], 'external indexed results require a fuzzy match within one filename or relative-path segment');
  const html = indexedApi.commandPaletteResultsHtmlForTest();
  assert.ok(html.includes(`class="command-palette-group" title="Indexed ${indexedRoot}"`), 'the clipped indexed-root group preserves its full path as a hover title');
  });
  test('quick-open restricts DOIT family search to sibling YOmux worktrees', () => {
  const doitFamilyApi = loadYomux('', ['1']);
  assert.deepStrictEqual(canonical(doitFamilyApi.fileQuickOpenExtraRootsForSearchQuery('DOIT')), ['/home/test'], 'DOIT queries search the current YOmux workdir family parent');
  doitFamilyApi.setFileQuickOpenCandidatesForTest('/home/test/yolomux.dev3', [
    {name: 'DOIT.64.md', path: '/home/test/yolomux.dev1/DOIT.64.md', relative_path: 'yolomux.dev1/DOIT.64.md', indexed_root: '/home/test', kind: 'file'},
    {name: 'DOIT.57.md', path: '/home/test/yolomux.dev2/DOIT.57.md', relative_path: 'yolomux.dev2/DOIT.57.md', indexed_root: '/home/test', kind: 'file'},
    {name: 'DOIT.parser-performance-v2-audit.md', path: '/home/test/vortex/parser-toolkits/DOIT.parser-performance-v2-audit.md', relative_path: 'parser-toolkits/DOIT.parser-performance-v2-audit.md', indexed_root: '/home/test/vortex', kind: 'file'},
    {name: '75_dockview_layout.js', path: '/home/test/yolomux.dev3/static_src/js/yomux/75_dockview_layout.js', relative_path: 'static_src/js/yomux/75_dockview_layout.js', indexed_root: '/home/test/yolomux.dev3', kind: 'file'},
  ]);
  doitFamilyApi.setCommandPaletteStateForTest('files', 'DOIT');
  const doitFamilyPaths = doitFamilyApi.fileQuickOpenItems()
    .filter(item => item.category === 'file')
    .map(item => item.path);
  assert.deepStrictEqual(canonical(doitFamilyPaths), ['/home/test/yolomux.dev1/DOIT.64.md', '/home/test/yolomux.dev2/DOIT.57.md'], 'DOIT quick-open keeps YOmux sibling docs and drops indexed Vortex/fuzzy path noise');
  });
  test('cross-surface host state 25: C15 follow-up: cmd-P path mode offers a pinned "Open folder in Finder" row (Enter opens...', () => {
    assert.deepStrictEqual(
      canonical(api.cursorStyleFileReference('/home/tester/yolomux.dev1/20260609-001.png', {imageIndex: 1})),
      {label: '[Image #1]', detail: "'/home/tester/yolomux.dev1/20260609-001.png'"},
      'file quick-open can render image hits in Popular IDE-style reference form'
    );
    assert.deepStrictEqual(
      canonical(api.cursorStyleFileReference("/home/test/with spaces/[draft] it's $fine.png", {imageIndex: 7})),
      {label: '[Image #7]', detail: "'/home/test/with spaces/[draft] it'\\''s $fine.png'"},
      'Search image references shell-quote paths with spaces and shell-special characters'
    );
    api.setFileQuickOpenCandidatesForTest('/home/tester/yolomux.dev1', [
      {name: '20260609-001.png', path: '/home/tester/yolomux.dev1/20260609-001.png', relative_path: '20260609-001.png', kind: 'file'},
      {name: '20260609-002.png', path: '/home/tester/yolomux.dev1/20260609-002.png', relative_path: '20260609-002.png', kind: 'file'},
      {name: "[draft] it's $fine.png", path: "/home/tester/yolomux.dev1/screens with spaces/[draft] it's $fine.png", relative_path: "screens with spaces/[draft] it's $fine.png", kind: 'file'},
    ]);
    const imageItems = api.fileQuickOpenItems().filter(item => item.key.includes('20260609-00'));
    assert.deepStrictEqual(canonical(imageItems.map(item => item.label)), ['[Image #1]', '[Image #2]'], 'Search image results use Popular IDE-style image numbering');
    assert.equal(imageItems[0].detail, "'/home/tester/yolomux.dev1/20260609-001.png'", 'Search image result details show the quoted absolute path');
    const specialImageItem = api.fileQuickOpenItems().find(item => item.path.includes('[draft]'));
    assert.equal(specialImageItem.detail, "'/home/tester/yolomux.dev1/screens with spaces/[draft] it'\\''s $fine.png'", 'Search image result details safely quote special-character paths');
    // C15 follow-up: cmd-P path mode offers a pinned "Open folder in Finder" row (Enter opens the typed
    // directory), while a subfolder entry descends and a file entry opens.
    api.setFileQuickOpenCandidatesForTest('/repo/app', [
      {name: 'vortex', path: '/repo/app/vortex', relative_path: 'vortex', kind: 'dir'},
      {name: 'build.sh', path: '/repo/app/build.sh', relative_path: 'build.sh', kind: 'file'},
    ]);
    api.setCommandPaletteStateForTest('files', '/repo/app/');
    const pathItems = api.fileQuickOpenItems();
    const openFolder = pathItems.find(item => item.pinTop);
    assert.ok(openFolder, 'C15: path mode offers a pinned Open-folder row');
    assert.equal(openFolder.detail, '/repo/app', 'C15: the Open-folder row targets the listed directory');
    assert.equal(typeof openFolder.run, 'function', 'C15: the Open-folder row opens the directory');
    api.setCommandPaletteStateForTest('files', '/tmp/yolomux-paste-options-popup.png');
    const exactPathItems = api.fileQuickOpenItems();
    assert.equal(exactPathItems[0].path, '/tmp/yolomux-paste-options-popup.png', 'absolute file path input pins the exact file as the Enter target');
    assert.equal(exactPathItems[0].label, 'Open image yolomux-paste-options-popup.png', 'absolute image path input labels the pinned row as an image open');
    assert.ok(exactPathItems.some(item => item.key === 'open-folder:/tmp'), 'absolute file path input still offers the parent folder row');
    const dirEntry = pathItems.find(item => item.label === 'vortex/');
    assert.ok(dirEntry && !dirEntry.pinTop, 'C15: a subfolder entry is a normal (descend) row, not pinned');
    // Bug fix: path-mode list entries (no indexed_root) must group under "Files", NOT "Indexed /" — the
    // empty indexed_root used to normalize to '/' and mislabel every directory row as indexed.
    assert.equal(dirEntry.group, 'Files', 'path-mode directory rows are grouped under Files, not mislabeled Indexed');
    assert.equal(pathItems.find(item => item.label === 'build.sh')?.group, 'Files', 'path-mode file rows are grouped under Files');
    // Typing an exact subdir name targets that subfolder for opening.
    api.setCommandPaletteStateForTest('files', '/repo/app/vortex');
    assert.equal(api.fileQuickOpenItems().find(item => item.pinTop).detail, '/repo/app/vortex', 'C15: an exact subdir name targets that subfolder');
    api.setCommandPaletteStateForTest('files', '');
    assert.equal(api.fileQuickOpenRootForSearch(), '/home/test/yolomux.dev', 'file quick-open defaults to the active repo root when no session cwd is known');
    api.setTranscriptInfoForTest('1', {project: {git: {root: '/repo/workspace'}}, selected_pane: {current_path: '/repo/workspace/src'}});
    api.setFocusedPanelItem('1');
    assert.equal(api.fileQuickOpenRootForSearch(), '/repo/workspace', 'file quick-open searches the workspace root when tmux is inside a repo');
    fileRootApi = loadYomux('', ['1']);
    fileRootApi.setTranscriptInfoForTest('1', {project: {git: {root: '/repo/workspace'}}, selected_pane: {current_path: '/repo/workspace/src'}});
    fileRootApi.setFocusedPanelItem('1');
    const activeMdPath = '/home/test/yolomux.dev/DOIT.54.md';
    const activeMdItem = fileRootApi.fileEditorItemFor(activeMdPath);
    const activeFileSlots = fileRootApi.emptyLayoutSlots();
    activeFileSlots.left = fileRootApi.paneStateWithTabs([activeMdItem], activeMdItem);
    fileRootApi.setOpenFileStateForTest(activeMdPath, {kind: 'text', gitRoot: '/home/test/yolomux.dev'});
    fileRootApi.setLayoutSlotsForTest(activeFileSlots);
    fileRootApi.setFocusedPanelItem(activeMdItem);
    assert.equal(fileRootApi.fileQuickOpenRootForSearch(), '/home/test/yolomux.dev', 'file quick-open uses the focused file editor repo before the last tmux cwd');
    assert.equal(fileRootApi.fileQuickOpenRootForFile('/home/test/yolomux.dev/src/file.js'), '/home/test/yolomux.dev/src', 'unloaded files fall back to their containing directory');
    api.setFileExplorerIndexedDirsForTest(['/repo/tools', '/repo/tools/src', '/repo/other']);
    assert.equal(api.fileExplorerDirectoryIsIndexed('/repo/tools'), true, 'Finder indexed directories are tracked by exact path');
    assert.equal(api.fileExplorerDirectoryIsIndexed('/repo/tools/src'), false, 'Finder compacts redundant child index marks under an indexed ancestor');
    assert.deepStrictEqual(canonical(api.fileQuickOpenRootsForSearch('/repo/workspace')), ['/repo/workspace', '/repo/other', '/repo/tools'], 'file quick-open adds indexed Finder directories and compacts nested search roots');
    assert.equal(api.fileQuickOpenScopeLabel('/repo/workspace'), '/repo/workspace + 2 indexed roots', 'file quick-open placeholder summarizes indexed search scope with the plural locale family');
    const localizedScopeApi = loadYomux('', ['1']);
    localizedScopeApi.i18nSetCatalogForTest('fr', {
      'palette.scope.indexedRoot.one': '{path} + {count} racine indexée',
      'palette.scope.indexedRoot.other': '{path} + {count} racines indexées',
    });
    localizedScopeApi.setActiveLocaleForTest('fr');
    localizedScopeApi.setFileExplorerIndexedDirsForTest(['/repo/tools']);
    assert.equal(localizedScopeApi.fileQuickOpenScopeLabel('/repo/workspace'), '/repo/workspace + 1 racine indexée', 'quick-open scope selects the localized singular indexed-root form');
    localizedScopeApi.setFileExplorerIndexedDirsForTest(['/repo/tools', '/repo/other']);
    assert.equal(localizedScopeApi.fileQuickOpenScopeLabel('/repo/workspace'), '/repo/workspace + 2 racines indexées', 'quick-open scope selects the localized plural indexed-root form');
    api.setFileQuickOpenCandidatesForTest('/repo/workspace', [
      {name: 'target.md', path: '/home/test/vortex/notes/target.md', relative_path: 'target.md', indexed_root: '/home/test/vortex/notes'},
      {name: 'target.md', path: '/repo/workspace/docs/target.md', relative_path: 'docs/target.md', indexed_root: '/repo/workspace'},
    ]);
    const priorityItems = api.fileQuickOpenItems().filter(item => item.label === 'target.md');
    const contextItem = priorityItems.find(item => item.key === 'file:/repo/workspace/docs/target.md');
    const indexedItem = priorityItems.find(item => item.key === 'file:/home/test/vortex/notes/target.md');
    assert.ok(contextItem && indexedItem, 'file quick-open renders both context and external indexed matches');
    assert.ok(api.commandPaletteItemScore(contextItem, 'target') > api.commandPaletteItemScore(indexedItem, 'target'), 'file quick-open prioritizes the active context over external indexed roots');
  });

  test('quick-open does not claim a warming indexed search has no matches', () => {
    const warmingApi = loadYomux('', ['1']);
    warmingApi.setFileExplorerIndexedDirsForTest(['/home/test/vortex']);
    warmingApi.setCommandPaletteQueryForTest('2026.md');
    const warming = warmingApi.fileQuickOpenSearchPayloadResultForTest({
      root: '/home/test/vortex',
      files: [],
      index_state: 'warming',
      index_coverage: 'pending',
    }, '/home/test/vortex');
    assert.equal(warming.indexWarming, true, 'a backend warming response stays pending rather than becoming an empty completed search');
    warmingApi.setFileQuickOpenCandidatesForTest(warming.root, warming.files);
    warmingApi.setFileQuickOpenIndexWarmingForTest(warming.indexWarming);
    assert.equal(warmingApi.commandPaletteEmptyTextForTest(), 'Indexing…', 'the palette reports indexing instead of a false No matches result');
    const ready = warmingApi.fileQuickOpenSearchPayloadResultForTest({
      root: '/home/test/vortex',
      files: [{
        name: '2026.md',
        path: '/home/test/vortex/notes/w5k/2026.md',
        relative_path: 'notes/w5k/2026.md',
        kind: 'file',
      }],
      index_state: 'ready',
      index_coverage: 'full',
    }, '/home/test/vortex');
    assert.equal(ready.indexWarming, false, 'a completed response clears the warming state');
    warmingApi.setFileQuickOpenCandidatesForTest(ready.root, ready.files);
    warmingApi.setFileQuickOpenIndexWarmingForTest(ready.indexWarming);
    assert.ok(warmingApi.fileQuickOpenItems().some(item => item.path === '/home/test/vortex/notes/w5k/2026.md'), 'the indexed file appears after its snapshot is ready');
  });
  test('cross-surface host state 26: #31: the Finder indexed badge reflects the cached build status with a readable label...', () => {
    api.setFileExplorerIndexedDirsForTest(['/home/test/vortex']);
    assert.deepStrictEqual(canonical(api.fileQuickOpenRootsForSearch('/home/test')), ['/home/test/vortex'], 'an indexed child under the default root replaces the broad live parent search');
    assert.equal(api.fileQuickOpenRootMatchesPathAlias('/home/test/yolomux.dev', 'yolo/TODO.md'), true, 'bare yolo/... queries match the YOmux repo basename as a narrow root alias');
    assert.deepStrictEqual(canonical(api.fileQuickOpenExtraRootsForSearchQuery('yolo/TODO.md')), ['/home/test/yolomux.dev'], 'bare yolo/... queries add the app repo root without adding all of home');
    assert.deepStrictEqual(canonical(api.fileQuickOpenRootsForSearch('/home/test', 'yolo/TODO.md')), ['/home/test/vortex', '/home/test/yolomux.dev'], 'yolo/TODO.md searches the YOmux checkout even when home is narrowed to indexed Vortex');
    assert.deepStrictEqual(canonical(api.fileQuickOpenRootsForSearch('/home/test', 'src/file.js')), ['/home/test/vortex'], 'unrelated slash queries do not add the YOmux root');
    const staleDoitApi = loadYomux('', ['1']);
    const staleDoitPath = '/home/test/yolomux.dev1/DOIT.57.md';
    const realDoitPath = '/home/test/yolomux.dev2/DOIT.57.md';
    const staleDoitItem = staleDoitApi.registerFileEditorLayoutItemForTest(staleDoitPath);
    const staleDoitSlots = staleDoitApi.emptyLayoutSlots();
    staleDoitSlots.left = staleDoitApi.paneStateWithTabs([staleDoitItem], staleDoitItem);
    staleDoitApi.setLayoutSlotsForTest(staleDoitSlots);
    staleDoitApi.setOpenFileStateForTest(staleDoitPath, {kind: 'error', externalMissing: true, error: 'file deleted or moved on disk'});
    staleDoitApi.setFileQuickOpenCandidatesForTest('/home/test/yolomux.dev3', [
      {name: 'DOIT.57.md', path: realDoitPath, relative_path: 'DOIT.57.md', indexed_root: '/home/test/yolomux.dev2', kind: 'file'},
    ]);
    staleDoitApi.setCommandPaletteStateForTest('files', 'doit57');
    const staleDoitItems = staleDoitApi.commandPaletteItems();
    const staleDoitRows = staleDoitItems.filter(item => item.targetItem === staleDoitItem
      || item.path === staleDoitPath
      || item.key?.includes(staleDoitPath)
      || (item.searchFields || []).includes(staleDoitPath));
    assert.deepStrictEqual(canonical(staleDoitRows), [], 'missing open file paths are hidden from quick search results');
    assert.ok(staleDoitItems.some(item => item.category === 'file' && item.path === realDoitPath), 'real indexed DOIT.57 result remains available when a stale tab path is hidden');
    const quickTargetApi = loadYomux('', ['1', '2']);
    const quickOpenTargetSlots = quickTargetApi.emptyLayoutSlots();
    quickOpenTargetSlots.left = quickTargetApi.paneStateWithTabs(['1'], '1');
    quickOpenTargetSlots.slot1 = quickTargetApi.paneStateWithTabs(['2'], '2');
    quickOpenTargetSlots[quickTargetApi.layoutTreeKey] = quickTargetApi.splitNode('row', quickTargetApi.leafNode('left'), quickTargetApi.leafNode('slot1'), 50);
    quickTargetApi.setLayoutSlotsForTest(quickOpenTargetSlots);
    quickTargetApi.setFocusedPanelItem('2');
    assert.equal(quickTargetApi.fileQuickOpenTargetSlot(), 'slot1', 'Cmd-P normal file opens target the currently active pane, not the first pane');
    assert.equal(quickTargetApi.slotForTabActivation(quickTargetApi.prefsItemId), 'slot1', 'DOIT.56 N2: Preferences opens in the focused pane, not the first/largest pane');
    assert.equal(quickTargetApi.slotForTabActivation(quickTargetApi.infoItemId), 'slot1', 'DOIT.56 N2: YO!info opens in the focused pane, not the first/largest pane');
    const editorTargetItem = fileRootApi.fileEditorItemFor('/home/test/yolomux.dev/DOIT.53.md');
    fileRootApi.setOpenFileStateForTest('/home/test/yolomux.dev/DOIT.53.md', {kind: 'text', gitRoot: '/home/test/yolomux.dev'});
    fileRootApi.registerFileEditorLayoutItemForTest('/home/test/yolomux.dev/DOIT.53.md');
    const editorTargetSlots = fileRootApi.emptyLayoutSlots();
    editorTargetSlots.left = fileRootApi.paneStateWithTabs(['1'], '1');
    editorTargetSlots.slot1 = fileRootApi.paneStateWithTabs([editorTargetItem], editorTargetItem);
    editorTargetSlots[fileRootApi.layoutTreeKey] = fileRootApi.splitNode('row', fileRootApi.leafNode('left'), fileRootApi.leafNode('slot1'), 50);
    fileRootApi.setLayoutSlotsForTest(editorTargetSlots);
    fileRootApi.setFocusedPanelItem(editorTargetItem);
    assert.equal(fileRootApi.fileQuickOpenTargetSlot(), 'slot1', 'Cmd-P targets the active file-editor pane as well as terminal panes');
    const finderOnlyTargetSlots = fileRootApi.emptyLayoutSlots();
    finderOnlyTargetSlots.left = fileRootApi.paneStateWithTabs([fileRootApi.fileExplorerItemId], fileRootApi.fileExplorerItemId);
    finderOnlyTargetSlots.slot1 = fileRootApi.paneStateWithTabs(['1'], '1');
    finderOnlyTargetSlots[fileRootApi.layoutTreeKey] = fileRootApi.splitNode('row', fileRootApi.leafNode('left'), fileRootApi.leafNode('slot1'), 22);
    fileRootApi.setLayoutSlotsForTest(finderOnlyTargetSlots);
    fileRootApi.setFocusedPanelItem(fileRootApi.fileExplorerItemId);
    assert.equal(fileRootApi.fileQuickOpenTargetSlot(), null, 'Cmd-P does not target the reserved Finder pane for normal file opens');
    assert.equal(fileRootApi.slotForTabActivation(fileRootApi.prefsItemId), 'slot1', 'DOIT.56 N2: opening a virtual tab while Finder is focused falls back outside the reserved Finder pane');
    // #31: the Finder indexed badge reflects the cached build status with a readable label that stays
    // visible immediately before Date/Ago.
    // the right side of the row.
    api.setFileExplorerTreeDateModeForTest('none');
    api.setFileExplorerIndexStatusForTest('/home/test/vortex', 'building');
    assert.equal(api.fileExplorerIndexBadgeText('/home/test/vortex'), '…', '#31: a building index renders a compact building badge');
    api.setFileExplorerIndexStatusForTest('/home/test/vortex', 'ready');
    assert.equal(api.fileExplorerIndexBadgeText('/home/test/vortex'), 'indexed', '#31: a ready index says indexed instead of using an opaque initial');
    api.setFileExplorerIndexStatusForTest('/home/test/vortex', 'too_large');
    assert.equal(api.fileExplorerIndexBadgeText('/home/test/vortex'), '!', 'a capped index renders a persistent warning badge instead of claiming full coverage');
    api.setFileExplorerIndexStatusForTest('/home/test/vortex', 'ready');
    api.setFileExplorerTreeDateModeForTest('date');
    assert.equal(api.fileExplorerIndexBadgeText('/home/test/vortex'), 'indexed', '#31: Date mode keeps the indexed label beside the date');
    api.setFileExplorerTreeDateModeForTest('relative');
    assert.equal(api.fileExplorerIndexBadgeText('/home/test/vortex'), 'indexed', '#31: Ago mode keeps the indexed label beside the age');
    api.setFileExplorerTreeDateModeForTest('none');
    assert.equal(api.fileExplorerIndexBadgeText('/home/test/not-indexed'), '', '#31: a non-indexed directory renders no badge');
    api.setFileExplorerIndexExcludePathsForTest(['/home/test/vortex/backup']);
    assert.equal(api.fileExplorerIndexBadgeText('/home/test/vortex/backup'), 'index excluded', 'an explicit exclusion says index excluded');
    assert.equal(api.fileExplorerIndexBadgeText('/home/test/vortex/backup/archive'), '', 'descendants of an excluded path stay visually quiet');
    const indexBadgeCss = fs.readFileSync('static_src/css/yomux/50_terminal_file_tree.css', 'utf8');
    assert.ok(/\.file-tree-row\.indexed-directory > \.file-tree-git-status,[\s\S]*?\.file-tree-row\.index-excluded-entry > \.file-tree-git-status[\s\S]*?flex-basis: auto;[\s\S]*?padding-inline: var\(--space-4\)/.test(indexBadgeCss), 'readable index labels expand beyond the one-character git badge width');
    const checkboxInput = {getAttribute: name => name === 'type' ? 'checkbox' : ''};
    const textInput = {getAttribute: name => name === 'type' ? 'text' : ''};
    assert.equal(api.markdownPreviewInputAllowed(checkboxInput), true, 'GFM task-list checkbox inputs survive markdown sanitization');
    assert.equal(api.markdownPreviewInputAllowed(textInput), false, 'non-checkbox inputs stay blocked in markdown preview');
    const markdownSource = fs.readFileSync('static/yomux.js', 'utf8');
    const blockedTagsSource = markdownSource.slice(markdownSource.indexOf('const MARKDOWN_PREVIEW_BLOCKED_TAGS'), markdownSource.indexOf('const MARKDOWN_PREVIEW_URL_ATTRS'));
    assert.ok(!blockedTagsSource.includes("'input'"), 'markdown sanitizer no longer blocks safe task-list checkboxes at the tag level');
    assert.ok(markdownSource.includes("const MARKDOWN_PREVIEW_INPUT_ATTRS = new Set(['type', 'checked', 'disabled', 'aria-label', 'class'])"), 'markdown task checkbox sanitizer has an input attribute allow-list');
    const cssSource = fs.readFileSync('static/yomux.css', 'utf8');
    assert.ok(cssSource.includes('.markdown-body ul.contains-task-list'), 'markdown task lists remove the regular bullet gutter');
    assert.ok(cssSource.includes('.markdown-body li.task-list-item > input[type="checkbox"]'), 'markdown task-list checkbox alignment is pinned');
    // Descendants of an indexed root stay visually quiet; the root's indexed badge is the only repeated signal.
    assert.equal(api.fileExplorerIndexBadgeText('/home/test/vortex/lib'), '', 'indexed-root descendants do not show a noisy repeated badge');
    assert.equal(api.fileExplorerIndexBadgeText('/home/test/elsewhere'), '', 'C11: an unrelated directory shows no badge');
    // #23: the topbar universal search renders a launcher button (opens the unified palette on click).
    const topbarSearch = api.createTopbarSearch();
    assert.ok(String(topbarSearch.className || '').includes('topbar-search'), '#23: topbar search renders a .topbar-search launcher');
    assert.equal(topbarSearch.type, 'button', '#23: the topbar search launcher is a button');
    assert.equal(topbarSearch.children.length, 3, '#23: the launcher renders an icon, a label, and a shortcut hint');
    assert.equal(api.tabMenuItems().some(item => item.type === 'search'), false, 'Tabs menu does not include its own search input');
    api.setTabsMenuSearchTextForTest('xy');
    assert.equal(api.tabSearchScore('1', 'xy') < 0, true, 'tab search uses fuzzy score and rejects non-matches');
    api.setTabsMenuSearchTextForTest('');
    assert.equal(helpMenu.items.find(item => item.label === 'Open README').disabled, false);
    assert.equal(api.tabMenuItems().map(item => item.label).filter(Boolean).includes('Current Tab'), false);
    const namedSessionApi = loadYomux('', ['1', 'vortex2']);
    const tmuxOnlySlots = namedSessionApi.emptyLayoutSlots();
    tmuxOnlySlots[namedSessionApi.layoutTreeKey] = namedSessionApi.leafNode('left');
    tmuxOnlySlots.left = namedSessionApi.paneStateWithTabs(['1', 'vortex2'], '1');
    namedSessionApi.setLayoutSlotsForTest(tmuxOnlySlots);
    namedSessionApi.setTabsMenuSearchTextForTest('vt2');
    const filteredNamedCommands = namedSessionApi.tabMenuItems().filter(item => item.type === 'command');
    const filteredNamedTabs = filteredNamedCommands.filter(item => item.targetItem);
    assert.equal(filteredNamedTabs.length, 1, 'Tabs search filters navigator entries');
    assert.deepEqual(filteredNamedTabs.map(item => item.targetItem), ['vortex2'], 'Tabs search keeps the matching session command');
    assert.equal(namedSessionApi.tabMenuItems().some(item => item.type === 'command-pair' || item.type === 'command-row'), false, 'Tabs search never injects session-creation controls');
    assert.ok(Number.isFinite(namedSessionApi.tabSearchScore('vortex2', 'vt2')), 'Tabs search matches the raw session name');
    namedSessionApi.setTabsMenuSearchTextForTest('');
    const tmuxTabActionLabels = namedSessionApi.tabMenuItems().map(item => item.label).filter(Boolean);
    assert.equal(tmuxTabActionLabels.includes('Current Tab'), false);
    assert.equal(tmuxTabActionLabels.includes('YOLO policy: enable'), false);
    namedSessionApi.activatePaneTab('left', 'vortex2');
    assert.equal(namedSessionApi.currentSessionActionTarget(), 'vortex2');
    assert.equal(namedSessionApi.appMenuTree().find(menu => menu.id === 'tmux').items.find(item => item.label === "Rename tmux session 'vortex2'").disabled, false);
    assert.equal(namedSessionApi.appMenuTree().find(menu => menu.id === 'tmux').items[0].label, 'YO (YOLO auto approve) tmux');
    assert.equal(namedSessionApi.appMenuTree().find(menu => menu.id === 'tmux').items.some(item => item.label === "Enable YOLO (auto-approve) for Tmux Session 'vortex2'"), false);
    const sessionActions = api.tmuxSessionActionCommands('1');
    assert.deepStrictEqual(canonical(sessionActions.map(item => item.label)), ["Enable YOLO (auto-approve) for Tmux Session '1'", "Rename tmux session '1'", "Kill tmux session '1'"]);
    assert.equal(sessionActions.some(item => item.disabled), false);
    assert.equal(sessionActions.find(item => item.label === "Rename tmux session '1'").detail, '');
    const contextMenuNode = () => api.testElementForId('appOverlayRoot').children.find(child => child.classList?.contains('terminal-context-menu'));
    const tabContextMenuStart = source.indexOf('function showTabContextMenu(');
    const tabContextMenuEnd = source.indexOf('function showSessionContextMenu(', tabContextMenuStart);
    assert.ok(source.slice(tabContextMenuStart, tabContextMenuEnd).includes('tabMenuDetailText(item, info, {windowIndex: options.descriptionWindow})'), 'tab action descriptions reuse the full metadata detail for an interactive terminal');
    api.showSessionContextMenu('1', 10, 10);
    contextMenu = contextMenuNode();
    const pinTabRow = Array.from(contextMenu.children).find(child => child.getAttribute('aria-label') === 'Pin Tab');
    assert.ok(contextMenu.children[0].classList.contains('tab-action-description'), 'tab context menu starts with the shared one-line tab description');
    assert.ok(contextMenu.children[0].getAttribute('aria-label').startsWith('More desc: 1'), 'tab context menu describes the target without opening a second details surface');
    assert.ok(pinTabRow?.innerHTML.includes('context-menu-check'), 'Pin Tab context menu row has the shared pin icon');
    assert.equal((pinTabRow?.innerHTML.match(/context-menu-check/g) || []).length, 1, 'Pin Tab uses one stateful pin icon instead of duplicating its checked indicator');
    assert.equal(pinTabRow?.getAttribute('aria-label'), 'Pin Tab', 'Pin Tab context menu row has an accessible label');
    assert.equal(Array.from(contextMenu.children).some(child => child.getAttribute('aria-label') === 'Pop out'), false, 'live terminal tabs do not expose unsupported Pop out');
    const tabContextLabels = Array.from(contextMenu.children).map(button => button.getAttribute('aria-label')?.split(' - ')[0] || '').filter(Boolean);
    const renameIndex = tabContextLabels.findIndex(label => label === "Rename tmux session '1'");
    const killIndex = tabContextLabels.findIndex(label => label === "Kill tmux session '1'");
    assert.equal(tabContextLabels[0], 'More desc: 1 — workspace · /repo/workspace · /repo/workspace/src');
    assert.equal(tabContextLabels[renameIndex + 1], 'Expand pane', 'Rename immediately precedes Expand pane');
    assert.equal(killIndex, tabContextLabels.length - 1, 'Kill remains the final context action');
    assert.equal(contextMenu.children.some(child => child.className === 'terminal-context-menu-separator'), true);
    const contextButtons = Array.from(contextMenu.children).filter(child => child.getAttribute('aria-label'));
    assert.equal(contextButtons[contextButtons.length - 1].classList.contains('danger'), true, 'Kill is styled as the final destructive action');
    api.setPinnedTabsForTest(['1']);
    api.showSessionContextMenu('1', 20, 20);
    const pinnedContextMenu = contextMenuNode();
    const unpinTabRow = Array.from(pinnedContextMenu.children).find(child => child.getAttribute('aria-label') === 'Unpin Tab');
    assert.ok(unpinTabRow?.innerHTML.includes('Unpin Tab'), 'pinned tab context menu flips to Unpin Tab');
    assert.equal(unpinTabRow?.getAttribute('aria-checked'), 'true', 'pinned tab context menu row is checked');
    const paneTabsCss = fs.readFileSync('static_src/css/yomux/40_layout_panes_tabs.css', 'utf8');
    const contextMenuCss = fs.readFileSync('static_src/css/yomux/50_terminal_file_tree.css', 'utf8');
    assert.ok(/\.pane-tab-pin-icon\s*\{[\s\S]*flex:\s*0 0 18px;[\s\S]*place-items:\s*center;[\s\S]*\.pane-tab-pin-icon::before\s*\{[\s\S]*width:\s*14px;[\s\S]*background:\s*currentColor;[\s\S]*mask:\s*var\(--icon-pin\) center \/ contain no-repeat/.test(paneTabsCss), 'every pinned tab uses one plain thin pin icon through the shared component without state-specific badge styling');
    assert.equal(/\.terminal-context-menu button\[data-checked="true"\]::before/.test(contextMenuCss), false, 'checked context-menu rows rely on their stateful icon instead of adding a duplicate star marker');
    const filePathForMenu = '/home/test/yolomux.dev/README.md';
    api.setOpenFileStateForTest(filePathForMenu, {mtime: 1, kind: 'text', original: '# hello', content: '# hello', dirty: false});
    const fileItemForMenu = api.registerFileEditorLayoutItem(filePathForMenu);
    api.showTabContextMenu(fileItemForMenu, 30, 30);
    const fileContextMenu = contextMenuNode();
    assert.ok(Array.from(fileContextMenu.children).some(child => child.getAttribute('aria-label') === 'Pin Tab'), 'file editor tabs also get the Pin Tab context menu');
    const filePopoutButton = Array.from(fileContextMenu.children).find(child => child.getAttribute('aria-label') === 'Pop out');
    assert.ok(filePopoutButton, 'preview-capable file editor tabs expose Pop out in the shared tab context menu');
    const editorTabPopoutOwner = fs.readFileSync('static_src/js/yomux/00_bootstrap_state.js', 'utf8');
    assert.ok(editorTabPopoutOwner.includes("if (state?.kind === 'text' || renderer?.textBacked === true || renderer?.id === 'pdf') return openLivePanePopout(item);"), 'text and PDF tabs use the live editor popout lifecycle');
    assert.ok(editorTabPopoutOwner.includes('return openFilePreviewPopout(path, document.getElementById(panelDomId(item)));'), 'other non-text files retain their preview snapshot popout');
    api.setPinnedTabsForTest([]);
    const sessionViews = api.tmuxSessionViewCommands('1');
    assert.deepStrictEqual(canonical(sessionViews.map(item => item.label)), ["Transcript for session '1'", "YO!Summary for session '1'", "Event log for session '1'", 'Show/hide Info Bar', 'tmux status bar']);
    assert.equal(Boolean(sessionViews[3].checked), false, 'Info Bar stays a direct show/hide toggle');
    assert.equal(sessionViews[4].checked, false, 'tmux Status Bar starts unchecked when it is off');
    assert.equal(sessionViews[4].detail, 'Off, Top, Bottom (toggle)', 'tmux Status Bar shows every cycle state and identifies the control as a toggle');
    assert.equal(api.fileIconFor('screenshot.png'), '🖼');
    assert.equal(api.fileIconFor('run.sh'), '🐚');
    assert.equal(api.fileIconFor('main.rs'), '🧩');
    assert.equal(api.fileIconFor('config.yaml'), '⚙');
    assert.equal(api.fileIconFor('README'), '📝');
    assert.equal(api.fileIconFor('Dockerfile'), '⚙');
    assert.equal(api.fileIconFor('archive.tar'), '🗜');
    assert.equal(api.fileIconFor('unknown.bin'), '📄');
    assert.equal(api.fileIconClassFor('README.md'), 'file-icon-doc');
    assert.equal(api.fileIconClassFor('main.rs'), 'file-icon-code');
    assert.equal(api.fileIconClassFor('screenshot.png'), 'file-icon-image');
    const controlsHtml = api.panelControlsHtml('1');
    const hideDetailsLabel = api.t('pane.details.hide');
    const showDetailsLabel = api.t('pane.details.show');
    assert.equal(controlsHtml.includes('data-panel-tab-overflow'), false);
    assert.equal((controlsHtml.match(/pane-actions-dots/g) || []).length, 1, 'pane header has one merged ellipsis menu');
    assert.equal(hideDetailsLabel, 'hide Info Bar');
    assert.equal(showDetailsLabel, 'show Info Bar');
    const paneInfoLocaleFiles = fs.readdirSync('static_src/locales').filter(name => name.endsWith('.json')).sort();
    const localizedPaneInfoLabels = {
      'zh-Hans.json': {
        'menu.tmux.paneDetails': '显示/隐藏信息栏',
        'pane.details.hide': '隐藏信息栏',
        'pane.details.show': '显示信息栏',
      },
      'zh-Hant.json': {
        'menu.tmux.paneDetails': '顯示/隱藏資訊列',
        'pane.details.hide': '隱藏資訊列',
        'pane.details.show': '顯示資訊列',
      },
    };
    const sourcePaneInfoLabels = {
      'menu.tmux.paneDetails': 'Show/hide Info Bar',
      'pane.details.hide': 'hide Info Bar',
      'pane.details.show': 'show Info Bar',
    };
    for (const localeFile of paneInfoLocaleFiles) {
      const catalog = JSON.parse(fs.readFileSync(`static_src/locales/${localeFile}`, 'utf8'));
      for (const key of ['menu.tmux.paneDetails', 'pane.details.hide', 'pane.details.show']) {
        const value = String(catalog[key] || '');
        if (localizedPaneInfoLabels[localeFile]) {
          assert.equal(value, localizedPaneInfoLabels[localeFile][key], `W5: ${localeFile} ${key} localizes the pane metadata bar label`);
          assert.equal(value.includes('Info Bar'), false, `W5: ${localeFile} ${key} does not leak English Info Bar`);
        } else if (localeFile === 'en.json') {
          assert.equal(value, sourcePaneInfoLabels[key], `W5: ${localeFile} ${key} keeps the source Info Bar label`);
        } else {
          assert.notEqual(value, sourcePaneInfoLabels[key], `W5: ${localeFile} ${key} translates the pane metadata bar label`);
          assert.equal(value.includes('Info Bar'), false, `W5: ${localeFile} ${key} does not leak English Info Bar`);
        }
      }
    }
    const sourceEnCatalog = JSON.parse(fs.readFileSync('static_src/locales/en.json', 'utf8'));
    assert.equal(sourceEnCatalog['common.details'], 'details', 'W5: generic popover/YO!Agent Details copy stays separate from pane Info Bar labels');
    assert.ok(controlsHtml.includes(`title="${hideDetailsLabel}" aria-label="${hideDetailsLabel}" aria-pressed="true"`), 'pane header Info Bar toggle starts as the hide Info Bar action');
    assert.equal(controlsHtml.includes('title="YO!Info" aria-label="YO!Info"'), false, 'pane header detail toggle is not mislabeled as the YO!info pane');
    detailsPanel = new TestElement('panel-1');
    detailsPanel.dataset.slot = '1';
    const innerDetailToggle = new TestElement('', 'button');
    innerDetailToggle.dataset.detailToggle = '1';
    const headerDetailToggle = new TestElement('', 'button');
    headerDetailToggle.dataset.detailToggle = '1';
    detailsPanel.appendChild(innerDetailToggle);
    api.testElementForId('body').appendChild(headerDetailToggle);
    api.setPanelDetailsCollapsedForTest(detailsPanel, false);
    assert.equal(innerDetailToggle.title, hideDetailsLabel, 'inner detail close uses the expanded-state hide label');
    assert.equal(headerDetailToggle.title, hideDetailsLabel, 'header detail toggle uses the expanded-state hide label');
    assert.equal(headerDetailToggle.getAttribute('aria-pressed'), 'true', 'expanded details mark the header toggle pressed');
    assert.equal(headerDetailToggle.classList.contains('active'), true, 'expanded details keep the header toggle active');
    api.setPanelDetailsCollapsedForTest(detailsPanel, true);
    assert.equal(innerDetailToggle.title, showDetailsLabel, 'inner detail close uses the collapsed-state show label');
    assert.equal(headerDetailToggle.title, showDetailsLabel, 'header detail toggle uses the collapsed-state show label');
    assert.equal(headerDetailToggle.getAttribute('aria-label'), showDetailsLabel, 'header detail aria label follows collapsed state');
    assert.equal(headerDetailToggle.getAttribute('aria-pressed'), 'false', 'collapsed details mark the header toggle unpressed');
    assert.equal(headerDetailToggle.classList.contains('active'), false, 'collapsed details remove the header active state');
    const dockviewPanel = new TestElement('panel-7');
    dockviewPanel.dataset.slot = 'left';
    dockviewPanel.dataset.layoutItem = '7';
    const dockviewHeaderDetailToggle = new TestElement('', 'button');
    dockviewHeaderDetailToggle.dataset.detailToggle = '7';
    api.testElementForId('body').appendChild(dockviewHeaderDetailToggle);
    api.setPanelDetailsCollapsedForTest(dockviewPanel, true);
    assert.equal(dockviewHeaderDetailToggle.getAttribute('aria-pressed'), 'false', 'Dockview header detail toggle syncs by layout item, not the left/right slot id');
    assert.equal(dockviewHeaderDetailToggle.title, showDetailsLabel, 'Dockview header detail toggle flips to show Info Bar when collapsed');
    stableTerminalPane = api.testElementForId('terminal-pane-stable');
    stableTerminalPane.classList.add('active');
    stableTerminalPane.clientWidth = 720;
    stableTerminalPane.clientHeight = 260;
    stableFits = [];
    api.registerTerminalForTest('stable', {
      cols: 80,
      rows: 24,
      _core: {_renderService: {_renderer: {dimensions: {css: {cell: {width: 9, height: 18}}}}}},
      resize(cols, rows) {
        this.cols = cols;
        this.rows = rows;
        stableFits.push({cols, rows});
      },
      refresh() {},
    });
  });

  test('cross-surface host state 27: terminal fit uses the full 720px pane width, not a half-width transient box', () => {
    const liveRenderService = {_renderer: null};
    Object.defineProperty(liveRenderService, 'dimensions', {
      value: {css: {cell: {width: 9, height: 19}}},
    });
    stableTerminalPane.clientHeight = 1554;
    const liveSize = api.estimateTerminalSizeForTest(stableTerminalPane, {_core: {_renderService: liveRenderService}});
    assert.equal(liveSize.rows, 81, 'an active xterm render-service dimension keeps every 19px row inside a 1554px pane');
    assert.equal(liveSize.cellHeight, 19, 'terminal fit does not replace an active 19px xterm cell with the smaller font probe');
    assert.equal(liveSize.measuredCell, 'renderer', 'active render-service dimensions are treated as measured xterm dimensions');
    const disposedRenderService = {_renderer: null};
    Object.defineProperty(disposedRenderService, 'dimensions', {
      get() { throw new TypeError('renderer disposed'); },
    });
    assert.doesNotThrow(() => api.estimateTerminalSizeForTest(stableTerminalPane, {_core: {_renderService: disposedRenderService}}),
      'a resize racing with xterm disposal falls back to the DOM probe');
    const brokenRenderService = {_renderer: {}};
    Object.defineProperty(brokenRenderService, 'dimensions', {
      get() { throw new TypeError('non-teardown renderer failure'); },
    });
    assert.throws(() => api.estimateTerminalSizeForTest(stableTerminalPane, {_core: {_renderService: brokenRenderService}}),
      /non-teardown renderer failure/, 'a TypeError from a live renderer still surfaces instead of being mistaken for teardown');
    stableTerminalPane.clientHeight = 260;
    api.fitTerminalForTest('stable');
    assert.deepEqual(stableFits, [{cols: 79, rows: 14}], 'terminal fit uses the full 720px pane width, not a half-width transient box');
    api.fitTerminalForTest('stable');
    assert.deepEqual(stableFits, [{cols: 79, rows: 14}], 'a second fit with unchanged pane and cell metrics does not re-resize xterm');
    stableTerminalPane.clientWidth = 360;
    api.fitTerminalForTest('stable');
    assert.equal(stableFits.length, 2, 'a real pane width change still resizes the terminal');
    assert.ok(/function terminalCanPublishRemoteSize\(\)\s*\{[\s\S]*document\.visibilityState !== 'hidden'/.test(source), 'hidden/background browser tabs cannot publish terminal resize authority');
    assert.ok(/function wsUrl\(session\)[\s\S]*new URLSearchParams\(\{session, client: browserClientId\}\)/.test(source), 'terminal sockets carry a stable browser client id for resize authority');
    assert.ok(/function sendRemoteResize\(session, options = \{\}\)[\s\S]*terminalCanPublishRemoteSize\(\)[\s\S]*foreground:\s*true[\s\S]*message\.activate = true[\s\S]*message\.client = browserClientId/.test(source), 'terminal resize frames carry explicit foreground authority and browser identity');
    assert.ok(/function claimVisibleTerminalResizeAuthority\(reason = '', options = \{\}\)[\s\S]*visibleTerminalResizeAuthorityEntries\(\)[\s\S]*fitTerminal\(session, \{claim: true\}\)/.test(source), 'browser activation claims every visible xterm pane through the shared fit path');
    assert.ok(/function installTerminalResizeAuthorityHandlers\(\)[\s\S]*window\.addEventListener\('focus'[\s\S]*document\.addEventListener\('visibilitychange'/.test(source), 'browser focus/visibility activates visible xterm resize authority');
    assert.ok(!/window\.addEventListener\('pointerdown', event => \{[\s\S]*?scheduleVisibleTerminalResizeAuthority\(\)/.test(source.slice(source.indexOf('function installTerminalResizeAuthorityHandlers('), source.indexOf('function fitTerminal('))), 'routine pointer clicks cannot claim colors');
    assert.ok(/function scheduleRemoteResize\(session,[\s\S]*terminalCanPublishRemoteSize\(\)[\s\S]*item\.resizeTimer = null/.test(source), 'hidden/background tabs cancel pending terminal resize timers instead of shrinking tmux later');
    const authorityApi = loadYomux('', ['1', '2', '3']);
    const authoritySlots = authorityApi.emptyLayoutSlots();
    authoritySlots[authorityApi.layoutTreeKey] = authorityApi.splitNode('row', authorityApi.leafNode('left'), authorityApi.leafNode('right'), 50);
    authoritySlots.left = authorityApi.paneStateWithTabs(['1'], '1');
    authoritySlots.right = authorityApi.paneStateWithTabs(['2'], '2');
    authorityApi.setLayoutSlotsForTest(authoritySlots);
    const authoritySends = [];
    let authorityRefreshes = 0;
    for (const session of ['1', '2', '3']) {
      const pane = authorityApi.testElementForId(`terminal-pane-${session}`);
      pane.classList.add('active');
      pane.clientWidth = session === '2' ? 900 : 720;
      pane.clientHeight = 260;
      authorityApi.registerTerminalForTest(session, {
        cols: 80,
        rows: 24,
        _core: {_renderService: {_renderer: {dimensions: {css: {cell: {width: 9, height: 18}}}}}},
        resize(cols, rows) {
          this.cols = cols;
          this.rows = rows;
        },
        write(data, callback) { callback?.(); },
        refresh() { authorityRefreshes++; },
      }, {readyState: WebSocket.OPEN, send(message) { authoritySends.push({session, message: JSON.parse(message)}); }});
    }
    authorityApi.claimVisibleTerminalResizeAuthorityForTest('test', {force: true});
    assert.deepEqual(authoritySends.map(item => item.session).sort(), ['1', '2'], 'browser activation claims all visible xterm panes and skips hidden/background tabs');
    assert.equal(authoritySends.every(item => item.message.type === 'resize' && item.message.foreground === true && item.message.activate === true && item.message.client), true, 'activation resize frames carry foreground authority, activation, and browser id');
    authorityRefreshes = 0;
    authorityApi.claimVisibleTerminalResizeAuthorityForTest('test', {force: true});
    assert.equal(authorityRefreshes, 0, 'unchanged ownership renewal never repaints the local viewport');
    authoritySends.splice(2);
    authorityApi.claimVisibleTerminalResizeAuthorityForTest('test');
    assert.equal(authoritySends.length, 2, 'same browser surface does not keep re-sending unchanged visible terminal authority');
    authorityApi.processTerminalSocketFrameForTest('1', 'first attached frame');
    assert.equal(authoritySends.length, 3, 'first PTY output repeats authority after tmux has registered the attach client');
    assert.equal(authoritySends[2].message.focus_claim, false, 'post-attach dimensions never repeat appearance');
    assert.equal(authoritySends[2].message.appearance, undefined, 'post-attach dimensions carry no colors');
    authorityApi.processTerminalSocketFrameForTest('1', 'second attached frame');
    assert.equal(authoritySends.length, 3, 'post-attach authority claim runs once per socket');
    const hiddenAuthorityPane = authorityApi.testElementForId('terminal-pane-2');
    hiddenAuthorityPane.clientWidth = 0;
    hiddenAuthorityPane.clientHeight = 0;
    authorityApi.claimVisibleTerminalResizeAuthorityForTest('pointerdown', {force: true});
    assert.deepEqual(authoritySends.slice(3).map(item => item.session), ['1'], 'an active-class terminal hidden by its parent cannot claim tmux size');
    hiddenAuthorityPane.clientWidth = 900;
    hiddenAuthorityPane.clientHeight = 260;
    const terminalPane = api.testElementForId('terminal-pane-1');
    terminalPane.classList.add('active');
    terminalPane.clientWidth = 720;
    terminalPane.clientHeight = 260;
    fits = [];
    api.registerTerminalForTest('1', {
      cols: 80,
      rows: 24,
      resize(cols, rows) {
        this.cols = cols;
        this.rows = rows;
        fits.push({cols, rows});
      },
      refresh() {},
    });
    api.setPanelDetailsCollapsedForTest(detailsPanel, false);
    assert.ok(fits.length >= 1, 'hiding or showing the Info Bar schedules a visible tmux terminal fit');
    api.setAutoApproveStateForTest('1', {screen: {key: 'blocked', text: 'test'}});
    const blockedTab = api.tmuxPaneTabHtml('1', null, {key: 'blocked', short: 'Blocked', label: 'Blocked', reason: 'test'});
    assert.ok(/session-tab-state-marker[^>]*>BLK<\/span>/.test(blockedTab), 'blocked status appears as an always-visible BLK marker beside the status circle');
    assert.equal(api.tmuxSessionNameError('good_name-1.2'), '');
    assert.equal(api.tmuxSessionNameError('vortex 2'), '');
    assert.equal(api.tmuxSessionNameError('bad/name').includes('letters'), true);
    assert.ok(api.panelControlsHtml('1').includes('data-pane-actions="1"'));
    assert.equal(api.panelControlsHtml(api.finderItemId).includes('data-pane-actions'), false);
    assert.equal(JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'))['finder.toolbar.rootLabel'], undefined, 'Finder toolbar no longer carries a Root button label');
    assert.equal(JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'))['finder.rootMode.fixed'], undefined, 'Finder toolbar no longer carries a Root mode title');
    const serverShell = fs.readFileSync('cmd/yomux-go/pages/home.gohtml', 'utf8');
    assert.ok(serverShell.includes('id="fileExplorerRootMode"'));
    assert.ok(serverShell.includes('id="fileExplorerRootMode"') && serverShell.includes('{{t "finder.toolbar.syncLabel"}}'), 'Server-rendered Finder root toggle starts with the localized Sync label');
    assert.equal(serverShell.includes('>Root</button>'), false, 'Server-rendered Finder root toggle must not flash Root before JS runs');
    const readonlyApi = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'readonly');
    assert.equal(readonlyApi.tmuxSessionActionCommands('1').every(item => item.disabled), true);
    readonlyApi.setAutoApproveStateForTest('1', {enabled: true});
    assert.equal(readonlyApi.menuTabCommand('1', {toggleYolo: true}).html.includes('data-auto-session'), false);
    const macFinderApi = loadYomux('', ['1'], 'http:', 'MacIntel', 'admin', {homePath: '/Users/test'});
    macFinderApi.applyLayoutUrlStateSeedForTest({finder: {root: '/home', rootMode: 'fixed'}});
    assert.equal(macFinderApi.fileExplorerRootForTest(), '/Users/test', 'saved macOS /home Finder root migrates to the bootstrap home');
    api.setTranscriptInfoForTest('1', {
      project: {git: {cwd: '/home/test/yolomux.dev', root: '/home/test/yolomux.dev'}},
      panes: [{current_path: '/home/test/yolomux.dev/mock', command: 'bash'}],
      selected_pane: {current_path: '/home/test/yolomux.dev'},
    });
    assert.equal(api.fileExplorerRootModeValue(), 'sync');
    assert.equal(api.activeTmuxDirectoryPath('1'), '/home/test/yolomux.dev');
    assert.equal(api.fileExplorerRootForOpen('1'), '/home/test');
    api.setSessionFilesPayloadForTest({session: '1', repos: [{repo: '/repo/app'}], files: []});
    api.setFileExplorerRootMode('sync', {sync: false});
    assert.equal(api.fileExplorerRootModeValue(), 'sync');
    assert.equal(api.fileExplorerRootForOpen('1'), '/home/test');
    api.setTranscriptInfoForTest('1', {
      project: {git: {cwd: '/home/test/yolomux.dev/static_src/js', root: '/home/test/yolomux.dev'}},
      selected_pane: {current_path: '/home/test/yolomux.dev/static_src/js'},
    });
    api.setFinderSessionFilesPayloadForTest({session: '1', repos: [], files: []});
    assert.deepStrictEqual(canonical(api.fileExplorerSyncPlanForTest('1')), {
      session: '1',
      root: '/home/test',
      affectedDirs: ['/home/test/yolomux.dev'],
      expandPaths: [
        '/home/test/yolomux.dev',
      ],
    });
    assert.equal(api.finderDirectoryForItem('1'), '');
    assert.equal(api.activeFinderDirectoryPath('1'), '');
    assert.equal(api.finderTargetPathForItem('1'), '');
    assert.equal(api.activeFinderTargetPath('1'), '');
    const fileItem = api.registerFileEditorLayoutItem('/home/test/yolomux.dev/TODO.md');
    assert.equal(api.fileExplorerRootForOpen(fileItem), '/home/test');
    api.setFileExplorerRootMode('fixed', {sync: false});
    assert.equal(api.finderDirectoryForItem(fileItem), '/home/test/yolomux.dev');
    assert.equal(api.finderTargetPathForItem(fileItem), '/home/test/yolomux.dev/TODO.md');
    assert.equal(api.activeFinderTargetPath(fileItem), '/home/test/yolomux.dev/TODO.md');
    assert.equal(api.pathIsInsideDirectory('/home/test/yolomux.dev/mock', '/home/test'), true);
    assert.equal(api.pathIsInsideDirectory('/home/test2/yolomux.dev/mock', '/home/test'), false);
    assert.deepStrictEqual(canonical(api.childPathParts('/home/test', '/home/test/yolomux.dev/mock')), ['yolomux.dev', 'mock']);
    assert.deepStrictEqual(canonical(api.childPathParts('/home/test/yolomux.dev', '/home/test/yolomux.dev/TODO.md')), ['TODO.md']);
    assert.equal(api.commonAncestorPath(['/home/test/vortex/repo-a', '/home/test/vortex/repo-b/src']), '/home/test/vortex');
    api.setFileExplorerRootMode('sync', {sync: false});
    api.setTranscriptInfoForTest('1', {selected_pane: {current_path: '/home/test/vortex/repo-a/src'}});
    api.setFinderSessionFilesPayloadForTest({
      session: '1',
      repos: [{repo: '/home/test/vortex/repo-a'}, {repo: '/home/test/vortex/repo-b'}],
      files: [
        {repo: '/home/test/vortex/repo-a', path: 'src/a.js', abs_path: '/home/test/vortex/repo-a/src/a.js'},
        {repo: '/home/test/vortex/repo-b', path: 'lib/b.py', abs_path: '/home/test/vortex/repo-b/lib/b.py'},
      ],
    });
    assert.deepStrictEqual(canonical(api.fileExplorerSyncPlanForTest('1')), {
      session: '1',
      root: '/home/test',
      affectedDirs: ['/home/test/vortex'],
      expandPaths: [
        '/home/test/vortex',
      ],
    });
    const highlightSets = api.fileExplorerSessionHighlightSetsForTest('1');
    assert.deepStrictEqual(canonical(highlightSets.repoRoots), []);
    assert.deepStrictEqual(canonical(highlightSets.touchedDirs), []);
    assert.deepStrictEqual(canonical(highlightSets.expandedDirs), []);
    assert.deepStrictEqual(canonical(highlightSets.syncTargetDirs), [
      '/home/test/vortex',
    ], 'the single common boundary is starred instead of every touched directory');
    assert.deepStrictEqual(canonical(api.fileExplorerSyncTargetDirsForTest({
      root: '/tmp/outside',
      affectedDirs: ['/tmp/outside', '/tmp/outside/src'],
    })), ['/tmp/outside', '/tmp/outside/src'], 'the working directory remains a star target even when it is the Finder root');
    assert.equal(api.fileExplorerSessionHighlightClassForTest('/home/test/vortex/repo-a', 'dir', '1'), '');
    assert.equal(api.fileExplorerSessionHighlightClassForTest('/home/test/vortex/repo-a/src', 'dir', '1'), '');
    assert.equal(api.fileExplorerSessionHighlightClassForTest('/home/test/vortex/repo-a/src/a.js', 'file', '1'), '');
    api.setFileExplorerRootMode('fixed', {sync: false});
    assert.equal(api.fileExplorerSessionHighlightClassForPath('/home/test/vortex/repo-a', 'dir'), '');
    api.setFileExplorerRootMode('sync', {sync: false});
    api.setFinderSessionFilesPayloadForTest({
      session: '2',
      repos: [{repo: '/home/test/vortex/repo-a'}],
      files: [{repo: '/home/test/vortex/repo-a', path: 'src/a.js', abs_path: '/home/test/vortex/repo-a/src/a.js'}],
    });
    assert.equal(api.fileExplorerSessionHighlightClassForTest('/home/test/vortex/repo-a', 'dir', '1'), '');
    assert.deepStrictEqual(canonical(api.fileExplorerSessionHighlightSetsForTest('2').syncTargetDirs), [
      '/home/test/vortex/repo-a',
    ], 'changing selected sessions derives its own common boundary from the matching payload');
    api.setTranscriptInfoForTest('1', {selected_pane: {current_path: '/home/test/vortex1/src'}});
    api.setFinderSessionFilesPayloadForTest({
      session: '1',
      repos: [{repo: '/home/test/vortex1'}, {repo: '/tmp/x'}],
      files: [
        {repo: '/home/test/vortex1', path: 'src/a.js', abs_path: '/home/test/vortex1/src/a.js'},
        {repo: '/tmp/x', path: 'b.py', abs_path: '/tmp/x/b.py'},
      ],
    });
    assert.deepStrictEqual(canonical(api.fileExplorerSyncPlanForTest('1')), {
      session: '1',
      root: '/home/test',
      affectedDirs: ['/'],
      expandPaths: [],
    });
    api.setTranscriptInfoForTest('1', {selected_pane: {current_path: '/home/test/ai-config/claude/skills'}});
    api.setFinderSessionFilesPayloadForTest({
      session: '1',
      repos: [{repo: '/home/test/ai-config'}],
      files: [
        {repo: '/home/test/ai-config', path: 'claude/skills/a/SKILL.md', abs_path: '/home/test/ai-config/claude/skills/a/SKILL.md'},
        {repo: '/home/test/ai-config', path: 'hooks/install.js', abs_path: '/home/test/ai-config/hooks/install.js'},
      ],
    });
    assert.deepStrictEqual(canonical(api.fileExplorerSyncPlanForTest('1')), {
      session: '1',
      root: '/home/test',
      affectedDirs: ['/home/test/ai-config'],
      expandPaths: ['/home/test/ai-config'],
    });
    api.setFinderSessionFilesPayloadForTest({
      session: '1',
      repos: [],
      files: [
        {path: '/home/test/ai-config/claude/skills/a/SKILL.md', abs_path: '/home/test/ai-config/claude/skills/a/SKILL.md'},
        {path: '/home/test/ai-config/hooks/install.js', abs_path: '/home/test/ai-config/hooks/install.js'},
      ],
    });
    assert.deepStrictEqual(canonical(api.fileExplorerSyncPlanForTest('1')), {
      session: '1',
      root: '/home/test',
      affectedDirs: ['/home/test/ai-config'],
      expandPaths: [
        '/home/test/ai-config',
      ],
    });
    api.setTranscriptInfoForTest('1', {selected_pane: {current_path: ''}});
    api.setFinderSessionFilesPayloadForTest({session: '1', repos: [], files: []});
    assert.deepStrictEqual(canonical(api.fileExplorerSyncPlanForTest('1')), {
      session: '1',
      root: '/home/test',
      affectedDirs: [],
      expandPaths: [],
    });
    api.setFinderSessionFilesPayloadForTest({
      session: '3',
      repos: [{repo: '/home/test/stale'}],
      files: [{repo: '/home/test/stale', path: 'old.js', abs_path: '/home/test/stale/old.js'}],
    });
    assert.deepStrictEqual(canonical(api.fileExplorerSyncPlanForTest('1')), {
      session: '1',
      root: '/home/test',
      affectedDirs: [],
      expandPaths: [],
    });
    const syncCss = fs.readFileSync('static/yomux.css', 'utf8');
    assert.equal(syncCss.includes('--finder-session-repo-bg'), false, 'Finder Sync repo marker no longer uses a background token');
    assert.equal(syncCss.includes('--finder-session-touched-bg'), false, 'Finder Sync touched-dir marker no longer uses a background token');
    assert.equal(syncCss.includes('--finder-sync-expanded-bg'), false, 'Finder auto-expanded Sync marker no longer uses a background token');
    assert.ok(/\.file-tree-row\.file-tree-row--sync-expanded > \.file-tree-name,[\s\S]*?\.file-tree-row\.file-tree-row--session-repo > \.file-tree-name,[\s\S]*?\.file-tree-row\.file-tree-row--session-touched > \.file-tree-name,[\s\S]*?\.file-tree-row\.file-tree-row--changed-ancestor > \.file-tree-name\s*\{[\s\S]*?font-weight:\s*800/.test(syncCss), 'Finder Sync and changed-ancestor markers bold the row name instead of painting a background');
    assert.ok(/\.file-tree-git-status\.file-tree-git-status-unknown\s*\{[\s\S]*?background:\s*var\(--50-terminal-file-tree-file-tree-git-status-bg-107\)[\s\S]*?color:\s*var\(--50-terminal-file-tree-file-tree-git-status-fg-108\)/.test(syncCss), 'Finder ? status badge routes through shared theme tokens');
    const fileTreeTokenCss = fs.readFileSync('static_src/css/yomux/00_tokens_base.css', 'utf8');
    assert.ok(fileTreeTokenCss.includes('--50-terminal-file-tree-file-tree-git-status-bg-107: var(--paint-overlay-slate-06) !important;') && fileTreeTokenCss.includes('--50-terminal-file-tree-file-tree-git-status-fg-108: rgb(var(--overlay-slate-rgb) / 0.36);'), 'light Finder ? status badge is faint against a light background through the shared slate paint token');
    assert.equal(syncCss.includes('.changes-status-unknown'), false, 'Differ no longer has a separate unknown-status CSS path');
    scrollContainer = {
      clientHeight: 100,
      isConnected: true,
      scrollTop: 0,
      getBoundingClientRect() {
        return {top: 0, bottom: 100, height: 100};
      },
    };
  });

  test('cross-surface host state 28: file-tree row reveal, rename, and out-of-root editor targets', () => {
    const targetRow = {
      isConnected: true,
      getBoundingClientRect() {
        return {top: 420, bottom: 440, height: 20};
      },
    };
    assert.equal(api.scrollFileTreeRowIntoView(scrollContainer, targetRow), true);
    assert.equal(scrollContainer.scrollTop, 380);
    const visibleRow = {
      isConnected: true,
      getBoundingClientRect() {
        return {top: 40, bottom: 60, height: 20};
      },
    };
    assert.equal(api.scrollFileTreeRowIntoView(scrollContainer, visibleRow), true);
    assert.equal(scrollContainer.scrollTop, 380);

    ({tree, rows} = makeFileTree(['/repo/a.md', '/repo/b.md', '/repo/c.md', '/repo/d.md']));
    tree.scrollTop = 120;
    api.selectFileTreePath('/repo/a.md');
    api.updateFileTreeSelectionFromClick(rows[2], '/repo/c.md', {shiftKey: true, metaKey: false, ctrlKey: false});
    assert.deepStrictEqual(canonical(api.fileExplorerSelectionForTest()), {
      paths: ['/repo/a.md', '/repo/b.md', '/repo/c.md'],
      anchor: '/repo/a.md',
      manual: true,
    });
    assert.equal(tree.scrollTop, 120);

    const fallbackTree = makeFileTree(['/repo/a.md', '/repo/b.md', '/repo/c.md']);
    api.setFileExplorerSelectionForTest(['/repo/b.md'], '/outside/old.md');
    api.updateFileTreeSelectionFromClick(fallbackTree.rows[2], '/repo/c.md', {shiftKey: true, metaKey: false, ctrlKey: false});
    assert.deepStrictEqual(canonical(api.fileExplorerSelectionForTest()), {
      paths: ['/repo/b.md', '/repo/c.md'],
      anchor: '/repo/b.md',
      manual: true,
    });

    api.setFileExplorerSelectionForTest(['/old/a.md', '/repo/a.md'], '/old/a.md');
    api.pruneFileExplorerSelectionForRoot('/repo');
    assert.deepStrictEqual(canonical(api.fileExplorerSelectionForTest()), {
      paths: ['/repo/a.md'],
      anchor: null,
      manual: false,
    });

    const clickOnlyTree = makeFileTree(['/repo/open-me.md']);
    api.onFileTreeRowClick(clickOnlyTree.rows[0], '/repo/open-me.md', {kind: 'file', name: 'open-me.md'}, {shiftKey: false, metaKey: false, ctrlKey: false});
    assert.deepStrictEqual(canonical(api.fileExplorerSelectionForTest()).paths, ['/repo/open-me.md']);
    assert.equal(api.activeFileForTest(), null);

    const refreshTree = new TestElement('refresh-tree');
    refreshTree.setAttribute('role', 'tree');
    refreshTree.classList.add('file-explorer-tree-panel');
    api.setFileExplorerExpandedForTest(['/repo/src']);
    const rootEntries = [{name: 'src', kind: 'dir'}, {name: 'README.md', kind: 'file'}];
    api.renderTreeChildrenForTest(refreshTree, '/repo', rootEntries, 0, [
      ['/repo/src', [{name: 'a.py', kind: 'file'}, {name: 'b.py', kind: 'file'}]],
    ]);
    const srcRow = refreshTree.children[0];
    const srcChildren = refreshTree.children[1];
    const firstFileRow = srcChildren.children[0];
    refreshTree.scrollTop = 44;
    srcChildren.scrollTop = 12;
    api.renderTreeChildrenForTest(refreshTree, '/repo', rootEntries, 0, [
      ['/repo/src', [{name: 'a.py', kind: 'file'}, {name: 'c.py', kind: 'file'}]],
    ]);
    assert.equal(refreshTree.children[0], srcRow);
    assert.equal(refreshTree.children[1], srcChildren);
    assert.equal(srcChildren.children[0], firstFileRow);
    assert.equal(srcChildren.children.length, 2);
    assert.equal(srcChildren.children[1].dataset.path, '/repo/src/c.py');
    assert.equal(refreshTree.scrollTop, 44);
    assert.equal(srcChildren.scrollTop, 12);

    const coldRestoreTree = new TestElement('cold-restore-tree');
    coldRestoreTree.setAttribute('role', 'tree');
    coldRestoreTree.classList.add('file-explorer-tree-panel');
    api.setFileExplorerExpandedForTest(['/repo/bin', '/repo/bin/2011']);
    const restoredRootEntries = [{name: 'bin', kind: 'dir'}];
    api.renderTreeChildrenForTest(coldRestoreTree, '/repo', restoredRootEntries);
    assert.equal(coldRestoreTree.children[0].classList.contains('loading-children'), true, 'cold restored expansion waits for its directory response');
    const pushResult = api.entriesByDirFromFilesystemPushForTest({directories: [
      {path: '/repo', ok: true, data: {entries: restoredRootEntries}},
      {path: '/repo/bin', ok: false, status: 403, error: 'permission denied'},
    ]});
    assert.deepStrictEqual([...pushResult.failedDirectories.keys()], ['/repo/bin'], 'failed watch baseline directories reach the shared list error owner');
    api.renderTreeChildrenForTest(coldRestoreTree, '/repo', restoredRootEntries);
    assert.equal(coldRestoreTree.children[0].classList.contains('loading-children'), false, 'failed restored expansions stop showing an endless spinner');
    assert.equal(coldRestoreTree.children[0].getAttribute('aria-expanded'), 'true', 'tree rows preserve their expansion until the shared failure renderer settles them');

    api.setFinderSessionFilesPayloadForTest({
      loaded: true,
      repos: [{repo: '/repo/app', count: 1, touched_count: 1, added: 5, removed: 3}],
      files: [
        {abs_path: '/repo/README.md', agent: 'codex', status: 'M', added: 5, removed: 3, diff_tracked: true},
        {abs_path: '/repo/app/a.py', repo: '/repo/app', status: 'M', added: 5, removed: 3, diff_tracked: true},
      ],
    });
    const gitTree = new TestElement('git-tree');
    gitTree.setAttribute('role', 'tree');
    gitTree.classList.add('file-explorer-tree-panel');
    api.renderTreeChildrenForTest(gitTree, '/repo', [
      {name: 'app', kind: 'dir', is_repo: true, repo: {root: '/repo/app', name: 'app', branch: 'feature/x'}},
      {name: 'README.md', kind: 'file'},
    ]);
    const repoName = gitTree.children[0].querySelector(':scope > .file-tree-name');
    const repoDiff = gitTree.children[0].querySelector(':scope > .file-tree-diff');
    assert.equal(repoName.textContent, 'app [feature/x]', 'repo rows keep cached branch metadata inline');
    assert.equal(repoName.textContent.includes('+5/-3'), false, 'repo rows do not append combined numstat inline');
    assert.ok(repoName.innerHTML.includes('file-tree-repo-branch'), 'repo row branch is wrapped for monospace styling');
    assert.equal(repoName.innerHTML.includes('file-tree-repo-delta'), false, 'repo rows no longer use the retired combined numstat span');
    assert.ok(/changes-diff-add[^>]*>\+5<\/span>[\s\S]*changes-diff-remove[^>]*>-3<\/span>/.test(repoDiff.innerHTML), 'repo rows render aggregate numstat through the shared diff element with colored spans');
    assert.equal(gitTree.children[0].classList.contains('repo-non-main'), true, 'non-main repo rows stand out');
    assert.equal(gitTree.children[1].querySelector(':scope > .file-tree-name').textContent, 'README.md', 'changed file name has no inline numstat');
    assert.ok(gitTree.children[1].querySelector(':scope > .file-tree-diff').innerHTML.includes('changes-diff-add') && gitTree.children[1].querySelector(':scope > .file-tree-diff').innerHTML.includes('changes-diff-remove'), 'changed file diff stats in separate diff element with colored spans');
    assert.equal(gitTree.children[1].classList.contains('has-agent'), true, 'changed Finder rows with agent attribution use the inline-agent file-tree layout');
    assert.ok(gitTree.children[1].querySelector(':scope > .file-tree-agent').innerHTML.includes('agent-icon codex'), 'changed Finder rows render the same agent icon slot as Differ rows');
    assert.equal(
      gitTree.children[1].querySelector(':scope > .file-tree-name').nextElementSibling,
      gitTree.children[1].querySelector(':scope > .file-tree-agent'),
      'changed Finder rows place the AI marker immediately after the filename',
    );
    const modifiedStatus = gitTree.children[1].querySelector(':scope > .file-tree-git-status');
    assert.equal(modifiedStatus.textContent, 'M');
    assert.equal(modifiedStatus.getAttribute('title'), 'M: modified', 'Finder M status badge explains itself on hover');
    assert.equal(modifiedStatus.getAttribute('aria-label'), 'M: modified', 'Finder M status badge is labeled for assistive tech');
    api.setFinderSessionFilesPayloadForTest({
      loaded: true,
      repos: [],
      files: [{abs_path: '/repo/screenshot.png', agent: 'codex', status: '?'}],
    });
    const unknownTree = new TestElement('unknown-tree');
    unknownTree.setAttribute('role', 'tree');
    api.renderTreeChildrenForTest(unknownTree, '/repo', [{name: 'screenshot.png', kind: 'file'}]);
    const unknownStatus = unknownTree.children[0].querySelector(':scope > .file-tree-git-status');
    assert.equal(unknownStatus.textContent, '?');
    assert.equal(unknownStatus.classList.contains('file-tree-git-status-unknown'), true, 'Finder ? status badge uses a faint-neutral class');
    assert.equal(unknownStatus.getAttribute('title'), '?: untracked', 'Finder ? status badge explains itself on hover');

    const hiddenFile = {abs_path: '/repo/.github/workflows/ci.yml', repo: '/repo', path: '.github/workflows/ci.yml', status: 'M', added: 41, removed: 0};
    api.setFinderSessionFilesPayloadForTest({loaded: true, repos: [], files: [hiddenFile]});
    api.setSessionFilesPayloadForTest({loaded: true, repos: [], files: [hiddenFile]});
    const hiddenFinderTree = new TestElement('hidden-finder-tree');
    hiddenFinderTree.setAttribute('role', 'tree');
    api.renderTreeChildrenForTest(hiddenFinderTree, '/repo', [{name: '.github', kind: 'dir'}]);
    assert.equal(hiddenFinderTree.children.length, 0, 'Finder still hides dot-directories when hidden-files is off');
    const hiddenDifferTree = new TestElement('hidden-differ-tree');
    hiddenDifferTree.setAttribute('role', 'tree');
    api.renderTreeChildrenForTest(hiddenDifferTree, '/repo', [{name: '.github', kind: 'dir'}], 0, [
      ['/repo/.github', [{name: 'workflows', kind: 'dir'}]],
      ['/repo/.github/workflows', [{name: 'ci.yml', kind: 'file'}]],
    ], {
      differMode: true,
      includeHidden: true,
    });
    const hiddenDifferRows = Object.fromEntries(hiddenDifferTree.querySelectorAll('.file-tree-row[data-path]').map(row => [row.dataset.path, row]));
    assert.ok(hiddenDifferRows['/repo/.github'], 'Differ renders changed hidden ancestors even when Finder hidden-files is off');
    assert.ok(hiddenDifferRows['/repo/.github/workflows/ci.yml'], 'Differ renders changed files under hidden directories');
    const hiddenDifferHtml = api.fileExplorerChangesPanelHtml();
    assert.ok(hiddenDifferHtml.includes('data-path="/repo/.github"'), 'rendered Differ panel includes hidden changed ancestors');
    assert.ok(hiddenDifferHtml.includes('data-open-change-file="/repo/.github/workflows/ci.yml"'), 'rendered Differ panel opens changed files under hidden directories');
    assert.ok(/data-open-change-file="\/repo\/\.github\/workflows\/ci\.yml"[\s\S]*changes-diff-add">\+41</.test(hiddenDifferHtml), 'Differ shows the hidden file numstat');

    api.setFinderSessionFilesPayloadForTest({
      loaded: true,
      repos: [],
      files: [
        {abs_path: '/repo/A/B/C/F', agents: ['codex'], status: 'M', mtime: 1, added: 2, removed: 1, diff_tracked: true},
        {abs_path: '/repo/A/B/C/G', agent: 'claude', status: 'M', mtime: 2, added: 3, removed: 4, diff_tracked: true},
        {abs_path: '/repo/A/B/D/H', agents: ['codex'], status: 'A', mtime: 3, added: 8, removed: 0, diff_tracked: true},
        {abs_path: '/repo/A/B/D/touched-only.py', agent: 'claude', status: 'T', mtime: 4, source: 'transcript'},
      ],
    });
    api.setFileExplorerExpandedForTest(['/repo/A', '/repo/A/B', '/repo/A/B/C', '/repo/A/B/D']);
    const ancestorTree = new TestElement('ancestor-tree');
    ancestorTree.setAttribute('role', 'tree');
    ancestorTree.classList.add('file-explorer-tree-panel');
    api.renderTreeChildrenForTest(ancestorTree, '/repo', [{name: 'A', kind: 'dir'}], 0, [
      ['/repo/A', [{name: 'B', kind: 'dir'}]],
      ['/repo/A/B', [{name: 'C', kind: 'dir'}, {name: 'D', kind: 'dir'}]],
      ['/repo/A/B/C', [{name: 'F', kind: 'file'}, {name: 'G', kind: 'file'}]],
      ['/repo/A/B/D', [{name: 'H', kind: 'file'}]],
    ]);
    const ancestorRows = Object.fromEntries(ancestorTree.querySelectorAll('.file-tree-row[data-path]').map(row => [row.dataset.path, row]));
    assert.equal(ancestorRows['/repo/A'].querySelector(':scope > .file-tree-dir-count').textContent, '3', 'Finder changed ancestor A shows total changed descendants as a bare count');
    assert.equal(ancestorRows['/repo/A/B'].querySelector(':scope > .file-tree-dir-count').textContent, '3', 'Finder changed ancestor B shows total changed descendants as a bare count');
    assert.equal(ancestorRows['/repo/A/B/C'].querySelector(':scope > .file-tree-dir-count').textContent, '2', 'Finder changed ancestor C counts only its subtree as a bare count');
    assert.equal(ancestorRows['/repo/A/B/D'].querySelector(':scope > .file-tree-dir-count').textContent, '1', 'Finder changed ancestor badges ignore transcript-only touched files with no diff and render a bare count');
    assert.ok(ancestorRows['/repo/A'].classList.contains('file-tree-row--changed-ancestor'), 'Finder changed ancestors are bold-marked');
    assert.ok(ancestorRows['/repo/A'].querySelector(':scope > .file-tree-agent').innerHTML.includes('agent-icon claude'), 'Finder changed ancestor A inherits Claude marker from descendants');
    assert.ok(ancestorRows['/repo/A'].querySelector(':scope > .file-tree-agent').innerHTML.includes('agent-icon codex'), 'Finder changed ancestor A inherits Codex marker from descendants');
    assert.ok(ancestorRows['/repo/A/B/C'].querySelector(':scope > .file-tree-agent').innerHTML.includes('agent-icon claude'), 'Finder changed ancestor C inherits Claude marker from descendants');
    assert.ok(ancestorRows['/repo/A/B/C'].querySelector(':scope > .file-tree-agent').innerHTML.includes('agent-icon codex'), 'Finder changed ancestor C inherits Codex marker from descendants');
    assert.ok(!ancestorRows['/repo/A/B/D'].querySelector(':scope > .file-tree-agent').innerHTML.includes('agent-icon claude'), 'Finder changed ancestor D only shows agents present in that subtree');
    assert.ok(ancestorRows['/repo/A/B/D'].querySelector(':scope > .file-tree-agent').innerHTML.includes('agent-icon codex'), 'Finder changed ancestor D inherits Codex marker from descendants');
    assert.equal(ancestorRows['/repo/A'].querySelector(':scope > .file-tree-name').textContent.includes('+13/-5'), false, 'Finder changed ancestors do not append combined numstat inline');
    assert.ok(/changes-diff-add[^>]*>\+13<\/span>[\s\S]*changes-diff-remove[^>]*>-5<\/span>/.test(ancestorRows['/repo/A'].querySelector(':scope > .file-tree-diff').innerHTML), 'Finder changed ancestors render aggregate numstat through the shared diff element with colored spans');
    assert.ok(/changes-diff-add[^>]*>\+8<\/span>/.test(ancestorRows['/repo/A/B/D'].querySelector(':scope > .file-tree-diff').innerHTML), 'Finder changed ancestors omit zero remove counts through the shared file diff helper');
    assert.ok(/agent-icon claude"[^>]*title="modified: Claude [^"]* ago"/.test(ancestorRows['/repo/A'].querySelector(':scope > .file-tree-agent').innerHTML), 'Finder changed ancestor Claude marker hover names who modified it and when');
    assert.ok(/agent-icon codex"[^>]*title="modified: Codex [^"]* ago"/.test(ancestorRows['/repo/A'].querySelector(':scope > .file-tree-agent').innerHTML), 'Finder changed ancestor Codex marker hover names who modified it and when');
    assert.equal(
      ancestorRows['/repo/A'].querySelector(':scope > .file-tree-name').nextElementSibling,
      ancestorRows['/repo/A'].querySelector(':scope > .file-tree-agent'),
      'Finder changed ancestors place the inherited AI marker immediately after the filename',
    );
    assert.equal(
      ancestorRows['/repo/A'].querySelector(':scope > .file-tree-agent').nextElementSibling,
      ancestorRows['/repo/A'].querySelector(':scope > .file-tree-diff'),
      'Finder changed ancestors place diff counts before the changed-file count',
    );
    assert.equal(
      ancestorRows['/repo/A'].querySelector(':scope > .file-tree-diff').nextElementSibling,
      ancestorRows['/repo/A'].querySelector(':scope > .file-tree-dir-count'),
      'Finder changed ancestors place the changed-file count after diff counts',
    );
    assert.equal(ancestorRows['/repo/A/B/C/F'].classList.contains('file-tree-row--changed-ancestor'), false, 'changed leaf files do not get the ancestor marker');

    const derivedSnapshot = row => {
      const status = row.querySelector(':scope > .file-tree-git-status');
      const agent = row.querySelector(':scope > .file-tree-agent');
      const count = row.querySelector(':scope > .file-tree-dir-count');
      const name = row.querySelector(':scope > .file-tree-name');
      const ownedClasses = ['file-tree-row--changed-ancestor', 'repo-non-main', 'has-agent', 'git-modified', 'git-untracked', 'git-deleted', 'git-staged', 'git-transcript']
        .filter(className => row.classList.contains(className));
      return {
        classes: ownedClasses,
        statusText: status?.textContent || '',
        statusTitle: status?.getAttribute('title') || '',
        statusAria: status?.getAttribute('aria-label') || '',
        statusHidden: status?.hidden === true,
        agentHtml: agent?.innerHTML || '',
        agentHidden: agent?.hidden === true,
        countText: count?.textContent || '',
        countHidden: count?.hidden === true,
        nameText: name?.textContent || '',
        nameHtml: name?.innerHTML || '',
      };
    };
    api.setFileExplorerTreeDateModeForTest('none');
    api.setFileExplorerIndexedDirsForTest(['/repo/indexed']);
    api.setFileExplorerIndexStatusForTest('/repo/indexed', 'building');
    api.setFileExplorerSessionFilesPayloadForTest({
      loaded: true,
      repos: [],
      files: [{abs_path: '/repo/indexed/a.py', agents: ['codex'], status: 'M', mtime: 1, added: 2, removed: 0}],
    });
    api.setFileExplorerExpandedForTest(['/repo/indexed']);
    const incrementalTree = new TestElement('incremental-tree');
    incrementalTree.setAttribute('role', 'tree');
    incrementalTree.classList.add('file-explorer-tree-panel');
    const indexedEntriesByDir = [['/repo/indexed', [{name: 'a.py', kind: 'file'}]]];
    api.renderTreeChildrenForTest(incrementalTree, '/repo', [{name: 'indexed', kind: 'dir'}], 0, indexedEntriesByDir);
    const incrementalRows = Object.fromEntries(incrementalTree.querySelectorAll('.file-tree-row[data-path]').map(row => [row.dataset.path, row]));
    assert.equal(incrementalRows['/repo/indexed'].querySelector(':scope > .file-tree-git-status').textContent, '…', 'indexed directory starts with the building badge');
    api.setFileExplorerIndexStatusForTest('/repo/indexed', 'ready');
    api.setFileExplorerSessionFilesPayloadForTest({
      loaded: true,
      repos: [],
      files: [
        {abs_path: '/repo/indexed/a.py', agents: ['claude'], status: '?', mtime: 2, added: 4, removed: 1},
        {abs_path: '/repo/indexed/b.py', agents: ['codex'], status: 'A', mtime: 3, added: 5, removed: 0},
      ],
    });
    const expectedTree = new TestElement('expected-incremental-tree');
    expectedTree.setAttribute('role', 'tree');
    expectedTree.classList.add('file-explorer-tree-panel');
    api.renderTreeChildrenForTest(expectedTree, '/repo', [{name: 'indexed', kind: 'dir'}], 0, indexedEntriesByDir);
    const expectedRows = Object.fromEntries(expectedTree.querySelectorAll('.file-tree-row[data-path]').map(row => [row.dataset.path, row]));
    api.updateFileTreeGitStatusRowsForTest([incrementalRows['/repo/indexed'], incrementalRows['/repo/indexed/a.py']]);
    assert.deepStrictEqual(derivedSnapshot(incrementalRows['/repo/indexed']), derivedSnapshot(expectedRows['/repo/indexed']), 'lightweight Finder refresh matches full render for directory status/title/agent/count/name state');
    assert.deepStrictEqual(derivedSnapshot(incrementalRows['/repo/indexed/a.py']), derivedSnapshot(expectedRows['/repo/indexed/a.py']), 'lightweight Finder refresh matches full render for changed-file status/title/agent/name state');

    api.setFileExplorerSessionFilesPayloadForTest({loaded: true, repos: [], files: []});
    symlinkTree = new TestElement('symlink-tree');
    symlinkTree.setAttribute('role', 'tree');
    symlinkTree.classList.add('file-explorer-tree-panel');
    api.renderTreeChildrenForTest(symlinkTree, '/repo', [
      {name: 'utils', kind: 'dir', is_repo: true, is_symlink: true, symlink_target: '/home/test/utils', repo: {root: '/repo/utils', name: 'utils', branch: 'main'}},
    ]);
  });

  test('cross-surface host state 29: symlinked repo rows initially show branch and target', () => {
    const symlinkRow = symlinkTree.children[0];
    const symlinkName = symlinkRow.querySelector(':scope > .file-tree-name');
    assert.equal(symlinkName.textContent, 'utils [main] → /home/test/utils', 'symlinked repo rows initially show branch and target');
    api.updateFileTreeGitStatusRowsForTest([symlinkRow]);
    assert.equal(symlinkName.textContent, 'utils [main] → /home/test/utils', 'lightweight Finder status refresh preserves symlink target on repo rows');

    slots = api.emptyLayoutSlots();
    slots[api.layoutTreeKey] = api.leafNode('slot2');
    slots.slot2 = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    next = api.layoutWithItems(slots, ['1']);
    assert.deepStrictEqual(canonical(api.serialize(next).panes), {
      left: {tabs: [api.finderItemId], active: api.finderItemId},
      main: {tabs: ['1'], active: '1'},
    });
    assert.equal(next[api.layoutTreeKey].children[0].slot, 'left', 'a legacy standalone Finder is repaired into an outer left Side Pane');

    const placeholderSlots = api.emptyLayoutSlots();
    placeholderSlots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 22);
    placeholderSlots.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    placeholderSlots.slot1 = api.emptyPlaceholderPaneState();
    api.setLayoutSlotsForTest(placeholderSlots);
    assert.equal(api.firstEmptyPane(), 'slot1');
    assert.equal(api.slotForTabActivation('1'), 'slot1');
    filled = api.layoutWithItems(placeholderSlots, ['1']);
    assert.deepStrictEqual(canonical(api.serialize(filled).panes), {
      left: {tabs: [api.finderItemId], active: api.finderItemId},
      slot1: {tabs: ['1'], active: '1'},
    });
    const placeholderUrl = api.setLayoutSlotsForTest(placeholderSlots);
    const placeholderParams = parseUrl(placeholderUrl);
    assert.equal(placeholderParams.get('layout'), 'row@22(left,slot1)');
    assert.equal(placeholderParams.get('tabs'), 'left:@side-left,finder;slot1:__empty_pane_v2__');
    const reloadedPlaceholder = loadYomux(`?${placeholderUrl.split('?')[1] || ''}`, ['1']);
    assert.deepStrictEqual(canonical(reloadedPlaceholder.serialize(reloadedPlaceholder.currentSlots())), canonical(api.serialize(placeholderSlots)));

    const finderAndTmux = api.emptyLayoutSlots();
    finderAndTmux[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 22);
    finderAndTmux.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    finderAndTmux.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(finderAndTmux);
    assert.equal(api.slotForNewTmuxSession('2'), 'slot1');
    assert.equal(api.slotForTabActivation('2'), 'slot1');
    api.removePaneFromLayout('1');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {
      left: {tabs: [api.finderItemId], active: api.finderItemId},
      slot1: {tabs: [], active: null, placeholder: true},
    });
    const normalSplit = api.emptyLayoutSlots();
    normalSplit[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 50);
    normalSplit.left = api.paneStateWithTabs(['1'], '1');
    extraPaneItem = api.registerFileEditorLayoutItem('/home/test/a.md');
    normalSplit.slot1 = api.paneStateWithTabs(['2', extraPaneItem], '2');
    api.rememberFileExplorerOpenIntentForTest(false);
    api.setLayoutSlotsForTest(normalSplit);
    api.removePaneFromLayout('2');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {
      left: {tabs: ['1'], active: '1'},
    });
    api.rememberFileExplorerOpenIntentForTest(true);

    const tmuxAndFinder = api.emptyLayoutSlots();
    tmuxAndFinder[api.layoutTreeKey] = api.splitNode('row', api.leafNode('slot1'), api.leafNode('left'), 78);
    tmuxAndFinder.slot1 = api.paneStateWithTabs(['1'], '1');
    tmuxAndFinder.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    api.setLayoutSlotsForTest(tmuxAndFinder);
    api.removeSessionFromLayout('1');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).panes), {
      left: {tabs: [api.finderItemId], active: api.finderItemId},
      slot1: {tabs: [], active: null, placeholder: true},
    });

    const tmuxAboveFinder = api.emptyLayoutSlots();
    tmuxAboveFinder[api.layoutTreeKey] = api.splitNode('column', api.leafNode('slot1'), api.leafNode('left'), 48);
    tmuxAboveFinder.slot1 = api.paneStateWithTabs(['1'], '1');
    tmuxAboveFinder.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    api.setLayoutSlotsForTest(tmuxAboveFinder);
    api.removeSessionFromLayout('1');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {split: 'row', pct: 22, children: [{slot: 'left'}, {slot: 'slot1'}]},
      panes: {
        left: {tabs: [api.finderItemId], active: api.finderItemId},
        slot1: {tabs: [], active: null, placeholder: true},
      },
    });

    const finderAboveTmux = api.emptyLayoutSlots();
    finderAboveTmux[api.layoutTreeKey] = api.splitNode('column', api.leafNode('left'), api.leafNode('slot1'), 52);
    finderAboveTmux.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    finderAboveTmux.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(finderAboveTmux);
    api.removePaneFromLayout('1');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {split: 'row', pct: 22, children: [{slot: 'left'}, {slot: 'slot1'}]},
      panes: {
        left: {tabs: [api.finderItemId], active: api.finderItemId},
        slot1: {tabs: [], active: null, placeholder: true},
      },
    });

    const activationSlots = api.emptyLayoutSlots();
    activationSlots[api.layoutTreeKey] = api.splitNode(
      'row',
      api.splitNode('column', api.leafNode('slot2'), api.leafNode('left'), 50),
      api.leafNode('slot1'),
      28,
    );
    activationSlots.slot2 = api.emptyPlaceholderPaneState();
    activationSlots.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    activationSlots.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(activationSlots);
    assert.equal(api.slotForTabActivation('2'), 'slot1');

    const middleFinderSlots = api.emptyLayoutSlots();
    middleFinderSlots[api.layoutTreeKey] = api.splitNode(
      'row',
      api.leafNode('left'),
      api.splitNode('row', api.leafNode('slot2'), api.leafNode('slot1'), 37),
      35,
    );
    middleFinderSlots.left = api.paneStateWithTabs(['1'], '1');
    middleFinderSlots.slot2 = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    middleFinderSlots.slot1 = api.paneStateWithTabs(['2'], '2');
    const dockedFinder = api.normalizeLayoutSlots(middleFinderSlots);
    assert.deepStrictEqual(canonical(api.serialize(dockedFinder)), {
      tree: {
        split: 'row',
        pct: 22,
        children: [
          {slot: 'slot2'},
          {split: 'row', pct: 35, children: [{slot: 'left'}, {slot: 'slot1'}]},
        ],
      },
      panes: {
        slot2: {tabs: [api.finderItemId], active: api.finderItemId},
        left: {tabs: ['1'], active: '1'},
        slot1: {tabs: ['2'], active: '2'},
      },
    }, 'normalization repairs a legacy generic Finder into the outer left Side Pane');
    api.setLayoutSlotsForTest(dockedFinder);

    const verticalFinderBranch = api.emptyLayoutSlots();
    verticalFinderBranch[api.layoutTreeKey] = api.splitNode(
      'row',
      api.splitNode('column', api.leafNode('slot2'), api.leafNode('left'), 50),
      api.leafNode('slot1'),
      34,
    );
    verticalFinderBranch.slot2 = api.paneStateWithTabs(['__info__'], '__info__');
    verticalFinderBranch.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    verticalFinderBranch.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(verticalFinderBranch);
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {
        split: 'row',
        pct: 22,
        children: [
          {slot: 'left'},
          {split: 'row', pct: 34, children: [{slot: 'slot2'}, {slot: 'slot1'}]},
        ],
      },
      panes: {
        left: {tabs: [api.finderItemId], active: api.finderItemId},
        slot2: {tabs: ['__info__'], active: '__info__'},
        slot1: {tabs: ['1'], active: '1'},
      },
    }, 'normalization repairs a vertically nested legacy Finder into the outer left Side Pane');

    const noFinderSplit = api.emptyLayoutSlots();
    noFinderSplit[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 50);
    noFinderSplit.left = api.paneStateWithTabs(['1'], '1');
    noFinderSplit.slot1 = api.paneStateWithTabs(['2'], '2');
    assert.equal(api.itemInLayout(api.finderItemId, api.normalizeLayoutSlots(noFinderSplit)), false, 'normalization never invents a missing file surface');
    assert.deepStrictEqual(canonical(api.serialize(api.layoutWithDefaultLeftSidePane(noFinderSplit))), {
      tree: {
        split: 'row',
        pct: 22,
        children: [
          {slot: 'slot2'},
          {split: 'row', pct: 50, children: [{slot: 'left'}, {slot: 'slot1'}]},
        ],
      },
      panes: {
        slot2: {tabs: [api.finderItemId, api.differItemId, api.tabberItemId], active: api.finderItemId},
        left: {tabs: ['1'], active: '1'},
        slot1: {tabs: ['2'], active: '2'},
      },
    }, 'the explicit restore transaction creates the default triplet home');

    const dockviewPrevious = api.emptyLayoutSlots();
    dockviewPrevious[api.layoutTreeKey] = api.splitNode('row', api.leafNode('slot2'), api.leafNode('left'), 22);
    dockviewPrevious.slot2 = api.paneStateWithTabs([api.finderItemId, api.differItemId, api.tabberItemId], api.finderItemId);
    dockviewPrevious.left = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(dockviewPrevious);
    const dockviewNextWithoutFinder = api.emptyLayoutSlots();
    dockviewNextWithoutFinder[api.layoutTreeKey] = api.leafNode('left');
    dockviewNextWithoutFinder.left = api.paneStateWithTabs(['1'], '1');
    api.adoptDockviewLayoutForTest(api.dockviewJsonFromLayoutSlots(dockviewNextWithoutFinder), {width: 0, height: 0});
    assert.deepStrictEqual(
      canonical(api.serialize(api.currentSlots())),
      canonical(api.serialize(dockviewPrevious)),
      'Dockview adoption ignores 0-area host measurements so sleep/hidden-tab layouts cannot drop the triplet',
    );
    api.adoptDockviewLayoutForTest(api.dockviewJsonFromLayoutSlots(dockviewNextWithoutFinder));
    assert.deepStrictEqual([api.finderItemId, api.differItemId, api.tabberItemId].map(item => api.itemInLayout(item)), [true, true, true], 'Dockview adoption restores a transiently missing triplet group');

    const transientDockviewFinder = api.emptyLayoutSlots();
    transientDockviewFinder[api.layoutTreeKey] = api.splitNode(
      'row',
      api.splitNode('column', api.leafNode('slot2'), api.leafNode('left'), 50),
      api.leafNode('slot1'),
      35,
    );
    transientDockviewFinder.slot2 = api.paneStateWithTabs(['2'], '2');
    transientDockviewFinder.left = api.paneStateWithTabs([api.finderItemId, api.differItemId, api.tabberItemId], api.finderItemId);
    transientDockviewFinder.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(transientDockviewFinder);
    const transientDockviewJson = api.dockviewJsonFromLayoutSlots(api.currentSlots());
    const clearDockviewLeafViews = (node, id) => {
      if (!node) return false;
      if (node.type === 'leaf' && node.data?.id === id) {
        node.data.views = [];
        node.data.activeView = null;
        return true;
      }
      return (Array.isArray(node.data) ? node.data : []).some(child => clearDockviewLeafViews(child, id));
    };
    assert.equal(clearDockviewLeafViews(transientDockviewJson.grid.root, 'left'), true, 'test fixture clears the previous Finder Dockview group');
    api.adoptDockviewLayoutForTest(transientDockviewJson);
    assert.deepStrictEqual(
      canonical(api.serialize(api.currentSlots())),
      canonical(api.serialize(api.normalizeLayoutSlots(transientDockviewFinder))),
      'Dockview adoption restores a transiently empty Finder/Differ group in its previous tree position',
    );

    const expandedNormal = api.emptyLayoutSlots();
    expandedNormal[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 50);
    expandedNormal.left = api.paneStateWithTabs(['1'], '1');
    expandedNormal.slot1 = api.paneStateWithTabs(['2'], '2');
    api.rememberFileExplorerOpenIntentForTest(false);
    api.setLayoutSlotsForTest(expandedNormal);
    api.expandPaneFromLayout('2');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {slot: 'slot1'},
      panes: {slot1: {tabs: ['2', '1'], active: '2'}},
    });
    api.rememberFileExplorerOpenIntentForTest(true);

    const expandedBesideFinder = api.emptyLayoutSlots();
    expandedBesideFinder[api.layoutTreeKey] = api.splitNode(
      'row',
      api.leafNode('left'),
      api.splitNode('column', api.leafNode('slot1'), api.leafNode('slot2'), 50),
      22,
    );
    expandedBesideFinder.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    expandedBesideFinder.slot1 = api.paneStateWithTabs(['1'], '1');
    expandedBesideFinder.slot2 = api.paneStateWithTabs(['2'], '2');
    api.setLayoutSlotsForTest(expandedBesideFinder);
    api.expandPaneFromLayout('2');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {split: 'row', pct: 22, children: [{slot: 'left'}, {slot: 'slot2'}]},
      panes: {
        left: {tabs: [api.finderItemId], active: api.finderItemId},
        slot2: {tabs: ['2', '1'], active: '2'},
      },
    });

  });

  test('cross-surface host state 30: a lone Side Pane retains a generic filler for new terminals', () => {
    const layoutCommands = api.emptyLayoutSlots();
    layoutCommands[api.layoutTreeKey] = api.splitNode(
      'row',
      api.leafNode('left'),
      api.splitNode('row', api.leafNode('slot1'), api.leafNode('slot2'), 50),
      22,
    );
    layoutCommands.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    layoutCommands.slot1 = api.paneStateWithTabs(['1'], '1');
    layoutCommands.slot2 = api.paneStateWithTabs(['2'], '2');
    api.setLayoutSlotsForTest(layoutCommands);
    api.setFocusedPanelItem('2');
    api.setLayoutToSinglePane();
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {split: 'row', pct: 22, children: [{slot: 'left'}, {slot: 'slot1'}]},
      panes: {
        left: {tabs: [api.finderItemId], active: api.finderItemId},
        slot1: {tabs: ['1', '2'], active: '2'},
      },
    });
    api.setLayoutToSplitPanes();
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {split: 'row', pct: 22, children: [{slot: 'left'}, {split: 'row', pct: 50, children: [{slot: 'slot1'}, {slot: 'right'}]}]},
      panes: {
        left: {tabs: [api.finderItemId], active: api.finderItemId},
        slot1: {tabs: ['1'], active: '1'},
        right: {tabs: ['2'], active: '2'},
      },
    });

    const layoutModeSource = api.emptyLayoutSlots();
    const extraWallItem = api.registerFileEditorLayoutItem('/home/test/b.md');
    layoutModeSource[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 22);
    layoutModeSource.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    layoutModeSource.slot1 = api.paneStateWithTabs(['1', '2', extraPaneItem, extraWallItem], extraPaneItem);
    api.setLayoutSlotsForTest(layoutModeSource);
    api.setFocusedPanelItem(extraPaneItem);
    api.setLayoutToGridPanes();
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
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
              {split: 'column', pct: 50, children: [{slot: 'rightTop'}, {slot: 'rightBottom'}]},
            ],
          },
        ],
      },
      panes: {
        left: {tabs: [api.finderItemId], active: api.finderItemId},
        leftTop: {tabs: ['1'], active: '1'},
        rightTop: {tabs: ['2'], active: '2'},
        leftBottom: {tabs: [extraPaneItem], active: extraPaneItem},
        rightBottom: {tabs: [extraWallItem], active: extraWallItem},
      },
    });
    api.setLayoutSlotsForTest(layoutModeSource);
    api.setFocusedPanelItem(extraPaneItem);
    api.setLayoutToWallPanes();
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {
        split: 'row',
        pct: 22,
        children: [
          {slot: 'left'},
          {
            split: 'row',
            pct: 50,
            children: [
              {
                split: 'row',
                pct: 50,
                children: [
                  {split: 'row', pct: 50, children: [{slot: 'right'}, {slot: 'slot1'}]},
                  {slot: 'slot2'},
                ],
              },
              {slot: 'slot3'},
            ],
          },
        ],
      },
      panes: {
        left: {tabs: [api.finderItemId], active: api.finderItemId},
        right: {tabs: ['1'], active: '1'},
        slot1: {tabs: ['2'], active: '2'},
        slot2: {tabs: [extraPaneItem], active: extraPaneItem},
        slot3: {tabs: [extraWallItem], active: extraWallItem},
      },
    });

    const singlePaneBesideFinder = api.emptyLayoutSlots();
    singlePaneBesideFinder[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 22);
    singlePaneBesideFinder.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    singlePaneBesideFinder.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(singlePaneBesideFinder);
    assert.equal(api.canPaneExpand('1'), false);
    assert.ok(api.panelControlsHtml('1').includes('data-pane-expand'));
    assert.ok(/data-pane-expand="1"[^>]* hidden/.test(api.panelControlsHtml('1')));
    api.expandPaneFromLayout('1');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {split: 'row', pct: 22, children: [{slot: 'left'}, {slot: 'slot1'}]},
      panes: {
        left: {tabs: [api.finderItemId], active: api.finderItemId},
        slot1: {tabs: ['1'], active: '1'},
      },
    });

    const placeholderBesideSinglePane = api.emptyLayoutSlots();
    placeholderBesideSinglePane[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 40);
    placeholderBesideSinglePane.left = api.paneStateWithTabs(['1'], '1');
    placeholderBesideSinglePane.slot1 = api.emptyPlaceholderPaneState();
    api.rememberFileExplorerOpenIntentForTest(false);
    api.setLayoutSlotsForTest(placeholderBesideSinglePane);
    assert.equal(api.canPaneExpand('1'), false);
    assert.ok(/data-pane-expand="1"[^>]* hidden/.test(api.panelControlsHtml('1')));
    api.expandPaneFromLayout('1');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {slot: 'left'},
      panes: {
        left: {tabs: ['1'], active: '1'},
      },
    });

    const minimizedNormal = api.emptyLayoutSlots();
    minimizedNormal[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 50);
    minimizedNormal.left = api.paneStateWithTabs(['1'], '1');
    minimizedNormal.slot1 = api.paneStateWithTabs(['2', extraPaneItem], '2');
    api.setLayoutSlotsForTest(minimizedNormal);
    api.minimizePaneFromLayout('2');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {slot: 'left'},
      panes: {left: {tabs: ['1', '2', extraPaneItem], active: '1'}},
    });
    api.rememberFileExplorerOpenIntentForTest(true);

    finderOnly = api.emptyLayoutSlots();
    finderOnly[api.layoutTreeKey] = api.leafNode('left');
    finderOnly.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    finderDropHome = api.emptyLayoutSlots();
    finderDropHome[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 22);
    finderDropHome.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    finderDropHome.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(finderOnly);
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {split: 'row', pct: 22, children: [{slot: 'left'}, {slot: 'main'}]},
      panes: {
        left: {tabs: [api.finderItemId], active: api.finderItemId},
        main: {tabs: [], active: null, placeholder: true},
      },
    });
    assert.equal(api.slotForNewTmuxSession('2'), 'main', 'a lone Side Pane retains a generic filler for new terminals');

    const dragSlots = api.emptyLayoutSlots();
    dragSlots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 22);
    dragSlots.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    dragSlots.slot1 = api.paneStateWithTabs(['__info__'], '__info__');
    api.setLayoutSlotsForTest(dragSlots);
    removed = api.layoutWithoutItem('__info__', {preserveEmptySlot: 'slot1'});
    assert.deepStrictEqual(canonical(api.serialize(removed).panes.slot1), {tabs: [], active: null, placeholder: true});
    closed = api.normalizeLayoutSlots(api.layoutWithoutItem('__info__', {preserveRemovedSlot: true}));
    assert.deepStrictEqual(canonical(api.serialize(closed).panes), {
      left: {tabs: [api.finderItemId], active: api.finderItemId},
      slot1: {tabs: [], active: null, placeholder: true},
    });
    moved = api.normalizeLayoutSlots(api.layoutWithoutItem('__info__'));
    assert.deepStrictEqual(canonical(api.serialize(moved).panes), {
      left: {tabs: [api.finderItemId], active: api.finderItemId},
      main: {tabs: [], active: null, placeholder: true},
    });
    api.splitSessionAtSlot('__info__', 'left', 'top', 'slot1');
    split = api.serialize(api.currentSlots());
    assert.deepStrictEqual(canonical(Object.values(split.panes).filter(pane => pane.tabs.includes(api.finderItemId))), [{tabs: [api.finderItemId], active: api.finderItemId}]);
    assert.deepStrictEqual(canonical(split.panes.slot1), {tabs: [], active: null, placeholder: true}, 'the explicit Generic source remains as the requested placeholder');
    assert.deepStrictEqual(canonical(Object.values(split.panes).filter(pane => pane.tabs.includes('__info__'))), [{tabs: ['__info__'], active: '__info__'}]);
    const infoSlot = Object.entries(split.panes).find(([, pane]) => pane.tabs.includes('__info__'))[0];
    assert.notEqual(infoSlot, 'slot1', 'YO!info moves into a top Vertical Side Pane leaf');
    assert.equal(api.paneRoleForSlot(infoSlot).kind, api.paneRoleSide, 'YO!info destination retains the Vertical Side Pane role');
    assert.equal(api.paneRoleForSlot(infoSlot).side, api.paneSideLeft, 'YO!info destination retains the left edge');

    const finderCloseSlots = api.emptyLayoutSlots();
    finderCloseSlots[api.layoutTreeKey] = api.splitNode(
      'row',
      api.splitNode('column', api.leafNode('slot2'), api.leafNode('left'), 50),
      api.leafNode('slot1'),
      22,
    );
    finderCloseSlots.slot2 = api.paneStateWithTabs(['__info__'], '__info__');
    finderCloseSlots.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    finderCloseSlots.slot1 = api.emptyPlaceholderPaneState();
    api.setLayoutSlotsForTest(finderCloseSlots);
    api.removeSessionFromLayout(api.finderItemId);
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {slot: 'slot2'},
      panes: {slot2: {tabs: ['__info__'], active: '__info__'}},
    });

    const autoPruneSlots = api.emptyLayoutSlots();
    autoPruneSlots[api.layoutTreeKey] = api.splitNode('column', api.leafNode('slot2'), api.leafNode('left'), 50);
    autoPruneSlots.slot2 = api.paneStateWithTabs(['1'], '1');
    autoPruneSlots.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    const topColumn = new TestElement('top-column');
    topColumn.dataset.slot = 'slot2';
    topColumn.rect = {left: 0, top: 0, right: 500, bottom: 120, width: 500, height: 120};
    const finderColumn = new TestElement('finder-column');
    finderColumn.dataset.slot = 'left';
    finderColumn.rect = {left: 0, top: 126, right: 500, bottom: 250, width: 500, height: 124};
    api.setLayoutSlotsForTest(autoPruneSlots);
    api.setGridPreviewNodesForTest([topColumn, finderColumn]);
    assert.equal(api.smallLayoutSlotCandidate().slot, 'slot2');

    autoPruneSlots.slot2 = api.paneStateWithTabs([api.finderItemId, '1'], '1');
    api.setLayoutSlotsForTest(autoPruneSlots);
    api.setGridPreviewNodesForTest([topColumn, finderColumn]);
    assert.deepStrictEqual(canonical(api.paneTabs(api.sidePaneSlot(api.paneSideLeft))), [api.finderItemId], 'normalization rehomes a background Finder into the Side Pane');
    assert.deepStrictEqual(canonical(api.paneTabs('slot2')), ['1'], 'the generic pane retains only its ordinary tab');
    assert.equal(api.smallLayoutSlotCandidate().slot, 'slot2', 'ordinary-pane pruning no longer depends on inferred Finder contents');

    autoPruneSlots.slot2 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(autoPruneSlots);
    topColumn.rect = {left: 0, top: 0, right: 500, bottom: 260, width: 500, height: 260};
    api.setGridPreviewNodesForTest([topColumn, finderColumn]);
    assert.equal(api.smallLayoutSlotCandidate(), null);

    const allEmpty = api.emptyLayoutSlots();
    allEmpty[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 40);
    allEmpty.left = api.emptyPlaceholderPaneState();
    allEmpty.slot1 = api.emptyPlaceholderPaneState();
    assert.deepStrictEqual(canonical(api.serialize(api.normalizeLayoutSlots(allEmpty))), {
      tree: {slot: 'left'},
      panes: {left: {tabs: [], active: null, placeholder: true}},
    });

    killedApi = loadYomux('', ['2']);
    const killedSlots = killedApi.emptyLayoutSlots();
    killedSlots[killedApi.layoutTreeKey] = killedApi.splitNode('row', killedApi.leafNode('left'), killedApi.leafNode('slot1'), 22);
    killedSlots.left = killedApi.paneStateWithTabs([killedApi.finderItemId], killedApi.finderItemId);
    killedSlots.slot1 = {tabs: ['1'], active: '1'};
    const killedNormalized = killedApi.normalizeLayoutSlots(killedSlots, {
      preserveRemovedItems: ['1'],
      preserveRemovedSlots: true,
    });
    assert.deepStrictEqual(canonical(killedApi.serialize(killedNormalized).panes), {
      left: {tabs: [killedApi.finderItemId], active: killedApi.finderItemId},
      slot1: {tabs: [], active: null, placeholder: true},
    });
    killedNestedFinderSlots = killedApi.emptyLayoutSlots();
    killedNestedFinderSlots[killedApi.layoutTreeKey] = killedApi.splitNode(
      'row',
      killedApi.leafNode('slot1'),
      killedApi.splitNode('row', killedApi.leafNode('left'), killedApi.leafNode('slot2'), 22),
      58,
    );
    killedNestedFinderSlots.slot1 = {tabs: ['1'], active: '1'};
  });

  test('cross-surface host state 31: the triplet home rejects non-triplet vertical drops at every size', () => {
    killedNestedFinderSlots.left = killedApi.paneStateWithTabs([killedApi.finderItemId], killedApi.finderItemId);
    killedNestedFinderSlots.slot2 = killedApi.paneStateWithTabs(['2'], '2');
    const killedNestedFinderNormalized = killedApi.normalizeLayoutSlots(killedNestedFinderSlots, {
      preserveRemovedItems: ['1'],
      preserveRemovedSlots: true,
    });
    assert.deepStrictEqual(canonical(killedApi.serialize(killedNestedFinderNormalized)), {
      tree: {
        split: 'row',
        pct: 22,
        children: [
          {slot: 'left'},
          {split: 'row', pct: 58, children: [{slot: 'slot1'}, {slot: 'slot2'}]},
        ],
      },
      panes: {
        left: {tabs: [killedApi.finderItemId], active: killedApi.finderItemId},
        slot1: {tabs: [], active: null, placeholder: true},
        slot2: {tabs: ['2'], active: '2'},
      },
    });
    const staleFileOpenPath = '/home/test/AGENTS.md';
    const staleFileOpenItem = killedApi.registerFileEditorLayoutItem(staleFileOpenPath);
    const staleFileOpenSlots = killedApi.emptyLayoutSlots();
    staleFileOpenSlots[killedApi.layoutTreeKey] = killedApi.splitNode(
      'row',
      killedApi.leafNode('slot1'),
      killedApi.splitNode('row', killedApi.leafNode('left'), killedApi.leafNode('slot2'), 22),
      58,
    );
    staleFileOpenSlots.slot1 = killedApi.emptyPlaceholderPaneState();
    staleFileOpenSlots.left = killedApi.paneStateWithTabs([killedApi.finderItemId], killedApi.finderItemId);
    staleFileOpenSlots.slot2 = killedApi.paneStateWithTabs([staleFileOpenItem], staleFileOpenItem);
    killedApi.setLayoutSlotsForTest(staleFileOpenSlots);
    killedApi.openFileEditorPane(staleFileOpenPath);
    assert.deepStrictEqual(canonical(killedApi.serialize(killedApi.currentSlots())), {
      tree: {
        split: 'row',
        pct: 22,
        children: [
          {slot: 'left'},
          {split: 'row', pct: 58, children: [{slot: 'slot1'}, {slot: 'slot2'}]},
        ],
      },
      panes: {
        left: {tabs: [killedApi.finderItemId], active: killedApi.finderItemId},
        slot1: {tabs: [], active: null, placeholder: true},
        slot2: {tabs: [staleFileOpenItem], active: staleFileOpenItem},
      },
    });

    const killedVerticalSlots = killedApi.emptyLayoutSlots();
    killedVerticalSlots[killedApi.layoutTreeKey] = killedApi.splitNode('column', killedApi.leafNode('slot1'), killedApi.leafNode('left'), 50);
    killedVerticalSlots.slot1 = {tabs: ['1'], active: '1'};
    killedVerticalSlots.left = killedApi.paneStateWithTabs([killedApi.finderItemId], killedApi.finderItemId);
    const killedVerticalNormalized = killedApi.normalizeLayoutSlots(killedVerticalSlots, {
      preserveRemovedItems: ['1'],
      preserveRemovedSlots: true,
    });
    assert.deepStrictEqual(canonical(killedApi.serialize(killedVerticalNormalized)), {
      tree: {split: 'row', pct: 22, children: [{slot: 'left'}, {slot: 'slot1'}]},
      panes: {
        left: {tabs: [killedApi.finderItemId], active: killedApi.finderItemId},
        slot1: {tabs: [], active: null, placeholder: true},
      },
    });

    api.setLayoutSlotsForTest(finderDropHome);
    const roomyFinderDropRect = {left: 0, top: 0, right: 720, bottom: 520, width: 720, height: 520};
    const narrowFinderDropRect = {left: 0, top: 0, right: 300, bottom: 520, width: 300, height: 520};
    const shortFinderDropRect = {left: 0, top: 0, right: 720, bottom: 420, width: 720, height: 420};
    assert.equal(api.dropIntentAllowsSession('1', {targetSlot: 'left', zone: 'middle', targetRect: roomyFinderDropRect}), false);
    assert.equal(api.dropIntentAllowsSession('1', {targetSlot: 'left', zone: 'left', targetRect: roomyFinderDropRect}), false);
    assert.equal(api.dropIntentAllowsSession('1', {targetSlot: 'left', zone: 'right', targetRect: roomyFinderDropRect}), false);
    assert.equal(api.dropIntentAllowsSession('1', {targetSlot: 'left', zone: 'top', targetRect: roomyFinderDropRect}), false);
    assert.equal(api.dropIntentAllowsSession('1', {targetSlot: 'left', zone: 'bottom', targetRect: roomyFinderDropRect}), false);
    assert.equal(api.dropIntentAllowsSession('1', {targetSlot: 'left', zone: 'bottom', targetRect: narrowFinderDropRect}), false, 'the triplet home rejects non-triplet vertical drops at every size');
    assert.equal(api.dropIntentAllowsSession('1', {targetSlot: 'left', zone: 'bottom', targetRect: shortFinderDropRect}), false);
    const editorItem = api.registerFileEditorLayoutItem('/home/test/AGENTS.md');
    assert.equal(api.dropIntentAllowsSession(editorItem, {targetSlot: 'left', zone: 'middle', targetRect: roomyFinderDropRect}), false);
    assert.equal(api.dropIntentAllowsSession(editorItem, {targetSlot: 'left', zone: 'left', targetRect: roomyFinderDropRect}), false);
    assert.equal(api.dropIntentAllowsSession(editorItem, {targetSlot: 'left', zone: 'right', targetRect: roomyFinderDropRect}), false);
    assert.equal(api.dropIntentAllowsSession(editorItem, {targetSlot: 'left', zone: 'top', targetRect: roomyFinderDropRect}), false);
    assert.equal(api.dropIntentAllowsSession(editorItem, {targetSlot: 'left', zone: 'bottom', targetRect: roomyFinderDropRect}), false);
    const legacyChangesOnly = api.emptyLayoutSlots();
    legacyChangesOnly[api.layoutTreeKey] = api.leafNode('left');
    legacyChangesOnly.left = api.paneStateWithTabs(['__changes__'], '__changes__');
    api.setLayoutSlotsForTest(legacyChangesOnly);
    assert.equal(api.itemInLayout('__changes__'), false, 'retired standalone Differ is pruned if it appears outside URL alias resolution');
    api.setLayoutSlotsForTest(finderDropHome);
    assert.equal(api.dropIntentAllowsSession('__prefs__', {targetSlot: 'left', zone: 'top', targetRect: roomyFinderDropRect}), false);
    assert.equal(api.dropIntentAllowsSession('__prefs__', {targetSlot: 'left', zone: 'bottom', targetRect: narrowFinderDropRect}), false, 'the triplet home rejects Preferences below Finder');
    assert.equal(api.dropIntentAllowsSession('__prefs__', {targetSlot: 'left', zone: 'bottom', targetRect: roomyFinderDropRect}), false);
    assert.equal(api.dropIntentAllowsSession('__prefs__', {targetSlot: 'left', zone: 'bottom', targetRect: shortFinderDropRect}), false);
    assert.equal(api.dropIntentAllowsSession(api.finderItemId, {targetSlot: 'slot1', zone: 'left'}), false, 'Finder cannot cross from a Side Pane into a generic pane');
    assert.equal(api.dropIntentAllowsSession('__changes__', {targetSlot: 'slot1', zone: 'left'}), false, 'retired standalone Differ is not draggable as a layout item');
    assert.equal(api.dropIntentAllowsSession(api.finderItemId, {boundary: 'root', zone: 'right', targetSlot: 'slot1'}), true, 'Finder can leave the home column through a root split');
    assert.equal(api.dropIntentAllowsSession('__changes__', {boundary: 'gutter', zone: 'right', targetSlot: 'slot1'}), false, 'retired standalone Differ cannot be dropped at a gutter');
    const normalSplitSlots = api.emptyLayoutSlots();
    normalSplitSlots[api.layoutTreeKey] = api.leafNode('slot1');
    normalSplitSlots.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(normalSplitSlots);
    assert.equal(api.dropIntentAllowsSession('2', {targetSlot: 'slot1', zone: 'right', targetRect: {width: 620, height: 520}}), true, 'a 620px pane can now preview two 300px desktop panes plus the shared gutter');
    assert.equal(api.dropIntentAllowsSession('2', {targetSlot: 'slot1', zone: 'right', targetRect: {width: 720, height: 520}}), true);
    assert.equal(api.dropIntentAllowsSession('2', {targetSlot: 'slot1', zone: 'bottom', targetRect: {width: 720, height: 420}}), false, 'pane edge previews require enough height for both panes');
    assert.equal(api.dropIntentAllowsSession('2', {targetSlot: 'slot1', zone: 'middle', targetRect: {width: 300, height: 520}}), true, 'a 300px pane can display an incoming tab without creating a split');
    assert.equal(api.dropIntentAllowsSession('2', {targetSlot: 'slot1', zone: 'middle', targetRect: {width: 420, height: 520}}), true);

    const dragMatrixSlots = api.emptyLayoutSlots();
    dragMatrixSlots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 25);
    dragMatrixSlots.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    dragMatrixSlots.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(dragMatrixSlots);
    const matrixNormalRect = {left: 260, top: 0, right: 980, bottom: 520, width: 720, height: 520};
    const matrixFinderRect = {left: 0, top: 0, right: 720, bottom: 520, width: 720, height: 520};
    const filePayload = {path: '/repo/app/README.md', paths: ['/repo/app/README.md'], kind: 'file'};
    const multiFilePayload = {path: '/repo/app/a.md', paths: ['/repo/app/a.md', '/repo/app/b.md'], kind: 'file'};
    const directoryPayload = {path: '/repo/app/src', paths: ['/repo/app/src'], kind: 'dir'};
    const matrixCases = [
      {source: 'tab', target: 'normal-pane', zone: 'middle', previewOwner: 'tab-strip', dropEffect: 'move', finalAction: 'move-tab-to-pane', allowed: api.dropIntentAllowsSession('2', {targetSlot: 'slot1', zone: 'middle', targetRect: matrixNormalRect})},
      {source: 'tab', target: 'normal-pane', zone: 'right', previewOwner: 'pane', dropEffect: 'move', finalAction: 'split-pane', allowed: api.dropIntentAllowsSession('2', {targetSlot: 'slot1', zone: 'right', targetRect: matrixNormalRect})},
      {source: 'tab', target: 'Finder/Differ', zone: 'middle', previewOwner: 'none', dropEffect: 'none', finalAction: 'none', allowed: api.dropIntentAllowsSession('2', {targetSlot: 'left', zone: 'middle', targetRect: matrixFinderRect})},
      {source: 'tab', target: 'Finder/Differ', zone: 'bottom', previewOwner: 'none', dropEffect: 'none', finalAction: 'none', allowed: api.dropIntentAllowsSession('2', {targetSlot: 'left', zone: 'bottom', targetRect: matrixFinderRect})},
      {source: 'Finder/Differ-tab', target: 'normal-pane', zone: 'right', previewOwner: 'none', dropEffect: 'none', finalAction: 'none', allowed: api.dropIntentAllowsSession(api.finderItemId, {targetSlot: 'slot1', zone: 'right', targetRect: matrixNormalRect})},
      {source: 'file-row', target: 'normal-pane', zone: 'left', previewOwner: 'pane', dropEffect: 'copy', finalAction: 'open-file-editor-split', allowed: api.fileDropIntentAllowsPayload(filePayload, {targetSlot: 'slot1', zone: 'left', targetRect: matrixNormalRect})},
      {source: 'multi-file-row', target: 'normal-pane', zone: 'middle', previewOwner: 'pane', dropEffect: 'copy', finalAction: 'open-files-in-pane', allowed: api.fileDropIntentAllowsPayload(multiFilePayload, {targetSlot: 'slot1', zone: 'middle', targetRect: matrixNormalRect})},
      {source: 'directory-row', target: 'terminal-path-target', zone: 'left', previewOwner: 'pane', dropEffect: 'copy', finalAction: 'insert-directory-path-or-split', allowed: api.pathDropIntentAllowsPayload(directoryPayload, {targetSlot: 'slot1', zone: 'left', targetRect: matrixNormalRect})},
      {source: 'directory-row', target: 'file-editor-drop', zone: 'left', previewOwner: 'none', dropEffect: 'none', finalAction: 'none', allowed: api.fileDropIntentAllowsPayload(directoryPayload, {targetSlot: 'slot1', zone: 'left', targetRect: matrixNormalRect})},
      {source: 'tab', target: 'root-edge', zone: 'right', previewOwner: 'root', dropEffect: 'move', finalAction: 'split-root', allowed: api.dropIntentAllowsSession('2', {boundary: 'root', zone: 'right', targetSlot: 'slot1', targetRect: matrixNormalRect})},
      {source: 'tab', target: 'cross-gutter', zone: 'right', previewOwner: 'none', dropEffect: 'none', finalAction: 'none', allowed: api.dropIntentAllowsSession('2', {boundary: 'gutter', zone: 'right', targetSlot: 'slot1', targetRect: matrixNormalRect})},
    ];
    assert.deepStrictEqual(canonical(matrixCases), [
      {source: 'tab', target: 'normal-pane', zone: 'middle', previewOwner: 'tab-strip', dropEffect: 'move', finalAction: 'move-tab-to-pane', allowed: true},
      {source: 'tab', target: 'normal-pane', zone: 'right', previewOwner: 'pane', dropEffect: 'move', finalAction: 'split-pane', allowed: true},
      {source: 'tab', target: 'Finder/Differ', zone: 'middle', previewOwner: 'none', dropEffect: 'none', finalAction: 'none', allowed: false},
      {source: 'tab', target: 'Finder/Differ', zone: 'bottom', previewOwner: 'none', dropEffect: 'none', finalAction: 'none', allowed: false},
      {source: 'Finder/Differ-tab', target: 'normal-pane', zone: 'right', previewOwner: 'none', dropEffect: 'none', finalAction: 'none', allowed: false},
      {source: 'file-row', target: 'normal-pane', zone: 'left', previewOwner: 'pane', dropEffect: 'copy', finalAction: 'open-file-editor-split', allowed: true},
      {source: 'multi-file-row', target: 'normal-pane', zone: 'middle', previewOwner: 'pane', dropEffect: 'copy', finalAction: 'open-files-in-pane', allowed: true},
      {source: 'directory-row', target: 'terminal-path-target', zone: 'left', previewOwner: 'pane', dropEffect: 'copy', finalAction: 'insert-directory-path-or-split', allowed: true},
      {source: 'directory-row', target: 'file-editor-drop', zone: 'left', previewOwner: 'none', dropEffect: 'none', finalAction: 'none', allowed: false},
      {source: 'tab', target: 'root-edge', zone: 'right', previewOwner: 'root', dropEffect: 'move', finalAction: 'split-root', allowed: true},
      {source: 'tab', target: 'cross-gutter', zone: 'right', previewOwner: 'none', dropEffect: 'none', finalAction: 'none', allowed: false},
    ], 'drag/drop matrix covers source x target x zone through the shared validators');
    api.setLayoutSlotsForTest(finderOnly);
    api.splitSessionAtSlot(editorItem, 'left', 'bottom');
    const editorSplit = api.serialize(api.currentSlots());
    assert.deepStrictEqual(canonical(Object.values(editorSplit.panes).filter(pane => pane.tabs.includes(api.finderItemId))), [{tabs: [api.finderItemId], active: api.finderItemId}]);
    assert.deepStrictEqual(canonical(Object.values(editorSplit.panes).filter(pane => pane.tabs.includes(editorItem))), [], 'a generic editor cannot subdivide a Side Pane');
    assert.equal(editorSplit.tree.split, 'row');

    const fullSpanA = api.registerFileEditorLayoutItem('/home/test/full-span-a.md');
    const fullSpanB = api.registerFileEditorLayoutItem('/home/test/full-span-b.md');
    const fullSpanC = api.registerFileEditorLayoutItem('/home/test/full-span-c.md');
    const fullSpanD = api.registerFileEditorLayoutItem('/home/test/full-span-d.md');
    fullSpanSlots = api.emptyLayoutSlots();
    fullSpanSlots[api.layoutTreeKey] = api.splitNode(
      'row',
      api.splitNode('column', api.leafNode('slot1'), api.leafNode('slot2'), 50),
      api.splitNode('column', api.leafNode('slot3'), api.leafNode('slot4'), 50),
      50,
    );
    fullSpanSlots.slot1 = api.paneStateWithTabs([fullSpanA], fullSpanA);
    fullSpanSlots.slot2 = api.paneStateWithTabs([fullSpanB], fullSpanB);
    fullSpanSlots.slot3 = api.paneStateWithTabs([fullSpanC], fullSpanC);
    fullSpanSlots.slot4 = api.paneStateWithTabs([fullSpanD], fullSpanD);
    api.setLayoutSlotsForTest(fullSpanSlots);
    api.splitSessionAtLayoutBoundary('__info__', 'right');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {
        split: 'row',
        pct: 80,
        children: [
          {
            split: 'row',
            pct: 50,
            children: [
              {split: 'column', pct: 50, children: [{slot: 'slot1'}, {slot: 'slot2'}]},
              {split: 'column', pct: 50, children: [{slot: 'slot3'}, {slot: 'slot4'}]},
            ],
          },
          {slot: 'slot5'},
        ],
      },
      panes: {
        slot1: {tabs: [fullSpanA], active: fullSpanA},
        slot2: {tabs: [fullSpanB], active: fullSpanB},
        slot3: {tabs: [fullSpanC], active: fullSpanC},
        slot4: {tabs: [fullSpanD], active: fullSpanD},
        slot5: {tabs: ['__info__'], active: '__info__'},
      },
    });

    api.setLayoutSlotsForTest(fullSpanSlots);
    api.splitSessionAtGutter('__prefs__', '', 'right');
    const gutterSplit = api.serialize(api.currentSlots());
    assert.equal(gutterSplit.tree.split, 'row');
    assert.deepStrictEqual(canonical(gutterSplit.tree.children[0]), {
      split: 'column',
      pct: 50,
      children: [{slot: 'slot1'}, {slot: 'slot2'}],
    });
    assert.deepStrictEqual(canonical(gutterSplit.tree.children[1]), {
      split: 'row',
      pct: 50,
      children: [
        {slot: 'slot5'},
        {split: 'column', pct: 50, children: [{slot: 'slot3'}, {slot: 'slot4'}]},
      ],
    });
    assert.deepStrictEqual(canonical(gutterSplit.panes.slot5), {tabs: ['__prefs__'], active: '__prefs__'});

    const dockedBoundarySlots = api.emptyLayoutSlots();
    dockedBoundarySlots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 22);
    dockedBoundarySlots.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    dockedBoundarySlots.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(dockedBoundarySlots);
    api.splitSessionAtLayoutBoundary('__info__', 'bottom');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {
        split: 'row',
        pct: 22,
        children: [
          {slot: 'left'},
          {split: 'column', pct: 50, children: [{slot: 'slot1'}, {slot: 'slot2'}]},
        ],
      },
      panes: {
        left: {tabs: [api.finderItemId], active: api.finderItemId},
        slot1: {tabs: ['1'], active: '1'},
        slot2: {tabs: ['__info__'], active: '__info__'},
      },
    });

    const dockedBoundaryTopSlots = api.emptyLayoutSlots();
    dockedBoundaryTopSlots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 22);
    dockedBoundaryTopSlots.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    dockedBoundaryTopSlots.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(dockedBoundaryTopSlots);
    api.splitSessionAtLayoutBoundary('__prefs__', 'top');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots()).tree), {
      split: 'row',
      pct: 22,
      children: [
        {slot: 'left'},
        {split: 'column', pct: 50, children: [{slot: 'slot2'}, {slot: 'slot1'}]},
      ],
    });

    api.setLayoutSlotsForTest(dockedBoundarySlots);
    const dockedBoundaryRects = {
      left: {left: 0, top: 0, right: 240, bottom: 800, width: 240, height: 800},
      slot1: {left: 240, top: 0, right: 1200, bottom: 800, width: 960, height: 800},
    };
    api.setLayoutColumnRectsForTest(dockedBoundaryRects);
    api.showDropPreview({boundary: 'root', zone: 'bottom', targetSlot: 'slot1', previewNode: api.gridForTest()});
    const previewInset = 6;
    assert.equal(api.gridForTest().style.getPropertyValue('--drop-preview-left'), `${dockedBoundaryRects.slot1.left + previewInset}px`, 'bottom full-span preview starts after the docked Finder');
    assert.equal(api.gridForTest().style.getPropertyValue('--drop-preview-width'), `${dockedBoundaryRects.slot1.width - previewInset * 2}px`, 'bottom full-span preview spans only the non-Finder content');
    api.clearDropPreview();

  });

  test('cross-surface host state 32: outer-edge session drags show a root full-span preview', () => {
    const dockedBoundaryMoveOnlyContent = api.emptyLayoutSlots();
    dockedBoundaryMoveOnlyContent[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 22);
    dockedBoundaryMoveOnlyContent.left = api.paneStateWithTabs([api.finderItemId], api.finderItemId);
    dockedBoundaryMoveOnlyContent.slot1 = api.paneStateWithTabs(['__info__'], '__info__');
    api.setLayoutSlotsForTest(dockedBoundaryMoveOnlyContent);
    api.splitSessionAtLayoutBoundary('__info__', 'bottom', 'slot1');
    assert.deepStrictEqual(canonical(api.serialize(api.currentSlots())), {
      tree: {split: 'row', pct: 22, children: [{slot: 'left'}, {slot: 'slot2'}]},
      panes: {
        left: {tabs: [api.finderItemId], active: api.finderItemId},
        slot2: {tabs: ['__info__'], active: '__info__'},
      },
    });

    api.setLayoutSlotsForTest(fullSpanSlots);
    const boundarySlot = new TestElement('boundary-slot');
    boundarySlot.classList.add('drop-slot');
    boundarySlot.dataset.slot = 'slot4';
    boundarySlot.rect = {left: 620, top: 0, right: 1200, bottom: 800, width: 580, height: 800};
    const boundaryEvent = dragEvent(1192, '__info__');
    boundaryEvent.target = boundarySlot;
    boundaryEvent.clientY = 400;
    const boundaryIntent = api.dropIntentForEvent(boundaryEvent, {allowBoundary: true});
    assert.equal(boundaryIntent.boundary, 'root');
    assert.equal(boundaryIntent.zone, 'right');
    api.showDropPreview(boundaryIntent);
    assert.ok(api.gridForTest().classList.contains('drop-preview-root'), 'outer-edge session drags show a root full-span preview');
    assert.equal(api.gridForTest().dataset.dropLabel, 'Full right');
    api.clearDropPreview();
    assert.equal(api.gridForTest().classList.contains('drop-preview-root'), false);
    assert.equal('dropLabel' in api.gridForTest().dataset, false);

    resizer = new TestElement('root-resizer');
    resizer.classList.add('layout-resizer');
    resizer.dataset.splitPath = '';
    resizer.rect = {left: 598, top: 0, right: 602, bottom: 800, width: 4, height: 800};
    const gutterEvent = dragEvent(601, '__info__');
    gutterEvent.target = resizer;
    gutterEvent.clientY = 400;
    const gutterIntent = api.dropIntentForEvent(gutterEvent, {allowBoundary: true});
    assert.equal(gutterIntent.boundary, 'gutter');
    assert.equal(gutterIntent.zone, 'right');
    assert.equal(gutterIntent.splitPath, '');
    api.showDropPreview(gutterIntent);
    assert.ok(api.gridForTest().classList.contains('drop-preview-gutter'), 'split-bar session drags show a full-span gutter preview');
    assert.equal(api.gridForTest().dataset.dropLabel, 'Full span');
    assert.ok(api.gridForTest().style.getPropertyValue('--drop-preview-width'), 'gutter preview geometry is explicit');
    api.clearDropPreview();

    const noPreviewSlot = new TestElement('slot-one');
    noPreviewSlot.classList.add('drop-slot');
    noPreviewSlot.dataset.slot = 'slot1';
    noPreviewSlot.rect = {left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400};
    api.setGridPreviewNodesForTest([noPreviewSlot]);
    const finderPaneDrag = dragEvent(16, api.finderItemId);
    finderPaneDrag.target = noPreviewSlot;
    finderPaneDrag.clientY = 200;
    api.handleDropDragOver(finderPaneDrag);
    assert.ok(finderPaneDrag.defaultPrevented, 'Finder pane dragover is handled so the browser does not show its own drop UI');
    assert.ok(finderPaneDrag.propagationStopped, 'Finder pane dragover is owned by the pane drag handler');
    assert.equal(finderPaneDrag.dataTransfer.dropEffect, 'none');
    assert.equal(noPreviewSlot.classList.contains('drop-preview'), false, 'a Side Pane Finder cannot preview a cross-role drop into a generic pane');
    api.setLayoutSlotsForTest(finderOnly);
    const finderStrip = tabStrip([tabElement(api.finderItemId, 100, 120)]);
    api.bindPaneTabStrip(finderStrip, 'left');
    event = dragEvent(125, '1');
    finderStrip.ondragover(event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(event.propagationStopped, true);
    assert.equal(event.dataTransfer.dropEffect, 'none');
    assert.equal(finderStrip.classList.contains('tab-drop-preview'), false, 'a Side Pane strip rejects ordinary generic tabs');
  });
}

module.exports = {runCrossSurfaceStateSuite};

if (require.main === module) {
  runSuites([runCrossSurfaceStateSuite]);
}
