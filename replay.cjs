// WebGL2 call-stream replay (MIT). Replays a recorded stream on @kmamal/gl or, with X3_HOST=nsc, on NativeScript Canvas.
// native host: Node + @kmamal/gl (ANGLE, D3D11 on Windows). Every call runs, every GL error
// and exception is counted by method, every shader compile/link is checked, and each
// snapshot frame is read back and diffed against Electron's own read-back.
//   node replay.cjs <capture dir>      → <dir>/replay.json, replay-<snap>.png, diff-<snap>.png
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');
const { PNG } = require('pngjs');
// X3_HOST=nsc: NativeScript Canvas's Windows module instead of @kmamal/gl (nsc-host.cjs).
const NSC = process.env.X3_HOST === 'nsc' || process.argv.includes('--nsc');
const createContext = NSC ? require('./nsc-host.cjs').createContext : require('@kmamal/gl');
const native = NSC
  ? null
  : require(path.join(path.dirname(require.resolve('@kmamal/gl')), 'dist', 'webgl.node'));

const dir = path.resolve(process.argv[2]);
const blobFd = fs.openSync(path.join(dir, 'blobs.bin'), 'r');
// NSC_DIR=nsc27 / nsc28 is NativeScript Canvas 3.0.27 / 3.0.28 (nsc-host.cjs); each gets its own suffix.
const NSC_N = /^nsc(\d+)$/.exec(process.env.NSC_DIR || '')?.[1];
const NSC_VER = NSC_N ? `3.0.${NSC_N}` : require('@nativescript/canvas/package.json').version;
const PASS_TIMERS = !!process.env.X3_PASS_TIMERS; // GPU time per render pass (see passTimer)
// X3_PROFILE=1: CPU time inside the binding per method (and per frame), the decode and file
// reading left out. X3_NO_GETERROR=1: skip the getError after every call.
const PROFILE = !!process.env.X3_PROFILE || process.argv.includes('--profile');
const CHECK_ERRORS = !process.env.X3_NO_GETERROR;
const prof = new Map();
let callMsInFrame = 0;
const callMsPerFrame = [];
// Where the rest of the frame goes: decoding the recorded arguments, and garbage collection.
let decodeMs = 0;
const gcMs = { total: 0, byKind: {}, n: 0 };
if (PROFILE) {
  const { PerformanceObserver, constants } = require('perf_hooks');
  const kinds = {
    [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
    [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
    [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
    [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb',
  };
  new PerformanceObserver((l) => {
    for (const e of l.getEntries()) {
      const k = kinds[e.detail?.kind] || 'other';
      gcMs.total += e.duration;
      gcMs.n++;
      gcMs.byKind[k] = (gcMs.byKind[k] || 0) + e.duration;
    }
  }).observe({ entryTypes: ['gc'] });
}
const OUT_SUFFIX =
  (NSC ? (NSC_N ? `-nsc${NSC_N}` : '-nsc') : '') +
  (PASS_TIMERS ? '-passes' : '') +
  (process.env.X3_HIDE_EXT ? '-hide' : '') +
  (PROFILE ? '-prof' : '') +
  (CHECK_ERRORS ? '' : '-noerr') +
  (process.env.X3_SYNC_READ ? '-sync' : '') +
  (process.env.X3_SUFFIX || '');
const TA = {
  f32: Float32Array,
  u8: Uint8Array,
  u8c: Uint8ClampedArray,
  i8: Int8Array,
  u16: Uint16Array,
  i16: Int16Array,
  u32: Uint32Array,
  i32: Int32Array,
  f64: Float64Array,
};

const T_START = performance.now();
const report = {
  host: null,
  calls: 0,
  draws: 0,
  frames: 0,
  frameMs: [],
  errors: {},
  exceptions: {},
  missingObjects: 0,
  shaders: { compiled: 0, failed: 0, unique: 0, failures: [] },
  programs: { linked: 0, failed: 0, failures: [] },
  extensionsRequested: {},
  extensionsMissing: {},
  features: {
    compressedFormats: {},
    texFormats: {},
    renderbufferFormats: {},
    depthTextures: 0,
    maxDrawBuffers: 0,
    drawBuffersCalls: 0,
    bufferSubDataCalls: 0,
    bufferSubDataBytes: 0,
    instancedDraws: 0,
    multiDrawCalls: 0,
    multiDrawEmulated: 0,
    timerQueries: 0,
    timerQueriesSkipped: 0,
    texImage3D: 0,
    blits: 0,
    readPixels: 0,
    fences: 0,
    vertexAttribIPointer: 0,
    samplers: 0,
    uniformBlocks: 0,
    imageUploads: 0,
    attribRemaps: 0,
    perFrameBufferBytes: [],
  },
  snaps: [],
};
const seenSources = new Set();
const bump = (o, k, n = 1) => (o[k] = (o[k] || 0) + n);
const hex = (n) => '0x' + Number(n).toString(16).toUpperCase();

function readBlob([off, len]) {
  const b = new Uint8Array(len);
  fs.readSync(blobFd, b, 0, len, off);
  return b;
}

let objs = new Map();
const ctxs = new Map(); // id -> { gl, exts: Map }
function dec(a) {
  if (a === null || typeof a !== 'object') return a;
  if (a.u) return undefined;
  if (a.n) return Number(a.n);
  if (a.arr) return a.arr.map(dec);
  if (a.o !== undefined) {
    if (!objs.has(a.o)) report.missingObjects++;
    return objs.get(a.o) ?? null;
  }
  if (a.img) {
    report.features.imageUploads++;
    const data = new Uint8ClampedArray(readBlob(a.b).buffer);
    const img = { width: a.img[0], height: a.img[1], data };
    if (a.bm) Object.defineProperty(img, Symbol.toStringTag, { value: 'ImageBitmap' });
    return img;
  }
  if (a.t) {
    const T = TA[a.t];
    if (a.v) return new T(a.v);
    const bytes = readBlob(a.b);
    return new T(bytes.buffer, 0, bytes.byteLength / T.BYTES_PER_ELEMENT);
  }
  if (a.unk) {
    bump(report.exceptions, 'unknown arg ' + a.unk);
    return null;
  }
  return a;
}

// Pre-pass: attribute locations three asked for after linking, bound before linking here so
// the replay's locations match the recording; which contexts drew at all.
// X3_SYNC_READ=1: read calls.jsonl with blocking reads on the main thread instead of a stream,
// so no libuv thread-pool work or event-loop turns sit between the calls.
const SYNC_READ = !!process.env.X3_SYNC_READ;
function* linesSync() {
  const fd = fs.openSync(path.join(dir, 'calls.jsonl'), 'r');
  const buf = Buffer.alloc(8 << 20);
  let rest = '';
  for (;;) {
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (!n) break;
    const parts = (rest + buf.toString('utf8', 0, n)).split('\n');
    rest = parts.pop();
    for (const l of parts) if (l) yield JSON.parse(l);
  }
  if (rest) yield JSON.parse(rest);
  fs.closeSync(fd);
}
async function* lines() {
  if (SYNC_READ) {
    yield* linesSync();
    return;
  }
  const rl = readline.createInterface({
    input: fs.createReadStream(path.join(dir, 'calls.jsonl')),
    crlfDelay: Infinity,
  });
  for await (const l of rl) if (l) yield JSON.parse(l);
}

async function main() {
  const attribs = new Map(); // progId -> [[name, loc]]
  const drewIn = new Set();
  const finalSize = new Map(); // ctx -> last drawing-buffer size (NSC can't resize)
  for await (const e of lines()) {
    if (!Array.isArray(e)) {
      if (e.rs !== undefined && e.w > 0) finalSize.set(e.rs, [e.w, e.h]);
      continue;
    }
    const [c, m, args, ret] = e;
    if (m === 'getAttribLocation' && ret >= 0) {
      const p = args[0].o;
      if (!attribs.has(p)) attribs.set(p, []);
      attribs.get(p).push([args[1], ret]);
    }
    if (/^draw/.test(m)) drewIn.add(c);
  }

  const rawGet = native
    ? native.WebGLRenderingContext.prototype.getParameter
    : function (p) {
        const d = this.getExtension('WEBGL_debug_renderer_info');
        return d && p === 0x1f01 ? this.getParameter(0x9246) : this.getParameter(p);
      };
  const blockRemap = new Map();
  let frameT = performance.now();
  let frameBufBytes = 0;

  for await (const e of lines()) {
    if (!Array.isArray(e)) {
      if (e.snap) {
        const c = ctxs.get(e.ctx);
        if (c) snapshot(c.gl, e);
      } else if (e.ctx !== undefined) {
        if (!drewIn.has(e.ctx)) continue;
        const a = e.attrs || {};
        const [w0, h0] = NSC && finalSize.has(e.ctx) ? finalSize.get(e.ctx) : [e.w, e.h];
        const gl = createContext(Math.max(1, w0), Math.max(1, h0), {
          createWebGL2Context: true,
          alpha: a.alpha,
          depth: a.depth,
          stencil: a.stencil,
          antialias: a.antialias,
          premultipliedAlpha: a.premultipliedAlpha,
          preserveDrawingBuffer: a.preserveDrawingBuffer,
        });
        if (!gl) throw new Error('no WebGL2 context');
        ctxs.set(e.ctx, {
          gl,
          exts: new Map(),
          resize: NSC ? { resize() {} } : gl.getExtension('STACKGL_resize_drawingbuffer'),
        });
        report.host = report.host || {
          renderer: rawGet.call(gl, 0x1f01),
          version: rawGet.call(gl, 0x1f02),
          webglExtensions: gl.getSupportedExtensions(),
          host: NSC ? `@nativescript/canvas ${NSC_VER} canvasnative.node` : '@kmamal/gl 10.0.0-6',
        };
      } else if (e.rs !== undefined) {
        const c = ctxs.get(e.rs);
        if (c) c.resize.resize(e.w, e.h);
      } else if (e.f !== undefined) {
        passTimer.frameEnd();
        report.frames++;
        const now = performance.now();
        report.frameMs.push(+(now - frameT).toFixed(2));
        if (PROFILE) (callMsPerFrame.push(callMsInFrame), (callMsInFrame = 0));
        report.features.perFrameBufferBytes.push(frameBufBytes);
        frameBufBytes = 0;
        frameT = now;
      }
      continue;
    }
    const [cid, m, rawArgs, ret] = e;
    const c = ctxs.get(cid);
    if (!c) continue;
    const gl = c.gl;
    report.calls++;
    let args;
    const td = PROFILE ? performance.now() : 0;
    try {
      args = rawArgs.map(dec);
      if (PROFILE) decodeMs += performance.now() - td;
    } catch (err) {
      bump(report.exceptions, `${m}: decode ${err.message}`);
      continue;
    }
    rawArgs.recorded = ret;
    let r;
    const tc = PROFILE ? performance.now() : 0;
    try {
      if (m.includes('.')) {
        const [extName, fn] = m.split('.');
        r = extCall(c, extName, fn, args);
      } else {
        r = call(c, m, args, rawArgs, attribs, blockRemap);
      }
    } catch (err) {
      bump(report.exceptions, `${m}: ${String(err.message).slice(0, 120)}`);
    }
    if (PROFILE) {
      const dt = performance.now() - tc;
      callMsInFrame += dt;
      const p = prof.get(m) || prof.set(m, { n: 0, ms: 0 }).get(m);
      p.n++;
      p.ms += dt;
    }
    if (ret && typeof ret === 'object' && ret.o !== undefined) objs.set(ret.o, r);
    if (m === 'bufferSubData' || m === 'bufferData') {
      const src = args[m === 'bufferData' ? 1 : 2];
      if (src && src.byteLength) frameBufBytes += src.byteLength;
    }
    if (CHECK_ERRORS) {
      const te = PROFILE ? performance.now() : 0;
      const err = gl.getError();
      if (PROFILE) {
        const dt = performance.now() - te;
        callMsInFrame += dt;
        const p = prof.get('getError') || prof.set('getError', { n: 0, ms: 0 }).get('getError');
        p.n++;
        p.ms += dt;
      }
      if (err) bump(report.errors, `${m} ${hex(err)}`);
    }
  }
  const sorted = [...report.frameMs].sort((a, b) => a - b);
  report.frameMsSummary = {
    median: sorted[sorted.length >> 1],
    p95: sorted[Math.floor(sorted.length * 0.95)],
    p99: sorted[Math.floor(sorted.length * 0.99)],
    callsPerFrame: Math.round(report.calls / Math.max(1, report.frames)),
    last60: report.frameMs.slice(-60),
  };
  delete report.frameMs;
  const pfb = report.features.perFrameBufferBytes;
  report.features.perFrameBufferBytes = {
    median: [...pfb].sort((a, b) => a - b)[pfb.length >> 1],
    max: Math.max(0, ...pfb),
  };
  report.shaders.unique = seenSources.size;
  const med = (a) => (a.length ? +[...a].sort((x, y) => x - y)[a.length >> 1].toFixed(3) : null);
  F.frameGpuMs = {
    replayMedian: med(F.frameGpuMs.replay),
    recordedMedian: med(F.frameGpuMs.recorded),
    replayN: F.frameGpuMs.replay.length,
    recordedN: F.frameGpuMs.recorded.length,
  };
  if (PASS_TIMERS) report.passes = passTimer.summary(med);
  if (PROFILE && callMsPerFrame.length) {
    const cs = [...callMsPerFrame].sort((a, b) => a - b);
    const total = [...prof.values()].reduce((a, p) => a + p.ms, 0);
    report.profile = {
      totals: {
        bindingMs: +total.toFixed(0),
        decodeMs: +decodeMs.toFixed(0),
        gcMs: +gcMs.total.toFixed(0),
        gcCount: gcMs.n,
        gcByKind: Object.fromEntries(
          Object.entries(gcMs.byKind).map(([k, v]) => [k, +v.toFixed(0)]),
        ),
        wallMs: +(performance.now() - T_START).toFixed(0),
        syncRead: SYNC_READ,
        cpuUserMs: Math.round(process.cpuUsage().user / 1000),
        cpuSystemMs: Math.round(process.cpuUsage().system / 1000),
      },
      bindingMsPerFrame: {
        median: +cs[cs.length >> 1].toFixed(2),
        p99: +cs[Math.floor(cs.length * 0.99)].toFixed(2),
      },
      // The methods that take the most time inside the binding, over the whole replay.
      top: [...prof.entries()]
        .sort((a, b) => b[1].ms - a[1].ms)
        .slice(0, 25)
        .map(([k, p]) => ({
          m: k,
          n: p.n,
          ms: +p.ms.toFixed(1),
          share: +((100 * p.ms) / total).toFixed(1),
          usPerCall: +((1000 * p.ms) / p.n).toFixed(2),
        })),
    };
  }
  fs.writeFileSync(path.join(dir, `replay${OUT_SUFFIX}.json`), JSON.stringify(report, null, 1));
  console.log(
    JSON.stringify(
      {
        calls: report.calls,
        draws: report.draws,
        frames: report.frames,
        errors: report.errors,
        exceptions: report.exceptions,
        shaders: report.shaders.failed,
        programs: report.programs.failed,
        snaps: report.snaps,
      },
      null,
      1,
    ),
  );
}

const F = report.features;
// X3_TRACE_SHADERS: the last link / first draw per program on disk before it runs (a native
// crash in ANGLE leaves no other trace), with that program's shader sources.
const drawnPrograms = new Set();
function trace(what, program) {
  if (!process.env.X3_TRACE_SHADERS) return;
  fs.appendFileSync(path.join(dir, 'trace.log'), what + '\n');
  if (program) {
    const gl = [...ctxs.values()][0].gl;
    const sh = gl.getAttachedShaders(program) || [];
    fs.writeFileSync(
      path.join(dir, 'last-program.glsl'),
      sh.map((x) => gl.getShaderSource(x)).join('\n//// ---- next shader ----\n'),
    );
  }
}
function call(c, m, args, rawArgs, attribs, blockRemap) {
  const gl = c.gl;
  switch (m) {
    case 'getExtension': {
      const name = args[0];
      bump(report.extensionsRequested, name);
      // X3_HIDE_EXT=a,b: the replay acts as if the host lacked them (three's fallbacks then run).
      const hidden = (process.env.X3_HIDE_EXT || '').split(',').includes(name);
      const ext = hidden ? null : gl.getExtension(name);
      if (!ext) bump(report.extensionsMissing, name);
      c.exts.set(name, ext);
      return ext || { missing: name };
    }
    case 'linkProgram': {
      const pid = rawArgs[0].o;
      for (const [name, loc] of attribs.get(pid) || []) {
        gl.bindAttribLocation(args[0], loc, name);
        F.attribRemaps++;
      }
      trace(`link ${pid} calls=${report.calls}`, args[0]);
      gl.linkProgram(args[0]);
      trace(`linked ${pid}`);
      if (gl.getProgramParameter(args[0], gl.LINK_STATUS)) report.programs.linked++;
      else {
        report.programs.failed++;
        if (report.programs.failures.length < 10)
          report.programs.failures.push(String(gl.getProgramInfoLog(args[0])).slice(0, 600));
      }
      return;
    }
    case 'shaderSource': {
      seenSources.add(crypto.createHash('sha1').update(args[1]).digest('hex'));
      // Without WEBGL_multi_draw, three.js compiles BatchedMesh shaders without the
      // extension (gl_DrawID becomes the _gl_DrawID uniform) and draws one range at a time:
      // the same here, so the replay is what the page would issue on this host.
      let src = args[1];
      if (
        !c.exts.get('WEBGL_multi_draw') &&
        src.includes('#extension GL_ANGLE_multi_draw : require')
      ) {
        src = src.replace('#extension GL_ANGLE_multi_draw : require', '');
        F.multiDrawShadersRewritten = (F.multiDrawShadersRewritten || 0) + 1;
      }
      // X3_STRIP_FACADE: drop the procedural facade block (facadeE4.ts), which overflows the
      // stack in this ANGLE build's D3D link (fixed in newer ANGLE), to test the rest.
      if (process.env.X3_STRIP_FACADE && src.includes('if (vFacA.y > 0.5) {')) {
        src = stripBlock(src, src.indexOf('if (vFacA.y > 0.5) {'));
        F.facadeStripped = (F.facadeStripped || 0) + 1;
      }
      return gl.shaderSource(args[0], src);
    }
    case 'useProgram':
      c.program = args[0];
      break;
    case 'compileShader': {
      // The last shader handed to ANGLE, on disk before it compiles (a native crash in the
      // compiler leaves no other trace).
      if (process.env.X3_TRACE_SHADERS)
        fs.writeFileSync(path.join(dir, 'last-shader.glsl'), String(gl.getShaderSource(args[0])));
      gl.compileShader(args[0]);
      if (gl.getShaderParameter(args[0], gl.COMPILE_STATUS)) report.shaders.compiled++;
      else {
        report.shaders.failed++;
        if (report.shaders.failures.length < 10)
          report.shaders.failures.push(String(gl.getShaderInfoLog(args[0])).slice(0, 600));
      }
      return;
    }
    case 'getUniformBlockIndex': {
      const r = gl.getUniformBlockIndex(...args);
      blockRemap.set(`${rawArgs[0].o}:${rawArgs[1]}`, r);
      F.uniformBlocks++;
      return r;
    }
    case 'uniformBlockBinding': {
      const idx = blockRemap.get(`${rawArgs[0].o}:${args[1]}`) ?? args[1];
      return gl.uniformBlockBinding(args[0], idx, args[2]);
    }
    case 'beginQuery':
    case 'endQuery':
      if (args[0] === 0x88bf) {
        F.timerQueries++;
        if (!c.exts.get('EXT_disjoint_timer_query_webgl2') || PASS_TIMERS) {
          F.timerQueriesSkipped++;
          return;
        }
      }
      break;
    case 'getQueryParameter': {
      // The page's frame timer: QUERY_RESULT is ns. Ours beside the recording host's.
      if (PASS_TIMERS || !c.exts.get('EXT_disjoint_timer_query_webgl2')) return rawRet(rawArgs);
      const r = gl.getQueryParameter(args[0], args[1]);
      if (args[1] === 0x8866) {
        F.frameGpuMs.replay.push(Number(r) / 1e6);
        const rec = rawArgs.recorded;
        if (typeof rec === 'number') F.frameGpuMs.recorded.push(rec / 1e6);
      }
      return r;
    }
    case 'bindFramebuffer':
      if (PASS_TIMERS && args[0] !== 0x8ca8) passTimer.pass(c, rawArgs[1]);
      break;
    case 'compressedTexImage2D':
    case 'compressedTexImage3D':
      bump(F.compressedFormats, hex(args[2]));
      break;
    case 'texStorage2D':
    case 'texStorage3D':
      bump(F.texFormats, `storage ${hex(args[2])}`);
      if ([0x81a5, 0x81a6, 0x8cac, 0x88f0, 0x8cad, 0x81a7].includes(args[2])) F.depthTextures++;
      break;
    case 'texImage2D':
      if (args.length >= 8) {
        bump(F.texFormats, `image ${hex(args[2])}/${hex(args[7])}`);
        if ([0x81a5, 0x81a6, 0x8cac, 0x88f0, 0x8cad].includes(args[2])) F.depthTextures++;
      } else bump(F.texFormats, `image ${hex(args[2])}/${hex(args[4])}`);
      break;
    case 'texImage3D':
      F.texImage3D++;
      break;
    case 'renderbufferStorage':
      bump(F.renderbufferFormats, hex(args[1]));
      break;
    case 'renderbufferStorageMultisample':
      bump(F.renderbufferFormats, `${hex(args[2])} x${args[1]}`);
      break;
    case 'drawBuffers':
      F.drawBuffersCalls++;
      F.maxDrawBuffers = Math.max(F.maxDrawBuffers, args[0].length);
      break;
    case 'bufferSubData':
      F.bufferSubDataCalls++;
      F.bufferSubDataBytes += args[2]?.byteLength || 0;
      break;
    case 'drawArraysInstanced':
    case 'drawElementsInstanced':
      F.instancedDraws++;
      break;
    case 'blitFramebuffer':
      F.blits++;
      break;
    case 'readPixels':
      F.readPixels++;
      break;
    case 'fenceSync':
      F.fences++;
      break;
    case 'vertexAttribIPointer':
      F.vertexAttribIPointer++;
      break;
    case 'createSampler':
      F.samplers++;
      break;
  }
  if (NSC && (m === 'texImage2D' || m === 'texSubImage2D')) {
    const src = args[args.length - 1];
    if (src && typeof src === 'object' && !ArrayBuffer.isView(src) && src.data)
      return nscImageUpload(gl, m, args, src);
  }
  if (/^draw/.test(m)) {
    report.draws++;
    passTimer.draw();
    if (c.program && !drawnPrograms.has(c.program)) {
      drawnPrograms.add(c.program);
      trace(`first draw ${m} calls=${report.calls}`, c.program);
      const r = gl[m](...args);
      gl.finish();
      trace(`drew ok`);
      return r;
    }
  }
  return gl[m](...args);
}

// NativeScript Canvas takes typed arrays, not ImageData-like objects: the captured bytes (as
// the GPU got them) go up as an array, flip and premultiply off, cut to the format's channels.
function nscImageUpload(gl, m, args, img) {
  const { width: w, height: h } = img;
  const six = m === 'texImage2D' ? args.length === 6 : args.length === 7;
  const format = six ? args[args.length - 3] : args[args.length - 3];
  const type = args[args.length - 2];
  const ch =
    { 0x1908: 4, 0x1907: 3, 0x8227: 2, 0x1903: 1, 0x8d99: 4, 0x8d98: 3, 0x8228: 2, 0x8d94: 1 }[
      format
    ] || 4;
  let data = new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
  if (ch !== 4) {
    const out = new Uint8Array(w * h * ch);
    for (let i = 0; i < w * h; i++) for (let k = 0; k < ch; k++) out[i * ch + k] = data[i * 4 + k];
    data = out;
  }
  if (type !== 0x1401) F.nscImageTypeMismatch = (F.nscImageTypeMismatch || 0) + 1;
  const flip = gl.getParameter(0x9240),
    pre = gl.getParameter(0x9241),
    align = gl.getParameter(0x0cf5);
  gl.pixelStorei(0x9240, false);
  gl.pixelStorei(0x9241, false);
  gl.pixelStorei(0x0cf5, 1);
  try {
    if (m === 'texImage2D') {
      const [t, lvl, ifmt] = args;
      if (six) gl.texImage2D(t, lvl, ifmt, w, h, 0, format, type, data);
      else gl.texImage2D(t, lvl, ifmt, args[3], args[4], args[5], format, type, data);
    } else {
      const [t, lvl, x, y] = args;
      if (six) gl.texSubImage2D(t, lvl, x, y, w, h, format, type, data);
      else gl.texSubImage2D(t, lvl, x, y, args[4], args[5], format, type, data);
    }
  } finally {
    gl.pixelStorei(0x9240, flip);
    gl.pixelStorei(0x9241, pre);
    gl.pixelStorei(0x0cf5, align);
  }
}

function stripBlock(src, start) {
  let depth = 0;
  for (let j = start; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(0, start) + src.slice(j + 1);
  }
  return src;
}

function extCall(c, extName, fn, args) {
  const gl = c.gl;
  const ext = c.exts.get(extName);
  if (extName === 'WEBGL_lose_context') return; // the features probe covers loss/restore
  if (extName === 'WEBGL_multi_draw') {
    F.multiDrawCalls++;
    // Ranges drawn: what the fallback issues as separate draws (the drawcount is the last arg).
    F.multiDrawRanges += args[args.length - 1] || 0;
    passTimer.draw();
    if (ext) {
      F.multiDrawNative++;
      return ext[fn](...args);
    }
    F.multiDrawEmulated++;
    report.draws++;
    return emulateMultiDraw(c, fn, args);
  }
  if (!ext) {
    bump(report.exceptions, `${extName}.${fn}: extension missing`);
    return;
  }
  return ext[fn](...args);
}

// three.js's own fallback when WEBGL_multi_draw is absent: one draw per range.
function emulateMultiDraw(c, fn, a) {
  const gl = c.gl;
  const p = c.program;
  c.drawIdLoc = c.drawIdLoc || new Map();
  if (p && !c.drawIdLoc.has(p)) c.drawIdLoc.set(p, gl.getUniformLocation(p, '_gl_DrawID'));
  const loc = p ? c.drawIdLoc.get(p) : null;
  const id = (i) => loc && gl.uniform1i(loc, i);
  if (fn === 'multiDrawArraysWEBGL') {
    const [mode, firsts, fo, counts, co, n] = a;
    for (let i = 0; i < n; i++)
      if (counts[co + i] > 0) (id(i), gl.drawArrays(mode, firsts[fo + i], counts[co + i]));
  } else if (fn === 'multiDrawElementsWEBGL') {
    const [mode, counts, co, type, offsets, oo, n] = a;
    for (let i = 0; i < n; i++)
      if (counts[co + i] > 0) (id(i), gl.drawElements(mode, counts[co + i], type, offsets[oo + i]));
  } else if (fn === 'multiDrawArraysInstancedWEBGL') {
    const [mode, firsts, fo, counts, co, inst, io, n] = a;
    for (let i = 0; i < n; i++)
      if (counts[co + i] > 0)
        (id(i), gl.drawArraysInstanced(mode, firsts[fo + i], counts[co + i], inst[io + i]));
  } else if (fn === 'multiDrawElementsInstancedWEBGL') {
    const [mode, counts, co, type, offsets, oo, inst, io, n] = a;
    for (let i = 0; i < n; i++)
      if (counts[co + i] > 0)
        (id(i),
          gl.drawElementsInstanced(mode, counts[co + i], type, offsets[oo + i], inst[io + i]));
  } else bump(report.exceptions, `WEBGL_multi_draw.${fn}: not emulated`);
}

function snapshot(gl, e) {
  const { w, h } = e;
  const px = new Uint8Array(w * h * 4);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  const ref = new Uint8Array(fs.readFileSync(path.join(dir, `snap-${e.snap}.rgba`)));
  const png = (data, file) => {
    const p = new PNG({ width: w, height: h });
    for (let y = 0; y < h; y++) {
      const src = (h - 1 - y) * w * 4;
      p.data.set(data.subarray(src, src + w * 4), y * w * 4);
      for (let x = 0; x < w; x++) p.data[y * w * 4 + x * 4 + 3] = 255;
    }
    fs.writeFileSync(path.join(dir, file), PNG.sync.write(p));
  };
  png(px, `replay${OUT_SUFFIX}-${e.snap}.png`);
  png(ref, `capture-${e.snap}.png`);
  const diff = new Uint8Array(w * h * 4);
  let sum = 0,
    sq = 0,
    over8 = 0,
    over32 = 0,
    max = 0;
  for (let i = 0; i < w * h; i++) {
    let d = 0;
    for (let k = 0; k < 3; k++) {
      const v = Math.abs(px[i * 4 + k] - ref[i * 4 + k]);
      sum += v;
      sq += v * v;
      d = Math.max(d, v);
    }
    if (d > 8) over8++;
    if (d > 32) over32++;
    max = Math.max(max, d);
    const g = Math.min(255, d * 8);
    diff[i * 4] = g;
    diff[i * 4 + 1] = g;
    diff[i * 4 + 2] = g;
  }
  png(diff, `diff${OUT_SUFFIX}-${e.snap}.png`);
  const mse = sq / (w * h * 3);
  const s = {
    snap: e.snap,
    w,
    h,
    meanAbs: +(sum / (w * h * 3)).toFixed(3),
    psnr: mse ? +(10 * Math.log10(65025 / mse)).toFixed(2) : Infinity,
    pctOver8: +((100 * over8) / (w * h)).toFixed(3),
    pctOver32: +((100 * over32) / (w * h)).toFixed(3),
    max,
  };
  report.snaps.push(s);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

F.multiDrawRanges = 0;
F.multiDrawNative = 0;
F.frameGpuMs = { replay: [], recorded: [] };

function rawRet(rawArgs) {
  return rawArgs.recorded;
}

// X3_PASS_TIMERS: one TIME_ELAPSED query per render pass (a run of draws between framebuffer
// binds), labelled "<index in frame>:<framebuffer id or screen>", read back a few frames late.
// The page's own frame query is dropped meanwhile (only one timer query can run at a time).
const passTimer = {
  gl: null,
  active: null,
  label: null,
  idx: 0,
  draws: 0,
  pending: [],
  results: new Map(), // label -> { ms: [], draws: [] }
  pass(c, fbRaw) {
    if (!c.exts.get('EXT_disjoint_timer_query_webgl2')) return;
    this.gl = c.gl;
    this.close();
    const gl = this.gl;
    const q = gl.createQuery();
    gl.beginQuery(0x88bf, q);
    this.active = q;
    this.label = `${this.idx++}:${fbRaw && fbRaw.o !== undefined ? 'fb' + fbRaw.o : 'screen'}`;
    this.draws = 0;
  },
  draw() {
    if (this.active) this.draws++;
  },
  close() {
    if (!this.active) return;
    this.gl.endQuery(0x88bf);
    this.pending.push([this.active, this.label, this.draws]);
    this.active = null;
  },
  frameEnd() {
    if (!this.gl) return;
    this.close();
    this.idx = 0;
    const gl = this.gl;
    while (this.pending.length) {
      const [q, label, draws] = this.pending[0];
      if (!gl.getQueryParameter(q, 0x8867)) break; // QUERY_RESULT_AVAILABLE
      if (!gl.getParameter(0x8fbb)) {
        // GPU_DISJOINT_EXT
        const r = this.results.get(label) || { ms: [], draws: [] };
        r.ms.push(Number(gl.getQueryParameter(q, 0x8866)) / 1e6);
        r.draws.push(draws);
        this.results.set(label, r);
      }
      gl.deleteQuery(q);
      this.pending.shift();
    }
  },
  summary(med) {
    const out = [];
    for (const [label, r] of this.results)
      if (r.ms.length > 20)
        out.push({
          pass: label,
          n: r.ms.length,
          gpuMsMedian: med(r.ms),
          drawsMedian: med(r.draws),
        });
    out.sort((a, b) => parseInt(a.pass) - parseInt(b.pass));
    return { perPass: out, sumOfMedians: +out.reduce((t, p) => t + p.gpuMsMedian, 0).toFixed(3) };
  },
};
