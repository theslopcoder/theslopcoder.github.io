// Goober64 emulation worker: owns the Wasm core, emulates one frame per credit from the
// page, sends finished frames to the page's presenter (present.js) and streams audio
// to the AudioWorklet.

let wasm = null;      // exports
let audioPort = null;
let loaded = false, paused = false;
let inputAt = 0;      // when the last un-presented input change arrived
let audioFill = 0;    // seconds buffered in the worklet
let lastSaveGen = 0, lastSaveCheck = 0;
let viMode = 1;           // 1 = fast (unfiltered) VI, 0 = full VI filter
let underruns = 0;
// ---------- debug statistics (sent to the page once a second) ----------
const PROF_FIELDS = ['cpu', 'rsp', 'rdp', 'vi', 'other', 'frames', 'cpuCycles', 'rspTasks', 'rspCycles',
  'rdpCmds', 'rdpTris', 'rdpRects', 'rdpPixels', 'rdpLoads', 'idleSkips', 'gameFrames'];
let st = null;
function newStats() {
  return { t0: performance.now(), emulated: 0, presented: 0, scanSkipped: 0, dropped: 0, resyncs: 0,
    emuMs: 0, emuMax: 0, presentMs: 0, uploadMs: 0, audioMs: 0, tickMs: 0, ticks: 0, lateMs: 0,
    audioMin: 1e9, audioMax: 0, frameTimes: [], held: 0, extra: 0, inputLag: 0, inputN: 0, displayHz: 0 };
}

const post = (m, t) => self.postMessage(m, t || []);

// ---------- GPU renderer (fast mode) ----------
import { HleRenderer } from './gl-renderer.js';
import { makeJitHost } from './jit-host.js';
const jitHost = makeJitHost();
let jitOn = true;          // CPU recompiler (?jit=0 turns it off)
let audioHle = true;       // audio HLE (?audio=lle turns it off)
let build = '';            // build id from the page (cache-busts the wasm URLs)
function setupJit() {
  if (!wasm || !wasm.g64_set_jit) return;
  try { wasm.g64_set_fast_mem(jitOn ? 1 : 0); wasm.g64_set_jit(jitOn ? 1 : 0); }
  catch (err) { post({ type: 'log', text: 'recompiler unavailable: ' + err }); jitOn = false; }
  // audio tasks through the built-in audio HLE instead of the RSP interpreter (?audio=lle turns it off)
  try { wasm.g64_set_audio_hle(audioHle ? 1 : 0); }
  catch (err) { post({ type: 'log', text: 'audio HLE unavailable: ' + err }); audioHle = false; }
}
function jitStats() {
  if (!wasm || !jitOn) return null;
  const a = new Float64Array(memBuf(), wasm.g64_jit_stats(), 9);
  return { blocks: a[0], native: a[2], exec: a[3], interp: a[7], compileMs: Math.round(a[6]), failures: jitHost.stats.failures };
}
let hle = null;          // HleRenderer when the GPU renderer is on
let hleOn = true;        // user setting (accurate software renderer when false)
let hleScale = 1;
let gpuFrame = false;    // the last VI present came from the GPU renderer
const hleImports = {
  g64_hle_flush: (c, nc, v, nv, t, nt) => { if (hle) hle.flush(memBuf(), c, nc, v, nv, t, nt); },
  g64_hle_present: (origin, fbw, w, h, siz) => {
    gpuFrame = !!(hle && hle.present(origin, fbw, w, h, siz));
    return gpuFrame ? 1 : 0;
  },
};
function setupHle() {
  if (hleOn && !hle) {
    try { hle = new HleRenderer(new OffscreenCanvas(320, 240), hleScale); }
    catch (err) { post({ type: 'log', text: 'GPU renderer unavailable: ' + err }); hleOn = false; }
  }
  if (wasm) wasm.g64_set_hle(hleOn && hle ? 1 : 0);
  if (hle && !hleOn) hle.reset();
}

