#!/usr/bin/env node
// Local code review app: serves the UI and a small JSON API over the repo being reviewed.
import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import {
  repoInfo, listFiles, changedFiles, readWorkingFile, readFileAtRef, unifiedDiff, fullDiff, checkRef, httpError,
} from './lib/repo.js';
import { Store, hashContent, newId } from './lib/store.js';
import { askClaude } from './lib/claude.js';

const appDir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 4317;
const HOST = '127.0.0.1';

let root = null;
let store = null;
let watcher = null;
const eventClients = new Set();

async function openRepo(dir) {
  const abs = await fsp.realpath(path.resolve(dir.replace(/^~(?=$|\/)/, process.env.HOME)));
  const stat = await fsp.stat(abs);
  if (!stat.isDirectory()) throw httpError(400, `${abs} is not a folder`);
  root = abs;
  store = new Store(root);
  watchRepo();
  broadcast({ type: 'repo-changed' });
  return root;
}

// Push a notification to the browser whenever files in the repo change on disk,
// so edits made by a coding agent show up while you review.
function watchRepo() {
  watcher?.close();
  let pending = new Set();
  let timer = null;
  try {
    watcher = fs.watch(root, { recursive: true }, (_event, file) => {
      if (!file) return;
      const rel = file.split(path.sep).join('/');
      if (/(^|\/)(\.git|\.review|node_modules|__pycache__|\.venv)(\/|$)/.test(rel)) return;
      pending.add(rel);
      clearTimeout(timer);
      timer = setTimeout(() => {
        broadcast({ type: 'files-changed', paths: [...pending] });
        pending = new Set();
      }, 300);
    });
  } catch (err) {
    console.warn('File watching unavailable:', err.message);
  }
}

function broadcast(event) {
  for (const res of eventClients) res.write(`data: ${JSON.stringify(event)}\n\n`);
}

const app = express();

// Only answer requests from this app's own page. Blocks other websites (and DNS
// rebinding) from driving the API, which can read your code and run Claude.
app.use((req, res, next) => {
  const allowedHosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
  if (!allowedHosts.includes(req.headers.host)) return res.status(403).send('Forbidden host');
  const origin = req.headers.origin;
  if (origin && !allowedHosts.some((h) => origin === `http://${h}`)) return res.status(403).send('Forbidden origin');
  if (!['GET', 'HEAD'].includes(req.method) && !req.is('application/json')) return res.status(415).send('JSON required');
  next();
});
app.use(express.json({ limit: '4mb' }));

app.use(express.static(path.join(appDir, 'public')));
app.use('/vendor/monaco', express.static(path.join(appDir, 'node_modules/monaco-editor/min')));
app.use('/vendor/marked', express.static(path.join(appDir, 'node_modules/marked/lib')));
app.use('/vendor/dompurify', express.static(path.join(appDir, 'node_modules/dompurify/dist')));

const api = express.Router();
app.use('/api', api);

function needRepo(_req, _res, next) {
  if (!root) return next(httpError(409, 'No repository open'));
  next();
}

api.get('/repo', async (_req, res) => {
  if (!root) return res.json({ root: null });
  res.json(await repoInfo(root));
});

api.post('/repo', async (req, res) => {
  await openRepo(String(req.body.path || ''));
  res.json(await repoInfo(root));
});

api.get('/files', needRepo, async (req, res) => {
  const base = checkRef(req.query.base);
  const info = await repoInfo(root);
  const [files, changes, review] = await Promise.all([
    listFiles(root),
    changedFiles(root, base, info.hasCommits),
    store.load(),
  ]);
  const all = new Set(files);
  for (const f of Object.keys(changes)) all.add(f); // include deleted files
  // Flag files that changed after you marked them reviewed.
  const reviewed = {};
  await Promise.all(Object.entries(review.reviewed).map(async ([f, r]) => {
    const current = await readWorkingFile(root, f).catch(() => ({ content: '' }));
    reviewed[f] = { ...r, stale: hashContent(current.content) !== r.hash };
  }));
  res.json({ files: [...all].sort(), changes, reviewed });
});

api.get('/file', needRepo, async (req, res) => {
  const rel = String(req.query.path || '');
  const base = checkRef(req.query.base);
  const status = req.query.status ? String(req.query.status) : null;
  const current = await readWorkingFile(root, rel);
  let original = null;
  if (status && status !== 'U' && status !== 'A') original = await readFileAtRef(root, base, rel);
  res.json({ path: rel, ...current, hash: hashContent(current.content), original });
});

