// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Shared browser client-event stream, demand, repair, and lifecycle ownership.

function setClientEventTransportConnected(connected) {
  clientEventTransportState.connected = connected;
  syncFileIndexStatusPollInterval();
}

function clientEventEnvelope(event) {
  const parsed = safeJsonParse(event?.data, {});
  return parsed && typeof parsed === 'object' ? parsed : {};
}

function clientEventPayloadFromEnvelope(envelope) {
  return envelope && typeof envelope === 'object' && envelope.payload && typeof envelope.payload === 'object'
    ? envelope.payload
    : envelope;
}

function applyClientEventReadyEnvelope(envelope = {}) {
  const epoch = String(envelope.epoch || '');
  if (!epoch) return false;
  adoptServerEpoch(epoch);
  // `ready` is a reconnect fence, not state.  Seeding accepted revisions here
  // would discard queued frames without proving the corresponding panel read
  // happened.  Channel-scoped repair below establishes readable state first.
  return true;
}

function clientEventWatchRootsForceOptions(owner, generation) {
  return {
    forceSourceOwner: String(owner || ''),
    forceSourceGeneration: String(generation || ''),
  };
}

function clientEventEnvelopeForceGeneration(envelope = {}) {
  return JSON.stringify([
    String(envelope.epoch || clientEventTransportState.resourceEpoch || ''),
    String(envelope.resource || ''),
    Number(envelope.resource_revision || 0),
    Number(envelope.id || 0),
  ]);
}

function clientEventReadyWatchRootsGeneration(envelope = {}, recoveryEpisodeId = 0) {
  const revisions = envelope.resource_revisions && typeof envelope.resource_revisions === 'object'
    ? Object.entries(envelope.resource_revisions)
      .map(([resource, revision]) => [String(resource), Number(revision) || 0])
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    : [];
  return JSON.stringify([
    String(envelope.epoch || 'legacy'),
    revisions,
    Number(recoveryEpisodeId || 0),
  ]);
}

// A ready after a disconnect, or any ping, proves the server is reachable. Open files whose last
// check failed on the network, and ViewEdit editors that gave up, recover here without a reload.
function retryNetworkFailedOpenFileWork({reconnected = false} = {}) {
  if (typeof recheckNetworkFailedOpenFiles === 'function') {
    recheckNetworkFailedOpenFiles().catch(error => console.warn('open-file network re-check failed', error));
  }
  if (typeof retryFailedHtmlViewEditLoads === 'function') retryFailedHtmlViewEditLoads({reconnected});
}

function repairClientEventReadyChannels(channels, watchRootsForceOptions = {}) {
  if (channels.has('core')) void refreshSettings({silent: true});
  if (channels.has('files')) {
    if (typeof retryNetworkFailedFileExplorerExpansion === 'function') void retryNetworkFailedFileExplorerExpansion();
    if (typeof syncServerWatchRoots === 'function') {
      syncServerWatchRoots({immediate: true, force: true, ...watchRootsForceOptions});
    }
  }
  if (channels.has('status') || channels.has('attention')) refreshAutoStatuses({force: true}).catch(error => console.warn('client-events ready auto-status refresh failed', error));
  if (channels.has('chat') && typeof loadChatBootstrap === 'function') loadChatBootstrap({incoming: true});
  if (channels.has('transcripts') && typeof refreshSessionMetadataAfterCurrent === 'function') refreshSessionMetadataAfterCurrent({refreshAuto: false, refreshActivity: false}).catch(error => console.warn('client-events ready transcript refresh failed', error));
  if (channels.has('activity') && typeof refreshActivitySummary === 'function') refreshActivitySummary({force: true}).catch(error => console.warn('client-events ready activity refresh failed', error));
  if (channels.has('events') && typeof refreshOpenEventLogs === 'function') refreshOpenEventLogs().catch(error => console.warn('client-events ready event-log refresh failed', error));
  if (channels.has('yoagent') && typeof loadYoagentConversation === 'function') loadYoagentConversation({force: true, render: yoagentPanelIsActive(), scrollBottom: false}).catch(error => console.warn('client-events ready YO!Agent refresh failed', error));
}

function repairReadyEventLogRevisions(resources, envelope) {
  const eventLogResources = resources.filter(resource => /^event_log_changed/.test(resource));
  if (!eventLogResources.length || typeof refreshOpenEventLogs !== 'function') return;
  const epoch = String(envelope.epoch || '');
  refreshOpenEventLogs().then(() => {
    if (clientEventTransportState.resourceEpoch !== epoch) return;
    for (const resource of eventLogResources) {
      const revision = Number(envelope.resource_revisions?.[resource]);
      if (Number.isFinite(revision)) clientEventTransportState.resourceRevisions.set(resource, revision);
    }
  }).catch(error => console.warn('client-events ready event-log refresh failed', error));
}

function clientEventRepairChannels(resources = []) {
  const channels = new Set();
  for (const rawResource of resources) {
    const resource = String(rawResource || '');
    if (/^(?:files_changed|file_relocated|fs_changed|roots_changed|session_files_ready)/.test(resource)) channels.add('files');
    else if (/^(?:auto_approve_changed|attention_acks_changed|tmux_signals_changed)/.test(resource)) channels.add('status');
    else if (/^event_log_changed/.test(resource)) channels.add('events');
    else if (/^(?:transcripts_changed|context_changed|context_items_ready)/.test(resource)) channels.add('transcripts');
    else if (activitySummaryEnabled && /^activity_summary_ready|background:tabber-activity/.test(resource)) channels.add('activity');
    else if (/^yoagent_/.test(resource)) channels.add('yoagent');
    else if (/^chat_/.test(resource)) channels.add('chat');
    else channels.add('core');
  }
  return channels;
}

// The browser's tmux signal inventory (pane alternate-screen state among it) has no server push,
// so this global read is its only full producer. Concurrent callers share one read, and a call
// that arrives mid-read gets one more read so an older response never lands last.
const tmuxSignalsSnapshotRefresh = {promise: null, again: false, epoch: null};

function refreshTmuxSignalsSnapshot() {
  if (tmuxSignalsSnapshotRefresh.promise) {
    tmuxSignalsSnapshotRefresh.again = true;
    return tmuxSignalsSnapshotRefresh.promise;
  }
  const run = (async () => {
    let payload;
    do {
      tmuxSignalsSnapshotRefresh.again = false;
      const epoch = clientEventTransportState.resourceEpoch;
      payload = await apiFetchJson(tmuxWindowSignalReadbackUrl(''));
      if (applyTmuxSignalsPayload({data: payload})) tmuxSignalsSnapshotRefresh.epoch = epoch;
    } while (tmuxSignalsSnapshotRefresh.again);
    return payload;
  })();
  tmuxSignalsSnapshotRefresh.promise = run;
  const release = () => {
    if (tmuxSignalsSnapshotRefresh.promise === run) tmuxSignalsSnapshotRefresh.promise = null;
  };
  run.then(release, release);
  return run;
}

function clientEventPatchResourceRevision(resource, envelope = {}) {
  const revisions = envelope.resource_revisions;
  const readyRevision = revisions && typeof revisions === 'object' ? Number(revisions[resource]) : 0;
  if (Number.isSafeInteger(readyRevision) && readyRevision > 0) return readyRevision;
  if (String(envelope.resource || '') !== resource) return 0;
  const eventRevision = Number(envelope.resource_revision);
  return Number.isSafeInteger(eventRevision) && eventRevision > 0 ? eventRevision : 0;
}

function repairClientEventPatchResource(resource, envelope = {}) {
  if (!['auto_approve_changed', 'tmux_signals_changed'].includes(resource)) return false;
  const epoch = String(envelope.epoch || clientEventTransportState.resourceEpoch || '');
  const targetRevision = clientEventPatchResourceRevision(resource, envelope);
  if (!epoch || targetRevision < 1) return false;
  let record = clientEventTransportState.resourceRepairs.get(resource);
  if (!record || record.epoch !== epoch) {
    record = {epoch, targetRevision: 0, promise: null};
    clientEventTransportState.resourceRepairs.set(resource, record);
  }
  record.targetRevision = Math.max(record.targetRevision, targetRevision);
  if (record.promise) return true;
  record.promise = (async () => {
    while (clientEventTransportState.resourceEpoch === epoch) {
      const repairingRevision = record.targetRevision;
      if (resource === 'auto_approve_changed') await refreshAutoStatuses({force: true});
      else await refreshTmuxSignalsSnapshot();
      if (clientEventTransportState.resourceEpoch !== epoch) return;
      if (record.targetRevision !== repairingRevision) continue;
      clientEventTransportState.resourceRevisions.set(resource, repairingRevision);
      return;
    }
  })().catch(error => console.warn(`client-events ${resource} repair failed`, error)).finally(() => {
    if (clientEventTransportState.resourceRepairs.get(resource) === record) clientEventTransportState.resourceRepairs.delete(resource);
  });
  return true;
}

