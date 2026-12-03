// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Shared Claude/Codex/OpenCode tmux-window activity state for pane tabs, Tabber, Info Bar, and popovers.

// Short product label for the waiting-on-user state; the same text the ASK badge shows.
const AGENT_WINDOW_ASK_LABEL = 'ASK';
const AGENT_WINDOW_VISIBLE_TONES = Object.freeze([STATE_KEY.working, 'attention', 'blocked', 'unavailable', 'cooldown']);
const AGENT_WINDOW_AGGREGATE_TONES = Object.freeze(['attention', 'blocked', 'unavailable', 'cooldown', STATE_KEY.working]);
const AGENT_WINDOW_METADATA_FIELDS = Object.freeze([
  'pane', 'pane_target', 'pid', 'window_name', 'label', 'window_label', 'current', 'window_active',
    'path', 'paths', 'path_entries', 'git', 'transcript', 'transcript_id', 'agent_session_id', 'cwd',
  'queued_followup_question',
]);

function agentWindowVisibleTone(value) {
  return AGENT_WINDOW_VISIBLE_TONES.includes(value);
}

function agentWindowStatusColorTone(tone) {
  return ['blocked', 'unavailable'].includes(tone) ? 'attention' : tone;
}

function agentWindowPathEntries(agent) {
  const entries = [];
  const seen = new Set();
  const addEntry = (value, fallback = {}) => {
    let path = '';
    let mtime = Number(fallback.mtime || 0);
    let git = fallback.git && typeof fallback.git === 'object' ? fallback.git : null;
    if (value && typeof value === 'object') {
      path = String(value.path || value.root || '').trim();
      mtime = Number(value.mtime || mtime || 0);
      git = value.git && typeof value.git === 'object' ? value.git : git;
    } else {
      path = String(value || '').trim();
    }
    if (!path || seen.has(path)) return;
    seen.add(path);
    entries.push({path, mtime: Number.isFinite(mtime) ? mtime : 0, git});
  };
  for (const entry of Array.isArray(agent?.path_entries) ? agent.path_entries : []) addEntry(entry);
  for (const entry of Array.isArray(agent?.paths) ? agent.paths : []) addEntry(entry, {git: agent?.git});
  return entries;
}

function agentWindowPrimaryGit(agent) {
  if (agent?.git && typeof agent.git === 'object') return agent.git;
  const entry = agentWindowPathEntries(agent).find(item => item.git && typeof item.git === 'object');
  return entry?.git || null;
}

function agentWindowPrimaryPath(agent) {
  const entry = agentWindowPathEntries(agent).find(item => item.path);
  return entry?.path || String(agent?.path || '').trim();
}

function agentWindowIndex(agent) {
  const value = agent?.window_index ?? agent?.window;
  return value === null || value === undefined || String(value).trim() === '' ? null : tmuxWindowIndexKey(value);
}

function agentWindowPayloadKey(agent) {
  const index = agentWindowIndex(agent);
  const kind = agentWindowKind(agent?.kind);
  return index !== null && kind ? `${index}:${kind}` : '';
}

function agentWindowSameInstance(left, right) {
  if (agentWindowPayloadKey(left) !== agentWindowPayloadKey(right)) return false;
  const leftProcess = String(left?.process_instance_id || '');
  const rightProcess = String(right?.process_instance_id || '');
  if (leftProcess || rightProcess) {
    return leftProcess !== '' && leftProcess === rightProcess
      && String(left?.pane_target || left?.pane || '') === String(right?.pane_target || right?.pane || '');
  }
  return true;
}

function agentWindowInfoPane(info, agent) {
  const panes = Array.isArray(info?.panes) ? info.panes : [];
  const paneTarget = String(agent?.pane_target || agent?.pane || '').trim();
  if (paneTarget) {
    const exact = panes.find(item => [item?.target, item?.pane_id].some(value => String(value || '').trim() === paneTarget));
    if (exact) return exact;
  }
  const index = agentWindowIndex(agent);
  if (index === null) return null;
  const windowPanes = panes.filter(item => tmuxWindowIndexKey(item?.window_index ?? item?.window) === index);
  return windowPanes.length === 1 ? windowPanes[0] : null;
}

function agentWindowPhysicalKey(agent, info = null) {
  const infoPane = agentWindowInfoPane(info, agent);
  const pane = String(infoPane?.target || infoPane?.pane_id || agent?.pane_target || agent?.pane || '').trim();
  if (pane) return `pane:${pane}`;
  const index = agentWindowIndex(agent);
  if (index === null) return agentWindowPayloadKey(agent);
  return `window:${index}`;
}

function agentWindowStateKey(state) {
  const key = String(state || '').trim();
  if (key === 'run') return STATE_KEY.working;
  if (key === 'paused') return STATE_KEY.blocked;
  return key === 'blocked' ? STATE_KEY.blocked : key;
}

function agentWindowIsWorkingState(state) {
  return agentWindowStateKey(state) === STATE_KEY.working;
}

// A working state comes from the live screen classifier, while transcript timestamps describe
// historical persisted activity. Consumers that show both the state glyph and an "Ago" value
// must use this liveness clock first so a visibly working window cannot look hours old.
function agentWindowWorkingRecencyTs(agent, nowSeconds = Date.now() / 1000) {
  if (!agentWindowIsWorkingState(agent?.state)) return 0;
  const now = Number(nowSeconds);
  return Number.isFinite(now) && now > 0 ? now : 0;
}

function agentWindowIsAttentionState(state) {
  return AGENT_WINDOW_ATTENTION_STATES.has(agentWindowStateKey(state));
}

function agentWindowIsUnavailableState(state) {
  return agentWindowStateKey(state) === 'unavailable';
}

function agentWindowActivityTone(state) {
  const key = agentWindowStateKey(state);
  if (key === STATE_KEY.working) return STATE_KEY.working;
  if (key === 'blocked') return 'blocked';
  if (key === 'cooldown') return 'cooldown';
  if (key === 'attention') return 'attention';
  if (key === 'active') return 'active';
  if (key === 'settled') return 'settled';
  if (key === 'unavailable') return 'unavailable';
  return STATE_KEY.idle;
}

function agentWindowStateRank(state) {
  return {[STATE_KEY.working]: 0, [STATE_KEY.approval]: 1, [STATE_KEY.needsInput]: 2, blocked: 2, unavailable: 3, [STATE_KEY.idle]: 4}[agentWindowStateKey(state)] ?? 9;
}

function agentWindowActivityVisualRank(state) {
  const tone = agentWindowActivityTone(state);
  if (tone === 'attention' || tone === 'blocked') return 0;
  // A live worker wins over a completed worker. Otherwise a yellow child can make the session
  // look stopped while another child is still doing work.
  if (tone === STATE_KEY.working) return 1;
  if (tone === 'cooldown') return 2;
  if (tone === 'unavailable') return 0;
  if (tone === 'active') return 3;
  return 9;
}

function agentWindowKind(value) {
  const key = String(value || '').trim().toLowerCase();
  return key === 'claude' || key === 'codex' || key === 'opencode' ? key : '';
}

function agentWindowCanonicalLabel(windowIndex, agentKey, fallback = '') {
  const kind = agentWindowKind(agentKey);
  if (!kind) return String(fallback || '').trim();
  const index = tmuxWindowIndexKey(windowIndex);
  return index !== null ? `${index}:${kind}` : kind;
}

function normalizedAgentWindowPayload(agent) {
  const kind = agentWindowKind(agent?.kind);
  const windowIndex = tmuxWindowNumber(agent?.window_index ?? agent?.window);
  const windowText = windowIndex !== null ? String(windowIndex) : String(agent?.window || '').trim();
  const canonical = agentWindowCanonicalLabel(windowText || agent?.window_index, kind, agent?.window_label || agent?.label || kind);
  const pathEntries = agentWindowPathEntries(agent);
  const git = agentWindowPrimaryGit(agent);
  const normalized = {
    ...agent,
    kind,
    window: windowText,
    window_index: windowIndex,
    label: String(agent?.label || canonical),
    window_label: canonical,
    pid: Number.isFinite(Number(agent?.pid)) && Number(agent.pid) > 0 ? Math.floor(Number(agent.pid)) : agent?.pid,
    current: typeof agent?.current === 'boolean' ? agent.current : typeof agent?.window_active === 'boolean' ? agent.window_active : typeof agent?.active === 'boolean' ? agent.active : agent?.current,
    window_active: typeof agent?.window_active === 'boolean' ? agent.window_active : typeof agent?.current === 'boolean' ? agent.current : typeof agent?.active === 'boolean' ? agent.active : agent?.window_active,
    path: pathEntries[0]?.path || String(agent?.path || ''),
    paths: pathEntries.map(item => item.path),
    path_entries: pathEntries,
    git,
  };
  delete normalized.active;
  return normalized;
}

function agentWindowPayloadRows(value) {
  return Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];
}

function agentWindowLiveKindFromInfo(info, agent) {
  const pane = agentWindowInfoPane(info, agent);
  for (const value of [pane?.process_label, pane?.window_name, pane?.command]) {
    const kind = agentWindowKind(value);
    if (kind) return kind;
  }
  return '';
}

function agentWindowMetadataPayload(agent) {
  const metadata = {};
  for (const field of AGENT_WINDOW_METADATA_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(agent || {}, field)) metadata[field] = agent[field];
  }
  return metadata;
}

function mergedAgentWindowMetadataRows(activityRows, infoRows, info = null) {
  const rowsByKey = new Map();
  const looseRows = [];
  const sources = [
    {rows: infoRows, priority: 1},
    {rows: activityRows, priority: 2},
  ];
  for (const source of sources) {
    for (const row of source.rows) {
      const key = agentWindowPhysicalKey(row, info);
      if (!key) {
        looseRows.push(row);
        continue;
      }
      const current = rowsByKey.get(key);
      const liveKind = agentWindowLiveKindFromInfo(info, row);
      const rowKind = agentWindowKind(row?.kind);
      const currentKind = agentWindowKind(current?.row?.kind);
      const liveKindDecision = liveKind && rowKind !== currentKind
        ? rowKind === liveKind
        : null;
      const preferred = !current
        || liveKindDecision === true
        || (liveKindDecision === null && source.priority > current.priority);
      if (preferred) rowsByKey.set(key, {row, priority: source.priority});
    }
  }
  return [...rowsByKey.values()].map(item => ({
    kind: item.row.kind,
    window: item.row.window,
    window_index: item.row.window_index,
    state: agentWindowBootstrapMetadataState(item.row) || STATE_KEY.idle,
    ...agentWindowMetadataPayload(item.row),
  })).concat(looseRows.map(row => ({
    kind: row.kind,
    window: row.window,
    window_index: row.window_index,
    state: agentWindowBootstrapMetadataState(row) || STATE_KEY.idle,
    ...agentWindowMetadataPayload(row),
  })));
}

