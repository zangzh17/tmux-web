import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startApi, sessionPath, delay } from './helpers.mjs';

// Side branches (branch.mjs) with a stand-in for `claude -p --input-format stream-json --output-format stream-json`: it logs its
// arguments and every message it gets, answers each with a few stream-json events (a delta, the finished text block, the
// result), writes its conversation file where Claude would, takes an interrupt while a "SLOW" answer is running, and quits on EOF.
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const args = process.argv.slice(2);
const log = (o) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + '\\n');
log({ args, cwd: process.cwd(), tmux: process.env.TMUX || null, web: Object.keys(process.env).filter((k) => k.startsWith('TMUX_WEB_') || k.startsWith('CF_ACCESS')) });
const at = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
let id = at('--resume');
if (!id || args.includes('--fork-session')) id = crypto.randomUUID();
const file = path.join(process.env.FAKE_PROJECT, id + '.jsonl');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let buf = '', cost = 0, slow = null;
process.stdin.on('data', (d) => { buf += d; let nl; while ((nl = buf.indexOf('\\n')) >= 0) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); handle(JSON.parse(line)); } });
process.stdin.on('end', () => process.exit(0));
function handle(m) {
  if (m.type === 'control_request') {
    if (slow) { clearTimeout(slow); slow = null; out({ type: 'assistant', message: { content: [{ type: 'text', text: 'part of it' }] } }); out({ type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: cost }); }
    return;
  }
  if (m.type !== 'user') return;
  const text = m.message.content;
  fs.appendFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\\n');
  log({ turn: text });
  out({ type: 'system', subtype: 'init', session_id: id });
  if (text.includes('SLOW')) { out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'part' } } }); slow = setTimeout(() => {}, 60000); return; }
  if (text.includes('TOOL')) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls -la' } }] } });
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'file1\\nfile2' }] } });
  }
  const answer = 'ANSWER to: ' + text.split('\\n').pop();
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: answer.slice(0, 6) } } });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: answer }] } });
  cost += 0.0125;
  out({ type: 'result', subtype: 'success', total_cost_usd: cost, duration_ms: 42 });
}
`;

test('branch: forks the pane conversation, streams answers, stays while the main one stays, starts over once it moves on', async () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'tmux-web-branch-'));
  const projects = path.join(dir, 'claude', 'projects');
  const sessions = path.join(dir, 'claude', 'sessions');
  const cwd = path.join(dir, 'work');
  const projectDir = path.join(projects, cwd.replace(/[^A-Za-z0-9]/g, '-'));
  for (const d of [sessions, cwd, projectDir]) fs.mkdirSync(d, { recursive: true });
  const fake = path.join(dir, 'fakeclaude');
  fs.writeFileSync(fake, FAKE, { mode: 0o755 });
  const logFile = path.join(dir, 'fake.log');
  fs.writeFileSync(logFile, '');
  const main = '33333333-3333-4333-8333-333333333333';
  const mainFile = path.join(projectDir, `${main}.jsonl`);
  const rec = (o) => `${JSON.stringify({ timestamp: new Date().toISOString(), ...o })}\n`;
  fs.writeFileSync(mainFile, rec({ type: 'user', message: { role: 'user', content: 'What is a monad?' } })
    + rec({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'A monoid in the category of endofunctors.' }], usage: { input_tokens: 10, output_tokens: 5 } } }));
  const api = await startApi({ TMUX_WEB_CLAUDE_COMMAND: '^sleep$', TMUX_WEB_CLAUDE_PROJECTS: projects, TMUX_WEB_CLAUDE_SESSIONS: sessions, TMUX_WEB_CLAUDE_BIN: fake,
    TMUX_WEB_BRANCH_IDLE: '3', FAKE_LOG: logFile, FAKE_PROJECT: projectDir });
  const lines = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  try {
    const id = api.start('main', '-c', cwd, 'sleep 600');
    const [panePid, pane, name] = api.tmux('display-message', '-p', '-t', id, '#{pane_pid} #{pane_id} #{session_name}').split(' ');
    fs.writeFileSync(path.join(sessions, `${panePid}.json`), JSON.stringify({ pid: +panePid, sessionId: main, cwd, startedAt: Date.now(), tmux: `${name}:@0.${pane}` }));
    const { instance } = (await api.request('GET', '/api/sessions')).body.sessions.find((s) => s.id === id);
    const path_ = sessionPath(id, 'branch');
    let gen = 0, rev = 0, entries = [];
    const look = async () => {
      const r = await api.request('GET', `${path_}?instance=${encodeURIComponent(instance)}&gen=${gen}&rev=${rev}`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      if (r.body.all) entries = [];
      for (const [i, e] of r.body.entries) entries[i] = e;
      ({ gen, rev } = r.body);
      return r.body;
    };
    const settle = async () => { for (let i = 0; i < 100; i++) { const b = await look(); if (!b.running) return b; await delay(50); } throw new Error('the branch never finished'); };
    const ask = (body) => api.request('POST', path_, {}, { instance, ...body });

    // nothing yet
    assert.deepEqual((await look()).entries, []);
    assert.equal((await api.request('GET', `${path_}?instance=1:2`)).status, 200);
    assert.equal((await api.request('GET', path_)).status, 400, 'GET needs the instance');
    assert.equal((await ask({ action: 'ask', text: '' })).status, 400, 'nothing asked');
    assert.equal((await api.request('POST', path_, {}, { instance: '9:9', action: 'why' })).status, 404, 'a stale instance');
    assert.equal((await ask({ action: 'why', agent: 'robot' })).status, 400);

    // 什么意思 with a quote: a fork of the main conversation, with its model, the branch prompt and the style
    let r = await ask({ action: 'meaning', quote: 'endofunctors', style: 'chat', effort: 'low' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    let b = await settle();
    const start = lines()[0];
    assert.deepEqual(start.args.slice(0, 8), ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--dangerously-skip-permissions']);
    assert.ok(start.args.join(' ').includes(`--resume ${main} --fork-session --model claude-opus-5-5 --effort low --append-system-prompt`), start.args.join(' '));
    const prompt = start.args.at(-1);
    assert.match(prompt, /分支会话/);
    assert.match(prompt, /2–3 句话/, 'the chosen style is in the system prompt');
    assert.equal(start.cwd, cwd);
    assert.equal(start.tmux, null, 'not in the service\'s tmux');
    assert.deepEqual(start.web, [], 'none of the service\'s own settings');
    assert.equal(lines()[1].turn, '关于主对话中的这段内容：\n> endofunctors\n\n这段是什么意思？');
    assert.deepEqual(entries.map((e) => e.k), ['note', 'q', 'a', 'done']);
    assert.ok(entries[0].fork);
    assert.deepEqual([entries[1].action, entries[1].quote, entries[1].style], ['meaning', 'endofunctors', 'chat']);
    assert.equal(entries[2].text, 'ANSWER to: 这段是什么意思？');
    assert.ok(!entries[2].live);
    assert.deepEqual([entries[3].ms, entries[3].cost, entries[3].error], [42, 0.0125, null]);
    assert.equal(b.base.stamp, `${main}:2`, 'named as the transcript route names the main conversation');
    const transcript = (await api.request('GET', sessionPath(id, 'transcript'))).body;
    assert.equal(b.base.stamp, `${transcript.file}:${transcript.total}`);
    const branchId = b.conv;
    assert.match(branchId, /^[0-9a-f-]{36}$/);
    assert.notEqual(branchId, main);
    assert.ok(fs.existsSync(path.join(projectDir, `${branchId}.jsonl`)));
    assert.equal(b.alive, true);

    // the next question goes to the same process (no new start), and only what changed comes back
    const before = rev;
    r = await ask({ action: 'ask', text: 'And with a TOOL?', style: 'chat', effort: 'low' });
    assert.equal(r.status, 200);
    b = await settle();
    assert.equal(lines().filter((l) => l.args).length, 1, 'one process for both questions');
    assert.ok(b.entries.every(([, e]) => e.v > before));
    const tool = entries.find((e) => e.k === 'tool');
    assert.deepEqual([tool.name, tool.text, tool.out], ['Bash', 'ls -la', 'file1\nfile2']);
    assert.equal(entries.at(-1).cost, 0.0125, 'the cost of this turn, not of the process so far');

    // asked from the file viewer: the question names the file (an absolute path on one line; anything else is dropped)
    const lastTurn = () => lines().filter((l) => l.turn).at(-1).turn;
    const lastQ = () => entries.filter((e) => e.k === 'q').at(-1);
    r = await ask({ action: 'why', quote: 'x = 2', file: '/home/u/notes/plan.md', style: 'chat', effort: 'low' });
    assert.equal(r.status, 200);
    await settle();
    assert.equal(lastTurn(), '关于文件 /home/u/notes/plan.md 中的这段内容：\n> x = 2\n\n为什么？');
    assert.equal(lastQ().file, '/home/u/notes/plan.md');
    r = await ask({ action: 'ask', text: 'Summarize it', file: '/home/u/notes/plan.md', style: 'chat', effort: 'low' });
    await settle();
    assert.equal(lastTurn(), '（我正在看文件 /home/u/notes/plan.md）\n\nSummarize it');
    // a quote from the conversation, or from an answer in the panel, while a file is open: the file is only named
    r = await ask({ action: 'why', quote: 'monoid', from: 'main', file: '/home/u/notes/plan.md', style: 'chat', effort: 'low' });
    await settle();
    assert.equal(lastTurn(), '（我正在看文件 /home/u/notes/plan.md）\n\n关于主对话中的这段内容：\n> monoid\n\n为什么？');
    assert.equal(lastQ().from, undefined);
    r = await ask({ action: 'meaning', quote: 'cache write', from: 'answer', style: 'chat', effort: 'low' });
    await settle();
    assert.equal(lastTurn(), '关于你前面回答中的这段内容：\n> cache write\n\n这段是什么意思？');
    assert.equal(lastQ().from, 'answer');
    r = await ask({ action: 'why', quote: 'x', from: 'file', style: 'chat', effort: 'low' });
    await settle();
    assert.equal(lastTurn(), '关于主对话中的这段内容：\n> x\n\n为什么？', 'from a file, but no file named: as before');
    for (const file of ['notes/plan.md', '/x\ny.md', 42]) {
      r = await ask({ action: 'ask', text: 'Plain', file, style: 'chat', effort: 'low' });
      assert.equal(r.status, 200);
      await settle();
      assert.equal(lastTurn(), 'Plain');
      assert.ok(!('file' in lastQ()));
    }
    assert.equal(lines().filter((l) => l.args).length, 1, 'still the same process');

    // another style: the same branch, restarted with --resume (no fork) and the new style
    r = await ask({ action: 'why', style: 'teach', effort: 'low' });
    b = await settle();
    let starts = lines().filter((l) => l.args);
    assert.equal(starts.length, 2);
    assert.ok(starts[1].args.join(' ').includes(`--resume ${branchId} --model claude-opus-5-5`), starts[1].args.join(' '));
    assert.ok(!starts[1].args.includes('--fork-session'));
    assert.match(starts[1].args.at(-1), /教学级别/);
    assert.equal(b.conv, branchId);
    assert.ok(entries.some((e) => e.k === 'note' && e.quiet), 'says it started again');

    // Stop: an interrupt, the turn ends as stopped, the process stays
    r = await ask({ action: 'ask', text: 'SLOW please', style: 'teach', effort: 'low' });
    await delay(150);
    assert.equal((await look()).running, true);
    assert.equal((await ask({ action: 'why', style: 'teach', effort: 'low' })).status, 409, 'one question at a time');
    assert.equal((await api.request('POST', sessionPath(id, 'branch/stop'), {}, { instance })).status, 200);
    b = await settle();
    assert.deepEqual([entries.at(-1).k, entries.at(-1).stopped, entries.at(-1).error], ['done', true, null]);
    assert.equal(b.alive, true);

    // the main conversation moves on: the next question deletes the old branch (its file too) and forks a new one
    fs.appendFileSync(mainFile, rec({ type: 'user', message: { role: 'user', content: 'Thanks' } }));
    r = await ask({ action: 'ask', text: 'Still there?', style: 'teach', effort: 'low' });
    b = await settle();
    assert.equal(r.status, 200);
    assert.ok(!fs.existsSync(path.join(projectDir, `${branchId}.jsonl`)), 'the old branch is gone');
    assert.ok(fs.existsSync(mainFile), 'never the main conversation');
    assert.equal(entries[0].k, 'note');
    assert.match(entries[0].text, /主对话已更新/);
    assert.deepEqual(entries.map((e) => e.k), ['note', 'note', 'q', 'a', 'done']);
    starts = lines().filter((l) => l.args);
    assert.ok(starts.at(-1).args.join(' ').includes(`--resume ${main} --fork-session`));
    assert.equal(b.base.stamp, `${main}:3`);
    const second = b.conv;
    assert.notEqual(second, branchId);

    // idle: the process ends after TMUX_WEB_BRANCH_IDLE; the next question resumes the same branch
    await delay(3500);
    assert.equal((await look()).alive, false);
    r = await ask({ action: 'ask', text: 'Awake?', style: 'teach', effort: 'low' });
    b = await settle();
    assert.equal(b.conv, second);
    assert.ok(lines().filter((l) => l.args).at(-1).args.join(' ').includes(`--resume ${second} --model`));

    // New branch: deleted now
    r = await api.request('DELETE', path_, {}, { instance });
    assert.equal(r.status, 200);
    assert.ok(!fs.existsSync(path.join(projectDir, `${second}.jsonl`)));
    b = await look();
    assert.deepEqual([b.entries.length, b.conv, b.base], [0, null, null]);

    // saved: a restart of the API finds the branch's entries (and could delete its conversation later)
    r = await ask({ action: 'ask', text: 'Kept?', style: 'teach', effort: 'low' });
    b = await settle();
    await delay(1000);
    const saved = JSON.parse(fs.readFileSync(path.join(api.dir, 'branches.json'), 'utf8'));
    assert.equal(saved.branches[0].conv, b.conv);
    assert.equal(fs.statSync(path.join(api.dir, 'branches.json')).mode & 0o777, 0o600);
  } finally {
    await api.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('branch: the options, and who may ask', async () => {
  const api = await startApi();
  try {
    const r = await api.request('GET', '/api/branch/options');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.styles.map((s) => s.id), ['chat', 'concise', 'detailed', 'teach']);
    assert.ok(r.body.claude.some((m) => m.id === 'opus'));
    assert.ok(r.body.gemini.length > 0, 'a built-in list when agy cannot be asked');
    assert.deepEqual(r.body.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
    const id = api.start('plain', 'cat');
    const { instance } = (await api.request('GET', '/api/sessions')).body.sessions.find((s) => s.id === id);
    const asked = await api.request('POST', sessionPath(id, 'branch'), {}, { instance, action: 'why' });
    assert.equal(asked.status, 409, 'no agent in this session');
    assert.equal((await api.request('POST', sessionPath(id, 'branch'), { origin: 'https://evil.example' }, { instance, action: 'why' })).status, 403);
    assert.equal((await api.request('PUT', sessionPath(id, 'branch'), {}, { instance })).status, 405);
    // prefs: the panel's settings are kept per person; model ids may be longer than the other values
    const p = await api.request('PUT', '/api/prefs', {}, { prefs: { 'branch.geminiModel': 'gemini-4-hydrogen-xhigh', 'branch.style': 'teach' } });
    assert.equal(p.status, 200);
    assert.equal(p.body.prefs['branch.geminiModel'], 'gemini-4-hydrogen-xhigh');
    assert.equal((await api.request('PUT', '/api/prefs', {}, { prefs: { 'phone.fs': 'x'.repeat(17) } })).status, 400);
  } finally { await api.stop(); }
});

test('files/check: which mentioned paths are files here (relative to the session folder), and what kind', async () => {
  const api = await startApi();
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'tmux-web-check-'));
  try {
    fs.mkdirSync(path.join(dir, 'docs'));
    fs.writeFileSync(path.join(dir, 'docs', 'notes.md'), '# hi');
    fs.writeFileSync(path.join(dir, 'report.docx'), 'PK');
    fs.writeFileSync(path.join(dir, 'clip.mp4'), '');
    fs.writeFileSync(path.join(dir, 'blob'), Buffer.from([0, 1, 2]));
    const id = api.start('files', '-c', dir, 'cat');
    const r = await api.request('POST', '/api/files/check', {}, { from: id, paths: ['docs/notes.md:3', 'report.docx', `${dir}/clip.mp4`, `file://${dir}/blob`, 'docs', 'missing.md', 'docs/notes.md#L2'] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const f = r.body.files;
    assert.deepEqual([f['docs/notes.md:3'].kind, f['docs/notes.md:3'].path], ['markdown', path.join(dir, 'docs', 'notes.md')]);
    assert.equal(f['docs/notes.md#L2'].kind, 'markdown');
    assert.equal(f['report.docx'].kind, 'binary', 'a document is downloaded');
    assert.equal(f[`${dir}/clip.mp4`].kind, 'video');
    assert.equal(f[`file://${dir}/blob`].kind, 'binary');
    assert.deepEqual(f.docs, { dir: path.join(dir, 'docs') });
    assert.equal(f['missing.md'], null);
    assert.equal((await api.request('POST', '/api/files/check', {}, { paths: Array(121).fill('a') })).status, 400);
    assert.equal((await api.request('POST', '/api/files/check', {}, { paths: ['rel.md'] })).body.files['rel.md'], null, 'relative needs a session');
    assert.equal((await api.request('GET', '/api/files/check')).status, 405);
  } finally {
    await api.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