function repairClientEventOperationTerminalResource(resource, options = {}) {
  const prefix = 'operation_terminal:';
  if (!resource.startsWith(prefix)) return false;
  const operationId = resource.slice(prefix.length);
  if (!operationId) return true;
  const record = apiOperationState.records.get(operationId);
  if (!record) {
    apiOperationState.repairs.delete(operationId);
    apiOperationState.repairs.add(operationId);
    while (apiOperationState.repairs.size > apiOperationReplayLimit) {
      apiOperationState.repairs.delete(apiOperationState.repairs.values().next().value);
    }
    return true;
  }
  if (options.pendingOnly === true && !apiOperationState.repairs.delete(operationId)) return true;
  apiOperationState.repairs.delete(operationId);
  if (record.phase !== 'accepted' || record.source || !record.eventsUrl) return true;
  if (typeof EventSource === 'undefined') {
    apiOperationState.repairs.add(operationId);
    return true;
  }
  let source;
  try {
    source = new EventSource(record.eventsUrl);
  } catch (error) {
    apiOperationState.repairs.add(operationId);
    console.warn('operation terminal replay stream failed', error);
    return true;
  }
  record.source = source;
  const lifecycleScope = currentClientEventTransportLifecycleScope();
  lifecycleScope.ownStream(`operation-replay:${operationId}`, source);
  source.onerror = () => {
    if (record.source !== source || record.phase !== 'accepted') return;
    record.source = null;
    apiOperationState.repairs.add(operationId);
    lifecycleScope.release(`operation-replay:${operationId}`, source);
  };
  source.addEventListener('operation_terminal', event => {
    if (record.source !== source || record.phase !== 'accepted') return;
    const envelope = clientEventEnvelope(event);
    recordSseDebugEvent('operation_terminal', envelope, event);
    handleClientPushEvent('operation_terminal', clientEventPayloadFromEnvelope(envelope), envelope);
  });
  return true;
}

function retryPendingOperationTerminalRepairs() {
  for (const operationId of [...apiOperationState.repairs]) {
    const record = apiOperationState.records.get(operationId);
    if (!record || record.phase !== 'accepted' || record.source) continue;
    repairClientEventOperationTerminalResource(`operation_terminal:${operationId}`);
  }
}

function repairClientEventResources(resources = [], envelope = {}, watchRootsForceOptions = null) {
  const genericResources = [];
  for (const rawResource of resources || []) {
    const resource = String(rawResource || '');
    if (!repairClientEventOperationTerminalResource(resource)
        && !repairClientEventPatchResource(resource, envelope)) genericResources.push(resource);
  }
  const channels = clientEventRepairChannels(genericResources);
  if (channels.size) {
    repairClientEventReadyChannels(
      channels,
      watchRootsForceOptions || clientEventWatchRootsForceOptions('client-event-repair', clientEventEnvelopeForceGeneration(envelope)),
    );
  }
}

function clientEventReadyGapResources(envelope = {}) {
  const revisions = envelope.resource_revisions;
  if (!revisions || typeof revisions !== 'object') return [];
  const gaps = [];
  for (const [resource, rawRevision] of Object.entries(revisions)) {
    const revision = Number(rawRevision);
    if (!Number.isSafeInteger(revision) || revision < 1) continue;
    if (revision > (clientEventTransportState.resourceRevisions.get(resource) || 0)) gaps.push(resource);
  }
  return gaps;
}

function clientEventEnvelopeIsCurrent(envelope = {}, payload = {}) {
  const epoch = String(envelope.epoch || '');
  const resource = String(envelope.resource || '');
  const revision = Number(envelope.resource_revision);
  // Older servers and direct unit-test calls remain valid until every dev server has re-execed.
  if (!epoch || !resource || !Number.isSafeInteger(revision) || revision < 1) return true;
  adoptServerEpoch(epoch);
  const previous = clientEventTransportState.resourceRevisions.get(resource) || 0;
  if (revision <= previous) return false;
  const baseRevision = Number(envelope.base_resource_revision);
  if (payload?.patch === true && (!Number.isSafeInteger(baseRevision) || baseRevision !== previous || revision !== baseRevision + 1)) {
    repairClientEventResources([resource], envelope);
    return false;
  }
  clientEventTransportState.resourceRevisions.set(resource, revision);
  return true;
}

function recordSseDebugEvent(eventType, envelope = {}, rawEvent = null) {
  const payload = clientEventPayloadFromEnvelope(envelope);
  const rawData = rawEvent?.data || '';
  const dataBytes = utf8ByteLength(rawData);
  const dataLines = String(rawData || '').split(/\r?\n/);
  const frameBytes = utf8ByteLength(`event: ${eventType}\n`)
    + dataLines.reduce((total, line) => total + utf8ByteLength(`data: ${line}\n`), 0)
    + 1;
  const serverTimeMs = Number(envelope?.time) * 1000;
  const receiveLatencyMs = Number.isFinite(serverTimeMs)
    ? Math.max(0, Number((Date.now() - serverTimeMs).toFixed(1)))
    : undefined;
  const diagnosticFailure = envelope?.diagnosticFailure === true;
  recordJsDebugEvent('sse', {
    eventType,
    serverEventId: Number(envelope?.id || 0) || undefined,
    trigger: payload?.trigger || '',
    cache: payload?.cache || '',
    computeMs: Number.isFinite(Number(payload?.compute_ms)) ? Number(payload.compute_ms) : undefined,
    receiveLatencyMs,
    publicationTimeMs: Number.isFinite(serverTimeMs) && serverTimeMs > 0 ? serverTimeMs : undefined,
    clockAheadMs: Number.isFinite(serverTimeMs) ? Math.max(0, serverTimeMs - Date.now()) : undefined,
    replayCount: envelope?.replay === true ? 1 : 0,
    serverEpoch: String(envelope?.epoch || ''),
    bytes: dataBytes,
    frameBytes,
    changeSummary: payload?.change_summary && typeof payload.change_summary === 'object' ? payload.change_summary : null,
    listingSummary: payload?.listing_summary && typeof payload.listing_summary === 'object' ? payload.listing_summary : null,
    phaseTimings: payload?.timings && typeof payload.timings === 'object' ? payload.timings : null,
    key: payload?.session || payload?.locale || payload?.request?.session || '',
    disconnectEpisode: Number(envelope?.disconnectEpisode || 0) || undefined,
    disconnectedMs: Number.isFinite(Number(envelope?.disconnectedMs)) ? Number(envelope.disconnectedMs) : undefined,
    source: diagnosticFailure ? '/api/client-events' : undefined,
    route: diagnosticFailure ? '/api/client-events' : undefined,
    error: diagnosticFailure ? 'client-events stream unavailable after 15s grace' : undefined,
    ok: diagnosticFailure ? false : undefined,
    deliveryOutcome: diagnosticFailure ? 'stalled' : (envelope?.recovered === true ? 'recovered' : undefined),
  });
}

function updateDryRunEnabled() {
  return typeof urlFlagEnabled === 'function' && urlFlagEnabled('updateDryRun');
}

function updateActionButton(label, onClick) {
  const button = makeButton({
    className: 'toast-action',
    label,
    onClick: event => {
      event.stopPropagation();
      onClick(event, button.closest('.toast'));
    },
  });
  return button;
}

let updateStatusRevision = 0;
let updateStatusReadSequence = 0;

async function readCurrentUpdateStatus(url = '/api/update-status', options = {}) {
  const sequence = ++updateStatusReadSequence;
  const revision = updateStatusRevision;
  const status = await apiFetchJson(url, options);
  return {status, isCurrent: () => sequence === updateStatusReadSequence && revision === updateStatusRevision};
}

