import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const ROOT_DIR = process.cwd();
const DEBOUNCE_MS = 2500;
const IGNORED_SEGMENTS = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage']);

let debounceTimer = null;
let isSyncing = false;
let pendingReason = false;

function shouldIgnorePath(relativePath) {
  if (!relativePath) return true;
  const normalized = relativePath.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.some((p) => IGNORED_SEGMENTS.has(p))) return true;
  const base = path.basename(normalized);
  if (base === '.env' || (base.startsWith('.env.') && base !== '.env.example')) return true;
  if (base.endsWith('.log') || base.endsWith('.tmp') || base.endsWith('~')) return true;
  return false;
}

async function runGit(args) {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd: ROOT_DIR,
    windowsHide: true,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

async function syncRepo() {
  if (isSyncing) {
    pendingReason = true;
    return;
  }

  isSyncing = true;
  pendingReason = false;

  try {
    const { stdout: statusOut } = await runGit(['status', '--porcelain']);
    if (!statusOut) {
      return;
    }

    await runGit(['add', '-A']);

    // Safety guard: never commit .env files (except .env.example)
    const { stdout: stagedOut } = await runGit(['diff', '--cached', '--name-only']);
    const stagedFiles = stagedOut
      .split(/\r?\n/)
      .map((f) => f.trim())
      .filter(Boolean);

    const forbidden = stagedFiles.filter((f) => {
      const base = path.basename(f);
      return base === '.env' || (base.startsWith('.env.') && base !== '.env.example');
    });
    if (forbidden.length > 0) {
      await runGit(['reset', 'HEAD', '--', ...forbidden]);
    }

    const safeFiles = stagedFiles.filter((f) => !forbidden.includes(f));
    if (safeFiles.length === 0) {
      return;
    }

    const preview = safeFiles.slice(0, 3).map((f) => path.basename(f)).join(', ');
    const extra = safeFiles.length > 3 ? ` +${safeFiles.length - 3} more` : '';
    const message = `chore(auto-sync): update ${preview}${extra}`;

    await runGit(['commit', '-m', message]);
    await runGit(['push', 'origin', 'main']);

    console.log(`[git-auto-sync ${new Date().toLocaleTimeString()}] Pushed ${safeFiles.length} file(s): ${preview}${extra}`);
  } catch (err) {
    console.error(`[git-auto-sync] Sync failed:`, err?.stderr || err?.message || err);
  } finally {
    isSyncing = false;
    if (pendingReason) {
      scheduleSync('queued');
    }
  }
}

function scheduleSync(filename) {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void syncRepo();
  }, DEBOUNCE_MS);
}

console.log(`[git-auto-sync] Watching ${ROOT_DIR} for changes (debounced ${DEBOUNCE_MS}ms)...`);

// Initial sync in case there are pending changes at startup
void syncRepo();

fs.watch(ROOT_DIR, { recursive: true }, (_eventType, filename) => {
  if (!filename || shouldIgnorePath(String(filename))) return;
  scheduleSync(String(filename));
});

