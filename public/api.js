// Small wrapper around the local server's JSON API.
async function request(method, url, body) {
  const opts = { method, headers: {} };
  if (method !== 'GET') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body ?? {});
  }
  const res = await fetch(url, opts);
  if (!res.ok) {
    let message = res.statusText;
    try { message = (await res.json()).error || message; } catch { /* not JSON */ }
    throw new Error(message);
  }
  return res.headers.get('content-type')?.includes('json') ? res.json() : res.text();
}

const q = (params) => new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '')).toString();

export const api = {
  repo: () => request('GET', '/api/repo'),
  openRepo: (path) => request('POST', '/api/repo', { path }),
  files: (base) => request('GET', `/api/files?${q({ base })}`),
  file: (path, base, status) => request('GET', `/api/file?${q({ path, base, status })}`),
  diff: (path, base, status) => request('GET', `/api/diff?${q({ path, base, status })}`),
  review: () => request('GET', '/api/review'),
  saveGeneralNotes: (text) => request('PUT', '/api/notes/general', { text }),
  addLineNote: (note) => request('POST', '/api/notes/line', note),
  updateLineNote: (id, text) => request('PUT', `/api/notes/line/${id}`, { text }),
  deleteLineNote: (id) => request('DELETE', `/api/notes/line/${id}`),
  setReviewed: (path, reviewed) => request('POST', '/api/reviewed', { path, reviewed }),
  chatHistory: () => request('GET', '/api/chat'),
  resetChat: () => request('POST', '/api/chat/reset'),

  // Streams Claude's answer; calls onEvent for each event. Returns when done.
  async chat({ prompt, display, model, signal, onEvent }) {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, display, model }),
      signal,
    });
    if (!res.ok) {
      let message = res.statusText;
      try { message = (await res.json()).error || message; } catch { /* ignore */ }
      throw new Error(message);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) onEvent(JSON.parse(line));
      }
    }
  },
};