let selfUpdateInstallInFlight = false;

async function triggerSelfUpdate(_event = null, ownerToast = null) {
  if (selfUpdateInstallInFlight) return;
  selfUpdateInstallInFlight = true;
  const dry = updateDryRunEnabled();
  try {
    const {status, isCurrent} = await readCurrentUpdateStatus('/api/update-status', {cache: 'no-store'});
    if (!isCurrent()) return;
    applyUpdateAvailable(status);
    if (readOnlyMode || !status?.available || status.build_state !== 'ready') {
      if (!status?.available) emitNotification('update', {title: t('update.softwareTitle'), lines: [t('update.notReady')], coalesceKey: 'self-update-result'});
      return;
    }
    const confirmed = window.confirm(dry ? t('update.confirmDryRun') : t('update.confirmInstall', {target: status.target}));
    if (!confirmed) return;
    const target = String(status.target || '').trim();
    const data = await apiFetchJson(`/api/self-update${dry ? '?dryrun=1' : ''}`, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({target_sha: status.target_sha}),
    });
    if (data.ok) {
      dismissUpdateAvailableToasts(ownerToast);
      hideUpdateBadge();
    }
    const title = data.ok ? (data.restarting ? t('update.installing') : t('update.softwareTitle')) : t('update.failed');
    emitNotification('update', {title, lines: [data.job?.progress || userMessageText(data, t(data.ok ? 'state.done' : 'update.seeServerLogs'))], coalesceKey: 'self-update-result'});
    if (data.ok && data.restarting) startSelfUpdateReloadPolling(data.target || data.version || target, data.instance_id || '', data.job?.id || '');
  } catch (error) {
    emitNotification('update', {title: t('update.failed'), lines: [userMessageText(error, t('update.seeServerLogs'))], coalesceKey: 'self-update-result'});
  }
  finally { selfUpdateInstallInFlight = false; }
}

// Non-intrusive "a newer version exists" cue: unhide the topbar badge and show one dismissible toast
// with an "Update Now" action (admin-only; the endpoint rejects readonly).
function updateBuildStatusText(state, error = '') {
  if (state === 'ready') return t('update.buildReady');
  if (state === 'failed') return t('update.buildFailed', {error: error || t('update.seeServerLogs')});
  return t('update.buildChecking');
}

async function retryUpdatePreparation() {
  try {
    await apiFetchJson('/api/update-status', {method: 'POST'});
    await checkForUpdateOnce();
  } catch (error) {
    emitNotification('update', {title: t('update.failed'), lines: [userMessageText(error, t('update.seeServerLogs'))], coalesceKey: 'self-update-result'});
  }
}

let dismissedUpdateNotice = '';

function applyUpdateAvailable(status, revision = null) {
  if (revision !== null && revision !== updateStatusRevision) return;
  if (revision === null) updateStatusRevision += 1;
  if (!status || !status.available || status.notify === false) {
    dismissedUpdateNotice = '';
    hideUpdateBadge();
    dismissUpdateAvailableToasts();
    return;
  }
  const target = String(status.target || '').trim();
  const ready = status.build_state === 'ready';
  const detail = updateBuildStatusText(status.build_state, status.build_error);
  selfUpdateAvailableTarget = target;
  const badge = document.querySelector('[data-update-badge]');
  if (badge) {
    badge.dataset.updateBuildState = status.build_state || 'checking';
    badge.dataset.updateBuildError = status.build_error || '';
    badge.hidden = false;
    if (target) badge.dataset.updateTarget = target;
    else delete badge.dataset.updateTarget;
    renderUpdateBadgeChrome();
  }
  const noticeKey = JSON.stringify([target, status.target_sha, status.build_state, status.build_error || '']);
  if (noticeKey === dismissedUpdateNotice) return;
  dismissedUpdateNotice = '';
  const node = emitNotification('update', {
    title: t('update.availableTitle'),
    lines: [t('update.availableBody', {target: target ? ` (${target})` : ''}), detail],
    actions: readOnlyMode ? [] : ready ? [updateActionButton(t('update.now'), triggerSelfUpdate)] : status.build_state === 'failed' ? [updateActionButton(t('update.retryPreparation'), retryUpdatePreparation)] : [],
    onClose: () => { dismissedUpdateNotice = noticeKey; },
    countdownMs: 4 * 60 * 60 * 1000,  // keep the update cue up for 4 hours, not the default ~10s
    className: 'attention-alert toast toast-update toast-update-available',  // solid (opaque) background, not the translucent default
    coalesceKey: 'update-available',
  }).inApp;
  if (node && target) node.dataset.updateTarget = target;
}

async function checkForUpdateOnce() {
  try {
    const {status, isCurrent} = await readCurrentUpdateStatus(`/api/update-status${updateDryRunEnabled() ? '?dryrun=1' : ''}`);
    if (isCurrent()) applyUpdateAvailable(status);
  } catch (_error) { /* offline / transient — the hourly push will retry */ }
}

function yoagentJobNotificationTitle(notification = {}) {
  return structuredMessageText(notification, 'title', t('brand.tab.agent'));
}

function yoagentJobNotificationBody(notification = {}) {
  return structuredMessageText(notification, 'body', '').trim();
}

function maybeNotifyYoagentJob(notification = {}) {
  const title = yoagentJobNotificationTitle(notification);
  const body = yoagentJobNotificationBody(notification);
  if (!body || !notificationDeliveryEnabled()) return;
  const session = String(notification.session || '').trim();
  const tag = `yoagent-job:${session || 'global'}:${body}`;
  try {
    emitNotification('yoagentJob', {
      session, title, body, systemTitle: hostNotificationTitle(title),
      systemTag: tag, renotify: true, coalesceKey: tag,
    });
  } catch (error) {
    postEvent(session || null, 'yoagent_job_notification_error', `notification failed: ${error}`, {});
  }
}

function tmuxSignalsPayloadWithWindowOverrides(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.windows)) return data;
  const overrides = new Map();
  for (const [session, override] of tmuxWindowActiveIndexOverrideEntries()) {
    if (override === tmuxWindowPendingActiveIndex) continue;
    const indexKey = tmuxWindowIndexKey(override);
    if (indexKey !== null) overrides.set(String(session), indexKey);
  }
  if (typeof tmuxWindowDirectTargetGuardEntries === 'function') {
    for (const [session, guard] of tmuxWindowDirectTargetGuardEntries()) {
      if (overrides.has(session)) continue;
      const guardIndex = tmuxWindowIndexKey(guard?.index);
      if (guardIndex !== null) overrides.set(String(session), guardIndex);
    }
  }
  if (!overrides.size) return data;
  let changed = false;
  const windows = data.windows.map(windowRecord => {
    const session = tmuxSignalWindowSession(windowRecord);
    const override = overrides.get(session);
    if (override === undefined) return windowRecord;
    const active = override === tmuxWindowIndexKey(windowRecord?.window_index);
    if (windowRecord?.active === active) return windowRecord;
    changed = true;
    return {...windowRecord, active};
  });
  return changed ? {...data, windows} : data;
}

function tmuxSignalsPayloadWithPatch(data) {
  if (!data || typeof data !== 'object' || data.patch !== true) return data;
  return applyClientEventKeyedPatch(tmuxSignalState, data, tmuxSignalWindowKey);
}

// A window-switch readback covers one session. Replace that session's records and keep every
// other session's, so a switch in one terminal cannot erase another terminal's pane state.
function tmuxSignalsPayloadWithSessionScope(data) {
  const scope = String(data?.scope_session || '').trim();
  const current = tmuxSignalState;
  if (!scope || !current || typeof current !== 'object' || !Array.isArray(current.windows)) return data;
  const sessionOf = record => String(record?.session || record?.session_name || '').trim();
  const merged = field => [
    ...(Array.isArray(current[field]) ? current[field] : []).filter(record => sessionOf(record) !== scope),
    ...(Array.isArray(data[field]) ? data[field] : []),
  ];
  const windows = merged('windows');
  const sessionRecords = {...(current.sessions && typeof current.sessions === 'object' ? current.sessions : {})};
  delete sessionRecords[scope];
  if (data.sessions?.[scope]) sessionRecords[scope] = data.sessions[scope];
  const order = Array.isArray(current.session_order) ? current.session_order.slice() : [];
  const sessionOrder = sessionRecords[scope] ? (order.includes(scope) ? order : [...order, scope]) : order.filter(name => name !== scope);
  const clients = merged('clients');
  const agents = merged('agents');
  return {
    ...current, ok: data.ok, errors: data.errors, windows, sessions: sessionRecords, session_order: sessionOrder,
    clients, agents, orphan_panes: merged('orphan_panes'),
    window_count: windows.length, client_count: clients.length, agent_count: agents.length,
    pane_count: windows.reduce((count, windowRecord) => count + (Array.isArray(windowRecord?.panes) ? windowRecord.panes.length : 0), 0),
  };
}

