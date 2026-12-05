// Goober64 main thread: UI, input polling, audio output, save storage and the video
// presenter (present.js). Emulation runs in worker.js and sends finished frames here.
import { createPresenter, QUEUE_TARGET } from './present.js';

const $ = (id) => document.getElementById(id);
const statusEl = $('status');
const canvas = $('screen');

if (!window.crossOriginIsolated) {
  statusEl.innerHTML = '<span class="warn">Not cross-origin isolated (COOP/COEP headers missing): running in compatibility mode.</span>';
}

// Build id: shown in the debug report, and appended to the worker URL so a new deploy isn't
// hidden behind a cached copy of the old one.
const BUILD = '2026-12-05.3';
const worker = new Worker(new URL('./worker.js?v=' + BUILD, import.meta.url), { type: 'module' });
const params = new URLSearchParams(location.search);
// ?threads=N forces N renderer workers (1 = no scanline split); default: automatic.
// Renderer and resolution: URL (?renderer=accurate, ?scale=2) > saved choice > default.
const saved = (k, d) => { try { return localStorage.getItem('g64-' + k) || d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem('g64-' + k, v); } catch { /* private mode */ } };
const renderer = params.get('renderer') || saved('renderer', 'gpu');
const scale = params.get('scale') || saved('scale', '1');
worker.postMessage({ type: 'init', threads: Number(params.get('threads') || 0), renderer, scale, trace: params.has('trace'), trace2: Number(params.get('trace2') || 0), jit: params.get('jit') !== '0', audioHle: params.get('audio') !== 'lle', build: BUILD });
const presenter = createPresenter(canvas, {
  onCredit: (n) => worker.postMessage({ type: 'credit', n }),
  onRecycle: (buf) => worker.postMessage({ type: 'recycle', buf }, [buf]),
});

// ---------- audio ----------
let audioCtx = null;
let audioNode = null;
async function ensureAudio() {
  if (audioCtx) return;
  audioCtx = new AudioContext({ latencyHint: 'interactive' });
  await audioCtx.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url));
  audioNode = new AudioWorkletNode(audioCtx, 'g64-audio', { outputChannelCount: [2] });
  audioNode.connect(audioCtx.destination);
  const ch = new MessageChannel();
  audioNode.port.postMessage({ type: 'port', port: ch.port1 }, [ch.port1]);
  worker.postMessage({ type: 'audioPort', port: ch.port2, sampleRate: audioCtx.sampleRate }, [ch.port2]);
}

// ---------- saves (IndexedDB) ----------
const dbp = new Promise((resolve, reject) => {
  const r = indexedDB.open('goober64', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('saves');
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
async function dbGet(key) {
  const db = await dbp;
  return new Promise((res) => {
    const q = db.transaction('saves').objectStore('saves').get(key);
    q.onsuccess = () => res(q.result || null);
    q.onerror = () => res(null);
  });
}
async function dbPut(key, value) {
  const db = await dbp;
  return new Promise((res) => {
    const t = db.transaction('saves', 'readwrite');
    t.objectStore('saves').put(value, key);
    t.oncomplete = () => res(true);
    t.onerror = () => res(false);
  });
}

let romKey = null;
let lastSave = null;
async function romId(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest).slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function loadRom(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  await ensureAudio();
  if (audioCtx.state !== 'running') audioCtx.resume();
  romKey = 'save:' + (await romId(bytes));
  const save = await dbGet(romKey);
  // Local wall-clock time for the cartridge RTC.
  const now = new Date();
  const rtc = Math.floor(now.getTime() / 1000) - now.getTimezoneOffset() * 60;
  worker.postMessage({ type: 'rom', rom: bytes.buffer, name: file.name, save, rtc }, [bytes.buffer]);
  $('drop').style.display = 'none';
  for (const id of ['pause', 'reset', 'exportsave']) $(id).disabled = false;
  lastRomFile = file;
  romName = file.name;
  statHistory = [];
  frameHist = [];
}
let lastRomFile = null;

$('romfile').addEventListener('change', (e) => e.target.files[0] && loadRom(e.target.files[0]));
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer.files[0];
  if (f) loadRom(f);
});
let paused = false;
$('pause').onclick = () => {
  paused = !paused;
  $('pause').textContent = paused ? 'Resume' : 'Pause';
  worker.postMessage({ type: 'pause', paused });
};
$('reset').onclick = () => lastRomFile && loadRom(lastRomFile);
$('vimode').onchange = (e) => worker.postMessage({ type: 'vimode', mode: Number(e.target.value) });
$('renderer').value = renderer;
$('scale').value = scale;
$('renderer').onchange = (e) => { save('renderer', e.target.value); worker.postMessage({ type: 'renderer', mode: e.target.value }); };
$('scale').onchange = (e) => { save('scale', e.target.value); worker.postMessage({ type: 'scale', scale: Number(e.target.value) }); };
$('fullscreen').onclick = () => $('stage').requestFullscreen?.();
$('exportsave').onclick = () => {
  if (!lastSave) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lastSave]));
  a.download = (lastRomFile?.name || 'game') + '.g64save';
  a.click();
};
$('importsave').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f || !romKey) return;
  const data = new Uint8Array(await f.arrayBuffer());
  await dbPut(romKey, data);
  if (lastRomFile) loadRom(lastRomFile);
});

