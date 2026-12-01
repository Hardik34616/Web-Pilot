#!/usr/bin/env node
// WebPilot: Developer Mode — Reusable AI Engine & CLI
// 1) wHACKiest Intelligent Commit Classification (pre-commit / prepare-commit-msg / API)
// 2) Category-Aware Personalized README Generator & Documentation Freshness Auditor (GitHub Actions / API / CLI)
// Zero external npm dependencies; runs on Node.js >= 20.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const WHACKIEST_CATEGORIES = [
  { prefix: 'whack', purpose: 'New features', hint: 'new capabilities, endpoints, commands, UI flows, or integrations' },
  { prefix: 'unbreak', purpose: 'Bug fixes', hint: 'fixes for crashes, broken logic, edge cases, regressions, or errors' },
  { prefix: 'polish', purpose: 'UI/UX improvements', hint: 'CSS, styling, spacing, themes, animations, copy, accessibility' },
  { prefix: 'brainwave', purpose: 'AI/ML implementations', hint: 'LLM prompts, embeddings, inference, STT/TTS, classification, training' },
  { prefix: 'experiment', purpose: 'Experiments and prototypes', hint: 'scratch scripts, POCs, alpha toggles, experimental flags' },
  { prefix: 'blueprint', purpose: 'Architecture and refactoring', hint: 'module restructuring, cleanups, API contracts, schemas, build setup' },
  { prefix: 'scribble', purpose: 'Documentation', hint: 'README, guides, comments, changelogs, API docs' },
  { prefix: 'tune', purpose: 'Performance improvements', hint: 'caching, latency reduction, bundle/memory optimization, debouncing' },
  { prefix: 'checkpoint', purpose: 'Testing and validation', hint: 'unit/integration tests, linters, CI checks, verification harnesses' },
];

const VALID_PREFIXES = new Set(WHACKIEST_CATEGORIES.map((c) => c.prefix));

export function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}

export function tryGit(cwd, args, fallback = '') {
  try { return runGit(cwd, args); } catch { return fallback; }
}

// ---------- Multi-provider JSON AI caller (mirrors extension/sidepanel/providers.js) ----------
export function resolveAiConfig(override = {}) {
  const keys = {
    groq: (override.groqKey || process.env.GROQ_API_KEY || '').trim(),
    gemini: (override.geminiKey || process.env.GEMINI_API_KEY || '').trim(),
    openrouter: (override.openrouterKey || process.env.OPENROUTER_API_KEY || '').trim(),
    github: (override.githubToken || process.env.GITHUB_TOKEN || '').trim(),
  };
  return {
    provider: override.provider || process.env.WEBPILOT_AI_PROVIDER || '',
    model: override.model || process.env.WEBPILOT_AI_MODEL || '',
    keys,
  };
}

function extractJson(text) {
  let s = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  s = s.replace(/^```(?:json)?/i, '').replace(/```\s*$/, '').trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('Model response did not contain valid JSON');
  return JSON.parse(s.slice(a, b + 1));
}

