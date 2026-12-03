const {
  serverSettingsSchema,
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
  sourceBetween,
  makeFileTree,
  test: registerTest,
  testAsync: registerTestAsync,
  finishSuite,
} = require('./layout_test_helper');

const {runEditorPreviewInfoGraphSuite} = require('./editor_preview_info_graph_suite');

async function runEditorPreviewSharedSuite(test, testAsync) {

test('settings refresh cannot replace a known revision with unknown metadata', () => {
  const api = loadYomux('', ['settings-revision']);
  assert.equal(api.applySettingsPayloadForTest({settings: {}, mtime_ns: 100}, {force: true}), true, 'a newer settings revision applies');
  assert.equal(api.applySettingsPayloadForTest({settings: {editor: {autosave_delay_seconds: 0}}, mtime_ns: 100}, {force: true}), false, 'a duplicate revision cannot overwrite the accepted snapshot');
  assert.equal(api.applySettingsPayloadForTest({settings: {}, mtime_ns: 0}, {force: true}), false, 'an unknown revision cannot overwrite a known revision');
  assert.equal(api.clientSettingsMtimeNsForTest(), 100, 'the accepted revision remains authoritative');
});

test('notification duration changes do not refresh unrelated runtime surfaces', () => {
  const api = loadYomux('', ['settings-notification-only']);
  const settings = JSON.parse(JSON.stringify(DEFAULT_TEST_SETTINGS));
  api.applySettingsPayloadForTest({settings, defaults: settings, mtime_ns: 1}, {initial: true});
  const previous = api.settingsStateForTest();
  const calls = [];
  const restoreOwners = api.observeSettingsApplyOwnersForTest(name => calls.push(name));
  try {
    const nextSettings = JSON.parse(JSON.stringify(settings));
    nextSettings.notifications.toast_duration_ms = 9000;
    const nextMtime = Math.max(1, api.clientSettingsMtimeNsForTest() + 1);
    assert.equal(api.applySettingsPayloadForTest({
      settings: nextSettings,
      defaults: settings,
      mtime_ns: nextMtime,
    }), true, 'the newer notification setting is accepted');
  } finally {
    restoreOwners();
  }
  const current = api.settingsStateForTest();
  const changedGroups = Object.keys(api.settingsApplyDependenciesForTest).filter(group => api.settingsDependencyChangedForTest(
    group, previous.settings, previous.defaults, current.settings, current.defaults,
  ));
  assert.deepStrictEqual(calls.filter(name => name !== 'renderPreferencesPanels'), [], `a notification-only change leaves terminal, editor, preview, autosave, CSS, theme, layout and interval owners untouched; changed groups: ${changedGroups.join(', ')}`);
});

test('settings refresh dispatches only the affected runtime owners', () => {
  const api = loadYomux('', ['settings-owner-dispatch']);
  const settings = JSON.parse(JSON.stringify(DEFAULT_TEST_SETTINGS));
  api.applySettingsPayloadForTest({settings, defaults: settings, mtime_ns: 1}, {initial: true});
  const terminalSettings = JSON.parse(JSON.stringify(settings));
  terminalSettings.appearance.terminal_font_size = 15;
  const terminalCalls = [];
  const restoreTerminalOwners = api.observeSettingsApplyOwnersForTest(name => terminalCalls.push(name));
  try {
    assert.equal(api.applySettingsPayloadForTest({settings: terminalSettings, defaults: settings, mtime_ns: 2}), true);
  } finally {
    restoreTerminalOwners();
  }
  assert.ok(terminalCalls.includes('applyCssSettings'), 'terminal font changes update their shared CSS values');
  assert.ok(terminalCalls.includes('applyTerminalRuntimeSettings'), 'terminal font changes reconfigure existing terminals');
  assert.ok(!terminalCalls.includes('applyEditorWrapPreference'), 'terminal font changes do not reconfigure editor wrapping');
  assert.ok(!terminalCalls.includes('rescheduleAllFileAutosaves'), 'terminal font changes preserve pending autosave deadlines');
  assert.ok(!terminalCalls.includes('refreshFilePreviewPopouts'), 'terminal font changes do not rerender previews');

  const autosaveSettings = JSON.parse(JSON.stringify(terminalSettings));
  autosaveSettings.editor.autosave_delay_seconds = 7;
  const autosaveCalls = [];
  const restoreAutosaveOwners = api.observeSettingsApplyOwnersForTest(name => autosaveCalls.push(name));
  try {
    assert.equal(api.applySettingsPayloadForTest({settings: autosaveSettings, defaults: settings, mtime_ns: 3}), true);
  } finally {
    restoreAutosaveOwners();
  }
  assert.ok(autosaveCalls.includes('rescheduleAllFileAutosaves'), 'autosave delay changes retime pending saves');
  assert.ok(!autosaveCalls.includes('applyTerminalRuntimeSettings'), 'autosave delay changes do not touch terminals');
});

test('YO!info focus changes only select a different canonical worktree and do not mutate graph membership', () => {
  const api = loadYomux('', ['focus-graph']);
  const graph = {
    version: 1,
    generation: 21,
    tmux_sessions: {'tmux-session:focus-graph': {id: 'tmux-session:focus-graph', name: 'focus-graph'}},
    tmux_windows: {
      'tmux-window:focus-graph:0': {id: 'tmux-window:focus-graph:0', tmux_session_id: 'tmux-session:focus-graph', index: '0', name: 'claude'},
      'tmux-window:focus-graph:1': {id: 'tmux-window:focus-graph:1', tmux_session_id: 'tmux-session:focus-graph', index: '1', name: 'bash'},
    },
    tmux_panes: {
      'tmux-pane:focus-graph:0.0': {id: 'tmux-pane:focus-graph:0.0', tmux_window_id: 'tmux-window:focus-graph:0', index: '0', target: '%focus-a', active: true, window_active: true, runtime_actor_ids: ['actor:a'], path_observation_ids: ['observation:a']},
      'tmux-pane:focus-graph:1.0': {id: 'tmux-pane:focus-graph:1.0', tmux_window_id: 'tmux-window:focus-graph:1', index: '0', target: '%focus-b', active: true, window_active: false, runtime_actor_ids: ['actor:b'], path_observation_ids: ['observation:b']},
    },
    runtime_actors: {'actor:a': {id: 'actor:a', tmux_pane_id: 'tmux-pane:focus-graph:0.0', kind: 'claude', path_observation_ids: ['observation:a']}, 'actor:b': {id: 'actor:b', tmux_pane_id: 'tmux-pane:focus-graph:1.0', kind: 'shell', path_observation_ids: ['observation:b']}},
    path_observations: {'observation:a': {id: 'observation:a', tmux_pane_id: 'tmux-pane:focus-graph:0.0', runtime_actor_id: 'actor:a', git_worktree_id: 'worktree:a', path: '/repo/a', source: 'cwd', last_observed_at: 1}, 'observation:b': {id: 'observation:b', tmux_pane_id: 'tmux-pane:focus-graph:1.0', runtime_actor_id: 'actor:b', git_worktree_id: 'worktree:b', path: '/repo/b', source: 'cwd', last_observed_at: 2}},
    git_worktrees: {'worktree:a': {id: 'worktree:a', root: '/repo/a', local_repository_id: 'local:a', current_branch_id: 'branch:a'}, 'worktree:b': {id: 'worktree:b', root: '/repo/b', local_repository_id: 'local:b', current_branch_id: 'branch:b'}},
    local_repositories: {'local:a': {id: 'local:a', local_branch_ids: ['branch:a']}, 'local:b': {id: 'local:b', local_branch_ids: ['branch:b']}},
    hosted_repositories: {},
    local_branches: {'branch:a': {id: 'branch:a', local_repository_id: 'local:a', name: 'feature/a', pull_request_ids: ['pr:a'], linear_issue_ids: []}, 'branch:b': {id: 'branch:b', local_repository_id: 'local:b', name: 'feature/b', pull_request_ids: ['pr:b'], linear_issue_ids: []}},
    pull_requests: {'pr:a': {id: 'pr:a', number: 80}, 'pr:b': {id: 'pr:b', number: 81}}, linear_issues: {}, worktree_branch_activity: {},
  };
  const info = {work_graph: graph, selected_pane: {target: '%focus-a'}, panes: [{target: '%focus-a', window: '0', pane: '0', active: true, window_active: true}, {target: '%focus-b', window: '1', pane: '0', active: true, window_active: false}]};
  api.setTranscriptInfoForTest('focus-graph', info);
  api.setTranscriptSessionOrderForTest(['focus-graph']);
  const beforeGraph = JSON.stringify(graph);
  assert.equal(api.sessionWorkSummaryForTest('focus-graph', info).selectedRepo.root, '/repo/a');
  const switched = api.applyTmuxWindowActiveIndexToTranscriptInfoForTest('focus-graph', '1', {render: false});
  assert.equal(switched, true);
  const nextInfo = api.transcriptMetadataStateForTest().payload.sessions['focus-graph'];
  assert.equal(api.sessionWorkSummaryForTest('focus-graph', nextInfo).selectedRepo.root, '/repo/b', 'focus follows the other TmuxWindow/TmuxPane observation edge');
  assert.equal(JSON.stringify(nextInfo.work_graph), beforeGraph, 'focus changes browser selection only; it does not alter canonical graph entities, PRs, or branches');
});

test('shared work-graph selectors keep tabs, popovers, and metadata on the focused canonical PR', () => {
  const api = loadYomux('', ['graph-session']);
  const graph = {
    version: 1,
    generation: 9,
    tmux_sessions: {'tmux-session:graph-session': {id: 'tmux-session:graph-session', name: 'graph-session'}},
    tmux_windows: {'tmux-window:graph-session:0': {id: 'tmux-window:graph-session:0', tmux_session_id: 'tmux-session:graph-session', index: '0', name: 'claude', tmux_pane_ids: ['tmux-pane:graph-session:0.0']}},
    tmux_panes: {'tmux-pane:graph-session:0.0': {id: 'tmux-pane:graph-session:0.0', tmux_window_id: 'tmux-window:graph-session:0', index: '0', target: '%focused', active: true, window_active: true, runtime_actor_ids: ['actor:focused'], path_observation_ids: ['observation:focused']}},
    runtime_actors: {'actor:focused': {id: 'actor:focused', tmux_pane_id: 'tmux-pane:graph-session:0.0', kind: 'claude', path_observation_ids: ['observation:focused']}},
    path_observations: {'observation:focused': {id: 'observation:focused', tmux_pane_id: 'tmux-pane:graph-session:0.0', runtime_actor_id: 'actor:focused', git_worktree_id: 'worktree:focused', path: '/canonical/focused/src', source: 'cwd', last_observed_at: 100}},
    git_worktrees: {'worktree:focused': {id: 'worktree:focused', root: '/canonical/focused', local_repository_id: 'local:focused', hosted_repository_id: 'hosted:focused', current_branch_id: 'branch:focused'}},
    local_repositories: {'local:focused': {id: 'local:focused', common_git_dir: '/canonical/focused/.git', local_branch_ids: ['branch:focused', 'branch:other']}},
    hosted_repositories: {'hosted:focused': {id: 'hosted:focused', url: 'https://github.test/canonical/focused'}},
    local_branches: {
      'branch:focused': {id: 'branch:focused', local_repository_id: 'local:focused', name: 'feature/canonical', subject: 'canonical branch subject', pull_request_ids: ['pr:80'], linear_issue_ids: ['linear:CAN-80']},
      'branch:other': {id: 'branch:other', local_repository_id: 'local:focused', name: 'other', pull_request_ids: [], linear_issue_ids: []},
    },
    pull_requests: {'pr:80': {id: 'pr:80', hosted_repository_id: 'hosted:focused', number: 80, title: 'Canonical graph PR', url: 'https://github.test/canonical/focused/pull/80', state: 'open'}},
    linear_issues: {'linear:CAN-80': {id: 'linear:CAN-80', identifier: 'CAN-80', title: 'Canonical graph issue', url: 'https://linear.test/CAN-80'}},
    worktree_branch_activity: {},
  };
  api.setTranscriptInfoForTest('graph-session', {
    work_graph: graph,
    selected_pane: {target: '%focused', current_path: '/legacy/stale'},
    panes: [{target: '%focused', window: '0', pane: '0', active: true, window_active: true, current_path: '/canonical/focused/src'}],
    project: {git: {root: '/legacy/stale', branch: 'legacy', other_branches: {branches: [{name: 'legacy', current: true, pull_request: {number: 999, title: 'Wrong legacy PR'}}]}}, pull_request: {number: 999, title: 'Wrong legacy PR'}, linear: [{identifier: 'LEG-999', title: 'Wrong legacy issue'}], repos: []},
  });
  api.setTranscriptSessionOrderForTest(['graph-session']);
  assert.deepStrictEqual(canonical(api.branchIdsForGitWorktreeForTest({work_graph: graph}, 'worktree:focused')), ['branch:focused', 'branch:other'], 'worktree branch selector exposes the LocalGitRepository inventory once');
  const summary = canonical(api.sessionWorkSummaryForTest('graph-session', {work_graph: graph, selected_pane: {target: '%focused'}}));
  assert.deepStrictEqual(summary.focusedRepositoryIds, ['local:focused']);
  assert.deepStrictEqual(summary.pullRequestIds, ['pr:80']);
  assert.equal(summary.git.root, '/canonical/focused');
  assert.equal(summary.pullRequests[0].number, 80);
  const unmatchedTarget = canonical(api.sessionWorkSummaryForTest('graph-session', {
    work_graph: graph,
    selected_pane: {target: '%missing'},
    project: {git: {root: '/unrelated/yo7110'}},
  }));
  assert.equal(unmatchedTarget.selectedRepo, null, 'an unmatched explicit pane target cannot inherit a different repository');
  assert.equal(unmatchedTarget.selectedPath, '', 'an unmatched explicit pane target has no inferred path');
  assert.deepEqual(unmatchedTarget.focusedRepositories, [], 'an unmatched explicit pane target has no repositories');
  assert.deepEqual(unmatchedTarget.focusedPaths, [], 'an unmatched explicit pane target has no observed paths');
  assert.equal(api.sessionTabDescriptionForTest('graph-session', {
    work_graph: graph,
    selected_pane: {target: '%missing'},
    project: {git: {root: '/unrelated/yo7110'}},
  }).includes('yo7110'), false, 'tab description does not borrow an unrelated checkout path');
  assert.equal(api.displayPullRequestForTest({work_graph: graph, selected_pane: {target: '%focused'}}).number, 80);
  assert.ok(api.sessionTabDescriptionForTest('graph-session', {work_graph: graph, selected_pane: {target: '%focused'}}).includes('Canonical graph PR'), 'tab description uses the graph PR rather than project.pull_request');
  assert.ok(api.tabMenuDetailText('graph-session').includes('feature/canonical'), 'tab menu metadata uses the graph branch rather than the stale project branch');
  assert.equal(api.tabMenuDetailText('graph-session').includes('LEG-999'), false, 'legacy Linear metadata cannot leak into graph-backed tab details');
  const tabberTree = api.buildTabberNormalRowsForTest();
  assert.equal(JSON.stringify(tabberTree).includes('legacy'), false, 'Tabber does not show a conflicting legacy project branch');
});

test('graph-backed TmuxSession PR decoration aggregates ambiguous focused PRs', () => {
  const api = loadYomux('', ['aggregate-session']);
  const graph = {
    version: 1,
    generation: 10,
    tmux_sessions: {'tmux-session:aggregate-session': {id: 'tmux-session:aggregate-session', name: 'aggregate-session'}},
    tmux_windows: {'tmux-window:aggregate-session:0': {id: 'tmux-window:aggregate-session:0', tmux_session_id: 'tmux-session:aggregate-session', index: '0', name: 'bash', tmux_pane_ids: ['tmux-pane:aggregate-session:0.0']}},
    tmux_panes: {'tmux-pane:aggregate-session:0.0': {id: 'tmux-pane:aggregate-session:0.0', tmux_window_id: 'tmux-window:aggregate-session:0', index: '0', target: '%aggregate', active: true, window_active: true, runtime_actor_ids: ['actor:aggregate'], path_observation_ids: ['observation:one', 'observation:two']}},
    runtime_actors: {'actor:aggregate': {id: 'actor:aggregate', tmux_pane_id: 'tmux-pane:aggregate-session:0.0', kind: 'bash', path_observation_ids: ['observation:one', 'observation:two']}},
    path_observations: {
      'observation:one': {id: 'observation:one', tmux_pane_id: 'tmux-pane:aggregate-session:0.0', runtime_actor_id: 'actor:aggregate', git_worktree_id: 'worktree:one', path: '/repo/one', source: 'cwd', last_observed_at: 10},
      'observation:two': {id: 'observation:two', tmux_pane_id: 'tmux-pane:aggregate-session:0.0', runtime_actor_id: 'actor:aggregate', git_worktree_id: 'worktree:two', path: '/repo/two', source: 'cwd', last_observed_at: 11},
    },
    git_worktrees: {
      'worktree:one': {id: 'worktree:one', root: '/repo/one', local_repository_id: 'local:one', hosted_repository_id: 'hosted:one', current_branch_id: 'branch:one'},
      'worktree:two': {id: 'worktree:two', root: '/repo/two', local_repository_id: 'local:two', hosted_repository_id: 'hosted:two', current_branch_id: 'branch:two'},
    },
    local_repositories: {'local:one': {id: 'local:one', local_branch_ids: ['branch:one']}, 'local:two': {id: 'local:two', local_branch_ids: ['branch:two']}},
    hosted_repositories: {'hosted:one': {id: 'hosted:one', url: 'https://github.test/one'}, 'hosted:two': {id: 'hosted:two', url: 'https://github.test/two'}},
    local_branches: {'branch:one': {id: 'branch:one', local_repository_id: 'local:one', name: 'one', pull_request_ids: ['pr:1'], linear_issue_ids: []}, 'branch:two': {id: 'branch:two', local_repository_id: 'local:two', name: 'two', pull_request_ids: ['pr:2'], linear_issue_ids: []}},
    pull_requests: {'pr:1': {id: 'pr:1', hosted_repository_id: 'hosted:one', number: 1, title: 'First PR'}, 'pr:2': {id: 'pr:2', hosted_repository_id: 'hosted:two', number: 2, title: 'Second PR'}},
    linear_issues: {}, worktree_branch_activity: {},
  };
  const info = {work_graph: graph, selected_pane: {target: '%aggregate'}, panes: [{target: '%aggregate', window: '0', pane: '0', active: true, window_active: true}]};
  api.setTranscriptInfoForTest('aggregate-session', info);
  const summary = canonical(api.sessionWorkSummaryForTest('aggregate-session', info));
  assert.deepStrictEqual(summary.pullRequests.map(pr => pr.number), [1, 2], 'both focused worktree PRs remain in the summary');
  assert.equal(summary.focusedPullRequest, null, 'an ambiguous TmuxSession does not elect one PR as session-wide');
  assert.equal(api.displayPullRequestForTest(info), null, 'singular PR rendering is disabled for an ambiguous graph target');
  assert.equal(api.sessionTabDescriptionForTest('aggregate-session', info), '2 PRs', 'tab description reports an explicit aggregate');
  assert.ok(api.tabMenuDetailText('aggregate-session', info).includes('2 PRs'), 'menu detail keeps the aggregate rather than a random PR number');
});

await testAsync('moving terminal and YO!info YOTabs changes only YOPane layout state, not the canonical work graph', async () => {
  const api = loadYomux('', ['1']);
  const graph = {
    version: 1,
    generation: 22,
    tmux_sessions: {'tmux-session:1': {id: 'tmux-session:1', name: '1', tmux_window_ids: ['tmux-window:1:0'], tmux_pane_ids: ['tmux-pane:1:0.0'], runtime_actor_ids: [], path_observation_ids: ['observation:1']}},
    tmux_windows: {'tmux-window:1:0': {id: 'tmux-window:1:0', tmux_session_id: 'tmux-session:1', index: '0', name: 'bash', tmux_pane_ids: ['tmux-pane:1:0.0']}},
    tmux_panes: {'tmux-pane:1:0.0': {id: 'tmux-pane:1:0.0', tmux_window_id: 'tmux-window:1:0', index: '0', target: '%one', active: true, window_active: true, runtime_actor_ids: [], path_observation_ids: ['observation:1']}},
    runtime_actors: {},
    path_observations: {'observation:1': {id: 'observation:1', tmux_pane_id: 'tmux-pane:1:0.0', runtime_actor_id: null, git_worktree_id: 'worktree:1', path: '/repo/one', source: 'cwd', last_observed_at: 1}},
    git_worktrees: {'worktree:1': {id: 'worktree:1', root: '/repo/one', local_repository_id: 'local:1', current_branch_id: 'branch:1'}},
    local_repositories: {'local:1': {id: 'local:1', local_branch_ids: ['branch:1']}},
    hosted_repositories: {'hosted:1': {id: 'hosted:1', url: 'https://github.test/one'}},
    local_branches: {'branch:1': {id: 'branch:1', local_repository_id: 'local:1', name: 'feature/one', pull_request_ids: ['pr:1'], linear_issue_ids: []}},
    pull_requests: {'pr:1': {id: 'pr:1', hosted_repository_id: 'hosted:1', number: 80, title: 'Canonical graph PR'}},
    linear_issues: {},
    worktree_branch_activity: {},
  };
  const info = {work_graph: graph, selected_pane: {target: '%one'}, panes: [{target: '%one', window: '0', pane: '0', active: true, window_active: true}]};
  api.setTranscriptInfoForTest('1', info);
  const beforeGraph = JSON.stringify(graph);
  api.setLayoutSlotsForTest({
    __tree: {dir: 'row', a: {slot: 'left'}, b: {slot: 'right'}, pct: 50},
    left: {tabs: ['1', api.infoItemId], active: '1'},
    right: {tabs: [], active: null},
  });

  assert.equal(await api.moveSessionToSlot('1', 'right', 'left', 0), true, 'terminal YOTab moves between YOPanes');
  assert.equal(await api.moveSessionToSlot(api.infoItemId, 'right', 'left', 1), true, 'YO!info YOTab moves between YOPanes');
  const layout = canonical(api.serialize(api.layoutSlotsForTest()));
  assert.deepStrictEqual(layout, {
    tree: {slot: 'right'},
    panes: {
      right: {tabs: ['1', api.infoItemId], active: api.infoItemId},
    },
  }, 'both browser tabs move between YOPanes, while layout compaction remains a browser-only YOPane concern');
  assert.equal(JSON.stringify(info.work_graph), beforeGraph, 'YOPane/YOTab movement cannot mutate TmuxSession graph edges');
  assert.equal(api.sessionWorkSummaryForTest('1', info).pullRequests[0].number, 80, 'canonical graph selectors remain intact after layout-only movement');
});

test('YO!info deduplicates graph worktree rows but exposes observed-path evidence', () => {
  const api = loadYomux('', ['observation-session']);
  const graph = {
    version: 1,
    generation: 8,
    tmux_sessions: {'tmux-session:observation-session': {id: 'tmux-session:observation-session', name: 'observation-session'}},
    tmux_windows: {'tmux-window:observation-session:0': {id: 'tmux-window:observation-session:0', tmux_session_id: 'tmux-session:observation-session', index: '0', name: 'codex'}},
    tmux_panes: {'tmux-pane:observation-session:0.0': {id: 'tmux-pane:observation-session:0.0', tmux_window_id: 'tmux-window:observation-session:0', index: '0', target: '%observation', active: true, window_active: true}},
    runtime_actors: {'actor:claude': {id: 'actor:claude', tmux_pane_id: 'tmux-pane:observation-session:0.0', kind: 'claude', path_observation_ids: ['observation:root', 'observation:src']}, 'actor:bash': {id: 'actor:bash', tmux_pane_id: 'tmux-pane:observation-session:0.0', kind: 'bash', path_observation_ids: ['observation:test']}},
    path_observations: {
      'observation:root': {id: 'observation:root', runtime_actor_id: 'actor:claude', git_worktree_id: 'worktree:shared', path: '/repo/shared', source: 'actor-cwd', last_observed_at: 101},
      'observation:src': {id: 'observation:src', runtime_actor_id: 'actor:claude', git_worktree_id: 'worktree:shared', path: '/repo/shared/src/app.js', source: 'edit', last_observed_at: 103},
      'observation:test': {id: 'observation:test', runtime_actor_id: 'actor:bash', git_worktree_id: 'worktree:shared', path: '/repo/shared/tests/app.test.js', source: 'pane-cwd', last_observed_at: 102},
    },
    git_worktrees: {'worktree:shared': {id: 'worktree:shared', root: '/repo/shared', local_repository_id: 'local:shared', current_branch_id: 'branch:shared'}},
    local_repositories: {'local:shared': {id: 'local:shared', common_git_dir: '/repo/.git', local_branch_ids: ['branch:shared']}},
    hosted_repositories: {},
    local_branches: {'branch:shared': {id: 'branch:shared', local_repository_id: 'local:shared', name: 'shared-work', pull_request_ids: [], linear_issue_ids: [], pull_request_lookup_state: 'none'}},
    pull_requests: {},
    linear_issues: {},
    worktree_branch_activity: {},
  };
  api.setTranscriptInfoForTest('observation-session', {work_graph: graph});
  api.setTranscriptSessionOrderForTest(['observation-session']);
  const rows = api.infoBranchRows();
  assert.equal(rows.length, 1, 'three observed paths under one worktree still create one default branch row');
  assert.deepStrictEqual(canonical(rows[0].pathObservations.map(item => [item.path, item.actorKind, item.source])), [
    ['/repo/shared/src/app.js', 'claude', 'edit'],
    ['/repo/shared/tests/app.test.js', 'bash', 'pane-cwd'],
    ['/repo/shared', 'claude', 'actor-cwd'],
  ], 'the row retains each canonical observation with actor and source evidence in recency order');
  const html = api.infoRecordHtmlForTest(rows[0]);
  assert.ok(html.includes('3 paths') && html.includes('/repo/shared/src/app.js') && html.includes('claude') && html.includes('edit'), 'the expandable path evidence exposes the observed path, actor, and source');
  const records = api.infoRelationshipRecords(rows);
  assert.equal(records[0].branchState, 'current', 'the relationship projection preserves the GitWorktree current-branch edge');
  assert.ok(api.infoRecordHtmlForTest(records[0]).includes('info-tree-branch-state-current'), 'the projected current branch renders its distinct state badge');
  assert.equal(records.length, 2, 'two RuntimeActors produce two relationship records for the same deduplicated branch row');
  assert.ok(records.every(record => record.branchLabel === 'shared-work'), 'the graph branch survives every relationship-record projection');
  const searchFields = records.flatMap(record => api.infoRecordSearchFieldsForTest(record));
  assert.ok(searchFields.some(field => field.kind === 'path' && field.text === '/repo/shared/src/app.js'), 'relationship search indexes each canonical observed subpath');
  assert.ok(searchFields.some(field => field.kind === 'ai' && field.text === 'claude'), 'relationship search indexes the RuntimeActor kind');
  assert.ok(searchFields.some(field => field.kind === 'tmux-pane' && field.text.includes('%observation')), 'relationship search indexes the canonical TmuxPane target');
  for (const query of ['shared', 'app.js', 'claude', 'bash', 'observation-session']) {
    api.setInfoSearchForTest(query, {publish: false, render: false});
    assert.ok(api.infoFilteredRecordsForTest(records).length >= 1, `canonical relationship search resolves ${query}`);
  }
});

test('YO!info graph rows preserve collapse, search, keyboard controls, and narrow Side Pane CSS contracts', () => {
  const api = loadYomux('', ['graph-ui']);
  const rows = [{
    id: 'graph-ui-row',
    path: '/repo/graph-ui', pathKey: '/repo/graph-ui', pathLabel: '/repo/graph-ui', pathTitle: '/repo/graph-ui',
    gitWorktreeId: 'worktree:graph-ui', gitWorktreeLabel: '/repo/graph-ui', gitWorktreeTitle: '/repo/graph-ui',
    localRepositoryId: 'local:graph-ui', localRepositoryLabel: '/repo/graph-ui', localRepositoryTitle: '/repo/.git',
    hostedRepositoryId: 'hosted:graph-ui', hostedRepositoryLabel: 'https://github.test/graph-ui', hostedRepositoryTitle: 'https://github.test/graph-ui',
    branch: 'feature/graph-ui', branchId: 'branch:graph-ui', branchState: 'current', branchStateLabel: 'Current',
    tabAgents: [{session: 'graph-ui', label: 'graph-ui / 0:codex', tabLabel: 'graph-ui', aiLabel: '0:codex', kind: 'codex', window: '0', windowIndex: '0', pane: '0', tmux_pane_id: 'tmux-pane:graph-ui:0.0', tmux_pane_label: '0.0', tmux_pane_target: '%graph-ui'}],
    pathTabAgents: [], pathObservations: [{id: 'observation:graph-ui', path: '/repo/graph-ui/src/main.py', source: 'edit', actorKind: 'codex', lastObservedAt: 1}],
  }];
  const records = api.infoRelationshipRecords(rows);
  const tree = api.infoGroupTree(records, ['git-worktree', 'branch']);
  const groupKey = api.infoTreeGroupCollapseKeyForTest(tree.children[0]);
  api.setInfoTreeGroupCollapsedForTest(groupKey, true);
  assert.ok(!api.infoTreeHtmlForTest(records, ['git-worktree', 'branch']).match(new RegExp(`data-info-group-key="${groupKey}"[^>]* open`)), 'a canonical GitWorktree group remains collapsed after its graph-backed tree rerenders');
  api.setInfoSearchForTest('main.py', {publish: false, render: false});
  assert.equal(api.infoFilteredRecordsForTest(records).length, 1, 'graph-backed observed path remains searchable after collapse state changes');
  const infoPanelSource = fs.readFileSync('static_src/js/yomux/80_info_panel.js', 'utf8');
  const css = fs.readFileSync('static_src/css/yomux/50_terminal_file_tree.css', 'utf8');
  assert.ok(/delegate\(panel, 'keydown', '\[data-info-search\]'/.test(infoPanelSource) || /panel\.addEventListener\('keydown'/.test(infoPanelSource), 'YO!info keeps keyboard handling on the persistent panel owner');
  assert.ok(/@container info-tree-record \(max-width: 48rem\)[\s\S]*\.info-tree-field\s*\{[\s\S]*grid-template-columns:\s*minmax\(0, 1fr\)/.test(css), 'every graph row responds to its own narrow container with one readable field column');
  assert.doesNotMatch(css, /\.dv-groupview\[data-pane-role="side"\] \.info-tree-field\s*\{/, 'Vertical Side Panes do not retain a divergent field-stacking copy');
});

test('YO!info exposes canonical work-graph dimensions and migration-safe grouping depth', () => {
  const api = loadYomux('', ['1']);
  const keys = api.infoGroupDimensions().map(dimension => dimension.key);
  assert.deepStrictEqual(canonical(keys), [
    'tab', 'tmux-session', 'tmux-window', 'tmux-pane', 'ai', 'path',
    'git-worktree', 'local-repository', 'hosted-repository', 'branch', 'pr', 'linear',
  ], 'each normalized graph entity has an explicit YO!info grouping dimension');
  api.setInfoGroupingForTest([
    'tmux-session', 'tmux-window', 'tmux-pane', 'ai', 'git-worktree', 'branch', 'pr',
  ]);
  assert.deepStrictEqual(canonical(api.currentInfoGroupingForTest()), [
    'tmux-session', 'tmux-window', 'tmux-pane', 'ai', 'git-worktree', 'branch',
  ], 'saved grouping retains the canonical six-level chain and safely caps longer legacy state');
});

test('YO!info makes normalized branch activity state visible without hiding the branch name', () => {
  const api = loadYomux('', ['1']);
  for (const state of ['current', 'worked', 'available', 'missing']) {
    const html = api.infoRecordHtmlForTest({
      id: `branch-${state}`,
      branchKey: `feature/${state}`,
      branchLabel: `feature/${state}`,
      branchTitle: `feature/${state}`,
      branchState: state,
      updated: '',
    });
    assert.ok(html.includes(`feature/${state}`), `${state} branch keeps its canonical name visible`);
    assert.ok(html.includes(`info-tree-branch-state-${state}`), `${state} branch renders an explicit normalized state`);
  }
  const projected = api.infoRelationshipRecords([
    {branch: 'feature/current', branchState: 'current', tabAgents: [{session: '1', label: '1 / 0:codex', tabLabel: '1', aiLabel: '0:codex', kind: 'codex'}]},
    {branch: 'feature/other', branchState: 'available', tabAgents: [{session: '1', label: '1 / 0:codex', tabLabel: '1', aiLabel: '0:codex', kind: 'codex'}]},
  ]);
  assert.deepStrictEqual(canonical(projected.map(record => [record.branchLabel, record.branchState])), [
    ['feature/current', 'current'], ['feature/other', 'available'],
  ], 'relationship projection distinguishes the path worktree current branch from other available repository branches');
});

test('YO!info retains every canonical branch PR and renders explicit unresolved lookup states', () => {
  const api = loadYomux('', ['1']);
  const html = api.infoRecordHtmlForTest({
    id: 'branch-multiple-prs',
    prKey: '#91',
    prValues: [
      {number: 90, title: 'closed historical PR', state: 'closed', url: 'https://example.test/pull/90'},
      {number: 91, title: 'open current PR', state: 'open', url: 'https://example.test/pull/91'},
    ],
  });
  assert.ok(html.includes('pull/90') && html.includes('#90') && html.includes('closed historical PR'), 'YO!info keeps the historical PR instead of projecting only the first branch PR');
  assert.ok(html.includes('pull/91') && html.includes('#91') && html.includes('open current PR'), 'YO!info keeps the current PR in the same canonical branch context');
  const staleHtml = api.infoRecordHtmlForTest({id: 'branch-stale-pr', prKey: '__no_pr__', prLookupState: 'stale'});
  const errorHtml = api.infoRecordHtmlForTest({id: 'branch-error-pr', prKey: '__no_pr__', prLookupState: 'error'});
  assert.ok(staleHtml.includes('info-tree-pr-lookup-state-stale'), 'YO!info distinguishes retained stale PR evidence from no PR');
  assert.ok(errorHtml.includes('info-tree-pr-lookup-state-error'), 'YO!info distinguishes a lookup failure from a successful no-PR result');
});

test('YO!info aggregates canonical PR count without collapsing branch-context PRs', () => {
  const api = loadYomux('', ['1']);
  const record = {
    id: 'branch-two-prs',
    prKey: '#91',
    prTitle: '#91 current PR',
    prValues: [
      {id: 'pr:90', number: 90, title: 'closed historical PR', state: 'closed', url: 'https://example.test/pull/90'},
      {id: 'pr:91', number: 91, title: 'open current PR', state: 'open', url: 'https://example.test/pull/91'},
    ],
  };
  const html = api.infoRecordHtmlForTest(record);
  assert.ok(html.includes('2 PRs'), 'a branch context visibly reports the number of distinct canonical PRs');
  assert.ok(html.includes('pull/90') && html.includes('pull/91'), 'the aggregate leaves both canonical PR links visible rather than choosing one session PR');
  const group = api.infoGroupTree([record, {...record, id: 'same-pr-again'}], ['pr']);
  assert.equal(group.children.length, 1, 'higher-level grouping uses the focused canonical PR identity rather than multiplying identical PR rows');
  for (const state of ['loading', 'none', 'stale', 'error']) {
    const stateHtml = api.infoRecordHtmlForTest({id: `pr-${state}`, prKey: '__no_pr__', prLookupState: state});
    assert.ok(stateHtml.includes(`info-tree-pr-lookup-state-${state}`), `${state} remains visibly distinct when no PR object is available`);
  }
});


}

function tmuxWindowButtonElement(session, index, active = false) {
  const button = new TestElement(`tmux-window-${session}-${index}`, 'button');
  button.className = `tab tmux-window-button${active ? ' active' : ''}`;
  button.dataset.windowIndex = String(index);
  button.dataset.windowSession = session;
  button.setAttribute('aria-pressed', active ? 'true' : 'false');
  return button;
}

function tmuxWindowBarElement(session, buttons) {
  const bar = new TestElement(`tmux-window-bar-${session}`);
  bar.dataset.tmuxWindowBar = session;
  buttons.forEach(button => bar.appendChild(button));
  return bar;
}

function activeTmuxWindowIndexesFromHtml(html) {
  return [...String(html || '').matchAll(/<button\b([^>]*)>/g)]
    .filter(([, attrs]) => /\btmux-window-button\b/.test(attrs) && /\bactive\b/.test(attrs))
    .map(([, attrs]) => attrs.match(/\bdata-window-index="([^"]+)"/)?.[1] || '');
}

function activeTmuxWindowIndexesFromElement(root) {
  return Array.from(root.querySelectorAll('.tmux-window-button[data-window-index]'))
    .filter(button => button.classList.contains('active'))
    .map(button => button.dataset.windowIndex || '');
}

function tmuxWindowButtonFromElement(root, index) {
  return root.querySelector(`.tmux-window-button[data-window-index="${String(index)}"]`);
}

function tmuxWindowPanesFixture() {
  return [
    {window: '2', window_name: 'codex', window_active: false, active: true, command: 'node', pid: 222},
    {window: '1', window_name: 'bash', window_active: false, active: true, command: 'bash', pid: 111},
    {window: '3', window_name: 'node', process_label: 'codex', process_label_pid: 3333, pid: 333, window_active: true, active: true, command: 'node'},
  ];
}

function infoRelationshipFixture() {
  const api = loadYomux('', ['tab-a', 'tab-b', '1']);
  const appProject = {
    git: {
      root: '/repo/app',
      branch: 'main',
      other_branches: {
        branches: [
          {name: 'main', current: true, updated: 'today', updated_ts: 500, subject: 'app main', pull_request: {number: 10, url: 'https://example.test/pull/10', title: 'App main PR full description', state: 'open', checks: {state: 'failure', summary: 'CI error'}}, linear_ids: ['XYZ-10'], linear: [{identifier: 'XYZ-10', title: 'Main Linear description', url: 'https://linear.test/XYZ-10'}]},
          {name: 'feature/app', current: false, updated: 'yesterday', updated_ts: 200, subject: 'app feature', pull_request: {number: 11, url: 'https://example.test/pull/11', title: 'App feature PR linked through path', merged: true}},
        ],
      },
    },
    repos: [{
      root: '/repo/lib',
      branch: 'lib-main',
      other_branches: {branches: [
        {name: 'lib-main', current: true, updated: 'today', updated_ts: 450, subject: 'lib main'},
      ]},
    }],
    pull_request: null,
    linear: [],
  };
  api.setTranscriptInfoForTest('tab-a', {
    agent_windows: [
      {kind: 'claude', state: 'working', window_index: 0, pane_target: '%tab-a-claude', git: {root: '/repo/app', branch: 'main'}},
      {kind: 'codex', state: 'idle', window_index: 0, pane_target: '%tab-a-codex', git: {root: '/repo/lib', branch: 'lib-main'}},
    ],
    project: appProject,
  });
  api.setTranscriptInfoForTest('tab-b', {
    agent_windows: [{kind: 'codex', state: 'needs-input', window_index: 0, git: {root: '/repo/app', branch: 'main'}}],
    project: appProject,
  });
  api.setAutoApproveStateForTest('tab-a', {agent_windows: [
    {kind: 'claude', state: 'working', window_index: 0, pane_target: '%tab-a-claude'},
    {kind: 'codex', state: 'idle', window_index: 0, pane_target: '%tab-a-codex'},
  ]});
  api.setAutoApproveStateForTest('tab-b', {agent_windows: [
    {kind: 'codex', state: 'needs-input', window_index: 0},
  ]});
  const records = api.infoRelationshipRecords();
  return {
    api,
    records,
    appMainRecord: records.find(record => record.pathKey === '/repo/app' && record.branchKey === 'main' && record.tabLabel === 'tab-a'),
  };
}

// Keep the large editor/preview behavior catalog in one source module, but distribute its
// independent test units across small executable shards.  Every shard walks the same ordered
// registrations; the index modulo makes a unit belong to exactly one child process.
async function runEditorPreviewSuite({shardIndex = 0, shardCount = 1} = {}) {
  if (!Number.isInteger(shardIndex) || !Number.isInteger(shardCount) || shardCount < 1 || shardIndex < 0 || shardIndex >= shardCount) {
    throw new RangeError(`invalid editor preview shard ${shardIndex}/${shardCount}`);
  }
  let testIndex = 0;
  const ownsNextTest = () => {
    const owned = testIndex % shardCount === shardIndex;
    testIndex += 1;
    return owned;
  };
  const test = (name, callback) => {
    if (ownsNextTest()) registerTest(name, callback);
  };
  const testAsync = (name, callback) => {
    if (!ownsNextTest()) return Promise.resolve();
    return registerTestAsync(name, callback);
  };
  await runEditorPreviewInfoGraphSuite(test, testAsync);
  await runEditorPreviewSharedSuite(test, testAsync);
  test('frontend primitives have one shared core owner', () => {
    const api = loadYomux('', ['1']);
    const coreSource = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const allSource = fs.readdirSync('static_src/js/yomux')
      .filter(name => name.endsWith('.js'))
      .map(name => fs.readFileSync(`static_src/js/yomux/${name}`, 'utf8'))
      .join('\n');
    for (const name of ['safeDecodeURIComponent', 'utf8ByteLength', 'performanceNow', 'domDataAttributeName', 'singleLineText']) {
      assert.equal((allSource.match(new RegExp(`^function ${name}\\(`, 'gm')) || []).length, 1, `${name} has one declaration`);
      assert.ok(coreSource.includes(`function ${name}(`), `${name} is owned by the earliest shared core partial`);
    }
    for (const removed of ['readableParamComponentDecode', 'safeDecodePathComponent', 'safeDecodeMarkdownUrlPath', 'domBuilderDataAttributeName', 'dataAttributeName', 'terminalAttentionTextPart', 'infoSearchText', 'jsDebugByteLength', 'clientPerfNow']) {
      assert.equal(new RegExp(`^function ${removed}\\(`, 'm').test(allSource), false, `${removed} duplicate is removed`);
    }
    assert.equal(api.safeDecodeURIComponent('hello%20world'), 'hello world');
    assert.equal(api.safeDecodeURIComponent('%E0%A4%A'), '%E0%A4%A', 'malformed URI input returns the original text');
    assert.equal(api.utf8ByteLength('A優'), 4, 'UTF-8 byte length counts multibyte text');
    assert.equal(api.domDataAttributeName('windowIndex'), 'data-window-index');
    assert.equal(api.singleLineText('  one\n\t two  '), 'one two');
    assert.equal(Number.isFinite(api.performanceNow()), true);
  });

  test('split preview keeps source ownership across reflected scroll events and converges after CodeMirror measures', () => {
    const popoutSource = fs.readFileSync('static_src/js/yomux/91_preview_popout.js', 'utf8');
    assert.match(popoutSource, /function scheduleFilePreviewPopoutEdgeConvergence[\s\S]*scrollSyncOwner\?\.generation !== state\.generation[\s\S]*stableSnapshots >= 2[\s\S]*if \(record\.previewAsync\) return;[\s\S]*scrollConvergence = null/, 'popout edge convergence is generation-bound and retires only after async work plus stable measured bottoms');
    assert.match(popoutSource, /function filePreviewPopoutScrollSyncReady[\s\S]*scrollSyncFrame[\s\S]*scrollConvergenceFrame[\s\S]*scrollConvergence[\s\S]*previewAsync[\s\S]*navigationWrite/, 'popout readiness includes queued frames, convergence, asynchronous rendering, and deferred navigation writes');
    assert.match(popoutSource, /function syncFilePreviewPopoutScroll[\s\S]*filePreviewPopoutReflectedScrollMatches[\s\S]*beginFilePreviewPopoutScrollOwner\(record, \{kind: 'popout'/, 'reflected writes cannot steal ownership while a genuine popup scroll can');
    assert.match(popoutSource, /function claimFilePreviewPopoutUserScroll[\s\S]*claimPreviewScrollUserOwnership[\s\S]*beginFilePreviewPopoutScrollOwner[\s\S]*function bindFilePreviewPopoutControls[\s\S]*beginUserScroll[\s\S]*claimFilePreviewPopoutUserScroll\(record, previewWindow\)/, 'touchstart and other direct popout intent synchronously cancel stale restores and edge convergence before their next frame');
    assert.match(popoutSource, /function scheduleFilePreviewPopoutApplyWhenIdle[\s\S]*filePreviewPopoutScrollInputActive[\s\S]*filePreviewPopoutSnapshotRetryMs[\s\S]*function applyFilePreviewPopoutSnapshot[\s\S]*scheduleFilePreviewPopoutApplyWhenIdle/, 'popout snapshot replacement coalesces behind the same active input owner');
    assert.match(popoutSource, /function writeFilePreviewPopoutAfterNavigation\(path, previewWindow, snapshot, previewGeneration\)[\s\S]*record\.navigationWrite !== job[\s\S]*filePreviewPopoutGenerationMatches\(path, previewWindow, previewGeneration\)[\s\S]*settleFilePreviewPopoutNavigationWrite/, 'deferred navigation writes validate the current record, window, and generation at the actual write boundary');
    assert.match(popoutSource, /function applyFilePreviewPopoutAsync[\s\S]*return apply\(snapshot\)[\s\S]*completion\.then\(finish, finish\)/, 'async readiness follows the apply result through a deferred navigation write instead of retiring when it is merely scheduled');
    assert.match(popoutSource, /const listenerOptions = type === 'scroll' \|\| type === 'wheel' \|\| type\.startsWith\('touch'\) \? \{passive: true\} : undefined;[\s\S]*scope\.ownEvent\([^\n]+listenerOptions\)/, 'scroll, wheel, and touch lifecycle listeners remain passive; click, pointer, and keyboard controls can prevent defaults');
    const frames = [];
    const measures = [];
    let now = 0;
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      performance: {now: () => now},
      requestAnimationFrame(callback) {
        frames.push(callback);
        return frames.length;
      },
      setTimeout(callback, delay) {
        if (Number(delay) === 0) callback();
        return 0;
      },
    });
    const path = '/repo/split-scroll.md';
    const item = api.fileEditorItemFor(path);
    api.setFileEditorViewMode(path, 'split', item);

    const panel = new TestElement('split-scroll-panel');
    panel.dataset.filePath = path;
    panel.dataset.layoutItem = item;
    const content = new TestElement('split-scroll-content');
    content.classList.add('file-editor-content', 'split-preview');
    const preview = new TestElement('split-scroll-preview');
    preview.classList.add('file-editor-preview-pane-panel');
    preview.clientHeight = 100;
    preview.scrollHeight = 1000;
    preview.scrollTop = 400;
    const editor = new TestElement('split-scroll-editor');
    editor.clientHeight = 100;
    editor.scrollHeight = 900;
    editor.scrollTop = 0;
    panel.append(content, preview);
    panel._cmView = {
      scrollDOM: editor,
      requestMeasure(request) { measures.push(request); },
    };

    const runFrame = () => {
      assert.ok(frames.length > 0, 'a requested animation frame is pending');
      frames.shift()();
    };
    const runMeasure = () => {
      assert.ok(measures.length > 0, 'a CodeMirror measure is pending');
      const request = measures.shift();
      request.write(request.read(panel._cmView), panel._cmView);
    };

    api.scheduleFileEditorSplitScrollSyncForTest(panel, 'preview');
    runFrame();
    assert.ok(editor.scrollTop > 0, 'the first preview-owned sync writes the editor target');

    now = 1000;
    runFrame();
    assert.equal(api.fileEditorScrollSyncBlockedForTest(panel), false, 'the time guard has expired before the reflected event arrives');
    preview.scrollTop = preview.scrollHeight - preview.clientHeight;
    api.scheduleFileEditorSplitScrollSyncForTest(panel, 'preview');
    api.scheduleFileEditorSplitScrollSyncForTest(panel, 'editor');
    assert.equal(panel._splitScrollPendingSource, 'preview', `a stale reflected editor event cannot replace the queued preview owner: ${JSON.stringify({generation: panel._splitScrollGeneration, reflections: panel._splitScrollReflections})}`);
    runFrame();
    assert.equal(editor.scrollTop, editor.scrollHeight - editor.clientHeight, 'preview bottom initially writes the current editor bottom');

    editor.scrollHeight = 1200;
    runMeasure();
    assert.equal(editor.scrollTop, editor.scrollHeight - editor.clientHeight, 'a later CodeMirror geometry measure converges to the new bottom');
    while (measures.length) runMeasure();
    assert.equal(panel._splitScrollBottomConvergence, null, 'bottom convergence retires only after stable measured snapshots');
    api.scheduleFileEditorPreviewLayoutSyncForTest(panel);
    assert.equal(panel._splitScrollPendingSource, 'editor', 'an explicit preview-layout refresh can still elect the editor source');

    api.installPreviewScrollOwnershipCaptureForTest();
    const touchstart = event => api.dispatchDocumentEventForTest('touchstart', event);
    const touchmove = event => api.dispatchDocumentEventForTest('touchmove', event);
    touchstart({target: preview, touches: [{identifier: 4, clientX: 20, clientY: 30}]});
    touchmove({target: preview, touches: [{identifier: 4, clientX: 20, clientY: 42}]});
    assert.equal(api.fileEditorPreviewScrollSyncSourceForTest(panel), 'preview', 'a claimed native Preview gesture outranks the temporary editor-owned layout window');
    api.scheduleFileEditorSplitScrollSyncForTest(panel, api.fileEditorPreviewScrollSyncSourceForTest(panel));
    assert.equal(panel._splitScrollPendingSource, 'preview', 'the short gesture cannot queue an editor reflection that snaps Preview backward');
    api.expirePreviewScrollOwnershipForTest();
    assert.equal(api.fileEditorPreviewScrollSyncSourceForTest(panel), 'editor', 'expired gesture generations do not own a later layout refit');
    api.dispatchDocumentEventForTest('scroll', {target: preview});
    assert.equal(api.fileEditorPreviewScrollSyncSourceForTest(panel), 'editor', 'a layout clamp cannot revive expired gesture ownership');
    const summary = new TestElement('', 'SUMMARY');
    preview.append(summary);
    api.dispatchDocumentEventForTest('keydown', {type: 'keydown', target: summary, key: ' '});
    assert.equal(api.fileEditorPreviewScrollSyncSourceForTest(panel), 'editor', 'keyboard details activation retains the layout source');
  });

  for (const input of ['touch', 'wheel', 'keyboard', 'scrollbar']) {
    test(`Preview ${input} cancels a queued layout reflection even before coordinates move`, () => {
      const frames = [];
      const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
        requestAnimationFrame(callback) {
          frames.push(callback);
          return frames.length;
        },
      });
      const path = '/repo/queued-split-reflection.md';
      const item = api.fileEditorItemFor(path);
      api.setFileEditorViewMode(path, 'split', item);

      const panel = new TestElement('queued-split-panel');
      panel.classList.add('file-editor-panel');
      panel.dataset.filePath = path;
      panel.dataset.layoutItem = item;
      const content = new TestElement('queued-split-content');
      content.classList.add('file-editor-content', 'split-preview');
      const preview = new TestElement('queued-split-preview');
      preview.classList.add('file-editor-preview-pane-panel');
      preview.clientHeight = 100;
      preview.scrollHeight = 1000;
      preview.scrollTop = 400;
      const editor = new TestElement('queued-split-editor');
      editor.clientHeight = 100;
      editor.scrollHeight = 900;
      editor.scrollTop = 0;
      panel.append(content, preview);
      panel._cmView = {scrollDOM: editor};

      api.installPreviewScrollOwnershipCaptureForTest();
      api.dispatchDocumentEventForTest('scroll', {type: 'scroll', target: preview});
      api.scheduleFileEditorPreviewLayoutSyncForTest(panel);
      assert.equal(panel._splitScrollPendingSource, 'editor', 'layout hydration queues the stale editor source first');
      const generation = api.previewScrollUserOwnershipGenerationForTest(preview);
      api.dispatchDocumentEventForTest('scroll', {type: 'scroll', target: preview});
      assert.equal(api.previewScrollUserOwnershipGenerationForTest(preview), generation, 'a known layout reflection does not claim user input');
      api.scheduleFileEditorSplitScrollSyncForTest(panel, api.fileEditorPreviewScrollSyncSourceForTest(panel));
      assert.equal(panel._splitScrollPendingSource, 'editor', 'the native reflection preserves the pending editor owner');
      if (input === 'touch') {
        api.dispatchDocumentEventForTest('touchstart', {type: 'touchstart', target: preview, touches: [{identifier: 8, clientX: 20, clientY: 30}]});
        api.dispatchDocumentEventForTest('touchmove', {type: 'touchmove', target: preview, touches: [{identifier: 8, clientX: 20, clientY: 42}]});
      } else if (input === 'wheel') {
        api.dispatchDocumentEventForTest('wheel', {type: 'wheel', target: preview, deltaY: 12});
      } else if (input === 'keyboard') {
        api.dispatchDocumentEventForTest('keydown', {type: 'keydown', target: preview, key: 'PageDown'});
      } else {
        api.dispatchDocumentEventForTest('pointerdown', {type: 'pointerdown', target: preview, pointerId: 8});
      }
      assert.ok(api.previewScrollUserOwnershipGenerationForTest(preview) > generation, 'new intent supersedes even identical reflected coordinates');
      assert.equal(frames.length, 1, 'the stale editor reflection is still waiting for its frame');
      frames.shift()();
      assert.equal(preview.scrollTop, 400, 'user ownership cancels the stale editor write before native scrolling changes scrollTop');
    });
  }

  test('integer preview source positions land inside the target CodeMirror block', () => {
    const api = loadYomux('', ['1']);
    const targetLine = 50;
    for (const lineHeight of [8, 16, 20, 37]) {
      for (const clientHeight of [75, 200, 401]) {
        const doc = {
          lines: 120,
          line: number => ({from: number}),
          lineAt: from => ({number: from}),
        };
        const cmView = {
          scrollDOM: {clientHeight, scrollHeight: 120 * lineHeight},
          state: {doc},
          lineBlockAt: position => ({top: (position - 1) * lineHeight, height: lineHeight}),
          // CodeMirror can assign an exact shared boundary to the preceding visual block.
          lineBlockAtHeight: height => ({from: Math.max(1, Math.ceil(height / lineHeight))}),
        };
        const scrollTop = api.editorScrollTopForSourcePositionForTest(cmView, {line: targetLine});
        const center = scrollTop + (clientHeight / 4);
        const targetTop = (targetLine - 1) * lineHeight;
        const centerLine = doc.lineAt(cmView.lineBlockAtHeight(center).from).number;
        assert.ok(center >= targetTop && center <= targetTop + lineHeight, `line ${targetLine} owns the top-quarter focus for ${lineHeight}px lines in a ${clientHeight}px viewport`);
        assert.equal(centerLine, targetLine, `boundary classification stays on line ${targetLine} for ${lineHeight}px lines in a ${clientHeight}px viewport`);
      }
    }
    for (const anchorGap of [0, 0.125, 0.5, 1]) {
      const preview = {
        scrollTop: 299,
        clientHeight: 476,
        getBoundingClientRect: () => ({top: 0}),
      };
      const anchorRows = [[37, 100], [targetLine, 537 + anchorGap]].map(([line, top]) => ({
        dataset: {sourceLine: String(line)},
        closest: () => null,
        getClientRects: () => [{}],
        getBoundingClientRect: () => ({top: top - preview.scrollTop, width: 1, height: 1}),
      }));
      preview.querySelectorAll = () => anchorRows;
      const position = api.sourcePositionForPreviewScrollForTest(preview);
      assert.ok(position.line >= 37 && position.line <= targetLine, `a ${anchorGap}px scroll-quantization gap stays on a visible anchor before the focused source anchor`);
    }
  });

  test('semantic source anchors skip hidden comments in both directions', () => {
    const api = loadYomux('', ['1']);
    const preview = {
      scrollTop: 0,
      clientHeight: 100,
      scrollHeight: 1000,
      closest: () => ({_pmIgnoredCommentRanges: [{from: 10, to: 110}]}),
      querySelectorAll: () => [10, 110, 160].map((line, index) => ({
        dataset: {sourceLine: String(line)},
        closest: () => null,
        getClientRects: () => [{}],
        getBoundingClientRect: () => ({top: [0, 300, 600][index], width: 1, height: 1}),
      })),
    };
    const fromLeft = api.previewScrollTopForSourcePositionForTest(preview, {line: 50});
    assert.ok(fromLeft <= 300, 'left source scrolling through a hidden comment stays no later than the next visible anchor');
    preview.scrollTop = 300;
    const fromRight = api.sourcePositionForPreviewScrollForTest(preview);
    assert.equal(fromRight.line, 110, 'right rendered scrolling maps to the next visible source anchor, not comment lines');
    preview.scrollTop = 100;
    const throughComment = api.sourcePositionForPreviewScrollForTest(preview);
    assert.ok(throughComment.line <= 110, 'right scrolling through the hidden-comment gap never maps into an unrendered source line');
  });

  test('coarse-pointer tablets retain menus while phones compact the topbar', () => {
    const tablet = loadYomux('', ['1'], 'http:', 'iPad', 'admin', {
      coarsePointer: true,
      viewport: {width: 1366, height: 885},
    });
    const desktop = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      viewport: {width: 1366, height: 885},
    });
    const phone = loadYomux('', ['1'], 'http:', 'iPhone', 'admin', {
      coarsePointer: true,
      viewport: {width: 390, height: 844},
    });
    const narrowTablet = loadYomux('', ['1', '2'], 'http:', 'iPad', 'admin', {
      coarsePointer: true,
      viewport: {width: 744, height: 1024},
    });
    const roomyPortraitTablet = loadYomux('', ['1', '2'], 'http:', 'iPad', 'admin', {
      coarsePointer: true,
      viewport: {width: 1024, height: 1100},
    });
    const roomyMenuTablet = loadYomux('', ['1'], 'http:', 'iPad', 'admin', {
      coarsePointer: true,
      viewport: {width: 960, height: 768},
    });
    const narrowMenuTablet = loadYomux('', ['1'], 'http:', 'iPad', 'admin', {
      coarsePointer: true,
      viewport: {width: 600, height: 768},
    });
    const narrowDesktop = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      viewport: {width: 600, height: 768},
    });
    const compactDesktop = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      viewport: {width: 1200, height: 768},
    });
    assert.equal(tablet.compactTopbarForViewportForTest(), false, 'a full-size coarse-pointer iPad retains its five top-level menus');
    assert.equal(roomyMenuTablet.compactTopbarForViewportForTest(), false, 'a 960px iPad keeps the full menu while lower-priority chrome yields first');
    assert.equal(narrowMenuTablet.compactTopbarForViewportForTest(), false, 'a 600px topbar keeps full menus after search and chrome have yielded');
    assert.equal(phone.compactTopbarForViewportForTest(), false, 'viewport width alone never chooses the compact topbar');
    assert.equal(desktop.compactTopbarForViewportForTest(), false, 'a roomy desktop retains its five top-level menus');
    assert.equal(narrowDesktop.compactTopbarForViewportForTest(), false, 'a 600px desktop keeps full menus while lower-priority chrome yields');
    narrowDesktop.syncAppViewportBreakpointClassesForTest();
    assert.equal(narrowDesktop.bodyClassListForTest().contains('app-topbar-touch-compact'), false, 'a squished desktop keeps pointer affordances while measured packing owns visibility');
    assert.equal(compactDesktop.compactTopbarForViewportForTest(), false, 'a 1200px desktop keeps the full menu while lower-priority chrome yields first');
    assert.equal(tablet.tabletUsesDesktopLayoutForTest(), true, 'a wide landscape iPad adopts the desktop-layout policy');
    assert.equal(tablet.fileExplorerUsesNormalTabMovementForTest(), false, 'a wide landscape iPad keeps Finder as its own desktop-style pane');
    assert.equal(tablet.narrowSingleColumnModeForTest(), false, 'a wide landscape iPad retains its multi-pane layout');
    assert.equal(roomyPortraitTablet.tabletUsesDesktopLayoutForTest(), true, 'a full-width portrait iPad uses measured width instead of orientation to enable desktop panes');
    assert.equal(roomyPortraitTablet.narrowSingleColumnModeForTest(), false, 'a 1024px portrait iPad retains directional pane splits');
    assert.deepEqual(
      canonical(Object.values(tablet.layoutSlotsForTest()).find(pane => Array.isArray(pane?.tabs) && pane.tabs.includes(tablet.finderItemId))),
      {active: tablet.finderItemId, tabs: [tablet.finderItemId, tablet.differItemId, tablet.tabberItemId], paneRole: tablet.paneRoleSide, side: tablet.paneSideLeft},
      'the wide landscape iPad gives the independent file-surface triplet a dedicated pane instead of mixing it into terminal tabs',
    );
    assert.equal(narrowTablet.mobileSinglePaneModeForTest(), false, 'an iPad remains distinct from the phone-only recent-tab policy');
    assert.equal(narrowTablet.tabletUsesDesktopLayoutForTest(), false, 'a 744px iPad keeps Finder out of a dedicated one-third-width Side Pane');
    assert.equal(narrowTablet.narrowSingleColumnModeForTest(), false, 'a 744px portrait iPad retains generic pane splits because two minimum-width panes fit');
    assert.equal(narrowTablet.fileExplorerUsesNormalTabMovementForTest(), true, 'Finder remains an ordinary tab while its dedicated Side Pane cannot fit');
    assert.equal(narrowTablet.dropItemCanBeDraggedForTest(narrowTablet.fileExplorerItemId), true, 'Finder can be moved through the normal tab drag pipeline on iPad');
    assert.equal(narrowTablet.layoutSlotKeys(narrowTablet.layoutSlotsForTest()).length, 2, 'a sub-900px portrait iPad converts the Side Pane without flattening Generic Pane splits');
    assert.equal(narrowTablet.sidePaneSlots(narrowTablet.layoutSlotsForTest()).length, 0, 'the same iPad does not force a clipped dedicated Finder column');
    const tooNarrowTablet = loadYomux('', ['1', '2'], 'http:', 'iPad', 'admin', {
      coarsePointer: true,
      viewport: {width: 599, height: 1024},
    });
    assert.equal(tooNarrowTablet.narrowSingleColumnModeForTest(), true, 'a touch viewport below two shared minimum pane widths collapses to one column');
    assert.equal(tooNarrowTablet.fileExplorerUsesNormalTabMovementForTest(), true, 'a one-column touch viewport keeps Finder as an ordinary tab');
    assert.deepEqual(canonical(tooNarrowTablet.layoutSlotsForTest()), {
      __tree: {slot: 'left'},
      left: {active: '1', tabs: ['1', '2', tooNarrowTablet.finderItemId]},
    }, 'a too-narrow iPad keeps Finder as an ordinary tab beside its terminal tabs instead of reserving a left column');
    assert.equal(tooNarrowTablet.dropIntentAllowsSession('2', {targetSlot: 'left', zone: 'right'}), false, 'a too-narrow tablet edge drop cannot recreate a split');
    assert.equal(tooNarrowTablet.dropIntentAllowsSession('2', {targetSlot: 'left', zone: 'middle'}), true, 'a too-narrow tablet keeps ordinary middle tab moves');
    const narrowLayoutMenu = tooNarrowTablet.appMenuTree()
      .find(menu => menu.id === 'view')
      .items.find(item => item.type === 'submenu' && item.label === tooNarrowTablet.t('menu.view.layout'));
    assert.deepEqual(canonical(narrowLayoutMenu?.items.map(item => ({
      label: item.label,
      disabled: item.disabled,
      detail: item.detail,
    }))), [
      {label: tooNarrowTablet.t('menu.view.layout.single'), disabled: true, detail: tooNarrowTablet.t('menu.view.layout.narrow.detail')},
      {label: tooNarrowTablet.t('menu.view.layout.split'), disabled: true, detail: tooNarrowTablet.t('menu.view.layout.narrow.detail')},
      {label: tooNarrowTablet.t('menu.view.layout.grid'), disabled: true, detail: tooNarrowTablet.t('menu.view.layout.narrow.detail')},
    ], 'a 590px iPad keeps View > Layout visible with a localized width hint instead of silently hiding all split affordances');
    for (const scenario of [
      {name: 'small phone portrait', platform: 'iPhone', width: 320, height: 568, mobile: true, singleColumn: true},
      {name: 'phone portrait', platform: 'Android Mobile', width: 390, height: 844, mobile: true, singleColumn: true},
      {name: 'phone landscape', platform: 'Android Mobile', width: 960, height: 520, mobile: true, singleColumn: true},
      {name: 'wide phone landscape', platform: 'Android Mobile', width: 961, height: 520, mobile: false, singleColumn: false},
      {name: 'narrow iPad portrait', platform: 'iPad', width: 599, height: 1024, mobile: false, singleColumn: true},
      {name: 'iPad multi-pane boundary', platform: 'iPad', width: 600, height: 1024, mobile: false, singleColumn: false},
      {name: 'iPad portrait', platform: 'iPad', width: 681, height: 1024, mobile: false, singleColumn: false},
      {name: 'roomy iPad portrait', platform: 'iPad', width: 1024, height: 1100, mobile: false, singleColumn: false},
      {name: 'full-menu iPad landscape', platform: 'iPad', width: 980, height: 768, mobile: false, singleColumn: false},
      {name: 'wide iPad', platform: 'iPad', width: 981, height: 768, mobile: false, singleColumn: false},
    ]) {
      const scenarioApi = loadYomux('', ['1', '2', '3'], 'http:', scenario.platform, 'admin', {
        coarsePointer: true,
        viewport: {width: scenario.width, height: scenario.height},
      });
      assert.equal(scenarioApi.mobileSinglePaneModeForTest(), scenario.mobile, `${scenario.name} applies the correct phone-only recent-tab policy`);
      assert.equal(scenarioApi.narrowSingleColumnModeForTest(), scenario.singleColumn, `${scenario.name} applies the correct one-column pane policy`);
    }
    const resizeApi = loadYomux('', ['1', '2', '3'], 'http:', 'iPad', 'admin', {
      coarsePointer: true,
      viewport: {width: 1024, height: 768},
    });
    const resizeSlots = resizeApi.emptyLayoutSlots();
    resizeSlots[resizeApi.layoutTreeKey] = resizeApi.splitNode('row', resizeApi.leafNode('left'), resizeApi.leafNode('slot1'), 50);
    resizeSlots.left = resizeApi.paneStateWithTabs(['1'], '1');
    resizeSlots.slot1 = resizeApi.paneStateWithTabs(['2', '3'], '2');
    resizeApi.setLayoutSlotsForTest(resizeSlots);
    resizeApi.setNativeViewportForTest({width: 599, height: 1024});
    assert.equal(resizeApi.narrowSingleColumnModeForTest(), true, 'a live iPad rotation to portrait recomputes the one-column policy instead of keeping landscape split geometry');
    assert.equal(resizeApi.compactCurrentLayoutSlotsForTest(), true, 'a live iPad portrait rotation compacts the existing split through the shared layout normalizer');
    const compactedResize = resizeApi.serialize(resizeApi.layoutSlotsForTest());
    assert.equal(Object.keys(compactedResize.panes).length, 1, 'a narrow live viewport cannot retain a horizontally clipped second pane');
    assert.deepEqual(Object.values(compactedResize.panes)[0].tabs, ['1', '2', '3'], 'an iPad portrait rotation preserves every existing terminal without inventing a file surface');
    const rotationApi = loadYomux('', ['1', '2'], 'http:', 'iPad', 'admin', {
      coarsePointer: true,
      viewport: {width: 744, height: 1024},
    });
    rotationApi.setNativeViewportForTest({width: 1024, height: 768});
    assert.equal(rotationApi.tabletUsesDesktopLayoutForTest(), true, 'rotating to wide landscape enables the tablet desktop-layout policy');
    assert.equal(rotationApi.compactCurrentLayoutSlotsForTest(), true, 'rotating to wide landscape restores a dedicated Finder pane from compact portrait tabs');
    assert.deepEqual(
      canonical(Object.values(rotationApi.layoutSlotsForTest()).find(pane => Array.isArray(pane?.tabs) && pane.tabs.includes(rotationApi.finderItemId))),
      {active: rotationApi.finderItemId, tabs: [rotationApi.finderItemId, rotationApi.differItemId, rotationApi.tabberItemId], paneRole: rotationApi.paneRoleSide, side: rotationApi.paneSideLeft},
      'a page first loaded in portrait creates the dedicated triplet home column when rotated to landscape',
    );
    assert.equal(phone.topbarMenuTreeForTest().length, 5, 'the initial phone tree stays full until measured overflow requires Menus');
    assert.equal(tablet.topbarMenuTreeForTest().length, 5, 'tablet keeps the five independent top-level menus');
    assert.equal(roomyMenuTablet.topbarMenuTreeForTest().length, 5, 'a 960px iPad keeps five full menu roots while lower-priority chrome yields');
    assert.equal(narrowMenuTablet.topbarMenuTreeForTest().length, 5, 'a 600px topbar keeps five full menu roots after lower-priority chrome yields');
    assert.equal(desktop.topbarMenuTreeForTest().length, 5, 'desktop keeps the five independent top-level menus');
    for (const scenario of [
      {name: 'phone portrait', width: 220, fullMenu: 330, controls: [96], gap: 6, fits: false},
      {name: 'narrow iPad portrait', width: 470, fullMenu: 330, controls: [96], gap: 6, fits: true},
      {name: 'iPad split view', width: 620, fullMenu: 330, controls: [96], gap: 6, fits: true},
      {name: 'wide iPad landscape', width: 980, fullMenu: 330, controls: [96], gap: 6, fits: true},
    ]) {
      assert.equal(
        tablet.topbarFullMenuFitsAvailableSpaceForTest(scenario.width, scenario.fullMenu, scenario.controls, scenario.gap),
        scenario.fits,
        `${scenario.name} uses measured menu-plus-control width instead of collapsing menus at an arbitrary viewport threshold`,
      );
    }
    const source = fs.readFileSync('static_src/js/yomux/30_app_menus.js', 'utf8');
    assert.ok(/function topbarMenuTree\(\)[\s\S]*menus\.map\(menu => menuSubmenu\(menu\.label, menu\.items\)\)/.test(source), 'compact navigation derives from the existing menu tree rather than duplicating commands');
    /* Replaced after owner/search priority changed in the shared topbar packer.
    assert.ok(/const topbarPackingStepOrder = Object\.freeze\(\[[\s\S]*?'hide-version',[\s\S]*?'compact-brand',[\s\S]*?'compact-search',[\s\S]*?'compact-activity',[\s\S]*?'hide-latency',[\s\S]*?'hide-logout',[\s\S]*?'hide-notify',[\s\S]*?'hide-language',[\s\S]*?'hide-owner',[\s\S]*?'hide-nav',[\s\S]*?'compact-menu'/.test(source) && /function applyTopbarPackingSteps\(steps = \[\]\)[\s\S]*topbarPackingSyncNavigation\(steps\)[\s\S]*updateTopbarActivityStatus\(\)/.test(source) && /function syncTopbarPacking\(\)[\s\S]*const applied = topbarPackingStepOrder\.filter\(topbarPackingHasStep\)[\s\S]*while \(topbarPackingOverflows\(\)[\s\S]*applied\.push\(topbarPackingStepOrder\[applied\.length\]\)[\s\S]*applyTopbarPackingSteps\(applied\)[\s\S]*while \(applied\.length\)[\s\S]*candidate = applied\.slice\(0, -1\)[\s\S]*if \(topbarPackingOverflows\(\)\)[\s\S]*break;/.test(source), 'topbar packing measures each compact representation, reduces in the requested semantic order, and restores only a contiguous reverse prefix');
    assert.ok(/function createAppMenu\(menu\)[\s\S]*wrapper\.classList\.contains\('app-menu--nested-root'\)[\s\S]*closeAppMenus\(\)/.test(source), 'the compact phone Menus root is an immediate open/close disclosure, not a delayed reopen');
    */
    assert.ok(source.includes("'compact-search',\n  'compact-activity'") && source.includes("'hide-nav',\n  'icon-search',\n  'compact-menu'"), 'topbar packing preserves the requested priority order before compacting menus');
    assert.ok(/function applyTopbarPackingSteps\(steps = \[\]\)[\s\S]*topbarPackingSyncNavigation\(steps\)[\s\S]*updateTopbarActivityStatus\(\)/.test(source) && /function syncTopbarPacking\(\)[\s\S]*const applied = \[\];[\s\S]*applyTopbarPackingSteps\(applied\)[\s\S]*while \(topbarPackingOverflows\(\) && applied\.length < topbarPackingStepOrder\.length\)[\s\S]*applied\.push\(topbarPackingStepOrder\[applied\.length\]\)/.test(source), 'topbar packing starts from the full representation on every pass, then reduces in one contiguous priority prefix');
    assert.ok(/function renderSessionButtonsMeasured\(options = \{\}\)[\s\S]*document\.querySelectorAll\('\.actions > #topbarActivity'\)\.forEach\(activity => activity\.remove\(\)\)[\s\S]*sessionButtons\.innerHTML = ''/.test(source), 'a re-render removes the phone-reparented activity control before replacing the menu subtree, preventing duplicate status balls');
    assert.ok(/function menuCommand\(label, action, options = \{\}\)[\s\S]*return \{type: 'command', label, action, \.\.\.options\};/.test(source) && /function fileSurfaceMenuItems\(\)[\s\S]*menuCommand\(itemLabel\(item\), \(\) => openFileSurfaceFromMenu\(item\), \{[\s\S]*checked:[\s\S]*targetItem:[\s\S]*\}\)/.test(source) && !/function menuCommand\(label, action, options = \{\}\)[\s\S]{0,320}command\.keepOpen/.test(source), 'checked File navigation commands close the menu by default; only actual View toggles opt into keep-open');
    assert.ok(/function installTopbarNavigationFitObserver\(\)[\s\S]*ResizeObserver\(\(\) => scheduleTopbarPacking\(\)\)[\s\S]*window\.addEventListener\(APP_VIEWPORT_CHANGE_EVENT, \(\) => \{[\s\S]*scheduleTopbarNavigationFitCheck\(\)/.test(source + fs.readFileSync('static_src/js/yomux/99_terminal_shortcuts_boot.js', 'utf8')), 'topbar packing is remeasured after both viewport and rendered-width changes instead of preserving a prior state');
    assert.ok(/nestedRoot: true[\s\S]*function openAppMenu\(wrapper, options = \{\}\)[\s\S]*app-menu--nested-root/.test(source), 'compact Menus exposes File/View/tmux/Tabs/Help first and opens their command layers only on demand');
    assert.ok(/function createAppSubmenu\(item\)[\s\S]*const compactRoot[\s\S]*app-menu--nested-root[\s\S]*app-menu-submenu-wrap\.open[\s\S]*if \(compactRoot\(\) && wrapper\.classList\.contains\(CLS\.open\)\)[\s\S]*setOpen\(false\)/.test(source), 'first-level File/View/tmux/Tabs/Help entries in compact Menus are collapsible disclosures rather than one-way popovers');
    const css = fs.readFileSync('static_src/css/yomux/10_topbar_menus.css', 'utf8');
    assert.ok(/topbar-pack-hide-version \.topbar \.brand-version[\s\S]*?topbar-pack-compact-brand \.topbar \.brand[\s\S]*?topbar-pack-compact-brand \.topbar \.brand-title > :not\(\.brand-mark\)/.test(css) && /topbar-pack-compact-search \.topbar-search-label-long,[\s\S]*?\.topbar-search-hint[\s\S]*?display:\s*none/.test(css) && /topbar-pack-hide-latency #latencyMeter/.test(css), 'packing classes own version, wordmark, Search, and optional-control reductions without viewport selectors');
    const layoutSource = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    assert.ok(/\.actions > \.topbar-activity--mobile-count-balls\s*\{[\s\S]*?display:\s*inline-flex[\s\S]*?overflow:\s*visible/.test(css) && layoutSource.includes('function syncTopbarActivityPlacement()') && layoutSource.includes('actions.prepend(activity)'), 'compact activity circles move into the actions rail at the shared compact-activity threshold');
    assert.ok(/function syncTopbarActionCapacity\(\)[\s\S]*?syncTopbarPacking/.test(layoutSource), 'activity refreshes delegate capacity changes to the shared whole-topbar packer');
    const coreSource = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const paneCss = fs.readFileSync('static_src/css/yomux/40_layout_panes_tabs.css', 'utf8');
    assert.ok(/function syncAppViewportBreakpointClasses\(\)[\s\S]*mobileSinglePaneMode\(\)[\s\S]*classList\?\.toggle\('app-phone-single-pane', phoneSinglePane\)/.test(coreSource) && /body\.app-phone-single-pane \.yomux-dockview \.dv-groupview,[\s\S]*?body\.app-phone-single-pane \.panel\s*\{[\s\S]*?--pane-split-gap:\s*1px/.test(paneCss), 'the shared phone-only single-pane predicate reduces the existing active-ring width to one pixel without changing tablet spacing');
    assert.ok(/topbar-pack-compact-search \.topbar-search\s*\{[\s\S]*?display:\s*inline-flex[\s\S]*?topbar-pack-compact-search \.topbar-search-label-long,[\s\S]*?\.topbar-search-hint\s*\{[\s\S]*?display:\s*none/.test(css), 'the measured Search tier switches to its short label before optional buttons or menus yield');
    assert.ok(/\.actions button\s*\{[\s\S]*?display:\s*inline-grid;[\s\S]*?place-items:\s*center;[\s\S]*?\.actions button::before\s*\{[\s\S]*?display:\s*block;/.test(css), 'topbar action icons use one centered grid shell so the bell and other masked glyphs do not inherit a text baseline offset');
    const nativeHomeTemplate = fs.readFileSync('cmd/yomux-go/pages/home.gohtml', 'utf8');
    assert.ok(/id="status" class="sub a11y-only" role="status" aria-live="polite"/.test(nativeHomeTemplate), 'the generic status text remains assistive feedback instead of visible text beside Exit');
  });

  test('one-column pane controls minimize the selected tab only when another remains', () => {
    const api = loadYomux('', ['1', '2'], 'http:', 'iPad', 'admin', {
      coarsePointer: true,
      viewport: {width: 599, height: 1024},
    });
    assert.ok(api.panelControlsHtml('1').includes('data-pane-minimize="1"'), 'a selected tab can be minimized while another tab remains in the one-column pane');
    assert.equal(api.panelControlsHtml('1').includes('data-pane-close'), false, 'the pane header does not expose a tab close action');
    api.minimizePaneFromLayout('1');
    assert.deepEqual(canonical(api.layoutSlotsForTest()), {
      __tree: {slot: 'left'},
      left: {active: '2', tabs: ['2', api.finderItemId]},
    }, 'minus removes only the selected tab and keeps the remaining single-column view visible');
    api.setLayoutSlotsForTest({
      __tree: {slot: 'left'},
      left: {active: '1', tabs: ['1', '2']},
    });
    api.setPinnedTabsForTest(['1']);
    assert.ok(api.panelControlsHtml('1').includes('data-pane-minimize="1"'), 'one-column active pinned tab keeps the normal pane-frame minimize affordance');
    api.minimizePaneFromLayout('1');
    assert.deepEqual(canonical(api.layoutSlotsForTest()), {
      __tree: {slot: 'left'},
      left: {active: '2', tabs: ['2']},
    }, 'one-column minimize removes the selected pinned tab exactly like an unpinned tab');
    assert.notEqual(api.statusKindForTest(), 'danger', 'one-column pinned minimize has no pin-specific danger status');
    api.setPinnedTabsForTest([]);
    api.setLayoutSlotsForTest({
      __tree: {slot: 'left'},
      left: {active: '1', tabs: ['1']},
    });
    assert.equal(api.panelControlsHtml('1').includes('data-pane-minimize="1"'), false, 'the last remaining tab has no misleading minimize control');
    assert.equal(api.panelControlsHtml('1').includes('data-pane-close'), false, 'the last tab has no pane-header close action');
  });

  test('phone tab hide remains hidden after one-column normalization', () => {
    const api = loadYomux('', ['1', '2'], 'http:', 'iPhone', 'admin', {
      coarsePointer: true,
      viewport: {width: 390, height: 844},
    });
    assert.equal(api.mobileSinglePaneModeForTest(), true, 'the fixture exercises the recent-session phone policy');
    assert.deepEqual(canonical(api.layoutSlotsForTest()), {
      __tree: {slot: 'left'},
      left: {active: '1', tabs: ['1', '2']},
    }, 'a fresh phone view retains its available recent tmux tabs, up to the three-tab phone limit');
    api.minimizePaneFromLayout('2');
    assert.deepEqual(canonical(api.layoutSlotsForTest()), {
      __tree: {slot: 'left'},
      left: {active: '1', tabs: ['1']},
    }, 'hiding a phone tab does not let the recent-session seed add it back');
  });

  test('phone reload restores URL tabs instead of reseeding recent sessions', () => {
    const api = loadYomux('?layout=row@50(left,right)&tabs=left:1;right:2*', ['1', '2', '3'], 'http:', 'iPhone', 'admin', {
      coarsePointer: true,
      viewport: {width: 390, height: 844},
      bootstrapOverrides: {recentSessions: ['3', '2', '1']},
    });
    assert.equal(api.mobileSinglePaneModeForTest(), true, 'the fixture exercises phone reload behavior');
    assert.deepEqual(canonical(api.layoutSlotsForTest()), {
      __tree: {slot: 'left'},
      left: {active: '2', tabs: ['1', '2']},
    }, 'a phone reload collapses the URL layout to one pane while preserving its tab order and selected tab instead of reseeding recent sessions');
  });

  test('Hiding Finder leaves its sibling tabs and other panes intact', () => {
    const api = loadYomux('', ['1', '2']);
    const slots = api.emptyLayoutSlots();
    slots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 28);
    slots.left = api.paneStateWithTabs([api.fileExplorerItemId, '1'], api.fileExplorerItemId);
    slots.slot1 = api.paneStateWithTabs(['2'], '2');
    api.setLayoutSlotsForTest(slots);
    api.removeSessionFromLayout(api.fileExplorerItemId);
    assert.equal(api.itemInLayout(api.fileExplorerItemId), false, 'Hiding Finder removes it from the current layout');
    assert.equal(api.itemInLayout('1') && api.itemInLayout('2'), true, 'Current and adjacent terminal panes remain');
    assert.equal(api.panelControlsHtml(api.fileExplorerItemId).includes('data-pane-close'), false, 'Finder has no duplicate pane close');
  });

  test('Tabber uses the terminal tmux selection rather than stale agent-poll current state', () => {
    const api = loadYomux('', ['1']);
    api.setFocusedPanelItem('1');
    api.setFileExplorerModeForTest('tabber');
    api.setTranscriptInfoForTest('1', {panes: [
      {window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex'},
      {window: '1', pane: '0', window_active: false, active: true, process_label: 'codex', command: 'codex'},
    ]});
    api.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'codex', state: 'idle', window_index: '0', current: false},
      {kind: 'codex', state: 'idle', window_index: '1', current: true},
    ]});
    const rows = api.tabberRenderedRowsForTest();
    assert.equal(rows.find(row => row.path === '/s_1/w_0')?.classes.includes('tabber-active-window'), true, 'Tabber highlights the same tmux window rendered in the terminal');
    assert.equal(rows.find(row => row.path === '/s_1/w_1')?.classes.includes('tabber-active-window'), false, 'stale agent-poll current data cannot select a different Tabber window');
    assert.equal(api.activeTabberRowPathForTest(), '/s_1/w_0', 'Tabber current-row selection follows the same shared window source');
    const shellSource = fs.readFileSync('static_src/js/yomux/78_panel_shell.js', 'utf8');
    assert.ok(/function tmuxWindowRecordIsActive\(session, record\)[\s\S]*window_active/.test(shellSource), 'terminal and Tabber share the tmux-authoritative active-window classifier');
    assert.ok(/const autoTarget = event\.target\?\.closest\?\.\('\[data-auto-session\]'\);[\s\S]*if \(autoTarget\) return;/.test(shellSource), 'YO controls are not rerendered away during panel pointerdown before their click dispatcher runs');
  });

  test('touch terminals provide one shared smart-key transport accessory', () => {
    const api = loadYomux('', ['1', '2'], 'http:', 'iPad', 'admin', {coarsePointer: true});
    const source = fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8');
    const facadeSource = fs.readFileSync('static_src/js/yomux/98_terminal_runtime_facade.js', 'utf8');
    const bootstrapSource = fs.readFileSync('static_src/js/yomux/00_bootstrap_state.js', 'utf8');
    const css = fs.readFileSync('static_src/css/yomux/50_terminal_file_tree.css', 'utf8');
    assert.ok(/const terminalMobileAccessoryKeyDefs[\s\S]*action: 'backspace', label: '⌫', ariaLabel: 'Backspace', data: '\\x7f'/.test(source), 'touch terminal key definitions retain one Backspace definition that sends DEL');
    assert.ok(/terminalMobileAccessoryActionFamilies = Object\.freeze\(\{[\s\S]*primary: Object\.freeze\(\['tmux-prefix', 'upload', 'backspace', 'more'\]\)[\s\S]*side: Object\.freeze\(\['tab', 'shift', 'ctrl'\]\)[\s\S]*dpad: Object\.freeze\([^\n]*'copy', 'command-v'[^\n]*'alt'/.test(facadeSource) && /terminalMobileAccessoryModifierActions = Object\.freeze\(\['ctrl', 'alt', 'shift', 'cmd'\]\)[\s\S]*terminalMobileAccessoryPrimaryActions = terminalRuntimeFacade\('mobile-accessory-actions'\)\.primary[\s\S]*terminalMobileAccessoryCornerAction = 'escape'[\s\S]*terminalMobileAccessorySideActions = terminalRuntimeFacade\('mobile-accessory-actions'\)\.side[\s\S]*terminalMobileAccessoryDpadActions = terminalRuntimeFacade\('mobile-accessory-actions'\)\.dpad/.test(source), 'the primary page keeps Upload between tmux prefix and Backspace, stacks Paste directly below Copy, and keeps Ctrl, Alt, then the platform Meta key across the bottom-left row');
    assert.ok(/const terminalMobileAccessoryMoreKeyDefs[\s\S]*action: 'command-p'[\s\S]*action: 'home'[\s\S]*action: 'ctrl-r'/.test(source) && /const terminalMobileAccessoryMoreActions = Object\.freeze\(\['command-p', 'home', 'end', 'delete', 'shift-tab', 'ctrl-d', 'ctrl-z', 'ctrl-l', 'ctrl-r'\]\);/.test(source) && !/const terminalMobileAccessoryMoreKeyDefs[\s\S]{0,500}action: 'command-v'/.test(source), 'the More page reuses shared command/navigation definitions while the primary D-pad retains Paste');
    const modifierApplication = source.slice(source.indexOf('function terminalMobileAccessoryModifiedData('), source.indexOf('async function pasteTerminalMobileAccessoryClipboard('));
    assert.ok(/terminalMobileAccessoryShiftText\(value\)[\s\S]*terminalMobileAccessoryControlText\(value\)[\s\S]*function terminalDataWithMobileAccessoryModifiers[\s\S]*terminalMobileAccessoryModifierActive\(state\)[\s\S]*terminalMobileAccessoryModifiedData\(text, state\)[\s\S]*terminalMobileAccessoryClearModifiers\(state, \{session\}\)/.test(modifierApplication) && /function toggleTerminalMobileAccessoryModifier[\s\S]*terminalMobileAccessoryModifierDoubleTapMs[\s\S]*state\[lockedKey\] = true/.test(source), 'Ctrl/Alt/Shift/Cmd latches share terminal input handling, and double-tap locks modifiers through the shared lock path');
    assert.ok(/function terminalMobileAccessoryButtonHtml[\s\S]*definition\.action !== 'copy'[\s\S]*function sendTerminalMobileAccessoryInput[\s\S]*action === 'copy'[\s\S]*copyTerminalSelection\(session, term, \{\}, container\)[\s\S]*action === 'tmux-scroll-up' \|\| action === 'tmux-scroll-down'[\s\S]*routeTerminalScrollLines\(session, term, container, signedLines, \{source: 'page-key'\}\)[\s\S]*action === 'tmux-scroll-up' \? '\\x1b\[5~' : '\\x1b\[6~'[\s\S]*sendTerminalMobileAccessoryData\(session, data, \{bypassMobileAccessoryModifiers: true\}\)/.test(source), 'Copy reuses the existing selection clipboard path; palette PgUp/PgDn use the shared page-key router and send native bytes only when a non-mouse alternate app owns paging');
    assert.ok(/function terminalMobileAccessoryHtml[\s\S]*moreKeys[\s\S]*mobile-terminal-key-launcher[\s\S]*state\.open \? ' hidden' : ''[\s\S]*>⌨<\/button>[\s\S]*data-terminal-mobile-page="primary"[\s\S]*data-terminal-mobile-page="more"/.test(source) && /function terminalMobileAccessorySurfaces[\s\S]*querySelectorAll[\s\S]*function syncTerminalMobileAccessoryState[\s\S]*for \(const launcher of launchers\)[\s\S]*launcher\.hidden = open/.test(source) && /function terminalMobileAccessoryPalettePlacement[\s\S]*side = 'below'[\s\S]*side = 'left'[\s\S]*side = 'right'/.test(source) && /function beginTerminalMobileAccessoryPalettePress[\s\S]*closest\?\.\('\.mobile-terminal-key-grabber'\)[\s\S]*function moveTerminalMobileAccessoryPalettePress/.test(source), 'both fixed pages share launcher-derived placement and every rendered launcher follows the same XOR state');
    assert.ok(/function installTerminalMobileAccessorySurfaceSync[\s\S]*new MutationObserver[\s\S]*record\.addedNodes[\s\S]*syncTerminalMobileAccessoryState\(session\)[\s\S]*function bindTerminalContainerForSession[\s\S]*installTerminalMobileAccessorySurfaceSync\(\)/.test(source), 'late-mounted launcher and palette copies rejoin the same XOR synchronizer without a second state owner');
    assert.ok(/delegate\(panel, 'click', '\[data-terminal-mobile-close\]'[\s\S]*sendTerminalMobileAccessoryInput\(button\.dataset\.terminalMobileClose \|\| session, 'close'\)/.test(source) && /function sendTerminalMobileAccessoryInput[\s\S]*action === 'close'[\s\S]*dismissTerminalMobileAccessory\(session\)[\s\S]*action === 'more' \|\| action === 'open'[\s\S]*toggleTerminalMobileAccessoryState\(session, action\)/.test(source), 'the dedicated X is the only close action while both More buttons reuse the shared palette state owner');
    assert.ok(/mobile-terminal-key--close" data-terminal-mobile-close="\$\{esc\(session\)\}"/.test(source) && !/mobile-terminal-key--close"[^>]*data-terminal-mobile-toggle/.test(source) && !source.includes('data-terminal-mobile-drag') && !source.includes('beginTerminalMobileAccessoryDrag'), 'the palette X is a close-only control and no alternate drag behavior exists');
    assert.ok(/async function pasteTerminalMobileAccessoryClipboard[\s\S]*clipboard\.read[\s\S]*uploadFiles\(session, imageFiles, \{source: 'paste'\}\)[\s\S]*handleTerminalData\(session, text/.test(source), 'mobile Cmd-V reads clipboard text or images and routes both through the existing paste/terminal parents');
    assert.ok(/action: 'upload'[\s\S]*function ensureFileUploadChooser[\s\S]*uploadFiles\(target\.session, files[\s\S]*function openFileUploadChooserForSession/.test(source), 'the touch upload key opens one native Files/Photos chooser and reuses the existing terminal upload transport');
    const uploadChooser = api.ensureFileUploadChooserForTest();
    let chooserOpenCount = 0;
    uploadChooser.click = () => { chooserOpenCount += 1; };
    assert.equal(api.openFileUploadChooserForSessionForTest('1'), true);
    assert.deepStrictEqual(canonical({
      type: uploadChooser.type,
      multiple: uploadChooser.multiple,
      hidden: uploadChooser.hidden,
      accept: uploadChooser.getAttribute('accept') || '',
      opens: chooserOpenCount,
    }), {type: 'file', multiple: true, hidden: true, accept: '', opens: 1}, 'terminal Upload opens the reusable unrestricted native chooser');
    const markdownPanel = new TestElement('markdown-upload-panel');
    markdownPanel._cmView = {};
    assert.equal(api.openFileUploadChooserForEditorForTest(markdownPanel, '/repo/README.md'), true);
    assert.equal(uploadChooser.getAttribute('accept'), 'image/*', 'Markdown Upload asks iPadOS for Files/Photos through the same chooser');
    assert.equal(chooserOpenCount, 2);
    const coreSource = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    assert.ok(/function terminalClipboardPasteAvailable\(\)[\s\S]*function primeTerminalClipboardAvailability\(\)[\s\S]*clipboard\.read/.test(source) && /function showTerminalContextMenu[\s\S]*terminalClipboardPasteAvailable\(\)[\s\S]*pasteTerminalMobileAccessoryClipboard\(session\)[\s\S]*function installTerminalContextMenu[\s\S]*container\.addEventListener\('pointerdown',[\s\S]*event\.pointerType === 'touch'[\s\S]*primeTerminalClipboardAvailability\(\)/.test(coreSource), 'a touch begins one clipboard availability probe before the shared long-press context menu conditionally adds Paste through the existing terminal paste path');
    assert.ok(/function terminalMobileAccessoryLauncherPosition[\s\S]*insetBlockEnd: y === null \? '' : 'auto'[\s\S]*function terminalMobileAccessoryPositionStyle[\s\S]*terminalMobileAccessoryLauncherPosition\(state\)[\s\S]*function syncTerminalMobileAccessoryState[\s\S]*terminalMobileAccessoryLauncherPosition\(state\)[\s\S]*launcher\.style\.insetBlockEnd = position\.insetBlockEnd/.test(source), 'initial HTML and sync share the launcher inset helper so a dragged launcher releases its bottom anchor without stretching');
    assert.equal(api.terminalMobileAccessoryPalettePlacementForTest(
      {x: null, y: null},
      {left: 0, top: 0, width: 320, height: 240},
      {left: 272, top: 192, width: 40, height: 40},
      {width: 288, height: 150},
    ).side, 'above', 'the untouched lower-right launcher keeps the first-open palette above the button');
    assert.equal(api.terminalMobileAccessoryPalettePlacementForTest(
      {x: 12, y: 8},
      {left: 0, top: 0, width: 320, height: 240},
      {left: 12, top: 8, width: 40, height: 40},
      {width: 260, height: 120},
    ).side, 'below', 'a launcher near the pane top opens the palette below itself');
    assert.equal(api.terminalMobileAccessoryPalettePlacementForTest(
      {x: 276, y: 140},
      {left: 0, top: 0, width: 320, height: 240},
      {left: 276, top: 140, width: 40, height: 40},
      {width: 220, height: 120},
    ).side, 'left', 'a moved launcher pinned to the right edge opens the palette on the interior side');
    const placementCases = [
      ['top', {x: 140, y: 0}, {left: 140, top: 0, width: 40, height: 40}, 'below'],
      ['bottom', {x: 140, y: 200}, {left: 140, top: 200, width: 40, height: 40}, 'above'],
      ['left', {x: 0, y: 120}, {left: 0, top: 120, width: 40, height: 40}, 'right'],
      ['right', {x: 280, y: 120}, {left: 280, top: 120, width: 40, height: 40}, 'left'],
      ['top-left', {x: 0, y: 0}, {left: 0, top: 0, width: 40, height: 40}, 'below'],
      ['top-right', {x: 280, y: 0}, {left: 280, top: 0, width: 40, height: 40}, 'below'],
      ['bottom-left', {x: 0, y: 200}, {left: 0, top: 200, width: 40, height: 40}, 'right'],
      ['bottom-right', {x: 280, y: 200}, {left: 280, top: 200, width: 40, height: 40}, 'left'],
      ['center', {x: 140, y: 100}, {left: 140, top: 100, width: 40, height: 40}, 'left'],
    ];
    for (const [name, state, launcherRect, side] of placementCases) {
      const placed = api.terminalMobileAccessoryPalettePlacementForTest(state, {left: 0, top: 0, width: 320, height: 240}, launcherRect, {width: 120, height: 80});
      assert.equal(placed.side, side, `${name} launcher uses expected palette side`);
      assert.ok(placed.x >= 0 && placed.y >= 0 && placed.x + 120 <= 320 && placed.y + 80 <= 240, `${name} palette remains clamped inside pane`);
      assert.ok(state.x >= placed.x && state.x <= placed.x + 120 && state.y >= placed.y && state.y <= placed.y + 80, `${name} palette contains the stored launcher position instead of opening across the pane`);
    }
    const anchoredPlacementState = {x: 12, y: 0, palettePlacement: null};
    const anchoredPane = {left: 0, top: 0, width: 320, height: 240};
    const anchoredLauncher = {left: 12, top: 0, width: 40, height: 40};
    const primaryPlacement = api.terminalMobileAccessoryPalettePlacementForTest(anchoredPlacementState, anchoredPane, anchoredLauncher, {width: 260, height: 96});
    const overflowPlacement = api.terminalMobileAccessoryPalettePlacementForTest(anchoredPlacementState, anchoredPane, anchoredLauncher, {width: 288, height: 156});
    const primaryAgainPlacement = api.terminalMobileAccessoryPalettePlacementForTest(anchoredPlacementState, anchoredPane, anchoredLauncher, {width: 260, height: 96});
    assert.equal(primaryPlacement.side, overflowPlacement.side, 'a content-size toggle preserves its already-open palette side');
    assert.equal(primaryPlacement.y, overflowPlacement.y, 'a below-launcher palette keeps its launcher-adjacent top edge fixed while content changes size');
    assert.deepStrictEqual(primaryAgainPlacement, primaryPlacement, 'returning to primary content has no stale-size corrective placement');
    const stableAboveState = {x: null, y: null, palettePlacement: null};
    const stableAbovePane = {left: 0, top: 0, width: 320, height: 400};
    const stableAboveLauncher = {left: 272, top: 352, width: 40, height: 40};
    const stableAbovePlacements = Array.from({length: 6}, () => api.terminalMobileAccessoryPalettePlacementForTest(stableAboveState, stableAbovePane, stableAboveLauncher, {width: 288, height: 196}));
    assert.equal(stableAbovePlacements.every(placement => placement.side === 'above'), true, 'the default launcher stays above across repeated more toggles');
    assert.equal(stableAbovePlacements.every(placement => placement.x === stableAbovePlacements[0].x && placement.y === stableAbovePlacements[0].y), true, 'one fixed primary/overflow viewport box keeps default-above placement stable');
    assert.ok(/\.mobile-terminal-keybar\s*\{[\s\S]*width:\s*min\(306px,[\s\S]*height:\s*min\(211px,[\s\S]*\.mobile-terminal-key-content\s*\{[\s\S]*overflow:\s*hidden[\s\S]*\.mobile-terminal-key-content--more\s*\{/.test(css), 'primary and More pages share one content-fitted non-scrolling palette footprint');
    const clampedPlacementState = {x: null, y: null, palettePlacement: null};
    const clampedLauncher = {left: 272, top: 192, width: 40, height: 40};
    const clampedPrimary = api.terminalMobileAccessoryPalettePlacementForTest(clampedPlacementState, anchoredPane, clampedLauncher, {width: 288, height: 100});
    const clampedOverflow = api.terminalMobileAccessoryPalettePlacementForTest(clampedPlacementState, anchoredPane, clampedLauncher, {width: 288, height: 230});
    const clampedPrimaryAgain = api.terminalMobileAccessoryPalettePlacementForTest(clampedPlacementState, anchoredPane, clampedLauncher, {width: 288, height: 100});
    assert.equal(clampedPrimary.side, clampedOverflow.side, 'an overflow clamp does not re-side the already-open palette');
    assert.ok(clampedOverflow.y >= 0, 'an oversized overflow remains clamped inside the pane');
    assert.equal(clampedPrimaryAgain.y + 100, clampedOverflow.y + 230, 'the one-time clamp persists its fixed edge when primary content returns');
    assert.deepStrictEqual(canonical(api.terminalMobileAccessoryLauncherDragPositionForTest(
      {startClientX: 292, startClientY: 212, startX: 272, startY: 192, paneWidth: 320, paneHeight: 240, launcherWidth: 40, launcherHeight: 40},
      {clientX: 20, clientY: 20},
    )), {x: 0, y: 0}, 'launcher drag position clamps to the pane top-left');
    assert.deepStrictEqual(canonical(api.terminalMobileAccessoryLauncherDragPositionForTest(
      {startClientX: 292, startClientY: 212, startX: 272, startY: 192, paneWidth: 320, paneHeight: 240, launcherWidth: 40, launcherHeight: 40},
      {clientX: 500, clientY: 500},
    )), {x: 280, y: 200}, 'launcher drag position clamps to the pane bottom-right');
    const modifiedMobileInput = (mods, data) => {
      for (const mod of mods) api.toggleTerminalMobileAccessoryStateForTest('mods', mod);
      const value = api.terminalDataWithMobileAccessoryModifiersForTest('mods', data);
      return {value, state: api.terminalMobileAccessoryStateForTest('mods')};
    };
    assert.deepStrictEqual(modifiedMobileInput(['ctrl'], 'c').value, '\x03', 'Ctrl maps the next printable key to its control byte');
    assert.deepStrictEqual(modifiedMobileInput(['alt'], 'x').value, '\x1bx', 'Alt prefixes the next key with ESC');
    assert.deepStrictEqual(modifiedMobileInput(['cmd'], 'x').value, '\x1bx', 'Cmd/Meta prefixes the next key with ESC');
    assert.deepStrictEqual(modifiedMobileInput(['shift'], 'a').value, 'A', 'Shift uppercases the next letter');
    assert.deepStrictEqual(modifiedMobileInput(['shift'], '2').value, '@', 'Shift applies the keyboard shifted symbol map');
    assert.deepStrictEqual(modifiedMobileInput(['shift'], '\t').value, '\x1b[Z', 'Shift+Tab sends the standard reverse-tab escape sequence');
    const shiftedCtrl = modifiedMobileInput(['shift', 'ctrl'], '2');
    assert.deepStrictEqual(shiftedCtrl.value, '\x00', 'Shift applies before Ctrl, so Ctrl+Shift+2 produces Ctrl-@');
    assert.equal(shiftedCtrl.state.ctrl || shiftedCtrl.state.alt || shiftedCtrl.state.shift || shiftedCtrl.state.cmd, false, 'mobile modifiers clear after one transformed key');
    api.toggleTerminalMobileAccessoryStateForTest('1', 'open');
    assert.equal(api.terminalMobileAccessoryStateForTest('1').open, true, 'the palette opens for its terminal');
    const openKeyboardHtml = api.terminalMobileAccessoryHtmlForTest('1');
    assert.ok(/mobile-terminal-key-launcher"[\s\S]*aria-expanded="true" hidden[\s\S]*>⌨<\/button>/.test(openKeyboardHtml), 'initial open HTML hides the unchanged keyboard launcher instead of turning it into a close button');
    const handleIndex = openKeyboardHtml.indexOf('mobile-terminal-key-grabber');
    const closeIndex = openKeyboardHtml.indexOf('data-terminal-mobile-close="1"');
    const contentIndex = openKeyboardHtml.indexOf('mobile-terminal-key-content');
    assert.ok(handleIndex >= 0 && handleIndex < closeIndex && closeIndex < contentIndex, `the open keybar renders its full-width handle first and the dedicated X before key content (${handleIndex}/${closeIndex}/${contentIndex})`);
    assert.ok(/mobile-terminal-key-grabber[\s\S]*data-terminal-mobile-close[\s\S]*data-terminal-mobile-page="primary"[\s\S]*data-terminal-mobile-key="escape"[\s\S]*data-terminal-mobile-key="more"[\s\S]*data-terminal-mobile-key="interrupt"[\s\S]*data-terminal-mobile-page="more" hidden[\s\S]*data-terminal-mobile-key="ctrl-r"[\s\S]*data-terminal-mobile-key="more"[\s\S]*data-terminal-mobile-key="interrupt"/.test(openKeyboardHtml), 'rendered mobile keyboard exposes exactly one primary page and one hidden More page with shared More and Ctrl-C controls');
    assert.equal(api.sendTerminalMobileAccessoryInputForTest('1', 'open'), true, 'reopening an open palette is idempotent');
    assert.equal(api.terminalMobileAccessoryStateForTest('1').open, true, 'non-X actions leave the palette open');
    api.toggleTerminalMobileAccessoryStateForTest('2', 'open');
    assert.equal(api.terminalMobileAccessoryStateForTest('1').open, true, 'opening another terminal palette does not close the prior one');
    assert.equal(api.terminalMobileAccessoryStateForTest('2').open, true, 'the newly launched palette remains open');
    assert.equal(api.sendTerminalMobileAccessoryInputForTest('1', 'close'), true, 'the dedicated close action closes its terminal palette');
    assert.equal(api.terminalMobileAccessoryStateForTest('1').open, false, 'X closes only its owning palette');
    const pageFrames = [];
    const pageItem = api.registerTerminalForTest('1', {rows: 24, modes: {mouseTrackingMode: 'any'}, scrollLines() {}}, {
      readyState: WebSocket.OPEN,
      send(message) { pageFrames.push(JSON.parse(message)); },
    });
    api.setTmuxSignalStateForTest({windows: [{key: '1:0', session: '1', window_index: '0', active: true, panes: [{window_key: '1:0', session: '1', window_index: '0', pane_index: '0', target: '%1', pane_id: '%1', active: true, alternate_on: true}]}]});
    const pageWheelEvents = [];
    pageItem.container = new TestElement('page-terminal');
    pageItem.container.addEventListener('wheel', event => pageWheelEvents.push(event));
    assert.equal(api.sendTerminalMobileAccessoryInputForTest('1', 'tmux-scroll-up'), true, 'the touch PgUp key preserves native paging in a mouse-owning pane');
    assert.deepStrictEqual(pageFrames, [{type: 'input', data: '\x1b[5~', user_input: false}], 'palette PgUp preserves the native page key for the mouse-owning pane');
    assert.equal(pageWheelEvents.length, 0, 'palette PgUp bypasses xterm and the attached tmux client decoder');
    api.registerTerminalForTest('1', {rows: 24, modes: {mouseTrackingMode: 'none'}, scrollLines() {}}, {
      readyState: WebSocket.OPEN,
      send(message) { pageFrames.push(JSON.parse(message)); },
    });
    assert.equal(api.sendTerminalMobileAccessoryInputForTest('1', 'tmux-scroll-up'), true, 'the touch PgUp key is delivered when an alternate-screen app owns paging');
    assert.deepStrictEqual(canonical(pageFrames), [
      {type: 'input', data: '\x1b[5~', user_input: false},
      {type: 'input', data: '\x1b[5~', user_input: false},
    ], 'both mouse-owning and other alternate-screen apps receive their native page byte');
    const readOnlyTouchApi = loadYomux('', ['1'], 'http:', 'iPad', 'viewer', {coarsePointer: true});
    const readOnlyTouchHtml = readOnlyTouchApi.terminalMobileAccessoryHtmlForTest('1');
    assert.ok(readOnlyTouchHtml.includes('data-terminal-mobile-toggle="1"'), 'read-only coarse-pointer terminals still expose the movable launcher');
    assert.ok(/data-terminal-mobile-key="copy"[^>]*aria-label="[^"]+ \(Command-C\)"[\s\S]*>⌘C<\/button>/.test(readOnlyTouchHtml) && !/data-terminal-mobile-key="copy"[^>]* disabled/.test(readOnlyTouchHtml), 'read-only localized Copy remains enabled while its iPad touch key uses the Command symbol');
    assert.ok(/data-terminal-mobile-key="escape"[^>]* disabled/.test(readOnlyTouchHtml) && /data-terminal-mobile-key="tab"[^>]* disabled/.test(readOnlyTouchHtml) && /data-terminal-mobile-key="interrupt"[^>]* disabled/.test(readOnlyTouchHtml) && /data-terminal-mobile-key="alt"[^>]* disabled/.test(readOnlyTouchHtml) && /data-terminal-mobile-key="shift"[^>]* disabled/.test(readOnlyTouchHtml) && /data-terminal-mobile-key="cmd"[^>]* disabled/.test(readOnlyTouchHtml), 'read-only mutating smart keys and modifiers remain disabled');
    const readOnlyDesktopApi = loadYomux('', ['1'], 'http:', 'MacIntel', 'viewer');
    assert.equal(readOnlyDesktopApi.terminalMobileAccessoryHtmlForTest('1'), '', 'desktop-pointer read-only terminals do not render the touch launcher');
    const desktopMobileOverrideApi = loadYomux('?mobile=1', ['1'], 'http:', 'Linux x86_64', 'admin', {
      viewport: {width: 1200, height: 800},
    });
    assert.ok(desktopMobileOverrideApi.terminalMobileAccessoryHtmlForTest('1').includes('data-terminal-mobile-toggle="1"'), 'mobile=1 forces the shared coarse-pointer keyboard path on desktop browsers');
    assert.equal(desktopMobileOverrideApi.mobileSinglePaneModeForTest(), false, 'mobile=1 alone does not fake a narrow phone viewport or collapse desktop panes');
    assert.ok(/function browserUsesCoarsePointer\(\)[\s\S]*urlFlagEnabled\('mobile'\)[\s\S]*matchMedia\('\(pointer: coarse\)'/.test(bootstrapSource), 'mobile=1 is owned by the shared coarse-pointer predicate before media-query detection');
    const terminalKeyboard = desktopMobileOverrideApi.terminalMobileAccessoryHtmlForTest('1');
    assert.equal((terminalKeyboard.match(/data-terminal-mobile-key="interrupt"/g) || []).length, 2);
    assert.equal((terminalKeyboard.match(/data-terminal-mobile-key="more"/g) || []).length, 2);
    const htmlKeyboard = desktopMobileOverrideApi.terminalMobileAccessoryHtmlForTest(
      desktopMobileOverrideApi.fileEditorItemFor('/home/test/example.html'));
    for (const action of ['shift', 'arrow-left', 'enter', 'backspace', 'copy', 'command-v', 'home', 'delete']) {
      assert.ok(htmlKeyboard.includes(`data-terminal-mobile-key="${action}"`), `HTML keyboard exposes ${action}`);
    }
    assert.doesNotMatch(htmlKeyboard, /data-terminal-mobile-key="(?:tmux-prefix|upload|interrupt|tmux-scroll-up)"/);
    const macKeyboardHtml = loadYomux('?mobile=1&platform=mac', ['1'], 'http:', 'Linux x86_64').terminalMobileAccessoryHtmlForTest('1');
    const pcKeyboardHtml = loadYomux('?mobile=1&platform=pc', ['1'], 'http:', 'MacIntel').terminalMobileAccessoryHtmlForTest('1');
    assert.ok(macKeyboardHtml.includes('>⌥</button>') && macKeyboardHtml.includes('>⌘</button>') && macKeyboardHtml.includes('>⌘C</button>') && macKeyboardHtml.includes('>⌘V</button>') && macKeyboardHtml.includes('>⌘P</button>'), 'platform=mac renders Option and Command symbols for modifiers and app actions');
    assert.ok(pcKeyboardHtml.includes('>Alt</button>') && pcKeyboardHtml.includes('>⊞</button>') && pcKeyboardHtml.includes('>Ctrl+C</button>') && pcKeyboardHtml.includes('>Ctrl+V</button>') && pcKeyboardHtml.includes('>Ctrl+P</button>'), 'platform=pc renders Alt and the Windows/Super symbol while app actions retain their real Ctrl shortcuts');
    assert.ok(!source.includes('installTerminalMobileAccessoryDismissal') && !/addEventListener\('(keydown|paste|beforeinput)'[\s\S]{0,180}dismissTerminalMobileAccessory/.test(source), 'outside app interaction and OS-keyboard input cannot close the persistent palette or clear its armed modifiers');
    assert.ok([
      /\.mobile-terminal-key-content\s*\{[\s\S]*grid-template-columns:\s*var\(--touch-row-height\) minmax\(0, 1fr\)/,
      /\.mobile-terminal-key-content\s*>\s*\.mobile-terminal-key--escape\s*\{[\s\S]*grid-column:\s*1[\s\S]*grid-row:\s*1/,
      /\.mobile-terminal-key-side\s*\{[\s\S]*grid-column:\s*1[\s\S]*grid-row:\s*2 \/ 5[\s\S]*grid-template-rows:\s*repeat\(3, var\(--touch-row-height\)\)/,
      /\.mobile-terminal-key-side \.mobile-terminal-key--tab\s*\{\s*grid-row:\s*1[\s\S]*\.mobile-terminal-key-side \.mobile-terminal-key--shift\s*\{\s*grid-row:\s*2[\s\S]*\.mobile-terminal-key-side \.mobile-terminal-key--ctrl\s*\{\s*grid-row:\s*3/,
      /\.mobile-terminal-keybar\s*>\s*\.mobile-terminal-key--close\s*\{[\s\S]*position:\s*absolute[\s\S]*inset-inline-end:\s*1px[\s\S]*inset-block-start:\s*21px/,
      /\.mobile-terminal-key-content--more\s*\{[\s\S]*grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\) 48px var\(--touch-row-height\)[\s\S]*grid-template-rows:\s*repeat\(3, minmax\(var\(--touch-row-height\), 1fr\)\)/,
      /\.mobile-terminal-key-content--more \.mobile-terminal-key--command-p\s*\{\s*grid-column:\s*1;\s*grid-row:\s*1[\s\S]*\.mobile-terminal-key-content--more \.mobile-terminal-key--home\s*\{\s*grid-column:\s*2;\s*grid-row:\s*1/,
      /\.mobile-terminal-key-content--more \.mobile-terminal-key--ctrl-r\s*\{\s*grid-column:\s*3;\s*grid-row:\s*3[\s\S]*\.mobile-terminal-key-content--more \.mobile-terminal-key--more\s*\{[\s\S]*grid-column:\s*4[\s\S]*grid-row:\s*1[\s\S]*\.mobile-terminal-key-content--more \.mobile-terminal-key--interrupt\s*\{[\s\S]*grid-column:\s*4 \/ 6[\s\S]*grid-row:\s*3/,
      /\.mobile-terminal-keyrow--primary\s*\{[\s\S]*grid-template-columns:\s*48px minmax\(0, 1fr\) 48px 48px var\(--touch-row-height\)[\s\S]*\.mobile-terminal-keyrow--primary \.mobile-terminal-key--tmux-prefix\s*\{\s*grid-column:\s*1[\s\S]*\.mobile-terminal-keyrow--primary \.mobile-terminal-key--upload\s*\{\s*grid-column:\s*2[\s\S]*\.mobile-terminal-keyrow--primary \.mobile-terminal-key--backspace\s*\{\s*grid-column:\s*3[\s\S]*\.mobile-terminal-keyrow--primary \.mobile-terminal-key--more\s*\{\s*grid-column:\s*4/,
      /\.mobile-terminal-key-dpad\s*\{[\s\S]*grid-column:\s*2[\s\S]*grid-template-columns:\s*var\(--touch-row-height\) 1em 32px var\(--touch-row-height\) 40px 1em minmax\(var\(--touch-row-height\), 1fr\)/,
      /\.mobile-terminal-key-dpad \.mobile-terminal-key--tmux-scroll-up\s*\{\s*grid-column:\s*5;\s*grid-row:\s*1[\s\S]*\.mobile-terminal-key-dpad \.mobile-terminal-key--tmux-scroll-down\s*\{\s*grid-column:\s*5;\s*grid-row:\s*3/,
      /\.mobile-terminal-key-dpad \.mobile-terminal-key--interrupt\s*\{\s*grid-column:\s*7;\s*grid-row:\s*3;\s*justify-self:\s*start/,
      /\.mobile-terminal-key-dpad \.mobile-terminal-key--alt\s*\{\s*grid-column:\s*1;\s*grid-row:\s*3[\s\S]*\.mobile-terminal-key-dpad \.mobile-terminal-key--cmd\s*\{\s*grid-column:\s*2 \/ 4;\s*grid-row:\s*3;\s*width:\s*var\(--touch-row-height\);\s*justify-self:\s*start/,
      /\.mobile-terminal-key--enter\s*\{\s*grid-column:\s*7;\s*grid-row:\s*1 \/ 3;\s*width:\s*var\(--touch-row-height\);\s*justify-self:\s*start[\s\S]*\.mobile-terminal-key--arrow-right\s*\{\s*grid-column:\s*5;\s*grid-row:\s*2/,
      /\.mobile-terminal-key--arrow-up\s*\{[\s\S]*border-block-end-color:\s*transparent[\s\S]*\.mobile-terminal-key--arrow-down\s*\{[\s\S]*border-block-start-color:\s*transparent[\s\S]*\.mobile-terminal-key--arrow-left\s*\{[\s\S]*border-inline-end-color:\s*transparent[\s\S]*\.mobile-terminal-key--arrow-right\s*\{[\s\S]*border-inline-start-color:\s*transparent/,
      /:where\(\.mobile-terminal-key--arrow-up\)::before\s*\{[\s\S]*clip-path:\s*polygon\(0 0, 100% 0, 50% 100%\)[\s\S]*:where\(\.mobile-terminal-key--arrow-down\)::before\s*\{[\s\S]*clip-path:\s*polygon\(50% 0, 100% 100%, 0 100%\)[\s\S]*:where\(\.mobile-terminal-key--arrow-left\)::before\s*\{[\s\S]*clip-path:\s*polygon\(0 0, 100% 50%, 0 100%\)[\s\S]*:where\(\.mobile-terminal-key--arrow-right\)::before\s*\{[\s\S]*clip-path:\s*polygon\(100% 0, 100% 100%, 0 50%\)/,
    ].every(pattern => pattern.test(css)), 'the shared keyboard keeps fixed primary/More grids, wider page keys, and Ctrl-C in the bottom-right cell');
    assert.ok(/\.mobile-terminal-key-launcher\s*\{[\s\S]*color:\s*var\(--pane-tab-text\)[\s\S]*background:\s*var\(--panel2\)[\s\S]*\.mobile-terminal-key-grabber\s*\{[\s\S]*inset-inline:\s*0[\s\S]*border-block-end:[\s\S]*background:[\s\S]*cursor:\s*grab/.test(css), 'the non-selectable palette reserves a visible full-width drag header and uses shared paint tokens');
  });

  test('search history pane renders search results and compact runs', () => {
    const api = loadYomux('', ['1']);
    api.setSearchHistoryStateForTest(
      'beta',
      {
        query: 'beta',
        results: [{
          session: '1',
          timestamp: '2026-01-01T00:00:00Z',
          kind: 'state_changed',
          source: 'event',
          title: 'beta event',
          snippet: 'beta event detail',
          target: {type: 'events', session: '1', tab: 'events'},
        }],
      },
      {
        runs: [{
          session: '1',
          prompt: 'please ship beta rollout',
          cwd: '/home/test/project',
          final_state: 'done',
          latest_summary: 'beta rollout finished',
          agent: {kind: 'codex', model: 'gpt-test'},
          pr: {number: 42, state: 'open'},
        }],
      }
    );

    const html = api.searchHistoryPanelHtmlForTest();

    assert.ok(html.includes('data-search-history-form'), 'Search & Runs pane includes a search form');
    assert.ok(html.includes('data-search-result-index="0"'), 'search result rows are actionable');
    assert.ok(html.includes('beta event detail'), 'search result snippets render');
    assert.ok(html.includes('data-run-history-session="1"'), 'run history rows are actionable');
    assert.ok(html.includes('please ship beta rollout'), 'run history prompts render');
    assert.ok(html.includes('beta rollout finished'), 'run history summaries render');
  });

  test('search history and transcript metadata resolve descriptors at render time', () => {
    const api = loadYomux('', ['1']);
    api.i18nSetCatalogForTest('zz', {
      'common.result': 'ZZ result',
      'common.requestFailed': 'ZZ request failed',
      'common.unknown': 'ZZ unknown',
      'events.message.yolo.enabled': 'ZZ event enabled',
      'pr.status.open': 'ZZ OPEN',
      'searchHistory.detail': 'ZZ detail',
      'searchHistory.ended': 'ZZ ended',
      'searchHistory.emptyQuery': 'ZZ empty query',
      'searchHistory.emptyResults': 'ZZ empty results',
      'searchHistory.emptyRuns': 'ZZ empty runs',
      'common.stateLabel': 'ZZ state',
      'common.pullRequestShort': 'ZZ PR',
      'searchHistory.prompt': 'ZZ prompt',
      'searchHistory.query.placeholder': 'ZZ query',
      'common.refresh': 'ZZ refresh',
      'searchHistory.results': 'ZZ results',
      'searchHistory.error.discovery': 'ZZ discovery: {error}',
      'searchHistory.runState.waiting': 'ZZ waiting',
      'searchHistory.runHistory': 'ZZ runs',
      'common.search': 'ZZ search',
      'searchHistory.source.event': 'ZZ event source',
      'searchHistory.started': 'ZZ started',
      'searchHistory.summary': 'ZZ summary',
      'state.done': 'ZZ done',
      'transcript.itemHeader': '{role} ZZ ({meta})',
      'transcript.contextLoadFailed': 'ZZ context failed: {error}',
      'transcript.error.unavailable': 'ZZ transcript unavailable: {error}',
      'transcript.role.assistant': 'ZZ assistant',
    });
    api.setActiveLocaleForTest('zz');
    api.setSearchHistoryStateForTest(
      'enabled',
      {
        query: 'enabled',
        results: [{
          session: '1',
          source: 'event',
          title: 'raw English title',
          title_key: 'events.message.yolo.enabled',
          title_params: {},
          snippet: 'raw English snippet',
          snippet_key: 'events.message.yolo.enabled',
          snippet_params: {},
          target: {type: 'events', session: '1', tab: 'events'},
        }],
      },
      {
        runs: [
          {session: '1', final_state: 'done', pr: {number: 42, state: 'open'}},
          {session: '2', final_state: 'waiting'},
        ],
        errors: [{
          message: 'raw discovery diagnostic',
          message_key: 'searchHistory.error.discovery',
          message_params: {error: 'tmux down'},
        }],
      },
    );

    const html = api.searchHistoryPanelHtmlForTest();
    const transcript = api.transcriptItemHtmlForTest({
      role: 'assistant',
      header: 'assistant (raw English)',
      timestamp: '2026-07-02T01:02:03Z',
      cwd: '/repo/demo',
      text: 'content stays verbatim',
    });

    assert.ok(html.includes('ZZ event source'), 'search result source enum is localized');
    assert.ok(html.includes('ZZ event enabled'), 'search result title/snippet descriptors resolve in the active locale');
    assert.ok(html.includes('ZZ state: ZZ done'), 'run-history state reuses the shared localized state definition');
    assert.ok(html.includes('ZZ state: ZZ waiting'), 'the run-history-only waiting enum resolves at render time');
    assert.ok(html.includes('ZZ PR #42 ZZ OPEN'), 'run-history PR state reuses the shared PR status renderer');
    assert.ok(html.includes('ZZ discovery: tmux down'), 'run-history discovery errors stay structured until panel render');
    assert.equal(html.includes('raw English'), false, 'structured search results do not print raw fallback prose');
    assert.equal(html.includes('raw discovery diagnostic'), false, 'structured run-history errors do not print raw diagnostic prose');
    assert.ok(transcript.includes('ZZ assistant ZZ (2026-07-02T01:02:03Z, /repo/demo)'), 'transcript header metadata is rebuilt from structured fields in the active locale');
    assert.equal(transcript.includes('assistant (raw English)'), false, 'legacy transcript header fallback does not override structured metadata');

    const agentError = api.transcriptAgentErrorTextForTest({
      error: 'raw transcript diagnostic',
      error_key: 'transcript.error.unavailable',
      error_params: {error: 'file missing'},
    });
    const contextError = api.transcriptContextLoadErrorTextForTest({
      error: 'raw request diagnostic',
      user_message: {
        key: 'transcript.error.unavailable',
        params: {error: 'stream missing'},
        fallback: 'raw request diagnostic',
      },
    });
    api.setTranscriptMetadataLoadErrorForTest({
      error: 'raw metadata diagnostic',
      user_message: {
        key: 'transcript.error.unavailable',
        params: {error: 'metadata missing'},
        fallback: 'raw metadata diagnostic',
      },
    });
    assert.equal(agentError, 'ZZ transcript unavailable: file missing', 'agent transcript discovery errors resolve through structuredMessageText');
    assert.equal(contextError, 'ZZ context failed: ZZ transcript unavailable: stream missing', 'transcript API errors resolve through userMessageText before the localized context wrapper');
    assert.equal(api.transcriptMetadataLoadErrorTextForTest(), 'ZZ transcript unavailable: metadata missing', 'metadata load errors retain their user-message descriptor');

    api.i18nSetCatalogForTest('yy', {
      'events.message.yolo.enabled': 'YY event enabled',
      'searchHistory.source.event': 'YY event source',
      'transcript.error.unavailable': 'YY transcript unavailable: {error}',
    });
    api.setActiveLocaleForTest('yy');
    assert.ok(api.searchHistoryPanelHtmlForTest().includes('YY event enabled'), 'cached Search & Runs descriptors repaint in a second locale without refetching');
    assert.equal(
      api.transcriptAgentErrorTextForTest({error: 'raw', error_key: 'transcript.error.unavailable', error_params: {error: 'gone'}}),
      'YY transcript unavailable: gone',
      'cached transcript error descriptors repaint in a second locale without refetching',
    );
    assert.equal(api.transcriptMetadataLoadErrorTextForTest(), 'YY transcript unavailable: metadata missing', 'cached metadata-load descriptors repaint in a second locale without refetching');

    const terminalSource = fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8');
    assert.ok(/function refreshActivePanelHeaders[\s\S]*relocalizeTranscriptPanelStatus\(session\)/.test(terminalSource), 'the shared locale repaint hook refreshes persistent transcript error/status chrome');
    assert.equal(terminalSource.includes('transcriptMetadataState.error = String(error)'), false, 'metadata errors are not frozen into already-localized prose');
    assert.equal(/userMessageSnapshot\(error,\s*t\(/.test(terminalSource), false, 'transcript request failures do not cache a translated fallback in persistent state');
  });

  test('open file errors and YO!Agent notification titles resolve in the current locale', () => {
    const api = loadYomux('', ['1']);
    api.i18nSetCatalogForTest('file-a', {
      'brand.tab.agent': 'Agent A',
      'yoagent.job.notification.idle': 'Idle A: {session}',
      'dialog.missingOnDisk': 'Missing A',
      'editor.fileLoadFailed': 'Load failed A',
      'editor.fileTooLargeDetail': 'Too large A: {size}/{limit}',
      'fs.error.notDirectory': '{path} not a directory A',
    });
    api.i18nSetCatalogForTest('file-b', {
      'brand.tab.agent': 'Agent B',
      'yoagent.job.notification.idle': 'Idle B: {session}',
      'dialog.missingOnDisk': 'Missing B',
      'editor.fileLoadFailed': 'Load failed B',
      'editor.fileTooLargeDetail': 'Too large B: {size}/{limit}',
      'fs.error.notDirectory': '{path} not a directory B',
    });
    const loadError = api.fileErrorStateForTest();
    const missingError = api.missingFileStateForTest();
    const tooLargeError = api.tooLargeFileStateForTest(10);
    const serverError = api.fileErrorStateForTest({
      payload: {
        error: 'raw English diagnostic',
        user_message: {key: 'fs.error.notDirectory', params: {path: '/tmp/demo'}, fallback: 'raw English diagnostic'},
      },
    });
    const localized = () => ({
      load: api.fileErrorTextForTest(loadError.error, 'editor.fileLoadFailed'),
      missing: api.fileErrorTextForTest(missingError.error, 'editor.fileLoadFailed'),
      tooLarge: api.fileErrorTextForTest(tooLargeError.error, 'editor.fileTooLargeDetail', {size: '10 B', limit: '5 B'}),
      server: api.fileErrorTextForTest(serverError.error, 'editor.fileLoadFailed'),
      notification: api.yoagentJobNotificationTitleForTest({}),
      notificationBody: api.yoagentJobNotificationBodyForTest({
        body: 'raw English fallback',
        body_key: 'yoagent.job.notification.idle',
        body_params: {session: '6'},
      }),
    });

    api.setActiveLocaleForTest('file-a');
    assert.deepStrictEqual(canonical(localized()), {
      load: 'Load failed A',
      missing: 'Missing A',
      tooLarge: 'Too large A: 10 B/5 B',
      server: '/tmp/demo not a directory A',
      notification: 'Agent A',
      notificationBody: 'Idle A: 6',
    });
    api.setActiveLocaleForTest('file-b');
    assert.deepStrictEqual(canonical(localized()), {
      load: 'Load failed B',
      missing: 'Missing B',
      tooLarge: 'Too large B: 10 B/5 B',
      server: '/tmp/demo not a directory B',
      notification: 'Agent B',
      notificationBody: 'Idle B: 6',
    }, 'cached descriptors repaint in the second locale without refetching or rebuilding state');

    const fileSource = fs.readFileSync('static_src/js/yomux/45_file_explorer_actions.js', 'utf8');
    const editorSource = fs.readFileSync('static_src/js/yomux/92_codemirror_editor.js', 'utf8');
    const terminalSource = fs.readFileSync('static_src/js/yomux/99_client_event_transport.js', 'utf8');
    assert.ok(/function renderErrorEditor[\s\S]*fileErrorText\(state\.error/.test(editorSource), 'file error panes resolve their stored descriptor at render time');
    assert.equal(/fileErrorState\([^)]*t\(/.test(fileSource), false, 'file error state constructors do not receive translated fallback prose');
    assert.ok(/function yoagentJobNotificationTitle\([^)]*\)[\s\S]*t\('brand\.tab\.agent'\)/.test(terminalSource), 'YO!Agent notifications reuse the current localized brand key');
    assert.equal(terminalSource.includes("notification.title || 'YO!Agent'"), false, 'YO!Agent notifications have no parallel ASCII brand fallback');
  });

  await testAsync('settings and file-transfer failures resolve shared structured user messages', async () => {
    const api = loadYomux('', ['1']);
    api.i18nSetCatalogForTest('failure-test', {
      'common.requestFailed': 'REQUEST-T',
      'fileTransfer.failed': 'TRANSFER-T',
      'fileTransfer.failedTitle': 'TRANSFER TITLE-T',
      'common.copyFailed': 'COPY-T {error}',
      'status.themeSaveFailed': 'THEME-T {error}',
      'test.transferDenied': 'DENIED-T {name}',
      'test.settingsDenied': 'SETTINGS-T {name}',
    });
    api.setActiveLocaleForTest('failure-test');
    const toasts = [];
    api.setShowToastForTest((title, lines) => {
      toasts.push({title, lines: Array.isArray(lines) ? lines : [lines]});
      return new TestElement('failure-toast');
    });
    let clipboardWrites = 0;
    api.setClipboardForTest({write: async () => { clipboardWrites += 1; }}, class {
      constructor(parts) { this.parts = parts; }
    });
    api.setFetchForTest(async () => jsonResponse({
      error: 'raw copy diagnostic',
      user_message: {key: 'test.transferDenied', params: {name: 'image'}, fallback: 'raw copy diagnostic'},
    }, 403));
    await api.copyImageFileToClipboardForTest('/repo/image.png');
    assert.equal(clipboardWrites, 0, 'copy-image stops before clipboard write when the raw-file response is not OK');
    assert.equal(toasts.at(-1).lines[0], 'DENIED-T image', 'copy-image HTTP errors use the shared response/user-message resolver');

    api.setFetchForTest(async () => ({
      ...jsonResponse({}, 200),
      headers: {get: () => 'attachment; filename="file.txt"'},
      blob: async () => { throw {payload: {error: 'raw blob diagnostic', user_message: {key: 'test.transferDenied', params: {name: 'blob'}}}}; },
    }));
    await api.triggerFileDownloadForTest('/repo/file.txt');
    assert.equal(toasts.at(-1).lines[0], 'DENIED-T blob', 'download blob failures stay inside the shared file-transfer error path');

    api.setFetchForTest(async () => ({
      ...jsonResponse({}, 200),
      headers: {get: () => 'attachment; filename="folder.zip"'},
      blob: async () => ({size: 4}),
    }));
    api.setSaveBlobDownloadForTest(() => { throw {payload: {error: 'raw save diagnostic', user_message: {key: 'test.transferDenied', params: {name: 'save'}}}}; });
    await api.triggerFolderZipDownloadForTest('/repo/folder');
    assert.equal(toasts.at(-1).lines[0], 'DENIED-T save', 'zip save failures stay inside the same shared file-transfer error path');

    let settingsRequestCount = 0;
    api.setFetchForTest(async () => {
      settingsRequestCount += 1;
      if (settingsRequestCount === 1) {
        return jsonResponse({
          error: 'raw settings diagnostic',
          user_message: {key: 'test.settingsDenied', params: {name: 'theme'}, fallback: 'raw settings diagnostic'},
        }, 403);
      }
      return jsonResponse({settings: {}, defaults: {}});
    });
    await api.applyAndSaveGlobalThemeForTest('dark');
    assert.ok(api.statusHtmlForTest().includes('THEME-T SETTINGS-T theme'), 'settings catches interpolate the localized structured message instead of the raw Error object');
    assert.equal(api.statusHtmlForTest().includes('raw settings diagnostic'), false, 'settings catches do not leak raw backend diagnostics when a descriptor is available');

    const settingsSources = fs.readFileSync('static/yomux.js', 'utf8');
    assert.equal(/status\.(?:settingsSaveFailed|settingsResetFailed|themeSaveFailed)', \{error\}\)/.test(settingsSources), false, 'settings save/reset/theme catches have no raw Error interpolation path');
  });

  await testAsync('raw media fetches expose typed status and own exact blob URL lifecycles', async () => {
    const api = loadYomux('', ['1']);
    api.i18nSetCatalogForTest('raw-media', {
      'auth.error.authenticationRequired': 'AUTH-T',
      'common.pathNotFound': 'MISSING-T {path}',
      'editor.fileTooLargeTitle': 'LARGE-T',
      'common.requestFailed': 'REQUEST-T',
    });
    api.setActiveLocaleForTest('raw-media');
    const response = (payload, status, blob = null) => ({
      ok: status >= 200 && status < 300,
      status,
      statusText: String(status),
      body: null,
      headers: {get: name => name === 'Content-Type' ? (blob?.type || 'application/json') : ''},
      json: async () => payload,
      blob: async () => blob,
    });
    const missingNonJson = response({}, 404);
    missingNonJson.json = async () => { throw new SyntaxError('not json'); };
    const failures = [response({}, 401), missingNonJson, response({}, 413)];
    const requests = [];
    api.setFetchForTest(async (url, options) => {
      requests.push({url: String(url), options});
      return failures.shift();
    });
    const auth = await api.fetchRawFileBlobForTest('/repo/image.png');
    const missing = await api.fetchRawFileBlobForTest('/repo/image.png');
    const large = await api.fetchRawFileBlobForTest('/repo/image.png');
    assert.deepStrictEqual(canonical([
      [auth.status, api.fileErrorTextForTest(auth.error, 'common.requestFailed')],
      [missing.status, api.fileErrorTextForTest(missing.error, 'common.requestFailed')],
      [large.status, api.fileErrorTextForTest(large.error, 'common.requestFailed')],
    ]), [
      [401, 'AUTH-T'],
      [404, 'MISSING-T /repo/image.png'],
      [413, 'LARGE-T'],
    ], '401, 404, and over-cap failures retain distinct localized status messages');
    assert.equal(requests[0].options.credentials, 'same-origin', 'raw media explicitly uses the authenticated same-origin fetch contract');
    assert.ok(requests[0].options.signal instanceof AbortSignal, 'raw media passes an AbortSignal through the shared fetch owner');
    assert.equal(requests[1].url, '/api/fs/raw?path=%2Frepo%2Fimage.png', 'a non-JSON error response retains the requested path for its typed fallback');
    assert.deepStrictEqual(canonical(api.locationAssignmentsForTest()), [], 'status-aware raw media does not redirect before rendering its typed 401');

    const heldStartupRequests = [];
    const queuedRawRequests = [];
    api.setFetchForTest(url => {
      if (String(url).startsWith('/api/fs/raw?')) {
        queuedRawRequests.push(String(url));
        return Promise.resolve(response({}, 200, new Blob(['image'], {type: 'image/png'})));
      }
      return new Promise(resolve => heldStartupRequests.push(resolve));
    });
    const startupRequests = Array.from({length: 8}, (_value, index) => api.apiFetchJsonForTest(`/api/startup/${index}`));
    await flushAsyncWork();
    assert.equal(heldStartupRequests.length, 8, 'the ordinary startup-refresh governor is saturated');
    const queuedRaw = await api.fetchRawFileBlobForTest('/repo/visible.png');
    assert.equal(queuedRaw.ok, true, 'visible raw bytes are not queued behind unrelated startup work');
    assert.deepStrictEqual(queuedRawRequests, ['/api/fs/raw?path=%2Frepo%2Fvisible.png'], 'visible raw media starts its direct HTTP fetch while the governor is full');
    for (const resolve of heldStartupRequests) resolve(response({ok: true}, 200));
    await Promise.all(startupRequests);

    const created = [];
    const revoked = [];
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = blob => {
      const value = `blob:test-${created.length + 1}`;
      created.push({value, blob});
      return value;
    };
    URL.revokeObjectURL = value => revoked.push(value);
    try {
      const blob = new Blob(['image'], {type: 'image/png'});
      api.setFetchForTest(async () => response({}, 200, blob));
      const media = new TestElement('raw-media', 'img');
      media.naturalWidth = 640;
      media.naturalHeight = 480;
      let assignedSource = '';
      let loadListenerInstalledBeforeSource = false;
      Object.defineProperty(media, 'src', {
        get: () => assignedSource,
        set(value) {
          loadListenerInstalledBeforeSource = typeof media.listeners.get('load')?.[0] === 'function';
          assignedSource = value;
        },
      });
      let installedSettled = false;
      let postLoadFailures = 0;
      const installedPending = api.installRawFileMediaSourceForTest(media, '/repo/image.png', {
        onDecodeFailure: (_error, failure) => {
          postLoadFailures += 1;
          assert.equal(failure.decodeFailed, true, 'post-load failure retains the typed decode result');
        },
      });
      installedPending.then(() => { installedSettled = true; });
      await flushAsyncWork();
      assert.equal(loadListenerInstalledBeforeSource, true, 'image readiness listener is installed before assigning the blob URL');
      assert.equal(installedSettled, false, 'raw image installation stays pending until authoritative load readiness');
      media.listeners.get('load')[0]();
      const installed = await installedPending;
      assert.equal(installed.ok, true, 'loaded raw image installation remains successful');
      assert.equal(media.src, 'blob:test-1');
      assert.equal(installedSettled, true, 'raw image installation settles with usable decoded dimensions');
      assert.equal(created.length, 1, 'only a successful response creates a blob URL');
      const postLoadErrorHandler = media.listeners.get('error')?.[0];
      assert.equal((media.listeners.get('error') || []).length, 1, 'one readiness owner retains the post-load error lifecycle');
      postLoadErrorHandler();
      postLoadErrorHandler();
      assert.equal(postLoadFailures, 1, 'the readiness owner reports a post-load decode failure exactly once');
      api.releaseRawFileMediaSourceForTest(media);
      api.releaseRawFileMediaSourceForTest(media);
      assert.deepStrictEqual(revoked, ['blob:test-1'], 'the installed object URL is revoked exactly once');

      let decodeFailures = 0;
      const decodeMedia = new TestElement('decode-media', 'img');
      const brokenPending = api.installRawFileMediaSourceForTest(decodeMedia, '/repo/broken.png', {
        onDecodeFailure: (_error, failure) => {
          decodeFailures += 1;
          assert.equal(failure.decodeFailed, true, 'decode failure is typed');
        },
      });
      await flushAsyncWork();
      const decodeHandler = decodeMedia.listeners.get('error')?.[0];
      assert.equal(typeof decodeHandler, 'function', 'a fetched image installs a readiness error handler');
      decodeHandler();
      decodeHandler();
      const broken = await brokenPending;
      assert.equal(broken.ok, false, 'broken raw image installation returns a typed failure');
      assert.equal(broken.decodeFailed, true, 'the installation promise resolves with a typed decode failure');
      api.releaseRawFileMediaSourceForTest(decodeMedia);
      assert.equal(decodeFailures, 1, 'decode failure is reported exactly once');
      assert.deepStrictEqual(revoked, ['blob:test-1', 'blob:test-2'], 'decode failure revokes its object URL exactly once');

      const zeroDimensionMedia = new TestElement('zero-dimension-media', 'img');
      const zeroDimensionPending = api.installRawFileMediaSourceForTest(zeroDimensionMedia, '/repo/zero.png');
      await flushAsyncWork();
      zeroDimensionMedia.listeners.get('load')[0]();
      const zeroDimension = await zeroDimensionPending;
      assert.equal(zeroDimension.ok, false, 'zero-dimension raw image installation is not successful');
      assert.equal(zeroDimension.decodeFailed, true, 'a load event without usable decoded dimensions is a typed failure');
      assert.deepStrictEqual(revoked, ['blob:test-1', 'blob:test-2', 'blob:test-3'], 'zero-dimension load revokes its unusable object URL');

      let settleFetch;
      api.setFetchForTest((_url, options = {}) => new Promise((resolve, reject) => {
        settleFetch = resolve;
        options.signal?.addEventListener?.('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), {once: true});
      }));
      const staleMedia = new TestElement('stale-media', 'img');
      const pending = api.installRawFileMediaSourceForTest(staleMedia, '/repo/old.png');
      await flushAsyncWork();
      api.releaseRawFileMediaSourceForTest(staleMedia);
      settleFetch(response({}, 200, blob));
      const stale = await pending;
      assert.equal(stale.ok, false, 'releasing raw media retires its transport before late bytes arrive');
      assert.equal(stale.aborted, true, 'the retired raw-media result stays typed as an abort');
      assert.equal(staleMedia.src, undefined, 'an aborted/stale owner cannot install late bytes');
      assert.equal(created.length, 3, 'an aborted/stale owner creates no object URL');

      const retainedPath = '/repo/retained.png';
      const retainedPreview = new TestElement('retained-image-preview');
      api.setOpenFileStateForTest(retainedPath, {
        kind: 'image', mtime_ns: 7, size: 1234, fileIdentity: 'id:1:2',
      });
      api.setFetchForTest(async () => response({}, 200, blob));
      api.renderEditorPreviewPane(retainedPreview, retainedPath, '');
      await flushAsyncWork();
      const retainedShell = retainedPreview.children[0];
      const retainedViewport = retainedShell.querySelector('.file-editor-preview-zoom-viewport');
      const retainedImage = retainedShell.querySelector('.file-editor-preview-image');
      retainedImage.naturalWidth = 640;
      retainedImage.naturalHeight = 480;
      for (const listener of [...(retainedImage.listeners.get('load') || [])]) listener();
      const settledReadiness = retainedPreview._previewAsync;
      await settledReadiness;
      api.renderEditorPreviewPane(retainedPreview, retainedPath, '');
      assert.equal(retainedPreview.children[0], retainedShell, 'an eventually ready unchanged image preserves its zoom shell');
      assert.equal(retainedPreview.children[0].querySelector('.file-editor-preview-zoom-viewport'), retainedViewport, 'an eventually ready unchanged image preserves its nested native scroll owner');
      assert.equal(retainedPreview.children[0].querySelector('.file-editor-preview-image'), retainedImage, 'an eventually ready unchanged image preserves its settled media owner');
      assert.equal(retainedPreview._previewAsync, settledReadiness, 'an unchanged retained image preserves its settled readiness owner');
      api.setOpenFileStateForTest(retainedPath, {
        kind: 'image', mtime_ns: 7, size: 1234, fileIdentity: 'id:1:3',
      });
      api.renderEditorPreviewPane(retainedPreview, retainedPath, '');
      assert.notEqual(retainedPreview.children[0], retainedShell, 'an atomic image replacement retires the retained zoom surface');
      api.releaseRawFileMediaSourcesForTest(retainedPreview);

      const brokenPreviewPath = '/repo/retained-broken.png';
      const brokenPreview = new TestElement('retained-broken-preview');
      api.setOpenFileStateForTest(brokenPreviewPath, {
        kind: 'image', mtime_ns: 9, size: 4321, fileIdentity: 'id:1:4',
      });
      api.renderEditorPreviewPane(brokenPreview, brokenPreviewPath, '');
      await flushAsyncWork();
      const brokenShell = brokenPreview.children[0];
      const brokenImage = brokenShell.querySelector('.file-editor-preview-image');
      const brokenReadiness = brokenPreview._previewAsync;
      const brokenError = (brokenImage.listeners.get('error') || [])[0];
      assert.equal(typeof brokenError, 'function', 'eventual image failure owns one decode handler');
      brokenError();
      await brokenReadiness;
      assert.equal(brokenShell._previewZoomLifecycleScope, null, 'image failure disposes the detached zoom lifecycle before rendering fallback');
      assert.equal(brokenPreview.querySelector('.file-editor-preview-zoom-shell'), null, 'image failure leaves no detached retained zoom surface');
    } finally {
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }

    const sources = [
      fs.readFileSync('static_src/js/yomux/39_raw_file_media.js', 'utf8'),
      fs.readFileSync('static_src/js/yomux/88_markdown_preview.js', 'utf8'),
      fs.readFileSync('static_src/js/yomux/40_file_explorer_files.js', 'utf8'),
      ...fs.readdirSync('static_src/js/yomux')
        .filter(name => name.startsWith('86_changes_'))
        .sort()
        .map(name => fs.readFileSync(`static_src/js/yomux/${name}`, 'utf8')),
      fs.readFileSync('static_src/js/yomux/89_preview_renderers.js', 'utf8'),
    ].join('\n');
    assert.equal((sources.match(/function fetchRawFileBlob\(/g) || []).length, 1, 'one shared raw-byte fetch owner serves every preview surface');
    assert.ok(/rewriteMarkdownPreviewImages[\s\S]*installRawFileMediaSource/.test(sources), 'Markdown local images use the shared raw-file media lifecycle');
    const markdownSource = fs.readFileSync('static_src/js/yomux/88_markdown_preview.js', 'utf8');
    assert.ok(/img\.dataset\.markdownRawPath = target\.path;\s*img\.removeAttribute\('src'\)/.test(markdownSource), 'legacy Markdown local images remove the source before attachment so no relative request can start');
    assert.ok(/container\.replaceChildren\(frag\)[\s\S]*installRawFileMediaSource\(img, rawPath/.test(markdownSource), 'legacy Markdown local images install the authenticated Blob owner after attachment');
    assert.ok(/function openFileImagePreview[\s\S]*installRawFileMediaSource/.test(sources), 'Finder and Differ hover images use the shared status-aware owner');
    assert.ok(/function renderFileEditorImagePane[\s\S]*installRawFileMediaSource/.test(sources), 'editor images use the shared status-aware owner');
    assert.ok(/function previewFileActionLinks[\s\S]*openRawFileInNewTab[\s\S]*triggerFileDownload/.test(sources), 'Open and Download siblings route through status-aware fetch owners');
  });

  test('Differ repo issues resolve descriptors at render time', () => {
    const api = loadYomux('', ['1']);
    api.i18nSetCatalogForTest('zz', {'diff.warning.refsFallback': 'ZZ fallback for {repo}'});
    api.setActiveLocaleForTest('zz');

    const html = api.repoComparisonErrorHtmlForTest({
      repo: '/repo/demo',
      error: 'raw English fallback',
      error_message: {
        key: 'diff.warning.refsFallback',
        params: {repo: 'demo'},
        fallback: 'raw English fallback',
      },
    });

    assert.ok(html.includes('ZZ fallback for demo'), 'Differ resolves the structured repo issue in the active locale');
    assert.equal(html.includes('raw English fallback'), false, 'Differ does not print the raw diagnostic when a translation exists');
  });

  test('Finder/Differ/Tabber recency brightness and pulse apply in Ago and Date modes', () => {
    const api = loadYomux('', ['1']);
    const nowMs = 2_000_000;
    const nowSeconds = nowMs / 1000;
    const entries = [
      {name: 'just.md', kind: 'file', mtime: nowSeconds - 5},
      {name: 'hot.md', kind: 'file', mtime: nowSeconds - 30},
      {name: 'fresh.md', kind: 'file', mtime: nowSeconds - 4 * 60},
      {name: 'ten.md', kind: 'file', mtime: nowSeconds - 9 * 60},
      {name: 'hour.md', kind: 'file', mtime: nowSeconds - 50 * 60},
      {name: 'old.md', kind: 'file', mtime: nowSeconds - 3 * 24 * 60 * 60},
    ];
    const rowMap = tree => Object.fromEntries(tree.querySelectorAll('.file-tree-row[data-path]').map(row => [row.dataset.path, row]));
    const dateCell = row => row.querySelector(':scope > .file-tree-date');
    const tokensCss = fs.readFileSync('static_src/css/yomux/00_tokens_base.css', 'utf8');
    const sessionsCss = fs.readFileSync('static_src/css/yomux/20_sessions_popovers.css', 'utf8');
    const paneTabsCss = fs.readFileSync('static_src/css/yomux/40_layout_panes_tabs.css', 'utf8');
    const treeCss = fs.readFileSync('static_src/css/yomux/50_terminal_file_tree.css', 'utf8');
    const changesCss = fs.readFileSync('static_src/css/yomux/60_editor_file_panels.css', 'utf8');
    const bootstrapSource = fs.readFileSync('static_src/js/yomux/00_bootstrap_state.js', 'utf8');
    const layoutSource = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    const settingsRuntimeSource = fs.readFileSync('static_src/js/yomux/50_editor_settings_runtime.js', 'utf8');
    const activitySource = fs.readFileSync('static_src/js/yomux/35_agent_window_activity.js', 'utf8');
    const preferencesSource = fs.readFileSync('static_src/js/yomux/83_preferences_panel.js', 'utf8');
    const popoverSource = fs.readFileSync('static_src/js/yomux/60_popovers_tabs.js', 'utf8');
    const dotBlock = sessionsCss.match(/\.status-indicator--dot\s*\{[^}]*\}/)?.[0] || '';
    assert.ok(/function statusPulseAnimationEnabled\(\)\s*\{\s*return typeof globalThis !== 'undefined' && globalThis\.yomuxEnableBroadStatusPulse === true;\s*\}/.test(layoutSource), 'continuous broad status pulse is disabled by default through one shared helper');
    assert.ok(/function attentionAnimationStyle\(now = Date\.now\(\), durationMs = agentStatusPulsePeriodMs, property = attentionAnimationDelayProperty\)[\s\S]*const value = attentionAnimationDelay\(now, durationMs\)/.test(layoutSource), 'new status markup stamps the current wall-clock phase instead of reusing a stale root delay');
    assert.ok(/function statusIndicatorToneClasses\(tone, options = \{\}\)[\s\S]*const pulseEnabled = options\.pulse !== false && statusPulseAnimationEnabled\(\)[\s\S]*tone === STATE_KEY\.working[\s\S]*status-indicator--working', pulseEnabled \? 'heartbeat-pulse'[\s\S]*tone === 'cooldown'[\s\S]*status-indicator--cooldown', pulseEnabled \? 'heartbeat-pulse'[\s\S]*pulseEnabled \? 'attention-pulse'[\s\S]*tone === 'attention'[\s\S]*status-indicator--attention', pulseEnabled \? 'heartbeat-pulse'[\s\S]*pulseEnabled \? 'attention-pulse'[\s\S]*tone === 'active'[\s\S]*status-indicator--active'[\s\S]*tone === 'settled'[\s\S]*status-indicator--settled[\s\S]*tone === STATE_KEY\.idle[\s\S]*status-indicator--idle/.test(layoutSource), 'attention/activity-dot status tones are centralized and can omit pulse classes per rendered item');
    assert.ok(/function updateTopbarActivityStatus\(\)[\s\S]*node\.innerHTML = html[\s\S]*scheduleAgentWindowActivityAnimationSync\(node\)/.test(layoutSource), 'topbar attention rerenders explicitly resync the shared attention animation phase');
    assert.ok(/function topbarActivityCountBallHtml\(count, tone[\s\S]*agentWindowStatusDotHtmlForTone\(tone, \{surface: 'topbar', pulse: false\}\)[\s\S]*statusIndicatorInlineClasses\('',\s*'topbar-activity-count'/.test(layoutSource), 'topbar activity counts route their ball through the live status-dot renderer');
    assert.ok(/function createTopbarActivityStatus\(\)[\s\S]*return makeButton\(\{[\s\S]*onClick: \(\) => openTabberActivityOverview\(\)/.test(layoutSource), 'the topbar AI activity summary opens Tabber instead of YO!Agent through the shared button builder');
    assert.ok(/statusIndicatorTextClasses\(tone,\s*classes\)/.test(layoutSource), 'text status badges inherit shared text status behavior');
    assert.ok(/function statusIndicatorLabelClasses\(tone,\s*\.\.\.classes\)[\s\S]*statusIndicatorModifiedClasses\('status-indicator--label'/.test(layoutSource), 'attention status labels inherit shared status-indicator tone behavior without badge text-transform');
    assert.ok(/function agentWindowStatusDotHtml\(item, options = \{\}\)[\s\S]*const tone = agentWindowStatusToneForItem\(item\)[\s\S]*statusIndicatorDotClasses\(\s*tone,[\s\S]*'agent-window-status-dot'/.test(activitySource), 'tmux sub-window status dots inherit shared dot behavior through the shared activity-tone helper');
    assert.ok(/sessionPopoverAgentWindowRowHtml\(agent[\s\S]*agentWindowActivityIconHtmlForStatus\(agent, agent\.kind[\s\S]*statusBeforeAgent: true/.test(popoverSource), 'session popover agent rows reuse the shared state-then-agent renderer ordering');
    assert.ok(/session-agent-kind">\$\{activityHtml\}<\/span>\$\{esc\(label\)\}/.test(popoverSource), 'session popover keeps state/AI controls inline with the window text instead of wrapping the full label in a fixed control group');
    const activityRefreshBody = activitySource.slice(activitySource.indexOf('function refreshAgentWindowActivityDisplays('), activitySource.indexOf('function acknowledgeAgentWindowStoppedTransition('));
    assert.ok(activityRefreshBody.includes('refreshPaneTabSessionPopovers(changedSessions)') && activityRefreshBody.includes('syncSessionTabLeadingActivityChrome(changedSessions)') && activityRefreshBody.includes('updatePanelWindowStepButtons(session,'), 'sub-window activity refreshes only the changed session surfaces');
    assert.equal(activityRefreshBody.includes('renderPanels(') || activityRefreshBody.includes('renderInfoPanel(') || activityRefreshBody.includes('renderSessionButtons(') || activityRefreshBody.includes('renderPaneTabStrips('), false, 'sub-window acknowledgements update targeted surfaces without rebuilding panels, menus, or complete tab strips');
    assert.ok(activityRefreshBody.includes('updateSessionStateClasses(changedSessions)') && activityRefreshBody.includes('refreshTabberPanelsForAgentWindowPublication(options)'), 'backend status and acknowledgement refreshes share the tab and revision-aware Tabber display owner');
    assert.ok(/agentWindowActivityPulseSelector = '[^']*\.agent-window-status-dot[^']*\.js-debug-live-pulse'/.test(activitySource) && /mutationTouchesAgentWindowActivity\(mutation\)[\s\S]*agent-window-status-dot[\s\S]*status-indicator[\s\S]*heartbeat-pulse[\s\S]*querySelector\?\.\('\.agent-window-status-dot, \.status-indicator\.heartbeat-pulse, \.status-indicator\.attention-pulse, \.js-debug-live-pulse'/.test(activitySource), 'the shared animation sync observer watches replacement RUN dots, attention status indicators, and the graph live pulse as well as agent activity wrappers');
    assert.ok(/function syncAgentWindowActivityAnimationDelays\(root = document\)[\s\S]*animation\.startTime = -performance\.timeOrigin - \(Number\(timing\.delay\) \|\| 0\)/.test(activitySource), 'red/yellow/green attention balls share the wall-clock epoch without a CSS delay offset or pending playback drift');
    assert.equal(activitySource.includes('if (!broadPulseEnabled && !subwindowGlyph && !preferencesPreview) continue;'), false, 'pulse synchronization has no surface-dependent early return');
    assert.ok(/function ensureAgentWindowActivityMutationObserver\(\)[\s\S]*Green RUN markers keep pulsing[\s\S]*observe\(document\.body, \{childList: true, subtree: true\}/.test(activitySource) && /function disconnectAgentWindowActivityMutationObserver\(\)[\s\S]*disconnect\?\.\(\)[\s\S]*agentWindowActivityMutationObserver = null/.test(activitySource) && /function scheduleAgentWindowActivityAnimationSync\(root = document\)[\s\S]*ensureAgentWindowActivityMutationObserver\(\)[\s\S]*requestAnimationFrame/.test(activitySource), 'agent-window animation phase sync observes replacement RUN dots and queues one frame even when optional broad status pulsing is disabled');
    assert.ok(/\.status-indicator\s*\{[^}]*display:\s*inline-flex/.test(sessionsCss), 'attention/activity-dot markers share the status-indicator parent');
    assert.ok(/\.status-indicator--text\s*\{[^}]*border:\s*1px solid var\(--divider\)/.test(sessionsCss), 'text status badges inherit pill framing from the shared parent modifier');
    assert.ok(/width:\s*1em/.test(dotBlock) && /min-width:\s*1em/.test(dotBlock) && /color:\s*var\(--muted\)/.test(dotBlock) && /font-size:\s*0\.9em/.test(dotBlock), 'status ball markers keep the compact glyph-dot style from the shared parent modifier');
    assert.ok(/\.heartbeat-pulse\s*\{[^}]*animation-duration:\s*var\(--pulse-duration\)[^}]*animation-delay:\s*var\(--attention-animation-delay, 0s\)[^}]*animation-timing-function:\s*var\(--status-pulse-timing\)[^}]*animation-iteration-count:\s*infinite[^}]*animation-direction:\s*normal/.test(sessionsCss), 'heartbeat indicators share one stepped pulse cadence parent');
    assert.ok(/\.status-indicator--dot\s*\{[^}]*border-radius:\s*var\(--radius-pill\)[\s\S]*opacity:\s*1/.test(sessionsCss), 'circle status markers reuse the shared pill radius before the pulse applies opacity');
    assert.equal(/status-ball-size-pulse|--status-dot-rest-scale|--status-dot-peak-scale|--status-dot-size/.test(sessionsCss), false, 'status balls do not pulse by changing geometry or use the filled-disc size path');
    assert.ok(/\.agent-window-status-glyph\s*\{[\s\S]*--agent-status-ball-border:\s*var\(--paint-black\)/.test(sessionsCss), 'the shared status-ball border reuses the one fixed-black paint token');
    assert.ok(/\.agent-window-status-glyph > \.agent-window-status-dot\s*\{[\s\S]*inline-size:\s*var\(--agent-status-ball-size\)[\s\S]*block-size:\s*var\(--agent-status-ball-size\)[\s\S]*flex:\s*0 0 var\(--agent-status-ball-size\)[\s\S]*background:\s*var\(--agent-status-ball-fill, currentColor\)[\s\S]*border:\s*1px solid var\(--agent-status-ball-border\)[\s\S]*color:\s*transparent[\s\S]*filter:\s*none/.test(sessionsCss), 'session status balls are square-footprint filled discs with a thin black border and no glow filter');
    assert.equal(/display:\s*inline-grid/.test(dotBlock), false, 'status balls are not drawn as fixed inline-grid discs');
    assert.equal(/font-size:\s*0\s*;/.test(dotBlock), false, 'status balls keep a visible glyph font size');
    assert.ok(/\.status-indicator--dot\.status-indicator--working\.heartbeat-pulse\s*\{[\s\S]*animation-name:\s*agent-status-opacity-pulse/.test(sessionsCss), 'working balls use the shared opacity pulse instead of a color flash and glow');
    assert.ok(/--agent-status-opacity-subtle-min:\s*0\.16[\s\S]*--agent-status-pulse-min-opacity:\s*var\(--agent-status-opacity-subtle-min\)/.test(tokensCss), 'status opacity pulses inherit one shared subtle minimum token');
    assert.equal(/agent-window-status-dot--segmented/.test(sessionsCss + activitySource), false, 'aggregate Tab marks no longer split into colored segments');
    assert.ok(/\.status-indicator--dot\.status-indicator--cooldown\.heartbeat-pulse\s*\{[\s\S]*animation-name:\s*agent-status-opacity-pulse/.test(sessionsCss), 'yellow cooldown balls use the same opacity pulse as working balls');
    assert.ok(/@keyframes agent-status-opacity-pulse\s*\{[\s\S]*opacity:\s*var\(--agent-status-pulse-min-opacity\)[\s\S]*opacity:\s*1/.test(sessionsCss), 'one shared keyframe inherits the status opacity range');
    assert.equal(/working-ball-hard-flash/.test(sessionsCss), false, 'working ball color-flash keyframes are removed');
    assert.equal(/#a9ff7a/.test(sessionsCss), false, 'working balls do not peak into the old yellow-lime tone');
    assert.ok(/\.agent-window-agent-icon--active\s*\{[^}]*animation-name:\s*agent-symbol-glow-cadence/.test(sessionsCss), 'the --active agent glyph keeps the glow-cadence; status states use a static symbol plus an opacity-pulsed ball');
    assert.ok(/\.agent-window-activity\s*\{[\s\S]*display:\s*inline-flex[\s\S]*gap:\s*var\(--space-2\)/.test(sessionsCss), 'agent status symbols and balls render side by side through the shared inline-flex activity wrapper');
    assert.ok(/\.pane-tab-core\s*\{[\s\S]*gap:\s*var\(--space-2\)/.test(paneTabsCss), 'session tab chrome keeps each leading icon only 2px from the next item');
    assert.ok(/\.session-button-prefix\s*\{[\s\S]*gap:\s*0/.test(sessionsCss), 'the shared session prefix keeps the identifier tight to its metadata group without a wasted gap');
    assert.ok(/\.pane-tab \.session-button-text\s*\{[\s\S]*gap:\s*var\(--space-1\)/.test(paneTabsCss), 'tab metadata and description use the compact 1px content gap');
    assert.ok(/\.tmux-window-button\s*\{[\s\S]*padding-inline:\s*var\(--space-2\)/.test(paneTabsCss), 'sub-window buttons use compact horizontal padding');
    assert.ok(/\.tmux-window-button \.tmux-window-name-label\s*\{[\s\S]*gap:\s*var\(--space-1\)/.test(paneTabsCss), 'sub-window agent identity and labels share a visible one-pixel minimum gap');
    assert.ok(/\.agent-window-status-placeholder\s*\{[\s\S]*inline-size:\s*var\(--agent-status-ball-size\)/.test(paneTabsCss) && /gap:\s*var\(--space-3\)/.test(paneTabsCss), 'window glyphs and invisible holders inherit the common slot');
    assert.ok(/\.agent-window-activity\s*\{[\s\S]*--agent-status-ball-size:\s*var\(--agent-status-ball-size-base\)/.test(sessionsCss), 'the shared activity wrapper owns the base agent status-ball size token');
    assert.ok(new RegExp(`--agent-status-working-rgb:\\s*82 210 115[\\s\\S]*--agent-status-attention-ring-rgb:\\s*255 214 51[\\s\\S]*--agent-status-unavailable-ring-rgb:\\s*255 51 71[\\s\\S]*--agent-status-cooldown:\\s*${UI_PINS.agentStatusCooldown}[\\s\\S]*--agent-status-cooldown-rgb:\\s*var\\(--agent-status-working-rgb\\)`).test(tokensCss), 'working, ASK, unavailable, and cooldown ring RGB values have one shared token owner');
    assert.ok(/--agent-status-ball-size-base:\s*9px/.test(sessionsCss), 'every status surface uses the selected compact slot');
    assert.equal(paneTabsCss.includes('--subwindow-status-'), false, 'window chrome has no separate status geometry or paint');
    assert.ok(/agent-window-status-dot--acknowledging[\s\S]*--agent-status-ball-fill:\s*var\(--muted\)/.test(sessionsCss), 'acknowledgment paint has one shared gray owner');
    assert.ok(/const acknowledgementShapeTone = item\.state === 'unavailable' \? 'blocked' : item\.state[\s\S]*const acknowledgementShapeClass = acknowledging && agentWindowVisibleTone\(item\.state\)[\s\S]*`status-indicator--\$\{acknowledgementShapeTone\}`[\s\S]*acknowledgementShapeClass/.test(activitySource), 'gray acknowledgement keeps the original spinner, dot, or pause mark modifier');
    assert.ok(/function agentWindowAcknowledgementVisualDurationMs\(\)[\s\S]*attentionAnimationDurationMs\(agentStatusPulsePeriodMs\)/.test(activitySource) && /const durationMs = agentWindowAcknowledgementVisualDurationMs\(\)[\s\S]*setTimeout\([\s\S]*}, durationMs\)/.test(activitySource), 'gray acknowledgement lifetime comes from the configured status-ball pulse period');
    assert.ok(/@keyframes agent-status-acknowledgement-fade\s*\{[\s\S]*0%\s*\{\s*opacity:\s*1[\s\S]*100%\s*\{\s*opacity:\s*0/.test(sessionsCss) && /agent-window-status-dot--acknowledging[\s\S]*animation-name:\s*agent-status-acknowledgement-fade[\s\S]*animation-duration:\s*var\(--agent-status-acknowledgement-duration, var\(--pulse-duration\)\)/.test(sessionsCss), 'one shared one-way fade retires gray live and preview markers over the pulse period');
    assert.ok(/const agentWindowActivityRecords = new Map\(\)[\s\S]*function createAgentWindowActivityRecord\(\)[\s\S]*activity:\s*null[\s\S]*stoppedRefresh:\s*null[\s\S]*transitionPulseRefresh:\s*null[\s\S]*acknowledgedStoppedAt:\s*0[\s\S]*acknowledgementVisual:\s*null/.test(activitySource), 'one per-window transition record owns activity, both refresh timers, stopped acknowledgement, and acknowledgement visual state');
    assert.equal(/agentWindowActivityStates|agentWindowStoppedTimers|agentWindowTransitionPulseTimers|agentWindowAcknowledgedStops|agentWindowAcknowledgementVisuals/.test(activitySource), false, 'parallel per-window state maps stay removed');
    assert.ok(/record\.acknowledgementVisual = \{startedAtMs, untilMs, durationMs, timer, acknowledgementKey, refreshed: options\.refresh !== false, agent: visualAgent\}/.test(activitySource) && /acknowledgementElapsedMs:\s*Math\.max\(0, Date\.now\(\) - acknowledgementVisual\.startedAtMs\)/.test(activitySource) && /--agent-status-acknowledgement-delay: \$\{-elapsedMs \/ 1000\}s/.test(activitySource), 'gray fade progress survives live window-bar rerenders instead of restarting from opaque');
    assert.ok(/const PREFERENCES_STATUS_PULSE_EXAMPLE_STATES = Object\.freeze\(\[STATE_KEY\.working, 'cooldown', 'attention', 'unavailable'\]\)[\s\S]*function preferencesStatusPulseExampleHtml\(\)[\s\S]*PREFERENCES_STATUS_PULSE_EXAMPLE_STATES\.map/.test(preferencesSource) && /function preferencesStatusPulseExampleMarkerHtml\(state, group\)[\s\S]*agentWindowStatusSampleItem\(state, sampleOptions\)[\s\S]*agentWindowStatusDotHtmlForTone\(state, sampleOptions\)/.test(preferencesSource), 'Preferences routes each distinct status mark once through the shared sample item and live dot renderer');
    assert.ok(/function keyboardLegendStatusSample\(kind, text = '●', options = \{\}\)[\s\S]*agentWindowVisibleTone\(kind\)[\s\S]*agentWindowStatusDotHtmlForTone\(kind,[\s\S]*surface: subwindow \? 'subwindow' : 'legend'/.test(layoutSource), 'keyboard shape and color samples route through the live status-dot renderer');
    assert.equal(/subwindowPulseActive:\s*true/.test(activitySource), false, 'working/play sub-window glyphs use the shared pulseActive path instead of a parallel forever-pulse override');
    assert.ok(/function agentWindowStatusDotHtml\(item, options = \{\}\)[\s\S]*const pulse = !acknowledging && animate && item\.pulseActive !== false;[\s\S]*const subwindowPulse = pulse;[\s\S]*options\.subwindowGlyphPulse === true && subwindowPulse[\s\S]*agent-window-status-dot--subwindow-pulse/.test(activitySource), 'the shared status dot renderer emits the sub-window pulse class from the shared pulseActive lifecycle and keeps acknowledgement gray static');
    assert.ok(/function agentWindowActivityIconHtml\(agentKey, state, idleSeconds, options = \{\}\)[\s\S]*const subwindowGlyphPulse = options\.subwindowGlyphPulse === true \|\| \(options\.subwindowGlyphPulse !== false && statusOnly !== true\)[\s\S]*subwindowGlyphPulse \? 'agent-window-activity--subwindow' : ''/.test(activitySource), 'the shared renderer marks every play/stop/pause wrapper once instead of making surfaces reclassify it');
    assert.equal(/translate\(-(?:42|72)%, -50%\)/.test(paneTabsCss), false, 'sub-window glyphs do not use side-biased transform fudges');
    assert.equal(/status-indicator--cooldown::before[\s\S]{0,520}box-shadow:/.test(paneTabsCss), false, 'cooldown pause bars do not fake the second bar with a box-shadow offset');
    assert.equal(/\.tmux-window-bar \.tmux-window-button\.active \.agent-window-status-dot[\s\S]{0,260}text-shadow:/.test(paneTabsCss), false, 'active tmux sub-window glyph contrast does not rely on text-shadow');
    assert.equal(/(?:\.pane-tab|\.dockview-pane-tab)[^{]*\.agent-window-status-dot::before/.test(paneTabsCss + sessionsCss), false, 'Dockview Tab status dots keep the original shared circle glyph and never get sub-window glyph pseudo-elements');
    assert.ok(/\.agent-window-status-dot\s*\{[\s\S]*font-family:\s*var\(--ui-font\)[\s\S]*font-stretch:\s*normal/.test(sessionsCss), 'agent status dots reset inherited condensed tab text so Tabber session-tab balls do not shrink');
    assert.ok(/\.agent-window-status-glyph > \.agent-window-status-dot\s*\{[\s\S]*background:\s*var\(--agent-status-ball-fill, currentColor\)[\s\S]*border:\s*1px solid[\s\S]*filter:\s*none/.test(sessionsCss), 'aggregate Tab status balls are filled and bordered without a static halo');
    assert.ok(/allAggregateTones\.map\(value => `agent-window-status-dot--tone-\$\{value\}`\)/.test(activitySource), 'the shared renderer keeps every present child tone on a mixed parent mark as tone classes');
    assert.ok(/const AGENT_WINDOW_STATUS_MARK_CLASSES = Object\.freeze\(\{[\s\S]*'agent-window-status-dot--spinner'[\s\S]*'agent-window-status-dot--done'[\s\S]*'agent-window-status-dot--pause'[\s\S]*'agent-window-status-dot--error'/.test(activitySource), 'one map owns the spinner, done dot, ASK pause, and error dot marks');
    assert.ok(/\.agent-window-status-dot--spinner::before\s*\{[\s\S]*border-inline-start-color:\s*var\(--agent-status-working-arc\)[\s\S]*animation:\s*agent-status-spinner-rotate/.test(sessionsCss), 'the working mark is a ring whose blue arc rotates');
    assert.ok(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.agent-window-status-dot--spinner::before,[\s\S]*agent-window-status-dot--unseen\s*\{\s*animation:\s*none/.test(sessionsCss), 'reduced motion shows a static ring and a steady pause');
    assert.ok(/\.agent-window-status-dot--pause:not\(\.agent-window-status-dot--acknowledging\)\s*\{\s*--agent-status-ball-fill:\s*var\(--agent-status-pause\)/.test(sessionsCss), 'the ASK pause uses the yellow pause token');
    assert.ok(/agent-window-status-dot--pause\.agent-window-status-dot--unseen\s*\{\s*animation:\s*agent-status-opacity-pulse/.test(sessionsCss) && /agent-window-status-dot--pause\.agent-window-status-dot--seen\s*\{\s*animation:\s*none/.test(sessionsCss), 'the ASK pause flashes until seen, then stays steady');
    assert.equal(/conic-gradient/.test(sessionsCss), false, 'mixed parent Tab marks no longer use conic color segments');
    assert.ok(/const AGENT_WINDOW_VISIBLE_TONES = Object\.freeze\(\[STATE_KEY\.working, 'attention', 'blocked', 'unavailable', 'cooldown'\]\)[\s\S]*function agentWindowVisibleTone\(value\)[\s\S]*AGENT_WINDOW_VISIBLE_TONES\.includes\(value\)[\s\S]*function agentWindowStatusClassification\(item\)[\s\S]*item\?\.acknowledging === true[\s\S]*'acknowledged'[\s\S]*item\?\.acknowledged === true[\s\S]*activity\}[\s\S]*function agentWindowStatusToneForItem\(item\)[\s\S]*agentWindowStatusClassification\(item\)\.tone/.test(activitySource), 'one shared status-tone classifier renders blocked, unavailable, and the temporary gray acknowledgement before removing an acknowledged window from every surface');
    assert.equal((activitySource.match(/AGENT_WINDOW_VISIBLE_TONES\.includes/g) || []).length, 1, 'every visible-tone membership check routes through the one shared helper');
    const coreSource = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    assert.ok(/function acknowledgeTerminalAttentionFromUserAction\(session, windowIndex = null, options = \{\}\) \{[\s\S]*const view = typeof tabberViewDescriptorForSession === 'function' \? tabberViewDescriptorForSession\(sessionKey\) : null;[\s\S]*const targetSession = view\?\.sourceSession \|\| sessionKey;[\s\S]*const targetWindowIndex = view \? view\.windowIndex : windowIndex;[\s\S]*const explicitWindowIndex = targetWindowIndex !== null && targetWindowIndex !== undefined;[\s\S]*acknowledgeAgentWindowActivity\(targetSession, explicitWindowIndex \? targetWindowIndex : null, \{[\s\S]*preferSummary: !view && \(options\.preferSummary === true \|\| !explicitWindowIndex\),[\s\S]*clearPromptAttentionForSession\(sessionKey/.test(coreSource), 'grouped window aliases acknowledge their source window, parent tabs acknowledge the summary, and direct sub-window actions keep their exact target');
    assert.ok(/const AGENT_WINDOW_AGGREGATE_TONES = Object\.freeze\(\['attention', 'blocked', 'unavailable', 'cooldown', STATE_KEY\.working\]\)[\s\S]*function sessionAgentWindowStatusSummary\(session, info = null, autoPayload = null\)[\s\S]*let acknowledging = null;[\s\S]*let acknowledgement = null;[\s\S]*visibleItems\.push\(\{agent, item, tone\}\)[\s\S]*if \(tone === 'acknowledged'\) acknowledging = \{agent, item\};[\s\S]*\['attention', 'blocked', 'cooldown'\]\.includes\(tone\)[\s\S]*acknowledgement = \{agent, item\};[\s\S]*if \(acknowledging\) selected = acknowledging;[\s\S]*const allAggregateTones = AGENT_WINDOW_AGGREGATE_TONES[\s\S]*pulseActive: visibleItems\.some[\s\S]*aggregateTones/.test(activitySource), 'the shared model retains blocked, unavailable, and every other visible child tone, briefly mirrors a child acknowledgement, and retains the highest-priority acknowledgeable child');
    assert.ok(/\.agent-window-activity--working \.agent-window-status-dot,[\s\S]*\.agent-window-activity--attention \.agent-window-status-dot,[\s\S]*\.agent-window-activity--blocked \.agent-window-status-dot,[\s\S]*\.agent-window-activity--unavailable \.agent-window-status-dot,[\s\S]*\.agent-window-activity--cooldown \.agent-window-status-dot\s*\{[\s\S]*font-size:\s*var\(--agent-status-ball-size\)/.test(sessionsCss), 'agent status dots inherit glyph size from the shared activity wrapper');
    assert.equal(((sessionsCss + paneTabsCss).match(/--agent-status-ball-size:/g) || []).length, 2, 'agent status-ball size has shared context and direct glyph fallback');
    assert.ok(/function agentWindowActivityIconHtml\(agentKey, state, idleSeconds, options = \{\}\)[\s\S]*const acknowledged = item\?\.acknowledged === true;[\s\S]*if \(acknowledged && statusOnly && !seenPause\) return ''[\s\S]*const markerHtml = \(acknowledged && !seenPause\) \|\| options\.hideStatusMarker === true \? '' : agentWindowStatusDotHtml/.test(activitySource), 'acknowledgement removes a done dot but keeps a steady ASK pause, preserving the stable sub-window agent identity');
    assert.equal(/font-size:\s*calc\(var\(--agent-window-icon-size\)/.test(sessionsCss), false, 'status balls do not size themselves from the surface-specific agent icon token');
    assert.equal(/agent-symbol-status-alternate|agent-status-dot-alternate|--agent-alternate-animation-delay|--agent-alternate-pulse-duration/.test(sessionsCss + activitySource + layoutSource), false, 'agent status indicators no longer alternate symbol and ball');
    assert.equal(/\.agent-window-activity--attention,\s*\.agent-window-activity--cooldown\s*\{[\s\S]*display:\s*inline-grid/.test(sessionsCss), false, 'attention/cooldown agent glyphs and dots are not grid-stacked overlays');
    assert.ok(/agent-window-status-dot--transition-glow/.test(activitySource) && /\.agent-window-status-dot--transition-glow\.status-indicator--working,[\s\S]*\.agent-window-status-dot--transition-glow\.status-indicator--attention,[\s\S]*\.agent-window-status-dot--transition-glow\.status-indicator--cooldown\s*\{[\s\S]*box-shadow:\s*none[\s\S]*animation-name:\s*agent-status-opacity-pulse/.test(sessionsCss), 'fresh green/red/yellow transition dots use the same opacity pulse instead of a static glow');
    assert.ok(/function agentWindowTransitionPulseActive\(startedAt, nowSeconds = Date\.now\(\) \/ 1000\)[\s\S]*agentWindowTransitionGlowActive\(startedAt, nowSeconds\)/.test(activitySource) && /agent-window-status-dot--transition-pulse/.test(activitySource) && /\.agent-window-status-dot--transition-pulse:not\(\.heartbeat-pulse\)\s*\{[\s\S]*animation-name:\s*agent-status-opacity-pulse/.test(sessionsCss), 'new and color-changing status balls use the shared opacity pulse for the configured transition duration');
    assert.ok(/\.status-indicator--dot\.status-indicator--cooldown\.heartbeat-pulse\s*\{[\s\S]*animation-name:\s*agent-status-opacity-pulse/.test(sessionsCss), 'yellow cooldown status balls use the shared opacity pulse when pulsing is enabled');
    assert.ok(layoutSource.includes("status-indicator--cooldown', pulseEnabled ? 'heartbeat-pulse'") && layoutSource.includes("pulseEnabled ? 'attention-pulse'"), 'cooldown tone opts into the shared pulse classes only when status pulse is enabled');
    assert.ok(/\.status-indicator--cooldown\s*\{[^}]*color:\s*var\(--agent-status-cooldown\)[^}]*--agent-status-ball-fill:\s*var\(--agent-status-cooldown\)/.test(sessionsCss), 'cooldown markers use the done-green token as their filled-ball owner');
    assert.equal(/\.status-indicator--dot\.status-indicator--working\.heartbeat-pulse,[\s\S]*?animation-name:\s*command-palette-thinking/.test(sessionsCss), false, 'status dots do not use the old command-palette-thinking pulse');
    assert.equal((sessionsCss + treeCss).includes('82 210 115'), false, 'working ring RGB literals do not escape the shared token sheet');
    assert.ok(/\.agent-window-agent-icon--active\.agent-icon\.codex\s*\{[^}]*--agent-working-glow-rgb:\s*102 126 248/.test(sessionsCss), 'the --active Codex glyph glows with the Codex icon color (working uses the green ball, not a per-agent glow)');
    assert.ok(/\.agent-window-agent-icon--active\.agent-icon\.claude\s*\{[^}]*--agent-working-glow-rgb:\s*207 117 84/.test(sessionsCss), 'the --active Claude glyph glows with the Claude icon color (working uses the green ball, not a per-agent glow)');
    assert.ok(/\.status-indicator--dot\.status-indicator--cooldown\s*\{[^}]*color:\s*var\(--agent-status-cooldown\)/.test(sessionsCss), 'cooldown dot uses the done-green token');
    assert.ok(/\.status-indicator--active\s*\{[^}]*color:\s*var\(--file-tree-recency-max-contrast, var\(--text\)\)/.test(sessionsCss), 'active labels use the same max-contrast token as plain hot recency');
    assert.ok(/\.status-indicator--attention,[\s\S]*?status-indicator--blocked\s*\{[^}]*--agent-status-ball-fill:\s*var\(--agent-status-pause\)[^}]*--attention-ring-rgb:\s*var\(--agent-status-attention-ring-rgb\)/.test(sessionsCss), 'ASK markers use the shared yellow pause tokens instead of a local RGB tuple');
    assert.ok(/\.status-indicator--unavailable\s*\{[^}]*--agent-status-ball-fill:\s*var\(--bad\)[^}]*--attention-ring-rgb:\s*var\(--agent-status-unavailable-ring-rgb\)/.test(sessionsCss), 'only an unavailable agent uses the red tokens');
    assert.ok(/\.status-indicator--dot\.status-indicator--attention,\s*\.status-indicator--dot\.status-indicator--blocked\s*\{[^}]*color:\s*var\(--agent-status-pause\)/.test(sessionsCss), 'ASK dot glyphs use the saturated yellow pause token instead of pale text');
    assert.ok(/\.status-indicator--dot\.status-indicator--unavailable\s*\{[^}]*color:\s*var\(--bad\)/.test(sessionsCss), 'unavailable dot glyphs use saturated red instead of pale danger text');
    assert.equal(/status-indicator--idle[\s\S]{0,160}animation/.test(sessionsCss), false, 'idle circle markers stay static');
    assert.ok(/@media \(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.heartbeat-pulse[\s\S]*animation:\s*none/.test(sessionsCss), 'generic heartbeat motion is still suppressed by the reduced-motion rule before status indicators re-declare their pulse cadence');
    assert.ok(/\.attention-pulse\s*\{[^}]*animation-name:\s*attention-ring-fade/.test(sessionsCss), 'recency and attention share the attention-ring-fade animation parent');
    assert.ok(/@keyframes attention-ring-fade\s*\{[\s\S]*box-shadow:\s*0 0 0 0 rgb\(var\(--attention-ring-rgb, var\(--agent-status-attention-ring-rgb\)\) \/ 0\), 0 0 var\(--attention-ring-rest-glow-size, 5px\) rgb\(var\(--attention-ring-rgb, var\(--agent-status-attention-ring-rgb\)\) \/ var\(--attention-ring-rest-glow-alpha, 0\.24\)\)[\s\S]*box-shadow:\s*0 0 0 2px rgb\(var\(--attention-ring-rgb, var\(--agent-status-attention-ring-rgb\)\) \/ var\(--attention-ring-peak-outline-alpha, 0\.72\)\), 0 0 var\(--attention-ring-peak-glow-size, 26px\) rgb\(var\(--attention-ring-rgb, var\(--agent-status-attention-ring-rgb\)\) \/ var\(--attention-ring-peak-glow-alpha, 0\.68\)\)/.test(sessionsCss), 'attention-ring-fade uses the shared red token for every weak/strong fallback');
    assert.equal((sessionsCss + treeCss).includes('255 51 71'), false, 'attention ring RGB literals do not escape the shared token sheet');
    assert.equal((sessionsCss + treeCss).includes('245 197 66'), false, 'the stale cooldown RGB tuple is removed from every status surface');
    assert.ok(/@keyframes attention-ring-fade\s*\{[\s\S]*filter:\s*saturate\(var\(--attention-pulse-saturate-rest, 1\)\) brightness\(var\(--attention-pulse-brightness-rest, 1\)\)[\s\S]*filter:\s*saturate\(var\(--attention-pulse-saturate-peak, 1\)\) brightness\(var\(--attention-pulse-brightness-peak, 1\)\)/.test(sessionsCss), 'attention-ring-fade also carries the dot brightness pulse with neutral defaults for non-dot users');
    assert.ok(/\.attention-pulse\s*\{[^}]*animation-duration:\s*var\(--pulse-duration\)/.test(sessionsCss), 'shared attention pulse uses the shared pulse duration token');
    const syncRoot = api.testElementForId('body');
    const syncAgent = api.testElementForId('sync-agent-activity');
    syncAgent.className = 'agent-window-activity agent-window-activity--attention';
    syncAgent.style.setProperty('--attention-animation-delay', '-0.111s');
    const syncDot = api.testElementForId('sync-agent-dot');
    syncDot.className = 'status-indicator status-indicator--dot agent-window-status-dot status-indicator--attention heartbeat-pulse attention-pulse';
    syncDot.style.setProperty('--attention-animation-delay', '-0.222s');
    let syncDotCurrentTime = -1;
    const syncDotAnimation = {
      animationName: 'attention-ring-fade',
      effect: {getTiming: () => ({duration: 1550})},
      cancel() { this.cancelled = (this.cancelled || 0) + 1; },
      play() { this.played = (this.played || 0) + 1; },
      set currentTime(value) { syncDotCurrentTime = value; },
      get currentTime() { return syncDotCurrentTime; },
    };
    syncDot.getAnimations = () => [syncDotAnimation];
    syncAgent.appendChild(syncDot);
    const syncAttentionLabel = api.testElementForId('sync-attention-label');
    syncAttentionLabel.className = 'status-indicator status-indicator--label status-indicator--attention heartbeat-pulse attention-pulse';
    syncAttentionLabel.style.setProperty('--attention-animation-delay', '-0.999s');
    let syncAttentionLabelCurrentTime = -2;
    const syncAttentionLabelAnimation = {
      animationName: 'attention-ring-fade',
      effect: {getTiming: () => ({duration: 1550})},
      cancel() { this.cancelled = (this.cancelled || 0) + 1; },
      play() { this.played = (this.played || 0) + 1; },
      set currentTime(value) { syncAttentionLabelCurrentTime = value; },
      get currentTime() { return syncAttentionLabelCurrentTime; },
    };
    syncAttentionLabel.getAnimations = () => [syncAttentionLabelAnimation];
    syncRoot.appendChild(syncAgent);
    syncRoot.appendChild(syncAttentionLabel);
    api.syncAgentWindowActivityAnimationDelaysForTest(syncRoot);
    const syncedDelay = api.documentElementStyleForTest().getPropertyValue('--attention-animation-delay');
    assert.notEqual(syncedDelay, '', 'attention indicators inherit one root animation delay');
    assert.equal(syncAgent.style.getPropertyValue('--attention-animation-delay'), '', 'activity wrapper inherits the shared clock');
    assert.equal(syncDot.style.getPropertyValue('--attention-animation-delay'), '', 'status dot inherits the shared clock');
    assert.equal(syncAttentionLabel.style.getPropertyValue('--attention-animation-delay'), '', 'attention label inherits the shared clock');
    assert.equal(syncDotCurrentTime, -1, 'a disabled broad pulse does not reset the red status-dot animation timeline');
    assert.equal(syncAttentionLabelCurrentTime, -2, 'a disabled broad pulse does not reset the attention-label animation timeline');
    const firstSyncedDelay = api.documentElementStyleForTest().getPropertyValue('--attention-animation-delay');
    api.syncAgentWindowActivityAnimationDelaysForTest(syncRoot);
    assert.equal(api.documentElementStyleForTest().getPropertyValue('--attention-animation-delay'), firstSyncedDelay, 'a second sync keeps the same root animation delay instead of restarting the CSS animation');
    api.restartAgentWindowActivityPulseAnimationsForTest(syncRoot);
    assert.equal(syncDotAnimation.cancelled, 1, 'a pulse-period change restarts an existing status-dot animation without a DOM mutation');
    assert.equal(syncDotAnimation.played, 1, 'the restarted status dot uses the new CSS duration');
    assert.equal(syncAttentionLabelAnimation.cancelled, 1, 'the shared owner also restarts matching attention-label pulses');
    assert.equal(syncAttentionLabelAnimation.played, 1, 'the shared owner resumes every matching active pulse');
    assert.ok(/let agentStatusPulsePeriodMs = initialSetting\('performance\.agent_status_pulse_period_ms'\)/.test(bootstrapSource), 'status ball pulse period initializes from the persisted setting');
    assert.ok(/agentStatusPulsePeriodMs = numberSetting\('performance\.agent_status_pulse_period_ms'\)/.test(settingsRuntimeSource), 'status ball pulse period live-updates from settings changes');
    assert.ok(/const statusPulsePeriodMs = Math\.max\(1, agentStatusPulsePeriodMs\)/.test(settingsRuntimeSource) && /root\.setProperty\('--pulse-duration', `\$\{statusPulsePeriodMs \/ 1000\}s`\)/.test(settingsRuntimeSource), 'status balls use the shared setting-backed transition pulse cadence');
    assert.ok(/root\.setProperty\('--status-pulse-step-count', String\(Math\.max\(1, Math\.round\(statusPulsePeriodMs \/ 125\)\)\)\)/.test(settingsRuntimeSource), 'status ball transition pulse uses one discrete step per roughly 125ms');
    assert.ok(/const previousAgentStatusPulsePeriodMs = agentStatusPulsePeriodMs;[\s\S]*agentStatusPulsePeriodMs = numberSetting\('performance\.agent_status_pulse_period_ms'\)[\s\S]*previousAgentStatusPulsePeriodMs !== agentStatusPulsePeriodMs[\s\S]*restartAgentWindowActivityPulseAnimations\(\)/.test(settingsRuntimeSource), 'a runtime pulse-period update restarts existing status animations through the shared synchronization owner');
    assert.ok(/--pulse-duration:\s*1\.55s/.test(tokensCss), 'status pulse duration fallback matches the 1550ms default');
    assert.ok(/--status-pulse-step-count:\s*12/.test(tokensCss) && /--status-pulse-timing:\s*steps\(var\(--status-pulse-step-count\),\s*end\)/.test(tokensCss), 'status pulse timing defaults to twelve roughly-125ms visual steps per 1550ms period');
    assert.ok(/\.agent-window-status-dot--transition-pulse:not\(\.heartbeat-pulse\)\s*\{[\s\S]*animation-timing-function:\s*var\(--status-pulse-timing\)/.test(sessionsCss), 'transition status balls use the stepped timing token');
    assert.ok(/\.attention-pulse\s*\{[^}]*animation-timing-function:\s*var\(--pulse-easing\)/.test(sessionsCss), 'shared attention pulse uses the shared pulse easing token');
    assert.ok(/\.ci-indicator\.metadata-pulse:not\(\.pr-status-failing\)\s*\{[^}]*animation-name:\s*metadata-badge-pulse;[^}]*animation-duration:\s*var\(--pulse-duration\);[^}]*animation-timing-function:\s*var\(--pulse-easing\);[^}]*animation-iteration-count:\s*infinite;/.test(sessionsCss), 'metadata pulse repeats until the server-window class is removed');
    assert.equal(/metadata-badge-pulse var\(--pulse-duration\) var\(--pulse-easing\) 14/.test(sessionsCss), false, 'metadata pulse no longer has a fixed iteration count');
    assert.equal(/900ms ease-in-out infinite alternate|metadata-badge-pulse 1\.4s/.test(sessionsCss), false, 'old hardcoded pulse durations are gone from session/popover CSS');
    assert.ok(/\.file-tree-date\s*\{[\s\S]*border:\s*1px solid transparent[\s\S]*border-radius:\s*5px/.test(treeCss), 'recency date cells have a visible border target for the shared attention-ring animation');
    assert.ok(/\.file-explorer-changes-panel \.file-tree-date\s*\{[^}]*font-size:\s*70%/.test(changesCss), 'Differ relative timestamps are 70% of the filename font size');
    assert.equal(/file-tree-recency-pulse/.test(treeCss + activitySource), false, 'the old standalone file-tree recency pulse is gone');
    assert.equal(/10s ease-out/.test(treeCss), false, 'recency no longer uses the old one-shot ten-second pulse');
    assert.ok((tokensCss.match(/--file-tree-recency-hot:\s*var\(--file-tree-recency-max-contrast\);/g) || []).length >= 2, 'plain hot recency uses the shared max-contrast token in dark and light themes');
    assert.equal(/--file-tree-recency-hot:\s*var\(--bad\)/.test(tokensCss), false, 'plain hot recency is not red; red is attention-only');
    assert.ok(/\.file-tree-row:not\(\.selected\):not\(\.current-file\)\.file-tree-recency-just-updated > \.file-tree-date,[\s\S]*?\.file-tree-recency-hot > \.file-tree-date,[\s\S]*?\.file-tree-recency-fresh > \.file-tree-date\s*\{[\s\S]*font-weight:\s*800/.test(treeCss), 'newest recency rows stay bold through the shared date-cell rule');

    api.setFileTreeRecencyNowForTest(nowMs);
    assert.equal(api.fileTreeRecencyStateForMtimeForTest(nowSeconds - 5, nowMs).key, 'just-updated', 'very recent mtime maps to the pulse-eligible recency bucket');
    assert.equal(api.fileTreeRecencyStateForMtimeForTest(nowSeconds - 30, nowMs).key, 'hot', 'sub-minute mtime maps to the brightest non-pulsing recency bucket');
    assert.equal(api.fileTreeRecencyStateForMtimeForTest(nowSeconds - 4 * 60, nowMs).key, 'fresh', 'five-minute-window mtime maps to the fresh recency bucket');
    assert.equal(api.fileTreeRecencyStateForMtimeForTest(nowSeconds - 9 * 60, nowMs).key, 'recent', 'sub-ten-minute mtime still gets a recent recency bucket');
    assert.equal(api.fileTreeRecencyStateForMtimeForTest(nowSeconds - 50 * 60, nowMs).key, 'recent', 'hour-window mtime maps to a middle recency bucket');
    assert.equal(api.fileTreeRecencyStateForMtimeForTest(nowSeconds - 3 * 24 * 60 * 60, nowMs).key, 'old', 'old mtime maps to the gray bucket');

    api.setFileExplorerTreeDateModeForTest('relative');
    const tree = new TestElement('finder-recency-tree');
    tree.setAttribute('role', 'tree');
    tree.classList.add('file-explorer-tree-panel');
    api.renderTreeChildrenForTest(tree, '/repo', entries);
    const rows = rowMap(tree);
    assert.equal(rows['/repo/just.md'].dataset.recency, 'just-updated', 'Ago mode marks very recent Finder rows just-updated');
    assert.equal(rows['/repo/just.md'].classList.contains('file-tree-recency-just-updated'), true, 'Ago mode applies the just-updated row class');
    assert.equal(dateCell(rows['/repo/just.md']).textContent, '<15 sec ago', 'Ago mode labels the pulse window with the matching sub-15-second text');
    assert.equal(dateCell(rows['/repo/just.md']).classList.contains('attention-pulse'), true, 'very recent Finder rows pulse their date cell with the shared attention class');
    assert.equal(dateCell(rows['/repo/just.md']).classList.contains('heartbeat-pulse'), true, 'very recent Finder rows inherit the shared heartbeat timing parent');
    assert.notEqual(dateCell(rows['/repo/just.md']).style.getPropertyValue('--attention-animation-delay'), '', 'date-cell pulse is phase-aligned with attentionAnimationDelay');
    assert.equal(rows['/repo/just.md'].style.getPropertyValue('--file-tree-recency-date-color'), 'var(--file-tree-recency-hot)', 'just-updated rows expose the token-backed date color');
    assert.equal(rows['/repo/hot.md'].dataset.recency, 'hot', 'Ago mode marks sub-minute Finder rows hot after the pulse window');
    assert.equal(dateCell(rows['/repo/hot.md']).textContent, '<1 min ago', 'Ago mode labels 15-60s rows as under one minute without pulsing');
    assert.equal(rows['/repo/hot.md'].style.getPropertyValue('--file-tree-recency-date-color'), 'var(--file-tree-recency-hot)', 'hot rows expose the same max-contrast date color');
    assert.equal(dateCell(rows['/repo/hot.md']).classList.contains('attention-pulse'), false, 'hot-but-not-just-updated rows do not pulse');
    assert.equal(rows['/repo/fresh.md'].dataset.recency, 'fresh', 'Ago mode marks fresh Finder rows without pulsing');
    assert.equal(rows['/repo/fresh.md'].style.getPropertyValue('--file-tree-recency-date-color'), 'var(--file-tree-recency-fresh)', 'older fresh rows keep their existing graduated color token');
    assert.equal(dateCell(rows['/repo/fresh.md']).classList.contains('attention-pulse'), false, 'fresh recency rows do not pulse');
    assert.equal(rows['/repo/ten.md'].dataset.recency, 'recent', 'Ago mode marks sub-ten-minute Finder rows recent without pulsing');
    assert.equal(rows['/repo/hour.md'].dataset.recency, 'recent', 'Ago mode marks hour-window Finder rows without pulsing');
    assert.equal(dateCell(rows['/repo/hour.md']).classList.contains('attention-pulse'), false, 'hour-window recency rows do not pulse');
    assert.equal(rows['/repo/old.md'].dataset.recency, 'old', 'Ago mode keeps old Finder rows in the gray bucket');
    assert.equal(dateCell(rows['/repo/old.md']).classList.contains('attention-pulse'), false, 'old Finder rows never pulse');

    api.setFileExplorerSelectionForTest(['/repo/just.md']);
    api.renderTreeChildrenForTest(tree, '/repo', entries);
    assert.equal(rows['/repo/just.md'].dataset.recency, 'just-updated', 'selected rows still track the recency tier');
    assert.equal(dateCell(rows['/repo/just.md']).classList.contains('attention-pulse'), false, 'selected rows suppress the recency attention pulse so selection colors win');
    api.setFileExplorerSelectionForTest([]);
    api.renderTreeChildrenForTest(tree, '/repo', entries);
    assert.equal(dateCell(rows['/repo/just.md']).classList.contains('attention-pulse'), true, 'clearing selection restores the pulse while the mtime is still fresh');

    const firstPulseUntil = rows['/repo/just.md'].__fileTreeRecencyAttentionUntilMs;
    api.renderTreeChildrenForTest(tree, '/repo', entries);
    assert.equal(rows['/repo/just.md'].__fileTreeRecencyAttentionUntilMs, firstPulseUntil, 'same-mtime Finder refresh keeps the same stop time');
    api.setFileTreeRecencyNowForTest(nowMs + 10001);
    api.renderTreeChildrenForTest(tree, '/repo', entries);
    assert.equal(rows['/repo/just.md'].dataset.recency, 'hot', 'rows settle into the hot tier after the fifteen-second pulse window');
    assert.equal(dateCell(rows['/repo/just.md']).textContent, '<1 min ago', 'the label switches with the same fifteen-second boundary as the pulse');
    assert.equal(dateCell(rows['/repo/just.md']).classList.contains('attention-pulse'), false, 'pulse class stops after the fifteen-second mtime window');

    const updatedEntries = entries.map(entry => entry.name === 'just.md'
      ? {...entry, mtime: (nowMs + 10001) / 1000 - 5}
      : entry);
    api.renderTreeChildrenForTest(tree, '/repo', updatedEntries);
    assert.equal(rows['/repo/just.md'].dataset.recency, 'just-updated', 'mtime changes put the row back in the just-updated tier');
    assert.equal(dateCell(rows['/repo/just.md']).classList.contains('attention-pulse'), true, 'mtime changes restart the shared date-cell pulse');
    assert.ok(rows['/repo/just.md'].__fileTreeRecencyAttentionUntilMs > firstPulseUntil, 'mtime-change pulse gets a new stop time');

    api.setFileExplorerTreeDateModeForTest('date');
    api.renderTreeChildrenForTest(tree, '/repo', updatedEntries);
    assert.equal(rows['/repo/just.md'].dataset.recency, 'just-updated', 'Date mode preserves Finder recency data');
    assert.equal(rows['/repo/just.md'].classList.contains('file-tree-recency-just-updated'), true, 'Date mode preserves Finder recency classes');
    assert.equal(dateCell(rows['/repo/just.md']).classList.contains('attention-pulse'), true, 'Date mode keeps the shared pulse on the date cell');
    assert.equal(rows['/repo/ten.md'].dataset.recency, 'recent', 'Date mode preserves sub-ten-minute Finder recency');

    api.setFileExplorerTreeDateModeForTest('none');
    api.renderTreeChildrenForTest(tree, '/repo', updatedEntries);
    assert.equal(rows['/repo/just.md'].dataset.recency, undefined, 'None mode also leaves Finder recency data unset');
    assert.equal(dateCell(rows['/repo/just.md']).classList.contains('attention-pulse'), false, 'None mode removes date-cell attention pulse');

    api.setFileExplorerTreeDateModeForTest('relative');
    const differTree = new TestElement('differ-recency-tree');
    differTree.setAttribute('role', 'tree');
    differTree.classList.add('file-explorer-tree-panel');
    api.renderTreeChildrenForTest(differTree, '/repo', updatedEntries, 0, [], {differMode: true});
    const differRows = rowMap(differTree);
    assert.equal(differRows['/repo/just.md'].dataset.recency, 'just-updated', 'Differ Ago rows use the shared recency state');
    assert.equal(dateCell(differRows['/repo/just.md']).classList.contains('attention-pulse'), true, 'Differ very recent rows pulse from shared recency rules');
    assert.equal(differRows['/repo/ten.md'].dataset.recency, 'recent', 'Differ Ago rows keep graduated recent styling');
    api.setFileExplorerTreeDateModeForTest('date');
    api.renderTreeChildrenForTest(differTree, '/repo', updatedEntries, 0, [], {differMode: true});
    assert.equal(differRows['/repo/just.md'].dataset.recency, 'just-updated', 'Differ Date rows preserve the recency signal');
    assert.equal(dateCell(differRows['/repo/just.md']).classList.contains('attention-pulse'), true, 'Differ Date rows keep the shared pulse');
    api.setFileTreeRecencyNowForTest(null);
  });

  test('Finder row date text uses Finder mode when Differ mode is none', () => {
    const api = loadYomux('', ['1']);
    const entry = {name: 'report.md', kind: 'file', mtime: 2_000};
    const dateText = tree => tree.querySelector('.file-tree-row[data-path="/repo/report.md"]')?.querySelector('.file-tree-date')?.textContent || '';
    const render = (options = {}) => {
      const tree = new TestElement('finder-date-mode-tree');
      tree.setAttribute('role', 'tree');
      tree.classList.add('file-explorer-tree-panel');
      api.renderTreeChildrenForTest(tree, '/repo', [entry], 0, [], options);
      return tree;
    };
    api.setFileExplorerViewSettingForTest('finder', 'treeDateMode', 'relative');
    api.setFileExplorerViewSettingForTest('differ', 'treeDateMode', 'none');
    assert.match(dateText(render()), /ago$/, 'Finder rows default to the Finder date mode instead of leaking Differ none');
    assert.equal(dateText(render({differMode: true})), '', 'Differ rows keep their independent none mode');
    api.setFileExplorerViewSettingForTest('finder', 'treeDateMode', 'date');
    assert.equal(dateText(render()), api.sessionFileTimeText(entry.mtime), 'Finder Date mode renders an absolute timestamp with Differ still none');
    api.setFileExplorerViewSettingForTest('finder', 'treeDateMode', 'none');
    api.setFileExplorerViewSettingForTest('differ', 'treeDateMode', 'relative');
    assert.equal(dateText(render()), '', 'Finder none remains independent from Differ Ago');
    assert.match(dateText(render({differMode: true})), /ago$/, 'Differ Ago renders through the differMode-aware fallback');
    const changesSource = fs.readFileSync('static_src/js/yomux/86_changes_10_session_files.js', 'utf8');
    const finderSource = fs.readFileSync('static_src/js/yomux/40_file_explorer_files.js', 'utf8');
    assert.ok(/fileExplorerTreeDateModeForView\(options\.view \|\| \(options\.differMode \? 'differ' : 'finder'\)\)/.test(changesSource), 'date text fallback mirrors the recency path instead of defaulting missing view to Differ');
    assert.ok(/renderTreeChildren\(fileExplorerTree, fileExplorerRoot, entries, 0, \{view: 'finder', deferSessionFilesDiff: true\}\)/.test(finderSource) && /renderTreeChildren\(container, root, entries, 0, \{\s*view: 'finder',[\s\S]*?isCurrent: options\.isCurrent,\s*\}\)/.test(finderSource), 'Finder top-level renders thread their view into shared row rendering');
  });

  test('Finder and Repo Differ compact large line counts through one shared formatter', () => {
    const api = loadYomux();
    const format = counts => api.sessionFileDiffTextForTest(counts).map(part => part.text);
    assert.deepEqual(format({added: 199_999, removed: 4}), ['+199999', '-4'], 'counts below 200K stay exact');
    assert.deepEqual(format({added: 200_000, removed: 333_499}), ['+200K', '-333K'], 'large counts use rounded thousands');
    assert.deepEqual(format({added: 85_098, removed: 249_000}), ['+85K', '-249K'], 'both signs use the unit selected by the larger count');
    assert.deepEqual(format({added: 12_345, removed: 555_000}), ['+12K', '-555K'], 'both sides use thousands when either count needs a unit');
    assert.deepEqual(format({added: 999_500, removed: 0}), ['+1M'], 'rounded thousands roll over to millions even when the other side is zero');
    assert.deepEqual(format({added: 12_345, removed: 1_200_000}), ['+<0.1M', '-1.2M'], 'both sides use millions when either count reaches a million');
    assert.deepEqual(format({added: 999_500, removed: 1_000_000}), ['+1M', '-1M'], 'rounded K values roll over cleanly at one million');
    assert.deepEqual(format({added: 1_200_000, removed: 3_400_000}), ['+1.2M', '-3.4M'], 'million-scale counts use one decimal place');
    const entry = {name: 'large.txt', kind: 'file'};
    const sessionFilesMap = new Map([['/repo/large.txt', {status: 'M', added: 1_200_000, removed: 3_400_000}]]);
    const renderedDiff = options => {
      const tree = new TestElement('line-count-tree');
      tree.setAttribute('role', 'tree');
      tree.classList.add('file-explorer-tree-panel');
      api.renderTreeChildrenForTest(tree, '/repo', [entry], 0, [], {...options, sessionFilesMap});
      return tree.querySelector('.file-tree-row[data-path="/repo/large.txt"]')
        ?.querySelector(':scope > .file-tree-diff')?.innerHTML || '';
    };
    const expected = '<span class="changes-diff-add">+1.2M</span> <span class="changes-diff-remove">-3.4M</span>';
    assert.equal(renderedDiff({view: 'finder'}), expected, 'Finder rows render compact large counts');
    assert.equal(renderedDiff({view: 'differ', differMode: true}), expected, 'Repo Differ rows render the same compact large counts');
  });

  test('pane tabs and YO!info share mixed agent-window status precedence', () => {
    const api = loadYomux();
    const activitySource = fs.readFileSync('static_src/js/yomux/35_agent_window_activity.js', 'utf8');
    const popoverSource = fs.readFileSync('static_src/js/yomux/60_popovers_tabs.js', 'utf8');
    const terminalSource = fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8');
    assert.ok(/function agentWindowStatusItemVisualRank\(item\)[\s\S]*agentWindowStatusToneForItem\(item\)[\s\S]*agentWindowActivityVisualRank\(tone\)/.test(activitySource), 'one item-rank owner resolves attention, working, cooldown, and acknowledged precedence for every aggregate surface');
    assert.ok(/function sessionTabLeadingActivityHtml\(session, info, auto, options = \{\}\)[\s\S]*sessionAgentWindowStatusSummary\(session, info, payload\)/.test(popoverSource), 'the parent Tab calls the canonical status summary directly');
    assert.equal(/function sessionStatusAgentWindow(?:Summary)?ForTab/.test(popoverSource + activitySource), false, 'no Tab-specific status wrapper remains between consumers and the canonical model');
    assert.ok(/function infoRecordAgentActivityItem\(record\)[\s\S]*agentWindowActivityIconForStatusItem\(agent, record\.aiKind, record\.tabSession/.test(terminalSource), 'YO!info builds each candidate through the canonical item classifier');
    assert.ok(/function infoTabGroupStatusRecord\(group = \{\}\)[\s\S]*agentWindowStatusItemVisualRank\(item\)/.test(terminalSource), 'YO!info group selection uses the canonical item-rank owner');
    const session = 'status-rank-check';
    const stoppedAt = Math.floor(Date.now() / 1000) - 2;
    api.setAutoApproveStateForTest(session, {agent_windows: [
      {kind: 'claude', state: 'idle', window_index: 0, window_label: '0:claude', working_stopped_ts: stoppedAt},
      {kind: 'codex', state: 'working', window_index: 1, window_label: '1:codex'},
    ]});
    const tabStatus = api.sessionAgentWindowStatusSummaryForTest(session, {panes: [
      {window: '0', process_label: 'claude', window_active: true, active: true},
      {window: '1', process_label: 'codex', window_active: false, active: true},
    ]});
    const infoStatus = api.infoTabGroupStatusRecordForTest({dimension: 'tab', records: [
      {tabSession: session, aiKey: '0:claude', aiLabel: '0:claude', aiKind: 'claude', aiState: 'idle', aiWindow: '0', aiWindowIndex: '0', aiWorkingStoppedTs: stoppedAt},
      {tabSession: session, aiKey: '1:codex', aiLabel: '1:codex', aiKind: 'codex', aiState: 'working', aiWindow: '1', aiWindowIndex: '1'},
    ]});
    assert.equal(tabStatus.item?.state, 'working', 'the parent Tab chooses a working child ahead of a cooldown child');
    assert.equal(infoStatus.item?.state, 'working', 'YO!info chooses the same working child through the shared item-rank owner');
  });

  test('OpenCode status keeps blocked and unavailable states visible across shared surfaces', () => {
    const api = loadYomux('', ['open']);
    const sourceInfo = {
      panes: [{window: '0', window_index: '0', target: '%open', process_label: 'opencode', command: 'opencode', window_active: true, active: true}],
      agents: [{kind: 'opencode', pane_target: '%open', window_index: 0}],
    };
    api.setTranscriptInfoForTest('open', sourceInfo);
    api.setAutoApproveStateForTest('open', {agent_windows: [{kind: 'opencode', pane_target: '%open', window_index: 0, state: 'blocked', screen_text: 'Permission required'}]});
    api.setTmuxSignalStateForTest({ok: true, windows: [{session: 'open', window_index: '0', active: true, panes: [{target: '%open', pane_id: '%open', window_index: '0', active: true}]}]});
    const blockedBar = api.tmuxWindowButtonHtmlForTest({
      session: 'open', visibleName: '0:opencode', numberLabel: '0', agentKey: 'opencode',
      agentStatus: {kind: 'opencode', pane_target: '%open', window_index: 0, state: 'blocked', screen_text: 'Permission required'},
    });
    assert.match(blockedBar, /status-indicator--blocked/);
    assert.match(api.sessionPopoverHtml('open', sourceInfo, 'opencode', false), /status-indicator--blocked/);

    api.setAutoApproveStateForTest('open', {screen: {key: 'working'}, agent_windows: []});
    const unavailableRows = api.sessionAgentWindowStatusPayloadsForTest('open', sourceInfo);
    assert.equal(unavailableRows[0]?.state, 'unavailable', 'an OpenCode identity without canonical status is explicitly unavailable');
    assert.equal(api.sessionState('open', sourceInfo).key, 'unavailable', 'unavailable OpenCode status reaches the session state owner');
    assert.match(api.tmuxWindowButtonHtmlForTest({
      session: 'open', visibleName: '0:opencode', numberLabel: '0', agentKey: 'opencode',
      agentStatus: {kind: 'opencode', pane_target: '%open', window_index: 0, state: 'unavailable'},
    }), /status-indicator--blocked/);
  });

  test('YO!info resolves a working window by its exact pane target', () => {
    const api = loadYomux('', ['yo7220']);
    const info = {
      panes: [
        {window: '1', window_index: 1, target: '%idle', process_label: 'opencode', command: 'opencode', window_active: false, active: true},
        {window: '1', window_index: 1, target: '%working', process_label: 'opencode', command: 'opencode', window_active: true, active: true},
      ],
      agents: [
        {kind: 'opencode', pane_target: '%idle', window_index: 1},
        {kind: 'opencode', pane_target: '%working', window_index: 1},
      ],
    };
    api.setTranscriptInfoForTest('yo7220', info);
    api.setAutoApproveStateForTest('yo7220', {agent_windows: [
      {kind: 'opencode', pane_target: '%idle', window_index: 1, state: 'idle'},
      {kind: 'opencode', pane_target: '%working', window_index: 1, state: 'working'},
    ]});
    const record = {
      tabKey: 'yo7220', tabLabel: 'yo7220', tabSession: 'yo7220',
      aiKey: '1:opencode:%working', aiLabel: '1:opencode', aiKind: 'opencode',
      aiWindow: '1', aiWindowIndex: '1', aiPaneTarget: '%working', aiState: 'working',
    };
    const html = api.infoRecordHtmlForTest(record);
    assert.match(html, /info-tree-ai-window-token[\s\S]*data-info-open-ai-window="1"[\s\S]*status-indicator--working/, 'YO!info keeps the exact working pane green instead of selecting the idle sibling');
  });

  test('YO!info does not guess between ambiguous same-window agents', () => {
    const api = loadYomux('', ['yo7220']);
    const info = {
      panes: [
        {window: '1', window_index: 1, target: '%idle', process_label: 'opencode', command: 'opencode'},
        {window: '1', window_index: 1, target: '%working', process_label: 'opencode', command: 'opencode'},
      ],
      agents: [
        {kind: 'opencode', pane_target: '%idle', window_index: 1},
        {kind: 'opencode', pane_target: '%working', window_index: 1},
      ],
    };
    api.setTranscriptInfoForTest('yo7220', info);
    api.setAutoApproveStateForTest('yo7220', {agent_windows: [
      {kind: 'opencode', pane_target: '%idle', window_index: 1, state: 'idle'},
      {kind: 'opencode', pane_target: '%working', window_index: 1, state: 'working'},
    ]});
    const record = {
      tabKey: 'yo7220', tabLabel: 'yo7220', tabSession: 'yo7220',
      aiKey: '1:opencode', aiLabel: '1:opencode', aiKind: 'opencode', aiWindow: '1', aiWindowIndex: '1',
      aiPaneTarget: '%unknown', aiState: 'working',
    };
    const html = api.infoRecordHtmlForTest(record);
    assert.equal(/data-info-open-ai-window="1"[\s\S]*status-indicator--working/.test(html), false, 'YO!info omits an unverified status rather than borrowing a same-window status');
  });

  test('OpenCode statusd rows render the regular session-tab working marker', () => {
    const api = loadYomux('', ['zephyrus-experiment', 'yo7220']);
    const cases = [
      {
        session: 'zephyrus-experiment',
        windowIndex: 0,
        info: {
          panes: [{window: '0', window_index: 0, target: '%4', pane_id: '%4', process_label: 'opencode', command: 'opencode', window_active: true, active: true}],
          agents: [{kind: 'opencode', window_index: 0, pane_target: '%4', current: true, window_active: true}],
        },
        rows: [{kind: 'opencode', window_index: 0, pane_target: '%4', current: true, window_active: true, state: 'working'}],
      },
      {
        session: 'yo7220',
        windowIndex: 1,
        info: {
          panes: [
            {window: '0', window_index: 0, target: '%0', pane_id: '%0', process_label: 'bash', command: 'bash', window_active: false, active: true},
            {window: '1', window_index: 1, target: '%1', pane_id: '%1', process_label: 'opencode', command: 'opencode', window_active: true, active: true},
          ],
          agents: [{kind: 'opencode', window_index: 1, pane_target: '%1', current: true, window_active: true}],
        },
        rows: [
          {kind: 'opencode', window_index: 0, pane_target: '%0', current: false, window_active: false, state: 'idle'},
          {kind: 'opencode', window_index: 1, pane_target: '%1', current: true, window_active: true, state: 'working'},
        ],
      },
      {
        session: 'yo7220',
        windowIndex: 1,
        info: {
          panes: [
            {window: '0', window_index: 0, target: '%0', pane_id: '%0', process_label: 'bash', command: 'bash', window_active: true, active: true},
            {window: '1', window_index: 1, target: '%1', pane_id: '%1', process_label: 'opencode', command: 'opencode', window_active: false, active: true},
          ],
          agents: [{kind: 'opencode', window_index: 1, pane_target: '%1', current: false, window_active: false}],
        },
        rows: [{kind: 'opencode', window_index: 1, pane_target: '%1', current: false, window_active: false, state: 'working'}],
      },
    ];
    for (const {session, windowIndex, info, rows} of cases) {
      api.setTranscriptInfoForTest(session, info);
      api.applyAutoApprovePayloadForTest({
        session_order: ['zephyrus-experiment', 'yo7220'],
        sessions: {[session]: {agent_windows: rows}},
      });
      const summary = api.sessionAgentWindowStatusSummaryForTest(session, info, api.autoApproveStateForTest(session));
      assert.equal(summary.agent?.kind, 'opencode', `${session} keeps the OpenCode summary owner`);
      assert.equal(summary.agent?.window_index, windowIndex, `${session} selects the working OpenCode window`);
      assert.equal(summary.item?.state, 'working', `${session} preserves the working state`);
      const tab = api.tmuxPaneTabHtml(session, info, null, false);
      const marker = tab.match(/<span class="session-tab-leading-activity">([\s\S]*?)<\/span><span class="session-button-prefix">/)?.[1] || '';
      assert.match(marker, /session-agent-activity-marker[\s\S]*status-indicator--working/, `${session} regular session tab renders the green working marker`);
      assert.equal(marker.includes('session-agent-activity-marker--placeholder'), false, `${session} does not fall back to the empty marker`);
    }
  });


  test('file popover copy uses the shared delegated path action', () => {
    const api = loadYomux('', ['1']);
    const path = '/repo/app/common.py';
    const normalRows = api.filePopoverRows(path, {kind: 'text', size: 42}).join('');
    assert.equal((normalRows.match(/popover-copy-value/g) || []).length, 1);
    assert.ok(normalRows.includes('data-copy-path="/repo/app/common.py"'), 'file popover path copy uses the shared delegated copy attr');
    assert.equal(normalRows.includes('data-copy-popover-path'), false, 'file popover path copy no longer emits the dead popover-only copy attr');
    assert.equal(normalRows.includes('popover-subtitle'), false);
    assert.ok(normalRows.includes('file editor'));
    assert.equal(normalRows.includes('status'), false);
    const dirtyRows = api.filePopoverRows(path, {kind: 'text', dirty: true}).join('');
    assert.ok(dirtyRows.includes('status'));
    assert.ok(dirtyRows.includes('modified'));
  });

  test('directory signatures detect stable and changed file entries', () => {
    const api = loadYomux('', ['1']);
    const signature = api.directoryEntriesSignature([
      {name: 'b.txt', kind: 'file', size: 2, mtime: 20},
      {name: 'a.txt', kind: 'file', size: 1, mtime: 10},
    ]);
    assert.equal(signature, api.directoryEntriesSignature([
      {name: 'a.txt', kind: 'file', size: 1, mtime: 10},
      {name: 'b.txt', kind: 'file', size: 2, mtime: 20},
    ]));
    assert.notEqual(signature, api.directoryEntriesSignature([
      {name: 'a.txt', kind: 'file', size: 1, mtime: 11},
      {name: 'b.txt', kind: 'file', size: 2, mtime: 20},
    ]));
    assert.equal(api.fileEntryChanged({mtime: 10, size: 1}, {mtime: 10, size: 1}), false);
    assert.equal(api.fileEntryChanged({mtime: 10, size: 1}, {mtime: 11, size: 1}), true);
    assert.equal(api.fileEntryChanged({mtime: 1780806618930051800, size: 1}, {mtime_ns: 1780806618930051885, size: 1}), false);
    assert.equal(api.fileEntryChanged({mtime: 1780806618930051800, size: 1}, {mtime_ns: 1780806618950051800, size: 1}), true);
    assert.equal(api.fileEntryChanged({mtime: 10, size: 1}, {mtime: 10, size: 2}), true);
  });

  test('filesystem cache invalidation preserves rename baselines', () => {
    const directoryCacheSource = [
      'static_src/js/yomux/00_bootstrap_state.js',
      'static_src/js/yomux/40_file_explorer_files.js',
      'static_src/js/yomux/45_file_explorer_actions.js',
    ].map(path => fs.readFileSync(path, 'utf8')).join('\n');
    assert.ok(directoryCacheSource.includes('const fileExplorerDirectoryRecords = new Map()'));
    assert.equal(directoryCacheSource.includes('fileExplorerDirectorySignatures'), false);
    assert.equal(directoryCacheSource.includes('fileExplorerKnownEntryNames'), false);
    const api = loadYomux('', ['1']);
    const root = '/home/test/project';
    const initial = [{name: 'a.txt', kind: 'file', size: 1, mtime: 10}];
    const changed = [...initial, {name: 'b.txt', kind: 'file', size: 2, mtime: 20}];
    api.markNewDirectoryEntriesForTest(root, initial);
    api.recordDirectorySignatureForTest(root, initial);
    assert.deepStrictEqual(canonical(api.fileExplorerDirectoryRecordForTest(root)), {
      signature: api.directoryEntriesSignature(initial),
      knownEntryNames: ['a.txt'],
    });
    api.invalidateFileExplorerFsCachesForTest();
    assert.deepStrictEqual(canonical(api.fileExplorerDirectoryRecordForTest(root)), {
      knownEntryNames: ['a.txt'],
    }, 'broad filesystem invalidation clears refresh signatures but preserves the prior-name baseline');
    api.recordDirectorySignatureForTest(root, changed);
    api.markNewDirectoryEntriesForTest(root, changed);
    assert.equal(api.fileExplorerEntryIsNewForTest('/home/test/project/b.txt'), true);
    assert.deepStrictEqual(canonical(api.fileExplorerDirectoryRecordForTest(root)), {
      signature: api.directoryEntriesSignature(changed),
      knownEntryNames: ['a.txt', 'b.txt'],
    });
    api.invalidateFileExplorerRootsForTest(['/home/test/project']);
    assert.equal(api.fileExplorerDirectoryRecordForTest(root), null);
    assert.equal(api.fileExplorerEntryIsNewForTest('/home/test/project/b.txt'), false);
  });

  test('file tabs share missing and structured error state', () => {
    const api = loadYomux('', ['1']);
    const imagePath = '/home/test/a.png';
    const viewerItem = api.registerImageViewerLayoutItem(imagePath);
    assert.equal(viewerItem, api.imageViewerItemFor(imagePath));
    assert.deepStrictEqual(canonical(api.openFileEditorItems()), [viewerItem]);
    assert.deepStrictEqual(canonical(api.filePanelItemsForPath(imagePath)), [viewerItem]);
    assert.equal(api.fileItemPath(viewerItem), imagePath);
    const fileItem = api.registerFileEditorLayoutItem(imagePath);
    assert.equal(fileItem, api.fileEditorItemFor(imagePath));
    assert.deepStrictEqual(canonical(api.openFileEditorItems()), [viewerItem, fileItem]);
    assert.deepStrictEqual(canonical(api.filePanelItemsForPath(imagePath)), [viewerItem, fileItem]);
    assert.equal(api.imageOpenUsesSharedViewer(), true);
    assert.equal(api.imageOpenUsesSharedViewer({forceNewTab: true}), false);
    assert.equal(api.imageOpenUsesSharedViewer({targetSlot: 'left'}), false);

    api.setOpenFileStateForTest(imagePath, {kind: 'error', dirty: false, externalMissing: true, error: 'file deleted or moved on disk'});
    assert.equal(api.openFileIsMissing(imagePath), true);
    const missingHtml = api.fileEditorPaneTabHtml(fileItem);
    assert.ok(missingHtml.includes('file-tab-missing-badge'), 'missing file tabs show a badge');
    assert.ok(missingHtml.includes('a.png'), 'missing file tabs still show the basename');
    const networkErrorStatus = api.openFileStatus({kind: 'text', externalError: 'network down'});
    assert.equal(networkErrorStatus.message, `${api.t('dialog.unableLoadDisk')}: network down`, 'file-state errors use the shared localized disk-load message');
    assert.equal(networkErrorStatus.message.includes('deleted'), false, 'network/list refresh errors are not reported as deletion');
    assert.equal(
      api.fileInspectionErrorMessageForTest({payload: {error: 'outside allowed root'}, status: 403}, '/home/test/yolomux.dev3/examples/03-mixed.md'),
      'outside allowed root',
      'file inspection resolves the structured backend reason through the shared user-message parent',
    );
    assert.equal(api.openFileStatus({kind: 'text', externalError: 'outside allowed root'}).message.includes('outside allowed root'), true);
    api.i18nSetCatalogForTest('fs-message-test', {'fs.error.outsideRoot': 'LOCALIZED outside {path}'});
    api.setActiveLocaleForTest('fs-message-test');
    assert.equal(api.fileInspectionErrorMessageForTest({
      payload: {
        error: 'raw English outside-root diagnostic',
        user_message: {key: 'fs.error.outsideRoot', params: {path: '/repo/file.txt'}},
      },
      status: 403,
    }, '/repo/file.txt'), 'LOCALIZED outside /repo/file.txt', 'file inspection prefers the shared structured user-message descriptor over raw backend diagnostics');
  });

  test('file context menu capabilities follow kind and role', () => {
    const api = loadYomux('', ['1']);
    const state = api.fileContextMenuState({kind: 'file'}, ['/repo/app/a.txt'], ['a.txt']);
    assert.equal(state.copyRelativeDisabled, false);
    assert.equal(state.openInNewTabDisabled, false, 'text files can open a second editor tab from the shared file context menu');
    assert.equal(state.downloadDisabled, false);
    assert.equal(state.zipDownloadDisabled, true);
    assert.equal(state.renameDisabled, false);
    assert.equal(state.deleteDisabled, false);
    const imageState = api.fileContextMenuState({kind: 'file', name: 'screen.png'}, ['/repo/app/screen.png'], ['screen.png']);
    assert.equal(imageState.openInNewTabDisabled, false);
    const dirState = api.fileContextMenuState({kind: 'dir'}, ['/repo/app'], ['']);
    assert.equal(dirState.downloadDisabled, true, 'folders keep the existing plain Download disabled');
    assert.equal(dirState.zipDownloadDisabled, false, 'single folder rows can zip and download');
    const multiDirState = api.fileContextMenuState({kind: 'dir'}, ['/repo/app', '/repo/other'], ['', '']);
    assert.equal(multiDirState.zipDownloadDisabled, true, 'multi-select folders do not offer one ambiguous zip download');

    api.setFileExplorerIndexedDirsForTest(['/repo']);
    assert.equal(api.t('contextmenu.disallowIndex'), 'Exclude from index');
    assert.equal(api.t('contextmenu.allowIndex'), 'Include in index');
    let indexState = api.fileContextMenuState({kind: 'dir'}, ['/repo/app'], ['app']);
    assert.equal(indexState.indexAction.mode, 'exclude', 'a folder covered by an indexed root can be excluded directly');
    assert.equal(indexState.indexAction.labelKey, 'contextmenu.disallowIndex');
    api.setFileExplorerIndexExcludePathsForTest(['/repo/app']);
    indexState = api.fileContextMenuState({kind: 'dir'}, ['/repo/app'], ['app']);
    assert.equal(indexState.indexAction.mode, 'include', 'an explicitly excluded folder can be included again');
    assert.equal(api.fileContextMenuState({kind: 'dir'}, ['/repo/app/nested'], ['nested']).indexAction, null, 'a child cannot override its excluded ancestor');
    api.setFileExplorerIndexExcludePathsForTest([]);
    assert.equal(api.fileContextMenuState({kind: 'dir'}, ['/repo'], ['']).indexAction.mode, 'unindex', 'the indexed root retains its remove-index action');
    assert.equal(api.fileContextMenuState({kind: 'dir'}, ['/outside'], ['']).indexAction.mode, 'index', 'an unrelated folder can become an indexed root');
    assert.equal(api.fileContextMenuState({kind: 'file'}, ['/repo/app.py'], ['app.py']).indexAction.mode, 'exclude', 'a file covered by an indexed root can be excluded directly');
    assert.equal(api.fileContextMenuState({kind: 'file'}, ['/outside.py'], ['outside.py']).indexAction, null, 'an unrelated file cannot become an index root');

    const readonlyApi = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'readonly');
    const readonlyState = readonlyApi.fileContextMenuState({kind: 'file'}, ['/repo/app/a.txt'], ['a.txt']);
    // General file reads still require admin access. Repo Diff exposes its separate, read-only routes.
    assert.equal(readonlyState.downloadDisabled, true, 'readonly cannot download (server forbids /api/fs/raw)');
    const readonlyImage = readonlyApi.fileContextMenuState({kind: 'file', name: 'screen.png'}, ['/repo/app/screen.png'], ['screen.png']);
    assert.equal(readonlyImage.openInNewTabDisabled, true, 'readonly cannot open a file in a tab (server forbids the read)');
    const readonlyDir = readonlyApi.fileContextMenuState({kind: 'dir'}, ['/repo/app'], ['']);
    assert.equal(readonlyDir.zipDownloadDisabled, true, 'readonly cannot zip a folder (server forbids filesystem downloads)');
    assert.equal(readonlyState.renameDisabled, true);
    assert.equal(readonlyState.deleteDisabled, true);
    const actionSource = fs.readFileSync('static_src/js/yomux/45_file_explorer_actions.js', 'utf8');
    assert.ok(actionSource.includes("if (entry?.kind === 'dir')") && actionSource.includes("t('contextmenu.zipDownload')"), 'Zip & download is appended from the folder branch through the shared locale key');
    assert.ok(actionSource.includes('applyFileExplorerIndexContextAction(fullPath, menuState.indexAction)'), 'Finder right-click routes index, unindex, exclude, and include through one context action');
  });

  test('transcript paths render through the delegated copy contract', () => {
    const api = loadYomux('', ['1']);
    const html = api.transcriptPathRowHtml('/tmp/yolomux/session.jsonl');
    assert.ok(html.includes('/tmp/yolomux/session.jsonl'));
    assert.ok(html.includes('data-copy-path'));
    assert.equal(api.transcriptPathRowHtml('').includes('no transcript path'), true);
  });

  test('editor wrap and file URLs preserve paths and versions', () => {
    const api = loadYomux('', ['1']);
    assert.equal(api.editorWrapValue(false), 'off');
    assert.equal(api.editorWrapValue(true), 'soft');
    assert.equal(api.rawFileUrl('/repo/app/a b.txt', {v: 7}), '/api/fs/raw?path=%2Frepo%2Fapp%2Fa%20b.txt&v=7');
    const mediaVersion = api.rawFileMediaVersion({mtime: 7, mtime_ns: 7000000001, size: 1234, fileIdentity: 'id:1:2'});
    assert.equal(api.rawFileUrl('/repo/app/image.png', {v: mediaVersion}), `/api/fs/raw?path=%2Frepo%2Fapp%2Fimage.png&v=${encodeURIComponent(mediaVersion)}`);
    assert.equal(api.fileEditorImageVersionForTest({mtime: 7, size: 1234}), '["","7",1234]');
    assert.notEqual(
      api.rawFileMediaVersion({mtime_ns: 7, size: 1234, fileIdentity: 'id:1:2'}),
      api.rawFileMediaVersion({mtime_ns: 7, size: 1234, fileIdentity: 'id:1:3'}),
      'atomic inode replacement changes the retained raw-media identity even inside one timestamp tick',
    );
    assert.notEqual(
      api.rawFileMediaVersion({mtime_ns: 7, size: 1234, fileIdentity: 'id:1:2'}),
      api.rawFileMediaVersion({mtime_ns: 7, size: 1235, fileIdentity: 'id:1:2'}),
      'same-tick size changes invalidate retained raw media',
    );
    assert.equal(api.rawFileDownloadUrl('/repo/app/a b.txt'), '/api/fs/raw?path=%2Frepo%2Fapp%2Fa%20b.txt&download=1');
    assert.equal(api.zipFileDownloadUrl('/repo/app/a b'), '/api/batch/zip?path=%2Frepo%2Fapp%2Fa%20b');
    assert.equal(api.downloadFilenameFromContentDisposition('attachment; filename="calvin.20261225-120001.zip"', 'fallback.zip'), 'calvin.20261225-120001.zip');
    assert.equal(api.downloadFilenameFromContentDisposition("attachment; filename*=UTF-8''calvin%20space.zip", 'fallback.zip'), 'calvin space.zip');
    assert.deepStrictEqual({...api.markdownPreviewImageTarget('.uploads/pasted image.png', '/repo/docs/note.md')}, {
      src: '/api/fs/raw?path=%2Frepo%2Fdocs%2F.uploads%2Fpasted%20image.png',
      path: '/repo/docs/.uploads/pasted image.png',
      external: false,
    }, 'Markdown preview resolves editor-pasted relative .uploads images beside the Markdown file');
  });

  test('terminal wheel deltas normalize mouse and touchpad input', () => {
    const api = loadYomux('', ['1']);
    const pixelWheel = api.terminalWheelSignedLines({deltaY: 105, deltaMode: 0}, 40);
    assert.ok(pixelWheel > 2.5 && pixelWheel < 3.5, 'mouse-like pixel wheel remains about three lines');
    const touchpadTick = api.terminalWheelSignedLines({deltaY: 4, deltaMode: 0}, 40);
    assert.ok(touchpadTick > 0 && touchpadTick < 0.2, 'small touchpad pixel deltas accumulate as fractions');
    assert.equal(api.terminalWheelEventIsDiscrete({deltaY: 100, deltaMode: 0, wheelDeltaY: -120}), true, 'a one-notch pixel wheel has 120-unit legacy granularity');
    assert.equal(api.terminalWheelEventIsDiscrete({deltaY: 300, deltaMode: 0, wheelDeltaY: -360}), true, 'a multi-notch pixel wheel retains 120-unit legacy granularity');
    assert.equal(api.terminalWheelEventIsDiscrete({deltaY: 4, deltaMode: 0, wheelDeltaY: -4.8}), false, 'a small arbitrary legacy delta stays a continuous gesture');
    assert.equal(api.terminalWheelEventIsDiscrete({deltaY: 37, deltaMode: 0, wheelDeltaY: -44.4}), false, 'a larger arbitrary legacy delta stays a continuous gesture');
    assert.equal(api.terminalWheelEventIsDiscrete({deltaY: 1, deltaMode: 1}), true, 'line-mode wheel input is discrete');
    assert.equal(api.terminalWheelSignedLines({deltaY: -3, deltaMode: 1}, 40), -3);
    assert.equal(api.terminalWheelSignedLines({deltaY: 1, deltaMode: 2}, 40), 12);
    assert.equal(api.terminalWheelSignedLines({deltaY: 999, deltaMode: 0}, 40), 12);
    assert.equal(api.terminalWheelSignedLines({deltaY: 4, deltaMode: 0, ctrlKey: true}, 40), 0);
    assert.equal(api.terminalWheelSignedLines({deltaY: 4, deltaMode: 0, shiftKey: true}, 40), 34);
  });

  test('terminal touch selection uses the public xterm select API and extends through the scroll owner', () => {
    const coreSource = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const scrollSource = fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8');
    assert.ok(/function terminalTouchWordSelectionAtClientPoint\(term, container, clientX, clientY\)[\s\S]*terminalPositionFromClientPoint[\s\S]*buffer\?\.active\?\.getLine[\s\S]*term\.select\(start, row, end - start\)[\s\S]*text: selected/.test(coreSource), 'a long press uses the vendored public xterm select(column,row,length) API to select one whitespace-bounded word');
    assert.ok(/function terminalExtendTouchSelection\(term, selection, container, clientX, clientY\)[\s\S]*terminalPositionFromClientPoint[\s\S]*term\.select\(start\.column, start\.row, length\)/.test(coreSource), 'post-long-press movement extends that same xterm selection from the captured word anchor');
    assert.ok(/function installTerminalContextMenu[\s\S]*touchContextMenuSyntheticEvents\.has\(event\)[\s\S]*terminalTouchWordSelectionAtClientPoint[\s\S]*event\.yomuxTerminalTouchSelection[\s\S]*showTerminalContextMenu\(session, term, event\.clientX, event\.clientY, \{container, reference: terminalPointReference\(event\), presetSelection: touchSelection\?\.text/.test(coreSource), 'only the existing synthetic long-press contextmenu selects a terminal word and passes its captured text and URL reference to the existing menu owner');
    assert.ok(/container\.addEventListener\('touchmove',[\s\S]*state\.touchSelection[\s\S]*terminalExtendTouchSelection[\s\S]*container\.addEventListener\('contextmenu',[\s\S]*event\.yomuxTerminalTouchSelection[\s\S]*touchState\.claimed = true/.test(scrollSource), 'the existing touch-scroll owner claims and extends a selected long press instead of opening focus or scrolling');
  });

  test('terminal touch gestures claim only vertical pans and preserve scroll direction', () => {
    const api = loadYomux('', ['1']);
    assert.equal(api.terminalTouchGestureDecision(3, 6), 'pending', 'small movement remains a tap candidate');
    assert.equal(api.terminalTouchGestureDecision(2, 12), 'vertical', 'a vertical pan claims terminal scrolling');
    assert.equal(api.terminalTouchGestureDecision(12, 2), 'horizontal', 'a horizontal pan is rejected');
    assert.equal(api.terminalTouchGestureDecision(12, 12), 'horizontal', 'an ambiguous diagonal does not steal the gesture');
    assert.equal(api.terminalTouchSignedRows(24, 12), -2, 'finger down routes to scroll-up');
    assert.equal(api.terminalTouchSignedRows(-6, 12), 0.5, 'fractional rows survive for accumulation');
    assert.equal(api.terminalTouchSignedRows(20, 0), 0, 'missing terminal geometry cannot invent scroll rows');
    const source = fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8');
    assert.ok(/terminalTouchSyntheticMouseSuppressMs = 350[\s\S]*function enableTerminalScroll[\s\S]*const armSyntheticMouseSuppression[\s\S]*decision === 'horizontal'[\s\S]*armSyntheticMouseSuppression\(\)[\s\S]*state\.claimed \|\| cancelled[\s\S]*armSyntheticMouseSuppression\(\)/.test(source) && /const suppressSyntheticMouse = event =>[\s\S]*stopImmediatePropagation[\s\S]*\['mousedown', 'mouseup', 'click'\]/.test(source), 'claimed, horizontal-cancelled, and touch-cancelled gestures share one bounded WebKit synthesized-mouse latch while taps leave it disarmed');
    assert.ok(/for \(const type of \['mousedown', 'mouseup', 'click'\]\)[\s\S]*container\.addEventListener\('click', event =>[\s\S]*document\.activeElement === textarea[\s\S]*focusTerminalFromUserAction\(session\)/.test(source), 'the post-pan latch precedes one click-only iPad focus fallback through xterm\'s existing textarea owner');
  });

  test('alternate-screen touch commands use line-wise arrows for every pan cadence', () => {
    const api = loadYomux('', ['1']);
    assert.deepStrictEqual({...api.terminalTouchAlternateCommand(-2.2)}, {action: 'arrow-up', repeat: 3});
    assert.deepStrictEqual({...api.terminalTouchAlternateCommand(2.2)}, {action: 'arrow-down', repeat: 3});
    assert.equal(api.terminalTouchAlternateCommand(0), null);
    const source = fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8');
    assert.ok(/addEventListener\('touchmove',[\s\S]*\{capture: true, passive: false\}/.test(source), 'claimed touch movement can suppress native focus and page scrolling');
    assert.ok(/routeTerminalScrollLines\(session, term, container, signedLines, \{[\s\S]*source: 'wheel'[\s\S]*discreteWheel: terminalWheelEventIsDiscrete\(event\)/.test(source), 'wheel and touch share one pane-mode router while wheel routing preserves discrete-device metadata');
    assert.ok(/handleTerminalData\(session, data, \{bypassMobileAccessoryModifiers: true\}\)/.test(source), 'alternate-screen touch bytes bypass the accessory modifier latch');
    assert.equal(/page-up|page-down|terminalTouchIsFastFlick/.test(source), false, 'touch panning never replaces line movement with a page jump');
  });

  test('mouse-reporting panes preserve native wheel and page keys while touch uses reports', () => {
    const api = loadYomux('', ['1']);
    const signal = {
      windows: [{
        key: '1:0', session: '1', window_index: '0', active: true,
        panes: [{window_key: '1:0', session: '1', window_index: '0', pane_index: '0', target: '%11', pane_id: '%11', current_command: 'claude', active: true, alternate_on: true, pid: 1234, dead: false}],
      }],
    };
    api.setTmuxSignalStateForTest(signal);
    const wheelEvents = [];
    const wheelNode = {dispatchEvent(event) { wheelEvents.push(event); return true; }};
    const container = {dataset: {terminalPaneTarget: '%11'}, querySelector() { return wheelNode; }};
    api.setTranscriptInfoForTest('1', {agents: [{kind: 'claude', pane_target: '%11'}]});
    const claudeTerm = {rows: 40, modes: {mouseTrackingMode: 'any'}};
    const claudeFrames = [];
    const claudeItem = api.registerTerminalForTest('1', claudeTerm, {readyState: 1, send(frame) { claudeFrames.push(JSON.parse(frame)); }});
    claudeItem.container = container;
    assert.equal(api.terminalHasMouseTracking(claudeTerm), true, 'xterm public mouse mode identifies Claude as wheel-owning');
    assert.equal(api.routeTerminalScrollLinesForTest('1', claudeTerm, container, -3, {source: 'touch'}), true, 'a touch pan on Claude stays on the wheel route');
    assert.deepStrictEqual(wheelEvents, [], 'Claude touch pan bypasses the attached tmux client decoder');
    assert.deepStrictEqual(claudeFrames, [{type: 'application-scroll', pane: '%11', direction: 'up', count: 3, column: 1, row: 1}], 'Claude receives one app-directed report per line');

    const notchEvent = {deltaY: 100, deltaMode: 0, wheelDeltaY: -120};
    const gestureEvent = {deltaY: 4, deltaMode: 0, wheelDeltaY: -4.8};
    wheelEvents.length = 0;
    claudeFrames.length = 0;
    // Claude's wheel goes straight to its pane, like Codex, so a tmux client sized by another
    // browser cannot misplace or swallow the report. Each wheel step sends three reports.
    const claudeReport = direction => ({type: 'application-scroll', pane: '%11', direction, count: 3, column: 1, row: 1});
    assert.equal(api.routeTerminalScrollLinesForTest('1', claudeTerm, container, 4 / 35, {source: 'wheel', discreteWheel: api.terminalWheelEventIsDiscrete(notchEvent)}), true, 'one Claude mouse notch immediately reaches the pane');
    assert.deepStrictEqual(wheelEvents, [], 'the wheel no longer passes through the attached tmux client');
    assert.deepStrictEqual(claudeFrames, [claudeReport('down')]);

    wheelEvents.length = 0;
    claudeFrames.length = 0;
    for (const delta of [4 / 35, 4 / 35, -4 / 35]) {
      assert.equal(api.routeTerminalScrollLinesForTest('1', claudeTerm, container, delta, {source: 'wheel', discreteWheel: api.terminalWheelEventIsDiscrete(gestureEvent)}), true);
    }
    assert.deepStrictEqual(wheelEvents, []);
    assert.deepStrictEqual(claudeFrames, [claudeReport('down'), claudeReport('up')], 'Claude responds immediately to the first movement and to a reversal');

    let pagePrevented = 0;
    claudeFrames.length = 0;
    assert.equal(api.handleTerminalTmuxHistoryNavigationKeydownForTest('1', claudeTerm, {
      type: 'keydown', key: 'PageUp', code: 'PageUp', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
      preventDefault() { pagePrevented += 1; },
    }), false, 'plain Page Up stays with xterm');
    assert.equal(pagePrevented, 0, 'native Page Up is not consumed');
    assert.deepStrictEqual(claudeFrames, [], 'page keys are not rewritten as wheel reports');

    api.setTranscriptInfoForTest('1', {agents: [{kind: 'opencode', pane_target: '%opencode'}]});
    api.setTmuxSignalStateForTest({windows: [{
      key: '1:0', session: '1', window_index: '0', active: true,
      panes: [{window_key: '1:0', session: '1', window_index: '0', pane_index: '0', target: '%opencode', pane_id: '%opencode', current_command: 'opencode', active: true, alternate_on: false}],
    }]});
    const openCodeWheelEvents = [];
    const openCodeContainer = {
      dataset: {terminalPaneTarget: '%opencode'},
      classList: {toggle() {}},
      querySelector() { return {dispatchEvent(event) { openCodeWheelEvents.push(event); return true; }}; },
    };
    const pageFrames = [];
    const openCodeTerm = {rows: 40, modes: {mouseTrackingMode: 'none'}};
    api.registerTerminalForTest('1', openCodeTerm, {readyState: 1, send(frame) { pageFrames.push(JSON.parse(frame)); }}).container = openCodeContainer;
    assert.equal(api.routeTerminalScrollLinesForTest('1', openCodeTerm, openCodeContainer, -3, {source: 'touch'}), true, 'OpenCode touch pan uses native page navigation even when tmux reports normal screen');
    assert.deepStrictEqual(pageFrames.at(-1), {type: 'input', data: '\x1b\x19\x1b\x19\x1b\x19', user_input: false}, 'OpenCode touch pan sends native one-line-up bindings so the prompt/footer stays fixed');
    assert.equal(openCodeWheelEvents.length, 0, 'OpenCode touch pan does not synthesize a wheel that can move the prompt');

    openCodeWheelEvents.length = 0;
    assert.equal(api.routeTerminalScrollLinesForTest('1', openCodeTerm, openCodeContainer, -3, {source: 'wheel'}), true, 'desktop OpenCode wheel uses the internal app route on normal screen');
    assert.deepStrictEqual(openCodeWheelEvents.map(event => [event.type, event.deltaY, event.deltaMode]), [['wheel', -1, 1], ['wheel', -1, 1], ['wheel', -1, 1]], 'desktop OpenCode wheel emits line-accurate internal-app reports');

    for (const alternateOn of [false, true]) {
      for (const mouseTrackingMode of ['none', 'any']) {
        api.setTmuxSignalStateForTest({windows: [{
          key: '1:0', session: '1', window_index: '0', active: true,
          panes: [{target: '%opencode', pane_id: '%opencode', current_command: 'opencode', active: true, alternate_on: alternateOn}],
        }]});
        openCodeTerm.modes.mouseTrackingMode = mouseTrackingMode;
        pageFrames.length = 0;
        openCodeWheelEvents.length = 0;
        for (const [event, direction] of [
          [{key: 'PageUp', code: 'PageUp'}, -1],
          [{key: '', code: '', keyCode: 34, which: 34}, 1],
        ]) {
          let pagePrevented = 0;
          assert.equal(api.handleTerminalTmuxHistoryNavigationKeydownForTest('1', openCodeTerm, {
            type: 'keydown', ...event, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
            preventDefault() { pagePrevented += 1; },
          }), true, `plain OpenCode page event uses the app route with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
          assert.equal(pagePrevented, 1, `plain OpenCode page event is consumed with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
          assert.deepStrictEqual(pageFrames.at(-1), {type: 'input', data: direction < 0 ? '\x1b[5~' : '\x1b[6~', user_input: false}, `plain OpenCode page event uses its native page byte with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
          assert.equal(openCodeWheelEvents.length, 0, `plain OpenCode page event does not synthesize wheel reports with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
          openCodeWheelEvents.length = 0;
        }

        let shiftPrevented = 0;
        assert.equal(api.handleTerminalTmuxHistoryNavigationKeydownForTest('1', openCodeTerm, {
          type: 'keydown', key: 'PageDown', code: 'PageDown', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true,
          preventDefault() { shiftPrevented += 1; },
        }), true, `Shift+OpenCode Page Down keeps the explicit tmux override with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
        assert.equal(shiftPrevented, 1, `Shift+OpenCode Page Down is consumed by the tmux override with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
        assert.equal(openCodeWheelEvents.length, 0, `Shift+OpenCode Page Down does not synthesize app wheel reports with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);

        for (const [action, direction] of [['tmux-scroll-up', -1], ['tmux-scroll-down', 1]]) {
          assert.equal(api.sendTerminalMobileAccessoryInputForTest('1', action), true, `mobile OpenCode ${action} uses the app route with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
          assert.deepStrictEqual(pageFrames.at(-1), {type: 'input', data: direction < 0 ? '\x1b[5~' : '\x1b[6~', user_input: false}, `mobile OpenCode ${action} uses its native page byte with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
          assert.equal(openCodeWheelEvents.length, 0, `mobile OpenCode ${action} does not synthesize wheel reports with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
          openCodeWheelEvents.length = 0;
        }
      }
    }

    assert.equal(api.terminalUsesAppWheelForTest('1', openCodeContainer), true, 'the exact OpenCode pane owns app scrolling independent of screen mode and mouse tracking');
    for (const event of [
      {type: 'keydown', key: 'b', code: 'KeyB', keyCode: 66, ctrlKey: true, altKey: true, metaKey: false, shiftKey: false},
      {type: 'keydown', key: 'f', code: 'KeyF', keyCode: 70, ctrlKey: true, altKey: true, metaKey: false, shiftKey: false},
      {type: 'keydown', key: '', code: '', keyCode: 66, which: 66, ctrlKey: true, altKey: true, metaKey: false, shiftKey: false},
    ]) {
      assert.equal(api.terminalOpenCodeNativeShortcutForTest('1', openCodeContainer, event), true, 'OpenCode preserves its documented Ctrl+Alt navigation binding across browser event shapes');
    }
    assert.equal(api.terminalOpenCodeNativeShortcutForTest('1', openCodeContainer, {type: 'keydown', key: 'b', code: 'KeyB', ctrlKey: true, altKey: true, metaKey: true, shiftKey: false}), false, 'Cmd+Ctrl+Alt does not become an OpenCode native binding');
    assert.equal(api.terminalOpenCodeNativeShortcutForTest('1', {dataset: {}}, {type: 'keydown', key: 'b', code: 'KeyB', ctrlKey: true, altKey: true, metaKey: false, shiftKey: false}), false, 'unknown pane identity does not claim OpenCode native bindings');
    const customKeyHandlers = [];
    const customTerm = {attachCustomKeyEventHandler(handler) { customKeyHandlers.push(handler); }};
    const customContainer = api.testElementForId('terminal-pane-opencode-custom');
    api.setTranscriptInfoForTest('opencode-custom', {agents: [{kind: 'opencode', pane_target: '%custom'}]});
    api.setTerminalContextMenuPaneTargetForTest(customContainer, '%custom');
    api.installTerminalCopyShortcutForTest('opencode-custom', customTerm, customContainer);
    assert.equal(customKeyHandlers.length, 1, 'the terminal installs one xterm custom-key owner');
    assert.equal(customKeyHandlers[0]({type: 'keydown', key: 'f', code: 'KeyF', keyCode: 70, ctrlKey: true, altKey: true, metaKey: false, shiftKey: false}), true, 'exact OpenCode Ctrl+Alt+F is passed through xterm unchanged');
    api.setTerminalContextMenuPaneTargetForTest(customContainer, '%missing');
    assert.equal(customKeyHandlers[0]({type: 'keydown', key: 'f', code: 'KeyF', keyCode: 70, ctrlKey: true, altKey: true, metaKey: false, shiftKey: false}), true, 'unknown pane identity does not claim the OpenCode custom-key passthrough');
    assert.equal(api.terminalUsesAppWheelForTest('1', {dataset: {terminalPaneTarget: '%missing'}}), false, 'unknown pane identity fails closed for app scrolling');
    assert.equal(api.terminalUsesAppWheelForTest('1', {dataset: {}}), false, 'missing pane identity fails closed for app scrolling');

    api.setTranscriptInfoForTest('1', {agents: [{kind: 'codex', pane_target: '%codex'}]});
    const codexContainer = {dataset: {terminalPaneTarget: '%codex'}};
    const codexWheelEvents = [];
    const codexWheelContainer = {
      ...codexContainer,
      querySelector() { return {dispatchEvent(event) { codexWheelEvents.push(event); return true; }}; },
    };
    const codexFrames = [];
    const codexTerm = {rows: 40, modes: {mouseTrackingMode: 'none'}};
    const codexItem = api.registerTerminalForTest('1', codexTerm, {readyState: 1, send(frame) { codexFrames.push(JSON.parse(frame)); }});
    codexItem.container = codexWheelContainer;
    assert.equal(api.terminalUsesAppWheelForTest('1', codexContainer), true, 'Codex has an application scroll owner independent of alternate-screen mode');
    assert.equal(api.terminalOpenCodeNativeShortcutForTest('1', codexContainer, {type: 'keydown', key: 'b', code: 'KeyB', ctrlKey: true, altKey: true, metaKey: false, shiftKey: false}), false, 'Codex does not inherit OpenCode Ctrl+Alt message navigation');
    for (const alternateOn of [false, true]) {
      for (const mouseTrackingMode of ['none', 'any']) {
        api.setTmuxSignalStateForTest({windows: [{
          key: '1:0', session: '1', window_index: '0', active: true,
          panes: [{target: '%codex', pane_id: '%codex', current_command: 'codex', active: true, alternate_on: alternateOn}],
        }]});
        codexTerm.modes.mouseTrackingMode = mouseTrackingMode;
        codexWheelEvents.length = 0;
        codexFrames.length = 0;
        assert.equal(api.routeTerminalScrollLinesForTest('1', codexTerm, codexWheelContainer, -3, {source: 'wheel'}), true, `Codex wheel uses the app route with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
        assert.deepStrictEqual(codexWheelEvents, [], `Codex wheel does not leave scrolling inside xterm with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
        assert.deepStrictEqual(codexFrames, [{type: 'application-scroll', pane: '%codex', direction: 'up', count: 1, column: 1, row: 1}], `Codex receives a slower app-directed wheel input with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);

        codexFrames.length = 0;
        let pagePrevented = 0;
        assert.equal(api.handleTerminalTmuxHistoryNavigationKeydownForTest('1', codexTerm, {
          type: 'keydown', key: 'PageUp', code: 'PageUp', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
          preventDefault() { pagePrevented += 1; },
        }), true, `plain Codex Page Up uses native app paging with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
        assert.equal(pagePrevented, 1, `plain Codex Page Up consumes the browser default with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
        assert.deepStrictEqual(codexFrames, [{type: 'application-scroll', pane: '%codex', direction: 'up', count: 1, column: 1, row: 1, page: true}], `plain Codex Page Up reaches the app as its native key with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);

        assert.equal(codexItem.lastExplicitInputStartedAt, undefined, 'Codex wheel and page keys do not claim typing ownership');
        codexFrames.length = 0;
        assert.equal(api.handleTerminalTmuxHistoryNavigationKeydownForTest('1', codexTerm, {
          type: 'keydown', key: 'PageDown', code: 'PageDown', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true,
          preventDefault() {},
        }), true, `Shift+Codex Page Down forces tmux history with alternate_on=${alternateOn}, mouse=${mouseTrackingMode}`);
      }
    }

    codexTerm.modes.mouseTrackingMode = 'none';
    codexFrames.length = 0;
    assert.equal(api.routeTerminalScrollLinesForTest('1', codexTerm, codexWheelContainer, 0.8, {source: 'wheel'}), true, 'Codex responds to the first small wheel movement');
    assert.deepStrictEqual(codexFrames, [{type: 'application-scroll', pane: '%codex', direction: 'down', count: 1, column: 1, row: 1}]);
    codexFrames.length = 0;
    assert.equal(api.routeTerminalScrollLinesForTest('1', codexTerm, codexWheelContainer, -1, {source: 'wheel', discreteWheel: true}), true, 'Codex accepts the next physical wheel notch');
    assert.deepStrictEqual(codexFrames, [{type: 'application-scroll', pane: '%codex', direction: 'up', count: 1, column: 1, row: 1}], 'each physical Codex wheel notch responds and drops the touchpad remainder');
    codexFrames.length = 0;
    assert.equal(api.routeTerminalScrollLinesForTest('1', codexTerm, codexWheelContainer, -1, {source: 'wheel', discreteWheel: true}), true, 'Codex accepts another physical wheel notch');
    assert.deepStrictEqual(codexFrames, [{type: 'application-scroll', pane: '%codex', direction: 'up', count: 1, column: 1, row: 1}], 'the next physical notch responds independently');

    const smallWheel = {source: 'wheel'};
    codexFrames.length = 0;
    api.routeTerminalScrollLinesForTest('1', codexTerm, codexWheelContainer, -0.1, smallWheel);
    codexItem.socket.readyState = 3;
    assert.equal(api.routeTerminalScrollLinesForTest('1', codexTerm, codexWheelContainer, -0.1, smallWheel), false);
    codexItem.socket.readyState = 1;
    api.routeTerminalScrollLinesForTest('1', codexTerm, codexWheelContainer, -0.1, smallWheel);
    api.setTranscriptInfoForTest('1', {agents: [{kind: 'codex', pane_target: '%next'}]});
    codexWheelContainer.dataset.terminalPaneTarget = '%next';
    api.routeTerminalScrollLinesForTest('1', codexTerm, codexWheelContainer, -0.1, smallWheel);
    assert.deepStrictEqual(codexFrames.map(frame => frame.pane), ['%codex', '%codex', '%next'], 'reconnecting and changing panes start fresh wheel gestures');

    const alias = '__yomux_view_codex-wheel';
    api.setTranscriptInfoForTest('1', {
      agents: [{kind: 'codex', pane_target: '%next'}],
      window_metadata: [{window_index: 0, window_id: '@test-0'}],
    });
    api.storeTabberViewSessionForTest(alias, {sourceSession: '1', windowIndex: 0});
    api.setTmuxSignalStateForTest({windows: [{session: '1', window_id: '@test-0', window_index: '1', panes: [{target: '%next', active: true}]}]});
    const aliasFrames = [];
    api.registerTerminalForTest(alias, codexTerm, {readyState: 1, send(frame) { aliasFrames.push(JSON.parse(frame)); }});
    assert.equal(api.routeTerminalScrollLinesForTest(alias, codexTerm, {}, -0.1, smallWheel), true);
    assert.deepStrictEqual(aliasFrames, [{type: 'application-scroll', pane: '%next', direction: 'up', count: 1, column: 1, row: 1}], 'Codex window views route the first small event to the source pane after renumbering');

    api.setTmuxSignalStateForTest(signal);
    api.setTmuxSignalStateForTest(null);
    api.setTranscriptInfoForTest('1', {
      panes: [{target: '%opencode', pane_id: '%opencode', window: '0', pane: '0', window_active: true, active: true}],
      selected_pane: {target: '%opencode', pane_id: '%opencode', window: '0', pane: '0'},
      agents: [{kind: 'opencode', pane_target: '%opencode'}],
    });
    assert.equal(api.terminalContextMenuPaneTargetForSessionForTest('1'), '%opencode', 'the selected metadata pane preserves OpenCode identity before the first signal snapshot');
    api.setTmuxSignalStateForTest(signal);
    const frames = [];
    const vimTerm = {rows: 40, modes: {mouseTrackingMode: 'none'}};
    api.registerTerminalForTest('1', vimTerm, {readyState: 1, send(frame) { frames.push(JSON.parse(frame)); }});
    assert.equal(api.terminalHasMouseTracking(vimTerm), false, 'a non-reporting alternate app stays on the keyboard fallback');
    assert.equal(api.routeTerminalScrollLinesForTest('1', vimTerm, container, -2, {source: 'touch'}), true, 'a non-reporting alternate touch pan still has a fallback');
    assert.deepStrictEqual(frames, [{type: 'input', data: '\x1b[A\x1b[A', user_input: false}], 'the fallback sends cursor arrows, not tmux-scroll or wheel data');
    let vimPrevented = 0;
    assert.equal(api.handleTerminalTmuxHistoryNavigationKeydownForTest('1', vimTerm, {
      type: 'keydown', key: 'PageUp', code: 'PageUp', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
      preventDefault() { vimPrevented += 1; },
    }), false, 'plain Page Up remains native for a non-reporting alternate app');
    assert.equal(vimPrevented, 0, 'vim keeps its unmodified Page Up key');

    const shellSignal = JSON.parse(JSON.stringify(signal));
    shellSignal.windows[0].panes[0].alternate_on = false;
    shellSignal.windows[0].panes[0].current_command = 'bash';
    api.setTmuxSignalStateForTest(shellSignal);
    const shellItem = api.registerTerminalForTest('1', {rows: 40, modes: {mouseTrackingMode: 'none'}}, {readyState: 1, send() { throw new Error('normal-screen routing must not send terminal input'); }});
    assert.equal(api.routeTerminalScrollLinesForTest('1', shellItem.term, container, 2, {source: 'touch'}), true, 'normal-screen touch pan keeps the tmux route');
    assert.equal(shellItem.pendingScrollLines, 2, 'normal-screen pan accumulates tmux-scroll lines rather than dispatching a wheel or arrow');
  });

  test('alternate-screen terminals keep wheel input in the app', () => {
    // Regression: alt-screen panes (claude/codex/vim) must NOT route the wheel into tmux copy-mode.
    // Their tmux pane has no scrollback, so the wheel has to reach the app instead. The wheel handler
    // gates on sessionPaneIsAlternateScreen.
    const api = loadYomux('', ['1']);
    const altScreenPane = {
      windows: [{
        key: '1:0', session: '1', window_index: '0', active: true,
        panes: [{
          window_key: '1:0', session: '1', window_index: '0', pane_index: '0',
          target: '%11', pane_id: '%11', current_command: 'less',
          active: true, alternate_on: true, pid: 1234, dead: false,
        }],
      }],
    };
    api.setTmuxSignalStateForTest(altScreenPane);
    assert.equal(api.sessionPaneIsAlternateScreen('1'), true, 'a less alternate-screen pane defers the wheel to the app');
    const shellPane = JSON.parse(JSON.stringify(altScreenPane));
    shellPane.windows[0].panes[0].current_command = 'bash';
    shellPane.windows[0].panes[0].alternate_on = false;
    api.setTmuxSignalStateForTest(shellPane);
    assert.equal(api.sessionPaneIsAlternateScreen('1'), false, 'a normal shell pane keeps tmux copy-mode scrollback');
    api.setTmuxSignalStateForTest(null);
    assert.equal(api.sessionPaneIsAlternateScreen('1'), false, 'no signal state means no alt-screen claim');
  });

  test('agent transcript discovery errors do not falsely block sessions', () => {
    const api = loadYomux('', ['1']);
    assert.equal(api.agentErrorIsBlocking('codex transcript not found by process fd or cwd'), false);
    assert.equal(api.agentErrorIsBlocking('missing /home/test/.claude/sessions/123.json'), false);
    assert.equal(api.agentErrorIsBlocking('worker crashed'), true);
    assert.notEqual(api.sessionState('1', {agents: [{kind: 'codex', error: 'codex transcript not found by process fd or cwd'}]}).key, 'blocked');
    assert.notEqual(api.sessionState('1', {agents: [{kind: 'claude', error: 'missing /home/test/.claude/sessions/123.json'}]}).key, 'blocked');
    assert.equal(api.sessionState('1', {agents: [{kind: 'codex', error: 'worker crashed'}]}).key, 'blocked');
  });

  test('approval screen state raises session attention', () => {
    const api = loadYomux('', ['1']);
    api.setAutoApproveStateForTest('1', {
      enabled: false,
      prompt: {visible: false},
      screen: {key: 'approval', text: 'Do you want to proceed?'},
    });
    const state = api.sessionState('1', {agents: [{kind: 'codex'}], panes: []});
    assert.equal(state.key, 'needs-approval', 'roster screen approval state lights attention even when prompt.visible is absent');
    assert.equal(state.reason, 'Do you want to proceed?');
  });

  test('tmux signals classify working attention done and exited states', () => {
    const api = loadYomux('', ['1']);
    api.setDocumentTitleNowForTest(200000);
    api.setTmuxSignalStateForTest({
      windows: [{
        key: '1:0',
        session: '1',
        window_index: '0',
        activity_ts: 199,
        bell_flag: false,
        silence_flag: false,
        panes: [{
          window_key: '1:0',
          session: '1',
          window_index: '0',
          pane_index: '0',
          target: '%11',
          pane_id: '%11',
          current_command: 'codex',
          alternate_on: true,
          pid: 1234,
          dead: false,
        }],
      }],
    });
    assert.equal(api.sessionState('1', {agents: [], panes: []}).key, 'working', 'tmux command + pid/alternate screen marks an agent running');
    api.setTmuxSignalStateForTest({
      windows: [{
        key: '1:0',
        session: '1',
        window_index: '0',
        activity_ts: 10,
        bell_flag: false,
        silence_flag: true,
        panes: [{
          window_key: '1:0',
          session: '1',
          window_index: '0',
          pane_index: '0',
          target: '%11',
          pane_id: '%11',
          current_command: 'codex',
          alternate_on: true,
          pid: 1234,
          dead: false,
        }],
      }],
    });
    const silent = api.sessionState('1', {agents: [], panes: []});
    assert.equal(silent.key, 'done', 'tmux silence alert marks a quiet live agent done');
    assert.equal(api.sessionStateHtml(silent), '', 'tmux silence done state does not render the removed done tab badge');
    api.setTmuxSignalStateForTest({
      windows: [{
        key: '1:0',
        session: '1',
        window_index: '0',
        activity_ts: 10,
        bell_flag: true,
        silence_flag: false,
        panes: [{
          window_key: '1:0',
          session: '1',
          window_index: '0',
          pane_index: '0',
          target: '%11',
          pane_id: '%11',
          current_command: 'codex',
          alternate_on: false,
          pid: 0,
          dead: true,
          dead_status: 2,
        }],
      }],
    });
    assert.equal(api.sessionState('1', {agents: [], panes: []}).key, 'needs-input', 'tmux bell alert has attention priority');
    api.setTmuxSignalStateForTest({
      windows: [{
        key: '1:0',
        session: '1',
        window_index: '0',
        activity_ts: 10,
        bell_flag: false,
        silence_flag: false,
        panes: [{
          window_key: '1:0',
          session: '1',
          window_index: '0',
          pane_index: '0',
          target: '%11',
          pane_id: '%11',
          current_command: 'node',
          title: '[ . ] Action Required | yolomux.dev8001',
          alternate_on: false,
          pid: 0,
          dead: false,
        }],
      }],
    });
    const actionRequired = api.sessionState('1', {agents: [], panes: []});
    assert.equal(actionRequired.key, 'needs-input', 'Codex action-required pane title marks the session as needing input');
    assert.equal(actionRequired.reason, 'tmux agent action required');
    api.setTmuxSignalStateForTest({
      windows: [{
        key: '1:0',
        session: '1',
        window_index: '0',
        activity_ts: 10,
        bell_flag: false,
        silence_flag: false,
        panes: [{
          window_key: '1:0',
          session: '1',
          window_index: '0',
          pane_index: '0',
          target: '%11',
          pane_id: '%11',
          current_command: 'codex',
          alternate_on: false,
          pid: 0,
          dead: true,
          dead_status: 2,
        }],
      }],
    });
    const exited = api.sessionState('1', {agents: [], panes: []});
    assert.equal(exited.key, 'done', 'dead tmux agent pane marks the session done');
    assert.equal(exited.reason, 'agent exited (status 2)');
    assert.equal(api.sessionStateHtml(exited), '', 'dead-agent done state does not render the removed done tab badge');
  });

  test('terminal disconnection reasons localize consistently', () => {
    const api = loadYomux('', ['1']);
    const zhHant = JSON.parse(fs.readFileSync('static/locales/zh-Hant.json', 'utf8'));
    api.i18nSetCatalogForTest('zh-Hant', zhHant);
    api.setActiveLocaleForTest('zh-Hant');
    api.registerTerminalForTest('1', {}, {readyState: 3});
    assert.equal(api.sessionState('1').reason, zhHant['state.reason.terminalConnectionClosed'], 'disconnected terminal reason is localized');
    api.registerTerminalForTest('1', {}, {readyState: 1});
    api.setAutoApproveStateForTest('1', {screen: {key: 'disconnected', text: 'failed to capture pane'}});
    assert.equal(api.sessionState('1', {}).reason, zhHant['state.reason.terminalScreenUnavailable'], 'backend capture failure maps to the localized disconnected fallback');
  });

  test('background and inactive tab lists follow active layout state', () => {
    const api = loadYomux('', ['1', '2', '3']);
    const slots = api.emptyLayoutSlots();
    slots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 50);
    slots.left = api.paneStateWithTabs(['1', '__info__'], '1');
    slots.slot1 = api.paneStateWithTabs(['2'], '2');
    api.rememberFileExplorerOpenIntentForTest(false);
    api.setLayoutSlotsForTest(slots);

    assert.equal(api.itemIsBackgroundPaneTab('__info__'), true);
    assert.equal(api.itemIsBackgroundPaneTab('1'), false);
    assert.deepStrictEqual(canonical(api.backgroundTabItems()), ['__info__']);
    assert.deepStrictEqual(canonical(api.inactiveTabItems()), ['__yoagent__', '__chat__', '__finder__', '__differ__', '__tabber__', '__search_history__', '__prefs__', '__share__', '__debug__', '3']);
  });

  test('new file editors reuse the existing editor pane', () => {
    const api = loadYomux('', ['1']);
    const firstEditor = api.registerFileEditorLayoutItem('/repo/app/one.md');
    const slots = api.emptyLayoutSlots();
    slots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 50);
    slots.left = api.paneStateWithTabs([firstEditor], firstEditor);
    slots.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(slots);
    assert.equal(api.slotForNewFileEditorTab(), 'left');
  });

  test('relative paths stay scoped to their containing directory', () => {
    const api = loadYomux('', ['1']);
    assert.equal(api.pathRelativeToDirectory('/repo/app/file.txt', '/repo/app'), 'file.txt');
    assert.equal(api.pathRelativeToDirectory('/repo/app/src/file.txt', '/repo/app'), 'src/file.txt');
    assert.equal(api.pathRelativeToDirectory('/repo/app', '/repo/app'), '.');
    assert.equal(api.pathRelativeToDirectory('/repo/app/file.txt', '/'), 'repo/app/file.txt');
    assert.equal(api.pathRelativeToDirectory('/other/file.txt', '/repo/app'), '/other/file.txt');
  });

  test('new split percentages preserve Finder and content proportions', () => {
    const api = loadYomux('', ['1']);
    assert.equal(api.splitPercentForNewItem('1', 'left'), 50);
    assert.equal(api.splitPercentForNewItem('1', 'right'), 50);
    assert.equal(api.splitPercentForNewItem('file:/repo/app/TODO.md', 'left'), 50);
    assert.equal(api.splitPercentForNewItem('file:/repo/app/TODO.md', 'right'), 50);
    assert.equal(api.splitPercentForNewItem('file:/repo/app/TODO.md', 'right', 42), 42);
    assert.equal(api.splitPercentForNewItem(api.finderItemId, 'left'), 50);
    assert.equal(api.splitPercentForNewItem(api.finderItemId, 'right'), 50);
    assert.equal(api.splitPercentForNewItem(api.differItemId, 'left'), 50);
    assert.equal(api.splitPercentForNewItem(api.tabberItemId, 'right'), 50);
  });

  test('tmux window records and bars share status metadata', () => {
    const api = loadYomux('', ['1']);
    const windowPanes = tmuxWindowPanesFixture();
    assert.deepStrictEqual(canonical(api.tmuxWindowRecords(windowPanes).map(item => ({
      indexText: item.indexText,
      buttonNameLabel: item.buttonNameLabel,
      nameLabel: item.nameLabel,
      numberLabel: item.numberLabel,
      indexedButtonLabel: item.indexedButtonLabel,
      indexedNameLabel: item.indexedNameLabel,
      processLabel: item.processLabel,
      pid: item.pid,
      active: item.active,
    }))), [
      {indexText: '1', buttonNameLabel: 'bash', nameLabel: 'bash (pid=111)', numberLabel: '1', indexedButtonLabel: '1:bash', indexedNameLabel: '1:bash (pid=111)', processLabel: 'bash (pid=111)', pid: 111, active: false},
      {indexText: '2', buttonNameLabel: 'codex(2)', nameLabel: 'codex(2) (pid=222)', numberLabel: '2', indexedButtonLabel: '2:codex', indexedNameLabel: '2:codex (pid=222)', processLabel: 'codex (pid=222)', pid: 222, active: false},
      {indexText: '3', buttonNameLabel: 'codex(3)', nameLabel: 'codex(3) (pid=3333)', numberLabel: '3', indexedButtonLabel: '3:codex', indexedNameLabel: '3:codex (pid=3333)', processLabel: 'codex (pid=3333)', pid: 3333, active: true},
    ], 'P5: tmux sub-window records sort by index and disambiguate duplicate names with the window index');
    const duplicateBashRecords = api.tmuxWindowRecords([
      {window: '2', window_name: 'bash', pid: 202},
      {window: '3', window_name: 'bash', pid: 303},
      {window: '4', window_name: 'bash', pid: 404},
    ]);
    assert.deepStrictEqual(canonical(duplicateBashRecords.map(item => item.indexedButtonLabel)), ['2:bash', '3:bash', '4:bash'], 'indexed window labels do not repeat the index suffix');
    assert.deepStrictEqual(canonical(duplicateBashRecords.map(item => item.buttonNameLabel)), ['bash(2)', 'bash(3)', 'bash(4)'], 'name-only labels keep the duplicate-name disambiguation suffix');
    const windowBarHtml = api.tmuxWindowBarHtml('1', {panes: windowPanes});
    assert.ok(windowBarHtml.includes('data-tmux-window-label-mode="names"'), 'P5: normal window bars prefer names');
    assert.ok(windowBarHtml.includes('data-window-index="1"'), 'P5: window bar button targets window 1');
    assert.ok(windowBarHtml.includes('data-window-index="2"'), 'P5: window bar button targets window 2');
    assert.ok(/class="tab tmux-window-button active"[^>]*data-window-index="3"[^>]*aria-pressed="true"/.test(windowBarHtml), 'P5: active tmux sub-window button is highlighted and pressed');
    assert.ok(windowBarHtml.includes('<span class="tmux-window-name-label"><span class="tmux-window-name-text">1:bash</span></span>'), 'tmux sub-window buttons show index:name without pid');
    assert.ok(/agent-icon codex[\s\S]*tmux-window-name-text">2:codex</.test(windowBarHtml), 'AI tmux sub-window buttons lead their stable labels with the matching agent icon');
    const opencodeHtml = api.agentIcon('opencode');
    assert.ok(opencodeHtml.includes('agent-icon opencode') && opencodeHtml.includes('<svg'), 'OpenCode uses a real peer icon instead of a text abbreviation');
    assert.ok(opencodeHtml.includes('cx="9" cy="12"') && opencodeHtml.includes('M20 7.5'), 'OpenCode icon renders crossed O and C strokes');
    const opencodeSpec = api.agentClientSpec('opencode');
    assert.deepStrictEqual({...opencodeSpec, urlContinuationLayouts: [...opencodeSpec.urlContinuationLayouts]}, {label: 'OpenCode', visible: true, nativeContextMenu: true, restart: false, managedChat: false, autoApprove: false, promptTransport: false, jsonlTranscript: false, urlContinuationLayouts: ['xterm-soft-wrap', 'hanging-indent', 'repeated-gutter', 'quote-gutter']}, 'OpenCode is represented by the shared visible-client capability owner');
    assert.equal(api.visibleAgentClient('opencode'), 'opencode', 'visible-client selection accepts OpenCode through the shared capability owner');
    assert.equal(windowBarHtml.includes('(pid='), false, 'tmux sub-window button labels do not show process pids');
    assert.equal(windowBarHtml.includes('3:node'), false, 'DOIT.53 P2: process-aware agent labels beat raw tmux sub-window names like node');
    assert.equal(windowBarHtml.includes('data-window-agent'), false, 'tmux sub-window buttons no longer carry per-agent color tags');
    const nowSeconds = Date.now() / 1000;
    api.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'codex', state: 'working', window_index: 3, last_active_ts: nowSeconds, window_label: '3:codex'},
      {kind: 'codex', state: 'idle', window_index: 2, last_active_ts: nowSeconds - 120, idle_since: nowSeconds - 120, window_label: '2:codex'},
    ]});
    const visibleAgentTones = canonical(api.agentWindowVisibleTonesForTest());
    assert.deepStrictEqual(visibleAgentTones, ['working', 'attention', 'blocked', 'unavailable', 'cooldown'], 'one ordered definition owns every visible agent status tone');
    assert.deepStrictEqual(canonical(api.agentWindowAggregateTonesForTest()), ['attention', 'blocked', 'unavailable', 'cooldown', 'working'], 'aggregate status tones keep their one severity-ordered owner');
    for (const tone of visibleAgentTones) {
      const item = {state: tone, icon: '●', pulseActive: true};
      assert.equal(api.agentWindowVisibleToneForTest(tone), true, `${tone} belongs to the shared visible-tone set`);
      assert.equal(api.agentWindowStatusToneForItemForTest(item), tone, `${tone} reaches the shared item classifier`);
      assert.ok(api.agentWindowActivityToneWrapperClassForTest(tone).endsWith(`--${tone}`), `${tone} reaches the shared wrapper classifier`);
      const renderedTone = tone === 'unavailable' ? 'blocked' : tone;
      assert.ok(api.agentWindowStatusDotHtmlForTest(item).includes(`status-indicator--${renderedTone}`), `${tone} reaches the shared status-dot renderer`);
      assert.ok(api.agentWindowActivityStyleAttributeForTest(tone, item, {subwindowGlyphPulse: true}).startsWith(' style='), `${tone} reaches the shared animation-style renderer`);
    }
    assert.equal(api.agentWindowVisibleToneForTest('active'), false, 'active is not silently added to the visible status-tone set');
    assert.equal(api.agentWindowStatusToneForItemForTest({state: 'unavailable', icon: '?'}), 'unavailable', 'unavailable reaches the shared status classifier');
    assert.equal(api.agentWindowStatusItemVisualRankForTest({state: 'unavailable', icon: '?'}), 0, 'unavailable is ranked as red attention rather than settled idle');
    assert.ok(api.agentWindowStatusDotHtmlForTest({state: 'unavailable', icon: '?'}).includes('status-indicator--unavailable'), 'unavailable renders with the red unavailable tone');
    assert.equal(api.agentWindowStatusToneForItemForTest({state: 'active', icon: '●'}), '', 'non-status tones are rejected by the item classifier');
    assert.equal(api.agentWindowStatusDotHtmlForTest({state: 'active', icon: '●'}), '', 'non-status tones are rejected by the status-dot renderer');
    const acknowledgingToneItem = {state: 'working', icon: '●', pulseActive: false, acknowledging: true};
    assert.equal(api.agentWindowStatusToneForItemForTest(acknowledgingToneItem), 'acknowledged', 'acknowledgement remains an overlay outside the shared visible-tone set');
    assert.ok(/status-indicator--acknowledged[^"']*status-indicator--working|status-indicator--working[^"']*status-indicator--acknowledged/.test(api.agentWindowStatusDotHtmlForTest(acknowledgingToneItem)), 'acknowledgement retains the original visible-tone shape through the shared renderer');
    const subwindowStatusHtml = api.agentWindowActivityIconHtmlForStatusForTest({kind: 'codex', state: 'working', window_index: 3}, 'codex', '1');
    assert.ok(subwindowStatusHtml.includes('agent-window-activity--subwindow'), 'the live sub-window renderer marks its wrapper once for every surface');
    const parentStatusHtml = api.agentWindowActivityIconHtmlForStatusForTest({kind: 'codex', state: 'working', window_index: 3}, 'codex', '1', {statusOnly: true, subwindowGlyphPulse: false});
    assert.equal(parentStatusHtml.includes('agent-window-activity--subwindow'), false, 'aggregate parent balls do not inherit sub-window play/stop/pause geometry');
    const sampleSubwindowStatusHtml = api.agentWindowActivityIconHtmlForStatusForTest({kind: 'codex', state: 'working', window_index: 3}, 'codex', '1', {statusOnly: true, subwindowGlyphPulse: true});
    assert.ok(sampleSubwindowStatusHtml.includes('agent-window-activity--subwindow'), 'status-only sub-window samples opt into the same renderer-owned geometry class');
    const sharedToneSample = canonical(api.agentWindowStatusSampleItemForTest('attention', {pulse: true, label: 'Attention'}));
    assert.equal(sharedToneSample.state, 'attention', 'the shared sample adapter uses the live tone classifier');
    assert.equal(sharedToneSample.pulseActive, true, 'the shared sample adapter carries pulse state into the live renderer');
    assert.equal(sharedToneSample.label, 'Attention', 'the shared sample adapter carries its accessible label');
    const sharedSubwindowDot = api.agentWindowStatusDotHtmlForToneForTest('working', {surface: 'subwindow', pulse: true, label: 'Working'});
    assert.ok(sharedSubwindowDot.includes('agent-window-status-dot--subwindow-pulse'), 'the shared tone adapter emits live sub-window pulse modifiers');
    assert.ok(sharedSubwindowDot.includes('role="img"') && sharedSubwindowDot.includes('aria-label="Working"'), 'the shared tone adapter preserves accessible sample labels');
    const topbarToneHtml = api.topbarActivityCountBallHtmlForTest(2, 'attention', 'topbar-activity-ask');
    assert.ok(topbarToneHtml.includes(api.agentWindowStatusDotHtmlForToneForTest('attention', {surface: 'topbar', pulse: false})), 'topbar count balls contain the exact shared live-renderer markup');
    assert.ok(api.keyboardLegendStatusSampleForTest('cooldown', '●', {glyph: true}).includes('agent-window-activity--subwindow'), 'keyboard status-mark samples use the renderer-owned sub-window surface class');
    const preferencesToneHtml = api.preferencesStatusPulseExampleHtmlForTest();
    assert.ok(preferencesToneHtml.includes('aria-label="Status pulse"') && preferencesToneHtml.includes('aria-label="ASK"') && !preferencesToneHtml.includes('aria-label="Acknowledged status"'), 'Preferences status samples use the shared labels, naming the waiting state ASK');
    assert.equal(api.agentWindowActivityIconForTest('codex', 'working', 0).icon, '●', 'working AI windows use the shared working icon');
    assert.equal(api.agentWindowActivityIconForTest('claude', 'idle', 60), null, 'idle AI windows show the agent glyph only, not a black/hollow dot');
    assert.equal(api.agentWindowActivityIconForTest('claude', 'idle', 10), null, 'recent idle AI windows do not show an idle icon yet');
    assert.equal(api.agentWindowActivityIconForTest('shell', 'working', 300), null, 'non-AI windows do not show working or idle icons');
    const transitionKey = '1:3:codex';
    api.setWorkflowTransitionGlowSecondsForTest(60);
    const freshWorking = api.agentWindowActivityIconForTest('codex', 'working', 0, {transitionKey, nowSeconds: 1000, scheduleRefresh: false});
    assert.equal(freshWorking.state, 'working', 'working transition state is recorded');
    assert.equal(freshWorking.pulseActive, true, 'a newly visible working ball glows during the workflow transition glow duration');
    assert.equal(freshWorking.transitionPulseActive, true, 'a newly visible working ball pulses during the workflow transition glow duration');
    const staleWorking = api.agentWindowActivityIconForTest('codex', 'working', 0, {transitionKey, nowSeconds: 1065, scheduleRefresh: false});
    assert.equal(staleWorking.pulseActive, true, 'working/play keeps glowing while the agent is still working');
    assert.equal(staleWorking.transitionPulseActive, true, 'working/play keeps pulsing while the agent is still working');
    const alwaysPulsingGreenHtml = api.agentWindowActivityIconHtmlForStatusForTest({kind: 'codex', state: 'working', window_index: 8, window_label: '8:codex'}, 'codex', '1');
    assert.ok(/status-indicator--working[^"]*agent-window-status-dot--transition-glow|agent-window-status-dot--transition-glow[^"]*status-indicator--working/.test(alwaysPulsingGreenHtml), 'green working status uses the independent transition-pulse class even when broad status animation is disabled');
    const greenToAskKey = '1:8:green-to-ask';
    assert.equal(api.agentWindowActivityIconForTest('codex', 'working', 0, {transitionKey: greenToAskKey, nowSeconds: 2000, scheduleRefresh: false}).pulseActive, true, 'green work starts in the continuously pulsing state');
    const greenToAsk = api.agentWindowActivityIconForTest('codex', 'approval', 0, {transitionKey: greenToAskKey, attention_key: 'green-to-ask-attention', attention_acknowledged: false, nowSeconds: 2001, scheduleRefresh: false});
    assert.equal(greenToAsk.state, 'attention', 'working can transition directly to the red ASK state');
    assert.equal(greenToAsk.pulseActive, true, 'green-to-red ASK starts the configured opacity pulse');
    assert.equal(greenToAsk.transitionPulseActive, true, 'green-to-red ASK uses the shared transition pulse class');
    const settledGreenToAsk = api.agentWindowActivityIconForTest('codex', 'approval', 0, {transitionKey: greenToAskKey, attention_key: 'green-to-ask-attention', attention_acknowledged: false, nowSeconds: 2065, scheduleRefresh: false});
    assert.equal(settledGreenToAsk.state, 'attention', 'red ASK remains present after the configured pulse period');
    assert.equal(settledGreenToAsk.pulseActive, false, 'red ASK becomes steady when its configured pulse period ends');
    const acknowledgedGreenToAsk = api.agentWindowActivityIconForTest('codex', 'approval', 0, {transitionKey: greenToAskKey, attention_key: 'green-to-ask-attention', attention_acknowledged: true, nowSeconds: 2066, scheduleRefresh: false});
    assert.equal(acknowledgedGreenToAsk.acknowledged, true, 'explicit acknowledgement removes the red ASK marker after its acknowledgement delay');
    const unconfirmedStopped = api.agentWindowActivityIconForTest('codex', 'idle', 0, {transitionKey, nowSeconds: 1005, scheduleRefresh: false});
    assert.equal(unconfirmedStopped, null, 'an idle sample without the server-confirmed stop timestamp remains quiet');
    const freshStopped = api.agentWindowActivityIconForTest('codex', 'idle', 0, {transitionKey, working_stopped_ts: 1005, nowSeconds: 1005, scheduleRefresh: false});
    assert.equal(freshStopped.state, 'cooldown', 'a server-confirmed stopped window shows yellow');
    assert.equal(freshStopped.pulseActive, true, 'a fresh stopped marker glows during the configured glow window');
    assert.equal(freshStopped.transitionPulseActive, true, 'a green-to-yellow transition pulses during the workflow transition glow duration');
    assert.equal(api.agentWindowActivityIconForTest('codex', 'idle', 20, {transitionKey, working_stopped_ts: 1005, nowSeconds: 1020, scheduleRefresh: false}).state, 'cooldown', 'the stopped marker stays yellow during the dedicated cooldown instead of using file-recency timing');
    const staleStopped = api.agentWindowActivityIconForTest('codex', 'idle', 0, {transitionKey, working_stopped_ts: 1005, nowSeconds: 1065, scheduleRefresh: false});
    assert.equal(staleStopped.state, 'cooldown', 'after the glow duration the stopped marker stays yellow until acknowledgement');
    assert.equal(staleStopped.pulseActive, false, 'after the glow duration the stopped marker becomes static');
    assert.equal(staleStopped.transitionPulseActive, false, 'after the workflow transition glow duration the yellow transition pulse stops');
    api.setWorkflowTransitionGlowSecondsForTest(0);
    const stickyTransitionKey = '1:4::codex';
    assert.equal(api.agentWindowActivityIconForTest('codex', 'working', 0, {transitionKey: stickyTransitionKey, nowSeconds: 3000, scheduleRefresh: false}).state, 'working', 'working clears an earlier yellow acknowledgement');
    const noGlowStopped = api.agentWindowActivityIconForTest('codex', 'idle', 0, {transitionKey: stickyTransitionKey, working_stopped_ts: 3005, nowSeconds: 3005, scheduleRefresh: false});
    assert.equal(noGlowStopped.state, 'cooldown', '0-second glow duration keeps the stopped marker visible instead of disabling it');
    assert.equal(noGlowStopped.pulseActive, false, '0-second glow duration renders the stopped marker static from the start');
    assert.equal(noGlowStopped.transitionPulseActive, false, '0-second workflow transition glow duration keeps the yellow marker static from the start');
    assert.equal(api.agentWindowActivityIconForTest('codex', 'idle', 0, {transitionKey: stickyTransitionKey, working_stopped_ts: 3005, nowSeconds: 9999, scheduleRefresh: false}).state, 'cooldown', '0-second glow duration stays visible forever until acknowledgement');
    assert.equal(api.acknowledgeAgentWindowStoppedTransitionForTest(stickyTransitionKey, null, {refresh: false}), true, 'acknowledging the matching stopped window clears the sticky yellow notification');
    const acknowledgedStopped = api.agentWindowActivityIconForTest('codex', 'idle', 0, {transitionKey: stickyTransitionKey, working_stopped_ts: 3005, nowSeconds: 10000, scheduleRefresh: false});
    assert.equal(acknowledgedStopped.state, 'cooldown', 'acknowledgement retains the transition state only to suppress it until re-armed');
    assert.equal(acknowledgedStopped.acknowledged, true, 'acknowledged sticky yellow markers retain acknowledgement state for lifecycle re-arming');
    assert.equal(acknowledgedStopped.pulseActive, false, 'acknowledged sticky yellow markers do not keep glowing');
    assert.equal(acknowledgedStopped.transitionPulseActive, false, 'acknowledged sticky yellow markers do not keep transition-pulsing');
    assert.equal(api.agentWindowActivityIconForTest('codex', 'working', 0, {transitionKey: stickyTransitionKey, nowSeconds: 10010, scheduleRefresh: false}).state, 'working', 'a later working run re-arms the sticky yellow notification');
    assert.equal(api.agentWindowActivityIconForTest('codex', 'idle', 0, {transitionKey: stickyTransitionKey, working_stopped_ts: 10012, nowSeconds: 10012, scheduleRefresh: false}).state, 'cooldown', 'a later server-confirmed stopped run shows yellow again after the earlier acknowledgement');
    api.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'codex', state: 'idle', window_index: 7, window_label: '7:codex', working_stopped_ts: 4000},
    ]});
    assert.equal(api.acknowledgeAgentWindowActivityForTest('1', 7, {refresh: false}), true, 'clicking the matching tmux sub-window acknowledges its sticky yellow marker');
    const acknowledgedWindowStopped = api.agentWindowActivityIconForTest('codex', 'idle', 0, {session: '1', window_index: 7, working_stopped_ts: 4000, nowSeconds: 4500, scheduleRefresh: false});
    assert.equal(acknowledgedWindowStopped.state, 'cooldown', 'the acknowledged tmux sub-window retains its stopped transition identity');
    assert.equal(acknowledgedWindowStopped.acknowledging, true, 'the acknowledged tmux sub-window immediately enters the shared gray acknowledgement interval');
    const acknowledgingWindowHtml = api.agentWindowActivityIconHtmlForStatusForTest({kind: 'codex', state: 'idle', window_index: 7, working_stopped_ts: 4000}, 'codex', '1');
    assert.ok(acknowledgingWindowHtml.includes('agent-window-status-dot--acknowledging') && acknowledgingWindowHtml.includes('status-indicator--acknowledged'), 'the shared renderer turns a newly acknowledged pause glyph gray instead of removing it immediately');
    const acknowledgementSurvivesWindowSwitch = api.agentWindowActivityIconForTest('codex', 'working', 0, {session: '1', window_index: 7, pane_target: '1:7.0', nowSeconds: 4500, scheduleRefresh: false});
    assert.equal(acknowledgementSurvivesWindowSwitch.acknowledging, true, 'switching the acknowledged window to its active working capture keeps the gray marker visible for the full interval');
    assert.equal(acknowledgementSurvivesWindowSwitch.state, 'cooldown', 'the gray marker retains the acknowledged pause shape instead of changing to a green play');
    const acknowledgingRecord = canonical(api.agentWindowActivityRecordForTest('1:7::codex'));
    assert.equal(acknowledgingRecord.activity.stoppedAt, 4000, 'the shared record retains the stopped transition while its acknowledgement visual is active');
    assert.equal(acknowledgingRecord.acknowledgedStoppedAt, 4000, 'the same record owns the matching stopped acknowledgement generation');
    assert.equal(acknowledgingRecord.acknowledgementVisual.durationMs, 1550, 'the same record owns the gray acknowledgement lifetime');
    assert.equal(api.agentWindowAcknowledgementVisualActiveForTest('1:7::codex', Date.now() + 1000), true, 'the gray acknowledgement interval remains active before the configured 1550ms pulse period ends');
    const visualAcknowledgementKey = acknowledgingRecord.acknowledgementVisual.acknowledgementKey;
    api.clearSessionAttentionAcknowledgementRecordsForTest('1');
    api.setAttentionAcknowledgementPendingForTest(visualAcknowledgementKey);
    assert.equal(api.agentWindowAcknowledgementVisualActiveForTest('1:7::codex', Date.now() + 1600), false, 'the gray acknowledgement interval expires after the configured status-ball pulse period');
    assert.ok(Number.isFinite(api.attentionAcknowledgementRecordForTest(visualAcknowledgementKey)?.recordedAt), 'synchronous visual expiry durably records the same pending acknowledgement generation');
    const retiredAcknowledgementRecord = canonical(api.agentWindowActivityRecordForTest('1:7::codex'));
    assert.equal(retiredAcknowledgementRecord.acknowledgementVisual, null, 'retiring the gray visual clears only its field on the shared record');
    assert.equal(retiredAcknowledgementRecord.activity.stoppedAt, 4000, 'retiring the gray visual does not erase the matching activity generation');

    const mixedApi = loadYomux('', ['1']);
    const mixedSession = '1';
    const mixedStoppedAt = Math.floor(Date.now() / 1000) - 2;
    mixedApi.setTranscriptInfoForTest(mixedSession, {panes: [
      {window: '0', process_label: 'claude', window_active: false, active: true},
      {window: '1', process_label: 'codex', window_active: true, active: true},
    ]});
    mixedApi.setAutoApproveStateForTest(mixedSession, {agent_windows: [
      {kind: 'claude', state: 'idle', window_index: 0, window_label: '0:claude', working_stopped_ts: mixedStoppedAt},
      {kind: 'codex', state: 'working', window_index: 1, window_label: '1:codex'},
    ]});
    assert.equal(mixedApi.acknowledgeTerminalAttentionFromUserActionForTest(mixedSession, null, {refresh: false, delayMs: 0}), true, 'clicking a parent session tab acknowledges its stopped child even while another tmux window is active');
    const mixedStopped = mixedApi.agentWindowActivityIconForTest('claude', 'idle', 0, {session: mixedSession, window_index: 0, working_stopped_ts: mixedStoppedAt, nowSeconds: mixedStoppedAt + 2, scheduleRefresh: false});
    const mixedWorking = mixedApi.agentWindowActivityIconForTest('codex', 'working', 0, {session: mixedSession, window_index: 1, nowSeconds: mixedStoppedAt + 2, scheduleRefresh: false});
    assert.equal(mixedStopped.acknowledging, true, 'parent-tab acknowledgement turns the yellow stopped child gray');
    assert.equal(mixedWorking.state, 'working', 'parent-tab acknowledgement does not alter the active working child');
    assert.equal(mixedApi.sessionAgentWindowStatusSummaryForTest(mixedSession).item?.acknowledging, true, 'the parent session marker inherits the stopped child gray acknowledgement state');
    assert.equal(mixedApi.acknowledgeTerminalAttentionFromUserActionForTest(mixedSession, 1, {refresh: false, delayMs: 0}), false, 'a direct click on the active working child does not acknowledge a different stopped window');

    let nextActivityTimer = 1;
    const scheduledActivityTimers = [];
    const clearedActivityTimers = [];
    const timerApi = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, ms) {
        const timer = nextActivityTimer++;
        scheduledActivityTimers.push({timer, callback, ms});
        return timer;
      },
      clearTimeout(timer) { clearedActivityTimers.push(timer); },
    });
    scheduledActivityTimers.length = 0;
    clearedActivityTimers.length = 0;
    timerApi.setWorkflowTransitionGlowSecondsForTest(60);
    const timerTransitionKey = 'timer-record-owner';
    const timerNowSeconds = Date.now() / 1000;
    timerApi.agentWindowActivityIconForTest('codex', 'working', 0, {transitionKey: timerTransitionKey, nowSeconds: timerNowSeconds});
    const firstTransitionTimer = scheduledActivityTimers.at(-1).timer;
    timerApi.agentWindowActivityIconForTest('codex', 'idle', 0, {transitionKey: timerTransitionKey, working_stopped_ts: timerNowSeconds + 1, nowSeconds: timerNowSeconds + 1});
    const scheduledRecord = canonical(timerApi.agentWindowActivityRecordForTest(timerTransitionKey));
    assert.equal(scheduledRecord.activity.visualTone, 'cooldown', 'the shared record advances the activity generation from working to cooldown');
    assert.ok(scheduledRecord.stoppedRefreshUntilMs > Date.now() && scheduledRecord.transitionPulseRefreshUntilMs > Date.now(), 'both refresh schedules live on the same transition record');
    assert.ok(clearedActivityTimers.includes(firstTransitionTimer), 'replacing a transition generation cancels its stale pulse timer');
    assert.equal(timerApi.acknowledgeAgentWindowStoppedTransitionForTest(timerTransitionKey, null, {refresh: false}), true, 'the timer-backed cooldown generation remains acknowledgeable');
    const clearedRecord = canonical(timerApi.agentWindowActivityRecordForTest(timerTransitionKey));
    assert.equal(clearedRecord.acknowledgedStoppedAt, clearedRecord.activity.stoppedAt, 'acknowledgement is stored beside the exact stopped activity generation');
    assert.equal(clearedRecord.stoppedRefreshUntilMs, 0, 'acknowledgement clears the stopped refresh field');
    assert.equal(clearedRecord.transitionPulseRefreshUntilMs, 0, 'acknowledgement clears the transition pulse field');
    api.setWorkflowTransitionGlowSecondsForTest(60);
    const freshAttention = api.agentWindowActivityIconForTest('codex', 'needs-input', 0, {transitionKey, nowSeconds: 1061, scheduleRefresh: false});
    assert.equal(freshAttention.state, 'attention', 'needs-input outranks cooldown and stays on the persistent red attention state');
    assert.equal(freshAttention.pulseActive, false, 'a yellow-to-red change keeps the red marker static instead of restarting the transition pulse');
    assert.equal(freshAttention.transitionPulseActive, false, 'only green/idle-to-red transitions start the configured opacity pulse');
    const idleToAttention = api.agentWindowActivityIconForTest('codex', 'needs-input', 0, {transitionKey: 'idle-to-red', nowSeconds: 1061, scheduleRefresh: false});
    assert.equal(idleToAttention.pulseActive, true, 'an idle-to-red transition starts the configured opacity pulse');
    assert.equal(idleToAttention.transitionPulseActive, true, 'an idle-to-red transition uses the shared transition pulse class');
    const staleAttention = api.agentWindowActivityIconForTest('codex', 'needs-input', 0, {transitionKey, nowSeconds: 1125, scheduleRefresh: false});
    assert.equal(staleAttention.state, 'attention', 'red attention stays visible after its glow duration');
    assert.equal(staleAttention.pulseActive, false, 'red attention becomes static after its glow duration');
    const acknowledgedAttention = api.agentWindowActivityIconForTest('codex', 'needs-input', 0, {transitionKey: 'ack-red', attention_key: 'ack-red-key', attention_acknowledged: true, nowSeconds: 2000, scheduleRefresh: false});
    assert.equal(acknowledgedAttention.state, 'attention', 'acknowledged red attention retains its transition identity for lifecycle re-arming');
    assert.equal(acknowledgedAttention.acknowledged, true, 'acknowledged red attention is hidden by the shared renderer');
    assert.equal(acknowledgedAttention.pulseActive, false, 'acknowledged red attention does not keep glowing');
    assert.equal(acknowledgedAttention.transitionPulseActive, false, 'acknowledged red attention does not transition-pulse');
    const acknowledgedCodexHtml = api.agentWindowActivityIconHtmlForStatusForTest({kind: 'codex', state: 'needs-input', attention_key: 'ack-red-key', attention_acknowledged: true}, 'codex', '1');
    assert.ok(acknowledgedCodexHtml.includes('agent-icon codex'), 'an acknowledged Codex sub-window keeps its stable identity icon');
    assert.ok(/agent-window-status-dot--pause[^"]*agent-window-status-dot--seen/.test(acknowledgedCodexHtml) && !acknowledgedCodexHtml.includes('agent-window-status-dot--unseen'), 'an acknowledged Codex sub-window keeps a steady yellow ASK pause');
    assert.equal(api.agentWindowActivityIconForTest('codex', 'approval', 0, {transitionKey, nowSeconds: 1062, scheduleRefresh: false}).state, 'attention', 'approval prompts use the same persistent red attention state');
    assert.equal(api.agentWindowActivityIconForTest('codex', 'idle', 120, {transitionKey: 'cold-idle', nowSeconds: 2000, scheduleRefresh: false}), null, 'an AI window never observed working stays glyph-only instead of showing a black idle dot');
    api.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'claude', state: 'needs-input', window_index: 0, window_label: '0:claude'},
    ]});
    const activeAskWindowBarHtml = api.tmuxWindowBarHtml('1', {panes: [
      {window: '0', window_name: 'claude', window_active: true, active: true, command: 'claude', pid: 4444},
    ]});
    assert.deepStrictEqual(canonical(api.sessionAgentWindowStatusPayloadsForTest('1', {panes: [{window: '0', window_active: true, active: true}]}).map(agent => ({kind: agent.kind, state: agent.state, window: agent.window}))), [{kind: 'claude', state: 'needs-input', window: '0'}], 'window-bar activity resolves the matching per-window state payload');
    assert.ok(/class="tab tmux-window-button active"[\s\S]*data-window-index="0"[\s\S]*0:claude/.test(activeAskWindowBarHtml), 'active 0:claude attention window keeps its stable selected label');
    assert.ok(activeAskWindowBarHtml.includes('agent-icon claude'), activeAskWindowBarHtml);
    assert.ok(/agent-window-status-dot[\s\S]*status-indicator--attention/.test(activeAskWindowBarHtml), activeAskWindowBarHtml);
    assert.ok(activeAskWindowBarHtml.includes('0:claude'), 'selected attention windows retain their canonical window label');
    api.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'codex', state: 'working', window_index: 0, window_label: '0:codex'},
      {kind: 'claude', state: 'idle', window_index: 1, window_label: '1:claude'},
      {kind: 'codex', state: 'approval', window_index: 2, window_label: '2:codex', screen_text: 'Would you like to run the following command?', attention_acknowledged: false},
    ]});
    const backgroundAskWindowBarHtml = api.tmuxWindowBarHtml('1', {panes: [
      {window: '0', window_name: 'node', process_label: 'codex', window_active: true, active: true},
      {window: '1', window_name: 'python3', process_label: 'claude', window_active: false, active: true},
      {window: '2', window_name: 'python3', process_label: 'codex', window_active: false, active: true},
    ]});
    const backgroundAskWindow = backgroundAskWindowBarHtml.match(/<button[^>]*data-window-index="2"[\s\S]*?<\/button>/)?.[0] || '';
    assert.ok(backgroundAskWindow.includes('agent-icon codex'), 'inactive Codex sub-windows retain their identity icon');
    assert.ok(/agent-window-status-dot[^>]*status-indicator--attention/.test(backgroundAskWindow), 'an unacknowledged approval in inactive 2:codex renders the red stop square');
    api.setAutoApproveStateForTest('1', {screen: {key: 'approval'}, agent_windows: [
      {kind: 'codex', state: 'approval', window_index: 2, window_label: '2:codex', attention_key: 'merge-priority-attention', attention_acknowledged: false, observed_ts: 100},
    ]});
    api.setTabberActivityForTest({agent_windows: {'1': [
      {kind: 'codex', state: 'idle', window_index: 2, window_label: '2:codex', observed_ts: 200},
    ]}});
    const mergedAttentionWindowBar = api.tmuxWindowBarHtml('1', {panes: [
      {window: '2', window_name: 'python3', process_label: 'codex', window_active: true, active: true},
    ]});
    const mergedAttentionParentTab = api.tmuxPaneTabHtml('1', {panes: [
      {window: '2', window_name: 'python3', process_label: 'codex', window_active: true, active: true},
    ]}, null, false);
    assert.ok(/agent-window-status-dot[^>]*status-indicator--attention/.test(mergedAttentionWindowBar), 'an unacknowledged captured ASK beats a newer idle activity snapshot in its matching sub-window');
    assert.ok(/session-agent-activity-marker[\s\S]*status-indicator--attention/.test(mergedAttentionParentTab), 'the same unacknowledged ASK reaches the parent Tab through the shared merged row');
    api.setAutoApproveStateForTest('1', {screen: {key: 'approval'}, agent_windows: [
      {kind: 'codex', state: 'approval', window_index: 2, window_label: '2:codex', attention_key: 'shared-acknowledged-attention', attention_acknowledged: true, observed_ts: 100},
    ]});
    api.setTabberActivityForTest({agent_windows: {'1': [
      {kind: 'codex', state: 'approval', window_index: 2, window_label: '2:codex', attention_key: 'shared-acknowledged-attention', attention_acknowledged: false, observed_ts: 200},
    ]}});
    const sharedAcknowledgedRows = api.sessionAgentWindowStatusPayloadsForTest('1', {panes: [{window: '2', window_name: 'codex', process_label: 'codex', window_active: true, active: true}]});
    assert.equal(sharedAcknowledgedRows.find(row => row.kind === 'codex' && row.window_index === 2)?.attention_acknowledged, true, 'a fresh shared acknowledgement beats the stale unacknowledged Tabber row for the same prompt');
    const acknowledgedBarHtml = api.tmuxWindowBarHtml('1', {panes: [{window: '2', window_name: 'codex', process_label: 'codex', window_active: true, active: true}]});
    assert.ok(/agent-window-status-dot--seen/.test(acknowledgedBarHtml) && !/agent-window-status-dot--unseen/.test(acknowledgedBarHtml), 'the acknowledged prompt stops the flashing ASK pause without waiting for Tabber cache expiry');
    api.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'codex', state: 'idle', window_index: 2, window_label: '2:codex', working_stopped_ts: 300},
    ]});
    api.setTabberActivityForTest({agent_windows: {'1': [
      {kind: 'codex', state: 'working', window_index: 2, window_label: '2:codex'},
    ]}});
    const canonicalStatusRows = api.sessionAgentWindowStatusPayloadsForTest('1', {agent_windows: [
      {kind: 'codex', state: 'working', window_index: 2, window_label: '2:codex'},
    ]});
    assert.deepStrictEqual(canonical(canonicalStatusRows.map(row => ({state: row.state, working_stopped_ts: row.working_stopped_ts}))), [{state: 'idle', working_stopped_ts: 300}], 'the canonical auto-approve row is the one status source for regular Tabs, Tabber, and YO!info; stale Tabber and transcript rows only enrich it');
    api.applyAutoApprovePayloadForTest({agent_window_snapshot_revision: 8, sessions: {'1': {agent_windows: [
      {kind: 'codex', state: 'idle', pane_target: '%2', window_index: 2, window_label: '2:codex'},
    ]}}}, {render: false});
    assert.equal(api.sessionAgentWindowStatusModelForTest('1').stateRevision, 8, 'the response-level snapshot revision is retained on each stored session state before status consumers compare generations');
    api.setAutoApproveStateForTest('1', {agent_window_snapshot_revision: 8, agent_windows: [
      {kind: 'codex', state: 'idle', pane_target: '%2', window_index: 2, window_label: '2:codex'},
    ]});
    api.setTabberActivityForTest({agent_window_snapshot_revision: 7, agent_windows: {'1': [
      {kind: 'codex', state: 'working', pane_target: '%2', window_index: 2, window_label: '2:codex', path: '/stale-tabber-metadata'},
    ]}});
    const mismatchedRevisionModel = api.sessionAgentWindowStatusModelForTest('1');
    assert.equal(mismatchedRevisionModel.stale, true, 'a newer statusd row never merges Tabber metadata from a different snapshot generation');
    assert.equal(mismatchedRevisionModel.agents[0].path || '', '', 'mismatched Tabber metadata is withheld until the normal refresh reaches the same revision');
    api.setTabberActivityForTest({agent_window_snapshot_revision: 8, agent_windows: {'1': [
      {kind: 'codex', state: 'working', pane_target: '%2', window_index: 2, window_label: '2:codex', path: '/same-revision-tabber-metadata'},
    ]}});
    const matchedRevisionModel = api.sessionAgentWindowStatusModelForTest('1');
    assert.equal(matchedRevisionModel.stale, false, 'matching statusd and Tabber generations retain normal metadata enrichment');
    assert.equal(matchedRevisionModel.agents[0].path, '/same-revision-tabber-metadata');
    const sourceInfo = {panes: [{window: '2', window_name: 'codex', process_label: 'codex', window_active: true, active: true}], agent_windows: [
      {kind: 'codex', state: 'working', window_index: 2, window_label: '2:codex'},
    ]};
    const sourceRecord = {tabKey: '1', tabLabel: '1', tabSession: '1', aiKey: '2:codex', aiLabel: '2:codex', aiKind: 'codex', aiWindow: '2', aiWindowIndex: '2', aiState: 'working'};
    api.setTranscriptInfoForTest('1', sourceInfo);
    api.setFileExplorerModeForTest('tabber');
    const cooldownAt = Math.floor(Date.now() / 1000);
    api.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'codex', state: 'idle', window_index: 2, window_label: '2:codex', working_stopped_ts: cooldownAt, cooldown_acknowledged: false},
    ]});
    api.setTabberActivityForTest({agent_windows: {'1': [
      {kind: 'codex', state: 'working', window_index: 2, window_label: '2:codex'},
    ]}});
    const canonicalPaneTab = api.tmuxPaneTabHtml('1', sourceInfo, null, false);
    const canonicalTabberWindow = api.buildTabberNormalRowsForTest().filter(row => row.tabber?.session === '1').find(row => row.tabber?.windowIndex === 2);
    const canonicalInfo = api.infoTreeHtmlForTest([sourceRecord], ['ai']);
    assert.ok(canonicalPaneTab.includes('status-indicator--cooldown'), 'the regular Tab renders the canonical yellow row rather than stale metadata working');
    assert.ok(canonicalTabberWindow?.tabber.activityIconHtml.includes('status-indicator--cooldown'), 'Tabber renders the same canonical yellow row');
    assert.ok(canonicalInfo.includes('status-indicator--cooldown'), 'YO!info resolves the same canonical yellow row instead of its copied working state');
    const signatureBeforeAcknowledgement = api.infoPanelRenderSignatureForTest();
    api.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'codex', state: 'needs-input', window_index: 2, window_label: '2:codex', attention_key: 'canonical-ack', attention_acknowledged: true},
    ]});
    const acknowledgedPaneTab = api.tmuxPaneTabHtml('1', sourceInfo, null, false);
    const acknowledgedTabberWindow = api.buildTabberNormalRowsForTest().filter(row => row.tabber?.session === '1').find(row => row.tabber?.windowIndex === 2);
    const acknowledgedInfo = api.infoTreeHtmlForTest([sourceRecord], ['ai']);
    assert.equal(acknowledgedPaneTab.includes('status-indicator--attention'), false, 'the regular Tab hides an acknowledged canonical red state');
    assert.equal(acknowledgedTabberWindow?.tabber.activityIconHtml.includes('agent-window-status-dot--unseen'), false, 'Tabber stops flashing the same acknowledged canonical ASK state');
    assert.ok(!acknowledgedInfo.includes('agent-window-status-dot--unseen'), 'YO!info preserves the acknowledgement fields from the canonical row');
    assert.notEqual(api.infoPanelRenderSignatureForTest(), signatureBeforeAcknowledgement, 'an auto-approve acknowledgement invalidates the YO!info render cache even when transcript metadata is unchanged');
    api.setAutoApproveStateForTest('1', {agent_windows: []});
    const noCanonicalRows = api.sessionAgentWindowStatusPayloadsForTest('1', sourceInfo);
    assert.equal(noCanonicalRows.length, 0, 'explicit empty inventory does not resurrect stale metadata windows');
    assert.equal(api.tmuxPaneTabHtml('1', sourceInfo, null, false).includes('status-indicator--working'), false, 'a stale secondary working row cannot restore a visible status color after canonical status is absent');
    api.setTabberActivityForTest({});
    const repeatedAskKey = '8001:2:repeat-ask';
    const repeatedAskPayload = {agent_windows: [
      {kind: 'codex', state: 'approval', window_index: 2, window_label: '2:codex', screen_text: 'Would you like to run the following command?', attention_key: repeatedAskKey, attention_acknowledged: false},
    ]};
    api.setAutoApproveStateForTest('1', repeatedAskPayload);
    const repeatedAskPaneInfo = {panes: [
      {window: '2', window_name: 'codex', process_label: 'codex', window_active: true, active: true},
    ]};
    const repeatedAskBeforeAck = api.tmuxWindowBarHtml('1', repeatedAskPaneInfo);
    const repeatedAskParentBeforeAck = api.tmuxPaneTabHtml('1', repeatedAskPaneInfo, null, false);
    assert.ok(/agent-window-status-dot[^>]*status-indicator--attention/.test(repeatedAskBeforeAck), 'a fresh ASK displays the red stop in its sub-window');
    assert.ok(/session-agent-activity-marker[\s\S]*status-indicator--attention/.test(repeatedAskParentBeforeAck), 'a fresh ASK propagates the red stop to its parent Tab');
    api.applyAttentionAcknowledgementResponseForTest({acknowledged: [repeatedAskKey]});
    const repeatedAskOptimisticAck = api.tmuxWindowBarHtml('1', repeatedAskPaneInfo);
    const repeatedAskOptimisticParentAck = api.tmuxPaneTabHtml('1', repeatedAskPaneInfo, null, false);
    assert.equal(repeatedAskOptimisticAck.includes('agent-window-status-dot--unseen'), false, 'the acknowledgement response immediately stops the flashing ASK pause while the next backend poll is pending');
    assert.ok(/agent-window-status-dot--pause[^"]*agent-window-status-dot--seen/.test(repeatedAskOptimisticAck), 'an acknowledged sub-window keeps a steady ASK pause in its status slot before its AI icon');
    assert.ok(repeatedAskOptimisticParentAck.includes('session-agent-activity-marker--placeholder'), 'the optimistic acknowledgement clears the parent red ball but preserves its invisible layout column');
    assert.equal(/status-indicator--attention/.test(repeatedAskOptimisticParentAck), false, 'the optimistic acknowledgement clears the parent red state');
    const slowAckKey = '8001:2:slow-ack';
    api.setAttentionAcknowledgementPendingForTest(slowAckKey);
    assert.equal(api.attentionAcknowledgementKeyIsRecordedForTest(slowAckKey, {attention_acknowledged: false}), true, 'an in-flight acknowledgement keeps stale pre-click state from repainting red before the response');
    api.applyAttentionAcknowledgementResponseForTest({acknowledged: [slowAckKey]});
    assert.equal(api.attentionAcknowledgementRecordForTest(slowAckKey).pending, true, 'an in-flight acknowledgement keeps one pending lifecycle flag');
    assert.equal(api.attentionAcknowledgementKeyIsRecordedForTest(slowAckKey, {attention_acknowledged: false}), true, 'the stale pre-click snapshot cannot flash red again after the gray fade while acknowledgement is pending');
    // A later identical prompt is a new server-owned state. Its explicit false must override the
    // local key cache so the browser never loses a visible ASK because its text was repeated.
    api.setAutoApproveStateForTest('1', repeatedAskPayload);
    const repeatedAskRearmed = api.tmuxWindowBarHtml('1', repeatedAskPaneInfo);
    const repeatedAskParentRearmed = api.tmuxPaneTabHtml('1', repeatedAskPaneInfo, null, false);
    assert.ok(/agent-window-status-dot[^>]*status-indicator--attention/.test(repeatedAskRearmed), 'a fresh backend false re-arms the same-key red stop after a prior acknowledgement');
    assert.ok(/session-agent-activity-marker[\s\S]*status-indicator--attention/.test(repeatedAskParentRearmed), 'the parent Tab re-arms with exactly the same red state as its child');
    const generatedWindowKey = '["agent-window","1","2","%2","codex","approval","waiting:4"]';
    const generatedWindowPayload = {agent_windows: [
      {kind: 'codex', state: 'approval', window_index: 2, pane_target: '%2', window_label: '2:codex', attention_key: generatedWindowKey, attention_acknowledged: false},
    ]};
    api.setAutoApproveStateForTest('1', generatedWindowPayload);
    api.applyAttentionAcknowledgementResponseForTest({acknowledged: [generatedWindowKey]});
    api.setAutoApproveStateForTest('1', generatedWindowPayload);
    const staleGeneratedWindowBar = api.tmuxWindowBarHtml('1', repeatedAskPaneInfo);
    const staleGeneratedParentTab = api.tmuxPaneTabHtml('1', repeatedAskPaneInfo, null, false);
    assert.equal(staleGeneratedWindowBar.includes('agent-window-status-dot--unseen'), false, 'a delayed false snapshot cannot re-arm a server-generated acknowledgement key after terminal input');
    assert.equal(staleGeneratedParentTab.includes('status-indicator--attention'), false, 'the stale generated snapshot cannot restore its parent Tab red/yellow ball');
    api.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'codex', state: 'working', window_index: 3, last_active_ts: nowSeconds, window_label: '3:codex'},
      {kind: 'codex', state: 'idle', window_index: 2, last_active_ts: nowSeconds - 120, idle_since: nowSeconds - 120, window_label: '2:codex'},
    ]});
    const windowBarWithStatusHtml = api.tmuxWindowBarHtml('1', {panes: windowPanes});
    assert.ok(/agent-icon codex[\s\S]*agent-window-status-dot[\s\S]*status-indicator--working[\s\S]*3:codex/.test(windowBarWithStatusHtml), 'working Codex windows render the Codex icon and play glyph before the stable label');
    const runWindowPanes = [
      {window: '0', window_name: 'claude', window_active: true, active: true, command: 'claude', process_label: 'claude', process_label_pid: 4444, pid: 4444},
      {window: '1', window_name: 'codex', window_active: false, active: true, command: 'codex', process_label: 'codex', process_label_pid: 5555, pid: 5555},
    ];
    api.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'claude', state: 'idle', observed_ts: 1000, window_index: 0, window_label: '0:claude'},
      {kind: 'codex', state: 'idle', observed_ts: 1000, window_index: 1, window_label: '1:codex'},
    ]});
    api.setTabberActivityForTest({activity: {}, agent_windows: {'1': [
      {kind: 'claude', state: 'working', observed_ts: 1005, working_elapsed_seconds: 11, window_index: 0, window_label: '0:claude'},
      {kind: 'codex', state: 'working', observed_ts: 1005, working_elapsed_seconds: 0, window_index: 1, window_label: '1:codex'},
    ]}});
    const mergedRunRows = api.sessionAgentWindowStatusPayloadsForTest('1', {panes: runWindowPanes});
    assert.equal(mergedRunRows.find(row => row.kind === 'claude' && row.window_index === 0)?.state, 'idle', 'the canonical auto-approve Claude row prevents stale Tabber activity from changing the status');
    assert.equal(mergedRunRows.find(row => row.kind === 'codex' && row.window_index === 1)?.state, 'idle', 'the canonical auto-approve Codex row prevents stale Tabber activity from changing the status');
    const activityRunWindowBarHtml = api.tmuxWindowBarHtml('1', {panes: runWindowPanes});
    assert.ok(activityRunWindowBarHtml.includes('0:claude') && activityRunWindowBarHtml.includes('1:codex'), 'activity refresh preserves the canonical window labels');
    assert.equal(/status-indicator--working/.test(activityRunWindowBarHtml), false, 'the window bar does not render stale Tabber working dots when the canonical status is idle');
  });

  test('Info Bar renders tmux windows and repository metadata through shared controls', () => {
    const api = loadYomux('', ['1']);
    const windowPanes = tmuxWindowPanesFixture();
    const manyWindows = Array.from({length: 9}, (_unused, index) => ({
      window: String(index + 1),
      window_name: `w${index + 1}`,
      window_active: index === 0,
      active: true,
      command: 'bash',
    }));
    assert.equal(api.tmuxWindowBarLabelMode(api.tmuxWindowRecords(manyWindows)), 'numbers', 'P5: many windows fall back to numeric labels');
    assert.ok(api.tmuxWindowBarHtml('1', {panes: manyWindows}).includes('data-tmux-window-label-mode="numbers"'), 'P5: numeric fallback is reflected in the rendered bar');
    assert.ok(api.tmuxWindowBarHtml('1', {panes: manyWindows}, {infoBar: true}).includes('data-tmux-window-label-mode="names"'), 'Info Bar tmux sub-window buttons keep names instead of minimizing to numbers');
    const longBranch = 'keivenchang/ABC-2239__parity-commit-link-parser-toolkits';
    const longTitle = 'fix(performance): repair v1 PARITY commit + case-doc links after';
    const longMetaInfo = {
      selected_pane: {current_path: '/home/test/vortex/vortex4'},
      project: {
        git: {root: '/home/test/vortex/vortex4', cwd: '/home/test/vortex/vortex4', branch: longBranch, dirty_count: 1},
        pull_request: {number: 76, url: 'https://github.example/pr/76', title: longTitle, draft: true, checks: {state: 'unknown'}},
        linear: [{identifier: 'ABC-2239', state: 'In Review', title: 'Check commit link parser toolkits', url: 'https://linear.test/ABC-2239'}],
        repos: [
          {root: '/home/test/vortex/vortex4', cwd: '/home/test/vortex/vortex4', branch: longBranch, dirty_count: 1, primary: true},
          {root: '/home/test/vortex/vortex-utils.dev', cwd: '/home/test/vortex/vortex-utils.dev', branch: 'main', dirty_count: 0},
        ],
      },
    };
    const paneInfoBarMetaParts = api.paneInfoBarMetaPartsForTest('1', longMetaInfo);
    const paneInfoBarMetaHtml = api.paneInfoBarMetaHtml('1', longMetaInfo);
    assert.ok(paneInfoBarMetaHtml.includes(longBranch), 'Info Bar metadata keeps the full branch name instead of inserting an ellipsis');
    assert.ok(paneInfoBarMetaHtml.includes(longTitle), 'Info Bar metadata keeps the full description instead of pre-truncating it');
    assert.equal(paneInfoBarMetaHtml.includes('...'), false, 'Info Bar metadata does not use shortText/shortBranch ellipses');
    assert.ok(paneInfoBarMetaParts.controlsHtml.includes('meta-repo-switch'), 'Info Bar repo selector is rendered through the fixed controls slot');
    assert.ok(paneInfoBarMetaParts.metadataHtml.includes('pane-info-bar-scroll-viewport'), 'Info Bar metadata remains in the scrolling viewport');
    assert.equal(paneInfoBarMetaHtml.includes('meta-repo-switch'), false, 'Info Bar metadata does not embed the fixed repo selector');
    assert.equal(paneInfoBarMetaHtml.includes(' · '), false, 'Info Bar no longer uses wide middot separators');
    assert.ok(/pane-info-bar-scroll-viewport[\s\S]*#76 DRAFT[\s\S]*ABC-2239 In Review[\s\S]*keivenchang\/ABC-2239__parity-commit-link-parser-toolkits[\s\S]*fix\(performance\): repair v1 PARITY commit \+ case-doc links after/.test(paneInfoBarMetaHtml), 'Info Bar keeps Linear immediately after the PR, before branch and path metadata');
    const repoControlApi = loadYomux('', ['repo-control']);
    repoControlApi.setTranscriptInfoForTest('repo-control', longMetaInfo);
    repoControlApi.renderPanels([]);
    const repoControlPanel = repoControlApi.testElementForId('panelPool').children.find(child => child.id === 'panel-repo-control');
    const clickRepoControl = control => {
      repoControlPanel.appendChild(control);
      const event = {
        target: control,
        clientX: 40,
        clientY: 24,
        preventDefault() {},
        stopPropagation() {},
      };
      for (const listener of repoControlPanel.listeners.get('click') || []) listener(event);
      control.remove();
    };
    const nextRepo = new TestElement('next-repo', 'button');
    nextRepo.dataset.repoCycle = 'repo-control';
    nextRepo.dataset.repoCycleDir = '1';
    clickRepoControl(nextRepo);
    assert.ok(repoControlApi.projectMetaHtml('repo-control', longMetaInfo).includes('~/vortex/vortex-utils.dev'), 'Info Bar > advances the displayed repository through the fixed controls slot');
    const previousRepo = new TestElement('previous-repo', 'button');
    previousRepo.dataset.repoCycle = 'repo-control';
    previousRepo.dataset.repoCycleDir = '-1';
    clickRepoControl(previousRepo);
    assert.ok(repoControlApi.projectMetaHtml('repo-control', longMetaInfo).includes('~/vortex/vortex4'), 'Info Bar < moves back through repositories with the same delegated control path');
    const repoPicker = new TestElement('repo-picker', 'button');
    repoPicker.dataset.repoChip = 'repo-control';
    clickRepoControl(repoPicker);
    assert.ok(repoControlApi.testElementForId('appOverlayRoot').querySelector('.repo-chip-menu'), 'Info Bar repository count opens the complete repository picker from the fixed controls slot');
    const idempotentInfoBarApi = loadYomux('', ['info-scroll']);
    const idempotentMeta = idempotentInfoBarApi.testElementForId('meta-info-scroll');
    let idempotentMetaHtml = '';
    let idempotentMetaWrites = 0;
    Object.defineProperty(idempotentMeta, 'innerHTML', {
      get() { return idempotentMetaHtml; },
      set(value) {
        idempotentMetaWrites += 1;
        idempotentMetaHtml = String(value || '');
      },
    });
    idempotentInfoBarApi.updatePanelInfoBarMetaForTest('info-scroll', longMetaInfo);
    assert.equal(idempotentMetaWrites, 1, 'Info Bar writes metadata the first time');
    idempotentInfoBarApi.updatePanelInfoBarMetaForTest('info-scroll', longMetaInfo);
    assert.equal(idempotentMetaWrites, 1, 'unchanged Info Bar metadata is not reinserted and does not restart scrolling');
    api.setTranscriptInfoForTest('1', {panes: windowPanes});
    const controls = api.panelControlsHtml('1');
    assert.equal(controls.includes('data-tmux-window-bar="1"'), false, 'DOIT.53 P1: tmux pane header controls do not render the window bar');
    assert.equal(controls.includes('tmux-window-step'), false, 'P5: tmux pane controls no longer render the old prev/next stepper');
    assert.ok(controls.includes('terminal-tab'), 'DOIT.53 P1: tmux pane header keeps only the terminal tab label in the top row');
    assert.ok(controls.includes('>Term</button>'), 'ordinary terminal header buttons keep the static Term label');
    assert.equal(controls.includes('>codex</button>') || controls.includes('>node</button>'), false, 'DOIT.56 N3: terminal header no longer duplicates active window/process names');
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    const yoloCss = fs.readFileSync('static/yomux.css', 'utf8');
    assert.ok(/function updatePanelWindowStepButtons\(session, info, controlNodes = null\)[\s\S]*tmuxWindowBarHtml\(session, sessionMetadataForLayoutItem\(session, info\), \{infoBar: true\}\)/.test(source), 'Info Bar renders the shared window bar from terminal layout-item metadata');
    assert.ok(/if \(controls\?\.parentElement === row\) row\.insertBefore\(replacement, controls\)/.test(source), 'Info Bar keeps the repo selector slot directly after the tmux sub-window bar');
    const scopedMetadata = source.slice(source.indexOf('function sessionMetadataForLayoutItem('), source.indexOf('function tmuxWindowBarLabelMode('));
    assert.ok(scopedMetadata.includes('const index = windowIndex ?? view?.windowIndex;')
      && scopedMetadata.includes('filter(pane => tmuxWindowNumber(pane.window) === index)'), 'explicit and grouped Tabber window views scope the same metadata');
    assert.ok(/delegate\(panel, 'click', '\[data-window-dir\], \[data-window-index\]'/.test(source), 'DOIT.53 P3: in-panel window buttons use the shared delegated click path');
    assert.ok(source.includes("const repoSelectorControlSelector = '[data-repo-cycle], [data-repo-chip]';") && source.includes("delegate(panel, 'click', repoSelectorControlSelector, (event, button) => activateRepoSelectorControl(event, button, session));"), 'Info Bar repo arrows and count use one delegated panel path after moving outside scrolling metadata');
    assert.ok(/const chromeTarget = event\.target\?\.closest\?\.\(`[^`]*\$\{repoSelectorControlSelector\}/.test(source), 'Info Bar repo controls are pane chrome and do not acknowledge terminal attention');
    assert.ok(/if \(windowTarget\) \{[\s\S]*windowTarget\.dataset\.pointerActionHandled = '1'[\s\S]*handleWindowStepButtonClick\(\{target: windowTarget, currentTarget: windowTarget\}\)[\s\S]*return;[\s\S]*\}/.test(source), 'focused and unfocused pane sub-window clicks activate the original target once during pointer capture');
    assert.ok(source.includes("if (event.target?.closest?.('[data-js-debug-range-slider], .js-debug-line-chart, [data-js-debug-zoom-reset]')) return;"), 'YO!stats graph gestures bypass panel focus rerenders that replace native controls');
    assert.ok(/function acknowledgeTerminalAttentionFromUserAction\(session, windowIndex = null, options = \{\}\)[\s\S]*const view = typeof tabberViewDescriptorForSession === 'function' \? tabberViewDescriptorForSession\(sessionKey\) : null;[\s\S]*const targetSession = view\?\.sourceSession \|\| sessionKey;[\s\S]*const targetWindowIndex = view \? view\.windowIndex : windowIndex;[\s\S]*const explicitWindowIndex = targetWindowIndex !== null && targetWindowIndex !== undefined;[\s\S]*explicitWindowIndex \? targetWindowIndex : null/.test(source), 'grouped Tabber aliases acknowledge the source window while direct sub-window actions preserve their explicit target');
    assert.ok(/function appendTabSplitCommands\(menu, item, options = \{\}\)[\s\S]*menu\.appendChild\(actionGroups\);\s*\}/.test(source), 'Move/Swap controls flow directly into Expand pane without a stray separator');
    assert.ok(/const autoTarget = event\.target\.closest\('\[data-auto-session\]'\);[\s\S]*if \(item === activeItemForSide\(side\)\) setFocusedPanelItem\(item, \{userInitiated: true\}\);[\s\S]*const toggleTabAutoApprove = async autoTarget => \{[\s\S]*if \(shouldRefocus\) focusPanel\(item, \{userInitiated: true\}\);[\s\S]*'pane-tab-auto-approve': \(_event, autoTarget\) => toggleTabAutoApprove\(autoTarget\)[\s\S]*bindTouchTapActivation\(scope, tab, '\[data-auto-session\]'[\s\S]*void toggleTabAutoApprove\(autoTarget\);/.test(source), 'pane-tab YO pointer gestures route through the same user-initiated focus transaction as tab clicks and keyboard activation');
    assert.ok(/\.panel\.details-collapsed \.pane-info-bar,[\s\S]*\.panel\.details-collapsed \.panel-detail-row\s*\{[\s\S]*display:\s*none/.test(yoloCss), 'Info Bar window bar collapses with the Info Bar');
    assert.equal(yoloCss.includes('.panel-agent-badge'), false, 'DOIT.57 T1: the duplicate Info Bar agent-badge CSS is removed');
    assert.equal(source.includes('panel-agent-slot'), false, 'DOIT.57 T1: no agent-badge slot is rendered in the Info Bar');
    assert.ok(/:is\(\.tabs \.tmux-window-bar, \.tmux-window-bar\) \.tmux-window-button\.active\s*,[\s\S]*background:\s*color-mix\(in srgb, var\(--active-control-bg\) 14%[\s\S]*box-shadow:\s*inset 0 -2px 0 var\(--active-control-border\)/.test(yoloCss), 'active tmux sub-windows use readable text, a shared tint, and a two-pixel bottom underline');
    assert.equal(/\.tmux-window-button\.active\s*\{[^}]*#[0-9a-fA-F]{3,6}/.test(yoloCss), false, 'DOIT.57 T2: the active window button uses theme-aware tokens, not hardcoded hex');
    assert.ok(/\.changes-file-agent \.agent-icon svg,\s*\.agent-window-activity--subwindow \.agent-icon svg\s*\{[\s\S]*width:\s*14px[\s\S]*height:\s*14px/.test(yoloCss), 'Differ and renderer-marked sub-window agent glyphs share one compact geometry owner');
    assert.ok(/border:\s*1px solid var\(--agent-status-ball-border\)/.test(yoloCss), 'all status glyphs keep the shared visible border');
    assert.ok(/\.status-indicator--attention,\s*\.status-indicator--blocked\s*\{[^}]*--agent-status-ball-fill:\s*var\(--agent-status-pause\)/.test(yoloCss), 'ASK (attention and blocked) uses the shared yellow pause fill on every surface');
    assert.ok(/\.status-indicator--unavailable\s*\{[^}]*--agent-status-ball-fill:\s*var\(--bad\)[^}]*--attention-ring-rgb:\s*var\(--agent-status-unavailable-ring-rgb\)/.test(yoloCss), 'only unavailable uses the common semantic red fill and red ring');
    assert.ok(/\.status-indicator--working\s*\{[\s\S]*--agent-status-ball-fill:\s*var\(--pr-status-passing\)/.test(yoloCss), 'working uses the shared green fill');
    assert.ok(/\.agent-window-status-glyph > \.agent-window-status-dot\s*\{[\s\S]*inline-size:\s*var\(--agent-status-ball-size\)[\s\S]*block-size:\s*var\(--agent-status-ball-size\)[\s\S]*border:\s*1px solid var\(--agent-status-ball-border\)[\s\S]*filter:\s*none/.test(yoloCss), 'active session-tab working balls use a real round border instead of a drop-shadow outline');
    assert.equal(/\.tmux-window-button\.active \.agent-window-status-dot[\s\S]{0,260}text-shadow:/.test(yoloCss), false, 'active tmux sub-window glyphs do not rely on text-shadow for border/clip-path shapes');
    assert.ok(/@keyframes agent-status-opacity-pulse\s*\{[\s\S]*opacity:\s*var\(--agent-status-pulse-min-opacity\)[\s\S]*opacity:\s*1/.test(yoloCss), 'active tmux sub-window activity markers inherit the shared opacity pulse in the built CSS');
    assert.equal(yoloCss.includes('window-agent-color') || yoloCss.includes('data-window-agent'), false, 'tmux sub-window buttons have no per-agent tint CSS');
    assert.ok(source.includes("workflowTransitionGlowSeconds = initialSetting('performance.workflow_transition_glow_seconds')"), 'workflow transition glow initializes from the persisted setting');
    assert.ok(source.includes("workflowTransitionGlowSeconds = numberSetting('performance.workflow_transition_glow_seconds')"), 'workflow transition glow live-updates from settings changes');
    assert.ok(source.includes("agentStatusPulsePeriodMs = initialSetting('performance.agent_status_pulse_period_ms')"), 'status pulse period initializes from the persisted setting');
    assert.ok(source.includes("agentStatusPulsePeriodMs = numberSetting('performance.agent_status_pulse_period_ms')"), 'status pulse period live-updates from settings changes');
    assert.ok(source.includes("if (key === 'cooldown') return 'cooldown'"), 'agent window stopped state maps to the shared cooldown tone instead of red attention');
    assert.ok(yoloCss.includes('.status-indicator--cooldown') && yoloCss.includes('var(--agent-status-cooldown)'), 'cooldown dot uses the dedicated done-green token');
    assert.ok(/\.agent-window-agent-icon--active\s*\{[^}]*animation-name:\s*agent-symbol-glow-cadence/.test(yoloCss), 'the --active current agent glyph uses the glow-cadence; working renders a static symbol plus a pulsing green play glyph');
    assert.ok(source.includes("tone !== 'active' && !agentWindowVisibleTone(tone)"), 'agent status wrappers receive the shared animation phase style through the shared visible-tone classifier');
    assert.equal(/agent-symbol-status-alternate|agent-status-dot-alternate|--agent-alternate-animation-delay|--agent-alternate-pulse-duration/.test(yoloCss + source), false, 'built assets do not include the old alternating symbol/ball implementation');
    assert.ok(source.includes("status-indicator--cooldown', pulseEnabled ? 'heartbeat-pulse'") && source.includes("pulseEnabled ? 'attention-pulse'"), 'cooldown tone opts into heartbeat in the built source only when status pulse is enabled');
    assert.ok(/\.status-indicator--working\s*\{[^}]*--attention-ring-rgb:\s*var\(--agent-status-working-rgb\)/.test(yoloCss), 'working dots use the shared green ring RGB token in the built CSS');
    assert.ok(/\.status-indicator--attention,[\s\S]*?status-indicator--blocked\s*\{[^}]*--attention-ring-rgb:\s*var\(--agent-status-attention-ring-rgb\)/.test(yoloCss), 'ASK dots use the shared attention ring RGB token in the built CSS');
    assert.ok(/\.status-indicator--cooldown\s*\{[^}]*--attention-ring-rgb:\s*var\(--agent-status-cooldown-rgb\)/.test(yoloCss), 'cooldown dots use the done-green glow in the built CSS');
    assert.equal((yoloCss.match(/255 51 71/g) || []).length, 1, 'the built CSS contains the red ring RGB tuple only at its token owner');
    assert.equal((yoloCss.match(/82 210 115/g) || []).length, 1, 'the built CSS contains the green ring RGB tuple only at its token owner');
    assert.equal(/status-indicator--dot\.status-indicator--working\.heartbeat-pulse[\s\S]{0,240}animation-direction:\s*alternate/.test(yoloCss), false, 'working dots no longer double the pulse period with alternate direction');
    assert.ok(/\.pane-info-bar \.tmux-window-bar,[\s\S]*\.panel-detail-row \.tmux-window-bar\s*\{[\s\S]*order:\s*-1[\s\S]*flex:\s*0 0 auto[\s\S]*max-width:\s*none[\s\S]*margin-inline-start:\s*0[\s\S]*justify-content:\s*flex-start/.test(yoloCss), 'Info Bar tmux sub-window bar left-aligns (order:-1) without shrinking');
    assert.ok(source.includes('function tmuxStatusToggleHtml(session)') && source.includes('data-tmux-status-toggle'), 'Info Bar renders one shared native tmux status toggle');
    assert.ok(source.includes('function cycleTmuxStatusMode(session)') && source.includes('/api/tmux-status?session='), 'the shared Info Bar toggle reads and cycles native tmux status through one API');
    assert.ok(/\.tmux-status-toggle\s*\{[\s\S]*flex:\s*0 0 auto[\s\S]*margin-inline-start:\s*var\(--space-4\)/.test(yoloCss), 'tmux status toggle owns a compact right-side Info Bar slot');
    assert.ok(/\.pane-info-bar-meta\.pane-info-bar-meta-overflow \.pane-info-bar-scroll-text\s*\{[\s\S]*animation-name:\s*pane-info-bar-scroll[\s\S]*animation-delay:\s*0s[\s\S]*animation-timing-function:\s*var\(--pane-info-bar-scroll-timing\)[\s\S]*animation-direction:\s*normal/.test(yoloCss), 'overflowing Info Bar metadata holds at the start, scrolls forward, holds at the end, then repeats');
    assert.ok(/@keyframes pane-info-bar-scroll\s*\{[\s\S]*transform:\s*translateX\(var\(--pane-info-bar-scroll-offset\)\)/.test(yoloCss), 'Info Bar metadata scroll uses a precomputed negative offset that animates in browsers');
    assert.equal(yoloCss.includes('translateX(calc(-1 * var(--pane-info-bar-scroll-distance)))'), false, 'Info Bar metadata scroll does not use unsupported calc multiplication in transform');
    assert.ok(source.includes("'--pane-info-bar-scroll-offset', `${-scrollDistance}px`"), 'Info Bar overflow sync stores the negative transform offset');
    assert.ok(source.includes('observePaneInfoBarResizeTarget(text)'), 'Info Bar overflow sync observes text width changes from font/layout updates');
    assert.ok(source.includes('Math.abs(previousDistance - distance) <= 4'), 'Info Bar scroll keeps the same animation track through tiny layout jitter');
    assert.ok(source.includes('if (changed) schedulePaneInfoBarMetaOverflowSync(meta)'), 'unchanged Info Bar metadata does not reschedule and restart scrolling on every metadata poll');
    assert.ok(source.includes('agentWindowActivityMarkupSignature(existing.outerHTML)') && source.includes('agentWindowActivityMarkupSignature(html)') && source.includes('if (existingSignature === nextSignature) return;'), 'phase-only Info Bar differences do not replace unchanged tmux sub-window buttons or reset sibling scrolling');
    assert.equal(/\.pane-info-bar-meta\.pane-info-bar-meta-overflow \.pane-info-bar-scroll-text\s*\{[\s\S]*animation-direction:\s*alternate/.test(yoloCss), false, 'overflowing Info Bar metadata does not reverse-scroll back to the start');
    assert.ok(source.includes('const PANE_INFO_BAR_SCROLL_START_HOLD_SECONDS = 3'), 'Info Bar metadata scroll holds the beginning for three seconds');
    assert.ok(source.includes('const PANE_INFO_BAR_SCROLL_END_HOLD_SECONDS = 2'), 'Info Bar metadata scroll holds the end for two seconds');
    assert.ok(source.includes('--pane-info-bar-scroll-timing'), 'Info Bar metadata scroll computes a per-distance timing function');
    assert.ok(/\.yomux-dockview \.dockview-panel-content > \.panel\.dockview-inner-head-collapsed\.details-collapsed\s*\{\s*grid-template-rows:\s*minmax\(0, 1fr\)/.test(yoloCss), '2026-06-11 Info Bar regression: Dockview terminals get one full-height grid row when both inner header and details are hidden');
    assert.ok(/function setPanelDetailsCollapsed\(panel, collapsed\)\s*\{[\s\S]*schedulePanelDetailsFit\(panel\)/.test(source), '2026-06-11 Info Bar regression: details toggle refits visible tmux terminals after row height changes');
    assert.equal(source.includes('function windowStepButtonHtml'), false, 'DOIT.56 N3: dead header tmux stepper renderer stays removed');
    assert.equal(/button\.textContent = terminalTabLabel/.test(source), false, 'DOIT.56 N3: metadata refresh no longer rewrites the static terminal tab label');
    const lateApi = loadYomux('', ['late']);
    const latePanel = lateApi.testElementForId('panel-late');
    const lateDetailRow = new TestElement('', 'div');
    lateDetailRow.className = 'pane-info-bar panel-detail-row';
    const lateControls = new TestElement('', 'div');
    lateControls.className = 'pane-info-bar-controls';
    const lateClose = new TestElement('', 'button');
    lateClose.className = 'panel-detail-close';
    lateDetailRow.append(lateControls, lateClose);
    latePanel.appendChild(lateDetailRow);
    assert.equal(lateDetailRow.querySelectorAll('[data-tmux-window-bar="late"]').length, 0, 'late metadata panel starts without a tmux sub-window bar');
    lateApi.setTranscriptInfoForTest('late', {panes: [
      {target: 'late:0.0', window: '0', window_name: 'claude', window_active: true, active: true, process_label: 'claude', command: 'claude', current_path: '/repo/agent'},
      {target: 'late:1.0', window: '1', window_name: 'bash', window_active: false, active: true, process_label: 'bash', command: 'bash', current_path: '/repo/shell'},
    ]});
    lateApi.updatePanelWindowStepButtonsForTest('late', lateApi.transcriptInfoForTest('late'));
    const lateBars = lateDetailRow.querySelectorAll('[data-tmux-window-bar="late"]');
    assert.equal(lateBars.length, 1, 'late transcript metadata inserts one tmux sub-window bar');
    assert.deepStrictEqual(
      Array.from(lateBars[0].querySelectorAll('[data-window-index]')).map(button => button.dataset.windowIndex),
      ['0', '1'],
      'late transcript metadata inserts the tmux sub-window bar instead of leaving the Info Bar stuck without window buttons',
    );
    assert.ok(lateDetailRow.children.indexOf(lateBars[0]) < lateDetailRow.children.indexOf(lateControls), 'late tmux metadata inserts the window bar before the fixed repo selector');
    lateApi.updatePanelWindowStepButtonsForTest('late', {panes: []});
    assert.equal(lateDetailRow.querySelectorAll('[data-tmux-window-bar="late"]').length, 0, 'empty window metadata removes the stale tmux sub-window bar');
  });

  test('tmux window navigation keeps optimistic state until authoritative readback', () => {
    const api = loadYomux('', ['1']);
    const windowPanes = tmuxWindowPanesFixture();
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    const calls = [];
    const button1 = tmuxWindowButtonElement('1', '1', false);
    const button3 = tmuxWindowButtonElement('1', '3', true);
    api.testElementForId('body').appendChild(tmuxWindowBarElement('1', [button1, button3]));
    api.setFetchForTest((url, options = {}) => {
      calls.push({url: String(url), method: options.method || 'GET'});
      return new Promise(() => {});
    });
    api.tmuxWindowForTest('1', {windowIndex: '1'}, 'tmux sub-window 1:bash');
    assert.deepStrictEqual(activeTmuxWindowIndexesFromElement(api.testElementForId('body')), ['1'], 'direct window clicks mark the clicked button active synchronously before POST resolution');
    assert.equal(tmuxWindowButtonFromElement(api.testElementForId('body'), '1')?.getAttribute('aria-pressed'), 'true', 'direct window clicks sync aria-pressed before POST resolution');
    assert.equal(tmuxWindowButtonFromElement(api.testElementForId('body'), '3')?.classList.contains('active'), false, 'direct window clicks clear the previous active button synchronously');
    assert.equal(tmuxWindowButtonFromElement(api.testElementForId('body'), '3')?.getAttribute('aria-pressed'), 'false', 'direct window clicks clear the previous pressed state synchronously');
    assert.deepStrictEqual(calls, [{url: '/api/tmux-window?session=1&window=1', method: 'POST'}], 'P5: clicking a window button posts direct select-window for that index');
    assert.deepStrictEqual(activeTmuxWindowIndexesFromHtml(api.tmuxWindowBarHtml('1', {panes: windowPanes})), ['1'], 'stale interim renders keep the explicit target highlighted until read-back confirms');
    calls.length = 0;
    const directMetaInfo = {
      agents: [{kind: 'codex', pane_target: 'meta-preview:0.0'}],
      selected_pane: {target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/home/u'},
      panes: [
        {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/home/u'},
        {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'bash', command: 'bash', current_path: '/tmp/shell'},
      ],
      project: {
        git: {root: '/repo/agent', cwd: '/repo/agent/src', branch: 'agent-work', dirty_count: 8}, pull_request: null, linear: [],
        repos: [{root: '/repo/agent', cwd: '/repo/agent/src', branch: 'agent-work', dirty_count: 8, primary: true}],
      },
    };
    api.setTranscriptInfoForTest('meta-preview', directMetaInfo);
    const metaNode = api.testElementForId('meta-meta-preview');
    metaNode.innerHTML = 'stale';
    api.tmuxWindowForTest('meta-preview', {windowIndex: '1'}, 'tmux sub-window 1:bash');
    assert.notEqual(metaNode.innerHTML, 'stale', 'clicking a known tmux sub-window updates path/repo metadata without waiting for the next transcript poll');
    assert.ok(metaNode.innerHTML.includes('/tmp/shell'), 'known target-window pane path is reflected immediately in the Info Bar');
    assert.equal(api.terminalTabTitle('meta-preview', api.transcriptInfoForTest('meta-preview')), 'terminal: bash', 'terminal detail label follows the optimistic target window, not stale backend-active metadata');
    assert.deepStrictEqual(calls, [{url: '/api/tmux-window?session=meta-preview&window=1', method: 'POST'}], 'tmux sub-window click still posts the authoritative select-window request');
    const relativeApi = loadYomux('', ['meta-preview']);
    relativeApi.setTranscriptInfoForTest('meta-preview', {
      selected_pane: {target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/repo/agent/src'},
      panes: [
        {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/repo/agent/src'},
        {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'bash', command: 'bash', current_path: '/tmp/shell'},
      ],
    });
    const terminalFrames = [];
    const otherTerminalFrames = [];
    relativeApi.registerTerminalForTest('meta-preview', {focus() {}}, {readyState: WebSocket.OPEN, send(message) { terminalFrames.push(JSON.parse(message)); }});
    relativeApi.registerTerminalForTest('other-preview', {focus() {}}, {readyState: WebSocket.OPEN, send(message) { otherTerminalFrames.push(JSON.parse(message)); }});
    relativeApi.setFetchForTest((url, options = {}) => {
      if (String(url).startsWith('/api/fs/batch')) {
        const requests = JSON.parse(options.body || '{}').requests || [];
        return Promise.resolve(jsonResponse({responses: requests.map(request => ({id: request.id, ok: true, status: 200, payload: {path: request.path, entries: []}}))}));
      }
      return Promise.resolve(jsonResponse({entries: [], path: '/repo/agent/src'}));
    });
    const relativeMetaNode = relativeApi.testElementForId('meta-meta-preview');
    const numericButton0 = tmuxWindowButtonElement('meta-preview', '0', true);
    const numericButton1 = tmuxWindowButtonElement('meta-preview', '1', false);
    relativeApi.testElementForId('body').appendChild(tmuxWindowBarElement('meta-preview', [numericButton0, numericButton1]));
    relativeMetaNode.innerHTML = 'stale';
    assert.equal(relativeApi.handleTerminalDataForTest('meta-preview', '\x02n'), true, 'Ctrl-b n terminal bytes are still accepted by the transport path');
    assert.equal(terminalFrames.at(-1).data, '\x02n', 'Ctrl-b n is still sent verbatim to tmux');
    assert.deepStrictEqual(activeTmuxWindowIndexesFromElement(relativeApi.testElementForId('body')), [], 'Ctrl-b n clears the current active button synchronously until tmux confirms the real window');
    assert.equal(tmuxWindowButtonFromElement(relativeApi.testElementForId('body'), '0')?.getAttribute('aria-pressed'), 'false', 'Ctrl-b n clears aria-pressed synchronously');
    assert.equal(tmuxWindowButtonFromElement(relativeApi.testElementForId('body'), '1')?.classList.contains('active'), false, 'Ctrl-b n does not guess the next active button locally');
    assert.equal(relativeMetaNode.innerHTML, 'stale', 'Ctrl-b n does not locally predict path/repo metadata');
    const pendingNavigation = relativeApi.tmuxWindowNavigationRecordForTest('meta-preview');
    assert.equal(pendingNavigation.activeIndexOverride, '__pending__', 'relative tmux selection stores its pending override in the shared navigation record');
    assert.ok(pendingNavigation.sequence > 0, 'relative tmux selection assigns a transaction sequence in the shared navigation record');
    assert.equal(pendingNavigation.directTargetGuard, null, 'relative tmux selection has no explicit-target guard');
    const repeatState = relativeApi.terminalTmuxInputStateForTest('meta-preview');
    assert.equal(repeatState.prefixPending, false, 'a complete Ctrl-b n sequence leaves no prefix pending');
    assert.ok(repeatState.repeatUntilMs > Date.now(), 'repeatable tmux navigation retains its bounded repeat interval in the shared input state');
    assert.equal(relativeApi.handleTerminalDataForTest('meta-preview', 'p'), true, 'a repeated p within the bounded interval is observed without a second prefix');
    assert.equal(terminalFrames.at(-1).data, 'p', 'repeat observation still sends the original terminal byte');
    assert.ok(relativeApi.tmuxWindowNavigationRecordForTest('meta-preview').sequence > pendingNavigation.sequence, 'repeat observation advances the tmux navigation transaction');
    assert.equal(relativeApi.handleTerminalDataForTest('other-preview', '\x02'), true, 'another session can retain an independent split prefix');
    assert.equal(otherTerminalFrames.at(-1).data, '\x02', 'the other session prefix remains transport-owned');
    assert.equal(relativeApi.terminalTmuxInputStateForTest('other-preview').prefixPending, true, 'split-prefix state is isolated by session');
    assert.ok(relativeApi.terminalTmuxInputStateForTest('meta-preview').repeatUntilMs > Date.now(), 'another session cannot clobber this session repeat interval');
    assert.equal(relativeApi.expireTerminalTmuxRepeatForTest('meta-preview'), null, 'expired repeat-only state is pruned');
    assert.equal(relativeApi.terminalTmuxInputStateForTest('other-preview').prefixPending, true, 'pruning one session cannot clear another session prefix');
    assert.equal(relativeApi.handleTerminalDataForTest('other-preview', 'x'), true, 'the other session consumes its pending prefix independently');
    assert.equal(relativeApi.terminalTmuxInputStateForTest('other-preview'), null, 'a consumed non-window prefix leaves no inactive parser record');
    relativeMetaNode.innerHTML = 'stale again';
    assert.equal(relativeApi.handleTerminalDataForTest('meta-preview', '\x02'), true, 'a split Ctrl-b prefix is still sent verbatim');
    assert.equal(relativeApi.handleTerminalDataForTest('meta-preview', '1'), true, 'a split tmux numeric selection key is still sent verbatim');
    assert.deepStrictEqual(terminalFrames.slice(-2).map(frame => frame.data), ['\x02', '1'], 'split tmux prefix and digit are not swallowed or merged');
    assert.deepStrictEqual(activeTmuxWindowIndexesFromElement(relativeApi.testElementForId('body')), ['1'], 'Ctrl-b then a number marks that explicit target active synchronously');
    assert.equal(tmuxWindowButtonFromElement(relativeApi.testElementForId('body'), '1')?.getAttribute('aria-pressed'), 'true', 'Ctrl-b numeric selection syncs aria-pressed synchronously');
    assert.equal(tmuxWindowButtonFromElement(relativeApi.testElementForId('body'), '0')?.classList.contains('active'), false, 'Ctrl-b numeric selection clears the previous active button synchronously');
    assert.notEqual(relativeMetaNode.innerHTML, 'stale again', 'Ctrl-b then a number updates known target-window path/repo metadata immediately');
    assert.ok(relativeMetaNode.innerHTML.includes('/tmp/shell'), 'Ctrl-b numeric target uses the known target-window pane path immediately');
    const directNavigation = relativeApi.tmuxWindowNavigationRecordForTest('meta-preview');
    assert.equal(directNavigation.activeIndexOverride, '1', 'numeric selection stores the explicit override in the same navigation record');
    assert.ok(directNavigation.sequence > pendingNavigation.sequence, 'a newer numeric selection advances the shared transaction sequence');
    assert.equal(directNavigation.directTargetGuard.index, '1', 'the explicit-target guard shares the selected index');
    assert.equal(directNavigation.directTargetGuard.sequence, directNavigation.sequence, 'the explicit-target guard shares the transaction sequence');
    assert.equal(relativeApi.expireTmuxWindowDirectTargetGuardForTest('meta-preview'), null, 'an expired direct-target guard is pruned');
    assert.equal(relativeApi.tmuxWindowNavigationRecordForTest('meta-preview').directTargetGuard, null, 'guard expiry clears only the guard field');
    assert.equal(relativeApi.tmuxWindowActiveIndexOverrideForTest('meta-preview'), '1', 'guard expiry preserves the still-pending explicit override');
    const tmuxPrefixObserver = source.slice(source.indexOf('function observeTerminalTmuxPrefixWindowSwitches(session, data)'), source.indexOf('function handleTerminalData(session, data, options = {})'));
    assert.ok(tmuxPrefixObserver.includes("char === '\\x02'") && tmuxPrefixObserver.includes('terminalTmuxPrefixWindowShortcut(char)'), 'terminal transport observes tmux prefix window shortcuts without owning the bytes');
    assert.equal(source.includes('function previewTmuxWindowInfo'), false, 'tmux sub-window switching has no relative-index predictor');
    assert.equal(source.includes('function previewTmuxWindowLabel'), false, 'tmux sub-window switching has no optimistic local label repaint');
    assert.equal((source.match(/const tmuxWindowNavigationRecords = new Map\(\)/g) || []).length, 1, 'tmux-window navigation has one per-session record map');
    for (const oldMap of ['tmuxWindowActiveIndexOverrides', 'tmuxWindowSwitchSequences', 'tmuxWindowDirectTargetGuards']) {
      assert.equal(source.includes(oldMap), false, `${oldMap} cannot return as a parallel source of tmux-window navigation state`);
    }
    assert.equal((source.match(/const terminalTmuxInputStates = new Map\(\)/g) || []).length, 1, 'terminal tmux-prefix parsing has one per-session state map');
    for (const oldMap of ['terminalTmuxPrefixPendingBySession', 'terminalTmuxWindowRepeatBySession']) {
      assert.equal(source.includes(oldMap), false, `${oldMap} cannot return as a parallel terminal input-parser state source`);
    }
    assert.ok(/function noteTerminalTmuxWindowSwitch\(session, shortcut\)[\s\S]*const sequence = directIndex !== null[\s\S]*setTmuxWindowActiveIndexOverride\(session, directIndex\)[\s\S]*setTmuxWindowActiveIndexPending\(session\)[\s\S]*expectedIndex: directIndex, sequence[\s\S]*previousIndex, sequence/.test(source), 'terminal prefix observer highlights explicit targets and carries a sequence through readback');
    assert.ok(/function handleTerminalDataMeasured\(session, data, options = \{\}\)[\s\S]*socket\.send\(options\.binary === true[\s\S]*JSON\.stringify\(\{type: 'input', data: filtered, user_input: userInput\}\)\)[\s\S]*observeTerminalTmuxPrefixWindowSwitches\(session, filtered\);/.test(source), 'terminal bytes are sent unchanged before secondary tmux prefix observation');
    assert.ok(/const sequence = setTmuxWindowActiveIndexOverride\(session, directIndex\)[\s\S]*apiFetchJson\(`\/api\/tmux-window\?session=\$\{encodeURIComponent\(session\)\}&window=\$\{encodeURIComponent\(String\(directIndex\)\)\}`[\s\S]*tmuxWindowSwitchSequenceMatches\(session, sequence\)[\s\S]*scheduleTmuxWindowReadback\(session, \{delayMs: 0, clearActiveIndexOverride: true, expectedIndex: directIndex, sequence\}\)/.test(source), 'direct window buttons highlight before POST and keep the optimistic target until authoritative confirmation');
    assert.ok(/function setTmuxWindowActiveIndexOverride\(session, windowIndex, options = \{\}\)[\s\S]*applyTmuxWindowActiveIndexToTranscriptInfo\(String\(session\), indexKey, \{render: true\}\)/.test(source), 'known direct tmux targets overlay transcript metadata immediately so stale polls do not flash the old window');
    assert.ok(/async function applySessionMetadataPayload\(payload, options = \{\}\)[\s\S]*const nextPayload = transcriptPayloadWithTmuxWindowOverrides\([\s\S]*setTranscriptMetadataPayload\(nextPayload/.test(source), 'incoming session metadata payloads preserve pending direct-window overrides');
    assert.ok(/function transcriptPayloadWithPriorSessionMetadata\(payload, previousPayload = transcriptMetadataState.payload\)[\s\S]*mergeSessionMetadataDuringLightweightRefresh/.test(source), 'incoming lightweight transcript payloads preserve prior repo metadata so YO!info does not flash empty');
    assert.ok(/async function refreshTmuxWindowActiveFromSignals\(session, options = \{\}\)[\s\S]*apiFetchJson\(tmuxWindowSignalReadbackUrl\(session\)/.test(source), 'tmux sub-window readback uses the session-scoped lightweight tmux-signals endpoint');
    assert.ok(/function setTmuxWindowActiveIndexOverride\(session, windowIndex, options = \{\}\)[\s\S]*refreshTabberPanelsForTmuxWindowChange\(\)/.test(source), 'Tabber repaints immediately when a known tmux sub-window target is selected');
    assert.ok(/function setTmuxWindowActiveIndexPending\(session, options = \{\}\)[\s\S]*refreshTabberPanelsForTmuxWindowChange\(\)/.test(source), 'Tabber repaints immediately when an unknown tmux sub-window target is pending');
    assert.ok(/function applyTmuxSignalActiveWindowsToTranscriptInfo\(payload = \{\}\)[\s\S]*updatePanelHeader\(session, transcriptMetadataState.payload\.sessions\?\.\[session\]\)[\s\S]*renderInfoPanel\(\);[\s\S]*refreshTabberPanelsForTmuxWindowChange\(\)/.test(source), 'probe-confirmed tmux sub-window readback repaints visible Tabber panels without waiting for the activity poll');
  });

  await testAsync('lightweight transcript refresh keeps existing YO!info branch rows', async () => {
    const api = loadYomux('', ['meta-preview']);
    const fullInfo = {
      session: 'meta-preview',
      panes: [{target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/repo/app'}],
      agents: [],
      window_metadata: [{window_index: '0', git: {root: '/repo/app', branch: 'feature/yoinfo'}}],
      project: {
        git: {
          root: '/repo/app',
          branch: 'feature/yoinfo',
          other_branches: {
            branches: [
              {name: 'feature/yoinfo', current: true, updated: 'now', updated_ts: 500, subject: 'keep branch metadata visible'},
            ],
          },
        },
        repos: [],
        pull_request: null,
        linear: [],
      },
      metadata_loading: false,
    };
    await api.applyTranscriptsPayloadForTest({session_order: ['meta-preview'], sessions: {'meta-preview': fullInfo}}, {refreshAuto: false, refreshContext: false, refreshActivity: false});
    assert.deepStrictEqual(canonical(api.infoBranchRows().map(row => row.branch)), ['feature/yoinfo']);

    const lightweightInfo = {
      session: 'meta-preview',
      panes: [{target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/repo/app/src'}],
      agents: [{kind: 'claude'}],
      window_metadata: [],
      project: {git: null, pull_request: null, linear: [], repos: [], loading: true},
      metadata_loading: true,
    };
    await api.applyTranscriptsPayloadForTest({metadata_loading: true, session_order: ['meta-preview'], sessions: {'meta-preview': lightweightInfo}}, {refreshAuto: false, refreshContext: false, refreshActivity: false});
    assert.deepStrictEqual(canonical(api.infoBranchRows().map(row => row.branch)), ['feature/yoinfo'], 'lightweight refresh does not blank the YO!info table');
    assert.equal(api.transcriptInfoForTest('meta-preview').metadata_loading, true, 'the merged session still records that fresh metadata is loading');
    assert.equal(api.transcriptInfoForTest('meta-preview').panes[0].current_path, '/repo/app/src', 'lightweight pane updates are still applied');

    const fullEmptyInfo = {
      ...lightweightInfo,
      project: {git: null, pull_request: null, linear: [], repos: []},
      metadata_loading: false,
    };
    await api.applyTranscriptsPayloadForTest({metadata_loading: false, session_order: ['meta-preview'], sessions: {'meta-preview': fullEmptyInfo}}, {refreshAuto: false, refreshContext: false, refreshActivity: false});
    assert.deepStrictEqual(canonical(api.infoBranchRows().map(row => row.branch)), [], 'a later full metadata payload can still clear rows when there is truly no branch metadata');
  });

  await testAsync('tmux sub-window direct failure rolls back optimistic metadata', async () => {
    const api = loadYomux('', ['meta-preview']);
    const info = {
      agents: [{kind: 'codex', pane_target: 'meta-preview:0.0'}, {kind: 'claude', pane_target: 'meta-preview:1.0'}],
      selected_pane: {target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/repo/codex'},
      panes: [
        {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/repo/codex'},
        {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'claude', command: 'claude', current_path: '/repo/claude'},
      ],
    };
    api.setTranscriptInfoForTest('meta-preview', info);
    api.setFetchForTest((url, options = {}) => {
      if (String(url).startsWith('/api/tmux-window')) return Promise.reject(new Error('tmux select failed'));
      if (String(url).startsWith('/api/fs/batch')) {
        const requests = JSON.parse(options.body || '{}').requests || [];
        return Promise.resolve(jsonResponse({responses: requests.map(request => ({id: request.id, ok: true, status: 200, payload: {path: request.path, entries: []}}))}));
      }
      return Promise.resolve(jsonResponse({entries: [], path: '/repo/claude'}));
    });

    api.tmuxWindowForTest('meta-preview', {windowIndex: '1'}, 'tmux sub-window 1:claude');
    assert.equal(api.terminalTabTitle('meta-preview', api.transcriptInfoForTest('meta-preview')), 'terminal: claude', 'direct click applies the known target-window metadata synchronously');

    await flushAsyncWork();
    await flushAsyncWork();

    assert.equal(api.tmuxWindowActiveIndexOverrideForTest('meta-preview'), undefined, 'failed direct select clears the optimistic target');
    const failedNavigation = api.tmuxWindowNavigationRecordForTest('meta-preview');
    assert.ok(failedNavigation.sequence > 0, 'failed direct selection retains its sequence so delayed work stays stale');
    assert.equal(failedNavigation.directTargetGuard, null, 'failed direct selection clears its target guard from the shared record');
    assert.equal(api.terminalTabTitle('meta-preview', api.transcriptInfoForTest('meta-preview')), 'terminal: codex', 'failed direct select restores the previous active-window metadata');
  });

  await testAsync('tmux sub-window explicit readback ignores stale active window', async () => {
    const api = loadYomux('', ['meta-preview']);
    const button0 = tmuxWindowButtonElement('meta-preview', '0', true);
    const button1 = tmuxWindowButtonElement('meta-preview', '1', false);
    api.testElementForId('body').appendChild(tmuxWindowBarElement('meta-preview', [button0, button1]));
    api.setTranscriptInfoForTest('meta-preview', {
      panes: [
        {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/repo/agent/src'},
        {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'bash', command: 'bash', current_path: '/tmp/shell'},
      ],
    });
    api.registerTerminalForTest('meta-preview', {focus() {}}, {readyState: WebSocket.OPEN, send() {}});
    assert.equal(api.handleTerminalDataForTest('meta-preview', '\x021'), true, 'Ctrl-b 1 sets an explicit optimistic target');
    assert.deepStrictEqual(activeTmuxWindowIndexesFromElement(api.testElementForId('body')), ['1'], 'explicit target is active immediately');
    api.setFetchForTest(() => Promise.resolve(jsonResponse({ok: true, windows: [{
      session: 'meta-preview',
      window_index: '0',
      active: true,
      panes: [{target: 'meta-preview:0.0', pane_id: 'meta-preview:0.0', pane_index: '0', window_index: '0', active: true, current_path: '/repo/agent/src', current_command: 'codex'}],
    }, {
      session: 'meta-preview',
      window_index: '1',
      active: false,
      panes: [{target: 'meta-preview:1.0', pane_id: 'meta-preview:1.0', pane_index: '0', window_index: '1', active: true, current_path: '/tmp/shell', current_command: 'bash'}],
    }]})));
    await api.scheduleTmuxWindowReadbackForTest('meta-preview', {delayMs: 0, clearActiveIndexOverride: true, expectedIndex: '1', attempt: 5});
    assert.deepStrictEqual(activeTmuxWindowIndexesFromElement(api.testElementForId('body')), ['1'], 'stale readback does not replace the explicit target');
    assert.equal(tmuxWindowButtonFromElement(api.testElementForId('body'), '0')?.classList.contains('active'), false, 'stale previous active window does not flash active');
    assert.equal(api.activeTmuxSignalWindowForSessionForTest('meta-preview')?.window_index, '1', 'cached tmux signals keep the explicit target active during stale direct-window readback');
  });

  await testAsync('tmux signals keep stale transcript metadata from repainting old active window', async () => {
    const api = loadYomux('', ['meta-preview']);
    const staleInfo = {
      agents: [{kind: 'codex', pane_target: 'meta-preview:0.0'}, {kind: 'claude', pane_target: 'meta-preview:1.0'}],
      selected_pane: {target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/repo/codex'},
      panes: [
        {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/repo/codex'},
        {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'claude', command: 'claude', current_path: '/repo/claude'},
      ],
    };
    api.setTranscriptInfoForTest('meta-preview', staleInfo);
    api.setFetchForTest((url, options = {}) => {
      if (String(url).startsWith('/api/fs/batch')) {
        const requests = JSON.parse(options.body || '{}').requests || [];
        return Promise.resolve(jsonResponse({responses: requests.map(request => ({id: request.id, ok: true, status: 200, payload: {path: request.path, entries: []}}))}));
      }
      if (String(url).startsWith('/api/activity')) return Promise.resolve(jsonResponse({activity: {}}));
      if (String(url).startsWith('/api/session-files')) return Promise.resolve(jsonResponse({session: 'meta-preview', files: [], repos: [], errors: [], loaded: true}));
      return Promise.resolve(jsonResponse({}));
    });
    api.applyTmuxSignalsPayloadForTest({windows: [{
      session: 'meta-preview',
      window_index: '0',
      active: false,
      panes: [{target: 'meta-preview:0.0', pane_id: 'meta-preview:0.0', pane_index: '0', window_index: '0', active: true, current_path: '/repo/codex', current_command: 'codex'}],
    }, {
      session: 'meta-preview',
      window_index: '1',
      active: true,
      panes: [{target: 'meta-preview:1.0', pane_id: 'meta-preview:1.0', pane_index: '0', window_index: '1', active: true, current_path: '/repo/claude', current_command: 'claude'}],
    }]});

    await api.applyTranscriptsPayloadForTest({session_order: ['meta-preview'], sessions: {'meta-preview': staleInfo}}, {refreshAuto: false, refreshContext: false, refreshActivity: false});

    assert.deepStrictEqual(activeTmuxWindowIndexesFromHtml(api.tmuxWindowBarHtml('meta-preview', api.transcriptInfoForTest('meta-preview'))), ['1'], 'stale transcript payloads are normalized through tmux-signals before repainting the window bar');
    assert.equal(api.terminalTabTitle('meta-preview', api.transcriptInfoForTest('meta-preview')), 'terminal: claude', 'stale transcript payloads do not revert the terminal title to the old active window');
  });

  await testAsync('tmux signal windows render before transcript discovery', async () => {
    const api = loadYomux('', ['meta-preview']);
    const info = {panes: [{window: '0', window_name: 'codex', window_active: true, active: true, process_label: 'codex'}]};
    api.setTmuxSignalStateForTest({windows: [{
      session: 'meta-preview',
      window_index: '0',
      window_name: 'codex',
      active: true,
      panes: [{pane_index: '0', target: 'meta-preview:0.0', active: true, current_command: 'codex'}],
    }, {
      session: 'meta-preview',
      window_index: '1',
      window_name: 'bash',
      active: false,
      panes: [{pane_index: '0', target: 'meta-preview:1.0', active: true, current_command: 'bash'}],
    }]});
    const html = api.tmuxWindowBarHtml('meta-preview', info);
    assert.ok(html.includes('data-window-index="0"') && html.includes('data-window-index="1"'), 'the next tmux-signals push adds a bare new window to the existing bar without waiting for transcript metadata');
  });

  await testAsync('successful tmux signal snapshots remove dead transcript sub-windows from the bar', async () => {
    const api = loadYomux('', ['meta-preview']);
    const staleInfo = {panes: [
      {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex'},
      {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'claude', command: 'claude'},
    ]};
    api.applyTmuxSignalsPayloadForTest({
      ok: true,
      sessions: {'meta-preview': {windows: ['meta-preview:0', 'meta-preview:1']}},
      windows: [
        {key: 'meta-preview:0', session: 'meta-preview', window_index: '0', active: true, panes: [{target: 'meta-preview:0.0', pane_id: 'meta-preview:0.0', pane_index: '0', active: true, current_command: 'codex'}]},
        {key: 'meta-preview:1', session: 'meta-preview', window_index: '1', active: false, panes: [{target: 'meta-preview:1.0', pane_id: 'meta-preview:1.0', pane_index: '0', active: true, current_command: 'claude'}]},
      ],
    });
    api.applyTmuxSignalsPayloadForTest({
      patch: true,
      collection: 'windows',
      changes: {},
      removed_keys: ['meta-preview:0'],
      fields: {
        ok: true,
        removed_window_keys: ['meta-preview:0'],
      },
      removed_fields: [],
    });

    const indexes = [...api.tmuxWindowBarHtml('meta-preview', staleInfo).matchAll(/data-window-index="([^"]+)"/g)].map(match => match[1]);
    assert.deepStrictEqual(indexes, ['1'], 'a successful tmux signal removal prunes the stale 0:codex transcript pane immediately');
  });

  test('last-window tmux signal patches retain the populated transcript fallback', () => {
    const api = loadYomux('', ['strip-repro']);
    const fallbackInfo = {panes: [{
      target: 'strip-repro:0.0',
      window: '0',
      pane: '0',
      window_name: 'claude',
      window_active: true,
      active: true,
      process_label: 'claude',
      command: 'claude',
    }]};
    api.applyTmuxSignalsPayloadForTest({
      ok: true,
      sessions: {'strip-repro': {windows: ['strip-repro:0'], activity_ts: 1723670000}},
      windows: [{
        key: 'strip-repro:0',
        session: 'strip-repro',
        window_index: '0',
        window_name: 'claude',
        active: true,
        panes: [{target: 'strip-repro:0.0', pane_id: 'strip-repro:0.0', pane_index: '0', active: true, current_command: 'claude'}],
      }],
    });
    api.applyTmuxSignalsPayloadForTest({
      patch: true,
      collection: 'windows',
      changes: {},
      removed_keys: ['strip-repro:0'],
      fields: {ok: true, removed_window_keys: ['strip-repro:0'], window_count: 0},
      removed_fields: [],
    });

    const signalState = api.tmuxSignalStateForTest();
    assert.deepStrictEqual(canonical(signalState.sessions['strip-repro']), {windows: ['strip-repro:0'], activity_ts: 1723670000}, 'the patch reproduction retains the session record');
    assert.deepStrictEqual(canonical(signalState.windows), [], 'the patch reproduction removes the last matching signal window');
    const html = api.tmuxWindowBarHtml('strip-repro', fallbackInfo);
    assert.ok(html.includes('data-tmux-window-bar="strip-repro"'), 'an empty signal override never suppresses the populated transcript fallback');
    assert.ok(html.includes('data-window-index="0"'), 'the fallback keeps the known tmux window visible');
  });

  test('empty tmux window overrides and rejected button records emit typed render diagnostics', () => {
    const api = loadYomux('', ['strip-diagnostic']);
    const fallbackInfo = {panes: [{target: 'strip-diagnostic:0.0', window: '0', pane: '0', window_name: 'claude', window_active: true, active: true, process_label: 'claude'}]};
    api.setTmuxSignalStateForTest({
      ok: true,
      sessions: {'strip-diagnostic': {windows: ['strip-diagnostic:malformed']}},
      windows: [{key: 'strip-diagnostic:malformed', session: 'strip-diagnostic', window_index: 'not-a-window', panes: []}],
    });
    assert.ok(api.tmuxWindowBarHtml('strip-diagnostic', fallbackInfo).includes('data-window-index="0"'), 'an override that cannot produce a window record retains the populated fallback');

    api.clearJsDebugEventsForTest();
    assert.equal(api.tmuxWindowButtonHtmlForTest({session: 'strip-diagnostic', numberLabel: '0', visibleName: ''}), '', 'a button without a visible name remains absent rather than rendering a placeholder');
    assert.equal(api.tmuxWindowBarHtml('strip-diagnostic', {panes: [{window: 'not-a-window'}]}), '', 'a malformed populated bar source remains absent rather than rendering a placeholder');
    const diagnostics = canonical(api.jsDebugEventsForTest().filter(event => event.type === 'render_diagnostic'));
    assert.deepStrictEqual(diagnostics.map(event => ({surface: event.surface, reason: event.reason})), [
      {surface: 'tmux-window-strip', reason: 'missing-visible-name'},
      {surface: 'tmux-window-strip', reason: 'no-window-records'},
    ], 'both rejected render paths retain a typed reason in the shared diagnostic owner');

    api.clearJsDebugEventsForTest();
    api.setTmuxSignalStateForTest({ok: true, sessions: {}, windows: []});
    assert.equal(api.tmuxWindowBarHtml('strip-diagnostic', {panes: []}), '', 'a genuinely empty source may render nothing');
    assert.deepStrictEqual(canonical(api.jsDebugEventsForTest().filter(event => event.type === 'render_diagnostic')), [], 'legitimate empty output is distinguishable by the absence of a failure diagnostic');
  });

  test('tmux signal rename patches replace old window keys without stranding session matches', () => {
    const api = loadYomux('', ['strip-old', 'strip-new']);
    api.applyTmuxSignalsPayloadForTest({
      ok: true,
      sessions: {'strip-old': {windows: ['strip-old:0']}},
      windows: [{key: 'strip-old:0', session: 'strip-old', window_index: '0', window_name: 'claude', active: true, panes: [{target: 'strip-old:0.0', pane_index: '0', active: true, current_command: 'claude'}]}],
    });
    api.applyTmuxSignalsPayloadForTest({
      patch: true,
      collection: 'windows',
      changes: {'strip-new:0': {key: 'strip-new:0', session: 'strip-new', window_index: '0', window_name: 'claude', active: true, panes: [{target: 'strip-new:0.0', pane_index: '0', active: true, current_command: 'claude'}]}},
      removed_keys: ['strip-old:0'],
      fields: {ok: true, sessions: {'strip-new': {windows: ['strip-new:0']}}},
      removed_fields: [],
    });

    const state = api.tmuxSignalStateForTest();
    assert.deepStrictEqual(canonical(state.windows.map(windowRecord => ({key: windowRecord.key, session: windowRecord.session}))), [{key: 'strip-new:0', session: 'strip-new'}], 'the keyed patch removes the stale name and installs the renamed window atomically');
    assert.deepStrictEqual(canonical(state.sessions), {'strip-new': {windows: ['strip-new:0']}}, 'the patch replaces the session roster with the renamed identity');
    assert.ok(api.tmuxWindowBarHtml('strip-new', {panes: []}).includes('data-window-index="0"'), 'string matching resolves the renamed window because no stale record is stranded');
  });

  await testAsync('direct tmux sub-window clicks do not bounce through stale transcript or partial signal pushes', async () => {
    const api = loadYomux('', ['meta-preview']);
    const button0 = tmuxWindowButtonElement('meta-preview', '0', true);
    const button1 = tmuxWindowButtonElement('meta-preview', '1', false);
    api.testElementForId('body').appendChild(tmuxWindowBarElement('meta-preview', [button0, button1]));
    const staleInfo = {
      agents: [{kind: 'codex', pane_target: 'meta-preview:0.0'}, {kind: 'claude', pane_target: 'meta-preview:1.0'}],
      selected_pane: {target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/repo/codex'},
      panes: [
        {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/repo/codex'},
        {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'claude', command: 'claude', current_path: '/repo/claude'},
      ],
    };
    api.setTranscriptInfoForTest('meta-preview', staleInfo);
    api.setFetchForTest((url, options = {}) => {
      if (String(url).startsWith('/api/tmux-window')) return new Promise(() => {});
      if (String(url).startsWith('/api/fs/batch')) {
        const requests = JSON.parse(options.body || '{}').requests || [];
        return Promise.resolve(jsonResponse({responses: requests.map(request => ({id: request.id, ok: true, status: 200, payload: {path: request.path, entries: []}}))}));
      }
      if (String(url).startsWith('/api/activity')) return Promise.resolve(jsonResponse({activity: {}}));
      if (String(url).startsWith('/api/session-files')) return Promise.resolve(jsonResponse({session: 'meta-preview', files: [], repos: [], errors: [], loaded: true}));
      return Promise.resolve(jsonResponse({}));
    });

    api.tmuxWindowForTest('meta-preview', {windowIndex: '1'}, 'tmux sub-window 1:claude');
    assert.deepStrictEqual(activeTmuxWindowIndexesFromElement(api.testElementForId('body')), ['1'], 'the direct target is active immediately after click');
    await api.applyTranscriptsPayloadForTest({session_order: ['meta-preview'], sessions: {'meta-preview': staleInfo}}, {refreshAuto: false, refreshContext: false, refreshActivity: false});
    assert.deepStrictEqual(activeTmuxWindowIndexesFromHtml(api.tmuxWindowBarHtml('meta-preview', api.transcriptInfoForTest('meta-preview'))), ['1'], 'a stale transcript push cannot repaint the old active tmux sub-window while a direct target is pending');
    assert.equal(api.terminalTabTitle('meta-preview', api.transcriptInfoForTest('meta-preview')), 'terminal: claude', 'the terminal label stays on the direct target while stale transcript data is pending');

    api.applyTmuxSignalsPayloadForTest({windows: [{
      session: 'meta-preview',
      window_index: '0',
      active: true,
      panes: [{target: 'meta-preview:0.0', pane_id: 'meta-preview:0.0', pane_index: '0', window_index: '0', active: true, current_path: '/repo/codex', current_command: 'codex'}],
    }]});

    assert.equal(api.activeTmuxSignalWindowForSessionForTest('meta-preview'), null, 'a partial stale signal payload is treated as unconfirmed while the target window is missing');
    assert.deepStrictEqual(activeTmuxWindowIndexesFromElement(api.testElementForId('body')), ['1'], 'partial stale signal pushes keep the direct target button active');
    assert.equal(tmuxWindowButtonFromElement(api.testElementForId('body'), '0')?.classList.contains('active'), false, 'partial stale signal pushes do not flash the old button active');
    assert.deepStrictEqual(activeTmuxWindowIndexesFromHtml(api.tmuxWindowBarHtml('meta-preview', api.transcriptInfoForTest('meta-preview'))), ['1'], 'partial stale signal pushes do not repaint generated window bars back to the old active window');
  });

  await testAsync('direct tmux sub-window target survives stale in-place button bar refresh', async () => {
    const api = loadYomux('', ['meta-preview']);
    const button0 = tmuxWindowButtonElement('meta-preview', '0', true);
    const button1 = tmuxWindowButtonElement('meta-preview', '1', false);
    api.testElementForId('body').appendChild(tmuxWindowBarElement('meta-preview', [button0, button1]));
    const staleInfo = {
      agents: [{kind: 'codex', pane_target: 'meta-preview:0.0'}, {kind: 'claude', pane_target: 'meta-preview:1.0'}],
      selected_pane: {target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/repo/codex'},
      panes: [
        {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/repo/codex'},
        {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'claude', command: 'claude', current_path: '/repo/claude'},
      ],
    };
    api.setTranscriptInfoForTest('meta-preview', staleInfo);
    api.setFetchForTest(url => {
      if (String(url).startsWith('/api/tmux-window')) return new Promise(() => {});
      return Promise.resolve(jsonResponse({}));
    });

    api.tmuxWindowForTest('meta-preview', {windowIndex: '1'}, 'tmux sub-window 1:claude');
    assert.deepStrictEqual(activeTmuxWindowIndexesFromElement(api.testElementForId('body')), ['1'], 'direct click marks 1:claude active before the POST settles');

    api.updatePanelWindowStepButtonsForTest('meta-preview', staleInfo);

    assert.deepStrictEqual(activeTmuxWindowIndexesFromElement(api.testElementForId('body')), ['1'], 'stale header refresh cannot replace the button bar with 0:codex active');
  });

  await testAsync('direct tmux sub-window readback only confirms from raw tmux active state', async () => {
    const api = loadYomux('', ['meta-preview'], 'http:', 'Linux x86_64', 'admin', {fireTimeoutDelays: [80]});
    const staleInfo = {
      agents: [{kind: 'codex', pane_target: 'meta-preview:0.0'}, {kind: 'claude', pane_target: 'meta-preview:1.0'}],
      selected_pane: {target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/repo/codex'},
      panes: [
        {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/repo/codex'},
        {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'claude', command: 'claude', current_path: '/repo/claude'},
      ],
    };
    const staleSignals = {ok: true, windows: [{
      session: 'meta-preview',
      window_index: '0',
      active: true,
      panes: [{target: 'meta-preview:0.0', pane_id: 'meta-preview:0.0', pane_index: '0', window_index: '0', active: true, current_path: '/repo/codex', current_command: 'codex'}],
    }, {
      session: 'meta-preview',
      window_index: '1',
      active: false,
      panes: [{target: 'meta-preview:1.0', pane_id: 'meta-preview:1.0', pane_index: '0', window_index: '1', active: true, current_path: '/repo/claude', current_command: 'claude'}],
    }]};
    const requests = [];
    api.setTranscriptInfoForTest('meta-preview', staleInfo);
    api.setFetchForTest((url, options = {}) => {
      requests.push(String(url));
      if (String(url).startsWith('/api/tmux-window')) return Promise.resolve(jsonResponse({ok: true}));
      if (String(url).startsWith('/api/tmux-signals')) return Promise.resolve(jsonResponse(staleSignals));
      if (String(url).startsWith('/api/fs/batch')) {
        const batchRequests = JSON.parse(options.body || '{}').requests || [];
        return Promise.resolve(jsonResponse({responses: batchRequests.map(request => ({id: request.id, ok: true, status: 200, payload: {path: request.path, entries: []}}))}));
      }
      if (String(url).startsWith('/api/activity')) return Promise.resolve(jsonResponse({activity: {}}));
      if (String(url).startsWith('/api/session-files')) return Promise.resolve(jsonResponse({session: 'meta-preview', files: [], repos: [], errors: [], loaded: true}));
      return Promise.resolve(jsonResponse({}));
    });

    api.tmuxWindowForTest('meta-preview', {windowIndex: '1'}, 'tmux sub-window 1:claude');
    assert.equal(api.terminalTabTitle('meta-preview', api.transcriptInfoForTest('meta-preview')), 'terminal: claude', 'the direct click still applies the optimistic target immediately');
    for (let i = 0; i < 20; i += 1) await flushAsyncWork();

    assert.ok(requests.filter(url => url.startsWith('/api/tmux-signals')).length > 1, 'stale raw tmux signals keep readback retrying instead of falsely confirming');
    assert.equal(api.tmuxWindowActiveIndexOverrideForTest('meta-preview'), '1', 'stale raw tmux signals do not clear the optimistic direct-window target');
    await api.applyTranscriptsPayloadForTest({session_order: ['meta-preview'], sessions: {'meta-preview': staleInfo}}, {refreshAuto: false, refreshContext: false, refreshActivity: false});
    assert.deepStrictEqual(activeTmuxWindowIndexesFromHtml(api.tmuxWindowBarHtml('meta-preview', api.transcriptInfoForTest('meta-preview'))), ['1'], 'the held optimistic target keeps stale metadata from repainting the old window after delayed readback');
    assert.equal(api.terminalTabTitle('meta-preview', api.transcriptInfoForTest('meta-preview')), 'terminal: claude', 'the terminal tab label does not bounce back to the old process after stale delayed readback');
  });

  await testAsync('confirmed direct tmux sub-window target ignores delayed stale signal snapshots', async () => {
    const api = loadYomux('', ['meta-preview'], 'http:', 'Linux x86_64', 'admin', {fireTimeoutDelays: [4000]});
    const staleInfo = {
      agents: [{kind: 'codex', pane_target: 'meta-preview:0.0'}, {kind: 'claude', pane_target: 'meta-preview:1.0'}],
      selected_pane: {target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/repo/codex'},
      panes: [
        {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/repo/codex'},
        {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'claude', command: 'claude', current_path: '/repo/claude'},
      ],
    };
    const confirmedSignals = {ok: true, generated_at: Date.now() / 1000, windows: [{
      session: 'meta-preview',
      window_index: '0',
      active: false,
      panes: [{target: 'meta-preview:0.0', pane_id: 'meta-preview:0.0', pane_index: '0', window_index: '0', active: true, current_path: '/repo/codex', current_command: 'codex'}],
    }, {
      session: 'meta-preview',
      window_index: '1',
      active: true,
      panes: [{target: 'meta-preview:1.0', pane_id: 'meta-preview:1.0', pane_index: '0', window_index: '1', active: true, current_path: '/repo/claude', current_command: 'claude'}],
    }]};
    const oldStaleSignals = {ok: true, generated_at: 1, windows: [{
      session: 'meta-preview',
      window_index: '0',
      active: true,
      panes: [{target: 'meta-preview:0.0', pane_id: 'meta-preview:0.0', pane_index: '0', window_index: '0', active: true, current_path: '/repo/codex', current_command: 'codex'}],
    }, {
      session: 'meta-preview',
      window_index: '1',
      active: false,
      panes: [{target: 'meta-preview:1.0', pane_id: 'meta-preview:1.0', pane_index: '0', window_index: '1', active: true, current_path: '/repo/claude', current_command: 'claude'}],
    }]};
    const untimestampedStaleSignals = {...oldStaleSignals};
    delete untimestampedStaleSignals.generated_at;
    const requests = [];
    api.setTranscriptInfoForTest('meta-preview', staleInfo);
    api.setFetchForTest((url, options = {}) => {
      requests.push(String(url));
      if (String(url).startsWith('/api/tmux-window')) return Promise.resolve(jsonResponse({ok: true}));
      if (String(url).startsWith('/api/tmux-signals')) return Promise.resolve(jsonResponse(confirmedSignals));
      if (String(url).startsWith('/api/fs/batch')) {
        const batchRequests = JSON.parse(options.body || '{}').requests || [];
        return Promise.resolve(jsonResponse({responses: batchRequests.map(request => ({id: request.id, ok: true, status: 200, payload: {path: request.path, entries: []}}))}));
      }
      if (String(url).startsWith('/api/activity')) return Promise.resolve(jsonResponse({activity: {}}));
      if (String(url).startsWith('/api/session-files')) return Promise.resolve(jsonResponse({session: 'meta-preview', files: [], repos: [], errors: [], loaded: true}));
      return Promise.resolve(jsonResponse({}));
    });

    api.tmuxWindowForTest('meta-preview', {windowIndex: '1'}, 'tmux sub-window 1:claude');
    for (let i = 0; i < 12; i += 1) await flushAsyncWork();

    assert.equal(api.tmuxWindowActiveIndexOverrideForTest('meta-preview'), undefined, 'confirmed direct target can release the short pressed-button override');
    api.applyTmuxSignalsPayloadForTest(untimestampedStaleSignals);
    assert.deepStrictEqual(activeTmuxWindowIndexesFromHtml(api.tmuxWindowBarHtml('meta-preview', api.transcriptInfoForTest('meta-preview'))), ['1'], 'an untimestamped delayed tmux signal cannot repaint the previous active window after the override clears');
    assert.equal(api.terminalTabTitle('meta-preview', api.transcriptInfoForTest('meta-preview')), 'terminal: claude', 'an untimestamped delayed tmux signal does not bounce the terminal label back to Codex');
    api.applyTmuxSignalsPayloadForTest(oldStaleSignals);
    await api.applyTranscriptsPayloadForTest({session_order: ['meta-preview'], sessions: {'meta-preview': staleInfo}}, {refreshAuto: false, refreshContext: false, refreshActivity: false});

    assert.deepStrictEqual(activeTmuxWindowIndexesFromHtml(api.tmuxWindowBarHtml('meta-preview', api.transcriptInfoForTest('meta-preview'))), ['1'], 'an older delayed tmux signal cannot repaint the previous active window after the override clears');
    assert.equal(api.terminalTabTitle('meta-preview', api.transcriptInfoForTest('meta-preview')), 'terminal: claude', 'an older delayed tmux signal does not bounce the terminal label back to Codex');
    assert.ok(requests.some(url => url.startsWith('/api/tmux-signals')), 'the test exercised the direct-window signal readback path');
  });

  await testAsync('newer direct tmux sub-window clicks ignore older delayed readbacks', async () => {
    const api = loadYomux('', ['meta-preview']);
    const staleInfo = {
      agents: [{kind: 'codex', pane_target: 'meta-preview:0.0'}, {kind: 'claude', pane_target: 'meta-preview:1.0'}],
      selected_pane: {target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/repo/codex'},
      panes: [
        {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/repo/codex'},
        {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'claude', command: 'claude', current_path: '/repo/claude'},
      ],
    };
    const postResolves = [];
    const requests = [];
    api.setTranscriptInfoForTest('meta-preview', staleInfo);
    api.setFetchForTest((url, options = {}) => {
      requests.push(String(url));
      if (String(url).startsWith('/api/tmux-window')) {
        return new Promise(resolve => postResolves.push(() => resolve(jsonResponse({ok: true}))));
      }
      if (String(url).startsWith('/api/tmux-signals')) {
        return Promise.resolve(jsonResponse({ok: true, windows: [{
          session: 'meta-preview',
          window_index: '0',
          active: true,
          panes: [{target: 'meta-preview:0.0', pane_id: 'meta-preview:0.0', pane_index: '0', window_index: '0', active: true, current_path: '/repo/codex', current_command: 'codex'}],
        }, {
          session: 'meta-preview',
          window_index: '1',
          active: false,
          panes: [{target: 'meta-preview:1.0', pane_id: 'meta-preview:1.0', pane_index: '0', window_index: '1', active: true, current_path: '/repo/claude', current_command: 'claude'}],
        }]}));
      }
      if (String(url).startsWith('/api/fs/batch')) {
        const batchRequests = JSON.parse(options.body || '{}').requests || [];
        return Promise.resolve(jsonResponse({responses: batchRequests.map(request => ({id: request.id, ok: true, status: 200, payload: {path: request.path, entries: []}}))}));
      }
      if (String(url).startsWith('/api/activity')) return Promise.resolve(jsonResponse({activity: {}}));
      if (String(url).startsWith('/api/session-files')) return Promise.resolve(jsonResponse({session: 'meta-preview', files: [], repos: [], errors: [], loaded: true}));
      return Promise.resolve(jsonResponse({}));
    });

    api.tmuxWindowForTest('meta-preview', {windowIndex: '0'}, 'tmux sub-window 0:codex');
    api.tmuxWindowForTest('meta-preview', {windowIndex: '1'}, 'tmux sub-window 1:claude');
    assert.equal(api.tmuxWindowActiveIndexOverrideForTest('meta-preview'), '1', 'latest direct click owns the optimistic target');
    const latestNavigation = api.tmuxWindowNavigationRecordForTest('meta-preview');
    assert.ok(latestNavigation.sequence >= 2, 'each direct click advances the one shared transaction sequence');
    assert.equal(latestNavigation.directTargetGuard.sequence, latestNavigation.sequence, 'the latest target guard and sequence remain one transaction');
    assert.equal(api.terminalTabTitle('meta-preview', api.transcriptInfoForTest('meta-preview')), 'terminal: claude', 'latest direct click shows Claude before readback');

    postResolves[0]();
    for (let i = 0; i < 8; i += 1) await flushAsyncWork();

    assert.equal(api.tmuxWindowActiveIndexOverrideForTest('meta-preview'), '1', 'older POST completion cannot confirm the previous window over the latest click');
    assert.equal(api.terminalTabTitle('meta-preview', api.transcriptInfoForTest('meta-preview')), 'terminal: claude', 'older delayed readback does not bounce the button label back to Codex');
    assert.equal(requests.filter(url => url.startsWith('/api/tmux-signals')).length, 0, 'stale POST completion is ignored before it can start a readback');
  });

  await testAsync('tmux sub-window relative readback lands on backend active window', async () => {
    const api = loadYomux('', ['meta-preview']);
    api.setTranscriptInfoForTest('meta-preview', {
      selected_pane: {target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/repo/agent/src'},
      panes: [
        {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/repo/agent/src'},
        {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'bash', command: 'bash', current_path: '/tmp/shell'},
      ],
    });
    const requests = [];
    api.setFetchForTest((url, options = {}) => {
      requests.push({url: String(url), method: options.method || 'GET'});
      return Promise.resolve(jsonResponse({ok: true, windows: [{
        session: 'meta-preview',
        window_index: '0',
        active: false,
        panes: [{target: 'meta-preview:0.0', pane_id: 'meta-preview:0.0', pane_index: '0', window_index: '0', active: true, current_path: '/repo/agent/src', current_command: 'codex'}],
      }, {
        session: 'meta-preview',
        window_index: '1',
        window_name: 'bash',
        active: true,
        panes: [{target: 'meta-preview:1.0', pane_id: 'meta-preview:1.0', pane_index: '0', window_index: '1', active: true, current_path: '/tmp/shell', current_command: 'bash'}],
      }]}));
    });

    await api.scheduleTmuxWindowReadbackForTest('meta-preview', {delayMs: 0});

    assert.deepStrictEqual(requests.filter(request => request.url.startsWith('/api/tmux-signals')), [{url: '/api/tmux-signals?force=1&session=meta-preview', method: 'GET'}], 'relative window navigation readback uses the session-scoped lightweight tmux signal endpoint once');
    assert.deepStrictEqual(requests.filter(request => request.url.startsWith('/api/session-metadata') || request.url.startsWith('/api/transcripts')), [], 'relative window navigation readback does not wait on session metadata');
    assert.deepStrictEqual(activeTmuxWindowIndexesFromHtml(api.tmuxWindowBarHtml('meta-preview', api.transcriptInfoForTest('meta-preview'))), ['1'], 'relative window navigation lands on the backend window_active value');
    assert.equal(api.transcriptInfoForTest('meta-preview').selected_pane.current_path, '/tmp/shell', 'relative window navigation updates the selected pane path from tmux signals');
  });

  await testAsync('tmux window switch reveals on select success plus painted frame; stale sequences and control frames are inert', async () => {
    const api = loadYomux('', ['meta-preview']);
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    api.setTranscriptInfoForTest('meta-preview', {
      agents: [{kind: 'codex', pane_target: 'meta-preview:0.0'}, {kind: 'claude', pane_target: 'meta-preview:1.0'}],
      selected_pane: {target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/repo/codex'},
      panes: [
        {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/repo/codex'},
        {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'claude', command: 'claude', current_path: '/repo/claude'},
      ],
    });
    const frames = [];
    const writes = [];
    let writeCallback = null;
    const term = {focus() {}, write(data, callback) { writes.push(typeof data === 'string' ? data : new TextDecoder().decode(data)); writeCallback = callback || null; }};
    const socket = {readyState: WebSocket.OPEN, send(message) { frames.push(JSON.parse(message)); }};
    api.registerTerminalForTest('meta-preview', term, socket);
    let releasePost = null;
    api.setFetchForTest(url => {
      if (String(url).startsWith('/api/tmux-window')) return new Promise(resolve => { releasePost = resolve; });
      if (String(url).startsWith('/api/tmux-signals')) return new Promise(() => {}); // NEVER answered: readback must not gate the reveal
      return Promise.resolve(jsonResponse({}));
    });
    const binaryFrame = text => new TextEncoder().encode(text).buffer;

    api.tmuxWindowForTest('meta-preview', {windowIndex: '1'}, 'tmux sub-window 1:claude');
    let record = api.tmuxWindowNavigationRecordForTest('meta-preview');
    assert.equal(record.switchLoading?.phase, 'requested', 'a direct switch begins a requested loading transaction in the shared navigation record');
    assert.equal(record.switchLoading?.sequence, record.sequence, 'the loading transaction shares the one navigation sequence');
    assert.ok(String(record.switchLoading?.targetLabel || '').includes('1:claude'), 'the loading transaction names the exact index:name target');

    // Pre-confirmation is the ONLY window the mask must cover: old-window frames keep flowing
    // into xterm but cannot advance or clear the transaction.
    api.processTerminalSocketFrameForTest('meta-preview', binaryFrame('OLD-WINDOW-BYTES'));
    record = api.tmuxWindowNavigationRecordForTest('meta-preview');
    assert.equal(record.switchLoading?.phase, 'requested', 'old-window PTY frames cannot advance or clear a requested switch transaction');
    assert.ok(writes.some(text => text.includes('OLD-WINDOW-BYTES')), 'hidden PTY bytes keep flowing into xterm behind the mask');

    // POST success IS the confirmation (select-window is synchronous): no readback, no refresh
    // request, no acknowledgement ceremony sits between tmux switching and the reveal.
    releasePost(jsonResponse({ok: true}));
    for (let i = 0; i < 8; i += 1) await flushAsyncWork();
    record = api.tmuxWindowNavigationRecordForTest('meta-preview');
    assert.equal(record.switchLoading?.phase, 'confirmed', 'select success confirms the transaction with the signals readback UNANSWERED');
    assert.equal(frames.filter(frame => frame.type === 'refresh' && frame.txn !== undefined).length, 0, 'no transaction refresh request is sent — the ceremony is gone');

    // A structured control text frame from a newer backend is consumed, never written to xterm.
    api.processTerminalSocketFrameForTest('meta-preview', JSON.stringify({type: 'refresh-ack', txn: 999}));
    assert.equal(writes.some(text => text.includes('refresh-ack')), false, 'control text frames are never written to xterm');

    // The next painted binary frame reveals.
    writeCallback = null;
    api.processTerminalSocketFrameForTest('meta-preview', binaryFrame('NEW-WINDOW-BYTES'));
    assert.equal(typeof writeCallback, 'function', 'the revealing binary frame uses the xterm write-completion callback');
    writeCallback();
    assert.equal(api.tmuxWindowNavigationRecordForTest('meta-preview').switchLoading, null, 'the painted transaction clears the shared loading record');
    assert.ok(writes.some(text => text.includes('NEW-WINDOW-BYTES')), 'the revealing frame was consumed by xterm');

    assert.ok(/function processTerminalSocketFrame\(session, item, data\)[\s\S]*consumeTerminalControlMessage\(session, data\)[\s\S]*data instanceof ArrayBuffer/.test(source), 'control text frames are consumed before binary PTY routing in one frame-processing owner');
    assert.ok(/function clearTerminalConnectionState\(session, options = \{\}\)[\s\S]{0,600}terminalConnectionMaskStates/.test(source), 'generic socket open/output clears cannot lift a sequenced switching mask');
    assert.ok(/beginTmuxWindowSwitchPaintBarrier\(session, \{sequence\}\)/.test(source), 'both switch paths confirm through the one paint-barrier owner');
    assert.ok(/tmuxWindowSwitchPaintCapMs/.test(source), 'the already-repainted case reveals after the named shared paint cap');
    assert.equal((source.match(/const tmuxWindowNavigationRecords = new Map\(\)/g) || []).length, 1, 'switch loading state lives in the one shared navigation record map');
    for (const retired of ['tmuxWindowSwitchLoadings', 'terminalSwitchStates', 'tmuxWindowLoadingControllers', 'armTmuxWindowSwitchAckFallback', 'sendTmuxWindowSwitchRefresh', "'refresh-acknowledged'"]) {
      assert.equal(source.includes(retired), false, `${retired} cannot return: the reveal has no parallel state source and no ack ceremony`);
    }
  });

  test('attention notifications use shared routing and policy', () => {
    loadYomux();
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    const toastCss = fs.readFileSync('static_src/css/yomux/50_terminal_file_tree.css', 'utf8');
    const start = source.indexOf('function showAttentionAlert(');
    const end = source.indexOf('function dismissAttentionAlertsForSession(', start);
    assert.ok(start > 0 && end > start, 'could not locate showAttentionAlert body');
    const body = source.slice(start, end);
    assert.ok(body.includes("emitNotification('sessionAttention'"), 'attention notifications route through the shared event emitter');
    assert.ok(source.includes("sessionAttention: Object.freeze({scope: 'global'"), 'attention notifications use the global rail policy');
    assert.ok(source.includes('function compactNotificationTitle('), 'notification/toast titles use one compact title helper');
    assert.ok(body.includes('attentionToastTitle(session, state)'), 'attention toasts name the exact session and tmux window through one title helper');
    assert.ok(body.includes('attentionToastLine(session, state)'), 'attention toasts route their body through the shared agent-status message renderer');
    assert.ok(body.includes('focusAgentToastTarget(session, attentionToastAgent(session, state)?.agent)'), 'clicking an attention toast follows the shared direct tmux-window route');
    assert.ok(source.includes('function attentionToastLine(session, state)'), 'attention toast status content has one shared renderer');
    assert.ok(source.includes('tmuxPaneTabTokenHtml(session, {'), 'attention toast status content reuses the shared session Tab renderer');
    assert.ok(source.includes('tmuxWindowButtonHtml({'), 'attention toast status content reuses the tmux sub-window button renderer');
    assert.ok(source.includes("marker.className = 'attention-toast-controls'"), 'attention toast keeps its shared Tab and sub-window controls in one wrapping row');
    assert.ok(source.includes("classes: ['attention-toast-agent-button']"), 'attention toast status content uses the shared stop/pause-plus-agent button styling');
    assert.ok(source.includes('function pauseToastRemoval(id, node, reason)'), 'hover/focus pauses the shared toast removal timer');
    assert.ok(source.includes("node.addEventListener('pointerenter', () => pauseToastRemoval(id, node, 'Pointer'))"), 'hovering a toast pauses its countdown');
    assert.ok(source.includes("node.addEventListener('pointerleave', () => resumeToastRemoval(id, node, 'Pointer'))"), 'leaving a toast resumes its countdown');
    assert.ok(source.includes('node.dataset.toastPausePointer || node.dataset.toastPauseFocus'), 'overlapping pointer and keyboard focus do not prematurely resume a toast');
    assert.ok(source.includes('function sessionNotificationScope(session)'), 'session attention notifications enrich the compact scope through one helper');
    assert.ok(source.includes('sessionTabDescription(session, transcriptMetadataState.payload.sessions?.[session])'), 'session attention notifications include the same concise description used by tabs');
    assert.equal(source.includes('YOmux - ${serverHostname}: ${sessionLabel(session)} ${state.label}'), false, 'attention notifications drop verbose host-prefixed titles');
    assert.equal(source.includes('YOmux - ${serverHostname}: ${message}'), false, 'watched-PR browser notifications drop verbose host-prefixed titles');
    assert.ok(source.includes("compactNotificationTitle(sessionLabel(session), t('tab.terminal.short'), {inApp: true})"), 'terminal connection toasts use the shared localized in-app title path without redundant external app context');
    assert.ok(source.includes("emitNotification('notificationTest'"), 'the notification test uses the shared event emitter');
    assert.ok(source.includes("systemTitle: t('notify.testTitle', {host: serverHostname})"), 'the browser-to-OS notification test keeps the branded host title');
    assert.ok(source.includes('function renderBrowserAppIconDataUrl(options = {})'), 'favicon and OS notifications share one app-icon renderer');
    assert.ok(source.includes('return renderBrowserAppIconDataUrl({count, showBadge: true})'), 'the favicon enables the activity-count badge through the shared renderer');
    assert.ok(source.includes('renderBrowserAppIconDataUrl({size: 192, showBadge: false})'), 'OS notifications use a badge-free 192px icon through the shared renderer');
    assert.ok(source.includes("new Notification(title, icon ? {icon, ...notificationOptions} : notificationOptions)"), 'the shared OS-notification boundary applies the icon to every notification');
    assert.ok(/function notificationTargetIsFocused\(item\)[\s\S]*itemIsActivePaneTab\(target\)[\s\S]*focusedPanelItem === target \|\| focusedTerminal === target/.test(source), 'one exact-target focus classifier acknowledges only the pane the user is actually focused in');
    assert.ok(/function dismissNotificationsForTarget\(item, options = \{\}\)[\s\S]*toastTargetItem[\s\S]*browserNotificationsByTarget/.test(source), 'focusing a target Tab dismisses both its in-app and system notifications through one owner');
    assert.ok(/function maybeNotifyWorkingAgentTransition\(session, agentKey, tone, options = \{\}\)[\s\S]*notificationTargetIsFocused\(session\)[\s\S]*dismissNotificationsForTarget\(session\)[\s\S]*return false[\s\S]*emitNotification\(tone === 'attention' \? 'agentAttention' : 'agentDone'/.test(source), 'RUN-to-stop/pause notifications are suppressed before either delivery path when their exact Tab is focused');
    const notificationApi = loadYomux('', ['1']);
    const definitions = notificationApi.notificationEventDefinitionsForTest();
    const expectedNotificationPolicies = {
      sessionAttention: ['global', 'session'], agentAttention: ['global', 'session'], agentDone: ['global', 'session'], terminalConnection: ['global', 'session'],
      chatMessage: ['global', 'chat'], yoagentJob: ['global', 'session'], watchedPullRequest: ['global', undefined], runtimeCompatibility: ['global', undefined], update: ['global', undefined], indexCoverage: ['global', undefined], statsResolution: ['global', undefined], startupTip: ['global', undefined], notificationTest: ['global', undefined], commandNotice: ['global', undefined],
      uploadResult: ['pane', 'session'], fileTransfer: ['pane', 'operation'], fileOpen: ['pane', 'finder'], yoloRules: ['pane', 'preferences'], previewOpen: ['pane', 'operation'],
    };
    for (const [event, [scope, target]] of Object.entries(expectedNotificationPolicies)) {
      assert.equal(definitions[event]?.scope, scope, `${event} has one declared scope`);
      assert.equal(definitions[event]?.target, target, `${event} has one declared target owner`);
    }
    assert.equal(typeof definitions.uploadResult?.deliver, 'function', 'the specialized upload renderer is dispatched through its registry row rather than a parallel producer path');
    assert.equal(Object.keys(definitions).length, Object.keys(expectedNotificationPolicies).length, 'the policy matrix has no undocumented notification event');
    let coverageToastOptions = null;
    notificationApi.setShowToastForTest((_title, _lines, options = {}) => {
      coverageToastOptions = options;
      return notificationApi.testElementForId('index-coverage-toast');
    });
    notificationApi.emitNotificationForTest('indexCoverage', {
      key: '/repo',
      title: 'Partial index',
      lines: ['The file limit was reached.'],
    });
    assert.equal(coverageToastOptions?.persistent, true, 'index coverage warnings request dismiss-only persistence at the shared toast boundary');
    assert.equal(definitions.indexCoverage?.dismissOnly, true, 'the index coverage policy requires explicit dismissal');
    assert.ok(/if \(options\.persistent !== true\) scheduleToastRemoval/.test(source), 'persistent toasts have no removal timer');
    assert.ok(/options\.persistent === true[\s\S]*keepButton\.hidden = true/.test(source), 'dismiss-only warnings hide Keep while retaining the shared X control');
    assert.ok(/\.toast\[data-toast-persistent="true"\] \.toast-line::after[\s\S]*display:\s*none/.test(toastCss), 'dismiss-only warnings hide the countdown bar entirely');
    notificationApi.clearFileIndexPartialWarningsForTest();
    assert.equal(notificationApi.showFileIndexPartialCoverageWarningForTest('/repo', {count: 100000, max_files: 100000}), true, 'the first partial-coverage report warns');
    assert.equal(notificationApi.showFileIndexPartialCoverageWarningForTest('/repo', {count: 100000, max_files: 100000}), false, 'repeated status polls do not recreate a dismissed warning');
    notificationApi.setDocumentVisibilityForTest('visible');
    notificationApi.setFocusedTerminal('1');
    assert.equal(notificationApi.notificationTargetIsFocusedForTest('1'), true, 'the focused session is acknowledged before a transition notification is delivered');
    notificationApi.clearFocusedTerminal('1');
    assert.equal(notificationApi.notificationTargetIsFocusedForTest('1'), false, 'a transient terminal blur no longer suppresses a notification without an actual focused target');
    notificationApi.setTranscriptInfoForTest('1', {
      selected_pane: {current_path: '/home/test/yolomux.dev8001'},
      project: {
        git: {branch: 'keivenchang/ABC-2239__notify-title-desc', root: '/home/test/yolomux.dev8001'},
        pull_request: {number: 10851, title: 'fix: show attention notification description'},
      },
    });
    assert.equal(notificationApi.sessionNotificationTitleForTest('1', {label: 'Needs input'}), 'YOmux[1 fix: show attention notification description] Needs input', 'attention notification title includes session number plus tab description');
    assert.equal(notificationApi.sessionNotificationTitleForTest('1', {label: 'Needs input'}, {inApp: true}), 'Needs input', 'in-page attention title omits redundant YOmux and session context');
    notificationApi.setAutoApproveStateForTest('1', {agent_windows: [{kind: 'claude', state: 'approval', window_index: 0, window_label: '0:claude', screen_text: 'Do you want to proceed?'}]});
    const attentionState = notificationApi.sessionState('1');
    const attentionLine = notificationApi.attentionToastLineForTest('1', attentionState);
    assert.equal(attentionLine.text, 'Do you want to proceed?', 'the attention toast does not repeat the agent label beside its status button');
    assert.equal(typeof attentionLine.render, 'function', 'the attention toast renders the shared stop/pause-plus-agent status button');
    assert.equal(JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'))['upload.resultTitle'], '{session} upload', 'upload toast titles omit the redundant YOmux host prefix');
    assert.ok(source.includes("localizedHtml('terminal.connection.reconnectingStatus'"), 'terminal reconnect status is i18n-keyed');
    assert.ok(source.includes("t('terminal.connection.reconnectingToast'"), 'terminal reconnect toast is i18n-keyed');
    assert.ok(source.includes("terminalNotConnectedHtml(session)"), 'terminal-not-connected statuses share the localized helper');
    assert.ok(source.includes("t('terminal.connection.connShort'"), 'terminal socket status text is i18n-keyed');
    assert.ok(source.includes("t('terminal.connection.socketsTitle'"), 'terminal socket status title is i18n-keyed');
    assert.ok(source.includes("t('terminal.summary.streamDisconnected')"), 'summary stream disconnect text is i18n-keyed');
    assert.equal(source.includes('Disconnected. Reconnecting in ${'), false, 'terminal reconnect toast does not leak a hardcoded English literal');
    assert.equal(source.includes('terminal is not connected</span>'), false, 'terminal-not-connected status does not leak a hardcoded English literal');
    assert.equal(JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'))['terminal.connection.reconnectingToast'], 'Disconnected. Reconnecting in {seconds}s.', 'terminal reconnect toast has a source locale key');
    assert.equal(JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'))['notify.testTitle'], 'YOmux[{host}] notifications enabled', 'test notification title uses compact host bracket format');
    assert.equal(JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'))['notify.testToastTitle'], 'notifications enabled', 'in-page test notification title omits redundant external app context');
    const attentionCss = fs.readFileSync('static/yomux.css', 'utf8');
    assert.ok(/\.panel-toast-stack\s*\{[\s\S]*top:\s*8px[\s\S]*z-index:\s*var\(--z-toast\)/.test(attentionCss), 'pane-local toast stacks stay below menu layers');
  });

  test('document title reflects compact session activity', () => {
    const api = loadYomux();
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    api.setDocumentTitleNowForTest(0);
    api.updateDocumentTitle();
    assert.equal(api.documentTitleForTest(), 'YOmux [idle]');
    api.setDocumentTitleNowForTest(119000);
    api.updateDocumentTitle();
    assert.equal(api.documentTitleForTest(), 'YOmux [idle]', 'idle title stays compact before two minutes');
    api.setDocumentTitleNowForTest(121000);
    api.updateDocumentTitle();
    assert.equal(api.documentTitleForTest(), 'YOmux (idle for 2 min)', 'idle title shows elapsed minutes after two minutes');
    api.setDocumentTitleNowForTest(181000);
    api.updateDocumentTitle();
    assert.equal(api.documentTitleForTest(), 'YOmux (idle for 3 min)', 'idle title minute count advances while idle');
    api.setTranscriptSessionOrderForTest(['1', '2', '3']);
    api.setTranscriptInfoForTest('1', {
      panes: [{window: '0', window_index: 0, window_name: 'claude', active: true, window_active: true}],
      agents: [{kind: 'claude', window: '0', window_index: 0}],
    });
    api.setTranscriptInfoForTest('2', {
      panes: [{window: '2', window_index: 2, window_name: 'claude', active: true, window_active: true}],
      agents: [],
    });
    api.setAutoApproveStateForTest('1', {screen: {key: 'working'}});
    api.setAutoApproveStateForTest('2', {screen: {key: 'idle'}, agent_windows: [{kind: 'claude', state: 'working', window_index: 2, window_label: '2:claude'}]});
    api.setAutoApproveStateForTest('3', {screen: {key: 'idle'}});
    api.updateDocumentTitle();
    assert.equal(api.runningAgentCount(), 2, 'working count includes the two working sessions in the compatibility fixture');
    assert.equal(api.documentTitleForTest(), 'YOmux [2 running]');
    assert.equal(api.sessionYoloIsWorking('2'), true, 'a hidden/background working window makes the session YO spin');
    api.setAutoApproveStateForTest('1', {screen: {key: 'idle'}});
    api.setAutoApproveStateForTest('2', {screen: {key: 'idle'}});
    api.updateDocumentTitle();
    assert.equal(api.documentTitleForTest(), 'YOmux [idle]', 'idle timer resets after a running period');
    assert.ok(/function updateDocumentTitle\(\)[\s\S]*updateBrowserFavicon\(\{counts\}\)/.test(source), 'document title refresh also refreshes the browser favicon badge from the same count snapshot');

    const multiWindowApi = loadYomux('', ['1']);
    multiWindowApi.setTranscriptSessionOrderForTest(['1']);
    multiWindowApi.setTranscriptInfoForTest('1', {
      panes: [
        {window: '0', window_index: 0, window_name: 'claude', active: true, window_active: true},
        {window: '1', window_index: 1, window_name: 'codex', active: true, window_active: false},
      ],
      agents: [],
    });
    multiWindowApi.setAutoApproveStateForTest('1', {agent_windows: [
      {kind: 'claude', state: 'working', window: '0', window_index: 0, window_label: '0:claude'},
      {kind: 'codex', state: 'working', window: '1', window_index: 1, window_label: '1:codex'},
    ]});
    const multiWindowCounts = multiWindowApi.globalActivityCounts();
    multiWindowApi.updateDocumentTitle();
    assert.equal(multiWindowCounts.running, 2, 'the shared activity owner counts both working agent windows in one tmux session');
    assert.equal(multiWindowApi.runningAgentCount(), 2, 'the compatibility count delegates to the per-window activity owner');
    assert.equal(multiWindowApi.browserFaviconBadgeCount(multiWindowCounts), 2, 'favicon uses the same per-window count');
    assert.equal(multiWindowApi.documentTitleForTest(), 'YOmux [2 running]', 'document title uses the same per-window count');
    assert.ok(/topbar-activity-working active[\s\S]*topbar-activity-count-number">2</.test(multiWindowApi.globalActivityStatusLineHtml()), 'topbar uses the same per-window count');
    assert.ok(/function updateDocumentTitle\(\)\s*\{\s*const counts = globalActivityCounts\(\);\s*updateBrowserFavicon\(\{counts\}\);\s*if \(bootstrap\.guestWorkspace\) return;\s*const count = runningAgentCount\(counts\);/.test(source), 'host title and favicon consume one shared activity-count snapshot');
  });

  test('session tabs render shared metadata and status chips', () => {
    const api = loadYomux();
    const info = {
      selected_pane: {target: '%4', window: '0', pane: '0', current_path: '/home/test/project'},
      panes: [{target: '%4', window: '0', pane: '0', active: true, window_active: true, current_path: '/home/test/project'}],
      project: {
        git: {
          branch: 'main',
          root: '/home/test/project',
          upstream: 'origin/main',
          dirty_count: 10,
          behind: 18,
          head: '747c3fd0c6 ci: Update the dep for the whl publish to be automated (#9961)',
          github_repo: {url: 'https://github.com/ai-project/project'},
          other_branches: {
            branches: [
              {
                name: 'main',
                current: true,
                subject: 'ci: Update the dep for the whl publish to be automated (#9961)',
                updated: '13 hours ago',
                pull_request: {number: 9961, title: 'ci: Update the dep for the whl publish to be automated', description: 'ci: Update the dep for the whl publish to be automated', merged: true, source_only: true, url: 'https://github.com/ai-project/project/pull/9961'},
              },
              {
                name: 'keivenc/ABC-2141__herondel-tool-parser-check',
                subject: 'feat: add HeronDel tool parser parity',
                pull_request: {
                  number: 10075,
                  status_label: 'open · CI passing',
                  checks: {state: 'success'},
                  url: 'https://github.com/ai-project/project/pull/10075',
                },
                linear_ids: ['ABC-2141'],
                updated: '3 days ago',
              },
            ],
          },
        },
        pull_request: null,
      },
    };
    api.setTranscriptInfoForTest('4', info);
    const graphInfo = api.transcriptInfoForTest('4');
    const html = api.tmuxPaneTabHtml('4', graphInfo, null, true);
    const tabBadgeSource = fs.readFileSync('static/yomux.js', 'utf8');
    const tabActivityMarkerHtml = value => value.match(/<span class="session-agent-activity-marker[^"]*">[\s\S]*?<\/span><\/span>/)?.[0] || '';
    assert.ok(tabBadgeSource.includes('function pullRequestNumberIndicatorHtml'), 'tab renders the PR number chip helper');
    assert.ok(/<span class="ci-indicator tab-symbol pr-number-chip pr-status-merged(?: chip-base)?"[^>]*>#9961<\/span>/.test(html), 'merged default-branch tab renders the #number as a purple chip');
    assert.ok(html.includes('>YO<'), 'tab includes YO marker');
    assert.equal(/session-yolo-marker[^"]*tab-symbol/.test(html), false, 'YO marker stays visible when metadata badges are hidden');
    assert.ok(/body\.tab-meta-hidden \.pane-tab \.tab-symbol,\s*body\.tab-meta-hidden \.tmux-pane-tab-token \.tab-symbol\s*\{\s*display:\s*none/.test(fs.readFileSync('static_src/css/yomux/20_sessions_popovers.css', 'utf8')), 'hidden tab metadata removes tab-symbol chips from both regular and compact tmux tab tokens');
    assert.ok(html.includes('>[4]<'), 'tab includes bracketed session number');
    assert.ok(/\.session-button-identifier\s*\{\s*font-weight:\s*700/.test(fs.readFileSync('static_src/css/yomux/20_sessions_popovers.css', 'utf8')), 'shared session identifiers render bold across every tab surface');
    assert.ok(html.includes('>MAIN<'), 'tab marks default branch');
    assertNoStandalonePrBadge(html, 'merged default-branch tab');
    const noStatusBallHtml = api.tmuxPaneTabHtml('4', graphInfo, {key: 'idle'}, false);
    assert.ok(/session-agent-activity-marker--placeholder[\s\S]*agent-window-activity--status-only[\s\S]*agent-window-status-dot/.test(noStatusBallHtml), 'a tab without a status keeps the invisible canonical ball column');
    assert.equal(noStatusBallHtml.includes('pane-tab-core--without-status-ball'), false, 'all session tabs use one shared status-ball layout path');
    const statusBallHtml = api.tmuxPaneTabHtml('4', graphInfo, {key: 'working'}, true, {leadingHtml: '<span class="agent-window-status-dot"></span>'});
    assert.equal(statusBallHtml.includes('pane-tab-core--without-status-ball'), false, 'a tab with a status ball uses the shared status-ball layout path');
    // #42: a source-inferred PR with no explicit status_label still reports no status (we don't trust a
    // raw merged flag on an inferred PR)...
    assert.equal(api.pullRequestStatusLabel({number: 9961, source_only: true, merged: true}), '');
    // ...but an explicit status_label is honored even when source_only, so the default-branch head merge
    // commit (which is, by definition, merged) reports MERGED.
    assert.equal(api.pullRequestStatusLabel({number: 9961, source_only: true, status_label: 'merged'}), 'merged');
    const inferredPrSource = fs.readFileSync('static_src/js/yomux/60_popovers_tabs.js', 'utf8');
    assert.ok(/function defaultBranchHeadPullRequestForGit\(info, git\)[\s\S]*merged: true,[\s\S]*source_only: true/.test(inferredPrSource)
      && !/function defaultBranchHeadPullRequestForGit\(info, git\)[\s\S]*status_label: existing\.status_label \|\| t\('pr\.status\.merged'\)/.test(inferredPrSource), 'default-branch HEAD inference stores a locale-neutral merged fact');
    api.i18nSetCatalogForTest('merged-test', {'pr.status.merged': 'FUSIONNÉE'});
    api.setActiveLocaleForTest('merged-test');
    assert.equal(api.pullRequestStatusDisplay({number: 9961, merged: true, status_label: 'open'}), 'FUSIONNÉE', 'semantic merged facts localize only at shared lifecycle display time');
    api.setActiveLocaleForTest('en');
    assert.equal(html.includes('MERGED'), false, '#42: a default-branch HEAD merge commit (#9961) consolidates merged state into the purple #number chip');
    assert.ok(html.includes('pr-status-merged'), '#42: the inferred merged PR uses the merged status color on the #number chip');
    assert.equal(html.includes('(#9961)'), false, 'tab title strips duplicated PR suffix');
    api.setActivitySummaryPayloadForTest({
      sessions: {
        '4': {
          local: 'Claude session 4 is idle in project. It currently has 10 files changed. Status check: 10 dirty files; 18 commits behind.',
        },
      },
    });
    const popover = api.sessionPopoverHtml('4', graphInfo, 'claude', true);
    assert.ok(/popover-title">tmux session 4 ·/.test(popover), 'session popover title labels the header as a tmux session');
    assert.match(popover, /popover-subtitle-text">[^<]*ci: Update the dep/);
    assert.equal((popover.match(/pr-number-chip pr-status-merged[^>]*>#9961</g) || []).length, 1, 'the current PR appears only in its detail row');
    assert.equal(popover.includes('#9961:'), false, 'merged PR popover header omits the old #number text prefix');
    assert.ok(/popover-label">branch<\/div><div class="popover-value"><span class="ci-indicator tab-symbol (?:chip-base )?branch-indicator[^"]*">MAIN<\/span>/.test(popover), 'merged PR popover branch row uses the same MAIN chip as the tab');
    assert.ok(/popover-label">PR<\/div><div class="popover-value"><a href="https:\/\/github\.com\/ai-project\/project\/pull\/9961"[\s\S]*<span class="ci-indicator tab-symbol pr-number-chip pr-status-merged[^"]*">#9961<\/span><\/a>/.test(popover), 'merged PR popover PR row links the same purple #number chip as the header');
    assert.equal(popover.includes('#9961 MERGED'), false, 'merged PR popover omits redundant MERGED text');
    assert.equal(popover.includes('PR #9961'), false, 'merged PR popover avoids repeating PR before the #number value');
    const worktreeInfo = {
      selected_pane: {target: '%wt', window: '0', pane: '0', current_path: '/home/test/yolomux.dev8001'},
      panes: [{target: '%wt', window: '0', pane: '0', active: true, window_active: true, current_path: '/home/test/yolomux.dev8001'}],
      project: {git: {
        root: '/home/test/yolomux.dev8001',
        branch: 'main',
        worktree: {name: 'yolomux.dev8001', path: '/home/test/yolomux.dev8001', parent_root: '/home/test/yolomux'},
      }},
    };
    api.setTranscriptInfoForTest('worktree-popover', worktreeInfo);
    const worktreePopover = api.sessionPopoverHtml('worktree-popover', api.transcriptInfoForTest('worktree-popover'), '', false);
    assert.ok(worktreePopover.includes(api.t('popover.worktreeOf', {name: '/home/test/yolomux.dev8001', root: '/home/test/yolomux'})), 'the linked worktree row keeps the full checkout path and its parent');
    assert.equal((worktreePopover.match(/data-copy-path="\/home\/test\/yolomux\.dev8001"/g) || []).length, 1, 'the path and worktree share one copy control');
    assert.doesNotMatch(worktreePopover, /popover-subtitle-text/, 'a shell without a description does not repeat its branch or project in a subtitle');
    assert.equal(popover.includes('popover-label">desc'), false, 'merged PR popover omits the desc row because the header already carries the PR title');
    assert.equal(popover.includes('Status check:'), false, 'merged PR popover removes the YO!Agent status sentence when the dedicated git row is present');
    assert.ok(popover.includes('10 dirty · 18 behind'), 'merged PR popover keeps git facts in the dedicated git row');
    const branchListIndex = popover.indexOf('<div class="branch-list"');
    const detailLabels = [...popover.slice(0, branchListIndex).matchAll(/popover-label">([^<]+)/g)].map(match => match[1]);
    assert.equal(detailLabels[detailLabels.length - 1], 'git', 'merged PR popover makes git the final detail row');
    const headRow = popover.match(/popover-label">HEAD<\/div><div class="popover-value">([^<]+)<\/div><\/div>/)?.[1] || '';
    assert.equal(headRow, '747c3fd0c6', 'merged PR popover HEAD row shows only the SHA, not the repeated subject and PR suffix');
    const branchList = popover.slice(branchListIndex);
    assert.equal(branchList.includes('info-branch-current'), false, 'popover branch list drops the redundant current label');
    assert.doesNotMatch(branchList, /branch-name">[^\n]*>MAIN<|>#9961</, 'the branch list does not repeat the checkout and its PR');
    assert.equal(branchList.includes('<div class="branch-subject">ci: Update the dep'), false, 'popover branch list suppresses the current branch subject when it duplicates the header title');
    assert.ok(/popover-chip-link[\s\S]*pr-number-chip[^>]*>#10075<\/span>[\s\S]*meta-pr-status pr-status-passing[^>]*>CI passing/.test(branchList), 'popover branch list shows non-current PR numbers as chips while keeping the shared localized CI status text');
    assert.ok(branchList.includes('<div class="branch-subject">feat: add HeronDel tool parser parity</div>'), 'popover branch list keeps non-current branch subjects because they add detail');

    const blockedHtml = api.tmuxPaneTabHtml('4', info, {key: 'blocked', short: 'Blocked', label: 'Blocked', reason: 'blocked command'}, false);
    assert.equal(blockedHtml.includes('--attention-animation-delay:'), false, 'generic red attention badges stay static when continuous status pulsing is disabled');

    const genericWorkingHtml = api.tmuxPaneTabHtml('4', info, {key: 'working'}, true);
    assert.equal(/session-yolo-marker[^"]*active[^"]*working/.test(genericWorkingHtml), false, 'generic working state does not pulse YO marker');

    api.setAutoApproveStateForTest('4', {enabled: true, screen: {key: 'working'}});
    const fallbackWorkingHtml = api.tmuxPaneTabHtml('4', info, {key: 'idle'}, true);
    assert.ok(/agent-window-status-dot[\s\S]*status-indicator--working/.test(fallbackWorkingHtml), 'bootstrap screen working uses the common status glyph');

    api.setAutoApproveStateForTest('4', {enabled: true, screen: {key: 'working'}, agent_windows: [
      {kind: 'claude', state: 'working', window_index: 1, window_label: '1:claude', current: true, window_active: true},
    ]});
    const workingHtml = api.tmuxPaneTabHtml('4', info, {key: 'idle'}, true);
    const workingMarkerHtml = tabActivityMarkerHtml(workingHtml);
    assert.ok(/session-yolo-marker[^"]*active/.test(workingHtml), 'working Claude session tabs keep the YO button visible');
    assert.equal(/session-yolo-marker[^"]*working/.test(workingHtml), false, 'attributed working Claude tabs leave motion to the status ball');
    assert.ok(/session-agent-activity-marker[\s\S]*agent-window-activity--status-only[\s\S]*agent-window-status-dot[\s\S]*status-indicator--working/.test(workingMarkerHtml), 'working Claude session tabs show the shared green status ball');
    assert.ok(workingMarkerHtml.includes('agent-window-status-dot--spinner'), 'a single-tone working session tab shows the spinner mark');
    assert.equal(workingMarkerHtml.includes('agent-icon claude'), false, 'working Claude session tabs omit the Claude icon');
    assert.ok(workingHtml.indexOf('session-agent-activity-marker') < workingHtml.indexOf('session-yolo-marker'), 'YO button follows the working status ball in the shared leading marker group');

    api.setAutoApproveStateForTest('4', {enabled: true, screen: {key: 'working'}, agent_windows: [
      {kind: 'claude', state: 'idle', window_index: 1, window_label: '1:claude', current: true, window_active: true},
    ]});
    const screenProxyInfo = {panes: [{window: '1', window_name: 'claude', process_label: 'claude', window_active: true, active: true}]};
    const screenProxyModel = api.sessionAgentWindowStatusModelForTest('4', screenProxyInfo);
    const screenProxyWindowBar = api.tmuxWindowBarHtml('4', screenProxyInfo);
    const screenProxyTab = api.tmuxPaneTabHtml('4', screenProxyInfo, api.sessionState('4', screenProxyInfo), true);
    assert.equal(screenProxyModel.screenWorking, false, 'canonical inventory fences the stale session screen signal');
    assert.equal(screenProxyModel.agents[0].state, 'idle', 'the canonical idle row remains idle despite a conflicting screen capture');
    assert.equal(api.sessionYoloIsWorking('4'), false, 'session working state consumes the canonical idle row');
    assert.equal(/status-indicator--working/.test(screenProxyWindowBar), false, 'window bar does not invent working activity for canonical idle');
    assert.equal(/status-indicator--working/.test(screenProxyTab), false, 'parent tab shares canonical idle state');

    api.setAutoApproveStateForTest('4', {enabled: false, screen: {key: 'working'}, agent_windows: [
      {kind: 'claude', state: 'working', window_index: 1, window_label: '1:claude', current: true, window_active: true},
    ]});
    const autoOffWorkingHtml = api.tmuxPaneTabHtml('4', info, {key: 'idle'}, false);
    const autoOffWorkingMarkerHtml = tabActivityMarkerHtml(autoOffWorkingHtml);
    assert.equal(/session-yolo-marker/.test(autoOffWorkingHtml), false, 'auto-off working Claude tabs hide the inactive YO button when there is no prompt');
    assert.ok(/session-agent-activity-marker[\s\S]*agent-window-status-dot[\s\S]*status-indicator--working/.test(autoOffWorkingMarkerHtml), 'working Claude session tabs keep the green status ball even when auto-approve is off');
    assert.equal(autoOffWorkingMarkerHtml.includes('agent-icon claude'), false, 'auto-off working Claude session tabs still omit the Claude icon');

    api.setAutoApproveStateForTest('4', {enabled: false, screen: {key: 'needs-input', text: 'waiting for input', signature: 'ask-4'}});
    const autoOffPromptHtml = api.tmuxPaneTabHtml('4', info, api.sessionState('4', info), false);
    assert.ok(/session-yolo-marker[^"]*inactive/.test(autoOffPromptHtml), 'auto-off prompted tabs offer the inactive YO button');
    assert.ok(/data-auto-session="4"/.test(autoOffPromptHtml), 'auto-off prompted YO button is clickable from the tab');
    const yoloMarkerCss = fs.readFileSync('static/yomux.css', 'utf8');
    // The working green ball carries the activity cue; no YO glyph rotates anywhere.
    assert.equal(/\.session-yolo-marker\.working\s*\{[^}]*yolo-marker-rotate/.test(yoloMarkerCss), false, '#23: working YO marker is static (no rotation animation)');
    assert.equal(/yoagent-(?:waiting|chat)-spinner|yolo-marker-rotate/.test(yoloMarkerCss), false, '#23: YO!Agent never renders or rotates a YO spinner');
    assert.equal(yoloMarkerCss.includes('--yolo-working-duration'), false, '#23: the dead --yolo-working-duration token is removed');
    assert.equal(/yolo_rotate_ms|yoloRotationDelay|--yolo-rotation-duration|--yolo-rotate-delay/.test(fs.readFileSync('static/yomux.js', 'utf8') + yoloMarkerCss), false, '#23: the old Active YO rotation setting and delay variables are removed');
    assert.equal(/\.session-yolo-marker:not\(\.inactive\):not\(\.locked\):not\(\.working\)/.test(yoloMarkerCss), false, '#23: the ambient idle-rotation rule is deleted (idle markers are static)');

    api.setAutoApproveStateForTest('4', {enabled: false, enabled_elsewhere: true, locked: true, lock_owner: {pid: 1234}, screen: {key: 'working'}});
    const externalHtml = api.tmuxPaneTabHtml('4', info, {key: 'idle'}, false);
    assert.ok(/session-yolo-marker[^"]*locked/.test(externalHtml), 'YO owned by another server renders as yellow locked marker');
    assert.equal(/session-yolo-marker[^"]*active/.test(externalHtml), false, 'external YO is not shown as local active YO');
    assert.ok(externalHtml.includes('YOLO on elsewhere'), 'external YO marker title explains ownership is elsewhere');

    api.applyServerMetadataPulsesForTest('4', {main: 20000, pr: 20000});
    const metadataPulseHtml = api.tmuxPaneTabHtml('4', graphInfo, {key: 'idle'}, true);
    assert.ok(metadataPulseHtml.includes('branch-indicator metadata-pulse'), 'MAIN badge pulses after metadata change');
    assert.equal(metadataPulseHtml.includes('pr-number-chip metadata-pulse'), false, 'open PR number chip is not pulsed by PR metadata changes');

    const mergedInfo = {
      selected_pane: {target: '%8', window: '0', pane: '0', current_path: '/repo/8'},
      panes: [{target: '%8', window: '0', pane: '0', active: true, window_active: true, current_path: '/repo/8'}],
      project: {git: {root: '/repo/8', branch: 'feature'}, pull_request: {number: 12, merged: true, checks: {state: 'success'}}},
    };
    api.setTranscriptInfoForTest('8', mergedInfo);
    api.applyServerMetadataPulsesForTest('8', {status: 20000});
    const mergedPulseHtml = api.tmuxPaneTabHtml('8', api.transcriptInfoForTest('8'), {key: 'idle'}, true);
    assert.ok(mergedPulseHtml.includes('pr-number-chip pr-status-merged chip-base metadata-pulse'), 'merged #number chip pulses after status change');
    const mergedComposite = {number: 120, merged: true, status_label: 'open · CI failing', checks: {state: 'failure'}};
    assert.equal(api.pullRequestCiState(mergedComposite), '', 'merged PR facts suppress stale composite CI labels');
    assert.equal(api.pullRequestStatusClass(mergedComposite), 'pr-status-merged', 'merged PR facts win the shared lifecycle class');
    assert.equal(api.pullRequestInlineStatusDisplay(mergedComposite), '', 'merged PR inline status stays consolidated into the number chip');
    assert.equal(api.pullRequestChecksHtml(mergedComposite), '', 'merged PRs suppress stale checks HTML');
  });

  test('pull request classifiers and multi-agent tab states share renderers', () => {
    const api = loadYomux();
    const tabActivityMarkerHtml = value => value.match(/<span class="session-agent-activity-marker[^"]*">[\s\S]*?<\/span><\/span>/)?.[0] || '';
    [
      {session: '9', number: 13, state: 'failure', statusLabel: 'CI failing', statusClass: 'pr-status-failing', pulse: true, label: 'failing open PR'},
      {session: '10', number: 14, state: 'passing', statusLabel: 'open', statusClass: 'pr-status-passing', pulse: true, label: 'passing open PR'},
      {session: '11', number: 15, state: 'pending', statusLabel: 'open', statusClass: 'pr-status-pending', pulse: false, label: 'pending open PR'},
      {session: '12', number: 16, state: 'unknown', statusLabel: 'open', statusClass: '', pulse: false, label: 'unknown open PR'},
    ].forEach(({session, number, state, statusLabel, statusClass, pulse, label}) => {
      if (pulse) api.applyServerMetadataPulsesForTest(session, {ci: 20000});
      const ciInfo = {
        selected_pane: {target: `%${session}`, window: '0', pane: '0', current_path: `/repo/${session}`},
        panes: [{target: `%${session}`, window: '0', pane: '0', active: true, window_active: true, current_path: `/repo/${session}`}],
        project: {
          git: {root: `/repo/${session}`, branch: 'feature'},
          pull_request: {number, status_label: statusLabel, checks: {state}},
        },
      };
      api.setTranscriptInfoForTest(session, ciInfo);
      const ciHtml = api.tmuxPaneTabHtml(session, api.transcriptInfoForTest(session), {key: 'idle'}, true);
      assertNoStandalonePrBadge(ciHtml, label);
      if (statusClass) assert.ok(ciHtml.includes(statusClass), `${label} renders ${statusClass}`);
      if (pulse) assert.ok(ciHtml.includes('metadata-pulse'), `${label} CI badge is marked after CI change`);
      if (state !== 'unknown') assertSingleCiBadge(ciHtml, label);
    });
    const structuredCi = {number: 17, status_label: 'CI failing', checks: {state: 'passing'}};
    assert.equal(api.pullRequestCiState(structuredCi), 'passing', 'structured checks.state wins over a stale PR-level CI label');
    assert.equal(api.pullRequestCiStatus(structuredCi).text, api.t('pr.ci.passing'), 'the shared CI classifier localizes the winning structured state');
    assert.ok(api.pullRequestChecksHtml(structuredCi).includes(`>${api.t('pr.ci.passing')}<`), 'popover checks consume the same shared localized CI status');
    const labelOnlyCi = {number: 18, status_label: 'CI pending'};
    assert.equal(api.pullRequestCiState(labelOnlyCi), 'pending', 'PR-level CI labels remain a fallback when no checks object exists');
    assert.ok(api.pullRequestChecksHtml(labelOnlyCi).includes(`>${api.t('pr.ci.pending')}<`), 'popover checks render a PR-level pending label without a checks object');
    for (const [number, state, key] of [
      [181, 'failure', 'pr.ci.failing'],
      [182, 'pending', 'pr.ci.pending'],
    ]) {
      const composite = {number, status_label: `open · CI ${state}`, checks: {state}};
      const expected = api.t(key);
      assert.equal(api.pullRequestInlineStatusDisplay(composite), expected, `open + ${state} keeps its inline CI status`);
      assert.equal(api.pullRequestLinkLabel(composite), `#${number} ${expected}`, `open + ${state} keeps its CI status in the shared PR link label`);
    }
    const compositeReview = {number: 183, status_label: 'open · review required'};
    assert.notEqual(api.pullRequestInlineStatusDisplay(compositeReview), '', 'open + review text remains visible inline');
    assert.ok(api.pullRequestLinkLabel(compositeReview).startsWith('#183 '), 'open + review text remains visible in the shared PR link label');
    const plainOpen = {number: 184, status_label: 'open'};
    assert.equal(api.pullRequestInlineStatusDisplay(plainOpen), '', 'plain open remains suppressed as redundant lifecycle text');
    assert.equal(api.pullRequestLinkLabel(plainOpen), '#184', 'plain open PR links remain compact');
    const mergedCompositeCi = {number: 20, merged: true, status_label: 'open · CI failing', checks: {state: 'failure'}};
    assert.equal(api.pullRequestCiState(mergedCompositeCi), '', 'merged lifecycle facts suppress stale composite CI labels');
    assert.equal(api.pullRequestCiStatus(mergedCompositeCi), null, 'merged PRs expose no shared CI status');
    assert.equal(api.pullRequestStatusDisplay(mergedCompositeCi), api.t('pr.status.merged'), 'merged lifecycle facts win over stale composite status text');
    assert.equal(api.pullRequestChecksHtml(mergedCompositeCi), '', 'merged PR popovers omit stale CI checks');
    const mergedCompositeInfo = {
      selected_pane: {target: '%13', window: '0', pane: '0', current_path: '/repo/13'},
      panes: [{target: '%13', window: '0', pane: '0', active: true, window_active: true, current_path: '/repo/13'}],
      project: {git: {root: '/repo/13', branch: 'feature'}, pull_request: mergedCompositeCi},
    };
    api.setTranscriptInfoForTest('13', mergedCompositeInfo);
    const mergedCompositeHtml = api.tmuxPaneTabHtml('13', api.transcriptInfoForTest('13'), {key: 'idle'}, true);
    assert.ok(mergedCompositeHtml.includes('pr-number-chip pr-status-merged'), 'merged PR number chips retain the merged class with stale composite status text');
    assert.equal(mergedCompositeHtml.includes('pr-status-failing'), false, 'merged PR tabs do not leak the stale failing CI class');
    for (const [state, key, className] of [
      ['success', 'pr.ci.passing', 'pr-status-passing'],
      ['failure', 'pr.ci.failing', 'pr-status-failing'],
      ['pending', 'pr.ci.pending', 'pr-status-pending'],
    ]) {
      const pr = {number: 19, status_label: `CI ${state}`, checks: {state}};
      const ci = api.pullRequestCiStatus(pr);
      assert.equal(ci.text, api.t(key), `${state} resolves through the shared locale key`);
      assert.equal(ci.className, className, `${state} resolves through the shared CSS class`);
      assert.equal(api.pullRequestStatusDisplay(pr), ci.text, `${state} lifecycle display consumes the shared CI classifier`);
      assert.ok(api.pullRequestChecksHtml(pr).includes(`class="meta-pr-status ${className}">${ci.text}<`), `${state} checks HTML consumes the same text and class`);
    }
    const prSource = fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8');
    const infoSource = fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8');
    const fileSource = fs.readFileSync('static_src/js/yomux/45_file_explorer_actions.js', 'utf8');
    assert.equal(prSource.includes('checks.summary ||'), false, 'PR UI no longer renders raw server summary text');
    assert.ok(/function pullRequestLifecycleState\(pr\)[\s\S]*pullRequestIsMerged\(pr\)[\s\S]*function pullRequestLifecycleStatus\(pr\)[\s\S]*PULL_REQUEST_LIFECYCLE_SPECS\[state\]/.test(prSource), 'PR lifecycle state, localized text, and class share one classifier/spec owner');
    assert.equal(/function infoPullRequestCiText/.test(infoSource), false, 'YO!info no longer carries a parallel CI text classifier');
    assert.equal(/function infoPullRequestLifecycle(?:Text|Class)/.test(infoSource), false, 'YO!info consumes the shared lifecycle text/class pair');
    assert.equal(/function pullRequestColumnLinkHtml/.test(prSource), false, 'YO!info and project metadata share one PR link renderer');
    assert.equal((`${prSource}\n${fs.readFileSync('static_src/js/yomux/60_popovers_tabs.js', 'utf8')}`.match(/<span class="meta-pr-status/g) || []).length, 0, 'all compact PR status badges route through the shared variant renderer');
    assert.ok(/function bindFileUpload\(panel, session\)[\s\S]*setFileUploadDropLabel\(panel\)[\s\S]*function setFileUploadDropLabel\(panel\)[\s\S]*function relocalizeFileUploadDropLabels\(\)[\s\S]*setFileUploadDropLabel\(panel\)/.test(infoSource), 'initial and locale-refresh upload overlays share one label setter');
    for (const [source, name] of [
      [infoSource, 'infoPullRequestCiClass'],
      [prSource, 'pullRequestCiStatusClass'],
      [fileSource, 'apiErrorMessage'],
      [fileSource, 'transferErrorMessageFromResponse'],
    ]) {
      assert.equal((source.match(new RegExp(`function ${name}\\(`, 'g')) || []).length, 0, `${name} parallel classifier/resolver is removed`);
    }
    const parityPr = {number: 20, url: 'https://example.test/pull/20', title: 'CI check', status_label: 'CI failing', checks: {state: 'failure'}};
    const parityCi = api.pullRequestCiStatus(parityPr);
    const parityInfo = {
      project: {
        git: {root: '/repo/ci-check', branch: 'feature/ci', other_branches: {branches: [{name: 'feature/ci', current: true, pull_request: parityPr}]}},
        pull_request: parityPr,
      },
      selected_pane: {current_path: '/repo/ci-check'},
    };
    const projectMeta = api.projectMetaHtml('ci-check', parityInfo, {fullText: true});
    assert.ok(projectMeta.includes(`meta-pr-status ${parityCi.className}">${parityCi.text}<`), 'project metadata consumes the shared CI text/class pair');
    api.setTranscriptSessionOrderForTest(['ci-check']);
    api.setTranscriptInfoForTest('ci-check', parityInfo);
    const parityRecord = api.infoRelationshipRecords().find(record => record.prNumber === 20);
    assert.equal(parityRecord?.prCiText, parityCi.text, 'YO!info records consume the shared CI text');
    assert.equal(parityRecord?.prCiClass, parityCi.className, 'YO!info records consume the shared CI class');
    const parityInfoHtml = api.infoTreeHtmlForTest([parityRecord], ['path']);
    assert.ok(parityInfoHtml.includes(`${parityCi.className}`) && parityInfoHtml.includes(`>${parityCi.text}<`), 'YO!info rendering preserves the same shared CI text/class pair as project metadata and checks HTML');
    api.setAutoApproveStateForTest('4', {agent_windows: [
      {kind: 'claude', state: 'working', window_index: 0, window_label: '0:claude'},
      {kind: 'codex', state: 'needs-input', window_index: 1, window_label: '1:codex'},
    ]});
    assert.equal(api.sessionState('4', {agents: [{kind: 'claude'}, {kind: 'codex'}], panes: []}).key, 'needs-input', 'a background agent window needing input propagates attention to the session tab');
    api.setAutoApproveStateForTest('4', {agent_windows: [
      {kind: 'codex', state: 'interrupted', window_index: 1, window_label: '1:codex', screen_text: 'What should Codex do instead?'},
    ]});
    assert.equal(api.sessionState('4', {agents: [{kind: 'codex'}], panes: []}).key, 'needs-input', 'an interrupted background agent window propagates attention to the session tab');
    const stoppedAt = Math.floor(Date.now() / 1000) - 5;
    api.setAutoApproveStateForTest('4', {enabled: true, agent_windows: [
      {kind: 'claude', state: 'idle', window_index: 0, window_label: '0:claude', working_stopped_ts: stoppedAt},
      {kind: 'codex', state: 'idle', window_index: 1, window_label: '1:codex', working_stopped_ts: stoppedAt},
    ]});
    const cooldownSessionState = api.sessionState('4', {agents: [{kind: 'claude'}, {kind: 'codex'}], panes: []});
    assert.equal(cooldownSessionState.key, 'cooldown', 'a session whose visible child windows are all cooldown gets a yellow session-level state');
    const cooldownSessionTabHtml = api.tmuxPaneTabHtml('4', {agents: [{kind: 'claude'}, {kind: 'codex'}], panes: []}, cooldownSessionState, true);
    assert.ok(cooldownSessionTabHtml.includes('status-indicator--cooldown'), 'the parent Tab dot uses the shared cooldown tone');
    assert.equal(cooldownSessionTabHtml.includes('session-state-cooldown'), false, 'the parent Tab does not render an empty duplicate cooldown badge');
    api.setAutoApproveStateForTest('4', {enabled: true, agent_windows: [
      {kind: 'claude', state: 'working', window_index: 0, window_label: '0:claude'},
      {kind: 'codex', state: 'idle', window_index: 1, window_label: '1:codex', working_stopped_ts: stoppedAt},
    ]});
    assert.equal(api.sessionState('4', {agents: [{kind: 'claude'}, {kind: 'codex'}], panes: []}).key, 'working', 'a working child outranks cooldown at the session level');
    api.setAutoApproveStateForTest('4', {enabled: true, agent_windows: [
      {kind: 'claude', state: 'needs-input', window_index: 0, window_label: '0:claude'},
      {kind: 'codex', state: 'idle', window_index: 1, window_label: '1:codex', working_stopped_ts: stoppedAt},
    ]});
    assert.equal(api.sessionState('4', {agents: [{kind: 'claude'}, {kind: 'codex'}], panes: []}).key, 'needs-input', 'an attention child outranks cooldown at the session level');
    api.setAutoApproveStateForTest('4', {agent_windows: [
      {kind: 'claude', state: 'working', window_index: 0, window_label: '0:claude'},
      {kind: 'codex', state: 'needs-input', window_index: 1, window_label: '1:codex'},
    ]});
    const agentPopover = api.sessionPopoverHtml('4', {panes: []}, 'claude', false);
    assert.ok(/session-agent-kind[\s\S]*agent-window-status-dot[^"]*status-indicator--working[\s\S]*agent-icon claude[^"]*agent-window-activity-icon--working[\s\S]*0:claude/.test(agentPopover), 'working popover row shows the play glyph before the Claude identity and tmux sub-window label');
    assert.ok(/session-agent-kind[\s\S]*agent-window-status-dot(?=[^"]*status-indicator--attention)[^"]*[\s\S]*agent-icon codex[\s\S]*1:codex/.test(agentPopover), 'attention popover row shows the stop glyph before the Codex identity and tmux sub-window label');
    assert.equal(/agent-window-activity agent-window-activity--attention[^"]*"[^>]*style="[^"]*--attention-animation-delay:[^"]*"[\s\S]*agent-window-status-dot/.test(agentPopover), false, 'a settled red attention marker does not retain a pulse phase after its transition ends');
    assert.equal(/agent-window-status-dot[^>]*style="--attention-animation-delay:/.test(agentPopover), false, 'attention status dot does not carry its own independent animation phase');
    assert.equal(/class="[^"]*session-agent-status[^"]*attention-pulse/.test(agentPopover), false, 'attention popover status text stays static when continuous status pulsing is disabled');
    assert.equal(/class="[^"]*session-agent-status[^"]*" style="--attention-animation-delay:/.test(agentPopover), false, 'attention popover status text does not carry an animation delay');
    assert.equal(agentPopover.includes('[object Object]'), false, 'attention popover status text does not leak option objects into class names');
    assert.ok(agentPopover.includes('&lt;15 sec ago'), 'attention popover status text shows recency instead of approval/needs-input subtype words');
    assert.equal(agentPopover.includes('needs input') || agentPopover.includes('approval'), false, 'attention popover status text drops subtype words');
    assert.ok(agentPopover.includes('tmux sub-window 0:claude'), 'working agent row labels the tmux sub-window explicitly');
    assert.ok(agentPopover.includes('tmux sub-window 1:codex'), 'attention agent row labels the tmux sub-window explicitly');
    assert.equal(agentPopover.includes('tmux sub-window tmux sub-window'), false, 'agent row does not double-label tmux sub-window');
    api.agentWindowActivityIconForTest('codex', 'working', 0, {transitionKey: '4:1::codex', scheduleRefresh: false});
    api.setAutoApproveStateForTest('4', {enabled: true, agent_windows: [
      {kind: 'claude', state: 'needs-input', window_index: 0, window_label: '0:claude'},
      {kind: 'codex', state: 'idle', window_index: 1, window_label: '1:codex', working_stopped_ts: Math.floor(Date.now() / 1000) - 5},
    ]});
    const redTabHtml = api.tmuxPaneTabHtml('4', {panes: []}, null, true);
    const redMarkerHtml = tabActivityMarkerHtml(redTabHtml);
    assert.ok(/session-agent-activity-marker[\s\S]*agent-window-activity--status-only[\s\S]*agent-window-status-dot(?=[^"]*status-indicator--attention)(?=[^"]*agent-window-status-dot--tone-cooldown)[^"]*agent-window-status-dot--pause/.test(redMarkerHtml), 'needs-input plus done children show the single most urgent ASK pause');
    assert.equal(redMarkerHtml.includes('agent-icon'), false, 'red+yellow tab status does not render any agent symbol');
    api.agentWindowActivityIconForTest('codex', 'working', 0, {transitionKey: '4:1::codex', scheduleRefresh: false});
    api.setAutoApproveStateForTest('4', {enabled: true, agent_windows: [
      {kind: 'claude', state: 'working', window_index: 0, window_label: '0:claude'},
      {kind: 'codex', state: 'idle', window_index: 1, window_label: '1:codex', working_stopped_ts: Math.floor(Date.now() / 1000) - 5},
    ]});
    const yellowTabHtml = api.tmuxPaneTabHtml('4', {panes: []}, null, true);
    const yellowMarkerHtml = tabActivityMarkerHtml(yellowTabHtml);
    assert.ok(/session-agent-activity-marker[\s\S]*agent-window-activity--status-only[\s\S]*agent-window-status-dot(?=[^"]*status-indicator--working)(?=[^"]*agent-window-status-dot--tone-cooldown)[^"]*agent-window-status-dot--spinner/.test(yellowMarkerHtml), 'done plus working children show the working spinner while the live child remains the session state');
    assert.equal(yellowMarkerHtml.includes('agent-icon'), false, 'yellow+green tab status does not render any agent symbol');
    api.agentWindowActivityIconForTest('claude', 'working', 0, {transitionKey: '4:2::claude', nowSeconds: 5000, scheduleRefresh: false});
    api.setAutoApproveStateForTest('4', {enabled: true, agent_windows: [
      {kind: 'claude', state: 'working', window_index: 0, window_label: '0:claude'},
      {kind: 'claude', state: 'idle', window_index: 2, window_label: '2:claude', working_stopped_ts: 5001},
    ]});
    const transitionYellowTabHtml = api.tmuxPaneTabHtml('4', {panes: []}, null, true);
    assert.ok(/session-agent-activity-marker[\s\S]*agent-window-status-dot(?=[^"]*status-indicator--working)/.test(transitionYellowTabHtml), 'the active working child remains the session state when another child has a server-confirmed yellow transition');
    assert.ok(transitionYellowTabHtml.includes('agent-window-status-dot--spinner') && transitionYellowTabHtml.includes('agent-window-status-dot--tone-cooldown'), 'a server-confirmed done transition plus another working child shows the spinner and keeps the done tone class');
    api.setAutoApproveStateForTest('4', {enabled: true, agent_windows: [
      {kind: 'claude', state: 'needs-input', window_index: 0, window_label: '0:claude'},
      {kind: 'codex', state: 'idle', window_index: 1, window_label: '1:codex', working_stopped_ts: Math.floor(Date.now() / 1000) - 5},
      {kind: 'claude', state: 'working', window_index: 2, window_label: '2:claude'},
    ]});
    const triTabHtml = api.tmuxPaneTabHtml('4', {panes: []}, null, true);
    const triMarkerHtml = tabActivityMarkerHtml(triTabHtml);
    assert.ok(/session-agent-activity-marker[\s\S]*agent-window-activity--status-only[\s\S]*agent-window-status-dot(?=[^"]*status-indicator--attention)(?=[^"]*agent-window-status-dot--tone-cooldown)(?=[^"]*agent-window-status-dot--tone-working)[^"]*agent-window-status-dot--pause/.test(triMarkerHtml), 'needs-input, done, and working children show the single most urgent ASK pause');
    assert.equal(triMarkerHtml.includes('agent-icon'), false, 'red+yellow+green tab status does not render any agent symbol');
    api.setAutoApproveStateForTest('4', {enabled: true, agent_windows: [
      {kind: 'claude', state: 'working', window_index: 0, window_label: '0:claude'},
      {kind: 'codex', state: 'idle', window_index: 1, window_label: '1:codex', working_stopped_ts: Math.floor(Date.now() / 1000) - 5},
    ]});
    assert.equal(api.activateTmuxWindowFromUserActionForTest('4', 1, '1:codex', {acknowledgeAgentWindowDelayMs: 0}), true, 'Tabber-style direct-window activation uses the shared acknowledge-then-switch path');
    const acknowledgedYellowTabHtml = api.tmuxPaneTabHtml('4', {panes: []}, null, true);
    const acknowledgedYellowMarkerHtml = tabActivityMarkerHtml(acknowledgedYellowTabHtml);
    assert.ok(/session-agent-activity-marker[\s\S]*agent-window-status-dot(?=[^"]*status-indicator--acknowledged)/.test(acknowledgedYellowMarkerHtml), 'acknowledging the yellow child gives the parent tab immediate gray feedback even while a sibling remains green');
    assert.equal(acknowledgedYellowMarkerHtml.includes('agent-window-status-dot--tone-'), false, 'the temporary gray acknowledgement does not retain stale mixed-tone classes');
    const tabberSource = fs.readFileSync('static_src/js/yomux/40_file_explorer_files.js', 'utf8');
    const paneSource = fs.readFileSync('static_src/js/yomux/78_panel_shell.js', 'utf8');
    assert.ok(/function handleTabberRowActivate\(row, event\)[\s\S]*activateTmuxWindowFromUserAction\(session, windowIndex/.test(tabberSource) && /function handleWindowStepButtonClick\(event\)[\s\S]*tmuxWindowStepTarget\(session, key\)[\s\S]*activateTmuxWindowFromUserAction\(session, target\.index[\s\S]*acknowledgeTerminalAttentionFromUserAction\(session, null\)[\s\S]*tmuxWindow\(session, key, label\)/.test(paneSource), 'Tabber, indexed window buttons, and prev/next fallback all use the shared acknowledgement transaction before switching');
    const localeFiles = fs.readdirSync('static_src/locales').filter(name => name.endsWith('.json'));
    for (const file of localeFiles) {
      const catalog = JSON.parse(fs.readFileSync(`static_src/locales/${file}`, 'utf8'));
      assert.ok(catalog['common.readOnly'], `${file} localizes common.readOnly`);
      assert.ok(catalog['common.result'], `${file} localizes common.result`);
      assert.ok(catalog['common.tmuxSession']?.includes('{label}'), `${file} localizes common.tmuxSession and preserves {label}`);
      assert.ok(catalog['popover.tmuxWindow']?.includes('{label}'), `${file} localizes popover.tmuxWindow and preserves {label}`);
      assert.ok(catalog['popover.sessionId'], `${file} localizes popover.sessionId`);
    }
  });

  test('normal pane tab popover refreshes current agent-window activity', () => {
    const api = loadYomux('', ['4']);
    api.setTranscriptInfoForTest('4', {panes: []});
    const tab = new TestElement('pane-tab-4');
    tab.classList.add('pane-tab');
    tab.dataset.paneTab = '4';
    const popover = new TestElement('popover-4');
    popover.classList.add('session-popover', 'popover-open');
    popover.setAttribute('role', 'tooltip');
    popover.innerHTML = '<div class="stale">old idle content</div>';
    tab.appendChild(popover);
    api.setDocumentQuerySelectorAllForTest(selector => selector === '.pane-tab[data-pane-tab], .dockview-pane-tab[data-pane-tab], .tmux-pane-tab-token[data-pane-tab]' ? [tab] : []);

    api.setAutoApproveStateForTest('4', {agent_windows: [{kind: 'claude', state: 'working', window_index: 0, window_label: '0:claude'}]});
    api.updateSessionButtonStatesForTest();

    assert.equal(tab.children[0], popover, 'popover element is preserved so existing hover bindings stay valid');
    assert.equal(popover.classList.contains('popover-open'), true, 'open popover state is preserved during refresh');
    assert.equal(popover.getAttribute('role'), 'tooltip', 'popover role is preserved during refresh');
    assert.equal(popover.innerHTML.includes('old idle content'), false, 'normal pane tab popover content is not left stale');
    assert.ok(popover.innerHTML.includes('agent-icon claude') && popover.innerHTML.includes('agent-window-agent-icon--working'), 'normal pane tab popover shows the same flashing Claude state as Tabber');
    api.setDocumentQuerySelectorAllForTest(() => []);
  });


  test('session popover lists agent windows with working durations and idle recency', () => {
    const api = loadYomux('', ['4', '5', '6']);
    const baseInfo = {selected_pane: {current_path: '/repo'}, project: {git: {root: '/repo'}}};
    const noAgentHtml = api.sessionPopoverHtml('4', {...baseInfo, agents: []}, '', false);
    assert.ok(noAgentHtml.includes(api.t('yoagent.emptyPerSession')), '0-agent tabs render the shared localized empty line');

    const now = Date.now() / 1000;
    const multiInfo = {
      ...baseInfo,
      agents: [{kind: 'claude', pane_target: '%10'}, {kind: 'codex', pane_target: '%11'}],
    };
    api.setAutoApproveStateForTest('5', {
      agent_windows: [
        {kind: 'codex', state: 'idle', idle_since: now - 300, last_active_ts: now - 300, window_index: 1, window_name: 'codex', window_label: '1:codex'},
        {kind: 'claude', state: 'working', working_elapsed_seconds: 158, window_index: 0, window_name: 'claude', window_label: '0:claude'},
      ],
    });
    const multiText = api.sessionPopoverHtml('5', multiInfo, 'claude', false).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const workingIndex = multiText.indexOf(`0:claude — ${api.t('state.workingFor', {duration: '2m 38s'})}`);
    const idleMatch = /1:codex(?:\s+○)?\s+—\s+5 min ago/.exec(multiText);
    const idleIndex = idleMatch?.index ?? -1;
    assert.ok(workingIndex >= 0, 'working row uses the live status-counter elapsed');
    assert.ok(idleIndex > workingIndex, 'working agents render before idle agents and idle agents use recency text');

    api.setAutoApproveStateForTest('4', {
      agent_windows: [{kind: 'codex', state: 'idle', last_active_ts: now - 5, window_index: 0, window_name: 'codex', window_label: '0:codex'}],
    });
    const recentIdleText = api.sessionPopoverHtml('4', {...baseInfo, agents: [{kind: 'codex'}]}, 'codex', false).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    assert.ok(recentIdleText.includes('0:codex — &lt;15 sec ago') || recentIdleText.includes('0:codex — <15 sec ago'), 'sub-15-second idle agents use the shared Ago recency label');

    api.setAutoApproveStateForTest('4', {
      agent_windows: [{kind: 'codex', state: 'idle', idle_since: now - 900, last_active_ts: now - 900, window_index: 1, window_name: 'codex', window_label: '1:codex', current: true, window_active: true}],
    });
    const currentIdleHtml = api.sessionPopoverHtml('4', {selected_pane: {current_path: '/repo', window_index: '1'}, project: {git: {root: '/repo'}}, agents: [{kind: 'codex'}]}, 'codex', false);
    const currentIdleText = currentIdleHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    assert.ok(/1:codex(?:\s+○)?\s+—\s+15 min ago/.test(currentIdleText), 'focused/current idle agent window displays transcript recency, not tmux selection');
    assert.equal(/1:codex(?:\s+○)?\s+—\s+active/.test(currentIdleText), false, 'tmux selection is not treated as recent agent activity');
    assert.ok(/session-agent-row[^"]*state-idle[^"]*current/.test(currentIdleHtml), 'focused/current agent window row carries the current class for header styling');
    assert.equal(/agent-status-active[^"]*status-indicator--active/.test(currentIdleHtml), false, 'focused/current idle agent window does not render an active status pill');
    assert.ok(/agent-icon codex[^"]*agent-window-agent-icon--active/.test(currentIdleHtml), 'focused/current idle agent window renders the moving active Codex glyph');
    assert.equal(/agent-window-status-dot/.test(currentIdleHtml), false, 'focused/current idle agent window does not render a competing status dot');

    const parityInfo = {
      selected_pane: {target: '5:0.0', window: '0', pane: '0', current_path: '/repo/codex-root/src'},
      project: {
        git: {root: '/repo/session-root', branch: 'session-branch'},
        repos: [
          {root: '/repo/codex-root', cwd: '/repo/codex-root/src', branch: 'codex-branch', dirty_count: 4, ahead: 1, primary: true},
          {root: '/repo/claude-root', cwd: '/repo/claude-root/src/deep', branch: 'claude-branch', dirty_count: 0, ahead: 3},
        ],
      },
      agents: [{kind: 'codex', pane_target: '5:0.0'}, {kind: 'claude', pane_target: '5:1.0'}],
      panes: [
        {target: '5:0.0', window: '0', pane: '0', window_active: false, active: true, process_label: 'codex', process_label_pid: 111, command: 'codex', current_path: '/repo/codex-root/src'},
        {target: '5:1.0', window: '1', pane: '0', window_active: true, active: true, process_label: 'claude', process_label_pid: 222, command: 'claude', current_path: '/repo/claude-root/src/deep'},
      ],
      window_metadata: [
        {window: '0', window_index: 0, path: '/repo/codex-root/src', git: {root: '/repo/codex-root', branch: 'codex-branch', dirty_count: 4, ahead: 1}},
        {window: '1', window_index: 1, path: '/repo/claude-root/src/deep', git: {root: '/repo/claude-root', branch: 'claude-branch', dirty_count: 0, ahead: 3}},
      ],
	    };
	    api.setTranscriptInfoForTest('5', parityInfo);
	    api.setFocusedPanelItem('5');
	    api.setFileExplorerModeForTest('tabber');
	    api.setFileExplorerTreeDateModeForTest('relative');
    api.setAutoApproveStateForTest('5', {
      agent_windows: [
        {kind: 'codex', state: 'working', working_elapsed_seconds: 65, window_index: 0, window_label: '0:codex', pid: 111, active: false, path_entries: [{path: '/repo/codex-root', mtime: 200, git: {root: '/repo/codex-root', branch: 'codex-branch', dirty_count: 4, ahead: 1}}], git: {root: '/repo/codex-root', branch: 'codex-branch', dirty_count: 4, ahead: 1}},
        {kind: 'claude', state: 'idle', idle_since: now - 3600, last_active_ts: now - 3600, window_index: 1, window_label: '1:claude', pid: 222, active: true, path_entries: [{path: '/repo/claude-root', mtime: 300, git: {root: '/repo/claude-root', branch: 'claude-branch', dirty_count: 0, ahead: 3}}], git: {root: '/repo/claude-root', branch: 'claude-branch', dirty_count: 0, ahead: 3}},
      ],
    });
    const parityPopoverHtml = api.sessionPopoverHtml('5', parityInfo, 'claude', false);
    const parityPopoverText = parityPopoverHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    assert.ok(/1:claude \(pid=222\)(?:\s+○)?\s+—\s+1 hour ago/.test(parityPopoverText), 'popover keeps the active tmux sub-window row current while showing idle transcript recency');
    assert.ok(parityPopoverText.includes(`0:codex (pid=111) — ${api.t('state.workingFor', {duration: '1m 5s'})}`), 'non-focused window keeps its own localized working state');
    assert.equal((parityPopoverHtml.match(/session-agent-row[^"]*current/g) || []).length, 1, 'popover marks exactly one agent window current');
    assert.deepStrictEqual(activeTmuxWindowIndexesFromHtml(api.tmuxWindowBarHtml('5', parityInfo)), ['1'], 'tmux sub-window bar marks the active tmux sub-window');
    const parityRows = api.tabberRenderedRowsForTest();
    const parityClaudeRow = parityRows.find(row => row.nameHtml.includes('1:claude'));
    const parityCodexRow = parityRows.find(row => row.nameHtml.includes('0:codex'));
    assert.equal(parityClaudeRow?.classes.includes('tabber-active-window'), true, 'Tabber marks the same active tmux sub-window as the window bar');
    assert.equal(parityClaudeRow?.date, '1 hour ago', 'Tabber current window displays idle transcript recency instead of tmux selection as activity');
    assert.ok((parityCodexRow?.nameHtml || '').includes('agent-window-agent-icon--working'), 'Tabber working glyph uses the same working state as the popover');
    const parityMetaHtml = api.projectMetaHtml('5', parityInfo);
    assert.ok(parityMetaHtml.includes('/repo/claude-root'), 'Info Bar uses the active AI window touched repo root, not the raw pane cwd subdir');
    assert.ok(parityMetaHtml.includes('claude-branch') && parityMetaHtml.includes('0 dirty') && parityMetaHtml.includes('3 ahead'), 'Info Bar git summary matches the active window metadata');
    assert.equal(parityMetaHtml.includes('/repo/claude-root/src/deep'), false, 'Info Bar does not show the active AI window raw cwd subdir when touched repo metadata exists');
    assert.equal(parityMetaHtml.includes('codex-branch') || parityMetaHtml.includes('4 dirty'), false, 'Info Bar does not leak selected-pane git state for the inactive Codex window');

    api.setAutoApproveStateForTest('6', {
      agent_windows: [{kind: 'codex', state: 'working', working_elapsed_seconds: 3720, window_index: 0, window_name: 'codex', window_label: '0:codex'}],
    });
    const singleText = api.sessionPopoverHtml('6', {...baseInfo, agents: [{kind: 'codex'}]}, 'codex', false).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    assert.ok(singleText.includes(`0:codex — ${api.t('state.workingFor', {duration: '1h 02m'})}`), '1-agent tabs use the shared localized compact elapsed formatter with the window label');

    const perWindowInfo = {
      selected_pane: {current_path: '/repo/selected-session-path'},
      project: {git: {root: '/repo/session-root', branch: 'session-branch'}},
      agents: [{kind: 'claude'}, {kind: 'codex'}],
      panes: [
        {window: '0', pane: '0', window_active: true, active: true, process_label: 'claude', process_label_pid: 12345, command: 'claude', current_path: '/home/u'},
        {window: '1', pane: '0', window_active: false, active: true, process_label: 'codex', process_label_pid: 24680, command: 'codex', current_path: '/home/u'},
      ],
      window_metadata: [
        {window: '0', window_index: 0, path: '/home/u', git: {root: '/repo/claude', branch: 'claude-branch', dirty_count: 2, head: 'abc1234 claude head'}},
        {window: '1', window_index: 1, path: '/home/u', git: {root: '/repo/codex-a', branch: 'codex-branch', dirty_count: 0, head: 'def5678 codex head'}},
      ],
    };
    api.setTranscriptInfoForTest('5', perWindowInfo);
    api.setAutoApproveStateForTest('5', {
      agent_windows: [
        {kind: 'claude', state: 'working', working_elapsed_seconds: 10, window_index: 0, window_label: '0:claude', pid: 12345, active: true, path_entries: [{path: '/repo/claude', mtime: 100, git: {root: '/repo/claude', branch: 'claude-branch', dirty_count: 2, head: 'abc1234 claude head'}}], git: {root: '/repo/claude', branch: 'claude-branch', dirty_count: 2, head: 'abc1234 claude head'}, transcript: '/logs/claude-session.jsonl', transcript_id: 'claude-session-id'},
        {kind: 'codex', state: 'idle', idle_since: now - 120, last_active_ts: now - 120, window_index: 1, window_label: '1:codex', pid: 24680, active: false, path_entries: [{path: '/repo/codex-a', mtime: 300, git: {root: '/repo/codex-a', branch: 'codex-branch', dirty_count: 0, head: 'def5678 codex head'}}, {path: '/repo/codex-b', mtime: 200, git: {root: '/repo/codex-b', branch: 'codex-b-branch', dirty_count: 0}}], git: {root: '/repo/codex-a', branch: 'codex-branch', dirty_count: 0, head: 'def5678 codex head'}, transcript: '/logs/codex-thread.jsonl', transcript_id: 'codex-thread-id'},
      ],
    });
    const perWindowHtml = api.sessionPopoverHtml('5', perWindowInfo, 'claude', false);
    const perWindowText = perWindowHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    assert.ok(perWindowText.includes('tmux sub-window 0:claude') && perWindowText.includes('/repo/claude') && perWindowText.includes('claude-branch'), 'popover attributes path and branch to the Claude window');
    assert.ok(perWindowText.includes('tmux sub-window 1:codex') && perWindowText.includes('/repo/codex-a') && perWindowText.includes('/repo/codex-b') && perWindowText.includes('codex-branch'), 'popover attributes touched repo paths and branch to the Codex window');
    assert.equal(perWindowText.includes('/home/u'), false, 'touched repo attribution replaces the bare pane cwd fallback in per-window agent popovers');
    assert.ok(perWindowText.includes('tmux sub-window 0:claude (pid=12345)'), 'popover header shows the Claude PID from the same pane record source as Tabber');
    assert.ok(perWindowText.includes('tmux sub-window 1:codex (pid=24680)'), 'popover header shows the Codex PID from the same pane record source as Tabber');
    assert.ok(perWindowHtml.includes('Session ID') && perWindowHtml.includes('data-copy-path="claude-session-id"') && perWindowHtml.includes('data-copy-path="/logs/claude-session.jsonl"'), 'HT1/HT3: agent popovers show session ID and transcript location with shared copy buttons');
    assert.equal(perWindowHtml.includes('Transcript ID'), false, 'Codex/Claude ID rows are no longer mislabeled as transcript IDs');
    assert.ok(/popover-label">Transcript<\/div><div class="popover-value">[\s\S]*data-copy-path="\/logs\/claude-session\.jsonl"/.test(perWindowHtml), 'the transcript path remains a separate Transcript row');
    assert.ok(perWindowHtml.includes('data-copy-path="codex-thread-id"') && perWindowHtml.includes('data-copy-path="/logs/codex-thread.jsonl"'), 'HT2: transcript rows are attributed per AI window');
    assert.match(perWindowHtml, /popover-label">Transcript<[^]*?data-copy-path="\/logs\/codex-thread\.jsonl"[^]*?popover-label">path<[^]*?data-copy-path="\/repo\/codex-a"[^]*?popover-label">path<[^]*?data-copy-path="\/repo\/codex-b"[^]*?popover-label">branch</, 'each window groups its transcript and checkout paths before Git details');
    assert.equal(perWindowText.split('tmux sub-window 0:claude').length - 1, 1, 'Claude window label appears once in the merged state/metadata row');
    assert.equal(perWindowText.split('tmux sub-window 1:codex').length - 1, 1, 'Codex window label appears once in the merged state/metadata row');
    assert.equal(perWindowHtml.includes('session-window-metadata-title'), false, 'per-window metadata no longer repeats the tmux sub-window label as a title');
    assert.equal(perWindowText.includes('/repo/selected-session-path'), false, 'multi-agent popover does not render the old selected-pane path as a flat session path');
    const sharedWindowInfo = {
      ...perWindowInfo,
      window_metadata: [
        {window: '0', window_index: 0, path: '/repo/shared', git: {root: '/repo/shared', branch: 'shared-branch'}},
        {window: '1', window_index: 1, path: '/repo/shared', git: {root: '/repo/shared', branch: 'shared-branch'}},
      ],
    };
    api.setAutoApproveStateForTest('5', {
      agent_windows: [
        {kind: 'claude', state: 'working', working_elapsed_seconds: 10, window_index: 0, window_label: '0:claude', pid: 12345, active: true, path_entries: [{path: '/repo/shared', mtime: 100, git: {root: '/repo/shared', branch: 'shared-branch'}}], git: {root: '/repo/shared', branch: 'shared-branch'}},
        {kind: 'codex', state: 'idle', idle_since: now - 120, last_active_ts: now - 120, window_index: 1, window_label: '1:codex', pid: 24680, active: false, path_entries: [{path: '/repo/shared', mtime: 90, git: {root: '/repo/shared', branch: 'shared-branch'}}], git: {root: '/repo/shared', branch: 'shared-branch'}},
      ],
    });
    const sharedHtml = api.sessionPopoverHtml('5', sharedWindowInfo, 'claude', false);
    const sharedText = sharedHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    assert.equal(sharedText.split('tmux sub-window 0:claude').length - 1, 1, 'shared-path Claude window label appears once');
    assert.equal(sharedText.split('tmux sub-window 1:codex').length - 1, 1, 'shared-path Codex window label appears once');
    assert.equal(sharedText.split('/repo/shared').length - 1, 1, 'shared metadata collapses to one path block after the window rows');
    assert.equal(sharedHtml.includes('session-window-metadata-title'), false, 'shared metadata no longer renders a duplicate label title');

    const sessionsCss = fs.readFileSync('static_src/css/yomux/20_sessions_popovers.css', 'utf8');
    assert.ok(/\.session-agent-window-block > \.session-agent-row\s*\{[\s\S]*background:\s*var\(--pane-inactive-tab-bg\)/.test(sessionsCss), 'per-window popover headers use the pane-tab shaded background token');
    assert.ok(/\.session-agent-window-block > \.session-agent-row\.current\s*\{[\s\S]*background:\s*var\(--active-tab-muted-bg\)/.test(sessionsCss), 'current per-window popover header uses the active muted tab background token');
    assert.ok(/\.session-agent-row\s*\{[\s\S]*display:\s*block[\s\S]*overflow-wrap:\s*anywhere[\s\S]*white-space:\s*normal/.test(sessionsCss), 'popover window rows use inline text flow and wrap long labels instead of keeping a fixed left flex column');
  });

  test('tab search fields index PR and Linear metadata', () => {
    const api = loadYomux();
    const info = {
      selected_pane: {target: '%4', window: '0', pane: '0', current_path: '/home/test/project/project3'},
      panes: [{target: '%4', window: '0', pane: '0', active: true, window_active: true, current_path: '/home/test/project/project3'}],
      project: {
        git: {branch: 'keivenc/GH-2132__reasoning-dangling-end-marker', root: '/home/test/project/project3'},
        pull_request: {
          number: 9981,
          title: 'fix(parser): parse dangling reasoning end markers',
          description: 'Parser PR description mentions fallback recovery',
          status_label: 'CI failing',
          checks: {state: 'failure'},
        },
        linear: [{identifier: 'GH-2132', title: 'DeepWell V4 validation'}],
      },
    };
    api.setTranscriptInfoForTest('4', info);
    const graphInfo = api.transcriptInfoForTest('4');

    const detail = api.tabMenuDetailText('4', graphInfo);
    const searchFields = api.tabSearchFields('4');
    assert.ok(searchFields.includes('PR'), 'tab search fields include the literal PR token');
    assert.ok(searchFields.includes('PR#9981'), 'tab search fields include PR#number');
    assert.ok(searchFields.includes('#9981'), 'tab search fields include #number');
    assert.ok(searchFields.includes('9981'), 'tab search fields include bare PR number');
    assert.ok(searchFields.includes('Parser PR description mentions fallback recovery'), 'tab search fields include the PR description');
    assert.ok(searchFields.includes('GH-2132'), 'tab search fields include Linear identifiers from issue objects');
    assert.ok(searchFields.includes('DeepWell V4 validation'), 'tab search fields include Linear titles from issue objects');
    assert.ok(detail.includes('GH-2132__reasoning-dangling-end-marker'), 'tab menu detail includes fuller branch name');
    assert.ok(detail.includes('~/project/project3'), 'tab menu detail includes compact path');
    const prFailingLabel = api.t('pr.ci.failing');
    assert.ok(detail.includes(`#9981 ${prFailingLabel}`), 'tab menu detail includes localized PR and status');
    assert.ok(detail.includes('GH-2132'), 'tab menu detail includes Linear identifier');
    assert.ok(detail.startsWith(`#9981 ${prFailingLabel}`), 'tab menu detail starts with the tab description');
    assert.equal(detail.indexOf(`#9981 ${prFailingLabel}`, 1), -1, 'tab description does not repeat the same PR label');

    const slots = api.emptyLayoutSlots();
    slots[api.layoutTreeKey] = api.leafNode('left');
    slots.left = api.paneStateWithTabs(['4'], '4');
    api.setLayoutSlotsForTest(slots);
    const command = api.menuTabCommand('4');
    assert.ok(command.ariaLabel.includes('GH-2132__reasoning-dangling-end-marker'), 'tab menu row aria label carries detail');
    assert.ok(command.html.includes('fix(parser): parse dangling reasoning end markers'), 'tab menu row includes long PR title');
    assert.ok(command.html.includes('pane-tab-core'), 'tab menu row uses pane tab markup');

    const popover = api.sessionPopoverHtml('4', graphInfo, 'codex', true);
    assert.ok(popover.indexOf('popover-label">Linear') < popover.indexOf('popover-label">PR'), 'tab popover lists Linear before PR');
  });

  // a session is findable by an OTHER-branch PR / branch name / Linear ID — the same
  // project.git.other_branches data YO!info shows — not only its current-branch PR.
  test('other-branch PR metadata stays searchable', () => {
    const api = loadYomux();
    const info = {
      selected_pane: {current_path: '/home/test/vortex4'},
      project: {
        git: {
          branch: 'main',
          root: '/home/test/vortex4',
          other_branches: {
            branches: [
              {
                name: 'keivenc/ABC-2193__other-work',
                current: false,
                subject: 'feat: branch subject text',
                pull_request: {number: 10289, title: 'feat: other branch work', description: 'PR body explains cut over parser wiring', linear_ids: ['ABC-2200']},
                linear_ids: ['ABC-2193'],
              },
            ],
          },
        },
      },
    };
    api.setTranscriptInfoForTest('4', info);
    const fields = api.tabSearchFields('4');
    assert.ok(fields.includes('#10289'), 'an other-branch PR is indexed as #N');
    assert.ok(fields.includes('PR#10289'), '...and as PR#N');
    assert.ok(fields.includes('10289'), '...and as a bare number');
    assert.ok(fields.includes('keivenc/ABC-2193__other-work'), 'the other branch name is indexed');
    assert.ok(fields.includes('feat: branch subject text'), 'the other branch subject is indexed');
    assert.ok(fields.includes('ABC-2193'), 'the other-branch Linear ID is indexed');
    assert.ok(fields.includes('ABC-2200'), 'the other-branch PR Linear IDs are indexed');
    assert.ok(fields.includes('feat: other branch work'), 'the other-branch PR title is indexed');
    assert.ok(fields.includes('PR body explains cut over parser wiring'), 'the other-branch PR description is indexed');
    assert.ok(Number.isFinite(api.tabSearchScore('4', 'cut over')), 'searching other-branch PR description matches the session');
    assert.ok(api.tabSearchScore('4', '#10289') >= 0, 'searching #10289 matches the session');
    assert.ok(api.tabSearchScore('4', 'ABC-2193') >= 0, 'searching the Linear ID matches the session');
    api.setCommandPaletteStateForTest('command', 'cut over');
    const visibleRows = api.commandPaletteRankItems(api.commandPaletteItems(), 'cut over').slice(0, 500);
    assert.ok(visibleRows.some(item => item.targetItem === '4'), 'Shift-Cmd-P searching cut over shows the matching pane');
  });

  await testAsync('Shift-Cmd-P opens tabs in the focused pane', async () => {
    const api = loadYomux('', ['1', '2']);
    const slots = api.emptyLayoutSlots();
    slots.left = api.paneStateWithTabs([api.prefsItemId], api.prefsItemId);
    slots.slot1 = api.paneStateWithTabs(['2'], '2');
    slots[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 50);
    api.setLayoutSlotsForTest(slots);
    api.setFocusedPanelItem('2');
    api.setCommandPaletteStateForTest('command', 'preferences');

    assert.equal(api.fileEditorActivationSlotForTest(), 'slot1', 'setup: focused pane is the activation target');
    const tabItem = api.commandPaletteItems().find(item => item.key === `tab:${api.prefsItemId}`);
    assert.ok(tabItem, 'Shift-Cmd-P exposes existing tabs');
    await api.invokeCommandPaletteItemForTest(tabItem);

    assert.deepStrictEqual(canonical(api.currentSlots().slot1), {tabs: ['2', api.prefsItemId], active: api.prefsItemId}, 'Shift-Cmd-P moves the tab into the focused pane instead of jumping to its old pane');
  });

  test('current-branch PR metadata stays searchable', () => {
    const api = loadYomux('', ['2']);
    api.setTranscriptInfoForTest('2', {
      selected_pane: {current_path: '/home/test/vortex/vortex2'},
      project: {
        git: {
          branch: 'keivenchang/ABC-2223__zephyrus-reasoning-end-token-stream-split',
          root: '/home/test/vortex/vortex2',
          other_branches: {
            branches: [
              {
                name: 'keivenchang/ABC-2223__zephyrus-reasoning-end-token-stream-split',
                current: true,
                subject: 'Rework parser debug taps to always-on anomaly detection',
                pull_request: {number: 10569, title: 'Rework parser debug taps to always-on anomaly detection'},
                linear_ids: ['ABC-2223'],
              },
            ],
          },
        },
      },
    });
    api.setFileQuickOpenCandidatesForTest('/home/test/vortex', Array.from({length: 80}, (_, index) => ({
      name: `10569-noise-${index}.txt`,
      path: `/home/test/vortex/noise/10569-noise-${index}.txt`,
      relative_path: `noise/10569-noise-${index}.txt`,
    })));
    api.setCommandPaletteStateForTest('command', '10569');
    const fields = api.tabSearchFields('2');
    assert.ok(fields.includes('10569'), 'current branch PR from other_branches is indexed as a bare number');
    assert.ok(api.tabMenuDetailText('2').includes('#10569'), 'current branch PR from other_branches is visible in the tab detail');
    const rows = api.commandPaletteRankItems(api.commandPaletteItems(), '10569').slice(0, 8);
    const row = rows.find(item => item.targetItem === '2');
    assert.ok(row, 'Shift-Cmd-P searching the current PR number keeps the matching pane on the first screen');
    assert.ok(row.detail.startsWith('PR #10569 · '), 'Shift-Cmd-P row detail puts the matching PR number before long branch/path text');
    const popupText = api.commandPaletteResultsHtmlForTest().replace(/<[^>]+>/g, '');
    assert.ok(popupText.includes('PR #10569'), 'rendered Shift-Cmd-P popup visibly shows the matching PR number');
  });

  test('YO!info groups shared tab path branch and PR records', () => {
    const api = loadYomux('', ['wt']);
    api.setTranscriptInfoForTest('wt', {
      project: {
        git: {
          root: '/home/test/yolomux.dev3',
          cwd: '/home/test/yolomux.dev3',
          worktree: {
            path: '/home/test/yolomux.dev3',
            parent_root: '/home/test/yolomux',
            name: 'yolomux.dev3',
          },
          other_branches: {
            branches: [
              {name: 'yolomux.dev3', current: true, updated: 'today', updated_ts: 1, subject: 'worktree path row'},
            ],
          },
        },
      },
    });
    const [row] = api.infoBranchRows();
    assert.equal(row.pathLabel, '~/yolomux.dev3 — worktree of ~/yolomux', 'YO!info path shows the compact full path and its worktree parent');
    assert.equal(row.pathTitle, '/home/test/yolomux.dev3 — worktree of /home/test/yolomux', 'YO!info path tooltip keeps the absolute path and parent');
  });

  test('YO!info distinguishes checkout and worktree path identity', () => {
    const api = loadYomux('', ['parent', 'linked']);
    api.setTranscriptInfoForTest('parent', {
      project: {
        git: {
          root: '/repo/main',
          branch: 'bug-10719',
          other_branches: {
            branches: [
              {name: 'bug-10719', current: true, updated: 'today', updated_ts: 300, subject: 'parent checkout branch'},
            ],
          },
        },
        repos: [],
        pull_request: null,
        linear: [],
      },
    });
    const linkedGit = {
      root: '/repo/main',
      branch: 'bug-10719',
      worktree: {
        path: '/repo/wt-bug-10719',
        parent_root: '/repo/main',
        name: 'wt-bug-10719',
      },
      other_branches: {
        branches: [
          {name: 'bug-10719', current: true, updated: 'now', updated_ts: 500, subject: 'linked checkout branch'},
        ],
      },
    };
    api.setTranscriptInfoForTest('linked', {
      agent_windows: [
        {kind: 'codex', state: 'idle', window_index: 0, git: linkedGit, path_entries: [{path: '/repo/wt-bug-10719', git: linkedGit}]},
      ],
      project: {
        git: linkedGit,
        repos: [],
        pull_request: null,
        linear: [],
      },
    });

    const rowKey = row => `${row.path}\n${row.branch}`;
    const rows = new Map(api.infoBranchRows().map(row => [rowKey(row), row]));
    assert.equal(rows.size, 2, 'YO!info keeps parent checkout and linked worktree rows separate even when branch names match');
    assert.deepStrictEqual([...rows.keys()].sort(), ['/repo/main\nbug-10719', '/repo/wt-bug-10719\nbug-10719']);
    assert.deepStrictEqual(canonical(rows.get('/repo/main\nbug-10719').tabAgents.map(item => item.label)), ['parent / no AI'], 'parent checkout keeps its own Tab/AI owner');
    assert.deepStrictEqual(canonical(rows.get('/repo/wt-bug-10719\nbug-10719').tabAgents.map(item => item.label)), ['linked / 0:codex'], 'linked worktree keeps its own Tab/AI owner');
    assert.equal(rows.get('/repo/wt-bug-10719\nbug-10719').pathLabel, '/repo/wt-bug-10719 — worktree of /repo/main', 'linked worktree displays the checkout path and parent context');

    const relationshipKeys = api.infoRelationshipRecords()
      .filter(record => record.branchKey === 'bug-10719')
      .map(record => `${record.pathKey}|${record.tabLabel}|${record.aiLabel}`)
      .sort();
    assert.deepStrictEqual(canonical(relationshipKeys), [
      `/repo/main|parent|${api.t('info.missing.ai')}`,
      '/repo/wt-bug-10719|linked|0:codex',
    ], 'YO!info relationship records use the checkout path, not the shared parent root, as Path identity');
  });

  test('YO!info builds branch records from the repository inventory', () => {
    const api = loadYomux('', ['s1']);
    api.setTranscriptInfoForTest('s1', {
      selected_pane: {target: '%s1', window: '0', pane: '0', current_path: '/repo/app'},
      panes: [{target: '%s1', window: '0', pane: '0', active: true, window_active: true, current_path: '/repo/app'}],
      agents: [{kind: 'shell', pane_target: '%s1'}],
      project: {
        git: {
          root: '/repo/app',
          branch: 'main',
          other_branches: {
            branches: [
              {name: 'main', current: true, updated: '1 minute ago', updated_ts: 300, subject: 'app current'},
              {name: 'feature/app', current: false, updated: '2 minutes ago', updated_ts: 200, subject: 'app feature'},
            ],
          },
        },
        repos: [
          {
            root: '/repo/app',
            branch: 'main',
            other_branches: {
              branches: [
                {name: 'main', current: true, updated: '1 minute ago', updated_ts: 300, subject: 'duplicate app current'},
              ],
            },
          },
          {
            root: '/repo/lib',
            branch: 'lib-main',
            other_branches: {
              branches: [
                {name: 'lib-main', current: true, updated: 'today', updated_ts: 400, subject: 'lib current'},
                {name: 'feature/lib', current: false, updated: 'yesterday', updated_ts: 100, subject: 'lib feature'},
              ],
            },
          },
        ],
        pull_request: null,
        linear: [],
      },
    });
    const rowKey = row => `${row.path}\n${row.branch}`;
    const rows = new Map(api.infoBranchRows().map(row => [rowKey(row), row]));
    assert.deepStrictEqual(canonical(rows.get('/repo/app\nmain').tabAgents.map(item => item.label)), ['s1 / shell'], 'YO!info lists the Tab/RuntimeActor entry for the primary checked-out branch');
    assert.equal(rows.get('/repo/app\nfeature/app').session, '', 'YO!info leaves non-current primary repo branches unassigned');
    assert.deepStrictEqual(canonical(rows.get('/repo/lib\nlib-main').tabAgents.map(item => item.label)), [], 'YO!info keeps a secondary checked-out worktree visible without fabricating an actor ownership edge');
    assert.equal(rows.get('/repo/lib\nfeature/lib').session, '', 'YO!info shows secondary repo branches without pretending the session owns them');
    assert.equal(rows.get('/repo/lib\nfeature/lib').updatedTs, 100, 'YO!info keeps the branch last-modified timestamp from the touched repo inventory');
    assert.equal(rows.get('/repo/lib\nfeature/lib').pathLabel, '/repo/lib', 'YO!info shows the secondary touched repo path');
  });

  test('YO!info respects explicit window branch ownership', () => {
    const api = loadYomux('', ['s1', 'shell', 'activity']);
    api.setTranscriptInfoForTest('s1', {
      agent_windows: [{kind: 'codex', state: 'idle', window_index: 1, git: {root: '/repo/app', branch: 'feature/app'}}],
      project: {
        git: {
          root: '/repo/app',
          branch: 'main',
          other_branches: {
            branches: [
              {name: 'main', current: true, updated: 'today', updated_ts: 400, subject: 'app main'},
              {name: 'feature/app', current: false, updated: 'yesterday', updated_ts: 300, subject: 'agent branch'},
              {name: 'feature/other', current: false, updated: 'last week', updated_ts: 100, subject: 'unowned branch'},
            ],
          },
        },
        pull_request: null,
        linear: [],
      },
    });
    api.setTranscriptInfoForTest('shell', {
      selected_pane: {target: '%shell', window: '2', pane: '0', current_path: '/repo/app'},
      panes: [{target: '%shell', window: '2', pane: '0', current_path: '/repo/app', active: true, window_active: true}],
      project: {
        git: {
          root: '/repo/app',
          branch: 'feature/shell',
          other_branches: {
            branches: [
              {name: 'feature/shell', current: true, updated: 'now', updated_ts: 500, subject: 'shell window branch'},
            ],
          },
        },
        repos: [],
        pull_request: null,
        linear: [],
      },
    });
    api.setTranscriptInfoForTest('activity', {
      selected_pane: {target: '%activity', window: '0', pane: '0', current_path: '/repo/activity'},
      panes: [{target: '%activity', window: '0', pane: '0', current_path: '/repo/activity', active: true, window_active: true}],
      agent_windows: [{
        kind: 'claude',
        state: 'working',
        window_index: 0,
        pane_target: '%activity',
        git: {root: '/repo/activity', branch: 'feature/activity'},
      }],
      project: {
        git: {
          root: '/repo/activity',
          branch: 'feature/activity',
          other_branches: {
            branches: [
              {name: 'feature/activity', current: true, updated: 'now', updated_ts: 600, subject: 'activity window branch'},
            ],
          },
        },
        repos: [],
        pull_request: null,
        linear: [],
      },
    });

    const rowKey = row => `${row.path}\n${row.branch}`;
    const rows = new Map(api.infoBranchRows().map(row => [rowKey(row), row]));
    assert.deepStrictEqual(canonical(rows.get('/repo/app\nfeature/app').tabAgents.map(item => item.label)), ['s1 / 1:codex'], 'YO!info assigns a non-current branch to the AI window whose git metadata names that branch');
    assert.equal(rows.get('/repo/app\nfeature/other').session, '', 'YO!info keeps unrelated non-current branches unassigned');
    assert.deepStrictEqual(canonical(rows.get('/repo/app\nfeature/shell').tabAgents.map(item => item.label)), ['shell / no AI'], 'YO!info uses tmux sub-window git metadata as a branch source even without an AI window');
    assert.deepStrictEqual(canonical(rows.get('/repo/activity\nfeature/activity').tabAgents.map(item => item.label)), ['activity / 0:claude'], 'YO!info uses activity agent-window git metadata as a branch source when transcript project metadata has no repo inventory');

    const records = api.infoRelationshipRecords();
    const featureRecord = records.find(record => record.pathKey === '/repo/app' && record.branchKey === 'feature/app');
    assert.equal(`${featureRecord?.tabLabel}|${featureRecord?.aiLabel}`, 's1|1:codex', 'YO!info relationship records carry explicit non-current branch ownership instead of No tab / No AI');
    assert.equal(records.some(record => record.pathKey === '/repo/app' && record.branchKey === 'feature/app' && record.tabLabel === 'No tab'), false, 'YO!info does not emit a No tab fallback for an explicitly owned branch');
  });

  test('YO!info aggregates branch records across tabs and agents', () => {
    const api = loadYomux('', ['s1', 's2']);
    const project = {
      git: {
        root: '/repo/app',
        branch: 'main',
        other_branches: {
          branches: [
            {name: 'main', current: true, updated: '1 minute ago', updated_ts: 300, subject: 'app current'},
          ],
        },
      },
      pull_request: null,
      linear: [],
    };
    api.setTranscriptInfoForTest('s1', {
      agent_windows: [{kind: 'claude', state: 'working', window_index: 0, git: {root: '/repo/app', branch: 'main'}}],
      project,
    });
    api.setTranscriptInfoForTest('s2', {
      agent_windows: [{kind: 'codex', state: 'idle', window_index: 1, git: {root: '/repo/app', branch: 'main'}}],
      project,
    });

    const [row] = api.infoBranchRows();

    assert.equal(row.path, '/repo/app');
    assert.equal(row.branch, 'main');
    assert.deepStrictEqual(canonical(row.tabAgents.map(item => item.label)), ['s1 / 0:claude', 's2 / 1:codex'], 'YO!info aggregates every Tab/AI pair for a path+branch row');
    assert.equal(row.session, 's1 / 0:claude, s2 / 1:codex', 'the legacy sort text follows the aggregated Tab/AI labels');
  });

  test('YO!info active sub-window follows tmux signals', () => {
    const api = loadYomux('', ['meta-preview']);
    const project = {
      git: {
        root: '/repo/app',
        branch: 'main',
        other_branches: {
          branches: [
            {name: 'main', current: true, updated: 'now', updated_ts: 10, subject: 'main'},
          ],
        },
      },
      pull_request: null,
      linear: [],
    };
    api.setTranscriptInfoForTest('meta-preview', {
      selected_pane: {target: 'meta-preview:0.0', window: '0', pane: '0', current_path: '/repo/app'},
      panes: [
        {target: 'meta-preview:0.0', window: '0', pane: '0', window_active: true, active: true, process_label: 'codex', command: 'codex', current_path: '/repo/app'},
        {target: 'meta-preview:1.0', window: '1', pane: '0', window_active: false, active: true, process_label: 'claude', command: 'claude', current_path: '/repo/app'},
      ],
      agent_windows: [
        {kind: 'codex', state: 'idle', current: true, window_active: true, window_index: 0, git: {root: '/repo/app', branch: 'main'}},
        {kind: 'claude', state: 'idle', current: false, window_active: false, window_index: 1, git: {root: '/repo/app', branch: 'main'}},
      ],
      project,
    });

    api.applyTmuxSignalsPayloadForTest({windows: [{
      session: 'meta-preview',
      window_index: '0',
      active: false,
      panes: [{target: 'meta-preview:0.0', pane_id: 'meta-preview:0.0', pane_index: '0', window_index: '0', active: true, current_path: '/repo/app', current_command: 'codex'}],
    }, {
      session: 'meta-preview',
      window_index: '1',
      active: true,
      panes: [{target: 'meta-preview:1.0', pane_id: 'meta-preview:1.0', pane_index: '0', window_index: '1', active: true, current_path: '/repo/app', current_command: 'claude'}],
    }]});

    const rows = api.sessionAgentWindowStatusPayloadsForTest('meta-preview', api.transcriptInfoForTest('meta-preview'));
    assert.equal(rows.find(row => row.window_index === 0)?.window_active, false, 'stale agent_windows current flags are cleared when tmux says window 0 is inactive');
    assert.equal(rows.find(row => row.window_index === 1)?.window_active, true, 'stale agent_windows current flags follow the active tmux sub-window');
    const records = api.infoRelationshipRecords();
    assert.equal(records.find(record => record.aiWindow === '0')?.aiWindowActive, false, 'YO!info record state clears the old active sub-window');
    assert.equal(records.find(record => record.aiWindow === '1')?.aiWindowActive, true, 'YO!info record state follows the switched tmux sub-window');
    const html = api.infoTreeHtmlForTest(records, ['path']);
    assert.ok(/class="tab tmux-window-button info-tree-ai-window-button active"[\s\S]*data-info-open-ai-window="1"/.test(html), 'YO!info renders the switched tmux sub-window as the active Info Bar-style button');
    assert.equal(/class="tab tmux-window-button info-tree-ai-window-button active"[\s\S]*data-info-open-ai-window="0"/.test(html), false, 'YO!info does not keep the previous sub-window button active after a tmux switch');
    const activitySource = fs.readFileSync('static_src/js/yomux/35_agent_window_activity.js', 'utf8');
    assert.ok(/function sessionAgentWindowStatusModel[\s\S]*activeTmuxWindowIndexFromInfo\(info\)[\s\S]*agentWindowWithInfoActiveWindow\(agent, activeIndex\)[\s\S]*function sessionAgentWindowStatusPayloads[\s\S]*sessionAgentWindowStatusModel\(session, info, autoPayload\)\.agents/.test(activitySource), 'the shared status model normalizes current/window_active from live tmux pane state before every consumer, including YO!info, reads it');
  });

  test('YO!info relationship grouping preserves shared records', () => {
    const {api, records, appMainRecord} = infoRelationshipFixture();
    assert.deepStrictEqual(canonical(records.map(record => `${record.tabLabel}|${record.aiLabel}|${record.pathKey}|${record.branchKey}`)), [
      'tab-a|0:claude|/repo/app|main',
      'tab-b|0:codex|/repo/app|main',
      'tab-a|0:codex|/repo/lib|lib-main',
      'tab-a|0:claude|/repo/app|feature/app',
      'tab-b|0:codex|/repo/app|feature/app',
    ], 'YO!info emits direct branch owners first, then path-level Tab/AI relationships for branches without direct owners');
    assert.equal(records.some(record => record.prLabel === '#11 App feature PR linked through path' && record.tabLabel === 'No tab'), false, 'YO!info does not list a PR as No tab when its branch path is tied to a Tab');
    const appFeatureRecord = records.find(record => record.pathKey === '/repo/app' && record.branchKey === 'feature/app' && record.tabLabel === 'tab-a');
    assert.equal(appFeatureRecord?.prLabel, '#11', 'YO!info relationship records keep the PR number as the compact clickable label');
    assert.equal(appFeatureRecord?.prTitle, '#11 App feature PR linked through path', 'YO!info relationship records keep the full PR title beside the linked number');
    assert.equal(appFeatureRecord?.prUrl, 'https://example.test/pull/11', 'YO!info relationship records carry the PR URL so the PR number is clickable');
    assert.equal(appFeatureRecord?.prLifecycleText, 'MERGED', 'YO!info relationship records carry PR lifecycle status for merged badges');
    assert.equal(appMainRecord?.tabLabel, 'tab-a', 'YO!info keeps the bare session identity separate from the displayed work description');
    assert.equal(Object.hasOwn(appMainRecord, 'tabWorkDescription'), false, 'YO!info relationships do not carry a parallel Tab detail that can drift from the shared tab renderer');
    assert.equal(appMainRecord?.prLifecycleText, 'OPEN', 'YO!info relationship records carry explicit Open lifecycle status');
    assert.equal(appMainRecord?.prCiText, api.t('pr.ci.failing'), 'YO!info relationship records carry the shared localized CI status separately from PR description');
    assert.equal(appMainRecord?.aiState, 'working', 'YO!info relationship records carry agent-window state for activity dots');
    assert.deepStrictEqual(canonical(api.infoFilteredRecordsForTest(records, 'feature linked').map(record => `${record.tabLabel}|${record.branchLabel}|${record.prTitle}`)), [
      'tab-a|feature/app|#11 App feature PR linked through path',
      'tab-b|feature/app|#11 App feature PR linked through path',
    ], 'YO!info search filters relationships by fuzzy PR description matches');
    assert.deepStrictEqual(canonical(api.infoFilteredRecordsForTest(records, 'XYZ10').map(record => record.branchLabel)), ['main', 'main'], 'YO!info search matches Linear identifiers without requiring exact punctuation');
    assert.deepStrictEqual(canonical(api.infoFilteredRecordsForTest(records, 'codx').map(record => `${record.tabLabel}|${record.aiLabel}|${record.pathLabel}`)), [
      'tab-b|0:codex|/repo/app',
      'tab-a|0:codex|/repo/lib',
      'tab-b|0:codex|/repo/app',
    ], 'YO!info search can match a fuzzy tmux sub-window label inside the AI field');
    assert.deepStrictEqual(canonical(api.infoFilteredRecordsForTest(records, 'lib-main').map(record => `${record.tabLabel}|${record.aiLabel}|${record.pathLabel}`)), [
      'tab-a|0:codex|/repo/lib',
    ], 'YO!info search can match branch text inside the Branch field');
    assert.deepStrictEqual(canonical(api.infoFilteredRecordsForTest(records, 'codx lib-main').map(record => `${record.tabLabel}|${record.aiLabel}|${record.pathLabel}`)), [
      'tab-a|0:codex|/repo/lib',
    ], 'YO!info relationship search combines terms across canonical RuntimeActor and Branch fields');
    const visibleSearchRecords = [
      {id: 'tab-7777', tabKey: '7777', tabLabel: '7777', tabTitle: '7777', tabSession: '7777', aiKey: 'ai-0', aiKind: 'codex', aiWindow: '0', aiWindowIndex: 0, aiLabel: '0:codex', pathKey: '/repo/no-match', pathLabel: '/repo/no-match', pathTitle: '/repo/no-match', branchKey: 'main', branchLabel: 'main', branchTitle: 'main'},
      {id: 'split-seven', tabKey: '7', tabLabel: '7', tabTitle: '7', tabSession: '7', aiKey: 'ai-7', aiKind: 'codex', aiWindow: '7', aiWindowIndex: 7, aiLabel: '7:codex', pathKey: '/repo/7-path', pathLabel: '/repo/7-path', pathTitle: '/repo/7-path', branchKey: 'branch-7', branchLabel: 'branch-7', branchTitle: 'branch-7', prKey: '#70', prLabel: '#70', prTitle: '#70 one seven only', prNumber: 70, linearKey: 'ABC-7', linearLabel: 'ABC-7', linearTitle: 'ABC-7 one seven only'},
    ];
    assert.deepStrictEqual(canonical(api.infoFilteredRecordsForTest(visibleSearchRecords, '777').map(record => record.id)), ['tab-7777'], 'YO!info search does not assemble one fuzzy token from separate Tab/AI/Path/Branch/PR/Linear fields');
    api.setInfoSearchForTest('777', {publish: false});
    const searchHighlightHtml = api.infoTreeHtmlForTest(api.infoFilteredRecordsForTest(visibleSearchRecords, '777'), ['tab', 'path']);
    assert.ok(/class="info-tree-search-match">777<\/mark>7/.test(searchHighlightHtml), 'YO!info highlights the visible matched Tab session text');
    assert.equal(searchHighlightHtml.includes('split-seven'), false, 'YO!info search hides records that only contain split non-matching 7 values');
    api.setInfoSearchForTest('', {publish: false});
    api.setInfoSearchForTest('feature linked', {publish: false});
    assert.equal(api.currentInfoSearchForTest(), 'feature linked', 'YO!info stores the current search text');
    assert.ok(api.infoTreeHtmlForTest(api.infoFilteredRecordsForTest(records, api.currentInfoSearchForTest()), ['path', 'branch']).includes('data-info-search="feature linked"'), 'YO!info tree html records the active search query for DOM diagnostics');
    api.setInfoSearchForTest('', {publish: false});

    const tabTree = api.infoGroupTree(records, ['tab', 'ai', 'path', 'branch']);
    assert.deepStrictEqual(canonical(tabTree.children.map(group => `${group.dimension}:${group.label}:${group.count}`)), [
      'tab:tab-a:3',
      'tab:tab-b:2',
    ], 'grouping by Tab starts with Tab buckets and preserves per-tab relationship counts');

    const pathTree = api.infoGroupTree(records, ['path', 'branch', 'tab', 'ai'], {key: 'branch', dir: 'asc'});
    assert.deepStrictEqual(canonical(pathTree.children.map(group => `${group.dimension}:${group.label}:${group.count}`)), [
      'path:/repo/app:4',
      'path:/repo/lib:1',
    ], 'grouping by Path starts with Path buckets and shows one path can own multiple Tab/AI records');
    assert.deepStrictEqual(canonical(pathTree.children.find(group => group.label === '/repo/app').children.map(group => `${group.dimension}:${group.label}:${group.count}`)), [
      'branch:feature/app:2',
      'branch:main:2',
    ], 'path grouping nests branch buckets below each path');

    const prTree = api.infoGroupTree(records, ['pr', 'path', 'branch', 'tab'], {key: 'pr', dir: 'asc'});
    assert.deepStrictEqual(canonical(prTree.children.map(group => `${group.dimension}:${group.key}:${group.label}:${group.count}`)), [
      'pr:#10:#10 App main PR full description:2',
      'pr:#11:#11 App feature PR linked through path:2',
      'pr:__no_pr__:No PR:1',
    ], 'grouping by PR keeps the stable compact PR key but shows path-linked PRs under related Tab/AI records');

    const prDescTree = api.infoGroupTree(records, ['pr', 'path', 'branch', 'tab'], {key: 'pr', dir: 'desc'});
    assert.deepStrictEqual(canonical(prDescTree.children.map(group => group.label)), [
      '#11 App feature PR linked through path',
      '#10 App main PR full description',
      'No PR',
    ], 'YO!info PR sorting can be reversed while keeping rows without PRs last');

    const dateAscTree = api.infoGroupTree(records, ['pr', 'path', 'branch', 'tab'], {key: 'date', dir: 'asc'});
    assert.deepStrictEqual(canonical(dateAscTree.children.map(group => group.label)), [
      '#11 App feature PR linked through path',
      'No PR',
      '#10 App main PR full description',
    ], 'YO!info can sort grouped PR records by branch date oldest first');

    const tabDescTree = api.infoGroupTree(records, ['tab', 'ai', 'path', 'branch'], {key: 'tab', dir: 'desc'});
    assert.deepStrictEqual(canonical(tabDescTree.children.map(group => group.label)), [
      'tab-b',
      'tab-a',
    ], 'YO!info can sort group headers by Tab name in reverse lexical order');

    const numericPrTree = api.infoGroupTree([
      {prKey: '#1111', prLabel: '#1111 large PR', prTitle: '#1111 large PR', prNumber: 1111},
      {prKey: '#9', prLabel: '#9 something', prTitle: '#9 something', prNumber: 9},
      {prKey: '__no_pr__', prLabel: 'No PR', prTitle: 'No PR'},
    ], ['pr'], {key: 'pr', dir: 'asc'});
    assert.deepStrictEqual(canonical(numericPrTree.children.map(group => group.label)), [
      '#9 something',
      '#1111 large PR',
      'No PR',
    ], 'YO!info PR grouping sorts by PR number instead of lexical label order');
    const numericPrDescTree = api.infoGroupTree([
      {prKey: '#1111', prLabel: '#1111 large PR', prTitle: '#1111 large PR', prNumber: 1111},
      {prKey: '#9', prLabel: '#9 something', prTitle: '#9 something', prNumber: 9},
      {prKey: '__no_pr__', prLabel: 'No PR', prTitle: 'No PR'},
    ], ['pr'], {key: 'name', dir: 'desc'});
    assert.deepStrictEqual(canonical(numericPrDescTree.children.map(group => group.label)), [
      '#1111 large PR',
      '#9 something',
      'No PR',
    ], 'YO!info PR grouping reverses by extracted PR number while keeping missing PRs last');
    const numericLinearTree = api.infoGroupTree([
      {linearKey: 'ABC-1111', linearLabel: 'ABC-1111', linearTitle: 'ABC-1111 large issue'},
      {linearKey: 'ABC-9', linearLabel: 'ABC-9', linearTitle: 'ABC-9 small issue'},
      {linearKey: '__no_linear__', linearLabel: 'No Linear', linearTitle: 'No Linear'},
    ], ['linear'], {key: 'name', dir: 'asc'});
    assert.deepStrictEqual(canonical(numericLinearTree.children.map(group => group.label)), [
      'ABC-9 small issue',
      'ABC-1111 large issue',
      'No Linear',
    ], 'YO!info Linear grouping sorts by extracted issue number instead of lexical label order');
    const numericTabTree = api.infoGroupTree([
      {tabKey: 'tab-1111', tabLabel: 'tab-1111'},
      {tabKey: 'tab-9', tabLabel: 'tab-9'},
      {tabKey: '__no_tab__', tabLabel: 'No tab'},
    ], ['tab'], {key: 'name', dir: 'asc'});
    assert.deepStrictEqual(canonical(numericTabTree.children.map(group => group.label)), [
      'tab-9',
      'tab-1111',
      'No tab',
    ], 'YO!info Tab grouping sorts by the first extracted number before lexical fallback');
  });

  test('YO!info grouping presets persistence and relationship rows stay coherent', () => {
    const {api, records, appMainRecord} = infoRelationshipFixture();
    const lexicalBranchPathRecords = [
      {pathKey: '/repo/path-1111', pathLabel: '/repo/path-1111', branchKey: 'branch-1111', branchLabel: 'branch-1111'},
      {pathKey: '/repo/path-9', pathLabel: '/repo/path-9', branchKey: 'branch-9', branchLabel: 'branch-9'},
    ];
    assert.deepStrictEqual(canonical(api.infoGroupTree(lexicalBranchPathRecords, ['branch'], {key: 'name', dir: 'asc'}).children.map(group => group.label)), [
      'branch-1111',
      'branch-9',
    ], 'YO!info Branch grouping stays lexical instead of extracting numbers');
    assert.deepStrictEqual(canonical(api.infoGroupTree(lexicalBranchPathRecords, ['path'], {key: 'name', dir: 'asc'}).children.map(group => group.label)), [
      '/repo/path-1111',
      '/repo/path-9',
    ], 'YO!info Path grouping stays lexical instead of extracting numbers');
	    const missingSortRecords = [
	      {tabKey: '__no_tab__', tabLabel: 'No tab', aiKey: 'no-ai::No AI', aiLabel: 'No AI', pathKey: '__no_path__', pathLabel: 'No path', branchKey: '__no_branch__', branchLabel: 'No branch', prKey: '__no_pr__', prLabel: 'No PR', prTitle: 'No PR', linearKey: '__no_linear__', linearLabel: 'No Linear', linearTitle: 'No Linear'},
	      {tabKey: 'zeta-tab', tabSession: 'zeta-tab', tabLabel: 'zeta-tab', aiKey: 'z:codex', aiKind: 'codex', aiWindow: 'z', aiWindowIndex: 'z', aiLabel: 'z:codex', pathKey: '/zeta', pathLabel: '/zeta', branchKey: 'zeta', branchLabel: 'zeta', prKey: '#200', prLabel: '#200 zeta PR', prTitle: '#200 zeta PR', prNumber: 200, linearKey: 'ZZZ-200', linearLabel: 'ZZZ-200', linearTitle: 'ZZZ-200 zeta issue'},
	      {tabKey: 'alpha-tab', tabSession: 'alpha-tab', tabLabel: 'alpha-tab', aiKey: '0:claude', aiKind: 'claude', aiWindow: '0', aiWindowIndex: '0', aiLabel: '0:claude', pathKey: '/alpha', pathLabel: '/alpha', branchKey: 'alpha', branchLabel: 'alpha', prKey: '#100', prLabel: '#100 alpha PR', prTitle: '#100 alpha PR', prNumber: 100, linearKey: 'AAA-100', linearLabel: 'AAA-100', linearTitle: 'AAA-100 alpha issue'},
	    ];
	    assert.deepStrictEqual(canonical(api.infoGroupTree(missingSortRecords, ['tab'], {key: 'tab', dir: 'asc'}).children.map(group => group.label)), ['alpha-tab', 'zeta-tab', 'No tab'], 'YO!info A-Z Tab grouping treats No tab as after z');
	    assert.deepStrictEqual(canonical(api.infoGroupTree(missingSortRecords, ['tab', 'tmux-window'], {key: 'name', dir: 'asc'}).children[0].children.map(group => group.label)), ['0:claude'], 'YO!info tmux sub-window grouping sorts by window index under the Tab parent');
	    assert.deepStrictEqual(canonical(api.infoGroupTree(missingSortRecords, ['tab', 'ai'], {key: 'ai', dir: 'asc'}).children[0].children.map(group => group.label)), ['claude'], 'YO!info AI grouping sorts by agent identity under the Tab parent');
	    assert.deepStrictEqual(canonical(api.infoGroupTree(missingSortRecords, ['linear'], {key: 'linear', dir: 'asc'}).children.map(group => group.label)), ['AAA-100 alpha issue', 'ZZZ-200 zeta issue', 'No Linear'], 'YO!info A-Z Linear grouping treats No Linear as after z');
	    assert.deepStrictEqual(canonical(api.infoGroupTree(missingSortRecords, ['pr'], {key: 'pr', dir: 'asc'}).children.map(group => group.label)), ['#100 alpha PR', '#200 zeta PR', 'No PR'], 'YO!info A-Z PR grouping treats No PR as after numbered PRs');
    assert.deepStrictEqual(canonical(api.infoGroupTree(missingSortRecords, ['linear'], {key: 'linear', dir: 'desc'}).children.map(group => group.label)), ['ZZZ-200 zeta issue', 'AAA-100 alpha issue', 'No Linear'], 'YO!info reverse Linear grouping keeps No Linear after real Linear issues');
    assert.deepStrictEqual(canonical(api.infoGroupTree(missingSortRecords, ['pr'], {key: 'pr', dir: 'desc'}).children.map(group => group.label)), ['#200 zeta PR', '#100 alpha PR', 'No PR'], 'YO!info reverse PR grouping keeps No PR after numbered PRs');
	    assert.deepStrictEqual(canonical(api.infoGroupingPresetsForTest().map(preset => `${preset.key}:${preset.label}:${preset.grouping.join('>')}`)), [
	      'tab-tmux-window:Tab > tmux-window > Path:tab>tmux-window>path',
	      'tab-path:Tab > Path > tmux-window:tab>path>tmux-window',
      'path-branch:Path > Branch:git-worktree>local-repository>branch',
	      'linear-pr:Linear > PR:linear>pr',
      'pr-branch:PR > Branch:hosted-repository>pr>branch',
	    ], 'YO!info quick preset buttons abbreviate tmux sub-window as tmux-window');
	    assert.deepStrictEqual(canonical(api.currentInfoGroupingForTest()), ['tab', 'path', 'tmux-window'], 'YO!info defaults to Tab > Path > tmux sub-window');
	    api.setInfoGroupingPresetForTest('tab-tmux-window');
	    assert.deepStrictEqual(canonical(api.currentInfoGroupingForTest()), ['tab', 'tmux-window', 'path'], 'YO!info first quick preset selects Tab then tmux sub-window then Path');
	    api.setInfoGroupingPresetForTest('tab-path');
	    assert.deepStrictEqual(canonical(api.currentInfoGroupingForTest()), ['tab', 'path', 'tmux-window'], 'YO!info Tab > Path preset adds tmux sub-window as its third level');
	    api.setInfoGroupingPresetForTest('linear-pr');
    assert.deepStrictEqual(canonical(api.currentInfoGroupingForTest()), ['linear', 'pr'], 'YO!info Linear > PR quick preset selects Linear then PR');
    api.setInfoGroupingPresetForTest('pr-branch');
    assert.deepStrictEqual(canonical(api.currentInfoGroupingForTest()), ['hosted-repository', 'pr', 'branch'], 'YO!info PR > Branch quick preset preserves hosted repository ownership before PR then Branch');
    const storedGroupingFor = grouping => loadYomux('', ['stored'], 'http:', 'Linux x86_64', 'admin', {
      localStorage: {'yolomux.info2.grouping.v1': JSON.stringify(grouping)},
    }).currentInfoGroupingForTest();
	    assert.deepStrictEqual(canonical(storedGroupingFor(['tab', 'ai', 'path', 'branch'])), ['tab', 'path', 'tmux-window'], 'YO!info migrates the old stored Tab-first quick grouping to Tab > Path > tmux sub-window');
	    assert.deepStrictEqual(canonical(storedGroupingFor(['tab', 'tmux-window'])), ['tab', 'tmux-window', 'path'], 'YO!info migrates the former first quick preset to Tab > tmux sub-window > Path');
	    assert.deepStrictEqual(canonical(storedGroupingFor(['path', 'branch', 'tab', 'ai'])), ['path', 'branch'], 'YO!info migrates the old stored Path-first quick grouping to Path > Branch');
	    assert.deepStrictEqual(canonical(storedGroupingFor(['branch', 'path', 'tab', 'ai'])), ['path', 'branch'], 'YO!info migrates the removed stored branch-first quick grouping to Path > Branch');
	    assert.deepStrictEqual(canonical(storedGroupingFor(['ai', 'tab', 'path', 'branch'])), ['linear', 'pr'], 'YO!info migrates the removed stored AI-first quick grouping to Linear > PR');
	    api.setInfoGroupingForTest(['ai', 'tab', 'path', 'branch']);
	    assert.deepStrictEqual(canonical(api.currentInfoGroupingForTest()), ['tab', 'path', 'branch'], 'YO!info manual grouping selectors reject AI in the first Order by dropdown');
	    api.setInfoGroupingForTest(['tab', 'path', 'ai']);
	    assert.deepStrictEqual(canonical(api.currentInfoGroupingForTest()), ['tab', 'path', 'ai'], 'YO!info manual grouping selectors still allow AI after the first Order by dropdown');
	    api.setInfoGroupingForTest(['path', 'tmux-window', 'branch']);
	    assert.deepStrictEqual(canonical(api.currentInfoGroupingForTest()), ['path', 'branch'], 'YO!info rejects tmux sub-window unless the first Order by dropdown is Tab');
	    api.setInfoGroupingForTest(['tab', 'tmux-window', 'ai', 'path']);
	    assert.deepStrictEqual(canonical(api.currentInfoGroupingForTest()), ['tab', 'tmux-window', 'ai', 'path'], 'YO!info allows tmux sub-window as the second Order by dropdown after Tab');
	    api.setInfoGroupingForTest(['tab', 'path', 'tmux-window']);
	    assert.deepStrictEqual(canonical(api.currentInfoGroupingForTest()), ['tab', 'path', 'tmux-window'], 'YO!info allows tmux sub-window as the third Order by dropdown after Tab');
	    api.setInfoGroupingForTest(['tab', 'path', 'branch', 'tmux-window']);
	    assert.deepStrictEqual(canonical(api.currentInfoGroupingForTest()), ['tab', 'path', 'branch', 'tmux-window'], 'YO!info allows tmux sub-window as the fourth Order by dropdown after Tab');
	    const optionValuesForLevel = (html, level) => {
	      const match = html.match(new RegExp(`<select data-info-group-level="${level}"[^>]*>([\\s\\S]*?)<\\/select>`));
	      assert.ok(match, `YO!info renders Order by select ${level + 1}`);
	      return [...match[1].matchAll(/<option value="([^"]*)"/g)].map(matchItem => matchItem[1]);
	    };
	    const optionLabelsForLevel = (html, level) => {
	      const match = html.match(new RegExp(`<select data-info-group-level="${level}"[^>]*>([\\s\\S]*?)<\\/select>`));
	      assert.ok(match, `YO!info renders Order by select ${level + 1}`);
	      return [...match[1].matchAll(/<option value="[^"]*"[^>]*>([^<]*)<\/option>/g)].map(matchItem => matchItem[1]);
	    };
	    const tabFirstControlsHtml = api.infoGroupingControlsHtmlForTest();
	    for (let level = 0; level < 4; level += 1) {
	      const labels = optionLabelsForLevel(tabFirstControlsHtml, level);
	      assert.equal(new Set(labels).size, labels.length, `YO!info Order by select ${level + 1} has no duplicate visible names`);
	    }
	    assert.equal(['tmux-session', 'tmux-pane', 'git-worktree', 'local-repository', 'hosted-repository'].some(key => optionValuesForLevel(tabFirstControlsHtml, 0).includes(key)), false, 'YO!info hides internal relationship dimensions from ordinary Order by choices');
	    assert.ok(!optionValuesForLevel(tabFirstControlsHtml, 0).includes('ai') && !optionValuesForLevel(tabFirstControlsHtml, 0).includes('tmux-window'), 'YO!info first Order by dropdown excludes AI and tmux sub-window');
	    assert.ok(optionValuesForLevel(tabFirstControlsHtml, 1).includes('tmux-window') && optionValuesForLevel(tabFirstControlsHtml, 1).includes('ai'), 'YO!info second Order by dropdown includes tmux sub-window and AI when the first dropdown is Tab');
	    assert.equal(optionValuesForLevel(tabFirstControlsHtml, 2).includes('tmux-window'), true, 'YO!info third Order by dropdown includes tmux sub-window when the first dropdown is Tab');
	    assert.equal(optionValuesForLevel(tabFirstControlsHtml, 3).includes('tmux-window'), true, 'YO!info fourth Order by dropdown includes tmux sub-window when the first dropdown is Tab');
	    api.setInfoGroupingForTest(['path', 'branch']);
	    const pathFirstControlsHtml = api.infoGroupingControlsHtmlForTest();
	    assert.equal(optionValuesForLevel(pathFirstControlsHtml, 1).includes('tmux-window'), false, 'YO!info hides tmux sub-window when the first Order by dropdown is not Tab');

	    const tabAiTree = api.infoGroupTree(records, ['tab', 'ai', 'path', 'branch']);
	    assert.deepStrictEqual(canonical(tabAiTree.children.find(group => group.label === 'tab-a').children.map(group => `${group.dimension}:${group.label}:${group.count}`)), ['ai:claude:2', 'ai:codex:1'], 'grouping by AI under Tab groups by agent identity, not by tmux sub-window label');
	    const tmuxWindowTree = api.infoGroupTree(records, ['tab', 'tmux-window', 'path']);
	    assert.deepStrictEqual(canonical(tmuxWindowTree.children.find(group => group.label === 'tab-a').children.map(group => `${group.dimension}:${group.label}:${group.count}`)), ['tmux-window:0:claude:2', 'tmux-window:0:codex:1'], 'grouping by tmux sub-window under Tab groups by the owning sub-window label');
	    const html = api.infoTreeHtmlForTest(records, ['tab', 'tmux-window', 'path']);
	    assert.ok(html.includes('data-info-grouping="tab,tmux-window,path"') && html.includes('data-info-sort="date:desc"') && html.includes('data-info-dimension="tmux-window"') && html.includes('<span class="info-tree-group-dimension">tmux sub-window:</span>') && html.includes('0:claude') && html.includes('0:codex'), 'YO!info renders a tree for Tab > tmux sub-window and the selected sort order');
	    assert.equal((api.infoTreeHtmlForTest([appMainRecord], ['tab', 'tmux-window']).match(/info-tree-field-ai/g) || []).length, 0, 'YO!info hides tmux sub-window leaf rows when the tmux sub-window is already supplied by an ancestor group');
	    assert.ok(html.includes('info-tree-item-last'), 'YO!info marks the final child at each tree level so CSS can draw an angle connector instead of a tee');
    const appPathGroup = api.infoGroupTree(records, ['path']).children.find(group => group.dimension === 'path' && group.key === '/repo/app');
    const appPathGroupKey = api.infoTreeGroupCollapseKeyForTest(appPathGroup);
    api.setInfoTreeGroupCollapsedForTest(appPathGroupKey, true);
    const collapsedPathHtml = api.infoTreeHtmlForTest(records, ['path']);
    const collapsedPathMarker = `data-info-group-key="${appPathGroupKey}"`;
    const collapsedPathTag = collapsedPathHtml.slice(collapsedPathHtml.lastIndexOf('<details', collapsedPathHtml.indexOf(collapsedPathMarker)), collapsedPathHtml.indexOf('>', collapsedPathHtml.indexOf(collapsedPathMarker)) + 1);
    assert.ok(collapsedPathTag.includes('data-info-dimension="path"') && !collapsedPathTag.includes(' open'), 'YO!info preserves a collapsed group when the tree HTML is regenerated');
    api.setInfoTreeGroupCollapsedForTest(appPathGroupKey, false);
    const prGroupHtml = api.infoTreeHtmlForTest(records, ['pr'], {key: 'name', dir: 'asc'});
    assert.ok(/<span class="info-tree-group-dimension">GitHub PR:<\/span>[\s\S]*<span class="info-tree-group-label info-tree-group-label-pr">[\s\S]*>#10<\/a>[\s\S]*App main PR full description/.test(prGroupHtml), 'YO!info PR group headers render as PR: #number description');
    assert.ok(prGroupHtml.includes(`<span class="info-tree-group-dimension">${api.t('info.field.githubPr')}:</span>`) && prGroupHtml.includes(`<span class="info-tree-pr-lookup-state info-tree-pr-lookup-state-not-requested">${api.t('notify.permission.default')}</span>`), 'YO!info missing PR group headers retain the canonical localized not-requested lookup status');
    const linearGroupHtml = api.infoTreeHtmlForTest(missingSortRecords, ['linear', 'pr'], {key: 'name', dir: 'asc'});
    assert.ok(linearGroupHtml.includes(`<span class="info-tree-group-dimension">${api.t('info.field.linear')}:</span>`) && linearGroupHtml.includes(`<span class="info-tree-group-label info-tree-group-label-linear">${api.t('info.group.none')}</span>`), 'YO!info missing Linear group headers render through the shared localized field and empty labels');
    const pathOnlyHtml = api.infoTreeHtmlForTest(records, ['path']);
    assert.equal((pathOnlyHtml.match(/info-tree-field-path/g) || []).length, 0, 'YO!info hides path rows when Path is already the parent group');
    assert.ok(pathOnlyHtml.includes('<span class="info-tree-field-label">Git branch:</span>') && pathOnlyHtml.includes('feature/app') && pathOnlyHtml.includes('lib-main'), 'YO!info leaf rows show labeled Git branch identities when Branch is not already supplied by an ancestor group');
    assert.ok(pathOnlyHtml.includes('<span class="info-tree-field-label">GitHub PR:</span>') && pathOnlyHtml.includes('#11') && pathOnlyHtml.includes('App feature PR linked through path'), 'YO!info leaf rows show labeled PR descriptions when a PR exists');
    assert.ok(/<span class="info-tree-field-label">GitHub PR:<\/span>[\s\S]*<a href="https:\/\/example\.test\/pull\/11"[\s\S]*>#11<\/a>[\s\S]*App feature PR linked through path/.test(pathOnlyHtml), 'YO!info generated rows make the PR number clickable and render the PR description after it');
    assert.ok(/<span class="info-tree-field-label">GitHub PR:<\/span>[\s\S]*<a href="https:\/\/example\.test\/pull\/10"[\s\S]*>#10<\/a>[\s\S]*App main PR full description[\s\S]*ci-indicator tab-symbol pr-status-open[\s\S]*OPEN[\s\S]*ci-indicator tab-symbol pr-status-failing[\s\S]*CI failing/.test(pathOnlyHtml), 'YO!info PR rows reuse the same localized compact status badges as tabs beside the full description');
    assert.ok(/<span class="info-tree-field-label">GitHub PR:<\/span>[\s\S]*<a href="https:\/\/example\.test\/pull\/11"[\s\S]*>#11<\/a>[\s\S]*App feature PR linked through path[\s\S]*ci-indicator tab-symbol pr-status-merged[\s\S]*MERGED/.test(pathOnlyHtml), 'YO!info PR rows reuse the shared purple merged badge');
    assert.ok(/<span class="info-tree-field-label">Linear:<\/span>[\s\S]*<a href="https:\/\/linear\.test\/XYZ-10"[\s\S]*>XYZ-10<\/a>[\s\S]*Main Linear description/.test(pathOnlyHtml), 'YO!info generated rows make the Linear identifier clickable and render the Linear description after it');
    assert.ok(pathOnlyHtml.includes('data-info-open-tab="tab-a"') && pathOnlyHtml.includes('data-info-open-ai-window="0"'), 'YO!info Tab and AI fields are actionable links to the owning tab/window');
    assert.ok(pathOnlyHtml.includes('agent-window-status-dot') && pathOnlyHtml.includes('status-indicator--working') && pathOnlyHtml.includes('status-indicator--attention') && /\bASK\b/.test(pathOnlyHtml), 'YO!info Tab fields share automatic ASK labels with their attention dots');
    assert.ok(/info-tree-ai-window-token[\s\S]*data-tmux-window-bar-context="info"[\s\S]*class="tab tmux-window-button info-tree-ai-window-button[^"]*"[\s\S]*data-info-open-ai-window="0"[\s\S]*0:claude/.test(pathOnlyHtml), 'YO!info tmux sub-window rows render through the same tmux-window-button shell as the Info Bar');
    assert.ok(pathOnlyHtml.includes('<span class="info-tree-field-label">Tab(tmux session):</span>') && pathOnlyHtml.includes('<span class="info-tree-field-label">AI:</span>'), 'YO!info leaf rows keep legacy Tab actions and explicitly label the RuntimeActor view as AI');
    assert.ok(/info-tree-field-tab[\s\S]*session-button-name session-button-identifier">\[tab-a\]<\/strong>[\s\S]*tab-inline-detail">App main PR full description<\/span>/.test(pathOnlyHtml), 'YO!info Tab leaf values use the shared tab detail without repeating the PR badge');
    assert.ok(/info-tree-field-branch[\s\S]*?info-tree-meta-updated/.test(pathOnlyHtml) && !pathOnlyHtml.includes('<span class="info-tree-field-label">updated:</span>'), 'YO!info leaf rows attach branch recency to the Git branch instead of rendering a detached Updated row');
    const pathBranchHtml = api.infoTreeHtmlForTest(records, ['path', 'branch']);
    assert.equal((pathBranchHtml.match(/info-tree-field-path|info-tree-field-branch/g) || []).length, 0, 'YO!info hides every identity row already supplied by ancestor groups');
    assert.ok(pathBranchHtml.includes('<span class="info-tree-group-dimension">Git branch:</span>'), 'YO!info Branch group headers render as Git branch');
    assert.ok(/data-info-dimension="path"[\s\S]*\/repo\/app[\s\S]*info-tree-group-child-count">\(2 branches\)<\/span>/.test(pathBranchHtml), 'YO!info Path group headers show direct child branch counts inline after the path label');
    assert.equal(pathBranchHtml.includes('(1 branch)'), false, 'YO!info group headers omit inline child counts when there is only one child group');
    assert.equal(pathBranchHtml.includes('info-tree-group-count'), false, 'YO!info no longer renders detached right-side count bubbles');
    const tabPathHtml = api.infoTreeHtmlForTest(records, ['tab', 'path']);
    assert.ok(/data-info-dimension="tab"[\s\S]*<span class="info-tree-group-dimension">Tab\(tmux session\):<\/span>[\s\S]*tab-a/.test(tabPathHtml), 'YO!info Tab group headers render as Tab(tmux session): <value>');
    assert.ok(tabPathHtml.includes('info-tree-tab-token') && tabPathHtml.includes('tmux-pane-tab-token') && tabPathHtml.includes('pane-tab-core') && tabPathHtml.includes('data-info-tab-state='), 'YO!info Tab group headers render through the shared compact tmux pane-tab token');
    assert.ok(/data-info-dimension="tab"[\s\S]*session-button-name session-button-identifier">\[tab-a\]<\/strong>[\s\S]*tab-inline-detail">App main PR full description<\/span>/.test(tabPathHtml), 'YO!info Tab group headers use the same shared tab detail without repeating the PR badge');
    assert.equal((tabPathHtml.match(/info-tree-field-tab/g) || []).length, 0, 'YO!info hides Tab rows when Tab is already supplied by an ancestor group');
    const numericTabRecord = {...appMainRecord, id: 'numeric-tab-record', tabKey: '1', tabLabel: '1', tabTitle: '1', tabSession: '1'};
    api.setPinnedTabsForTest(['1']);
    api.setAutoApproveStateForTest('1', {
      enabled: true,
      screen: {key: 'needs-input', text: 'waiting for input', signature: 'ask-1'},
      agent_windows: [{kind: 'claude', state: 'working', window_index: 0, window_label: '0:claude', current: true, window_active: true}],
    });
    const numericTabHtml = api.infoTreeHtmlForTest([numericTabRecord], ['tab']);
    const numericTabMarkerHtml = numericTabHtml.match(/<span class="session-agent-activity-marker[^"]*">[\s\S]*?<\/span><\/span>/)?.[0] || '';
    assert.ok(numericTabHtml.includes('pane-tab-pin-icon'), 'YO!info Tab(tmux session) token shows the shared pinned-tab icon when the session is pinned');
    assert.ok(/session-yolo-marker[^"]*active[\s\S]*data-auto-session="1"/.test(numericTabHtml), 'YO!info Tab(tmux session) token shows the shared YO button state');
    assert.ok(/session-button-number session-button-identifier">\[1\]<\/strong>/.test(numericTabHtml), 'YO!info Tab(tmux session) token shows the same bold bracketed numeric session label as the real tab');
    assert.equal(/session-state-badge/.test(numericTabHtml), false, 'YO!info Tab(tmux session) token omits redundant text badges when the session needs input');
    assert.ok(/session-agent-activity-marker[\s\S]*agent-window-activity--status-only[\s\S]*agent-window-status-dot[\s\S]*status-indicator--working/.test(numericTabMarkerHtml), 'YO!info Tab(tmux session) token shows the shared colored working status ball');
    assert.equal(numericTabMarkerHtml.includes('agent-icon'), false, 'YO!info Tab(tmux session) token omits the Claude/Codex icon');
    api.setPinnedTabsForTest([]);
    const statusPriorityRecords = [
      {tabKey: 'red-tab', tabLabel: 'red-tab', tabSession: 'red-tab', aiKey: '0:codex', aiLabel: '0:codex', aiKind: 'codex', aiWindow: '0', aiState: 'working'},
      {tabKey: 'red-tab', tabLabel: 'red-tab', tabSession: 'red-tab', aiKey: '1:claude', aiLabel: '1:claude', aiKind: 'claude', aiWindow: '1', aiState: 'needs-input'},
      {tabKey: 'yellow-tab', tabLabel: 'yellow-tab', tabSession: 'yellow-tab', aiKey: '0:codex', aiLabel: '0:codex', aiKind: 'codex', aiWindow: '0', aiState: 'working'},
      {tabKey: 'yellow-tab', tabLabel: 'yellow-tab', tabSession: 'yellow-tab', aiKey: '1:claude', aiLabel: '1:claude', aiKind: 'claude', aiWindow: '1', aiState: 'idle', aiWorkingStoppedTs: Math.floor(Date.now() / 1000)},
      {tabKey: 'green-tab', tabLabel: 'green-tab', tabSession: 'green-tab', aiKey: '0:codex', aiLabel: '0:codex', aiKind: 'codex', aiWindow: '0', aiState: 'working'},
    ];
    const statusNow = Math.floor(Date.now() / 1000);
    api.setAutoApproveStateForTest('red-tab', {agent_windows: [
      {kind: 'codex', state: 'working', window_index: 0},
      {kind: 'claude', state: 'needs-input', window_index: 1},
    ]});
    api.setAutoApproveStateForTest('yellow-tab', {agent_windows: [
      {kind: 'codex', state: 'working', window_index: 0},
      {kind: 'claude', state: 'idle', window_index: 1, working_stopped_ts: statusNow},
    ]});
    api.setAutoApproveStateForTest('green-tab', {agent_windows: [
      {kind: 'codex', state: 'working', window_index: 0},
    ]});
    const statusPriorityHtml = api.infoTreeHtmlForTest(statusPriorityRecords, ['tab'], {key: 'tab', dir: 'asc'});
    const tabSummaryFor = (html, label) => {
      const index = html.indexOf(`>[${label}]</`);
      const start = html.lastIndexOf('<summary', index);
      const end = html.indexOf('</summary>', index);
      assert.ok(index >= 0 && start >= 0 && end >= 0, `summary exists for ${label}`);
      return html.slice(start, end);
    };
    const redTabSummary = tabSummaryFor(statusPriorityHtml, 'red-tab');
    const yellowTabSummary = tabSummaryFor(statusPriorityHtml, 'yellow-tab');
    const greenTabSummary = tabSummaryFor(statusPriorityHtml, 'green-tab');
    assert.ok(/tmux-pane-tab-token[\s\S]*info-tree-tab-group-status[\s\S]*status-indicator--attention/.test(redTabSummary), 'YO!info Tab group aggregates red attention inside the shared tab token above other child tmux sub-window states');
    assert.ok(/tmux-pane-tab-token[\s\S]*info-tree-tab-group-status[\s\S]*status-indicator--working/.test(yellowTabSummary) && !yellowTabSummary.includes('status-indicator--cooldown'), 'YO!info Tab group uses the shared precedence where a live working child outranks a stopped cooldown child');
    assert.ok(/tmux-pane-tab-token[\s\S]*info-tree-tab-group-status[\s\S]*status-indicator--working/.test(greenTabSummary), 'YO!info Tab group shows green inside the shared tab token when all child tmux sub-windows are working');
    assert.ok(greenTabSummary.includes('agent-window-status-dot--transition-glow'), 'YO!info inherits the same animated green status marker as the Tab surface');
    assert.equal((greenTabSummary.match(/\bagent-window-status-dot(?=\s|")/g) || []).length, 1, 'YO!info Tab group summaries do not render a duplicate standalone status dot next to the tab token');
    const exactWindowRecords = [
      {tabKey: 'exact-window-tab', tabLabel: 'exact-window-tab', tabSession: 'exact-window-tab', aiKey: '0:codex', aiLabel: '0:codex', aiKind: 'codex', aiWindow: '0', aiWindowIndex: '0', aiState: 'idle', aiWorkingStoppedTs: statusNow},
      {tabKey: 'exact-window-tab', tabLabel: 'exact-window-tab', tabSession: 'exact-window-tab', aiKey: '3:codex', aiLabel: '3:codex', aiKind: 'codex', aiWindow: '3', aiWindowIndex: '3', aiState: 'working'},
    ];
    api.setAutoApproveStateForTest('exact-window-tab', {agent_windows: [
      {kind: 'codex', state: 'idle', window_index: 0, working_stopped_ts: statusNow},
      {kind: 'codex', state: 'working', window_index: 3},
    ]});
    const exactWindowHtml = api.infoTreeHtmlForTest(exactWindowRecords, ['tab'], {key: 'tab', dir: 'asc'});
    const exactWindowSummary = tabSummaryFor(exactWindowHtml, 'exact-window-tab');
    assert.match(exactWindowSummary, /tmux-pane-tab-token[\s\S]*info-tree-tab-group-status[\s\S]*status-indicator--working/, 'YO!info aggregates the working child through the same shared session status owner');
    assert.match(exactWindowSummary, /agent-window-status-dot--tone-cooldown[\s\S]*agent-window-status-dot--spinner|agent-window-status-dot--spinner[\s\S]*agent-window-status-dot--tone-cooldown/, 'the group shows the working spinner and retains the stopped child tone class');
    assert.ok(/data-info-open-ai-window="3"[\s\S]*status-indicator--working/.test(exactWindowHtml), 'YO!info still renders the real working child tmux sub-window row as green');
    const noOwnerRecord = {
      id: 'orphan',
      tabKey: '__no_tab__',
      tabLabel: 'No tab',
      tabTitle: 'No tab or AI associated with this branch',
      aiKey: 'no-ai::No AI',
      aiLabel: 'No AI',
      aiTitle: 'No tab or AI associated with this branch',
      pathKey: '/repo/orphan',
      pathLabel: '/repo/orphan',
      pathTitle: '/repo/orphan',
      branchKey: 'orphan-branch',
      branchLabel: 'orphan-branch',
      branchTitle: 'orphan-branch',
      branchHtml: 'orphan-branch',
      prKey: '__no_pr__',
      prLabel: 'No PR',
      prTitle: 'No PR',
      linearKey: '__no_linear__',
      linearLabel: 'No Linear',
      linearTitle: 'No Linear',
      desc: '',
      updated: '',
      updatedTitle: '',
      updatedTs: 0,
    };
    const noOwnerMain = api.infoRecordHtmlForTest(noOwnerRecord);
    assert.ok(noOwnerMain.includes('/repo/orphan'), 'YO!info still shows a path in the record box when no ancestor group supplies it');
    assert.ok(noOwnerMain.includes('orphan-branch'), 'YO!info shows the local branch identity for otherwise unowned path rows');
    assert.equal(/No tab|No AI|No PR|No Linear/.test(noOwnerMain), false, 'YO!info leaf rows omit missing Tab, AI, PR, and Linear placeholders');
    const pathFreshnessRecord = {...noOwnerRecord, id: 'path-freshness', branchKey: '__no_branch__', branchLabel: 'No branch', branchTitle: 'No branch', updated: '4 days ago', updatedTitle: '4 days ago', updatedTs: 4, updatedSource: 'git-commit', pathActivityTs: Math.floor(Date.now() / 1000) - (5 * 60), pathActivitySource: 'dirty'};
    const pathFreshnessHtml = api.infoRecordHtmlForTest(pathFreshnessRecord);
    assert.ok(/info-tree-field-path[\s\S]*?info-tree-meta-path-activity info-tree-trailing-meta[\s\S]*?5 minutes ago/.test(pathFreshnessHtml) && pathFreshnessHtml.includes('title="Latest repository path activity: 5 minutes ago"') && !pathFreshnessHtml.includes('<span class="info-tree-field-label">updated:</span>'), 'YO!info gives Path its own shared trailing activity recency instead of reusing a Git commit date');
    const groupedPathFreshnessHtml = api.infoTreeHtmlForTest([pathFreshnessRecord], ['path']);
    assert.ok(/info-tree-group-label-path"[\s\S]*?<\/span><span class="info-tree-meta-updated info-tree-meta-path-activity info-tree-trailing-meta"[\s\S]*?5 minutes ago/.test(groupedPathFreshnessHtml), 'YO!info Path group headers move activity after the path label into the shared trailing metadata slot');
    const describedRecord = {
      id: 'described',
      tabKey: 'tab-a',
      tabSession: 'tab-a',
      tabLabel: 'tab-a',
      tabTitle: 'Open tab-a',
      aiKey: 'claude:2:2:claude',
      aiKind: 'claude',
      aiWindow: '2',
      aiLabel: '2:claude',
      aiTitle: 'Open tab-a window 2',
      aiPid: 2345,
      aiIdleSince: Math.floor(Date.now() / 1000) - (10 * 60),
      pathKey: '/repo/app',
      pathLabel: '/repo/app',
      pathTitle: '/repo/app',
      branchKey: 'main',
      branchLabel: 'main',
      branchTitle: 'main',
      branchHtml: 'main',
      prKey: '#12',
      prLabel: '#12',
      prTitle: '#12 PR title exists',
      prUrl: 'https://example.test/pull/12',
      linearKey: 'XYZ-12',
      linearLabel: 'XYZ-12',
      linearTitle: 'XYZ-12 In Progress Linear title exists',
      linearItems: [{identifier: 'XYZ-12', title: 'Linear title exists', url: 'https://linear.test/XYZ-12'}],
      updated: '3 days ago',
      updatedTitle: '3 days ago',
      updatedTs: 12,
      updatedSource: 'git-commit',
    };
    const describedMain = api.infoRecordHtmlForTest(describedRecord, {hiddenDimensions: ['path']});
    assert.ok(!describedMain.includes('/repo/app') && describedMain.includes('<span class="info-tree-field-label">Git branch:</span>') && describedMain.includes('>main<') && describedMain.includes('<span class="info-tree-field-label">GitHub PR:</span>') && describedMain.includes('#12') && describedMain.includes('PR title exists') && describedMain.includes('<span class="info-tree-field-label">Linear:</span>') && describedMain.includes('XYZ-12') && describedMain.includes('Linear title exists') && describedMain.includes('data-info-open-tab="tab-a"') && describedMain.includes('data-info-open-ai-window="2"') && describedMain.includes('3 days ago'), 'YO!info leaf rows contain only requested labeled fields, with ancestor path suppressed and visible branch identity');
    assert.ok(describedMain.indexOf('info-tree-field-tab') < describedMain.indexOf('info-tree-field-ai'), 'YO!info leaf rows list the Tab before the tmux sub-window');
    assert.ok(describedMain.indexOf('info-tree-field-ai') < describedMain.indexOf('info-tree-field-branch'), 'YO!info leaf rows list the tmux sub-window before the Git branch');
    assert.ok(/info-tree-field-branch[\s\S]*?>main<[\s\S]*?info-tree-meta-updated[\s\S]*?Git commit 3 days ago/.test(describedMain) && describedMain.includes('title="Git commit: 3 days ago"') && !describedMain.includes('<span class="info-tree-field-label">Updated:</span>'), 'YO!info identifies the Git commit date beside its Git branch instead of rendering a detached Updated row');
    assert.ok(/info-tree-ai-window-token[\s\S]*?info-tree-ai-pid">\(pid=2345\)<\/span>[\s\S]*?info-tree-ai-recency info-tree-trailing-meta">10 min ago<\/span>/.test(describedMain), 'YO!info keeps the PID inline after its tmux sub-window button and the recency trailing');
    assert.ok(describedMain.indexOf('<span class="info-tree-field-label">Linear:</span>') < describedMain.indexOf('<span class="info-tree-field-label">GitHub PR:</span>'), 'YO!info leaf rows render Linear before the PR');
    assert.ok(describedMain.indexOf('<span class="info-tree-field-label">GitHub PR:</span>') < describedMain.indexOf('info-tree-field-tab'), 'YO!info leaf rows render the PR before session/window and repository metadata');

    const orderedApi = loadYomux('', ['alpha', 'beta']);
    orderedApi.setTranscriptInfoForTest('alpha', {project: {git: {root: '/repo/alpha', branch: 'zeta', other_branches: {branches: [
      {name: 'zeta', current: true, updated: 'yesterday', updated_ts: 100, subject: 'second item', linear_ids: ['GH-2']},
    ]}}}});
    orderedApi.setTranscriptInfoForTest('beta', {project: {git: {root: '/repo/beta', branch: 'alpha', other_branches: {branches: [
      {name: 'alpha', current: true, updated: 'today', updated_ts: 200, subject: 'first item', linear_ids: ['GH-1']},
    ]}}}});
    assert.deepStrictEqual(canonical(orderedApi.infoBranchRows().map(row => row.session)), ['beta / no AI', 'alpha / no AI'], 'YO!info relationship rows preserve newest-first repository ordering');
  });

  test('YO!info long relationship labels and shared tree styles remain complete', () => {
    const api = loadYomux('', ['tab-long']);
    const fullCss = fs.readFileSync('static/yomux.css', 'utf8');
    const infoTreeCss = fs.readFileSync('static_src/css/yomux/50_terminal_file_tree.css', 'utf8');
    const tokenCss = fs.readFileSync('static_src/css/yomux/00_tokens_base.css', 'utf8');
    const centeredSixFlexCss = tokenCss.slice(tokenCss.indexOf('.actions,'), tokenCss.indexOf('.js-debug-chart-heading-row,'));
    const paneTabCss = fs.readFileSync('static_src/css/yomux/40_layout_panes_tabs.css', 'utf8');
	    const editorCss = fs.readFileSync('static_src/css/yomux/60_editor_file_panels.css', 'utf8');
	    const infoSource = fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8');
	    const infoPanelSource = fs.readFileSync('static_src/js/yomux/80_info_panel.js', 'utf8');
	    const fullSource = fs.readFileSync('static/yomux.js', 'utf8');
	    assert.ok(/function infoFieldLabel\(kind\)[\s\S]*path:\s*'common\.field\.path'[\s\S]*branch:\s*'info\.field\.gitBranch'[\s\S]*pr:\s*'info\.field\.githubPr'[\s\S]*'tmux-window':\s*'info\.field\.tmuxWindow'[\s\S]*return t\(labels\[kind\] \|\| kind\)/.test(infoSource), 'YO!info field and group labels route through one localized label owner');
	    assert.ok(/function infoGroupDimensionLabel\(key\)[\s\S]*infoFieldLabel\(key\)/.test(infoSource), 'YO!info group dimension labels reuse the same localized field label owner as leaf rows');
	    assert.ok(/\.info-tree-group\[data-info-dimension="tmux-window"\] > summary \.info-tree-group-dimension\s*\{[\s\S]*text-transform:\s*none/.test(infoTreeCss), 'YO!info tmux sub-window group labels preserve lowercase text');
	    assert.ok(/\.info-tree-group\[data-info-dimension="branch"\] > summary \.info-tree-group-dimension\s*\{[\s\S]*text-transform:\s*none/.test(infoTreeCss), 'YO!info Git branch group labels preserve the mixed-case Git prefix');
	    assert.ok(/\.info-tree-group\[data-info-dimension="pr"\] > summary \.info-tree-group-dimension\s*\{[\s\S]*text-transform:\s*none/.test(infoTreeCss), 'YO!info GitHub PR group labels preserve the mixed-case GitHub prefix');
    const longPath = '/home/test/vortex/vortex2/packages/frontend/src/really/deep/path/that/must/not/be/chopped/off';
    const longBranch = 'keivenchang/ABC-1200__complete-visible-branch-identity-that-must-not-be-chopped-off';
    const longPr = '#1200 This is the complete PR description and it must wrap instead of being truncated';
    const longLinear = 'XYZ-1200 This is the complete Linear title and it must wrap instead of being truncated';
    const longRecord = {
      id: 'long',
      tabKey: 'tab-long',
      tabSession: 'tab-long',
      tabLabel: 'tab-long',
      tabTitle: 'Open tab-long',
      aiKey: 'codex:4:4:codex',
      aiKind: 'codex',
      aiWindow: '4',
      aiLabel: '4:codex',
      aiTitle: 'Open tab-long window 4',
      pathKey: longPath,
      pathLabel: '~/vortex/vortex2/packages/frontend/src/really/deep/path/that/must/not/be/chopped/off',
      pathTitle: longPath,
      branchKey: longBranch,
      branchLabel: longBranch,
      branchTitle: longBranch,
      branchHtml: longBranch,
      prKey: '#1200',
      prLabel: '#1200',
      prTitle: longPr,
      prUrl: 'https://example.test/pull/1200',
      linearKey: 'XYZ-1200',
      linearLabel: 'XYZ-1200',
      linearTitle: longLinear,
      linearItems: [{identifier: 'XYZ-1200', title: 'This is the complete Linear title and it must wrap instead of being truncated', url: 'https://linear.test/XYZ-1200'}],
      updated: '4 days ago',
      updatedTitle: '4 days ago',
      updatedTs: 12,
    };
    const longHtml = api.infoTreeHtmlForTest([longRecord], ['ai']);
    assert.ok(longHtml.includes(longPath) && longHtml.includes(longBranch) && longHtml.includes(longPr) && longHtml.includes(longLinear), 'YO!info leaf rows render full path, Branch, and full PR/Linear descriptions');
    assert.ok(longHtml.includes(`data-info-open-path="${longPath}"`), 'YO!info path rows are clickable Finder targets');
    assert.ok(/data-info-dimension="path"[\s\S]*data-info-open-path="\/home\/test\/vortex\/vortex2\/packages\/frontend\/src\/really\/deep\/path\/that\/must\/not\/be\/chopped\/off"/.test(api.infoTreeHtmlForTest([longRecord], ['path', 'branch'])), 'YO!info Path group labels are clickable Finder targets');
    assert.ok(/<span class="info-tree-field-label">GitHub PR:<\/span>[\s\S]*<a href="https:\/\/example\.test\/pull\/1200"[\s\S]*title="https:\/\/example\.test\/pull\/1200"[\s\S]*>#1200<\/a>[\s\S]*This is the complete PR description/.test(longHtml), 'YO!info PR rows make the PR number clickable and expose the full URL on hover');
    assert.ok(/<span class="info-tree-field-label">Linear:<\/span>[\s\S]*<a href="https:\/\/linear\.test\/XYZ-1200"[\s\S]*title="https:\/\/linear\.test\/XYZ-1200"[\s\S]*>XYZ-1200<\/a>[\s\S]*This is the complete Linear title/.test(longHtml), 'YO!info Linear rows make the Linear identifier clickable and expose the full URL on hover');
    const longGroupTree = api.infoGroupTree([longRecord], ['path', 'pr', 'linear']);
    assert.equal(longGroupTree.children[0]?.label, longPath, 'YO!info Path group labels use the full path because descendant boxes suppress parent path metadata');
    assert.equal(longGroupTree.children[0]?.children[0]?.label, longPr, 'YO!info PR group labels use the full PR description because descendant boxes suppress parent PR metadata');
    assert.equal(longGroupTree.children[0]?.children[0]?.children[0]?.label, longLinear, 'YO!info Linear group labels use the full Linear title because descendant boxes suppress parent Linear metadata');
    assert.equal(api.infoGroupTree([longRecord], ['branch']).children[0]?.label, longBranch, 'YO!info Branch group labels use the full local branch name because descendant boxes suppress parent branch metadata');
    assert.ok(/\.info-tree-record-main\s*\{[\s\S]*flex-direction:\s*column[\s\S]*padding-inline-start:\s*var\(--space-10\)/.test(infoTreeCss), 'YO!info record fields stack as one left-indented labeled row per line');
    assert.ok(/\.info-tree-record\s*\{[\s\S]*--info-tree-field-label-width:\s*18ch/.test(infoTreeCss), 'YO!info records define one shared label column width for aligned key/value rows');
    assert.equal(infoTreeCss.includes('.info-tree-list::before'), false, 'YO!info does not reserve a fixed-height sticky mask that leaves blank space under a single sticky parent');
    assert.ok(/\.info-tree-panel \.info-pane\.info-tree-pane-scrolled::before\s*\{[\s\S]*position:\s*absolute[\s\S]*z-index:\s*var\(--z-layer-control\)[\s\S]*height:\s*var\(--info-tree-sticky-level-block,\s*27px\)[\s\S]*background:\s*var\(--info-pane-bg\)[\s\S]*pointer-events:\s*none/.test(infoTreeCss), 'YO!info masks clipped leaf rows only after the tree body scrolls through the shared control layer');
    assert.ok(/\.info-tree\s*\{[\s\S]*--info-tree-children-gap:\s*0px/.test(infoTreeCss), 'YO!info sibling leaf node boxes touch vertically without an inserted gap');
    assert.ok(/--info-tree-record-border:\s*var\(--info-tree-line\)/.test(tokenCss), 'YO!info leaf box outline uses the same visible color token as the left tree guides');
    assert.ok(/\.info-tree-record\s*\{[\s\S]*background:\s*transparent[\s\S]*border:\s*1px solid var\(--info-tree-record-border\)[\s\S]*border-radius:\s*var\(--radius-lg\)[\s\S]*box-shadow:\s*none/.test(infoTreeCss), 'YO!info leaf rows keep transparent fill with the shared large corner radius, a faint 1px outline, and no card shadow');
    assert.ok(/\.info-tree-group-children > \.info-tree-record\s*\{[\s\S]*border-radius:\s*0[\s\S]*\.info-tree-group-children > \.info-tree-record:not\(\.info-tree-item-first\)\s*\{[\s\S]*border-block-start-width:\s*0[\s\S]*\.info-tree-group-children > \.info-tree-record\.info-tree-item-first\s*\{[\s\S]*border-start-start-radius:\s*var\(--radius-lg\)[\s\S]*border-start-end-radius:\s*var\(--radius-lg\)[\s\S]*\.info-tree-group-children > \.info-tree-record\.info-tree-item-last\s*\{[\s\S]*border-end-start-radius:\s*var\(--radius-lg\)[\s\S]*border-end-end-radius:\s*var\(--radius-lg\)/.test(infoTreeCss), 'YO!info sibling leaf rows share four token-owned outer corners with one straight internal divider');
    assert.ok(/\.info-tree-field\s*\{[\s\S]*grid-template-columns:\s*var\(--info-tree-field-label-width\) minmax\(0, 1fr\)[\s\S]*width:\s*100%/.test(infoTreeCss), 'YO!info labeled rows keep aligned labels and wrapping values');
    assert.ok(/\.info-tree-field-label\s*\{[\s\S]*justify-self:\s*start[\s\S]*text-align:\s*left/.test(infoTreeCss), 'YO!info field labels left-align while every value starts in the same column');
    assert.ok(/\.info-tree-field,[\s\S]*\.info-tree-field-value,[\s\S]*\.info-tree-value-text,[\s\S]*\.info-tree-action-link\s*\{[\s\S]*overflow:\s*visible[\s\S]*text-overflow:\s*clip[\s\S]*white-space:\s*normal[\s\S]*overflow-wrap:\s*anywhere/.test(infoTreeCss), 'YO!info row values and action links share one wrapping owner instead of ellipsizing');
    assert.ok(/\.info-tree-group\[data-info-dimension="path"\][\s\S]*\.info-tree-group\[data-info-dimension="branch"\][\s\S]*\.info-tree-group\[data-info-dimension="pr"\][\s\S]*\.info-tree-group\[data-info-dimension="linear"\][\s\S]*summary \.info-tree-group-label\s*\{[\s\S]*overflow:\s*visible[\s\S]*text-overflow:\s*clip[\s\S]*white-space:\s*normal[\s\S]*overflow-wrap:\s*anywhere/.test(infoTreeCss), 'YO!info Path/Branch/PR/Linear group labels wrap instead of ellipsizing when they own ancestor metadata');
    assert.ok(/\.info-tree-group-children > \.info-tree-item::after\s*\{[\s\S]*inset-block-start:\s*calc\(\(var\(--info-tree-children-gap\) \/ -2\) - var\(--info-tree-connector-line-width\)\)[\s\S]*inset-block-end:\s*calc\(\(var\(--info-tree-children-gap\) \/ -2\) - var\(--info-tree-connector-line-width\)\)/.test(infoTreeCss), 'YO!info vertical tree guides overlap adjacent leaf boxes by one line width so the left guide stays continuous');
    assert.ok(/\.info-tree-group-children > \.info-tree-item-last::after\s*\{[\s\S]*height:\s*calc\(var\(--info-tree-record-connector-y\) \+ \(var\(--info-tree-connector-line-width\) \* 2\) \+ \(var\(--info-tree-children-gap\) \/ 2\)\)/.test(infoTreeCss) && /\.info-tree-group-children > \.info-tree-group\.info-tree-item-last::after\s*\{[\s\S]*height:\s*calc\(var\(--info-tree-summary-connector-y\) \+ \(var\(--info-tree-connector-line-width\) \* 2\) \+ \(var\(--info-tree-children-gap\) \/ 2\)\)/.test(infoTreeCss), 'YO!info last-child connectors stop at the row-specific horizontal arm to form a 90-degree angle');
    assert.ok(/\.info-tree\s*\{[\s\S]*--info-tree-sticky-level-block:\s*27px[\s\S]*--info-tree-connector-line-width:\s*1px[\s\S]*--info-tree-connector-arm-start:\s*calc\(var\(--info-tree-connector-x\) \+ var\(--info-tree-connector-line-width\)\)[\s\S]*--info-tree-summary-connector-y:\s*13px[\s\S]*--info-tree-record-connector-y:\s*13px/.test(infoTreeCss), 'YO!info defines compact sticky rows with connector arms aligned to the text midline and offset from the vertical stroke');
    assert.ok(/\.info-tree-group summary\s*\{[\s\S]*position:\s*sticky[\s\S]*grid-template-columns:\s*max-content max-content minmax\(0, 1fr\)[\s\S]*align-items:\s*center[\s\S]*align-content:\s*center[\s\S]*padding:\s*var\(--space-2\) var\(--space-4\)[\s\S]*background:\s*var\(--info-pane-bg\)[\s\S]*border:\s*0[\s\S]*box-shadow:\s*none/.test(infoTreeCss), 'YO!info sticky parent headers are compact vertically-centered text rows with inline labels instead of boxed cards or right count pills');
    const dimensionSummaryBlocks = [...infoTreeCss.matchAll(/\.info-tree-group\[data-info-dimension="(?:path|branch|pr|linear)"\] > summary\s*\{[\s\S]*?\}/g)].map(match => match[0]).join('\n');
    assert.equal(dimensionSummaryBlocks.includes('align-items: start'), false, 'YO!info dimension group summaries do not override vertical centering');
    assert.ok(/\.info-tree-group\[data-info-depth="1"\] > summary::after,[\s\S]*\.info-tree-group\[data-info-depth="3"\] > summary::after\s*\{[\s\S]*inset-block-start:\s*var\(--info-tree-summary-connector-y\)[\s\S]*inset-inline-start:\s*var\(--info-tree-connector-arm-start\)[\s\S]*width:\s*var\(--info-tree-connector-arm-width\)[\s\S]*background:\s*var\(--info-tree-line\)/.test(infoTreeCss), 'YO!info sticky parent summaries draw one horizontal connector arm aligned to the summary label row without overpainting the vertical stroke');
    assert.ok(/\.info-tree-group-children > \.info-tree-group\.info-tree-item::before\s*\{[\s\S]*content:\s*none/.test(infoTreeCss), 'YO!info group rows do not draw a second child-row horizontal connector on top of the sticky summary connector');
    assert.ok(/\.info-tree\s*\{[\s\S]*--info-tree-tab-color:\s*var\(--pane-tab-active-bg\)[\s\S]*--info-tree-ai-color:\s*var\(--icon-code\)[\s\S]*--info-tree-path-color:\s*var\(--text\)[\s\S]*--info-tree-branch-color:\s*var\(--link-soft\)[\s\S]*--info-tree-pr-color:\s*var\(--info-tree-pr-neutral\)[\s\S]*--info-tree-linear-color:\s*var\(--50-terminal-file-tree-info-tree-info-tree-linear-color-80\)/.test(infoTreeCss), 'YO!info routes its dark-mode relationship colors through shared theme tokens');
    assert.ok(tokenCss.includes('--50-terminal-file-tree-info-tree-info-tree-ai-color-hover-79: var(--link-soft);') && tokenCss.includes('--50-terminal-file-tree-info-tree-info-tree-linear-color-80: var(--git-untracked-badge);'), 'YO!info light mode overrides only the AI hover and Linear colors that differ from the shared token-driven base');
    assert.equal(/body\.theme-light \.info-tree\s*\{[^}]*(?:--info-tree-ai-color:|--info-tree-path-color:|--info-tree-branch-color:|--info-tree-pr-color:)/.test(infoTreeCss), false, 'YO!info light Path, Branch, PR, and base AI colors inherit their theme-aware token owners');
    assert.equal(/--info-tree-branch-color:\s*(?:var\(--code-keyword\)|#6d28d9|#5b21b6)/.test(infoTreeCss), false, 'YO!info Branch color does not use the purple reserved for merged PR status');
    assert.equal(/--info-tree-pr-color:\s*(?:#fb7185|#fecdd3|#be123c|#9f1239)/.test(infoTreeCss), false, 'YO!info PR relationship color does not use the red reserved for status/attention');
    assert.ok(/:root\s*\{[\s\S]*--info-tree-pr-neutral:\s*var\(--link-soft-hover\)[\s\S]*--info-tree-pr-neutral-hover:\s*var\(--text\)/.test(tokenCss), 'YO!info dark-mode PR relationship labels use readable link-toned text instead of muted neutral gray');
    assert.ok(/body\.theme-light\s*\{[\s\S]*--info-tree-pr-neutral:\s*var\(--link-soft\)[\s\S]*--info-tree-pr-neutral-hover:\s*var\(--link-soft-hover\)/.test(tokenCss), 'YO!info light-mode PR relationship labels use readable link-toned text instead of muted neutral gray');
    assert.ok(/\.info-tree-group\[data-info-dimension="tab"\] > summary\s*\{[\s\S]*--info-tree-dimension-color:\s*var\(--info-tree-tab-color\)/.test(infoTreeCss) && /\.info-tree-group\[data-info-dimension="linear"\] > summary\s*\{[\s\S]*--info-tree-dimension-color:\s*var\(--info-tree-linear-color\)/.test(infoTreeCss), 'YO!info group headers route each dimension through its own color token');
    assert.ok(/\.info-tree-field-tab\s*\{[\s\S]*--info-tree-field-color:\s*var\(--info-tree-tab-color\)[\s\S]*\.info-tree-field-linear\s*\{[\s\S]*--info-tree-field-color:\s*var\(--info-tree-linear-color\)/.test(infoTreeCss), 'YO!info record rows route each dimension through its own color token');
    assert.ok(/\.info-tree-field-ai\s*\{[\s\S]*--info-tree-field-color:\s*var\(--pane-tab-active-bg\)[\s\S]*--info-tree-field-hover:\s*var\(--pane-tab-active-border\)/.test(infoTreeCss), 'YO!info tmux sub-window leaf rows follow the active theme color');
    assert.ok(/\.pane-tab,\s*\.tmux-pane-tab-token\s*\{[\s\S]*background:\s*var\(--pane-inactive-tab-bg\)[\s\S]*border-radius:\s*var\(--pane-tab-top-radius\) var\(--pane-tab-top-radius\) 0 0[\s\S]*font-size:\s*var\(--tab-label-size\)/.test(paneTabCss) && /\.yomux-dockview \.dv-tab\.dv-active-tab > \.dockview-pane-tab:not\(\.file-missing\),[\s\S]*\.tmux-pane-tab-token\.active,[\s\S]*\{[\s\S]*background:\s*var\(--pane-tab-active-bg\)/.test(paneTabCss), 'regular and compact tmux pane tabs share inactive and active paint owners');
    const yoloTabSource = fs.readFileSync('static_src/js/yomux/60_popovers_tabs.js', 'utf8');
    assert.ok(/function yoloMarkerHtml\(session, auto, options = \{\}\)[\s\S]*options\.toggle && capabilityAvailable\('yolo\.auto-approve\.v1'\)[\s\S]*data-action=["]pane-tab-auto-approve["]/.test(yoloTabSource), 'YO status remains visible while its toggle action waits for the dedicated capability');
    assert.ok(/function sessionShouldOfferYoloMarker\(session, info, payload, auto, state = null\)[\s\S]*if \(auto\) return true[\s\S]*autoApproveEnabledElsewhere\(payload\)[\s\S]*STATE_KEY\.needsApproval[\s\S]*STATE_KEY\.needsInput/.test(yoloTabSource), 'YO marker visibility follows authoritative enabled, locked, and prompted state');
    assert.ok(/function tmuxPaneTabHtml\(session, info, state, auto, options = \{\}\)[\s\S]*sessionTabLeadingActivityHtml\(session, info, auto,[\s\S]*state/.test(fs.readFileSync('static_src/js/yomux/78_panel_shell.js', 'utf8')), 'real tabs, Tabber, and YO!info pass the shared tab state into the shared YO marker offer rule');
    assert.ok(/function infoRecordTabValueHtml\(record = \{\}, options = \{\}\)[\s\S]*tmuxPaneTabTokenHtml\(record\.tabSession,[\s\S]*sessionLabelHtml,/.test(infoSource), 'YO!info Tab values delegate their content unchanged to the shared compact tmux pane-tab renderer');
    assert.equal(infoSource.includes('tabWorkDescription'), false, 'YO!info has no parallel Tab detail source that can duplicate the shared PR badge');
    assert.ok(/\.info-tree-tab-token\s*\{[\s\S]*inline-size:\s*100%[\s\S]*max-width:\s*100%/.test(infoTreeCss), 'YO!info Tab tokens fill their available group or leaf row so shared work text has the same responsive capacity as Tabber');
    assert.ok(/function infoGroupLabelHtml\(group = \{\}\)[\s\S]*leadingHtml:\s*infoTabGroupLeadingActivityHtml\(group\)/.test(infoSource), 'YO!info Tab group status is routed into the shared compact tmux pane-tab token instead of prepending a standalone dot');
    assert.equal(infoSource.includes('infoTabGroupStatusHtml(group)}${tabHtml'), false, 'YO!info Tab group summaries do not prepend a duplicate standalone status dot before the tab token');
    assert.equal(/function infoRecordTabValueHtml\(record = \{\}, options = \{\}\)[\s\S]*showLeading:\s*false|function infoRecordTabValueHtml\(record = \{\}, options = \{\}\)[\s\S]*showState:\s*false|function infoRecordTabValueHtml\(record = \{\}, options = \{\}\)[\s\S]*showBadges:\s*false/.test(infoSource), false, 'YO!info Tab values do not suppress the real tab YO marker, state badge path, or status indicators');
    assert.ok(/function tmuxPaneTabTokenHtml\(session, options = \{\}\)[\s\S]*tabIsPinned\(item\)[\s\S]*pinnedTabIconHtml\(item\)/.test(fs.readFileSync('static_src/js/yomux/78_panel_shell.js', 'utf8')), 'shared compact tmux pane-tab tokens include the same pinned-tab icon helper as real tabs');
    assert.ok(/function infoRecordAiWindowButtonHtml\(record,[\s\S]*data-info-open-ai-window[\s\S]*tmuxWindowButtonHtml\(\{[\s\S]*classes:\s*\['info-tree-ai-window-button'\][\s\S]*title,/.test(infoSource) && !/function infoRecordAiWindowButtonHtml\(record,[\s\S]*activityAnimate:\s*false/.test(infoSource), 'YO!info AI values use the shared animated Info Bar button helper');
	    assert.ok(/\.file-tree-row\.tabber-row \.tabber-normal-primary \.pane-tab-core\s*\{[\s\S]*display:\s*flex[\s\S]*align-items:\s*center[\s\S]*gap:\s*var\(--space-8\)/.test(editorCss) && /\.info-tree-field-ai \.info-tree-ai-value\.tmux-window-bar\s*\{[\s\S]*flex:\s*1 1 auto[\s\S]*width:\s*100%/.test(infoTreeCss), 'flat Tabber rows align their shared pane-tab content before YO!info stretches its field-local container');
	    assert.ok(/function pullRequestStatusBadgeHtml\(session, text, statusClass, options = \{\}\)[\s\S]*ci-indicator tab-symbol[\s\S]*function infoStatusBadgeHtml\(record, text, className, options = \{\}\)[\s\S]*pullRequestStatusBadgeHtml\(record\?\.tabSession/.test(`${fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8')}\n${infoSource}`), 'YO!info PR status labels reuse the same badge renderer as MAIN and tab DRAFT badges');
	    assert.ok(centeredSixFlexCss.includes('.info-tree-field-branch .info-tree-field-value') && centeredSixFlexCss.includes('.info-tree-field-ai .info-tree-field-value') && /display:\s*flex[\s\S]*align-items:\s*center[\s\S]*gap:\s*var\(--space-6\)/.test(centeredSixFlexCss) && /\.info-tree-field-branch \.info-tree-meta-updated,\s*\.info-tree-field-ai \.info-tree-trailing-meta\s*\{[^}]*margin-inline-start:\s*auto/.test(infoTreeCss), 'YO!info branch and sub-window recency consume the shared flex-row owner before local trailing metadata alignment');
	    assert.ok(centeredSixFlexCss.includes('.info-tree-group[data-info-dimension="path"] > summary .info-tree-group-label-line') && /\.info-tree-group\[data-info-dimension="path"\] > summary \.info-tree-meta-path-activity,[\s\S]*\.info-tree-field-path \.info-tree-meta-path-activity\s*\{[\s\S]*margin-inline-start:\s*auto[\s\S]*text-align:\s*end/.test(infoTreeCss), 'YO!info Path activity consumes the shared flex-row owner before local trailing metadata alignment');
	    assert.ok(/\.info-tree-trailing-meta\s*\{[\s\S]*color:\s*var\(--subwindow-recency-color\)[\s\S]*font:\s*var\(--ui-font-size-2xs\)\/1 var\(--mono-font\)/.test(infoTreeCss), 'YO!info Git commit and sub-window recency inherit one shared trailing-metadata style');
	    assert.ok(/function infoRecordAiValueHtml\(record, options = \{\}\) \{[\s\S]*\$\{buttonHtml\}\$\{pid\}\$\{recency\}/.test(infoSource), 'YO!info places PID inline after the button and keeps recency trailing');
	    assert.ok(/\.info-tree-ai-pid\s*\{[\s\S]*flex:\s*0 0 auto[\s\S]*color:\s*var\(--subwindow-pid-color\)/.test(infoTreeCss), 'YO!info PID stays inline with its muted shared metadata color');
	    assert.ok(/:root\s*\{[\s\S]*--subwindow-pid-color:\s*var\(--text-muted-soft\)[\s\S]*--subwindow-recency-color:\s*var\(--text-muted-soft\)[\s\S]*body\.theme-light\s*\{[\s\S]*--subwindow-pid-color:\s*var\(--text-muted-cool\)[\s\S]*--subwindow-recency-color:\s*var\(--text-muted-cool\)/.test(tokenCss), 'sub-window PID and recency use the brighter shared muted metadata color in light mode without changing dark mode');
	    assert.ok(/function infoRecordAiRecencyHtml\(record\)[\s\S]*function infoRecordAiPidHtml\(record\)[\s\S]*tmuxWindowPidText\(record\?\.aiPid\)/.test(infoSource), 'YO!info reuses the shared PID formatter and existing recency formatter');
    assert.ok(/\.info-tree-group-child-count\s*\{[\s\S]*margin-inline-start:\s*var\(--space-6\)[\s\S]*color:\s*var\(--muted\)/.test(infoTreeCss), 'YO!info child counts render inline beside group labels in a less prominent color');
    assert.equal(infoTreeCss.includes('.info-tree-group-count'), false, 'YO!info CSS no longer defines the detached count bubble');
    assert.ok(/\.info-tree-group\s*\{[\s\S]*--info-tree-sticky-offset:\s*0[\s\S]*--z-info-tree-summary-current:\s*var\(--z-info-tree-summary-base\)/.test(infoTreeCss), 'YO!info owns sticky offset and the selected token layer on one group parent');
    assert.ok(/\.info-tree-group summary\s*\{[\s\S]*inset-block-start:\s*var\(--info-tree-sticky-offset\)[\s\S]*z-index:\s*var\(--z-info-tree-summary-current\)/.test(infoTreeCss), 'YO!info sticky summaries consume one offset and z-index paint owner');
    assert.ok(/\.info-tree-group\[data-info-depth="0"\]\s*\{[\s\S]*--info-tree-sticky-offset:\s*0[\s\S]*--z-info-tree-summary-current:\s*var\(--z-info-tree-summary-depth-0\)[\s\S]*\.info-tree-group\[data-info-depth="1"\]\s*\{[\s\S]*--info-tree-sticky-offset:\s*var\(--info-tree-sticky-level-block\)[\s\S]*--z-info-tree-summary-current:\s*var\(--z-info-tree-summary-depth-1\)[\s\S]*\.info-tree-group\[data-info-depth="3"\]\s*\{[\s\S]*--info-tree-sticky-offset:\s*calc\(var\(--info-tree-sticky-level-block\) \* 3\)[\s\S]*--z-info-tree-summary-current:\s*var\(--z-info-tree-summary-depth-3\)/.test(infoTreeCss), 'YO!info sticky parent depth selectors select inherited offset/layer data without duplicating rendered z-index properties');
    assert.ok(/\.ui-disclosure-triangle,[\s\S]*\.info-tree-group summary::before,[\s\S]*\.yoagent-message-details summary::before\s*\{[\s\S]*--disclosure-triangle-box-size:\s*1\.333333em[\s\S]*--disclosure-triangle-font-size:\s*100%[\s\S]*inline-size:\s*var\(--disclosure-triangle-box-size\)[\s\S]*color:\s*var\(--disclosure-triangle-collapsed-color\)[\s\S]*font-size:\s*var\(--disclosure-triangle-font-size\)/.test(fullCss), 'disclosure chevrons share one scaled muted collapsed parent style');
    assert.ok(/\.info-tree-group summary::before\s*\{\s*content:\s*"›";\s*\}[\s\S]*\.info-tree-group:not\(\[open\]\) summary::before\s*\{\s*content:\s*"›";\s*\}/.test(infoTreeCss), 'YO!info disclosure chevrons use one shared rotated glyph without a bespoke larger font');
    assert.ok(/\.info-actions-bar\s*\{[\s\S]*position:\s*relative[\s\S]*z-index:\s*var\(--z-layer-marker\)[\s\S]*background:\s*var\(--pane-bar-bg/.test(infoTreeCss), 'YO!info action bar paints as the opaque layer above sticky tree summaries');
    assert.ok(/\.info-tree-actions-bar\s*\{[\s\S]*flex-wrap:\s*wrap[\s\S]*row-gap:\s*var\(--space-5\)/.test(infoTreeCss), 'YO!info toolbar allows a two-line control layout');
    assert.ok(/\.info-tree-primary-controls\s*\{[\s\S]*flex:\s*1 0 100%/.test(infoTreeCss), 'YO!info grouping presets and search occupy the first toolbar line above the order-by chain');
    assert.ok(/\.info-tree-search-control\s*\{[\s\S]*min-width:\s*0[\s\S]*max-width:\s*100%[\s\S]*flex:\s*1 1 180px/.test(infoTreeCss), 'YO!info search input shrinks with the pane instead of forcing a wide toolbar');
    assert.ok(/\.info-tree-order-label,[\s\S]*\.info-tree-order-separator\s*\{[\s\S]*color:\s*var\(--muted\)[\s\S]*white-space:\s*nowrap/.test(infoTreeCss), 'YO!info order-by label and separators share compact muted toolbar styling');
    assert.ok(/\.info-tree-search-control input\s*\{[\s\S]*height:\s*24px/.test(infoTreeCss), 'YO!info toolbar includes a compact search input');
    assert.ok(/\.info-tree-search-match\s*\{[\s\S]*color:\s*var\(--info-tree-search-match-text\)[\s\S]*background:\s*var\(--info-tree-search-match-bg\)/.test(infoTreeCss), 'YO!info search matches have a dedicated non-red/non-purple highlight style');
    assert.ok(/\.info-tree-sort-controls\s*\{[\s\S]*margin-inline-start:\s*auto[\s\S]*justify-content:\s*flex-end/.test(infoTreeCss), 'YO!info Sort control is right-aligned on the selector toolbar line');
    assert.ok(/ownDelegate\('click', '\[data-auto-session\]\[data-action="pane-tab-auto-approve"\]'[\s\S]*toggleAutoApprove\(button\.dataset\.autoSession/.test(infoPanelSource), 'YO!info Tab(tmux session) YO marker clicks toggle YO before the surrounding tab-open handler runs');
    assert.ok(infoPanelSource.includes('data-info-search') && infoPanelSource.includes('setInfoSearch'), 'YO!info toolbar exposes a search box that filters relationship records');
    assert.ok(infoPanelSource.includes('data-info-refresh title="${esc(t(\'common.refresh\'))}"') && infoPanelSource.includes('setMetadataRefreshButtonLoading(refresh, transcriptMetadataState.loading, t(\'common.refresh\'), t(\'common.refresh\'))'), 'YO!info metadata refresh button uses the compact Refresh label');
    assert.ok(/function setMetadataRefreshButtonLoading\(button, loading, idleLabel, idleTitle\)[\s\S]*button\.textContent = idleLabel;/.test(infoSource) && !/function setMetadataRefreshButtonLoading\(button, loading, idleLabel, idleTitle\)[\s\S]*button\.textContent = loading \?/.test(infoSource), 'YO!info metadata loading keeps the Refresh button label footprint stable');
    assert.ok(infoPanelSource.includes("info-tree-order-label\">${esc(t('info.group.orderBy'))}</span>") && infoPanelSource.includes('info-tree-order-separator') && infoPanelSource.includes('&gt;'), 'YO!info grouping controls render their localized Order by: label before select > select > select > select');
    assert.equal(/<span>\$\{index \+ 1\}<\/span>/.test(infoPanelSource), false, 'YO!info grouping controls do not render numeric 1/2/3/4 labels');
    assert.ok(infoPanelSource.includes('data-info-sort-mode') && !infoPanelSource.includes('data-info-sort-key') && !infoPanelSource.includes('data-info-sort-dir'), 'YO!info toolbar exposes one sort-mode select instead of separate Sort and Dir selects');
    assert.ok(/ownDelegate\('click', '\[data-info-open-path\]'[\s\S]*openFileExplorerPane[\s\S]*openFileExplorerAt\(path, \{manualSelection: true, validateKind: true\}\)/.test(infoPanelSource), 'YO!info path clicks validate the target kind before opening Finder');
    assert.ok(/function bindInfoPanel\(panel\)[\s\S]*bindScopedOnce\(panel, 'info-panel'[\s\S]*ownDelegate\('click', '\[data-info-refresh\]'[\s\S]*ownDelegate\('click', '\[data-info-preset\]'[\s\S]*ownDelegate\('click', '\[data-info-open-path\]'/.test(infoPanelSource), 'YO!info tree click actions bind once on the persistent panel root');
    assert.ok(/scope\.ownEvent\('toggle', panel, 'toggle'[\s\S]*details\[data-info-group-key\][\s\S]*setInfoTreeGroupCollapsed/.test(infoPanelSource), 'YO!info tree group collapse state is captured on the persistent panel root');
    assert.ok(/const infoCollapsedGroupKeys = new Set\(\)[\s\S]*function infoTreeGroupCollapseKey[\s\S]*data-info-group-key="\$\{esc\(groupKey\)\}"\$\{openAttr\}/.test(infoSource), 'YO!info group renderer uses stable group keys instead of forcing every details node open');
    assert.equal(/function bindInfoColumnResizers/.test(infoSource), false, 'old YO!info table column resizer owner is removed');
    assert.equal(/dataset\.bound/.test(infoSource), false, 'YO!info column resizers do not use the dead per-handle dataset.bound guard');
    assert.equal(/querySelectorAll\('\[data-info-sort\]'\)[\s\S]{0,180}addEventListener\('click'/.test(infoSource), false, 'renderInfoPanel does not reattach sort click listeners after every repaint');
    assert.equal(/querySelectorAll\('\[data-info-session-drawer\]'\)[\s\S]{0,180}addEventListener\('click'/.test(infoSource), false, 'renderInfoPanel does not reattach drawer click listeners after every repaint');
    assert.equal(/querySelectorAll\('\[data-watched-remove\]'\)[\s\S]{0,180}addEventListener\('click'/.test(infoSource), false, 'renderWatchedPrs does not reattach remove click listeners after every repaint');
    assert.equal(/document\.querySelectorAll\('\[data-info-refresh\]'\)/.test(infoSource), false, 'metadata loading refreshes scope the YO!info refresh button instead of scanning the whole document');
    assert.equal(/function setInfoColumnWidth/.test(fullSource), false, 'deleted YO!info table column width code is not retained');
    assert.deepStrictEqual(canonical(api.infoSortFields().map(field => `${field.value}:${field.label}`)), ['name:asc:A-Z', 'name:desc:Z-A', 'date:desc:recent', 'date:asc:oldest'], 'YO!info exposes only A-Z, Z-A, recent, and oldest sort modes');
    api.setInfoSortForTest('name:desc');
    assert.deepStrictEqual(canonical(api.currentInfoSortForTest()), {dir: 'desc', key: 'name'}, 'YO!info stores the selected sort mode');
  });

  test('YO!info sorts pull requests numerically', () => {
    const api = loadYomux('', ['sort-pr']);
    api.setTranscriptInfoForTest('sort-pr', {
      project: {
        git: {
          root: '/repo/sort-pr',
          branch: 'small-pr',
          other_branches: {
            branches: [
              {name: 'large-pr', current: false, updated: 'today', updated_ts: 300, subject: 'large PR', pull_request: {number: 1111, title: 'large PR'}},
              {name: 'small-pr', current: true, updated: 'today', updated_ts: 200, subject: 'small PR', pull_request: {number: 9, title: 'something'}},
              {name: 'no-pr', current: false, updated: 'today', updated_ts: 100, subject: 'no PR'},
            ],
          },
        },
        pull_request: null,
        linear: [],
      },
    });

    const records = api.infoRelationshipRecords();
    assert.deepStrictEqual(canonical(api.infoGroupTree(records, ['pr'], {key: 'name', dir: 'asc'}).children.map(group => group.label)), [
      '#9 something',
      '#1111 large PR',
      'No PR',
    ], 'YO!info PR sort asc compares PR numbers instead of lexical labels');

    assert.deepStrictEqual(canonical(api.infoGroupTree(records, ['pr'], {key: 'name', dir: 'desc'}).children.map(group => group.label)), [
      '#1111 large PR',
      '#9 something',
      'No PR',
    ], 'YO!info PR sort desc compares PR numbers and keeps missing PRs last');
  });

  test('YO!info sorts missing Linear tickets after named tickets', () => {
    const api = loadYomux('', ['sort-linear']);
    api.setTranscriptInfoForTest('sort-linear', {
      project: {
        git: {
          root: '/repo/sort-linear',
          branch: 'alpha-linear',
          other_branches: {
            branches: [
              {name: 'zeta-linear', current: false, updated: 'today', updated_ts: 300, subject: 'zeta Linear', linear: [{identifier: 'ZZZ-200', title: 'zeta issue'}]},
              {name: 'no-linear', current: false, updated: 'today', updated_ts: 200, subject: 'no Linear'},
              {name: 'alpha-linear', current: true, updated: 'today', updated_ts: 100, subject: 'alpha Linear', linear: [{identifier: 'AAA-100', title: 'alpha issue'}]},
            ],
          },
        },
        pull_request: null,
        linear: [],
      },
    });

    const records = api.infoRelationshipRecords();
    assert.deepStrictEqual(canonical(api.infoGroupTree(records, ['linear'], {key: 'name', dir: 'asc'}).children.map(group => group.label)), [
      'AAA-100 alpha issue',
      'ZZZ-200 zeta issue',
      'No Linear',
    ], 'YO!info Linear sort asc treats missing Linear as after z');

    assert.deepStrictEqual(canonical(api.infoGroupTree(records, ['linear'], {key: 'name', dir: 'desc'}).children.map(group => group.label)), [
      'ZZZ-200 zeta issue',
      'AAA-100 alpha issue',
      'No Linear',
    ], 'YO!info Linear sort desc keeps missing Linear after real Linear issues');
  });

  test('YO!Agent UI actions conversations and backend state stay coherent', () => {
    const api = loadYomux('', ['alpha', 'beta'], 'http:', 'Linux x86_64', 'admin', {
      bootstrapOverrides: {
        availableAgents: ['codex', 'claude'],
        agentAuth: {
          codex: {installed: true, logged_in: true},
          claude: {installed: true, logged_in: true},
        },
      },
    });
    const baseActivitySummaryPayload = {
      generated_at: '2026-05-31T12:00:00+00:00',
      global: {
        headline: "Your most recent work is about editor fixes, and you are currently making changes to yolomux.dev in order to finish editor fixes. So far: 3 files changed (+9/-2); 1 of 2 AI agents is active.",
        detail_lines: ['Resume the highest-priority editor fix next.'],
        session_lines: ['tmux session alpha: raw per-session detail'],
        lines: [
          "Your most recent work is about editor fixes, and you are currently making changes to yolomux.dev in order to finish editor fixes. So far: 3 files changed (+9/-2); 1 of 2 AI agents is active.",
          'Resume the highest-priority editor fix next.',
          'tmux session alpha: raw per-session detail',
        ],
      },
      sessions: {
        alpha: {local: "Codex session alpha is active in yolomux.dev. It has been working on editor fixes. It currently has 2 files changed (+8/-1)."},
      },
      agents: [
        {session: '5', window: '2', window_name: 'codex', window_label: '2:codex', agent_kind: 'codex', label: "session '5' 2:codex", running: true, sort_ts: Date.now() / 1000, cwd: '/home/test/yolomux.dev', recent_paths: [{path: '/home/test/yolomux.dev', mtime: Date.now() / 1000, count: 2}]},
        {session: '6', window: '1', window_name: 'claude', window_label: '1:claude', agent_kind: 'claude', label: "session '6' 1:claude", last_used_ts: Date.now() / 1000 - 180, sort_ts: Date.now() / 1000 - 180, cwd: '/home/test/other', recent_paths: [{path: '/home/test/other', mtime: Date.now() / 1000 - 180, count: 1}]},
      ],
    };
    const noAgentApi = loadYomux('', ['alpha', 'beta']);
    noAgentApi.setActivitySummaryPayloadForTest(baseActivitySummaryPayload);
    const noAgentHtml = noAgentApi.yoagentChatHtml();
    assert.ok(noAgentHtml.includes('data-yoagent-chat-form'), 'No-backend YO!Agent still shows a disabled chat form');
    assert.ok(noAgentHtml.includes('Set a Claude or Codex backend in Preferences to chat.'), 'No-backend YO!Agent shows the disabled backend message');
    assert.ok(/data-yoagent-backend[\s\S]*disabled[\s\S]*No agent/.test(noAgentHtml), 'No-backend composer shows a disabled none backend state');
    const claudeOnlyApi = loadYomux('', ['alpha', 'beta'], 'http:', 'Linux x86_64', 'admin', {
      bootstrapOverrides: {
        availableAgents: ['claude'],
        agentAuth: {claude: {installed: true, logged_in: true}},
      },
    });
    const claudeOnlyHtml = claudeOnlyApi.yoagentChatHtml();
    assert.ok(/data-yoagent-backend[\s\S]*<option value="claude" selected/.test(claudeOnlyHtml), 'Composer selects the only installed logged-in backend');
    assert.equal(/data-yoagent-backend[\s\S]*<option value="codex"/.test(claudeOnlyHtml), false, 'Composer hides unavailable backends');
    api.setActivitySummaryPayloadForTest(baseActivitySummaryPayload);
    const disabledSummaryHtml = api.globalActivitySummaryHtml();
    assert.equal(api.activitySummaryEnabledForTest(), false, 'activity summary remains fail-closed in the broad YO!Agent UI case');
    assert.ok(disabledSummaryHtml.includes('data-activity-summary-disabled="true"'), 'the global summary surface renders its terminal disabled state');
    assert.equal(disabledSummaryHtml.includes('Resume the highest-priority editor fix next.'), false, 'the disabled surface does not render test-injected summary details');
    assert.equal(disabledSummaryHtml.includes('tmux session alpha: raw per-session detail'), false, 'the disabled surface does not render test-injected session details');
    api.setClientSettingsPatchForTest({yoagent: {backend: 'claude'}});
    assert.equal(api.yoagentChatHtml().includes('Your most recent work is about editor fixes'), false, 'Claude-backed YO!Agent does not auto-inject Recent agents until the startup one-shot is enabled');
    assert.equal(api.showYoagentStartupInfoOnceForTest(), true, 'YO!Agent startup info can be shown once when the tab first opens');
    assert.equal(api.showYoagentStartupInfoOnceForTest(), false, 'YO!Agent startup info does not re-show on later renders');
    const enabledChatHtml = api.yoagentChatHtml();
    assert.ok(enabledChatHtml.includes('data-yoagent-chat-form'), 'Claude-backed YO!Agent panel includes a chat form');
    assert.ok(enabledChatHtml.includes('Your most recent work is about editor fixes'), 'Claude-backed YO!Agent chat shows the regular intro message only during startup');
    assert.ok(enabledChatHtml.includes('Ask anything'), 'Claude-backed YO!Agent composer uses the localized ask-anything placeholder');
    assert.ok(/conversation-message assistant[^\"]*yoagent-message yoagent-recent-agents-message/.test(enabledChatHtml), 'YO!Agent chat shows recent agents through the shared assistant conversation shell during startup');
    assert.ok(enabledChatHtml.includes('<ul class="yoagent-recent-agents-list">'), 'YO!Agent chat shows recent agents as a bullet list');
    assert.ok(enabledChatHtml.includes('yoagent-recent-agent-session">session 5'), 'YO!Agent recent agents show the session in a fixed field');
    assert.ok(enabledChatHtml.includes('yoagent-recent-agent-window">2:codex'), 'YO!Agent recent agents show the tmux sub-window name in a fixed field');
    assert.ok(enabledChatHtml.includes('yoagent-recent-agent-paths">~/yolomux.dev'), 'YO!Agent recent agents show touched paths from the backend agent payload');
    assert.ok(enabledChatHtml.includes('yoagent-recent-agent-activity">running'), 'YO!Agent recent agents show running agents as running');
    assert.ok(enabledChatHtml.includes('yoagent-recent-agent-activity">3 min ago'), 'YO!Agent recent agents show compact last-used time for idle agents');
    assert.ok(enabledChatHtml.indexOf('yoagent-recent-agent-session">session 5') < enabledChatHtml.indexOf('yoagent-recent-agent-session">session 6'), 'YO!Agent recent agents preserve backend recency order');
    assert.equal(api.applyActivitySummaryPayloadFromPushForTest({
      generated_at: '2026-05-31T12:05:00+00:00',
      global: {headline: 'Pushed summary should stay out of the printed startup block'},
      sessions: {},
      agents: [{session: '7', window_label: '0:claude', agent_kind: 'claude', label: "session '7' 0:claude", running: true}],
    }), false, 'disabled activity-summary rejects unsolicited pushes');
    const pushUpdatedChatHtml = api.yoagentChatHtml();
    assert.ok(pushUpdatedChatHtml.includes('Your most recent work is about editor fixes'), 'activity-summary pushes do not repaint the one-shot startup summary');
    assert.equal(pushUpdatedChatHtml.includes('Pushed summary should stay out of the printed startup block'), false, 'activity-summary pushes are cache-only for the printed startup block');
    assert.equal(pushUpdatedChatHtml.includes('yoagent-recent-agent-session">session 7'), false, 'activity-summary pushes do not repaint printed Recent Agents');
    assert.equal(api.applyActivitySummaryPayloadFromPushForTest({
      generated_at: '2026-05-31T12:10:00+00:00',
      global: {headline: 'Manual refresh replaces the printed startup block'},
      sessions: {},
      agents: [{session: '8', window_label: '0:codex', agent_kind: 'codex', label: "session '8' 0:codex", running: true}],
    }, {refreshStartupSnapshot: true}), false, 'disabled activity-summary rejects manual push application');
    const manuallyRefreshedChatHtml = api.yoagentChatHtml();
    assert.equal(manuallyRefreshedChatHtml.includes('Manual refresh replaces the printed startup block'), false, 'rejected activity-summary pushes cannot replace the startup snapshot');
    assert.equal(manuallyRefreshedChatHtml.includes('yoagent-recent-agent-session">session 8'), false, 'rejected activity-summary pushes cannot replace Recent Agents');
    assert.ok(manuallyRefreshedChatHtml.includes('Your most recent work is about editor fixes'), 'rejected activity-summary pushes preserve the existing startup snapshot');
    assert.equal(api.yoagentStartupStateForTest().prewarmStarted, false, 'rejected summary pushes schedule no startup prewarm');
    api.setActivitySummaryPayloadForTest(baseActivitySummaryPayload);
    api.showYoagentStartupInfoForLatestActivityForTest();
    api.setYoagentMessagesForTest([{role: 'user', content: 'what changed?'}, {role: 'assistant', content: 'Checking the activity context.'}]);
    const chatWithHistoryHtml = api.yoagentChatHtml();
    assert.ok(chatWithHistoryHtml.includes('Checking the activity context.'), 'YO!Agent chat keeps persisted messages');
    assert.ok(/conversation-message assistant[^\"]*yoagent-message yoagent-recent-agents-message/.test(chatWithHistoryHtml), 'YO!Agent chat keeps Recent Agents visible after a question');
    assert.ok(chatWithHistoryHtml.includes('Your most recent work is about editor fixes'), 'YO!Agent chat keeps the current-work summary visible after a question');
    api.setActivitySummaryPayloadForTest({yoagent_summaries: {mode: 'first_launch', running: true, updated_ts: 1760000000, updated_at: '2025-10-09T08:53:20+00:00'}, global: {headline: 'Cached rolling context'}, sessions: {}, session_order: []});
    assert.equal(api.yoagentChatHtml().includes('Background transcript summaries on'), false, 'YO!Agent chat no longer renders a continuous background-summary status notice');
    api.setActivitySummaryPayloadForTest(baseActivitySummaryPayload);
    assert.equal(enabledChatHtml.includes('yoagent-chat empty'), false, 'YO!Agent intro is a regular message, not a special empty layout');
    assert.equal(enabledChatHtml.includes('yoagent-chat-toolbar'), false, 'YO!Agent chat does not put Clear in a detached toolbar');
    assert.ok(enabledChatHtml.includes('yoagent-chat-controls'), 'YO!Agent composer has a control row');
    assert.ok(enabledChatHtml.includes('data-yoagent-backend'), 'YO!Agent composer shows the backend selector mapped to yoagent.backend');
    assert.ok(enabledChatHtml.includes('data-yoagent-model'), 'YO!Agent composer shows the model selector');
    assert.ok(enabledChatHtml.includes('data-yoagent-effort'), 'YO!Agent composer shows the effort selector');
    assert.ok(enabledChatHtml.indexOf('data-yoagent-backend') < enabledChatHtml.indexOf('data-yoagent-model'), 'YO!Agent composer renders backend before model');
    assert.ok(enabledChatHtml.indexOf('data-yoagent-model') < enabledChatHtml.indexOf('data-yoagent-effort'), 'YO!Agent composer renders model before effort');
    assert.ok(/data-yoagent-backend[\s\S]*?<option value="claude" selected/.test(enabledChatHtml), 'YO!Agent composer selects the saved backend');
    const modelCatalogSource = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(/'claude-fable-5-1': 'Claude Fable 5\.1'/.test(modelCatalogSource), 'YO!Agent frontend fallback includes the current Claude Fable model');
    assert.ok(/'gpt-6\.1-sol': 'GPT-6\.1-Sol'/.test(modelCatalogSource), 'YO!Agent frontend fallback includes a model exposed by Codex CLI');
    assert.ok(/data-yoagent-model[\s\S]*data-yoagent-setting-path="yoagent\.claude_model"[\s\S]*?<option value="claude-opus-5-5"/.test(enabledChatHtml), 'YO!Agent composer model options follow the selected backend');
    assert.ok(/data-yoagent-effort[\s\S]*data-yoagent-setting-path="yoagent\.claude_effort"[\s\S]*?<option value="low"/.test(enabledChatHtml), 'YO!Agent composer effort options follow the selected backend');
    assert.equal(/data-yoagent-backend[\s\S]*?<option value="auto"/.test(enabledChatHtml), false, 'YO!Agent composer backend selector does not offer Auto');
    assert.equal(/data-yoagent-backend[\s\S]*?<option value="deterministic"/.test(enabledChatHtml), false, 'YO!Agent composer backend selector does not offer No agent as a selectable backend');
    assert.ok(enabledChatHtml.includes('yoagent-chat-send-icon'), 'YO!Agent send button is a circular arrow icon');
    assert.ok(enabledChatHtml.includes('>Clear</button>'), 'YO!Agent composer uses a compact Clear label');
    assert.equal(enabledChatHtml.includes('>Clear conversation</button>'), false, 'YO!Agent composer does not use the long Clear conversation label');
    assert.ok(enabledChatHtml.indexOf('yoagent-chat-clear') < enabledChatHtml.indexOf('yoagent-chat-send'), 'YO!Agent send arrow is the last (far-right) control, after Clear');
    api.setYoagentMessagesForTest([
      {role: 'user', content: 'first question', createdAt: '2026-06-13T17:38:00Z'},
      {role: 'assistant', content: 'first answer', createdAt: '2026-06-13T17:38:01Z'},
      {role: 'user', content: 'second question', createdAt: '2026-06-13T17:39:00Z'},
    ]);
    api.setDateTimeHourCycleForTest('12');
    assert.ok(/:\d{2}\s*[AP]M\s*PDT/.test(api.yoagentChatHtml()), 'YO!Agent message timestamps include seconds');
    api.setYoagentDraftForTest('new draft');
    const historyInput = {value: 'new draft', disabled: false, setSelectionRange(start, end) { this.selection = [start, end]; }};
    assert.deepStrictEqual(api.yoagentUserMessageHistoryForTest(), ['first question', 'second question'], 'YO!Agent composer history contains only prior user messages');
    assert.equal(api.yoagentNavigateChatHistoryForTest(historyInput, 'up'), true, 'Up enters YO!Agent composer history');
    assert.equal(historyInput.value, 'second question', 'first Up shows the most recent user message');
    assert.deepStrictEqual(historyInput.selection, ['second question'.length, 'second question'.length], 'history navigation places the cursor at the end for editing');
    assert.equal(api.yoagentNavigateChatHistoryForTest(historyInput, 'up'), true, 'repeated Up walks older');
    assert.equal(historyInput.value, 'first question', 'second Up shows the older user message');
    assert.equal(api.yoagentNavigateChatHistoryForTest(historyInput, 'up'), true, 'Up at the oldest message is handled');
    assert.equal(historyInput.value, 'first question', 'Up clamps at the oldest message');
    assert.equal(api.yoagentNavigateChatHistoryForTest(historyInput, 'down'), true, 'Down walks newer');
    assert.equal(historyInput.value, 'second question', 'first Down returns to the newer history message');
    assert.equal(api.yoagentNavigateChatHistoryForTest(historyInput, 'down'), true, 'Down from newest history returns to the latest draft slot');
    assert.equal(historyInput.value, 'new draft', 'latest slot restores the unsent draft so the placeholder is visible when blank');
    assert.equal(api.yoagentNavigateChatHistoryForTest(historyInput, 'down'), false, 'Down at the latest draft slot leaves the composer alone');
    api.applyYoagentConversationPayloadForTest({
      transcript_path: '/home/test/.local/state/yolomux/yoagent/conversation.jsonl',
      transcript_display_path: '~/.local/state/yolomux/yoagent/conversation.jsonl',
      messages: [{role: 'user', content: 'persisted question', createdAt: '2026-06-13T17:39:00Z'}],
    });
    const transcriptHtml = api.yoagentChatHtml();
    assert.ok(transcriptHtml.includes('yoagent-transcript-path'), 'YO!Agent chat shows the persisted transcript location at the top');
    assert.ok(transcriptHtml.includes('~/.local/state/yolomux/yoagent/conversation.jsonl'), 'YO!Agent transcript row uses the compact display path');
    assert.ok(transcriptHtml.includes('data-copy-path="/home/test/.local/state/yolomux/yoagent/conversation.jsonl"'), 'YO!Agent transcript path can be copied');
    assert.equal(/conversation-message assistant[^\"]*yoagent-message yoagent-recent-agents-message/.test(transcriptHtml), true, 'persisted YO!Agent messages keep the one-shot Recent agents block visible');
    assert.ok(transcriptHtml.includes('class="yoagent-recent-agents-label yoagent-section-title"'), 'Recent agents uses the shared YO!Agent section title');
    api.applyYoagentConversationPayloadForTest({
      messages: [{role: 'user', content: 'ask 6 and 7 for status', createdAt: '2026-06-13T17:39:00Z'}],
      pending_waits: [
        {id: 'wait-6', session: '6', started_ts: Date.now() / 1000 - 5, transcript: '/tmp/6.jsonl'},
        {id: 'wait-7', session: '7', started_ts: Date.now() / 1000 - 10, transcript: '/tmp/7.jsonl'},
      ],
    });
    const pendingWaitsHtml = api.yoagentChatHtml();
    assert.ok(pendingWaitsHtml.includes('yoagent-waiting-queue'), 'pending result waits render as a visible queue');
    assert.equal((pendingWaitsHtml.match(/class="yoagent-waiting-item yoagent-compact-item"/g) || []).length, 2, 'multiple pending waits render through the shared compact row');
    assert.ok(pendingWaitsHtml.includes('class="yoagent-waiting-title yoagent-section-title"'), 'pending wait heading uses the shared YO!Agent section title');
    assert.ok(pendingWaitsHtml.includes('class="yoagent-waiting-list yoagent-compact-list"'), 'pending waits use the shared compact list');
    assert.ok(pendingWaitsHtml.includes('class="yoagent-waiting-label yoagent-compact-label"'), 'pending wait text uses the shared compact label');
    assert.ok(pendingWaitsHtml.includes('class="yoagent-waiting-clear btn-base yoagent-compact-action"'), 'pending wait action uses the shared button and compact action parents');
    assert.ok(pendingWaitsHtml.includes('data-yoagent-wait-clear="wait-6"'), 'pending waits expose a clear control');
    assert.ok(pendingWaitsHtml.includes('data-yoagent-wait-clear="wait-7"'), 'each pending wait can be cleared independently');
    assert.ok(/data-yoagent-chat-input[^>]*placeholder="Ask anything…"(?![^>]* disabled)/.test(pendingWaitsHtml), 'pending waits do not disable the YO!Agent composer input');
    assert.ok(/class="conversation-send conversation-send-primary yoagent-chat-send"(?![^>]* disabled)/.test(pendingWaitsHtml), 'pending waits do not disable the YO!Agent send button');
    api.applyYoagentConversationPayloadForTest({
      messages: [
        {role: 'user', content: 'ask 6 for status', createdAt: '2026-06-13T17:39:00Z'},
        {role: 'assistant', kind: 'agent_result', session: '6', content: 'I sent the request to tmux session `6`, but I did not see a result before the wait timed out.', createdAt: '2026-06-13T17:40:00Z'},
      ],
      pending_waits: [],
    });
    const clearedWaitsHtml = api.yoagentChatHtml();
    assert.equal(clearedWaitsHtml.includes('yoagent-waiting-queue'), false, 'cleared server waits remove the pending queue');
    assert.ok(clearedWaitsHtml.includes('did not see a result before the wait timed out'), 'cleared waits leave the visible timeout/result message');
    assert.ok(/data-yoagent-chat-input[^>]*placeholder="Ask anything…"(?![^>]* disabled)/.test(clearedWaitsHtml), 'cleared waits keep the YO!Agent composer input enabled');
    api.applyYoagentJobsPayloadForTest({
      jobs: [
        {id: 'job-confirm', type: 'wait_then_send', status: 'pending_confirmation', target: {session: '6'}, public_text: 'send date', last_observed_state: {blockers: ['target is busy']}},
        {id: 'job-queued', type: 'result_watch', status: 'queued', target: {roster: ['6', '7']}, action: {text_preview: 'wait for replies'}},
        {id: 'job-fired', type: 'wait_then_send', status: 'fired', session: '8', action: {text: 'echo done'}},
        {id: 'job-roster', type: 'wait_roster_then_send', status: 'firing', target: {roster: ['1', '2', '3', '4']}, predicate: {quiet_seconds: 10}, action: {session: '1', text: '/app-tps-report 1 2 3 4 EOD'}, last_observed_state: {blockers: ['3']}},
        {id: 'job-failed', type: 'wait_then_send', status: 'failed', target: {session: '9'}, error: 'timed out waiting'},
        {id: 'job-cancelled', type: 'wait_then_send', status: 'cancelled', target: {session: '10'}},
      ],
    });
    const jobsHtml = api.yoagentChatHtml();
    assert.ok(jobsHtml.includes('yoagent-jobs-list'), 'YO!Agent jobs render as a visible queue in the chat history');
    assert.ok(jobsHtml.includes('class="yoagent-jobs-title yoagent-section-title"'), 'YO!Agent jobs use the shared section title');
    assert.equal((jobsHtml.match(/class="yoagent-job-item/g) || []).length, 6, 'queued, pending, firing, fired, failed, and cancelled jobs render as separate rows');
    for (const status of ['pending confirmation', 'queued', 'sending', 'fired', 'failed', 'cancelled']) {
      assert.ok(jobsHtml.includes(`class="yoagent-job-status">${status}</span>`), `YO!Agent localizes the ${status} job status`);
    }
    assert.ok(jobsHtml.includes('wait, then send') && jobsHtml.includes('wait for roster, then send') && jobsHtml.includes('watch for result'), 'YO!Agent localizes job types through the shared classifier');
    assert.equal(jobsHtml.includes('wait_then_send'), false, 'YO!Agent does not expose raw job type protocol values');
    assert.equal(jobsHtml.includes('result_watch'), false, 'YO!Agent does not expose raw result-watch protocol values');
    assert.equal(jobsHtml.includes('wait_roster_then_send'), false, 'YO!Agent does not expose raw roster-job protocol values');
    assert.ok(jobsHtml.includes('data-yoagent-job-confirm="job-confirm"'), 'pending-confirmation jobs expose a confirm control');
    assert.ok(jobsHtml.includes('data-yoagent-job-cancel="job-confirm"'), 'pending-confirmation jobs expose a cancel control');
    assert.ok(jobsHtml.includes('data-yoagent-job-cancel="job-queued"'), 'queued jobs expose a cancel control');
    assert.equal(jobsHtml.includes('data-yoagent-job-confirm="job-fired"'), false, 'fired jobs do not expose stale confirm controls');
    assert.ok(jobsHtml.includes('target 6') && jobsHtml.includes('blocked by target is busy'), 'job rows show target sessions and blockers');
    assert.ok(jobsHtml.includes('watch 1, 2, 3, 4 → send to 1') && jobsHtml.includes('calm for 10s') && jobsHtml.includes('blocked by 3'), 'roster jobs show their watch set, destination, quiet requirement, and current blocker');
    assert.ok(jobsHtml.includes('send date') && jobsHtml.includes('wait for replies'), 'job rows show prompt/action previews');
    assert.ok(/data-yoagent-chat-input[^>]*placeholder="Ask anything…"(?![^>]* disabled)/.test(jobsHtml), 'visible jobs do not disable the YO!Agent composer input');
    api.applyYoagentJobsPayloadForTest({
      jobs: [{id: 'job-roster', type: 'wait_roster_then_send', status: 'fired', target: {roster: ['1', '2', '3', '4']}, predicate: {quiet_seconds: 10}, action: {session: '1', text: '/app-tps-report 1 2 3 4 EOD'}}],
    }, {source: 'sse'});
    const firedRosterHtml = api.yoagentChatHtml();
    assert.ok(firedRosterHtml.includes('class="yoagent-job-status">fired</span>'), 'SSE job payload replaces the pending roster row with its terminal state');
    assert.equal(firedRosterHtml.includes('data-yoagent-job-cancel="job-roster"'), false, 'terminal roster jobs no longer expose a stale cancel control after SSE refresh');
    api.setYoagentMessagesForTest([
      {role: 'user', content: 'wait for session 6, then ask for date', createdAt: '2026-06-13T17:40:00Z'},
      {
        role: 'assistant',
        content: 'I resolved tmux session `6` and prepared a confirmed send action.',
        createdAt: '2026-06-13T17:40:01Z',
        details: '- backend: `claude`\n- response time: `1.234s` (`1234.0ms`)',
        responseMs: 5300,
        actions: [{
          id: 'ya_test',
          status: 'ready',
          session: '6',
          text: 'date',
          target: {session: '6', agent_kind: 'claude', transport: 'pane-paste', pane_target: '%6', cwd: '/repo/app'},
        }],
      },
      {
        role: 'assistant',
        kind: 'agent_result',
        session: '6',
        content: 'Result from tmux session `6`:\n\nThe date is June 13, 2026.',
        createdAt: '2026-06-13T17:41:00Z',
      },
    ]);
    const actionHtml = api.yoagentChatHtml();
    assert.ok(actionHtml.includes('yoagent-message user'), 'YO!Agent user turns keep a role-specific bubble');
    assert.ok(actionHtml.includes('yoagent-message assistant'), 'YO!Agent assistant turns keep a role-specific bubble');
    assert.ok(actionHtml.includes('5.3 seconds to respond'), 'YO!Agent assistant headers show response latency from the persisted message field');
    assert.equal((actionHtml.match(/seconds to respond/g) || []).length, 1, 'YO!Agent user turns do not show response latency');
    assert.ok(actionHtml.includes('yoagent-message assistant yoagent-agent-result'), 'YO!Agent target-agent result turns get a distinct result bubble class');
    assert.ok(actionHtml.includes('yoagent-agent-result-heading') && actionHtml.includes('yoagent-agent-result-output'), 'YO!Agent target-agent result splits the heading from the quoted output block');
    assert.ok(actionHtml.includes('class="yoagent-message-details"') && actionHtml.includes('response time:'), 'YO!Agent assistant turns can expose expandable safe diagnostics');
    assert.ok(actionHtml.includes('data-yoagent-action-card="ya_test"'), 'YO!Agent assistant turns render server-resolved action cards');
    assert.ok(actionHtml.includes('data-yoagent-action-send="ya_test"'), 'ready YO!Agent action cards expose a confirmed send control');
    assert.ok(actionHtml.includes('Action preview') && actionHtml.includes('Send'), 'ready YO!Agent action cards use localized action labels');
    assert.ok(actionHtml.includes('visible tmux pane'), 'ready YO!Agent action cards label sends as visible-pane delivery');
    const openDetail = {dataset: {yoagentMessageDetailsKey: 'assistant|1'}, open: true};
    const closedDetail = {dataset: {yoagentMessageDetailsKey: 'assistant|2'}, open: false};
    const stateNode = {
      querySelectorAll(selector) {
        if (selector === '.yoagent-message-details[open][data-yoagent-message-details-key]') return [openDetail];
        if (selector === '.yoagent-message-details[data-yoagent-message-details-key]') return [closedDetail, openDetail];
        return [];
      },
    };
    const openKeys = api.yoagentOpenMessageDetailsStateForTest(stateNode);
    api.restoreYoagentOpenMessageDetailsStateForTest(stateNode, openKeys);
    assert.deepStrictEqual([...openKeys], ['assistant|1'], 'YO!Agent captures the opened Details message key before repaint');
    assert.equal(openDetail.open, true, 'YO!Agent restores the matching Details block after repaint');
    assert.equal(closedDetail.open, false, 'YO!Agent does not expand unrelated Details blocks after repaint');
    api.setYoagentBusyForTest(true);
    // The "thinking" label keeps its word but the trailing dots are CSS-animated, so the text updates
    // without rebuilding the busy-state DOM.
    assert.ok(api.yoagentChatHtml().includes('thinking'), 'YO!Agent busy state keeps the concise thinking label');
    assert.ok(api.yoagentChatHtml().includes('yoagent-thinking-dots'), 'YO!Agent thinking dots are CSS animated, not hardcoded static text');
    assert.equal(/session-yolo-marker|yoagent-chat-spinner/.test(api.yoagentChatHtml()), false, 'YO!Agent busy state has plain text and shared moving dots, not a YO spinner');
    api.setYoagentMessagesForTest([
      {
        role: 'assistant',
        content: '',
        createdAt: '2026-06-13T17:42:00Z',
        streamItems: [
          {kind: 'assistant', text: 'Done'},
          {kind: 'diagnostic', text: 'usage: {"cache_creation":{"input_tokens":123}}', labelKey: 'yoagent.stream.usage', fallback: 'usage'},
        ],
        detailRows: [
          {key: 'yoagent.details.responseTime', params: {seconds: '1.000', milliseconds: '1000.0'}, fallback: 'response time: 1.000s (1000.0ms)'},
        ],
      },
    ]);
    const usageOnlyHtml = api.yoagentChatHtml();
    const usageOnlySummary = usageOnlyHtml.match(/<summary>[\s\S]*?<\/summary>/)?.[0] || '';
    assert.ok(/<summary><span>usage…<\/span><\/summary>/.test(usageOnlyHtml), 'YO!Agent structured usage items use their descriptor label in the collapsed summary');
    assert.ok(/<pre class="yoagent-auxiliary-stream">usage:/.test(usageOnlyHtml), 'YO!Agent structured usage diagnostics remain visible inside the expanded stream item');
    assert.ok(usageOnlyHtml.includes('response time:') && usageOnlyHtml.includes('1.000s') && usageOnlyHtml.includes('1000.0ms'), 'YO!Agent structured detailRows render independently of stream item text');
    assert.equal(usageOnlySummary.includes('usage:'), false, 'YO!Agent usage diagnostics do not leak into the collapsed summary preview');
    api.setYoagentMessagesForTest([
      {
        role: 'assistant',
        content: '',
        createdAt: '2026-06-13T17:42:01Z',
        streamItems: [
          {kind: 'assistant', text: 'Done'},
          {kind: 'thinking', text: 'reading activity context', labelKey: 'yoagent.stream.thinking', fallback: 'thinking'},
        ],
        detailRows: [
          {key: 'yoagent.details.responseTime', params: {seconds: '1.000', milliseconds: '1000.0'}, fallback: 'response time: 1.000s (1000.0ms)'},
        ],
      },
    ]);
    const thinkingPreviewHtml = api.yoagentChatHtml();
    assert.ok(thinkingPreviewHtml.includes('<summary><span>thinking (3 words)…</span></summary>'), 'completed structured thinking items collapse to a count-only summary');
    assert.equal(thinkingPreviewHtml.includes('yoagent-details-preview'), false, 'completed YO!Agent thinking details do not keep preview words in the collapsed summary');
    assert.ok(thinkingPreviewHtml.includes('<pre class="yoagent-auxiliary-stream">reading activity context</pre>'), 'expanded structured thinking items keep the real thinking text without an English classifier prefix');
    assert.ok(/data-yoagent-message-details-key="[^"]*\|metadata"[\s\S]*response time:[\s\S]*1\.000s[\s\S]*1000\.0ms/.test(thinkingPreviewHtml), 'structured timing detailRows stay collapsed in their own Details disclosure beside thinking stream items');
    api.setYoagentBusyForTest(false);
    api.setYoagentDraftForTest('half typed question');
    assert.ok(api.yoagentChatHtml().includes('value="half typed question"'), 'YO!Agent chat draft survives summary refresh re-renders');
    api.setYoagentErrorForTest("Couldn't reach the YOmux server. Your question is still in the box; retry after the server is back.");
    assert.ok(api.yoagentChatHtml().includes('data-yoagent-retry'), 'YO!Agent network failures show a retry action without losing the draft');
    api.i18nSetCatalogForTest('yoagent-a', {
      'yoagent.test.error': 'Error A: {reason}',
      'yoagent.test.fallback': 'Fallback A: {reason}',
      'yoagent.noAnswer': 'No answer A',
    });
    api.i18nSetCatalogForTest('yoagent-b', {
      'yoagent.test.error': 'Error B: {reason}',
      'yoagent.test.fallback': 'Fallback B: {reason}',
      'yoagent.noAnswer': 'No answer B',
    });
    api.setYoagentErrorForTest({key: 'yoagent.test.error', params: {reason: 'offline'}, fallback: 'raw English error'});
    api.setYoagentNoticeForTest({backend: '', reason: {key: 'yoagent.test.fallback', params: {reason: 'login'}, fallback: 'raw English fallback'}});
    api.setYoagentMessagesForTest([{role: 'assistant', content: '', content_key: 'yoagent.noAnswer', content_params: {}}]);
    api.setActiveLocaleForTest('yoagent-a');
    const descriptorStateHtmlA = api.yoagentChatHtml();
    assert.ok(descriptorStateHtmlA.includes('Error A: offline') && descriptorStateHtmlA.includes('Fallback A: login') && descriptorStateHtmlA.includes('No answer A'), 'YO!Agent error, fallback notice, and no-answer descriptors resolve in the first locale');
    api.setActiveLocaleForTest('yoagent-b');
    const descriptorStateHtmlB = api.yoagentChatHtml();
    assert.ok(descriptorStateHtmlB.includes('Error B: offline') && descriptorStateHtmlB.includes('Fallback B: login') && descriptorStateHtmlB.includes('No answer B'), 'the same YO!Agent descriptor state relocalizes in the second locale');
    assert.equal(/raw English (?:error|fallback)/.test(descriptorStateHtmlB), false, 'YO!Agent descriptor state does not expose raw English fallbacks when the active catalog resolves them');
    const relocalizedDisabledSummaryHtml = api.globalActivitySummaryHtml();
    assert.ok(relocalizedDisabledSummaryHtml.includes('data-activity-summary-disabled="true"'), 'the global summary remains disabled after locale changes');
    assert.equal(relocalizedDisabledSummaryHtml.includes('3 files changed (+9/-2)'), false, 'the disabled surface never revives injected file totals');
    assert.equal(relocalizedDisabledSummaryHtml.includes('data-yoagent-global-markdown'), false, 'the disabled surface does not create a summary markdown render pass');
    assert.equal(relocalizedDisabledSummaryHtml.includes('Your most recent work is about editor fixes'), false, 'the disabled surface does not revive an injected headline');
    assert.equal(relocalizedDisabledSummaryHtml.includes('Resume the highest-priority editor fix next.'), false, 'the disabled surface does not revive injected detail lines');
    assert.equal(relocalizedDisabledSummaryHtml.includes('tmux session alpha: raw per-session detail'), false, 'the disabled surface does not revive injected session lines');
    assert.equal(api.sessionActivitySummary('alpha').local, "Codex session alpha is active in yolomux.dev. It has been working on editor fixes. It currently has 2 files changed (+8/-1).");
  });

  await testAsync('YO!Agent chat queue waits for pending target-agent waits before sending', async () => {
    const api = loadYomux('', ['alpha'], 'http:', 'Linux x86_64', 'admin', {
      bootstrapOverrides: {
        availableAgents: ['claude'],
        agentAuth: {claude: {installed: true, logged_in: true}},
      },
    });
    api.setClientSettingsPatchForTest({yoagent: {backend: 'claude'}});
    const chatPosts = [];
    api.setFetchForTest((url, options = {}) => {
      const path = String(url);
      if (path === '/api/yoagent/chat') {
        const body = JSON.parse(options.body || '{}');
        chatPosts.push(body.message);
        return Promise.resolve(jsonResponse({
          backend: 'claude',
          backend_used: 'claude',
          answer: `${body.message} answer`,
          conversation: {
            messages: [
              {role: 'user', content: body.message, createdAt: '2026-06-13T17:39:00Z'},
              {role: 'assistant', content: `${body.message} answer`, createdAt: '2026-06-13T17:39:01Z'},
            ],
            pending_waits: [],
          },
        }));
      }
      return Promise.resolve(jsonResponse({messages: [], pending_waits: []}));
    });

    api.applyYoagentConversationPayloadForTest({
      messages: [{role: 'user', content: 'ask alpha for status', createdAt: '2026-06-13T17:38:00Z'}],
      pending_waits: [{id: 'wait-alpha', session: 'alpha', started_ts: Date.now() / 1000, transcript: '/tmp/alpha.jsonl'}],
    });
    await api.sendYoagentChatMessageForTest('second ask');
    assert.deepStrictEqual(chatPosts, [], 'pending target-agent waits keep later asks in the local queue');
    assert.deepStrictEqual(canonical(api.yoagentChatQueueForTest().map(item => item.text)), ['second ask'], 'later ask is visible as queued text');
    const queuedHtml = api.yoagentChatHtml();
    assert.ok(queuedHtml.includes('class="yoagent-chat-queue-title yoagent-section-title"'), 'queued chat heading uses the shared section title');
    assert.ok(queuedHtml.includes('class="yoagent-chat-queue-items yoagent-compact-list"'), 'queued chats use the shared compact list');
    assert.ok(queuedHtml.includes('class="yoagent-chat-queue-item yoagent-compact-item"'), 'queued chats use the shared compact item');
    assert.ok(queuedHtml.includes('class="yoagent-chat-queue-text yoagent-compact-label"'), 'queued chat text uses the shared compact label');
    assert.ok(queuedHtml.includes('class="yoagent-chat-queue-cancel btn-base yoagent-compact-action"'), 'queued chat cancel uses the shared button and compact action parents');

    api.applyYoagentConversationPayloadForTest({
      messages: [{role: 'assistant', kind: 'agent_result', session: 'alpha', content: 'alpha result', createdAt: '2026-06-13T17:39:00Z'}],
      pending_waits: [],
    });
    for (let i = 0; i < 4; i += 1) await flushAsyncWork();
    assert.deepStrictEqual(chatPosts, ['second ask'], 'queued ask is sent only after the pending wait clears');
    assert.deepStrictEqual(canonical(api.yoagentChatQueueForTest()), [], 'sent ask is removed from the queue');
  });

  await testAsync('disabled activity summary blocks silent and locale-forced refresh work', async () => {
    const requests = [];
    const api = loadYomux('', ['1']);
    api.setFetchForTest(url => {
      requests.push(String(url));
      return Promise.resolve(jsonResponse({
        generated_at: '2026-07-02T12:00:00Z',
        global: {headline: 'localized headline', detail_lines: ['localized detail'], session_lines: []},
        sessions: {},
        agents: [],
      }));
    });
    api.setActiveLocaleForTest('locale-b');

    assert.equal(await api.refreshActivitySummaryForTest({force: true, silent: true}), false);
    assert.equal(await api.refreshActivitySummaryForTest({force: true, silent: true, localeChange: true}), false);
    assert.deepStrictEqual(requests, [], 'ordinary and locale-forced refreshes issue no request while disabled');
    assert.equal(api.clientServerWatchStateForTest().activity_summary.visible, false, 'locale changes do not create activity-channel demand while disabled');
    assert.equal(api.activitySummaryStateForTest().refreshing, false, 'locale changes leave the disabled state terminal');
    assert.equal(api.yoagentStartupStateForTest().prewarmStarted, false, 'locale changes schedule no startup prewarm while disabled');
  });

  test('terminal selection dedent preserves intentional indentation', () => {
    const api = loadYomux();
    assert.equal(api.dedentSelectionText('  hello\n  world'), 'hello\nworld');
    assert.equal(api.dedentSelectionText('  hello\n    world'), 'hello\n  world');
    assert.equal(api.dedentSelectionText('\n  hello\n  world\n'), '\nhello\nworld\n');
    assert.equal(api.dedentSelectionText('hello\n  world'), 'hello\nworld');
    assert.equal(api.dedentSelectionText('● 1\n  2\n  3'), '1\n2\n3');
    assert.equal(api.dedentSelectionText('• answer'), 'answer');
    assert.equal(api.dedentSelectionText('• answer:\n\n  \"  hello\\n  world\"'), 'answer:\n\n\"  hello\\n  world\"');
  });

  test('terminal URL candidates stitch only valid wrapped rows', () => {
    const api = loadYomux();
    const lines = [
      terminalLine('https://ex'),
      terminalLine('ample.com/', true),
      terminalLine('abcdef', true),
    ];
    const term = {
      buffer: {
        active: {
          getLine(index) {
            return lines[index] || null;
          },
        },
      },
    };

    const middleLinks = api.terminalWrappedLineLinks(term, 2);
    assert.equal(middleLinks.length, 1);
    assert.equal(middleLinks[0].text, 'https://example.com/abcdef');
    assert.equal(middleLinks[0].type, 'url');
    assert.deepStrictEqual(canonical(middleLinks[0].range), {
      start: {x: 1, y: 1},
      end: {x: 6, y: 3},
    });

    const lastLinks = api.terminalWrappedLineLinks(term, 3);
    assert.equal(lastLinks.length, 1);
    assert.equal(lastLinks[0].text, 'https://example.com/abcdef');
  });

  // an agent HARD-wraps a long URL with a HANGING INDENT — the continuation is its own logical
  // line (isWrapped === false), indented under the URL column. Stitch it onto the link so the whole URL
  // is one clickable link, underlined across both rows at their real columns.
  await testAsync('terminal action cleanup forwards the clicked control and waits for settlement', async () => {
    const api = loadYomux();
    let clears = 0, release;
    const term = {getSelection: () => 'selected', clearSelection: () => clears++};
    const button = new TestElement('button');
    const received = [];
    const wrapped = api.withTerminalVisibleSelectionCleanup('1', term, null, 'copy-url', (...args) => {
      received.push(...args);
      return new Promise(resolve => { release = resolve; });
    });
    const pending = wrapped(button, 'extra context');
    assert.equal(received[0], button, 'the shared wrapper preserves the real clicked button');
    assert.equal(received[1], 'extra context', 'all action arguments survive cleanup');
    assert.equal(clears, 0, 'selection remains until the action settles');
    release('copied');
    assert.equal(await pending, 'copied');
    assert.equal(clears, 1, 'selection clears after successful settlement');
    const error = new Error('copy failed');
    const failing = api.withTerminalVisibleSelectionCleanup('1', term, null, 'copy-url', () => { throw error; });
    await assert.rejects(failing(button), failure => failure === error);
    assert.equal(clears, 2, 'failure also retires selection');
  });

  test('long terminal URLs survive alphanumeric hard-wrap boundaries in every registered layout', () => {
    const api = loadYomux();
    const expected = 'https://www.rfc-editor.org/rfc/rfc3986?case=2&encoded=%2F%20%28x%29&value=' + 'az09_~.-'.repeat(150) + '#end-done';
    for (const cols of [40, 64, 80, 120]) {
      for (const layout of ['soft', 'hanging', 'repeated', 'quote', 'zero']) {
        const prefix = {soft:'', hanging:'    ', repeated:'   ', quote:'  | ', zero:''}[layout];
        const available = cols - prefix.length;
        const firstWidth = layout === 'repeated' || layout === 'zero'
          ? Math.max(...[...expected.slice(0,available)].flatMap((char,index)=>'/-.?&=#%'.includes(char)?[index+1]:[]))
          : available;
        const parts = [expected.slice(0,firstWidth)];
        for (let offset = firstWidth; offset < expected.length; offset += available) parts.push(expected.slice(offset, offset + available));
        const lines = parts.map((part, index) => ({...terminalLine(prefix + part, layout === 'soft' && index > 0), length:cols}));
        const term = {cols, yomuxAgentKind:layout === 'hanging' || layout === 'soft' ? 'codex' : 'opencode',
          buffer:{active:{getLine:index=>lines[index] || null}}};
        for (let row = 1; row <= parts.length; row += 1) {
          assert.equal(api.terminalReferenceAtPosition(term,{x:prefix.length+1,y:row})?.href, expected,
            `${layout}, ${cols} columns, row ${row}: start preserves the complete URL`);
          assert.equal(api.terminalReferenceAtPosition(term,{x:prefix.length+parts[row-1].length,y:row})?.href, expected,
            `${layout}, ${cols} columns, row ${row}: final cell preserves the complete URL`);
        }
      }
    }
  });

  test('soft-wrapped URL endings do not absorb an independent next line', () => {
    const api = loadYomux();
    const base = 'https://example.test/path?value=';
    const expected = base + 'a'.repeat(128 - base.length - 4) + 'done';
    const lines = [terminalLine(expected.slice(0,64)), terminalLine(expected.slice(64),true), terminalLine('URL-MATRIX-DONE-32')];
    for (const kind of ['codex','claude','opencode','unknown']) {
      const term = {cols:64,yomuxAgentKind:kind,buffer:{active:{getLine:index=>lines[index]||null}}};
      for (const row of [1,2]) assert.equal(api.terminalReferenceAtPosition(term,{x:1,y:row})?.href,expected,`${kind} keeps the explicit newline after a full final row`);
      assert.equal(api.terminalReferenceAtPosition(term,{x:1,y:3}),null,`${kind} keeps following independent text outside the URL`);
    }
  });

  test('hard URL wrapping excludes prose, independent URLs, and differing indentation', () => {
    const api = loadYomux();
    for (const tail of ['  unrelated words here', '    unrelated', '  https://other.test/', '  (https://other.test/)', '  unrelated) words here']) {
      const lines = [terminalLine('  https://example.test/path/'), terminalLine(tail)];
      const term = {cols:75, yomuxAgentKind:'codex', buffer:{active:{getLine:index=>lines[index]||null}}};
      assert.equal(api.terminalReferenceAtPosition(term,{x:3,y:1})?.href,'https://example.test/path/');
      assert.notEqual(api.terminalReferenceAtPosition(term,{x:5,y:2})?.href,'https://example.test/path/unrelated');
    }
  });

  test('real Codex mixed soft and two-space hard URL wraps resolve every physical row', () => {
    const api = loadYomux();
    const rows = [terminalLine('  https://developer.mozilla.org/en-US/do'), terminalLine('cs/Web/JavaScript/Reference/', true), terminalLine('  Global_Objects/Array')];
    const term = {cols:40,yomuxAgentKind:'codex',buffer:{active:{getLine:index=>rows[index]||null}}};
    const expected = 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array';
    for (const row of [1,2,3]) assert.equal(api.terminalReferenceAtPosition(term,{x:row===2?1:3,y:row})?.href,expected,`mixed row ${row}`);
  });

  test('Claude continuation label and adjacent parenthesized target remain distinct URLs', () => {
    const api = loadYomux();
    const expected = 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array';
    const lines = [terminalLine('  https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/'), terminalLine('  Global_Objects/Array (https://other.test/)')];
    const term = {cols:75,yomuxAgentKind:'claude',buffer:{active:{getLine:index=>lines[index]||null}}};
    assert.equal(api.terminalReferenceAtPosition(term,{x:3,y:1})?.href,expected);
    assert.equal(api.terminalReferenceAtPosition(term,{x:3,y:2})?.href,expected);
    assert.equal(api.terminalReferenceAtPosition(term,{x:25,y:2})?.href,'https://other.test/');
  });

  test('Codex and Claude two-space hard wraps share continuation classification in both directions', () => {
    const api = loadYomux();
    const expected = 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array';
    for (const kind of ['codex', 'claude']) for (const indent of [1, 2, 3, 4, 5, 8]) {
      const prefix = ' '.repeat(indent);
      const lines = [terminalLine(prefix + expected.slice(0, expected.indexOf('Global_Objects'))), terminalLine(prefix + 'Global_Objects/Array')];
      const term = {cols: 75, yomuxAgentKind: kind, buffer: {active: {getLine: index => lines[index] || null}}};
      for (const row of [1, 2]) {
        assert.equal(api.terminalReferenceAtPosition(term, {x: indent + 1, y: row})?.href, expected, `${kind} indent ${indent} row ${row}`);
        assert.equal(api.terminalReferenceAtPosition(term, {x: indent, y: row}), null, 'indent is not a link');
      }
    }
  });

  test('hanging URLs continue at every supported URL delimiter', () => {
    const api = loadYomux();
    for (const delimiter of ['?', '&', '=', '#', '/', '-', '_', '.', '%', '%2']) {
      const prefix = `    https://example.test/path${delimiter}`;
      const tail = delimiter === '%' ? '20encoded' : delimiter === '%2' ? '0encoded' : 'continuation';
      const rows = [terminalLine(prefix),terminalLine('    '+tail)];
      const term = {cols:prefix.length,yomuxAgentKind:'codex',buffer:{active:{getLine:index=>rows[index]||null}}};
      const expected = prefix.trimStart()+tail;
      for (const row of [1,2]) assert.equal(api.terminalReferenceAtPosition(term,{x:5,y:row})?.href,expected,`${delimiter} resolves the full URL from row ${row}`);
    }
  });

  test('hard-wrapped terminal URLs expose one continuous link', () => {
    const api = loadYomux();
    const lines = [
      terminalLine('https://github.com/ai-vortex/parser-toolkits/actions/runs/26'),
      terminalLine('    919558600/job', false),  // hanging indent (4 spaces), NOT a soft-wrap
      terminalLine('$ ', false),                 // a plain prompt row — must NOT be merged
    ];
    // the URL row fills the terminal to its right edge (cols == its length), proving it was
    // CLIPPED and hard-wrapped — that is what licenses stitching the indented continuation onto it.
    const term = {cols: lines[0].translateToString(true).length, buffer: {active: {getLine: index => lines[index] || null}}};

    const full = 'https://github.com/ai-vortex/parser-toolkits/actions/runs/26919558600/job';
    // Query from the FIRST row.
    const firstRow = api.terminalWrappedLineLinks(term, 1);
    assert.equal(firstRow.length, 1, 'the hard-wrapped URL is one link when hovering row 1');
    assert.equal(firstRow[0].text, full, 'the link text is the full stitched URL');
    assert.equal(firstRow[0].range.start.y, 1);
    assert.equal(firstRow[0].range.start.x, 1);
    assert.equal(firstRow[0].range.end.y, 2, 'the underline extends onto the continuation row');
    // continuation '919558600/job' is 13 chars after a 4-space indent → last char at column 4 + 13 = 17.
    assert.equal(firstRow[0].range.end.x, 17, 'the continuation underline lands at its REAL (indented) columns');

    // Query from the CONTINUATION row — same link (backward sweep finds the URL start).
    const contRow = api.terminalWrappedLineLinks(term, 2);
    assert.equal(contRow.length, 1, 'the link is also active when hovering the continuation row');
    assert.equal(contRow[0].text, full);
    assert.equal(contRow[0].range.start.y, 1);
    assert.equal(contRow[0].range.end.y, 2);

    // A plain prompt row below is NOT part of the link.
    const promptRow = api.terminalWrappedLineLinks(term, 3);
    assert.equal(promptRow.length, 0, 'the prompt row after the URL is not merged into the link');
  });

  test('hard-wrapped Codex report URL continues before trailing status text', () => {
    const api = loadYomux();
    const first = '• Open the Unified acceptance report (http://keivenc-linux/dev/parser-toolkits/parser-';
    const continuation = 'toolkits_unified-batch_ABC-3124/acceptance/ACCEPTANCE_v2.html) (HTTP 200).';
    const lines = [terminalLine(first, false), terminalLine(continuation, false)];
    const term = {cols: first.length, yomuxAgentKind: 'codex', buffer: {active: {getLine: index => lines[index] || null}}};
    const expected = 'http://keivenc-linux/dev/parser-toolkits/parser-toolkits_unified-batch_ABC-3124/acceptance/ACCEPTANCE_v2.html';

    for (const row of [1, 2]) {
      const urls = api.terminalWrappedLineLinks(term, row).filter(reference => reference.type === 'url');
      assert.equal(urls.length, 1, `the full report URL is exposed from row ${row}`);
      assert.equal(urls[0].text, expected, `row ${row} resolves the complete report URL`);
      assert.equal(urls[0].range.start.y, 1);
      assert.equal(urls[0].range.end.y, 2, 'the link continues onto the second row');
      assert.equal(urls[0].text.includes('HTTP 200'), false, 'the trailing status text stays outside the URL');
    }
  });

  test('repeated OpenCode gutters join two- and three-line URLs without joining prose', () => {
    const api = loadYomux();
    const gutter = '     ';
    const parts = [
      'https://upload.wikimedia.org/wikipedia/commons/thumb/e/ec/The_Earth_seen_from_Apollo_17.jpg/1200px-',
      'The_Earth_seen_from_Apollo_17.jpg',
    ];
    const twoLine = [gutter + parts[0], gutter + parts[1]];
    const twoLineTerm = {cols: twoLine[0].length + 2, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => terminalLine(twoLine[index] || '', false)}}};
    const twoLineRefs = api.terminalWrappedLineLinks(twoLineTerm, 2);
    assert.equal(twoLineRefs.length, 1, 'the two-line OpenCode URL is one logical reference');
    assert.equal(twoLineRefs[0].text, parts.join(''), 'the two-line URL drops only the repeated gutter');
    assert.deepStrictEqual(canonical(twoLineRefs[0].range), {start: {x: gutter.length + 1, y: 1}, end: {x: gutter.length + parts[1].length, y: 2}});

    const threeLineParts = [
      `https://example.test/${'a'.repeat(27)}-`,
      `${'b'.repeat(43)}-`,
      'c'.repeat(43),
    ];
    const threeLine = threeLineParts.map(part => gutter + part);
    assert.deepStrictEqual(threeLine.map(line => line.length), [54, 49, 48], 'the regression uses the reported physical row lengths');
    const threeLineTerm = {cols: 56, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => terminalLine(threeLine[index] || '', false)}}};
    const expected = threeLineParts.join('');
    for (const row of [1, 2, 3]) {
      const refs = api.terminalWrappedLineLinks(threeLineTerm, row);
      assert.equal(refs.length, 1, `the three-line OpenCode URL is one reference from row ${row}`);
      assert.equal(refs[0].text, expected, `the three-line OpenCode URL is complete from row ${row}`);
    }
    const prose = [gutter + 'https://example.test/complete', gutter + 'next step'];
    const proseTerm = {cols: prose[0].length + 2, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => terminalLine(prose[index] || '', false)}}};
    assert.equal(api.terminalWrappedLineLinks(proseTerm, 1)[0].text, 'https://example.test/complete', 'a complete URL remains unchanged');
    assert.equal(api.terminalWrappedLineLinks(proseTerm, 2).some(ref => ref.text.includes('next step')), false, 'same-gutter prose is not joined to a URL');
    const token = [gutter + 'https://example.test/complete', gutter + 'next-token'];
    const tokenTerm = {cols: 80, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => terminalLine(token[index] || '', false)}}};
    assert.equal(api.terminalWrappedLineLinks(tokenTerm, 1)[0].text, 'https://example.test/complete', 'a completed quote-gutter URL does not absorb an adjacent token');
    assert.equal(api.terminalWrappedLineLinks(tokenTerm, 2).length, 0, 'an adjacent quote-gutter token is not exposed as a URL continuation');
    const completeAtEdge = [gutter + 'https://example.test/complete', gutter + 'next-part'];
    for (const cols of [34, 35]) {
      const completeAtEdgeTerm = {cols, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => terminalLine(completeAtEdge[index] || '', false)}}};
      assert.equal(api.terminalWrappedLineLinks(completeAtEdgeTerm, 1)[0].text, 'https://example.test/complete', 'a complete same-gutter URL at the terminal edge remains independent');
      assert.equal(api.terminalWrappedLineLinks(completeAtEdgeTerm, 1)[0].range.end.y, 1, 'a complete same-gutter URL does not underline the next row');
      assert.equal(api.terminalWrappedLineLinks(completeAtEdgeTerm, 2).length, 0, 'the adjacent same-gutter text is not promoted into a URL');
    }
    const punctuation = [gutter + 'https://example.test/a_(b)?x=1&y=2-', gutter + 'tail.json).'];
    const punctuationTerm = {cols: punctuation[0].length + 2, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => terminalLine(punctuation[index] || '', false)}}};
    assert.equal(api.terminalWrappedLineLinks(punctuationTerm, 2)[0].text, 'https://example.test/a_(b)?x=1&y=2-tail.json', 'URL punctuation is trimmed only at the logical URL end');

    for (const delimiter of ['/', '-', '?', '&', '=', '#', '%']) {
      const continuation = delimiter === '%' ? 'a-next-part' : 'next-part';
      const wrapped = [gutter + `https://example.test/path${delimiter}`, gutter + continuation];
      const wrappedTerm = {cols: wrapped[0].length + 2, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => terminalLine(wrapped[index] || '', false)}}};
      const links = api.terminalWrappedLineLinks(wrappedTerm, 1);
      assert.equal(links.length, 1, `${delimiter} split keeps an adjacent URL token together`);
      assert.equal(links[0].text, `https://example.test/path${delimiter}${continuation}`, `${delimiter} split preserves the URL text`);
      assert.equal(api.terminalWrappedLineLinks(wrappedTerm, 2)[0].range.end.y, 2, `${delimiter} split resolves from the continuation row`);
    }

    const separated = [gutter + 'https://example.test/path/', gutter + 'unrelated token', gutter + 'next-part'];
    const separatedTerm = {cols: separated[0].length + 2, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => terminalLine(separated[index] || '', false)}}};
    assert.equal(api.terminalWrappedLineLinks(separatedTerm, 1)[0].text, 'https://example.test/path/', 'intervening prose ends the URL group');
    assert.equal(api.terminalWrappedLineLinks(separatedTerm, 2).some(ref => ref.text.includes('unrelated')), false, 'intervening prose is not promoted to a URL');
    assert.equal(api.terminalWrappedLineLinks(separatedTerm, 3).length, 0, 'a token after intervening prose cannot join the earlier URL');

    const adjacent = [gutter + 'https://example.test/first/', gutter + 'first-tail', gutter + 'https://example.test/second/', gutter + 'second-tail'];
    const adjacentTerm = {cols: adjacent[0].length + 2, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => terminalLine(adjacent[index] || '', false)}}};
    assert.equal(api.terminalWrappedLineLinks(adjacentTerm, 1)[0].text, 'https://example.test/first/first-tail', 'first adjacent URL block stays separate');
    assert.equal(api.terminalWrappedLineLinks(adjacentTerm, 3)[0].text, 'https://example.test/second/second-tail', 'second adjacent URL block stays separate');
  });

  test('client registry exposes explicit URL continuation layouts and unknown clients fail closed', () => {
    const api = loadYomux();
    const specs = ['claude', 'codex', 'opencode'].map(kind => ({kind, layouts: [...api.agentClientSpec(kind).urlContinuationLayouts]}));
    assert.deepStrictEqual(specs, [
      {kind: 'claude', layouts: ['xterm-soft-wrap', 'hanging-indent']},
      {kind: 'codex', layouts: ['xterm-soft-wrap', 'hanging-indent']},
      {kind: 'opencode', layouts: ['xterm-soft-wrap', 'hanging-indent', 'repeated-gutter', 'quote-gutter']},
    ], 'each supported CLI declares its source-level URL continuation layouts');
    const lines = [terminalLine('https://example.test/path-that-reaches-edge'), terminalLine('continuation', false)];
    const unknown = {cols: lines[0].translateToString(true).length, yomuxAgentKind: 'unknown', buffer: {active: {getLine: index => lines[index] || null}}};
    assert.equal(api.terminalWrappedLineLinks(unknown, 1)[0].text, 'https://example.test/path-that-reaches-edge', 'unknown clients do not enable inferred hard-wrap layouts');
  });


  test('registered CLI URL layouts cover soft wraps, hanging indents, and repeated gutters', () => {
    const api = loadYomux();
    const cases = [
      {
        kind: 'claude',
        layout: 'hanging-indent',
        rows: ['https://example.test/report/build-', '  12345.html'],
        expected: 'https://example.test/report/build-12345.html',
      },
      {
        kind: 'codex',
        layout: 'xterm-soft-wrap',
        rows: ['https://example.test/report/build-', '12345.html'],
        expected: 'https://example.test/report/build-12345.html',
        wrappedRows: [false, true],
      },
      {
        kind: 'opencode',
        layout: 'repeated-gutter',
        rows: ['     https://example.test/report/build-', '     12345.html'],
        expected: 'https://example.test/report/build-12345.html',
      },
    ];
    for (const item of cases) {
      const lines = item.rows.map((text, index) => terminalLine(text, item.wrappedRows?.[index] === true));
      const term = {cols: lines[0].translateToString(true).length, yomuxAgentKind: item.kind, buffer: {active: {getLine: index => lines[index] || null}}};
      assert.deepStrictEqual([...api.agentClientSpec(item.kind).urlContinuationLayouts].includes(item.layout), true, `${item.kind} registers ${item.layout}`);
      assert.equal(api.terminalWrappedLineLinks(term, 1)[0].text, item.expected, `${item.kind} joins its ${item.layout} URL fixture`);
      assert.equal(api.terminalWrappedLineLinks(term, 2)[0].text, item.expected, `${item.kind} resolves the same URL from its continuation row`);
    }
  });

  test('OpenCode quote-gutter URL continuations preserve the blue rule as non-URL prefix', () => {
    const api = loadYomux();
    const prefix = '  │ ';
    const parts = ['https://example.test/report/build-', '12345.html?check=true&original_file=acceptance/ACCEPTANCE_v2.html'];
    const width = 65;
    const lines = parts.map(part => ({isWrapped: false, length: width, translateToString: () => `${prefix}${part}`.padEnd(width, ' ')}));
    const term = {cols: width, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => lines[index] || null}}};
    const reference = api.terminalWrappedLineReferences(term, 2).find(item => item.type === 'url');
    assert.equal(reference.text, parts.join(''), 'the quote-gutter URL remains one logical reference');
    assert.deepStrictEqual(canonical(reference.range.segments), parts.map((part, index) => ({
      start: {x: prefix.length + 1, y: index + 1}, end: {x: prefix.length + part.length, y: index + 1},
    })), 'the blue quote gutter is excluded from every physical URL segment');
  });

  test('OpenCode quote-gutter URL scan stops before preceding prose', () => {
    const api = loadYomux();
    const prefix = '  │ ';
    const rows = [`${prefix}Intro prose`, `${prefix}https://example.test/path/`, `${prefix}continuation.html`];
    const lines = rows.map(row => terminalLine(row, false));
    const term = {cols: 80, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => lines[index] || null}}};
    const expected = 'https://example.test/path/continuation.html';
    assert.equal(api.terminalWrappedLineLinks(term, 2).find(item => item.type === 'url')?.text, expected, 'URL starts after unrelated quote-gutter prose');
    assert.equal(api.terminalWrappedLineLinks(term, 3).find(item => item.type === 'url')?.text, expected, 'URL continuation resolves without absorbing preceding prose');
  });

  test('OpenCode quote-gutter URLs continue when the first row is shorter than the reported terminal width', () => {
    const api = loadYomux();
    const prefix = '  │ ';
    const rows = [
      `${prefix}https://github.com/ai-vortex/parser-toolkits/actions/runs/26919558600/job/`,
      `${prefix}919558600?check_suite_focus=true&original_file=acceptance/ACCEPTANCE_v2.html`,
    ];
    const lines = rows.map(row => terminalLine(row, false));
    const term = {cols: 120, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => lines[index] || null}}};
    for (const row of [1, 2]) {
      const links = api.terminalWrappedLineLinks(term, row).filter(item => item.type === 'url');
      assert.equal(links.length, 1, `quote-gutter URL is clickable from row ${row}`);
      assert.equal(links[0].text, rows.map(value => value.slice(prefix.length)).join(''), `quote-gutter URL is complete from row ${row}`);
    }
  });

  test('Codex bare continuation before its matching printed target remains complete', () => {
    const api = loadYomux();
    const base = 'https://developer.mozilla.org/en-US/docs/Web/API/Clipboard/';
    for (const target of [base + 'writeText', 'https://unrelated.test/']) {
      const lines = [`  ${base}`, `  writeText (${target})`].map(row => terminalLine(row, false));
      const term = {cols: 120, yomuxAgentKind: 'codex', buffer: {active: {getLine: index => lines[index] || null}}};
      const matches = target === base + 'writeText';
      assert.equal(api.terminalReferenceAtPosition(term, {x: 3, y: 1})?.href, matches ? target : base);
      assert.equal(api.terminalReferenceAtPosition(term, {x: 3, y: 2})?.href || null, matches ? target : null);
      assert.equal(api.terminalReferenceAtPosition(term, {x: 12, y: 2}), null);
      assert.equal(api.terminalReferenceAtPosition(term, {x: 14, y: 2})?.href, target);
    }
  });

  test('quote gutters share underscore and partial percent split boundaries', () => {
    const api = loadYomux();
    for (const [head, tail] of [['path_', 'next'], ['path%2', '0next']]) {
      const rows = [`  | https://example.test/${head}`, `  | ${tail}`];
      const lines = rows.map(row => terminalLine(row, false));
      const term = {cols: 75, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => lines[index] || null}}};
      for (const y of [1, 2]) {
        assert.equal(api.terminalReferenceAtPosition(term, {x: 5, y})?.href, `https://example.test/${head}${tail}`);
        assert.equal(api.terminalReferenceAtPosition(term, {x: 4, y}), null);
      }
    }
  });

  await testAsync('OpenCode URLs remain underlined and clickable across terminal widths', async () => {
    const api = loadYomux('', ['opencode-widths']);
    const url = 'https://example.test/acceptance/ACCEPTANCE_v2.html?check=true&original_file=tests/GUI.md';
    const gutter = '  │ ';
    for (const width of [40, 55, 80, 109]) {
      const available = width - gutter.length;
      const parts = [];
      for (let offset = 0; offset < url.length; offset += available) parts.push(url.slice(offset, offset + available));
      const lines = parts.map(part => ({
        isWrapped: false,
        length: width,
        translateToString: () => (gutter + part).padEnd(width, ' '),
      }));
      const term = {
        cols: width,
        rows: lines.length,
        yomuxAgentKind: 'opencode',
        buffer: {active: {viewportY: 0, getLine: index => lines[index] || null}},
      };
      const reference = api.terminalWrappedLineReferences(term, 1).find(item => item.type === 'url');
      assert.equal(reference?.text, url, `width ${width} preserves the complete URL`);
      assert.equal(reference?.range?.segments?.length || 1, parts.length, `width ${width} creates one physical URL segment per row`);
      for (let row = 1; row <= parts.length; row += 1) {
        const links = await api.terminalReferenceProviderLinks('opencode-widths', term, row);
        assert.equal(links.length, 1, `width ${width} exposes one xterm link on row ${row}`);
        assert.equal(links[0].text, url, `width ${width} keeps the complete href on row ${row}`);
        assert.equal(api.terminalReferenceAtPosition(term, {x: gutter.length + 1, y: row})?.text, url, `width ${width} hits the URL start`);
        assert.equal(api.terminalReferenceAtPosition(term, {x: 1, y: row}), null, `width ${width} excludes the quote gutter`);
        if (gutter.length + parts[row - 1].length < width) {
          assert.equal(api.terminalReferenceAtPosition(term, {x: width, y: row}), null, `width ${width} excludes padded tail cells`);
        }
      }
    }
  });

  await testAsync('terminal URL range includes the final html character without extending past it', async () => {
    const api = loadYomux('', ['url-html-extension']);
    const url = 'http://keivenc-linux1/dev/parser-toolkits/224-DWv4.1/acceptance/ACCEPTANCE_v2.html';
    const reference = api.terminalLineLinks(url, 1).find(item => item.type === 'url');
    assert.equal(reference?.text, url, 'the complete URL is recognized');
    assert.equal(reference?.range?.end?.x, url.length, 'the underline range reaches the final html character');
    assert.equal(reference?.range?.segments?.[0]?.end?.x, url.length, 'the painted segment ends at the final html character');
    const provider = await api.terminalReferenceProviderLinks('url-html-extension', {buffer: {active: {getLine: () => terminalLine(url, false)}}, cols: url.length}, 1);
    assert.equal(provider[0]?.range?.start?.x, 1, 'the xterm provider range starts at the first URL character');
    assert.equal(provider[0]?.range?.end?.x, url.length, 'the xterm provider range includes the final html character');
  });

  test('Codex TeX preview link preserves a dot-split final fragment before prose', () => {
    const api = loadYomux('', ['codex-tex-url']);
    const rows = [
      'Open the TeX example (https://localhost:7111/?',
      'layout=left&tabs=left:file%3A%2Fhome%2Ffixture%2Fdev%2Fyomux%2Fyo7111%2Fexamples%2Ftex%2Fpaper.',
      'tex*) and choose Preview or Split.',
    ];
    const url = 'https://localhost:7111/?' + rows[1] + 'tex*';
    const lines = rows.map(row => terminalLine(row, false));
    const term = {cols: rows[1].length, yomuxAgentKind: 'codex', buffer: {active: {getLine: index => lines[index] || null}}};
    for (let row = 1; row <= rows.length; row++) {
      assert.equal(api.terminalWrappedLineLinks(term, row)[0]?.text, url, `complete URL from screenshot row ${row}`);
    }
    assert.equal(api.terminalReferenceAtPosition(term, {x: 1, y: 3})?.text, url);
    assert.equal(api.terminalReferenceAtPosition(term, {x: 4, y: 3})?.text, url, 'active-tab marker belongs to URL');
    assert.equal(api.terminalReferenceAtPosition(term, {x: 5, y: 3}), null, 'closing prose wrapper is excluded');
    for (const indent of ['', '  ']) {
      const ordinary = ['See https://example.com/complete', indent + 'done) ordinary following prose.'];
      const ordinaryLines = ordinary.map(row => terminalLine(row, false));
      const ordinaryTerm = {cols: ordinary[0].length, yomuxAgentKind: 'codex', buffer: {active: {getLine: index => ordinaryLines[index] || null}}};
      assert.equal(api.terminalWrappedLineLinks(ordinaryTerm, 1)[0]?.text, 'https://example.com/complete');
      assert.equal(api.terminalReferenceAtPosition(ordinaryTerm, {x: indent.length + 1, y: 2}), null, 'plain closing word cannot extend a complete URL');
    }
  });

  test('OpenCode repeated-gutter URLs continue after a dot-split extension', () => {
    const api = loadYomux('', ['opencode-dot-wrap']);
    const prefix = '  │ ';
    const parts = ['http://keivenc-linux1/dev/parser-toolkits/224-DWv4.1/acceptance/ACCEPTANCE_v2.', 'html'];
    const lines = parts.map(part => terminalLine(prefix + part, false));
    const term = {cols: 100, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => lines[index] || null}}};
    for (const row of [1, 2]) {
      assert.equal(api.terminalWrappedLineLinks(term, row)[0]?.text, parts.join(''), `dot-split URL is complete from row ${row}`);
    }
  });

  await testAsync('OpenCode mock image URLs reflow into provider links at narrow and wide widths', async () => {
    const api = loadYomux('', ['opencode-image-urls']);
    const url = 'https://upload.wikimedia.org/wikipedia/commons/thumb/3/3f/Fronalpstock_big.jpg/1280px-Fronalpstock_big.jpg';
    for (const width of [40, 55, 80, 109]) {
      const parts = [];
      for (let offset = 0; offset < url.length; offset += width) parts.push(url.slice(offset, offset + width));
      const lines = parts.map((part, index) => terminalLine(part, index > 0));
      const term = {
        cols: width,
        rows: parts.length,
        yomuxAgentKind: 'opencode',
        buffer: {active: {viewportY: 0, getLine: index => lines[index] || null}},
      };
      for (let row = 1; row <= parts.length; row += 1) {
        const links = await api.terminalReferenceProviderLinks('opencode-image-urls', term, row);
        assert.equal(links.length, 1, `width ${width} provides the image URL from row ${row}`);
        assert.equal(links[0].text, url, `width ${width} retains the full image URL from row ${row}`);
        assert.equal(links[0].range.start.y, row, `width ${width} gives xterm only row ${row}'s physical range`);
      }
    }
  });

  await testAsync('OpenCode slash-wrapped mock URLs remain one clickable reference', async () => {
    const api = loadYomux('', ['opencode-slash-wrap']);
    const rows = [
      '   https://upload.wikimedia.org/',
      '   wikipedia/commons/thumb/3/3f/',
      '   Fronalpstock_big.jpg/1280px-Fronalpstock_big.jpg',
    ];
    const width = 58;
    const lines = rows.map(row => terminalLine(row.padEnd(width, ' '), false));
    const term = {
      cols: width,
      rows: rows.length,
      yomuxAgentKind: 'opencode',
      buffer: {active: {viewportY: 0, getLine: index => lines[index] || null}},
    };
    const expected = 'https://upload.wikimedia.org/wikipedia/commons/thumb/3/3f/Fronalpstock_big.jpg/1280px-Fronalpstock_big.jpg';
    for (let row = 1; row <= rows.length; row += 1) {
      const links = await api.terminalReferenceProviderLinks('opencode-slash-wrap', term, row);
      assert.equal(links.length, 1, `slash-wrapped row ${row} provides one link`);
      assert.equal(links[0].text, expected, `slash-wrapped row ${row} preserves the complete URL`);
      assert.deepStrictEqual(canonical(links[0].decorations), {underline: true, pointerCursor: false}, `slash-wrapped row ${row} is visibly underlined`);
    }
  });

  await testAsync('OpenCode short Unsplash query URL remains linked across a hard split', async () => {
    const api = loadYomux('', ['opencode-unsplash-wrap']);
    const rows = [
      '    https://images.unsplash.com/photo-1507525428034-b723cf961d3e?au',
      '    to=format&fit=crop&w=2400&q=90',
    ];
    const term = {
      cols: 67,
      rows: rows.length,
      yomuxAgentKind: 'opencode',
      buffer: {active: {viewportY: 0, getLine: index => terminalLine(rows[index] || '', false)}},
    };
    const expected = 'https://images.unsplash.com/photo-1507525428034-b723cf961d3e?auto=format&fit=crop&w=2400&q=90';
    for (let row = 1; row <= rows.length; row += 1) {
      const links = await api.terminalReferenceProviderLinks('opencode-unsplash-wrap', term, row);
      assert.equal(links.length, 1, `Unsplash row ${row} has one link`);
      assert.equal(links[0].text, expected, `Unsplash row ${row} retains the logical URL`);
      assert.deepStrictEqual(canonical(links[0].decorations), {underline: true, pointerCursor: false}, `Unsplash row ${row} is underlined`);
    }
  });

  await testAsync('OpenCode mock-style four-space URL rows link at every supported width', async () => {
    const api = loadYomux('', ['opencode-mock-width-matrix']);
    const url = 'https://images.unsplash.com/photo-1500534623283-312a9dbc2e2a?auto=format&fit=crop&w=2400&q=90';
    const split = (value, cells) => {
      const rows = [];
      while (value.length > cells) {
        const candidate = value.slice(0, cells);
        const boundary = Math.max(candidate.lastIndexOf(' ') + 1, candidate.lastIndexOf('/') + 1);
        const offset = boundary >= Math.max(8, Math.floor(cells / 2)) ? boundary : cells;
        rows.push(value.slice(0, offset));
        value = value.slice(offset).trimStart();
      }
      rows.push(value);
      return rows;
    };
    for (const width of [32, 40, 48, 55, 67, 71, 80, 109, 120]) {
      const rows = split(url, width - 4).map(value => `    ${value}`);
      const term = {
        cols: width,
        rows: rows.length,
        yomuxAgentKind: 'opencode',
        buffer: {active: {viewportY: 0, getLine: index => terminalLine(rows[index] || '', false)}},
      };
      for (let row = 1; row <= rows.length; row += 1) {
        const links = await api.terminalReferenceProviderLinks('opencode-mock-width-matrix', term, row);
        assert.equal(links.length, 1, `width ${width} row ${row} exposes one link`);
        assert.equal(links[0].text, url, `width ${width} row ${row} preserves the logical URL`);
        assert.deepStrictEqual(canonical(links[0].decorations), {underline: true, pointerCursor: false}, `width ${width} row ${row} is underlined`);
      }
    }
  });

  await testAsync('OpenCode prose-prefixed image URL remains linked across slash splits', async () => {
    const api = loadYomux('', ['opencode-prose-url-wrap']);
    const rows = [
      '    See this image: https://upload.wikimedia.org/wikipedia/commons/',
      '    thumb/3/3f/Fronalpstock_big.jpg/',
      '    1280px-Fronalpstock_big.jpg?download=true&source=terminal-test.',
    ];
    const term = {
      cols: 72,
      rows: rows.length,
      yomuxAgentKind: 'opencode',
      buffer: {active: {viewportY: 0, getLine: index => terminalLine(rows[index] || '', false)}},
    };
    const expected = 'https://upload.wikimedia.org/wikipedia/commons/thumb/3/3f/Fronalpstock_big.jpg/1280px-Fronalpstock_big.jpg?download=true&source=terminal-test';
    for (let row = 1; row <= rows.length; row += 1) {
      const links = await api.terminalReferenceProviderLinks('opencode-prose-url-wrap', term, row);
      assert.equal(links.length, 1, `prose URL row ${row} has one link`);
      assert.equal(links[0].text, expected, `prose URL row ${row} retains the logical URL`);
      assert.deepStrictEqual(canonical(links[0].decorations), {underline: true, pointerCursor: false}, `prose URL row ${row} is underlined`);
    }
  });

  test('wide Unicode URL characters use terminal cell columns for every physical segment', () => {
    const api = loadYomux();
    const lines = [terminalLine('https://example.test/path?原始文件=', false), terminalLine('acceptance/文件.html', true)];
    const term = {
      cols: 35,
      unicode: {wcwidth: codePoint => /[^\x00-\x7f]/u.test(String.fromCodePoint(codePoint)) ? 2 : 1},
      buffer: {active: {getLine: index => lines[index] || null}},
    };
    const reference = api.terminalWrappedLineReferences(term, 1).find(item => item.type === 'url');
    assert.equal(reference.text, 'https://example.test/path?原始文件=acceptance/文件.html', 'wide-character URL remains one logical reference');
    assert.deepStrictEqual(canonical(reference.range.segments), [
      {start: {x: 1, y: 1}, end: {x: 35, y: 1}},
      {start: {x: 1, y: 2}, end: {x: 20, y: 2}},
    ], 'each URL segment uses xterm cell columns rather than JavaScript string offsets');
  });

  test('padded xterm rows preserve OpenCode URL grouping and hit coordinates', () => {
    const api = loadYomux();
    const gutter = '     ';
    const parts = [
      'https://upload.wikimedia.org/wikipedia/commons/',
      'thumb/e/ec/The_Earth_seen_from_Apollo_17.jpg/1200px-',
      'The_Earth_seen_from_Apollo_17.jpg',
    ];
    const width = 59;
    const lines = parts.map(part => ({
      isWrapped: false,
      length: width,
      translateToString: () => (gutter + part).padEnd(width, ' '),
    }));
    const term = {cols: width, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => lines[index] || null}}};
    const expected = parts.join('');
    for (const row of [1, 2, 3]) {
      const links = api.terminalWrappedLineLinks(term, row);
      assert.equal(links.length, 1, `padded live-style row ${row} exposes one URL reference`);
      assert.equal(links[0].text, expected, `padded live-style row ${row} preserves the complete URL`);
    }
    const reference = api.terminalWrappedLineReferences(term, 2).find(ref => ref.type === 'url');
    assert.deepStrictEqual(canonical(reference.range), {
      start: {x: gutter.length + 1, y: 1},
      end: {x: gutter.length + parts[2].length, y: 3},
    }, 'padded live-style rows retain the painted URL endpoints');
    for (const y of [1, 2, 3]) {
      for (let x = 1; x <= gutter.length; x += 1) {
        assert.equal(api.terminalReferenceAtPosition(term, {x, y}), null, `padded live-style gutter column ${x} on row ${y} is not a URL hit`);
      }
    }

    const punctuation = 'https://example.test/report.html.';
    const quoted = '"https://example.test/report.html"';
    for (const value of [punctuation, quoted]) {
      const line = terminalLine(value, false);
      const term = {cols: value.length, buffer: {active: {getLine: () => line}}};
      const url = api.terminalWrappedLineReferences(term, 1).find(item => item.type === 'url');
      assert.equal(url.text, 'https://example.test/report.html', 'sentence punctuation and quotes are excluded only at the complete URL boundary');
    }
    assert.equal(api.terminalReferenceAtPosition(term, {x: gutter.length + 1, y: 2})?.type, 'url', 'a URL continuation character is a hit in the padded live-style buffer');
    assert.equal(api.terminalReferenceAtPosition(term, {x: width, y: 2}), null, 'the padded blank tail is not treated as a URL hit');
  });

  test('OpenCode repeated-gutter URL hit testing excludes every gutter cell', () => {
    const api = loadYomux();
    const gutter = '     ';
    const parts = ['https://example.test/path/', 'continuation?x=1'];
    const lines = parts.map(part => terminalLine(gutter + part, false));
    const term = {cols: lines[0].translateToString(true).length + 2, yomuxAgentKind: 'opencode', unicode: {wcwidth: codePoint => String.fromCodePoint(codePoint).length}, buffer: {active: {getLine: index => lines[index] || null}}};
    const reference = api.terminalWrappedLineReferences(term, 1).find(ref => ref.type === 'url');
    assert.deepStrictEqual(canonical(reference.range), {start: {x: gutter.length + 1, y: 1}, end: {x: gutter.length + parts[1].length, y: 2}}, 'logical URL range retains the real first and final columns');
    for (const y of [1, 2]) {
      for (let x = 1; x <= gutter.length; x += 1) {
        assert.equal(api.terminalReferenceAtPosition(term, {x, y}), null, `gutter column ${x} on row ${y} is not a URL hit`);
      }
    }
    for (let x = gutter.length + 1; x <= gutter.length + parts[0].length; x += 1) {
      assert.equal(api.terminalReferenceAtPosition(term, {x, y: 1})?.type, 'url', `first-row URL column ${x} is a hit`);
    }
    for (let x = gutter.length + 1; x <= gutter.length + parts[1].length; x += 1) {
      assert.equal(api.terminalReferenceAtPosition(term, {x, y: 2})?.type, 'url', `continuation URL column ${x} is a hit`);
    }
    assert.equal(api.terminalReferenceAtPosition(term, {x: gutter.length + parts[0].length + 1, y: 1}), null, 'the first-row column after the URL is not a hit');
    assert.equal(api.terminalReferenceAtPosition(term, {x: gutter.length + parts[1].length + 1, y: 2}), null, 'the final-row column after the URL is not a hit');
  });

  test('captured OpenCode image URLs remain continuous with physical xterm padding', () => {
    const api = loadYomux();
    const gutter = '     ';
    const cases = [
      {
        name: 'URL 1',
        parts: [
          'https://huggingface.co/datasets/huggingface/',
          'documentation-images/resolve/main/p-blog/candy.',
          'JPG',
        ],
        expected: 'https://huggingface.co/datasets/huggingface/documentation-images/resolve/main/p-blog/candy.JPG',
      },
      {
        name: 'URL 2',
        parts: [
          'https://cdn.britannica.com/61/93061-050-',
          '99147DCE/Statue-of-Liberty-Island-New-York-Bay.',
          'jpg',
        ],
        expected: 'https://cdn.britannica.com/61/93061-050-99147DCE/Statue-of-Liberty-Island-New-York-Bay.jpg',
      },
      {
        name: 'URL 3',
        parts: [
          'https://qianwen-res.oss-accelerate.aliyuncs.com/',
          'Lark3.5/demo/RealWorld/RealWorld-04.png',
        ],
        expected: 'https://qianwen-res.oss-accelerate.aliyuncs.com/Lark3.5/demo/RealWorld/RealWorld-04.png',
      },
    ];

    for (const item of cases) {
      const width = 55;
      const lines = item.parts.map(part => ({
        isWrapped: false,
        length: width,
        translateToString: () => (gutter + part).padEnd(width, ' '),
      }));
    const term = {cols: width, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => lines[index] || null}}};
      const references = api.terminalWrappedLineReferences(term, 1).filter(ref => ref.type === 'url');
      assert.equal(references.length, 1, `${item.name} is one URL reference`);
      assert.equal(references[0].text, item.expected, `${item.name} keeps every wrapped URL character`);
      for (let row = 1; row <= item.parts.length; row += 1) {
        const part = item.parts[row - 1];
        for (let x = gutter.length + 1; x <= gutter.length + part.length; x += 1) {
          assert.equal(api.terminalReferenceAtPosition(term, {x, y: row})?.text, item.expected, `${item.name} URL character row ${row}, column ${x} is clickable`);
        }
        for (let x = 1; x <= gutter.length; x += 1) {
          assert.equal(api.terminalReferenceAtPosition(term, {x, y: row}), null, `${item.name} gutter row ${row}, column ${x} is not clickable`);
        }
        assert.equal(api.terminalReferenceAtPosition(term, {x: width, y: row}), null, `${item.name} padded tail row ${row} is not clickable`);
      }
    }
  });

  await testAsync('screenshot URL exposes every physical character to xterm and context menus', async () => {
    const api = loadYomux('', ['zephyrus-experiment']);
    const gutter = '     ';
    const parts = [
      'https://huggingface.co/datasets/huggingface/',
      'documentation-images/resolve/main/p-blog/candy.',
      'JPG',
    ];
    const expected = parts.join('');
    const width = 55;
    const lines = parts.map(part => ({
      isWrapped: false,
      length: width,
      translateToString: trimRight => (trimRight ? (gutter + part).padEnd(width, ' ') : gutter + part),
    }));
    const term = {cols: width, rows: 3, yomuxAgentKind: 'opencode', buffer: {active: {viewportY: 0, getLine: index => lines[index] || null}}};

    for (const y of [1, 2, 3]) {
      const references = api.terminalWrappedLineReferences(term, y).filter(ref => ref.type === 'url');
      assert.equal(references.length, 1, `screenshot URL has one reference from physical row ${y}`);
      assert.equal(references[0].text, expected, `screenshot URL is complete from physical row ${y}`);
      assert.equal(references[0].range.segments.length, 3, `screenshot URL has one painted segment per physical row from row ${y}`);
      const providerLinks = await api.terminalReferenceProviderLinks('zephyrus-experiment', term, y);
      assert.equal(providerLinks.length, 1, `xterm provider returns the physical link segment for row ${y}`);
      assert.deepStrictEqual(canonical(providerLinks.map(link => ({text: link.text, range: link.range}))), parts.map((part, index) => ({
        text: expected,
        range: {start: {x: gutter.length + 1, y: index + 1}, end: {x: gutter.length + part.length, y: index + 1}},
      })).filter(item => item.range.start.y === y), `xterm provider retains the complete URL text and exact physical range for row ${y}`);
      assert.deepStrictEqual(canonical(providerLinks.map(link => link.decorations)), [{underline: true, pointerCursor: false}], 'every physical URL row is visibly underlined before hover');
      assert.equal(providerLinks.every(link => typeof link.hover === 'function' && typeof link.leave === 'function'), true, 'the physical URL link has the shared hover/leave decoration callbacks');
    }

    const oneLineTerm = {cols: 120, buffer: {active: {getLine: () => terminalLine(expected, false)}}};
    const oneLineProviderLinks = await api.terminalReferenceProviderLinks('zephyrus-experiment', oneLineTerm, 1);
    assert.equal(oneLineProviderLinks.length, 1, 'a one-line URL remains one xterm link');
    assert.deepStrictEqual(canonical(oneLineProviderLinks[0].range), {start: {x: 1, y: 1}, end: {x: expected.length, y: 1}}, 'a one-line URL keeps its exact range');

    const softWrapParts = ['https://example.test/soft-wrap/', 'continuation/path', 'final.json'];
    const softWrapLines = softWrapParts.map((part, index) => terminalLine(part, index > 0));
    const softWrapTerm = {cols: 120, buffer: {active: {getLine: index => softWrapLines[index] || null}}};
    for (const [index, part] of softWrapParts.entries()) {
      const softWrapProviderLinks = await api.terminalReferenceProviderLinks('zephyrus-experiment', softWrapTerm, index + 1);
      assert.equal(softWrapProviderLinks.length, 1, `a soft-wrapped URL emits one xterm link for physical row ${index + 1}`);
      assert.deepStrictEqual(canonical(softWrapProviderLinks[0].range), {
        start: {x: 1, y: index + 1},
        end: {x: part.length, y: index + 1},
      }, `soft-wrapped URL link ${index + 1} covers only that row's URL characters`);
    }

    const reference = api.terminalWrappedLineReferences(term, 2)[0];
    assert.deepStrictEqual(canonical(reference.range), {
      start: {x: gutter.length + 1, y: 1},
      end: {x: gutter.length + parts[2].length, y: 3},
    }, 'logical range retains the screenshot URL endpoints');
    assert.deepStrictEqual(canonical(reference.range.segments), parts.map((part, index) => ({
      start: {x: gutter.length + 1, y: index + 1},
      end: {x: gutter.length + part.length, y: index + 1},
    })), 'physical segments retain URL columns and exclude the repeated gutter');
    for (let row = 1; row <= parts.length; row += 1) {
      const part = parts[row - 1];
      for (let x = gutter.length + 1; x <= gutter.length + part.length; x += 1) {
        assert.equal(api.terminalReferenceAtPosition(term, {x, y: row})?.text, expected, `screenshot URL character row ${row}, column ${x} is clickable`);
      }
      for (let x = 1; x <= gutter.length; x += 1) {
        assert.equal(api.terminalReferenceAtPosition(term, {x, y: row}), null, `screenshot repeated gutter row ${row}, column ${x} is not clickable`);
      }
      for (let x = gutter.length + part.length + 1; x <= width; x += 1) {
        assert.equal(api.terminalReferenceAtPosition(term, {x, y: row}), null, `screenshot padded tail row ${row}, column ${x} is not clickable`);
      }
    }

    const container = api.testElementForId('terminal-pane-zephyrus-experiment');
    container.className = 'terminal';
    container.rect = {left: 0, top: 0, width: width * 10, height: 60, right: width * 10, bottom: 60};
    api.setTranscriptInfoForTest('zephyrus-experiment', {agents: [{kind: 'opencode', pane_target: '%zephyrus'}]});
    api.setTerminalContextMenuPaneTargetForTest(container, '%zephyrus');
    api.installTerminalContextMenuForTest('zephyrus-experiment', {
      ...term,
      _core: {_renderService: {dimensions: {css: {cell: {width: 10, height: 20}}}}},
      getSelection: () => '',
    }, container);
    const providerContainer = api.testElementForId('terminal-pane-zephyrus-experiment');
    providerContainer.rect = container.rect;
    const providerTerm = {
      ...term,
      _core: {_renderService: {dimensions: {css: {cell: {width: 10, height: 20}}}}},
    };
    const hoveredLinks = await api.terminalReferenceProviderLinks('zephyrus-experiment', providerTerm, 2, providerContainer);
    hoveredLinks[0].hover({}, expected);
    const urlUnderlineLayer = providerContainer.querySelector(':scope > .terminal-url-link-underlines');
    assert.equal(urlUnderlineLayer.children.length, 3, 'hovering one URL row paints one exact underline segment on every physical URL row');
    assert.deepStrictEqual(canonical(Array.from(urlUnderlineLayer.children).map(node => ({left: node.style.left, width: node.style.width}))), [
      {left: '50px', width: `${parts[0].length * 10}px`},
      {left: '50px', width: `${parts[1].length * 10}px`},
      {left: '50px', width: `${parts[2].length * 10}px`},
    ], 'hover underlines preserve each row start and URL-only width');
    hoveredLinks[0].leave({}, expected);
    assert.equal(urlUnderlineLayer.children.length, 0, 'leaving the URL removes every shared physical underline segment');
    const contextmenu = container.listeners.get('contextmenu')[0];
    let prevented = 0;
    const continuationEvent = {
      clientX: (gutter.length + 1) * 10,
      clientY: 30,
      preventDefault() { prevented += 1; },
      stopPropagation() {},
    };
    contextmenu(continuationEvent);
    assert.equal(prevented, 1, 'continuation-row right-click is claimed by the shared URL context-menu owner');
    const menu = api.testElementForId('appOverlayRoot').children.find(child => child.classList?.contains('terminal-context-menu'));
    assert.deepStrictEqual(Array.from(menu.children).map(child => child.textContent).filter(Boolean).slice(0, 2), ['Open URL in a new tab', 'Copy URL'], 'continuation-row context menu exposes full URL actions');
  });

  test('screenshot-shaped unindented padded image URLs stay continuous', () => {
    const api = loadYomux();
    const cases = [
      {
        name: 'URL 1 candy.JPG',
        parts: [
          'https://huggingface.co/datasets/huggingface/',
          'documentation-images/resolve/main/p-blog/candy.',
          'JPG',
        ],
        expected: 'https://huggingface.co/datasets/huggingface/documentation-images/resolve/main/p-blog/candy.JPG',
      },
      {
        name: 'URL 2 Statue of Liberty',
        parts: [
          'https://cdn.britannica.com/61/93061-050-',
          '99147DCE/Statue-of-Liberty-Island-New-York-Bay.',
          'jpg',
        ],
        expected: 'https://cdn.britannica.com/61/93061-050-99147DCE/Statue-of-Liberty-Island-New-York-Bay.jpg',
      },
      {
        name: 'URL 3 RealWorld-04.png',
        parts: [
          'https://qianwen-res.oss-accelerate.aliyuncs.com/',
          'Lark3.5/demo/RealWorld/RealWorld-04.png',
        ],
        expected: 'https://qianwen-res.oss-accelerate.aliyuncs.com/Lark3.5/demo/RealWorld/RealWorld-04.png',
      },
    ];

    for (const item of cases) {
      const width = 55;
      const lines = item.parts.map(part => ({
        isWrapped: false,
        length: width,
        translateToString: () => part.padEnd(width, ' '),
      }));
      const term = {cols: width, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => lines[index] || null}}};
      for (const row of item.parts.map((_, index) => index + 1)) {
        const references = api.terminalWrappedLineReferences(term, row).filter(ref => ref.type === 'url');
        assert.equal(references.length, 1, `${item.name} is one URL reference from row ${row}`);
        assert.equal(references[0].text, item.expected, `${item.name} preserves every URL character from row ${row}`);
        const part = item.parts[row - 1];
        for (let x = 1; x <= part.length; x += 1) {
          assert.equal(api.terminalReferenceAtPosition(term, {x, y: row})?.text, item.expected, `${item.name} URL character row ${row}, column ${x} is clickable`);
        }
        assert.equal(api.terminalReferenceAtPosition(term, {x: width, y: row}), null, `${item.name} padded tail row ${row} is not clickable`);
      }
    }
  });

  test('padded ordinary hanging URLs do not absorb indented prose', () => {
    const api = loadYomux();
    const lines = [
      {isWrapped: false, length: 55, translateToString: () => 'https://example.test/complete'.padEnd(55, ' ')},
      {isWrapped: false, length: 55, translateToString: () => '    next step'.padEnd(55, ' ')},
    ];
    const term = {cols: 55, buffer: {active: {getLine: index => lines[index] || null}}};
    const reference = api.terminalWrappedLineReferences(term, 1).find(ref => ref.type === 'url');
    assert.equal(reference?.text, 'https://example.test/complete', 'the complete URL remains a single visible token');
    assert.equal(reference?.range.end.y, 1, 'physical xterm padding does not license a prose continuation');
    assert.equal(api.terminalWrappedLineReferences(term, 2).length, 0, 'the indented prose row is not promoted into the URL');
  });

  test('OpenCode question status uses the shared attention highlight owner', () => {
    const api = loadYomux('', ['open']);
    const container = api.testElementForId('terminal-pane-open');
    container.className = 'terminal';
    container.rect = {left: 0, top: 0, width: 1200, height: 100, right: 1200, bottom: 100};
    const rows = new TestElement('opencode-question-rows');
    rows.className = 'xterm-rows';
    rows.rect = container.rect;
    const question = 'Which image should I inspect?';
    const visibleRows = [`     ${question}`, '     1. NASA', '     2. Lenna'].map((text, index) => {
      const row = new TestElement(`opencode-question-row-${index}`);
      row.textContent = text;
      row.rect = {left: 0, top: index * 20, width: 1200, height: 20, right: 1200, bottom: (index + 1) * 20};
      rows.appendChild(row);
      return row;
    });
    container.appendChild(rows);
    api.registerTerminalForTest('open', {
      cols: 120,
      rows: 5,
      _core: {_renderService: {dimensions: {css: {cell: {width: 10, height: 20}}}}},
      buffer: {active: {length: visibleRows.length, viewportY: 0, getLine: index => terminalLine(visibleRows[index]?.textContent || '')}},
    });
    api.setTranscriptInfoForTest('open', {agents: [{kind: 'opencode', pane_target: '%open'}], panes: []});
    api.setAutoApproveStateForTest('open', {
      enabled: true,
      screen: {key: 'needs-input', text: question, question_text: question},
      agent_windows: [{kind: 'opencode', pane_target: '%open', window_index: 0, state: 'needs-input', screen_text: question}],
    });
    assert.equal(api.syncTerminalAttentionHighlightForTest('open'), true, 'OpenCode needs-input reaches the shared question highlighter');
    assert.equal(visibleRows[0].classList.contains('terminal-attention-question-row'), true, 'the OpenCode question row receives the shared highlight class');
    const overlay = container.querySelector('.terminal-attention-question-overlay[data-session="open"]');
    assert.equal(overlay.style.left, '50px', 'the shared overlay preserves OpenCode leading gutter columns');
    assert.equal(overlay.style.width, `${question.length * 10}px`, 'the shared overlay covers only the question text');

    api.setAutoApproveStateForTest('open', {
      enabled: true,
      screen: {key: 'blocked', text: 'Permission denied', question_text: question},
      agent_windows: [{kind: 'opencode', pane_target: '%open', window_index: 0, state: 'blocked', screen_text: 'Permission denied', question_text: question}],
    });
    assert.equal(api.syncTerminalAttentionHighlightForTest('open'), false, 'blocked OpenCode permission state does not retain a question overlay');
    assert.equal(visibleRows[0].classList.contains('terminal-attention-question-row'), false, 'blocked OpenCode permission state clears the question row');
    assert.equal(container.querySelector('.terminal-attention-question-overlay[data-session="open"]'), null, 'blocked OpenCode permission state leaves only the blocked marker owner');
  });

  // Some TUIs hard-wrap long URLs as separate, flush-left rows at width-1 to avoid xterm auto-wrap.
  // The shared reference detector still needs to stitch those rows into one URL for the context menu.
  test('terminal link decorations share subtle file underline styling', () => {
    const api = loadYomux();
    const linkProviderSource = fs.readFileSync('static_src/js/yomux/10_core_utils.js', 'utf8');
    const terminalCss = fs.readFileSync('static_src/css/yomux/50_terminal_file_tree.css', 'utf8');
    const runtimeSource = fs.readFileSync('static_src/js/yomux/50_editor_settings_runtime.js', 'utf8');
    const terminalBootSource = fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8');
    const providerStart = linkProviderSource.indexOf('function installTerminalLinkProvider');
    const providerEnd = linkProviderSource.indexOf('function terminalCellDimensions', providerStart);
    const providerSource = linkProviderSource.slice(providerStart, providerEnd);
    const bootstrapSource = fs.readFileSync('static_src/js/yomux/00_bootstrap_state.js', 'utf8');
    assert.ok(/activate: \(\) => \{\}/.test(linkProviderSource), 'xterm link decorations have an explicit no-op left-click handler');
    assert.ok(/decorations: \{underline: true, pointerCursor: false\}/.test(linkProviderSource), 'terminal URL/file references are visibly underlined without showing a left-click pointer affordance');
    assert.ok(linkProviderSource.includes('function installTerminalFileReferenceUnderlines'), 'existing terminal file refs have a persistent underline overlay owner');
    assert.ok(/function terminalFileReferenceViewportSignature\(term(?:, revision = 0)?\)/.test(linkProviderSource), 'terminal file underline scheduling keys cheap viewport state');
    assert.ok(!/terminalFileReferenceTarget\(|resolveTerminalFileReferenceCandidates\(/.test(providerSource), 'terminal underline rendering performs no filesystem resolution');
    assert.ok(/function terminalFileReferenceUnderlineIsActive\(session, container\) \{[\s\S]*document\.visibilityState !== 'hidden'[\s\S]*itemIsActivePaneTab\(session\)[\s\S]*terminalIsVisible\(session, container\)/.test(linkProviderSource), 'terminal file underlines require the active pane tab, shown xterm, and visible browser document');
    assert.ok(/const terminalFileReferenceTargetCache = new Map\(\);[\s\S]*const fileExplorerMemoryCacheLimit = 512;/.test(bootstrapSource), 'terminal file targets reuse the shared bounded frontend cache limit');
    assert.ok(/terminalFileReferenceTargetCache\.has\(cacheKey\)[\s\S]*setLimitedMapEntry\(terminalFileReferenceTargetCache, cacheKey, cached, fileExplorerMemoryCacheLimit\)/.test(linkProviderSource), 'terminal file target cache hits refresh LRU recency through the shared helper');
    assert.ok(/const scheduleCachedRender = \(\) => \{[\s\S]*if \(renderFrame\) return;[\s\S]*requestAnimationFrame/.test(linkProviderSource), 'terminal file underline cached repaint is coalesced through one frame');
    assert.ok(/const contentChanged = scheduleOptions\.contentChanged === true;[\s\S]*if \(contentChanged\) contentRevision \+= 1;[\s\S]*scheduleCachedRender\(\);/.test(linkProviderSource), 'parsed terminal output owns content revisions while redraws reuse discovery');
    assert.equal(/const schedule = \(scheduleOptions = \{\}\) => \{[\s\S]{0,500}renderCached\(\);[\s\S]{0,200}setTimeout/.test(linkProviderSource), false, 'terminal output does not synchronously repaint underlines or start a timer');
    assert.equal(providerSource.includes('window.open'), false, 'xterm link provider must not open browser tabs from left-click activation');
    assert.ok(/function applyTerminalContainerTheme\(container[\s\S]*dataset\.terminalTheme = resolvedTerminalThemeMode\(terminalThemeMode, mode\)[\s\S]*style\.background = theme\.background/.test(runtimeSource), 'terminal containers carry the resolved terminal theme used by xterm link underline colors');
    assert.ok(/applyTerminalContainerTheme\(container, displayTheme\)/.test(terminalBootSource), 'new terminal containers get the same display theme marker as live theme updates');
    assert.ok(/installTerminalFileReferenceUnderlines\(session, term, container\)/.test(terminalBootSource), 'new terminal containers install persistent existing-file underline overlays');
    assert.ok(/\.terminal\s*\{[\s\S]*--terminal-file-link-underline:\s*rgb\(125 211 252 \/ 0\.50\)[\s\S]*--terminal-file-link-underline-hover:\s*rgb\(125 211 252 \/ 0\.60\)/.test(terminalCss), 'dark terminal existing-file underlines stay visible on dark backgrounds');
    assert.ok(/\.terminal\[data-terminal-theme="light"\]\s*\{[\s\S]*--terminal-file-link-underline:\s*rgb\(3 105 161 \/ 0\.48\)[\s\S]*--terminal-file-link-underline-hover:\s*rgb\(3 105 161 \/ 0\.58\)/.test(terminalCss), 'light terminal existing-file underlines stay visible on white backgrounds');
    assert.ok(/\.terminal-file-link-underlines\s*\{[\s\S]*z-index:\s*var\(--z-terminal-overlay-low\)[\s\S]*pointer-events:\s*none/.test(terminalCss), 'persistent terminal file underlines render above xterm without stealing hover or selection');
    assert.ok(/const coordinateParent = container\.querySelector\?\.\('\.xterm-screen'\) \|\| container;[\s\S]*coordinateParent\.appendChild\(layer\)/.test(linkProviderSource), 'URL underline overlays share the xterm screen coordinate system');
    assert.ok(/\.terminal-file-link-underline\s*\{[\s\S]*border-bottom:\s*1px solid var\(--terminal-file-link-underline\)/.test(terminalCss), 'persistent terminal file underlines are a one-pixel cue');
    assert.ok(/\.terminal-file-link-underline--hover\s*\{[\s\S]*border-bottom-color:\s*var\(--terminal-file-link-underline-hover\)[\s\S]*border-bottom-width:\s*1px/.test(terminalCss), 'hovered resolved terminal file refs keep a subtle underline overlay');
    assert.ok(/\.terminal \.xterm-rows span\[style\*="text-decoration: underline"\],[\s\S]*span\[style\*="text-decoration-line: underline"\]\s*\{[\s\S]*text-decoration-color:\s*currentColor !important[\s\S]*text-decoration-thickness:\s*1px !important[\s\S]*text-underline-offset:\s*2px !important/.test(terminalCss), 'xterm hover-underlined URL/file spans use the hovered text color and a subtle underline');
    const first = 'https://claude.com/cai/oauth/authorize?client_id=abc123&scope=org%3Acreate_a';
    const continuations = [
      'pi_key+user%3Aprofile+user%3Ainference&redirect_uri=http%3A%2F%2FlocalhostABCDEF',
      '%3A54545%2Fcallback&code_challenge=GSappE0',
    ];
    const full = `${first}${continuations.join('')}`;
    for (const cols of [first.length, first.length + 1]) {
      const lines = [
        terminalLine(first, false),
        terminalLine(continuations[0], false),
        terminalLine(continuations[1], false),
        terminalLine('$ ', false),
      ];
      const term = {cols, buffer: {active: {getLine: index => lines[index] || null}}};
      for (const y of [1, 2, 3]) {
        const links = api.terminalWrappedLineLinks(term, y);
        assert.equal(links.length, 1, `zero-indent width ${cols} row ${y} resolves one stitched URL`);
        assert.equal(links[0].text, full, `zero-indent width ${cols} row ${y} returns the full URL; got ${links[0].text}`);
        assert.deepStrictEqual(canonical(links[0].range), {
          start: {x: 1, y: 1},
          end: {x: continuations[1].length, y: 3},
        }, `zero-indent width ${cols} row ${y} underlines the full 3-row URL`);
      }
      assert.equal(api.terminalWrappedLineLinks(term, 4).length, 0, `zero-indent width ${cols} stops before the prompt row`);
    }
  });

  test('Codex word-wrapped file links retain the full path from every painted row', () => {
    const api = loadYomux();
    const path = '/tmp/ssc-resident-cintas-schedule-2026-10-26.md';
    const examples = [
      ['• Updated the resident notice (/tmp/ssc-resident-', '  cintas-schedule-2026-10-26.md) to require all units', '  to be available for access because of the random', '  sampling of 64 heads.'],
      ['• Updated the notice (/tmp/ssc-resident-cintas-', '  schedule-2026-10-26.md): Wednesday A+B, Thursday C+D,', '  Friday makeup. All units must provide access on their', '  building’s scheduled day.'],
      ['• Created (/tmp/ssc-resident-', '  cintas-schedule-2026-', '  10-26.md). More prose follows.'],
      ['See /tmp/ssc-resident-cintas-schedule-2026-10-26.m', '  d) prose'],
      ['See /tmp/ssc-resident-', '  cintas-schedule-2026-10-26.md:27) prose'],
    ];
    for (const rows of examples) {
      const lines = rows.map(text => terminalLine(text, false));
      for (const cols of [55, 80, 120]) {
        const term = {cols, rows: rows.length, yomuxAgentKind: 'codex', buffer: {active: {viewportY: 0, getLine: index => lines[index] || null}}};
        const lastPathRow = rows.findIndex((row, index) => index > 0 && /[.)]/.test(row)) + 1;
        for (let y = 1; y <= lastPathRow; y += 1) {
          const refs = api.terminalWrappedLineReferences(term, y).filter(ref => ref.type === 'file');
          assert.deepStrictEqual(canonical(refs.map(ref => ref.path)), [path], `width ${cols}, row ${y} resolves the complete reported path`);
          const segment = refs[0].range.segments.find(segment => segment.start.y === y);
          for (const x of [segment.start.x, segment.end.x]) {
            assert.equal(api.terminalReferenceAtPosition(term, {x, y})?.path, path, 'both ends of each painted segment target the complete file');
          }
        }
        assert.equal(api.terminalReferenceAtPosition(term, {x: 1, y: 2}), null, 'continuation indentation is outside the link');
        const lastSegment = api.terminalWrappedLineReferences(term, lastPathRow).find(ref => ref.path === path).range.segments.at(-1);
        assert.equal(api.terminalReferenceAtPosition(term, {x: lastSegment.end.x + 2, y: lastPathRow}), null, 'following prose is outside the link');
      }
    }
  });

  test('Codex file-link continuation stops at blank rows, complete filenames, and unrelated prose', () => {
    const api = loadYomux();
    for (const rows of [
      ['See /tmp/notice-', '', '  next.md'],
      ['See /tmp/notice.md', '  next.md'],
      ['See /tmp/notice-', '  ordinary prose follows.'],
      ['See /tmp/notice-)', '  next.md'],
      ['See /tmp/notice-', '  /tmp/next.md'],
      ['See /tmp/options.js', '  next.md'],
      ['See /tmp/style.c', '  notes.md'],
    ]) {
      const lines = rows.map(text => terminalLine(text, false));
      for (const cols of [80, rows[0].length]) {
        const term = {cols, rows: rows.length, yomuxAgentKind: 'codex', buffer: {active: {viewportY: 0, getLine: index => lines[index] || null}}};
        const ref = api.terminalWrappedLineReferences(term, 1).find(ref => ref.type === 'file');
        const expected = rows[0].slice(4).replace(/\)$/, '');
        // A token clipped at the right edge can remain unlinked until its end is known.
        if (cols === 80) assert.equal(ref?.path, expected, JSON.stringify(rows));
        if (ref) {
          assert.equal(ref.path, expected, 'an independent next row never becomes part of the path');
          assert.equal(ref.range.end.y, 1, 'the link stops on its own row');
        }
        assert.equal(api.terminalWrappedLineReferences(term, 2).some(candidate => candidate.type === 'file'
          && candidate.path.startsWith(expected)), false, 'an unrelated row never targets the previous path');
      }
    }
  });

  test('file paths survive every terminal soft-wrap and clipped basename split', () => {
    const api = loadYomux();
    const paths = ['/tmp/ssc-resident-cintas-schedule-2026-10-26.md', '/tmp/options.json', '/tmp/style.css', '/tmp/App.tsx'];
    for (const path of paths) {
      for (let split = path.lastIndexOf('/') + 2; split < path.length; split += 1) {
        for (const soft of [false, true]) {
          const prefix = `See ${path.slice(0, split)}`;
          const lines = [terminalLine(prefix, false), terminalLine(`${soft ? '' : '  '}${path.slice(split)}) prose`, soft)];
          const term = {cols: prefix.length, rows: lines.length, yomuxAgentKind: 'codex', buffer: {active: {viewportY: 0, getLine: index => lines[index] || null}}};
          for (const y of [1, 2]) assert.equal(api.terminalWrappedLineReferences(term, y).find(ref => ref.type === 'file')?.path, path, `${path}, split ${split}, soft ${soft}, row ${y}`);
        }
      }
    }
    const path = paths[0];
    for (const rows of [
      [['See /tmp/ssc-', false], ['resident-', true], ['  cintas-schedule-2026-10-26.md) prose', false]],
      [['See /tmp/ssc-', false], ['  resident-cintas-', false], ['schedule-', true], ['  2026-10-26.md) prose', false]],
    ]) {
      const lines = rows.map(([text, wrapped]) => terminalLine(text, wrapped));
      const term = {cols: 80, rows: lines.length, yomuxAgentKind: 'codex', buffer: {active: {viewportY: 0, getLine: index => lines[index] || null}}};
      for (let y = 1; y <= rows.length; y += 1) assert.equal(api.terminalWrappedLineReferences(term, y).find(ref => ref.type === 'file')?.path, path, `mixed wrap row ${y}`);
    }
  });

  test('terminal file references resolve against the active cwd', () => {
    const api = loadYomux();
    api.setTranscriptInfoForTest('1', {selected_pane: {current_path: '/home/test/yolomux.dev3'}});
    const lines = [
      terminalLine('• Documented it in tests/TERMINAL_INVENTORY.md:123'),
      terminalLine('Open https://example.com/guide here'),
    ];
    const term = {cols: 80, rows: 10, buffer: {active: {viewportY: 0, getLine: index => lines[index] || null}}};
    const refs = api.terminalWrappedLineReferences(term, 1);
    const fileRef = refs.find(ref => ref.type === 'file');
    assert.deepStrictEqual(canonical({
      text: fileRef?.text,
      path: fileRef?.path,
      line: fileRef?.line,
      range: fileRef?.range,
    }), {
      text: 'tests/TERMINAL_INVENTORY.md:123',
      path: 'tests/TERMINAL_INVENTORY.md',
      line: 123,
      range: {start: {x: 20, y: 1}, end: {x: 50, y: 1}},
    }, 'terminal output detects relative file:line references as context-menu references');
    assert.equal(api.terminalFileReferenceAbsolutePath('1', fileRef), '/home/test/yolomux.dev3/tests/TERMINAL_INVENTORY.md', 'relative terminal file refs resolve against the active pane cwd');
    assert.equal(api.terminalWrappedLineLinks(term, 1).some(ref => ref.type === 'file'), true, 'file references are visually marked for right-click open/copy actions');
    assert.equal(api.terminalReferenceAtPosition(term, {x: 32, y: 1})?.text, 'tests/TERMINAL_INVENTORY.md:123', 'right-click hit-testing finds the file ref under the cursor');
    const passDownText = 'PASS-DOWN.editor-save-conflict-journal.md';
    const passDownTerm = {cols: 80, rows: 10, buffer: {active: {viewportY: 0, getLine: index => index === 0 ? terminalLine(passDownText) : null}}};
    const passDownRef = api.terminalWrappedLineReferences(passDownTerm, 1).find(ref => ref.type === 'file');
    assert.deepStrictEqual(canonical({text: passDownRef?.text, range: passDownRef?.range}), {
      text: passDownText,
      range: {start: {x: 1, y: 1}, end: {x: passDownText.length, y: 1}},
    }, 'the pass-down filename underline covers its full rendered range, including the prefix');
    const urlRef = api.terminalReferenceAtPosition(term, {x: 8, y: 2});
    assert.equal(urlRef.type, 'url', 'right-click hit-testing still finds URLs');
    assert.equal(urlRef.href, 'https://example.com/guide');
    assert.equal(typeof urlRef.activate, 'undefined', 'URL references have no left-click activation handler');

    const larkLines = [
      terminalLine('protocols/openai/chat_completions/lark3_coder_v2.rs'),
      terminalLine('- Streaming - preprocessor.rs:1972'),
    ];
    const larkTerm = {cols: 100, rows: 10, buffer: {active: {viewportY: 0, getLine: index => larkLines[index] || null}}};
    const larkRef = api.terminalWrappedLineReferences(larkTerm, 1).find(ref => ref.type === 'file');
    assert.equal(larkRef?.path, 'protocols/openai/chat_completions/lark3_coder_v2.rs', 'terminal output detects lark-style repo-relative Rust paths');
    api.setTranscriptInfoForTest('1', {selected_pane: {current_path: '/home/test/vortex4/lib/llm/src'}});
    assert.equal(api.terminalFileReferenceAbsolutePath('1', larkRef), '/home/test/vortex4/lib/llm/src/protocols/openai/chat_completions/lark3_coder_v2.rs', 'lark-style paths resolve against the live terminal cwd');
    const basenameRef = api.terminalWrappedLineReferences(larkTerm, 2).find(ref => ref.type === 'file');
    assert.deepStrictEqual(canonical({path: basenameRef?.path, line: basenameRef?.line}), {path: 'preprocessor.rs', line: 1972}, 'terminal output detects basename.rs:line references in prose');

    const sentenceLines = [terminalLine('Drafted the email in /tmp/ron-240v.md. It is ready.')];
    const sentenceTerm = {cols: 100, rows: 10, buffer: {active: {viewportY: 0, getLine: index => sentenceLines[index] || null}}};
    const sentenceRef = api.terminalWrappedLineReferences(sentenceTerm, 1).find(ref => ref.type === 'file');
    assert.deepStrictEqual(canonical({path: sentenceRef?.path, text: sentenceRef?.text}), {
      path: '/tmp/ron-240v.md',
      text: '/tmp/ron-240v.md',
    }, 'sentence-ending periods are not included in terminal file references');

    const container = api.testElementForId('terminal-pane-1');
    container.rect = {left: 0, top: 0, width: 800, height: 200, right: 800, bottom: 200};
    term._core = {_renderService: {dimensions: {css: {cell: {width: 10, height: 20}}}}};
    assert.deepStrictEqual(canonical(api.terminalPositionFromClientPoint(term, container, 315, 10)), {x: 32, y: 1}, 'client point maps to the terminal cell used by context-menu hit-testing');
  });

  test('terminal discovery work is independent of historical row count', () => {
    const api = loadYomux();
    for (const kind of ['codex', 'opencode', 'claude']) {
      for (const text of ['    ordinary-indented-token', 'ordinary-token', '│ ordinary-token', '    file.js https://example.com/ok']) {
        const counts = [];
        for (const history of [5000, 50000]) {
          let reads = 0;
          let translations = 0;
          const term = {cols: 80, rows: 24, yomuxAgentKind: kind, buffer: {active: {
            viewportY: history,
            getLine(index) {
              reads += 1;
              return index >= 0 && index < history + 24 ? {
                isWrapped: false, length: 80,
                translateToString() { translations += 1; return text; },
              } : null;
            },
          }}};
          const container = new TestElement('terminal-scanner');
          const controller = api.installTerminalFileReferenceUnderlines('1', term, container, {isActive: () => true});
          reads = 0;
          translations = 0;
          controller.refresh();
          counts.push({reads, translations});
          controller.dispose();
          assert.ok(reads <= 120, `${kind} ${text}: ${reads} reads for a 24-row viewport`);
          assert.ok(translations <= 24 + api.terminalWrappedUrlMaxRows + 2, `${kind} ${text}: only visible rows plus one bounded continuation window are translated (${translations})`);
        }
        assert.deepStrictEqual(counts[0], counts[1], `${kind} ${text}: 10x history costs the same`);
      }
    }
  });

  test('terminal continuation cap preserves complete links and rejects fragments beyond its bound', () => {
    const api = loadYomux();
    const limit = api.terminalWrappedUrlMaxRows;
    for (const layout of ['repeated', 'quote', 'zero', 'hanging', 'soft']) {
      for (const count of [7, 8, 9, limit - 1, limit, limit + 1]) {
        const parts = ['https://example.com/', ...Array(count - 2).fill('part/'), 'end.html'];
        const prefix = layout === 'quote' ? '│ ' : layout === 'repeated' ? '  ' : layout === 'hanging' ? '    ' : '';
        const lines = parts.map((part, index) => terminalLine(prefix + part, layout === 'soft' && index > 0));
        lines.push(terminalLine(''));
        const term = {cols: layout === 'zero' ? parts[0].length : 80, yomuxAgentKind: 'opencode', buffer: {active: {getLine: index => lines[index] || null}}};
        for (let row = 1; row <= count; row += 1) {
          const refs = api.terminalWrappedLineReferences(term, row).filter(ref => ref.type === 'url');
          assert.equal(refs.length, count > limit ? 0 : 1, `${layout} ${count} rows, queried row ${row}`);
          if (refs.length) assert.equal(refs[0].text, parts.join(''), `${layout} full token from row ${row}`);
        }
      }
    }
    const lines = [terminalLine('https://ok.test/a file.js https://long.test/'), ...Array.from({length: limit}, () => terminalLine('part/', true))];
    const refs = api.terminalWrappedLineReferences({cols: 80, buffer: {active: {getLine: index => lines[index] || null}}}, 1);
    assert.deepStrictEqual(Array.from(refs, ref => ref.text), ['https://ok.test/a', 'file.js'], 'independently complete references survive an incomplete tail');

    const headBoundaryLines = [
      terminalLine('https://example.com/', false),
      ...Array.from({length: limit - 1}, () => terminalLine('part/', true)),
      terminalLine('(src/file.js),https://separate.test/path', true),
    ];
    const headBoundaryTerm = {cols: 80, buffer: {active: {getLine: index => headBoundaryLines[index] || null}}};
    for (let row = 2; row <= limit + 1; row += 1) {
      const parenthesizedFile = api.terminalWrappedLineReferences(headBoundaryTerm, row).filter(ref => ref.type === 'file');
      assert.deepStrictEqual(Array.from(parenthesizedFile, ref => ref.text), ['src/file.js'], `a lexer-delimited file reference survives an incomplete wrapped head from row ${row}`);
      const separateUrl = api.terminalWrappedLineReferences(headBoundaryTerm, row).filter(ref => ref.type === 'url');
      assert.deepStrictEqual(Array.from(separateUrl, ref => ref.text), ['https://separate.test/path'], `a lexer-delimited URL survives an incomplete wrapped head from row ${row}`);
    }

    const embeddedHeadBoundaryLines = [
      terminalLine('https://example.com/', false),
      ...Array.from({length: limit - 1}, () => terminalLine('part/', true)),
      terminalLine('prefixhttps://embedded.test/path', true),
    ];
    const embeddedHeadBoundaryTerm = {cols: 80, buffer: {active: {getLine: index => embeddedHeadBoundaryLines[index] || null}}};
    for (let row = 2; row <= limit + 1; row += 1) {
      const embeddedUrl = api.terminalWrappedLineReferences(embeddedHeadBoundaryTerm, row).filter(ref => ref.type === 'url');
      assert.deepStrictEqual(Array.from(embeddedUrl, ref => ref.text), [], `an embedded scheme in a truncated token is suppressed from row ${row}`);
    }

    const hangingFileSuffixLines = [
      terminalLine('https://example.com/', false),
      ...Array.from({length: limit - 1}, () => terminalLine('    part/', false)),
      terminalLine('    assets/module.js', false),
    ];
    const hangingFileSuffixTerm = {cols: 80, yomuxAgentKind: 'claude', buffer: {active: {getLine: index => hangingFileSuffixLines[index] || null}}};
    const hangingFileSuffixRefs = api.terminalWrappedLineReferences(hangingFileSuffixTerm, limit + 1);
    assert.deepStrictEqual(Array.from(hangingFileSuffixRefs, ref => ref.text), [], 'an incomplete hanging-indent URL cannot expose its final file-looking suffix');

    const spaceBoundaryLines = [
      terminalLine('https://example.com/', false),
      ...Array.from({length: limit - 2}, () => terminalLine('part/', true)),
      terminalLine('ordinary ', true),
      terminalLine('https://space-boundary.test/path', true),
    ];
    const spaceBoundaryTerm = {cols: 80, buffer: {active: {getLine: index => spaceBoundaryLines[index] || null}}};
    for (let row = 2; row <= limit + 1; row += 1) {
      const separateUrl = api.terminalWrappedLineReferences(spaceBoundaryTerm, row).filter(ref => ref.type === 'url');
      assert.deepStrictEqual(Array.from(separateUrl, ref => ref.text), ['https://space-boundary.test/path'], `a trailing physical-row space remains a separator from row ${row}`);
    }

    const tailBoundaryLines = [
      terminalLine('prefix/', false),
      ...Array.from({length: limit - 2}, () => terminalLine('part/', true)),
      terminalLine('https://ok.test/path) tail', true),
      terminalLine('continued', true),
    ];
    const tailBoundaryTerm = {cols: 80, buffer: {active: {getLine: index => tailBoundaryLines[index] || null}}};
    for (let row = 1; row <= limit; row += 1) {
      const punctuatedUrl = api.terminalWrappedLineReferences(tailBoundaryTerm, row).filter(ref => ref.type === 'url');
      assert.deepStrictEqual(Array.from(punctuatedUrl, ref => ref.text), ['https://ok.test/path'], `a URL trimmed at unmatched closing punctuation survives an incomplete wrapped tail from row ${row}`);
    }
  });

  await testAsync('terminal redraw bursts do no scheduling scans and share one discovery with consumers', async () => {
    const frames = new Map();
    let frameId = 0;
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {
      requestAnimationFrame(callback) { frames.set(++frameId, callback); return frameId; },
      cancelAnimationFrame(id) { frames.delete(id); },
    });
    // Boot work is separate from the controller's frame ownership.
    frames.clear();
    const events = {};
    let reads = 0;
    let shown = true;
    let visibilityReads = 0;
    const source = {viewportY: 5000, getLine(index) {
      reads += 1;
      return index >= 0 && index < 5024 ? terminalLine('    file.js https://example.com/ok') : null;
    }};
    const term = {cols: 80, rows: 24, yomuxAgentKind: 'codex', buffer: {active: source, onBufferChange(callback) {
      events.buffer = callback; return {dispose() { delete events.buffer; }};
    }}};
    for (const name of ['onScroll', 'onResize', 'onRender', 'onWriteParsed']) {
      term[name] = callback => { events[name] = callback; return {dispose() { delete events[name]; }}; };
    }
    const container = new TestElement('terminal-scanner');
    const controller = api.installTerminalFileReferenceUnderlines('1', term, container, {isActive: () => { visibilityReads += 1; return shown; }});
    term.refresh = () => {};
    term.resize = (cols, rows) => { term.cols = cols; term.rows = rows; };
    const item = api.registerTerminalForTest('1', term);
    item.container.classList.add('active');
    item.container.clientWidth = 720;
    item.container.clientHeight = 480;
    item.fileUnderlineController = controller;
    const flush = () => { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback()); };
    for (let index = 0; index < 20; index += 1) {
      events.onRender(); events.onWriteParsed(); events.onResize(); events.onScroll();
    }
    assert.equal(reads, 0, 'install and scheduling never read buffer rows');
    assert.equal(visibilityReads, 0, 'output bursts do not force dimensional visibility checks before paint');
    assert.equal(frames.size, 1, 'redraw burst owns one animation frame');
    flush();
    assert.equal(visibilityReads, 1, 'the owned paint checks visibility once for the entire burst');
    const firstPassReads = reads;
    assert.ok(firstPassReads > 0 && firstPassReads < 150, 'one bounded viewport pass');
    assert.equal(api.terminalReferenceAtPosition(term, {x: 5, y: 5001})?.text, 'file.js');
    assert.ok((await api.terminalReferenceProviderLinks('1', term, 5001)).length > 0);
    assert.equal(reads, firstPassReads, 'hover/context-menu and provider reuse current discovery');
    controller.schedule(); flush();
    assert.equal(reads, firstPassReads, 'unchanged schedule reuses discovery');
    const invalidate = action => {
      const before = reads;
      action();
      assert.equal(reads, before, 'invalidation itself performs zero reads');
      assert.equal(frames.size, 1);
      flush();
      assert.ok(reads > before, 'invalidation discovers fresh references');
      assert.ok(reads - before < 150, 'one bounded discovery after invalidation');
    };
    invalidate(() => events.onWriteParsed());
    const beforeRedraw = reads;
    for (let redraw = 0; redraw < 5; redraw += 1) { events.onRender(); flush(); }
    assert.equal(reads, beforeRedraw, 'unchanged xterm redraws preserve reference discovery');
    invalidate(() => { source.viewportY += 1; events.onScroll(); });
    invalidate(() => { term.cols += 1; term.rows -= 1; events.onResize(); });
    invalidate(() => { term.buffer.active = {...source}; events.buffer(); });
    invalidate(() => { term.yomuxAgentKind = 'opencode'; controller.schedule(); });
    shown = false; controller.schedule();
    flush();
    assert.equal(frames.size, 0);
    const hiddenReferenceReads = reads;
    for (let redraw = 0; redraw < 5; redraw += 1) { events.onWriteParsed(); flush(); }
    assert.equal(reads, hiddenReferenceReads, 'hidden redraws with known references clear without rescanning terminal rows');
    shown = true;
    const beforeActivation = reads;
    const beforeActivationFrames = frames.size;
    api.activateTerminalDetailTabForTest('1', 'terminal');
    assert.equal(reads, beforeActivation, 'terminal tab activation schedules without scanning');
    assert.ok(frames.size > beforeActivationFrames, 'terminal reactivation schedules a repaint frame');
    flush();
    for (let frame = 0; frame < 5 && frames.size; frame += 1) flush();
    assert.ok(reads > beforeActivation, 'terminal reactivation discovers fresh references');
    assert.equal(frames.size, 0, 'activation-owned layout frames settle before disposal is tested');
    controller.schedule({reason: 'output'});
    const beforeDispose = reads;
    controller.dispose();
    assert.equal(frames.size, 0, 'dispose cancels the pending frame');
    assert.equal(Object.keys(events).length, 0, 'dispose releases event subscriptions');
    controller.schedule({reason: 'output'}); controller.refresh(); flush();
    assert.equal(reads, beforeDispose, 'disposed controller cannot discover');

    const emptyEvents = {};
    let emptyReads = 0;
    let emptyShown = false;
    const emptyTerm = {
      cols: 80, rows: 24, buffer: {active: {getLine() { emptyReads += 1; return null; }}},
      onWriteParsed(callback) { emptyEvents.onWriteParsed = callback; return {dispose() { delete emptyEvents.onWriteParsed; }}; },
    };
    const emptyController = api.installTerminalFileReferenceUnderlines('1', emptyTerm, new TestElement('empty-terminal-scanner'), {isActive: () => emptyShown});
    for (let redraw = 0; redraw < 5; redraw += 1) { emptyEvents.onWriteParsed(); flush(); }
    assert.equal(emptyReads, 0, 'hidden redraws skip row discovery even before file references exist');
    emptyShown = true;
    emptyController.schedule(); flush();
    assert.ok(emptyReads > 0, 'activation performs the deferred empty-buffer discovery');
    emptyController.dispose();
  });

  await testAsync('terminal underlines mark syntactic file references without resolving them', async () => {
    const api = loadYomux();
    const line = 'Open static_src/js/yomux/00_bootstrap_state.js:283 and missing.js:9';
    const lines = [terminalLine(line)];
    const term = {
      cols: 100,
      rows: 3,
      buffer: {active: {viewportY: 0, getLine: index => lines[index] || null}},
      _core: {_renderService: {dimensions: {css: {cell: {width: 10, height: 20}}}}},
    };
    const container = new TestElement('terminal-pane-1');
    container.className = 'terminal';
    container.rect = {left: 0, top: 0, width: 1000, height: 60, right: 1000, bottom: 60};
    const rows = new TestElement('terminal-rows');
    rows.className = 'xterm-rows';
    rows.rect = {left: 0, top: 0, width: 1000, height: 60, right: 1000, bottom: 60};
    container.appendChild(rows);

    let scannerActive = true;
    let visibilityReads = 0;
    const controller = api.installTerminalFileReferenceUnderlines('1', term, container, {
      isActive: () => { visibilityReads += 1; return scannerActive; },
    });
    const count = await controller.refresh();
    const layer = container.querySelector(':scope > .terminal-file-link-underlines');
    assert.equal(count, 2, 'all syntactic terminal file references get a persistent underline');
    assert.equal(layer.children.length, 2, 'syntactic underline rendering does not probe file existence');
    assert.equal(layer.children[0].dataset.path, 'static_src/js/yomux/00_bootstrap_state.js');
    assert.equal(layer.children[0].dataset.text, 'static_src/js/yomux/00_bootstrap_state.js:283');
    assert.ok(layer.children[0].dataset.referenceKey.includes('static_src/js/yomux/00_bootstrap_state.js'), 'overlay segment records a stable file-reference hover key');
    assert.equal(layer.children[0].style.left, '50px', 'underline starts at the path column');
    assert.equal(layer.children[0].style.top, '18px', 'underline sits near the row baseline');
    assert.equal(layer.children[0].style.width, '450px', 'underline width covers the path plus line number');
    container.listeners.get('mousemove')[0]({clientX: 55, clientY: 10});
    assert.equal(layer.children[0].classList.contains('terminal-file-link-underline--hover'), true, 'hovering a resolved file reference marks its subtle underline overlay');
    container.listeners.get('mousemove')[0]({clientX: 930, clientY: 10});
    assert.equal(layer.children[0].classList.contains('terminal-file-link-underline--hover'), false, 'moving away from the resolved file reference restores the subtle underline');
    container.listeners.get('mouseleave')[0]();
    assert.equal(layer.children[0].classList.contains('terminal-file-link-underline--hover'), false, 'leaving the terminal clears the file underline hover state');
    scannerActive = false;
    controller.schedule({reason: 'output'});
    assert.equal(layer.children.length, 0, 'an inactive terminal clears its persistent file underlines');
    assert.equal(await controller.refresh(), 0, 'an inactive terminal skips explicit passive refresh work');
    assert.equal(layer.children.length, 0, 'an inactive terminal performs no underline work');
    scannerActive = true;
    assert.equal(await controller.refresh(), 2, 'reactivating the shown terminal redraws syntactic references');
    controller.schedule({reason: 'output'});
    assert.equal(layer.children.length, 2, 'terminal writes immediately repaint visible syntactic references without resolving them');
    term.buffer.active.viewportY = 10;
    controller.schedule({reason: 'scroll', viewportChanged: true});
    assert.equal(layer.children.length, 0, 'underlines clear when the resolved file reference scrolls out of the visible viewport');
    term.buffer.active.viewportY = 0;
    controller.schedule({reason: 'scroll', viewportChanged: true});
    assert.equal(layer.children.length, 2, 'scrolling a syntactic file reference back into view redraws without resolving it');
    lines[0] = terminalLine('No file references here');
    const beforeEmptyVisibilityReads = visibilityReads;
    container.getBoundingClientRect = () => assert.fail('an empty underline repaint must not force layout');
    controller.schedule({reason: 'output', contentChanged: true});
    assert.equal(layer.children.length, 0, 'same-viewport terminal output clears stale underline segments on the coalesced cached repaint');
    assert.equal(await controller.refresh(), 0, 'a refresh with no syntactic references clears the overlay');
    assert.ok(visibilityReads > beforeEmptyVisibilityReads, 'empty redraws check shown state before resolving references');
    controller.dispose();
    assert.equal(container.listeners.get('mousemove').length, 0, 'terminal file underline hover listener is removed on dispose');
    assert.equal(container.listeners.get('mouseleave').length, 0, 'terminal file underline leave listener is removed on dispose');
    assert.equal(container.querySelector(':scope > .terminal-file-link-underlines'), null, 'underline overlay is removed on dispose');
  });

  test('passive terminal file resolution requires the active shown xterm', () => {
    const api = loadYomux('', ['1', '2']);
    const container = api.testElementForId('terminal-pane-1');
    container.classList.add('active');
    container.clientWidth = 800;
    container.clientHeight = 400;
    const slots = api.emptyLayoutSlots();
    slots.left = api.paneStateWithTabs(['1', '2'], '1');
    api.setLayoutSlotsForTest(slots);
    api.setDocumentVisibilityForTest('visible');
    assert.equal(api.terminalFileReferenceUnderlineIsActiveForTest('1', container), true, 'the active shown xterm can run passive file resolution');

    slots.left = api.paneStateWithTabs(['1', '2'], '2');
    api.setLayoutSlotsForTest(slots);
    assert.equal(api.terminalFileReferenceUnderlineIsActiveForTest('1', container), false, 'a background pane tab cannot run passive file resolution');

    slots.left = api.paneStateWithTabs(['1', '2'], '1');
    api.setLayoutSlotsForTest(slots);
    container.classList.remove('active');
    assert.equal(api.terminalFileReferenceUnderlineIsActiveForTest('1', container), false, 'a non-terminal sub-tab cannot run passive file resolution');

    container.classList.add('active');
    api.setDocumentVisibilityForTest('hidden');
    assert.equal(api.terminalFileReferenceUnderlineIsActiveForTest('1', container), false, 'a background browser tab cannot run passive file resolution');

    api.setDocumentVisibilityForTest('visible');
    container.clientWidth = 0;
    assert.equal(api.terminalFileReferenceUnderlineIsActiveForTest('1', container), false, 'a hidden zero-width xterm cannot run passive file resolution');
  });

  test('terminal URL continuation rejects fresh and unrelated rows', () => {
    const api = loadYomux();
    const first = 'https://example.com/first';
    const second = 'https://example.com/second';
    const lines = [
      terminalLine(first, false),
      terminalLine(second, false),
    ];
    const term = {cols: first.length + 1, buffer: {active: {getLine: index => lines[index] || null}}};
    const row1 = api.terminalWrappedLineLinks(term, 1);
    const row2 = api.terminalWrappedLineLinks(term, 2);
    assert.equal(row1.length, 1, 'fresh-next-url row 1 has one link');
    assert.equal(row1[0].text, first, 'fresh-next-url row 1 stays separate');
    assert.equal(row1[0].range.end.y, 1, 'fresh-next-url row 1 underline does not continue');
    assert.equal(row2.length, 1, 'fresh-next-url row 2 has one link');
    assert.equal(row2[0].text, second, 'fresh-next-url row 2 stays separate');
    assert.equal(row2[0].range.start.y, 2, 'fresh-next-url row 2 starts on row 2');
  });

  test('attention prompt question highlights the visible terminal row', () => {
    const api = loadYomux('', ['1']);
    api.setTranscriptInfoForTest('1', {agents: [{kind: 'claude'}], panes: []});
    const container = api.testElementForId('terminal-pane-1');
    container.className = 'terminal';
    container.rect = {left: 0, top: 0, width: 800, height: 120, right: 800, bottom: 120};
    const xtermRows = new TestElement('xterm-rows');
    xtermRows.className = 'xterm-rows';
    xtermRows.rect = {left: 0, top: 0, width: 800, height: 120, right: 800, bottom: 120};
    const questionText = 'What would you like to do?';
    const visibleRows = ['Claude Code', `>> ${questionText}`, '1. Proceed', '2. Cancel']
      .map((text, index) => {
        const row = new TestElement(`row-${index}`);
        row.textContent = text;
        row.rect = {left: 0, top: index * 20, width: 800, height: 20, right: 800, bottom: (index + 1) * 20};
        xtermRows.appendChild(row);
        return row;
      });
    container.appendChild(xtermRows);
    api.registerTerminalForTest('1', {
      cols: 80,
      rows: 6,
      _core: {_renderService: {dimensions: {css: {cell: {width: 10, height: 20}}}}},
      buffer: {active: {length: visibleRows.length, viewportY: 0, getLine: index => terminalLine(visibleRows[index]?.textContent || '')}},
    });
    api.setAutoApproveStateForTest('1', {
      enabled: true,
      screen: {key: 'needs-input', text: questionText, question_text: questionText},
      prompt: {visible: false},
    });

    assert.deepStrictEqual(canonical(api.terminalAttentionQuestionTextsForTest('1')), [questionText], 'question text comes from the same payload that drives attention');
    assert.equal(api.syncTerminalAttentionHighlightForTest('1'), true, 'attention state paints a question row');
    assert.equal(visibleRows[1].classList.contains('terminal-attention-question-row'), true, 'the exact visible question row is marked');
    const overlay = container.querySelector('.terminal-attention-question-overlay[data-session="1"]');
    assert.ok(overlay, 'a visible overlay is created for canvas-rendered terminals');
    assert.equal(container.querySelectorAll('.terminal-attention-question-overlay[data-session="1"]').length, 1, 'single-line prompts create one overlay segment');
    assert.equal(overlay.style.top, '20px', 'overlay is aligned to the question row');
    assert.equal(overlay.style.left, '30px', 'overlay starts at the matched sentence, not the start of the row');
    assert.equal(overlay.style.width, `${questionText.length * 10}px`, 'overlay width tracks the matched sentence, not the whole row');

    api.setAutoApproveStateForTest('1', {enabled: true, screen: {key: 'idle', text: ''}});
    assert.equal(api.syncTerminalAttentionHighlightForTest('1'), false, 'non-attention state clears the mark');
    assert.equal(visibleRows[1].classList.contains('terminal-attention-question-row'), false, 'cleared attention removes the row class');
    assert.equal(container.querySelector('.terminal-attention-question-overlay[data-session="1"]'), null, 'cleared attention removes the overlay');

    api.setAutoApproveStateForTest('1', {enabled: true, screen: {key: 'needs-input', text: 'waiting for input'}});
    visibleRows[1].textContent = 'Tip: this is not the prompt';
    visibleRows[3].textContent = 'Something something sentence something?';
    assert.equal(api.syncTerminalAttentionHighlightForTest('1'), false, 'generic attention state does not guess from a historical question-looking terminal row');
    assert.equal(visibleRows[3].classList.contains('terminal-attention-question-row'), false, 'a prior typed question is never presented as the current agent question');
  });

  test('attention shortcut footer hint is not highlighted as a question', () => {
    const api = loadYomux('', ['1']);
    api.setTranscriptInfoForTest('1', {agents: [{kind: 'claude'}], panes: []});
    const container = api.testElementForId('terminal-pane-1');
    container.className = 'terminal';
    container.rect = {left: 0, top: 0, width: 800, height: 80, right: 800, bottom: 80};
    const xtermRows = new TestElement('xterm-shortcut-hint-rows');
    xtermRows.className = 'xterm-rows';
    xtermRows.rect = {left: 0, top: 0, width: 800, height: 80, right: 800, bottom: 80};
    const hintText = '? for shortcuts · ← for agents';
    const visibleRows = [hintText, ''].map((text, index) => {
      const row = new TestElement(`shortcut-hint-row-${index}`);
      row.textContent = text;
      row.rect = {left: 0, top: index * 20, width: 800, height: 20, right: 800, bottom: (index + 1) * 20};
      xtermRows.appendChild(row);
      return row;
    });
    container.appendChild(xtermRows);
    api.registerTerminalForTest('1', {
      cols: 80,
      rows: 4,
      _core: {_renderService: {dimensions: {css: {cell: {width: 10, height: 20}}}}},
      buffer: {active: {length: visibleRows.length, viewportY: 0, getLine: index => terminalLine(visibleRows[index]?.textContent || '')}},
    });
    api.setAutoApproveStateForTest('1', {
      enabled: true,
      screen: {key: 'needs-input', text: hintText, question_text: hintText},
      prompt: {visible: false},
    });

    assert.deepStrictEqual(canonical(api.terminalAttentionQuestionTextsForTest('1')), [], 'shortcut footer text is chrome, not attention question text');
    assert.equal(api.syncTerminalAttentionHighlightForTest('1'), false, 'shortcut footer text does not receive the red question overlay');
    assert.equal(visibleRows[0].classList.contains('terminal-attention-question-row'), false, 'shortcut footer row is left unmarked');
    assert.equal(container.querySelector('.terminal-attention-question-overlay[data-session="1"]'), null, 'shortcut footer row creates no overlay');
  });

  test('attention prompt question highlights wrapped sentence spans only', () => {
    const api = loadYomux('', ['1']);
    api.setTranscriptInfoForTest('1', {agents: [{kind: 'claude'}], panes: []});
    const container = api.testElementForId('terminal-pane-1');
    container.className = 'terminal';
    container.rect = {left: 0, top: 0, width: 900, height: 140, right: 900, bottom: 140};
    const xtermRows = new TestElement('xterm-rows');
    xtermRows.className = 'xterm-rows';
    xtermRows.rect = {left: 0, top: 0, width: 900, height: 140, right: 900, bottom: 140};
    const questionText = 'Want me to draft a pending review on GitHub with the merge-order note, or leave it as-is in chat?';
    const firstQuestionRow = '>> Want me to draft a pending review on GitHub with the merge-order note, or leave it as-';
    const secondQuestionRow = "is in chat? (I won't submit anything publicly without you saying so.)";
    const visibleRows = ['Claude Code', firstQuestionRow, secondQuestionRow, '1. Draft locally', '2. Leave in chat']
      .map((text, index) => {
        const row = new TestElement(`wrapped-row-${index}`);
        row.textContent = text;
        row.rect = {left: 0, top: index * 20, width: 900, height: 20, right: 900, bottom: (index + 1) * 20};
        xtermRows.appendChild(row);
        return row;
      });
    container.appendChild(xtermRows);
    api.registerTerminalForTest('1', {
      cols: firstQuestionRow.length,
      rows: 8,
      _core: {_renderService: {dimensions: {css: {cell: {width: 10, height: 20}}}}},
      buffer: {active: {length: visibleRows.length, viewportY: 0, getLine: index => terminalLine(visibleRows[index]?.textContent || '')}},
    });
    api.setAutoApproveStateForTest('1', {
      enabled: true,
      screen: {key: 'needs-input', text: questionText, question_text: questionText},
      prompt: {visible: false},
    });

    assert.equal(api.syncTerminalAttentionHighlightForTest('1'), true, 'explicit wrapped question text paints the wrapped sentence');
    assert.equal(visibleRows[0].classList.contains('terminal-attention-question-row'), false, 'nearby header text is not marked');
    assert.equal(visibleRows[1].classList.contains('terminal-attention-question-row'), true, 'first wrapped question row is marked');
    assert.equal(visibleRows[2].classList.contains('terminal-attention-question-row'), true, 'second wrapped question row is marked');
    assert.equal(visibleRows[3].classList.contains('terminal-attention-question-row'), false, 'nearby option text is not marked');
    const overlays = container.querySelectorAll('.terminal-attention-question-overlay[data-session="1"]');
    assert.equal(overlays.length, 2, 'wrapped question creates one overlay segment per visual row');
    assert.deepStrictEqual(canonical(overlays.map(overlay => ({
      top: overlay.style.top,
      left: overlay.style.left,
      width: overlay.style.width,
    }))), [
      {top: '20px', left: '30px', width: `${(firstQuestionRow.length - 3) * 10}px`},
      {top: '40px', left: '0px', width: `${'is in chat?'.length * 10}px`},
    ], 'wrapped overlays cover only the question sentence and stop before the parenthetical');

    api.setAutoApproveStateForTest('1', {enabled: true, screen: {key: 'idle', text: ''}});
    assert.equal(api.syncTerminalAttentionHighlightForTest('1'), false, 'clearing state removes wrapped overlays');
    assert.equal(container.querySelectorAll('.terminal-attention-question-overlay[data-session="1"]').length, 0, 'all wrapped overlay segments are removed');
  });

  test('attention highlight requires an explicit question payload', () => {
    const api = loadYomux('', ['1']);
    api.setTranscriptInfoForTest('1', {agents: [{kind: 'claude'}], panes: []});
    const container = api.testElementForId('terminal-pane-1');
    container.className = 'terminal';
    container.rect = {left: 0, top: 0, width: 900, height: 140, right: 900, bottom: 140};
    const xtermRows = new TestElement('xterm-rows');
    xtermRows.className = 'xterm-rows';
    xtermRows.rect = {left: 0, top: 0, width: 900, height: 140, right: 900, bottom: 140};
    const firstQuestionRow = '>> Want me to draft a pending review on GitHub with the merge-order note, or leave it as-';
    const secondQuestionRow = "is in chat? (I won't submit anything publicly without you saying so.)";
    const visibleRows = ['Claude Code', firstQuestionRow, secondQuestionRow, 'Tip: this is not a question']
      .map((text, index) => {
        const row = new TestElement(`fallback-wrapped-row-${index}`);
        row.textContent = text;
        row.rect = {left: 0, top: index * 20, width: 900, height: 20, right: 900, bottom: (index + 1) * 20};
        xtermRows.appendChild(row);
        return row;
      });
    container.appendChild(xtermRows);
    api.registerTerminalForTest('1', {
      cols: firstQuestionRow.length,
      rows: 8,
      _core: {_renderService: {dimensions: {css: {cell: {width: 10, height: 20}}}}},
      buffer: {active: {length: visibleRows.length, viewportY: 0, getLine: index => terminalLine(visibleRows[index]?.textContent || '')}},
    });
    api.setAutoApproveStateForTest('1', {enabled: true, screen: {key: 'needs-input', text: 'waiting for input'}});

    assert.equal(api.syncTerminalAttentionHighlightForTest('1'), false, 'generic attention state does not infer a question from terminal history');
    assert.equal(visibleRows[0].classList.contains('terminal-attention-question-row'), false, 'generic attention leaves header text unmarked');
    assert.equal(visibleRows[1].classList.contains('terminal-attention-question-row'), false, 'generic attention does not mark a prior wrapped question');
    assert.equal(visibleRows[2].classList.contains('terminal-attention-question-row'), false, 'generic attention does not mark continuation text');
    assert.equal(visibleRows[3].classList.contains('terminal-attention-question-row'), false, 'generic attention leaves nearby text unmarked');
    const overlays = container.querySelectorAll('.terminal-attention-question-overlay[data-session="1"]');
    assert.equal(overlays.length, 0, 'generic attention creates no red question overlay');
  });

  test('attention highlight uses the latest visible copy of the explicit question', () => {
    const api = loadYomux('', ['1']);
    api.setTranscriptInfoForTest('1', {agents: [{kind: 'claude'}], panes: []});
    const container = api.testElementForId('terminal-pane-1');
    container.className = 'terminal';
    container.rect = {left: 0, top: 0, width: 900, height: 100, right: 900, bottom: 100};
    const xtermRows = new TestElement('xterm-duplicate-question-rows');
    xtermRows.className = 'xterm-rows';
    xtermRows.rect = {left: 0, top: 0, width: 900, height: 100, right: 900, bottom: 100};
    const questionText = 'Should I continue with the fix?';
    const visibleRows = [`❯ ${questionText}`, 'Earlier terminal output', `Claude: ${questionText}`, '1. Continue', '2. Stop']
      .map((text, index) => {
        const row = new TestElement(`duplicate-question-row-${index}`);
        row.textContent = text;
        row.rect = {left: 0, top: index * 20, width: 900, height: 20, right: 900, bottom: (index + 1) * 20};
        xtermRows.appendChild(row);
        return row;
      });
    container.appendChild(xtermRows);
    api.registerTerminalForTest('1', {
      cols: 90,
      rows: 5,
      _core: {_renderService: {dimensions: {css: {cell: {width: 10, height: 20}}}}},
      buffer: {active: {length: visibleRows.length, viewportY: 0, getLine: index => terminalLine(visibleRows[index]?.textContent || '')}},
    });
    api.setAutoApproveStateForTest('1', {enabled: true, screen: {key: 'needs-input', text: questionText, question_text: questionText}});

    assert.equal(api.syncTerminalAttentionHighlightForTest('1'), true, 'explicit question payload paints a terminal overlay');
    assert.equal(visibleRows[0].classList.contains('terminal-attention-question-row'), false, 'stale earlier copy of the question stays unmarked');
    assert.equal(visibleRows[2].classList.contains('terminal-attention-question-row'), true, 'latest visible prompt copy is marked');
  });

  test('attention prompt fragment expands to the full visible question sentence', () => {
    const api = loadYomux('', ['1']);
    api.setTranscriptInfoForTest('1', {agents: [{kind: 'claude'}], panes: []});
    const container = api.testElementForId('terminal-pane-1');
    container.className = 'terminal';
    container.rect = {left: 0, top: 0, width: 1600, height: 160, right: 1600, bottom: 160};
    const xtermRows = new TestElement('xterm-fragment-rows');
    xtermRows.className = 'xterm-rows';
    xtermRows.rect = {left: 0, top: 0, width: 1600, height: 160, right: 1600, bottom: 160};
    const firstQuestionRow = 'is published" notice, so its POC status is consistent — want me to also add an explicit "real after #10851';
    const secondQuestionRow = 'lands" line to #10853, or is the #10851 note enough?';
    const visibleRows = [
      'That captures all three points: latest version after #53/#72 land, #10851 = next priority, and #10853 =',
      'POC → real after #10851. #10853 already carries its own "WIP — DOES NOT PASS CI until the frontend-crate',
      firstQuestionRow,
      secondQuestionRow,
      '* Churned for 1m 8s',
    ].map((text, index) => {
      const row = new TestElement(`fragment-question-row-${index}`);
      row.textContent = text;
      row.rect = {left: 0, top: index * 20, width: 1600, height: 20, right: 1600, bottom: (index + 1) * 20};
      xtermRows.appendChild(row);
      return row;
    });
    container.appendChild(xtermRows);
    api.registerTerminalForTest('1', {
      cols: firstQuestionRow.length,
      rows: 8,
      _core: {_renderService: {dimensions: {css: {cell: {width: 10, height: 20}}}}},
      buffer: {active: {length: visibleRows.length, viewportY: 0, getLine: index => terminalLine(visibleRows[index]?.textContent || '')}},
    });
    api.setAutoApproveStateForTest('1', {
      enabled: true,
      screen: {key: 'needs-input', text: secondQuestionRow, question_text: secondQuestionRow},
      prompt: {visible: false},
    });

    assert.equal(api.syncTerminalAttentionHighlightForTest('1'), true, 'partial wrapped question payload still paints the full visible question');
    assert.equal(visibleRows[0].classList.contains('terminal-attention-question-row'), false, 'prior explanation row is not marked');
    assert.equal(visibleRows[1].classList.contains('terminal-attention-question-row'), false, 'prior sentence row is not marked');
    assert.equal(visibleRows[2].classList.contains('terminal-attention-question-row'), true, 'highlight starts at the want-me sentence row');
    assert.equal(visibleRows[3].classList.contains('terminal-attention-question-row'), true, 'highlight includes the suffix row from the payload');
    assert.equal(visibleRows[4].classList.contains('terminal-attention-question-row'), false, 'later status row is not marked');
    const overlays = container.querySelectorAll('.terminal-attention-question-overlay[data-session="1"]');
    const start = firstQuestionRow.indexOf('want me');
    assert.equal(overlays.length, 2, 'expanded fragment creates one overlay per visual question row');
    assert.deepStrictEqual(canonical(overlays.map(overlay => ({
      top: overlay.style.top,
      left: overlay.style.left,
      width: overlay.style.width,
    }))), [
      {top: '40px', left: `${start * 10}px`, width: `${(firstQuestionRow.length - start) * 10}px`},
      {top: '60px', left: '0px', width: `${secondQuestionRow.length * 10}px`},
    ], 'overlay expands backward to the full visible question sentence');
  });

  test('Question/QUES? prompt suffix after version token expands to the full visible question sentence', () => {
    const api = loadYomux('', ['1']);
    api.setTranscriptInfoForTest('1', {agents: [{kind: 'claude'}], panes: []});
    const container = api.testElementForId('terminal-pane-1');
    container.className = 'terminal';
    container.rect = {left: 0, top: 0, width: 1900, height: 100, right: 1900, bottom: 100};
    const xtermRows = new TestElement('xterm-version-question-rows');
    xtermRows.className = 'xterm-rows';
    xtermRows.rect = {left: 0, top: 0, width: 1900, height: 100, right: 1900, bottom: 100};
    const firstRow = "Net: vortex and our vSRV/QKServ fixtures agree at 0.23.0 / 0.5.12.post1. Only model-x/markup's vSRV";
    const questionText = 'Want me to take on the markup token-id recapture to close that last 0.22.x, or leave it?';
    const secondRow = `stamp lags. ${questionText}`;
    const visibleRows = [firstRow, secondRow, '1. Yes', '2. No'].map((text, index) => {
      const row = new TestElement(`version-question-row-${index}`);
      row.textContent = text;
      row.rect = {left: 0, top: index * 20, width: 1900, height: 20, right: 1900, bottom: (index + 1) * 20};
      xtermRows.appendChild(row);
      return row;
    });
    container.appendChild(xtermRows);
    api.registerTerminalForTest('1', {
      cols: firstRow.length,
      rows: 6,
      _core: {_renderService: {dimensions: {css: {cell: {width: 10, height: 20}}}}},
      buffer: {active: {length: visibleRows.length, viewportY: 0, getLine: index => terminalLine(visibleRows[index]?.textContent || '')}},
    });
    api.setAutoApproveStateForTest('1', {
      enabled: true,
      screen: {key: 'needs-input', text: 'x, or leave it?', question_text: 'x, or leave it?'},
      prompt: {visible: false},
    });

    assert.equal(api.syncTerminalAttentionHighlightForTest('1'), true, 'suffix-only question payload paints the visible question sentence');
    assert.equal(visibleRows[0].classList.contains('terminal-attention-question-row'), false, 'prior wrapped row is not marked');
    assert.equal(visibleRows[1].classList.contains('terminal-attention-question-row'), true, 'question row is marked');
    assert.equal(visibleRows[2].classList.contains('terminal-attention-question-row'), false, 'option rows are not marked');
    const overlays = container.querySelectorAll('.terminal-attention-question-overlay[data-session="1"]');
    const questionStart = secondRow.indexOf('Want me');
    assert.equal(overlays.length, 1, 'same-row suffix expansion stays a single overlay');
    assert.deepStrictEqual(canonical(overlays.map(overlay => ({
      top: overlay.style.top,
      left: overlay.style.left,
      width: overlay.style.width,
    }))), [
      {top: '20px', left: `${questionStart * 10}px`, width: `${questionText.length * 10}px`},
    ], 'version-like dots do not split the question sentence');
  });

  test('attention note-prefixed wrapped question highlights the entire sentence', () => {
    const api = loadYomux('', ['1']);
    api.setTranscriptInfoForTest('1', {agents: [{kind: 'claude'}], panes: []});
    const container = api.testElementForId('terminal-pane-1');
    container.className = 'terminal';
    container.rect = {left: 0, top: 0, width: 1900, height: 100, right: 1900, bottom: 100};
    const xtermRows = new TestElement('xterm-note-question-rows');
    xtermRows.className = 'xterm-rows';
    xtermRows.rect = {left: 0, top: 0, width: 1900, height: 100, right: 1900, bottom: 100};
    const firstRow = 'Note: the scratch qkserv-localdev container + ~/vortex/vsrv-0.23.0 worktree are still up from the capture';
    const secondRow = 'work — want me to tear those down now that both PRs are in?';
    const questionText = 'want me to tear those down now that both PRs are in?';
    const visibleRows = [firstRow, secondRow, '1. Yes', '2. No'].map((text, index) => {
      const row = new TestElement(`note-question-row-${index}`);
      row.textContent = text;
      row.rect = {left: 0, top: index * 20, width: 1900, height: 20, right: 1900, bottom: (index + 1) * 20};
      xtermRows.appendChild(row);
      return row;
    });
    container.appendChild(xtermRows);
    api.registerTerminalForTest('1', {
      cols: firstRow.length,
      rows: 6,
      _core: {_renderService: {dimensions: {css: {cell: {width: 10, height: 20}}}}},
      buffer: {active: {length: visibleRows.length, viewportY: 0, getLine: index => terminalLine(visibleRows[index]?.textContent || '')}},
    });
    api.setAutoApproveStateForTest('1', {
      enabled: true,
      screen: {key: 'needs-input', text: questionText, question_text: questionText},
      prompt: {visible: false},
    });

    assert.equal(api.syncTerminalAttentionHighlightForTest('1'), true, 'note-prefixed question payload paints the whole visible sentence');
    assert.equal(visibleRows[0].classList.contains('terminal-attention-question-row'), true, 'the leading Note row is part of the highlighted sentence');
    assert.equal(visibleRows[1].classList.contains('terminal-attention-question-row'), true, 'the wrapped question row is highlighted too');
    assert.equal(visibleRows[2].classList.contains('terminal-attention-question-row'), false, 'option rows are not marked');
    const overlays = container.querySelectorAll('.terminal-attention-question-overlay[data-session="1"]');
    assert.deepStrictEqual(canonical(overlays.map(overlay => ({
      top: overlay.style.top,
      left: overlay.style.left,
      width: overlay.style.width,
    }))), [
      {top: '0px', left: '0px', width: `${firstRow.length * 10}px`},
      {top: '20px', left: '0px', width: `${secondRow.length * 10}px`},
    ], 'overlay expands backward through the Note prefix and covers the full wrapped sentence');
  });

  // (no false merge): even an unterminated URL-looking row cannot absorb a flush-left continuation when
  // it did not reach the terminal edge.
  test('short edge URLs remain separate links', () => {
    const api = loadYomux();
    const lines = [
      terminalLine('https://example.com/abc', false),
      terminalLine('def', false),
    ];
    const term = {cols: 80, buffer: {active: {getLine: index => lines[index] || null}}};
    const row1 = api.terminalWrappedLineLinks(term, 1);
    const row2 = api.terminalWrappedLineLinks(term, 2);
    assert.equal(row1.length, 1, 'short-edge row 1 has its own link');
    assert.equal(row1[0].text, 'https://example.com/abc', 'short-edge row 1 does not absorb row 2');
    assert.equal(row1[0].range.end.y, 1, 'short-edge row 1 underline stays on row 1');
    assert.equal(row2.length, 0, 'short-edge row 2 has no standalone URL');
  });

  // (no false JOIN): a COMPLETE url at end-of-line that ends well short of the terminal's
  // right edge was NOT clipped, so the indented next row must stay independent — earlier this merged into
  // one bogus link `https://example.comnext step`.
  test('complete end-of-line URLs do not absorb the next row', () => {
    const api = loadYomux();
    const lines = [
      terminalLine('See https://example.com'),  // complete URL, ends at col 23 of an 80-col terminal
      terminalLine('    next step', false),      // indented prose — NOT a clipped URL continuation
    ];
    const term = {cols: 80, buffer: {active: {getLine: index => lines[index] || null}}};
    const row1 = api.terminalWrappedLineLinks(term, 1);
    assert.equal(row1.length, 1, 'C1: a complete URL at EOL links only itself');
    assert.equal(row1[0].text, 'https://example.com', 'C1: link text is the complete URL, not joined with the next row');
    assert.equal(row1[0].range.end.y, 1, 'C1: the underline stays on the URL row (no false continuation onto row 2)');
    const row2 = api.terminalWrappedLineLinks(term, 2);
    assert.equal(row2.length, 0, 'C1: the indented prose continuation is not a link');
  });

  // (no false merge): an indented line under a row that ends in PROSE (not an unterminated URL)
  // is left alone — only a url token that runs off the right edge gets a continuation stitched on.
  test('indented fresh URLs stay separate from preceding prose', () => {
    const api = loadYomux();
    const lines = [
      terminalLine('Here are the steps to run:'),  // ends in prose, no trailing URL
      terminalLine('    https://example.com/guide', false),
    ];
    const term = {buffer: {active: {getLine: index => lines[index] || null}}};
    const row1 = api.terminalWrappedLineLinks(term, 1);
    assert.equal(row1.length, 0, 'a prose line is not merged with the indented URL below it');
    const row2 = api.terminalWrappedLineLinks(term, 2);
    assert.equal(row2.length, 1, 'the indented URL on its own row still links');
    assert.equal(row2[0].text, 'https://example.com/guide');
    // It links at its own indented columns (4-space indent → starts at column 5).
    assert.equal(row2[0].range.start.x, 5, 'a standalone indented URL underlines at its real column');
    assert.equal(row2[0].range.start.y, 2);
  });

  // watched-PR ref normalization (client mirror of the backend parse_pull_request_ref).
  test('watched PR references normalize repository forms', () => {
    const api = loadYomux();
    assert.equal(api.normalizeWatchedPrRef('ai-vortex/parser-toolkits#18'), 'ai-vortex/parser-toolkits#18');
    assert.equal(api.normalizeWatchedPrRef('ai-vortex/parser-toolkits/18'), 'ai-vortex/parser-toolkits#18');
    assert.equal(api.normalizeWatchedPrRef('https://github.com/ai-vortex/parser-toolkits/pull/18'), 'ai-vortex/parser-toolkits#18');
    assert.equal(api.normalizeWatchedPrRef('https://github.com/owner/repo/pull/7/files'), 'owner/repo#7');
    assert.equal(api.normalizeWatchedPrRef('  owner/repo#7  '), 'owner/repo#7');
    assert.equal(api.normalizeWatchedPrRef('https://gitlab.com/owner/repo/pull/7'), '', 'non-github URL is rejected');
    assert.equal(api.normalizeWatchedPrRef('owner/repo'), '', 'a repo without a PR number is rejected');
    assert.equal(api.normalizeWatchedPrRef('owner/repo#0'), '', 'PR #0 is rejected');
    assert.equal(api.normalizeWatchedPrRef('not a ref'), '');
    assert.equal(api.normalizeWatchedPrRef('https://github.com/owner/repo/issues/3'), '', 'an issue URL is not a PR');
  });

  // watched-PR status snapshot + the pure transition detector (merge / CI→failing / review).
  test('watched PR snapshots reuse shared state classifiers', () => {
    const api = loadYomux();
    const open = {state: 'open', checks: {state: 'passing'}, review_decision: 'REVIEW_REQUIRED'};
    assert.deepStrictEqual(canonical(api.watchedPrStatusSnapshot(open)), {merged: false, ci: 'passing', review: 'REVIEW_REQUIRED'});
    assert.equal(api.watchedPrStatusSnapshot({merged: true}).merged, true, 'merged flag → merged snapshot');
    assert.equal(api.watchedPrStatusSnapshot({status_label: 'merged'}).merged, true, 'merged status_label → merged snapshot');
    const layoutSource = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    assert.ok(/function watchedPrStatusSnapshot\(pr\)[\s\S]*merged: pullRequestIsMerged\(pr\)[\s\S]*review: pullRequestReviewDecision\(pr\)/.test(layoutSource), 'watched PR snapshots reuse the merged/review classifier owners');
    // First sighting (no prev) records a baseline → no transition (avoids a load-time storm).
    assert.deepStrictEqual(canonical(api.watchedPrTransitionKeys(null, api.watchedPrStatusSnapshot(open))), []);
    assert.deepStrictEqual(canonical(api.watchedPrTransitionKeys({merged: false, ci: 'passing', review: ''}, {merged: true, ci: 'passing', review: ''})), ['pr-merged'], '→ merged fires pr-merged');
    assert.deepStrictEqual(canonical(api.watchedPrTransitionKeys({merged: false, ci: 'passing', review: ''}, {merged: false, ci: 'failing', review: ''})), ['pr-ci-failing'], 'CI → failing fires pr-ci-failing');
    assert.deepStrictEqual(canonical(api.watchedPrTransitionKeys({merged: false, ci: 'failing', review: ''}, {merged: false, ci: 'passing', review: ''})), [], 'CI failing → passing is not a pr-ci-failing transition');
    assert.deepStrictEqual(canonical(api.watchedPrTransitionKeys({merged: false, ci: 'passing', review: 'REVIEW_REQUIRED'}, {merged: false, ci: 'passing', review: 'APPROVED'})), ['pr-review'], 'a review-decision change fires pr-review');
    const same = api.watchedPrStatusSnapshot(open);
    assert.deepStrictEqual(canonical(api.watchedPrTransitionKeys(same, same)), [], 'an unchanged snapshot fires nothing');
  });

  // notify_transitions gates the new PR keys — they are opt-in (NOT in the default allowlist).
  test('notification transitions honor scope settings and cadence', () => {
    let transitionTimerNow = 0;
    let transitionTimerId = 0;
    const transitionTimers = new Map();
    const api = loadYomux('', ['1', '2', '3', '4', '5', '6'], 'http:', 'Linux x86_64', 'admin', {
      setTimeout(callback, ms) {
        if (ms !== 5000 || typeof callback !== 'function') return 0;
        const id = ++transitionTimerId;
        transitionTimers.set(id, {callback, at: transitionTimerNow + ms});
        return id;
      },
      clearTimeout(id) { transitionTimers.delete(id); },
    });
    const advanceTransitionTimers = ms => {
      transitionTimerNow += ms;
      for (const [id, timer] of [...transitionTimers.entries()].sort((left, right) => left[1].at - right[1].at)) {
        if (timer.at > transitionTimerNow || !transitionTimers.delete(id)) continue;
        timer.callback();
      }
    };
    assert.equal(api.shouldNotifyTransitionKey('needs-input'), true, 'a default session-state key still notifies');
    assert.equal(api.shouldNotifyTransitionKey('pr-merged'), false, 'pr-merged is opt-in, off by default');
    const preferencesSource = fs.readFileSync('static_src/js/yomux/83_preferences_panel.js', 'utf8');
    const notificationSource = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    const activitySource = fs.readFileSync('static_src/js/yomux/35_agent_window_activity.js', 'utf8');
    const autoApproveSource = [
      'static_src/js/yomux/99_terminal_boot.js',
      'static_src/js/yomux/99_client_event_transport.js',
    ].map(path => fs.readFileSync(path, 'utf8')).join('\n');
    const locale = JSON.parse(fs.readFileSync('static_src/locales/en.json', 'utf8'));
    assert.equal(serverSettingsSchema.DEFAULT_SETTINGS.notifications.notify_working_attention, true);
    assert.equal(serverSettingsSchema.DEFAULT_SETTINGS.notifications.notify_working_done, false);
    assert.ok(preferencesSource.includes("preferenceSettingItem('notifications.notify_working_attention', {type: 'boolean'})") && preferencesSource.includes("preferenceSettingItem('notifications.notify_working_done', {type: 'boolean'})"), 'Notifications preferences expose separate working-attention and working-done toggles');
    assert.equal(locale['pref.notifications.notify_working_attention.label'], 'Notify when a working AI needs your attention');
    assert.equal(locale['pref.notifications.notify_working_done.label'], 'Notify when a working AI finishes');
    api.setClientSettingsPatchForTest({notifications: {notify_working_done: true}});
    const transitionToasts = [];
    api.setShowToastForTest((title, lines, options = {}) => {
      transitionToasts.push({title, lines: Array.isArray(lines) ? lines : [lines], options});
      return api.testElementForId(`working-transition-toast-${transitionToasts.length}`);
    });
    assert.ok(/workingAgentTransitionNotificationDescriptors\s*=\s*Object\.freeze\([\s\S]*notify_working_attention[\s\S]*notify_working_done/.test(notificationSource), 'one notification descriptor owns both working-agent transition toggles');
    assert.ok(/cooldown:\s*Object\.freeze\(\{settingPath:\s*'notifications\.notify_working_done',[\s\S]*copyKey:\s*'done'\}\)[\s\S]*notify\.working\.\$\{descriptor\.copyKey\}\.title/.test(notificationSource), 'the internal cooldown tone maps through the shared descriptor to human-readable done notification copy');
    assert.ok(/function agentToastTargetLine\(session, agent, options = \{\}\)[\s\S]*function workingAgentTransitionNotificationTarget[\s\S]*emitNotification\(tone === 'attention' \? 'agentAttention' : 'agentDone'[\s\S]*focusAgentToastTarget\(session, target\)/.test(notificationSource), 'finished-AI notifications reuse the shared Tab and window target controls and focus path');
    assert.ok(notificationSource.includes("node.dataset.toastKind = 'working-agent-transition'"), 'working transition popups are tagged for shared session acknowledgement');
    assert.ok(notificationSource.includes('dismissSessionToasts(session);\n        void focusAgentToastTarget(session, target);'), 'clicking a working transition popup dismisses it before opening the target');
    const layoutActionsSource = fs.readFileSync('static_src/js/yomux/70_layout_actions.js', 'utf8');
    assert.ok(/function activatePaneTab\(side, session, options = \{\}\)[\s\S]*options\.userInitiated === true\)[\s\S]*dismissSessionToasts\(session\);[\s\S]*acknowledgeNotificationTarget\(session\)/.test(layoutActionsSource) && /function focusPanel\(session, options = \{\}\)[\s\S]*options\.userInitiated === true\)[\s\S]*dismissSessionToasts\(session\);[\s\S]*acknowledgeNotificationTarget\(session\)/.test(layoutActionsSource), 'tab activation and direct user navigation dismiss addressed popups and advance the shared notification-target acknowledgement');
    assert.ok(/function activatePaneTab\(side, session, options = \{\}\)[\s\S]*options\.userInitiated === true[\s\S]*isTmuxSession\(session\)[\s\S]*Object\.assign\(focusOptions, acknowledgeUserTerminalTabActivation\(session, options\)\);/.test(layoutActionsSource), 'a user-clicked session Tab captures its current red/yellow attention child before pane activation and prevents deferred focus from acknowledging a different child');
    assert.ok(/function focusPanel\(session, options = \{\}\)[\s\S]*activateTab\(session, 'terminal', options\);/.test(layoutActionsSource) && /function activateTab\(session, name, options = \{\}\)[\s\S]*focusTerminalFromUserAction\(session, 0, options\);/.test(autoApproveSource), 'Tab activation preserves the captured acknowledgement options through panel and terminal focus');
    const workingPayload = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'working', window_index: 1, window_label: '1:claude'}]}}};
    const attentionPayload = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'needs-input', window_index: 1, window_label: '1:claude', attention_key: 'working-to-attention'}]}}};
    assert.equal(api.applyAutoApprovePayloadForTest(workingPayload, {render: false}).workingAgentTransitionNotifications, 0, 'the first auto-approve payload establishes a quiet baseline');
    assert.equal(api.applyAutoApprovePayloadForTest(attentionPayload, {render: false}).workingAgentTransitionNotifications, 1, 'a green-to-red transition schedules confirmation from the authoritative payload even without rendering status surfaces');
    assert.equal(transitionToasts.length, 0, 'green-to-red does not notify on its first red sample');
    advanceTransitionTimers(4999);
    assert.equal(transitionToasts.length, 0, 'green-to-red remains quiet before the shared five-second confirmation window');
    advanceTransitionTimers(1);
    assert.equal(transitionToasts.at(-1).title, 'Working AI needs your attention', 'green-to-red dispatches the human-readable attention toast');
    assert.equal(api.applyAutoApprovePayloadForTest(attentionPayload, {render: false}).workingAgentTransitionNotifications, 0, 'a repeated red payload does not duplicate the notification');
    const stoppedAt = Date.now() / 1000;
    const secondWorkingPayload = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'working', window_index: 2, window_label: '2:claude'}]}}};
    const finishedPayload = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'idle', window_index: 2, window_label: '2:claude', working_stopped_ts: stoppedAt}]}}};
    assert.equal(api.applyAutoApprovePayloadForTest(secondWorkingPayload, {render: false}).workingAgentTransitionNotifications, 0, 'green establishes the second window baseline without notifying');
    const beforeFinishedConfirmation = transitionToasts.length;
    assert.equal(api.applyAutoApprovePayloadForTest(finishedPayload, {render: false}).workingAgentTransitionNotifications, 1, 'green-to-yellow schedules confirmation from the authoritative payload');
    assert.equal(transitionToasts.length, beforeFinishedConfirmation, 'green-to-yellow does not notify on its first yellow sample');
    advanceTransitionTimers(5000);
    assert.equal(transitionToasts.at(-1).title, 'Working AI finished', 'green-to-yellow dispatches the human-readable finished toast');
    assert.equal(typeof transitionToasts.at(-1).options.onClick, 'function', 'finished toast links to its shared Tab and window target');
    const twoWorkingWindowsPayload = {sessions: {'1': {agent_windows: [
      {kind: 'claude', state: 'working', window_index: 11, window_label: '11:claude'},
      {kind: 'claude', state: 'working', window_index: 12, window_label: '12:claude'},
    ]}}};
    const twoFinishedWindowsPayload = {sessions: {'1': {agent_windows: [
      {kind: 'claude', state: 'idle', window_index: 11, window_label: '11:claude', working_stopped_ts: stoppedAt},
      {kind: 'claude', state: 'idle', window_index: 12, window_label: '12:claude', working_stopped_ts: stoppedAt},
    ]}}};
    api.applyAutoApprovePayloadForTest(twoWorkingWindowsPayload, {render: false});
    const beforeTwoFinishedConfirmations = transitionToasts.length;
    assert.equal(api.applyAutoApprovePayloadForTest(twoFinishedWindowsPayload, {render: false}).workingAgentTransitionNotifications, 2, 'same-kind windows that finish in one sample each schedule through their shared per-window identity');
    assert.equal(transitionToasts.length, beforeTwoFinishedConfirmations, 'simultaneous finished windows remain quiet during confirmation');
    advanceTransitionTimers(5000);
    assert.equal(transitionToasts.length, beforeTwoFinishedConfirmations + 2, 'each stable finished window notifies after confirmation');
    const previousSessionInfo = api.transcriptInfoForTest('1');
    const canonicalWindowInfo = {panes: [{window: '17', pane_id: '%34', target: '%34', process_label: 'codex', window_name: 'node', window_active: true, active: true}]};
    const staleClaudeWorking = {kind: 'claude', state: 'working', window_index: 17, pane_target: '%34', observed_ts: stoppedAt - 5};
    const liveCodexWorking = {kind: 'codex', state: 'working', window_index: 17, pane_target: '%34', observed_ts: stoppedAt};
    api.setTranscriptInfoForTest('1', canonicalWindowInfo);
    api.setTabberActivityForTest({agent_windows: {'1': [staleClaudeWorking]}});
    assert.equal(api.applyAutoApprovePayloadForTest({sessions: {'1': {agent_windows: [liveCodexWorking]}}}, {render: false}).workingAgentTransitionNotifications, 0, 'a live Codex row establishes one quiet physical-window baseline even when cached activity still says Claude');
    assert.deepStrictEqual(
      canonical(api.sessionAgentWindowStatusPayloadsForTest('1', canonicalWindowInfo).map(agent => ({kind: agent.kind, window_index: agent.window_index}))),
      [{kind: 'codex', window_index: 17}],
      'the shared status model exposes one canonical live agent for a physical tmux window',
    );
    api.setTabberActivityForTest({agent_windows: {'1': [{...staleClaudeWorking, state: 'idle', working_stopped_ts: stoppedAt}]}});
    const canonicalToastCount = transitionToasts.length;
    const canonicalFinished = api.applyAutoApprovePayloadForTest({sessions: {'1': {agent_windows: [{...liveCodexWorking, state: 'idle', working_stopped_ts: stoppedAt}]}}}, {render: false});
    assert.equal(canonicalFinished.workingAgentTransitionNotifications, 1, 'stale Claude plus live Codex on one physical window schedules one completion notification');
    assert.equal(transitionToasts.length, canonicalToastCount, 'the canonical physical-window transition does not notify before confirmation');
    advanceTransitionTimers(5000);
    assert.equal(transitionToasts.length, canonicalToastCount + 1, 'the canonical physical-window transition cannot render duplicate Claude and Codex toasts');
    assert.equal(transitionToasts.at(-1).title, 'Working AI finished', 'the canonical Codex completion keeps the normal finished copy');
    api.setTabberActivityForTest({});
    api.setTranscriptInfoForTest('1', previousSessionInfo);
    const missedGreenFinishedPayload = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'idle', window_index: 6, window_label: '6:claude', working_stopped_ts: stoppedAt}]}}};
    assert.equal(api.applyAutoApprovePayloadForTest(missedGreenFinishedPayload, {render: false}).workingAgentTransitionNotifications, 1, 'a fresh server-observed stop schedules confirmation when this browser missed the transient green snapshot');
    advanceTransitionTimers(5000);
    const staleFinishedPayload = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'idle', window_index: 3, window_label: '3:claude', working_stopped_ts: stoppedAt - 61}]}}};
    assert.equal(api.applyAutoApprovePayloadForTest(staleFinishedPayload, {render: false}).workingAgentTransitionNotifications, 0, 'an old yellow marker does not notify a newly loaded browser');
    api.setClientSettingsPatchForTest({notifications: {notify_working_attention: false, notify_working_done: true}});
    const doneOnlyWorkingPayload = {sessions: {'1': {agent_windows: [
      {kind: 'claude', state: 'working', window_index: 7, window_label: '7:claude'},
      {kind: 'claude', state: 'working', window_index: 8, window_label: '8:claude'},
    ]}}};
    api.applyAutoApprovePayloadForTest(doneOnlyWorkingPayload, {render: false});
    assert.equal(api.applyAutoApprovePayloadForTest({sessions: {'1': {agent_windows: [{kind: 'claude', state: 'needs-input', window_index: 7, window_label: '7:claude', attention_key: 'done-only-attention'}]}}}, {render: false}).workingAgentTransitionNotifications, 0, 'the finished toggle does not enable green-to-red notifications');
    const doneOnlyToastCount = transitionToasts.length;
    assert.equal(api.applyAutoApprovePayloadForTest({sessions: {'1': {agent_windows: [{kind: 'claude', state: 'idle', window_index: 8, window_label: '8:claude', working_stopped_ts: stoppedAt}]}}}, {render: false}).workingAgentTransitionNotifications, 1, 'the finished toggle independently schedules green-to-yellow notifications');
    assert.equal(transitionToasts.length, doneOnlyToastCount, 'the independently enabled finished notification still waits for confirmation');
    advanceTransitionTimers(5000);
    assert.equal(transitionToasts.length, doneOnlyToastCount + 1, 'the independently enabled finished notification fires after confirmation');
    api.setClientSettingsPatchForTest({notifications: {notify_working_attention: true, notify_working_done: false}});
    const attentionOnlyWorkingPayload = {sessions: {'1': {agent_windows: [
      {kind: 'claude', state: 'working', window_index: 9, window_label: '9:claude'},
      {kind: 'claude', state: 'working', window_index: 10, window_label: '10:claude'},
    ]}}};
    api.applyAutoApprovePayloadForTest(attentionOnlyWorkingPayload, {render: false});
    const attentionOnlyToastCount = transitionToasts.length;
    assert.equal(api.applyAutoApprovePayloadForTest({sessions: {'1': {agent_windows: [{kind: 'claude', state: 'needs-input', window_index: 9, window_label: '9:claude', attention_key: 'attention-only'}]}}}, {render: false}).workingAgentTransitionNotifications, 1, 'the attention toggle independently schedules green-to-red notifications');
    assert.equal(transitionToasts.length, attentionOnlyToastCount, 'the independently enabled attention notification still waits for confirmation');
    advanceTransitionTimers(5000);
    assert.equal(transitionToasts.length, attentionOnlyToastCount + 1, 'the independently enabled attention notification fires after confirmation');
    assert.equal(api.applyAutoApprovePayloadForTest({sessions: {'1': {agent_windows: [{kind: 'claude', state: 'idle', window_index: 10, window_label: '10:claude', working_stopped_ts: stoppedAt}]}}}, {render: false}).workingAgentTransitionNotifications, 0, 'the attention toggle does not enable green-to-yellow notifications');
    api.setClientSettingsPatchForTest({notifications: {notify_working_attention: true, notify_working_done: true}});
    const cancelledAttentionToastCount = transitionToasts.length;
    const cancelledAttentionWorking = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'working', window_index: 17, window_label: '17:claude'}]}}};
    const cancelledAttention = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'needs-input', window_index: 17, window_label: '17:claude', attention_key: 'cancelled-attention'}]}}};
    api.applyAutoApprovePayloadForTest(cancelledAttentionWorking, {render: false});
    assert.equal(api.applyAutoApprovePayloadForTest(cancelledAttention, {render: false}).workingAgentTransitionNotifications, 1, 'green-to-red starts one confirmation timer');
    advanceTransitionTimers(3000);
    api.applyAutoApprovePayloadForTest(cancelledAttentionWorking, {render: false});
    advanceTransitionTimers(3000);
    assert.equal(transitionToasts.length, cancelledAttentionToastCount, 'returning to RUN cancels a pending red notification');
    const cancelledDoneToastCount = transitionToasts.length;
    const cancelledDoneWorking = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'working', window_index: 18, window_label: '18:claude'}]}}};
    const cancelledDone = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'idle', window_index: 18, window_label: '18:claude', working_stopped_ts: stoppedAt}]}}};
    api.applyAutoApprovePayloadForTest(cancelledDoneWorking, {render: false});
    assert.equal(api.applyAutoApprovePayloadForTest(cancelledDone, {render: false}).workingAgentTransitionNotifications, 1, 'green-to-yellow starts one confirmation timer');
    advanceTransitionTimers(3000);
    api.applyAutoApprovePayloadForTest(cancelledDoneWorking, {render: false});
    advanceTransitionTimers(3000);
    assert.equal(transitionToasts.length, cancelledDoneToastCount, 'returning to RUN cancels a pending yellow notification');
    const changedToneToastCount = transitionToasts.length;
    const changedToneWorking = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'working', window_index: 19, window_label: '19:claude'}]}}};
    const changedToneAttention = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'needs-input', window_index: 19, window_label: '19:claude', attention_key: 'changed-tone-attention'}]}}};
    const changedToneDone = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'idle', window_index: 19, window_label: '19:claude', working_stopped_ts: stoppedAt}]}}};
    api.applyAutoApprovePayloadForTest(changedToneWorking, {render: false});
    assert.equal(api.applyAutoApprovePayloadForTest(changedToneAttention, {render: false}).workingAgentTransitionNotifications, 1, 'green-to-red schedules before a non-RUN tone change');
    advanceTransitionTimers(3000);
    assert.equal(api.applyAutoApprovePayloadForTest(changedToneDone, {render: false}).workingAgentTransitionNotifications, 0, 'red-to-yellow cancels instead of converting the pending notification');
    advanceTransitionTimers(3000);
    assert.equal(transitionToasts.length, changedToneToastCount, 'a non-RUN tone change leaves both notifications quiet');
    api.setDocumentVisibilityForTest('hidden');
    const hiddenToastCount = transitionToasts.length;
    api.queueClientPushEventForTest('auto_approve_changed', {data: {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'working', window_index: 13, window_label: '13:claude'}]}}}});
    api.queueClientPushEventForTest('auto_approve_changed', {data: {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'needs-input', window_index: 13, window_label: '13:claude', attention_key: 'hidden-attention'}]}}}});
    assert.equal(transitionToasts.length, hiddenToastCount, 'a hidden Chrome tab ingests SSE green-to-red immediately but waits to notify');
    advanceTransitionTimers(5000);
    assert.equal(transitionToasts.length, hiddenToastCount + 1, 'a hidden Chrome tab confirms green-to-red without waiting on a paused animation frame');
    const hiddenDoneToastCount = transitionToasts.length;
    api.queueClientPushEventForTest('auto_approve_changed', {data: {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'working', window_index: 15, window_label: '15:claude'}]}}}});
    api.queueClientPushEventForTest('auto_approve_changed', {data: {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'idle', window_index: 15, window_label: '15:claude', working_stopped_ts: stoppedAt}]}}}});
    assert.equal(transitionToasts.length, hiddenDoneToastCount, 'a hidden Chrome tab ingests SSE green-to-yellow immediately but waits to notify');
    advanceTransitionTimers(5000);
    assert.equal(transitionToasts.length, hiddenDoneToastCount + 1, 'a hidden Chrome tab confirms green-to-yellow without waiting on a paused animation frame');
    api.setClientSettingsPatchForTest({notifications: {notify_working_attention: false}});
    const disabledHiddenToastCount = transitionToasts.length;
    api.queueClientPushEventForTest('auto_approve_changed', {data: {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'working', window_index: 14, window_label: '14:claude'}]}}}});
    api.queueClientPushEventForTest('auto_approve_changed', {data: {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'needs-input', window_index: 14, window_label: '14:claude', attention_key: 'hidden-disabled-attention'}]}}}});
    assert.equal(transitionToasts.length, disabledHiddenToastCount, 'the generic session-state notifier cannot bypass a disabled working-AI attention preference');
    api.setClientSettingsPatchForTest({notifications: {notify_working_done: false}});
    const disabledHiddenDoneToastCount = transitionToasts.length;
    api.queueClientPushEventForTest('auto_approve_changed', {data: {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'working', window_index: 16, window_label: '16:claude'}]}}}});
    api.queueClientPushEventForTest('auto_approve_changed', {data: {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'idle', window_index: 16, window_label: '16:claude', working_stopped_ts: stoppedAt}]}}}});
    assert.equal(transitionToasts.length, disabledHiddenDoneToastCount, 'a disabled working-AI finished preference suppresses hidden-tab green-to-yellow notifications');
    api.setDocumentVisibilityForTest('visible');
    api.setClientSettingsPatchForTest({notifications: {notify_working_attention: false, notify_working_done: false}});
    const disabledWorkingPayload = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'working', window_index: 4, window_label: '4:claude'}]}}};
    const disabledAttentionPayload = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'needs-input', window_index: 4, window_label: '4:claude', attention_key: 'disabled-attention'}]}}};
    const disabledFinishedPayload = {sessions: {'1': {agent_windows: [{kind: 'claude', state: 'idle', window_index: 5, window_label: '5:claude', working_stopped_ts: stoppedAt}]}}};
    api.applyAutoApprovePayloadForTest(disabledWorkingPayload, {render: false});
    assert.equal(api.applyAutoApprovePayloadForTest(disabledAttentionPayload, {render: false}).workingAgentTransitionNotifications, 0, 'green-to-red does not notify when its preference is off');
    assert.equal(api.applyAutoApprovePayloadForTest(disabledFinishedPayload, {render: false}).workingAgentTransitionNotifications, 0, 'green-to-yellow does not notify when its preference is off');
    advanceTransitionTimers(5000);
    assert.equal(transitionToasts.length, disabledHiddenDoneToastCount, 'disabled transition preferences do not leave timers that can notify later');
    assert.ok(/const workingAgentTransitionNotificationConfirmMs = 5000;[\s\S]*function scheduleWorkingAgentTransitionNotification[\s\S]*setTimeout\([\s\S]*workingAgentTransitionNotificationConfirmMs/.test(notificationSource), 'attention and finished notifications share one five-second confirmation scheduler');
    assert.ok(/function reconcileWorkingAgentTransitionNotifications\(session, payload = \{\}\)[\s\S]*sessionAgentWindowStatusPayloads\(session, transcriptMetadataState\.payload\.sessions\?\.\[session\], payload\)[\s\S]*workingAgentFinishedRecently\(agent\)[\s\S]*scheduleWorkingAgentTransitionNotification/.test(notificationSource), 'one payload-level transition classifier uses the shared visible-status source plus fresh server stop timestamps for delayed green-to-red/yellow notifications');
    assert.ok(notificationSource.includes('function reconcileWorkingAgentTransitionNotifications(session, payload = {})') && notificationSource.includes('function maybeNotifyWorkingAgentTransition(session, agentKey, tone, options = {})'), 'green-to-red has one per-window notification owner instead of also firing a generic session-state alert');
    assert.ok(/renderAutoApproveStatusSurfaces\(result\);[\s\S]*workingAgentTransitionNotifications \+= reconcileWorkingAgentTransitionNotifications\(session, state\)/.test(autoApproveSource), 'auto-approve payload ingestion delivers transition notifications after status rendering preserves the toast container');
    assert.ok(/function queueClientPushEvent\(type, payload = \{\}, envelope = \{\}\)[\s\S]*document\.visibilityState === 'hidden'[\s\S]*flushQueuedClientPushEvents\(\)[\s\S]*requestAnimationFrame/.test(autoApproveSource), 'hidden-tab SSE delivery bypasses requestAnimationFrame because Chrome pauses it in the background');
    assert.equal(activitySource.includes('maybeNotifyWorkingAgentTransition('), false, 'status renderers do not own notification delivery');
  });

  test('client-event demand follows visibility, pane, and notification state', () => {
    const api = loadYomux();
    const slots = api.emptyLayoutSlots();
    slots[api.layoutTreeKey] = api.leafNode('slot1');
    slots.slot1 = api.paneStateWithTabs([api.fileExplorerItemId], api.fileExplorerItemId);
    api.setLayoutSlotsForTest(slots);
    api.setFileExplorerModeForTest('files');
    api.setDocumentVisibilityForTest('visible');
    api.setNotificationDeliveryForTest({inApp: true, system: false});
    api.installClientEventStreamForTest();
    let state = api.clientEventTransportStateForTest();
    assert.deepEqual(state.demand.channels, ['chat', 'core', 'files', 'status']);
    assert.ok(state.source.url.includes('channels=chat%2Ccore%2Cfiles%2Cstatus'), 'visible Finder also retains chat invalidations while in-app notifications are enabled');

    api.setNotificationDeliveryForTest({inApp: false, system: false});
    api.syncClientEventDemandForTest({immediate: true});
    state = api.clientEventTransportStateForTest();
    assert.deepEqual(state.demand.channels, ['core', 'files', 'status'], 'inactive YO!chat has no event demand when both notification deliveries are disabled');
    api.setNotificationDeliveryForTest({inApp: true, system: false});

    api.setDocumentVisibilityForTest('hidden');
    api.syncClientEventDemandForTest({immediate: true});
    state = api.clientEventTransportStateForTest();
    assert.equal(state.source, null, 'hidden page with system notifications off closes client-events SSE');
    assert.deepEqual(state.demand.channels, []);

    api.setNotificationDeliveryForTest({inApp: true, system: true});
    api.syncClientEventDemandForTest({immediate: true});
    state = api.clientEventTransportStateForTest();
    assert.deepEqual(state.demand.channels, ['attention', 'chat']);
    assert.ok(state.source.url.includes('channels=attention%2Cchat'), 'hidden page retains attention plus durable chat invalidations for system notifications');

    slots.slot1 = api.paneStateWithTabs([api.yoagentItemId], api.yoagentItemId);
    api.setLayoutSlotsForTest(slots);
    api.setDocumentVisibilityForTest('visible');
    api.syncClientEventDemandForTest({immediate: true});
    state = api.clientEventTransportStateForTest();
    assert.deepEqual(state.demand.channels, ['activity', 'chat', 'core', 'status', 'transcripts', 'yoagent']);
  });


  test('file tree row state preserves symlink and index metadata', () => {
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    assert.equal(source.includes('row.className = `file-tree-row kind-${entry.kind}`'), false, 'Finder row refresh does not drop and re-add symlink/indexed classes');
    assert.ok(source.includes('function buildFileTreeRowState('), 'RA4: row render state has a named builder');
    assert.ok(source.includes('function bindFinderRowHandlers('), 'RA4: Finder handlers have a named binder');
    assert.ok(/function updateFileTreeRow\([\s\S]*buildFileTreeRowState[\s\S]*patchTreeRow\(row, fileTreeRowViewModel\(rowState\)\)[\s\S]*applyFileExplorerSessionHighlightRow[\s\S]*bindFinderRowHandlers/.test(source), 'RA4: updateFileTreeRow dispatches normalized state through the shared patch seam before projections and adapter actions');
    assert.ok(source.includes('syncFileTreeRowKindClass(row, model.kind)'), 'the shared row patch updates kind classes through stable toggles');
    assert.ok(/function fileExplorerSyncTargetDirs\(plan\)[\s\S]*pathIsInsideDirectory\(path, root\)/.test(source)
      && !/function fileExplorerSyncTargetDirs\(plan\)[\s\S]{0,500}dirs\.filter\(path => !dirs\.some/.test(source), 'Finder Sync stars every affected directory under the visible root instead of pruning ancestors');
    assert.ok(source.includes("marker.className = 'file-tree-sync-target'")
      && /function applyFileExplorerSessionHighlightRow\([\s\S]*updateFileTreeSyncTargetMarker\(row, isSyncTarget, sets\.syncTargetTitle/.test(source), 'Finder Sync star is a real row marker with localized title updates');
    assert.ok(source.includes("'is-symlink': entry.is_symlink === true"), 'the Finder view model flags symlinks');
    assert.ok(source.includes("'symlink-broken': entry.kind === 'symlink-broken'"), 'the Finder view model flags broken symlinks');
    assert.ok(/entry\.is_symlink === true && entry\.symlink_target[\s\S]{0,160}→ \$\{entry\.symlink_target\}/.test(source), 'a symlink row title shows name → target');
    // The target renders INLINE in the row name ("name → target"), rel or abs as stored.
    const api = loadYomux();
    const linkFile = api.fileTreeDisplayParts('/repo/link', {kind: 'file', name: 'link', is_symlink: true, symlink_target: '../real/path.txt'});
    assert.equal(linkFile.text, 'link → ../real/path.txt', 'inline text shows name → target');
    assert.ok(linkFile.html.includes('file-tree-symlink-target') && linkFile.html.includes('→ ../real/path.txt'), 'inline target is its own dimmed span');
    const linkDir = api.fileTreeDisplayParts('/repo/ld', {kind: 'dir', name: 'ld', is_symlink: true, symlink_target: '/abs/target'});
    assert.ok(linkDir.text.includes('ld → /abs/target'), 'a symlinked dir shows its absolute target inline');
    const plain = api.fileTreeDisplayParts('/repo/f.txt', {kind: 'file', name: 'f.txt'});
    assert.ok(!plain.text.includes('→'), 'a non-symlink has no target suffix');
    const css = fs.readFileSync('static/yomux.css', 'utf8');
    assert.ok(/\.file-tree-row\.is-symlink > \.file-tree-icon::after\s*\{[^}]*content:\s*"↪"/.test(css), 'the symlink icon gets an arrow-badge overlay');
    assert.ok(/\.file-tree-row\.symlink-broken[^{]*\.file-tree-icon::after\s*\{[^}]*color:\s*var\(--bad\)/.test(css), 'a broken symlink badge is red (token)');
    assert.ok(/\.file-tree-row\.symlink-broken[^{]*\.file-tree-name\s*\{[^}]*line-through/.test(css), 'a broken symlink name is struck through');
  });

  test('pane tab drop placement handles rows edges and no-ops', () => {
    const api = loadYomux();
    const strip = tabStrip([
      tabElement('1', 100, 100),
      tabElement('2', 203, 100),
      tabElement('3', 306, 100),
    ]);

    assert.deepStrictEqual(canonical(api.paneTabDropPlacement(strip, {clientX: 110, clientY: 8}, '9')), {index: 0, x: 2, y: 0, height: 27, noop: false});
    assert.deepStrictEqual(canonical(api.paneTabDropPlacement(strip, {clientX: 225, clientY: 8}, '9')), {index: 1, x: 103, y: 0, height: 27, noop: false});
    assert.deepStrictEqual(canonical(api.paneTabDropPlacement(strip, {clientX: 390, clientY: 8}, '9')), {index: 3, x: 304, y: 0, height: 27, noop: false});
    assert.deepStrictEqual(canonical(api.paneTabDropPlacement(strip, {clientX: 225, clientY: 8}, '2')), {index: 1, x: 206, y: 0, height: 27, noop: true});
    assert.deepStrictEqual(canonical(api.paneTabDropPlacement(tabStrip([]), {clientX: 180, clientY: 8}, '9')), {index: 0, x: 80, y: 0, height: 28, noop: false});
    assert.equal(api.paneTabDropIndex(strip, {clientX: 225, clientY: 8}, '9'), 1);

    const multiLineStrip = tabStrip([
      tabElement('1', 100, 100, 0),
      tabElement('2', 203, 100, 0),
      tabElement('3', 100, 100, 30),
      tabElement('4', 203, 100, 30),
    ]);
    multiLineStrip.rect = {left: 100, right: 406, top: 0, bottom: 58, width: 306, height: 58};
    assert.deepStrictEqual(canonical(api.paneTabDropPlacement(multiLineStrip, {clientX: 110, clientY: 38}, '9')), {index: 2, x: 2, y: 30, height: 27, noop: false});
    assert.deepStrictEqual(canonical(api.paneTabDropPlacement(multiLineStrip, {clientX: 225, clientY: 38}, '9')), {index: 3, x: 103, y: 30, height: 27, noop: false});
  });

  test('theme menu and appearance settings apply shared choices', () => {
    // View -> Theme is a submenu of discrete System/Dark/Light one-click items.
    const api = loadYomux('', ['1']);
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    const themeSubmenu = api.appMenuTree()
      .flatMap(menu => Array.isArray(menu.items) ? menu.items : [])
      .find(item => item.type === 'submenu' && item.label === 'Theme');
    assert.ok(themeSubmenu, '#24: View has a Theme submenu');
    const themeLabels = themeSubmenu.items.filter(item => item.type === 'command').map(item => item.label);
    assert.deepStrictEqual([...themeLabels], ['System', 'Dark', 'Light'], '#24: Theme submenu offers System/Dark/Light as discrete one-click items');
    assert.ok(themeSubmenu.items.some(item => item.label === 'Dark' && item.checked !== undefined), '#24: Theme items carry a checked state for the current mode');
    // The active marker tracks the LIVE theme (regression: normalizeGlobalThemeMode() with no arg used to
    // always return 'dark', so Dark stayed marked even after switching to Light).
    const themeCheckedFor = mode => {
      api.setGlobalThemeModeForTest(mode);
      return api.appMenuTree()
        .flatMap(menu => Array.isArray(menu.items) ? menu.items : [])
        .find(item => item.type === 'submenu' && item.label === 'Theme')
        .items.filter(item => item.checked === true).map(item => item.label);
    };
    assert.deepStrictEqual([...themeCheckedFor('light')], ['Light'], 'theme marker: only Light is checked when light is the live mode');
    assert.deepStrictEqual([...themeCheckedFor('dark')], ['Dark'], 'theme marker: only Dark is checked when dark is the live mode');
    assert.deepStrictEqual([...themeCheckedFor('system')], ['System'], 'theme marker: only System is checked when system is the live mode');
    // setGlobalThemeMode rebuilds the menu bar so the marker updates immediately (not on the next poll).
    assert.ok(/function setGlobalThemeMode[\s\S]*?applyGlobalThemeMode\([^)]*\);\s*renderSessionButtons\(\)/.test(source), 'setGlobalThemeMode re-renders the menu bar so the active marker updates at once');
    // #258: picking a theme APPLIES it live (the menu used to only save the patch).
    // #258: the theme applies live (body.theme-* flips), now via the shared apply+save helper that both
    // the one-click Theme submenu and the View cycle delegate to.
    assert.ok(/function applyAndSaveGlobalTheme[\s\S]*?globalThemeMode = next;\s*applyGlobalThemeMode\(\{updateEditor: true, updateTerminals: true\}\)/.test(source), '#258: applyAndSaveGlobalTheme applies the theme live');
    assert.ok(/function setGlobalThemeMode\(mode\)\s*\{\s*return applyAndSaveGlobalTheme\(normalizeGlobalThemeMode\(mode\)\)/.test(source), '#258: setGlobalThemeMode delegates to the shared apply+save helper');
    assert.ok(/function cycleGlobalThemeSetting\(\)\s*\{\s*return applyAndSaveGlobalTheme\(nextGlobalThemeMode\(\)\)/.test(source), '#258: cycleGlobalThemeSetting delegates to the shared apply+save helper');
    // #261: the View menu no longer PINS the terminal palette — it just follows the app (follow-app stays).
    assert.equal(/function setGlobalThemeMode[\s\S]*?patch\.appearance\.terminal_theme/.test(source), false, '#261: setGlobalThemeMode no longer pins appearance.terminal_theme');
    assert.equal(/function cycleGlobalThemeSetting[\s\S]*?patch\.appearance\.terminal_theme/.test(source), false, '#261: cycleGlobalThemeSetting no longer pins appearance.terminal_theme');
    // Active-terminal cursor: the focused pane's terminal shows the configured cursor color.
    assert.ok(/const DEFAULT_CURSOR_COLOR\s*=\s*'yellow'/.test(source), 'active-terminal cursor: yellow remains the default cursor color');
    assert.ok(/const UI_COLOR_PRESETS\s*=\s*\{[\s\S]*yellow:\s*\{labelKey:\s*'pref\.appearance\.active_color\.yellow',\s*inverseColor:\s*'blue',\s*cursorLabelKey:\s*'pref\.appearance\.editor_cursor_color\.neon-yellow',\s*cursor:\s*\{dark:\s*'#ffea00',\s*light:\s*'#9a6700'\}/.test(source), 'active-terminal cursor: bright yellow cursor color lives in the shared UI color parent with a light-mode variant');
    assert.ok(/function terminalCursorColorsForSession[\s\S]*?badConnectionCursorStateActive\(\)[\s\S]*?terminalThemeWithBadConnectionCursor\(\{\}\)[\s\S]*?session === focusedPanelItem \? activeTerminalCursorColorForTheme\(\) : displayTheme\.cursor[\s\S]*?cursorAccent: displayTheme\.cursorAccent/.test(source), 'active-terminal cursor: focused and unfocused sessions get complete display cursor pairs unless bad connection owns the cursor');
    assert.ok(/function terminalThemeForSession[\s\S]*?return \{\.\.\.theme, \.\.\.terminalCursorColorsForSession\(session, theme\)\}/.test(source), 'active-terminal cursor: every terminal theme derives its cursor and cursorAccent from the shared cursor owner');
    assert.ok(/item\.term\.options\.cursorBlink = terminalCursorBlinkEnabled\(\)[\s\S]*?item\.term\.options\.theme = terminalThemeForSession\(session, renderTheme\)/.test(source), 'active-terminal cursor: applyTerminalRuntimeSettings updates blink state and themes the active terminal with the configured render cursor color');
    assert.ok(/cursorBlink: typeof terminalCursorBlinkEnabled === 'function' \? terminalCursorBlinkEnabled\(\) : true/.test(source) && /theme: terminalThemeForSession\(session, renderTheme\)/.test(source), 'active-terminal cursor: a newly-created terminal uses shared blink/theme cursor helpers');
    assert.ok(/function refreshActiveTerminalCursor[\s\S]*?item\.term\.options\.cursorBlink = !badConnection/.test(source), 'active-terminal cursor: connection changes can disable cursor blinking without a full terminal rebuild');
    assert.ok(/function updatePanelInactiveOverlays[\s\S]*?refreshActiveTerminalCursor\(\{defer: true\}\)/.test(source), 'active-terminal cursor: focus changes defer renderer theme work until after the first paint');
  });

  test('recent agents sort and render tmux activity consistently', () => {
    const api = loadYomux('', ['1', '2']);
    api.setDocumentTitleNowForTest(200000);
    api.setTmuxSignalStateForTest({
      windows: [
        {
          key: '1:0',
          session: '1',
          window_index: '0',
          activity_ts: 190,
          bell_flag: true,
          silence_flag: true,
          active_clients: 2,
          active_clients_list: 'client-a,client-b',
          active_client_details: [{name: 'client-a', user: 'keiven'}, {name: 'client-b', user: 'viewer'}],
          zoomed: true,
          layout: 'layout-host',
          visible_layout: 'visible-layout-host',
          panes: [{
            window_key: '1:0',
            session: '1',
            window_index: '0',
            pane_index: '0',
            target: '%11',
            pane_id: '%11',
            current_path: '/home/tester/live-project',
            current_command: 'codex',
            mode: 'copy-mode',
            in_mode: true,
            input_off: true,
            synchronized: true,
            dead: true,
            dead_status: 9,
          }],
        },
        {
          key: '2:0',
          session: '2',
          window_index: '0',
          activity_ts: 10,
          panes: [{
            window_key: '2:0',
            session: '2',
            window_index: '0',
            pane_index: '0',
            target: '%22',
            pane_id: '%22',
            current_path: '/home/tester/old-project',
            current_command: 'claude',
          }],
        },
      ],
    });
    api.setActivitySummaryPayloadForTest({
      agents: [{
        label: "session '2' 0:claude",
        session: '2',
        window: '0',
        window_label: '0:claude',
        pane: '0',
        pane_target: '%22',
        agent_kind: 'claude',
        cwd: '/home/tester/old-project',
        transcript: '/tmp/claude.jsonl',
        sort_ts: 999,
      }, {
        label: "session '1' 0:codex",
        session: '1',
        window: '0',
        window_label: '0:codex',
        pane: '0',
        pane_target: '%11',
        agent_kind: 'codex',
        cwd: '/home/tester/project',
        transcript: '/tmp/codex.jsonl',
      }],
    });
    const html = api.yoagentRecentAgentsHtmlForTest();
    assert.ok(html.includes('agent exited (status 9)'), 'recent agents surface dead tmux agent status');
    assert.ok(html.indexOf('session 1') < html.indexOf('session 2'), 'tmux sub-window activity sorts recent agents ahead of stale backend order');
    assert.ok(html.includes('yoagent-recent-agent tmux-idle'), 'old tmux sub-window activity dims idle recent-agent rows');
    assert.ok(html.includes('signal-bell') && html.includes('signal-silence'), 'recent agents surface tmux bell and silence signal chips');
    assert.ok(html.includes('signal-presence') && html.includes('2 viewers'), 'recent agents surface tmux active-client presence');
    assert.ok(html.includes('signal-zoom') && html.includes('zoom'), 'recent agents surface tmux zoom state');
    assert.ok(html.includes('/home/tester/live-project'), 'recent agents prefer live tmux pane_current_path');
    assert.ok(html.includes('client-a') && html.includes('layout-host') && html.includes('visible-layout-host'), 'recent agent title includes tmux viewer and layout details');
    assert.ok(html.includes('copy-mode') && html.includes('read-only') && html.includes('sync'), 'recent agents surface pane mode/read-only/sync chips');
    assert.ok(html.includes('data-yomux-agent-restart="codex"'), 'dead agent row exposes the canonical restart attribute');
    assert.ok(!html.includes('data-yolomux-agent-restart='), 'dead agent row does not emit the retired restart attribute');
    assert.ok(html.includes('tmux'), 'recent agents prefer tmux recency text when window_activity is available');
  });

  test('YO!Agent shortcut creates and reuses a right pane', () => {
    const api = loadYomux('', ['1', '2']);
    api.rememberFileExplorerOpenIntentForTest(false);
    const single = api.emptyLayoutSlots();
    single[api.layoutTreeKey] = api.leafNode('left');
    single.left = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(single);
    assert.equal(api.rightmostExistingPaneSlot(), null, 'single-pane layout has no existing right pane');
    api.openYoagentRightPane();
    let serialized = api.serialize(api.currentSlots());
    const paneList = value => Object.values(value.panes).filter(Boolean).map(canonical);
    const hasPane = (panes, expected) => panes.some(pane => JSON.stringify(pane) === JSON.stringify(expected));
    assert.equal(serialized.tree.split, 'row', 'Cmd+Alt+B creates a right pane from a single-pane layout');
    assert.ok(hasPane(paneList(serialized), {tabs: ['1'], active: '1'}), 'single-pane shortcut keeps the tmux tab alone');
    assert.ok(hasPane(paneList(serialized), {tabs: ['__yoagent__'], active: '__yoagent__'}), 'single-pane shortcut creates a separate YO!Agent pane');

    api.rememberFileExplorerOpenIntentForTest(true);
    const finderSingle = api.emptyLayoutSlots();
    finderSingle[api.layoutTreeKey] = api.splitNode('row', api.leafNode('slot1'), api.leafNode('left'), 22);
    finderSingle.slot1 = api.paneStateWithTabs([api.finderItemId, api.differItemId, api.tabberItemId], api.finderItemId);
    finderSingle.left = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(finderSingle);
    assert.equal(api.rightmostExistingPaneSlot(), null, 'Finder plus one content pane does not count as an existing right pane');
    api.openYoagentRightPane();
    serialized = api.serialize(api.currentSlots());
    const finderSinglePanes = Object.values(serialized.panes).map(canonical);
    assert.ok(hasPane(finderSinglePanes, {tabs: ['1'], active: '1'}), 'Finder-docked single content pane keeps the tmux tab alone');
    assert.ok(hasPane(finderSinglePanes, {tabs: [api.finderItemId, api.differItemId, api.tabberItemId], active: api.finderItemId}), 'Finder-docked single content pane keeps the independent file-surface triplet together');
    assert.ok(hasPane(finderSinglePanes, {tabs: ['__yoagent__'], active: '__yoagent__'}), 'Finder-docked single content pane creates a separate YO!Agent pane');

    api.rememberFileExplorerOpenIntentForTest(false);
    const split = api.emptyLayoutSlots();
    split[api.layoutTreeKey] = api.splitNode('row', api.leafNode('left'), api.leafNode('slot1'), 50);
    split.left = api.paneStateWithTabs(['2', '__yoagent__'], '2');
    split.slot1 = api.paneStateWithTabs(['1'], '1');
    api.setLayoutSlotsForTest(split);
    assert.equal(api.rightmostExistingPaneSlot(), 'slot1', 'right-pane detection uses the layout tree, not only literal right slot names');
    api.openYoagentRightPane();
    serialized = api.serialize(api.currentSlots());
    const splitPanes = paneList(serialized);
    assert.ok(hasPane(splitPanes, {tabs: ['2'], active: '2'}), `existing split removes YO!Agent from the source pane: ${JSON.stringify(splitPanes)}`);
    assert.ok(hasPane(splitPanes, {tabs: ['1', '__yoagent__'], active: '__yoagent__'}), `existing split places YO!Agent into the right pane: ${JSON.stringify(splitPanes)}`);
  });

  test('file search deduplicates paths and symlink aliases', () => {
    const api = loadYomux('', ['1']);
    const deduped = api.dedupeFileSearchResults([
      {path: '/a/notes/ABC-1842.md', realpath: '/a/notes/ABC-1842.md', size: 100},
      {path: '/b/notes/ABC-1842.md', realpath: '/b/notes/ABC-1842.md', size: 100},
      {path: '/c/ABC-1842.md', realpath: '/c/ABC-1842.md', size: 250},
      {path: '/a/notes/ABC-1842.md', realpath: '/a/notes/ABC-1842.md', size: 100},
      {path: '/d/link.md', realpath: '/a/notes/ABC-1842.md', size: 100},              // symlink overlap -> folded
    ]).map(file => file.path);
    assert.deepStrictEqual([...deduped], ['/a/notes/ABC-1842.md', '/b/notes/ABC-1842.md', '/c/ABC-1842.md'], '#25: exact paths and aliases fold; distinct same-size files survive');
    // Unknown-size hits dedupe only by path/realpath (never collapse two same-name unknown-size files).
    const unknown = api.dedupeFileSearchResults([
      {path: '/x/a.md', realpath: '/x/a.md'},
      {path: '/y/a.md', realpath: '/y/a.md'},
    ]).map(file => file.path);
    assert.deepStrictEqual([...unknown], ['/x/a.md', '/y/a.md'], '#25: unknown-size same-name files are not collapsed');
  });

  test('Markdown normalization keeps lists tight and paragraphs bounded', () => {
    // the yoagent markdown normalizer tightens loose lists / collapses blank-line runs.
    const api = loadYomux('', ['1']);
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    assert.equal(api.yoagentTightMarkdown('- a\n\n- b\n\n- c'), '- a\n- b\n- c', '#129: blank lines between adjacent list items are stripped (tight list)');
    assert.equal(api.yoagentTightMarkdown('1. a\n\n2. b'), '1. a\n2. b', '#129: ordered-list item gaps are stripped too');
    assert.equal(api.yoagentTightMarkdown('lead\n\n\n\nmore'), 'lead\n\nmore', '#129: runs of 2+ blank lines collapse to one');
    assert.equal(api.yoagentTightMarkdown('- a\n\nparagraph'), '- a\n\nparagraph', '#129: a blank line before a NON-list paragraph is preserved');
    // The chat assistant path also runs the tightener (not just the summary path).
    assert.ok(/renderMarkdownPreviewInto\(body, yoagentTightMarkdown\(/.test(source), '#129: the chat assistant body is tightened before rendering');
    // yoagentInlineMarkdown folds in the tightening (heading downgrade + tight lists).
    assert.equal(api.yoagentInlineMarkdown('## H\n\n- a\n\n- b'), '**H**\n\n- a\n- b', '#129: inline-markdown downgrades headings AND tightens the list');
    // a <p> inside an <li> carries no margin so loose lists render tight.
    assert.ok(/\.markdown-body li > p\s*\{[^}]*margin:\s*0/.test(fs.readFileSync('static/yomux.css', 'utf8')), '#128: .markdown-body li > p has zero margin');
  });

  test('Markdown relative paths normalize safely', () => {
    // the markdown-preview relative-link path normalizer + the in-pane link handler.
    const api = loadYomux('', ['1']);
    assert.equal(api.joinAndNormalize('/a/b/c', './x.md'), '/a/b/c/x.md', '#133: ./ resolves against the base dir');
    assert.equal(api.joinAndNormalize('/a/b/c', '../y/z.md'), '/a/b/y/z.md', '#133: ../ pops a segment');
    assert.equal(api.joinAndNormalize('/a/b', 'bare.md'), '/a/b/bare.md', '#133: a bare name resolves against the base dir');
    assert.equal(api.joinAndNormalize('/a/b', '/abs/x.md'), '/abs/x.md', '#133: an absolute rel ignores the base');
    assert.equal(api.joinAndNormalize('/a/b/c', '../../top.md'), '/a/top.md', '#133: multiple ../ collapse');
    const src = fs.readFileSync('static/yomux.js', 'utf8');
    // One path resolver routes file:// + relative Markdown links through the editor while explicit
    // external links retain browser navigation; context-menu actions use that same resolver.
    assert.ok(/function handleMarkdownPreviewLinkClick/.test(src), '#133: the markdown-preview link handler exists');
    assert.ok(/anchor\.getAttribute\('href'\)/.test(src), '#133: the handler reads the raw href attribute');
    assert.ok(/function localPathFromFileHref/.test(src), '#133: file:// preview links are converted to server-side paths');
    assert.ok(/function markdownPreviewLinkTarget\(markdownPath, value, basePath = ''\)[\s\S]*localPathFromFileHref\(href\)/.test(src), '#133: file:// and relative links share one source-aware resolver');
    assert.ok(/function markdownPreviewLinkContextMenuOptions\([\s\S]*openMarkdownPreviewPathLink\(markdownPath, target\.path\)/.test(src), '#133: local link context actions route through the same editor-opening path');
    assert.ok(/if \(target\.kind === 'external'\)[\s\S]*window\.open\(anchor\.href, '_blank', 'noopener,noreferrer'\)/.test(src), '#133: explicit external links open in a new tab');
    assert.ok(/openFileInEditor\(resolved, basenameOf\(resolved\), \{[\s\S]*?viewMode: editorPreviewModeAvailable\(resolved\) \? 'preview' : 'edit'/.test(src), '#133: preview-capable file links open in preview (md/html), else edit');
    assert.ok(/t\('preview\.openFailed'/.test(src), "#133: a failed open surfaces a toast");
    // The handler is wired ONLY to the file-editor preview (path provided), not to yoagent bodies.
    assert.ok(/renderMarkdownPreviewInto\(container, text, path, \{context, readOnly: state \? state\._shareActive === true \|\| !fileEditorStateWritable\(state\) : false(?:, snapshot)?\}\)/.test(src), '#133: the file-editor preview strategy threads the owning path, preview context, and shared or historical read-only state; yoagent bodies pass no path');
  });

  test('theme preference radios localize and select one value', () => {
    // #260: the Global color theme field renders plain RADIO buttons (replaced the macOS-style cards).
    const api = loadYomux('', ['1']);
    api.setActiveLocaleForTest('en');
    api.setClientSettingsPatchForTest({appearance: {theme: 'light'}});
    const html = api.preferencesPanelHtmlForTest('');
    for (const v of ['system', 'dark', 'light']) {
      assert.ok(new RegExp(`<input type="radio"[^>]*value="${v}"[^>]*data-setting-path="appearance\\.theme"`).test(html), `#260: a ${v} theme radio renders`);
    }
    assert.ok(/role="radiogroup"/.test(html), '#260: the theme radios render as a radiogroup');
    assert.ok(/value="light"[^>]*data-setting-path="appearance\.theme"[^>]*checked/.test(html), '#260: the active theme (light) radio is checked');
    assert.equal((html.match(/type="radio"[^>]*data-setting-path="appearance\.theme"[^>]*checked/g) || []).length, 1, '#260: exactly one theme radio is checked');
    assert.equal(html.includes('data-theme-card'), false, '#260: no macOS-style theme-card markup remains');
    assert.equal(/<select[^>]*data-setting-path="appearance\.theme"/.test(html), false, '#260: the theme field is radios, not a <select>');
    const themeSrc = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(/if \(path === 'appearance\.theme'\) \{\s*globalThemeMode = normalizeGlobalThemeMode\(value\);\s*applyGlobalThemeMode/.test(themeSrc), '#260: changing the theme radio applies the theme live (via savePreferenceControl)');
    const themeCss = fs.readFileSync('static/yomux.css', 'utf8');
    assert.ok(/\.preferences-radio-group\s*\{/.test(themeCss), '#260: the radio group has styling');
    assert.equal(/\.theme-card-system/.test(themeCss), false, '#260: the old theme-card CSS is gone');
  });

  test('preview and editor font preferences render and apply', () => {
    // Editor and preview font sizes stay paired even when global synchronization is disabled.
    const api = loadYomux('', ['1']);
    api.setActiveLocaleForTest('en');
    api.setClientSettingsPayloadPatchForTest({localeKeyOverrides: {'appearance.preview_font_size': {label: 'common.previewFontSize'}}});
    api.setClientSettingsPatchForTest({appearance: {sync_font_sizes: false, editor_font_size: 18, preview_font_size: 19}});
    const html = api.preferencesPanelHtmlForTest('');
    assert.ok(/data-preference-section="sizes"[\s\S]*data-setting-path="appearance\.preview_font_size"/.test(html), 'preview font size renders in Sizes preferences');
    assert.ok(html.includes('Preview font size'), 'preview font size preference has a label');
    assert.ok(/data-setting-path="appearance\.editor_font_size"[^>]*value="18"/.test(html), 'editor font size renders its configured value');
    assert.ok(/data-setting-path="appearance\.preview_font_size"[^>]*value="18"/.test(html), 'preview font size follows the editor value when stored values differ');
    const source = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(source.includes("setEditorAndPreviewFontSizes(numberSetting('appearance.editor_font_size', 14));"), 'editor and preview font sizes share their settings-load owner');
    assert.ok(source.includes("root.setProperty('--editor-preview-font-size'"), 'preview font size writes its own CSS variable');
    assert.ok(source.includes('class="file-editor-preview-font-panel"'), 'preview toolbar includes a font-size control group');
    assert.ok(source.includes('data-editor-preview-font-step="-1"'), 'preview toolbar includes a decrease button');
    assert.ok(source.includes('data-editor-preview-font-step="1"'), 'preview toolbar includes an increase button');
    assert.ok(source.includes("saveSettingsPatch(settingPatchForPath('appearance.preview_font_size', next))"), 'preview font toolbar persists both paired settings');
    assert.ok(/step < 0 && value <= 6\) \|\| \(step > 0 && value >= 28/.test(source), 'preview font controls use the editor font range');
    const css = fs.readFileSync('static/yomux.css', 'utf8');
    assert.ok(/\.file-editor-preview-pane,\s*\n\.file-editor-preview-pane-panel\s*\{[^}]*font-size:\s*var\(--editor-preview-font-size\)/.test(css), 'rendered and split preview panes share the preview font variable owner');
    assert.ok(/\.file-editor-raw-panel\s*\{[^}]*font-size:\s*var\(--editor-font-size\)/.test(css), 'raw editor pane keeps the editor font variable');
    assert.equal(serverSettingsSchema.DEFAULT_SETTINGS.appearance.preview_font_size, 14, 'preview font size default is 14');
    assert.deepEqual(serverSettingsSchema.SETTING_LIMITS['appearance.preview_font_size'], [6, 28], 'preview font size has the same limit as editor font size');
  });

  test('locale resolution and runtime relocalization stay complete', () => {
    // Phase 1: the topbar language switcher + system-locale resolution.
    const api = loadYomux('', ['1']);
    // Explicit prefs and the server-resolved system locale both come from the bootstrap registry.
    assert.equal(api.resolveLocalePref('zh-Hant'), 'zh-Hant', 'Phase 1: an explicit locale pref resolves to itself');
    assert.equal(api.resolveLocalePref('zh-Hans'), 'zh-Hans', 'Phase 1: Simplified Chinese resolves to itself');
    assert.equal(api.resolveLocalePref('en'), 'en', 'Phase 1: English resolves to itself');
    assert.equal(api.resolveLocalePref('system'), 'en', 'Phase 1: system falls back to en without a browser locale');
    assert.equal(api.i18nNormalizeLocale('PT-br'), 'pt-BR', 'registry normalization canonicalizes case variants');
    assert.equal(api.i18nNormalizeLocale('../../outside'), 'en', 'registry normalization rejects unsupported/path-shaped locale values');
    // The switcher choices: system + shipped locales in product-priority order + pseudo, endonym-labeled.
    const choices = api.i18nLocaleChoices();
    assert.deepEqual(choices.map(c => c.value), ['system', 'en', 'zh-Hant', 'zh-Hans', 'ja', 'ko', 'es', 'de', 'fr', 'it', 'pt-BR', 'pl', 'nl', 'he', 'ar', 'ru', 'hi', 'vi', 'th', 'tr', 'en-XA'], 'Phase 1/2/4: the locale choices are ordered with all shipped locales then pseudo');
    assert.equal(choices.find(c => c.value === 'de').label, 'Deutsch', 'Phase 2: German is labeled with its endonym');
    assert.equal(choices.find(c => c.value === 'ru').label, 'Русский', 'Phase 2: Russian is labeled with its endonym');
    assert.equal(choices.find(c => c.value === 'ar').label, 'العربية', 'Phase 2: Arabic is labeled with its endonym');
    assert.equal(choices.find(c => c.value === 'he').label, 'עברית', 'Hebrew is labeled with its endonym');
    assert.equal(choices.find(c => c.value === 'vi').label, 'Tiếng Việt', 'Vietnamese is labeled with its endonym');
    assert.equal(choices.find(c => c.value === 'th').label, 'ไทย', 'Thai is labeled with its endonym');
    assert.equal(choices.find(c => c.value === 'tr').label, 'Türkçe', 'Turkish is labeled with its endonym');
    assert.equal(choices.find(c => c.value === 'nl').label, 'Nederlands', 'Dutch is labeled with its endonym');
    assert.equal(choices.find(c => c.value === 'pl').label, 'Polski', 'Polish is labeled with its endonym');
    assert.equal(choices.find(c => c.value === 'it').label, 'Italiano', 'Italian is labeled with its endonym');
    for (const loc of ['de', 'fr', 'pt-BR', 'ru', 'ko', 'hi', 'ar', 'he', 'vi', 'th', 'tr', 'nl', 'pl', 'it']) {
      assert.equal(api.resolveLocalePref(loc), loc, `Phase 2: ${loc} resolves to itself`);
    }
    // RTL: Arabic and Hebrew are detected as right-to-left; LTR locales are not.
    assert.equal(api.i18nIsRtl('ar'), true, 'Phase 2: ar is RTL');
    assert.equal(api.i18nIsRtl('he'), true, 'he is RTL');
    assert.equal(api.i18nIsRtl('de'), false, 'Phase 2: de is LTR');
    // applyLocale flips document.dir; the build CSS uses logical flow properties so RTL mirrors.
    const rtlSrc = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(/document\.documentElement\.setAttribute\('dir', i18nIsRtl\(next\) \? 'rtl' : 'ltr'\)/.test(rtlSrc), 'Phase 2: applyLocale sets the document direction for RTL locales');
    // A language switch must repaint Finder's static toolbar chrome through the same TAB_TYPES
    // relocalization registry as every other mounted pane.
    const i18nRegistrySource = fs.readFileSync('static_src/js/yomux/05_i18n.js', 'utf8');
    const tabTypesSource = fs.readFileSync('static_src/js/yomux/00_bootstrap_state.js', 'utf8');
    const finderLocaleSource = fs.readFileSync('static_src/js/yomux/45_file_explorer_actions.js', 'utf8');
    const dockviewLocaleSource = fs.readFileSync('static_src/js/yomux/75_dockview_layout.js', 'utf8');
    assert.ok(/key:\s*'finder'[\s\S]*relocalize:\s*\(\) => relocalizeFileExplorerPanels\(\)[\s\S]*key:\s*'differ'[\s\S]*relocalize:\s*\(\) => relocalizeFileExplorerPanels\(\)[\s\S]*key:\s*'tabber'[\s\S]*relocalize:\s*\(\) => relocalizeFileExplorerPanels\(\)/.test(tabTypesSource), 'Finder, Differ, and Tabber register one shared locale repaint with TAB_TYPES');
    assert.ok(/function rerenderForLocale\(options = \{\}\)[\s\S]*relocalizeMountedPanels\(options\)[\s\S]*localeGlobalSurfaceHooks\.forEach/.test(i18nRegistrySource), 'rerenderForLocale uses shared locale registries instead of a Finder-specific branch');
    assert.ok(/function relocalizeFileExplorerPanels\(\)[\s\S]*?fileSurfaceItems\.filter[\s\S]*?mounted\.forEach\(removePanelForItem\)[\s\S]*?mounted\.every\(item => dockviewRemountPanel\(item\)\)[\s\S]*?renderPanels\(/.test(finderLocaleSource), 'relocalizeFileExplorerPanels evicts then remounts every mounted file surface through its shared renderer');
    assert.ok(/function dockviewRemountPanel\(item\)[\s\S]*?getPanel\?\.\(item\)[\s\S]*?updateParameters/.test(dockviewLocaleSource), 'Dockview panel replacement reuses the registered renderer update path when the layout signature is unchanged');
    const rtlCss = fs.readFileSync('static/yomux.css', 'utf8');
    assert.equal(/(^|[^-])(margin|padding|border)-(left|right):/m.test(rtlCss.replace(/[a-z-]*-(left|right)-radius/g, '')), false, 'Phase 2: flow-spacing CSS uses logical (inline) properties, not physical left/right, so RTL mirrors');
    assert.ok(rtlCss.includes('margin-inline-start:') && rtlCss.includes('padding-inline-start:'), 'Phase 2: the CSS uses logical inline properties');
    assert.equal(choices.find(c => c.value === 'es').label, 'Español', 'Phase 1: Spanish is labeled with its endonym');
    assert.equal(choices.find(c => c.value === 'ja').label, '日本語', 'Phase 1: Japanese is labeled with its endonym');
    assert.ok(choices.findIndex(c => c.value === 'ko') === choices.findIndex(c => c.value === 'ja') + 1, 'Korean appears immediately after Japanese');
    assert.deepEqual(['de', 'fr', 'it', 'pt-BR', 'pl', 'nl'].map(loc => choices[choices.findIndex(c => c.value === 'de') + ['de', 'fr', 'it', 'pt-BR', 'pl', 'nl'].indexOf(loc)]?.value), ['de', 'fr', 'it', 'pt-BR', 'pl', 'nl'], 'German, French, Italian, Portuguese, Polish, and Dutch are grouped together');
    assert.ok(choices.findIndex(c => c.value === 'he') === choices.findIndex(c => c.value === 'nl') + 1, 'Hebrew appears immediately after Dutch');
    assert.equal(api.resolveLocalePref('es'), 'es', 'Phase 1: Spanish resolves to itself');
    assert.equal(api.resolveLocalePref('ja'), 'ja', 'Phase 1: Japanese resolves to itself');
    assert.equal(choices.find(c => c.value === 'zh-Hant').label, '繁體中文', 'Phase 1: Traditional Chinese is labeled with its endonym');
    assert.equal(choices.find(c => c.value === 'zh-Hans').label, '简体中文', 'Phase 1: Simplified Chinese is labeled with its endonym');
    const src = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(/function createTopbarRightTools\(\)[\s\S]*?createTopbarLanguageSwitcher\(\)/.test(src) && /sessionButtons\.appendChild\(createTopbarRightTools\(\)\)/.test(src), 'Phase 1: the topbar renders the language switcher through its shared right-side group');
    assert.ok(/function createTopbarLanguageSwitcher[\s\S]*?applyLocale\(resolveLocalePref\(value\)\)[\s\S]*?saveSettingsPatch\(settingPatch\('general\.language', value\)\)/.test(src), 'Phase 1: the switcher applies the locale optimistically AND saves general.language (same setting as Preferences)');
    assert.ok(/const localeGlobalSurfaceHooks[\s\S]*renderSessionButtons\(\{force: true\}\)/.test(i18nRegistrySource), 'Phase 1: the topbar registers its forced locale repaint with the shared global-surface hooks');
    assert.ok(src.includes("active.matches?.('select, input, .topbar-language, .app-menu-button')") && /function renderSessionButtons[\s\S]*?topbarControlIsActive\(\)/.test(src), 'the topbar does not rebuild while a topbar control is focused/open');
    assert.ok(/function resolveLocalePref\(pref\)[\s\S]*i18nLocaleRegistry\.systemLocale/.test(src), 'Phase 1: system uses the server-resolved locale from the shared registry');
    assert.equal(/navigator\.language|nav\.startsWith\('zh'\)/.test(i18nRegistrySource), false, 'the client carries no parallel browser-language classifier');
    assert.ok(/function tmuxSessionNameError\(name\)[\s\S]*rename\.error\.required[\s\S]*rename\.error\.tooLong[\s\S]*rename\.error\.invalidChars/.test(src), 'session rename validation errors use locale keys');
    assert.ok(/function dropActionDisplayLabel\(action\)[\s\S]*action\.labelKey[\s\S]*t\(action\.labelKey\)/.test(src), 'drop action display labels use locale keys while canonical labels remain stable');
    assert.ok(/function showTerminalDropSuggestions[\s\S]*t\('drop\.pathInserted'\)[\s\S]*tPlural\('drop\.files'[\s\S]*t\('drop\.suggestionHint'/.test(src), 'terminal drop suggestion header is localized');
    assert.ok(/async function showContext\(session\)[\s\S]*transcript\.tailTitle/.test(src), 'transcript tail modal title is localized');
    assert.ok(/\.topbar-language\s*\{/.test(fs.readFileSync('static/yomux.css', 'utf8')), 'Phase 1: the language switcher has topbar styling');
    // #256: topbar theme switcher (auto/dark/light) mirrors the language switcher and sits right of it;
    // order ends Language, Theme, Activity (activity pinned far-right).
    // #257: the topbar theme and distributed-owner controls were removed. Language and Activity
    // remain in the right group, with Activity pinned at the far right.
    assert.ok(/function createTopbarCenterTools\(\)[^}]*group\.append\(createTopbarNav\(\)\);\s*if \(!bootstrap\.guestWorkspace\) group\.append\(createTopbarTabberToggle\(\)\);\s*group\.append\(createTopbarSearch\(\)\)/.test(src) && /function createTopbarRightTools\(\)[\s\S]*?group\.append\(createTopbarLanguageSwitcher\(\), createTopbarActivityStatus\(\)\)/.test(src) && /sessionButtons\.appendChild\(createAppMenuBar\(\)\)[\s\S]*?sessionButtons\.appendChild\(createTopbarCenterTools\(\)\)[\s\S]*?sessionButtons\.appendChild\(createTopbarRightTools\(\)/.test(src), '#257: File/View/tmux/Tabs/Help precede the arrows/Tabber/Search group, which precedes Language and Activity');
    assert.equal(/createTopbarOwnerStatus/.test(src), false, '#257: the distributed-owner status control is gone with the owner/follower model');
    assert.ok(/function topbarControlIsActive\(\)[\s\S]*document\.activeElement[\s\S]*sessionButtons\?\.contains\(active\)[\s\S]*active\.matches\?\.\('select, input, \.topbar-language, \.app-menu-button'\)/.test(src), '#62: topbar detects focused controls before passive rebuilds');
    assert.ok(/if \(!inactiveGuest && !options\.force && topbarControlIsActive\(\)\) \{[\s\S]*pendingSessionButtonsRender = true[\s\S]*return;\s*\}/.test(src), '#62: passive topbar renders defer while a topbar control is focused unless guest access ended');
    assert.ok(/button\.addEventListener\('blur', flushPendingSessionButtonsRender\)/.test(src), '#62: language button blur flushes a deferred topbar render');
    assert.equal(/createTopbarThemeSwitcher/.test(src), false, '#257: createTopbarThemeSwitcher is gone (no redundant topbar theme select)');
    {
      const css = fs.readFileSync('static/yomux.css', 'utf8');
      assert.equal(/\.topbar-theme\s*\{/.test(css), false, '#257: the .topbar-theme CSS is removed with the switcher');
      assert.ok(css.includes('--inactive-pane-overlay-rgb: 165 165 165'), 'light-mode inactive panes dim with a neutral gray');
      // Light-mode pane header (image 043): greenish-light tab-strip container + light frame-control
      // buttons (the minimize/zoom squares used to render dark/"black" with no light values).
      assert.ok(/body\.theme-light\s*\{[\s\S]*?--active-accent-dim:\s*#e1edda/.test(css), 'light mode: the pane tab-strip container is greenish-light (active-accent-dim)');
      assert.ok(css.includes('--auto-text: #071000;') && /body\.theme-light\s*\{[\s\S]*?--active-accent-text:\s*var\(--auto-text\)/.test(css), 'light mode: active accent text inherits the shared dark contrast token on bright green/gold/white fills');
      assert.ok(/body\.theme-light\s*\{[\s\S]*?--icon-code:\s*#0369a1[\s\S]*?--link-soft:\s*var\(--light-link-text\)/.test(css), 'light mode: code/link text tokens use the shared darker readable shade');
      assert.ok(/body\.theme-light\s*\{[\s\S]*?--pane-tab-control-bg:\s*#f7f9fc/.test(css), 'light mode: the pane minimize/frame button has a light fill (not a dark square)');
      assert.ok(/body\.theme-light\s*\{[\s\S]*?--pane-tab-zoom-bg:\s*var\(--active-control-bg\)/.test(css), 'light mode: the pane zoom button uses the shared active-control fill, not a dark square');
      assert.ok(/function uiColorVisualPreset\(value, light = false\)[\s\S]*value === 'green'[\s\S]*light[\s\S]*text:\s*'#071000'/.test(src), 'Green active-color metadata reports dark on-accent text for the light preset');
      assert.equal(css.includes('--inactive-pane-overlay-rgb: 124 82 88'), false, '#259: the earlier warm/red tint is gone (superseded by gray)');
      assert.equal(css.includes('--inactive-pane-overlay-alpha:'), false, 'the opacity slider has no theme-specific alpha cap');
      // #258 follow-up: editor toolbar placement is inherited from stable parent zones, not per-button order.
      assert.ok(/\.file-editor-toolbar-left\s*\{[^}]*flex:\s*1 1 auto[^}]*min-width:\s*0/.test(css), 'editor info bar: left controls can wrap while mode controls remain available');
      assert.ok(/\.file-editor-toolbar-center\s*\{[^}]*position:\s*static[\s\S]*flex:\s*0 0 auto/.test(css), 'editor info bar: font-size controls live in the shared center zone without overlapping siblings');
      assert.ok(/\.file-editor-toolbar-right\s*\{[^}]*margin-inline-start:\s*auto[\s\S]*justify-content:\s*flex-end/.test(css), 'editor info bar: edit/preview/tools live in the shared right zone');
      assert.ok(/className:\s*'file-editor-path'[\s\S]*attributes:\s*\{dir:\s*'ltr'\}/.test(src), 'editor info bar: the file toolbar includes an absolute path text slot');
      assert.ok(/const pathNode = panel\.querySelector\('\.file-editor-path'\);[\s\S]*pathNode\.textContent = compactHomePath\(path\) \|\| path;[\s\S]*pathNode\.title = path;/.test(src), 'editor info bar: the file path slot shows a home-compacted path and titles the absolute path');
      assert.ok(/\.file-editor-path\s*\{[^}]*flex:\s*1 1 min\(42vw,\s*72ch\)[\s\S]*direction:\s*ltr/.test(css), 'editor info bar: absolute paths claim toolbar width and render left-to-right');
      assert.equal(/\.file-editor-(?:gutter|diff|diff-expand)-panel\s*\{[^}]*order:/.test(css), false, 'editor info bar: left buttons do not own placement with child order rules');
      assert.ok(/\.file-editor-diff-ref-panel\s*\{[^}]*min-width:\s*max-content[^}]*overflow:\s*visible/.test(css), 'editor info bar: FROM/TO/reset keeps enough width to show full refs and is placed by the toolbar wrap owner');
      assert.ok(/const toolbarZonesFit = \(\) => \[\.\.\.toolbar\.querySelectorAll\('\.file-editor-toolbar-zone'\)\][\s\S]*\.every\(zone => zone\.scrollWidth <= zone\.clientWidth \+ 1\)[\s\S]*const iconsFit = toolbar\.scrollWidth <= toolbar\.clientWidth \+ 1 && toolbarZonesFit\(\)/.test(src), 'editor info bar: wrap detection catches controls escaping a zone even when the whole toolbar has no overflow');
      assert.equal(css.includes('max-width: min(32vw, 190px)'), false, 'editor info bar: the old too-narrow 190px clipping cap is gone');
      assert.equal(/\.file-editor-diff-ref-panel \.diff-ref-controls\.compact \.diff-ref-input,[\s\S]*width:\s*38px/.test(css), false, 'editor info bar: compact diff refs are not hard-capped before the /HEAD suffix');
      assert.ok(/\.file-editor-diff-ref-panel \.diff-ref-controls\.compact \[data-diff-ref-from\]\s*\{\s*width:\s*clamp\(16ch, 18vw, 24ch\)/.test(css), 'editor info bar: compact FROM refs reserve the full /HEAD suffix');
      assert.ok(/\.file-editor-diff-ref-panel \.diff-ref-controls\.compact \[data-diff-ref-to\]\s*\{\s*width:\s*9ch/.test(css), 'editor info bar: compact TO refs retain a short-width control');
      assert.ok(/\.file-editor-toolbar\s*\{[^}]*container-type:\s*inline-size[^}]*container-name:\s*file-editor-toolbar/.test(css), 'editor controls share a named toolbar-width container, independent of browser viewport width');
      assert.ok(/@container file-editor-toolbar \(min-width: 900px\)\s*\{[\s\S]*\.file-editor-diff-ref-panel\s*\{[^}]*max-width:\s*min\(72vw,\s*620px\)/.test(css), 'the compact comparison panel remains bounded on desktop toolbars');
      assert.ok(/\.file-editor-toolbar\.file-editor-toolbar-labels-fit \.file-editor-mode-label\s*\{\s*display:\s*inline/.test(css), 'TextEdit and ViewEdit labels expand together only when the complete toolbar fits');
      assert.ok(/\.markdown-formatting-toolbar\s*\{[^}]*flex-wrap:\s*wrap/.test(css), 'Markdown and HTML formatting controls wrap inside their toolbar');
      assert.ok(/\.file-tab-parent\s*\{[^}]*text-overflow:\s*ellipsis/.test(css), 'duplicate file-tab parent suffix is styled as compact muted metadata');
      assert.ok(/\.preferences-setting-control\.setting-type-select,\s*\.preferences-setting-control\.setting-type-text\s*\{[^}]*justify-content:\s*start/.test(css), 'Preferences selects/text inputs are left-aligned from the shared inset');
      assert.ok(/\.preferences-setting-control\.setting-type-number input\[type="number"\]\s*\{[^}]*margin-inline-start:\s*var\(--preferences-control-left-indent\)/.test(css), 'Preferences number inputs are left-aligned from the shared inset');
      // #258 (toast): the toast stack clears the topbar (z-index above 180) and messages wrap, not clip.
      assert.ok(/\.panel-toast-stack\s*\{[^}]*z-index:\s*var\(--z-toast\)/.test(css), 'pane toast stacks stay below application menus');
      assert.ok(/\.toast-line\s*\{[^}]*white-space:\s*normal/.test(css), '#258: toast messages wrap (white-space:normal) instead of ellipsis-clipping');
      assert.equal(/\.toast-line\s*\{[^}]*white-space:\s*nowrap/.test(css), false, '#258: the old nowrap/ellipsis clipping of the toast message line is gone');
    }
    const paneOverlayCss = fs.readFileSync('static/yomux.css', 'utf8');
    assert.match(paneOverlayCss, /\.panel\s*>\s*\.panel-overlay-root::after\s*\{[^}]*background:\s*var\(--inactive-pane-overlay\)/);
    assert.match(paneOverlayCss, /\.panel\.focused-pane\s*>\s*\.panel-overlay-root::after\s*\{[^}]*opacity:\s*0/);
    assert.equal(/updateInactivePaneGradientDirs|has-inactive-pane-gradient|pane-gradient-dir/.test(src), false, 'inactive-pane gradient JS is removed until the feature is revisited');
    // #260: a drag-drop open establishes a clean baseline (clears external-change flags on a fresh,
    // non-dirty open) so it never pops a spurious reload prompt — matching double-click.
    assert.ok(/function openDraggedFilesInEditor[\s\S]*?if \(draggedState && !draggedState\.dirty\) \{[\s\S]*?delete draggedState\.externalChanged/.test(src), '#260: drag-drop open clears externalChanged on a non-dirty fresh open (no spurious reload prompt)');
    // boot() resolves the raw general.language pref (so a system pref localizes client-side).
    assert.ok(/await applyLocale\(resolveLocalePref\(initialSetting\('general\.language', 'system'\)\)\)/.test(src), 'Phase 1: boot resolves the raw language pref (system -> navigator)');
    // Every locale includes all English source keys; CLDR-heavy locales add their required forms.
    const en = JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'));
    const assertSourceKeysPresent = (catalog, locale) => {
      for (const key of Object.keys(en)) assert.ok(Object.hasOwn(catalog, key), `${locale} includes source key ${key}`);
    };
    const es = JSON.parse(fs.readFileSync('static/locales/es.json', 'utf8'));
    assertSourceKeysPresent(es, 'es');
    const contextMenuOpenKeys = ['contextmenu.openInDiffer', 'contextmenu.openNewDiffEditor', 'contextmenu.openNewEditor'];
    const updatePreferenceKeys = [
      'pref.general.reload_on_update.label',
      'pref.general.reload_on_update.help',
      'pref.general.reload_on_update_auto.label',
      'pref.general.reload_on_update_auto.help',
      'pref.updates.notify_level.label',
      'pref.updates.notify_level.help',
      'pref.updates.notify_level.major',
      'pref.updates.notify_level.minor',
      'pref.updates.notify_level.patch',
      'pref.updates.notify_level.none',
    ];
    assert.equal(en['contextmenu.openInDiffer'], 'Open in a Differ', 'en reusable Differ context label');
    assert.equal(en['contextmenu.openNewDiffEditor'], 'Open in a new Differ', 'en new Differ context label');
    assert.equal(en['contextmenu.openNewEditor'], 'Open in a new Editor', 'en new Editor context label');
    assert.equal(en['pref.general.reload_on_update.label'], 'Show reload prompt after server/client mismatch', 'en server/client-version reload label is specific');
    assert.equal(en['update.available'], 'The YOmux server version changed since this browser tab loaded. Do you want to reload the browser?', 'en server/client reload prompt asks whether to reload the browser');
    assert.equal(en['update.dismiss'], 'Keep', 'en server/client reload prompt has a visible Keep action');
    assert.equal(en['pref.updates.notify_level.label'], 'Notify when change is version (major.minor.patch, like 0.2.345)', 'en update notification threshold label is specific');
    for (const loc of ['es', 'ja', 'de', 'fr', 'pt-BR', 'ru', 'ko', 'hi', 'ar', 'he', 'vi', 'th', 'tr', 'nl', 'pl', 'it', 'zh-Hans', 'zh-Hant']) {
      const cat = JSON.parse(fs.readFileSync(`static/locales/${loc}.json`, 'utf8'));
      for (const key of contextMenuOpenKeys) {
        assert.ok(typeof cat[key] === 'string' && cat[key].length, `${loc} has ${key}`);
        assert.notEqual(cat[key], en[key], `${loc} translates ${key} instead of falling back to English`);
      }
      for (const key of updatePreferenceKeys) {
        assert.ok(typeof cat[key] === 'string' && cat[key].length, `${loc} has ${key}`);
        assert.notEqual(cat[key], en[key], `${loc} localizes ${key} instead of falling back to English`);
      }
      for (const key of ['drop.pathInserted']) {
        assert.ok(typeof cat[key] === 'string' && cat[key].length, `${loc} has ${key}`);
        assert.notEqual(cat[key], en[key], `${loc} localizes ${key} instead of falling back to English`);
      }
      assert.ok(typeof cat['unit.minute.short'] === 'string' && cat['unit.minute.short'].length, `${loc} has unit.minute.short`);
    }
    // Product feature names keep their established spelling in every locale.
    assert.equal(en['brand.tab.info'], 'YO!Info', 'en YO!Info tab label');
    assert.equal(en['brand.tab.agent'], 'YO!Agent', 'en YO!Agent tab label');
    assert.equal(en['menu.tmux.yo.on'], 'YO (YOLO auto approve) tmux', 'the tmux YO menu identifies YO as a tmux YOLO auto-approve control');
    assert.equal(en['menu.tmux.yolo.enableFor'], "Enable YOLO (auto-approve) for Tmux Session '{session}'", 'the overflow YOLO action states its auto-approve behavior');
    assert.ok(/function tmuxCurrentYoloCommand\(session\)[\s\S]*const label = t\('menu\.tmux\.yo\.on'\)/.test(fs.readFileSync('static_src/js/yomux/30_app_menus.js', 'utf8')), 'the tmux dropdown uses the explicit YO auto-approve label regardless of its current state');
    assert.equal(es['menu.file'], 'Archivo', 'Phase 1: es translates a representative menu label');
    assert.equal(es['common.cancel'], 'Cancelar', 'Phase 1: es translates the reset cancel button');
    assert.ok(es['pref.appearance.file_explorer_font_size.label'].includes('{name}'), 'Phase 1: es preserves interpolation placeholders');
    const ja = JSON.parse(fs.readFileSync('static/locales/ja.json', 'utf8'));
    assertSourceKeysPresent(ja, 'ja');
    assert.equal(ja['menu.file'], 'ファイル', 'Phase 1: ja translates a representative menu label');
    assert.equal(ja['common.cancel'], 'キャンセル', 'Phase 1: ja translates the reset cancel button');
    assert.ok(ja['changes.fileCount.other'].includes('{count}'), 'Phase 1: ja preserves count placeholders');
    const de = JSON.parse(fs.readFileSync('static/locales/de.json', 'utf8'));
    assertSourceKeysPresent(de, 'de');
    assert.equal(de['menu.file'], 'Datei', 'Phase 2: de translates a representative menu label');
    assert.equal(de['login.signIn'], 'Anmelden', 'Phase 2: de translates the login sign-in label');
    const fr = JSON.parse(fs.readFileSync('static/locales/fr.json', 'utf8'));
    assertSourceKeysPresent(fr, 'fr');
    assert.equal(fr['menu.file'], 'Fichier', 'Phase 2: fr translates a representative menu label');
    assert.equal(fr['common.cancel'], 'Annuler', 'Phase 2: fr translates the reset cancel button');
    // The Phase 2 tail locales all ship with full key-parity and preserve placeholders.
    for (const loc of ['pt-BR', 'ru', 'ko', 'hi', 'ar', 'he']) {
      const cat = JSON.parse(fs.readFileSync(`static/locales/${loc}.json`, 'utf8'));
      assertSourceKeysPresent(cat, loc);
      assert.equal(cat['brand.marker'], 'YO', `Phase 2: ${loc} keeps the YO brand marker`);
      assert.equal(cat['brand.tab.info'], 'YO!Info', `Phase 2: ${loc} keeps the YO!Info tab label`);
      assert.equal(cat['brand.tab.agent'], 'YO!Agent', `Phase 2: ${loc} keeps the YO!Agent tab label`);
      assert.ok(cat['pref.appearance.file_explorer_font_size.label'].includes('{name}'), `Phase 2: ${loc} preserves the {name} placeholder`);
      assert.ok(cat['yoagent.files'].includes('{count}') && cat['yoagent.files'].includes('{added}'), `Phase 2: ${loc} preserves count/added placeholders`);
      assert.notEqual(cat['menu.file'], 'File', `Phase 2: ${loc} actually translates (menu.file not English)`);
      // Phase 3: the new Intl-wrap + deterministic-framing keys ship in every locale.
      for (const k of ['yoagent.updated.wrap', 'det.noBackend', 'det.noActivity', 'det.openPending']) {
        assert.ok(typeof cat[k] === 'string' && cat[k].length, `Phase 3: ${loc} has ${k}`);
      }
      assert.ok(cat['yoagent.updated.wrap'].includes('{rel}'), `Phase 3: ${loc} preserves the {rel} placeholder`);
    }
    // Phase 4 locales ship in the developer-priority batch and preserve the same catalog contract.
    const phase4Expected = {
      vi: {menuFile: 'Tệp', loginSignIn: 'Đăng nhập', language: 'Ngôn ngữ'},
      th: {menuFile: 'ไฟล์', loginSignIn: 'เข้าสู่ระบบ', language: 'ภาษา'},
      tr: {menuFile: 'Dosya', loginSignIn: 'Oturum aç', language: 'Dil'},
      nl: {menuFile: 'Bestand', loginSignIn: 'Inloggen', language: 'Taal'},
      pl: {menuFile: 'Plik', loginSignIn: 'Zaloguj', language: 'Język'},
      it: {menuFile: 'File', loginSignIn: 'Accedi', language: 'Lingua'},
    };
    for (const [loc, expected] of Object.entries(phase4Expected)) {
      const cat = JSON.parse(fs.readFileSync(`static/locales/${loc}.json`, 'utf8'));
      assertSourceKeysPresent(cat, loc);
      assert.equal(cat['brand.marker'], 'YO', `Phase 4: ${loc} keeps the YO brand marker`);
      assert.equal(cat['menu.file'], expected.menuFile, `Phase 4: ${loc} translates the File menu label`);
      assert.equal(cat['login.signIn'], expected.loginSignIn, `Phase 4: ${loc} translates the login sign-in label`);
      assert.equal(cat['common.language'], expected.language, `Phase 4: ${loc} translates the language switcher label`);
      assert.ok(cat['pref.appearance.file_explorer_font_size.label'].includes('{name}'), `Phase 4: ${loc} preserves the {name} placeholder`);
      assert.ok(cat['yoagent.files'].includes('{count}') && cat['yoagent.files'].includes('{added}') && cat['yoagent.files'].includes('{removed}'), `Phase 4: ${loc} preserves count/added/removed placeholders`);
      assert.ok(cat['yoagent.updated.wrap'].includes('{rel}'), `Phase 4: ${loc} preserves the {rel} placeholder`);
      assert.notEqual(cat['yoagent.prompt.answerLanguage'], en['yoagent.prompt.answerLanguage'], `Phase 4: ${loc} sets a localized YO!Agent answer-language directive`);
    }
  });

  test('topbar language button survives passive background topbar renders while focused', () => {
    const api = loadYomux('', ['1']);
    api.renderSessionButtonsForTest({force: true});
    const root = api.sessionButtonsForTest();
    const button = root.querySelector('.topbar-language');
    assert.ok(button, 'language button is rendered');
    api.setDocumentActiveElementForTest(button);
    assert.equal(api.topbarControlIsActiveForTest(), true, 'focused language button is treated as active topbar control');

    api.renderSessionButtonsForTest();

    assert.equal(root.querySelector('.topbar-language'), button, 'passive render preserves the focused language button node');
    assert.equal(api.pendingSessionButtonsRenderForTest(), true, 'passive render records a pending topbar refresh');

    api.setDocumentActiveElementForTest(null);
    api.renderSessionButtonsForTest();

    assert.notEqual(root.querySelector('.topbar-language'), button, 'unfocused passive render can rebuild the topbar');
    assert.equal(api.pendingSessionButtonsRenderForTest(), false, 'unfocused passive render clears pending state');
  });

  test('topbar language blur flushes a deferred topbar render once focus leaves', () => {
    const api = loadYomux('', ['1']);
    api.renderSessionButtonsForTest({force: true});
    const root = api.sessionButtonsForTest();
    const button = root.querySelector('.topbar-language');
    api.setDocumentActiveElementForTest(button);
    api.renderSessionButtonsForTest();
    assert.equal(root.querySelector('.topbar-language'), button, 'focused button is preserved before blur');
    assert.equal(api.pendingSessionButtonsRenderForTest(), true, 'pending render is queued before blur');

    api.setDocumentActiveElementForTest(null);
    const blurListeners = button.listeners.get('blur') || [];
    assert.ok(blurListeners.length > 0, 'language button has a blur listener');
    blurListeners.forEach(listener => listener({target: button}));

    assert.notEqual(root.querySelector('.topbar-language'), button, 'blur flush replaces the deferred topbar after focus leaves');
    assert.equal(api.pendingSessionButtonsRenderForTest(), false, 'blur flush clears pending state');
  });

  test('relative time uses locale-aware Intl formatting', () => {
    // Phase 3: relative time renders via Intl.RelativeTimeFormat(activeLocale) (native phrasing).
    const api = loadYomux('', ['1']);
    api.setActiveLocaleForTest('en');
    assert.equal(api.relativeTimeFormat(120), '2 minutes ago', 'Phase 3: en relative time is "2 minutes ago" via Intl');
    assert.equal(api.relativeTimeFormat(7200), '2 hours ago', 'Phase 3: hours via Intl');
    assert.equal(api.relativeTimeFormat(172800), '2 days ago', 'Phase 3: days via Intl');
    assert.equal(api.compactRelativeTimeFormat(180), '3 min ago', 'YO!Agent recent-agent chips use compact relative time');
    const src = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(/new Intl\.RelativeTimeFormat\(i18nActiveLocale/.test(src), 'Phase 3: relativeTimeFormat uses Intl.RelativeTimeFormat with the active locale');
    assert.ok(/t\('yoagent\.updated\.wrap', \{rel: relativeTimeFormat\(seconds\)\}\)/.test(src), 'Phase 3: the activity "last updated" line wraps the Intl relative time');
  });

  test('layout shape changes avoid unnecessary data refetches', () => {
    // tab-move latency. The shape signature ignores tabs order / active item, so a reorder or
    // activate is a "same shape" change that takes the cheap in-place branch (no grid/topbar teardown,
    // no server re-poll).
    const api = loadYomux('', ['1', '2']);
    const slots = api.defaultLayoutSlots();
    const sigA = api.layoutShapeSignature(slots);
    // Mutating a pane's active item / tabs order does NOT change the shape signature.
    const clone = JSON.parse(JSON.stringify(slots));
    for (const key of Object.keys(clone)) {
      if (key !== '__tree' && clone[key] && Array.isArray(clone[key].tabs)) {
        clone[key].tabs = clone[key].tabs.slice().reverse();
        clone[key].active = clone[key].tabs[0];
      }
    }
    assert.equal(api.layoutShapeSignature(clone), sigA, '#reorder/activate keeps the same shape signature');
    // A different tree TOPOLOGY (a split) yields a different signature -> full rebuild path.
    const split = {'__tree': {split: 'row', pct: 50, children: [{slot: 'slot1'}, {slot: 'slot2'}]}, slot1: {tabs: ['1'], active: '1'}, slot2: {tabs: ['2'], active: '2'}};
    assert.notEqual(api.layoutShapeSignature(split), sigA, '#a split changes the shape signature');

    // S1: applyLayoutSlots no longer re-polls the server (refreshTranscripts removed from its body).
    const layoutSrc = fs.readFileSync('static/yomux.js', 'utf8');
    const applyBody = layoutSrc.slice(layoutSrc.indexOf('function applyLayoutSlots'), layoutSrc.indexOf('function updateActiveSessionParam'));
    assert.equal(/refreshTranscripts\(\);/.test(applyBody), false, '#applyLayoutSlots does not call refreshTranscripts() (no server re-poll on a local layout change)');
    // applyLayoutSlots delegates the shape decision to the shared scheduler.
    const schedulerBody = layoutSrc.slice(layoutSrc.indexOf('function performLayoutRender'), layoutSrc.indexOf('function updateActiveSessionParam'));
    assert.ok(/requestLayoutRender\(\{[\s\S]*?prevShape[\s\S]*?nextShape: layoutShapeSignature\(layoutSlots\)/.test(applyBody), '#applyLayoutSlots sends prev/next shape to the shared layout scheduler');
    assert.ok(/function requestLayoutRender[\s\S]*?pendingLayoutRender = mergePendingLayoutRender/.test(schedulerBody), '#scheduler stores structured deferred render state during drag');
    assert.ok(/layoutRenderCanUseCheap\(renderRequest\)[\s\S]*?syncActivePanelsInPlace\(previousActive\)/.test(schedulerBody), '#same-shape changes take the in-place branch and carries its prior visibility set');
    assert.ok(/renderSessionButtons\(\);\s*renderPanels\(previousActive/.test(schedulerBody), '#shape changes still fall through to the full rebuild');
    assert.ok(layoutSrc.includes('function syncActivePanelsInPlace'), '#the in-place panel swap exists');
    // The registry-owned markdown signature guards the expensive preview render.
    assert.ok(/function markdownPreviewStrategySignature/.test(layoutSrc) && /function renderPreviewDescriptor/.test(layoutSrc), '#fix 6: registry strategy skips re-rendering unchanged markdown');
  });

  test('preview registry owns every rendering strategy and structured parser', () => {
    const api = loadYomux('', ['1']);
    assert.ok(api.PREVIEW_RENDERERS.length > 0, 'preview registry is populated');
    for (const renderer of api.PREVIEW_RENDERERS) {
      assert.equal(typeof renderer.render, 'function', `${renderer.id} owns its render strategy`);
      assert.equal(typeof renderer.cleanup, 'function', `${renderer.id} owns its cleanup strategy`);
      assert.ok(Array.isArray(renderer.surfaceClasses), `${renderer.id} owns its surface classes`);
    }
    assert.equal(typeof api.previewRendererForPath('/tmp/config.json').parse, 'function', 'structured preview owns its parse strategy');
    assert.equal(typeof api.previewRendererForPath('/tmp/table.tsv').parse, 'function', 'delimited preview owns its parse strategy');
    for (const extension of ['docx', 'pptx']) {
      const renderer = api.previewRendererForPath(`/tmp/sample.${extension}`);
      assert.equal(renderer.id, 'office');
      assert.equal(renderer.previewOnly, true);
      assert.equal(renderer.maxBytes, 25 * 1024 * 1024);
      assert.equal(api.previewKindForPath(`/tmp/sample.${extension}`), 'office');
    }
    const source = fs.readFileSync('static_src/js/yomux/89_preview_renderers.js', 'utf8');
    const dispatch = source.slice(source.indexOf('function renderEditorPreviewPane'), source.indexOf('\n}', source.indexOf('function renderEditorPreviewPane')) + 2);
    assert.ok(dispatch.includes('renderPreviewDescriptor(renderer'), 'editor preview routes through the registry descriptor');
    assert.equal(/previewKind\s*===|render(?:Html|RawImage|Pdf|Structured|Table|NativeMedia|Unsupported|EditorCode)PreviewInto/.test(dispatch), false, 'editor preview has no parallel kind switch');
    const markdown = new TestElement('unchanged-markdown-preview');
    api.renderEditorPreviewPane(markdown, '/repo/README.md', '# Ready', {context: 'preview'});
    const readiness = markdown._previewAsync;
    assert.ok(readiness && typeof readiness.then === 'function', 'the initial Markdown render exposes its asynchronous readiness');
    api.renderEditorPreviewPane(markdown, '/repo/README.md', '# Ready', {context: 'preview'});
    assert.strictEqual(markdown._previewAsync, readiness, 'an unchanged Markdown refresh preserves the current media-readiness promise');
  });

  test('i18n catalogs interpolate fallback and relocalize UI', () => {
    // Phase 0: i18n runtime — t()/tPlural() fallback + interpolation, active-over-en, pseudo.
    const api = loadYomux('', ['1']);
    api.i18nSetCatalogForTest('en', {greet: 'Hi {name}', plain: 'Plain'});
    api.setActiveLocaleForTest('en');
    assert.equal(api.t('greet', {name: 'Al'}), 'Hi Al', 't() interpolates {params}');
    assert.equal(api.t('plain'), 'Plain', 't() returns the catalog value');
    assert.equal(api.t('missing.key'), 'missing.key', 't() falls back to the key when absent (never blank)');
    api.i18nSetCatalogForTest('en', {'files.one': '{count} file', 'files.other': '{count} files'});
    assert.equal(api.tPlural('files', 1), '1 file', 'tPlural picks the one category');
    assert.equal(api.tPlural('files', 3), '3 files', 'tPlural picks the other category');
    api.i18nSetCatalogForTest('ar', {
      'files.zero': 'AR zero {count}',
      'files.one': 'AR one {count}',
      'files.two': 'AR two {count}',
      'files.few': 'AR few {count}',
      'files.many': 'AR many {count}',
      'files.other': 'AR other {count}',
      'relative.compact.minute.zero': 'AR minute zero {count}',
      'relative.compact.minute.one': 'AR minute one {count}',
      'relative.compact.minute.two': 'AR minute two {count}',
      'relative.compact.minute.few': 'AR minute few {count}',
      'relative.compact.minute.many': 'AR minute many {count}',
      'relative.compact.minute.other': 'AR minute other {count}',
    });
    api.setActiveLocaleForTest('ar');
    assert.deepEqual(
      [0, 1, 2, 3, 11, 100].map(count => api.tPlural('files', count)),
      ['AR zero 0', 'AR one 1', 'AR two 2', 'AR few 3', 'AR many 11', 'AR other 100'],
      'tPlural uses every Arabic cardinal category',
    );
    assert.equal(api.sessionFileRelativeTimeText(1000, 1120), 'AR minute two 2', 'Finder/Differ compact ages use the shared Arabic plural selector');
    api.i18nSetCatalogForTest('fr', {'files.other': 'FR other {count}'});
    api.setActiveLocaleForTest('fr');
    assert.equal(api.tPlural('files', 1), 'FR other 1', 'active other precedes the exact English fallback');
    api.i18nSetCatalogForTest('de', {});
    api.setActiveLocaleForTest('de');
    assert.equal(api.tPlural('files', 1), '1 file', 'English exact precedes English other when the active locale has no family');
    assert.equal(api.tPlural('files', 3), '3 files', 'English other is the final plural-family fallback');
    api.i18nSetCatalogForTest('en', {x: 'English'});
    api.i18nSetCatalogForTest('zz', {x: 'Zzz'});
    api.setActiveLocaleForTest('zz');
    assert.equal(api.t('x'), 'Zzz', 'active locale wins over the en fallback');
    assert.equal(api.t('y'), 'y', 'missing-in-active falls through en to the key');
  });

  test('shared locale registries resolve menu, pane, YO!info, and preview labels lazily', () => {
    const api = loadYomux('', ['1']);
    const localeA = {
      'notify.delivery.inApp.label': 'In-app A',
      'notify.delivery.inApp.help': 'In-app help A',
      'notify.delivery.system.label': 'System A ({platform})',
      'notify.delivery.system.help': 'System help A: {permission}',
      'notify.permission.denied': 'Denied A',
      'info.dimension.tab': 'Tab A',
      'info.preset.tabTmuxWindow.label': 'Preset A',
      'info.preset.tabTmuxWindow.title': 'Preset title A',
      'common.pathLabel': 'Path A',
      'preview.unsupported.archive': 'Archive fallback A',
      'fs.error.notDirectory': '{path} directory error A',
    };
    const localeB = {
      'notify.delivery.inApp.label': 'In-app B',
      'notify.delivery.inApp.help': 'In-app help B',
      'notify.delivery.system.label': 'System B ({platform})',
      'notify.delivery.system.help': 'System help B: {permission}',
      'notify.permission.denied': 'Denied B',
      'info.dimension.tab': 'Tab B',
      'info.preset.tabTmuxWindow.label': 'Preset B',
      'info.preset.tabTmuxWindow.title': 'Preset title B',
      'common.pathLabel': 'Path B',
      'preview.unsupported.archive': 'Archive fallback B',
      'fs.error.notDirectory': '{path} directory error B',
    };
    api.i18nSetCatalogForTest('locale-a', localeA);
    api.i18nSetCatalogForTest('locale-b', localeB);

    const notificationSurfaces = () => {
      const viewMenu = api.appMenuTree().find(menu => menu.id === 'view');
      const alertMenu = viewMenu.items.find(item => item.type === 'submenu'
        && item.items?.some(child => child.className === 'notification-delivery-in-app'));
      assert.ok(alertMenu, 'View > Alert contains the shared notification delivery commands');
      return {
        inApp: alertMenu.items.find(item => item.className === 'notification-delivery-in-app'),
        system: alertMenu.items.find(item => item.className === 'notification-delivery-system'),
        preferencesHtml: api.preferencesPanelHtmlForTest(''),
      };
    };
    const assertLocalizedSurfaces = suffix => {
      const surfaces = notificationSurfaces();
      assert.equal(surfaces.inApp.label, `In-app ${suffix}`, `View > Alert resolves the in-app label for locale ${suffix}`);
      assert.equal(surfaces.inApp.detail, `In-app help ${suffix}`, `View > Alert resolves the in-app help for locale ${suffix}`);
      assert.equal(surfaces.system.label, `System ${suffix} (PC)`, `View > Alert resolves the platform system label for locale ${suffix}`);
      assert.equal(surfaces.system.detail, `System help ${suffix}: Denied ${suffix}`, `View > Alert resolves the permission help for locale ${suffix}`);
      for (const value of [surfaces.inApp.label, surfaces.inApp.detail, surfaces.system.label, surfaces.system.detail]) {
        assert.ok(surfaces.preferencesHtml.includes(value), `Preferences reuses the same notification descriptor text: ${value}`);
      }
      const tabDimension = api.infoGroupDimensions().find(definition => definition.key === 'tab');
      const tabPreset = api.infoGroupingPresetsForTest().find(definition => definition.key === 'tab-tmux-window');
      assert.equal(tabDimension.label, `Tab ${suffix}`, `YO!info resolves dimension labelKey for locale ${suffix}`);
      assert.equal(tabPreset.label, `Preset ${suffix} > Path ${suffix}`, `YO!info composes the first preset with the localized Path label for locale ${suffix}`);
      assert.equal(tabPreset.title, tabPreset.label, `YO!info keeps the composed first-preset title synchronized for locale ${suffix}`);
    };

    const archiveRenderer = api.previewRendererForPath('/tmp/archive.zip');
    assert.equal(archiveRenderer.fallbackTitleKey, 'preview.unsupported.archive', 'preview registry stores a fallback locale key instead of translated text');
    api.setFileQuickOpenErrorForTest({
      error: 'raw English filesystem error',
      user_message: {key: 'fs.error.notDirectory', params: {path: '/tmp/example'}, fallback: 'raw English filesystem error'},
    });
    api.setActiveLocaleForTest('locale-a');
    assertLocalizedSurfaces('A');
    assert.equal(api.t(archiveRenderer.fallbackTitleKey), 'Archive fallback A', 'preview fallback key resolves in the first active locale');
    assert.equal(api.commandPaletteItems().find(item => item.disabled && item.run === null)?.detail, '/tmp/example directory error A', 'command-palette filesystem errors resolve their descriptor at render time');
    api.setActiveLocaleForTest('locale-b');
    assertLocalizedSurfaces('B');
    assert.equal(api.t(archiveRenderer.fallbackTitleKey), 'Archive fallback B', 'the same preview fallback key resolves after a runtime locale change');
    assert.equal(api.commandPaletteItems().find(item => item.disabled && item.run === null)?.detail, '/tmp/example directory error B', 'an open command-palette filesystem error relocalizes without another request');
    assert.equal(api.commandPaletteItems().some(item => String(item.detail || '').includes('raw English filesystem error')), false, 'the raw filesystem diagnostic does not replace the localized command-palette error');

    const layoutSource = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    assert.ok(layoutSource.includes('/api/fs/search?${fileQuickOpenSearchQueryString(') && layoutSource.includes('/api/fs/search-stream?${fileQuickOpenSearchQueryString('), 'command-palette direct and streamed searches share the same query builder');
    assert.ok(layoutSource.includes('fileQuickOpenSearchRootResult') && layoutSource.includes('search-stream'), 'command-palette search splits direct and indexed filesystem paths');

    assert.deepStrictEqual(
      canonical(api.TAB_TYPES.filter(type => typeof type.relocalize === 'function').map(type => type.key)),
      canonical(api.TAB_TYPES.map(type => type.key)),
      'every registered pane type owns one relocalization hook',
    );
    const layoutStateSource = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    const preferencesSource = fs.readFileSync('static_src/js/yomux/83_preferences_panel.js', 'utf8');
    assert.ok(/function notificationDeliveryItems\(\)[\s\S]*notificationDeliveryDescriptors\(\)\.map/.test(layoutStateSource), 'View > Alert consumes the shared notification delivery descriptors');
    assert.ok(/notificationDeliveryDescriptors\(\)\.map\(\(\{channel, label, help\}\)/.test(preferencesSource), 'Preferences consumes the same notification delivery descriptors');

    const infoSource = fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8');
    assert.ok(/const infoDimensionDefs[\s\S]*labelKey:\s*'info\.dimension\.tab'[\s\S]*function localizedInfoDefinition[\s\S]*label:\s*t\(definition\.labelKey\)/.test(infoSource), 'YO!info dimension definitions store locale keys and resolve labels only when read');
    assert.ok(/const infoPresetDefs[\s\S]*titleKey:\s*'info\.preset\.tabTmuxWindow\.title'[\s\S]*function localizedInfoDefinition[\s\S]*title:\s*t\(definition\.titleKey\)/.test(infoSource), 'YO!info preset definitions store locale keys and resolve titles only when read');

    const previewRegistrySource = fs.readFileSync('static_src/js/yomux/00_bootstrap_state.js', 'utf8');
    const previewSource = fs.readFileSync('static_src/js/yomux/89_preview_renderers.js', 'utf8');
    assert.ok(/id:\s*'unsupported-archive'[\s\S]*fallbackTitleKey:\s*'preview\.unsupported\.archive'/.test(previewRegistrySource), 'preview fallback definitions store locale keys');
    assert.ok(/function renderUnsupportedPreviewInto[\s\S]*renderer\?\.fallbackTitleKey \? t\(renderer\.fallbackTitleKey\) : t\('preview\.unsupported\.default'\)/.test(previewSource), 'unsupported preview fallback text resolves from the active locale at render time');
    assert.ok(/const previewZoomActions[\s\S]*labelKey:\s*'preview\.zoom\.fit\.label'[\s\S]*titleKey:\s*'preview\.zoom\.in'/.test(previewSource), 'preview zoom actions store label/title locale keys');
    assert.ok(/function previewZoomButton\(action\)[\s\S]*action\.titleKey \? t\(action\.titleKey\)[\s\S]*action\.labelKey \? t\(action\.labelKey\)/.test(previewSource), 'preview zoom labels and titles resolve from the active locale when shared controls are built');
  });

  test('pseudo locale expands complete preference surfaces', () => {
    // Phase 0: the Preferences General section + section titles render through t(); under the
    // en-XA pseudo-locale every extracted label is accented/padded, with no plain-English leakage.
    const api = loadYomux('', ['1']);
    const enXA = JSON.parse(fs.readFileSync('static/locales/en-XA.json', 'utf8'));
    api.i18nSetCatalogForTest('en-XA', enXA);
    api.setActiveLocaleForTest('en-XA');
    const html = api.preferencesPanelHtmlForTest('');
    assert.ok(html.includes(enXA['pref.section.general']), 'pseudo-locale section title renders');
    assert.ok(html.includes(enXA['pref.general.auto_focus.label']), 'pseudo-locale General field label renders');
    assert.ok(html.includes(enXA['pref.general.language.help']), 'pseudo-locale field help renders');
    assert.ok(html.includes(enXA['common.search']), 'pseudo-locale Preferences search button renders');
    assert.equal(html.includes('Auto-focus active pane'), false, 'no plain-English General field label leaks under the pseudo-locale');
    // Phase 0 (extraction complete): every preference section's fields are i18n-keyed, so the
    // pseudo-locale accents them and NO plain-English label/help from any section leaks through.
    for (const key of [
      'pref.appearance.theme.label', 'pref.appearance.terminal_theme.help',
      'pref.appearance.date_time_hour_cycle.label',
      'pref.performance.latency_refresh_ms.label', 'pref.performance.event_log_refresh_ms.label',
      'pref.performance.server_event_poll_ms.label', 'pref.performance.server_background_file_event_poll_ms.label',
      'pref.performance.server_directory_event_poll_ms.label',
      'pref.performance.tabber_activity_refresh_ms.label', 'pref.performance.agent_status_pulse_period_ms.label', 'pref.performance.workflow_transition_glow_seconds.label',
      'common.theme.dark',
      'pref.notifications.throttle_seconds.label',
      'pref.terminal_editor.scrollback.label', 'pref.uploads.max_bytes.label',
      'pref.file_explorer.root_mode.fixed', 'finder.toolbar.syncLabel',
      'pref.file_explorer.image_open_mode.sameTab', 'pref.file_explorer.image_open_mode.newTab',
      'unit.line.other',
      'pref.yoagent.backend.label', 'pref.yoagent.claude_model.label',
      'pref.yoagent.codex_model.label', 'pref.yolo.dry_run.label',
    ]) {
      assert.ok(html.includes(enXA[key]), `pseudo-locale renders ${key}`);
    }
    for (const englishLeak of [
      'Global appearance', 'Client pull: latency ping', 'Notification throttle',
      'Terminal scrollback', 'File transfer size cap', 'YO!Agent backend', 'Dry run',
    ]) {
      assert.equal(html.includes(englishLeak), false, `no plain-English "${englishLeak}" leaks under the pseudo-locale`);
    }
    const legacyCollapsedHtml = api.preferencesPanelHtmlForTest('', ['General']);
    assert.ok(/class="preferences-section collapsed" data-preference-section="general"/.test(legacyCollapsedHtml), 'legacy localized section titles migrate to stable IDs');
    assert.equal(legacyCollapsedHtml.includes('data-preference-section="General"'), false, 'localized section titles are never persisted as DOM identity');
  });

  test('language selector offers endonyms and updates the runtime', () => {
    // zh-Hant + zh-Hans catalogs localize the WHOLE Preferences panel, and the language select offers
    // both endonym-labeled in product-priority order.
    const api = loadYomux('', ['1']);
    // The select offers the two Chinese options in their own script, Traditional listed before Simplified.
    const selectHtml = api.preferencesPanelHtmlForTest('language');
    assert.ok(selectHtml.includes('<option value="zh-Hant"'), 'language select offers Traditional Chinese');
    assert.ok(selectHtml.includes('<option value="zh-Hans"'), 'language select offers Simplified Chinese');
    assert.ok(selectHtml.includes('>繁體中文</option>') && selectHtml.includes('>简体中文</option>'), 'Chinese options use endonym labels');
    assert.ok(selectHtml.indexOf('value="zh-Hant"') < selectHtml.indexOf('value="zh-Hans"'), 'Traditional Chinese is listed before Simplified');
    for (const locale of ['zh-Hant', 'zh-Hans']) {
      const catalog = JSON.parse(fs.readFileSync(`static/locales/${locale}.json`, 'utf8'));
      for (const key of Object.keys(JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8')))) {
        assert.ok(Object.hasOwn(catalog, key), `${locale} includes source key ${key}`);
      }
      api.i18nSetCatalogForTest(locale, catalog);
      api.setActiveLocaleForTest(locale);
      const zhHtml = api.preferencesPanelHtmlForTest('');
      assert.ok(zhHtml.includes(catalog['pref.appearance.theme.label']), `${locale} renders the localized global-theme label`);
      assert.ok(zhHtml.includes(catalog['pref.appearance.date_time_hour_cycle.label']), `${locale} renders the localized date/time clock label`);
      assert.ok(zhHtml.includes(catalog['pref.appearance.active_color.label']), `${locale} renders the localized Active color label`);
      assert.ok(zhHtml.includes(catalog['pref.appearance.active_color.help']), `${locale} renders the localized Active color help`);
      assert.ok(zhHtml.includes(catalog['pref.appearance.separator_color.label']), `${locale} renders the localized separator color label`);
      assert.ok(zhHtml.includes(catalog['pref.appearance.separator_color.help']), `${locale} renders the localized separator color help`);
      for (const key of ['blue', 'green', 'orange', 'purple', 'white', 'yellow']) {
        assert.ok(zhHtml.includes(catalog[`pref.appearance.active_color.${key}`]), `${locale} renders the localized Active color ${key} choice`);
      }
      assert.ok(zhHtml.includes(catalog['pref.general.startup_tips.label']), `${locale} renders the localized Startup Tips label`);
      assert.ok(zhHtml.includes(catalog['pref.general.startup_tips.help']), `${locale} renders the localized Startup Tips help`);
      assert.ok(zhHtml.includes(catalog['brand.yolo']), `${locale} renders the localized YOLO section title`);
      assert.ok(zhHtml.includes(catalog['brand.yoloRules']), `${locale} renders the localized YOLO rules path label`);
      assert.ok(zhHtml.includes(catalog['pref.performance.auto_approve_interval_seconds.label']), `${locale} renders the localized YOLO worker poll label`);
      assert.ok(zhHtml.includes(catalog['pref.yolo.rule_file_path.help']), `${locale} renders the localized YOLO rule-file help`);
      assert.ok(zhHtml.includes(catalog['brand.tab.agent']), `${locale} renders the localized YO!Agent section title`);
      assert.equal(catalog['brand.tab.agent'], 'YO!Agent', `${locale} preserves the YO!Agent feature name`);
      assert.equal(catalog['brand.tab.chat'], 'YO!Chat', `${locale} preserves the YO!Chat feature name`);
      assert.equal(catalog['brand.tab.info'], 'YO!Info', `${locale} preserves the YO!Info feature name`);
      // The YO marker glyph localizes to 優 / 优 (the catalog value the marker renders via t('brand.marker')).
      assert.equal(catalog['brand.marker'], locale === 'zh-Hant' ? '優' : '优', `${locale} marker glyph`);
      // Product wordmark is 優mux / 优mux; approval keeps its separate YO marker key.
      assert.equal(catalog['brand.wordmark.initial'], locale === 'zh-Hant' ? '優' : '优', `${locale} wordmark mark`);
      assert.equal(catalog['brand.wordmark.second'], '', `${locale} wordmark omits O`);
      const localizedDate = api.sessionFileTimeText(Date.UTC(2026, 5, 4, 19, 17) / 1000);
      assert.equal(localizedDate.includes('Jun'), false, `${locale} Finder date does not leak the English month name`);
      assert.ok(/[年月日]/.test(localizedDate), `${locale} Finder date uses Chinese date wording`);
      assert.equal(/上午|下午|[AP]\.?M\.?/i.test(localizedDate), false, `${locale} Finder date defaults to a 24-hour clock`);
      assert.ok(/\d{2}:\d{2}/.test(localizedDate), `${locale} Finder date includes a two-digit clock`);
      assert.equal(api.fileExplorerTreeDateModeLabel('none'), catalog['finder.dateMode.none'], `${locale} Finder/Differ None date-mode button is localized`);
      assert.equal(api.fileExplorerTreeDateModeButtonLabel('none'), catalog['finder.dateMode.date'], `${locale} Finder/Differ None date-mode button shows localized crossed-out Date`);
      assert.equal(api.fileExplorerTreeDateModeLabel('date'), catalog['finder.dateMode.date'], `${locale} Finder/Differ Date date-mode button is localized`);
      assert.equal(api.fileExplorerTreeDateModeLabel('relative'), catalog['finder.dateMode.relative'], `${locale} Finder/Differ Ago date-mode button is localized`);
      assert.equal(api.fileExplorerTreeDateModeTitle('relative').includes('None'), false, `${locale} Finder/Differ date-mode tooltip does not leak English None`);
      assert.equal(api.fileExplorerTreeDateModeTitle('relative').includes('Date display'), false, `${locale} Finder/Differ date-mode tooltip does not leak English title text`);
      assert.equal(api.sessionFileRelativeTimeText(1000, 1014), catalog['relative.compact.lessThan15Sec'], `${locale} Finder/Differ sub-15-second Ago text is localized`);
      assert.equal(api.sessionFileRelativeTimeText(1000, 19720), catalog['relative.hour.other'].replace('{count}', '5.2'), `${locale} Finder/Differ compact Ago text is localized`);
      assert.equal(/\bago\b|hrs?|days?|min\b/i.test(api.sessionFileRelativeTimeText(1000, 217000)), false, `${locale} Finder/Differ compact Ago text does not leak English units`);
      assert.equal(api.editorModeLabel('edit'), catalog['editor.mode.textEdit'], `${locale} editor TextEdit mode label is localized`);
      assert.equal(api.editorModeLabel('preview'), catalog['editor.mode.viewEdit'], `${locale} editor ViewEdit mode label is localized`);
      assert.equal(api.editorModeLabel('split'), `${catalog['editor.mode.textEdit']} + ${catalog['editor.mode.viewEdit']}`, `${locale} both editor surfaces use their localized labels`);
      assert.notEqual(api.editorModeLabel('edit'), 'Edit', `${locale} editor TextEdit mode label does not use the retired Edit name`);
      assert.notEqual(api.editorModeLabel('preview'), 'Preview', `${locale} editor ViewEdit mode label does not use the retired Preview name`);
      assert.notEqual(api.editorModeLabel('split'), 'Split view', `${locale} the combined editor surface label does not use the retired Split view name`);
      // The YOLO-toggle menu labels + the YOLO submenu header use the localized brand glyph (優/优 and
      // 優樂/优乐), not a Latin "YO"/"YOLO" (images #57 / #59).
      const glyph = locale === 'zh-Hant' ? '優' : '优';
      for (const k of ['menu.tmux.yo.on', 'menu.tmux.yo.off', 'menu.tmux.yo.elsewhere', 'brand.marker', 'brand.yolo']) {
        assert.equal(/[A-Za-z]/.test(catalog[k]), false, `${locale} ${k} has no Latin "YO" leak`);
        assert.ok(catalog[k].startsWith(glyph), `${locale} ${k} leads with the localized brand glyph`);
      }
      const yoloSectionStart = zhHtml.indexOf('data-preference-section="yolo"');
      const yoloSectionEnd = zhHtml.indexOf('data-preference-section="', yoloSectionStart + 1);
      const yoloSectionHtml = zhHtml.slice(yoloSectionStart, yoloSectionEnd >= 0 ? yoloSectionEnd : undefined);
      assert.ok(yoloSectionStart >= 0, `${locale} can isolate the localized YOLO Preferences section`);
      assert.equal(yoloSectionHtml.includes('YOLO'), false, `${locale} YOLO Preferences section does not leak Latin YOLO`);
      api.setClientSettingsPayloadPatchForTest({mtime_ns: 1000000000});
      assert.equal(api.settingsLoadedAgeText(1123), catalog['pref.status.loadedSeconds'].replace('{count}', '0'), `${locale} Preferences loaded age is localized`);
      api.setClientSettingsPayloadPatchForTest({mtime_ns: 0});
      assert.equal(catalog['common.theme.system'].includes('System'), false, `${locale} System theme option stays fully localized`);
      assert.equal(catalog['common.theme.dark'].includes('/'), false, `${locale} Dark theme option stays fully localized`);
      assert.equal(catalog['common.theme.light'].includes('/'), false, `${locale} Light theme option stays fully localized`);
      for (const englishLeak of [
        'Global appearance',
        'File transfer size cap',
        'Terminal scrollback',
        'Startup Tips',
        'Show one small Tip',
        'Global theme color',
        'Deep ocean blue',
        'Envy green',
        'Blood orange',
        'Royal violet',
        'Moon white',
        'Solar gold',
        'YOLO rules',
        'YOLO worker poll interval',
        'Use the supplied',
        'Reply in Markdown',
        'Default shape:',
        'Use the live AI agent activity',
        'You are YO!Agent',
        ['autonomous command', 'sending tools'].join('-'),
      ]) {
        assert.equal(zhHtml.includes(englishLeak), false, `${locale}: no plain-English "${englishLeak}" leaks`);
      }
      for (const catalogKey of ['events.title', 'meta.refreshTitle', 'status.selectPaneForImagePaste', 'status.yoloLoading', 'yolo.buttonOnForSession', 'yolo.buttonOffForSession', 'yolo.buttonOwnedBy']) {
        assert.equal(/YOLO/.test(catalog[catalogKey]), false, `${locale}: ${catalogKey} uses the localized YOLO brand`);
      }
    }
  });

  test('Language is the first General preference', () => {
    // "Language" is the FIRST General preference and its label is "Language" (not "UI language").
    const api = loadYomux('', ['1']);
    const enCatalog = JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'));
    assert.equal(enCatalog['common.language'], 'Language', '#51: the language label reads "Language"');
    api.setActiveLocaleForTest('en');
    const generalHtml = api.preferencesPanelHtmlForTest('');
    assert.ok(generalHtml.includes('data-setting-path="general.language"'), '#51: the language field is present');
    assert.ok(generalHtml.indexOf('data-setting-path="general.language"') < generalHtml.indexOf('data-setting-path="general.auto_focus"'), '#51: the language field is the first General row (before auto-focus)');
  });

  test('startup helper tips use the locale catalog', () => {
    // startup helper tips are a persisted General preference, rotate serially through
    // localStorage, use the shared toast path, and do not render for readonly users.
    const api = loadYomux('', ['1']);
    api.setActiveLocaleForTest('en');
    const tips = api.startupHelperCatalog();
    assert.equal(tips.length, 14, 'startup helper catalog includes the initial tip set');
    assert.ok(tips.some(tip => tip.title === 'Drag files into terminals'), 'startup helper catalog includes file drag/drop');
    assert.ok(tips.some(tip => tip.title === 'Ask YO!Agent for direction'), 'startup helper catalog includes YO!Agent guidance');
    assert.ok(tips.some(tip => tip.title === 'Review agent changes'), 'startup helper catalog includes Differ');
    assert.equal(api.readStartupHelperIndex(tips.length), 0, 'startup helper index defaults to first tip');
    api.writeStartupHelperIndex(15);
    assert.equal(api.readStartupHelperIndex(tips.length), 1, 'startup helper index wraps by catalog length');
    const generalHtml = api.preferencesPanelHtmlForTest('');
    assert.ok(generalHtml.includes('data-setting-path="general.startup_tips"'), 'Startup Tips setting renders in General');
    assert.ok(generalHtml.includes('Startup Tips'), 'Startup Tips setting uses Tips wording');
    assert.ok(generalHtml.indexOf('data-setting-path="general.auto_focus"') < generalHtml.indexOf('data-setting-path="general.startup_tips"'), 'Startup Tips setting follows Auto-focus');
    const src = fs.readFileSync('static_src/js/yomux/20_layout_state.js', 'utf8');
    assert.ok(src.includes("if (readOnlyMode || !startupHelpersEnabled) return null;"), 'startup helper does not render in readonly or disabled mode');
    assert.ok(src.includes("writeStartupHelperIndex((index + 1) % tips.length)"), 'startup helper advances the localStorage index when shown');
    assert.ok(src.includes("showStartupHelperTip({manual: true})"), 'Next tip action shows the next helper');
    assert.ok(src.includes("saveSettingsPatch(settingPatch('general.startup_tips', false))"), 'Turn off forever persists the General setting');
    assert.ok(src.includes('startupHelperPromptTitle(index, tips.length, tip)'), 'startup helper title includes tip number, total, and action prompt');
    assert.ok(src.includes("emitNotification('startupTip'"), 'startup helper uses the shared event emitter');
    assert.ok(src.includes("startupTip: Object.freeze({scope: 'global'"), 'startup helper uses the global notification rail');
    assert.equal(src.includes("common.hide"), false, 'startup helper relies on the toast X instead of a duplicate Hide action');
    assert.ok(src.includes('actions: [navAction, offAction]'), 'startup helper actions are nav plus Turn off Tips forever');
    assert.ok(/makeButton\(\{[\s\S]*?label: '<',[\s\S]*?showRelativeTip\(-1\)/.test(src), 'startup helper has a previous-tip arrow control through the shared button builder');
    assert.ok(/makeButton\(\{[\s\S]*?label: '>',[\s\S]*?showRelativeTip\(1\)/.test(src), 'startup helper has a next-tip arrow control through the shared button builder');
    assert.ok(src.includes('countdownMs: 45000'), 'Startup Tips stay visible for 45 seconds');
    const helperStart = src.indexOf('function showStartupHelperTip');
    const helperEnd = src.indexOf('function scheduleStartupHelperTip');
    assert.ok(helperStart >= 0 && helperEnd > helperStart, 'startup helper function block is present');
    assert.equal(src.slice(helperStart, helperEnd).includes('.focus('), false, 'startup helper code does not steal focus');
    const helperCss = fs.readFileSync('static_src/css/yomux/50_terminal_file_tree.css', 'utf8');
    assert.ok(/\.startup-helper-nav\s*\{[\s\S]*?display:\s*inline-flex/.test(helperCss), 'startup helper navigation is a compact arrow group');
    const bootSrc = fs.readFileSync('static_src/js/yomux/99_terminal_boot.js', 'utf8');
    assert.ok(/installRuntimeIntervals\(\);\s*scheduleStartupHelperTip\(\);/.test(bootSrc), 'startup helper is scheduled after initial boot intervals');
    assert.ok(src.includes("if (location.protocol === 'file:') return;"), 'startup helper is skipped in file:// browser fixtures');
    const settingsSrc = fs.readFileSync('tools/workspace/settings.py', 'utf8');
    assert.equal(serverSettingsSchema.DEFAULT_SETTINGS.general.startup_tips, true, 'Startup Tips setting defaults on server-side');
    assert.ok(settingsSrc.includes('"startup_helpers" in incoming'), 'legacy startup_helpers configs migrate to startup_tips');
  });

  test('Preferences follow shared menu order and notification ownership', () => {
    // Preferences with matching File-menu panels use that menu's shared order; app-wide sections frame them.
    const api = loadYomux('', ['1']);
    const bootstrapSource = fs.readFileSync('static_src/js/yomux/00_bootstrap_state.js', 'utf8');
    api.setActiveLocaleForTest('en');
    api.setClientSettingsPatchForTest({file_explorer: {index_exclude_dir_names: ['node_modules', 'backup'], index_exclude_paths: ['glob:**/.uploads/**']}});
    const html = api.preferencesPanelHtmlForTest('');
    const sectionOrder = [...html.matchAll(/data-preference-section="([^"]+)"/g)].map(match => match[1]);
    const expectedOrder = ['general', 'colors', 'sizes', 'terminal', 'editor_options', 'notifications', 'file_explorer', 'uploads', 'yoagent', 'performance', 'chat', 'github', 'cost', 'yolo', 'experimental'];
    assert.deepStrictEqual(sectionOrder, expectedOrder, 'Preferences sections follow the shared File-menu panel order where a matching section exists');
    assert.ok(bootstrapSource.includes('const FILE_MENU_PANEL_DEFINITIONS = Object.freeze([') && bootstrapSource.includes('const FILE_MENU_PREFERENCE_SECTION_ORDER = Object.freeze(['), 'File and Preferences ordering have one shared definition owner');
    const sectionHtml = title => {
      const start = html.indexOf(`data-preference-section="${title}"`);
      assert.ok(start >= 0, `${title} section renders`);
      const next = html.indexOf('data-preference-section="', start + 1);
      return next >= 0 ? html.slice(start, next) : html.slice(start);
    };
    assert.ok(sectionHtml('notifications').includes('data-setting-path="general.reload_on_update"'), 'server-version reload prompt is in Notifications');
    assert.ok(sectionHtml('notifications').includes('data-setting-path="general.reload_on_update_auto"'), 'server-version auto-reload is in Notifications');
    assert.equal(sectionHtml('notifications').includes('data-setting-path="updates.check_enabled"'), false, 'origin/main update check toggle is removed from Notifications');
    assert.ok(sectionHtml('notifications').includes('data-setting-path="updates.notify_level"'), 'origin/main update notification threshold is in Notifications');
    assert.equal(sectionHtml('performance').includes('data-setting-path="general.reload_on_update_auto"'), false, 'server-version auto-reload no longer lives in Performance');
    assert.equal(sectionHtml('performance').includes('data-setting-path="updates.check_enabled"'), false, 'origin/main update check no longer lives in Performance');
    assert.equal(sectionHtml('yoagent').includes('data-setting-path="yoagent.refresh_interval_seconds"'), false, 'YO!Agent Preferences no longer exposes the background transcript-summary interval');
    const costHtml = sectionHtml('cost');
    assert.ok(costHtml.includes('data-setting-path="cost.openai_pricing_profile"'), 'YO!cost Preferences exposes the OpenAI/Codex pricing profile');
    assert.ok(costHtml.includes('data-setting-path="cost.anthropic_pricing_profile"'), 'YO!cost Preferences exposes the Anthropic/Claude pricing profile');
    assert.ok(costHtml.includes('OpenAI / Codex pricing') && costHtml.includes('Anthropic / Claude pricing'), 'YO!cost uses provider-aware profile labels');
    assert.ok(costHtml.includes('Subscription records $0 marginal cost') && costHtml.includes('API list prices for comparison'), 'YO!cost explains the subscription counterfactual at both provider controls');
    assert.ok(costHtml.includes('API list prices') && costHtml.includes('Subscription ($0 marginal)'), 'YO!cost offers localized API-list and subscription choices');
    const fileExplorerHtml = sectionHtml('file_explorer');
    assert.ok(fileExplorerHtml.includes('data-setting-path="file_explorer.index_exclude_paths"'), 'Finder Preferences exposes explicit Quick Open exclusions');
    assert.equal(fileExplorerHtml.includes('data-setting-path="file_explorer.index_exclude_dir_names"'), false, 'Finder Preferences combines directory names and advanced rules into one control');
    assert.ok(fileExplorerHtml.includes('node_modules\nbackup\nglob:**/.uploads/**'), 'the combined Quick Open control renders directory names and advanced rules in one list');
    assert.ok(/data-setting-path="file_explorer\.index_exclude_paths"[^>]*data-setting-type="list"/.test(fileExplorerHtml), 'Quick Open exclusions use the shared multiline list control');
    assert.ok(fileExplorerHtml.includes('names, paths') && fileExplorerHtml.includes('glob:&lt;root-relative glob&gt;') && fileExplorerHtml.includes('regex:&lt;regular expression&gt;'), 'Quick Open exclusion help documents names, paths, glob and regex rules');
    assert.deepStrictEqual(canonical(api.quickOpenExclusionSettingPatchForTest(['node_modules', 'backup', '/tmp/generated', 'glob:**/.uploads/**', 'regex:(^|/)target(?:/|$)', 'backup'])), {
      file_explorer: {
        index_exclude_dir_names: ['node_modules', 'backup'],
        index_exclude_paths: ['/tmp/generated', 'glob:**/.uploads/**', 'regex:(^|/)target(?:/|$)'],
      },
    }, 'the combined Quick Open control splits exact directory names from advanced path rules without duplicates');
    const excludeItem = {path: 'file_explorer.index_exclude_paths', label: 'Quick Open exclusions', help: 'Exclude generated files with glob or regex patterns.'};
    assert.equal(api.preferenceItemMatches(excludeItem, 'performance ignore glob'), true, 'Preferences search finds Quick Open exclusions through shared performance/ignore/glob aliases');
    const appearanceHtml = sectionHtml('colors');
    assert.ok(appearanceHtml.includes('Global appearance'), 'Colors shows the renamed Global appearance field');
    assert.ok(appearanceHtml.includes('Global theme color'), 'Colors shows the renamed Global theme color field');
    assert.ok(appearanceHtml.indexOf('data-setting-path="appearance.active_color"') < appearanceHtml.indexOf('data-setting-path="appearance.terminal_theme"') && appearanceHtml.indexOf('data-setting-path="appearance.terminal_theme"') < appearanceHtml.indexOf('data-setting-path="appearance.editor_cursor_color"'), 'Global theme color precedes Terminal color theme and Cursor color');
    assert.ok(appearanceHtml.includes('Envy green'), 'Active color Green is labeled Envy green');
    assert.ok(appearanceHtml.includes('Deep ocean blue'), 'Active color Blue is labeled Deep ocean blue');
    assert.ok(appearanceHtml.includes('Blood orange'), 'Active color Orange is labeled Blood orange');
    assert.ok(appearanceHtml.includes('Solar gold'), 'Active color Yellow is labeled Solar gold');
    assert.ok(appearanceHtml.includes('Royal violet'), 'Active color Purple is labeled Royal violet');
    assert.ok(appearanceHtml.includes('Moon white'), 'Active color White is labeled Moon white');
    assert.equal(appearanceHtml.includes('Laser lime'), false, 'Laser lime is merged into Neon green');
    assert.ok(appearanceHtml.includes('Neon green'), 'One bright Neon green cursor choice is available');
    assert.ok(appearanceHtml.includes('Neon cyan'), 'Cursor color Neon cyan is available');
    assert.ok(appearanceHtml.includes('Neon magenta'), 'Cursor color Neon magenta is available');
    assert.ok(appearanceHtml.includes('Neon orange'), 'Cursor color Neon orange is available');
    assert.ok(/type="radio"[^>]*value="blue"[^>]*data-setting-path="appearance\.active_color"/.test(appearanceHtml), 'Active color Blue renders as a radio');
    assert.equal(appearanceHtml.includes('data-setting-path="appearance.yolo_rotate_ms"'), false, 'Active YO rotation is removed from Colors');
    assert.ok(/data-setting-path="appearance\.active_color"[\s\S]*data-setting-path="appearance\.editor_cursor_color"[\s\S]*data-setting-path="appearance\.separator_color"/.test(appearanceHtml), 'Theme, Cursor, and Separator colors stay in the requested order');
    assert.ok(/type="radio"[^>]*value="neon-cyan"[^>]*data-setting-path="appearance\.editor_cursor_color"/.test(appearanceHtml), 'Cursor color Neon cyan renders as a radio');
    const preferencesSource = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(/function layoutModePreferenceChoices\(\)\s*\{[\s\S]*layoutModeValues\.map\(value => \(\{value, label: t\(`menu\.view\.layout\.\$\{value\}`\)\}\)\)/.test(preferencesSource), 'Default layout choices derive from the shared View layout modes');
    assert.ok(/function activeColorPreferenceChoices\(\)\s*\{[\s\S]*UI_COLOR_CHOICES\.map\(value => activeColorPreferenceChoice\(value, t\(UI_COLOR_PRESETS\[value\]\.labelKey\)\)\)/.test(preferencesSource), 'Active color choices derive labels from the shared UI color parent');
    assert.ok(/function separatorColorPreferenceChoices\(\)[\s\S]*clientSettingsPayload\?\.choices\?\.\['appearance\.separator_color'\][\s\S]*SEPARATOR_COLOR_CHOICES[\s\S]*\.map\(separatorColorPreferenceChoice\)/.test(preferencesSource), 'Separator color choices sync to the backend allowlist with a local fallback');
    assert.ok(/function cursorColorPreferenceChoices\(\)\s*\{[\s\S]*clientSettingsPayload\?\.choices\?\.\['appearance\.editor_cursor_color'\][\s\S]*CURSOR_COLOR_CHOICES[\s\S]*\.map\(cursorColorPreferenceChoice\)/.test(preferencesSource), 'Cursor color choices sync to the backend allowlist with a local fallback');
    assert.ok(preferencesSource.includes("pref.appearance.editor_cursor_color.dark-${value.replace(/^neon-/, '')}"), 'Cursor labels follow the displayed light-mode palette');
    assert.ok(new RegExp(`preferences-radio-swatches joined[\\s\\S]*--preferences-radio-swatch:#3b82f6[\\s\\S]*--preferences-radio-swatch:${UI_PINS.textSelectionBg}`).test(appearanceHtml), 'Active color Blue radio shows connected actual dark/light accent swatches');
    assert.ok(/data-setting-path="appearance\.pane_ring_opacity"[^>]*data-setting-type="range"[^>]*min="5"[^>]*max="100"/.test(appearanceHtml), 'Pane ring opacity renders as a 5-100 Appearance slider');
    assert.equal(appearanceHtml.includes('data-setting-path="appearance.inactive_pane_gradient"'), false, 'Inactive pane gradient is removed from Appearance');
    assert.ok(/data-setting-path="appearance\.inactive_pane_dim_opacity"[^>]*data-setting-type="range"[^>]*min="0"[^>]*max="100"[^>]*step="1"/.test(appearanceHtml), 'Inactive pane opacity renders in one-point steps');
    const terminalHtml = sectionHtml('terminal');
    assert.ok(terminalHtml.includes('data-setting-path="appearance.tmux_status_bar"'), 'Terminal owns tmux status-bar placement');
    assert.ok(terminalHtml.includes('data-setting-path="terminal_editor.scrollback"'), 'Terminal owns scrollback');
    const sizesHtml = sectionHtml('sizes');
    assert.ok(/data-setting-path="appearance\.sync_font_sizes"[\s\S]*data-setting-path="appearance\.global_font_size"/.test(sizesHtml), 'Sizes starts with sync control and global font size');
    assert.equal(sizesHtml.includes('data-setting-path="appearance.ui_font_size"'), false, 'separate UI font size is hidden while synchronization is enabled');
    assert.equal(sizesHtml.includes('data-setting-path="appearance.terminal_font_size"'), false, 'separate terminal font size is hidden while synchronization is enabled');
     assert.ok(sizesHtml.includes('Global font size'), 'global font size renders in Sizes');
     const source = fs.readFileSync('static/yomux.js', 'utf8');
    assert.ok(source.includes("'appearance.global_font_size': 14"), 'global font size defaults to 14px');
     assert.ok(sizesHtml.includes('Sync all font sizes'), 'font-size synchronization control renders');
     assert.ok(source.includes("file_explorer_font_size: syncedFinderFontSize(size)"), 'enabling sync derives Finder size through the shared size helper');
     assert.ok(source.includes("function syncedFinderFontSize(globalSize)") && source.includes("Math.round(size * 0.12)"), 'synced runtime keeps Finder at least one pixel and at most 12% smaller');
     assert.ok(/if \(path === 'appearance\.sync_font_sizes' && value === true\)[\s\S]*file_explorer_font_size: syncedFinderFontSize\(size\)/.test(source), 'clicking sync sends every derived size in one settings update');
     assert.ok(/forcePreferences: path === 'appearance\.sync_font_sizes'/.test(source), 'clicking sync forces the Preferences panel to reconcile its dependent controls');
     assert.ok(/forcePreferences: options\.forcePreferences === true/.test(source), 'the settings response preserves the sync-control force-render request');
    api.setClientSettingsPatchForTest({appearance: {sync_font_sizes: false}});
    const separateSizesHtml = api.preferencesPanelHtmlForTest('');
    const separateAppearanceHtml = separateSizesHtml.slice(separateSizesHtml.indexOf('data-preference-section="sizes"'), separateSizesHtml.indexOf('data-preference-section="terminal"'));
    assert.equal(separateAppearanceHtml.includes('data-setting-path="appearance.global_font_size"'), false, 'global font size is hidden when synchronization is disabled');
    assert.ok(separateAppearanceHtml.includes('data-setting-path="appearance.ui_font_size"'), 'unchecking synchronization reveals the separate UI font size');
    assert.ok(separateAppearanceHtml.includes('data-setting-path="appearance.terminal_font_size"'), 'unchecking synchronization reveals the separate terminal font size');
    assert.ok(/data-setting-path="appearance\.tab_width"[\s\S]*data-setting-path="appearance\.max_tabs_per_pane"/.test(sizesHtml), 'Sizes contains layout dimensions');
    assert.ok(/data-setting-path="appearance\.pane_ring_opacity"[\s\S]*data-setting-path="appearance\.pane_spacing"[\s\S]*data-setting-path="appearance\.inactive_pane_dim_opacity"/.test(appearanceHtml), 'Pane spacing sits with the other pane settings in Appearance');
    assert.equal(sizesHtml.includes('data-setting-path="appearance.pane_spacing"'), false, 'Pane spacing is not repeated in Sizes');
    const editorOptionsHtml = sectionHtml('editor_options');
    assert.ok(/data-setting-path="terminal_editor\.word_wrap"[\s\S]*data-setting-path="editor\.autosave"/.test(editorOptionsHtml), 'Editor options groups editor behavior settings');
    assert.ok(sectionHtml('general').includes('data-setting-path="general.default_layout"'), 'Default layout lives in General');
    assert.ok(sectionHtml('general').includes('data-setting-path="appearance.date_time_hour_cycle"'), 'Date/time clock lives in General');
    assert.equal(sectionHtml('general').includes('data-setting-path="general.reload_on_update"'), false, 'Notify on server update no longer lives in General');
    // the GitHub section carries the watched-PRs list field.
    assert.ok(html.includes('data-setting-path="github.watched_prs"'), 'the GitHub section has the watched_prs list field');
    assert.equal(JSON.parse(fs.readFileSync('static/locales/en.json', 'utf8'))['pref.appearance.pane_ring_opacity.help'], 'Opacity of the active pane outline.', 'Pane ring opacity help describes the active outline');
    const settingsRuntimeSource = fs.readFileSync('static_src/js/yomux/50_editor_settings_runtime.js', 'utf8');
    assert.ok(settingsRuntimeSource.includes("Math.max(5, Math.min(100, numberSetting('appearance.pane_ring_opacity', 75)))"), 'Pane ring opacity runtime clamp allows 5%');
    assert.ok(settingsRuntimeSource.includes("root.setProperty('--pane-active-ring-opacity', `${percent}%`)"), 'The active pane ring opacity follows the 5-100% preference');
    assert.equal(settingsRuntimeSource.includes('Math.max(75, paneRingOpacity)'), false, 'The active pane ring must not force a 75% floor');
    assert.equal(settingsRuntimeSource.includes('inactive_pane_gradient'), false, 'Inactive pane gradient is removed from runtime settings');
    assert.ok(settingsRuntimeSource.includes("applyInactivePaneOpacity(numberSetting('appearance.inactive_pane_dim_opacity', 12))"), 'Inactive pane opacity defaults to 12% in runtime settings');
    assert.deepEqual(serverSettingsSchema.SETTING_LIMITS['appearance.pane_ring_opacity'], [5, 100], 'Pane ring opacity server settings clamp allows 5%');
    assert.equal('inactive_pane_gradient' in serverSettingsSchema.DEFAULT_SETTINGS.appearance, false, 'Inactive pane gradient is removed from server settings');
    assert.deepEqual(serverSettingsSchema.SETTING_LIMITS['appearance.inactive_pane_dim_opacity'], [0, 100], 'Inactive pane opacity server settings clamp is 0-100');
  });

  test('Preferences reset controls are fully localized', () => {
    // the Preferences global-reset UI (title, warning, both buttons, per-row Reset) is localized.
    const api = loadYomux('', ['1']);
    const zhHant = JSON.parse(fs.readFileSync('static/locales/zh-Hant.json', 'utf8'));
    api.i18nSetCatalogForTest('zh-Hant', zhHant);
    api.setActiveLocaleForTest('zh-Hant');
    // A non-default value makes the global-reset block render (it is hidden when everything is default).
    api.setClientSettingsPatchForTest({appearance: {ui_font_size: 19}});
    const html = api.preferencesPanelHtmlForTest('');
    assert.ok(html.includes(zhHant['pref.reset.title']), '#115: the global-reset title is localized');
    assert.ok(html.includes(zhHant['pref.reset.all']), '#115: the "Reset all defaults" button is localized');
    assert.ok(html.includes(`aria-label="${zhHant['pref.reset.aria']}"`), '#115: the reset group aria-label is localized');
    assert.ok(html.includes(`>${zhHant['common.reset']}</button>`), '#115: the per-row Reset button is localized');
    // No bare English reset literals leak through.
    assert.ok(!/>Global reset<|>Reset all defaults<|>Continue reset</.test(html), '#115: no English reset literals leak in a non-English locale');
    // Source guard: every reset literal routes through the shared reset owners.
    const src = fs.readFileSync('static/yomux.js', 'utf8');
    for (const key of ['title', 'confirmTitle', 'warning', 'confirmWarning', 'continue', 'all', 'aria']) {
      assert.ok(src.includes(`t('pref.reset.${key}'`), `#115: reset UI uses t('pref.reset.${key}')`);
    }
    for (const key of ['cancel', 'reset']) {
      assert.ok(src.includes(`t('common.${key}'`), `#115: reset UI uses t('common.${key}')`);
    }
  });

  test('Differ labels and comparison controls are localized', () => {
    // the menu bar, Modified-files panel, diff-ref, and comparison localize in a non-English
    // locale and leak no bare English; source guards confirm the builders route through t().
    const api = loadYomux('', ['1']);
    const zhHant = JSON.parse(fs.readFileSync('static/locales/zh-Hant.json', 'utf8'));
    api.i18nSetCatalogForTest('zh-Hant', zhHant);
    api.setActiveLocaleForTest('zh-Hant');
    api.setFileExplorerSessionFilesPayloadForTest({
      session: '1',
      loaded: true,
      errors: [],
      refs_by_repo: {'/repo/app': [{ref: 'abc123def456', short: 'abc123d', subject: 'older base commit'}]},
      repos: [{repo: '/repo/app', count: 1, touched_count: 1, added: 2, removed: 1, behind: 0, ahead: 1}],
      files: [{session: '1', agent: 'codex', status: 'M', repo: '/repo/app', path: 'README.md', abs_path: '/repo/app/README.md', mtime: 100, added: 2, removed: 1}],
    });
    const panel = api.fileExplorerChangesPanelHtml();
    assert.equal(panel.includes('changes-title'), false, 'standalone Differ omits the old redundant embedded Modified-files title');
    assert.ok(panel.includes(`>${zhHant['common.reload']}</button>`), '#121: the Modified-files Refresh button is localized');
    // C6/C15 follow-up: the FROM/TO text pickers are inline in each repo's localized comparison sentence
    // (no separate FROM/TO labels); assert the sentence's localized text stems surround the inputs.
    for (const stem of zhHant['diff.comparing'].split(/\{from\}|\{to\}/).map(s => s.trim()).filter(Boolean)) {
      assert.ok(panel.includes(stem), `#121/C15: the inline comparison sentence is localized ("${stem}")`);
    }
    assert.ok(/changes-repo-refs(?: compact)?[\s\S]*data-diff-ref-from[\s\S]*data-diff-ref-to/.test(panel), '#121/C15: the FROM/TO text pickers are present inline on the repo comparison line');
    assert.ok(panel.includes(`aria-label="${zhHant['diff.ref.from.aria']}"`), '#121: the FROM picker aria-label is localized');
    assert.ok(panel.includes(zhHant['changes.ahead.one'].replace('{count}', '1')), '#121: the Ahead-N-commit meta is localized (tPlural)');
    api.setDiffRefsByRepoForTest('/repo/app', {from: 'abc123def456', to: 'current'});
    const compactPanel = api.fileExplorerChangesPanelHtml();
    assert.match(compactPanel, /data-diff-ref-from[^>]*value="abc123d"|value="abc123d"[^>]*data-diff-ref-from/, '#121/C15: selected refs render as a short SHA without branch aliases');
    assert.deepEqual(api.diffRefPopoverSubjectPartsForTest({subject: 'Fix graph update (#123)'}), {description: 'Fix graph update', pr: '(#123)'}, '#121/C15: the picker keeps a PR number visible beside the description');
    assert.deepEqual(api.diffRefPopoverSubjectPartsForTest({ref: 'HEAD', aliases: ['HEAD', 'origin/main', 'main', 'keivenc/some-branch'], subject: 'Fix graph update (#123)'}), {description: '[origin/main] [main] [keivenc/some-branch] Fix graph update', pr: '(#123)'}, '#121/C15: the HEAD picker row shows all same-commit branch aliases as bracketed labels before its commit description');
    assert.equal(api.diffRefCompactDisplayForTest({ref: 'abc123def456', short: 'abc123d/HEAD main', commit: 'abc123def456'}), 'abc123d', '#121/C15: compact ref display omits /HEAD and branch aliases');
    // No bare English leaks in the localized Modified-files panel.
    assert.ok(!/>Modified files<|>Refresh<|>FROM <|>TO <|Ahead 1 commit|Comparing /.test(panel), '#121: no English leaks in the localized Modified-files panel');
    // Source guards: the menu/changes builders carry no bare English literals (all via t()).
    const appSrc = fs.readFileSync('static/yomux.js', 'utf8');
    for (const literal of ["menuCommand('Open file'", "menuCommand('Preferences'", "menuCommand('Log out'", "menuCommand('Refresh'", "menuSubmenu('Theme'", "menuCommand('Info Bar'", "menuCommand('No matching tabs'", "class=\"changes-title\">Modified files<", '>FROM <select', '`Comparing ${esc(from)} to ${esc(to)}`']) {
      assert.equal(appSrc.includes(literal), false, `#121: bare English literal removed: ${literal}`);
    }
    assert.ok(/else if \(windowRecord\) \{\s+const killSession = tmuxSessionKillCommand\(item, \{label: t\('menu\.tmux\.kill'\)\}\);/.test(appSrc), '#121: single-window session kill uses the localized menu key');
    // The pseudo-locale transforms a representative menu key (the completeness signal).
    const enXA = JSON.parse(fs.readFileSync('static/locales/en-XA.json', 'utf8'));
    assert.ok(/[⟦⟧]/.test(enXA['common.openFile']) && !/^Open file$/.test(enXA['common.openFile']), '#121: menu keys are pseudo-localized in en-XA');
  });

  test('Quick Open excludes pane tabs while matching menu commands', () => {
    const api = loadYomux('', ['1']);
    const prefsLabel = api.itemLabel(api.prefsItemId);
    api.setFileQuickOpenCandidatesForTest('/repo/app', [
      {name: 'notes.py', path: '/repo/app/notes.py', relative_path: 'notes.py'},
    ]);
    api.setCommandPaletteStateForTest('files', prefsLabel);
    assert.ok(!api.commandPaletteItems().some(item => item.group === 'Tabs' && item.label === prefsLabel), 'Cmd-P menu matches do not pull in pane-tab rows');
    api.setCommandPaletteStateForTest('command', 'notes');
    assert.ok(api.commandPaletteItems().some(item => item.category === 'file' && item.path === '/repo/app/notes.py'), 'DOIT.55: command-mode queries also blend matching file-index results');
    assert.equal(api.commandPaletteItems().some(item => item.group === 'File actions'), false, 'filename/command search never repeats the active file once per contextual terminal action');
    // `>` stays commands-only — no file candidates blended.
    api.setCommandPaletteStateForTest('files', `>${prefsLabel}`);
    assert.ok(!api.commandPaletteItems().some(item => item.path === '/repo/app/notes.py'), '#7: the > prefix stays commands-only');
    // An empty files-mode query must NOT dump the whole command corpus.
    api.setCommandPaletteStateForTest('files', '');
    assert.ok(!api.commandPaletteItems().some(item => item.group === 'Tabs'), '#7: empty files-mode query shows files only (no command dump)');
    // `@` stays reserved for symbols (no command blend).
    api.setCommandPaletteStateForTest('files', '@thing');
    assert.ok(!api.commandPaletteItems().some(item => item.group === 'Tabs'), '#7: @ stays reserved for symbols');
  });

  // macOS Finder list-view keyboard PARITY. The key->intent map is a PURE function, unit-tested here so the
  // full set of bindings is verified as behavior (not just source shape). Works for Finder AND Differ.
  test('Finder keyboard intent maps navigation selection and actions', () => {
    const api = loadYomux();
    const I = (key, mods = {}) => api.fileExplorerKeyIntent(key, {shift: !!mods.shift, mod: !!mods.mod, alt: !!mods.alt});
    // move + extend
    assert.equal(I('ArrowDown'), 'move-down', 'Down moves selection');
    assert.equal(I('ArrowUp'), 'move-up', 'Up moves selection');
    assert.equal(I('ArrowDown', {shift: true}), 'extend-down', 'Shift+Down extends');
    assert.equal(I('ArrowUp', {shift: true}), 'extend-up', 'Shift+Up extends');
    assert.equal(I('Home'), 'move-home');
    assert.equal(I('End'), 'move-end');
    assert.equal(I('Home', {shift: true}), 'extend-home');
    assert.equal(I('End', {shift: true}), 'extend-end');
    // expand / collapse / parent / child
    assert.equal(I('ArrowRight'), 'expand', 'Right expands / steps in');
    assert.equal(I('ArrowLeft'), 'collapse', 'Left collapses / steps out');
    // open + enclosing folder
    assert.equal(I('ArrowDown', {mod: true}), 'open', 'Cmd-Down = open');
    assert.equal(I('o', {mod: true}), 'open', 'Cmd-O = open');
    assert.equal(I('O', {mod: true}), 'open');
    assert.equal(I('ArrowUp', {mod: true}), 'enclosing', 'Cmd-Up = enclosing folder');
    // rename / select-all / preview / type-ahead
    assert.equal(I('Enter'), 'rename', 'Return = rename (Finder)');
    assert.equal(I('a', {mod: true}), 'select-all', 'Cmd-A = select all');
    assert.equal(I(' '), 'preview', 'Space = Quick Look preview');
    assert.equal(I('d'), 'typeahead', 'a letter is type-to-select');
    assert.equal(I('R'), 'typeahead');
    // NOT claimed (left for the OS / other shortcuts)
    assert.equal(I('ArrowRight', {mod: true}), null, 'Cmd-Right is not claimed');
    assert.equal(I('Enter', {mod: true}), null);
    assert.equal(I('Enter', {shift: true}), null);
    assert.equal(I('ArrowDown', {alt: true}), null, 'Alt combos not claimed');
    assert.equal(I(' ', {mod: true}), null);
    assert.equal(I('Tab'), null);
    assert.equal(I('Escape'), null);
    assert.equal(I('x', {mod: true}), null, 'Cmd-X is not a Finder nav key here');
  });

  // Source guards: the dispatcher wires each intent to the right live-tree action.
  test('YO!chat uses the virtual-tab and shared conversation contracts', () => {
    const api = loadYomux();
    assert.equal(api.resolveLayoutItem('chat'), api.chatItemId);
    assert.ok(api.virtualTabItems().includes(api.chatItemId));
    assert.equal(typeof api.TAB_TYPES.find(type => type.key === 'chat').focusSearch, 'function');

    const family = '👨‍👩‍👧‍👦';
    const emojiMatrix = ['😀', '👍🏽', '👩‍💻', family, '🏳️‍🌈', '🇺🇸', '1️⃣', '☕️', 'مرحبا 😀'];
    assert.deepStrictEqual(canonical(api.conversationClampSelectionToGraphemesForTest(family, 2, 3)), {start: 0, end: family.length});
    assert.equal(api.chatNotificationSnippetForTest(`${family}abc`, 1), `${family}…`);
    assert.equal(api.chatNotificationSnippetForTest(emojiMatrix.join(' '), 1000), emojiMatrix.join(' '), 'notification snippets preserve every exact emoji sequence');
    const input = {
      value: `a${family}b`,
      selectionStart: 2,
      selectionEnd: 3,
      setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
      dispatchEvent() {},
      focus() { this.focused = true; },
    };
    assert.equal(api.conversationInsertAtSelectionForTest(input, '👍🏽'), 'a👍🏽b', 'picker replacement expands a partial UTF-16 selection to the whole grapheme');
    assert.equal(input.selectionStart, 'a👍🏽'.length, 'caret lands after the complete inserted grapheme');
    assert.equal(input.focused, true, 'picker insertion restores composer focus');
    for (const glyph of emojiMatrix) api.rememberChatEmojiForTest(glyph);
    assert.deepStrictEqual(canonical(api.chatRecentEmojiForTest()), [...emojiMatrix].reverse(), 'recent emoji preserve exact graphemes in newest-first order');
    for (let index = 0; index < 30; index += 1) api.rememberChatEmojiForTest(`fixture-${index}`);
    assert.equal(api.chatRecentEmojiForTest().length, 24, 'browser-local emoji recents stay bounded');
    assert.ok(api.chatEmojiSearchTextForTest({emoji: family, names: {en: 'family'}, keywords: {en: ['parents']}}).includes('parents'), 'picker search uses localized CLDR keywords');
    const exactTimestamp = 1700000000;
    api.setDateTimeHourCycleForTest('24');
    assert.match(api.chatMessageTimestampForTest(exactTimestamp, exactTimestamp + 5 * 60 * 60), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} 5 hours ago$/, 'English chat timestamps combine the required exact 24-hour shape with age after four hours');
    api.setDateTimeHourCycleForTest('12');
    assert.match(api.chatMessageTimestampForTest(exactTimestamp, exactTimestamp + 5 * 60 * 60), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}[AP]M 5 hours ago$/, 'English exact chat timestamps retain the 12-hour preference without spacing the meridiem away from the clock');
    const nowSeconds = Date.now() / 1000;
    assert.equal(api.chatMessageTimestampForTest(nowSeconds, nowSeconds), '0 minutes ago', 'a just-created message starts at the explicit zero-minute state');
    assert.equal(api.chatMessageTimestampForTest(nowSeconds - 42, nowSeconds), '45 sec ago', 'sub-minute ages round up to the next five-second update');
    assert.equal(api.chatMessageTimestampForTest(nowSeconds - 181, nowSeconds), '3.1 min ago', 'minute ages retain one decimal and round upward');
    assert.equal(api.chatMessageTimestampForTest(nowSeconds - 3661, nowSeconds), '1.1 hours ago', 'ages over sixty minutes switch to rounded-up decimal hours');
    assert.equal(api.chatMessageTimestampForTest(nowSeconds - (1.25 * 24 * 60 * 60), nowSeconds).split(' ').slice(-3).join(' '), '1.3 days ago', 'ages over twenty-four hours switch to rounded-up decimal days');
    assert.match(api.chatMessageTimestampForTest(nowSeconds - (4.89 * 60 * 60), nowSeconds), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}[AP]M 4\.9 hours ago$/, 'ages after four hours retain both exact local time and precise relative age');
    assert.match(api.chatNotificationTimestampForTest(exactTimestamp, exactTimestamp + 5 * 60), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}[AP]M 5 min ago$/, 'chat notifications always include exact local time plus relative age, even when the timeline omits the exact time');
    assert.equal(api.chatMessageNotificationEligibleForTest({created_at_utc: exactTimestamp}, exactTimestamp + (8 * 60 * 60)), true, 'an eight-hour-old chat message remains eligible for one notification');
    assert.equal(api.chatMessageNotificationEligibleForTest({created_at_utc: exactTimestamp}, exactTimestamp + (8 * 60 * 60) + 1), false, 'a chat message older than eight hours never triggers a stale notification');
    assert.deepEqual(api.chatNotificationLinesForTest({username: 'keiven', body: 'hello', created_at_utc: exactTimestamp}, exactTimestamp + 5 * 60), [
      'keiven: hello',
      api.chatNotificationTimestampForTest(exactTimestamp, exactTimestamp + 5 * 60),
    ], 'in-app and system chat notifications share the message plus exact-time/relative-age lines');
    const html = api.chatMessageHtmlForTest({
      id: 7,
      created_at_utc: 1700000000,
      username: '<script>alert(1)</script>',
      sender_ip: '10.1.123.12',
      sender_instance_id: 'other-browser',
      client_message_uuid: 'm-7',
      body: `hello ${family} <img src=x>`,
    });
    assert.ok(html.includes('hello 👨‍👩‍👧‍👦 &lt;img src=x&gt;'));
    assert.ok(html.includes('10.1.123.12') && html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'exact username and server IP are rendered in the shared header');
    assert.ok(!html.includes('>YOU<'), 'human chat never replaces the authenticated username with YOU');
    assert.ok(!html.includes('<script>') && !html.includes('<img src=x>'));
    const selfApi = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {authUsername: 'keivenc'});
    const selfHtml = selfApi.chatMessageHtmlForTest({id: 8, created_at_utc: Date.now() / 1000, username: 'keivenc', sender_ip: '10.1.123.12', body: 'hello'});
    assert.ok(selfHtml.includes('keivenc') && selfHtml.includes('yochat-message-self">myself') && selfHtml.includes('0 minutes ago') && selfHtml.includes('10.1.123.12'), 'self rows keep the authenticated name and add myself, precise age, and IP in one metadata group');
    const tones = api.chatAuthorToneAssignmentsForTest([
      {username: 'guest'}, {username: 'guest'}, {username: 'keivenc'}, {username: 'guest2'},
    ]);
    assert.equal(new Set([...tones.values()]).size, 3, 'visible people receive distinct palette tones while one person stays consistent');
    const selfTones = selfApi.chatAuthorToneAssignmentsForTest([
      {username: 'guest'}, {username: 'keivenc'}, {username: 'guest2'},
    ]);
    assert.equal(selfTones.get('keivenc'), 2, 'the authenticated user reserves the existing gold palette tone');
    assert.ok([...selfTones].filter(([author]) => author !== 'keivenc').every(([, tone]) => tone !== 2), 'other visible people rotate through distinct theme tones without taking the self tone');
    assert.equal(api.chatYoagentQueryForTest('/yo summarize current tasks'), 'summarize current tasks');
    assert.equal(api.chatYoagentQueryForTest('plain message'), '');
    assert.equal(api.chatMessageRequestsYoagentForTest({body: '/yo summarize current tasks', is_question: false}), true, 'slash commands request YO!Agent independent of question classification');
    assert.equal(api.chatMessageRequestsYoagentForTest({body: 'are you there?', is_question: true}), true, 'ordinary questions consume the server-authoritative classification');
    assert.equal(api.chatMessageRequestsYoagentForTest({body: 'status update', is_question: false}), false, 'ordinary statements remain chat messages without invoking YO!Agent');
    const intro = api.chatIntroductionHtmlForTest();
    assert.ok(intro.includes('YO!Agent') && !intro.includes('YOmux') && intro.includes('`/yo &lt;query&gt;`') && intro.includes('ask me') && intro.includes('data-yoagent-markdown'), 'empty chat introduction speaks in YO!Agent first person and marks the command as inline Markdown code');
    assert.equal(new Set(Array.from({length: 40}, (_, index) => api.chatIntroductionGreetingKeyForTest(`browser-${index}`))).size, 3, 'stable browser identities distribute the introduction across all localized greetings');
    const agentMarkdown = api.chatMessageHtmlForTest({id: 11, created_at_utc: 1700000000, username: 'YO!Agent', body: '| City | Temp |\n| --- | --- |\n| San Jose | 65°F |'});
    assert.ok(agentMarkdown.includes('markdown-body') && agentMarkdown.includes('data-yoagent-markdown'), 'YO!chat marks YO!Agent messages for the shared sanitized Markdown renderer');
    assert.ok(!api.chatMessageHtmlForTest({id: 12, created_at_utc: 1700000000, username: 'alice', body: '**plain human text**'}).includes('data-yoagent-markdown'), 'human YO!chat messages remain escaped plain text');
    const mediaUrl = 'https://encrypted-tbn0.gstatic.com/images?q=fixture&amp;s=10';
    const mediaMessage = api.chatMessageHtmlForTest({id: 13, created_at_utc: nowSeconds, username: 'alice', body: `picture ${mediaUrl}`});
    assert.equal(api.chatMediaUrlMatchesForTest(mediaUrl)[0].url, 'https://encrypted-tbn0.gstatic.com/images?q=fixture&s=10', 'HTML-escaped query separators normalize only for the safe media request URL');
    assert.equal(api.chatMediaKindForTest('https://example.test/photo.webp'), 'image');
    assert.equal(api.chatMediaKindForTest('https://example.test/clip.webm'), 'video');
    assert.equal(api.chatMediaKindForTest('javascript:alert(1)'), '');
    assert.ok(mediaMessage.includes('yochat-media-thumbnail') && mediaMessage.includes('yochat-external-link'), 'safe external picture URLs render one escaped link plus a compact preview');
    const mediaItem = api.chatMediaItemForTest('https://example.test/photo.png');
    assert.equal(api.chatMediaUrlForItemForTest(mediaItem), 'https://example.test/photo.png');
    assert.equal(api.resolveLayoutItem(mediaItem), mediaItem, 'safe external media URLs round-trip through normal layout serialization');
    assert.deepStrictEqual([...api.chatMediaActionItemsForTest('https://example.test/photo.png')].map(item => item.id), ['tab', 'browser', 'copy', 'download'], 'thumbnail and full-tab controls consume one media action registry');

    api.setChatStateForTest({unread: [{id: 8, is_question: true}], typing: [{username: 'alice'}]});
    assert.deepStrictEqual(canonical(api.chatStatusTonesForTest()), ['attention', 'working']);
    api.setChatStateForTest({unread: [{id: 9, is_question: false}], typing: [{username: 'alice'}]});
    assert.deepStrictEqual(canonical(api.chatStatusTonesForTest()), ['cooldown', 'working']);
    api.setChatStateForTest({unread: [], typing: [{username: 'alice'}], acknowledgedTone: 'attention', acknowledgementStartedAt: Date.now()});
    const acknowledged = api.chatStatusMarkerHtmlForTest();
    assert.ok(acknowledged.includes('agent-window-status-dot--acknowledging'), 'acknowledgement reuses the shared gray status fade');
    assert.ok((acknowledged.match(/agent-window-status-dot/g) || []).length >= 2, 'green typing remains beside the gray acknowledgement');
    api.setChatStateForTest({unread: [], typing: [{username: 'person1'}, {username: 'person2'}, {username: 'person 3'}]});
    assert.equal(api.chatTypingTextForTest(), 'person1, person2, & person 3 are typing', 'three or more typists remain named with the compact English conjunction');
    api.setNotificationDeliveryForTest({inApp: false, system: false});
    api.chatMergeMessagesForTest([{id: 10, username: 'bob', sender_instance_id: 'other', client_message_uuid: 'm-10', body: 'new?', is_question: true}], {incoming: true});
    assert.equal(api.chatStatusMarkerHtmlForTest().includes('agent-window-status-dot--acknowledging'), false, 'a new message cancels an in-flight acknowledgement fade');
    assert.deepStrictEqual(canonical(api.chatStatusTonesForTest()), ['attention', 'working'], 'the new question restores red while typing remains green');

    const shared = fs.readFileSync('static_src/js/yomux/79_conversation_common.js', 'utf8');
    const chat = fs.readFileSync('static_src/js/yomux/82_chat_panel.js', 'utf8');
    const agent = fs.readFileSync('static_src/js/yomux/81_yoagent_panel.js', 'utf8');
    const conversationCss = fs.readFileSync('static_src/css/yomux/50_terminal_file_tree.css', 'utf8');
    assert.ok(shared.includes('function conversationMessageShellHtml('));
    assert.ok(agent.includes('return conversationMessageShellHtml({'), 'YO!Agent routes through the shared message builder');
    assert.ok(chat.includes('return conversationMessageShellHtml({'), 'YO!chat routes through the shared message builder');
    assert.ok(chat.includes("script.src = '/static/emoji-data.js'"), 'emoji CLDR data is lazy-loaded only when the picker opens');
    assert.ok(chat.includes('data-chat-search-bar hidden'), 'history search starts hidden until the shared focusSearch action opens it');
    assert.ok(/\.chat-actions-bar\[hidden\]\s*\{[^}]*display:\s*none/.test(conversationCss), 'hidden search chrome remains visually absent despite the shared actions-bar flex display');
    assert.ok(/\.chat-history-sentry \+ \.yochat-introduction\s*\{[^}]*margin-block-start:\s*auto/.test(conversationCss), 'short initial history consumes empty space above the introduction so the first card sits by the composer');
    assert.ok(!chat.includes('data-chat-load-older'), 'older history has no visible button and is loaded by upward scrolling');
    assert.ok(chat.includes("chatApiPost('/api/chat/yoagent'"), '/yo delegates through the dedicated server bridge to the existing YO!Agent pipeline');
    assert.ok(chat.includes("if (event.target.matches('[data-chat-input]')) setChatTyping(false);"), 'composer blur always clears typing, even when a draft remains');
    assert.ok(chat.includes('new IntersectionObserver(entries =>'), 'older history paging uses one gated sentry observer');
    assert.ok(chat.includes('if (!chatState.olderRequested || !entries.some(entry => entry.isIntersecting)) return;'), 'the sentry never transfers old bodies before explicit upward paging intent');
    assert.ok(chat.includes("scope.replace('request-controller', controller, value => value.abort());") && chat.includes("chatState.lifecycleScope?.dispose('chat-destroy');"), 'panel teardown disposes the shared owner and aborts stale read/search requests');
    assert.ok(chat.includes('const timelineBody = `${chatIntroductionHtml()}${messages.map('), 'the non-persisted YOmux introduction remains first even when the initial view contains messages');
    assert.ok(chat.includes('function chatTypingParticipantNames()') && chat.includes('if (chatTypingParticipantNames().length) tones.push(STATE_KEY.working)'), 'human and YO!Agent leases share one typing-presence and status owner');
    assert.ok(chat.includes('renderConversationMessageMarkdown(panel);'), 'YO!chat routes YO!Agent bodies through the same sanitized Markdown pass as YO!Agent');
    assert.ok(/chatMergeMessages\(\[payload\.message\]\);\s*renderChatPanel\(\{scrollBottom: chatState\.followTail\}\);\s*await chatAdvanceReadCursor/.test(chat), 'YO!Agent replies paint before read-cursor I/O can delay them');
    assert.ok(/chatMergeMessages\(\[payload\.message\]\);[\s\S]{0,180}renderChatPanel\(\{scrollBottom: true\}\);[\s\S]{0,180}await chatAdvanceReadCursor/.test(chat), 'committed self messages paint before read/bootstrap reconciliation');
    assert.ok(chat.includes("resetRuntimeInterval('chat-relative-times'") && chat.includes("clearRuntimeInterval('chat-relative-times')"), 'mounted chat ages repaint every five seconds through the shared runtime scheduler and stop on teardown');
    assert.ok(chat.includes('bindFileImagePreview(thumbnail, url'), 'external chat media hover reuses the shared bounded image-preview controller');
    assert.ok(!chat.includes('yoagentPendingIds'), 'YO!Agent typing has no divergent client-only pending source');
    assert.ok(!chat.includes("body: t('chat.yoagent.thinking')"), '/yo no longer renders a fake thinking message bubble');
    assert.ok(chat.includes('function chatTimelineIsNearBottom(') && chat.includes('options.scrollBottom === true || chatState.followTail'), 'one follow-tail owner scrolls appended messages only while the reader is at the tail');
    assert.ok(chat.includes('function syncChatTailState(') && chat.includes('syncChatTailState(panel, timeline);'), 'render, scroll, resize, and click-to-bottom share one New messages visibility owner');
    assert.ok(!chat.includes('readingHistory'), 'historical browsing is not a permanent flag that can disable tail following after returning to the bottom');
    assert.ok(/options\.destroy === true[\s\S]*chatState\.timelineSignature = ''[\s\S]*resetChatSearchState\(\)/.test(chat), 'panel recreation invalidates stale timeline and search chrome before the next initial render');
    assert.ok(chat.includes('const chatEmojiOverlayController = createDismissableOverlayController({'), 'emoji dismissal, Escape, and focus containment reuse the shared overlay controller');
    assert.ok(shared.includes('function conversationComposerHtml(') && agent.includes('conversationComposerHtml(') && chat.includes('conversationComposerHtml('), 'both conversation panels inherit one composer control-row owner');
    assert.ok(shared.includes('function conversationAutosizeTextarea(') && chat.includes('conversationAutosizeTextarea(input'), 'chat and Preferences reuse one textarea autosize owner');
    assert.ok(shared.includes("textarea.style.height = '0px'"), 'shared textarea autosizing measures from a collapsed baseline instead of preserving a stretched grid height');
    assert.ok(/\.chat-pane\s*\{[\s\S]*grid-template-areas:[\s\S]*"timeline"[\s\S]*"composer"/.test(conversationCss), 'chat timeline and composer use stable named grid rows when optional rows hide or appear');
    assert.ok(/\.chat-panel > \.panel-head\s*\{\s*grid-row:\s*1/.test(conversationCss) && /\.chat-panel > \.chat-actions-bar\s*\{\s*grid-row:\s*2/.test(conversationCss) && /\.chat-panel > \.chat-pane\s*\{[^}]*grid-row:\s*3[^}]*align-self:\s*stretch/.test(conversationCss), 'the hidden search bar cannot shift the chat body out of the flexible panel row and lift the composer off the bottom');
    assert.ok(chat.includes('class="chat-history-search-split"') && /\.chat-history-search-split\s*\{[^}]*grid-template-rows:\s*fit-content\(calc\(50% - var\(--space-2\)\)\) minmax\(0, 1fr\)/.test(conversationCss), 'search results and history share one bounded split whose result region cannot exceed half');
    assert.ok(/\.chat-search-results\s*\{[^}]*min-height:\s*0[^}]*overflow:\s*auto/.test(conversationCss) && /\.chat-timeline\s*\{[^}]*min-height:\s*0[^}]*overflow:\s*auto/.test(conversationCss), 'search results and ordinary history retain independent scroll owners');
    assert.ok(shared.includes('function conversationSendButtonHtml(') && agent.includes('conversationSendButtonHtml(') && chat.includes('conversationSendButtonHtml('), 'both conversation panels inherit one send-button owner');
    assert.ok(!fs.readFileSync('static/yomux.js', 'utf8').includes('YOLOMUX_EMOJI_DATA = ['), 'emoji data does not ride the main bundle');
    const emojiSource = JSON.parse(fs.readFileSync('static_src/build-manifest.json', 'utf8'))['emoji-data.js'][0];
    const emojiCatalog = fs.readFileSync(emojiSource, 'utf8');
    assert.ok(emojiCatalog.includes('globalThis.YOMUX_EMOJI_DATA = ['), 'emoji catalog publishes its canonical global');
    assert.ok(emojiCatalog.includes('globalThis.YOLOMUX_EMOJI_DATA = globalThis.YOMUX_EMOJI_DATA;'), 'emoji catalog aliases the same data for old clients');
    const emojiBuilder = fs.readFileSync('tools/build_emoji_catalog.py', 'utf8');
    assert.ok(emojiBuilder.includes('globalThis.YOMUX_EMOJI_DATA = '), 'emoji catalog generator emits the canonical global');
    assert.ok(emojiBuilder.includes('globalThis.YOLOMUX_EMOJI_DATA = globalThis.YOMUX_EMOJI_DATA;'), 'emoji catalog generator preserves the old global alias');
    const chatSource = fs.readFileSync('static_src/js/yomux/82_chat_panel.js', 'utf8');
    assert.equal((chatSource.match(/globalThis\.YOMUX_EMOJI_DATA \|\| globalThis\.YOLOMUX_EMOJI_DATA/g) || []).length, 2, 'chat prefers canonical emoji data and falls back to the old global before and after loading');
    assert.ok(fs.readFileSync('static/emoji-data.js', 'utf8').includes('Unicode Emoji 16.0 and CLDR 47.0.0'));
  });

  await testAsync('YO!chat releases its loading owner when a newer delta invalidates bootstrap', async () => {
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {authUsername: 'keivenc'});
    api.setChatStateForTest({loaded: true, loading: false, requestGeneration: 0});
    let resolveBootstrap;
    api.setFetchForTest(url => {
      const path = String(url);
      if (path.includes('/api/chat/bootstrap')) {
        return new Promise(resolve => {
          resolveBootstrap = () => resolve(jsonResponse({
            revision: 0,
            newer_cursor: 'bootstrap-cursor',
            older_cursor: null,
            read_up_to_id: 0,
            messages: [],
            typing: [],
          }));
        });
      }
      if (path.includes('/api/chat/delta')) {
        return Promise.resolve(jsonResponse({revision: 0, newer_cursor: 'delta-cursor', messages: []}));
      }
      throw new Error(`unexpected chat request ${path}`);
    });

    const bootstrap = api.loadChatBootstrapForTest();
    assert.equal(typeof resolveBootstrap, 'function');
    assert.equal(api.chatRequestStateForTest().loading, true);
    await api.loadChatDeltaForTest();
    resolveBootstrap();
    await bootstrap;

    const state = api.chatRequestStateForTest();
    assert.equal(state.loaded, true);
    assert.equal(state.loading, false, 'the invalidated bootstrap releases its own loading flag');
    assert.equal(state.loadingRequest, null, 'the loading owner is retired with the invalidated response');
    assert.equal(state.requestGeneration, 2, 'the newer delta remains the authoritative request generation');
  });

  await testAsync('YO!chat keeps an explicit older page when a live delta completes first', async () => {
    const api = loadYomux('', ['1'], 'http:', 'Linux x86_64', 'admin', {authUsername: 'keivenc'});
    api.setChatStateForTest({
      loaded: true,
      loading: false,
      requestGeneration: 0,
      olderGeneration: 0,
      olderCursor: 'older-cursor',
      hasMore: true,
      messages: [],
    });
    let resolveOlder;
    api.setFetchForTest(url => {
      const path = String(url);
      if (path.includes('/api/chat/page')) {
        return new Promise(resolve => {
          resolveOlder = () => resolve(jsonResponse({
            messages: [{id: 7, created_at_utc: 1700000000, username: 'alice', sender_instance_id: 'other', client_message_uuid: 'm-7', body: 'older'}],
            older_cursor: null,
            has_more: false,
          }));
        });
      }
      if (path.includes('/api/chat/delta')) {
        return Promise.resolve(jsonResponse({revision: 0, newer_cursor: 'delta-cursor', messages: []}));
      }
      throw new Error(`unexpected chat request ${path}`);
    });

    const older = api.loadOlderChatMessagesForTest();
    assert.equal(typeof resolveOlder, 'function');
    await api.loadChatDeltaForTest();
    resolveOlder();
    assert.equal(await older, true, 'the explicit page is not made stale by an unrelated live delta');

    const state = api.chatRequestStateForTest();
    assert.equal(state.loading, false);
    assert.deepStrictEqual([...state.messageIds], [7]);
    assert.equal(state.requestGeneration, 1);
    assert.equal(state.olderGeneration, 1);
  });

  await testAsync('cursorless touch suppresses hover popovers and passive auto-focus without disabling iPad trackpads', async () => {
    const touchApi = loadYomux('', ['1'], 'http:', 'iPad', 'admin', {
      coarsePointer: true,
      hoverCapable: false,
      fireTimeoutDelays: [0],
    });
    touchApi.setAutoFocusEnabledForTest(true);
    assert.equal(touchApi.browserHasCursorHoverForTest(), false, 'a touch-only iPad has no cursor-hover capability');
    assert.equal(touchApi.autoFocusCanFollowCursorForTest(), false, 'the saved preference cannot passively move focus on a touch-only device');

    const anchor = new TestElement('touch-hover-anchor');
    const popover = new TestElement('touch-hover-popover');
    anchor.appendChild(popover);
    let opens = 0;
    const controller = touchApi.createHoverPopoverForTest({
      anchor,
      popover,
      showDelay: 0,
      hideDelay: 0,
      onOpen: () => { opens += 1; },
    });
    for (const listener of anchor.listeners.get('pointerenter') || []) listener({pointerType: 'touch', target: anchor});
    await flushAsyncWork();
    assert.equal(opens, 0, 'touch pointerenter cannot queue a sticky hover popover');

    anchor.hovered = true;
    controller.openNow();
    assert.equal(anchor.classList.contains('popover-open'), true, 'the controller can represent an already-open legacy popover');
    for (const listener of anchor.listeners.get('pointerdown') || []) listener({pointerType: 'touch', target: anchor});
    assert.equal(anchor.classList.contains('popover-open'), false, 'touching the tab clears an existing hover popover');

    for (const listener of anchor.listeners.get('pointerenter') || []) listener({pointerType: 'mouse', target: anchor});
    await flushAsyncWork();
    assert.equal(opens, 2, 'a mouse pointer still opens the same popover controller');
    assert.equal(touchApi.autoFocusCanFollowCursorForTest(), true, 'a newly observed mouse pointer enables follow-on passive focus even before a tablet updates its media query');

    const trackpadApi = loadYomux('', ['1'], 'http:', 'iPad', 'admin', {coarsePointer: true, hoverCapable: true});
    trackpadApi.setAutoFocusEnabledForTest(true);
    assert.equal(trackpadApi.browserHasCursorHoverForTest(), true, 'an iPad with a trackpad or mouse exposes hover capability');
    assert.equal(trackpadApi.autoFocusCanFollowCursorForTest(), true, 'cursor-capable iPads retain passive auto-focus');
  });

  test('open-file identity and in-flight opens stay on the file-state record', () => {
    const api = loadYomux('', ['file-state-owner']);
    const path = '/repo/README.md';
    const identity = {file_identity: 'id:readme'};
    api.setOpenFileStateForTest(path, {kind: 'text', fileIdentity: identity.file_identity});
    const promise = Promise.resolve();
    api.setFileOpenPromiseForTest(path, promise);
    assert.equal(api.openPathForPhysicalFileForTest('/repo/README-link.md', identity), path, 'identity dedupe finds the existing file-state record without a parallel path map');
    assert.equal(api.fileOpenPromiseForTest(path), promise, 'the per-path in-flight open promise is retained on that same record');
  });

}

module.exports = {runEditorPreviewSuite};
