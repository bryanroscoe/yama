// Syncs browser-rendered 128-d art vectors for custom proxy cards to `PUT /api/scan/custom-embeddings`
// without ever uploading user artwork to the server.
import type { CustomCard, CustomFrame } from "@yama/core/print";
import { accountSignal, api, API_BASE } from "../api";
import { scanBundleInfo, type BundleInfo } from "../scanner/artClient";
import { renderCustomCardCanvas } from "./customRender";
import type { CustomEmbedReply, CustomEmbedRequest } from "./customEmbed.worker";

const EMBED_DIM = 128;
const SYNC_BATCH_SIZE = 50;
const RENDER_DPI = 150;

const _f32Buf = new ArrayBuffer(4);
const _f32View = new Float32Array(_f32Buf);
const _u32View = new Uint32Array(_f32Buf);

/** Map custom card studio frame names to the scanner's three art-box cuts. */
export function customCardScanFrame(frame: CustomFrame): "modern" | "extended" {
  return frame === "modern" ? "modern" : "extended";
}

/** Convert an IEEE 754 float32 to rounded-nearest-even float16 bits (matching numpy / Rust half::f16). */
export function float32ToFloat16Bits(val: number): number {
  _f32View[0] = val;
  const x = _u32View[0]!;
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127;
  const mant = x & 0x7fffff;

  if (exp === 128) return sign | 0x7c00 | (mant ? 0x0200 : 0);
  if (exp > 15) return sign | 0x7c00;
  if (exp >= -14) {
    const halfExp = exp + 15;
    const roundBit = mant & 0x1000;
    const sticky = mant & 0x0fff;
    let halfMant = mant >>> 13;
    if (roundBit && (sticky || (halfMant & 1))) {
      halfMant += 1;
      if (halfMant === 0x0400) return sign | ((halfExp + 1) << 10);
    }
    return sign | (halfExp << 10) | halfMant;
  }
  if (exp >= -25) {
    const full = mant | 0x800000;
    const shift = -14 - exp + 13;
    const roundBit = 1 << (shift - 1);
    const stickyMask = roundBit - 1;
    let halfMant = full >>> shift;
    if ((full & roundBit) && ((full & stickyMask) || (halfMant & 1))) halfMant += 1;
    return sign | halfMant;
  }
  return sign;
}

