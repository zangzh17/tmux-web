#!/usr/bin/env node
// tmux-web API: Cloudflare Access JWT verification + tmux session management.
// Listens on a Unix socket only (dir is 0700). Caddy calls /verify via
// forward_auth for every request and proxies /api/* here; /api/* re-checks the
// JWT itself so the socket is safe even if the proxy config is wrong.
import { codexRecord, addCodex, codexQuota } from './codex.mjs';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { voiceKey, voiceUsage, voiceReady } from './voice.mjs';
import { createBranches } from './branch.mjs';
import { GEMINI_COMMAND, GEMINI_DIR, geminiPaneConversation, geminiTranscript, geminiContext, geminiConversationEvents, scanGeminiSpend, gspend, geminiQuota, summaries as geminiSummaries } from './gemini.mjs';

const SOCK = process.env.TMUX_WEB_API_SOCK
  || path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'tmux-web', 'api.sock');
const TMUX = process.env.TMUX_BIN || '/usr/bin/tmux';
const PREVIEW = process.env.TMUX_WEB_PREVIEW !== '0';
const SOCK_MODE = /^[0-7]{3}$/.test(process.env.TMUX_WEB_SOCK_MODE || '') ? parseInt(process.env.TMUX_WEB_SOCK_MODE, 8) : 0o600;

// ---- accounts: one backend per Unix account
// One site can serve several Unix accounts. Each runs its own copy of this API and ttyd as that account, with its sockets in
// /run/tmux-web/<account>/ (TMUX_WEB_RUN), and Caddy sends /a/<account>/api/* and /a/<account>/term/* there; everything else
// belongs to the home account. users.json says which account each person belongs to ("account", default: "home") and who may
// enter every account ("admin"). A backend lets in only its own account's people and admins, and checks that itself, so a
// request that reaches the wrong backend still finds nothing. Without "home" there is one account, the one this runs as.
const ACCOUNT = process.env.TMUX_WEB_ACCOUNT || os.userInfo().username;
const ACCOUNT_NAME = /^[a-z_][a-z0-9_-]{0,31}$(?![\s\S])/;
const RUN_DIR = process.env.TMUX_WEB_RUN || '/run/tmux-web';
// <dir>/<account> holds "on" or "off": that account's own systemd (tmux-web-switch.path) starts or stops its backend to match
const ACCOUNTS_DIR = process.env.TMUX_WEB_ACCOUNTS_DIR || '/etc/tmux-web/accounts';
// The multi-account units set this: without a users file that names the home account nobody gets in, rather than everybody
// becoming this account's operator.
const MULTI_ACCOUNT = process.env.TMUX_WEB_MULTI_ACCOUNT === '1';

const normalizeTeam = (v) => {
  v = (v || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return v && !v.includes('.') ? `${v}.cloudflareaccess.com` : v;
};
const TEAM = normalizeTeam(process.env.CF_ACCESS_TEAM_DOMAIN);
const AUD = (process.env.CF_ACCESS_AUD || '').trim();
const CERTS_URL = process.env.CF_ACCESS_CERTS_URL || (TEAM && `https://${TEAM}/cdn-cgi/access/certs`);
const ISSUER = process.env.CF_ACCESS_ISSUER || (TEAM && `https://${TEAM}`);
const EMAILS = new Set((process.env.ALLOWED_EMAILS || '').split(/[,\s]+/).filter(Boolean).map((s) => s.toLowerCase()));

// ---- logging (deny reasons are rate-limited: every asset request would repeat them)
const lastLogged = new Map();
function logOnce(msg) {
  const now = Date.now();
  if (now - (lastLogged.get(msg) || 0) < 60_000) return;
  lastLogged.set(msg, now);
  console.error(msg);
}

// ---- JWKS cache
let keys = new Map();
let keysFetchedAt = 0;
let lastAttempt = 0;
let inflight = null;

function refreshKeys() {
  if (inflight) return inflight;
  if (Date.now() - lastAttempt < 10_000) return Promise.resolve();
  lastAttempt = Date.now();
  inflight = (async () => {
    const res = await fetch(CERTS_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`certs endpoint returned ${res.status}`);
    const next = new Map();
    for (const jwk of (await res.json()).keys || []) {
      if (jwk.kid && jwk.kty === 'RSA') next.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
    }
    if (!next.size) throw new Error('no RSA keys in certs response');
    keys = next;
    keysFetchedAt = Date.now();
  })().catch((e) => logOnce(`[tmux-web] JWKS refresh failed: ${e.message}`)).finally(() => { inflight = null; });
  return inflight;
}

async function getKey(kid) {
  if (!keys.has(kid) || Date.now() - keysFetchedAt > 3600_000) await refreshKeys();
  return keys.get(kid);
}

// ---- JWT verification
const b64u = (s) => Buffer.from(s, 'base64url');

async function verifyJwt(token) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  const header = JSON.parse(b64u(parts[0]).toString());
  if (header.alg !== 'RS256' || !header.kid) throw new Error('unsupported alg/kid');
  const key = await getKey(header.kid);
  if (!key) throw new Error('unknown signing key');
  if (!crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, b64u(parts[2]))) {
    throw new Error('bad signature');
  }
  const c = JSON.parse(b64u(parts[1]).toString());
  const now = Date.now() / 1000;
  if (c.iss !== ISSUER) throw new Error('bad issuer');
  if (!(Array.isArray(c.aud) ? c.aud : [c.aud]).includes(AUD)) throw new Error('bad audience');
  if (typeof c.exp !== 'number' || c.exp + 30 < now) throw new Error('token expired');
  if (typeof c.nbf === 'number' && c.nbf - 30 > now) throw new Error('token not yet valid');
  if (EMAILS.size && !EMAILS.has(String(c.email || '').toLowerCase())) throw new Error('email not allowed');
  return c;
}

async function authorize(req) {
  if (!TEAM || !AUD) {
    logOnce('[tmux-web] CF_ACCESS_TEAM_DOMAIN / CF_ACCESS_AUD not set: refusing all requests');
    return { ok: false, status: 503, reason: 'access not configured' };
  }
  if (MULTI_ACCOUNT && !config().home) {
    logOnce(`[tmux-web] ${USERS_FILE} is missing or names no "home" account: refusing all requests`);
    return { ok: false, status: 503, reason: 'users file not configured' };
  }
  let token = req.headers['cf-access-jwt-assertion'];
  if (!token) token = /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  if (!token) return { ok: false, status: 401, reason: 'no access token' };
  let claims;
  try {
    claims = await verifyJwt(token);
  } catch (e) {
    logOnce(`[tmux-web] denied: ${e.message}`);
    return { ok: false, status: 401, reason: 'invalid access token' };
  }
  // The web layer separates people by email (a service token has none, so it gets no identity at all).
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  if (!email) return { ok: false, status: 403, reason: 'identity has no email', json: true };
  return { ok: true, claims, user: userFor(email) };
}

