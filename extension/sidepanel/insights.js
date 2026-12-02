// WebPilot: Insights — Live Observability Dashboard Controller
// Consumes real telemetry from Chrome Extension local storage AND/OR Backend SSE stream.
// Zero hardcoded, simulated, or randomized metrics.

import { computeInsightsMetrics, FEATURE_META, HEARTBEAT_TTL_MS } from './insights-core.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const hasChromeStorage = typeof chrome !== 'undefined' && !!chrome.storage?.local;
let backendBase = hasChromeStorage ? 'http://127.0.0.1:8787' : '';
let backendToken = '';
let windowMs = 15 * 60_000;
let activeFilter = 'all';
let searchQuery = '';

let localEvents = [];
let localDevices = [];
let serverPayload = null;
let serverEvents = [];
let serverConnected = false;
let sse = null;
let lastRendered = null;

function applyTheme(t) {
  const theme = ['light', 'dark', 'system'].includes(t) ? t : 'system';
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('wp-theme', theme); } catch {}
  const sel = $('#themeSelect');
  if (sel && sel.value !== theme) sel.value = theme;
}

function relTime(ts) {
  if (!ts) return 'Waiting for activity';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 5) return 'Just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

function clockTime(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function fmtUptime(sec) {
  if (sec == null) return '';
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

function buildCombinedSummary() {
  const now = Date.now();
  const combinedEvents = new Map();
  for (const ev of serverEvents) if (ev?.id) combinedEvents.set(ev.id, ev);
  for (const ev of localEvents) if (ev?.id) combinedEvents.set(ev.id, ev);

  const combinedHeartbeats = new Map();
  for (const hb of (serverPayload?.activeDeviceList || [])) {
    if (hb?.deviceId) combinedHeartbeats.set(`dev:${hb.deviceId}`, hb);
  }
  for (const hb of localDevices) {
    const key = hb?.sessionId || hb?.deviceId;
    if (key) combinedHeartbeats.set(key, hb);
  }

  // When viewing in standalone web mode directly from the server, use serverPayload computed over all retained server events.
  if (!hasChromeStorage && serverPayload) {
    return serverPayload;
  }
  const computed = computeInsightsMetrics([...combinedEvents.values()], [...combinedHeartbeats.values()], { now, windowMs });
  return {
    ...computed,
    serverHealth: serverPayload?.serverHealth || null,
  };
}

function updateLiveStateBadge() {
  const pill = $('#liveBadge');
  const txt = $('#liveText');
  const tr = $('#transportVal');
  const sv = $('#serverVal');
  if (hasChromeStorage && serverConnected) {
    pill.dataset.state = 'live';
    txt.textContent = 'Live · Extension + SSE';
    tr.textContent = 'Extension Storage + Server SSE';
  } else if (hasChromeStorage) {
    pill.dataset.state = 'live';
    txt.textContent = 'Live · Extension';
    tr.textContent = 'Chrome Extension Live Stream';
  } else if (serverConnected) {
    pill.dataset.state = 'live';
    txt.textContent = 'Live · SSE';
    tr.textContent = 'Server-Sent Events';
  } else {
    pill.dataset.state = 'error';
    txt.textContent = 'Reconnecting…';
    tr.textContent = 'Disconnected';
  }

  const sh = serverPayload?.serverHealth;
  if (serverConnected && sh) {
    sv.textContent = `Online · up ${fmtUptime(sh.uptimeSec)}${sh.elevenLabsConfigured ? ' · ElevenLabs ready' : ''}`;
  } else if (serverConnected) {
    sv.textContent = 'Online';
  } else {
    sv.textContent = hasChromeStorage ? 'Not running (Extension mode active)' : 'Offline';
  }
}

function renderKPIs(m) {
  const k = m.kpi;
  $('#kpiRpm').innerHTML = `${k.requestsPerMinute}<span class="kpi-unit">/min</span>`;
  $('#kpiRpmSub').textContent = `${k.totalRequests} requests in window · ${k.avgRpm}/min avg`;

  $('#kpiErrors').innerHTML = `${k.failedRequests}<span class="kpi-unit"> failed</span>`;
  const errBadge = $('#kpiErrBadge');
  errBadge.textContent = `${k.errorRatePct.toFixed(1)}%`;
  errBadge.className = `kpi-badge ${k.errorRatePct >= 15 ? 'danger' : k.errorRatePct > 0 ? 'warn' : 'ok'}`;
  $('#kpiErrSub').textContent = k.totalRequests
    ? `${k.errorRatePct.toFixed(1)}% failure rate across ${k.totalRequests} requests`
    : 'No failed requests observed';

  $('#kpiAvgLat').innerHTML = `${k.avgLatencyMs}<span class="kpi-unit"> ms</span>`;
  $('#kpiAvgLatSub').textContent = `Median (P50): ${k.p50LatencyMs} ms`;

  $('#kpiP95Lat').innerHTML = `${k.p95LatencyMs}<span class="kpi-unit"> ms</span>`;
  $('#kpiP95LatSub').textContent = `Peak: ${k.maxLatencyMs} ms · 95% within SLA`;

  $('#kpiDevices').innerHTML = `${k.activeDevices}<span class="kpi-unit"> active</span>`;
  const sessLabel = k.activeSessions === 1 ? '1 open view' : `${k.activeSessions} open views`;
  $('#kpiDevicesSub').textContent = k.activeDevices
    ? `${sessLabel} (45s heartbeat window)`
    : 'No active instances reporting';
  $('#sessionsVal').textContent = sessLabel;

  const hs = $('#healthStatus');
  const hl = $('#healthLabel');
  hs.className = `health-chip ${m.health.status}`;
  hl.textContent = m.health.status === 'critical' ? 'Errors Elevated' : m.health.status === 'degraded' ? 'Degraded' : 'Operational';
  $('#lastEventVal').textContent = relTime(m.health.lastEventAt);
}

function renderTasks(m) {
  const t = m.tasks;
  $('#taskTotalPill').textContent = `${t.total} task${t.total === 1 ? '' : 's'}`;
  $('#tasksOkCount').textContent = t.succeeded;
  $('#tasksFailCount').textContent = t.failed;
  $('#tasksStopCount').textContent = t.stopped;

  const circ = 2 * Math.PI * 46;
  const okArc = $('#donutOkArc');
  const errArc = $('#donutErrArc');
  if (!t.total) {
    $('#taskRatePct').textContent = '—';
    okArc.setAttribute('stroke-dasharray', `0 ${circ}`);
    errArc.setAttribute('stroke-dasharray', `0 ${circ}`);
    return;
  }
  $('#taskRatePct').textContent = `${t.successRatePct.toFixed(0)}%`;
  const okLen = (t.succeeded / t.total) * circ;
  const failLen = (t.failed / t.total) * circ;
  okArc.setAttribute('stroke-dasharray', `${okLen.toFixed(1)} ${circ}`);
  errArc.setAttribute('stroke-dasharray', `${failLen.toFixed(1)} ${circ}`);
  errArc.setAttribute('stroke-dashoffset', `${(-okLen).toFixed(1)}`);
}

function renderFeatures(m) {
  const box = $('#featureList');
  const list = m.byFeature || [];
  const maxActivity = Math.max(1, ...list.map((f) => f.requests + f.tasks));
  box.innerHTML = list.map((f) => {
    const count = f.requests + f.tasks;
    const width = count ? Math.max(4, Math.round((count / maxActivity) * 100)) : 0;
    const errCls = f.errorRatePct > 0 ? 'style="color:var(--danger)"' : '';
    return `
      <div class="feat-row">
        <div class="feat-top">
          <span class="feat-name">${esc(f.label)}</span>
          <div class="feat-metrics">
            <span>${f.requests} req · ${f.tasks} tasks</span>
            <span ${errCls}>${f.errors} err (${f.errorRatePct.toFixed(1)}%)</span>
            <span>avg ${f.avgLatencyMs}ms · p95 ${f.p95LatencyMs}ms</span>
          </div>
        </div>
        <div class="feat-bar-bg"><div class="feat-bar-fill" style="width:${width}%"></div></div>
      </div>`;
  }).join('');
}

function renderProviders(m) {
  const tbody = $('#providerRows');
  const list = m.byProvider || [];
  if (!list.length) {
    tbody.innerHTML = '<tr class="empty-row"><td colspan="8">No provider calls recorded yet.</td></tr>';
    return;
  }
  tbody.innerHTML = list.map((p) => {
    const models = p.models?.length ? p.models.map((x) => `<code>${esc(x)}</code>`).join(' ') : '<span class="muted">—</span>';
    const errNote = p.lastError ? `<div class="err-text" title="${esc(p.lastError)}">${esc(p.lastError)}</div>` : '';
    const stLabel = p.health === 'healthy' ? 'Healthy' : p.health === 'degraded' ? 'Degraded' : p.health === 'down' ? 'Issues' : 'Standby';
    return `
      <tr>
        <td><strong>${esc(p.label)}</strong></td>
        <td><span class="pill-tag st-${esc(p.health)}">${stLabel}</span></td>
        <td class="mono">${p.requests}</td>
        <td class="mono">${p.errors}</td>
        <td class="mono">${p.errorRatePct.toFixed(1)}%</td>
        <td class="mono">${p.avgLatencyMs} ms</td>
        <td class="mono">${p.p95LatencyMs} ms</td>
        <td>${models}${errNote}</td>
      </tr>`;
  }).join('');
}

function renderActivityLog(m) {
  const tbody = $('#activityRows');
  const q = searchQuery.trim().toLowerCase();
  const rows = (m.recentActivity || []).filter((ev) => {
    if (activeFilter === 'errors' && ev.status !== 'error') return false;
    if (activeFilter !== 'all' && activeFilter !== 'errors' && ev.feature !== activeFilter) return false;
    if (!q) return true;
    const hay = `${ev.action} ${ev.feature} ${ev.provider} ${ev.model} ${ev.host} ${ev.error || ''}`.toLowerCase();
    return hay.includes(q);
  });
  if (!rows.length) {
    tbody.innerHTML = '<tr class="empty-row"><td colspan="7">No matching telemetry events yet. Perform any action in WebPilot AI to see live telemetry here.</td></tr>';
    return;
  }
  tbody.innerHTML = rows.slice(0, 100).map((ev) => {
    const featName = FEATURE_META[ev.feature]?.label || ev.feature;
    const target = [ev.provider, ev.model, ev.host].filter(Boolean).join(' · ') || 'local';
    const detail = ev.error
      ? `<span class="err-text" title="${esc(ev.error)}">${esc(ev.error)}</span>`
      : ev.meta?.mode
        ? `<span class="muted">mode: ${esc(ev.meta.mode)}${ev.meta.stepsDone != null ? ` · ${ev.meta.stepsDone} steps` : ''}</span>`
        : ev.statusCode
          ? `<span class="muted">HTTP ${ev.statusCode}</span>`
          : `<span class="muted">${esc(ev.kind)}</span>`;
    return `
      <tr>
        <td class="mono muted">${clockTime(ev.ts)}</td>
        <td><span class="pill-tag st-${esc(ev.status)}">${esc(ev.status.toUpperCase())}</span></td>
        <td><span class="pill-tag feat-tag">${esc(featName)}</span></td>
        <td class="mono">${esc(ev.action)}</td>
        <td class="mono muted">${esc(target)}</td>
        <td class="mono">${ev.latencyMs} ms</td>
        <td>${detail}</td>
      </tr>`;
  }).join('');
}

// ---------- Canvas Chart Renderer (Retina crisp + interactive hover) ----------
function setupCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(240, Math.round(rect.width));
  const h = Math.max(150, Math.round(rect.height));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function drawTrafficChart(series) {
  const canvas = $('#trafficChart');
  if (!canvas) return;
  const { ctx, w, h } = setupCanvas(canvas);
  const pad = { l: 38, r: 12, t: 14, b: 26 };
  const gw = w - pad.l - pad.r;
  const gh = h - pad.t - pad.b;
  const n = Math.max(1, series.length);
  const maxReq = Math.max(4, ...series.map((s) => s.requests));

  const gridColor = cssVar('--grid-line');
  const txtColor = cssVar('--text-3');
  const accent = cssVar('--accent');
  const danger = cssVar('--danger');

  ctx.strokeStyle = gridColor;
  ctx.fillStyle = txtColor;
  ctx.font = '500 10.5px "JetBrains Mono", monospace';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = pad.t + (gh * i) / 4;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(w - pad.r, y);
    ctx.stroke();
    const label = Math.round(maxReq * (1 - i / 4));
    ctx.fillText(String(label), 6, y + 3.5);
  }

  const pts = series.map((s, i) => ({
    x: pad.l + (n === 1 ? gw / 2 : (i * gw) / (n - 1)),
    y: pad.t + gh - (s.requests / maxReq) * gh,
    yErr: pad.t + gh - (s.errors / maxReq) * gh,
    s,
  }));

  // Gradient fill under request curve
  if (pts.length > 1) {
    const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + gh);
    grad.addColorStop(0, 'rgba(124, 92, 255, 0.36)');
    grad.addColorStop(1, 'rgba(124, 92, 255, 0.02)');
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pad.t + gh);
    for (const p of pts) ctx.lineTo(p.x, p.y);
    ctx.lineTo(pts[pts.length - 1].x, pad.t + gh);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
  }

  // Request stroke line
  ctx.beginPath();
  pts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
  ctx.strokeStyle = accent;
  ctx.lineWidth = 2.2;
  ctx.stroke();

  // Error bars
  const bw = Math.max(4, Math.min(14, gw / n * 0.55));
  ctx.fillStyle = danger;
  for (const p of pts) {
    if (p.s.errors > 0) {
      const eh = Math.max(4, pad.t + gh - p.yErr);
      ctx.fillRect(p.x - bw / 2, pad.t + gh - eh, bw, eh);
    }
  }

  // X labels
  ctx.fillStyle = txtColor;
  const step = Math.max(1, Math.floor(n / 5));
  for (let i = 0; i < n; i += step) {
    ctx.fillText(pts[i].s.label, Math.min(w - 46, Math.max(pad.l, pts[i].x - 16)), h - 7);
  }
  canvas._pts = pts;
}

