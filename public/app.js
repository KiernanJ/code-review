// Main wiring: repo selection, file loading, toolbar actions, live refresh.
import { api } from './api.js';
import * as editor from './editor.js';
import { renderTree, onOpenFile } from './tree.js';
import { initLayout, expandPanel } from './layout.js';
import * as chat from './chat.js';
import * as notes from './notes.js';

const $ = (id) => document.getElementById(id);

const state = {
  repo: null,
  base: 'HEAD',
  files: [],
  changes: {},
  reviewed: {},
  filter: 'changed',
  query: '',
  current: null, // { path, status, content, original, ... }
  view: 'code',
  sideBySide: true,
  attachContext: true,
};

const MAX_CONTEXT_CHARS = 30000;
const STATUS_WORD = { A: 'added', U: 'new', M: 'modified', D: 'deleted' };

async function main() {
  await editor.loadMonaco();
  editor.createEditors($('editor'), $('diff-editor'));
  initLayout(() => editor.layout());
  wireToolbar();
  wireRepoBar();
  chat.initChat({
    resolvePath,
    openFile: (path, start, end) => openFile(path, { startLine: start, endLine: end }),
    buildContext: () => (state.attachContext ? currentContext() : null),
  });
  notes.initNotes({
    openFile: (path, start, end) => openFile(path, { startLine: start, endLine: end }),
    onChange: () => syncNoteDecorations(),
    askClaude: askAboutNote,
    currentPath: () => state.current?.path,
  });
  onOpenFile((path) => openFile(path));
  editor.on('selection', () => { state.attachContext = true; updateToolbar(); });
  editor.on('explainSelection', explainSelection);
  editor.on('addNote', addNote);
  listenForChanges();

  const info = await api.repo();
  if (info.root) await showRepo(info);
  else $('repo-input').focus();
}

// ---------- Repository ----------

function wireRepoBar() {
  const recent = loadRecent();
  $('recent-repos').replaceChildren(...recent.map((p) => Object.assign(document.createElement('option'), { value: p })));
  $('repo-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const path = $('repo-input').value.trim();
    if (!path) return;
    try {
      await showRepo(await api.openRepo(path));
    } catch (err) {
      showBanner(`Couldn't open that folder: ${err.message}`);
    }
  });
  $('base-select').addEventListener('change', async () => {
    state.base = $('base-select').value;
    try { localStorage.setItem(`code-review.base:${state.repo.root}`, state.base); } catch { /* ignore */ }
    await refreshFiles();
    if (state.current) await openFile(state.current.path, { keepView: true });
  });
}

async function showRepo(info) {
  state.repo = info;
  state.current = null;
  $('repo-input').value = info.root;
  document.title = `${info.name} · Code Review`;
  rememberRecent(info.root);
  $('branch').textContent = info.branch && info.branch !== 'HEAD' ? `on ${info.branch}` : '';

  const select = $('base-select');
  select.replaceChildren();
  if (!info.isGit) {
    select.append(new Option('Not a git repository — no change tracking', 'HEAD'));
    select.disabled = true;
  } else if (!info.hasCommits) {
    select.append(new Option('No commits yet — every file is new', 'HEAD'));
    select.disabled = true;
  } else {
    select.disabled = false;
    select.append(new Option('Last commit (shows uncommitted changes)', 'HEAD'));
    for (const r of info.refs.slice(1)) {
      select.append(new Option(`${r.hash} · ${truncate(r.subject, 48)} (${r.when})`, r.hash));
    }
  }
  let savedBase = null;
  try { savedBase = localStorage.getItem(`code-review.base:${info.root}`); } catch { /* ignore */ }
  state.base = savedBase && [...select.options].some((o) => o.value === savedBase) ? savedBase : 'HEAD';
  select.value = state.base;

  editor.clear();
  showEmpty(true);
  updateToolbar();
  await refreshFiles({ pickFilter: true });
  notes.setReview(await api.review());
  syncNoteDecorations();
  await chat.loadHistory();
}

async function refreshFiles({ pickFilter = false } = {}) {
  if (!state.repo) return;
  const data = await api.files(state.base);
  state.files = data.files;
  state.changes = data.changes;
  state.reviewed = data.reviewed;
  if (pickFilter) setFilter(Object.keys(state.changes).length ? 'changed' : 'all');
  renderFiles();
}

