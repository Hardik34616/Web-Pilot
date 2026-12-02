// WebPilot: Developer Mode — GitHub Context + Local Staged Git Bridge + wHACKiest Commit Classifier + Personalized README & Freshness Auditor.
// Uses WebPilot's existing AI infrastructure (providers.js) and native #log / Voice Mode UI without adding any extra navigation tab.

import { generateJSON, activeKey } from './providers.js';
import { recordTelemetry } from './telemetry.js';

export const WHACKIEST_PREFIXES = [
  { prefix: 'whack', purpose: 'New features' },
  { prefix: 'unbreak', purpose: 'Bug fixes' },
  { prefix: 'polish', purpose: 'UI/UX improvements' },
  { prefix: 'brainwave', purpose: 'AI/ML implementations' },
  { prefix: 'experiment', purpose: 'Experiments and prototypes' },
  { prefix: 'blueprint', purpose: 'Architecture and refactoring' },
  { prefix: 'scribble', purpose: 'Documentation' },
  { prefix: 'tune', purpose: 'Performance improvements' },
  { prefix: 'checkpoint', purpose: 'Testing and validation' },
];

const VALID_PREFIXES = new Set(WHACKIEST_PREFIXES.map((p) => p.prefix));
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function parseGitHubTabUrl(href) {
  try {
    const u = new URL(href || '');
    if (!/(^|\.)github\.com$/i.test(u.hostname)) return null;
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    const RESERVED = new Set(['settings', 'notifications', 'explore', 'marketplace', 'pulls', 'issues', 'codespaces', 'sponsors', 'login', 'signup', 'search', 'topics', 'trending', 'orgs', 'about', 'pricing']);
    const [owner, repo, section, id, ...rest] = parts;
    if (RESERVED.has(owner.toLowerCase())) return null;
    let kind = 'repo', prNumber = null, commitSha = null, branch = '', filePath = null;
    if (section === 'pull' && /^\d+$/.test(id || '')) { kind = 'pull'; prNumber = Number(id); }
    else if (section === 'commit' && id) { kind = 'commit'; commitSha = id; }
    else if (section === 'compare') { kind = 'compare'; }
    else if ((section === 'tree' || section === 'blob') && id) { kind = section; branch = id; filePath = rest.join('/') || null; }
    return {
      isGitHub: true,
      owner,
      repo: repo.replace(/\.git$/, ''),
      slug: `${owner}/${repo.replace(/\.git$/, '')}`,
      kind,
      prNumber,
      commitSha,
      branch,
      filePath,
      url: u.href,
    };
  } catch {
    return null;
  }
}

export function detectDeveloperAction(text) {
  const s = String(text || '').trim();
  const low = s.toLowerCase();
  if (!low) return null;

  if (/\b(install|setup|add)\b.*\b(whackiest|pre-commit|git)\b.*\bhook/i.test(low)) return { action: 'install_hooks', raw: s };
  if (/\b(implement|apply|push|commit|write|save|publish|deploy|put)\b.*\b(this|the|new|generated|updated)?\s*readme\b|\b(implement|apply|push|commit|publish)\s+it\b|\b(apply|push|commit)\s+to\s+(github|repo|repository)\b|\bupdate\b.*\b(this\s+readme|readme\s+(in|into|on|to)\s+(the\s+)?(repo|repository|github))\b/i.test(low)) {
    return { action: 'apply_readme', scope: /\b(local|disk)\b/i.test(low) ? 'local' : 'auto', raw: s };
  }
  if (/\b(commit\s*message|classify.*commit|staged\s*(changes|git|diff)|pre-commit|what\s+prefix|suggest.*commit)\b/i.test(low) ||
      (/\b(analyze|inspect|check)\b.*\b(code\s*changes|my\s*changes|staged)\b/i.test(low) && /\bcommit\b/i.test(low))) {
    return { action: 'commit', scope: /\b(remote|github)\b/i.test(low) ? 'remote' : 'auto', raw: s };
  }
  if (/\b(pull\s*request|summarize\s+(this\s+)?pr|explain\s+(this\s+)?pr|review\s+(this\s+)?pr)\b/i.test(low)) {
    return { action: 'pr', raw: s };
  }
  if (/\b(freshness|outdated|stale|undocumented|check.*(readme|docs|documentation))\b/i.test(low)) {
    return { action: 'freshness', scope: /\blocal\b/i.test(low) ? 'local' : 'auto', raw: s };
  }
  if (/\b(readme|personalized\s+readme|update.*documentation|generate.*docs)\b/i.test(low)) {
    return { action: 'readme', scope: /\blocal\b/i.test(low) ? 'local' : 'auto', raw: s };
  }
  if (/\b(explain|summarize|what\s+is|overview\s+of|analyze)\b.*\b(this\s+)?(repo|repository|project|codebase)\b/i.test(low)) {
    return { action: 'explain', scope: /\blocal\b/i.test(low) ? 'local' : 'auto', raw: s };
  }
  if (/\b(analyze|explain|summarize|check)\b.*\b(recent\s*(code\s*)?changes|my\s*(code\s*)?changes|modified|latest\s*commits?|diff)\b/i.test(low)) {
    return { action: 'changes', scope: /\b(remote|github|commit)\b/i.test(low) ? 'remote' : 'auto', raw: s };
  }
  return null;
}