// ---- people: who may see whose sessions
// Every session of an account runs as that one Unix user; the web layer only decides which of them a signed-in person is shown
// and may touch. A session started from the web is stamped with its owner (the tmux session option @tmux_web_owner, lowercased
// email); sessions started any other way carry no stamp and are "local".
// users.json (TMUX_WEB_USERS, default ~/.config/tmux-web/users.json), re-read when it changes:
//   { "unowned": "all" | "viewers" | "none",   who sees local sessions: everyone (default), only people who may view others, nobody
//     "home": "zihan", "accounts": ["xyp"],   several Unix accounts (see "accounts" above); both optional
//     "users": { "a@x.com": { "name": "Alice", "viewOthers": "all" | ["b@x.com"], "manageOthers": "all" | ["b@x.com"],
//                             "account": "xyp", "admin": true } } }
// viewOthers: may look at those people's sessions, read-only. manageOthers: may also type into, rename and close them, as if
// they were their own (and implies viewing). A person allowed in by Access but not listed is a plain user: shown their own
// and local sessions only. account: the Unix account this person works in (default: home). admin: may enter every account
// and do anything with every session in it. In an account other than home (somebody's own Unix account) its people may do
// anything with every session in it, local ones included: they all run as them anyway. Any session can also be shared with
// people of its account (@tmux_web_share), see shareSession.
const USERS_FILE = process.env.TMUX_WEB_USERS || path.join(os.homedir(), '.config', 'tmux-web', 'users.json');
const NO_USERS = { unowned: 'all', home: '', accounts: [], users: new Map() };
let usersConfig = NO_USERS;
// Multi-user is OPTIONAL. It is on exactly when a users file exists (and TMUX_WEB_MULTI_USER is not "0"); without one every
// person Access lets in is simply the operator: all sessions are shown to them and they may touch all of them, nothing is
// stamped with an owner, and /api/me says `multiUser: false` so the page shows none of the multi-user controls.
const MULTI_USER_FORCED_OFF = process.env.TMUX_WEB_MULTI_USER === '0';
let usersStamp = '';
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
// "all", or a non-empty set of lowercased emails, or null (nobody)
function scopeOf(value) {
  if (value === 'all') return 'all';
  const list = Array.isArray(value) ? new Set(value.filter((e) => typeof e === 'string').map((e) => e.trim().toLowerCase()).filter(Boolean)) : null;
  return list?.size ? list : null;
}
const accountName = (v) => typeof v === 'string' && ACCOUNT_NAME.test(v);
function parseUsers(raw) {
  if (!isObject(raw) || (raw.users !== undefined && !isObject(raw.users))) throw new Error('expected {"users": {...}}');
  const home = raw.home ?? '';
  if (home !== '' && !accountName(home)) throw new Error('"home" is not an account name');
  if (raw.accounts !== undefined && !(Array.isArray(raw.accounts) && raw.accounts.every(accountName))) throw new Error('"accounts" is not a list of account names');
  const accounts = [...new Set(raw.accounts || [])].filter((a) => a !== home);
  const users = new Map();
  for (const [email, entry] of Object.entries(raw.users || {})) {
    if (!isObject(entry)) throw new Error(`user ${email} is not an object`);
    if (entry.account !== undefined && !(accountName(entry.account) && (entry.account === home || accounts.includes(entry.account)))) {
      throw new Error(`user ${email}: "account" must be "home" or one of "accounts"`);
    }
    users.set(email.trim().toLowerCase(), {
      name: typeof entry.name === 'string' && entry.name.trim() && entry.name.length <= 48 ? entry.name.trim() : '',
      viewOthers: scopeOf(entry.viewOthers),
      manageOthers: scopeOf(entry.manageOthers),
      account: entry.account === home ? '' : entry.account || '',
      admin: entry.admin === true,
      usage: typeof entry.usage === 'boolean' ? entry.usage : null,
    });
  }
  // without a home account every backend would take a person without "account" for one of its own
  if (!home && accounts.length) throw new Error('"accounts" needs "home"');
  return { unowned: ['all', 'viewers', 'none'].includes(raw.unowned) ? raw.unowned : 'all', home, accounts, users };
}
function config() {
  let stamp = '';
  try { const st = fs.statSync(USERS_FILE, { bigint: true }); stamp = `${st.mtimeNs}:${st.size}:${st.ino}`; } catch { /* no file: no extra permissions */ }
  if (stamp === usersStamp) return usersConfig;
  usersStamp = stamp; // a broken file is read once per change, not once per request
  if (!stamp) return (usersConfig = NO_USERS);
  try { usersConfig = parseUsers(JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'))); }
  catch (e) { logOnce(`[tmux-web] ${USERS_FILE}: ${e.message}; keeping the previous permissions`); }
  return usersConfig;
}
const localPart = (email) => email.split('@')[0] || email;
const displayName = (email) => config().users.get(email)?.name || localPart(email);
const homeAccount = () => config().home || ACCOUNT;
const personal = () => ACCOUNT !== homeAccount(); // somebody's own Unix account, not the home one
const userFor = (email) => {
  const entry = config().users.get(email);
  return { email, name: displayName(email), viewOthers: entry?.viewOthers ?? null, manageOthers: entry?.manageOthers ?? null,
    account: entry?.account || homeAccount(), admin: !!entry?.admin, usage: entry?.usage ?? null };
};
const multiUser = () => !MULTI_USER_FORCED_OFF && config() !== NO_USERS;
// may this person use this backend at all (their own account, or an admin)
const mayEnter = (user) => !multiUser() || user.admin || user.account === ACCOUNT;
const mayViewOthers = (user) => user.admin || !!(user.viewOthers || user.manageOthers);
// may this person see Claude's usage (the limits, what was spent): admins always; anyone else as `usage` in users.json says,
// and without it the people of the home account do and the people of another Unix account (somebody's own) do not
const maySeeUsage = (user) => !multiUser() || user.admin || (user.usage ?? user.account === homeAccount());
const covers = (scope, owner) => scope === 'all' || !!scope?.has(owner);
// @tmux_web_share: "a@x.com=view,b@x.com=full" -> Map(email -> 'view' | 'full'); anything malformed is ignored
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+$(?![\s\S])/;
const SHARE_LEVELS = new Set(['view', 'full']);
function shareOf(value) {
  const share = new Map();
  for (const part of String(value || '').split(',')) {
    const [email = '', level] = part.trim().toLowerCase().split('=');
    if (EMAIL.test(email) && SHARE_LEVELS.has(level)) share.set(email, level);
  }
  return share;
}
// 'full' (own, local when allowed, shared with me for control, someone else's that I may manage, anything in my own personal
// account, anything at all for an admin) | 'view' (someone else's, read-only) | null (not for this person)
function accessFor(user, owner, share = '') {
  if (!multiUser()) return 'full';
  if (!mayEnter(user)) return null;
  if (user.admin || owner === user.email || personal()) return 'full';
  let access = null;
  if (!owner) {
    const { unowned } = config();
    if (unowned === 'all' || (unowned === 'viewers' && mayViewOthers(user))) access = 'full';
  } else if (covers(user.manageOthers, owner)) access = 'full';
  else if (covers(user.viewOthers, owner)) access = 'view';
  const shared = shareOf(share).get(user.email);
  return access === 'full' || shared === 'full' ? 'full' : access || shared || null;
}
// Not this person's own session (someone else's, or a local one that is not theirs: in another account, or one they only see
// because it was shared with them): the page opens it read-only until they choose to take control, so a look does not resize
// the owner's window or type into it.
const foreign = (user, owner) => multiUser() && (owner ? owner !== user.email : !(user.account === ACCOUNT && accessFor(user, '') === 'full'));
const ownerOf = (owner) => (owner ? { email: owner, name: displayName(owner) } : null);
// who a session may be shared with: people of this account who are not admins (they see everything anyway)
const sharePeople = () => (multiUser() && !personal() ? [...config().users]
  .filter(([email, u]) => !u.admin && !u.account && EMAIL.test(email)).map(([email]) => ({ email, name: displayName(email) })) : []);

// ---- tmux
const FIELDS = ['session_id', 'pid', 'session_name', 'session_windows', 'session_attached', 'session_activity',
  'session_created', 'pane_current_command', 'pane_current_path', 'pane_id', '@tmux_web_owner', '@tmux_web_share', 'pane_pid', '@tmux_web_scratch'];
const FMT = FIELDS.map((f) => `#{${f}}`).join('\t');
const SCRATCH_FIELD = FIELDS.indexOf('@tmux_web_scratch');

const tmux = (args, maxBuffer = 1 << 20) => new Promise((resolve, reject) => {
  execFile(TMUX, args, { timeout: 3000, maxBuffer }, (err, stdout, stderr) => {
    if (err) reject(Object.assign(err, { stderr })); else resolve(stdout);
  });
});

async function peek(paneId, agent = null) {
  if (!PREVIEW || !/^%\d+$/.test(paneId)) return [];
  try {
    const lines = (await tmux(['capture-pane', '-p', '-S', '-100', '-t', paneId])).split('\n')
      .map((l) => l.replace(/[\u0000-\u001f\u007f]/g, '').trimEnd())
      .filter((l) => l.trim());
    if (agent === 'codex') {
      const i = lines.findLastIndex(l => /^›( |$)/.test(l));
      if (i >= 0 && lines.length - i <= 5) lines.splice(i);
    }
    return (agent ? agentScreen(lines) : lines).slice(-50).map((l) => l.slice(0, 160));
  } catch { return []; }
}
// Claude's and agy's screens end in their own furniture: a rule, the input line (❯ / >, with a draft not yet sent), a rule, then
// a status line, mode or "? for shortcuts". A card's preview shows what was said above it, not that (on a phone it was most of
// the preview, cut off at the right). Anything else (a permission prompt, a menu) is left as it is.
const RULE = /^\s*[─━═]{8,}(?:[^─━═]{1,60}[─━═]*)?\s*$/; // Claude puts the conversation's title into the top one
function agentScreen(lines) {
  for (let i = lines.length - 1; i > 0; i--) {
    if (!RULE.test(lines[i])) continue;
    let top = i - 1; // the rule above the input box: the line after it is the prompt
    while (top >= 0 && !RULE.test(lines[top])) top--;
    if (top >= 0 && /^\s*[>❯›]( |$)/.test(lines[top + 1] || '') && i - top <= 12) return trimChrome(lines.slice(0, top));
  }
  return trimChrome(lines);
}
const trimChrome = (lines) => {
  const out = lines.filter((l) => !/^\s*\? for shortcuts\b/.test(l) && !/^\s*How's the CLI experience so far\?/.test(l) && !/^\s*\[1\] Good\s+\[2\] Fine\b/.test(l));
  while (out.length && RULE.test(out.at(-1))) out.pop();
  return out;
};

async function listRows() {
  let out;
  try {
    out = await tmux(['list-sessions', '-F', FMT]);
  } catch (e) {
    if (/no server running|error connecting to|no sessions/i.test(e.stderr || '')) return [];
    throw e;
  }
  const home = os.homedir();
  return out.split('\n').filter(Boolean).map((l) => l.split('\t')).filter((f) => f.length === FIELDS.length && f[SCRATCH_FIELD] !== '1') // no scratch terminals
    .map(([id, serverPid, name, windows, attached, activity, created, command, cwd, paneId, owner, share, panePid]) => ({
      id, instance: `${serverPid}:${created}`, name, command,
      windows: +windows, attached: +attached, activity: +activity, created: +created,
      path: cwd === home || cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd,
      paneId, panePid: +panePid, cwd, owner: owner.trim().toLowerCase(), share,
    }));
}

// ?owner= is a list (repeated and/or comma separated) of: me, local, all (everything the caller may see) or an email.
// Default: my sessions plus the local ones. Anything the caller may not view is dropped, not reported. Sessions shared with
// the caller are always listed, and a personal account lists everything (it is all theirs).
function ownerSpecs(user, query) {
  if (!multiUser() || personal()) return ['all'];
  const asked = query.getAll('owner').flatMap((v) => v.split(',')).map((v) => v.trim().toLowerCase()).filter(Boolean);
  const applied = new Set();
  for (const spec of asked.length ? asked : ['me', 'local']) {
    if (spec === 'me' || spec === user.email) applied.add('me');
    else if (spec === 'local') { if (accessFor(user, '')) applied.add('local'); }
    else if (spec === 'all') applied.add('all');
    else if (spec.includes('@') && accessFor(user, spec)) applied.add(spec);
  }
  return [...applied];
}

const sharedWith = (share) => [...shareOf(share)].map(([email, level]) => ({ email, name: displayName(email), level }));
// light: the terminal page's switcher (?preview=0) wants names only, so neither previews nor Claude's context are read.
async function listSessions(user, specs, light) {
  const wanted = ({ owner, share }) => specs.includes('all') || shareOf(share).has(user.email)
    || (owner === user.email ? specs.includes('me') : owner ? specs.includes(owner) : specs.includes('local'));
  const rows = (await listRows()).filter((r) => accessFor(user, r.owner, r.share) && wanted(r));
  // previews are read only for what is returned: a session hidden by the filter never has its screen captured
  const sessions = await Promise.all(rows.map(async ({ paneId, panePid, cwd, owner, share, ...row }) => {
    const access = accessFor(user, owner, share);
    return {
      ...row, owner: multiUser() ? ownerOf(owner) : null, mine: multiUser() && owner === user.email, access, foreign: foreign(user, owner),
      share: access === 'full' && multiUser() ? sharedWith(share) : [], // whom it is shared with: for those who may change that
      sharedWithMe: shareOf(share).get(user.email) || null,
      preview: light ? [] : await peek(paneId, agentOf(row.command)),
      claude: CLAUDE_COMMAND.test(row.command), // what counts as Claude (TMUX_WEB_CLAUDE_COMMAND), so pages need not guess
      agent: agentOf(row.command), // 'claude', 'gemini' (TMUX_WEB_GEMINI_COMMAND) or null: the list's filter and the cards' colors
      ...(light || !agentOf(row.command) ? { context: null, spend: null }
        : agentOf(row.command) === 'claude' ? await claudeFacts(paneId, panePid, cwd, maySeeUsage(user))
        : agentOf(row.command) === 'codex' ? { context: (await codexPane(paneId, panePid, cwd))?.entry.context ?? null, spend: null }
        : await geminiFacts(panePid, cwd, maySeeUsage(user))),
    };
  }));
  return sessions.sort((a, b) => b.activity - a.activity);
}

// GET /api/me: { multiUser, email, name, account, myAccount, admin, allowed, canViewOthers, canManageOthers, people, local,
// sharePeople }: who I am, which account this is and which one is mine (allowed: may I use this one), whose sessions I may
// look at or manage (the filter UI is only offered when there are people; none of it when multiUser is false), and whom I could
// share a session with.
async function whoAmI(user) {
  const base = { email: user.email, name: user.name, account: ACCOUNT, myAccount: user.account, admin: user.admin, allowed: mayEnter(user), usage: maySeeUsage(user) };
  const none = { canViewOthers: false, canManageOthers: false, people: [], local: 0, sharePeople: [] };
  if (!multiUser()) return { multiUser: false, ...base, ...none };
  if (!mayEnter(user)) return { multiUser: true, ...base, ...none };
  const rows = await listRows();
  const owned = new Map();
  for (const r of rows) if (r.owner) owned.set(r.owner, (owned.get(r.owner) || 0) + 1);
  const scopes = user.admin ? ['all'] : [user.viewOthers, user.manageOthers];
  const members = [...config().users].filter(([, u]) => (u.account || homeAccount()) === ACCOUNT).map(([email]) => email);
  const emails = scopes.includes('all') ? [...new Set([...members, ...owned.keys()])]
    : [...new Set(scopes.flatMap((scope) => (scope ? [...scope] : [])))];
  // a personal account is all one person's: nothing to sort by owner there
  const people = personal() ? [] : emails.filter((e) => e !== user.email).map((email) => ({ email, name: displayName(email), sessions: owned.get(email) || 0 }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
  return { multiUser: true, ...base, canViewOthers: mayViewOthers(user), canManageOthers: user.admin || !!user.manageOthers, people,
    local: accessFor(user, '') ? rows.filter((r) => !r.owner).length : 0, sharePeople: sharePeople().filter((p) => p.email !== user.email) };
}

// GET /api/accounts -> { home, admin, accounts: [{ name, home, on, up }] }: the accounts this person may switch to, home first (an admin:
// all of them; anyone else: their own). on = its switch file says "on" (home is always on); up = its API answers right now. The
// page asks the home backend (/api/accounts, not relative), which can reach every account's socket.
const switchOf = (name) => { try { return fs.readFileSync(path.join(ACCOUNTS_DIR, name), 'utf8').trim(); } catch { return ''; } };
const reachable = (name) => new Promise((resolve) => {
  const sock = net.connect(path.join(RUN_DIR, name, 'api.sock'));
  const done = (ok) => { sock.destroy(); resolve(ok); };
  sock.setTimeout(500, () => done(false));
  sock.once('connect', () => done(true));
  sock.once('error', () => done(false));
});
async function accountStates(user) {
  const home = homeAccount();
  const names = user.admin ? [home, ...config().accounts] : [user.account];
  const accounts = await Promise.all(names.map(async (name) => ({ name, home: name === home, on: name === home || switchOf(name) === 'on',
    up: name === ACCOUNT || name === home || await reachable(name) })));
  return { home, admin: user.admin, accounts };
}
// PUT /api/accounts/:name { on } (admins only) -> { name, on }: flips that account's switch file. Its own systemd
// (tmux-web-switch.path, running as that account) starts or stops its API and ttyd to match within a second or two; its tmux
// sessions keep running either way.
async function switchAccount(req, user, name) {
  const input = await readMutation(req);
  if (input.status) return input;
  if (!user.admin) return { status: 403, body: { error: 'only an admin can switch an account on or off' } };
  if (!config().accounts.includes(name)) return { status: 404, body: { error: 'no such account' } };
  const { on } = input.data;
  if (typeof on !== 'boolean') return { status: 400, body: { error: 'expected {"on": true or false}' } };
  const file = path.join(ACCOUNTS_DIR, name);
  const temp = path.join(ACCOUNTS_DIR, `.${name}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(temp, on ? 'on\n' : 'off\n', { mode: 0o644 });
    fs.renameSync(temp, file);
  } catch (e) {
    fs.rmSync(temp, { force: true });
    console.error(`[tmux-web] cannot switch ${name}: ${e.message}`);
    return { status: 500, body: { error: `cannot write ${file}` } };
  }
  return { status: 200, body: { name, on } };
}

// ---- per-person display preferences (font sizes, Read view size/width, which view a session opens in)
// Kept here as well as in the browser so they survive Safari clearing site data and follow the person to another device of the
// same kind: keys are "<phone|tablet|desktop>.<name>", so an iPhone and an iPad keep their own sizes. One small JSON file,
// { "<email>": { "<key>": "<value>" } }, written atomically (TMUX_WEB_PREFS, default ~/.local/state/tmux-web/prefs.json).
const PREFS_FILE = process.env.TMUX_WEB_PREFS || path.join(os.homedir(), '.local', 'state', 'tmux-web', 'prefs.json');
// usage.default: the usage panel's default tab (claude | gemini | codex), the same on every device
const PREF_KEY = /^(?:(?:phone|tablet|desktop)\.(?:fs|readScale|readWidth|view|sideWidth)|usage\.default|branch\.(?:agent|claudeModel|geminiModel|effort|style))$(?![\s\S])/;
const PREF_VALUE = /^[A-Za-z0-9.-]{1,16}$(?![\s\S])/;
const BRANCH_PREF_VALUE = /^[A-Za-z0-9._-]{1,48}$(?![\s\S])/; // model ids are longer
const prefValueOk = (k, v) => typeof v === 'string' && (k.startsWith('branch.') ? BRANCH_PREF_VALUE : PREF_VALUE).test(v);
let prefsWrite = Promise.resolve();
function readPrefs() {
  try { const all = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8')); return isObject(all) ? all : {}; } catch { return {}; }
}
const prefsOf = (all, email) => (isObject(all[email]) ? Object.fromEntries(Object.entries(all[email]).filter(([k, v]) => PREF_KEY.test(k) && prefValueOk(k, v))) : {});
// PUT /api/prefs { prefs: { key: value | null } }: merged into what is stored (null removes a key); answers with the result.
async function savePrefs(req, user) {
  const input = await readMutation(req, 4096);
  if (input.status) return input;
  const { prefs } = input.data;
  if (!isObject(prefs) || Object.entries(prefs).some(([k, v]) => !PREF_KEY.test(k) || (v !== null && !prefValueOk(k, v)))) {
    return { status: 400, body: { error: 'invalid preferences' } };
  }
  const run = prefsWrite.then(() => {
    const all = readPrefs();
    const mine = { ...prefsOf(all, user.email) };
    for (const [k, v] of Object.entries(prefs)) { if (v === null) delete mine[k]; else mine[k] = v; }
    all[user.email] = mine;
    fs.mkdirSync(path.dirname(PREFS_FILE), { recursive: true, mode: 0o700 });
    const temp = `${PREFS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(all, null, 1)}\n`, { mode: 0o600 });
    fs.renameSync(temp, PREFS_FILE);
    return mine;
  });
  prefsWrite = run.catch(() => {});
  return { status: 200, body: { prefs: await run } };
}

// ---- what a person sent last: the Read view's message box (and voice input typed into a terminal) keeps the last SENT_MAX
// messages of a person, the same in every session and on every device, so one that went nowhere can be fetched back.
//   GET /api/sent -> { sent: [{ text, at, session, agent }] } newest first     POST /api/sent { text, session?, agent? } -> the same
// Always the home account's API (the page asks /api/sent), like /api/prefs. TMUX_WEB_SENT, default ~/.local/state/tmux-web/sent.json.
const SENT_FILE = process.env.TMUX_WEB_SENT || path.join(os.homedir(), '.local', 'state', 'tmux-web', 'sent.json');
const SENT_MAX = 5;
let sentWrite = Promise.resolve();
const readSent = () => { try { const all = JSON.parse(fs.readFileSync(SENT_FILE, 'utf8')); return isObject(all) ? all : {}; } catch { return {}; } };
const sentOf = (all, email) => (Array.isArray(all[email]) ? all[email].filter((e) => isObject(e) && typeof e.text === 'string').slice(0, SENT_MAX) : []);
async function saveSent(req, user) {
  const input = await readMutation(req, 96 << 10);
  if (input.status) return input;
  const { text, session, agent } = input.data;
  if (typeof text !== 'string' || !text.trim() || text.length > INPUT_MAX) return { status: 400, body: { error: 'invalid text' } };
  const entry = { text: text.replace(/\r\n?/g, '\n').trim(), at: Math.floor(Date.now() / 1000) };
  if (typeof session === 'string' && session.length <= 64) entry.session = session;
  if (agent === 'claude' || agent === 'gemini' || agent === 'codex' || agent === 'shell') entry.agent = agent;
  const run = sentWrite.then(() => {
    const all = readSent();
    all[user.email] = [entry, ...sentOf(all, user.email).filter((e) => e.text !== entry.text)].slice(0, SENT_MAX);
    fs.mkdirSync(path.dirname(SENT_FILE), { recursive: true, mode: 0o700 });
    const temp = `${SENT_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(all)}\n`, { mode: 0o600 });
    fs.renameSync(temp, SENT_FILE);
    return all[user.email];
  });
  sentWrite = run.catch(() => {});
  return { status: 200, body: { sent: await run } };
}

const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$(?![\s\S])/;
const DISPLAY_NAME = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,47}$(?![\s\S])/u;
const SESSION_ID = /^\$\d+$(?![\s\S])/;
const SESSION_INSTANCE = /^\d+:\d+$(?![\s\S])/;
const missingSession = (e) => /can't find session|no server running|error connecting to|no sessions/i.test(e.stderr || '');
// display-message/capture-pane take a target-pane, so a dead session ID is reported as a missing pane.
const missingTarget = (e) => missingSession(e) || /can't find (?:pane|window)/i.test(e.stderr || '');

// A mutation must come from this site's own pages: its Origin header names this host.
function sameOrigin(req) {
  const host = req.headers.host;
  let source;
  try { source = new URL(req.headers.origin); } catch { return false; }
  return !!host && source.host === host && (source.protocol === 'https:'
    || (source.protocol === 'http:' && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)));
}

async function readMutation(req, limit = 1024) {
  // Every mutation requires JSON and a matching Origin, including deletion.
  if (!sameOrigin(req)) return { status: 403, body: { error: 'origin not allowed' } };
  if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || '')) {
    return { status: 415, body: { error: 'expected JSON' } };
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) return { status: 413, body: { error: 'request too large' } };
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid body');
    return { data };
  } catch { return { status: 400, body: { error: 'invalid JSON' } }; }
}

async function createSession(req, user) {
  const input = await readMutation(req);
  if (input.status) return input;
  const { name } = input.data;
  if (typeof name !== 'string' || !SESSION_NAME.test(name)) {
    return { status: 400, body: { error: 'invalid session name' } };
  }
  let id, instance;
  try {
    [id, instance] = (await tmux(['new-session', '-d', '-s', name, '-c', os.homedir(), '-P', '-F', '#{session_id}\t#{pid}:#{session_created}'])).trim().split('\t');
  } catch (e) {
    if (/duplicate session/i.test(e.stderr || '')) return { status: 409, body: { error: 'session already exists' } };
    throw e;
  }
  try {
    if (multiUser()) await tmux(['set-option', '-t', id, '@tmux_web_owner', user.email]);
  } catch (e) {
    // never leave a web-created session without an owner (it would show up as local for everyone)
    await tmux(['kill-session', '-t', id]).catch(() => {});
    throw e;
  }
  return { status: 201, body: { id, instance, name, owner: ownerOf(user.email) } };
}

async function changeSession(req, id) {
  if (!SESSION_ID.test(id)) return { status: 400, body: { error: 'invalid session id' } };
  const input = await readMutation(req);
  if (input.status) return input;
  const { name, confirmed, instance } = input.data;
  if (typeof instance !== 'string' || !SESSION_INSTANCE.test(instance)) {
    return { status: 400, body: { error: 'invalid session identity' } };
  }
  if (req.method === 'PATCH' && (typeof name !== 'string' || !DISPLAY_NAME.test(name))) {
    return { status: 400, body: { error: 'invalid session name' } };
  }
  if (req.method === 'DELETE' && confirmed !== true) {
    return { status: 400, body: { error: 'confirmation required' } };
  }
  try {
    // IDs can be reused after the last session ends and a new server starts.
    // Check server/birth identity and mutate in one tmux command. -F evaluates
    // a tmux format, not a shell; validated names contain no quotes/metacharacters.
    const command = req.method === 'PATCH' ? `rename-session -t '${id}' '${name}'` : `kill-session -t '${id}'`;
    const result = await tmux(['if-shell', '-F', '-t', id,
      `#{==:#{pid}:#{session_created},${instance}}`, command, "display-message -p 'tmux-web: stale session'"]);
    if (result.trim() === 'tmux-web: stale session') return { status: 404, body: { error: 'session not found' } };
    return { status: 200, body: req.method === 'PATCH' ? { id, instance, name } : { id, closed: true } };
  } catch (e) {
    if (missingSession(e)) return { status: 404, body: { error: 'session not found' } };
    if (/duplicate session/i.test(e.stderr || '')) return { status: 409, body: { error: 'session already exists' } };
    throw e;
  }
}

// ---- scratch terminals: a throwaway shell opened over a session's page. POST /api/scratch { from } | { cwd } -> { id, instance,
// name, path } makes a tmux session in folder `cwd`, or in the directory of session `from` (when this person may look at it;
// otherwise the home directory), owned
// by its maker and marked @tmux_web_scratch: no session list shows it. It lives until its Close (DELETE /api/sessions/:id):
// minimised, or with every page left, it keeps running, and GET /api/scratch -> { scratch: [{ id, instance, name, path, attached,
// activity }] } (one's own, the most recently used first) lets a page find it again. One that has had neither a client nor any
// output for SCRATCH_IDLE seconds (a day) is ended by the sweep. At most SCRATCH_MAX at a time.
const SCRATCH_IDLE = +process.env.TMUX_WEB_SCRATCH_IDLE > 0 ? +process.env.TMUX_WEB_SCRATCH_IDLE : 24 * 3600;
const SCRATCH_MAX = 8;
const scratchSeen = new Map(); // id -> when a client was last seen attached to it
const scratchRows = async () => {
  let out;
  try { out = await tmux(['list-sessions', '-F', '#{session_id}\t#{@tmux_web_scratch}\t#{session_attached}\t#{session_activity}\t#{session_created}']); } catch { return []; }
  return out.split('\n').map((l) => l.split('\t')).filter((f) => f.length === 5 && f[1] === '1')
    .map(([id, , attached, activity, created]) => ({ id, attached: +attached, since: Math.max(+activity, +created) }));
};
async function createScratch(req, user) {
  const input = await readMutation(req);
  if (input.status) return input;
  const { from, cwd: folder } = input.data;
  if (from !== undefined && (typeof from !== 'string' || !SESSION_ID.test(from))) return { status: 400, body: { error: 'invalid session id' } };
  if (folder !== undefined && !absolutePath(folder)) return { status: 400, body: { error: 'invalid folder' } };
  let cwd = os.homedir();
  if (folder) {
    if (!isDir(folder)) return { status: 404, body: { error: 'no such folder' } };
    cwd = path.resolve(folder);
  } else if (from) cwd = await sessionDir(user, from) || cwd;
  if ((await scratchRows()).length >= SCRATCH_MAX) return { status: 429, body: { error: 'too many scratch terminals' } };
  const name = `scratch-${crypto.randomBytes(4).toString('hex')}`;
  // one tmux command, so that no list ever sees it unmarked
  const mark = (option, value) => [';', 'set-option', '-t', `=${name}:`, option, value]; // '=name' alone is no target here
  const [id, instance] = (await tmux(['new-session', '-d', '-s', name, '-c', cwd, '-P', '-F', '#{session_id}\t#{pid}:#{session_created}',
    ...mark('@tmux_web_scratch', '1'), ...mark('status', 'off'), ...(multiUser() ? mark('@tmux_web_owner', user.email) : [])])).trim().split('\t'); // no status line: every row counts in a small panel
  scratchSeen.set(id, Math.floor(Date.now() / 1000));
  const home = os.homedir();
  return { status: 201, body: { id, instance, name, path: cwd === home || cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd } };
}
// a session's working directory, when this person may look at the session (null otherwise)
async function sessionDir(user, id) {
  if (await gate(user, id, 'view')) return null;
  const dir = (await tmux(['display-message', '-p', '-t', id, '#{pane_current_path}']).catch(() => '')).trim();
  return path.isAbsolute(dir) && isDir(dir) ? dir : null;
}
const absolutePath = (v) => typeof v === 'string' && v.length <= 4096 && path.isAbsolute(v) && !v.includes('\0');
const isDir = (dir) => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } };

// ---- files: a small file manager for the page, working as this account's Unix user (so it can do what a shell here can do).
// GET /api/files?path=<folder> | ?from=<session id> (that session's directory) | neither (home)
//   -> { path, parent, home, entries: [{ name, type, size, mtime }], truncated }, folders first. type: dir, file, other, or
//      link-dir, link-file, link-broken for a symbolic link. Dotfiles are included; the page hides them unless asked.
// POST /api/files { op: 'mkdir', path, name } | { op: 'rename', path, name, to } | { op: 'delete', path, name } -> { ok: true }
//   path is the folder, name (and to) one entry in it: no '/', not '.' or '..'. Rename never replaces what is already there
//   (409); delete removes a folder with everything in it (the page asks first).
const FILES_MAX = 5000;
const ENTRY_NAME = (v) => typeof v === 'string' && v.length > 0 && Buffer.byteLength(v) <= 255 && !/[/\0]/.test(v) && v !== '.' && v !== '..';
const fileError = (e) => ({ ENOENT: [404, 'not found'], EACCES: [403, 'permission denied'], EPERM: [403, 'permission denied'], EEXIST: [409, 'already exists'],
  ENOTEMPTY: [409, 'not empty'], ENOTDIR: [400, 'not a folder'], EISDIR: [400, 'is a folder'], EXDEV: [400, 'cannot move across file systems'],
  EBUSY: [409, 'busy'], EROFS: [403, 'read-only file system'] })[e.code];
async function listFiles(user, query) {
  const asked = query.get('path');
  const from = query.get('from');
  let dir = os.homedir();
  if (asked != null) {
    if (!absolutePath(asked)) return { status: 400, body: { error: 'invalid folder' } };
    dir = path.resolve(asked);
  } else if (from != null) {
    if (!SESSION_ID.test(from)) return { status: 400, body: { error: 'invalid session id' } };
    dir = await sessionDir(user, from) || dir;
  }
  let dirents;
  try { dirents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) {
    const known = fileError(e);
    if (known) return { status: known[0], body: { error: known[1], path: dir } };
    throw e;
  }
  const entries = await Promise.all(dirents.slice(0, FILES_MAX).map(async (d) => {
    const full = path.join(dir, d.name);
    let st = null;
    try { st = await fs.promises.lstat(full); } catch { /* gone meanwhile */ }
    let type = d.isDirectory() ? 'dir' : d.isFile() ? 'file' : 'other';
    if (d.isSymbolicLink()) {
      try { type = (await fs.promises.stat(full)).isDirectory() ? 'link-dir' : 'link-file'; } catch { type = 'link-broken'; }
    }
    return { name: d.name, type, size: st && type !== 'dir' ? st.size : null, mtime: st ? Math.floor(st.mtimeMs / 1000) : null };
  }));
  const folder = (e) => e.type === 'dir' || e.type === 'link-dir';
  entries.sort((a, b) => (folder(b) - folder(a)) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  return { status: 200, body: { path: dir, parent: dir === '/' ? null : path.dirname(dir), home: os.homedir(), entries, truncated: dirents.length > FILES_MAX } };
}
async function changeFiles(req) {
  const input = await readMutation(req, 8192);
  if (input.status) return input;
  const { op, path: folder, name, to } = input.data;
  if (!['mkdir', 'rename', 'delete'].includes(op) || !absolutePath(folder) || !ENTRY_NAME(name) || (op === 'rename' && !ENTRY_NAME(to))) {
    return { status: 400, body: { error: 'invalid request' } };
  }
  const target = path.join(path.resolve(folder), name);
  try {
    if (op === 'mkdir') await fs.promises.mkdir(target);
    else if (op === 'delete') await fs.promises.rm(target, { recursive: true });
    else {
      const dest = path.join(path.resolve(folder), to);
      await fs.promises.lstat(target); // a missing source is 404, not "already exists"
      try { await fs.promises.lstat(dest); return { status: 409, body: { error: 'already exists' } }; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      await fs.promises.rename(target, dest);
    }
  } catch (e) {
    const known = fileError(e);
    if (known) return { status: known[0], body: { error: known[1] } };
    throw e;
  }
  return { status: 200, body: { ok: true } };
}

// ---- viewing a file on this machine (the page's quick viewer), as this account's Unix user, read-only.
// GET /api/files/view?path=<p>&from=<session id> -> { type: 'file', path, name, dir, size, mtime, kind, ext, home } | { type: 'dir', path, home }
//   p is absolute, ~ or ~/..., or relative to that session's directory (else the home folder). kind tells the page how to show
//   it: markdown, html, image, svg, pdf, video, audio, json, csv, text or binary (a file with no known extension is looked at:
//   a NUL byte or invalid UTF-8 in its first 8 KB makes it binary).
// GET|HEAD /api/files/raw?path=<absolute>[&text=1][&download=1] -> the bytes, one byte range if asked (video needs it on iOS).
//   Never cached (private, no-store: Cloudflare would otherwise keep a .png at its edge for anyone behind the same Access app),
//   never sniffed, and sandboxed (all but PDF): opened as a page of its own an HTML or SVG file runs in an opaque origin, away
//   from this site's cookies and API. text=1 sends it as text/plain (the page renders HTML and Markdown itself; Cloudflare leaves
//   text/plain alone), download=1 as an attachment.
const VIEW_KINDS = {
  markdown: ['md', 'markdown', 'mdown', 'mkd', 'mkdn', 'mdx'], html: ['html', 'htm', 'xhtml'], svg: ['svg'],
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'heic', 'heif'], pdf: ['pdf'],
  video: ['mp4', 'm4v', 'mov', 'webm', 'ogv'], audio: ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac'], json: ['json', 'jsonl', 'ndjson', 'geojson', 'ipynb'],
  csv: ['csv', 'tsv'],
  text: ['txt', 'log', 'text', 'conf', 'cfg', 'ini', 'toml', 'yaml', 'yml', 'xml', 'sh', 'bash', 'zsh', 'fish', 'py', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
    'css', 'scss', 'less', 'c', 'h', 'cc', 'cpp', 'hpp', 'cxx', 'rs', 'go', 'java', 'kt', 'swift', 'rb', 'php', 'pl', 'lua', 'r', 'm', 'jl', 'sql', 'tex',
    'bib', 'rst', 'org', 'adoc', 'diff', 'patch', 'env', 'service', 'timer', 'socket', 'gitignore', 'dockerfile', 'makefile', 'cmake', 'gradle', 'vue', 'svelte'],
};
const KIND_OF_EXT = new Map(Object.entries(VIEW_KINDS).flatMap(([kind, exts]) => exts.map((ext) => [ext, kind])));
const MIME = { md: 'text/markdown', markdown: 'text/markdown', html: 'text/html', htm: 'text/html', xhtml: 'application/xhtml+xml', svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  heic: 'image/heic', heif: 'image/heif', pdf: 'application/pdf', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  ogv: 'video/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg',
  flac: 'audio/flac', json: 'application/json', csv: 'text/csv', tsv: 'text/tab-separated-values', css: 'text/css', js: 'text/javascript',
  mjs: 'text/javascript', xml: 'application/xml', txt: 'text/plain' };
const extOf = (file) => { const base = path.basename(file).toLowerCase(); const dot = base.lastIndexOf('.'); return dot > 0 ? base.slice(dot + 1) : base; };
const mimeOf = (file) => { const type = MIME[extOf(file)] || 'application/octet-stream'; return type.startsWith('text/') || type.endsWith('json') || type.endsWith('xml') ? `${type}; charset=utf-8` : type; };
const fileText = (v) => typeof v === 'string' && v.length > 0 && v.length <= 4096 && !v.includes('\0');
async function sniffKind(file) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(8192), 0, 8192, 0);
    const head = buffer.subarray(0, bytesRead);
    if (head.includes(0)) return 'binary';
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytesRead === 8192 ? head.subarray(0, 8188) : head); return 'text'; } catch { return 'binary'; }
  } catch { return 'binary'; } finally { await handle?.close(); }
}
async function viewFile(user, query) {
  const asked = query.get('path');
  const from = query.get('from');
  if (!fileText(asked)) return { status: 400, body: { error: 'invalid path' } };
  const home = os.homedir();
  let target = asked.trim();
  if (target === '~' || target.startsWith('~/')) target = home + target.slice(1);
  if (!path.isAbsolute(target)) {
    const base = from != null && SESSION_ID.test(from) ? await sessionDir(user, from) : null;
    target = path.join(base || home, target);
  }
  target = path.resolve(target);
  let st;
  try { st = await fs.promises.stat(target); } catch (e) {
    const known = fileError(e);
    if (known) return { status: known[0], body: { error: known[1], path: target } };
    throw e;
  }
  if (st.isDirectory()) return { status: 200, body: { type: 'dir', path: target, home } };
  if (!st.isFile()) return { status: 400, body: { error: 'not a regular file', path: target } };
  const ext = extOf(target);
  const kind = KIND_OF_EXT.get(ext) || await sniffKind(target);
  return { status: 200, body: { type: 'file', path: target, name: path.basename(target), dir: path.dirname(target), size: st.size, mtime: Math.floor(st.mtimeMs / 1000), kind, ext, home } };
}
async function sendRaw(req, res, query) {
  const asked = query.get('path');
  if (!fileText(asked) || !path.isAbsolute(asked)) return sendJson(res, { status: 400, body: { error: 'invalid path' } });
  const file = path.resolve(asked);
  let st;
  try { st = await fs.promises.stat(file); } catch (e) {
    const known = fileError(e);
    if (known) return sendJson(res, { status: known[0], body: { error: known[1] } });
    throw e;
  }
  if (!st.isFile()) return sendJson(res, { status: 400, body: { error: 'not a regular file' } });
  const size = st.size;
  let start = 0, end = size - 1, status = 200;
  const range = req.headers.range;
  if (typeof range === 'string' && size > 0) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m && (m[1] || m[2])) {
      if (m[1]) { start = +m[1]; end = m[2] ? Math.min(+m[2], size - 1) : size - 1; } else { start = Math.max(0, size - +m[2]); }
      if (start > end || start >= size) {
        res.writeHead(416, { 'content-range': `bytes */${size}`, 'cache-control': 'private, no-store' });
        return res.end();
      }
      status = 206;
    }
  }
  const name = path.basename(file);
  const type = query.get('text') === '1' ? 'text/plain; charset=utf-8' : mimeOf(file);
  const headers = {
    'content-type': type,
    'content-length': size ? end - start + 1 : 0,
    'accept-ranges': 'bytes',
    'cache-control': 'private, no-store, no-transform',
    'x-content-type-options': 'nosniff',
    'content-disposition': `${query.get('download') === '1' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`,
    'last-modified': st.mtime.toUTCString(),
  };
  // a PDF is the exception: a sandboxed document gets no PDF viewer, and the browser's viewer runs no script of the file's as this site
  if (type !== 'application/pdf') headers['content-security-policy'] = 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox';
  if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${size}`;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || !size) return res.end();
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

async function listScratch(user) {
  let out;
  try { out = await tmux(['list-sessions', '-F', '#{session_id}\t#{@tmux_web_scratch}\t#{pid}:#{session_created}\t#{session_name}\t#{pane_current_path}\t#{session_attached}\t#{session_activity}\t#{@tmux_web_owner}']); } catch { out = ''; }
  const home = os.homedir();
  const scratch = out.split('\n').map((l) => l.split('\t')).filter((f) => f.length === 8 && f[1] === '1' && accessFor(user, f[7].trim().toLowerCase()) === 'full'
    && (!multiUser() || f[7].trim().toLowerCase() === user.email)) // one's own, even for those who could see others'
    .map(([id, , instance, name, cwd, attached, activity]) => ({ id, instance, name, path: cwd === home || cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd, attached: +attached, activity: +activity }))
    .sort((a, b) => b.activity - a.activity);
  return { status: 200, body: { scratch } };
}
async function sweepScratch() {
  const now = Math.floor(Date.now() / 1000);
  const rows = await scratchRows();
  for (const { id, attached, since } of rows) {
    if (attached > 0) scratchSeen.set(id, now);
    else if (now - Math.max(since, scratchSeen.get(id) || 0) > SCRATCH_IDLE) await tmux(['kill-session', '-t', id]).catch(() => {});
  }
  const alive = new Set(rows.map((r) => r.id));
  for (const id of scratchSeen.keys()) if (!alive.has(id)) scratchSeen.delete(id);
}

// PUT /api/sessions/:id/share { instance, share: { "<email>": "view" | "full" } } -> { id, share: [{ email, name, level }] }
// Replaces whom the session is shared with ({} stops sharing). Only people from sharePeople can be named, never the owner.
// A person it is shared with sees it in their list (view: read-only; full: as if it were theirs). Needs 'full' access.
async function shareSession(req, id, owner) {
  const input = await readMutation(req, 4096);
  if (input.status) return input;
  const { instance, share } = input.data;
  if (typeof instance !== 'string' || !SESSION_INSTANCE.test(instance)) return { status: 400, body: { error: 'invalid session identity' } };
  if (!isObject(share)) return { status: 400, body: { error: 'expected {"share": {"<email>": "view" | "full"}}' } };
  const people = new Set(sharePeople().map((p) => p.email));
  const entries = [];
  for (const [raw, level] of Object.entries(share)) {
    const email = raw.trim().toLowerCase();
    if (!people.has(email) || email === owner || !SHARE_LEVELS.has(level)) return { status: 400, body: { error: `cannot share with ${raw}` } };
    entries.push(`${email}=${level}`);
  }
  const value = entries.sort().join(',');
  try {
    // identity check and change in one tmux command, as for rename/close (the emails passed EMAIL: no quotes or spaces)
    const command = value ? `set-option -t '${id}' @tmux_web_share '${value}'` : `set-option -u -t '${id}' @tmux_web_share`;
    const result = await tmux(['if-shell', '-F', '-t', id, `#{==:#{pid}:#{session_created},${instance}}`, command, "display-message -p 'tmux-web: stale session'"]);
    if (result.trim() === 'tmux-web: stale session') return gone;
  } catch (e) {
    if (missingSession(e)) return gone;
    throw e;
  }
  return { status: 200, body: { id, share: sharedWith(value) } };
}