function renderFiles() {
  renderTree({ ...state, currentPath: state.current?.path });
  const changed = Object.keys(state.changes);
  const done = changed.filter((p) => state.reviewed[p] && !state.reviewed[p].stale).length;
  const prog = $('review-progress');
  if (changed.length) {
    prog.innerHTML = `<span class="bar"><span style="width:${(100 * done) / changed.length}%"></span></span><span></span>`;
    prog.lastChild.textContent = `${done}/${changed.length} reviewed`;
  } else {
    prog.textContent = '';
  }
  $('file-filter').querySelector('[data-filter="changed"]').textContent = `Changed${changed.length ? ` (${changed.length})` : ''}`;
}

function setFilter(filter) {
  state.filter = filter;
  for (const b of $('file-filter').querySelectorAll('button')) b.classList.toggle('active', b.dataset.filter === filter);
}

// ---------- Opening files ----------

async function openFile(path, { startLine, endLine, keepView = false } = {}) {
  if (!state.repo) return;
  const status = state.changes[path] || null;
  let file;
  try {
    file = await api.file(path, state.base, status);
  } catch (err) {
    showBanner(`Couldn't open ${path}: ${err.message}`);
    return;
  }
  const isNewFile = !state.current || state.current.path !== path;
  state.current = { ...file, status };

  if (file.binary || file.tooLarge) {
    editor.clear();
    showEmpty(false);
    showBanner(file.binary ? `${path} is a binary file and can't be shown.` : `${path} is too large to show here (over 2 MB).`);
  } else {
    hideBanner();
    showEmpty(false);
    const original = file.original ? file.original.content : '';
    editor.showFile({ path, content: file.content, original, keepView: keepView && !isNewFile });
    if (isNewFile && !keepView) {
      // Modified or deleted files open on their changes; everything else on the code.
      setView(status === 'M' || status === 'D' ? 'changes' : 'code');
    } else {
      setView(state.view);
    }
    if (path.endsWith('.ipynb')) showBanner('Notebook shown as a script: cells are separated by "# %%" lines.');
  }
  setCrumb(path, status);
  syncNoteDecorations();
  notes.render();
  renderFiles();
  updateToolbar();
  if (startLine) setTimeout(() => editor.revealLines(startLine, endLine || startLine), 50);
}

function setCrumb(path, status) {
  const crumb = $('crumb');
  const parts = path.split('/');
  const file = parts.pop();
  crumb.replaceChildren(
    document.createTextNode(parts.length ? `${parts.join('/')}/` : ''),
    Object.assign(document.createElement('b'), { textContent: file }),
    document.createTextNode(status ? `  — ${STATUS_WORD[status]}` : ''),
  );
  crumb.title = path;
}

function setView(view) {
  const hasChanges = Boolean(state.current?.status);
  if (view === 'changes' && !hasChanges) view = 'code';
  state.view = view;
  $('editor').classList.toggle('hidden', view !== 'code');
  $('diff-editor').classList.toggle('hidden', view !== 'changes');
  $('diff-layout').classList.toggle('hidden', view !== 'changes');
  for (const b of $('view-toggle').querySelectorAll('button')) {
    b.classList.toggle('active', b.dataset.view === view);
    if (b.dataset.view === 'changes') {
      b.disabled = !hasChanges;
      b.title = hasChanges ? 'Show only what changed' : 'This file has no changes';
    }
  }
  editor.setMode(view);
  editor.layout();
}

function showEmpty(show) { $('editor-empty').classList.toggle('hidden', !show); }

function showBanner(text, action) {
  const b = $('file-banner');
  b.replaceChildren(document.createTextNode(text));
  if (action) {
    const btn = Object.assign(document.createElement('button'), { textContent: action.label, className: 'ghost' });
    btn.addEventListener('click', action.run);
    b.append(btn);
  }
  b.classList.remove('hidden');
}
function hideBanner() { $('file-banner').classList.add('hidden'); }

function syncNoteDecorations() {
  editor.setNotes(state.current ? notes.notesFor(state.current.path) : []);
}

// ---------- Toolbar ----------

