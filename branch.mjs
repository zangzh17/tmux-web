// Side branches: the Read view's Ask panel. A question about the conversation (often with a piece of it selected) goes to a
// second agent that branched off the session's conversation, so the main one is never interrupted or steered:
//   * Claude from Claude: `claude -p --resume <main> --fork-session` (the whole conversation, from Claude's prompt cache);
//     anything else (agy has no fork, or the other agent): a new conversation that is handed the main one as Markdown.
//   * One agent process per branch, kept running between questions (`--input-format stream-json`, one JSON line per question,
//     answers streamed back as JSON lines), with high permissions (--dangerously-skip-permissions) and a system prompt that
//     says it is a branch: it answers questions and does side work, it does not take over the main conversation.
//   * The branch is kept while the main conversation stays where it was when the branch started. Once the main conversation
//     has moved on (any new item, another conversation, /clear), the next question deletes the old branch completely (the
//     agent's own record of it too) and starts a new one from where the main one is now.
//   * An idle process is ended after `idleMs`; the next question starts it again on the same branch (`--resume`).
//   * A change of model, effort or style restarts the process on the same branch (the style is part of the system prompt).
// What the panel shows is kept here, not read back from the agents' records: { k: 'q' | 'a' | 'tool' | 'note' | 'done', ... }.
// Each change bumps the branch's `rev` and stamps the entry with it, so a page asks only for what changed since its last look.
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Answer styles (the panel's selector), put into the system prompt. Chinese: that is what the owner reads and writes.
export const STYLES = {
  chat: { label: '对话', prompt: '对话式：只用 2–3 句话，像聊天一样自然、口语化；不用标题、不用列表，除非用户要求。' },
  concise: { label: '简洁', prompt: '简洁：先一句话给出结论，再补充最关键的一两点；可以用很短的列表；不铺垫、不重复问题。' },
  detailed: { label: '直观详细', prompt: '直观且详细：先用一句话点明本质，再用类比、具体例子，以及在有帮助时用 mermaid 图或公式把原理讲透；结构清晰，用小标题分段。' },
  teach: { label: '教学级', prompt: '教学级别的详细：假设读者第一次接触这个主题。从背景和需要的前置概念讲起，一步步推导，配例子、mermaid 图和公式；最后总结要点，并给一个检验理解的小问题。' },
};
const ACTIONS = { ask: '', meaning: '这段是什么意思？', why: '为什么？' };
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const CLAUDE_MODELS = [['opus', 'Opus 5.5'], ['sonnet', 'Sonnet 5.5'], ['haiku', 'Haiku 5.5'], ['claude-fable-5-2', 'Fable 5.2']];
const GEMINI_FALLBACK = [['gemini-4-neon-high', 'Gemini 4 Neon (High)'], ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'], ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'],
  ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'], ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)']];
const MODEL = /^[A-Za-z0-9._-]{1,64}$/;
const TEXT_MAX = 8000;
const QUOTE_MAX = 6000;
const LOG_MAX = 400;

const clip = (s, lines, chars) => {
  let t = String(s ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '');
  const rows = t.split('\n');
  if (rows.length > lines) t = `${rows.slice(0, lines).join('\n')}\n… (${rows.length - lines} more lines)`;
  return t.length > chars ? `${t.slice(0, chars)} …` : t;
};
const TOOL_KEYS = ['command', 'CommandLine', 'file_path', 'AbsolutePath', 'path', 'pattern', 'Query', 'query', 'url', 'Url', 'description', 'prompt', 'TargetFile'];
const toolText = (input) => {
  if (!isObject(input)) return clip(input ?? '', 6, 400);
  const key = TOOL_KEYS.find((k) => typeof input[k] === 'string' && input[k]);
  return clip(key ? input[key] : JSON.stringify(input), 6, 400);
};
const resultText = (content) => (typeof content === 'string' ? content : !Array.isArray(content) ? ''
  : content.map((b) => (typeof b === 'string' ? b : b?.type === 'text' ? b.text ?? '' : `[${b?.type || '?'}]`)).join('\n'));

