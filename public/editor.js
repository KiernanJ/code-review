// Editor area: one or more side-by-side panes, each with its own tabs.
// Built on Monaco (the editor inside VS Code), read-only, with a diff ("Changes") view.
let monaco;

const MAX_PANES = 3;

const LANGUAGES = {
  jl: 'julia', py: 'python', pyi: 'python', ipynb: 'python', toml: 'ini', cfg: 'ini', ini: 'ini',
  md: 'markdown', json: 'json', yml: 'yaml', yaml: 'yaml', sh: 'shell', bash: 'shell', zsh: 'shell',
  js: 'javascript', mjs: 'javascript', ts: 'typescript', html: 'html', css: 'css', r: 'r',
  c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', rs: 'rust', go: 'go', sql: 'sql', xml: 'xml', txt: 'plaintext',
};

export function languageFor(path) {
  const name = path.split('/').pop();
  if (name === 'Dockerfile') return 'dockerfile';
  if (name === 'Makefile') return 'plaintext';
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  return LANGUAGES[ext] || 'plaintext';
}

export function loadMonaco() {
  return new Promise((resolve, reject) => {
    window.require.config({ paths: { vs: '/vendor/monaco/vs' } });
    window.require(['vs/editor/editor.main'], () => {
      monaco = window.monaco;
      monaco.editor.setTheme(theme());
      darkQuery.addEventListener('change', () => monaco.editor.setTheme(theme()));
      resolve(monaco);
    }, reject);
  });
}

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
const theme = () => (darkQuery.matches ? 'vs-dark' : 'vs');

const EDITOR_OPTIONS = {
  readOnly: true,
  automaticLayout: true,
  fontSize: 13,
  lineHeight: 20,
  glyphMargin: true,
  scrollBeyondLastLine: false,
  renderLineHighlight: 'all',
  minimap: { enabled: true, renderCharacters: false },
  stickyScroll: { enabled: true },
  bracketPairColorization: { enabled: true },
  // Julia code routinely uses Greek letters (μ, σ); don't flag them as look-alike characters.
  unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: true },
  guides: { bracketPairs: 'active', indentation: true },
};

// Syntax-highlight a code snippet (used for code blocks in Claude's answers).
export function colorize(code, lang) {
  return monaco.editor.colorize(code, lang, { tabSize: 4 });
}

// ---------- Shared text models ----------
// One model per open file, shared by every pane that shows it, so the same file
// can be open on both sides and live reloads update everywhere at once.
const models = new Map(); // path -> { model, original, refs }

function acquireModels(path, file) {
  let entry = models.get(path);
  if (!entry) {
    const lang = languageFor(path);
    entry = {
      model: monaco.editor.createModel(file.content, lang, monaco.Uri.file('/' + path)),
      original: monaco.editor.createModel(file.original?.content ?? '', lang),
      refs: 0,
    };
    models.set(path, entry);
  }
  entry.refs++;
  return entry;
}

function releaseModels(path) {
  const entry = models.get(path);
  if (!entry) return;
  entry.refs--;
  if (entry.refs <= 0) {
    entry.model.dispose();
    entry.original.dispose();
    models.delete(path);
  }
}

function updateModels(path, file) {
  const entry = models.get(path);
  if (!entry) return;
  if (entry.model.getValue() !== file.content) entry.model.setValue(file.content);
  const original = file.original?.content ?? '';
  if (entry.original.getValue() !== original) entry.original.setValue(original);
}

const isViewable = (file) => file && !file.binary && !file.tooLarge;
const defaultView = (status) => (status === 'M' || status === 'D' ? 'changes' : 'code');
const DRAG_TAB = 'application/x-review-tab';
const DRAG_PATH = 'application/x-review-path';

// ---------- Workspace: all panes ----------

export class Workspace {
  // hooks: loadFile(path) -> Promise<file|null>, notesFor(path), onChange(),
  //        onSelection(), onExplainSelection(), onAddNote()
  constructor(container, hooks) {
    this.container = container;
    this.hooks = hooks;
    this.panes = [];
    this.activePane = null;
    this.sideBySide = true;
    this.addPane();
  }

  // ----- Queries -----

  // The file in the focused pane's selected tab.
  active() {
    const tab = this.activePane?.active;
    return tab ? { path: tab.path, view: tab.view, ...tab.file } : null;
  }