function wireToolbar() {
  $('view-toggle').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (b && !b.disabled) setView(b.dataset.view);
  });
  $('diff-layout').addEventListener('click', () => {
    state.sideBySide = !state.sideBySide;
    editor.setSideBySide(state.sideBySide);
    $('diff-layout').textContent = state.sideBySide ? 'Inline' : 'Side by side';
  });
  $('file-filter').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-filter]');
    if (!b) return;
    setFilter(b.dataset.filter);
    renderFiles();
  });
  $('file-search').addEventListener('input', (e) => { state.query = e.target.value; renderFiles(); });
  $('reviewed-check').addEventListener('change', async (e) => {
    if (!state.current) return;
    const data = await api.setReviewed(state.current.path, e.target.checked);
    state.reviewed = data.reviewed;
    renderFiles();
  });
  $('btn-explain-file').addEventListener('click', explainFile);
  $('btn-explain-changes').addEventListener('click', explainChanges);
  $('btn-explain-selection').addEventListener('click', explainSelection);
  $('btn-add-note').addEventListener('click', addNote);
  $('btn-overview').addEventListener('click', tourChanges);
  $('btn-new-chat').addEventListener('click', () => chat.newChat());
  $('context-clear').addEventListener('click', () => { state.attachContext = false; updateToolbar(); });
}

function updateToolbar() {
  const cur = state.current;
  const viewable = cur && !cur.binary && !cur.tooLarge;
  const sel = viewable ? editor.getSelection() : null;
  $('btn-explain-file').disabled = !viewable || cur.status === 'D';
  $('btn-explain-changes').disabled = !viewable || !cur.status;
  $('btn-explain-selection').disabled = !sel;
  $('btn-add-note').disabled = !viewable;
  const check = $('reviewed-check');
  check.disabled = !cur;
  const review = cur && state.reviewed[cur.path];
  check.checked = Boolean(review && !review.stale);
  check.parentElement.title = review?.stale ? 'This file changed after you marked it reviewed' : 'Mark this file as reviewed';

  const ctx = state.attachContext ? currentContext() : null;
  $('context-chip').classList.toggle('hidden', !ctx);
  $('context-label').textContent = ctx ? `📎 ${ctx.label}` : '';
  $('context-chip').title = ctx ? 'This will be attached to your next question. Click × to leave it off.' : '';
}

// What the chat attaches to a typed question: the open file, plus the selection if any.
function currentContext() {
  const cur = state.current;
  if (!cur || cur.binary || cur.tooLarge) return null;
  const sel = editor.getSelection();
  const lang = editor.languageFor(cur.path);
  const where = cur.status ? ` (this file is ${STATUS_WORD[cur.status]} compared with ${baseDescription()})` : '';
  if (sel) {
    return {
      label: `${cur.path} lines ${sel.startLine}–${sel.endLine}`,
      prompt: `[Context from the review app] I have \`${cur.path}\` open${where} and selected lines ${sel.startLine}–${sel.endLine}:\n\`\`\`${lang}\n${clip(sel.text)}\n\`\`\``,
    };
  }
  return {
    label: cur.path,
    prompt: `[Context from the review app] I have \`${cur.path}\` open${where}. Read it if you need to.`,
  };
}

function baseDescription() {
  if (state.base === 'HEAD') return 'the last commit';
  const ref = state.repo.refs.find((r) => r.hash === state.base);
  return `commit ${state.base}${ref ? ` ("${ref.subject}")` : ''}`;
}

// ---------- Claude quick actions ----------

function explainSelection() {
  const cur = state.current;
  const sel = editor.getSelection();
  if (!cur || !sel) return;
  const lang = editor.languageFor(cur.path);
  expandPanel('chat');
  chat.send({
    display: `Explain lines ${sel.startLine}–${sel.endLine}`,
    contextLabel: `${cur.path} lines ${sel.startLine}–${sel.endLine}`,
    prompt: `Explain lines ${sel.startLine}–${sel.endLine} of \`${cur.path}\` in plain English. What do they do, why are they probably there, and is there anything I should double-check?\n\n\`\`\`${lang}\n${clip(sel.text)}\n\`\`\`\n\nRead the rest of the file if you need surrounding context.`,
  });
}

function explainFile() {
  const cur = state.current;
  if (!cur) return;
  expandPanel('chat');
  chat.send({
    display: 'Walk me through this file',
    contextLabel: cur.path,
    prompt: `Read \`${cur.path}\` and give me a plain-English walkthrough. Start with what this file is for and how it fits into the rest of the project, then go through its main parts in order with line numbers. Finish with anything that looks wrong, risky, or more complicated than it needs to be.`,
  });
}

