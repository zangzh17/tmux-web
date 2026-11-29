import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { startApi } from './helpers.mjs';

// A stand-in Soniox: temporary keys, a usage log in two pages, and a balance only an organization key may read.
let soniox, seen, api, apiOrg, plain, dir;
const day = (offset, hour = 12) => { const d = new Date(); d.setHours(hour, 0, 0, 0); d.setDate(d.getDate() + offset); return d.toISOString(); };
before(async () => {
  seen = [];
  soniox = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
      const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (url.pathname === '/v1/auth/temporary-api-key' && req.method === 'POST') return json(201, { api_key: 'snx_temp_abc', expires_at: '2026-11-29T00:01:00Z' });
      if (url.pathname === '/v1/usage-logs') {
        if (url.searchParams.get('cursor') === 'p2') return json(200, { usage_logs: [{ end_time: day(-3), cost_usd: '0.5000000000', input_audio_duration_ms: 600000, client_reference_id: 'lesson-1' }], next_page_cursor: null });
        return json(200, { usage_logs: [
          { end_time: day(0, 9), cost_usd: '0.0100000000', input_audio_duration_ms: 60000, client_reference_id: 'tmux-web-voice' },
          { end_time: day(0, 10), cost_usd: '0.2000000000', input_audio_duration_ms: 1200000, client_reference_id: 'lesson-2' },
          { end_time: day(-20), cost_usd: '9.0000000000', input_audio_duration_ms: 1, client_reference_id: 'old' }, // outside the 14 days
        ], next_page_cursor: 'p2' });
      }
      if (url.pathname === '/v1/organization/balance') {
        if (req.headers.authorization !== 'Bearer org-key') return json(403, { error_type: 'permission_denied', message: 'no permission' });
        return json(200, { available_balance_usd: '12.3400', balance_exhausted: false, autopay_enabled: true });
      }
      json(404, { message: 'no such thing' });
    });
  });
  await new Promise((resolve) => soniox.listen(0, '127.0.0.1', resolve));
  dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'tmux-web-voice-'));
  fs.writeFileSync(path.join(dir, 'key'), 'test-key\n');
  fs.writeFileSync(path.join(dir, 'org'), 'org-key\n');
  const base = { ALLOWED_EMAILS: 'owner@example.com,other@example.com', TMUX_WEB_SONIOX_API: `http://127.0.0.1:${soniox.address().port}`, TMUX_WEB_SONIOX_KEY_FILE: path.join(dir, 'key') };
  api = await startApi(base);
  apiOrg = await startApi({ ...base, TMUX_WEB_SONIOX_ORG_KEY_FILE: path.join(dir, 'org') });
  plain = await startApi(); // no key
});
after(async () => {
  await Promise.all([api?.stop(), apiOrg?.stop(), plain?.stop()]);
  soniox?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test('voice: a key for one stream, made with the server’s key, which never reaches the page', async () => {
  const res = await api.request('POST', '/api/voice/key');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { key: 'snx_temp_abc', expiresAt: '2026-11-29T00:01:00Z', model: 'stt-rt-v6', socket: 'wss://stt-rt.soniox.com/transcribe-websocket', maxSeconds: 600 });
  const asked = seen.find((r) => r.path === '/v1/auth/temporary-api-key');
  assert.equal(asked.auth, 'Bearer test-key');
  assert.deepEqual(asked.body, { usage_type: 'transcribe_websocket', expires_in_seconds: 60, single_use: true, max_session_duration_seconds: 600, client_reference_id: 'tmux-web-voice' });
  assert.ok(!JSON.stringify(res.body).includes('test-key'));
  assert.equal((await api.request('GET', '/api/voice/key')).status, 405);
  assert.equal((await api.request('POST', '/api/voice/key', { origin: 'https://evil.example' })).status, 403, 'only from this site’s own page');
  assert.equal((await api.request('POST', '/api/voice/key', { 'cf-access-jwt-assertion': '' })).status, 401);
  const none = await plain.request('POST', '/api/voice/key');
  assert.equal(none.status, 503);
  assert.match(none.body.error, /not set up/);
});

test('voice: the usage of the last 14 days by day, this site’s part apart, and the balance when the key may read it', async () => {
  const res = await api.request('GET', '/api/voice/usage');
  assert.equal(res.status, 200);
  const { days, balance, balanceError } = res.body;
  assert.equal(days.length, 14);
  const today = days.at(-1);
  assert.deepEqual([today.usd, today.voiceUsd, today.seconds, today.voiceSeconds], [0.21, 0.01, 1260, 60]);
  assert.deepEqual([days.at(-4).usd, days.at(-4).voiceUsd], [0.5, 0], 'the second page of the log is read too');
  assert.equal(days.reduce((a, d) => a + d.usd, 0).toFixed(2), '0.71', 'nothing from before the 14 days');
  assert.deepEqual([balance, balanceError], [null, 'permission'], 'a project key may not read the balance: said, not an error');
  const q = seen.find((r) => r.path === '/v1/usage-logs').query;
  assert.ok(Date.parse(q.start_time) <= Date.parse(day(-13, 0)) + 1000 && q.limit === '1000');
  const n = seen.length;
  await api.request('GET', '/api/voice/usage');
  assert.equal(seen.length, n, 'kept for five minutes');
  const org = await apiOrg.request('GET', '/api/voice/usage');
  assert.deepEqual(org.body.balance, { available: 12.34, exhausted: false, autopay: true });
  assert.equal(seen.findLast((r) => r.path === '/v1/organization/balance').auth, 'Bearer org-key');
  assert.equal((await plain.request('GET', '/api/voice/usage')).status, 404);
});

test('sent: the last five messages of a person, newest first, the same in every session; others have their own', async () => {
  const send = (text, extra = {}) => api.request('POST', '/api/sent', {}, { text, session: 'proj', agent: 'claude', ...extra });
  for (const t of ['one', 'two', 'three', 'four', 'five', 'six']) assert.equal((await send(t)).status, 200);
  let list = (await api.request('GET', '/api/sent')).body.sent;
  assert.deepEqual(list.map((e) => e.text), ['six', 'five', 'four', 'three', 'two']);
  assert.equal(list[0].session, 'proj');
  assert.equal(list[0].agent, 'claude');
  assert.ok(Number.isInteger(list[0].at));
  await send('three', { session: 'other', agent: 'gemini' }); // sent again: to the top, once
  list = (await api.request('GET', '/api/sent')).body.sent;
  assert.deepEqual(list.map((e) => e.text), ['three', 'six', 'five', 'four', 'two']);
  assert.deepEqual([list[0].session, list[0].agent], ['other', 'gemini']);
  assert.deepEqual((await api.requestAs('other@example.com', 'GET', '/api/sent')).body.sent, [], 'another person has a list of their own');
  assert.equal((await send('  ')).status, 400);
  assert.equal((await send('x'.repeat(20001))).status, 400);
  assert.equal((await api.request('POST', '/api/sent', { origin: 'https://evil.example' }, { text: 'hi' })).status, 403);
  const stored = JSON.parse(fs.readFileSync(path.join(api.dir, 'sent.json'), 'utf8'));
  assert.deepEqual(Object.keys(stored), ['owner@example.com']);
  assert.equal((fs.statSync(path.join(api.dir, 'sent.json')).mode & 0o777).toString(8), '600');
});
