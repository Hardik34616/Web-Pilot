// WebPilot: Insights — Shared zero-dependency telemetry sanitization & aggregation engine.
// Used identically in both the Chrome Extension dashboard and the Node.js observability server.

export const INSIGHTS_BRAND = {
  name: 'WebPilot: Insights',
  tagline: 'Real-time intelligence behind every action.',
};

export const HEARTBEAT_TTL_MS = 45_000;
export const MAX_RETAINED_EVENTS = 1000;

export const FEATURE_META = {
  agent: { label: 'Browser Agent', order: 1 },
  ai: { label: 'AI Planning & LLM', order: 2 },
  voice: { label: 'Voice Mode', order: 3 },
  dev: { label: 'Developer Mode', order: 4 },
  dub: { label: 'Dubbing & Transcription', order: 5 },
  backend: { label: 'Backend Services', order: 6 },
};

export const PROVIDER_META = {
  groq: { label: 'Groq' },
  openrouter: { label: 'OpenRouter' },
  gemini: { label: 'Google Gemini' },
  elevenlabs: { label: 'ElevenLabs' },
  github: { label: 'GitHub API' },
  backend: { label: 'Local Backend' },
  browser: { label: 'Chrome Automation' },
};

const SENSITIVE_KEY_RE = /(?:gsk_[a-zA-Z0-9_-]{8,}|sk-or-[a-zA-Z0-9_-]{8,}|sk_[a-zA-Z0-9_-]{8,}|AIza[0-9A-Za-z_-]{12,}|gh[pou]_[a-zA-Z0-9_-]{8,}|github_pat_[a-zA-Z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{10,})/g;
const SAFE_META_KEYS = new Set(['mode', 'stepsDone', 'stepsFailed', 'language', 'category', 'route', 'method', 'source', 'actionType', 'cached', 'errorKind', 'sawImage', 'surface']);
const VALID_KINDS = new Set(['request', 'task', 'heartbeat']);
const VALID_STATUS = new Set(['ok', 'error', 'stopped', 'blocked']);

function clampStr(v, max = 80) {
  return String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Extract hostname only (never query params, tokens, or paths with user data). */
export function safeHost(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    return u.hostname ? u.hostname.replace(/^www\./, '').slice(0, 80) : '';
  } catch {
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(s)) return s.toLowerCase().slice(0, 80);
    return '';
  }
}

export function redactSensitiveText(text, max = 180) {
  if (text == null || text === '') return '';
  return clampStr(String(text).replace(SENSITIVE_KEY_RE, '[redacted]'), max);
}

function normalizeFeature(f, action = '') {
  const v = clampStr(f, 24).toLowerCase();
  if (FEATURE_META[v]) return v;
  const act = String(action || '').toLowerCase();
  if (act.startsWith('voice.')) return 'voice';
  if (act.startsWith('dev.')) return 'dev';
  if (act.startsWith('dub.')) return 'dub';
  if (act.startsWith('ai.')) return 'ai';
  if (act.startsWith('http.') || act.startsWith('backend.')) return 'backend';
  return 'agent';
}

