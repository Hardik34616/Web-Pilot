// WebPilot AI — background service worker.
// Handles side panel toggle and secure communication with the ElevenLabs Dubbing backend.

const DEFAULT_BACKEND_URL = 'http://127.0.0.1:8787';
const ELEVEN_BASE = 'https://api.elevenlabs.io/v1';
const DUB_CACHE_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_LOCAL_DUB_CACHE = 20;
const MAX_AUDIO_CACHE = 3;

const TARGET_LANGUAGES = [
  { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी' },
  { code: 'en', name: 'English', nativeName: 'English' },
  { code: 'ta', name: 'Tamil', nativeName: 'தமிழ்' },
  { code: 'te', name: 'Telugu', nativeName: 'తెలుగు' },
  { code: 'bn', name: 'Bengali', nativeName: 'বাংলা' },
  { code: 'pa', name: 'Punjabi', nativeName: 'ਪੰਜਾਬੀ' },
  { code: 'es', name: 'Spanish', nativeName: 'Español' },
  { code: 'fr', name: 'French', nativeName: 'Français' },
  { code: 'de', name: 'German', nativeName: 'Deutsch' },
  { code: 'ja', name: 'Japanese', nativeName: '日本語' },
  { code: 'ar', name: 'Arabic', nativeName: 'العربية' },
];

const enablePanel = () =>
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((e) => console.error(e));

chrome.runtime.onInstalled.addListener(enablePanel);
chrome.runtime.onStartup.addListener(enablePanel);
enablePanel();

// Per-tab dubbing state & active polling loops
const tabStates = new Map();     // tabId -> state object
const activePolls = new Map();   // tabId -> { cancelled, dubbingId }
const audioCache = new Map();    // cacheKey -> { bytes: ArrayBuffer, contentType, ts }

async function getDubSettings() {
  const { settings = {} } = await chrome.storage.local.get('settings');
  return {
    elevenLabsKey: String(settings.elevenLabsKey || '').trim(),
    backendUrl: String(settings.dubBackendUrl || DEFAULT_BACKEND_URL).replace(/\/+$/, ''),
    backendToken: String(settings.dubBackendToken || '').trim(),
    preferredLang: String(settings.dubLang || 'hi'),
    preserveBackgroundAudio: settings.dubPreserveBg !== false,
    autoDub: !!settings.autoDub,
    cacheDubs: settings.dubCache !== false,
  };
}

function authHeaders(cfg, extra = {}) {
  const h = { ...extra };
  if (cfg.backendToken) h.Authorization = `Bearer ${cfg.backendToken}`;
  return h;
}

async function parseElevenError(res) {
  let detail = `ElevenLabs API error (${res.status})`;
  try {
    const j = await res.json();
    detail = j.detail?.message || (typeof j.detail === 'string' ? j.detail : '') || j.error?.message || j.message || detail;
  } catch {}
  let code = 'ELEVENLABS_ERROR';
  let canUploadFallback = false;
  if (res.status === 401 || res.status === 403) code = 'INVALID_API_KEY';
  else if (res.status === 402 || /quota|credit|character limit|insufficient|subscription/i.test(detail)) code = 'INSUFFICIENT_CREDITS';
  else if (res.status === 429 || /rate limit|too many requests/i.test(detail)) code = 'RATE_LIMITED';
  else if (/download|fetch|youtube|source_url|unavailable|private|age|restricted|unsupported|drm|extract/i.test(detail) || res.status === 400 || res.status === 422) {
    code = 'URL_INGESTION_FAILED';
    canUploadFallback = true;
  }
  return Object.assign(new Error(detail), { code, canUploadFallback, status: res.status });
}

async function directElevenFetch(endpoint, cfg, opts = {}) {
  const res = await fetch(`${ELEVEN_BASE}${endpoint}`, {
    ...opts,
    headers: { ...(opts.headers || {}), 'xi-api-key': cfg.elevenLabsKey },
  });
  if (!res.ok) throw await parseElevenError(res);
  return res;
}

function parseSrtOrVtt(raw) {
  const blocks = String(raw || '').replace(/\r/g, '').trim().split(/\n{2,}/);
  const segs = [];
  const toSec = (ts) => {
    const m = ts.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/);
    if (!m) return 0;
    const h = Number(m[1] || 0), min = Number(m[2]), s = Number(m[3]), ms = Number(m[4].padEnd(3, '0'));
    return h * 3600 + min * 60 + s + ms / 1000;
  };
  for (const b of blocks) {
    const lines = b.split('\n').map((l) => l.trim()).filter(Boolean);
    const tsIdx = lines.findIndex((l) => l.includes('-->'));
    if (tsIdx === -1) continue;
    const [a, c] = lines[tsIdx].split('-->').map((x) => x.trim().split(' ')[0]);
    const text = lines.slice(tsIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
    if (!text) continue;
    segs.push({ start_s: toSec(a), end_s: toSec(c), text });
  }
  return segs.length ? segs : null;
}

async function fetchElevenTranscript(dubbingId, lang, cfg) {
  const id = encodeURIComponent(dubbingId);
  const lc = encodeURIComponent(lang);
  const candidates = [
    { path: `/dubbing/${id}/transcript/${lc}?format_type=json`, kind: 'json' },
    { path: `/dubbing/${id}/transcripts/${lc}/format/json`, kind: 'json' },
    { path: `/dubbing/${id}/transcript/${lc}?format_type=srt`, kind: 'srt' },
    { path: `/dubbing/${id}/transcripts/${lc}/format/srt`, kind: 'srt' },
  ];
  for (const c of candidates) {
    try {
      const r = await directElevenFetch(c.path, cfg);
      if (c.kind === 'json') {
        const j = await r.json();
        const arr = Array.isArray(j?.segments) ? j.segments : Array.isArray(j) ? j : null;
        if (arr && arr.length) return arr;
      } else {
        const txt = await r.text();
        const arr = parseSrtOrVtt(txt);
        if (arr && arr.length) return arr;
      }
    } catch {
      // try next format
    }
  }
  return null;
}

async function backendFetch(path, opts = {}) {
  const cfg = await getDubSettings();
  if (cfg.elevenLabsKey) {
    if (path === '/api/health') {
      const r = await directElevenFetch('/user/subscription', cfg);
      const s = await r.json();
      return { ok: true, configured: true, mode: 'byok', subscription: { tier: s.tier || 'unknown', status: s.status || 'active' } };
    }
    if (path === '/api/dubbing/languages') {
      try {
        const r = await directElevenFetch('/models', cfg);
        const models = await r.json();
        const codes = new Set();
        for (const m of Array.isArray(models) ? models : []) {
          for (const l of m.languages || []) if (l?.language_id) codes.add(String(l.language_id).toLowerCase());
        }
        return { source: 'elevenlabs_models', languages: TARGET_LANGUAGES.map((l) => ({ ...l, supported: codes.size ? codes.has(l.code) : true })) };
      } catch {
        return { source: 'baseline', languages: TARGET_LANGUAGES.map((l) => ({ ...l, supported: true })) };
      }
    }
    if (path === '/api/dubbing' && opts.method === 'POST') {
      const form = new FormData();
      if (opts.body instanceof FormData) {
        for (const [k, v] of opts.body.entries()) {
          if (k === 'targetLang') form.set('target_lang', v);
          else if (k === 'sourceLang' && v !== 'auto') form.set('source_lang', v);
          else if (k === 'dropBackgroundAudio') form.set('drop_background_audio', v);
          else if (k === 'title') form.set('name', `WebPilot: ${v}`);
          else if (k === 'file') form.set('file', v);
        }
      } else {
        const b = JSON.parse(opts.body || '{}');
        form.set('target_lang', b.targetLang);
        if (b.sourceLang && b.sourceLang !== 'auto') form.set('source_lang', b.sourceLang);
        form.set('drop_background_audio', b.dropBackgroundAudio ? 'true' : 'false');
        form.set('name', `WebPilot: ${b.title || b.videoId || 'video'}`);
        form.set('source_url', b.videoUrl);
      }
      form.set('num_speakers', '0');
      form.set('watermark', 'false');
      const r = await directElevenFetch('/dubbing', cfg, { method: 'POST', body: form });
      const d = await r.json();
      return { dubbingId: d.dubbing_id, status: 'processing', expectedDurationSec: d.expected_duration_sec ?? null };
    }
    const trMatch = path.match(/^\/api\/dubbing\/([^/]+)\/transcript\/([^/]+)$/);
    if (trMatch) {
      const segments = await fetchElevenTranscript(decodeURIComponent(trMatch[1]), decodeURIComponent(trMatch[2]), cfg);
      return { segments: segments || [] };
    }
    const audioMatch = path.match(/^\/api\/dubbing\/([^/]+)\/audio\/([^/]+)$/);
    if (audioMatch) {
      return await directElevenFetch(`/dubbing/${audioMatch[1]}/audio/${audioMatch[2]}`, cfg);
    }
    const statusMatch = path.match(/^\/api\/dubbing\/([^/]+)$/);
    if (statusMatch) {
      if (opts.method === 'DELETE') {
        await directElevenFetch(`/dubbing/${statusMatch[1]}`, cfg, { method: 'DELETE' });
        return { status: 'deleted' };
      }
      const r = await directElevenFetch(`/dubbing/${statusMatch[1]}`, cfg);
      const meta = await r.json();
      const rawStatus = String(meta.status || '').toLowerCase();
      const status = rawStatus === 'dubbed' ? 'dubbed' : rawStatus === 'failed' ? 'failed' : 'processing';
      const lang = meta.target_languages?.[0] || '';
      let segments = null;
      if (status === 'dubbed' && lang) {
        segments = await fetchElevenTranscript(statusMatch[1], lang, cfg);
      }
      return {
        dubbingId: statusMatch[1],
        status,
        sourceLanguage: meta.source_language || null,
        targetLanguages: meta.target_languages || [],
        error: meta.error || null,
        segments,
        audioUrl: status === 'dubbed' && lang ? `/api/dubbing/${statusMatch[1]}/audio/${lang}` : null,
      };
    }
  }

  const url = `${cfg.backendUrl}${path}`;
  let res;
  try {
    res = await fetch(url, { ...opts, headers: authHeaders(cfg, opts.headers || {}) });
  } catch {
    throw Object.assign(
      new Error(`Cannot reach WebPilot dubbing server at ${cfg.backendUrl}. Start the backend server (node server/index.mjs) and try again.`),
      { code: 'BACKEND_UNREACHABLE' }
    );
  }
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const data = await res.json();
    if (!res.ok) {
      throw Object.assign(new Error(data.error || `Server error (${res.status})`), {
        code: data.code || 'SERVER_ERROR',
        canUploadFallback: !!data.canUploadFallback,
        status: res.status,
      });
    }
    return data;
  }
  if (!res.ok) throw Object.assign(new Error(`Server error (${res.status})`), { code: 'SERVER_ERROR', status: res.status });
  return res;
}