// Threaded build when the page is cross-origin isolated (shared memory available),
// otherwise the single-threaded build.
let threaded = false, wasmModule = null, sharedMemory = null;
const memBuf = () => (threaded ? sharedMemory.buffer : wasm.memory.buffer);
let rdpWorkers = 1, asyncRdp = false;
const helpers = [];
async function loadWasm() {
  const now = () => performance.now();
  if (self.crossOriginIsolated) {
    try {
      wasmModule = await WebAssembly.compileStreaming(fetch(new URL('./goober64.wasm?v=' + build, import.meta.url)));
      sharedMemory = new WebAssembly.Memory({ initial: 2048, maximum: 8192, shared: true });
      const inst = await WebAssembly.instantiate(wasmModule, { env: { memory: sharedMemory, g64_now: now, ...hleImports, ...jitHost.imports } });
      wasm = inst.exports;
      threaded = true;
      jitHost.attach(wasm, sharedMemory);
      return;
    } catch (err) {
      post({ type: 'log', text: 'threaded build failed, using single-threaded: ' + err });
    }
  }
  const url = new URL('./goober64-st.wasm?v=' + build, import.meta.url);
  const IMPORTS = { env: { g64_now: now, ...hleImports, ...jitHost.imports } };
  let inst;
  try {
    inst = await WebAssembly.instantiateStreaming(fetch(url), IMPORTS);
  } catch {
    inst = await WebAssembly.instantiate(await (await fetch(url)).arrayBuffer(), IMPORTS);
  }
  wasm = inst.instance.exports;
  jitHost.attach(wasm, wasm.memory);
}