  isEmpty() { return this.panes.every((p) => !p.tabs.length); }
  canSplit() { return this.panes.length < MAX_PANES; }
  openPaths() { return new Set(this.panes.flatMap((p) => p.tabs.map((t) => t.path))); }

  getSelection() { return this.activePane?.getSelection() ?? null; }
  currentLineRange() { return this.activePane?.currentLineRange() ?? null; }

  // ----- Opening and arranging -----

  // target: 'active' (default), 'side' (the pane to the right, creating it if needed), or a Pane.
  async open(path, { target = 'active', startLine, endLine } = {}) {
    let pane;
    if (target === 'side') {
      const i = this.panes.indexOf(this.activePane);
      pane = this.panes[i + 1] || (this.canSplit() ? this.addPane(i + 1) : this.panes[i - 1] || this.activePane);
    } else {
      pane = target instanceof Pane ? target : this.activePane;
    }
    let tab = pane.findTab(path);
    if (!tab) {
      const file = await this.hooks.loadFile(path);
      if (!file) return;
      tab = pane.findTab(path) || pane.addTab(path, file);
    }
    this.setActivePane(pane);
    pane.activate(tab);
    if (startLine) setTimeout(() => pane.revealLines(startLine, endLine || startLine), 30);
  }

  // Open the focused file again in a new pane to the right.
  async splitRight() {
    if (!this.canSplit()) return;
    const tab = this.activePane?.active;
    const i = this.panes.indexOf(this.activePane);
    const pane = this.addPane(i + 1);
    this.setActivePane(pane);
    if (tab) {
      const copy = pane.addTab(tab.path, tab.file);
      copy.view = tab.view;
      pane.activate(copy);
    } else {
      this.changed();
    }
  }

  addPane(index = this.panes.length) {
    const pane = new Pane(this);
    this.panes.splice(index, 0, pane);
    this.renderPanes();
    if (!this.activePane) this.activePane = pane;
    return pane;
  }

  removePane(pane) {
    if (this.panes.length === 1) {
      pane.closeAll();
      return;
    }
    const i = this.panes.indexOf(pane);
    pane.closeAll({ keepPane: true });
    pane.dispose();
    this.panes.splice(i, 1);
    if (this.activePane === pane) this.activePane = this.panes[Math.max(0, i - 1)];
    this.renderPanes();
    this.setActivePane(this.activePane);
  }

  // Move a tab between panes (or reorder within one). `beforePath` sets the position.
  moveTab(fromPane, path, toPane, beforePath) {
    const tab = fromPane.findTab(path);
    if (!tab) return;
    if (fromPane === toPane) {
      fromPane.tabs.splice(fromPane.tabs.indexOf(tab), 1);
      const at = beforePath ? fromPane.tabs.findIndex((t) => t.path === beforePath) : -1;
      fromPane.tabs.splice(at < 0 ? fromPane.tabs.length : at, 0, tab);
      fromPane.renderTabs();
      this.changed();
      return;
    }
    let moved = toPane.findTab(path);
    if (!moved) {
      moved = toPane.addTab(path, tab.file, beforePath);
      moved.view = tab.view;
    }
    fromPane.closeTab(tab);
    this.setActivePane(toPane);
    toPane.activate(moved);
  }

  renderPanes() {
    const nodes = [];
    this.panes.forEach((pane, i) => {
      if (i > 0) nodes.push(pane.gutter);
      nodes.push(pane.el);
      pane.renderTabs();
    });
    this.container.replaceChildren(...nodes);
    this.container.classList.toggle('split', this.panes.length > 1);
  }

  setActivePane(pane) {
    this.activePane = pane;
    for (const p of this.panes) p.el.classList.toggle('active-pane', p === pane && this.panes.length > 1);
    this.changed();
  }

  // ----- Updates -----

  setView(view) { this.activePane?.setView(view); }

  setSideBySide(sideBySide) {
    this.sideBySide = sideBySide;
    for (const p of this.panes) {
      p.diffEditor.updateOptions({ renderSideBySide: sideBySide, useInlineViewWhenSpaceIsLimited: sideBySide });
    }
  }

  revealLines(start, end) { this.activePane?.revealLines(start, end); }

  applyNotes() { for (const p of this.panes) p.applyNotes(); }

