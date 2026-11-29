// Voice input: speech to text through Soniox, straight from this browser. The page asks this site for a key good for one
// stream (/api/voice/key: the home account's API, so every account's page uses the same), opens Soniox's real-time WebSocket
// with it, sends the microphone as 16 kHz PCM (voice-worklet.js) and hears back text: final words, and the words still being
// decided. Chinese and English, also mixed in one sentence.
//
//   const s = TmuxVoice.start({ onText(final, partial), onState(state, detail), onLevel(0..1) })   (call it in the tap handler:
//   iOS lets audio start only there)   states: 'starting' | 'listening' | 'finishing' | 'done' | 'error' (detail = message)
//   await s.stop() -> the text;   s.cancel() drops everything.
(() => {
  const VERSION = '20261130-voice3';
  const CONTEXT = {
    general: [{ key: 'domain', value: 'Software development' }, { key: 'topic', value: 'Instructions to a coding agent (Claude Code, Gemini) in a terminal' }],
    terms: ['Claude', 'Claude Code', 'agy', 'Gemini', 'tmux', 'README', 'commit', 'push', 'GitHub', 'git', 'deploy', 'npm', 'node', 'Python', 'API',
      'Cloudflare', 'Playwright', 'JSON', 'CSS', 'HTML', 'JavaScript', 'TypeScript', 'bug', 'PR', 'Soniox'],
  };
  const supported = () => !!(navigator.mediaDevices?.getUserMedia && window.AudioWorkletNode && window.WebSocket && (window.AudioContext || window.webkitAudioContext));
  const MIC_ERRORS = {
    NotAllowedError: 'The microphone is not allowed for this site. Allow it in the browser’s settings for this site, then try again.',
    NotFoundError: 'No microphone was found.',
    NotReadableError: 'The microphone is busy (another app is using it).',
    SecurityError: 'The microphone is not allowed here.',
  };

  function start({ onText = () => {}, onState = () => {}, onLevel = () => {} } = {}) {
    let state = 'starting';
    let final = '';
    let partial = '';
    let ws = null, ctx = null, stream = null, node = null, src = null, timer = null;
    const queue = []; // audio before the socket is open
    // How the start went, for the service's log (api/client-note): the phone's mic takes a moment to deliver sound, and what it
    // does in that moment cannot be watched from here. Levels are the loudest sample of each 100 ms, for the first 1.5 s.
    const t0 = performance.now();
    const diag = { levels: [] };
    const ms = () => Math.round(performance.now() - t0);
    let live = false, open = false, liveWait = null;
    const listen = () => { // the socket is open and the mic delivers sound (not the zeros of a mic still starting): now say so
      if (state !== 'starting' || !open || !live) return;
      clearTimeout(liveWait);
      diag.listening = ms();
      set('listening');
    };
    const report = () => {
      if (diag.sent) return;
      diag.sent = true;
      diag.heard = text().slice(0, 24); // what the start came out as (this server's own log)
      try {
        void fetch('/api/client-note', { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ what: 'voice start', detail: JSON.stringify(diag).slice(0, 400) }) }).catch(() => {});
      } catch { /* never mind */ }
    };
    let finishedResolve;
    const finished = new Promise((resolve) => { finishedResolve = resolve; });
    const set = (s, detail) => { if (state === 'done' || state === 'error') return; state = s; onState(s, detail); };
    const text = () => `${final}${partial}`.replace(/^\s+/, '');
    const release = () => {
      clearTimeout(timer);
      clearTimeout(liveWait);
      try { node?.port.close(); node?.disconnect(); src?.disconnect(); } catch { /* gone */ }
      for (const t of stream?.getTracks() || []) t.stop();
      if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {});
      node = src = stream = null;
    };
    const fail = (message) => {
      release();
      try { ws?.close(); } catch { /* closed */ }
      set('error', message);
      finishedResolve();
    };

    // the AudioContext first, while the tap still counts (iOS starts audio only then)
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC();
      void ctx.resume?.();
    } catch { queueMicrotask(() => fail('This browser cannot record audio here.')); return { stop: async () => '', cancel() {} }; }
    onState('starting');

    void (async () => {
      let key;
      try {
        const [mic, res] = await Promise.all([
          // The raw microphone: the phone's voice processing (echo cancelling, noise suppression, automatic gain) needs a second or
          // so of room noise to settle, and speech in that second came out mangled (Soniox then guessed English); Soniox copes
          // with room noise by itself.
          navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } }),
          fetch('/api/voice/key', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: '{}' }),
        ]);
        stream = mic;
        diag.mic = ms();
        try {
          const st = mic.getAudioTracks()[0]?.getSettings?.() || {};
          diag.track = { rate: st.sampleRate, ec: st.echoCancellation, ns: st.noiseSuppression, agc: st.autoGainControl };
        } catch { /* not told */ }
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw Object.assign(new Error(body.error || `Voice input is unavailable (HTTP ${res.status}).`), { name: 'KeyError' });
        key = body;
      } catch (error) {
        fail(MIC_ERRORS[error.name] || error.message || 'Could not start voice input.');
        return;
      }
      if (state !== 'starting') { release(); return; } // cancelled meanwhile
      // A new AudioContext now that the mic is on. The one made at the tap runs at the rate the phone played at; starting the mic
      // can move the phone to another rate (a Bluetooth headset: 16 or 24 kHz), and a context left at the old one turned speech
      // into noise that Soniox heard as English. While the page records, iOS lets a context start without a tap; if this one does
      // not run, the first one stays.
      diag.tapRate = ctx.sampleRate;
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        const fresh = new AC();
        await Promise.race([fresh.resume?.(), new Promise((resolve) => setTimeout(resolve, 800))]);
        if (fresh.state === 'running') { ctx.close().catch(() => {}); ctx = fresh; diag.ctx = 'fresh'; } else { fresh.close().catch(() => {}); diag.ctx = `tap (fresh ${fresh.state})`; }
      } catch (error) { diag.ctx = `tap (${error.name})`; }
      if (state !== 'starting') { release(); return; }
      try {
        await ctx.audioWorklet.addModule(`voice-worklet.js?v=${VERSION}`);
        src = ctx.createMediaStreamSource(stream);
        node = new AudioWorkletNode(ctx, 'pcm16k');
        diag.ctxRate = ctx.sampleRate;
        node.port.onmessage = ({ data }) => {
          onLevel(data.level);
          if (diag.levels.length < 15) diag.levels.push(+data.level.toFixed(4));
          if (!live && data.level > 1e-5) { live = true; diag.live = ms(); listen(); }
          if (ws?.readyState === 1) ws.send(data.pcm); else if (queue.length < 100) queue.push(data.pcm);
        };
        src.connect(node);
        // a node that is not pulled stops in some browsers: through a silent gain to the output
        const mute = ctx.createGain();
        mute.gain.value = 0;
        node.connect(mute).connect(ctx.destination);
      } catch (error) { fail(`Could not read the microphone (${error.message}).`); return; }
      ws = new WebSocket(key.socket, ['soniox-api-key', key.key]);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        ws.send(JSON.stringify({ model: key.model, audio_format: 'pcm_s16le', sample_rate: 16000, num_channels: 1, language_hints: ['zh', 'en'], context: CONTEXT }));
        for (const chunk of queue.splice(0)) ws.send(chunk);
        open = true;
        diag.open = ms();
        listen();
        if (state === 'starting') liveWait = setTimeout(() => { live = true; diag.silent = true; listen(); }, 1500); // a mic that sends only zeros: say so anyway
        setTimeout(report, 2500);
        timer = setTimeout(() => { void api.stop(); }, (key.maxSeconds || 600) * 1000 - 5000);
      };
      ws.onmessage = (event) => {
        let m;
        try { m = JSON.parse(event.data); } catch { return; }
        if (m.error_code) { fail(`Soniox: ${m.error_message || m.error_type || m.error_code}`); return; }
        partial = '';
        for (const t of m.tokens || []) {
          if (t.text === '<end>' || t.text === '<fin>') continue;
          if (t.is_final) final += t.text; else partial += t.text;
        }
        onText(final.replace(/^\s+/, ''), partial);
        if (m.finished) { set('done'); finishedResolve(); try { ws.close(); } catch { /* closed */ } }
      };
      ws.onerror = () => { if (state === 'starting' || state === 'listening') fail('Lost the connection to Soniox.'); };
      ws.onclose = () => { if (state === 'listening' || state === 'starting') fail('Soniox closed the connection.'); else { set('done'); finishedResolve(); } };
    })();

    const api = {
      get state() { return state; },
      async stop() {
        if (state === 'done' || state === 'error') return text();
        if (state === 'starting' && !open) { api.cancel(); return text(); }
        set('finishing');
        report();
        try { node?.port.postMessage('flush'); } catch { /* gone */ }
        await new Promise((resolve) => setTimeout(resolve, 60)); // the last chunk on its way
        release();
        try { if (ws?.readyState === 1) ws.send(''); } catch { /* closed */ } // an empty frame: the end of the audio
        await Promise.race([finished, new Promise((resolve) => setTimeout(resolve, 8000))]);
        try { ws?.close(); } catch { /* closed */ }
        set('done');
        return text();
      },
      cancel() {
        release();
        try { ws?.close(); } catch { /* closed */ }
        set('done');
        finishedResolve();
      },
    };
    return api;
  }
  window.TmuxVoice = { start, supported };
})();
