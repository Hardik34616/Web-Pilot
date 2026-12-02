// WebPilot AI — Secure ElevenLabs Dubbing Backend
// Keeps ELEVENLABS_API_KEY strictly server-side, validates YouTube URLs/files,
// enforces rate limits and temporary TTL caching, and proxies ElevenLabs Dubbing API v1.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  WHACKIEST_CATEGORIES,
  classifyStagedDiff,
  scanLocalRepo,
  generatePersonalizedReadme,
  checkDocumentationFreshness,
  tryGit,
} from '../dev/webpilot-dev.mjs';
import { installHooksIntoRepo } from '../dev/install-hooks.mjs';
import { createInsightsStore } from './insights-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');
const INSIGHTS_DIR = path.resolve(__dirname, '../extension/sidepanel');
const ENV_PATH = path.join(__dirname, '.env');
loadDotEnv(ENV_PATH);

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);
const ELEVEN_BASE = 'https://api.elevenlabs.io/v1';
const BACKEND_TOKEN = (process.env.WEBPILOT_BACKEND_TOKEN || '').trim();
const CACHE_TTL_MS = Math.max(60_000, Number(process.env.DUB_CACHE_TTL_MS || 2 * 60 * 60 * 1000));
const MAX_CACHE_ITEMS = 20;
const MAX_UPLOAD_BYTES = 150 * 1024 * 1024;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_CREATE = 20;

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

const jobsById = new Map();        // dubbingId -> { dubbingId, cacheKey, videoId, targetLang, dropBackgroundAudio, status, createdAt, updatedAt, error, expectedDurationSec, sourceLanguage, segments }
const cacheByKey = new Map();      // cacheKey -> { dubbingId, expiresAt, audioBuffer, contentType, segments, sourceLanguage }
const rateBuckets = new Map();     // ip -> timestamps[]
let modelLangCache = { fetchedAt: 0, codes: null };

function loadDotEnv(envPath) {
  try {
    if (!fs.existsSync(envPath)) return;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env) && val) process.env[key] = val;
    }
  } catch { /* ignore unreadable .env */ }
}

const getApiKey = () => {
  let k = (process.env.ELEVENLABS_API_KEY || process.env.XI_API_KEY || '').trim();
  if (!k) {
    loadDotEnv(ENV_PATH);
    k = (process.env.ELEVENLABS_API_KEY || process.env.XI_API_KEY || '').trim();
  }
  return k;
};
const sanitizeMessage = (msg) => String(msg || 'Request failed').replace(/(?:sk|xi)_[a-zA-Z0-9_-]{8,}/g, '[redacted]');

function pruneCaches() {
  const now = Date.now();
  for (const [k, entry] of cacheByKey.entries()) {
    if (entry.expiresAt <= now) cacheByKey.delete(k);
  }
  while (cacheByKey.size > MAX_CACHE_ITEMS) {
    const oldest = cacheByKey.keys().next().value;
    if (!oldest) break;
    cacheByKey.delete(oldest);
  }
  for (const [id, job] of jobsById.entries()) {
    if (now - job.updatedAt > CACHE_TTL_MS * 2) jobsById.delete(id);
  }
}

