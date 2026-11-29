// The microphone, as Soniox takes it: 16 kHz mono 16-bit PCM (pcm_s16le), posted in 100 ms chunks with their loudness (0..1)
// for the page's level meter. The input runs at the device's rate (44.1 or 48 kHz); each output sample is the mean of the
// input samples it covers, which is filter enough for speech.
class Pcm16k extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;
    this.acc = 0;
    this.cnt = 0;
    this.buf = new Int16Array(1600);
    this.n = 0;
    this.peak = 0;
    this.port.onmessage = (e) => { if (e.data === 'flush') this.flush(); };
  }
  flush() {
    if (!this.n) return;
    const out = this.buf.slice(0, this.n);
    this.port.postMessage({ pcm: out.buffer, level: this.peak }, [out.buffer]);
    this.n = 0;
    this.peak = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.cnt++;
      this.pos += 1;
      if (this.pos < this.ratio) continue;
      this.pos -= this.ratio;
      const v = Math.max(-1, Math.min(1, this.acc / this.cnt));
      this.acc = 0;
      this.cnt = 0;
      this.peak = Math.max(this.peak, Math.abs(v));
      this.buf[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      if (this.n === this.buf.length) this.flush();
    }
    return true;
  }
}
registerProcessor('pcm16k', Pcm16k);
