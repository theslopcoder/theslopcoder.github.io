// Goober64 GPU renderer: draws the HLE draw list (crates/core/src/hle) with WebGL2.
//
// Runs in the emulation worker on an OffscreenCanvas. Each N64 colour image (by RDRAM
// address) gets its own framebuffer object; when the VI shows a framebuffer, the
// matching one is copied to the canvas and handed to the page as an ImageBitmap.
// The RDP colour combiner becomes generated GLSL; the blender, fog, alpha compare and
// depth modes are mapped to the nearest GL equivalents ("looks the same", not exact).

const OP_TARGET = 1, OP_DRAW = 2, OP_FILL = 3, OP_STATE = 4, OP_TEX = 5, OP_TEX_RESET = 6;
const STATE_WORDS = 24, VERT_FLOATS = 10;
const S = { COMBINE_HI: 0, COMBINE_LO: 1, OTHER_H: 2, OTHER_L: 3, PRIM: 4, ENV: 5, FOG: 6, BLEND: 7,
  LODFRAC: 8, SCISSOR0: 9, SCISSOR1: 10, FLAGS: 11, PRIMZ: 12, TEX0: 13, TEX1: 17, FILL: 21 };
const F_TEXTURE = 1, F_ZSRC_PRIM = 2, F_SCREEN = 4;

const VS = `#version 300 es
in vec4 aPos; in vec4 aColor; in vec2 aST;
out vec4 vColor; out vec2 vST;
void main() { gl_Position = aPos; vColor = aColor; vST = aST; }`;

// --- colour combiner -> GLSL ---
const RGB_A = ['comb.rgb', 'T0.rgb', 'T1.rgb', 'uPrim.rgb', 'vColor.rgb', 'uEnv.rgb', 'vec3(1.0)', 'vec3(noise)'];
const RGB_B = ['comb.rgb', 'T0.rgb', 'T1.rgb', 'uPrim.rgb', 'vColor.rgb', 'uEnv.rgb', 'vec3(0.5)', 'vec3(0.0)'];
const RGB_C = ['comb.rgb', 'T0.rgb', 'T1.rgb', 'uPrim.rgb', 'vColor.rgb', 'uEnv.rgb', 'vec3(1.0)', 'vec3(comb.a)',
  'vec3(T0.a)', 'vec3(T1.a)', 'vec3(uPrim.a)', 'vec3(vColor.a)', 'vec3(uEnv.a)', 'vec3(uLodFrac)', 'vec3(uLodFrac)', 'vec3(0.0)'];
const RGB_D = ['comb.rgb', 'T0.rgb', 'T1.rgb', 'uPrim.rgb', 'vColor.rgb', 'uEnv.rgb', 'vec3(1.0)', 'vec3(0.0)'];
const A_ABD = ['comb.a', 'T0.a', 'T1.a', 'uPrim.a', 'vColor.a', 'uEnv.a', '1.0', '0.0'];
const A_C = ['uLodFrac', 'T0.a', 'T1.a', 'uPrim.a', 'vColor.a', 'uEnv.a', 'uLodFrac', '0.0'];

function combinerFields(hi, lo) {
  return [
    { a: (hi >>> 20) & 15, b: (lo >>> 28) & 15, c: (hi >>> 15) & 31, d: (lo >>> 15) & 7,
      aa: (hi >>> 12) & 7, ab: (lo >>> 12) & 7, ac: (hi >>> 9) & 7, ad: (lo >>> 9) & 7 },
    { a: (hi >>> 5) & 15, b: (lo >>> 24) & 15, c: hi & 31, d: (lo >>> 6) & 7,
      aa: (lo >>> 21) & 7, ab: (lo >>> 3) & 7, ac: (lo >>> 18) & 7, ad: lo & 7 },
  ];
}
function cycleExpr(f, second) {
  // In the second cycle the RDP reads TEXEL0/TEXEL1 swapped.
  const sw = (s) => (second ? s.replace(/T0/g, 'Tx').replace(/T1/g, 'T0').replace(/Tx/g, 'T1') : s);
  const pick = (tbl, i) => sw(i < tbl.length ? tbl[i] : (tbl === RGB_C ? 'vec3(0.0)' : 'vec3(0.0)'));
  const rgb = `(${pick(RGB_A, f.a)} - ${pick(RGB_B, f.b)}) * ${pick(RGB_C, f.c)} + ${pick(RGB_D, f.d)}`;
  const a = `(${sw(A_ABD[f.aa])} - ${sw(A_ABD[f.ab])}) * ${sw(A_C[f.ac])} + ${sw(A_ABD[f.ad])}`;
  return `vec4(${rgb}, ${a})`;
}

