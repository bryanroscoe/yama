/// <reference lib="webworker" />
// Runs the art recognizer off the main thread. The bundle files come from our server
// (/api/scan/bundle) and are kept in the Cache API, so the second scan starts without downloading.
// One WASM thread: Yama isn't cross-origin isolated, and phones gain little from more.

import * as ort from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { createRecognizer, parseArts, parseSupplement, poolIndices, type AccelRole, type Art, type ArtSpace, type BundleConstants, type OrtLike, type Recognizer, type Accelerate, type Session, type RemoteEmbed, type Supplement } from "./recognizer";
import type { ArtWorkerReply, ArtWorkerRequest, BundleInfo, EmbedFile } from "./artClient";
import { isStale, namedPaths } from "./bundleCache";
import { leadingCard, LookFrames, lookTops } from "./look";
import { cachedFile, SCAN_CACHE } from "./scanCache";
import { speedCards } from "./speed";
import { mpcModel, parseMpc, type MpcExpect, type MpcSet } from "./mpc";
import { readMpcGallery, type MpcGallery } from "./mpcGallery";
import { accelerate, ENGINE_WASM, ENGINE_WEBGPU, GPU_OFF_REASON, type AccelReport, type GpuOrt, type SessionLike, type WebAccel } from "./accel";
import { loadGpuOrt } from "./gpuRuntime";
import { readGalleryV2, type GalleryV2 } from "./galleryV2";

ort.env.wasm.wasmPaths = { wasm: wasmUrl };
ort.env.wasm.numThreads = 1;
ort.env.logLevel = "warning";

let recognizer: Recognizer | null = null;
/** The bundle's frame cuts, for reading MPC rows (mpc.ts). */
let frameNames: string[] = [];
/** What an MPC answer must be for to be scored beside this bundle's gallery (mpc.ts `parseMpc`). */
let mpcExpect: MpcExpect = {};
/** MPC Autofill's card backs (with the bundle), and the person's own MPC faces and backs (from the page). */
let catalogBacks: MpcSet | null = null;
let ownBacks: MpcSet | null = null;
/** The person's own MPC answer as the page sent it: read once this bundle's gallery is loaded, and again on a reload. */
let personalRaw: unknown = null;
/** Global MPC Fill fallback gallery (.ympc), lazily loaded only when Proxy mode requests it. */
let globalMpc: MpcGallery | null = null;
let globalMpcSeq = 0;
let globalMpcMeta: BundleInfo["mpc_gallery"] | null = null;
let globalMpcWanted = false;
let globalMpcLoading = false;
let inV2Space = false;
/** The person's MPC faces and backs, read against the loaded gallery (refused when for another model or size). */
function applyPersonal() {
  if (!recognizer) return;
  ownBacks = personalRaw ? parseMpc(personalRaw, frameNames, "back", mpcExpect) : null;
  recognizer.setMpc({ cards: personalRaw ? parseMpc(personalRaw, frameNames, "card", mpcExpect) : null, backs: [catalogBacks, ownBacks] });
}

function loadGlobalMpcInBackground(meta: BundleInfo["mpc_gallery"], base: string, seq: number) {
  if (!meta?.url || globalMpc || globalMpcLoading || !globalMpcWanted || inV2Space) return;
  globalMpcLoading = true;
  void (async () => {
    try {
      const bytes = await file(new URL(meta.url, base || self.location.origin).href, meta.bytes ?? 0, () => undefined, meta.sha256 ?? null);
      if (seq !== globalMpcSeq || !recognizer) return;
      const parsed = readMpcGallery(bytes);
      await enqueue(async () => {
        if (seq !== globalMpcSeq || !recognizer) return;
        globalMpc = parsed;
        if (globalMpcWanted && !inV2Space) recognizer.setMpc({ global: globalMpc });
      });
    } catch (e) {
      console.warn("The global MPC art gallery didn't load", e);
    } finally {
      if (seq === globalMpcSeq) globalMpcLoading = false;
    }
  })();
}
let arts: Art[] = [];
/** The bundle's own gallery (without the supplement), for the speed test's cards. */
let bundleArts: Art[] = [];
/** The bundle's gallery and the supplement's rows: what a bundle art model's matches number. */
let bundleAndSupplement: Art[] = [];
/** The v2 gallery last read, by its URL and pinned SHA-256: every v2 tier shares it, so a switch between tiers reads it once. */
let v2Gallery: { url: string; sha256: string | null; gallery: GalleryV2 } | null = null;

