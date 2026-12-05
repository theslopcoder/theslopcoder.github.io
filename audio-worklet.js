// Goober64 audio output: a ring buffer fed by the emulation worker, resampled from
// the game's rate to the device rate. The resampling ratio is nudged by up to
// ±0.5% to keep the buffer near its target, so audio neither underruns nor drifts
// (RetroArch-style dynamic rate control).
class G64Audio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 1 << 15; // stereo frames
    this.l = new Float32Array(this.cap);
    this.r = new Float32Array(this.cap);
    this.read = 0; // fractional read position (frames)
    this.write = 0;
    this.srcRate = 32000;
    this.targetFrames = 0.08; // seconds of buffered audio we aim for (absorbs slow frames)
    this.underruns = 0;
    this.port.onmessage = (e) => {
      if (e.data.type === 'port') {
        this.feed = e.data.port;
        this.feed.onmessage = (m) => this.push(m.data);
      }
    };
  }
  fill() {
    return this.write - Math.floor(this.read);
  }
  push(msg) {
    if (msg.rate) this.srcRate = msg.rate;
    const s = new Int16Array(msg.samples);
    const n = s.length >> 1;
    // Drop the oldest audio rather than overflow.
    if (this.fill() + n >= this.cap) this.read = this.write + n - this.cap + 1;
    for (let i = 0; i < n; i++) {
      const w = (this.write + i) & (this.cap - 1);
      this.l[w] = s[2 * i] / 32768;
      this.r[w] = s[2 * i + 1] / 32768;
    }
    this.write += n;
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    const L = out[0], R = out[1] || out[0];
    const target = this.srcRate * this.targetFrames;
    const fill = this.fill();
    // Dynamic rate control: consume slightly faster when over target, slower when under.
    const adj = Math.max(-0.005, Math.min(0.005, ((fill - target) / target) * 0.005));
    const step = (this.srcRate / sampleRate) * (1 + adj);
    for (let i = 0; i < L.length; i++) {
      if (this.fill() < 2) {
        L[i] = R[i] = 0;
        if (i === 0) this.underruns++;
        continue;
      }
      const p = Math.floor(this.read);
      const f = this.read - p;
      const a = p & (this.cap - 1), b = (p + 1) & (this.cap - 1);
      L[i] = this.l[a] + (this.l[b] - this.l[a]) * f;
      R[i] = this.r[a] + (this.r[b] - this.r[a]) * f;
      this.read += step;
    }
    if (this.feed && (currentFrame & 0x1ff) < L.length) { // ~every 10 ms: pacing needs fresh fill levels
      this.feed.postMessage({ fill: this.fill() / this.srcRate, underruns: this.underruns });
    }
    return true;
  }
}
registerProcessor('g64-audio', G64Audio);
