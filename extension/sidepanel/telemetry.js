// WebPilot: Insights — Lightweight, non-blocking client telemetry emitter.
// Strictly fire-and-forget: never alters agent control flow, never throws, never blocks execution,
// and never transmits sensitive prompts, form inputs, private messages, or credentials.

import { sanitizeTelemetryEvent, MAX_RETAINED_EVENTS, HEARTBEAT_TTL_MS } from './insights-core.js';

const STORAGE_EVENTS_KEY = 'wpInsightsEvents';
const STORAGE_DEVICES_KEY = 'wpInsightsDevices';
const STORAGE_DEVICE_ID_KEY = 'wpInsightsDeviceId';
const DEFAULT_BACKEND = 'http://127.0.0.1:8787';

const SESSION_ID = `sess_${Math.random().toString(36).slice(2, 10)}`;
let deviceId = '';
let backendUrl = DEFAULT_BACKEND;
let backendToken = '';
let surfaceName = 'sidepanel';
let hbTimer = null;

const pendingLocal = [];
const pendingRemote = [];
let flushTimer = null;

function randId() {
  try { return `dev_${crypto.randomUUID().slice(0, 12)}`; } catch {}
  return `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function ensureDeviceId() {
  if (deviceId) return deviceId;
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const r = await chrome.storage.local.get(STORAGE_DEVICE_ID_KEY);
      if (r?.[STORAGE_DEVICE_ID_KEY]) {
        deviceId = String(r[STORAGE_DEVICE_ID_KEY]);
        return deviceId;
      }
      deviceId = randId();
      await chrome.storage.local.set({ [STORAGE_DEVICE_ID_KEY]: deviceId });
      return deviceId;
    }
  } catch {}
  deviceId = deviceId || randId();
  return deviceId;
}

export function configureTelemetry({ url, token, surface } = {}) {
  try {
    if (typeof url === 'string' && url.trim()) backendUrl = url.trim().replace(/\/+$/, '');
    if (typeof token === 'string') backendToken = token.trim();
    if (typeof surface === 'string' && surface.trim()) surfaceName = surface.trim().slice(0, 24);
  } catch {}
}

async function flushQueues() {
  flushTimer = null;
  const localBatch = pendingLocal.splice(0, pendingLocal.length);
  const remoteBatch = pendingRemote.splice(0, pendingRemote.length);
  if (!localBatch.length && !remoteBatch.length) return;

  try {
    await ensureDeviceId();
    if (localBatch.length && typeof chrome !== 'undefined' && chrome.storage?.local) {
      const data = await chrome.storage.local.get([STORAGE_EVENTS_KEY, STORAGE_DEVICES_KEY]);
      const prev = Array.isArray(data?.[STORAGE_EVENTS_KEY]) ? data[STORAGE_EVENTS_KEY] : [];
      const seen = new Set(prev.map((x) => x?.id));
      const merged = [...prev];
      for (const item of localBatch) {
        if (!item.deviceId) item.deviceId = deviceId;
        if (!seen.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
      const trimmed = merged.slice(-MAX_RETAINED_EVENTS);
      const devices = { ...(data?.[STORAGE_DEVICES_KEY] || {}) };
      const now = Date.now();
      for (const [k, v] of Object.entries(devices)) {
        if (!v || now - (v.lastSeen || 0) > HEARTBEAT_TTL_MS * 2) delete devices[k];
      }
      devices[SESSION_ID] = { deviceId, sessionId: SESSION_ID, surface: surfaceName, lastSeen: now };
      await chrome.storage.local.set({
        [STORAGE_EVENTS_KEY]: trimmed,
        [STORAGE_DEVICES_KEY]: devices,
      });
    }
  } catch {}

  if (remoteBatch.length && backendUrl) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1600);
      const headers = { 'Content-Type': 'application/json' };
      if (backendToken) headers.Authorization = `Bearer ${backendToken}`;
      const enriched = remoteBatch.map((ev) => ({ ...ev, deviceId: ev.deviceId || deviceId }));
      fetch(`${backendUrl}/api/insights/ingest`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ events: enriched }),
        signal: ctrl.signal,
        keepalive: true,
      }).catch(() => {}).finally(() => clearTimeout(timer));
    } catch {}
  }
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => { flushQueues().catch(() => {}); }, 160);
}

/** Fire-and-forget sanitized telemetry recording. Never throws or blocks callers. */
export function recordTelemetry(raw) {
  try {
    const clean = sanitizeTelemetryEvent({
      ...raw,
      deviceId: raw?.deviceId || deviceId || undefined,
      sessionId: raw?.sessionId || SESSION_ID,
    });
    if (!clean) return;
    pendingLocal.push(clean);
    pendingRemote.push(clean);
    scheduleFlush();
  } catch {}
}

export async function sendHeartbeat(active = true) {
  try {
    const dev = await ensureDeviceId();
    const now = Date.now();
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const r = await chrome.storage.local.get(STORAGE_DEVICES_KEY);
      const devices = { ...(r?.[STORAGE_DEVICES_KEY] || {}) };
      if (active) {
        devices[SESSION_ID] = { deviceId: dev, sessionId: SESSION_ID, surface: surfaceName, lastSeen: now };
      } else {
        delete devices[SESSION_ID];
      }
      for (const [k, v] of Object.entries(devices)) {
        if (!v || now - (v.lastSeen || 0) > HEARTBEAT_TTL_MS * 2) delete devices[k];
      }
      await chrome.storage.local.set({ [STORAGE_DEVICES_KEY]: devices });
    }
    if (backendUrl) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      const headers = { 'Content-Type': 'application/json' };
      if (backendToken) headers.Authorization = `Bearer ${backendToken}`;
      fetch(`${backendUrl}/api/insights/heartbeat`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ deviceId: dev, sessionId: SESSION_ID, surface: surfaceName, active }),
        signal: ctrl.signal,
        keepalive: true,
      }).catch(() => {}).finally(() => clearTimeout(timer));
    }
  } catch {}
}

export function startTelemetryHeartbeat(surface = 'sidepanel') {
  try {
    surfaceName = surface;
    sendHeartbeat(true);
    if (hbTimer) clearInterval(hbTimer);
    hbTimer = setInterval(() => { sendHeartbeat(true); }, 15_000);
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => { sendHeartbeat(false); }, { once: true });
    }
  } catch {}
}

export async function clearLocalTelemetry() {
  try {
    pendingLocal.length = 0;
    pendingRemote.length = 0;
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ [STORAGE_EVENTS_KEY]: [] });
    }
  } catch {}
}
