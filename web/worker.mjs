// Emulator worker: ISO (File) -> decrypt EBOOT -> run kernel/CPU/GPU -> post frames.
import { makeCore } from "../src/core.mjs";
import { Iso } from "../src/iso.mjs";
import { Kernel } from "../src/kernel.mjs";
import { loadModule } from "../src/loader.mjs";
import { installHle } from "../src/hle.mjs";
import { GLRenderer } from "./glrender.mjs";

const opt = { skip: -1 };
let k = null, core = null, running = false, paused = false, gl = null;
const post = (type, d, tr) => self.postMessage({ type, ...d }, tr || []);
const log = (s) => post("log", { text: String(s) });

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type === "start") { try { await boot(m.file, m.speed || 1, m.canvas); } catch (err) { post("error", { text: err.stack || String(err) }); } }
  else if (m.type === "pad" && k) { k.pad.buttons = m.buttons >>> 0; k.pad.lx = m.lx; k.pad.ly = m.ly; }
  else if (m.type === "pause") paused = !!m.on;
  else if (m.type === "opt") { if (m.filter !== undefined && core) { core.x.gpu_filter(m.filter ? 1 : 0); if (gl) gl.smooth = !!m.filter; } if (m.skip !== undefined) { opt.skip = m.skip; if (k && m.skip >= 0) k.skipN = m.skip; } }
};

async function boot(file, speed, canvas) {
  post("status", { text: "loading emulator core" });
  const base = new URL("../build/", import.meta.url);
  const [coreBytes, decBytes] = await Promise.all([fetch(new URL("psp.wasm", base)).then((r) => r.arrayBuffer()), fetch(new URL("decrypt.wasm", base)).then((r) => r.arrayBuffer())]);
  core = await makeCore(coreBytes);
  let src;
  if (typeof file === "string") {   // URL with Range support (dev/testing)
    const h = new XMLHttpRequest(); h.open("HEAD", file, false); h.send();
    const size = Number(h.getResponseHeader("content-length"));
    src = { size, read(off, len) { const x = new XMLHttpRequest(); x.open("GET", file, false); x.overrideMimeType("text/plain; charset=x-user-defined"); x.setRequestHeader("Range", `bytes=${off}-${Math.min(size, off + len) - 1}`); x.send(); const t = x.responseText, o = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) o[i] = t.charCodeAt(i) & 255; return o; } };
  } else {
    const rd = new FileReaderSync();
    src = { size: file.size, read(off, len) { return new Uint8Array(rd.readAsArrayBuffer(file.slice(off, Math.min(file.size, off + len)))); } };
  }
  const iso = new Iso(src);
  const eboot = iso.find("/PSP_GAME/SYSDIR/EBOOT.BIN");
  if (!eboot) throw new Error("PSP_GAME/SYSDIR/EBOOT.BIN not found: is this a PSP UMD image?");
  post("status", { text: "decrypting EBOOT" });
  let elf = iso.readFile(eboot, 0, eboot.size);
  if (elf[0] === 0x7e && elf[1] === 0x50 && elf[2] === 0x53 && elf[3] === 0x50) {   // "~PSP"
    const { instance } = await WebAssembly.instantiate(decBytes, {});
    const x = instance.exports, mem = new Uint8Array(x.memory.buffer), ib = x.bufs(0), ob = x.bufs(1);
    mem.set(elf, ib);
    const n = x.pspdec(ib, ob, elf.length);
    if (n <= 0) throw new Error("EBOOT decryption failed (" + n + "): unsupported encryption type");
    elf = mem.slice(ob, ob + n);
  }
  k = new Kernel(core, { log, trace: false, traceLimit: 0 });
  k.iso = iso; k.ioLog = false;
  installHle(k);
  k.audioSink = (a) => { if (!paused) post("audio", { buf: a.buffer }, [a.buffer]); };
  core.x.gpu_init(); k.skipN = 0;
  gl = null;
  if (canvas) { try { gl = new GLRenderer(canvas, core); log("renderer: WebGL2 (GPU)"); } catch (err) { gl = null; core.x.gpu_mode(0); log("WebGL2 unavailable in worker, using software renderer: " + err.message); } }
  else log("renderer: software (wasm SIMD rasterizer)");
  post("mode", { gl: !!gl });
  if (gl) k.ge.renderer = { prim() {}, listDone() { gl.flush(); } };
  k.ge.gpuCmd = (c) => {
    const op = c >>> 24;
    if (op === 4 && k.skipN && (k.vblankCount >> 1) % (k.skipN + 1)) return;
    if (gl && op === 0xea) gl.flush();
    core.x.gpu_cmd(c);
    if (gl && op === 4 && core.x.gpu_pending()) gl.flush();
  };
  const mod = loadModule(k.mem, elf, 0x08804000);
  k.alloc.allocAt(0x08804000, (mod.size + 0xfff) & ~0xfff, "module");
  k.gp = mod.gp; k.resolveImports(mod.imports);
  log(`module '${mod.name}' entry=${mod.entry.toString(16)} imports=${mod.imports.length}`);
  const argStr = "disc0:/PSP_GAME/SYSDIR/EBOOT.BIN", argAddr = k.alloc.alloc(256, false, "args");
  k.mem.wstr(argAddr, argStr);
  const main = k.createThread("user_main", mod.entry, 0x20, 0x40000, 0x80000000);
  main.gp = mod.gp; k.startThread(main, argStr.length + 1, argAddr, mod.gp);
  k.callRing = null;
  post("status", { text: "running" });
  loop(speed);
}

