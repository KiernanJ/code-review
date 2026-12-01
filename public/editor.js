// Monaco editor (the editor inside VS Code) in read-only mode, plus a diff view.
let monaco;
let codeEditor;
let diffEditor;
let model = null;
let originalModel = null;
let mode = 'code';
let noteDecorations = [];
const listeners = { selection: [], explainSelection: [], addNote: [] };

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
    window.require(['vs/editor/editor.main'], () => { monaco = window.monaco; resolve(monaco); }, reject);
  });
}

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
const theme = () => (darkQuery.matches ? 'vs-dark' : 'vs');

export function createEditors(codeEl, diffEl) {
  const common = {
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
  monaco.editor.setTheme(theme());
  darkQuery.addEventListener('change', () => monaco.editor.setTheme(theme()));

  codeEditor = monaco.editor.create(codeEl, common);
  diffEditor = monaco.editor.createDiffEditor(diffEl, {
    ...common,
    originalEditable: false,
    renderSideBySide: true,
    useInlineViewWhenSpaceIsLimited: true,
    hideUnchangedRegions: { enabled: true, contextLineCount: 4, minimumLineCount: 6 },
    renderOverviewRuler: true,
  });

  for (const ed of [codeEditor, diffEditor.getModifiedEditor()]) {
    ed.addAction({
      id: 'review.explainSelection',
      label: 'Ask Claude to explain these lines',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyE],
      contextMenuGroupId: 'navigation',
      contextMenuOrder: 0,
      run: () => emit('explainSelection'),
    });
    ed.addAction({
      id: 'review.addNote',
      label: 'Add a note on these lines',
      contextMenuGroupId: 'navigation',
      contextMenuOrder: 1,
      run: () => emit('addNote'),
    });
    ed.onDidChangeCursorSelection(() => emit('selection', getSelection()));
  }
}

export function on(event, fn) { listeners[event].push(fn); }
function emit(event, arg) { for (const fn of listeners[event]) fn(arg); }

function activeEditor() {
  return mode === 'changes' ? diffEditor.getModifiedEditor() : codeEditor;
}

// Load a file. `original` is the older version (or null when there is nothing to compare).
export function showFile({ path, content, original, keepView }) {
  const lang = languageFor(path);
  const uri = monaco.Uri.file('/' + path);
  const sameFile = model && model.uri.toString() === uri.toString();
  const viewState = keepView && sameFile ? activeEditor().saveViewState() : null;

  // Swap in new models first and dispose the old ones only after no editor uses them.
  const oldModel = sameFile ? null : model;
  const oldOriginal = originalModel;
  if (sameFile) {
    if (model.getValue() !== content) model.setValue(content);
  } else {
    model = monaco.editor.createModel(content, lang, uri);
    codeEditor.setModel(model);
  }
  originalModel = monaco.editor.createModel(original ?? '', lang);
  diffEditor.setModel({ original: originalModel, modified: model });
  oldModel?.dispose();
  oldOriginal?.dispose();

  if (viewState) activeEditor().restoreViewState(viewState);
  else codeEditor.setScrollTop(0);
  applyNoteDecorations();
}

export function clear() {
  codeEditor.setModel(null);
  diffEditor.setModel(null);
  model?.dispose();
  originalModel?.dispose();
  model = null;
  originalModel = null;
}

export function setMode(next) {
  const selection = activeEditor().getSelection();
  mode = next;
  if (selection) activeEditor().setSelection(selection);
  applyNoteDecorations();
  emit('selection', getSelection());
}

export function setSideBySide(sideBySide) {
  diffEditor.updateOptions({ renderSideBySide: sideBySide, useInlineViewWhenSpaceIsLimited: sideBySide });
}

export function layout() {
  codeEditor.layout();
  diffEditor.layout();
}

// The current selection, expanded to whole lines. Null when nothing is selected.
export function getSelection() {
  if (!model) return null;
  const sel = activeEditor().getSelection();
  if (!sel || sel.isEmpty()) return null;
  let endLine = sel.endLineNumber;
  if (sel.endColumn === 1 && endLine > sel.startLineNumber) endLine -= 1; // selection ends at start of a line
  const startLine = sel.startLineNumber;
  const lines = [];
  for (let i = startLine; i <= endLine; i++) lines.push(model.getLineContent(i));
  return { startLine, endLine, text: lines.join('\n') };
}

export function currentLineRange() {
  if (!model) return null;
  return getSelection() || (() => {
    const pos = activeEditor().getPosition();
    const line = pos?.lineNumber || 1;
    return { startLine: line, endLine: line, text: model.getLineContent(line) };
  })();
}

export function revealLines(startLine, endLine = startLine) {
  const ed = activeEditor();
  ed.revealLinesInCenter(startLine, endLine);
  ed.setSelection(new monaco.Range(startLine, 1, endLine, model ? model.getLineMaxColumn(Math.min(endLine, model.getLineCount())) : 1));
  ed.focus();
}

let currentNotes = [];
export function setNotes(notes) {
  currentNotes = notes;
  applyNoteDecorations();
}

function applyNoteDecorations() {
  if (!codeEditor) return;
  for (const d of noteDecorations) d.clear();
  noteDecorations = [];
  if (!model) return;
  const max = model.getLineCount();
  const decos = currentNotes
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
  noteDecorations.push(codeEditor.createDecorationsCollection(decos));
  noteDecorations.push(diffEditor.getModifiedEditor().createDecorationsCollection(decos));
}

// Syntax-highlight a code snippet (used for code blocks in Claude's answers).
export function colorize(code, lang) {
  return monaco.editor.colorize(code, lang, { tabSize: 4 });
}
