// NativeScript Canvas host for replay.cjs (MIT): canvasnative.node from @nativescript/canvas
// 3.0.25 platforms/windows/x64) as a WebGL2 host in plain Node: a headless panel, an NSCCanvas
// on it, a WebGL2 context the way its napi-host.js makes one. createContext(w, h, attrs)
// mirrors @kmamal/gl's, so replay.cjs can run on either (X3_HOST=nsc).
const path = require('path');
// NSC_DIR picks another build (3.0.27 in nsc27, 3.0.28 in nsc28); the default stays the 3.0.25 one.
const m = require(path.join(__dirname, process.env.NSC_DIR || 'node_modules/@nativescript/canvas/platforms/windows/x64', 'canvasnative.node'));
globalThis.CanvasModule = m;

// Offscreen, as its own tests make one (crates/canvas-napi/__test__/webgl-extensions.test.mjs):
// no panel, ANGLE on D3D11 underneath. The drawing buffer can't be resized afterwards, so the
// replay creates it at the size the capture ends up at.
function createContext(w, h, a = {}) {
  const gl = m.createWebGL2Context(
    {
      version: 2,
      alpha: a.alpha !== false,
      antialias: a.antialias !== false,
      depth: a.depth !== false,
      stencil: !!a.stencil,
      premultipliedAlpha: a.premultipliedAlpha !== false,
      preserveDrawingBuffer: !!a.preserveDrawingBuffer,
      powerPreference: 1,
    },
    w,
    h,
  );
  if (!gl) throw new Error('createWebGL2Context returned null');
  return gl;
}
module.exports = { createContext, module: m };

if (require.main === module) {
  const gl = createContext(64, 64, {});
  const out = {
    adapter: m.__d3dAdapterInfo(),
    drawingBuffer: [gl.drawingBufferWidth, gl.drawingBufferHeight],
    methods: Object.getOwnPropertyNames(Object.getPrototypeOf(gl)).length,
  };
  try {
    out.version = gl.getParameter(gl.VERSION ?? 0x1f02);
  } catch (e) {
    out.version = 'err ' + e.message;
  }
  try {
    out.renderer = gl.getParameter(0x1f01);
  } catch (e) {
    out.renderer = 'err ' + e.message;
  }
  try {
    const d = gl.getExtension('WEBGL_debug_renderer_info');
    out.unmasked = d && gl.getParameter(0x9246);
  } catch (e) {
    out.unmasked = 'err ' + e.message;
  }
  try {
    out.extensions = gl.getSupportedExtensions();
  } catch (e) {
    out.extensions = 'err ' + e.message;
  }
  // The extensions the 3.0.27 release notes name, and the ones still expected absent.
  out.getExtension = {};
  for (const n of [
    'EXT_texture_compression_bptc',
    'WEBGL_compressed_texture_s3tc_srgb',
    'WEBGL_multi_draw',
    'EXT_disjoint_timer_query_webgl2',
    'WEBGL_compressed_texture_astc',
    'WEBGL_debug_renderer_info',
    'WEBGL_clip_cull_distance',
  ]) {
    try {
      const e = gl.getExtension(n);
      out.getExtension[n] = e
        ? Object.getOwnPropertyNames(Object.getPrototypeOf(e)).filter((k) => k !== 'constructor')
            .length + ' members'
        : null;
    } catch (e) {
      out.getExtension[n] = 'err ' + e.message;
    }
  }
  try {
    out.compressedFormats = Array.from(gl.getParameter(0x86a3) || []).map(
      (f) => '0x' + f.toString(16),
    );
  } catch (e) {
    out.compressedFormats = 'err ' + e.message;
  }
  // N3: does a null argument still throw instead of raising a GL error?
  try {
    gl.bindTexture(0x0de1, null);
    gl.bindBuffer(0x8892, null);
    gl.bindFramebuffer(0x8d40, null);
    gl.uniform1i(null, 0);
    out.nullArgs = 'ok, glError ' + gl.getError();
  } catch (e) {
    out.nullArgs = 'throws: ' + e.message;
  }
  // N3 as the replay hit it: three.js passing a null internal format to texStorage2D.
  try {
    const t = gl.createTexture();
    gl.bindTexture(0x0de1, t);
    gl.texStorage2D(0x0de1, 1, null, 4, 4);
    out.nullFormat = 'ok, glError 0x' + gl.getError().toString(16);
  } catch (e) {
    out.nullFormat = 'throws: ' + e.message;
  }
  // 3.0.28 (#339): the other throws seen in the 3.0.27 replay, and WebIDL conversions.
  for (const [k, f] of Object.entries({
    nullLocationV: () => gl.uniform3fv(null, [1, 2, 3]),
    depthMaskNumber: () => gl.depthMask(0),
  }))
    try {
      f();
      out[k] = 'ok, glError 0x' + gl.getError().toString(16);
    } catch (e) {
      out[k] = 'throws: ' + e.message;
    }
  // N6: a BatchedMesh-style shader with gl_DrawID, after getExtension('WEBGL_multi_draw').
  try {
    gl.getExtension('WEBGL_multi_draw');
    const sh = (t, src) => {
      const s = gl.createShader(t);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return [s, gl.getShaderParameter(s, 0x8b81), gl.getShaderInfoLog(s)];
    };
    const [vs, vok, vlog] = sh(
      0x8b31,
      '#version 300 es\n#extension GL_ANGLE_multi_draw : require\nflat out int id;\nvoid main(){ id = gl_DrawID; gl_Position = vec4(0.0); }',
    );
    const [fs_, fok] = sh(
      0x8b30,
      '#version 300 es\nprecision highp float;\nflat in int id;\nout vec4 c;\nvoid main(){ c = vec4(float(id)); }',
    );
    const p = gl.createProgram();
    gl.attachShader(p, vs);
    gl.attachShader(p, fs_);
    gl.linkProgram(p);
    out.drawIdShader = vok && fok && gl.getProgramParameter(p, 0x8b82) ? 'links' : 'fails: ' + vlog;
  } catch (e) {
    out.drawIdShader = 'throws: ' + e.message;
  }
  // The drawing buffer: can it be resized after creation (canvas.width = …)?
  try {
    const before = [gl.drawingBufferWidth, gl.drawingBufferHeight];
    if (gl.canvas) (gl.canvas.width = 128), (gl.canvas.height = 96);
    out.resize = { before, after: [gl.drawingBufferWidth, gl.drawingBufferHeight], canvas: !!gl.canvas };
  } catch (e) {
    out.resize = 'throws: ' + e.message;
  }
  try {
    gl.clearColor(1, 0, 0, 1);
    gl.clear(0x4000);
    const px = new Uint8Array(4);
    gl.readPixels(1, 1, 1, 1, 0x1908, 0x1401, px);
    out.clearRead = Array.from(px);
  } catch (e) {
    out.clearRead = 'err ' + e.message;
  }
  console.log(JSON.stringify(out, null, 1));
}