const rgba = new Uint32Array(480 * 272);
function grab() {
  if (gl && gl.present((k.disp.topaddr & 0x3fffffff) >>> 0 | 0x04000000)) return;   // GPU-rendered framebuffer shown directly
  const d = k.disp, a = d.topaddr & 0x3fffffff, dv = new DataView(core.x.memory.buffer);
  const isV = a >= 0x04000000 && a < 0x04800000;
  const off = isV ? core.x.vram() + (a & 0x1fffff) : core.ramBase + (a - 0x08000000);
  const stride = d.bufw || 512;
  if (d.fmt === 3) { for (let y = 0; y < 272; y++) { const row = off + y * stride * 4; for (let x = 0; x < 480; x++) rgba[y * 480 + x] = dv.getUint32(row + x * 4, true) | 0xff000000; } }
  else for (let y = 0; y < 272; y++) { const row = off + y * stride * 2; for (let x = 0; x < 480; x++) {
    const c = dv.getUint16(row + x * 2, true); let r, g, b;
    if (d.fmt === 0) { r = (c & 31) << 3; g = ((c >> 5) & 63) << 2; b = ((c >> 11) & 31) << 3; }
    else if (d.fmt === 1) { r = (c & 31) << 3; g = ((c >> 5) & 31) << 3; b = ((c >> 10) & 31) << 3; }
    else { r = (c & 15) << 4; g = ((c >> 4) & 15) << 4; b = ((c >> 8) & 15) << 4; }
    rgba[y * 480 + x] = 0xff000000 | (b << 16) | (g << 8) | r; } }
  if (gl) { gl.presentCpu(rgba); return; }   // display buffer was written by the CPU: upload it
  const out = new Uint32Array(rgba); post("frame", { buf: out.buffer }, [out.buffer]);
}

function loop(speed) {
  let t0 = performance.now(), simBase = k.now, lastFps = t0, simAtFps = k.now, lastFrame = 0;
  const tick = () => {
    if (paused) { t0 = performance.now(); simBase = k.now; setTimeout(tick, 50); return; }
    const t = performance.now(), target = simBase + (t - t0) * 1000 * speed;
    if (target - k.now > 250000) { t0 = t; simBase = k.now; }   // fell far behind: don't spiral
    const budgetEnd = t + 12;
    let res = "time";
    while (k.now < target && performance.now() < budgetEnd) { res = k.run(Math.min(8000, target - k.now)); if (res !== "time") break; }
    if (res !== "time") { post("error", { text: "emulation stopped: " + JSON.stringify(res) }); return; }
    if (t - lastFrame >= 16) { lastFrame = t; grab(); }
    if (t - lastFps > 1000) { const sp = (k.now - simAtFps) / ((t - lastFps) * 1000); if (opt.skip < 0) { if (sp < 0.92 && k.skipN < 3) k.skipN++; else if (sp > 1.15 && k.skipN > 0) k.skipN--; }
      post("stats", { speed: sp.toFixed(2), skip: k.skipN, vblanks: k.vblankCount, simSec: (k.now / 1e6).toFixed(1) }); lastFps = t; simAtFps = k.now; }
    setTimeout(tick, k.now >= target ? 4 : 0);
  };
  tick();
}