/**
 * A v2 art model's space (recognizer.ts `ArtSpace`): its gallery, read once, and its accurate tier's
 * graph when it escalates (dropped if optional escalation download fails). Null for a model of the bundle's gallery.
 */
async function spaceFor(embedFile: EmbedFile, base: string, onProgress?: (l: number, t: number) => void): Promise<ArtSpace | null> {
  if (!embedFile.gallery) return null;
  const url = new URL(embedFile.gallery.url, base || self.location.origin).href;
  const sha256 = embedFile.gallery.sha256 ?? null;
  if (v2Gallery?.url !== url || v2Gallery.sha256 !== sha256) {
    v2Gallery = { url, sha256, gallery: readGalleryV2(await file(url, embedFile.gallery.bytes, onProgress ?? (() => undefined), sha256)) };
  }
  const up = embedFile.escalate;
  let escalate: ArtSpace["escalate"] = null;
  if (up) {
    try {
      escalate = { graph: await file(new URL(up.url, base || self.location.origin).href, up.bytes, () => undefined), calibration: up.calibration };
    } catch (e) {
      console.warn("The scanner's escalation model didn't load", e);
    }
  }
  return { gallery: v2Gallery.gallery, calibration: embedFile.calibration ?? [1, 0], escalate };
}
const reply = (m: ArtWorkerReply, transfer: Transferable[] = []) => (self as DedicatedWorkerGlobalScope).postMessage(m, transfer);
/** Art reads asked of the page (the app reads them), by request number. */
const remoteWaiting = new Map<number, { resolve: (r: Awaited<ReturnType<RemoteEmbed>>) => void; reject: (e: Error) => void }>();
let remoteNext = 1;

const file = cachedFile;
const CACHE = SCAN_CACHE;

/** Where the card finder and the art model run now (accel.ts). */
const accel: WebAccel = { detector: null, embed: null };
/** Candidate report staged during a model switch until output validation accepts it. */
let switchingRole: "detector" | "embed" | null = null;
let stagedReport: AccelReport | null = null;
const stageOrCommit = (role: AccelRole, report: AccelReport) => {
  // Escalation uses the accurate tier privately; keep the primary model's accelerator report intact.
  if (role === "escalate") return;
  if (switchingRole === role) stagedReport = report;
  else accel[role] = report;
};
/** Whether this device tries the GPU (when opted in in Scan settings), from the load request. */
let gpuWanted = false;
/** The WebGPU build once asked for, or why there isn't one. */
let gpuOrt: Promise<{ ort: GpuOrt } | { skipped: string }> | null = null;

