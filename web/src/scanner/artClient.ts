// Main-thread side of the art recognizer: starts the worker, loads the bundle the server names,
// and hands it frames one at a time.

import { api, API_BASE } from "../api";
import { SERVER_MAX_IDS, serverId, type LookCandidate, type LookDone, type LookWorkerReply, type LookWorkerRequest, type ServerLooks, type WireFrame } from "./look";
import type { ModelOption, ModelsInfo } from "./models";
import type { Handed, Located, Recognition, RemoteEmbed } from "./recognizer";
import type { SpeedCard } from "./speed";
import { followPersonalMpc } from "./mpc";
import { hardwareAdapter, savedGpu, type AccelReport, type WebAccel } from "./accel";
import type { Quad, RgbaImage } from "./types";

export interface BundleInfo {
  version: string;
  ready: boolean;
  error: string | null;
  /** `supplement`: artworks the bundle doesn't know, embedded by Yama (server/src/scan_art.rs); null or absent when there are none. */
  files: { detector: string; embed: string; search: string; arts: string; supplement?: string | null };
  /** Unzipped sizes, for progress. */
  bytes: { detector: number; embed: number; search: number; arts: number; supplement?: number };
  constants: Record<string, unknown> | null;
  /** What each of the scanner's slots can run (models.ts); absent from servers before 20 Nov 2026. */
  models?: Partial<ModelsInfo> | null;
  /**
   * MPC Autofill's card backs the server embedded (server/src/scan_mpc.rs; mpc.ts), named by their
   * hash; absent while there are none, and from servers before 10 Dec 2026.
   */
  mpc_backs?: { url: string; bytes: number; rows: number } | null;
  /** Global MPC Fill fallback `.ympc` vector gallery (mpcGallery.ts), absent while not built. */
  mpc_gallery?: { url: string; bytes: number; sha256?: string | null; rows: number } | null;
}

/** An art query model's file, as the worker loads it, and for a v2 model its gallery, calibration and accurate tier. */
export interface EmbedFile {
  url: string;
  bytes: number;
  gallery?: { url: string; bytes: number; sha256?: string | null } | null;
  calibration?: [number, number] | null;
  escalate?: { url: string; bytes: number; calibration: [number, number] } | null;
}

/** The worker's file for an art option (`file` set), with what a v2 option brings (models.ts): its gallery and the accurate tier it escalates to. */
export function embedFileOf(option: ModelOption & { file: string }, info: Pick<BundleInfo, "models">): EmbedFile {
  const out: EmbedFile = { url: option.file, bytes: option.bytes ?? 0 };
  if (!option.gallery) return out;
  out.gallery = { url: option.gallery, bytes: option.galleryBytes ?? 0, ...(option.gallerySha256 ? { sha256: option.gallerySha256 } : {}) };
  out.calibration = option.calibration ?? null;
  const up = option.escalate ? info.models?.art?.options.find((o) => o.id === option.escalate) : null;
  // The accurate tier searches the same gallery, so only one that names it is asked.
  if (up?.file && up.gallery === option.gallery) out.escalate = { url: up.file, bytes: up.bytes ?? 0, calibration: up.calibration ?? [1, 0] };
  return out;
}

export type ArtWorkerRequest =
  /** `gpu`: try the GPU tier (accel.ts): this device chose "Try the GPU in the browser" in Scan settings; off when left out. */
  | { type: "load"; info: BundleInfo; base: string; embed: EmbedFile; detector: EmbedFile; gpu?: boolean }
  /** Where the card finder and the art model run now (accel.ts). */
  | { type: "accel"; id: number }
  | { type: "embed"; id: number; embed: EmbedFile }
  /** Keep the last few frames with a card in them, for the printing look (look.ts), or stop. */
  | { type: "keep-frames"; on: boolean }
  /** Copies of the kept frames whose best match was artwork `index`. */
  | { type: "frames"; id: number; index: number }
  /** `frames`: also forget the frames kept for the printing look (a photo is another view). */
  | { type: "reset"; frames?: boolean }
  | { type: "detector"; id: number; file: EmbedFile }
  | { type: "pool"; id: number; keys: PoolKeys | null }
  /** A few of the bundle gallery's cards, for the speed test (speed.ts, `speedCards`). */
  | { type: "sample"; id: number; count: number }
  /** The person's own MPC images (`GET /api/scan/mpc-supplement`, mpc.ts), or null for none. */
  | { type: "mpc"; personal: unknown }
  /** Enable or disable lazy fetching & search of the global MPC Fill gallery (Proxy finish only). */
  | { type: "global-mpc"; on: boolean }
  /** `quad`: the card's corners in this frame, from a `locate` of it: the finder isn't run again. */
  | { type: "identify"; id: number; width: number; height: number; buffer: ArrayBuffer; quad?: Quad | null }
  /** The card finder alone (the placement gate, gate.ts); with `handed`, the card is described at corners found elsewhere. */
  | { type: "locate"; id: number; width: number; height: number; buffer: ArrayBuffer; handed?: Handed }
  /** The art at corners found elsewhere (the app's own card finder): recognizer.ts, `matchAt`. */
  | { type: "match-at"; id: number; width: number; height: number; buffer: ArrayBuffer; handed: Handed; turn?: boolean; remote?: boolean }
  /** The card's corners again, in its own full-resolution cut (refind.ts). */
  | { type: "refind"; id: number; width: number; height: number; buffer: ArrayBuffer; quad: Quad }
  /** The answer to an `embed-request`: the embedding's rows, or why there isn't one. */
  | { type: "embed-reply"; req: number; data?: Float32Array; rows?: number; dim?: number; ms?: number; error?: string };

