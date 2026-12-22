// Custom proxy cards API client, bounded preview URL cache, and portable .yama.zip pack import/export.
import {
  cleanCustomCardSpec,
  cleanPackManifest,
  CUSTOM_PACK_VERSION,
  MAX_CUSTOM_PACK_BYTES,
  unzipEntries,
  zipStore,
  type CardSeed,
  type CustomCard,
  type CustomCardPackEntry,
  type CustomCardPackManifest,
  type CustomCardSpec,
} from "@yama/core/print";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { api } from "../api";
import { renderCustomCardBlob } from "./customRender";
import { getUpload, putUpload } from "./images";

export const customCardsKey = ["print-custom-cards"] as const;
export const customCardDetailPrefix = ["print-custom-card"] as const;
export const customCardKey = (id: string) => ["print-custom-card", id] as const;

const at = (id: string) => `/api/print/custom-cards/${encodeURIComponent(id)}`;

export const listCustomCards = (opts: { group?: string; oracleId?: string; signal?: AbortSignal } = {}) => {
  const q = new URLSearchParams();
  if (opts.group) q.set("group", opts.group);
  if (opts.oracleId) q.set("oracle_id", opts.oracleId);
  return api<{ cards: CustomCard[]; max: number }>(`/api/print/custom-cards${q.size ? `?${q}` : ""}`, { signal: opts.signal });
};

export const getCustomCard = (id: string, signal?: AbortSignal) => api<CustomCard>(at(id), { signal });

export const saveCustomCard = (id: string, spec: CustomCardSpec, version: number) =>
  api<CustomCard>(at(id), { method: "PUT", json: { spec: cleanCustomCardSpec(spec), version } });

export const deleteCustomCard = (id: string) => api<{ deleted: string }>(at(id), { method: "DELETE" });

export const batchSaveCustomCards = (cards: { id: string; spec: CustomCardSpec; version?: number }[], overwrite = false) =>
  api<{ cards: CustomCard[]; imported: number; kept: number }>("/api/print/custom-cards/batch", {
    method: "POST",
    json: {
      cards: cards.map((c) => ({ id: c.id, spec: cleanCustomCardSpec(c.spec), ...(c.version !== undefined ? { version: c.version } : {}) })),
      overwrite,
    },
  });

export const getCardSeed = (oracleId: string, signal?: AbortSignal) =>
  api<CardSeed>(`/api/print/card-seed/${encodeURIComponent(oracleId)}`, { signal });

export const getCardSeedByName = (name: string, signal?: AbortSignal) =>
  api<CardSeed>(`/api/print/card-seed-by-name?name=${encodeURIComponent(name)}`, { signal });

// ── rendered preview ObjectURL cache (bounded concurrency + LRU + epoch) ────

const MAX_PREVIEW_CACHE = 150;
const MAX_CONCURRENT_RENDERS = 2;

const previewUrls = new Map<string, string>();
const inflight = new Map<string, Promise<string | null>>();
let globalEpoch = 0;
const cardEpochs = new Map<string, number>();
const epochListeners = new Set<() => void>();

const epochFor = (id: string) => `${globalEpoch}:${cardEpochs.get(id) ?? 0}`;

function subscribeEpoch(listener: () => void) {
  epochListeners.add(listener);
  return () => {
    epochListeners.delete(listener);
  };
}

function emitEpochChange() {
  for (const listener of epochListeners) listener();
}

function putPreviewUrl(key: string, url: string) {
  if (previewUrls.has(key)) {
    const old = previewUrls.get(key)!;
    if (old !== url) URL.revokeObjectURL(old);
    previewUrls.delete(key);
  }
  previewUrls.set(key, url);
  while (previewUrls.size > MAX_PREVIEW_CACHE) {
    const oldest = previewUrls.keys().next().value;
    if (!oldest) break;
    const oldUrl = previewUrls.get(oldest)!;
    previewUrls.delete(oldest);
    URL.revokeObjectURL(oldUrl);
  }
}

