import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startApi, delay, sessionPath } from './helpers.mjs';

test('Codex shared server: match the pane, render public items, append, guard input, report weekly limits', async t => {
  const api = await startApi();
  t.after(api.stop);
  const home = path.join(api.dir, 'codex');
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE threads(id,rollout_path,cwd,name,archived,updated_at)');
  const add = (n, name) => {
    const uuid = '00000000-0000-0000-0000-00000000000' + n;
    const file = path.join(home, 'sessions', 'rollout-date-' + uuid + '.jsonl');
    db.prepare('INSERT INTO threads VALUES(?,?,?,?,0,?)').run(uuid, file, api.dir, name, n);
    return file;
  };
  const file = add(1, 'First thread');
  fs.writeFileSync(add(2, 'Second thread'), '');
  const line = (payload, type = 'event_msg') => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n';
  const msg = (type, text) => line({ type: 'item_completed', item: { type, content: [{ text }] } });
  const reply = msg('AgentMessage', '**answer**');
  fs.writeFileSync(file, [
    line({ type: 'message', role: 'developer', content: [{ text: 'private' }] }, 'response_item'),
    msg('UserMessage', 'hi'), line({ type: 'function_call', name: 'exec_command', call_id: 'a', arguments: '{"cmd":"pwd"}' }, 'response_item'),
    line({ type: 'function_call_output', call_id: 'a', output: 'Exit code: 1' }, 'response_item'),
    line({ type: 'token_count', info: { last_token_usage: { total_tokens: 42 }, model_context_window: 100 },
      rate_limits: { limit_id: 'codex', primary: { used_percent: 12, window_minutes: 10080, resets_at: 2000000000 } } }),
    reply.slice(0, -1),
  ].join(''));
  const mock = path.join(api.dir, 'fake.py');
  fs.writeFileSync(mock, `import ctypes,tty,os
ctypes.CDLL(None).prctl(15,b'codex',0,0,0)
tty.setraw(0)
os.write(1,b'\\x1b]2;First thread | project\\x07\\x1b[27;1H'+'› '.encode())
while True:
 data=os.read(0,1000)
 with open('input','ab') as f:f.write(data)
 os.write(1,b'\\x1b[?25l')
`);
  const id = api.start('cx', '-c', api.dir, 'bash', '-c', 'exec -a codex /usr/bin/python3 fake.py');
  for (let i = 0; i < 50 && !api.tmux('display-message', '-p', '-t', id, '#{pane_title}').includes('First thread'); i++) await delay(30);
  const list = await api.request('GET', '/api/sessions');
  const [card] = list.body.sessions;
  assert.equal(card.agent, 'codex');
  assert.equal(card.context.tokens, 42);
  const read = async (q = '') => (await api.request('GET', sessionPath(id, 'transcript', q))).body;
  const data = await read();
  assert.deepEqual(data.items.map(i => i.text), ['hi', 'pwd', 'Exit code: 1']);
  assert.equal(data.items[2].error, true);
  fs.appendFileSync(file, '\n');
  assert.equal((await read('?after=3')).items[0].text, '**answer**');
  const input = () => api.request('POST', sessionPath(id, 'input'), {}, { instance: card.instance, text: 'hello' });
  assert.equal((await input()).status, 200);
  await delay(50);
  assert.equal(fs.readFileSync(path.join(api.dir, 'input'), 'utf8'), 'hello\r');
  assert.equal((await input()).status, 409);
  const usage = (await api.request('GET', '/api/usage')).body.codex;
  assert.deepEqual(usage.groups[0].buckets, [{ left: 88, window: 'weekly', resetsAt: 2000000000 }]);
  add(3, 'First thread');
  assert.equal((await read()).file, 'codex-screen');
});

test('Codex CLI quota: both windows, no account fields, cached across requests', async t => {
  const api = { dir: fs.mkdtempSync('/tmp/tmux-codex-') }; api.stop = () => fs.rmSync(api.dir, { recursive: true });
  t.after(api.stop);
  const bin = path.join(api.dir, 'mock-cli');
  fs.writeFileSync(bin, `#!/usr/bin/env python3
import json,sys,os
for line in sys.stdin:
 r=json.loads(line)
 if r['method']=='initialize':print(json.dumps(dict(id=1,result={})),flush=True)
 if r['method']=='account/rateLimits/read':
  open(os.path.join(os.environ['CODEX_HOME'],'calls'),'a').write('x')
  print(json.dumps(dict(id=2,result=dict(accountId="private",rateLimits=dict(planType='test',credits={'balance':'private'},primary=dict(windowDurationMins=300,usedPercent=20),secondary=dict(windowDurationMins=10080,usedPercent=40))))),flush=True)
`, { mode: 0o700 });
  const client = await startApi({ TMUX_WEB_CODEX_BIN: bin, TMUX_WEB_CODEX_HOME: api.dir });
  t.after(client.stop);
  for (let i = 0; i < 2; i++) {
    const quota = (await client.request('GET', '/api/usage')).body.codex;
    assert.ok(quota.live);
    assert.deepEqual(quota.groups[0].buckets.map(b => [b.window, b.left]), [['5h', 80], ['weekly', 60]]);
    assert.ok(!JSON.stringify(quota).includes('private'));
  }
  assert.equal(fs.readFileSync(path.join(api.dir, 'calls'), 'utf8'), 'x');
});
