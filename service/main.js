// Strata Monitor — OpenChamber extension service.
// Polls the Strata server's GET /metrics and answers the Work Status
// section's GET /status with rows the app draws. No dependencies.
import http from 'node:http';

const TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN;
const CALLBACK = process.env.OPENCHAMBER_HOST_CALLBACK_URL;
const PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT);

const DEFAULT_URL = 'http://127.0.0.1:8080';
const FETCH_TIMEOUT_MS = 3500;
// The sidebar asks for a fresh reading every 2 seconds. Do not let the old
// 3-second cache make the effective refresh every 4 seconds.
const CACHE_FRESH_MS = 1000;
const STALE_MAX_MS = 15 * 60_000;
const NO_KEY_HINT =
  'Strata is rejecting requests without a key. Add your API key in Settings → Extensions → Strata Monitor, or point the Server URL at a proxy that injects one.';

let cache = null; // { at: number, json: object } | null
let cacheError = null;
let lastNeedsConfig; // last value sent to status.set, to avoid repeat calls

// ---------------------------------------------------------------- host calls

const hostCall = async (method, input) => {
  if (!CALLBACK || !TOKEN) throw new Error('This service was not started by OpenChamber.');
  const response = await fetch(`${CALLBACK.replace(/\/+$/, '')}/service/call`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ method, input }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json().catch(() => null);
  if (response.ok && body && body.result !== undefined) return body.result;
  throw new Error(
    (body && body.error && body.error.message) || `OpenChamber answered HTTP ${response.status}.`,
  );
};

const setNeedsConfiguration = async (message) => {
  if (message === lastNeedsConfig) return;
  try {
    await hostCall('status.set', { needsConfiguration: message });
    lastNeedsConfig = message;
  } catch {
    // The host may be unreachable in manual runs; never block on this.
  }
};

const readConfig = async () => {
  // Manual-testing override: STRATA_URL / STRATA_KEY in the environment win
  // over the stored settings, so the service can be tried outside OpenChamber.
  if (process.env.STRATA_URL || process.env.STRATA_KEY) {
    return {
      url: (process.env.STRATA_URL || DEFAULT_URL).trim().replace(/\/+$/, ''),
      key: (process.env.STRATA_KEY || '').trim(),
    };
  }
  let settings = {};
  try {
    const result = await hostCall('settings.read', {});
    settings = (result && result.settings) || {};
  } catch {
    // Not running under OpenChamber: fall through to defaults.
  }
  return {
    url: (String(settings['server-url'] || DEFAULT_URL)).trim().replace(/\/+$/, ''),
    key: String(settings['api-key'] || '').trim(),
  };
};

// ------------------------------------------------------------------- Strata

// Prefer /metrics: it carries the history charts and richer totals. When the
// key is rejected there — a read-only telemetry key held by a proxy, or an
// older build — fall back to /v1/telemetry, which accepts those keys.
const fetchStats = async (url, key) => {
  const headers = key ? { Authorization: `Bearer ${key}` } : {};
  const metricsResponse = await fetch(`${url}/metrics`, {
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (metricsResponse.ok) {
    const json = await metricsResponse.json();
    if (!json || typeof json !== 'object') throw new Error('Strata answered malformed JSON.');
    return { kind: 'metrics', json };
  }
  if (metricsResponse.status !== 401 && metricsResponse.status !== 403) {
    throw new Error(`Strata answered HTTP ${metricsResponse.status}.`);
  }
  const telemetryResponse = await fetch(`${url}/v1/telemetry`, {
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!telemetryResponse.ok) throw new Error(`Strata answered HTTP ${telemetryResponse.status}.`);
  const json = await telemetryResponse.json();
  if (!json || typeof json !== 'object') throw new Error('Strata answered malformed JSON.');
  return { kind: 'telemetry', json };
};

// ------------------------------------------------------------------ helpers

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const gib = (bytes) => {
  const n = num(bytes);
  return n === null ? null : n / 2 ** 30;
};
const fmt1 = (n) => (Math.round(n * 10) / 10).toFixed(1);
const share = (used, total) => {
  const u = num(used);
  const t = num(total);
  if (u === null || t === null || t <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((u / t) * 100)));
};
const series = (values, limit = 60) =>
  Array.isArray(values)
    ? values.filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0).slice(-limit)
    : [];
// OpenChamber rows accept one flat numeric sparkline. Use only finite,
// non-negative samples that Strata actually returned; never invent TX/write
// history or turn missing samples into invented values.
const sparkline = (values, unit, tone, max) => {
  const valuesSeries = series(values);
  if (valuesSeries.length < 2) return undefined;
  return { kind: 'chart', values: valuesSeries, unit, tone, max };
};

const ageLabel = (seconds) => {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))}s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return `${Math.round(seconds / 3600)} h`;
};

