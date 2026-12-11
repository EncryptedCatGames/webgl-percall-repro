// A synthetic three.js scene that issues the WebGL2 call mix of a busy real-time frame, built only
// from generated geometry and plain materials (MIT three.js, no assets). Deterministic: the
// animation steps by frame number, not by clock.
//
// URL parameters (defaults in brackets):
//   meshes [360]     individual meshes, each drawn in the shadow, the main and the aux pass
//   materials [48]   distinct MeshStandardMaterials shared by the meshes (uniform uploads on switch)
//   instanced [6]    InstancedMeshes; inst [64] instances each, matrices rewritten every frame
//   batched [1]      BatchedMeshes (WEBGL_multi_draw); bitems [600] items each
//   deform [4]       meshes whose vertex positions change every frame (bufferSubData)
//   dverts [2048]    vertices of each deforming mesh
//   datatex [2]      DataTextures rewritten every frame (texSubImage2D); dsize [64] texels a side
//   aux [1]          extra render-target passes over the scene (0 = only shadow + main)
//   post [1]         full-screen post pass into the canvas
//   warmup [60] measure [600]  frames before and during the cp:perf measurement
import * as THREE from 'three';

const q = new URLSearchParams(location.search);
const P = (k, d) => (q.has(k) ? Number(q.get(k)) : d);
const cfg = {
  meshes: P('meshes', 360),
  materials: P('materials', 48),
  instanced: P('instanced', 6),
  inst: P('inst', 64),
  batched: P('batched', 1),
  bitems: P('bitems', 600),
  deform: P('deform', 4),
  dverts: P('dverts', 2048),
  datatex: P('datatex', 2),
  dsize: P('dsize', 64),
  aux: P('aux', 1),
  post: P('post', 1),
  warmup: P('warmup', 60),
  measure: P('measure', 600),
};

// A seeded PRNG so every run builds the same scene.
let seed = 12345;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;

const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(1);
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x203040);
scene.fog = new THREE.Fog(0x203040, 60, 160);
const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.5, 300);
camera.position.set(0, 28, 62);
camera.lookAt(0, 0, 0);

scene.add(new THREE.HemisphereLight(0xbfd8ff, 0x302010, 0.6));
const sun = new THREE.DirectionalLight(0xffffff, 2.2);
sun.position.set(30, 50, 20);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -70, right: 70, top: 70, bottom: -70, near: 1, far: 160 });
scene.add(sun);
for (let i = 0; i < 4; i++) {
  const p = new THREE.PointLight(new THREE.Color().setHSL(i / 4, 0.8, 0.6), 40, 40);
  p.position.set(Math.cos(i * 1.57) * 30, 6, Math.sin(i * 1.57) * 30);
  scene.add(p);
}

const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(200, 200),
  new THREE.MeshStandardMaterial({ color: 0x556655, roughness: 0.9 }),
);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

// Individual meshes: a few generated shapes, many materials.
const geoms = [
  new THREE.BoxGeometry(1.6, 1.6, 1.6),
  new THREE.SphereGeometry(1, 16, 12),
  new THREE.TorusGeometry(0.9, 0.3, 10, 20),
  new THREE.CylinderGeometry(0.7, 0.9, 1.8, 14),
  new THREE.IcosahedronGeometry(1.1, 1),
];
const mats = [];
for (let i = 0; i < cfg.materials; i++)
  mats.push(
    new THREE.MeshStandardMaterial({
      color: new THREE.Color().setHSL(rnd(), 0.6, 0.5),
      roughness: 0.2 + 0.7 * rnd(),
      metalness: rnd() * 0.6,
    }),
  );
const movers = [];
for (let i = 0; i < cfg.meshes; i++) {
  const m = new THREE.Mesh(geoms[i % geoms.length], mats[i % Math.max(1, cfg.materials)]);
  const r = 6 + 55 * Math.sqrt(rnd());
  const a = rnd() * Math.PI * 2;
  m.position.set(Math.cos(a) * r, 1 + rnd() * 6, Math.sin(a) * r);
  m.userData.spin = (rnd() - 0.5) * 0.08;
  m.castShadow = m.receiveShadow = true;
  m.frustumCulled = false;
  scene.add(m);
  movers.push(m);
}