  // Re-read files from disk (after an edit, or a change in what we compare against).
  // Returns true when the focused file was among them.
  async reload(paths = this.openPaths()) {
    const open = this.openPaths();
    const targets = [...paths].filter((p) => open.has(p));
    const activePath = this.activePane?.active?.path;
    for (const path of targets) {
      const file = await this.hooks.loadFile(path, { quiet: true });
      if (!file) continue;
      const showing = this.panes.filter((p) => p.active?.path === path);
      for (const p of showing) p.saveViewState();
      for (const p of this.panes) {
        const tab = p.findTab(path);
        if (tab) {
          tab.file = file;
          if (tab.view === 'changes' && !file.status) tab.view = 'code';
        }
      }
      updateModels(path, file);
      for (const p of showing) p.show();
      for (const p of this.panes) p.renderTabs();
    }
    this.changed();
    return targets.includes(activePath);
  }

  closeEverything() {
    while (this.panes.length > 1) this.removePane(this.panes[this.panes.length - 1]);
    this.panes[0].closeAll();
  }

  changed() { this.hooks.onChange(); }

  // ----- Remembering open tabs -----

  serialize() {
    return {
      active: this.panes.indexOf(this.activePane),
      panes: this.panes.map((p) => ({
        tabs: p.tabs.map((t) => ({ path: t.path, view: t.view })),
        active: p.active?.path ?? null,
        grow: parseFloat(p.el.style.flexGrow) || 1,
      })),
    };
  }

  async restore(saved, exists) {
    if (!saved?.panes?.length) return;
    for (let i = 0; i < saved.panes.length && i < MAX_PANES; i++) {
      const s = saved.panes[i];
      const pane = i === 0 ? this.panes[0] : this.addPane();
      if (s.grow) pane.el.style.flexGrow = String(s.grow);
      for (const t of s.tabs.filter((tab) => exists(tab.path))) {
        const file = await this.hooks.loadFile(t.path, { quiet: true });
        if (!file) continue;
        const tab = pane.addTab(t.path, file);
        if (t.view === 'code' || file.status) tab.view = t.view;
      }
      const tab = pane.findTab(s.active) || pane.tabs[0];
      if (tab) pane.activate(tab, { silent: true });
    }
    for (const p of [...this.panes]) if (!p.tabs.length && this.panes.length > 1) this.removePane(p);
    this.setActivePane(this.panes[Math.min(Math.max(saved.active, 0), this.panes.length - 1)]);
  }
}

// ---------- Pane: a tab bar plus an editor ----------