function recordTmuxSignalRemovedWindowLatencies(data) {
  if (!data || typeof data !== 'object') return;
  const removedWindowEventAt = Number(data.removed_window_event_at);
  const removedWindowEventType = String(data.removed_window_event_type || '');
  for (const key of data.removed_window_keys || []) {
    const windowKey = String(key || '');
    if (!windowKey) continue;
    completeTerminalRemovalLatencyFromEpochSeconds('window', windowKey, removedWindowEventAt, {
      origin: removedWindowEventType || 'tmux-signal',
      eventType: removedWindowEventType,
      reason: data.patch === true ? 'tmux-signal-patch' : 'tmux-signal-snapshot',
    });
  }
}

function tmuxSignalWindowListSignature(snapshot) {
  const windows = Array.isArray(snapshot?.windows) ? snapshot.windows : [];
  return windows.map(item => [tmuxSignalWindowSession(item), item?.window_id, item?.window_index, item?.window_name, item?.active === true ? 1 : 0].join('\u001f')).join('\u001e');
}

function applyTmuxSignalsPayload(payload = {}) {
  const snapshot = tmuxSignalPayloadData(payload);
  // A producer can publish parsed rows alongside an error; those rows are not an inventory.
  if (!snapshot || typeof snapshot !== 'object' || snapshot.ok === false) return null;
  // Override confirmation reads only what this response observed, never the merged inventory.
  const rawData = tmuxSignalsPayloadWithPatch(snapshot);
  const data = tmuxSignalsPayloadWithWindowOverrides(tmuxSignalsPayloadWithSessionScope(rawData));
  if (!data || typeof data !== 'object') return null;
  recordTmuxSignalRemovedWindowLatencies(data);
  const windowListBefore = tmuxSignalWindowListSignature(tmuxSignalState);
  tmuxSignalState = data;
  applyTmuxSignalActiveWindowsToTranscriptInfo(data);
  confirmTmuxWindowActiveOverridesFromRawSignals(rawData);
  reconcileTmuxWindowDirectTargetGuardsFromRawSignals(rawData);
  // The Tabber lists windows and their names, so every producer of a snapshot (push event, gap
  // repair, first read) redraws it, and only when that list actually changed.
  if (tmuxSignalWindowListSignature(data) !== windowListBefore && typeof refreshTabberPanelsForTmuxWindowChange === 'function') {
    refreshTabberPanelsForTmuxWindowChange();
  }
  return data;
}

function clientPushEventSessionKey(payload = {}) {
  return String(payload.session || payload.request?.session || payload.data?.session || payload.data?.target || '');
}

// Keep EventSource registration and the browser dispatch owner on one typed contract. The server
// validates this authoritative set in ClientEventBroker; local browser notifications stay separate
// so they cannot be mistaken for an EventSource type with no server producer.
const clientServerPushEventTypes = Object.freeze([
  'settings_changed', 'pricing_catalog_changed', 'stats_sample', 'attention_acks_changed', 'auto_approve_changed',
  'backend_health_changed', 'stats_collector_health',
  'background_refresh_done', 'background_refresh_requested', 'tmux_signals_changed',
  'watched_prs_changed', 'files_changed', 'file_relocated', 'fs_changed', 'roots_changed', 'search_progress', 'session_files_ready', 'transcripts_changed', 'tmux_roster_changed',
  'operation_terminal',
  'context_changed', 'context_items_ready', 'activity_summary_ready', 'event_log_changed', 'update_available',
  'yoagent_conversation_changed', 'yoagent_jobs_changed', 'yoagent_skills_changed', 'yoagent_stream_delta',
  'chat_messages_changed', 'chat_typing_changed',
]);
const clientLocalPushEventTypes = Object.freeze(['generation_ready']);
const clientPushEventTypes = Object.freeze([...clientServerPushEventTypes, ...clientLocalPushEventTypes]);

const clientPushEventQueueLimit = 256;
const clientPushOrderedEventTypes = new Set([
  'files_changed', 'file_relocated', 'fs_changed', 'attention_acks_changed', 'event_log_changed', 'stats_sample', 'yoagent_stream_delta',
]);

function clientPushEventRequiresOrder(type, payload = {}) {
  return payload.patch === true || clientPushOrderedEventTypes.has(type)
    || (type === 'yoagent_jobs_changed' && Boolean(payload.notification))
    || (type === 'tmux_roster_changed' && Array.isArray(payload.renames) && payload.renames.length > 0);
}

function clientPushEventCoalesceKey(type, payload = {}, envelope = {}) {
  const key = String(type || 'event');
  if (envelope.resource) return `${key}:${String(envelope.resource)}`;
  if (type === 'search_progress' && payload.scope_id) return `${key}:${String(payload.scope_id)}`;
  if (type === 'background_refresh_done' && payload.role === 'search-index' && payload.root) {
    return `${key}:search-index:${String(payload.root)}`;
  }
  if (type === 'operation_terminal') {
    const operationId = String(payload?.operation?.id || '');
    if (operationId) return `${key}:${operationId}`;
  }
  if (type === 'background_refresh_done' && payload?.role === 'session-files') {
    const cacheView = String(payload.cache_view_id || '');
    if (cacheView) return `${key}:${cacheView}`;
  }
  const session = clientPushEventSessionKey(payload);
  if (session) return `${key}:${session}`;
  return key;
}

function queueClientPushEvent(type, payload = {}, envelope = {}) {
  // Deltas and one-shot effects depend on their predecessors; only replacement state may coalesce.
  const identity = clientPushEventCoalesceKey(type, payload, envelope);
  const ordered = clientPushEventRequiresOrder(type, payload);
  let key = Symbol(identity);
  if (!ordered) {
    let predecessor = null;
    for (const [pendingKey, event] of clientEventTransportState.queue) {
      if (event.coalesceKey === identity) predecessor = {key:pendingKey, ordered:event.ordered};
    }
    if (predecessor && !predecessor.ordered) key = predecessor.key;
  }
  clientEventTransportState.queue.delete(key);
  clientEventTransportState.queue.set(key, {
    type,
    payload,
    envelope,
    coalesceKey: identity,
    ordered,
    epoch: String(envelope?.epoch || ''),
    serverEvent: clientServerPushEventTypes.includes(type),
    epochGeneration: clientEventTransportState.epochGeneration,
    updateRevision: type === 'update_available' ? updateStatusRevision : null,
  });
  // Chrome pauses requestAnimationFrame in background tabs. Status events still have to update
  // notification state there, otherwise a complete green->red/yellow transition can be missed
  // before the user returns to YOmux.
  if (document.visibilityState === 'hidden' || clientEventTransportState.queue.size >= clientPushEventQueueLimit) {
    flushQueuedClientPushEvents();
    return;
  }
  if (clientEventTransportState.frame) return;
  const scope = currentClientEventTransportLifecycleScope();
  const generation = {};
  scope.replace('dispatch-generation', generation, () => {});
  let frame = 0;
  frame = requestAnimationFrame(() => {
    if (!scope.current() || scope.value('dispatch-generation') !== generation) return;
    scope.relinquish('dispatch-generation', generation);
    if (frame) scope.relinquish('dispatch-frame', frame);
    clientEventTransportState.frame = 0;
    flushQueuedClientPushEvents();
  });
  if (scope.value('dispatch-generation') !== generation) return;
  clientEventTransportState.frame = frame;
  scope.replace('dispatch-frame', frame, cancelAnimationFrame);
}

