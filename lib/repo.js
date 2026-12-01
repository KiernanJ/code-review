// Read-only access to the repository being reviewed: file listing, git status, diffs.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';

const run = promisify(execFile);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const IGNORED_DIRS = new Set([
  '.git', '.review', 'node_modules', '__pycache__', '.venv', 'venv', '.mypy_cache',
  '.pytest_cache', '.ipynb_checkpoints', '.tox', 'dist', 'build', '.DS_Store',
]);

async function git(root, args, { allowFail = false } = {}) {
  try {
    const { stdout } = await run('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    if (allowFail) return null;
    throw err;
  }
}

// Resolve a repo-relative path and refuse anything that escapes the repo root.
export function resolveSafe(root, rel) {
  if (typeof rel !== 'string' || rel === '') throw httpError(400, 'Missing path');
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw httpError(400, 'Path is outside the repository');
  return abs;
}

// A git ref supplied by the browser; must look like a ref and never like an option.
export function checkRef(ref) {
  if (!ref) return 'HEAD';
  if (!/^[\w./~^@{}-]+$/.test(ref) || ref.startsWith('-')) throw httpError(400, 'Invalid git ref');
  return ref;
}

export function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export async function repoInfo(root) {
  const top = await git(root, ['rev-parse', '--show-toplevel'], { allowFail: true });
  const isGit = top !== null;
  let branch = null;
  let refs = [];
  let hasCommits = false;
  if (isGit) {
    branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }))?.trim() ?? null;
    const log = await git(root, ['log', '-n', '40', '--pretty=format:%h%x09%cr%x09%s'], { allowFail: true });
    if (log) {
      hasCommits = true;
      refs = log.split('\n').filter(Boolean).map((line) => {
        const [hash, when, ...subject] = line.split('\t');
        return { hash, when, subject: subject.join('\t') };
      });
    }
  }
  return { root, name: path.basename(root), isGit, branch, hasCommits, refs };
}

export async function listFiles(root) {
  const out = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { allowFail: true });
  let files;
  if (out !== null) {
    files = out.split('\0').filter(Boolean);
  } else {
    files = [];
    await walk(root, '', files);
  }
  return [...new Set(files)].filter((f) => !f.startsWith('.review/')).sort();
}

async function walk(root, rel, out) {
  if (out.length > 20000) return;
  const entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
  for (const e of entries) {
    if (IGNORED_DIRS.has(e.name)) continue;
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) await walk(root, childRel, out);
    else if (e.isFile()) out.push(childRel);
  }
}

// Map of path -> 'A' | 'M' | 'D' | 'U' (untracked) comparing the working tree to `base`.
export async function changedFiles(root, base, hasCommits) {
  const changes = {};
  if (hasCommits) {
    const out = await git(root, ['diff', '--name-status', '--no-renames', '-z', base, '--'], { allowFail: true });
    if (out) {
      const parts = out.split('\0').filter(Boolean);
      for (let i = 0; i + 1 < parts.length; i += 2) changes[parts[i + 1]] = parts[i][0];
    }
  }
  const untracked = await git(root, ['ls-files', '-z', '--others', '--exclude-standard'], { allowFail: true });
  if (untracked) {
    for (const f of untracked.split('\0').filter(Boolean)) {
      if (!f.startsWith('.review/')) changes[f] = 'U';
    }
  }
  if (!hasCommits && untracked === null) return {}; // not a git repo: no change tracking
  return changes;
}

export async function readWorkingFile(root, rel) {
  const abs = resolveSafe(root, rel);
  let buf;
  try {
    const real = await fs.realpath(abs);
    if (real !== root && !real.startsWith(root + path.sep)) throw httpError(400, 'Path is outside the repository');
    const stat = await fs.stat(real);
    if (stat.size > MAX_FILE_BYTES) return { tooLarge: true, content: '' };
    buf = await fs.readFile(real);
  } catch (err) {
    if (err.code === 'ENOENT') return { missing: true, content: '' };
    throw err;
  }
  return decode(buf, rel);
}

export async function readFileAtRef(root, ref, rel) {
  resolveSafe(root, rel);
  try {
    const { stdout } = await run('git', ['show', `${ref}:${rel}`], {
      cwd: root, encoding: 'buffer', maxBuffer: MAX_FILE_BYTES * 2,
    });
    return decode(stdout, rel);
  } catch {
    return { missing: true, content: '' };
  }
}

export async function unifiedDiff(root, base, rel, status) {
  resolveSafe(root, rel);
  if (status === 'U') {
    const file = await readWorkingFile(root, rel);
    return `New file ${rel}\n` + file.content.split('\n').map((l) => `+${l}`).join('\n');
  }
  return (await git(root, ['diff', '--no-renames', base, '--', rel], { allowFail: true })) ?? '';
}

function decode(buf, rel) {
  if (buf.subarray(0, 8000).includes(0)) return { binary: true, content: '' };
  let content = buf.toString('utf8');
  if (rel.endsWith('.ipynb')) content = notebookToText(content);
  return { content };
}

// Show Jupyter notebooks as readable "percent" scripts instead of raw JSON.
function notebookToText(json) {
  try {
    const nb = JSON.parse(json);
    const lang = nb.metadata?.kernelspec?.language || nb.metadata?.language_info?.name || 'python';
    const comment = lang === 'julia' || lang === 'python' ? '#' : '//';
    return (nb.cells || []).map((cell) => {
      const src = Array.isArray(cell.source) ? cell.source.join('') : (cell.source || '');
      if (cell.cell_type === 'markdown') {
        return `${comment} %% [markdown]\n` + src.split('\n').map((l) => `${comment} ${l}`).join('\n');
      }
      return `${comment} %%\n${src}`;
    }).join('\n\n') + '\n';
  } catch {
    return json;
  }
}

// Diff of every tracked file against `base` (untracked files are listed separately by the app).
export async function fullDiff(root, base) {
  return (await git(root, ['diff', '--no-renames', base, '--', '.', ':(exclude).review'], { allowFail: true })) ?? '';
}
