// Recorder for the repro (MIT), from a larger test harness.
// Always: inpage.js (backend + frame times). In capture mode, a WebGL2 call recorder:
//   calls.jsonl  one JSON array per call: [ctx, method, args, ret?] or a marker object
//   blobs.bin    typed-array and image payloads, referenced as {t, b:[offset, length]}
//   snap-<k>.rgba + marker {snap}: the default framebuffer read back right after the frame
//   that drew it, so the Node replay can be compared pixel for pixel.
const fs = require('fs');
const path = require('path');
const { ipcRenderer } = require('electron');

const argOf = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').slice(k.length + 3);
const OUT = argOf('x3-out');
const MODE = argOf('x3-mode');
// Extensions to hide from the page (the native host's missing set), so the capture is the
// call stream the page would issue there.
const HIDE = new Set(argOf('x3-hide').split(',').filter(Boolean));
const SNAPS = argOf('x3-snaps').split(',').filter(Boolean).map(Number);
const send = (msg) => ipcRenderer.send('x3', msg);

window.__x3Sink = (msg) => {
  if (msg.type === 'perf') {
    fs.writeFileSync(path.join(OUT, 'perf.json'), JSON.stringify(msg.summary, null, 1));
    if (MODE === 'perf') send({ type: 'finish', code: 0 });
  }
};
// inpage.js is plain browser code shared with the Chrome run.
new Function(fs.readFileSync(path.join(__dirname, 'inpage.js'), 'utf8'))();

const t0 = performance.now();
if (MODE === 'shot') {
  SNAPS.forEach((s, i) =>
    setTimeout(() => {
      send({ type: 'shot', name: `t${s}` });
      if (i === SNAPS.length - 1) setTimeout(() => send({ type: 'finish', code: 0 }), 1500);
    }, s * 1000),
  );
}
if (MODE === 'capture') installRecorder();