function fragmentShader(key) {
  const { hi, lo, cycle, fogStep, alphaTest, blendAlpha, zsrc } = key;
  const [c0, c1] = combinerFields(hi, lo);
  let body;
  if (cycle === 2) { // copy
    body = 'vec4 comb = T0;';
  } else if (cycle === 1) {
    body = `vec4 comb = vec4(0.0); comb = clamp(${cycleExpr(c0, false)}, 0.0, 1.0); comb = clamp(${cycleExpr(c1, true)}, 0.0, 1.0);`;
  } else {
    body = `vec4 comb = vec4(0.0); comb = clamp(${cycleExpr(c0, false)}, 0.0, 1.0);`;
  }
  return `#version 300 es
precision highp float;
in vec4 vColor; in vec2 vST; out vec4 outColor;
uniform vec4 uPrim, uEnv, uFog, uBlend; uniform float uLodFrac, uPrimZ, uZSrcPrim, uTextured, uFilter;
uniform sampler2D uTex0, uTex1;
uniform vec4 uT0a, uT0b, uT0c, uT1a, uT1b, uT1c; uniform vec2 uT0size, uT1size;
float wrapAxis(float c, float clampOn, float clampMax, float mask, float mirror) {
  if (clampOn > 0.5) c = clamp(c, 0.0, clampMax);
  if (mask > 0.5) {
    if (mirror > 0.5) { float r = mod(c, 2.0 * mask); c = r >= mask ? 2.0 * mask - 1.0 - r : r; }
    else c = mod(c, mask);
  }
  return c;
}
vec4 fetchT(sampler2D t, vec2 c, vec4 b, vec4 cc, vec2 size) {
  c = floor(c);
  c.x = wrapAxis(c.x, cc.x, b.x, b.z, cc.z);
  c.y = wrapAxis(c.y, cc.y, b.y, b.w, cc.w);
  return texelFetch(t, ivec2(clamp(c, vec2(0.0), size - 1.0)), 0);
}
vec4 sampleT(sampler2D t, vec4 a, vec4 b, vec4 cc, vec2 size) {
  vec2 c = vST * a.zw - a.xy;
  if (uFilter < 0.5) return fetchT(t, c, b, cc, size);
  vec2 p = c - 0.5; vec2 f = fract(p); vec2 i = floor(p);
  vec4 t00 = fetchT(t, i, b, cc, size), t10 = fetchT(t, i + vec2(1.0, 0.0), b, cc, size);
  vec4 t01 = fetchT(t, i + vec2(0.0, 1.0), b, cc, size), t11 = fetchT(t, i + vec2(1.0, 1.0), b, cc, size);
  return mix(mix(t00, t10, f.x), mix(t01, t11, f.x), f.y);
}
void main() {
  vec4 T0 = vec4(0.0), T1 = vec4(0.0);
  if (uTextured > 0.5) { T0 = sampleT(uTex0, uT0a, uT0b, uT0c, uT0size); T1 = sampleT(uTex1, uT1a, uT1b, uT1c, uT1size); }
  float noise = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  ${body}
  ${alphaTest === 1 ? 'if (comb.a < uBlend.a) discard;' : ''}
  ${alphaTest === 2 ? 'if (comb.a < 0.5) discard;' : ''}
  ${alphaTest === 3 ? 'if (comb.a < noise) discard;' : ''}
  ${fogStep ? 'comb.rgb = mix(comb.rgb, uFog.rgb, vColor.a);' : ''}
  ${blendAlpha === 1 ? 'comb.a = uFog.a;' : blendAlpha === 2 ? 'comb.a = vColor.a;' : ''}
  outColor = comb;
  ${zsrc ? 'gl_FragDepth = uPrimZ * 0.5 + 0.5;' : ''}
}`;
}