function drawLatencyChart(series) {
  const canvas = $('#latencyChart');
  if (!canvas) return;
  const { ctx, w, h } = setupCanvas(canvas);
  const pad = { l: 46, r: 12, t: 14, b: 26 };
  const gw = w - pad.l - pad.r;
  const gh = h - pad.t - pad.b;
  const n = Math.max(1, series.length);
  const maxLat = Math.max(100, ...series.map((s) => Math.max(s.avgLatencyMs, s.p95LatencyMs)));

  const gridColor = cssVar('--grid-line');
  const txtColor = cssVar('--text-3');
  const avgColor = cssVar('--accent-2');
  const p95Color = cssVar('--cyan');

  ctx.strokeStyle = gridColor;
  ctx.fillStyle = txtColor;
  ctx.font = '500 10.5px "JetBrains Mono", monospace';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = pad.t + (gh * i) / 4;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(w - pad.r, y);
    ctx.stroke();
    ctx.fillText(`${Math.round(maxLat * (1 - i / 4))}`, 4, y + 3.5);
  }

  const pts = series.map((s, i) => ({
    x: pad.l + (n === 1 ? gw / 2 : (i * gw) / (n - 1)),
    yAvg: pad.t + gh - (s.avgLatencyMs / maxLat) * gh,
    yP95: pad.t + gh - (s.p95LatencyMs / maxLat) * gh,
    s,
  }));

  // P95 curve
  ctx.beginPath();
  pts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.yP95) : ctx.lineTo(p.x, p.yP95)));
  ctx.strokeStyle = p95Color;
  ctx.lineWidth = 2;
  ctx.stroke();

  // Avg curve
  ctx.beginPath();
  pts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.yAvg) : ctx.lineTo(p.x, p.yAvg)));
  ctx.strokeStyle = avgColor;
  ctx.lineWidth = 2.2;
  ctx.stroke();

  // Points where requests exist
  for (const p of pts) {
    if (!p.s.requests) continue;
    ctx.fillStyle = p95Color;
    ctx.beginPath(); ctx.arc(p.x, p.yP95, 2.8, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = avgColor;
    ctx.beginPath(); ctx.arc(p.x, p.yAvg, 2.8, 0, Math.PI * 2); ctx.fill();
  }

  ctx.fillStyle = txtColor;
  const step = Math.max(1, Math.floor(n / 5));
  for (let i = 0; i < n; i += step) {
    ctx.fillText(pts[i].s.label, Math.min(w - 46, Math.max(pad.l, pts[i].x - 16)), h - 7);
  }
  canvas._pts = pts;
}

