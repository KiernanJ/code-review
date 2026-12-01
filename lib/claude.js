// Bridge to the local Claude Code CLI. Uses the user's existing Claude Code login,
// runs headless (-p), and only gives Claude read-only tools.
import { spawn } from 'node:child_process';

const READ_ONLY_TOOLS = 'Read,Grep,Glob';

const SYSTEM_PROMPT = `You are embedded in a code review app. The user is reviewing code that was written by an AI coding agent. They work mainly in Julia and Python and find agent-generated code hard to read, so your job is to make it understandable and to help them judge whether it is correct.

How to answer:
- Lead with a one or two sentence plain-English summary of what the code does and why it exists.
- Then walk through it in order, in short steps. Name the file and line numbers as path:line (for example src/model.jl:42) so the app can turn them into clickable links.
- Explain any idiom a non-expert might not know the first time it appears: in Julia, multiple dispatch, type parameters and where clauses, broadcasting dots, macros such as @views or @inbounds, splatting, do-blocks, mutating ! functions; in Python, decorators, comprehensions, generators, context managers, type hints, dataclasses, async.
- Point out anything that looks wrong, risky, untested, inconsistent with the rest of the codebase, or more complicated than it needs to be. Say how confident you are.
- Prefer short paragraphs and bullet points. Avoid long code dumps; quote only the few lines you are discussing.

You can read files in the repository with Read, Grep and Glob to understand context. You cannot modify anything, and must not suggest that you have.`;

export function askClaude({ root, prompt, sessionId, model, onEvent }) {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--tools', READ_ONLY_TOOLS,
    '--allowedTools', READ_ONLY_TOOLS,
    '--permission-mode', 'dontAsk',
    '--strict-mcp-config',
    '--append-system-prompt', SYSTEM_PROMPT,
  ];
  if (sessionId) args.push('--resume', sessionId);
  if (model) args.push('--model', model);

  const child = spawn(process.env.CLAUDE_BIN || 'claude', args, { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end(prompt);

  let buffer = '';
  let stderr = '';
  let fullText = '';
  let finished = false;

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      handle(msg);
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  function handle(msg) {
    if (msg.type === 'system' && msg.subtype === 'init') {
      onEvent({ type: 'session', sessionId: msg.session_id });
    } else if (msg.type === 'stream_event' && !msg.parent_tool_use_id) {
      const ev = msg.event;
      if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        fullText += ev.delta.text;
        onEvent({ type: 'text', text: ev.delta.text });
      } else if (ev?.type === 'message_start' && fullText && !fullText.endsWith('\n\n')) {
        // A new assistant message after a tool call: keep paragraphs separate.
        fullText += '\n\n';
        onEvent({ type: 'text', text: '\n\n' });
      }
    } else if (msg.type === 'assistant' && !msg.parent_tool_use_id) {
      for (const block of msg.message?.content ?? []) {
        if (block.type === 'tool_use') onEvent({ type: 'tool', name: block.name, detail: describeTool(block, root) });
      }
    } else if (msg.type === 'result') {
      finished = true;
      if (msg.is_error) onEvent({ type: 'error', message: msg.result || msg.subtype || 'Claude returned an error' });
      onEvent({ type: 'done', text: fullText, sessionId: msg.session_id });
    }
  }

  child.on('error', (err) => {
    finished = true;
    const hint = err.code === 'ENOENT' ? ' (is the `claude` command installed and on your PATH?)' : '';
    onEvent({ type: 'error', message: `Could not start Claude Code: ${err.message}${hint}` });
    onEvent({ type: 'done', text: fullText });
  });

  child.on('close', (code, signal) => {
    if (finished) return;
    if (signal) {
      onEvent({ type: 'done', text: fullText, stopped: true });
      return;
    }
    const detail = stderr.trim().split('\n').slice(-5).join('\n');
    onEvent({ type: 'error', message: `Claude Code exited with code ${code}${detail ? `:\n${detail}` : ''}` });
    onEvent({ type: 'done', text: fullText });
  });

  return { stop: () => { if (!finished) child.kill('SIGTERM'); } };
}

function describeTool(block, root) {
  const input = block.input || {};
  const rel = (p) => (p && p.startsWith(root + '/') ? p.slice(root.length + 1) : p);
  if (block.name === 'Read') return rel(input.file_path);
  if (block.name === 'Grep') return `"${input.pattern}"${input.path ? ` in ${rel(input.path)}` : ''}`;
  if (block.name === 'Glob') return input.pattern;
  return '';
}