// A remaining-time estimate needs both tokens left and a positive read rate.
// Keep it explicit: a rate can change while the prompt is being read.
const etaLabel = (tokensLeft, tokPerS, short = false) => {
  const left = num(tokensLeft);
  const rate = num(tokPerS);
  if (left === null || rate === null || rate <= 0) return null;
  const seconds = Math.max(0, left / rate);
  const label = `~${Math.max(1, Math.ceil(seconds))}s`;
  return short ? label : `${label} left (estimate)`;
};

const bandwidthLabel = (value) => {
  const rate = num(value);
  return rate !== null ? `${fmt1(rate)} MiB/s` : '—';
};

const pushIoRows = (rows, hw, history = {}) => {
  const diskRead = num(hw.diskRead);
  const diskWrite = num(hw.diskWrite);
  const pcieRx = num(hw.pcieRx);
  const pcieTx = num(hw.pcieTx);
  // The row text is the combined current rate, not separate RX/TX labels.
  // A missing half cannot be summed honestly, so show — rather than guessing.
  const diskTotal = diskRead !== null && diskWrite !== null
    ? diskRead + diskWrite
    : null;
  const pcieTotal = pcieRx !== null && pcieTx !== null
    ? pcieRx + pcieTx
    : null;
  const diskChart = sparkline(history.disk_read_mb, 'count', 'accent');
  const pcieChart = sparkline(history.gpu_pcie_rx_mb, 'count', 'accent');
  rows.push({
    kind: 'line',
    id: 'nvme',
    label: 'NVMe',
    value: diskTotal !== null ? bandwidthLabel(diskTotal) : '—',
    content: diskChart,
    tooltip:
      `Combined NVMe read + write in MiB/s.${diskChart ? ' Sparkline: read MiB/s history only; no write history is returned.' : ''}`
      .slice(0, 200),
  });
  rows.push({
    kind: 'line',
    id: 'pcie',
    label: 'PCIe',
    value: pcieTotal !== null ? bandwidthLabel(pcieTotal) : '—',
    content: pcieChart,
    tooltip:
      `Combined PCIe RX + TX in MiB/s.${pcieChart ? ' Sparkline: RX MiB/s history only; no TX history is returned.' : ''}`
      .slice(0, 200),
  });
};

const STATE_LABELS = { idle: 'Idle', reading: 'Prompt', generating: 'Generating' };

// --------------------------------------------------------------------- rows

// GPU, VRAM and temperature rows, shared by the /metrics and /v1/telemetry
// shapes. `hw` maps either one onto the same field names.
const pushHardwareRows = (rows, hw, history = {}) => {
  // GPU load: prefer Strata's own utilisation history for the sparkline.
  const util = num(hw.util);
  const utilTone = util !== null && util >= 95 ? 'warning' : undefined;
  const gpuChart = sparkline(history.gpu_util, 'percent', utilTone);
  rows.push({
    kind: 'line',
    id: 'gpu',
    label: 'GPU Core',
    value: util !== null ? `${Math.round(util)} %` : '—',
    dot: utilTone,
    content:
      gpuChart ??
      (util !== null
        ? { kind: 'bar', value: Math.round(Math.min(100, util)), tone: utilTone }
        : undefined),
    tooltip:
      [typeof hw.name === 'string' && hw.name ? hw.name : undefined,
        gpuChart ? 'Sparkline: GPU utilisation history (%).' : undefined]
        .filter(Boolean).join(' · ') || undefined,
  });

  // Video memory: chart the raw byte history Strata returns. If the total is
  // known, use it as the chart's full-scale maximum.
  const vramUsed = gib(hw.memUsed);
  const vramTotal = gib(hw.memTotal);
  const vramPct = share(hw.memUsed, hw.memTotal);
  const vramTone = vramPct !== null && vramPct >= 92 ? 'warning' : undefined;
  const memTotalBytes = num(hw.memTotal);
  const vramChart = sparkline(
    history.gpu_mem_used,
    'bytes',
    vramTone,
    memTotalBytes !== null && memTotalBytes > 0 ? memTotalBytes : undefined,
  );
  rows.push({
    kind: 'line',
    id: 'vram',
    label: 'VRAM',
    value:
      vramUsed !== null && vramTotal !== null
        ? `${fmt1(vramUsed)} / ${fmt1(vramTotal)} GiB`
        : '—',
    content:
      vramChart ??
      (vramPct !== null ? { kind: 'bar', value: vramPct, tone: vramTone } : undefined),
    tooltip: vramChart ? 'Sparkline: VRAM usage history in bytes.' : undefined,
  });

  // Temperature and power. Strata's power history is the watts sparkline;
  // the current temperature/power text stays in the row value.
  const temp = num(hw.temp);
  const power = num(hw.power);
  const powerLimit = num(hw.powerLimit);
  const tempTone = temp === null ? undefined : temp >= 92 ? 'error' : temp >= 85 ? 'warning' : undefined;
  const powerChart = sparkline(history.gpu_power, 'count', 'accent');
  rows.push({
    kind: 'line',
    id: 'gputemp',
    label: 'GPU Power',
    value:
      temp !== null
        ? `${Math.round(temp)} °C${power !== null ? ` · ${Math.round(power)} W` : ''}`
        : '—',
    dot: tempTone,
    content: powerChart,
    tooltip:
      [powerLimit !== null ? `Power limit ${Math.round(powerLimit)} W` : undefined,
        powerChart ? 'Sparkline: GPU power history in watts (W).' : undefined]
        .filter(Boolean).join(' · ') || undefined,
  });
};