export type ArtWorkerReply =
  | { type: "progress"; loaded: number; total: number }
  | { type: "ready"; ms: number; arts: number; accel?: WebAccel }
  | { type: "accel"; id: number; accel: WebAccel }
  /** Unasked: a model's GPU session handed back to the CPU (accel.ts); the reports as they stand. */
  | { type: "accel-changed"; accel: WebAccel }
  | { type: "error"; message: string }
  | { type: "pooled"; id: number; arts: number }
  | { type: "embedded"; id: number; error: string | null }
  | { type: "frames"; id: number; frames: WireFrame[] }
  /** Where the card finder placed the card in an `identify` frame, sent before its art is matched. */
  | { type: "seen"; id: number; quad: Quad | null }
  | { type: "located"; id: number; located: Located; buffer: ArrayBuffer }
  | { type: "refound"; id: number; quad: Quad | null; error?: string }
  | { type: "sampled"; id: number; cards: SpeedCard[] }
  | { type: "result"; id: number; result: Recognition; buffer: ArrayBuffer }
  /** A `match-at` with `remote` asks the page to read the art at these corners elsewhere (the app's own code). */
  | { type: "embed-request"; id: number; req: number; quad: Quad; cuts?: number[] }
  | { type: "failed"; id: number; message: string; buffer: ArrayBuffer };

export type { LookDone } from "./look";

/** The short side of the frames the recognizer is given. The bundle's detector looks at 640 px. */
export const RECOGNIZER_SHORT_SIDE = 640;

/** What the set lock matches: the artworks of these printings. */
export interface PoolKeys {
  illustrations: string[];
  /** Scryfall IDs, for printings without illustration data. */
  ids: string[];
}

export interface ArtRecognizer {
  /**
   * Takes ownership of `image.data`'s buffer. `onSeen` hears where the card finder placed the card
   * (or null) before the art is matched, for the outline (outline.ts).
   */
  identify(image: RgbaImage, onSeen?: (quad: Quad | null) => void, at?: Quad | null): Promise<Recognition>;
  /**
   * The card finder alone, for the placement gate (gate.ts): where the card is in `image`, how
   * sharp, and its thumbnail. Takes `image.data`'s buffer and hands the frame back as `image`,
   * whole, so the gate can keep it and have it read later (`identify(image, undefined, quad)`).
   */
  locate(image: RgbaImage, handed?: Handed): Promise<Located & { image: RgbaImage }>;
  /**
   * The art at corners the app's own card finder placed on this very frame (none: no card), as
   * recognizer.ts's `matchAt`. Takes `image.data`'s buffer, as identify does.
   */
  matchAt(image: RgbaImage, handed: Handed, opts?: { turn?: boolean; remote?: RemoteEmbed }): Promise<Recognition>;
  /** The card's corners in another picture of it, near `was`, or null (recognizer.ts). Takes `image.data`'s buffer. None from fakes. */
  refind?(image: RgbaImage, was: Quad): Promise<Quad | null>;
  /** Forget the card being tracked (between photos, say). */
  reset(opts?: { frames?: boolean }): void;
  /**
   * Match only these artworks as well (the set lock), into `Recognition.pool`; null stops. Resolves
   * to how many of the bundle's artworks they are, or -1 when this bundle can't be searched by part.
   */
  setPool(keys: PoolKeys | null): Promise<number>;
  dispose(): void;
  /**
   * The bundle version and embed graph this recognizer runs (`embedIdentity`): the bundle's
   * `embed.onnx` or one of Yama's query models. Kept photos and diagnostics carry it, so the server
   * records the model and bundle the phone really ran (a tab open across a change included).
   */
  readonly embed: string;
  /** The art slot's option it runs (models.ts), for records and Scan settings. */
  readonly art: string;
  /**
   * Run this art model from now on, without reloading the rest (Scan settings). Frames already
   * being read finish with the one before. Rejects, keeping the one before, if it can't be loaded.
   */
  useArt(option: ModelOption): Promise<void>;
  /** The look slot's option it runs ("off" for none). */
  readonly look: string;
  /** Load this look model (null: none). Rejects, keeping none, if it can't be loaded. */
  useLook(option: ModelOption | null): Promise<void>;
  /**
   * Compare these printings' pictures with the last few frames whose best match was artwork
   * `index` (the card found), reporting each score as it comes; stops with `signal`. Rejects when
   * no look model is loaded or no frame of the card is kept.
   */
  lookAt(index: number, candidates: LookCandidate[], onScore: (id: string, score: number) => void, signal?: AbortSignal, frames?: Promise<WireFrame[]>): Promise<LookDone>;
  /**
   * The frames kept of artwork `index` now, for a look that starts later (`lookAt`'s `frames`): a
   * card filed before its printing is settled (card first, printing after) has left the view by
   * then, and its frames with it. Asked before the next frame is read, they're this card's.
   */
  keepLook?(index: number): Promise<WireFrame[]>;
  /** The card finder (detector slot) it runs, by option id. */
  readonly detector: string;
  /** Find cards with this card finder from now on, as useArt does for the art model. */
  useDetector(option: ModelOption): Promise<void>;
  /** `count` of the bundle gallery's cards for the speed test (speed.ts, `speedCards`); none from fakes. */
  sample?(count: number): Promise<SpeedCard[]>;
  /**
   * Where the card finder, the art model and the look model run now (accel.ts): the GPU or the CPU,
   * and every tier tried with why not, asked of both workers. None from fakes.
   */
  accel?(): Promise<WebAccel>;
  /**
   * The same as it last stood, at once: kept up to date by the workers, which say as soon as a GPU
   * session hands back to the CPU (for timing records). None from fakes.
   */
  accelNow?(): WebAccel;
  /** Hear each change of `accelNow`; returns how to stop hearing. */
  onAccel?(listener: (a: WebAccel) => void): () => void;
  /** Toggle global MPC Fill fallback gallery (.ympc): fetched & searched only when Proxy finish is active. */
  setGlobalMpc?(on: boolean): void;
}

