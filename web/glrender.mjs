// WebGL2 backend for the GE. The wasm core (gpu.cpp, record mode) does vertex decode/transform/cull/lighting and hands us
// screen-space triangles plus a per-batch state descriptor; this module draws them and manages framebuffers/textures.
export const FB = 512, BD = 24;
export const texKey = (d) => `${d[12]}|${d[13] & 0xffff}x${d[13] >>> 16}|${d[14]}|${d[16]}`;
const VS = `#version 300 es
layout(location=0) in vec4 a_pos; layout(location=1) in vec2 a_uv; layout(location=2) in vec4 a_col;
out vec2 v_uv; out vec4 v_col;
void main(){ float W=a_pos.w; vec3 n=vec3(a_pos.x/${FB}.0*2.0-1.0, a_pos.y/${FB}.0*2.0-1.0, (clamp(a_pos.z,0.0,65535.0)+0.5)/65536.0*2.0-1.0); gl_Position=vec4(n*W,W); v_uv=a_uv; v_col=a_col; }`;
const FS = `#version 300 es
precision highp float; precision highp int;
in vec2 v_uv; in vec4 v_col; out vec4 o;
uniform sampler2D uTex; uniform int uTexOn, uTexFunc, uTexAlpha, uDouble, uAFunc, uARef, uAMask, uATest; uniform vec3 uEnv; uniform vec2 uNorm;
bool cmp(int f,int a,int b){ if(f==0) return false; if(f==1) return true; if(f==2) return a==b; if(f==3) return a!=b; if(f==4) return a<b; if(f==5) return a<=b; if(f==6) return a>b; return a>=b; }
void main(){
  vec4 c=v_col;
  if(uTexOn==1){
    vec4 t=texture(uTex, v_uv*uNorm); vec3 rgb; float a=c.a;
    if(uTexFunc==0){ rgb=t.rgb*c.rgb; if(uTexAlpha==1) a=t.a*c.a; }
    else if(uTexFunc==1){ rgb = uTexAlpha==1 ? mix(c.rgb,t.rgb,t.a) : t.rgb; }
    else if(uTexFunc==2){ rgb=mix(c.rgb,uEnv,t.rgb); if(uTexAlpha==1) a=t.a*c.a; }
    else if(uTexFunc==3){ rgb=t.rgb; if(uTexAlpha==1) a=t.a; }
    else { rgb=c.rgb+t.rgb; if(uTexAlpha==1) a=t.a*c.a; }
    if(uDouble==1) rgb*=2.0;
    c=vec4(clamp(rgb,0.0,1.0),a);
  }
  if(uATest==1){ int av=int(floor(c.a*255.0+0.5)); if(!cmp(uAFunc, av&uAMask, uARef&uAMask)) discard; }
  o=c;
}`;
const BVS = `#version 300 es
layout(location=0) in vec2 p; void main(){ gl_Position=vec4(p,0.0,1.0); }`;
const BFS = `#version 300 es
precision highp float; out vec4 o; uniform sampler2D uSrc; uniform int uFlipRows;
void main(){ ivec2 q=ivec2(gl_FragCoord.xy); o=vec4(texelFetch(uSrc, ivec2(q.x, 271-q.y), 0).rgb,1.0); }`;