function attachHoverTip(canvasId, tipId, formatFn) {
  const canvas = $(canvasId);
  const tip = $(tipId);
  if (!canvas || !tip) return;
  canvas.addEventListener('mousemove', (e) => {
    const pts = canvas._pts;
    if (!pts?.length) { tip.hidden = true; return; }
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    let best = pts[0], bestDist = Infinity;
    for (const p of pts) {
      const d = Math.abs(p.x - mx);
      if (d < bestDist) { bestDist = d; best = p; }
    }
    tip.innerHTML = formatFn(best.s);
    tip.hidden = false;
    tip.style.left = `${Math.min(rect.width - 155, Math.max(8, best.x + 10))}px`;
    tip.style.top = '10px';
  });
  canvas.addEventListener('mouseleave', () => { tip.hidden = true; });
}

function renderAll() {
  const m = buildCombinedSummary();
  lastRendered = m;
  updateLiveStateBadge();
  renderKPIs(m);
  renderTasks(m);
  renderFeatures(m);
  renderProviders(m);
  renderActivityLog(m);
  drawTrafficChart(m.series || []);
  drawLatencyChart(m.series || []);
}

// ---------- Data Subscriptions (Chrome Storage + Backend SSE) ----------
async function loadLocalStorage() {
  if (!hasChromeStorage) return;
  try {
    const data = await chrome.storage.local.get(['settings', 'wpInsightsEvents', 'wpInsightsDevices']);
    if (data.settings?.dubBackendUrl) backendBase = String(data.settings.dubBackendUrl).replace(/\/+$/, '');
    if (data.settings?.dubBackendToken) backendToken = String(data.settings.dubBackendToken).trim();
    if (data.settings?.theme) applyTheme(data.settings.theme);
    localEvents = Array.isArray(data.wpInsightsEvents) ? data.wpInsightsEvents : [];
    const now = Date.now();
    localDevices = Object.values(data.wpInsightsDevices || {}).filter((d) => d && now - (d.lastSeen || 0) <= HEARTBEAT_TTL_MS);
  } catch {}
}