export async function callAiJson(prompt, aiConfig = {}, maxTokens = 1400) {
  const cfg = resolveAiConfig(aiConfig);
  const attempts = [];
  if (cfg.keys.groq) attempts.push({ kind: 'openai', url: 'https://api.groq.com/openai/v1/chat/completions', key: cfg.keys.groq, model: cfg.model || 'llama-3.3-70b-versatile', name: 'Groq' });
  if (cfg.keys.gemini) attempts.push({ kind: 'gemini', key: cfg.keys.gemini, model: cfg.model || 'gemini-2.5-flash', name: 'Gemini' });
  if (cfg.keys.openrouter) attempts.push({ kind: 'openai', url: 'https://openrouter.ai/api/v1/chat/completions', key: cfg.keys.openrouter, model: cfg.model || 'meta-llama/llama-3.3-70b-instruct:free', name: 'OpenRouter' });
  // Inside GitHub Actions, GITHUB_TOKEN can invoke GitHub Models if models:read permission is granted
  if (cfg.keys.github && process.env.GITHUB_ACTIONS === 'true') {
    attempts.push({ kind: 'openai', url: 'https://models.inference.ai.azure.com/chat/completions', key: cfg.keys.github, model: 'gpt-4o-mini', name: 'GitHub Models' });
  }

  let lastErr = null;
  for (const a of attempts) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 35_000);
      try {
        if (a.kind === 'gemini') {
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(a.model)}:generateContent?key=${encodeURIComponent(a.key)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: ctrl.signal,
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { temperature: 0.2, maxOutputTokens: maxTokens, responseMimeType: 'application/json' },
            }),
          });
          if (!r.ok) throw new Error(`${a.name} HTTP ${r.status}`);
          const d = await r.json();
          const txt = (d.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
          return { data: extractJson(txt), provider: a.name, model: a.model };
        } else {
          const r = await fetch(a.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${a.key}` },
            signal: ctrl.signal,
            body: JSON.stringify({
              model: a.model,
              temperature: 0.2,
              max_tokens: maxTokens,
              response_format: { type: 'json_object' },
              messages: [
                { role: 'system', content: 'You are WebPilot Developer Mode. Return ONLY one valid JSON object matching the requested schema.' },
                { role: 'user', content: prompt },
              ],
            }),
          });
          if (!r.ok) throw new Error(`${a.name} HTTP ${r.status}`);
          const d = await r.json();
          return { data: extractJson(d.choices?.[0]?.message?.content || ''), provider: a.name, model: a.model };
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      lastErr = e;
    }
  }
  return { data: null, error: lastErr?.message || 'No AI key configured' };
}

// ---------- 1. Intelligent Commit Classification (wHACKiest Convention) ----------
export function heuristicClassifyCommit(diffText = '', files = []) {
  const joinedFiles = files.map((f) => `${f.status || ''} ${f.path || f}`).join('\n').toLowerCase();
  const lowDiff = String(diffText || '').toLowerCase();
  const scores = Object.fromEntries(WHACKIEST_CATEGORIES.map((c) => [c.prefix, 0]));

  const hasAddedFiles = files.some((f) => String(f.status || '').startsWith('A'));
  const onlyDocs = files.length > 0 && files.every((f) => /\.(md|mdx|txt|rst)$/i.test(f.path || f) || /docs?\//i.test(f.path || f));
  const onlyTests = files.length > 0 && files.every((f) => /(test|spec|__tests__|verify|check)/i.test(f.path || f));
  const onlyCss = files.length > 0 && files.every((f) => /\.(css|scss|sass|less|svg|png)$/i.test(f.path || f));

  if (onlyDocs) scores.scribble += 12;
  if (onlyTests) scores.checkpoint += 12;
  if (onlyCss) scores.polish += 11;

  if (/(prompt|llm|openai|gemini|groq|elevenlabs|scribe|tts|stt|model|embedding|neural|classify)/i.test(lowDiff + joinedFiles)) scores.brainwave += 5;
  if (/(fix|bug|resolve|error|crash|fallback|retry|null|undefined|race|timeout|patch)/i.test(lowDiff)) scores.unbreak += 4;
  if (/(cache|memo|debounce|throttle|index|lazy|batch|perf|optimiz|faster)/i.test(lowDiff)) scores.tune += 4;
  if (/(test|assert|expect|spec|vitest|jest|mocha|check)/i.test(joinedFiles + lowDiff)) scores.checkpoint += 4;
  if (/(\.css|animation|glass|theme|dark|light|spacing|padding|hover|button|icon|modal|card)/i.test(joinedFiles + lowDiff)) scores.polish += 4;
  if (/(readme|markdown|changelog|jsdoc|docstring|\.md)/i.test(joinedFiles)) scores.scribble += 4;
  if (/(refactor|extract|architecture|module|helper|cleanup|rename|restructure)/i.test(lowDiff)) scores.blueprint += 4;
  if (/(experiment|prototype|scratch|poc|wip|demo)/i.test(joinedFiles + lowDiff)) scores.experiment += 4;
  if (hasAddedFiles || /(implement|introduce|feature|support|endpoint|command|add )/i.test(lowDiff)) scores.whack += 5;

  const ranked = Object.entries(scores)
    .sort((a, b) => b[1] - a[1])
    .filter(([, s]) => s > 0);

  const primary = ranked[0]?.[0] || (hasAddedFiles ? 'whack' : 'blueprint');
  const secondary = ranked.slice(1, 3).map(([p]) => p);

  const topFile = path.basename(String(files[0]?.path || files[0] || 'changes'), path.extname(String(files[0]?.path || files[0] || '')));
  const descVerb = {
    whack: `add ${topFile || 'new capability'}`,
    unbreak: `resolve issue in ${topFile || 'module'}`,
    polish: `refine UI styling in ${topFile || 'interface'}`,
    brainwave: `enhance AI workflow in ${topFile || 'pipeline'}`,
    experiment: `prototype changes in ${topFile || 'workspace'}`,
    blueprint: `restructure ${topFile || 'project modules'}`,
    scribble: `update documentation for ${topFile || 'project'}`,
    tune: `optimize performance in ${topFile || 'runtime'}`,
    checkpoint: `add verification for ${topFile || 'changes'}`,
  }[primary] || 'update project files';

  const message = `${primary}: ${descVerb}`.toLowerCase();
  return {
    prefix: primary,
    description: descVerb.toLowerCase(),
    message,
    mixed: secondary.length > 0,
    secondaryCategories: secondary,
    confidence: 'heuristic',
    reasoning: secondary.length
      ? `Primary focus matches "${primary}" (${WHACKIEST_CATEGORIES.find((c) => c.prefix === primary)?.purpose}); secondary changes also touch ${secondary.join(', ')}.`
      : `Changes align directly with "${primary}".`,
    alternatives: ranked.slice(1, 4).map(([p]) => `${p}: ${descVerb}`),
  };
}

export function buildCommitClassificationPrompt({ files = [], stat = '', diff = '' }) {
  const legend = WHACKIEST_CATEGORIES.map((c) => `- ${c.prefix}: ${c.purpose} (${c.hint})`).join('\n');
  const fileList = files.map((f) => `${f.status || 'M'} ${f.path || f}`).slice(0, 60).join('\n');
  const boundedDiff = String(diff || '').slice(0, 14_000);
  return `Analyze the staged Git changes below and classify them using the official wHACKiest commit convention.

wHACKiest Prefixes:
${legend}

Rules:
1. Choose ONE best primary prefix from the 9 allowed prefixes above.
2. Write a concise, imperative, lowercase description (3-10 words, no trailing period) summarizing what the actual code changes accomplish.
3. Expected format for "message": "<prefix>: <description>"
4. If the changes span multiple categories (e.g. a new AI feature + UI polish), set "mixed": true, list secondary prefixes in "secondaryCategories", explain how you weighted the primary intent in "reasoning", and provide 2 alternative commit messages in "alternatives".

Staged files:
${fileList || '(none)'}

Diff stat:
${stat || '(none)'}

Diff snippet:
${boundedDiff}

Return JSON:
{
  "prefix": "whack",
  "description": "add voice agent controls and gradient orb",
  "message": "whack: add voice agent controls and gradient orb",
  "summary": "Plain-English 1-2 sentence explanation of what changed.",
  "mixed": true,
  "secondaryCategories": ["polish", "brainwave"],
  "confidence": "high",
  "reasoning": "Why this primary prefix best represents the main intent.",
  "alternatives": ["brainwave: integrate elevenlabs stt and tts voice control", "polish: add reactive 3d gradient sphere ui"]
}`;
}

export async function classifyStagedDiff({ files = [], stat = '', diff = '' }, aiConfig = {}) {
  const heuristic = heuristicClassifyCommit(diff, files);
  if (!files.length && !diff.trim()) {
    return { empty: true, ...heuristic, message: 'scribble: update workspace', summary: 'No changes detected.' };
  }
  const prompt = buildCommitClassificationPrompt({ files, stat, diff });
  const res = await callAiJson(prompt, aiConfig, 700);
  if (!res.data) return { ...heuristic, aiProvider: 'heuristic', fallbackReason: res.error };

  const d = res.data;
  const prefix = VALID_PREFIXES.has(String(d.prefix || '').toLowerCase()) ? String(d.prefix).toLowerCase() : heuristic.prefix;
  const description = String(d.description || heuristic.description).replace(/^[\w-]+:\s*/, '').replace(/\.$/, '').trim() || heuristic.description;
  return {
    prefix,
    description,
    message: `${prefix}: ${description}`,
    summary: String(d.summary || heuristic.reasoning),
    mixed: Boolean(d.mixed),
    secondaryCategories: Array.isArray(d.secondaryCategories) ? d.secondaryCategories.filter((x) => VALID_PREFIXES.has(x)) : heuristic.secondaryCategories,
    confidence: String(d.confidence || 'high'),
    reasoning: String(d.reasoning || heuristic.reasoning),
    alternatives: Array.isArray(d.alternatives) && d.alternatives.length ? d.alternatives.slice(0, 3) : heuristic.alternatives,
    aiProvider: `${res.provider} · ${res.model}`,
  };
}

// ---------- 2. Repo Context Collector + Personalized README + Freshness Audit ----------
const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '.venv', 'venv', '__pycache__', '.cache']);

export function scanLocalRepo(repoRoot) {
  const tree = [];
  const walk = (dir, depth = 0) => {
    if (depth > 3 || tree.length > 180) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (IGNORE_DIRS.has(ent.name)) continue;
      if (ent.name.startsWith('.') && ent.name !== '.github') continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        tree.push(rel + '/');
        walk(full, depth + 1);
      } else {
        tree.push(rel);
      }
      if (tree.length > 180) break;
    }
  };
  walk(repoRoot);

  const readOpt = (rel, max = 5000) => {
    try {
      const p = path.join(repoRoot, rel);
      if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) return '';
      return fs.readFileSync(p, 'utf8').slice(0, max);
    } catch { return ''; }
  };

  const manifestCandidates = [
    'package.json', 'extension/manifest.json', 'server/package.json',
    'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'go.mod',
  ];
  const manifests = {};
  for (const m of manifestCandidates) {
    const c = readOpt(m, 3500);
    if (c) manifests[m] = c;
  }

  // Pick up to 6 key source entry files so AI sees actual implemented code
  const codeCandidates = tree.filter((f) => /\.(js|mjs|ts|tsx|py|go|rs|yml|yaml)$/i.test(f) && !f.includes('.min.')).slice(0, 8);
  const codeSnippets = {};
  for (const f of codeCandidates) {
    codeSnippets[f] = readOpt(f, 2200);
  }

  const existingReadme = readOpt('README.md', 12000);
  const recentCommits = tryGit(repoRoot, ['log', '-n', '8', '--oneline'], '');
  const remoteUrl = tryGit(repoRoot, ['remote', 'get-url', 'origin'], '');
  const branch = tryGit(repoRoot, ['branch', '--show-current'], 'main');

  return {
    name: path.basename(repoRoot),
    branch,
    remoteUrl,
    tree,
    manifests,
    codeSnippets,
    existingReadme,
    recentCommits,
  };
}

export function buildReadmePrompt(repoContext, { problemStatement = '', preserveNotes = true } = {}) {
  return `You are WebPilot: Developer Mode's Personalized Documentation Architect.
Inspect the repository context below and generate a personalized, accurate README.md tailored to THIS specific project's identity — NOT a generic boilerplate template.

Tasks:
1. Identify the project's true category (e.g., "AI Browser Extension & Developer Agent", "AI/ML Pipeline", "Fintech Platform", "Web Application", "CLI / Developer Tool", "Backend API").
2. Choose README sections that make sense for THAT category (e.g., AI/ML -> models, datasets, metrics; Fintech -> workflows, compliance/security; Web App -> UX, architecture, setup; Developer Tool/Extension -> capabilities, commands, integrations, architecture).
3. ${preserveNotes ? 'PRESERVE valuable existing documentation (screenshots, image links, badges, problem statements, team credits, working instructions, license notes) from existingReadme while updating or adding newly implemented features and architecture.' : 'Write a clear, complete README.'}
4. Only state file paths, commands, dependencies, and features that are genuinely present in the files/manifests/commits below. Never invent scripts, env vars, or endpoints.

Repository name: ${repoContext.name}
Branch: ${repoContext.branch || 'main'}
Problem statement / context hint: ${problemStatement || 'Infer from README and repository contents'}

File tree:
${(repoContext.tree || []).slice(0, 140).join('\n')}

Manifests / Config:
${JSON.stringify(repoContext.manifests || {}, null, 2).slice(0, 5000)}

Recent commits:
${repoContext.recentCommits || '(none)'}

Representative source files:
${JSON.stringify(repoContext.codeSnippets || {}, null, 2).slice(0, 7500)}

Existing README.md:
${(repoContext.existingReadme || '(none yet)').slice(0, 7000)}

Return JSON:
{
  "category": "Detected project category",
  "purposeSummary": "2-sentence summary of what the project actually builds and solves",
  "technologies": ["Node.js", "..."],
  "sectionsChosen": ["Overview", "..."],
  "preservedElements": ["Screenshots", "..."],
  "addedOrUpdated": ["What changed compared to existing README"],
  "readmeMarkdown": "# Full updated README.md content in GitHub-flavored Markdown"
}`;
}

export function buildFreshnessPrompt(repoContext) {
  return `Audit whether the repository's existing README.md is up to date compared to the actual codebase and recent commits.

File tree:
${(repoContext.tree || []).slice(0, 140).join('\n')}

Manifests:
${JSON.stringify(repoContext.manifests || {}, null, 2).slice(0, 4000)}

Recent commits:
${repoContext.recentCommits || '(none)'}

Source excerpts:
${JSON.stringify(repoContext.codeSnippets || {}, null, 2).slice(0, 5000)}

Existing README.md:
${(repoContext.existingReadme || '(missing)').slice(0, 7000)}

Return JSON:
{
  "freshnessScore": 72,
  "status": "outdated",
  "undocumentedFeatures": ["Feature present in source code/commits but missing in README"],
  "outdatedStatements": ["Specific claim/path/version in README that no longer matches the codebase"],
  "recommendedUpdates": ["Specific actionable improvement"],
  "summary": "Concise 2-sentence audit summary"
}`;
}

export async function generatePersonalizedReadme(repoContext, aiConfig = {}, opts = {}) {
  const res = await callAiJson(buildReadmePrompt(repoContext, opts), aiConfig, 3200);
  if (res.data?.readmeMarkdown) {
    return { ...res.data, aiProvider: `${res.provider} · ${res.model}` };
  }
  // Structured fallback preserving existing README + appending detected stack & modules
  const preserved = (repoContext.existingReadme || '').trim();
  const manifestsList = Object.keys(repoContext.manifests || {});
  const noteSection = `\n\n## Architecture & Modules (Auto-Indexed)\n\n- **Manifests:** ${manifestsList.join(', ') || 'Detected from repository'}\n- **Key Files:** ${(repoContext.tree || []).filter((f) => !f.endsWith('/')).slice(0, 12).map((f) => `\`${f}\``).join(', ')}\n`;
  return {
    category: 'Software Project',
    purposeSummary: `Repository documentation for ${repoContext.name}.`,
    technologies: manifestsList,
    sectionsChosen: ['Preserved Documentation', 'Architecture & Modules'],
    preservedElements: preserved ? ['Existing README.md'] : [],
    addedOrUpdated: ['Auto-indexed repository structure (AI fallback)'],
    readmeMarkdown: preserved ? `${preserved}${preserved.includes('Architecture & Modules (Auto-Indexed)') ? '' : noteSection}` : `# ${repoContext.name}${noteSection}`,
    aiProvider: 'fallback',
    fallbackReason: res.error,
  };
}

export async function checkDocumentationFreshness(repoContext, aiConfig = {}) {
  const res = await callAiJson(buildFreshnessPrompt(repoContext), aiConfig, 1200);
  if (res.data) return { ...res.data, aiProvider: `${res.provider} · ${res.model}` };
  const readmeLower = String(repoContext.existingReadme || '').toLowerCase();
  const topFiles = (repoContext.tree || []).filter((f) => /\.(js|mjs|ts|py|yml)$/i.test(f)).slice(0, 20);
  const undocumented = topFiles.filter((f) => !readmeLower.includes(path.basename(f).toLowerCase())).slice(0, 6);
  return {
    freshnessScore: readmeLower ? Math.max(40, 100 - undocumented.length * 10) : 10,
    status: !readmeLower ? 'missing' : undocumented.length >= 3 ? 'outdated' : 'mostly_fresh',
    undocumentedFeatures: undocumented.map((f) => `${f} is not referenced in README.md`),
    outdatedStatements: [],
    recommendedUpdates: undocumented.length ? [`Document recent modules (${undocumented.slice(0, 3).join(', ')}) in README.md.`] : [],
    summary: !readmeLower ? 'README.md is missing.' : `Checked ${topFiles.length} code files against README.md (${undocumented.length} unreferenced modules).`,
    aiProvider: 'heuristic',
    fallbackReason: res.error,
  };
}

// ---------- CLI Entrypoint ----------
async function main() {
  const [, , cmd, ...args] = process.argv;
  if (!cmd || cmd === '--help') {
    console.log(`WebPilot Developer Mode CLI
Usage:
  node dev/webpilot-dev.mjs staged [--repo <dir>]          Inspect staged diff & JSON classify
  node dev/webpilot-dev.mjs classify [--repo <dir>]        Print wHACKiest commit message suggestion
  node dev/webpilot-dev.mjs readme [--repo <dir>] [--write] Generate personalized README.md
  node dev/webpilot-dev.mjs freshness [--repo <dir>]       Audit README freshness against codebase`);
    return;
  }

  const getArg = (flag, def = '') => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  const repoDir = path.resolve(getArg('--repo', process.cwd()));

  if (cmd === 'staged' || cmd === 'classify') {
    const nameStatus = tryGit(repoDir, ['diff', '--cached', '--name-status'], '');
    const files = nameStatus.split(/\r?\n/).filter(Boolean).map((line) => {
      const [status, ...rest] = line.split(/\s+/);
      return { status, path: rest.join(' ') };
    });
    const stat = tryGit(repoDir, ['diff', '--cached', '--stat'], '');
    const diff = tryGit(repoDir, ['diff', '--cached', '-U3'], '');
    const result = await classifyStagedDiff({ files, stat, diff });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cmd === 'readme') {
    const write = args.includes('--write') || args.includes('--ci');
    const problem = getArg('--problem', '');
    const ctx = scanLocalRepo(repoDir);
    const out = await generatePersonalizedReadme(ctx, {}, { problemStatement: problem, preserveNotes: true });
    if (write && out.readmeMarkdown) {
      fs.writeFileSync(path.join(repoDir, 'README.md'), out.readmeMarkdown.trimEnd() + '\n', 'utf8');
      console.log(`Updated README.md (${out.category}) via ${out.aiProvider}`);
    } else {
      console.log(JSON.stringify(out, null, 2));
    }
    return;
  }

  if (cmd === 'freshness') {
    const ctx = scanLocalRepo(repoDir);
    const out = await checkDocumentationFreshness(ctx);
    console.log(JSON.stringify(out, null, 2));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