function agentWindowStatusVisualSignature(payload = {}) {
  const rows = agentWindowPayloadRows(payload?.agent_windows)
    .map(agent => normalizedAgentWindowPayload(agent))
    .map(agent => ({
      kind: agent.kind,
      process_instance_id: String(agent.process_instance_id || ''),
      window_index: agentWindowIndex(agent),
      state: agentWindowStateKey(agent.state),
      current: agentWindowPayloadCurrent(agent) === true,
      window_active: agent.window_active === true,
      working_elapsed_seconds: Number.isFinite(Number(agent.working_elapsed_seconds)) ? Math.floor(Number(agent.working_elapsed_seconds)) : null,
      working_stopped_ts: Number.isFinite(Number(agent.working_stopped_ts)) ? Number(agent.working_stopped_ts) : null,
      last_active_ts: Number.isFinite(Number(agent.last_active_ts)) ? Number(agent.last_active_ts) : null,
      idle_since: Number.isFinite(Number(agent.idle_since)) ? Number(agent.idle_since) : null,
      attention_key: String(agent.attention_key || ''),
      attention_acknowledged: agent.attention_acknowledged === true,
      cooldown_attention_key: String(agent.cooldown_attention_key || ''),
      cooldown_acknowledged: agent.cooldown_acknowledged === true,
    }))
    .sort((a, b) => String(a.window_index ?? '').localeCompare(String(b.window_index ?? '')) || a.kind.localeCompare(b.kind));
  return JSON.stringify(rows);
}

function mergeAgentWindowPayload(base, candidates) {
  const key = agentWindowPayloadKey(base);
  const enrich = candidates
    .map(rows => rows.find(row => agentWindowPayloadKey(row) === key))
    .find(Boolean) || {};
  const merged = {...base};
  const metadata = agentWindowMetadataPayload(enrich);
  for (const [field, value] of Object.entries(metadata)) {
    if (merged[field] === undefined || merged[field] === null || merged[field] === '') merged[field] = value;
  }
  if (!agentWindowPathEntries(merged).length && agentWindowPathEntries(enrich).length) {
    merged.path = enrich.path;
    merged.paths = enrich.paths;
    merged.path_entries = enrich.path_entries;
    merged.git = enrich.git;
  }
  if (!(merged.git && typeof merged.git === 'object') && enrich.git && typeof enrich.git === 'object') merged.git = enrich.git;
  if (typeof merged.current !== 'boolean' && typeof enrich.current === 'boolean') merged.current = enrich.current;
  if (typeof merged.window_active !== 'boolean' && typeof enrich.window_active === 'boolean') merged.window_active = enrich.window_active;
  if ((!Number.isFinite(Number(merged.pid)) || Number(merged.pid) <= 0) && Number.isFinite(Number(enrich.pid)) && Number(enrich.pid) > 0) merged.pid = enrich.pid;
  return normalizedAgentWindowPayload(merged);
}

function agentWindowPayloadCurrent(agent) {
  if (typeof agent?.current === 'boolean') return agent.current;
  if (typeof agent?.window_active === 'boolean') return agent.window_active;
  if (typeof agent?.active === 'boolean') return agent.active;
  return null;
}

function activeTmuxWindowIndexFromInfo(info = null) {
  const panes = Array.isArray(info?.panes) ? info.panes : [];
  for (const pane of [
    panes.find(item => item?.window_active === true && item?.active === true),
    panes.find(item => item?.window_active === true),
    info?.selected_pane,
  ]) {
    const index = tmuxWindowIndexKey(pane?.window_index ?? pane?.window);
    if (index !== null) return index;
  }
  return null;
}

function agentWindowWithInfoActiveWindow(agent, activeIndex = null) {
  if (activeIndex === null) return agent;
  const agentIndex = agentWindowIndex(agent);
  if (agentIndex === null) return agent;
  const active = agentIndex === activeIndex;
  if (agent?.current === active && agent?.window_active === active) return agent;
  return {...agent, current: active, window_active: active};
}

function sessionAgentWindowScreenIsWorking(payload) {
  return String(payload?.screen?.key || '') === STATE_KEY.working;
}

function agentWindowSnapshotRevision(payload) {
  const revision = Number(payload?.agent_window_snapshot_revision || 0);
  return Number.isInteger(revision) && revision > 0 ? revision : 0;
}

function agentWindowSnapshotIsAuthoritative(payload) {
  return payload?.agent_window_status_fresh === true && agentWindowSnapshotRevision(payload) > 0
    && typeof goAgentStatusUsesActivityFallback === 'function' && goAgentStatusUsesActivityFallback();
}

function agentWindowActivitySnapshotFresh(payload) {
  if (typeof payload?.agent_window_status_fresh === 'boolean') return payload.agent_window_status_fresh;
  return payload?.cache?.stale !== true;
}

function agentWindowSnapshotRevisionsMismatch(hasStateRows, stateRevision, activityRevision) {
  return hasStateRows && stateRevision > 0 && activityRevision > 0 && stateRevision !== activityRevision;
}

function agentErrorIsBlocking(error) {
  const text = String(error || '').toLowerCase();
  if (!text) return false;
  return !(/transcript not found/.test(text) || /^missing /.test(text));
}

function agentWindowBootstrapMetadataState(agent) {
  const state = agentWindowStateKey(agent?.state);
  if ([STATE_KEY.working, STATE_KEY.idle, STATE_KEY.blocked, STATE_KEY.approval, STATE_KEY.needsInput, STATE_KEY.needsApproval, 'unavailable', 'done'].includes(state)) return state;
  const status = String(agent?.status || '').trim().toLowerCase();
  if (!status && !agent?.error) return null;
  if (agentErrorIsBlocking(agent?.error) || /blocked|denied|rejected|error|failed|failure|stuck/.test(status)) return STATE_KEY.blocked;
  if (/permission|approval|approve|confirm/.test(status)) return STATE_KEY.approval;
  if (/needs input|waiting for input|awaiting input|user input|input required|waiting for user|paused/.test(status)) return STATE_KEY.needsInput;
  if (/done|completed|complete|finished|success/.test(status)) return 'done';
  if (/^(working|running|run)$/.test(status)) return STATE_KEY.working;
  return STATE_KEY.idle;
}

// Legacy screen/tmux inputs enter once as window rows before any surface classifies them.
function sessionAgentWindowBootstrapRows(session, info, payload) {
  const rows = [];
  const knownKinds = [...new Set(agentWindowPayloadRows(info?.agents).map(agent => agentWindowKind(agent.kind)).filter(Boolean))];
  const fallbackKind = agentWindowKind(payload.agent_kind || payload.screen?.agent_kind) || (knownKinds.length === 1 ? knownKinds[0] : 'codex');
  const promptCleared = promptAttentionIsCleared(session, promptAttentionPayloadSignature(payload), payload);
  for (const windowRecord of tmuxSignalWindowsForSession(session)) {
    const panes = Array.isArray(windowRecord?.panes) ? windowRecord.panes : [];
    const pane = panes.find(tmuxSignalPaneCommandIsAgent)
      || panes.find(tmuxSignalPaneActionRequired);
    if (!pane) continue;
    const kind = agentWindowKind(tmuxSignalPaneCommand(pane)) || fallbackKind;
    const attention = !promptCleared && (windowRecord.bell_flag === true || panes.some(tmuxSignalPaneActionRequired));
    const quiet = windowRecord.silence_flag === true && !tmuxSignalWindowIsRecentlyActive(windowRecord);
    const state = attention ? STATE_KEY.needsInput : pane.dead === true || quiet ? 'done'
      : tmuxSignalWindowIsRecentlyActive(windowRecord) ? STATE_KEY.working : STATE_KEY.idle;
    rows.push(normalizedAgentWindowPayload({kind, state, window_index: windowRecord.window_index,
      pane_target: tmuxSignalPaneTarget(pane), current: windowRecord.active === true,
      bootstrapReason: attention ? stateReason(panes.some(tmuxSignalPaneActionRequired) ? 'tmuxActionRequired' : 'tmuxBellAlert')
        : pane.dead === true ? tmuxSignalDeadText(pane) : stateReason('tmuxSilenceAlert'),
      attention_key: promptAttentionClearKey(session, promptAttentionPayloadSignature(payload), payload),
      attention_acknowledged: promptCleared}));
  }
  const screenState = payload.screen?.key === 'error' ? STATE_KEY.blocked : String(payload.screen?.key || '');
  const promptState = payload.prompt?.visible === true
    ? payload.prompt.yes_selected === true ? STATE_KEY.approval : STATE_KEY.needsInput : screenState;
  const screenText = String(payload.prompt?.visible === true ? payload.prompt.question_text || payload.prompt.text || '' : payload.screen?.question_text || payload.screen?.text || '');
  const supportedState = [STATE_KEY.working, STATE_KEY.blocked, STATE_KEY.approval, STATE_KEY.needsInput, STATE_KEY.needsApproval].includes(promptState);
  if (supportedState && !rows.some(row => row.state === promptState)) {
    const existing = rows.find(row => row.current) || rows[0];
    if (existing) {
      if (existing.state !== STATE_KEY.needsInput || promptState === STATE_KEY.blocked) {
        existing.state = promptState;
        existing.screen_text = screenText;
        if (screenText) existing.bootstrapReason = screenText;
      }
    } else {
      rows.push(normalizedAgentWindowPayload({kind: fallbackKind,
        state: promptState || STATE_KEY.idle, screen_text: screenText, bootstrapReason: screenText, attention_key: promptAttentionClearKey(session, promptAttentionPayloadSignature(payload), payload),
        attention_acknowledged: promptCleared}));
    }
  }
  if (!rows.length && payload.enabled === true && !agentWindowPayloadRows(info?.agents).length && !agentWindowPayloadRows(info?.agent_windows).length) {
    rows.push(normalizedAgentWindowPayload({kind: fallbackKind, state: STATE_KEY.idle}));
  }
  return rows;
}