function connectSSE() {
  if (sse) { try { sse.close(); } catch {} sse = null; }
  const q = new URLSearchParams({ window: String(windowMs) });
  if (backendToken) q.set('token', backendToken);
  const url = `${backendBase}/api/insights/stream?${q.toString()}`;
  try {
    const es = new EventSource(url);
    sse = es;
    es.addEventListener('summary', (ev) => {
      serverConnected = true;
      try {
        const data = JSON.parse(ev.data);
        serverPayload = data;
        if (Array.isArray(data.recentActivity)) {
          const seen = new Map(serverEvents.map((x) => [x.id, x]));
          for (const item of data.recentActivity) if (item?.id) seen.set(item.id, item);
          serverEvents = [...seen.values()].slice(-600);
        }
        renderAll();
      } catch {}
    });
    es.onerror = () => {
      serverConnected = false;
      updateLiveStateBadge();
    };
  } catch {
    serverConnected = false;
  }
}

async function fetchServerOnce() {
  try {
    const q = new URLSearchParams({ window: String(windowMs) });
    const headers = backendToken ? { Authorization: `Bearer ${backendToken}` } : {};
    const res = await fetch(`${backendBase}/api/insights/summary?${q.toString()}`, { headers });
    if (!res.ok) return;
    serverPayload = await res.json();
    serverConnected = true;
    if (Array.isArray(serverPayload.recentActivity)) {
      serverEvents = serverPayload.recentActivity;
    }
    renderAll();
  } catch {
    serverConnected = false;
  }
}