// ---------- debug overlay ----------
const dbg = $('dbg');
let gpuInfo = presenter.gpu;
let threadInfo = {};
let statHistory = [];          // last 60 one-second stat blocks
let romName = '';
let frameHist = [];      // rolling emulation time per frame (ms) for the graph
$('debug').onclick = () => dbg.classList.toggle('on');
addEventListener('keydown', (e) => { if (e.code === 'F2') { dbg.classList.toggle('on'); e.preventDefault(); } });
$('smooth').onchange = (e) => presenter.setSmooth(e.target.value === '1');

function fmt(n, d = 2) { return Number.isFinite(n) ? n.toFixed(d) : '-'; }
function renderStats(s) {
  const p = s.prof, frames = Math.max(p.frames, 1);
  const secMs = { CPU: p.cpu, RSP: p.rsp, RDP: p.rdp, VI: p.vi };
  const totalMs = Object.values(secMs).reduce((a, b) => a + b, 0) || 1;
  let rows = '';
  for (const [k, v] of Object.entries(secMs)) {
    const per = v / frames, pct = v / totalMs * 100;
    rows += `<tr><td>${k}</td><td class=n>${fmt(per)} ms</td><td class=n>${fmt(pct, 0)}%</td><td><span class=bar style="width:${Math.round(pct * 1.6)}px"></span></td></tr>`;
  }
  const hot = Object.entries(secMs).sort((a, b) => b[1] - a[1])[0][0];
  const verdict = s.load < 85 ? 'keeping up' : s.load < 100 ? 'close to the limit' : 'too slow for full speed';
  $('dbgbody').innerHTML = `
    <h3>Overall</h3><table>
    <tr><td>Shown fps / emulated fps</td><td class=n>${fmt(s.fps, 1)} / ${fmt(s.vps, 1)}</td><td>target ${fmt(s.targetFps, 2)}</td></tr>
    <tr><td>Emulation per frame</td><td class=n>${fmt(s.emuAvg)} ms</td><td>max ${fmt(s.emuMax)} · budget ${fmt(s.budget)} ms</td></tr>
    <tr><td>Load</td><td class=n>${fmt(s.load, 0)}%</td><td>${verdict} · biggest cost: ${hot}</td></tr>
    <tr><td>Present (page thread)</td><td class=n>${fmt(s.presentAvg)} ms</td><td>upload ${fmt(s.uploadAvg)} ms · ${s.video}</td></tr>
    <tr><td>Frames repeated / dropped</td><td class=n>${s.repeats} / ${s.drops}</td><td>queue ${fmt(s.queueAvg, 1)} frames · ${s.repeats || s.drops ? 'a visible hitch each' : 'smooth'}</td></tr>
    <tr><td>Game's own frame rate</td><td class=n>${s.prof && s.prof.gameFrames != null ? fmt(s.prof.gameFrames / s.secs, 1) : '-'}</td><td>new pictures the game draws per second (many games aim for 30)</td></tr>
    <tr><td>Pacing / display</td><td class=n>${fmt(s.displayHz,1)} Hz</td><td>${s.pacing} · audio drop/extra ${s.held}/${s.extra}</td></tr>
    <tr><td>Input → on screen</td><td class=n>${s.inputToShown == null ? '-' : fmt(s.inputToShown,1) + ' ms'}</td><td>excludes the game's own buffering</td></tr>
    </table>
    <h3>Where emulation time goes</h3><table>${rows}</table>
    <h3>Work per frame</h3><table>
    <tr><td>CPU</td><td class=n>${fmt(p.cpuCycles / frames / 1e6, 2)} M cycles</td></tr>
    <tr><td>RSP</td><td class=n>${fmt(p.rspTasks / frames, 0)} bursts · ${fmt(p.rspCycles / frames / 1e3, 0)} k cycles</td></tr>
    <tr><td>RDP</td><td class=n>${fmt(p.rdpCmds / frames, 0)} cmds · ${fmt(p.rdpTris / frames, 0)} tris · ${fmt(p.rdpRects / frames, 0)} rects · ${fmt(p.rdpPixels / frames / 1e3, 0)} k px · ${fmt(p.rdpLoads / frames, 0)} tex loads</td></tr>
    </table>
    <h3>Audio</h3><table>
    <tr><td>Buffer</td><td class=n>${fmt(s.audioFill, 0)} ms</td><td>min ${fmt(s.audioMin, 0)} · max ${fmt(s.audioMax, 0)} · underruns ${s.underruns}</td></tr>
    <tr><td>Game rate</td><td class=n>${s.audioRate} Hz</td><td>pump ${fmt(s.audioPumpAvg, 3)} ms/frame</td></tr>
    </table>
    <h3>Renderer</h3><div>${s.renderer || 'accurate'}${s.gl ? ` · ${fmt(s.gl.glMs / s.secs, 2)} ms/s GL · ${fmt(s.gl.draws / Math.max(s.vps, 1), 0)} draws/frame · ${fmt(s.gl.tris / Math.max(s.vps, 1), 0)} tris/frame · ${s.gl.programsTotal} shaders (+${s.gl.programs}) · ${s.gl.textures} textures (+${s.gl.texUploads}) · ${s.gl.targets} framebuffers · ${s.gl.misses} CPU-drawn frames` : ''}</div>
    <h3>Threads</h3><div>${s.threaded ? `threaded build · RDP on its own thread: ${s.asyncRdp ? 'yes' : 'no'} · scanline workers: ${s.rdpWorkers}` : 'single-threaded build (page not cross-origin isolated)'}</div>
    <h3>CPU</h3><div>${s.jit ? `recompiler · ${s.jit.blocks} blocks · ${fmt(s.jit.native / Math.max(s.jit.native + s.jit.exec, 1) * 100, 0)}% native · ${s.jit.compileMs} ms compiling${s.jit.failures ? ` · ${s.jit.failures} failures` : ''}` : 'interpreter'}</div>
    <h3>System</h3><div>${gpuInfo.renderer || '?'} · ${navigator.hardwareConcurrency} logical cores · isolated ${crossOriginIsolated}</div>`;
  drawGraph(s);
}
function drawGraph(s) {
  const c = $('graph'), g = c.getContext('2d');
  const W = c.width, H = c.height, ft = frameHist, scale = H / (s.budget * 2);
  g.clearRect(0, 0, W, H);
  const bw = W / Math.max(ft.length, 1);
  ft.forEach((v, i) => {
    g.fillStyle = v > s.budget ? '#ff6b6b' : v > s.budget * 0.85 ? '#ffb86b' : '#5aa9ff';
    const h = Math.min(H, v * scale);
    g.fillRect(i * bw, H - h, Math.max(bw - 0.5, 0.5), h);
  });
  g.strokeStyle = '#e6e8eb'; g.setLineDash([4, 4]);
  g.beginPath(); g.moveTo(0, H - s.budget * scale); g.lineTo(W, H - s.budget * scale); g.stroke();
}
function report() {
  return JSON.stringify({ app: 'Goober64', build: BUILD, when: new Date().toISOString(), rom: romName, ua: navigator.userAgent,
    threads: navigator.hardwareConcurrency, memoryGB: navigator.deviceMemory, isolated: crossOriginIsolated,
    gpu: gpuInfo, threads: threadInfo, screen: [screen.width, screen.height, devicePixelRatio], statHistory }, null, 1);
}
$('copyreport').onclick = async () => {
  try { await navigator.clipboard.writeText(report()); $('copyreport').textContent = 'Copied'; }
  catch { $('copyreport').textContent = 'Copy failed: use Save'; }
  setTimeout(() => { $('copyreport').textContent = 'Copy debug report'; }, 1500);
};
$('savereport').onclick = () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([report()], { type: 'application/json' }));
  a.download = 'goober64-debug-' + Date.now() + '.json';
  a.click();
};

