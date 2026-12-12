(() => {
  const params = new URLSearchParams(location.search);
  const requestedId = params.get('id');
  const requestedInstance = params.get('instance');
  let name = params.get('s');
  if (!name && !requestedId) { location.replace('./'); return; }
  // The build this page really runs (the ?v= of its own script tag); the commands menu shows it, so a stale page is easy to spot.
  const BUILD = (() => { try { return new URL(document.currentScript.src).searchParams.get('v') || '?'; } catch { return '?'; } })();
  let sessionId = null;
  let sessionInstance = null;
  let readOnly = false; // somebody else's session that we may look at but not touch
  const $title = document.getElementById('title');
  const $titleText = document.getElementById('title-text');
  const $input = document.getElementById('title-input');
  const $notice = document.getElementById('notice');
  const $close = document.getElementById('close-session');
  const $dialog = document.getElementById('close-dialog');
  const $confirm = document.getElementById('close-confirm');
  const $cancel = document.getElementById('close-cancel');
  const $closeError = document.getElementById('close-error');
  const renderName = () => {
    document.title = `${name || 'Session'} · tmux`;
    $titleText.textContent = name || 'Loading session…';
    $title.setAttribute('aria-label', `Rename session: ${name || ''}`);
  };
  renderName();

  const frame = document.getElementById('t');
  const detach = () => { if (frame.isConnected) frame.remove(); };
  window.addEventListener('pagehide', detach);
  window.addEventListener('pageshow', () => { if (!frame.isConnected) location.reload(); });
  const $keys = document.getElementById('keys');
  const store = {
    get: (k) => { try { return localStorage.getItem(`tmuxweb.${k}`); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(`tmuxweb.${k}`, v); } catch { /* private mode */ } },
    del: (k) => { try { localStorage.removeItem(`tmuxweb.${k}`); } catch { /* private mode */ } },
  };
  const coarse = matchMedia('(pointer: coarse)').matches
    || (navigator.maxTouchPoints > 0 && /iPhone|iPad|Macintosh|Android/.test(navigator.userAgent));
  // A phone and a tablet get their own key bar and keep their own sizes (see prefs). iPadOS says it is a Mac; its touch screen
  // (coarse) gives it away. The short side of the screen does not change when it is turned.
  const DEVICE = !coarse ? 'desktop' : Math.min(screen.width, screen.height) >= 600 ? 'tablet' : 'phone';
  // ---- display preferences: terminal font, Read view size and width, and the view a Claude session opens in. Read from this
  // browser at once, and kept on the server per person and device kind (/api/prefs: always the home account's API, also on another
  // account's page under /a/<account>/), so they come back after Safari clears the site's data and follow the person to another
  // device of the same kind. A value changed here before the server answers wins.
  const PREF_NAMES = ['fs', 'readScale', 'readWidth', 'view'];
  const prefs = (() => {
    const key = (n) => `${DEVICE}.${n}`;
    const touched = new Set();
    let queued = {};
    let timer = null;
    const flush = () => {
      clearTimeout(timer);
      timer = null;
      if (!Object.keys(queued).length) return;
      const body = JSON.stringify({ prefs: queued });
      queued = {};
      fetch('/api/prefs', { method: 'PUT', credentials: 'same-origin', cache: 'no-store', keepalive: true, headers: { 'content-type': 'application/json' }, body }).catch(() => {});
    };
    const push = (n, v) => { queued[key(n)] = v; clearTimeout(timer); timer = setTimeout(flush, 800); };
    addEventListener('pagehide', flush);
    const ready = (async () => {
      let saved = {};
      try {
        const res = await fetch('/api/prefs', { credentials: 'same-origin', cache: 'no-store' });
        if (res.ok) saved = (await res.json()).prefs || {};
        else return [];
      } catch { return []; }
      const changed = [];
      for (const n of PREF_NAMES) {
        const local = store.get(key(n)) ?? store.get(n);
        const theirs = saved[key(n)];
        if (touched.has(n) || theirs == null) { if (local != null && local !== theirs) push(n, local); continue; } // first time: the server learns this browser's
        if (theirs !== local) { store.set(key(n), theirs); changed.push(n); }
      }
      return changed;
    })();
    return {
      get: (n) => store.get(key(n)) ?? store.get(n), // the plain key is this browser's value from before device kinds
      ready,
      set(n, v) {
        v = String(v);
        touched.add(n);
        if (store.get(key(n)) === v) return;
        store.set(key(n), v);
        push(n, v);
      },
    };
  })();

  // ---- keep #app on the visual viewport (iOS keyboard shifts / doesn't resize the layout viewport)
  const vv = window.visualViewport;
  // The tallest viewport seen at each width: the keyboard takes height, never width, so a phone turned on its side (or an iPad
  // turned) is not mistaken for one with the keyboard up, as a single maximum over both orientations did.
  const fullAt = new Map();
  const viewportHooks = []; // run after every change (the Read view's message box sizes itself to the room left)
  let seenViewport = '';
  let lastHeight = vv ? vv.height : innerHeight;
  const syncViewport = () => {
    const root = document.documentElement.style;
    const height = vv ? vv.height : innerHeight;
    seenViewport = `${height}|${vv ? vv.offsetTop : 0}|${innerHeight}`;
    // Pinch-zoomed in: the visual viewport is now a window panning over the page, not the keyboard taking space. Following it
    // resized and moved the whole page (and the terminal's rows) on every pan step, and scrollTo pulled the pan back: it flickered.
    // Stay as laid out until the zoom goes back to 1.
    if (vv && vv.scale > 1.01) return;
    if (Math.abs(height - lastHeight) > 2) { lastHeight = height; layoutFixes = 0; layoutBoost = 0; } // a new situation: start the symptom check afresh
    const width = Math.round(innerWidth);
    const full = Math.max(fullAt.get(width) || 0, height);
    fullAt.set(width, full);
    // The on-screen keyboard is up: iOS shrinks only the visual viewport (innerHeight keeps the full height), Android with
    // resizes-content shrinks both. Then the home-indicator inset is under the keyboard and the page need not keep it free.
    document.documentElement.classList.toggle('kbd', coarse && (innerHeight - height > 120 || full - height > 140));
    document.documentElement.classList.toggle('short', coarse && height < 360);
    document.getElementById('app').classList.toggle('compact', coarse && (height <= 500 || full - height > 140));
    root.setProperty('--vh', `${height}px`);
    root.setProperty('--vt', `${vv ? vv.offsetTop : 0}px`);
    if (!vv || vv.offsetTop) window.scrollTo(0, 0);
    requestAnimationFrame(layoutTerminal);
    for (const hook of viewportHooks) requestAnimationFrame(hook);
  };
  if (vv) { vv.addEventListener('resize', syncViewport); vv.addEventListener('scroll', syncViewport); }
  addEventListener('resize', syncViewport);
  // iOS does not always announce every change (the keyboard's AutoFill bar, a different keyboard): look again a few times a second.
  setInterval(() => { if (`${vv ? vv.height : innerHeight}|${vv ? vv.offsetTop : 0}|${innerHeight}` !== seenViewport) syncViewport(); }, 300);
  syncViewport();

  // ---- terminal handle (ttyd exposes the xterm.js instance as window.term)
  let w = null;
  let scratch = null; // the scratch terminal while one is open: { id, instance, name, path } (see openScratch)
  let sw = null; // its ttyd window, once the terminal is up in it
  // The key bar, the commands menu and the file manager type into the scratch terminal while it is open.
  const activeTerm = () => (scratch && document.getElementById('scratch').open ? sw?.term : w?.term);
  const send = (seq) => { activeTerm()?.input(seq, true); };
  const mainPut = (seq) => { w?.term?.input(seq, true); };

  // ---- rename in place; immutable tmux IDs keep attach/reconnect and close on the same session
  let editing = false;
  let composing = false;
  let renamePending = null;
  let closing = false;
  let noticeTimer = null;
  // action: { label, run } adds a button after the message
  const showNotice = (message, error = false, temporary = false, action = null) => {
    clearTimeout(noticeTimer);
    $notice.textContent = message;
    if (action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'notice-action';
      button.textContent = action.label;
      button.addEventListener('click', action.run);
      $notice.append(' ', button);
    }
    $notice.classList.toggle('error', error);
    $notice.hidden = false;
    if (temporary) noticeTimer = setTimeout(() => { $notice.hidden = true; }, 2400);
  };

  // ---- local clipboard actions; terminal selection is separate from tmux's mouse selection
  const $read = document.getElementById('read');
  const $textDialog = document.getElementById('text-dialog');
  const $textHeading = document.getElementById('text-heading');
  const $textInstruction = document.getElementById('text-instruction');
  const $textScroll = document.getElementById('text-scroll');
  const $textTop = document.getElementById('text-top');
  const $textOutput = document.getElementById('text-output');
  const $textRender = document.getElementById('text-render');
  const $textRefresh = document.getElementById('text-refresh');
  const $textStatus = document.getElementById('text-status');
  const $composer = document.getElementById('composer');
  const $composerInput = document.getElementById('composer-input');
  const $composerSend = document.getElementById('composer-send');
  const $composerError = document.getElementById('composer-error');
  const $composerLen = document.getElementById('composer-len');
  const $working = document.getElementById('working');
  const $workingText = document.getElementById('working-text');
  const $workingWhat = document.getElementById('working-what');
  const $workingStop = document.getElementById('working-stop');
  const $workingScreen = document.getElementById('working-screen');
  const $workingNow = document.getElementById('working-now');
  const $jump = document.getElementById('jump-new');
  const $peek = document.getElementById('peek');
  const $peekScreen = document.getElementById('peek-screen');
  const $peekKeys = document.getElementById('peek-keys');
  const $peekToggle = document.getElementById('peek-toggle');
  const $menu = document.getElementById('terminal-menu');
  const $menuCopy = document.getElementById('menu-copy');
  const $clipboardStatus = document.getElementById('clipboard-status');
  let clipboardTimer = null;
  function clipboardNotice(message, error = false) {
    clearTimeout(clipboardTimer);
    if ($textDialog.open) {
      // the code block's own button already says "Copied"; only a failure needs words
      if (error) { setStatus(message, true); clipboardTimer = setTimeout(() => setStatus(''), 6000); }
      return;
    }
    const app = document.getElementById('app');
    app.style.setProperty('--clipboard-top', `${document.querySelector('header').getBoundingClientRect().bottom - app.getBoundingClientRect().top + 8}px`);
    $clipboardStatus.textContent = message;
    $clipboardStatus.classList.toggle('error', error);
    $clipboardStatus.hidden = false;
    clipboardTimer = setTimeout(() => { $clipboardStatus.hidden = true; }, error ? 6000 : 4000);
  }
  const isMac = /Mac/.test(navigator.platform);
  const selectionHint = coarse
    ? 'Tap Read, then long-press the text to select and copy it.'
    : `Click Read, or hold ${isMac ? 'Option' : 'Shift'} and drag, then press ${isMac ? 'Cmd' : 'Ctrl'}+C or click Copy.`;
  document.getElementById('selection-hint').textContent = selectionHint;
  const selection = () => w?.term?.getSelection() || '';

  // ---- reader. The live terminal has no usable scrollback (Claude Code runs on the alternate screen and
  // draws at the old width), so Read shows, in order of preference: the Claude conversation from its
  // transcript file, the tmux scrollback, or the screen as xterm.js has it. Native scrolling, wrapping and
  // text selection; the live terminal is untouched.
  const PAGE = 150;
  const plainHint = coarse
    ? 'Long-press text, adjust the handles, then choose Copy.'
    : 'Drag to select text, then press Ctrl/Cmd+C.';
  let mode = null; // 'chat' | 'history' | 'screen'
  let textView = false; // chat mode shown as raw text (the Plain text button), not as bubbles
  let generation = 0; // bumps on open/close so late responses are dropped
  let renderOn = true; // every Read starts rendered; the Render button only changes the view that is open
  const chat = { items: [], start: 0, total: 0, file: null, loading: false, retryAt: 0 };
  let atBottom = true; // the reader is at (or following) the newest message
  const pending = []; // messages sent from here that the transcript does not show yet: { text, after, at, sent, lost }
  let dictation = null; // voice input going into the message box (see startDictation)
  let chatAgent = 'claude'; // whose conversation the Read view shows: 'claude' or 'gemini' (transcript `agent`)
  const agentName = () => (chatAgent === 'codex' ? 'Codex' : chatAgent === 'gemini' ? 'Gemini' : 'Claude');
  let busy = false; // a Claude turn is running (the server reads this from the pane)
  let asking = false; // a permission prompt is waiting for a key
  let askingShown = false; // the screen panel was already opened for the current prompt
  let pollTimer = null;
  let fastUntil = 0; // poll quickly until then (just sent something)
  let peekOpen = false;
  let sending = false;

  // Every request of the Read view has a time limit. A fetch that never settles (a phone back from the background, a connection
  // dropped on the way) held the queue of refreshes, and with it every later poll: the view sat "waiting" until it was opened again.
  async function getJson(endpoint, ms = 15000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const res = await fetch(`api/sessions/${encodeURIComponent(sessionId)}/${endpoint}`, { credentials: 'same-origin', cache: 'no-store', signal: ctrl.signal });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      return await res.json();
    } catch (error) {
      if (error.name === 'AbortError') throw Object.assign(new Error('timed out'), { timeout: true });
      throw error;
    } finally { clearTimeout(timer); }
  }
  // A thin line under the heading, only there while it has something to say (loading, errors).
  const setStatus = (message, error = false) => { $textStatus.textContent = message; $textStatus.classList.toggle('error', error); $textStatus.hidden = !message; };
  // A scroll event for our own scrolling arrives a frame later, when the layout may already have changed again, so it
  // must not be used to decide whether the reader is at the bottom (see the scroll handler).
  let programmaticUntil = 0;
  const toBottom = () => { programmaticUntil = performance.now() + 200; atBottom = true; $textScroll.scrollTop = $textScroll.scrollHeight; };

  // -- vendored renderer, loaded the first time it is needed (served from this site, no external network)
  let libs = null;
  const addTag = (tag, props) => new Promise((resolve, reject) => {
    const node = Object.assign(document.createElement(tag), props);
    node.onload = resolve;
    node.onerror = () => reject(new Error(`Could not load ${props.src || props.href}`));
    document.head.append(node);
  });
  const addScript = (src) => addTag('script', { src, async: false });
  function loadLibs() {
    libs ||= (async () => {
      await Promise.all([
        addTag('link', { rel: 'stylesheet', href: 'vendor/katex.min.css' }),
        addScript('vendor/marked.min.js'), addScript('vendor/purify.min.js'), addScript('vendor/katex.min.js'), addScript('vendor/highlight.min.js'),
      ]);
      await addScript('vendor/matlab.min.js'); // registers itself on window.hljs, so it must come after highlight.js
      DOMPurify.addHook('afterSanitizeAttributes', (node) => {
        if (node.tagName === 'A' && node.hasAttribute('href')) { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer'); }
      });
      marked.use({ renderer: {
        code: ({ text, lang }) => codeBlock(text, lang),
        image: ({ href, text }) => `<a href="${esc(href || '')}">[image${text ? `: ${esc(text)}` : ''}]</a>`, // never fetch remote images
        // a link to a file on this machine (Gemini writes [name](file:///abs/path)): opens in the file viewer, not a new tab
        link(token) {
          const p = localLink(token.href) ?? relativeLink(token.href);
          return p == null ? false : `<a class="path-link" data-path="${esc(p)}" title="${esc(p)}">${this.parser.parseInline(token.tokens)}</a>`;
        },
      } });
    })().catch((error) => { libs = null; throw error; });
    return libs;
  }
  const localLink = (href) => {
    if (typeof href !== 'string') return null;
    if (/^file:\/\//i.test(href)) { try { return decodeURIComponent(href.replace(/^file:\/\/(?:localhost)?/i, '')); } catch { return href.replace(/^file:\/\/(?:localhost)?/i, ''); } }
    return /^(?:\/|~\/)[^\s]*$/.test(href) && !href.startsWith('//') ? href : null; // an absolute path (not //host)
  };
  // a relative link ([notes](docs/notes.md)) is a file of the session's folder; anything with a scheme, #, ? or // is not
  const relativeLink = (href) => (typeof href === 'string' && href.trim() && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\?)/i.test(href.trim()) ? href.trim() : null);
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const LANG_ALIAS = { sh: 'bash', zsh: 'bash', console: 'bash', shell: 'bash', py: 'python', js: 'javascript', ts: 'typescript', m: 'matlab', yml: 'yaml' };
  const libsReady = () => typeof marked !== 'undefined' && typeof DOMPurify !== 'undefined' && typeof katex !== 'undefined' && typeof hljs !== 'undefined';
  function highlight(text, lang) {
    lang = Object.hasOwn(LANG_ALIAS, lang) ? LANG_ALIAS[lang] : lang;
    try {
      if (lang && hljs.getLanguage(lang)) return { html: hljs.highlight(text, { language: lang, ignoreIllegals: true }).value, lang };
      if (!lang && text.length < 4000) {
        const guess = hljs.highlightAuto(text);
        if (guess.relevance >= 5) return { html: guess.value, lang: guess.language };
      }
    } catch { /* fall back to plain text */ }
    return { html: esc(text), lang };
  }
  function codeBlock(text, info) {
    const given = (info || '').trim().split(/\s+/)[0].toLowerCase();
    if (given === 'mermaid') {
      return `<div class="code-block mermaid-box"><div class="code-head"><span>mermaid</span><span class="mm-toggle" role="button" tabindex="0">Source</span><span class="copy-code" role="button" tabindex="0">Copy</span></div><pre><code>${esc(text)}</code></pre></div>`;
    }
    const shown = highlight(text, given);
    return `<div class="code-block"><div class="code-head"><span>${esc(shown.lang || given || 'text')}</span><span class="copy-code" role="button" tabindex="0">Copy</span></div><pre><code class="hljs">${shown.html}</code></pre></div>`;
  }
  // $x$, $$x$$, \(x\), \[x\]; `$HOME` and `$5` stay as they are.
  const MATH = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<![\\$\w])\$(?![\s$])([^$\n]+?)(?<!\s)\$(?![\w$])/g;
  const INLINE_CODE = /(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?[^`]\1(?!`)/g;
  // Apply fn to everything except fenced code blocks and inline code spans.
  function mapOutsideCode(src, fn) {
    const parts = [];
    let text = [];
    let code = null;
    let fence = null;
    for (const line of src.split('\n')) {
      if (fence) {
        code.push(line);
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (close && close[1][0] === fence[0] && close[1].length >= fence.length) { parts.push({ code: true, text: code.join('\n') }); code = fence = null; }
        continue;
      }
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (open && !(open[1][0] === '`' && line.slice(open[0].length).includes('`'))) {
        if (text.length) { parts.push({ code: false, text: text.join('\n') }); text = []; }
        fence = open[1];
        code = [line];
        continue;
      }
      text.push(line);
    }
    if (code) parts.push({ code: true, text: code.join('\n') });
    if (text.length) parts.push({ code: false, text: text.join('\n') });
    return parts.map((part) => {
      if (part.code) return part.text;
      let last = 0;
      let out = '';
      for (const span of part.text.matchAll(INLINE_CODE)) {
        out += fn(part.text.slice(last, span.index)) + span[0];
        last = span.index + span[0].length;
      }
      return out + fn(part.text.slice(last));
    }).join('\n');
  }
  // Math is taken out before Markdown sees it (it would eat the backslashes and underscores) and put back as KaTeX after.
  function withMath(src, render) {
    const maths = [];
    const tag = `MATHX${Math.random().toString(36).slice(2, 8)}Q`; // per call, so code that mentions a placeholder cannot forge one
    const hidden = mapOutsideCode(src, (t) => t.replace(MATH, (_m, a, b, c, d) => {
      maths.push({ tex: (a ?? b ?? c ?? d).trim(), display: a !== undefined || b !== undefined });
      return `${tag}${maths.length - 1}X`;
    }));
    return render(hidden).replace(new RegExp(`${tag}(\\d+)X`, 'g'), (_m, i) => {
      const m = maths[+i];
      return m ? katex.renderToString(m.tex, { displayMode: m.display, throwOnError: false }) : '';
    });
  }
  const markdown = (src) => markPaths(withMath(src, (hidden) => DOMPurify.sanitize(marked.parse(hidden, { gfm: true, breaks: true }), {
    FORBID_TAGS: ['style', 'img', 'picture', 'source', 'video', 'audio', 'form', 'input', 'button', 'textarea', 'select'], FORBID_ATTR: ['style'],
  })));

  // -- mermaid diagrams (vendor/mermaid-*.min.js, loaded the first time one is shown). A diagram is drawn once per source and
  // kept, so laying the conversation out again puts it back at once; the code block under it shows with "Source".
  const MERMAID_SRC = 'vendor/mermaid-12.4.1.min.js';
  let mermaidLib = null;
  const loadMermaid = () => (mermaidLib ||= addScript(MERMAID_SRC).then(() => {
    window.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'dark', darkMode: true,
      fontFamily: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", sans-serif', themeVariables: { background: 'transparent' } });
    return window.mermaid;
  }).catch((error) => { mermaidLib = null; throw error; }));
  const drawn = new Map(); // source -> { svg } | { error }
  let mermaidChain = Promise.resolve();
  let mermaidSeq = 0;
  function drawBox(box, got) {
    if (box.dataset.drawn) return;
    box.dataset.drawn = '1';
    if (got.error) { box.classList.add('mm-error'); box.append(make('div', 'mm-msg', `Diagram not drawn: ${got.error}`)); return; }
    const fig = make('div', 'mm-figure');
    fig.innerHTML = got.svg; // mermaid's own output, its labels escaped (securityLevel strict)
    box.classList.add('drawn');
    box.querySelector('.code-head').after(fig);
  }
  // draws every diagram in root not drawn yet; then() runs after any that took time (the height changed)
  function renderMermaid(root, then = null) {
    const boxes = [...root.querySelectorAll('.mermaid-box:not([data-drawn])')];
    if (!boxes.length) return;
    const waiting = [];
    for (const box of boxes) {
      const got = drawn.get(box.querySelector('pre code')?.textContent ?? '');
      if (got) drawBox(box, got); else waiting.push(box);
    }
    if (!waiting.length) return;
    mermaidChain = mermaidChain.then(async () => {
      let m;
      try { m = await loadMermaid(); } catch { return; } // the code stays as code
      for (const box of waiting) {
        if (!box.isConnected || box.dataset.drawn) continue;
        const src = box.querySelector('pre code')?.textContent ?? '';
        let got = drawn.get(src);
        if (!got) {
          try { got = { svg: (await m.render(`tw-mermaid-${++mermaidSeq}`, src)).svg }; } catch (error) { got = { error: String(error?.message || error).split('\n')[0].slice(0, 200) }; }
          document.getElementById(`dtw-mermaid-${mermaidSeq}`)?.remove(); // what mermaid leaves behind after a failed parse
          drawn.set(src, got);
          if (drawn.size > 200) drawn.delete(drawn.keys().next().value);
        }
        if (box.isConnected) drawBox(box, got);
      }
      then?.();
    });
  }

  // -- file links. Paths in what the agent wrote (inline code like `src/app.js:42`, and absolute or ~ paths in the text) are
  // marked when the Markdown is rendered; after each layout the page asks which of them are files here (api/files/check,
  // relative ones against the session's folder, cached) and turns those into links: Markdown, HTML, text, images, video and
  // audio open in the viewer (rendered, with Download); documents, PDFs, archives and anything else are downloaded; a folder
  // opens in Files.
  const pathLike = (t) => {
    if (t.length < 3 || t.length > 300 || /\s/.test(t) || /[`'"<>|*?{}$()[\]\\]/.test(t) || t.startsWith('-')) return false;
    const bare = t.replace(/^file:\/\/(?:localhost)?/i, '').replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, '');
    if (bare.includes(':') || bare.startsWith('//') || bare === '/' || bare === '~/' || bare.endsWith('//')) return false;
    if (bare.includes('/')) return /[A-Za-z0-9_]/.test(bare);
    return /^[\w.@+-]*[A-Za-z_][\w@+-]*\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(bare); // a file name with an extension
  };
  const PROSE_PATH = /(?:file:\/\/)?(?:~\/|\/)(?:[^\s/"'<>()[\]{}，。；：！？、（）「」《》`|*]+\/)*[^\s/"'<>()[\]{}，。；：！？、（）「」《》`|*]+/g;
  function wrapTextPaths(node) {
    const text = node.nodeValue;
    if (!text.includes('/')) return false;
    let frag = null;
    let last = 0;
    PROSE_PATH.lastIndex = 0;
    for (let m; (m = PROSE_PATH.exec(text));) {
      if (m.index > 0 && /[\w.:/~@-]/.test(text[m.index - 1])) continue; // inside a URL, a word or a fraction
      const p = m[0].replace(/[.,;!?)]+$/, '').replace(/:$/, '');
      const bare = p.replace(/^file:\/\//, '');
      if (bare.length < 3 || (bare.startsWith('/') && bare.split('/').length < 3 && !/\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+)?$/.test(bare))) continue; // "/tmp" alone, "/s"
      frag ||= document.createDocumentFragment();
      frag.append(text.slice(last, m.index));
      const span = make('span', 'fcand', p);
      span.dataset.p = p;
      frag.append(span);
      last = m.index + p.length;
    }
    if (!frag) return false;
    frag.append(text.slice(last));
    node.replaceWith(frag);
    return true;
  }
  function markTextPaths(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT,
      { acceptNode: (n) => (n.parentElement?.closest('code, pre, a, .katex, .mermaid-box, .fcand') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    let changed = false;
    for (const node of nodes) if (wrapTextPaths(node)) changed = true;
    return changed;
  }
  function markPaths(html) {
    if (!html.includes('/') && !/\.[A-Za-z]/.test(html)) return html;
    const t = document.createElement('template');
    t.innerHTML = html;
    let changed = false;
    for (const code of t.content.querySelectorAll('code')) {
      if (code.closest('pre, a')) continue;
      const text = code.textContent.trim();
      if (pathLike(text)) { code.classList.add('fcand'); code.dataset.p = text; changed = true; }
    }
    if (markTextPaths(t.content)) changed = true;
    return changed ? t.innerHTML : html;
  }
  const FILE_VIEW = new Set(['markdown', 'html', 'svg', 'image', 'video', 'audio', 'json', 'csv', 'text']);
  const fileInfo = new Map(); // what was asked -> { path, kind, ... } | { dir } | { none, at } | 'asking'
  const fileRoots = new Set();
  let fileWanted = new Set();
  let fileTimer = null;
  let fileRetryAt = 0;
  function markFileLink(el, info, asked) {
    const act = info.dir ? 'dir' : FILE_VIEW.has(info.kind) ? 'view' : 'download';
    if (el.dataset.act === act) return;
    el.classList.add('file-link');
    el.dataset.act = act;
    el.dataset.file = info.dir || info.path;
    if (info.name) el.dataset.name = info.name;
    const line = /(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/.exec(asked);
    if (line && act === 'view') el.dataset.line = line[1] || line[2];
    if (el.tagName !== 'A') { el.setAttribute('role', 'link'); el.tabIndex = 0; }
    el.title = act === 'download' ? `Download ${info.name} (${formatBytes(info.size)})` : act === 'dir' ? `Open the folder in Files: ${info.dir}` : `Open ${info.path}`;
  }
  function applyFileLinks(root) {
    if (!sessionId || !root) return;
    fileRoots.add(root);
    const now = Date.now();
    for (const el of root.querySelectorAll('.fcand[data-p], a.path-link[data-path]')) {
      const asked = el.dataset.p ?? el.dataset.path;
      const info = fileInfo.get(asked);
      if (info === 'asking') continue;
      if (info === undefined || (info.none && now - info.at > 60000)) { if (now >= fileRetryAt) fileWanted.add(asked); continue; }
      if (!info.none) markFileLink(el, info, asked);
    }
    if (fileWanted.size && !fileTimer) fileTimer = setTimeout(askFiles, 60);
  }
  async function askFiles() {
    fileTimer = null;
    const paths = [...fileWanted].slice(0, 120);
    for (const p of paths) { fileWanted.delete(p); fileInfo.set(p, 'asking'); }
    if (!paths.length) return;
    try {
      const res = await fetch('api/files/check', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paths, from: sessionId }), signal: AbortSignal.timeout?.(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { files } = await res.json();
      const at = Date.now();
      for (const p of paths) fileInfo.set(p, files?.[p] || { none: true, at });
      while (fileInfo.size > 3000) fileInfo.delete(fileInfo.keys().next().value);
    } catch {
      for (const p of paths) fileInfo.delete(p);
      fileRetryAt = Date.now() + 20000;
      return;
    }
    for (const root of fileRoots) if (root.isConnected) applyFileLinks(root);
    if (fileWanted.size && !fileTimer) fileTimer = setTimeout(askFiles, 60);
  }
  function downloadPath(file, name) {
    const a = make('a');
    a.href = rawUrl(file, '&download=1');
    a.setAttribute('download', name || file.slice(file.lastIndexOf('/') + 1));
    document.body.append(a);
    a.click();
    a.remove();
  }
  function openFileLink(el) {
    const file = el.dataset.file || el.dataset.path || el.dataset.p;
    if (!file) return;
    if (el.dataset.act === 'download') { downloadPath(file, el.dataset.name); return; }
    if (el.dataset.act === 'dir') { openFiles(); void filesGo({ path: file }); return; }
    void openView(el.dataset.act ? file + (el.dataset.line ? `:${el.dataset.line}` : '') : file);
  }
  // A Markdown file: the document's own line breaks, its images (a relative one comes from this machine, see wireMarkdown),
  // task-list boxes; still no scripts, styles or forms.
  let fileMarked = null;
  function fileMarkdown(src) {
    fileMarked ||= new marked.Marked({ gfm: true, breaks: false, renderer: { code: ({ text, lang }) => codeBlock(text, lang) } });
    return withMath(src, (hidden) => DOMPurify.sanitize(fileMarked.parse(hidden), {
      FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'iframe', 'object', 'embed'], FORBID_ATTR: ['style'],
    }));
  }

  // -- conversation layout: the whole loaded list is laid out again on every change
  const timeOnly = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
  const dateTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  function formatTime(ts) {
    const date = new Date(ts);
    if (!ts || Number.isNaN(+date)) return '';
    return (date.toDateString() === new Date().toDateString() ? timeOnly : dateTime).format(date);
  }
  const make = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };
  const fill = (item, node, rich) => {
    if (rich && renderOn && libsReady()) {
      try { node.className += ' md'; node.innerHTML = (item.html ??= markdown(item.text)); return; } catch { node.className = node.className.replace(' md', ''); }
    }
    node.textContent = item.text;
  };
  const SHELL_TOOLS = new Set(['Bash', 'run_command', 'exec_command']); // Claude's and Gemini's (agy's)
  const toolCode = (item) => {
    const pre = make('pre');
    const code = make('code');
    if (SHELL_TOOLS.has(item.name) && renderOn && libsReady()) { code.className = 'hljs'; code.innerHTML = highlight(item.text, 'bash').html; } else code.textContent = item.text;
    pre.append(code);
    return pre;
  };
  function resultNode(item, index) {
    const lines = item.text ? item.text.split('\n') : [];
    const first = (lines.find((l) => l.trim()) || '').trim().slice(0, 200) || '(empty)';
    const node = make('details', `res${item.error ? ' err' : ''}`);
    node.dataset.key = `r${index}`;
    node.append(make('summary', null, null));
    node.firstChild.append(make('span', 's-text', `${first} · ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`));
    node.append(make('pre', null, item.text || ''));
    return node;
  }
  function stepsNode(group) {
    // A result belongs to its call: by the call's id where both have one (Gemini), else to the oldest tool still waiting for one.
    // A result with no tool (page cut, or agy cleared the call from its history) stands alone, under its own tool name if it has one.
    let waiting = [];
    const entries = [];
    const byId = new Map();
    for (const [item, index] of group) {
      if (item.kind === 'tool') {
        const entry = { tool: [item, index], result: null };
        entries.push(entry);
        if (item.id) byId.set(item.id, entry); else waiting.push(entry);
      } else if (item.id && byId.get(item.id) && !byId.get(item.id).result) byId.get(item.id).result = [item, index];
      else if (!item.id && waiting.length) waiting.shift().result = [item, index];
      else entries.push({ tool: item.name ? [{ kind: 'tool', name: item.name, text: '' }, index] : null, result: [item, index] });
    }
    waiting = null;
    const tools = entries.filter((e) => e.tool);
    const counts = new Map();
    for (const { tool: [item] } of tools) counts.set(item.name || 'Tool', (counts.get(item.name || 'Tool') || 0) + 1);
    const cleared = group.filter(([item]) => item.cleared).length;
    const total = tools.length || group.length;
    const label = [`${total} ${total === 1 ? 'step' : 'steps'}${cleared ? ` (${cleared === total ? 'all' : cleared} cleared)` : ''}`, ...[...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n))].join(' · ');
    const node = make('details', `steps${group.some(([item]) => item.error) ? ' err' : ''}`);
    node.dataset.key = `s${group[0][1]}`;
    const summary = make('summary', null, null);
    summary.append(make('span', 's-text', label));
    summary.title = label;
    node.append(summary);
    for (const { tool, result } of entries) {
      const step = make('div', 'step');
      if (tool) step.append(make('span', 'tool-name', tool[0].name || 'Tool'));
      if (tool && tool[0].text) step.append(toolCode(tool[0]));
      if (result?.[0].cleared) step.append(make('div', 'cleared', 'Cleared from the history by agy'));
      else if (result) step.append(resultNode(result[0], result[1]));
      node.append(step);
    }
    return node;
  }
  function bubbleNodes(frag, items, start, typed) {
    let claude = false;
    let group = [];
    const flush = () => { if (group.length) { frag.append(stepsNode(group)); group = []; } };
    items.forEach((item, i) => {
      const index = start + i;
      if (item.kind === 'tool' || item.kind === 'result') { group.push([item, index]); return; }
      flush();
      if (item.kind === 'user') {
        if (typed.has(i)) return;
        claude = false;
        const msg = make('div', 'msg user');
        const bubble = make('div', 'bubble');
        const body = make('div', 'body', item.text);
        if (renderOn) markTextPaths(body);
        bubble.append(body);
        msg.append(bubble);
        if (item.ts) msg.append(make('div', 'time', formatTime(item.ts)));
        frag.append(msg);
      } else if (item.kind === 'assistant') {
        if (!claude) { frag.append(make('div', 'who', chatAgent === 'codex' ? 'Codex' : chatAgent === 'gemini' ? '✦ Gemini' : '✻ Claude')); claude = true; }
        const msg = make('div', 'msg asst');
        const body = make('div', 'body');
        fill(item, body, true);
        msg.append(body);
        frag.append(msg);
      } else if (item.kind === 'command') {
        claude = false;
        const msg = make('div', 'msg cmd');
        msg.append(make('div', 'cmd-pill', item.text));
        if (item.ts) msg.append(make('div', 'time', formatTime(item.ts)));
        frag.append(msg);
      } else if (item.kind === 'summary') {
        claude = false;
        const node = make('details', 'summary');
        node.dataset.key = `m${index}`;
        node.append(make('summary', null, 'Context compacted · summary'));
        const body = make('div', 'body');
        fill(item, body, true);
        node.append(body);
        frag.append(node);
      } else {
        frag.append(make('div', 'note', item.text));
      }
    });
    flush();
    dropSeenPending();
    for (const entry of pending) {
      const msg = make('div', `msg user pending${entry.lost ? ' lost' : ''}`);
      const bubble = make('div', 'bubble');
      bubble.append(make('div', 'body', entry.text));
      if (entry.lost) bubble.append(lostActions(entry));
      msg.append(bubble, make('div', 'time', entry.lost ? `Not in the conversation: ${agentName()} may not have got it` : entry.sent ? 'Sent' : 'Sending…'));
      frag.append(msg);
    }
    if (!items.length && !pending.length) frag.append(make('div', 'note', 'No messages yet.'));
  }
  // Plain-text view: the conversation as one run of raw text (Markdown source as written, no folding, no wrapping added), so
  // selecting and copying gives exactly what is on screen. Tool calls are one line; results only appear when they failed.
  function rawNodes(frag, items, _start, typed, withPending = true) {
    const text = (t) => document.createTextNode(t);
    const who = (label, cls = '') => make('span', `raw-who${cls}`, label);
    let claude = false;
    let tools = false;
    const endTools = () => { if (tools) { frag.append(text('\n')); tools = false; } };
    const oneLine = (t) => { const line = (t || '').split('\n').find((l) => l.trim()) || ''; return line.length > 160 ? `${line.slice(0, 160)}…` : line; };
    items.forEach((item, i) => {
      if (item.kind === 'tool') { claude = false; tools = true; frag.append(make('span', 'raw-meta', `[${item.name || 'Tool'}] ${oneLine(item.text)}\n`)); return; }
      if (item.kind === 'result') { if (item.error) { tools = true; frag.append(make('span', 'raw-meta', `  ✗ ${oneLine(item.text)}\n`)); } return; }
      endTools();
      if (item.kind === 'user') {
        if (typed.has(i)) return;
        claude = false;
        frag.append(who(`You${item.ts ? ` · ${formatTime(item.ts)}` : ''}`), text(`\n${item.text}\n\n`));
      } else if (item.kind === 'assistant') {
        if (!claude) { frag.append(who(agentName(), ' claude'), text('\n')); claude = true; }
        frag.append(text(`${item.text}\n\n`));
      } else if (item.kind === 'command') {
        claude = false;
        frag.append(make('span', 'raw-meta', `${item.text}\n\n`));
      } else if (item.kind === 'summary') {
        claude = false;
        frag.append(who('Context summary'), text(`\n${item.text}\n\n`));
      } else frag.append(make('span', 'raw-meta', `${item.text}\n\n`));
    });
    endTools();
    if (!withPending) return;
    dropSeenPending();
    for (const entry of pending) {
      const block = make('span', 'raw-pending');
      block.append(who(`You · ${entry.lost ? `not in the conversation (${agentName()} may not have got it)` : entry.sent ? 'Sent' : 'Sending…'}`), text(`\n${entry.text}\n\n`));
      frag.append(block);
    }
    if (!items.length && !pending.length) frag.append(text('No messages yet.\n'));
  }
  // A typed slash command is logged twice (the typed text, then a command record); show the record once.
  function typedOf(items) {
    const typed = new Set();
    items.forEach((item, i) => {
      if (item.kind !== 'user' || !/^\/\S/.test(item.text.trim())) return;
      const word = item.text.trim().split(/\s/)[0];
      for (let j = i + 1; j <= i + 3 && j < items.length; j++) {
        if (items[j].kind === 'command' && items[j].text.trim().split(/\s/)[0] === word) { typed.add(i); if (!items[j].ts) items[j].ts = item.ts; break; }
      }
    });
    return typed;
  }
  // The conversation as one run of plain text, as the plain view lays it out (for Copy)
  function conversationText(items) {
    const frag = document.createDocumentFragment();
    rawNodes(frag, items, 0, typedOf(items), false);
    return frag.textContent;
  }
  // Where the reader stays: `bottom` follows the newest message; `keepTop` is for content appended below (scrollTop unchanged);
  // by default the distance from the bottom is kept, which is right when earlier messages are inserted above.
  function layoutChat({ bottom = false, keepTop = false } = {}) {
    const top = $textScroll.scrollTop;
    const fromBottom = $textScroll.scrollHeight - top;
    const opened = new Set([...$textOutput.querySelectorAll('details[open][data-key]')].map((d) => d.dataset.key));
    const { items, start } = chat;
    const typed = typedOf(items);
    const frag = document.createDocumentFragment();
    (textView ? rawNodes : bubbleNodes)(frag, items, start, typed);
    $textOutput.replaceChildren(frag);
    for (const node of $textOutput.querySelectorAll('details[data-key]')) if (opened.has(node.dataset.key)) node.open = true;
    $textTop.textContent = chat.start > 0 ? (chat.loading ? 'Loading earlier messages…' : 'Scroll up for earlier messages') : 'Start of the conversation';
    $textTop.hidden = false;
    if (bottom) toBottom(); else { programmaticUntil = performance.now() + 200; $textScroll.scrollTop = keepTop ? top : $textScroll.scrollHeight - fromBottom; }
    atBottom = nearBottom();
    if (!textView && renderOn) {
      applyFileLinks($textOutput);
      renderMermaid($textOutput, () => { if (atBottom) toBottom(); });
    }
  }
  const chatStatus = () => setStatus('');
  async function loadOlder() {
    if (mode !== 'chat' || chat.loading || chat.start <= 0 || Date.now() < chat.retryAt) return;
    const gen = generation;
    chat.loading = true;
    chat.loadingSince = Date.now();
    $textTop.textContent = 'Loading earlier messages…';
    let more = false;
    try {
      const data = await getJson(`transcript?before=${chat.start}&count=${PAGE}`);
      if (gen !== generation) return;
      // The newest transcript file can change under us (new conversation); never splice two of them together.
      if (data.file !== chat.file || data.start + data.items.length !== chat.start) { chat.loading = false; await refreshChat(true); return; }
      chat.items = data.items.concat(chat.items);
      chat.start = data.start;
      chat.total = Math.max(chat.total, data.total);
      chat.loading = false;
      layoutChat();
      more = true;
    } catch {
      if (gen !== generation) return;
      chat.retryAt = Date.now() + 3000;
      $textTop.textContent = 'Could not load earlier messages · scroll again to retry';
    } finally { if (gen === generation) chat.loading = false; }
    if (more && $textScroll.scrollTop < 600 && chat.start > 0) void loadOlder();
  }
  // Refreshes run one at a time: a poll and a tap on Refresh must not both append the same items.
  let refreshQueue = Promise.resolve();
  function refreshChat(reload = false, quiet = false, defer = false) {
    const run = refreshQueue.catch(() => {}).then(() => doRefresh(reload, quiet, defer));
    refreshQueue = run;
    return run;
  }
  // Text selected in the conversation (to copy it, or to ask about it): new messages are fetched but not laid out, since laying
  // out the list again would take the selection away. They show as soon as the selection is gone.
  let layoutPending = false;
  const sameItem = (a, b) => !!a && !!b && a.kind === b.kind && a.text === b.text;
  const nearBottom = () => $textScroll.scrollHeight - $textScroll.scrollTop - $textScroll.clientHeight < 120;
  async function doRefresh(reload, quiet, defer = false) {
    const gen = generation;
    const end = chat.start + chat.items.length;
    // Asked from the last item we hold, which must come back the same: if it does not, the list here no longer matches the
    // server's (the transcript was rewritten, or a step was missed) and the newest page is loaded afresh.
    const overlap = !reload && chat.items.length > 0 ? 1 : 0;
    let data = await getJson(reload ? `transcript?count=${PAGE}` : `transcript?after=${end - overlap}`);
    if (gen !== generation) return;
    if (overlap && data.file === chat.file) {
      if (data.start === end - 1 && sameItem(data.items[0], chat.items.at(-1))) data = { ...data, start: end, items: data.items.slice(1) };
      else if (data.start <= end - 1 || data.total < end) {
        note('read resync', `items ${chat.start}-${end} vs server ${data.start}+${data.items.length} of ${data.total}`);
        return doRefresh(true, quiet, defer);
      }
    }
    busy = !!data.busy;
    asking = !!data.asking;
    const stick = !quiet || nearBottom();
    let grew = true;
    // Indexes only mean something inside one transcript file; a different file (new conversation) starts over.
    if (reload || data.file !== chat.file || data.start !== end) {
      Object.assign(chat, { items: data.items, start: data.start, file: data.file, total: data.total });
    } else {
      chat.items = chat.items.concat(data.items);
      // The server returns at most 500 per request.
      while (data.start + data.items.length < data.total && data.items.length) {
        data = await getJson(`transcript?after=${chat.start + chat.items.length}`);
        if (gen !== generation) return;
        if (data.file !== chat.file) return doRefresh(true, quiet, defer);
        chat.items = chat.items.concat(data.items);
      }
      chat.total = data.total;
      grew = chat.start + chat.items.length > end;
    }
    setComposerEnabled(true);
    lastFresh = Date.now();
    if (quiet && !grew && !(pending.length && dropSeenPending())) { updateWorking(); return; } // a poll with nothing new changes nothing
    branchPanel?.mainChanged();
    if (defer) { layoutPending = true; if (grew) $jump.hidden = false; updateWorking(); return; }
    layoutPending = false;
    layoutChat({ bottom: stick, keepTop: !stick });
    if (!stick && grew) $jump.hidden = false;
    chatStatus();
    updateWorking();
  }

  // -- plain text: tmux scrollback, or the screen xterm.js is showing
  function screenText() {
    const term = w?.term;
    if (!term) return '';
    const buffer = term.buffer.active;
    const lines = [];
    const end = Math.min(buffer.length, buffer.viewportY + term.rows);
    for (let row = buffer.viewportY; row < end; row++) {
      const line = buffer.getLine(row);
      const continues = row + 1 < end && buffer.getLine(row + 1)?.isWrapped;
      const text = line?.translateToString(!continues, 0, term.cols) || '';
      if (line?.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    return lines.join('\n').replace(/\n+$/, '');
  }
  function showPlain(kind, text) {
    mode = kind;
    branchPanel?.setAvailable(false);
    $textDialog.classList.remove('claude', 'gemini', 'codex');
    $textHeading.textContent = kind === 'history' ? 'History' : 'Screen';
    $textInstruction.textContent = kind === 'screen' ? `Current screen; the terminal keeps running. ${plainHint}` : plainHint;
    $textInstruction.hidden = false;
    $textRender.hidden = true;
    $textTop.hidden = true;
    $composer.hidden = true;
    $working.hidden = true;
    stopPolling();
    $textOutput.className = 'plain';
    const options = w?.term?.options;
    $textOutput.style.fontFamily = options?.fontFamily || '';
    $textOutput.style.fontSize = options ? `${options.fontSize}px` : '';
    $textOutput.textContent = text;
    setStatus(text ? '' : 'Nothing to show yet');
    toBottom();
  }
  async function populate() {
    const gen = ++generation;
    stopPolling();
    pending.length = 0;
    busy = false;
    asking = false;
    $textRefresh.disabled = true;
    setStatus('Loading…');
    try {
      let data = null;
      try { data = await getJson(`transcript?count=${PAGE}`); } catch { /* not a Claude pane, or unavailable: use the scrollback */ }
      if (gen !== generation) return;
      if (data) {
        mode = 'chat';
        Object.assign(chat, { items: data.items, start: data.start, total: data.total, file: data.file, loading: false, retryAt: 0 });
        busy = !!data.busy;
        asking = !!data.asking;
        chatAgent = data.agent || 'claude';
        $textDialog.classList.remove('claude', 'gemini', 'codex');
        $textDialog.classList.add(chatAgent);
        $workingText.querySelector('.lead').textContent = `${agentName()} is `;
        $workingStop.title = `Interrupt ${agentName()} (Esc)`;
        $textInstruction.hidden = true;
        $textRender.setAttribute('aria-pressed', String(renderOn));
        applyChatView();
        if (renderOn) {
          try { await loadLibs(); } catch { if (gen === generation) setStatus('Could not load the renderer · showing plain text', true); }
          if (gen !== generation) return;
        }
        $composer.hidden = readOnly; // before the layout: it takes height, and "at the bottom" must be measured without it changing
        setComposerEnabled(true);
        branchPanel?.setAvailable(true);
        restoreDraft();
        layoutChat({ bottom: true });
        if (!$textStatus.classList.contains('error')) chatStatus();
        updateWorking();
        pollSoon(2000);
        return;
      }
      let text = null;
      try { text = (await getJson('history?lines=2000')).text; } catch { /* use the screen */ }
      if (gen !== generation) return;
      if (text != null) showPlain('history', text);
      else showPlain('screen', screenText());
    } finally { if (gen === generation) $textRefresh.disabled = false; }
  }
  // The conversation as bubbles (Render applies) or as raw text. The terminal fallbacks above are always plain.
  function applyChatView() {
    $textHeading.textContent = textView ? 'Plain text' : 'Conversation';
    $textRender.hidden = textView;
    $textOutput.className = textView ? 'plain raw' : 'chat';
    $textOutput.style.fontFamily = $textOutput.style.fontSize = '';
  }
  let opener = $read;
  function openReader(asText = false, from = $read) {
    if (!sessionId || $textDialog.open) return;
    opener = from;
    textView = asText;
    prefs.set('view', asText ? 'text' : 'read'); // the next Claude session opens the same way
    hideMenu();
    $clipboardStatus.hidden = true;
    w?.term?.blur();
    renderOn = true;
    mode = null;
    $textOutput.replaceChildren();
    $textTop.hidden = true;
    freezeTerminal(true);
    $textDialog.showModal();
    $textScroll.scrollTop = 0;
    document.getElementById('text-done').focus({ preventScroll: true });
    void populate();
  }
  // Under the Read view the terminal keeps its size: the phone keyboard going up and down (tapping the message box, Send)
  // resized the pane each time, agy/Claude redrew the whole screen just as the message was pasted and its Enter came, and that
  // Enter was lost now and then. The frame is held at its height while the view is open and laid out again when it closes.
  function freezeTerminal(on) {
    if (on) {
      const h = frame.getBoundingClientRect().height;
      if (h > 50) frame.style.height = `${Math.round(h)}px`;
      return;
    }
    if (!frame.style.height) return;
    frame.style.height = '';
    requestAnimationFrame(layoutTerminal);
  }

  // -- talking to Claude: a composer under the conversation, polling for the answer, and a few raw keys
  const normText = (t) => t.replace(/\s+/g, ' ').trim();
  // A message that does not show up in the conversation is not dropped: once the agent has sat idle for LOST_MS with it still
  // missing, it is marked lost and stays, with Put back / Send again / Dismiss (it went into a menu, or the agent was on its way
  // out). While the agent works it waits (a message sent then is queued, and written down only when its turn comes).
  const LOST_MS = 10000;
  // The agent writes some messages down a little differently from how they were typed: a pasted image path becomes
  // "[Image #1]", a long paste a placeholder. Without paths, placeholders and spaces, the same start, written after it was sent.
  const gist = (t) => t.replace(/\[(?:Image|Pasted text)[^\]]*\]/gi, '').replace(/(?:^|\s)(?:file:\/\/)?[~.]?\/\S+/g, ' ').replace(/\s+/g, '').slice(0, 40);
  const sameMessage = (item, entry) => {
    if (item.kind !== 'user' || !entry.sent) return false;
    const a = gist(item.text), b = gist(entry.text);
    const when = item.ts ? Date.parse(item.ts) : NaN;
    return a.length >= 6 && a === b && !(when < entry.at - 5000);
  };
  function dropSeenPending() {
    let changed = false;
    const now = Date.now();
    for (let i = pending.length - 1; i >= 0; i--) {
      const entry = pending[i];
      const seen = chat.items.some((item, k) => chat.start + k >= entry.after && (item.kind === 'user' || item.kind === 'command') && (normText(item.text) === normText(entry.text) || sameMessage(item, entry)));
      // A slash command often opens a screen of its own and is never written to the transcript, so it is not kept waiting long.
      if (seen || (entry.text.startsWith('/') && now - entry.at > 12000)) { pending.splice(i, 1); changed = true; continue; }
      if (!entry.sent || entry.lost) continue;
      if (busy || asking) entry.idleSince = 0;
      else if (!entry.idleSince) entry.idleSince = now;
      if (entry.idleSince && now - entry.idleSince > LOST_MS && now - entry.at > LOST_MS) { entry.lost = true; changed = true; }
    }
    return changed;
  }
  function lostActions(entry) {
    const box = make('div', 'lost-actions');
    const act = (label, run) => {
      const b = make('button', null, label);
      b.type = 'button';
      b.addEventListener('pointerdown', (event) => event.preventDefault()); // the box keeps its focus: no layout jump under the finger
      b.addEventListener('click', run);
      box.append(b);
    };
    const forget = () => { const i = pending.indexOf(entry); if (i >= 0) pending.splice(i, 1); layoutChat({ bottom: nearBottom() }); updateWorking(); };
    act('Put back in the box', () => { forget(); putInComposer(entry.text); });
    act('Send again', () => { forget(); void sendMessage({ text: entry.text }); });
    act('Dismiss', forget);
    return box;
  }
  function updateWorking() {
    const on = mode === 'chat' && (busy || asking || pending.some((entry) => !entry.lost));
    if (!on) { $working.hidden = true; askingShown = false; return; }
    // Keep the newest message in view only when the row first appears under a reader who was already at the bottom.
    const stick = $working.hidden && nearBottom();
    $workingWhat.textContent = asking ? 'asking for permission.' : 'working…';
    $workingStop.hidden = $workingScreen.hidden = readOnly;
    // a message sent while Claude works waits in its queue; this sends it at once (Claude Code's Ctrl+X Ctrl+S)
    $workingNow.hidden = readOnly || chatAgent !== 'claude' || !busy || asking || !pending.some((entry) => entry.sent);
    $working.hidden = false;
    if (stick) toBottom();
    // A prompt needs a key, not text: show the screen once per prompt (closing it keeps it closed until the next one).
    if (asking && !askingShown && !readOnly) { askingShown = true; setPeek(true); }
    if (!asking) askingShown = false;
  }
  function setComposerEnabled(on) {
    $composerInput.disabled = !on;
    $composerInput.placeholder = on ? `Message ${agentName()}…` : `${agentName()} is not running in this session. Tap Refresh to check again.`;
    $composerInput.setAttribute('aria-label', `Message to ${agentName()}`);
    syncSend();
  }
  const syncSend = () => { $composerSend.disabled = sending || !!dictation || $composerInput.disabled || !$composerInput.value.trim(); };
  // The message being written is kept in this browser, per session (and account page), until it is sent: closing the Read view,
  // going back to the list, or the page reloading (as a phone does after switching apps) must not lose it.
  const DRAFT = 'draft.';
  const DRAFT_DAYS = 14;
  const draftKey = () => (sessionId && !readOnly ? `${DRAFT}${location.pathname.replace(/[^/]*$/, '')}${sessionId}.${sessionInstance}` : null);
  let draftTimer = null;
  function saveDraft() {
    clearTimeout(draftTimer);
    draftTimer = null;
    const key = draftKey();
    if (!key) return;
    const text = $composerInput.value;
    if (text.trim()) store.set(key, JSON.stringify({ text, at: Date.now() })); else store.del(key);
  }
  const saveDraftSoon = () => { clearTimeout(draftTimer); draftTimer = setTimeout(saveDraft, 400); };
  function restoreDraft() {
    const key = draftKey();
    if (!key || $composerInput.value) return; // what is in the box is newer
    let text = '';
    try { text = JSON.parse(store.get(key) || 'null')?.text || ''; } catch { /* not ours */ }
    if (!text) return;
    $composerInput.value = text;
    syncSend();
    autoGrow();
  }
  // drafts of sessions long gone
  try {
    const old = Date.now() - DRAFT_DAYS * 86400000;
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k?.startsWith(`tmuxweb.${DRAFT}`)) continue;
      let at = 0;
      try { at = JSON.parse(localStorage.getItem(k))?.at || 0; } catch { /* broken: drop it */ }
      if (at < old) localStorage.removeItem(k);
    }
  } catch { /* no storage */ }
  addEventListener('pagehide', () => { if (draftTimer) saveDraft(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && draftTimer) saveDraft(); }); // iOS may discard a hidden tab without pagehide
  // The message box grows with its text up to the room the screen leaves it: the heading, the open panels and a strip of the
  // conversation stay, and the box's bottom never goes under the keyboard (iOS keeps innerHeight when the keyboard is up, so
  // the old 32 % of innerHeight could be taller than everything above the keyboard: the end of a long message was out of sight).
  // Its natural height comes from a hidden twin, so the box itself never collapses to one line and back while typing.
  const twin = document.createElement('textarea');
  twin.setAttribute('aria-hidden', 'true');
  twin.tabIndex = -1;
  twin.disabled = true; // never a stop for iOS's previous/next field buttons
  twin.style.cssText = 'position:fixed;left:-10000px;top:0;visibility:hidden;height:0;min-height:0;max-height:none;overflow:hidden;resize:none;pointer-events:none';
  document.body.append(twin);
  const TWIN_STYLE = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textTransform', 'tabSize', 'whiteSpace', 'overflowWrap', 'wordBreak',
    'boxSizing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderStyle'];
  function fitTwin() { // the twin wraps exactly as the box does (its width without a scroll bar)
    const cs = getComputedStyle($composerInput);
    for (const p of TWIN_STYLE) twin.style[p] = cs[p];
    twin.style.width = `${$composerInput.clientWidth + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth)}px`;
    return cs;
  }
  const isEditing = () => $textDialog.classList.contains('editing');
  function composerRoom(writing) {
    const cs = getComputedStyle($textDialog);
    const inner = $textDialog.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    let used = $composer.offsetHeight - $composerInput.offsetHeight;
    for (const child of $textDialog.children) if (child !== $textScroll && child !== $composer) used += child.offsetHeight;
    // Writing, the conversation keeps a strip of about three lines; otherwise the box takes at most 40 % of the view.
    const keep = writing ? Math.min(84, inner * 0.2) : inner * 0.6;
    return Math.max(44, Math.floor(inner - used - keep));
  }
  function autoGrow() {
    syncWriting();
    if (!$textDialog.open || $composer.hidden || isEditing()) { $composerInput.style.height = ''; keepCaret(); return; }
    const cs = fitTwin();
    twin.value = $composerInput.value || 'x';
    const natural = twin.scrollHeight + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
    const height = Math.max(44, Math.min(Math.ceil(natural), composerRoom(document.activeElement === $composerInput)));
    if ($composerInput.style.height !== `${height}px`) $composerInput.style.height = `${height}px`;
    // a long message: the full-screen editor button stands out, and the row says how long it is
    const n = $composerInput.value.length;
    $composer.classList.toggle('long', natural > height + 2 || n > 400);
    $composerLen.textContent = n > 140 ? `${n.toLocaleString('en-US')} chars` : '';
    keepCaret();
  }
  // After the box changed size (or the keyboard came up), the line with the caret is scrolled back into the box.
  function keepCaret() {
    const t = $composerInput;
    if (document.activeElement !== t || t.scrollHeight <= t.clientHeight) return;
    const cs = fitTwin();
    twin.value = `${t.value.slice(0, t.selectionEnd)}\u200b`;
    const padTop = parseFloat(cs.paddingTop), padBottom = parseFloat(cs.paddingBottom), line = parseFloat(cs.lineHeight) || 22;
    const bottom = twin.scrollHeight - padBottom; // where the caret's line ends, in the box's own coordinates
    if (bottom > t.scrollTop + t.clientHeight - padBottom) t.scrollTop = bottom - t.clientHeight + padBottom;
    else if (bottom - line < t.scrollTop + padTop) t.scrollTop = Math.max(0, bottom - line - padTop);
  }
  // A phone gives the box the whole width while a message is being written (focused, or not empty): see #composer.writing.
  function syncWriting() { $composer.classList.toggle('writing', document.activeElement === $composerInput || $composerInput.value !== ''); }
  // The full-screen editor: the message and its buttons take the whole view; the conversation's place is kept for coming back.
  const $editorBar = document.getElementById('editor-bar');
  const $composerCount = document.getElementById('composer-count');
  let editorReturn = null;
  function countChars() {
    if ($editorBar.hidden) return;
    const n = $composerInput.value.length;
    $composerCount.textContent = n ? `${n.toLocaleString('en-US')} char${n === 1 ? '' : 's'}` : '';
  }
  function setEditor(on) {
    if (on === isEditing()) return;
    if (on) editorReturn = { top: $textScroll.scrollTop, bottom: nearBottom() };
    $textDialog.classList.toggle('editing', on);
    $editorBar.hidden = !on;
    countChars();
    if (on) $composerInput.focus({ preventScroll: true });
    autoGrow();
    if (!on && editorReturn) {
      const back = editorReturn;
      editorReturn = null;
      if (back.bottom) toBottom(); else { programmaticUntil = performance.now() + 200; $textScroll.scrollTop = back.top; }
    }
  }
  function composerError(message, actions = []) {
    $composerError.replaceChildren(message);
    for (const { label, go, run } of actions) {
      const b = make('button', go ? 'go' : null, label);
      b.type = 'button';
      b.addEventListener('pointerdown', (event) => event.preventDefault());
      b.addEventListener('click', () => { $composerError.hidden = true; run(); });
      $composerError.append(make('br'), b);
    }
    for (const br of [...$composerError.querySelectorAll('br')].slice(1)) br.remove(); // the buttons on one line
    $composerError.hidden = false;
  }
  async function postInput(body) {
    let res;
    try {
      res = await fetch(`api/sessions/${encodeURIComponent(sessionId)}/input`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ instance: sessionInstance, ...body }),
      });
    } catch { throw new Error('No connection. Check your network and try again.'); }
    if (res.ok) return;
    const info = await res.json().catch(() => ({}));
    const error = new Error(info.reason === 'no-box'
      ? `${agentName()} is not at its message box (a menu, a question or another screen is open), so nothing was typed. Your message is still here.`
      : {
        404: 'This session has ended or changed. Close this view and open it again.',
        409: `${agentName()} is not running in this session any more. Your message is still here.`,
        400: 'That could not be sent (empty, too long, or invalid).',
        413: 'That message is too long.',
      }[res.status] || 'Could not send. Try again, or reload and sign in again if this continues.');
    error.status = res.status;
    error.reason = info.reason;
    throw error;
  }
  // text: a message from elsewhere (Send again), not the box's; force: typed even without an input box on screen (the person
  // looked at the screen and says so).
  async function sendMessage({ text: given = null, force = false } = {}) {
    const text = (given ?? $composerInput.value).replace(/\r\n?/g, '\n').trim();
    if (!text || sending || mode !== 'chat' || readOnly || (dictation && given == null)) return;
    rememberSent(text, chatAgent);
    sending = true;
    syncSend();
    $composerError.hidden = true;
    const entry = { text, after: chat.start + chat.items.length, at: Date.now() };
    pending.push(entry);
    layoutChat({ bottom: true });
    updateWorking();
    try {
      await postInput({ text, ...(force ? { force: true } : {}) });
      entry.sent = true;
      if (given == null && $composerInput.value.replace(/\r\n?/g, '\n').trim() === text) $composerInput.value = ''; // not what was typed while it went
      saveDraft();
      if (isEditing()) { editorReturn = { bottom: true }; setEditor(false); } // back to the conversation, at the message just sent
      autoGrow();
      fastUntil = Date.now() + 10000;
      pollSoon(500);
      layoutChat({ bottom: nearBottom() });
      // Slash commands like /cost draw their result on the terminal screen, not in the conversation: show it.
      if (text.startsWith('/')) setTimeout(() => { if (mode === 'chat' && pending.includes(entry) && !peekOpen) setPeek(true); }, 1500);
    } catch (error) {
      pending.splice(pending.indexOf(entry), 1);
      layoutChat({ bottom: true });
      updateWorking();
      if (given != null) putInComposer(text); // never lost: back in the box
      const actions = error.reason === 'no-box'
        ? [{ label: 'Show the screen', run: () => setPeek(true) }, { label: 'Send anyway', go: true, run: () => { void sendMessage({ force: true }); } }] : [];
      composerError(error.message, actions);
    } finally { sending = false; syncSend(); }
  }
  async function sendKey(key) {
    $composerError.hidden = true;
    try {
      await postInput({ key });
      fastUntil = Date.now() + 8000;
      pollSoon(400);
    } catch (error) { composerError(error.message); }
  }
  async function updatePeek() {
    const { text } = await getJson('history?screen=1');
    const lines = text.split('\n');
    $peekScreen.textContent = lines.slice(-18).join('\n');
    $peekScreen.scrollTop = $peekScreen.scrollHeight;
  }
  function setPeek(on) {
    peekOpen = on;
    $peek.hidden = !on;
    $peekToggle.setAttribute('aria-pressed', String(on));
    document.getElementById('working-screen').setAttribute('aria-pressed', String(on));
    if (on) { void updatePeek().catch(() => { $peekScreen.textContent = 'Could not read the terminal screen.'; }); pollSoon(1500); }
  }
  const liveSelection = () => {
    const range = window.getSelection();
    return !!range && !range.isCollapsed && $textOutput.contains(range.anchorNode);
  };
  function stopPolling() { clearTimeout(pollTimer); pollTimer = null; }
  function pollSoon(ms) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(pollTick, ms);
  }
  let pollStarted = 0; // when the tick now running began (0: none running)
  let lastFresh = 0; // when the conversation last came back from the server
  async function pollTick() {
    pollTimer = null;
    if (mode !== 'chat' || !$textDialog.open) return;
    const gen = generation;
    let delay = Date.now() < fastUntil ? 1000 : 2500;
    pollStarted = Date.now();
    try {
      if (chat.loading && Date.now() - (chat.loadingSince || 0) > 30000) chat.loading = false; // an earlier page that never came
      // A hidden tab needs no updates; with text selected the news is fetched but laid out once the selection is gone.
      if (!document.hidden && !chat.loading) await refreshChat(false, true, liveSelection());
      if (peekOpen && !document.hidden && gen === generation) await updatePeek();
    } catch (error) {
      if (gen !== generation) return;
      // Claude left this pane (or never was): the box says so, and the view keeps looking, more slowly, for it to come back
      if (error.status === 404) { busy = false; updateWorking(); setComposerEnabled(false); delay = 5000; } else delay = error.timeout ? 2000 : 5000;
    } finally { if (gen === generation) pollStarted = 0; }
    if (gen === generation && mode === 'chat' && $textDialog.open) { updateWorking(); if (!pollTimer) pollSoon(delay); }
  }
  // Nothing may leave the view without a poll: a tick that ended without scheduling the next one, or one stuck far past its
  // time limit, is replaced. Coming back to the page, or back online, looks at once.
  setInterval(() => {
    if (mode !== 'chat' || !$textDialog.open || document.hidden) return;
    const stuck = pollStarted && Date.now() - pollStarted > 45000;
    if (stuck) { note('read poll stuck', `${Math.round((Date.now() - pollStarted) / 1000)} s`); refreshQueue = Promise.resolve(); pollStarted = 0; }
    if ((!pollTimer && !pollStarted) || stuck) pollSoon(0);
  }, 5000);
  const lookNow = () => { if (!document.hidden && mode === 'chat' && $textDialog.open) pollSoon(0); };
  document.addEventListener('visibilitychange', lookNow);
  addEventListener('online', lookNow);
  addEventListener('focus', lookNow);
  addEventListener('pageshow', lookNow);
  document.addEventListener('selectionchange', () => {
    if (!layoutPending || mode !== 'chat' || !$textDialog.open || liveSelection()) return;
    clearTimeout(selectionLayoutTimer);
    selectionLayoutTimer = setTimeout(() => {
      if (!layoutPending || liveSelection() || mode !== 'chat') return;
      layoutPending = false;
      const stick = nearBottom();
      layoutChat({ bottom: stick, keepTop: !stick });
      if (stick) $jump.hidden = true;
    }, 250);
  });
  let selectionLayoutTimer = null;

  // Keyboard and taps: Enter sends on desktop; on a phone Enter is a new line and Send sends.
  $composerInput.addEventListener('input', () => { autoGrow(); syncSend(); countChars(); saveDraftSoon(); $composerError.hidden = true; });
  $composerInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || event.shiftKey) return;
    if (coarse && !event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    void sendMessage();
  });
  $composerInput.addEventListener('focus', () => { $textDialog.classList.add('typing'); autoGrow(); });
  $composerInput.addEventListener('blur', () => { $textDialog.classList.remove('typing'); autoGrow(); });
  document.getElementById('composer-expand').addEventListener('click', () => setEditor(true));
  document.getElementById('composer-collapse').addEventListener('click', () => setEditor(false));
  $textDialog.addEventListener('cancel', (event) => { if (isEditing()) { event.preventDefault(); setEditor(false); } }); // Esc: out of the editor first
  viewportHooks.push(() => { if ($textDialog.open) autoGrow(); });
  // A message back in the box: as it is when the box is empty, else after what is there (a draft is never overwritten).
  function putInComposer(text) {
    if (dictation) return;
    if (!$composerInput.value.trim()) {
      $composerInput.value = text;
      $composerInput.setSelectionRange(text.length, text.length);
      autoGrow(); syncSend(); saveDraft();
      $composerInput.focus({ preventScroll: true });
    } else {
      $composerInput.setSelectionRange($composerInput.value.length, $composerInput.value.length);
      insertIntoComposer(`\n${text}`, false);
    }
  }

  // ---- what was sent lately: the last five messages of this person, from any session (and voice text typed into a terminal),
  // kept by the home account's API (/api/sent), so a message that went nowhere can be fetched back. The list button is beside
  // the message box; a copy is kept in this browser for when the server cannot be asked.
  let sentList = [];
  try { sentList = JSON.parse(store.get('sentCache') || '[]'); if (!Array.isArray(sentList)) sentList = []; } catch { sentList = []; }
  const keepSent = (list) => { sentList = list.slice(0, 5); store.set('sentCache', JSON.stringify(sentList)); };
  function rememberSent(text, agent) {
    keepSent([{ text, at: Math.floor(Date.now() / 1000), session: name, agent }, ...sentList.filter((e) => e.text !== text)]);
    fetch('/api/sent', { method: 'POST', credentials: 'same-origin', cache: 'no-store', keepalive: text.length < 30000, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, session: name || undefined, agent }) })
      .then((r) => (r.ok ? r.json() : null)).then((b) => { if (Array.isArray(b?.sent)) keepSent(b.sent); }).catch(() => {});
  }
  const $sentPop = document.getElementById('sent-pop');
  const $sentList = document.getElementById('sent-list');
  const $composerHistory = document.getElementById('composer-history');
  const agoShort = (t) => {
    const s = Math.max(0, Date.now() / 1000 - t);
    return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86400)} d ago`;
  };
  function renderSent() {
    $sentList.replaceChildren();
    if (!sentList.length) { $sentList.append(make('div', 'empty', 'Nothing sent yet. What you send from any session shows up here.')); return; }
    for (const e of sentList) {
      const b = make('button');
      b.type = 'button';
      b.append(make('span', 'st', e.text), make('span', 'sm', [e.session, e.agent === 'codex' ? 'Codex' : e.agent === 'gemini' ? 'Gemini' : e.agent === 'shell' ? 'terminal' : e.agent === 'claude' ? 'Claude' : '', agoShort(e.at)].filter(Boolean).join(' · ')));
      b.addEventListener('pointerdown', (event) => event.preventDefault());
      b.addEventListener('click', () => { setSentOpen(false); putInComposer(e.text); });
      $sentList.append(b);
    }
  }
  function setSentOpen(open) {
    $sentPop.hidden = !open;
    $composerHistory.setAttribute('aria-expanded', String(open));
    if (!open) return;
    renderSent();
    fetch('/api/sent', { credentials: 'same-origin', cache: 'no-store' }).then((r) => (r.ok ? r.json() : null))
      .then((b) => { if (Array.isArray(b?.sent)) { keepSent(b.sent); if (!$sentPop.hidden) renderSent(); } }).catch(() => {});
  }
  $composerHistory.addEventListener('click', () => setSentOpen($sentPop.hidden));
  document.addEventListener('pointerdown', (event) => { if (!$sentPop.hidden && !$sentPop.contains(event.target) && !$composerHistory.contains(event.target)) setSentOpen(false); }, true);
  $textDialog.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !$sentPop.hidden) { event.preventDefault(); event.stopPropagation(); setSentOpen(false); } }, true);

  // ---- voice input into the message box (voice.js): tap the mic, speak (Chinese or English), tap again. What is heard goes into
  // the box at the caret as it comes (the box is read-only meanwhile); Cancel puts the box back as it was.
  const $composerMic = document.getElementById('composer-mic');
  const $voiceStatus = document.getElementById('voice-status');
  const $voiceStatusText = document.getElementById('voice-status-text');
  const joinSpace = (before, text) => (before && text && /[A-Za-z0-9.,;:!?)]$/.test(before) && /^[A-Za-z0-9(]/.test(text) ? ' ' : '');
  function voiceLine(message, waiting) {
    $voiceStatusText.textContent = message;
    $voiceStatus.classList.toggle('voice-wait', waiting);
    $voiceStatus.hidden = false;
  }
  function startDictation() {
    if (dictation) { void finishDictation(); return; }
    if (!window.TmuxVoice?.supported()) { composerError('This browser cannot record audio here.'); return; }
    setSentOpen(false);
    $composerError.hidden = true;
    const value = $composerInput.value;
    const at = $composerInput.selectionStart ?? value.length;
    const d = { before: value.slice(0, at), after: value.slice($composerInput.selectionEnd ?? at), heard: '', original: value, caret: at };
    d.paint = () => {
      const head = d.before + joinSpace(d.before, d.heard) + d.heard;
      $composerInput.value = head + d.after;
      d.caret = head.length;
      autoGrow();
    };
    dictation = d;
    $composerInput.readOnly = true;
    $composer.classList.add('dictating');
    $composerMic.setAttribute('aria-pressed', 'true');
    $composerMic.setAttribute('aria-label', 'Stop voice input');
    syncSend();
    voiceLine('Starting the microphone…', true);
    d.session = window.TmuxVoice.start({
      onText: (final, partial) => { if (dictation === d) { d.heard = final + partial; d.paint(); } },
      onLevel: (v) => $voiceStatus.style.setProperty('--level', Math.min(1, v * 3).toFixed(2)),
      onState: (state, detail) => {
        if (dictation !== d) return;
        if (state === 'listening') voiceLine('Listening… speak, then tap the mic again.', false);
        else if (state === 'finishing') voiceLine('Finishing…', true);
        else if (state === 'error') { endDictation(d); composerError(detail); }
      },
    });
  }
  async function finishDictation() {
    const d = dictation;
    if (!d || d.stopping) return;
    d.stopping = true;
    const text = await d.session.stop();
    if (dictation !== d) return;
    d.heard = text;
    d.paint();
    endDictation(d);
  }
  function cancelDictation(keep = false) {
    const d = dictation;
    if (!d) return;
    d.session.cancel();
    if (!keep) { $composerInput.value = d.original; d.caret = d.before.length; }
    endDictation(d);
  }
  function endDictation(d) {
    if (dictation !== d) return;
    dictation = null;
    $composerInput.readOnly = false;
    $composer.classList.remove('dictating');
    $composerMic.setAttribute('aria-pressed', 'false');
    $composerMic.setAttribute('aria-label', 'Voice input');
    $voiceStatus.hidden = true;
    autoGrow(); syncSend(); saveDraft();
    try { $composerInput.setSelectionRange(d.caret, d.caret); } catch { /* not focusable now */ }
  }
  $composerMic.addEventListener('click', startDictation);
  document.getElementById('voice-cancel').addEventListener('click', () => cancelDictation());

  // ---- voice input into the terminal: the Voice button opens a panel over the key bar; it listens at once, the words can be
  // corrected, then Type (as if pasted) or Type + Enter. Kept in the sent list too.
  const $voicePanel = document.getElementById('voice-panel');
  const $voiceOpen = document.getElementById('voice-open');
  const $vpText = document.getElementById('vp-text');
  const $vpState = document.getElementById('vp-state');
  const $vpHint = document.getElementById('vp-hint');
  const $vpMic = document.getElementById('vp-mic');
  const $vpType = document.getElementById('vp-type');
  const $vpEnter = document.getElementById('vp-enter');
  let tvoice = null; // { session, base }
  function vpSync() {
    const on = !!tvoice;
    $vpMic.textContent = on ? (tvoice.stopping ? 'Finishing…' : 'Stop') : $vpText.value.trim() ? 'Speak more' : 'Speak';
    $vpMic.classList.toggle('rec', on);
    $vpMic.disabled = !!tvoice?.stopping;
    $vpType.disabled = $vpEnter.disabled = on || !$vpText.value.trim();
    $vpText.readOnly = on;
  }
  function vpListen() {
    if (tvoice) return;
    if (!window.TmuxVoice?.supported()) { $vpState.textContent = 'Voice input'; $vpHint.textContent = 'This browser cannot record audio here.'; return; }
    const base = $vpText.value.trim();
    const t = { base };
    tvoice = t;
    $vpState.textContent = 'Starting…';
    $vpHint.textContent = '';
    $voicePanel.classList.add('voice-wait');
    t.session = window.TmuxVoice.start({
      onText: (final, partial) => { if (tvoice === t) $vpText.value = base + joinSpace(base, final + partial) + final + partial; },
      onLevel: (v) => $voicePanel.style.setProperty('--level', Math.min(1, v * 3).toFixed(2)),
      onState: (state, detail) => {
        if (tvoice !== t) return;
        if (state === 'listening') { $voicePanel.classList.remove('voice-wait'); $vpState.textContent = 'Listening'; $vpHint.textContent = 'Chinese or English; tap Stop when done'; }
        else if (state === 'error') { tvoice = null; $voicePanel.classList.add('voice-wait'); $vpState.textContent = 'Voice input'; $vpHint.textContent = detail; vpSync(); }
      },
    });
    vpSync();
  }
  async function vpStop() {
    const t = tvoice;
    if (!t || t.stopping) return;
    t.stopping = true;
    vpSync();
    const text = await t.session.stop();
    if (tvoice !== t) return;
    $vpText.value = t.base + joinSpace(t.base, text) + text;
    tvoice = null;
    $voicePanel.classList.add('voice-wait');
    $vpState.textContent = 'Heard';
    $vpHint.textContent = $vpText.value.trim() ? 'correct it if needed, then Type' : 'nothing was heard';
    vpSync();
  }
  function setVoicePanel(open) {
    if (!open) { tvoice?.session.cancel(); tvoice = null; }
    $voicePanel.hidden = !open;
    $voiceOpen.setAttribute('aria-expanded', String(open));
    if (open) { $vpText.value = ''; vpListen(); }
    vpSync();
  }
  function vpTypeIt(enter) {
    const text = $vpText.value.trim();
    const term = activeTerm();
    if (!text || !term) return;
    rememberSent(text, 'shell');
    term.paste(text);
    if (enter) setTimeout(() => term.input('\r', true), 250); // apart from the paste: a TUI takes text and newline together as a paste
    setVoicePanel(false);
    if (!coarse) term.focus();
  }
  $voiceOpen.addEventListener('click', () => setVoicePanel($voicePanel.hidden));
  document.getElementById('vp-close').addEventListener('click', () => setVoicePanel(false));
  $vpMic.addEventListener('click', () => { if (tvoice) void vpStop(); else vpListen(); });
  $vpType.addEventListener('click', () => vpTypeIt(false));
  $vpEnter.addEventListener('click', () => vpTypeIt(true));
  $vpText.addEventListener('input', vpSync);

  $composerSend.addEventListener('click', () => { void sendMessage(); });
  $peekToggle.addEventListener('click', () => setPeek(!peekOpen));
  document.getElementById('working-screen').addEventListener('click', () => setPeek(!peekOpen)); // shows the screen, and hides it again
  document.getElementById('working-stop').addEventListener('click', () => { void sendKey('Escape'); });
  $workingNow.addEventListener('click', () => { void sendKey('SendNow'); });
  $jump.addEventListener('click', () => { toBottom(); $jump.hidden = true; });
  for (const [label, key, title] of [['Esc', 'Escape', 'Interrupt / cancel'], ['↑', 'Up'], ['↓', 'Down'], ['Enter', 'Enter'], ['1', '1'], ['2', '2'], ['3', '3'], ['y', 'y'], ['n', 'n'], ['Tab', 'Tab'], ['⇧Tab', 'BTab', 'Shift+Tab (cycle permission mode)'], ['Clear', 'C-u', 'Clear the input line']]) {
    const button = make('button', null, label);
    button.type = 'button';
    button.dataset.key = key;
    if (title) { button.title = title; button.setAttribute('aria-label', title); }
    $peekKeys.append(button);
  }
  $peekKeys.addEventListener('click', (event) => {
    const key = event.target.closest('button')?.dataset.key;
    if (key) void sendKey(key);
  });
  // Tapping these must not take focus from the message box, or the keyboard drops and the layout jumps under the finger.
  for (const node of [$composerSend, $peekToggle, $peekKeys, $jump, document.getElementById('working-stop'), document.getElementById('working-screen'), $workingNow,
    document.getElementById('composer-expand'), document.getElementById('composer-collapse'), $composerMic, $composerHistory, document.getElementById('voice-cancel')]) {
    node.addEventListener('pointerdown', (event) => event.preventDefault());
  }

  // Text size and reading width: an Aa panel under the heading, remembered per browser.
  const $fmt = document.getElementById('text-fmt'), $fmtPanel = document.getElementById('text-fmt-panel'), $scale = document.getElementById('text-scale');
  // Up to five times the normal size: on a phone held at arm's length, or an iPad across the room, 160 % was not enough.
  const SCALES = [0.8, 0.9, 1, 1.1, 1.2, 1.35, 1.5, 1.7, 2, 2.3, 2.6, 3, 3.5, 4, 4.5, 5];
  const $scaleRange = document.getElementById('text-scale-range');
  $scaleRange.max = String(SCALES.length - 1);
  let readScale = 1;
  let readWidth = 'normal';
  // a stored size that is not a step any more (an older list) goes to the nearest step
  const nearestScale = (v) => SCALES.reduce((best, x) => (Math.abs(x - v) < Math.abs(best - v) ? x : best), 1);
  function loadReadFormat() {
    const scale = +prefs.get('readScale');
    readScale = scale > 0 ? nearestScale(scale) : 1;
    const width = prefs.get('readWidth');
    readWidth = ['normal', 'wide', 'full'].includes(width) ? width : 'normal';
  }
  loadReadFormat();
  function applyReadFormat() {
    $textDialog.style.setProperty('--read-scale', String(readScale));
    $textDialog.dataset.width = readWidth;
    // which long edge the notch is on: rotated a quarter turn left (90) puts it on the left
    const angle = typeof window.orientation === 'number' ? window.orientation : screen.orientation?.angle;
    $textDialog.dataset.notch = !coarse ? '' : angle === 90 ? 'left' : angle === 270 || angle === -90 ? 'right' : '';
    $scale.textContent = `${Math.round(readScale * 100)}%`;
    $scaleRange.value = String(SCALES.indexOf(readScale));
    $scaleRange.setAttribute('aria-valuetext', `${Math.round(readScale * 100)}%`);
    for (const b of $fmtPanel.querySelectorAll('[data-width]')) b.setAttribute('aria-pressed', String(b.dataset.width === readWidth));
    const [smaller, larger] = $fmtPanel.querySelectorAll('[data-scale]');
    smaller.disabled = readScale === SCALES[0];
    larger.disabled = readScale === SCALES.at(-1);
  }
  $fmt.addEventListener('click', () => {
    const open = $fmtPanel.hidden;
    $fmtPanel.hidden = !open;
    $fmt.setAttribute('aria-pressed', String(open));
    $fmt.setAttribute('aria-expanded', String(open));
  });
  // keep the reader's place: remember how far through the text we are, restore it after the reflow
  function changeReadFormat(change) {
    const box = $textScroll, ratio = box.scrollHeight > box.clientHeight ? box.scrollTop / (box.scrollHeight - box.clientHeight) : 1;
    change();
    prefs.set('readScale', readScale);
    prefs.set('readWidth', readWidth);
    applyReadFormat();
    if (ratio > 0.995) toBottom();
    else { programmaticUntil = performance.now() + 200; box.scrollTop = ratio * (box.scrollHeight - box.clientHeight); }
  }
  $fmtPanel.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || button === $textRender) return;
    changeReadFormat(() => {
      if (button.dataset.scale) readScale = SCALES[Math.min(SCALES.length - 1, Math.max(0, SCALES.indexOf(readScale) + +button.dataset.scale))];
      if (button.dataset.width) readWidth = button.dataset.width;
    });
  });
  $scaleRange.addEventListener('input', () => changeReadFormat(() => { readScale = SCALES[+$scaleRange.value] ?? readScale; }));
  void prefs.ready.then((changed) => { if (changed.includes('readScale') || changed.includes('readWidth')) { loadReadFormat(); applyReadFormat(); } });
  // Taps here must not take focus from the message box either.
  for (const node of [$fmt, $fmtPanel]) node.addEventListener('pointerdown', (event) => { if (event.target.closest('button')) event.preventDefault(); });
  applyReadFormat();
  { // anything that takes height in the Read view changes the room left for the message box
    const watch = new ResizeObserver(() => { if ($textDialog.open) autoGrow(); });
    for (const node of [$textDialog, document.querySelector('.text-heading'), $fmtPanel, $textStatus, $textInstruction, $peek, $composerError]) watch.observe(node);
  }
  addEventListener('orientationchange', applyReadFormat);
  screen.orientation?.addEventListener?.('change', applyReadFormat);

  document.getElementById('text-instruction').textContent = plainHint;
  $read.addEventListener('click', () => openReader(false, $read));
  document.getElementById('text-done').addEventListener('click', () => $textDialog.close());
  // The view itself never scrolls (the conversation and the composer scroll inside it): scrolled, as iOS does to keep a focused
  // box in sight when the composer and the screen panel were taller than what the keyboard left, it hid the heading's buttons
  // under the status bar, out of reach.
  $textDialog.addEventListener('scroll', () => { if ($textDialog.scrollTop) $textDialog.scrollTop = 0; });
  $textDialog.addEventListener('close', () => {
    branchPanel?.reset();
    cancelDictation(true);
    setSentOpen(false);
    freezeTerminal(false);
    prefs.set('view', 'term');
    generation++;
    mode = null;
    Object.assign(chat, { items: [], start: 0, total: 0, file: null, loading: false });
    stopPolling();
    pending.length = 0;
    busy = false;
    asking = false;
    askingShown = false;
    peekOpen = false;
    $peek.hidden = true;
    $peekToggle.setAttribute('aria-pressed', 'false');
    $composer.hidden = true;
    $working.hidden = true;
    $jump.hidden = true;
    $composerError.hidden = true;
    saveDraft(); // the message stays in the box (and in this browser) for the next time the view opens
    $textDialog.classList.remove('typing', 'editing');
    $editorBar.hidden = true;
    editorReturn = null;
    autoGrow();
    const range = window.getSelection();
    if ($textOutput.contains(range?.anchorNode)) range.removeAllRanges();
    $textOutput.replaceChildren();
    $textDialog.classList.remove('claude', 'gemini', 'codex');
    opener.focus({ preventScroll: true });
    if (!coarse) w?.term?.focus();
    if ($scratch.open) showSheet($scratch); // what was over the Read view goes back over the terminal
    if ($copyPanel.open) showSheet($copyPanel);
  });
  $textRefresh.addEventListener('click', async () => {
    if ($textRefresh.disabled) return;
    $textRefresh.disabled = true;
    try {
      if (mode === 'chat') {
        if (renderOn && !libsReady()) { try { await loadLibs(); } catch { /* shown as plain text below */ } } // retry after a failed load
        refreshQueue = Promise.resolve(); // whatever an earlier refresh still waits for
        await refreshChat(true);
        pollSoon(1500);
      } else await populate();
    } catch { setStatus('Could not refresh. Try again, or refresh and sign in again if this continues.', true); }
    finally { $textRefresh.disabled = false; }
  });
  $textRender.addEventListener('click', async () => {
    renderOn = !renderOn;
    $textRender.setAttribute('aria-pressed', String(renderOn));
    if (renderOn) {
      try { await loadLibs(); chatStatus(); } catch { setStatus('Could not load the renderer · showing plain text', true); }
    }
    if (mode === 'chat') layoutChat();
  });
  // The reading area changes size when the keyboard opens, the message box grows or the screen panel opens;
  // a reader who was at the bottom stays at the bottom.
  $textScroll.addEventListener('scroll', () => {
    if (performance.now() >= programmaticUntil) atBottom = nearBottom();
    if (mode !== 'chat') return;
    if ($textScroll.scrollTop < 600) void loadOlder();
    if (atBottom) $jump.hidden = true;
  }, { passive: true });
  new ResizeObserver(() => { if (atBottom && mode === 'chat' && $textDialog.open) toBottom(); }).observe($textScroll);
  $textOutput.addEventListener('click', async (event) => {
    const link = event.target.closest?.('.file-link, a.path-link[data-path]');
    if (link) { event.preventDefault(); openFileLink(link); return; }
    const toggle = event.target.closest?.('.mm-toggle');
    if (toggle) { toggle.closest('.mermaid-box')?.classList.toggle('show-src'); return; }
    const button = event.target.closest?.('.copy-code');
    const code = button?.closest('.code-block')?.querySelector('code');
    if (!code) return;
    const ok = await copyText(code.textContent);
    button.textContent = ok ? 'Copied' : 'Copy';
    setTimeout(() => { button.textContent = 'Copy'; }, 1600);
  });
  $textOutput.addEventListener('keydown', (event) => {
    if ((event.key === 'Enter' || event.key === ' ') && (event.target.classList?.contains('copy-code') || event.target.classList?.contains('mm-toggle'))) { event.preventDefault(); event.target.click(); }
    if (event.key === 'Enter' && event.target.classList?.contains('file-link') && event.target.tagName !== 'A') { event.preventDefault(); openFileLink(event.target); }
  });
  function hideMenu(focusTerminal = false) {
    $menu.hidden = true;
    if (focusTerminal) w?.term?.focus();
  }
  function legacyCopy(text) {
    const previousFocus = document.activeElement;
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.readOnly = true;
    textarea.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    ($textDialog.open ? $textDialog : document.body).append(textarea);
    textarea.select();
    try { return document.execCommand('copy'); }
    finally { textarea.remove(); previousFocus?.focus(); }
  }
  async function copySelection() {
    const text = selection();
    hideMenu();
    if (!text) { clipboardNotice(selectionHint); if (!$textDialog.open) w?.term?.focus(); return; }
    await copyText(text);
  }
  async function copyText(text) {
    try {
      try {
        if (!navigator.clipboard?.writeText) throw new Error('Clipboard API unavailable');
        await navigator.clipboard.writeText(text);
      } catch {
        if (!legacyCopy(text)) throw new Error('Clipboard access blocked');
      }
      clipboardNotice('Copied to clipboard');
      return true;
    } catch {
      clipboardNotice(coarse && $textDialog.open
        ? 'Clipboard access was blocked. Long-press the text and choose Copy from the selection menu.'
        : `Clipboard access was blocked. Allow clipboard access or use ${isMac ? 'Cmd' : 'Ctrl'}+C to copy the selected text.`, true);
      return false;
    } finally { if (!$textDialog.open) w?.term?.focus(); }
  }
  function copyKey(event) {
    if ($textDialog.open) return; // the reading view is plain text: the browser's own copy does it
    if (event.isComposing || event.altKey || (!event.ctrlKey && !event.metaKey) || event.key.toLowerCase() !== 'c' || !selection()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void copySelection();
  }
  document.addEventListener('keydown', (event) => {
    if (event.target.closest?.('input, textarea, [contenteditable="true"]')) return;
    copyKey(event);
  }, true);
  $menuCopy.addEventListener('click', () => { void copySelection(); });
  document.getElementById('menu-select-all').addEventListener('click', () => {
    w?.term?.selectAll();
    hideMenu(true);
  });
  // The clipboard into a terminal (bracketed when the program asked for it); `fallback` when the browser will not hand it over.
  async function pasteInto(term, fallback) {
    try {
      if (!navigator.clipboard?.readText) throw new Error('Clipboard API unavailable');
      const text = await navigator.clipboard.readText();
      if (text) term?.paste(text);
    } catch { fallback(); return; }
    if (!coarse) term?.focus();
  }
  document.getElementById('menu-paste').addEventListener('click', () => {
    hideMenu();
    void pasteInto(w?.term, () => { clipboardNotice(`Use ${isMac ? 'Cmd' : 'Ctrl'}+V to paste, or allow clipboard access for this site.`, true); w?.term?.focus(); });
  });
  function openMenu(x, y) {
    $menuCopy.disabled = !selection();
    $menu.hidden = false;
    const rect = $menu.getBoundingClientRect();
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0;
    const top = viewport?.offsetTop || 0;
    const width = viewport?.width || innerWidth;
    const height = viewport?.height || innerHeight;
    $menu.style.left = `${Math.max(left + 8, Math.min(x, left + width - rect.width - 8))}px`;
    $menu.style.top = `${Math.max(top + 8, Math.min(y, top + height - rect.height - 8))}px`;
    $menu.querySelector('button:not(:disabled)')?.focus();
  }
  $menu.addEventListener('contextmenu', (event) => { event.preventDefault(); });
  $menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' || event.key === 'Tab') { hideMenu(event.key === 'Escape'); return; }
    const buttons = [...$menu.querySelectorAll('button:not(:disabled)')];
    const index = buttons.indexOf(document.activeElement);
    let next;
    if (event.key === 'ArrowDown') next = (index + 1) % buttons.length;
    if (event.key === 'ArrowUp') next = (index - 1 + buttons.length) % buttons.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = buttons.length - 1;
    if (next === undefined) return;
    event.preventDefault();
    buttons[next]?.focus();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!$menu.contains(event.target)) hideMenu();
  });
  window.addEventListener('resize', () => hideMenu());

  // ---- upload: files or a folder into a new folder on the server (api/uploads), then their paths are pasted into the terminal
  // or the Read view's message box, and copied. What was picked is packed into one tar here (a folder keeps its tree) and sent
  // in pieces: the proxy limits the size of one request, and a piece that fails is just sent again from where the server stands.
  const $upload = document.getElementById('upload');
  const $uploadDialog = document.getElementById('upload-dialog');
  const $uploadPick = document.getElementById('upload-pick');
  const $uploadFiles = document.getElementById('upload-files');
  const $uploadFolder = document.getElementById('upload-folder');
  const $uploadProgress = document.getElementById('upload-progress');
  const $uploadWhat = document.getElementById('upload-what');
  const $uploadBar = document.getElementById('upload-bar');
  const $uploadCount = document.getElementById('upload-count');
  const $uploadResult = document.getElementById('upload-result');
  const $uploadDoneText = document.getElementById('upload-done-text');
  const $uploadPaths = document.getElementById('upload-paths');
  const $uploadError = document.getElementById('upload-error');
  const $uploadClose = document.getElementById('upload-close');
  const $uploadCopy = document.getElementById('upload-copy');
  const $uploadPaste = document.getElementById('upload-paste');
  const canPickFolder = 'webkitdirectory' in $uploadFolder;
  if (!canPickFolder) document.getElementById('upload-pick-folder').hidden = true; // two choices left: files, clipboard
  else $uploadPick.querySelector('.upload-choices').classList.add('three');
  let uploadTarget = 'term'; // where Paste puts the paths: 'term' or 'composer' (the Read view's message box)
  let uploading = null; // { id, xhr, cancelled } while sending
  let uploadText = '';
  let uploadCopied = false;
  const copyUploaded = () => (uploadCopied || !uploadText ? Promise.resolve(uploadCopied)
    : navigator.clipboard?.writeText(uploadText.trim()).then(() => {
      if (!uploadCopied) $uploadDoneText.textContent += ' (copied)';
      return (uploadCopied = true);
    }, () => false) ?? Promise.resolve(false));
  const enc = new TextEncoder();
  const formatBytes = (n) => (n < 1024 ? `${n} B` : n < 2 ** 20 ? `${(n / 1024).toFixed(0)} KB` : n < 2 ** 30 ? `${(n / 2 ** 20).toFixed(1)} MB` : `${(n / 2 ** 30).toFixed(2)} GB`);
  // A shell word: left bare when that is safe, otherwise in single quotes.
  const shellWord = (p) => (/^[\w@%+=:,./~-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);
  function tarHeader(name, size, mtime, type) {
    const h = new Uint8Array(512);
    const put = (text, at, len) => h.set(enc.encode(text).subarray(0, len), at);
    const oct = (n, len) => `${n.toString(8).padStart(len - 1, '0')}\0`;
    put(name, 0, 100);
    put(oct(0o644, 8), 100, 8);
    put(oct(0, 8), 108, 8);
    put(oct(0, 8), 116, 8);
    put(oct(size, 12), 124, 12);
    put(oct(mtime, 12), 136, 12);
    put('        ', 148, 8);
    put(type, 156, 1);
    put('ustar\0' + '00', 257, 8);
    let sum = 0;
    for (const b of h) sum += b;
    put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
    return h;
  }
  const pad = (n) => new Uint8Array((512 - (n % 512)) % 512);
  // ustar holds names of up to 100 ASCII bytes; anything longer or non-ASCII (中文 names) goes in a pax record before the entry.
  function tarOf(entries) {
    const parts = [];
    for (const { name, file } of entries) {
      const mtime = Math.floor((file.lastModified || Date.now()) / 1000);
      if (enc.encode(name).length > 100 || /[^\x20-\x7e]/.test(name)) {
        const body = ` path=${name}\n`; // "<length> path=<name>\n", where <length> counts its own digits too
        const n = enc.encode(body).length;
        let len = n + 1;
        while (len !== n + String(len).length) len = n + String(len).length;
        const record = enc.encode(`${len}${body}`);
        parts.push(tarHeader('PaxHeader', record.length, mtime, 'x'), record, pad(record.length));
      }
      parts.push(tarHeader(name.replace(/[^\x20-\x7e]/g, '_').slice(-100), file.size, mtime, '0'), file, pad(file.size));
    }
    parts.push(new Uint8Array(1024));
    return new Blob(parts);
  }
  // Names as the tar will hold them: no empty, '.' or '..' parts; two picked files with one name (photos often are
  // image.jpg) become "image.jpg" and "image (2).jpg".
  function tarEntries(files, folder) {
    const taken = new Set();
    return files.map((file) => {
      let name = (folder && file.webkitRelativePath || file.name).split('/').filter((p) => p && p !== '.' && p !== '..').join('/').replace(/[\u0000-\u001f\u007f]/g, '_') || 'file';
      if (!folder) {
        const dot = name.lastIndexOf('.') > 0 ? name.lastIndexOf('.') : name.length;
        for (let i = 2; taken.has(name); i++) name = `${name.slice(0, dot).replace(/ \(\d+\)$/, '')} (${i})${name.slice(dot)}`;
        taken.add(name);
      }
      return { name, file };
    });
  }
  function uploadView(state) {
    $uploadPick.hidden = state !== 'pick';
    $uploadProgress.hidden = state !== 'sending';
    $uploadResult.hidden = state !== 'done';
    $uploadCopy.hidden = $uploadPaste.hidden = state !== 'done';
    if (state !== 'done') $uploadError.hidden = true;
    $uploadClose.textContent = state === 'done' ? 'Done' : 'Cancel';
  }
  function openUpload(target) {
    if ($uploadDialog.open) return;
    uploadTarget = target;
    hideMenu();
    hideCmdMenu();
    uploadView('pick');
    $uploadText.hidden = true;
    $uploadTextBox.value = '';
    $uploadPickText.hidden = readOnly; // nothing can be typed into somebody else's session from here
    $uploadTextWhere.textContent = target === 'composer' ? 'Your clipboard, into the message box' : 'Your clipboard, straight into the terminal';
    $uploadDialog.showModal();
  }
  const uploadApi = (method, endpoint, body) => fetch(`api/uploads${endpoint}`, {
    method, credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body),
  });
  // One piece with XMLHttpRequest, for its upload progress (fetch has none): resolves with { status, body }.
  const sendPiece = (id, at, blob, onProgress) => new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    uploading.xhr = xhr;
    xhr.open('PUT', `api/uploads/${id}?offset=${at}`);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => { let body = {}; try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ } resolve({ status: xhr.status, body }); };
    xhr.onerror = xhr.onabort = xhr.ontimeout = () => resolve({ status: 0, body: {} });
    xhr.send(blob);
  });
  async function uploadPicked(files, folder) {
    if (!files.length) return;
    const entries = tarEntries(files, folder);
    const top = [...new Set(entries.map((e) => e.name.split('/')[0]))];
    const tar = tarOf(entries);
    const bytes = files.reduce((n, f) => n + f.size, 0);
    $uploadWhat.textContent = folder ? `Folder “${top[0]}”: ${files.length} file${files.length === 1 ? '' : 's'}, ${formatBytes(bytes)}`
      : files.length === 1 ? `“${top[0]}”, ${formatBytes(bytes)}` : `${files.length} files, ${formatBytes(bytes)}`;
    $uploadBar.value = 0;
    $uploadCount.textContent = 'Starting…';
    uploadView('sending');
    const job = uploading = { id: null, xhr: null, cancelled: false };
    const fail = (message) => { if (job.cancelled) return; uploading = null; uploadView('pick'); $uploadError.textContent = message; $uploadError.hidden = false; };
    try {
      let res = await uploadApi('POST', '', { size: tar.size });
      if (!res.ok) { const why = (await res.json().catch(() => ({}))).error; return fail(`Upload refused: ${why || `HTTP ${res.status}`}`); }
      const { id, piece: max } = await res.json();
      job.id = id;
      const piece = Math.min(max || 8 << 20, 8 << 20);
      let at = 0;
      let failures = 0;
      const started = Date.now();
      while (at < tar.size) {
        if (job.cancelled) return;
        const r = await sendPiece(id, at, tar.slice(at, Math.min(tar.size, at + piece)), (loaded) => {
          const done = Math.min(tar.size, at + loaded);
          $uploadBar.value = done / tar.size;
          const rate = done / Math.max(1, (Date.now() - started) / 1000);
          $uploadCount.textContent = `${formatBytes(done)} of ${formatBytes(tar.size)}${done > 2 ** 20 ? ` · ${formatBytes(rate)}/s` : ''}`;
        });
        if (job.cancelled) return;
        if ((r.status === 200 || r.status === 409) && Number.isSafeInteger(r.body.received)) { at = r.body.received; failures = 0; continue; }
        if (r.status === 404) return fail('The upload was dropped by the server (it may have restarted). Try again.');
        if (r.status && r.status < 500 && r.status !== 429) return fail(`Upload refused: ${r.body.error || `HTTP ${r.status}`}`);
        if (++failures > 6) return fail('The connection keeps failing. Check your network and try again.');
        $uploadCount.textContent = `Connection lost, retrying (${failures})…`;
        await new Promise((resolve) => setTimeout(resolve, 1000 * failures));
      }
      $uploadBar.value = 1;
      $uploadCount.textContent = 'Unpacking…';
      res = await uploadApi('POST', `/${id}/done`, { top });
      const body = await res.json().catch(() => ({}));
      if (job.cancelled) return;
      if (!res.ok || !Array.isArray(body.paths)) return fail(`Upload failed: ${body.error || `HTTP ${res.status}`}`);
      uploading = null;
      showUploaded(body.paths);
    } catch {
      fail('No connection. Check your network and try again.');
    }
  }
  function showUploaded(paths) {
    uploadText = `${paths.map(shellWord).join(' ')} `;
    $uploadPaths.value = paths.join('\n');
    const toComposer = uploadTarget === 'composer';
    $uploadPaste.textContent = toComposer ? 'Add to message' : 'Paste into terminal';
    uploadView('done');
    $uploadPaths.style.height = 'auto'; // as tall as the wrapped paths (the CSS caps it)
    $uploadPaths.style.height = `${$uploadPaths.scrollHeight + 2}px`;
    $uploadPaste.hidden = toComposer ? $composerInput.disabled : readOnly;
    $uploadDoneText.textContent = `Uploaded ${paths.length === 1 ? 'to' : `${paths.length} items to`}:`;
    // Copied at once where the browser allows it. Safari only lets a tap write the clipboard, so there the tap on Paste,
    // Copy or Done does it.
    uploadCopied = false;
    void copyUploaded();
    ($uploadPaste.hidden ? $uploadCopy : $uploadPaste).focus();
  }
  function cancelUpload() {
    const job = uploading;
    uploading = null;
    if (!job) return;
    job.cancelled = true;
    job.xhr?.abort();
    if (job.id) uploadApi('DELETE', `/${job.id}`).catch(() => {});
  }
  // ---- from the clipboard: an image (a screenshot) or a file. The Clipboard button reads it (the browser may ask first); a paste
  // into the box under it, anywhere while the dialog is open, into a terminal or into the message box brings the same. A
  // nameless or "image.png" one is named by the time it came, so the files of several pastes can be told apart.
  const CLIP_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic', 'image/svg+xml': 'svg', 'application/pdf': 'pdf' };
  function clipName(file, i) {
    if (file.name && !/^image\.\w+$/i.test(file.name)) return file;
    const d = new Date();
    const two = (n) => String(n).padStart(2, '0');
    const when = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
    const ext = CLIP_EXT[file.type] || (file.type.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'bin';
    return new File([file], `clipboard-${when}${i ? `-${i + 1}` : ''}.${ext}`, { type: file.type, lastModified: d.getTime() });
  }
  function pastedFiles(data) {
    if (!data) return [];
    let files = [...(data.files || [])];
    if (!files.length) files = [...(data.items || [])].filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter(Boolean);
    return files.map(clipName);
  }
  const $pasteZone = document.getElementById('upload-pastezone');
  const uploadHint = (message) => { $uploadError.textContent = message; $uploadError.hidden = false; $pasteZone.focus(); };
  async function uploadClipboard() {
    $uploadError.hidden = true;
    const blobs = [];
    try {
      if (!navigator.clipboard?.read) throw new Error('no clipboard reading here');
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((t) => !t.startsWith('text/') && !t.startsWith('web '));
        if (type) blobs.push(await item.getType(type));
      }
    } catch { uploadHint('The browser did not hand over the clipboard. Paste into the box below instead.'); return; }
    if (!blobs.length) { uploadHint('There is no image or file on the clipboard, only text. Copy an image or take a screenshot, or paste into the box below.'); return; }
    void uploadPicked(blobs.map((blob, i) => clipName(new File([blob], '', { type: blob.type }), i)), false);
  }
  // a paste that carries files: upload them (true), or leave it to whoever else handles a paste (false)
  function uploadPasted(event, target) {
    const files = pastedFiles(event.clipboardData);
    if (!files.length || uploading || readOnly) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!$uploadDialog.open) openUpload(target);
    if (!$uploadPick.hidden) void uploadPicked(files, false);
    return true;
  }
  document.getElementById('upload-pick-clipboard').addEventListener('click', () => { void uploadClipboard(); });
  document.addEventListener('paste', (e) => { if ($uploadDialog.open && !$uploadPick.hidden) uploadPasted(e, uploadTarget); });
  $pasteZone.addEventListener('paste', (e) => {
    if (uploadPasted(e, uploadTarget)) return;
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain') || '';
    if (text && !readOnly) showTextBox('That was text: check it, then Send.', text);
    else uploadHint(text ? 'That was text, not an image or a file.' : 'Nothing that can be uploaded was pasted.');
  });
  $pasteZone.addEventListener('beforeinput', (e) => { if (e.inputType !== 'insertFromPaste') e.preventDefault(); }); // nothing is typed into it
  $pasteZone.addEventListener('input', () => { $pasteZone.textContent = ''; });
  $composerInput.addEventListener('paste', (e) => { uploadPasted(e, 'composer'); });
  $upload.addEventListener('click', () => openUpload('term'));
  document.getElementById('composer-attach').addEventListener('click', () => openUpload('composer'));
  document.getElementById('upload-pick-files').addEventListener('click', () => { $uploadFiles.value = ''; $uploadFiles.click(); });
  document.getElementById('upload-pick-folder').addEventListener('click', () => { $uploadFolder.value = ''; $uploadFolder.click(); });
  $uploadFiles.addEventListener('change', () => { void uploadPicked([...$uploadFiles.files], false); });
  $uploadFolder.addEventListener('change', () => { void uploadPicked([...$uploadFolder.files], true); });
  $uploadClose.addEventListener('click', () => {
    if (!$uploadResult.hidden) void copyUploaded();
    $uploadDialog.close();
  });
  $uploadDialog.addEventListener('close', () => {
    cancelUpload();
    if (uploadTarget === 'composer' && $textDialog.open) return;
    if (!coarse) w?.term?.focus();
  });
  $uploadCopy.addEventListener('click', async () => {
    uploadCopied = false;
    let ok = await copyUploaded();
    if (!ok) { // no Clipboard API: copy the box's text, now the one line that is pasted
      $uploadPaths.value = uploadText.trim();
      $uploadPaths.focus();
      $uploadPaths.select();
      try { ok = document.execCommand('copy'); } catch { /* blocked */ }
    }
    $uploadCopy.textContent = ok ? 'Copied' : 'Select and copy';
    setTimeout(() => { $uploadCopy.textContent = 'Copy'; }, 1600);
  });
  // text into the Read view's message box at the cursor (a space first when it would touch the word before)
  function insertIntoComposer(text, spaced = true) {
    const value = $composerInput.value;
    const at = $composerInput.selectionStart ?? value.length;
    const before = value.slice(0, at);
    const insert = `${spaced && before && !/\s$/.test(before) ? ' ' : ''}${text}`;
    $composerInput.value = before + insert + value.slice($composerInput.selectionEnd ?? at);
    $composerInput.setSelectionRange(at + insert.length, at + insert.length);
    autoGrow();
    syncSend();
    saveDraft();
    $composerInput.focus();
  }
  $uploadPaste.addEventListener('click', () => {
    void copyUploaded();
    $uploadDialog.close();
    if (uploadTarget === 'composer') insertIntoComposer(uploadText);
    else {
      activeTerm()?.paste(uploadText); // bracketed when the program asked for it: Claude Code then attaches a pasted image path
      if (!coarse) w?.term?.focus();
    }
  });

  // ---- Paste text: the clipboard into the terminal (or the message box) in one tap, for phones, where the terminal's own
  // paste is hard to reach. navigator.clipboard.readText() has to start inside the tap: iOS Safari then shows a small "Paste"
  // bubble that must be tapped (dismissing it rejects), Android Chrome asks once for clipboard permission, Firefox shows its
  // own Paste item; a page that is not https has no clipboard API at all. Whenever the text does not come (refused, no API,
  // nothing but an image on the clipboard), a box takes it instead: long-press, Paste, Send. The terminal gets it as a paste
  // (bracketed when the program asked for it), so a shell or Claude does not run it before Enter.
  const $uploadPickText = document.getElementById('upload-pick-text');
  const $uploadTextWhere = document.getElementById('upload-text-where');
  const $uploadText = document.getElementById('upload-text');
  const $uploadTextBox = document.getElementById('upload-text-box');
  const $uploadTextHint = document.getElementById('upload-text-hint');
  const $uploadTextInfo = document.getElementById('upload-text-info');
  const $uploadTextSend = document.getElementById('upload-text-send');
  const lineCount = (text) => text.replace(/\n$/, '').split('\n').length;
  const sizeOf = (text) => { const n = lineCount(text); return n > 1 ? `${n} lines` : `${text.length} character${text.length === 1 ? '' : 's'}`; };
  function syncTextSend() {
    const text = $uploadTextBox.value;
    $uploadTextSend.disabled = !text;
    $uploadTextInfo.textContent = text ? sizeOf(text) : '';
  }
  function showTextBox(hint, text = '') {
    $uploadText.hidden = false;
    $uploadTextHint.textContent = hint;
    $uploadTextHint.hidden = !hint;
    if (text) $uploadTextBox.value = text;
    syncTextSend();
    $uploadTextBox.focus({ preventScroll: true });
    $uploadText.scrollIntoView({ block: 'nearest' });
  }
  function deliverText(text) {
    const toComposer = uploadTarget === 'composer' && $textDialog.open;
    $uploadDialog.close();
    if (toComposer) { insertIntoComposer(text, false); return; }
    const term = activeTerm();
    if (!term) return;
    term.paste(text);
    if (!coarse) term.focus();
    clipboardNotice(`Pasted ${sizeOf(text)}`);
  }
  async function pasteClipboardText() {
    let text;
    try {
      if (!navigator.clipboard?.readText) throw new Error('no clipboard reading here');
      text = await navigator.clipboard.readText(); // called before any other await: it needs the tap
    } catch {
      showTextBox(coarse ? 'The browser did not hand the clipboard over. Long-press the box, choose Paste, then Send.'
        : `The browser did not hand the clipboard over. Paste into the box (${isMac ? '⌘V' : 'Ctrl+V'}), then Send.`);
      return;
    }
    if (!text) { showTextBox('There is no text on the clipboard (an image goes through Clipboard image below). You can type or paste into the box.'); return; }
    deliverText(text);
  }
  $uploadPickText.addEventListener('click', () => { void pasteClipboardText(); });
  $uploadTextBox.addEventListener('input', syncTextSend);
  $uploadTextBox.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing && $uploadTextBox.value) { e.preventDefault(); deliverText($uploadTextBox.value); }
  });
  $uploadTextSend.addEventListener('click', () => { if ($uploadTextBox.value) deliverText($uploadTextBox.value); });

  const updateUrl = () => {
    const url = new URL(location.href);
    url.searchParams.set('s', name);
    url.searchParams.set('id', sessionId);
    url.searchParams.set('instance', sessionInstance);
    history.replaceState(null, '', url);
  };
  function beginRename() {
    if (!sessionId || renamePending || closing) return;
    editing = true;
    $input.value = name;
    $input.removeAttribute('aria-invalid');
    $title.hidden = true;
    $input.hidden = false;
    $input.focus();
    $input.select();
    showNotice('Press Enter or click away to save · Esc to cancel');
  }
  function endRename() {
    editing = false;
    $input.hidden = true;
    $title.hidden = false;
    $input.removeAttribute('aria-invalid');
  }
  function saveRename() {
    if (renamePending) return renamePending;
    if (!editing) return Promise.resolve(true);
    const next = $input.value.trim();
    if (!/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,47}$/u.test(next)) {
      $input.setAttribute('aria-invalid', 'true');
      showNotice('Use 1–48 characters starting with a letter or number. Letters, numbers, spaces, - and _ are allowed.', true);
      $input.focus();
      return Promise.resolve(false);
    }
    endRename();
    if (next === name) { $notice.hidden = true; return Promise.resolve(true); }
    $title.disabled = true;
    showNotice('Saving name…');
    renamePending = (async () => {
      try {
        const res = await fetch(`api/sessions/${encodeURIComponent(sessionId)}`, {
          method: 'PATCH', credentials: 'same-origin', cache: 'no-store',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: next, instance: sessionInstance }),
        });
        if (res.status === 409) throw new Error('That name is already in use. Choose another name.');
        if (res.status === 404) throw new Error('This session has ended. Return to the session list.');
        if (!res.ok) throw new Error('Could not rename the session. Try again, or refresh and sign in again if this continues.');
        name = (await res.json()).name;
        renderName();
        updateUrl();
        showNotice('Name saved', false, true);
        return true;
      } catch (error) {
        editing = true;
        $input.value = next;
        $title.hidden = true;
        $input.hidden = false;
        $input.setAttribute('aria-invalid', 'true');
        $input.focus();
        showNotice(error.message, true);
        return false;
      } finally {
        renamePending = null;
        $title.disabled = false;
      }
    })();
    return renamePending;
  }
  $title.addEventListener('click', beginRename);
  document.getElementById('rename').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!composing) void saveRename();
  });
  $input.addEventListener('blur', () => { if (!composing) void saveRename(); });
  $input.addEventListener('compositionstart', () => { composing = true; });
  $input.addEventListener('compositionend', () => {
    composing = false;
    if (editing && document.activeElement !== $input) void saveRename();
  });
  $input.addEventListener('input', () => { $input.removeAttribute('aria-invalid'); });
  $input.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    endRename();
    $notice.hidden = true;
    w?.term?.focus();
  });
  document.getElementById('back').addEventListener('click', async (event) => {
    event.preventDefault();
    if (await saveRename()) { detach(); location.assign('./'); }
  });

  // ---- explicitly confirmed session destruction
  $close.addEventListener('click', async () => {
    if (!sessionId || closing || $dialog.open) return;
    $close.disabled = true;
    const saved = await saveRename();
    $close.disabled = false;
    if (!saved) return;
    document.getElementById('close-name').textContent = name;
    $closeError.hidden = true;
    $dialog.showModal();
    $cancel.focus();
  });
  $cancel.addEventListener('click', () => { if (!closing) $dialog.close(); });
  $dialog.addEventListener('cancel', (event) => { if (closing) event.preventDefault(); });
  $confirm.addEventListener('click', async () => {
    if (closing) return;
    closing = true;
    $confirm.disabled = $cancel.disabled = $close.disabled = true;
    $confirm.textContent = 'Closing…';
    $closeError.hidden = true;
    try {
      const res = await fetch(`api/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirmed: true, instance: sessionInstance }),
      });
      // Already gone is also a successful exit; never fall back to a name or another session.
      if (!res.ok && res.status !== 404) throw new Error('Could not close the session. Try again, or refresh and sign in again if this continues.');
      detach();
      location.replace('./');
    } catch (error) {
      $closeError.textContent = error.message;
      $closeError.hidden = false;
      closing = false;
      $confirm.disabled = $cancel.disabled = $close.disabled = false;
      $confirm.textContent = 'Close session';
    }
  });

  // ---- key bar
  // Up/down and left/right are told apart by colour, and on a phone a key sits between the two pairs so a thumb does not hit
  // the wrong one. A tablet has room for bigger keys, Ctrl+C and Send now, and arrows laid out as arrows, with Enter in the middle.
  // Page up/down are not on the bar: they float as bubbles on both edges of the terminal (#pager-left/right). On a touch screen
  // ← and → held offer 5×, 10× and 20× (#arrow-pop) instead of repeating. `only` keys are hidden where they mean nothing.
  const K = {
    esc: { l: 'Esc', s: '\x1b' }, menu: { menu: true, title: 'Common commands' },
    ctrlu: { l: '^U', s: '\x15', cls: 'ctl', title: 'Ctrl+U: clear the line' },
    ctrla: { l: '^A', s: '\x01', cls: 'ctl', title: 'Ctrl+A: start of the line' },
    ctrle: { l: '^E', s: '\x05', cls: 'ctl', title: 'Ctrl+E: end of the line' },
    bs: { l: '⌫', s: '\x7f', rep: 1, cls: 'bs', title: 'Backspace' },
    up: { l: '↑', s: '\x1b[A', rep: 1, cls: 'v', title: 'Up' }, down: { l: '↓', s: '\x1b[B', rep: 1, cls: 'v', title: 'Down' },
    left: { l: '←', s: '\x1b[D', rep: 1, multi: 1, cls: 'h', title: 'Left' }, right: { l: '→', s: '\x1b[C', rep: 1, multi: 1, cls: 'h', title: 'Right' },
    tab: { l: 'Tab', s: '\t' }, btab: { l: '⇧Tab', s: '\x1b[Z', title: 'Shift+Tab (Claude: cycle the permission mode)' },
    ctrlc: { l: '^C', s: '\x03', cls: 'warn', title: 'Ctrl+C: interrupt (pressed twice, it quits Claude)' },
    // Claude Code's chat:sendNow chord: a message queued while Claude works is sent at once, interrupting the turn
    now: { l: 'Send now', s: '\x18\x13', cls: 'now', only: 'claude', title: 'Send now (Ctrl+X Ctrl+S): Claude sends the queued message at once, interrupting its turn' },
    nowg: { l: 'Send now', s: '\x1bm', cls: 'now', only: 'gemini', title: 'Send now (Alt+M): agy sends what is typed at once instead of queueing it' },
    pipe: { l: '|', s: '|' }, slash: { l: '/', s: '/' }, tilde: { l: '~', s: '~' },
    enter: { l: DEVICE === 'phone' ? '⏎' : 'Enter', s: '\r', cls: 'enter', title: 'Enter' }, // a phone's key is too narrow for the word
    pgup: { svg: '<path d="m7 11 5-5 5 5M7 18l5-5 5 5"/>', s: '\x1b[5~', rep: 1, title: 'Page up' },
    pgdn: { svg: '<path d="m7 6 5 5 5-5M7 13l5 5 5-5"/>', s: '\x1b[6~', rep: 1, title: 'Page down' },
  };
  // A phone's two rows (Enter takes the right edge of both): ↑↓ above, ←→ below, never one pair right over the other.
  const BAR = DEVICE === 'tablet'
    ? { main: ['esc', 'menu', 'ctrlc', 'ctrlu', 'ctrla', 'ctrle', 'bs', 'tab', 'now', 'nowg', 'btab', 'pipe', 'slash', 'tilde'], pad: ['up', 'left', 'enter', 'right', 'down'] }
    : DEVICE === 'phone'
      ? { main: ['esc', 'menu', 'tab', 'ctrlu', 'up', 'down', 'bs', 'enter', 'ctrla', 'left', 'right', 'ctrle', 'pipe', 'slash', 'tilde'] }
      : { main: ['esc', 'menu', 'tab', 'ctrla', 'ctrle', 'ctrlu', 'left', 'right', 'up', 'down', 'pipe', 'slash', 'tilde', 'bs', 'enter'] };
  // The commands menu (the second key). Typed text is submitted with a separate Enter a moment later: Claude Code treats text that
  // arrives together with a newline as a paste and would not submit it. `claude` is the only one with a guard: typed into a
  // running Claude it would be sent to it as a message. A row with `chips` is one row of choices (/effort max, xhigh, …).
  // Claude's own commands (only: 'claude') are hidden where Claude does not run, agy's (only: 'gemini') where agy does not, and
  // `claude` / `agy` (only: 'shell') where either runs (see applyMode).
  const COMMANDS = [
    { name: 'codex', hint: 'Start Codex', text: 'codex', enter: true, notInClaude: true, only: 'shell' },
    ...['resume', 'model', 'compact', 'status', 'new'].map(name => ({ name: '/' + name, hint: 'Codex', text: '/' + name, enter: true, only: 'codex' })),
    { name: 'claude', hint: 'Start, skip permissions', text: 'claude --dangerously-skip-permissions', enter: true, notInClaude: true, only: 'shell' },
    { name: '/resume', hint: 'Pick a past conversation', text: '/resume', enter: true, only: 'claude' },
    { name: '/compact', hint: 'Compress the context', text: '/compact', enter: true, only: 'claude' },
    { name: '/model', hint: 'Switch the model', text: '/model', enter: true, only: 'claude' },
    { name: '/effort', hint: 'Set the thinking effort', text: '/effort', enter: true, only: 'claude' },
    { name: '/effort', chips: ['max', 'xhigh', 'high', 'medium', 'low'], only: 'claude' },
    { name: 'Send now', hint: 'Queued message, at once', text: '\x18\x13', title: 'Ctrl+X Ctrl+S', only: 'claude' },
    // Gemini through agy (1.5): its own commands, the same idea. /effort there is also saved as agy's default for new sessions.
    { name: 'agy', hint: 'Start Gemini, skip permissions', text: 'agy --dangerously-skip-permissions', enter: true, notInClaude: true, only: 'shell' },
    { name: '/resume', hint: 'Pick a past conversation', text: '/resume', enter: true, only: 'gemini' },
    { name: '/compact', hint: 'Compress the context', text: '/compact', enter: true, only: 'gemini' },
    { name: '/model', hint: 'Switch the model', text: '/model', enter: true, only: 'gemini' },
    { name: '/effort', hint: 'Effort (also the default)', text: '/effort', enter: true, only: 'gemini' },
    { name: '/effort', chips: ['max', 'xhigh', 'high', 'medium', 'low'], only: 'gemini' },
    { name: '/usage', hint: 'Quota left', text: '/usage', enter: true, only: 'gemini' },
    { name: 'Mode', hint: 'Accept edits / auto / plan', text: '\x1b[Z', title: 'Shift+Tab: cycle agy\'s mode', only: 'gemini' },
    { name: 'Send now', hint: 'Typed text, not queued', text: '\x1bm', title: 'Alt+M: send what is typed at once instead of queueing it', only: 'gemini' },
    // either agent: branch the conversation into a new session (and open it), or quit and keep it under Stashed on the list
    { name: 'Fork', hint: 'New session, same conversation', action: 'fork', title: 'A new session on a branch of this conversation; this one is left as it is', only: 'agent' },
    { name: 'Switch', hint: 'To the other agent', hints: { codex: 'To Claude, with the conversation', claude: 'To agy, with the conversation', gemini: 'To Claude, with the conversation' }, action: 'switch', title: 'Quit this agent and start the other one here, given the conversation so far', only: 'agent' },
    { name: 'Stash', hint: 'Quit, resume it later', action: 'stash', title: 'Quit the agent here and keep it under Stashed on the session list', only: 'agent' },
    { name: 'Paste', hint: 'From the clipboard', paste: true, title: 'Paste the clipboard into the terminal' },
    { name: 'Ctrl-C', hint: 'Interrupt', hints: { gemini: 'Go back / dismiss' }, text: '\x03', title: 'Ctrl+C' },
  ];
  const $cmdMenu = document.getElementById('cmd-menu');
  let $cmdButton = null;
  const hideCmdMenu = () => {
    if ($cmdMenu.hidden) return;
    $cmdMenu.hidden = true;
    $cmdButton?.setAttribute('aria-expanded', 'false');
  };
  // ← / → held on a touch screen: a row of 5×, 10×, 20× over the key. Slide onto one and let go, or let go and tap one.
  const $arrowPop = document.getElementById('arrow-pop');
  const ARROW_TIMES = [5, 10, 20];
  let arrowFor = null; // the key button the row belongs to
  let arrowKey = null;
  function openArrowPop(button, k) {
    arrowFor = button;
    arrowKey = k;
    $arrowPop.replaceChildren(...ARROW_TIMES.map((n) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.dataset.n = String(n);
      option.setAttribute('role', 'menuitem');
      option.setAttribute('aria-label', `${k.title} ${n} times`);
      const times = document.createElement('small');
      times.textContent = `×${n}`;
      option.append(k.l, times);
      return option;
    }));
    $arrowPop.hidden = false;
    const app = document.getElementById('app').getBoundingClientRect();
    const r = button.getBoundingClientRect();
    $arrowPop.style.left = `${Math.max(6, Math.min(r.left + r.width / 2 - $arrowPop.offsetWidth / 2 - app.left, app.width - $arrowPop.offsetWidth - 6))}px`;
    $arrowPop.style.top = `${Math.max(6, r.top - app.top - $arrowPop.offsetHeight - 8)}px`;
    navigator.vibrate?.(8);
  }
  function closeArrowPop() { $arrowPop.hidden = true; arrowFor = arrowKey = null; }
  function hotArrow(x, y) { // the option under the finger (a little slack above and below), highlighted
    let n = 0;
    for (const option of $arrowPop.children) {
      const r = option.getBoundingClientRect();
      const on = x >= r.left - 3 && x <= r.right + 3 && y >= r.top - 16 && y <= r.bottom + 16;
      option.classList.toggle('hot', on);
      if (on) n = +option.dataset.n;
    }
    return n;
  }
  function repeatKey(k, n) { // a little apart, as if typed
    let i = 0;
    const tick = () => { send(k.s); if (++i < n) setTimeout(tick, 12); };
    tick();
  }
  $arrowPop.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the terminal's focus (and the phone keyboard)
  $arrowPop.addEventListener('click', (e) => {
    const option = e.target.closest('button');
    if (option && arrowKey) { repeatKey(arrowKey, +option.dataset.n); closeArrowPop(); }
  });
  document.addEventListener('pointerdown', (e) => { if (!$arrowPop.hidden && !$arrowPop.contains(e.target) && !arrowFor?.contains(e.target)) closeArrowPop(); }, true);
  window.addEventListener('resize', closeArrowPop);
  function keyButton(k, pos) {
    const b = document.createElement('button');
    b.type = 'button';
    if (k.cls) b.className = k.cls;
    if (k.only) b.classList.add(`${k.only}-only`);
    if (pos) b.dataset.pos = pos;
    const multi = !!k.multi && coarse;
    if (k.menu) {
      b.className = 'cmds';
      b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 8 4 4-4 4M13 17h5"/></svg>';
      b.setAttribute('aria-haspopup', 'menu');
      b.setAttribute('aria-expanded', 'false');
      $cmdButton = b;
    } else if (k.svg) b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${k.svg}</svg>`;
    else b.textContent = k.l;
    if (k.title) { b.title = k.title; b.setAttribute('aria-label', k.title); }
    let holdTimer = null;
    let repeatTimer = null;
    let gesture = null;
    const stopRepeat = () => { clearTimeout(holdTimer); clearInterval(repeatTimer); holdTimer = repeatTimer = null; };
    const cancel = () => { stopRepeat(); gesture = null; };
    const fire = k.menu ? () => toggleCmdMenu() : () => send(k.s);
    // Preserve terminal focus; touch-action allows native horizontal scrolling.
    // A tap fires on release, so starting a swipe never sends a key.
    b.addEventListener('pointerdown', (e) => {
      if (!e.isPrimary || e.button !== 0) return;
      e.preventDefault();
      cancel();
      gesture = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, repeated: false };
      if (multi) {
        try { b.setPointerCapture(e.pointerId); } catch { /* keeps getting the moves anyway */ }
        holdTimer = setTimeout(() => {
          if (!gesture || gesture.moved) return;
          gesture.repeated = true;
          openArrowPop(b, k);
        }, 380);
      } else if (k.rep) holdTimer = setTimeout(() => {
        if (!gesture || gesture.moved) return;
        gesture.repeated = true;
        fire();
        repeatTimer = setInterval(fire, 70);
      }, 350);
    });
    b.addEventListener('pointermove', (e) => {
      if (!gesture || gesture.id !== e.pointerId) return;
      if (arrowFor === b) { hotArrow(e.clientX, e.clientY); return; }
      if (Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) > 8) {
        gesture.moved = true;
        stopRepeat();
      }
    });
    b.addEventListener('pointerup', (e) => {
      if (!gesture || gesture.id !== e.pointerId) return;
      if (arrowFor === b) { // let go on an option: that many; elsewhere the row stays for a tap
        const n = hotArrow(e.clientX, e.clientY);
        cancel();
        if (n) { repeatKey(k, n); closeArrowPop(); }
        return;
      }
      const r = b.getBoundingClientRect();
      const tapped = !gesture.moved && !gesture.repeated
        && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      cancel();
      if (tapped) fire();
    });
    for (const type of ['pointercancel', 'pointerleave', 'lostpointercapture']) b.addEventListener(type, cancel);
    b.addEventListener('click', (e) => { e.preventDefault(); if (e.detail === 0) fire(); });
    b.addEventListener('contextmenu', (e) => e.preventDefault());
    return b;
  }
  $keys.classList.add(DEVICE);
  document.documentElement.classList.add(`dev-${DEVICE}`); // on <html>: the dialogs outside #app follow it too
  // A row of buttons that scrolls sideways when it does not fit: a fade on the edge that has more (see .more-left/.more-right).
  function edgeFade(box) {
    const update = () => {
      const max = box.scrollWidth - box.clientWidth;
      box.classList.toggle('more-left', max > 1 && box.scrollLeft > 1);
      box.classList.toggle('more-right', max > 1 && box.scrollLeft < max - 1);
    };
    box.addEventListener('scroll', update, { passive: true });
    new ResizeObserver(update).observe(box);
    new MutationObserver(update).observe(box, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
    update();
  }
  edgeFade(document.querySelector('header .tools'));
  edgeFade(document.getElementById('text-tools'));
  edgeFade(document.getElementById('peek-keys'));
  if (BAR.pad) {
    const main = Object.assign(document.createElement('div'), { className: 'kmain' });
    const pad = Object.assign(document.createElement('div'), { className: 'dpad' });
    main.append(...BAR.main.map((n) => keyButton(K[n])));
    pad.append(...BAR.pad.map((n) => keyButton(K[n], n)));
    $keys.append(main, pad);
  } else $keys.append(...BAR.main.map((n) => keyButton(K[n])));
  for (const side of ['left', 'right']) document.getElementById(`pager-${side}`).append(keyButton(K.pgup), keyButton(K.pgdn));
  const keepFocus = (node) => node.addEventListener('mousedown', (e) => e.preventDefault()); // keep the terminal's focus (and the phone keyboard)
  const cmdRows = COMMANDS.map((c) => {
    if (c.chips) {
      const row = document.createElement('div');
      row.className = `c-chips${c.only ? ` ${c.only}-only` : ''}`;
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', `${c.name} …`);
      const name = document.createElement('span');
      name.className = 'c-name';
      name.textContent = c.name;
      row.append(name);
      for (const value of c.chips) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.setAttribute('role', 'menuitem');
        chip.textContent = value;
        chip.title = `${c.name} ${value}`;
        keepFocus(chip);
        chip.addEventListener('click', () => { void runCommand({ text: chip.title, enter: true }, chip); });
        row.append(chip);
      }
      $cmdMenu.append(row);
      return null;
    }
    const row = document.createElement('button');
    row.type = 'button';
    row.setAttribute('role', 'menuitem');
    if (c.only) row.classList.add(`${c.only}-only`);
    row.title = c.title || c.text;
    const name = document.createElement('span');
    name.className = 'c-name';
    name.textContent = c.name;
    const hint = document.createElement('span');
    hint.className = 'c-hint';
    hint.textContent = c.hint;
    row.append(name, hint);
    keepFocus(row);
    row.addEventListener('click', () => { void runCommand(c, row); });
    $cmdMenu.append(row);
    return { c, row, hint };
  }).filter(Boolean);
  const $cmdInfo = document.createElement('div');
  $cmdInfo.className = 'c-info';
  $cmdMenu.append($cmdInfo);
  // Is Claude the foreground program of this pane? Positive detection only: if the check fails (null) the command is allowed.
  async function claudeRunning() {
    try {
      const res = await fetch('api/sessions?owner=all&preview=0', { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) return null;
      const mine = (await res.json()).sessions.find((s) => s.id === sessionId);
      if (mine) lastRow = mine;
      const agent = mine ? mine.agent ?? (mine.claude ?? /claude/i.test(mine.command || '') ? 'claude' : null) : null;
      const running = !!agent; // Claude or Gemini: either way `claude` must not be typed into it
      if (claudeHere !== running || agentHere !== agent) { claudeHere = running; agentHere = agent; applyMode(); branchPanel?.agentChanged(); }
      return running;
    } catch { return null; }
  }
  // ---- Claude or a shell: Claude's own commands (and Send now) are offered only while Claude runs here, never in the scratch
  // terminal, and `claude` (to start it) only while it does not. Not known yet: everything is offered.
  // Gemini (agy) gets neither: Claude's commands mean nothing to it. claudeHere: an agent runs here; agentHere: which one.
  let claudeHere = null;
  let agentHere = null;
  function applyMode() {
    const root = document.documentElement.classList;
    const scratchShown = !!scratch && document.getElementById('scratch').open;
    root.toggle('mode-claude', !scratchShown && claudeHere === true && agentHere === 'claude');
    root.toggle('mode-codex', !scratchShown && claudeHere === true && agentHere === 'codex');
    root.toggle('mode-gemini', !scratchShown && claudeHere === true && agentHere === 'gemini');
    root.toggle('mode-shell', scratchShown || claudeHere === false);
  }
  setInterval(() => { if (!document.hidden && sessionId && !readOnly) void claudeRunning(); }, 20000);
  function toggleCmdMenu() {
    if (!$cmdMenu.hidden) { hideCmdMenu(); return; }
    const app = document.getElementById('app');
    const appBox = app.getBoundingClientRect();
    const btn = $cmdButton.getBoundingClientRect();
    $cmdMenu.hidden = false;
    $cmdButton.setAttribute('aria-expanded', 'true');
    $cmdMenu.style.bottom = `${app.clientHeight - $keys.offsetTop + 6}px`;
    $cmdMenu.style.left = `${Math.max(6, Math.min(btn.left - appBox.left, appBox.width - $cmdMenu.offsetWidth - 6))}px`;
    const hintOf = (c) => (agentHere && c.hints?.[agentHere]) || c.hint;
    for (const r of cmdRows) { r.row.disabled = false; r.hint.textContent = hintOf(r.c); }
    const offered = (r) => !r.row.disabled && r.row.offsetParent !== null; // hidden rows (see applyMode) take no focus
    $cmdInfo.textContent = diagText();
    void claudeRunning().then((running) => {
      if ($cmdMenu.hidden) return;
      $cmdInfo.textContent = diagText();
      for (const r of cmdRows) { r.hint.textContent = hintOf(r.c); if (r.c.notInClaude && running) { r.row.disabled = true; r.hint.textContent = 'Already running'; } }
      const focused = document.activeElement;
      if (!coarse && (!$cmdMenu.contains(focused) || focused.disabled || focused.offsetParent === null)) cmdRows.find(offered)?.row.focus(); // the focused row was just disabled or hidden
    });
    if (!coarse) cmdRows.find(offered)?.row.focus();
  }
  async function runCommand(c, row) {
    if (c.notInClaude && !scratchUp() && await claudeRunning()) { row.disabled = true; row.querySelector('.c-hint').textContent = 'Already running'; return; }
    if (c.action) { void agentAction(c.action, row); return; }
    hideCmdMenu();
    if (c.paste) { void pasteInto(activeTerm(), () => (scratchUp() ? showPasteBox() : clipboardNotice(`Use ${isMac ? 'Cmd' : 'Ctrl'}+V to paste, or allow clipboard access for this site.`, true))); return; }
    send(c.text);
    if (c.enter) setTimeout(() => send('\r'), 150);
    if (!coarse) w?.term?.focus();
  }
  // Fork / Stash (api/sessions/:id/fork|stash). Stash asks for a second tap: it makes the agent quit.
  async function agentAction(action, row) {
    const hint = row.querySelector('.c-hint');
    if (row.disabled) return;
    if (action !== 'fork' && !row.dataset.armed) {
      row.dataset.armed = '1';
      hint.textContent = action === 'stash' ? 'Tap again: it quits here' : `Tap again: ${agentHere === 'codex' ? 'Codex' : agentHere === 'gemini' ? 'agy' : 'Claude'} quits, ${agentHere === 'claude' ? 'agy' : 'Claude'} starts`;
      setTimeout(() => { delete row.dataset.armed; }, 5000);
      return;
    }
    delete row.dataset.armed;
    row.disabled = true;
    hint.textContent = action === 'fork' ? (agentHere === 'gemini' ? 'Starting agy, then /fork…' : agentHere === 'codex' ? 'Starting Codex…' : 'Starting Claude…') : action === 'switch' ? 'Writing out the conversation…' : 'Waiting for it to quit…';
    let res = null;
    try {
      res = await fetch(`api/sessions/${encodeURIComponent(sessionId)}/${action}`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ instance: sessionInstance }),
      });
    } catch { /* below */ }
    if (res?.ok) {
      const body = await res.json();
      if (action === 'fork') { const u = new URL(location.href); u.search = ''; u.searchParams.set('s', body.name); u.searchParams.set('id', body.id); u.searchParams.set('instance', body.instance); location.assign(u.href); }
      else if (action === 'switch') location.reload(); // the same session, now with the other agent: the page finds it again
      else location.assign(new URL('./', location.href).href); // back to the list, where it is under Stashed
      return;
    }
    let message = res ? `HTTP ${res.status}` : 'No connection';
    try { message = (await res.json()).error || message; } catch { /* as is */ }
    row.disabled = false;
    hint.textContent = message;
    row.title = message;
  }
  // Esc closes the menu wherever the focus is (in the terminal too, where it must not also reach the program).
  const escapeMenu = (event) => {
    if (event.key !== 'Escape' || $cmdMenu.hidden) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    hideCmdMenu();
    if ($cmdMenu.contains(document.activeElement)) $cmdButton.focus();
  };
  document.addEventListener('keydown', escapeMenu, true);
  $cmdMenu.addEventListener('keydown', (event) => {
    const buttons = [...$cmdMenu.querySelectorAll('button:not(:disabled)')].filter((b) => b.offsetParent !== null);
    const index = buttons.indexOf(document.activeElement);
    let next;
    if (event.key === 'ArrowDown') next = (index + 1) % buttons.length;
    if (event.key === 'ArrowUp') next = (index - 1 + buttons.length) % buttons.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = buttons.length - 1;
    if (next === undefined) return;
    event.preventDefault();
    buttons[next]?.focus();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!$cmdMenu.contains(event.target) && !$cmdButton.contains(event.target)) hideCmdMenu();
  });
  window.addEventListener('resize', hideCmdMenu);
  const $kb = document.getElementById('kb');
  const showKeys = (on) => {
    if (!on) hideCmdMenu();
    $keys.hidden = !on;
    document.getElementById('app').classList.toggle('pagers', on && coarse);
    $kb.setAttribute('aria-pressed', String(on));
    $kb.setAttribute('aria-label', on ? 'Hide key bar' : 'Show key bar');
    $kb.title = on ? 'Hide terminal key bar' : 'Show terminal key bar';
    store.set('keys', on ? '1' : '0');
    requestAnimationFrame(layoutTerminal);
  };
  showKeys(store.get('keys') != null ? store.get('keys') === '1' : coarse);
  $kb.addEventListener('click', () => showKeys($keys.hidden));

  // ---- font size
  let fs = +prefs.get('fs') || (innerWidth < 600 ? 13 : 14);
  function applyFont(n, save = true) {
    fs = Math.max(9, Math.min(36, n));
    if (save) prefs.set('fs', fs);
    layoutTerminal();
  }
  void prefs.ready.then((changed) => { if (changed.includes('fs') && +prefs.get('fs')) applyFont(+prefs.get('fs'), false); });
  // Size the terminal for the room it really has. On a phone the keyboard, iOS's AutoFill bar and Safari's own bars can leave
  // only ~190px. Claude Code needs MIN_ROWS rows or so (tmux's status line included) to show its notices, rules, input line and
  // footer; with fewer, its input line falls off the bottom of the screen and the cursor is left sitting on the rule under it. So when the terminal would be shorter than that
  // the title bar folds away and the key bar slims down; if that is still not enough the font shrinks, down to 9px, and below
  // FLOOR_ROWS even the key bar steps aside. The font size the user chose (`fs`) is never changed, and everything reverts when
  // the keyboard goes away. Runs when the viewport, the key bar or the terminal's own box changes (ResizeObserver, see below).
  const MIN_ROWS = 13; // Claude's own bottom block (notices, hint, rules, input, status line, footer) is ~8-10 rows in a long session
  const FLOOR_ROWS = 7;
  let layoutFixes = 0; // steps taken because the cursor was found on a rule line (checkCursor)
  let layoutBoost = 0; // 1 = hold the tight layout and one font step smaller, whatever the row count says
  let checkTimer = null;
  let lastRow = null; // the session's row from the last list fetch (clients attached, foreground command)
  const RULE = /^\s*[─━═]{6,}[\s│┘·]*$/; // tmux pads a window that is smaller than the screen with ·'s and a │ ┘ border
  const cursorOnRule = (term) => {
    const b = term?.buffer?.active;
    const line = b && b.getLine(b.baseY + b.cursorY);
    return !!line && RULE.test(line.translateToString(true));
  };
  function layoutTerminal() {
    const term = w?.term;
    if (!term || !term.options || frame.style.height) return; // held while the Read view is open (freezeTerminal)
    const app = document.getElementById('app');
    const screen = w.document.querySelector('.xterm-screen');
    const ratio = screen && term.rows && term.options.fontSize ? screen.getBoundingClientRect().height / term.rows / term.options.fontSize : 1.32; // cell height per px of font
    const rowsFor = (size, padding) => Math.floor((frame.clientHeight - padding) / (size * ratio));
    const smallest = () => Math.max(9, Math.min(fs, Math.floor(((frame.clientHeight - 4) / (MIN_ROWS * ratio)) * 2) / 2)); // the largest font (in half pixels) that gives MIN_ROWS
    app.classList.remove('tight', 'squeezed');
    let tight = false;
    let size = fs;
    if (coarse && app.classList.contains('compact') && (rowsFor(fs, 10) < MIN_ROWS || layoutBoost)) {
      app.classList.add('tight');
      tight = true;
      if (rowsFor(fs, 4) < MIN_ROWS) size = smallest();
      if (rowsFor(size, 4) < FLOOR_ROWS) { app.classList.add('squeezed'); size = smallest(); }
      if (layoutBoost) size = Math.max(9, size - 1);
    }
    w.document.documentElement.classList.toggle('tight', tight); // trims ttyd's 5px padding around the screen
    if (term.options.fontSize !== size) { term.options.fontSize = size; setTimeout(() => term.fit(), 60); } else term.fit();
    scheduleCheck(900);
  }
  // The symptom itself: with the keyboard up the cursor sits on a line of ───── (Claude's input line is off the bottom, or tmux
  // and this screen disagree about the size). First nudge the size (tmux re-reads it and Claude redraws), then give the
  // terminal more room (only when it is short). Never sends anything to the program, and stops after two steps until the viewport changes again.
  function scheduleCheck(delay) { clearTimeout(checkTimer); checkTimer = setTimeout(checkCursor, delay); }
  function checkCursor() {
    const term = w?.term;
    if (!term?.buffer || frame.style.height || !document.getElementById('app').classList.contains('compact') || !cursorOnRule(term)) return;
    if (layoutFixes === 0) {
      layoutFixes = 1;
      term.resize(term.cols, Math.max(2, term.rows - 1));
      setTimeout(() => term.fit(), 150);
      scheduleCheck(1800);
    } else if (layoutFixes === 1) {
      layoutFixes = 2;
      if (term.rows < 16) { layoutBoost = 1; layoutTerminal(); } // with more rows than that, more room is not what is missing
    }
  }
  if (window.ResizeObserver) {
    let burst = 0;
    setInterval(() => { burst = 0; }, 1000);
    new ResizeObserver(() => { if (++burst < 12) requestAnimationFrame(layoutTerminal); }).observe(frame);
  }
  // What the commands menu shows under the commands: enough to tell what this phone is doing without a developer console.
  function diagText() {
    const term = w?.term;
    const app = document.getElementById('app');
    const mode = app.classList.contains('squeezed') ? 'squeezed' : app.classList.contains('tight') ? 'tight' : app.classList.contains('compact') ? 'compact' : 'normal';
    if (!term) return `UI ${BUILD}`;
    return [`UI ${BUILD}`, `${term.cols}×${term.rows}`, `font ${term.options.fontSize}${term.options.fontSize !== fs ? `/${fs}` : ''}`, `view ${Math.round(vv ? vv.height : innerHeight)}px`, mode,
      lastRow ? `clients ${lastRow.attached}` : '', cursorOnRule(term) ? 'cursor on a rule' : '', layoutFixes ? `fix ${layoutFixes}` : ''].filter(Boolean).join(' · ');
  }
  document.getElementById('fs-').addEventListener('click', () => applyFont(fs - 1));
  document.getElementById('fs+').addEventListener('click', () => applyFont(fs + 1));

  // ---- desktop: draw the screen on a canvas
  // ttyd is started with rendererType=dom. The DOM renderer lays a row out with the browser's own text flow and only corrects
  // each run's width with a letter-spacing computed from a measurement; a glyph that the font (or its fallback) draws wider or
  // narrower than that measurement (fullwidth punctuation, ❯ ● ⏸ ✻ …, all over Claude's screen) pushes the rest of the row off
  // the cell grid. A drag selection works on the grid, so it then starts a character late or early and ends away from the
  // pointer. The canvas renderer puts every glyph in its own cell, so what you see is what the grid selects. It is xterm.js's own
  // addon (vendor/xterm-addon-canvas.js, @xterm/addon-canvas 0.7.0, which pairs with the xterm 5.4/5.5 core inside ttyd 1.7.7; the older
  // xterm-addon-canvas 0.5 throws on it), run inside the terminal's
  // document. Phones keep the DOM renderer, and so does a desktop that sets localStorage tmuxweb.renderer to "dom".
  function loadCanvasRenderer() {
    if (store.get('renderer') === 'dom') return;
    const attach = () => {
      try {
        w.term.loadAddon(new w.CanvasAddon.CanvasAddon());
        w.term.refresh(0, w.term.rows - 1);
        layoutTerminal();
      } catch { /* the DOM renderer stays */ }
    };
    try {
      if (w.CanvasAddon) { attach(); return; }
      const script = w.document.createElement('script');
      script.src = new URL('vendor/xterm-addon-canvas.js?v=0.7.0', document.baseURI).href;
      script.onload = attach;
      w.document.head.appendChild(script);
    } catch { /* the DOM renderer stays */ }
  }

  // ---- phone keyboards: printable text comes from what the browser inserts, not from keydown
  // iOS's Chinese keyboard reports a punctuation key with keydown 229 ("IME busy") or with the ASCII key it sits on ("," for ，),
  // and only the input event that follows carries the real character. xterm.js trusts the keydown, so ， arrived twice or as ",",
  // and a mark typed right after a pinyin commit overtook the commit. Here xterm still gets the control keys (Enter, Backspace,
  // arrows, Ctrl/Alt chords); every printable character is sent from the input event or from the composition's result instead.
  function softKeyboardInput(doc, put) {
    const ta = doc.querySelector('.xterm-helper-textarea');
    if (!ta) return;
    let composing = false; let committed = null;
    const own = (event) => event.target === ta;
    const printable = (e) => !e.ctrlKey && !e.metaKey && !e.altKey && (e.keyCode === 229 || e.key === 'Unidentified' || e.key === 'Process' || [...e.key].length === 1);
    const tidy = () => setTimeout(() => { if (!composing) ta.value = ''; }, 0);
    const keep = (e) => { if (own(e)) e.stopImmediatePropagation(); };
    doc.addEventListener('keydown', (e) => { if (own(e) && (composing || e.isComposing || printable(e))) e.stopImmediatePropagation(); }, true);
    doc.addEventListener('keypress', keep, true);
    doc.addEventListener('compositionstart', (e) => { keep(e); if (own(e)) composing = true; }, true);
    doc.addEventListener('compositionupdate', keep, true);
    doc.addEventListener('compositionend', (e) => {
      if (!own(e)) return;
      e.stopImmediatePropagation();
      composing = false;
      if (e.data) { put(e.data); committed = e.data; setTimeout(() => { committed = null; }, 80); }
      tidy();
    }, true);
    doc.addEventListener('input', (e) => {
      if (!own(e)) return;
      e.stopImmediatePropagation();
      if (composing || e.isComposing || /Composition/.test(e.inputType || '')) return;
      const data = e.data ?? e.dataTransfer?.getData('text/plain');
      if (data && committed !== null && data === committed) { committed = null; return; } // Safari repeats the commit as an input event
      if (data && (e.inputType === 'insertText' || e.inputType === 'insertReplacementText')) put(data);
      tidy(); // Enter, Backspace and the like already went to xterm as keys
    }, true);
  }

  // ---- wire up once ttyd has created the terminal
  const THEME = { background: '#0b0e14', foreground: '#d6dae3', cursor: '#6ea8ff', selectionBackground: '#33467c',
    black: '#1b1f2a', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68', blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#c0caf5',
    brightBlack: '#414868', brightRed: '#ff899d', brightGreen: '#b9f27c', brightYellow: '#ffc777', brightBlue: '#9abdf5', brightMagenta: '#c9a9ff', brightCyan: '#a4daff', brightWhite: '#e6e9ef' };
  // CJK glyphs fall back per character, so no CJK mono font here (it would win and make Latin text narrow/tall).
  const FONT = '"JetBrains Mono", "Fira Code", "SF Mono", ui-monospace, Menlo, Consolas, "DejaVu Sans Mono", "Liberation Mono", monospace';
  // One-finger vertical swipe -> mouse-wheel events, so tmux (mouse on) scrolls its history.
  function swipeToWheel(win, put, wanted) {
    const doc = win.document;
    let lastY = null; let acc = 0; let active = false;
    doc.addEventListener('touchstart', (e) => {
      active = e.touches.length === 1 && wanted();
      lastY = active ? e.touches[0].clientY : null; acc = 0;
    }, { passive: true });
    doc.addEventListener('touchmove', (e) => {
      if (!active || e.touches.length !== 1) return;
      e.preventDefault();
      const t = e.touches[0];
      acc += t.clientY - lastY; lastY = t.clientY;
      const screen = doc.querySelector('.xterm-screen');
      if (!screen) return;
      const r = screen.getBoundingClientRect();
      const step = (r.height / win.term.rows) * 2.5;
      const col = Math.min(win.term.cols, Math.max(1, Math.floor(((t.clientX - r.left) / r.width) * win.term.cols) + 1));
      const row = Math.min(win.term.rows, Math.max(1, Math.floor(((t.clientY - r.top) / r.height) * win.term.rows) + 1));
      while (Math.abs(acc) >= step) {
        // finger down = look at older output = wheel up (64); finger up = wheel down (65)
        put(`\x1b[<${acc > 0 ? 64 : 65};${col};${row}M`);
        acc -= Math.sign(acc) * step;
      }
    }, { passive: false });
  }
  function setup() {
    const doc = w.document;
    const theme = THEME;
    w.term.options.theme = theme;
    w.term.options.fontFamily = FONT;
    w.term.options.macOptionClickForcesSelection = true;
    w.term.options.altClickMovesCursor = false;
    doc.body.style.background = theme.background;
    const tightStyle = doc.createElement('style');
    tightStyle.textContent = 'html.tight #terminal-container .terminal { padding: 2px; height: calc(100% - 4px); }';
    doc.head.appendChild(tightStyle);
    doc.querySelector('.xterm-helper-textarea')?.setAttribute('autocomplete', 'off'); // best effort: no iOS AutoFill bar (it eats ~90px)
    if (coarse && !readOnly) softKeyboardInput(doc, mainPut);
    doc.documentElement.style.background = theme.background;
    const box = doc.getElementById('terminal-container');
    if (box) box.style.touchAction = 'none';
    applyFont(fs, false);
    if (!coarse) loadCanvasRenderer();
    w.term.onCursorMove(() => scheduleCheck(900));
    if (readOnly) w.term.options.disableStdin = true;
    else if (!coarse) w.term.focus();

    // Ctrl/Cmd+C copies a local selection; with no selection, Ctrl+C still reaches the program.
    doc.addEventListener('keydown', copyKey, true);
    doc.addEventListener('paste', (e) => { uploadPasted(e, 'term'); }, true); // an image or a file: uploaded, its path pasted
    // Also supply real text for native Copy and ttyd's selection-copy callback.
    doc.addEventListener('copy', (event) => {
      const text = selection();
      if (!text || !event.clipboardData) return;
      event.clipboardData.setData('text/plain', text);
      event.preventDefault();
    }, true);

    // The local clipboard menu owns right-click; do not send a second click to tmux.
    const rightClick = (event) => event.button === 2 || (isMac && event.button === 0 && event.ctrlKey);
    for (const type of ['mousedown', 'mouseup']) {
      doc.addEventListener(type, (event) => {
        if (!rightClick(event)) { if (type === 'mousedown') hideMenu(); return; }
        event.preventDefault();
        event.stopImmediatePropagation();
      }, true);
    }
    doc.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const rect = frame.getBoundingClientRect();
      openMenu(rect.left + event.clientX, rect.top + event.clientY);
    }, true);
    doc.addEventListener('scroll', () => hideMenu(), true);
    doc.addEventListener('pointerdown', hideCmdMenu, true);
    doc.addEventListener('keydown', escapeMenu, true);

    // On a touch screen a tap must not reach the program as a mouse click. tmux (mouse on) and Claude Code both ask for mouse
    // tracking, so the tap that brings up the keyboard would also click inside Claude's screen: it moves the text cursor to the
    // tapped row or presses whatever control is drawn there. So xterm never turns tracking on here (the programs' request is only
    // remembered); the swipe below still reaches tmux as wheel events, and taps still focus the terminal.
    let appMouse = false;
    const TRACKING = new Set([9, 1000, 1002, 1003]);
    if (coarse) {
      const track = (on) => (params) => {
        const modes = params.flat();
        if (!modes.some((m) => TRACKING.has(m))) return false;
        appMouse = on;
        if (!on) return false; // let the reset through
        const rest = modes.filter((m) => !TRACKING.has(m)); // e.g. the 1006 (encoding) that comes with them
        if (rest.length) w.term.write(`\x1b[?${rest.join(';')}h`);
        return true;
      };
      w.term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, track(true));
      w.term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, track(false));
      // tracking may already be on (tmux asks as soon as it attaches)
      if (w.term.modes.mouseTrackingMode !== 'none') w.term.write('\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l', () => { appMouse = true; });
    }
    const mouseWanted = () => (coarse ? appMouse : w.term.modes.mouseTrackingMode !== 'none');
    swipeToWheel(w, mainPut, mouseWanted);
  }

  // ---- scratch terminal: a throwaway shell over the lower part of the page (a floating window on a wide screen), in this
  // session's directory or a folder picked in Files. The server makes it a hidden tmux session (POST api/scratch). Only Close
  // ends it: minimised it keeps running (a dot on Scratch says so), and leaving the page leaves it running too; the next page of
  // this account finds it again (GET api/scratch) and shows it at once if it was up when it was left. While it is up the key bar,
  // the commands menu and Files type into it, and only its shell commands are offered.
  const $scratch = document.getElementById('scratch');
  const $scratchFrame = document.getElementById('scratch-frame');
  const $scratchOpen = document.getElementById('scratch-open');
  const $textScratch = document.getElementById('text-scratch');
  const $scratchWhere = document.getElementById('scratch-where');
  const $scratchStatus = document.getElementById('scratch-status');
  const $pasteBox = document.getElementById('scratch-pastebox');
  const $pasteText = document.getElementById('scratch-pastetext');
  let scratchReloads = [];
  let scratchLoaded = false; // its terminal has been asked for in this page
  let pendingCd = null; // a folder to cd to once its terminal is up
  const isModal = (dialog) => { try { return dialog.matches(':modal'); } catch { return false; } }; // an older browser without :modal
  const scratchUp = () => !!scratch && $scratch.open;
  // a status line in a sheet: the sheet may be above the Read view, where the page's own notices cannot be seen
  const sheetStatus = (node) => {
    let timer = null;
    return (text, kind = '') => {
      clearTimeout(timer);
      node.textContent = text;
      node.classList.toggle('error', kind === 'error');
      node.classList.toggle('ok', kind === 'ok');
      node.hidden = !text;
      if (kind === 'ok') timer = setTimeout(() => { node.hidden = true; }, 2200);
    };
  };
  const scratchStatus = sheetStatus($scratchStatus);
  // The clipboard from inside a sheet (the textarea fallback goes in the sheet too: the rest of the page may be inert).
  async function writeClipboard(text, sheet) {
    try { await navigator.clipboard.writeText(text); return true; } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      sheet.append(area);
      area.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { /* not allowed */ }
      area.remove();
      return ok;
    }
  }
  const endScratch = (s) => fetch(`api/sessions/${encodeURIComponent(s.id)}`, {
    method: 'DELETE', credentials: 'same-origin', cache: 'no-store',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirmed: true, instance: s.instance }),
  }).catch(() => {});
  // A sheet over the terminal is an ordinary (non-modal) dialog in the page; over a modal (the Read view, or the scratch terminal
  // above it) only another modal can be on top, so there it is shown as one. Switching hides and shows the same element: a
  // terminal in it stays connected.
  function showSheet(sheet) {
    // on a phone the Copy sheet takes the whole screen (as a modal, above the header and the key bar): half a phone screen,
    // less the keyboard, left three lines of text
    const over = $textDialog.open || (sheet !== $scratch && isModal($scratch)) || (sheet.id === 'copy-panel' && DEVICE === 'phone');
    if (sheet.open && isModal(sheet) === over) return;
    sheet.dataset.switching = '1';
    if (sheet.open) sheet.close();
    if (over) sheet.showModal(); else sheet.show();
    delete sheet.dataset.switching;
  }
  function markScratch() { // the dot: one is running out of sight
    const away = !!scratch?.id && !$scratch.open;
    $scratchOpen.classList.toggle('has-scratch', away);
    $textScratch.classList.toggle('has-scratch', away);
    $scratchOpen.setAttribute('aria-expanded', String(scratchUp()));
    $scratchOpen.title = away ? 'Scratch terminal (running, minimised): show it' : 'Scratch terminal: a shell here that keeps running until you close it';
  }
  function restoreScratch() {
    showSheet($scratch);
    store.set('scratchShown', '1');
    markScratch();
    applyMode();
    if (scratch?.id && !scratchLoaded) {
      scratchLoaded = true;
      scratchReloads = [];
      scratchStatus('Connecting…');
      $scratchFrame.src = `term/?arg=${encodeURIComponent(scratch.id)}`;
    }
  }
  function minimiseScratch() {
    if ($scratch.open) $scratch.close();
    store.set('scratchShown', '0');
    markScratch();
    applyMode();
    if (!coarse) ($textDialog.open ? $composerInput : w?.term)?.focus();
  }
  function adoptScratch(found) {
    scratch = found;
    scratchLoaded = false;
    sw = null;
    $scratchWhere.textContent = $scratchWhere.title = found.path;
    markScratch();
  }
  async function findScratch() {
    try {
      const res = await fetch('api/scratch', { credentials: 'same-origin', cache: 'no-store' });
      return res.ok ? (await res.json()).scratch[0] || null : null;
    } catch { return null; }
  }
  function cdScratch(folder) {
    if (sw?.term) sw.term.input(`cd ${shellWord(folder)}\r`, true); else pendingCd = folder;
  }
  async function openScratch(folder = null) {
    if (scratch?.pending) return;
    if (!scratch) { const left = await findScratch(); if (left && !scratch) adoptScratch(left); } // one left running: that one
    if (scratch?.id) {
      restoreScratch();
      if (folder) cdScratch(folder);
      if (!coarse) sw?.term?.focus();
      return;
    }
    const mine = { pending: true };
    scratch = mine; // keys typed while it starts go nowhere rather than into the session underneath
    $scratchWhere.textContent = '';
    showSheet($scratch);
    markScratch();
    scratchStatus('Starting a shell…');
    hideCmdMenu();
    applyMode();
    try {
      const res = await fetch('api/scratch', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(folder ? { cwd: folder } : sessionId ? { from: sessionId } : {}),
      });
      if (!res.ok) throw new Error(res.status === 429 ? 'Too many scratch terminals are open on this account. Close one first.' : 'Could not start a scratch terminal. Try again, or reload the page.');
      const made = await res.json();
      if (scratch !== mine) { void endScratch(made); return; } // closed while it was starting
      adoptScratch(made);
      restoreScratch();
    } catch (error) {
      if (scratch !== mine) return;
      scratch = null;
      markScratch();
      applyMode();
      scratchStatus(error.message, 'error');
    }
  }
  function closeScratch(focus = true) {
    const s = scratch;
    scratch = null;
    sw = null;
    scratchLoaded = false;
    pendingCd = null;
    $scratchFrame.src = 'about:blank';
    if ($scratch.open) $scratch.close();
    $scratch.classList.remove('tall');
    document.getElementById('scratch-tall').setAttribute('aria-pressed', 'false');
    $pasteBox.hidden = true;
    scratchStatus('');
    store.set('scratchShown', '0');
    markScratch();
    applyMode();
    if (s?.id) void endScratch(s);
    if (focus && !coarse) ($textDialog.open ? $composerInput : w?.term)?.focus();
  }
  $scratch.addEventListener('cancel', (e) => e.preventDefault()); // Esc belongs to the shell; minimise or close it with its buttons
  $scratchFrame.addEventListener('load', () => {
    const mine = scratch;
    const win = $scratchFrame.contentWindow;
    if (!mine?.id || !win) return;
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (scratch !== mine) { clearInterval(timer); return; }
      if (win.term?.options) { clearInterval(timer); setupScratch(win); }
      else if (Date.now() - t0 > 15000) { clearInterval(timer); scratchStatus('The terminal did not start. Close it and try again.', 'error'); }
    }, 100);
  });
  function setupScratch(win) {
    sw = win;
    const term = win.term;
    const doc = win.document;
    const put = (seq) => { win.term?.input(seq, true); };
    term.options.theme = THEME;
    term.options.fontFamily = FONT;
    term.options.fontSize = Math.max(9, fs - (DEVICE === 'phone' ? 1 : 0));
    doc.body.style.background = doc.documentElement.style.background = THEME.background;
    doc.querySelector('.xterm-helper-textarea')?.setAttribute('autocomplete', 'off');
    if (coarse) {
      softKeyboardInput(doc, put);
      swipeToWheel(win, put, () => term.modes.mouseTrackingMode !== 'none');
    }
    // Ctrl/Cmd+C copies a selection; with none, Ctrl+C reaches the shell
    doc.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'c' || !term.getSelection()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      void writeClipboard(term.getSelection(), $scratch).then((ok) => scratchStatus(ok ? 'Copied' : 'The browser did not allow copying.', ok ? 'ok' : 'error'));
    }, true);
    doc.addEventListener('pointerdown', () => { hideCmdMenu(); closeArrowPop(); }, true);
    doc.addEventListener('paste', (e) => { uploadPasted(e, 'term'); }, true);
    scratchStatus('');
    setTimeout(() => term.fit(), 60);
    if (pendingCd) { cdScratch(pendingCd); pendingCd = null; }
    if (!coarse && $scratch.open) term.focus();
  }
  // `exit` (or a dropped connection, a phone that slept): ttyd offers to reconnect. Gone: close the panel; still there: load again.
  async function scratchCheck() {
    const mine = scratch;
    if (!mine?.id || !sw || document.hidden || !askingToReconnect(sw.term)) return;
    let gone;
    try { gone = (await fetch(`api/sessions/${encodeURIComponent(mine.id)}/history?screen=1`, { credentials: 'same-origin', cache: 'no-store' })).status === 404; } catch { return; }
    if (scratch !== mine) return;
    if (gone) { closeScratch(); return; }
    const now = Date.now();
    scratchReloads = scratchReloads.filter((t) => now - t < 60000);
    if (scratchReloads.length >= 3) { scratchStatus('The scratch terminal keeps disconnecting. Close it and open a new one.', 'error'); return; }
    scratchReloads.push(now);
    sw = null;
    $scratchFrame.src = `term/?arg=${encodeURIComponent(mine.id)}`;
  }
  setInterval(() => { void scratchCheck(); }, 2000);
  document.addEventListener('visibilitychange', () => { void scratchCheck(); });
  function showPasteBox() {
    $pasteBox.hidden = false;
    $pasteText.value = '';
    $pasteText.focus();
  }
  function setTall(sheet, button, on) {
    sheet.classList.toggle('tall', on);
    button.setAttribute('aria-pressed', String(on));
    button.title = on ? 'Shorter' : 'Taller';
    button.setAttribute('aria-label', button.title);
  }
  function tallToggle(sheet, button) {
    button.addEventListener('click', () => setTall(sheet, button, !sheet.classList.contains('tall')));
  }
  $scratchOpen.addEventListener('click', () => { if (scratchUp()) minimiseScratch(); else void openScratch(); });
  $textScratch.addEventListener('click', () => { void openScratch(); });
  document.getElementById('scratch-min').addEventListener('click', minimiseScratch);
  document.getElementById('scratch-close').addEventListener('click', () => closeScratch());
  document.getElementById('scratch-paste').addEventListener('click', () => { void pasteInto(sw?.term, showPasteBox); });
  tallToggle($scratch, document.getElementById('scratch-tall'));
  $pasteBox.addEventListener('submit', (e) => {
    e.preventDefault();
    if ($pasteText.value) sw?.term?.paste($pasteText.value);
    $pasteText.value = '';
    $pasteBox.hidden = true;
    if (!coarse) sw?.term?.focus();
  });
  $pasteText.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); $pasteBox.hidden = true; } });
  // Copy in the scratch terminal: its selection when there is one (a mouse drag), otherwise its output in the Copy sheet
  document.getElementById('scratch-copy').addEventListener('click', async () => {
    const selected = sw?.term?.getSelection();
    if (selected) { const ok = await writeClipboard(selected, $scratch); scratchStatus(ok ? 'Copied' : 'The browser did not allow copying.', ok ? 'ok' : 'error'); return; }
    void openCopy('scratch');
  });
  // Taps on the panel's buttons must not take the focus (and the phone keyboard) from its terminal.
  for (const id of ['scratch-paste', 'scratch-tall']) keepFocus(document.getElementById(id));

  // ---- Copy: an editable copy of the text in a sheet like the scratch terminal's (over the Read view or the scratch terminal
  // when they are up). Edit it as you like; nothing typed there reaches a terminal, and the key bar is off while it is open. On a
  // touch screen it opens read-only (a long-press selects without the keyboard taking half the screen; Edit makes it editable),
  // and on a phone it fills the screen. The
  // text comes from the terminal (tmux's scrollback; a Claude session's is just its screen), from Claude's conversation (as plain
  // text, the newest 500 entries) or from the scratch terminal.
  const $copyPanel = document.getElementById('copy-panel');
  const $copyText = document.getElementById('copy-text');
  const $copyWhat = document.getElementById('copy-what');
  const $copySources = document.getElementById('copy-sources');
  const $copyOpen = document.getElementById('copy-open');
  const $copyWrap = document.getElementById('copy-wrap');
  const $copyEdit = document.getElementById('copy-edit');
  const $copyHint = document.getElementById('copy-hint');
  const $copyTall = document.getElementById('copy-tall');
  $copyEdit.hidden = !coarse;
  function setCopyEditing(on) {
    $copyText.readOnly = !on;
    $copyEdit.setAttribute('aria-pressed', String(on));
    $copyText.setAttribute('aria-label', on ? 'Editable copy of the text' : 'Copy of the text');
    $copyHint.textContent = on ? 'Edit freely: nothing here reaches the terminal.' : 'Long-press to select, or Copy all.';
  }
  const copyStatus = sheetStatus(document.getElementById('copy-status'));
  let copySource = null;
  let copyGen = 0;
  const copyOffered = () => ({ conversation: !!sessionId && claudeHere !== false, terminal: !!sessionId, scratch: !!scratch?.id });
  const setWrap = (on) => {
    $copyText.wrap = on ? 'soft' : 'off';
    $copyWrap.setAttribute('aria-pressed', String(on));
    store.set('copyWrap', on ? '1' : '0');
  };
  setWrap(store.get('copyWrap') !== '0');
  async function openCopy(source) {
    hideCmdMenu();
    closeArrowPop();
    if (!$copyPanel.open) {
      setCopyEditing(!coarse);
      if (DEVICE === 'phone') setTall($copyPanel, $copyTall, true);
    }
    showSheet($copyPanel);
    $copyOpen.setAttribute('aria-expanded', 'true');
    document.getElementById('app').classList.add('copying');
    await loadCopy(source);
  }
  async function loadCopy(source) {
    const offered = copyOffered();
    if (!offered[source]) source = offered.conversation ? 'conversation' : 'terminal';
    copySource = source;
    const gen = ++copyGen;
    for (const b of $copySources.querySelectorAll('.seg')) {
      b.hidden = !offered[b.dataset.src];
      b.setAttribute('aria-pressed', String(b.dataset.src === source));
    }
    $copySources.hidden = Object.values(offered).filter(Boolean).length < 2;
    $copyWhat.textContent = source === 'scratch' ? `scratch · ${scratch.path}` : source === 'conversation' ? `${name} · conversation` : `${name} · terminal`;
    $copyText.value = '';
    copyStatus('Loading…');
    let text;
    try {
      if (source === 'conversation') { const conv = await getJson('transcript?count=500'); chatAgent = conv.agent || 'claude'; text = conversationText(conv.items); }
      else {
        const res = await fetch(`api/sessions/${encodeURIComponent(source === 'scratch' ? scratch.id : sessionId)}/history?lines=5000`, { credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        text = (await res.json()).text;
      }
    } catch { if (gen === copyGen) copyStatus('Could not load the text. Try Reload.', 'error'); return; }
    if (gen !== copyGen || !$copyPanel.open) return;
    $copyText.value = text.replace(/\s+$/, '');
    copyStatus('');
    $copyText.scrollTop = $copyText.scrollHeight;
  }
  const closeCopy = () => { if ($copyPanel.open) $copyPanel.close(); };
  $copyPanel.addEventListener('close', () => {
    if ($copyPanel.dataset.switching) return; // shown again as (non-)modal: still open
    copyGen++;
    $copyText.value = '';
    $copyOpen.setAttribute('aria-expanded', 'false');
    document.getElementById('app').classList.remove('copying');
    if (!coarse && !$textDialog.open) activeTerm()?.focus();
  });
  $copyPanel.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !isModal($copyPanel)) { e.preventDefault(); closeCopy(); } });
  $copyOpen.addEventListener('click', () => { if ($copyPanel.open) closeCopy(); else openExportMenu($copyOpen); });
  document.getElementById('text-copy').addEventListener('click', (event) => openExportMenu(event.currentTarget));
  document.getElementById('copy-close').addEventListener('click', closeCopy);
  document.getElementById('copy-reload').addEventListener('click', () => { void loadCopy(copySource); });
  $copyWrap.addEventListener('click', () => setWrap($copyText.wrap === 'off'));
  tallToggle($copyPanel, $copyTall);
  $copyEdit.addEventListener('click', () => {
    const on = $copyText.readOnly;
    setCopyEditing(on);
    if (on) $copyText.focus(); else $copyText.blur(); // the keyboard comes up for editing and goes away after
  });
  $copySources.addEventListener('click', (e) => { const b = e.target.closest('.seg'); if (b && b.dataset.src !== copySource) void loadCopy(b.dataset.src); });
  async function copyOut(text) {
    if (!text) { copyStatus('Select some text first.', 'error'); return; }
    const ok = await writeClipboard(text, $copyPanel);
    copyStatus(ok ? `Copied ${text.length > 60 ? `${text.split('\n').length} lines` : `“${text.trim()}”`}` : 'The browser did not allow copying. Use the system Copy on the selection.', ok ? 'ok' : 'error');
  }
  document.getElementById('copy-all').addEventListener('click', () => { void copyOut($copyText.value); });
  document.getElementById('copy-selection').addEventListener('click', () => { void copyOut($copyText.value.slice($copyText.selectionStart, $copyText.selectionEnd)); });
  // the buttons must not take the focus from the text (its selection, and the phone keyboard if it is up)
  for (const id of ['copy-all', 'copy-selection', 'copy-wrap', 'copy-edit']) document.getElementById(id).addEventListener('pointerdown', (e) => e.preventDefault());

  // ---- files: a pop-up file manager (api/files) that opens in this session's directory (the scratch terminal's while that is
  // open). A tap opens a folder; ⋯, or a tap on a file, shows what can be done with an entry. For the folder shown: cd here
  // (typed into a shell, with Enter), insert its path, a scratch terminal there, a new folder, hidden files on request.
  const $files = document.getElementById('files-dialog');
  const $filesList = document.getElementById('files-list');
  const $filesCrumbs = document.getElementById('files-crumbs');
  const $filesStatus = document.getElementById('files-status');
  const $filesUp = document.getElementById('files-up');
  const $filesHidden = document.getElementById('files-hidden');
  let folder = null; // the last answer: { path, parent, home, entries, truncated }
  let showDot = store.get('filesHidden') === '1';
  let filesGen = 0;
  const filesStatus = (text, error = false) => { $filesStatus.textContent = text; $filesStatus.classList.toggle('error', error); $filesStatus.hidden = !text; };
  const FILE_ERRORS = { 400: 'That name or place is not allowed.', 403: 'Permission denied.', 404: 'Not there any more (moved or deleted?).', 409: 'Something with that name is already there.' };
  const join = (dir, name) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
  const kindOf = (e) => (e.type === 'dir' || e.type === 'link-dir' ? 'dir' : e.type === 'file' || e.type === 'link-file' ? 'file' : 'other');
  const svgIcon = (inner, cls = '') => `<svg${cls ? ` class="${cls}"` : ''} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  const ICONS = {
    dir: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" fill="currentColor" fill-opacity="0.16"/>',
    file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
    other: '<circle cx="12" cy="12" r="8"/><path d="M12 8v5M12 16h.01"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.6 0l3-3a4 4 0 0 0-5.6-5.6l-1 1M14 10a4 4 0 0 0-5.6 0l-3 3a4 4 0 0 0 5.6 5.6l1-1"/>',
    more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
  };
  const when = (t) => {
    const d = new Date(t * 1000);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return d.toLocaleDateString([], d.getFullYear() === now.getFullYear() ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
  };
  async function filesGo(target, keep = false) {
    const gen = ++filesGen;
    filesStatus('Loading…');
    const query = target.path ? `?path=${encodeURIComponent(target.path)}` : target.from ? `?from=${encodeURIComponent(target.from)}` : '';
    let res;
    let body = {};
    try {
      res = await fetch(`api/files${query}`, { credentials: 'same-origin', cache: 'no-store' });
      body = await res.json().catch(() => ({}));
    } catch { if (gen === filesGen) filesStatus('No connection. Check your network and try again.', true); return; }
    if (gen !== filesGen) return;
    if (!res.ok) { filesStatus(`${FILE_ERRORS[res.status] || 'Could not open it.'}${body.path ? ` ${body.path}` : ''}`, true); return; }
    folder = body;
    renderFiles(keep);
    filesStatus(body.truncated ? `Only the first ${body.entries.length} entries are shown.` : '');
  }
  function renderFiles(keep = false) {
    const { path: here, home } = folder;
    // ~ for the home folder and below it, / otherwise; then one button per folder down to this one
    const crumbs = [];
    let base = '';
    let rest = here;
    if (home && (here === home || here.startsWith(`${home}/`))) { crumbs.push(['~', home]); base = home; rest = here.slice(home.length); } else crumbs.push(['/', '/']);
    for (const part of rest.split('/').filter(Boolean)) { base = `${base}/${part}`; crumbs.push([part, base]); }
    $filesCrumbs.replaceChildren(...crumbs.flatMap(([label, target], i) => {
      const b = make('button', null, label);
      b.type = 'button';
      b.title = target;
      if (i === crumbs.length - 1) b.setAttribute('aria-current', 'location');
      else b.addEventListener('click', () => { void filesGo({ path: target }); });
      return i < crumbs.length - 1 && label !== '/' ? [b, make('span', 'sep', '/')] : [b];
    }));
    $filesCrumbs.scrollLeft = $filesCrumbs.scrollWidth;
    $filesUp.disabled = !folder.parent;
    const top = $filesList.scrollTop;
    const shown = folder.entries.filter((e) => showDot || !e.name.startsWith('.'));
    const rows = shown.map(fileRow);
    if (!rows.length) rows.push(make('li', 'f-empty', folder.entries.length ? 'Only hidden files here (.hidden shows them).' : 'This folder is empty.'));
    $filesList.replaceChildren(...rows);
    $filesList.scrollTop = keep ? top : 0;
  }
  function fileRow(e) {
    const kind = kindOf(e);
    const li = make('li', `f-row${e.name.startsWith('.') ? ' dot' : ''}`);
    li.dataset.kind = kind;
    li.dataset.type = e.type;
    const line = make('div', 'f-line');
    const open = make('button', 'f-open');
    open.type = 'button';
    const icon = make('span', 'f-icon');
    icon.innerHTML = svgIcon(ICONS[kind]) + (e.type.startsWith('link') ? svgIcon(ICONS.link, 'f-link') : ''); // fixed markup only
    const text = make('span', 'f-text');
    const what = kind === 'dir' ? (e.type === 'link-dir' ? 'link to a folder' : 'folder') : e.type === 'link-broken' ? 'broken link' : e.size != null ? formatBytes(e.size) : '';
    text.append(make('span', 'f-name', e.name), make('span', 'f-meta', [what, e.mtime ? when(e.mtime) : ''].filter(Boolean).join(' · ')));
    open.append(icon, text);
    open.addEventListener('click', () => {
      if (kind === 'dir') void filesGo({ path: join(folder.path, e.name) });
      else if (kind === 'file') void openView(join(folder.path, e.name)); // over the file manager, which stays where it was
      else toggleActions(li, e);
    });
    const more = make('button', 'f-more');
    more.type = 'button';
    more.innerHTML = svgIcon(ICONS.more);
    more.setAttribute('aria-label', `More for ${e.name}`);
    more.setAttribute('aria-expanded', 'false');
    more.addEventListener('click', () => toggleActions(li, e));
    line.append(open, more);
    li.append(line);
    return li;
  }
  const action = (label, run, cls = '') => {
    const b = make('button', cls || null, label);
    b.type = 'button';
    b.addEventListener('click', run);
    return b;
  };
  function closeActions(li) {
    li.classList.remove('open');
    li.querySelector('.f-actions')?.remove();
    li.querySelector('.f-more')?.setAttribute('aria-expanded', 'false');
  }
  function toggleActions(li, e) {
    const opened = li.classList.contains('open');
    for (const other of $filesList.querySelectorAll('.f-row.open')) closeActions(other);
    if (opened) return;
    li.classList.add('open');
    li.querySelector('.f-more').setAttribute('aria-expanded', 'true');
    const full = join(folder.path, e.name);
    const box = make('div', 'f-actions');
    if (kindOf(e) === 'dir') box.append(action('cd', () => typeCd(full), 'shell-only'), action('Scratch here', () => scratchIn(full)));
    if (kindOf(e) === 'file') box.append(action('View', () => { void openView(full); }));
    box.append(action('Insert path', () => insertPath(full)), action('Copy path', () => { void copyText(full).then((ok) => filesStatus(ok ? `Copied ${full}` : 'The browser did not allow copying.', !ok)); }), action('Rename', () => startRename(li, e)),
      action('Delete', () => confirmDelete(li, e, box), 'danger'));
    li.append(box);
  }
  async function fileOp(body) {
    filesStatus('Working…');
    try {
      const res = await fetch('api/files', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (res.ok) { filesStatus(''); return true; }
      filesStatus(FILE_ERRORS[res.status] || 'That did not work. Try again.', true);
    } catch { filesStatus('No connection. Check your network and try again.', true); }
    return false;
  }
  function confirmDelete(li, e, box) {
    const what = e.type.startsWith('link') ? `the link “${e.name}” (not what it points to)` : kindOf(e) === 'dir' ? `the folder “${e.name}” and everything in it` : `“${e.name}”`;
    box.replaceChildren(make('p', 'warn', `Delete ${what}?`),
      action('Delete', async () => { if (await fileOp({ op: 'delete', path: folder.path, name: e.name })) void filesGo({ path: folder.path }, true); }, 'confirm'),
      action('Cancel', () => closeActions(li)));
    box.querySelector('.confirm').focus();
  }
  // a name typed in place of the row (rename) or in a new row at the top (new folder): Enter saves, Esc cancels, leaving saves
  function nameInput(initial, label, save, cancel) {
    const input = make('input', 'f-rename');
    Object.assign(input, { type: 'text', value: initial, autocomplete: 'off', autocapitalize: 'off', spellcheck: false, enterKeyHint: 'done' });
    input.setAttribute('aria-label', label);
    let done = false;
    const finish = async (keep) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      if (!keep || !name || name === initial) { cancel(); return; }
      if (!(await save(name))) { done = false; input.focus(); }
    };
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); void finish(true); }
      if (ev.key === 'Escape') { ev.preventDefault(); void finish(false); }
    });
    input.addEventListener('blur', () => { void finish(true); });
    return input;
  }
  function startRename(li, e) {
    li.querySelector('.f-actions')?.remove();
    const line = li.querySelector('.f-line');
    const icon = li.querySelector('.f-icon');
    const input = nameInput(e.name, `New name for ${e.name}`,
      async (to) => { const ok = await fileOp({ op: 'rename', path: folder.path, name: e.name, to }); if (ok) void filesGo({ path: folder.path }, true); return ok; },
      () => renderFiles(true));
    line.replaceChildren(icon, input);
    icon.classList.add('f-icon-edit');
    input.focus();
    const dot = e.name.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 && kindOf(e) !== 'dir' ? dot : e.name.length);
  }
  function newFolder() {
    if (!folder) return;
    for (const other of $filesList.querySelectorAll('.f-row.open')) closeActions(other);
    $filesList.querySelector('.f-empty')?.remove();
    const li = make('li', 'f-row open');
    li.dataset.kind = 'dir';
    const icon = make('span', 'f-icon f-icon-edit');
    icon.innerHTML = svgIcon(ICONS.dir);
    const input = nameInput('', 'Name of the new folder',
      async (name) => { const ok = await fileOp({ op: 'mkdir', path: folder.path, name }); if (ok) void filesGo({ path: folder.path }, true); return ok; },
      () => renderFiles(true));
    input.placeholder = 'New folder name';
    const line = make('div', 'f-line');
    line.append(icon, input);
    li.append(line);
    $filesList.prepend(li);
    $filesList.scrollTop = 0;
    input.focus();
  }
  const toComposer = () => $textDialog.open && mode === 'chat' && !$composerInput.disabled && !readOnly && !isModal($scratch);
  function afterFiles() { $files.close(); if (!coarse) activeTerm()?.focus(); }
  function typeCd(dir) { send(`cd ${shellWord(dir)}`); setTimeout(() => send('\r'), 120); afterFiles(); }
  function insertPath(full) {
    if (!toComposer()) { send(`${shellWord(full)} `); afterFiles(); return; }
    // the Read view: into the message box, where the cursor is
    const box = $composerInput;
    const at = box.selectionStart ?? box.value.length;
    const before = box.value.slice(0, at);
    const text = `${before && !/\s$/.test(before) ? ' ' : ''}${shellWord(full)} `;
    box.value = before + text + box.value.slice(box.selectionEnd ?? at);
    autoGrow();
    syncSend();
    saveDraft();
    $files.close();
    box.focus();
    box.setSelectionRange(at + text.length, at + text.length);
  }
  function scratchIn(dir) { $files.close(); void openScratch(dir); }
  function openFiles() {
    if ($files.open) return;
    hideMenu();
    hideCmdMenu();
    closeArrowPop();
    $filesHidden.setAttribute('aria-pressed', String(showDot));
    $filesList.replaceChildren();
    $filesCrumbs.replaceChildren();
    folder = null;
    $files.showModal();
    void filesGo(scratchUp() && scratch.id ? { from: scratch.id } : sessionId ? { from: sessionId } : {});
  }
  document.getElementById('files').addEventListener('click', openFiles);
  document.getElementById('text-files').addEventListener('click', openFiles);
  document.getElementById('files-close').addEventListener('click', () => $files.close());
  $filesUp.addEventListener('click', () => { if (folder?.parent) void filesGo({ path: folder.parent }); });
  document.getElementById('files-home').addEventListener('click', () => { if (folder?.home) void filesGo({ path: folder.home }); });
  document.getElementById('files-cd').addEventListener('click', () => { if (folder) typeCd(folder.path); });
  document.getElementById('files-insert').addEventListener('click', () => { if (folder) insertPath(folder.path); });
  document.getElementById('files-scratch').addEventListener('click', () => { if (folder) scratchIn(folder.path); });
  document.getElementById('files-mkdir').addEventListener('click', newFolder);
  $filesHidden.addEventListener('click', () => {
    showDot = !showDot;
    store.set('filesHidden', showDot ? '1' : '0');
    $filesHidden.setAttribute('aria-pressed', String(showDot));
    if (folder) renderFiles(true);
  });
  $files.addEventListener('close', () => { if (!coarse && !$textDialog.open) activeTerm()?.focus(); });

  // ---- reconnect without asking
  // ttyd reconnects by itself only after a close it takes for a hiccup. Any socket error (what iOS reports for a socket it
  // dropped while the page was in the background or the phone asleep) and every clean close (the tmux client exited) leave it
  // showing "Press ⏎ to Reconnect" and waiting for a key. Nobody needs to be asked: if the session is still there, the page
  // presses Enter for them (ttyd's own reconnect), or loads the terminal again if ttyd does not take it. Paced, and only in front.
  let reconnects = [];
  let reconnecting = false;
  const askingToReconnect = (term = w?.term) => {
    const el = term?.element;
    return !!el && [...el.children].some((n) => /Press ⏎ to Reconnect/.test(n.textContent) && !n.className && n.style.opacity !== '0');
  };
  async function sessionStillThere() {
    try {
      const res = await fetch('api/sessions?owner=all&preview=0', { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) return true; // cannot tell (signed out?): try anyway, loading the terminal again shows what is wrong
      return (await res.json()).sessions.some((x) => x.id === sessionId && x.instance === sessionInstance);
    } catch { return true; }
  }
  async function reconnectIfAsked() {
    if (reconnecting || closing || document.hidden || !askingToReconnect()) return;
    const now = Date.now();
    reconnects = reconnects.filter((t) => now - t < 120000);
    if (reconnects.length >= 5) { showNotice('The terminal keeps disconnecting. Reload the page to try again.', true); return; }
    reconnecting = true;
    try {
      if (reconnects.length) await new Promise((resolve) => setTimeout(resolve, 1500 * reconnects.length));
      if (!askingToReconnect() || document.hidden) return;
      if (!(await sessionStillThere())) { showNotice('This session has ended. Return to the session list.', true); return; }
      reconnects.push(Date.now());
      const ta = w.document.querySelector('.xterm-helper-textarea');
      const enter = new w.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
      for (const k of ['keyCode', 'which']) Object.defineProperty(enter, k, { get: () => 13 }); // xterm.js reads keyCode
      ta?.dispatchEvent(enter);
      await new Promise((resolve) => setTimeout(resolve, 4000));
      if (askingToReconnect()) frame.src = frame.src; // ttyd did not take the key: load the terminal again
    } finally { reconnecting = false; }
  }
  setInterval(() => { void reconnectIfAsked(); }, 1500);
  document.addEventListener('visibilitychange', () => { void reconnectIfAsked(); });

  let setupTimer = null;
  frame.addEventListener('load', () => {
    clearInterval(setupTimer);
    w = frame.contentWindow;
    const t0 = Date.now();
    setupTimer = setInterval(() => {
      if (w.term && w.term.options) { clearInterval(setupTimer); setup(); }
      else if (Date.now() - t0 > 15000) clearInterval(setupTimer);
    }, 100);
  });
  // The foreground command says it; failing that (a wrapper, a renamed binary) ask for the conversation itself.
  // Gemini (agy) too: its conversation opens the same way. agentHere says which of the two.
  async function isClaudePane(session) {
    if (session.agent) { agentHere = session.agent; return true; }
    if (session.claude ?? /claude/i.test(session.command || '')) { agentHere = 'claude'; return true; }
    try { agentHere = (await getJson('transcript?count=1')).agent || 'claude'; return true; } catch { return false; }
  }
  async function connect() {
    try {
      const res = await fetch('api/sessions?owner=all&preview=0', { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) throw new Error('Could not load the session. Refresh and sign in again.');
      const { sessions, account } = await res.json();
      const session = sessions.find((s) => requestedId
        ? s.id === requestedId && (requestedInstance ? s.instance === requestedInstance : s.name === name)
        : s.name === name);
      if (!session) throw new Error('This session has ended or been renamed. Return to the session list.');
      sessionId = session.id;
      sessionInstance = session.instance;
      name = session.name;
      renderName();
      updateUrl();
      // Somebody else's session (or another account's) opens read-only even when we may control it: looking must not resize
      // their window or type into it. "Take control" reloads with ?control=1; "View only" goes back.
      const control = params.get('control') === '1';
      readOnly = session.access === 'view' || (session.foreign && !control);
      $title.disabled = $close.disabled = $read.disabled = false;
      const whose = session.owner ? `${session.owner.name}'s session` : `a session of the ${account || 'other'} account`;
      const reopen = (on) => () => {
        const url = new URL(location.href);
        if (on) url.searchParams.set('control', '1'); else url.searchParams.delete('control');
        detach();
        location.replace(url);
      };
      if (readOnly) {
        // The server enforces this too (it refuses a non-owner's terminal without `ro`, and tmux attaches read-only);
        // this just removes the controls that could not work.
        $title.disabled = true;
        $close.hidden = $kb.hidden = $keys.hidden = true;
        document.getElementById('app').classList.remove('pagers');
        $title.title = '';
        showNotice(`Viewing ${whose} · read-only`, false, false, session.access === 'full' ? { label: 'Take control', run: reopen(true) } : null);
      } else if (session.foreign) {
        // in control of it: a reminder, because what is typed here goes to them
        showNotice(`${whose[0].toUpperCase()}${whose.slice(1)} · you have control, so what you type goes to them`, false, false, { label: 'View only', run: reopen(false) });
      }
      frame.src = `term/?arg=${encodeURIComponent(sessionId)}${readOnly ? '&arg=ro' : ''}`;
      // If Claude is what runs in it, open the way the last session was left on this kind of device: in the Read view (the
      // rendered conversation, also the default), as plain text, or (after Done) in the terminal.
      // a scratch terminal left running (minimised here or on another page): the dot on Scratch, and back up if it was up when left
      if (!readOnly) void findScratch().then((left) => { if (left && !scratch) { adoptScratch(left); if (store.get('scratchShown') === '1') restoreScratch(); } });
      claudeHere = await isClaudePane(session);
      applyMode();
      branchPanel?.agentChanged();
      if (claudeHere) {
        await Promise.race([prefs.ready, new Promise((resolve) => setTimeout(resolve, 1500))]);
        const view = prefs.get('view');
        if (view !== 'term') openReader(false, $read); // 'text' from before Copy replaced the plain-text view: Read
      }
    } catch (error) {
      showNotice(error.message, true);
    }
  }
  // ---- Export: the text as plain text (the Copy sheet), or a file of this machine in the viewer
  const $exportMenu = document.getElementById('export-menu');
  let exportFrom = null;
  function openExportMenu(button) {
    if (!$exportMenu.hidden && exportFrom === button) { closeExportMenu(); return; }
    closeExportMenu();
    hideMenu();
    hideCmdMenu();
    closeArrowPop();
    exportFrom = button;
    // over the Read view it has to be inside that dialog (the only layer above it); anywhere else it sits in the page
    const host = $textDialog.open && $textDialog.contains(button) ? $textDialog : document.getElementById('app');
    host.append($exportMenu);
    $exportMenu.hidden = false;
    const b = button.getBoundingClientRect(), h = host.getBoundingClientRect(), width = $exportMenu.offsetWidth;
    $exportMenu.style.left = `${Math.max(8, Math.min(b.right - h.left - width, h.width - width - 8))}px`;
    $exportMenu.style.top = `${b.bottom - h.top + 6}px`;
    button.setAttribute('aria-expanded', 'true');
    if (!coarse) $exportMenu.querySelector('button').focus({ preventScroll: true });
  }
  function closeExportMenu() {
    if ($exportMenu.hidden) return;
    $exportMenu.hidden = true;
    if (exportFrom && !(exportFrom === $copyOpen && $copyPanel.open)) exportFrom.setAttribute('aria-expanded', 'false');
    exportFrom = null;
  }
  document.addEventListener('pointerdown', (event) => {
    if (!$exportMenu.hidden && !$exportMenu.contains(event.target) && !exportFrom?.contains(event.target)) closeExportMenu();
  }, true);
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !$exportMenu.hidden) { event.preventDefault(); closeExportMenu(); exportFrom?.focus(); } }, true);
  addEventListener('blur', closeExportMenu); // a tap into the terminal (an iframe) never reaches this document
  document.getElementById('export-text').addEventListener('click', () => {
    const fromRead = exportFrom?.id === 'text-copy';
    closeExportMenu();
    void openCopy(fromRead || claudeHere ? 'conversation' : 'terminal');
  });
  document.getElementById('export-view').addEventListener('click', () => { closeExportMenu(); openViewPrompt(); });

  // ---- View a file: a path typed, pasted (one tap reads the clipboard) or picked from the recent ones, or a file tapped in Files
  const $viewOpen = document.getElementById('view-open');
  const $viewPath = document.getElementById('view-path');
  const $viewError = document.getElementById('view-error');
  const $viewPaste = document.getElementById('view-paste');
  const $viewRecent = document.getElementById('view-recent');
  const viewFrom = () => (scratchUp() && scratch?.id ? scratch.id : sessionId); // a relative path is relative to that session's folder
  const tilde = (p, home) => (home && (p === home || p.startsWith(`${home}/`)) ? `~${p.slice(home.length)}` : p);
  function recentViews() {
    try { const list = JSON.parse(store.get('viewRecent') || '[]'); return Array.isArray(list) ? list.filter((p) => typeof p === 'string').slice(0, 8) : []; } catch { return []; }
  }
  function rememberView(p) { store.set('viewRecent', JSON.stringify([p, ...recentViews().filter((x) => x !== p)].slice(0, 8))); }
  function viewPromptError(message, dir = null) {
    $viewError.replaceChildren(message);
    if (dir) {
      const files = make('button', null, 'Open in Files');
      files.type = 'button';
      files.addEventListener('click', () => { $viewOpen.close(); openFiles(); void filesGo({ path: dir }); });
      $viewError.append(files);
    }
    $viewError.hidden = false;
  }
  function openViewPrompt(prefill = '') {
    if ($viewOpen.open) return;
    $viewError.hidden = true;
    $viewPath.value = prefill;
    const recent = recentViews();
    $viewRecent.replaceChildren(...recent.map((p) => {
      const li = make('li');
      const b = make('button');
      b.type = 'button';
      const slash = p.lastIndexOf('/');
      b.append(make('b', null, p.slice(slash + 1) || p), make('span', null, slash > 0 ? p.slice(0, slash) : '/'));
      b.title = p;
      b.addEventListener('click', () => { void openView(p, { prompt: true }); });
      li.append(b);
      return li;
    }));
    document.getElementById('view-recent-box').hidden = !recent.length;
    // a phone would raise its keyboard over the Paste button and the recent files: the box gets the focus only on a computer
    $viewPaste.autofocus = coarse;
    $viewPath.autofocus = !coarse;
    $viewOpen.showModal();
  }
  // What people paste: quotes, file://, a shell-escaped name, "path:42" or "path#L42" (a line), several lines (the first)
  function cleanPath(raw) {
    let p = String(raw || '').trim().split(/\r?\n/)[0].trim().replace(/^['"`‘“]+|['"`’”]+$/g, '');
    if (/^file:\/\//i.test(p)) { try { p = decodeURIComponent(p.replace(/^file:\/\/(?:localhost)?/i, '')); } catch { /* as it is */ } }
    if (!/\s/.test(p.replace(/\\ /g, ''))) p = p.replace(/\\([ ()'"&;!$`[\]{}#*?<>|\\])/g, '$1');
    let line = null;
    const m = /^(.+?)(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/.exec(p);
    if (m) { p = m[1]; line = +(m[2] || m[3]); }
    return { path: p, line };
  }
  document.getElementById('view-open-form').addEventListener('submit', (event) => { event.preventDefault(); void openView($viewPath.value, { prompt: true }); });
  document.getElementById('view-cancel').addEventListener('click', () => $viewOpen.close());
  $viewPaste.addEventListener('click', async () => {
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch { /* not allowed: say how */ }
    if (!text.trim()) { viewPromptError('Nothing to paste here. Long-press the box above and choose Paste.'); $viewPath.focus(); return; }
    $viewPath.value = text.trim().split(/\r?\n/)[0];
    void openView(text, { prompt: true });
  });
  $viewPath.addEventListener('input', () => { $viewError.hidden = true; });

  // ---- the viewer
  const $viewer = document.getElementById('viewer');
  const $viewerBody = document.getElementById('viewer-body');
  const $viewerStatus = document.getElementById('viewer-status');
  const $viewerSource = document.getElementById('viewer-source');
  const $viewerWrap = document.getElementById('viewer-wrap');
  const $viewerFit = document.getElementById('viewer-fit');
  const $viewerNewtab = document.getElementById('viewer-newtab');
  const $viewerSave = document.getElementById('viewer-save');
  const $viewerDownload = document.getElementById('viewer-download');
  const viewer = { file: null, line: null, stack: [], source: false, wrap: store.get('viewWrap') !== '0', fit: true, gen: 0, saved: null, saving: null };
  edgeFade(document.getElementById('viewer-tools'));
  const rawUrl = (p, extra = '') => `api/files/raw?path=${encodeURIComponent(p)}${extra}`;
  const TEXT_MAX = 4 * 2 ** 20; // more than this is shown cut, with a note
  const VIEW_ERRORS = { 400: 'That is not a file that can be shown.', 403: 'Permission denied.', 404: 'Not found.' };
  // Saving a file on a phone. A download stays in the browser's Downloads (Safari: Files > Downloads, after a prompt), out of
  // reach of Photos; the share sheet instead offers Save Video / Save Image (Photos) and Save to Files on iOS, the gallery,
  // Drive and Files on Android. navigator.share needs a fresh tap, and the file must be in hand when it is called: the first
  // tap fetches it (progress on the button) and, when that took only a moment, opens the sheet at once; else the button
  // says the file is ready and the next tap opens the sheet. Only the file on screen is kept. The browser reads the whole
  // file into memory to share it, so a big one (SHARE_MAX), a computer, or a type the browser will not share is downloaded.
  // Each step is noted in the service's log (api/client-note) and in localStorage, so a page that reloads mid-save (a
  // phone's browser out of memory) is found out on the next load.
  const SHARE_TYPE = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', ogv: 'video/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4',
    aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', png: 'image/png', jpg: 'image/jpeg',
    jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', bmp: 'image/bmp', pdf: 'application/pdf' };
  const SHARE_MAX = 300 * 2 ** 20;
  const SHARE_AT_ONCE_MS = 2500; // a fetch this short still counts as the tap that asked (WebKit allows 5 s)
  const saveKey = (f) => `${f.path}\n${f.mtime}`;
  const note = (what, detail) => {
    try {
      void fetch('api/client-note', { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ what, detail: String(detail).slice(0, 400) }) }).catch(() => {});
    } catch { /* never mind */ }
  };
  let leaving = false; // the page is going: what fails now (the fetch is cut) must not wipe the record of where it was
  addEventListener('pagehide', (event) => {
    leaving = true;
    if (viewer.saving || store.get('saveTrace')) note('save pagehide', `persisted=${event.persisted} while ${viewer.saving ? 'fetching' : 'sharing'}`);
  });
  addEventListener('beforeunload', () => { leaving = true; });
  addEventListener('pageshow', (event) => { leaving = false; if (event.persisted && store.get('saveTrace')) note('save pageshow', 'back from the page cache'); });
  const trace = (stage, f, extra = '') => {
    if (leaving) return;
    if (stage) store.set('saveTrace', JSON.stringify({ stage, name: f.name, size: f.size, at: Date.now() }));
    else store.del('saveTrace');
    note(`save ${stage || 'end'}`, `${f.name} ${formatBytes(f.size)}${extra ? ` ${extra}` : ''}`);
  };
  try { // the last save never finished: the page went away in the middle (reloaded, most likely out of memory)
    const t = JSON.parse(store.get('saveTrace') || 'null');
    if (t && Date.now() - t.at < 30 * 60_000) note('save cut off', `${t.name} ${formatBytes(t.size)} at "${t.stage}", ${Math.round((Date.now() - t.at) / 1000)} s before this load`);
    store.del('saveTrace');
  } catch { /* none */ }
  const canShareFile = (f) => {
    const type = SHARE_TYPE[f.ext];
    if (!coarse || !type || f.size > SHARE_MAX || typeof navigator.canShare !== 'function') return false;
    try { return navigator.canShare({ files: [new File([], f.name, { type })] }); } catch { return false; }
  };
  const saveWord = (f) => (!canShareFile(f) ? 'Download'
    : f.kind === 'video' || f.kind === 'image' ? 'Save to Photos or Files' : 'Save to Files');
  function setSaveLabels(text, busy = false) {
    $viewerSave.title = text;
    $viewerSave.setAttribute('aria-label', text);
    $viewerSave.disabled = busy;
    for (const b of $viewerBody.querySelectorAll('.v-save')) { b.textContent = text; b.disabled = busy; }
  }
  const downloadLink = (f, text = 'Download it') => {
    const a = make('a', null, text);
    a.href = rawUrl(f.path, '&download=1');
    a.setAttribute('download', f.name);
    return a;
  };
  function downloadFile(f) {
    if (coarse && SHARE_TYPE[f.ext] && f.size > SHARE_MAX) {
      viewerStatus(`${formatBytes(f.size)} is more than a phone's browser can hand to Photos (${formatBytes(SHARE_MAX)} at most); it is downloaded instead (Files > Downloads).`);
    }
    const a = downloadLink(f);
    document.body.append(a);
    a.click();
    a.remove();
  }
  function saveReady(f, message) {
    setSaveLabels(f.kind === 'video' || f.kind === 'image' ? 'Tap to save to Photos or Files' : 'Tap to save to Files');
    viewerStatus(message);
  }
  async function shareSaved(f, saved) {
    const started = performance.now();
    trace('sharing', f, `try ${saved.tries + 1}`);
    saved.tries++;
    try {
      await navigator.share({ files: [saved.file] });
      trace('', f, `shared after ${Math.round(performance.now() - started)} ms`);
      if (viewer.file !== f) return;
      viewerStatus('');
      setSaveLabels(saveWord(f));
    } catch (error) {
      const ms = Math.round(performance.now() - started);
      trace('', f, `share failed after ${ms} ms: ${error.name}: ${error.message}`);
      if (viewer.file !== f) return;
      // AbortError is also what closing the sheet gives; one that comes back at once was no person's doing
      if (error.name === 'AbortError' && ms > 1500) { viewerStatus(''); setSaveLabels(saveWord(f)); return; }
      if (saved.tries < 2) { saveReady(f, `The share sheet did not open (${error.name}). Tap the button again.`); return; }
      viewerStatus(`The share sheet did not open (${error.name}${error.message ? `: ${error.message}` : ''}). `, true);
      $viewerStatus.append(downloadLink(f), ' instead (it goes to Files > Downloads).');
      setSaveLabels(saveWord(f));
    }
  }
  function saveViewed() {
    const f = viewer.file;
    if (!f) return;
    if (!canShareFile(f)) { downloadFile(f); return; }
    if (viewer.saved?.key === saveKey(f)) { void shareSaved(f, viewer.saved); return; } // at once: the tap is still fresh
    if (viewer.saving) return;
    const ctrl = new AbortController();
    viewer.saving = ctrl;
    const tapped = performance.now();
    void (async () => {
      const show = (got) => setSaveLabels(`Getting it… ${f.size ? Math.min(99, Math.floor(got / f.size * 100)) : 0}%`, true);
      show(0);
      viewerStatus(`Getting ${f.name} (${formatBytes(f.size)}) to save it…`);
      trace('fetching', f);
      try {
        const res = await fetch(rawUrl(f.path), { credentials: 'same-origin', cache: 'no-store', signal: ctrl.signal });
        if (!res.ok || !res.body) throw new Error(VIEW_ERRORS[res.status] || 'Could not get the file.');
        let got = 0, shown = 0;
        const counted = res.body.pipeThrough(new TransformStream({ transform(chunk, out) {
          got += chunk.byteLength;
          if (got - shown > f.size / 50) { shown = got; show(got); }
          out.enqueue(chunk);
        } }));
        const blob = await new Response(counted).blob();
        if (viewer.saving !== ctrl) return;
        viewer.saving = null;
        const type = (res.headers.get('content-type') || '').split(';')[0].trim() || SHARE_TYPE[f.ext];
        viewer.saved = { key: saveKey(f), file: new File([blob], f.name, { type, lastModified: f.mtime * 1000 }), tries: 0 };
        const took = Math.round(performance.now() - tapped);
        trace('fetched', f, `in ${took} ms, ${formatBytes(blob.size)} ${type}`);
        if (took < SHARE_AT_ONCE_MS) await shareSaved(f, viewer.saved);
        else saveReady(f, `${f.name} is ready. Tap the button again to choose Photos or Files.`);
      } catch (error) {
        if (viewer.saving !== ctrl) return; // closed, or another file
        viewer.saving = null;
        // not cancelled here: the network, or the page going away (then the record stays, for the next load to report)
        if (error.name === 'AbortError') note('save fetch cut', `${f.name}: ${error.message}`); else trace('', f, `fetch failed: ${error.name}: ${error.message}`);
        setSaveLabels(saveWord(f));
        viewerStatus(error.name === 'AbortError' ? '' : `${error.message || 'Could not get the file.'} Try again.`, error.name !== 'AbortError');
      }
    })();
  }
  function dropSaved(f = null) {
    if (viewer.saved && (!f || viewer.saved.key !== saveKey(f))) viewer.saved = null;
    if (viewer.saving) { viewer.saving.abort(); viewer.saving = null; if (!leaving) { store.del('saveTrace'); note('save dropped', 'the viewer closed or moved on'); } }
  }
  $viewerSave.addEventListener('click', saveViewed);
  const viewerStatus = (message, error = false) => { $viewerStatus.replaceChildren(message || ''); $viewerStatus.classList.toggle('error', error); $viewerStatus.hidden = !message; };
  async function openView(raw, { prompt = false, push = false, back = null } = {}) {
    const { path: asked, line } = cleanPath(raw);
    const fail = (message, dir) => { if (prompt) viewPromptError(message, dir); else if ($viewer.open) viewerStatus(message, true); else openViewPrompt(asked); if (!prompt && !$viewer.open) viewPromptError(message, dir); };
    if (!asked) { fail('Type or paste the path of a file.'); return; }
    const from = viewFrom();
    let res, body = {};
    try {
      res = await fetch(`api/files/view?path=${encodeURIComponent(asked)}${from ? `&from=${encodeURIComponent(from)}` : ''}`, { credentials: 'same-origin', cache: 'no-store' });
      body = await res.json().catch(() => ({}));
    } catch { fail('No connection. Check your network and try again.'); return; }
    if (!res.ok) { fail(`${VIEW_ERRORS[res.status] || body.error || 'Could not open it.'}${body.path ? ` ${body.path}` : ''}`); return; }
    if (body.type === 'dir') { fail(`${tilde(body.path, body.home)} is a folder.`, body.path); return; }
    rememberView(tilde(body.path, body.home));
    if ($viewOpen.open) $viewOpen.close();
    if (push && viewer.file) viewer.stack.push({ path: viewer.file.path, scroll: $viewerBody.scrollTop });
    else if (!push && !back) viewer.stack = [];
    viewer.file = body;
    viewer.line = line;
    viewer.source = false;
    viewer.fit = true;
    if (!$viewer.open) { $viewer.showModal(); $viewerBody.focus({ preventScroll: true }); }
    branchPanel?.viewerOpened();
    await renderViewer(back?.scroll);
  }
  async function renderViewer(scrollTo = null) {
    const gen = ++viewer.gen;
    const f = viewer.file;
    const { kind } = f;
    document.getElementById('viewer-name').textContent = f.name;
    const where = document.getElementById('viewer-where');
    where.textContent = `‎${tilde(f.dir, f.home)}/‎`;
    where.title = f.path;
    document.getElementById('viewer-back').hidden = !viewer.stack.length;
    $viewerSource.hidden = !['markdown', 'html', 'svg', 'json', 'csv'].includes(kind);
    $viewerSource.setAttribute('aria-pressed', String(viewer.source));
    const asCode = viewer.source || ['text', 'json'].includes(kind);
    $viewerWrap.hidden = !asCode;
    $viewerWrap.setAttribute('aria-pressed', String(viewer.wrap && !viewer.line)); // a line asked for is shown unwrapped, by its number
    $viewerFit.hidden = !(['image', 'svg'].includes(kind) && !viewer.source);
    $viewerFit.textContent = 'Fit';
    $viewerNewtab.hidden = ['markdown', 'html'].includes(kind);
    $viewerNewtab.href = rawUrl(f.path);
    dropSaved(f);
    $viewerSave.hidden = !['video', 'audio', 'image', 'pdf'].includes(kind) || (kind === 'pdf' && !coarse);
    $viewerDownload.href = rawUrl(f.path, '&download=1');
    $viewerDownload.setAttribute('download', f.name);
    $viewerDownload.title = `Download ${f.name} (${formatBytes(f.size)})`;
    setSaveLabels(saveWord(f));
    viewerStatus('');
    $viewerBody.replaceChildren(make('div', 'v-loading', 'Loading…'));
    $viewerBody.scrollTop = 0;
    try {
      if (asCode || ['markdown', 'html', 'csv'].includes(kind)) {
        const [{ text, cut }] = await Promise.all([fetchText(f), loadLibs().catch(() => null)]);
        if (gen !== viewer.gen) return;
        if (cut) viewerStatus(`Showing the first ${formatBytes(TEXT_MAX)} of ${formatBytes(f.size)}.`);
        if (asCode) showCode(text, kind === 'json' && !viewer.source ? 'json-pretty' : langOf(f));
        else if (kind === 'markdown') showMarkdown(text, f);
        else if (kind === 'csv') showCsv(text, f);
        else await showHtml(text, f, gen);
      } else if (kind === 'image' || kind === 'svg') showImage(f);
      else if (kind === 'pdf') showPdf(f);
      else if (kind === 'video' || kind === 'audio') showMedia(f);
      else showInfo(f);
    } catch (error) {
      if (gen !== viewer.gen) return;
      $viewerBody.replaceChildren();
      viewerStatus(error.message || 'Could not show this file.', true);
    }
    if (gen === viewer.gen && scrollTo != null) $viewerBody.scrollTop = scrollTo;
  }
  async function fetchText(f) {
    const cut = f.size > TEXT_MAX;
    const res = await fetch(rawUrl(f.path, '&text=1'), { credentials: 'same-origin', cache: 'no-store', headers: cut ? { range: `bytes=0-${TEXT_MAX - 1}` } : {} });
    if (!res.ok) throw new Error(VIEW_ERRORS[res.status] || 'Could not read the file.');
    return { text: new TextDecoder('utf-8').decode(await res.arrayBuffer()), cut };
  }
  const LANG_OF = { js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', py: 'python', sh: 'bash', bash: 'bash', zsh: 'bash',
    yml: 'yaml', yaml: 'yaml', md: 'markdown', markdown: 'markdown', html: 'xml', htm: 'xml', xhtml: 'xml', svg: 'xml', xml: 'xml', vue: 'xml', svelte: 'xml', css: 'css', scss: 'scss', less: 'less',
    json: 'json', jsonl: 'json', ndjson: 'json', geojson: 'json', ipynb: 'json', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', rs: 'rust', go: 'go', java: 'java', kt: 'kotlin',
    swift: 'swift', rb: 'ruby', php: 'php', pl: 'perl', lua: 'lua', r: 'r', m: 'matlab', sql: 'sql', diff: 'diff', patch: 'diff', toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini',
    service: 'ini', timer: 'ini', socket: 'ini', makefile: 'makefile', gradle: 'java', csv: 'plaintext', tsv: 'plaintext', txt: 'plaintext', log: 'plaintext' };
  const langOf = (f) => LANG_OF[f.ext] || null;
  // text with line numbers (unless wrapped), highlighted when not huge; a line asked for is marked and scrolled to
  function showCode(text, lang) {
    if (lang === 'json-pretty') {
      lang = 'json';
      if (!/^(jsonl|ndjson)$/.test(viewer.file.ext)) {
        try { text = JSON.stringify(JSON.parse(text), null, 2); } catch (error) { viewerStatus(`Not valid JSON (${error.message}): shown as it is.`, true); }
      }
    }
    const line = viewer.line;
    const box = make('div', `v-codewrap${viewer.wrap && !line ? ' wrap' : ''}`);
    const lines = text.split('\n');
    if (lines.length > 1 && lines.at(-1) === '') lines.pop();
    const gutter = make('div', 'v-gutter', lines.map((_l, i) => i + 1).join('\n'));
    gutter.setAttribute('aria-hidden', 'true');
    const pre = make('pre', 'v-code');
    const code = make('code', 'hljs');
    if (libsReady() && text.length <= 400000 && lang !== 'plaintext') code.innerHTML = highlight(text, lang || undefined).html; // highlight() escapes
    else code.textContent = text;
    pre.append(code);
    box.append(gutter, pre);
    $viewerBody.replaceChildren(box);
    if (line) {
      const cs = getComputedStyle(pre), height = parseFloat(cs.lineHeight) || 20;
      const mark = make('div', 'v-mark');
      mark.style.top = `${parseFloat(cs.paddingTop) + (Math.min(line, lines.length) - 1) * height}px`;
      mark.style.height = `${height}px`;
      pre.prepend(mark);
      $viewerBody.scrollTop = Math.max(0, mark.offsetTop - $viewerBody.clientHeight / 3);
      if (line > lines.length) viewerStatus(`The file has ${lines.length} lines.`);
    }
  }
  // Markdown: rendered like the conversation, with the document's own images, links to other files opening here
  function showMarkdown(text, f) {
    if (!libsReady()) { showCode(text, 'markdown'); viewerStatus('Could not load the renderer: shown as text.', true); return; }
    const article = make('article', 'md v-md');
    let front = null;
    const fm = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
    if (fm && fm[0].length < 20000) { front = fm[1]; text = text.slice(fm[0].length); }
    article.innerHTML = fileMarkdown(text); // sanitized by DOMPurify in fileMarkdown
    if (front != null) {
      const details = make('details', 'v-front');
      details.append(make('summary', null, 'Front matter'));
      details.insertAdjacentHTML('beforeend', codeBlock(front, 'yaml')); // codeBlock escapes
      article.prepend(details);
    }
    wireMarkdown(article, f);
    $viewerBody.replaceChildren(article);
    renderMermaid(article);
  }
  const isLocalRef = (ref) => !!ref && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref.trim());
  function resolveRef(dir, ref) {
    let [target, hash = ''] = ref.trim().split('#');
    target = target.split('?')[0];
    try { target = decodeURIComponent(target); } catch { /* as written */ }
    const parts = [];
    for (const part of (target.startsWith('/') ? target : `${dir}/${target}`).split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') parts.pop(); else parts.push(part);
    }
    const line = /^L(\d+)/.exec(hash);
    return `/${parts.join('/')}${line ? `:${line[1]}` : ''}`;
  }
  const slug = (t) => t.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');
  function wireMarkdown(article, f) {
    const seen = new Map();
    for (const h of article.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
      const id = slug(h.textContent) || 'section';
      const n = seen.get(id) || 0;
      seen.set(id, n + 1);
      h.id = n ? `${id}-${n}` : id;
    }
    for (const img of article.querySelectorAll('img[src]')) {
      const src = img.getAttribute('src');
      if (isLocalRef(src)) img.src = rawUrl(resolveRef(f.dir, src).replace(/:\d+$/, ''));
      img.loading = 'lazy';
      img.decoding = 'async';
    }
    for (const a of article.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href');
      if (href.startsWith('#')) { a.removeAttribute('target'); a.dataset.anchor = href.slice(1); } else if (isLocalRef(href)) { a.removeAttribute('target'); a.dataset.path = resolveRef(f.dir, href); }
    }
    for (const box of article.querySelectorAll('input')) box.disabled = true;
  }
  $viewerBody.addEventListener('click', async (event) => {
    const link = event.target.closest?.('a[data-anchor], a[data-path]');
    if (link) {
      event.preventDefault();
      if (link.dataset.path) { void openView(link.dataset.path, { push: true }); return; }
      let id = link.dataset.anchor;
      try { id = decodeURIComponent(id); } catch { /* as written */ }
      $viewerBody.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'start' });
      return;
    }
    const toggle = event.target.closest?.('.mm-toggle');
    if (toggle) { toggle.closest('.mermaid-box')?.classList.toggle('show-src'); return; }
    const button = event.target.closest?.('.copy-code');
    const code = button?.closest('.code-block')?.querySelector('code');
    if (!code) return;
    const ok = await copyText(code.textContent);
    button.textContent = ok ? 'Copied' : 'Copy';
    setTimeout(() => { button.textContent = 'Copy'; }, 1600);
  });
  // HTML runs in a sandbox (an origin of its own: no cookies, no way into this page or its API). Its own CSS, scripts and images
  // from this machine are put inside it first, since a sandboxed page's requests would not carry the sign-in; a link to another
  // file comes back here (a small script added to the page) and opens in the viewer.
  const LINK_GUARD = `<script>(()=>{document.addEventListener('click',(e)=>{const a=e.target.closest&&e.target.closest('a[href]');if(!a||e.defaultPrevented)return;const h=a.getAttribute('href')||'';if(!h||h[0]==='#'||/^javascript:/i.test(h))return;if(/^(?:[a-z][a-z0-9+.-]*:|\\/\\/)/i.test(h)){a.target='_blank';a.rel='noopener';return;}e.preventDefault();parent.postMessage({tmuxweb:'open',href:h},'*');},true);})();<\/script>`;
  async function showHtml(text, f, gen) {
    const html = await inlineAssets(text, f);
    if (gen !== viewer.gen) return;
    const frame = make('iframe', 'v-frame');
    frame.setAttribute('sandbox', 'allow-scripts allow-popups allow-popups-to-escape-sandbox');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.title = f.name;
    frame.srcdoc = html;
    $viewerBody.replaceChildren(frame);
  }
  async function inlineAssets(text, f) {
    const doc = new DOMParser().parseFromString(text, 'text/html');
    let budget = 40 * 2 ** 20;
    const blobs = new Map();
    const blobOf = (p) => {
      if (!blobs.has(p)) {
        blobs.set(p, (async () => {
          const res = await fetch(rawUrl(p), { credentials: 'same-origin', cache: 'no-store' });
          if (!res.ok) return null;
          const size = +res.headers.get('content-length') || 0;
          if (size > 15 * 2 ** 20 || (budget -= size) < 0) return null; // a big video stays out
          return res.blob();
        })().catch(() => null));
      }
      return blobs.get(p);
    };
    const dataUrl = async (p) => {
      const blob = await blobOf(p);
      return blob && new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = () => resolve(null); r.readAsDataURL(blob); });
    };
    const fileOnly = (p) => p.replace(/:\d+$/, '');
    const dirOf = (p) => p.slice(0, p.lastIndexOf('/')) || '/';
    async function css(textIn, base, depth = 0) {
      let out = textIn;
      if (depth < 3) {
        for (const m of [...out.matchAll(/@import\s+(?:url\(\s*)?(['"]?)([^'")\s;]+)\1\s*\)?([^;]*);/g)]) {
          if (!isLocalRef(m[2])) continue;
          const p = fileOnly(resolveRef(base, m[2]));
          const blob = await blobOf(p);
          if (blob) out = out.replace(m[0], `@media ${m[3].trim() || 'all'} {\n${await css(await blob.text(), dirOf(p), depth + 1)}\n}`);
        }
      }
      const urls = [...new Set([...out.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)].map((m) => m[2]).filter(isLocalRef))];
      const found = await Promise.all(urls.map((u) => dataUrl(fileOnly(resolveRef(base, u)))));
      urls.forEach((u, i) => { if (found[i]) out = out.split(u).join(found[i]); });
      return out;
    }
    const jobs = [];
    for (const link of doc.querySelectorAll('link[rel~="stylesheet"][href]')) {
      const href = link.getAttribute('href');
      if (!isLocalRef(href)) continue;
      jobs.push((async () => {
        const p = fileOnly(resolveRef(f.dir, href));
        const blob = await blobOf(p);
        if (!blob) return;
        const style = doc.createElement('style');
        if (link.media) style.media = link.media;
        style.textContent = await css(await blob.text(), dirOf(p));
        link.replaceWith(style);
      })());
    }
    for (const style of doc.querySelectorAll('style')) jobs.push((async () => { style.textContent = await css(style.textContent, f.dir); })());
    for (const node of doc.querySelectorAll('[style*="url("]')) jobs.push((async () => { node.setAttribute('style', await css(node.getAttribute('style'), f.dir)); })());
    for (const script of doc.querySelectorAll('script[src]')) {
      const src = script.getAttribute('src');
      if (!isLocalRef(src)) continue;
      jobs.push((async () => {
        const blob = await blobOf(fileOnly(resolveRef(f.dir, src)));
        if (!blob) return;
        script.removeAttribute('src');
        script.textContent = (await blob.text()).replace(/<\/script/gi, '<\\/script');
      })());
    }
    const ATTRS = [['img', 'src'], ['source', 'src'], ['video', 'src'], ['video', 'poster'], ['audio', 'src'], ['track', 'src'], ['input[type="image"]', 'src'],
      ['link[rel~="icon"]', 'href'], ['embed', 'src'], ['object', 'data'], ['image', 'href'], ['image', 'xlink:href']];
    for (const [selector, attr] of ATTRS) {
      for (const node of doc.querySelectorAll(selector)) {
        const ref = node.getAttribute(attr);
        if (!isLocalRef(ref)) continue;
        jobs.push((async () => { const url = await dataUrl(fileOnly(resolveRef(f.dir, ref))); if (url) node.setAttribute(attr, url); })());
      }
    }
    for (const node of doc.querySelectorAll('img[srcset], source[srcset]')) {
      jobs.push((async () => {
        const parts = await Promise.all(node.getAttribute('srcset').split(',').map(async (part) => {
          const [ref, ...rest] = part.trim().split(/\s+/);
          const url = isLocalRef(ref) ? await dataUrl(fileOnly(resolveRef(f.dir, ref))) : ref;
          return [url || ref, ...rest].join(' ');
        }));
        node.setAttribute('srcset', parts.join(', '));
      })());
    }
    await Promise.all(jobs);
    doc.head.insertAdjacentHTML('afterbegin', `<meta name="referrer" content="no-referrer">${LINK_GUARD}`);
    return `<!doctype html>\n${doc.documentElement.outerHTML}`;
  }
  addEventListener('message', (event) => {
    if (!$viewer.open || event.data?.tmuxweb !== 'open' || typeof event.data.href !== 'string' || !viewer.file) return;
    const frame = $viewerBody.querySelector('iframe.v-frame');
    if (!frame || event.source !== frame.contentWindow) return; // only the page shown here, and it only asks to view a file
    void openView(resolveRef(viewer.file.dir, event.data.href), { push: true });
  });
  // images: fitted to the screen on a checkerboard; Fit, a double tap or a double click shows it at its own size; two fingers zoom
  function showImage(f) {
    const box = make('div', `v-img fit${f.kind === 'svg' ? ' svg' : ''}`);
    const img = new Image();
    img.alt = f.name;
    img.decoding = 'async';
    img.src = rawUrl(f.path, `&v=${f.mtime}`);
    let scale = 1;
    const natural = () => img.naturalWidth || box.clientWidth;
    const apply = () => {
      box.classList.toggle('fit', viewer.fit);
      img.style.width = viewer.fit ? '' : `${Math.round(natural() * scale)}px`;
      img.style.height = viewer.fit ? '' : 'auto';
      $viewerFit.textContent = viewer.fit ? 'Fit' : `${Math.round(scale * 100)}%`;
      $viewerFit.setAttribute('aria-pressed', String(!viewer.fit));
    };
    const zoomAt = (next, x, y) => { // keep the point under (x, y) where it is
      const r = box.getBoundingClientRect(), before = img.getBoundingClientRect();
      const fx = (x - before.left) / (before.width || 1), fy = (y - before.top) / (before.height || 1);
      if (viewer.fit) { scale = before.width / natural(); viewer.fit = false; }
      scale = Math.min(16, Math.max(0.05, next ?? scale));
      apply();
      const after = img.getBoundingClientRect();
      box.scrollLeft += after.left + fx * after.width - x;
      box.scrollTop += after.top + fy * after.height - y;
      void r;
    };
    const toggle = (x, y) => { if (viewer.fit) zoomAt(1, x, y); else { viewer.fit = true; apply(); } };
    viewer.toggleFit = () => { const r = box.getBoundingClientRect(); toggle(r.left + r.width / 2, r.top + r.height / 2); };
    img.addEventListener('load', () => {
      document.getElementById('viewer-where').textContent = `‎${img.naturalWidth ? `${img.naturalWidth} × ${img.naturalHeight} · ` : ''}${formatBytes(f.size)} · ${tilde(f.dir, f.home)}/‎`;
    });
    img.addEventListener('error', () => viewerStatus(f.ext === 'heic' || f.ext === 'heif' ? 'This browser cannot show HEIC images (Safari can). Open it in a new tab to download it.' : 'Could not show this image.', true));
    box.addEventListener('dblclick', (event) => { event.preventDefault(); toggle(event.clientX, event.clientY); });
    let lastTap = 0, pinch = null;
    box.addEventListener('touchstart', (event) => {
      if (event.touches.length === 2) {
        event.preventDefault();
        const [a, b] = event.touches;
        pinch = { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), start: viewer.fit ? img.getBoundingClientRect().width / natural() : scale };
      }
    }, { passive: false });
    box.addEventListener('touchmove', (event) => {
      if (!pinch || event.touches.length !== 2) return;
      event.preventDefault();
      const [a, b] = event.touches;
      zoomAt(pinch.start * Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) / (pinch.d || 1), (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
    }, { passive: false });
    box.addEventListener('touchend', (event) => {
      if (pinch) { if (event.touches.length < 2) pinch = null; lastTap = 0; return; }
      if (event.changedTouches.length !== 1 || event.touches.length) return;
      const t = event.changedTouches[0], now = Date.now();
      if (now - lastTap < 320) { event.preventDefault(); toggle(t.clientX, t.clientY); lastTap = 0; } else lastTap = now;
    });
    box.append(img);
    $viewerBody.replaceChildren(box);
  }
  $viewerFit.addEventListener('click', () => viewer.toggleFit?.());
  function showPdf(f) {
    const frame = make('iframe', 'v-frame pdf');
    frame.title = f.name;
    frame.src = rawUrl(f.path, `&v=${f.mtime}`);
    $viewerBody.replaceChildren(frame);
    if (coarse) {
      const open = make('a', null, 'Open it in a new tab');
      open.href = rawUrl(f.path);
      open.target = '_blank';
      open.rel = 'noopener';
      viewerStatus('');
      $viewerStatus.append('A phone may show only the first page here. ', open, ' for all of them.');
      $viewerStatus.hidden = false;
    }
  }
  function showMedia(f) {
    const box = make('div', 'v-media');
    const media = make(f.kind === 'video' ? 'video' : 'audio');
    media.controls = true;
    media.preload = 'metadata';
    media.setAttribute('playsinline', '');
    media.src = rawUrl(f.path, `&v=${f.mtime}`);
    media.addEventListener('error', () => viewerStatus(`This browser cannot play this file. Tap ${saveWord(f)} below to keep it.`, true));
    if (coarse) { // on a phone the way out of the browser is asked for most: a button under the player that says where it goes
      const stage = make('div', 'v-stage'); // the player fills this, the button keeps its own row below it
      stage.append(media);
      const save = make('button', 'v-save', saveWord(f));
      save.type = 'button';
      save.addEventListener('click', saveViewed);
      box.classList.add('with-save');
      box.append(stage, save);
    } else box.append(media);
    $viewerBody.replaceChildren(box);
  }
  function showInfo(f) {
    const card = make('div', 'v-info');
    card.append(make('b', null, f.name), `${formatBytes(f.size)} · not a kind of file this viewer shows.`, make('br'));
    const get = make('a', null, 'Download');
    get.href = rawUrl(f.path, '&download=1');
    get.setAttribute('download', f.name);
    card.append(get);
    $viewerBody.replaceChildren(card);
  }
  // CSV / TSV: a table, its header and row numbers kept in view
  function parseCsv(text, delim) {
    const rows = [];
    let row = [], field = '', quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += c;
      } else if (c === '"' && field === '') quoted = true;
      else if (c === delim) { row.push(field); field = ''; } else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
        if (rows.length > 5000) break;
      } else field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }
  function showCsv(text, f) {
    const first = text.slice(0, text.indexOf('\n') >>> 0);
    const delim = f.ext === 'tsv' ? '\t' : [',', ';', '\t'].reduce((best, d) => (first.split(d).length > first.split(best).length ? d : best), ',');
    const rows = parseCsv(text, delim);
    const table = make('table', 'v-table');
    const [head = [], ...body] = rows;
    const tr = make('tr');
    tr.append(make('th', 'rn', ''), ...head.map((h) => make('th', null, h)));
    table.append(make('thead'));
    table.tHead.append(tr);
    const tbody = make('tbody');
    body.slice(0, 5000).forEach((cells, i) => { const r = make('tr'); r.append(make('td', 'rn', String(i + 1)), ...cells.map((c) => { const td = make('td', null, c); if (c.length > 40) td.title = c; return td; })); tbody.append(r); });
    table.append(tbody);
    $viewerBody.replaceChildren(table);
    if (rows.length > 5000) viewerStatus('Showing the first 5,000 rows.');
  }
  $viewerSource.addEventListener('click', () => { viewer.source = !viewer.source; void renderViewer(); });
  $viewerWrap.addEventListener('click', () => {
    const box = $viewerBody.querySelector('.v-codewrap');
    viewer.wrap = !(box ? box.classList.contains('wrap') : viewer.wrap);
    store.set('viewWrap', viewer.wrap ? '1' : '0');
    $viewerWrap.setAttribute('aria-pressed', String(viewer.wrap));
    box?.classList.toggle('wrap', viewer.wrap);
  });
  document.getElementById('viewer-copy').addEventListener('click', async () => {
    if (!viewer.file) return;
    const ok = await copyText(viewer.file.path);
    viewerStatus(ok ? `Copied ${viewer.file.path}` : 'The browser did not allow copying.', !ok);
    if (ok) setTimeout(() => { if ($viewerStatus.textContent.startsWith('Copied')) viewerStatus(''); }, 2500);
  });
  document.getElementById('viewer-reload').addEventListener('click', () => { if (viewer.file) void openView(viewer.file.path + (viewer.line ? `:${viewer.line}` : ''), { back: { scroll: $viewerBody.scrollTop } }); });
  document.getElementById('viewer-back').addEventListener('click', () => {
    const prev = viewer.stack.pop();
    if (prev) void openView(prev.path, { back: prev });
  });
  document.getElementById('viewer-close').addEventListener('click', () => $viewer.close());
  $viewer.addEventListener('close', () => {
    viewer.gen++;
    viewer.file = null;
    viewer.stack = [];
    viewer.toggleFit = null;
    dropSaved();
    $viewerBody.replaceChildren(); // stops a video, drops a page
    branchPanel?.viewerClosed();
  });

  // ---- the Ask panel (branch.js): a side branch of the conversation answers questions about it
  const branchPanel = typeof window.tmuxBranch === 'function' ? window.tmuxBranch({
    dialog: $textDialog, output: $textOutput, coarse,
    session: () => ({ id: sessionId, instance: sessionInstance, readOnly }),
    main: () => (mode === 'chat' ? { agent: chatAgent, stamp: chat.file ? `${chat.file}:${chat.total}` : '' } : null),
    libs: { load: loadLibs, ready: libsReady, markdown, renderMermaid, applyFileLinks, openFileLink, copyText },
    // the file viewer: the panel moves in while it is open; over the terminal the session's agent is all that is known
    viewer: { dialog: $viewer, body: $viewerBody, file: () => (viewer.file ? { path: viewer.file.path, name: viewer.file.name } : null),
      agent: () => (claudeHere === true ? agentHere : null) },
  }) : null;

  void connect();
})();