/** What kept photos and diagnostics say ran when the scanner read text only, with no art model. */
export const NO_ART_MODEL = "none";

/** `<bundle version>/<embed file>`: the art model a recognizer loaded from this bundle info (its `files.embed`, or `file`). */
export const embedIdentity = (info: Pick<BundleInfo, "version" | "files">, file: string = info.files.embed): string => `${info.version}/${file.split("/").pop() ?? ""}`;

/**
 * The art option a bundle info's `files.embed` is: the listed option with that file, else (servers
 * before `models`) "bundle" for the bundle's own, or the file's name.
 */
export const defaultArtId = (info: Pick<BundleInfo, "files" | "models">): string => {
  const listed = info.models?.art?.options.find((o) => o.file === info.files.embed);
  if (listed) return listed.id;
  const name = info.files.embed.split("/").pop() ?? "";
  return name === "embed.onnx" ? "bundle" : name.replace(/\.onnx$/, "");
};

/** The detector option a bundle info's `files.detector` is: the listed option with that file, else the bundle's. */
export const defaultDetectorId = (info: Pick<BundleInfo, "files" | "models">): string =>
  info.models?.detector?.options.find((o) => o.file === info.files.detector)?.id ?? "bundle-detector";

export type LoadState = { kind: "downloading"; loaded: number; total: number } | { kind: "preparing" };

/** The last ready bundle's info, kept on the device: the API isn't cached, the bundle files are. */
const INFO_KEY = "yama-scan-bundle";

/**
 * The server's bundle info, or when it can't be reached (offline), the last one that loaded here
 * (kept once the recognizer is ready, so its files are all in the cache; a cut-short download of
 * a new embed graph, say, leaves the previous info and files for offline use).
 */
export async function scanBundleInfo(): Promise<BundleInfo | null> {
  try {
    return await api<BundleInfo>(`/api/scan/bundle?can=${(await deviceCan()).join(",")}`);
  } catch (e) {
    const kept = localStorage.getItem(INFO_KEY);
    if (!kept) throw e;
    return JSON.parse(kept) as BundleInfo;
  }
}

/**
 * What this device tells the server it can run (`GET /api/scan/bundle?can=`, server/src/scan.rs), so
 * it lists only the model options this device runs everything of:
 * - `cuts`: this build feeds an art model's `cuts` input (recognizer.ts, the embed cascade);
 * - `settle`: it runs the rule of a look option that settles when sure (look.ts, `lookSettles`);
 * - `webgpu`: this device chose "Try the GPU in the browser" (Scan settings) and the browser has a hardware adapter (accel.ts);
 * - `whole224`: this build feeds a v2 art model the whole card at 224 × 224 and searches its own gallery
 *   (warp.ts, galleryV2.ts; docs/scanner.md, "Scanner v2");
 * - `tflite`: the Android app's LiteRT runs a `.tflite` model. A v2 option's `.tflite` twin is then
 *   listed beside its `.onnx` file, which the web view runs if the app's copy fails;
 * - `litert-gpu`, `litert-npu`: the Android app's LiteRT registered that accelerator here.
 */
export function bundleCan(o: { webgpu: boolean; native: { litert: boolean; available: readonly string[] } | null }): string[] {
  const can = ["cuts", "settle", "whole224"];
  if (o.webgpu) can.push("webgpu");
  if (o.native?.litert) can.push("tflite");
  if (o.native?.litert) {
    if (o.native.available.includes("npu")) can.push("litert-npu");
    if (o.native.available.includes("gpu")) can.push("litert-gpu");
  }
  return can;
}

async function deviceCan(): Promise<string[]> {
  const webgpu = savedGpu() ? (await hardwareAdapter().catch(() => ({ ok: false as const }))).ok : false;
  // A dynamic import: nativeCamera.ts reads this file's constants.
  const native = await import("./nativeCamera").then((m) => m.nativeAccelerators()).catch(() => null);
  return bundleCan({ webgpu, native });
}

/** How long the server's look vectors are waited for at most; the look makes its own meanwhile. */
export const SERVER_LOOKS_TIMEOUT_MS = 4000;

/**
 * The server's vectors for these printings by this look model (`model`: its file's name, as the
 * look's worker keys its cache), from `GET /api/scan/looks` (server/src/scan_look.rs). Null
 * offline, on a failure or after `timeoutMs`, so the look makes its own. Needs only the printings,
 * not the scan sheet: a card already filed gets its printing's look the same way.
 */