const pushRamRow = (rows, used, total, history = {}) => {
  const ramUsed = gib(used);
  const ramTotal = gib(total);
  const ramPct = share(used, total);
  const ramTone = ramPct !== null && ramPct >= 92 ? 'warning' : undefined;
  const totalBytes = num(total);
  // Strata's ram_used history is in bytes. Use it directly when available;
  // telemetry has no history, so fall back to the current usage bar.
  const ramChart = sparkline(
    history.ram_used,
    'bytes',
    ramTone,
    totalBytes !== null && totalBytes > 0 ? totalBytes : undefined,
  );
  rows.push({
    kind: 'line',
    id: 'ram',
    label: 'RAM',
    value:
      ramUsed !== null && ramTotal !== null
        ? `${fmt1(ramUsed)} / ${fmt1(ramTotal)} GiB`
        : '—',
    content: ramChart ??
      (ramPct !== null ? { kind: 'bar', value: ramPct, tone: ramTone } : undefined),
    tooltip: ramChart ? 'Sparkline: RAM usage history in bytes.' : undefined,
  });
};

const pushCpuRow = (rows, usage, history = {}) => {
  const cpu = num(usage);
  const cpuTone = cpu !== null && cpu >= 95 ? 'warning' : undefined;
  const cpuChart = sparkline(history.cpu, 'percent', cpuTone);
  // Telemetry has no CPU field or history; omit the row when there is nothing
  // honest to show rather than inventing a current value.
  if (cpu === null && !cpuChart) return;
  rows.push({
    kind: 'line',
    id: 'cpu',
    label: 'CPU',
    value: cpu !== null ? `${Math.round(cpu)} %` : '—',
    dot: cpuTone,
    content:
      cpuChart ??
      (cpu !== null
        ? { kind: 'bar', value: Math.round(Math.max(0, Math.min(100, cpu))), tone: cpuTone }
        : undefined),
    tooltip: cpuChart ? 'Sparkline: CPU utilisation history (%).' : undefined,
  });
};