// Start helper threads: `workers - 1` scanline workers plus one RDP thread.
async function startThreads(workers) {
  if (!threaded || helpers.length) return;
  const tlsSize = wasm.__tls_size.value, tlsAlign = wasm.__tls_align.value;
  const spawn = (entry, id) => new Promise((resolve) => {
    const p = wasm.g64_thread_prepare(tlsSize, tlsAlign);
    const words = new Uint32Array(sharedMemory.buffer, p, 2);
    const w = new Worker(new URL('./thread.js', import.meta.url));
    w.onmessage = () => resolve();
    w.postMessage({ module: wasmModule, memory: sharedMemory, entry, id, stackTop: words[0], tls: words[1] });
    helpers.push(w);
  });
  const jobs = [spawn('rdp', 0)];
  for (let i = 1; i < workers; i++) jobs.push(spawn('pool', i));
  await Promise.all(jobs);
  // wait until every thread is inside its loop
  for (let t = 0; t < 400 && (wasm.g64_pool_available() < workers || !wasm.g64_rdp_thread_ready()); t++) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

function autoWorkers() {
  // Leave room for the emulation thread and the browser; angrylion splits by scanline.
  const n = navigator.hardwareConcurrency || 2;
  return Math.max(1, Math.min(4, n - 3));
}

// ---------- audio ----------
function pumpAudio() {
  const n = wasm.g64_audio_len();
  if (n && audioPort) {
    const src = new Int16Array(memBuf(), wasm.g64_audio_ptr(), n);
    const copy = new Int16Array(src); // copy out of Wasm memory
    audioPort.postMessage({ samples: copy.buffer, rate: wasm.g64_audio_freq() }, [copy.buffer]);
  }
  wasm.g64_audio_clear();
}

// ---------- saves ----------
function checkSave(now) {
  if (now - lastSaveCheck < 1000) return;
  lastSaveCheck = now;
  const gen = wasm.g64_save_generation();
  if (gen !== lastSaveGen) {
    lastSaveGen = gen;
    const n = wasm.g64_save_export();
    const blob = new Uint8Array(memBuf(), wasm.g64_save_ptr(), n).slice();
    post({ type: 'save', data: blob.buffer }, [blob.buffer]);
  }
}

// ---------- pacing ----------
// The page shows frames from a small queue in step with the display and hands back
// one credit per frame it takes; we emulate one frame per credit. Emulating here never
// delays drawing, so a slow frame is absorbed by the queue instead of a visible skip.
// Audio guard: if the sound buffer runs nearly dry, emulate one extra frame without
// sending its picture; if it piles up, drop one frame's worth of samples.
let credits = 0, pumping = false, emuEma = 0;
const kick = new MessageChannel();
kick.port1.onmessage = () => pump();
function schedule() {
  if (!pumping && loaded && !paused && credits > 0) { pumping = true; kick.port2.postMessage(0); }
}
function emulateOne(send) {
  const a = performance.now();
  const inT = inputAt ? performance.timeOrigin + inputAt : 0;
  inputAt = 0;
  wasm.g64_run_frame_ex(send ? 1 : 0);
  const d = performance.now() - a;
  emuEma = emuEma ? emuEma * 0.95 + d * 0.05 : d;
  st.emuMs += d; st.emuMax = Math.max(st.emuMax, d); st.emulated++;
  if (st.frameTimes.length < 600) st.frameTimes.push(+d.toFixed(2));
  const pa = performance.now();
  if (audioFill > 0.25) { wasm.g64_audio_clear(); st.held++; } else pumpAudio();
  st.audioMs += performance.now() - pa;
  if (send) sendFrame(inT); else st.scanSkipped++;
}
function pump() {
  pumping = false;
  if (!loaded || paused || credits <= 0) return;
  const t0 = performance.now();
  credits--;
  // Only when there is time to spare: if emulation is already too slow, an extra frame
  // would just make it slower.
  if (audioPort && audioFill < 0.015 && st.emulated > 30 && emuEma < 9) { st.extra++; emulateOne(false); }
  emulateOne(true);
  checkSave(t0);
  st.audioMin = Math.min(st.audioMin, audioFill); st.audioMax = Math.max(st.audioMax, audioFill);
  st.tickMs += performance.now() - t0; st.ticks++;
  if (t0 - st.t0 >= 1000) sendStats(t0);
  schedule();
}

// ---------- frames to the page ----------
const pool = [];
function sendFrame(inT) {
  const bitmap = hle && hleOn && gpuFrame ? hle.snapshot() : null;
  if (bitmap) {
    const ft = (wasm.g64_frame_time_us() || 16683) / 1000;
    post({ type: 'frame', w: bitmap.width, h: bitmap.height, bitmap, ft, inT }, [bitmap]);
    st.presented++;
    return;
  }
  const w = wasm.g64_video_width(), h = wasm.g64_video_height();
  const ft = (wasm.g64_frame_time_us() || 16683) / 1000;
  // Video off (e.g. while booting): still send a frame so the page keeps its rhythm
  // and returns a credit; it just shows black.
  if (!w || !h) { post({ type: 'frame', w: 0, h: 0, buf: null, ft, inT }); st.presented++; return; }
  const bytes = w * h * 4;
  let buf = pool.pop();
  if (!buf || buf.byteLength < bytes) buf = new ArrayBuffer(Math.max(bytes, 640 * 480 * 4));
  new Uint8Array(buf, 0, bytes).set(new Uint8Array(memBuf(), wasm.g64_video_ptr(), bytes));
  post({ type: 'frame', w, h, buf, ft, inT }, [buf]);
  st.presented++;
}

function sendStats(now) {
  const secs = (now - st.t0) / 1000;
  const p = new Float64Array(memBuf(), wasm.g64_prof_ptr(), PROF_FIELDS.length);
  const prof = {};
  PROF_FIELDS.forEach((k, i) => { prof[k] = p[i]; });
  wasm.g64_prof_reset();
  const ft = (wasm.g64_frame_time_us() || 16683) / 1000;
  const n = Math.max(st.emulated, 1);
  const stats = {
    secs, vps: st.emulated / secs, fps: st.presented / secs, targetFps: 1000 / ft,
    emuAvg: st.emuMs / n, emuMax: st.emuMax, budget: ft,
    load: st.emuMs / n / ft * 100,
    audioPumpAvg: st.audioMs / n, tickAvg: st.tickMs / Math.max(st.ticks, 1),
    scanSkipped: st.scanSkipped, held: st.held, extra: st.extra,
    audioFill: audioFill * 1000, audioMin: st.audioMin * 1000, audioMax: st.audioMax * 1000, underruns,
    audioRate: wasm.g64_audio_freq(),
    video: `${wasm.g64_video_width()}x${wasm.g64_video_height()}`, viMode,
    threaded, rdpWorkers: threaded ? wasm.g64_rdp_workers_active() : 1, asyncRdp,
    renderer: hle && hleOn ? `gpu x${hleScale}` : 'accurate', gl: hle ? hle.takeStats() : null,
    jit: jitStats(), audioHle, prof, frameTimes: st.frameTimes,
  };
  post({ type: 'stats', stats });
  post({ type: 'status', text: `emulation ${stats.load.toFixed(0)}% of frame budget · audio ${stats.audioFill.toFixed(0)} ms`, emu: true });
  st = newStats();
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    switch (m.type) {
      case 'init':
        self.G64_TRACE = !!m.trace;
        self.G64_TRACE2 = m.trace2 ? performance.now() + m.trace2 * 1000 : 0;
        hleOn = m.renderer !== 'accurate';
        hleScale = Math.max(1, Math.min(4, Number(m.scale) || 1));
        jitOn = m.jit !== false;
        audioHle = m.audioHle !== false;
        build = m.build || '';
        await loadWasm();
        setupHle();
        if (threaded) {
          rdpWorkers = m.threads > 0 ? m.threads : autoWorkers();
          await startThreads(rdpWorkers);
          asyncRdp = !!wasm.g64_set_threading(rdpWorkers, 1);
        }
        post({ type: 'threads', threaded, workers: threaded ? rdpWorkers : 1, asyncRdp, cores: navigator.hardwareConcurrency });
        post({ type: 'status', text: 'Ready: open a ROM' });
        break;
      case 'audioPort':
        audioPort = m.port;
        audioPort.onmessage = (ev) => { audioFill = ev.data.fill; underruns = ev.data.underruns; };
        break;
      case 'credit':
        credits += m.n;
        schedule();
        break;
      case 'recycle':
        if (pool.length < 6) pool.push(m.buf);
        break;
      case 'rom': {
        while (!wasm) await new Promise((r) => setTimeout(r, 20));
        const bytes = new Uint8Array(m.rom);
        const ptr = wasm.g64_alloc(bytes.length);
        new Uint8Array(memBuf(), ptr, bytes.length).set(bytes);
        if (!wasm.g64_load_rom(ptr, bytes.length, 1, m.rtc)) {
          post({ type: 'error', text: `${m.name} is not an N64 ROM` });
          return;
        }
        if (m.save) {
          const s = new Uint8Array(m.save);
          const sp = wasm.g64_alloc(s.length);
          new Uint8Array(memBuf(), sp, s.length).set(s);
          wasm.g64_save_import(sp, s.length);
        }
        lastSaveGen = wasm.g64_save_generation();
        wasm.g64_set_vi_mode(viMode);
        setupHle();
        setupJit();
        wasm.g64_prof_reset();
        loaded = true;
        credits = 0; st = newStats();
        post({ type: 'status', text: `Running ${m.name}` });
        post({ type: 'started' });
        break;
      }
      case 'input':
        if (loaded) { wasm.g64_set_input(m.port, m.buttons, m.x, m.y); if (!inputAt) inputAt = performance.now(); }
        break;
      case 'pause':
        paused = m.paused;
        schedule();
        break;
      case 'renderer':
        hleOn = m.mode !== 'accurate';
        setupHle();
        break;
      case 'scale':
        hleScale = Math.max(1, Math.min(4, Number(m.scale) || 1));
        if (hle) hle.setScale(hleScale);
        break;
      case 'vimode':
        viMode = m.mode;
        if (loaded) wasm.g64_set_vi_mode(m.mode);
        break;
    }
  } catch (err) {
    post({ type: 'error', text: String(err && err.message || err) });
  }
};