// Instanced meshes, all matrices rewritten every frame.
const dummy = new THREE.Object3D();
const instanced = [];
for (let i = 0; i < cfg.instanced; i++) {
  const im = new THREE.InstancedMesh(
    geoms[(i + 1) % geoms.length],
    mats[i % mats.length] || mats[0],
    cfg.inst,
  );
  im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  im.castShadow = im.receiveShadow = true;
  im.frustumCulled = false;
  im.userData.base = (i / Math.max(1, cfg.instanced)) * Math.PI * 2;
  scene.add(im);
  instanced.push(im);
}

// BatchedMesh: drawn with WEBGL_multi_draw where the context has it; its per-item matrices
// live in a data texture that three re-uploads with texSubImage2D when they change.
const batched = [];
for (let b = 0; b < cfg.batched; b++) {
  const bm = new THREE.BatchedMesh(
    cfg.bitems,
    cfg.bitems * 200,
    cfg.bitems * 600,
    mats[b % mats.length] || mats[0],
  );
  const ids = geoms.filter((g) => g.index).map((g) => bm.addGeometry(g)); // all indexed or none
  for (let i = 0; i < cfg.bitems; i++) {
    const id = bm.addInstance(ids[i % ids.length]);
    dummy.position.set((rnd() - 0.5) * 120, 0.5 + rnd() * 2, (rnd() - 0.5) * 120);
    dummy.scale.setScalar(0.3 + rnd() * 0.4);
    dummy.updateMatrix();
    bm.setMatrixAt(id, dummy.matrix);
  }
  bm.castShadow = bm.receiveShadow = true;
  bm.frustumCulled = false;
  bm.perObjectFrustumCulled = false;
  bm.sortObjects = false;
  scene.add(bm);
  batched.push(bm);
}

// Deforming meshes: every vertex moves every frame (a bufferSubData of the position buffer).
const deform = [];
for (let i = 0; i < cfg.deform; i++) {
  const seg = Math.max(2, Math.round(Math.sqrt(cfg.dverts)) - 1);
  const g = new THREE.PlaneGeometry(8, 8, seg, seg);
  g.attributes.position.setUsage(THREE.DynamicDrawUsage);
  const m = new THREE.Mesh(g, mats[(i * 7) % mats.length] || mats[0]);
  m.position.set(-24 + i * 16, 4, -20);
  m.castShadow = m.receiveShadow = true;
  m.frustumCulled = false;
  m.userData.rest = g.attributes.position.array.slice();
  scene.add(m);
  deform.push(m);
}

// Data textures rewritten every frame (texSubImage2D), shown on a few quads.
const dtex = [];
for (let i = 0; i < cfg.datatex; i++) {
  const t = new THREE.DataTexture(new Uint8Array(cfg.dsize * cfg.dsize * 4), cfg.dsize, cfg.dsize);
  t.needsUpdate = true;
  const quad = new THREE.Mesh(
    new THREE.PlaneGeometry(6, 6),
    new THREE.MeshBasicMaterial({ map: t }),
  );
  quad.position.set(-10 + i * 8, 8, -30);
  quad.frustumCulled = false;
  scene.add(quad);
  dtex.push(t);
}

// Extra passes: the scene again into a half-size render target (reflection or velocity style),
// then a full-screen post pass that samples the main and aux targets.
const W = innerWidth,
  H = innerHeight;
const mainRT = new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, samples: 0 });
mainRT.depthTexture = new THREE.DepthTexture(W, H);
const auxRT = [];
for (let i = 0; i < cfg.aux; i++)
  auxRT.push(new THREE.WebGLRenderTarget(W >> 1, H >> 1, { type: THREE.HalfFloatType }));