worker.onerror = (e) => { statusEl.innerHTML = '<span class="warn">Worker error: ' + (e.message || e) + '</span>'; console.error('[goober64 worker]', e.message, e.filename, e.lineno); };
worker.onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'status') statusEl.textContent = m.emu ? `${(statHistory.length ? statHistory[statHistory.length - 1].fps : 0).toFixed(1)} fps · ${m.text}` : m.text;
  else if (m.type === 'frame') presenter.push(m);
  else if (m.type === 'started') { presenter.stop(); presenter.start(); worker.postMessage({ type: 'credit', n: QUEUE_TARGET }); }
  else if (m.type === 'threads') threadInfo = m;
  else if (m.type === 'log') console.log('[goober64]', m.text);
  else if (m.type === 'stats') {
    const v = presenter.takeStats();
    Object.assign(m.stats, { fps: v.shown / m.stats.secs, repeats: v.repeats, drops: v.drops, queueAvg: v.queueAvg,
      presentAvg: v.drawAvg, uploadAvg: v.uploadAvg, displayHz: v.displayHz, pacing: v.pacing, inputToShown: v.inputToShown });
    const { frameTimes, ...rest } = m.stats;
    frameHist = frameHist.concat(frameTimes).slice(-600);
    statHistory.push(rest);
    if (statHistory.length > 60) statHistory.shift();
    if (dbg.classList.contains('on')) renderStats(m.stats);
  }
  else if (m.type === 'save' && romKey) {
    lastSave = new Uint8Array(m.data);
    await dbPut(romKey, lastSave);
  } else if (m.type === 'error') statusEl.innerHTML = '<span class="warn">' + m.text + '</span>';
};