function sessionAgentWindowStatusModel(session, info = null, autoPayload = null) {
  const view = tabberViewDescriptorForSession(session);
  if (view) {
    info = sessionMetadataForLayoutItem(session, info);
    session = view.sourceSession;
  }
  const statePayload = autoPayload || autoApproveStates.get(session) || {};
  const activityPayload = tabberActivityPayload?.agent_windows && typeof tabberActivityPayload.agent_windows === 'object'
    ? tabberActivityPayload.agent_windows[String(session || '')]
    : null;
  let stateRows = agentWindowActivitySnapshotFresh(statePayload) ? agentWindowPayloadRows(statePayload.agent_windows) : [];
  let activityRows = agentWindowActivitySnapshotFresh(tabberActivityPayload)
    ? agentWindowPayloadRows(activityPayload)
    : [];
  if (view) {
    const matchesWindow = agent => tmuxWindowNumber(agent.window ?? agent.window_index) === Number(view.windowIndex);
    stateRows = stateRows.filter(matchesWindow);
    activityRows = activityRows.filter(matchesWindow);
  }
  const stateRevision = agentWindowSnapshotRevision(statePayload);
  const activityRevision = agentWindowSnapshotRevision(tabberActivityPayload);
  // A positive generation is an immutable statusd snapshot. Never enrich its rows from a
  // different Tabber generation: stale metadata is acceptable, stale state-adjacent fields are
  // not. Old clients have no revision and retain the established compatibility behavior.
  const revisionMismatch = agentWindowSnapshotRevisionsMismatch(stateRows.length > 0, stateRevision, activityRevision);
  const trustedActivityRows = revisionMismatch ? [] : activityRows;
  const infoRows = agentWindowPayloadRows(info?.agent_windows);
  const liveAgentRows = agentWindowPayloadRows(info?.agents);
  // `/api/auto-approve` owns each window's visible status. Tabber metadata may identify the
  // physical pane and carry the Go classifier's queued-question hint, but it cannot replace
  // the canonical row state, tone, transition, or acknowledgement.
  const metadataRows = mergedAgentWindowMetadataRows(
    trustedActivityRows,
    [...infoRows, ...liveAgentRows],
    info,
  );
  const hasCanonicalInventory = agentWindowActivitySnapshotFresh(statePayload)
    && Object.prototype.hasOwnProperty.call(statePayload, 'agent_windows');
  const authoritativeEmpty = hasCanonicalInventory && stateRows.length === 0;
  const source = stateRows.length ? stateRows : authoritativeEmpty ? [] : metadataRows;
  const knownPhysicalKeys = new Set(stateRows.map(agent => agentWindowPhysicalKey(agent, info)).filter(Boolean));
  const missingOpenCodeRows = (stateRows.length || authoritativeEmpty)
    ? metadataRows.filter(agent => (
      agentWindowKind(agent?.kind) === 'opencode'
      && !knownPhysicalKeys.has(agentWindowPhysicalKey(agent, info))
    ))
    : [];
  const fallbackSource = [...source, ...missingOpenCodeRows];
  const fallback = fallbackSource.length ? fallbackSource : (authoritativeEmpty ? [] : Array.isArray(info?.agents) ? info.agents : [])
    .map(agent => ({
      kind: agent?.kind || '',
      state: '',
      pane_target: agent?.pane_target || '',
      window_label: agent?.window_label || '',
      transcript: agent?.transcript || '',
      transcript_id: agent?.transcript_id || agent?.session_id || agent?.agent_session_id || '',
      agent_session_id: agent?.agent_session_id || agent?.session_id || '',
      last_active_ts: 0,
      idle_since: null,
    }));
  const activeIndex = activeTmuxWindowIndexFromInfo(info);
  let agents = fallback
    .map(agent => mergeAgentWindowPayload(agent, [liveAgentRows, trustedActivityRows, metadataRows]))
    .map(agent => agentWindowWithInfoActiveWindow(agent, activeIndex))
    .filter(agent => agent.kind);
  for (const agent of agents) {
    if (agentWindowKind(agent.kind) !== 'opencode') continue;
    const canonical = stateRows.some(row => (
      agentWindowKind(row?.kind) === 'opencode'
      && agentWindowPhysicalKey(row, info) === agentWindowPhysicalKey(agent, info)
    ));
    if (!canonical) {
      agent.state = 'unavailable';
      agent.unavailable_reason = 'canonical OpenCode status unavailable';
      agent.last_active_ts = 0;
      agent.idle_since = null;
    }
  }
  if (!hasCanonicalInventory) {
    const bootstrapRows = sessionAgentWindowBootstrapRows(session, info, statePayload);
    const used = new Set();
    agents = agents.map(agent => {
      if (agent.state === 'unavailable') return agent;
      const physicalKey = agentWindowPhysicalKey(agent, info);
      const metadata = liveAgentRows.find(row => agentWindowPhysicalKey(row, info) === physicalKey)
        || (liveAgentRows.length === 1 && liveAgentRows[0].kind === agent.kind ? liveAgentRows[0] : null);
      const bootstrapRow = bootstrapRows.find(row => agentWindowPhysicalKey(row, info) === physicalKey)
        || (agents.length === 1 && bootstrapRows.length === 1 ? bootstrapRows[0] : null);
      if (bootstrapRow) used.add(bootstrapRow);
      return bootstrapRow ? {...agent, ...bootstrapRow} : {...agent, state: agentWindowBootstrapMetadataState(metadata) || agent.state || STATE_KEY.idle};
    });
    agents.push(...bootstrapRows.filter(row => !used.has(row)));
  }
  for (const visualAgent of agentWindowAcknowledgementVisualAgents(session)) {
    if (agents.some(agent => agentWindowPhysicalKey(agent, info) === agentWindowPhysicalKey(visualAgent, info))) continue;
    agents.push(agentWindowWithInfoActiveWindow(visualAgent, activeIndex));
  }
  const hasAttributedWindows = agents.some(agent => agentWindowIndex(agent) !== null);
  const authoritativeStatus = agentWindowSnapshotIsAuthoritative(statePayload);
  if (authoritativeStatus) {
    for (const agent of agents) {
      if (!stateRows.some(row => agentWindowSameInstance(row, agent))) agent.queued_followup_question = false;
    }
  }
  const screenWorking = !hasCanonicalInventory && !authoritativeStatus && sessionAgentWindowScreenIsWorking(statePayload);
  return {agents, hasAttributedWindows, hasCanonicalInventory, authoritativeEmpty, screenWorking, screenProxyIndex: -1, stale: revisionMismatch, stateRevision, activityRevision};
}

function sessionAgentWindowStatusPayloads(session, info = null, autoPayload = null) {
  return sessionAgentWindowStatusModel(session, info, autoPayload).agents;
}

// A queued question owns attention independently of its still-running window.
function agentWindowAttentionEvent(agent, session, options = {}) {
  const itemOptions = agentWindowActivityOptionsForStatus(agent, session, options);
  const queued = agent?.queued_followup_question === true && (!agent?.state || agentWindowIsWorkingState(agent?.state));
  if (queued) itemOptions.transitionKey = `${agentWindowActivityTransitionKey(agent.kind, itemOptions)}:question`;
  const state = queued ? STATE_KEY.needsInput : agent?.state;
  const item = agentWindowActivityIcon(agent.kind, state, agentWindowIdleSeconds(agent), itemOptions);
  return {agent, item, options: itemOptions, queued, state};
}

function sessionPromptAttentionEvent(session, payload = autoApproveStates.get(session) || {}) {
  const signature = promptAttentionPayloadSignature(payload);
  if (!signature) return null;
  const state = payload.screen?.key === STATE_KEY.blocked ? STATE_KEY.blocked : STATE_KEY.needsInput;
  const agent = {kind: agentWindowKind(payload.agent_kind || payload.screen?.agent_kind) || 'codex', state,
    attention_kind: payload.attention_kind || payload.prompt?.attention_kind || payload.screen?.attention_kind || '',
    attention_key: promptAttentionClearKey(session, signature, payload),
    attention_acknowledged: payload.prompt_attention_acknowledged === true || payload.prompt?.attention_acknowledged === true};
  return agentWindowAttentionEvent(agent, session, {transitionKey: `prompt:${session}`, scheduleRefresh: false});
}

function sessionAttentionEvent(session, info = null, payload = null, options = {}) {
  const model = options.model || sessionAgentWindowStatusModel(session, info, payload);
  const events = model.agents.map(agent => agentWindowAttentionEvent(agent, session));
  if (!model.hasAttributedWindows && !model.hasCanonicalInventory) {
    const prompt = sessionPromptAttentionEvent(session, payload || autoApproveStates.get(session) || {});
    if (prompt) events.push(prompt);
  }
  const visible = events.filter(event => ['attention', 'blocked'].includes(event.item?.state) && event.item?.acknowledged !== true);
  const summary = options.model ? agentWindowStatusSummary(model.agents, session, model)
    : sessionAgentWindowStatusSummary(session, info, payload);
  const indicated = summary?.acknowledgement;
  return visible.sort((a, b) => {
    const rank = event => event.item.acknowledging === true ? -2
      : indicated && ['attention', 'blocked'].includes(indicated.item?.state) && agentWindowPhysicalKey(event.agent, info) === agentWindowPhysicalKey(indicated.agent, info) ? -1
      : event.queued ? 1 : 0;
    return rank(a) - rank(b) || Number(agentWindowPayloadCurrent(b.agent) === true) - Number(agentWindowPayloadCurrent(a.agent) === true);
  })[0] || null;
}

function agentWindowAttentionBadgeHtml(event) {
  if (!event || event.item?.acknowledged === true) return '';
  const {item, queued} = event;
  const tone = agentWindowStatusToneForItem(item);
  if (!['attention', 'blocked', 'acknowledged'].includes(tone)) return '';
  const short = item.state === 'blocked' ? 'BLK' : AGENT_WINDOW_ASK_LABEL;
  const classes = statusIndicatorTextClasses(tone, 'badge-base', 'session-state-badge',
    queued ? 'session-tab-queued-question' : 'session-tab-state-marker',
    `session-state-${item.state === 'blocked' ? 'blocked' : 'needs-input'}`,
    item.acknowledging ? 'agent-window-status-dot--acknowledging status-indicator--acknowledged' : '', {pulse: item.pulseActive === true});
  return `<span class="${esc(classes)}"${agentWindowActivityStyleAttribute(item.state, item)} title="${esc(item.label)}">${short}</span>`;
}

function sessionAgentWindowHasWorkingSignal(session, info = null, autoPayload = null) {
  const model = sessionAgentWindowStatusModel(session, info, autoPayload);
  return model.screenWorking || model.agents.some(agent => agentWindowIsWorkingState(agent.state));
}

function sessionAgentWindowStatusSummary(session, info = null, autoPayload = null) {
  const model = sessionAgentWindowStatusModel(session, info, autoPayload);
  return agentWindowStatusSummary(model.agents, session, model);
}