// The executable: a bare name is looked up on PATH and in the usual per-user places (a systemd user service's PATH has no ~/.local/bin).
function findBin(name) {
  if (name.includes('/')) return name;
  const home = os.homedir();
  for (const dir of [...(process.env.PATH || '').split(':'), path.join(home, '.local', 'bin'), path.join(home, 'bin'), path.join(home, '.claude', 'local'), '/usr/local/bin']) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ }
  }
  return name;
}
// The agent's environment: the service's own, without what belongs to it (Access settings, its tmux, a Claude it runs under),
// and with the usual per-user bin folders first.
function agentEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(?:TMUX|TMUX_PANE|CLAUDECODE|CLAUDE_CODE_|CLAUDE_PID|CLAUDE_EFFORT|CF_ACCESS_|ALLOWED_EMAILS|TMUX_WEB_)/.test(k)) continue;
    env[k] = v;
  }
  const home = os.homedir();
  const extra = [path.join(home, '.local', 'bin'), path.join(home, 'bin')].filter((d) => !(env.PATH || '').split(':').includes(d));
  env.PATH = [...extra, env.PATH || '/usr/bin:/bin'].join(':');
  return env;
}

function rolePrompt(b, style) {
  const lines = [
    '你现在是一个「分支会话」：从用户在 tmux-web 里正在进行的一段主对话分出来的副会话，在一个侧栏里回答用户对主对话内容的提问。',
    '- 主对话仍由另一个 agent 实例在继续。你不是它：不要接手、继续或重做主对话里的任务，也不要把自己当成主线。',
    '- 你的职责：解释和回答用户的问题（常附带一段从主对话里选中的原文）；在用户明确要求时，也可以做不影响主分支的副操作，比如查资料、读代码和文件、运行只读命令、在临时目录（/tmp 或 scratchpad）里做小实验。',
    '- 不要修改主分支正在处理的文件，不要提交、推送、部署或重启任何服务，除非用户在这里明确要求。',
    '- 侧栏会渲染 Markdown、LaTeX 公式（$…$、$$…$$）和 ```mermaid 代码块（画成图）；需要时就用。提到本机文件时写出完整路径，侧栏会把它变成可打开的链接。',
    '- 用用户提问的语言回答（通常是中文）。',
    '- 用户也会在侧栏里看本机的文件（Markdown、代码等）时提问：问题里会写出文件的完整路径，需要时直接读那个文件。',
  ];
  if (b.handoff) lines.push(`- 主对话的记录（Markdown，较新的部分）在 ${b.handoff}。需要上下文时读它；文件大时先 grep 或只读末尾。`);
  lines.push('', `回答风格：${STYLES[style]?.prompt || STYLES.concise.prompt}`);
  return lines.join('\n');
}
// The question as the agent gets it. The quote is from the main conversation, from the file being read (asked from the viewer),
// or from one of the branch's own answers; a file being read and not quoted is named before the question.
function questionText(input) {
  const ask = input.action === 'ask' ? input.text : [ACTIONS[input.action], input.text].filter(Boolean).join('\n');
  const fromFile = !!input.quote && !!input.file && input.from === 'file';
  const head = input.file && !fromFile ? `（我正在看文件 ${input.file}）\n\n` : '';
  if (!input.quote) return head + ask;
  const where = fromFile ? `文件 ${input.file} 中的这段内容` : input.from === 'answer' ? '你前面回答中的这段内容' : '主对话中的这段内容';
  return `${head}关于${where}：\n${input.quote.split('\n').map((l) => `> ${l}`).join('\n')}\n\n${ask}`;
}
// the file the question is about (asked from the file viewer): an absolute path, one line
const fileOf = (v) => (typeof v === 'string' && v.length <= 1024 && /^\/[^\0-\x1f\x7f]*$/.test(v) ? v : '');