function installRecorder() {
  const callsFd = fs.openSync(path.join(OUT, 'calls.jsonl'), 'w');
  const blobFd = fs.openSync(path.join(OUT, 'blobs.bin'), 'w');
  let blobPos = 0;
  let lines = [];
  let recording = true;
  const flush = () => {
    if (lines.length) fs.writeSync(callsFd, lines.join('\n') + '\n');
    lines = [];
  };
  const ids = new WeakMap();
  let nextId = 1;
  const idOf = (o) => {
    let i = ids.get(o);
    if (!i) ids.set(o, (i = nextId++));
    return i;
  };
  const TA = {
    Float32Array: 'f32',
    Uint8Array: 'u8',
    Uint8ClampedArray: 'u8c',
    Int8Array: 'i8',
    Uint16Array: 'u16',
    Int16Array: 'i16',
    Uint32Array: 'u32',
    Int32Array: 'i32',
    Float64Array: 'f64',
    DataView: 'u8',
  };
  const blob = (view) => {
    const b = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
    fs.writeSync(blobFd, b);
    const r = [blobPos, b.length];
    blobPos += b.length;
    return r;
  };
  // Image sources are captured as the GPU received them: uploaded into a scratch WebGL2
  // context with the page context's own unpack state (flip, premultiply, colour-space
  // conversion), read back. The replay uploads those bytes with flip and premultiply off
  // (tagged as an ImageBitmap, which the binding never flips or premultiplies).
  const unpack = { flip: false, premult: false, conv: 0x9244 };
  let scratch = null;
  const imagePixels = (a) => {
    let w, h;
    if (a instanceof ImageData) {
      w = a.width;
      h = a.height;
    } else if (a instanceof HTMLImageElement) {
      w = a.naturalWidth;
      h = a.naturalHeight;
    } else if (a instanceof HTMLVideoElement) {
      w = a.videoWidth;
      h = a.videoHeight;
    } else if (typeof VideoFrame !== 'undefined' && a instanceof VideoFrame) {
      w = a.displayWidth;
      h = a.displayHeight;
    } else if (typeof a.width === 'number' && typeof a.height === 'number') {
      w = a.width;
      h = a.height;
    } else return null;
    if (!scratch) {
      const g = new OffscreenCanvas(1, 1).getContext('webgl2');
      scratch = { g, tex: g.createTexture(), fb: g.createFramebuffer() };
    }
    const { g, tex, fb } = scratch;
    g.bindTexture(g.TEXTURE_2D, tex);
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, unpack.flip);
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, unpack.premult);
    g.pixelStorei(g.UNPACK_COLORSPACE_CONVERSION_WEBGL, unpack.conv);
    g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, g.RGBA, g.UNSIGNED_BYTE, a);
    g.bindFramebuffer(g.FRAMEBUFFER, fb);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, tex, 0);
    const px = new Uint8Array(w * h * 4);
    g.readPixels(0, 0, w, h, g.RGBA, g.UNSIGNED_BYTE, px);
    return { img: [w, h], bm: 1, raw: 1, kind: a.constructor.name, b: blob(px) };
  };
  const enc = (a) => {
    if (a === null) return null;
    if (a === undefined) return { u: 1 };
    const t = typeof a;
    if (t === 'number') return Number.isFinite(a) ? a : { n: String(a) };
    if (t === 'boolean' || t === 'string') return a;
    if (ArrayBuffer.isView(a)) {
      const k = TA[a.constructor.name] || 'u8';
      if (
        a.length <= 64 &&
        a.constructor.name !== 'DataView' &&
        !(a instanceof Float32Array && a.some((v) => !Number.isFinite(v)))
      ) {
        return { t: k, v: Array.from(a) };
      }
      return { t: k, b: blob(a) };
    }
    if (a instanceof ArrayBuffer) return { t: 'u8', b: blob(new Uint8Array(a)) };
    if (Array.isArray(a)) return { arr: a.map(enc) };
    if (ids.has(a)) return { o: ids.get(a) };
    const img = imagePixels(a);
    if (img) return img;
    return { unk: Object.prototype.toString.call(a) };
  };
  // Calls that only read state: not recorded (the replay doesn't need them).
  const SKIP = new Set(
    (
      'getParameter getError getShaderParameter getProgramParameter getShaderInfoLog ' +
      'getProgramInfoLog getShaderSource getActiveAttrib getActiveUniform getActiveUniforms getActiveUniformBlockName ' +
      'getActiveUniformBlockParameter getContextAttributes getSupportedExtensions isContextLost ' +
      'getQuery getSyncParameter getBufferParameter getTexParameter getFramebufferAttachmentParameter ' +
      'getRenderbufferParameter getInternalformatParameter getShaderPrecisionFormat getUniform getVertexAttrib ' +
      'getVertexAttribOffset isBuffer isEnabled isFramebuffer isProgram isQuery isRenderbuffer isSampler isShader ' +
      'isSync isTexture isTransformFeedback isVertexArray checkFramebufferStatus getIndexedParameter ' +
      'getSamplerParameter getTransformFeedbackVarying getAttachedShaders getTranslatedShaderSource'
    ).split(' '),
  );
  // getQueryParameter is recorded with its result: the page's own GPU frame timer, so a replay
  // can set the recording host's GPU time beside its own.
  const RET_NUM = new Set([
    'getAttribLocation',
    'getUniformBlockIndex',
    'getFragDataLocation',
    'getQueryParameter',
  ]);
  // Slice bufferData/bufferSubData sources to the bytes actually used (three passes whole
  // arrays with srcOffset/length for its update ranges).
  const sliceSrc = (args, srcIdx) => {
    const src = args[srcIdx];
    if (!ArrayBuffer.isView(src) || args.length <= srcIdx + 1) return args;
    const off = args[srcIdx + 1] || 0;
    const len = args[srcIdx + 2] || src.length - off;
    const a = args.slice(0, srcIdx);
    a.push(src.subarray(off, off + len));
    return a;
  };
  const ctxs = [];
  let callsInCb = 0;
  const record = (ctxId, name, args, ret, ext) => {
    if (!recording) return;
    if (name === 'bufferSubData') args = sliceSrc(args, 2);
    else if (name === 'bufferData' && ArrayBuffer.isView(args[1]) && args.length > 3) {
      const usage = args[2];
      args = sliceSrc([args[0], args[1], args[3], args[4]], 1);
      args = [args[0], args[1], usage];
    }
    const e = [ctxId, ext ? `${ext}.${name}` : name, args.map(enc)];
    if (ret !== undefined && ret !== null && typeof ret === 'object') e.push({ o: idOf(ret) });
    else if (RET_NUM.has(name)) e.push(ret);
    lines.push(JSON.stringify(e));
    callsInCb++;
    if (lines.length > 20000) flush();
  };
  const P = WebGL2RenderingContext.prototype;
  const wrap = (gl, ctxId) => {
    for (const name of Object.getOwnPropertyNames(P)) {
      const d = Object.getOwnPropertyDescriptor(P, name);
      if (typeof d.value !== 'function' || name === 'constructor') continue;
      const orig = d.value;
      gl[name] = function (...args) {
        if (name === 'getSupportedExtensions')
          return orig.apply(gl, args).filter((x) => !HIDE.has(x));
        if (name === 'pixelStorei') {
          if (args[0] === 0x9240) unpack.flip = !!args[1];
          if (args[0] === 0x9241) unpack.premult = !!args[1];
          if (args[0] === 0x9243) unpack.conv = args[1];
        }
        const r = orig.apply(gl, args);
        if (name === 'getExtension') {
          if (HIDE.has(args[0])) return null;
          if (r) {
            wrapExt(r, args[0], ctxId);
            record(ctxId, name, args, r);
          }
        } else if (!SKIP.has(name)) record(ctxId, name, args, r);
        return r;
      };
    }
  };
  const wrapped = new WeakSet();
  const wrapExt = (ext, extName, ctxId) => {
    if (wrapped.has(ext)) return;
    wrapped.add(ext);
    const proto = Object.getPrototypeOf(ext);
    for (const name of Object.getOwnPropertyNames(proto)) {
      const d = Object.getOwnPropertyDescriptor(proto, name);
      if (typeof d.value !== 'function' || name === 'constructor') continue;
      const orig = d.value;
      ext[name] = function (...args) {
        const r = orig.apply(ext, args);
        if (!/^(get|is)/.test(name)) record(ctxId, name, args, r, extName);
        return r;
      };
    }
  };
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    const fresh = !this.__x3ctx;
    const gl = getContext.call(this, type, attrs);
    if (gl && type === 'webgl2' && fresh) {
      const id = ctxs.length + 1;
      this.__x3ctx = id;
      ctxs.push({ id, gl, w: 0, h: 0 });
      lines.push(
        JSON.stringify({
          ctx: id,
          attrs: { ...(attrs || {}), ...gl.getContextAttributes() },
          w: gl.drawingBufferWidth,
          h: gl.drawingBufferHeight,
        }),
      );
      wrap(gl, id);
    }
    return gl;
  };

  let pending = [...SNAPS];
  const SNAP_FROM_FIRST = argOf('x3-snapfrom') === 'first';
  let tFirst = 0;
  let frame = 0;
  const snap = (c, name) => {
    const gl = c.gl;
    const w = gl.drawingBufferWidth;
    const h = gl.drawingBufferHeight;
    const px = new Uint8Array(w * h * 4);
    const rfb = P.getParameter.call(gl, gl.READ_FRAMEBUFFER_BINDING);
    const pbo = P.getParameter.call(gl, gl.PIXEL_PACK_BUFFER_BINDING);
    const align = P.getParameter.call(gl, gl.PACK_ALIGNMENT);
    P.bindFramebuffer.call(gl, gl.READ_FRAMEBUFFER, null);
    P.bindBuffer.call(gl, gl.PIXEL_PACK_BUFFER, null);
    P.pixelStorei.call(gl, gl.PACK_ALIGNMENT, 4);
    P.readPixels.call(gl, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    P.bindFramebuffer.call(gl, gl.READ_FRAMEBUFFER, rfb);
    P.bindBuffer.call(gl, gl.PIXEL_PACK_BUFFER, pbo);
    P.pixelStorei.call(gl, gl.PACK_ALIGNMENT, align);
    fs.writeFileSync(path.join(OUT, `snap-${name}.rgba`), Buffer.from(px.buffer));
    lines.push(JSON.stringify({ snap: name, ctx: c.id, w, h }));
  };
  const rAF = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) =>
    rAF((t) => {
      if (recording) {
        for (const c of ctxs) {
          const w = c.gl.drawingBufferWidth;
          const h = c.gl.drawingBufferHeight;
          if (w !== c.w || h !== c.h) {
            c.w = w;
            c.h = h;
            lines.push(JSON.stringify({ rs: c.id, w, h }));
          }
        }
      }
      callsInCb = 0;
      cb(t);
      if (!recording || callsInCb < 50) return;
      frame++;
      lines.push(JSON.stringify({ f: frame }));
      // --x3-snapfrom=first: snap times count from the first frame drawn (a page whose shaders
      // take minutes to compile on a cold cache), not from page start.
      if (frame === 1) tFirst = performance.now();
      const now = (performance.now() - (SNAP_FROM_FIRST ? tFirst : t0)) / 1000;
      if (pending.length && now >= pending[0]) {
        const s = pending.shift();
        const main = ctxs.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a));
        snap(main, `t${s}`);
        send({ type: 'shot', name: `t${s}` });
        if (!pending.length) {
          recording = false;
          flush();
          fs.closeSync(callsFd);
          fs.closeSync(blobFd);
          fs.writeFileSync(
            path.join(OUT, 'capture.json'),
            JSON.stringify({
              frames: frame,
              blobBytes: blobPos,
              contexts: ctxs.map((c) => ({ id: c.id, w: c.w, h: c.h })),
            }),
          );
          send({ type: 'finish', code: 0 });
        }
      }
      flush();
    });
}