// ---- read-only views: plain scrollback, and the Claude Code conversation behind a pane
const CLAUDE_COMMAND = new RegExp(process.env.TMUX_WEB_CLAUDE_COMMAND || 'claude', 'i');
const CLAUDE_PROJECTS = process.env.TMUX_WEB_CLAUDE_PROJECTS || path.join(os.homedir(), '.claude', 'projects');
// Which coding agent a pane runs, by its foreground command: Claude Code, or Gemini through the Antigravity CLI (gemini.mjs)
const agentOf = (command) => (/^codex(?:-linux.*)?$/i.test(command) ? 'codex' : CLAUDE_COMMAND.test(command || '') ? 'claude' : GEMINI_COMMAND.test(command || '') ? 'gemini' : null);
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const gone = { status: 404, body: { error: 'session not found' } };
// What this person may do with session `id`: { access, owner }, or a 404 (a session they may not see does not exist for them).
async function resolveAccess(user, id) {
  let found, owner, share;
  try {
    // tmux answers display-message for an id that does not exist with an empty line and success, so the id must come back
    [found, owner = '', share = ''] = (await tmux(['display-message', '-p', '-t', id, '#{session_id}\t#{@tmux_web_owner}\t#{@tmux_web_share}'])).replace(/\n$/, '').split('\t');
  } catch (e) {
    if (missingTarget(e)) return gone;
    throw e;
  }
  if (found !== id) return gone;
  owner = owner.trim().toLowerCase();
  const access = accessFor(user, owner, share);
  return access ? { access, owner, share } : gone;
}
// null when `need` is allowed; otherwise the refusal (404 unseen, 403 read-only)
async function gate(user, id, need) {
  const r = await resolveAccess(user, id);
  if (r.status) return r;
  return need === 'full' && r.access !== 'full'
    ? { status: 403, body: { error: `read-only: this session belongs to ${displayName(r.owner)}` } } : null;
}

// /verify for the terminal: ttyd's WebSocket never passes through /api, so Caddy's forward_auth call is the only gate in
// front of it. Caddy hands us the original URI in X-Forwarded-Uri (it overwrites a client-sent one). A terminal request
// names its session as ?arg=%24<digits> (ttyd --url-arg), plus &arg=ro for a read-only attach, which anyone who only
// has 'view' access must use (bin/tmux-web-attach turns it into tmux's read-only, ignore-size client).
const TERM_ARGS = /^\?arg=(?:%24|\$)(\d+)(?:&arg=(ro))?$/;
async function verifyTerminal(user, uri) {
  let url;
  let route;
  try {
    url = new URL(uri, 'http://local');
    route = path.posix.normalize(decodeURIComponent(url.pathname));
  } catch { return { status: 403, reason: 'bad request' }; }
  if (!/^\/term(?:\/|$)/i.test(route)) return { status: 200 }; // the page itself: the same static files for everyone
  if (!mayEnter(user)) return { status: 403, reason: 'not your account' };
  const match = TERM_ARGS.exec(url.search);
  if (!match) {
    const names = [...url.searchParams.keys()].map((k) => k.toLowerCase());
    // the shell session is chosen by the arguments, so the WebSocket must carry exactly one well-formed choice
    if (/^\/term\/ws\/*$/i.test(route) || names.includes('arg')) return { status: 403, reason: 'bad terminal request' };
    return { status: 200 };
  }
  const r = await resolveAccess(user, `$${match[1]}`);
  if (r.status) return { status: 404, reason: 'session not found' };
  if (r.access !== 'full' && !match[2]) return { status: 403, reason: 'read-only: attach with arg=ro' };
  return { status: 200 };
}
// undefined when the parameter is absent, NaN when malformed
const num = (query, key) => { const v = query.get(key); return v == null ? undefined : /^\d{1,9}$/.test(v) ? +v : NaN; };

// GET /api/sessions/:id/history?lines=N -> { id, text }: the pane's last N (default 2000, max 5000) scrollback
// lines plus its screen, wrapped lines joined. With history_size 0 (Claude in the alternate screen) that is just the screen.
// ?screen=1 -> just the visible screen (lines is ignored), e.g. to see what a Claude prompt is asking.
async function sessionHistory(id, query) {
  const lines = Math.min(5000, num(query, 'lines') || 2000);
  const range = query.get('screen') === '1' ? [] : ['-S', `-${lines}`];
  try {
    const out = await tmux(['capture-pane', '-p', '-J', '-t', id, ...range], 16 << 20);
    const text = out.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').split('\n').map((l) => l.trimEnd()).join('\n').replace(/\n+$/, '');
    return { status: 200, body: { id, text } };
  } catch (e) {
    if (missingTarget(e)) return gone;
    throw e;
  }
}

// Claude Code appends one JSON record per line to ~/.claude/projects/<cwd with non-alphanumerics as '-'>/<uuid>.jsonl.
// The file is append-only, so the item list parsed from it only ever grows and an item's index never changes.
const tidy = (s) => String(s ?? '').replace(ANSI, '').trimEnd();
const clip = (s, maxLines, maxChars) => {
  const rows = s.split('\n');
  let out = rows.length > maxLines ? rows.slice(0, maxLines).join('\n') : s;
  let cut = rows.length > maxLines;
  if (out.length > maxChars) { out = out.slice(0, maxChars).replace(/[\ud800-\udbff]$/, ''); cut = true; }
  return cut ? `${out}…` : out;
};
const TOOL_KEYS = ['command', 'file_path', 'notebook_path', 'description', 'subject', 'skill', 'query', 'pattern', 'prompt', 'url', 'plan'];

function toolText(name, input) {
  if (!input || typeof input !== 'object') return clip(tidy(input), 6, 400);
  const asked = name === 'AskUserQuestion' && Array.isArray(input.questions)
    ? input.questions.map((q) => (typeof q === 'string' ? q : q?.question ?? '')).filter(Boolean).join('\n') : '';
  const key = TOOL_KEYS.find((k) => input[k] != null);
  const v = asked || (key ? input[key] : input);
  return clip(tidy(typeof v === 'string' ? v : JSON.stringify(v)), 6, 400);
}

const resultText = (content) => typeof content === 'string' ? content : !Array.isArray(content) ? ''
  : content.map((b) => typeof b === 'string' ? b : b?.type === 'text' ? b.text ?? '' : `[${b?.type || 'unknown'}]`).join('\n');

function userItem(raw, rec, ts) {
  const s = tidy(raw).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!s) return null;
  const tag = (n) => new RegExp(`<${n}>([\\s\\S]*?)</${n}>`).exec(s)?.[1].trim() ?? '';
  if (rec.isCompactSummary || s.startsWith('This session is being continued from a previous conversation')) return { kind: 'summary', text: s, ts };
  if (s.includes('<command-name>')) return { kind: 'command', text: `${tag('command-name')} ${tag('command-args')}`.trim(), ts };
  if (/<local-command-(?:stdout|stderr)>/.test(s)) {
    const text = s.replace(/<\/?local-command-(?:stdout|stderr)>/g, '').trim();
    return text ? { kind: 'notice', text, ts } : null;
  }
  if (s.includes('<task-notification>')) {
    return { kind: 'notice', text: `Background task ${tag('status') || 'update'}${tag('summary') ? `: ${tag('summary')}` : ''}`, ts };
  }
  if (s.startsWith('[Request interrupted by user')) return { kind: 'notice', text: 'Interrupted', ts };
  return { kind: 'user', text: s, ts };
}

// One JSONL record -> zero or more items { kind, text, ts, name?, error? }; ts is the record's ISO timestamp or null.
// kind: user | assistant | tool (name = tool name) | result (error = is_error) | command | notice | summary.
// Only "user" and "assistant" records are the conversation: Claude Code 2.1 also logs each request it makes as "api-request-blob"
// records that carry the same messages again (they showed every message twice).
function classify(rec) {
  const msg = rec?.message;
  if (!msg || rec.isSidechain || rec.isMeta || (rec.type !== 'user' && rec.type !== 'assistant')) return [];
  const ts = typeof rec.timestamp === 'string' ? rec.timestamp : null;
  const blocks = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : Array.isArray(msg.content) ? msg.content : [];
  const out = [];
  const role = msg.role ?? rec.type;
  if (role === 'assistant') {
    for (const b of blocks) {
      if (b?.type === 'text') {
        const text = tidy(b.text).trim();
        if (text) out.push({ kind: 'assistant', text, ts });
      } else if (b?.type === 'tool_use') {
        out.push({ kind: 'tool', name: String(b.name || ''), text: toolText(b.name, b.input), ts });
      }
    }
  } else if (role === 'user') {
    const texts = [];
    for (const b of blocks) {
      if (b?.type === 'tool_result') out.push({ kind: 'result', text: clip(tidy(resultText(b.content)), 40, 4000), ts, error: b.is_error === true });
      else if (b?.type === 'text') texts.push(b.text ?? '');
      else if (b?.type === 'image') texts.push('[image]');
    }
    const item = userItem(texts.join('\n'), rec, ts);
    if (item) out.push(item);
  }
  return out;
}

// Per-file cache { ino, offset, tail, items, chain }: only bytes past `offset` are read, and only up to the last '\n'
// (Claude may be mid-write), so a half-written final line is picked up by a later request. `tail` is the 64 bytes
// before `offset`; if they changed (or the file shrank/was replaced) the file was rewritten and parsing starts over. LRU of 16 files.
const transcriptFiles = new Map();
function transcriptEntry(file) {
  let entry = transcriptFiles.get(file);
  if (entry) transcriptFiles.delete(file); else entry = { ino: 0, offset: 0, tail: Buffer.alloc(0), items: [], chain: Promise.resolve() };
  transcriptFiles.set(file, entry);
  while (transcriptFiles.size > 16) transcriptFiles.delete(transcriptFiles.keys().next().value);
  return entry;
}

async function advance(entry, file, codex = false) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const st = await fh.stat();
    let intact = st.ino === entry.ino && st.size >= entry.offset;
    if (intact && entry.offset) {
      const probe = Buffer.alloc(entry.tail.length);
      const { bytesRead } = await fh.read(probe, 0, probe.length, entry.offset - probe.length);
      intact = bytesRead === probe.length && probe.equals(entry.tail);
    }
    if (!intact) Object.assign(entry, { context: null, model: null, legacy: false, ino: st.ino, offset: 0, tail: Buffer.alloc(0), items: [] });
    if (st.size === entry.offset) return;
    const buf = Buffer.allocUnsafe(Math.min(4 << 20, st.size - entry.offset));
    let pos = entry.offset;
    let carry = Buffer.alloc(0);
    while (pos < st.size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, st.size - pos), pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const nl = data.lastIndexOf(10);
      if (nl >= 0) {
        for (const line of data.toString('utf8', 0, nl + 1).split('\n')) {
          if (!line) continue;
          let rec;
          try { rec = JSON.parse(line); } catch { continue; }
          if (codex) addCodex(entry, rec); else entry.items.push(...classify(rec));
        }
      }
      carry = Buffer.from(nl >= 0 ? data.subarray(nl + 1) : data);
      entry.offset = pos - carry.length;
    }
    const tail = Buffer.alloc(Math.min(64, entry.offset));
    await fh.read(tail, 0, tail.length, entry.offset - tail.length);
    entry.tail = tail;
  } finally { await fh.close(); }
}

// Which conversation is this pane showing? Claude Code keeps ~/.claude/sessions/<pid>.json for every running instance: its
// current sessionId (it follows /clear and --resume) and `tmux: "<session>:<window id>.<pane id>"`. The newest file in a
// directory is only whoever wrote last, so with two Claude panes in the same directory each would show the other's
// conversation. Pane ids repeat across tmux servers, so a record only counts when its process runs under this pane.
const CLAUDE_SESSIONS = process.env.TMUX_WEB_CLAUDE_SESSIONS || path.join(path.dirname(CLAUDE_PROJECTS), 'sessions');
const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HAS_PROC = fs.existsSync('/proc/self/stat');
async function ancestorsOf(pid) { // the process itself first (a session may run `claude` as its only command), then its parents
  const out = [pid];
  for (let i = 0; i < 40 && pid > 1; i++) {
    let stat;
    try { stat = await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8'); } catch { break; }
    pid = +stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1];
    if (!pid) break;
    out.push(pid);
  }
  return out;
}
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
async function paneConversation(paneId, panePid) {
  let names;
  try { names = (await fs.promises.readdir(CLAUDE_SESSIONS)).filter((n) => /^\d+\.json$/.test(n)); } catch { return null; }
  const found = [];
  await Promise.all(names.map(async (n) => {
    try {
      const rec = JSON.parse(await fs.promises.readFile(path.join(CLAUDE_SESSIONS, n), 'utf8')); // only <pid>.json: the .key files next to them are secrets
      const pid = parseInt(n, 10);
      if (typeof rec.tmux !== 'string' || !rec.tmux.endsWith(`.${paneId}`) || !SESSION_UUID.test(rec.sessionId || '')) return;
      const depth = HAS_PROC ? (await ancestorsOf(pid)).indexOf(panePid) : pidAlive(pid) ? 0 : -1;
      if (depth < 0) return;
      found.push({ rec, depth, sdk: /^sdk/.test(rec.entrypoint || '') || (rec.kind && rec.kind !== 'interactive') });
    } catch { /* unreadable, half-written or gone */ }
  }));
  // A Claude started by the pane's Claude (a `claude -p` from one of its tools, a script it runs) inherits $TMUX and writes a
  // record naming the same pane, newer than the real one: the pane's own Claude is the interactive one nearest the pane.
  found.sort((a, b) => a.sdk - b.sdk || a.depth - b.depth || (b.rec.startedAt || 0) - (a.rec.startedAt || 0));
  return found[0]?.rec ?? null;
}
const transcriptPaths = new Map(); // sessionId -> file, once found
async function transcriptOf(sessionId, cwd) {
  const known = transcriptPaths.get(sessionId);
  if (known && fs.existsSync(known)) return known;
  const dirs = [path.join(CLAUDE_PROJECTS, (cwd || '').replace(/[^A-Za-z0-9]/g, '-'))];
  try { for (const d of await fs.promises.readdir(CLAUDE_PROJECTS)) dirs.push(path.join(CLAUDE_PROJECTS, d)); } catch { /* none */ }
  for (const dir of dirs) {
    const file = path.join(dir, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) { transcriptPaths.set(sessionId, file); return file; }
  }
  return null;
}
async function newestTranscript(cwd) {
  const dir = path.join(CLAUDE_PROJECTS, cwd.replace(/[^A-Za-z0-9]/g, '-'));
  let names;
  try { names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith('.jsonl')); } catch { return null; }
  const stats = await Promise.all(names.map((n) => fs.promises.stat(path.join(dir, n)).then((s) => ({ file: path.join(dir, n), mtime: s.mtimeMs }), () => null)));
  return stats.filter(Boolean).sort((a, b) => b.mtime - a.mtime)[0]?.file ?? null;
}
// This pane's own conversation when Claude says which it is (never another pane's: a conversation that has no file yet is
// simply not there); the newest file of the directory only for a Claude that keeps no such record.
async function paneTranscript(paneId, panePid, cwd) {
  const mine = await paneConversation(paneId, panePid);
  return mine ? transcriptOf(mine.sessionId, mine.cwd || cwd) : newestTranscript(cwd || '');
}