function getPreviewUrl(key: string): string | undefined {
  const url = previewUrls.get(key);
  if (!url) return undefined;
  // Refresh LRU order.
  previewUrls.delete(key);
  previewUrls.set(key, url);
  return url;
}

/** Drop cached previews and invalidate any in-flight renders for a card (or all cards). */
export function invalidateCustomPreview(id?: string) {
  if (id) {
    cardEpochs.set(id, (cardEpochs.get(id) ?? 0) + 1);
  } else {
    globalEpoch += 1;
    cardEpochs.clear();
  }
  for (const [k, url] of previewUrls) {
    if (!id || k.startsWith(`${id}:`)) {
      URL.revokeObjectURL(url);
      previewUrls.delete(k);
    }
  }
  for (const k of [...inflight.keys()]) {
    if (!id || k.startsWith(`${id}:`)) {
      inflight.delete(k);
    }
  }
  emitEpochChange();
}

// Lightweight render semaphore so a large library never starts hundreds of canvas renders at once.
let activeRenders = 0;
const renderWaiters: Array<() => void> = [];

function runInRenderQueue<T>(work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      activeRenders++;
      work()
        .then(resolve, reject)
        .finally(() => {
          activeRenders--;
          const next = renderWaiters.shift();
          if (next) next();
        });
    };
    if (activeRenders < MAX_CONCURRENT_RENDERS) start();
    else renderWaiters.push(start);
  });
}

const PREVIEW_DPI: Record<"small" | "large" | "zoom", number> = { small: 140, large: 260, zoom: 520 };

async function renderCachedUrl(card: CustomCard, size: "small" | "large" | "zoom"): Promise<string | null> {
  const stamp = epochFor(card.id);
  const key = `${card.id}:${card.version}:${size}`;
  const existing = getPreviewUrl(key);
  if (existing) return existing;
  const inflightKey = `${key}:${stamp}`;
  const pending = inflight.get(inflightKey);
  if (pending) return pending;
  const p = runInRenderQueue(async () => {
    // Skip canvas work if this card was invalidated while queued.
    if (epochFor(card.id) !== stamp) return null;
    const blob = await renderCustomCardBlob(cleanCustomCardSpec(card.spec), {
      dpi: PREVIEW_DPI[size],
      bleedMm: 0,
      format: size === "small" ? "image/jpeg" : "image/png",
      quality: 0.92,
    });
    if (epochFor(card.id) !== stamp) return null;
    const url = URL.createObjectURL(blob);
    putPreviewUrl(key, url);
    return url;
  })
    .catch(() => null)
    .finally(() => inflight.delete(inflightKey));
  inflight.set(inflightKey, p);
  return p;
}

export type CustomPreviewState =
  | { status: "loading"; src: null }
  | { status: "ready"; src: string }
  | { status: "missing"; src: null }
  | { status: "error"; src: null };

/**
 * Render and cache an ObjectURL for a saved custom card so PrintImage, SheetPreview, ArtPicker and
 * ZoomDialog display custom cards identically to MPC/Scryfall/upload pictures.
 * Reads from the shared `customCardsKey` list query so a 100-card sheet fetches once.
 */
