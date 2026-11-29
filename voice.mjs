// Voice input through Soniox (speech to text), and what it costs.
//
// The page talks to Soniox itself: audio goes from the browser straight to Soniox's real-time WebSocket, never through this
// server. What this server does is hand out a temporary key for one stream (POST /api/voice/key), so the account's own key never
// reaches a browser: single use, 60 s to open the stream, a stream at most VOICE_MAX_SECONDS long. And it reads the account's
// usage log and balance for the list page (GET /api/voice/usage).
//
//   TMUX_WEB_SONIOX_KEY_FILE      the account's API key (default ~/.config/tmux-web/soniox-api-key; a project key is enough for
//                                 keys and usage)
//   TMUX_WEB_SONIOX_ORG_KEY_FILE  a key allowed to read the organization's balance (default ~/.config/tmux-web/soniox-org-key, else
//                                 the key above: Soniox answers 403 when the key lacks that permission, and the page says so)
//   TMUX_WEB_SONIOX_API           https://api.soniox.com (tests point it at a stand-in)
//   TMUX_WEB_SONIOX_MODEL         the real-time model (stt-rt-v6)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const KEY_FILE = process.env.TMUX_WEB_SONIOX_KEY_FILE || path.join(HOME, '.config', 'tmux-web', 'soniox-api-key');
const ORG_KEY_FILE = process.env.TMUX_WEB_SONIOX_ORG_KEY_FILE || path.join(HOME, '.config', 'tmux-web', 'soniox-org-key');
const API = (process.env.TMUX_WEB_SONIOX_API || 'https://api.soniox.com').replace(/\/+$/, '');
export const VOICE_MODEL = process.env.TMUX_WEB_SONIOX_MODEL || 'stt-rt-v6';
export const VOICE_SOCKET = process.env.TMUX_WEB_SONIOX_SOCKET || 'wss://stt-rt.soniox.com/transcribe-websocket';
const VOICE_REF = 'tmux-web-voice'; // shows in Soniox's usage log: what this site's voice input cost, apart from other uses of the key
const VOICE_MAX_SECONDS = 600;

const readKey = (file) => { try { const k = fs.readFileSync(file, 'utf8').trim(); return k || null; } catch { return null; } };
export const voiceReady = () => !!readKey(KEY_FILE);

