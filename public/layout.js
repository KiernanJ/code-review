// Resizable split panes and collapsible panels; sizes are remembered between visits.
const STORE_KEY = 'code-review.layout';

function loadLayout() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { return {}; }
}
function saveLayout(data) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(data)); } catch { /* storage unavailable */ }
}

export function initLayout(onResize) {
  const saved = loadLayout();
  const right = document.getElementById('right');
  const panels = [...right.querySelectorAll('.panel')];
  const defaults = { files: 1, chat: 1.7, notes: 0.9 };

  if (saved.rightWidth) right.style.setProperty('--right-width', `${saved.rightWidth}px`);
  for (const p of panels) {
    const key = p.dataset.panel;
    p.style.flex = `${saved.grow?.[key] ?? defaults[key]} 1 0px`;
    if (saved.collapsed?.[key]) p.classList.add('collapsed');
  }

  const persist = () => {
    const grow = {};
    const collapsed = {};
    for (const p of panels) {
      grow[p.dataset.panel] = parseFloat(p.style.flexGrow) || 1;
      collapsed[p.dataset.panel] = p.classList.contains('collapsed');
    }
    saveLayout({ rightWidth: right.getBoundingClientRect().width, grow, collapsed });
  };

  // Vertical split between the editor and the right column.
  const mainGutter = document.querySelector('.gutter-v');
  drag(mainGutter, (e) => {
    const width = Math.min(Math.max(window.innerWidth - e.clientX, 300), window.innerWidth * 0.75);
    right.style.setProperty('--right-width', `${width}px`);
    onResize();
  }, persist);

  // Horizontal splits between the right-hand panels.
  for (const gutter of right.querySelectorAll('.gutter-h')) {
    const above = gutter.previousElementSibling;
    const below = gutter.nextElementSibling;
    let start;
    drag(gutter, (e) => {
      if (!start) return;
      const total = start.above + start.below;
      const top = above.getBoundingClientRect().top;
      const newAbove = Math.min(Math.max(e.clientY - top, 60), total - 60);
      above.style.flexGrow = String(newAbove);
      below.style.flexGrow = String(total - newAbove);
      onResize();
    }, persist, () => {
      above.classList.remove('collapsed');
      below.classList.remove('collapsed');
      // Express every panel's size in pixels so the drag maps 1:1 to the mouse.
      for (const p of panels) p.style.flexGrow = String(p.getBoundingClientRect().height);
      start = { above: above.getBoundingClientRect().height, below: below.getBoundingClientRect().height };
    });
  }

  for (const p of panels) {
    p.querySelector('.panel-head').addEventListener('click', (e) => {
      if (e.target.closest('button:not(.collapse), select, input, label')) return;
      p.classList.toggle('collapsed');
      persist();
      onResize();
    });
  }
}

export function expandPanel(key) {
  const p = document.querySelector(`.panel[data-panel="${key}"]`);
  if (p?.classList.contains('collapsed')) p.classList.remove('collapsed');
}

function drag(handle, onMove, onEnd, onStart) {
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
    document.body.style.userSelect = 'none';
    onStart?.();
    const move = (ev) => onMove(ev);
    const up = () => {
      handle.classList.remove('dragging');
      document.body.style.userSelect = '';
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      onEnd();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
}