const buildOnlineRows = (m) => {
  const rows = [];
  const engine = m.engine || {};
  const live = m.live || {};
  const hardware = m.hardware || {};
  const totals = m.totals || {};
  const history = m.history || {};

  const state = typeof live.state === 'string' ? live.state : null;
  const stateLabel = STATE_LABELS[state] || (state ? state : '—');
  const serverTooltip =
    num(totals.requests) !== null
      ? `${totals.requests} requests, ${Math.round((num(totals.output_tokens) || 0) / 100) / 10}k output tokens since server start`
      : undefined;
  const stateTone = state === 'reading'
    ? 'info'
    : state === 'generating'
      ? 'accent'
      : state === 'idle'
        ? 'muted'
        : 'warning';
  rows.push({
    kind: 'line',
    id: 'server',
    label: 'Status',
    value: stateLabel === '—' ? '—' : undefined,
    badge: stateLabel === '—' ? undefined : { label: stateLabel, tone: stateTone },
    tooltip: serverTooltip || (typeof live.phase === 'string' ? live.phase : undefined),
  });

  rows.push({
    kind: 'line',
    id: 'model',
    label: 'Model',
    value: typeof engine.model === 'string' && engine.model ? engine.model : '—',
    tooltip: typeof live.phase === 'string' ? live.phase : undefined,
  });

  // Speed: current generation rate plus a chart of the server's own history.
  const tokSeries = series(history.tok_s);
  const currentTok = num(live.tok_s) ?? num(live.tok_s_mean);
  rows.push({
    kind: 'line',
    id: 'speed',
    label: 'Speed',
    value: currentTok !== null ? `${fmt1(currentTok)} tok/s` : '—',
    content: tokSeries.length ? { kind: 'chart', values: tokSeries, unit: 'count', tone: 'accent' } : undefined,
    tooltip:
      num(live.tok_s_window_s) !== null
        ? `Rate over the last ${Math.round(live.tok_s_window_s)}s`
        : undefined,
  });

  // Prompt read speed: show Strata's current prefill rate as text, with the
  // compact ETA beside it while exact progress is available. The sparkline
  // still uses only Strata's own history.
  const prefillChart = sparkline(history.prefill_tok_s_mean, 'count', 'accent');
  const prefillNow = num(live.prefill_tok_s_mean);
  const promptTotal = num(live.prompt_total);
  const promptRead = num(live.prompt_read);
  const promptPct = promptTotal !== null && promptRead !== null
    ? share(promptRead, promptTotal)
    : null;
  // Exact counters are meaningful only while Strata is reading the prompt.
  const hasPromptProgress = state === 'reading' && promptPct !== null;
  const promptLeft = hasPromptProgress
    ? Math.max(0, promptTotal - promptRead)
    : null;
  const promptEta = hasPromptProgress
    ? etaLabel(promptLeft, live.prefill_tok_s_mean)
    : null;
  const promptEtaShort = hasPromptProgress
    ? etaLabel(promptLeft, live.prefill_tok_s_mean, true)
    : null;
  const etaSuffix = promptEta ? ` · ${promptEta}` : '';
  const progressValue = prefillNow !== null && prefillNow > 0
    ? `${Math.round(prefillNow)} tok/s${hasPromptProgress && promptEtaShort ? ` · ${promptEtaShort}` : ''}`
    : '—';
  rows.push({
    kind: 'line',
    id: 'prefill',
    label: 'Prompt',
    value: progressValue,
    // A row has one content slot. Prefer the real tok/s sparkline; if no
    // history is available, retain the old progress bar as a fallback.
    content: prefillChart ??
      (hasPromptProgress ? { kind: 'bar', value: promptPct } : undefined),
    tooltip: hasPromptProgress
      ? `${promptRead} / ${promptTotal} prompt tokens read; ${Math.max(0, promptTotal - promptRead)} left${etaSuffix}`.slice(0, 200)
      : num(live.prompt_tokens) !== null
        ? `${live.prompt_tokens} prompt tokens in the current request`.slice(0, 200)
        : prefillChart
          ? 'Prompt-read tok/s history.'
          : undefined,
  });

  pushHardwareRows(rows, {
    util: hardware.gpu_util,
    memUsed: hardware.gpu_mem_used,
    memTotal: hardware.gpu_mem_total,
    temp: hardware.gpu_temp,
    power: hardware.gpu_power,
    powerLimit: hardware.gpu_power_limit,
  }, history);

  pushIoRows(rows, {
    diskRead: hardware.disk_read_mb,
    diskWrite: hardware.disk_write_mb,
    pcieRx: hardware.gpu_pcie_rx_mb,
    pcieTx: hardware.gpu_pcie_tx_mb,
  }, history);

  pushRamRow(rows, hardware.ram_used, hardware.ram_total, history);

  pushCpuRow(rows, hardware.cpu, history);

  // Work in flight. Keep this row at the bottom of the sidebar.
  const queued = num(live.queued) ?? 0;
  const active = state && state !== 'idle' ? 1 : 0;
  rows.push({
    kind: 'line',
    id: 'work',
    label: 'Work',
    value: `${active} active · ${queued} queued`,
    dot: queued > 0 ? 'warning' : undefined,
    tooltip: typeof live.phase === 'string' ? live.phase : undefined,
  });

  return rows;
};