export function createBranches(opts) {
  const {
    stateFile, claudeBin = 'claude', agyBin = 'agy', handoffDir, claudeHome = path.join(os.homedir(), '.claude'),
    idleMs = 10 * 60_000, turnMs = 20 * 60_000, main, handoff, alive, log = (m) => console.log(`[tmux-web] ${m}`),
  } = opts;
  const claudeProjects = opts.claudeProjects || path.join(claudeHome, 'projects');
  const branches = new Map(); // key -> branch
  const procs = new Map(); // key -> running agent process state
  const locks = new Map();

  // ---- state on disk: the panel's entries and what is needed to delete a branch later (its conversation id), mode 600
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    for (const b of Array.isArray(saved?.branches) ? saved.branches : []) {
      if (!isObject(b) || typeof b.key !== 'string') continue;
      b.running = false;
      for (const e of b.log || []) if (e.k === 'a' && e.live) delete e.live;
      branches.set(b.key, b);
    }
  } catch { /* none yet */ }
  let saveTimer = null;
  let dirty = false;
  const saveNow = () => {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!dirty) return;
    dirty = false;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
      const temp = `${stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ branches: [...branches.values()] }), { mode: 0o600 });
      fs.renameSync(temp, stateFile);
    } catch (e) { log(`branch: could not save ${stateFile}: ${e.message}`); }
  };
  const saveSoon = () => { dirty = true; if (!saveTimer) saveTimer = setTimeout(saveNow, 800); };
  const saveAt = () => { dirty = true; saveNow(); };

  const keyOf = (id, instance) => `${id}#${instance}`;
  const fresh = (id, instance) => ({ key: keyOf(id, instance), id, instance, gen: Date.now(), rev: 0, log: [], agent: null, conv: null, base: null, cwd: null,
    handoff: null, running: false, used: Date.now() });
  const push = (b, entry) => {
    entry.v = ++b.rev;
    entry.ts ??= Date.now();
    b.log.push(entry);
    if (b.log.length > LOG_MAX) { b.log.splice(0, b.log.length - LOG_MAX + 100); b.gen++; } // the page reads it all again
    return entry;
  };
  const touch = (b, entry) => { entry.v = ++b.rev; };
  const note = (b, text, extra = {}) => push(b, { k: 'note', text, ...extra });

  function view(b, gen, rev) {
    const p = procs.get(b.key);
    const all = gen !== b.gen;
    const entries = [];
    b.log.forEach((e, i) => { if (all || e.v > rev) entries.push([i, e]); });
    return { gen: b.gen, rev: b.rev, total: b.log.length, all, entries, running: b.running, alive: !!p, agent: b.agent, conv: b.conv,
      base: b.base && { agent: b.base.agent, stamp: b.base.stamp, total: b.base.total }, settings: p?.settings || b.settings || null, handoff: !!b.handoff };
  }

  function serialized(key, task) {
    const run = (locks.get(key) || Promise.resolve()).then(task);
    const tail = run.catch(() => {});
    locks.set(key, tail);
    tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
    return run;
  }

  // ---- the agent process
  function stopProc(b, why = 'quiet') {
    const p = procs.get(b.key);
    if (!p) return Promise.resolve();
    p.ending = why;
    clearTimeout(p.idle);
    clearTimeout(p.turn);
    return new Promise((resolve) => {
      p.child.once('exit', () => resolve());
      try { p.child.stdin.end(); } catch { /* closed */ }
      try { p.child.kill('SIGTERM'); } catch { /* gone */ }
      setTimeout(() => { try { p.child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 3000).unref();
    });
  }
  function armIdle(b) {
    const p = procs.get(b.key);
    if (!p) return;
    clearTimeout(p.idle);
    p.idle = setTimeout(() => { if (!b.running) void stopProc(b, 'idle'); }, idleMs);
    p.idle.unref?.();
  }
  function finishTurn(b, { ms = null, cost = null, error = null, stopped = false } = {}) {
    const p = procs.get(b.key);
    if (p) { clearTimeout(p.turn); if (p.live) { delete p.live.live; touch(b, p.live); p.live = null; } }
    if (!b.running) return;
    b.running = false;
    b.used = Date.now();
    push(b, { k: 'done', ms, cost, error: error ? clip(error, 6, 600) : null, stopped });
    armIdle(b);
    saveSoon();
  }

  function spawnProc(b, m, settings) {
    const claude = b.agent === 'claude';
    const args = [];
    let model = settings.model;
    if (!model && claude && m.agent === 'claude' && /^claude-/.test(m.model || '')) model = m.model; // "same as main": the main one's model keeps its prompt cache
    if (claude) {
      args.push('-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--dangerously-skip-permissions');
      if (b.conv) args.push('--resume', b.conv);
      else if (m.agent === 'claude' && UUID.test(m.conversation || '')) args.push('--resume', m.conversation, '--fork-session');
      if (model) args.push('--model', model);
      if (settings.effort) args.push('--effort', settings.effort);
      args.push('--append-system-prompt', rolePrompt(b, settings.style));
    } else {
      args.push('--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions');
      if (b.conv) args.push('--conversation', b.conv);
      if (model) args.push('--model', model);
      if (settings.effort) args.push('--effort', settings.effort);
      args.push('--print=');
    }
    const child = spawn(findBin(claude ? claudeBin : agyBin), args, { cwd: b.cwd, env: agentEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const p = { child, settings: { ...settings }, buf: '', live: null, tools: new Map(), steps: new Map(), stderr: '', cost: 0, started: Date.now(), sentRole: !!b.conv };
    procs.set(b.key, p);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      p.buf += d;
      let nl;
      while ((nl = p.buf.indexOf('\n')) >= 0) {
        const line = p.buf.slice(0, nl);
        p.buf = p.buf.slice(nl + 1);
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        try { (claude ? onClaude : onAgy)(b, p, ev); } catch (e) { log(`branch: event not understood: ${e.message}`); }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { p.stderr = (p.stderr + d).slice(-4000); });
    child.stdin.on('error', () => {}); // a write after it ended: the exit below says what happened
    child.on('error', (e) => { p.stderr += `\n${e.message}`; });
    child.on('exit', (code, signal) => {
      if (procs.get(b.key) === p) procs.delete(b.key);
      clearTimeout(p.idle);
      clearTimeout(p.turn);
      if (b.running) {
        const why = p.ending === 'stop' ? null : `${b.agent === 'claude' ? 'Claude' : 'agy'} ended (${signal || `exit ${code}`})${p.stderr.trim() ? `: ${p.stderr.trim().split('\n').slice(-4).join('\n')}` : ''}`;
        finishTurn(b, { error: why, stopped: p.ending === 'stop' });
      }
    });
    return p;
  }

  // Claude's stream-json: system/init (the session id: a fork's new one), stream_event deltas (the answer as it is written),
  // assistant (one finished content block), user (tool results), result (the turn is over). Subagents' events are left out.
  function onClaude(b, p, ev) {
    if (ev.parent_tool_use_id) return;
    if (ev.type === 'system' && ev.subtype === 'init') {
      if (UUID.test(ev.session_id || '') && b.conv !== ev.session_id) { b.conv = ev.session_id; saveAt(); }
      return;
    }
    if (ev.type === 'stream_event') {
      const e = ev.event || {};
      if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text) {
        p.live ||= push(b, { k: 'a', text: '', live: true });
        p.live.text += e.delta.text;
        touch(b, p.live);
      }
      return;
    }
    if (ev.type === 'assistant') {
      for (const block of Array.isArray(ev.message?.content) ? ev.message.content : []) {
        if (block?.type === 'text') {
          if (p.live) { p.live.text = block.text; delete p.live.live; touch(b, p.live); p.live = null; } else if (block.text?.trim()) push(b, { k: 'a', text: block.text });
        } else if (block?.type === 'tool_use') {
          if (p.live) { delete p.live.live; touch(b, p.live); p.live = null; }
          p.tools.set(block.id, push(b, { k: 'tool', name: String(block.name || 'Tool'), text: toolText(block.input) }));
        }
      }
      return;
    }
    if (ev.type === 'user') {
      const content = ev.message?.content;
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type === 'tool_result') {
          const entry = p.tools.get(block.tool_use_id);
          if (entry) { entry.out = clip(resultText(block.content), 40, 4000); entry.error = block.is_error === true; touch(b, entry); }
        }
      }
      return;
    }
    if (ev.type === 'result') {
      const total = Number(ev.total_cost_usd) || 0;
      const cost = total >= p.cost ? total - p.cost : total; // cumulative over the process
      p.cost = total;
      const stopped = p.stopping === true;
      p.stopping = false;
      finishTurn(b, { ms: ev.duration_ms ?? null, cost: Math.round(cost * 10000) / 10000, stopped,
        error: stopped ? null : ev.is_error || (ev.subtype && ev.subtype !== 'success') ? String(ev.result || ev.errors?.join?.('\n') || ev.subtype || 'error') : null });
    }
  }
  // agy's stream-json: init (the conversation id), step_update per step (user_input, agent_response with text_delta, tool with
  // tool_info {name, parameters, output}), result {status, response, error}.
  function onAgy(b, p, ev) {
    if (ev.event === 'init') {
      const id = ev.conversation_id;
      if (UUID.test(id || '') && b.conv !== id) { b.conv = id; saveAt(); }
      return;
    }
    if (ev.event === 'step_update') {
      const s = ev.step_update || {};
      if (UUID.test(s.conversation_id || '') && !b.conv) { b.conv = s.conversation_id; saveAt(); }
      const done = s.state && s.state !== 'ACTIVE' && s.state !== 'PENDING';
      if (s.step_type === 'agent_response') {
        let entry = p.steps.get(s.step_index);
        if (!entry) { if (!s.text_delta && done) return; entry = push(b, { k: 'a', text: '', live: true }); p.steps.set(s.step_index, entry); p.live = entry; }
        if (s.text_delta) entry.text += s.text_delta;
        if (done) { entry.text = entry.text.replace(/\s+$/, ''); delete entry.live; if (p.live === entry) p.live = null; }
        touch(b, entry);
      } else if (s.step_type === 'tool') {
        let entry = p.steps.get(s.step_index);
        if (!entry) { entry = push(b, { k: 'tool', name: String(s.tool_name || s.tool_info?.name || 'tool'), text: toolText(s.tool_info?.parameters) }); p.steps.set(s.step_index, entry); }
        if (s.tool_info?.output != null) entry.out = clip(s.tool_info.output, 40, 4000);
        if (/ERROR|FAIL|CANCEL/i.test(s.state || '')) entry.error = true;
        touch(b, entry);
      }
      return;
    }
    if (ev.event === 'result') {
      const r = ev.result || {};
      const stopped = p.stopping === true;
      p.stopping = false;
      finishTurn(b, { ms: r.duration_seconds != null ? Math.round(r.duration_seconds * 1000) : null, stopped, error: stopped || r.status === 'SUCCESS' ? null : String(r.error || r.status || 'error') });
    }
  }

  // ---- deleting a branch: the process, and every trace the agent keeps of that conversation (never the main one's)
  async function deleteConversation(agent, conv, keep) {
    if (!UUID.test(conv || '') || conv === keep) return;
    if (agent === 'claude') {
      const dirs = [];
      try { for (const d of await fs.promises.readdir(claudeProjects)) dirs.push(path.join(claudeProjects, d)); } catch { /* none */ }
      for (const dir of dirs) {
        await fs.promises.rm(path.join(dir, `${conv}.jsonl`), { force: true }).catch(() => {});
        await fs.promises.rm(path.join(dir, conv), { recursive: true, force: true }).catch(() => {});
      }
      for (const sub of ['file-history', 'session-env']) await fs.promises.rm(path.join(claudeHome, sub, conv), { recursive: true, force: true }).catch(() => {});
    } else {
      await new Promise((resolve) => execFile(findBin(agyBin), ['conversations', 'clean', '-y', conv], { env: agentEnv(), timeout: 30_000 }, (error) => {
        if (error) log(`branch: agy conversations clean ${conv}: ${error.message.split('\n')[0]}`);
        resolve();
      }));
    }
  }
  async function discard(b, why = null) {
    await stopProc(b);
    const { agent, conv, handoff: file } = b;
    const keep = b.base?.conversation;
    Object.assign(b, { conv: null, base: null, agent: null, handoff: null, running: false, log: [], gen: b.gen + 1, rev: b.rev + 1 });
    if (why) note(b, why);
    saveAt();
    if (conv) await deleteConversation(agent, conv, keep);
    if (file) await fs.promises.rm(file, { force: true }).catch(() => {});
  }

  // ---- what the routes call
  function get(id, instance, gen, rev) {
    const b = branches.get(keyOf(id, instance));
    if (!b) return { status: 200, body: { gen: 0, rev: 0, total: 0, all: true, entries: [], running: false, alive: false, agent: null, conv: null, base: null, settings: null } };
    return { status: 200, body: view(b, gen, rev) };
  }

  function ask(id, instance, input) {
    const key = keyOf(id, instance);
    return serialized(key, async () => {
      const action = Object.hasOwn(ACTIONS, input.action) ? input.action : 'ask';
      const text = typeof input.text === 'string' ? input.text.replace(/\r\n?/g, '\n').trim() : '';
      const quote = typeof input.quote === 'string' ? input.quote.replace(/\r\n?/g, '\n').trim().slice(0, QUOTE_MAX) : '';
      const file = fileOf(input.file);
      const from = ['main', 'file', 'answer'].includes(input.from) ? input.from : file ? 'file' : 'main';
      if (text.length > TEXT_MAX) return { status: 400, body: { error: 'the question is too long' } };
      if (action === 'ask' && !text) return { status: 400, body: { error: 'nothing asked' } };
      const style = Object.hasOwn(STYLES, input.style) ? input.style : 'concise';
      const effort = EFFORTS.includes(input.effort) ? input.effort : '';
      const model = typeof input.model === 'string' && MODEL.test(input.model) ? input.model : '';
      if (input.agent != null && !['claude', 'gemini', 'main'].includes(input.agent)) return { status: 400, body: { error: 'unknown agent' } };

      const m = await main(id, instance);
      if (m.status) return m;
      const agent = input.agent === 'claude' || input.agent === 'gemini' ? input.agent : m.agent === 'codex' ? 'claude' : m.agent;
      let b = branches.get(key);
      if (!b) { b = fresh(id, instance); branches.set(key, b); }
      if (b.running) return { status: 409, body: { error: 'the branch is still answering: wait, or Stop it' } };
      // the main conversation moved on (or is another one now), or another agent is wanted: the old branch goes, completely
      if (b.base && (b.base.stamp !== m.stamp || b.base.conversation !== m.conversation || b.agent !== agent)) {
        const why = b.agent !== agent ? `换成 ${agent === 'claude' ? 'Claude' : 'agy'}：旧分支已删除，新分支从主对话当前位置开始`
          : '主对话已更新：旧分支已删除，新分支从主对话当前位置开始';
        await discard(b, why);
      }
      if (!b.base) {
        Object.assign(b, { agent, base: { agent: m.agent, conversation: m.conversation, stamp: m.stamp, total: m.total }, cwd: m.cwd && fs.existsSync(m.cwd) ? m.cwd : os.homedir() });
        if (agent !== 'claude' || m.agent !== 'claude') { // no fork possible: the main conversation goes along as a file
          try {
            fs.mkdirSync(handoffDir, { recursive: true, mode: 0o700 });
            const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
            const file = path.join(handoffDir, `${stamp}-${String(m.name || 'session').replace(/[^\w.-]+/g, '_').slice(0, 40)}-branch.md`);
            fs.writeFileSync(file, await handoff(m), { mode: 0o600 });
            b.handoff = file;
          } catch (e) { log(`branch: hand-off not written: ${e.message}`); }
        }
        note(b, b.agent === 'claude' && m.agent === 'claude'
          ? `新分支：从主对话（${m.total} 条）分出的 Claude 副会话`
          : `新分支：${b.agent === 'claude' ? 'Claude' : 'agy'} 副会话，主对话以 Markdown 交给它（${m.total} 条）`, { fork: true });
      }
      const settings = { model, effort, style };
      let p = procs.get(key);
      if (p && (p.settings.model !== model || p.settings.effort !== effort || p.settings.style !== style)) { await stopProc(b); p = null; }
      const resumed = !p && !!b.conv;
      if (!p) {
        try { p = spawnProc(b, m, settings); } catch (e) {
          note(b, `Could not start ${agent === 'claude' ? 'Claude' : 'agy'}: ${e.message}`, { error: true });
          return { status: 500, body: { error: e.message } };
        }
        if (resumed && b.log.some((e) => e.k === 'q')) note(b, '副会话已重新启动（同一分支）', { quiet: true });
      }
      b.settings = settings;
      let message = questionText({ action, text, quote, file, from });
      if (b.agent !== 'claude') { // agy has no system prompt of its own: the first message says what a branch is, later ones the style
        message = !p.sentRole && !b.conv ? `[分支说明]\n${rolePrompt(b, style)}\n[/分支说明]\n\n${message}` : `[回答风格：${STYLES[style].prompt}]\n\n${message}`;
        p.sentRole = true;
      }
      const line = b.agent === 'claude' ? { type: 'user', message: { role: 'user', content: message } } : { event: 'user', message: { role: 'user', content: message } };
      push(b, { k: 'q', text, quote, ...(file ? { file } : {}), ...(quote && from !== 'main' ? { from } : {}), action, style, model: model || (b.agent === 'claude' && m.agent === 'claude' ? m.model || '' : ''), effort, agent: b.agent });
      b.running = true;
      b.used = Date.now();
      clearTimeout(p.idle);
      clearTimeout(p.turn);
      p.turn = setTimeout(() => { if (b.running) void stop(id, instance, 'timeout'); }, turnMs);
      p.turn.unref?.();
      p.child.stdin.write(`${JSON.stringify(line)}\n`);
      saveSoon();
      return { status: 200, body: view(b, b.gen, Infinity) };
    });
  }

  // Stop the answer being written: Claude takes an interrupt and stays up; agy is ended (the next question resumes the branch).
  async function stop(id, instance, why = 'stop') {
    const b = branches.get(keyOf(id, instance));
    if (!b?.running) return { status: 200, body: { ok: true } };
    const p = procs.get(b.key);
    if (!p) { finishTurn(b, { stopped: true }); return { status: 200, body: { ok: true } }; }
    p.stopping = true;
    if (why === 'timeout') note(b, `超过 ${Math.round(turnMs / 60000)} 分钟，已停止`);
    if (b.agent === 'claude') {
      try { p.child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: `stop-${Date.now()}`, request: { subtype: 'interrupt' } })}\n`); } catch { /* gone */ }
      setTimeout(() => { if (b.running && procs.get(b.key) === p) void stopProc(b, 'stop'); }, 5000).unref();
    } else await stopProc(b, 'stop');
    return { status: 200, body: { ok: true } };
  }

  function drop(id, instance) {
    const key = keyOf(id, instance);
    return serialized(key, async () => {
      const b = branches.get(key);
      if (b) await discard(b, null);
      return { status: 200, body: b ? view(b, -1, 0) : { gen: 0, rev: 0, total: 0, all: true, entries: [] } };
    });
  }

  // Branches of sessions that are gone, or untouched for three days, are deleted (every ten minutes).
  async function sweep() {
    for (const b of [...branches.values()]) {
      if (b.running) continue;
      const gone = !(await alive(b.id, b.instance).catch(() => true));
      if (!gone && Date.now() - (b.used || 0) < 3 * 86400_000) continue;
      await serialized(b.key, async () => { await discard(b, null); branches.delete(b.key); dirty = true; });
    }
    saveNow();
  }
  const sweeper = setInterval(() => { void sweep(); }, 10 * 60_000);
  sweeper.unref();

  // The choices the panel offers. agy's models come from `agy models` (kept for six hours).
  let geminiModels = { at: 0, list: GEMINI_FALLBACK, loading: null };
  async function options() {
    if (Date.now() - geminiModels.at > 6 * 3600_000 && !geminiModels.loading) {
      geminiModels.loading = new Promise((resolve) => execFile(findBin(agyBin), ['models'], { env: agentEnv(), timeout: 25_000 }, (error, stdout) => {
        const list = String(stdout || '').split('\n').map((l) => l.split('\t')).filter((f) => f.length >= 2 && MODEL.test(f[0].trim()) && /^gemini-/.test(f[0].trim()))
          .map((f) => [f[0].trim(), f[1].trim()]);
        geminiModels = { at: Date.now(), list: list.length ? list : GEMINI_FALLBACK, loading: null };
        if (error && !list.length) geminiModels.at = Date.now() - 5.5 * 3600_000; // try again in half an hour
        resolve();
      }));
    }
    if (geminiModels.loading && geminiModels.at === 0) await Promise.race([geminiModels.loading, new Promise((r) => setTimeout(r, 8000))]);
    return {
      status: 200,
      body: {
        claude: CLAUDE_MODELS.map(([id, label]) => ({ id, label })),
        gemini: geminiModels.list.map(([id, label]) => ({ id, label })),
        efforts: EFFORTS,
        styles: Object.entries(STYLES).map(([id, s]) => ({ id, label: s.label })),
        idleMinutes: Math.round(idleMs / 60000),
      },
    };
  }

  function close() {
    clearInterval(sweeper);
    saveNow();
    for (const b of branches.values()) void stopProc(b);
  }

  return { get, ask, stop, drop, options, sweep, close, _branches: branches, _procs: procs };
}