export function useCustomCardUrl(
  id: string | null,
  rev: number | undefined,
  size: "small" | "large" | "zoom" = "small",
  active = true,
): CustomPreviewState {
  const epoch = useSyncExternalStore(
    subscribeEpoch,
    () => (id ? epochFor(id) : ""),
    () => "",
  );
  const list = useQuery({
    queryKey: customCardsKey,
    queryFn: ({ signal }) => listCustomCards({ signal }),
    enabled: !!id,
    staleTime: 60_000,
  });
  const card = id ? (list.data?.cards.find((c) => c.id === id) ?? null) : null;
  const cacheKey = card ? `${card.id}:${card.version}:${size}` : null;
  const renderId = cacheKey ? `${cacheKey}:${epoch}` : null;
  const [rendered, setRendered] = useState<{ key: string; state: CustomPreviewState } | null>(() => {
    if (!cacheKey || !renderId) return null;
    const hit = getPreviewUrl(cacheKey);
    return hit ? { key: renderId, state: { status: "ready", src: hit } } : null;
  });

  useEffect(() => {
    if (!id || !card || !cacheKey || !renderId) return;
    const known = getPreviewUrl(cacheKey);
    if (known) {
      setRendered({ key: renderId, state: { status: "ready", src: known } });
      return;
    }
    if (!active) return;
    let live = true;
    void renderCachedUrl(card, size).then((u) => {
      if (!live) return;
      setRendered({
        key: renderId,
        state: u ? { status: "ready", src: u } : { status: "error", src: null },
      });
    });
    return () => {
      live = false;
    };
  }, [id, card, cacheKey, renderId, size, rev, active]);

  if (!id) return { status: "missing", src: null };
  if (list.isPending) return { status: "loading", src: null };
  if (list.isError) return { status: "error", src: null };
  if (!card || !cacheKey || !renderId) return { status: "missing", src: null };
  const hit = getPreviewUrl(cacheKey);
  if (hit) return { status: "ready", src: hit };
  if (rendered && rendered.key === renderId) return rendered.state;
  return { status: "loading", src: null };
}

// ── portable .yama.zip pack export & import ─────────────────────────────────

function extFromBlob(blob: Blob, name?: string): string {
  if (name) {
    const m = /\.(png|jpe?g|webp)$/i.exec(name);
    if (m) return m[1]!.toLowerCase().replace("jpeg", "jpg");
  }
  if (blob.type === "image/jpeg") return "jpg";
  if (blob.type === "image/webp") return "webp";
  return "png";
}

/**
 * Bundle custom card recipes and their local artwork blobs (from IndexedDB) into a single portable
 * ZIP file (`manifest.json` + `art/<sha256>.<ext>`), bounded by `MAX_CUSTOM_PACK_BYTES` so every
 * exported pack stays importable.
 */
export async function exportCustomPack(cards: CustomCard[], packName = "Custom cards"): Promise<{ blob: Blob; missingArt: number }> {
  const artFiles = new Map<string, Uint8Array>();
  const entries: CustomCardPackEntry[] = [];
  let missingArt = 0;
  let totalBytes = 0;
  for (const c of cards) {
    const spec = cleanCustomCardSpec(c.spec);
    let artFile: string | undefined;
    if (spec.art.src === "upload") {
      const blob = await getUpload(spec.art.key);
      if (blob) {
        const ext = extFromBlob(blob, spec.art.name);
        artFile = `art/${spec.art.key}.${ext}`;
        if (!artFiles.has(artFile)) {
          const buf = new Uint8Array(await blob.arrayBuffer());
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_CUSTOM_PACK_BYTES) {
            throw new Error("That pack exceeds the 512 MB portable pack limit. Export a smaller group or compress artwork first.");
          }
          artFiles.set(artFile, buf);
        }
      } else {
        missingArt++;
      }
    }
    entries.push({ id: c.id, spec, version: c.version, ...(artFile ? { artFile } : {}) });
  }
  const manifest: CustomCardPackManifest = {
    v: CUSTOM_PACK_VERSION,
    name: packName,
    exportedAt: new Date().toISOString().slice(0, 10),
    cards: entries,
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
  if (totalBytes + manifestBytes.byteLength > MAX_CUSTOM_PACK_BYTES) {
    throw new Error("That pack exceeds the 512 MB portable pack limit. Export a smaller group first.");
  }
  const files: { name: string; data: Uint8Array }[] = [
    { name: "manifest.json", data: manifestBytes },
    ...[...artFiles.entries()].map(([name, data]) => ({ name, data })),
  ];
  return { blob: new Blob(zipStore(files) as BlobPart[], { type: "application/zip" }), missingArt };
}

function mimeForExt(path: string): string {
  if (/\.jpe?g$/i.test(path)) return "image/jpeg";
  if (/\.webp$/i.test(path)) return "image/webp";
  return "image/png";
}

