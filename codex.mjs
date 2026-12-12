import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const home = process.env.TMUX_WEB_CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const sessions = path.resolve(home, 'sessions') + path.sep;
const rollout = /^rollout-.*-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/i;
function identify(file) {
  if (!file || !path.resolve(file).startsWith(sessions)) return null;
  const id = rollout.exec(path.basename(file))?.[1];
  return id ? { id, file } : null;
}

// Standalone CLI holds its rollout open. With a shared app-server the TUI
// owns no rollout fd. Match its exact window title in the local thread index.
// Never pick the newest thread in a folder or follow a child agent.
export async function codexRecord(pid, cwd, title) {
  if (!pid) return null;
  const dir = `/proc/${pid}/fd`;
  const files = new Set();
  for (const fd of await fs.readdir(dir)) {
    const file = await fs.readlink(path.join(dir, fd)).catch(() => '');
    if (identify(file)) files.add(file);
  }
  if (files.size) return files.size === 1 ? identify([...files][0]) : null;
  const name = title.trim().replace(/^\S+\s+(?=.* \| )/u, (prefix) => /[\p{L}\p{N}]/u.test(prefix) ? prefix : '')
    .replace(/ \| [^|]+$/, '').trim();
  if (!name) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT id, rollout_path FROM threads WHERE archived=0 AND cwd=? AND name=? LIMIT 2').all(cwd, name);
    if (rows.length !== 1) return null;
    const rec = identify(rows[0].rollout_path);
    return rec?.id === rows[0].id ? rec : null;
  } finally { db.close(); }
}

// Use public completed messages, never raw prompt blocks (which include
// injected instructions), reasoning, or the duplicate response messages.
export function addCodex(entry, rec) {
  const p = rec?.payload;
  if (!p) return;
  const ts = rec.timestamp || null;
  const push = (kind, text, extra) => entry.items.push({ kind, text: String(text ?? ''), ts, ...extra });
  if (rec.type === 'turn_context') entry.model = p.model;
  if (rec.type === 'response_item') {
    const id = p.call_id;
    if (['function_call', 'custom_tool_call'].includes(p.type)) {
      let text = p.arguments ?? p.input;
      try { text = JSON.parse(text)?.cmd ?? text; } catch { /* raw tool input */ }
      push('tool', String(text ?? '').slice(0, 4000), { name: p.name, id });
    } else if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) {
      const text = typeof p.output === 'string' ? p.output : JSON.stringify(p.output || '');
      push('result', text.slice(0, 4000), { id, error: /(?:Process exited with code |Exit code: )-?[1-9]/.test(text) });
    }
  }
  if (rec.type !== 'event_msg') return;
  if (p.type === 'task_started') entry.legacy = false;
  if (p.type === 'token_count') {
    const tokens = p.info?.last_token_usage?.total_tokens;
    const window = p.info?.model_context_window;
    if (Number.isFinite(tokens) && window > 0) entry.context = { tokens, window, model: entry.model };
  }
  if (p.type === 'turn_aborted') push('notice', 'Interrupted');
  if (p.type === 'context_compacted') entry.context = { compacted: true };
  if (p.type === 'user_message' || p.type === 'agent_message') {
    entry.legacy = true;
    push(p.type === 'user_message' ? 'user' : 'assistant', p.message);
  }
  const item = p.item;
  if (entry.legacy || p.type !== 'item_completed' || !['UserMessage', 'AgentMessage'].includes(item?.type)) return;
  const text = (item.content || []).map(b => b.text ?? (/image/i.test(b.type) ? '[image]' : '')).filter(Boolean).join('\n');
  if (text) push(item.type === 'UserMessage' ? 'user' : 'assistant', text);
}

// Read only the latest quota snapshot from recent rollouts. The primary
// window can itself be weekly. No login files or plan balances are exposed.
async function savedQuota() {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'), { readOnly: true });
  let rows;
  try {
    rows = db.prepare('SELECT rollout_path FROM threads ORDER BY updated_at DESC LIMIT 8').all();
  } finally { db.close(); }
  let latest = null;
  for (const row of rows) {
    const rec = identify(row.rollout_path);
    if (!rec) continue;
    const fh = await fs.open(rec.file, 'r').catch(() => null);
    if (!fh) continue;
    try {
      const { size } = await fh.stat();
      const buf = Buffer.alloc(Math.min(size, 512 * 1024));
      const { bytesRead } = await fh.read(buf, 0, buf.length, size - buf.length);
      for (const line of buf.toString('utf8', 0, bytesRead).split('\n').reverse()) {
        if (!line.includes('"rate_limits"')) continue;
        let r;
        try { r = JSON.parse(line); } catch { continue; }
        const q = r.payload?.rate_limits;
        const at = Date.parse(r.timestamp) / 1000;
        if (r.type !== 'event_msg' || r.payload?.type !== 'token_count' || !q || !at || (q.limit_id && q.limit_id !== 'codex')) continue;
        const buckets = [q.primary, q.secondary].filter(b => Number.isFinite(b?.used_percent) && b.window_minutes > 0)
          .map(b => bucket(b.used_percent, b.window_minutes, b.resets_at));
        if (!buckets.length) continue;
        if (!latest || at > latest.at) latest = { at, plan: q.plan_type, groups: [{ name: 'Codex', about: '', buckets }] };
        break;
      }
    } finally { await fh.close(); }
  }
  return latest;
}

// Use the signed-in CLI's read-only RPC. Only the plan and window counters
// leave this module, never the account id, credits or other account details.
function liveQuota(bin) {
  return new Promise(resolve => {
    const child = spawn(bin, ['app-server', '--listen', 'stdio://'], {
      cwd: os.homedir(), env: { ...process.env, CODEX_HOME: home }, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: child.stdout });
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      if (child.exitCode == null && !child.killed) child.kill();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 6000);
    child.on('error', () => finish(null));
    child.stdin.on('error', () => finish(null));
    child.once('close', () => finish(null));
    const send = data => child.stdin.write(JSON.stringify(data) + '\n');
    lines.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id === 1 && msg.result) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read', params: {} });
      } else if (msg.id === 2) {
        const q = msg.result?.rateLimits;
        const buckets = [q?.primary, q?.secondary].filter(b => Number.isFinite(b?.usedPercent) && b.windowDurationMins > 0)
          .map(b => bucket(b.usedPercent, b.windowDurationMins, b.resetsAt));
        finish(buckets.length ? { at: Date.now() / 1000, live: true, plan: q.planType, groups: [{ name: 'Codex', about: '', buckets }] } : null);
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'tmux_web', version: '1' } } });
  });
}
function bucket(used, minutes, resetsAt) {
  return { left: Math.max(0, Math.min(100, 100 - used)), resetsAt: resetsAt ?? null,
    window: minutes === 10080 ? 'weekly' : minutes % 60 ? minutes + 'm' : minutes / 60 + 'h' };
}
let next = 0;
let cached;
export async function codexQuota() {
  if (Date.now() >= next) {
    next = Date.now() + 120_000;
    cached = (async () => {
      await fs.access(home);
      const local = path.join(os.homedir(), '.local/bin/codex');
      const bin = process.env.TMUX_WEB_CODEX_BIN || await fs.access(local).then(() => local, () => 'codex');
      return await liveQuota(bin) || await savedQuota();
    })().catch(() => null);
  }
  return cached;
}
