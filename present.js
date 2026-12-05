// Goober64 presenter: runs on the page's main thread, separate from emulation.
//
// The emulation worker sends finished frames; they wait in a small queue and are shown
// one per game frame, in step with the display's refresh. Because drawing no longer
// waits for emulation, a frame that takes longer than its budget to emulate is absorbed
// by the queue instead of causing a skipped or late frame.
//
// Pacing: if the display refresh is a whole multiple of the game rate (60/120/240 Hz,
// within 1.5%) one frame is shown every N refreshes, perfectly even; the audio
// resampler absorbs the tiny rate difference. Otherwise (75/144/165 Hz) frames are
// shown when due by the game clock. The worker is given one "credit" per frame taken
// from the queue, so it emulates exactly as fast as frames are shown.

const VS = `#version 300 es
in vec2 p; out vec2 uv; uniform vec4 rect;
void main(){ uv = vec2(p.x*0.5+0.5, 0.5-p.y*0.5); gl_Position = vec4(rect.xy + p*rect.zw, 0.0, 1.0); }`;
const FS = `#version 300 es
precision highp float; in vec2 uv; out vec4 o; uniform sampler2D t; uniform vec2 size; uniform float smoothOn;
void main(){
  // "Sharp bilinear": nearest within each source texel, linear only across the
  // texel edge, so the N64 image stays crisp without shimmer at non-integer scales.
  vec2 px = uv * size;
  vec2 w = max(fwidth(px), vec2(1e-5));
  vec2 c = floor(px - 0.5) + 0.5 + smoothstep(vec2(0.5) - w * 0.5, vec2(0.5) + w * 0.5, fract(px - 0.5));
  o = vec4(smoothOn > 0.5 ? texture(t, uv).rgb : texture(t, c / size).rgb, 1.0);
}`;

export const QUEUE_TARGET = 2; // frames in flight (queued + being emulated)