function flushQueuedClientPushEvents() {
  const scope = currentClientEventTransportLifecycleScope();
  if (clientEventTransportState.frame) scope.release('dispatch-frame', clientEventTransportState.frame);
  scope.release('dispatch-generation');
  clientEventTransportState.frame = 0;
  const events = Array.from(clientEventTransportState.queue.values());
  clientEventTransportState.queue.clear();
  recordClientPerfCounter('sseEvent', 0, {nodes: events.length});
  for (const event of events) {
    if (event.serverEvent && event.epochGeneration !== clientEventTransportState.epochGeneration) continue;
    handleClientPushEventNow(event.type, event.payload, event.envelope, event.updateRevision);
  }
}

// A pushed metadata payload carries its own identity because the HTTP path has no envelope to read
// one from. The two must agree: an inner identity from a different process than the envelope that
// delivered it is malformed, and applying it would stamp one server's generation under another's
// epoch. Fail closed on the identity without going blind -- the inline bytes are dropped and the
// handler falls back to an HTTP read, which carries an identity of its own.
function clientPushEventPayloadWithVerifiedIdentity(type, payload = {}, envelope = {}) {
  if (type !== 'transcripts_changed' || !payload?.data) return payload;
  const envelopeEpoch = String(envelope?.epoch || '');
  const identity = sessionMetadataPayloadIdentity(payload.data);
  const currentEpoch = clientEventTransportState.resourceEpoch;
  if (identity && (envelopeEpoch ? identity.epoch === envelopeEpoch : !currentEpoch || identity.epoch === currentEpoch)) return payload;
  const {data, ...rest} = payload;
  return rest;
}

function handleClientPushEvent(type, payload = {}, envelope = {}) {
  const repairResources = Array.isArray(envelope.repair_resources) ? envelope.repair_resources.map(resource => String(resource || '')) : [];
  repairClientEventResources(repairResources, envelope);
  if (payload?.patch === true && repairResources.includes(String(envelope.resource || ''))) return false;
  if (!clientEventEnvelopeIsCurrent(envelope, payload)) return false;
  if (type === 'update_available') updateStatusRevision += 1;
  queueClientPushEvent(type, clientPushEventPayloadWithVerifiedIdentity(type, payload, envelope), envelope);
  return true;
}

function handleClientPushEventNowByType(type, payload = {}, envelope = {}, updateRevision = null) {
  if (type === 'operation_terminal') {
    applyApiOperationTerminal(payload);
    return;
  }
  if (type === 'generation_ready') {
    window.dispatchEvent(new CustomEvent('yolomux:generation-ready', {detail: payload}));
    window.dispatchEvent(new CustomEvent('yomux:generation-ready', {detail: payload}));
    return;
  }
  if (type === 'update_available') {
    applyUpdateAvailable(payload && payload.available !== undefined ? payload : (payload.data || {}), updateRevision);
    return;
  }
  if (type === 'settings_changed') {
    if (payload.data && typeof payload.data === 'object') {
      applySettingsPayload(payload.data, {force: true});
    }
    return;
  }
  if (type === 'pricing_catalog_changed') {
    if (typeof refreshDebugCostPricingStatus === 'function') refreshDebugCostPricingStatus().catch(error => console.warn('pricing catalog refresh failed', error));
    return;
  }
  if (type === 'stats_sample') {
    if (typeof applyJsDebugStatsSamplePush === 'function') applyJsDebugStatsSamplePush(payload);
    return;
  }
  if (type === 'auto_approve_changed') {
    if (payload.refresh) {
      refreshAutoStatuses({force: true}).catch(error => console.warn('agent status refresh failed', error));
      // The agent status tick is the server's live tmux observation; an agent that starts or exits
      // flips its pane's alternate screen, which scroll routing reads from this inventory.
      refreshTmuxSignalsSnapshot().catch(error => console.warn('tmux signal refresh failed', error));
      return;
    }
    if (payload.data) applyAutoApprovePayload(payload.data);
    else if (payload.patch === true) applyAutoApprovePayload(payload);
    return;
  }
  if (type === 'attention_acks_changed') {
    applyAttentionAcknowledgementResponse(payload);
    return;
  }
  if (type === 'stats_collector_health') {
    applyStatsCollectorHealth(payload);
    return;
  }
  if (type === 'backend_health_changed') {
    // Push-only, deliberately: this is what makes a dead backend service visible in the topbar with
    // no diagnostics panel open. Do NOT add a /api/system-status refetch here.
    applyBackendHealthPayload(payload);
    return;
  }
  if (type === 'background_refresh_requested') {
    return;
  }
  if (type === 'background_refresh_done') {
    if (payload.role === 'search-index') {
      const applied = payload.root && typeof applyFileIndexStatusPayload === 'function'
        ? applyFileIndexStatusPayload(payload.root, payload)
        : false;
      // A completion event contains the authoritative lifecycle snapshot.  Re-reading it
      // immediately recreates the retired building-index poll and can race a newer generation.
      if (payload.root && !applied) refreshFileIndexStatus(payload.root);
      // A completed search-index refresh is authoritative: re-issue the open palette query through the
      // one re-query owner, forcing past any in-flight search so the new snapshot's rows win.
      requeryOpenFileQuickOpenForIndexChange({force: true});
    }
    if (payload.role === 'session-files') {
      // The local scheduler supplies the fresh data via session_files_ready. A refresh
      // receives only this redacted completion, so the shared destination owner reads the
      // matching canonical cache once. It rejects wrong-session and replayed completions before
      // issuing a request and never turns a cache-only miss into a producer request.
      refreshSessionFilesCompletionSurfaces(payload).catch(error => console.warn('session-files cache revalidation failed', error));
    }
    if (payload.role === 'tabber-activity' && typeof itemIsActivePaneTab === 'function' && itemIsActivePaneTab(tabberItemId) && document.visibilityState !== 'hidden') {
      fetchTabberActivity().catch(error => console.warn('Tabber activity refresh failed', error));
    }
    return;
  }
  if (type === 'tmux_signals_changed') {
    applyTmuxSignalsPayload(payload);
    if (typeof updatePanelWindowStepButtons === 'function' && typeof activePaneItems === 'function') {
      for (const session of activePaneItems()) {
        if (typeof isTmuxSession === 'function' && !isTmuxSession(session)) continue;
        updatePanelWindowStepButtons(session, transcriptMetadataState.payload.sessions?.[session]);
      }
    }
    return;
  }
  if (type === 'tmux_roster_changed') {
    applyTmuxRosterPayload(payload, envelope);
    return;
  }
  if (type === 'watched_prs_changed') {
    if (payload.data) applyWatchedPrsPayload(payload.data);
    return;
  }
  if (type === 'transcripts_changed') {
    if (payload.data) {
      applyTranscriptsPayload(payload.data, {refreshAuto: false, refreshContext: false, refreshActivity: false});
    } else {
      // A roster revision can arrive while boot metadata is still finishing its render tail. Joining
      // that older request drops the revision, so retain one follow-up against the exact in-flight
      // request and read the cache the server just published after it settles.
      refreshSessionMetadataAfterCurrent({refreshAuto: false, refreshActivity: false}).catch(error => console.warn('client-events transcript refresh failed', error));
    }
    return;
  }
  if (type === 'context_changed') {
    if (typeof refreshSessionMetadataAfterCurrent === 'function') refreshSessionMetadataAfterCurrent({refreshAuto: false, refreshActivity: false}).catch(error => console.warn('client-events context refresh failed', error));
    return;
  }
  if (type === 'context_items_ready') {
    if (payload.data) applyContextItemsPayloadFromPush(payload.data, {session: payload.session, preserveScroll: true});
    return;
  }
  if (type === 'activity_summary_ready') {
    if (payload.data) applyActivitySummaryPayloadFromPush(payload.data);
    return;
  }
  if (type === 'event_log_changed') {
    refreshEventLogsFromPush(payload);
    return;
  }
  if (type === 'yoagent_conversation_changed') {
    loadYoagentConversation({force: true, render: yoagentPanelIsActive(), scrollBottom: 'auto'}).catch(error => console.warn('YO!Agent conversation refresh failed', error));
    return;
  }
  if (type === 'yoagent_stream_delta') {
    if (typeof applyYoagentStreamPayload === 'function' && applyYoagentStreamPayload(payload)) {
      renderYoagentPanel({preserveDraft: true, scrollBottom: 'auto'});
    }
    return;
  }
  if (type === 'yoagent_jobs_changed') {
    if (typeof loadYoagentJobs === 'function') {
      loadYoagentJobs({force: true, silent: true, render: yoagentPanelIsActive(), scrollBottom: false}).catch(error => console.warn('YO!Agent jobs refresh failed', error));
    }
    maybeNotifyYoagentJob(payload.notification || {});
    return;
  }
  if (type === 'yoagent_skills_changed') {
    refreshActivitySummary({force: true, render: yoagentPanelIsActive()}).catch(error => console.warn('YO!Agent skills refresh failed', error));
    return;
  }
  if (type === 'chat_messages_changed' || type === 'chat_typing_changed') {
    if (typeof handleChatInvalidation === 'function') {
      handleChatInvalidation(type, payload);
    }
    return;
  }
  if (type === 'session_files_ready') {
    const receipt = typeof apiPendingResponseFromNestedEnvelope === 'function'
      ? apiPendingResponseFromNestedEnvelope({status: payload.status, data: payload.data})
      : null;
    if (receipt && typeof registerApiOperationReceipt === 'function') {
      registerApiOperationReceipt(receipt);
      return;
    }
    if (payload.data && typeof applySessionFilesPayloadFromPush === 'function') {
      applySessionFilesPayloadFromPush(payload.data, payload.request || {}, {completion: payload.completion});
    }
    return;
  }
  if (type === 'files_changed') {
    if (typeof refreshOpenFilesFromPush === 'function') {
      refreshOpenFilesFromPush(payload).catch(error => console.warn('client file push refresh failed', error));
    }
    return;
  }
  if (type === 'file_relocated') {
    applyOpenFileRelocation(payload);
    return;
  }
  if (type === 'fs_changed') {
    if (typeof refreshFileExplorerFromPush === 'function') {
      refreshFileExplorerFromPush(payload).catch(error => console.warn('client fs push refresh failed', error));
    }
    return;
  }
  if (type === 'roots_changed') {
    if (typeof syncServerWatchRoots === 'function') {
      syncServerWatchRoots({
        immediate: true,
        force: true,
        ...clientEventWatchRootsForceOptions('roots-changed', clientEventEnvelopeForceGeneration(envelope)),
      });
    }
    return;
  }
  if (type === 'search_progress') {
    // A per-root crawl-advance signal (path-free {scope_id, generation, revision, coverage}). The
    // open Quick Open palette streams the newly-committed matches by cursor instead of re-querying.
    if (typeof handleFileSearchProgressSignal === 'function') handleFileSearchProgressSignal(payload);
  }
}

