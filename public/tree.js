// File tree on the right: shows changed files, review status, and lets you open files.
const el = document.getElementById('tree');
const openDirs = new Set();
const closedDirs = new Set();
let onOpen = () => {};

export function onOpenFile(fn) { onOpen = fn; }

// state: { files, changes, reviewed, filter, query, currentPath }
export function renderTree(state) {
  const query = state.query.trim().toLowerCase();
  let paths = state.filter === 'changed' ? Object.keys(state.changes) : state.files;
  if (query) paths = paths.filter((p) => p.toLowerCase().includes(query));
  paths = [...paths].sort();

  el.replaceChildren();
  if (!paths.length) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = query ? 'No files match.'
      : state.filter === 'changed' ? 'No changes compared with the selected version.' : 'No files.';
    el.append(empty);
    return;
  }

  const root = buildTree(paths);
  // In the "Changed" view or while searching, show everything expanded.
  const expandAll = state.filter === 'changed' || Boolean(query);
  const autoOpen = new Set();
  for (const p of [...Object.keys(state.changes), state.currentPath].filter(Boolean)) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) autoOpen.add(parts.slice(0, i).join('/'));
  }

  const frag = document.createDocumentFragment();
  const visit = (node, depth) => {
    for (const child of sortedChildren(node)) {
      if (child.isDir) {
        const open = expandAll || (!closedDirs.has(child.path) && (openDirs.has(child.path) || autoOpen.has(child.path)));
        frag.append(dirRow(child, depth, open, state));
        if (open) visit(child, depth + 1);
      } else {
        frag.append(fileRow(child, depth, state));
      }
    }
  };
  visit(root, 0);
  el.append(frag);
  el.querySelector('.tree-row.selected')?.scrollIntoView({ block: 'nearest' });

  el.onclick = (e) => {
    const row = e.target.closest('.tree-row');
    if (!row) return;
    if (row.dataset.dir) {
      const p = row.dataset.dir;
      const isOpen = row.dataset.open === '1';
      if (isOpen) { closedDirs.add(p); openDirs.delete(p); } else { openDirs.add(p); closedDirs.delete(p); }
      renderTree(state);
    } else {
      onOpen(row.dataset.path, { toSide: e.metaKey || e.ctrlKey });
    }
  };
  // Files can be dragged onto an editor pane (or its right edge, to split).
  el.ondragstart = (e) => {
    const row = e.target.closest('.tree-row.file');
    if (!row) return;
    e.dataTransfer.setData('application/x-review-path', row.dataset.path);
    e.dataTransfer.effectAllowed = 'copy';
  };
}

function buildTree(paths) {
  const root = { children: new Map(), path: '', isDir: true };
  for (const p of paths) {
    const parts = p.split('/');
    let node = root;
    parts.forEach((part, i) => {
      const isLast = i === parts.length - 1;
      const childPath = parts.slice(0, i + 1).join('/');
      if (!node.children.has(part)) {
        node.children.set(part, { name: part, path: childPath, isDir: !isLast, children: new Map() });
      }
      node = node.children.get(part);
    });
  }
  compress(root);
  return root;
}

// Merge chains of single-folder directories ("src/pkg/utils") into one row.
function compress(node) {
  for (const child of node.children.values()) {
    if (!child.isDir) continue;
    while (child.children.size === 1) {
      const only = [...child.children.values()][0];
      if (!only.isDir) break;
      child.name = `${child.name}/${only.name}`;
      child.path = only.path;
      child.children = only.children;
    }
    compress(child);
  }
}

function sortedChildren(node) {
  return [...node.children.values()].sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)));
}

function containsChange(node, changes) {
  if (!node.isDir) return Boolean(changes[node.path]);
  for (const c of node.children.values()) if (containsChange(c, changes)) return true;
  return false;
}

function dirRow(node, depth, open, state) {
  const row = document.createElement('div');
  row.className = 'tree-row dir';
  row.style.setProperty('--depth', depth);
  row.dataset.dir = node.path;
  row.dataset.open = open ? '1' : '0';
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-expanded', String(open));
  row.innerHTML = `<span class="twisty">${open ? '▾' : '▸'}</span><span class="name"></span>`;
  row.querySelector('.name').textContent = node.name;
  if (!open && containsChange(node, state.changes)) {
    const dot = document.createElement('span');
    dot.className = 'badge dot';
    dot.title = 'Contains changed files';
    row.append(dot);
  }
  return row;
}

const STATUS_TEXT = { A: 'Added', U: 'New (not yet committed)', M: 'Modified', D: 'Deleted' };

function fileRow(node, depth, state) {
  const status = state.changes[node.path];
  const review = state.reviewed[node.path];
  const row = document.createElement('div');
  row.className = 'tree-row file';
  if (status === 'D') row.classList.add('deleted');
  if (node.path === state.currentPath) row.classList.add('selected');
  row.style.setProperty('--depth', depth);
  row.dataset.path = node.path;
  row.draggable = true;
  row.setAttribute('role', 'treeitem');
  row.title = `${node.path}${status ? ` — ${STATUS_TEXT[status]}` : ''}\n⌘-click to open beside the current file`;

  row.append(span('twisty', ''));
  if (status) {
    const badge = span(`badge ${status}`, status === 'U' ? 'A' : status);
    badge.title = STATUS_TEXT[status];
    row.append(badge);
  }
  row.append(span('name', node.name));
  const st = span('state', '');
  if (review && review.stale) {
    st.classList.add('stale');
    st.textContent = '●';
    st.title = 'Changed since you marked it reviewed';
  } else if (review) {
    st.classList.add('done');
    st.textContent = '✓';
    st.title = 'Reviewed';
  }
  row.append(st);
  return row;
}

function span(className, text) {
  const s = document.createElement('span');
  s.className = className;
  s.textContent = text;
  return s;
}