export function createPresenter(canvas, { onCredit, onRecycle }) {
  const gl = canvas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, preserveDrawingBuffer: false,
    powerPreference: 'low-power', desynchronized: true,
  });
  if (!gl) throw new Error('WebGL2 is not available');
  const sh = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'p');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const uRect = gl.getUniformLocation(prog, 'rect');
  const uSize = gl.getUniformLocation(prog, 'size');
  const uSmooth = gl.getUniformLocation(prog, 'smoothOn');
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = {
    renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
  };

  let texW = 0, texH = 0, hasImage = false;
  let smooth = true;
  let running = false;
  const queue = [];
  let ft = 16.715;               // game frame time (ms), from the worker
  let lastT = 0, period = 0, acc = 0, refreshAcc = 0, lockN = 0;
  let st = newStats();
  function newStats() {
    return { shown: 0, repeats: 0, drops: 0, queueSum: 0, refreshes: 0, uploadMs: 0, drawMs: 0,
      lagSum: 0, lagN: 0, displayHz: 0, pacing: '' };
  }

  function upload(f) {
    const t = performance.now();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    const px = new Uint8Array(f.buf, 0, f.w * f.h * 4);
    if (f.w !== texW || f.h !== texH) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, f.w, f.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
      texW = f.w; texH = f.h;
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, f.w, f.h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    }
    hasImage = true;
    st.uploadMs += performance.now() - t;
  }

  function uploadBitmap(f) {
    const t = performance.now();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, f.bitmap);
    texW = f.bitmap.width; texH = f.bitmap.height;
    f.bitmap.close();
    hasImage = true;
    st.uploadMs += performance.now() - t;
  }

  function draw() {
    const t = performance.now();
    const r = canvas.getBoundingClientRect();
    const vw = Math.max(1, Math.round(r.width * devicePixelRatio));
    const vh = Math.max(1, Math.round(r.height * devicePixelRatio));
    if (canvas.width !== vw || canvas.height !== vh) { canvas.width = vw; canvas.height = vh; }
    gl.viewport(0, 0, vw, vh);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (hasImage) {
      const aspect = 4 / 3; // N64 output is always shown 4:3, letterboxed
      let sw = vw, shh = vw / aspect;
      if (shh > vh) { shh = vh; sw = vh * aspect; }
      gl.useProgram(prog);
      gl.uniform4f(uRect, 0, 0, sw / vw, shh / vh);
      gl.uniform2f(uSize, texW, texH);
      gl.uniform1f(uSmooth, smooth ? 1 : 0);
      gl.bindVertexArray(vao);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    st.drawMs += performance.now() - t;
  }

  // Refresh period estimate that ignores missed refreshes.
  function trackRefresh(t) {
    if (!lastT) { lastT = t; return 1; }
    const dt = t - lastT; lastT = t;
    if (dt <= 2 || dt > 100) return 1;
    if (!period) { period = dt; return 1; }
    const k = Math.max(1, Math.round(dt / period));
    if (Math.abs(dt - k * period) < period * 0.3) period = period * 0.97 + (dt / k) * 0.03;
    else if (dt < period) period = period * 0.9 + dt * 0.1;
    return k;
  }

  function show(f) {
    if (f.bitmap) uploadBitmap(f); else if (f.buf) upload(f); else hasImage = false;
    st.shown++;
    if (f.inT) { st.lagSum += performance.timeOrigin + performance.now() - f.inT; st.lagN++; }
    recycle(f);
  }
  const recycle = (f) => { if (f.buf) onRecycle(f.buf); else if (f.bitmap) f.bitmap.close(); };

  function frame(t) {
    requestAnimationFrame(frame);
    const refreshes = trackRefresh(t);
    st.refreshes++;
    st.queueSum += queue.length;
    if (!running) { if (hasImage) draw(); return; }
    const n = period ? Math.round(ft / period) : 0;
    const locked = n >= 1 && Math.abs(n * period - ft) / ft < 0.015;
    if ((locked ? n : 0) !== lockN) { lockN = locked ? n : 0; refreshAcc = 0; acc = 0; }
    st.displayHz = period ? 1000 / period : 0;
    st.pacing = lockN ? `vsync-lock 1:${lockN}` : 'clock';
    let due;
    if (lockN) {
      refreshAcc += refreshes;
      due = Math.floor(refreshAcc / lockN);
      refreshAcc -= due * lockN;
    } else {
      acc += refreshes * (period || ft);
      due = Math.floor(acc / ft);
      acc -= due * ft;
    }
    if (due > 3) { due = 1; acc = 0; refreshAcc = 0; } // after a long stall: don't fast-forward
    let shownNow = false, credits = 0;
    for (let i = 0; i < due; i++) {
      // Emulation fell behind: keep showing the old image. No credit is given, so the
      // game clock slips by a frame instead of skipping one later.
      if (!queue.length) { st.repeats++; continue; }
      const f = queue.shift();
      credits++;
      if (i < due - 1) { st.drops++; recycle(f); continue; }
      show(f);
      shownNow = true;
    }
    // Keep latency bounded: if frames pile up (e.g. after a hitch), drop the oldest.
    while (queue.length > QUEUE_TARGET) { st.drops++; recycle(queue.shift()); credits++; }
    if (credits) onCredit(credits);
    if (shownNow) draw();
  }
  requestAnimationFrame(frame);

  return {
    gpu,
    push(f) { if (f.ft) ft = f.ft; queue.push(f); },
    start() { running = true; acc = 0; refreshAcc = 0; },
    stop() { running = false; while (queue.length) recycle(queue.shift()); },
    setSmooth(on) { smooth = on; draw(); },
    redraw: draw,
    takeStats() {
      const s = st, r = Math.max(s.refreshes, 1), n = Math.max(s.shown, 1);
      st = newStats();
      return { shown: s.shown, repeats: s.repeats, drops: s.drops, queueAvg: s.queueSum / r,
        uploadAvg: s.uploadMs / n, drawAvg: s.drawMs / r, displayHz: s.displayHz, pacing: s.pacing,
        inputToShown: s.lagN ? s.lagSum / s.lagN : null };
    },
  };
}