/** L2-normalise a 128-d float vector and encode as standard base64 of 128 little-endian float16 values (256 bytes). */
export function encodeUnitFloat16Base64(vec: Float32Array): string {
  if (vec.length !== EMBED_DIM) throw new Error(`Expected ${EMBED_DIM} floats, got ${vec.length}`);
  let normSq = 0;
  for (let i = 0; i < EMBED_DIM; i += 1) {
    const v = vec[i]!;
    if (!Number.isFinite(v)) throw new Error("Embedding vector contains non-finite value");
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  if (!Number.isFinite(norm) || norm <= 1e-6) throw new Error("Embedding vector has zero norm");

  const bytes = new Uint8Array(EMBED_DIM * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < EMBED_DIM; i += 1) {
    view.setUint16(i * 2, float32ToFloat16Bits(vec[i]! / norm), true);
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

interface CustomEmbeddingPayloadItem {
  card_key: string;
  frame: "modern" | "old" | "extended";
  card_name: string;
  display_name?: string;
  oracle_id?: string;
  card_version: number;
  vector: string;
}

export interface SyncCustomCardsResult {
  synced: number;
  skipped: number;
  failed: number;
}

export interface SyncCustomCardsDeps {
  fetchBundle?: () => Promise<BundleInfo | null>;
  renderCard?: (card: CustomCard) => Promise<{ rgba: ArrayBuffer; width: number; height: number }>;
  createWorker?: () => Worker;
  upload?: (model: string, items: CustomEmbeddingPayloadItem[], signal?: AbortSignal) => Promise<unknown>;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

function originBase(): string {
  if (API_BASE) return API_BASE;
  if (typeof window !== "undefined" && window.location?.origin) return window.location.origin;
  return "http://localhost";
}

function defaultBundleEmbedInfo(info: BundleInfo): { embedUrl: string; bytes: number; frameNames: string[]; model: string } {
  const path = `/scan-bundle/${info.version}/embed.onnx`;
  const bundleOpt = info.models?.art?.options?.find((o) => o.id === "bundle" || o.file === path);
  const bytes = bundleOpt?.bytes ?? (info.files.embed === path ? info.bytes.embed : 0);
  const rawFrames = info.constants?.frame_names;
  const frameNames = Array.isArray(rawFrames) && rawFrames.every((f): f is string => typeof f === "string") ? rawFrames : ["modern", "old", "extended"];
  return {
    embedUrl: new URL(path, originBase()).href,
    bytes: typeof bytes === "number" ? bytes : 0,
    frameNames,
    model: `${info.version}/embed`,
  };
}

async function defaultRenderCard(card: CustomCard): Promise<{ rgba: ArrayBuffer; width: number; height: number }> {
  const canvas = await renderCustomCardCanvas(card.spec, { dpi: RENDER_DPI, bleedMm: 0, showGuides: false, strictArt: true });
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx || canvas.width <= 0 || canvas.height <= 0) throw new Error(`Couldn't read canvas for "${card.name}"`);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const out = new Uint8ClampedArray(img.data);
    return { rgba: out.buffer, width: img.width, height: img.height };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

type CustomEmbedPayload = CustomEmbedRequest extends infer T ? (T extends unknown ? Omit<T, "id"> : never) : never;

function abortError(): Error {
  const err = new Error("Custom card sync cancelled");
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

class WorkerClient {
  private nextId = 1;
  private pending = new Map<number, { resolve: (r: CustomEmbedReply) => void; reject: (e: Error) => void }>();
  private aborted = false;

  constructor(private readonly worker: Worker) {
    worker.onmessage = (ev: MessageEvent<CustomEmbedReply>) => {
      const msg = ev.data;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (!msg.ok) entry.reject(new Error(msg.error));
      else entry.resolve(msg);
    };
    worker.onerror = (ev) => {
      const err = new Error(ev.message || "Custom scanner worker failed");
      for (const [, entry] of this.pending) entry.reject(err);
      this.pending.clear();
    };
  }

  request(msg: CustomEmbedPayload, transfer: Transferable[] = []): Promise<CustomEmbedReply> {
    if (this.aborted) return Promise.reject(abortError());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...msg, id } as CustomEmbedRequest, transfer);
    });
  }

  abort() {
    this.aborted = true;
    const err = abortError();
    for (const [, entry] of this.pending) entry.reject(err);
    this.pending.clear();
    this.worker.terminate();
  }

  terminate() {
    this.worker.terminate();
  }
}

/**
 * Render each custom proxy card off-screen, embed it locally in a worker with the scanner bundle's
 * frozen `embed.onnx`, and sync only the 128-d L2-normalised float16 vectors to the server.
 */
export async function syncCustomCardsToScanner(
  cards: readonly CustomCard[],
  deps: SyncCustomCardsDeps = {},
): Promise<SyncCustomCardsResult> {
  if (cards.length === 0) return { synced: 0, skipped: 0, failed: 0 };
  const signal = deps.signal ?? accountSignal();
  if (signal.aborted) throw abortError();

  const info = await (deps.fetchBundle ?? scanBundleInfo)();
  if (signal.aborted) throw abortError();
  if (!info?.ready) return { synced: 0, skipped: cards.length, failed: 0 };

  const { embedUrl, bytes, frameNames, model } = defaultBundleEmbedInfo(info);
  const frameSet = new Set(frameNames);
  const renderCard = deps.renderCard ?? defaultRenderCard;
  const upload =
    deps.upload ??
    ((m: string, items: CustomEmbeddingPayloadItem[], sig?: AbortSignal) =>
      api("/api/scan/custom-embeddings", { method: "PUT", json: { model: m, items }, signal: sig }));

  const worker = deps.createWorker
    ? deps.createWorker()
    : new Worker(new URL("./customEmbed.worker.ts", import.meta.url), { type: "module" });
  const client = new WorkerClient(worker);
  const onAbort = () => client.abort();
  signal.addEventListener("abort", onAbort, { once: true });

  let synced = 0;
  let skipped = 0;
  let failed = 0;
  const batch: CustomEmbeddingPayloadItem[] = [];

  const flushBatch = async () => {
    if (batch.length === 0) return;
    if (signal.aborted) throw abortError();
    const chunk = batch.splice(0, batch.length);
    try {
      const res = await upload(model, chunk, signal);
      if (
        res &&
        typeof res === "object" &&
        "stored" in res &&
        typeof (res as { stored?: unknown }).stored === "number" &&
        Number.isFinite((res as { stored: number }).stored)
      ) {
        const storedNow = Math.max(0, Math.min(chunk.length, Math.trunc((res as { stored: number }).stored)));
        const rawSkipped =
          "skipped" in res && typeof (res as { skipped?: unknown }).skipped === "number" && Number.isFinite((res as { skipped: number }).skipped)
            ? Math.trunc((res as { skipped: number }).skipped)
            : chunk.length - storedNow;
        const skippedNow = Math.max(0, Math.min(chunk.length - storedNow, rawSkipped));
        synced += storedNow;
        skipped += skippedNow;
      } else {
        synced += chunk.length;
      }
    } catch (e) {
      if (signal.aborted || isAbortError(e)) throw abortError();
      failed += chunk.length;
      throw e;
    }
  };

  try {
    await client.request({ type: "init", embedUrl, bytes, frameNames });

    for (let i = 0; i < cards.length; i += 1) {
      if (signal.aborted) throw abortError();
      const card = cards[i]!;
      const cardName = (card.real_name || card.spec.realName || card.name || "").trim();
      if (!cardName) {
        skipped += 1;
        deps.onProgress?.(i + 1, cards.length);
        continue;
      }

      let rendered: { rgba: ArrayBuffer; width: number; height: number };
      try {
        rendered = await renderCard(card);
      } catch (e) {
        if (signal.aborted || isAbortError(e)) throw abortError();
        skipped += 1;
        deps.onProgress?.(i + 1, cards.length);
        continue;
      }
      if (signal.aborted) throw abortError();

      const rawFrame = customCardScanFrame(card.spec.frame);
      const frame = frameSet.has(rawFrame) ? rawFrame : "modern";
      let queued = false;
      try {
        const res = await client.request(
          { type: "embed", rgba: rendered.rgba, width: rendered.width, height: rendered.height, frame },
          [rendered.rgba],
        );
        if (signal.aborted) throw abortError();
        if (!("vector" in res)) throw new Error("Worker returned no embedding vector");
        const vector = encodeUnitFloat16Base64(new Float32Array(res.vector));
        batch.push({
          card_key: `custom:${card.id}`,
          frame,
          card_name: cardName,
          ...(card.name.trim() ? { display_name: card.name.trim() } : {}),
          ...(card.oracle_id ? { oracle_id: card.oracle_id } : {}),
          card_version: card.version,
          vector,
        });
        queued = true;
      } catch (e) {
        if (signal.aborted || isAbortError(e)) throw abortError();
        failed += 1;
      }
      deps.onProgress?.(i + 1, cards.length);
      if (queued && batch.length >= SYNC_BATCH_SIZE) {
        await flushBatch();
      }
    }

    await flushBatch();
  } finally {
    signal.removeEventListener("abort", onAbort);
    client.terminate();
  }

  return { synced, skipped, failed };
}

/** Fire-and-forget vector sync after saving one custom card; errors are logged so saving never fails. */
export async function syncOneCustomCard(card: CustomCard): Promise<void> {
  const signal = accountSignal();
  try {
    await syncCustomCardsToScanner([card], { signal });
  } catch (e) {
    if (signal.aborted || isAbortError(e)) return;
    console.warn("Couldn't sync custom card vector to scanner", e);
  }
}
