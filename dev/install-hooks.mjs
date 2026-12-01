#!/usr/bin/env node
// Installs WebPilot: Developer Mode wHACKiest Git hooks into any local Git repository.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webpilotRoot = path.resolve(__dirname, '..');

export function installHooksIntoRepo(targetRepoDir) {
  const repoDir = path.resolve(targetRepoDir);
  const gitHooksDir = path.join(repoDir, '.git', 'hooks');
  if (!fs.existsSync(path.join(repoDir, '.git'))) {
    throw new Error(`No .git directory found in ${repoDir}`);
  }
  fs.mkdirSync(gitHooksDir, { recursive: true });

  const engineAbs = path.join(webpilotRoot, 'dev', 'hooks', 'interactive-commit.mjs').replace(/\\/g, '/');
  const preCommitScript = `#!/usr/bin/env sh
# WebPilot: Developer Mode — wHACKiest Pre-Commit Classifier Hook
if command -v node >/dev/null 2>&1; then
  node "${engineAbs}" --pre-commit
fi
`;
  const prepareScript = `#!/usr/bin/env sh
# WebPilot: Developer Mode — Applies Approved wHACKiest Message
if command -v node >/dev/null 2>&1; then
  node "${engineAbs}" --prepare "$1" "$2"
fi
`;
  const preDest = path.join(gitHooksDir, 'pre-commit');
  const prepDest = path.join(gitHooksDir, 'prepare-commit-msg');
  fs.writeFileSync(preDest, preCommitScript, { encoding: 'utf8', mode: 0o755 });
  fs.writeFileSync(prepDest, prepareScript, { encoding: 'utf8', mode: 0o755 });
  try { fs.chmodSync(preDest, 0o755); fs.chmodSync(prepDest, 0o755); } catch {}
  return { installed: true, hookPath: preDest, prepareHookPath: prepDest, enginePath: engineAbs };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const target = process.argv[2] || process.cwd();
  const res = installHooksIntoRepo(target);
  console.log(`Installed WebPilot wHACKiest hook -> ${res.hookPath}`);
}
