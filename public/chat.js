// Claude chat panel: streams answers from the local Claude Code CLI.
import { api } from './api.js';
import { colorize } from './editor.js';

const messagesEl = document.getElementById('messages');
const form = document.getElementById('chat-form');
const input = document.getElementById('chat-input');
const sendBtn = document.getElementById('chat-send');
const modelSelect = document.getElementById('model-select');

let busy = false;
let controller = null;
let hooks = { resolvePath: () => null, openFile: () => {}, buildContext: () => null };

export function initChat(h) {
  hooks = { ...hooks, ...h };
  try { modelSelect.value = localStorage.getItem('code-review.model') || ''; } catch { /* ignore */ }
  modelSelect.addEventListener('change', () => {
    try { localStorage.setItem('code-review.model', modelSelect.value); } catch { /* ignore */ }
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) { controller?.abort(); return; }
    const question = input.value.trim();
    if (!question) return;
    input.value = '';
    autosize();
    const ctx = hooks.buildContext();
    send({
      prompt: ctx ? `${question}\n\n${ctx.prompt}` : question,
      display: question,
      contextLabel: ctx?.label,
    });
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  input.addEventListener('input', autosize);

  messagesEl.addEventListener('click', (e) => {
    const link = e.target.closest('a.code-link');
    if (!link) return;
    e.preventDefault();
    hooks.openFile(link.dataset.path, Number(link.dataset.line), Number(link.dataset.end || link.dataset.line));
  });
}

function autosize() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
}

export function focusInput() { input.focus(); }

export async function loadHistory() {
  messagesEl.replaceChildren(hint());
  try {
    const chat = await api.chatHistory();
    for (const m of chat.messages) {
      if (m.role === 'user') addUser(m.text);
      else renderAssistant(addAssistant().body, m.text, true);
    }
    scrollToBottom(true);
  } catch { /* no repo yet */ }
}

export async function newChat() {
  if (busy) controller?.abort();
  await api.resetChat();
  messagesEl.replaceChildren(hint());
}

// Send a prompt to Claude. `display` is what appears in your chat bubble;
// `prompt` can carry extra context (code, diffs) that would clutter the bubble.
export async function send({ prompt, display, contextLabel }) {
  if (busy) return;
  messagesEl.querySelector('.chat-hint')?.remove();
  addUser(display, contextLabel);
  const { wrap, tools, body } = addAssistant();
  const thinking = document.createElement('div');
  thinking.className = 'thinking';
  thinking.textContent = 'Thinking';
  body.append(thinking);
  scrollToBottom(true);

  setBusy(true);
  controller = new AbortController();
  let text = '';
  let frame = 0;
  const flush = () => {
    frame = 0;
    const stick = nearBottom();
    renderAssistant(body, text, false);
    if (stick) scrollToBottom();
  };

  try {
    await api.chat({
      prompt,
      display: contextLabel ? `${display}\n[${contextLabel}]` : display,
      model: modelSelect.value || undefined,
      signal: controller.signal,
      onEvent: (ev) => {
        if (ev.type === 'text') {
          text += ev.text;
          if (!frame) frame = requestAnimationFrame(flush);
        } else if (ev.type === 'tool') {
          const line = document.createElement('div');
          line.className = 'tool-line';
          line.textContent = `${verb(ev.name)} ${ev.detail || ''}`;
          tools.append(line);
          if (nearBottom()) scrollToBottom();
        } else if (ev.type === 'error') {
          const err = document.createElement('div');
          err.className = 'msg error';
          err.textContent = ev.message;
          wrap.append(err);
        }
      },
    });
  } catch (err) {
    if (err.name !== 'AbortError') {
      const e = document.createElement('div');
      e.className = 'msg error';
      e.textContent = err.message;
      wrap.append(e);
    }
  } finally {
    if (frame) cancelAnimationFrame(frame);
    if (text) renderAssistant(body, text, true);
    else body.replaceChildren();
    if (controller?.signal.aborted) {
      const s = document.createElement('div');
      s.className = 'tool-line';
      s.textContent = 'Stopped';
      wrap.append(s);
    }
    setBusy(false);
    controller = null;
    if (nearBottom(200)) scrollToBottom();
  }
}