/** Gives a model's WASM session a GPU tier when this device opted in (recognizer.ts, `extras.accelerate`). */
const accelerateHook: Accelerate = async (role, cpu, graph, warm, checks) => {
  if (!gpuWanted) {
    stageOrCommit(role, { active: "cpu", engine: ENGINE_WASM, vendor: null, tried: [{ tier: "gpu", engine: ENGINE_WEBGPU, ok: false, reason: GPU_OFF_REASON }, { tier: "cpu", engine: ENGINE_WASM, ok: true }] });
    return cpu;
  }
  gpuOrt ??= loadGpuOrt().then(
    (o) => ({ ort: o }),
    (e: unknown) => ({ skipped: e instanceof Error ? e.message : String(e) }),
  );
  const g = await gpuOrt;
  try {
    const { session, report } = await accelerate({
      cpu: cpu as unknown as SessionLike,
      cpuTensor: ort.Tensor as never,
      gpu: "ort" in g ? g.ort : null,
      skipped: "skipped" in g ? g.skipped : undefined,
      graph,
      warm,
      checks,
      // The card finder's outputs are corners, a direction, a centre and a size: each value checked, not a cosine.
      geometry: role === "detector",
      // A session that hands back to the CPU later: the page hears at once, for Scan settings and timing records.
      onChange: (r) => {
        if (role !== "escalate" && accel[role] === r) reply({ type: "accel-changed", accel: accelNow() });
      },
    });
    stageOrCommit(role, report);
    return session as unknown as Session;
  } catch (e) {
    // The CPU's own warm-up didn't run (a model with inputs the check doesn't make): the CPU runs, the GPU unused.
    stageOrCommit(role, { active: "cpu", engine: ENGINE_WASM, vendor: null, tried: [{ tier: "gpu", engine: ENGINE_WEBGPU, ok: false, reason: `the check against the CPU didn't run: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300) }, { tier: "cpu", engine: ENGINE_WASM, ok: true }] });
    return cpu;
  }
};

/** Copies of the reports as they stand (a demotion changes them in place). */
const accelNow = (): WebAccel => structuredClone(accel) as { detector: AccelReport | null; embed: AccelReport | null };

async function load(info: BundleInfo, base: string, embedFile: EmbedFile, detectorFile: EmbedFile) {
  const t0 = performance.now();
  const urls = { detector: detectorFile.url, embed: embedFile.url, search: info.files.search, arts: info.files.arts, runtime: wasmUrl };
  const supplementUrl = info.files.supplement ?? null;
  const progress = new Map<string, [number, number]>();
  let lastReport = 0;
  const report = () => {
    const now = performance.now();
    if (now - lastReport < 150) return;
    lastReport = now;
    let loaded = 0;
    let total = 0;
    for (const [l, t] of progress.values()) {
      loaded += l;
      total += t;
    }
    reply({ type: "progress", loaded, total });
  };
  const get = (key: keyof typeof urls) => {
    const url = new URL(urls[key], key === "runtime" ? self.location.href : base || self.location.origin).href;
    // The WASM runtime's size isn't in the bundle info; about 15 MB.
    const size = key === "runtime" ? 15_000_000 : key === "embed" ? embedFile.bytes : key === "detector" ? detectorFile.bytes : (info.bytes?.[key] ?? 0);
    return file(url, size, (l, t) => {
      progress.set(key, [l, t]);
      report();
    });
  };
  // Artworks newer than the bundle, embedded by the server. Optional: without it the scanner
  // still knows every artwork in the bundle.
  const extra = supplementUrl
    ? file(new URL(supplementUrl, base || self.location.origin).href, info.bytes?.supplement ?? 0, (l, t) => {
        progress.set("supplement", [l, t]);
        report();
      }).catch((e) => {
        console.warn("The scanner's artwork supplement didn't load", e);
        return null;
      })
    : Promise.resolve(null);
  // MPC Autofill's card backs, known by their art (mpc.ts). Optional too.
  const backsUrl = info.mpc_backs?.url ?? null;
  const backs = backsUrl
    ? file(new URL(backsUrl, base || self.location.origin).href, info.mpc_backs?.bytes ?? 0, () => undefined).catch((e) => {
        console.warn("The MPC card backs didn't load", e);
        return null;
      })
    : Promise.resolve(null);
  const [runtime, detector, embed, search, artsFile, supplementFile, backsFile] = await Promise.all([get("runtime"), get("detector"), get("embed"), get("search"), get("arts"), extra, backs]);
  ort.env.wasm.wasmBinary = runtime;
  const gallery = parseArts(JSON.parse(new TextDecoder().decode(artsFile)));
  let supplement: Supplement | null = null;
  if (supplementFile) {
    try {
      supplement = parseSupplement(JSON.parse(new TextDecoder().decode(supplementFile)), info.version);
    } catch (e) {
      console.warn("The scanner's artwork supplement can't be read", e);
    }
  }
  const space = await spaceFor(embedFile, base, (l, t) => {
    progress.set("gallery", [l, t]);
    report();
  });
  globalMpcSeq += 1;
  const mpcSeq = globalMpcSeq;
  globalMpc = null;
  globalMpcLoading = false;
  globalMpcMeta = info.mpc_gallery ?? null;
  inV2Space = !!space;
  recognizer = await createRecognizer(ort as unknown as OrtLike, { detector, embed, search }, info.constants as unknown as BundleConstants, gallery, supplement, { mpcModel: mpcModel(info.version), accelerate: accelerateHook, space });
  frameNames = (info.constants as unknown as BundleConstants).frame_names ?? [];
  mpcExpect = { model: mpcModel(info.version), ...(recognizer.galleryDim != null ? { dim: recognizer.galleryDim } : {}) };
  catalogBacks = null;
  if (backsFile) {
    try {
      catalogBacks = parseMpc(JSON.parse(new TextDecoder().decode(backsFile)), frameNames, "back", mpcExpect);
    } catch (e) {
      console.warn("The MPC card backs can't be read", e);
    }
  }
  applyPersonal();
  // Gallery order, then the supplement's rows: the indices the recognizer reports (a v2 model's: its own
  // gallery's; MPC sets are embedded by the bundle's model, so they apply only outside a v2 space).
  bundleAndSupplement = supplement ? gallery.concat(supplement.arts) : gallery;
  arts = space ? space.gallery.arts : bundleAndSupplement;
  bundleArts = gallery;
  // Only now that this bundle's files are here (and cached) and the recognizer runs, drop the ones
  // the server no longer names: older bundles, a replaced embed graph, other supplements. Dropping
  // them first, a cut-short download could leave the phone with neither embed graph offline.
  const cache = await caches.open(CACHE).catch(() => null);
  if (cache) {
    const named = namedPaths(info, base || self.location.origin);
    for (const req of await cache.keys()) {
      if (isStale(req.url, named)) await cache.delete(req);
      // An older answer of the MPC card backs (each is named by its hash).
      else if (new URL(req.url).pathname === "/api/scan/mpc-backs" && (!backsUrl || req.url !== new URL(backsUrl, base || self.location.origin).href)) await cache.delete(req);
    }
  }
  base_ = base;
  reply({ type: "ready", ms: performance.now() - t0, arts: arts.length, accel: accelNow() });
  if (globalMpcWanted && !inV2Space && globalMpcMeta) loadGlobalMpcInBackground(globalMpcMeta, base, mpcSeq);
}

/** The server's origin the bundle files are fetched from (set by `load`). */
let base_ = "";

/** Swap the art match's query model for another (Scan settings): the rest stays loaded. */
async function useEmbed(embedFile: EmbedFile) {
  if (!recognizer) throw new Error("The card recognizer isn't loaded");
  const graph = await file(new URL(embedFile.url, base_ || self.location.origin).href, embedFile.bytes, () => undefined);
  const space = await spaceFor(embedFile, base_);
  await keepingAccel("embed", () => recognizer!.setEmbed(graph, space));
  inV2Space = !!space;
  // The set lock's pool and the look's kept frames number artworks by the gallery now searched.
  arts = space ? space.gallery.arts : bundleAndSupplement;
  // The set lock, if on, again over the gallery searched now (the recognizer dropped the old numbers).
  if (poolKeys) recognizer.setPool(poolIndices(arts, poolKeys));
  if (inV2Space || !globalMpcWanted) recognizer.setMpc({ global: null });
  else if (globalMpc) recognizer.setMpc({ global: globalMpc });
  else if (globalMpcMeta) loadGlobalMpcInBackground(globalMpcMeta, base_, globalMpcSeq);
}

/** The set lock's printings, as the page last set them (null: off), to pool them again after a model switch. */
let poolKeys: { illustrations: string[]; ids: string[] } | null = null;

/**
 * Switch a model with `swap`: keeps the candidate's accelerator report staged privately until `swap`
 * validates and commits the replacement session, so a concurrent `accel` query never observes an
 * unaccepted candidate's report and a failed switch leaves the running model's report untouched.
 */
async function keepingAccel(role: "detector" | "embed", swap: () => Promise<void>) {
  switchingRole = role;
  stagedReport = null;
  try {
    await swap();
    if (stagedReport) accel[role] = stagedReport;
  } finally {
    switchingRole = null;
    stagedReport = null;
  }
}

// The printing look (look.ts) runs in its own worker (look.worker.ts), so comparing printings never
// holds up the camera's frames here. This one keeps the last few frames with a card in them while
// the look is on, for the card's side of the comparison.
let keepFrames = false;
const lookFrames = new LookFrames(3);
/** The card the last kept frame was led by: when another card leads, the frames before are another card's. */
let framesOf: string | null = null;

/** Swap the card finder (detector) for another (Scan settings): the rest stays loaded. */
async function useDetector(f: EmbedFile) {
  if (!recognizer) throw new Error("The card recognizer isn't loaded");
  const graph = await file(new URL(f.url, base_ || self.location.origin).href, f.bytes, () => undefined);
  await keepingAccel("detector", () => recognizer!.setDetector(graph));
}

/**
 * Serialize recognizer and ONNX Runtime operations in FIFO order so WebGPU/JSEP and WASM
 * sessions never see overlapping `session.run()` calls ("Session already started"). Out-of-band
 * queries (`embed-reply`, `accel`, `sample`, `keep-frames`, `frames`) bypass this queue.
 */
let work: Promise<void> = Promise.resolve();
const enqueue = (fn: () => Promise<void>): Promise<void> => {
  const next = work.then(fn, fn);
  work = next.catch(() => undefined);
  return next;
};

self.onmessage = (event: MessageEvent<ArtWorkerRequest>): Promise<void> => {
  const m = event.data;
  if (m.type === "embed-reply") {
    const w = remoteWaiting.get(m.req);
    remoteWaiting.delete(m.req);
    if (w) {
      if (m.data && m.rows && m.dim) w.resolve({ data: m.data, rows: m.rows, dim: m.dim, ms: m.ms });
      else w.reject(new Error(m.error ?? "The art wasn't read elsewhere"));
    }
    return Promise.resolve();
  }
  if (m.type === "accel") {
    reply({ type: "accel", id: m.id, accel: accelNow() });
    return Promise.resolve();
  }
  if (m.type === "sample") {
    try {
      reply({ type: "sampled", id: m.id, cards: speedCards(bundleArts, m.count) });
    } catch {
      reply({ type: "sampled", id: m.id, cards: [] });
    }
    return Promise.resolve();
  }
  if (m.type === "keep-frames") {
    keepFrames = m.on;
    if (!m.on) {
      lookFrames.clear();
      framesOf = null;
    }
    return Promise.resolve();
  }
  if (m.type === "frames") {
    // Copies, handed over: the ring keeps its own for another look at the same card.
    const frames = lookFrames.of(m.index).map((f) => ({ width: f.image.width, height: f.image.height, quad: f.quad, buffer: f.image.data.slice().buffer as ArrayBuffer }));
    reply({ type: "frames", id: m.id, frames }, frames.map((f) => f.buffer));
    return Promise.resolve();
  }

  return enqueue(async () => {
    try {
      if (m.type === "load") {
        gpuWanted = m.gpu === true;
        await load(m.info, m.base, m.embed, m.detector);
      } else if (m.type === "embed") {
        try {
          await useEmbed(m.embed);
          // The new model's tier, told at once (Scan settings and the timing records read it meanwhile).
          reply({ type: "accel-changed", accel: accelNow() });
          reply({ type: "embedded", id: m.id, error: null });
        } catch (e) {
          reply({ type: "embedded", id: m.id, error: e instanceof Error ? e.message : String(e) });
        }
      } else if (m.type === "detector") {
        try {
          await useDetector(m.file);
          reply({ type: "accel-changed", accel: accelNow() });
          reply({ type: "embedded", id: m.id, error: null });
        } catch (e) {
          reply({ type: "embedded", id: m.id, error: e instanceof Error ? e.message : String(e) });
        }
      } else if (m.type === "reset") {
        // The frames kept for the look stay: a card filed and then said to be the wrong printing is
        // still in view (Codex review of #172). A frame with no card ends them, or a photo (`frames`).
        recognizer?.reset();
        if (m.frames) {
          lookFrames.clear();
          framesOf = null;
        }
      } else if (m.type === "mpc") {
        // The person's own MPC images (the page fetched them signed in): faces matched beside the
        // gallery, backs beside MPC Autofill's.
        // (Read once the gallery is loaded; refused when for another embedding model or vector size.)
        personalRaw = m.personal;
        applyPersonal();
      } else if (m.type === "global-mpc") {
        globalMpcWanted = m.on;
        if (!m.on || inV2Space) {
          recognizer?.setMpc({ global: null });
        } else if (globalMpc) {
          recognizer?.setMpc({ global: globalMpc });
        } else if (globalMpcMeta) {
          loadGlobalMpcInBackground(globalMpcMeta, base_, globalMpcSeq);
        }
      } else if (m.type === "pool") {
        if (!recognizer) throw new Error("The card recognizer isn't loaded");
        poolKeys = m.keys ?? null;
        const indices = m.keys ? poolIndices(arts, m.keys) : null;
        const ok = recognizer.setPool(indices);
        reply({ type: "pooled", id: m.id, arts: ok ? (indices?.length ?? 0) : -1 });
      } else if (m.type === "locate") {
        // The placement gate's pass: the card finder alone. The frame goes back with the answer,
        // for the gate to keep while it may be the sharpest of the placement.
        if (!recognizer) throw new Error("The card recognizer isn't loaded");
        const located = await recognizer.locate({ width: m.width, height: m.height, data: new Uint8ClampedArray(m.buffer) }, m.handed);
        reply({ type: "located", id: m.id, located, buffer: m.buffer }, [m.buffer]);
      } else if (m.type === "refind") {
        if (!recognizer) throw new Error("The card recognizer isn't loaded");
        reply({ type: "refound", id: m.id, quad: await recognizer.refind({ width: m.width, height: m.height, data: new Uint8ClampedArray(m.buffer) }, m.quad) });
      } else if (m.type === "identify" || m.type === "match-at") {
        if (!recognizer) throw new Error("The card recognizer isn't loaded");
        const frame = { width: m.width, height: m.height, data: new Uint8ClampedArray(m.buffer) };
        // Read in the app's own code: each embedding is asked of the page, which asks the app.
        const remote: RemoteEmbed | undefined =
          m.type === "match-at" && m.remote
            ? (quad, cuts) =>
                new Promise((resolve, reject) => {
                  const req = remoteNext++;
                  remoteWaiting.set(req, { resolve, reject });
                  reply({ type: "embed-request", id: m.id, req, quad, cuts });
                })
            : undefined;
        const result = m.type === "match-at" ? await recognizer.matchAt(frame, m.handed, { turn: m.turn, remote }) : await recognizer.identify(frame, (quad) => reply({ type: "seen", id: m.id, quad }), m.quad);
        // With the look on, keep a copy of a frame with a card in it, for the look's side of the
        // comparison: the frame and quad this match used, under every artwork it matched (a title
        // read or Not this card can settle on one that wasn't the best). Copied into reused buffers.
        // A frame with no card ends the ones kept: the next card may be another copy of the same art.
        // Another card leading (one slid in with no empty frame between) ends them too.
        if (keepFrames) {
          const all = [...result.matches, ...(result.pool ?? [])];
          const leader = result.quad ? leadingCard(all) : null;
          if (!leader || leader !== framesOf) lookFrames.clear();
          framesOf = leader;
          const tops = leader ? lookTops(all) : [];
          if (tops.length > 0) lookFrames.add(m.width, m.height, new Uint8ClampedArray(m.buffer), result.quad!, tops);
        }
        reply({ type: "result", id: m.id, result, buffer: m.buffer }, [m.buffer]);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (m.type === "identify" || m.type === "match-at" || m.type === "locate") reply({ type: "failed", id: m.id, message, buffer: m.buffer }, [m.buffer]);
      else if (m.type === "refind") reply({ type: "refound", id: m.id, quad: null, error: message });
      else if (m.type === "pool") reply({ type: "pooled", id: m.id, arts: -1 });
      else reply({ type: "error", message });
    }
  });
};