/** Max batch request body target (1.5 MB, safely below server's 2 MB cap) and card count cap (200). */
const MAX_BATCH_CARDS = 200;
const MAX_BATCH_JSON_BYTES = 1_500_000;

function splitBatches<T>(items: T[]): T[][] {
  const chunks: T[][] = [];
  let cur: T[] = [];
  let curBytes = 32;
  for (const item of items) {
    const size = new TextEncoder().encode(JSON.stringify(item)).byteLength + 2;
    if (cur.length > 0 && (cur.length >= MAX_BATCH_CARDS || curBytes + size > MAX_BATCH_JSON_BYTES)) {
      chunks.push(cur);
      cur = [];
      curBytes = 32;
    }
    cur.push(item);
    curBytes += size;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/**
 * Import a Yama Custom Card Pack (`.zip` containing `manifest.json` + `art/*`) into IndexedDB and
 * the owner's account via `/api/print/custom-cards/batch`.
 * Validates the archive and every recipe strictly before persisting any artwork blobs.
 */
export async function importCustomPack(
  file: Blob,
): Promise<{ imported: number; kept: number; artLoaded: number; missingArt: number; cards: CustomCard[] }> {
  if (file.size > MAX_CUSTOM_PACK_BYTES) {
    throw new Error("That pack file is larger than 512 MB.");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const entries = await unzipEntries(bytes, { maxTotalBytes: MAX_CUSTOM_PACK_BYTES });
  const byName = new Map(entries.map((e) => [e.name.replace(/^\.?\//, ""), e.data]));
  const rawManifest = byName.get("manifest.json");
  if (!rawManifest) throw new Error("That ZIP has no manifest.json — choose a Yama custom card pack.");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder().decode(rawManifest));
  } catch {
    throw new Error("manifest.json in that pack couldn't be read.");
  }
  const manifest = cleanPackManifest(parsedJson);
  if (!manifest) throw new Error("That pack has an invalid or incomplete manifest.json.");

  // Manifest is fully validated before writing any artwork into IndexedDB.
  let artLoaded = 0;
  let missingArt = 0;
  const uploadedByPath = new Map<string, string>();
  const batchItems: { id: string; spec: CustomCardSpec; version?: number }[] = [];

  for (const item of manifest.cards) {
    let spec = cleanCustomCardSpec(item.spec);
    const artBytes = item.artFile ? byName.get(item.artFile) : undefined;
    if (item.artFile && artBytes) {
      let key = uploadedByPath.get(item.artFile);
      if (!key) {
        const blob = new Blob([new Uint8Array(artBytes)], { type: mimeForExt(item.artFile) });
        const fileName = spec.art.src === "upload" && spec.art.name ? spec.art.name : item.artFile.split("/").pop() ?? "art.png";
        key = await putUpload(blob, fileName);
        uploadedByPath.set(item.artFile, key);
        artLoaded++;
      }
      const artName = spec.art.src === "upload" ? spec.art.name : item.artFile.split("/").pop();
      spec = { ...spec, art: { src: "upload", key, ...(artName ? { name: artName } : {}) } };
    } else if (spec.art.src === "upload" && !(await getUpload(spec.art.key))) {
      missingArt++;
    }
    batchItems.push({ id: item.id, spec, ...(item.version !== undefined ? { version: item.version } : {}) });
  }

  const chunks = splitBatches(batchItems);
  const saved: CustomCard[] = [];
  let imported = 0;
  let kept = 0;
  try {
    for (const chunk of chunks) {
      const res = await batchSaveCustomCards(chunk);
      saved.push(...res.cards);
      imported += res.imported;
      kept += res.kept;
    }
  } catch (err) {
    if (saved.length > 0) {
      invalidateCustomPreview();
      const reason = err instanceof Error ? err.message : "A batch failed to save.";
      throw new Error(`Processed ${saved.length} of ${batchItems.length} cards before stopping: ${reason}`);
    }
    throw err;
  }
  invalidateCustomPreview();
  return { imported, kept, artLoaded, missingArt, cards: saved };
}