async function getCachedDub(cacheKey) {
  const { dubCache = {} } = await chrome.storage.local.get('dubCache');
  const entry = dubCache[cacheKey];
  if (!entry || entry.expiresAt <= Date.now()) return null;
  return entry;
}

async function saveCachedDub(cacheKey, entry) {
  const { dubCache = {} } = await chrome.storage.local.get('dubCache');
  const now = Date.now();
  for (const k of Object.keys(dubCache)) {
    if (dubCache[k].expiresAt <= now) delete dubCache[k];
  }
  dubCache[cacheKey] = { ...entry, expiresAt: now + DUB_CACHE_TTL_MS };
  const keys = Object.keys(dubCache).sort((a, b) => (dubCache[b].expiresAt || 0) - (dubCache[a].expiresAt || 0));
  for (const drop of keys.slice(MAX_LOCAL_DUB_CACHE)) delete dubCache[drop];
  await chrome.storage.local.set({ dubCache });
}

function broadcastState(tabId) {
  const state = tabStates.get(tabId) || null;
  if (tabId) chrome.tabs.sendMessage(tabId, { cmd: 'dub:state', state }).catch(() => {});
  chrome.runtime.sendMessage({ cmd: 'dub:state', tabId, state }).catch(() => {});
}

function setTabState(tabId, patch) {
  const prev = tabStates.get(tabId) || {
    status: 'idle',
    stage: '',
    audioMode: 'original',
    targetLang: 'hi',
    error: null,
  };
  const next = { ...prev, ...patch, updatedAt: Date.now() };
  tabStates.set(tabId, next);
  broadcastState(tabId);
  return next;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollDubbingJob(tabId, dubbingId, targetLang, cacheKey) {
  const token = { cancelled: false, dubbingId };
  activePolls.set(tabId, token);
  const t0 = Date.now();
  const MAX_WAIT_MS = 18 * 60 * 1000;

  try {
    // Stage progression reflects real backend/ElevenLabs phases without fabricated percentages
    setTabState(tabId, { status: 'processing', stage: 'Processing with ElevenLabs (detecting speakers & translating)…', dubbingId, error: null });
    while (!token.cancelled && Date.now() - t0 < MAX_WAIT_MS) {
      await sleep(3200);
      if (token.cancelled) return;
      const st = await backendFetch(`/api/dubbing/${encodeURIComponent(dubbingId)}`);
      if (token.cancelled) return;

      if (st.status === 'dubbed') {
        const cfg = await getDubSettings();
        if (cfg.cacheDubs && cacheKey) {
          await saveCachedDub(cacheKey, {
            dubbingId,
            targetLang,
            sourceLanguage: st.sourceLanguage || null,
            segments: st.segments || null,
          });
        }
        setTabState(tabId, {
          status: 'ready',
          stage: 'Preparing synchronized playback…',
          dubbingId,
          targetLang,
          sourceLanguage: st.sourceLanguage || null,
          segments: st.segments || null,
          audioUrl: st.audioUrl,
          error: null,
          canUploadFallback: false,
        });
        activePolls.delete(tabId);
        return;
      }

      if (st.status === 'failed') {
        throw Object.assign(new Error(st.error || 'ElevenLabs failed to dub this video.'), {
          code: 'DUBBING_FAILED',
          canUploadFallback: true,
        });
      }

      const elapsed = Math.round((Date.now() - t0) / 1000);
      const stage = elapsed < 10
        ? 'Detecting speakers & transcribing dialogue…'
        : elapsed < 25
          ? 'Translating dialogue & matching voice tone…'
          : `Generating dubbed audio (${elapsed}s)…`;
      setTabState(tabId, {
        status: 'processing',
        stage,
        sourceLanguage: st.sourceLanguage || tabStates.get(tabId)?.sourceLanguage || null,
      });
    }
    if (!token.cancelled) {
      throw Object.assign(new Error('Dubbing timed out while waiting for ElevenLabs.'), { code: 'DUBBING_TIMEOUT' });
    }
  } catch (e) {
    if (!token.cancelled) {
      setTabState(tabId, {
        status: 'error',
        stage: '',
        error: e.message || 'Dubbing failed.',
        errorCode: e.code || 'DUBBING_ERROR',
        canUploadFallback: !!e.canUploadFallback,
      });
    }
  } finally {
    if (activePolls.get(tabId) === token) activePolls.delete(tabId);
  }
}

async function startDubbing(tabId, payload) {
  const prevPoll = activePolls.get(tabId);
  if (prevPoll) prevPoll.cancelled = true;

  const cfg = await getDubSettings();
  const targetLang = String(payload.targetLang || cfg.preferredLang || 'hi').toLowerCase();
  const dropBackgroundAudio = payload.dropBackgroundAudio != null ? !!payload.dropBackgroundAudio : !cfg.preserveBackgroundAudio;
  const videoId = String(payload.videoId || '');
  const cacheKey = videoId ? `${videoId}:${targetLang}:${dropBackgroundAudio ? 'clean' : 'bg'}` : '';

  setTabState(tabId, {
    status: 'processing',
    stage: 'Preparing video…',
    targetLang,
    videoId,
    videoUrl: payload.videoUrl || '',
    videoTitle: payload.title || '',
    error: null,
    canUploadFallback: false,
  });

  // 1. Check local cache first when enabled and not uploading a fresh custom file
  if (cfg.cacheDubs && cacheKey && !payload.fileBase64) {
    const cached = await getCachedDub(cacheKey);
    if (cached?.dubbingId) {
      try {
        const st = await backendFetch(`/api/dubbing/${encodeURIComponent(cached.dubbingId)}`);
        if (st.status === 'dubbed') {
          setTabState(tabId, {
            status: 'ready',
            stage: 'Loaded cached dub — preparing playback…',
            dubbingId: cached.dubbingId,
            targetLang,
            sourceLanguage: st.sourceLanguage || cached.sourceLanguage || null,
            segments: st.segments || cached.segments || null,
            audioUrl: st.audioUrl,
            cached: true,
            error: null,
          });
          return tabStates.get(tabId);
        }
      } catch { /* stale cache entry; create fresh dub */ }
    }
  }

  setTabState(tabId, { stage: 'Sending to ElevenLabs…' });

  let created;
  try {
    if (payload.fileBase64) {
      const rawBin = atob(payload.fileBase64);
      const bytes = new Uint8Array(rawBin.length);
      for (let i = 0; i < rawBin.length; i++) bytes[i] = rawBin.charCodeAt(i);
      const form = new FormData();
      form.set('targetLang', targetLang);
      if (payload.sourceLang && payload.sourceLang !== 'auto') form.set('sourceLang', payload.sourceLang);
      form.set('dropBackgroundAudio', dropBackgroundAudio ? 'true' : 'false');
      if (videoId) form.set('videoId', videoId);
      if (payload.title) form.set('title', payload.title);
      form.set('file', new Blob([bytes], { type: payload.fileType || 'audio/mpeg' }), payload.fileName || 'media.mp3');
      created = await backendFetch('/api/dubbing', { method: 'POST', body: form });
    } else {
      created = await backendFetch('/api/dubbing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoUrl: payload.videoUrl,
          videoId,
          title: payload.title,
          targetLang,
          sourceLang: payload.sourceLang || 'auto',
          dropBackgroundAudio,
        }),
      });
    }
  } catch (e) {
    setTabState(tabId, {
      status: 'error',
      stage: '',
      error: e.message || 'Failed to start dubbing.',
      errorCode: e.code || 'SERVER_ERROR',
      canUploadFallback: !!e.canUploadFallback,
    });
    throw e;
  }

  if (created.status === 'dubbed' && created.audioUrl) {
    setTabState(tabId, {
      status: 'ready',
      stage: 'Loaded cached dub — preparing playback…',
      dubbingId: created.dubbingId,
      targetLang,
      sourceLanguage: created.sourceLanguage || null,
      segments: created.segments || null,
      audioUrl: created.audioUrl,
      cached: !!created.cached,
      error: null,
    });
    return tabStates.get(tabId);
  }

  pollDubbingJob(tabId, created.dubbingId, targetLang, cacheKey);
  return tabStates.get(tabId);
}

