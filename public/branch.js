// The Read view's Ask panel: questions about the conversation go to a side branch of it (branch.mjs on the server).
// Select text in the conversation and a small bar offers 问AI (the text goes into the panel as a quote, you write the
// question), 什么意思 and 为什么 (asked at once). The panel docks on the right of a wide screen and covers the view on a phone.
// It shows the branch's questions and answers (rendered like the conversation: Markdown, math, mermaid, file links), streaming
// while the agent writes, and offers the agent (Claude or agy), model, effort and answer style. term.js calls
// window.tmuxBranch(deps) once and hands over what it already has (the renderer, the session, the main conversation's state).
window.tmuxBranch = (deps) => {
  const { dialog, output, coarse, session, main, libs } = deps;
  const $ = (id) => document.getElementById(id);
  const $side = $('side');
  const $pop = $('sel-pop');
  const $log = $('side-log');
  const $scroll = $('side-scroll');
  const $empty = $('side-empty');
  const $input = $('side-input');
  const $send = $('side-send');
  const $stop = $('side-stop');
  const $quote = $('side-quote');
  const $quoteText = $('side-quote-text');
  const $state = $('side-state');
  const $stale = $('side-stale');
  const $error = $('side-error');
  const $opts = $('side-opts');
  const $gear = $('side-gear');
  const $gearText = $('side-gear-text');
  const $style = $('side-style');
  const $agent = $('side-agent');
  const $model = $('side-model');
  const $effort = $('side-effort');
  const $new = $('side-new');
  const $toggle = $('text-ask');
  const enc = encodeURIComponent;
  const make = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const timeout = (ms) => (AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);

  const st = { open: false, available: false, gen: 0, rev: 0, entries: [], nodes: [], running: false, alive: false, base: null, agent: null,
    timer: null, quote: '', sending: false, options: null, polling: false };

  // ---- settings: per person (the server's prefs, `branch.*`), this browser's copy first
  const DEFAULTS = { agent: 'main', claudeModel: 'same', geminiModel: 'default', effort: 'medium', style: 'concise' };
  const settings = { ...DEFAULTS };
  const local = (k) => { try { return localStorage.getItem(`tmuxweb.branch.${k}`); } catch { return null; } };
  for (const k of Object.keys(DEFAULTS)) settings[k] = local(k) || DEFAULTS[k];
  let prefsLoaded = false;
  async function loadPrefs() {
    if (prefsLoaded) return;
    prefsLoaded = true;
    try {
      const res = await fetch('/api/prefs', { credentials: 'same-origin', cache: 'no-store', signal: timeout(10000) });
      if (!res.ok) return;
      const { prefs = {} } = await res.json();
      for (const k of Object.keys(DEFAULTS)) {
        const v = prefs[`branch.${k}`];
        if (typeof v === 'string' && v) { settings[k] = v; try { localStorage.setItem(`tmuxweb.branch.${k}`, v); } catch { /* private mode */ } }
      }
      showSettings();
    } catch { /* this browser's copy stands */ }
  }
  function setSetting(k, v) {
    settings[k] = v;
    try { localStorage.setItem(`tmuxweb.branch.${k}`, v); } catch { /* private mode */ }
    fetch('/api/prefs', { method: 'PUT', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prefs: { [`branch.${k}`]: v } }) }).catch(() => {});
    showSettings();
  }
  const mainAgent = () => main()?.agent || 'claude';
  const sideAgent = () => (settings.agent === 'claude' || settings.agent === 'gemini' ? settings.agent : mainAgent());
  const agentLabel = (a) => (a === 'gemini' ? 'agy' : 'Claude');
  const STYLE_LABELS = { chat: '对话', concise: '简洁', detailed: '直观详细', teach: '教学级' };
  const ACTION_LABELS = { meaning: '什么意思？', why: '为什么？' };

  async function loadOptions() {
    if (st.options) return;
    try {
      const res = await fetch('api/branch/options', { credentials: 'same-origin', cache: 'no-store', signal: timeout(15000) });
      if (res.ok) st.options = await res.json();
    } catch { /* the built-in lists below */ }
    showSettings();
  }
  function fillSelect(select, items, value) {
    select.replaceChildren(...items.map(([v, label]) => { const o = make('option', null, label); o.value = v; return o; }));
    if (!items.some(([v]) => v === value) && value) { const o = make('option', null, value); o.value = value; select.append(o); }
    select.value = value;
  }
  function showSettings() {
    for (const b of $style.querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.style === settings.style));
    const ma = mainAgent();
    fillSelect($agent, [['main', `同主对话（${agentLabel(ma)}）`], ['claude', 'Claude'], ['gemini', 'agy (Gemini)']], settings.agent);
    const a = sideAgent();
    if (a === 'claude') {
      const list = st.options?.claude?.map((m) => [m.id, m.label]) || [['opus', 'Opus 5.5'], ['sonnet', 'Sonnet 5.5'], ['haiku', 'Haiku 5.5'], ['claude-fable-5-2', 'Fable 5.2']];
      fillSelect($model, [['same', ma === 'claude' ? '同主对话的模型' : 'Claude 默认模型'], ...list], settings.claudeModel);
    } else {
      const list = st.options?.gemini?.map((m) => [m.id, m.label]) || [];
      fillSelect($model, [['default', 'agy 默认模型'], ...list], settings.geminiModel);
    }
    fillSelect($effort, [['default', 'effort 默认'], ...(st.options?.efforts || ['low', 'medium', 'high', 'xhigh', 'max']).map((e) => [e, `effort ${e}`])], settings.effort);
    const model = a === 'claude' ? settings.claudeModel : settings.geminiModel;
    const modelText = $model.selectedOptions[0]?.textContent || model;
    const modelShort = model === 'same' ? (ma === 'claude' ? '同主模型' : '默认模型') : model === 'default' ? '默认模型' : modelText.replace(/^Claude |^Gemini 4 /, '');
    $gearText.textContent = `${agentLabel(a)} · ${modelShort} · ${settings.effort === 'default' ? 'effort 默认' : settings.effort}`;
  }
  function request() {
    const a = sideAgent();
    const model = a === 'claude' ? settings.claudeModel : settings.geminiModel;
    return { agent: settings.agent, model: model === 'same' || model === 'default' ? '' : model, effort: settings.effort === 'default' ? '' : settings.effort, style: settings.style };
  }
  $style.addEventListener('click', (e) => { const b = e.target.closest('button[data-style]'); if (b) setSetting('style', b.dataset.style); });
  $agent.addEventListener('change', () => setSetting('agent', $agent.value));
  $model.addEventListener('change', () => setSetting(sideAgent() === 'claude' ? 'claudeModel' : 'geminiModel', $model.value));
  $effort.addEventListener('change', () => setSetting('effort', $effort.value));
  $gear.addEventListener('click', () => {
    $opts.hidden = !$opts.hidden;
    $gear.setAttribute('aria-expanded', String(!$opts.hidden));
  });

  // ---- the log
  const nearBottom = () => $scroll.scrollHeight - $scroll.scrollTop - $scroll.clientHeight < 80;
  const toBottom = () => { $scroll.scrollTop = $scroll.scrollHeight; };
  const fmtMs = (ms) => (ms == null ? '' : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`);
  function renderEntry(e) {
    if (e.k === 'q') {
      const box = make('div', 'sq');
      if (e.quote) box.append(make('div', 'sq-quote', e.quote));
      box.append(make('div', 'sq-text', e.text || ACTION_LABELS[e.action] || ''));
      const meta = [STYLE_LABELS[e.style], e.agent === 'gemini' ? 'agy' : null, e.model, e.effort].filter(Boolean).join(' · ');
      if (meta) box.append(make('div', 'sq-meta', meta));
      return box;
    }
    if (e.k === 'a') {
      const body = make('div', `sa${e.live ? ' live' : ''}`);
      if (libs.ready()) {
        try { body.classList.add('md'); body.innerHTML = libs.markdown(e.text || ''); } catch { body.classList.remove('md'); body.textContent = e.text; }
      } else body.textContent = e.text;
      return body;
    }
    if (e.k === 'tool') {
      const d = make('details', `stool${e.error ? ' err' : ''}`);
      const sum = make('summary');
      sum.append(make('span', 'stool-name', e.name), make('span', 'stool-text', (e.text || '').split('\n')[0]));
      d.append(sum);
      if (e.text && e.text.includes('\n')) d.append(make('pre', 'stool-in', e.text));
      if (e.out != null) d.append(make('pre', 'stool-out', e.out || '(empty)'));
      return d;
    }
    if (e.k === 'done') {
      if (e.error) return make('div', 'sd err', e.error);
      return make('div', 'sd', [e.stopped ? '已停止' : null, fmtMs(e.ms), e.cost ? `$${e.cost.toFixed(e.cost < 0.1 ? 3 : 2)}` : null].filter(Boolean).join(' · '));
    }
    return make('div', `sn${e.fork ? ' fork' : ''}${e.error ? ' err' : ''}`, e.text || '');
  }
  function apply(data) {
    const stick = nearBottom();
    if (data.all || data.gen !== st.gen) {
      st.entries = [];
      st.nodes = [];
      $log.replaceChildren();
    }
    const changed = [];
    for (const [i, e] of data.entries || []) {
      st.entries[i] = e;
      const node = renderEntry(e);
      if (st.nodes[i]?.isConnected) st.nodes[i].replaceWith(node);
      else {
        let next = null; // keep the order even if an earlier entry is still missing
        for (let j = i + 1; j < st.nodes.length && !next; j++) if (st.nodes[j]?.isConnected) next = st.nodes[j];
        $log.insertBefore(node, next);
      }
      st.nodes[i] = node;
      changed.push(i);
    }
    Object.assign(st, { gen: data.gen, rev: data.rev, running: !!data.running, alive: !!data.alive, base: data.base, agent: data.agent });
    for (const i of changed) {
      const e = st.entries[i];
      if (e.k === 'a' && !e.live) libs.renderMermaid(st.nodes[i], () => { if (stick) toBottom(); });
    }
    if (changed.length) libs.applyFileLinks($log);
    $empty.hidden = st.entries.length > 0;
    showState();
    if (stick || data.all) toBottom();
  }
  function showState() {
    const m = main();
    const stale = !!st.base && !!m?.stamp && st.base.stamp !== m.stamp && !st.running;
    $stale.hidden = !stale;
    $state.textContent = st.sending ? '发送中…' : st.running ? (st.alive ? '回答中…' : '启动中…') : !st.base ? '' : st.alive ? '就绪' : '已休眠（下次提问时自动接上）';
    $state.classList.toggle('busy', st.running || st.sending);
    const ro = !!session().readOnly;
    $stop.hidden = !st.running || ro;
    $send.hidden = st.running && !ro;
    syncSend();
    $new.hidden = !st.base || ro;
    $('side-composer').hidden = ro;
  }
  const syncSend = () => { $send.disabled = st.sending || st.running || (!$input.value.trim()); };

  // ---- talking to the server
  async function poll() {
    clearTimeout(st.timer);
    st.timer = null;
    if (!st.open || st.polling) return;
    const s = session();
    if (!s.id || !s.instance) { st.timer = setTimeout(poll, 2000); return; }
    st.polling = true;
    try {
      const res = await fetch(`api/sessions/${enc(s.id)}/branch?instance=${enc(s.instance)}&gen=${st.gen}&rev=${st.rev}`, { credentials: 'same-origin', cache: 'no-store', signal: timeout(12000) });
      if (res.ok) apply(await res.json());
    } catch { /* next time */ } finally { st.polling = false; }
    if (st.open) st.timer = setTimeout(poll, st.running || st.sending ? 700 : 3000);
  }
  async function post(path, body, method = 'POST') {
    const s = session();
    const res = await fetch(`api/sessions/${enc(s.id)}/${path}`, { method, credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instance: s.instance, ...body }), signal: timeout(60000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }
  function showError(message) { $error.textContent = message || ''; $error.hidden = !message; }
  async function ask(action, text = '') {
    const s = session();
    if (!s.id || s.readOnly || st.sending || st.running) return;
    if (action === 'ask' && !text.trim()) return;
    showError('');
    st.sending = true;
    showState();
    const quote = st.quote;
    const pendingNode = renderEntry({ k: 'q', text, quote, action, style: settings.style });
    pendingNode.classList.add('pending');
    $log.append(pendingNode);
    $empty.hidden = true;
    toBottom();
    try {
      await post('branch', { action, text, quote, ...request() });
      if (action === 'ask') { $input.value = ''; saveDraft(); autoGrow(); }
      setQuote('');
    } catch (error) {
      showError(`没有发出去：${error.message}`);
    } finally {
      pendingNode.remove();
      st.sending = false;
      showState();
      void poll();
    }
  }
  $send.addEventListener('click', () => { void ask('ask', $input.value); });
  $stop.addEventListener('click', async () => { try { await post('branch/stop', {}); } catch (error) { showError(error.message); } void poll(); });
  let newArmed = 0;
  $new.addEventListener('click', async () => {
    if (Date.now() - newArmed > 3000) { newArmed = Date.now(); $new.textContent = '确定删除？'; setTimeout(() => { $new.textContent = '新分支'; }, 3000); return; }
    newArmed = 0;
    $new.textContent = '新分支';
    try { apply(await post('branch', {}, 'DELETE')); } catch (error) { showError(error.message); }
  });
  $input.addEventListener('input', () => { syncSend(); autoGrow(); saveDraftSoon(); });
  $input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.shiftKey || (coarse && !e.ctrlKey && !e.metaKey)) return;
    e.preventDefault();
    void ask('ask', $input.value);
  });
  function autoGrow() {
    $input.style.height = 'auto';
    $input.style.height = `${Math.min($input.scrollHeight, Math.max(80, $side.clientHeight * 0.35))}px`;
  }
  const draftKey = () => `tmuxweb.sideDraft.${session().id || ''}`;
  let draftTimer = null;
  function saveDraft() { try { if ($input.value.trim()) localStorage.setItem(draftKey(), $input.value); else localStorage.removeItem(draftKey()); } catch { /* private mode */ } }
  function saveDraftSoon() { clearTimeout(draftTimer); draftTimer = setTimeout(saveDraft, 500); }

  // ---- the quote: the text selected in the conversation, sent along with the question
  function setQuote(text) {
    st.quote = (text || '').slice(0, 6000);
    $quote.hidden = !st.quote;
    $quoteText.textContent = st.quote;
    for (const b of $('side-quick').querySelectorAll('button')) b.disabled = !st.quote;
    $('side-quick').hidden = !st.quote;
  }
  $('side-quote-x').addEventListener('click', () => setQuote(''));
  $('side-quick').addEventListener('click', (e) => { const b = e.target.closest('button[data-act]'); if (b && st.quote) void ask(b.dataset.act, $input.value.trim()); });

  // ---- panel open / closed; docked on the right of a wide screen, over the whole view on a narrow one
  const docked = () => innerWidth >= 900;
  function layout() {
    dialog.classList.toggle('side-docked', st.open && docked());
    const w = Math.round(Math.min(Math.max(+(localStorage.getItem('tmuxweb.sideWidth') || 0) || 440, 320), innerWidth * 0.6));
    dialog.style.setProperty('--side-w', `${w}px`);
  }
  addEventListener('resize', () => { if (st.open) layout(); });
  function open({ focus = !coarse } = {}) {
    if (!st.available) return;
    const wasOpen = st.open;
    st.open = true;
    $side.hidden = false;
    dialog.classList.add('side-open');
    $toggle?.setAttribute('aria-pressed', 'true');
    layout();
    if (!wasOpen) {
      if (!libs.ready()) void libs.load().then(() => { st.gen = 0; st.rev = 0; void poll(); }).catch(() => {}); // rendered even when the view is not
      try { const d = localStorage.getItem(draftKey()); if (d && !$input.value) $input.value = d; } catch { /* private mode */ }
      showSettings();
      void loadPrefs();
      void loadOptions();
      void poll();
    }
    autoGrow();
    showState();
    if (focus) $input.focus({ preventScroll: true });
  }
  function close() {
    if (!st.open) return;
    st.open = false;
    clearTimeout(st.timer);
    st.timer = null;
    $side.hidden = true;
    dialog.classList.remove('side-open', 'side-docked');
    $toggle?.setAttribute('aria-pressed', 'false');
    saveDraft();
    if (document.activeElement && $side.contains(document.activeElement)) $toggle?.focus({ preventScroll: true });
  }
  $('side-close').addEventListener('click', close);
  $toggle?.addEventListener('click', () => (st.open ? close() : open()));
  dialog.addEventListener('cancel', (e) => { if (st.open && !e.defaultPrevented) { e.preventDefault(); close(); } });
  // desktop: drag the panel's left edge to make it wider or narrower
  const $grip = $('side-grip');
  $grip.addEventListener('pointerdown', (e) => {
    if (!docked()) return;
    e.preventDefault();
    $grip.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const w = Math.round(Math.min(Math.max(innerWidth - ev.clientX, 320), innerWidth * 0.6));
      dialog.style.setProperty('--side-w', `${w}px`);
      try { localStorage.setItem('tmuxweb.sideWidth', String(w)); } catch { /* private mode */ }
    };
    const up = () => { $grip.removeEventListener('pointermove', move); $grip.removeEventListener('pointerup', up); $grip.removeEventListener('pointercancel', up); };
    $grip.addEventListener('pointermove', move);
    $grip.addEventListener('pointerup', up);
    $grip.addEventListener('pointercancel', up);
  });
  // links, code copy and diagram source in the panel
  $log.addEventListener('click', async (e) => {
    const link = e.target.closest?.('.file-link, a.path-link[data-path]');
    if (link) { e.preventDefault(); libs.openFileLink(link); return; }
    const toggle = e.target.closest?.('.mm-toggle');
    if (toggle) { toggle.closest('.mermaid-box')?.classList.toggle('show-src'); return; }
    const button = e.target.closest?.('.copy-code');
    const code = button?.closest('.code-block')?.querySelector('pre code');
    if (!code) return;
    const ok = await libs.copyText(code.textContent);
    button.textContent = ok ? 'Copied' : 'Copy';
    setTimeout(() => { button.textContent = 'Copy'; }, 1600);
  });

  // ---- the bar over a selection: 问AI · 什么意思 · 为什么
  let selText = '';
  let popTimer = null;
  let pressing = false; // a finger or the mouse is on the bar: a selection cleared by that tap must not hide it first
  let mouseDown = false;
  document.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse' && !$pop.contains(e.target)) mouseDown = true; }, true);
  document.addEventListener('pointerup', (e) => { if (e.pointerType === 'mouse') { mouseDown = false; schedulePop(10); } }, true);
  function selectionNow() {
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const where = range.commonAncestorContainer;
    if (!output.contains(where) && !$log.contains(where)) return null;
    const text = sel.toString().replace(/\n{3,}/g, '\n\n').trim();
    return text ? { text, range } : null;
  }
  function hidePop() { $pop.hidden = true; }
  function placePop(range) {
    const rects = [...range.getClientRects()].filter((r) => r.width || r.height);
    const first = rects[0] || range.getBoundingClientRect();
    const last = rects.at(-1) || first;
    const box = dialog.getBoundingClientRect();
    // only over the text that scrolls (never over the toolbar or the message box), and not at all once the selection is out of sight
    const area = ($log.contains(range.commonAncestorContainer) ? $scroll : $('text-scroll')).getBoundingClientRect();
    if (last.bottom < area.top + 4 || first.top > area.bottom - 4) { hidePop(); return; }
    $pop.hidden = false;
    const w = $pop.offsetWidth, h = $pop.offsetHeight;
    // a phone draws its own Copy bubble above the selection and a handle under its end: go below, past the handle
    let top = coarse ? last.bottom + 30 : first.top - h - 8;
    if (coarse && top + h > area.bottom - 4) top = first.top - h - 48;
    if (!coarse && top < area.top + 4) top = last.bottom + 8;
    top = Math.min(Math.max(top, area.top + 4), area.bottom - h - 4);
    let left = (coarse ? last.left + last.width / 2 : first.left) - (coarse ? w / 2 : 0);
    left = Math.min(Math.max(left, box.left + 6), box.right - w - 6);
    $pop.style.top = `${Math.round(top - box.top)}px`;
    $pop.style.left = `${Math.round(left - box.left)}px`;
  }
  function updatePop() {
    if (!dialog.open || !st.available || session().readOnly || mouseDown) { if (!pressing) hidePop(); return; }
    const sel = selectionNow();
    if (!sel) { if (!pressing) hidePop(); return; }
    selText = sel.text.slice(0, 6000);
    placePop(sel.range);
  }
  function schedulePop(ms) { clearTimeout(popTimer); popTimer = setTimeout(updatePop, ms); }
  document.addEventListener('selectionchange', () => schedulePop(coarse ? 400 : 200));
  for (const box of [$('text-scroll'), $scroll]) box.addEventListener('scroll', () => { if (!$pop.hidden) schedulePop(60); }, { passive: true });
  $pop.addEventListener('pointerdown', (e) => { pressing = true; e.preventDefault(); }); // the selection stays (on a computer)
  const release = () => setTimeout(() => { pressing = false; }, 600);
  $pop.addEventListener('pointerup', release);
  $pop.addEventListener('pointercancel', release);
  $pop.addEventListener('click', (e) => {
    const act = e.target.closest('button[data-act]')?.dataset.act;
    if (!act || !selText) return;
    const text = selText;
    selText = '';
    pressing = false;
    hidePop();
    getSelection()?.removeAllRanges();
    open({ focus: false });
    setQuote(text);
    if (act === 'ask') $input.focus({ preventScroll: true });
    else void ask(act, '');
  });

  // ---- what term.js tells it
  function setAvailable(on) {
    st.available = on;
    if ($toggle) $toggle.hidden = !on;
    if (!on) { close(); hidePop(); }
    else showSettings();
  }
  function reset() { // the Read view closed
    close();
    hidePop();
    setQuote('');
    showError('');
    st.gen = 0;
    st.rev = 0;
    st.entries = [];
    st.nodes = [];
    $log.replaceChildren();
    $empty.hidden = false;
  }
  setQuote('');
  showSettings();
  return { open, close, reset, setAvailable, isOpen: () => st.open, mainChanged: () => { if (st.open) showState(); } };
};