// How full a pane's Claude conversation is, for the session list: { tokens, window, model }, { compacted: true } or null. Claude Code's own meter
// counts what the last request sent, input + cache read + cache write of the newest main-chain assistant message. The window
// is not in the transcript: 1M for the Claude 5 models (TMUX_WEB_CONTEXT_1M, a pattern on the model id) and for anything
// already past 200k, 200k otherwise. After a compaction the count is unknown until Claude answers again: { compacted: true }.
// Only the end of the file is read (more of it until the message turns up), and the answer is kept until the file changes.
const CONTEXT_1M = new RegExp(process.env.TMUX_WEB_CONTEXT_1M || '^claude-[a-z]+-(?:[5-9]|\\d\\d)(?:\\D|$)|\\[1m\\]', 'i');
const CONTEXT_SCAN_MAX = 16 << 20;
const contextCache = new Map(); // file -> { size, mtimeMs, context }, LRU of 64
function lastUsage(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"') && !lines[i].includes('"isCompactSummary"')) continue;
    let rec;
    try { rec = JSON.parse(lines[i]); } catch { continue; }
    if (!isObject(rec) || rec.isSidechain) continue;
    if (rec.isCompactSummary) return { compacted: true };
    const used = rec.message?.usage;
    const model = typeof rec.message?.model === 'string' ? rec.message.model : '';
    if (rec.type !== 'assistant' || !isObject(used) || model === '<synthetic>') continue;
    const tokens = [used.input_tokens, used.cache_creation_input_tokens, used.cache_read_input_tokens].reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0);
    return { tokens, model };
  }
  return null;
}
async function claudeContext(file) {
  let fh;
  try {
    fh = await fs.promises.open(file, 'r');
    const st = await fh.stat();
    const known = contextCache.get(file);
    if (known && known.size === st.size && known.mtimeMs === st.mtimeMs) return known.context;
    let found = null;
    for (let want = 256 << 10; ; want *= 4) {
      const from = Math.max(0, st.size - want);
      const buf = Buffer.alloc(st.size - from);
      const { bytesRead } = await fh.read(buf, 0, buf.length, from);
      let text = buf.toString('utf8', 0, bytesRead);
      if (from > 0) { const nl = text.indexOf('\n'); text = nl < 0 ? '' : text.slice(nl + 1); } // starts mid-line
      text = text.slice(0, text.lastIndexOf('\n') + 1); // Claude may be mid-write
      found = lastUsage(text);
      if (found || from === 0 || want >= CONTEXT_SCAN_MAX) break;
    }
    const context = !found ? null : found.compacted ? { compacted: true }
      : { tokens: found.tokens, window: CONTEXT_1M.test(found.model) || found.tokens > 200_000 ? 1_000_000 : 200_000, model: found.model };
    contextCache.delete(file);
    contextCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, context });
    while (contextCache.size > 64) contextCache.delete(contextCache.keys().next().value);
    return context;
  } catch { return null; } finally { await fh?.close(); }
}
// A Claude pane's card: how full its conversation is and what it has cost (see conversationSpend)
async function claudeFacts(paneId, panePid, cwd, withSpend) {
  let file = null;
  try { file = await paneTranscript(paneId, panePid, cwd); } catch { /* none */ }
  if (!file) return { context: null, spend: null };
  const [context, spent] = await Promise.all([claudeContext(file), withSpend ? conversationSpend(file).catch(() => null) : null]);
  return { context, spend: spent };
}

// GET /api/sessions/:id/transcript -> { id, session, file, total, start, items, busy, asking }
//   session = tmux session name; file = the transcript's jsonl name (indexes are only valid within one file,
//   and the newest file changes when a new conversation starts, so clients compare it between requests)
//   total = number of items parsed so far (complete lines only); start = absolute index of items[0];
//   items = [start, start + items.length) of the full list, so more history exists while start > 0 and
//   more recent items exist while start + items.length < total.
//   ?before=I&count=N -> [I-N, I)   (I clamped to total; default I = total, i.e. the newest N)
//   ?after=I&count=N  -> [I, I+N)   (wins over `before`; default N = 500, so normally [I, total))
//   count: default 150, max 500. 404 when the pane isn't running Claude (TMUX_WEB_CLAUDE_COMMAND) or has no transcript; a
//   Claude whose own record names a conversation with no file yet (nothing sent so far) answers an empty list instead.
//   busy / asking: read from the pane's visible screen (one extra capture-pane per successful request; false if that fails):
//   busy = a turn is running, asking = a permission prompt is waiting for a key.
// Claude Code's own wording on screen. It has changed between versions (older: "(12s · esc to interrupt)"), so match the
// shape of the spinner line instead. In 2.1.x it is a glyph, a capitalised verb and an ellipsis; for the first couple of
// seconds that is all there is ("✻ Creating…"), then a timer follows ("✻ Coalescing… (7s · ↓ 557 tokens)"). The finished
// line ("✻ Worked for 5s · done 5:55 AM") has no ellipsis and does not match. A permission prompt is "Do you want to
// proceed?" followed by "❯ 1. Yes".
const SCREEN_BUSY = /esc to interrupt|^\s*[·*✢✳✶✻✽]\s+\p{Lu}\p{L}*…|…\s*\(\d+\s*[smh]\b/imu;
const SCREEN_ASKING = /Do you want to[\s\S]*\b1\.\s+Yes\b/;
async function readCodex(file) {
  const entry = transcriptEntry(file);
  const run = entry.chain.then(() => advance(entry, file, true));
  entry.chain = run.catch(() => {});
  await run;
  return entry;
}
async function codexPane(pane, panePid, cwd) {
  try {
    const pid = await agentProcess(panePid, 'codex');
    const title = await tmux(['display-message', '-p', '-t', pane, '#{pane_title}']);
    const rec = await codexRecord(pid, cwd, title);
    return rec && { ...rec, entry: await readCodex(rec.file) };
  } catch { return null; }
}
async function sessionTranscript(id, query) {
  const before = num(query, 'before');
  const after = num(query, 'after');
  const asked = num(query, 'count');
  if ([before, after, asked].some(Number.isNaN)) return { status: 400, body: { error: 'invalid range' } };
  let session, command, cwd, pane, panePid;
  try {
    [session, command, cwd, pane, panePid] = (await tmux(['display-message', '-p', '-t', id, '#{session_name}\t#{pane_current_command}\t#{pane_current_path}\t#{pane_id}\t#{pane_pid}'])).replace(/\n$/, '').split('\t');
  } catch (e) {
    if (missingTarget(e)) return gone;
    throw e;
  }
  if (agentOf(command) === 'codex') {
    const rec = await codexPane(pane, +panePid, cwd);
    const screen = await tmux(['capture-pane', '-p', '-t', pane]).catch(() => '');
    const items = rec?.entry.items ?? [{ kind: 'notice', text: screen.trim(), ts: null }];
    const total = items.length;
    const [start, end] = rangeOf(total, { before, after, asked });
    return { status: 200, body: { id, session, agent: 'codex', file: rec?.id || 'codex-screen', total, start,
      items: items.slice(start, end), busy: SCREEN_BUSY.test(screen), asking: SCREEN_ASKING.test(screen) } };
  }
  if (agentOf(command) === 'gemini') return geminiSessionTranscript(id, session, cwd, pane, +panePid, { before, after, asked });
  if (!CLAUDE_COMMAND.test(command || '')) return { status: 404, body: { error: 'no Claude conversation in this session' } };
  const mine = await paneConversation(pane, +panePid);
  let file = mine ? await transcriptOf(mine.sessionId, mine.cwd || cwd) : await newestTranscript(cwd || '');
  if (!file && mine) {
    // a fork (`claude --resume X --fork-session`, see forkSession) writes its own file only with its first message; until then
    // the conversation it branched from is what it shows
    const pid = await agentProcess(+panePid, 'claude');
    const argv = pid ? await argvOf(pid) : [];
    const from = argv[argv.indexOf('--resume') + 1];
    if (argv.includes('--fork-session') && argv.includes('--resume') && SESSION_UUID.test(from || '')) file = await transcriptOf(from, mine.cwd || cwd);
  }
  if (!file) {
    // Claude says which conversation it is showing but has not written it yet: Claude Code makes the file with the first
    // message (a new session, or right after /clear). That is an empty conversation, not a missing one, so the Read view
    // keeps its message box and the first message can be sent from there; later polls find the file under the same name.
    if (!mine) return { status: 404, body: { error: 'no Claude transcript found' } };
    return { status: 200, body: { id, session, file: mine.sessionId, total: 0, start: 0, items: [], ...(await screenState(pane)) } };
  }
  const entry = transcriptEntry(file);
  const run = entry.chain.then(() => advance(entry, file));
  entry.chain = run.catch(() => {});
  try { await run; } catch (e) {
    if (e.code === 'ENOENT') return { status: 404, body: { error: 'no Claude transcript found' } };
    throw e;
  }
  const total = entry.items.length;
  const count = Math.min(500, Math.max(1, asked ?? (after === undefined ? 150 : 500)));
  let start, end;
  if (after !== undefined) { start = Math.min(after, total); end = Math.min(total, start + count); }
  else { end = Math.min(before ?? total, total); start = Math.max(0, end - count); }
  return { status: 200, body: { id, session, agent: 'claude', file: path.basename(file, '.jsonl'), total, start, items: entry.items.slice(start, end),
    ...(await screenState(pane)) } };
}
const rangeOf = (total, { before, after, asked }) => {
  const count = Math.min(500, Math.max(1, asked ?? (after === undefined ? 150 : 500)));
  if (after !== undefined) { const start = Math.min(after, total); return [start, Math.min(total, start + count)]; }
  const end = Math.min(before ?? total, total);
  return [Math.max(0, end - count), end];
};
// The same answer for a Gemini pane (gemini.mjs): `file` is the conversation id with a generation (a rewound conversation is a
// new list); busy and asking come from the conversation's own steps (one waiting for approval is a question), and from the
// screen as for Claude. A pane with no conversation yet (agy started, nothing sent) is an empty conversation.
const GEMINI_ASKING = /\b(?:Allow|Approve|Run this command)\b[\s\S]{0,400}\b(?:Deny|Reject|No)\b/;
async function geminiSessionTranscript(id, session, cwd, pane, panePid, range) {
  const conv = await geminiPaneConversation(panePid, cwd).catch(() => null);
  const screen = await tmux(['capture-pane', '-p', '-t', pane]).catch(() => '');
  const shown = { busy: SCREEN_BUSY.test(screen), asking: SCREEN_ASKING.test(screen) || GEMINI_ASKING.test(screen) };
  if (!conv) return { status: 200, body: { id, session, agent: 'gemini', file: 'gemini-new', total: 0, start: 0, items: [], ...shown } };
  let entry;
  try { entry = await geminiTranscript(conv.id); } catch (e) {
    if (e.code === 'ENOENT') return { status: 200, body: { id, session, agent: 'gemini', file: conv.id, total: 0, start: 0, items: [], ...shown } };
    throw e;
  }
  const total = entry.items.length;
  const [start, end] = rangeOf(total, range);
  return { status: 200, body: { id, session, agent: 'gemini', file: `${conv.id}.${entry.gen}`, total, start, items: entry.items.slice(start, end),
    busy: shown.busy || entry.busy, asking: shown.asking || entry.asking } };
}
// A Gemini pane's card: how full its conversation is and what it has cost at Google's API prices
async function geminiFacts(panePid, cwd, withSpend) {
  const conv = await geminiPaneConversation(panePid, cwd).catch(() => null);
  if (!conv) return { context: null, spend: null };
  const entry = await geminiTranscript(conv.id).catch(() => null);
  return { context: geminiContext(entry), spend: withSpend ? await geminiCardSpend(conv.id).catch(() => null) : null };
}
async function screenState(pane) {
  const screen = await tmux(['capture-pane', '-p', '-t', pane]).catch(() => '');
  return { busy: SCREEN_BUSY.test(screen), asking: SCREEN_ASKING.test(screen) };
}

// POST /api/sessions/:id/input { instance, text } | { instance, key } -> { ok: true }: type into the session's Claude pane.
//   text (<= 20000 chars) is pasted (bracketed, LF kept) and then submitted with Enter after a settle delay, so a
//   multi-line message is one submission; key is one of INPUT_KEYS (Esc to interrupt, arrows/digits/y/n for prompts).
//   The input box is emptied first if it holds leftovers (see clearPrompt). Control characters are stripped from text, ESC above all: a pasted ESC[201~ must not end the bracketed paste and
//   turn the rest into keystrokes. 404 when the session is gone or `instance` is stale, 409 when the pane isn't Claude.
// SendNow is Claude Code's chat:sendNow chord (Ctrl+X Ctrl+S): a message queued while Claude works is sent at once, interrupting the turn.
const INPUT_KEYS = new Set(['Enter', 'Escape', 'Up', 'Down', 'Left', 'Right', 'Tab', 'BTab', 'C-u', '1', '2', '3', '4', '5', 'y', 'n', 'SendNow']);
const INPUT_MAX = 20000;
const INPUT_SETTLE = process.env.TMUX_WEB_INPUT_SETTLE_MS;
const settleMs = (text) => (/^\d+$/.test(INPUT_SETTLE || '') ? +INPUT_SETTLE : Math.min(1500, 150 + text.length / 10));
// Claude Code puts an interrupted prompt back into its input box, so a pasted message would be glued onto it (seen with
// Esc during a turn). Before pasting, read the box off the screen (the rows between the last two ─── rules) and, only when it
// holds text, empty it with C-u (clears one line) + BSpace (joins to the line above), once per row plus spare, then check.
// Both keys are harmless on an empty box (unlike C-c, whose second press quits Claude). A permission prompt, or a screen
// without a recognisable box, is left alone; after three tries we paste anyway.
const PROMPT_RULE = /^─{20,}/;
function promptRows(screen) {
  const lines = screen.split('\n');
  const end = lines.findLastIndex((l) => PROMPT_RULE.test(l));
  const start = end > 0 ? lines.slice(0, end).findLastIndex((l) => PROMPT_RULE.test(l)) : -1;
  return start < 0 ? null : lines.slice(start + 1, end);
}
const normBox = (t) => t.replace(/^\s*[❯>]\s*/, '').replace(/\s+/g, '');
const promptHasText = (rows) => rows.join('\n').replace(/^\s*[❯>]\s*/, '').replace(/^Try ".*"\s*$/s, '').trim() !== '';
async function clearPrompt(pane) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const screen = await tmux(['capture-pane', '-p', '-t', pane]).catch(() => '');
    const rows = SCREEN_ASKING.test(screen) || GEMINI_ASKING.test(screen) ? null : promptRows(screen);
    if (!rows || !promptHasText(rows)) return;
    await tmux(['send-keys', '-t', pane, ...Array.from({ length: Math.max(rows.length, 3) + 1 }, () => ['C-u', 'BSpace']).flat()]);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
}
// Codex has no rules around its prompt. A visible cursor just after ›
// distinguishes an empty box from earlier user messages and open menus.
async function codexBox(pane) {
  const cursor = await tmux(['display-message', '-p', '-t', pane, '#{cursor_flag}:#{cursor_x}:#{cursor_y}']);
  const lines = (await tmux(['capture-pane', '-p', '-t', pane])).split('\n');
  const [visible, x, y] = cursor.trim().split(':').map(Number);
  return visible && x === 2 && y >= lines.length - 8 && /^›( |$)/.test(lines[y] || '');
}
const inputLocks = new Map();
let inputSeq = 0;
// Deliveries to one pane run one at a time, so two quick sends cannot interleave a paste with the other's Enter.
function serialized(pane, task) {
  const run = (inputLocks.get(pane) || Promise.resolve()).then(task);
  const tail = run.catch(() => {});
  inputLocks.set(pane, tail);
  tail.then(() => { if (inputLocks.get(pane) === tail) inputLocks.delete(pane); });
  return run;
}

async function sessionInput(req, id) {
  const input = await readMutation(req, 128 << 10);
  if (input.status) return input;
  const { instance, text, key, force } = input.data;
  if (typeof instance !== 'string' || !SESSION_INSTANCE.test(instance)) return { status: 400, body: { error: 'invalid session identity' } };
  if ((text === undefined) === (key === undefined)) return { status: 400, body: { error: 'send exactly one of text or key' } };
  let message;
  if (text !== undefined) {
    if (typeof text !== 'string') return { status: 400, body: { error: 'invalid text' } };
    message = text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').replace(/\s+$/, '');
    if (message.endsWith('\\')) message += ' '; // agy (and Claude) take "\ + Enter" as a new line, not as send
    if (!message || message.length > INPUT_MAX) return { status: 400, body: { error: message ? 'message too long' : 'empty message' } };
  } else if (typeof key !== 'string' || !INPUT_KEYS.has(key)) {
    return { status: 400, body: { error: 'key not allowed' } };
  }
  let live, command, pane;
  try {
    [live, command, pane] = (await tmux(['display-message', '-p', '-t', id, '#{pid}:#{session_created}\t#{pane_current_command}\t#{pane_id}'])).replace(/\n$/, '').split('\t');
  } catch (e) {
    if (missingTarget(e)) return gone;
    throw e;
  }
  if (live !== instance) return gone; // a reused ID must never receive input meant for an old tab
  if (!agentOf(command) || !/^%\d+$/.test(pane || '')) return { status: 409, body: { error: 'no coding agent in this pane' } };
  if (key === 'SendNow' && agentOf(command) !== 'claude') return { status: 400, body: { error: 'key not allowed' } };
  const refused = await serialized(pane, async () => {
    if (message === undefined) { await tmux(['send-keys', '-t', pane, ...(key === 'SendNow' ? ['C-x', 'C-s'] : [key])]); return null; }
    // Only into the agent's input box. Without one on screen (a menu or picker, a dialog, the agent on its way out) the text would
    // land in whatever is open, and the Enter after it would choose something there; nothing is typed then, and the page keeps the
    // message and says why (force: the person looked and sends it anyway). A permission prompt is let through as before.
    const codex = agentOf(command) === 'codex';
    if (codex && force !== true && !(await codexBox(pane))) return { status: 409, body: { error: 'no empty Codex input box', reason: 'no-box' } };
    if (!codex && force !== true) {
      const screen = await tmux(['capture-pane', '-p', '-t', pane]).catch(() => '');
      if (!promptRows(screen) && !SCREEN_ASKING.test(screen) && !GEMINI_ASKING.test(screen)) return { status: 409, body: { error: 'no input box on the screen', reason: 'no-box' } };
    }
    if (!codex) await clearPrompt(pane);
    const name = `tmux-web-${process.pid}-${++inputSeq}`;
    try {
      await tmux(['set-buffer', '-b', name, '--', message]);
      await tmux(['paste-buffer', '-p', '-r', '-d', '-b', name, '-t', pane]);
    } catch (e) {
      await tmux(['delete-buffer', '-b', name]).catch(() => {});
      throw e;
    }
    await new Promise((resolve) => setTimeout(resolve, settleMs(message))); // let the TUI take the paste before Enter submits it
    await tmux(['send-keys', '-t', pane, 'Enter']);
    // Still in the box? (an Enter the TUI took while it was busy redrawing, seen with agy now and then.) Enter again, at most
    // twice: on an empty box Enter does nothing, so a box that was merely slow to redraw costs nothing.
    if (codex) return null;
    const head = normBox(message.split('\n')[0]).slice(0, 24);
    for (let i = 0; i < 2 && head; i++) {
      await new Promise((resolve) => setTimeout(resolve, 700));
      const rows = promptRows(await tmux(['capture-pane', '-p', '-t', pane]).catch(() => ''));
      if (!rows || !normBox(rows.join(' ')).includes(head)) break;
      console.log(`[tmux-web] input: the message was still in ${agentOf(command)}'s box, Enter pressed again (${i + 1})`);
      await tmux(['send-keys', '-t', pane, 'Enter']);
    }
    return null;
  });
  return refused || { status: 200, body: { ok: true } };
}