class Pane {
  constructor(ws) {
    this.ws = ws;
    this.tabs = [];
    this.active = null;

    this.el = div('pane');
    this.el.style.flex = '1 1 0px';
    this.tabbar = div('tabbar');
    this.tabList = div('tab-list');
    const actions = div('tabbar-actions');
    this.splitBtn = button('⫿', 'Open this file in a new pane to the right (⌘\\)', () => {
      this.ws.setActivePane(this);
      this.ws.splitRight();
    });
    this.closePaneBtn = button('✕', 'Close this pane', () => this.ws.removePane(this));
    actions.append(this.splitBtn, this.closePaneBtn);
    this.tabbar.append(this.tabList, actions);

    this.host = div('pane-host');
    this.codeEl = div('editor');
    this.diffEl = div('editor hidden');
    this.message = div('pane-message hidden');
    this.dropHint = div('drop-hint hidden');
    this.dropHint.textContent = 'Drop to open in a new pane';
    this.host.append(this.codeEl, this.diffEl, this.message, this.dropHint);
    this.el.append(this.tabbar, this.host);
    this.gutter = div('gutter gutter-v pane-gutter');
    makeResizable(this.gutter, () => this.ws.changed());

    this.codeEditor = monaco.editor.create(this.codeEl, EDITOR_OPTIONS);
    this.diffEditor = monaco.editor.createDiffEditor(this.diffEl, {
      ...EDITOR_OPTIONS,
      originalEditable: false,
      renderSideBySide: ws.sideBySide,
      useInlineViewWhenSpaceIsLimited: ws.sideBySide,
      hideUnchangedRegions: { enabled: true, contextLineCount: 4, minimumLineCount: 6 },
      renderOverviewRuler: true,
    });
    const modified = this.diffEditor.getModifiedEditor();
    this.noteDecos = [this.codeEditor.createDecorationsCollection(), modified.createDecorationsCollection()];

    for (const ed of [this.codeEditor, modified]) {
      ed.addAction({
        id: 'review.explainSelection',
        label: 'Ask Claude to explain these lines',
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyE],
        contextMenuGroupId: 'navigation',
        contextMenuOrder: 0,
        run: () => { this.ws.setActivePane(this); this.ws.hooks.onExplainSelection(); },
      });
      ed.addAction({
        id: 'review.addNote',
        label: 'Add a note on these lines',
        contextMenuGroupId: 'navigation',
        contextMenuOrder: 1,
        run: () => { this.ws.setActivePane(this); this.ws.hooks.onAddNote(); },
      });
      ed.addAction({
        id: 'review.splitRight',
        label: 'Open in a new pane to the right',
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Backslash],
        contextMenuGroupId: 'navigation',
        contextMenuOrder: 2,
        run: () => { this.ws.setActivePane(this); this.ws.splitRight(); },
      });
      ed.onDidChangeCursorSelection(() => { if (this.ws.activePane === this) this.ws.hooks.onSelection(); });
    }
    for (const ed of [this.codeEditor, modified, this.diffEditor.getOriginalEditor()]) {
      ed.onDidFocusEditorWidget(() => { if (this.ws.activePane !== this) this.ws.setActivePane(this); });
    }
    this.el.addEventListener('mousedown', () => { if (this.ws.activePane !== this) this.ws.setActivePane(this); }, true);

    this.wireTabs();
    this.wireDrop();
  }

  findTab(path) { return this.tabs.find((t) => t.path === path) || null; }

  // New tabs go right after the selected one (or before `beforePath`).
  addTab(path, file, beforePath) {
    acquireModels(path, file);
    const tab = { path, file, view: defaultView(file.status), viewStates: {} };
    let at = beforePath ? this.tabs.findIndex((t) => t.path === beforePath) : -1;
    if (at < 0) at = this.active ? this.tabs.indexOf(this.active) + 1 : this.tabs.length;
    this.tabs.splice(at, 0, tab);
    return tab;
  }

  activate(tab, { silent = false } = {}) {
    if (this.active && this.active !== tab) this.saveViewState();
    this.active = tab;
    this.show();
    this.renderTabs();
    this.tabList.querySelector('.tab.selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (!silent) this.ws.changed();
  }

  closeTab(tab) {
    const i = this.tabs.indexOf(tab);
    if (i < 0) return;
    if (tab === this.active) this.saveViewState();
    this.tabs.splice(i, 1);
    if (tab === this.active) {
      this.active = this.tabs[Math.min(i, this.tabs.length - 1)] || null;
    }
    this.show(); // detach editors from the closed file before its models can be disposed
    releaseModels(tab.path);
    this.renderTabs();
    if (!this.tabs.length && this.ws.panes.length > 1) this.ws.removePane(this);
    else this.ws.changed();
  }

  closeAll({ keepPane = false } = {}) {
    const paths = this.tabs.map((t) => t.path);
    this.tabs = [];
    this.active = null;
    this.show();
    for (const p of paths) releaseModels(p);
    this.renderTabs();
    if (!keepPane) this.ws.changed();
  }

  currentEditor() {
    return this.active?.view === 'changes' ? this.diffEditor.getModifiedEditor() : this.codeEditor;
  }

  saveViewState() {
    const tab = this.active;
    if (tab && isViewable(tab.file)) tab.viewStates[tab.view] = this.currentEditor().saveViewState();
  }

  setView(view) {
    const tab = this.active;
    if (!tab || (view === 'changes' && !tab.file.status)) return;
    const selection = this.currentEditor().getSelection();
    this.saveViewState();
    tab.view = view;
    this.show();
    if (selection && !tab.viewStates[view]) this.currentEditor().setSelection(selection);
    this.ws.changed();
  }

  // Put the selected tab's file into the editor. Only one of the two editors holds
  // a model at a time, so closing a file never disposes a model that is still shown.
  show() {
    const tab = this.active;
    const viewable = tab && isViewable(tab.file);
    const entry = viewable ? models.get(tab.path) : null;
    const useDiff = Boolean(entry && tab.view === 'changes');

    if (!useDiff && this.diffEditor.getModel()) this.diffEditor.setModel(null);
    if ((useDiff || !entry) && this.codeEditor.getModel()) this.codeEditor.setModel(null);
    if (entry && !useDiff && this.codeEditor.getModel() !== entry.model) this.codeEditor.setModel(entry.model);
    if (useDiff && this.diffEditor.getModel()?.modified !== entry.model) {
      this.diffEditor.setModel({ original: entry.original, modified: entry.model });
    }

    this.codeEl.classList.toggle('hidden', !entry || useDiff);
    this.diffEl.classList.toggle('hidden', !useDiff);
    this.message.classList.toggle('hidden', Boolean(entry));
    if (!entry) {
      this.message.textContent = !tab ? 'Open a file from the list on the right, or drag one here.'
        : tab.file.binary ? `${tab.path} is a binary file and can't be shown.`
          : `${tab.path} is too large to show here (over 2 MB).`;
    }
    if (entry) {
      const state = tab.viewStates[tab.view];
      if (state) this.currentEditor().restoreViewState(state);
      else if (!useDiff) this.codeEditor.setScrollTop(0);
    }
    this.applyNotes();
  }

  applyNotes() {
    const tab = this.active;
    const [codeDecos, diffDecos] = this.noteDecos;
    codeDecos.clear();
    diffDecos.clear();
    const model = tab && models.get(tab.path)?.model;
    if (!model || !isViewable(tab.file)) return;
    const max = model.getLineCount();
    const decos = this.ws.hooks.notesFor(tab.path)
      .filter((n) => n.startLine <= max)
      .map((n) => ({
        range: new monaco.Range(n.startLine, 1, Math.min(n.endLine, max), 1),
        options: {
          isWholeLine: true,
          className: 'note-line',
          glyphMarginClassName: 'note-glyph',
          glyphMarginHoverMessage: { value: `**Your note:** ${n.text}` },
          hoverMessage: { value: `**Your note:** ${n.text}` },
        },
      }));
    (tab.view === 'changes' ? diffDecos : codeDecos).set(decos);
  }

  // The selection in this pane, expanded to whole lines. Null when nothing is selected.
  getSelection() {
    const tab = this.active;
    if (!tab || !isViewable(tab.file)) return null;
    const ed = this.currentEditor();
    const model = ed.getModel();
    const sel = ed.getSelection();
    if (!model || !sel || sel.isEmpty()) return null;
    let endLine = sel.endLineNumber;
    if (sel.endColumn === 1 && endLine > sel.startLineNumber) endLine -= 1;
    const lines = [];
    for (let i = sel.startLineNumber; i <= endLine; i++) lines.push(model.getLineContent(i));
    return { startLine: sel.startLineNumber, endLine, text: lines.join('\n') };
  }

  currentLineRange() {
    const sel = this.getSelection();
    if (sel) return sel;
    const ed = this.currentEditor();
    const model = ed.getModel();
    if (!model) return null;
    const line = ed.getPosition()?.lineNumber || 1;
    return { startLine: line, endLine: line, text: model.getLineContent(line) };
  }

  revealLines(start, end = start) {
    const ed = this.currentEditor();
    const model = ed.getModel();
    if (!model) return;
    const last = Math.min(end, model.getLineCount());
    ed.revealLinesInCenter(start, last);
    ed.setSelection(new monaco.Range(start, 1, last, model.getLineMaxColumn(last)));
    ed.focus();
  }

  // ----- Tab bar -----

  renderTabs() {
    const names = new Map();
    for (const t of this.tabs) {
      const name = t.path.split('/').pop();
      names.set(name, (names.get(name) || 0) + 1);
    }
    this.tabList.replaceChildren(...this.tabs.map((t) => {
      const parts = t.path.split('/');
      const name = parts.pop();
      const el = div(`tab${t === this.active ? ' selected' : ''}`);
      el.draggable = true;
      el.dataset.path = t.path;
      el.title = t.path;
      if (t.file.status) {
        const badge = div(`badge ${t.file.status}`);
        badge.textContent = t.file.status === 'U' ? 'A' : t.file.status;
        el.append(badge);
      }
      const label = document.createElement('span');
      label.className = 'tab-name';
      label.textContent = name;
      el.append(label);
      if (names.get(name) > 1 && parts.length) {
        const dir = document.createElement('span');
        dir.className = 'tab-dir';
        dir.textContent = parts.join('/');
        el.append(dir);
      }
      const close = document.createElement('button');
      close.className = 'tab-close';
      close.title = 'Close';
      close.textContent = '×';
      el.append(close);
      return el;
    }));
    this.splitBtn.disabled = !this.ws.canSplit() || !this.active;
    this.closePaneBtn.classList.toggle('hidden', this.ws.panes.length < 2);
  }

  wireTabs() {
    this.tabList.addEventListener('click', (e) => {
      const el = e.target.closest('.tab');
      const tab = el && this.findTab(el.dataset.path);
      if (!tab) return;
      if (e.target.closest('.tab-close')) this.closeTab(tab);
      else { this.ws.setActivePane(this); this.activate(tab); }
    });
    this.tabList.addEventListener('auxclick', (e) => {
      const el = e.target.closest('.tab');
      if (e.button === 1 && el) { e.preventDefault(); this.closeTab(this.findTab(el.dataset.path)); }
    });
    this.tabList.addEventListener('dragstart', (e) => {
      const el = e.target.closest('.tab');
      if (!el) return;
      e.dataTransfer.setData(DRAG_TAB, JSON.stringify({ pane: this.ws.panes.indexOf(this), path: el.dataset.path }));
      e.dataTransfer.effectAllowed = 'move';
    });
  }

  // Drop a tab or a file from the tree onto this pane; drop on the right edge to split.
  wireDrop() {
    const accepts = (e) => e.dataTransfer.types.includes(DRAG_TAB) || e.dataTransfer.types.includes(DRAG_PATH);
    const wantsSplit = (e) => {
      if (!this.ws.canSplit() || !this.host.contains(e.target)) return false;
      const r = this.host.getBoundingClientRect();
      return e.clientX > r.left + r.width * 0.7;
    };
    const clear = () => {
      this.el.classList.remove('drop-target');
      this.dropHint.classList.add('hidden');
      for (const t of this.tabList.querySelectorAll('.drop-before')) t.classList.remove('drop-before');
    };
    this.el.addEventListener('dragover', (e) => {
      if (!accepts(e)) return;
      e.preventDefault();
      clear();
      if (wantsSplit(e)) {
        this.dropHint.classList.remove('hidden');
      } else {
        this.el.classList.add('drop-target');
        e.target.closest('.tab')?.classList.add('drop-before');
      }
    });
    this.el.addEventListener('dragleave', (e) => { if (!this.el.contains(e.relatedTarget)) clear(); });
    this.el.addEventListener('drop', (e) => {
      if (!accepts(e)) return;
      e.preventDefault();
      const split = wantsSplit(e);
      const beforePath = split ? null : e.target.closest('.tab')?.dataset.path || null;
      clear();
      // Look up the source pane before adding a new one shifts the indexes.
      const tabData = e.dataTransfer.getData(DRAG_TAB);
      const dragged = tabData ? JSON.parse(tabData) : null;
      const from = dragged ? this.ws.panes[dragged.pane] : null;
      if (dragged && (!from || (!split && from === this && !beforePath && from.tabs.length === 1))) return;
      const target = split ? this.ws.addPane(this.ws.panes.indexOf(this) + 1) : this;
      if (dragged) this.ws.moveTab(from, dragged.path, target, beforePath);
      else this.ws.open(e.dataTransfer.getData(DRAG_PATH), { target });
    });
  }

  dispose() {
    this.codeEditor.dispose();
    this.diffEditor.dispose();
  }
}