function checkRateLimit(ip) {
  const now = Date.now();
  const prev = (rateBuckets.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (prev.length >= RATE_MAX_CREATE) {
    rateBuckets.set(ip, prev);
    return false;
  }
  prev.push(now);
  rateBuckets.set(ip, prev);
  return true;
}

function corsHeaders(origin = '') {
  const allowed = !origin || /^chrome-extension:\/\//i.test(origin) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  return {
    'Access-Control-Allow-Origin': allowed ? (origin || '*') : 'null',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function sendJson(res, status, data, origin = '') {
  res.writeHead(status, {
    ...corsHeaders(origin),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function isAuthorized(req) {
  if (!BACKEND_TOKEN) return true;
  const auth = req.headers.authorization || '';
  return auth === `Bearer ${BACKEND_TOKEN}`;
}

export function parseYouTubeUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol)) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  let id = '';
  let isShorts = false;
  if (host === 'youtu.be') {
    id = u.pathname.split('/').filter(Boolean)[0] || '';
  } else if (['youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
    if (u.pathname === '/watch') id = u.searchParams.get('v') || '';
    else if (u.pathname.startsWith('/shorts/')) { id = u.pathname.split('/')[2] || ''; isShorts = true; }
    else if (u.pathname.startsWith('/embed/') || u.pathname.startsWith('/live/')) id = u.pathname.split('/')[2] || '';
  } else {
    return null;
  }
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  return {
    videoId: id,
    isShorts,
    canonicalUrl: isShorts ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}`,
  };
}

async function fetchElevenLabs(endpoint, opts = {}) {
  const apiKey = getApiKey();
  if (!apiKey) {
    const err = new Error('ELEVENLABS_API_KEY is not configured on the backend server.');
    err.status = 503;
    err.code = 'MISSING_API_KEY';
    throw err;
  }
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), opts.timeoutMs || 45_000);
  try {
    const headers = new Headers(opts.headers || {});
    headers.set('xi-api-key', apiKey);
    return await fetch(`${ELEVEN_BASE}${endpoint}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body,
      signal: ctrl.signal,
    });
  } catch (e) {
    const err = new Error(e.name === 'AbortError' ? 'ElevenLabs request timed out.' : 'Network error reaching ElevenLabs.');
    err.status = 504;
    err.code = 'UPSTREAM_TIMEOUT';
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

async function parseUpstreamError(res) {
  let detail = `ElevenLabs API error (${res.status})`;
  try {
    const j = await res.json();
    detail = j.detail?.message || (typeof j.detail === 'string' ? j.detail : '') || j.error?.message || j.message || detail;
  } catch {}
  detail = sanitizeMessage(detail);

  let code = 'ELEVENLABS_ERROR';
  let canUploadFallback = false;
  if (res.status === 401 || res.status === 403) code = 'INVALID_API_KEY';
  else if (res.status === 402 || /quota|credit|character limit|insufficient|subscription/i.test(detail)) code = 'INSUFFICIENT_CREDITS';
  else if (res.status === 429 || /rate limit|too many requests/i.test(detail)) code = 'RATE_LIMITED';
  else if (/download|fetch|youtube|source_url|unavailable|private|age|restricted|unsupported|drm|extract/i.test(detail) || res.status === 400 || res.status === 422) {
    code = 'URL_INGESTION_FAILED';
    canUploadFallback = true;
  }
  return { status: res.status, code, error: detail, canUploadFallback };
}

async function getValidatedLanguages() {
  const now = Date.now();
  if (modelLangCache.codes && now - modelLangCache.fetchedAt < 10 * 60 * 1000) {
    return buildLanguagePayload(modelLangCache.codes);
  }
  if (!getApiKey()) {
    return { source: 'baseline', languages: TARGET_LANGUAGES.map((l) => ({ ...l, supported: true })) };
  }
  try {
    const res = await fetchElevenLabs('/models', { timeoutMs: 12_000 });
    if (res.ok) {
      const models = await res.json();
      const codes = new Set();
      for (const m of Array.isArray(models) ? models : []) {
        for (const lang of m.languages || []) {
          if (lang?.language_id) codes.add(String(lang.language_id).toLowerCase());
        }
      }
      if (codes.size) {
        modelLangCache = { fetchedAt: now, codes };
        return buildLanguagePayload(codes);
      }
    }
  } catch { /* fall back to baseline list */ }
  return { source: 'baseline', languages: TARGET_LANGUAGES.map((l) => ({ ...l, supported: true })) };
}

function buildLanguagePayload(supportedSet) {
  return {
    source: 'elevenlabs_models',
    languages: TARGET_LANGUAGES.map((l) => ({
      ...l,
      supported: supportedSet.has(l.code.toLowerCase()),
    })),
  };
}

async function readJsonBody(req, limitBytes = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > limitBytes) throw Object.assign(new Error('Request body too large.'), { status: 413, code: 'PAYLOAD_TOO_LARGE' });
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('Invalid JSON payload.'), { status: 400, code: 'INVALID_JSON' });
  }
}

async function handleHealth(req, res, origin) {
  const configured = !!getApiKey();
  let subscription = null;
  if (configured) {
    try {
      const r = await fetchElevenLabs('/user/subscription', { timeoutMs: 8000 });
      if (r.ok) {
        const s = await r.json();
        subscription = {
          tier: s.tier || 'unknown',
          status: s.status || 'unknown',
          characterCount: s.character_count ?? null,
          characterLimit: s.character_limit ?? null,
        };
      }
    } catch {}
  }
  sendJson(res, 200, { ok: true, configured, authRequired: !!BACKEND_TOKEN, subscription }, origin);
}