const clientPushEventHandlers = Object.freeze(Object.fromEntries(
  clientPushEventTypes.map(type => [type, (payload, envelope, updateRevision) => handleClientPushEventNowByType(type, payload, envelope, updateRevision)])
));

function handleClientPushEventNow(type, payload = {}, envelope = {}, updateRevision = null) {
  const handler = clientPushEventHandlers[type];
  if (handler) handler(payload, envelope, updateRevision);
}

function clientEventDemandDescriptor() {
  const visible = document.visibilityState !== 'hidden';
  const activeItems = visible && typeof activePaneItems === 'function' ? activePaneItems() : [];
  const channels = new Set();
  const operations = Array.from(apiOperationState.pending.keys()).sort();
  const notificationAttention = typeof notificationDeliveryEnabled === 'function' && notificationDeliveryEnabled('system');
  const notificationChat = typeof notificationDeliveryEnabled === 'function'
    && (notificationDeliveryEnabled('inApp') || notificationDeliveryEnabled('system'));
  if (visible) {
    channels.add('core');
    channels.add('status');
    const finderActive = activeItems.includes(fileExplorerItemId);
    const tabberActive = activeItems.includes(tabberItemId);
    const differActive = activeItems.includes(differItemId);
    const fileEditorActive = activeItems.some(item => isFileEditorItem(item));
    // Inactive terminal tabs still render metadata labels; active subviews also show the Info Bar.
    if (paneItems(layoutSlots).some(isTmuxSession)) channels.add('transcripts');
    if ((finderActive && fileExplorerMode === 'tabber') || tabberActive) {
      channels.add('activity');
      channels.add('transcripts');
    }
    if ((finderActive && fileExplorerMode !== 'tabber') || differActive || fileEditorActive || activeItems.includes(shareItemId)) channels.add('files');
    if (activeItems.includes(infoItemId)) {
      channels.add('activity');
      channels.add('transcripts');
    }
    if (activeItems.some(item => isTmuxSession(item) && panelActiveTabName(item) === 'events')) channels.add('events');
    if (activeItems.includes(debugPaneItemId)
        && (typeof jsDebugStatsLivePushEnabled !== 'function' || jsDebugStatsLivePushEnabled())) channels.add('stats');
    if (activeItems.includes(yoagentItemId)) {
      channels.add('activity');
      channels.add('transcripts');
      channels.add('yoagent');
    }
    if (activeItems.includes(chatItemId) || notificationChat) channels.add('chat');
    if (activeItems.some(item => isTmuxSession(item) && typeof transcriptPreviewPaneIsActive === 'function' && transcriptPreviewPaneIsActive(item))) {
      channels.add('transcripts');
    }
  } else if (notificationAttention) {
    channels.add('attention');
    channels.add('chat');
  }
  if (operations.length) channels.add('core');
  return {
    visibility: visible ? 'visible' : 'hidden',
    active_panes: activeItems.slice().sort(),
    active_subtabs: {
      finder: finderActiveMode(),
      yoagent: activeItems.includes(yoagentItemId),
      chat: activeItems.includes(chatItemId),
    },
    channels: Array.from(channels).sort(),
    operations,
    notification_attention: notificationAttention,
  };
}

function finderActiveMode() {
  return itemIsActivePaneTab(fileExplorerItemId) ? normalizeFileExplorerMode(fileExplorerMode) : '';
}

const clientEventDemandItemLimit = 64;
const clientEventDemandItemTextLimit = 128;

function normalizedClientEventDemandItems(value) {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value
    .filter(item => typeof item === 'string')
    .map(item => item.trim().slice(0, clientEventDemandItemTextLimit))
    .filter(Boolean)))
    .sort()
    .slice(0, clientEventDemandItemLimit);
}

function normalizeClientEventDemandDescriptor(descriptor = {}) {
  const source = descriptor && typeof descriptor === 'object' ? descriptor : {};
  return {
    ...source,
    channels: normalizedClientEventDemandItems(source.channels),
    operations: normalizedClientEventDemandItems(source.operations),
  };
}

function clientEventDemandSignature(descriptor) {
  const normalized = normalizeClientEventDemandDescriptor(descriptor);
  // Operation IDs are replay fences, not connection identity. The global client stream receives
  // live operation terminals through its browser client ID; changing accepted work must not replace
  // that stream. A newly opened stream still carries the current IDs so reconnect can replay exact
  // terminals which completed while no subscriber was serving.
  return JSON.stringify({...normalized, operations: []});
}

function clearClientEventDisconnectEpisode(source, options = {}) {
  const episode = clientEventTransportState.disconnectEpisode;
  if (!episode || episode.source !== source) return false;
  if (clientEventTransportState.disconnectTimer) currentClientEventTransportLifecycleScope().release('disconnect-episode', clientEventTransportState.disconnectTimer);
  clientEventTransportState.disconnectTimer = null;
  clientEventTransportState.disconnectEpisode = null;
  if (options.recovered === true && episode.reported === true) {
    recordSseDebugEvent('client_events_recovered', {
      disconnectEpisode: episode.id,
      disconnectedMs: Math.max(0, performance.now() - episode.startedAt),
      recovered: true,
    });
  }
  return true;
}