const auxCam = camera.clone();
const postScene = new THREE.Scene();
const postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const postMat = new THREE.ShaderMaterial({
  uniforms: {
    tMain: { value: mainRT.texture },
    tAux: { value: auxRT[0]?.texture ?? null },
    tDepth: { value: mainRT.depthTexture },
    uMix: { value: 0.2 },
    uKernel: {
      value: Array.from({ length: 16 }, (_, i) =>
        new THREE.Vector2(Math.cos(i), Math.sin(i)).multiplyScalar(0.002 * (1 + i / 4)),
      ),
    },
  },
  vertexShader:
    'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: `
    uniform sampler2D tMain; uniform sampler2D tAux; uniform sampler2D tDepth;
    uniform float uMix; uniform vec2 uKernel[16]; varying vec2 vUv;
    void main(){
      vec3 c = texture2D(tMain, vUv).rgb;
      vec3 a = vec3(0.0);
      for (int i = 0; i < 16; i++) a += texture2D(tAux, vUv + uKernel[i]).rgb;
      float d = texture2D(tDepth, vUv).r;
      gl_FragColor = vec4(mix(c, a / 16.0, uMix * (1.0 - d)), 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }`,
});
postScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), postMat));

let frame = 0;
const renderMs = [];
const step = () => {
  const t = frame / 60;
  for (const m of movers) {
    m.rotation.y += m.userData.spin;
    m.rotation.x += m.userData.spin * 0.5;
  }
  instanced.forEach((im, k) => {
    for (let i = 0; i < cfg.inst; i++) {
      const a = im.userData.base + (i / cfg.inst) * Math.PI * 2 + t * 0.3;
      dummy.position.set(Math.cos(a) * (20 + k), 2 + Math.sin(t + i), Math.sin(a) * (20 + k));
      dummy.rotation.set(t + i, t * 0.5, 0);
      dummy.scale.setScalar(0.5);
      dummy.updateMatrix();
      im.setMatrixAt(i, dummy.matrix);
    }
    im.instanceMatrix.needsUpdate = true;
  });
  for (const bm of batched)
    for (let i = 0; i < cfg.bitems; i += 7) {
      bm.getMatrixAt(i, dummy.matrix);
      dummy.matrix.decompose(dummy.position, dummy.quaternion, dummy.scale);
      dummy.position.y = 0.5 + Math.abs(Math.sin(t * 2 + i));
      dummy.updateMatrix();
      bm.setMatrixAt(i, dummy.matrix);
    }
  for (const m of deform) {
    const pos = m.geometry.attributes.position;
    const rest = m.userData.rest;
    for (let i = 0; i < pos.count; i++) {
      const x = rest[i * 3],
        y = rest[i * 3 + 1];
      pos.array[i * 3 + 2] = Math.sin(x * 0.8 + t * 3) * Math.cos(y * 0.8 + t * 2) * 0.8;
    }
    pos.needsUpdate = true;
  }
  dtex.forEach((tx, k) => {
    const d = tx.image.data;
    for (let i = 0; i < d.length; i += 4) {
      const v = (i / 4 + frame * (k + 1)) & 255;
      d[i] = v;
      d[i + 1] = 255 - v;
      d[i + 2] = (v * 3) & 255;
      d[i + 3] = 255;
    }
    tx.needsUpdate = true;
  });
  postMat.uniforms.uMix.value = 0.2 + 0.1 * Math.sin(t);
  auxCam.position.set(Math.sin(t * 0.2) * 40, 30, Math.cos(t * 0.2) * 40);
  auxCam.lookAt(0, 0, 0);
};

const render = () => {
  // The shadow pass runs inside the first render; later passes reuse the shadow map.
  for (const rt of auxRT) {
    renderer.setRenderTarget(rt);
    renderer.render(scene, auxCam);
  }
  if (cfg.post) {
    renderer.setRenderTarget(mainRT);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    renderer.render(postScene, postCam);
  } else {
    renderer.setRenderTarget(null);
    renderer.render(scene, camera);
  }
};

const loop = () => {
  step();
  const t0 = performance.now();
  render();
  const dt = performance.now() - t0;
  frame++;
  if (frame === cfg.warmup)
    dispatchEvent(new CustomEvent('cp:perf', { detail: { type: 'start' } }));
  if (frame > cfg.warmup && frame <= cfg.warmup + cfg.measure) renderMs.push(dt);
  if (frame === cfg.warmup + cfg.measure) {
    const s = [...renderMs].sort((a, b) => a - b);
    const info = renderer.info.render;
    const result = {
      config: cfg,
      // JS time inside renderer.render() a frame: three's own work plus issuing GL calls.
      renderMs: {
        median: +s[s.length >> 1].toFixed(3),
        p99: +s[Math.floor(s.length * 0.99)].toFixed(3),
      },
      drawCallsLastFrame: info.calls,
    };
    window.__stress = result;
    dispatchEvent(new CustomEvent('cp:perf', { detail: { type: 'done', result } }));
  }
  requestAnimationFrame(loop);
};
requestAnimationFrame(loop);