async function explainChanges() {
  const cur = state.current;
  if (!cur?.status) return;
  const diff = await api.diff(cur.path, state.base, cur.status);
  expandPanel('chat');
  chat.send({
    display: 'Explain what changed in this file',
    contextLabel: `${cur.path} changes`,
    prompt: `An AI coding agent changed \`${cur.path}\` (${STATUS_WORD[cur.status]} compared with ${baseDescription()}). Here is the diff:\n\n\`\`\`diff\n${clip(diff)}\n\`\`\`\n\nExplain in plain English what this change does and why it was probably made. Then list specific things I should check to be confident it's correct (edge cases, behaviour changes, missing tests). Read the full file if you need context.`,
  });
}

async function tourChanges() {
  const changed = Object.entries(state.changes);
  if (!changed.length) {
    chat.send({
      display: 'Give me a tour of this repository',
      prompt: 'Give me a short orientation to this repository: what it does, how it is organised, and which files I should read first to understand it. Use Glob and Read to look around.',
    });
    return;
  }
  const list = changed.map(([p, s]) => `- ${p} (${STATUS_WORD[s]})`).join('\n');
  const diff = await api.diff('', state.base, '');
  expandPanel('chat');
  chat.send({
    display: 'Give me a tour of all the changes',
    contextLabel: `${changed.length} changed files`,
    prompt: `An AI coding agent made changes to this repository compared with ${baseDescription()}. Changed files:\n${list}\n\nDiff of tracked files${diff.length > MAX_CONTEXT_CHARS ? ' (truncated)' : ''}:\n\`\`\`diff\n${clip(diff)}\n\`\`\`\n\nGive me a guided tour: first the overall goal of these changes in two or three sentences, then a suggested order to review the files with one line on what each one does, and finally the parts you think are riskiest and deserve the closest look. Read new files if you need to.`,
  });
}

function askAboutNote(note) {
  const lang = editor.languageFor(note.file);
  expandPanel('chat');
  chat.send({
    display: `About my note: "${truncate(note.text, 80)}"`,
    contextLabel: `${note.file}:${note.startLine}`,
    prompt: `I left myself this note on \`${note.file}\` lines ${note.startLine}–${note.endLine}:\n\n> ${note.text}\n\nThe lines were:\n\`\`\`${lang}\n${clip(note.snippet || '')}\n\`\`\`\n\nHelp me answer or resolve it. Read the file if the code has moved.`,
  });
}

function addNote() {
  const cur = state.current;
  if (!cur) return;
  const range = editor.currentLineRange();
  if (!range) return;
  notes.startLineNote({ file: cur.path, startLine: range.startLine, endLine: range.endLine, snippet: range.text });
}

// ---------- Live updates when files change on disk ----------

function listenForChanges() {
  const events = new EventSource('/api/events');
  let timer = null;
  const changedPaths = new Set();
  events.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    if (ev.type === 'repo-changed') { api.repo().then((info) => info.root && showRepo(info)); return; }
    if (ev.type !== 'files-changed') return;
    ev.paths.forEach((p) => changedPaths.add(p));
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const touchedCurrent = state.current && changedPaths.has(state.current.path);
      changedPaths.clear();
      await refreshFiles();
      if (touchedCurrent) {
        await openFile(state.current.path, { keepView: true });
        showBanner('This file just changed on disk and has been reloaded.');
        setTimeout(hideBanner, 4000);
      }
    }, 400);
  };
}

// ---------- Helpers ----------

// Accept "model.jl" or "src/model.jl" from Claude and map it to a real file path.
function resolvePath(p) {
  const clean = p.replace(/^\.\//, '');
  if (state.files.includes(clean)) return clean;
  const matches = state.files.filter((f) => f.endsWith(`/${clean}`));
  return matches.length === 1 ? matches[0] : null;
}

function clip(text) {
  return text.length > MAX_CONTEXT_CHARS ? `${text.slice(0, MAX_CONTEXT_CHARS)}\n… (truncated)` : text;
}

function truncate(s, n) { return s.length > n ? `${s.slice(0, n - 1)}…` : s; }

function loadRecent() {
  try { return JSON.parse(localStorage.getItem('code-review.recent')) || []; } catch { return []; }
}
function rememberRecent(path) {
  const list = [path, ...loadRecent().filter((p) => p !== path)].slice(0, 10);
  try { localStorage.setItem('code-review.recent', JSON.stringify(list)); } catch { /* ignore */ }
  $('recent-repos').replaceChildren(...list.map((p) => Object.assign(document.createElement('option'), { value: p })));
}

main().catch((err) => {
  console.error(err);
  showBanner(`Something went wrong starting the app: ${err.message}`);
});