async function soniox(endpoint, { method = 'GET', body, key = readKey(KEY_FILE), timeout = 15_000 } = {}) {
  if (!key) { const e = new Error('no Soniox key'); e.code = 'nokey'; throw e; }
  const res = await fetch(API + endpoint, {
    method, signal: AbortSignal.timeout(timeout),
    headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) {
    const e = new Error(`Soniox ${method} ${endpoint.split('?')[0]}: HTTP ${res.status} ${(data?.message || text).slice(0, 200)}`);
    e.status = res.status;
    e.type = data?.error_type;
    throw e;
  }
  return data;
}

// ---- POST /api/voice/key {} -> { key, expiresAt, model, socket, maxSeconds }
// At most KEY_BUDGET keys per person in ten minutes (a stream is one key; a person talking all day needs far fewer).
const KEY_BUDGET = 40;
const keyBudget = new Map(); // email -> [times]
export async function voiceKey(user) {
  if (!readKey(KEY_FILE)) return { status: 503, body: { error: 'Voice input is not set up on this server (no Soniox key).' } };
  const now = Date.now();
  const recent = (keyBudget.get(user.email) || []).filter((t) => now - t < 10 * 60_000);
  if (recent.length >= KEY_BUDGET) return { status: 429, body: { error: 'Too many voice inputs in the last ten minutes. Wait a little.' } };
  recent.push(now);
  keyBudget.set(user.email, recent);
  try {
    const r = await soniox('/v1/auth/temporary-api-key', { method: 'POST', body: {
      usage_type: 'transcribe_websocket', expires_in_seconds: 60, single_use: true, max_session_duration_seconds: VOICE_MAX_SECONDS, client_reference_id: VOICE_REF,
    } });
    if (typeof r?.api_key !== 'string') throw new Error('Soniox gave no key');
    return { status: 200, body: { key: r.api_key, expiresAt: r.expires_at, model: VOICE_MODEL, socket: VOICE_SOCKET, maxSeconds: VOICE_MAX_SECONDS } };
  } catch (e) {
    console.error(`[tmux-web] voice key: ${e.message}`);
    return { status: 502, body: { error: e.status === 401 || e.status === 403 ? 'Soniox refused this server’s key.' : 'Could not reach Soniox. Try again.' } };
  }
}

// ---- GET /api/voice/usage -> { at, days: [{ day, usd, seconds, voiceUsd, voiceSeconds }], balance, balanceError }
//   days: the last 14 days by this machine's clock, oldest first, from Soniox's usage log (every use of the key: this site's voice
//   input is the part whose client_reference_id is VOICE_REF; the rest is other sites, e.g. lesson transcriptions).
//   balance: { available, exhausted } in USD, or null with balanceError 'permission' (the key may not read it) or 'error'.
// Read at most every five minutes (fresh=1: at most every 30 s).
const DAYS = 14;
let usageCache = null; // { at, body }
let usageRun = null;
const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
async function readUsage() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (DAYS - 1));
  const days = new Map();
  for (let i = 0; i < DAYS; i++) { const d = new Date(start); d.setDate(start.getDate() + i); days.set(dayOf(d.getTime()), { day: dayOf(d.getTime()), usd: 0, seconds: 0, voiceUsd: 0, voiceSeconds: 0 }); }
  let cursor = null;
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ start_time: start.toISOString(), end_time: new Date(Date.now() + 60_000).toISOString(), limit: '1000' });
    if (cursor) q.set('cursor', cursor);
    const r = await soniox(`/v1/usage-logs?${q}`);
    for (const u of r?.usage_logs || []) {
      const d = days.get(dayOf(Date.parse(u.end_time || u.start_time)));
      if (!d) continue;
      const usd = Number(u.cost_usd) || 0;
      const seconds = (Number(u.input_audio_duration_ms) || 0) / 1000;
      d.usd += usd; d.seconds += seconds;
      if (u.client_reference_id === VOICE_REF) { d.voiceUsd += usd; d.voiceSeconds += seconds; }
    }
    cursor = r?.next_page_cursor;
    if (!cursor) break;
  }
  let balance = null, balanceError = null;
  try {
    const b = await soniox('/v1/organization/balance', { key: readKey(ORG_KEY_FILE) || readKey(KEY_FILE) });
    const available = Number(b?.available_balance_usd);
    if (!Number.isFinite(available)) throw new Error('no balance in the answer');
    balance = { available, exhausted: !!b.balance_exhausted, autopay: !!b.autopay_enabled };
  } catch (e) {
    balanceError = e.status === 403 || e.status === 401 ? 'permission' : 'error';
    if (balanceError === 'error') console.error(`[tmux-web] voice balance: ${e.message}`);
  }
  const round = (v) => Math.round(v * 1e4) / 1e4;
  return { at: Math.floor(Date.now() / 1000), days: [...days.values()].map((d) => ({ ...d, usd: round(d.usd), voiceUsd: round(d.voiceUsd), seconds: Math.round(d.seconds), voiceSeconds: Math.round(d.voiceSeconds) })), balance, balanceError };
}
export async function voiceUsage(fresh) {
  if (!readKey(KEY_FILE)) return { status: 404, body: { error: 'no Soniox key on this server' } };
  const age = usageCache ? Date.now() - usageCache.at : Infinity;
  if (age > (fresh ? 30_000 : 5 * 60_000)) {
    usageRun ||= readUsage().then((body) => { usageCache = { at: Date.now(), body }; }).catch((e) => { console.error(`[tmux-web] voice usage: ${e.message}`); }).finally(() => { usageRun = null; });
    await usageRun;
  }
  if (!usageCache) return { status: 502, body: { error: 'Could not read Soniox’s usage.' } };
  return { status: 200, body: usageCache.body };
}