// ---- stash and fork: a Claude or Gemini (agy) session set aside, or branched into a new one
//   POST /api/sessions/:id/stash { instance } -> { stash, closed }   quits the agent (Esc first if it is working or asking, then
//        /exit) and keeps what it takes to start it again: name, folder, agent, conversation id, its flags (the safe ones: see
//        KEEP_FLAGS) and title; the tmux session is closed too when the agent was all it held (one window, one pane).
//   GET  /api/stash -> { stash: [...] }                         what this person may resume (accessFor 'full' on its owner)
//   POST /api/stash/:sid/resume {} -> { id, instance, name }     a new tmux session (the old name, or name-2 …) in the old
//        folder, typing `claude --resume <id> …` or `agy --conversation <id> …` into its shell; the entry is then dropped
//   PATCH /api/stash/:sid { name }, POST /api/stash/:sid/fork {}  rename it; branch it into a new session (the entry stays)
//   DELETE /api/stash/:sid {} -> { ok }                          forget it (the conversation itself stays where it was)
//   POST /api/sessions/:id/fork { instance } -> { id, instance, name, forked }   the conversation branched into a new session
//        <name>-fork in the same folder, the original untouched: Claude by `--resume <id> --fork-session`; agy has no flag,
//        so it opens the conversation and is sent /fork (what agy itself suggests when a conversation is open twice).
// The list lives in TMUX_WEB_STASH (default ~/.local/state/tmux-web/stash.json), one per account (each backend has its own).
const STASH_FILE = process.env.TMUX_WEB_STASH || path.join(os.homedir(), '.local', 'state', 'tmux-web', 'stash.json');
const STASH_ID = /^[0-9a-f]{12}$(?![\s\S])/;
const STASH_MAX = 200;
function readStash() {
  try { const list = JSON.parse(fs.readFileSync(STASH_FILE, 'utf8')); return Array.isArray(list) ? list.filter((e) => e && STASH_ID.test(e.id || '')) : []; } catch { return []; }
}
function writeStash(list) {
  fs.mkdirSync(path.dirname(STASH_FILE), { recursive: true });
  const tmp = `${STASH_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(list.slice(0, STASH_MAX), null, 1)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, STASH_FILE);
}
let stashChain = Promise.resolve();
const stashLocked = (task) => { const r = stashChain.then(task); stashChain = r.catch(() => {}); return r; };
const KEEP_FLAGS = {
  codex: { bare: ['--no-alt-screen'], value: ['--model', '-m', '--profile', '-p', '--sandbox', '-s', '--ask-for-approval', '-a'] },
  claude: { bare: ['--dangerously-skip-permissions', '--verbose', '--ide', '--chrome'], value: ['--model', '--effort', '--permission-mode', '--add-dir', '--agent', '--fallback-model'] },
  gemini: { bare: ['--dangerously-skip-permissions', '--sandbox'], value: ['--model', '--effort', '--mode', '--add-dir', '--agent', '--project'] },
};
const SAFE_VALUE = /^[\p{L}\p{N}_./:@=+,~ ()-]{1,200}$/u;
function keptFlags(argv, agent) {
  const keep = KEEP_FLAGS[agent];
  const out = [];
  const args = argv.slice(argv.findIndex((a) => a.startsWith('-')) >>> 0); // past the program (and a script path)
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s);
    if (keep.bare.includes(flag) && inline === undefined) out.push(flag);
    else if (keep.value.includes(flag)) {
      const v = inline ?? args[++i];
      if (typeof v === 'string' && SAFE_VALUE.test(v)) out.push(flag, v);
    }
  }
  return out;
}
const shq = (v) => (/^[A-Za-z0-9_./:@=+,-]+$/.test(v) ? v : `'${String(v).replace(/'/g, `'\\''`)}'`);
async function childPids(pid) {
  try { return (await fs.promises.readFile(`/proc/${pid}/task/${pid}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean).map(Number); } catch { return []; }
}
// the agent's own process under the pane (the pane's shell, or the pane itself when the agent is its command)
async function agentProcess(panePid, agent) {
  let level = [panePid];
  for (let depth = 0; depth < 5 && level.length; depth++) {
    for (const pid of level) {
      let comm = '';
      try { comm = (await fs.promises.readFile(`/proc/${pid}/comm`, 'utf8')).trim(); } catch { continue; }
      if (agentOf(comm) === agent || agentOf(path.basename((await argvOf(pid))[0] || '')) === agent) return pid; // as tmux names it
    }
    level = (await Promise.all(level.map(childPids))).flat().slice(0, 64);
  }
  return null;
}
async function argvOf(pid) {
  try { return (await fs.promises.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').filter((a, i, all) => a || i < all.length - 1); } catch { return []; }
}
// What runs in a session's active pane, and which conversation: null fields when it is not an agent or not known.
async function agentFacts(id, instance) {
  let f;
  try {
    f = (await tmux(['display-message', '-p', '-t', id, '#{session_id}\t#{pid}:#{session_created}\t#{session_name}\t#{pane_current_command}\t#{pane_id}\t#{pane_pid}\t#{pane_current_path}\t#{session_windows}\t#{window_panes}\t#{@tmux_web_owner}'])).replace(/\n$/, '').split('\t');
  } catch (e) {
    if (missingTarget(e)) return gone;
    throw e;
  }
  const [found, live, name, command, pane, panePid, cwd, windows, panes, owner = ''] = f;
  if (found !== id || live !== instance) return gone;
  const agent = agentOf(command);
  if (!agent || !/^%\d+$/.test(pane || '')) return { status: 409, body: { error: 'no coding agent runs in this session' } };
  let conversation = null;
  let title = '';
  let record = ''; // where the agent keeps the conversation
  if (agent === 'claude') {
    const rec = await paneConversation(pane, +panePid);
    conversation = rec?.sessionId || null;
    const file = conversation ? await transcriptOf(conversation, cwd).catch(() => null) : null;
    if (!file) conversation = null; // nothing said yet: there is nothing to resume or branch
    else { title = spend.files.get(file)?.title || ''; record = file; }
  } else if (agent === 'codex') {
    const rec = await codexPane(pane, +panePid, cwd);
    if (!rec?.entry.items.length) return { status: 409, body: { error: 'Cannot identify a unique Codex conversation yet' } };
    conversation = rec.id;
    record = rec.file;
  } else {
    const c = await geminiPaneConversation(+panePid, cwd);
    conversation = c && !c.guessed ? c.id : null; // only the one agy holds open: a guess (the folder's last one) could be another
    if (conversation) { try { if (!(await geminiTranscript(conversation)).items.length) conversation = null; } catch { conversation = null; } } // a fresh, empty one
    if (conversation) { title = (await geminiSummaries()).get(conversation)?.title || ''; record = path.join(GEMINI_DIR, 'conversations', `${conversation}.db`); }
  }
  if (!conversation) return { status: 409, body: { error: `this ${agent === 'claude' ? 'Claude' : 'Gemini'} session has no conversation yet (nothing has been sent)` } };
  const pid = await agentProcess(+panePid, agent);
  const flags = pid ? keptFlags(await argvOf(pid), agent) : agent === 'codex' ? [] : ['--dangerously-skip-permissions'];
  return { id, instance, name, agent, pane, panePid: +panePid, cwd, single: +windows === 1 && +panes === 1, owner: owner.trim().toLowerCase(), conversation, title, flags, record };
}
// what is typed to start them (TMUX_WEB_CLAUDE_BIN, TMUX_WEB_AGY_BIN: tests point these at stand-ins)
const CLAUDE_BIN = process.env.TMUX_WEB_CLAUDE_BIN || 'claude';
const AGY_BIN = process.env.TMUX_WEB_AGY_BIN || 'agy';
const CODEX_BIN = process.env.TMUX_WEB_CODEX_BIN || 'codex';
const launchLine = (agent, conversation, flags, fork = false) => (agent === 'claude'
  ? [CLAUDE_BIN, '--resume', conversation, ...(fork ? ['--fork-session'] : []), ...flags]
  : agent === 'codex' ? [CODEX_BIN, fork ? 'fork' : 'resume', conversation, ...flags]
  : [AGY_BIN, '--conversation', conversation, ...flags]).map(shq).join(' ');
async function freeName(base) {
  let names = [];
  try { names = (await tmux(['list-sessions', '-F', '#{session_name}'])).split('\n'); } catch { /* no server */ }
  const stem = String(base || 'session').replace(/[.:]/g, '-').slice(0, 44) || 'session';
  for (let i = 1; i < 100; i++) { const n = i === 1 ? stem : `${stem}-${i}`; if (!names.includes(n)) return n; }
  return `${stem}-${crypto.randomBytes(2).toString('hex')}`;
}
// a new session in `cwd` whose shell is given `line` to run (so the agent runs from a shell, as one started by hand would)
async function launchIn(name, cwd, line, owner) {
  const dir = isDir(cwd) ? cwd : os.homedir();
  const [id, instance] = (await tmux(['new-session', '-d', '-s', name, '-c', dir, '-P', '-F', '#{session_id}\t#{pid}:#{session_created}'])).trim().split('\t');
  try {
    if (multiUser() && owner) await tmux(['set-option', '-t', id, '@tmux_web_owner', owner]);
  } catch (e) { await tmux(['kill-session', '-t', id]).catch(() => {}); throw e; }
  await new Promise((resolve) => setTimeout(resolve, 300));
  await tmux(['send-keys', '-t', id, '-l', line]);
  await tmux(['send-keys', '-t', id, 'Enter']);
  return { id, instance, name };
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitScreen(target, test, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await pause(400)) {
    const screen = await tmux(['capture-pane', '-p', '-t', target]).catch(() => null);
    if (screen === null) return false;
    if (test(screen)) return true;
  }
  return false;
}
// Tell the agent in f.pane to /exit (Esc first when it works or asks) and wait for it to be gone: true when it quit.
async function quitAgent(f) {
  await serialized(f.pane, async () => {
    const screen = await tmux(['capture-pane', '-p', '-t', f.pane]).catch(() => '');
    if (SCREEN_BUSY.test(screen) || SCREEN_ASKING.test(screen) || GEMINI_ASKING.test(screen)) { await tmux(['send-keys', '-t', f.pane, 'Escape']); await pause(900); }
    if (f.agent === 'codex') {
      if (!(await codexBox(f.pane))) return;
    } else await clearPrompt(f.pane);
    await tmux(['send-keys', '-t', f.pane, '-l', '/exit']);
    await pause(400);
    await tmux(['send-keys', '-t', f.pane, 'Enter']);
  });
  for (const end = Date.now() + 12_000; Date.now() < end; await pause(400)) {
    const now = await tmux(['display-message', '-p', '-t', f.pane, '#{pane_id}\t#{pane_current_command}']).catch(() => '');
    const [paneNow, command] = now.replace(/\n$/, '').split('\t');
    if (paneNow !== f.pane || agentOf(command || '') !== f.agent) return true;
  }
  return false;
}
async function stashSession(req, user, id) {
  const input = await readMutation(req);
  if (input.status) return input;
  const { instance } = input.data;
  if (typeof instance !== 'string' || !SESSION_INSTANCE.test(instance)) return { status: 400, body: { error: 'invalid session identity' } };
  const f = await agentFacts(id, instance);
  if (f.status) return f;
  if (!(await quitAgent(f))) return { status: 409, body: { error: `${AGENT_NAME[f.agent]} did not quit; nothing was stashed. Look at the session and try again.` } };
  const entry = {
    id: crypto.randomBytes(6).toString('hex'), name: f.name, cwd: f.cwd, agent: f.agent, conversation: f.conversation, flags: f.flags,
    title: f.title, owner: multiUser() ? (f.owner || user.email) : '', at: Math.floor(Date.now() / 1000),
  };
  await stashLocked(() => writeStash([entry, ...readStash().filter((e) => e.conversation !== entry.conversation)]));
  let closed = false;
  if (f.single) {
    const r = await tmux(['if-shell', '-F', '-t', id, `#{==:#{pid}:#{session_created},${instance}}`, `kill-session -t '${id}'`, "display-message -p 'tmux-web: stale session'"]).catch(() => 'x');
    closed = r.trim() === '';
  }
  return { status: 200, body: { stash: stashView(entry), closed } };
}
// ---- switch: the same session goes on with the other agent (Claude <-> agy)
//   POST /api/sessions/:id/switch { instance } -> { id, instance, name, agent, handoff }
// The conversation so far is written out as Markdown (agy keeps its own as SQLite + protobuf, which Claude cannot read):
// TMUX_WEB_HANDOFF (default ~/.local/state/tmux-web/handoff)/<time>-<name>-<agent>.md, the newest HANDOFF_MAX bytes of it, with
// where the original record is and how to resume it. Then the agent is told to /exit and, in the same pane's shell, the other
// one is started with a first message pointing at that file: `claude [--dangerously-skip-permissions] '<message>'` or
// `agy [--dangerously-skip-permissions] -i '<message>'` (skipping permissions only if the old one did). The session stays.
const HANDOFF_DIR = process.env.TMUX_WEB_HANDOFF || path.join(os.homedir(), '.local', 'state', 'tmux-web', 'handoff');
const HANDOFF_MAX = 600 << 10;
const AGENT_NAME = { codex: 'Codex', claude: 'Claude', gemini: 'Gemini (agy)' };
async function conversationItems(f) {
  if (f.agent === 'codex') return (await readCodex(f.record)).items;
  if (f.agent === 'gemini') return (await geminiTranscript(f.conversation)).items;
  const entry = transcriptEntry(f.record);
  const run = entry.chain.then(() => advance(entry, f.record));
  entry.chain = run.catch(() => {});
  await run;
  return entry.items;
}
function handoffMarkdown(f, items) {
  const who = AGENT_NAME[f.agent];
  const cut = (t, n) => (t.length > n ? `${t.slice(0, n)} …` : t);
  const parts = items.map((it) => {
    const when = it.ts ? ` (${it.ts.replace('T', ' ').slice(0, 16)})` : '';
    if (it.kind === 'user') return `## User${when}\n\n${it.text}\n`;
    if (it.kind === 'assistant') return `## ${who}${when}\n\n${it.text}\n`;
    if (it.kind === 'command') return `## User command${when}\n\n\`${it.text}\`\n`;
    if (it.kind === 'summary') return `## Context summary${when}\n\n${it.text}\n`;
    if (it.kind === 'tool') return `- tool \`${it.name || 'tool'}\`: ${cut(String(it.text || '').replace(/\s+/g, ' '), 300)}`;
    if (it.kind === 'result') return it.cleared ? '' : `  - ${it.error ? 'error' : 'result'}: ${cut(String(it.text || '').replace(/\s+/g, ' '), 300)}`;
    return it.text ? `> ${cut(it.text, 300)}` : '';
  }).filter(Boolean);
  let body = parts.join('\n');
  let dropped = '';
  if (Buffer.byteLength(body) > HANDOFF_MAX) {
    let keep = [];
    let size = 0;
    for (let i = parts.length - 1; i >= 0 && size < HANDOFF_MAX; i--) { keep.unshift(parts[i]); size += Buffer.byteLength(parts[i]) + 1; }
    dropped = `\n_The first ${parts.length - keep.length} of ${parts.length} entries are left out (this file keeps the newest ~${HANDOFF_MAX >> 10} KB); the whole conversation is in the record above._\n`;
    body = keep.join('\n');
  }
  const resume = f.agent === 'codex' ? `codex resume ${f.conversation}` : f.agent === 'claude' ? `claude --resume ${f.conversation}` : `agy --conversation ${f.conversation}`;
  return `# Hand-off: ${f.name}${f.title ? ` — ${f.title}` : ''}\n\n`
    + `The conversation so far with ${who} in \`${f.cwd}\`, written out when this session switched agents.\n\n`
    + `- Original record: \`${f.record}\`${f.agent === 'gemini' ? ' (SQLite + protobuf, agy\'s own format)' : ' (JSON lines)'}\n`
    + `- Resume it there: \`${resume}\`\n- Written: ${new Date().toISOString()}\n${dropped}\n---\n\n${body}\n`;
}
async function switchSession(req, user, id) {
  const input = await readMutation(req);
  if (input.status) return input;
  const { instance } = input.data;
  if (typeof instance !== 'string' || !SESSION_INSTANCE.test(instance)) return { status: 400, body: { error: 'invalid session identity' } };
  const f = await agentFacts(id, instance);
  if (f.status) return f;
  const to = input.data.to ?? (f.agent === 'claude' ? 'gemini' : 'claude');
  if (typeof to !== 'string' || !Object.hasOwn(AGENT_NAME, to) || to === f.agent) return { status: 400, body: { error: 'invalid agent' } };
  if ((await agentProcess(f.panePid, f.agent)) === f.panePid) return { status: 409, body: { error: 'the agent is this pane\'s own program (not started from a shell): quitting it would end the session' } };
  // written before anything is quit: if this fails, nothing has changed
  fs.mkdirSync(HANDOFF_DIR, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const handoff = path.join(HANDOFF_DIR, `${stamp}-${f.name.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40)}-${f.agent}.md`);
  fs.writeFileSync(handoff, handoffMarkdown(f, await conversationItems(f)), { mode: 0o600 });
  if (!(await quitAgent(f))) return { status: 409, body: { error: `${AGENT_NAME[f.agent]} did not quit, so nothing was switched. Look at the session and try again.` } };
  const message = `This session was just switched to you from ${AGENT_NAME[f.agent]}. Read the hand-off file ${handoff} `
    + `(the conversation so far, newest at the end; the original record is ${f.record}). `
    + 'Then say in a few lines where the work stands and what was about to happen next, and wait for my instruction.';
  const skip = f.flags.includes('--dangerously-skip-permissions') ? ['--dangerously-skip-permissions'] : [];
  const line = (to === 'codex' ? [CODEX_BIN, message] : to === 'claude' ? [CLAUDE_BIN, ...skip, message] : [AGY_BIN, ...skip, '-i', message]).map(shq).join(' ');
  await pause(300);
  await tmux(['send-keys', '-t', f.pane, '-l', line]);
  await tmux(['send-keys', '-t', f.pane, 'Enter']);
  return { status: 200, body: { id, instance, name: f.name, agent: to, handoff } };
}

const stashView = (e) => ({ id: e.id, name: e.name, path: tildePath(e.cwd), agent: e.agent, title: e.title || '', at: e.at, owner: e.owner ? ownerOf(e.owner) : null, command: launchLine(e.agent, e.conversation, e.flags) });
const tildePath = (p) => { const home = os.homedir(); return p === home || String(p).startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p; };
const stashFor = (user) => readStash().filter((e) => accessFor(user, e.owner || '', '') === 'full');
async function resumeStash(req, user, sid) {
  const input = await readMutation(req);
  if (input.status) return input;
  return stashLocked(async () => {
    const entry = stashFor(user).find((e) => e.id === sid);
    if (!entry) return { status: 404, body: { error: 'not in the stash (resumed or forgotten already?)' } };
    const s = await launchIn(await freeName(entry.name), entry.cwd, launchLine(entry.agent, entry.conversation, entry.flags), entry.owner || (multiUser() ? user.email : ''));
    writeStash(readStash().filter((e) => e.id !== sid));
    return { status: 201, body: { ...s, owner: ownerOf(entry.owner || user.email) } };
  });
}
// PATCH /api/stash/:sid { name } -> { ok, name }: the name Resume will use (taken by then: name-2 …)
async function renameStash(req, user, sid) {
  const input = await readMutation(req);
  if (input.status) return input;
  const { name } = input.data;
  if (typeof name !== 'string' || !DISPLAY_NAME.test(name)) return { status: 400, body: { error: 'invalid session name' } };
  return stashLocked(() => {
    if (!stashFor(user).some((e) => e.id === sid)) return { status: 404, body: { error: 'not in the stash' } };
    writeStash(readStash().map((e) => (e.id === sid ? { ...e, name } : e)));
    return { status: 200, body: { ok: true, name } };
  });
}
// POST /api/stash/:sid/fork {} -> { id, instance, name, forked }: a new session on a branch of a stashed conversation; the
// entry stays in the stash as it was
async function forkStash(req, user, sid) {
  const input = await readMutation(req);
  if (input.status) return input;
  const entry = stashFor(user).find((e) => e.id === sid);
  if (!entry) return { status: 404, body: { error: 'not in the stash' } };
  return launchFork(entry, user);
}
async function forgetStash(req, user, sid) {
  const input = await readMutation(req);
  if (input.status) return input;
  return stashLocked(() => {
    if (!stashFor(user).some((e) => e.id === sid)) return { status: 404, body: { error: 'not in the stash' } };
    writeStash(readStash().filter((e) => e.id !== sid));
    return { status: 200, body: { ok: true } };
  });
}
async function forkSession(req, user, id) {
  const input = await readMutation(req);
  if (input.status) return input;
  const { instance } = input.data;
  if (typeof instance !== 'string' || !SESSION_INSTANCE.test(instance)) return { status: 400, body: { error: 'invalid session identity' } };
  const f = await agentFacts(id, instance);
  if (f.status) return f;
  return launchFork(f, user);
}
// f: { name, cwd, agent, conversation, flags }, from a live session (agentFacts) or a stash entry (left as it is)
async function launchFork(f, user) {
  const s = await launchIn(await freeName(`${f.name}-fork`), f.cwd, launchLine(f.agent, f.conversation, f.flags, true), multiUser() ? user.email : '');
  let forked = f.agent !== 'gemini';
  if (f.agent === 'gemini') {
    // agy is ready when its footer shows; then /fork moves this copy onto a branch of its own
    if (await waitScreen(s.id, (t) => /\? for shortcuts|Gemini \d|esc to dismiss/.test(t) && /^\s*>\s*$/m.test(t), 30_000)) {
      await tmux(['send-keys', '-t', s.id, '-l', '/fork']);
      await pause(500);
      await tmux(['send-keys', '-t', s.id, 'Enter']);
      forked = await waitScreen(s.id, (t) => /Forked conversation/.test(t), 10_000);
    }
  }
  return { status: 201, body: { ...s, owner: ownerOf(user.email), forked } };
}

// ---- uploads: files and folders from the browser, put where a session can use them (the page pastes their paths)
// The page packs what was picked into one tar (a folder keeps its tree; browsers send no empty folders) and sends it in pieces
// of at most UPLOAD_PIECE bytes, so a big upload stays under the proxy's request size limit and a failed piece is simply resent:
//   POST   /api/uploads { size }             -> 201 { id }      size = the whole tar, at most UPLOAD_MAX
//   PUT    /api/uploads/:id?offset=N <bytes> -> { received }    409 { received } when N is not where the upload stands
//   POST   /api/uploads/:id/done { top }     -> { dir, paths }  unpacked into a new folder under UPLOADS; paths = its top-level
//                                                                entries, in the order of `top` (the names the page packed)
//   DELETE /api/uploads/:id                  -> { ok }          cancel
// Only plain files and folders are unpacked: no links or devices, and no name that leaves the folder. A folder is removed
// UPLOAD_DAYS after its upload, an unfinished upload after a day (or when the API restarts: the list of uploads is in memory).
// TMUX_WEB_UPLOADS (default ~/.cache/tmux-web/uploads), TMUX_WEB_UPLOAD_MAX_MB (4096), TMUX_WEB_UPLOAD_DAYS (7).
const UPLOADS = process.env.TMUX_WEB_UPLOADS || path.join(os.homedir(), '.cache', 'tmux-web', 'uploads');
const UPLOAD_PARTS = path.join(UPLOADS, '.parts');
const UPLOAD_MAX = (+process.env.TMUX_WEB_UPLOAD_MAX_MB > 0 ? +process.env.TMUX_WEB_UPLOAD_MAX_MB : 4096) * 2 ** 20;
const UPLOAD_DAYS = +process.env.TMUX_WEB_UPLOAD_DAYS > 0 ? +process.env.TMUX_WEB_UPLOAD_DAYS : 7;
const UPLOAD_RESERVE = (process.env.TMUX_WEB_UPLOAD_RESERVE_MB ? +process.env.TMUX_WEB_UPLOAD_RESERVE_MB : 1024) * 2 ** 20; // disk left free
const UPLOAD_PIECE = 16 << 20;
const UPLOAD_ID = /^[0-9a-f]{24}$(?![\s\S])/;
const UPLOAD_DIR = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
const TAR = process.env.TAR_BIN || 'tar';
const uploads = new Map(); // id -> { email, size, part, busy, at }
const sizeOf = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };
const run = (exe, args, maxBuffer = 1 << 20) => new Promise((resolve, reject) => {
  execFile(exe, args, { timeout: 15 * 60_000, maxBuffer, env: { ...process.env, LC_ALL: 'C.UTF-8' } }, (err, stdout, stderr) => {
    if (err) reject(Object.assign(err, { stderr })); else resolve(stdout);
  });
});
function sweepUploads() {
  const now = Date.now();
  for (const [id, up] of uploads) if (!up.busy && now - up.at > 86400_000) { uploads.delete(id); fs.rmSync(up.part, { force: true }); }
  for (const [dir, test, age] of [[UPLOADS, (n) => UPLOAD_DIR.test(n), UPLOAD_DAYS * 86400_000], [UPLOAD_PARTS, (n) => /^[0-9a-f]{24}\.tar$/.test(n), 86400_000]]) {
    let names = [];
    try { names = fs.readdirSync(dir).filter(test); } catch { continue; }
    for (const n of names) {
      const file = path.join(dir, n);
      try { if (now - fs.statSync(file).mtimeMs > age && !uploads.get(n.slice(0, 24))?.busy) fs.rmSync(file, { recursive: true, force: true }); } catch { /* gone */ }
    }
  }
}
async function startUpload(req, user) {
  const input = await readMutation(req);
  if (input.status) return input;
  const { size } = input.data;
  if (!Number.isSafeInteger(size) || size < 1024 || size % 512) return { status: 400, body: { error: 'invalid size' } };
  if (size > UPLOAD_MAX) return { status: 413, body: { error: `too large: at most ${Math.round(UPLOAD_MAX / 2 ** 20)} MB` } };
  if (uploads.size >= 32) sweepUploads();
  if (uploads.size >= 32) return { status: 429, body: { error: 'too many uploads at once' } };
  fs.mkdirSync(UPLOAD_PARTS, { recursive: true, mode: 0o700 });
  const { bavail, bsize } = await fs.promises.statfs(UPLOADS);
  if (bavail * bsize < size * 2 + UPLOAD_RESERVE) return { status: 507, body: { error: 'not enough disk space on the server' } };
  const id = crypto.randomBytes(12).toString('hex');
  const part = path.join(UPLOAD_PARTS, `${id}.tar`);
  fs.writeFileSync(part, '', { mode: 0o600 });
  uploads.set(id, { email: user.email, size, part, busy: false, at: Date.now() });
  return { status: 201, body: { id, piece: UPLOAD_PIECE } };
}
const uploadOf = (user, id) => { const up = uploads.get(id); return up && up.email === user.email ? up : null; };
async function uploadPiece(req, user, id, query) {
  const discard = (result) => { req.resume(); return result; };
  if (!sameOrigin(req)) return discard({ status: 403, body: { error: 'origin not allowed' } });
  const up = uploadOf(user, id);
  if (!up) return discard({ status: 404, body: { error: 'upload not found' } });
  const offset = num(query, 'offset');
  const received = sizeOf(up.part);
  if (up.busy || offset !== received) return discard({ status: 409, body: { received } });
  // counted as it arrives: a proxy may forward the piece chunked, without a Content-Length
  const limit = Math.min(UPLOAD_PIECE, up.size - received);
  if (+req.headers['content-length'] > limit) return discard({ status: 413, body: { error: 'piece too large' } });
  let bytes = 0;
  const counter = new Transform({ transform(chunk, _enc, done) { bytes += chunk.length; done(bytes > limit ? new Error('too large') : null, chunk); } });
  up.busy = true;
  up.at = Date.now();
  let complete = false;
  try { await pipeline(req, counter, fs.createWriteStream(up.part, { flags: 'a' })); complete = true; } catch { /* cut off: the page goes on from what arrived */ }
  finally { up.busy = false; }
  if (bytes > limit) { fs.truncateSync(up.part, received); return { status: 413, body: { error: 'piece too large' } }; }
  return { status: complete ? 200 : 409, body: { received: sizeOf(up.part) } };
}
function newUploadDir() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const dir = path.join(UPLOADS, `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${crypto.randomBytes(2).toString('hex')}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}
async function finishUpload(req, user, id) {
  const input = await readMutation(req, 64 << 10);
  if (input.status) return input;
  const up = uploadOf(user, id);
  if (!up) return { status: 404, body: { error: 'upload not found' } };
  if (up.busy || sizeOf(up.part) !== up.size) return { status: 409, body: { received: sizeOf(up.part) } };
  const top = Array.isArray(input.data.top) ? input.data.top.filter((n) => typeof n === 'string') : [];
  up.busy = true;
  let dir = null;
  try {
    // tar -tv starts every line with the entry's type: '-' file, 'd' folder (l/h links, c/b/p devices and fifos are refused)
    const listing = await run(TAR, ['-tvf', up.part], 256 << 20);
    if (listing.split('\n').some((l) => l && !/^[-d]/.test(l))) return { status: 400, body: { error: 'only files and folders can be uploaded' } };
    const names = (await run(TAR, ['-tf', up.part], 256 << 20)).split('\n').filter(Boolean);
    if (!names.length || names.some((n) => n.startsWith('/') || n.split('/').includes('..'))) return { status: 400, body: { error: 'invalid file names' } };
    dir = newUploadDir();
    await run(TAR, ['-xf', up.part, '-C', dir, '--no-same-owner', '--no-same-permissions']);
    const entries = fs.readdirSync(dir);
    const ordered = [...top.filter((n) => entries.includes(n)), ...entries.filter((n) => !top.includes(n)).sort()];
    return { status: 200, body: { dir, paths: [...new Set(ordered)].map((n) => path.join(dir, n)) } };
  } catch (e) {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (e.stderr !== undefined) { console.error('[tmux-web] upload unpack failed:', String(e.stderr).trim().split('\n')[0]); return { status: 400, body: { error: 'could not unpack the upload' } }; }
    throw e;
  } finally {
    uploads.delete(id);
    fs.rmSync(up.part, { force: true });
  }
}
function cancelUpload(req, user, id) {
  if (!sameOrigin(req)) return { status: 403, body: { error: 'origin not allowed' } };
  const up = uploadOf(user, id);
  if (!up) return { status: 404, body: { error: 'upload not found' } };
  uploads.delete(id);
  fs.rmSync(up.part, { force: true }); // a piece still arriving writes into an unlinked file
  return { status: 200, body: { ok: true } };
}

// ---- Claude plan usage: how much of this account's 5-hour and weekly limits is left, and how it went
// What Claude Code's /usage shows: GET api.anthropic.com/api/oauth/usage with the OAuth access token of this account's Claude
// login (~/.claude/.credentials.json). It is asked every 5 minutes, and when a page wants it and the last try is over 2 minutes
// old; the answers of the last 8 days are kept in TMUX_WEB_USAGE for the trend. The login is never refreshed here (that would
// rotate the refresh token under Claude Code, which refreshes it while it runs): while it is expired the last answer stands.
const CLAUDE_CREDENTIALS = process.env.TMUX_WEB_CLAUDE_CREDENTIALS || path.join(path.dirname(CLAUDE_PROJECTS), '.credentials.json');
const USAGE_URL = process.env.TMUX_WEB_USAGE_URL || 'https://api.anthropic.com/api/oauth/usage';
const USAGE_FILE = process.env.TMUX_WEB_USAGE || path.join(os.homedir(), '.local', 'state', 'tmux-web', 'usage.json');
const USAGE_EVERY = 5 * 60_000;
const USAGE_FRESH = 2 * 60_000;
const USAGE_KEEP = 8 * 86400;
// samples: [time, 5-hour %, weekly %, 5-hour reset, weekly reset] in seconds, a % or reset null when the answer had none
const usage = { samples: null, error: null, tried: 0, pausedUntil: 0, inflight: null };
function usageSamples() {
  if (!usage.samples) {
    try {
      const saved = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'))?.samples;
      usage.samples = Array.isArray(saved) ? saved.filter((s) => Array.isArray(s) && s.length === 5 && Number.isFinite(s[0])) : [];
    } catch { usage.samples = []; }
  }
  return usage.samples;
}
function claudeToken() {
  let oauth;
  try { oauth = JSON.parse(fs.readFileSync(CLAUDE_CREDENTIALS, 'utf8'))?.claudeAiOauth; } catch (e) { return { error: e.code === 'ENOENT' ? 'not signed in' : 'unreadable login' }; }
  if (typeof oauth?.accessToken !== 'string' || !oauth.accessToken) return { error: 'not signed in' };
  if (Number.isFinite(oauth.expiresAt) && oauth.expiresAt < Date.now() + 30_000) return { error: 'login expired' };
  return { token: oauth.accessToken };
}
const limitOf = (v) => {
  if (!isObject(v) || !Number.isFinite(v.utilization)) return null;
  const reset = Date.parse(v.resets_at);
  return { used: Math.min(100, Math.max(0, v.utilization)), resetsAt: Number.isFinite(reset) ? Math.round(reset / 1000) : null };
};
function saveUsage(samples) {
  try {
    fs.mkdirSync(path.dirname(USAGE_FILE), { recursive: true, mode: 0o700 });
    const temp = `${USAGE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify({ samples })}\n`, { mode: 0o600 });
    fs.renameSync(temp, USAGE_FILE);
  } catch (e) { logOnce(`[tmux-web] could not save Claude usage: ${e.message}`); }
}
function pollUsage() {
  if (usage.inflight) return usage.inflight;
  if (Date.now() < usage.pausedUntil) return Promise.resolve();
  usage.tried = Date.now();
  usage.inflight = (async () => {
    const { token, error } = claudeToken();
    if (!token) { usage.error = error; return; }
    try {
      const res = await fetch(USAGE_URL, { headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
      if (res.status === 429) {
        const wait = +res.headers.get('retry-after');
        usage.pausedUntil = Date.now() + (wait > 0 ? Math.min(wait, 3600) * 1000 : 15 * 60_000);
        usage.error = 'rate limited';
        return;
      }
      if (res.status === 401 || res.status === 403) { usage.error = 'login expired'; return; }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      const five = limitOf(body?.five_hour);
      const week = limitOf(body?.seven_day);
      if (!five && !week) throw new Error('no limits in the answer');
      const now = Math.floor(Date.now() / 1000);
      usage.samples = usageSamples().filter((s) => s[0] > now - USAGE_KEEP);
      usage.samples.push([now, five?.used ?? null, week?.used ?? null, five?.resetsAt ?? null, week?.resetsAt ?? null]);
      usage.error = null;
      saveUsage(usage.samples);
    } catch (e) {
      usage.error = 'unreachable';
      logOnce(`[tmux-web] Claude usage: ${e.message}`);
    }
  })().finally(() => { usage.inflight = null; });
  return usage.inflight;
}
// GET /api/usage -> { now, at, error, fiveHour: { used, resetsAt }, sevenDay, history: [[time, 5-hour %, weekly %], ...] }
//   at: when the newest answer came (null: never, nothing to show); error: why the last try failed, null when it did not.
//   used is a percentage; history covers 7 days, every answer of the last 6 hours and the last one of each half hour before.
async function usageReport(user) {
  if (Date.now() - usage.tried > USAGE_FRESH) await pollUsage();
  const now = Math.floor(Date.now() / 1000);
  const samples = usageSamples();
  const history = [];
  for (const [t, five, week] of samples) {
    if (t < now - 7 * 86400) continue;
    const prev = history.at(-1);
    if (prev && t < now - 6 * 3600 && Math.floor(prev[0] / 1800) === Math.floor(t / 1800)) history[history.length - 1] = [t, five, week];
    else history.push([t, five, week]);
  }
  const last = samples.at(-1);
  return { status: 200, body: { now, at: last?.[0] ?? null, error: usage.error,
    fiveHour: last?.[1] != null ? { used: last[1], resetsAt: last[3] } : null,
    sevenDay: last?.[2] != null ? { used: last[2], resetsAt: last[4] } : null, history, spend: await spendReport(user, last?.[4] ?? null),
    codex: await codexQuota().catch(() => null), gemini: await geminiSpendReport(user) } };
}

// ---- Claude spend: what this account's Claude conversations cost at API list prices, read from their own transcripts
// Every answer in a transcript carries its usage (input, cache writes by lifetime, cache reads, output, speed); priced per model
// that is what the same work would cost on the API. Set against the weekly limit's own history (the answers kept above) it
// also gives a rate: how much of the weekly limit a dollar of it used up, so a conversation's cost reads as a share of the
// week. Transcripts touched in the last 8 days are indexed in the background, a subagent's (<conversation>/subagents/*.jsonl)
// counting for its conversation: only new bytes are read, only lines with a usage or a title are parsed, the same answer
// written as several lines (one per content block) counts once, and the index is kept in TMUX_WEB_SPEND (no text of the
// conversations in it, only times, models, costs, titles and directories) so a restart does not read them all again. Nothing
// is read until someone who may see the usage (maySeeUsage) asks for it.
const SPEND_FILE = process.env.TMUX_WEB_SPEND || path.join(os.homedir(), '.local', 'state', 'tmux-web', 'spend.json');
const SPEND_VERSION = 1; // bump when the prices or the shape of an event change: the index is built again
const SPEND_DAYS = 8;
const SPEND_RECENT = 2 * 3600; // "the last two hours"
const SPEND_EVERY = 60_000;
// $ per million tokens: [model, input, output, cache read]. A cache write costs 1.25x input for 5 minutes, 2x for an hour; fast
// mode doubles everything; Claude Haiku 5.5 costs 5x above 100k prompt tokens. A model not listed is priced as Claude Opus 5.5.
const PRICES = [
  [/fable-5-2|mythos-5-2/, 8, 40, 0.2],
  [/fable-5-1|mythos-5-1/, 10, 50, 0.25],
  [/fable|mythos/, 10, 50, 1],
  [/opus-5-5/, 4, 20, 0.2],
  [/opus-(?:5|4-[5-9])/, 5, 25, 0.5],
  [/opus/, 15, 75, 1.5],
  [/sonnet-5-5/, 2, 10, 0.1],
  [/sonnet-5/, 2, 10, 0.2],
  [/sonnet/, 3, 15, 0.3],
  [/haiku-5-5/, 0.1, 0.5, 0.01],
  [/haiku-4/, 1, 5, 0.1],
  [/haiku/, 0.8, 4, 0.08],
];
const tokens = (n) => (Number.isFinite(n) && n > 0 ? n : 0);
const cents = (v) => Math.round(v * 1e7) / 1e7;
// one answer -> [input, cache writes, cache reads, output] in dollars
function costOf(model, u) {
  const [pin, pout, pread] = PRICES.find(([re]) => re.test(model))?.slice(1) || [4, 20, 0.2];
  const input = tokens(u.input_tokens);
  const read = tokens(u.cache_read_input_tokens);
  const written = tokens(u.cache_creation_input_tokens);
  const hour = Math.min(written, tokens(u.cache_creation?.ephemeral_1h_input_tokens));
  let k = (u.speed === 'fast' ? 2 : 1) / 1e6;
  if (/haiku-5-5/.test(model) && input + read + written > 100_000) k *= 5;
  return [input * pin * k, ((written - hour) * 1.25 + hour * 2) * pin * k, read * pread * k, tokens(u.output_tokens) * pout * k].map(cents);
}
// file -> { ino, offset, tail, size, mtimeMs, cwd, title, recent: [[answer id, event index]], ev: [[time, model, input $,
// writes $, reads $, output $]], chain, pinned }: like the transcript cache, only bytes past `offset` are read and a changed
// `tail` means the file was rewritten. `pinned`: when a session card last asked (kept past 8 days while it does).
const spend = { files: new Map(), models: [], modelIds: new Map(), ready: false, loading: null, scan: null, version: 0, saveTimer: null, wanted: false };
const modelId = (model) => {
  let i = spend.modelIds.get(model);
  if (i === undefined) { i = spend.models.push(model) - 1; spend.modelIds.set(model, i); }
  return i;
};
const freshSpend = () => ({ ino: 0, offset: 0, tail: Buffer.alloc(0), size: -1, mtimeMs: 0, cwd: '', title: '', recent: [], ev: [], chain: Promise.resolve(), pinned: 0 });
function withSpend(file, task) {
  let entry = spend.files.get(file);
  if (!entry) spend.files.set(file, entry = freshSpend());
  const run = entry.chain.then(() => task(entry));
  entry.chain = run.catch(() => {});
  return run;
}
// the conversation a file counts for: its own path without .jsonl, or the one whose subagents/ it is in
const conversationOf = (file) => { const i = file.lastIndexOf(`${path.sep}subagents${path.sep}`); return i >= 0 ? file.slice(0, i) : file.replace(/\.jsonl$/, ''); };
function spendLine(entry, rec) {
  if (!isObject(rec)) return;
  if (rec.type === 'ai-title') { if (typeof rec.aiTitle === 'string' && rec.aiTitle.trim()) entry.title = rec.aiTitle.trim().slice(0, 120); return; }
  const m = rec.message;
  if (rec.type !== 'assistant' || !isObject(m?.usage) || typeof m.model !== 'string' || m.model === '<synthetic>') return;
  const t = Math.round(Date.parse(rec.timestamp) / 1000);
  if (!Number.isFinite(t)) return;
  if (!entry.cwd && typeof rec.cwd === 'string') entry.cwd = rec.cwd.slice(0, 4096);
  const id = String(m.id || rec.requestId || rec.uuid || '');
  const ev = [t, modelId(m.model), ...costOf(m.model, m.usage)];
  // the same answer again (its next content block): the later line has the final usage, the first line's time stands
  const seen = id && entry.recent.find(([k]) => k === id);
  if (seen) { entry.ev[seen[1]] = [entry.ev[seen[1]][0], ...ev.slice(1)]; return; }
  if (id) { entry.recent.push([id, entry.ev.length]); if (entry.recent.length > 64) entry.recent.shift(); }
  entry.ev.push(ev);
}
const SPEND_NEEDLES = [Buffer.from('"usage":{'), Buffer.from('"aiTitle":"')]; // never inside a JSON string, where quotes are escaped
async function advanceSpend(file, entry) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const st = await fh.stat();
    let intact = st.ino === entry.ino && st.size >= entry.offset;
    if (intact && entry.offset) {
      const probe = Buffer.alloc(entry.tail.length);
      const { bytesRead } = await fh.read(probe, 0, probe.length, entry.offset - probe.length);
      intact = bytesRead === probe.length && probe.equals(entry.tail);
    }
    if (!intact) Object.assign(entry, { ino: st.ino, offset: 0, tail: Buffer.alloc(0), cwd: '', title: '', recent: [], ev: [] });
    entry.size = st.size;
    entry.mtimeMs = st.mtimeMs;
    if (st.size === entry.offset) return;
    spend.version++;
    const buf = Buffer.allocUnsafe(Math.min(8 << 20, st.size - entry.offset));
    let pos = entry.offset;
    let carry = Buffer.alloc(0);
    while (pos < st.size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, st.size - pos), pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const end = data.lastIndexOf(10); // only whole lines: Claude may be writing the last one
      const starts = new Set();
      for (const needle of SPEND_NEEDLES) {
        for (let i = data.indexOf(needle); i >= 0 && i < end; i = data.indexOf(needle, data.indexOf(10, i) + 1)) starts.add(data.lastIndexOf(10, i) + 1);
      }
      for (const a of [...starts].sort((x, y) => x - y)) {
        try { spendLine(entry, JSON.parse(data.toString('utf8', a, data.indexOf(10, a)))); } catch { /* not JSON */ }
      }
      carry = Buffer.from(end >= 0 ? data.subarray(end + 1) : data);
      entry.offset = pos - carry.length;
    }
    const tail = Buffer.alloc(Math.min(64, entry.offset));
    await fh.read(tail, 0, tail.length, entry.offset - tail.length);
    entry.tail = tail;
  } finally { await fh.close(); }
}
// bring one file up to date unless its size and time say nothing changed
const touchSpend = (file, pin) => withSpend(file, async (entry) => {
  if (pin) entry.pinned = Date.now();
  let st;
  try { st = await fs.promises.stat(file); } catch { return; }
  if (st.size !== entry.size || st.mtimeMs !== entry.mtimeMs) await advanceSpend(file, entry);
});
// every transcript (and subagent transcript) touched in the last SPEND_DAYS
async function spendCandidates() {
  const since = Date.now() - SPEND_DAYS * 86400_000;
  const files = [];
  let dirs;
  try { dirs = await fs.promises.readdir(CLAUDE_PROJECTS, { withFileTypes: true }); } catch { return files; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(CLAUDE_PROJECTS, d.name);
    let names;
    try { names = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const n of names) {
      if (n.isFile() && n.name.endsWith('.jsonl')) files.push(path.join(dir, n.name));
      else if (n.isDirectory() && SESSION_UUID.test(n.name)) {
        const sub = path.join(dir, n.name, 'subagents');
        try { for (const a of await fs.promises.readdir(sub)) if (a.endsWith('.jsonl')) files.push(path.join(sub, a)); } catch { /* none */ }
      }
    }
  }
  const stats = await Promise.all(files.map((file) => fs.promises.stat(file).then((st) => (st.mtimeMs >= since ? file : null), () => null)));
  return stats.filter(Boolean);
}
function loadSpend() {
  spend.loading ||= (async () => {
    try {
      const saved = JSON.parse(await fs.promises.readFile(SPEND_FILE, 'utf8'));
      if (saved?.v !== SPEND_VERSION || !Array.isArray(saved.models) || !saved.models.every((m) => typeof m === 'string') || !isObject(saved.files)) return;
      saved.models.forEach(modelId);
      const n = spend.models.length;
      for (const [file, s] of Object.entries(saved.files)) {
        if (!isObject(s) || !Array.isArray(s.ev) || !Array.isArray(s.recent) || spend.files.has(file)) continue;
        const ev = s.ev.filter((e) => Array.isArray(e) && e.length === 6 && e.every(Number.isFinite) && e[1] >= 0 && e[1] < n);
        spend.files.set(file, { ...freshSpend(), ino: +s.ino || 0, offset: +s.offset || 0, size: +s.size || -1, mtimeMs: +s.mtimeMs || 0,
          tail: Buffer.from(String(s.tail || ''), 'base64'), cwd: String(s.cwd || ''), title: String(s.title || ''),
          recent: s.recent.filter((r) => Array.isArray(r) && typeof r[0] === 'string' && Number.isInteger(r[1]) && r[1] < ev.length), ev });
      }
    } catch { /* none yet, or unreadable: start over */ }
  })();
  return spend.loading;
}
function saveSpendSoon() {
  if (spend.saveTimer) return;
  spend.saveTimer = setTimeout(() => {
    spend.saveTimer = null;
    const files = {};
    for (const [file, e] of spend.files) {
      if (e.size >= 0) files[file] = { ino: e.ino, offset: e.offset, size: e.size, mtimeMs: e.mtimeMs, tail: e.tail.toString('base64'), cwd: e.cwd, title: e.title, recent: e.recent, ev: e.ev };
    }
    try {
      fs.mkdirSync(path.dirname(SPEND_FILE), { recursive: true, mode: 0o700 });
      const temp = `${SPEND_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ v: SPEND_VERSION, models: spend.models, files }), { mode: 0o600 });
      fs.renameSync(temp, SPEND_FILE);
    } catch (e) { logOnce(`[tmux-web] could not save the spend index: ${e.message}`); }
  }, +process.env.TMUX_WEB_SPEND_SAVE_MS >= 0 && process.env.TMUX_WEB_SPEND_SAVE_MS ? +process.env.TMUX_WEB_SPEND_SAVE_MS : 20_000);
  spend.saveTimer.unref();
}
function scanSpend() {
  spend.wanted = true; // from now on the index is kept up to date every minute
  spend.scan ||= (async () => {
    await loadSpend();
    const before = spend.version;
    const files = await spendCandidates();
    for (const file of files) await touchSpend(file, false).catch(() => {}); // an unreadable file stops only itself
    const listed = new Set(files);
    for (const [file, e] of spend.files) if (!listed.has(file) && Date.now() - e.pinned > 3600_000) { spend.files.delete(file); spend.version++; }
    spend.ready = true;
    if (spend.version !== before) saveSpendSoon();
  })().catch((e) => logOnce(`[tmux-web] spend index: ${e.message}`)).finally(() => { spend.scan = null; });
  return spend.scan;
}