async function init() {
  applyTheme(localStorage.getItem('wp-theme') || 'system');
  await loadLocalStorage();
  renderAll();
  fetchServerOnce();
  connectSSE();

  if (hasChromeStorage) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.wpInsightsEvents) localEvents = Array.isArray(changes.wpInsightsEvents.newValue) ? changes.wpInsightsEvents.newValue : [];
      if (changes.wpInsightsDevices) {
        const now = Date.now();
        localDevices = Object.values(changes.wpInsightsDevices.newValue || {}).filter((d) => d && now - (d.lastSeen || 0) <= HEARTBEAT_TTL_MS);
      }
      if (changes.settings?.newValue) {
        const s = changes.settings.newValue;
        if (s.theme) applyTheme(s.theme);
        const nb = String(s.dubBackendUrl || 'http://127.0.0.1:8787').replace(/\/+$/, '');
        if (nb !== backendBase) {
          backendBase = nb;
          backendToken = String(s.dubBackendToken || '').trim();
          connectSSE();
        }
      }
      renderAll();
    });
  }

  // Controls
  document.querySelectorAll('#windowGroup .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#windowGroup .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      windowMs = Number(btn.dataset.win || 0);
      connectSSE();
      fetchServerOnce();
      renderAll();
    });
  });

  $('#themeSelect')?.addEventListener('change', (e) => applyTheme(e.target.value));

  document.querySelectorAll('#logFilters .f-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#logFilters .f-pill').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      activeFilter = btn.dataset.filter || 'all';
      if (lastRendered) renderActivityLog(lastRendered);
    });
  });

  $('#logSearch')?.addEventListener('input', (e) => {
    searchQuery = e.target.value || '';
    if (lastRendered) renderActivityLog(lastRendered);
  });

  $('#exportBtn')?.addEventListener('click', () => {
    const data = lastRendered || buildCombinedSummary();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `webpilot-insights-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  $('#clearBtn')?.addEventListener('click', async () => {
    localEvents = [];
    serverEvents = [];
    serverPayload = null;
    if (hasChromeStorage) {
      await chrome.storage.local.set({ wpInsightsEvents: [] }).catch(() => {});
    }
    const headers = backendToken ? { Authorization: `Bearer ${backendToken}` } : {};
    await fetch(`${backendBase}/api/insights/clear`, { method: 'POST', headers }).catch(() => {});
    renderAll();
  });

  attachHoverTip('#trafficChart', '#trafficTip', (s) => `${s.label}<br>Requests: ${s.requests}<br>Errors: ${s.errors}`);
  attachHoverTip('#latencyChart', '#latencyTip', (s) => `${s.label}<br>Avg: ${s.avgLatencyMs} ms<br>P95: ${s.p95LatencyMs} ms`);

  window.addEventListener('resize', () => {
    if (lastRendered) {
      drawTrafficChart(lastRendered.series || []);
      drawLatencyChart(lastRendered.series || []);
    }
  });

  // Refresh relative timestamps & rolling 60s RPM cleanly even during idle periods
  setInterval(() => {
    if (hasChromeStorage) {
      chrome.storage.local.get('wpInsightsDevices').then((d) => {
        const now = Date.now();
        localDevices = Object.values(d?.wpInsightsDevices || {}).filter((x) => x && now - (x.lastSeen || 0) <= HEARTBEAT_TTL_MS);
        renderAll();
      }).catch(() => renderAll());
    } else {
      renderAll();
    }
  }, 4000);
}

init();