export function initDeveloperMode({ getSettings, saveSettingsObj, logEl, scrollLog, addMsg, setActivity, onSpeak }) {
  let ghContext = null;       // Active GitHub repo/PR/commit from current browser tab
  let localGit = null;        // Live status from Local Git Bridge (127.0.0.1:8787)
  let pendingCommit = null;   // { message, prefix, description, files, isLocal, resolveControl, card }
  let pendingReadme = null;   // { markdown, repoSlug, owner, repo, branch, readmePath, readmeSha, canSaveLocal, applyToGitHub, applyLocally, openGitHubEditor }
  let collapsed = false;
  let busy = false;

  const backendBase = () => String(getSettings().dubBackendUrl || 'http://127.0.0.1:8787').replace(/\/+$/, '');

  async function devFetch(path, opts = {}) {
    const s = getSettings();
    const headers = { ...(opts.headers || {}) };
    if (s.dubBackendToken) headers.Authorization = `Bearer ${s.dubBackendToken}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 35_000);
    const t0 = performance.now();
    try {
      const res = await fetch(`${backendBase()}${path}`, { ...opts, headers, signal: ctrl.signal });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        recordTelemetry({ kind: 'request', feature: 'dev', action: `dev.bridge ${path.replace('/api/dev/', '')}`, provider: 'backend', status: 'error', statusCode: res.status, latencyMs: performance.now() - t0, error: data.error || `HTTP ${res.status}` });
        throw Object.assign(new Error(data.error || `Local bridge HTTP ${res.status}`), { code: data.code, data });
      }
      recordTelemetry({ kind: 'request', feature: 'dev', action: `dev.bridge ${path.replace('/api/dev/', '')}`, provider: 'backend', status: 'ok', statusCode: res.status, latencyMs: performance.now() - t0 });
      return data;
    } catch (e) {
      if (!e.data && !/HTTP \d/.test(e.message || '')) {
        recordTelemetry({ kind: 'request', feature: 'dev', action: `dev.bridge ${path.replace('/api/dev/', '')}`, provider: 'backend', status: 'error', latencyMs: performance.now() - t0, error: e.message || 'Local bridge unreachable' });
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async function ghFetch(apiPath) {
    const s = getSettings();
    const headers = { Accept: 'application/vnd.github+json' };
    const tok = String(s.githubToken || '').trim();
    if (tok) headers.Authorization = `Bearer ${tok}`;
    const t0 = performance.now();
    const res = await fetch(`https://api.github.com${apiPath}`, { headers });
    if (!res.ok) {
      let msg = `GitHub API (${res.status})`;
      try { const j = await res.json(); msg = j.message || msg; } catch {}
      if (res.status === 403 && /rate limit/i.test(msg)) msg = 'GitHub public API rate limit reached — add a GitHub token in Settings.';
      if (res.status === 404 && !tok) msg = 'Repository not accessible publicly — add a GitHub token in Settings if this repo is private.';
      recordTelemetry({ kind: 'request', feature: 'dev', action: 'dev.github_api', provider: 'github', status: 'error', statusCode: res.status, latencyMs: performance.now() - t0, host: 'github.com', error: msg });
      throw new Error(msg);
    }
    recordTelemetry({ kind: 'request', feature: 'dev', action: 'dev.github_api', provider: 'github', status: 'ok', statusCode: res.status, latencyMs: performance.now() - t0, host: 'github.com' });
    return res.json();
  }

  function decodeBase64Utf8(b64) {
    try {
      const bin = atob(String(b64 || '').replace(/\s+/g, ''));
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    } catch {
      return '';
    }
  }

  async function collectRemoteRepoContext(ctx) {
    const slug = ctx.slug;
    const repoInfo = await ghFetch(`/repos/${slug}`);
    const branch = ctx.branch || repoInfo.default_branch || 'main';
    const [langs, treeRes, commits, readmeRes] = await Promise.all([
      ghFetch(`/repos/${slug}/languages`).catch(() => ({})),
      ghFetch(`/repos/${slug}/git/trees/${encodeURIComponent(branch)}?recursive=1`).catch(() => ({ tree: [] })),
      ghFetch(`/repos/${slug}/commits?sha=${encodeURIComponent(branch)}&per_page=8`).catch(() => []),
      ghFetch(`/repos/${slug}/readme?ref=${encodeURIComponent(branch)}`).catch(() => null),
    ]);
    const tree = (treeRes.tree || []).filter((n) => n.type === 'blob').map((n) => n.path).slice(0, 150);
    const existingReadme = readmeRes?.content ? decodeBase64Utf8(readmeRes.content) : '';

    // Fetch up to 3 manifests / key entry files for genuine code understanding
    const interesting = tree.filter((p) =>
      /^(package\.json|server\/package\.json|extension\/manifest\.json|pyproject\.toml|requirements\.txt|Cargo\.toml|go\.mod)$/i.test(p)
    ).slice(0, 4);
    const entryCode = tree.filter((p) => /\.(mjs|js|ts|py|go|rs)$/i.test(p) && !/min\./.test(p)).slice(0, 3);
    const manifests = {};
    await Promise.all([...interesting, ...entryCode].map(async (fPath) => {
      try {
        const f = await ghFetch(`/repos/${slug}/contents/${fPath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(branch)}`);
        if (f?.content) manifests[fPath] = decodeBase64Utf8(f.content).slice(0, 2600);
      } catch {}
    }));

    return {
      name: repoInfo.full_name || slug,
      owner: ctx.owner,
      repo: ctx.repo,
      description: repoInfo.description || ctx.descriptionHint || '',
      branch,
      readmePath: readmeRes?.path || 'README.md',
      readmeSha: readmeRes?.sha || null,
      languages: Object.keys(langs || {}),
      topics: repoInfo.topics || [],
      tree,
      manifests,
      existingReadme: existingReadme.slice(0, 10_000),
      recentCommits: (commits || []).map((c) => `${String(c.sha || '').slice(0, 7)} ${(c.commit?.message || '').split('\n')[0]}`).join('\n'),
    };
  }

  function aiConfigPayload() {
    const s = getSettings();
    return {
      groqKey: s.keys?.groq || '',
      geminiKey: s.keys?.gemini || '',
      openrouterKey: s.keys?.openrouter || '',
      githubToken: s.githubToken || '',
    };
  }

  async function refreshContext() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    let detectedGh = parseGitHubTabUrl(tab?.url || '');
    if (detectedGh && tab?.id) {
      const probe = await chrome.tabs.sendMessage(tab.id, { cmd: 'gh:probe' }).catch(() => null);
      if (probe?.ok && probe.context) detectedGh = probe.context;
    }
    ghContext = detectedGh;

    try {
      localGit = await devFetch('/api/dev/status');
    } catch {
      localGit = null;
    }
    renderBar();
  }

  function renderBar() {
    const card = $('#devContextCard');
    if (!card) return;
    const show = Boolean(ghContext || (localGit && localGit.isRepo));
    card.hidden = !show;
    if (!show) return;

    card.classList.toggle('collapsed', collapsed);
    const repoLabel = $('#devRepoName');
    const branchLabel = $('#devRepoBranch');
    const ghBadge = $('#devGhBadge');
    const gitBadge = $('#devGitBadge');
    const prBtn = $('#devActPr');

    const title = ghContext?.slug || localGit?.repoSlug || 'Local Repo';
    const branch = ghContext?.branch || localGit?.branch || 'main';
    const extra = ghContext?.prNumber ? ` · PR #${ghContext.prNumber}` : ghContext?.commitSha ? ` · ${ghContext.commitSha.slice(0, 7)}` : '';
    if (repoLabel) repoLabel.textContent = title;
    if (branchLabel) branchLabel.textContent = `${branch}${extra}`;

    const hasGhToken = !!String(getSettings().githubToken || '').trim();
    if (ghBadge) {
      if (ghContext) {
        ghBadge.textContent = hasGhToken ? 'GitHub · Auth' : 'GitHub · Public';
        ghBadge.className = 'dev-pill ok';
      } else {
        ghBadge.textContent = 'Remote idle';
        ghBadge.className = 'dev-pill';
      }
    }
    if (gitBadge) {
      if (localGit?.ok && localGit.isRepo) {
        const sc = localGit.stagedCount || 0;
        const uc = localGit.unstagedCount || 0;
        gitBadge.textContent = sc > 0 ? `Git · ${sc} staged` : uc > 0 ? `Git · ${uc} modified` : 'Git · Clean';
        gitBadge.className = sc > 0 ? 'dev-pill accent' : 'dev-pill ok';
      } else {
        gitBadge.textContent = 'Local Git offline';
        gitBadge.className = 'dev-pill';
      }
    }

    if (prBtn) {
      prBtn.textContent = ghContext?.prNumber ? `Summarize PR #${ghContext.prNumber}` : 'Summarize PR';
      prBtn.classList.toggle('highlight', Boolean(ghContext?.prNumber));
    }
  }

  function heuristicClassifyInBrowser(diffText = '', files = []) {
    const fStr = files.map((f) => `${f.status || ''} ${f.path || f}`).join('\n').toLowerCase();
    const dLow = String(diffText || '').toLowerCase();
    let prefix = 'whack';
    if (files.length && files.every((f) => /\.(md|txt|rst)$/i.test(f.path || f))) prefix = 'scribble';
    else if (files.length && files.every((f) => /(test|spec)/i.test(f.path || f))) prefix = 'checkpoint';
    else if (/(prompt|llm|elevenlabs|model|gemini|groq|ai|ml|classify)/i.test(dLow + fStr)) prefix = 'brainwave';
    else if (/(fix|bug|error|resolve|crash|timeout|fallback)/i.test(dLow)) prefix = 'unbreak';
    else if (files.length && files.every((f) => /\.css$/i.test(f.path || f))) prefix = 'polish';
    else if (/(cache|optimiz|perf|debounce)/i.test(dLow)) prefix = 'tune';
    const top = String(files[0]?.path || files[0] || 'changes').split('/').pop().replace(/\.[^.]+$/, '');
    const description = `update ${top || 'repository changes'}`;
    return {
      prefix,
      description,
      message: `${prefix}: ${description}`,
      summary: `Classified ${files.length || 1} modified file(s) using wHACKiest conventions.`,
      mixed: false,
      secondaryCategories: [],
      reasoning: `Matched primary pattern in ${files[0]?.path || 'changes'}.`,
      alternatives: [`blueprint: refactor ${top || 'module'}`, `polish: refine ${top || 'implementation'}`],
      aiProvider: 'heuristic',
    };
  }

  // ---------- Card Builders ----------
  function appendDevCard(className, html) {
    const el = document.createElement('div');
    el.className = `dev-card ${className}`;
    el.innerHTML = html;
    logEl().appendChild(el);
    scrollLog();
    return el;
  }

  function renderCommitReviewCard(data, { isLocal, repoLabel }) {
    const opts = WHACKIEST_PREFIXES.map((c) =>
      `<option value="${c.prefix}" ${c.prefix === data.prefix ? 'selected' : ''}>${c.prefix} — ${c.purpose}</option>`
    ).join('');
    const mixedHtml = data.secondaryCategories?.length
      ? `<div class="dev-tags"><span class="dev-tag-lbl">Mixed signals:</span>${data.secondaryCategories.map((p) => `<span class="dev-pill">${esc(p)}</span>`).join('')}</div>`
      : '';
    const altHtml = data.alternatives?.length
      ? `<div class="dev-alts"><span class="dev-tag-lbl">Alternatives:</span>${data.alternatives.map((a) => `<button type="button" class="dev-alt-btn" data-msg="${esc(a)}">${esc(a)}</button>`).join('')}</div>`
      : '';
    const fileBadges = (data.files || []).slice(0, 6).map((f) => `<code>${esc((f.status ? f.status + ' ' : '') + (f.path || f))}</code>`).join('');

    const card = appendDevCard('commit-review', `
      <div class="dev-card-head">
        <div>
          <div class="label">${isLocal ? 'Local Staged Git' : 'Remote GitHub Diff'} · ${esc(repoLabel)}</div>
          <h4>wHACKiest Commit Classification</h4>
        </div>
        <span class="dev-pill accent">${esc(data.prefix)}</span>
      </div>
      <p class="dev-card-summary">${esc(data.summary || data.reasoning)}</p>
      ${mixedHtml}
      ${fileBadges ? `<div class="dev-files">${fileBadges}</div>` : ''}
      <div class="dev-edit-grid">
        <label class="dev-prefix-wrap">
          <span>Category</span>
          <select class="dev-prefix-sel">${opts}</select>
        </label>
        <label class="dev-msg-wrap">
          <span>Commit message (<code>&lt;prefix&gt;: &lt;description&gt;</code>)</span>
          <input type="text" class="dev-msg-in" value="${esc(data.message)}" />
        </label>
      </div>
      ${altHtml}
      <div class="dev-card-meta">Classifier: ${esc(data.aiProvider || 'AI')} · ${esc(data.reasoning || '')}</div>
      <div class="dev-card-actions">
        ${isLocal ? '<button type="button" class="primary small dev-approve-btn">Approve &amp; Commit</button>' : ''}
        <button type="button" class="small dev-copy-btn">Copy message</button>
        <button type="button" class="ghost small dev-reject-btn">Reject</button>
      </div>
      <div class="dev-card-result" hidden></div>
    `);

    const sel = card.querySelector('.dev-prefix-sel');
    const inp = card.querySelector('.dev-msg-in');
    const resEl = card.querySelector('.dev-card-result');

    const syncPrefixIntoMsg = (newPrefix) => {
      const desc = inp.value.replace(/^[a-z-]+:\s*/i, '').trim() || data.description;
      inp.value = `${newPrefix}: ${desc}`;
      card.querySelector('.dev-card-head .dev-pill').textContent = newPrefix;
    };

    sel.addEventListener('change', () => syncPrefixIntoMsg(sel.value));
    card.querySelectorAll('.dev-alt-btn').forEach((b) => b.addEventListener('click', () => {
      const m = b.dataset.msg || '';
      inp.value = m;
      const p = m.split(':')[0]?.trim().toLowerCase();
      if (VALID_PREFIXES.has(p)) { sel.value = p; card.querySelector('.dev-card-head .dev-pill').textContent = p; }
    }));

    const finishReview = async (action) => {
      const msg = inp.value.trim();
      if (action === 'reject') {
        card.classList.add('resolved');
        resEl.hidden = false;
        resEl.textContent = 'Rejected — nothing committed.';
        pendingCommit = null;
        return 'Rejected the commit message.';
      }
      if (action === 'commit' && isLocal) {
        const out = await devFetch('/api/dev/commit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: msg, repoPath: localGit?.repoRoot }),
        });
        card.classList.add('resolved');
        resEl.hidden = false;
        resEl.textContent = `Committed ${out.hash || ''} — ${msg}`;
        pendingCommit = null;
        refreshContext();
        return `Committed with message ${msg}.`;
      }
      await navigator.clipboard.writeText(msg).catch(() => {});
      card.querySelector('.dev-copy-btn').textContent = 'Copied';
      resEl.hidden = false;
      resEl.textContent = `Copied: git commit -m "${msg}"`;
      pendingCommit = null;
      return `Copied commit message: ${msg}`;
    };

    card.querySelector('.dev-approve-btn')?.addEventListener('click', () => finishReview('commit').catch((e) => {
      resEl.hidden = false; resEl.textContent = e.message;
    }));
    card.querySelector('.dev-copy-btn')?.addEventListener('click', () => finishReview('copy'));
    card.querySelector('.dev-reject-btn')?.addEventListener('click', () => finishReview('reject'));

    pendingCommit = {
      isLocal,
      getMessage: () => inp.value.trim(),
      setPrefix: (p) => { if (VALID_PREFIXES.has(p)) { sel.value = p; syncPrefixIntoMsg(p); return true; } return false; },
      setMessage: (m) => { inp.value = m; },
      approve: () => finishReview(isLocal ? 'commit' : 'copy'),
      reject: () => finishReview('reject'),
    };
  }

  function encodeUtf8Base64(text) {
    const bytes = new TextEncoder().encode(String(text || '').trimEnd() + '\n');
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + 8192, bytes.length)));
    }
    return btoa(bin);
  }

  async function pushReadmeToGitHub({ owner, repo, branch = 'main', readmePath = 'README.md', readmeSha = null, markdown, commitMessage = 'scribble: update personalized README' }) {
    const s = getSettings();
    const token = String(s.githubToken || '').trim();
    if (!token) {
      throw Object.assign(new Error('GitHub token required to commit changes to GitHub.'), { code: 'NO_GITHUB_TOKEN' });
    }
    const slug = `${owner}/${repo}`;
    // Fetch latest README SHA right before PUT so branch updates never 409 conflict
    let latestSha = readmeSha;
    let targetPath = readmePath;
    try {
      const meta = await ghFetch(`/repos/${slug}/readme?ref=${encodeURIComponent(branch)}`);
      if (meta?.sha) latestSha = meta.sha;
      if (meta?.path) targetPath = meta.path;
    } catch {
      // No existing README yet — API will create a new file without sha
    }

    const encodedPath = targetPath.split('/').map(encodeURIComponent).join('/');
    const res = await fetch(`https://api.github.com/repos/${slug}/contents/${encodedPath}`, {
      method: 'PUT',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: commitMessage,
        content: encodeUtf8Base64(markdown),
        branch,
        ...(latestSha ? { sha: latestSha } : {}),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      let msg = body.message || `GitHub push failed (${res.status})`;
      if (res.status === 403 || res.status === 404) {
        msg = `${msg}. Make sure your GitHub token has Contents read/write access on ${slug}.`;
      }
      throw new Error(msg);
    }
    return {
      sha: body.commit?.sha || '',
      commitUrl: body.commit?.html_url || `https://github.com/${slug}/commits/${encodeURIComponent(branch)}`,
      fileUrl: body.content?.html_url || `https://github.com/${slug}/blob/${encodeURIComponent(branch)}/${targetPath}`,
      path: targetPath,
    };
  }

  function renderReadmeCard(data, { canSaveLocal, repoLabel, owner = '', repo = '', branch = 'main', readmePath = 'README.md', readmeSha = null }) {
    const md = String(data.readmeMarkdown || '');
    const isGitHubRepo = Boolean(owner && repo);
    const card = appendDevCard('readme-card', `
      <div class="dev-card-head">
        <div>
          <div class="label">Personalized README · ${esc(repoLabel)}</div>
          <h4>${esc(data.category || 'Repository Documentation')}</h4>
        </div>
        <span class="dev-pill ok">${esc(data.aiProvider || 'AI')}</span>
      </div>
      <p class="dev-card-summary">${esc(data.purposeSummary || '')}</p>
      ${data.sectionsChosen?.length ? `<div class="dev-tags"><span class="dev-tag-lbl">Sections:</span>${data.sectionsChosen.map((s) => `<span class="dev-pill">${esc(s)}</span>`).join('')}</div>` : ''}
      ${data.preservedElements?.length ? `<div class="dev-card-meta">Preserved: ${esc(data.preservedElements.join(', '))}</div>` : ''}
      <pre class="dev-md-preview">${esc(md.slice(0, 2200))}${md.length > 2200 ? '\n…' : ''}</pre>
      <div class="dev-card-meta">Preview only — repository unchanged until you approve or say <code>implement this readme</code>.</div>
      <div class="dev-card-actions">
        ${isGitHubRepo ? '<button type="button" class="primary small dev-gh-push-readme">Push README to GitHub</button>' : ''}
        ${canSaveLocal ? `<button type="button" class="${isGitHubRepo ? 'small' : 'primary small'} dev-save-readme">Write README.md locally</button>` : ''}
        <button type="button" class="small dev-copy-readme">Copy Markdown</button>
        <button type="button" class="ghost small dev-dl-readme">Download README.md</button>
      </div>
      <div class="dev-token-box" hidden>
        <div class="dev-card-meta" style="margin-top:0">Paste a GitHub token with <code>Contents: write</code> to push directly to <b>${esc(repoLabel)}</b>, or open GitHub's web editor (Markdown is copied to your clipboard):</div>
        <div class="row" style="margin-top:6px;flex-wrap:nowrap">
          <input type="password" class="dev-gh-tok-in" placeholder="ghp_… or github_pat_…" autocomplete="off" />
          <button type="button" class="primary small dev-tok-push-btn" style="flex:none">Save &amp; Push</button>
        </div>
        <div class="dev-card-actions" style="margin-top:6px">
          <button type="button" class="small dev-gh-edit-btn">Copy &amp; Open GitHub Editor</button>
        </div>
      </div>
      <div class="dev-card-result" hidden></div>
    `);
    const resEl = card.querySelector('.dev-card-result');
    const tokBox = card.querySelector('.dev-token-box');
    const tokIn = card.querySelector('.dev-gh-tok-in');

    const applyLocally = async () => {
      await devFetch('/api/dev/apply-readme', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: md, repoPath: localGit?.repoRoot }),
      });
      card.classList.add('resolved');
      resEl.hidden = false;
      resEl.textContent = 'Saved updated README.md to local repository.';
      return `Updated README.md locally in ${repoLabel}.`;
    };

    const openGitHubEditor = async () => {
      await navigator.clipboard.writeText(md).catch(() => {});
      const encBranch = encodeURIComponent(branch || 'main');
      const editUrl = readmeSha
        ? `https://github.com/${owner}/${repo}/edit/${encBranch}/${readmePath}`
        : `https://github.com/${owner}/${repo}/new/${encBranch}?filename=README.md`;
      await chrome.tabs.create({ url: editUrl }).catch(() => window.open(editUrl, '_blank'));
      resEl.hidden = false;
      resEl.textContent = 'Copied generated README to clipboard and opened GitHub editor. Paste (Ctrl+V) and click Commit changes.';
      return 'Copied the generated README to your clipboard and opened the GitHub editor.';
    };

    const applyToGitHub = async () => {
      if (!String(getSettings().githubToken || '').trim()) {
        await navigator.clipboard.writeText(md).catch(() => {});
        tokBox.hidden = false;
        tokIn?.focus();
        resEl.hidden = false;
        resEl.textContent = 'GitHub token needed to push via API (Markdown copied to clipboard). Enter your token below or click Open GitHub Editor.';
        scrollLog();
        return 'To push directly to GitHub, paste your GitHub token in the README card, or click Open GitHub Editor where I already copied the markdown.';
      }
      tokBox.hidden = true;
      resEl.hidden = false;
      resEl.textContent = `Pushing ${readmePath} to ${owner}/${repo} (${branch})…`;
      const out = await pushReadmeToGitHub({ owner, repo, branch, readmePath, readmeSha, markdown: md });
      card.classList.add('resolved');
      resEl.innerHTML = `Committed <code>scribble: update personalized README</code> to <b>${esc(owner)}/${esc(repo)}</b> · <a href="${esc(out.fileUrl)}" target="_blank" rel="noopener">View on GitHub</a>`;
      return `Committed the updated README to ${owner}/${repo} on branch ${branch}.`;
    };

    card.querySelector('.dev-gh-push-readme')?.addEventListener('click', () =>
      applyToGitHub().catch((e) => { resEl.hidden = false; resEl.textContent = e.message; })
    );
    card.querySelector('.dev-tok-push-btn')?.addEventListener('click', async () => {
      const tok = (tokIn?.value || '').trim();
      if (!tok) return;
      const s = getSettings();
      s.githubToken = tok;
      if (saveSettingsObj) await saveSettingsObj(s);
      applyToGitHub().catch((e) => { resEl.hidden = false; resEl.textContent = e.message; });
    });
    card.querySelector('.dev-gh-edit-btn')?.addEventListener('click', () => openGitHubEditor());
    card.querySelector('.dev-save-readme')?.addEventListener('click', () =>
      applyLocally().catch((e) => { resEl.hidden = false; resEl.textContent = e.message; })
    );
    card.querySelector('.dev-copy-readme')?.addEventListener('click', async () => {
      await navigator.clipboard.writeText(md).catch(() => {});
      card.querySelector('.dev-copy-readme').textContent = 'Copied';
    });
    card.querySelector('.dev-dl-readme')?.addEventListener('click', () => {
      const blob = new Blob([md], { type: 'text/markdown' });
      const u = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = u; a.download = 'README.md'; a.click();
      setTimeout(() => URL.revokeObjectURL(u), 1000);
    });

    pendingReadme = {
      markdown: md,
      repoSlug: repoLabel,
      owner,
      repo,
      branch,
      canSaveLocal,
      applyToGitHub,
      applyLocally,
      openGitHubEditor,
    };
  }

  // ---------- Developer Actions ----------
  async function runCommitWorkflow(scope = 'auto') {
    await refreshContext();
    const useLocal = scope !== 'remote' && localGit?.ok && localGit.isRepo;
    if (useLocal && (localGit.stagedCount > 0 || localGit.unstagedCount > 0)) {
      let stagedInfo = await devFetch('/api/dev/staged');
      if (!stagedInfo.files.length && stagedInfo.unstagedFiles?.length) {
        addMsg('system', `Local repo has ${stagedInfo.unstagedFiles.length} unstaged file(s) and 0 staged changes.`);
        const stageCard = appendDevCard('stage-prompt', `
          <div class="dev-card-head">
            <div>
              <div class="label">Local Git · ${esc(stagedInfo.repoSlug)}</div>
              <h4>No staged changes yet</h4>
            </div>
            <span class="dev-pill">${stagedInfo.unstagedFiles.length} unstaged</span>
          </div>
          <p class="dev-card-summary">Stage modified files to classify with wHACKiest pre-commit conventions, or inspect remote commits instead.</p>
          <div class="dev-card-actions">
            <button type="button" class="primary small" data-stage>Stage all &amp; classify</button>
            ${ghContext ? '<button type="button" class="small" data-remote>Analyze latest GitHub commit</button>' : ''}
          </div>
        `);
        stageCard.querySelector('[data-stage]')?.addEventListener('click', async () => {
          stageCard.remove();
          await devFetch('/api/dev/stage-all', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repoPath: localGit.repoRoot }) });
          await runCommitWorkflow('local');
        });
        stageCard.querySelector('[data-remote]')?.addEventListener('click', async () => {
          stageCard.remove();
          await runCommitWorkflow('remote');
        });
        return 'Your local repo has modified files that are not staged yet. Click Stage all to classify them, or say analyze remote commit.';
      }

      if (stagedInfo.files.length) {
        const res = await devFetch('/api/dev/classify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repoPath: localGit.repoRoot, aiConfig: aiConfigPayload() }),
        });
        renderCommitReviewCard(res, { isLocal: true, repoLabel: stagedInfo.repoSlug });
        return `${res.summary || 'Analyzed staged changes.'} I recommend classifying this commit as ${res.prefix}, with message: ${res.message}. Would you like to approve, edit, or reject it?`;
      }
    }

    // Remote GitHub commit / PR diff classification fallback
    if (ghContext) {
      let targetSha = ghContext.commitSha;
      let commitData = null;
      if (targetSha) {
        commitData = await ghFetch(`/repos/${ghContext.slug}/commits/${targetSha}`);
      } else {
        const list = await ghFetch(`/repos/${ghContext.slug}/commits?per_page=1`);
        targetSha = list[0]?.sha;
        if (targetSha) commitData = await ghFetch(`/repos/${ghContext.slug}/commits/${targetSha}`);
      }
      if (!commitData) throw new Error('No commits found to inspect on GitHub.');
      const files = (commitData.files || []).map((f) => ({ status: f.status?.[0]?.toUpperCase() || 'M', path: f.filename }));
      const diff = (commitData.files || []).map((f) => `--- ${f.filename}\n${f.patch || ''}`).join('\n').slice(0, 12_000);
      let classified = null;
      if (activeKey(getSettings())) {
        try {
          const prompt = `Classify this GitHub commit diff using official wHACKiest prefixes (${WHACKIEST_PREFIXES.map((p) => `${p.prefix}=${p.purpose}`).join(', ')}).\nFiles:\n${files.map((f) => f.path).join('\n')}\nPatch:\n${diff}\nReturn JSON: {"prefix":"whack","description":"short lowercase description","message":"whack: short lowercase description","summary":"1 sentence","mixed":false,"secondaryCategories":[],"reasoning":"why","alternatives":[]}`;
          const { raw, model } = await generateJSON(getSettings(), prompt, null, { maxTokens: 700 });
          if (raw?.prefix) classified = { ...raw, files, aiProvider: model };
        } catch {}
      }
      if (!classified) classified = { ...heuristicClassifyInBrowser(diff, files), files };
      renderCommitReviewCard(classified, { isLocal: false, repoLabel: `${ghContext.slug} (${targetSha.slice(0, 7)})` });
      return `Local Git bridge has no staged changes, so I analyzed remote commit ${targetSha.slice(0, 7)} on ${ghContext.slug}. Recommended category is ${classified.prefix}: ${classified.message}.`;
    }

    throw new Error('No staged local Git changes found and no active GitHub commit detected. Run `node server/index.mjs` inside your repo and stage changes with `git add`.');
  }

  async function runAnalyzeChanges(scope = 'auto') {
    await refreshContext();
    if (scope !== 'remote' && localGit?.ok && localGit.isRepo && (localGit.stagedCount > 0 || localGit.unstagedCount > 0)) {
      const st = await devFetch('/api/dev/staged');
      const changed = [...st.files.map((f) => ({ ...f, where: 'staged' })), ...st.unstagedFiles.map((f) => ({ ...f, where: 'unstaged' }))];
      let summary = `Found ${st.files.length} staged and ${st.unstagedFiles.length} unstaged files in ${st.repoSlug}.`;
      let highlights = [];
      if (activeKey(getSettings()) && (st.diff || changed.length)) {
        try {
          const { raw } = await generateJSON(getSettings(), `Summarize these local Git changes concisely.\nFiles:\n${changed.map((c) => `${c.where} ${c.status} ${c.path}`).join('\n')}\nStat:\n${st.stat}\nDiff:\n${st.diff.slice(0, 10_000)}\nReturn JSON: {"summary":"2 sentences","highlights":["bullet 1","bullet 2"],"suggestedPrefix":"whack"}`, null, { maxTokens: 600 });
          if (raw?.summary) summary = raw.summary;
          if (Array.isArray(raw?.highlights)) highlights = raw.highlights;
        } catch {}
      }
      appendDevCard('changes-card', `
        <div class="dev-card-head">
          <div><div class="label">Local Git Changes · ${esc(st.repoSlug)} (${esc(st.branch)})</div><h4>Working Tree Analysis</h4></div>
          <span class="dev-pill accent">${st.files.length} staged · ${st.unstagedFiles.length} unstaged</span>
        </div>
        <p class="dev-card-summary">${esc(summary)}</p>
        ${highlights.length ? `<ul class="dev-list">${highlights.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>` : ''}
        <div class="dev-files">${changed.slice(0, 10).map((f) => `<code>${esc(f.where)}: ${esc(f.path)}</code>`).join('')}</div>
      `);
      return summary;
    }

    if (ghContext) {
      const commits = await ghFetch(`/repos/${ghContext.slug}/commits?per_page=6`);
      const list = commits.map((c) => ({ sha: c.sha.slice(0, 7), msg: (c.commit?.message || '').split('\n')[0], author: c.commit?.author?.name || '' }));
      let summary = `Recent commits on ${ghContext.slug}: ${list.slice(0, 3).map((c) => c.msg).join('; ')}.`;
      if (activeKey(getSettings())) {
        try {
          const { raw } = await generateJSON(getSettings(), `Summarize the recent development activity on GitHub repo ${ghContext.slug} from these commits:\n${list.map((c) => `${c.sha} ${c.msg}`).join('\n')}\nReturn JSON: {"summary":"2-3 clear sentences","highlights":["key theme 1","key theme 2"]}`, null, { maxTokens: 500 });
          if (raw?.summary) {
            summary = raw.summary;
            appendDevCard('changes-card', `
              <div class="dev-card-head">
                <div><div class="label">Remote GitHub Activity · ${esc(ghContext.slug)}</div><h4>Recent Commits</h4></div>
                <span class="dev-pill ok">GitHub API</span>
              </div>
              <p class="dev-card-summary">${esc(summary)}</p>
              <ul class="dev-list">${list.map((c) => `<li><code>${esc(c.sha)}</code> ${esc(c.msg)}</li>`).join('')}</ul>
            `);
            return summary;
          }
        } catch {}
      }
      appendDevCard('changes-card', `
        <div class="dev-card-head"><div><div class="label">Remote GitHub Activity · ${esc(ghContext.slug)}</div><h4>Recent Commits</h4></div><span class="dev-pill ok">GitHub API</span></div>
        <ul class="dev-list">${list.map((c) => `<li><code>${esc(c.sha)}</code> ${esc(c.msg)}</li>`).join('')}</ul>
      `);
      return summary;
    }
    throw new Error('Open a GitHub repository or start the local server (`node server/index.mjs`) to analyze code changes.');
  }

  async function runReadmeOrFreshness(kind, scope = 'auto') {
    await refreshContext();
    const useLocal = scope === 'local' || (!ghContext && localGit?.ok && localGit.isRepo);
    if (useLocal && localGit?.ok && localGit.isRepo) {
      const data = await devFetch('/api/dev/readme', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: kind === 'freshness' ? 'freshness' : 'generate', repoPath: localGit.repoRoot, aiConfig: aiConfigPayload() }),
      });
      if (kind === 'freshness') {
        renderFreshnessCard(data, localGit.repoSlug);
        return data.summary || `Documentation freshness score is ${data.freshnessScore} percent.`;
      }
      const [locOwner, locRepo] = String(localGit.repoSlug || '').includes('/') ? localGit.repoSlug.split('/') : ['', ''];
      renderReadmeCard(data, { canSaveLocal: true, repoLabel: localGit.repoSlug, owner: locOwner, repo: locRepo, branch: localGit.branch || 'main' });
      return `Generated a personalized ${data.category || ''} README for ${localGit.repoSlug}. ${data.purposeSummary || ''}`;
    }

    if (ghContext) {
      const ctx = await collectRemoteRepoContext(ghContext);
      if (kind === 'freshness') {
        let audit;
        if (activeKey(getSettings())) {
          const prompt = `Audit README.md freshness for ${ctx.name}.\nLanguages: ${ctx.languages.join(', ')}\nFiles: ${ctx.tree.slice(0, 120).join(', ')}\nRecent commits:\n${ctx.recentCommits}\nManifests:\n${JSON.stringify(ctx.manifests).slice(0, 3500)}\nExisting README:\n${ctx.existingReadme.slice(0, 6000)}\nReturn JSON: {"freshnessScore":75,"status":"outdated","undocumentedFeatures":["..."],"outdatedStatements":["..."],"recommendedUpdates":["..."],"summary":"2 sentences"}`;
          const { raw, model } = await generateJSON(getSettings(), prompt, null, { maxTokens: 1100 });
          audit = { ...raw, aiProvider: model };
        } else {
          audit = { freshnessScore: ctx.existingReadme ? 70 : 10, status: ctx.existingReadme ? 'unchecked' : 'missing', undocumentedFeatures: [], outdatedStatements: [], recommendedUpdates: ['Add an AI key in Settings for deep semantic freshness checks.'], summary: `Inspected ${ctx.tree.length} files in ${ctx.name}.` };
        }
        renderFreshnessCard(audit, ghContext.slug);
        return audit.summary;
      }

      let gen;
      if (activeKey(getSettings())) {
        const prompt = `Generate a personalized README.md tailored specifically to ${ctx.name} based on its true project category (AI/ML, Fintech, Web App, Developer Tool, etc.). Preserve valuable existing documentation (badges, screenshots, problem statement, credits) while updating newly implemented features.\nDescription: ${ctx.description}\nLanguages: ${ctx.languages.join(', ')}\nFiles:\n${ctx.tree.slice(0, 120).join('\n')}\nManifests/Code:\n${JSON.stringify(ctx.manifests).slice(0, 5000)}\nRecent commits:\n${ctx.recentCommits}\nExisting README:\n${ctx.existingReadme.slice(0, 6000)}\nReturn JSON: {"category":"...","purposeSummary":"...","sectionsChosen":["..."],"preservedElements":["..."],"readmeMarkdown":"# Full README markdown"}`;
        const { raw, model } = await generateJSON(getSettings(), prompt, null, { maxTokens: 2600 });
        gen = { ...raw, aiProvider: model };
      } else {
        gen = { category: ctx.languages[0] || 'Software Project', purposeSummary: ctx.description || ctx.name, sectionsChosen: ['Overview', 'Files'], preservedElements: [], readmeMarkdown: ctx.existingReadme || `# ${ctx.name}\n\n${ctx.description}`, aiProvider: 'github-metadata' };
      }
      const canSaveLocal = !!(localGit?.ok && localGit.repoSlug?.toLowerCase() === ghContext.slug.toLowerCase());
      renderReadmeCard(gen, {
        canSaveLocal,
        repoLabel: ghContext.slug,
        owner: ctx.owner || ghContext.owner,
        repo: ctx.repo || ghContext.repo,
        branch: ctx.branch || ghContext.branch || 'main',
        readmePath: ctx.readmePath || 'README.md',
        readmeSha: ctx.readmeSha || null,
      });
      return `Generated a personalized ${gen.category} README for ${ghContext.slug}. Say implement this readme or click Push README to GitHub to update the repository.`;
    }

    throw new Error('Open a GitHub repository or start the local server inside a Git repo.');
  }

  function renderFreshnessCard(data, repoLabel) {
    const score = Number(data.freshnessScore ?? 0);
    const badgeCls = score >= 80 ? 'ok' : score >= 50 ? 'accent' : 'warn';
    const card = appendDevCard('freshness-card', `
      <div class="dev-card-head">
        <div><div class="label">Documentation Audit · ${esc(repoLabel)}</div><h4>Freshness Check</h4></div>
        <span class="dev-pill ${badgeCls}">${score}% · ${esc(data.status || 'audited')}</span>
      </div>
      <p class="dev-card-summary">${esc(data.summary || '')}</p>
      ${data.undocumentedFeatures?.length ? `<div class="dev-sub">Undocumented features</div><ul class="dev-list">${data.undocumentedFeatures.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      ${data.outdatedStatements?.length ? `<div class="dev-sub">Possibly outdated</div><ul class="dev-list">${data.outdatedStatements.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      ${data.recommendedUpdates?.length ? `<div class="dev-sub">Recommended updates</div><ul class="dev-list">${data.recommendedUpdates.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      <div class="dev-card-actions"><button type="button" class="primary small dev-gen-btn">Generate updated README</button></div>
    `);
    card.querySelector('.dev-gen-btn')?.addEventListener('click', () => executeAction({ action: 'readme' }));
  }

  async function runExplainRepo(scope = 'auto') {
    await refreshContext();
    let repoLabel = '';
    let ctxText = '';
    if (ghContext) {
      const ctx = await collectRemoteRepoContext(ghContext);
      repoLabel = ghContext.slug;
      ctxText = `Repo: ${ctx.name}\nDesc: ${ctx.description}\nLanguages: ${ctx.languages.join(', ')}\nFiles:\n${ctx.tree.slice(0, 100).join('\n')}\nManifests:\n${JSON.stringify(ctx.manifests).slice(0, 4500)}\nCommits:\n${ctx.recentCommits}\nREADME excerpt:\n${ctx.existingReadme.slice(0, 3500)}`;
    } else if (localGit?.ok && localGit.isRepo) {
      const data = await devFetch('/api/dev/readme', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'generate', repoPath: localGit.repoRoot, aiConfig: aiConfigPayload() }) });
      appendDevCard('explain-card', `
        <div class="dev-card-head"><div><div class="label">Local Repository</div><h4>${esc(localGit.repoSlug)}</h4></div><span class="dev-pill ok">${esc(data.category || 'Project')}</span></div>
        <p class="dev-card-summary">${esc(data.purposeSummary || '')}</p>
        ${data.technologies?.length ? `<div class="dev-tags">${data.technologies.map((t) => `<span class="dev-pill">${esc(t)}</span>`).join('')}</div>` : ''}
      `);
      return `${localGit.repoSlug} is a ${data.category}. ${data.purposeSummary}`;
    } else {
      throw new Error('Open a GitHub repository or connect the local Git bridge to explain a repository.');
    }

    if (activeKey(getSettings())) {
      const { raw } = await generateJSON(getSettings(), `Explain this GitHub repository clearly.\n${ctxText}\nReturn JSON: {"category":"...","purpose":"2-3 clear sentences explaining what it does, its architecture, and how to use it","highlights":["Key feature 1","Key feature 2","Key feature 3"],"technologies":["..."]}`, null, { maxTokens: 900 });
      appendDevCard('explain-card', `
        <div class="dev-card-head"><div><div class="label">Repository Overview</div><h4>${esc(repoLabel)}</h4></div><span class="dev-pill ok">${esc(raw.category || 'Repository')}</span></div>
        <p class="dev-card-summary">${esc(raw.purpose || '')}</p>
        ${raw.highlights?.length ? `<ul class="dev-list">${raw.highlights.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>` : ''}
        ${raw.technologies?.length ? `<div class="dev-tags">${raw.technologies.map((t) => `<span class="dev-pill">${esc(t)}</span>`).join('')}</div>` : ''}
      `);
      return `${repoLabel}: ${raw.purpose}`;
    }
    throw new Error('Add a free Groq, OpenRouter, or Gemini key in Settings to explain repositories.');
  }

  async function runSummarizePr() {
    await refreshContext();
    if (!ghContext) throw new Error('Open a GitHub repository or Pull Request page to summarize a PR.');
    let prNum = ghContext.prNumber;
    if (!prNum) {
      const openPrs = await ghFetch(`/repos/${ghContext.slug}/pulls?state=all&per_page=1`);
      prNum = openPrs[0]?.number;
    }
    if (!prNum) throw new Error(`No Pull Requests found in ${ghContext.slug}.`);

    const [pr, files] = await Promise.all([
      ghFetch(`/repos/${ghContext.slug}/pulls/${prNum}`),
      ghFetch(`/repos/${ghContext.slug}/pulls/${prNum}/files?per_page=30`),
    ]);
    const fileSummary = files.map((f) => `${f.status} ${f.filename} (+${f.additions}/-${f.deletions})`).join('\n');
    const patches = files.map((f) => `--- ${f.filename}\n${(f.patch || '').slice(0, 1200)}`).join('\n').slice(0, 10_000);

    let out = { summary: `PR #${prNum}: ${pr.title} touches ${files.length} file(s) (+${pr.additions}/-${pr.deletions}).`, impact: [], suggestedPrefix: 'whack' };
    if (activeKey(getSettings())) {
      const { raw } = await generateJSON(getSettings(), `Summarize GitHub PR #${prNum} in ${ghContext.slug}.\nTitle: ${pr.title}\nBody: ${(pr.body || '').slice(0, 1500)}\nFiles:\n${fileSummary}\nDiff:\n${patches}\nReturn JSON: {"summary":"2-3 sentences explaining the change and impact","impact":["Impact bullet 1","Impact bullet 2"],"suggestedPrefix":"whack","risks":["Any review note"]}`, null, { maxTokens: 900 });
      if (raw?.summary) out = raw;
    }
    appendDevCard('pr-card', `
      <div class="dev-card-head"><div><div class="label">Pull Request #${prNum} · ${esc(pr.state)}</div><h4>${esc(pr.title)}</h4></div><span class="dev-pill accent">${esc(out.suggestedPrefix || 'whack')}</span></div>
      <p class="dev-card-summary">${esc(out.summary)}</p>
      ${out.impact?.length ? `<ul class="dev-list">${out.impact.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : ''}
      <div class="dev-files">${files.slice(0, 8).map((f) => `<code>${esc(f.filename)} (+${f.additions}/-${f.deletions})</code>`).join('')}</div>
    `);
    return `Pull Request ${prNum}, ${pr.title}: ${out.summary}`;
  }

  async function executeAction(intent, { speak = false } = {}) {
    if (busy) return;
    busy = true;
    setActivity?.('busy', 'Developer Mode');
    const actT0 = performance.now();
    try {
      if (intent.raw) addMsg('user', intent.raw);
      let spoken = '';
      if (intent.action === 'install_hooks') {
        const res = await devFetch('/api/dev/install-hooks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repoPath: localGit?.repoRoot }) });
        addMsg('assistant', `Installed wHACKiest Git pre-commit hook at ${res.hookPath}`);
        spoken = 'Installed the wHACKiest pre-commit hook into your local Git repository.';
        refreshContext();
      } else if (intent.action === 'commit') {
        spoken = await runCommitWorkflow(intent.scope);
      } else if (intent.action === 'changes') {
        spoken = await runAnalyzeChanges(intent.scope);
      } else if (intent.action === 'apply_readme') {
        if (!pendingReadme) {
          spoken = await runReadmeOrFreshness('generate', intent.scope);
          addMsg('assistant', 'Generated the personalized README above (preview only). Say “implement this readme” again or click Push README to GitHub / Write README.md locally to apply it.');
        } else if (intent.scope === 'local' && pendingReadme.canSaveLocal) {
          spoken = await pendingReadme.applyLocally();
        } else if (pendingReadme.canSaveLocal && !(pendingReadme.owner && pendingReadme.repo && getSettings().githubToken)) {
          spoken = await pendingReadme.applyLocally();
        } else if (pendingReadme.owner && pendingReadme.repo) {
          spoken = await pendingReadme.applyToGitHub();
        } else if (pendingReadme.canSaveLocal) {
          spoken = await pendingReadme.applyLocally();
        } else {
          throw new Error('Could not find a target repository to write this README.');
        }
      } else if (intent.action === 'readme') {
        spoken = await runReadmeOrFreshness('generate', intent.scope);
      } else if (intent.action === 'freshness') {
        spoken = await runReadmeOrFreshness('freshness', intent.scope);
      } else if (intent.action === 'explain') {
        spoken = await runExplainRepo(intent.scope);
      } else if (intent.action === 'pr') {
        spoken = await runSummarizePr();
      }
      setActivity?.('done', 'Ready');
      recordTelemetry({ kind: 'task', feature: 'dev', action: `dev.${intent.action}`, provider: 'local', status: 'ok', latencyMs: performance.now() - actT0, host: ghContext ? 'github.com' : '' });
      if (speak && spoken) await onSpeak?.(spoken);
      return spoken;
    } catch (e) {
      recordTelemetry({ kind: 'task', feature: 'dev', action: `dev.${intent?.action || 'action'}`, provider: 'local', status: 'error', latencyMs: performance.now() - actT0, host: ghContext ? 'github.com' : '', error: e.message });
      setActivity?.('warn', 'Error');
      addMsg('error', e.message || String(e));
      if (speak) await onSpeak?.(e.message || 'Developer command failed.');
    } finally {
      busy = false;
    }
  }

  async function handlePendingCommitUtterance(text) {
    if (!pendingCommit) return false;
    const low = String(text || '').toLowerCase().trim();
    if (/\b(approve|yes|commit|confirm|go ahead|looks good|ship it)\b/.test(low)) {
      const msg = await pendingCommit.approve();
      await onSpeak?.(msg);
      return true;
    }
    if (/\b(reject|cancel|abort|no|discard)\b/.test(low)) {
      const msg = await pendingCommit.reject();
      await onSpeak?.(msg);
      return true;
    }
    const prefixMatch = low.match(/\b(?:prefix|category|type|make it|use|classify as|switch to|change to)\s+(whack|unbreak|polish|brainwave|experiment|blueprint|scribble|tune|checkpoint)\b/);
    if (prefixMatch) {
      pendingCommit.setPrefix(prefixMatch[1]);
      const msg = pendingCommit.getMessage();
      await onSpeak?.(`Updated category to ${prefixMatch[1]}. New message is ${msg}. Say approve to commit.`);
      return true;
    }
    const editMatch = text.match(/(?:edit|change|set)\s+(?:message|commit)\s+to\s+(.+)/i);
    if (editMatch) {
      pendingCommit.setMessage(editMatch[1].trim());
      await onSpeak?.(`Updated commit message to ${editMatch[1].trim()}. Say approve to commit.`);
      return true;
    }
    return false;
  }

  // Bind Developer Context Card UI buttons
  $('#devCollapseBtn')?.addEventListener('click', () => { collapsed = !collapsed; renderBar(); });
  $('#devRefreshBtn')?.addEventListener('click', refreshContext);
  $('#devActChanges')?.addEventListener('click', () => executeAction({ action: 'changes', raw: 'Analyze recent code changes' }));
  $('#devActCommit')?.addEventListener('click', () => executeAction({ action: 'commit', raw: 'Generate wHACKiest commit message' }));
  $('#devActReadme')?.addEventListener('click', () => executeAction({ action: 'readme', raw: 'Generate personalized README' }));
  $('#devActFreshness')?.addEventListener('click', () => executeAction({ action: 'freshness', raw: 'Check documentation freshness' }));
  $('#devActPr')?.addEventListener('click', () => executeAction({ action: 'pr', raw: 'Summarize pull request' }));

  chrome.tabs.onActivated?.addListener(() => refreshContext());
  chrome.tabs.onUpdated?.addListener((_id, info) => { if (info.url || info.status === 'complete') refreshContext(); });
  chrome.runtime.onMessage?.addListener((msg) => {
    if (msg?.cmd === 'gh:contextChanged') {
      ghContext = msg.context || null;
      renderBar();
    }
  });

  refreshContext();

  return {
    refreshContext,
    detectIntent: detectDeveloperAction,
    hasPendingCommit: () => !!pendingCommit,
    handlePendingCommitUtterance,
    executeIntent: executeAction,
  };
}