// How much of the weekly limit a dollar used up: between consecutive answers of the usage API in the same weekly window, the
// rise of its percentage against what was spent here meanwhile, over the whole kept history (8 days). Usage of the same
// login elsewhere (another computer, claude.ai) raises the percentage without a cost here, so it reads a little high then.
let rateMemo = { key: '', value: null, at: 0 }; // it hardly moves: worked out again on a new usage answer, else once a minute
const sortedEvents = () => {
  const all = [];
  for (const e of spend.files.values()) for (const ev of e.ev) all.push(ev);
  return all.sort((a, b) => a[0] - b[0]);
};
function weeklyRate() {
  if (!spend.ready) return null;
  const samples = usageSamples();
  const key = `${samples.length}:${samples.at(-1)?.[0]}`;
  if (rateMemo.key === key && Date.now() - rateMemo.at < 60_000) return rateMemo.value;
  const events = sortedEvents();
  const sums = [0];
  for (const ev of events) sums.push(sums.at(-1) + ev[2] + ev[3] + ev[4] + ev[5]);
  const upTo = (t) => { let lo = 0; let hi = events.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (events[mid][0] <= t) lo = mid + 1; else hi = mid; } return sums[lo]; };
  let pct = 0;
  let cost = 0;
  let from = null;
  for (let i = 1; i < samples.length; i++) {
    const [t0, , w0, , r0] = samples[i - 1];
    const [t1, , w1, , r1] = samples[i];
    if (w0 == null || w1 == null || r0 == null || r1 == null || Math.abs(r1 - r0) > 600 || w1 < w0 || t1 - t0 > 6 * 3600) continue;
    pct += w1 - w0;
    cost += upTo(t1) - upTo(t0);
    from ??= t0;
  }
  const value = cost >= 1 && pct >= 2 ? { perDollar: pct / cost, pct: Math.round(pct * 10) / 10, cost: Math.round(cost * 100) / 100, from } : null;
  rateMemo = { key, value, at: Date.now() };
  return value;
}
const weekShare = (cost, rate) => (rate ? Math.round(cost * rate.perDollar * 1000) / 1000 : null);
const sumOf = (ev) => ev[2] + ev[3] + ev[4] + ev[5];
const r4 = (v) => Math.round(v * 1e4) / 1e4;

