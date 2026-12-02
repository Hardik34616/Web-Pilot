// WebPilot AI — Side panel Dubbing Studio controller.
// Syncs with background.js and falls back directly to the backend if the service worker is sleeping/reloading.

import { recordTelemetry } from './telemetry.js';

const DEFAULT_LANGS = [
  { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी', supported: true },
  { code: 'en', name: 'English', nativeName: 'English', supported: true },
  { code: 'ta', name: 'Tamil', nativeName: 'தமிழ்', supported: true },
  { code: 'te', name: 'Telugu', nativeName: 'తెలుగు', supported: true },
  { code: 'bn', name: 'Bengali', nativeName: 'বাংলা', supported: true },
  { code: 'pa', name: 'Punjabi', nativeName: 'ਪੰਜਾਬੀ', supported: true },
  { code: 'es', name: 'Spanish', nativeName: 'Español', supported: true },
  { code: 'fr', name: 'French', nativeName: 'Français', supported: true },
  { code: 'de', name: 'German', nativeName: 'Deutsch', supported: true },
  { code: 'ja', name: 'Japanese', nativeName: '日本語', supported: true },
  { code: 'ar', name: 'Arabic', nativeName: 'العربية', supported: true },
];

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isConnErr = (e) => /receiving end|could not establish connection|message port closed/i.test(e?.message || '');

function fmtTime(sec) {
  const t = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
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

function toSrt(segs) {
  const srtTs = (sec) => {
    const msTotal = Math.max(0, Math.round((Number(sec) || 0) * 1000));
    const h = Math.floor(msTotal / 3600000);
    const m = Math.floor((msTotal % 3600000) / 60000);
    const s = Math.floor((msTotal % 60000) / 1000);
    const ms = msTotal % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  };
  return (segs || []).map((seg, i) => {
    const start = seg.start_s ?? 0;
    const end = seg.end_s ?? (start + 2);
    return `${i + 1}\n${srtTs(start)} --> ${srtTs(end)}\n${seg.text || ''}`;
  }).join('\n\n');
}

let activeTabId = null;
let activeVideo = null;
let dubState = null;
let languages = DEFAULT_LANGS;
let directPollCancelled = false;
let trMode = 'dubbed';
let trAutoScroll = true;
let trQuery = '';
let trLoading = false;
let currentPlayTime = 0;
let autoFetchedForDubId = '';

export function initDubbingUI({ getSettings, saveSettingsObj }) {
  const langSel = $('#dubTargetLang');
  const fileIn = $('#dubFileInput');
  const keyIn = $('#dubApiKey');
  if (keyIn) keyIn.value = getSettings().elevenLabsKey || '';

  const fillLangs = () => {
    if (!langSel) return;
    const prev = langSel.value || getSettings().dubLang || 'hi';
    langSel.innerHTML = languages.map((l) =>
      `<option value="${esc(l.code)}" ${l.supported === false ? 'disabled' : ''}>${esc(l.name)} (${esc(l.nativeName)})${l.supported === false ? ' — unavailable' : ''}</option>`
    ).join('');
    if ([...langSel.options].some((o) => o.value === prev)) langSel.value = prev;
  };
  fillLangs();

  async function directFetch(path, opts = {}) {
    const s = getSettings();
    const elevenKey = String(s.elevenLabsKey || '').trim();
    if (elevenKey) {
      const ELEVEN = 'https://api.elevenlabs.io/v1';
      const eFetch = async (ep, eo = {}) => {
        const r = await fetch(`${ELEVEN}${ep}`, { ...eo, headers: { ...(eo.headers || {}), 'xi-api-key': elevenKey } });
        if (!r.ok) {
          let msg = `ElevenLabs API error (${r.status})`;
          try { const j = await r.json(); msg = j.detail?.message || j.error?.message || j.message || msg; } catch {}
          throw Object.assign(new Error(msg), { canUploadFallback: r.status === 400 || r.status === 422 });
        }
        return r;
      };
      if (path === '/api/health') {
        const sub = await (await eFetch('/user/subscription')).json();
        return { ok: true, configured: true, mode: 'byok', subscription: { tier: sub.tier || 'unknown' } };
      }
      if (path === '/api/dubbing/languages') {
        return { source: 'baseline', languages: DEFAULT_LANGS };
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
        const d = await (await eFetch('/dubbing', { method: 'POST', body: form })).json();
        return { dubbingId: d.dubbing_id, status: 'processing' };
      }
      const fetchDirectTr = async (id, lang) => {
        const eid = encodeURIComponent(id);
        const elc = encodeURIComponent(lang);
        for (const c of [
          { p: `/dubbing/${eid}/transcript/${elc}?format_type=json`, k: 'json' },
          { p: `/dubbing/${eid}/transcripts/${elc}/format/json`, k: 'json' },
          { p: `/dubbing/${eid}/transcript/${elc}?format_type=srt`, k: 'srt' },
          { p: `/dubbing/${eid}/transcripts/${elc}/format/srt`, k: 'srt' },
        ]) {
          try {
            const r = await eFetch(c.p);
            if (c.k === 'json') {
              const j = await r.json();
              const arr = Array.isArray(j?.segments) ? j.segments : Array.isArray(j) ? j : null;
              if (arr && arr.length) return arr;
            } else {
              const arr = parseSrtOrVtt(await r.text());
              if (arr && arr.length) return arr;
            }
          } catch {}
        }
        return null;
      };
      const tm = path.match(/^\/api\/dubbing\/([^/]+)\/transcript\/([^/]+)$/);
      if (tm) return { segments: (await fetchDirectTr(decodeURIComponent(tm[1]), decodeURIComponent(tm[2]))) || [] };
      const am = path.match(/^\/api\/dubbing\/([^/]+)\/audio\/([^/]+)$/);
      if (am) return await eFetch(`/dubbing/${am[1]}/audio/${am[2]}`);
      const sm = path.match(/^\/api\/dubbing\/([^/]+)$/);
      if (sm) {
        if (opts.method === 'DELETE') { await eFetch(`/dubbing/${sm[1]}`, { method: 'DELETE' }); return { status: 'deleted' }; }
        const m = await (await eFetch(`/dubbing/${sm[1]}`)).json();
        const raw = String(m.status || '').toLowerCase();
        const status = raw === 'dubbed' ? 'dubbed' : raw === 'failed' ? 'failed' : 'processing';
        const lang = m.target_languages?.[0] || '';
        const segments = status === 'dubbed' && lang ? await fetchDirectTr(sm[1], lang) : null;
        return {
          dubbingId: sm[1],
          status,
          sourceLanguage: m.source_language || null,
          segments,
          error: m.error || null,
        };
      }
    }

    const base = String(s.dubBackendUrl || 'http://127.0.0.1:8787').replace(/\/+$/, '');
    const headers = { ...(opts.headers || {}) };
    if (s.dubBackendToken) headers.Authorization = `Bearer ${s.dubBackendToken}`;
    const res = await fetch(`${base}${path}`, { ...opts, headers });
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const data = await res.json();
      if (!res.ok) throw Object.assign(new Error(data.error || `Server error (${res.status})`), { code: data.code, canUploadFallback: !!data.canUploadFallback });
      return data;
    }
    if (!res.ok) throw new Error(`Server error (${res.status})`);
    return res;
  }

  async function bgCall(msg, fallbackFn) {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (e) {
      if (fallbackFn && isConnErr(e)) {
        try {
          return { ok: true, data: await fallbackFn() };
        } catch (fe) {
          return { ok: false, error: fe.message, code: fe.code, canUploadFallback: !!fe.canUploadFallback };
        }
      }
      return { ok: false, error: e.message || String(e) };
    }
  }

  async function pushAudioDirectToTab(tabId, dubbingId, targetLang) {
    const res = await directFetch(`/api/dubbing/${encodeURIComponent(dubbingId)}/audio/${encodeURIComponent(targetLang)}`);
    const contentType = res.headers.get('content-type') || 'audio/mpeg';
    const bytes = new Uint8Array(await res.arrayBuffer());
    const CHUNK = 512 * 1024;
    await chrome.tabs.sendMessage(tabId, { cmd: 'dub:audioDirectStart', dubbingId, targetLang, contentType });
    for (let off = 0; off < bytes.length; off += CHUNK) {
      const slice = bytes.subarray(off, Math.min(off + CHUNK, bytes.length));
      let bin = '';
      for (let i = 0; i < slice.length; i += 8192) {
        bin += String.fromCharCode(...slice.subarray(i, Math.min(i + 8192, slice.length)));
      }
      await chrome.tabs.sendMessage(tabId, { cmd: 'dub:audioDirectChunk', data: btoa(bin) });
    }
    await chrome.tabs.sendMessage(tabId, { cmd: 'dub:audioDirectDone', dubbingId, targetLang });
  }

  async function directStartAndPoll(payload) {
    directPollCancelled = false;
    dubState = { status: 'processing', stage: 'Sending to ElevenLabs…', targetLang: payload.targetLang, videoId: payload.videoId, error: null };
    render();
    let created;
    if (payload.fileObj) {
      const fd = new FormData();
      fd.set('targetLang', payload.targetLang);
      if (payload.sourceLang && payload.sourceLang !== 'auto') fd.set('sourceLang', payload.sourceLang);
      fd.set('dropBackgroundAudio', payload.dropBackgroundAudio ? 'true' : 'false');
      if (payload.videoId) fd.set('videoId', payload.videoId);
      if (payload.title) fd.set('title', payload.title);
      fd.set('file', payload.fileObj, payload.fileObj.name);
      created = await directFetch('/api/dubbing', { method: 'POST', body: fd });
    } else {
      created = await directFetch('/api/dubbing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoUrl: payload.videoUrl,
          videoId: payload.videoId,
          title: payload.title,
          targetLang: payload.targetLang,
          sourceLang: payload.sourceLang || 'auto',
          dropBackgroundAudio: !!payload.dropBackgroundAudio,
        }),
      });
    }

    const jobT0 = performance.now();
    const onReady = async (st) => {
      recordTelemetry({ kind: 'task', feature: 'dub', action: 'dub.job', provider: 'elevenlabs', status: 'ok', latencyMs: performance.now() - jobT0, host: 'youtube.com', meta: { language: payload.targetLang } });
      dubState = {
        status: 'ready',
        stage: 'Preparing synchronized playback…',
        dubbingId: st.dubbingId,
        targetLang: payload.targetLang,
        sourceLanguage: st.sourceLanguage || null,
        segments: st.segments || null,
        audioMode: 'dubbed',
        syncStatus: 'Loading audio…',
      };
      render();
      if (activeTabId) {
        await pushAudioDirectToTab(activeTabId, st.dubbingId, payload.targetLang).catch(() => {});
        dubState.syncStatus = 'Synced';
        render();
      }
    };

    if (created.status === 'dubbed') {
      await onReady(created);
      return dubState;
    }

    const dubbingId = created.dubbingId;
    dubState = { ...dubState, status: 'processing', dubbingId, stage: 'Processing with ElevenLabs…' };
    render();
    (async () => {
      try {
        while (!directPollCancelled) {
          await sleep(3200);
          if (directPollCancelled) return;
          const st = await directFetch(`/api/dubbing/${encodeURIComponent(dubbingId)}`);
          if (st.status === 'dubbed') { await onReady(st); return; }
          if (st.status === 'failed') throw Object.assign(new Error(st.error || 'Dubbing failed.'), { canUploadFallback: true });
          dubState = { ...dubState, stage: 'Generating dubbed audio…', sourceLanguage: st.sourceLanguage || dubState.sourceLanguage };
          render();
        }
      } catch (e) {
        recordTelemetry({ kind: 'task', feature: 'dub', action: 'dub.job', provider: 'elevenlabs', status: 'error', latencyMs: performance.now() - jobT0, host: 'youtube.com', error: e.message, meta: { language: payload.targetLang } });
        dubState = { ...dubState, status: 'error', stage: '', error: e.message, canUploadFallback: !!e.canUploadFallback };
        render();
      }
    })();
    return dubState;
  }

  const getActiveSegments = () => {
    const raw = trMode === 'source' ? dubState?.sourceSegments : dubState?.segments;
    return Array.isArray(raw) ? raw : [];
  };

  const updateActiveCue = (scrollIntoView = false) => {
    const rows = document.querySelectorAll('#dubSegmentsList .dub-seg-row');
    if (!rows.length) return;
    let activeRow = null;
    for (const row of rows) {
      const start = Number(row.dataset.start || 0);
      const end = Number(row.dataset.end || start + 3);
      const isActive = currentPlayTime >= start && currentPlayTime < end;
      row.classList.toggle('active', isActive);
      if (isActive) activeRow = row;
    }
    if (scrollIntoView && trAutoScroll && activeRow) {
      activeRow.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  };

  async function loadTranscript(mode = trMode) {
    if (!dubState?.dubbingId || trLoading) return;
    const lang = mode === 'source' ? 'source' : (dubState.targetLang || langSel?.value || 'hi');
    trLoading = true;
    render();
    const trT0 = performance.now();
    try {
      const res = await bgCall(
        { cmd: 'dub:getTranscript', tabId: activeTabId, dubbingId: dubState.dubbingId, lang, saveToState: true },
        () => directFetch(`/api/dubbing/${encodeURIComponent(dubState.dubbingId)}/transcript/${encodeURIComponent(lang)}`)
      );
      const segs = Array.isArray(res?.data?.segments) ? res.data.segments : [];
      if (mode === 'source') dubState = { ...dubState, sourceSegments: segs };
      else dubState = { ...dubState, segments: segs };
      recordTelemetry({ kind: 'request', feature: 'dub', action: 'dub.transcript', provider: 'elevenlabs', status: res?.ok === false ? 'error' : 'ok', latencyMs: performance.now() - trT0, error: res?.error, meta: { language: lang } });
    } finally {
      trLoading = false;
      render();
    }
  }

  const render = () => {
    const titleEl = $('#dubVideoTitle');
    const metaEl = $('#dubVideoMeta');
    const startBtn = $('#dubStart');
    const cancelBtn = $('#dubCancel');
    const stageBox = $('#dubStageBox');
    const stageText = $('#dubStageText');
    const playerBox = $('#dubPlayerBox');
    const errBox = $('#dubErrBox');
    const errText = $('#dubErrText');
    const uploadFallbackBtn = $('#dubUploadFallback');
    const segBox = $('#dubSegmentsBox');
    const segList = $('#dubSegmentsList');
    const trCount = $('#dubTrCount');
    const trSearch = $('#dubTrSearch');
    const trEmpty = $('#dubTrEmpty');
    const trEmptyText = $('#dubTrEmptyText');
    const trFetchBtn = $('#dubTrFetch');

    if (!activeVideo) {
      titleEl.textContent = 'No YouTube video detected';
      metaEl.textContent = 'Open a YouTube watch page or Shorts video, or upload an authorized audio/video file below.';
      startBtn.disabled = true;
    } else {
      titleEl.textContent = activeVideo.title || 'YouTube Video';
      const src = (dubState?.sourceLanguage || activeVideo.sourceLangHint || 'Auto').toUpperCase();
      metaEl.textContent = `${activeVideo.isShorts ? 'Shorts' : activeVideo.videoId} · Original: ${src}`;
      startBtn.disabled = dubState?.status === 'processing';
    }

    const busy = dubState?.status === 'processing';
    const ready = dubState?.status === 'ready';
    const hasErr = dubState?.status === 'error';

    startBtn.textContent = ready ? 'Re-dub Video' : 'Start Dubbing';
    cancelBtn.hidden = !busy;
    stageBox.hidden = !busy;
    stageText.textContent = dubState?.stage || 'Processing…';

    playerBox.hidden = !ready;
    $('#dubModeDubbed').classList.toggle('active', dubState?.audioMode === 'dubbed');
    $('#dubModeOriginal').classList.toggle('active', dubState?.audioMode !== 'dubbed');
    $('#dubSyncStatus').textContent = dubState?.syncStatus || (dubState?.audioMode === 'dubbed' ? 'Dubbed audio active' : 'Original audio');
    $('#dubWave').classList.toggle('playing', ready && dubState?.audioMode === 'dubbed');

    segBox.hidden = !ready;
    if (ready) {
      if (dubState?.dubbingId && !dubState?.segments?.length && autoFetchedForDubId !== dubState.dubbingId && !trLoading) {
        autoFetchedForDubId = dubState.dubbingId;
        setTimeout(() => loadTranscript('dubbed'), 0);
      }
      const allSegs = getActiveSegments();
      const q = trQuery.trim().toLowerCase();
      const segs = q ? allSegs.filter((s) => String(s.text || '').toLowerCase().includes(q)) : allSegs;

      $('#dubTrLangDub')?.classList.toggle('active', trMode !== 'source');
      $('#dubTrLangSrc')?.classList.toggle('active', trMode === 'source');
      $('#dubTrAutoScroll')?.classList.toggle('active', trAutoScroll);

      if (trCount) trCount.textContent = allSegs.length ? `${allSegs.length} lines` : '';
      if (trSearch) trSearch.hidden = allSegs.length < 6;

      if (segs.length) {
        trEmpty.hidden = true;
        segList.innerHTML = segs.map((s) => {
          const start = Number(s.start_s || 0);
          const end = Number(s.end_s ?? (start + 3));
          const spk = s.speaker_id ? `<span class="spk">${esc(s.speaker_id.replace(/^speaker_?/i, 'S'))}</span>` : '';
          return `<button type="button" class="dub-seg-row" data-start="${start}" data-end="${end}"><span class="t">${fmtTime(start)}</span><span>${spk}${esc(s.text || '')}</span></button>`;
        }).join('');
        updateActiveCue(false);
      } else {
        segList.innerHTML = '';
        trEmpty.hidden = false;
        if (trEmptyText) {
          trEmptyText.textContent = trLoading
            ? 'Loading transcript…'
            : q
              ? 'No matching transcript lines.'
              : 'Transcript not loaded yet.';
        }
        if (trFetchBtn) trFetchBtn.hidden = trLoading || !!q;
      }
    }

    errBox.hidden = !hasErr;
    errText.textContent = dubState?.error || '';
    uploadFallbackBtn.hidden = !dubState?.canUploadFallback;
  };

  async function refresh() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    activeTabId = tab?.id || null;
    if (activeTabId && /youtube\.com/i.test(tab?.url || '')) {
      const probe = await chrome.tabs.sendMessage(activeTabId, { cmd: 'dub:probe' }).catch(() => null);
      if (probe?.ok) activeVideo = probe.video;
      const st = await bgCall({ cmd: 'dub:getState', tabId: activeTabId });
      if (st?.ok && st.data) dubState = st.data;
    } else {
      activeVideo = null;
      dubState = null;
    }

    const [health, langRes] = await Promise.all([
      bgCall({ cmd: 'dub:getHealth' }, () => directFetch('/api/health')),
      bgCall({ cmd: 'dub:getLanguages' }, () => directFetch('/api/dubbing/languages')),
    ]);
    const badge = $('#dubBackendBadge');
    const hasKey = !!String(getSettings().elevenLabsKey || '').trim();
    if (health?.ok && health.data?.configured) {
      badge.textContent = hasKey ? 'BYOK ready' : 'Backend ready';
      badge.className = 'badge achieved';
    } else if (health?.ok) {
      badge.textContent = 'Key missing';
      badge.className = 'badge stopped';
    } else {
      badge.textContent = hasKey ? 'Invalid key' : 'Add API key';
      badge.className = hasKey ? 'badge error' : 'badge stopped';
    }
    if (langRes?.ok && Array.isArray(langRes.data?.languages)) {
      languages = langRes.data.languages;
      fillLangs();
    }
    render();
  }

  async function start(fileObj = null) {
    if (!activeTabId) return;
    if (!activeVideo && !fileObj) return;
    const s = getSettings();
    const targetLang = langSel.value || s.dubLang || 'hi';
    const payload = {
      cmd: 'dub:start',
      tabId: activeTabId,
      videoId: activeVideo?.videoId || '',
      videoUrl: activeVideo?.canonicalUrl || '',
      title: activeVideo?.title || fileObj?.name || 'Uploaded media',
      sourceLang: activeVideo?.sourceLangHint || 'auto',
      targetLang,
      dropBackgroundAudio: s.dubPreserveBg === false,
    };
    if (fileObj) {
      if (fileObj.size > 120 * 1024 * 1024) {
        dubState = { ...(dubState || {}), status: 'error', error: 'Selected file is larger than 120 MB.' };
        render();
        return;
      }
      const buf = await fileObj.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + 8192, bytes.length)));
      }
      payload.fileBase64 = btoa(bin);
      payload.fileName = fileObj.name;
      payload.fileType = fileObj.type || 'audio/mpeg';
    }
    const dubT0 = performance.now();
    const r = await bgCall(payload, () => directStartAndPoll({ ...payload, fileObj }));
    if (r?.ok && r.data) {
      dubState = r.data;
      recordTelemetry({ kind: 'request', feature: 'dub', action: 'dub.start', provider: 'elevenlabs', status: 'ok', latencyMs: performance.now() - dubT0, host: 'youtube.com', meta: { language: targetLang } });
    } else if (r && !r.ok) {
      dubState = { ...(dubState || {}), status: 'error', error: r.error, canUploadFallback: !!r.canUploadFallback };
      recordTelemetry({ kind: 'request', feature: 'dub', action: 'dub.start', provider: 'elevenlabs', status: 'error', latencyMs: performance.now() - dubT0, host: 'youtube.com', error: r.error, meta: { language: targetLang } });
    }
    render();
  }

  langSel?.addEventListener('change', async () => {
    const s = getSettings();
    s.dubLang = langSel.value;
    await saveSettingsObj(s);
    const pref = $('#dubPrefLang');
    if (pref) pref.value = s.dubLang;
  });

  $('#dubSaveKey')?.addEventListener('click', async () => {
    const s = getSettings();
    s.elevenLabsKey = (keyIn?.value || '').trim();
    await saveSettingsObj(s);
    const btn = $('#dubSaveKey');
    if (btn) { btn.textContent = 'Saved'; setTimeout(() => { btn.textContent = 'Save key'; }, 1600); }
    refresh();
  });

  $('#dubRefresh')?.addEventListener('click', refresh);
  $('#dubStart')?.addEventListener('click', () => start());
  $('#dubRetry')?.addEventListener('click', () => start());
  $('#dubCancel')?.addEventListener('click', async () => {
    if (!activeTabId) return;
    directPollCancelled = true;
    const r = await bgCall({ cmd: 'dub:cancel', tabId: activeTabId }, async () => {
      if (dubState?.dubbingId) await directFetch(`/api/dubbing/${encodeURIComponent(dubState.dubbingId)}`, { method: 'DELETE' }).catch(() => {});
      return { status: 'idle', stage: '', dubbingId: null, audioMode: 'original', error: null };
    });
    if (r?.ok) dubState = r.data;
    render();
  });
  $('#dubUploadBtn')?.addEventListener('click', () => fileIn.click());
  $('#dubUploadFallback')?.addEventListener('click', () => fileIn.click());
  fileIn?.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) start(f);
  });

  $('#dubModeDubbed')?.addEventListener('click', async () => {
    if (!activeTabId) return;
    await chrome.tabs.sendMessage(activeTabId, { cmd: 'dub:control', op: 'setAudioMode', audioMode: 'dubbed' }).catch(() => {});
  });
  $('#dubModeOriginal')?.addEventListener('click', async () => {
    if (!activeTabId) return;
    await chrome.tabs.sendMessage(activeTabId, { cmd: 'dub:control', op: 'setAudioMode', audioMode: 'original' }).catch(() => {});
  });
  $('#dubVolume')?.addEventListener('input', (e) => {
    if (!activeTabId) return;
    chrome.tabs.sendMessage(activeTabId, { cmd: 'dub:control', op: 'setVolume', volume: e.target.value }).catch(() => {});
  });

  $('#dubSegmentsList')?.addEventListener('click', (e) => {
    const row = e.target.closest('.dub-seg-row');
    if (!row || !activeTabId) return;
    const t = Number(row.dataset.start || 0);
    currentPlayTime = t;
    updateActiveCue(false);
    chrome.tabs.sendMessage(activeTabId, { cmd: 'dub:control', op: 'seek', time: t }).catch(() => {});
  });

  $('#dubTrLangDub')?.addEventListener('click', () => {
    trMode = 'dubbed';
    if (!dubState?.segments?.length) loadTranscript('dubbed');
    else render();
  });

  $('#dubTrLangSrc')?.addEventListener('click', () => {
    trMode = 'source';
    if (!dubState?.sourceSegments?.length) loadTranscript('source');
    else render();
  });

  $('#dubTrAutoScroll')?.addEventListener('click', () => {
    trAutoScroll = !trAutoScroll;
    render();
  });

  $('#dubTrFetch')?.addEventListener('click', () => loadTranscript(trMode));

  $('#dubTrSearch')?.addEventListener('input', (e) => {
    trQuery = e.target.value || '';
    render();
  });

  $('#dubTrCopy')?.addEventListener('click', async () => {
    const segs = getActiveSegments();
    if (!segs.length) return;
    const text = segs.map((s) => `[${fmtTime(s.start_s)}] ${s.text || ''}`).join('\n');
    await navigator.clipboard.writeText(text).catch(() => {});
    const btn = $('#dubTrCopy');
    if (btn) { btn.textContent = 'Copied'; setTimeout(() => { btn.textContent = 'Copy'; }, 1400); }
  });

  $('#dubTrDownload')?.addEventListener('click', () => {
    const segs = getActiveSegments();
    if (!segs.length) return;
    const srt = toSrt(segs);
    const blob = new Blob([srt], { type: 'application/x-subtitles' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const lang = trMode === 'source' ? 'source' : (dubState?.targetLang || 'dubbed');
    a.href = url;
    a.download = `${(activeVideo?.videoId || 'webpilot-dub')}-${lang}.srt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  setInterval(async () => {
    if (!activeTabId || dubState?.status !== 'ready') return;
    const dubTab = $('#tab-dub');
    if (dubTab && dubTab.hidden) return;
    const probe = await chrome.tabs.sendMessage(activeTabId, { cmd: 'dub:probe' }).catch(() => null);
    if (probe?.ok && typeof probe.currentTime === 'number') {
      currentPlayTime = probe.currentTime;
      updateActiveCue(!probe.paused);
    }
  }, 500);

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.cmd === 'dub:state' && (!activeTabId || msg.tabId === activeTabId)) {
      const prevStatus = dubState?.status;
      dubState = msg.state;
      if (prevStatus === 'processing' && (dubState?.status === 'ready' || dubState?.status === 'error')) {
        recordTelemetry({
          kind: 'task',
          feature: 'dub',
          action: 'dub.job',
          provider: 'elevenlabs',
          status: dubState.status === 'ready' ? 'ok' : 'error',
          host: 'youtube.com',
          error: dubState.status === 'error' ? dubState.error : '',
          meta: { language: dubState.targetLang || 'hi' },
        });
      }
      render();
    }
  });
  chrome.tabs.onActivated?.addListener(() => refresh());

  return { refresh };
}
