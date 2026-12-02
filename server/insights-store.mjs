// WebPilot: Insights — Lightweight backend telemetry store & SSE broadcaster.
// Isolated from business logic: ingestion, persistence, and broadcasts never block or crash callers.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  sanitizeTelemetryEvent,
  computeInsightsMetrics,
  MAX_RETAINED_EVENTS,
  HEARTBEAT_TTL_MS,
} from '../extension/sidepanel/insights-core.js';

const DEFAULT_STORE_PATH = process.env.WEBPILOT_INSIGHTS_STORE_PATH || path.join(os.tmpdir(), 'webpilot-insights-events.json');
const MAX_SERVER_EVENTS = MAX_RETAINED_EVENTS;

export function createInsightsStore(opts = {}) {
  const persistPath = opts.persistPath === null ? null : (opts.persistPath || DEFAULT_STORE_PATH);
  const startedAt = Date.now();
  const events = [];
  const seenIds = new Set();
  const heartbeats = new Map(); // sessionId -> { deviceId, sessionId, surface, lastSeen }
  const sseClients = new Set(); // Set<{ res, windowMs }>

  let saveTimer = null;

  // Best-effort restore from temp store
  if (persistPath) {
    try {
      if (fs.existsSync(persistPath)) {
        const parsed = JSON.parse(fs.readFileSync(persistPath, 'utf8'));
        const list = Array.isArray(parsed?.events) ? parsed.events : [];
        for (const item of list.slice(-MAX_SERVER_EVENTS)) {
          const clean = sanitizeTelemetryEvent(item);
          if (clean && !seenIds.has(clean.id)) {
            seenIds.add(clean.id);
            events.push(clean);
          }
        }
      }
    } catch { /* ignore corrupted or missing store */ }
  }

  function scheduleSave() {
    if (!persistPath || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        fs.writeFileSync(persistPath, JSON.stringify({ events: events.slice(-MAX_SERVER_EVENTS) }), 'utf8');
      } catch { /* non-fatal */ }
    }, 1500);
    if (saveTimer.unref) saveTimer.unref();
  }

  function pruneHeartbeats(now = Date.now()) {
    for (const [k, hb] of heartbeats.entries()) {
      if (!hb || now - hb.lastSeen > HEARTBEAT_TTL_MS * 2) heartbeats.delete(k);
    }
  }

  function getSummary(windowMs = 15 * 60_000, serverHealth = {}) {
    const now = Date.now();
    pruneHeartbeats(now);
    const metrics = computeInsightsMetrics(events, [...heartbeats.values()], { now, windowMs });
    return {
      ...metrics,
      serverHealth: {
        ok: true,
        uptimeSec: Math.round((now - startedAt) / 1000),
        startedAt,
        sseSubscribers: sseClients.size,
        retainedEvents: events.length,
        ...serverHealth,
      },
    };
  }

  let broadcastTimer = null;
  function broadcastUpdate(latest = [], healthProvider = null) {
    if (!sseClients.size) return;
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      const health = typeof healthProvider === 'function' ? healthProvider() : {};
      for (const client of [...sseClients]) {
        try {
          const payload = getSummary(client.windowMs, health);
          client.res.write(`event: summary\ndata: ${JSON.stringify(payload)}\n\n`);
        } catch {
          sseClients.delete(client);
        }
      }
    }, 80);
    if (broadcastTimer.unref) broadcastTimer.unref();
  }

  let latestHealthProvider = null;

  function record(raw) {
    try {
      const clean = sanitizeTelemetryEvent(raw);
      if (!clean || clean.kind === 'heartbeat') return null;
      if (seenIds.has(clean.id)) return clean;
      seenIds.add(clean.id);
      events.push(clean);
      while (events.length > MAX_SERVER_EVENTS) {
        const dropped = events.shift();
        if (dropped) seenIds.delete(dropped.id);
      }
      if (clean.sessionId || clean.deviceId) {
        const key = clean.sessionId || clean.deviceId;
        heartbeats.set(key, {
          deviceId: clean.deviceId || key,
          sessionId: clean.sessionId || key,
          surface: clean.meta?.surface || clean.feature || 'extension',
          lastSeen: Math.max(Date.now(), clean.ts),
        });
      }
      scheduleSave();
      broadcastUpdate([clean], latestHealthProvider);
      return clean;
    } catch {
      return null;
    }
  }

  function recordBatch(list) {
    const added = [];
    for (const item of Array.isArray(list) ? list : []) {
      const ev = record(item);
      if (ev) added.push(ev);
    }
    return added.length;
  }

  function recordHeartbeat({ deviceId, sessionId, surface = 'extension', active = true } = {}) {
    try {
      const dev = String(deviceId || '').trim().slice(0, 48);
      const sess = String(sessionId || dev || '').trim().slice(0, 48);
      if (!sess) return;
      if (active === false) {
        heartbeats.delete(sess);
      } else {
        heartbeats.set(sess, {
          deviceId: dev || sess,
          sessionId: sess,
          surface: String(surface || 'extension').slice(0, 24),
          lastSeen: Date.now(),
        });
      }
      pruneHeartbeats();
      broadcastUpdate([], latestHealthProvider);
    } catch {}
  }

  function addSseClient(req, res, { windowMs = 15 * 60_000, healthProvider = null } = {}) {
    if (healthProvider) latestHealthProvider = healthProvider;
    const client = { res, windowMs };
    sseClients.add(client);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'X-Accel-Buffering': 'no',
    });
    const health = typeof healthProvider === 'function' ? healthProvider() : {};
    res.write(`event: summary\ndata: ${JSON.stringify(getSummary(windowMs, health))}\n\n`);

    const keepalive = setInterval(() => {
      try {
        const h = typeof healthProvider === 'function' ? healthProvider() : {};
        res.write(`event: summary\ndata: ${JSON.stringify(getSummary(windowMs, h))}\n\n`);
      } catch {
        clearInterval(keepalive);
        sseClients.delete(client);
      }
    }, 5000);
    if (keepalive.unref) keepalive.unref();

    req.on('close', () => {
      clearInterval(keepalive);
      sseClients.delete(client);
    });
  }

  function clear() {
    events.length = 0;
    seenIds.clear();
    if (persistPath) {
      try { if (fs.existsSync(persistPath)) fs.unlinkSync(persistPath); } catch {}
    }
    broadcastUpdate([], latestHealthProvider);
  }

  return {
    record,
    recordBatch,
    recordHeartbeat,
    getSummary,
    addSseClient,
    clear,
    setHealthProvider(fn) { latestHealthProvider = fn; },
  };
}