// A session card's numbers for its conversation (the file and its subagents): { total, recent, pct: [total, recent] | null
// (as shares of the weekly limit, see weeklyRate), since (first answer), step, spark: the last 24 hours in half hours, oldest
// first, the last of them ending now }. Read now, not at the next scan, so the card keeps up with Claude.
async function conversationSpend(file) {
  const key = conversationOf(file);
  const files = [file];
  try { for (const a of await fs.promises.readdir(path.join(key, 'subagents'))) if (a.endsWith('.jsonl')) files.push(path.join(key, 'subagents', a)); } catch { /* none */ }
  await loadSpend(); // what was saved first, so only the new bytes are read
  for (const f of files) await touchSpend(f, true).catch(() => {});
  if (!spend.ready && !spend.scan) scanSpend(); // the weekly rate needs every file
  const now = Math.floor(Date.now() / 1000);
  const step = 1800;
  const spark = new Array(48).fill(0);
  let total = 0;
  let recent = 0;
  let since = null;
  for (const f of files) {
    for (const ev of spend.files.get(f)?.ev || []) {
      const c = sumOf(ev);
      total += c;
      if (ev[0] > now - SPEND_RECENT) recent += c;
      since = since == null ? ev[0] : Math.min(since, ev[0]);
      const i = 47 - Math.floor((now - ev[0]) / step);
      if (i >= 0 && i < 48) spark[i] += c;
    }
  }
  const rate = weeklyRate();
  return { total: r4(total), recent: r4(recent), pct: rate ? [weekShare(total, rate), weekShare(recent, rate)] : null, since, step, spark: spark.map(r4) };
}

// The panel's analysis (part of GET /api/usage): { ready, rate, weekStart, week, recent, pct: [week, recent], hours: {start,
// step, n}, halves: {start, step, n}, groups: [{ label, sub, live, cost, recent, hours: [...], halves: [...] }], kinds: {input,
// write, read, output} by range (day, week), models: { day: [{ model, cost }], week } }. week: spent since the weekly window opened (the last 7 days without
// one); hours: hourly over the last 7 days and a bit (to be bucketed by the page's own clock), halves: the last 24 hours.
// groups: conversations by what they cost in the last 7 days, the biggest 24, the rest summed into one with `rest: n`;
// kinds and models: what the money went on, over the last day and the last 7 days.
// A conversation now open in a tmux session of this account is called by that session's name, when this person may see it;
// one they could not see (someone else's), or a finished one when they may not see the local sessions, goes into the rest.
async function spendReport(user, weekReset) {
  if (!spend.ready) {
    scanSpend();
    await Promise.race([spend.scan, new Promise((resolve) => setTimeout(resolve, 1500))]);
    if (!spend.ready) return { ready: false };
  } else if (!spend.scan) await scanSpend();
  const now = Math.floor(Date.now() / 1000);
  const live = new Map();
  try {
    for (const row of await listRows()) {
      if (!CLAUDE_COMMAND.test(row.command)) continue;
      const file = await paneTranscript(row.paneId, row.panePid, row.cwd).catch(() => null);
      if (file) live.set(conversationOf(file), { name: row.name, visible: !!accessFor(user, row.owner, row.share) });
    }
  } catch { /* no tmux */ }
  const seesAll = !multiUser() || user.admin || personal() || !!accessFor(user, '');
  const weekStart = weekReset != null && weekReset > now ? weekReset - 7 * 86400 : now - 7 * 86400;
  const hourEnd = Math.ceil((now + 1) / 3600) * 3600;
  const hours = { start: hourEnd - 172 * 3600, step: 3600, n: 172 };
  const halves = { start: now - 48 * 1800, step: 1800, n: 48 };
  const from = Math.min(hours.start, weekStart);
  const groups = new Map();
  const kinds = { day: [0, 0, 0, 0], week: [0, 0, 0, 0] };
  const models = { day: new Map(), week: new Map() };
  let week = 0;
  let recent = 0;
  for (const [file, e] of spend.files) {
    const key = conversationOf(file);
    let g = groups.get(key);
    if (g && file === `${key}.jsonl`) Object.assign(g, { title: e.title || g.title, cwd: e.cwd || g.cwd });
    for (const ev of e.ev) {
      if (ev[0] < from) continue;
      const c = sumOf(ev);
      if (!g) groups.set(key, g = { key, title: e.title && file === `${key}.jsonl` ? e.title : '', cwd: e.cwd, cost: 0, recent: 0, hours: new Array(hours.n).fill(0), halves: new Array(halves.n).fill(0) });
      if (ev[0] >= weekStart) week += c;
      if (ev[0] > now - SPEND_RECENT) { recent += c; g.recent += c; }
      const h = Math.floor((ev[0] - hours.start) / 3600);
      if (h >= 0 && h < hours.n) g.hours[h] += c;
      const half = Math.floor((ev[0] - halves.start) / 1800);
      if (half >= 0 && half < halves.n) g.halves[half] += c;
      if (ev[0] > now - 7 * 86400) g.cost += c;
      for (const [range, span] of [['day', 86400], ['week', 7 * 86400]]) {
        if (ev[0] <= now - span) continue;
        for (let k = 0; k < 4; k++) kinds[range][k] += ev[2 + k];
        const model = spend.models[ev[1]];
        models[range].set(model, (models[range].get(model) || 0) + c);
      }
    }
  }
  // untitled conversations that are not open anywhere (mostly `claude -p` runs) count together per directory
  const merged = new Map();
  for (const g of groups.values()) {
    if (g.cost <= 0 && g.recent <= 0 && !g.hours.some(Boolean)) continue;
    const main = spend.files.get(`${g.key}.jsonl`); // a subagent's file may come first, or the conversation itself be older
    const open = live.get(g.key);
    const title = main?.title || g.title;
    const cwd = main?.cwd || g.cwd;
    const key = open || title ? g.key : `dir:${cwd}`;
    const m = merged.get(key);
    if (!m) { merged.set(key, { ...g, title, cwd, open, runs: 1 }); continue; }
    m.runs++;
    m.cost += g.cost;
    m.recent += g.recent;
    g.hours.forEach((v, i) => { m.hours[i] += v; });
    g.halves.forEach((v, i) => { m.halves[i] += v; });
  }
  const home = os.homedir();
  const named = [];
  const rest = { label: '', sub: '', live: false, rest: 0, cost: 0, recent: 0, hours: new Array(hours.n).fill(0), halves: new Array(halves.n).fill(0) };
  for (const g of [...merged.values()].sort((a, b) => b.cost - a.cost || b.recent - a.recent)) {
    const where = g.cwd === home ? '~' : g.cwd.startsWith(`${home}/`) ? `~${g.cwd.slice(home.length)}` : g.cwd;
    if (!(g.open ? g.open.visible : seesAll) || named.length >= 24) {
      rest.rest += g.runs;
      rest.cost += g.cost;
      rest.recent += g.recent;
      g.hours.forEach((v, i) => { rest.hours[i] += v; });
      g.halves.forEach((v, i) => { rest.halves[i] += v; });
      continue;
    }
    const label = g.open ? g.open.name : g.title || path.basename(g.cwd) || 'Claude';
    const sub = g.open ? g.title || where : g.title ? where : `${where}${g.runs > 1 ? ` · ${g.runs} conversations` : ''}`;
    named.push({ label, sub, live: !!g.open, cost: r4(g.cost), recent: r4(g.recent), hours: g.hours.map(r4), halves: g.halves.map(r4) });
  }
  if (rest.rest) named.push({ ...rest, cost: r4(rest.cost), recent: r4(rest.recent), hours: rest.hours.map(r4), halves: rest.halves.map(r4) });
  const rate = weeklyRate();
  return { ready: true, rate, weekStart, week: r4(week), recent: r4(recent), pct: rate ? [weekShare(week, rate), weekShare(recent, rate)] : null, hours, halves,
    groups: named, kinds: Object.fromEntries(Object.entries(kinds).map(([range, k]) => [range, { input: r4(k[0]), write: r4(k[1]), read: r4(k[2]), output: r4(k[3]) }])),
    models: Object.fromEntries(Object.entries(models).map(([range, m]) => [range, [...m].sort((a, b) => b[1] - a[1]).map(([model, cost]) => ({ model, cost: r4(cost) }))])) };
}


