# WebGL2 per-call cost: NativeScript Canvas (Node-API, Windows) against @kmamal/gl

A recorded WebGL2 call stream from a synthetic three.js scene, replayed call for call in plain
Node on two ANGLE-backed WebGL2 bindings. The same stream takes **about 4× longer a frame on
`@nativescript/canvas` 3.0.28** than on `@kmamal/gl`, and both draw the same picture
(pixel-identical to Electron's frame). The scene is generated geometry and plain materials
only (MIT three.js r186); nothing in this folder comes from a product.

## Run it (Windows x64, Node 22)

The recorded stream (about 470 MB unpacked) is too big for git, so it ships as `capture.zip`
on the [v1.0.0 release](https://github.com/EncryptedCatGames/webgl-percall-repro/releases/tag/v1.0.0).
Unzip it into the repository's root, which gives `capture/` with `calls.jsonl`, `blobs.bin`,
`snap-t3.rgba` and `capture.json`:

```
gh release download v1.0.0 -R EncryptedCatGames/webgl-percall-repro -p capture.zip
tar -xf capture.zip
```

(or download it from the release page and unzip it with Explorer). SHA-256 of `capture.zip`:
`7fe646c2129a5ee1c6dea44449d1495ebdc4397e43bfdc3fdc0f3dba3652e3d8`.

Then:

```
npm install --omit=optional
npm run replay:nsc
npm run replay:kmamal
```

NativeScript Canvas is loaded from its Windows x64 Node module
(`node_modules/@nativescript/canvas/platforms/windows/x64/canvasnative.node`, see `nsc-host.cjs`),
so the NativeScript side runs on Windows x64 only.

**What's here:**
- `replay.cjs`: replays a capture call for call, times every frame, diffs the snapshot frame against Electron's;
- `nsc-host.cjs`: a thin adapter giving NativeScript Canvas the same `createContext` shape as `@kmamal/gl`;
- `scene/`: the synthetic three.js scene that was recorded;
- `record/`: the Electron recorder and a static server, to make your own capture.

Each run prints a summary and writes `capture/replay*.json`:
- `frameMsSummary`: frame time;
- `profile.bindingMsPerFrame`: time inside the binding's own calls;
- `profile.top`: methods by time.

Both scripts pass `--profile`; drop it for the plain timing. `X3_NO_GETERROR=1` skips the
`getError()` the replay issues after every call.

## The numbers (11 Dec 2026)

**Machine:**
- AMD Ryzen 7 9800X3D, 32 GB;
- NVIDIA GeForce RTX 5090, driver 621.47;
- Windows 11 (10.0.26300), Node 22.21.1.

Both bindings report `ANGLE (NVIDIA, NVIDIA GeForce RTX 5090 (0x00002B85) Direct3D11 vs_5_0 ps_5_0, D3D11)`.

**The capture:**
- recorded in Electron 39.8.10 (`--use-angle=d3d11`) at 1920×1080;
- 383 frames, about 6,450 WebGL calls and 1,490 draws a frame;
- per frame: 4 render-target switches (shadow map, an auxiliary pass, the main target, a post pass);
- multi-draw `BatchedMesh` items;
- instanced meshes rewritten every frame;
- 10 `bufferSubData` calls a frame (about 120 kB);
- `texSubImage2D` on data textures.

| Host | Frame ms, median | P99 | Inside the binding, ms a frame | Ratio |
|---|---|---|---|---|
| `@nativescript/canvas` 3.0.28 | **60.9** | 70.3 | 16.4 | **4.0×** |
| `@kmamal/gl` 10.0.0-6 | 15.1 | 31.8 | 6.9 | 1× |
| Electron 39 (Chrome's GPU process), the same scene live | 1.9 (JS time of `renderer.render()`) | 2.8 | — | — |

The table's replay rows are without `--profile`. The npm scripts profile every call, which
adds a little: a fresh copy of this folder and `npm install` on the same machine gave **71.0 ms (P99 79.2)
against 18.6 ms (P99 38.8), 3.8×**.

On the real application this stream was built to imitate, the same measurement gives:
- **52.3 ms against 13.9 ms (3.8×)**: about 5,400 calls and 1,110 draws a frame;
- **32.3 ms against 15.8 ms (2.0×)** in a scene with fewer draws (437) and heavy texture binding.

The lower ratio there comes from `@kmamal/gl`'s own draws costing 21 µs each in that scene,
not from a faster NativeScript.

## Where the time goes

**The hot calls are the same on both hosts and in the real application:**
- `drawElements`, `uniformMatrix4fv`, `bindVertexArray`, `drawArrays`;
- then `uniformMatrix3fv`, `useProgram` and `bindTexture`.

Per call, NativeScript Canvas costs:
- **3.5 µs** for `drawElements`, against 1.2 µs;
- **1.9 µs** for `uniformMatrix4fv`, against 0.7 µs;
- **1.3 µs** for `bindVertexArray`, against 0.5 µs;
- **0.46 µs** for `getError`, against 0.17 µs.

These figures are from `profile.top`, the synthetic stream.

**But time inside the calls explains only about a fifth of the gap:**
- inside the calls, 16.4 against 6.9 ms a frame;
- the frame as a whole, 60.9 against 15.1 ms.

The rest is on the main thread, outside any WebGL call:
- **CPU:** a 28.7 s replay uses 34.1 s of user and 6.9 s of system CPU on NativeScript Canvas, against 10.6 s and 0.5 s in 10.5 s on `@kmamal/gl`. Other threads are busy, and there are far more system calls.
- **Garbage collection is not it:** 0.1 s on each host.
- **File reading is not it:** `X3_SYNC_READ=1` reads the stream with blocking reads and changes nothing.
- **`node --cpu-prof`** puts **49% of the main thread's samples (11.0 s of 22.4 s)** as self time in Node's microtask runner (`runMicrotasks`, `node:internal/process/task_queues:147`). On `@kmamal/gl` that frame doesn't appear at all. It looks like work the binding schedules per call, run at every microtask checkpoint (deferred finalizers or a cross-thread hand-off, perhaps).

To see it yourself:

```
set X3_HOST=nsc
node --cpu-prof replay.cjs capture
```

## Re-recording or changing the scene (optional)

`scene/` is the three.js page, with URL parameters for every load knob:
`meshes`, `materials`, `instanced`/`inst`, `batched`/`bitems`, `deform`/`dverts`, `datatex`/`dsize`, `aux`, `post`.
The defaults are the capture's. `record/` holds the Electron recorder (`electron-main.cjs`,
`preload.cjs`) and a static server. Install the optional dependencies (`electron`, `three`),
then:

```
node record/serve.mjs . 5810
set X3_SNAP_FROM=first
node_modules\electron\dist\electron.exe record/electron-main.cjs --url=http://127.0.0.1:5810/scene/index.html --out=capture2 --mode=capture --snaps=3 --vsync=on
```

The recorder writes:
- `calls.jsonl`, one call a line;
- `blobs.bin`, the typed-array payloads;
- `snap-t3.rgba`, Electron's own frame at 3 s, which the replay diffs against.

Replay it with `node replay.cjs capture2 [--nsc]`.

## Licence

MIT (`LICENSE`) for everything here except three.js (MIT, its own licence) and the bindings,
which are installed from npm.
