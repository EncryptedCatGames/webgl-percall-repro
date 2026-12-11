// Recorder for the repro (MIT), from a larger test harness.
// from the page's own context, and the rAF interval of every frame between the page's
// cp:perf "start" and "done" (the same clock in both hosts). Reports through
// window.__x3Sink(msg) when the host defines one; the result also stays in window.__x3.
(() => {
  const x3 = (window.__x3 = {
    renderer: null,
    frames: [],
    measuring: false,
    perf: null,
    summary: null,
  });
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    const ctx = getContext.call(this, type, attrs);
    if (ctx && type === 'webgl2' && !x3.renderer) {
      const dbg = ctx.getExtension('WEBGL_debug_renderer_info');
      x3.renderer = dbg
        ? ctx.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
        : ctx.getParameter(ctx.RENDERER);
      x3.extensions = ctx.getSupportedExtensions();
    }
    return ctx;
  };
  const stats = (t) => {
    const d = [];
    for (let i = 1; i < t.length; i++) d.push(t[i] - t[i - 1]);
    const s = [...d].sort((a, b) => a - b);
    const q = (p) => (s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN);
    const avg = d.reduce((a, b) => a + b, 0) / Math.max(1, d.length);
    const worst1 = s.slice(Math.floor(s.length * 0.99));
    const low1 = worst1.length ? 1000 / (worst1.reduce((a, b) => a + b, 0) / worst1.length) : NaN;
    const r = (v) => Math.round(v * 100) / 100;
    return {
      frames: d.length,
      avgMs: r(avg),
      p50Ms: r(q(0.5)),
      p95Ms: r(q(0.95)),
      p99Ms: r(q(0.99)),
      maxMs: r(s[s.length - 1] ?? NaN),
      fps: r(1000 / avg),
      low1Fps: r(low1),
    };
  };
  const tick = (t) => {
    if (x3.measuring) x3.frames.push(t);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  window.addEventListener('cp:perf', (e) => {
    const d = e.detail;
    if (d.type === 'start') {
      x3.measuring = true;
      x3.frames = [];
    }
    if (d.type === 'done' || d.type === 'error') {
      x3.measuring = false;
      x3.perf = d;
      x3.summary = {
        renderer: x3.renderer,
        raf: stats(x3.frames),
        result: d.type === 'done' ? d.result : d,
      };
      window.__x3Sink?.({ type: 'perf', summary: x3.summary });
    }
  });
})();