export async function serverLooks(model: string, candidates: readonly LookCandidate[], timeoutMs = SERVER_LOOKS_TIMEOUT_MS): Promise<{ looks: ServerLooks["looks"] | null; ms: number | null }> {
  if (candidates.length === 0 || (typeof navigator !== "undefined" && navigator.onLine === false)) return { looks: null, ms: null };
  const t0 = performance.now();
  const ids = [...new Set(candidates.map(serverId))].slice(0, SERVER_MAX_IDS).join(",");
  try {
    const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined;
    const answer = await api<ServerLooks>(`/api/scan/looks?model=${encodeURIComponent(model)}&ids=${encodeURIComponent(ids)}`, { signal });
    return { looks: answer.model ? (answer.looks ?? []) : [], ms: performance.now() - t0 };
  } catch {
    return { looks: null, ms: null };
  }
}

/** How long a load waits for another tab's before going ahead without the lock. */
const LOAD_LOCK_WAIT_MS = 60_000;

/**
 * Run `load` holding a lock shared by this browser's tabs (the Web Locks API), waiting at most
 * `wait` ms for another tab's load; without the API, or after that, it runs anyway. `signal`
 * (the speed test's Stop) ends the wait, and then nothing is loaded.
 */
export async function oneLoadAtATime<T>(load: () => Promise<T>, wait = LOAD_LOCK_WAIT_MS, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new Error("Stopped");
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return load();
  const gaveUp = new AbortController();
  const timer = setTimeout(() => gaveUp.abort(), wait);
  // Aborting the request once the lock is held changes nothing; before, it ends the wait.
  const stop = () => gaveUp.abort();
  signal?.addEventListener("abort", stop, { once: true });
  let started = false;
  try {
    return await locks.request(INFO_KEY, { signal: gaveUp.signal }, () => {
      started = true;
      clearTimeout(timer);
      return load();
    });
  } catch (e) {
    // Gave up waiting (the lock never came): load anyway. A failure of the load itself stands.
    if (!started) {
      if (signal?.aborted) throw new Error("Stopped");
      return load();
    }
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/**
 * Start the recognizer with `art` (the art slot's option to run, models.ts; the bundle info's
 * `files.embed` when not given), from `info` (fetched when not given). Resolves null when the
 * server doesn't have the bundle yet (it starts downloading it; the scanner reads text meanwhile).
 * Rejects on a real failure. A chosen art model that won't load (not cached, opening offline) gives
 * way to the bundle info's own embed graph, unless `fallback` is false (the speed test, which must
 * time the models it names). `signal` ends a load under way, its worker with it.
 */
export async function loadArtRecognizer(
  onState?: (s: LoadState) => void,
  /** `gpu`: try the GPU tier (accel.ts); when not given, as this device chose in Scan settings (off unless it did). */
  opts: { info?: BundleInfo | null; art?: ModelOption | null; detector?: ModelOption | null; fallback?: boolean; signal?: AbortSignal; gpu?: boolean } = {},
): Promise<ArtRecognizer | null> {
  if (typeof Worker === "undefined" || typeof WebAssembly === "undefined") return null;
  const info = opts.info !== undefined ? opts.info : await scanBundleInfo();
  if (!info?.ready || !info.constants) return null;
  const fallback = { id: defaultArtId(info), file: info.files.embed, bytes: info.bytes.embed };
  const art = opts.art?.file ? { id: opts.art.id, file: opts.art.file, bytes: opts.art.bytes ?? 0, embed: embedFileOf({ ...opts.art, file: opts.art.file }, info) } : fallback;
  const bundleFinder = { id: defaultDetectorId(info), file: info.files.detector, bytes: info.bytes.detector };
  const finder = opts.detector?.file ? { id: opts.detector.id, file: opts.detector.file, bytes: opts.detector.bytes ?? 0 } : bundleFinder;
  const gpu = opts.gpu ?? savedGpu();
  try {
    return await startRecognizer(info, art, finder, onState, opts.signal, gpu);
  } catch (e) {
    if ((art.file === fallback.file && finder.file === bundleFinder.file) || opts.fallback === false || opts.signal?.aborted) throw e;
    console.warn(`The models chosen (${art.id}, ${finder.id}) didn't load; running the defaults`, e);
    return startRecognizer(info, fallback, bundleFinder, onState, opts.signal, gpu);
  }
}

async function startRecognizer(
  info: BundleInfo,
  art: { id: string; file: string; bytes: number; embed?: EmbedFile },
  detector: { id: string; file: string; bytes: number },
  onState?: (s: LoadState) => void,
  signal?: AbortSignal,
  gpu = false,
): Promise<ArtRecognizer> {
  if (signal?.aborted) throw new Error("Stopped");
  const worker = new Worker(new URL("./art.worker.ts", import.meta.url), { type: "module" });
  // Stopped before it's ready (waiting for another tab's load, downloading, compiling): the worker
  // goes now. Once it's ready, its owner ends it (dispose).
  const endOnStop = () => worker.terminate();
  signal?.addEventListener("abort", endOnStop, { once: true });
  const pending = new Map<number, { resolve: (r: Recognition) => void; reject: (e: Error) => void }>();
  const refinding = new Map<number, { resolve: (q: Quad | null) => void; reject: (e: Error) => void }>();
  const locating = new Map<number, { resolve: (l: Located & { buffer: ArrayBuffer }) => void; reject: (e: Error) => void }>();
  /** Who hears where the finder placed the card in each frame being identified. */
  const seeing = new Map<number, (quad: Quad | null) => void>();
  /** Who reads the art elsewhere for each `matchAt` that asked to (the app's own code). */
  const remotes = new Map<number, RemoteEmbed>();
  const pooling = new Map<number, (arts: number) => void>();
  const embedding = new Map<number, (error: string | null) => void>();
  const framing = new Map<number, (frames: WireFrame[]) => void>();
  /** The frames the art worker kept of artwork `index`, as they are when this is asked. */
  const keptFrames = (index: number): Promise<WireFrame[]> => {
    if (disposed) return Promise.reject(new Error("The scanner is closed"));
    if (workerFailed) return Promise.reject(new Error(workerFailed));
    const fid = nextId++;
    return new Promise<WireFrame[]>((resolve) => {
      framing.set(fid, resolve);
      worker.postMessage({ type: "frames", id: fid, index } satisfies ArtWorkerRequest);
    });
  };
  const sampling = new Map<number, (cards: SpeedCard[]) => void>();
  // The printing look's own worker (look.worker.ts), started when a look model is chosen.
  let lookWorker: Worker | null = null;
  const lookLoads = new Map<number, (error: string | null) => void>();
  /** Where the look model runs, once loaded (accel.ts), kept up to date by its worker. */
  let lookAccel: AccelReport | null = null;
  /** Where the card finder and the art model run, kept up to date by the art worker. */
  let artAccel: WebAccel = { detector: null, embed: null };
  const accelListeners = new Set<(a: WebAccel) => void>();
  const accelAsks = new Map<number, (a: WebAccel) => void>();
  const lookAccelAsks = new Map<number, (a: AccelReport | null) => void>();
  const accelSnapshot = (): WebAccel => ({ detector: artAccel.detector ?? null, embed: artAccel.embed ?? null, look: lookNow === "off" ? null : lookAccel });
  const accelChanged = () => {
    const a = accelSnapshot();
    for (const l of accelListeners) {
      try {
        l(a);
      } catch (e) {
        console.warn("A listener for where the scanner's models run failed", e);
      }
    }
  };
  const settleLookAccel = () => {
    for (const p of lookAccelAsks.values()) p(null);
    lookAccelAsks.clear();
  };
  const looks = new Map<number, { onScore: (id: string, score: number) => void; done: (r: LookDone | null, error: string | null) => void }>();
  let lookNow = "off";
  /** The look model file loaded in its worker, for the option running now. */
  let lookFile: string | null = null;
  let lookSwitching: Promise<unknown> = Promise.resolve();
  const lookStopped = (error: string) => {
    for (const p of lookLoads.values()) p(error);
    lookLoads.clear();
    for (const l of looks.values()) l.done(null, error);
    looks.clear();
    settleLookAccel();
  };
  const startLookWorker = (): Worker => {
    if (lookWorker) return lookWorker;
    const w = new Worker(new URL("./look.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e: MessageEvent<LookWorkerReply>) => {
      const m = e.data;
      if (m.type === "ready") {
        const current = !m.error && lookWorker === w;
        if (current) lookAccel = m.accel ?? null;
        lookLoads.get(m.id)?.(m.error);
        lookLoads.delete(m.id);
        if (current) accelChanged();
      } else if (m.type === "accel") {
        // A look worker since replaced answers for a model no longer running: its report isn't kept.
        if (lookWorker === w) lookAccel = m.accel;
        lookAccelAsks.get(m.id)?.(lookWorker === w ? m.accel : null);
        lookAccelAsks.delete(m.id);
      } else if (m.type === "accel-changed") {
        if (lookWorker === w) {
          lookAccel = m.accel;
          accelChanged();
        }
      } else if (m.type === "score") looks.get(m.id)?.onScore(m.candidate, m.score);
      else if (m.type === "need") {
        // The look's printings this device hasn't embedded: the server may have them.
        void serverLooks(m.model, m.candidates).then(({ looks: answer, ms }) => {
          if (lookWorker === w) w.postMessage({ type: "keys", id: m.id, looks: answer, ms } satisfies LookWorkerRequest);
        });
      }
      else if (m.type === "done") {
        const { type: _type, id: _id, error, ...done } = m;
        looks.get(m.id)?.done(error ? null : done, error);
        looks.delete(m.id);
      }
    };
    w.onerror = (e) => {
      lookStopped(e.message || "The printing look stopped");
      w.terminate();
      if (lookWorker === w) {
        lookWorker = null;
        lookAccel = null;
        accelChanged();
      }
      lookNow = "off";
      lookFile = null;
      if (!disposed && !workerFailed) worker.postMessage({ type: "keep-frames", on: false } satisfies ArtWorkerRequest);
    };
    lookWorker = w;
    return w;
  };
  let nextId = 1;
  let disposed = false;
  let workerFailed: string | null = null;
  let now = art;
  /** The card finder running: the one chosen when it started (Scan settings may switch it later). */
  let finder = detector;
  /** Model switches (art and card finder), one after another, so the last one asked for is the one that runs. */
  let switching: Promise<unknown> = Promise.resolve();
  const base = API_BASE || location.origin;

  // The worker drops cached files this info doesn't name, then the info is kept for offline use:
  // one load at a time across this browser's tabs, so two tabs loading different bundle info (the
  // server just switched) can't each drop the files the other cached.
  await oneLoadAtATime(
    async () => {
      let stopLoad = () => undefined as void;
      await new Promise<void>((resolve, reject) => {
        worker.onmessage = (e: MessageEvent<ArtWorkerReply>) => {
          const m = e.data;
          if (m.type === "progress") onState?.(m.loaded >= m.total ? { kind: "preparing" } : { kind: "downloading", loaded: m.loaded, total: m.total });
          else if (m.type === "ready") {
            if (m.accel) artAccel = m.accel;
            resolve();
          } else if (m.type === "error") reject(new Error(m.message));
        };
        worker.onerror = (e) => reject(new Error(e.message || "The card recognizer stopped"));
        stopLoad = () => reject(new Error("Stopped"));
        signal?.addEventListener("abort", stopLoad, { once: true });
        if (signal?.aborted) return reject(new Error("Stopped"));
        worker.postMessage({ type: "load", info, base, embed: art.embed ?? { url: art.file, bytes: art.bytes }, detector: { url: detector.file, bytes: detector.bytes }, gpu } satisfies ArtWorkerRequest);
      })
        .catch((e: unknown) => {
          worker.terminate();
          throw e;
        })
        .finally(() => signal?.removeEventListener("abort", stopLoad));
      try {
        localStorage.setItem(INFO_KEY, JSON.stringify(info));
      } catch {
        /* storage off: offline opens need the server */
      }
    },
    undefined,
    signal,
  ).finally(() => signal?.removeEventListener("abort", endOnStop));

  // The person's own MPC images (mpc.ts), signed in through the page's api (the worker fetches
  // only files anyone may have): the browser keeps the answer and asks again by its ETag. While the
  // server is still making some, asked again a few times so they arrive without reopening.
  const stopMpc = followPersonalMpc(
    (path) => api<unknown>(path),
    (personal) => {
      if (!disposed && !workerFailed) worker.postMessage({ type: "mpc", personal } satisfies ArtWorkerRequest);
    },
  );

  worker.onmessage = (e: MessageEvent<ArtWorkerReply>) => {
    const m = e.data;
    if (m.type === "pooled") {
      pooling.get(m.id)?.(m.arts);
      pooling.delete(m.id);
      return;
    }
    if (m.type === "embedded") {
      embedding.get(m.id)?.(m.error);
      embedding.delete(m.id);
      return;
    }
    if (m.type === "frames") {
      framing.get(m.id)?.(m.frames);
      framing.delete(m.id);
      return;
    }
    if (m.type === "located") {
      locating.get(m.id)?.resolve({ ...m.located, buffer: m.buffer });
      locating.delete(m.id);
      return;
    }
    if (m.type === "refound") {
      const p = refinding.get(m.id);
      refinding.delete(m.id);
      if (m.error) p?.reject(new Error(m.error));
      else p?.resolve(m.quad);
      return;
    }
    if (m.type === "seen") {
      seeing.get(m.id)?.(m.quad);
      return;
    }
    if (m.type === "embed-request") {
      const reply = (r: Omit<Extract<ArtWorkerRequest, { type: "embed-reply" }>, "type" | "req">, transfer: Transferable[] = []) => {
        if (!disposed && !workerFailed) worker.postMessage({ type: "embed-reply", req: m.req, ...r } satisfies ArtWorkerRequest, transfer);
      };
      const remote = remotes.get(m.id);
      if (!remote) reply({ error: "Nothing reads the art elsewhere now" });
      else
        // (A reader that throws at once still gets its answer sent.)
        Promise.resolve()
          .then(() => remote(m.quad, m.cuts))
          .then(
          (got) => reply({ data: got.data, rows: got.rows, dim: got.dim, ms: got.ms }, [got.data.buffer as ArrayBuffer]),
          (e: unknown) => reply({ error: e instanceof Error ? e.message : String(e) }),
        );
      return;
    }
    if (m.type === "accel") {
      artAccel = m.accel;
      accelAsks.get(m.id)?.(m.accel);
      accelAsks.delete(m.id);
      return;
    }
    if (m.type === "accel-changed") {
      artAccel = m.accel;
      accelChanged();
      return;
    }
    if (m.type === "sampled") {
      sampling.get(m.id)?.(m.cards);
      sampling.delete(m.id);
      return;
    }
    if (m.type !== "result" && m.type !== "failed") return;
    if (m.type === "failed" && locating.has(m.id)) {
      locating.get(m.id)!.reject(new Error(m.message));
      locating.delete(m.id);
      return;
    }
    const p = pending.get(m.id);
    pending.delete(m.id);
    seeing.delete(m.id);
    if (m.type === "result") p?.resolve(m.result);
    else p?.reject(new Error(m.message));
  };
  worker.onerror = (e) => {
    const why = e.message || "The card recognizer stopped";
    workerFailed = why;
    artAccel = { detector: null, embed: null };
    for (const p of pending.values()) p.reject(new Error(why));
    pending.clear();
    seeing.clear();
    remotes.clear();
    for (const p of locating.values()) p.reject(new Error(why));
    locating.clear();
    for (const p of refinding.values()) p.reject(new Error(why));
    refinding.clear();
    for (const p of pooling.values()) p(-1);
    pooling.clear();
    for (const p of embedding.values()) p(why);
    embedding.clear();
    for (const p of framing.values()) p([]);
    framing.clear();
    for (const p of sampling.values()) p([]);
    sampling.clear();
    for (const p of accelAsks.values()) p({ detector: null, embed: null, look: null });
    accelAsks.clear();
    accelChanged();
  };

  return {
    get embed() {
      return embedIdentity(info, now.file);
    },
    get art() {
      return now.id;
    },
    useArt(option) {
      if (disposed) return Promise.reject(new Error("The scanner is closed"));
      if (workerFailed) return Promise.reject(new Error(workerFailed));
      if (!option.file) return Promise.reject(new Error(`${option.label} has no model file`));
      const next = { id: option.id, file: option.file, bytes: option.bytes ?? 0 };
      const run = () => {
        if (disposed) return Promise.reject(new Error("The scanner is closed"));
        if (workerFailed) return Promise.reject(new Error(workerFailed));
        if (next.file === now.file) return Promise.resolve();
        const id = nextId++;
        return new Promise<void>((resolve, reject) => {
          embedding.set(id, (error) => {
            if (error) return reject(new Error(error));
            now = next;
            resolve();
          });
          worker.postMessage({ type: "embed", id, embed: embedFileOf({ ...option, file: next.file }, info) } satisfies ArtWorkerRequest);
        });
      };
      const done = switching.then(run, run);
      switching = done.catch(() => undefined);
      return done;
    },
    get look() {
      return lookNow;
    },
    useLook(option) {
      if (disposed) return Promise.reject(new Error("The scanner is closed"));
      const want = option?.file ? { id: option.id, file: option.file, bytes: option.bytes ?? 0 } : null;
      const run = () => {
        if (disposed) return Promise.reject(new Error("The scanner is closed"));
        if ((want?.id ?? "off") === lookNow) return Promise.resolve();
        // Another option on the model already loaded (v1, and v1 that settles when sure): only
        // what it's called changes, with nothing to load and the same frames.
        if (want && lookWorker && lookNow !== "off" && want.file === lookFile) {
          lookNow = want.id;
          return Promise.resolve();
        }
        if (!want) {
          // Off: the look's worker goes, and with it its model and the frames kept for it.
          if (!workerFailed) worker.postMessage({ type: "keep-frames", on: false } satisfies ArtWorkerRequest);
          lookStopped("The printing look is off");
          lookWorker?.terminate();
          lookWorker = null;
          lookNow = "off";
          lookFile = null;
          lookAccel = null;
          accelChanged();
          return Promise.resolve();
        }
        const w = startLookWorker();
        const id = nextId++;
        return new Promise<void>((resolve, reject) => {
          lookLoads.set(id, (error) => {
            if (error) {
              // No model: the worker and its runtime go (and any look on it ends), and nothing
              // keeps frames for it.
              lookNow = "off";
              lookFile = null;
              for (const l of looks.values()) l.done(null, error);
              looks.clear();
              settleLookAccel();
              if (!disposed && !workerFailed) worker.postMessage({ type: "keep-frames", on: false } satisfies ArtWorkerRequest);
              w.terminate();
              if (lookWorker === w) {
                lookWorker = null;
                lookAccel = null;
                accelChanged();
              }
              return reject(new Error(error));
            }
            lookNow = want.id;
            lookFile = want.file;
            // Frames are kept (copied in the art worker) only once there's a model to use them.
            if (!disposed && !workerFailed) worker.postMessage({ type: "keep-frames", on: true } satisfies ArtWorkerRequest);
            resolve();
          });
          w.postMessage({ type: "model", id, url: new URL(want.file, base).href, bytes: want.bytes, gpu } satisfies LookWorkerRequest);
        });
      };
      const done = lookSwitching.then(run, run);
      lookSwitching = done.catch(() => undefined);
      return done;
    },
    keepLook: keptFrames,
    async accel() {
      if (disposed) return { detector: null, embed: null, look: null };
      const id = nextId++;
      const w = lookNow === "off" ? null : lookWorker;
      // Both workers asked at once: the art worker for the card finder and art model, the look's for its model.
      await Promise.all([
        workerFailed
          ? Promise.resolve<WebAccel>({ detector: null, embed: null })
          : new Promise<WebAccel>((resolve) => {
              accelAsks.set(id, resolve);
              worker.postMessage({ type: "accel", id } satisfies ArtWorkerRequest);
            }),
        w
          ? new Promise<AccelReport | null>((resolve) => {
              lookAccelAsks.set(id, resolve);
              w.postMessage({ type: "accel", id } satisfies LookWorkerRequest);
            })
          : Promise.resolve(null),
      ]);
      if (disposed) return { detector: null, embed: null, look: null };
      // The reports as they stand now, not the replies: a worker's push that came after its reply
      // (a GPU session handed back to the CPU while the other worker answered) is newer, and each
      // reply has already been kept where it's its worker's latest (the look's only from the
      // worker running now).
      return accelSnapshot();
    },
    accelNow: accelSnapshot,
    onAccel(listener) {
      accelListeners.add(listener);
      return () => accelListeners.delete(listener);
    },
    async lookAt(index, candidates, onScore, signal, kept) {
      if (disposed) throw new Error("The scanner is closed");
      const w = lookWorker;
      if (!w) throw new Error("No look model is loaded");
      // The card's side: the frames the art worker kept of it (now, or when `kept` was asked),
      // handed over to the look's worker.
      const frames = await (kept ?? keptFrames(index));
      if (signal?.aborted) throw new Error("The look was stopped");
      if (lookWorker !== w) throw new Error("The printing look was switched");
      const id = nextId++;
      return new Promise<LookDone>((resolve, reject) => {
        looks.set(id, { onScore, done: (r, error) => (r ? resolve(r) : reject(new Error(error ?? "The look stopped"))) });
        signal?.addEventListener("abort", () => w.postMessage({ type: "stop", id } satisfies LookWorkerRequest), { once: true });
        w.postMessage({ type: "look", id, frames, candidates } satisfies LookWorkerRequest, frames.map((f) => f.buffer));
      });
    },
    get detector() {
      return finder.id;
    },
    useDetector(option) {
      if (disposed) return Promise.reject(new Error("The scanner is closed"));
      if (workerFailed) return Promise.reject(new Error(workerFailed));
      if (!option.file) return Promise.reject(new Error(`${option.label} has no model file`));
      const next = { id: option.id, file: option.file, bytes: option.bytes ?? 0 };
      const run = () => {
        if (disposed) return Promise.reject(new Error("The scanner is closed"));
        if (workerFailed) return Promise.reject(new Error(workerFailed));
        if (next.file === finder.file) return Promise.resolve();
        const id = nextId++;
        return new Promise<void>((resolve, reject) => {
          embedding.set(id, (error) => {
            if (error) return reject(new Error(error));
            finder = next;
            resolve();
          });
          worker.postMessage({ type: "detector", id, file: { url: next.file, bytes: next.bytes } } satisfies ArtWorkerRequest);
        });
      };
      const done = switching.then(run, run);
      switching = done.catch(() => undefined);
      return done;
    },
    locate(image, handed) {
      if (disposed) return Promise.reject(new Error("The scanner is closed"));
      if (workerFailed) return Promise.reject(new Error(workerFailed));
      const id = nextId++;
      const { width, height } = image;
      const buffer = image.data.buffer as ArrayBuffer;
      return new Promise<Located & { image: RgbaImage }>((resolve, reject) => {
        locating.set(id, { resolve: ({ buffer: back, ...l }) => resolve({ ...l, image: { width, height, data: new Uint8ClampedArray(back) } }), reject });
        worker.postMessage({ type: "locate", id, width, height, buffer, ...(handed ? { handed } : {}) } satisfies ArtWorkerRequest, [buffer]);
      });
    },
    refind(image, was) {
      if (disposed) return Promise.reject(new Error("The scanner is closed"));
      if (workerFailed) return Promise.reject(new Error(workerFailed));
      const id = nextId++;
      const buffer = image.data.buffer as ArrayBuffer;
      return new Promise<Quad | null>((resolve, reject) => {
        refinding.set(id, { resolve, reject });
        worker.postMessage({ type: "refind", id, width: image.width, height: image.height, buffer, quad: was } satisfies ArtWorkerRequest, [buffer]);
      });
    },
    matchAt(image, handed, opts) {
      if (disposed) return Promise.reject(new Error("The scanner is closed"));
      if (workerFailed) return Promise.reject(new Error(workerFailed));
      const id = nextId++;
      const buffer = image.data.buffer as ArrayBuffer;
      if (opts?.remote) remotes.set(id, opts.remote);
      return new Promise<Recognition>((resolve, reject) => {
        pending.set(id, {
          resolve: (r) => {
            remotes.delete(id);
            resolve(r);
          },
          reject: (e) => {
            remotes.delete(id);
            reject(e);
          },
        });
        worker.postMessage({ type: "match-at", id, width: image.width, height: image.height, buffer, handed, turn: opts?.turn, remote: !!opts?.remote } satisfies ArtWorkerRequest, [buffer]);
      });
    },
    identify(image, onSeen, at) {
      if (disposed) return Promise.reject(new Error("The scanner is closed"));
      if (workerFailed) return Promise.reject(new Error(workerFailed));
      const id = nextId++;
      if (onSeen) seeing.set(id, onSeen);
      const buffer = image.data.buffer as ArrayBuffer;
      return new Promise<Recognition>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ type: "identify", id, width: image.width, height: image.height, buffer, quad: at ?? undefined } satisfies ArtWorkerRequest, [buffer]);
      });
    },
    reset(opts) {
      if (!disposed && !workerFailed) worker.postMessage({ type: "reset", frames: opts?.frames } satisfies ArtWorkerRequest);
    },
    sample(count) {
      if (disposed || workerFailed) return Promise.resolve([]);
      const id = nextId++;
      return new Promise<SpeedCard[]>((resolve) => {
        sampling.set(id, resolve);
        worker.postMessage({ type: "sample", id, count } satisfies ArtWorkerRequest);
      });
    },
    setPool(keys) {
      if (disposed || workerFailed) return Promise.resolve(-1);
      const id = nextId++;
      return new Promise<number>((resolve) => {
        pooling.set(id, resolve);
        worker.postMessage({ type: "pool", id, keys } satisfies ArtWorkerRequest);
      });
    },
    setGlobalMpc(on) {
      if (!disposed && !workerFailed) worker.postMessage({ type: "global-mpc", on } satisfies ArtWorkerRequest);
    },
    dispose() {
      disposed = true;
      stopMpc();
      worker.terminate();
      for (const p of pending.values()) p.reject(new Error("The scanner is closed"));
      pending.clear();
      seeing.clear();
      remotes.clear();
      for (const p of locating.values()) p.reject(new Error("The scanner is closed"));
      locating.clear();
      for (const p of refinding.values()) p.reject(new Error("The scanner is closed"));
      refinding.clear();
      for (const p of pooling.values()) p(-1);
      pooling.clear();
      for (const p of embedding.values()) p("The scanner is closed");
      embedding.clear();
      lookStopped("The scanner is closed");
      lookWorker?.terminate();
      lookWorker = null;
      for (const p of framing.values()) p([]);
      framing.clear();
      for (const p of sampling.values()) p([]);
      sampling.clear();
      // A speed test or Scan settings waiting on where the models run: answered, not left hanging.
      for (const p of accelAsks.values()) p({ detector: null, embed: null, look: null });
      accelAsks.clear();
      accelListeners.clear();
    },
  };
}