api.get('/diff', needRepo, async (req, res) => {
  const rel = String(req.query.path || '');
  const base = checkRef(req.query.base);
  const diff = rel ? await unifiedDiff(root, base, rel, String(req.query.status || '')) : await fullDiff(root, base);
  res.type('text/plain').send(diff);
});

api.get('/review', needRepo, async (_req, res) => {
  res.json(await store.load());
});

api.put('/notes/general', needRepo, async (req, res) => {
  const data = await store.update((d) => { d.generalNotes = String(req.body.text ?? ''); });
  res.json({ ok: true, generalNotes: data.generalNotes });
});

api.post('/notes/line', needRepo, async (req, res) => {
  const { file, startLine, endLine, text, snippet } = req.body;
  const note = {
    id: newId(), file: String(file), startLine: Number(startLine), endLine: Number(endLine || startLine),
    text: String(text || ''), snippet: String(snippet || '').slice(0, 2000), created: new Date().toISOString(),
  };
  await store.update((d) => { d.lineNotes.push(note); });
  res.json(note);
});

api.put('/notes/line/:id', needRepo, async (req, res) => {
  await store.update((d) => {
    const note = d.lineNotes.find((n) => n.id === req.params.id);
    if (note) note.text = String(req.body.text ?? note.text);
  });
  res.json({ ok: true });
});

api.delete('/notes/line/:id', needRepo, async (req, res) => {
  await store.update((d) => { d.lineNotes = d.lineNotes.filter((n) => n.id !== req.params.id); });
  res.json({ ok: true });
});

api.post('/reviewed', needRepo, async (req, res) => {
  const rel = String(req.body.path || '');
  const file = await readWorkingFile(root, rel);
  const data = await store.update((d) => {
    if (req.body.reviewed) d.reviewed[rel] = { hash: hashContent(file.content), at: new Date().toISOString() };
    else delete d.reviewed[rel];
  });
  res.json({ reviewed: data.reviewed });
});

api.get('/chat', needRepo, async (_req, res) => {
  res.json(await store.loadChat());
});

api.post('/chat/reset', needRepo, async (_req, res) => {
  await store.updateChat((c) => { c.sessionId = null; c.messages = []; });
  res.json({ ok: true });
});

// Streams newline-delimited JSON events while Claude answers.
api.post('/chat', needRepo, async (req, res) => {
  const display = String(req.body.display || req.body.prompt || '');
  const prompt = String(req.body.prompt || '');
  const model = req.body.model ? String(req.body.model) : undefined;
  if (model && !/^[\w.[\]-]+$/.test(model)) throw httpError(400, 'Invalid model name');
  const chat = await store.loadChat();
  const repoRoot = root;
  const repoStore = store;

  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders();

  const handle = askClaude({
    root: repoRoot,
    prompt,
    sessionId: chat.sessionId,
    model,
    onEvent: async (ev) => {
      if (!res.writableEnded) res.write(JSON.stringify(ev) + '\n');
      if (ev.type === 'done') {
        await repoStore.updateChat((c) => {
          if (ev.sessionId) c.sessionId = ev.sessionId;
          c.messages.push({ role: 'user', text: display, at: new Date().toISOString() });
          if (ev.text) c.messages.push({ role: 'assistant', text: ev.text, at: new Date().toISOString() });
        });
        res.end();
      }
    },
  });
  res.on('close', () => { if (!res.writableFinished) handle.stop(); });
});

api.get('/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders();
  res.write(': connected\n\n');
  eventClients.add(res);
  req.on('close', () => eventClients.delete(res));
});

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message });
});

const startDir = process.argv[2];
if (startDir) {
  try {
    await openRepo(startDir);
  } catch (err) {
    console.error(`Could not open ${startDir}: ${err.message}`);
    process.exit(1);
  }
}

app.listen(PORT, HOST, (err) => {
  if (err) {
    console.error(err.code === 'EADDRINUSE'
      ? `Port ${PORT} is already in use; the app may already be running (check for a suspended copy with \`jobs\`).\nTo run another copy, pick a different port: PORT=4318 code-review <folder>`
      : `Could not start the server: ${err.message}`);
    process.exit(1);
  }
  const url = `http://localhost:${PORT}`;
  console.log(`Code review app running at ${url}`);
  console.log(root ? `Reviewing ${root}` : 'No repository given; choose one in the app.');
  if (process.platform === 'darwin' && !process.env.NO_OPEN) execFile('open', [url]);
});