// Session groups and genuine subsets reduce the same classified physical windows.
function agentWindowStatusSummary(rows, session, options = {}) {
  const hasAttributedWindows = options.hasAttributedWindows === true;
  const hasCanonicalInventory = options.hasCanonicalInventory === true;
  const info = options.info || null;
  const seen = new Set();
  const agents = rows.filter(agent => {
    const key = agentWindowPhysicalKey(agent, info);
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (!agents.length) return {agents, hasAttributedWindows, hasCanonicalInventory, agent: null, item: null, acknowledgement: null};
  let selected = null;
  let acknowledging = null;
  let acknowledgement = null;
  const visibleItems = [];
  for (const agent of agents) {
    const item = agentWindowActivityIconForStatusItem(agent, agent.kind, session);
    const tone = agentWindowStatusToneForItem(item);
    if (!item || (tone !== 'acknowledged' && !agentWindowVisibleTone(tone))) continue;
    const rank = agentWindowStatusItemVisualRank(item);
    const selectedRank = selected ? agentWindowStatusItemVisualRank(selected.item) : 99;
    const current = agentWindowPayloadCurrent(agent) === true;
    const selectedCurrent = selected ? agentWindowPayloadCurrent(selected.agent) === true : false;
    visibleItems.push({agent, item, tone});
    if (!selected || rank < selectedRank || (rank === selectedRank && current && !selectedCurrent)) selected = {agent, item};
    if (tone === 'acknowledged') acknowledging = {agent, item};
    if (['attention', 'blocked', 'cooldown'].includes(tone)) {
      const acknowledgementRank = acknowledgement ? agentWindowStatusItemVisualRank(acknowledgement.item) : 99;
      const acknowledgementCurrent = acknowledgement ? agentWindowPayloadCurrent(acknowledgement.agent) === true : false;
      if (!acknowledgement || rank < acknowledgementRank || (rank === acknowledgementRank && current && !acknowledgementCurrent)) acknowledgement = {agent, item};
    }
  }
  if (!selected) return {agents, hasAttributedWindows, hasCanonicalInventory, agent: null, item: null, acknowledgement: null};
  // A parent tab briefly mirrors the gray acknowledgement of the child the user just acted on.
  // This feedback must not be hidden by a sibling that remains green and working.
  if (acknowledging) selected = acknowledging;
  const allAggregateTones = AGENT_WINDOW_AGGREGATE_TONES
    .filter(tone => visibleItems.some(entry => entry.tone === tone));
  const selectedMark = agentWindowStatusMarkClass(agentWindowStatusToneForItem(selected.item));
  const item = {
    ...selected.item,
    aggregateCount: selectedMark ? visibleItems.filter(entry => agentWindowStatusMarkClass(entry.tone) === selectedMark).length : 0,
    pulseActive: visibleItems.some(({item: child}) => child.pulseActive === true),
    transitionPulseActive: visibleItems.some(({item: child}) => child.transitionPulseActive === true),
    aggregateTones: allAggregateTones,
    allAggregateTones,
  };
  return {
    agents,
    hasAttributedWindows,
    hasCanonicalInventory,
    ...selected,
    acknowledgement,
    item,
    label: item.label || agentLabel(selected.agent?.kind),
  };
}

function windowViewModel(session, windowIndex, info = null, autoPayload = null, paneTarget = '', agentKind = '') {
  const indexKey = tmuxWindowIndexKey(windowIndex);
  if (indexKey === null) return null;
  const candidates = sessionAgentWindowStatusPayloads(session, info, autoPayload)
    .filter(agent => agentWindowIndex(agent) === indexKey);
  const target = String(paneTarget || '').trim();
  if (!target) return candidates.length === 1 ? candidates[0] : candidates[0] || null;
  const exact = candidates.find(agent => String(agent?.pane_target || agent?.pane || '').trim() === target);
  if (exact) return exact;
  const kind = agentWindowKind(agentKind);
  const sameKind = kind ? candidates.filter(agent => agentWindowKind(agent?.kind) === kind) : candidates;
  return sameKind.length === 1 ? sameKind[0] : null;
}

function agentWindowStatusForRecord(session, record, info = null) {
  const indexKey = tmuxWindowIndexKey(record?.index ?? record?.indexText);
  if (indexKey === null) return null;
  return windowViewModel(session, indexKey, info, null, record?.pane_target || record?.target || '', record?.agent_kind || record?.kind || '');
}

function agentWindowStatusForSessionWindow(session, windowIndex, info = null, autoPayload = null, paneTarget = '', agentKind = '') {
  return windowViewModel(session, windowIndex, info, autoPayload, paneTarget, agentKind);
}

function agentWindowIdleSeconds(agent, nowSeconds = Date.now() / 1000) {
  const lastActive = Number(agent?.idle_since || agent?.last_active_ts || 0);
  return Number.isFinite(lastActive) && lastActive > 0 ? Math.max(0, nowSeconds - lastActive) : null;
}

const agentWindowActivityRecords = new Map();

function createAgentWindowActivityRecord() {
  return {
    activity: null,
    stoppedRefresh: null,
    transitionPulseRefresh: null,
    acknowledgedStoppedAt: 0,
    acknowledgementVisual: null,
  };
}

function agentWindowActivityRecord(key, create = false) {
  const normalizedKey = String(key || '').trim();
  if (!normalizedKey) return null;
  let record = agentWindowActivityRecords.get(normalizedKey) || null;
  if (!record && create) {
    record = createAgentWindowActivityRecord();
    agentWindowActivityRecords.set(normalizedKey, record);
  }
  return record;
}
const agentWindowActivityAcknowledgeDelayMs = 700;
let agentWindowActivityAnimationSyncFrame = 0;
let agentWindowActivityMutationObserver = null;
let agentWindowActivityAnimationSyncDocument = false;
const agentWindowActivityAnimationSyncRoots = new Set();
// Include the dot itself as well as its wrapper. A renderer can replace only the status marker
// inside a retained window row; observing/synchronizing just the wrapper would then leave that
// new status-mark animation on its own start time for a frame.
const agentWindowActivityPulseSelector = '.agent-window-activity, .agent-window-status-dot, .status-indicator.heartbeat-pulse, .status-indicator.attention-pulse, .js-debug-live-pulse';
const agentWindowActivityPulseAnimationNames = new Set([
  'attention-ring-fade',
  'agent-status-acknowledgement-fade',
  'agent-status-opacity-pulse',
  'red-pill-fill-fade',
  'agent-symbol-glow-cadence',
  // The working ring joins the same wall-clock phase so a re-rendered spinner keeps rotating
  // smoothly instead of restarting from the top on every live refresh.
  'agent-status-spinner-rotate',
]);

function agentWindowAcknowledgementVisualDurationMs() {
  return typeof attentionAnimationDurationMs === 'function'
    ? attentionAnimationDurationMs(agentStatusPulsePeriodMs)
    : Math.max(1, Number(agentStatusPulsePeriodMs) || 1);
}

function agentWindowTransitionGlowDurationSeconds() {
  return Math.max(0, Number(workflowTransitionGlowSeconds) || 0);
}

function agentWindowTransitionGlowActive(startedAt, nowSeconds = Date.now() / 1000) {
  const durationSeconds = agentWindowTransitionGlowDurationSeconds();
  const started = Number(startedAt) || 0;
  if (!Number.isFinite(started) || started <= 0 || durationSeconds <= 0) return false;
  return Math.max(0, Number(nowSeconds) - started) < durationSeconds;
}

function agentWindowTransitionPulseActive(startedAt, nowSeconds = Date.now() / 1000) {
  return agentWindowTransitionGlowActive(startedAt, nowSeconds);
}

function agentWindowTransitionStartedAt(previous = {}, tone, nowSeconds) {
  const previousStartedAt = Number(previous.transitionStartedAt || 0);
  if (previous.visualTone === tone && previousStartedAt > 0) return previousStartedAt;
  // Red/yellow are transition notifications only when work begins or ends. Moving between two
  // already-settled notification colors must not restart their opacity pulse.
  return !previous.visualTone || previous.visualTone === STATE_KEY.working ? nowSeconds : 0;
}

function scheduleAgentWindowStatusGlowRefresh(key, startedAt, options = {}) {
  const durationSeconds = agentWindowTransitionGlowDurationSeconds();
  const start = Number(startedAt) || 0;
  if (options.scheduleRefresh === false || !key || start <= 0 || durationSeconds <= 0) return;
  const untilMs = (start + durationSeconds) * 1000;
  if (untilMs <= Date.now()) return;
  scheduleAgentWindowStoppedRefresh(key, untilMs, options);
}

function scheduleAgentWindowTransitionPulseRefresh(key, startedAt, options = {}) {
  const start = Number(startedAt) || 0;
  if (options.scheduleRefresh === false || !key || start <= 0) return;
  const durationSeconds = agentWindowTransitionGlowDurationSeconds();
  if (durationSeconds <= 0) return;
  const untilMs = (start + durationSeconds) * 1000;
  if (untilMs <= Date.now()) return;
  const record = agentWindowActivityRecord(key, true);
  const refreshSessions = agentWindowActivityRefreshSessions(options);
  const previous = record.transitionPulseRefresh;
  if (previous?.untilMs === untilMs) return;
  if (previous?.timer) clearTimeout(previous.timer);
  const timer = setTimeout(() => {
    const currentRecord = agentWindowActivityRecord(key);
    const current = currentRecord?.transitionPulseRefresh;
    if (!current || current.untilMs !== untilMs) return;
    currentRecord.transitionPulseRefresh = null;
    refreshAgentWindowActivityDisplays(refreshSessions);
  }, Math.max(0, untilMs - Date.now()));
  record.transitionPulseRefresh = {timer, untilMs};
}

function clearAgentWindowTransitionPulseRefresh(key) {
  const record = agentWindowActivityRecord(key);
  const previous = record?.transitionPulseRefresh;
  if (previous?.timer) clearTimeout(previous.timer);
  if (record) record.transitionPulseRefresh = null;
}

function mutationTouchesAgentWindowActivity(mutation) {
  for (const node of mutation?.addedNodes || []) {
    if (node?.classList?.contains?.('agent-window-activity')) return true;
    if (node?.classList?.contains?.('agent-window-status-dot')) return true;
    if (node?.classList?.contains?.('js-debug-live-pulse')) return true;
    if (node?.classList?.contains?.('status-indicator') && (node.classList.contains('heartbeat-pulse') || node.classList.contains('attention-pulse'))) return true;
    if (node?.querySelector?.('.agent-window-activity')) return true;
    if (node?.querySelector?.('.agent-window-status-dot, .status-indicator.heartbeat-pulse, .status-indicator.attention-pulse, .js-debug-live-pulse')) return true;
  }
  return false;
}

function ensureAgentWindowActivityMutationObserver() {
  // Green RUN markers keep pulsing even when the optional broad attention pulse is disabled,
  // so replacement markers still need the common wall-clock synchronizer in that mode.
  if (agentWindowActivityMutationObserver || typeof MutationObserver !== 'function' || !document?.body) return;
  agentWindowActivityMutationObserver = new MutationObserver(mutations => {
    // Observer callbacks run as microtasks before the next paint. Phasing replacement marks here,
    // rather than in a later animation frame, keeps a re-rendered spinner from painting one frame
    // at its start angle (a visible stutter while typing re-renders the tab).
    const roots = [...new Set(mutations.filter(mutationTouchesAgentWindowActivity).map(mutation => mutation.target))];
    if (roots.length) syncAgentWindowActivityAnimationDelays(roots);
  });
  agentWindowActivityMutationObserver.observe(document.body, {childList: true, subtree: true});
}

function disconnectAgentWindowActivityMutationObserver() {
  if (!agentWindowActivityMutationObserver) return;
  agentWindowActivityMutationObserver.disconnect?.();
  agentWindowActivityMutationObserver = null;
}

function agentWindowActivityAnimationUsesGlobalPhase(node, name) {
  if (!agentWindowActivityPulseAnimationNames.has(name)) return false;
  if (name !== 'agent-status-acknowledgement-fade') return true;
  // Live acknowledgements begin fully opaque at the click and fade once. Only the looping
  // Preferences sample joins the global phase shared by the colored pulse examples.
  return node?.classList?.contains?.('agent-window-status-dot--acknowledgement-preview')
    || Boolean(node?.querySelector?.('.agent-window-status-dot--acknowledgement-preview'));
}

function collectAgentWindowPulseNodes(root = document) {
  const scopes = [...new Set((Array.isArray(root) ? root : [root])
    .map(scope => scope?.querySelectorAll ? scope : document))];
  const nodes = new Set();
  for (const scope of scopes) {
    if (scopes.some(parent => parent !== scope && parent.contains?.(scope))) continue;
    if (scope.matches?.(agentWindowActivityPulseSelector)) nodes.add(scope);
    for (const node of scope.querySelectorAll(agentWindowActivityPulseSelector)) nodes.add(node);
  }
  return [...nodes];
}

function collectAgentWindowPulseAnimations(nodes) {
  const result = new Set();
  // Animation discovery flushes style. Finish every read before changing timelines,
  // otherwise each marker can force another layout of the expanded file tree.
  for (const node of nodes) {
    const animations = typeof node?.getAnimations === 'function' ? node.getAnimations({subtree: true}) : [];
    for (const animation of animations) {
      const name = String(animation?.animationName || '').trim();
      if (agentWindowActivityAnimationUsesGlobalPhase(node, name)) result.add(animation);
    }
  }
  return result;
}

function syncAgentWindowActivityAnimationDelays(root = document) {
  const nodes = collectAgentWindowPulseNodes(root);
  if (!nodes.length) return;
  if (typeof attentionAnimationClockDelay === 'function') attentionAnimationClockDelay();
  const activeNodes = [];
  for (const node of nodes) {
    if (!node?.style) continue;
    if (!node.classList?.contains?.('agent-window-status-dot') && !node.classList?.contains?.('status-indicator') && !node.classList?.contains?.('js-debug-live-pulse') && !node.querySelector?.('.agent-window-status-dot')) continue;
    // The animation classifier excludes one-shot acknowledgment feedback. All remaining
    // pulses share a clock, including replacement RUN markers when broad pulsing is disabled.
    const localDelay = node.style.getPropertyValue('--attention-animation-delay').trim();
    if (localDelay) node.style.removeProperty('--attention-animation-delay');
    activeNodes.push(node);
  }
  for (const animation of collectAgentWindowPulseAnimations(activeNodes)) {
    const timing = animation.effect?.getTiming?.() || {};
    const duration = Number(timing.duration) || attentionAnimationDurationMs();
    if (!Number.isFinite(duration) || duration <= 0) continue;
    // CSS delay must not offset the shared wall clock or a pending replacement's first frame.
    animation.startTime = -performance.timeOrigin - (Number(timing.delay) || 0);
  }
}

function restartAgentWindowActivityPulseAnimations(root = document) {
  const nodes = collectAgentWindowPulseNodes(root);
  for (const animation of collectAgentWindowPulseAnimations(nodes)) {
    animation.cancel?.();
    animation.play?.();
  }
  syncAgentWindowActivityAnimationDelays(root);
}

function scheduleAgentWindowActivityAnimationSync(root = document) {
  ensureAgentWindowActivityMutationObserver();
  if (root === document || !root?.querySelectorAll) {
    agentWindowActivityAnimationSyncDocument = true;
    agentWindowActivityAnimationSyncRoots.clear();
  } else if (!agentWindowActivityAnimationSyncDocument) {
    agentWindowActivityAnimationSyncRoots.add(root);
  }
  if (agentWindowActivityAnimationSyncFrame) return;
  if (typeof requestAnimationFrame !== 'function') return;
  agentWindowActivityAnimationSyncFrame = requestAnimationFrame(() => {
    agentWindowActivityAnimationSyncFrame = 0;
    const roots = agentWindowActivityAnimationSyncDocument
      ? [document]
      : Array.from(agentWindowActivityAnimationSyncRoots);
    agentWindowActivityAnimationSyncDocument = false;
    agentWindowActivityAnimationSyncRoots.clear();
    // Discover every pending scope before timeline writes can dirty style for another scope.
    syncAgentWindowActivityAnimationDelays(roots);
  });
}

function agentWindowActivityTransitionKey(agentKey, options = {}) {
  const explicit = String(options.transitionKey || '').trim();
  if (explicit) return explicit;
  const kind = agentWindowKind(agentKey);
  if (!kind) return '';
  const session = String(options.session || '').trim();
  const windowIndex = tmuxWindowIndexKey(options.window_index ?? options.window);
  const pane = String(options.pane_target || options.pane || '').trim();
  // A tmux window index is stable across selection, while pane_target may arrive only in the
  // async readback. Use the pane only when no window identity exists so the acknowledgment visual
  // does not move to a different key immediately after the click.
  const identity = [session, windowIndex ?? '', windowIndex === null ? pane : '', kind];
  const process = String(options.process_instance_id || '').trim();
  if (process) identity.push(pane, process);
  return identity.join(':');
}

function scheduleAgentWindowStoppedRefresh(key, untilMs, options = {}) {
  if (!key || !Number.isFinite(untilMs) || untilMs <= 0) return;
  const record = agentWindowActivityRecord(key, true);
  const refreshSessions = agentWindowActivityRefreshSessions(options);
  const previous = record.stoppedRefresh;
  if (previous?.untilMs === untilMs) return;
  if (previous?.timer) clearTimeout(previous.timer);
  const delay = Math.max(0, untilMs - Date.now());
  const timer = setTimeout(() => {
    const currentRecord = agentWindowActivityRecord(key);
    const current = currentRecord?.stoppedRefresh;
    if (!current || current.untilMs !== untilMs) return;
    currentRecord.stoppedRefresh = null;
    refreshAgentWindowActivityDisplays(refreshSessions);
  }, delay);
  record.stoppedRefresh = {timer, untilMs};
}

function clearAgentWindowStoppedRefresh(key) {
  const record = agentWindowActivityRecord(key);
  const previous = record?.stoppedRefresh;
  if (previous?.timer) clearTimeout(previous.timer);
  if (record) record.stoppedRefresh = null;
}

function agentWindowStoppedIsAcknowledged(key, stoppedAt) {
  const stoppedAtNumber = Number(stoppedAt || 0);
  const acknowledged = Number(agentWindowActivityRecord(key)?.acknowledgedStoppedAt || 0);
  return Boolean(key && stoppedAtNumber > 0 && acknowledged > 0 && Math.abs(acknowledged - stoppedAtNumber) < 0.001);
}

function retireAgentWindowAcknowledgementVisual(key, expectedUntilMs = null) {
  const record = agentWindowActivityRecord(key);
  const visual = record?.acknowledgementVisual;
  if (!visual || (expectedUntilMs !== null && visual.untilMs !== expectedUntilMs)) return false;
  if (visual.timer) clearTimeout(visual.timer);
  record.acknowledgementVisual = null;
  if (visual.acknowledgementKey && typeof recordAttentionAcknowledgementKey === 'function') {
    recordAttentionAcknowledgementKey(visual.acknowledgementKey);
  }
  return true;
}

function agentWindowAcknowledgementVisualActive(key, nowMs = Date.now()) {
  const record = agentWindowActivityRecord(key);
  const visual = record?.acknowledgementVisual;
  if (!visual) return false;
  if (visual.untilMs > nowMs) return true;
  retireAgentWindowAcknowledgementVisual(key, visual.untilMs);
  return false;
}

function agentWindowAcknowledgementVisualAgents(session) {
  const sessionKey = String(session || '').trim();
  const agents = [];
  for (const [key, record] of agentWindowActivityRecords.entries()) {
    const visual = record.acknowledgementVisual;
    if (!agentWindowAcknowledgementVisualActive(key) || !visual.agent) continue;
    if (String(visual.agent.session || '') !== sessionKey) continue;
    agents.push(visual.agent);
  }
  return agents;
}

function clearAgentWindowAcknowledgementVisual(key) {
  const record = agentWindowActivityRecord(key);
  const visual = record?.acknowledgementVisual;
  if (visual?.timer) clearTimeout(visual.timer);
  if (record) record.acknowledgementVisual = null;
}

function clearAgentWindowActivityRecordsForSession(session) {
  const prefix = `${String(session || '').trim()}:`;
  if (prefix === ':') return;
  for (const key of Array.from(agentWindowActivityRecords.keys())) {
    if (!key.startsWith(prefix)) continue;
    clearAgentWindowStoppedRefresh(key);
    clearAgentWindowTransitionPulseRefresh(key);
    clearAgentWindowAcknowledgementVisual(key);
    agentWindowActivityRecords.delete(key);
  }
}

function showAgentWindowAcknowledgementVisual(key, options = {}) {
  if (!key) return false;
  const acknowledgementKey = String(options.acknowledgementKey || '');
  const refreshSessions = agentWindowActivityRefreshSessions(options);
  const record = agentWindowActivityRecord(key, true);
  const current = record.acknowledgementVisual;
  if (agentWindowAcknowledgementVisualActive(key) && String(current?.acknowledgementKey || '') === acknowledgementKey) {
    if (options.refresh !== false && current?.refreshed !== true) {
      current.refreshed = true;
      refreshAgentWindowActivityDisplays(refreshSessions);
    }
    return true;
  }
  const durationMs = agentWindowAcknowledgementVisualDurationMs();
  const startedAtMs = Date.now();
  const untilMs = startedAtMs + durationMs;
  clearAgentWindowAcknowledgementVisual(key);
  const timer = setTimeout(() => {
    // The browser must retire the gray marker at the promised time even if the acknowledgement
    // request is slow; a later explicit server false still re-arms a genuinely new prompt.
    if (retireAgentWindowAcknowledgementVisual(key, untilMs)) refreshAgentWindowActivityDisplays(refreshSessions);
  }, durationMs);
  const sourceAgent = options.agent && typeof options.agent === 'object' ? options.agent : null;
  const visualAgent = sourceAgent ? {
    ...sourceAgent,
    session: String(options.session || sourceAgent.session || ''),
    window_index: options.windowIndex ?? sourceAgent.window_index ?? sourceAgent.window,
    state: options.visualState === 'attention' ? (sourceAgent.state || STATE_KEY.needsInput) : (sourceAgent.state || STATE_KEY.idle),
    working_stopped_ts: Number(options.stoppedAt || sourceAgent.working_stopped_ts || sourceAgent.workingStoppedTs || 0),
  } : null;
  record.acknowledgementVisual = {startedAtMs, untilMs, durationMs, timer, acknowledgementKey, refreshed: options.refresh !== false, agent: visualAgent};
  if (options.refresh !== false) refreshAgentWindowActivityDisplays(refreshSessions);
  return true;
}

function agentWindowActivityAcknowledgementKey(kind, state, options = {}, signature = '') {
  const agentKind = agentWindowKind(kind);
  if (!agentKind) return '';
  const stateKey = String(state || '').trim();
  if (stateKey === 'cooldown') {
    if (options.cooldown_attention_key) return String(options.cooldown_attention_key);
  } else if (options.attention_key) {
    return String(options.attention_key);
  }
  if (typeof attentionAcknowledgementKey !== 'function') return '';
  const session = String(options.session || '').trim();
  const windowIndex = tmuxWindowIndexKey(options.window_index ?? options.window);
  const pane = String(options.pane_target || options.pane || '').trim();
  const keySignature = String(signature || options.attention_signature || options.screen_text || stateKey || '').trim();
  return session && windowIndex !== null && keySignature
    ? attentionAcknowledgementKey(['agent-window', session, windowIndex, pane, agentKind, stateKey, keySignature])
    : '';
}

function agentWindowActivityAcknowledgementKeyIsRecorded(key, options = {}) {
  if (!key) return false;
  if (options.attention_acknowledged === true || options.cooldown_acknowledged === true) return true;
  return typeof attentionAcknowledgementKeyIsRecorded === 'function'
    // A live per-window snapshot is more recent than the browser's optimistic acknowledgement
    // cache. Passing it through prevents an identical later ASK from inheriting the old ACK.
    ? attentionAcknowledgementKeyIsRecorded(key, options)
    : false;
}

function agentWindowActivityRefreshSessions(options = {}) {
  const session = String(options.session || options.agent?.session || '').trim();
  return session ? [session] : (typeof sessions === 'undefined' ? [] : sessions);
}

function tabberActivityRenderSignature(payload = tabberActivityPayload) {
  return JSON.stringify([payload?.topology_generation, payload?.session_order, payload?.sessions,
    payload?.activity, payload?.agents, payload?.agent_windows, payload?.agent_window_status_fresh]);
}

function tabberActivityPublicationSignature(payload = tabberActivityPayload) {
  return JSON.stringify([agentWindowSnapshotRevision(payload), tabberActivityRenderSignature(payload)]);
}

function refreshTabberPanelsForAgentWindowPublication(options = {}) {
  if (typeof refreshTabberPanels !== 'function'
      || typeof itemInLayout !== 'function'
      || typeof tabberItemId === 'undefined'
      || options.refreshTabber === false
      || !itemInLayout(tabberItemId)) return false;
  const revisionValues = Array.isArray(options.revision) ? options.revision : [options.revision];
  const revisions = [...new Set(revisionValues.map(Number).filter(value => Number.isInteger(value) && value > 0))];
  const revisionSignature = JSON.stringify(revisions.sort((left, right) => left - right));
  const previous = refreshTabberPanelsForAgentWindowPublication.lastPublication
    || {revisionSignature: '', activitySignature: '', statusSignature: ''};
  const activitySignature = tabberActivityRenderSignature();
  const statusSignature = typeof autoApproveStates === 'undefined' ? '' : JSON.stringify([...autoApproveStates.entries()]);
  // Only server publications coalesce. Local acknowledgement and timer callbacks must repaint
  // even when their records have not changed since the previous render.
  if (revisions.length > 0 && revisionSignature === previous.revisionSignature
      && activitySignature === previous.activitySignature
      && statusSignature === previous.statusSignature) return false;
  refreshTabberPanels(options);
  if (revisions.length > 0) {
    refreshTabberPanelsForAgentWindowPublication.lastPublication = {revisionSignature, activitySignature, statusSignature};
  }
  return true;
}

function refreshAgentWindowActivityDisplays(sessionNames = sessions, options = {}) {
  const changedSessions = [...new Set((Array.isArray(sessionNames) ? sessionNames : []).map(String).filter(Boolean))];
  for (const [item, view] of tabberViewSessions) {
    if (changedSessions.includes(view.sourceSession)) changedSessions.push(item);
  }
  if (!changedSessions.length) return;
  if (typeof updateTopbarActivityStatus === 'function') updateTopbarActivityStatus();
  if (typeof updateSessionStateClasses === 'function') updateSessionStateClasses(changedSessions);
  if (typeof refreshPaneTabSessionPopovers === 'function') refreshPaneTabSessionPopovers(changedSessions);
  if (typeof syncSessionTabLeadingActivityChrome === 'function') syncSessionTabLeadingActivityChrome(changedSessions);
  if (typeof updatePanelWindowStepButtons === 'function') {
    for (const session of changedSessions) {
      if (typeof isTmuxSession === 'function' && !isTmuxSession(session)) continue;
      updatePanelWindowStepButtons(session, transcriptMetadataState.payload.sessions?.[session]);
    }
  }
  refreshTabberPanelsForAgentWindowPublication(options);
  scheduleAgentWindowActivityAnimationSync();
}

function acknowledgeAgentWindowStoppedTransition(transitionKey, stoppedAt = null, options = {}) {
  const key = String(transitionKey || '').trim();
  if (!key) return false;
  const record = agentWindowActivityRecord(key);
  const previous = record?.activity || {};
  const stoppedAtNumber = Number(stoppedAt ?? previous.stoppedAt ?? 0);
  if (!Number.isFinite(stoppedAtNumber) || stoppedAtNumber <= 0) return false;
  const currentStoppedAt = Number(previous.stoppedAt || 0);
  if (!Number.isFinite(currentStoppedAt) || currentStoppedAt <= 0 || Math.abs(currentStoppedAt - stoppedAtNumber) >= 0.001) return false;
  if (agentWindowStoppedIsAcknowledged(key, stoppedAtNumber)) return false;
  record.acknowledgedStoppedAt = stoppedAtNumber;
  clearAgentWindowStoppedRefresh(key);
  clearAgentWindowTransitionPulseRefresh(key);
  if (options.refresh !== false) refreshAgentWindowActivityDisplays(agentWindowActivityRefreshSessions(options));
  return true;
}

function agentWindowActivityAcknowledgementTarget(session, windowIndex = null, options = {}) {
  const sessionKey = String(session || '').trim();
  if (!sessionKey || !isTmuxSession(sessionKey)) return null;
  const info = transcriptMetadataState.payload.sessions?.[sessionKey] || null;
  const explicitIndex = windowIndex === null || windowIndex === undefined ? null : tmuxWindowIndexKey(windowIndex);
  let summaryIndex = null;
  if (explicitIndex === null && options.preferSummary === true) {
    const summary = sessionAgentWindowStatusSummary(sessionKey, info, autoApproveStates.get(sessionKey));
    const attention = sessionAttentionEvent(sessionKey, info, autoApproveStates.get(sessionKey));
    summaryIndex = tmuxWindowIndexKey(attention?.agent?.window_index ?? summary?.acknowledgement?.agent?.window_index ?? summary?.acknowledgement?.agent?.window);
  }
  const activeIndex = explicitIndex !== null
    ? explicitIndex
    : summaryIndex !== null
      ? summaryIndex
    : typeof tmuxWindowCurrentActiveIndex === 'function'
      ? tmuxWindowCurrentActiveIndex(sessionKey, info)
      : typeof tmuxWindowInfoActiveIndex === 'function'
        ? tmuxWindowInfoActiveIndex(info)
        : null;
  if (activeIndex === null) return null;
  const agent = windowViewModel(sessionKey, activeIndex, info);
  if (!agent) return null;
  const itemOptions = agentWindowActivityOptionsForStatus(agent, sessionKey, {scheduleRefresh: false});
  const event = agentWindowAttentionEvent(agent, sessionKey, itemOptions);
  const item = event.queued ? event.item : agentWindowActivityIconForStatusItem(agent, agent.kind, sessionKey, itemOptions);
  if (item?.acknowledged === true) return null;
  if (!['attention', 'blocked', 'cooldown'].includes(item?.state)) return null;
  if ((event.queued || String(agent.attention_kind || '').toLowerCase() === 'question') && options.questionPromptSubmitted !== true) return null;
  const transitionKey = agentWindowActivityTransitionKey(agent.kind, event.options);
  const previous = transitionKey ? agentWindowActivityRecord(transitionKey)?.activity : null;
  const stoppedAt = Number(previous?.stoppedAt || itemOptions.working_stopped_ts || 0);
  const ackKey = item.state === 'cooldown'
    ? agentWindowActivityAcknowledgementKey(agent.kind, 'cooldown', itemOptions, stoppedAt)
    : agentWindowActivityAcknowledgementKey(agent.kind, agentWindowStateKey(event.state), event.options, itemOptions.attention_signature || itemOptions.screen_text || agentWindowStateKey(event.state));
  if (ackKey) return {ackKey, transitionKey, stoppedAt, state: item.state, agent};
  return transitionKey && stoppedAt > 0 ? {transitionKey, stoppedAt, state: item.state, agent} : null;
}

function acknowledgeAgentWindowActivity(session, windowIndex = null, options = {}) {
  const target = agentWindowActivityAcknowledgementTarget(session, windowIndex, options);
  if (!target) return false;
  showAgentWindowAcknowledgementVisual(target.transitionKey, {
    ...options,
    acknowledgementKey: target.ackKey,
    agent: target.agent,
    session,
    windowIndex,
    visualState: target.state,
    stoppedAt: target.stoppedAt,
  });
  const delayMs = Math.max(0, Number(options.delayMs) || 0);
  const acknowledgeStoppedTransition = () => (
    target.state === 'cooldown'
      ? acknowledgeAgentWindowStoppedTransition(target.transitionKey, target.stoppedAt, {...options, delayMs: 0, refresh: false, session})
      : false
  );
  if (target.ackKey && typeof acknowledgeAttentionKeys === 'function') {
    const posted = acknowledgeAttentionKeys([target.ackKey], options);
    if (target.state === 'cooldown' && target.transitionKey && Number(target.stoppedAt || 0) > 0) {
      if (delayMs > 0) {
        setTimeout(acknowledgeStoppedTransition, delayMs);
      } else {
        acknowledgeStoppedTransition();
      }
    }
    return posted || target.state === 'cooldown';
  }
  if (delayMs > 0) {
    setTimeout(() => {
      acknowledgeStoppedTransition();
    }, delayMs);
    return true;
  }
  return acknowledgeStoppedTransition();
}

function agentWindowActivityLabel(agentKey, state, acknowledged = false) {
  const kind = agentWindowKind(agentKey);
  const stateKey = agentWindowStateKey(state);
  if (stateKey === 'unavailable') return t('state.agentStatus', {agent: agentLabel(kind), status: t('common.notAvailable')});
  const status = stateKey === 'cooldown'
    ? t('state.cooldown')
    : stateKey === 'active'
      ? t('state.active')
      : stateDef(stateKey).label;
  return t('state.agentStatus', {
    agent: agentLabel(kind),
    status: acknowledged ? t('state.statusAcknowledged', {status}) : status,
  });
}

function agentWindowActivityIcon(agentKey, state, idleSeconds, options = {}) {
  const kind = agentWindowKind(agentKey);
  if (!kind) return null;
  const nowSeconds = Number.isFinite(Number(options.nowSeconds)) ? Number(options.nowSeconds) : Date.now() / 1000;
  const transitionKey = agentWindowActivityTransitionKey(kind, options);
  const record = transitionKey ? agentWindowActivityRecord(transitionKey, true) : null;
  const previous = record?.activity || {};
  const stateKey = agentWindowStateKey(state);
  const current = options.current === true || options.window_active === true;
  const currentAckKey = agentWindowIsAttentionState(stateKey) ? String(options.attention_key || '') : String(options.cooldown_attention_key || '');
  if (record?.acknowledgementVisual?.acknowledgementKey && currentAckKey && record.acknowledgementVisual.acknowledgementKey !== currentAckKey) {
    clearAgentWindowAcknowledgementVisual(transitionKey);
  }
  const acknowledgementVisualActive = transitionKey ? agentWindowAcknowledgementVisualActive(transitionKey) : false;
  const acknowledgementVisual = acknowledgementVisualActive ? record.acknowledgementVisual : null;
  const acknowledgementTiming = acknowledgementVisual ? {
    acknowledgementDurationMs: acknowledgementVisual.durationMs,
    acknowledgementElapsedMs: Math.max(0, Date.now() - acknowledgementVisual.startedAtMs),
  } : {};
  const acknowledgementVisualTone = ['attention', 'blocked', 'cooldown'].includes(previous.visualTone) ? previous.visualTone : '';
  if (stateKey === 'unavailable') {
    return {
      state: 'unavailable',
      icon: '?',
      label: `${agentLabel(kind)} ${t('common.notAvailable')}`,
      pulseActive: false,
      transitionPulseActive: false,
      acknowledged: false,
      acknowledging: false,
    };
  }
  // Switching the clicked tmux window can immediately promote its screen capture to `working`.
  // Preserve the acknowledged red/yellow state during its promised gray interval instead of
  // replacing it with a working spinner before the user can see the acknowledgement.
  if (acknowledgementVisualActive && acknowledgementVisualTone) {
    return {
      state: acknowledgementVisualTone,
      icon: '●',
      label: agentWindowActivityLabel(kind, acknowledgementVisualTone === 'attention' ? STATE_KEY.needsInput : 'cooldown', true),
      pulseActive: false,
      transitionPulseActive: false,
      acknowledged: false,
      acknowledging: true,
      ...acknowledgementTiming,
    };
  }
  if (agentWindowIsAttentionState(stateKey)) {
    const visualTone = stateKey === STATE_KEY.blocked ? 'blocked' : 'attention';
    const ackKey = agentWindowActivityAcknowledgementKey(kind, stateKey, options, options.attention_signature || options.screen_text || stateKey);
    const recordedAcknowledgement = agentWindowActivityAcknowledgementKeyIsRecorded(ackKey, {...options, cooldown_acknowledged: false});
    const acknowledging = acknowledgementVisualActive;
    const acknowledged = recordedAcknowledgement && !acknowledging;
    const transitionStartedAt = agentWindowTransitionStartedAt(previous, visualTone, nowSeconds);
    if (transitionKey) {
      clearAgentWindowStoppedRefresh(transitionKey);
      record.activity = {
        state: stateKey,
        visualTone,
        seenWorking: previous.seenWorking === true,
        stoppedAt: Number(previous.stoppedAt) || 0,
        attentionKey: ackKey,
        transitionStartedAt,
      };
      scheduleAgentWindowStatusGlowRefresh(transitionKey, transitionStartedAt, options);
      if (!acknowledged) scheduleAgentWindowTransitionPulseRefresh(transitionKey, transitionStartedAt, options);
      else clearAgentWindowTransitionPulseRefresh(transitionKey);
    }
    return {
      state: visualTone,
      icon: '●',
      label: agentWindowActivityLabel(kind, stateKey, acknowledged),
      pulseActive: acknowledged ? false : agentWindowTransitionGlowActive(transitionStartedAt, nowSeconds),
      transitionPulseActive: acknowledged ? false : agentWindowTransitionPulseActive(transitionStartedAt, nowSeconds),
      acknowledged,
      acknowledging,
      ...(acknowledging ? acknowledgementTiming : {}),
    };
  }
  if (agentWindowIsWorkingState(stateKey)) {
    const transitionStartedAt = agentWindowTransitionStartedAt(previous, STATE_KEY.working, nowSeconds);
    if (transitionKey) {
      clearAgentWindowStoppedRefresh(transitionKey);
      record.acknowledgedStoppedAt = 0;
      record.activity = {state: STATE_KEY.working, visualTone: STATE_KEY.working, seenWorking: true, stoppedAt: 0, transitionStartedAt};
      scheduleAgentWindowTransitionPulseRefresh(transitionKey, transitionStartedAt, options);
    }
    return {
      state: STATE_KEY.working,
      icon: '●',
      label: agentWindowActivityLabel(kind, STATE_KEY.working),
      pulseActive: true,
      transitionPulseActive: true,
    };
  }
  const workingStoppedTs = Number(options.working_stopped_ts || options.workingStoppedTs || 0);
  let stoppedAt = Number.isFinite(workingStoppedTs) && workingStoppedTs > 0 ? workingStoppedTs : 0;
  const seenWorking = previous.seenWorking === true || stoppedAt > 0;
  const cooldownTransitionStartedAt = stoppedAt || agentWindowTransitionStartedAt(previous, 'cooldown', nowSeconds);
  if (transitionKey) record.activity = {state: String(state || STATE_KEY.idle), visualTone: seenWorking && stoppedAt > 0 ? 'cooldown' : '', seenWorking, stoppedAt, transitionStartedAt: cooldownTransitionStartedAt};
  if (seenWorking && stoppedAt > 0) {
    const cooldownAckKey = agentWindowActivityAcknowledgementKey(kind, 'cooldown', options, stoppedAt);
    const recordedAcknowledgement = agentWindowStoppedIsAcknowledged(transitionKey, stoppedAt) || agentWindowActivityAcknowledgementKeyIsRecorded(cooldownAckKey, {...options, attention_acknowledged: false});
    const acknowledging = acknowledgementVisualActive;
    const acknowledged = recordedAcknowledgement && !acknowledging;
    scheduleAgentWindowStatusGlowRefresh(transitionKey, cooldownTransitionStartedAt, options);
    if (transitionKey) {
      if (!acknowledged) scheduleAgentWindowTransitionPulseRefresh(transitionKey, cooldownTransitionStartedAt, options);
      else clearAgentWindowTransitionPulseRefresh(transitionKey);
    }
    return {
      state: 'cooldown',
      icon: '●',
      label: agentWindowActivityLabel(kind, 'cooldown', acknowledged),
      pulseActive: acknowledged ? false : agentWindowTransitionGlowActive(cooldownTransitionStartedAt, nowSeconds),
      transitionPulseActive: acknowledged ? false : agentWindowTransitionPulseActive(cooldownTransitionStartedAt, nowSeconds),
      acknowledged,
      acknowledging,
      ...(acknowledging ? acknowledgementTiming : {}),
    };
  }
  if (current) return {state: 'active', icon: '', label: agentWindowActivityLabel(kind, 'active')};
  return null;
}

function agentWindowActivityOptionsForStatus(agent, session = '', options = {}) {
  session = tabberViewDescriptorForSession(session)?.sourceSession || session;
  return {
    session,
    window: agent?.window,
    window_index: agent?.window_index,
    pane: agent?.pane,
    pane_target: agent?.pane_target,
    process_instance_id: agent?.process_instance_id,
    current: agentWindowPayloadCurrent(agent) === true,
    window_active: agent?.window_active === true,
    working_stopped_ts: agent?.working_stopped_ts,
    attention_key: agent?.attention_key,
    attention_acknowledged: agent?.attention_acknowledged === true,
    cooldown_attention_key: agent?.cooldown_attention_key,
    cooldown_acknowledged: agent?.cooldown_acknowledged === true,
    attention_signature: agent?.attention_signature,
    screen_text: agent?.screen_text,
    ...options,
  };
}

function agentWindowActivityIconForStatusItem(agent, agentKey = agent?.kind, session = '', options = {}) {
  const itemOptions = agentWindowActivityOptionsForStatus(agent, session, options);
  return agentWindowActivityIcon(agentKey, agent?.state, agentWindowIdleSeconds(agent, itemOptions.nowSeconds), itemOptions);
}

function agentWindowStatusToneClass(tone) {
  return tone === STATE_KEY.working ? 'working' : String(tone || '');
}

function agentWindowStatusClassification(item) {
  // This is the one priority chain for a rendered window item. Parent tabs,
  // Tabber, topbar counts, and the agent chart's live rows must consume this
  // result rather than independently interpreting acknowledged/attention/run.
  const tone = item?.acknowledging === true
    ? 'acknowledged'
    : item?.acknowledged === true
    ? ''
    : agentWindowActivityTone(item?.state);
  if (tone === 'unavailable') return Object.freeze({tone, activity: 'unavailable'});
  const visibleTone = tone === 'acknowledged' || agentWindowVisibleTone(tone) ? tone : '';
  const activity = visibleTone === STATE_KEY.working
    ? STATE_KEY.working
    : visibleTone === 'attention'
    ? 'ask'
    : visibleTone === 'blocked'
    ? 'blocked'
    : visibleTone === 'cooldown'
    ? 'blocked'
    : visibleTone === 'unavailable'
    ? 'unavailable'
    : 'idle';
  return Object.freeze({tone: visibleTone, activity});
}

function agentWindowStatusToneForItem(item) {
  return agentWindowStatusClassification(item).tone;
}

function agentWindowStatusItemVisualRank(item) {
  const tone = agentWindowStatusToneForItem(item);
  if (tone === 'acknowledged') return 8;
  if (tone === 'unavailable') return 0;
  return agentWindowVisibleTone(tone) ? agentWindowActivityVisualRank(tone) : 9;
}

function agentWindowActivityToneWrapperClass(tone) {
  const normalizedTone = agentWindowActivityTone(tone);
  return agentWindowVisibleTone(normalizedTone)
    ? `agent-window-activity--${agentWindowStatusToneClass(normalizedTone)}`
    : '';
}

// One mark per state: a rotating ring while working, a solid green dot once done, a yellow pause
// when input or approval is required (flashing until seen, then steady), and a red dot only for an
// unavailable agent.
const AGENT_WINDOW_STATUS_MARK_CLASSES = Object.freeze({
  [STATE_KEY.working]: 'agent-window-status-dot--spinner',
  cooldown: 'agent-window-status-dot--done',
  attention: 'agent-window-status-dot--pause',
  blocked: 'agent-window-status-dot--pause',
  unavailable: 'agent-window-status-dot--error',
});

function agentWindowSeenPauseItem(item) {
  // Seen needs-input/blocked windows keep a steady yellow pause instead of disappearing.
  return item?.acknowledged === true && ['attention', 'blocked'].includes(item?.state);
}

function agentWindowCompactAgeText(seconds) {
  // Short relative age beside a status mark: <1m, 5m, 2h, 3d in the active locale's narrow units.
  const value = Number(seconds);
  if (seconds === null || seconds === undefined || !Number.isFinite(value) || value < 0) return '';
  const [count, unit] = value < 3600 ? [Math.max(1, Math.floor(value / 60)), 'minute']
    : value < 86400 ? [Math.floor(value / 3600), 'hour']
    : [Math.floor(value / 86400), 'day'];
  let text = '';
  try {
    text = new Intl.NumberFormat(typeof i18nActiveLocale === 'string' ? i18nActiveLocale : undefined, {style: 'unit', unit, unitDisplay: 'narrow'}).format(count);
  } catch (_) {
    text = `${count}${unit[0]}`;
  }
  return value < 60 ? `<${text}` : text;
}

function agentWindowStatusMarkClass(tone) {
  return AGENT_WINDOW_STATUS_MARK_CLASSES[tone] || '';
}

function agentWindowStatusSampleItem(tone, options = {}) {
  const state = agentWindowActivityTone(tone);
  const pulse = options.pulse === true;
  return {
    state,
    icon: String(options.icon || '●'),
    label: String(options.label || ''),
    pulseActive: pulse,
    transitionPulseActive: pulse,
    acknowledged: false,
    acknowledging: options.acknowledging === true,
  };
}

function agentWindowStatusDotHtmlForTone(tone, options = {}) {
  const subwindow = options.surface === 'subwindow';
  return agentWindowStatusDotHtml(agentWindowStatusSampleItem(tone, options), {
    animate: options.pulse === true,
    subwindowGlyphPulse: subwindow,
    acknowledgementPreview: options.acknowledging === true,
    label: options.label,
  });
}

function agentWindowStatusDotHtml(item, options = {}) {
  // A seen ASK (acknowledged needs-input or blocked window) stays as a steady yellow pause.
  const seen = item?.acknowledged === true && agentWindowSeenPauseItem(item);
  if (seen) item = {...item, acknowledged: false, pulseActive: false, transitionPulseActive: false};
  if (!item || item.acknowledged === true) return '';
  const acknowledging = item.acknowledging === true;
  const tone = agentWindowStatusToneForItem(item);
  if (!tone) return '';
  const animate = options.animate !== false;
  const pulse = !acknowledging && animate && item.pulseActive !== false;
  const subwindowPulse = pulse;
  // Working markers must keep their green liveness signal for the whole run. The optional
  // broad attention pulse is disabled by default, and the short transition pulse expires;
  // without this independent class a long Codex turn looks idle.
  const alwaysWorkingPulse = !acknowledging
    && animate
    && tone === STATE_KEY.working
    && options.alwaysPulseWorking !== false;
  const transitionPulse = !acknowledging && animate && item.transitionPulseActive === true && item.acknowledged !== true;
  const transitionGlow = pulse && agentWindowVisibleTone(tone);
  const subwindowGlyphPulse = options.subwindowGlyphPulse === true && subwindowPulse && agentWindowVisibleTone(tone);
  // Acknowledged is the temporary gray color/timing tone, not a new mark. Keep the original
  // spinner/dot/pause modifier so live feedback and the Preferences example use the same renderer.
  const acknowledgementShapeTone = item.state === 'unavailable' ? 'blocked' : item.state;
  const acknowledgementShapeClass = acknowledging && agentWindowVisibleTone(item.state)
    ? `status-indicator--${acknowledgementShapeTone}`
    : '';
  // A parent with several children shows only the most urgent child's mark; the caller already
  // selected that child by rank. The tone classes keep the other present states inspectable.
  const allAggregateTones = (Array.isArray(item.allAggregateTones) ? item.allAggregateTones
    : Array.isArray(item.aggregateTones) ? item.aggregateTones : []).filter(agentWindowVisibleTone);
  const aggregateToneClasses = new Set(allAggregateTones.map(agentWindowStatusColorTone)).size > 1
    ? allAggregateTones.map(value => `agent-window-status-dot--tone-${value}`)
    : [];
  const markClass = agentWindowStatusMarkClass(acknowledging ? item.state : tone);
  const pauseClass = markClass === 'agent-window-status-dot--pause' && !acknowledging
    ? (seen ? 'agent-window-status-dot--seen' : 'agent-window-status-dot--unseen')
    : '';
  const classes = statusIndicatorDotClasses(
    tone,
    'agent-window-activity-icon',
    'agent-window-status-dot',
    `agent-window-activity-icon--${item.state}`,
    acknowledging ? 'status-indicator--acknowledged' : '',
    acknowledging ? 'agent-window-status-dot--acknowledging' : '',
    acknowledging && options.acknowledgementPreview === true ? 'agent-window-status-dot--acknowledgement-preview' : '',
    acknowledgementShapeClass,
    transitionGlow ? 'agent-window-status-dot--transition-glow' : '',
    transitionPulse ? 'agent-window-status-dot--transition-pulse' : '',
    alwaysWorkingPulse ? 'heartbeat-pulse' : '',
    subwindowGlyphPulse ? 'agent-window-status-dot--subwindow-pulse' : '',
    aggregateToneClasses,
    markClass,
    pauseClass,
    tone === 'unavailable' ? 'status-indicator--unavailable' : '',
    {pulse},
  );
  const label = String(options.label || '').trim();
  const accessibility = label ? ` role="img" aria-label="${esc(label)}"` : ' aria-hidden="true"';
  // Several agents sharing the shown mark get one mark plus a count, never repeated icons.
  const count = Math.max(0, Number(item.aggregateCount) || 0);
  const countHtml = count > 1 ? `<span class="agent-window-status-count">${esc(String(count))}</span>` : '';
  return `<span class="agent-window-status-glyph"><span class="${esc(classes)}"${accessibility}>${esc(item.icon)}</span></span>${countHtml}`;
}

function agentWindowActivityStyleAttribute(tone, item = {}, options = {}) {
  if (tone !== 'active' && !agentWindowVisibleTone(tone)) return '';
  const styles = [];
  const pulseEnabled = item?.pulseActive !== false && typeof statusPulseAnimationEnabled === 'function' && statusPulseAnimationEnabled();
  const subwindowPulse = item?.pulseActive !== false;
  const subwindowGlyphPulse = options.subwindowGlyphPulse === true && subwindowPulse && agentWindowVisibleTone(tone);
  const alwaysWorkingPulse = options.alwaysPulseWorking === true && tone === STATE_KEY.working;
  const hasAnimationDelayStyle = pulseEnabled || subwindowGlyphPulse || alwaysWorkingPulse;
  if (hasAnimationDelayStyle && typeof attentionAnimationStyle === 'function') styles.push(attentionAnimationStyle());
  if (item?.transitionPulseActive === true && item?.acknowledged !== true) {
    const durationMs = Math.max(1, Number(agentStatusPulsePeriodMs) || 1);
    styles.push(`--agent-status-transition-pulse-duration: ${durationMs / 1000}s`);
    if (!hasAnimationDelayStyle && typeof attentionAnimationStyle === 'function') styles.push(attentionAnimationStyle(Date.now(), durationMs));
  }
  if (item?.acknowledging === true && options.acknowledgementPreview !== true) {
    const durationMs = Math.max(1, Number(item.acknowledgementDurationMs) || agentWindowAcknowledgementVisualDurationMs());
    const elapsedMs = Math.max(0, Math.min(durationMs, Number(item.acknowledgementElapsedMs) || 0));
    styles.push(`--agent-status-acknowledgement-duration: ${durationMs / 1000}s`);
    styles.push(`--agent-status-acknowledgement-delay: ${-elapsedMs / 1000}s`);
  }
  return styles.length ? ` style="${esc(styles.join('; '))}"` : '';
}

function agentWindowActivityMarkupSignature(value) {
  // A new ball needs a fresh wall-clock phase, but phase alone is not a semantic DOM change. Ignore
  // only this property when a renderer decides whether an existing window bar can stay mounted.
  return String(value || '').replace(/--attention-animation-delay:\s*-?[0-9.]+s;?\s*/g, '');
}

function agentWindowActivityIconHtml(agentKey, state, idleSeconds, options = {}) {
  const kind = agentWindowKind(agentKey);
  if (!kind) return '';
  const item = options.item || agentWindowActivityIcon(kind, state, idleSeconds, options);
  const acknowledged = item?.acknowledged === true;
  const acknowledging = item?.acknowledging === true;
  const stateKey = item?.state || 'idle-recent';
  const label = options.label || item?.label || agentLabel(kind);
  const statusOnly = options.statusOnly === true || options.hideAgentIcon === true;
  // Acknowledgement clears the transient state glyph, never the stable Claude/Codex identity on a
  // sub-window. Parent Tab circles are status-only, so they still disappear entirely.
  const seenPause = agentWindowSeenPauseItem(item);
  if (acknowledged && statusOnly && !seenPause) return '';
  const subwindowGlyphPulse = options.subwindowGlyphPulse === true || (options.subwindowGlyphPulse !== false && statusOnly !== true);
  const animate = options.animate !== false;
  // A working marker is a live liveness signal on every surface, not only on the
  // status-only parent tab. Keep the green heartbeat after the short transition
  // glow has expired; callers may explicitly suppress it for static snapshots.
  const alwaysPulseWorking = animate && (options.alwaysPulseWorking === true
    || (item?.state === STATE_KEY.working && options.alwaysPulseWorking !== false));
  const agentClasses = [
    'agent-window-activity-icon',
    'agent-window-agent-icon',
    `agent-window-activity-icon--${stateKey}`,
    `agent-window-agent-icon--${stateKey}`,
    item?.state === 'active' ? 'heartbeat-pulse' : '',
  ].filter(Boolean).join(' ');
  const markerHtml = (acknowledged && !seenPause) || options.hideStatusMarker === true ? '' : agentWindowStatusDotHtml(item, {
    animate: options.animate !== false,
    subwindowGlyphPulse,
    alwaysPulseWorking,
    acknowledgementPreview: options.acknowledgementPreview === true,
  });
  if (statusOnly && !markerHtml) return '';
  const placeholderHtml = options.reserveStatusSlot === true && !statusOnly && !markerHtml
    ? '<span class="agent-window-status-placeholder" aria-hidden="true"></span>'
    : '';
  const tone = item?.state ? agentWindowActivityTone(item.state) : '';
  const style = agentWindowActivityStyleAttribute(tone, item, {
    subwindowGlyphPulse,
    alwaysPulseWorking,
    acknowledgementPreview: options.acknowledgementPreview === true,
  });
  const toneWrapperClass = agentWindowActivityToneWrapperClass(item?.state);
  const wrapperClasses = [
    'agent-window-activity',
    subwindowGlyphPulse ? 'agent-window-activity--subwindow' : '',
    toneWrapperClass || `agent-window-activity--${stateKey}`,
    acknowledging ? 'agent-window-activity--acknowledging' : '',
    acknowledged ? 'agent-window-activity--acknowledged' : '',
    statusOnly ? 'agent-window-activity--status-only' : '',
  ].filter(Boolean).join(' ');
  const agentHtml = statusOnly ? '' : agentIcon(kind, {label, className: agentClasses});
  const statusHtml = `${markerHtml}${placeholderHtml}`;
  const contentHtml = options.statusBeforeAgent === true ? `${statusHtml}${agentHtml}` : `${agentHtml}${statusHtml}`;
  return `<span class="${esc(wrapperClasses)}" title="${esc(label)}" aria-label="${esc(label)}"${style}>${contentHtml}</span>`;
}

function agentWindowActivityIconHtmlForStatus(agent, agentKey = agent?.kind, session = '', extraOptions = {}) {
  const options = agentWindowActivityOptionsForStatus(agent, session);
  return agentWindowActivityIconHtml(agentKey, agent?.state, agentWindowIdleSeconds(agent), {
    ...options,
    ...extraOptions,
    item: agentWindowActivityIconForStatusItem(agent, agentKey, session, options),
  });
}