// Decode blender settings into a shader key part and GL blend state.
function blenderSetup(otherH, otherL) {
  const cycle = (otherH >>> 20) & 3;
  const c1 = { p: (otherL >>> 30) & 3, a: (otherL >>> 26) & 3, m: (otherL >>> 22) & 3, b: (otherL >>> 18) & 3 };
  const c2 = { p: (otherL >>> 28) & 3, a: (otherL >>> 24) & 3, m: (otherL >>> 20) & 3, b: (otherL >>> 16) & 3 };
  const forceBl = (otherL & 0x4000) !== 0;
  let fogStep = false, mem = c1;
  if (cycle === 1) {
    if (c1.p === 3 && c1.m === 0) fogStep = true;
    mem = c2;
  } else if (c1.p === 3 && c1.m === 0 && c1.a === 2) {
    fogStep = true; // 1-cycle fog (rare)
  }
  let blend = null, blendAlpha = 0;
  if (cycle < 2 && mem.m === 1 && mem.p === 0 && forceBl) {
    blendAlpha = mem.a === 1 ? 1 : mem.a === 2 ? 2 : 0;
    const dst = mem.b === 0 ? 'ONE_MINUS_SRC_ALPHA' : mem.b === 1 ? 'DST_ALPHA' : mem.b === 2 ? 'ONE' : 'ZERO';
    blend = mem.a === 3 ? ['ZERO', dst] : ['SRC_ALPHA', dst];
  }
  let alphaTest = 0;
  const ac = otherL & 3;
  if (ac === 1) alphaTest = 1;
  else if (ac === 3) alphaTest = 3;
  else if ((otherL & 0x2000) && !forceBl) alphaTest = 2; // coverage-from-alpha cutouts
  if (cycle === 2 && (otherL & 1)) alphaTest = 1;
  return { fogStep, blend, blendAlpha, alphaTest };
}