// ---------- input ----------
const B = { A: 0x8000, B: 0x4000, Z: 0x2000, START: 0x1000, DU: 0x0800, DD: 0x0400, DL: 0x0200, DR: 0x0100,
  L: 0x0020, R: 0x0010, CU: 0x0008, CD: 0x0004, CL: 0x0002, CR: 0x0001 };
const keymap = {
  KeyX: B.A, KeyC: B.B, KeyZ: B.Z, Enter: B.START, KeyA: B.L, KeyS: B.R,
  KeyI: B.CU, KeyK: B.CD, KeyJ: B.CL, KeyL: B.CR, KeyT: B.DU, KeyG: B.DD, KeyF: B.DL, KeyH: B.DR,
};
const keys = new Set();
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  keys.add(e.code);
  sendInput();
  if (keymap[e.code] !== undefined || e.code.startsWith('Arrow')) e.preventDefault();
});
addEventListener('keyup', (e) => { keys.delete(e.code); sendInput(); });
addEventListener('blur', () => keys.clear());

function axis(v) {
  // N64 stick range is about ±85 at the gate; apply a small dead zone.
  const dz = 0.15;
  if (Math.abs(v) < dz) return 0;
  const s = (Math.abs(v) - dz) / (1 - dz);
  return Math.round(Math.sign(v) * Math.min(1, s) * 85);
}

let lastInput = '';
function pollInput() { sendInput(); requestAnimationFrame(pollInput); }
function sendInput() {
  let buttons = 0, x = 0, y = 0;
  for (const k of keys) if (keymap[k] !== undefined) buttons |= keymap[k];
  if (keys.has('ArrowLeft')) x -= 85;
  if (keys.has('ArrowRight')) x += 85;
  if (keys.has('ArrowUp')) y += 85;
  if (keys.has('ArrowDown')) y -= 85;
  for (const gp of navigator.getGamepads ? navigator.getGamepads() : []) {
    if (!gp || gp.mapping !== 'standard') continue;
    const p = (i) => gp.buttons[i] && gp.buttons[i].pressed;
    if (p(0)) buttons |= B.A;
    if (p(2) || p(1)) buttons |= B.B;
    if (p(6) || p(7)) buttons |= B.Z;
    if (p(4)) buttons |= B.L;
    if (p(5)) buttons |= B.R;
    if (p(9)) buttons |= B.START;
    if (p(12)) buttons |= B.DU;
    if (p(13)) buttons |= B.DD;
    if (p(14)) buttons |= B.DL;
    if (p(15)) buttons |= B.DR;
    const rx = gp.axes[2] || 0, ry = gp.axes[3] || 0;
    if (rx < -0.5) buttons |= B.CL;
    if (rx > 0.5) buttons |= B.CR;
    if (ry < -0.5) buttons |= B.CU;
    if (ry > 0.5) buttons |= B.CD;
    if (p(3)) buttons |= B.CD;
    x = x || axis(gp.axes[0] || 0);
    y = y || -axis(gp.axes[1] || 0);
    break;
  }
  const s = buttons + ',' + x + ',' + y;
  if (s !== lastInput) {
    lastInput = s;
    worker.postMessage({ type: 'input', port: 0, buttons, x, y });
  }
}
requestAnimationFrame(pollInput);

// Redraw at the new size when the element is resized (the presenter sizes itself).
new ResizeObserver(() => presenter.redraw()).observe(canvas);
window.g64Debug = { report: () => JSON.parse(report()) };