/** Strict sanitizer ensuring private messages, credentials, API keys, and PII are never stored. */
export function sanitizeTelemetryEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ts = Number.isFinite(+raw.ts) && +raw.ts > 0 ? Math.round(+raw.ts) : Date.now();
  const kind = VALID_KINDS.has(raw.kind) ? raw.kind : 'request';
  const action = clampStr(raw.action || 'operation', 64) || 'operation';
  const feature = normalizeFeature(raw.feature, action);
  const status = VALID_STATUS.has(raw.status) ? raw.status : 'ok';
  const rawLat = Number(raw.latencyMs);
  const latencyMs = Number.isFinite(rawLat) && rawLat >= 0 ? Math.min(Math.round(rawLat), 600_000) : 0;

  const meta = {};
  if (raw.meta && typeof raw.meta === 'object') {
    for (const [k, v] of Object.entries(raw.meta)) {
      if (!SAFE_META_KEYS.has(k)) continue;
      if (typeof v === 'number' && Number.isFinite(v)) meta[k] = v;
      else if (typeof v === 'boolean') meta[k] = v;
      else if (typeof v === 'string' && v.trim()) meta[k] = redactSensitiveText(v, 48);
    }
  }

  const out = {
    id: clampStr(raw.id, 64) || `ev_${ts.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    ts,
    kind,
    feature,
    action,
    provider: clampStr(raw.provider, 24).toLowerCase(),
    model: clampStr(raw.model, 72),
    status,
    latencyMs,
    deviceId: clampStr(raw.deviceId, 48),
    sessionId: clampStr(raw.sessionId, 48),
    host: safeHost(raw.host || raw.url),
  };

  if (Number.isFinite(+raw.statusCode) && +raw.statusCode > 0) out.statusCode = Math.round(+raw.statusCode);
  if (status === 'error' || raw.error) out.error = redactSensitiveText(raw.error || 'Operation failed', 180);
  if (Object.keys(meta).length) out.meta = meta;
  return out;
}

export function percentile(sortedValues, p) {
  if (!sortedValues || !sortedValues.length) return 0;
  const rank = Math.max(0, Math.min(sortedValues.length - 1, Math.ceil((p / 100) * sortedValues.length) - 1));
  return sortedValues[rank];
}

function summarizeLatency(items) {
  const vals = items.map((e) => e.latencyMs).filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  if (!vals.length) return { avg: 0, p50: 0, p95: 0, max: 0 };
  const sum = vals.reduce((acc, v) => acc + v, 0);
  return {
    avg: Math.round(sum / vals.length),
    p50: Math.round(percentile(vals, 50)),
    p95: Math.round(percentile(vals, 95)),
    max: Math.round(vals[vals.length - 1]),
  };
}

function chooseBucketSize(windowMs, buckets = 24) {
  if (windowMs <= 60_000) return 5_000;
  if (windowMs <= 5 * 60_000) return 15_000;
  if (windowMs <= 15 * 60_000) return 45_000;
  if (windowMs <= 60 * 60_000) return 180_000;
  return Math.max(60_000, Math.ceil(windowMs / buckets));
}

function formatBucketLabel(ts, windowMs) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return windowMs <= 5 * 60_000 ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`;
}

/**
 * Compute all real-time observability metrics strictly from actual telemetry events & active heartbeats.
 * Zero simulated, randomized, or hardcoded metrics.
 */