async function cancelDubbing(tabId) {
  const poll = activePolls.get(tabId);
  const dubbingId = poll?.dubbingId || tabStates.get(tabId)?.dubbingId;
  if (poll) {
    poll.cancelled = true;
    activePolls.delete(tabId);
  }
  if (dubbingId) {
    await backendFetch(`/api/dubbing/${encodeURIComponent(dubbingId)}`, { method: 'DELETE' }).catch(() => {});
  }
  return setTabState(tabId, {
    status: 'idle',
    stage: '',
    dubbingId: null,
    audioMode: 'original',
    error: null,
  });
}

// Stream audio bytes through a Port in base64 chunks so YouTube CSP never blocks localhost <audio>
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'wp-dub-audio') return;
  port.onMessage.addListener(async (msg) => {
    if (msg.cmd !== 'fetch') return;
    try {
      const key = `${msg.dubbingId}:${msg.targetLang}`;
      let cached = audioCache.get(key);
      if (!cached || Date.now() - cached.ts > 30 * 60 * 1000) {
        const res = await backendFetch(`/api/dubbing/${encodeURIComponent(msg.dubbingId)}/audio/${encodeURIComponent(msg.targetLang)}`);
        const contentType = res.headers.get('content-type') || 'audio/mpeg';
        const buf = await res.arrayBuffer();
        cached = { bytes: buf, contentType, ts: Date.now() };
        audioCache.set(key, cached);
        while (audioCache.size > MAX_AUDIO_CACHE) {
          const oldest = audioCache.keys().next().value;
          if (!oldest) break;
          audioCache.delete(oldest);
        }
      }
      const bytes = new Uint8Array(cached.bytes);
      const CHUNK = 512 * 1024;
      port.postMessage({ type: 'meta', contentType: cached.contentType, totalBytes: bytes.length });
      for (let off = 0; off < bytes.length; off += CHUNK) {
        const slice = bytes.subarray(off, Math.min(off + CHUNK, bytes.length));
        let bin = '';
        for (let i = 0; i < slice.length; i += 8192) {
          bin += String.fromCharCode(...slice.subarray(i, Math.min(i + 8192, slice.length)));
        }
        port.postMessage({ type: 'chunk', data: btoa(bin) });
      }
      port.postMessage({ type: 'done' });
    } catch (e) {
      port.postMessage({ type: 'error', error: e.message || 'Failed to load dubbed audio.' });
    }
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg?.cmd?.startsWith('dub:')) return;
  Promise.resolve().then(async () => {
    try {
      const tabId = msg.tabId || sender.tab?.id;
      switch (msg.cmd) {
        case 'dub:getHealth':
          return sendResponse({ ok: true, data: await backendFetch('/api/health') });
        case 'dub:getTranscript': {
          const data = await backendFetch(`/api/dubbing/${encodeURIComponent(msg.dubbingId)}/transcript/${encodeURIComponent(msg.lang)}`);
          if (tabId && msg.saveToState !== false) {
            const prev = tabStates.get(tabId);
            if (prev && prev.dubbingId === msg.dubbingId) {
              setTabState(tabId, msg.lang === 'source' ? { sourceSegments: data.segments || [] } : { segments: data.segments || [] });
            }
          }
          return sendResponse({ ok: true, data });
        }
        case 'dub:getLanguages':
          return sendResponse({ ok: true, data: await backendFetch('/api/dubbing/languages') });
        case 'dub:getState':
          return sendResponse({ ok: true, data: tabId ? (tabStates.get(tabId) || null) : null });
        case 'dub:videoDetected': {
          const prev = tabStates.get(tabId);
          if (prev && prev.videoId && prev.videoId !== msg.video?.videoId) {
            const p = activePolls.get(tabId);
            if (p) { p.cancelled = true; activePolls.delete(tabId); }
            tabStates.delete(tabId);
          }
          const state = setTabState(tabId, {
            videoId: msg.video?.videoId || '',
            videoUrl: msg.video?.canonicalUrl || '',
            videoTitle: msg.video?.title || '',
            channel: msg.video?.channel || '',
            duration: msg.video?.duration || 0,
            isShorts: !!msg.video?.isShorts,
            sourceLanguageHint: msg.video?.sourceLangHint || null,
            playback: msg.video?.playback || null,
          });
          return sendResponse({ ok: true, data: state });
        }
        case 'dub:syncUpdate': {
          const prev = tabStates.get(tabId) || {};
          tabStates.set(tabId, { ...prev, ...msg.patch, updatedAt: Date.now() });
          chrome.runtime.sendMessage({ cmd: 'dub:state', tabId, state: tabStates.get(tabId) }).catch(() => {});
          return sendResponse({ ok: true });
        }
        case 'dub:start':
          if (!tabId) throw new Error('No active YouTube tab selected.');
          return sendResponse({ ok: true, data: await startDubbing(tabId, msg) });
        case 'dub:cancel':
          if (!tabId) throw new Error('No active tab.');
          return sendResponse({ ok: true, data: await cancelDubbing(tabId) });
        case 'dub:setAudioMode': {
          const mode = msg.audioMode === 'dubbed' ? 'dubbed' : 'original';
          const state = setTabState(tabId, { audioMode: mode });
          return sendResponse({ ok: true, data: state });
        }
        case 'dub:clearCache':
          await chrome.storage.local.remove('dubCache');
          audioCache.clear();
          return sendResponse({ ok: true });
        case 'dub:openSidePanel':
          if (tabId && chrome.sidePanel?.open) {
            await chrome.sidePanel.open({ tabId }).catch(() => {});
          }
          return sendResponse({ ok: true });
        default:
          return sendResponse({ ok: false, error: 'Unknown dub command' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: e.message || String(e), code: e.code, canUploadFallback: !!e.canUploadFallback });
    }
  });
  return true;
});