async function handleCreateDub(req, res, origin, ip) {
  pruneCaches();
  if (!checkRateLimit(ip)) {
    return sendJson(res, 429, { error: 'Too many dubbing requests. Please wait a few minutes.', code: 'RATE_LIMITED' }, origin);
  }

  const ct = String(req.headers['content-type'] || '').toLowerCase();
  let targetLang = '', sourceLang = 'auto', dropBackgroundAudio = false, videoId = '', videoUrl = '', uploadFile = null, title = '';

  if (ct.includes('multipart/form-data')) {
    const len = Number(req.headers['content-length'] || 0);
    if (len > MAX_UPLOAD_BYTES) {
      return sendJson(res, 413, { error: 'Uploaded file exceeds the 150 MB limit.', code: 'PAYLOAD_TOO_LARGE' }, origin);
    }
    const webReq = new Request('http://localhost/api/dubbing', {
      method: 'POST',
      headers: req.headers,
      body: Readable.toWeb(req),
      duplex: 'half',
    });
    const form = await webReq.formData();
    targetLang = String(form.get('targetLang') || form.get('target_lang') || '').trim().toLowerCase();
    sourceLang = String(form.get('sourceLang') || form.get('source_lang') || 'auto').trim().toLowerCase() || 'auto';
    dropBackgroundAudio = String(form.get('dropBackgroundAudio') || form.get('drop_background_audio') || 'false') === 'true';
    videoId = String(form.get('videoId') || '').trim();
    title = String(form.get('title') || '').trim().slice(0, 120);
    const f = form.get('file');
    if (f && typeof f === 'object' && 'arrayBuffer' in f) uploadFile = f;
  } else {
    const body = await readJsonBody(req);
    targetLang = String(body.targetLang || body.target_lang || '').trim().toLowerCase();
    sourceLang = String(body.sourceLang || body.source_lang || 'auto').trim().toLowerCase() || 'auto';
    dropBackgroundAudio = !!body.dropBackgroundAudio;
    videoUrl = String(body.videoUrl || '').trim();
    videoId = String(body.videoId || '').trim();
    title = String(body.title || '').trim().slice(0, 120);
  }

  const langInfo = await getValidatedLanguages();
  const validTarget = langInfo.languages.find((l) => l.code === targetLang && l.supported);
  if (!validTarget) {
    return sendJson(res, 400, { error: `Target language "${targetLang}" is not supported.`, code: 'UNSUPPORTED_LANGUAGE' }, origin);
  }

  let parsedYt = null;
  if (!uploadFile) {
    parsedYt = parseYouTubeUrl(videoUrl);
    if (!parsedYt) {
      return sendJson(res, 400, { error: 'Please provide a valid YouTube watch or Shorts URL, or upload an authorized audio/video file.', code: 'INVALID_VIDEO_URL', canUploadFallback: true }, origin);
    }
    videoId = parsedYt.videoId;
  }

  const cacheKey = `${videoId || uploadFile?.name || 'upload'}:${targetLang}:${dropBackgroundAudio ? 'clean' : 'bg'}`;
  const cached = cacheByKey.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() && !uploadFile) {
    return sendJson(res, 200, {
      dubbingId: cached.dubbingId,
      status: 'dubbed',
      cached: true,
      targetLang,
      sourceLanguage: cached.sourceLanguage || sourceLang,
      segments: cached.segments || null,
      audioUrl: `/api/dubbing/${encodeURIComponent(cached.dubbingId)}/audio/${encodeURIComponent(targetLang)}`,
    }, origin);
  }

  const form = new FormData();
  form.set('target_lang', targetLang);
  if (sourceLang && sourceLang !== 'auto') form.set('source_lang', sourceLang);
  form.set('num_speakers', '0');
  form.set('watermark', 'false');
  form.set('drop_background_audio', dropBackgroundAudio ? 'true' : 'false');
  form.set('name', title ? `WebPilot: ${title}` : `WebPilot: ${videoId || 'upload'}`);
  if (uploadFile) {
    const buf = Buffer.from(await uploadFile.arrayBuffer());
    form.set('file', new Blob([buf], { type: uploadFile.type || 'audio/mpeg' }), uploadFile.name || 'media.mp3');
  } else {
    form.set('source_url', parsedYt.canonicalUrl);
  }

  const upstream = await fetchElevenLabs('/dubbing', { method: 'POST', body: form, timeoutMs: 90_000 });
  if (!upstream.ok) {
    const err = await parseUpstreamError(upstream);
    return sendJson(res, err.status >= 400 && err.status < 600 ? err.status : 502, err, origin);
  }
  const data = await upstream.json();
  const dubbingId = data.dubbing_id;
  jobsById.set(dubbingId, {
    dubbingId,
    cacheKey,
    videoId: videoId || '',
    targetLang,
    dropBackgroundAudio,
    status: 'processing',
    expectedDurationSec: data.expected_duration_sec ?? null,
    sourceLanguage: sourceLang !== 'auto' ? sourceLang : null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  sendJson(res, 202, {
    dubbingId,
    status: 'processing',
    cached: false,
    targetLang,
    expectedDurationSec: data.expected_duration_sec ?? null,
  }, origin);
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

async function fetchSegmentsOptional(dubbingId, lang) {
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
      const r = await fetchElevenLabs(c.path, { timeoutMs: 10_000 });
      if (!r.ok) continue;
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

async function handleGetStatus(req, res, origin, dubbingId) {
  pruneCaches();
  const job = jobsById.get(dubbingId);
  const upstream = await fetchElevenLabs(`/dubbing/${encodeURIComponent(dubbingId)}`, { timeoutMs: 20_000 });
  if (!upstream.ok) {
    const err = await parseUpstreamError(upstream);
    return sendJson(res, err.status, err, origin);
  }
  const meta = await upstream.json();
  const rawStatus = String(meta.status || '').toLowerCase();
  const status = rawStatus === 'dubbed' ? 'dubbed' : rawStatus === 'failed' ? 'failed' : 'processing';
  const targetLang = job?.targetLang || meta.target_languages?.[0] || '';

  if (job) {
    job.status = status;
    job.sourceLanguage = meta.source_language || job.sourceLanguage;
    job.updatedAt = Date.now();
    if (meta.error) job.error = sanitizeMessage(meta.error);
  }

  let segments = job?.segments || null;
  if (status === 'dubbed' && targetLang && !segments && job && !job.segmentsChecked) {
    job.segmentsChecked = true;
    segments = await fetchSegmentsOptional(dubbingId, targetLang);
    if (segments) job.segments = segments;
  }

  if (status === 'dubbed' && job?.cacheKey && !cacheByKey.has(job.cacheKey)) {
    cacheByKey.set(job.cacheKey, {
      dubbingId,
      expiresAt: Date.now() + CACHE_TTL_MS,
      audioBuffer: null,
      contentType: null,
      segments,
      sourceLanguage: meta.source_language || job.sourceLanguage || null,
    });
  }

  sendJson(res, 200, {
    dubbingId,
    status,
    rawStatus,
    sourceLanguage: meta.source_language || job?.sourceLanguage || null,
    targetLanguages: meta.target_languages || (targetLang ? [targetLang] : []),
    expectedDurationSec: job?.expectedDurationSec ?? null,
    error: meta.error ? sanitizeMessage(meta.error) : null,
    segments,
    audioUrl: status === 'dubbed' && targetLang ? `/api/dubbing/${encodeURIComponent(dubbingId)}/audio/${encodeURIComponent(targetLang)}` : null,
  }, origin);
}

async function handleGetAudio(req, res, origin, dubbingId, lang) {
  pruneCaches();
  const job = jobsById.get(dubbingId);
  const cached = job?.cacheKey ? cacheByKey.get(job.cacheKey) : null;
  if (cached?.audioBuffer && cached.expiresAt > Date.now()) {
    res.writeHead(200, {
      ...corsHeaders(origin),
      'Content-Type': cached.contentType || 'audio/mpeg',
      'Content-Length': String(cached.audioBuffer.length),
      'Cache-Control': 'no-store',
    });
    res.end(cached.audioBuffer);
    return;
  }

  const upstream = await fetchElevenLabs(`/dubbing/${encodeURIComponent(dubbingId)}/audio/${encodeURIComponent(lang)}`, { timeoutMs: 120_000 });
  if (!upstream.ok) {
    const err = await parseUpstreamError(upstream);
    return sendJson(res, err.status, err, origin);
  }
  const contentType = upstream.headers.get('content-type') || 'audio/mpeg';
  const buf = Buffer.from(await upstream.arrayBuffer());
  if (job?.cacheKey) {
    const prev = cacheByKey.get(job.cacheKey) || { dubbingId, expiresAt: Date.now() + CACHE_TTL_MS };
    prev.audioBuffer = buf;
    prev.contentType = contentType;
    prev.expiresAt = Date.now() + CACHE_TTL_MS;
    cacheByKey.set(job.cacheKey, prev);
  }
  res.writeHead(200, {
    ...corsHeaders(origin),
    'Content-Type': contentType,
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

async function handleDeleteDub(req, res, origin, dubbingId) {
  const job = jobsById.get(dubbingId);
  if (job?.cacheKey) cacheByKey.delete(job.cacheKey);
  jobsById.delete(dubbingId);
  const upstream = await fetchElevenLabs(`/dubbing/${encodeURIComponent(dubbingId)}`, { method: 'DELETE', timeoutMs: 15_000 });
  if (!upstream.ok) {
    const err = await parseUpstreamError(upstream);
    return sendJson(res, err.status, err, origin);
  }
  sendJson(res, 200, { status: 'deleted', dubbingId }, origin);
}

function parseRemoteSlug(remoteUrl) {
  const m = String(remoteUrl || '').match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i);
  return m ? m[1] : null;
}

function resolveLocalRepo(candidate) {
  const dir = candidate ? path.resolve(String(candidate)) : DEFAULT_REPO_ROOT;
  const top = tryGit(dir, ['rev-parse', '--show-toplevel'], '');
  return top ? path.resolve(top) : null;
}

function readGitDiffState(repoRoot) {
  const stagedRaw = tryGit(repoRoot, ['diff', '--cached', '--name-status'], '');
  const stagedFiles = stagedRaw.split(/\r?\n/).filter(Boolean).map((line) => {
    const [status, ...rest] = line.split(/\s+/);
    return { status, path: rest.join(' ') };
  });
  const porcelain = tryGit(repoRoot, ['status', '--porcelain'], '');
  const unstagedFiles = porcelain
    .split(/\r?\n/)
    .filter(Boolean)
    .filter((l) => l[1] !== ' ' && l[1] !== undefined || l.startsWith('??'))
    .map((l) => ({ status: l.slice(0, 2).trim(), path: l.slice(3).trim() }));
  const stat = tryGit(repoRoot, ['diff', '--cached', '--stat'], '');
  const diff = tryGit(repoRoot, ['diff', '--cached', '-U3'], '');
  const branch = tryGit(repoRoot, ['branch', '--show-current'], 'HEAD');
  const remoteUrl = tryGit(repoRoot, ['remote', 'get-url', 'origin'], '');
  const recentCommits = tryGit(repoRoot, ['log', '-n', '6', '--oneline'], '').split(/\r?\n/).filter(Boolean);
  const hookPath = path.join(repoRoot, '.git', 'hooks', 'pre-commit');
  const hookInstalled = fs.existsSync(hookPath) && fs.readFileSync(hookPath, 'utf8').includes('WebPilot');
  return {
    repoRoot,
    repoSlug: parseRemoteSlug(remoteUrl) || path.basename(repoRoot),
    branch,
    remoteUrl,
    stagedFiles,
    unstagedFiles,
    stagedCount: stagedFiles.length,
    unstagedCount: unstagedFiles.length,
    stat,
    diff: diff.slice(0, 24_000),
    recentCommits,
    hookInstalled,
  };
}

const INSIGHTS_STATIC_ASSETS = {
  '/insights/': { file: 'insights.html', type: 'text/html; charset=utf-8' },
  '/insights/index.html': { file: 'insights.html', type: 'text/html; charset=utf-8' },
  '/insights/insights.html': { file: 'insights.html', type: 'text/html; charset=utf-8' },
  '/insights/insights.css': { file: 'insights.css', type: 'text/css; charset=utf-8' },
  '/insights/insights.js': { file: 'insights.js', type: 'application/javascript; charset=utf-8' },
  '/insights/insights-core.js': { file: 'insights-core.js', type: 'application/javascript; charset=utf-8' },
  '/insights/telemetry.js': { file: 'telemetry.js', type: 'application/javascript; charset=utf-8' },
  '/insights/theme-init.js': { file: 'theme-init.js', type: 'application/javascript; charset=utf-8' },
  '/insights/assets/logo.png': { file: 'assets/logo.png', type: 'image/png' },
};

export function createServer(opts = {}) {
  const insights = createInsightsStore({ persistPath: opts.insightsPersistPath });
  const getServerHealth = () => ({ elevenLabsConfigured: !!getApiKey(), authRequired: !!BACKEND_TOKEN });
  insights.setHealthProvider(getServerHealth);

  const srv = http.createServer(async (req, res) => {
    const origin = req.headers.origin || '';
    const ip = req.socket?.remoteAddress || '127.0.0.1';
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(origin));
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const pathname = url.pathname;
    const isInsightsRoute = pathname === '/insights' || pathname === '/favicon.ico' || pathname.startsWith('/insights/') || pathname.startsWith('/api/insights');
    const reqStart = performance.now();
    let reqError = '';
    let reqProvider = pathname.startsWith('/api/dubbing') ? 'elevenlabs' : 'backend';
    let reqFeature = pathname.startsWith('/api/dubbing') ? 'dub' : pathname.startsWith('/api/dev') ? 'dev' : 'backend';
    let reqModel = '';
    if (!isInsightsRoute) {
      res.on('finish', () => {
        try {
          insights.record({
            kind: 'request',
            feature: reqFeature,
            action: `http.${req.method.toLowerCase()} ${pathname.replace(/^\/api\//, '').slice(0, 42)}`,
            provider: reqProvider,
            model: reqModel,
            status: res.statusCode >= 400 ? 'error' : 'ok',
            statusCode: res.statusCode,
            latencyMs: performance.now() - reqStart,
            error: res.statusCode >= 400 ? (reqError || `HTTP ${res.statusCode}`) : '',
            meta: { route: pathname.slice(0, 48), method: req.method, surface: 'server' },
          });
        } catch {}
      });
    }

    try {
      // ---------- WebPilot: Insights Dashboard & Observability API ----------
      if (req.method === 'GET' && pathname === '/favicon.ico') {
        const iconPath = path.join(INSIGHTS_DIR, 'assets/logo.png');
        if (fs.existsSync(iconPath)) {
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
          fs.createReadStream(iconPath).pipe(res);
          return;
        }
      }
      if (req.method === 'GET' && pathname === '/insights') {
        res.writeHead(302, { Location: '/insights/', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (req.method === 'GET' && INSIGHTS_STATIC_ASSETS[pathname]) {
        const asset = INSIGHTS_STATIC_ASSETS[pathname];
        const fullPath = path.join(INSIGHTS_DIR, asset.file);
        if (!fs.existsSync(fullPath)) return sendJson(res, 404, { error: 'Dashboard asset not found' }, origin);
        res.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-store' });
        fs.createReadStream(fullPath).pipe(res);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/insights/summary') {
        if (BACKEND_TOKEN && !isAuthorized(req) && url.searchParams.get('token') !== BACKEND_TOKEN) {
          return sendJson(res, 401, { error: 'Unauthorized', code: 'UNAUTHORIZED' }, origin);
        }
        const winParam = url.searchParams.get('window');
        const windowMs = winParam === '0' ? 0 : Math.max(60_000, Number(winParam || 15 * 60_000) || 15 * 60_000);
        return sendJson(res, 200, insights.getSummary(windowMs, getServerHealth()), origin);
      }
      if (req.method === 'GET' && pathname === '/api/insights/stream') {
        if (BACKEND_TOKEN && !isAuthorized(req) && url.searchParams.get('token') !== BACKEND_TOKEN) {
          return sendJson(res, 401, { error: 'Unauthorized', code: 'UNAUTHORIZED' }, origin);
        }
        const winParam = url.searchParams.get('window');
        const windowMs = winParam === '0' ? 0 : Math.max(60_000, Number(winParam || 15 * 60_000) || 15 * 60_000);
        insights.addSseClient(req, res, { windowMs, healthProvider: getServerHealth });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/insights/ingest') {
        if (!isAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized', code: 'UNAUTHORIZED' }, origin);
        const body = await readJsonBody(req, 512 * 1024);
        const list = Array.isArray(body?.events) ? body.events : [body];
        const accepted = insights.recordBatch(list);
        return sendJson(res, 200, { ok: true, accepted }, origin);
      }
      if (req.method === 'POST' && pathname === '/api/insights/heartbeat') {
        if (!isAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized', code: 'UNAUTHORIZED' }, origin);
        const body = await readJsonBody(req, 16 * 1024);
        insights.recordHeartbeat(body || {});
        return sendJson(res, 200, { ok: true }, origin);
      }
      if (req.method === 'POST' && pathname === '/api/insights/clear') {
        if (!isAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized', code: 'UNAUTHORIZED' }, origin);
        insights.clear();
        return sendJson(res, 200, { ok: true }, origin);
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        return await handleHealth(req, res, origin);
      }
      if (!isAuthorized(req)) {
        return sendJson(res, 401, { error: 'Missing or invalid backend access token.', code: 'UNAUTHORIZED' }, origin);
      }
      if (req.method === 'GET' && pathname === '/api/dubbing/languages') {
        return sendJson(res, 200, await getValidatedLanguages(), origin);
      }
      if (req.method === 'POST' && pathname === '/api/dubbing') {
        return await handleCreateDub(req, res, origin, ip);
      }
      const trMatch = pathname.match(/^\/api\/dubbing\/([^/]+)\/transcript\/([^/]+)$/);
      if (req.method === 'GET' && trMatch) {
        const segments = await fetchSegmentsOptional(decodeURIComponent(trMatch[1]), decodeURIComponent(trMatch[2]));
        return sendJson(res, 200, { segments: segments || [] }, origin);
      }
      const audioMatch = pathname.match(/^\/api\/dubbing\/([^/]+)\/audio\/([^/]+)$/);
      if (req.method === 'GET' && audioMatch) {
        return await handleGetAudio(req, res, origin, decodeURIComponent(audioMatch[1]), decodeURIComponent(audioMatch[2]));
      }
      const jobMatch = pathname.match(/^\/api\/dubbing\/([^/]+)$/);
      if (jobMatch && req.method === 'GET') {
        return await handleGetStatus(req, res, origin, decodeURIComponent(jobMatch[1]));
      }
      if (jobMatch && req.method === 'DELETE') {
        return await handleDeleteDub(req, res, origin, decodeURIComponent(jobMatch[1]));
      }

      // ---------- WebPilot: Developer Mode Local Git & README Bridge ----------
      if (req.method === 'GET' && pathname === '/api/dev/status') {
        const repoRoot = resolveLocalRepo(url.searchParams.get('repoPath'));
        if (!repoRoot) return sendJson(res, 200, { ok: true, isRepo: false, defaultRoot: DEFAULT_REPO_ROOT }, origin);
        const st = readGitDiffState(repoRoot);
        return sendJson(res, 200, {
          ok: true,
          isRepo: true,
          repoRoot: st.repoRoot,
          repoSlug: st.repoSlug,
          branch: st.branch,
          remoteUrl: st.remoteUrl,
          stagedCount: st.stagedCount,
          unstagedCount: st.unstagedCount,
          stagedFiles: st.stagedFiles,
          unstagedFiles: st.unstagedFiles.slice(0, 25),
          hookInstalled: st.hookInstalled,
          categories: WHACKIEST_CATEGORIES,
        }, origin);
      }
      if (req.method === 'GET' && pathname === '/api/dev/staged') {
        const repoRoot = resolveLocalRepo(url.searchParams.get('repoPath'));
        if (!repoRoot) return sendJson(res, 404, { error: 'Not inside a Git repository.' }, origin);
        const st = readGitDiffState(repoRoot);
        return sendJson(res, 200, {
          ok: true,
          repoRoot: st.repoRoot,
          repoSlug: st.repoSlug,
          branch: st.branch,
          files: st.stagedFiles,
          unstagedFiles: st.unstagedFiles,
          stat: st.stat,
          diff: st.diff,
          recentCommits: st.recentCommits,
        }, origin);
      }
      if (req.method === 'POST' && pathname === '/api/dev/classify') {
        const body = await readJsonBody(req, 512 * 1024);
        const repoRoot = resolveLocalRepo(body.repoPath);
        if (!repoRoot && !body.diff) return sendJson(res, 404, { error: 'Not inside a Git repository.' }, origin);
        const st = repoRoot ? readGitDiffState(repoRoot) : null;
        const payload = body.diff
          ? { files: body.files || [], stat: body.stat || '', diff: body.diff }
          : { files: st.stagedFiles, stat: st.stat, diff: st.diff };
        if (!payload.files.length && !payload.diff.trim()) {
          return sendJson(res, 400, {
            error: 'No staged changes found in local Git. Stage files with `git add` first.',
            code: 'NO_STAGED_CHANGES',
            unstagedCount: st?.unstagedCount || 0,
          }, origin);
        }
        const result = await classifyStagedDiff(payload, body.aiConfig || {});
        if (result?.aiProvider && result.aiProvider !== 'heuristic') {
          const [prov, mod] = String(result.aiProvider).split('·').map((s) => s.trim());
          if (prov) reqProvider = prov.toLowerCase();
          if (mod) reqModel = mod;
        }
        return sendJson(res, 200, { ok: true, ...result, files: payload.files, stat: payload.stat }, origin);
      }
      if (req.method === 'POST' && pathname === '/api/dev/stage-all') {
        const body = await readJsonBody(req);
        const repoRoot = resolveLocalRepo(body.repoPath);
        if (!repoRoot) return sendJson(res, 404, { error: 'Not inside a Git repository.' }, origin);
        execFileSync('git', ['add', '-A'], { cwd: repoRoot, encoding: 'utf8' });
        const st = readGitDiffState(repoRoot);
        return sendJson(res, 200, { ok: true, stagedCount: st.stagedCount, stagedFiles: st.stagedFiles }, origin);
      }
      if (req.method === 'POST' && pathname === '/api/dev/commit') {
        const body = await readJsonBody(req);
        const repoRoot = resolveLocalRepo(body.repoPath);
        if (!repoRoot) return sendJson(res, 404, { error: 'Not inside a Git repository.' }, origin);
        const msg = String(body.message || '').trim();
        if (!msg) return sendJson(res, 400, { error: 'Commit message is required.' }, origin);
        const out = execFileSync('git', ['commit', '-m', msg], {
          cwd: repoRoot,
          encoding: 'utf8',
          env: { ...process.env, WEBPILOT_HOOK_SKIP: '1' },
        });
        const hash = tryGit(repoRoot, ['rev-parse', '--short', 'HEAD'], '');
        return sendJson(res, 200, { ok: true, committed: true, hash, message: msg, output: out.trim() }, origin);
      }
      if (req.method === 'POST' && pathname === '/api/dev/install-hooks') {
        const body = await readJsonBody(req);
        const repoRoot = resolveLocalRepo(body.repoPath);
        if (!repoRoot) return sendJson(res, 404, { error: 'Not inside a Git repository.' }, origin);
        const installed = installHooksIntoRepo(repoRoot);
        return sendJson(res, 200, { ok: true, ...installed }, origin);
      }
      if (req.method === 'POST' && pathname === '/api/dev/readme') {
        const body = await readJsonBody(req, 512 * 1024);
        const repoRoot = resolveLocalRepo(body.repoPath);
        if (!repoRoot) return sendJson(res, 404, { error: 'Not inside a Git repository.' }, origin);
        const ctx = scanLocalRepo(repoRoot);
        const result = body.mode === 'freshness'
          ? await checkDocumentationFreshness(ctx, body.aiConfig || {})
          : await generatePersonalizedReadme(ctx, body.aiConfig || {}, { problemStatement: body.problemStatement || '', preserveNotes: true });
        if (result?.aiProvider && result.aiProvider !== 'heuristic') {
          const [prov, mod] = String(result.aiProvider).split('·').map((s) => s.trim());
          if (prov) reqProvider = prov.toLowerCase();
          if (mod) reqModel = mod;
        }
        return sendJson(res, 200, { ok: true, repoSlug: ctx.name, ...result }, origin);
      }
      if (req.method === 'POST' && pathname === '/api/dev/apply-readme') {
        const body = await readJsonBody(req, 1024 * 1024);
        const repoRoot = resolveLocalRepo(body.repoPath);
        if (!repoRoot) return sendJson(res, 404, { error: 'Not inside a Git repository.' }, origin);
        const md = String(body.markdown || '').trim();
        if (!md) return sendJson(res, 400, { error: 'README markdown content is required.' }, origin);
        const dest = path.join(repoRoot, 'README.md');
        fs.writeFileSync(dest, md + '\n', 'utf8');
        return sendJson(res, 200, { ok: true, saved: dest }, origin);
      }

      sendJson(res, 404, { error: 'Not found', code: 'NOT_FOUND' }, origin);
    } catch (e) {
      reqError = sanitizeMessage(e.message);
      sendJson(res, e.status || 500, { error: sanitizeMessage(e.message), code: e.code || 'SERVER_ERROR' }, origin);
    }
  });
  srv.insights = insights;
  return srv;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const srv = createServer();
  srv.listen(PORT, HOST, () => {
    console.log(`WebPilot ElevenLabs Dubbing backend listening on http://${HOST}:${PORT} (key configured: ${!!getApiKey()})`);
  });
}