export class GLRenderer {
  constructor(canvas, core) {
    const gl = this.gl = canvas.getContext("webgl2", { antialias: false, depth: false, alpha: false, preserveDrawingBuffer: true, powerPreference: "high-performance" });
    if (!gl) throw new Error("WebGL2 unavailable");
    this.core = core; this.x = core.x; this.canvas = canvas; this.smooth = false;
    const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; };
    const prog = (v, f) => { const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, v)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, f)); gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p)); return p; };
    this.p = prog(VS, FS); this.bp = prog(BVS, BFS);
    this.u = {}; for (const n of ["uTex", "uTexOn", "uTexFunc", "uTexAlpha", "uDouble", "uAFunc", "uARef", "uAMask", "uATest", "uEnv", "uNorm"]) this.u[n] = gl.getUniformLocation(this.p, n);
    this.vao = gl.createVertexArray(); gl.bindVertexArray(this.vao);
    this.vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.vb);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 32, 16);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 32, 24);
    this.qvao = gl.createVertexArray(); gl.bindVertexArray(this.qvao); this.qb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.qb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.fbos = new Map(); this.texs = new Map(); this.cpuTex = null; this.stats = { batches: 0, tris: 0, texUploads: 0 };
    this.white = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.white); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    canvas.width = 480; canvas.height = 272;
    this.x.gpu_mode(1);
  }
  getFbo(addr) {
    let f = this.fbos.get(addr); if (f) return f; const gl = this.gl;
    const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, FB, FB, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const rb = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, rb); gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, FB, FB);
    const fbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0); gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
    gl.disable(gl.SCISSOR_TEST); gl.clearColor(0, 0, 0, 1); gl.clearDepth(1); gl.depthMask(true); gl.colorMask(true, true, true, true); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    f = { tex, fbo, rb }; this.fbos.set(addr, f); return f;
  }
  tex(bi, d) {
    const gl = this.gl, addr = d[12];
    const fb = this.fbos.get(addr); if (fb) return { gl: fb.tex, norm: 1 / FB, fbo: true };   // render-to-texture
    const key = texKey(d);
    const sum = this.x.gpu_texsum(bi); let e = this.texs.get(key);
    if (!e || e.sum !== sum) {
      const wh = this.x.gpu_decode(bi); if (!wh) return null;
      const tw = wh & 0xffff, th = wh >>> 16;
      if (!e) { e = { gl: gl.createTexture(), w: tw, h: th, sum: 0, key }; if (this.texs.size > 700) { for (const [k0, v0] of this.texs) { gl.deleteTexture(v0.gl); this.texs.delete(k0); if (this.texs.size < 500) break; } } this.texs.set(key, e); }
      gl.bindTexture(gl.TEXTURE_2D, e.gl);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, tw, th, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(this.x.memory.buffer, this.x.gpu_texout(), tw * th * 4));
      e.sum = sum; e.w = tw; e.h = th; this.stats.texUploads++;
    }
    return { gl: e.gl, norm: [1 / e.w, 1 / e.h], fbo: false };
  }
  flush() {
    const x = this.x, gl = this.gl, nb = x.gpu_nbatch(), nv = x.gpu_nvert(); this._nv = nv;
    if (!nb || !nv) { x.gpu_reset_batches(); return; }
    const bd = new Uint32Array(x.memory.buffer, x.gpu_bdesc(), nb * BD);
    gl.bindVertexArray(this.vao); gl.bindBuffer(gl.ARRAY_BUFFER, this.vb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(x.memory.buffer, x.gpu_vbuf(), nv * 8), gl.STREAM_DRAW);
    gl.useProgram(this.p); gl.uniform1i(this.u.uTex, 0); gl.viewport(0, 0, FB, FB); gl.enable(gl.SCISSOR_TEST);
    const DF = [gl.NEVER, gl.ALWAYS, gl.EQUAL, gl.NOTEQUAL, gl.LESS, gl.LEQUAL, gl.GREATER, gl.GEQUAL];
    const SF = [gl.DST_COLOR, gl.ONE_MINUS_DST_COLOR, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.DST_ALPHA, gl.ONE_MINUS_DST_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.DST_ALPHA, gl.ONE_MINUS_DST_ALPHA, gl.CONSTANT_COLOR];
    const DFc = [gl.SRC_COLOR, gl.ONE_MINUS_SRC_COLOR, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.DST_ALPHA, gl.ONE_MINUS_DST_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.DST_ALPHA, gl.ONE_MINUS_DST_ALPHA, gl.CONSTANT_COLOR];
    let curFb = -1;
    for (let b = 0; b < nb; b++) {
      const d = bd.subarray(b * BD, b * BD + BD), fl = d[2];
      if (curFb !== d[8]) { gl.bindFramebuffer(gl.FRAMEBUFFER, this.getFbo(d[8]).fbo); curFb = d[8]; }
      const x1 = d[10] & 0xffff, y1 = d[10] >>> 16, x2 = d[11] & 0xffff, y2 = d[11] >>> 16;
      gl.scissor(x1, y1, Math.max(0, x2 - x1 + 1), Math.max(0, y2 - y1 + 1));
      const clear = (fl & 2) !== 0, zf = d[3] & 15, af = (d[3] >>> 4) & 15, bs = (d[3] >>> 8) & 15, bdst = (d[3] >>> 12) & 15, beq = (d[3] >>> 16) & 15, tf = (d[3] >>> 20) & 15;
      if (clear && this._fullClear(d, nv, x1, y1, x2, y2)) { /* handled with gl.clear */ continue; }
      if (clear) {
        gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.ALWAYS); gl.depthMask((fl & 8) !== 0); const cc = (fl & 4) !== 0; gl.colorMask(cc, cc, cc, cc);
        gl.uniform1i(this.u.uTexOn, 0); gl.uniform1i(this.u.uATest, 0);
      } else {
        gl.colorMask(true, true, true, true);
        if (fl & 64) { gl.enable(gl.DEPTH_TEST); gl.depthFunc(DF[zf]); gl.depthMask((fl & 128) !== 0); } else { gl.disable(gl.DEPTH_TEST); gl.depthMask(false); }
        if (fl & 16) {
          gl.enable(gl.BLEND); const srcF = SF[Math.min(bs, 10)], dstF = DFc[Math.min(bdst, 10)];
          const fix = bs === 10 ? d[6] : d[7]; gl.blendColor((fix & 255) / 255, ((fix >>> 8) & 255) / 255, ((fix >>> 16) & 255) / 255, 1);
          gl.blendFuncSeparate(srcF, dstF, srcF === gl.CONSTANT_COLOR ? gl.ONE : srcF, dstF === gl.CONSTANT_COLOR ? gl.ZERO : dstF);
          gl.blendEquation(beq === 1 ? gl.FUNC_SUBTRACT : beq === 2 ? gl.FUNC_REVERSE_SUBTRACT : beq === 3 ? gl.MIN : beq === 4 ? gl.MAX : gl.FUNC_ADD);
        } else gl.disable(gl.BLEND);
        gl.uniform1i(this.u.uATest, (fl & 32) ? 1 : 0); gl.uniform1i(this.u.uAFunc, af); gl.uniform1i(this.u.uARef, d[4] & 255); gl.uniform1i(this.u.uAMask, (d[4] >>> 8) & 255);
        let texOn = 0;
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.white);
        if (fl & 1) {
          let t = this.tex(b, d);
          if (t && t.fbo && d[12] === d[8]) t = null;   // sampling the buffer being drawn to (feedback): skip
          if (t) {
            texOn = 1; gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, t.gl);
            const lin = this.smooth && (fl & 1024) !== 0 || t.fbo && (fl & 1024) !== 0, filt = lin ? gl.LINEAR : gl.NEAREST;
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, (fl & 2048) ? gl.CLAMP_TO_EDGE : gl.REPEAT); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, (fl & 4096) ? gl.CLAMP_TO_EDGE : gl.REPEAT);
            if (t.fbo) gl.uniform2f(this.u.uNorm, t.norm, t.norm); else gl.uniform2f(this.u.uNorm, t.norm[0], t.norm[1]);
            gl.uniform1i(this.u.uTexFunc, tf); gl.uniform1i(this.u.uTexAlpha, (fl & 512) ? 1 : 0); gl.uniform1i(this.u.uDouble, (fl & 256) ? 1 : 0);
            const e = d[5]; gl.uniform3f(this.u.uEnv, (e & 255) / 255, ((e >>> 8) & 255) / 255, ((e >>> 16) & 255) / 255);
          }
        }
        gl.uniform1i(this.u.uTexOn, texOn);
      }
      gl.drawArrays(gl.TRIANGLES, d[0], d[1]); this.stats.tris += d[1] / 3;
    }
    this.stats.batches += nb; gl.colorMask(true, true, true, true); gl.depthMask(true);
    x.gpu_reset_batches();
  }
  _fullClear(d, nv, x1, y1, x2, y2) {
    // clear-mode batches are axis-aligned rects (6 verts each): clear each rect's bbox with a scissored gl.clear
    const gl = this.gl, vb = new Float32Array(this.x.memory.buffer, this.x.gpu_vbuf(), this._nv * 8), u32 = new Uint32Array(vb.buffer, vb.byteOffset, vb.length), vs = d[0], vc = d[1], fl = d[2];
    if (!(fl & 12)) return true;
    gl.enable(gl.SCISSOR_TEST);
    gl.colorMask(true, true, true, true); gl.depthMask(true);
    for (let q = 0; q + 6 <= vc; q += 6) {
      let mnx = 1e9, mny = 1e9, mxx = -1e9, mxy = -1e9;
      for (let i = 0; i < 6; i++) { const o = (vs + q + i) * 8, px = vb[o], py = vb[o + 1]; if (px < mnx) mnx = px; if (px > mxx) mxx = px; if (py < mny) mny = py; if (py > mxy) mxy = py; }
      const cx1 = Math.max(x1, Math.round(mnx)), cy1 = Math.max(y1, Math.round(mny)), cx2 = Math.min(x2 + 1, Math.round(mxx)), cy2 = Math.min(y2 + 1, Math.round(mxy));
      if (cx2 <= cx1 || cy2 <= cy1) continue;
      gl.scissor(cx1, cy1, cx2 - cx1, cy2 - cy1);
      const o = (vs + q) * 8, z = vb[o + 2], col = u32[o + 6]; let mask = 0;
      if (fl & 4) { gl.clearColor((col & 255) / 255, ((col >>> 8) & 255) / 255, ((col >>> 16) & 255) / 255, ((col >>> 24) & 255) / 255); mask |= gl.COLOR_BUFFER_BIT; }
      if (fl & 8) { gl.clearDepth((Math.min(65535, Math.max(0, z)) + 0.5) / 65536); mask |= gl.DEPTH_BUFFER_BIT; }
      if (mask) gl.clear(mask);
    }
    return true;
  }
  _blit(srcTex) {
    const gl = this.gl; gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.viewport(0, 0, 480, 272); gl.colorMask(true, true, true, true);
    gl.useProgram(this.bp); gl.bindVertexArray(this.qvao); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, srcTex); gl.uniform1i(gl.getUniformLocation(this.bp, "uSrc"), 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  present(addr) {
    this.flush(); const f = this.fbos.get(addr >>> 0); if (!f) return false;
    this._blit(f.tex); return true;
  }
  presentCpu(rgba) {   // rgba: Uint32Array 480x272 (r | g<<8 | b<<16 | a<<24)
    const gl = this.gl;
    if (!this.cpuTex) { this.cpuTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.cpuTex); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 480, 272, 0, gl.RGBA, gl.UNSIGNED_BYTE, null); }
    gl.bindTexture(gl.TEXTURE_2D, this.cpuTex); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 480, 272, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength));
    this._blit(this.cpuTex);
  }
}