// The same rows from GET /v1/telemetry, for servers whose /metrics endpoint
// rejects a read-only telemetry key. Telemetry carries no history series,
// so the speed rows show current values without charts.
const buildTelemetryRows = (t) => {
  const rows = [];
  const instance = t.instance || {};
  const model = t.model || {};
  const work = t.work || {};
  const rates = t.rates || {};
  const totals = t.totals || {};
  const devices = Array.isArray(t.devices) ? t.devices : [];
  const device = devices.length ? devices[0] : {};
  const ram = t.ram || {};

  const draining = instance.state === 'draining';
  const active = num(work.active) ?? 0;
  const loaded = model.loaded === true;
  const stateLabel = !loaded ? 'Unloaded' : active > 0 ? 'Working' : 'Idle';
  const serverTooltip =
    num(totals.requests) !== null
      ? `${totals.requests} requests, ${Math.round((num(totals.output_tokens) || 0) / 100) / 10}k output tokens since server start`
      : undefined;
  const telemetryTone = !loaded
    ? 'error'
    : draining
      ? 'warning'
      : active > 0
        ? 'accent'
        : 'muted';
  rows.push({
    kind: 'line',
    id: 'server',
    label: 'Strata',
    badge: { label: draining ? 'Draining' : stateLabel, tone: telemetryTone },
    tooltip: serverTooltip || undefined,
  });

  rows.push({
    kind: 'line',
    id: 'model',
    label: 'Model',
    value: typeof model.id === 'string' && model.id ? model.id : '—',
    tooltip: num(model.context) !== null ? `Context ${model.context} tokens` : undefined,
  });

  const answerTok = num(rates.answer_tok_s);
  rows.push({
    kind: 'line',
    id: 'speed',
    label: 'Speed',
    value: answerTok !== null ? `${fmt1(answerTok)} tok/s` : '—',
    tooltip:
      num(rates.answer_window_s) !== null
        ? `Rate over the last ${Math.round(rates.answer_window_s)}s`
        : undefined,
  });

  const prefillTok = num(rates.prefill_tok_s);
  const request = Array.isArray(work.requests)
    ? work.requests.find((row) =>
        row && typeof row === 'object' &&
        (row.state === 'reading' || row.state === 'admitted') &&
        num(row.prompt_tokens) !== null,
      )
    : null;
  const promptTokens = num(request?.prompt_tokens);
  const promptRead = num(request?.prompt_read);
  const sampledAt = num(t.sampled_at);
  const admittedAt = num(request?.admitted_at);
  const elapsedS = sampledAt !== null && admittedAt !== null
    ? Math.max(0, sampledAt - admittedAt)
    : null;
  // Telemetry does not expose the global live prompt counters. Estimate only
  // for a request that is still reading/admitted, not one already generating.
  const reading = request && !(num(request.first_engine_token_s) > 0) &&
    !(num(request.generated) > 0);
  const estimatedRead = reading && promptTokens !== null && promptTokens > 0 &&
    prefillTok !== null && prefillTok > 0 && elapsedS !== null
    ? elapsedS * prefillTok
    : null;
  const exactPct = promptRead !== null && promptTokens !== null
    ? share(promptRead, promptTokens)
    : null;
  const estimatePct = exactPct === null && estimatedRead !== null
    ? share(estimatedRead, promptTokens)
    : null;
  const promptPct = exactPct ?? estimatePct;
  const isEstimate = exactPct === null && estimatePct !== null;
  const promptLeft = promptPct !== null
    ? Math.max(0, promptTokens - (isEstimate ? estimatedRead : promptRead))
    : null;
  const promptEta = promptPct !== null ? etaLabel(promptLeft, prefillTok) : null;
  const promptEtaShort = promptPct !== null ? etaLabel(promptLeft, prefillTok, true) : null;
  const etaSuffix = promptEta ? ` · ${promptEta}` : '';
  const progressValue = prefillTok !== null && prefillTok > 0
    ? `${Math.round(prefillTok)} tok/s${promptPct !== null && promptEtaShort ? ` · ${promptEtaShort}` : ''}`
    : '—';
  const telemetryPrefillChart = sparkline(t.history?.prefill_tok_s_mean, 'count', 'accent');
  rows.push({
    kind: 'line',
    id: 'prefill',
    label: 'Prompt read',
    value: progressValue,
    content: telemetryPrefillChart ??
      (promptPct !== null
        ? { kind: 'bar', value: promptPct, tone: isEstimate ? 'warning' : undefined }
        : undefined),
    tooltip: promptPct !== null
      ? isEstimate
        ? `Estimated ${promptPct}% read (${Math.round(estimatedRead)} of ${promptTokens} tokens) from ${Math.round(elapsedS)}s at ${Math.round(prefillTok)} tok/s${etaSuffix}`
        : `${promptRead} / ${promptTokens} prompt tokens read; ${Math.max(0, promptTokens - promptRead)} left${etaSuffix}`
      : undefined,
  });

  pushHardwareRows(rows, {
    util: device.util,
    memUsed: device.mem_used,
    memTotal: device.mem_total,
    temp: device.temp,
    power: device.power,
    powerLimit: device.power_limit,
    name: device.name,
  }, t.history || {});

  pushIoRows(rows, {
    diskRead: t.disk_read_mb,
    diskWrite: t.disk_write_mb,
    pcieRx: device.pcie_rx_mb ?? t.gpu_pcie_rx_mb,
    pcieTx: device.pcie_tx_mb ?? t.gpu_pcie_tx_mb,
  }, t.history || {});

  pushRamRow(rows, ram.used, ram.total, t.history || {});

  pushCpuRow(rows, t.cpu, t.history || {});

  if (devices.length > 1) {
    rows.push({
      kind: 'note',
      id: 'multi-gpu',
      text: `Showing GPU 0 of ${devices.length}.`,
      tone: 'muted',
    });
  }
  rows.push({
    kind: 'note',
    id: 'telemetry-mode',
    text: "Read-only telemetry key: this server's /metrics endpoint did not accept it, so speed history charts are unavailable.",
    tone: 'muted',
  });

  // Keep Work as the final row in both metrics and telemetry fallbacks.
  const queued = num(work.queued) ?? 0;
  rows.push({
    kind: 'line',
    id: 'work',
    label: 'Work',
    value: `${active} active · ${queued} queued`,
    dot: queued > 0 ? 'warning' : undefined,
  });

  return rows;
};

