# Running the scanner's models on a phone's NPU or GPU

Status: Updated, 14 Dec 2026. The fallback chains are built: NPU, then GPU, then CPU in the
Android app (LiteRT), and WebGPU, then WASM in the web view. Each accelerated tier is checked
against the CPU for both parity and speed (`AcceleratorChain`, `accel.ts`). The default models
still run on the CPU everywhere: they are `.onnx` files, and the app's NPU and GPU need `.tflite`
ones. Since 10 Dec 2026 the Scanner v2 options have them: three whole-card art models and a card
finder, each with an FP16 `.tflite` twin listed to devices that name `tflite` (INT8 files
published, not yet listed; [scanner.md](../scanner.md), "Scanner v2"). On 14 Dec 2026 real-phone
timings on Bryan's Pixel 11 Pro showed default-on WebGPU compiling twice into `webgpu+cpu`, hashing
the 28.7 MB runtime in both workers on every open (~25 s startup), heating the phone, and running
~3× slower than WASM CPU; WebGPU is therefore opt-in in Scan settings ("Try the GPU in the browser
(WebGPU)") and speed-gated. Two open decisions wait on Bryan ("Open decisions").

This follows the scanner plans ([scanner-models.md](scanner-models.md), 21 Nov 2026: "the phone's
GPU through LiteRT is the open route"; [scanner-match-cardvision.md](scanner-match-cardvision.md),
the app's own card finder and art read). It is the research, what was built, and what a v2 model
must look like to use any of it.

## Where things stand

| Where | Tiers, in order | Runs today | Why |
|---|---|---|---|
| Android app, a `.onnx` model (every model now) | ONNX Runtime CPU | CPU | ONNX Runtime for Android is CPU-only here. NNAPI is deprecated ("Pixel TPU audit"). |
| Android app, a `.tflite` model | LiteRT NPU, then LiteRT GPU, then LiteRT CPU | Not yet timed | The Scanner v2 options (10 Dec 2026), not defaults ("v2 models"). |
| Web view or browser, the card finder, art model and look model | WebGPU (opt-in), then WASM | WASM by default | Opt-in in Scan settings (`Try the GPU in the browser (WebGPU)`); default `.onnx` models fall back to slower `webgpu+cpu` on phones. |

Every tier that was tried shows up in three places, with why it wasn't used:

- Scan settings, Models, under each model;
- the speed test (`accel` on each configuration; report version 3);
- each timing record (`accel_detector`, `accel_art`, `accel_look`).

The app and the web view report the same shape:
`{active, engine, vendor, tried: [{tier, engine, ok, ms?, reason?}]}`. The app's comes from
`AcceleratorStatus.toJson`; the web view's from `accel.ts`.

## Rules every tier keeps

- **The fallback is never silent.** Each tier that is tried and refused gets an entry in `tried`
  with its reason. The CPU entry always shows, and once an accelerator is in use it reads "kept as
  the reference and fallback". LiteRT's own automatic CPU fallback is turned off
  (`disableAutoFallbackToCpu`). Without that, a model the NPU only partly accepted would run on the
  CPU while reporting the NPU.
- **A warm-up parity and speed check against the CPU.** The CPU's session loads first and runs a made-up
  input twice, and the second run is timed. Each accelerator then runs the same input. It is kept
  only if every output is a number, agrees with the CPU's, and is faster than the CPU (`AcceleratorChain.choose` rejects `cpuMs >= 1.0 && ms > cpuMs`; `accel.slowerThanCpu` rejects `accMs > cpuMs`, and requires partial `webgpu+cpu` sessions to beat CPU by at least 20% to cover dynamic-shape and readback overhead). An embedding's cosine with the
  CPU's must be at least **0.99** (FP32 or FP16 models) or **0.97** (INT8: a file whose name says
  `int8`). The card finder's outputs (`quad`, `up`, `centre`, `short`) are geometry, which a cosine
  can't judge (corners scaled up, or a size of 100 against 10, point the same way): each value must
  be within 0.05 plus 2% of that output's largest CPU value (5% for INT8). The inputs are:
  - in the app, `CardWarp.pattern`, the same scene as the parity fixture;
  - in the web view, `accel.textured`, a fixed pseudo-random texture, so no output is all zeros. An
    art model that takes `cuts` is also run on its other cuts, and on all of them at once. Outputs with
    rows are compared row by row.

  The checks are `AcceleratorChain.choose` and `accel.accelerate`.
- **Demotion is for good.** Several things hand that run to the CPU:
  - a run that throws;
  - an output with NaN or infinity, or outputs that are all zeros;
  - in the web view, a run with no answer in 10 s or a compile with none in 30 s: every model on that
    worker's GPU goes to the CPU, since a second call beside a stuck one can wait for ever;
  - in the app, a look for the card watched for 5 s with no answer, since 27 Dec 2026 (issue #331;
    `NativeFinder.watch`). The app's finder stops and the web view's takes over for the session. The
    thread waiting inside the driver can't be stopped, so it's left there, and until its run ends a
    load that comes to that NPU or GPU passes it over (`LiteRtRuntime.stuck`): for good, if it never
    does;
  - the web GPU device being lost, which is how iOS Safari's WebKit reports running out of memory.
    A loss mid-run ends that run's wait at once, and a loss before the session was handed over
    still counts.

  Every later run then goes to the CPU for the rest of the session. The trail records it:
  "failed while running: …", "gave NaN while running", "the GPU device was lost (…)". The worker
  tells the page as it happens, so Scan settings and the next timing record say the CPU.
- **Tensors are released.** In the web view, every tensor made for or read from the GPU session is
  `.dispose()`d on every path: the warm-up's, a feed half made, and every output even when reading
  one throws. The app's LiteRT buffers are closed together with their model.

## The Android app: LiteRT

### What resolves, and its size

LiteRT is on Google's Maven (`dl.google.com`), not Maven Central, which returns 404. The
repositories Yama's Gradle build already has reach it. Everything below was resolved by Gradle on
10 Dec 2026 [ran].

| Artifact (`com.google.ai.edge.litert:`) | Version | In Yama | What it is |
|---|---|---|---|
| `litert` | 2.4.1 | yes | The runtime and the `CompiledModel` API (Kotlin, used from Java). |
| `litert-gpu` | 2.4.1 | yes | The GPU accelerator (OpenCL/OpenGL, `libLiteRtClGlAccelerator.so`; Google's ML Drift engine). |
| `litert-npu-runtime-google-tensor` | 2.4.1 | yes | The dispatch and compiler-plugin libraries for Tensor's TPU. |
| `litert-npu-runtime-qualcomm` | 2.4.1 | yes | The same for Qualcomm's Hexagon NPU (QNN). |
| `litert-npu-runtime-mediatek` | 2.4.1 | yes | The same for MediaTek's APU (NeuroPilot). |
| `litert-npu-runtime-intel-openvino` | 2.3.0 and later | no | For Intel laptops. Not a phone. |
| `litert-api`, `litert-support`, `litert-metadata` | 2.4.1 | pulled in by `litert` | `litert-api` brings `lifecycle-runtime` 2.10.0, Guava 33.5.0-android (already in the APK), `kotlinx-coroutines-guava` and `com.google.android.play:ai-delivery` 0.1.1-alpha01. |
| `litert-gpu-api` | stops at 1.4.2 | no | The old TFLite GPU delegate's API. `litert-gpu` replaces it. |

The version is pinned once, as `litertVersion` in `web/android/variables.gradle`.

**APK size [ran, release build, unsigned].** Before: 83,351,806 bytes. After: 93,025,154 bytes.
That is **+9.67 MB**.

- **arm64-v8a, compressed in the APK (installed size in brackets):**
  - `libLiteRt` 2.51 MB (5.94)
  - `libLiteRtClGlAccelerator` 1.59 (3.42)
  - the compiler plugins: Google Tensor 0.41 (0.96), Qualcomm 0.40 (0.95), MediaTek 0.13 (0.30)
  - the dispatch libraries: Google Tensor 0.25 (0.59), Qualcomm 0.19 (0.46), MediaTek 0.08 (0.18)
  - `liblitert_jni` 0.09 (0.22)

  About 5.6 MB compressed, 13 MB installed.
- **x86_64:** `libLiteRt` 3.35 MB (8.26) and `liblitert_jni` 0.09 (0.24). This is the CPU only,
  kept so the emulator can run LiteRT models. Its GPU library is excluded.
- **armeabi-v7a: nothing.** Yama's 32-bit APK has no ONNX Runtime either, and these libraries are
  excluded in `build.gradle`'s packaging.
- **Dex: about +0.6 MB.**

The `litert-api` manifest asks for `FOREGROUND_SERVICE` and `FOREGROUND_SERVICE_DATA_SYNC`. Those are
for Play's model-delivery service, which Yama doesn't use. The app's manifest removes them
(`tools:node="remove"`). Its `uses-native-library` entries, for the vendors' NPU libraries, are
`required="false"` and stay.

### How the app picks a tier

- `LiteRtRuntime.environment` makes one LiteRT `Environment` per model. Its dispatch and
  compiler-plugin library directories point at the APK's own native library directory, so LiteRT
  never fetches anything from Play.
- `LiteRtRuntime.load` builds the chain:
  - **NPU:** only where the phone's chip is Google Tensor, Qualcomm or MediaTek
    (`AcceleratorStatus.vendorOf`, from `Build.SOC_MANUFACTURER`), and where LiteRT registered an NPU
    accelerator.
  - **GPU:** only where it registered a GPU.
  - **CPU:** always, as the reference.

  Each tier is compiled with that accelerator alone and with automatic CPU fallback off.
  `AcceleratorChain.choose` runs the parity check. A tier that doesn't compile, doesn't agree or
  gives NaN is listed with its reason, and the next is tried. A tier with a
  run stuck in it is passed over the same way.
- `NativeFinder` and `ScannerCameraPlugin` take `.tflite` beside `.onnx`. A file kept under
  `<name>-<12 hex>.tflite` loads through `LiteRtDetector` or `LiteRtEmbedder`, and an `.onnx` file
  through `OrtDetector` or `OrtEmbedder` as before. Both report through `status()`. Which runtime
  loads a card finder is decided by the model's own file name (and a `TFL3` file's magic bytes),
  never by the plugin's cache id, which ends in `|<shortSide>` (review of #286).
- **The bridge:**
  - `ScannerCamera.accelerators()` returns
    `{litert, reason?, vendor, available: ["npu", "gpu", "cpu"], finder, art}`.
  - `finderSet` and `finderStatus` carry `accel: {finder, art}`.

  The web side reads both in `nativeCamera.ts`: `nativeAccelerators()` and
  `NativeFinderStatus.accel`.

### The warp stays outside the graph: `CardWarp.java`

The shipped art model's graph begins with a perspective warp: `GridSample`, then rounding, then 17
slices, quarter turns and resizes. `GridSample` and data-dependent slicing are exactly what NPU
compilers refuse. So the app does that front half in Java, and only the network goes to the
accelerator.

- **`CardWarp.cuts`** is the 17 frame cuts of `front.onnx`. It follows `docs/scanner.md`, "ONNX models
  for the native scanner", exactly:
  - the homography from the unit square, then bilinear sampling with zeros outside and aligned
    corners;
  - rounding half to even, then a clip to 0..255;
  - each cut's box and its quarter turns;
  - a half-pixel bilinear resize to 128, rounded again;
  - /255 and ImageNet normalisation.
- **`CardWarp.whole`** is the whole card at 224 × 224, NCHW or NHWC, for v2 models.
- **Checked by JUnit** (`CardWarpTest`) against `warp-parity.json`. The script
  `scanner-lab/warp_fixture.py` makes that file from the released `front.onnx` on two synthetic
  scenes: one upright card, and one with a corner outside the frame. The tests require:
  - each cut's mean within 0.05;
  - sampled values within ±1, and at least 98% of them exact;
  - normalised values within one grey level;
  - the whole-card crop equal to a double-precision reference.

  All 5 tests pass, and so do the 10 `AcceleratorChainTest` tests [ran].

## The web view: WebGPU, then WASM

- **The switch.** Scan settings, Models: "Try the GPU in the browser (WebGPU)". Off by default,
  so every device starts fast on single-threaded WASM with nothing extra downloaded; when ticked,
  both workers try WebGPU, verify parity and speed against the CPU, and keep it only where it
  wins. Takes effect the next time the scanner starts.
- **When ticked:**
  - The art worker and the look worker call `loadGpuOrt()` (`gpuRuntime.ts`).
  - That first asks for a WebGPU adapter. It refuses one flagged `isFallbackAdapter`, or one that
    names a software renderer: SwiftShader, llvmpipe, lavapipe, Microsoft Basic Render.
  - It then loads onnxruntime-web 1.31.1's WebGPU build. That runtime is the print upscaler's pinned
    copy (`ortWebgpu.ts`): 28.7 MB, fetched once from jsDelivr, checked by SHA-256 on download, and
    kept in `yama-upscale-v1`. Each worker checks its size and SHA-256 again the first time it loads
    it from there. The build's own JavaScript chunk is kept by the service
    worker once fetched but not saved up front, so a browser without WebGPU never downloads it.
  - The GPU device is made from that checked adapter and handed to onnxruntime-web
    (`env.webgpu.adapter`, and the device in every session's WebGPU execution provider options,
    `{ name: "webgpu", device }`: onnxruntime-web 1.31 picks a custom device only from there), so
    its sessions run there and not on a device of its own choosing; the device's loss is watched
    from the start.
- **Each model.** The card finder and the art model go through `recognizer.ts`'s
  `extras.accelerate`; the look model through `look.worker.ts`. Each gets its WASM session as
  before, then a WebGPU one. The WebGPU session is kept only if it passes both the parity check and
  the speed gate (`slowerThanCpu`).
- **Off, or no adapter.** Nothing more downloads or compiles, and the WASM session runs as
  before. Single-threaded WASM stays the zero-download fallback in every case.
- **What the server is told.** The device says `webgpu` in `GET /api/scan/bundle?can=` only when
  opted in and a hardware adapter is there (`artClient.bundleCan`).
- **Part on the CPU.** onnxruntime-web would quietly run operators its WebGPU backend lacks on its
  CPU. Each graph is compiled first with that fallback off (`session.disable_cpu_ep_fallback`), so
  `onnxruntime-web-webgpu` means all of it runs on the GPU. A graph that needs the CPU for part is
  compiled again with it on and reported as `onnxruntime-web-webgpu+cpu`, with that reason, but
  only once its warm-up, with the device to itself, has given the GPU compute passes
  (`gpuRuntime.ts` counts them). One that gives the GPU nothing runs on the WASM build, and says
  so, rather than being called a GPU session.

**Which browsers have WebGPU, from their release notes:**

- **Chrome on Android:** on by default since Chrome 121, on Android 12 and later with Qualcomm and
  ARM GPUs.
- **Android System WebView** (Yama's app) follows Chrome's Android support. Whether a given phone's
  WebView offers it is what the speed test's WebGPU line records.
- **Safari 26 on iOS, iPadOS and macOS:** on by default.

On iOS, WebKit gives a page much less GPU memory than a native app. That is why device loss is
handled as a demotion, not an error. On Bryan's Pixel 11 Pro (14 Dec 2026), all three default `.onnx`
models fell back to `webgpu+cpu` (adding ~25 s startup compile/hash overhead, thermal throttling,
and 3.2× slower hold-and-read `locateMs`), motivating the opt-in toggle and speed gate.

## The server: what a device can run

`GET /api/scan/bundle?can=` takes these capability names (`CAPABILITIES` in `server/src/scan.rs`):

- `cuts` and `settle` (existing);
- `tflite`: the device runs a `.tflite` model;
- `whole224`: it feeds a whole-card 224 crop;
- `litert-npu` and `litert-gpu`: the app's LiteRT registered that accelerator;
- `webgpu`.

An option declares what it needs (`needs`). It is listed only to a device that names all of them
(`runs_on`). The response echoes the names it understood (`can`), deduplicated, in a fixed order.
Unknown names are ignored, so an old server and a new app still agree.

The web side always sends `cuts`, `settle` and `whole224`, and `webgpu`, `tflite` and `litert-*`
where they're true. A v2 option's `.tflite` file has an `.onnx` twin, which the web view runs if the
app's copy fails. Tests: `capabilities_are_known_names_once_each_in_order` and
`a_multi_tier_option_is_listed_only_to_apps_that_run_everything_it_needs`.

## Pixel TPU audit (updates scanner-models.md, 21 Nov 2026)

- **Sideloaded apps are refused.** On Pixels the TPU is reached through a system service,
  `edgetpu_app_service`. It checks the calling app against an allowlist that Play-installed builds
  from Google's beta get onto. A sideloaded APK, which is what Yama is (GitHub releases), is
  refused with error 16 (permission denied). LiteRT then registers no NPU, and Yama's chain records
  "LiteRT found no NPU runtime for google_tensor (its dispatch library didn't load, or the phone's
  NPU service refused this app)" and falls through to the GPU. We have this from the brief and
  public reports; it is not reproduced on Bryan's phone [not run].
- **The driver and compiler are closed.** Tensor's TPU is a "DarwiNN" (Edge TPU lineage) design. Its
  driver lives in the vendor image. Its model compiler is the LiteRT compiler plugin for Google
  Tensor, which Google sends to Tensor SDK beta members by email. The AAR Yama ships carries
  `libLiteRtCompilerPlugin_google_tensor.so` and `libLiteRtDispatch_GoogleTensor.so`, but without
  the allowlist they can't reach the TPU.
- **NNAPI** has been deprecated since Android 15. Google points apps to LiteRT, and nothing promises
  that its drivers still reach the TPU. Yama doesn't use it.
- **AOT and JIT compilation.**
  - LiteRT compiles a model for an NPU either ahead of time (AOT: one compiled file per SoC,
    delivered with Play's on-device AI packs) or on the phone at load (JIT, through the compiler
    plugin in the APK).
  - Qualcomm and MediaTek support JIT, which is what Yama's chain does: it compiles at load and
    falls back if that fails.
  - Google Tensor's documentation describes AOT through Play. Yama isn't on Play, so even with the
    allowlist, Tensor would need JIT, and its plugin to allow that.
- **Conversion.** `litert-torch` (formerly `ai-edge-torch`) converts PyTorch to `.tflite` directly.
  That is the route for Yama's scanner-lab models, which are PyTorch, instead of going through ONNX
  and onnx2tf.
- **The terms.** The Tensor SDK's terms forbid publishing performance data about Google Tensor
  (sections 4.16 and 4.17). Yama's public documents, PRs and saved speed tests shared outside the
  account must never carry TPU timings. The chain records an NPU tier's milliseconds in the
  account's own records only.

### What Bryan would do to apply for the Tensor beta

Yama never submits this. It's Bryan's decision and his details.

1. Open the Google Tensor SDK (LiteRT for Google Tensor) beta page from LiteRT's NPU documentation,
   and fill in the sign-up form. It asks for name, company, job role and a work email.
2. Read and accept the beta terms. They are proprietary: no redistribution of the SDK without
   Google's permission, and no publishing of Tensor performance data.
3. When accepted, Google emails the compiler plugin and instructions. Expect them to assume Play
   delivery (Play for On-device AI), and ask whether sideloaded or JIT use is allowed. If it isn't,
   the TPU stays out of reach for Yama's APK whatever is built.
4. The other NPUs need no sign-up. The Qualcomm and MediaTek runtimes are on Google Maven and
   already in the APK.

## The open accelerators

- **LiteRT GPU (ML Drift).** Works on any phone with OpenCL or OpenGL ES 3.1. It needs no sign-up
  and no allowlist. This is the main target for the Pixel 10 Pro too, and FP16 is the GPU's natural
  precision.
- **Qualcomm Hexagon (QNN) and MediaTek APU (NeuroPilot).** Open to any app through LiteRT's NPU
  runtimes, with JIT compilation at load. They take INT8 best, and also FP16 on recent chips.
- **WebGPU** (above). The only accelerator a browser can reach. onnxruntime-web runs the same
  `.onnx` files, so there's no new model.
- **Core ML and the Apple Neural Engine.** Reachable only from a native iOS app. Yama has no iOS
  app, and Safari doesn't expose the ANE to pages. On iOS, the web view's choices are WebGPU or WASM.

## v2 models: operator and graph rules

A model meant to run on the NPU or GPU should keep to these:

- **Static shapes.** No dynamic dimensions, and the batch fixed:
  - the card finder, `window` [1, 256, 256, 4];
  - the art model, `crops` [17, 3, 128, 128] or [1, 3, 128, 128], or `card` [1, 3, 224, 224].
- **Plain operators.** Conv + BatchNorm (folded) + ReLU, ReLU6, SiLU or HardSwish; depthwise
  convolutions; average or GeM pooling; a linear head; L2 normalisation last.
- **None of these:**
  - `GridSample`, `NonZero` or data-dependent `Slice`/`Gather`;
  - `TopK` in the graph (search stays in JavaScript or `search.onnx`);
  - loops, or string or int64 tensors.
- **The warp stays outside.** The app does it in `CardWarp` and the web view in its own worker code.
  The graph starts at the normalised crop.
- **Precision.** Ship FP16 for GPUs and INT8 (per-channel weights, calibrated on simulated
  captures) for NPUs. Put `int8` in the INT8 file's name, so the 0.97 floor applies. Measure
  recall@1 against the FP32 model on the real-photo set before shipping either.
- **Names the app expects.** LiteRT reads tensors by name:
  - the card finder: input `window` (float32 RGBA 0..255); outputs `quad`, `up`, `centre`, `short`;
  - the art model: input `crops` or `card` (normalised float32, NCHW); output `embeddings`
    (L2-normalised).
- **Server listing.** A `.tflite` option is listed with `needs: ["tflite"]`, plus `"whole224"` if it
  takes `card`, plus a `litert-*` name only if it's useless without that accelerator.

### What the v2 export found (10 Dec 2026)

- **Named signatures.** `litert-torch` names inputs `args_0` and outputs `output_0` unless the model
  is converted with keyword inputs (`sample_kwargs={"card": ...}`) and returns a dict
  (`{"embeddings": ...}`). The app reads the default signature by those names.
- **FP16** is `quant_recipes.full_fp16_recipe()` passed as `quant_config`. Every file kept a cosine of
  0.99998 or better, and the card finder 0.083 px.
- **INT8** uses `ai-edge-quantizer`, with the model's input and output, transposes, the pooling, the
  final linear layer and the L2 normalisation kept in float. Full 8-bit activations
  (`static_wi8_ai8`) failed the 0.97 floor on all three art models: 0.968 on ResNet-50, 0.66 on
  MobileNetV3 and 0.61 on EfficientNet-B0. On the card finder, they crashed XNNPACK (a double free).
  What shipped is 16-bit activations for the accurate model (0.984) and weight-only INT8 for the others
  (0.983, 0.994; the card finder 4.7% of the short side at worst). Weight-only INT8 saves download
  size but still computes in float, so an NPU gains little from it.

## Open decisions for Bryan

1. **Apply for the Tensor beta?** See the steps above. Recommendation: not yet. The GPU tier needs
   no sign-up, and the TPU is likely closed to a sideloaded app anyway.
2. ~~**Make v2 models in `.tflite`?**~~ Done 10 Dec 2026 (Track E): every v2 art model and the card
   finder, FP16 and INT8, with `.onnx` twins.
3. ~~**How a `.tflite` option falls back on the web.**~~ Answered 10 Dec 2026: each option pairs its
   `.tflite` file with an `.onnx` twin. The web view runs the `.onnx`; a device naming `tflite` gets
   the `.tflite`.
4. **Keep the x86_64 LiteRT library?** It adds 3.4 MB to every APK, and only the emulator uses it.

## Evidence

[ran] on 10 Dec 2026, on Bryan's Mac:

- Gradle dependency resolution, and `testDebugUnitTest assembleRelease` with JDK 21, including
  `CardWarpTest` (5) and `AcceleratorChainTest` (10);
- the release APK sizes above;
- `npm test`, including `accel.test.ts` (fakes for the GPU, device loss, NaN, INT8 floors and the
  can string), `npm run typecheck` and `npm run build`;
- `cargo test` for the scan capability tests.

[not run]:

- any real phone (NPU, GPU or error 16);
- any real WebGPU browser;
- any `.tflite` model end to end. None exists yet.
