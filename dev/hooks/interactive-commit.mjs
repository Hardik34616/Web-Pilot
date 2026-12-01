#!/usr/bin/env node
// Interactive wHACKiest Pre-Commit / Prepare-Commit-Msg Hook Handler
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { WHACKIEST_CATEGORIES, classifyStagedDiff, tryGit } from '../webpilot-dev.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const toolRoot = path.resolve(__dirname, '../..');

function loadEnvIfPresent(envFile) {
  try {
    if (!fs.existsSync(envFile)) return;
    for (const raw of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!(k in process.env) && v) process.env[k] = v;
    }
  } catch {}
}

function openTtyStreams() {
  const ttyPath = process.platform === 'win32' ? '\\\\.\\CONIN$' : '/dev/tty';
  try {
    const fd = fs.openSync(ttyPath, 'r');
    return { input: fs.createReadStream(null, { fd }), close: () => { try { fs.closeSync(fd); } catch {} } };
  } catch {
    return null;
  }
}

async function promptLine(rl, question) {
  return new Promise((resolve) => rl.question(question, (ans) => resolve(ans.trim())));
}

async function main() {
  if (process.env.WEBPILOT_HOOK_SKIP === '1') process.exit(0);
  const mode = process.argv[2] || '';
  const arg1 = process.argv[3] || '';
  const arg2 = process.argv[4] || '';

  const repoRoot = tryGit(process.cwd(), ['rev-parse', '--show-toplevel'], process.cwd());
  const pendingFile = path.join(repoRoot, '.git', 'WEBPILOT_COMMIT_MSG');

  if (mode === '--prepare') {
    const commitMsgFile = arg1;
    const commitSource = arg2;
    if (!commitMsgFile || ['merge', 'squash', 'commit', 'message'].includes(commitSource)) {
      try { fs.unlinkSync(pendingFile); } catch {}
      process.exit(0);
    }
    if (fs.existsSync(pendingFile)) {
      const approved = fs.readFileSync(pendingFile, 'utf8');
      try { fs.unlinkSync(pendingFile); } catch {}
      const existingComments = fs.readFileSync(commitMsgFile, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.startsWith('#'))
        .join('\n');
      fs.writeFileSync(commitMsgFile, `${approved.trimEnd()}\n\n${existingComments}\n`, 'utf8');
    }
    process.exit(0);
  }

  loadEnvIfPresent(path.join(repoRoot, '.env'));
  loadEnvIfPresent(path.join(toolRoot, 'server', '.env'));

  const nameStatus = tryGit(repoRoot, ['diff', '--cached', '--name-status'], '');
  const files = nameStatus.split(/\r?\n/).filter(Boolean).map((l) => {
    const [status, ...rest] = l.split(/\s+/);
    return { status, path: rest.join(' ') };
  });
  if (!files.length) process.exit(0);

  const stat = tryGit(repoRoot, ['diff', '--cached', '--stat'], '');
  const diff = tryGit(repoRoot, ['diff', '--cached', '-U3'], '');

  console.error('\n[WebPilot: Developer Mode] Analyzing staged Git changes...');
  const res = await classifyStagedDiff({ files, stat, diff });

  console.error(`  Primary category : ${res.prefix} (${res.reasoning})`);
  if (res.mixed && res.secondaryCategories?.length) {
    console.error(`  Mixed signals    : also touches ${res.secondaryCategories.join(', ')}`);
  }
  console.error(`  Suggested commit : ${res.message}`);
  if (res.alternatives?.length) {
    console.error(`  Alternatives     : ${res.alternatives.join('  |  ')}`);
  }

  let finalMsg = res.message;
  const tty = openTtyStreams();
  if (tty) {
    const rl = readline.createInterface({ input: tty.input, output: process.stderr });
    try {
      while (true) {
        const ans = (await promptLine(rl, '\n  [A]pprove / [E]dit / [C]ategory / [R]eject? (A): ')).toLowerCase();
        if (!ans || ans === 'a' || ans === 'approve' || ans === 'y') break;
        if (ans === 'r' || ans === 'reject' || ans === 'n') {
          console.error('[WebPilot] Commit aborted by developer.');
          process.exit(1);
        }
        if (ans === 'e' || ans === 'edit') {
          const custom = await promptLine(rl, `  Enter commit message (<prefix>: <description>) [${finalMsg}]: `);
          if (custom) finalMsg = custom;
          break;
        }
        if (ans === 'c' || ans === 'category') {
          WHACKIEST_CATEGORIES.forEach((c, idx) => console.error(`    ${idx + 1}. ${c.prefix.padEnd(11)} — ${c.purpose}`));
          const pick = await promptLine(rl, '  Pick prefix number (1-9): ');
          const chosen = WHACKIEST_CATEGORIES[Number(pick) - 1];
          if (chosen) {
            const desc = finalMsg.replace(/^[^:]+:\s*/, '');
            finalMsg = `${chosen.prefix}: ${desc}`;
            console.error(`  Updated: ${finalMsg}`);
          }
        }
      }
    } finally {
      rl.close();
      tty.close();
    }
  }

  const body = [
    finalMsg,
    '',
    `# WebPilot wHACKiest classification (${res.aiProvider || 'heuristic'}): ${res.prefix}`,
    ...(res.secondaryCategories?.length ? [`# Mixed categories: ${res.secondaryCategories.join(', ')}`] : []),
    `# Reasoning: ${res.reasoning}`,
  ].join('\n');

  fs.writeFileSync(pendingFile, body + '\n', 'utf8');
}

main().catch((e) => {
  console.error('[WebPilot] Hook warning:', e.message);
  process.exit(0);
});
