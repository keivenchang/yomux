// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Debug stats projection, rendering, panels, and graph interaction.

// `stats_sample` arrives on the shared client-events EventSource.  Its record
// is the durable one-second owner delta, so the visible graph advances without
// waiting for the 30-second history-backfill poll.  Polling remains the
// range/zoom and reconnect fallback, not the live-tail transport.
function debugDisplayProductLabel(value) {
  return String(value ?? '').replace(/yolomux/gi, 'yomux');
}

function applyJsDebugStatsSamplePush(payload = {}) {
  // Protocol-v2 snapshots/deltas are the sole exact-mode owner. The legacy
  // shared stats_sample event carries a different bucket dialect and must not
  // race the exact stream or repopulate a just-switched Resolution.
  if (jsDebugGraphExactResolutionEnabled) return false;
  if (!payload || typeof payload !== 'object') return false;
  const sample = payload.sample && typeof payload.sample === 'object' ? payload.sample : {};
  const record = payload.record && typeof payload.record === 'object' ? payload.record : null;
  if (!record) return false;
  const sequence = Number(payload.sequence);
  const cursor = Number.isFinite(sequence) ? sequence : Number(record.sequence || 0);
  recordJsDebugStatsSample({
    ...sample,
    history: {sequence: cursor, latest_sequence: cursor, records: [record]},
  }, {advanceHistoryCursor: true});
  return true;
}

function clearJsDebugGraphData() {
  jsDebugGraphBuckets.clear();
  jsDebugGraphPendingServerBuckets.clear();
  jsDebugCurrentCostReport = null;
  // Invalidate any in-flight silent prefetch so its late response cannot repopulate
  // the cache we just cleared (kept the reload-idempotency of the rendered history).
  jsDebugHistoryPrefetchState.generation += 1;
}

function debugGraphBucketForServerRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const startSeconds = Number(record.start);
  const durationSeconds = Number(record.duration);
  if (!Number.isFinite(startSeconds) || !Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;
  const durationMs = Math.max(jsDebugGraphRawBucketMs, durationSeconds * 1000);
  const startMs = Math.floor(startSeconds * 1000);
  return debugGraphBucket(jsDebugGraphBuckets, startMs, durationMs);
}

function debugGraphApplyServerRecord(record) {
  const bucket = debugGraphBucketForServerRecord(record);
  if (!bucket) return;
  bucket.apiCount = Math.max(bucket.apiCount, Number(record.api_count || 0));
  bucket.sseCount = Math.max(bucket.sseCount, Number(record.sse_count || 0));
  bucket.latencyTotalMs = Math.max(bucket.latencyTotalMs, Number(record.latency_total_ms || 0));
  bucket.apiDurationTotalMs = Math.max(bucket.apiDurationTotalMs, Number(record.api_duration_total_ms || 0));
  bucket.apiDurationCount = Math.max(bucket.apiDurationCount, Number(record.api_duration_count || 0));
  bucket.sseAgeTotalMs = Math.max(bucket.sseAgeTotalMs, Number(record.sse_age_total_ms || 0));
  bucket.sseAgeCount = Math.max(bucket.sseAgeCount, Number(record.sse_age_count || 0));
  bucket.latencyCount = Math.max(bucket.latencyCount, Number(record.latency_count || 0));
  bucket.bandwidthBytes = Math.max(bucket.bandwidthBytes, Number(record.bandwidth_bytes || 0));
  bucket.heartbeatCount = Math.max(bucket.heartbeatCount, Number(record.heartbeat_count || 0));
  bucket.disconnectedMs = Math.max(bucket.disconnectedMs, Number(record.disconnected_ms || 0));
  debugGraphApplyServerClients(bucket, record.clients);
  debugGraphApplyServerProcesses(bucket, record.servers);
  bucket.cpuTotalPercent = Math.max(bucket.cpuTotalPercent, Number(record.cpu_total_percent || 0));
  bucket.cpuCount = Math.max(bucket.cpuCount, Number(record.cpu_count || 0));
  bucket.systemCpuTotalPercent = Math.max(bucket.systemCpuTotalPercent, Number(record.system_cpu_total_percent || 0));
  bucket.systemCpuCount = Math.max(bucket.systemCpuCount, Number(record.system_cpu_count || 0));
  debugGraphApplyHostMetrics(bucket, record.host_metrics);
  debugGraphApplyServerAgentStatus(bucket, record);
  bucket.tokensPerAgentTotal = Math.max(bucket.tokensPerAgentTotal, Number(record.tokens_per_agent_total || 0));
  bucket.agentTokenSamples = Math.max(bucket.agentTokenSamples, Number(record.agent_token_samples || 0));
  debugGraphApplyServerAgentTokenRates(bucket, record.agent_token_rates);
  if (record.cost_report) jsDebugCurrentCostReport = record.cost_report;
}

// Runtime-owner occupancy is mutable telemetry for the current one-second bucket. It is not
// written to the durable stats database. Keep each accepted SSE sample in the same bounded client
// graph cache as durable records so the Daemons/System chart has real history instead of one
// marker repeatedly replaced in the newest server bucket.
function applyJsDebugCurrentRuntimeLoad(load = {}) {
  if (!load || typeof load !== 'object' || Array.isArray(load)) return false;
  const bucket = debugGraphBucketForTime(Date.now());
  if (!bucket) return false;
  const records = {};
  for (const [key, value] of Object.entries(load)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const percent = Number(value.load_percent);
    if (!Number.isFinite(percent) || percent < 0) continue;
    const source = `runtime:${key}`;
    records[source] = {
      label: debugGraphServiceLoadLabel(source),
      cpu_total_percent: percent,
      cpu_samples: 1,
      cpu_min_percent: percent,
      cpu_max_percent: percent,
    };
  }
  if (!Object.keys(records).length) return false;
  debugGraphApplyHostMetrics(bucket, {service_load: records}, {runtimeSse: true});
  refreshDebugGraphSurfaces();
  return true;
}

function debugGraphDeleteServerRecord(startSeconds, durationSeconds) {
  const startMs = Number(startSeconds) * 1000;
  const durationMs = Math.max(jsDebugGraphRawBucketMs, Number(durationSeconds) * 1000);
  if (!Number.isFinite(startMs) || !Number.isFinite(durationMs) || durationMs <= 0) return false;
  return jsDebugGraphBuckets.delete(`${startMs}:${durationMs}`);
}

// Cost values are forwarded from the exact server generation and formatted only at render time.
function debugGraphCostInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function debugGraphCostOptionalInteger(value) {
  return value === null || value === undefined ? null : debugGraphCostInteger(value);
}

function debugGraphCostRows(value) {
  return Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];
}

let jsDebugCurrentCostReport = null;

function debugGraphApplyHostMetricProcesses(target, source, valueKey = 'totalPercent') {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return;
  for (const [key, record] of Object.entries(source)) {
    if (!record || typeof record !== 'object') continue;
    const total = Number(valueKey === 'totalBytes' ? record.total_bytes : record.total_percent || 0);
    const samples = Number(record.samples || 0);
    if (!Number.isFinite(total) || !Number.isFinite(samples) || samples <= 0) continue;
    const item = target.get(key) || {label: String(record.label || key), [valueKey]: 0, samples: 0};
    item.label = String(record.label || item.label || key);
    item[valueKey] = Math.max(item[valueKey], Math.max(0, total));
    item.samples = Math.max(item.samples, Math.max(0, samples));
    target.set(key, item);
  }
}

function debugGraphApplyHostMetrics(bucket, source, {runtimeSse = false} = {}) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return;
  const target = bucket.hostMetrics || (bucket.hostMetrics = debugGraphNewHostMetrics());
  target.systemMemoryUsedTotalBytes = Math.max(target.systemMemoryUsedTotalBytes, Number(source.system_memory_used_total_bytes || 0));
  target.systemMemoryCapacityTotalBytes = Math.max(target.systemMemoryCapacityTotalBytes, Number(source.system_memory_capacity_total_bytes || 0));
  target.systemMemoryCount = Math.max(target.systemMemoryCount, Number(source.system_memory_count || 0));
  target.processCensusIncompleteCpu ||= source.process_census_incomplete_cpu === true;
  target.processCensusIncompleteMemory ||= source.process_census_incomplete_memory === true;
  const macMemoryFields = {
    macPhysicalMemoryTotalBytes: 'mac_physical_memory_total_bytes', macMemoryUsedTotalBytes: 'mac_memory_used_total_bytes',
    macCachedFilesTotalBytes: 'mac_cached_files_total_bytes', macSwapUsedTotalBytes: 'mac_swap_used_total_bytes',
    macAppMemoryTotalBytes: 'mac_app_memory_total_bytes', macWiredMemoryTotalBytes: 'mac_wired_memory_total_bytes',
    macCompressedMemoryTotalBytes: 'mac_compressed_memory_total_bytes', macMemoryPressureTotalPercent: 'mac_pressure_total_percent',
    macMemoryPressureLevel: 'mac_pressure_level',
  };
  let macMemoryDetailSeen = false;
  for (const [targetKey, sourceKey] of Object.entries(macMemoryFields)) {
    const value = Number(source[sourceKey]);
    if (!Number.isFinite(value)) continue;
    target[targetKey] = Number.isFinite(Number(target[targetKey])) ? Math.max(target[targetKey], value) : value;
    macMemoryDetailSeen = true;
  }
  if (macMemoryDetailSeen) target.macMemoryDetailCount = Math.max(target.macMemoryDetailCount, Number(source.mac_memory_count || 1));
  if (source.cpu_label) target.cpuLabel = String(source.cpu_label);
  if (source.system_memory_label) target.systemMemoryLabel = String(source.system_memory_label);
  debugGraphApplyHostMetricProcesses(target.cpuProcesses, source.cpu_processes);
  debugGraphApplyHostMetricProcesses(target.memoryProcesses, source.memory_processes, 'totalBytes');
  debugGraphApplyHostMetricProcesses(target.gpuUtilProcesses, source.gpu_util_processes);
  debugGraphApplyHostMetricProcesses(target.gpuMemoryProcesses, source.gpu_memory_processes, 'totalBytes');
  if (source.service_load && typeof source.service_load === 'object' && !Array.isArray(source.service_load)) {
    for (const [key, record] of Object.entries(source.service_load)) {
      if (!record || typeof record !== 'object') continue;
      const item = target.serviceLoad.get(key) || debugGraphNewServiceLoadItem(record.label || key);
      item.label = String(record.label || item.label || key);
      for (const prefix of ['cpu', 'rss']) {
        const unit = prefix === 'cpu' ? 'Percent' : 'Bytes';
        const sourceUnit = prefix === 'cpu' ? 'percent' : 'bytes';
        const samplesKey = `${prefix}Samples`;
        const sourceSamples = Math.max(0, Number(record[`${prefix}_samples`] || 0));
        if (sourceSamples < Number(item[samplesKey] || 0) && !(runtimeSse && prefix === 'cpu')) continue;
        item[`${prefix}Total${unit}`] = Math.max(0, Number(record[`${prefix}_total_${sourceUnit}`] || 0));
        item[samplesKey] = sourceSamples;
        item[`${prefix}Min${unit}`] = Math.max(0, Number(record[`${prefix}_min_${sourceUnit}`] || 0));
        item[`${prefix}Max${unit}`] = Math.max(0, Number(record[`${prefix}_max_${sourceUnit}`] || 0));
        if (prefix === 'cpu') {
          item.cpuRangeAvailable = record.cpu_min_percent !== null && record.cpu_min_percent !== undefined
            && record.cpu_max_percent !== null && record.cpu_max_percent !== undefined
            && Number.isFinite(Number(record.cpu_min_percent)) && Number.isFinite(Number(record.cpu_max_percent));
        }
      }
      target.serviceLoad.set(key, item);
    }
  }
  for (const [key, record] of Object.entries(source.gpu_devices && typeof source.gpu_devices === 'object' && !Array.isArray(source.gpu_devices) ? source.gpu_devices : {})) {
    if (!record || typeof record !== 'object') continue;
    const samples = Number(record.samples || 0);
    if (!Number.isFinite(samples) || samples <= 0) continue;
    const item = target.gpuDevices.get(key) || {label: String(record.label || key), utilTotalPercent: 0, memoryUsedTotalBytes: 0, memoryCapacityTotalBytes: 0, samples: 0};
    item.label = String(record.label || item.label || key);
    item.utilTotalPercent = Math.max(item.utilTotalPercent, Math.max(0, Number(record.util_total_percent || 0)));
    item.memoryUsedTotalBytes = Math.max(item.memoryUsedTotalBytes, Math.max(0, Number(record.memory_used_total_bytes || 0)));
    item.memoryCapacityTotalBytes = Math.max(item.memoryCapacityTotalBytes, Math.max(0, Number(record.memory_capacity_total_bytes || 0)));
    item.samples = Math.max(item.samples, Math.max(0, samples));
    target.gpuDevices.set(key, item);
  }
  if (source.disk_mounts && typeof source.disk_mounts === 'object' && !Array.isArray(source.disk_mounts)) {
    for (const [key, record] of Object.entries(source.disk_mounts)) {
      if (!record || typeof record !== 'object') continue;
      const samples = Number(record.samples || 0);
      const usedPercent = Number(record.used_percent);
      const inventory = record.inventory === true;
      if (!Number.isFinite(samples) || samples < 0 || (!inventory && samples <= 0) || (samples > 0 && (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent / samples > 100))) continue;
      const item = target.diskMounts.get(key) || debugGraphNewDiskMountItem(record.label || key);
      item.label = String(record.label || item.label || key);
      item.inventory = item.inventory || inventory;
      if (samples > 0) item.usedPercent = Math.max(item.usedPercent, usedPercent);
      item.samples = Math.max(item.samples, samples);
      target.diskMounts.set(key, item);
    }
  }
}

function debugGraphAgentStatusSnapshot(record) {
  const askAgentTotal = Number(record?.ask_agent_total);
  const runAgentTotal = Number(record?.run_agent_total);
  const transitionAgentTotal = Number(record?.transition_agent_total);
  const idleAgentTotal = Number(record?.idle_agent_total);
  const hasSplitAgentTotals = [askAgentTotal, runAgentTotal, transitionAgentTotal, idleAgentTotal].some(Number.isFinite);
  if (!hasSplitAgentTotals && !Number.isFinite(Number(record?.active_agent_total)) && !Number.isFinite(Number(record?.inactive_agent_total))) return null;
  const ask = hasSplitAgentTotals ? Math.max(0, askAgentTotal || 0) : 0;
  const run = hasSplitAgentTotals ? Math.max(0, runAgentTotal || 0) : Math.max(0, Number(record.active_agent_total || 0));
  const idle = hasSplitAgentTotals && Number.isFinite(idleAgentTotal)
    ? Math.max(0, idleAgentTotal)
    : Math.max(0, Number(record.inactive_agent_total || 0));
  const transition = hasSplitAgentTotals
    ? Math.max(0, (transitionAgentTotal || 0) - (Number.isFinite(idleAgentTotal) ? 0 : idle))
    : 0;
  return {
    askAgentTotal: ask,
    runAgentTotal: run,
    transitionAgentTotal: transition,
    idleAgentTotal: idle,
    activeAgentTotal: ask + run + transition,
    inactiveAgentTotal: idle,
    agentActivitySamples: Math.max(0, Number(record.agent_activity_samples || 0)),
  };
}

function debugGraphApplyServerAgentStatus(bucket, record) {
  const snapshot = debugGraphAgentStatusSnapshot(record);
  if (!snapshot) return;
  const sequence = Number(record.sequence);
  if (Number.isFinite(sequence)) {
    if (sequence < Number(bucket.agentStatusSequence ?? -1)) return;
    bucket.agentStatusSequence = sequence;
  } else if (snapshot.agentActivitySamples < Number(bucket.agentActivitySamples || 0)) {
    return;
  }
  Object.assign(bucket, snapshot);
}

function debugGraphApplyServerProcesses(bucket, servers) {
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return;
  if (!(bucket.servers instanceof Map)) bucket.servers = new Map();
  for (const [processId, record] of Object.entries(servers)) {
    const cleanProcessId = String(processId || '').trim();
    if (!cleanProcessId || !record || typeof record !== 'object') continue;
    const process = bucket.servers.get(cleanProcessId) || {label: cleanProcessId, cpuTotalPercent: 0, cpuCount: 0};
    process.label = String(record.label || process.label || cleanProcessId);
    process.cpuTotalPercent = Math.max(process.cpuTotalPercent, Number(record.cpu_total_percent || 0));
    process.cpuCount = Math.max(process.cpuCount, Number(record.cpu_count || 0));
    bucket.servers.set(cleanProcessId, process);
  }
}

function debugGraphApplyServerClients(bucket, clients) {
  if (!clients || typeof clients !== 'object' || Array.isArray(clients)) return;
  if (!(bucket.clients instanceof Map)) bucket.clients = new Map();
  for (const [clientId, record] of Object.entries(clients)) {
    const cleanClientId = String(clientId || '').trim();
    if (!cleanClientId || !record || typeof record !== 'object') continue;
    const client = bucket.clients.get(cleanClientId) || debugGraphNewClientBucket();
    client.apiCount = Math.max(client.apiCount, Number(record.api_count || 0));
    client.sseCount = Math.max(client.sseCount, Number(record.sse_count || 0));
    client.latencyTotalMs = Math.max(client.latencyTotalMs, Number(record.latency_total_ms || 0));
    client.apiDurationTotalMs = Math.max(client.apiDurationTotalMs, Number(record.api_duration_total_ms || 0));
    client.apiDurationCount = Math.max(client.apiDurationCount, Number(record.api_duration_count || 0));
    client.sseAgeTotalMs = Math.max(client.sseAgeTotalMs, Number(record.sse_age_total_ms || 0));
    client.sseAgeCount = Math.max(client.sseAgeCount, Number(record.sse_age_count || 0));
    client.latencyCount = Math.max(client.latencyCount, Number(record.latency_count || 0));
    client.bandwidthBytes = Math.max(client.bandwidthBytes, Number(record.bandwidth_bytes || 0));
    client.heartbeatCount = Math.max(client.heartbeatCount, Number(record.heartbeat_count || 0));
    client.disconnectedMs = Math.max(client.disconnectedMs, Number(record.disconnected_ms || 0));
    bucket.clients.set(cleanClientId, client);
  }
}

function debugGraphApplyServerAgentTokenRates(bucket, rates) {
  const items = Array.isArray(rates) ? rates : [];
  if (!items.length) return;
  if (!(bucket.agentTokenRates instanceof Map)) bucket.agentTokenRates = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const key = String(item.key || '').trim();
    if (!key) continue;
    const total = Number(item.total ?? item.rate ?? item.value);
    const samples = Number(item.samples || 0);
    const tokens = Number(item.tokens || 0);
    const seconds = Number(item.seconds || 0);
    if (!Number.isFinite(total) && !Number.isFinite(samples) && !Number.isFinite(tokens)) continue;
    const label = String(item.label || key).trim() || key;
    const existing = bucket.agentTokenRates.get(key) || {label, total: 0, samples: 0, tokens: 0, seconds: 0, modelRates: new Map()};
    existing.label = label;
    if (Number.isFinite(total)) existing.total = Math.max(Number(existing.total || 0), Math.max(0, total));
    if (Number.isFinite(samples)) existing.samples = Math.max(Number(existing.samples || 0), Math.max(0, samples));
    if (Number.isFinite(tokens)) existing.tokens = Math.max(Number(existing.tokens || 0), Math.max(0, tokens));
    if (Number.isFinite(seconds)) existing.seconds = Math.max(Number(existing.seconds || 0), Math.max(0, seconds));
    const billable = item.billable_tokens && typeof item.billable_tokens === 'object' ? item.billable_tokens : {};
    const billableSamples = item.billable_samples && typeof item.billable_samples === 'object' ? item.billable_samples : {};
    existing.billableAvailable = existing.billableAvailable === true || item.billable_available === true;
    if (!existing.billableTokens || typeof existing.billableTokens !== 'object') {
      existing.billableTokens = {input: 0, cacheRead: 0, cacheWrite: 0, all: 0};
    }
    if (!existing.billableSamples || typeof existing.billableSamples !== 'object') {
      existing.billableSamples = {input: 0, cacheRead: 0, cacheWrite: 0, all: 0};
    }
    existing.billableTokens.input = Math.max(Number(existing.billableTokens.input || 0), Math.max(0, Number(billable.input) || 0));
    existing.billableTokens.cacheRead = Math.max(Number(existing.billableTokens.cacheRead || 0), Math.max(0, Number(billable.cache_read) || 0));
    existing.billableTokens.cacheWrite = Math.max(Number(existing.billableTokens.cacheWrite || 0), Math.max(0, Number(billable.cache_write) || 0));
    existing.billableTokens.all = Math.max(Number(existing.billableTokens.all || 0), Math.max(0, Number(billable.all) || 0));
    existing.billableSamples.input = Math.max(Number(existing.billableSamples.input || 0), Math.max(0, Number(billableSamples.input) || 0));
    existing.billableSamples.cacheRead = Math.max(Number(existing.billableSamples.cacheRead || 0), Math.max(0, Number(billableSamples.cache_read) || 0));
    existing.billableSamples.cacheWrite = Math.max(Number(existing.billableSamples.cacheWrite || 0), Math.max(0, Number(billableSamples.cache_write) || 0));
    existing.billableSamples.all = Math.max(Number(existing.billableSamples.all || 0), Math.max(0, Number(billableSamples.all) || 0));
    if (!(existing.modelRates instanceof Map)) existing.modelRates = new Map();
    const modelRates = item.model_rates && typeof item.model_rates === 'object' && !Array.isArray(item.model_rates)
      ? Object.entries(item.model_rates)
      : [];
    for (const [rawModel, rawRate] of modelRates) {
      if (!rawRate || typeof rawRate !== 'object') continue;
      const model = String(rawModel || 'unknown').trim() || 'unknown';
      const current = existing.modelRates.get(model) || {total: 0, samples: 0, tokens: 0, seconds: 0};
      const modelTotal = Number(rawRate.total ?? rawRate.rate ?? rawRate.value);
      const modelSamples = Number(rawRate.samples || 0);
      const modelTokens = Number(rawRate.tokens || 0);
      const modelSeconds = Number(rawRate.seconds || 0);
      if (Number.isFinite(modelTotal)) current.total = Math.max(Number(current.total || 0), Math.max(0, modelTotal));
      if (Number.isFinite(modelSamples)) current.samples = Math.max(Number(current.samples || 0), Math.max(0, modelSamples));
      if (Number.isFinite(modelTokens)) current.tokens = Math.max(Number(current.tokens || 0), Math.max(0, modelTokens));
      if (Number.isFinite(modelSeconds)) current.seconds = Math.max(Number(current.seconds || 0), Math.max(0, modelSeconds));
      existing.modelRates.set(model, current);
    }
    bucket.agentTokenRates.set(key, existing);
}
}

function debugGraphRemoveCoarserServerBuckets(startSeconds, endSeconds, resolutionSeconds) {
  const startMs = Number(startSeconds) * 1000;
  const endMs = Number(endSeconds) * 1000;
  const resolutionMs = Number(resolutionSeconds) * 1000;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs || !Number.isFinite(resolutionMs) || resolutionMs <= 0) return 0;
  let removed = 0;
  for (const [key, bucket] of jsDebugGraphBuckets.entries()) {
    const bucketStart = Number(bucket?.startMs);
    const bucketDuration = Math.max(jsDebugGraphRawBucketMs, Number(bucket?.durationMs) || jsDebugGraphRawBucketMs);
    const bucketEnd = bucketStart + bucketDuration;
    // Remove EVERY coarser bucket that intersects the authoritative finer interval, not
    // only those fully contained. A coarse boundary bucket that merely straddles the
    // interval edge otherwise survives, claims an aggregate prefix around a real no-data
    // gap, and forces the whole view back to its coarse duration. Its portion outside the
    // domain is re-provided by the shared wide-range/prefetch cache; a straddling partial
    // aggregate must never be retained inside a finer-covered domain.
    if (bucketDuration <= resolutionMs || bucketEnd <= startMs || bucketStart >= endMs) continue;
    jsDebugGraphBuckets.delete(key);
    removed += 1;
  }
  return removed;
}

function debugGraphApplyServerHistory(history = {}, {advanceLiveCursor = true, replaceCoverage = null} = {}) {
  if (!history || typeof history !== 'object') return;
  if (replaceCoverage) {
    const replacements = Array.isArray(replaceCoverage) ? replaceCoverage : [replaceCoverage];
    for (const interval of replacements) {
      debugGraphRemoveCoarserServerBuckets(
        interval.start ?? interval.start_seconds ?? interval.covered_start,
        interval.end ?? interval.end_seconds ?? interval.covered_end,
        interval.resolution_seconds ?? interval.resolution,
      );
    }
  }
  // Compact local fine buckets before applying an authoritative server coarse bucket. Applying
  // first would merge the same measurements a second time at the 1h/2h tier boundaries.
  compactJsDebugGraphBuckets();
  const sequence = Number(history.latest_sequence ?? history.sequence);
  if (advanceLiveCursor && Number.isFinite(sequence)) jsDebugStatsServerSequence = Math.max(0, sequence);
  debugGraphApplyUsageAtomBackfill(history.usage_atom_backfill);
  const records = Array.isArray(history.records) ? history.records : [];
  records.forEach(debugGraphApplyServerRecord);
  compactJsDebugGraphBuckets();
}

function debugGraphApplyUsageAtomBackfill(backfill) {
  if (!backfill || typeof backfill !== 'object' || Array.isArray(backfill)) {
    jsDebugUsageAtomBackfill.state = 'unknown';
    jsDebugUsageAtomBackfill.sources = 0;
    jsDebugUsageAtomBackfill.missing = 0;
    return;
  }
  const state = String(backfill.state || '').toLowerCase();
  jsDebugUsageAtomBackfill.state = ['pending', 'running', 'partial', 'complete'].includes(state) ? state : 'unknown';
  jsDebugUsageAtomBackfill.sources = Math.max(0, Number(backfill.sources) || 0);
  jsDebugUsageAtomBackfill.missing = Math.max(0, Number(backfill.missing) || 0);
}

// The compact token side-stream is gone (ONE history stream since 2026-07):
// token detail rides every history record and lands in the same unified bucket
// cache. This per-range value survives ONLY as the token charts' display
// floor, so wide-range token bars keep their pre-unification widths
// (>=120s at 4h+, >=300s at 16h+); it is not a second fetch resolution.
function debugGraphAgentTokenResolution(nowMs = Date.now()) {
  const rangeSeconds = debugGraphDomain(nowMs).rangeSeconds;
  if (rangeSeconds < 4 * 60 * 60) return 0;
  return rangeSeconds >= 16 * 60 * 60 ? 5 * 60 : 2 * 60;
}

function debugGraphAggregateBucket(map, source, scaleMs, multiplier = 1) {
  const durationMs = Math.max(jsDebugGraphRawBucketMs, Number(scaleMs) || jsDebugGraphRawBucketMs);
  const startMs = Math.floor(source.startMs / durationMs) * durationMs;
  const bucket = debugGraphBucket(map, startMs, durationMs);
  debugGraphMergeBucket(bucket, source, multiplier);
}

function debugGraphBucketInRange(bucket, cutoffMs, nowMs) {
  const startMs = Number(bucket.startMs);
  if (!Number.isFinite(startMs)) return false;
  const durationMs = Math.max(jsDebugGraphRawBucketMs, Number(bucket.durationMs) || jsDebugGraphRawBucketMs);
  return startMs + durationMs > cutoffMs && startMs <= nowMs;
}

function debugGraphAvailableRangeOptions(nowMs = Date.now()) {
  compactJsDebugGraphBuckets(nowMs);
  return jsDebugGraphRangeOptions;
}

function debugGraphMinimumDisplayResolutionMs(domain, nowMs = Date.now()) {
  const domainStartMs = Number(domain?.startMs);
  return Math.max(
    Number.isFinite(domainStartMs) ? debugGraphBucketDurationForTime(domainStartMs, nowMs) : jsDebugGraphRawBucketMs,
    ...debugGraphContributingSourceSlices(domain).map(slice => slice.sourceDurationMs),
  );
}

function debugGraphExactResolutionChoices(rangeSeconds) {
  const range = Math.max(1, Number(rangeSeconds) || 0);
  return jsDebugGraphResolutionChoices.filter(resolution => {
    const bucketCount = range / resolution;
    return Number.isInteger(bucketCount)
      && bucketCount >= 12
      && bucketCount <= jsDebugGraphOverridePointCap
      && !(range === 3600 && resolution === 10);
  });
}

function debugGraphDefaultResolutionForRange(_rangeSeconds) {
  return 0;
}

function debugGraphAvailableResolutionChoices(domain = debugGraphDomain(), nowMs = Date.now()) {
  const rangeSeconds = Math.max(1, Number(domain?.rangeSeconds) || 0);
  if (jsDebugGraphExactResolutionEnabled && !debugGraphZoomDomainValid()) {
    return debugGraphExactResolutionChoices(rangeSeconds);
  }
  const domainStartMs = Number(domain?.startMs);
  const retainedSeconds = Number.isFinite(domainStartMs)
    ? debugGraphBucketDurationForTime(domainStartMs, nowMs) / 1000
    : jsDebugGraphRawBucketMs / 1000;
  // A 30-minute-or-longer chart should not offer sub-10-second overrides:
  // they create hundreds or thousands of mostly empty cells and resurrected
  // the misleading coarse-boundary menu. Short live ranges retain 1/2/5s.
  const friendlyMinimumSeconds = rangeSeconds >= 30 * 60 ? 10 : 1;
  return jsDebugGraphResolutionChoices.filter(value => value >= Math.max(retainedSeconds, friendlyMinimumSeconds) && value * 10 <= rangeSeconds);
}

function normalizedDebugGraphResolutionOverrideSeconds(value, domain = debugGraphDomain(), nowMs = Date.now()) {
  const requested = Math.max(0, Number(value) || 0);
  if (requested === 0) return 0;
  const choices = debugGraphAvailableResolutionChoices(domain, nowMs);
  if (!choices.length) return 0;
  if (choices.includes(requested)) return requested;
  // An explicit choice belongs to the range that offered it. Persisting a different
  // explicit value while changing ranges prevents AUTO from returning to the finest
  // supported interval when the user comes back to a short range.
  return 0;
}

function syncDebugGraphResolutionOverride(nowMs = Date.now(), {persist = false, domain = debugGraphDomain(nowMs)} = {}) {
  const normalized = normalizedDebugGraphResolutionOverrideSeconds(debugRuntimeState.graphResolutionOverrideSeconds, domain, nowMs);
  if (normalized === debugRuntimeState.graphResolutionOverrideSeconds) return false;
  debugRuntimeState.graphResolutionOverrideSeconds = normalized;
  if (persist) saveJsDebugStatsUiPreferences();
  return true;
}

function debugGraphDisplayResolutionMs(domain, minimumResolutionSeconds = 0, nowMs = Date.now()) {
  // EXACT mode: render at exactly the requested preset resolution (the server
  // already returned uniform buckets at it), so the client never re-coarsens the
  // exact data down to the 120-point display cap.
  if (jsDebugGraphExactResolutionEnabled && !debugGraphZoomDomainValid()) {
    return debugGraphExactRequestResolutionSeconds() * 1000;
  }
  const domainStartMs = Number(domain?.startMs);
  const domainEndMs = Number(domain?.endMs);
  const domainSpanMs = Number.isFinite(domainStartMs) && Number.isFinite(domainEndMs)
    ? Math.max(jsDebugGraphRawBucketMs, domainEndMs - domainStartMs)
    : jsDebugGraphDefaultRangeSeconds * 1000;
  const targetMs = domainSpanMs / jsDebugGraphMaxDisplayPoints;
  const displayMs = jsDebugGraphDisplayBucketMs.find(bucketMs => bucketMs >= targetMs)
    || jsDebugGraphDisplayBucketMs.at(-1);
  // A display set has one bar width. Its scale must therefore accommodate the
  // coarsest retained source in the whole domain, not merely the tier at its
  // left edge. This also covers server history overlapping the live raw tail.
  // The retained-tier minimum (`debugGraphMinimumDisplayResolutionMs`) already
  // coarsens to the server's authoritative resolution for the domain from the
  // ACTUALLY-LOADED source buckets. Do NOT additionally clamp to
  // `jsDebugHistoryCoverageResolutionForRange`: that scans the last request's
  // coverage intervals, which can be STALE from a wider range (e.g. a 24h fetch
  // whose old tail is 600s), and would wrongly coarsen a 10s pick at 1h to 600s
  // when the 1h fetch is rejected/pending — the reported "10s does nothing / shows
  // 600s" regression. One resolution per view still holds via the retained tier.
  const retainedMs = debugGraphMinimumDisplayResolutionMs(domain, nowMs);
  const minimumMs = Math.max(0, Number(minimumResolutionSeconds) || 0) * 1000;
  const overrideMs = normalizedDebugGraphResolutionOverrideSeconds(debugRuntimeState.graphResolutionOverrideSeconds, domain, nowMs) * 1000;
  if (overrideMs > 0) {
    let effectiveMs = Math.max(jsDebugGraphRawBucketMs, retainedMs, minimumMs, overrideMs);
    // Point-cap: an explicit override that would render more than the budget of buckets
    // for this domain is clamped UP to the finest universe choice that stays within the
    // cap. The label reads back this effective (coarser) value so the render never blows
    // past the point budget even when the picker offers a finer value.
    const budgetMs = domainSpanMs / jsDebugGraphOverridePointCap;
    if (effectiveMs < budgetMs) {
      const cappedMs = jsDebugGraphResolutionChoices
        .map(seconds => seconds * 1000)
        .find(candidateMs => candidateMs >= budgetMs) ?? jsDebugGraphResolutionChoices[jsDebugGraphResolutionChoices.length - 1] * 1000;
      effectiveMs = Math.max(effectiveMs, cappedMs);
    }
    return effectiveMs;
  }
  return Math.max(jsDebugGraphRawBucketMs, displayMs, retainedMs, minimumMs);
}

function debugGraphSourceBuckets(domain) {
  return [...jsDebugGraphBuckets.values()]
    .filter(bucket => debugGraphBucketInRange(bucket, domain.startMs, domain.endMs))
    .sort((left, right) => left.startMs - right.startMs);
}

function debugGraphAddCoveredInterval(intervals, startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return;
  let index = 0;
  while (index < intervals.length && intervals[index].endMs < startMs) index += 1;
  let mergedStart = startMs;
  let mergedEnd = endMs;
  while (index < intervals.length && intervals[index].startMs <= mergedEnd) {
    mergedStart = Math.min(mergedStart, intervals[index].startMs);
    mergedEnd = Math.max(mergedEnd, intervals[index].endMs);
    intervals.splice(index, 1);
  }
  intervals.splice(index, 0, {startMs: mergedStart, endMs: mergedEnd});
}

function debugGraphUncoveredIntervals(intervals, startMs, endMs) {
  const uncovered = [];
  let cursor = startMs;
  for (const interval of intervals) {
    if (interval.endMs <= cursor) continue;
    if (interval.startMs >= endMs) break;
    if (interval.startMs > cursor) uncovered.push({startMs: cursor, endMs: Math.min(endMs, interval.startMs)});
    cursor = Math.max(cursor, interval.endMs);
    if (cursor >= endMs) break;
  }
  if (cursor < endMs) uncovered.push({startMs: cursor, endMs});
  return uncovered;
}

function debugGraphContributingSourceSlices(domain) {
  const domainStartMs = Number(domain?.startMs);
  const domainEndMs = Number(domain?.endMs);
  if (!Number.isFinite(domainStartMs) || !Number.isFinite(domainEndMs) || domainEndMs <= domainStartMs) return [];
  const coveredIntervals = [];
  const slices = [];
  const sources = debugGraphSourceBuckets(domain).sort((left, right) => (
    (Number(left.durationMs) - Number(right.durationMs))
    || (Number(left.startMs) - Number(right.startMs))
  ));
  for (const bucket of sources) {
    const sourceStartMs = Number(bucket.startMs);
    const sourceDurationMs = Math.max(jsDebugGraphRawBucketMs, Number(bucket.durationMs) || jsDebugGraphRawBucketMs);
    const visibleStartMs = Math.max(domainStartMs, sourceStartMs);
    // Keep the current/right-edge bucket whole: its sample is attached to the
    // bucket start even while the interval is still in progress. Only the old
    // left edge has an out-of-view prefix that can contaminate a narrower range.
    const visibleEndMs = sourceStartMs + sourceDurationMs;
    if (visibleEndMs <= visibleStartMs) continue;
    for (const interval of debugGraphUncoveredIntervals(coveredIntervals, visibleStartMs, visibleEndMs)) {
      slices.push({
        bucket,
        startMs: interval.startMs,
        endMs: interval.endMs,
        sourceDurationMs,
        multiplier: (interval.endMs - interval.startMs) / sourceDurationMs,
      });
    }
    // Coverage is clipped to the selected domain. A coarse bucket retained for a wider
    // range must not claim an out-of-view prefix and poison a fully fine-covered view.
    debugGraphAddCoveredInterval(coveredIntervals, visibleStartMs, visibleEndMs);
  }
  return slices;
}

function debugGraphDisplayBuckets(nowMs = Date.now(), {minimumResolutionSeconds = 0, rangeSeconds = debugRuntimeState.graphRangeSeconds} = {}) {
  compactJsDebugGraphBuckets(nowMs);
  const domain = debugGraphDomain(nowMs, rangeSeconds);
  const scaleMs = debugGraphDisplayResolutionMs(domain, minimumResolutionSeconds, nowMs);
  const buckets = new Map();
  for (const slice of debugGraphContributingSourceSlices(domain)) {
    // Once a finer source has claimed an instant, a coarser history response may
    // only fill the remaining visible interval. Place that proportional slice in
    // its visible cell while retaining the complete source bucket for wider views.
    debugGraphAggregateBucket(buckets, {...slice.bucket, startMs: slice.startMs}, scaleMs, slice.multiplier);
  }
  return [...buckets.values()].sort((a, b) => a.startMs - b.startMs);
}

// Token/model charts read the SAME unified bucket cache as every other chart.
// The only token-specific behavior left is the display floor: at least the
// token sampling cadence (60s), coarsened per range by
// debugGraphAgentTokenResolution so wide-range bars keep their legacy widths.
function debugGraphAgentTokenDisplayBuckets(nowMs = Date.now()) {
  const floorSeconds = Math.max(jsDebugGraphAgentTokenBucketSeconds, debugGraphAgentTokenResolution(nowMs));
  return debugGraphDisplayBuckets(nowMs, {minimumResolutionSeconds: floorSeconds, rangeSeconds: debugRuntimeState.graphRangeSeconds});
}

function debugGraphDomain(nowMs = Date.now(), rangeSeconds = debugRuntimeState.graphRangeSeconds) {
  const fallbackEndMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (debugGraphZoomDomainValid()) {
    const startMs = Math.max(fallbackEndMs - jsDebugGraphRetentionMs, Number(jsDebugGraphZoomDomain.startMs));
    const endMs = Math.max(startMs + 1000, Number(jsDebugGraphZoomDomain.endMs));
    return {startMs, endMs, rangeSeconds: (endMs - startMs) / 1000, zoomed: true};
  }
  const endMs = fallbackEndMs;
  const activeRangeSeconds = normalizedJsDebugGraphRange(rangeSeconds, endMs);
  const durationMs = Math.max(1000, activeRangeSeconds * 1000);
  return {startMs: endMs - durationMs, endMs, rangeSeconds: activeRangeSeconds, zoomed: false};
}

function debugGraphBucketRate(bucket, value) {
  const seconds = Math.max(1, Number(bucket?.durationMs || jsDebugGraphRawBucketMs) / 1000);
  return Number(value || 0) / seconds;
}

function debugGraphAgentTokenBucketValue(bucket, item) {
  const tokens = Number(item?.tokens);
  if (Number.isFinite(tokens) && tokens > 0) {
    // `seconds` is the real elapsed span over which the transcript counter advanced. It remains
    // correct after the server folds raw samples into 2/5-minute history buckets; using the rendered
    // bucket width here made the same activity look like a different tokens/min rate as the view changed.
    const seconds = Number(item?.seconds);
    if (Number.isFinite(seconds) && seconds > 0) return (tokens / seconds) * 60;
    const minutes = Math.max(1 / 60, Number(bucket?.durationMs || jsDebugGraphAgentTokenBucketSeconds * 1000) / 60000);
    return tokens / minutes;
  }
  return Number(item?.samples || 0) > 0 ? Number(item.total || 0) / Number(item.samples || 1) : 0;
}

function debugGraphAgentTokenDisplayedSum(buckets) {
  let total = 0;
  for (const bucket of buckets || []) {
    if (!(bucket?.agentTokenRates instanceof Map)) continue;
    for (const item of bucket.agentTokenRates.values()) {
      const tokens = Number(item?.tokens);
      if (Number.isFinite(tokens) && tokens >= 0) {
        total += tokens;
        continue;
      }
      if (Number(item?.samples || 0) <= 0) continue;
      const minutes = Math.max(1 / 60, Number(bucket?.durationMs || jsDebugGraphAgentTokenBucketSeconds * 1000) / 60000);
      total += debugGraphAgentTokenBucketValue(bucket, item) * minutes;
    }
  }
  return Math.max(0, total);
}

function debugGraphModelTokenDisplayedSum(buckets) {
  let total = 0;
  for (const bucket of buckets || []) {
    if (!(bucket?.agentTokenRates instanceof Map)) continue;
    for (const item of bucket.agentTokenRates.values()) {
      if (!(item?.modelRates instanceof Map)) continue;
      for (const rate of item.modelRates.values()) total += Math.max(0, Number(rate?.tokens) || 0);
    }
  }
  return total;
}

function debugGraphBucketFieldSum(bucket, fields) {
  return fields.reduce((bucketTotal, field) => (
    bucketTotal + Math.max(0, Number(bucket?.[field]) || 0)
  ), 0);
}

function debugGraphDisplayedClientFieldSum(buckets, fields) {
  return (buckets || []).reduce((total, bucket) => {
    const clientBuckets = bucket?.clients instanceof Map && bucket.clients.size ? [...bucket.clients.values()] : [bucket];
    return total + clientBuckets.reduce((clientTotal, clientBucket) => clientTotal + debugGraphBucketFieldSum(clientBucket, fields), 0);
  }, 0);
}

function debugGraphDisplayedSummary(group, buckets) {
  const spec = jsDebugGraphDisplayedSummarySpecs[group?.displayedSummary];
  if (!spec) return null;
  const value = Math.max(0, Number(spec.value(buckets)) || 0);
  return {
    attribute: spec.attribute,
    descKey: spec.descKey,
    text: t(spec.labelKey, {count: spec.format(value)}),
    value,
  };
}

function debugGraphThisClientMetricBucket(bucket, metric) {
  if (!bucket || !metric) return null;
  if (bucket.clients instanceof Map) {
    const mapped = bucket.clients.get(jsDebugStatsClientIdForRequest());
    if (mapped) return mapped;
  }
  // Current wire values are statsd's fair all-client averages. The retained renderer
  // still uses its original top-level client slot; no browser-side aggregation occurs.
  return metric.hasData(bucket) ? bucket : null;
}

function debugGraphOtherClientMetricBuckets(bucket, metric) {
  if (!(bucket?.clients instanceof Map) || !metric) return [];
  const thisClientId = jsDebugStatsClientIdForRequest();
  return [...bucket.clients.entries()]
    .filter(([clientId, clientBucket]) => clientId !== thisClientId
      && (!['ms', 'seconds'].includes(metric.unit) || metric.hasData(clientBucket)))
    .map(([, clientBucket]) => clientBucket);
}

function debugGraphOtherClientMetricAverage(bucket, metric) {
  const clientBuckets = debugGraphOtherClientMetricBuckets(bucket, metric);
  if (!clientBuckets.length) return 0;
  return clientBuckets.reduce((sum, clientBucket) => sum + metric.value(clientBucket), 0) / clientBuckets.length;
}

function debugGraphClientSeriesDef(metric, {key = metric.key, labelKey, clientId, clientAggregate, clientLinePattern, color = ''}) {
  const otherClients = clientAggregate === jsDebugGraphOtherClientsAverageAggregate;
  return {
    ...metric, key, labelKey, metricLabelKey: metric.labelKey, cssKey: metric.key, clientMetric: true, metricKey: metric.key, clientId, clientAggregate, clientLinePattern,
    ...(color ? {color} : {}),
    value: bucket => otherClients ? debugGraphOtherClientMetricAverage(bucket, metric) : (() => { const clientBucket = debugGraphThisClientMetricBucket(bucket, metric); return clientBucket ? metric.value(clientBucket) : 0; })(),
    hasData: bucket => otherClients ? debugGraphOtherClientMetricBuckets(bucket, metric).length > 0 : (() => { const clientBucket = debugGraphThisClientMetricBucket(bucket, metric); return Boolean(clientBucket && (!['ms', 'seconds'].includes(metric.unit) || metric.hasData(clientBucket))); })(),
  };
}

function debugGraphProcessCpuBucketValue(bucket, processId) {
  const process = bucket?.servers instanceof Map ? bucket.servers.get(processId) : null;
  return Number(process?.cpuCount || 0) > 0
    ? Number(process.cpuTotalPercent || 0) / Number(process.cpuCount || 1)
    : 0;
}

function debugGraphProcessCpuBucketHasData(bucket, processId) {
  return Number(bucket?.servers instanceof Map ? bucket.servers.get(processId)?.cpuCount : 0) > 0;
}

function debugGraphHostMetricBucketItem(bucket, series) {
  const mapName = series.hostProcessId
    ? (series.hostMetric === 'cpu' ? 'cpuProcesses' : series.hostMetric === 'memory' ? 'memoryProcesses' : series.hostMetric === 'gpuUtil' ? 'gpuUtilProcesses' : 'gpuMemoryProcesses')
    : 'gpuDevices';
  return bucket?.hostMetrics?.[mapName] instanceof Map ? bucket.hostMetrics[mapName].get(series.hostProcessId || series.gpuDeviceId) : null;
}

function debugGraphHostMetricBucketValue(bucket, series) {
  const item = debugGraphHostMetricBucketItem(bucket, series);
  if (series.hostProcessId) {
    const total = series.hostMetric === 'memory' || series.hostMetric === 'gpuMemory' ? Number(item?.totalBytes || 0) : Number(item?.totalPercent || 0);
    return Number(item?.samples || 0) > 0 ? total / Number(item.samples || 1) : 0;
  }
  const total = series.hostMetric === 'gpuUtil' ? Number(item?.utilTotalPercent || 0) : Number(item?.memoryUsedTotalBytes || 0);
  return Number(item?.samples || 0) > 0 ? total / Number(item.samples || 1) : 0;
}

function debugGraphHostMetricBucketHasData(bucket, series) {
  return Number(debugGraphHostMetricBucketItem(bucket, series)?.samples || 0) > 0;
}

function debugGraphHostProcessFamilyHasData(bucket, mapName, processId, incompleteKey) {
  const processes = bucket?.hostMetrics?.[mapName];
  return bucket?.hostMetrics?.[incompleteKey] !== true
    && processes instanceof Map
    && processes.size > 0
    && !processes.has(processId);
}

function debugGraphHostProcessFamilyHasUnknownData(bucket, mapName, processId, incompleteKey) {
  const processes = bucket?.hostMetrics?.[mapName];
  return bucket?.hostMetrics?.[incompleteKey] === true
    && (!(processes instanceof Map) || !processes.has(processId));
}

// True when any cached bucket (any range) carries a GPU device sample. Distinguishes a
// host with no GPU telemetry at all from a window that merely lacks GPU samples, so the
// unavailable state can explain itself precisely. Only consulted when a visible GPU
// chart has no series for the current window (not on the hot per-bucket render path).
function debugGraphAnyGpuDeviceSamplesCached() {
  for (const bucket of jsDebugGraphBuckets.values()) {
    for (const item of bucket?.hostMetrics?.gpuDevices?.values?.() || []) {
      if (Number(item?.samples || 0) > 0) return true;
    }
  }
  return false;
}

function debugGraphAnyMemorySamplesCached() {
  for (const bucket of jsDebugGraphBuckets.values()) {
    if (Number(bucket?.hostMetrics?.systemMemoryCount || 0) > 0) return true;
    for (const item of bucket?.hostMetrics?.memoryProcesses?.values?.() || []) {
      if (Number(item?.samples || 0) > 0) return true;
    }
  }
  return false;
}

function debugGraphMovingAverageValues(values, sampleCount = jsDebugGraphMovingAverageSamples) {
  const count = Math.max(1, Math.floor(Number(sampleCount) || 1));
  const window = [];
  let total = 0;
  return values.map(value => {
    const sample = Math.max(0, Number(value) || 0);
    window.push(sample);
    total += sample;
    if (window.length > count) total -= window.shift();
    return total / window.length;
  });
}

function debugGraphNiceCeil(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  const magnitude = 10 ** Math.floor(Math.log10(number));
  const scaled = number / magnitude;
  for (const step of [1, 2, 5, 10]) {
    if (scaled <= step) return step * magnitude;
  }
  return 10 * magnitude;
}

function debugGraphNiceCountPerSecondAxisMax(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  const whole = Math.max(2, Math.ceil(number));
  return whole % 2 === 0 ? whole : whole + 1;
}

function debugGraphNiceBytesPerSecondAxisMax(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  const unit = number >= 1024 * 1024 ? 1024 * 1024 : (number >= 1024 ? 1024 : 1);
  return debugGraphNiceCeil(number / unit) * unit;
}

function debugGraphNiceAxisMax(value, unit) {
  if (unit === 'count') return Math.max(1, Math.ceil(debugGraphNiceCeil(value)));
  if (unit === 'countPerSecond') return debugGraphNiceCountPerSecondAxisMax(value);
  if (['ms', 'milliseconds', 'seconds'].includes(unit)) return debugGraphNiceCeil(value);
  if (unit === 'bytesPerSecond') return debugGraphNiceBytesPerSecondAxisMax(value);
  if (unit === 'tokens') return Math.max(1, debugGraphNiceCeil(value));
  if (unit === 'tokensPerMinute') return Math.max(1, debugGraphNiceCeil(value));
  // Percent/occupancy charts without a fixed 0-100 axis (e.g. Daemons load, where
  // cumulative owner occupancy can exceed 100%) still need round tick steps. A 1/2/5
  // ceil keeps the max and its half-step both round (100->50, 50->25, 20->10)
  // instead of the raw data max (the 88.3% / 44.1% ticks in the report).
  if (unit === 'percent' || unit === 'runtimeOccupancy') return Math.max(1, debugGraphNiceCeil(value));
  return value;
}

function debugGraphTokenNumberText(value) {
  const number = Math.max(0, Number(value) || 0);
  if (number >= 1000 * 1000) {
    const millions = number / 1000 / 1000;
    return `${millions.toFixed(Number.isInteger(millions) || number >= 100 * 1000 * 1000 ? 0 : 1)}M`;
  }
  if (number >= 1000) return `${(number / 1000).toFixed(number >= 100 * 1000 ? 0 : 1)}k`;
  if (Number.isInteger(number)) return String(number);
  return number >= 100 ? number.toFixed(0) : number.toFixed(number >= 10 ? 1 : 2);
}

function debugGraphTokensText(value) {
  return t('debug.graph.unit.tokens', {count: debugGraphTokenNumberText(value)});
}

function debugGraphTokensPerMinuteText(value) {
  return t('debug.graph.unit.tokensPerMinute', {count: debugGraphTokenNumberText(value)});
}

function debugGraphValueText(value, unit) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '0';
  if (unit === 'count') return Number.isInteger(number) ? String(number) : number.toFixed(number >= 10 ? 1 : 2);
  if (unit === 'countPerSecond') return `${Number.isInteger(number) ? String(number) : number.toFixed(number >= 10 ? 1 : 2)}/s`;
  if (unit === 'seconds') return `${Number(number.toFixed(3))} s`;
  if (unit === 'milliseconds') return `${Number(number.toFixed(1))} ms`;
  if (unit === 'ms' && number >= 1000) return `${number >= 10000 ? (number / 1000).toFixed(0) : (number / 1000).toFixed(1)} s`;
  if (unit === 'ms') return `${number >= 100 ? number.toFixed(0) : number.toFixed(1)} ms`;
  if (unit === 'bytes') {
    if (number >= 1024 * 1024) return `${(number / 1024 / 1024).toFixed(number >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
    if (number >= 1024) return `${(number / 1024).toFixed(number >= 100 * 1024 ? 0 : 1)} KB`;
    return `${number >= 100 ? number.toFixed(0) : number.toFixed(1)} B`;
  }
  if (unit === 'bytesPerSecond') {
    if (number >= 1024 * 1024) return `${(number / 1024 / 1024).toFixed(number >= 100 * 1024 * 1024 ? 0 : 1)}MB/s`;
    if (number >= 1024) return `${(number / 1024).toFixed(number >= 100 * 1024 ? 0 : 1)}kB/s`;
    return `${number >= 100 ? number.toFixed(0) : number.toFixed(1)}B/s`;
  }
  if (unit === 'tokens') return debugGraphTokensText(number);
  if (unit === 'tokensPerMinute') return debugGraphTokensPerMinuteText(number);
  if (unit === 'runtimeOccupancy') return `${number >= 100 ? number.toFixed(0) : number.toFixed(1)}% occ`;
  if (unit === 'percent') return `${number >= 100 ? number.toFixed(0) : number.toFixed(1)}%`;
  return number >= 10 ? number.toFixed(1) : number.toFixed(2);
}

function debugGraphTerseTimeText(milliseconds) {
  const number = Math.max(0, Number(milliseconds) || 0);
  if (number >= 1000) {
    const seconds = number / 1000;
    return `${Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(seconds >= 10 ? 1 : 2)}s`;
  }
  return `${number >= 100 ? number.toFixed(0) : number.toFixed(1)}ms`;
}

function debugGraphTerseBytesText(bytes) {
  const number = Math.max(0, Number(bytes) || 0);
  if (number >= 1024 * 1024 * 1024) return `${(number / 1024 / 1024 / 1024).toFixed(number >= 100 * 1024 * 1024 * 1024 ? 0 : 1)}GB`;
  if (number >= 1024 * 1024) return `${(number / 1024 / 1024).toFixed(number >= 100 * 1024 * 1024 ? 0 : 1)}MB`;
  if (number >= 1024) return `${(number / 1024).toFixed(number >= 100 * 1024 ? 0 : 1)}kB`;
  return `${number >= 100 ? number.toFixed(0) : number.toFixed(1)}B`;
}

function debugGraphAxisValueText(value, unit, groupKey = '') {
  const number = Number(value);
  const logicalCpus = groupKey === 'cpu' && unit === 'percent' && typeof cpuTopology !== 'undefined'
    ? Math.max(0, Number(cpuTopology.logicalCpus) || 0)
    : 0;
  if (logicalCpus > 0 && Number.isFinite(number) && number >= 0) {
    const cpuCount = logicalCpus * number / 100;
    const cpuText = String(Number(cpuCount.toFixed(1)));
    const percentText = String(Number((number >= 100 ? number.toFixed(0) : number.toFixed(1))));
    return `${cpuText}CPU/${percentText}%`;
  }
  if (!Number.isFinite(number) || number <= 0) {
    if (unit === 'count') return '0';
    if (unit === 'countPerSecond') return '0';
    if (unit === 'ms') return '0';
    if (unit === 'bytes') return '0GB';
    if (unit === 'bytesPerSecond') return '0';
    if (unit === 'tokens') return '0';
    if (unit === 'tokensPerMinute') return '0';
    if (unit === 'runtimeOccupancy') return '0% occ';
    if (unit === 'percent') return '0%';
    return '0';
  }
  if (unit === 'countPerSecond') return Number.isInteger(number) ? String(number) : number.toFixed(number >= 10 ? 1 : 2);
  if (unit === 'seconds') return `${Number(number.toFixed(3))}s`;
  if (unit === 'milliseconds') return `${Number(number.toFixed(1))}ms`;
  if (unit === 'ms') return debugGraphTerseTimeText(number);
  if (unit === 'bytes' || unit === 'bytesPerSecond') return debugGraphTerseBytesText(number);
  if (unit === 'tokens') return debugGraphTokenNumberText(number);
  if (unit === 'tokensPerMinute') return debugGraphTokenNumberText(number);
  return debugGraphValueText(number, unit);
}

function debugGraphUptimeText(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (days) return `${days}d ${hours}h ${minutes}m`;
  if (hours) return `${hours}h ${minutes}m ${secs}s`;
  if (minutes) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

function debugGraphBytesText(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '';
  const mib = value / 1024 / 1024;
  if (mib >= 1024) return `${(mib / 1024).toFixed(1)} GiB`;
  return `${mib.toFixed(mib >= 100 ? 0 : 1)} MiB`;
}

function debugGraphTotalMegabytesText(bytes) {
  const value = Math.max(0, Number(bytes) || 0) / 1024 / 1024;
  if (value >= 100) return value.toFixed(0);
  if (value >= 10) return value.toFixed(1);
  return value.toFixed(2);
}

function debugGraphMetaItem(labelKey, params = {}) {
  return {text: t(labelKey, params), labelKey, descKey: jsDebugGraphDescriptionKeyByLabelKey[labelKey]};
}

function debugGraphPlainMetaItem(text, descKey = '') {
  return {text: String(text || ''), descKey};
}

function debugRemovalLatencyMetaItem() {
  if (typeof terminalRemovalLatencySummary !== 'function') return '';
  const summary = terminalRemovalLatencySummary();
  if (!summary?.count) return '';
  return debugGraphMetaItem('debug.graph.meta.removal', {
    last: debugGraphTerseTimeText(summary.last?.durationMs),
    average: debugGraphTerseTimeText(summary.averageMs),
    count: summary.count,
  });
}

function debugClientPerfRows() {
  if (typeof clientPerfSummary !== 'function') return [];
  const preferred = ['focusSet', 'tabActivationPaint', 'tabberFullRefresh', 'tabberLayoutSync', 'statsHistoryFetch', 'statsHistoryParse', 'statsHistoryApply', 'statsHistoryRender', 'statsHistoryPaint', 'statsHistoryLoading', 'statsNoDataSweep', 'keydownToTermData', 'term.onData', 'wsSend', 'inputToFirstOutput', 'xtermWrite', 'terminalUnderlineRender', 'terminalAttentionScan', 'terminalBlankProbe', 'finderRefresh', 'sessionFilesRefresh', 'sessionFilesRender', 'renderInfoPanel', 'renderSessionButtons', 'renderPaneTabStrips', 'renderPanels', 'sseEvent', 'autoStatusRender', 'longTask'];
  const order = new Map(preferred.map((name, index) => [name, index]));
  return clientPerfSummary()
    .filter(row => Number(row.count || 0) > 0)
    .sort((left, right) => (order.get(left.name) ?? 999) - (order.get(right.name) ?? 999) || Number(right.maxMs || 0) - Number(left.maxMs || 0))
    .slice(0, 18);
}

function debugClientPerfText(row, widths = {}) {
  const count = String(Math.floor(Number(row.count || 0)));
  const average = Number.isFinite(Number(row.avgMs)) && Number(row.avgMs) > 0 ? `${Number(row.avgMs).toFixed(1)}ms` : '';
  const maximum = Number.isFinite(Number(row.maxMs)) && Number(row.maxMs) > 0 ? `${Number(row.maxMs).toFixed(1)}ms` : '';
  const parts = [
    String(row.name || '').padEnd(widths.name || 0),
    `n=${count.padStart(widths.count || count.length)}`,
  ];
  if (widths.average || average) parts.push(`avg=${average.padStart(widths.average || average.length)}`);
  if (widths.maximum || maximum) parts.push(`max=${maximum.padStart(widths.maximum || maximum.length)}`);
  if (Number(row.rows || 0) > 0) parts.push(`rows=${Math.floor(Number(row.rows))}`);
  if (Number(row.nodes || 0) > 0) parts.push(`nodes=${Math.floor(Number(row.nodes))}`);
  if (Number(row.bytes || 0) > 0) parts.push(`bytes=${Math.floor(Number(row.bytes))}`);
  if (Number(row.skipped || 0) > 0) parts.push(`skipped=${Math.floor(Number(row.skipped))}`);
  return parts.join('  ').trimEnd();
}

function debugClientPerfLines(rows) {
  const metrics = rows.map(row => ({
    count: String(Math.floor(Number(row.count || 0))),
    average: Number.isFinite(Number(row.avgMs)) && Number(row.avgMs) > 0 ? `${Number(row.avgMs).toFixed(1)}ms` : '',
    maximum: Number.isFinite(Number(row.maxMs)) && Number(row.maxMs) > 0 ? `${Number(row.maxMs).toFixed(1)}ms` : '',
  }));
  const widths = {
    name: Math.max(0, ...rows.map(row => String(row.name || '').length)),
    count: Math.max(1, ...metrics.map(metric => metric.count.length)),
    average: Math.max(0, ...metrics.map(metric => metric.average.length)),
    maximum: Math.max(0, ...metrics.map(metric => metric.maximum.length)),
  };
  return rows.map(row => debugClientPerfText(row, widths));
}

function debugClientPerfHtml() {
  if (debugModeExplicitUrlEnabled !== true) return '';
  const rows = debugClientPerfRows();
  const longTasks = typeof clientPerfLongTaskSummary === 'function' ? clientPerfLongTaskSummary() : {count: 0, averageMs: 0, maxMs: 0};
  const activeAnimations = typeof clientPerfActiveAnimationCount === 'function' ? clientPerfActiveAnimationCount() : 0;
  if (!rows.length && !longTasks.count && !activeAnimations) return '';
  const timing = longTasks.count ? t('debug.graph.clientWorkTiming', {average: longTasks.averageMs, max: longTasks.maxMs}) : '';
  const header = t('debug.graph.clientWork', {animations: activeAnimations, tasks: longTasks.count, timing});
  const lines = debugClientPerfLines(rows);
  return `<div class="js-debug-client-perf" data-js-debug-client-perf>
    <div class="js-debug-client-perf-title">${esc(header)}</div>
    <div class="js-debug-client-perf-grid">${lines.map(line => `<div class="js-debug-client-perf-row">${esc(line)}</div>`).join('')}</div>
  </div>`;
}

function debugGraphMetaItems() {
  const items = [];
  if (Number.isFinite(jsDebugStatsServerUptimeSeconds)) items.push(debugGraphMetaItem('debug.graph.meta.uptime', {uptime: debugGraphUptimeText(jsDebugStatsServerUptimeSeconds)}));
  if (Number.isFinite(jsDebugStatsServerPid)) items.push(debugGraphPlainMetaItem(`PID=${Math.floor(jsDebugStatsServerPid)}`));
  const rss = debugGraphBytesText(jsDebugStatsServerRssBytes);
  if (rss) items.push(debugGraphMetaItem('debug.graph.meta.rss', {rss}));
  if (Number.isFinite(jsDebugStatsServerSequence) && jsDebugStatsServerSequence > 0) items.push(debugGraphMetaItem('debug.graph.meta.serverSequence', {sequence: Math.floor(jsDebugStatsServerSequence)}));
  const removalLatency = debugRemovalLatencyMetaItem();
  if (removalLatency) items.push(removalLatency);
  if (items.length) {
    const counts = debugEventCounts();
    const uploadedMb = debugGraphTotalMegabytesText(counts.apiRequestBytes);
    const downloadedMb = debugGraphTotalMegabytesText(counts.apiResponseBytes + counts.sseBytes);
    items.push(debugGraphMetaItem('debug.graph.meta.totalTraffic', {uploaded: uploadedMb, downloaded: downloadedMb}));
  }
  return items;
}

function debugGraphWaitingForServerStats() {
  return debugGraphMetaItems().length === 0;
}

function debugGraphMetaHtml() {
  const items = debugGraphMetaItems();
  const initialHistoryOverlayOwnsLoading = jsDebugHistoryReadinessStateName() === 'loading-initial'
    && jsDebugHistoryReadiness.overlayVisible === true;
  const metaHtml = items.length
    ? items.map(item => `<span class="js-debug-graph-meta-item"${debugGraphExplainAttrs(item.text, item.descKey, {attribute: 'data-js-debug-meta-desc'})}>${esc(item.text)}</span>`).join('<span aria-hidden="true"> | </span>')
    : (initialHistoryOverlayOwnsLoading || jsDebugHistoryReadiness.phase === 'error' ? '' : textWithMovingEllipsisHtml(t('debug.waitingForServerStats')));
  return `<div class="js-debug-graph-meta" data-js-debug-uptime="${esc(Number.isFinite(jsDebugStatsServerUptimeSeconds) ? debugGraphUptimeText(jsDebugStatsServerUptimeSeconds) : '')}">${metaHtml}</div>`;
}

function debugGraphHistoryOverlayText(state = jsDebugHistoryReadiness) {
  const range = jsDebugGraphRangeLabel(state.requestedRangeSeconds);
  const stateName = jsDebugHistoryReadinessStateName(state);
  if (stateName === 'loading-initial') return t('debug.graph.history.loadingInitial');
  if (stateName === 'loading-older') return t('debug.graph.history.loadingOlder', {range});
  if (stateName === 'retrying') return state.error || t('debug.graph.history.retrying', {range});
  if (stateName === 'error') return t('debug.graph.history.error', {range, error: state.error || t('common.unknown')});
  return '';
}

function debugGraphHistoryOverlayContentHtml(state = jsDebugHistoryReadiness) {
  const text = debugGraphHistoryOverlayText(state);
  if (!text) return '';
  const message = jsDebugHistoryReadinessBusy(state)
    ? textWithMovingEllipsisHtml(text, 'js-debug-history-loading-dots')
    : esc(text);
  const retry = state.phase === 'error'
    ? `<button type="button" class="preferences-inline-action js-debug-history-retry" data-js-debug-history-retry>${esc(t('common.retry'))}</button>`
    : '';
  return `<div class="js-debug-history-overlay-message"><span>${message}</span>${retry}</div>`;
}

function debugGraphHistoryOverlayHtml(state = jsDebugHistoryReadiness) {
  const hidden = state.overlayVisible === true ? '' : ' hidden';
  return `<div class="js-debug-history-overlay" data-js-debug-history-overlay aria-live="polite" aria-atomic="true"${hidden}>${debugGraphHistoryOverlayContentHtml(state)}</div>`;
}

function debugGraphTokenSeriesDefs(buckets, dimension = 'agent') {
  const tokenItems = new Map();
  for (const bucket of buckets) {
    if (!(bucket.agentTokenRates instanceof Map)) continue;
    for (const [key, item] of bucket.agentTokenRates.entries()) {
      if (dimension === 'agent') {
        const sessionKey = debugGraphSessionTokenKey(key);
        const existing = tokenItems.get(sessionKey) || {
          label: debugGraphAgentDisplayLabel(sessionKey),
          rawKeys: new Set(),
          samples: 0,
        };
        existing.rawKeys.add(String(key));
        existing.samples += Number(item?.samples || 0);
        tokenItems.set(sessionKey, existing);
        continue;
      }
      if (!(item?.modelRates instanceof Map)) continue;
      for (const [model, rate] of item.modelRates.entries()) {
        const modelKey = String(model || 'unknown').trim() || 'unknown';
        const existing = tokenItems.get(modelKey) || {label: modelKey, samples: 0};
        existing.samples += Number(rate?.samples || 0);
        tokenItems.set(modelKey, existing);
      }
    }
  }
  const prefix = dimension === 'agent' ? jsDebugGraphAgentTokenSeriesPrefix : jsDebugGraphModelTokenSeriesPrefix;
  const displayedItems = [...tokenItems.entries()]
    .filter(([, item]) => item.samples > 0)
    .sort((a, b) => a[1].label.localeCompare(b[1].label) || a[0].localeCompare(b[0]));
  const visuals = debugGraphDisplayedTokenVisuals(displayedItems, ([key]) => key);
  return displayedItems.map(([key, item], index) => ({
      key: `${prefix}${key}`,
      label: item.label,
      descKey: dimension === 'agent' ? 'debug.graph.series.agentToken.desc' : 'debug.graph.series.modelToken.desc',
      descParams: dimension === 'agent' ? {agent: item.label} : {model: item.label},
      unit: 'tokensPerMinute',
      cssKey: 'agentToken',
      tokenPatternSeries: true,
      agentTokenSeries: dimension === 'agent',
      agentTokenKey: key,
      tokenDimension: dimension,
      agentTokenPatternIndex: visuals[index].patternIndex,
      color: visuals[index].color,
      value: bucket => {
        if (dimension === 'agent') {
          if (!(bucket?.agentTokenRates instanceof Map)) return 0;
          let value = 0;
          for (const rawKey of item.rawKeys) {
            const tokenItem = bucket.agentTokenRates.get(rawKey);
            if (tokenItem) value += debugGraphAgentTokenBucketValue(bucket, tokenItem);
          }
          return value;
        }
        let value = 0;
        if (bucket?.agentTokenRates instanceof Map) {
          for (const agentRate of bucket.agentTokenRates.values()) {
            const modelRate = agentRate?.modelRates instanceof Map ? agentRate.modelRates.get(key) : null;
            if (!modelRate) continue;
            value += debugGraphAgentTokenBucketValue(bucket, {...modelRate, seconds: agentRate.seconds});
          }
        }
        return value;
      },
      hasData: bucket => {
        if (dimension === 'agent') {
          if (!(bucket?.agentTokenRates instanceof Map)) return false;
          return [...item.rawKeys].some(rawKey => {
            const tokenItem = bucket.agentTokenRates.get(rawKey);
            return Number(tokenItem?.samples || 0) > 0 || Number(tokenItem?.tokens || 0) > 0;
          });
        }
        return [...(bucket?.agentTokenRates?.values?.() || [])].some(agentRate => {
          const modelRate = agentRate?.modelRates instanceof Map ? agentRate.modelRates.get(key) : null;
          return Number(modelRate?.samples || 0) > 0 || Number(modelRate?.tokens || 0) > 0;
        });
      },
      sampleCount: bucket => {
        if (dimension === 'agent') {
          if (!(bucket?.agentTokenRates instanceof Map)) return 0;
          let samples = 0;
          for (const rawKey of item.rawKeys) {
            samples += Math.max(0, Number(bucket.agentTokenRates.get(rawKey)?.samples) || 0);
          }
          return samples;
        }
        let samples = 0;
        for (const agentRate of bucket?.agentTokenRates?.values?.() || []) {
          samples += Math.max(0, Number(agentRate?.modelRates?.get(key)?.samples) || 0);
        }
        return samples;
      },
    }));
}

function debugGraphAgentTokenSeriesDefs(buckets) {
  return debugGraphTokenSeriesDefs(buckets, 'agent');
}

function debugGraphStablePaletteIndex(identity, count) {
  const size = Math.max(1, Math.floor(Number(count) || 0));
  let hash = 2166136261;
  for (const character of String(identity || 'unknown')) {
    hash ^= character.codePointAt(0) || 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash % size;
}

function debugGraphVisualCombinations(patternCount = jsDebugGraphAgentTokenPatternCount, colorCount = jsDebugGraphAgentTokenColors.length, uniqueColorsFirst = false) {
  const normalizedColorCount = Math.max(1, Math.floor(Number(colorCount) || 0));
  const normalizedPatternCount = Math.max(1, Math.floor(Number(patternCount) || 0));
  const combinations = [];
  if (uniqueColorsFirst) {
    for (let colorIndex = 0; colorIndex < normalizedColorCount; colorIndex += 1) combinations.push([colorIndex, 0]);
    for (let patternIndex = 1; patternIndex < normalizedPatternCount; patternIndex += 1) {
      for (let colorIndex = 0; colorIndex < normalizedColorCount; colorIndex += 1) combinations.push([colorIndex, patternIndex]);
    }
    return combinations;
  }
  const pairedCount = Math.min(normalizedColorCount, normalizedPatternCount);
  for (let index = 0; index < pairedCount; index += 1) combinations.push([index, index]);
  for (let colorIndex = 0; colorIndex < normalizedColorCount; colorIndex += 1) {
    for (let patternIndex = 0; patternIndex < normalizedPatternCount; patternIndex += 1) {
      if (colorIndex === patternIndex && colorIndex < pairedCount) continue;
      combinations.push([colorIndex, patternIndex]);
    }
  }
  return combinations;
}

function debugGraphDisplayedTokenVisuals(items, identityForItem = item => item?.key) {
  const combinations = debugGraphVisualCombinations();
  return (items || []).map((item, index) => {
    const identity = identityForItem(item);
    const combinationIndex = index < combinations.length
      ? index
      : debugGraphStablePaletteIndex(identity, combinations.length);
    const [colorIndex, patternIndex] = combinations[combinationIndex];
    return {color: jsDebugGraphAgentTokenColors[colorIndex], colorIndex, patternIndex};
  });
}

const jsDebugGraphServiceLoadLinePatterns = Object.freeze(['solid', 'dash', 'dot', 'dash-dot', 'long-dash', 'dense-dot', 'long-short']);
// Daemons enter and leave retained buckets independently. Keep each assigned visual per metric for
// the page lifetime so another chart cannot consume its colors and one disappearing service cannot
// recolor later legend rows; reclaim absent slots only after that metric's combinations are used.
const jsDebugGraphServiceLoadVisualAssignments = new Map();

function debugGraphStableServiceLoadVisuals(items, metric = 'cpu') {
  const colors = jsDebugGraphAgentTokenColors;
  const combinations = debugGraphVisualCombinations(jsDebugGraphServiceLoadLinePatterns.length, colors.length, true);
  let assignments = jsDebugGraphServiceLoadVisualAssignments.get(metric);
  if (!assignments) {
    assignments = new Map();
    jsDebugGraphServiceLoadVisualAssignments.set(metric, assignments);
  }
  const activeKeys = new Set((items || []).map(([key]) => String(key)));
  if (assignments.size >= combinations.length) {
    for (const key of assignments.keys()) {
      if (!activeKeys.has(key)) assignments.delete(key);
      if (assignments.size < combinations.length) break;
    }
  }
  const used = new Set(assignments.values());
  return (items || []).map(([rawKey]) => {
    const key = String(rawKey);
    let combinationIndex = assignments.get(key);
    if (!Number.isFinite(combinationIndex)) {
      combinationIndex = debugGraphStablePaletteIndex(key, combinations.length);
      for (let candidate = 0; candidate < combinations.length; candidate += 1) {
        if (!used.has(candidate)) {
          combinationIndex = candidate;
          assignments.set(key, candidate);
          used.add(candidate);
          break;
        }
      }
    }
    const [colorIndex, patternIndex] = combinations[combinationIndex];
    return {color: colors[colorIndex], colorIndex, patternIndex};
  });
}

function debugGraphSelectedModelTokenBucketValue(bucket) {
  let total = 0;
  for (const agentRate of bucket?.agentTokenRates?.values?.() || []) {
    for (const rate of agentRate?.modelRates?.values?.() || []) total += debugGraphAgentTokenBucketValue(bucket, {...rate, seconds: agentRate.seconds});
  }
  return total;
}

function debugGraphModelTokenSeriesDefs(buckets) {
  return debugGraphTokenSeriesDefs(buckets, 'model');
}


function debugGraphClientMetricSeriesDefs(buckets) {
  const peerSeries = jsDebugGraphClientMetrics
    .filter(metric => !['api', 'sse'].includes(metric.key))
    .filter(metric => buckets.some(bucket => debugGraphOtherClientMetricBuckets(bucket, metric).length > 0))
    .map(metric => debugGraphClientSeriesDef(metric, {
      key: `client:${jsDebugGraphOtherClientsAverageId}:${metric.key}`,
      labelKey: 'debug.graph.series.otherClientsAverage',
      clientId: jsDebugGraphOtherClientsAverageId,
      clientAggregate: jsDebugGraphOtherClientsAverageAggregate,
      clientLinePattern: jsDebugGraphOtherClientsAverageLinePattern,
      color: metric.color || 'var(--bad)',
    }));
  const apiMetric = jsDebugGraphClientMetrics.find(metric => metric.key === 'api');
  const sseMetric = jsDebugGraphClientMetrics.find(metric => metric.key === 'sse');
  if (!apiMetric || !sseMetric || !buckets.some(bucket => debugGraphOtherClientMetricBuckets(bucket, apiMetric).length > 0)) return peerSeries;
  // API and SSE are two transports for the same request-rate comparison. A single red peer
  // line shows their summed per-client average rather than misleading parallel red averages.
  return [{
    key: `client:${jsDebugGraphOtherClientsAverageId}:apiSse`,
    chartMetricKey: 'api',
    metricKey: 'apiSse',
    cssKey: 'api',
    labelKey: 'debug.graph.series.otherClientsAverage',
    metricLabelKey: 'debug.graph.chart.clientApiSse',
    clientMetric: true,
    clientId: jsDebugGraphOtherClientsAverageId,
    clientAggregate: jsDebugGraphOtherClientsAverageAggregate,
    clientLinePattern: jsDebugGraphOtherClientsAverageLinePattern,
    unit: 'countPerSecond',
    color: 'var(--bad)',
    value: bucket => debugGraphOtherClientMetricAverage(bucket, apiMetric) + debugGraphOtherClientMetricAverage(bucket, sseMetric),
    hasData: bucket => debugGraphOtherClientMetricBuckets(bucket, apiMetric).length > 0,
  }, ...peerSeries];
}

function debugGraphProcessCpuSeriesDefs(buckets) {
  const processes = new Map();
  for (const bucket of buckets) {
    if (!(bucket.servers instanceof Map)) continue;
    for (const [processId, process] of bucket.servers.entries()) {
      if (Number(process?.cpuCount || 0) <= 0) continue;
      if (!processes.has(processId)) processes.set(processId, {label: debugDisplayProductLabel(process?.label || processId)});
    }
  }
  const currentPort = String(location.port || (location.protocol === 'https:' ? '443' : '80')).trim();
  const currentProcessId = `port:${currentPort}`;
  // Truthfulness: the exact serving `port:N` is ALWAYS the one solid series, even with zero
  // samples in this window (it renders as an honest gap). It is never dropped, a peer is never
  // promoted in its place, and there is no aggregate `cpu` fallback series.
  // Python's legacy web process uses a `port:N` owner and keeps an empty current
  // port line visible across a no-sample window. Go owns a named daemon process
  // instead; do not add an unrelated empty Python/web line beside it.
  const hasLegacyPortProcess = [...processes.keys()].some(key => String(key).startsWith('port:'));
  if (!processes.has(currentProcessId) && (!processes.size || hasLegacyPortProcess)) processes.set(currentProcessId, {label: currentProcessId});
  let peerIndex = 0;
  const definitions = [...processes.entries()]
    .sort((a, b) => a[1].label.localeCompare(b[1].label) || a[0].localeCompare(b[0]))
    .map(([processId, process]) => {
      const current = processId === currentProcessId;
      const legacyWebPort = String(processId).match(/^port:(\d+)$/);
      const displayLabel = debugDisplayProductLabel(legacyWebPort && process.label === processId
        ? (current ? 'yolomux.py (web)' : `yolomux.py (web) :${legacyWebPort[1]}`)
        : process.label);
      const color = current
        ? jsDebugGraphProcessCpuColors.current
        : jsDebugGraphProcessCpuColors.peers[peerIndex++ % jsDebugGraphProcessCpuColors.peers.length];
      return {
        key: `cpu:${processId}`,
        labelKey: 'debug.graph.series.processCpu',
        labelParams: {process: displayLabel},
        unit: 'percent',
        cssKey: 'cpu',
        chartMetricKey: 'cpu',
        processCpu: true,
        currentProcessCpu: current,
        processId,
        linePattern: current ? 'solid' : 'dot',
        color,
        value: bucket => debugGraphProcessCpuBucketValue(bucket, processId),
        hasData: bucket => debugGraphProcessCpuBucketHasData(bucket, processId),
      };
    });
  return definitions;
}

function debugGraphGpuDeviceSeriesDefs(buckets, metric) {
  const devices = new Map();
  for (const bucket of buckets) {
    const source = bucket.hostMetrics?.gpuDevices;
    if (!(source instanceof Map)) continue;
    for (const [key, item] of source.entries()) {
      if (Number(item?.samples || 0) <= 0) continue;
      devices.set(key, String(item.label || key));
    }
  }
  return [...devices.entries()]
    .sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]))
    .map(([deviceId, label], index) => ({
      key: `gpu:${metric}:${deviceId}`,
      label,
      descKey: 'debug.graph.series.gpuDevice.desc',
      descParams: {device: label, metric: metric === 'gpuMemory' ? t('debug.graph.chart.gpuMemory') : t('debug.graph.chart.gpuUtil')},
      unit: metric === 'gpuMemory' ? 'bytes' : 'percent',
      hostMetric: metric,
      gpuDeviceId: deviceId,
      color: jsDebugGraphGpuDeviceColors[index % jsDebugGraphGpuDeviceColors.length],
      value: bucket => debugGraphHostMetricBucketValue(bucket, {hostMetric: metric, gpuDeviceId: deviceId}),
      hasData: bucket => debugGraphHostMetricBucketHasData(bucket, {hostMetric: metric, gpuDeviceId: deviceId}),
      sampleCount: bucket => Number(debugGraphHostMetricBucketItem(bucket, {hostMetric: metric, gpuDeviceId: deviceId})?.samples || 0),
      // Same fix as the CPU/memory per-process series below: absence requires a real census of
      // this exact device, not merely "some GPU device somewhere had data this bucket".
      familyHasData: bucket => {
        const source = bucket?.hostMetrics?.gpuDevices;
        return source instanceof Map && source.size > 0 && !(Number(source.get(deviceId)?.samples || 0) > 0);
      },
      displayHoldMs: jsDebugGraphDisplayHoldExpiryMs.tenSecondGauge,
    }));
}

function debugGraphDiskUsageSeriesDefs(buckets) {
  const mounts = new Map();
  let latestSampledStart = -Infinity;
  for (const [index, bucket] of (buckets || []).entries()) {
    const hasCensusState = Number.isFinite(bucket?.hostMetrics?.diskInventoryStartMs);
    const entries = [...(bucket?.hostMetrics?.diskMounts?.entries?.() || [])]
      .filter(([, item]) => item?.inventory === true || (!hasCensusState && Number(item?.samples || 0) > 0));
    if (!entries.length) continue;
    const bucketStart = Number(bucket?.startMs);
    const sampledStart = Number.isFinite(bucketStart) ? bucketStart : index;
    if (sampledStart < latestSampledStart) continue;
    if (sampledStart > latestSampledStart) {
      mounts.clear();
      latestSampledStart = sampledStart;
    }
    for (const [key, item] of entries) {
      if (item?.inventory === true || (!hasCensusState && Number(item?.samples || 0) > 0)) {
        const samples = Number(item?.samples || 0);
        const usedPercent = samples > 0 ? Number(item.usedPercent || 0) / samples : NaN;
        const label = String(item.label || key);
        mounts.set(key, Number.isFinite(usedPercent) && usedPercent > 80 ? `${label} (${Math.round(usedPercent)}%)` : label);
      }
    }
  }
  return [...mounts.entries()]
    .sort((left, right) => left[1].localeCompare(right[1]) || left[0].localeCompare(right[0]))
    .map(([mountId, label], index) => ({
      key: `disk:${mountId}`, label, unit: 'percent', hostMetric: 'diskUsage', diskMountId: mountId,
      color: jsDebugGraphAgentTokenColors[index % jsDebugGraphAgentTokenColors.length],
      linePattern: jsDebugGraphServiceLoadLinePatterns[index % jsDebugGraphServiceLoadLinePatterns.length],
      value: bucket => {
        const item = bucket?.hostMetrics?.diskMounts?.get?.(mountId);
        const samples = Number(item?.samples || 0);
        return samples > 0 ? Number(item.usedPercent || 0) / samples : 0;
      },
      hasData: bucket => Number(bucket?.hostMetrics?.diskMounts?.get?.(mountId)?.samples || 0) > 0,
      sampleCount: bucket => Number(bucket?.hostMetrics?.diskMounts?.get?.(mountId)?.samples || 0),
      familyHasData: bucket => {
        const mounts = bucket?.hostMetrics?.diskMounts;
        return mounts instanceof Map && mounts.size > 0 && Number(mounts.get(mountId)?.samples || 0) <= 0;
      },
      displayHoldMs: jsDebugGraphDisplayHoldExpiryMs.minuteGauge,
    }));
}

const jsDebugGraphHostProcessVisualAssignments = Object.freeze({
  cpu: new Map(),
  memory: new Map(),
});

function debugGraphStableHostProcessVisuals(metric, displayed, colors) {
  const assignments = jsDebugGraphHostProcessVisualAssignments[metric];
  const activeKeys = new Set(displayed.map(([key]) => String(key)));
  const unassignedActiveCount = displayed.reduce(
    (count, [key]) => count + (assignments.has(String(key)) ? 0 : 1),
    0,
  );
  for (const key of assignments.keys()) {
    if (assignments.size + unassignedActiveCount <= colors.length) break;
    if (!activeKeys.has(key)) assignments.delete(key);
  }
  const used = new Set(assignments.values());
  return displayed.map(([rawKey]) => {
    const key = String(rawKey);
    let colorIndex = assignments.get(key);
    if (!Number.isFinite(colorIndex)) {
      const start = debugGraphStablePaletteIndex(`${metric}:${key}`, colors.length);
      colorIndex = start;
      for (let offset = 0; offset < colors.length; offset += 1) {
        const candidate = (start + offset) % colors.length;
        if (used.has(candidate)) continue;
        colorIndex = candidate;
        assignments.set(key, candidate);
        used.add(candidate);
        break;
      }
    }
    return {
      color: colors[colorIndex % colors.length],
      patternIndex: colorIndex % jsDebugGraphServiceLoadLinePatterns.length,
    };
  });
}

function debugGraphHostProcessSeriesDefs(buckets, metric) {
  const cpu = metric === 'cpu';
  const mapName = cpu ? 'cpuProcesses' : 'memoryProcesses';
  const valueKey = cpu ? 'totalPercent' : 'totalBytes';
  const limit = cpu ? 4 : 5;
  const keyPrefix = cpu ? 'cpuBinary' : 'memory';
  const unit = cpu ? 'percent' : 'bytes';
  const colors = cpu ? jsDebugGraphCpuProcessAreaColors : jsDebugGraphAgentTokenColors;
  const processes = new Map();
  for (const bucket of buckets) {
    const source = bucket.hostMetrics?.[mapName];
    if (!(source instanceof Map)) continue;
    for (const [key, item] of source.entries()) {
      if (Number(item?.samples || 0) <= 0) continue;
      const value = Number(item[valueKey] || 0) / Number(item.samples || 1);
      const current = processes.get(key);
      if (!current || value > current.peakValue) {
        const rawLabel = String(item.label || key);
        const goInstance = /^(yolomux|yomux)[-_]go-pid-(\d+)-[0-9a-f]{8}$/.exec(rawLabel);
        const label = goInstance ? `yomux-go (PID ${goInstance[2]})` : rawLabel;
        processes.set(key, {label: debugDisplayProductLabel(label), peakValue: value});
      }
    }
  }
  const displayed = [...processes.entries()]
    .sort((left, right) => right[1].peakValue - left[1].peakValue || left[0].localeCompare(right[0]))
    .slice(0, limit);
  const visuals = debugGraphStableHostProcessVisuals(metric, displayed, colors);
  return displayed.map(([hostProcessId, process], index) => ({
    key: `${keyPrefix}:${hostProcessId}`,
    label: process.label,
    unit,
    hostMetric: metric,
    hostProcessId,
    color: visuals[index].color,
    linePattern: jsDebugGraphServiceLoadLinePatterns[visuals[index].patternIndex % jsDebugGraphServiceLoadLinePatterns.length],
    value: bucket => debugGraphHostMetricBucketValue(bucket, {hostMetric: metric, hostProcessId}),
    hasData: bucket => debugGraphHostMetricBucketHasData(bucket, {hostMetric: metric, hostProcessId}),
    sampleCount: bucket => Number(debugGraphHostMetricBucketItem(bucket, {hostMetric: metric, hostProcessId})?.samples || 0),
    // A held per-process gauge may only be cleared by a real census of THIS process family that
    // did not include this process -- not by "the system-memory/CPU family had any data this
    // bucket", which is true on almost every bucket regardless of whether THIS sparse process was
    // re-sampled. That conflation cleared the hold on ordinary system-memory-only buckets, so a
    // process with 5-minute sample cadence held for a beat then dropped to a synthetic zero every
    // bucket in between -- the sawtooth in the Memory pressure chart. Absence must come from the
    // same per-process map this series reads (`bucket.hostMetrics[mapName]`): non-empty (a real
    // census ran this bucket) and missing this exact `hostProcessId` (that census did not find it).
    familyHasData: bucket => debugGraphHostProcessFamilyHasData(
      bucket,
      mapName,
      hostProcessId,
      cpu ? 'processCensusIncompleteCpu' : 'processCensusIncompleteMemory',
    ),
    familyHasUnknownData: bucket => debugGraphHostProcessFamilyHasUnknownData(
      bucket,
      mapName,
      hostProcessId,
      cpu ? 'processCensusIncompleteCpu' : 'processCensusIncompleteMemory',
    ),
    ...(cpu ? {cpuBinary: true} : {displayHoldMs: jsDebugGraphDisplayHoldExpiryMs.minuteGauge}),
  }));
}

function debugGraphServiceLoadAxisDescriptor(group, plotSeries, lineSeries) {
  const values = [...plotSeries, ...lineSeries].flatMap(debugGraphSeriesPlotValues);
  return debugGraphSpikeCompressedAxisDescriptor(group, values);
}

function debugGraphMemoryProcessSeriesDefs(buckets) {
  return debugGraphHostProcessSeriesDefs(buckets, 'memory');
}

function debugGraphCpuProcessSeriesDefs(buckets) {
  return debugGraphHostProcessSeriesDefs(buckets, 'cpu');
}

function debugGraphHostMetricSeriesDefs(buckets) {
  return [
    ...debugGraphCpuProcessSeriesDefs(buckets),
    ...debugGraphMemoryProcessSeriesDefs(buckets),
    ...debugGraphGpuDeviceSeriesDefs(buckets, 'gpuUtil'),
    ...debugGraphGpuDeviceSeriesDefs(buckets, 'gpuMemory'),
    ...debugGraphDiskUsageSeriesDefs(buckets),
  ];
}

function normalizedDebugGraphServiceLoadMode(value) {
  return debugGraphServiceLoadModes.includes(value) ? value : 'avg';
}

const debugGraphServiceLoadModes = Object.freeze(['avg', 'max', 'min']);

function normalizedDebugGraphServiceLoadPreference(value) {
  return debugGraphServiceLoadModes.includes(value) || value === 'auto' ? value : 'auto';
}

// Runtime owners are in-process work, not extra Unix daemons. They share the
// Daemons load renderer so the chart can show the measured collector breakdown
// without changing the roster's process ownership contract.
function debugGraphServiceLoadLabel(source) {
  const labels = {
    'runtime:stats_lifecycle': 'stats lifecycle (goroutine, in-process)',
    'runtime:agent_tokens': 'agent token collector (goroutine, in-process)',
    'runtime:agent_status': 'agent status collector (goroutine, in-process)',
    'runtime:host_collector:cpu': 'host CPU collector (runtime occupancy)',
    'runtime:host_collector:system_memory': 'host memory collector (runtime occupancy)',
    'runtime:host_collector:gpu': 'host GPU collector (runtime occupancy)',
  };
  if (labels[source]) return debugDisplayProductLabel(labels[source]);
  const goPrefix = ['yomux-go', 'yolomux-go'].find(prefix => source === prefix || source.startsWith(`${prefix}:`));
  if (goPrefix === 'yolomux-go' && source === goPrefix) return 'yomux-go (legacy process; identity unavailable)';
  if (goPrefix === 'yomux-go' && source === goPrefix) return 'yomux-go (process; identity unavailable)';
  if (goPrefix && source.startsWith(`${goPrefix}:process:`)) {
    const parts = source.split(':');
    const pid = Number(parts[2]);
    const port = Number(parts[3]);
    const parentPid = Number(parts[4]);
    let executable = parts[5] || goPrefix;
    try { executable = decodeURIComponent(executable.replace(/\+/g, ' ')); } catch (_) { /* Preserve malformed historical labels. */ }
    const name = executable.split('/').pop() || goPrefix;
    const details = [`PID ${pid}`];
    if (port > 0) details.push(`port ${port}`);
    if (parentPid > 0) details.push(`PPID ${parentPid}`);
    return debugDisplayProductLabel(`${name} (${details.join(', ')})`);
  }
  if (goPrefix && source.startsWith(`${goPrefix}:thread:`)) {
    return `Go OS thread ${source.slice(`${goPrefix}:thread:`.length).split(':', 1)[0]}`;
  }
  if (goPrefix && source.startsWith(`${goPrefix}:child:`)) {
    return `Go child process ${source.slice(`${goPrefix}:child:`.length).split(':', 1)[0]}`;
  }
  if (source.startsWith('runtime:agent_tokens:opencode:')) {
    return `OpenCode ${source.slice('runtime:agent_tokens:opencode:'.length)} (goroutine, in-process)`;
  }
  return debugDisplayProductLabel(source);
}

function debugGraphDefaultServiceLoadMode(buckets) {
  return (buckets || []).some(bucket => Number(bucket?.durationMs || 0) >= 60000) ? 'max' : 'avg';
}

function debugGraphServiceLoadMetric(group = null) {
  return group?.serviceMetric === 'rss' ? 'rss' : 'cpu';
}

function debugGraphServiceLoadSampleCount(item, metric = 'cpu') {
  return Number(item?.[metric === 'rss' ? 'rssSamples' : 'cpuSamples'] || 0);
}

function debugGraphVisibleServiceLoadItems(buckets, group = null) {
  const metric = debugGraphServiceLoadMetric(group);
  const items = [];
  for (const bucket of buckets || []) {
    for (const [key, item] of bucket?.hostMetrics?.serviceLoad?.entries?.() || []) {
      // Old retained buckets contain the synthetic web row. Its PID is already shown by CPU.
      if (key === 'web' || debugGraphServiceLoadSampleCount(item, metric) <= 0) continue;
      const runtimeKey = String(key);
      if (group?.runtimeOnly === true && !runtimeKey.startsWith('runtime:')) continue;
      // Earlier collectors exported nested phases beside their parent. Keep those history
      // buckets out of the stacked chart even though current samples omit the duplicates.
      if (group?.runtimeOnly === true && (runtimeKey.startsWith('runtime:stats_lifecycle:') || runtimeKey.startsWith('runtime:agent_tokens:opencode'))) continue;
      if (group?.processOnly === true && String(key).startsWith('runtime:')) continue;
      items.push([key, item]);
    }
  }
  return items;
}

function debugGraphServiceLoadRangeAvailable(buckets, group = null) {
  let sampled = 0;
  for (const [, item] of debugGraphVisibleServiceLoadItems(buckets, group)) {
    sampled += 1;
    if (item.cpuRangeAvailable !== true) return false;
  }
  return sampled > 0;
}

function debugGraphServiceLoadEffectiveMode(buckets, mode = debugRuntimeState.serviceLoadMode, group = null) {
  const preferred = normalizedDebugGraphServiceLoadPreference(mode);
  const normalized = preferred === 'auto' ? debugGraphDefaultServiceLoadMode(buckets) : preferred;
  return normalized === 'avg' || debugGraphServiceLoadRangeAvailable(buckets, group) ? normalized : 'avg';
}

function debugGraphServiceLoadValue(item, mode = debugRuntimeState.serviceLoadMode) {
  const samples = Number(item?.cpuSamples || 0);
  if (samples <= 0) return 0;
  const normalized = normalizedDebugGraphServiceLoadMode(mode);
  if (normalized === 'max' && item.cpuRangeAvailable === true) return Math.max(0, Number(item.cpuMaxPercent || 0));
  if (normalized === 'min' && item.cpuRangeAvailable === true) return Math.max(0, Number(item.cpuMinPercent || 0));
  return Math.max(0, Number(item.cpuTotalPercent || 0)) / samples;
}

function debugGraphServiceMemoryValue(item) {
  const samples = Number(item?.rssSamples || 0);
  if (samples <= 0) return 0;
  return Math.max(0, Number(item?.rssTotalBytes || 0)) / samples;
}

function debugGraphServiceLoadSeriesDefs(buckets, group = null) {
  const metric = debugGraphServiceLoadMetric(group);
  const memory = metric === 'rss';
  const mode = debugGraphServiceLoadEffectiveMode(buckets, undefined, group);
  const services = new Map();
  for (const [key, item] of debugGraphVisibleServiceLoadItems(buckets, group)) {
    services.set(key, debugDisplayProductLabel(item.label || key));
  }
  const items = [...services.entries()].sort((left, right) => left[1].localeCompare(right[1]) || left[0].localeCompare(right[0]));
  const visuals = debugGraphStableServiceLoadVisuals(items, metric);
  return items.map(([key, label], index) => ({
    key: `${memory ? 'serviceMemory' : 'serviceLoad'}:${key}`, label, unit: memory ? 'bytes' : (group?.runtimeOnly === true ? 'runtimeOccupancy' : 'percent'), serviceLoad: true, serviceMetric: metric,
    runtimeDetail: false,
    color: visuals[index].color, patternIndex: visuals[index].patternIndex, linePattern: jsDebugGraphServiceLoadLinePatterns[visuals[index].patternIndex],
    value: bucket => {
      const item = bucket?.hostMetrics?.serviceLoad?.get?.(key);
      return memory ? debugGraphServiceMemoryValue(item) : debugGraphServiceLoadValue(item, mode);
    },
    hasData: bucket => debugGraphServiceLoadSampleCount(bucket?.hostMetrics?.serviceLoad?.get?.(key), metric) > 0,
    sampleCount: bucket => debugGraphServiceLoadSampleCount(bucket?.hostMetrics?.serviceLoad?.get?.(key), metric),
    // Same fix as the CPU/memory per-process series: absence requires a real census that covered
    // THIS service and did not find it, not merely "some service had data this bucket".
    familyHasData: bucket => {
      const source = bucket?.hostMetrics?.serviceLoad;
      return source instanceof Map && source.size > 0 && !(debugGraphServiceLoadSampleCount(source.get(key), metric) > 0);
    },
    displayHoldMs: jsDebugGraphDisplayHoldExpiryMs.tenSecondGauge,
  }));
}

function debugGraphDisplayHoldOutage(bucket) {
  return Number(bucket?.disconnectedMs || 0) > 0;
}

function debugGraphProjectSeriesSamples(def, buckets) {
  const holdMs = Math.max(0, Number(def?.displayHoldMs) || 0);
  const values = [];
  const hasDataValues = [];
  const observedDataValues = [];
  const censusGapValues = [];
  const provenanceValues = [];
  let heldSample = null;
  for (const [index, bucket] of (buckets || []).entries()) {
    const value = def.value(bucket);
    const observed = def.hasData(bucket) === true;
    if (observed) {
      const bucketStartMs = Number(bucket?.startMs) || 0;
      const requestedSampleTimeMs = typeof def.sampleTimeMs === 'function' ? Number(def.sampleTimeMs(bucket)) : NaN;
      const sampleTimeMs = Number.isFinite(requestedSampleTimeMs) ? requestedSampleTimeMs : bucketStartMs;
      const requestedSampleCount = typeof def.sampleCount === 'function' ? Number(def.sampleCount(bucket)) : 1;
      const sampleCount = Number.isFinite(requestedSampleCount) ? Math.max(0, requestedSampleCount) : 0;
      const provenance = {
        sampleTimeMs,
        sampleCount,
        sourceBucketStartMs: bucketStartMs,
        sourceBucketDurationMs: Math.max(jsDebugGraphRawBucketMs, Number(bucket?.durationMs) || jsDebugGraphRawBucketMs),
        sourceIndex: index,
        expiresAtMs: holdMs > 0 ? sampleTimeMs + holdMs : sampleTimeMs,
        held: false,
      };
      values.push(value);
      hasDataValues.push(true);
      observedDataValues.push(true);
      censusGapValues.push(false);
      provenanceValues.push(provenance);
      heldSample = holdMs > 0 ? {value, provenance} : null;
      continue;
    }
    const familyUnknown = typeof def.familyHasUnknownData === 'function' && def.familyHasUnknownData(bucket) === true;
    const familyObserved = typeof def.familyHasData === 'function' && def.familyHasData(bucket) === true;
    censusGapValues.push(familyObserved);
    if (familyUnknown || familyObserved || debugGraphDisplayHoldOutage(bucket)) heldSample = null;
    const bucketStartMs = Number(bucket?.startMs) || 0;
    const bucketDurationMs = Math.max(jsDebugGraphRawBucketMs, Number(bucket?.durationMs) || jsDebugGraphRawBucketMs);
    const bucketEndMs = bucketStartMs + bucketDurationMs;
    const held = !familyUnknown && heldSample && bucketStartMs >= heldSample.provenance.sampleTimeMs
      && bucketEndMs <= heldSample.provenance.expiresAtMs;
    values.push(held ? heldSample.value : value);
    hasDataValues.push(Boolean(held));
    observedDataValues.push(false);
    provenanceValues.push(held ? {...heldSample.provenance, held: true} : null);
  }
  return {values, hasDataValues, observedDataValues, censusGapValues, provenanceValues};
}

function debugGraphSeriesData(buckets) {
  const times = buckets.map(bucket => Number(bucket.startMs) || 0);
  const durations = buckets.map(bucket => Math.max(jsDebugGraphRawBucketMs, Number(bucket.durationMs) || jsDebugGraphRawBucketMs));
  const defs = [...jsDebugGraphSeries, ...debugGraphClientMetricSeriesDefs(buckets), ...debugGraphProcessCpuSeriesDefs(buckets), ...debugGraphHostMetricSeriesDefs(buckets), ...jsDebugGraphDaemonsSeriesGroups.flatMap(group => debugGraphServiceLoadSeriesDefs(buckets, group)), ...debugGraphAgentTokenSeriesDefs(buckets), ...debugGraphModelTokenSeriesDefs(buckets)];
  return defs.map(def => {
    const localizedDef = {...def, label: debugGraphLocalizedLabel(def)};
    const {values, hasDataValues, observedDataValues, censusGapValues, provenanceValues} = debugGraphProjectSeriesSamples(def, buckets);
    const colorValues = typeof def.colorValue === 'function' ? buckets.map(bucket => def.colorValue(bucket)) : null;
    const sampleValues = values.filter((_value, index) => observedDataValues[index]);
    const sampleTimes = provenanceValues
      .filter((_provenance, index) => observedDataValues[index])
      .map(provenance => provenance.sampleTimeMs);
    const samples = sampleValues.length;
    const displayValues = values.filter((_value, index) => hasDataValues[index]);
    const displaySamples = displayValues.length;
    const max = Math.max(0, ...displayValues);
    const current = displayValues.length ? displayValues[displayValues.length - 1] : 0;
    const movingAverageSamples = Number(def.movingAverageSamples || 0);
    const movingAverageValues = movingAverageSamples > 0 ? debugGraphMovingAverageValues(sampleValues, movingAverageSamples) : [];
    return {
      ...localizedDef,
      values,
      times,
      durations,
      hasDataValues,
      observedDataValues,
      censusGapValues,
      provenanceValues,
      colorValues,
      movingAverageValues,
      movingAverageTimes: sampleTimes,
      movingAverageSamples,
      max,
      current,
      samples,
      displaySamples,
    };
  });
}

function debugGraphResolutionLabelHtml(nowMs = Date.now(), {focusKey = ''} = {}) {
  const domain = debugGraphDomain(nowMs);
  syncDebugGraphResolutionOverride(nowMs, {persist: true, domain});
  const resolutionSeconds = debugGraphRenderedResolutionSeconds(nowMs);
  const availableChoices = debugGraphAvailableResolutionChoices(domain, nowMs);
  const overrideSeconds = Number(debugRuntimeState.graphResolutionOverrideSeconds) || 0;
  const focusAttr = focusKey ? ` data-js-debug-system-focus-key="${esc(focusKey)}"` : '';
  return `<label class="js-debug-resolution-label" data-js-debug-resolution data-js-debug-resolution-seconds="${esc(resolutionSeconds)}">${esc(t('debug.graph.control.resolution', {resolution: `${resolutionSeconds}s`}))}<select data-js-debug-resolution-override aria-label="${esc(t('debug.graph.control.resolution', {resolution: `${resolutionSeconds}s`}))}"${focusAttr}><option value="0"${overrideSeconds === 0 ? ' selected' : ''}>AUTO</option>${availableChoices.map(value => `<option value="${value}"${overrideSeconds === value ? ' selected' : ''}>${value}s</option>`).join('')}</select></label>`;
}

function debugGraphRangeControlsHtml(nowMs = Date.now(), {idPrefix = '', focusKeyPrefix = ''} = {}) {
  const activeRange = activeJsDebugGraphRangeSeconds(nowMs);
  const options = debugGraphAvailableRangeOptions(nowMs);
  if (!options.length) return '';
  const sliderId = `js-debug-range-options${idPrefix ? `-${idPrefix}` : ''}`;
  const sliderFocusAttr = focusKeyPrefix ? ` data-js-debug-system-focus-key="${esc(`${focusKeyPrefix}-range`)}"` : '';
  const resetFocusAttr = focusKeyPrefix ? ` data-js-debug-system-focus-key="${esc(`${focusKeyPrefix}-range-reset`)}"` : '';
  const value = jsDebugGraphRangeOptionIndex(activeRange, nowMs);
  const zoomed = debugGraphZoomDomainValid();
  const domain = debugGraphDomain(nowMs);
  const fullRangeLabel = zoomed ? debugGraphCostRangeText(domain) : '';
  const rangeLabel = zoomed ? debugGraphCompactRangeText(domain) : jsDebugGraphRangeLabel(activeRange, nowMs);
  const resetLabel = debugGraphZoomResetLabel();
  return `<div class="js-debug-range-slider-control${zoomed ? ' js-debug-range-slider-control--zoomed' : ''}" data-js-debug-range-control>
    ${zoomed ? `<button type="button" class="js-debug-zoom-reset" data-js-debug-zoom-reset aria-label="${esc(resetLabel)}"${resetFocusAttr}>${esc(resetLabel)}</button>` : ''}
    ${debugGraphRangePrefixVisible(zoomed) ? `<span class="js-debug-range-prefix" aria-hidden="true">${esc(debugGraphRangePrefixText())}</span>` : ''}
    <input class="js-debug-range-slider" type="range" min="0" max="${esc(Math.max(0, options.length - 1))}" step="any" value="${esc(value)}" list="${esc(sliderId)}" data-js-debug-range-slider aria-label="${esc(t('debug.graph.control.timeRange'))}"${sliderFocusAttr}${zoomed ? ' disabled aria-disabled="true"' : ''}>
    <datalist id="${esc(sliderId)}">${options.map((option, index) => `<option value="${esc(index)}" label="${esc(option.label)}" data-js-debug-range="${esc(option.seconds)}"></option>`).join('')}</datalist>
    <span class="js-debug-range-label${zoomed ? ' js-debug-range-label--zoomed' : ''}" data-js-debug-range-label${zoomed ? ` title="${esc(fullRangeLabel)}"` : ''}>${esc(rangeLabel)}</span>
  </div>`;
}

function debugGraphZoomResetLabel() {
  return `${t('common.reset')} ${t('debug.graph.control.zoom')}`;
}

function debugGraphRangePrefixText() {
  return t('debug.graph.control.timeRange');
}

function debugGraphRangePrefixVisible(zoomed) {
  return !zoomed;
}

function debugGraphChartToggleControlsHtml() {
  return `<details class="js-debug-chart-toggle-control" data-js-debug-chart-menu>
    <summary aria-label="${esc(t('debug.graph.control.charts'))}">${esc(t('debug.graph.control.charts'))}</summary>
    <div class="js-debug-chart-toggle-menu" role="group" aria-label="${esc(t('debug.graph.control.charts'))}">
    ${jsDebugGraphChartControlItems.map(group => {
      const label = debugGraphLocalizedLabel(group);
      const visible = debugGraphChartVisible(group.key);
      return `<label title="${esc(label)}"><input type="checkbox" data-js-debug-chart-toggle="${esc(group.key)}"${visible ? ' checked' : ''}>${esc(label)}</label>`;
    }).join('')}
    </div>
  </details>`;
}

function debugGraphLayoutControlsHtml() {
  return `<div class="js-debug-chart-layout-control" role="group" aria-label="${esc(t('debug.graph.control.size'))}"><span>${esc(t('debug.graph.control.size'))}:</span>${['AUTO', 'S', 'M', 'L', 'MAX'].map((label, value) => `<button type="button" data-js-debug-chart-layout="${value}" aria-pressed="${debugRuntimeState.graphChartLayout === value ? 'true' : 'false'}">${label}</button>`).join('')}</div>`;
}

function debugGraphRangeResolutionControlsHtml(nowMs = Date.now(), {idPrefix = '', focusKeyPrefix = ''} = {}) {
  return `<div class="js-debug-range-resolution-controls">${debugGraphRangeControlsHtml(nowMs, {idPrefix, focusKeyPrefix})}${debugGraphResolutionLabelHtml(nowMs, {focusKey: focusKeyPrefix ? `${focusKeyPrefix}-resolution` : ''})}</div>`;
}

function debugGraphServiceLoadModeLabel(mode) {
  return t(`debug.graph.serviceLoad.mode.${normalizedDebugGraphServiceLoadMode(mode)}`);
}

function debugGraphServiceLoadModeControlsHtml(buckets = [], group = null) {
  const rangeAvailable = debugGraphServiceLoadRangeAvailable(buckets, group);
  const selected = debugGraphServiceLoadEffectiveMode(buckets, undefined, group);
  const label = t('debug.graph.chart.serversLoad');
  return `<fieldset class="js-debug-service-load-mode-control" role="radiogroup" aria-label="${esc(label)}">${debugGraphServiceLoadModes.map(mode => {
    const checked = mode === selected;
    const disabled = mode !== 'avg' && !rangeAvailable;
    return `<label class="preferences-radio"><input type="radio" name="js-debug-service-load-mode" value="${esc(mode)}" data-js-debug-service-load-mode="${esc(mode)}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''} aria-checked="${checked ? 'true' : 'false'}" aria-disabled="${disabled ? 'true' : 'false'}"><span>${esc(debugGraphServiceLoadModeLabel(mode))}</span></label>`;
  }).join('')}</fieldset>`;
}

let jsDebugAgentHistoryRefill = null;

function ensureJsDebugAgentHistoryRefill() {
  if (jsDebugAgentHistoryRefill || readOnlyMode) return jsDebugAgentHistoryRefill;
  const client = jsDebugCurrentStatsClientState.client;
  if (client?.controller?.()?.capabilities?.()?.agent_history_refill !== true) return null;
  jsDebugAgentHistoryRefill = debugGraphStatsCurrentModule().createAgentHistoryRefill({
    fetch: apiFetch,
    confirm: showFileEditorDecisionDialog,
    onChange() {
      for (const control of document.querySelectorAll('[data-js-debug-refill-controls]')) control.innerHTML = jsDebugAgentHistoryRefill.html();
      refreshDebugPanelsFromEvents({force: true});
      renderYoCostPanels({force: true});
    },
    onRefilled() { void client.retry(); },
  });
  jsDebugAgentHistoryRefill.start();
  return jsDebugAgentHistoryRefill;
}

function debugGraphRefillControlsHtml() {
  return `<div data-js-debug-refill-controls>${jsDebugAgentHistoryRefill?.html() || ''}</div>`;
}

function debugGraphControlsHtml(nowMs = Date.now()) {
  return `<div class="js-debug-graph-controls">
    ${debugGraphChartToggleControlsHtml()}
    ${debugGraphLayoutControlsHtml()}
    ${debugGraphRangeResolutionControlsHtml(nowMs)}
  </div>`;
}

function debugGraphLocalDateKey(ms) {
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((value, index) => String(value).padStart(index === 0 ? 4 : 2, '0'))
    .join('-');
}

function debugGraphTimeLabel(ms, {includeDate = false, includeSeconds = !includeDate} = {}) {
  if (!Number.isFinite(ms)) return '';
  if (typeof localizedDateTimeFormat === 'function') {
    const options = includeDate
      ? {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'}
      : {hour: '2-digit', minute: '2-digit'};
    if (includeSeconds) options.second = '2-digit';
    const localized = localizedDateTimeFormat(ms / 1000, options);
    if (localized) return localized;
  }
  const date = new Date(ms);
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  const time = includeSeconds ? `${hours}:${minutes}:${seconds}` : `${hours}:${minutes}`;
  return includeDate ? `${debugGraphLocalDateKey(ms)} ${time}` : time;
}

function debugGraphExactTimeLabel(ms) {
  if (!Number.isFinite(ms)) return '';
  const localized = localizedDateTimeFormat(ms / 1000, {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  return localized || debugGraphTimeLabel(ms, {includeDate: true, includeSeconds: true});
}

function debugGraphSeriesTimeMs(series, index) {
  const times = Array.isArray(series.times) ? series.times : [];
  const value = Number(times[index]);
  return Number.isFinite(value) ? value : NaN;
}

function debugGraphPolylinePoints(values, times, chartMax, domain, hasDataValues = null) {
  return debugGraphPolylinePointSegments(values, times, chartMax, domain, hasDataValues).map(segment => segment.join(' ')).join(' ');
}

// True when [startMs, endMs) overlaps any genuine no-data range (a real
// coverage/communication hole), so the line should BREAK there instead of
// bridging it. Everything not inside such a range is treated as covered — the
// line stays continuous across it even when the recorded resolution is coarser
// than the display (linear interpolation between the surrounding real samples).
function debugGraphTimeInNoDataRange(noDataRanges, startMs, endMs) {
  if (!Array.isArray(noDataRanges) || !noDataRanges.length) return false;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return false;
  return noDataRanges.some(range => Number(range?.startMs) < endMs && Number(range?.endMs) > startMs);
}

function debugGraphPolylinePointSegments(values, times, chartMax, domain, hasDataValues = null, durations = [], gapThresholdMs = 0, logScale = false, noDataRanges = null, observedValues = null, censusGapValues = null) {
  // Coverage-aware breaking: when a genuine no-data range list is supplied, an
  // empty display cell never breaks the line on its own (a covered-but-coarser
  // span reads as one continuous, linearly interpolated line). The line breaks
  // only where a real recorded gap lies between two samples. Without a range
  // list, fall back to the legacy time-threshold behavior.
  const rangeBreak = Array.isArray(noDataRanges);
  const segments = [];
  let current = [];
  let previousDataEndMs = NaN;
  values.forEach((value, index) => {
    const timeMs = Number(times[index]);
    const durationMs = Math.max(jsDebugGraphRawBucketMs, Number(durations[index]) || jsDebugGraphRawBucketMs);
    // A HELD (carried-forward, non-observed) value that lands inside a genuine
    // no-data range is dropped and ends the run, so a held gauge can never leak a
    // flat line through a real recorded hole. A genuinely OBSERVED sample is always
    // drawable — coverage never erases a real measurement, it only stops the fill.
    const observed = !observedValues || observedValues[index] === true;
    const heldInNoData = rangeBreak && !observed && hasDataValues && hasDataValues[index] === true
      && debugGraphTimeInNoDataRange(noDataRanges, timeMs, Number.isFinite(timeMs) ? timeMs + durationMs : timeMs + 1);
    if ((hasDataValues && hasDataValues[index] !== true) || heldInNoData) {
      if (current.length && (censusGapValues?.[index] === true || heldInNoData || (!rangeBreak && gapThresholdMs <= 0))) {
        segments.push(current);
        current = [];
      }
      return;
    }
    const breakHere = current.length && (rangeBreak
      ? debugGraphTimeInNoDataRange(noDataRanges, previousDataEndMs, timeMs)
      : (gapThresholdMs > 0 && Number.isFinite(previousDataEndMs) && Number.isFinite(timeMs) && timeMs - previousDataEndMs >= gapThresholdMs));
    if (breakHere) {
      segments.push(current);
      current = [];
    }
    current.push(debugGraphPointForValue(value, timeMs, chartMax, domain, logScale).join(','));
    previousDataEndMs = Number.isFinite(timeMs) ? timeMs + durationMs : NaN;
  });
  if (current.length) segments.push(current);
  return segments;
}

function debugGraphPointForValue(value, timeMs, chartMax, domain, logScale = false) {
  const startMs = Number(domain?.startMs);
  const endMs = Number(domain?.endMs);
  const spanMs = Math.max(1, endMs - startMs);
  const rawX = Number.isFinite(Number(timeMs)) && Number.isFinite(startMs) && Number.isFinite(endMs)
    ? ((Number(timeMs) - startMs) / spanMs) * jsDebugGraphGeometry.width
    : jsDebugGraphGeometry.width;
  const x = Math.max(0, Math.min(jsDebugGraphGeometry.width, rawX));
  const y = debugGraphPlotYForValue(value, chartMax, logScale);
  return [x.toFixed(1), y.toFixed(1)];
}

function debugGraphPlotYForValue(value, chartMax, logScale = false) {
  const max = Math.max(Number(chartMax) || 0, 1);
  const rawValue = Math.max(0, Number(value) || 0);
  let normalized;
  if (logScale?.mode === 'broken-linear') {
    const threshold = Math.max(1, Math.min(max, Number(logScale.threshold) || max));
    const upperFraction = Math.max(0.1, Math.min(0.3, Number(logScale.upperFraction) || 0.18));
    normalized = rawValue <= threshold || max <= threshold
      ? (rawValue / threshold) * (1 - upperFraction)
      : (1 - upperFraction) + (((rawValue - threshold) / (max - threshold)) * upperFraction);
    normalized = Math.max(0, Math.min(1, normalized));
  } else {
    normalized = logScale === true
      ? Math.max(0, Math.min(1, Math.log1p(rawValue) / Math.log1p(max)))
      : Math.max(0, Math.min(1, rawValue / max));
  }
  return jsDebugGraphGeometry.plotTop + ((1 - normalized) * jsDebugGraphGeometry.plotHeight);
}

function debugGraphXForTime(timeMs, domain) {
  const startMs = Number(domain?.startMs);
  const endMs = Number(domain?.endMs);
  const spanMs = Math.max(1, endMs - startMs);
  if (!Number.isFinite(Number(timeMs)) || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return 0;
  return Math.max(0, Math.min(jsDebugGraphGeometry.width, ((Number(timeMs) - startMs) / spanMs) * jsDebugGraphGeometry.width));
}

function debugGraphDisconnectedRanges(buckets, domain) {
  const domainStart = Number(domain?.startMs);
  const domainEnd = Number(domain?.endMs);
  if (!Number.isFinite(domainStart) || !Number.isFinite(domainEnd) || domainEnd <= domainStart) return [];
  const ranges = [];
  for (const bucket of buckets || []) {
    const startMs = Number(bucket?.startMs);
    const durationMs = Math.max(jsDebugGraphRawBucketMs, Number(bucket?.durationMs) || jsDebugGraphRawBucketMs);
    // EventSource can reconnect while ordinary API requests still succeed. A stream reconnect is
    // useful telemetry, but it is not a full client outage and must not paint over real latency.
    if (debugGraphCurrentClientCommunicationCount(bucket) > 0) continue;
    const disconnectedMs = Math.min(durationMs, Math.max(0, debugGraphCurrentClientDisconnectedMs(bucket)));
    if (!Number.isFinite(startMs) || disconnectedMs <= 0) continue;
    const rangeStart = Math.max(domainStart, startMs);
    const rangeEnd = Math.min(domainEnd, startMs + disconnectedMs);
    if (rangeEnd <= rangeStart) continue;
    ranges.push({startMs: rangeStart, endMs: rangeEnd});
  }
  return debugGraphMergeTimeRanges(ranges, domain)
    .map(range => ({...range, disconnectedMs: range.endMs - range.startMs}));
}

function debugGraphDisconnectedRectsHtml(buckets, domain, ranges = null) {
  const disconnectedRanges = Array.isArray(ranges) ? ranges : debugGraphDisconnectedRanges(buckets, domain);
  return disconnectedRanges.map((range, index) => {
    const x1 = debugGraphXForTime(range.startMs, domain);
    const x2 = debugGraphXForTime(range.endMs, domain);
    const width = Math.max(1.5, x2 - x1);
    const title = t('debug.graph.badConnection', {duration: debugGraphTerseTimeText(range.disconnectedMs)});
    return debugGraphPlotOverlayRectHtml('js-debug-disconnected-range', 'data-js-debug-disconnected-range', index, x1, width, title);
  }).join('');
}

function debugGraphBucketRanges(buckets) {
  return (buckets || [])
    .map(bucket => {
      const startMs = Number(bucket?.startMs);
      const durationMs = Math.max(jsDebugGraphRawBucketMs, Number(bucket?.durationMs) || jsDebugGraphRawBucketMs);
      return Number.isFinite(startMs) ? {bucket, startMs, endMs: startMs + durationMs, durationMs} : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.startMs - b.startMs);
}

function debugGraphMergeTimeRanges(ranges, domain = null) {
  const domainStart = Number(domain?.startMs);
  const domainEnd = Number(domain?.endMs);
  const hasDomain = Number.isFinite(domainStart) && Number.isFinite(domainEnd) && domainEnd > domainStart;
  const normalized = (ranges || [])
    .map(range => {
      const rawStart = Number(range?.startMs);
      const rawEnd = Number(range?.endMs);
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawEnd <= rawStart) return null;
      const startMs = hasDomain ? Math.max(domainStart, rawStart) : rawStart;
      const endMs = hasDomain ? Math.min(domainEnd, rawEnd) : rawEnd;
      return endMs > startMs ? {startMs, endMs} : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged = [];
  for (const range of normalized) {
    const previous = merged.at(-1);
    if (previous && range.startMs <= previous.endMs + 1) previous.endMs = Math.max(previous.endMs, range.endMs);
    else merged.push({...range});
  }
  return merged;
}

function debugGraphComplementTimeRanges(ranges, domain) {
  const domainStart = Number(domain?.startMs);
  const domainEnd = Number(domain?.endMs);
  if (!Number.isFinite(domainStart) || !Number.isFinite(domainEnd) || domainEnd <= domainStart) return [];
  const gaps = [];
  let cursor = domainStart;
  for (const range of debugGraphMergeTimeRanges(ranges, domain)) {
    if (range.startMs > cursor) gaps.push({startMs: cursor, endMs: range.startMs});
    cursor = Math.max(cursor, range.endMs);
  }
  if (cursor < domainEnd) gaps.push({startMs: cursor, endMs: domainEnd});
  return gaps;
}

function debugGraphCurrentClientSeriesItems(seriesItems) {
  const items = Array.isArray(seriesItems) ? seriesItems.filter(Boolean) : [];
  const currentClientItems = items.filter(series => series.clientMetric === true && series.clientAggregate === jsDebugGraphThisClientAggregate);
  return currentClientItems.length ? currentClientItems : items;
}

function debugGraphCurrentClientRecord(bucket) {
  const clients = bucket?.clients;
  if (clients instanceof Map && clients.size > 0) return clients.get(jsDebugStatsClientIdForRequest()) || null;
  return bucket && typeof bucket === 'object' ? bucket : null;
}

function debugGraphCurrentClientCommunicationCount(bucket) {
  const record = debugGraphCurrentClientRecord(bucket);
  if (!record) return 0;
  return ['apiCount', 'sseCount', 'latencyCount', 'apiDurationCount', 'sseAgeCount', 'bandwidthBytes', 'heartbeatCount']
    .reduce((total, key) => total + Math.max(0, Number(record[key] || 0)), 0);
}

function debugGraphCurrentClientDisconnectedMs(bucket) {
  return Math.max(0, Number(debugGraphCurrentClientRecord(bucket)?.disconnectedMs || 0));
}

function debugGraphCommunicationGapThresholdMs(seriesItems) {
  const displayResolutionMs = Math.max(jsDebugGraphRawBucketMs, ...(seriesItems || []).flatMap(series => series?.durations || []));
  return jsDebugStatsHistoryFlushMs + Math.min(jsDebugStatsHistoryFlushMs, displayResolutionMs);
}

function debugGraphNoDataRuns(buckets, domain, seriesItems) {
  const items = Array.isArray(seriesItems) ? seriesItems.filter(Boolean) : [];
  if (!items.length) return [];
  const domainStart = Number(domain?.startMs);
  const domainEnd = Number(domain?.endMs);
  if (!Number.isFinite(domainStart) || !Number.isFinite(domainEnd) || domainEnd <= domainStart) return [];
  const perf = clientPerfStart('statsNoDataSweep');
  try {
    const hasCurrentClientCommunication = debugGraphBucketRanges(buckets)
      .some(item => debugGraphCurrentClientCommunicationCount(item.bucket) > 0);
    const dataRanges = debugGraphBucketRanges(buckets)
      .filter(item => hasCurrentClientCommunication
        ? debugGraphCurrentClientCommunicationCount(item.bucket) > 0
        : items.some(series => series.hasData(item.bucket)))
      .map(item => ({startMs: item.startMs, endMs: item.endMs}));
    const disconnectedRanges = debugGraphDisconnectedRanges(buckets, domain);
    return debugGraphComplementTimeRanges([...dataRanges, ...disconnectedRanges], domain)
      .map(range => ({...range, startMs: range.startMs + jsDebugGraphNoDataOverlayDelayMs}))
      .filter(range => range.endMs > range.startMs);
  } finally {
    clientPerfEnd(perf, {rows: (buckets || []).length});
  }
}

function debugGraphNoDataRectsHtml(buckets, domain, seriesItems) {
  return debugGraphNoDataRuns(buckets, domain, seriesItems).map((range, index) => {
    const x1 = debugGraphXForTime(range.startMs, domain);
    const x2 = debugGraphXForTime(range.endMs, domain);
    const width = Math.max(1.5, x2 - x1);
    return debugGraphPlotOverlayRectHtml('js-debug-no-data-range', 'data-js-debug-no-data-range', index, x1, width, t('debug.noCommunicationData'));
  }).join('');
}

function jsDebugHistoryCoverageFamilyForGroup(group) {
  const key = String(group?.key || '');
  if (!key) return '';
  return jsDebugStatsFamilyByChartGroup[key] || '';
}

function jsDebugHistoryCoverageIntervalsForFamily(family) {
  const stores = jsDebugHistoryReadiness.storeCoverageIntervals || {};
  const manifestEntry = jsDebugStatsFamilyManifest[family];
  for (const key of manifestEntry ? [family, ...manifestEntry.legacyAliases] : []) {
    if (Object.prototype.hasOwnProperty.call(stores, key)) return stores[key];
  }
  // Per-family independence: once the server reports ANY per-store coverage, a
  // family with no store entry of its own was never recorded (fresh install or
  // a newly added metric such as system_memory / service_load). Treat it as
  // fully uncovered so its never-recorded window paints red, instead of
  // borrowing another family's coverage through the compatibility-global
  // intervals (cross-family inference). Only a legacy all-empty store map — the
  // pre-per-store protocol — falls back to the global coverage.
  if (Object.keys(stores).length > 0) return [];
  return jsDebugHistoryReadiness.coverageIntervals;
}

function debugGraphSeriesDataRanges(groupSeries, domain) {
  const ranges = [];
  for (const series of groupSeries || []) {
    const values = debugGraphSeriesPlotValues(series);
    const hasData = debugGraphSeriesPlotHasDataValues(series);
    const times = Array.isArray(series.times) ? series.times : [];
    const durations = Array.isArray(series.durations) ? series.durations : [];
    for (let index = 0; index < values.length; index += 1) {
      if (hasData && hasData[index] !== true) continue;
      const startMs = Number(times[index]);
      const durationMs = Math.max(jsDebugGraphRawBucketMs, Number(durations[index]) || jsDebugGraphRawBucketMs);
      if (Number.isFinite(startMs)) ranges.push({startMs, endMs: startMs + durationMs});
    }
  }
  return debugGraphMergeTimeRanges(ranges, domain);
}

function debugGraphHistoryCoverageGapRuns(group, domain, alreadyPaintedRanges = [], groupSeries = []) {
  const family = jsDebugHistoryCoverageFamilyForGroup(group);
  if (!family) return [];
  const requestedRanges = (jsDebugHistoryReadiness.requestCoverageIntervals || []).map(interval => ({
    startMs: Number(interval.startSeconds) * 1000,
    endMs: Number(interval.endSeconds) * 1000,
  }));
  const coveredRanges = jsDebugHistoryCoverageIntervalsForFamily(family).map(interval => ({
    startMs: Number(interval.startSeconds) * 1000,
    endMs: Number(interval.endSeconds) * 1000,
  }));
  const gaps = [];
  for (const requested of debugGraphMergeTimeRanges(requestedRanges, domain)) {
    gaps.push(...debugGraphComplementTimeRanges(coveredRanges, requested));
  }
  const mergedGaps = debugGraphMergeTimeRanges(gaps, domain);
  const dataRanges = debugGraphSeriesDataRanges(groupSeries, domain);
  const paintedRanges = [...alreadyPaintedRanges, ...dataRanges];
  const trimmedGaps = !paintedRanges.length
    ? mergedGaps
    : debugGraphMergeTimeRanges(
       mergedGaps.flatMap(gap => debugGraphComplementTimeRanges(paintedRanges, gap)),
       domain,
     );
  return debugGraphMeaningfulCoverageGaps(trimmedGaps, domain);
}

// A durable-coverage gap should paint only when it spans at least one rendered
// bucket at its own age. The 1-2 second sampler micro-breaks at owner/epoch
// handoffs (server restarts) are sub-bucket at coarse ranges; without this
// filter each inflated to a 1.5px red hairline and a fully recorded region read
// as a fake "missing chunk". Genuine holes and never-recorded prefixes stay.
function debugGraphMeaningfulCoverageGaps(ranges, domain) {
  const nowMs = Number(domain?.endMs) || Date.now();
  return (ranges || []).filter(range => {
    const startMs = Number(range?.startMs);
    const endMs = Number(range?.endMs);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return false;
    return endMs - startMs >= debugGraphBucketDurationForTime(startMs, nowMs);
  });
}

function debugGraphHistoryCoverageGapRectsHtml(group, domain, alreadyPaintedRanges = [], groupSeries = []) {
  const family = jsDebugHistoryCoverageFamilyForGroup(group);
  return debugGraphHistoryCoverageGapRuns(group, domain, alreadyPaintedRanges, groupSeries).map((range, index) => {
    const x1 = debugGraphXForTime(range.startMs, domain);
    const x2 = debugGraphXForTime(range.endMs, domain);
    return `<g data-js-debug-history-coverage-family="${esc(family)}">${debugGraphPlotOverlayRectHtml(
      'js-debug-no-data-range js-debug-history-no-data-range',
      'data-js-debug-history-no-data-range',
      index,
      x1,
      Math.max(1.5, x2 - x1),
      t('debug.graph.noDataRecorded'),
    )}</g>`;
  }).join('');
}

// The union of every genuine no-data range painted for a chart (real coverage
// holes, client communication gaps, agent-status gaps, and disconnected spans).
// These are the ONLY places a series line/area may break; everything else is a
// covered span the line stays continuous across (interpolating a coarser tier).
function debugGraphChartGenuineNoDataRanges(group, domain, overlayBuckets, disconnectedRanges, groupSeries) {
  const ranges = [];
  const statusRuns = group.statusNoDataOverlay === true ? debugGraphAgentStatusNoDataRuns(overlayBuckets, domain) : [];
  ranges.push(...debugGraphHistoryCoverageGapRuns(group, domain, statusRuns, groupSeries));
  ranges.push(...statusRuns);
  if (group.noDataOverlay === true) {
    ranges.push(...debugGraphNoDataRuns(overlayBuckets, domain, debugGraphCurrentClientSeriesItems(groupSeries)));
  }
  // A disconnected span is a genuine sampling outage for EVERY series (the gauge
  // was not observed), so it always breaks the line — not only on charts that
  // draw the dedicated disconnected overlay.
  ranges.push(...(Array.isArray(disconnectedRanges) ? disconnectedRanges : debugGraphDisconnectedRanges(overlayBuckets, domain)));
  return debugGraphMergeTimeRanges(ranges, domain);
}

function debugGraphAgentStatusNoDataRuns(buckets, domain) {
  const ranges = debugGraphBucketRanges(buckets);
  const statusRanges = ranges
    .filter(item => Number(item.bucket?.agentActivitySamples || 0) > 0)
    .map(item => ({startMs: item.startMs, endMs: item.endMs}));
  const serverRanges = ranges.filter(item => Number(item.bucket?.cpuCount || 0) > 0 || Number(item.bucket?.agentActivitySamples || 0) > 0);
  if (!serverRanges.length) return [];
  const scope = {
    startMs: Math.max(Number(domain?.startMs) || 0, serverRanges[0].startMs),
    endMs: Number(domain?.endMs) || 0,
  };
  if (scope.endMs <= scope.startMs) return [];
  const lastServerEndMs = serverRanges.at(-1).endMs;
  return debugGraphComplementTimeRanges(statusRanges, scope)
    .map(range => range.startMs >= lastServerEndMs - 1
      ? {...range, startMs: range.startMs + jsDebugGraphNoDataOverlayDelayMs}
      : range)
    .filter(range => range.endMs > range.startMs);
}

function debugGraphAgentStatusNoDataRectsHtml(buckets, domain) {
  return debugGraphAgentStatusNoDataRuns(buckets, domain).map((range, index) => {
    const x1 = debugGraphXForTime(range.startMs, domain);
    const x2 = debugGraphXForTime(range.endMs, domain);
    return debugGraphPlotOverlayRectHtml(
      'js-debug-no-data-range js-debug-agent-status-no-data-range',
      'data-js-debug-agent-status-no-data-range',
      index,
      x1,
      Math.max(1.5, x2 - x1),
      t('debug.graph.agentStatus.noData'),
    );
  }).join('');
}

function debugGraphPlotOverlayRectHtml(className, attribute, index, x, width, title) {
  return `<rect class="${esc(className)}" ${attribute}="${esc(index)}" x="${esc(x.toFixed(1))}" y="${esc(jsDebugGraphGeometry.plotTop)}" width="${esc(width.toFixed(1))}" height="${esc(jsDebugGraphGeometry.plotHeight)}"><title>${esc(title)}</title></rect>`;
}

function debugGraphSeriesPlotValues(series) {
  return Array.isArray(series.plotValues) ? series.plotValues : (series.values || []);
}

function debugGraphSeriesPlotHasDataValues(series) {
  return Array.isArray(series.plotHasDataValues) ? series.plotHasDataValues : (series.hasDataValues || null);
}

function debugGraphSeriesPlotObservedValues(series) {
  return Array.isArray(series.plotObservedValues) ? series.plotObservedValues : (series.observedDataValues || null);
}

function debugGraphSeriesClassKey(series) {
  return String(series?.cssKey || series?.key || '').replace(/[^A-Za-z0-9_-]/g, '-');
}

function debugGraphAgentTokenPatternIndex(series) {
  if (series?.tokenPatternSeries !== true) return -1;
  const index = Math.floor(Number(series.agentTokenPatternIndex));
  return Number.isFinite(index) && index >= 0 ? index % jsDebugGraphAgentTokenPatternCount : 0;
}

function debugGraphAgentTokenPatternId(series, suffix = '') {
  const patternIndex = debugGraphAgentTokenPatternIndex(series);
  if (patternIndex < 0) return '';
  const scope = String(series?.agentTokenPatternScope || '')
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .slice(-64);
  const key = String(series?.agentTokenKey || series?.key || 'series')
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .slice(-64);
  return `js-debug-agent-token-pattern-${scope ? `${scope}-` : ''}${patternIndex}-${key || 'series'}${suffix}`;
}

function debugGraphAgentTokenPatternShapeHtml(patternIndex) {
  return jsDebugGraphAgentTokenPatternShapes[patternIndex] || '';
}

function debugGraphAgentTokenPatternDefinitionHtml(series, options = {}) {
  const patternIndex = debugGraphAgentTokenPatternIndex(series);
  if (patternIndex < 0) return '';
  const legend = options.legend === true;
  const patternId = debugGraphAgentTokenPatternId(series, legend ? '-legend' : '');
  const shape = debugGraphAgentTokenPatternShapeHtml(patternIndex);
  const dataAttr = legend ? 'data-js-debug-token-legend-pattern-def' : 'data-js-debug-token-pattern-def';
  return `<pattern id="${esc(patternId)}" ${dataAttr}="${esc(patternIndex)}" patternUnits="userSpaceOnUse" width="6" height="2"${debugGraphSeriesStyleAttr(series)}><rect width="6" height="2" fill="var(--js-debug-series-color, var(--accent-sky-strong))"></rect>${shape ? `<g class="js-debug-agent-token-pattern-ink">${shape}</g>` : ''}</pattern>`;
}

function debugGraphAgentTokenPatternDefsHtml(seriesItems) {
  const patterns = (seriesItems || [])
    .filter(series => debugGraphAgentTokenPatternIndex(series) >= 0)
    .map(series => debugGraphAgentTokenPatternDefinitionHtml(series));
  return patterns.length ? `<defs>${patterns.join('')}</defs>` : '';
}

function debugGraphAgentTokenLegendSwatchHtml(series) {
  const patternId = debugGraphAgentTokenPatternId(series, '-legend');
  if (!patternId) return '';
  return `<svg class="js-debug-legend-token-swatch" viewBox="0 0 10 10" aria-hidden="true"${debugGraphSeriesStyleAttr(series)}><defs>${debugGraphAgentTokenPatternDefinitionHtml(series, {legend: true})}</defs><rect width="10" height="10" rx="1.5" fill="url(#${esc(patternId)})"></rect></svg>`;
}

// Activity Monitor color follows the kernel's semantic pressure state, not a
// threshold guessed from the separately plotted headroom percentage.
function debugGraphMacMemoryPressureColor(value) {
  const level = Number(value);
  if (level === 1) return 'var(--good)';
  if (level === 2) return 'var(--warning-border-strong)';
  if (level >= 4) return 'var(--bad)';
  return 'var(--muted)';
}

function debugGraphSeriesDisplayColor(series) {
  if (typeof series?.colorForValue !== 'function') return String(series?.color || '').trim();
  const values = Array.isArray(series?.colorValues) ? series.colorValues : debugGraphSeriesPlotValues(series);
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = Number(values[index]);
    if (Number.isFinite(value)) return String(series.colorForValue(value) || '').trim();
  }
  return '';
}

function debugGraphSeriesStyleAttr(series, {barPattern = false, areaPatternId = ''} = {}) {
  const color = debugGraphSeriesDisplayColor(series);
  const declarations = color ? [`--js-debug-series-color: ${color}`] : [];
  const patternId = barPattern ? debugGraphAgentTokenPatternId(series) : '';
  if (patternId) declarations.push(`fill: url(#${patternId})`);
  if (areaPatternId) declarations.push(`fill: url(#${areaPatternId})`);
  return declarations.length ? ` style="${esc(`${declarations.join('; ')};`)}"` : '';
}

function debugGraphSeriesClientAttrs(series) {
  if (series?.clientMetric !== true) return '';
  const clientId = String(series.clientId || 'this');
  return ` data-js-debug-client-series="${esc(clientId)}" data-js-debug-client-line="${esc(series.clientLinePattern || 'solid')}"`;
}

function debugGraphSeriesLinePattern(series) {
  const pattern = String(series?.linePattern || (series?.clientMetric === true ? series.clientLinePattern : '') || '').trim();
  return ['solid', 'dot', 'dash', 'dash-dot', 'long-dash', 'dense-dot', 'long-short'].includes(pattern) ? pattern : '';
}

function debugGraphSeriesLinePatternAttrs(series) {
  const pattern = debugGraphSeriesLinePattern(series);
  return pattern ? ` data-js-debug-line-pattern="${esc(pattern)}"` : '';
}

function debugGraphSeriesLineClassName(series, extraClass = '') {
  const classes = ['js-debug-line', `js-debug-line--${debugGraphSeriesClassKey(series)}`];
  if (series?.currentProcessCpu === true) classes.push('js-debug-line--current-process');
  const linePattern = debugGraphSeriesLinePattern(series);
  if (linePattern) classes.push('js-debug-line--pattern', `js-debug-line--pattern-${linePattern}`);
  if (series?.clientMetric === true) {
    classes.push('js-debug-line--client', `js-debug-line--client-${series.clientLinePattern || 'solid'}`);
  }
  if (extraClass) classes.push(extraClass);
  return classes.join(' ');
}

function debugGraphSeriesTokenAgentAttrs(series) {
  if (series?.tokenPatternSeries !== true) return '';
  return ` data-js-debug-token-agent="${esc(series.agentTokenKey || '')}" data-js-debug-token-agent-label="${esc(series.label || '')}" data-js-debug-token-pattern="${esc(debugGraphAgentTokenPatternIndex(series))}"`;
}

function debugGraphPolylineHtml(series, chartMax, domain, logScale = false, noDataRanges = null) {
  // The line is one continuous, linearly interpolated stroke across every covered
  // span — a coarser recorded resolution (e.g. 60s data on a 10s chart) never
  // shows as a gap. It breaks ONLY at genuine no-data ranges (real coverage or
  // communication holes) supplied by the chart, which stay honest as red no-data
  // bands. Without a supplied range list (legacy callers) fall back to the old
  // time-threshold: client metrics break at their communication-gap threshold,
  // other series at any gap.
  const rangeAware = Array.isArray(noDataRanges);
  const cpuSeries = series?.processCpu === true || series?.key === 'cpu' || series?.key === 'systemCpu';
  const heldGaugeSeries = Number(series?.displayHoldMs || 0) > 0;
  const gapThresholdMs = rangeAware ? 0 : (series?.clientMetric === true
    ? debugGraphCommunicationGapThresholdMs([series])
    : ((cpuSeries || heldGaugeSeries) ? 1 : 0));
  return debugGraphPolylinePointSegments(
    debugGraphSeriesPlotValues(series),
    series.times || [],
    chartMax,
    domain,
    debugGraphSeriesPlotHasDataValues(series),
    series.durations || [],
    gapThresholdMs,
    logScale,
    rangeAware ? noDataRanges : null,
    rangeAware ? debugGraphSeriesPlotObservedValues(series) : null,
    series?.censusGapValues || null,
  ).map((points, index) => {
    if (!points.length) return '';
    const segmentAttr = index > 0 ? ` data-js-debug-series-segment="${esc(index)}"` : '';
    return `<polyline class="${esc(debugGraphSeriesLineClassName(series))}" data-js-debug-series="${esc(series.key)}"${debugGraphSeriesTokenAgentAttrs(series)}${debugGraphSeriesClientAttrs(series)}${debugGraphSeriesLinePatternAttrs(series)}${segmentAttr} points="${esc(points.join(' '))}" fill="none" vector-effect="non-scaling-stroke"${debugGraphSeriesStyleAttr(series)}><title>${esc(series.fullLabel || series.label)}</title></polyline>`;
  }).join('');
}

// Any line series can have an isolated valid sample during warmup or across a
// genuine no-data span. SVG polylines do not paint a singleton, so keep each
// measurement visible as a marker without carrying it forward in time.
function debugGraphSingletonLineMarkersHtml(series, chartMax, domain, logScale = false, noDataRanges = null) {
  const values = debugGraphSeriesPlotValues(series);
  const times = series.times || [];
  const hasData = debugGraphSeriesPlotHasDataValues(series);
  const durations = series.durations || [];
  const segments = debugGraphPolylinePointSegments(
    values, times, chartMax, domain, hasData, durations, 0, logScale,
    Array.isArray(noDataRanges) ? noDataRanges : null,
    Array.isArray(noDataRanges) ? debugGraphSeriesPlotObservedValues(series) : null,
    series?.censusGapValues || null,
  );
  return segments.filter(segment => segment.length === 1).map(([point]) => {
    const [x, y] = String(point).split(',').map(Number);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return '';
    return `<circle class="${esc(debugGraphSeriesLineClassName(series, 'js-debug-singleton-marker'))}" data-js-debug-singleton-series="${esc(series.key)}" cx="${esc(x.toFixed(1))}" cy="${esc(y.toFixed(1))}" r="2.6"${debugGraphSeriesStyleAttr(series)}><title>${esc(series.fullLabel || series.label)}</title></circle>`;
  }).join('');
}

function debugGraphAreaPathHtml(series, chartMax, domain, noDataRanges = null, patternScope = 'graphs') {
  const values = debugGraphSeriesPlotValues(series);
  const hasDataValues = debugGraphSeriesPlotHasDataValues(series);
  const lowerValues = Array.isArray(series.stackBaseValues) ? series.stackBaseValues : null;
  const observedValues = debugGraphSeriesPlotObservedValues(series);
  const cells = [];
  for (let index = 0; index < values.length; index += 1) {
    if (hasDataValues && hasDataValues[index] !== true) continue;
    const rawStartMs = debugGraphSeriesTimeMs(series, index);
    const durationMs = Math.max(jsDebugGraphRawBucketMs, Number(series.durations?.[index]) || jsDebugGraphRawBucketMs);
    const nextStartMs = debugGraphSeriesTimeMs(series, index + 1);
    const rawEndMs = Number.isFinite(nextStartMs) && nextStartMs > rawStartMs ? Math.min(rawStartMs + durationMs, nextStartMs) : rawStartMs + durationMs;
    const cell = {index, startMs: Math.max(Number(domain?.startMs) || rawStartMs, rawStartMs), endMs: Math.min(Number(domain?.endMs) || rawEndMs, rawEndMs)};
    if (!Number.isFinite(cell.startMs) || !Number.isFinite(cell.endMs) || cell.endMs <= cell.startMs) continue;
    const observed = !observedValues || observedValues[index] === true;
    if (!observed && debugGraphTimeInNoDataRange(noDataRanges, cell.startMs, cell.endMs)) continue;
    cells.push(cell);
  }
  if (!cells.length) return '';
  // Connect observed bucket centers, but split an absent sample or genuine outage.
  const runs = []; let run = [], previousEndMs = NaN, previousIndex = -2;
  for (const cell of cells) {
    if (run.length && (cell.index > previousIndex + 1 || debugGraphTimeInNoDataRange(noDataRanges, previousEndMs, cell.startMs))) { runs.push(run); run = []; }
    run.push(cell);
    previousEndMs = cell.endMs;
    previousIndex = cell.index;
  }
  if (run.length) runs.push(run);
  const stacked = lowerValues ? ` data-js-debug-area-stacked="${esc(series.key)}"` : '';
  return runs.map(runCells => {
    const firstCell = runCells[0];
    const lastCell = runCells.at(-1);
    const centerMs = cell => cell.startMs + (cell.endMs - cell.startMs) / 2;
    const upperPoints = [debugGraphPointForValue(values[firstCell.index], firstCell.startMs, chartMax, domain), ...runCells.map(cell => debugGraphPointForValue(values[cell.index], centerMs(cell), chartMax, domain)), debugGraphPointForValue(values[lastCell.index], lastCell.endMs, chartMax, domain)];
    const lowerPoints = [debugGraphPointForValue(lowerValues ? lowerValues[lastCell.index] : 0, lastCell.endMs, chartMax, domain), ...runCells.slice().reverse().map(cell => debugGraphPointForValue(lowerValues ? lowerValues[cell.index] : 0, centerMs(cell), chartMax, domain)), debugGraphPointForValue(lowerValues ? lowerValues[firstCell.index] : 0, firstCell.startMs, chartMax, domain)];
    const firstLower = debugGraphPointForValue(lowerValues ? lowerValues[firstCell.index] : 0, firstCell.startMs, chartMax, domain);
    const plotCurrent = values[lastCell.index];
    const total = Number.isFinite(Number(plotCurrent)) ? ` data-js-debug-area-total="${esc(Number(plotCurrent))}"` : '';
    const path = [`M ${firstLower[0]},${firstLower[1]}`, ...upperPoints.map(point => `L ${point[0]},${point[1]}`), ...lowerPoints.map(point => `L ${point[0]},${point[1]}`), 'Z'].join(' ');
    const areaPatternId = series.serviceLoad === true ? debugGraphServiceLoadPatternId(series, patternScope) : '';
    return `<path class="js-debug-area js-debug-area--${esc(debugGraphSeriesClassKey(series))}" data-js-debug-area-series="${esc(series.key)}" data-js-debug-area-shape="linear"${debugGraphSeriesTokenAgentAttrs(series)}${stacked}${total} d="${esc(path)}" fill="var(--js-debug-series-color, var(--accent-sky-strong))" stroke="var(--js-debug-series-color, var(--accent-sky-strong))" stroke-linejoin="round" stroke-width="1.1" vector-effect="non-scaling-stroke"${debugGraphSeriesStyleAttr(series, {areaPatternId})}><title>${esc(series.fullLabel || series.label)}</title></path>`;
  }).join('');
}

function debugGraphBarRectsHtml(series, chartMax, domain, logScale = false) {
  const values = debugGraphSeriesPlotValues(series);
  const hasDataValues = debugGraphSeriesPlotHasDataValues(series);
  const lowerValues = Array.isArray(series.stackBaseValues) ? series.stackBaseValues : null;
  const durations = Array.isArray(series.durations) ? series.durations : [];
  const classKey = debugGraphSeriesClassKey(series);
  return values.map((value, index) => {
    if (hasDataValues && hasDataValues[index] !== true) return '';
    const topValue = Math.max(0, Number(value) || 0);
    const bottomValue = Math.max(0, Number(lowerValues?.[index] || 0));
    if (topValue <= bottomValue && series.zeroBar !== true) return '';
    const startMs = debugGraphSeriesTimeMs(series, index);
    const durationMs = Math.max(1000, Number(durations[index] || jsDebugGraphAgentTokenBucketSeconds * 1000));
    const x1 = debugGraphXForTime(startMs, domain);
    // GUI-only (not a data change): draw each bar across its full DISPLAY slot — from
    // this grid point to the next — so bars look contiguous instead of thin spikes at
    // a bucket's active token duration. A ~1px gap keeps adjacent bars visually
    // distinct. The bucket's real durationMs still drives the tokens/min rate math;
    // this only affects the rectangle width. The last bar (no next point) falls back
    // to its own duration.
    const nextStartMs = debugGraphSeriesTimeMs(series, index + 1);
    const slotEndMs = Number.isFinite(nextStartMs) && nextStartMs > startMs ? nextStartMs : startMs + durationMs;
    const x2 = debugGraphXForTime(slotEndMs, domain);
    const slotWidth = Math.max(0, x2 - x1);
    // Agent status is a dense stacked band (10s slots) that reads best fully
    // contiguous, so keep it gapless; the wider token bars get up to a 1px gap
    // (always > 0 so adjacent bars stay visually distinct) so they look like
    // distinct-but-contiguous bars rather than thin spikes.
    const gap = jsDebugAgentStatusSeriesKeys.includes(series.key) ? 0 : Math.min(1, Math.max(0.1, slotWidth * 0.1));
    const x = x1 + gap / 2;
    const width = Math.max(0.5, slotWidth - gap);
    const vertical = debugGraphBarVerticalGeometry(topValue, bottomValue, chartMax, series.zeroBar === true, logScale);
    const stacked = lowerValues ? ` data-js-debug-bar-stacked="${esc(series.key)}"` : '';
    return `<rect class="js-debug-bar js-debug-bar--${esc(classKey)}" data-js-debug-bar-series="${esc(series.key)}"${debugGraphSeriesTokenAgentAttrs(series)}${stacked} data-js-debug-bar-total="${esc(topValue)}" data-js-debug-bar-gap="${esc(gap.toFixed(2))}" x="${esc(x.toFixed(2))}" y="${esc(vertical.y.toFixed(2))}" width="${esc(width.toFixed(2))}" height="${esc(vertical.height.toFixed(2))}"${debugGraphSeriesStyleAttr(series, {barPattern: true})}><title>${esc(series.fullLabel || series.label)}</title></rect>`;
  }).join('');
}

function debugGraphBarVerticalGeometry(topValue, bottomValue, chartMax, zeroBar = false, logScale = false) {
  const top = debugGraphPlotYForValue(topValue, chartMax, logScale);
  const bottom = debugGraphPlotYForValue(bottomValue, chartMax, logScale);
  const height = Math.max(0, bottom - top);
  if (height > 0 || !zeroBar) return {y: top, height};
  const zeroHeight = 0.75;
  return {y: bottom - zeroHeight, height: zeroHeight};
}

function debugGraphMovingAveragePolylineHtml(series, chartMax, domain) {
  const sampleCount = Number(series?.movingAverageSamples || 0);
  if (sampleCount <= 0) return '';
  const points = debugGraphPolylinePoints(series.movingAverageValues || [], series.movingAverageTimes || [], chartMax, domain);
  if (!points) return '';
  const title = t('debug.graph.movingAverage', {label: series.label, count: sampleCount});
  return `<polyline class="${esc(debugGraphSeriesLineClassName(series, 'js-debug-line--moving-average'))}" data-js-debug-moving-average="${esc(series.key)}"${debugGraphSeriesTokenAgentAttrs(series)}${debugGraphSeriesClientAttrs(series)}${debugGraphSeriesLinePatternAttrs(series)} data-js-debug-moving-average-samples="${esc(sampleCount)}" points="${esc(points)}" fill="none" vector-effect="non-scaling-stroke"${debugGraphSeriesStyleAttr(series)}><title>${esc(title)}</title></polyline>`;
}

function debugGraphInteractionOverlayHtml() {
  return `<rect class="js-debug-selection-rect" data-js-debug-selection-rect x="0" y="${esc(jsDebugGraphGeometry.plotTop)}" width="0" height="${esc(jsDebugGraphGeometry.plotHeight)}"></rect><line class="js-debug-hover-line" data-js-debug-hover-line x1="0" y1="${esc(jsDebugGraphGeometry.plotTop)}" x2="0" y2="${esc(jsDebugGraphGeometry.hoverBottom)}" vector-effect="non-scaling-stroke"></line>`;
}

function debugGraphSeriesNeedsAttention(series, value = series?.current) {
  return series?.hostMetric === 'diskUsage' && Number.isFinite(Number(value)) && Number(value) > 90;
}

function debugGraphLegendHtml(seriesItems, {kind = '', timingUnits = false} = {}) {
  return `<div class="js-debug-legend" aria-label="${esc(t('debug.summary'))}">
    ${seriesItems.map(series => {
      const descKey = series.descKey || jsDebugGraphDescriptionKeyByLabelKey[series.labelKey] || jsDebugGraphDescriptionKeyByLabelKey[series.metricLabelKey];
      return `<div class="js-debug-legend-item" data-js-debug-legend="${esc(series.key)}"${debugGraphSeriesTokenAgentAttrs(series)}${debugGraphSeriesClientAttrs(series)}>${debugGraphLegendSwatchHtml(series, kind)}<span${debugGraphSeriesNeedsAttention(series) ? ' class="js-debug-value-critical"' : ''}${debugGraphExplainAttrs(series.fullLabel || series.label, descKey, {attribute: 'data-js-debug-legend-label-desc', desc: debugGraphLocalizedDescription({...series, descKey})})}>${esc(series.label)}${timingUnits ? ` (${series.unit === 'seconds' ? 's' : 'ms'})` : ''}</span></div>`;
    }).join('')}
  </div>`;
}

function debugGraphSeriesUsesArea(series, kind = '') {
  return kind === 'area' && (Boolean(series?.hostMetric && series?.hostProcessId) || series?.serviceLoad === true);
}

function debugGraphServiceLoadPatternId(series, scope = '') {
  return `js-debug-service-pattern-${String(scope).replace(/[^A-Za-z0-9_-]/g, '-')}-${debugGraphSeriesClassKey(series)}`;
}

// Area paths and legend keys share opaque paint; only vertical marks and dots remain
// recognizable inside a short legend swatch.
function debugGraphAreaPatternHtml(id, color, patternIndex = 0) {
  const marks = [
    '',
    '<path shape-rendering="crispEdges" d="M2 0V8M6 0V8"/>',
    '<circle cx="2" cy="2" r="0.8"/><circle cx="6" cy="6" r="0.8"/>',
    '<path shape-rendering="crispEdges" d="M1 0V8M4 0V8M7 0V8"/>',
    '<circle cx="2" cy="2" r="1.4"/><circle cx="6" cy="6" r="1.4"/>',
    '<path shape-rendering="crispEdges" d="M2 0V3M6 5V8"/>',
    '<path shape-rendering="crispEdges" d="M2 0V8"/><circle cx="6" cy="4" r="0.8"/>',
  ][Math.max(0, Math.floor(Number(patternIndex) || 0)) % 7];
  return `<pattern id="${esc(id)}" patternUnits="userSpaceOnUse" width="8" height="8"><rect width="8" height="8" fill="${esc(color || 'currentColor')}"/>${marks ? `<g fill="var(--text)" stroke="var(--text)" stroke-width="1">${marks}</g>` : ''}</pattern>`;
}

function debugGraphServiceLoadPatternHtml(series, scope, legend = false) {
  if (series?.serviceLoad !== true) return '';
  const id = debugGraphServiceLoadPatternId(series, `${scope}${legend ? '-legend' : ''}`);
  return debugGraphAreaPatternHtml(id, series.color, series.patternIndex);
}

function debugGraphServiceLoadPatternDefinitionsHtml(seriesItems, scope) {
  return `<defs>${seriesItems.map(series => debugGraphServiceLoadPatternHtml(series, scope)).join('')}</defs>`;
}

function debugGraphLegendSwatchHtml(series, kind = '') {
  if (series?.tokenPatternSeries === true) return debugGraphAgentTokenLegendSwatchHtml(series);
  if (series?.serviceLoad === true) { const id = debugGraphServiceLoadPatternId(series, `${series.agentTokenPatternScope || 'graphs'}-legend`); return `<svg class="js-debug-legend-area" viewBox="0 0 18 8" preserveAspectRatio="none" aria-hidden="true"><defs>${debugGraphServiceLoadPatternHtml(series, series.agentTokenPatternScope || 'graphs', true)}</defs><rect width="18" height="8" fill="url(#${esc(id)})" stroke="${esc(series.color || 'currentColor')}"/></svg>`; }
  if (debugGraphSeriesUsesArea(series, kind)) return `<span class="js-debug-legend-area" aria-hidden="true"${debugGraphSeriesStyleAttr(series)}></span>`;
  if (series?.clientMetric === true || series?.processCpu === true || series?.key === 'systemCpu' || series?.key === 'systemMemory' || debugGraphSeriesLinePattern(series)) {
    return `<svg class="js-debug-legend-line" viewBox="0 0 18 4" aria-hidden="true"><line class="${esc(debugGraphSeriesLineClassName(series))}"${debugGraphSeriesLinePatternAttrs(series)} x1="0" y1="2" x2="18" y2="2" vector-effect="non-scaling-stroke"${debugGraphSeriesStyleAttr(series)}></line></svg>`;
  }
  return `<span class="js-debug-legend-swatch js-debug-legend-swatch--${esc(debugGraphSeriesClassKey(series))}"${debugGraphSeriesStyleAttr(series)}></span>`;
}

function debugGraphIntegerAxisValues(max) {
  const axisMax = Math.max(0, Math.ceil(Number(max) || 0));
  if (axisMax <= 0) return [0];
  const stride = axisMax <= 10 ? 1 : Math.max(1, Math.ceil(axisMax / 8));
  const values = [];
  for (let value = axisMax; value >= 0; value -= stride) values.push(value);
  if (values.at(-1) !== 0) values.push(0);
  return values;
}

function debugGraphIntegerGridValues(max) {
  const axisMax = Math.max(0, Math.ceil(Number(max) || 0));
  return Array.from({length: axisMax + 1}, (_unused, index) => axisMax - index);
}

function debugGraphIntegerAxisHtml(group, max) {
  const axisMax = Math.max(0, Math.ceil(Number(max) || 0));
  const ticks = debugGraphIntegerAxisValues(axisMax);
  return `<div class="js-debug-y-axis js-debug-y-axis--integer" data-js-debug-axis="${esc(group.key)}">
    ${ticks.map(value => {
      const marker = value === axisMax
        ? ` data-js-debug-axis-max="${esc(group.key)}"`
        : value === 0
          ? ` data-js-debug-axis-zero="${esc(group.key)}"`
          : '';
      return `<span data-js-debug-axis-tick="${esc(group.key)}" data-js-debug-axis-value="${esc(value)}"${marker}${debugGraphAxisTickStyle(value, axisMax)}>${esc(debugGraphAxisValueText(value, group.unit, group.key))}</span>`;
    }).join('')}
  </div>`;
}

function debugGraphGridLineY(value, chartMax, logScale = false) {
  return debugGraphPlotYForValue(value, chartMax, logScale);
}

function debugGraphAxisTickStyle(value, chartMax, logScale = false) {
  const percent = (debugGraphGridLineY(value, chartMax, logScale) / jsDebugGraphGeometry.height) * 100;
  return ` style="--js-debug-axis-y: ${esc(percent.toFixed(3))}%;"`;
}

function debugGraphGridLinesHtml(group, axisMax) {
  const max = Math.max(0, Number(axisMax) || 0);
  const fallbackMax = max > 0 ? max : 1;
  const scale = group.scale ?? (group.logScale === true);
  const values = group.integerGridLines === true
    ? debugGraphIntegerGridValues(max)
    : scale?.mode === 'broken-linear'
    ? [fallbackMax, scale.threshold, scale.threshold / 2, 0]
    : scale === true
    ? [fallbackMax, Math.expm1(Math.log1p(fallbackMax) / 2), 0]
    : [fallbackMax, fallbackMax / 2, 0];
  return values.map(value => {
    const y = debugGraphGridLineY(value, max, scale).toFixed(1);
    const axisValue = group.integerGridLines === true ? ` data-js-debug-grid-value="${esc(value)}"` : '';
    return `<line class="js-debug-grid-line${group.integerGridLines === true ? ' js-debug-grid-line--integer' : ''}" data-js-debug-grid-line="${esc(group.key)}"${axisValue} x1="0" y1="${esc(y)}" x2="${esc(jsDebugGraphGeometry.width)}" y2="${esc(y)}" vector-effect="non-scaling-stroke"></line>`;
  }).join('');
}

function debugGraphAxisBreakHtml(group, axisMax, scale) {
  if (scale?.mode !== 'broken-linear') return '';
  const y = debugGraphGridLineY(scale.threshold, axisMax, scale);
  const left = `M0 ${y - 2}l4 4 4-4 4 4`;
  const rightX = jsDebugGraphGeometry.width - 12;
  const right = `M${rightX} ${y - 2}l4 4 4-4 4 4`;
  return `<path class="js-debug-axis-break" data-js-debug-axis-break="${esc(group.key)}" data-js-debug-axis-break-value="${esc(scale.threshold)}" d="${esc(`${left} ${right}`)}" fill="none" vector-effect="non-scaling-stroke"></path>`;
}

function debugGraphAxisHtml(group, max) {
  const axisMax = Math.max(0, Number(max) || 0);
  if (group.integerAxis === true) return debugGraphIntegerAxisHtml(group, axisMax);
  const positionMax = axisMax > 0 ? axisMax : 1;
  const scale = group.scale ?? (group.logScale === true);
  if (scale?.mode === 'broken-linear') {
    const threshold = Math.min(positionMax, Number(scale.threshold) || positionMax);
    return `<div class="js-debug-y-axis js-debug-y-axis--broken" data-js-debug-axis="${esc(group.key)}" data-js-debug-axis-break="${esc(threshold)}">
      <span data-js-debug-axis-max="${esc(group.key)}"${debugGraphAxisTickStyle(positionMax, positionMax, scale)}>${esc(debugGraphAxisValueText(axisMax, group.unit, group.key))}</span>
      <span data-js-debug-axis-break-label="${esc(group.key)}"${debugGraphAxisTickStyle(threshold, positionMax, scale)}>${esc(debugGraphAxisValueText(threshold, group.unit, group.key))}</span>
      <span data-js-debug-axis-mid="${esc(group.key)}"${debugGraphAxisTickStyle(threshold / 2, positionMax, scale)}>${esc(debugGraphAxisValueText(threshold / 2, group.unit, group.key))}</span>
      <span data-js-debug-axis-zero="${esc(group.key)}"${debugGraphAxisTickStyle(0, positionMax, scale)}>${esc(debugGraphAxisValueText(0, group.unit, group.key))}</span>
    </div>`;
  }
  return `<div class="js-debug-y-axis${group.axisSide === 'right' ? ' js-debug-y-axis-right' : ''}" data-js-debug-axis="${esc(group.key)}"${group.color ? debugGraphSeriesStyleAttr(group) : ''}>
    <span data-js-debug-axis-max="${esc(group.key)}"${debugGraphAxisTickStyle(positionMax, positionMax, scale)}>${esc(debugGraphAxisValueText(axisMax, group.unit, group.key))}</span>
    <span data-js-debug-axis-mid="${esc(group.key)}"${debugGraphAxisTickStyle(scale === true ? Math.expm1(Math.log1p(positionMax) / 2) : positionMax / 2, positionMax, scale)}>${esc(debugGraphAxisValueText(scale === true ? Math.expm1(Math.log1p(axisMax) / 2) : axisMax / 2, group.unit, group.key))}</span>
    <span data-js-debug-axis-zero="${esc(group.key)}"${debugGraphAxisTickStyle(0, positionMax, scale)}>${esc(debugGraphAxisValueText(0, group.unit, group.key))}</span>
  </div>`;
}

function debugGraphXAxisHtml(domain, renderedResolutionSeconds = null) {
  const startMs = Number(domain?.startMs);
  const endMs = Number(domain?.endMs);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return '';
  const ticks = [
    {name: 'start', ms: startMs},
    {name: 'mid', ms: startMs + ((endMs - startMs) / 2)},
    {name: 'end', ms: endMs},
  ];
  const includeDate = debugGraphLocalDateKey(startMs) !== debugGraphLocalDateKey(endMs);
  // Show seconds when the chart is actually rendering at 1-second resolution — where
  // the data (and the wall-clock slide) genuinely tick every second — regardless of the
  // range's span. Coarser resolutions (10s/60s/300s) show HH:MM because a seconds digit
  // there is fake precision. Keyed off the same effective-resolution owner the Resolution
  // label reads, not a span proxy.
  const resolutionSeconds = renderedResolutionSeconds ?? debugGraphRenderedResolutionSeconds(Date.now());
  const includeSeconds = !includeDate && resolutionSeconds <= 1;
  return `<div class="js-debug-x-axis" data-js-debug-x-axis>
    ${ticks.map(tick => `<span data-js-debug-x-tick="${esc(tick.name)}"${includeDate ? ` data-js-debug-x-date="${esc(debugGraphLocalDateKey(tick.ms))}"` : ''}>${esc(debugGraphTimeLabel(tick.ms, {includeDate, includeSeconds}))}</span>`).join('')}
  </div>`;
}

function debugGraphIsGoProcessId(processId) {
  const key = String(processId || '').trim().toLowerCase().replace(/-/g, '_');
  return key === 'yomux_go' || key === 'yolomux_go';
}

function debugGraphGroupSeriesItems(group, seriesItems) {
  if (group.serviceLoad === true) {
    const metric = debugGraphServiceLoadMetric(group);
    const serviceSeries = seriesItems.filter(series => series.serviceLoad === true
      && (series.serviceMetric || 'cpu') === metric
      && (group.runtimeOnly !== true || String(series.key).startsWith('serviceLoad:runtime:')));
    if (metric === 'cpu' && group.key === 'serversLoad' && group.includeGoProcessCpu === true) {
      const goProcessCpu = seriesItems.filter(series => series.processCpu === true
        && debugGraphIsGoProcessId(series.processId));
      return [...serviceSeries, ...goProcessCpu];
    }
    if (metric === 'cpu' && group.key === 'serversLoad'
      && group.runtimeOnly !== true) {
      return [...serviceSeries, ...seriesItems.filter(series => series.processCpu === true)];
    }
    return serviceSeries;
  }
  if (group.dynamicAgentTokens === true) return seriesItems.filter(series => series.agentTokenSeries === true);
  if (group.dynamicTokenDimension) return seriesItems.filter(series => series.tokenDimension === group.dynamicTokenDimension);
  if (group.macMemoryCard === true) {
    return seriesItems.filter(series => series.key === 'macMemoryPressure' || (series.hostMetric === 'memory' && series.hostProcessId));
  }
  if (group.hostMetric) {
    const hostSeries = seriesItems.filter(series => series.hostMetric === group.hostMetric);
    if (group.hostMetric === 'cpu') {
      return [...hostSeries, ...seriesItems.filter(series => series.key === 'cpu' || series.key === 'systemCpu')];
    }
    if (hostSeries.length || group.hostMetric !== 'cpu') {
      return [...hostSeries, ...seriesItems.filter(series => group.hostMetric === 'memory' && series.key === 'systemMemory')];
    }
    // Existing history predates host process sampling. Keep it readable until those one-second
    // buckets age out instead of rendering an empty CPU chart.
    return seriesItems.filter(series => series.key === 'cpu' || series.key === 'systemCpu');
  }
  const seriesKeys = new Set(group.series);
  return seriesItems.filter(series => seriesKeys.has(series.chartMetricKey || (series.clientMetric === true ? series.metricKey : series.key)));
}

function debugGraphMacMemoryCardAvailable(buckets) {
  return (buckets || []).some(bucket => Number(bucket?.hostMetrics?.macMemoryDetailCount || 0) > 0);
}

function debugGraphResolvedChartGroup(group, buckets) {
  if (group?.key === 'serversLoad' && group.serviceLoad === true) {
    const goOwnedSample = (buckets || []).some(bucket => {
      for (const [key, item] of bucket?.hostMetrics?.serviceLoad?.entries?.() || []) {
        if (debugGraphServiceLoadSampleCount(item, 'cpu') <= 0) continue;
        if (String(key).startsWith('runtime:') || key === 'yomux-go' || key === 'yolomux-go' || String(key).startsWith('yomux-go:process:') || String(key).startsWith('yolomux-go:process:')) return true;
      }
      return false;
    });
    const goProcessCpuSample = (buckets || []).some(bucket => {
      for (const [key, item] of bucket?.servers?.entries?.() || []) {
        if (debugGraphIsGoProcessId(key) && Number(item?.cpuCount || 0) > 0) return true;
      }
      return false;
    });
    if (goOwnedSample || goProcessCpuSample) return {...group, includeGoProcessCpu: true};
    return {
      ...group,
      descKey: 'debug.graph.chart.serversLoad.desc',
      runtimeOnly: false,
      unit: 'percent',
    };
  }
  if (group?.key !== 'memory' || !debugGraphMacMemoryCardAvailable(buckets)) return group;
  return {
    ...group,
    label: 'Memory pressure',
    labelKey: '',
    desc: 'macOS memory pressure with Activity Monitor-style memory facts. Physical allocation and cached files do not by themselves mean the Mac is out of memory.',
    descKey: '',
    series: ['macMemoryPressure'],
    unit: 'percent',
    fixedMax: 100,
    kind: 'area',
    stacked: false,
    capacityMetric: '',
    hostMetric: '',
    macMemoryCard: true,
  };
}

function debugGraphMacMemoryDetailsHtml(buckets) {
  const bucket = [...(buckets || [])].reverse().find(item => Number(item?.hostMetrics?.macMemoryDetailCount || 0) > 0);
  const host = bucket?.hostMetrics;
  if (!host) return '';
  const count = Math.max(1, Number(host.macMemoryDetailCount || 0));
  const facts = [
    ['Physical Memory', 'macPhysicalMemoryTotalBytes'], ['Memory Used', 'macMemoryUsedTotalBytes'], ['Cached Files', 'macCachedFilesTotalBytes'],
    ['Swap Used', 'macSwapUsedTotalBytes'], ['App Memory', 'macAppMemoryTotalBytes'], ['Wired Memory', 'macWiredMemoryTotalBytes'], ['Compressed', 'macCompressedMemoryTotalBytes'],
  ];
  return `<dl class="js-debug-mac-memory-details" data-js-debug-mac-memory-details>${facts.map(([label, key]) => {
    const value = Number(host[key]);
    const text = Number.isFinite(value) ? debugGraphValueText(value / count, 'bytes') : '—';
    return `<div><dt>${esc(label)}</dt><dd>${esc(text)}</dd></div>`;
  }).join('')}</dl>`;
}

function debugGraphCurrentProcessCpuOrdered(seriesItems, currentFirst = false) {
  const current = [];
  const rest = [];
  for (const series of seriesItems || []) {
    (series?.currentProcessCpu === true ? current : rest).push(series);
  }
  return currentFirst ? [...current, ...rest] : [...rest, ...current];
}

function debugGraphLegendSeriesItems(group, groupSeries) {
  const legendKeys = Array.isArray(group?.legendSeries) ? group.legendSeries : null;
  let selected = groupSeries;
  if (legendKeys) {
    const seriesByKey = new Map(groupSeries.map(series => [series.key, series]));
    selected = legendKeys.map(key => seriesByKey.get(key)).filter(Boolean);
  }
  return debugGraphCurrentProcessCpuOrdered(selected, true);
}

function debugGraphMacMemoryProcessPlotSeries(series, buckets) {
  if (series?.hostMetric !== 'memory' || !series.hostProcessId) return series;
  const plotValues = (series.values || []).map((value, index) => {
    const host = buckets?.[index]?.hostMetrics;
    const capacity = Number(host?.macPhysicalMemoryTotalBytes || host?.systemMemoryCapacityTotalBytes || 0)
      / Math.max(1, Number(host?.macMemoryDetailCount || host?.systemMemoryCount || 1));
    return capacity > 0 ? Math.max(0, Number(value) || 0) / capacity * 100 : 0;
  });
  return {...series, plotValues, plotMax: Math.max(0, ...plotValues)};
}

function debugGraphVisibleChartGroups(seriesItems) {
  return jsDebugGraphChartGroups.filter(group => {
    if (!debugGraphChartVisible(group.key)) return false;
    if (group.optional !== true) return true;
    return debugGraphGroupSeriesItems(group, seriesItems).some(series => Number(series?.samples || 0) > 0);
  });
}

function debugGraphStackedSeries(seriesItems) {
  const count = Math.max(0, ...seriesItems.map(series => debugGraphSeriesPlotValues(series).length));
  const totals = Array.from({length: count}, () => 0);
  return seriesItems.map(series => {
    const values = debugGraphSeriesPlotValues(series);
    const stackBaseValues = totals.slice();
    const plotValues = values.map((value, index) => {
      const next = totals[index] + Math.max(0, Number(value) || 0);
      totals[index] = next;
      return next;
    });
    return {
      ...series,
      plotValues,
      stackBaseValues,
      plotHasDataValues: series.hasDataValues || null,
      plotMax: Math.max(0, ...plotValues),
    };
  });
}

function debugGraphChartAxisMax(group, rawMax) {
  const fixedMax = Number(group.fixedMax);
  if (Number.isFinite(fixedMax) && fixedMax > 0) return fixedMax;
  const minimumAxisMax = Math.max(0, Number(group.minimumAxisMax) || 0);
  if (group.exactIntegerAxisMax === true) return Math.max(minimumAxisMax, Math.ceil(Number(rawMax) || 0));
  return debugGraphNiceAxisMax(rawMax, group.unit);
}

function debugGraphChartCapacityMax(group, buckets) {
  if (group.capacityMetric === 'systemMemory') {
    return Math.max(0, ...(buckets || []).map(bucket => {
      const host = bucket?.hostMetrics;
      return Number(host?.systemMemoryCount || 0) > 0
        ? Number(host.systemMemoryCapacityTotalBytes || 0) / Number(host.systemMemoryCount || 1)
        : 0;
    }));
  }
  if (group.capacityMetric === 'gpuMemory') {
    return Math.max(0, ...(buckets || []).map(bucket => {
      if (!(bucket?.hostMetrics?.gpuDevices instanceof Map)) return 0;
      let total = 0;
      for (const item of bucket.hostMetrics.gpuDevices.values()) {
        if (Number(item?.samples || 0) > 0) total += Number(item.memoryCapacityTotalBytes || 0) / Number(item.samples || 1);
      }
      return total;
    }));
  }
  return 0;
}

function debugGraphBucketsForChartGroup(group, defaultBuckets, nowMs = Date.now(), tokenBuckets = null) {
  if (group?.key === 'agentTokens' || group?.key === 'modelTokens') return tokenBuckets || debugGraphAgentTokenDisplayBuckets(nowMs);
  const bucketSeconds = Number(group?.bucketSeconds);
  if (Number.isFinite(bucketSeconds) && bucketSeconds > 0) {
    return debugGraphDisplayBuckets(nowMs, {minimumResolutionSeconds: bucketSeconds, rangeSeconds: debugRuntimeState.graphRangeSeconds});
  }
  return defaultBuckets;
}

function debugGraphRenderedResolutionSeconds(nowMs = Date.now(), tokenBuckets = debugGraphAgentTokenDisplayBuckets(nowMs)) {
  const resolutions = tokenBuckets
    .map(bucket => Number(bucket?.durationMs) / 1000)
    .filter(value => Number.isFinite(value) && value > 0);
  return Math.max(debugGraphDisplayResolutionMs(debugGraphDomain(nowMs), 0, nowMs) / 1000, ...resolutions);
}

function debugGraphHoverBucketIndex(buckets, timestamp) {
  let low = 0;
  let high = buckets.length - 1;
  let index = -1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (Number(buckets[middle]?.startMs) <= timestamp) {
      index = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (index < 0) return -1;
  const bucket = buckets[index];
  const end = Number(bucket?.startMs) + Math.max(1, Number(bucket?.durationMs) || 0);
  return timestamp < end ? index : -1;
}

function debugGraphDirectHoverSeriesKey(event) {
  const target = event?.target?.closest?.('[data-js-debug-series], [data-js-debug-area-series]');
  return String(target?.dataset?.jsDebugSeries || target?.dataset?.jsDebugAreaSeries || '');
}

function debugGraphNearestHoverSeriesAtTime(chart, timestamp, event, groupKey) {
  const data = jsDebugGraphHoverChartData.get(String(chart?.dataset?.jsDebugChart || ''));
  if (data?.group?.key !== groupKey) return null;
  const index = debugGraphHoverBucketIndex(data.buckets, timestamp);
  if (index < 0) return null;
  const available = (data.hoverSeries || data.groupSeries)
    .filter(series => !Array.isArray(series.hasDataValues) || series.hasDataValues[index] === true);
  if (!available.length) return null;
  const directKey = debugGraphDirectHoverSeriesKey(event);
  const direct = available.find(series => series.key === directKey);
  if (direct) return direct;
  const svg = chart?.querySelector?.('.js-debug-line-chart');
  const rect = svg?.getBoundingClientRect?.();
  const clientY = Number(event?.clientY);
  if (!Number.isFinite(clientY) || !Number.isFinite(Number(rect?.top)) || !Number.isFinite(Number(rect?.height)) || Number(rect.height) <= 0) return available[0];
  const pointerY = ((clientY - Number(rect.top)) / Number(rect.height)) * jsDebugGraphGeometry.height;
  const axisMax = Math.max(1, Number(chart?.dataset?.jsDebugChartAxisMax) || 0);
  const scaleName = String(chart?.dataset?.jsDebugChartScale || 'linear');
  const scale = scaleName === 'broken-linear'
    ? {mode: 'broken-linear', threshold: Number(chart?.dataset?.jsDebugChartAxisBreak) || axisMax, upperFraction: 0.18}
    : scaleName === 'log';
  return available.reduce((nearest, series) => {
    const renderedValues = Array.isArray(series.plotValues) ? series.plotValues : series.values;
    const startValue = Math.max(0, Number(renderedValues?.[index]) || 0);
    const startTime = Number(series.times?.[index]);
    const nextIndex = index + 1;
    const nextAvailable = nextIndex < renderedValues.length
      && (!Array.isArray(series.hasDataValues) || series.hasDataValues[nextIndex] === true);
    const nextTime = Number(series.times?.[nextIndex]);
    const nextValue = Math.max(0, Number(renderedValues?.[nextIndex]) || 0);
    const fraction = nextAvailable && Number.isFinite(startTime) && Number.isFinite(nextTime) && nextTime > startTime
      ? Math.max(0, Math.min(1, (Number(timestamp) - startTime) / (nextTime - startTime)))
      : 0;
    const renderedValue = startValue + ((nextValue - startValue) * fraction);
    const seriesAxis = debugGraphSeriesAxis(data.group, series, axisMax, Number(chart?.dataset?.jsDebugChartSecondaryMax) || 0, scale);
    const renderedY = debugGraphPlotYForValue(renderedValue, seriesAxis.max, seriesAxis.scale);
    let distance = Math.abs(renderedY - pointerY);
    if (Array.isArray(series.stackBaseValues)) {
      const startBase = Math.max(0, Number(series.stackBaseValues[index]) || 0);
      const nextBase = Math.max(0, Number(series.stackBaseValues[nextIndex]) || 0);
      const renderedBase = startBase + ((nextBase - startBase) * fraction);
      const baseY = debugGraphPlotYForValue(renderedBase, seriesAxis.max, seriesAxis.scale);
      const minimumY = Math.min(renderedY, baseY);
      const maximumY = Math.max(renderedY, baseY);
      distance = pointerY >= minimumY && pointerY <= maximumY
        ? 0
        : Math.min(Math.abs(pointerY - minimumY), Math.abs(pointerY - maximumY));
    }
    return !nearest || distance < nearest.distance ? {series, distance} : nearest;
  }, null)?.series || available[0];
}

function debugGraphServiceLoadHoverSeriesAtTime(chart, timestamp, event) {
  return debugGraphNearestHoverSeriesAtTime(chart, timestamp, event, String(chart?.dataset?.jsDebugChart || ''));
}

function debugGraphHoverDetailAtTime(chart, timestamp, event) {
  const key = String(chart?.dataset?.jsDebugChart || '');
  const data = jsDebugGraphHoverChartData.get(key);
  if (data?.group?.serviceLoad === true) {
    const index = debugGraphHoverBucketIndex(data.buckets, timestamp);
    const series = debugGraphServiceLoadHoverSeriesAtTime(chart, timestamp, event);
    if (index < 0 || !series) return {text: debugGraphValueText(0, data.group.unit), seriesKey: ''};
    return {
      text: `${series.label}: ${debugGraphValueText(series.values?.[index], data.group.unit)}`,
      seriesKey: series.key,
    };
  }
  if (data?.group?.key === 'cpu' || data?.group?.timingUnits || data?.group?.secondaryUnit || data?.group?.hostMetric === 'diskUsage') {
    const index = debugGraphHoverBucketIndex(data.buckets, timestamp);
    const series = debugGraphNearestHoverSeriesAtTime(chart, timestamp, event, data.group.key);
    if (index >= 0 && series && (!Array.isArray(series.hasDataValues) || series.hasDataValues[index] === true)) {
      return {
        text: `${series.label}: ${debugGraphValueText(series.values?.[index], data.group.timingUnits ? series.unit : (data.group.secondaryUnit ? (series.unit === data.group.secondaryUnit ? series.unit : data.group.unit) : 'percent'))}`,
        ...(data.group.hostMetric === 'diskUsage' ? {critical: debugGraphSeriesNeedsAttention(series, series.values?.[index])} : {}),
        seriesKey: series.key,
      };
    }
  }
  return {text: debugGraphHoverValueAtTime(chart, timestamp), seriesKey: ''};
}

function debugGraphHoverValueAtTime(chart, timestamp) {
  const key = String(chart?.dataset?.jsDebugChart || '');
  const data = jsDebugGraphHoverChartData.get(key);
  if (!data) return debugGraphValueText(0, chart?.dataset?.jsDebugChartUnit);
  const index = debugGraphHoverBucketIndex(data.buckets, timestamp);
  if (index < 0) return debugGraphValueText(0, data.group.unit);
  const series = data.group.macMemoryCard === true
    ? data.groupSeries.filter(item => item.key === 'macMemoryPressure')
    : data.group.key === 'activity'
    ? data.groupSeries.filter(item => item.key !== 'idleAgents')
    : data.groupSeries;
  if (data.group.timingUnits || data.group.secondaryUnit) return series
    .filter(item => !Array.isArray(item.hasDataValues) || item.hasDataValues[index] === true)
    .map(item => `${item.label}: ${debugGraphValueText(item.values?.[index], data.group.timingUnits ? item.unit : (item.unit === data.group.secondaryUnit ? item.unit : data.group.unit))}`)
    .join(' · ') || debugGraphValueText(0, data.group.unit);
  const values = series
    .filter(item => !Array.isArray(item.hasDataValues) || item.hasDataValues[index] === true)
    .map(item => Math.max(0, Number(item.values?.[index]) || 0));
  const value = data.group.stacked === true
    ? values.reduce((total, item) => total + item, 0)
    : Math.max(0, ...values);
  return debugGraphValueText(value, data.group.unit);
}

function debugGraphTokenHoverDetailAtTime(chart, timestamp) {
  const key = String(chart?.dataset?.jsDebugChart || '');
  const data = jsDebugGraphHoverChartData.get(key);
  if (!data || !['agentTokens', 'modelTokens'].includes(data.group?.key)) return null;
  const index = debugGraphHoverBucketIndex(data.buckets, timestamp);
  const bucket = index >= 0 ? data.buckets[index] : null;
  const startMs = Number(bucket?.startMs);
  const endMs = startMs + Math.max(1, Number(bucket?.durationMs) || 0);
  const hoveredTime = debugGraphTimeLabel(timestamp, {includeSeconds: false});
  const span = Number.isFinite(startMs)
    ? `${debugGraphTimeLabel(startMs, {includeSeconds: false})}–${debugGraphTimeLabel(endMs, {includeSeconds: false})}`
    : hoveredTime;
  if (index < 0) return {span, detail: debugGraphCostText('debug.graph.tokens.noData', 'No token samples'), noData: true};
  const activeSeries = data.groupSeries
    .filter(series => !data.group.dynamicTokenDimension || series.tokenDimension === data.group.dynamicTokenDimension)
    .filter(series => !Array.isArray(series.hasDataValues) || series.hasDataValues[index] === true);
  const sampleCount = activeSeries.reduce((total, series) => {
    const provenance = Array.isArray(series.provenanceValues) ? series.provenanceValues[index] : null;
    return total + Math.max(0, Number(provenance?.sampleCount) || 0);
  }, 0);
  if (!activeSeries.length || sampleCount <= 0) {
    return {span, detail: debugGraphCostText('debug.graph.tokens.noData', 'No token samples'), noData: true};
  }
  const value = debugGraphHoverValueAtTime(chart, timestamp);
  const sampleLabel = sampleCount === 1 ? 'sample' : 'samples';
  return {span, detail: `${value} · ${debugSystemNumber(sampleCount)} ${sampleLabel}`, noData: false};
}

function debugGraphHoverProvenanceAtTime(chart, timestamp, seriesKey = '') {
  const key = String(chart?.dataset?.jsDebugChart || '');
  const data = jsDebugGraphHoverChartData.get(key);
  if (!data) return [];
  const index = debugGraphHoverBucketIndex(data.buckets, timestamp);
  if (index < 0) return [];
  return data.groupSeries.flatMap(series => {
    if (seriesKey && series.key !== seriesKey) return [];
    if (Array.isArray(series.hasDataValues) && series.hasDataValues[index] !== true) return [];
    const provenance = Array.isArray(series.provenanceValues) ? series.provenanceValues[index] : null;
    return provenance ? [{series: series.key, ...provenance}] : [];
  });
}

function debugGraphHeldProvenanceText(provenance) {
  const held = (provenance || []).filter(item => item?.held === true && Number.isFinite(Number(item.sampleTimeMs)));
  if (!held.length) return '';
  const sampleTimeMs = Math.max(...held.map(item => Number(item.sampleTimeMs)));
  const sampleCount = held
    .filter(item => Number(item.sampleTimeMs) === sampleTimeMs)
    .reduce((total, item) => total + Math.max(0, Number(item.sampleCount) || 0), 0);
  return `↳ ${debugGraphExactTimeLabel(sampleTimeMs)} · n=${debugSystemNumber(sampleCount)}`;
}

function debugGraphLivePulseHtml(groupSeries, buckets, domain, nowMs = Date.now()) {
  if (domain?.zoomed || Number(domain?.rangeSeconds) > 3600) return '';
  const domainEnd = Number(domain?.endMs);
  if (!Number.isFinite(domainEnd) || nowMs > domainEnd + 1000) return '';
  // The live edge is the cell that contains "now" at this chart's own display
  // resolution. Mark it on EVERY live chart whether or not a sample has landed
  // in it yet: sparse charts (agent/model tokens) have no data bucket at the
  // edge but are still live, so the shared heartbeat must appear there too. The
  // pulse only ever marks this one ongoing cell, never a gap, and its paint is
  // driven solely by the shared agent-status opacity clock.
  const durationMs = Math.max(1, Number(buckets?.at?.(-1)?.durationMs) || debugGraphBucketDurationForTime(nowMs, nowMs));
  const startMs = Math.floor(nowMs / durationMs) * durationMs;
  const xStart = debugGraphXForTime(startMs, domain);
  const xLimit = debugGraphXForTime(startMs + durationMs, domain);
  // At one-second resolution a live cell is sub-pixel on the 1200-unit viewBox. A
  // sub-pixel strip at the right edge is effectively invisible (and gets clipped),
  // even though the animation is running. Keep a small, bounded strip inside the
  // plot so the live green pulse is visible at every supported chart width.
  const graphWidth = Math.max(1, Number(jsDebugGraphGeometry.width) || 1);
  const minimumWidth = Math.max(8, graphWidth / 120);
  const width = Math.min(graphWidth, Math.max(minimumWidth, xLimit - xStart));
  const visibleXStart = Math.max(0, Math.min(graphWidth - width, xStart));
  return `<rect class="js-debug-live-pulse heartbeat-pulse" data-js-debug-live-pulse x="${esc(visibleXStart)}" y="0" width="${esc(width)}" height="${esc(jsDebugGraphGeometry.height)}" pointer-events="none"></rect>`;
}

function debugGraphStatsAgentState(state) {
  const key = agentWindowStateKey(String(state || '').trim().toLowerCase());
  if (key === STATE_KEY.working) return STATE_KEY.working;
  if (key === 'ask' || key === 'approval' || key === 'needs-input') return 'attention';
  if (key === 'transition' || key === 'cooldown') return 'cooldown';
  if (key === 'error' || key === 'failed' || key === 'blocked') return 'blocked';
  if (key === 'unavailable') return 'unavailable';
  return STATE_KEY.idle;
}

function debugGraphStatsAgentWindowRows() {
  const status = jsDebugStatsAgentStatusState.payload;
  if (!status || status.available !== true) return {rows: [], revision: 0};
  const statusPayload = status.payload && typeof status.payload === 'object' ? status.payload : {};
  const revision = Math.max(
    0,
    Number(statusPayload.snapshot_revision || 0),
    Number(jsDebugStatsAgentStatusState.revision || 0),
  );
  const rows = [];
  const agents = Array.isArray(status.agents) ? status.agents : [];
  for (const entry of agents) {
    if (!entry || typeof entry !== 'object') continue;
    const identity = String(entry.id || '').split('|');
    const session = String(entry.session || identity[0] || '').trim();
    const window = String(entry.window || entry.window_index || identity[1] || '').trim();
    const pane = String(entry.pane || entry.pane_target || identity[2] || '').trim();
    const kind = agentWindowKind(entry.kind);
    if (!session || !kind || (!window && !pane)) continue;
    const agent = {
      ...entry,
      kind,
      state: debugGraphStatsAgentState(entry.state),
      window,
      window_index: window || null,
      pane,
      pane_target: pane,
      window_label: agentWindowCanonicalLabel(window || null, kind, kind),
    };
    rows.push({session, agent, kind, revision});
  }
  return {rows, revision};
}

const jsDebugStatsAgentStatusFreshnessMs = 10_000;

function debugStatsAgentStatusConsumerVisible() {
  // The Go-only roster is supplementary data for the live Agents detail under the
  // activity chart. Stats snapshots and SSE already carry aggregate counts and
  // revisions, so polling this endpoint while another Debug subtab is active (or
  // while the activity chart is hidden) only creates traffic with no visible consumer.
  // The full Go page uses the same supplementary roster: its activity fallback is
  // intentionally unversioned, so without this read the detail permanently labels
  // otherwise-current Go rows as stale and can hide the working marker behind the
  // compatibility row.
  const statsOnly = typeof statsOnlyBootEnabled === 'function' && statsOnlyBootEnabled();
  const goBackend = typeof goAgentStatusUsesActivityFallback === 'function' && goAgentStatusUsesActivityFallback();
  if (!statsOnly && !goBackend) return false;
  if (typeof jsDebugStatsPanelVisible === 'function' && !jsDebugStatsPanelVisible()) return false;
  if (typeof debugRuntimeState !== 'undefined' && debugRuntimeState.subTab !== 'graph') return false;
  if (typeof debugGraphChartVisible === 'function' && !debugGraphChartVisible('activity')) return false;
  return true;
}

async function refreshDebugStatsAgentStatus({force = false} = {}) {
  // Python's full application boot has no stats-agent-status route because it
  // already owns /api/auto-approve. This supplementary stats projection is
  // only needed for the negotiated Go stats-only surface.
  if (typeof debugStatsAgentStatusConsumerVisible === 'function' && !debugStatsAgentStatusConsumerVisible()) return null;
  if (jsDebugStatsAgentStatusState.inFlight) return jsDebugStatsAgentStatusState.inFlight;
  const nowMs = Date.now();
  const updatedAtMs = Number(jsDebugStatsAgentStatusState.updatedAtMs || 0);
  const lastForcedAtMs = Number(jsDebugStatsAgentStatusState.lastForcedAtMs || 0);
  const fresh = updatedAtMs > 0 && nowMs - updatedAtMs < jsDebugStatsAgentStatusFreshnessMs;
  const forcedFresh = lastForcedAtMs > 0 && nowMs - lastForcedAtMs < jsDebugStatsAgentStatusFreshnessMs;
  if ((!force && fresh) || (force && forcedFresh && jsDebugStatsAgentStatusState.payload)) {
    return jsDebugStatsAgentStatusState.payload;
  }
  if (force) jsDebugStatsAgentStatusState.lastForcedAtMs = nowMs;
  const request = (async () => {
    try {
      const payload = await apiFetchJson('/api/stats-agent-status', {cache: 'no-store'});
      jsDebugStatsAgentStatusState.payload = payload && typeof payload === 'object' ? payload : null;
      jsDebugStatsAgentStatusState.revision = debugGraphStatsAgentWindowRows().revision;
      jsDebugStatsAgentStatusState.updatedAtMs = Date.now();
    } catch (error) {
      // A typed unavailable response is still useful to the detail renderer; a
      // transport error must not make the stats stream fail or invent a roster.
      jsDebugStatsAgentStatusState.payload = error?.payload && typeof error.payload === 'object' ? error.payload : null;
      jsDebugStatsAgentStatusState.revision = 0;
      jsDebugStatsAgentStatusState.updatedAtMs = Date.now();
    }
    refreshDebugAgentWindowLiveDetails();
    return jsDebugStatsAgentStatusState.payload;
  })();
  jsDebugStatsAgentStatusState.inFlight = request;
  try {
    return await request;
  } finally {
    if (jsDebugStatsAgentStatusState.inFlight === request) jsDebugStatsAgentStatusState.inFlight = null;
  }
}

function debugGraphLiveAgentWindowRows() {
  const rows = [];
  const rowIndexes = new Map();
  const revisions = new Set();
  const sessionRevisions = new Map();
  const appendRow = row => {
    const key = `${row.session}\u0000${agentWindowPhysicalKey(row.agent)}\u0000${row.kind}`;
    const existingIndex = rowIndexes.get(key);
    if (existingIndex === undefined) {
      rowIndexes.set(key, rows.length);
      rows.push(row);
      return;
    }
    const existing = rows[existingIndex];
    if (Number(row.revision || 0) >= Number(existing.revision || 0)) rows[existingIndex] = row;
  };
  for (const [session, payload] of autoApproveStates.entries()) {
    const revision = agentWindowSnapshotRevision(payload);
    if (revision > 0) revisions.add(revision);
    sessionRevisions.set(String(session), revision);
    for (const agent of agentWindowPayloadRows(payload?.agent_windows)) {
      const kind = agentWindowKind(agent?.kind);
      const physical = agentWindowPhysicalKey(agent);
      if (!kind || !physical) continue;
      appendRow({session, agent, kind, revision});
    }
  }
  const statsRows = typeof debugGraphStatsAgentWindowRows === 'function'
    ? debugGraphStatsAgentWindowRows()
    : {rows: [], revision: 0};
  const statsStatus = typeof jsDebugStatsAgentStatusState !== 'undefined'
    ? jsDebugStatsAgentStatusState.payload
    : null;
  const statsRosterAuthoritative = statsStatus?.available === true && Number(statsRows.revision || 0) > 0;
  if (statsRosterAuthoritative) {
    // A revisioned empty roster is a real transition, not a missing response.
    // Retire fallback rows that disappeared from the stats owner's global roster
    // before merging the new rows, otherwise a closed working pane remains visible.
    const authoritativeKeys = new Set(statsRows.rows.map(row => (
      `${row.session}\u0000${agentWindowPhysicalKey(row.agent)}\u0000${row.kind}`
    )));
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      const key = `${row.session}\u0000${agentWindowPhysicalKey(row.agent)}\u0000${row.kind}`;
      if (authoritativeKeys.has(key) || row.revision > statsRows.revision) continue;
      rows.splice(index, 1);
    }
    rowIndexes.clear();
    rows.forEach((row, index) => rowIndexes.set(`${row.session}\u0000${agentWindowPhysicalKey(row.agent)}\u0000${row.kind}`, index));
  }
  for (const row of statsRows.rows) {
    appendRow(row);
    sessionRevisions.set(String(row.session), Math.max(sessionRevisions.get(String(row.session)) || 0, row.revision));
    if (row.revision > 0) revisions.add(row.revision);
  }
  rows.sort((left, right) => String(left.session).localeCompare(String(right.session))
    || (agentWindowIndex(left.agent) ?? Number.MAX_SAFE_INTEGER) - (agentWindowIndex(right.agent) ?? Number.MAX_SAFE_INTEGER)
    || left.kind.localeCompare(right.kind));
  return {rows, revisions, sessionRevisions};
}

function debugGraphLiveAgentWindowDetailHtml(groupKey = 'activity') {
  const chartRevision = Number(jsDebugStatsPollState.agentWindowSnapshotRevision) || 0;
  const {rows, revisions, sessionRevisions} = debugGraphLiveAgentWindowRows();
  const statsOnly = typeof statsOnlyBootEnabled === 'function' && statsOnlyBootEnabled();
  const statsStatus = typeof jsDebugStatsAgentStatusState !== 'undefined'
    ? jsDebugStatsAgentStatusState.payload
    : null;
  if (statsOnly && statsStatus && statsStatus.available !== true) {
    const reason = String(statsStatus.unavailable?.reason || 'agent-status-unavailable').trim();
    return `<div class="js-debug-agent-window-detail" data-js-debug-agent-window-detail="${esc(groupKey)}" data-js-debug-agent-window-detail-state="unavailable"><span>${esc(`Live status unavailable: ${reason}`)}</span></div>`;
  }
  if (statsOnly && statsStatus?.available === true && Number(statsStatus.counts?.total || 0) > 0 && !rows.length) {
    return `<div class="js-debug-agent-window-detail" data-js-debug-agent-window-detail="${esc(groupKey)}" data-js-debug-agent-window-detail-state="unavailable"><span>${esc('Live status roster unavailable')}</span></div>`;
  }
  if (!chartRevision) {
    return `<div class="js-debug-agent-window-detail" data-js-debug-agent-window-detail="${esc(groupKey)}" data-js-debug-agent-window-detail-state="changed">${esc('Live status is waiting for the chart snapshot')}</div>`;
  }
  // A live status payload may advance after the chart's accepted snapshot while
  // the next stats poll is in flight. Newer rows are still authoritative live
  // truth; only rows older than the chart (or missing a revision) are stale.
  const currentRows = rows.filter(row => row.revision >= chartRevision);
  const staleSessions = [...new Set(rows
    .filter(row => row.revision < chartRevision)
    .map(row => String(row.session)))]
    .sort((left, right) => left.localeCompare(right))
    .map(session => ({session, revision: Number(sessionRevisions.get(session)) || 0}));
  // A stale revision means these rows may be old, not that the known roster is empty.
  // Keep the count and breakdown honest while the per-session stale text explains freshness.
  const sessions = new Set(rows.map(row => row.session));
  // ONE compact summary carries the stale count; the per-session stale specifics move under the
  // Live breakdown rather than being repeated as header prose.
  const summary = `${rows.length} agent windows across ${sessions.size} sessions${staleSessions.length ? ` (${staleSessions.length} stale)` : ''}`;
  const details = rows.map(({session, agent, kind}) => {
    const label = agentWindowCanonicalLabel(agentWindowIndex(agent), kind, kind);
    const state = agentWindowStateKey(agent?.state);
    return `<li>${esc(session)} → ${esc(label)} → ${esc(kind)} → ${esc(state)}</li>`;
  }).join('');
  const stalePerSession = staleSessions.length
    ? `<ul class="js-debug-agent-window-detail-stale">${staleSessions.map(item => `<li>${esc(`${item.session} status is stale (rev ${item.revision || 'missing'} vs ${chartRevision})`)}</li>`).join('')}</ul>`
    : '';
  const state = staleSessions.length ? 'stale' : 'current';
  return `<div class="js-debug-agent-window-detail" data-js-debug-agent-window-detail="${esc(groupKey)}" data-js-debug-agent-window-detail-state="${state}"><span>${esc(summary)}</span><details><summary>${esc('Live breakdown')}</summary><ul>${details}</ul>${stalePerSession}</details></div>`;
}

function refreshDebugAgentWindowLiveDetails() {
  for (const detail of document.querySelectorAll('[data-js-debug-agent-window-detail]')) {
    detail.outerHTML = debugGraphLiveAgentWindowDetailHtml(detail.dataset.jsDebugAgentWindowDetail || 'activity');
  }
}

// Plotting and pointer hit-testing must use the same scale for each measurement.
function debugGraphSeriesAxis(group, series, primaryMax, secondaryMax, primaryScale = false) {
  const secondary = Boolean(group.secondaryUnit && series.unit === group.secondaryUnit);
  return {max: Math.max(secondary ? secondaryMax : primaryMax, 1), scale: secondary ? false : primaryScale};
}

function debugGraphChartHtml(group, seriesItems, domain, buckets = [], overlayBuckets = buckets, disconnectedRanges = null, options = {}) {
  group = debugGraphResolvedChartGroup(group, buckets);
  const groupLabel = debugGraphChartLabel(group, buckets);
  const groupTitleAttrs = debugGraphExplainAttrs(groupLabel, group.descKey, {attribute: 'data-js-debug-chart-desc'});
  const selectedGroupSeries = debugGraphGroupSeriesItems(group, seriesItems);
  const groupSeries = group.macMemoryCard === true
    ? selectedGroupSeries.map(series => debugGraphMacMemoryProcessPlotSeries(series, buckets))
    : selectedGroupSeries;
  // Series lines/areas stay continuous across every covered span and break only
  // at these genuine no-data ranges (the same holes painted as red no-data bands).
  const genuineNoDataRanges = debugGraphChartGenuineNoDataRanges(group, domain, overlayBuckets, disconnectedRanges, groupSeries);
  const legendSeries = debugGraphLegendSeriesItems(group, groupSeries);
  const plottedGroupSeries = groupSeries.filter(series => series.movingAverageOnly !== true && series.overlayLineOnly !== true);
  const overlayLineSeries = groupSeries.filter(series => series.overlayLineOnly === true);
  const areaSeries = plottedGroupSeries.filter(series => debugGraphSeriesUsesArea(series, group.kind));
  const lineSeries = debugGraphCurrentProcessCpuOrdered(
    group.kind === 'area' ? plottedGroupSeries.filter(series => !areaSeries.includes(series)) : plottedGroupSeries,
  );
  const plotSeries = group.kind === 'area'
    ? debugGraphStackedSeries(areaSeries)
    : (group.stacked === true ? debugGraphStackedSeries(plottedGroupSeries) : plottedGroupSeries);
  const hoverSeries = group.kind === 'area' ? [...plotSeries, ...lineSeries] : groupSeries;
  jsDebugGraphHoverChartData.set(group.key, {buckets, group, groupSeries, hoverSeries});
  // Both subviews stay mounted so switching modes preserves their DOM. Namespace the
  // SVG paint-server IDs by surface; otherwise Cost bars resolve Graphs' now-hidden
  // <pattern> definitions and become invisible even though both views share the data.
  const patternScope = String(options.patternScope || `graphs-${group.key}`).replace(/[^A-Za-z0-9_-]/g, '-');
  const scopedPatternSeries = series => ({...series, agentTokenPatternScope: patternScope});
  const renderedLegendSeries = legendSeries.map(scopedPatternSeries);
  const renderedPlotSeries = plotSeries.map(scopedPatternSeries);
  const spikeAxis = (group.key === 'agentTokens' || group.key === 'modelTokens')
    ? options.spikeAxis
    : (group.key === 'serversLoad' ? debugGraphServiceLoadAxisDescriptor(group, plotSeries, lineSeries) : null);
  const plotScale = spikeAxis?.scale || debugGraphUsesLogScale(group, plotSeries);
  const movingAverageSeries = groupSeries.filter(series => Number(series.movingAverageSamples || 0) > 0);
  const primaryPlotSeries = group.secondaryUnit ? plotSeries.filter(series => series.unit !== group.secondaryUnit) : plotSeries;
  const primaryLineSeries = group.secondaryUnit ? lineSeries.filter(series => series.unit !== group.secondaryUnit) : lineSeries;
  const secondaryMax = group.secondaryUnit ? Math.max(1, debugGraphChartAxisMax({unit: group.secondaryUnit}, Math.max(0, ...plotSeries.filter(series => series.unit === group.secondaryUnit).map(series => Number(series.plotMax ?? series.max) || 0)))) : 0;
  const seriesAxis = series => debugGraphSeriesAxis(group, series, axisMax, secondaryMax, plotScale);
  const rawMax = Math.max(0, ...primaryPlotSeries.map(series => Number(series.plotMax ?? series.max) || 0), ...primaryLineSeries.map(series => Number(series.max) || 0), debugGraphChartCapacityMax(group, buckets));
  const max = spikeAxis ? spikeAxis.axisMax : debugGraphChartAxisMax(group, rawMax);
  const axisMax = max > 0 ? max : 0;
  const chartClasses = ['js-debug-chart'];
  if (group.dynamicAgentTokens === true || group.dynamicTokenDimension) chartClasses.push('js-debug-chart--token-agents');
  if (group.macMemoryCard === true) chartClasses.push('js-debug-chart--mac-memory');
  if (jsDebugAgentHistoryRefill?.busy() && ['agentTokens', 'modelTokens'].includes(group.key)) {
    return `<div class="js-debug-chart" data-js-debug-chart="${esc(group.key)}">${jsDebugAgentHistoryRefill.waitHtml()}</div>`;
  }
  const bucketSeconds = Number(group.bucketSeconds);
  const bucketAttr = Number.isFinite(bucketSeconds) && bucketSeconds > 0 ? ` data-js-debug-chart-bucket-seconds="${esc(bucketSeconds)}"` : '';
  const displayedSummary = debugGraphDisplayedSummary(group, buckets);
  const displayedSummaryHtml = displayedSummary === null
    ? ''
    : `<span class="js-debug-chart-summary"${debugGraphExplainAttrs(displayedSummary.text, displayedSummary.descKey, {attribute: 'data-js-debug-summary-desc'})} data-js-debug-${esc(displayedSummary.attribute)}="${esc(displayedSummary.value)}">${esc(displayedSummary.text)}</span>`;
  const gpuUnavailable = (group.hostMetric === 'gpuUtil' || group.hostMetric === 'gpuMemory') && !groupSeries.length;
  // A GPU chart with no device series must explain itself precisely, never the ambiguous
  // generic "None" (screenshot 010): distinguish a host with NO GPU telemetry at all from
  // one whose samples exist outside the current window.
  const gpuUnavailableText = gpuUnavailable
    ? (debugGraphAnyGpuDeviceSamplesCached()
      ? debugGraphCostText('debug.graph.gpuNoWindowSamples', 'No GPU samples in this time window')
      : debugGraphCostText('debug.graph.gpuUnavailableHost', 'GPU telemetry is not available on this host'))
    : '';
  const memoryUnavailable = group.hostMetric === 'memory'
    && !groupSeries.some(series => Number(series?.samples || 0) > 0);
  const memoryUnavailableText = memoryUnavailable
    ? (debugGraphAnyMemorySamplesCached()
      ? 'No memory samples in this time window'
      : 'Memory telemetry is not available on this host')
    : '';
  const tokenUnavailable = group.noDataWhenEmpty === true && groupSeries.length === 0;
  const tokenUnavailableText = tokenUnavailable
    ? debugGraphCostText('debug.graph.tokens.noData', 'No token samples')
    : '';
  const chartUnavailable = gpuUnavailable || memoryUnavailable || tokenUnavailable;
  const chartUnavailableText = gpuUnavailableText || memoryUnavailableText || tokenUnavailableText;
  const scaleAttr = plotScale?.mode === 'broken-linear' ? 'broken-linear' : (plotScale === true ? 'log' : 'linear');
  const breakAttr = plotScale?.mode === 'broken-linear' ? ` data-js-debug-chart-axis-break="${esc(plotScale.threshold)}"` : '';
  return `<section class="${esc(chartClasses.join(' '))}" data-js-debug-chart="${esc(group.key)}" data-js-debug-chart-kind="${esc(group.kind || 'line')}" data-js-debug-chart-axis-max="${esc(axisMax)}" data-js-debug-chart-unit="${esc(group.unit || '')}"${group.secondaryUnit ? ` data-js-debug-chart-secondary-unit="${esc(group.secondaryUnit)}" data-js-debug-chart-secondary-max="${esc(secondaryMax)}"` : ''}${spikeAxis && (group.key === 'agentTokens' || group.key === 'modelTokens') ? ' data-js-debug-token-axis="shared"' : ''}${breakAttr}${bucketAttr}${group.stacked === true ? ' data-js-debug-chart-stacked="true"' : ''} data-js-debug-chart-scale="${esc(scaleAttr)}">
      <div class="js-debug-chart-head">
      <div class="js-debug-chart-heading-row">
        <span class="js-debug-chart-title"${groupTitleAttrs}>${esc(groupLabel)}</span>
        ${group.key === 'serversLoad' ? debugGraphServiceLoadModeControlsHtml(buckets, group) : displayedSummaryHtml}
        ${options.closable === false ? '' : `<button type="button" class="js-debug-chart-close control-active-hover" data-js-debug-chart-close="${esc(group.key)}" aria-label="${esc(t('common.close'))} ${esc(groupLabel)}" title="${esc(t('common.close'))}">×</button>`}
      </div>
      ${group.key === 'activity' ? debugGraphLiveAgentWindowDetailHtml(group.key) : ''}
      ${chartUnavailable ? '' : debugGraphLegendHtml(renderedLegendSeries, {kind: group.kind, timingUnits: Boolean(group.timingUnits || group.secondaryUnit)})}
      ${group.macMemoryCard === true ? debugGraphMacMemoryDetailsHtml(buckets) : ''}
    </div>
    ${chartUnavailable ? `<div class="js-debug-chart-unavailable"${gpuUnavailable ? ` data-js-debug-gpu-unavailable="${esc(group.key)}"` : ' data-js-debug-agent-billable-unavailable'}>${esc(chartUnavailableText)}</div>` : `<div class="js-debug-chart-body${group.secondaryUnit ? ' js-debug-chart-body--dual-axis' : ''}">
      ${debugGraphAxisHtml({...group, scale: plotScale}, axisMax)}
      <div class="js-debug-plot">
        <svg class="js-debug-line-chart" viewBox="0 0 ${esc(jsDebugGraphGeometry.width)} ${esc(jsDebugGraphGeometry.height)}" role="img" aria-label="${esc(groupLabel)}" preserveAspectRatio="none">
          ${group.kind === 'bar' ? debugGraphAgentTokenPatternDefsHtml(renderedPlotSeries) : ''}
          ${group.kind === 'area' && group.serviceLoad === true ? debugGraphServiceLoadPatternDefinitionsHtml(renderedPlotSeries, patternScope) : ''}
          ${group.kind === 'area' ? renderedPlotSeries.map(series => debugGraphAreaPathHtml(series, Math.max(axisMax, 1), domain, genuineNoDataRanges, patternScope)).join('') : ''}
          ${group.kind === 'bar' ? renderedPlotSeries.map(series => debugGraphBarRectsHtml({...series, zeroBar: group.zeroBar === true}, Math.max(axisMax, 1), domain, plotScale)).join('') : ''}
          ${debugGraphGridLinesHtml({...group, scale: plotScale}, axisMax)}
          ${plotScale?.mode === 'broken-linear' ? debugGraphAxisBreakHtml(group, axisMax, plotScale) : ''}
          ${group.noDataOverlay === true ? debugGraphNoDataRectsHtml(overlayBuckets, domain, debugGraphCurrentClientSeriesItems(groupSeries)) : ''}
          ${group.statusNoDataOverlay === true ? debugGraphAgentStatusNoDataRectsHtml(overlayBuckets, domain) : ''}
           ${debugGraphHistoryCoverageGapRectsHtml(group, domain, group.statusNoDataOverlay === true ? debugGraphAgentStatusNoDataRuns(overlayBuckets, domain) : [], groupSeries)}
          ${group.kind === 'bar' ? '' : (group.kind === 'area' ? lineSeries : plotSeries).map(series => debugGraphPolylineHtml(series, seriesAxis(series).max, domain, seriesAxis(series).scale, genuineNoDataRanges)).join('')}
          ${group.kind === 'bar' ? '' : (group.kind === 'area' ? lineSeries : plotSeries).map(series => debugGraphSingletonLineMarkersHtml(series, seriesAxis(series).max, domain, seriesAxis(series).scale, genuineNoDataRanges)).join('')}
          ${overlayLineSeries.map(series => debugGraphPolylineHtml(series, seriesAxis(series).max, domain, seriesAxis(series).scale, genuineNoDataRanges)).join('')}
          ${movingAverageSeries.map(series => debugGraphMovingAveragePolylineHtml(series, Math.max(axisMax, 1), domain)).join('')}
          ${debugGraphLivePulseHtml(groupSeries, buckets, domain)}
          ${group.disconnectedOverlay === true ? debugGraphDisconnectedRectsHtml(overlayBuckets, domain, disconnectedRanges) : ''}
          ${debugGraphInteractionOverlayHtml()}
        </svg>
      </div>
      ${group.secondaryUnit ? debugGraphAxisHtml({key: `${group.key}-right`, unit: group.secondaryUnit, axisSide: 'right', color: groupSeries.find(series => series.unit === group.secondaryUnit)?.color}, secondaryMax) : ''}
      ${debugGraphXAxisHtml(domain, options.renderedResolutionSeconds)}
    </div>`}
    ${chartUnavailable ? '' : '<div class="js-debug-hover-tooltip" data-js-debug-hover-tooltip hidden><span data-js-debug-hover-max></span><span aria-hidden="true"> · </span><time data-js-debug-hover-time></time><span data-js-debug-hover-source-separator aria-hidden="true" hidden> · </span><span data-js-debug-hover-source hidden></span></div>'}
  </section>`;
}

function debugGraphUsesLogScale(group, seriesItems) {
  const candidates = (seriesItems || []).flatMap(series => series.plotValues || series.values || []);
  const values = candidates.map(Number).filter(value => Number.isFinite(value) && value > 0);
  if (!values.length) return false;
  const max = Math.max(...values);
  if (group?.key === 'serversLoad') return false;
  if (group?.secondaryUnit) return false;
  if (group?.key === 'latency') return max > 1000;
  return false;
}

function debugGraphSpikeCompressedAxisDescriptor(group, candidates) {
  const values = (candidates || []).map(Number).filter(value => Number.isFinite(value) && value > 0);
  const rawMax = Math.max(0, ...values);
  const axisMax = debugGraphChartAxisMax(group, rawMax);
  const sorted = [...values].sort((left, right) => left - right);
  const normalMax = sorted.length >= 8 ? sorted[Math.floor((sorted.length - 1) * 0.9)] : rawMax;
  const threshold = debugGraphChartAxisMax(group, normalMax);
  const peakCount = sorted.filter(value => value > threshold).length;
  const broken = sorted.length >= 8
    && peakCount > 0
    && peakCount <= Math.max(1, Math.ceil(sorted.length * 0.1))
    && rawMax >= Math.max(threshold * 2.5, normalMax * 3)
    && threshold < axisMax;
  return Object.freeze({
    axisMax,
    scale: broken ? Object.freeze({mode: 'broken-linear', threshold, upperFraction: 0.18}) : false,
  });
}

function debugGraphTokenSpikeAxisDescriptor(buckets) {
  const values = (buckets || []).map(bucket => {
    let total = 0;
    for (const rate of bucket?.agentTokenRates?.values?.() || []) {
      total += debugGraphAgentTokenBucketValue(bucket, rate);
    }
    // Model input/cache can legitimately exceed generated output. The shared
    // descriptor must include the selected Model chart while remaining one
    // exact axis for both token charts.
    return Math.max(total, debugGraphSelectedModelTokenBucketValue(bucket));
  }).filter(value => Number.isFinite(value) && value > 0);
  const group = jsDebugGraphChartGroups.find(item => item.key === 'agentTokens');
  return debugGraphSpikeCompressedAxisDescriptor(group || {unit: 'tokensPerMinute'}, values);
}

function debugGraphChartLabel(group, buckets = []) {
  const label = debugGraphLocalizedLabel(group);
  const incompleteKey = group?.key === 'cpu'
    ? 'processCensusIncompleteCpu'
    : group?.key === 'memory'
      ? 'processCensusIncompleteMemory'
      : '';
  const partial = incompleteKey && (buckets || []).some(bucket => bucket?.hostMetrics?.[incompleteKey] === true);
  const detailKey = group?.key === 'cpu' ? 'cpuLabel' : group?.key === 'memory' ? 'systemMemoryLabel' : '';
  if (!detailKey) return partial ? `${label} (partial process data)` : label;
  const logicalCpus = Math.max(0, Number(cpuTopology?.logicalCpus) || 0);
  const physicalCores = Math.max(0, Number(cpuTopology?.physicalCores) || 0);
  const topologyDetail = group?.key !== 'cpu' || logicalCpus <= 0
    ? ''
    : physicalCores > 0
      ? `${logicalCpus} logical CPUs / ${physicalCores} physical cores`
      : `${logicalCpus} logical CPUs`;
  const detail = topologyDetail || buckets.map(bucket => String(bucket?.hostMetrics?.[detailKey] || '').trim()).find(Boolean);
  const chartLabel = detail ? `${label} (${detail})` : label;
  return partial ? `${chartLabel} (partial process data)` : chartLabel;
}

function debugGraphChartShellHtml(gridHtml = '', domain = debugGraphDomain()) {
  return `<div class="js-debug-chart-shell">
    <div class="js-debug-chart-grid" data-js-debug-chart-grid data-js-debug-chart-layout="${esc(debugRuntimeState.graphChartLayout)}" data-js-debug-domain-start="${esc(Math.floor(domain.startMs))}" data-js-debug-domain-end="${esc(Math.floor(domain.endMs))}"${domain.zoomed ? ' data-js-debug-zoomed="true"' : ''}>${gridHtml}</div>
    ${debugGraphHistoryOverlayHtml()}
  </div>`;
}

function debugGraphCostText(key, fallback, params = {}) {
  const translated = t(key, params);
  return translated === key ? fallback : translated;
}

function debugGraphCostMicroUsd(item) {
  return debugGraphCostInteger(item?.micro_usd ?? item?.total_micro_usd ?? item?.cost_micro_usd);
}

function debugGraphCostApiListMicroUsd(item) {
  for (const value of [item?.api_list_micro_usd, item?.total_api_list_micro_usd, item?.apiListMicroUsd, item?.totalApiListMicroUsd]) {
    if (value !== undefined && value !== null && Number.isSafeInteger(Number(value)) && Number(value) >= 0) return Number(value);
  }
  return null;
}

function debugGraphCostUsdText(microUsd) {
  const value = debugGraphCostInteger(microUsd);
  if (value === 0) return '$0.00';
  const usd = value / 1000000;
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(6)}`;
}

// One copy owner for the visible usage columns. Cached deliberately bundles cache
// reads and writes, and every concise legend entry derives from this same key set.
const debugGraphCostUsageColumnCopy = Object.freeze({
  input: Object.freeze({description: ['debug.cost.input.desc', 'Newly processed prompt/context tokens, counted after cache reads and writes are separated into Cached. Reused cached context is never double-counted here.'], gloss: ['debug.cost.input.gloss', 'new prompt/context tokens']}),
  cache_read: Object.freeze({description: ['debug.modelTokens.cacheRead.desc', 'Tokens served from model-cache reads, usually cheaper than uncached input.'], gloss: ['debug.cost.cacheRead.gloss', 'hits and refreshes']}),
  cache_write: Object.freeze({description: ['debug.modelTokens.cacheWrite.desc', 'Input tokens written into a provider cache. Anthropic records 5-minute and 1-hour lifetimes separately in Cost by Model; OpenAI does not expose a cache-write counter.'], gloss: ['debug.cost.cacheWrite.gloss', '5m/1h cache creation']}),
  cache_write_5m: Object.freeze({description: ['debug.cost.class.cacheWrite5m', 'Input tokens written into the provider cache for a 5-minute lifetime.'], gloss: ['debug.cost.cacheWrite5m.gloss', '5-minute lifetime']}),
  cache_write_1h: Object.freeze({description: ['debug.cost.class.cacheWrite1h', 'Input tokens written into the provider cache for a 1-hour lifetime.'], gloss: ['debug.cost.cacheWrite1h.gloss', '1-hour lifetime']}),
  output: Object.freeze({description: ['debug.cost.output.desc', 'Model-generated tokens, including provider-reported reasoning and tool-call output.'], gloss: ['debug.cost.output.gloss', 'generated tokens']}),
  other: Object.freeze({description: ['debug.cost.other.desc', 'Retained usage that fits none of Input / Cached / Output, such as non-text or non-token units. Non-token image, audio, request, and tool units can add cost in Cost by Model without being added to token totals.'], gloss: ['debug.cost.other.gloss', 'non-token units (image/audio/tool)']}),
  total: Object.freeze({description: ['debug.cost.total.desc', 'The reconciliation of the four columns: Input + Cached + Output + Other. The projection is mutually exclusive, so each token is counted in exactly one column and the sum is not double-counted.'], gloss: ['debug.cost.total.gloss', 'Input + Cached + Output + Other']}),
});

function debugGraphCostUsageColumnDescription(key) {
  const entry = debugGraphCostUsageColumnCopy[key]?.description;
  return entry ? debugGraphCostText(entry[0], entry[1]) : '';
}

function debugGraphCostUsageColumnLabel(key) {
  if (key === 'cache_read') {
    const providerLabel = debugGraphCostText('debug.modelTokens.cacheRead', 'Cache read');
    return providerLabel === 'Cache hits & refreshes' ? 'Cache read' : providerLabel;
  }
  if (key === 'cache_write') return debugGraphCostText('debug.modelTokens.cacheWrite', 'Cache write');
  if (key === 'cache_write_5m') return debugGraphCostText('debug.cost.class.cacheWrite5m', '5m cache write');
  if (key === 'cache_write_1h') return debugGraphCostText('debug.cost.class.cacheWrite1h', '1h cache write');
  return debugGraphCostText(`debug.cost.${key}`, key);
}

function debugGraphCostUsageColumnGloss(key) {
  const entry = debugGraphCostUsageColumnCopy[key]?.gloss;
  if (!entry) return '';
  return debugGraphCostText(entry[0], entry[1]);
}

// One always-visible legend for the cost tables' Input/Cached/Output/Other/Total columns, so the
// meaning is glanceable without hovering or expanding. Reuses the column swatch colors and the
// shared header explain-attrs (full description as the hover tooltip); the gloss is the terse
// visible layer. Rendered ONCE per report, above the usage tables.
function debugGraphCostUsageColumnLegendHtml() {
  const labels = {
    input: debugGraphCostText('debug.cost.input', 'Input'),
    cache_read: debugGraphCostUsageColumnLabel('cache_read'),
    cache_write: debugGraphCostUsageColumnLabel('cache_write'),
    output: debugGraphCostText('debug.cost.output', 'Output'),
    other: debugGraphCostText('debug.cost.other', 'Other'),
    total: debugGraphCostText('debug.cost.total', 'Total'),
  };
  const legendLabel = debugGraphCostText('debug.cost.columnLegend', 'What the columns count');
  return `<dl class="js-debug-cost-column-legend" data-js-debug-cost-column-legend aria-label="${esc(legendLabel)}">${['input', 'cache_read', 'cache_write', 'output', 'other', 'total'].map(key => `<div${debugGraphCostUsageColumnHeaderAttrs(key, labels[key])}><i class="js-debug-cost-usage-swatch js-debug-cost-usage-swatch--${esc(key)}" aria-hidden="true"></i><dt>${esc(labels[key])}</dt><dd>${esc(debugGraphCostUsageColumnGloss(key))}</dd></div>`).join('')}</dl>`;
}

function debugGraphCostUsageColumnHeaderAttrs(key, label) {
  return debugGraphExplainAttrs(label, `debug.cost.${key === 'cache' ? 'cached' : key}.desc`, {attribute: 'data-js-debug-cost-column-desc', desc: debugGraphCostUsageColumnDescription(key)});
}

function debugGraphCostRangeText(domain) {
  const start = debugGraphExactTimeLabel(domain.startMs);
  const end = debugGraphExactTimeLabel(domain.endMs);
  const seconds = Math.max(0, Math.round((Number(domain.endMs) - Number(domain.startMs)) / 1000));
  return `${start} – ${end} · ${debugGraphCostText('debug.cost.duration', `${seconds}s`, {seconds})}`;
}

function debugGraphCompactRangeText(domain) {
  const startMs = Number(domain?.startMs);
  const endMs = Number(domain?.endMs);
  const includeDate = debugGraphLocalDateKey(startMs) !== debugGraphLocalDateKey(endMs);
  const start = debugGraphTimeLabel(startMs, {includeDate, includeSeconds: false});
  const end = debugGraphTimeLabel(endMs, {includeDate, includeSeconds: false});
  const seconds = Math.max(0, Math.round((endMs - startMs) / 1000));
  return `${start}–${end} · ${debugGraphCostText('debug.cost.duration', `${seconds}s`, {seconds})}`;
}

function debugGraphCostModelLabel(row) {
  const label = String(row?.label || row?.model || row?.source || row?.agent || row?.key || 'unknown');
  const effort = String(row?.effort || '').trim();
  return effort ? `${label} · ${effort}` : label;
}

function debugGraphStatsCurrentModule() {
  return globalThis.YOmuxStatsCurrent || globalThis.YOLOmuxStatsCurrent;
}

function debugGraphAgentDisplayLabel(value) {
  const full = String(value || '').trim();
  if (!full) return debugGraphCostText('debug.cost.unknown', 'Unknown');
  const canonical = debugGraphStatsCurrentModule()?.canonicalAgentLabel?.(full);
  if (canonical && canonical !== full) return canonical;
  if (full.startsWith('claude-bg:')) {
    const [, projectValue = '', sessionValue = ''] = full.split(':');
    const projectParts = projectValue.split('-').filter(Boolean);
    const project = projectParts.slice(-2).join('-') || projectValue;
    const session = sessionValue.slice(0, 8);
    return ['claude-bg', project, session].filter(Boolean).join(':');
  }
  if (Array.from(full).length <= 64) return full;
  return `${Array.from(full).slice(0, 39).join('')}…${Array.from(full).slice(-16).join('')}`;
}

function debugGraphSessionTokenKey(value) {
  const full = String(value || '').trim();
  if (!full) return 'unknown';
  return debugGraphStatsCurrentModule()?.canonicalSessionKey?.(full) || full;
}

function debugGraphCostModelAgentKind(row) {
  const identity = [row?.provider, row?.model, row?.label].map(value => String(value || '').toLowerCase()).join(' ');
  if (identity.includes('anthropic') || identity.includes('claude')) return 'claude';
  if (identity.includes('openai') || identity.includes('gpt') || identity.includes('codex')) return 'codex';
  return '';
}

function debugGraphCostModelIdentityHtml(row, {showProvider = false, secondaryHtml = ''} = {}) {
  const model = String(row?.model || row?.label || row?.source || row?.agent || row?.key || 'unknown');
  const effort = String(row?.effort || '').trim();
  const provider = String(row?.provider || '').trim();
  const meta = [showProvider ? provider : '', effort].filter(Boolean).join(' · ');
  const kind = debugGraphCostModelAgentKind(row);
  const icon = kind ? `<span class="js-debug-cost-model-icon" title="${esc(provider || kind)}" aria-label="${esc(provider || kind)}">${agentIcon(kind)}</span>` : '';
  const secondary = meta || secondaryHtml ? `<span class="js-debug-cost-model-meta">${meta ? `<small>${esc(meta)}</small>` : ''}${secondaryHtml}</span>` : '';
  return `<span class="js-debug-cost-model-identity">${icon}<span class="js-debug-cost-model-copy"><strong>${esc(model)}</strong>${secondary}</span></span>`;
}

function debugGraphCostUsageTokensText(tokens) {
  const value = Math.max(0, Number(tokens) || 0);
  return value > 0 ? debugGraphTokensText(value) : '0';
}

function debugGraphCostUsageUsdText(microUsd, tokens = 1, {pricedTokens = tokens, unpricedTokens = 0} = {}) {
  const unknownTokens = Math.max(0, Number(unpricedTokens) || 0);
  if (unknownTokens > 0) {
    if (Math.max(0, Number(pricedTokens) || 0) <= 0) return 'Unpriced';
    return `Known ${debugGraphCostUsdText(microUsd)} + Unpriced`;
  }
  const value = debugGraphCostOptionalInteger(microUsd);
  if (value === null) return 'Unpriced';
  if (value > 0) return debugGraphCostUsdText(value);
  if (Math.max(0, Number(tokens) || 0) <= 0) return '$0';
  return '$0';
}

function debugGraphCostUsagePriceText(microUsd, apiListMicroUsd, tokens, row, {basis = 'omit'} = {}) {
  const pricedTokens = Math.max(0, Number(row?.priced_token_quantity) || 0);
  const unpricedTokens = Math.max(0, Number(row?.unpriced_token_quantity) || 0);
  if (unpricedTokens > 0) {
    if (pricedTokens <= 0) return debugGraphCostUsageUsdText(microUsd, tokens, {pricedTokens, unpricedTokens});
    return `Known ${debugGraphCostPricePairText(microUsd, apiListMicroUsd, {basis})} + Unpriced`;
  }
  return apiListMicroUsd === null || apiListMicroUsd === undefined
    ? debugGraphCostUsageUsdText(microUsd, tokens)
    : debugGraphCostPricePairText(microUsd, apiListMicroUsd, {basis});
}

function debugGraphCostPricePairText(microUsd, apiListMicroUsd = null, {basis = 'omit'} = {}) {
  const marginalLabel = debugGraphCostText('debug.cost.marginal', 'Marginal');
  const apiListLabel = debugGraphCostText('debug.cost.atApiListPrices', 'At API list prices');
  if (apiListMicroUsd === null || debugGraphCostInteger(apiListMicroUsd) === debugGraphCostInteger(microUsd)) return `${basis === 'inline' ? `${apiListLabel} ` : ''}${debugGraphCostUsdText(apiListMicroUsd ?? microUsd)}`;
  return basis === 'inline'
    ? `${marginalLabel} ${debugGraphCostUsdText(microUsd)} · ${apiListLabel} ${debugGraphCostUsdText(apiListMicroUsd)}`
    : `${debugGraphCostUsdText(microUsd)} ${marginalLabel.toLowerCase()} · ${debugGraphCostUsdText(apiListMicroUsd)} list`;
}

function debugGraphCostPricePairHtml(microUsd, apiListMicroUsd = null, {basis = 'omit'} = {}) {
  const marginalLabel = debugGraphCostText('debug.cost.marginal', 'Marginal');
  const apiListLabel = debugGraphCostText('debug.cost.atApiListPrices', 'At API list prices');
  if (apiListMicroUsd === null || debugGraphCostInteger(apiListMicroUsd) === debugGraphCostInteger(microUsd)) return `<small class="js-debug-cost-price-pair"><span>${basis === 'inline' ? `${esc(apiListLabel)} ` : ''}${esc(debugGraphCostUsdText(apiListMicroUsd ?? microUsd))}</span></small>`;
  return basis === 'inline'
    ? `<small class="js-debug-cost-price-pair"><span>${esc(marginalLabel)} ${esc(debugGraphCostUsdText(microUsd))}</span><span>${esc(apiListLabel)} ${esc(debugGraphCostUsdText(apiListMicroUsd))}</span></small>`
    : `<small class="js-debug-cost-price-pair"><span>${esc(debugGraphCostUsdText(microUsd))} ${esc(marginalLabel.toLowerCase())}</span><span>${esc(debugGraphCostUsdText(apiListMicroUsd))} list</span></small>`;
}

const DEBUG_GRAPH_COST_USAGE_COLUMN_KEYS = Object.freeze([
  'input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output', 'other',
]);

function debugGraphCostUsageColumns() {
  return DEBUG_GRAPH_COST_USAGE_COLUMN_KEYS.map(key => ({
    key,
    label: key === 'input' ? debugGraphCostText('debug.cost.input', 'Input')
      : key === 'output' ? debugGraphCostText('debug.cost.output', 'Output')
        : key === 'other' ? debugGraphCostText('debug.cost.other', 'Other')
          : debugGraphCostUsageColumnLabel(key),
  }));
}

function debugGraphCostUsesLifetimeCacheWrites(row) {
  return String(row?.provider || '').trim().toLowerCase() === 'anthropic';
}

function debugGraphCostBreakdownItems(row, {kind = '', total = false} = {}) {
  const exactCacheWriteTokens = Math.max(0, Number(row?.cache_write_5m_tokens) || 0) + Math.max(0, Number(row?.cache_write_1h_tokens) || 0);
  const exactCacheWriteMicroUsd = debugGraphCostInteger(row?.cache_write_5m_micro_usd) + debugGraphCostInteger(row?.cache_write_1h_micro_usd);
  const exactCacheWriteApiListMicroUsd = debugGraphCostInteger(row?.cache_write_5m_api_list_micro_usd) + debugGraphCostInteger(row?.cache_write_1h_api_list_micro_usd);
  const columns = debugGraphCostUsageColumns();
  const byKey = Object.fromEntries(columns.map(column => [column.key, column]));
  const value = key => ({
    key,
    label: byKey[key].label,
    tokens: Math.max(0, Number(row?.[`${key}_tokens`]) || 0),
    microUsd: debugGraphCostInteger(row?.[`${key}_micro_usd`]),
    apiListMicroUsd: debugGraphCostApiListMicroUsd({api_list_micro_usd: row?.[`${key}_api_list_micro_usd`]}),
    columnSpan: 1,
  });
  const detailedCacheWrites = total || (kind === 'model' && debugGraphCostUsesLifetimeCacheWrites(row));
  const cacheWrites = detailedCacheWrites
    ? [value('cache_write_5m'), value('cache_write_1h')]
    : [{
      key: 'cache_write', label: debugGraphCostUsageColumnLabel('cache_write'),
      tokens: Math.max(exactCacheWriteTokens, Number(row?.cache_write_tokens) || 0),
      microUsd: Math.max(exactCacheWriteMicroUsd, debugGraphCostInteger(row?.cache_write_micro_usd)),
      apiListMicroUsd: debugGraphCostApiListMicroUsd({api_list_micro_usd: Math.max(exactCacheWriteApiListMicroUsd, Number(row?.cache_write_api_list_micro_usd) || 0)}),
      columnSpan: 2,
    }];
  return [value('input'), value('cache_read'), ...cacheWrites, value('output'), value('other')];
}

function debugGraphCostReportRow(row) {
  const sources = Array.isArray(row.sources) ? row.sources.map(source => ({
    ...source,
    label: source.source,
    token_quantity: source.total_tokens,
    micro_usd: source.total_micro_usd,
    api_list_micro_usd: source.total_api_list_micro_usd,
    ...debugGraphCostDimensionRows(source.dimensions),
    priced_token_quantity: source.priced?.tokens || 0,
    unpriced_token_quantity: source.unpriced?.tokens || 0,
  })) : [];
  return {
    ...row,
    label: row.model || row.label || row.source || row.key,
    token_quantity: row.total_tokens,
    micro_usd: row.total_micro_usd,
    api_list_micro_usd: row.total_api_list_micro_usd,
    priced_token_quantity: row.priced?.tokens || 0,
    unpriced_token_quantity: row.unpriced?.tokens || 0,
    ...debugGraphCostDimensionRows(row.dimensions),
    sources,
  };
}

function debugGraphCostDimensionRows(dimensions = {}) {
  return Object.fromEntries(Object.entries(dimensions).flatMap(([key, value]) => value ? [
    [`${key}_tokens`, Math.max(0, Number(value.tokens) || 0)],
    [`${key}_micro_usd`, debugGraphCostInteger(value.micro_usd)],
    [`${key}_api_list_micro_usd`, debugGraphCostInteger(value.api_list_micro_usd)],
  ] : []));
}

function debugGraphCostUsageTableCellHtml(tokens, microUsd, {total = false, row = null, apiListMicroUsd = null, unreported = false, notApplicable = false} = {}) {
  if (notApplicable) return '<span class="js-debug-cost-not-applicable" aria-label="Not applicable">—</span>';
  if (unreported) return `<span class="js-debug-cost-unreported" title="${esc('OpenAI/Codex telemetry does not report cache-write tokens; this total is a lower bound.')}" aria-label="Unreported cache write; total is a lower bound">unreported</span>`;
  const unpricedTokens = Math.max(0, Number(row?.unpriced_token_quantity) || 0);
  const cost = debugGraphCostUsagePriceText(microUsd, total && row ? debugGraphCostApiListMicroUsd(row) : apiListMicroUsd, tokens, row);
  const rowApiListMicroUsd = total && row ? debugGraphCostApiListMicroUsd(row) : apiListMicroUsd;
  const exactTokens = `${Math.max(0, Number(tokens) || 0).toLocaleString()} tokens`;
  const coverageUnknown = unpricedTokens > 0;
  const price = coverageUnknown || rowApiListMicroUsd === null
    ? `<small>${esc(cost)}</small>`
    : debugGraphCostPricePairHtml(microUsd, rowApiListMicroUsd);
  const priceText = coverageUnknown ? debugGraphCostUsagePriceText(microUsd, rowApiListMicroUsd, tokens, row, {basis: 'inline'}) : debugGraphCostPricePairText(microUsd, rowApiListMicroUsd, {basis: 'inline'});
  return `<span class="js-debug-cost-table-metric js-debug-cost-table-metric--inline" title="${esc(`${exactTokens}; ${priceText}`)}"><strong>${esc(debugGraphTokenNumberText(tokens))}</strong><span aria-hidden="true"> · </span>${price}</span>`;
}

function debugGraphCostExactTotalRow(summary) {
  if (!summary?.dimensions) return null;
  return {
    token_quantity: Math.max(0, Number(summary.total_tokens) || 0),
    priced_token_quantity: Math.max(0, Number(summary.priced?.tokens) || 0),
    unpriced_token_quantity: Math.max(0, Number(summary.unpriced?.tokens) || 0),
    micro_usd: debugGraphCostOptionalInteger(summary.total_micro_usd),
    api_list_micro_usd: debugGraphCostOptionalInteger(summary.total_api_list_micro_usd),
    ...debugGraphCostDimensionRows(summary.dimensions),
  };
}

// Sortable cost tables. Each body row carries one `data-sort-<column>` value per column, taken from
// the underlying data the renderer already holds: the model label for the first column and, for
// every usage column, the LAST number the cell shows (its cost: the API-list price when one is
// reported, otherwise the marginal price; for a model formula cell the computed result). Totals
// live in the tfoot and are never reordered. The chosen sort is kept per table kind in memory for
// the session and applied while the HTML is built, so every periodic re-render keeps its order.
const DEBUG_GRAPH_COST_SORT_KEYS = Object.freeze(['label', 'input', 'cache_read', 'cache_write', 'cache_write_5m', 'cache_write_1h', 'output', 'other', 'total']);
const jsDebugCostSortState = new Map();

function debugGraphCostSortCost(microUsd, apiListMicroUsd) {
  return apiListMicroUsd === null || apiListMicroUsd === undefined ? debugGraphCostInteger(microUsd) : debugGraphCostInteger(apiListMicroUsd);
}

function debugGraphCostModelFormulaRows(evidence, model, item) {
  if (Math.max(0, Number(item?.tokens) || 0) <= 0) return [];
  const cacheWrite = item.key === 'cache_write';
  return (evidence || []).filter(row => {
    if (String(row?.provider || '').trim() !== String(model?.provider || '').trim()) return false;
    if (String(row?.model || '').trim() !== String(model?.model || '').trim()) return false;
    const dimension = debugGraphCostComponentDimension(row);
    return cacheWrite ? dimension === 'cache_write_5m' || dimension === 'cache_write_1h' : dimension === item.key;
  });
}

function debugGraphCostRowSortValues(row, {kind = '', label = '', evidence = []} = {}) {
  const values = {label: String(label)};
  for (const item of debugGraphCostBreakdownItems(row, {kind})) {
    const formulaRows = kind === 'model' ? debugGraphCostModelFormulaRows(evidence, row, item) : [];
    const cost = formulaRows.length
      ? formulaRows.reduce((sum, formulaRow) => sum + debugGraphCostMicroUsd(formulaRow), 0)
      : debugGraphCostSortCost(item.microUsd, item.apiListMicroUsd);
    values[item.key] = cost;
  }
  // A merged cache-write cell spans both lifetime columns, so either sub-column sorts by it.
  if (values.cache_write === undefined) values.cache_write = (values.cache_write_5m || 0) + (values.cache_write_1h || 0);
  else values.cache_write_5m = values.cache_write_1h = values.cache_write;
  values.total = debugGraphCostSortCost(debugGraphCostMicroUsd(row), debugGraphCostApiListMicroUsd(row));
  return values;
}

function debugGraphCostRowSortAttrs(values, index) {
  return ` data-js-debug-cost-row-index="${index}"${DEBUG_GRAPH_COST_SORT_KEYS.map(key => ` data-sort-${key}="${esc(String(values[key] ?? ''))}"`).join('')}`;
}

function debugGraphCostCompareSortValues(key, left, right) {
  if (key === 'label') return String(left).localeCompare(String(right), undefined, {sensitivity: 'base', numeric: true});
  return (Number(left) || 0) - (Number(right) || 0);
}

// Entries are `{index, values}`; ties keep the source order so a re-render never shuffles equal rows.
function debugGraphCostSortEntries(entries, state) {
  if (!state) return entries;
  const direction = state.direction === 'ascending' ? 1 : -1;
  return [...entries].sort((left, right) => (
    direction * debugGraphCostCompareSortValues(state.key, left.values[state.key], right.values[state.key])
  ) || left.index - right.index);
}

function debugGraphCostNextSort(current, key) {
  if (current?.key === key) return {key, direction: current.direction === 'ascending' ? 'descending' : 'ascending'};
  return {key, direction: key === 'label' ? 'ascending' : 'descending'};
}

function debugGraphCostSortAriaAttr(kind, key) {
  const state = jsDebugCostSortState.get(kind);
  return state?.key === key ? ` aria-sort="${state.direction}"` : '';
}

function debugGraphCostSortButtonHtml(key, innerHtml) {
  return `<button type="button" class="js-debug-cost-sort" data-js-debug-cost-sort="${esc(key)}">${innerHtml}<span class="js-debug-cost-sort-indicator" aria-hidden="true"></span></button>`;
}

// Re-order the rendered body rows in place (no re-render, so scroll positions, open agent
// disclosures and the table's horizontal scroll stay put) and move the aria-sort marker.
function debugGraphCostApplySortToTable(table) {
  const state = jsDebugCostSortState.get(table?.dataset?.jsDebugCostTable);
  const body = table?.tBodies?.[0];
  if (!state || !body) return;
  const entries = [...body.rows].map(element => ({
    element,
    index: Number(element.getAttribute('data-js-debug-cost-row-index')) || 0,
    values: Object.fromEntries(DEBUG_GRAPH_COST_SORT_KEYS.map(key => [key, element.getAttribute(`data-sort-${key}`)])),
  }));
  for (const {element} of debugGraphCostSortEntries(entries, state)) body.appendChild(element);
  for (const header of table.querySelectorAll('thead th')) {
    const key = header.querySelector('[data-js-debug-cost-sort]')?.dataset.jsDebugCostSort;
    if (key === state.key) header.setAttribute('aria-sort', state.direction);
    else header.removeAttribute('aria-sort');
  }
}

function handleDebugCostSortClick(event, panel) {
  const button = event.target?.closest?.('[data-js-debug-cost-sort]');
  const table = button?.closest?.('table[data-js-debug-cost-table]');
  if (!button || !table || !panel.contains(button)) return false;
  event.preventDefault();
  const kind = table.dataset.jsDebugCostTable;
  jsDebugCostSortState.set(kind, debugGraphCostNextSort(jsDebugCostSortState.get(kind), button.dataset.jsDebugCostSort));
  debugGraphCostApplySortToTable(table);
  return true;
}

function debugGraphCostUsageTableHtml(rows, {kind, heading, labelHeading, labelFor, evidence = [], totalRow: exactTotalRow = null, secondaryFor = null} = {}) {
  if (!rows.length) return '';
  const usageColumns = debugGraphCostUsageColumns();
  const usageLabels = Object.fromEntries(usageColumns.map(({key, label}) => [key, label]));
  const totalRow = exactTotalRow || {};
  const sortedEntries = debugGraphCostSortEntries(
    rows.map((row, index) => ({row, index, values: debugGraphCostRowSortValues(row, {kind, label: labelFor(row), evidence})})),
    jsDebugCostSortState.get(kind),
  );
  const rowHtml = ({row, values, index}) => {
    const breakdown = debugGraphCostBreakdownItems(row, {kind});
    const totalTokens = Math.max(0, Number(row?.token_quantity) || 0);
    const pricingLinks = kind === 'model' ? debugGraphCostModelEvidenceLinksHtml(evidence, row) : '';
    const accessible = `${labelFor(row)}: ${debugGraphCostText('debug.cost.total', 'Total')} ${debugGraphCostUsageTokensText(totalTokens)} ${debugGraphCostUsagePriceText(debugGraphCostMicroUsd(row), debugGraphCostApiListMicroUsd(row), totalTokens, row)}; ${breakdown.map(item => `${usageLabels[item.key]} ${debugGraphCostUsageTokensText(item.tokens)} ${debugGraphCostUsagePriceText(item.microUsd, item.apiListMicroUsd, item.tokens, row)}`).join('; ')}`;
    const label = labelFor(row);
    const fullLabel = String(row?.full_label || row?.agent_label || label);
    const identity = kind === 'model' ? debugGraphCostModelIdentityHtml(row, {secondaryHtml: pricingLinks}) : `<strong title="${esc(fullLabel)}" aria-label="${esc(fullLabel)}">${debugGraphCostAgentLabelHtml(label)}</strong>`;
    const agentDisclosure = kind === 'agent' && secondaryFor ? secondaryFor(row) : '';
    const usageCellHtml = item => {
      const formula = kind === 'model' ? debugGraphCostModelFormulaCellHtml(evidence, row, item) : '';
      return formula || debugGraphCostUsageTableCellHtml(item.tokens, item.microUsd, {
        row,
        apiListMicroUsd: item.apiListMicroUsd,
        unreported: kind === 'model' && item.key === 'cache_write' && String(row?.provider || '').toLowerCase() === 'openai' && item.tokens === 0,
      });
    };
    const expandedIdentity = agentDisclosure
      ? `<details class="js-debug-cost-agent-row" data-js-debug-cost-agent-key="${esc(row.key || fullLabel)}"><summary>${identity}</summary>${agentDisclosure}</details>`
      : identity;
    return `<tr aria-label="${esc(accessible)}"${debugGraphCostRowSortAttrs(values, index)}><th scope="row">${expandedIdentity}</th>${breakdown.map(item => `<td${item.columnSpan > 1 ? ` colspan="${item.columnSpan}"` : ''} data-label="${esc(usageLabels[item.key] || item.label)}">${usageCellHtml(item)}</td>`).join('')}<td data-label="${esc(debugGraphCostText('debug.cost.total', 'Total'))}">${debugGraphCostUsageTableCellHtml(totalTokens, debugGraphCostMicroUsd(row), {total: true, row})}</td></tr>`;
  };
  const totalBreakdown = debugGraphCostBreakdownItems(totalRow, {kind, total: true});
  const totalTokens = Math.max(0, Number(totalRow?.token_quantity) || 0);
  const totalApiListMicroUsd = debugGraphCostApiListMicroUsd(totalRow);
  const grandTotalLabel = totalApiListMicroUsd !== null && totalApiListMicroUsd !== debugGraphCostMicroUsd(totalRow)
    ? debugGraphCostText('debug.cost.grandTotalDual', 'Grand total · marginal / API list prices')
    : debugGraphCostText('debug.cost.grandTotalApiList', 'Grand total');
  const input = usageColumns[0];
  const cacheRead = usageColumns[1];
  const cacheWrite5m = usageColumns[2];
  const cacheWrite1h = usageColumns[3];
  const output = usageColumns[4];
  const other = usageColumns[5];
  const headerCell = (column, {rowSpan = 1, colSpan = 1} = {}) => `<th scope="col"${rowSpan > 1 ? ` rowspan="${rowSpan}"` : ''}${colSpan > 1 ? ` colspan="${colSpan}"` : ''}${debugGraphCostUsageColumnHeaderAttrs(column.key, column.label)}${debugGraphCostSortAriaAttr(kind, column.key)}>${debugGraphCostSortButtonHtml(column.key, `<i class="js-debug-cost-usage-swatch js-debug-cost-usage-swatch--${esc(column.key)}" aria-hidden="true"></i><span class="js-debug-cost-usage-label">${esc(column.label)}</span>`)}</th>`;
  return `<section class="js-debug-cost-${esc(kind)}-usages js-debug-cost-details-section js-debug-cost-usage-table-section"><h2>${esc(heading)}</h2><div class="js-debug-system-table-wrap js-debug-cost-table-wrap"><table class="js-debug-system-table js-debug-cost-table" data-js-debug-cost-table="${esc(kind)}"><thead><tr><th scope="col" rowspan="2"${debugGraphCostSortAriaAttr(kind, 'label')}>${debugGraphCostSortButtonHtml('label', esc(labelHeading))}</th>${headerCell(input, {rowSpan: 2})}${headerCell(cacheRead, {rowSpan: 2})}${headerCell({key: 'cache_write', label: debugGraphCostUsageColumnLabel('cache_write')}, {colSpan: 2})}${headerCell(output, {rowSpan: 2})}${headerCell(other, {rowSpan: 2})}<th scope="col" rowspan="2"${debugGraphCostUsageColumnHeaderAttrs('total', debugGraphCostText('debug.cost.total', 'Total'))}${debugGraphCostSortAriaAttr(kind, 'total')}>${debugGraphCostSortButtonHtml('total', `<span class="js-debug-cost-usage-label">${esc(debugGraphCostText('debug.cost.total', 'Total'))}</span>`)}</th></tr><tr>${headerCell(cacheWrite5m)}${headerCell(cacheWrite1h)}</tr></thead><tbody>${sortedEntries.map(rowHtml).join('')}</tbody><tfoot><tr><th scope="row">${esc(grandTotalLabel)}</th>${totalBreakdown.map(item => `<td${item.columnSpan > 1 ? ` colspan="${item.columnSpan}"` : ''} data-label="${esc(usageLabels[item.key] || item.label)}">${debugGraphCostUsageTableCellHtml(item.tokens, item.microUsd, {apiListMicroUsd: item.apiListMicroUsd})}</td>`).join('')}<td data-label="${esc(debugGraphCostText('debug.cost.total', 'Total'))}">${debugGraphCostUsageTableCellHtml(totalTokens, debugGraphCostMicroUsd(totalRow), {total: true, row: totalRow})}</td></tr></tfoot></table></div></section>`;
}

function debugGraphCostModelUsageChartHtml(rows, evidence, options = {}) {
  if (options.report !== true) return '';
  return debugGraphCostUsageTableHtml(rows, {
    kind: 'model',
    heading: debugGraphCostText('debug.cost.modelUsages', 'Cost by Model'),
    labelHeading: debugGraphCostText('debug.cost.model', 'Model'),
    labelFor: debugGraphCostModelLabel,
    evidence,
    totalRow: debugGraphCostExactTotalRow(options.summary),
  });
}

function debugGraphCostComponentRateText(row) {
  const exactRate = String(row?.rate_usd || '').trim();
  const scale = Math.max(0, Number(row?.rate_scale) || 0);
  if (exactRate && scale > 0) return `$${exactRate}/${debugGraphTokenNumberText(scale)}${String(row?.unit || 'unit') === 'tokens' ? '' : ` ${String(row?.unit || 'unit')}`}`;
  const quantity = Number(row?.quantity);
  const microUsd = debugGraphCostMicroUsd(row);
  if (!Number.isFinite(quantity) || quantity <= 0 || microUsd <= 0) return '—';
  return `${debugGraphCostUsdText(Math.round((microUsd * 1000000) / quantity))}/${String(row?.unit || 'unit')}`;
}

function debugGraphCostComponentDimension(row) {
  const role = String(row?.cache_role || '').toLowerCase();
  if (role === 'read') return 'cache_read';
  if (role === 'write_5m') return 'cache_write_5m';
  if (role === 'write_1h') return 'cache_write_1h';
  if (String(row?.direction || '').toLowerCase() === 'input') return 'input';
  if (String(row?.direction || '').toLowerCase() === 'output') return 'output';
  return 'other';
}

function debugGraphCostModelEvidenceLinksHtml(evidence, model) {
  const links = evidence.filter(row => row.provider === model.provider && row.model === model.model && row.source_url)
    .map(row => normalizedExternalHttpUrl(row.source_url, {maxLength: 2048})).filter(Boolean);
  return [...new Set(links)].map(url => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" aria-label="${esc(`${model.model} pricing`)}" title="${esc(`${model.model} pricing`)}">$</a>`).join(' · ');
}

function debugGraphCostModelFormulaCellHtml(evidence, model, item) {
  const rows = debugGraphCostModelFormulaRows(evidence, model, item);
  if (!rows.length) return '';
  return rows.map(row => `<span class="js-debug-cost-model-formula" title="${esc(`${Math.max(0, Number(row.tokens) || 0).toLocaleString()} ${row.unit} x ${debugGraphCostComponentRateText(row)} = ${debugGraphCostUsdText(debugGraphCostMicroUsd(row))}`)}">${esc(debugGraphTokenNumberText(row.tokens))} x ${esc(debugGraphCostComponentRateText(row))} = ${esc(debugGraphCostUsdText(debugGraphCostMicroUsd(row)))}</span>`).join('<br>');
}

function debugGraphCostTmuxLabel(row) {
  const label = String(row?.label || '').trim();
  if (label) return label;
  const explicit = String(row?.tmux_label || '').trim();
  if (explicit) return explicit;
  const session = String(row?.tmux_session || '').trim();
  const windowLabel = String(row?.tmux_window_label || row?.tmux_window || '').trim();
  const kind = String(row?.agent_kind || '').trim();
  return [session, windowLabel || kind].filter(Boolean).join(':') || debugGraphAgentDisplayLabel(row?.source);
}

function debugGraphCostAgentRowsAlphabetically(rows) {
  const sortLabel = row => debugGraphAgentDisplayLabel(debugGraphCostTmuxLabel(row));
  return [...(rows || [])].sort((left, right) => {
    const leftLabel = sortLabel(left);
    const rightLabel = sortLabel(right);
    return leftLabel.localeCompare(rightLabel, undefined, {sensitivity: 'base', numeric: true})
      || leftLabel.localeCompare(rightLabel);
  });
}

function debugGraphCostTmuxBreakdownHtml(summary) {
  const allAgents = summary?.agents || [];
  const childRows = allAgents.filter(row => String(row.label || '').includes('|'));
  const roots = new Map();
  for (const row of allAgents) {
    const label = String(row.label || '');
    const rootLabel = label.split('|')[0];
    if (label.includes('|')) {
      const root = roots.get(rootLabel) || {
        ...row,
        label: rootLabel,
        total_tokens: 0,
        total_micro_usd: 0,
        total_api_list_micro_usd: 0,
        dimensions: Object.fromEntries(Object.keys(row.dimensions || {}).map(key => [key, {tokens: 0, micro_usd: 0, api_list_micro_usd: 0}])),
        priced: {atoms: 0, tokens: 0},
        unpriced: {atoms: 0, tokens: 0},
        sources: [],
      };
      root.total_tokens += row.total_tokens;
      root.total_micro_usd += row.total_micro_usd;
      root.total_api_list_micro_usd += row.total_api_list_micro_usd;
      root.priced.atoms += row.priced.atoms;
      root.priced.tokens += row.priced.tokens;
      root.unpriced.atoms += row.unpriced.atoms;
      root.unpriced.tokens += row.unpriced.tokens;
      for (const [key, value] of Object.entries(row.dimensions || {})) {
        root.dimensions[key].tokens += value.tokens;
        root.dimensions[key].micro_usd += value.micro_usd;
        root.dimensions[key].api_list_micro_usd += value.api_list_micro_usd;
      }
      roots.set(rootLabel, root);
    } else roots.set(rootLabel, row);
  }
  const rows = debugGraphCostAgentRowsAlphabetically([...roots.values()].map(row => ({...debugGraphCostReportRow(row), children: childRows.filter(child => String(child.label || '').startsWith(`${String(row.label || '').split('|')[0]}|`)).map(debugGraphCostReportRow)})));
  if (!rows.length) return '';
  const sourceDetails = row => {
    const sourceRows = (row.children || []).flatMap(child => (child.sources || []).map(source => ({...source, pane: String(child.label || '').split('|')[1]})));
    return sourceRows.length
      ? `<div class="js-debug-cost-agent-sources"><span class="js-debug-cost-agent-sources-title">${esc(`AI/pane attribution (${sourceRows.length})`)}</span><ul>${sourceRows.map(source => `<li><strong>${esc(`${source.pane}: ${source.source}`)}</strong><span>${esc(debugGraphTokensText(source.token_quantity))} · ${esc(debugGraphCostPricePairText(source.micro_usd, source.api_list_micro_usd))}</span></li>`).join('')}</ul></div>`
    : '';
  };
  return debugGraphCostUsageTableHtml(rows, {
    kind: 'agent',
    heading: debugGraphCostText('debug.cost.byAgent', 'Cost by Agent'),
    labelHeading: t('yoagent.action.row.agent'),
    labelFor: row => row.label || row.source || 'Unknown',
    totalRow: debugGraphCostExactTotalRow(summary),
     secondaryFor: sourceDetails,
  });
}

function debugGraphCostTranscriptPath(row) {
  const path = String(row?.transcript || '').trim();
  if (!path.startsWith('/') || !/\.(?:jsonl|ndjson)$/i.test(path) || /[\u0000-\u001f\u007f]/.test(path)) return '';
  const segments = path.split('/');
  if (segments.slice(1).some(segment => !segment || segment === '.' || segment === '..')) return '';
  return path;
}

function debugGraphMiddleTruncatedTextHtml(value, tailLength = 20) {
  const text = String(value || '');
  const characters = Array.from(text);
  const tailSize = Math.max(1, Math.min(characters.length - 1, Math.floor(Number(tailLength) || 20)));
  if (characters.length <= tailSize + 1) return `<span class="js-debug-responsive-text">${esc(text)}</span>`;
  const split = characters.length - tailSize;
  return `<span class="js-debug-responsive-text js-debug-responsive-text--middle"><span class="js-debug-responsive-text-prefix" data-middle-truncate-part="prefix">${esc(characters.slice(0, split).join(''))}</span><span class="js-debug-responsive-text-suffix" data-middle-truncate-part="suffix">${esc(characters.slice(split).join(''))}</span></span>`;
}

function debugGraphCostAgentLabelHtml(value, lineSize = 24) {
  const text = String(value || '');
  const characters = Array.from(text);
  const size = Math.max(12, Math.floor(Number(lineSize) || 24));
  if (characters.length <= size) return `<span class="js-debug-cost-agent-name">${esc(text)}</span>`;
  const first = characters.slice(0, size).join('');
  const second = characters.length <= size * 2
    ? characters.slice(size).join('')
    : `…${characters.slice(-(size - 1)).join('')}`;
  return `<span class="js-debug-cost-agent-name js-debug-cost-agent-name--long" aria-hidden="true"><span>${esc(first)}</span><span>${esc(second)}</span></span>`;
}

function debugGraphCostCatalogDetailsHtml(summary) {
  // One compact catalog-status line replacing the four-row table: every fact
  // (revision, freshness, priced coverage, unpriced exclusions) stays present
  // and localized, wraps as meaningful field groups on a narrow pane, and
  // never stretches four scalars across a wide screen. Unpriced exclusions
  // keep their warning semantics when nonzero.
  const revision = String(summary.catalog_revision ?? '').trim() || '—';
  const freshness = debugGraphCostText('debug.cost.current', 'current');
  const exclusions = Math.max(0, Number(summary.unpriced?.atoms) || 0);
  const priced = Math.max(0, Number(summary.priced?.atoms) || 0);
  const groups = [
    {label: debugGraphCostText('debug.cost.catalog', 'Catalog'), value: `${debugGraphCostText('debug.cost.rev', 'rev')} ${revision}`},
    {label: debugGraphCostText('debug.cost.freshnessCompact', 'freshness'), value: freshness.toLowerCase() === freshness ? freshness : freshness.charAt(0).toLowerCase() + freshness.slice(1)},
    {label: debugGraphCostText('debug.cost.coverageCompact', 'coverage'), value: `${priced}/${priced + exclusions}`},
    {label: debugGraphCostText('debug.cost.unpricedCompact', 'unpriced'), value: String(exclusions), warning: exclusions > 0},
  ];
  const accessible = [
    `${debugGraphCostText('debug.cost.catalogRevision', 'Catalog revision')}: ${revision}`,
    `${debugGraphCostText('debug.cost.freshness', 'Catalog freshness')}: ${freshness}`,
    `${debugGraphCostText('debug.cost.coverage', 'Priced coverage')}: ${priced}/${priced + exclusions}`,
    `${debugGraphCostText('debug.cost.exclusions', 'Unpriced exclusions')}: ${exclusions}`,
  ].join('; ');
  return `<p class="js-debug-cost-catalog-line" data-js-debug-cost-catalog aria-label="${esc(accessible)}">${groups.map((group, index) => `<span class="js-debug-cost-catalog-group${group.warning ? ' js-debug-cost-catalog-group--warning' : ''}">${index === 0 ? `${esc(group.label)}: ` : ''}${index > 0 ? `${esc(group.label)} ` : ''}${esc(group.value)}</span>`).join('<span class="js-debug-cost-catalog-separator" aria-hidden="true"> · </span>')}</p>`;
}

function debugGraphCostUnknownUsageHtml(summary) {
  if (Math.max(0, Number(summary?.unpriced?.atoms) || 0) === 0) return '';
  const rows = [
    [debugGraphCostText('debug.cost.knownTotal', 'Known priced total'), debugGraphCostUsdText(summary.total_micro_usd)],
    [debugGraphCostText('debug.cost.unpricedTokens', 'Unpriced tokens'), debugGraphTokensText(summary.unpriced.tokens)],
    [debugGraphCostText('debug.cost.worstCase', 'Worst-case estimate'), 'Unpriced'],
  ];
  return `<section class="js-debug-cost-details-section js-debug-cost-unknown-usage"><h2>${esc(debugGraphCostText('debug.cost.unpricedUsage', 'Unpriced usage'))}</h2><div class="js-debug-system-table-wrap js-debug-cost-table-wrap"><table class="js-debug-system-table js-debug-cost-table" data-js-debug-cost-table="unpriced"><tbody>${rows.map(([label, value]) => `<tr><th scope="row">${esc(label)}</th><td>${esc(value)}</td></tr>`).join('')}</tbody></table></div></section>`;
}

function debugGraphCostReportHtml(report, domain) {
  if (!report) return '';
  const hasUsage = report.total_tokens > 0 || report.total_micro_usd > 0 || report.total_api_list_micro_usd > 0;
  const tokens = {
    input: report.dimensions.input.tokens,
    cache: report.dimensions.cache_read.tokens + report.dimensions.cache_write_5m.tokens + report.dimensions.cache_write_1h.tokens,
    output: report.dimensions.output.tokens,
    other: report.dimensions.other.tokens,
    total: report.total_tokens,
  };
  const title = debugGraphCostText('debug.cost.details', 'Cost summary details');
  const apiListBasis = debugGraphCostText('debug.cost.atApiListPrices', 'At API list prices');
  const estimateSentence = hasUsage
    ? report.unpriced.tokens > 0
      ? `${debugGraphCostText('debug.cost.known', 'Known')} ${debugGraphCostPricePairText(report.total_micro_usd, report.total_api_list_micro_usd)} + ${debugGraphCostText('debug.cost.unpriced', 'Unpriced')}`
      : debugGraphCostPricePairText(report.total_micro_usd, report.total_api_list_micro_usd)
    : debugGraphCostText('debug.cost.waiting', 'Waiting for priced usage');
  const tokenParts = [
    `${debugGraphCostText('debug.cost.input', 'Input').toLowerCase()}=${debugGraphTokenNumberText(tokens.input)}`,
    `${debugGraphCostText('debug.cost.cache', 'Cache').toLowerCase()}=${debugGraphTokenNumberText(tokens.cache)}`,
    `${debugGraphCostText('debug.cost.output', 'Output').toLowerCase()}=${debugGraphTokenNumberText(tokens.output)}`,
    ...(Math.max(0, Number(tokens.other) || 0) > 0 ? [`${debugGraphCostText('debug.cost.other', 'Other').toLowerCase()}=${debugGraphTokenNumberText(tokens.other)}`] : []),
  ];
  const totalsLine = `${estimateSentence}, ${debugGraphCostText('debug.cost.totalTokens', 'total tokens')}: ${debugGraphTokensText(tokens.total)} (${tokenParts.join(', ')})`;
  const totalsExact = `${debugGraphCostText('debug.cost.totalTokens', 'total tokens')}: ${Math.max(0, Number(tokens.total) || 0).toLocaleString()}; ${['input', 'cache', 'output', 'other'].map(key => `${key}=${Math.max(0, Number(tokens[key]) || 0).toLocaleString()}`).join('; ')}`;
  return `<article class="js-debug-cost-report" aria-label="${esc(title)}">
    <div class="js-debug-cost-report-title">
      <h1>${esc(title)}</h1><span class="js-debug-cost-report-basis">${esc(apiListBasis)}</span><span class="js-debug-cost-report-range meta-muted">${esc(debugGraphCostRangeText(domain))}</span>
    </div>
    <div class="js-debug-cost-report-body">
      <p class="js-debug-cost-report-totals" data-js-debug-cost-report-totals aria-label="${esc(`${estimateSentence}; ${totalsExact}`)}">${esc(totalsLine)}</p>
      ${debugGraphCostUnknownUsageHtml(report)}
      ${debugGraphCostCatalogDetailsHtml(report)}
      ${debugGraphCostUsageColumnLegendHtml()}
      ${debugGraphCostModelUsageChartHtml(report.models.map(debugGraphCostReportRow), report.evidence, {report: true, summary: report})}
       ${debugGraphCostTmuxBreakdownHtml(report)}
    </div>
  </article>`;
}

async function refreshDebugCostPricing() {
  if (readOnlyMode || jsDebugPricingRefreshState.inFlight) return;
  const scope = debugPricingRefreshLifecycleScope();
  jsDebugPricingRefreshState.inFlight = true;
  jsDebugPricingRefreshState.error = '';
  jsDebugPricingRefreshState.lastRequestedAtMs = Date.now();
  refreshDebugGraphSurfaces();
  try {
    const payload = await apiFetchJson('/api/pricing-catalog/refresh', {method: 'POST'});
    if (!scope.current()) return;
    jsDebugPricingRefreshState.status = String(payload?.status || 'running');
    if (jsDebugPricingRefreshState.status === 'running') {
      scheduleDebugCostPricingStatusRefresh();
    } else {
      jsDebugPricingRefreshState.inFlight = false;
    }
  } catch (error) {
    if (!scope.current()) return;
    jsDebugPricingRefreshState.inFlight = false;
    jsDebugPricingRefreshState.error = userMessageText(error, t('common.requestFailed'));
  } finally {
    if (scope.current()) refreshDebugGraphSurfaces();
  }
}

function scheduleDebugCostPricingStatusRefresh() {
  if (!jsDebugCostSubviewVisible()) return false;
  if (jsDebugPricingRefreshState.timer !== null) debugPricingRefreshLifecycleScope().release('status', jsDebugPricingRefreshState.timer);
  const scope = debugPricingRefreshLifecycleScope();
  const timer = setTimeout(() => {
    if (!scope.current() || jsDebugPricingRefreshState.timer !== timer) return;
    scope.relinquish('status', timer);
    jsDebugPricingRefreshState.timer = null;
    void refreshDebugCostPricingStatus(scope);
  }, 750);
  jsDebugPricingRefreshState.timer = timer;
  scope.ownTimer('status', timer);
  return true;
}

function disposeDebugPricingRefreshLifecycle(reason = 'disposed') {
  jsDebugPricingRefreshLifecycleScope.dispose(reason);
  jsDebugPricingRefreshState.timer = null;
}

async function refreshDebugCostPricingStatus(scope = debugPricingRefreshLifecycleScope()) {
  try {
    const payload = await apiFetchJson('/api/pricing-catalog', {cache: 'no-store'});
    if (!scope.current()) return false;
    const refresh = payload?.refresh && typeof payload.refresh === 'object' ? payload.refresh : {};
    const status = String(refresh.status || 'idle');
    jsDebugPricingRefreshState.status = status;
    jsDebugPricingRefreshState.error = status === 'failed' ? String(refresh.error || t('common.requestFailed')) : '';
    jsDebugPricingRefreshState.inFlight = status === 'running';
    if (jsDebugPricingRefreshState.inFlight) scheduleDebugCostPricingStatusRefresh();
  } catch (error) {
    if (!scope.current()) return false;
    jsDebugPricingRefreshState.inFlight = false;
    jsDebugPricingRefreshState.error = userMessageText(error, t('common.requestFailed'));
  }
  if (scope.current()) refreshDebugGraphSurfaces();
  return true;
}

function debugGraphSvgHtml(buckets, seriesItems, chartGroups = debugGraphVisibleChartGroups(seriesItems), nowMs = Date.now(), {patternScope = 'graphs'} = {}) {
  const domain = debugGraphDomain(nowMs);
  const overlayBuckets = debugGraphSourceBuckets(domain);
  const disconnectedRanges = debugGraphDisconnectedRanges(overlayBuckets, domain);
  const tokenBuckets = debugGraphAgentTokenDisplayBuckets(nowMs);
  const spikeAxis = debugGraphTokenSpikeAxisDescriptor(tokenBuckets);
  const renderedResolutionSeconds = debugGraphRenderedResolutionSeconds(nowMs, tokenBuckets);
  const visibleGroupKeys = new Set(chartGroups.map(group => group.key));
  // `chartGroups` normally contains members of the top-level Graphs manifest, but Daemons/System
  // supplies its standalone runtime-owner group explicitly. Preserve manifest order and append
  // supplied groups that are intentionally outside Graphs.
  const requestedGroups = [...jsDebugGraphChartGroups, ...(chartGroups || []).filter(group => !jsDebugGraphChartGroups.some(item => item.key === group.key))];
  // Share projections only within this render so subsequent snapshots cannot reuse stale cells.
  const seriesByBuckets = new Map([[buckets, seriesItems]]);
  const gridHtml = requestedGroups.filter(group => visibleGroupKeys.has(group.key)).map(group => {
      const groupBuckets = debugGraphBucketsForChartGroup(group, buckets, nowMs, tokenBuckets);
      if (!seriesByBuckets.has(groupBuckets)) seriesByBuckets.set(groupBuckets, debugGraphSeriesData(groupBuckets));
      const groupSeriesItems = seriesByBuckets.get(groupBuckets);
      return debugGraphChartHtml(group, groupSeriesItems, domain, groupBuckets, overlayBuckets, disconnectedRanges, {spikeAxis, renderedResolutionSeconds, patternScope: `${patternScope}-${group.key}`});
    }).join('');
  return debugGraphChartShellHtml(gridHtml, domain);
}

function debugGraphClassName(nowMs = Date.now()) {
  return `js-debug-graph${debugGraphDisplayBuckets(nowMs).length ? '' : ' js-debug-graph--empty'}${debugGraphZoomDomainValid() ? ' js-debug-graph--zoomed' : ''}`;
}

function debugGraphBodyHtml(nowMs = Date.now()) {
  loadJsDebugStatsUiPreferences();
  activeJsDebugGraphRangeSeconds(nowMs);
  const meta = debugGraphMetaHtml();
  const clientPerf = debugClientPerfHtml();
  const buckets = debugGraphDisplayBuckets(nowMs);
  if (!buckets.length) {
    if (jsDebugAgentHistoryRefill?.busy()) return `${clientPerf}${jsDebugAgentHistoryRefill.waitHtml()}${meta}`;
    const empty = debugGraphWaitingForServerStats() ? '' : `<div class="js-debug-graph-empty">${esc(t('debug.empty'))}</div>`;
    const loadingShell = jsDebugHistoryReadiness.overlayVisible === true || jsDebugHistoryReadinessBusy()
      ? debugGraphChartShellHtml('', debugGraphDomain(nowMs))
      : '';
    return `${clientPerf}${empty}${loadingShell}${meta}`;
  }
  const seriesItems = debugGraphSeriesData(buckets);
  const chartGroups = debugGraphVisibleChartGroups(seriesItems);
  return `${clientPerf}${debugGraphSvgHtml(buckets, seriesItems, chartGroups, nowMs)}${meta}`;
}

function debugGraphInnerHtml(nowMs = Date.now()) {
  return `${debugGraphControlsHtml(nowMs)}<div data-js-debug-graph-body>${debugGraphBodyHtml(nowMs)}</div>${debugGraphRefillControlsHtml()}`;
}

function debugGraphHtml() {
  const nowMs = Date.now();
  return `<div class="${debugGraphClassName(nowMs)}" data-js-debug-graph data-js-debug-graph-rendered-at="${esc(nowMs)}" data-js-debug-history-state="${esc(jsDebugHistoryReadinessStateName())}" aria-busy="${jsDebugHistoryReadinessBusy() ? 'true' : 'false'}" aria-label="${esc(t('debug.summary'))}">${debugGraphInnerHtml(nowMs)}</div>`;
}

function debugGraphBucketSummary(nowMs = Date.now()) {
  activeJsDebugGraphRangeSeconds(nowMs);
  const domain = debugGraphDomain(nowMs, debugRuntimeState.graphRangeSeconds);
  const buckets = debugGraphDisplayBuckets(nowMs, {rangeSeconds: debugRuntimeState.graphRangeSeconds});
  const availableRangeSeconds = debugGraphAvailableRangeOptions(nowMs).map(option => option.seconds);
  // rawBuckets/rollupBuckets survive as derived diagnostics of the ONE bucket Map:
  // "raw" is the finest (sub-middle-tier) durations, "rollup" everything coarser.
  const cachedBuckets = [...jsDebugGraphBuckets.values()];
  return {
    rawBuckets: cachedBuckets.filter(bucket => bucket.durationMs < jsDebugGraphMiddleBucketMs).length,
    rollupBuckets: cachedBuckets.filter(bucket => bucket.durationMs >= jsDebugGraphMiddleBucketMs).length,
    middleBuckets: cachedBuckets.filter(bucket => bucket.durationMs === jsDebugGraphMiddleBucketMs).length,
    oldBuckets: cachedBuckets.filter(bucket => bucket.durationMs === jsDebugGraphRollupBucketMs).length,
    tierBucketCounts: jsDebugGraphTiers.map(tier => cachedBuckets.filter(bucket => bucket.durationMs === tier.bucketMs).length),
    displayBucketSeconds: [...new Set(buckets.map(bucket => bucket.durationMs / 1000))].sort((left, right) => left - right),
    agentTokenDisplayFloorSeconds: Math.max(jsDebugGraphAgentTokenBucketSeconds, debugGraphAgentTokenResolution(nowMs)),
    displayBuckets: buckets.length,
    resolutionSeconds: debugGraphDisplayResolutionMs(domain, 0, nowMs) / 1000,
    rangeSeconds: debugRuntimeState.graphRangeSeconds,
    zoomed: debugGraphZoomDomainValid(),
    zoomRangeSeconds: debugGraphZoomDomainValid() ? (Number(jsDebugGraphZoomDomain.endMs) - Number(jsDebugGraphZoomDomain.startMs)) / 1000 : 0,
    availableRangeSeconds,
    retentionHours: jsDebugGraphRetentionMs / 60 / 60 / 1000,
    rawWindowSeconds: jsDebugGraphRawWindowMs / 1000,
    middleWindowSeconds: jsDebugGraphMiddleWindowMs / 1000,
    middleBucketSeconds: jsDebugGraphMiddleBucketMs / 1000,
    rollupBucketSeconds: jsDebugGraphRollupBucketMs / 1000,
    tiers: jsDebugGraphTiers.map(tier => ({maxAgeSeconds: tier.maxAgeMs / 1000, bucketSeconds: tier.bucketMs / 1000})),
    serverSequence: jsDebugStatsServerSequence,
    pendingServerBuckets: jsDebugGraphPendingServerBuckets.size,
    disconnectedBuckets: buckets.filter(bucket => Number(bucket.disconnectedMs || 0) > 0).length,
    clientId: jsDebugStatsClientIdForRequest(),
    uptimeSeconds: jsDebugStatsServerUptimeSeconds,
    series: jsDebugGraphSeries.map(series => series.key),
    charts: debugGraphVisibleChartGroups(debugGraphSeriesData(buckets)).map(group => group.key),
  };
}

function recordJsDebugCurrentStatsFailure(failure) {
  // Authentication retirement is an expected terminal transition for this page. The
  // client still rejects its start promise after claiming the shared signed-out state,
  // but that rejection must not leave a release-blocking stats failure behind.
  if (failure?.terminalAuthentication === true
      || Number(failure?.status) === 401
      || String(failure?.code || '').trim() === 'authentication_required'
      || String(failure?.reason || '').trim() === 'authentication_required') return false;
  if (jsDebugCurrentStatsClientState.failureLatched) return false;
  jsDebugCurrentStatsClientState.failureLatched = true;
  const message = String(failure?.message || 'YO!stats stream unavailable').replace(/\s+/g, ' ').trim().slice(0, 160);
  const source = String(failure?.source || '/api/stats-stream').slice(0, 160);
  // The stall message alone cannot say which side went quiet, so the transport's own
  // first-transition observables ride along into the retained record. `streamEvidence()`
  // returns a fixed set of scalars, so this stays bounded; it is dropped rather than
  // coerced when it is not the object shape this owner expects.
  const evidence = failure?.evidence;
  const streamEvidence = evidence && typeof evidence === 'object' && !Array.isArray(evidence)
    ? {...evidence}
    : null;
  recordJsDebugStatsDiagnostic('warning', message, {
    category: 'stats_stream',
    requestId: String(failure?.requestId || failure?.request_id || '').slice(0, 128),
    route: source,
    eventType: 'stats-generation',
    deliveryOutcome: /(?:stalled|missing)/i.test(message) ? 'stalled' : 'failed',
    ...(streamEvidence ? {streamEvidence} : {}),
  });
  return true;
}

// The page tearing its own stream down is an expected outcome, not a defect, so it is
// recorded at `info`: `jsDebugFailureClassification` only treats a `stats_history` event
// as release-blocking at `warning`/`error`, so this creates no durable receipt and no
// browser failure. It is still recorded, with a machine-readable `reason` naming the
// lifecycle event that caused it, so the close is never silently discarded. It does not
// touch `failureLatched`: a genuine failure after a surviving unload must still report.
function recordJsDebugCurrentStatsRetirement(retirement) {
  const reason = String(retirement?.reason || 'page_unload').slice(0, 32);
  const source = String(retirement?.source || '/api/stats-stream').slice(0, 160);
  recordJsDebugStatsDiagnostic('info', `stream closed by page retirement (${reason})`, {
    category: 'stats_stream',
    route: source,
    eventType: 'stats-generation',
    deliveryOutcome: 'retired',
    reason,
  });
  return true;
}

function acceptJsDebugCurrentStatsPushProof() {
  jsDebugCurrentStatsClientState.failureLatched = false;
}

function jsDebugStatsPanelVisible() {
  return debugModeEnabled === true
    && document.visibilityState !== 'hidden'
    && typeof itemIsActivePaneTab === 'function'
    && itemIsActivePaneTab(debugPaneItemId);
}

function jsDebugStatsDocumentVisible() {
  return document.visibilityState !== 'hidden';
}

function jsDebugStatsLayoutItemsVisible(items) {
  return Array.isArray(items) && items.includes(debugPaneItemId);
}

function jsDebugCurrentStatsSelection() {
  return {
    rangeSeconds: normalizedJsDebugGraphRange(debugRuntimeState.graphRangeSeconds),
    resolution: normalizedDebugGraphResolutionOverrideSeconds(debugRuntimeState.graphResolutionOverrideSeconds) || 'AUTO',
  };
}

function jsDebugCurrentStatsGenerationKey(snapshot) {
  if (!snapshot) return '';
  // AUTO and its explicit twin may share one transport cursor, but each
  // requested selection still owns a distinct readiness transition and paint.
  return [snapshot.range_seconds, snapshot.requested_resolution, snapshot.resolution_seconds, snapshot.source_generation, snapshot.cache_generation].join(':');
}

function jsDebugCurrentStatsStreamEvidence() {
  const client = jsDebugCurrentStatsClientState.client;
  const controller = client?.controller?.() || null;
  const generation = controller?.generation?.() || null;
  const stream = typeof client?.streamEvidence === 'function' ? client.streamEvidence() : null;
  return {
    moduleReady: typeof debugGraphStatsCurrentModule()?.createBrowserClient === 'function',
    clientReady: client !== null,
    controllerReady: controller !== null,
    generationReady: generation !== null,
    panelVisible: jsDebugStatsPanelVisible(),
    paintedGenerationKey: String(jsDebugCurrentStatsClientState.paintedGenerationKey || ''),
    stream,
  };
}

function commitJsDebugCurrentStatsPaint() {
  const key = String(jsDebugCurrentStatsClientState.pendingGenerationKey || '');
  if (!key) return '';
  jsDebugCurrentStatsClientState.paintedGenerationKey = key;
  jsDebugCurrentStatsClientState.pendingGenerationKey = '';
  return key;
}

function paintJsDebugCurrentStatsGeneration(snapshot, {forceGraphRefresh = true} = {}) {
  if (!snapshot || !jsDebugStatsPanelVisible()) return false;
  const key = jsDebugCurrentStatsGenerationKey(snapshot);
  if (key && [jsDebugCurrentStatsClientState.paintedGenerationKey, jsDebugCurrentStatsClientState.pendingGenerationKey].includes(key)) {
    const client = jsDebugCurrentStatsClientState.client;
    // Recovery and activation can reuse a painted generation without receiving another bucket paint.
    const stream = client?.streamEvidence?.();
    if (stream?.healthy === true && stream.running && stream.visible && stream.streamOpen
        && stream.lastDeliveryEpoch === stream.streamEpoch
        && ['ready', 'delta', 'runtime'].includes(stream.lastDeliveryKind)
        && jsDebugHistoryReadiness.phase !== 'ready') {
      const selection = jsDebugCurrentStatsSelection();
      if (snapshot === client.controller?.()?.generation?.()
          && snapshot.range_seconds === selection.rangeSeconds
          && String(snapshot.requested_resolution) === String(selection.resolution)) updateJsDebugCurrentSnapshotState(snapshot);
    }
    return false;
  }
  jsDebugCurrentStatsClientState.pendingGenerationKey = key;
  try {
    applyJsDebugCurrentSnapshot(snapshot, {forceGraphRefresh});
  } catch (error) {
    if (jsDebugCurrentStatsClientState.pendingGenerationKey === key) jsDebugCurrentStatsClientState.pendingGenerationKey = '';
    throw error;
  }
  return true;
}

function paintJsDebugCurrentStatsDelta(snapshot, delta, {forceGraphRefresh = true} = {}) {
  if (!snapshot || !delta || !jsDebugStatsPanelVisible()) return false;
  const key = jsDebugCurrentStatsGenerationKey(snapshot);
  if (key && [jsDebugCurrentStatsClientState.paintedGenerationKey, jsDebugCurrentStatsClientState.pendingGenerationKey].includes(key)) return false;
  jsDebugCurrentStatsClientState.pendingGenerationKey = key;
  try {
    applyJsDebugCurrentDelta(snapshot, delta, {forceGraphRefresh});
  } catch (error) {
    if (jsDebugCurrentStatsClientState.pendingGenerationKey === key) jsDebugCurrentStatsClientState.pendingGenerationKey = '';
    throw error;
  }
  return true;
}

function jsDebugSessionAliasTopologyKey() {
  return `${transcriptMetadataState.epoch}:${tmuxTopologyGeneration}:${sessions.join('\u001f')}:${JSON.stringify(Array.from(tabberViewSessions, ([item, view]) => [item, view.sourceSession, view.windowId]))}`;
}

async function refreshJsDebugSessionAliases() {
  const state = jsDebugCurrentStatsClientState;
  if (!state.client || !jsDebugStatsPanelVisible()) return;
  const key = jsDebugSessionAliasTopologyKey();
  if (state.sessionAliasKey === key) return;
  if (state.sessionAliasPromise) return state.sessionAliasPromise;
  state.sessionAliasPromise = (async () => {
    try {
      const payload = await apiFetchJson('/api/stats-session-aliases');
      if (key !== jsDebugSessionAliasTopologyKey()) return;
      debugGraphStatsCurrentModule()?.setSessionAliases?.(payload?.aliases || {});
      state.sessionAliasKey = key;
      state.paintedGenerationKey = '';
      state.pendingGenerationKey = '';
      paintJsDebugCurrentStatsGeneration(state.client.controller?.()?.generation?.(), {forceGraphRefresh: true});
    } catch (error) {
      if (key !== jsDebugSessionAliasTopologyKey()) return;
      recordJsDebugCurrentStatsFailure({
        message: `YO!stats session labels unavailable: ${jsDebugErrorText(error)}`,
        source: '/api/stats-session-aliases',
      });
    } finally {
      state.sessionAliasPromise = null;
      if (key !== jsDebugSessionAliasTopologyKey()) void refreshJsDebugSessionAliases();
    }
  })();
  return state.sessionAliasPromise;
}

function ensureJsDebugCurrentStatsClient() {
  if (jsDebugCurrentStatsClientState.client) return jsDebugCurrentStatsClientState.client;
  const statsCurrent = debugGraphStatsCurrentModule();
  if (typeof statsCurrent?.createBrowserClient !== 'function') return null;
  loadJsDebugStatsUiPreferences();
  const selection = jsDebugCurrentStatsSelection();
  const client = statsCurrent.createBrowserClient({
    fetch: apiFetch,
    onTerminalAuthentication: claimTerminalAuthentication,
    clientId: jsDebugStatsClientIdForRequest(),
    savedRange: selection.rangeSeconds,
    savedResolution: selection.resolution,
    controllerOptions: {
      onFailure: recordJsDebugCurrentStatsFailure,
      onRetirement: recordJsDebugCurrentStatsRetirement,
      onPushProof: acceptJsDebugCurrentStatsPushProof,
      onGeneration(snapshot) {
        paintJsDebugCurrentStatsGeneration(snapshot);
      },
      onDelta(snapshot, delta) {
        paintJsDebugCurrentStatsDelta(snapshot, delta);
      },
      onRepairComplete(snapshot) {
        paintJsDebugCurrentStatsGeneration(snapshot);
      },
      onRuntime(load) {
        applyJsDebugCurrentRuntimeLoad(load);
      },
    },
    onState(state, error) {
      if (state !== 'error') return;
      const liveSelection = jsDebugCurrentStatsSelection();
      const recoverableReadFence = error?.recoverableReadFence === true;
      const requiredProtocol = Number(error?.requiredProtocolVersion) || 0;
      const requiredSchema = Number(error?.requiredSchemaGeneration) || 0;
      const fenceDetail = requiredProtocol && requiredSchema
        ? ` (service protocol ${requiredProtocol}, schema ${requiredSchema})`
        : '';
      setJsDebugHistoryReadiness('error', {
        requestedRangeSeconds: liveSelection.rangeSeconds,
        error: recoverableReadFence
          ? `YO!stats service is updating${fenceDetail}; retrying automatically.`
          : String(error?.reason || error?.message || 'Current stats stream unavailable'),
        nextAutoRetryAtMs: performanceNow() + jsDebugHistoryRetryInitialDelayMs,
      });
    },
  });
  jsDebugCurrentStatsClientState.client = client;
  jsDebugCurrentStatsClientState.selectionKey = `${selection.rangeSeconds}:${selection.resolution}`;
  return client;
}

function syncJsDebugCurrentStatsClient({select = false} = {}) {
  loadJsDebugStatsUiPreferences();
  let client;
  try {
    client = ensureJsDebugCurrentStatsClient();
  } catch (error) {
    recordJsDebugCurrentStatsFailure({
      message: `YO!stats stream initialization unavailable: ${jsDebugErrorText(error)}`,
      source: '/api/stats-stream',
    });
    return true;
  }
  if (!client) return false;
  void refreshJsDebugSessionAliases();
  const documentVisible = jsDebugStatsDocumentVisible();
  client.setVisible(documentVisible);
  if (!documentVisible) return true;
  const selection = jsDebugCurrentStatsSelection();
  const key = `${selection.rangeSeconds}:${selection.resolution}`;
  const controller = client.controller?.();
  const currentSelection = controller?.selection?.();
  const cachedSelection = controller?.generation?.()
    && Number(currentSelection?.range_seconds) === Number(selection.rangeSeconds)
    && String(currentSelection?.resolution) === String(selection.resolution);
  if (select || key !== jsDebugCurrentStatsClientState.selectionKey) {
    jsDebugCurrentStatsClientState.selectionKey = key;
    if (!cachedSelection) client.select(selection.rangeSeconds, selection.resolution);
  }
  paintJsDebugCurrentStatsGeneration(controller?.generation?.());
  if (!jsDebugCurrentStatsClientState.startPromise) {
    try {
      jsDebugCurrentStatsClientState.startPromise = Promise.resolve(client.start())
        .then(() => { ensureJsDebugAgentHistoryRefill(); })
        .catch(error => {
          if (error?.terminalAuthentication === true
              || Number(error?.status) === 401
              || String(error?.code || '').trim() === 'authentication_required'
              || String(error?.reason || '').trim() === 'authentication_required') return;
          recordJsDebugCurrentStatsFailure({
            message: `YO!stats stream initialization unavailable: ${jsDebugErrorText(error)}`,
            source: '/api/stats-stream',
          });
        })
        .finally(() => { jsDebugCurrentStatsClientState.startPromise = null; });
    } catch (error) {
      if (error?.terminalAuthentication === true
          || Number(error?.status) === 401
          || String(error?.code || '').trim() === 'authentication_required'
          || String(error?.reason || '').trim() === 'authentication_required') return true;
      recordJsDebugCurrentStatsFailure({
        message: `YO!stats stream initialization unavailable: ${jsDebugErrorText(error)}`,
        source: '/api/stats-stream',
      });
    }
  }
  return true;
}

function jsDebugStatsTokenConsumerEnabled() {
  return jsDebugStatsPanelVisible();
}

function stopJsDebugStatsPolling() {
  clearRuntimeInterval('debug-stats');
  if (jsDebugCurrentStatsClientState.client) {
    jsDebugCurrentStatsClientState.client.setVisible(jsDebugStatsDocumentVisible());
  }
}

function jsDebugStatsLivePushEnabled() {
  // A drag zoom is a fixed historical domain. The shared range slider is the
  // live-tail owner for both YO!stats and YO!cost; only its 5m/15m views need
  // every durable one-second push.
  return !debugGraphZoomDomainValid() && debugRuntimeState.graphRangeSeconds < jsDebugStatsLivePushRangeSeconds;
}

function jsDebugStatsPollIntervalMs() {
  if (!jsDebugStatsPollState.firstSampleReceived) return jsDebugStatsPollFastMs;
  return jsDebugStatsLivePushEnabled() ? jsDebugStatsPollMs : jsDebugStatsCoarsePollMs;
}

function syncJsDebugStatsDeliveryMode() {
  if (typeof syncClientEventDemand === 'function') syncClientEventDemand({immediate: true});
  // Re-entering a short live range can follow almost a minute without stats
  // SSE. Fetch once now so the existing history merger fills that delivery
  // gap before subsequent one-second pushes arrive.
  armJsDebugStatsPolling({pollNow: jsDebugStatsLivePushEnabled(), forceGraphRefresh: true});
}

function armJsDebugStatsPolling({pollNow = false, forceGraphRefresh = false} = {}) {
  if (!jsDebugStatsPanelVisible()) {
    stopJsDebugStatsPolling();
    return;
  }
  clearRuntimeInterval('debug-stats');
  if (jsDebugGraphExactResolutionEnabled && syncJsDebugCurrentStatsClient()) return;
  if (pollNow) void pollJsDebugStatsSample({forceGraphRefresh});
  resetRuntimeInterval('debug-stats', pollJsDebugStatsOnInterval, jsDebugStatsPollIntervalMs());
}

function pollJsDebugStatsOnInterval() {
  // Passive cadence ticks never need to queue behind an explicit range,
  // activation, or initial request. The next full interval is soon enough and
  // avoids a slow request degenerating into an immediate back-to-back fetch.
  maybePrefetchJsDebugHistory();
  if (jsDebugStatsPollState.inFlight) return;
  return pollJsDebugStatsSample();
}

// Fire the full-retention prefetch once shortly after the current range lands, then on a
// slow cadence. The poll loop stops when the panel is hidden and the prefetch itself is
// retired (see below), so neither does any work while the panel is hidden. This is only the
// poll/prefetch path: the live SSE stream is separate and tracks DOCUMENT visibility, not the
// active tab, so a hidden panel on a still-visible page keeps applying deltas (it just does
// not repaint); only a hidden document tears the stream down.
function maybePrefetchJsDebugHistory() {
  if (!jsDebugStatsPollState.firstSampleReceived) return;
  if (jsDebugHistoryPrefetchState.inFlight) return;
  const nowMs = performanceNow();
  const due = !jsDebugHistoryPrefetchState.didInitial
    || (nowMs - Number(jsDebugHistoryPrefetchState.lastFullPrefetchAtMs || 0)) >= jsDebugHistoryPrefetchIntervalMs;
  if (!due) return;
  jsDebugHistoryPrefetchState.didInitial = true;
  void prefetchJsDebugHistoryFullRetention();
}

// Silent cache-fill of the whole retention window. Populates ONLY the shared bucket Map
// (jsDebugGraphBuckets) so a later range switch renders
// cached content instantly. Deliberately does NOT touch jsDebugHistoryReadiness, the
// overlay, coverage, or the live cursor: the current view owns loading state, and the
// normal poll revalidates the switched-to range's fresh tail on top of this cache.
// Finest-source-wins at render keeps the live 1s/10s tail intact (no replaceCoverage,
// so no fine buckets are removed).
async function prefetchJsDebugHistoryFullRetention() {
  // The current server pre-materializes every supported Range/Resolution cell.
  // A hidden full-retention prefetch only duplicates work and can starve unrelated requests.
  return false;
}

function jsDebugStatsHistoryTimeoutMs(rangeSeconds = 0) {
  const rangeHoursBeyondFirst = Math.max(0, Math.ceil(Math.max(0, Number(rangeSeconds) || 0) / 3600) - 1);
  return Math.min(jsDebugStatsHistoryMaxTimeoutMs, jsDebugStatsPollTimeoutMs + (rangeHoursBeyondFirst * 1000));
}

function jsDebugStatsTimeoutError(timeoutMs) {
  const error = new Error(`history request timed out after ${Math.round(timeoutMs / 1000)}s`);
  error.name = 'TimeoutError';
  return error;
}

async function fetchJsDebugStatsJson(url, options = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const phaseTimings = {};
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || jsDebugStatsPollTimeoutMs);
  const requestOptions = {...options};
  delete requestOptions.timeoutMs;
  let timeoutId = null;
  let timeoutError = null;
  try {
    if (controller && typeof setTimeout === 'function') {
      timeoutId = setTimeout(() => {
        timeoutError = jsDebugStatsTimeoutError(timeoutMs);
        controller.abort(timeoutError);
      }, timeoutMs);
    }
    return await apiFetchJsonQuiet(url, {...requestOptions, ...(controller ? {signal: controller.signal} : {})}, phaseTimings);
  } catch (error) {
    if (controller?.signal?.aborted && timeoutError) throw timeoutError;
    throw error;
  } finally {
    if (timeoutId !== null && typeof clearTimeout === 'function') clearTimeout(timeoutId);
    if (Number.isFinite(phaseTimings.fetchMs)) recordClientPerfCounter('statsHistoryFetch', phaseTimings.fetchMs);
    if (Number.isFinite(phaseTimings.parseMs)) recordClientPerfCounter('statsHistoryParse', phaseTimings.parseMs);
  }
}

async function paintJsDebugHistoryResponse(generation, requestedRangeSeconds, requestedStartSeconds) {
  await nextAnimationFrame();
  if (!jsDebugHistoryRequestIsCurrent(generation, requestedRangeSeconds, requestedStartSeconds)) return false;
  for (const graph of document.querySelectorAll('[data-js-debug-graph]')) {
    refreshDebugGraphElement(graph, {force: true});
  }
  const paintStartedAt = performanceNow();
  await nextAnimationFrame();
  recordClientPerfCounter('statsHistoryPaint', performanceNow() - paintStartedAt);
  if (!jsDebugHistoryRequestIsCurrent(generation, requestedRangeSeconds, requestedStartSeconds)) return false;
  const recoveredRetry = jsDebugHistoryReadiness.reason === 'retry';
  setJsDebugHistoryReadiness('ready', {
    requestedRangeSeconds,
    requestedStartSeconds,
    error: '',
    nextAutoRetryAtMs: 0,
  });
  if (recoveredRetry) recordJsDebugStatsDiagnostic('info', 'retry exited after durable history coverage recovered');
  return true;
}

function jsDebugCurrentSeriesValue(series, name) {
  const value = Number(series?.[name]?.value);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function jsDebugCurrentCpuProjectionValue(series, averageName) {
  const average = jsDebugCurrentSeriesValue(series, averageName);
  // CPU charts show utilization over the bucket, not its instantaneous peak. Using the
  // maximum for coarse buckets made a 60s/300s view disagree with the 1s view and could
  // display an invalid host percentage above 100% when a legacy maximum was malformed.
  return average;
}

function jsDebugCurrentServiceLoadItem(record, source) {
  const serviceLoad = record.host_metrics.service_load;
  if (!serviceLoad[source]) {
    serviceLoad[source] = {
      label: debugGraphServiceLoadLabel(source),
      cpu_total_percent: 0,
      cpu_samples: 0,
      cpu_min_percent: null,
      cpu_max_percent: null,
      rss_total_bytes: 0,
      rss_samples: 0,
      rss_min_bytes: 0,
      rss_max_bytes: 0,
    };
  }
  return serviceLoad[source];
}

function jsDebugCurrentBucketRecord(bucket) {
  const series = bucket?.series || {};
  const duration = Math.max(1, Number(bucket?.duration) || 1);
  const record = {
    start: Number(bucket?.start) || 0,
    duration,
    clients: {},
    servers: {},
    host_metrics: {cpu_processes: {}, memory_processes: {}, gpu_devices: {}, disk_mounts: {}, service_load: {}},
    agent_token_rates: [],
  };
  const agentRates = new Map();
  const modelRates = {};
  for (const name of Object.keys(series)) {
    const value = jsDebugCurrentSeriesValue(series, name);
    if (value === null) continue;
    if (name === 'system_cpu_percent') {
      record.system_cpu_total_percent = jsDebugCurrentCpuProjectionValue(series, name, 'system_cpu_max_percent', duration);
      record.system_cpu_count = 1;
    } else if (name.startsWith('cpu_percent:')) {
      // `cpu_percent:*` is the host/process-family sample. It is not a daemon
      // ownership record: putting it in `record.servers` makes host CPU appear
      // in the Daemons chart and can double-count the same process. The Go
      // backend publishes its daemon-owned line as
      // `owned_process_cpu_percent:*`; the ordinary process series stays
      // host-wide so same-named co-tenants remain visible as host users.
      const source = name.slice('cpu_percent:'.length);
      const projected = jsDebugCurrentCpuProjectionValue(series, name, `cpu_max_percent:${source}`, duration);
      // Every cpu_percent source contributes the aggregate CPU line. The source
      // label is diagnostic metadata, not a daemon identity; fixtures and older
      // backends may use a source name other than "host".
      if (!record.cpu_count) {
        record.cpu_total_percent = projected;
        record.cpu_count = 1;
      }
    } else if (name === 'ask_agents') record.ask_agent_total = value;
    else if (name === 'run_agents') record.run_agent_total = value;
    else if (name === 'transition_agents') record.transition_agent_total = value;
    else if (name === 'idle_agents') record.idle_agent_total = value;
    else if (name === 'ask_sessions') record.ask_session_total = value;
    else if (name === 'run_sessions') record.run_session_total = value;
    else if (name === 'transition_sessions') record.transition_session_total = value;
    else if (name === 'idle_sessions') record.idle_session_total = value;
    else if (name === 'agent_window_snapshot_revision') record.agent_window_snapshot_revision = value;
    else if (name === 'process_census_incomplete:cpu') record.host_metrics.process_census_incomplete_cpu = value > 0;
    else if (name === 'process_census_incomplete:system_memory') record.host_metrics.process_census_incomplete_memory = value > 0;
    else if (name === 'system_memory_used_bytes') {
      record.host_metrics.system_memory_used_total_bytes = value;
      record.host_metrics.system_memory_count = 1;
    } else if (name === 'system_memory_capacity_bytes') {
      record.host_metrics.system_memory_capacity_total_bytes = value;
      record.host_metrics.system_memory_count = 1;
    } else if (name.startsWith('owned_process_cpu_percent:')) {
      const binary = name.slice('owned_process_cpu_percent:'.length);
      const projected = jsDebugCurrentCpuProjectionValue(series, name, `owned_process_cpu_max_percent:${binary}`, duration);
      const label = debugDisplayProductLabel(binary);
      record.servers[binary] = {label, cpu_total_percent: projected, cpu_count: 1};
    } else if (name.startsWith('process_cpu_percent:')) {
      const binary = name.slice('process_cpu_percent:'.length);
      const projected = jsDebugCurrentCpuProjectionValue(series, name, `process_cpu_max_percent:${binary}`, duration);
      record.host_metrics.cpu_processes[binary] = {label: binary, total_percent: projected, samples: 1};
    } else if (name.startsWith('process_memory_bytes:')) {
      const binary = name.slice('process_memory_bytes:'.length);
      record.host_metrics.memory_processes[binary] = {label: binary, total_bytes: value, samples: 1};
    } else if (name.startsWith('mac_')) {
      const macMemorySeries = {
        mac_physical_memory_bytes: 'mac_physical_memory_total_bytes', mac_memory_used_bytes: 'mac_memory_used_total_bytes',
        mac_cached_files_bytes: 'mac_cached_files_total_bytes', mac_swap_used_bytes: 'mac_swap_used_total_bytes',
        mac_app_memory_bytes: 'mac_app_memory_total_bytes', mac_wired_memory_bytes: 'mac_wired_memory_total_bytes',
        mac_compressed_memory_bytes: 'mac_compressed_memory_total_bytes', mac_pressure_percent: 'mac_pressure_total_percent',
        mac_pressure_level: 'mac_pressure_level',
      };
      const target = macMemorySeries[name];
      if (target) {
        record.host_metrics[target] = value;
        record.host_metrics.mac_memory_count = 1;
      }
    } else if (name.startsWith('gpu_util_percent:')) {
      const source = name.slice('gpu_util_percent:'.length);
      const device = record.host_metrics.gpu_devices[source] || {label: source, util_total_percent: 0, memory_used_total_bytes: 0, memory_capacity_total_bytes: 0, samples: 1};
      device.util_total_percent = value;
      record.host_metrics.gpu_devices[source] = device;
    } else if (name.startsWith('gpu_memory_bytes:')) {
      const source = name.slice('gpu_memory_bytes:'.length);
      const device = record.host_metrics.gpu_devices[source] || {label: source, util_total_percent: 0, memory_used_total_bytes: 0, memory_capacity_total_bytes: 0, samples: 1};
      device.memory_used_total_bytes = value;
      record.host_metrics.gpu_devices[source] = device;
    } else if (name.startsWith('system_disk_used_percent:')) {
      const source = name.slice('system_disk_used_percent:'.length);
      const samples = Math.max(1, Number(series[name]?.source_count) || 1);
      record.host_metrics.disk_mounts[source] = {label: source, used_percent: value * samples, samples, inventory: true};
    } else if (name.startsWith('system_disk_inventory:')) {
      const source = name.slice('system_disk_inventory:'.length);
      const mount = record.host_metrics.disk_mounts[source] || {label: source, used_percent: 0, samples: 0};
      mount.inventory = value > 0;
      record.host_metrics.disk_mounts[source] = mount;
    } else if (name.startsWith('service_cpu_percent:')) {
      const source = name.slice('service_cpu_percent:'.length);
      const sourceCount = Math.max(1, Number(series[name]?.source_count) || 1);
      const service = jsDebugCurrentServiceLoadItem(record, source);
      Object.assign(service, {cpu_total_percent: value * sourceCount, cpu_samples: sourceCount});
    } else if (name.startsWith('service_cpu_min_percent:')) {
      const source = name.slice('service_cpu_min_percent:'.length);
      const service = jsDebugCurrentServiceLoadItem(record, source);
      service.cpu_min_percent = value;
    } else if (name.startsWith('service_cpu_max_percent:')) {
      const source = name.slice('service_cpu_max_percent:'.length);
      const service = jsDebugCurrentServiceLoadItem(record, source);
      service.cpu_max_percent = value;
    } else if (name.startsWith('service_rss_bytes:')) {
      const source = name.slice('service_rss_bytes:'.length);
      const service = jsDebugCurrentServiceLoadItem(record, source);
      Object.assign(service, {rss_total_bytes: value, rss_samples: 1, rss_min_bytes: value, rss_max_bytes: value});
    } else if (name === 'browser_api_per_second') record.api_count = value * duration;
    else if (name === 'browser_sse_per_second') record.sse_count = value * duration;
    else if (name === 'browser_api_duration_ms') { record.api_duration_total_ms = value; record.api_duration_count = 1; }
    else if (name === 'browser_sse_publication_age_ms') { record.sse_age_total_ms = value; record.sse_age_count = 1; }
    else if (name === 'browser_ping_rtt_ms') { record.latency_total_ms = value; record.latency_count = 1; }
    else if (name === 'browser_bandwidth_bytes_per_second') record.bandwidth_bytes = value * duration;
    else if (name === 'browser_disconnected_ms') record.disconnected_ms = value;
    else if (name.startsWith('agent_tokens_per_minute:')) {
      const key = name.slice('agent_tokens_per_minute:'.length);
      agentRates.set(key, {key, label: debugGraphAgentDisplayLabel(key), fullLabel: key, total: value, samples: 1, tokens: value * duration / 60, seconds: duration, model_rates: {}});
    } else if (name.startsWith('model_tokens_per_minute:')) {
      const parts = name.slice('model_tokens_per_minute:'.length).split(':');
      const dimension = parts.shift();
      const model = parts.join(':') || 'unknown';
      if (dimension === 'output') modelRates[model] = {total: value, samples: 1, tokens: value * duration / 60, seconds: duration};
      // Cost is rendered from the server's range report, not inferred from rates.
    }
  }
  const statusValues = ['ask_agent_total', 'run_agent_total', 'transition_agent_total', 'idle_agent_total'];
  if (statusValues.some(key => Number.isFinite(record[key]))) record.agent_activity_samples = 1;
  if (Object.keys(modelRates).length) agentRates.set('__models__', {key: '__models__', label: 'Models', total: 0, samples: 0, tokens: 0, seconds: duration, model_rates: modelRates});
  record.agent_token_rates = [...agentRates.values()];
  return record;
}

function jsDebugCurrentSnapshotAgentWindowRevision(snapshot = {}) {
  const buckets = Array.isArray(snapshot?.buckets) ? snapshot.buckets : [];
  for (const bucket of buckets.slice().reverse()) {
    const revision = jsDebugCurrentSeriesValue(bucket?.series || {}, 'agent_window_snapshot_revision');
    if (revision !== null && Number.isInteger(revision) && revision > 0) return revision;
  }
  return 0;
}

function jsDebugCurrentBucketHasFamilyData(bucket, family) {
  const names = Object.keys(bucket?.series || {});
  const prefixed = prefix => names.some(name => name.startsWith(prefix));
  if (family === 'cpu') return names.includes('system_cpu_percent') || prefixed('cpu_percent:');
  if (family === 'service_load') return prefixed('service_cpu_percent:') || prefixed('service_rss_bytes:');
  if (family === 'agent_status') return ['ask_agents', 'run_agents', 'transition_agents', 'idle_agents'].some(name => names.includes(name));
  if (family === 'agent_tokens' || family === 'cost') {
    return prefixed('agent_tokens_per_minute:') || prefixed('model_tokens_per_minute:') || names.includes('cost_micro_usd') || names.includes('api_list_cost_micro_usd') || names.includes('usage_tokens');
  }
  if (family === 'gpu') return prefixed('gpu_util_percent:') || prefixed('gpu_memory_bytes:');
  if (family === 'system_memory') return names.includes('system_memory_used_bytes') || names.includes('system_memory_capacity_bytes') || names.some(name => name.startsWith('mac_'));
  if (family === 'system_disk') return prefixed('system_disk_used_percent:') || prefixed('system_disk_inventory:');
  if (family === 'browser') return names.some(name => name.startsWith('browser_'));
  return false;
}

function jsDebugCurrentCoverageIntervals(snapshot, family) {
  const start = Number(snapshot.window_start);
  const end = Number(snapshot.window_end);
  const gaps = (snapshot.no_data || [])
    .filter(span => span.family === family)
    .map(span => ({start: Math.max(start, Number(span.start)), end: Math.min(end, Number(span.end))}))
    .filter(span => span.end > span.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const buckets = (snapshot.buckets || [])
    .filter(bucket => Number(bucket?.start) < end && Number(bucket?.start) + Number(bucket?.duration) > start)
    .sort((left, right) => Number(left.start) - Number(right.start));
  if (buckets.length) {
    const intervals = [];
    let gapIndex = 0;
    for (const bucket of buckets) {
      const bucketStart = Math.max(start, Number(bucket.start));
      const bucketEnd = Math.min(end, Number(bucket.start) + Number(bucket.duration));
      if (!(bucketEnd > bucketStart)) continue;
      while (gapIndex < gaps.length && gaps[gapIndex].end <= bucketStart) gapIndex += 1;
      let hasGap = false;
      for (let index = gapIndex; index < gaps.length && gaps[index].start < bucketEnd; index += 1) {
        if (gaps[index].end > bucketStart) {
          hasGap = true;
          break;
        }
      }
      // no_data is source-scoped. The retained UI can paint only a family-wide
      // band, so an exact value from any source keeps that bucket covered.
      if (!hasGap || jsDebugCurrentBucketHasFamilyData(bucket, family)) {
        const previous = intervals.at(-1);
        if (previous && previous.endSeconds === bucketStart) previous.endSeconds = bucketEnd;
        else intervals.push({startSeconds: bucketStart, endSeconds: bucketEnd, resolutionSeconds: snapshot.resolution_seconds, sourceResolutionSeconds: snapshot.resolution_seconds});
      }
    }
    return intervals;
  }
  const intervals = [];
  let cursor = start;
  for (const gap of gaps) {
    if (gap.start > cursor) intervals.push({startSeconds: cursor, endSeconds: gap.start, resolutionSeconds: snapshot.resolution_seconds, sourceResolutionSeconds: snapshot.resolution_seconds});
    cursor = Math.max(cursor, gap.end);
  }
  if (cursor < end) intervals.push({startSeconds: cursor, endSeconds: end, resolutionSeconds: snapshot.resolution_seconds, sourceResolutionSeconds: snapshot.resolution_seconds});
  return intervals;
}

function updateJsDebugCurrentSnapshotState(snapshot, {forceGraphRefresh = false} = {}) {
  const requestIntervals = [{startSeconds: snapshot.window_start, endSeconds: snapshot.window_end, resolutionSeconds: snapshot.resolution_seconds, sourceResolutionSeconds: snapshot.resolution_seconds}];
  jsDebugHistoryReadiness.phase = 'ready';
  jsDebugHistoryReadiness.reason = '';
  jsDebugHistoryReadiness.error = '';
  jsDebugHistoryReadiness.nextAutoRetryAtMs = 0;
  jsDebugHistoryReadiness.requestedRangeSeconds = snapshot.range_seconds;
  jsDebugHistoryReadiness.overlayVisible = false;
  jsDebugHistoryReadiness.requestCoverageIntervals = requestIntervals;
  jsDebugHistoryReadiness.coverageIntervals = requestIntervals;
  jsDebugHistoryReadiness.storeCoverageIntervals = Object.fromEntries(
    ['cpu', 'service_load', 'agent_status', 'agent_tokens', 'cost', 'gpu', 'system_memory', 'system_disk', 'browser'].map(family => [family, jsDebugCurrentCoverageIntervals(snapshot, family)]),
  );
  jsDebugHistoryReadiness.loadedStartSeconds = requestIntervals.length
    ? Math.min(...requestIntervals.map(interval => interval.startSeconds))
    : snapshot.window_end;
  jsDebugHistoryReadiness.loadedEndSeconds = requestIntervals.length
    ? Math.max(...requestIntervals.map(interval => interval.endSeconds))
    : snapshot.window_start;
  jsDebugHistoryReadiness.resolutionSeconds = snapshot.resolution_seconds;
  jsDebugStatsServerSequence = Number(snapshot.cache_generation) || 0;
  debugGraphApplyUsageAtomBackfill(snapshot.usage_atom_backfill);
  const nextAgentWindowRevision = jsDebugCurrentSnapshotAgentWindowRevision(snapshot);
  jsDebugStatsPollState.agentWindowSnapshotRevision = nextAgentWindowRevision;
  // The stats stream already carries the agent-window snapshot revision. The detailed
  // `/api/stats-agent-status` roster is needed only for its names and states, so do not
  // re-read it on every ordinary 10-second chart delta when the roster revision is unchanged.
  // A zero revision still gets one bootstrap read; Graph activation retains its explicit
  // force-refresh path below.
  const agentStatusState = typeof jsDebugStatsAgentStatusState === 'undefined' ? null : jsDebugStatsAgentStatusState;
  const agentStatusRevision = Number(agentStatusState?.revision || 0);
  const agentStatusNeedsRefresh = typeof refreshDebugStatsAgentStatus === 'function'
    && (!agentStatusState?.payload
      || (nextAgentWindowRevision > 0 && nextAgentWindowRevision !== agentStatusRevision));
  if (agentStatusNeedsRefresh) void refreshDebugStatsAgentStatus();
  const firstSample = !jsDebugStatsPollState.firstSampleReceived;
  jsDebugStatsPollState.lastSampleAtMs = Date.now();
  jsDebugStatsPollState.firstSampleReceived = true;
  resolveDebugGraphResolutionChange(jsDebugHistoryReadiness);
  if (firstSample) armJsDebugStatsPolling();
  scheduleJsDebugPanelRefresh({force: forceGraphRefresh, immediate: true});
}

function applyJsDebugCurrentSnapshot(snapshot, {forceGraphRefresh = false} = {}) {
  const buckets = Array.isArray(snapshot?.buckets) ? snapshot.buckets : [];
  clearJsDebugGraphData();
  jsDebugCurrentCostReport = snapshot.cost_report || null;
  buckets.forEach(bucket => debugGraphApplyServerRecord(jsDebugCurrentBucketRecord(bucket)));
  updateJsDebugCurrentSnapshotState(snapshot, {forceGraphRefresh});
}

function applyJsDebugCurrentDelta(snapshot, delta, {forceGraphRefresh = false} = {}) {
  const buckets = Array.isArray(delta?.buckets) ? delta.buckets : [];
  const tombstones = Array.isArray(delta?.tombstones) ? delta.tombstones : [];
  tombstones.forEach(tombstone => {
    if (tombstone?.kind === 'bucket') debugGraphDeleteServerRecord(tombstone.start, tombstone.duration);
  });
  buckets.forEach(bucket => {
    debugGraphDeleteServerRecord(bucket.start, bucket.duration);
    debugGraphApplyServerRecord(jsDebugCurrentBucketRecord(bucket));
  });
  if (delta.cost_report) jsDebugCurrentCostReport = delta.cost_report;
  updateJsDebugCurrentSnapshotState(snapshot, {forceGraphRefresh});
}

async function pollJsDebugStatsSample({forceGraphRefresh = false} = {}) {
  if (!jsDebugStatsPanelVisible()) {
    stopJsDebugStatsPolling();
    return;
  }
  // Snapshot and push delivery have one owner. Lifecycle callers may still
  // enter through this compatibility function, but they must never recreate
  // the retired direct snapshot transport.
  syncJsDebugCurrentStatsClient({select: forceGraphRefresh});
}

function scheduleJsDebugStatsHistoryFlush() {
  // Current browser observations are uploaded as original events by
  // scheduleJsDebugCurrentObservationFlush; legacy aggregate buckets are retired.
}

function jsDebugStatsHistoryUploadRequest(records, clientId, since) {
  let low = 1;
  let high = Math.min(records.length, jsDebugStatsHistoryPostMaxRecords);
  let chunkSize = 1;
  let body = '';
  while (low <= high) {
    const candidateSize = Math.floor((low + high) / 2);
    const candidateBody = JSON.stringify({client_id: clientId, since, ack_only: true, records: records.slice(0, candidateSize)});
    if (utf8ByteLength(candidateBody) <= jsDebugStatsHistoryPostMaxBytes) {
      chunkSize = candidateSize;
      body = candidateBody;
      low = candidateSize + 1;
    } else {
      high = candidateSize - 1;
    }
  }
  const chunk = records.slice(0, chunkSize);
  return {
    chunk,
    held: records.slice(chunkSize),
    body: body || JSON.stringify({client_id: clientId, since, ack_only: true, records: chunk}),
  };
}

async function flushJsDebugStatsHistory() {
  // The current observation endpoint owns browser telemetry. Retain this hook because
  // the established renderer still calls it, but never write the retired history API.
  jsDebugGraphPendingServerBuckets.clear();
}

async function clearJsDebugServerHistory() {
  const restartPolling = runtimeIntervalActive('debug-stats');
  stopJsDebugStatsPolling();
  jsDebugStatsPollState.firstSampleReceived = false;
  jsDebugHistoryPrefetchState.didInitial = false;
  jsDebugHistoryPrefetchState.lastFullPrefetchAtMs = 0;
  jsDebugStatsServerSequence = 0;
  jsDebugStatsServerUptimeSeconds = null;
  jsDebugStatsServerPid = null;
  jsDebugStatsServerStartedAt = null;
  jsDebugStatsServerRssBytes = null;
  resetJsDebugHistoryReadiness();
  jsDebugGraphPendingServerBuckets.clear();
  if (jsDebugStatsUploadState.timer) {
    clearTimeout(jsDebugStatsUploadState.timer);
    jsDebugStatsUploadState.timer = null;
  }
  clearJsDebugGraphData();
  scheduleJsDebugPanelRefresh({force: true});
  if (restartPolling) armJsDebugStatsPolling({pollNow: true});
}

function startJsDebugStatsPolling({pollNow = true} = {}) {
  syncJsDebugStatsPolling({pollNow});
}

const jsDebugClientHealthMeasurementState = {inFlight: false, lastObservationAtMs: 0};

async function measureClientHealth() {
  if (document.visibilityState === 'hidden' || jsDebugClientHealthMeasurementState.inFlight || typeof apiFetchJson !== 'function') return null;
  jsDebugClientHealthMeasurementState.inFlight = true;
  const url = `/api/ping?client_id=${encodeURIComponent(jsDebugStatsClientIdForRequest())}`;
  const startedAt = performanceNow();
  try {
    const payload = await apiFetchJson(url, {cache: 'no-store'});
    const latencyMs = Math.max(1, Math.round(performanceNow() - startedAt));
    latencySamples = [...latencySamples, latencyMs].slice(-latencySamplesMax);
    renderLatency(latencyMs);
    const sampleTimeMs = Date.now();
    if (sampleTimeMs - jsDebugClientHealthMeasurementState.lastObservationAtMs < jsDebugCurrentObservationBatchDelayMs) return {latencyMs, observed: false};
    jsDebugClientHealthMeasurementState.lastObservationAtMs = sampleTimeMs;
    const bandwidthBytes = jsDebugRequestBytes(url) + utf8ByteLength(JSON.stringify(payload || {}));
    if (jsDebugGraphExactResolutionEnabled) {
      recordJsDebugClientHealthObservation(latencyMs, bandwidthBytes, sampleTimeMs);
      return {latencyMs, observed: true};
    }
    const bucketRef = debugGraphServerBucketRefForTime(sampleTimeMs, sampleTimeMs);
    const data = {heartbeatCount: 1, latencyMs, bandwidthBytes};
    debugGraphAddBucketData(debugGraphBucketForTime(sampleTimeMs, sampleTimeMs), data);
    debugGraphQueueServerDelta(bucketRef, data);
    compactJsDebugGraphBuckets(sampleTimeMs);
    return {latencyMs, observed: true};
  } catch (_) {
    renderLatency(null);
    return null;
  } finally {
    jsDebugClientHealthMeasurementState.inFlight = false;
  }
}

function syncJsDebugStatsPolling({pollNow = true, forceGraphRefresh = false} = {}) {
  if (!jsDebugStatsPanelVisible()) {
    stopJsDebugStatsPolling();
    return false;
  }
  if (runtimeIntervalActive('debug-stats') && !pollNow) return true;
  armJsDebugStatsPolling({pollNow, forceGraphRefresh});
  return true;
}

async function primeJsDebugStatsBeforeLongLivedStreams() {
  if (!jsDebugStatsPanelVisible() || jsDebugStatsPollState.firstSampleReceived) return false;
  await pollJsDebugStatsSample();
  return jsDebugStatsPollState.firstSampleReceived;
}

async function initializeJsDebugStatsBeforeStreams() {
  if (jsDebugGraphExactResolutionEnabled && syncJsDebugCurrentStatsClient()) {
    return Boolean(jsDebugCurrentStatsClientState.client?.controller?.()?.generation?.());
  }
  await primeJsDebugStatsBeforeLongLivedStreams();
  syncJsDebugStatsPolling({pollNow: false});
  return jsDebugStatsPollState.firstSampleReceived;
}

if (typeof document !== 'undefined' && document?.addEventListener) {
  document.addEventListener('visibilitychange', () => {
    const visible = document.visibilityState === 'visible';
    if (!visible && jsDebugGraphRangeSliderInteraction) completeDebugGraphRangeSliderInteraction(jsDebugGraphRangeSliderInteraction.panel);
    if (jsDebugGraphExactResolutionEnabled) syncJsDebugCurrentStatsClient();
    syncJsDebugStatsPolling({pollNow: visible, forceGraphRefresh: visible});
    // Visibility changes re-run subview activation so the live ticker resumes, but they are not
    // a new Graph navigation. Let the ten-second roster cache decide whether a status read is
    // needed; forcing here made every focus/visibility round-trip issue another request even when
    // the SSE stream had not published a newer agent-window revision.
    syncDebugSubviewActivation({pollNow: visible, forceAgentStatus: false});
    if (visible) syncDebugGraphLiveTicker();
    else stopDebugGraphLiveTicker();
  });
}

if (typeof window !== 'undefined' && window?.addEventListener) {
  window.addEventListener('pagehide', event => {
    void event;
    stopDebugGraphLiveTicker();
    disposeDebugPricingRefreshLifecycle('pagehide');
    disposeJsDebugCurrentObservationLifecycle('pagehide');
  });
  window.addEventListener('pageshow', event => {
    if (event?.persisted !== true) return;
    installJsDebugCurrentObservationLiveness();
    scheduleJsDebugCurrentObservationFlush();
    if (jsDebugPricingRefreshState.inFlight) scheduleDebugCostPricingStatusRefresh();
    syncDebugGraphLiveTicker();
  });
}

function jsDebugTextForClipboard() {
  const page = `${location.pathname || ''}${location.search || ''}${location.hash || ''}`;
  const counts = debugEventCounts();
  const removalSummary = terminalRemovalLatencySummary();
  const header = [
    `JS Debug ${new Date().toISOString()}`,
    `page=${page || '/'}`,
    `events=${jsDebugEvents.length}`,
    `api=${counts.apiCalls}`,
    `sse=${counts.sseEvents}`,
    `errors=${counts.errors}`,
    `removals=${removalSummary.count}`,
    `removal_avg=${removalSummary.averageMs}ms`,
    `api_tx=${counts.apiRequestBytes}B`,
    `api_rx=${counts.apiResponseBytes}B`,
    `sse_rx=${counts.sseBytes}B`,
  ].join(' ');
  const apiSummaryRows = debugApiSummaryRows();
  const sseSummaryRows = debugSseSummaryRows();
  const sseLatencySummaryRows = debugSseLatencySummaryRows();
  const clientPerfRows = debugClientPerfLines(debugClientPerfRows());
  const rows = jsDebugEvents.map(debugEventLineText);
  return [
    header,
    ...(apiSummaryRows.length ? ['Slow API by max latency:', ...apiSummaryRows, ''] : []),
    ...(sseSummaryRows.length ? ['Slow SSE server work:', ...sseSummaryRows, ''] : []),
    ...(sseLatencySummaryRows.length ? ['Oldest SSE event age at receipt:', ...sseLatencySummaryRows, ''] : []),
    ...(clientPerfRows.length ? ['Client work counters:', ...clientPerfRows, ''] : []),
    ...rows,
  ].join('\n');
}

const jsDebugCopyTextProviders = Object.freeze({
  'debug-api': () => jsDebugTextForClipboard(),
  'debug-logs': () => debugLogsTextForClipboard(),
  'debug-mobile': () => debugMobileCaptureTextForClipboard(),
});

function jsDebugCopyTextForFeedbackKey(key) {
  const provider = jsDebugCopyTextProviders[String(key || '')];
  return typeof provider === 'function' ? provider() : null;
}

function debugSystemNumber(value, digits = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString(undefined, {maximumFractionDigits: digits}) : t('common.notAvailable');
}

// The ONE label/value list renderer. A third tuple element is the reason the value is an em dash;
// it rides along as a title and a machine-readable attribute so an unmeasured row in a disclosure
// carries its reason exactly the way an unmeasured roster cell already does.
function debugSystemRowsHtml(rows = []) {
  return `<dl class="js-debug-system-kv">${rows.map(([label, value, reason]) => {
    const explain = reason ? ` title="${esc(reason)}" data-value-reason="${esc(reason)}"` : '';
    return `
    <div><dt>${esc(label)}</dt><dd${explain}>${esc(value == null || value === '' ? t('common.notAvailable') : value)}</dd></div>`;
  }).join('')}</dl>`;
}

function debugSystemCardHtml(title, body, options = {}) {
  return `<section class="js-debug-system-card${options.wide ? ' js-debug-system-card--wide' : ''}">
    <h3>${esc(title)}</h3>${body}
  </section>`;
}

// The sentence each tmux control-client state means when the payload published no reason of its
// own. One owner, read by the child row and by its disclosure.
const DEBUG_SYSTEM_TMUX_WATCHER_DEFAULT_REASONS = Object.freeze({
  'never-started': 'Tmux signal watcher has not been started',
  attaching: 'Tmux control client is attaching',
  'no-sessions': 'No tmux sessions are configured to watch',
  attached: 'Control client is attached',
  exited: 'Tmux control client exited',
  unsupported: 'Tmux signal watcher is not reported by this backend',
});

function debugSystemTmuxSignalWatcherState(watcher = null) {
  if (!watcher || typeof watcher !== 'object') return 'unsupported';
  const state = String(watcher.state || '');
  return DEBUG_SYSTEM_TMUX_WATCHER_STATES.has(state) ? state : 'unsupported';
}

// The ONE predicate for "this watcher is an actionable problem". An exited control client is one;
// so is a watcher that was demanded and never started. An undemanded watcher never is.
function debugSystemTmuxSignalWatcherIsIssue(watcher = {}) {
  const state = debugSystemTmuxSignalWatcherState(watcher);
  return state === 'exited' || (state === 'never-started' && watcher?.demanded !== false);
}

// NO staleness threshold lives here any more, deliberately. It used to be 30 seconds applied to
// the age of the last PUBLISHED document -- but the observer publishes only when a service-state
// signature changes, so on a healthy quiet system that age grows without bound and the panel
// declared its own monitor dead after 30 seconds of everything being fine. The liveness decision
// belongs to the backend publisher, which owns its probe cadence. This panel renders
// `observer_alive` rather than re-deriving it from a number it cannot
// interpret. The STORE owns history and persistence and no longer decides liveness at all: it
// could not see the cadence, and it aged the fact on the wall clock, so a clock step backwards
// held "alive" forever and a step forwards produced a false red.
// Health metrics that are whole counts. They share the one metric-envelope cell renderer with the
// three process metrics; only the number formatting differs.
const DEBUG_SYSTEM_HEALTH_COUNT_KEYS = new Set([
  'restart_count', 'process_start_count', 'demand_start_count', 'unexpected_restart_count',
  'observations', 'request_count', 'error_count', 'completed_count', 'process_count', 'goroutine_count', 'thread_count',
]);
// The three measurements the local-service projection publishes per process, versus the retained
// health measurements. They carry different DOM attributes because they have different producers
// and different coverage, and `tests/test_gate_panels.py` pins the process set exactly.
const DEBUG_SYSTEM_PROCESS_METRIC_KEYS = new Set(['cpu_now_percent', 'rss_bytes', 'uptime_seconds']);
// The roster's metric columns, in render order, and for each one which of the two published
// aggregates it is counted by. `retained` totals come from the observer's per-epoch store;
// `counters` come from this web process's own RPC ledger. The two have different denominators and
// independent coverage, so a column is only ever flagged partial by the aggregate it actually came
// from. `parts` means one cell shows two envelopes (average and maximum response time) -- it is
// still two typed metrics, rendered through the same one cell renderer, in one column.
// `priority: secondary` is what the responsive layout drops first; every dropped value is repeated
// in the row's own disclosure, so narrowing the window never hides a number.
const DEBUG_SYSTEM_ROSTER_COLUMNS = Object.freeze([
  {key: 'latency', labelKey: 'debug.system.roster.column.latency', parts: ['latency_average_ms', 'latency_max_ms'], coverage: 'counters', priority: 'primary'},
  {key: 'uptime_seconds', labelKey: 'debug.system.localServices.field.uptime', priority: 'primary'},
  {key: 'rss_bytes', labelKey: 'debug.system.localServices.field.memory', priority: 'secondary'},
  {key: 'cpu_now_percent', labelKey: 'debug.graph.chart.cpu', priority: 'secondary'},
  {key: 'process_start_count', labelKey: 'debug.system.roster.column.starts', priority: 'secondary'},
  {key: 'request_count', labelKey: 'debug.system.roster.column.requests', coverage: 'counters', priority: 'secondary'},
  {key: 'error_count', labelKey: 'debug.system.roster.column.errors', coverage: 'counters', priority: 'secondary'},
]);
// The denominator, spelled out. `web_process` counts what THIS web process issued -- not everything
// the service ever served -- and a reader who is not told that reads the number as the latter.
const DEBUG_SYSTEM_HEALTH_SCOPE_LABELS = Object.freeze({web_process: 'this web process'});
// Machine-readable reason codes rendered as the sentence a reader can act on. An unmapped code is
// printed verbatim rather than dropped, because an unexplained code still names the fact.
const DEBUG_SYSTEM_HEALTH_REASON_TEXT = Object.freeze({
  observer_unattached: 'the backend-health observer is not attached to this web process',
  resource_unobserved: 'the observer has never recorded this service',
  counters_not_observed: 'the observer never read a counter sample, so every retained total would be a structural zero',
  legacy_lifecycle_unclassified: 'older retained process replacements did not record whether the preceding absence was expected',
  web_process_scope: 'the retained history starts before this web process, so these counts cover less time than the process history beside them',
  missed_final_sample: 'a restart happened before the final counter sample could be read',
  history_corrupt: 'the retained history file was unreadable and was reset',
  history_unreadable: 'the retained history file could not be read and was reset',
  history_schema_unsupported: 'the retained history was written by a newer schema and was reset',
  history_port_mismatch: 'the retained history belonged to another port and was reset',
  start_reason_unknown: 'the launch reason was not recorded, so this restart cannot be classified; the restart total is still retained',
  // The roster's two STRUCTURAL absences. Neither is a failure and neither is a zero: the
  // observer watches the six local services from this web process, so it has no restart,
  // request, error or latency series for the web process itself. The Go child row is an
  // in-process label for the same PID and therefore has no independent process sample.
  web_process_not_observed: 'the backend-health observer watches the local services from this web process, so it has never observed this web process itself',
  resource_metrics_owned_by_parent_web: 'this in-process row shares the YOmux web PID, so its CPU and memory are shown on the parent row once',
  subsystem_not_observed: 'this is an in-process subsystem, not a separate process, so it has no independent process or traffic measurement',
  schema_unsupported: 'the backend published a local-services schema this panel does not render',
  // Diagnostics the sampler and the watcher publish only once they have run. Before that the field
  // is ABSENT, which is why it renders as the unmeasured em dash and not as `0` or `0ms`.
  sampler_cycles_not_published: 'the stats sampler has not published a cycle count yet',
  sampler_cycle_not_timed: 'the stats sampler has not completed a timed cycle yet',
  history_not_assembled: 'no history query has been assembled since this process started',
  history_never_requested: 'no history request has been served since this process started, so there is no ratio to take',
  watcher_demand_unpublished: 'the watcher has not published whether it is demanded',
  state_reason_unpublished: 'the service published no explanation for its current state',
  process_not_running: 'no process is running for this service, so it has no pid',
  // The CPU-budget block's two absences. The reason for an unpushed PROCESS sample is not spelled
  // here: `system_status_server_block` publishes that sentence inside the envelope, and a second
  // copy in this map would be one more divergent copy of the same fact.
  cpu_budget_stale: 'no CPU sample has arrived recently, so the current CPU reading below is not current',
  cpu_budget_never_sampled: 'statsd has never pushed a CPU sample, so no CPU percentage has been measured against the budget',
  usage_no_accepted_atom: 'no usage atom has been accepted since this process started',
  usage_conflicts_not_published: 'the usage store has not published a quarantined-conflict count',
  // Liveness, from `backend_health/observer.py:BACKEND_HEALTH_NO_CYCLE_OBSERVED`. Attached but not
  // yet probing is a different fact from probing and stopped.
  no_observer_cycle_recorded: 'the observer is attached but has not completed a probe cycle yet',
  observer_cycles_failing: 'the observer is still attempting cycles but they are failing, so nothing new is being recorded',
  observer_cycles_stalled: 'the observer stopped attempting probe cycles',
});

// The ONE status-to-semantics owner for the roster. Every caller that needs a colour, a dot or a
// non-colour state word goes through it, so "green means ready" cannot drift between the roster
// row, the summary strip and the child row. Colour is never the only carrier: the tone picks the
// paint, `debugSystemRosterStateLabel` picks the word, and both are rendered together.
//   good  -- ready and serving
//   muted -- legitimately idle / not demanded (gray, NOT an alert)
//   warn  -- starting, recovering, backing off, stale or partial (amber, transient)
//   bad   -- actionable: degraded, down, transport failed, unavailable (red)
const DEBUG_SYSTEM_STATE_TONES = Object.freeze({
  running: 'good',
  ready: 'good',
  attached: 'good',
  ok: 'good',
  idle: 'muted',
  'no-sessions': 'muted',
  'never-started': 'muted',
  unsupported: 'muted',
  not_running: 'muted',
  not_demanded: 'muted',
  starting: 'warn',
  attaching: 'warn',
  recovering: 'warn',
  backoff: 'warn',
  unknown: 'warn',
  degraded: 'warn',
  stale: 'warn',
  partial: 'warn',
  // The panel cannot read this payload's rows, which is not the same as the service being down.
  // `warn`, because the fact being reported is about THIS panel's ability to render, not about
  // the daemon: painting it `bad` would report an outage nobody observed.
  schema_unsupported: 'warn',
});

function debugSystemStateTone(state) {
  const token = String(state || '').trim();
  if (!token) return 'bad';
  return DEBUG_SYSTEM_STATE_TONES[token] || 'bad';
}

// `debugSystemMeasuredMetric` used to live here: an adapter that wrapped a raw number because
// `payload.server` was published as plain floats, outside the typed-metric contract every other
// row obeys. It could not do its job -- `Number(null)` is `0`, and `0` is finite -- so an
// unsampled value arrived stamped `measured`. The Go system-status publisher now
// publishes the web process through the same typed measurement envelope as
// the six services beside it, so there is no raw-float dialect left to adapt and the roster reads
// ONE shape everywhere.

// A metric that is absent by STRUCTURE, not by failure. It renders as the panel's unavailable
// text with its reason code, exactly like an unmeasured typed envelope, so a column nobody
// observes can never read as `0`.
function debugSystemAbsentMetric(reasonCode) {
  return {state: 'unavailable', value: null, reason_code: String(reasonCode || ''), reason: debugSystemHealthReasonText(reasonCode)};
}

function debugSystemHealthReasonText(code) {
  const token = String(code || '').trim();
  if (!token) return '';
  return DEBUG_SYSTEM_HEALTH_REASON_TEXT[token] || token.replace(/_/g, ' ');
}

// The panel has ONE spelling for a value nobody measured: an em dash carrying its reason. The
// roster cells already obeyed it; the diagnostics inside a row's disclosure did not, and printed
// either `t('common.notAvailable')` ("not available / not available") or a `|| 0` fallback that
// renders an unpublished counter as a confident `0ms`. Both are the same defect wearing different
// clothes, so every unmeasured scalar in a disclosure now comes from here.
//   `format` turns a FINITE value into its text; it is never called for an absent one, so no
//   formatter can invent a zero on the way through.
function debugSystemScalar(value, reasonCode, format = current => debugSystemNumber(current)) {
  const number = Number(value);
  if (value == null || !Number.isFinite(number)) return {text: '—', reason: debugSystemHealthReasonText(reasonCode)};
  return {text: String(format(number)), reason: ''};
}

function debugSystemHealthReasonListText(reasons) {
  const codes = (Array.isArray(reasons) ? reasons : []).map(String).filter(Boolean);
  return codes.map(code => `${code} (${debugSystemHealthReasonText(code)})`).join('; ');
}

// The ONE metric-envelope cell renderer: the three process metrics and every M8 health metric go
// through it. A value that is not `measured` renders its typed reason, never `0` -- a confident
// zero with no measurement behind it is the failure this panel exists to prevent.
function debugSystemMetricText(metric = {}, key = '') {
  if (metric.state !== 'measured') return String(metric.reason || t('common.notAvailable'));
  if (key === 'cpu_now_percent') return `${debugSystemNumber(metric.value, 1)}%`;
  if (key === 'rss_bytes') return debugGraphTerseBytesText(metric.value);
  if (key === 'uptime_seconds') return debugGraphUptimeText(metric.value);
  if (key === 'latency_average_ms' || key === 'latency_max_ms') return debugGraphTerseTimeText(metric.value);
  if (DEBUG_SYSTEM_HEALTH_COUNT_KEYS.has(key)) return debugSystemNumber(metric.value, 0);
  return debugSystemNumber(metric.value, 1);
}

// Is the monitor still LOOKING? That is the question this answers, and it is not the same
// question as "when did a service last change state".
//
// The old model asked the second question and printed the first one's answer. The observer
// persists only when the service-state signature CHANGES, so on a healthy quiet system the
// document's age grows without bound while the observer probes every 2 seconds -- and any age
// over 30 seconds was rendered as "STOPPED UPDATING". A silent system reported its own monitor
// as dead, and the quieter the machine the louder the lie.
//
// The backend now publishes liveness as its own bounded fact, decided by the OBSERVER -- the only
// party that owns the thread whose survival is the question and the monotonic cadence the deadline
// is derived from. There is deliberately NO threshold constant here: a panel cannot see the
// observer's interval, and a second copy of the number is how the two drift apart.
//   unavailable    -- no observer is attached to this web process
//   never-observed -- attached, but no probe cycle has completed yet AND none has failed
//   stopped        -- it was probing and is not completing cycles: the case that earns the banner
//   current        -- it is still probing
function debugSystemHealthStaleness(health = {}) {
  if (health.available !== true) return {state: 'unavailable', ageSeconds: null, cycleAgeSeconds: null};
  const ageSeconds = Number(health.age_seconds);
  const publishedAge = Number.isFinite(ageSeconds) && health.age_seconds != null ? ageSeconds : null;
  const rawCycleAge = Number(health.observer_cycle_age_seconds);
  const cycleAgeSeconds = Number.isFinite(rawCycleAge) && health.observer_cycle_age_seconds != null ? rawCycleAge : null;
  // The TYPED reason first, then the generic absence. An observer that throws on its first cycle
  // and every one after it publishes `observer_cycles_failing` with a NULL cycle age -- there is no
  // completed cycle to age. Reading only the null age classified that as "attached, hasn't looked
  // yet", which is a quiet non-alerting line, so a continuously failing monitor with an empty
  // history raised nothing anywhere on the screen. Only `no_observer_cycle_recorded` means the
  // observer has genuinely not started; any other published reason is a stated failure.
  const livenessReason = String(health.observer_liveness_reason_code || '');
  const typedFailure = health.observer_alive !== true && livenessReason !== '' && livenessReason !== 'no_observer_cycle_recorded';
  if (cycleAgeSeconds === null && !typedFailure) return {state: 'never-observed', ageSeconds: publishedAge, cycleAgeSeconds: null};
  if (health.observer_alive !== true) return {state: 'stopped', ageSeconds: publishedAge, cycleAgeSeconds};
  return {state: 'current', ageSeconds: publishedAge, cycleAgeSeconds};
}

// The one sentence that says what the retained snapshot IS right now. ONE call site:
// `debugSystemHealthExplanations`, which is the only thing that decides where a sentence is
// printed. The headline states the FACT and carries no elapsed time, deliberately, because the
// compact alert slot is a `role="alert"` live region: any elapsed time in it changes on every
// 5-second poll, so a screen reader would re-announce the whole banner every five seconds for as
// long as the condition lasted. The numbers live in the provenance rows below, which are not a
// live region.
function debugSystemHealthSnapshotHeadline(health = {}) {
  const {state, cycleAgeSeconds} = debugSystemHealthStaleness(health);
  // A monitor that has failed every cycle since it started has no last cycle, so the numbers below
  // do not describe one. Saying they do would be the same fabricated measurement this panel spends
  // the rest of its length refusing to print.
  const stoppedTail = cycleAgeSeconds === null
    ? 'Nothing below has been measured by this process.'
    : 'Every retained number below describes its last cycle, not now.';
  // After a restart the RETAINED history is real while THIS observer process has completed no
  // cycle. "This process has not looked yet" and "there is nothing to look at" are different
  // facts with different fixes, and saying the second when the first is true tells a reader their
  // history is gone when it is sitting right underneath.
  const retained = Number(health.resources) > 0 || Number(health.revision) > 0;
  const notYet = retained
    ? `The backend-health observer is attached but this process has not completed its first probe cycle yet — ${debugSystemHealthReasonText(health.observer_liveness_reason_code || 'no_observer_cycle_recorded')}. The numbers below are the retained history from before the restart.`
    : 'The backend-health observer is attached but has not completed a probe cycle yet, and nothing has been retained, so nothing below has been measured.';
  return {
    unavailable: `Backend health is unavailable — ${debugSystemHealthReasonText(health.reason_code || 'observer_unattached')}. Restarts, requests, errors and response times below are not measured; they are not zero.`,
    'never-observed': notYet,
    // The typed reason, not a generic sentence: an observer that is throwing on every cycle is a
    // bug to fix, one that stopped being scheduled is a thread to restart. Static text, so this
    // stays safe inside the `role="alert"` slot -- no elapsed time, no re-announcement.
    stopped: `Backend health STOPPED UPDATING — ${debugSystemHealthReasonText(health.observer_liveness_reason_code || 'observer_cycles_stalled')}. ${stoppedTail}`,
    current: 'Backend health is current: the observer is still completing probe cycles, and a long-unchanged state below means a quiet system, not a stalled one.',
  }[state];
}

// The ONE owner of every stale/error EXPLANATION this panel prints, and of where each one is
// printed. It used to have two producers -- the compact alert slot wrote its own history-reset and
// persistence sentences while the provenance block wrote near-identical ones a screen further down,
// and the stopped/unavailable headline was rendered by BOTH -- so a reader who opened Advanced read
// the same fact twice in two different wordings, which is exactly the divergent-copies defect.
//
// It returns the two disjoint halves of one set:
//   `alerts` -- the explanations that interrupt a reader. Rendered ONCE, only by the compact alert
//               slot above the roster.
//   `quiet`  -- the non-alerting status sentence, or `null` whenever an alert already says it.
//               Rendered ONCE, only by the provenance block inside Advanced.
// Exactly one surface prints any given sentence, and neither surface composes its own; the
// provenance ROWS keep the machine-readable reason code, which is a measured field, not prose.
function debugSystemHealthExplanations(health = {}) {
  const {state} = debugSystemHealthStaleness(health);
  const headline = debugSystemHealthSnapshotHeadline(health);
  const alerting = state === 'stopped' || state === 'unavailable';
  const alerts = alerting ? [['backend-health', headline]] : [];
  const resetReason = String(health.history_reset_reason || '');
  if (resetReason) {
    const explanation = debugSystemHealthReasonText(resetReason);
    const detail = resetReason === 'start_reason_unknown'
      ? explanation
      : `${explanation}; counts from before the reset are gone`;
    alerts.push(['history-reset', `${resetReason} — ${detail}.`]);
  }
  const persistenceState = String(health.persistence_state || '');
  if (persistenceState && persistenceState !== 'ok') {
    const why = String(health.persistence_reason_code || '');
    alerts.push(['persistence', `Retained history persistence is ${persistenceState}${why ? ` — ${debugSystemHealthReasonText(why)}` : ''}; the retained history may not survive a restart.`]);
  }
  return {alerts, quiet: alerting ? null : headline};
}

function debugSystemHealthSnapshotHtml(health = {}) {
  const {state, ageSeconds, cycleAgeSeconds} = debugSystemHealthStaleness(health);
  const resetReason = String(health.history_reset_reason || '');
  const persistenceState = String(health.persistence_state || '');
  const persistenceDegraded = persistenceState !== '' && persistenceState !== 'ok';
  const {quiet} = debugSystemHealthExplanations(health);
  // The two facts, adjacent and separately labelled, so a reader can see that a long "Last state
  // change" beside a short "Last checked" is a QUIET system and not a broken one.
  const checked = debugSystemScalar(cycleAgeSeconds, 'no_observer_cycle_recorded', value => `${relativeTimeFormat(value)} (${debugSystemNumber(value, 1)}s ago)`);
  const cycles = debugSystemScalar(health.observer_cycles, health.observer_liveness_reason_code || 'observer_unattached');
  const rawEpochStartedAt = Number(health.observer_epoch_started_at);
  const epochStartedAt = Number.isFinite(rawEpochStartedAt) ? rawEpochStartedAt : 0;
  const rows = [
    ['Snapshot revision', Number(health.revision) > 0 ? `#${String(health.revision)}` : t('common.notAvailable')],
    ['Observer last checked', checked.text, checked.reason],
    // NOT `debugSystemNumber` directly: `Number(null)` is 0, so an absent cycle count would have
    // been rendered as a measured zero -- the fabricated zero this whole block exists to refuse.
    ['Observer cycles', cycles.text, cycles.reason],
    ['Last state change', ageSeconds == null ? 'never' : `${relativeTimeFormat(ageSeconds)} (${debugSystemNumber(ageSeconds, 1)}s old)`],
    ['Observer epoch', String(health.observer_epoch || '') || t('common.notAvailable')],
    // The wall-clock instant this observer epoch began collecting -- i.e. how far back the
    // retained history actually reaches. The backend already publishes it as
    // `observer_epoch_started_at`; this is the reader-facing label for it. Absent (never
    // available) reads as not-available rather than the epoch-zero date a bare `new Date(0)`
    // would print.
    ['History retained since', epochStartedAt > 0 ? debugGraphTimeLabel(epochStartedAt * 1000, {includeDate: true, includeSeconds: true}) : t('common.notAvailable')],
    ['Services retained', Number.isFinite(Number(health.resources)) ? debugSystemNumber(health.resources) : t('common.notAvailable')],
  ];
  // The reason CODE, not its sentence. The sentence is an explanation and the alert slot above the
  // roster owns every one of those; this row's job is to name the machine-readable field the
  // backend published, which is a measured value like every other row here.
  if (resetReason) rows.push(['History status', resetReason]);
  else if (String(health.history_coverage || '')) rows.push(['History coverage', String(health.history_coverage)]);
  if (persistenceDegraded) {
    const why = String(health.persistence_reason_code || '');
    rows.push(['Persistence', `${persistenceState}${why ? ` — ${why}` : ''}`]);
  }
  const alerting = state === 'stopped' || state === 'unavailable' || persistenceDegraded || Boolean(resetReason);
  // NOT a live region. Every row below carries an age that advances on each 5-second poll, so a
  // `role="status"` here re-announced the whole provenance block every five seconds. Anything
  // here worth interrupting a reader for is already raised, once, by the compact alert slot --
  // which is why `quiet` is null in exactly those states and no headline is printed here.
  return `<div class="js-debug-system-health-snapshot${alerting ? ' js-debug-system-health-snapshot--alert' : ''}" data-system-health-snapshot data-health-available="${health.available === true}" data-health-staleness="${esc(state)}" data-health-alerting="${alerting}">
    ${quiet ? `<p data-system-health-headline>${esc(quiet)}</p>` : ''}${debugSystemRowsHtml(rows)}
  </div>`;
}

function debugSystemHealthCoverage(health = {}) {
  return health.coverage && typeof health.coverage === 'object' ? health.coverage : {};
}

// The coverage state that governs one column, so a `partial` flag always points at the aggregate
// the number in that cell actually came from.
function debugSystemHealthColumnCoverage(health, column) {
  const coverage = debugSystemHealthCoverage(health);
  const value = column.coverage === 'retained'
    ? coverage.retained_counters
    : (column.coverage === 'lifecycle' ? coverage.lifecycle : coverage.counters);
  return String(value || 'unavailable');
}

function debugSystemHealthScopeLabel(health = {}) {
  const scope = String(debugSystemHealthCoverage(health).counter_scope || '');
  if (!scope) return '';
  return DEBUG_SYSTEM_HEALTH_SCOPE_LABELS[scope] || scope;
}

// The denominator sentence, and its ONE owner. It is a property of the AGGREGATE, not of any one
// service: every row shares the same `web_process` scope, so rendering it per row printed the same
// paragraph six times and rendering it per column printed "this web process" in three headers --
// where, being `white-space: nowrap`, it also pinned three numeric columns to 121-127px that could
// not shrink. It is now stated once, beneath the table, by this function.
function debugSystemHealthScopeSentence(health = {}) {
  const scope = String(debugSystemHealthCoverage(health).counter_scope || '');
  if (!scope) return '';
  return `Requests, errors and response times count only what ${debugSystemHealthScopeLabel(health)} issued (scope: ${scope}) — not everything this service has ever served.`;
}

// Every sentence that qualifies the numbers in THIS row, so a partial count can never be read as a
// complete one. The scope sentence is deliberately absent: it is identical for every row and is
// stated once by `debugSystemHealthScopeSentence` in the table caption.
function debugSystemHealthCoverageNotes(health = {}) {
  const coverage = debugSystemHealthCoverage(health);
  const notes = [];
  if (String(coverage.counters || '') === 'partial') {
    notes.push(`Requests, errors and response times are PARTIAL: ${debugSystemHealthReasonListText(coverage.counter_reasons) || 'no reason was published'}.`);
  }
  if (String(coverage.lifecycle || '') === 'partial') {
    notes.push(`Restart classification is PARTIAL: ${debugSystemHealthReasonListText(coverage.lifecycle_reasons) || 'no reason was published'}.`);
  }
  const retained = String(coverage.retained_counters || '');
  if (retained === 'partial') {
    notes.push(`Retained counter totals (observations) are PARTIAL: ${debugSystemHealthReasonListText(coverage.retained_counter_reasons) || 'no reason was published'}.`);
  } else if (retained === 'unavailable') {
    notes.push(`Retained totals are unavailable: ${debugSystemHealthReasonText(health.unavailable_reason_code || 'observer_unattached')}.`);
  }
  return notes;
}

function debugSystemHealthObservedText(health = {}) {
  if (health.observed !== true) {
    return `Not observed — ${debugSystemHealthReasonText(health.unavailable_reason_code || 'observer_unattached')}.`;
  }
  const state = String(health.state || '') || t('common.notAvailable');
  const ageSeconds = Number(health.state_age_seconds);
  const held = Number.isFinite(ageSeconds) && health.state_age_seconds != null
    ? ` for ${debugGraphUptimeText(ageSeconds)}`
    : ' (the observer has not published how long)';
  const reason = String(health.reason_code || '');
  const recovery = String(health.recovery_outcome || '');
  const since = Number(health.since_revision) > 0 ? ` since revision #${String(health.since_revision)}` : '';
  const detail = [reason && reason !== 'none' ? `reason ${reason}` : '', recovery && recovery !== 'none' ? `recovery ${recovery}` : '']
    .filter(Boolean)
    .join(', ');
  return `Observed state: ${state}${held}${since}${detail ? ` — ${detail}` : ''}.`;
}

// The published health fields the five columns have no room for. They go through the SAME metric
// envelope, so an unobserved sample count still reads as its reason and never as 0.
function debugSystemHealthDetailText(health = {}) {
  const metrics = health.metrics && typeof health.metrics === 'object' ? health.metrics : {};
  const parts = [
    `observer samples: ${debugSystemMetricText(metrics.observations, 'observations')}`,
    `process starts: ${debugSystemMetricText(metrics.process_start_count, 'process_start_count')}`,
    `demand starts: ${debugSystemMetricText(metrics.demand_start_count, 'demand_start_count')}`,
    `restarts without a recorded graceful shutdown: ${debugSystemMetricText(metrics.unexpected_restart_count, 'unexpected_restart_count')}`,
    `completed requests: ${debugSystemMetricText(metrics.completed_count, 'completed_count')}`,
  ];
  // A pid and a revision are identifiers, not quantities: `4,242` is not a pid anyone can grep for.
  if (health.observed === true && Number(health.pid) > 0) {
    parts.push(`peer pid ${String(health.pid)} (epoch ${String(health.process_epoch || '') || t('common.notAvailable')})`);
  }
  return `${parts.join(' · ')}.`;
}

// Errors are only actionable with their reasons. This is the web process's own ledger breakdown,
// under the same `web_process` denominator as the Errors column beside it.
function debugSystemHealthErrorsByReasonText(health = {}) {
  const errors = health.errors_by_reason && typeof health.errors_by_reason === 'object' ? health.errors_by_reason : {};
  const entries = Object.entries(errors).filter(([, count]) => Number(count) > 0);
  if (!entries.length) return '';
  return `Errors by reason: ${entries.map(([reason, count]) => `${reason} ${debugSystemNumber(count)}`).join(', ')}.`;
}

// `transitions_truncated` means older rows EXIST. Saying "16 changes" when 42 happened is the same
// lie as a partial count rendered as complete, so the count and the window are always stated apart.
function debugSystemHealthTransitionsHtml(health = {}, nowSeconds) {
  const transitions = Array.isArray(health.transitions) ? health.transitions : [];
  const total = Number(health.transitions_total);
  const totalText = Number.isFinite(total) ? debugSystemNumber(total) : String(transitions.length);
  if (!transitions.length) {
    if (health.observed !== true) return '';
    return `<p data-subsystem-transitions data-transitions-truncated="false">No state change has been recorded for this service yet.</p>`;
  }
  const truncated = health.transitions_truncated === true;
  // "at least N" when the count is a floor. A history retained before the lifetime counter existed
  // can only yield a lower bound, and printing it as an exact total would restate the defect the
  // counter was added to remove.
  const countText = health.transitions_total_exact === false ? `at least ${totalText}` : totalText;
  const header = truncated
    ? `${countText} state changes recorded — showing the latest ${debugSystemNumber(transitions.length)}; older rows exist and are not shown here.`
    : `${countText} state changes recorded — all of them are shown.`;
  const rows = transitions
    .slice()
    .reverse()
    .map(row => {
      const wallTime = Number(row?.wall_time);
      const when = Number.isFinite(wallTime) && wallTime > 0 ? relativeTimeFormat(Math.max(0, nowSeconds - wallTime)) : 'time not retained';
      const reason = String(row?.reason_code || '');
      const recovery = String(row?.recovery_outcome || '');
      const detail = [reason && reason !== 'none' ? reason : '', recovery && recovery !== 'none' ? `recovery ${recovery}` : ''].filter(Boolean).join(', ');
      return `<li>rev #${esc(String(row?.revision ?? '?'))} · ${esc(when)} · ${esc(String(row?.previous_state || '?'))} → ${esc(String(row?.new_state || '?'))}${detail ? ` (${esc(detail)})` : ''}</li>`;
    })
    .join('');
  return `<p data-subsystem-transitions data-transitions-truncated="${truncated}">${esc(header)}</p><ol class="js-debug-system-health-transitions">${rows}</ol>`;
}

// ---------------------------------------------------------------------------------------------
// THE DAEMONS ROSTER
//
// One adapter (`debugSystemRosterRows`) turns the ONE `/api/system-status` payload into stable
// top-level and child rows, and one renderer (`debugSystemRosterHtml`) draws them. Deliberately
// absent, because each would be a second copy of something that already has an owner:
//   * no service inventory -- the ids and their order come from `local_services.inventory`, owned
//     by the Go system-status publisher;
//   * no label map -- the display names come from the backend row's `label`
//     in the same response;
//   * no status classifier -- the paint comes from `debugSystemStateTone` and the word from
//     `debugSystemRosterStateLabel`;
//   * no metric formatter -- every cell goes through `debugSystemMetricText`.
// Row order never depends on health, so repeated scanning always finds a service in the same place.
// ---------------------------------------------------------------------------------------------

const DEBUG_SYSTEM_ROSTER_WEB_ID = 'web';
const DEBUG_SYSTEM_ROSTER_TMUX_WATCHER_ID = 'tmux-signal-watcher';
// The row that stands for the whole local-services block when the panel cannot read the payload
// well enough to know which services exist, and the count of rows that are always present.
const DEBUG_SYSTEM_ROSTER_LOCAL_SERVICES_ID = 'local-services';
// Every metric column a row can carry, in one list, so a row whose metrics are absent by
// STRUCTURE spells that absence once instead of repeating the column names per row.
const DEBUG_SYSTEM_ROSTER_METRIC_KEYS = Object.freeze([
  'cpu_now_percent', 'rss_bytes', 'uptime_seconds', 'process_start_count',
  'unexpected_restart_count', 'demand_start_count',
  'request_count', 'error_count', 'latency_average_ms', 'latency_max_ms',
]);
const debugSystemRosterAbsentMetrics = reasonCode =>
  Object.fromEntries(DEBUG_SYSTEM_ROSTER_METRIC_KEYS.map(key => [key, debugSystemAbsentMetric(reasonCode)]));
// The tmux control-client states this panel knows, plus the explicit unsupported state used when a
// backend does not publish this in-process subsystem. `never-started` is only an issue when
// something actually demanded the watcher; undemanded is idle-by-design and must stay gray and
// non-alerting.
const DEBUG_SYSTEM_TMUX_WATCHER_STATES = new Set(['never-started', 'attaching', 'no-sessions', 'attached', 'exited', 'unsupported']);
const DEBUG_SYSTEM_ROSTER_STATE_LABEL_KEYS = Object.freeze({
  running: 'debug.system.roster.state.ready',
  idle: 'state.idle',
  issue: 'debug.system.localServices.state.issue',
  unknown: 'debug.cost.unknown',
  degraded: 'debug.system.localServices.state.issue',
  backoff: 'debug.system.localServices.state.issue',
  down: 'debug.system.roster.state.unavailable',
  upgrade_required: 'debug.system.localServices.state.issue',
  unavailable: 'debug.system.roster.state.unavailable',
  attached: 'debug.system.roster.state.attached',
  attaching: 'debug.system.roster.state.attaching',
  'no-sessions': 'debug.system.roster.state.noSessions',
  'never-started': 'debug.system.roster.state.neverStarted',
  exited: 'debug.system.roster.state.exited',
  unsupported: 'debug.system.roster.state.unsupported',
  schema_unsupported: 'debug.system.roster.state.unsupported',
});

function debugSystemRosterStateLabel(state) {
  const key = DEBUG_SYSTEM_ROSTER_STATE_LABEL_KEYS[String(state || '')];
  if (key) return t(key);
  return String(state || '') || t('common.notAvailable');
}

// Status is never carried by colour alone: the dot glyph differs by tone, the state WORD is always
// rendered beside it, and `data-subsystem-state` carries the machine-readable state. A row may
// override the tone when the STATE alone does not decide it (an undemanded watcher that never
// started is idle; a demanded one in the same state is an outage) -- the state word and the
// attribute still report the published state either way.
function debugSystemRosterStatusHtml(state, toneOverride = '') {
  const tone = toneOverride || debugSystemStateTone(state);
  const glyph = tone === 'muted' ? '○' : '●';
  return `<span class="js-debug-roster-status js-debug-system-state js-debug-system-state--${esc(tone)}" data-subsystem-tone="${esc(tone)}">`
    + `<span class="js-debug-roster-dot" aria-hidden="true">${glyph}</span>`
    + `<span data-subsystem-state-label>${esc(debugSystemRosterStateLabel(state))}</span></span>`;
}

// Every value on a roster row, in one shape, whatever produced it. `metrics` is always a full set
// of typed envelopes -- a producer that has no series for a column supplies a STRUCTURAL absence
// with its reason code rather than letting the cell fall back to a bare zero.
function debugSystemRosterWebRow(payload = {}, port = '') {
  const server = payload.server && typeof payload.server === 'object' ? payload.server : {};
  const absent = debugSystemAbsentMetric('web_process_not_observed');
  return {
    id: DEBUG_SYSTEM_ROSTER_WEB_ID,
    kind: 'web',
    parentId: '',
    label: t('debug.system.roster.web'),
    qualifier: port ? `:${port}` : '',
    state: payload.ok === false ? 'issue' : 'running',
    reason: payload.ok === false ? String(jsDebugSystemState.error || '') : '',
    metrics: {
      // The web process is the resource owner for the Go monolith. The nested
      // YO!stats row is an in-process label and is made structural-only below,
      // so CPU/RSS appear on the row users identify as YOmux web without
      // counting the same PID twice in the summary.
      cpu_now_percent: server.cpu_percent || absent,
      rss_bytes: server.rss_bytes || absent,
      uptime_seconds: server.uptime_seconds,
      // The backend-health observer runs IN this web process and observes the six local services;
      // it has never observed this process, so these four have no series at all. Rendering them as
      // 0 starts / 0 restarts / 0 requests / 0 errors / 0 ms would be fabricated measurements.
      process_start_count: absent,
      unexpected_restart_count: absent,
      demand_start_count: absent,
      request_count: absent,
      error_count: absent,
      latency_average_ms: absent,
      latency_max_ms: absent,
    },
    health: {},
  };
}

function debugSystemRosterTmuxWatcherRow(payload = {}) {
  const watcher = payload.tmux_signal_watcher && typeof payload.tmux_signal_watcher === 'object' ? payload.tmux_signal_watcher : null;
  const state = debugSystemTmuxSignalWatcherState(watcher);
  return {
    id: DEBUG_SYSTEM_ROSTER_TMUX_WATCHER_ID,
    kind: 'child',
    parentId: DEBUG_SYSTEM_ROSTER_WEB_ID,
    label: t('debug.system.roster.tmuxSignalWatcher'),
    qualifier: '',
    state,
    // Undemanded and never started is idle by design, not an outage; demanded and never started is
    // the outage. The one issue predicate decides the paint here and the compact alert above, and
    // `data-subsystem-state` keeps saying which typed state was published, or that this backend
    // does not publish the watcher at all.
    tone: debugSystemTmuxSignalWatcherIsIssue(watcher) ? 'bad' : (state === 'attaching' ? 'warn' : (state === 'attached' ? 'good' : 'muted')),
    reason: String(watcher?.reason || DEBUG_SYSTEM_TMUX_WATCHER_DEFAULT_REASONS[state] || ''),
    metrics: debugSystemRosterAbsentMetrics('subsystem_not_observed'),
    health: {},
  };
}

// The ONE row a payload this panel cannot render produces. Not a per-service row and not a
// variant of one: a schema mismatch means the panel does not know which services exist, so
// iterating `inventory`, reading `services`, or interpreting any field out of that payload would
// all be the same unearned confidence in different clothes. One row, one typed state, no payload.
function debugSystemRosterUnsupportedSchemaRow() {
  return {
    id: DEBUG_SYSTEM_ROSTER_LOCAL_SERVICES_ID,
    kind: 'service',
    parentId: '',
    label: t('debug.system.localServices.title'),
    // No daemon id to put beside the name: this row stands for the whole block.
    qualifier: '',
    state: 'schema_unsupported',
    reason: debugSystemHealthReasonText('schema_unsupported'),
    pid: 0,
    metrics: debugSystemRosterAbsentMetrics('schema_unsupported'),
    health: {},
    service: {},
  };
}

function debugSystemRosterServiceRow(service = {}, {structuralResourceMetrics = false} = {}) {
  const id = String(service?.id || service?.service || '');
  const metrics = service?.metrics && typeof service.metrics === 'object' ? service.metrics : {};
  const health = service?.health && typeof service.health === 'object' ? service.health : {};
  const healthMetrics = health.metrics && typeof health.metrics === 'object' ? health.metrics : {};
  // No schema guard here. This adapter is reached only for a schema this panel renders, because
  // an unsupported one never gets as far as a per-service row -- see `debugSystemRosterRows`.
  // Guarding field by field made the rule graded rather than absolute: it left the row trusting
  // the unknown payload's `id`, `label` and shape while refusing its numbers, which is a
  // half-trust that has to be re-decided every time a field is added.
  const structuralAbsent = debugSystemAbsentMetric('resource_metrics_owned_by_parent_web');
  return {
    id,
    kind: 'service',
    parentId: String(service?.parent_id || service?.parentId || ''),
    label: debugDisplayProductLabel(service?.label || id),
    qualifier: debugDisplayProductLabel(id),
    state: String(service?.state || 'unavailable'),
    reason: String(service?.reason || ''),
    pid: Number(service?.pid || 0),
    metrics: {
      cpu_now_percent: structuralResourceMetrics ? structuralAbsent : metrics.cpu_now_percent,
      rss_bytes: structuralResourceMetrics ? structuralAbsent : metrics.rss_bytes,
      uptime_seconds: metrics.uptime_seconds,
      process_start_count: healthMetrics.process_start_count,
      unexpected_restart_count: healthMetrics.unexpected_restart_count,
      demand_start_count: healthMetrics.demand_start_count,
      request_count: healthMetrics.request_count,
      error_count: healthMetrics.error_count,
      latency_average_ms: healthMetrics.latency_average_ms,
      latency_max_ms: healthMetrics.latency_max_ms,
    },
    health,
    service,
  };
}

// The roster reduced to the shape the ONE topbar aggregate accepts. It runs over the SAME row array
// `debugSystemRosterHtml` renders and reuses `debugSystemStateTone`, so "this row is green" and "the
// triangle is green" are one decision made once, not two reductions of one payload that drift.
//
// Two rows here are invisible to the observer entirely -- the web process itself and its nested tmux
// signal watcher -- which is exactly why the roster, not the pushed event, is the richer input when
// the panel is open. `Tmux signal watcher - Attaching` is a `warn` row, so it correctly holds the
// triangle amber until the control client reports `Attached`, without being mistaken for a daemon.
function debugSystemRosterHealthRows(payload = {}) {
  return debugSystemRosterRows(payload).map(row => ({
    id: String(row.id || ''),
    label: debugDisplayProductLabel(row.label || row.id || ''),
    severity: backendHealthToneSeverity[row.tone || debugSystemStateTone(row.state)] || 'down',
    reasonCode: String(row.service?.reason_code || row.reasonCode || ''),
  }));
}

// Feed the ONE aggregate from a freshly fetched `/api/system-status`. Ordered by the retained
// health document's own epoch and revision (`local_service_projection.RetainedHealth.payload`), so a
// slow poll that lands after a newer pushed `backend_health_changed` is rejected as stale rather
// than rewinding the topbar to what the server thought two revisions ago.
function publishDebugSystemRosterHealth(payload = {}) {
  if (typeof applyBackendHealthRosterState !== 'function') return false;
  if (!payload || typeof payload !== 'object') return false;
  if (!debugSystemLocalServicesSchemaSupported(payload)) {
    // The renderer intentionally refuses every unknown-schema field and displays one typed yellow
    // row. Feed only that safe row to the roster-only aggregate so the triangle matches it without
    // trusting the unsupported payload's epoch, inventory, or services.
    return applyBackendHealthRosterOnlyState(
      debugSystemRosterHealthRows(payload).filter(row => row.id === DEBUG_SYSTEM_ROSTER_LOCAL_SERVICES_ID),
    );
  }
  const localServices = debugSystemRenderableLocalServices(payload);
  const health = localServices.health;
  // No retained document means the observer is unattached: it has reported nothing, and the
  // aggregate must keep saying so rather than inventing a colour from rows nobody observed.
  if (!health || typeof health !== 'object' || health.available !== true) return false;
  return applyBackendHealthRosterState({
    epoch: health.observer_epoch,
    revision: health.revision,
    rows: debugSystemRosterHealthRows(payload),
    // The observer's own inventory, so the split between "a pushed revision can supersede this" and
    // "only another roster read can" is read off the payload rather than hardcoded here.
    observedIds: Array.isArray(localServices.inventory) ? localServices.inventory.map(String) : [],
  });
}

// The ONE adapter. Top-level rows in the inventory's declared order, with the web process first and
// its owned in-process subsystem nested beneath it.
function debugSystemRosterRows(payload = {}) {
  // Empty for a schema this panel cannot render, so `inventory`, `services` and the web row's port
  // qualifier are all absent by construction rather than by a branch further down.
  const localServices = debugSystemRenderableLocalServices(payload);
  const inventory = Array.isArray(localServices.inventory) ? localServices.inventory.map(String) : [];
  const services = Array.isArray(localServices.services) ? localServices.services : [];
  const servicesById = new Map(services.map(service => [String(service?.id || service?.service || ''), service]));
  const port = String(localServices.health?.port || '');
  const rows = [debugSystemRosterWebRow(payload, port), debugSystemRosterTmuxWatcherRow(payload)];
  // A version this panel does not render means it does not know which services exist, so it lists
  // none of them and says so once. The web process and its in-process subsystem stay, because
  // neither is described by `local_services` at all.
  if (!debugSystemLocalServicesSchemaSupported(payload)) {
    rows.push(debugSystemRosterUnsupportedSchemaRow());
    return rows;
  }
  for (const id of inventory) {
    // A service in the inventory with no row is a MISSING row, not an absent service: it renders
    // unavailable with a reason rather than silently disappearing from the roster.
    const service = servicesById.get(id) || {
      id,
      label: id,
      state: 'unavailable',
      reason: 'Service status is missing',
      metrics: {},
    };
    const serverPid = Number(payload.server?.pid || 0);
    const structuralResourceMetrics = String(service?.parent_id || service?.parentId || '') === DEBUG_SYSTEM_ROSTER_WEB_ID
      && serverPid > 0 && Number(service?.pid || 0) === serverPid;
    rows.push(debugSystemRosterServiceRow(service, {structuralResourceMetrics}));
  }
  return rows;
}

// What the whole roster adds up to -- EVERY number in the strip, over ONE population, from the one
// array of rows the table itself renders.
//
// The counts used to come from these rows while CPU and memory came from `local_services.totals`,
// which the backend computes over the six local services only: `LocalServicesCollector.collect`
// raises if anything outside `LOCAL_SERVICE_INVENTORY` appears, so the web process cannot be in it
// and that total is child-only by contract. The strip therefore put "8 ready" next to a CPU figure
// that excluded one of the eight. Summing here, over the rendered rows, makes the two structurally
// incapable of disagreeing -- there is no second population to keep in step.
//
// `cpuMeasured`/`rssMeasured` count how many rows actually published a value, because a sum over
// zero measurements is an ABSENCE, not `0%`.
//
// The state counts run over EVERY row the table draws, including the nested child. They used to
// skip `kind === 'child'`, so the strip said "7" while eight rows rendered and a red tmux-watcher
// row was absent from the `issues` count that is supposed to be why a reader opens this view. The
// filter is gone: `population` is `rows.length`, the same array `debugSystemRosterHtml` renders,
// so the count and the render cannot answer "how many rows are there" differently.
//
// `resourcePopulation` answers a DIFFERENT question -- how many of those rows own a process whose
// CPU and memory can be summed at all. A row with a `parentId` runs INSIDE its parent, so its
// resources are already inside the parent's figure; counting it as an unmeasured row would flag
// every complete total as partial forever. It is counted in this same pass, off the same array,
// off the `parentId` the renderer already uses to nest the row.
function debugSystemRosterSummary(rows = []) {
  const counts = {
    ready: 0, idle: 0, issues: 0,
    population: rows.length, resourcePopulation: 0,
    cpuPercent: 0, rssBytes: 0, cpuMeasured: 0, rssMeasured: 0,
  };
  const measuredResource = row => (
    row?.metrics?.cpu_now_percent?.state === 'measured'
    || row?.metrics?.rss_bytes?.state === 'measured'
  );
  const resourceOwner = row => {
    if (!row?.parentId) {
      return row?.metrics?.cpu_now_percent?.reason_code !== 'resource_metrics_owned_by_parent_web';
    }
    const parent = rows.find(candidate => String(candidate?.id || '') === String(row.parentId));
    // A nested row is an independent resource owner only when its parent has no
    // measured process metrics. This handles the Go monolith (the child owns the
    // one process) while preserving Python's parent-owned web process accounting.
    // The tmux watcher is an in-process subsystem and has no process of its own;
    // a nested service row is still an owner even when its sample is unavailable.
    return !resourceOwner(parent) && (row?.kind === 'service' || measuredResource(row));
  };
  for (const row of rows) {
    const ownsResources = resourceOwner(row);
    if (ownsResources) counts.resourcePopulation += 1;
    const tone = row.tone || debugSystemStateTone(row.state);
    if (tone === 'good') counts.ready += 1;
    else if (tone === 'muted') counts.idle += 1;
    else counts.issues += 1;
    // A nested service runs inside its parent process. Its CPU/RSS are already represented by
    // that parent row, so including the child here would double-count one process in the summary
    // even though the Daemons chart correctly exposes one owned process series.
    if (!ownsResources || !measuredResource(row)) continue;
    const cpu = row.metrics?.cpu_now_percent;
    if (cpu?.state === 'measured') {
      counts.cpuPercent += Number(cpu.value) || 0;
      counts.cpuMeasured += 1;
    }
    const rss = row.metrics?.rss_bytes;
    if (rss?.state === 'measured') {
      counts.rssBytes += Number(rss.value) || 0;
      counts.rssMeasured += 1;
    }
  }
  return counts;
}

// ONE owner for "this number covers less than it looks like", rendered by both the roster's metric
// cells and the summary strip. It used to be the literal word `partial` written out twice, verbatim,
// in two renderers.
//
// It is a FOOTNOTE to the number, so it renders as one: a real `<sup>` marker directly after the
// value (`826MB*`), not a word beside it that reads as a second value in a dense row. The panel had
// no footnote-marker convention before this, so `*` becomes it -- every partial-coverage mark in
// this panel uses this function, not a second glyph.
//
// A bare `*` is meaningless to a screen reader, so the glyph is hidden from the accessibility tree
// and the word rides in the panel's existing `a11y-only` span: a sighted reader gets the marker, a
// screen reader still hears "partial". The full sentence stays where it already was -- the cell's
// own `title` and the row's disclosure -- and every machine-readable attribute stays on the caller's
// element, not on this marker.
const DEBUG_SYSTEM_COVERAGE_FLAG_MARKER = '*';
function debugSystemCoverageFlagHtml() {
  return `<sup class="js-debug-system-coverage-flag" data-coverage-flag><span aria-hidden="true">${DEBUG_SYSTEM_COVERAGE_FLAG_MARKER}</span><span class="a11y-only">${esc(t('debug.system.roster.coverage.partial'))}</span></sup>`;
}

// One cell. `parts` renders two typed envelopes side by side; both still go through the one metric
// text renderer and both still carry their own state and coverage, so an untimed average and a
// measured maximum cannot be collapsed into one number.
function debugSystemRosterMetricCellHtml(row, column) {
  const health = row.health && typeof row.health === 'object' ? row.health : {};
  const keys = column.parts || [column.key];
  const coverageState = column.coverage ? debugSystemHealthColumnCoverage(health, column) : '';
  const rendered = keys.map(key => {
    const metric = row.metrics?.[key];
    const attribute = DEBUG_SYSTEM_PROCESS_METRIC_KEYS.has(key) ? 'data-subsystem-metric' : 'data-subsystem-health-metric';
    const measured = metric?.state === 'measured';
    // A partial count is flagged in the cell itself; the reason sits in the row's own disclosure.
    const flag = measured && coverageState === 'partial' ? debugSystemCoverageFlagHtml() : '';
    const coverageAttr = column.coverage ? ` data-metric-coverage="${esc(coverageState)}"` : '';
    // An unmeasured value is an em dash in the ROW and its full sentence in the row's disclosure.
    // Printing the whole reason in the cell is what made the old table wider than its scroller; the
    // rule that matters is unchanged -- it is never `0`, never blank and never green -- and the
    // reason is carried in three readable places: the cell's title, the cell's reason code, and
    // the metric list inside the disclosure.
    const reason = measured ? '' : debugSystemMetricText(metric, key);
    const explain = measured ? '' : ` title="${esc(reason)}" data-metric-reason="${esc(metric?.reason_code || '')}"`;
    return `<span ${attribute}="${esc(key)}" data-metric-state="${esc(metric?.state || 'unavailable')}"${coverageAttr}${explain}>${measured ? esc(debugSystemMetricText(metric, key)) : '—'}${flag}</span>`;
  });
  const body = rendered.join('<span class="js-debug-roster-sep" aria-hidden="true"> / </span>');
  // The column's own name, inside the cell, from the SAME `column.labelKey` the header uses -- one
  // label string, two positions. It is shown if and only if the header row is hidden, which is the
  // contract `.js-debug-roster-dropped` already has with the columns it copies. Below 36rem the row
  // stacks into two lines and a header can no longer label anything above it, and `12.5ms / 340ms`
  // with no name beside it is not a readable row.
  const label = `<span class="js-debug-roster-celllabel">${esc(t(column.labelKey))}</span>`;
  return `<td role="cell" class="js-debug-roster-cell js-debug-roster-cell--${esc(column.priority)}" data-subsystem-column="${esc(column.key)}">${label}${body}</td>`;
}

// The explicit ARIA roles below are load-bearing, not decoration: below 36rem the roster's boxes
// become `display: block` so the row can lay out as two readable lines, and a `display: block`
// table loses its implicit table/row/cell semantics in every engine. The roles restate exactly what
// the native elements already mean at every other width, so the structure a screen reader hears is
// the same one at 390px as at 1920px.
function debugSystemRosterHeaderHtml() {
  const columns = DEBUG_SYSTEM_ROSTER_COLUMNS.map(column => {
    const healthColumn = column.coverage ? ` data-subsystem-health-column="${esc(column.parts ? column.parts[0] : column.key)}"` : '';
    return `<th role="columnheader" scope="col" class="js-debug-roster-cell js-debug-roster-cell--${esc(column.priority)}" data-subsystem-column="${esc(column.key)}"${healthColumn}>${esc(t(column.labelKey))}</th>`;
  }).join('');
  return `<thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col" class="js-debug-roster-service">${esc(t('debug.system.roster.column.service'))}</th>`
    + `<th role="columnheader" scope="col" class="js-debug-roster-statushead">${esc(t('debug.system.localServices.field.status'))}</th>${columns}</tr></thead>`;
}

function debugSystemRosterRowHtml(row, {expanded, columnCount, payload, nowSeconds}) {
  const detailId = `js-debug-roster-detail-${row.id}`;
  const rowClass = `js-debug-roster-row js-debug-roster-row--${row.kind}`;
  const name = row.qualifier ? `${row.label} · ${row.qualifier}` : row.label;
  const toggleLabel = t(expanded ? 'debug.system.roster.collapse' : 'debug.system.roster.expand', {service: name});
  const cells = DEBUG_SYSTEM_ROSTER_COLUMNS.map(column => debugSystemRosterMetricCellHtml(row, column)).join('');
  const head = `<tr role="row" class="${rowClass}" data-subsystem-row data-subsystem-id="${esc(row.id)}" data-subsystem-kind="${esc(row.kind)}" data-subsystem-state="${esc(row.state)}"${row.parentId ? ` data-subsystem-parent="${esc(row.parentId)}"` : ''}>
    <th role="rowheader" scope="row" class="js-debug-roster-service">
      <button type="button" class="js-debug-roster-toggle" data-js-debug-roster-toggle="${esc(row.id)}" data-js-debug-system-focus-key="roster-toggle:${esc(row.id)}" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="${esc(detailId)}" aria-label="${esc(toggleLabel)}">
        <span class="js-debug-roster-chevron" aria-hidden="true">${expanded ? '▾' : '▸'}</span>
        <span class="js-debug-system-service-name">${esc(row.label)}</span>${row.qualifier ? `<span class="js-debug-roster-qualifier">${esc(row.qualifier)}</span>` : ''}
      </button>
    </th>
    <td role="cell" class="js-debug-roster-statuscell" data-subsystem-value>${debugSystemRosterStatusHtml(row.state, row.tone)}<span class="js-debug-roster-reason" data-subsystem-reason${row.reason ? '' : ' hidden'}>${esc(row.reason)}</span></td>
    ${cells}
  </tr>`;
  // Lazy CONTENT, stable TARGET. The transition list, the coverage notes, the sampler families and
  // the cache dictionaries are BUILT only for an expanded row -- rendering them for eight rows and
  // hiding them with CSS is the default-DOM weight this redesign exists to remove. The empty
  // container still exists, because `aria-controls` must resolve to a real element for the state
  // the button reports to mean anything.
  return `${head}<tr role="row" class="js-debug-roster-detailrow" data-subsystem-detail-row data-subsystem-id="${esc(row.id)}" data-subsystem-detail-built="${expanded ? 'true' : 'false'}"${expanded ? '' : ' hidden'}>
    <td role="cell" colspan="${columnCount}" id="${esc(detailId)}">${expanded ? debugSystemRosterDetailHtml(row, payload, nowSeconds) : ''}</td>
  </tr>`;
}

// The roster. `expanded` is passed in rather than read from module state so the render is a pure
// function of the payload plus the disclosure set, which is what makes it testable off-browser.
function debugSystemRosterHtml(payload = {}, {nowSeconds = Date.now() / 1000, expanded = new Set()} = {}) {
  const rows = debugSystemRosterRows(payload);
  const columnCount = 2 + DEBUG_SYSTEM_ROSTER_COLUMNS.length;
  // The denominator, once. Every row publishes the same counter scope, so this is a fact about the
  // table and it is stated beneath it -- not repeated in three column headers and in every expanded
  // row, which is how the same sentence used to appear nine times in one view.
  const sentences = [...new Set(rows.map(row => debugSystemHealthScopeSentence(row.health)).filter(Boolean))];
  // A sibling paragraph rather than a `<caption>`: a caption participates in the table's own
  // min-content width, so a 120-character sentence would become the new reason the roster cannot
  // narrow -- trading three over-wide columns for one over-wide table.
  const caption = sentences.length === 1
    ? `<p class="js-debug-system-column-scope" data-subsystem-scope-caption>${esc(sentences[0])}</p>`
    : '';
  const body = rows.map(row => debugSystemRosterRowHtml(row, {
    expanded: expanded.has(row.id),
    columnCount,
    payload,
    nowSeconds,
  })).join('');
  return `<div class="js-debug-system-table-wrap js-debug-roster-wrap"><table role="table" class="js-debug-system-table js-debug-roster-table" data-js-debug-roster>
    ${debugSystemRosterHeaderHtml()}
    <tbody role="rowgroup">${body}</tbody>
  </table></div>${caption}`;
}

// The values the responsive layout may have DROPPED -- and only those. Service, Status, Latency and
// Uptime are `priority: primary` and survive every width, so listing them here restated, directly
// underneath, seven columns the reader could already see: that was ~40 lines of disclosure of which
// the top third was duplication.
//
// The secondary columns stay in the markup because "a narrow window must never be the reason a
// number is unreachable" is the load-bearing rule -- but they are only DISPLAYED by the same
// container query that hides them from the row (`.js-debug-roster-dropped`), so at a width where
// the column is visible its copy is not. One source of truth for which columns can drop:
// DEBUG_SYSTEM_ROSTER_COLUMNS' own `priority`, the same field the CSS class comes from.
function debugSystemRosterMetricListHtml(row) {
  const entries = [];
  for (const column of DEBUG_SYSTEM_ROSTER_COLUMNS) {
    if (column.priority !== 'secondary') continue;
    const keys = column.parts || [column.key];
    entries.push([t(column.labelKey), keys.map(key => debugSystemMetricText(row.metrics?.[key], key)).join(' / ')]);
  }
  if (!entries.length) return '';
  return `<div class="js-debug-roster-dropped" data-subsystem-dropped-metrics>${debugSystemRowsHtml(entries)}</div>`;
}

function debugSystemRosterDetailHtml(row, payload = {}, nowSeconds = Date.now() / 1000) {
  const sections = [debugSystemRosterMetricListHtml(row)];
  if (row.kind === 'web') sections.push(debugSystemWebProcessDetailHtml(payload));
  else if (row.kind === 'child') sections.push(debugSystemTmuxSignalWatcherDetailHtml(payload.tmux_signal_watcher));
  else sections.push(debugSystemServiceDetailHtml(row, payload, nowSeconds));
  return `<div class="js-debug-roster-detail">${sections.filter(Boolean).join('')}</div>`;
}

// The retained observation, spelled out, for one service row. This is the block that used to be
// rendered under EVERY service whether or not anyone asked for it.
function debugSystemServiceHealthDetailHtml(health = {}, nowSeconds = Date.now() / 1000) {
  const notes = debugSystemHealthCoverageNotes(health);
  const errorsByReason = debugSystemHealthErrorsByReasonText(health);
  return `<div class="js-debug-system-health-row" data-subsystem-health-row data-subsystem-observed="${health.observed === true}">
    <p data-subsystem-health-state>${esc(debugSystemHealthObservedText(health))}</p>
    <p data-subsystem-health-detail>${esc(debugSystemHealthDetailText(health))}</p>
    ${errorsByReason ? `<p data-subsystem-errors-by-reason>${esc(errorsByReason)}</p>` : ''}
    ${notes.length ? `<ul class="js-debug-system-health-notes">${notes.map(note => `<li data-subsystem-coverage-note>${esc(note)}</li>`).join('')}</ul>` : ''}
    ${debugSystemHealthTransitionsHtml(health, nowSeconds)}
  </div>`;
}

// The schema this panel renders. M8 bumped it to 2 when every row grew a `health` block and the
// payload grew a snapshot-level one; W13 bumped it to 3 when the dead `alert` summary was removed;
// lifecycle accounting bumped it to 4; watchd bridge readiness bumped it to 5. The guard is exact,
// not `>=`: rendering an older payload through the roster
// would print absent health as though it had been measured, which is the defect the version number
// exists to prevent.
//
// It has ONE reader: `debugSystemRosterServiceRow`, which turns a false answer into the typed
// `schema_unsupported` row state. There used to be a second -- a whole retained per-cell table,
// with its own classifier, its own lifecycle state map and its own freshness rules -- rendered as
// a card inside Advanced for exactly this case. Two renderers and two classifiers for one
// condition the roster already covers is the divergent-copies defect; the roster says it in one
// typed state now, and the legacy view is gone.
function debugSystemLocalServicesSchemaSupported(payload = {}) {
  return Number(payload.local_services?.schema_version) === 5;
}

// The ONE reader of `payload.local_services`, and the reason the rule above is absolute rather
// than aspirational. It hands back an EMPTY block for a schema this panel cannot render, so no
// field of an unreadable payload can reach any renderer by any path -- including a path added
// later by someone who never read the version guard.
//
// This exists because the guard used to live inside `debugSystemRosterRows`, one branch DOWN from
// the reads: `inventory`, `services` and `health.port` were all pulled out of the payload above
// it, and the port was handed to the web row before the branch was ever evaluated. An unsupported
// payload therefore still changed the rendered HTML while the tests asserted it was interpreted
// nowhere, and the suite stayed green. A rule written at one call site is not a rule; a rule that
// owns the only read is.
function debugSystemRenderableLocalServices(payload = {}) {
  if (!debugSystemLocalServicesSchemaSupported(payload)) return {};
  return payload.local_services && typeof payload.local_services === 'object' ? payload.local_services : {};
}

function debugSystemRolesHtml(roles = {}) {
  const rows = Object.entries(roles && typeof roles === 'object' ? roles : {});
  if (!rows.length) return `<p class="js-debug-system-empty">${esc(t('common.notAvailable'))}</p>`;
  return `<div class="js-debug-system-table-wrap"><table class="js-debug-system-table">
    <thead><tr><th>Role</th><th>Status</th><th>Refreshes</th><th>Fallbacks</th></tr></thead>
    <tbody>${rows.map(([name, role]) => `<tr>
    <td>${esc(name)}</td><td>${esc(role?.status || 'unavailable')}</td>
      <td>${esc(debugSystemNumber(role?.refresh_requests))}</td><td>${esc(debugSystemNumber(role?.fallback_count))}</td>
    </tr>`).join('')}</tbody>
  </table></div>`;
}

function debugSystemPerformanceTableHtml(rows = [], kind = 'endpoint') {
  if (!Array.isArray(rows) || !rows.length) return `<p class="js-debug-system-empty">${esc(t('common.notAvailable'))}</p>`;
  return `<div class="js-debug-system-table-wrap"><table class="js-debug-system-table">
    <thead><tr><th>${kind === 'endpoint' ? 'Endpoint' : 'Worker'}</th><th>Calls</th><th>Max</th><th>Payload</th></tr></thead>
    <tbody>${rows.map(row => `<tr>
      <td>${esc(kind === 'endpoint' ? row.surface : `${row.role || ''} · ${row.surface || ''}`)}</td>
      <td>${esc(debugSystemNumber(row.count))}</td>
      <td>${esc(debugGraphTerseTimeText(row.compute_ms_max))}</td>
      <td>${esc(debugGraphTerseBytesText(row.payload_bytes_total))}</td>
    </tr>`).join('')}</tbody>
  </table></div>`;
}

function debugSystemRecurringWorkHtml(rows = [], nowSeconds = Date.now() / 1000) {
  if (!Array.isArray(rows) || !rows.length) return `<p class="js-debug-system-empty">${esc(t('common.notAvailable'))}</p>`;
  return `<div class="js-debug-system-table-wrap"><table class="js-debug-system-table js-debug-system-fixed-table" data-js-debug-recurring-work>
    <thead><tr><th>Owner</th><th>Class</th><th>Cadence</th><th>Demand</th><th>Attempt / useful / unchanged / failed</th><th>Last useful</th><th>Next due</th></tr></thead>
    <tbody>${rows.map(row => {
      const cadence = Math.max(0, Number(row?.cadence_seconds) || 0);
      const lastUsefulAt = Math.max(0, Number(row?.last_useful_at) || 0);
      const nextDue = Math.max(0, Number(row?.next_due_in_seconds) || 0);
      return `<tr data-js-debug-recurring-work-owner="${esc(row?.owner || '')}">
        <th scope="row">${esc(row?.owner || t('common.notAvailable'))}</th><td>${esc(row?.class || t('common.notAvailable'))}</td>
        <td>${esc(cadence > 0 ? debugGraphTerseTimeText(cadence * 1000) : '—')}</td><td>${row?.demanded ? 'Yes' : 'No'}</td>
        <td>${esc(`${debugSystemNumber(row?.attempts)} / ${debugSystemNumber(row?.useful)} / ${debugSystemNumber(row?.no_change)} / ${debugSystemNumber(row?.failures)}`)}</td>
        <td>${esc(lastUsefulAt > 0 ? relativeTimeFormat(Math.max(0, nowSeconds - lastUsefulAt)) : '—')}</td>
        <td>${esc(nextDue > 0 ? debugGraphTerseTimeText(nextDue * 1000) : '—')}</td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>`;
}

function debugSystemSamplerFamilyEntries(value) {
  if (Array.isArray(value)) {
    return value.map((family, index) => [String(family?.family || family?.name || index), family || {}]);
  }
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).filter(([, family]) => family && typeof family === 'object');
}

function debugSystemSamplerFamilyNumber(family, ...keys) {
  for (const key of keys) {
    if (family?.[key] == null) continue;
    const value = Number(family[key]);
    if (Number.isFinite(value)) return Math.max(0, value);
  }
  return 0;
}

function debugSystemSamplerFamilySuccessAge(family, nowSeconds) {
  const reportedAge = debugSystemSamplerFamilyNumber(family, 'last_success_age_seconds');
  if (reportedAge > 0) return relativeTimeFormat(reportedAge);
  let succeededAt = debugSystemSamplerFamilyNumber(family, 'last_success_at', 'last_success');
  if (succeededAt > 1e12) succeededAt /= 1000;
  return succeededAt > 0 ? relativeTimeFormat(Math.max(0, nowSeconds - succeededAt)) : '—';
}

function debugSystemGeneratedAge(value, nowSeconds = Date.now() / 1000) {
  const timestamp = Number(value);
  // This field is wall-clock data only. Monotonic counters are small positive
  // numbers too, but subtracting one from Date.now() produces a confident,
  // false multi-year age instead of admitting that no wall-clock time exists.
  if (!Number.isFinite(timestamp) || timestamp < 1_000_000_000) return t('common.notAvailable');
  return relativeTimeFormat(Math.max(0, nowSeconds - timestamp));
}

function debugSystemSamplerFamilySeconds(family, secondsKeys, millisecondsKeys) {
  const seconds = debugSystemSamplerFamilyNumber(family, ...secondsKeys);
  if (seconds > 0) return seconds;
  return debugSystemSamplerFamilyNumber(family, ...millisecondsKeys) / 1000;
}

function debugSystemSamplerHeaderHtml(shortKey, fullKey) {
  const full = t(fullKey);
  return `<th scope="col" title="${esc(full)}" aria-label="${esc(full)}"><span aria-hidden="true">${esc(t(shortKey))}</span></th>`;
}

function debugSystemSamplerFamiliesHtml(value, nowSeconds = Date.now() / 1000) {
  const families = debugSystemSamplerFamilyEntries(value);
  if (!families.length) return '';
  return `<div class="js-debug-system-table-wrap" data-js-debug-sampler-families><table class="js-debug-system-table js-debug-system-fixed-table js-debug-system-sampler-table">
    <thead><tr>${[
      ['debug.system.sampler.header.family.short', 'debug.system.sampler.header.family.short'],
      ['debug.system.sampler.header.cadence.short', 'debug.system.sampler.header.cadence.full'],
      ['debug.system.sampler.header.aliveRun.short', 'debug.system.sampler.header.aliveRun.full'],
      ['debug.system.sampler.header.attSuccFails.short', 'debug.system.sampler.header.attSuccFails.full'],
      ['debug.system.sampler.header.lateMiss.short', 'debug.system.sampler.header.lateMiss.full'],
      ['debug.system.sampler.header.runtime.short', 'debug.system.sampler.header.runtime.full'],
      ['debug.system.sampler.header.lastOk.short', 'debug.system.sampler.header.lastOk.full'],
      ['debug.system.sampler.header.lastFail.short', 'debug.system.localServices.field.lastFailure'],
    ].map(([shortKey, fullKey]) => debugSystemSamplerHeaderHtml(shortKey, fullKey)).join('')}</tr></thead>
    <tbody>${families.map(([name, family]) => {
      const cadence = debugSystemSamplerFamilySeconds(family, ['cadence_seconds', 'interval_seconds'], ['cadence_ms', 'interval_ms']);
      const runtime = debugSystemSamplerFamilySeconds(family, ['last_runtime_seconds', 'runtime_seconds', 'last_runtime'], ['last_runtime_ms', 'runtime_ms']);
      const running = family.running === true || family.in_flight === true;
      const alive = family.alive === true || family.sampler_alive === true || running;
      const attempts = debugSystemSamplerFamilyNumber(family, 'attempts', 'attempt_count');
      const successes = debugSystemSamplerFamilyNumber(family, 'successes', 'success_count');
      const failures = debugSystemSamplerFamilyNumber(family, 'failures', 'failure_count');
      const late = debugSystemSamplerFamilyNumber(family, 'late', 'late_cycles');
      const missed = debugSystemSamplerFamilyNumber(family, 'missed', 'missed_cycles');
      return `<tr data-js-debug-sampler-family="${esc(name)}">
        <th scope="row">${esc(name)}</th><td>${esc(cadence > 0 ? debugGraphTerseTimeText(cadence * 1000) : '—')}</td>
        <td>${alive ? 'Yes' : 'No'} / ${running ? 'Yes' : 'No'}</td>
        <td>${esc(`${debugSystemNumber(attempts)} / ${debugSystemNumber(successes)} / ${debugSystemNumber(failures)}`)}</td>
        <td>${esc(`${debugSystemNumber(late)} / ${debugSystemNumber(missed)}`)}</td>
        <td>${esc(runtime > 0 ? debugGraphTerseTimeText(runtime * 1000) : '—')}</td>
        <td>${esc(debugSystemSamplerFamilySuccessAge(family, nowSeconds))}</td>
        <td>${esc(family.last_failure || '—')}</td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>`;
}

// The YO!stats sampler diagnostics. One owner, rendered in exactly one place: statsd's own row
// disclosure. It used to be a standalone default card two screens above the service it describes.
function debugSystemStatsSamplerBodyHtml(services = [], nowSeconds = Date.now() / 1000) {
  const statsd = (services || []).find(service => String(service?.service || '') === 'statsd') || {};
  const profile = statsd.history_profile && typeof statsd.history_profile === 'object' ? statsd.history_profile : {};
  const requests = Math.max(0, Number(statsd.history_requests) || 0);
  const hits = Math.min(requests, Math.max(0, Number(statsd.history_cache_hits) || 0));
  // A ratio with no denominator and an unassembled query are absences too, so they carry their
  // reason like every other em dash in this block rather than being three bare dashes beside three
  // explained ones.
  const hitRate = requests > 0
    ? {text: `${debugSystemNumber((hits / requests) * 100, 1)}% (${hits}/${requests})`, reason: ''}
    : {text: '—', reason: debugSystemHealthReasonText('history_never_requested')};
  const historyQuery = profile.returned_records == null || profile.source_records == null
    ? {text: '—', reason: debugSystemHealthReasonText('history_not_assembled')}
    : {text: `${debugSystemNumber(profile.returned_records)} returned · ${debugSystemNumber(profile.source_records)} source`, reason: ''};
  const usage = statsd.usage && typeof statsd.usage === 'object' ? statsd.usage : {};
  const usageHealth = usage.health && typeof usage.health === 'object' ? usage.health : {};
  const usageState = ['ok', 'warning', 'idle'].includes(usageHealth.state) ? usageHealth.state : 'idle';
  const usageLabel = usageState === 'warning' ? 'Warning' : (usageState === 'ok' ? 'Healthy' : 'Idle');
  const usageReason = usageHealth.reason || 'no usage health evidence';
  // The last two unmeasured values in this disclosure. They read "—" and "not available" side by
  // side in the same strip before this; both are absences and both now carry their reason.
  const accepted = debugSystemScalar(usageHealth.last_accepted_atom_age_seconds, 'usage_no_accepted_atom', value => debugGraphTerseTimeText(value * 1000));
  const conflicts = debugSystemScalar(usage.quarantined_conflict_count, 'usage_conflicts_not_published');
  const usageHtml = `<div class="js-debug-usage-health js-debug-usage-health--${esc(usageState)}" data-js-debug-usage-health="${esc(usageState)}" ${usageState === 'warning' ? 'role="alert"' : 'role="status"'}>
    <strong>${esc(usageLabel)}:</strong> <span>${esc(usageReason)}</span>
    <span>Last accepted <span${accepted.reason ? ` title="${esc(accepted.reason)}" data-value-reason="${esc(accepted.reason)}"` : ''}>${esc(accepted.text)}</span> · Quarantined conflicts <span${conflicts.reason ? ` title="${esc(conflicts.reason)}" data-value-reason="${esc(conflicts.reason)}"` : ''}>${esc(conflicts.text)}</span></span>
  </div>`;
  // Every unpublished sampler field goes through the ONE unmeasured spelling. Before this, three
  // rows here each lied differently: the deadlines printed "not available / not available" while
  // the rest of the panel printed an em dash with a reason, and `Last cycle` and `Last history
  // latency` used `|| 0` -- rendering a sampler that has never run as a measured `0ms`.
  const lastCycle = debugSystemScalar(statsd.sampler_last_cycle_seconds, 'sampler_cycle_not_timed', value => debugGraphTerseTimeText(value * 1000));
  const late = debugSystemScalar(statsd.sampler_late_cycles, 'sampler_cycles_not_published');
  const missed = debugSystemScalar(statsd.sampler_missed_cycles, 'sampler_cycles_not_published');
  const assemble = debugSystemScalar(profile.assemble_ms, 'history_not_assembled', value => debugGraphTerseTimeText(value));
  const aggregate = debugSystemRowsHtml([
    ['Status', statsd.sampler_alive === true ? 'Running' : 'Idle'],
    ['Last cycle', lastCycle.text, lastCycle.reason],
    ['Late / missed deadlines', `${late.text} / ${missed.text}`, late.reason || missed.reason],
    ['History cache hit rate', hitRate.text, hitRate.reason],
    ['Last history latency', assemble.text, assemble.reason],
    ['Last history query', historyQuery.text, historyQuery.reason],
  ]);
  return `<h4 class="js-debug-roster-detail-title">${esc(t('debug.system.roster.detail.sampler'))}</h4>${aggregate}${usageHtml}${debugSystemSamplerFamiliesHtml(statsd.sampler_families, nowSeconds)}`;
}

// ---- rehomed diagnostics: each block now lives under the row that owns it -------------------

function debugSystemWebProcessDetailHtml(payload = {}) {
  const server = payload.server && typeof payload.server === 'object' ? payload.server : {};
  const clientEvents = payload.client_events && typeof payload.client_events === 'object' ? payload.client_events : {};
  const chat = payload.chat && typeof payload.chat === 'object' ? payload.chat : {};
  // System CPU is the fourth metric off the same unpushed sample. It printed a confident `0.0%`
  // beside three cells that had already learned to say why they were empty, so it goes through
  // the ONE envelope renderer with its reason like every other unmeasured value in a disclosure.
  const systemCpu = server.system_cpu_percent && typeof server.system_cpu_percent === 'object' ? server.system_cpu_percent : {};
  const systemCpuText = debugSystemScalar(systemCpu.value, '', value => `${debugSystemNumber(value, 1)}%`);
  const systemMemoryUsed = server.system_memory_used_bytes && typeof server.system_memory_used_bytes === 'object' ? server.system_memory_used_bytes : {};
  const systemMemoryCapacity = server.system_memory_capacity_bytes && typeof server.system_memory_capacity_bytes === 'object' ? server.system_memory_capacity_bytes : {};
  const systemMemoryUsedText = debugSystemScalar(systemMemoryUsed.value, '', value => debugGraphTerseBytesText(value));
  const systemMemoryCapacityText = debugSystemScalar(systemMemoryCapacity.value, '', value => debugGraphTerseBytesText(value));
  const systemMemoryText = systemMemoryUsedText.text === '—'
    ? '—'
    : `${systemMemoryUsedText.text} / ${systemMemoryCapacityText.text}`;
  const systemMemoryReason = systemMemoryUsedText.reason || systemMemoryCapacityText.reason;
  const identity = debugSystemRowsHtml([
    ['Version', server.version],
    ['PID', server.pid],
    ['State directory', payload.state_dir],
    ['System CPU', systemCpuText.text, systemCpuText.text === '—' ? String(systemCpu.reason || '') : ''],
    ['System memory', systemMemoryText, systemMemoryReason],
  ]);
  const events = debugSystemRowsHtml([
    ['SSE subscribers', Object.values(clientEvents.channel_counts || {}).reduce((sum, value) => sum + Number(value || 0), 0)],
    ['Published events', clientEvents.published_events],
    ['Delivered events', clientEvents.delivered_events],
    ['Chat subscribers', chat.subscribers],
    ['Chat messages', chat.store?.message_rows],
    ['Typing leases', chat.store?.typing_leases],
  ]);
  return `<h4 class="js-debug-roster-detail-title">${esc(t('debug.system.roster.detail.process'))}</h4>${identity}
    <p class="js-debug-roster-note" data-subsystem-unobserved-note>${esc(debugSystemHealthReasonText('web_process_not_observed'))}</p>
    <h4 class="js-debug-roster-detail-title">${esc(t('debug.system.roster.detail.eventsChat'))}</h4>${events}`;
}

function debugSystemTmuxSignalWatcherDetailHtml(watcher = {}) {
  const state = debugSystemTmuxSignalWatcherState(watcher);
  const demandKnown = typeof watcher?.demanded === 'boolean';
  const demanded = watcher?.demanded === true;
  const sessions = Array.isArray(watcher?.sessions) ? watcher.sessions.filter(value => typeof value === 'string' && value).join(', ') : '';
  const issue = debugSystemTmuxSignalWatcherIsIssue(watcher);
  const stateLabel = state === 'never-started' && demandKnown && !demanded ? t('state.idle') : debugSystemRosterStateLabel(state);
  return `<div data-js-debug-tmux-signal-watcher data-tmux-signal-watcher-state="${esc(state)}" data-tmux-signal-watcher-demanded="${demandKnown ? String(demanded) : 'unknown'}" role="${issue ? 'alert' : 'status'}">
    ${debugSystemRowsHtml([
      ['State', stateLabel],
      // One unmeasured spelling in this view too: an unpublished demand flag is the em dash with
      // its reason, not a fourth wording of "not available" beside three em dashes.
      ['Demand', demandKnown ? (demanded ? 'Yes' : 'No') : '—', demandKnown ? '' : debugSystemHealthReasonText('watcher_demand_unpublished')],
      ['Control client PID', Number(watcher?.process_pid) > 0 ? watcher.process_pid : '—'],
      ['Sessions', sessions || '—'],
      ['Detail', watcher?.reason || DEBUG_SYSTEM_TMUX_WATCHER_DEFAULT_REASONS[state]],
    ])}
    <p class="js-debug-roster-note" data-subsystem-unobserved-note>${esc(debugSystemHealthReasonText('subsystem_not_observed'))}</p>
  </div>`;
}

function debugSystemSearchCachesDetailHtml(payload = {}) {
  const search = payload.search_index && typeof payload.search_index === 'object' ? payload.search_index : {};
  const caches = payload.caches && typeof payload.caches === 'object' ? payload.caches : {};
  return `<h4 class="js-debug-roster-detail-title">${esc(t('debug.system.roster.detail.searchCaches'))}</h4>${debugSystemRowsHtml([
    ['Indexed roots', search.root_count], ['Builds', search.build_count], ['Scanned entries', search.scanned_entries],
    ['Ignored entries', search.ignored_entries], ['Index bytes', debugGraphTerseBytesText(search.cache_bytes)],
    ['Session files cache', `${debugSystemNumber(caches.session_files?.files)} files · ${debugGraphTerseBytesText(caches.session_files?.bytes)}`],
    ['Activity cache', `${debugSystemNumber(caches.activity?.files)} files · ${debugGraphTerseBytesText(caches.activity?.bytes)}`],
  ])}`;
}

// Which rehomed diagnostic block belongs to which service. One table, so a block cannot end up
// rendered twice or under a service that does not own it.
const DEBUG_SYSTEM_ROSTER_SERVICE_DETAIL = Object.freeze({
  statsd: (payload, nowSeconds) => debugSystemStatsSamplerBodyHtml(
    (services => (Array.isArray(services) ? services : []))(debugSystemRenderableLocalServices(payload).services),
    nowSeconds,
  ),
  indexd: payload => debugSystemSearchCachesDetailHtml(payload),
});

function debugSystemRuntimeMemoryChartHtml(profile = {}) {
  const samples = Array.isArray(profile.history) ? profile.history.filter(item => item && item.categories && typeof item.categories === 'object') : [];
  const categories = ['Heap objects', 'Heap unused spans', 'Heap free retained', 'Goroutine stacks', 'OS stacks', 'Runtime metadata', 'Profiling buckets', 'Other runtime'];
  const colors = ['#46b86c', '#64a6e8', '#d9a441', '#b279d4', '#39b7ad', '#e17777', '#7786dd', '#9b9b9b'];
  if (!samples.length) return '<p data-go-memory-empty>Go runtime memory samples are not available yet.</p>';
  const width = 800, height = 180, left = 54, right = 8, plotTop = 8, bottom = 26;
  const sampleHasClasses = sample => categories.every(key => Object.hasOwn(sample.categories, key) && Number.isFinite(Number(sample.categories[key])));
  const completeIndexes = samples.flatMap((sample, index) => sampleHasClasses(sample) && Number.isFinite(Number(sample.at)) ? [index] : []);
  const completeSamples = completeIndexes.map(index => samples[index]);
  const totals = completeSamples.map(sample => categories.reduce((sum, key) => sum + Number(sample.categories[key]), 0));
  const max = Math.max(1, ...totals);
  const timestamps = samples.map(sample => Number(sample.at)).filter(Number.isFinite);
  const startAt = Math.min(...timestamps), endAt = Math.max(...timestamps);
  const maxSampleGapSeconds = Math.max(1, Number(profile.sample_interval_seconds) || 5) * 3;
  const xForSample = sample => startAt < endAt
    ? left + (Number(sample.at) - startAt) * (width - left - right) / (endAt - startAt)
    : (left + width - right) / 2;
  const yForValue = value => height - bottom - value * (height - plotTop - bottom) / max;
  const runs = [];
  for (const index of completeIndexes) {
    const previousIndex = runs.at(-1)?.at(-1);
    const elapsed = previousIndex === undefined ? 0 : Number(samples[index].at) - Number(samples[previousIndex].at);
    if (previousIndex === undefined || index !== previousIndex + 1 || elapsed > maxSampleGapSeconds) runs.push([]);
    runs.at(-1).push(index);
  }
  const defs = categories.map((_key, i) => debugGraphAreaPatternHtml(`go-memory-pattern-${i}`, colors[i])).join('');
  const paths = categories.map((key, categoryIndex) => runs.map(run => {
    const upper = [], lower = [];
    for (const index of run) {
      const sample = samples[index];
      const before = categories.slice(0, categoryIndex).reduce((sum, name) => sum + Number(sample.categories[name]), 0);
      const value = Number(sample.categories[key]);
      const x = xForSample(sample);
      upper.push(`${x.toFixed(1)},${yForValue(before + value).toFixed(1)}`);
      lower.push(`${x.toFixed(1)},${yForValue(before).toFixed(1)}`);
    }
    return `<path data-go-memory-area="${esc(key)}" d="M${upper.join(' L')} L${lower.reverse().join(' L')} Z" fill="url(#go-memory-pattern-${categoryIndex})" stroke="${colors[categoryIndex]}" stroke-width="1"><title>${esc(key)}</title></path>`;
  }).join('')).join('');
  const gridPaths = [0, 0.5, 1].map(fraction => {
    const value = max * fraction, y = yForValue(value);
    return `<path d="M${left} ${y.toFixed(1)}H${width - right}" stroke="currentColor" stroke-opacity="0.18"/><text fill="currentColor" x="${left - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end">${esc(debugGraphTerseBytesText(value))}</text>`;
  }).join('');
  const timeLabels = `<text fill="currentColor" x="${left}" y="${height - 4}">${esc(new Date(startAt * 1000).toLocaleTimeString())}</text><text fill="currentColor" x="${width - right}" y="${height - 4}" text-anchor="end">${esc(new Date(endAt * 1000).toLocaleTimeString())}</text>`;
  const sampleInterval = Math.max(1, Number(profile.sample_interval_seconds) || 5);
  const nominalHalfWidth = startAt < endAt ? (width - left - right) * sampleInterval / (endAt - startAt) / 2 : 12;
  const sampleReadouts = runs.flatMap(run => run.map((index, runPosition) => {
    const x = xForSample(samples[index]);
    const previousX = runPosition > 0 ? xForSample(samples[run[runPosition - 1]]) : x - nominalHalfWidth;
    const nextX = runPosition < run.length - 1 ? xForSample(samples[run[runPosition + 1]]) : x + nominalHalfWidth;
    const x1 = Math.max(left, runPosition === 0 ? previousX : (previousX + x) / 2);
    const x2 = Math.min(width - right, runPosition === run.length - 1 ? nextX : (x + nextX) / 2);
    const sample = samples[index];
    const total = categories.reduce((sum, key) => sum + Number(sample.categories[key]), 0);
    const values = categories.map(key => `${key}: ${debugGraphTerseBytesText(sample.categories[key])}`).join(' · ');
    return `<rect data-go-memory-sample="${esc(sample.at)}" x="${x1.toFixed(1)}" y="${plotTop}" width="${Math.max(1, x2 - x1).toFixed(1)}" height="${height - plotTop - bottom}" fill="transparent"><title>${esc(new Date(Number(sample.at) * 1000).toLocaleString())} · Go memory classes ${debugGraphTerseBytesText(total)} total · ${values}</title></rect>`;
  })).join('');
  const legend = categories.map((key, i) => `<span class="js-debug-go-memory-legend-item"><svg viewBox="0 0 18 8" aria-hidden="true"><rect width="18" height="8" fill="url(#go-memory-pattern-${i})" stroke="${colors[i]}"/></svg>${esc(key)}</span>`).join('');
  const sample = samples.at(-1);
  const stamp = new Date(Number(sample.at || 0) * 1000).toLocaleTimeString();
  const top = categories.filter(key => Object.hasOwn(sample.categories, key) && Number.isFinite(Number(sample.categories[key])))
    .map(key => [key, Number(sample.categories[key])]).sort((a,b) => b[1]-a[1])[0];
  const gaugeLabels = [
    ['/memory/classes/total:bytes', 'Go memory total', 'bytes'],
    ['/memory/classes/heap/released:bytes', 'Heap released', 'bytes'],
    ['/gc/heap/live:bytes', 'Live heap', 'bytes'],
    ['/gc/heap/goal:bytes', 'Heap goal', 'bytes'],
    ['/gc/cycles/total:gc-cycles', 'GC cycles', 'count'],
    ['/sched/goroutines:goroutines', 'Goroutines', 'count'],
  ];
  const gauges = gaugeLabels.map(([key, label, unit]) => {
    const value = sample.gauges?.[key];
    return [label, value === undefined ? 'Unavailable' : unit === 'bytes' ? debugGraphTerseBytesText(value) : debugSystemNumber(value)];
  });
  const unavailable = Array.isArray(sample.unavailable) && sample.unavailable.length ? `<p>Unavailable runtime metrics: ${esc(sample.unavailable.join(', '))}</p>` : '';
  const topText = top ? `${esc(top[0])}: ${esc(debugGraphTerseBytesText(top[1]))}` : 'No complete class values';
  const chartSamples = completeSamples.length < samples.length ? `<p data-go-memory-missing-samples>${samples.length - completeSamples.length} samples have incomplete class data and are shown as gaps.</p>` : '';
  return `<section data-go-memory-chart data-process-pid="${esc(sample.pid)}"><h5>Go memory classes over time</h5><p>Latest sample ${esc(stamp)} · largest class ${topText} · ${completeSamples.length} complete samples</p>${debugSystemRowsHtml(gauges)}<div class="js-debug-go-memory-legend">${legend}</div><svg width="100%" height="220" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="Stacked Go runtime memory classes; byte values on the vertical axis and capture time on the horizontal axis. Hover a sample for its class values.">${defs}${gridPaths}${paths}${sampleReadouts}${timeLabels}</svg>${chartSamples}${unavailable}<p>Classes partition Go-managed unreleased memory. Process RSS and native memory use a different accounting source.</p></section>`;
}

function debugSystemHeapStackChartHtml(captures = [], processPid = 0) {
  const samples = (Array.isArray(captures) ? captures : []).filter(sample =>
    Number.isFinite(Number(sample?.at)) && Array.isArray(sample?.top_inuse)).slice().sort((left, right) => Number(left.at) - Number(right.at));
  if (samples.length < 2) return '<p data-heap-stack-chart-empty>Capture at least two profiles to compare retained allocation stacks over time.</p>';
  const totals = new Map();
  const appearances = new Map();
  for (const sample of samples) {
    for (const row of sample.top_inuse) {
      if (!row || typeof row.key !== 'string') continue;
      totals.set(row.key, (totals.get(row.key) || 0) + Math.max(0, Number(row.inuse_bytes) || 0));
      appearances.set(row.key, (appearances.get(row.key) || 0) + 1);
    }
  }
  const keys = [...totals.entries()].filter(([key]) => appearances.get(key) === samples.length)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).slice(0, 5).map(([key]) => key);
  const colors = ['#46b86c', '#64a6e8', '#d9a441', '#b279d4', '#39b7ad', '#9b9b9b'];
  const series = [...keys.map(key => {
    const row = samples[0].top_inuse.find(item => item?.key === key);
    const stack = Array.isArray(row?.stack) ? row.stack.join('\n') : key;
    return {key, label: `${String(row?.function || 'unknown')} · ${key.slice(0, 8)}`, title: `${key}\n${stack}`, value: sample => Number(sample.top_inuse.find(item => item?.key === key)?.inuse_bytes)};
  }), {
    key: 'other', label: 'Other or unranked sampled stacks', title: 'Other visible ranked stacks plus the backend aggregate, including stacks outside the retained top twelve.', value: sample => {
      const selected = new Set(keys);
      const hiddenRows = sample.top_inuse.filter(row => row && !selected.has(row.key));
      return Math.max(0, Number(sample.other_inuse_bytes) || 0) + hiddenRows.reduce((sum, row) => sum + Math.max(0, Number(row.inuse_bytes) || 0), 0);
    },
  }];
  const width = 800, height = 180, left = 52, right = 8, top = 8, bottom = 24;
  const scope = `go-heap-stack-${Number(processPid) || 'process'}`;
  const startAt = Number(samples[0].at), endAt = Number(samples.at(-1).at);
  const x = index => startAt < endAt ? left + (Number(samples[index].at) - startAt) * (width - left - right) / (endAt - startAt) : (left + width - right) / 2;
  const values = samples.map(sample => series.map(item => item.value(sample)));
  const max = Math.max(1, ...values.map(row => row.reduce((sum, value) => sum + value, 0)));
  const y = value => height - bottom - value * (height - top - bottom) / max;
  const runs = [];
  for (let index = 0; index < samples.length; index += 1) {
    if (!runs.length || Number(samples[index].at) - Number(samples[index - 1]?.at) > 180) runs.push([]);
    runs.at(-1).push(index);
  }
  const defs = series.map((_item, index) => debugGraphAreaPatternHtml(`${scope}-pattern-${index}`, colors[index])).join('');
  const areas = series.map((item, seriesIndex) => {
    let lower = samples.map(() => 0);
    for (let index = 0; index < seriesIndex; index += 1) lower = lower.map((value, sampleIndex) => value + values[sampleIndex][index]);
    const upper = lower.map((value, sampleIndex) => value + values[sampleIndex][seriesIndex]);
    return runs.map(run => {
      const points = [...run.map(index => `${x(index).toFixed(1)},${y(upper[index]).toFixed(1)}`), ...run.slice().reverse().map(index => `${x(index).toFixed(1)},${y(lower[index]).toFixed(1)}`)];
      return `<path data-heap-stack-area="${esc(item.key)}" d="M${points.join(' L')} Z" fill="url(#${scope}-pattern-${seriesIndex})" stroke="${colors[seriesIndex]}" stroke-width="1"><title>${esc(item.title)}</title></path>`;
    }).join('');
  }).join('');
  const gridPaths = [0, 0.5, 1].map(fraction => {
    const value = max * fraction, position = y(value);
    return `<path d="M${left} ${position.toFixed(1)}H${width - right}" stroke="currentColor" stroke-opacity="0.18"/><text fill="currentColor" x="${left - 5}" y="${(position + 3).toFixed(1)}" text-anchor="end">${esc(debugGraphTerseBytesText(value))}</text>`;
  }).join('');
  const legend = series.map((item, index) => `<span class="js-debug-go-memory-legend-item" title="${esc(item.title)}"><svg viewBox="0 0 18 8" aria-hidden="true"><rect width="18" height="8" fill="url(#${scope}-pattern-${index})" stroke="${colors[index]}"/></svg><span>${esc(item.label)}</span></span>`).join('');
  return `<section data-heap-stack-chart><h5>Sampled retained allocation stacks</h5><p>Stacks listed in every capture are shown individually; stacks outside the retained top twelve are included in Other. ${samples.length} captures · byte axis · capture times on the horizontal axis</p><div class="js-debug-go-memory-legend">${legend}</div><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Cumulative sampled retained heap by allocation stack">${defs}${gridPaths}${areas}<text fill="currentColor" x="${left}" y="${height - 4}">${esc(new Date(startAt * 1000).toLocaleTimeString())}</text><text fill="currentColor" x="${width - right}" y="${height - 4}" text-anchor="end">${esc(new Date(endAt * 1000).toLocaleTimeString())}</text></svg></section>`;
}

function debugSystemPprofCaptureHtml(memory = {}) {
  if (!memory || typeof memory !== 'object' || memory.available !== true) return '';
  const captureButton = '<button type="button" class="control-active-hover" data-js-debug-heap-capture>Capture heap profile</button>';
  const artifactLink = memory.last ? '<a data-js-debug-heap-download href="/api/diagnostics/heap">Download pprof</a>' : '';
  const status = memory.error ? `<p role="alert">${esc(memory.error)}</p>` : '';
  const last = memory.last && typeof memory.last === 'object' ? memory.last : null;
  const stackRows = (title, rows, field) => `<h5>${title}</h5><ol data-heap-rank="${field}">${rows.map(row => `<li data-heap-stack="${esc(row.key)}"><strong>${esc(row.function || 'unknown')}</strong> · ${esc(debugGraphTerseBytesText(row[field]))}<details data-heap-stack-disclosure="${esc(`${field}:${row.key}`)}"><summary>Sampled stack</summary><code>${esc((row.stack || []).join('\n'))}</code></details></li>`).join('') || '<li>No attributed stacks yet</li>'}</ol>`;
  const completed = last ? `<div data-heap-capture data-process-pid="${esc(last.pid)}" data-binary="${esc(last.binary)}" data-binary-sha256="${esc(last.binary_sha256 || '')}">Captured ${esc(new Date(Number(last.at || 0) * 1000).toLocaleString())} · PID ${esc(last.pid)} · revision ${esc(last.build)} · Go ${esc(last.go_version || 'unknown')} · binary SHA-256 ${esc(last.binary_sha256 || 'unavailable')} · ${esc(last.sample_rate_bytes)} byte sample rate · ${esc(debugGraphTerseBytesText(last.inuse_bytes))} sampled in-use · ${esc(debugGraphTerseBytesText(last.alloc_bytes))} cumulative allocation · ${esc(last.artifact_bytes)} byte pprof</div><p data-heap-snapshot-times>Ranked stacks sampled ${esc(new Date(Number(last.ranked_at || last.at || 0) * 1000).toLocaleTimeString())} · pprof capture started ${esc(new Date(Number(last.artifact_at || last.at || 0) * 1000).toLocaleTimeString())}</p>${debugSystemHeapStackChartHtml(memory.captures || [last], last.pid)}${stackRows('Largest sampled retained stacks', last.top_inuse || [], 'inuse_bytes')}${stackRows('Largest cumulative allocation stacks', last.top_alloc || [], 'alloc_bytes')}<p data-heap-other-inuse>Other sampled stacks: ${esc(debugGraphTerseBytesText(last.other_inuse_bytes))}</p>` : `<p>${memory.active === true ? 'Heap profile capture is active.' : 'No heap profile has been captured.'}</p>`;
  return `<h4 class="js-debug-roster-detail-title">Go memory and heap profile</h4>${captureButton}${artifactLink}${status}${debugSystemRuntimeMemoryChartHtml(memory)}${completed}<p class="js-debug-roster-note">Runtime classes partition Go-managed unreleased memory and do not equal process RSS. Heap stacks are sampled estimates, may lag two GC cycles, and do not expose exact object or struct sizes. Rankings and the downloadable pprof come from adjacent runtime snapshots, so allocations and frees during capture can make their totals differ. Cumulative allocation bytes are lifetime traffic, not retained RAM. Native allocations are outside this profile. Capture has a one minute cooldown and does not force GC.</p>`;
}

function debugSystemGoRuntimeDetailHtml(runtimeDiagnostics = {}) {
  if (!runtimeDiagnostics || typeof runtimeDiagnostics !== 'object') return '';
  const runtimeDuration = value => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? debugGraphTerseTimeText(number) : '—';
  };
  const process = runtimeDiagnostics.process_diagnostics && typeof runtimeDiagnostics.process_diagnostics === 'object'
    ? runtimeDiagnostics.process_diagnostics : {};
  const collectors = runtimeDiagnostics.collectors && typeof runtimeDiagnostics.collectors === 'object'
    ? runtimeDiagnostics.collectors : {};
  const lifecycle = runtimeDiagnostics.lifecycle && typeof runtimeDiagnostics.lifecycle === 'object'
    ? runtimeDiagnostics.lifecycle : {};
  const runtimeLoad = runtimeDiagnostics.runtime_load && typeof runtimeDiagnostics.runtime_load === 'object'
    ? runtimeDiagnostics.runtime_load : {};
  const profileHtml = debugSystemPprofCaptureHtml(runtimeDiagnostics.memory);
  const processRows = debugSystemRowsHtml([
    ['Roster rows', process.last_roster_rows],
    ['Roster cache', `${debugSystemNumber(process.roster_cache_hits)} hits / ${debugSystemNumber(process.roster_cache_misses)} misses`],
    ['Roster time', runtimeDuration(process.last_roster_duration_ms)],
    ['Metrics cache', `${debugSystemNumber(process.metrics_cache_hits)} hits / ${debugSystemNumber(process.metrics_cache_misses)} misses`],
    ['Metrics time', runtimeDuration(process.last_metrics_duration_ms)],
    ['Agent inventory cache', `${debugSystemNumber(process.agent_inventory_cache_hits)} hits / ${debugSystemNumber(process.agent_inventory_cache_misses)} misses`],
    ['Agent inventory rows', process.last_agent_inventory_rows],
    ['Thread rows', process.last_thread_rows],
    ['Child rows', process.last_child_rows],
  ]);
  const runtimeLoadEntries = Object.entries(runtimeLoad).filter(([, value]) => value && typeof value === 'object').sort(([left], [right]) => left.localeCompare(right));
  const runtimeLoadHtml = runtimeLoadEntries.length ? `<h4 class="js-debug-roster-detail-title">Runtime-owner occupancy</h4><div data-go-runtime-load><table class="js-debug-system-table js-debug-system-fixed-table"><thead><tr><th>Owner</th><th>Occupancy</th><th>Duration</th><th>Cadence</th></tr></thead><tbody>${runtimeLoadEntries.map(([name, value]) => { const occupancy = debugSystemScalar(value.load_percent, 'runtime_load_unavailable', current => `${debugSystemNumber(current, 1)}%`); return `<tr data-go-runtime-load-owner="${esc(name)}"><th scope="row">${esc(value.label || name)}</th><td${occupancy.reason ? ` title="${esc(occupancy.reason)}"` : ''}>${esc(occupancy.text)}</td><td>${esc(runtimeDuration(value.duration_ms))}</td><td>${esc(runtimeDuration(value.cadence_ms))}</td></tr>`; }).join('')}</tbody></table><p class="js-debug-roster-note">Occupancy is elapsed owner time divided by its cadence; stacked owners can exceed 100% because collectors run concurrently. It includes waits and I/O and is not process CPU. Nested phase timers remain in this table and are excluded from the cumulative owner chart.</p></div>` : '';
  const collectorEntries = Object.entries(collectors).filter(([, value]) => value && typeof value === 'object');
  const collectorHtml = collectorEntries.length ? `<h4 class="js-debug-roster-detail-title">Collector work</h4><div data-go-runtime-collectors><table class="js-debug-system-table js-debug-system-fixed-table"><thead><tr><th>Owner</th><th>Runs</th><th>Last</th><th>Total</th><th>Rows</th></tr></thead><tbody>${collectorEntries.map(([name, value]) => {
    const families = value.families && typeof value.families === 'object' ? Object.entries(value.families) : [];
    const rows = families.length ? families.map(([family, familyValue]) => `<tr data-go-runtime-family="${esc(family)}"><th scope="row">${esc(`${name}:${family}`)}</th><td>${esc(debugSystemNumber(familyValue.runs))}</td><td>${esc(runtimeDuration(familyValue.last_duration_ms))}</td><td>${esc(runtimeDuration(familyValue.duration_total_ms))}</td><td>${esc(debugSystemNumber(name === 'host' && family === 'cpu' ? value.last_cpu_process_rows : name === 'host' && family === 'system_memory' ? value.last_memory_process_rows : 0))}</td></tr>`).join('') : `<tr data-go-runtime-owner="${esc(name)}"><th scope="row">${esc(name)}</th><td>${esc(debugSystemNumber(value.cycles))}</td><td>${esc(runtimeDuration(value.last_duration_ms))}</td><td>${esc(runtimeDuration(value.duration_total_ms))}</td><td>—</td></tr>`;
    const opencode = name === 'agent_tokens' && ('opencode_database_opens' in value || 'opencode_database_reuses' in value || 'opencode_collection_last_duration_ms' in value)
      ? `<tr data-go-runtime-owner="agent_tokens:opencode"><th scope="row">agent_tokens:opencode</th><td>${esc(`${debugSystemNumber(value.opencode_database_opens)} opens / ${debugSystemNumber(value.opencode_database_reuses)} reuses`)}</td><td>${esc(runtimeDuration(value.opencode_database_last_open_duration_ms))}</td><td>${esc(runtimeDuration(value.opencode_collection_duration_total_ms))}</td><td>—</td></tr>`
      : '';
    const sqlite = name === 'agent_tokens' && ('opencode_sqlite_queries' in value || 'opencode_sqlite_duration_total_ms' in value)
      ? `<tr data-go-runtime-owner="agent_tokens:sqlite"><th scope="row">agent_tokens:sqlite</th><td>${esc(`${debugSystemNumber(value.opencode_sqlite_queries)} queries`)}</td><td>${esc(runtimeDuration(value.opencode_sqlite_last_duration_ms))}</td><td>${esc(runtimeDuration(value.opencode_sqlite_duration_total_ms))}</td><td>—</td></tr>`
      : '';
    return rows + opencode + sqlite;
  }).join('')}</tbody></table></div>` : '';
  const serviceRefresh = runtimeDiagnostics.service_refresh && typeof runtimeDiagnostics.service_refresh === 'object'
    ? runtimeDiagnostics.service_refresh : null;
  const serviceRefreshHtml = serviceRefresh ? `<h4 class="js-debug-roster-detail-title">Published-ring projection</h4><div data-go-runtime-service-refresh><table class="js-debug-system-table js-debug-system-fixed-table"><thead><tr><th>Runs</th><th>Ring reads</th><th>Ring rows</th><th>Decodes</th><th>Products</th><th>Last</th><th>Total</th></tr></thead><tbody><tr><td>${esc(debugSystemNumber(serviceRefresh.runs))}</td><td>${esc(debugSystemNumber(serviceRefresh.ring_reads))}</td><td>${esc(debugSystemNumber(serviceRefresh.ring_rows))}</td><td>${esc(debugSystemNumber(serviceRefresh.bucket_decodes))}</td><td>${esc(debugSystemNumber(serviceRefresh.products_built))}</td><td>${esc(runtimeDuration(serviceRefresh.last_duration_ms))}</td><td>${esc(runtimeDuration(serviceRefresh.duration_total_ms))}</td></tr></tbody></table></div>` : '';
  const tokenCollector = collectors.agent_tokens && typeof collectors.agent_tokens === 'object' ? collectors.agent_tokens : null;
  const phaseEntries = tokenCollector && tokenCollector.opencode_phases && typeof tokenCollector.opencode_phases === 'object'
    ? Object.entries(tokenCollector.opencode_phases).sort(([left], [right]) => left.localeCompare(right)) : [];
  const phaseHtml = phaseEntries.length ? `<h4 class="js-debug-roster-detail-title">OpenCode phases</h4><div data-go-runtime-opencode-phases><table class="js-debug-system-table js-debug-system-fixed-table"><thead><tr><th>Phase</th><th>Runs</th><th>Last</th><th>Total</th></tr></thead><tbody>${phaseEntries.map(([name, value]) => `<tr data-go-runtime-opencode-phase="${esc(name)}"><th scope="row">${esc(name)}</th><td>${esc(debugSystemNumber(value?.runs))}</td><td>${esc(runtimeDuration(value?.last_duration_ms))}</td><td>${esc(runtimeDuration(value?.duration_total_ms))}</td></tr>`).join('')}</tbody></table></div>` : '';
  const resolutions = lifecycle.by_resolution && typeof lifecycle.by_resolution === 'object'
    ? (Array.isArray(lifecycle.by_resolution) ? lifecycle.by_resolution : Object.values(lifecycle.by_resolution)) : [];
  const lifecycleHtml = resolutions.length ? `<h4 class="js-debug-roster-detail-title">SQLite/materialization work</h4><div data-go-runtime-lifecycle><table class="js-debug-system-table js-debug-system-fixed-table"><thead><tr><th>Resolution</th><th>Cells</th><th>Rows</th><th>Select</th><th>Materialize</th></tr></thead><tbody>${resolutions.map(value => `<tr data-go-runtime-resolution="${esc(value.resolution_seconds || '')}"><th scope="row">${esc(`${value.resolution_seconds || '?'}s`)}</th><td>${esc(debugSystemNumber(value.selected_cells))}</td><td>${esc(debugSystemNumber(value.fact_rows_read))}</td><td>${esc(debugGraphTerseTimeText(Number(value.selection_duration_ms || 0)))}</td><td>${esc(debugGraphTerseTimeText(Number(value.materialization_duration_ms || 0)))}</td></tr>`).join('')}</tbody></table></div>` : '';
  const sqliteRead = runtimeDiagnostics.sqlite_read && typeof runtimeDiagnostics.sqlite_read === 'object' ? runtimeDiagnostics.sqlite_read : null;
  const sqliteReadHtml = sqliteRead && (Number(sqliteRead.queries || 0) > 0 || Number(sqliteRead.rows || 0) > 0)
    ? `<div data-go-runtime-sqlite-read>${debugSystemRowsHtml([
      ['SQLite page queries', sqliteRead.queries],
      ['SQLite query/row time', runtimeDuration(sqliteRead.duration_total_ms)],
      ['Last SQLite read', runtimeDuration(sqliteRead.last_duration_ms)],
      ['Fact rows (lifecycle)', sqliteRead.rows],
    ])}<p class="js-debug-roster-note">Query time includes SQLite and database/sql row stepping; fact read/decode and bucket folding are reported separately.</p></div>` : '';
  const factReadHtml = lifecycle.fact_read_duration_ms || lifecycle.last_fact_read_duration_ms || lifecycle.fact_rows_read || lifecycle.decoded_bytes
    ? `<div data-go-runtime-fact-read>${debugSystemRowsHtml([
      ['Fact read/decode total', runtimeDuration(lifecycle.fact_read_duration_ms)],
      ['Last fact read/decode', runtimeDuration(lifecycle.last_fact_read_duration_ms)],
      ['Rows decoded', lifecycle.fact_rows_read],
      ['Decoded payload', lifecycle.decoded_bytes == null ? '—' : debugGraphTerseBytesText(Number(lifecycle.decoded_bytes))],
    ])}<p class="js-debug-roster-note">Fact read/decode includes SQLite row stepping, database/sql conversion, and JSON decoding; it is elapsed work, not a CPU percentage.</p></div>` : '';
  return `<h4 class="js-debug-roster-detail-title">Measured runtime work</h4>${processRows}${runtimeLoadHtml}${profileHtml}${collectorHtml}${serviceRefreshHtml}${phaseHtml}${sqliteReadHtml}${factReadHtml}${lifecycleHtml}`;
}

function debugIsGoServiceId(id) {
  return id === 'yomux-go' || id === 'yolomux-go';
}

function debugSystemServiceDetailHtml(row, payload = {}, nowSeconds = Date.now() / 1000) {
  const processDetails = row.service?.details && typeof row.service.details === 'object' ? row.service.details : {};
  const processMetric = processDetails.process_count;
  const goroutineMetric = processDetails.goroutine_count;
  const threadMetric = processDetails.thread_count;
  const goroutineScopeReason = String(processDetails.goroutine_scope_reason || '').trim();
  const cpuScope = String(processDetails.cpu_scope || '').trim();
  const cpuNormalization = String(processDetails.cpu_normalization || '').trim();
  const threadDetailsStatus = String(processDetails.thread_details_status || '');
  const goRuntimeHtml = debugIsGoServiceId(row.id) ? debugSystemGoRuntimeDetailHtml(processDetails.stats_runtime) : '';
  const threads = Array.isArray(processDetails.threads) ? processDetails.threads : [];
  const childProcesses = Array.isArray(processDetails.child_processes) ? processDetails.child_processes : [];
  const childProcessHtml = childProcesses.length ? `<h4 class="js-debug-roster-detail-title">Child processes</h4><div data-go-child-processes>${childProcesses.map(child => {
    const label = String(child?.label || `pid:${child?.pid || '?'}`);
    const cpu = child?.cpu_now_percent;
    const rss = child?.rss_bytes;
    return `<div class="js-debug-go-child-process" data-go-child-pid="${esc(child?.pid || '')}">${debugSystemRowsHtml([
      ['Process', label], ['PID', Number(child?.pid) > 0 ? child.pid : '—'],
      ['State', child?.state || '—'], ['CPU', debugSystemMetricText(cpu, 'cpu_now_percent')],
      ['Memory', debugSystemMetricText(rss, 'rss_bytes')],
    ])}</div>`;
  }).join('')}</div>` : '';
  const threadHtml = threads.length ? `<h4 class="js-debug-roster-detail-title">OS threads</h4><div data-go-threads>${threads.map(thread => {
    const cpu = thread?.cpu_now_percent;
    return `<div class="js-debug-go-thread" data-go-thread-tid="${esc(thread?.tid || '')}">${debugSystemRowsHtml([
      ['Thread', thread?.name || `tid:${thread?.tid || '?'}`], ['TID', Number(thread?.tid) > 0 ? thread.tid : '—'],
      ['State', thread?.state || '—'], ['CPU', debugSystemMetricText(cpu, 'cpu_now_percent')],
    ])}</div>`;
  }).join('')}</div>` : '';
  const threadDetailsNote = threadDetailsStatus === 'truncated'
    ? `<p class="js-debug-roster-note" data-go-thread-details-status="truncated">Showing the first ${debugSystemNumber(threads.length)} of ${debugSystemMetricText(threadMetric, 'thread_count')} OS thread details.</p>`
    : threadDetailsStatus === 'incomplete'
      ? `<p class="js-debug-roster-note" data-go-thread-details-status="incomplete">The OS thread census is incomplete${threadMetric?.state === 'measured' ? `; the measured total is ${debugSystemMetricText(threadMetric, 'thread_count')}` : '; the exact total is unavailable'}. Showing ${debugSystemNumber(threads.length)} readable thread details.</p>`
      : '';
  const identity = debugSystemRowsHtml([
    ['Service id', row.id],
    ['PID', Number(row.pid) > 0 ? row.pid : '—', Number(row.pid) > 0 ? '' : debugSystemHealthReasonText('process_not_running')],
    ['Reason', row.reason || '—', row.reason ? '' : debugSystemHealthReasonText('state_reason_unpublished')],
    ...(cpuScope ? [['CPU scope', cpuScope]] : []),
    ...(cpuNormalization ? [['CPU scale', cpuNormalization]] : []),
  ]);
  const owned = DEBUG_SYSTEM_ROSTER_SERVICE_DETAIL[row.id];
  return `<h4 class="js-debug-roster-detail-title">${esc(t('debug.system.roster.detail.process'))}</h4>${identity}
    ${(processMetric || goroutineMetric || threadMetric || goroutineScopeReason) ? debugSystemRowsHtml([
      ...(processMetric ? [['Processes', debugSystemMetricText(processMetric, 'process_count')]] : []),
      ...(goroutineMetric ? [['Goroutines', debugSystemMetricText(goroutineMetric, 'goroutine_count')]] : []),
      ...(goroutineScopeReason ? [['Goroutine detail', goroutineScopeReason]] : []),
      ...(threadMetric ? [['Threads', debugSystemMetricText(threadMetric, 'thread_count')]] : []),
    ]) : ''}${threadHtml}${threadDetailsNote}${childProcessHtml}${goRuntimeHtml}
    ${debugSystemServiceHealthDetailHtml(row.health, nowSeconds)}
    ${owned ? owned(payload, nowSeconds) : ''}`;
}

function debugSystemCpuBudgetCardHtml(budget = {}) {
  // `stale` was missing from this list, so the ONE state the backend publishes to say "no sample
  // stands behind these numbers" was coerced to `ok` -- the card rendered healthy exactly when the
  // budget was unknown. `DEBUG_SYSTEM_STATE_TONES` has painted `stale` as `warn` all along; the
  // vocabulary existed and this whitelist dropped the connection.
  const status = ['ok', 'watching', 'warning', 'stale'].includes(budget.status) ? budget.status : 'ok';
  const consumers = Array.isArray(budget.top_consumers) ? budget.top_consumers : [];
  const consumerText = consumers.map(row => {
    const owner = [row?.role, row?.surface].filter(Boolean).join(':');
    return `${owner || t('common.notAvailable')} ${debugSystemNumber(row?.compute_ms_total, 1)}ms`;
  }).join(' · ') || 'None';
  // The numerator is a measurement and the denominator is a policy constant. Only the numerator
  // can be absent, and when it is, the pair reads "— / 30.0%" with its reason rather than a
  // confident "0.0% / 30.0%" that looks like a measured idle server.
  const current = debugSystemScalar(budget.current_percent, 'cpu_budget_never_sampled', value => `${debugSystemNumber(value, 1)}%`);
  return debugSystemCardHtml('CPU budget', `<div data-js-debug-cpu-budget="${esc(status)}"${budget.stale === true ? ' data-js-debug-cpu-budget-stale="true"' : ''}>${debugSystemRowsHtml([
    ['Status', status, status === 'stale' ? debugSystemHealthReasonText('cpu_budget_stale') : ''],
    ['Current / budget', `${current.text} / ${debugSystemNumber(budget.budget_percent, 1)}%`, current.reason],
    ['Sustained', `${debugSystemNumber(budget.sustained_seconds, 0)}s / ${debugSystemNumber(budget.sustained_budget_seconds, 0)}s`],
    ['Top compute owners', consumerText],
  ])}</div>`);
}

// The compact summary strip: what the whole roster adds up to, in one line, above it.
// Its facts container is deliberately NOT a live region: it carries "Updated N seconds ago",
// which changes on every 5-second poll, so announcing it meant announcing the clock forever.
// The meaningful half -- the state counts -- is spoken by debugSystemAnnounceHtml, which is its
// own render region precisely so a moving timestamp cannot rewrite it.
function debugSystemSummaryStripHtml(payload = {}) {
  const counts = debugSystemRosterSummary(debugSystemRosterRows(payload));
  const generatedAgo = debugSystemGeneratedAge(payload.generated_at);
  // NO CPU BUDGET DENOMINATOR HERE. The strip used to print `CPU 172.5% / 30%`: a POPULATION sum
  // over every roster row, divided by `SERVER_CPU_BUDGET_PERCENT`, which is the budget for the WEB
  // PROCESS ALONE (published beside the web process's own `current_percent`). Eight processes
  // measured against one process's budget reads as a 575%-over-budget alarm that nothing is
  // actually breaching. There is no published population budget to divide by, and inventing one
  // here (30% x rows) would be this renderer re-deciding a backend policy constant.
  //   So the number is LABELLED as what it is -- a sum across the roster -- and the budget stays
  //   with the one figure it applies to, in the CPU budget card (`debugSystemCpuBudgetCardHtml`),
  //   which renders the web process's own current reading against it. That also removes the strip
  //   as a second renderer of the budget percentage.
  // A sum over SOME of the population is not the population's total. Excluding an unmeasured row
  // stops the strip fabricating a zero, but a bare `48.0MB` still reads as "this is the memory" --
  // the same silent undercount with a better reason. The panel already has ONE spelling for
  // "this number covers less than it looks like": `data-metric-coverage="partial"` plus the
  // footnote marker `debugSystemCoverageFlagHtml` renders for the roster's metric cells. That one
  // function is called here rather than inventing a second convention such as an inline `1/2`,
  // which would also mean composing English outside the locale catalog.
  //   The denominator comes from the SAME `counts` the numbers do -- one array, one pass,
  //   no second accumulator. It is `resourcePopulation`, not `population`: a nested row runs
  //   inside its parent's process, so its CPU and memory are already inside the parent's figure
  //   and it is not a row this total failed to cover.
  //   The coverage object carries its OWN measured/population numbers, so the renderer below
  //   never re-derives which count a fact belongs to from its key.
  const coverageFor = measuredRows => {
    const population = counts.resourcePopulation;
    if (measuredRows <= 0 || measuredRows >= population) return {state: '', reason: '', measured: measuredRows, population};
    return {
      state: 'partial',
      measured: measuredRows,
      population,
      reason: `this total covers the ${measuredRows} of ${population} rows that own a process and published a measurement; the rest are unmeasured, not zero`,
    };
  };
  const cpuCoverage = coverageFor(counts.cpuMeasured);
  const memoryCoverage = coverageFor(counts.rssMeasured);
  const facts = [
    ['counts', t('debug.system.roster.summary.counts', counts)],
    // An em dash when NOTHING in the population was measured -- the same one unmeasured spelling
    // the roster cells and the disclosures use, never a summed `0`.
    ['cpu', t('debug.system.roster.summary.cpu', {
      current: counts.cpuMeasured > 0 ? `${debugSystemNumber(counts.cpuPercent, 1)}%` : '—',
    }), cpuCoverage],
    ['memory', t('debug.system.roster.summary.memory', {value: counts.rssMeasured > 0 ? debugGraphTerseBytesText(counts.rssBytes) : '—'}),
      memoryCoverage],
    ['updated', `${t('debug.system.roster.summary.updated', {time: generatedAgo})}${jsDebugSystemState.error ? ` · ${jsDebugSystemState.error}` : ''}`],
  ];
  // The Refresh control is `aria-disabled` while a refresh is in flight, never `disabled`. A
  // `disabled` attribute makes the browser BLUR the element the moment it lands, so activating
  // Refresh by mouse or by Enter threw the reader out to `document.body`: by the time
  // `refreshDebugSystemViews` looked for a focus key, the view no longer contained
  // `document.activeElement`, so it captured nothing and the next render had nothing to restore.
  // The same blur hit the plain 5-second poll for anyone whose focus was resting on this button.
  // `aria-disabled` keeps the control focusable and reachable to a screen reader mid-refresh, and
  // re-entry stays impossible because `pollDebugSystemStatus` returns early while `inFlight` --
  // that early return is the ONE owner of the "one refresh at a time" rule, not a second guard here.
  return `<div class="js-debug-system-toolbar js-debug-roster-summary" data-js-debug-roster-summary>
    <h3 class="js-debug-roster-summary-title">${esc(t('debug.tab.services'))}</h3>
    <div class="js-debug-roster-summary-facts">${facts.map(([key, text, coverage = {state: '', reason: ''}]) => {
      const explain = coverage.reason || '';
      const flag = coverage.state === 'partial' ? debugSystemCoverageFlagHtml() : '';
      return `<span data-js-debug-roster-summary-fact="${esc(key)}"`
        + `${coverage.state ? ` data-metric-coverage="${esc(coverage.state)}" data-metric-measured-rows="${esc(String(coverage.measured))}" data-metric-population-rows="${esc(String(coverage.population))}"` : ''}`
        + `${explain ? ` title="${esc(explain)}" data-value-reason="${esc(explain)}"` : ''}`
        + `>${esc(text)}${flag}</span>`;
    }).join('')}</div>
    <button type="button" class="preferences-inline-action" data-js-debug-system-refresh data-js-debug-system-focus-key="roster-refresh"${jsDebugSystemState.inFlight ? ' aria-disabled="true"' : ''}>${esc(t('common.refresh'))}</button>
  </div>`;
}

// ONE compact alert slot. Every critical recovery/persistence/observer failure lands here, once,
// above the roster -- not repeated in every row and not restored as a second large alert card.
function debugSystemAlertsHtml(payload = {}) {
  const localServices = debugSystemRenderableLocalServices(payload);
  const health = localServices.health && typeof localServices.health === 'object' ? localServices.health : {};
  // Every backend-health explanation, from the ONE owner. This slot does not compose a sentence of
  // its own -- when it did, the same fact reached the reader twice in two wordings. `stopped` means
  // the observer is no longer probing; a quiet system -- one where nothing has changed for hours --
  // is `current`, and the owner returns it as `quiet`, so no alert is raised at all.
  const alerts = [...debugSystemHealthExplanations(health).alerts];
  if (debugSystemTmuxSignalWatcherIsIssue(payload.tmux_signal_watcher)) {
    const watcher = payload.tmux_signal_watcher || {};
    const watcherState = debugSystemTmuxSignalWatcherState(watcher);
    alerts.push(['tmux-signal-watcher', `${t('debug.system.roster.tmuxSignalWatcher')}: ${watcher.reason || DEBUG_SYSTEM_TMUX_WATCHER_DEFAULT_REASONS[watcherState]}`]);
  }
  for (const event of Array.isArray(localServices.recovery_events) ? localServices.recovery_events : []) {
    alerts.push(['recovery', `${event?.subsystem || 'Subsystem'} recovered from ${event?.event || 'a storage failure'}: quarantined ${event?.quarantined_artifact || t('common.notAvailable')} at ${event?.quarantined_path || t('common.notAvailable')}; fresh storage is active at ${event?.destination_path || t('common.notAvailable')}.${event?.reason ? ` ${event.reason}` : ''}`]);
  }
  if (!alerts.length) return '';
  return `<div class="js-debug-system-alert" data-js-debug-system-alert role="alert">${alerts.map(([kind, text]) => `<p data-system-alert="${esc(kind)}"${kind === 'recovery' ? ' data-system-recovery-banner' : ''}>${esc(text)}</p>`).join('')}</div>`;
}

// Everything a reader consults deliberately rather than scans. Collapsed by default and BUILT only
// when open: a closed section costs nothing but its summary line.
//
// `advanced` is the view of the SEPARATE `/api/system-status/advanced` body (see
// `debugSystemAdvancedView`). Since the snapshot split, `refresh`, the top-N folds and
// `owner.debug` no longer exist in the core payload at all, so reading them off `payload` would
// render six permanently empty cards. When the advanced body has not arrived, the cards that need
// it are NOT drawn as empty shells -- the section says which state it is in and draws only the
// cards the core body genuinely owns.
function debugSystemAdvancedHtml(payload = {}, advanced = {}) {
  const open = jsDebugSystemRosterState.advancedOpen === true;
  const summary = `<summary data-js-debug-system-advanced-summary data-js-debug-system-focus-key="advanced-summary">${esc(t('debug.system.roster.advanced'))}</summary>`;
  if (!open) return `<details class="js-debug-system-advanced" data-js-debug-system-advanced>${summary}</details>`;
  const body = advanced.payload && typeof advanced.payload === 'object' ? advanced.payload : null;
  const refresh = body && body.refresh && typeof body.refresh === 'object' ? body.refresh : {};
  const localRefreshing = refresh.local_refreshing || {};
  const coalescing = refresh.coalescing || {};
  const totals = debugSystemRenderableLocalServices(payload).totals || {};
  const cards = [
    debugSystemCpuBudgetCardHtml(payload.cpu_budget || {}),
    ...(body ? [
      debugSystemCardHtml('Refresh coordination', debugSystemRowsHtml([
        ['Processes', totals.processes],
        ['Refreshing now', Object.entries(localRefreshing).filter(([, value]) => Boolean(value)).map(([key, value]) => `${key} ${value === true ? '' : value}`.trim()).join(' · ') || 'None'],
        ['Pending refreshes', coalescing.recent_pending_count ?? 0], ['Coalesced requests', refresh.counters?.coalesced_refresh_requests ?? 0],
      ])),
      debugSystemCardHtml('Recurring work', debugSystemRecurringWorkHtml(Array.isArray(refresh.recurring_work) ? refresh.recurring_work : []), {wide: true}),
      debugSystemCardHtml('Background roles', debugSystemRolesHtml(refresh.roles), {wide: true}),
      debugSystemCardHtml('Top API endpoints', debugSystemPerformanceTableHtml(body.top_endpoints, 'endpoint'), {wide: true}),
      debugSystemCardHtml('Top background work', debugSystemPerformanceTableHtml(body.top_background_work, 'worker'), {wide: true}),
    ] : []),
    debugSystemCardHtml('Backend-health snapshot', debugSystemHealthSnapshotHtml(debugSystemRenderableLocalServices(payload).health || {}), {wide: true}),
  ];
  return `<details class="js-debug-system-advanced" data-js-debug-system-advanced open>${summary}
    ${debugSystemAdvancedStatusHtml(advanced)}
    <div class="js-debug-system-grid">${cards.filter(Boolean).join('')}</div>
  </details>`;
}

function debugSystemDaemonsChartHtml() {
  const nowMs = Date.now();
  const defaultBuckets = debugGraphDisplayBuckets(nowMs, {rangeSeconds: debugRuntimeState.graphRangeSeconds});
  const domain = debugGraphDomain(nowMs);
  const sourceBuckets = debugGraphSourceBuckets(domain);
  const disconnectedRanges = debugGraphDisconnectedRanges(sourceBuckets, domain);
  const renderedResolutionSeconds = debugGraphRenderedResolutionSeconds(nowMs);
  const charts = jsDebugGraphDaemonsChartGroups.map(group => {
    const buckets = debugGraphBucketsForChartGroup(group, defaultBuckets, nowMs);
    const chartGroup = debugGraphResolvedChartGroup(group, buckets);
    const seriesItems = debugGraphSeriesData(buckets);
    const groupSeries = debugGraphGroupSeriesItems(chartGroup, seriesItems);
    const hasSamples = groupSeries.some(series => Number(series?.samples || 0) > 0);
    if (hasSamples) {
      return debugGraphChartHtml(chartGroup, seriesItems, domain, buckets, sourceBuckets, disconnectedRanges, {
        renderedResolutionSeconds,
        patternScope: `daemons-${group.key}`,
        closable: false,
      });
    }
    const emptyText = chartGroup.serviceMetric === 'rss'
      ? 'Daemon memory samples are not available yet.'
      : chartGroup.runtimeOnly === true
        ? 'Runtime-owner samples are not available yet.'
        : 'Daemon CPU samples are not available yet.';
    return `<section class="js-debug-chart js-debug-daemons-chart-empty" data-js-debug-chart="${esc(group.key)}"><div class="js-debug-chart-head"><span class="js-debug-chart-title">${esc(debugGraphLocalizedLabel(group))}</span></div><p class="js-debug-chart-unavailable" data-js-debug-daemons-chart-empty>${esc(emptyText)}</p></section>`;
  }).join('');
  const runtimeLoad = debugGraphResolvedChartGroup(jsDebugGraphDaemonsChartGroup, defaultBuckets).runtimeOnly === true;
  const note = runtimeLoad
    ? 'Daemons load shows measured in-process occupancy with the yomux-go process CPU as a comparison line; daemon memory shows retained process resident memory. Labels identify goroutines and SQLite cgo work; Unix child processes and OS threads remain in the expanded daemon details.'
    : 'Daemons load shows CPU use for local services; daemon memory shows retained process resident memory.';
  return `<div class="js-debug-daemons-chart" data-js-debug-daemons-graph><div class="js-debug-daemons-controls">${debugGraphRangeResolutionControlsHtml(nowMs, {idPrefix: 'daemons', focusKeyPrefix: 'daemons'})}</div><div class="js-debug-chart-shell"><div class="js-debug-chart-grid" data-js-debug-chart-grid data-js-debug-chart-layout="${esc(debugRuntimeState.graphChartLayout)}" data-js-debug-domain-start="${esc(Math.floor(domain.startMs))}" data-js-debug-domain-end="${esc(Math.floor(domain.endMs))}">${charts}</div></div><p class="js-debug-roster-note" data-js-debug-daemons-chart-note>${esc(note)}</p></div>`;
}

// The six regions of the Daemons view, in the order a reader needs them. `debugSystemInnerHtml`
// stays the ONE place the shape is declared; `refreshDebugSystemViews` replaces regions one at a
// time so a poll does not destroy an open disclosure or the focused control inside it.
// The ONE live region that speaks on its own: what the roster adds up to, and nothing else. It is
// its own render region deliberately -- the region cache only rewrites a region whose generated
// HTML changed, so keeping the volatile "Updated N seconds ago" out of this one is what stops a
// screen reader being re-announced at every 5-second poll. Counts come from the same
// `debugSystemRosterSummary` owner the visible strip uses, so there is no second state map.
function debugSystemAnnounceHtml(payload = {}) {
  const counts = debugSystemRosterSummary(debugSystemRosterRows(payload));
  return `<p class="a11y-only" role="status" aria-live="polite" data-js-debug-system-announce>${esc(t('debug.system.roster.summary.counts', counts))}</p>`;
}

function debugSystemRegionHtml(region, payload) {
  if (region === 'announce') return debugSystemAnnounceHtml(payload);
  if (region === 'summary') return debugSystemSummaryStripHtml(payload);
  if (region === 'alerts') return debugSystemAlertsHtml(payload);
  if (region === 'chart') return debugSystemDaemonsChartHtml();
  if (region === 'roster') {
    const generatedAt = Number(payload.generated_at);
    return debugSystemRosterHtml(payload, {
      nowSeconds: Number.isFinite(generatedAt) && generatedAt > 0 ? generatedAt : Date.now() / 1000,
      expanded: jsDebugSystemRosterState.expanded,
    });
  }
  return debugSystemAdvancedHtml(payload, debugSystemAdvancedView());
}

const DEBUG_SYSTEM_REGIONS = Object.freeze(['announce', 'summary', 'alerts', 'chart', 'roster', 'advanced']);

// ---------------------------------------------------------------------------------------------
// THE TYPED SNAPSHOT REFUSAL
//
// `/api/system-status` and `/api/system-status/advanced` are served from retained background
// snapshots. Before the first publish, or past the freshness deadline, the answer is HTTP 200 with
// `ok:false` and a `snapshot` block -- and WITHOUT the body: the aged report is withheld, never
// relabelled as current. Both routes share one shape, so this panel parses it once, and every
// surface renders the state it was told rather than an absence dressed up as a measurement.
// ---------------------------------------------------------------------------------------------
const DEBUG_SYSTEM_SNAPSHOT_STATE_TEXT = Object.freeze({
  unavailable: 'No system-status snapshot has been published yet.',
  stale: 'The newest system-status snapshot is past its freshness deadline, so its aged numbers are withheld.',
});

function debugSystemSnapshotRefusal(payload) {
  if (!payload || typeof payload !== 'object' || payload.ok !== false) return null;
  const snapshot = payload.snapshot && typeof payload.snapshot === 'object' ? payload.snapshot : {};
  // `age_seconds` is published as null for a snapshot that never existed. `Number(null)` is 0, and
  // printing "age 0.0s" for a snapshot nobody has ever built is the same defect this whole panel is
  // about, so the absence is carried as an absence.
  const age = snapshot.age_seconds === null || snapshot.age_seconds === undefined ? NaN : Number(snapshot.age_seconds);
  return {
    state: String(snapshot.state || 'unavailable'),
    reasonCode: String(snapshot.reason_code || ''),
    reason: String(snapshot.reason || ''),
    ageSeconds: Number.isFinite(age) && age >= 0 ? age : null,
  };
}

// The whole Daemons view when the core body is a refusal. It replaces the roster rather than
// drawing one: with no payload behind it, every row would be a fabricated `unavailable`, which is
// exactly the "unmeasured shown as measured" failure this panel exists to avoid.
function debugSystemSnapshotRefusalHtml(refusal) {
  const headline = DEBUG_SYSTEM_SNAPSHOT_STATE_TEXT[refusal.state] || `The system-status snapshot is ${refusal.state}.`;
  const age = refusal.ageSeconds === null ? '' : ` Newest snapshot age ${debugSystemNumber(refusal.ageSeconds, 1)}s.`;
  const retry = ` Retrying every ${debugSystemNumber(jsDebugSystemRefusalPollMs / 1000, 1)}s.`;
  return `<div class="js-debug-system-loading" role="status" data-js-debug-system-snapshot-state="${esc(refusal.state)}" data-js-debug-system-snapshot-reason-code="${esc(refusal.reasonCode)}">${esc(`${headline}${refusal.reason ? ` ${refusal.reason}` : ''}${age}${retry}`)}</div>`;
}

// The ONE view of the Advanced body handed to the renderer: the payload when it is current, the
// typed refusal when the producer withheld it, and this client's own fetch error when the request
// itself failed.
function debugSystemAdvancedView() {
  const refusal = debugSystemSnapshotRefusal(jsDebugSystemAdvancedState.payload);
  return {
    payload: refusal ? null : (jsDebugSystemAdvancedState.payload || null),
    refusal,
    error: jsDebugSystemAdvancedState.error,
    inFlight: jsDebugSystemAdvancedState.inFlight,
  };
}

function debugSystemAdvancedStatusHtml(advanced = {}) {
  if (advanced.payload) return '';
  if (advanced.error) {
    return `<p class="js-debug-system-empty" role="status" data-js-debug-system-advanced-state="error">${esc(advanced.error)}</p>`;
  }
  if (advanced.refusal) {
    const headline = DEBUG_SYSTEM_SNAPSHOT_STATE_TEXT[advanced.refusal.state] || `The advanced diagnostics snapshot is ${advanced.refusal.state}.`;
    return `<p class="js-debug-system-empty" role="status" data-js-debug-system-advanced-state="${esc(advanced.refusal.state)}" data-js-debug-system-advanced-reason-code="${esc(advanced.refusal.reasonCode)}">${esc(`${headline}${advanced.refusal.reason ? ` ${advanced.refusal.reason}` : ''}`)}</p>`;
  }
  return `<p class="js-debug-system-empty" role="status" data-js-debug-system-advanced-state="loading">${esc(t('common.loading'))}</p>`;
}

function debugSystemInnerHtml() {
  const refusal = debugSystemSnapshotRefusal(jsDebugSystemState.payload);
  if (refusal) return debugSystemSnapshotRefusalHtml(refusal);
  const payload = jsDebugSystemState.payload;
  if (!payload) {
    const message = jsDebugSystemState.error || t('common.loading');
    return `<div class="js-debug-system-loading" role="status">${esc(message)}</div>`;
  }
  return DEBUG_SYSTEM_REGIONS
    .map(region => `<div class="js-debug-system-region" data-js-debug-system-region="${region}">${debugSystemRegionHtml(region, payload)}</div>`)
    .join('');
}

// The last HTML written into each region wrapper. A region whose HTML did not change is not
// touched at all, which is what lets an expanded row keep its DOM -- and its focus -- while the
// summary strip's "Updated 2s ago" repaints every five seconds.
const debugSystemRenderedRegions = new WeakMap();
const jsDebugGraphPendingScrollRestore = new WeakMap();

// The ONE seeder for that cache, called by every site that builds the six regions from
// `debugSystemInnerHtml`. A site that writes the regions and does not record what it wrote leaves
// each region's WeakMap value `undefined`, so the very next poll compares `undefined` against the
// freshly generated HTML, finds them different, and assigns `innerHTML` to all five -- a wholesale
// DOM replacement on an UNCHANGED payload, which is precisely what this cache exists to prevent,
// and it discards the focused control and any open disclosure row with it.
//
// `refreshDebugSystemViews` seeded its own build inline; `createDebugPanel` and `renderDebugPanels`
// build the same six regions through `debugPanelHtml` and did not, so the first poll after panel
// creation and after every full rerender rebuilt everything. This is one owner called from all
// three, not a second cache: a second cache would be the divergent copy this panel keeps paying for.
function seedDebugSystemRenderedRegions(root, payload = jsDebugSystemState.payload) {
  if (!root || !payload) return;
  for (const region of root.querySelectorAll('[data-js-debug-system-region]')) {
    debugSystemRenderedRegions.set(region, debugSystemRegionHtml(String(region.dataset.jsDebugSystemRegion || ''), payload));
  }
}

function debugSystemFocusKey() {
  const active = document.activeElement;
  return String(active?.dataset?.jsDebugSystemFocusKey || '');
}

function debugSystemRestoreFocus(view, focusKey) {
  if (!focusKey) return;
  if (debugSystemFocusKey() === focusKey) return;
  // `preventScroll` matters: the caller restores the panel's own scroll position immediately after,
  // and a focus() that scrolls first would fight it.
  view.querySelector(`[data-js-debug-system-focus-key="${cssEscape(focusKey)}"]`)?.focus?.({preventScroll: true});
}

function updateDebugSystemSummaryRegion(region, html) {
  const next = document.createElement('div');
  next.innerHTML = html;
  const selectors = ['.js-debug-roster-summary-title', '.js-debug-roster-summary-facts', '[data-js-debug-system-refresh]'];
  const nodes = selectors.map(selector => [region.querySelector(selector), next.querySelector(selector)]);
  if (nodes.some(([current, replacement]) => !current || !replacement)) return false;
  // Replacing the Refresh button between pointerdown and click destroys the browser's
  // activation target before it can acquire focus; restoring focused nodes afterward is too late.
  for (const [current, replacement] of nodes) {
    for (const attribute of replacement.attributes) setAttributeIfChanged(current, attribute.name, attribute.value);
    for (const attribute of [...current.attributes]) {
      if (!replacement.hasAttribute(attribute.name)) current.removeAttribute(attribute.name);
    }
    setInnerHtmlIfChanged(current, replacement.innerHTML);
  }
  return true;
}

function refreshDebugSystemViews() {
  for (const view of document.querySelectorAll('[data-js-debug-system]')) {
    const scrollTop = view.scrollTop;
    const scrollLeft = view.scrollLeft;
    const focusKey = view.contains(document.activeElement) ? debugSystemFocusKey() : '';
    // A typed refusal is NOT a payload: it has no regions to update, so it takes the shell branch
    // below and `debugSystemInnerHtml` renders the state it was told.
    const payload = debugSystemSnapshotRefusal(jsDebugSystemState.payload) ? null : jsDebugSystemState.payload;
    const regions = view.querySelectorAll('[data-js-debug-system-region]');
    const panel = view.closest('.js-debug-panel');
    // First render, or a view whose shell is not the current one: build the whole shell. Every
    // later render replaces only the regions whose GENERATED html changed -- the cache holds what
    // was generated, never `region.innerHTML`, because the browser's own serialization of the same
    // markup differs and would make every region look changed on the next poll.
    if (!payload || regions.length !== DEBUG_SYSTEM_REGIONS.length) {
      if (debugGraphInteractionBelongsToPanel(panel)) {
        delete panel.dataset.jsDebugSystemChartRefreshPending;
        cancelDebugGraphSelection(panel);
      }
      view.innerHTML = debugSystemInnerHtml();
      seedDebugSystemRenderedRegions(view, payload);
    } else {
      for (const region of regions) {
        const html = debugSystemRegionHtml(String(region.dataset.jsDebugSystemRegion || ''), payload);
        if (debugSystemRenderedRegions.get(region) === html) continue;
        if (region.dataset.jsDebugSystemRegion === 'summary' && updateDebugSystemSummaryRegion(region, html)) {
          debugSystemRenderedRegions.set(region, html);
          continue;
        }
        if (region.dataset.jsDebugSystemRegion === 'chart' && debugGraphInteractionBelongsToPanel(panel)) {
          panel.dataset.jsDebugSystemChartRefreshPending = 'true';
          continue;
        }
        const openHeapStackDisclosures = new Set([...region.querySelectorAll('[data-heap-stack-disclosure][open]')].map(disclosure => disclosure.dataset.heapStackDisclosure));
        region.innerHTML = html;
        for (const disclosure of region.querySelectorAll('[data-heap-stack-disclosure]')) {
          if (openHeapStackDisclosures.has(disclosure.dataset.heapStackDisclosure)) disclosure.open = true;
        }
        debugSystemRenderedRegions.set(region, html);
      }
    }
    debugSystemRestoreFocus(view, focusKey);
    restoreElementScrollPosition(view, scrollTop, scrollLeft);
    view.setAttribute('aria-busy', jsDebugSystemState.inFlight ? 'true' : 'false');
  }
}

// Disclosure state lives OUTSIDE the DOM so a re-render cannot close a row the reader opened.
function toggleDebugSystemRosterRow(id) {
  const key = String(id || '');
  if (!key) return;
  if (jsDebugSystemRosterState.expanded.has(key)) jsDebugSystemRosterState.expanded.delete(key);
  else jsDebugSystemRosterState.expanded.add(key);
  refreshDebugSystemViews();
}

// The Advanced body, fetched ONLY while the reader has the disclosure open.
//
// LAZINESS IS THE POINT: the whole reason the backend split this half out is that transcript scans
// and top-N folds should not run on the five-second poll of a panel whose Advanced section is
// closed. Reading the route on every poll would move that work back onto the producer and undo the
// split, so the closed-disclosure early return below is load-bearing, not a nicety
// (tests/system_health_panel.test.js pins it).
//
// It is not a second poller: it has no interval of its own. `pollDebugSystemStatus` -- the one
// owner of the `debug-system` timer -- drives it, and `jsDebugSystemAdvancedPollMs` is the minimum
// age at which a re-read can produce different bytes.
async function pollDebugSystemAdvanced({force = false} = {}) {
  if (jsDebugSystemAdvancedState.inFlight || typeof apiFetchJsonQuiet !== 'function') return false;
  if (jsDebugSystemRosterState.advancedOpen !== true) return false;
  const age = Date.now() - jsDebugSystemAdvancedState.updatedAt;
  if (!force && jsDebugSystemAdvancedState.updatedAt > 0 && age < jsDebugSystemAdvancedPollMs) return false;
  jsDebugSystemAdvancedState.inFlight = true;
  jsDebugSystemAdvancedState.error = '';
  try {
    const payload = await apiFetchJsonQuiet('/api/system-status/advanced', {cache: 'no-store'});
    jsDebugSystemAdvancedState.payload = payload;
    // A refusal carries no body, so it does not start a cadence window: the next poll asks again.
    jsDebugSystemAdvancedState.updatedAt = debugSystemSnapshotRefusal(payload) ? 0 : Date.now();
    return true;
  } catch (error) {
    jsDebugSystemAdvancedState.error = userMessageText(error);
    jsDebugSystemAdvancedState.updatedAt = 0;
    return false;
  } finally {
    jsDebugSystemAdvancedState.inFlight = false;
    refreshDebugSystemViews();
  }
}

// How long until the next poll. A typed refusal is answered in half a second, not in five: the
// producer builds on demand, so the body the reader is waiting for normally exists well before the
// next scheduled poll. This is the NORMAL first read of the panel after any quiet period -- the
// slots are demand-gated -- not a rare cold-start edge case, so the panel would otherwise be blank
// for a full poll interval every time somebody opens it.
function debugSystemPollDelayMs() {
  if (debugSystemSnapshotRefusal(jsDebugSystemState.payload)) return jsDebugSystemRefusalPollMs;
  if (jsDebugSystemRosterState.advancedOpen === true && debugSystemSnapshotRefusal(jsDebugSystemAdvancedState.payload)) {
    return jsDebugSystemRefusalPollMs;
  }
  return jsDebugSystemPollMs;
}

async function pollDebugSystemStatus({force = false} = {}) {
  if (jsDebugSystemState.inFlight || typeof apiFetchJsonQuiet !== 'function') return false;
  if (!force && (debugRuntimeState.subTab !== 'system' || !jsDebugStatsPanelVisible())) return false;
  jsDebugSystemState.inFlight = true;
  jsDebugSystemState.error = '';
  refreshDebugSystemViews();
  try {
    jsDebugSystemState.payload = await apiFetchJsonQuiet('/api/system-status', {cache: 'no-store'});
    jsDebugSystemState.updatedAt = Date.now();
    // Same rows, same aggregate. The topbar triangle cannot disagree with the roster a reader is
    // looking at, because it is now told what that roster says the moment the roster changes.
    publishDebugSystemRosterHealth(jsDebugSystemState.payload);
    return true;
  } catch (error) {
    jsDebugSystemState.error = userMessageText(error);
    return false;
  } finally {
    jsDebugSystemState.inFlight = false;
    refreshDebugSystemViews();
    // Both reads ride the one poll: the Advanced fetch returns immediately unless its disclosure is
    // open and its retained body is old enough to have been replaced.
    await pollDebugSystemAdvanced();
    retimeDebugSystemPolling();
  }
}

// Re-arm the ONE `debug-system` timer at the delay the current state deserves. `resetRuntimeInterval`
// keeps the existing timer when the delay is unchanged, so calling this after every poll costs
// nothing on the steady path.
function retimeDebugSystemPolling() {
  if (debugRuntimeState.subTab !== 'system' || !jsDebugStatsPanelVisible()) return;
  resetRuntimeInterval('debug-system', () => { void pollDebugSystemStatus(); }, debugSystemPollDelayMs());
}

function syncDebugSystemPolling({pollNow = false} = {}) {
  if (debugRuntimeState.subTab !== 'system' || !jsDebugStatsPanelVisible()) {
    clearRuntimeInterval('debug-system');
    return;
  }
  // ONE arming site for the ONE timer, so the delay rule cannot drift between the two callers.
  retimeDebugSystemPolling();
  if (pollNow || !jsDebugSystemState.payload) void pollDebugSystemStatus({force: true});
}

function refreshDebugLogsViews() {
  for (const view of document.querySelectorAll('[data-js-debug-subview="logs"]')) {
    const list = view.querySelector('[data-js-debug-log-list]');
    const scrollTop = list?.scrollTop || 0;
    const rendered = document.createElement('div');
    rendered.innerHTML = debugLogsInnerHtml();
    const replacement = rendered.querySelector('[data-js-debug-log-list]');
    const currentError = view.querySelector('.js-debug-logs-error');
    const replacementError = rendered.querySelector('.js-debug-logs-error');
    if (replacementError) {
      if (currentError) currentError.replaceWith(replacementError);
      else list?.before(replacementError);
    } else {
      currentError?.remove();
    }
    if (replacement && list) list.replaceWith(replacement);
    else if (replacement) view.appendChild(replacement);
    if (replacement) replacement.scrollTop = scrollTop;
    for (const button of view.querySelectorAll('[data-js-debug-log-level]')) {
      const active = jsDebugLogsState.levels.has(String(button.dataset.jsDebugLogLevel || ''));
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }
}

async function pollDebugLogs({force = false} = {}) {
  if (jsDebugLogsState.inFlight || typeof apiFetchJsonQuiet !== 'function') return false;
  if (!force && (debugRuntimeState.subTab !== 'logs' || !jsDebugStatsPanelVisible())) return false;
  jsDebugLogsState.inFlight = true;
  jsDebugLogsState.error = '';
  refreshDebugLogsViews();
  try {
    const payload = await apiFetchJsonQuiet('/api/logs', {cache: 'no-store'});
    const envelope = jsDebugValidateServerLogEnvelope(payload);
    if (!envelope.ok) {
      // A malformed, missing-epoch, or envelope-inconsistent poll fails visibly and keeps the
      // last good snapshot rather than adopting an untrustworthy server response. Duplicate ids
      // are not a rejectable error: they are stored raw and de-duplicated at render time.
      jsDebugLogsState.error = envelope.reason;
      return false;
    }
    jsDebugLogsState.payload = redactDiagnosticValue(envelope.logs.slice(-500));
    jsDebugLogsState.serverEpoch = envelope.epoch;
    jsDebugLogsState.serverSequence = envelope.sequence;
    jsDebugLogsState.updatedAt = Date.now();
    return true;
  } catch (error) {
    jsDebugLogsState.error = userMessageText(error);
    return false;
  } finally {
    jsDebugLogsState.inFlight = false;
    refreshDebugLogsViews();
  }
}

function syncDebugLogsPolling({pollNow = false} = {}) {
  if (debugRuntimeState.subTab !== 'logs' || !jsDebugStatsPanelVisible()) {
    clearRuntimeInterval('debug-logs');
    return;
  }
  resetRuntimeInterval('debug-logs', () => { void pollDebugLogs(); }, jsDebugLogsPollMs);
  if (pollNow || !jsDebugLogsState.updatedAt) return pollDebugLogs({force: true});
}

function debugSubviewNoop() {}

function renderDebugEventsSubview(panel, options = {}) {
  const meta = panel.querySelector(`#meta-${cssEscape(debugPaneItemId)}`);
  if (meta) meta.textContent = debugMetaText();
  const counts = debugEventCounts();
  const values = {
    events: jsDebugEvents.length,
    api: counts.apiCalls,
    sse: counts.sseEvents,
    errors: counts.errors,
  };
  for (const [key, value] of Object.entries(values)) {
    const stat = panel.querySelector(`[data-js-debug-stat="${key}"]`);
    if (stat) stat.textContent = String(value);
  }
  const log = panel.querySelector('[data-js-debug-log]');
  if (!log) return;
  const text = jsDebugTextForClipboard();
  if (log.value === text) return;
  const anchor = debugLogScrollAnchor(log);
  log.value = text;
  restoreDebugLogScrollAnchor(log, anchor, {scrollToBottom: options.scrollLogToBottom === true});
}

function debugSubviewDescriptor({id, html, render = debugSubviewNoop, bind = debugSubviewNoop, activate = debugSubviewNoop, deactivate = debugSubviewNoop, relocalize = debugSubviewNoop}) {
  return Object.freeze({id, html, render, bind, activate, deactivate, relocalize});
}

const DEBUG_SUBVIEWS = Object.freeze([
  debugSubviewDescriptor({
    id: 'logs',
    html: () => `<div class="js-debug-subview js-debug-logs-view" ${debugSubViewAttrs('logs')}>${debugLogsInnerHtml()}</div>`,
    render: () => refreshDebugLogsViews(),
    activate: ({pollNow = false} = {}) => syncDebugLogsPolling({pollNow}),
    deactivate: () => clearRuntimeInterval('debug-logs'),
  }),
  debugSubviewDescriptor({
    id: 'system',
    html: () => `<div class="js-debug-subview js-debug-system-view" data-js-debug-system ${debugSubViewAttrs('system')}>${debugSystemInnerHtml()}</div>`,
    activate: ({pollNow = false} = {}) => syncDebugSystemPolling({pollNow}),
    deactivate: () => clearRuntimeInterval('debug-system'),
  }),
  debugSubviewDescriptor({
    id: 'events',
    html: debugEventsSubviewHtml,
    render: renderDebugEventsSubview,
  }),
  debugSubviewDescriptor({
    id: 'graph',
    html: () => `<div class="js-debug-subview js-debug-graph-view" ${debugSubViewAttrs('graph')}>${debugGraphHtml()}</div>`,
    render: (panel, options = {}) => refreshDebugGraphElement(panel.querySelector('[data-js-debug-graph]'), options),
    bind: panel => {
      bindDebugCostSummaryTabButtons(panel.querySelector('[data-js-debug-graph]'));
    },
    activate: ({forceAgentStatus = true} = {}) => {
      void refreshDebugStatsAgentStatus({force: forceAgentStatus});
      return syncDebugGraphLiveTicker();
    },
    deactivate: () => syncDebugGraphLiveTicker(),
  }),
  debugSubviewDescriptor({
    id: 'cost',
    html: () => `<div class="js-debug-subview js-debug-cost-view" ${debugSubViewAttrs('cost')}><div class="preferences-scroll js-yocost-scroll"></div></div>`,
    render: renderYoCostPanel,
    activate: () => {
      renderYoCostPanels({force: true});
      if (jsDebugPricingRefreshState.inFlight) scheduleDebugCostPricingStatusRefresh();
      syncDebugGraphLiveTicker();
    },
    deactivate: () => {
      disposeDebugPricingRefreshLifecycle('cost-subtab-deactivated');
      syncDebugGraphLiveTicker();
    },
    relocalize: panel => renderYoCostPanel(panel, {force: true}),
  }),
]);

function debugSubview(id) {
  return DEBUG_SUBVIEWS.find(view => view.id === id);
}

function debugPanelSubviewDescriptors() {
  return DEBUG_SUBVIEWS;
}

function syncDebugSubviewActivation({pollNow = false, forceAgentStatus = true} = {}) {
  for (const view of debugPanelSubviewDescriptors()) {
    if (view.id !== debugRuntimeState.subTab) view.deactivate();
  }
  return debugSubview(debugRuntimeState.subTab).activate({pollNow, forceAgentStatus});
}

function debugPanelHtml() {
  return `
    ${debugSubTabsHtml()}
    ${['graph', 'cost', 'events', 'system', 'logs'].map(id => debugSubview(id).html()).join('\n    ')}`;
}

function relocalizeDebugPanelChrome(panel = document.getElementById(panelDomId(debugPaneItemId))) {
  const result = relocalizeVirtualPanelChrome(panel, t('tab.debug'));
  for (const view of debugPanelSubviewDescriptors()) view.relocalize(panel);
  return result;
}

function yoCostPanelHtml() {
  if (jsDebugAgentHistoryRefill?.busy()) return `${jsDebugAgentHistoryRefill.html(false)}${jsDebugAgentHistoryRefill.waitHtml()}`;
  const nowMs = Date.now();
  const buckets = debugGraphDisplayBuckets(nowMs);
  const tokenGroups = jsDebugGraphChartGroups.filter(group => group.key === 'agentTokens' || group.key === 'modelTokens');
  const charts = buckets.length
    ? debugGraphSvgHtml(buckets, debugGraphSeriesData(buckets), tokenGroups, nowMs, {patternScope: 'cost'})
    : `<div class="js-debug-graph-empty">${esc(t('debug.empty'))}</div>`;
  const costReport = jsDebugCurrentCostReport;
  const refreshedAtMs = Math.max(Number(jsDebugStatsPollState.lastSampleAtMs) || 0, Number(jsDebugPricingRefreshState.lastRequestedAtMs) || 0);
  const ageSeconds = refreshedAtMs > 0 ? Math.max(0, Math.floor((nowMs - refreshedAtMs) / 1000)) : null;
  const age = ageSeconds === null ? t('common.notAvailable') : relativeTimeFormat(ageSeconds);
  const refreshLabel = debugGraphCostText('common.refresh', 'Refresh');
  const refresh = readOnlyMode ? '' : `<button type="button" class="js-debug-cost-refresh control-active-hover" data-js-debug-cost-refresh${jsDebugPricingRefreshState.inFlight ? ' disabled aria-busy="true"' : ''}>${esc(jsDebugPricingRefreshState.inFlight ? `${refreshLabel}…` : refreshLabel)}</button>`;
  const ageLabel = debugGraphCostText('debug.cost.lastRefreshed', `Last refreshed ${age}`, {time: age});
  // The YO!cost chart area carries the ONE shared history loading overlay so a
  // range/resolution change dims it and centers "Loading…" exactly like
  // YO!stats. It deliberately is NOT a [data-js-debug-graph] surface (those get
  // rebuilt with YO!stats content by the graph-refresh loops); the readiness
  // sync toggles this overlay through its own targeted pass.
  const chartArea = `<div class="js-yocost-chart-area" data-js-yocost-chart-area data-js-debug-history-state="${esc(jsDebugHistoryReadinessStateName())}">${charts}${debugGraphHistoryOverlayHtml()}</div>`;
  return `<div class="js-yocost-graphs" data-js-yocost-graphs><div class="js-yocost-controls" data-js-yocost-data-age><span data-js-yocost-data-age-label>${esc(ageLabel)}</span>${debugGraphLayoutControlsHtml()}${refresh}${debugGraphRangeResolutionControlsHtml(nowMs)}</div>${chartArea}</div>${debugGraphCostReportHtml(costReport, debugGraphDomain(nowMs))}`;
}

function openYoCostTranscriptPreview(event) {
  const link = event.target?.closest?.('[data-js-debug-cost-transcript-path]');
  if (!link) return false;
  event.preventDefault();
  const path = debugGraphCostTranscriptPath({transcript: link.dataset.jsDebugCostTranscriptPath});
  if (!path) return true;
  Promise.resolve(openFileInEditor(path, basenameOf(path), {viewMode: 'preview', userInitiated: true}))
    .catch(() => emitNotification('previewOpen', {item: fileEditorItemFor(path), title: t('preview.openFailed', {path}), className: 'attention-alert toast'}));
  return true;
}

function debugCostAgeRefreshDelayMs(randomValue = Math.random()) {
  return 3000 + Math.floor(Math.max(0, Math.min(1, Number(randomValue) || 0)) * 7000);
}

function jsDebugCostSubviewVisible() {
  return typeof document !== 'undefined'
    && document.visibilityState !== 'hidden'
    && debugRuntimeState.subTab === 'cost'
    && itemIsActivePaneTab(debugPaneItemId);
}

function renderYoCostPanel(panel, {force = false} = {}) {
  if (dragState.item != null) {
    jsDebugRenderForce ||= force;
    jsDebugRenderDragDeferred = true;
    return false;
  }
  const nowMs = Date.now();
  if (!panel || !jsDebugCostSubviewVisible()) return false;
  if (!force && nowMs < jsDebugCostPanelNextRefreshAtMs) return false;
  const recentlyScrolled = nowMs - Number(panel.dataset.jsDebugCostLastScrollMs || 0) < 1000;
  if (debugGraphInteractionBelongsToPanel(panel) || recentlyScrolled) {
    panel.dataset.jsDebugGraphRefreshPending = 'true';
    return false;
  }
  const body = panel.querySelector('[data-js-debug-subview="cost"]');
  reconcilePanelBody({
    body,
    html: `<div class="preferences-scroll js-yocost-scroll">${yoCostPanelHtml()}</div>`,
    anchors: [
      elementScrollAnchor('.js-yocost-scroll'),
      keyedScrollAnchor('.js-debug-cost-table-wrap [data-js-debug-cost-table]'),
      keyedDetailsOpenAnchor('.js-debug-cost-agent-row[data-js-debug-cost-agent-key]'),
    ],
  });
  delete panel.dataset.jsDebugGraphRefreshPending;
  commitJsDebugCurrentStatsPaint();
  const delayMs = debugCostAgeRefreshDelayMs();
  jsDebugCostPanelNextRefreshAtMs = nowMs + delayMs;
  jsDebugCostAgeNextRefreshAtMs = nowMs + delayMs;
  syncDebugGraphLiveTicker();
  return true;
}

function renderYoCostPanels(options = {}) {
  let rendered = false;
  for (const panel of document.querySelectorAll('.js-debug-panel')) {
    rendered = renderYoCostPanel(panel, options) || rendered;
  }
  return rendered;
}

function refreshDebugGraphSurfaces({force = true} = {}) {
  for (const graph of document.querySelectorAll('[data-js-debug-graph]')) {
    refreshDebugGraphElement(graph, {force});
  }
  renderYoCostPanels({force});
  if (typeof refreshDebugSystemViews === 'function') refreshDebugSystemViews();
}

function createDebugPanel() {
  enableDebugMode();
  const panel = createFramedPanel({
    item: debugPaneItemId,
    className: 'panel js-debug-panel',
    frame: {
      headClass: 'preferences-panel-head',
      controlsHtml: virtualPanelInnerControlsHtml(debugPaneItemId),
      afterHeadHtml: `<div class="pane-info-bar panel-detail-row">
        <div class="pane-info-bar-copy panel-copy">
          <div id="panel-tab-${debugPaneItemId}" class="panel-session-label"><span class="session-button-dir">${esc(t('tab.debug'))}</span></div>
          <div id="meta-${debugPaneItemId}" class="pane-info-bar-meta meta">${esc(debugMetaText())}</div>
        </div>
        ${panelDetailCloseButtonHtml(debugPaneItemId)}
      </div>`,
      bodyClass: 'preferences-body js-debug-body',
      bodyHtml: `<div class="preferences-scroll js-debug-scroll">${debugPanelHtml()}</div>`,
    },
    bind: bindDebugPanel,
  });
  // `debugPanelHtml` above just wrote the six Daemons regions. Record what it wrote, or the first
  // poll after this panel appears replaces every one of them for no change at all.
  seedDebugSystemRenderedRegions(panel);
  return panel;
}

function debugLogScrollAnchor(log) {
  if (!log) return null;
  const scrollTop = Number(log.scrollTop) || 0;
  const maxScroll = Math.max(0, Number(log.scrollHeight) - Number(log.clientHeight));
  return {
    scrollTop,
    scrollLeft: Number(log.scrollLeft) || 0,
    nearBottom: maxScroll - scrollTop <= 20,
    selectionStart: Number(log.selectionStart),
    selectionEnd: Number(log.selectionEnd),
  };
}

function restoreDebugLogScrollAnchor(log, anchor, {scrollToBottom = false} = {}) {
  if (!log || !anchor) return;
  if (Number.isFinite(anchor.selectionStart) && Number.isFinite(anchor.selectionEnd)) {
    try { log.setSelectionRange(anchor.selectionStart, anchor.selectionEnd); } catch (_) {}
  }
  // Restoring a textarea selection can scroll the caret into view, so position
  // restoration must be last to preserve a reader who is above the tail.
  log.scrollTop = scrollToBottom || anchor.nearBottom ? log.scrollHeight : anchor.scrollTop;
  log.scrollLeft = anchor.scrollLeft;
}

function renderDebugPanels(options = {}) {
  if (dragState.item != null) return;
  for (const panel of document.querySelectorAll('.js-debug-panel')) {
    const body = panel.querySelector('.js-debug-body');
    if (body && (options.force === true || !body.querySelector('[data-js-debug-log]'))) {
      if (debugGraphInteractionBelongsToPanel(panel)) cancelDebugGraphSelection(panel);
      reconcilePanelBody({
        body,
        html: `${panelToastStackHtml(debugPaneItemId)}<div class="preferences-scroll js-debug-scroll">${debugPanelHtml()}</div>`,
        anchors: [
          elementScrollAnchor('.js-debug-scroll'),
          keyedScrollAnchor('.js-debug-cost-table-wrap [data-js-debug-cost-table]'),
          {
            capture: root => debugLogScrollAnchor(root.querySelector('[data-js-debug-log]')),
            restore: (root, value) => restoreDebugLogScrollAnchor(root.querySelector('[data-js-debug-log]'), value, {scrollToBottom: options.scrollLogToBottom === true}),
          },
        ],
        // Same contract as `createDebugPanel`: record the six Daemons regions just written.
        afterReplace: seedDebugSystemRenderedRegions,
      });
    }
    refreshDebugPanelFromEvents(panel, options);
    bindDebugPanel(panel);
  }
  if (typeof refreshPanePopouts === 'function') refreshPanePopouts(debugPaneItemId);
}

function refreshDebugPanelsFromEvents(options = {}) {
  if (dragState.item != null) {
    jsDebugRenderForce ||= options.force === true;
    jsDebugRenderDragDeferred = true;
    return;
  }
  for (const panel of document.querySelectorAll('.js-debug-panel')) {
    refreshDebugPanelFromEvents(panel, options);
  }
  if (typeof refreshPanePopouts === 'function') refreshPanePopouts(debugPaneItemId);
}

function refreshDebugPanelFromEvents(panel, options = {}) {
  if (!panel) return;
  applyDebugSubTab(panel);
  for (const view of debugPanelSubviewDescriptors()) view.render(panel, options);
}

function syncDebugGraphControls(graph, nowMs = Date.now()) {
  if (!graph) return;
  const options = debugGraphAvailableRangeOptions(nowMs);
  const domain = debugGraphDomain(nowMs);
  const zoomed = debugGraphZoomDomainValid();
  const slider = graph.querySelector('[data-js-debug-range-slider]');
  if (slider) {
    slider.max = String(Math.max(0, options.length - 1));
    slider.value = String(jsDebugGraphRangeOptionIndex(activeJsDebugGraphRangeSeconds(nowMs), nowMs));
    slider.disabled = zoomed;
    slider.setAttribute('aria-disabled', zoomed ? 'true' : 'false');
  }
  const rangeLabel = graph.querySelector('[data-js-debug-range-label]');
  if (rangeLabel) {
    rangeLabel.textContent = zoomed ? debugGraphCompactRangeText(domain) : jsDebugGraphRangeLabel(debugRuntimeState.graphRangeSeconds, nowMs);
    rangeLabel.classList.toggle('js-debug-range-label--zoomed', zoomed);
    rangeLabel.title = zoomed ? debugGraphCostRangeText(domain) : '';
  }
  const rangeControl = graph.querySelector('[data-js-debug-range-control]');
  let reset = rangeControl?.querySelector('[data-js-debug-zoom-reset]');
  let prefix = rangeControl?.querySelector('.js-debug-range-prefix');
  if (zoomed && rangeControl && !reset) {
    reset = makeButton({
      className: 'js-debug-zoom-reset',
      dataset: {jsDebugZoomReset: ''},
      label: debugGraphZoomResetLabel(),
    });
    rangeControl.prepend(reset);
  } else if (!zoomed) {
    reset?.remove();
  }
  if (zoomed) {
    prefix?.remove();
  } else if (rangeControl && !prefix) {
    prefix = document.createElement('span');
    prefix.className = 'js-debug-range-prefix';
    prefix.setAttribute('aria-hidden', 'true');
    prefix.textContent = debugGraphRangePrefixText();
    rangeControl.insertBefore(prefix, slider || rangeControl.firstChild);
  }
  graph.querySelectorAll('[data-js-debug-chart-layout]').forEach(button => {
    button.setAttribute('aria-pressed', Number(button.dataset.jsDebugChartLayout) === debugRuntimeState.graphChartLayout ? 'true' : 'false');
  });
  graph.querySelectorAll('[data-js-debug-chart-toggle]').forEach(toggle => {
    toggle.checked = debugGraphChartVisible(toggle.dataset.jsDebugChartToggle);
  });
  const resolution = graph.querySelector('[data-js-debug-resolution]');
  const expectedHost = document.createElement('div');
  expectedHost.innerHTML = debugGraphResolutionLabelHtml(nowMs);
  const expectedResolution = expectedHost.firstElementChild;
  if (resolution && expectedResolution) {
    resolution.dataset.jsDebugResolutionSeconds = expectedResolution.dataset.jsDebugResolutionSeconds;
    const select = resolution.querySelector('[data-js-debug-resolution-override]');
    const expectedSelect = expectedResolution.querySelector('[data-js-debug-resolution-override]');
    if (select && expectedSelect && document.activeElement !== select && select.innerHTML !== expectedSelect.innerHTML) select.innerHTML = expectedSelect.innerHTML;
    if (select && expectedSelect && document.activeElement !== select) select.value = expectedSelect.value;
    const firstText = [...resolution.childNodes].find(node => node.nodeType === 3);
    const expectedText = [...expectedResolution.childNodes].find(node => node.nodeType === 3);
    if (firstText && expectedText) firstText.textContent = expectedText.textContent;
  }
}

function preserveDebugGraphBodyControls(graph, nextBody) {
  const selectors = ['[data-js-debug-chart-close]'];
  for (const selector of selectors) {
    const currentByKey = new Map([...graph.querySelectorAll(selector)].map(control => [
      control.dataset.jsDebugChartClose,
      control,
    ]));
    for (const replacement of nextBody.querySelectorAll(selector)) {
      const key = replacement.dataset.jsDebugChartClose;
      const current = currentByKey.get(key);
      if (!current) continue;
      for (const attribute of [...replacement.attributes]) current.setAttribute(attribute.name, attribute.value);
      for (const attribute of [...current.attributes]) {
        if (!replacement.hasAttribute(attribute.name)) current.removeAttribute(attribute.name);
      }
      replacement.replaceWith(current);
    }
  }
}

function debugCostAgeLabels() {
  if (!jsDebugCostSubviewVisible()) return [];
  return [...document.querySelectorAll('[data-js-yocost-data-age-label]')].filter(label => !label.closest('[hidden]') && label.getClientRects().length > 0);
}

function debugCostAgeLabelText(nowMs = Date.now()) {
  const refreshedAtMs = Math.max(Number(jsDebugStatsPollState.lastSampleAtMs) || 0, Number(jsDebugPricingRefreshState.lastRequestedAtMs) || 0);
  const ageSeconds = refreshedAtMs > 0 ? Math.max(0, Math.floor((nowMs - refreshedAtMs) / 1000)) : null;
  const age = ageSeconds === null ? t('common.notAvailable') : relativeTimeFormat(ageSeconds);
  return debugGraphCostText('debug.cost.lastRefreshed', `Last refreshed ${age}`, {time: age});
}

function refreshDebugCostAgeLabels(nowMs = Date.now()) {
  if (nowMs < jsDebugCostAgeNextRefreshAtMs) return false;
  const labels = debugCostAgeLabels();
  jsDebugCostAgeNextRefreshAtMs = nowMs + debugCostAgeRefreshDelayMs();
  if (!labels.length) return false;
  const text = debugCostAgeLabelText(nowMs);
  labels.forEach(label => { label.textContent = text; });
  return true;
}

function debugGraphSlideIntervalMs(resolutionMs) {
  return Number(resolutionMs) <= 1000 ? 1000 : 5000;
}

function debugGraphSlidingAxisActive() {
  // Live ranges up to 1h advance continuously with the wall clock so the axis
  // slides and content drifts left even between (up to 60s) data ticks. Coarser
  // (>1h) ranges and fixed historical zooms are static by design; a hidden document or
  // hidden panel is not static but simply does not repaint until it is shown again.
  return !debugGraphZoomDomainValid() && debugRuntimeState.graphRangeSeconds <= jsDebugGraphSlideMaxRangeSeconds;
}

function debugGraphLiveTickerNextDueMs(nowMs = Date.now()) {
  const slidingActive = jsDebugStatsPanelVisible() && debugGraphSlidingAxisActive();
  const intervalMs = slidingActive ? debugGraphSlideIntervalMs(debugGraphDisplayResolutionMs(debugGraphDomain(nowMs), 0, nowMs)) : Infinity;
  const nextSlideMs = slidingActive ? Math.ceil((nowMs + 1) / intervalMs) * intervalMs : Infinity;
  const nextAgeMs = jsDebugCostSubviewVisible() ? jsDebugCostAgeNextRefreshAtMs || nowMs : Infinity;
  return Math.min(nextSlideMs, nextAgeMs);
}

function debugGraphLiveTickerNeeded() {
  return (jsDebugStatsPanelVisible() && debugGraphSlidingAxisActive()) || jsDebugCostSubviewVisible();
}

function debugGraphSlideLiveViews(nowMs = Date.now()) {
  // Re-render each visible live graph at most once per slide interval so the
  // plot and x-axis move in the same repaint. One-second data slides every second;
  // coarser data slides every five seconds without inventing extra data ticks.
  const resolutionMs = debugGraphDisplayResolutionMs(debugGraphDomain(nowMs), 0, nowMs);
  const slideIntervalMs = debugGraphSlideIntervalMs(resolutionMs);
  for (const graph of document.querySelectorAll('[data-js-debug-graph]')) {
    if (graph.offsetParent === null) continue;
    const renderedAt = Number(graph.dataset.jsDebugGraphRenderedAt);
    if (Number.isFinite(renderedAt) && nowMs - renderedAt < slideIntervalMs) continue;
    refreshDebugGraphElement(graph, {force: true});
  }
}

function stopDebugGraphLiveTicker() {
  if (jsDebugGraphLiveTimer) debugGraphLifecycleScope().release('live-ticker', jsDebugGraphLiveTimer);
  jsDebugGraphLiveTimer = 0;
}

function debugGraphLiveTimerTick(scope = debugGraphLifecycleScope(), timer = jsDebugGraphLiveTimer) {
  if (!scope.current() || jsDebugGraphLiveTimer !== timer) return;
  scope.relinquish('live-ticker', timer);
  jsDebugGraphLiveTimer = 0;
  if (typeof document === 'undefined' || document.visibilityState === 'hidden') return;
  const nowMs = Date.now();
  refreshDebugCostAgeLabels(nowMs);
  if (debugGraphSlidingAxisActive()) debugGraphSlideLiveViews(nowMs);
  syncDebugGraphLiveTicker();
}

function syncDebugGraphLiveTicker() {
  if (typeof document === 'undefined' || document.visibilityState === 'hidden' || !debugGraphLiveTickerNeeded()) {
    stopDebugGraphLiveTicker();
    return;
  }
  if (jsDebugGraphLiveTimer) return;
  const scope = debugGraphLifecycleScope();
  const timer = setTimeout(() => debugGraphLiveTimerTick(scope, timer), Math.max(0, debugGraphLiveTickerNextDueMs() - Date.now()));
  jsDebugGraphLiveTimer = timer;
  scope.ownTimer('live-ticker', timer);
}

function flushDeferredDebugGraphRefresh(graph) {
  if (!graph || graph.dataset.jsDebugGraphRefreshPending !== 'true') return false;
  delete graph.dataset.jsDebugGraphRefreshPending;
  return refreshDebugGraphElement(graph, {force: true});
}

function refreshDebugGraphElement(graph, {force = false} = {}) {
  if (!graph) return false;
  if (debugGraphInteractionBelongsToPanel(graph.closest('.js-debug-panel'))) {
    graph.dataset.jsDebugGraphRefreshPending = 'true';
    return false;
  }
  const nowMs = Date.now();
  const lastRenderedAt = Number(graph.dataset.jsDebugGraphRenderedAt);
  if (!force && Number.isFinite(lastRenderedAt) && nowMs - lastRenderedAt < jsDebugGraphRefreshMs) return false;
  const perf = clientPerfStart('statsHistoryRender');
  const scrollOwner = graph.closest('.js-debug-graph-view');
  const panel = graph.closest('.js-debug-panel');
  const pendingScroll = panel ? jsDebugGraphPendingScrollRestore.get(panel) : null;
  const scrollTop = pendingScroll?.top ?? scrollOwner?.scrollTop ?? 0;
  const scrollLeft = pendingScroll?.left ?? scrollOwner?.scrollLeft ?? 0;
  try {
    graph.className = debugGraphClassName(nowMs);
    let body = graph.querySelector('[data-js-debug-graph-body]');
    if (!body) {
      graph.innerHTML = debugGraphInnerHtml(nowMs);
      body = graph.querySelector('[data-js-debug-graph-body]');
    } else {
      const nextBody = document.createElement('div');
      nextBody.innerHTML = debugGraphBodyHtml(nowMs);
      preserveDebugGraphBodyControls(graph, nextBody);
      body.replaceChildren(...nextBody.childNodes);
    }
    syncDebugGraphControls(graph, nowMs);
    bindDebugCostSummaryTabButtons(graph);
    graph.dataset.jsDebugGraphRenderedAt = String(nowMs);
    graph.dataset.jsDebugHistoryState = jsDebugHistoryReadinessStateName();
    graph.setAttribute('aria-busy', jsDebugHistoryReadinessBusy() ? 'true' : 'false');
    commitJsDebugCurrentStatsPaint();
    graph.dataset.jsDebugStatsGenerationKey = String(jsDebugCurrentStatsClientState.paintedGenerationKey || '');
    delete graph.dataset.jsDebugGraphRefreshPending;
    if (typeof scheduleAgentWindowActivityAnimationSync === 'function') scheduleAgentWindowActivityAnimationSync(graph);
    resolveDebugGraphResolutionChange(jsDebugHistoryReadiness, {painted: true});
    syncDebugGraphLiveTicker();
    // The graph replacement is synchronous. A deferred replay would read layout
    // again on the next frame and can compete with newer native scrolling.
    writeOwnedElementScroll(scrollOwner, {top: scrollTop, left: scrollLeft}, 'debug-graph-render-restore');
    if (panel && scrollOwner) {
      const maxTop = Math.max(0, scrollOwner.scrollHeight - scrollOwner.clientHeight);
      const maxLeft = Math.max(0, scrollOwner.scrollWidth - scrollOwner.clientWidth);
      if (scrollTop > maxTop + 1 || scrollLeft > maxLeft + 1) {
        // A server-owner refresh can temporarily remove the chart body. Keep the reader's
        // position until the replacement history makes that position reachable again.
        jsDebugGraphPendingScrollRestore.set(panel, {top: scrollTop, left: scrollLeft});
      } else {
        jsDebugGraphPendingScrollRestore.delete(panel);
      }
    }
  } finally {
    clientPerfEnd(perf);
  }
  return true;
}

function bindDebugCostSummaryTabButtons(graph) {
  if (!graph) return;
  graph.querySelectorAll('[data-js-debug-cost-details]').forEach(anchor => {
    bindOnce(anchor, 'debug-cost-details', () => {
      const handleClick = event => {
      event.preventDefault();
      void Promise.resolve(selectSession(debugPaneItemId, {userInitiated: true}))
        .then(() => setDebugSubTab('cost'));
      };
      anchor.addEventListener('click', handleClick);
      return () => anchor.removeEventListener('click', handleClick);
    });
  });
}

function applyDebugSubTab(panel) {
  if (!panel) return;
  panel.querySelectorAll('[data-js-debug-subtab]').forEach(button => {
    const active = normalizedJsDebugSubTab(button.dataset.jsDebugSubtab) === debugRuntimeState.subTab;
    button.classList.toggle(CLS.active, active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  panel.querySelectorAll('[data-js-debug-subview]').forEach(view => {
    const active = normalizedJsDebugSubTab(view.dataset.jsDebugSubview) === debugRuntimeState.subTab;
    view.hidden = !active;
  });
}

function setDebugSubTab(tab) {
  if (jsDebugGraphRangeSliderInteraction) completeDebugGraphRangeSliderInteraction(jsDebugGraphRangeSliderInteraction.panel);
  loadJsDebugStatsUiPreferences();
  debugRuntimeState.subTab = normalizedJsDebugSubTab(tab);
  saveJsDebugStatsUiPreferences();
  for (const panel of document.querySelectorAll('.js-debug-panel')) applyDebugSubTab(panel);
  return syncDebugSubviewActivation({pollNow: true});
}

function requestJsDebugHistoryForCurrentDomain({retry = false, forceGraphRefresh = true} = {}) {
  if (!jsDebugStatsPanelVisible()) return false;
  if (jsDebugGraphExactResolutionEnabled) {
    const client = ensureJsDebugCurrentStatsClient();
    const selection = jsDebugCurrentStatsSelection();
    const currentSelection = client?.controller?.()?.selection?.();
    const cachedSelection = client?.controller?.()?.generation?.()
      && Number(currentSelection?.range_seconds) === Number(selection.rangeSeconds)
      && String(currentSelection?.resolution) === String(selection.resolution);
    if (!retry && cachedSelection) {
      syncJsDebugCurrentStatsClient();
      return false;
    }
    const domain = debugGraphDomain();
    beginJsDebugHistoryReadiness(Math.max(0, Math.floor(domain.startMs / 1000)), {
      targetStartSeconds: Math.max(0, Math.floor(domain.startMs / 1000)),
      targetEndSeconds: Math.max(1, Math.ceil(domain.endMs / 1000)),
      requestedEndSeconds: Math.max(1, Math.ceil(domain.endMs / 1000)),
      requestedResolutionSeconds: jsDebugRequestedHistoryResolutionSeconds(),
      retry,
    });
    return syncJsDebugCurrentStatsClient({select: true});
  }
  const domain = debugGraphDomain();
  const requestedStartSeconds = Math.max(0, Math.floor(domain.startMs / 1000));
  const requestedDomainEndSeconds = Math.max(requestedStartSeconds + 1, Math.ceil(domain.endMs / 1000));
  const requestedResolutionSeconds = jsDebugRequestedHistoryResolutionSeconds();
  const coverageResolutionSeconds = jsDebugHistoryCoverageResolutionSeconds(requestedStartSeconds, requestedResolutionSeconds);
  if (!retry && !jsDebugHistoryCoverageNeedsRefresh(requestedStartSeconds, requestedDomainEndSeconds, coverageResolutionSeconds)) return false;
  const state = jsDebugHistoryReadiness;
  if (!retry && jsDebugHistoryReadinessErrorLike(state) && !jsDebugHistoryAutoRetryDue(state)) return false;
  const currentRequestMatches = jsDebugHistoryReadinessBusy(state)
    && Number(state.requestedRangeSeconds) === Number(debugRuntimeState.graphRangeSeconds)
    && Number(state.targetStartSeconds) === Number(requestedStartSeconds)
    && Number(state.targetEndSeconds) === Number(requestedDomainEndSeconds)
    && Number(state.requestedResolutionSeconds) === Number(coverageResolutionSeconds);
  if (!currentRequestMatches || retry) {
    const requestWindow = jsDebugHistoryRequestWindow(requestedStartSeconds, requestedDomainEndSeconds, coverageResolutionSeconds);
    beginJsDebugHistoryReadiness(requestWindow.startSeconds, {
      targetStartSeconds: requestedStartSeconds,
      targetEndSeconds: requestedDomainEndSeconds,
      requestedEndSeconds: requestWindow.endSeconds,
      requestedResolutionSeconds: coverageResolutionSeconds,
      retry,
    });
  }
  armJsDebugStatsPolling({pollNow: true, forceGraphRefresh});
  return true;
}

function setDebugGraphRange(value, {render = true} = {}) {
  loadJsDebugStatsUiPreferences();
  jsDebugGraphZoomDomain = null;
  debugRuntimeState.graphRangeSeconds = normalizedJsDebugGraphRange(value);
  debugRuntimeState.graphResolutionOverrideSeconds = debugGraphDefaultResolutionForRange(
    debugRuntimeState.graphRangeSeconds,
  );
  activeJsDebugGraphRangeSeconds();
  saveJsDebugStatsUiPreferences();
  if (!render) return;
  syncJsDebugStatsDeliveryMode();
  const requestedStartSeconds = Math.max(0, Math.floor(debugGraphDomain().startMs / 1000));
  // An explicit range action is also an explicit retry. Do not let an old
  // automatic-retry backoff make a newly requested domain appear ready while
  // no request is queued.
  const requestedHistory = requestJsDebugHistoryForCurrentDomain({retry: jsDebugHistoryReadiness.phase === 'error'});
  if (!requestedHistory && (jsDebugHistoryReadinessBusy() || jsDebugHistoryReadiness.phase === 'error')) {
    setJsDebugHistoryReadiness('ready', {
      requestedRangeSeconds: debugRuntimeState.graphRangeSeconds,
      requestedStartSeconds,
      attemptCount: 0,
      error: '',
      generation: Number(jsDebugHistoryReadiness.generation || 0) + 1,
    });
  }
  refreshDebugGraphSurfaces();
}

function setDebugGraphResolutionOverride(value) {
  loadJsDebugStatsUiPreferences();
  const previousSeconds = Number(debugRuntimeState.graphResolutionOverrideSeconds) || 0;
  const seconds = Math.max(0, Number(value) || 0);
  const normalized = normalizedDebugGraphResolutionOverrideSeconds(seconds, debugGraphDomain(), Date.now());
  debugRuntimeState.graphResolutionOverrideSeconds = normalized;
  saveJsDebugStatsUiPreferences();
  // Immediate ≤1-frame acknowledgement: the control + Resolution label reflect the target
  // value now, before any fetch resolves.
  refreshDebugGraphSurfaces();
  if (normalized === previousSeconds) {
    clearDebugGraphPendingResolutionChange({hideOverlay: jsDebugHistoryReadiness.phase === 'ready'});
    return;
  }
  // Cached/instant path: when the domain's buckets are already client-side (the common
  // case, since a resolution change is an in-memory re-aggregation) no fetch is needed and
  // the swap is instant with no overlay. Only when the change genuinely needs finer/coarser
  // history do we show the shared dimmed loading overlay over the still-visible old data and
  // arm a generation-guarded revert-on-failure.
  //
  const fetching = requestJsDebugHistoryForCurrentDomain();
  if (!fetching) {
    clearDebugGraphPendingResolutionChange({hideOverlay: jsDebugHistoryReadiness.phase === 'ready'});
    return;
  }
  clearDebugGraphPendingResolutionChange();
  const pending = {
    previousSeconds,
    targetSeconds: normalized,
    rangeSeconds: Number(debugRuntimeState.graphRangeSeconds),
    requestedResolutionSeconds: Number(jsDebugHistoryReadiness.requestedResolutionSeconds),
    targetStartSeconds: Number(jsDebugHistoryReadiness.targetStartSeconds),
    targetEndSeconds: Number(jsDebugHistoryReadiness.targetEndSeconds),
    armedGeneration: Number(jsDebugHistoryReadiness.generation || 0),
    armedAtMs: performanceNow(),
    watchdogTimer: null,
  };
  jsDebugGraphPendingResolutionChange = pending;
  pending.watchdogTimer = setTimeout(() => {
    if (jsDebugGraphPendingResolutionChange !== pending) return;
    resolveDebugGraphResolutionChange(jsDebugHistoryReadiness, {painted: true, watchdog: true});
  }, jsDebugGraphResolutionWatchdogMs);
  // An explicit user action must acknowledge within a frame, so surface the shared overlay
  // immediately rather than after the older-load debounce that avoids flashing on passive
  // tail repairs.
  jsDebugHistoryReadiness.overlayVisible = true;
  clearJsDebugHistoryOverlayTimer();
  syncJsDebugHistoryReadinessSurfaces();
}

function clearDebugGraphPendingResolutionChange({hideOverlay = false} = {}) {
  const pending = jsDebugGraphPendingResolutionChange;
  if (pending && pending.watchdogTimer !== null && typeof clearTimeout === 'function') clearTimeout(pending.watchdogTimer);
  jsDebugGraphPendingResolutionChange = null;
  if (!hideOverlay) return;
  jsDebugHistoryReadiness.overlayVisible = false;
  syncJsDebugHistoryReadinessSurfaces();
}

function debugGraphResolutionChangeDataSatisfied(pending, state) {
  if (!pending || state?.phase !== 'ready') return false;
  if (Number(state.generation) < Number(pending.armedGeneration)) return false;
  if (Number(debugRuntimeState.graphResolutionOverrideSeconds) !== Number(pending.targetSeconds)) return false;
  if (Number(debugRuntimeState.graphRangeSeconds) !== Number(pending.rangeSeconds)) return false;
  if (Number(state.resolutionSeconds) !== Number(pending.requestedResolutionSeconds)) return false;
  const intervals = [...(state.requestCoverageIntervals || [])]
    .filter(interval => Number(interval.resolutionSeconds) === Number(pending.requestedResolutionSeconds))
    .sort((left, right) => Number(left.startSeconds) - Number(right.startSeconds));
  if (jsDebugGraphExactResolutionEnabled) {
    // Exact snapshots are bucket-aligned by the server, while the browser's
    // pre-request domain is based on an arbitrary current millisecond. The
    // accepted range/resolution key plus one contiguous full-range slice is
    // therefore the authority; requiring identical endpoints leaves the
    // resolution-change latch stuck after the correct snapshot has painted.
    let covered = 0;
    let cursor = null;
    for (const interval of intervals) {
      const intervalStart = Number(interval.startSeconds);
      const intervalEnd = Number(interval.endSeconds);
      if (!Number.isFinite(intervalStart) || !Number.isFinite(intervalEnd) || intervalEnd <= intervalStart) continue;
      if (cursor !== null && intervalStart > cursor) return false;
      const start = cursor === null ? intervalStart : Math.max(intervalStart, cursor);
      covered += Math.max(0, intervalEnd - start);
      cursor = Math.max(cursor ?? intervalEnd, intervalEnd);
    }
    return covered >= Number(pending.rangeSeconds);
  }
  const start = Number(pending.targetStartSeconds);
  const end = Number(pending.targetEndSeconds);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return false;
  let cursor = start;
  for (const interval of intervals) {
    const intervalStart = Number(interval.startSeconds);
    const intervalEnd = Number(interval.endSeconds);
    if (!Number.isFinite(intervalStart) || !Number.isFinite(intervalEnd) || intervalEnd <= cursor) continue;
    if (intervalStart > cursor) return false;
    cursor = Math.max(cursor, intervalEnd);
    if (cursor >= end) return true;
  }
  return false;
}

// Resolve a pending Resolution-change fetch. Generation-guarded so a stale history response
// can neither clear nor revert a newer request. On success the overlay clears through the
// normal ready path; on failure the control reverts to its previous value with a danger
// toast (never a silent snap-back) and the chart returns to that cached resolution.
function resolveDebugGraphResolutionChange(state, {painted = false, watchdog = false} = {}) {
  const pending = jsDebugGraphPendingResolutionChange;
  if (!pending || Number(state.generation) < Number(pending.armedGeneration)) return;
  if (state.phase === 'ready') {
    if (!painted || !debugGraphResolutionChangeDataSatisfied(pending, state)) return;
    if (watchdog) recordJsDebugStatsDiagnostic('warning', `resolution overlay watchdog cleared a satisfied ${pending.requestedResolutionSeconds}s view after ${Math.round(performanceNow() - pending.armedAtMs)}ms`);
    clearDebugGraphPendingResolutionChange({hideOverlay: true});
    return;
  }
  if (state.phase !== 'error') return;
  if (Number(debugRuntimeState.graphResolutionOverrideSeconds) !== Number(pending.targetSeconds) || Number(debugRuntimeState.graphRangeSeconds) !== Number(pending.rangeSeconds)) return;
  clearDebugGraphPendingResolutionChange();
  const revertedSeconds = normalizedDebugGraphResolutionOverrideSeconds(pending.previousSeconds, debugGraphDomain(), Date.now());
  debugRuntimeState.graphResolutionOverrideSeconds = revertedSeconds;
  saveJsDebugStatsUiPreferences();
  refreshDebugGraphSurfaces();
  const label = revertedSeconds > 0 ? `${revertedSeconds}s` : 'AUTO';
  // A toast is user feedback, never a state-machine dependency: its rendering must not be
  // able to throw back into the readiness transition that invoked this resolver.
  try {
    emitNotification('statsResolution', {
      title: t('debug.graph.resolution.loadFailed', {resolution: label}),
      className: 'danger-alert toast',
      coalesceKey: 'statsResolution',
    });
  } catch (_) {}
}

function setDebugGraphServiceLoadMode(value) {
  loadJsDebugStatsUiPreferences();
  const normalized = normalizedDebugGraphServiceLoadMode(value);
  if (normalized === debugRuntimeState.serviceLoadMode) return false;
  debugRuntimeState.serviceLoadMode = normalized;
  saveJsDebugStatsUiPreferences();
  refreshDebugGraphSurfaces();
  return true;
}

function setDebugGraphChartLayout(value) {
  loadJsDebugStatsUiPreferences();
  debugRuntimeState.graphChartLayout = Math.max(0, Math.min(4, Math.round(Number(value) || 0)));
  saveJsDebugStatsUiPreferences();
  refreshDebugGraphSurfaces();
}

function retryJsDebugHistory() {
  if (jsDebugHistoryReadiness.phase !== 'error' || !jsDebugStatsPanelVisible()) return false;
  if (jsDebugGraphExactResolutionEnabled) {
    const client = ensureJsDebugCurrentStatsClient();
    if (!client) return false;
    const domain = debugGraphDomain();
    beginJsDebugHistoryReadiness(Math.max(0, Math.floor(domain.startMs / 1000)), {retry: true});
    void client.retry().catch(error => {
      const selection = jsDebugCurrentStatsSelection();
      setJsDebugHistoryReadiness('error', {
        requestedRangeSeconds: selection.rangeSeconds,
        error: String(error?.reason || error?.message || 'Current stats stream unavailable'),
        nextAutoRetryAtMs: performanceNow() + jsDebugHistoryRetryInitialDelayMs,
      });
    });
    return true;
  }
  return requestJsDebugHistoryForCurrentDomain({retry: true});
}

function debugGraphRangeSliderIndex(slider, options = debugGraphAvailableRangeOptions()) {
  const rawValue = Number(slider?.value);
  const value = Number.isFinite(rawValue) ? rawValue : 0;
  return Math.max(0, Math.min(options.length - 1, Math.round(value)));
}

function debugGraphRangeOptionForSlider(slider) {
  const options = debugGraphAvailableRangeOptions();
  const index = debugGraphRangeSliderIndex(slider, options);
  return options[index] || null;
}

function updateDebugGraphRangeSliderLabel(slider, option) {
  const label = slider?.closest?.('[data-js-debug-range-control]')?.querySelector?.('[data-js-debug-range-label]');
  if (label && option) label.textContent = option.label;
}

function setDebugGraphRangeFromSlider(slider, {render = true, snap = false} = {}) {
  const options = debugGraphAvailableRangeOptions();
  const index = debugGraphRangeSliderIndex(slider, options);
  const option = options[index];
  if (!option) return false;
  if (snap) slider.value = String(index);
  setDebugGraphRange(option.seconds, {render});
  updateDebugGraphRangeSliderLabel(slider, option);
  return true;
}

function completeDebugGraphRangeSliderInteraction(panel, event = null, commit = false) {
  const interaction = jsDebugGraphRangeSliderInteraction;
  if (!interaction || interaction.panel !== panel) return false;
  if (event?.pointerId != null && event.pointerId !== interaction.pointerId) return false;
  if (event?.type === 'change' && event.target !== interaction.slider) return false;
  jsDebugGraphRangeSliderInteraction = null;
  const {slider} = interaction;
  if (commit) {
    const option = debugGraphRangeOptionForSlider(slider);
    if (option && option.seconds !== debugRuntimeState.graphRangeSeconds) setDebugGraphRangeFromSlider(slider, {snap: true});
  }
  // Restore controls before deferred rendering, including detached originating inputs.
  slider.value = String(jsDebugGraphRangeOptionIndex(debugRuntimeState.graphRangeSeconds));
  updateDebugGraphRangeSliderLabel(slider, debugGraphAvailableRangeOptions()[jsDebugGraphRangeOptionIndex(debugRuntimeState.graphRangeSeconds)]);
  syncDebugGraphControls(slider.closest('[data-js-debug-graph], [data-js-debug-daemons-graph], [data-js-yocost-graphs]'));
  flushDeferredDebugGraphInteractionRefresh(panel);
  return true;
}

function debugGraphPointerRatioFromRect(clientX, rect) {
  const left = Number(rect?.left);
  const width = Number(rect?.width);
  if (!Number.isFinite(Number(clientX)) || !Number.isFinite(left) || !Number.isFinite(width) || width <= 0) return null;
  return Math.max(0, Math.min(1, (Number(clientX) - left) / width));
}

function debugGraphPointerRatioForEvent(event) {
  const svg = event?.target?.closest?.('.js-debug-line-chart');
  if (!svg) return null;
  return debugGraphPointerRatioFromRect(event.clientX, svg.getBoundingClientRect());
}

function debugGraphSurface(panel, target = null) {
  if (target) {
    const surface = target.closest?.('[data-js-debug-graph], [data-js-debug-daemons-graph], [data-js-yocost-graphs]');
    return surface && panel?.contains?.(surface) ? surface : null;
  }
  return panel?.querySelector?.('[data-js-debug-graph], [data-js-debug-daemons-graph], [data-js-yocost-graphs]') || null;
}

function debugGraphSetInteractionLines(panel, ratio, graph = null) {
  if (!graph) {
    graph = jsDebugGraphSelectionState?.panel === panel
      ? jsDebugGraphSelectionState.graph
      : debugGraphSurface(panel);
  }
  if (!graph || ratio == null) return;
  const x = (Math.max(0, Math.min(1, Number(ratio))) * jsDebugGraphGeometry.width).toFixed(1);
  graph.classList.add('js-debug-graph--hovering');
  graph.querySelectorAll('[data-js-debug-hover-line]').forEach(line => {
    line.setAttribute('x1', x);
    line.setAttribute('x2', x);
  });
}

function debugGraphSetHoverLegendItems(chart, timestamp) {
  const key = String(chart?.dataset?.jsDebugChart || '');
  const data = jsDebugGraphHoverChartData.get(key);
  const items = chart?.querySelectorAll?.('[data-js-debug-legend]') || [];
  if (!data || (data.group.dynamicAgentTokens !== true && !data.group.dynamicTokenDimension)) {
    items.forEach(item => item.classList.remove('js-debug-legend-item--hovered'));
    return;
  }
  const index = debugGraphHoverBucketIndex(data.buckets, timestamp);
  const activeKeys = new Set(index < 0 ? [] : data.groupSeries
    .filter(series => series.agentTokenSeries === true && (!data.group.dynamicTokenDimension || series.tokenDimension === data.group.dynamicTokenDimension))
    .filter(series => !Array.isArray(series.hasDataValues) || series.hasDataValues[index] === true)
    .map(series => series.key));
  items.forEach(item => item.classList.toggle('js-debug-legend-item--hovered', activeKeys.has(String(item.dataset.jsDebugLegend || ''))));
}

function debugGraphSetHoverTooltip(panel, event, ratio) {
  const svg = event?.target?.closest?.('.js-debug-line-chart');
  const chart = svg?.closest?.('[data-js-debug-chart]');
  const graph = debugGraphSurface(panel, svg);
  const tooltip = chart?.querySelector?.('[data-js-debug-hover-tooltip]');
  if (!svg || !chart || !tooltip || ratio == null) return;
  const domain = debugGraphGridDomain(panel, graph);
  const spanMs = Number(domain.endMs) - Number(domain.startMs);
  if (!Number.isFinite(spanMs) || spanMs <= 0) return;
  const timestamp = Number(domain.startMs) + (Math.max(0, Math.min(1, Number(ratio))) * spanMs);
  const tokenDetail = debugGraphTokenHoverDetailAtTime(chart, timestamp);
  const hoverDetail = tokenDetail ? null : debugGraphHoverDetailAtTime(chart, timestamp, event);
  tooltip.querySelector('[data-js-debug-hover-max]').classList.toggle('js-debug-value-critical', hoverDetail?.critical === true);
  tooltip.querySelector('[data-js-debug-hover-max]').textContent = tokenDetail?.span || hoverDetail?.text || debugGraphHoverValueAtTime(chart, timestamp);
  tooltip.querySelector('[data-js-debug-hover-time]').textContent = tokenDetail?.detail || debugGraphExactTimeLabel(timestamp);
  tooltip.toggleAttribute('data-js-debug-hover-no-data', tokenDetail?.noData === true);
  const provenance = debugGraphHoverProvenanceAtTime(chart, timestamp, hoverDetail?.seriesKey || '');
  if (provenance.length) tooltip.setAttribute('data-js-debug-hover-provenance', JSON.stringify(provenance));
  else tooltip.removeAttribute('data-js-debug-hover-provenance');
  const sourceText = debugGraphHeldProvenanceText(provenance);
  const source = tooltip.querySelector('[data-js-debug-hover-source]');
  const sourceSeparator = tooltip.querySelector('[data-js-debug-hover-source-separator]');
  if (source) {
    source.textContent = sourceText;
    source.hidden = !sourceText;
  }
  if (sourceSeparator) sourceSeparator.hidden = !sourceText;
  debugGraphSetHoverLegendItems(chart, timestamp);
  for (const item of panel.querySelectorAll('[data-js-debug-hover-tooltip]')) item.hidden = item !== tooltip;
  tooltip.hidden = false;
  tooltip.style.left = '0px';
  tooltip.style.top = '0px';
  const chartRect = chart.getBoundingClientRect();
  const tooltipRect = tooltip.getBoundingClientRect();
  const left = Math.max(4, Math.min(chartRect.width - tooltipRect.width - 4, event.clientX - chartRect.left + 4));
  const top = Math.max(4, Math.min(chartRect.height - tooltipRect.height - 4, event.clientY - chartRect.top - tooltipRect.height - 4));
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
}

function debugGraphClearInteractionLines(panel, graph = null) {
  if (jsDebugGraphSelectionState) return;
  const surfaces = graph ? [graph] : panel?.querySelectorAll?.('.js-debug-graph--hovering') || [];
  surfaces.forEach(surface => surface.classList.remove('js-debug-graph--hovering'));
  const owner = graph || panel;
  owner?.querySelectorAll?.('[data-js-debug-hover-tooltip]').forEach(tooltip => { tooltip.hidden = true; });
  owner?.querySelectorAll?.('.js-debug-legend-item--hovered').forEach(item => item.classList.remove('js-debug-legend-item--hovered'));
}

function debugGraphClearInteractionLinesUnlessPinned(panel) {
  // A touch tap pins the tooltip: the pointerleave that fires when the finger
  // lifts must not clear it (there is no "move away" gesture on touch). A mouse
  // leaving the chart clears immediately, exactly as before.
  if (jsDebugGraphLastPointerType === 'touch') return;
  debugGraphClearInteractionLines(panel);
}

function handleDebugGraphOutsideTapDismiss(event) {
  const chartMenu = event.target?.closest?.('[data-js-debug-chart-menu]');
  document.querySelectorAll('[data-js-debug-chart-menu][open]').forEach(menu => {
    if (menu !== chartMenu) menu.open = false;
  });
  // Dismiss a pinned touch tooltip when the next tap lands outside the chart that
  // owns it. A tap on a chart updates the tooltip through the normal pointerdown
  // path, so only genuinely-outside taps clear here.
  if (jsDebugGraphLastPointerType !== 'touch') return;
  if (event.target?.closest?.('.js-debug-line-chart')) return;
  for (const panel of document.querySelectorAll('.js-debug-graph-view, [data-js-debug-panel]')) {
    debugGraphClearInteractionLines(panel);
  }
}

if (typeof document !== 'undefined' && document?.addEventListener) {
  document.addEventListener('pointerdown', handleDebugGraphOutsideTapDismiss, true);
}

function debugGraphSetSelectionRects(panel, startRatio, endRatio, graph = null) {
  if (!graph) {
    graph = jsDebugGraphSelectionState?.panel === panel
      ? jsDebugGraphSelectionState.graph
      : debugGraphSurface(panel);
  }
  if (!graph) return;
  const start = Math.max(0, Math.min(1, Number(startRatio)));
  const end = Math.max(0, Math.min(1, Number(endRatio)));
  const x = Math.min(start, end) * jsDebugGraphGeometry.width;
  const width = Math.abs(end - start) * jsDebugGraphGeometry.width;
  graph.classList.add('js-debug-graph--selecting');
  graph.querySelectorAll('[data-js-debug-selection-rect]').forEach(rect => {
    rect.setAttribute('x', x.toFixed(1));
    rect.setAttribute('width', width.toFixed(1));
  });
}

function debugGraphClearSelectionRects(panel, graph = null) {
  const graphs = graph ? [graph] : panel?.querySelectorAll?.('.js-debug-graph--selecting') || [];
  graphs.forEach(surface => {
    surface.classList.remove('js-debug-graph--selecting');
    surface.querySelectorAll('[data-js-debug-selection-rect]').forEach(rect => {
      rect.setAttribute('x', '0');
      rect.setAttribute('width', '0');
    });
  });
}

function debugGraphGridDomain(panel, graph = null) {
  const grid = (graph || debugGraphSurface(panel))?.querySelector?.('[data-js-debug-chart-grid]');
  const startMs = Number(grid?.dataset?.jsDebugDomainStart);
  const endMs = Number(grid?.dataset?.jsDebugDomainEnd);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return debugGraphDomain();
  return {startMs, endMs, rangeSeconds: (endMs - startMs) / 1000};
}

function debugGraphSelectionRatioForEvent(event, selection = jsDebugGraphSelectionState) {
  if (!selection) return null;
  return debugGraphPointerRatioFromRect(event?.clientX, selection.rect);
}

function debugGraphInteractionBelongsToPanel(panel) {
  if (!panel) return false;
  return jsDebugGraphSelectionState?.panel === panel
    || jsDebugGraphTouchCandidateState?.panel === panel
    || jsDebugGraphRangeSliderInteraction?.panel === panel;
}

function flushDeferredDebugGraphInteractionRefresh(panel) {
  if (!panel) return false;
  let flushed = false;
  for (const graph of panel.querySelectorAll?.('[data-js-debug-graph]') || []) {
    flushed = flushDeferredDebugGraphRefresh(graph) || flushed;
  }
  if (panel.matches?.('.js-debug-panel') && panel.dataset.jsDebugGraphRefreshPending === 'true') {
    delete panel.dataset.jsDebugGraphRefreshPending;
    flushed = renderYoCostPanels({force: true}) || flushed;
  }
  if (panel.matches?.('.js-debug-panel') && panel.dataset.jsDebugSystemChartRefreshPending === 'true') {
    delete panel.dataset.jsDebugSystemChartRefreshPending;
    refreshDebugSystemViews();
    flushed = true;
  }
  return flushed;
}

function clearDebugGraphTouchCandidate(candidate = jsDebugGraphTouchCandidateState) {
  if (!candidate || candidate !== jsDebugGraphTouchCandidateState) return;
  if (candidate.armTimer != null) clearTimeout(candidate.armTimer);
  jsDebugGraphTouchCandidateState = null;
}

function debugGraphTouchCandidateDecision(candidate, clientX, clientY, nowMs) {
  if (!candidate) return 'cancel';
  const dx = Math.abs(Number(clientX) - candidate.startClientX);
  const dy = Math.abs(Number(clientY) - candidate.startClientY);
  if (dy >= jsDebugGraphTouchArmDistancePx && dy >= dx) return 'scroll';
  if (dx >= jsDebugGraphTouchArmDistancePx && dx > jsDebugGraphTouchDirectionRatio * dy) {
    return Number(nowMs) - candidate.startedAtMs >= jsDebugGraphTouchHoldMs ? 'arm' : 'scroll';
  }
  if (Number(nowMs) - candidate.startedAtMs >= jsDebugGraphTouchHoldMs && dy < jsDebugGraphTouchArmDistancePx) return 'arm';
  return 'wait';
}

function handleDebugGraphTouchMove(event, panel) {
  if (!event || !panel || event.touches?.length !== 1) return false;
  const touch = event.touches[0];
  const selection = jsDebugGraphSelectionState;
  if (selection?.panel === panel) {
    if (event.cancelable !== false) event.preventDefault();
    return true;
  }
  const candidate = jsDebugGraphTouchCandidateState;
  if (candidate?.panel !== panel) return false;
  candidate.currentClientX = Number(touch.clientX);
  candidate.currentClientY = Number(touch.clientY);
  const ratio = debugGraphPointerRatioFromRect(touch.clientX, candidate.rect);
  if (ratio != null) candidate.currentRatio = ratio;
  const decision = debugGraphTouchCandidateDecision(
    candidate,
    candidate.currentClientX,
    candidate.currentClientY,
    Number.isFinite(Number(event.timeStamp)) ? Number(event.timeStamp) : performanceNow(),
  );
  if (decision === 'arm') {
    if (event.cancelable !== false) event.preventDefault();
    startDebugGraphSelection(candidate);
    return true;
  }
  if (decision === 'scroll') {
    clearDebugGraphTouchCandidate(candidate);
    jsDebugGraphLastPointerType = 'mouse';
    debugGraphClearInteractionLines(panel, candidate.graph);
    flushDeferredDebugGraphInteractionRefresh(panel);
  }
  return false;
}

function bindDebugGraphTouchSelection(panel) {
  if (!panel) return null;
  return bindOnce(panel, 'debug-graph-touch-selection', () => {
    const handleTouchMove = event => { handleDebugGraphTouchMove(event, panel); };
    panel.addEventListener('touchmove', handleTouchMove, {passive: false});
    return () => panel.removeEventListener('touchmove', handleTouchMove, {passive: false});
  });
}

function startDebugGraphSelection(candidate, event = null) {
  if (!candidate) return false;
  clearDebugGraphTouchCandidate(candidate);
  if (event?.cancelable !== false) event?.preventDefault?.();
  const {panel, graph, svg, pointerId, rect, domain, startRatio, currentRatio} = candidate;
  if (pointerId != null && typeof svg?.setPointerCapture === 'function') {
    try { svg.setPointerCapture(pointerId); } catch (_) { /* capture is best-effort */ }
  }
  jsDebugGraphSelectionState = {
    panel,
    graph,
    svg,
    pointerId,
    pointerType: candidate.pointerType,
    rect,
    domain,
    startRatio,
    currentRatio,
    resolutionMs: candidate.resolutionMs,
  };
  debugGraphSetInteractionLines(panel, currentRatio, graph);
  debugGraphSetSelectionRects(panel, startRatio, currentRatio, graph);
  return true;
}

function handleDebugGraphPointerDown(event, panel) {
  const ratio = debugGraphPointerRatioForEvent(event);
  if (ratio == null || event.button > 0) return false;
  const pointerType = event.pointerType || 'mouse';
  if (pointerType !== 'touch') jsDebugGraphLastPointerType = pointerType;
  if (document.activeElement?.closest?.('.js-debug-graph-controls, [data-js-debug-range-control]')) document.activeElement.blur?.();
  const svg = event.target.closest('.js-debug-line-chart');
  const graph = debugGraphSurface(panel, svg);
  if (!graph) return false;
  const candidate = {
    panel,
    graph,
    svg,
    pointerId: event.pointerId,
    pointerType,
    rect: svg.getBoundingClientRect(),
    domain: debugGraphGridDomain(panel, graph),
    startRatio: ratio,
    currentRatio: ratio,
    startClientX: Number(event.clientX),
    startClientY: Number(event.clientY),
    currentClientX: Number(event.clientX),
    currentClientY: Number(event.clientY),
    startedAtMs: Number.isFinite(Number(event.timeStamp)) ? Number(event.timeStamp) : performanceNow(),
    resolutionMs: 0,
  };
  candidate.resolutionMs = debugGraphDisplayResolutionMs(candidate.domain, 0, Date.now());
  if (candidate.pointerType === 'touch') {
    clearDebugGraphTouchCandidate();
    jsDebugGraphTouchCandidateState = candidate;
    candidate.armTimer = setTimeout(() => {
      if (candidate !== jsDebugGraphTouchCandidateState) return;
      if (Math.abs(candidate.currentClientY - candidate.startClientY) < jsDebugGraphTouchArmDistancePx) startDebugGraphSelection(candidate);
    }, jsDebugGraphTouchHoldMs);
    debugGraphSetInteractionLines(panel, ratio, graph);
  } else {
    event.preventDefault();
    startDebugGraphSelection(candidate, event);
  }
  // Touch has no hover-before-press, so surface the value at the touched point
  // immediately on contact (a mouse already shows it from hover).
  debugGraphSetHoverTooltip(panel, event, ratio);
  return true;
}

function handleDebugGraphPointerMove(event, panel) {
  const candidate = jsDebugGraphTouchCandidateState;
  if (candidate?.panel === panel && candidate.pointerId === event.pointerId) {
    const ratio = debugGraphPointerRatioFromRect(event.clientX, candidate.rect);
    if (ratio == null) return;
    candidate.currentRatio = ratio;
    candidate.currentClientX = Number(event.clientX);
    candidate.currentClientY = Number(event.clientY);
    const elapsedMs = (Number.isFinite(Number(event.timeStamp)) ? Number(event.timeStamp) : performanceNow()) - candidate.startedAtMs;
    const decision = debugGraphTouchCandidateDecision(candidate, candidate.currentClientX, candidate.currentClientY, candidate.startedAtMs + elapsedMs);
    if (decision === 'arm') {
      startDebugGraphSelection(candidate, event);
    } else if (decision === 'scroll') {
      clearDebugGraphTouchCandidate(candidate);
      jsDebugGraphLastPointerType = 'mouse';
      debugGraphClearInteractionLines(panel, candidate.graph);
      flushDeferredDebugGraphInteractionRefresh(panel);
      return;
    } else {
      debugGraphSetInteractionLines(panel, ratio, candidate.graph);
      debugGraphSetHoverTooltip(panel, event, ratio);
      return;
    }
  }
  if (jsDebugGraphSelectionState?.panel === panel) {
    if (jsDebugGraphSelectionState.pointerType === 'touch' && event.cancelable !== false) event.preventDefault();
    const ratio = debugGraphSelectionRatioForEvent(event);
    if (ratio == null) return;
    jsDebugGraphSelectionState.currentRatio = ratio;
    debugGraphSetInteractionLines(panel, ratio, jsDebugGraphSelectionState.graph);
    debugGraphSetHoverTooltip(panel, event, ratio);
    debugGraphSetSelectionRects(panel, jsDebugGraphSelectionState.startRatio, ratio, jsDebugGraphSelectionState.graph);
    return;
  }
  const ratio = debugGraphPointerRatioForEvent(event);
  if (ratio == null) return;
  debugGraphSetInteractionLines(panel, ratio, debugGraphSurface(panel, event?.target));
  debugGraphSetHoverTooltip(panel, event, ratio);
}

function handleDebugGraphPointerUp(event, panel, {useEventRatio = true} = {}) {
  const candidate = jsDebugGraphTouchCandidateState;
  if (candidate?.panel === panel && candidate.pointerId === event.pointerId) {
    clearDebugGraphTouchCandidate(candidate);
    jsDebugGraphLastPointerType = 'touch';
    const ratio = debugGraphPointerRatioFromRect(event.clientX, candidate.rect);
    if (ratio != null) debugGraphSetInteractionLines(panel, ratio, candidate.graph);
    flushDeferredDebugGraphInteractionRefresh(panel);
    return;
  }
  const selection = jsDebugGraphSelectionState;
  if (!selection || selection.panel !== panel) return;
  if (selection.pointerId != null && typeof selection.svg?.releasePointerCapture === 'function') {
    try { selection.svg.releasePointerCapture(selection.pointerId); } catch (_) { /* already released */ }
  }
  const ratio = useEventRatio ? debugGraphSelectionRatioForEvent(event) : null;
  if (ratio != null) selection.currentRatio = ratio;
  const start = Math.max(0, Math.min(1, Number(selection.startRatio)));
  const end = Math.max(0, Math.min(1, Number(selection.currentRatio)));
  debugGraphClearSelectionRects(panel, selection.graph);
  jsDebugGraphSelectionState = null;
  const minRatio = Math.min(start, end);
  const maxRatio = Math.max(start, end);
  const domain = selection.domain;
  const spanMs = Math.max(1, Number(domain.endMs) - Number(domain.startMs));
  const selectedMs = (maxRatio - minRatio) * spanMs;
  if (selection.pointerType === 'touch') jsDebugGraphLastPointerType = 'mouse';
  const minimumGestureMs = Math.max(1000, Number(selection.resolutionMs) * jsDebugGraphZoomMinBuckets);
  if (selectedMs >= minimumGestureMs && Math.abs(maxRatio - minRatio) >= jsDebugGraphZoomMinRatio) {
    jsDebugGraphZoomDomain = {
      startMs: Number(domain.startMs) + (minRatio * spanMs),
      endMs: Number(domain.startMs) + (maxRatio * spanMs),
    };
    syncDebugGraphResolutionOverride(Date.now(), {persist: true});
    syncJsDebugStatsDeliveryMode();
    refreshDebugGraphSurfaces();
    requestJsDebugHistoryForCurrentDomain();
    for (const graph of document.querySelectorAll('[data-js-debug-graph]')) syncDebugGraphControls(graph);
  } else {
    debugGraphSetInteractionLines(panel, end, selection.graph);
  }
  // Every pointer-up ends this interaction, so release the repaint it deferred. The zoom branch
  // previously stranded the pending flag when its non-forced refresh hit the render throttle.
  flushDeferredDebugGraphInteractionRefresh(panel);
}

function handleDebugGraphPointerCancel(event, panel) {
  const selection = jsDebugGraphSelectionState;
  const candidate = jsDebugGraphTouchCandidateState;
  const interaction = selection?.panel === panel ? selection : candidate?.panel === panel ? candidate : null;
  if (!interaction) return;
  if (interaction.pointerId != null && event?.pointerId != null && interaction.pointerId !== event.pointerId) return;
  cancelDebugGraphSelection(panel);
}

function cancelDebugGraphSelection(panel) {
  if (jsDebugGraphRangeSliderInteraction?.panel === panel) completeDebugGraphRangeSliderInteraction(panel);
  let interactionEnded = false;
  const candidate = jsDebugGraphTouchCandidateState;
  if (candidate?.panel === panel) {
    clearDebugGraphTouchCandidate(candidate);
    jsDebugGraphLastPointerType = 'mouse';
    debugGraphClearInteractionLines(panel, candidate.graph);
    interactionEnded = true;
  }
  const selection = jsDebugGraphSelectionState;
  if (selection?.panel === panel) {
    jsDebugGraphSelectionState = null;
    if (selection.pointerId != null && typeof selection.svg?.releasePointerCapture === 'function') {
      try { selection.svg.releasePointerCapture(selection.pointerId); } catch (_) { /* already released */ }
    }
    debugGraphClearSelectionRects(panel, selection.graph);
    interactionEnded = true;
  }
  if (interactionEnded) flushDeferredDebugGraphInteractionRefresh(panel);
}

function handleDebugGraphControlEvent(event, panel) {
  const costRefresh = event.target.closest('[data-js-debug-cost-refresh]');
  if (event.type === 'click' && costRefresh && panel.contains(costRefresh)) {
    event.preventDefault();
    void refreshDebugCostPricing();
    return true;
  }
  const serviceLoadMode = event.target.closest('[data-js-debug-service-load-mode]');
  if (event.type === 'change' && serviceLoadMode && panel.contains(serviceLoadMode)) {
    setDebugGraphServiceLoadMode(serviceLoadMode.dataset.jsDebugServiceLoadMode);
    return true;
  }
  const chartClose = event.target.closest('[data-js-debug-chart-close]');
  // A chart close reflows the grid. Handling it on pointerdown replaces the target before the
  // corresponding pointerup, so that follow-up event can land on another chart's X. Click is the
  // browser's single completed activation and preserves both mouse and keyboard semantics.
  if (event.type === 'click' && chartClose && panel.contains(chartClose)) {
    event.preventDefault();
    setDebugGraphChartVisible(chartClose.dataset.jsDebugChartClose, false);
    return true;
  }
  const chartToggle = event.target.closest('[data-js-debug-chart-toggle]');
  if (event.type === 'change' && chartToggle && panel.contains(chartToggle)) {
    setDebugGraphChartVisible(chartToggle.dataset.jsDebugChartToggle, chartToggle.checked);
    return true;
  }
  if (event.type === 'click' && chartToggle && panel.contains(chartToggle) && chartToggle.tagName !== 'INPUT') {
    event.preventDefault();
    const chartKey = chartToggle.dataset.jsDebugChartToggle;
    setDebugGraphChartVisible(chartKey, !debugGraphChartVisible(chartKey));
    return true;
  }
  if (event.type === 'click' && event.target.closest('[data-stats-refill]')) event.target.blur?.();
  if (event.type === 'click' && jsDebugAgentHistoryRefill?.handleClick(event)) {
    event.preventDefault();
    return true;
  }
  const retry = event.target.closest('[data-js-debug-history-retry]');
  if (retry && panel.contains(retry)) {
    event.preventDefault();
    retryJsDebugHistory();
    return true;
  }
  const reset = event.target.closest('[data-js-debug-zoom-reset]');
  if (event.type === 'click' && reset && panel.contains(reset)) {
    event.preventDefault();
    clearDebugGraphZoom();
    return true;
  }
  const resolutionOverride = event.target.closest('[data-js-debug-resolution-override]');
  if (resolutionOverride && panel.contains(resolutionOverride) && event.type === 'change') {
    setDebugGraphResolutionOverride(resolutionOverride.value);
    return true;
  }
  const chartLayout = event.target.closest('button[data-js-debug-chart-layout]');
  if (chartLayout && panel.contains(chartLayout) && event.type === 'pointerdown') {
    event.preventDefault();
    setDebugGraphChartLayout(chartLayout.dataset.jsDebugChartLayout);
    return true;
  }
  const slider = event.target.closest('[data-js-debug-range-slider]');
  if (slider && panel.contains(slider)) {
    if (event.type === 'pointerdown') {
      if (jsDebugGraphRangeSliderInteraction || event.isPrimary === false || (event.button != null && event.button !== 0)) return true;
      jsDebugGraphRangeSliderInteraction = {panel, slider, pointerId: event.pointerId, preview: debugGraphRangeOptionForSlider(slider)};
      // Native input owns thumb movement; only a completed gesture changes history.
      return true;
    }
    if (event.type === 'input') {
      const interaction = jsDebugGraphRangeSliderInteraction;
      if (interaction) {
        if (interaction.slider !== slider) return true;
        interaction.preview = debugGraphRangeOptionForSlider(slider);
        updateDebugGraphRangeSliderLabel(slider, interaction.preview);
        return true;
      }
      const option = debugGraphRangeOptionForSlider(slider);
      if (option && option.seconds !== debugRuntimeState.graphRangeSeconds) return setDebugGraphRangeFromSlider(slider, {snap: true});
      return true;
    }
    if (event.type === 'change') {
      return completeDebugGraphRangeSliderInteraction(panel, event, true);
    }
    if (event.type === 'pointerup' || event.type === 'pointercancel' || event.type === 'lostpointercapture') {
      return completeDebugGraphRangeSliderInteraction(panel, event, event.type === 'pointerup');
    }
    return false;
  }
  const range = event.target.closest('[data-js-debug-range]');
  if (range && panel.contains(range)) {
    event.preventDefault();
    setDebugGraphRange(range.dataset.jsDebugRange);
    return true;
  }
  return false;
}

function bindDebugPanel(panel) {
  if (!panel) return null;
  return bindOnce(panel, 'debug-panel', () => {
    const scope = createLifecycleScope();
    bindDebugGraphTouchSelection(panel);
    for (const view of debugPanelSubviewDescriptors()) view.bind(panel);
    syncDebugSubviewActivation({pollNow: true});
    const disposeActions = bindActionDispatcher(panel, {
    'debug-subtab': (_event, button) => setDebugSubTab(button.dataset.jsDebugSubtab),
    });
    scope.replace('actions', disposeActions, dispose => dispose?.());
    scope.ownEvent('focusout', panel, 'focusout', event => {
    if (jsDebugGraphRangeSliderInteraction?.slider === event.target) completeDebugGraphRangeSliderInteraction(panel);
    const graph = event.target?.closest?.('[data-js-debug-graph]');
    if (!graph) return;
    setTimeout(() => { flushDeferredDebugGraphRefresh(graph); }, 0);
  });
    scope.ownEvent('scroll', panel, 'scroll', event => {
    if (!event.target?.matches?.('.js-debug-cost-table-wrap')) return;
    panel.dataset.jsDebugCostLastScrollMs = String(Date.now());
  }, {capture: true, passive: true});
  const clearPendingGraphScroll = event => {
    if (!event.target?.closest?.('.js-debug-graph-view')) return;
    jsDebugGraphPendingScrollRestore.delete(panel);
  };
  scope.ownEvent('graph-wheel-scroll', panel, 'wheel', clearPendingGraphScroll, {capture: true, passive: true});
  scope.ownEvent('graph-pointer-scroll', panel, 'pointerdown', clearPendingGraphScroll, {capture: true});
  scope.ownEvent('graph-touch-scroll', panel, 'touchstart', clearPendingGraphScroll, {capture: true, passive: true});
  scope.ownEvent('graph-key-scroll', panel, 'keydown', event => {
    if (!['ArrowDown', 'ArrowUp', 'End', 'Home', 'PageDown', 'PageUp', ' '].includes(event.key)) return;
    clearPendingGraphScroll(event);
  }, {capture: true});
    scope.ownEvent('pointerdown', panel, 'pointerdown', event => {
    if (handleDebugGraphControlEvent(event, panel)) return;
    handleDebugGraphPointerDown(event, panel);
  });
    scope.ownEvent('pointermove', panel, 'pointermove', event => {
    handleDebugGraphPointerMove(event, panel);
  });
    scope.ownEvent('pointerleave', panel, 'pointerleave', () => {
    debugGraphClearInteractionLinesUnlessPinned(panel);
  });
    scope.ownEvent('pointerup', panel, 'pointerup', event => {
    if (handleDebugGraphControlEvent(event, panel)) return;
    handleDebugGraphPointerUp(event, panel);
  });
    scope.ownEvent('pointercancel', panel, 'pointercancel', event => {
    handleDebugGraphControlEvent(event, panel);
    handleDebugGraphPointerCancel(event, panel);
  });
    scope.ownEvent('lostpointercapture', panel, 'lostpointercapture', event => {
    completeDebugGraphRangeSliderInteraction(panel, event);
    handleDebugGraphPointerCancel(event, panel);
  });
    scope.ownEvent('range-release', document, 'pointerup', event => completeDebugGraphRangeSliderInteraction(panel, event, true), {capture: true});
    scope.ownEvent('range-cancel', document, 'pointercancel', event => completeDebugGraphRangeSliderInteraction(panel, event), {capture: true});
    scope.ownEvent('range-blur', window, 'blur', () => completeDebugGraphRangeSliderInteraction(panel));
    scope.ownEvent('range-pagehide', window, 'pagehide', () => completeDebugGraphRangeSliderInteraction(panel));
    scope.ownEvent('input', panel, 'input', event => {
    handleDebugGraphControlEvent(event, panel);
  });
    scope.ownEvent('change', panel, 'change', event => {
    handleDebugGraphControlEvent(event, panel);
  });
    scope.ownEvent('click', panel, 'click', event => {
    if (handleDebugGraphControlEvent(event, panel)) return;
    if (typeof openExternalLinkFromEvent === 'function' && openExternalLinkFromEvent(event, panel)) return;
    if (openYoCostTranscriptPreview(event)) return;
    if (handleDebugCostSortClick(event, panel)) return;
    const heapCapture = event.target.closest('[data-js-debug-heap-capture]');
    if (heapCapture && panel.contains(heapCapture)) {
      event.preventDefault();
      heapCapture.disabled = true;
      void apiFetchJsonQuiet('/api/diagnostics/heap', {method: 'POST'}).then(profile => {
        const owner = jsDebugSystemState.payload?.local_services?.services?.find(item => debugIsGoServiceId(item?.id));
        if (owner?.details?.stats_runtime) owner.details.stats_runtime.memory = profile;
        refreshDebugSystemViews();
      }).catch(error => {
        jsDebugSystemState.error = userMessageText(error);
        refreshDebugSystemViews();
      });
      return;
    }
    const systemRefresh = event.target.closest('[data-js-debug-system-refresh]');
    if (systemRefresh && panel.contains(systemRefresh)) {
      event.preventDefault();
      void pollDebugSystemStatus({force: true});
      return;
    }
    // One disclosure control per roster row. It is a real <button>, so mouse click, Enter and Space
    // all arrive here through the same one path -- there is no key handler duplicating the rule.
    const rosterToggle = event.target.closest('[data-js-debug-roster-toggle]');
    if (rosterToggle && panel.contains(rosterToggle)) {
      event.preventDefault();
      toggleDebugSystemRosterRow(rosterToggle.dataset.jsDebugRosterToggle);
      return;
    }
    const advancedSummary = event.target.closest('[data-js-debug-system-advanced-summary]');
    if (advancedSummary && panel.contains(advancedSummary)) {
      // The <details> would toggle itself, but the next poll re-renders it from state; recording
      // the intent here is what makes it survive.
      event.preventDefault();
      jsDebugSystemRosterState.advancedOpen = !jsDebugSystemRosterState.advancedOpen;
      refreshDebugSystemViews();
      // Opening is the demand signal for the Advanced body: fetch it here rather than waiting up to
      // five seconds for the next poll. Closing fetches nothing.
      if (jsDebugSystemRosterState.advancedOpen) void pollDebugSystemAdvanced({force: true});
      return;
    }
    const logLevel = event.target.closest('[data-js-debug-log-level]');
    if (logLevel && panel.contains(logLevel)) {
      event.preventDefault();
      const level = String(logLevel.dataset.jsDebugLogLevel || '');
      if (!jsDebugLogLevels.includes(level)) return;
      if (jsDebugLogsState.levels.has(level)) jsDebugLogsState.levels.delete(level);
      else jsDebugLogsState.levels.add(level);
      saveJsDebugStatsUiPreferences();
      refreshDebugLogsViews();
      return;
    }
    const logsClear = event.target.closest('[data-js-debug-logs-clear]');
    if (logsClear && panel.contains(logsClear)) {
      event.preventDefault();
      jsDebugLogRecordCleared();
      refreshDebugLogsViews();
      showLayoutStatus(t('debug.logs.cleared'));
      return;
    }
    const copy = event.target.closest('[data-copy-feedback-key]');
    if (copy && panel.contains(copy)) {
      const feedbackKey = String(copy.dataset.copyFeedbackKey || '');
      const text = jsDebugCopyTextForFeedbackKey(feedbackKey);
      if (text === null) return;
      event.preventDefault();
      void runDebugCopy(text, {button: copy, feedbackKey});
      return;
    }
    const clear = event.target.closest('[data-js-debug-clear]');
    if (clear && panel.contains(clear)) {
      event.preventDefault();
      clearJsDebugEvents();
      showLayoutStatus(t('debug.cleared'));
    }
    });
    if (typeof MutationObserver === 'function') {
      const visibilityObserver = new MutationObserver(() => {
        if (jsDebugGraphRangeSliderInteraction?.panel === panel && jsDebugGraphRangeSliderInteraction.slider.getClientRects().length === 0) completeDebugGraphRangeSliderInteraction(panel);
      });
      visibilityObserver.observe(document.getElementById('grid'), {attributes: true, subtree: true, attributeFilter: ['hidden', 'style', 'class']});
      scope.replace('range-visibility', visibilityObserver, observer => observer.disconnect());
    }
    return () => {
      completeDebugGraphRangeSliderInteraction(panel);
      scope.dispose('debug-panel-unbound');
    };
  });
}

registerDebugRuntimeFacade('panel', {
  createDebugPanel,
  renderDebugPanels,
  renderYoCostPanels,
});