export function computeInsightsMetrics(rawEvents = [], rawHeartbeats = [], opts = {}) {
  const now = Number.isFinite(+opts.now) ? +opts.now : Date.now();
  const windowMs = opts.windowMs === 0 ? 0 : Math.max(60_000, Number(opts.windowMs || 15 * 60_000));
  const cutoff = windowMs === 0 ? 0 : now - windowMs;

  const dedup = new Map();
  for (const raw of rawEvents) {
    const ev = sanitizeTelemetryEvent(raw);
    if (!ev || ev.kind === 'heartbeat') continue;
    dedup.set(ev.id, ev);
  }
  const allEvents = [...dedup.values()].sort((a, b) => a.ts - b.ts);
  const scoped = cutoff > 0 ? allEvents.filter((e) => e.ts >= cutoff) : allEvents;

  const requests = scoped.filter((e) => e.kind === 'request');
  const tasks = scoped.filter((e) => e.kind === 'task');

  // Request traffic (live last 60s + rolling window RPM)
  const reqLast1m = allEvents.filter((e) => e.kind === 'request' && e.ts >= now - 60_000 && e.ts <= now + 5_000).length;
  const actualSpanMs = requests.length >= 2
    ? Math.max(60_000, Math.min(windowMs || Infinity, now - requests[0].ts))
    : 60_000;
  const avgRpm = Number((requests.length / (actualSpanMs / 60_000)).toFixed(1));

  // Error monitoring
  const failedRequests = requests.filter((r) => r.status === 'error').length;
  const errorRatePct = requests.length ? Number(((failedRequests / requests.length) * 100).toFixed(1)) : 0;

  // Request latency distribution (Avg, P50, P95, Max)
  const lat = summarizeLatency(requests);

  // Active users / connected extension instances strictly from recent heartbeats & recent events (45s TTL)
  const activeDevicesMap = new Map();
  const activeSessionsMap = new Map();
  for (const hb of Array.isArray(rawHeartbeats) ? rawHeartbeats : []) {
    if (!hb || typeof hb !== 'object') continue;
    const seen = Number(hb.lastSeen || hb.ts || 0);
    if (now - seen > HEARTBEAT_TTL_MS) continue;
    const dev = clampStr(hb.deviceId, 48);
    const sess = clampStr(hb.sessionId, 48);
    if (dev) {
      const prev = activeDevicesMap.get(dev);
      if (!prev || seen > prev.lastSeen) activeDevicesMap.set(dev, { deviceId: dev, surface: clampStr(hb.surface || 'extension', 24), lastSeen: seen });
    }
    if (sess) activeSessionsMap.set(sess, { sessionId: sess, deviceId: dev, surface: clampStr(hb.surface || 'extension', 24), lastSeen: seen });
  }
  for (const ev of allEvents) {
    if (now - ev.ts > HEARTBEAT_TTL_MS) continue;
    if (ev.deviceId && !activeDevicesMap.has(ev.deviceId)) {
      activeDevicesMap.set(ev.deviceId, { deviceId: ev.deviceId, surface: 'active', lastSeen: ev.ts });
    }
    if (ev.sessionId && !activeSessionsMap.has(ev.sessionId)) {
      activeSessionsMap.set(ev.sessionId, { sessionId: ev.sessionId, deviceId: ev.deviceId, surface: 'active', lastSeen: ev.ts });
    }
  }

  // Task completion breakdown
  const tasksSucceeded = tasks.filter((t) => t.status === 'ok').length;
  const tasksFailed = tasks.filter((t) => t.status === 'error' || t.status === 'blocked').length;
  const tasksStopped = tasks.filter((t) => t.status === 'stopped').length;
  const taskDecided = tasksSucceeded + tasksFailed;
  const taskSuccessRatePct = taskDecided ? Number(((tasksSucceeded / taskDecided) * 100).toFixed(1)) : (tasks.length ? 100 : 0);

  // Feature-wise usage and performance breakdown
  const featureStats = {};
  for (const key of Object.keys(FEATURE_META)) {
    featureStats[key] = {
      key,
      label: FEATURE_META[key].label,
      order: FEATURE_META[key].order,
      requests: 0,
      errors: 0,
      errorRatePct: 0,
      avgLatencyMs: 0,
      p95LatencyMs: 0,
      tasks: 0,
      tasksSucceeded: 0,
      tasksFailed: 0,
      sharePct: 0,
      lastUsedAt: 0,
      _items: [],
    };
  }
  for (const ev of scoped) {
    const f = featureStats[ev.feature] || featureStats.agent;
    if (ev.ts > f.lastUsedAt) f.lastUsedAt = ev.ts;
    if (ev.kind === 'request') {
      f.requests++;
      if (ev.status === 'error') f.errors++;
      f._items.push(ev);
    } else if (ev.kind === 'task') {
      f.tasks++;
      if (ev.status === 'ok') f.tasksSucceeded++;
      else if (ev.status === 'error' || ev.status === 'blocked') f.tasksFailed++;
    }
  }
  const byFeature = Object.values(featureStats)
    .map((f) => {
      const fl = summarizeLatency(f._items);
      const out = { ...f };
      delete out._items;
      out.avgLatencyMs = fl.avg;
      out.p95LatencyMs = fl.p95;
      out.errorRatePct = f.requests ? Number(((f.errors / f.requests) * 100).toFixed(1)) : 0;
      out.sharePct = requests.length ? Number(((f.requests / requests.length) * 100).toFixed(1)) : 0;
      return out;
    })
    .sort((a, b) => (b.requests + b.tasks) - (a.requests + a.tasks) || a.order - b.order);

  // AI & service provider performance monitoring
  const provStats = {};
  for (const key of ['groq', 'openrouter', 'gemini', 'elevenlabs', 'github', 'backend']) {
    provStats[key] = {
      key,
      label: PROVIDER_META[key].label,
      requests: 0,
      errors: 0,
      errorRatePct: 0,
      avgLatencyMs: 0,
      p95LatencyMs: 0,
      models: new Set(),
      lastUsedAt: 0,
      lastError: '',
      _items: [],
    };
  }
  for (const r of requests) {
    if (!r.provider || !provStats[r.provider]) continue;
    const p = provStats[r.provider];
    p.requests++;
    if (r.status === 'error') {
      p.errors++;
      if (r.error) p.lastError = r.error;
    }
    if (r.model) p.models.add(r.model);
    if (r.ts > p.lastUsedAt) p.lastUsedAt = r.ts;
    p._items.push(r);
  }
  const byProvider = Object.values(provStats)
    .map((p) => {
      const pl = summarizeLatency(p._items);
      const errPct = p.requests ? Number(((p.errors / p.requests) * 100).toFixed(1)) : 0;
      const health = !p.requests ? 'standby' : errPct >= 30 ? 'down' : errPct > 0 ? 'degraded' : 'healthy';
      return {
        key: p.key,
        label: p.label,
        requests: p.requests,
        errors: p.errors,
        errorRatePct: errPct,
        avgLatencyMs: pl.avg,
        p95LatencyMs: pl.p95,
        models: [...p.models].slice(0, 5),
        lastUsedAt: p.lastUsedAt,
        lastError: p.lastError,
        health,
      };
    })
    .sort((a, b) => b.requests - a.requests);

  // Time-series buckets strictly computed from scoped timestamps
  const effectiveSpanMs = windowMs || Math.max(60_000, allEvents.length ? now - allEvents[0].ts : 15 * 60_000);
  const stepMs = chooseBucketSize(effectiveSpanMs, 24);
  const bucketCount = Math.max(8, Math.min(36, Math.ceil(effectiveSpanMs / stepMs)));
  const startBucketTs = now - bucketCount * stepMs;
  const buckets = Array.from({ length: bucketCount }, (_, idx) => ({
    ts: startBucketTs + idx * stepMs,
    label: formatBucketLabel(startBucketTs + (idx + 1) * stepMs, effectiveSpanMs),
    requests: 0,
    errors: 0,
    avgLatencyMs: 0,
    p95LatencyMs: 0,
    _lat: [],
  }));
  for (const r of requests) {
    const idx = Math.floor((r.ts - startBucketTs) / stepMs);
    if (idx < 0 || idx >= buckets.length) continue;
    const b = buckets[idx];
    b.requests++;
    if (r.status === 'error') b.errors++;
    if (Number.isFinite(r.latencyMs) && r.latencyMs >= 0) b._lat.push(r.latencyMs);
  }
  const series = buckets.map((b) => {
    const bl = b._lat.length ? summarizeLatency(b._lat.map((latencyMs) => ({ latencyMs }))) : { avg: 0, p95: 0 };
    return {
      ts: b.ts,
      label: b.label,
      requests: b.requests,
      errors: b.errors,
      avgLatencyMs: bl.avg,
      p95LatencyMs: bl.p95,
    };
  });

  // Overall system health derived from recent error rate & latency
  const recentWindow = allEvents.filter((e) => e.kind === 'request' && e.ts >= now - 5 * 60_000);
  const recentErrors = recentWindow.filter((e) => e.status === 'error').length;
  const recentErrPct = recentWindow.length ? (recentErrors / recentWindow.length) * 100 : 0;
  const healthStatus = recentErrPct >= 25 ? 'critical' : (recentErrPct >= 5 || lat.p95 > 12_000) ? 'degraded' : 'healthy';

  return {
    generatedAt: now,
    windowMs,
    kpi: {
      requestsPerMinute: reqLast1m,
      avgRpm,
      totalRequests: requests.length,
      failedRequests,
      errorRatePct,
      avgLatencyMs: lat.avg,
      p50LatencyMs: lat.p50,
      p95LatencyMs: lat.p95,
      maxLatencyMs: lat.max,
      activeDevices: activeDevicesMap.size,
      activeSessions: activeSessionsMap.size,
    },
    tasks: {
      total: tasks.length,
      succeeded: tasksSucceeded,
      failed: tasksFailed,
      stopped: tasksStopped,
      successRatePct: taskSuccessRatePct,
    },
    health: {
      status: healthStatus,
      recentRequests: recentWindow.length,
      recentErrors,
      lastEventAt: allEvents.length ? allEvents[allEvents.length - 1].ts : 0,
    },
    series,
    byFeature,
    byProvider,
    activeDeviceList: [...activeDevicesMap.values()],
    recentErrors: scoped.filter((e) => e.status === 'error').slice(-25).reverse(),
    recentActivity: [...scoped].reverse().slice(0, 120),
  };
}