export class HleRenderer {
  constructor(canvas, scale = 1) {
    this.canvas = canvas;
    this.scale = scale;
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false,
      preserveDrawingBuffer: false, powerPreference: 'high-performance' });
    if (!gl) throw new Error('WebGL2 not available in the worker');
    this.gl = gl;
    this.targets = new Map();  // addr -> {fbo, tex, w, h, siz}
    this.depths = new Map();   // "addr:w:h" -> renderbuffer
    this.textures = new Map(); // id -> WebGLTexture
    this.programs = new Map();
    this.cur = null;           // current target
    this.vbo = gl.createBuffer();
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    const stride = VERT_FLOATS * 4;
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, 16);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 32);
    this.blankTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.blankTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    this.readFbo = gl.createFramebuffer();
    this.stats = { draws: 0, tris: 0, programs: 0, texUploads: 0, flushes: 0, presents: 0, misses: 0, glMs: 0 };
    this.shaderErrors = 0;
  }

  setScale(s) {
    if (s === this.scale) return;
    this.scale = s;
    this.reset();
  }

  reset() {
    const gl = this.gl;
    for (const t of this.targets.values()) { gl.deleteFramebuffer(t.fbo); gl.deleteTexture(t.tex); }
    for (const d of this.depths.values()) gl.deleteRenderbuffer(d);
    for (const t of this.textures.values()) gl.deleteTexture(t);
    this.targets.clear(); this.depths.clear(); this.textures.clear(); this.cur = null; this.shown = null;
  }

  depthFor(zaddr, w, h) {
    const key = `${zaddr}:${w}:${h}`;
    let d = this.depths.get(key);
    if (!d) {
      const gl = this.gl;
      d = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, d);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w * this.scale, h * this.scale);
      this.depths.set(key, d);
      // clear new depth buffers to far
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, d);
      gl.disable(gl.SCISSOR_TEST); gl.depthMask(true); gl.clearDepth(1); gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.deleteFramebuffer(fb);
    }
    return d;
  }

  bindTarget(addr, w, siz, zaddr, h) {
    const gl = this.gl;
    let t = this.targets.get(addr);
    if (!t || t.w !== w || t.h !== h) {
      if (t) { gl.deleteFramebuffer(t.fbo); gl.deleteTexture(t.tex); if (this.shown && this.shown.t === t) this.shown = null; }
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w * this.scale, h * this.scale);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.disable(gl.SCISSOR_TEST); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
      t = { fbo, tex, w, h, siz, zaddr: -1 };
      this.targets.set(addr, t);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
    if (t.zaddr !== zaddr) {
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.depthFor(zaddr, w, h));
      t.zaddr = zaddr;
    }
    t.siz = siz;
    gl.viewport(0, 0, w * this.scale, h * this.scale);
    this.cur = t;
  }

  program(key) {
    const k = `${key.hi}:${key.lo}:${key.cycle}:${key.fogStep}:${key.alphaTest}:${key.blendAlpha}:${key.zsrc}`;
    let p = this.programs.get(k);
    if (p) return p;
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        if (this.shaderErrors++ < 3) console.error('[goober64 gl]', gl.getShaderInfoLog(s), src);
      }
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fragmentShader(key)));
    gl.bindAttribLocation(prog, 0, 'aPos'); gl.bindAttribLocation(prog, 1, 'aColor'); gl.bindAttribLocation(prog, 2, 'aST');
    gl.linkProgram(prog);
    const u = (n) => gl.getUniformLocation(prog, n);
    p = { prog, u: {} };
    for (const n of ['uPrim', 'uEnv', 'uFog', 'uBlend', 'uLodFrac', 'uPrimZ', 'uZSrcPrim', 'uTextured', 'uFilter',
      'uTex0', 'uTex1', 'uT0a', 'uT0b', 'uT0c', 'uT1a', 'uT1b', 'uT1c', 'uT0size', 'uT1size']) p.u[n] = u(n);
    gl.useProgram(prog);
    gl.uniform1i(p.u.uTex0, 0); gl.uniform1i(p.u.uTex1, 1);
    this.programs.set(k, p);
    this.stats.programs++;
    return p;
  }

  applyState(s, f32) {
    const gl = this.gl;
    const otherH = s[S.OTHER_H] >>> 0, otherL = s[S.OTHER_L] >>> 0;
    const cycle = (otherH >>> 20) & 3;
    const bl = blenderSetup(otherH, otherL);
    const key = { hi: s[S.COMBINE_HI] >>> 0, lo: s[S.COMBINE_LO] >>> 0, cycle, fogStep: bl.fogStep, alphaTest: bl.alphaTest, blendAlpha: bl.blendAlpha,
      zsrc: (s[S.FLAGS] & F_ZSRC_PRIM) !== 0 && (s[S.FLAGS] & F_SCREEN) === 0 };
    const p = this.program(key);
    gl.useProgram(p.prog);
    const col = (c) => [((c >>> 24) & 255) / 255, ((c >>> 16) & 255) / 255, ((c >>> 8) & 255) / 255, (c & 255) / 255];
    gl.uniform4fv(p.u.uPrim, col(s[S.PRIM]));
    gl.uniform4fv(p.u.uEnv, col(s[S.ENV]));
    gl.uniform4fv(p.u.uFog, col(s[S.FOG]));
    gl.uniform4fv(p.u.uBlend, col(s[S.BLEND]));
    gl.uniform1f(p.u.uLodFrac, (s[S.LODFRAC] & 255) / 255);
    const flags = s[S.FLAGS];
    gl.uniform1f(p.u.uPrimZ, f32[S.PRIMZ]);
    gl.uniform1f(p.u.uZSrcPrim, flags & F_ZSRC_PRIM ? 1 : 0);
    const textured = (flags & F_TEXTURE) !== 0;
    gl.uniform1f(p.u.uTextured, textured ? 1 : 0);
    const filt = (otherH >>> 12) & 3;
    gl.uniform1f(p.u.uFilter, cycle === 2 || filt === 0 ? 0 : 1);
    const tile = (base, unit, ua, ub, uc, us) => {
      const id = s[base], wh = s[base + 1], p0 = s[base + 2], p1 = s[base + 3];
      const w = wh & 0xFFFF, h = wh >>> 16;
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, (textured && this.textures.get(id)) || this.blankTex);
      const shiftMul = (sh) => (sh === 0 ? 1 : sh <= 10 ? 1 / (1 << sh) : (1 << (16 - sh)));
      const uls = (p0 & 0xFFF) / 4, ult = ((p0 >>> 12) & 0xFFF) / 4;
      const shs = (p0 >>> 24) & 15, sht = (p0 >>> 28) & 15;
      const masks = p1 & 15, maskt = (p1 >>> 4) & 15, cms = (p1 >>> 8) & 3, cmt = (p1 >>> 10) & 3;
      const tw = ((p1 >>> 12) & 0x3FF) + 1, th = ((p1 >>> 22) & 0x3FF) + 1;
      gl.uniform4f(ua, uls, ult, shiftMul(shs), shiftMul(sht));
      gl.uniform4f(ub, tw - 1, th - 1, masks ? 1 << Math.min(masks, 10) : 0, maskt ? 1 << Math.min(maskt, 10) : 0);
      gl.uniform4f(uc, (cms & 2) || !masks ? 1 : 0, (cmt & 2) || !maskt ? 1 : 0, cms & 1, cmt & 1);
      gl.uniform2f(us, Math.max(w, 1), Math.max(h, 1));
    };
    tile(S.TEX0, 0, p.u.uT0a, p.u.uT0b, p.u.uT0c, p.u.uT0size);
    tile(S.TEX1, 1, p.u.uT1a, p.u.uT1b, p.u.uT1c, p.u.uT1size);
    // blending
    if (bl.blend) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl[bl.blend[0]], gl[bl.blend[1]]);
    } else gl.disable(gl.BLEND);
    // depth
    const zcmp = (otherL & 0x10) !== 0 && cycle < 2, zupd = (otherL & 0x20) !== 0 && cycle < 2;
    if (zcmp || zupd) {
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(zcmp ? gl.LEQUAL : gl.ALWAYS);
      gl.depthMask(zupd);
    } else gl.disable(gl.DEPTH_TEST);
    const zmode = (otherL >>> 10) & 3;
    if (zmode === 3) { gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(-1, -2); } else gl.disable(gl.POLYGON_OFFSET_FILL);
    // scissor
    const t = this.cur, sc = this.scale;
    if (t) {
      const x0 = s[S.SCISSOR0] & 0xFFFF, y0 = s[S.SCISSOR0] >>> 16, x1 = s[S.SCISSOR1] & 0xFFFF, y1 = s[S.SCISSOR1] >>> 16;
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(x0 * sc, (t.h - y1) * sc, Math.max(0, x1 - x0) * sc, Math.max(0, y1 - y0) * sc);
    }
  }

  // Draw one flush of the draw list.
  flush(buf, cmdsPtr, ncmds, vertsPtr, nverts, texPtr, ntex) {
    const t0 = performance.now();
    const gl = this.gl;
    const cmds = new Uint32Array(buf, cmdsPtr, ncmds);
    const cmdsF = new Float32Array(buf, cmdsPtr, ncmds);
    const verts = new Float32Array(buf, vertsPtr, nverts);
    const tex = new Uint8Array(buf, texPtr, ntex);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    // WebGL can't read straight from shared memory: copy (verts are small).
    gl.bufferData(gl.ARRAY_BUFFER, buf instanceof SharedArrayBuffer ? verts.slice() : verts, gl.STREAM_DRAW);
    let i = 0;
    while (i < ncmds) {
      const op = cmds[i];
      if (self.G64_TRACE && op === OP_FILL && this.trace < 400) self.postMessage({ type: 'log', text: `[fill] ${[...cmds.subarray(i + 1, i + 9)].map((v) => v.toString(16)).join(' ')} cur ${this.cur ? 'y' : 'n'}` });
      if (this.tr2 > 0 && op === OP_TARGET) self.postMessage({ type: 'log', text: `[draw] TARGET ${[...cmds.subarray(i + 1, i + 6)].map((v) => v.toString(16)).join(' ')}` });
      if (op === OP_TARGET) {
        this.bindTarget(cmds[i + 1], cmds[i + 2], cmds[i + 3], cmds[i + 4], cmds[i + 5]);
        i += 6;
      } else if (op === OP_STATE) {
        if (this.cur) this.applyState(cmds.subarray(i + 1, i + 1 + STATE_WORDS), cmdsF.subarray(i + 1, i + 1 + STATE_WORDS));
        this.lastState = cmds.slice(i + 1, i + 1 + STATE_WORDS);
        i += 1 + STATE_WORDS;
      } else if (op === OP_DRAW) {
        if (this.cur) {
          gl.drawArrays(gl.TRIANGLES, cmds[i + 1], cmds[i + 2]);
          this.cur.draws = (this.cur.draws || 0) + 1;
          if (self.G64_TRACE2 && this.tr2 > 0) {
            this.tr2--;
            const v = cmds[i + 1] * VERT_FLOATS;
            const s = this.lastState;
            self.postMessage({ type: 'log', text: `[draw] n ${cmds[i + 2]} comb ${(s[0] >>> 0).toString(16)}/${(s[1] >>> 0).toString(16)} oh ${(s[2] >>> 0).toString(16)} ol ${(s[3] >>> 0).toString(16)} prim ${(s[4] >>> 0).toString(16)} env ${(s[5] >>> 0).toString(16)} fl ${s[11]} v0 pos ${[...verts.subarray(v, v + 4)].map((x) => x.toFixed(2))} col ${[...verts.subarray(v + 4, v + 8)].map((x) => x.toFixed(2))} st ${[...verts.subarray(v + 8, v + 10)].map((x) => x.toFixed(1))} tex ${s[13]} ${s[14] & 0xffff}x${s[14] >>> 16}` });
          }
          this.stats.draws++; this.stats.tris += cmds[i + 2] / 3;
        }
        i += 3;
      } else if (op === OP_FILL) {
        const [x0, y0, x1, y1, rgba, depth, addr, width] = cmds.subarray(i + 1, i + 9);
        const h = width <= 320 ? 240 : width <= 640 ? 480 : (width * 3 / 4) | 0;
        const sc = this.scale;
        if (depth) {
          const d = this.depthFor(addr, width, h);
          const fb = this.depthFb || (this.depthFb = gl.createFramebuffer());
          gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
          gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, d);
          gl.enable(gl.SCISSOR_TEST);
          gl.scissor(x0 * sc, (h - y1) * sc, (x1 - x0) * sc, (y1 - y0) * sc);
          gl.depthMask(true); gl.clearDepth(1); gl.clear(gl.DEPTH_BUFFER_BIT);
          if (this.cur) gl.bindFramebuffer(gl.FRAMEBUFFER, this.cur.fbo);
        } else if (this.cur) {
          const t = this.cur;
          gl.enable(gl.SCISSOR_TEST);
          gl.scissor(x0 * sc, (t.h - y1) * sc, (x1 - x0) * sc, (y1 - y0) * sc);
          gl.clearColor(((rgba >>> 24) & 255) / 255, ((rgba >>> 16) & 255) / 255, ((rgba >>> 8) & 255) / 255, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
        }
        i += 9;
      } else if (op === OP_TEX) {
        const [id, w, h, off] = cmds.subarray(i + 1, i + 5);
        let t = this.textures.get(id);
        if (!t) { t = gl.createTexture(); this.textures.set(id, t); }
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, t);
        const px = tex.subarray(off, off + w * h * 4);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE,
          buf instanceof SharedArrayBuffer ? px.slice() : px);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        this.stats.texUploads++;
        i += 5;
      } else if (op === OP_TEX_RESET) {
        for (const t of this.textures.values()) gl.deleteTexture(t);
        this.textures.clear();
        i += 1;
      } else {
        console.error('[goober64 gl] bad op', op, 'at', i);
        break;
      }
    }
    this.stats.flushes++;
    if (self.G64_TRACE2 && this.tr2 === undefined && performance.now() > self.G64_TRACE2) this.tr2 = 400;
    this.stats.glMs += performance.now() - t0;
  }

  // Show the framebuffer the VI points at: copy it to the canvas. Returns false if
  // there is no GPU framebuffer there (the caller then scans out RDRAM instead).
  present(origin, fbWidth, width, height, siz) {
    const bpp = siz === 3 ? 4 : 2;
    let found = null, yoff = 0, xoff = 0;
    // Framebuffers may be shorter than assumed and packed back to back: take the one
    // starting closest below the VI origin.
    let best = -1;
    for (const [addr, t] of this.targets) {
      const end = addr + t.w * t.h * bpp;
      if (origin >= addr && origin < end && addr > best) {
        const px = (origin - addr) / bpp;
        best = addr; found = t; yoff = Math.floor(px / t.w); xoff = px % t.w;
      }
    }
    if ((self.G64_TRACE && (this.trace = (this.trace || 0) + 1) < 400) || this.tr2 > 0) {
      const list = [...this.targets].map(([a, t]) => `${a.toString(16)}:${t.w}x${t.h} d${t.draws || 0}`).join(' ');
      self.postMessage({ type: 'log', text: `[present] origin ${origin.toString(16)} fbw ${fbWidth} ${width}x${height} -> ${found ? 'found' : 'MISS'} | ${list}` });
    }
    if (!found) { this.stats.misses++; return false; }
    const t = found;
    const w = Math.min(width, t.w), h = Math.min(height, t.h - yoff);
    if (w <= 0 || h <= 0) return false;
    // Remember what to show; the copy happens in snapshot() when the frame is sent.
    this.shown = { t, xoff, yoff, w, h };
    this.stats.presents++;
    return true;
  }

  // Copy the framebuffer the VI last showed to the canvas and return it as an
  // ImageBitmap (transferring resets the canvas, so this is done once per sent frame).
  snapshot() {
    const v = this.shown;
    if (!v) return null;
    const gl = this.gl, sc = this.scale, { t, xoff, yoff, w, h } = v;
    if (this.canvas.width !== w * sc || this.canvas.height !== h * sc) { this.canvas.width = w * sc; this.canvas.height = h * sc; }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, t.fbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    const sy0 = (t.h - yoff - h) * sc;
    gl.blitFramebuffer(xoff * sc, sy0, (xoff + w) * sc, sy0 + h * sc, 0, 0, w * sc, h * sc, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    if (this.tr2 > 0) {
      const px = new Uint8Array(4);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.readPixels((w * sc) >> 1, (h * sc) >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      const fb = gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, t.fbo);
      const st2 = gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER);
      self.postMessage({ type: 'log', text: `[present] canvas ${w * sc}x${h * sc} center ${[...px]} err ${gl.getError()} fbo status ${st2 === gl.FRAMEBUFFER_COMPLETE} target ${t.w}x${t.h} y${yoff}` });
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.cur ? this.cur.fbo : null);
    return this.canvas.transferToImageBitmap();
  }

  takeStats() {
    const s = this.stats;
    this.stats = { draws: 0, tris: 0, programs: 0, texUploads: 0, flushes: 0, presents: 0, misses: 0, glMs: 0 };
    s.programsTotal = this.programs.size; s.targets = this.targets.size; s.textures = this.textures.size;
    return s;
  }
}