function scheduleClientEventDisconnectEpisode(source) {
  if (source !== null && clientEventTransportState.source !== source) return false;
  if (source === null && clientEventTransportState.source !== null) return false;
  const active = clientEventTransportState.disconnectEpisode;
  if (active?.source === source) return false;
  const episode = {
    id: clientEventTransportState.nextDisconnectEpisode++,
    source,
    startedAt: performance.now(),
    reported: false,
    authenticationProbeStarted: false,
  };
  clientEventTransportState.disconnectEpisode = episode;
  // EventSource does not expose its HTTP status. One immediate authenticated probe prevents the
  // browser's native reconnect loop from spending the whole grace window repeating a hidden 401.
  if (source !== null) probeClientEventAuthentication(episode);
  const scope = currentClientEventTransportLifecycleScope();
  const timer = setTimeout(() => {
    if (!scope.current() || clientEventTransportState.disconnectTimer !== timer) return;
    scope.relinquish('disconnect-episode', timer);
    clientEventTransportState.disconnectTimer = null;
    if ((source !== null && clientEventTransportState.source !== source)
        || (source === null && clientEventTransportState.source !== null)
        || clientEventTransportState.connected
        || clientEventTransportState.disconnectEpisode !== episode) return;
    episode.reported = true;
    recordSseDebugEvent('client_events_failure', {
      disconnectEpisode: episode.id,
      disconnectedMs: Math.max(clientEventDisconnectGraceMs, performance.now() - episode.startedAt),
      diagnosticFailure: true,
    });
  }, clientEventDisconnectGraceMs);
  clientEventTransportState.disconnectTimer = timer;
  scope.ownTimer('disconnect-episode', timer);
  return true;
}

function probeClientEventAuthentication(episode) {
  if (!episode || episode.authenticationProbeStarted) return false;
  episode.authenticationProbeStarted = true;
  void apiFetchJson('/api/ping?client_event_auth_probe=1', {cache: 'no-store'}).catch(() => {});
  return true;
}

function clearClientEventCandidateEpisode(source) {
  const episode = clientEventTransportState.candidateEpisode;
  if (!episode || (source !== undefined && episode.source !== source)) return false;
  clientEventTransportState.candidateEpisode = null;
  return true;
}

// Abandon a pre-ready CANDIDATE stream and its retry episode without touching the ACTIVE stream.
function abandonClientEventCandidate(source) {
  if (clientEventTransportState.replacementSource !== source) return false;
  clientEventTransportState.replacementSource = null;
  clearClientEventCandidateEpisode(source);
  if (!currentClientEventTransportLifecycleScope().release('candidate-stream', source)) source?.close?.();
  return true;
}

function closeClientEventStream() {
  const source = clientEventTransportState.source;
  clearClientEventDisconnectEpisode(source);
  clientEventTransportState.source = null;
  const replacementSource = clientEventTransportState.replacementSource;
  clientEventTransportState.replacementSource = null;
  clearClientEventCandidateEpisode();
  setClientEventTransportConnected(false);
  if (!currentClientEventTransportLifecycleScope().release('active-stream', source)) source?.close?.();
  if (replacementSource !== source && !currentClientEventTransportLifecycleScope().release('candidate-stream', replacementSource)) replacementSource?.close?.();
}

const clientEventSourceOperationReplayIds = new WeakMap();

function prepareClientEventOperationReplay(operationId) {
  const normalized = String(operationId || '');
  const source = clientEventTransportState.source;
  if (!normalized || !source || clientEventTransportState.connected) return false;
  if (clientEventSourceOperationReplayIds.get(source)?.has(normalized)) return false;
  // There is no serving stream yet: close the stale pre-ready source and any candidate atomically.
  // applyClientEventDemand will immediately open one URL containing every currently pending ID.
  closeClientEventStream();
  return true;
}

function openClientEventStream(descriptor, options = {}) {
  descriptor = normalizeClientEventDemandDescriptor(descriptor);
  if (!descriptor.channels.length) return null;
  if (typeof EventSource === 'undefined') {
    setClientEventTransportConnected(false);
    clientEventTransportState.reconnectPending = true;
    scheduleClientEventDisconnectEpisode(null);
    return null;
  }
  const params = new URLSearchParams({
    channels: descriptor.channels.join(','),
    client_id: String(browserClientId || ''),
  });
  if (descriptor.operations.length) params.set('operations', descriptor.operations.join(','));
  let source;
  try {
    source = new EventSource(`/api/client-events?${params.toString()}`);
  } catch (_error) {
    setClientEventTransportConnected(false);
    clientEventTransportState.reconnectPending = true;
    if (typeof recordJsDebugClientEventsConnectionState === 'function') recordJsDebugClientEventsConnectionState(false);
    scheduleClientEventDisconnectEpisode(null);
    return null;
  }
  clientEventSourceOperationReplayIds.set(source, new Set(descriptor.operations));
  if (clientEventTransportState.disconnectEpisode?.source === null) {
    clientEventTransportState.disconnectEpisode.source = source;
  }
  const replacing = options.replace === true && clientEventTransportState.source !== null;
  if (replacing) {
    const priorReplacement = clientEventTransportState.replacementSource;
    clientEventTransportState.replacementSource = source;
    // One bounded retry episode per candidate: opening a new candidate (whether the first for this
    // demand or a corrected one for changed demand) starts a fresh episode.
    clientEventTransportState.candidateEpisode = {
      source,
      demandSignature: String(options.demandSignature || ''),
      attempts: 0,
      startedAt: performance.now(),
      authenticationProbeStarted: false,
    };
    if (!currentClientEventTransportLifecycleScope().release('candidate-stream', priorReplacement)) priorReplacement?.close?.();
    currentClientEventTransportLifecycleScope().ownStream('candidate-stream', source);
  } else {
    clientEventTransportState.source = source;
    currentClientEventTransportLifecycleScope().ownStream('active-stream', source);
  }
  const channels = new Set(descriptor.channels);
  source.addEventListener('ready', event => {
    if (clientEventTransportState.replacementSource === source) {
      const demandedSignature = String(options.demandSignature || '');
      if (demandedSignature && demandedSignature !== clientEventDemandSignature(clientEventDemandDescriptor())) {
        clientEventTransportState.replacementSource = null;
        clearClientEventCandidateEpisode(source);
        source.close();
        syncClientEventDemand({immediate: true});
        return;
      }
      const previousSource = clientEventTransportState.source;
      clientEventTransportState.source = source;
      clientEventTransportState.replacementSource = null;
      // The candidate is now the ACTIVE stream; its bounded retry episode is over.
      clearClientEventCandidateEpisode(source);
      currentClientEventTransportLifecycleScope().relinquish('candidate-stream', source);
      currentClientEventTransportLifecycleScope().ownStream('active-stream', source);
    } else if (clientEventTransportState.source !== source) {
      return;
    }
    const isRecoveryReady = clientEventTransportState.reconnectPending;
    const recoveryEpisodeId = isRecoveryReady && clientEventTransportState.disconnectEpisode?.source === source
      ? clientEventTransportState.disconnectEpisode.id
      : 0;
    clearClientEventDisconnectEpisode(source, {recovered: true});
    clientEventTransportState.reconnectPending = false;
    setClientEventTransportConnected(true);
    if (typeof recordJsDebugClientEventsConnectionState === 'function') recordJsDebugClientEventsConnectionState(true);
    const envelope = clientEventEnvelope(event);
    const readyEpoch = String(envelope.epoch || '');
    const watchRootsForceOptions = clientEventWatchRootsForceOptions(
      'client-events-ready',
      clientEventReadyWatchRootsGeneration(envelope, recoveryEpisodeId),
    );
    // Older servers did not include an epoch/revision summary. Treat that compatibility frame
    // as an unknown reconnect and conservatively repair current demand rather than assuming it
    // is the same generation with zero gaps.
    const freshEpoch = !readyEpoch || clientEventTransportState.resourceEpoch !== readyEpoch;
    applyClientEventReadyEnvelope(envelope);
    recordSseDebugEvent('ready', envelope, event);
    if (isRecoveryReady && channels.has('files') && typeof drainFileExplorerFsBatchWithoutPush === 'function') {
      void drainFileExplorerFsBatchWithoutPush();
    }
    if (isRecoveryReady) retryNetworkFailedOpenFileWork({reconnected: true});
    // No server event carries the tmux signal inventory. The first stream that demands status in
    // each server generation reads it; an earlier stream without status demand (for example one
    // opened before the page was visible) did not, and the same-epoch ready below repairs nothing.
    if (channels.has('status') && tmuxSignalsSnapshotRefresh.epoch !== clientEventTransportState.resourceEpoch) {
      refreshTmuxSignalsSnapshot().catch(error => console.warn('client-events ready tmux signal refresh failed', error));
    }
    if (freshEpoch) {
      const readyResources = Object.keys(envelope.resource_revisions || {});
      repairClientEventResources(readyResources, envelope, watchRootsForceOptions);
      const unrepairedChannels = new Set(channels);
      for (const channel of clientEventRepairChannels(readyResources)) unrepairedChannels.delete(channel);
      repairClientEventReadyChannels(unrepairedChannels, watchRootsForceOptions);
    } else {
      const gapResources = clientEventReadyGapResources(envelope);
      repairReadyEventLogRevisions(gapResources, envelope);
      repairClientEventResources(
        gapResources.filter(resource => !/^event_log_changed/.test(resource)),
        envelope,
        watchRootsForceOptions,
      );
    }
  });
  source.addEventListener('ping', event => {
    if (clientEventTransportState.source !== source) return;
    setClientEventTransportConnected(true);
    retryNetworkFailedOpenFileWork();
    retryPendingOperationTerminalRepairs();
    if (typeof recordJsDebugClientEventsConnectionState === 'function') recordJsDebugClientEventsConnectionState(true);
    recordSseDebugEvent('ping', clientEventEnvelope(event), event);
  });
  source.onerror = () => {
    if (clientEventTransportState.replacementSource === source) {
      // A CANDIDATE that errors before it is ever ready must not be silently retried forever while the
      // ACTIVE stream keeps claiming to serve demand it no longer covers. Bound the retry episode: the
      // browser EventSource auto-reconnects the same URL, so tolerate a few transient errors, then
      // abandon the candidate and re-drive demand so a fresh stream + HTTP resync repair current state.
      const episode = clientEventTransportState.candidateEpisode;
      if (!episode || episode.source !== source) return;
      probeClientEventAuthentication(episode);
      episode.attempts += 1;
      if (episode.attempts < clientEventCandidateRetryLimit) return;
      abandonClientEventCandidate(source);
      // The active stream does not serve the new demand: demote it so consumers fall back to HTTP
      // instead of trusting a stream that covers only the old channel set.
      setClientEventTransportConnected(false);
      clientEventTransportState.reconnectPending = true;
      if (typeof recordJsDebugClientEventsConnectionState === 'function') recordJsDebugClientEventsConnectionState(false);
      recordSseDebugEvent('client_events_candidate_failed', {
        attempts: episode.attempts,
        demandSignature: episode.demandSignature,
        diagnosticFailure: true,
      });
      // Force demand to be re-driven (the signature was already advanced when this candidate opened),
      // opening one corrected candidate, and schedule an HTTP resync so no channel is left stranded.
      clientEventTransportState.demandSignature = '';
      scheduleReconnectResync('candidate-failed');
      syncClientEventDemand({immediate: true});
      return;
    }
    if (clientEventTransportState.source !== source) return;
    setClientEventTransportConnected(false);
    clientEventTransportState.reconnectPending = true;
    if (typeof recordJsDebugClientEventsConnectionState === 'function') recordJsDebugClientEventsConnectionState(false);
    scheduleClientEventDisconnectEpisode(source);
    if (channels.has('files') && typeof drainFileExplorerFsBatchWithoutPush === 'function') {
      void drainFileExplorerFsBatchWithoutPush();
    }
  };
  for (const type of Object.keys(clientPushEventHandlers)) {
    source.addEventListener(type, event => {
      if (clientEventTransportState.source !== source) return;
      setClientEventTransportConnected(true);
      if (typeof recordJsDebugClientEventsConnectionState === 'function') recordJsDebugClientEventsConnectionState(true);
      const envelope = clientEventEnvelope(event);
      recordSseDebugEvent(type, envelope, event);
      handleClientPushEvent(type, clientEventPayloadFromEnvelope(envelope), envelope);
    });
  }
  return source;
}