function verb(tool) {
  return { Read: 'Reading', Grep: 'Searching for', Glob: 'Looking for files' }[tool] || tool;
}

function setBusy(b) {
  busy = b;
  sendBtn.textContent = b ? 'Stop' : 'Send';
}

function hint() {
  const h = document.createElement('div');
  h.className = 'chat-hint muted';
  h.innerHTML = 'Ask anything about the code. Claude can read files in this repository but can\'t change them.<br><br>Try selecting lines in the editor and pressing <b>Explain selection</b>, or <b>Tour all changes</b> for an overview.';
  return h;
}

function addUser(text, contextLabel) {
  const m = document.createElement('div');
  m.className = 'msg user';
  // History stores the context label on a final "[...]" line; show it as a caption.
  const match = !contextLabel && text.match(/\n\[(.+)\]$/);
  m.textContent = match ? text.slice(0, match.index) : text;
  const label = contextLabel || (match && match[1]);
  if (label) {
    const c = document.createElement('span');
    c.className = 'ctx';
    c.textContent = `📎 ${label}`;
    m.append(c);
  }
  messagesEl.append(m);
}

function addAssistant() {
  const wrap = document.createElement('div');
  wrap.className = 'msg-wrap';
  const tools = document.createElement('div');
  const body = document.createElement('div');
  body.className = 'msg assistant';
  wrap.append(tools, body);
  messagesEl.append(wrap);
  return { wrap, tools, body };
}

function renderAssistant(el, text, final) {
  el.innerHTML = window.DOMPurify.sanitize(window.marked.parse(text, { gfm: true, breaks: false }));
  linkifyCodeRefs(el);
  if (final) highlightCodeBlocks(el);
}

// Turn "src/model.jl:42" (or "model.jl:42-50") into links that jump to that line.
const REF = /((?:[\w.@+-]+\/)*[\w.@+-]+\.[A-Za-z]{1,6}):(\d+)(?:\s?[-–]\s?(\d+))?/g;

function linkifyCodeRefs(el) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement.closest('pre, a') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue;
    REF.lastIndex = 0;
    if (!REF.test(text)) continue;
    REF.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let m;
    while ((m = REF.exec(text))) {
      const path = hooks.resolvePath(m[1]);
      if (!path) continue;
      frag.append(text.slice(last, m.index));
      const a = document.createElement('a');
      a.className = 'code-link';
      a.href = '#';
      a.dataset.path = path;
      a.dataset.line = m[2];
      if (m[3]) a.dataset.end = m[3];
      a.textContent = m[0];
      a.title = `Open ${path} at line ${m[2]}`;
      frag.append(a);
      last = m.index + m[0].length;
    }
    if (last === 0) continue;
    frag.append(text.slice(last));
    node.replaceWith(frag);
  }
}

const LANG_ALIASES = { jl: 'julia', py: 'python', sh: 'shell', bash: 'shell', js: 'javascript', ts: 'typescript', yml: 'yaml', toml: 'ini' };

async function highlightCodeBlocks(el) {
  for (const code of el.querySelectorAll('pre > code')) {
    const cls = [...code.classList].find((c) => c.startsWith('language-'));
    let lang = cls ? cls.slice(9).toLowerCase() : '';
    lang = LANG_ALIASES[lang] || lang;
    if (!lang) continue;
    try {
      const html = await colorize(code.textContent, lang);
      code.innerHTML = window.DOMPurify.sanitize(html);
    } catch { /* unknown language: leave plain */ }
  }
}

function nearBottom(px = 80) {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < px;
}
function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}