// ---- Gemini spend (gemini.mjs indexes agy's conversations): counted apart from Claude's, since it is another account with its
// own limits, which agy does not let us read. There is therefore no share of a limit, only dollars at Google's API list prices
// and tokens. A card's numbers have the shape of Claude's (pct null). The panel's (GET /api/usage `gemini`): { ready, weekStart,
// week, recent, hours, halves, groups, kinds: { input, read, output, thinking } by range, models by range, tokens by range,
// conversations: how many ran in the last 7 days }, null when agy has never run here; groups as for Claude: open in a tmux session -> the session's name, else the
// title agy gave it, untitled runs (`agy -p`) together per directory (a temporary directory's random part left out).
let geminiWanted = false;
const gsum = (ev) => ev[2] + ev[3] + ev[4] + ev[5];
async function geminiCardSpend(id) {
  geminiWanted = true;
  const events = await geminiConversationEvents(id, SPEND_DAYS);
  const now = Math.floor(Date.now() / 1000);
  const step = 1800;
  const spark = new Array(48).fill(0);
  let total = 0;
  let recent = 0;
  let since = null;
  for (const ev of events) {
    const c = gsum(ev);
    total += c;
    if (ev[0] > now - SPEND_RECENT) recent += c;
    since = since == null ? ev[0] : Math.min(since, ev[0]);
    const i = 47 - Math.floor((now - ev[0]) / step);
    if (i >= 0 && i < 48) spark[i] += c;
  }
  return { total: r4(total), recent: r4(recent), pct: null, since, step, spark: spark.map(r4), tokens: events.reduce((a, ev) => a + ev[6], 0) };
}
async function geminiSpendReport(user) {
  if (!fs.existsSync(path.join(GEMINI_DIR, 'conversations'))) return null; // agy has never run in this account
  geminiWanted = true;
  if (!gspend.ready) {
    scanGeminiSpend(SPEND_DAYS);
    await Promise.race([gspend.scan, new Promise((resolve) => setTimeout(resolve, 1500))]);
    if (!gspend.ready) return { ready: false, quota: geminiQuota() };
  } else if (!gspend.scan) await scanGeminiSpend(SPEND_DAYS);
  const now = Math.floor(Date.now() / 1000);
  const info = await geminiSummaries();
  const live = new Map();
  try {
    for (const row of await listRows()) {
      if (agentOf(row.command) !== 'gemini') continue;
      const conv = await geminiPaneConversation(row.panePid, row.cwd).catch(() => null);
      if (conv) live.set(conv.id, { name: row.name, visible: !!accessFor(user, row.owner, row.share) });
    }
  } catch { /* no tmux */ }
  const seesAll = !multiUser() || user.admin || personal() || !!accessFor(user, '');
  const weekStart = now - 7 * 86400;
  const hourEnd = Math.ceil((now + 1) / 3600) * 3600;
  const hours = { start: hourEnd - 172 * 3600, step: 3600, n: 172 };
  const halves = { start: now - 48 * 1800, step: 1800, n: 48 };
  const from = Math.min(hours.start, weekStart);
  const rootOf = (id) => { let cur = id; for (let i = 0; i < 8 && info.get(cur)?.parent && info.has(info.get(cur).parent); i++) cur = info.get(cur).parent; return cur; };
  const groups = new Map();
  const kinds = { day: [0, 0, 0, 0], week: [0, 0, 0, 0] };
  const tokens = { day: 0, week: 0 };
  const models = { day: new Map(), week: new Map() };
  let week = 0;
  let recent = 0;
  const conversations = new Set();
  for (const [id, e] of gspend.dbs) {
    const key = rootOf(id);
    for (const ev of e.ev) {
      if (ev[0] < from) continue;
      const c = gsum(ev);
      let g = groups.get(key);
      if (!g) groups.set(key, g = { key, cost: 0, recent: 0, hours: new Array(hours.n).fill(0), halves: new Array(halves.n).fill(0) });
      if (ev[0] >= weekStart) { week += c; conversations.add(key); }
      if (ev[0] > now - SPEND_RECENT) { recent += c; g.recent += c; }
      const h = Math.floor((ev[0] - hours.start) / 3600);
      if (h >= 0 && h < hours.n) g.hours[h] += c;
      const half = Math.floor((ev[0] - halves.start) / 1800);
      if (half >= 0 && half < halves.n) g.halves[half] += c;
      if (ev[0] > now - 7 * 86400) g.cost += c;
      for (const [range, span] of [['day', 86400], ['week', 7 * 86400]]) {
        if (ev[0] <= now - span) continue;
        for (let k = 0; k < 4; k++) kinds[range][k] += ev[2 + k];
        tokens[range] += ev[6];
        const model = gspend.models[ev[1]];
        models[range].set(model, (models[range].get(model) || 0) + c);
      }
    }
  }
  const home = os.homedir();
  const merged = new Map();
  for (const g of groups.values()) {
    const s = info.get(g.key) || {};
    const open = live.get(g.key);
    const cwd = s.cwd || '';
    // a temporary directory (mkdtemp's 8 random characters under /tmp) counts as one directory, e.g. /tmp/score-gemini-call-*/work
    const key = open || s.title ? g.key : `dir:${/^\/(?:var\/)?tmp\//.test(cwd) ? cwd.replace(/-[A-Za-z0-9_]{8}(?=\/|$)/g, '-*') : cwd}`;
    const m = merged.get(key);
    if (!m) { merged.set(key, { ...g, title: s.title || '', preview: s.preview || '', cwd: key.startsWith('dir:') ? key.slice(4) : cwd, open, runs: 1 }); continue; }
    m.runs++;
    m.cost += g.cost;
    m.recent += g.recent;
    g.hours.forEach((v, i) => { m.hours[i] += v; });
    g.halves.forEach((v, i) => { m.halves[i] += v; });
  }
  const named = [];
  const rest = { label: '', sub: '', live: false, rest: 0, cost: 0, recent: 0, hours: new Array(hours.n).fill(0), halves: new Array(halves.n).fill(0) };
  for (const g of [...merged.values()].sort((a, b) => b.cost - a.cost || b.recent - a.recent)) {
    const where = g.cwd === home ? '~' : g.cwd.startsWith(`${home}/`) ? `~${g.cwd.slice(home.length)}` : g.cwd;
    if (!(g.open ? g.open.visible : seesAll) || named.length >= 24) {
      rest.rest += g.runs;
      rest.cost += g.cost;
      rest.recent += g.recent;
      g.hours.forEach((v, i) => { rest.hours[i] += v; });
      g.halves.forEach((v, i) => { rest.halves[i] += v; });
      continue;
    }
    // a short first message names an untitled conversation; a long prompt (`agy -p "You are worker …"`) only describes it
    const short = g.runs === 1 && g.preview && g.preview.length <= 48 ? g.preview : '';
    const label = g.open ? g.open.name : g.title || short || path.basename(g.cwd) || 'Gemini';
    const sub = g.open ? g.title || g.preview || where : g.title || short ? where : `${where}${g.runs > 1 ? ` · ${g.runs} conversations` : g.preview ? ` · ${g.preview}` : ''}`;
    named.push({ label, sub, live: !!g.open, cost: r4(g.cost), recent: r4(g.recent), hours: g.hours.map(r4), halves: g.halves.map(r4) });
  }
  if (rest.rest) named.push({ ...rest, cost: r4(rest.cost), recent: r4(rest.recent), hours: rest.hours.map(r4), halves: rest.halves.map(r4) });
  return { ready: true, quota: geminiQuota(), weekStart, week: r4(week), recent: r4(recent), hours, halves, groups: named, conversations: conversations.size, tokens,
    kinds: Object.fromEntries(Object.entries(kinds).map(([range, k]) => [range, { input: r4(k[0]), read: r4(k[1]), output: r4(k[2]), thinking: r4(k[3]) }])),
    models: Object.fromEntries(Object.entries(models).map(([range, m]) => [range, [...m].sort((a, b) => b[1] - a[1]).map(([model, cost]) => ({ model, cost: r4(cost) }))])) };
}

// ---- side branches (branch.mjs): the Read view's Ask panel. The main conversation as a branch sees it: which agent and
// conversation, where it runs, and `stamp`, "<file>:<items>" exactly as the transcript route names them (file, total), so the
// page can tell by itself that the main conversation has moved on since the branch started.
async function branchMain(id, instance) {
  const f = await agentFacts(id, instance);
  if (f.status) return f;
  const items = await conversationItems(f);
  let file;
  let model = '';
  let { cwd } = f;
  if (f.agent === 'claude') {
    file = path.basename(f.record, '.jsonl');
    const rec = await paneConversation(f.pane, f.panePid).catch(() => null);
    if (rec?.cwd && isDir(rec.cwd)) cwd = rec.cwd; // Claude finds a conversation by the folder it was started in
    model = (await claudeContext(f.record))?.model || '';
  } else if (f.agent === 'codex') file = f.conversation;
  else file = `${f.conversation}.${(await geminiTranscript(f.conversation)).gen}`;
  return { ...f, cwd, model, total: items.length, stamp: `${file}:${items.length}` };
}
async function branchHandoff(f) {
  return handoffMarkdown(f, await conversationItems(f)).replace('written out when this session switched agents', 'written out for a side branch (the Ask panel); the main conversation goes on without it');
}
async function sessionAlive(id, instance) {
  try { return (await tmux(['display-message', '-p', '-t', id, '#{session_id}\t#{pid}:#{session_created}'])).trim() === `${id}\t${instance}`; } catch (e) { return !missingTarget(e); }
}
const branches = createBranches({
  stateFile: process.env.TMUX_WEB_BRANCHES || path.join(os.homedir(), '.local', 'state', 'tmux-web', 'branches.json'),
  claudeBin: CLAUDE_BIN, agyBin: AGY_BIN, handoffDir: HANDOFF_DIR, claudeProjects: CLAUDE_PROJECTS,
  claudeHome: process.env.TMUX_WEB_CLAUDE_HOME || path.dirname(CLAUDE_PROJECTS),
  idleMs: (+process.env.TMUX_WEB_BRANCH_IDLE || 600) * 1000, turnMs: (+process.env.TMUX_WEB_BRANCH_TURN || 1200) * 1000,
  main: branchMain, handoff: branchHandoff, alive: sessionAlive,
});
// GET  /api/sessions/:id/branch?instance=&gen=&rev=  -> what changed in the panel since (gen, rev)
// POST /api/sessions/:id/branch { instance, text, quote, action: ask|meaning|why, agent: main|claude|gemini, model, effort, style }
// POST /api/sessions/:id/branch/stop { instance }    DELETE /api/sessions/:id/branch { instance } (deletes the branch now)
async function branchRoute(req, id, view, query) {
  if (req.method === 'GET') {
    const instance = query.get('instance') || '';
    if (!SESSION_INSTANCE.test(instance)) return { status: 400, body: { error: 'invalid session identity' } };
    return branches.get(id, instance, +query.get('gen') || 0, +query.get('rev') || 0);
  }
  const input = await readMutation(req, 64 << 10);
  if (input.status) return input;
  const { instance } = input.data;
  if (typeof instance !== 'string' || !SESSION_INSTANCE.test(instance)) return { status: 400, body: { error: 'invalid session identity' } };
  if (!(await sessionAlive(id, instance))) return gone;
  if (view === 'branch/stop') return branches.stop(id, instance);
  if (req.method === 'DELETE') return branches.drop(id, instance);
  return branches.ask(id, instance, input.data);
}

// POST /api/files/check { paths: [...], from } -> { home, files: { asked: { path, name, kind, ext, size } | { dir: path } | null } }
// Which of the paths a conversation mentions are files here (the Read view turns those into links). Paths as in
// /api/files/view: absolute, ~/..., or relative to that session's folder; ":42" or "#L42" after one is left out. At most 120.
async function checkFiles(req, user) {
  const input = await readMutation(req, 64 << 10);
  if (input.status) return input;
  const { paths, from } = input.data;
  if (!Array.isArray(paths) || paths.length > 120 || paths.some((p) => !fileText(p))) return { status: 400, body: { error: 'invalid paths' } };
  const home = os.homedir();
  const base = typeof from === 'string' && SESSION_ID.test(from) ? await sessionDir(user, from) : null;
  const files = {};
  await Promise.all(paths.map(async (asked) => {
    let target = asked.trim().replace(/^file:\/\/(?:localhost)?/i, '').replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, '');
    if (target === '~' || target.startsWith('~/')) target = home + target.slice(1);
    if (!path.isAbsolute(target)) { if (!base) { files[asked] = null; return; } target = path.join(base, target); }
    target = path.resolve(target);
    try {
      const st = await fs.promises.stat(target);
      if (st.isDirectory()) { files[asked] = { dir: target }; return; }
      if (!st.isFile()) { files[asked] = null; return; }
      const ext = extOf(target);
      files[asked] = { path: target, name: path.basename(target), kind: KIND_OF_EXT.get(ext) || (DOWNLOAD_EXT.has(ext) ? 'binary' : await sniffKind(target)), ext, size: st.size };
    } catch { files[asked] = null; }
  }));
  return { status: 200, body: { home, files } };
}
const DOWNLOAD_EXT = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf', 'pages', 'numbers', 'key', 'zip', 'gz', 'tgz', 'xz', 'bz2', 'zst', '7z', 'rar', 'tar',
  'epub', 'mobi', 'dmg', 'iso', 'exe', 'msi', 'deb', 'rpm', 'apk', 'bin', 'so', 'o', 'a', 'whl', 'jar', 'class', 'wasm', 'npy', 'npz', 'pt', 'pth', 'ckpt', 'safetensors', 'onnx', 'h5', 'mat', 'sqlite', 'db']);

// ---- HTTP
function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

const sendJson = (res, result) => send(res, result.status, JSON.stringify(result.body), 'application/json');
const deny = (res, auth) => (auth.json ? sendJson(res, { status: auth.status, body: { error: auth.reason } }) : send(res, auth.status, auth.reason));

// POST /api/client-note { what, detail } -> { ok }: one line from the page into this service's log, for how a phone's browser
// behaves where this machine cannot test it (the share sheet of the viewer's Save). Plain text, short, at most 30 a minute.
let noteBudget = { at: 0, left: 30 };
async function clientNote(req, user) {
  const input = await readMutation(req, 2048);
  if (input.status) return input;
  const now = Date.now();
  if (now - noteBudget.at > 60_000) noteBudget = { at: now, left: 30 };
  if (noteBudget.left-- <= 0) return { status: 429, body: { error: 'too many notes' } };
  const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, n);
  console.log(`[tmux-web] page note (${user.email}): ${clean(input.data.what, 40)}: ${clean(input.data.detail, 400)} [${clean(req.headers['user-agent'], 200)}]`);
  return { status: 200, body: { ok: true } };
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname, searchParams } = new URL(req.url, 'http://local');
    const auth = await authorize(req);
    if (!auth.ok) return deny(res, auth);
    const { user } = auth;
    if (pathname === '/verify') {
      const forwarded = req.headers['x-forwarded-uri'];
      const result = typeof forwarded === 'string' ? await verifyTerminal(user, forwarded) : { status: 200 };
      return result.status === 200 ? send(res, 200, 'ok') : send(res, result.status, result.reason);
    }
    if (pathname === '/api/me' && req.method === 'GET') return sendJson(res, { status: 200, body: await whoAmI(user) });
    // a person's preferences and the account switches live with the home account; the page asks for them there
    if (pathname === '/api/prefs' && req.method === 'GET') return sendJson(res, { status: 200, body: { prefs: prefsOf(readPrefs(), user.email) } });
    if (pathname === '/api/prefs' && req.method === 'PUT') return sendJson(res, await savePrefs(req, user));
    if (pathname === '/api/sent' && req.method === 'GET') return sendJson(res, { status: 200, body: { sent: sentOf(readSent(), user.email) } });
    if (pathname === '/api/sent' && req.method === 'POST') return sendJson(res, await saveSent(req, user));
    if (pathname === '/api/voice/key') {
      if (req.method !== 'POST') return send(res, 405, 'method not allowed');
      const input = await readMutation(req, 256); // from this site's own page only
      return sendJson(res, input.status ? input : await voiceKey(user));
    }
    if (pathname === '/api/voice/usage' && req.method === 'GET') {
      if (!maySeeUsage(user)) return sendJson(res, { status: 403, body: { error: 'not shown to this person' } });
      return sendJson(res, await voiceUsage(searchParams.get('fresh') === '1'));
    }
    if (pathname === '/api/client-note') return req.method === 'POST' ? sendJson(res, await clientNote(req, user)) : send(res, 405, 'method not allowed');
    if (pathname === '/api/accounts' && req.method === 'GET') return sendJson(res, { status: 200, body: await accountStates(user) });
    const account = /^\/api\/accounts\/([^/]+)$/.exec(pathname);
    if (account) {
      if (req.method !== 'PUT') return send(res, 405, 'method not allowed');
      return sendJson(res, await switchAccount(req, user, account[1]));
    }
    // everything else is this account's sessions and files
    if (!mayEnter(user)) return sendJson(res, { status: 403, body: { error: `this is the ${ACCOUNT} account`, account: user.account } });
    if (pathname === '/api/sessions' && req.method === 'GET') {
      const specs = ownerSpecs(user, searchParams);
      const sessions = await listSessions(user, specs, searchParams.get('preview') === '0');
      return sendJson(res, { status: 200, body: { now: Math.floor(Date.now() / 1000), account: ACCOUNT, owners: specs, sessions } });
    }
    if (pathname === '/api/sessions' && req.method === 'POST') return sendJson(res, await createSession(req, user));
    if (pathname === '/api/usage' && req.method === 'GET') {
      if (!maySeeUsage(user)) return sendJson(res, { status: 403, body: { error: 'Claude usage is not shown to this person' } });
      return sendJson(res, await usageReport(user));
    }
    if (pathname === '/api/scratch' && req.method === 'POST') return sendJson(res, await createScratch(req, user));
    if (pathname === '/api/scratch' && req.method === 'GET') return sendJson(res, await listScratch(user));
    if (pathname === '/api/files' && req.method === 'GET') return sendJson(res, await listFiles(user, searchParams));
    if (pathname === '/api/files' && req.method === 'POST') return sendJson(res, await changeFiles(req));
    if (pathname === '/api/files/view') return req.method === 'GET' ? sendJson(res, await viewFile(user, searchParams)) : send(res, 405, 'method not allowed');
    if (pathname === '/api/files/raw') return ['GET', 'HEAD'].includes(req.method) ? sendRaw(req, res, searchParams) : send(res, 405, 'method not allowed');
    if (pathname === '/api/files/check') return req.method === 'POST' ? sendJson(res, await checkFiles(req, user)) : send(res, 405, 'method not allowed');
    if (pathname === '/api/branch/options') return req.method === 'GET' ? sendJson(res, await branches.options()) : send(res, 405, 'method not allowed');
    // every /api/sessions/:id... route: id syntax, method, then what this person may do with that session, and only then the body
    const sub = /^\/api\/sessions\/([^/]+)(?:\/(input|history|transcript|share|stash|fork|switch|branch|branch\/stop))?$/.exec(pathname);
    if (sub) {
      const view = sub[2];
      const methods = ['input', 'stash', 'fork', 'switch', 'branch/stop'].includes(view) ? ['POST'] : view === 'share' ? ['PUT'] : view === 'branch' ? ['GET', 'POST', 'DELETE'] : view ? ['GET'] : ['PATCH', 'DELETE'];
      if (!methods.includes(req.method)) return send(res, 405, 'method not allowed');
      let id;
      try { id = decodeURIComponent(sub[1]); } catch { return send(res, 400, 'invalid session id'); }
      if (!SESSION_ID.test(id)) return view ? sendJson(res, { status: 400, body: { error: 'invalid session id' } }) : sendJson(res, await changeSession(req, id));
      if (view === 'share') {
        const r = await resolveAccess(user, id);
        if (r.status) return sendJson(res, r);
        if (r.access !== 'full') return sendJson(res, { status: 403, body: { error: `read-only: this session belongs to ${displayName(r.owner)}` } });
        return sendJson(res, await shareSession(req, id, r.owner));
      }
      const refused = await gate(user, id, view === 'history' || view === 'transcript' || (view === 'branch' && req.method === 'GET') ? 'view' : 'full');
      if (refused) return sendJson(res, refused);
      if (view === 'input') return sendJson(res, await sessionInput(req, id));
      if (view === 'stash') return sendJson(res, await stashSession(req, user, id));
      if (view === 'fork') return sendJson(res, await forkSession(req, user, id));
      if (view === 'switch') return sendJson(res, await switchSession(req, user, id));
      if (view === 'branch' || view === 'branch/stop') return sendJson(res, await branchRoute(req, id, view, searchParams));
      if (view) return sendJson(res, await (view === 'history' ? sessionHistory : sessionTranscript)(id, searchParams));
      return sendJson(res, await changeSession(req, id));
    }
    if (pathname === '/api/stash' && req.method === 'GET') return sendJson(res, { status: 200, body: { stash: stashFor(user).sort((a, b) => b.at - a.at).map(stashView) } });
    const stashed = /^\/api\/stash\/([^/]+)(?:\/(resume|fork))?$/.exec(pathname);
    if (stashed) {
      const [, sid, act] = stashed;
      if (!(act ? ['POST'] : ['PATCH', 'DELETE']).includes(req.method)) return send(res, 405, 'method not allowed');
      if (!STASH_ID.test(sid)) return sendJson(res, { status: 404, body: { error: 'not in the stash' } });
      if (act) return sendJson(res, act === 'resume' ? await resumeStash(req, user, sid) : await forkStash(req, user, sid));
      return sendJson(res, req.method === 'PATCH' ? await renameStash(req, user, sid) : await forgetStash(req, user, sid));
    }
    if (pathname === '/api/uploads' && req.method === 'POST') return sendJson(res, await startUpload(req, user));
    const upload = /^\/api\/uploads\/([^/]+)(\/done)?$/.exec(pathname);
    if (upload) {
      if (!(upload[2] ? ['POST'] : ['PUT', 'DELETE']).includes(req.method)) return send(res, 405, 'method not allowed');
      if (!UPLOAD_ID.test(upload[1])) return sendJson(res, { status: 404, body: { error: 'upload not found' } });
      if (upload[2]) return sendJson(res, await finishUpload(req, user, upload[1]));
      return sendJson(res, req.method === 'PUT' ? await uploadPiece(req, user, upload[1], searchParams) : cancelUpload(req, user, upload[1]));
    }
    if (['/api/sessions', '/api/stash', '/api/me', '/api/prefs', '/api/accounts', '/api/uploads', '/api/usage', '/api/scratch', '/api/files', '/verify'].includes(pathname)) return send(res, 405, 'method not allowed');
    return send(res, 404, 'not found');
  } catch (e) {
    console.error('[tmux-web] handler error:', e.message);
    return send(res, 500, 'internal error');
  }
});

sweepUploads();
setInterval(sweepUploads, 3600_000).unref();
setTimeout(pollUsage, 3000).unref();
setInterval(() => { if (spend.wanted) scanSpend(); if (geminiWanted) scanGeminiSpend(SPEND_DAYS); }, SPEND_EVERY).unref(); // started by the first request that wants it
setInterval(pollUsage, USAGE_EVERY).unref();
setInterval(sweepScratch, Math.min(60_000, SCRATCH_IDLE * 500)).unref();
fs.mkdirSync(path.dirname(SOCK), { recursive: true, mode: 0o700 });
fs.rmSync(SOCK, { force: true });
server.listen(SOCK, () => {
  fs.chmodSync(SOCK, SOCK_MODE); // 660 when the front door runs as another user and gets in through the directory's group
  console.error(`[tmux-web] api for account ${ACCOUNT} listening on ${SOCK}; access ${TEAM && AUD ? `enforced for ${ISSUER}` : 'NOT CONFIGURED (all requests refused)'}`);
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { server.close(); branches.close(); fs.rmSync(SOCK, { force: true }); process.exit(0); });
}