function applyClientEventDemand(timer = clientEventTransportState.demandTimer, scope = currentClientEventTransportLifecycleScope()) {
  if (timer !== null && (!scope.current() || clientEventTransportState.demandTimer !== timer)) return false;
  scope.release('demand', timer);
  clientEventTransportState.demandTimer = null;
  if (!clientEventTransportState.enabled) return false;
  const descriptor = clientEventDemandDescriptor();
  const signature = clientEventDemandSignature(descriptor);
  const sameDemand = signature === clientEventTransportState.demandSignature;
  clientEventTransportState.demand = descriptor;
  if (sameDemand && clientEventTransportState.source) {
    retryPendingOperationTerminalRepairs();
    return false;
  }
  clientEventTransportState.demandSignature = signature;
  if (!descriptor.channels.length) {
    if (!sameDemand) closeClientEventStream();
    if (typeof recordJsDebugClientEventsConnectionState === 'function') recordJsDebugClientEventsConnectionState(false);
    return true;
  }
  openClientEventStream(descriptor, {replace: !sameDemand, demandSignature: signature});
  return true;
}

function syncClientEventDemand(options = {}) {
  if (!clientEventTransportState.enabled) return false;
  if (clientEventTransportState.demandTimer) currentClientEventTransportLifecycleScope().release('demand', clientEventTransportState.demandTimer);
  if (options.immediate === true) return applyClientEventDemand(null, currentClientEventTransportLifecycleScope());
  const scope = currentClientEventTransportLifecycleScope();
  const timer = setTimeout(() => applyClientEventDemand(timer, scope), clientEventDemandDebounceMs);
  clientEventTransportState.demandTimer = timer;
  scope.ownTimer('demand', timer);
  return true;
}

function installClientEventStream() {
  clientEventTransportState.enabled = true;
  return syncClientEventDemand({immediate: true});
}

function disposeClientEventTransportLifecycle(reason = 'disposed') {
  for (const record of apiOperationState.records.values()) {
    if (record.phase === 'accepted' && record.source) apiOperationState.repairs.add(record.id);
  }
  while (apiOperationState.repairs.size > apiOperationReplayLimit) {
    apiOperationState.repairs.delete(apiOperationState.repairs.values().next().value);
  }
  clientEventTransportLifecycleScope?.dispose(reason);
  clientEventTransportState.source = null;
  clientEventTransportState.replacementSource = null;
  setClientEventTransportConnected(false);
  clientEventTransportState.disconnectTimer = null;
  clientEventTransportState.disconnectEpisode = null;
  clientEventTransportState.candidateEpisode = null;
  clientEventTransportState.demandTimer = null;
  clientEventTransportState.frame = 0;
  clientEventTransportState.resyncTimer = null;
  for (const record of apiOperationState.records.values()) {
    if (record.source) record.source = null;
  }
}

registerTerminalAuthenticationRetirement('long-lived-browser-transports', () => {
  jsDebugCurrentStatsClientState.startPromise = null;
  clientEventTransportState.enabled = false;
  const reloadSource = devAutoReloadSource;
  devAutoReloadSource = null;
  const cleanup = createLifecycleScope();
  for (const retire of [
    () => clearRuntimeInterval('latency'),
    () => clearRuntimeInterval('debug-stats'),
    () => jsDebugCurrentStatsClientState.client?.stop?.(),
    () => disposeClientEventTransportLifecycle('authentication_required'),
    () => stopAllTmuxSessionStreamScopes(summaryLifecycleScopes, 'authentication_required'),
    () => stopAllTmuxSessionStreamScopes(transcriptLifecycleScopes, 'authentication_required'),
    () => reloadSource?.close?.(),
  ].reverse()) cleanup.replace(retire, retire, dispose => dispose());
  cleanup.dispose('authentication_required');
});

if (typeof window !== 'undefined' && window?.addEventListener) {
  window.addEventListener('pagehide', () => disposeClientEventTransportLifecycle('pagehide'));
  window.addEventListener('pageshow', event => {
    if (event?.persisted === true && clientEventTransportState.enabled) syncClientEventDemand({immediate: true});
  });
}

registerTerminalRuntimeFacade('client-events', {
  disposeClientEventTransportLifecycle,
  handleClientPushEvent,
  installClientEventStream,
  queueClientPushEvent,
  syncClientEventDemand,
});