const statusView = async () => {
  const { url, key } = await readConfig();
  const now = Date.now();
  let authProblem = false;
  if (!cache || now - cache.at > CACHE_FRESH_MS) {
    try {
      cache = { at: now, ...(await fetchStats(url, key)) };
      cacheError = null;
    } catch (error) {
      cacheError = error instanceof Error ? error.message : String(error);
      // No key stored and Strata answered 401/403: either add one here or
      // use a proxy that injects it. Anything else is a plain failure.
      authProblem = !key && /HTTP 40[13]/.test(cacheError);
    }
  }
  await setNeedsConfiguration(authProblem ? NO_KEY_HINT : null);

  if (cache) {
    const ageS = (now - cache.at) / 1000;
    const rows =
      cache.kind === 'telemetry'
        ? buildTelemetryRows(cache.json)
        : buildOnlineRows(cache.json);
    if (authProblem) {
      rows.push({ kind: 'note', id: 'needs-key', text: NO_KEY_HINT, tone: 'warning' });
    } else if (cacheError) {
      rows.push({
        kind: 'note',
        id: 'stale',
        text:
          ageS > STALE_MAX_MS / 1000
            ? `Strata is not answering (${cacheError}). Last reading is older than 15 min.`
            : `Strata is not answering (${cacheError}). Showing the reading from ${ageLabel(ageS)} ago.`,
        tone: 'warning',
      });
    }
    return { rows };
  }

  return {
    rows: [
      { kind: 'line', id: 'server', label: 'Server', dot: 'error', value: 'Offline' },
      {
        kind: 'note',
        id: authProblem ? 'needs-key' : 'unreachable',
        text: authProblem ? NO_KEY_HINT : `Strata is not reachable at ${url} (${cacheError || 'no reading yet'}).`,
        tone: authProblem ? 'warning' : 'error',
      },
    ],
  };
};

// -------------------------------------------------------------------- server

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

const server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${TOKEN}`) {
    send(res, 401, {});
    return;
  }
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (path === '/health' && req.method === 'GET') {
    send(res, 200, {});
    return;
  }
  if (path === '/status') {
    if (req.method === 'POST') {
      // A row control was clicked; this version has none, so acknowledge.
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => send(res, 200, {}));
      return;
    }
    statusView().then(
      (view) => send(res, 200, view),
      (error) =>
        send(res, 200, {
          rows: [
            {
              kind: 'note',
              id: 'internal',
              text: `Strata Monitor failed to build stats: ${error instanceof Error ? error.message : String(error)}`,
              tone: 'error',
            },
          ],
        }),
    );
    return;
  }
  send(res, 404, {});
});

server.listen(PORT, '127.0.0.1', () => {
  // Readiness is signalled by GET /health answering 200.
});