function div(className) {
  const el = document.createElement('div');
  el.className = className;
  return el;
}

function button(text, title, onClick) {
  const b = document.createElement('button');
  b.className = 'icon-btn';
  b.textContent = text;
  b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

// Drag the gutter on a pane's left edge to resize it against its left neighbour.
function makeResizable(gutter, onEnd) {
  gutter.addEventListener('pointerdown', (e) => {
    const right = gutter.nextElementSibling;
    const left = gutter.previousElementSibling;
    if (!left || !right) return;
    e.preventDefault();
    gutter.setPointerCapture(e.pointerId);
    gutter.classList.add('dragging');
    const panes = [...gutter.parentElement.querySelectorAll(':scope > .pane')];
    for (const p of panes) p.style.flexGrow = String(p.getBoundingClientRect().width);
    const total = left.getBoundingClientRect().width + right.getBoundingClientRect().width;
    const leftStart = left.getBoundingClientRect().left;
    const move = (ev) => {
      const w = Math.min(Math.max(ev.clientX - leftStart, 200), total - 200);
      left.style.flexGrow = String(w);
      right.style.flexGrow = String(total - w);
    };
    const up = () => {
      gutter.classList.remove('dragging');
      gutter.removeEventListener('pointermove', move);
      gutter.removeEventListener('pointerup', up);
      onEnd();
    };
    gutter.addEventListener('pointermove', move);
    gutter.addEventListener('pointerup', up);
  });
}
