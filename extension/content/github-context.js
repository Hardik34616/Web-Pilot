// WebPilot: Developer Mode — GitHub Repository & Pull Request Context Detector.
// Passive observer: detects GitHub repo/PR/commit/branch context across SPA navigations without cluttering GitHub UI.

(() => {
  if (window.__webpilotGithubContextLoaded) return;
  window.__webpilotGithubContextLoaded = true;

  const RESERVED = new Set([
    'settings', 'notifications', 'explore', 'marketplace', 'pulls', 'issues',
    'codespaces', 'sponsors', 'login', 'signup', 'search', 'topics', 'trending',
    'collections', 'events', 'features', 'enterprise', 'pricing', 'about', 'orgs',
  ]);

  function parseGitHubUrl(href) {
    try {
      const u = new URL(href);
      if (!/(^|\.)github\.com$/i.test(u.hostname)) return null;
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts.length < 2) return null;
      const [owner, repo, section, id, ...rest] = parts;
      if (RESERVED.has(owner.toLowerCase())) return null;

      let kind = 'repo';
      let prNumber = null;
      let commitSha = null;
      let branch = null;
      let filePath = null;

      if (section === 'pull' && /^\d+$/.test(id || '')) {
        kind = 'pull';
        prNumber = Number(id);
      } else if (section === 'commit' && id) {
        kind = 'commit';
        commitSha = id;
      } else if (section === 'compare') {
        kind = 'compare';
      } else if ((section === 'tree' || section === 'blob') && id) {
        kind = section;
        branch = id;
        filePath = rest.join('/') || null;
      }

      const branchEl = document.querySelector('[data-testid="anchor-button"] span, #branch-select-menu summary span, .ref-selector-button-text-container');
      const aboutEl = document.querySelector('p.f4.my-3, [data-pjax="#repo-content-pjax-container"] p.f4');
      const prTitleEl = document.querySelector('.js-issue-title, bdi.js-issue-title');
      const readmeHeadingEl = document.querySelector('article.markdown-body h1');

      return {
        isGitHub: true,
        owner,
        repo: repo.replace(/\.git$/, ''),
        slug: `${owner}/${repo.replace(/\.git$/, '')}`,
        kind,
        prNumber,
        commitSha,
        branch: branch || branchEl?.textContent?.trim() || '',
        filePath,
        pageTitle: document.title,
        descriptionHint: aboutEl?.textContent?.trim() || '',
        prTitleHint: prTitleEl?.textContent?.trim() || '',
        readmeHeading: readmeHeadingEl?.textContent?.trim() || '',
        url: u.href,
      };
    } catch {
      return null;
    }
  }

  let lastKey = '';
  function notifyIfChanged() {
    const ctx = parseGitHubUrl(location.href);
    const key = ctx ? `${ctx.slug}|${ctx.kind}|${ctx.prNumber || ''}|${ctx.commitSha || ''}|${ctx.branch}` : '';
    if (key !== lastKey) {
      lastKey = key;
      chrome.runtime.sendMessage({ cmd: 'gh:contextChanged', context: ctx }).catch(() => {});
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.cmd === 'gh:probe') {
      sendResponse({ ok: true, context: parseGitHubUrl(location.href) });
      return;
    }
  });

  document.addEventListener('turbo:load', () => setTimeout(notifyIfChanged, 180));
  document.addEventListener('pjax:end', () => setTimeout(notifyIfChanged, 180));
  window.addEventListener('popstate', () => setTimeout(notifyIfChanged, 180));
  let prevHref = location.href;
  setInterval(() => {
    if (location.href !== prevHref) {
      prevHref = location.href;
      setTimeout(notifyIfChanged, 250);
    }
  }, 900);

  setTimeout(notifyIfChanged, 300);
})();
