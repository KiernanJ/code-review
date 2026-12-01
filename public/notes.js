// Notes panel: free-form notes plus notes pinned to specific lines of code.
import { api } from './api.js';
import { expandPanel } from './layout.js';

const general = document.getElementById('general-notes');
const status = document.getElementById('notes-status');
const tabs = document.getElementById('notes-tabs');
const linePane = document.getElementById('line-notes');
const list = document.getElementById('line-note-list');
const empty = document.getElementById('line-notes-empty');
const count = document.getElementById('line-note-count');
const form = document.getElementById('line-note-form');
const formTarget = document.getElementById('line-note-target');
const formText = document.getElementById('line-note-text');

let notes = [];
let pending = null; // { file, startLine, endLine, snippet } while the add-note form is open
let saveTimer = null;
let hooks = { openFile: () => {}, onChange: () => {}, askClaude: () => {}, currentPath: () => null };

export function initNotes(h) {
  hooks = { ...hooks, ...h };

  general.addEventListener('input', () => {
    status.textContent = 'Editing…';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveGeneral, 600);
  });
  general.addEventListener('blur', () => { if (saveTimer) { clearTimeout(saveTimer); saveGeneral(); } });

  tabs.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (btn) showTab(btn.dataset.tab);
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = formText.value.trim();
    if (!text || !pending) return;
    const note = await api.addLineNote({ ...pending, text });
    notes.push(note);
    closeForm();
    render();
    hooks.onChange(notes);
  });
  document.getElementById('line-note-cancel').addEventListener('click', closeForm);
  formText.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) form.requestSubmit();
    if (e.key === 'Escape') closeForm();
  });

  list.addEventListener('click', async (e) => {
    const card = e.target.closest('.line-note');
    if (!card) return;
    const note = notes.find((n) => n.id === card.dataset.id);
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (!note || !action) return;
    if (action === 'go') hooks.openFile(note.file, note.startLine, note.endLine);
    if (action === 'ask') hooks.askClaude(note);
    if (action === 'delete') {
      await api.deleteLineNote(note.id);
      notes = notes.filter((n) => n.id !== note.id);
      render();
      hooks.onChange(notes);
    }
    if (action === 'edit') editInPlace(card, note);
  });
}

async function saveGeneral() {
  saveTimer = null;
  try {
    await api.saveGeneralNotes(general.value);
    status.textContent = 'Saved';
  } catch (err) {
    status.textContent = `Not saved: ${err.message}`;
  }
}

export function setReview(review) {
  general.value = review.generalNotes || '';
  notes = review.lineNotes || [];
  status.textContent = '';
  closeForm();
  render();
}

export function notesFor(path) {
  return notes.filter((n) => n.file === path);
}

export function startLineNote({ file, startLine, endLine, snippet }) {
  expandPanel('notes');
  showTab('lines');
  pending = { file, startLine, endLine, snippet };
  formTarget.textContent = `${file}:${range(pending)}`;
  form.classList.remove('hidden');
  formText.value = '';
  formText.focus();
}

function closeForm() {
  pending = null;
  form.classList.add('hidden');
}

function showTab(tab) {
  for (const b of tabs.querySelectorAll('button')) b.classList.toggle('active', b.dataset.tab === tab);
  general.classList.toggle('hidden', tab !== 'general');
  linePane.classList.toggle('hidden', tab !== 'lines');
}

const range = (n) => (n.endLine > n.startLine ? `${n.startLine}–${n.endLine}` : `${n.startLine}`);

export function render() {
  count.textContent = notes.length ? String(notes.length) : '';
  empty.classList.toggle('hidden', notes.length > 0);
  const current = hooks.currentPath();
  // Notes on the open file first, then the rest grouped by file.
  const sorted = [...notes].sort((a, b) => (
    (b.file === current) - (a.file === current) || a.file.localeCompare(b.file) || a.startLine - b.startLine
  ));
  list.replaceChildren(...sorted.map((n) => {
    const card = document.createElement('div');
    card.className = 'line-note';
    card.dataset.id = n.id;
    const loc = document.createElement('div');
    loc.className = 'loc';
    loc.dataset.action = 'go';
    loc.textContent = `${n.file}:${range(n)}`;
    loc.title = 'Jump to these lines';
    const text = document.createElement('div');
    text.className = 'text';
    text.textContent = n.text;
    const actions = document.createElement('div');
    actions.className = 'actions';
    actions.innerHTML = '<a data-action="go">Go to</a><a data-action="ask">Ask Claude</a><a data-action="edit">Edit</a><a data-action="delete">Delete</a>';
    card.append(loc, text, actions);
    return card;
  }));
}

function editInPlace(card, note) {
  const textEl = card.querySelector('.text');
  const ta = document.createElement('textarea');
  ta.value = note.text;
  ta.rows = 3;
  ta.style.width = '100%';
  textEl.replaceWith(ta);
  ta.focus();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    if (save && ta.value.trim() && ta.value !== note.text) {
      note.text = ta.value.trim();
      await api.updateLineNote(note.id, note.text);
      hooks.onChange(notes);
    }
    render();
  };
  ta.addEventListener('blur', () => finish(true));
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) ta.blur();
    if (e.key === 'Escape') finish(false);
  });
}
