// onnxruntime-web's WebGPU runtime, which no Yama build ships (it would add 28 MB to every Android
// web update): fetched from jsDelivr the first time a GPU is used, pinned and checked byte for byte
// by SHA-256, and kept in the Cache API. Shared by print proxies' AI upscaler (print/upscale.worker.ts)
// and the scanner's GPU tier (scanner/gpuRuntime.ts), so a device downloads it once for both.

/** A file downloaded once, checked by its SHA-256. */
export interface Pinned {
  url: string;
  size: number;
  sha256: string;
}

/** The version of onnxruntime-web in package-lock.json: its WebGPU runtime must match the JS that loads it (upscaler.test.ts checks). */
export const ORT_VERSION = "1.31.1";

/** onnxruntime-web's WebGPU (asyncify) runtime, the same bytes as node_modules' copy. */
export const GPU_RUNTIME: Pinned = {
  url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/ort-wasm-simd-threaded.asyncify.wasm`,
  size: 28747738,
  sha256: "ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec",
};

/** Its JavaScript glue, the same bytes as node_modules' copy. */
export const GPU_GLUE: Pinned = {
  url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/ort-wasm-simd-threaded.asyncify.mjs`,
  size: 53457,
  sha256: "59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302",
};

/** Where both keep it. Also listed in public/sw.js, so the service worker's clean-up keeps it. */
export const GPU_CACHE = "yama-upscale-v1";

/** A download that failed. */
export class PinnedDownload extends Error {}
/** Bytes that aren't the pinned file's. */
export class PinnedIntegrity extends Error {}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

const verifiedMemory = new Map<string, Promise<Uint8Array>>();

/** Clear verified in-memory bytes (for unit tests). */
export function clearPinnedMemoryForTests(): void {
  verifiedMemory.clear();
}

async function loadPinned(file: Pinned, cacheName: string, onDownload?: () => void): Promise<Uint8Array> {
  // No Cache API (some private windows): downloaded each time.
  const cache = (await globalThis.caches?.open(cacheName).catch(() => null)) ?? null;
  const hit = await cache?.match(file.url);
  if (hit) {
    const bytes = new Uint8Array(await hit.arrayBuffer());
    if (bytes.byteLength === file.size && (await sha256Hex(bytes)) === file.sha256) {
      return bytes;
    }
    await cache?.delete(file.url).catch(() => undefined);
  }
  onDownload?.();
  let bytes: Uint8Array;
  try {
    const res = await fetch(file.url, { credentials: "omit" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    throw new PinnedDownload(e instanceof Error ? e.message : String(e));
  }
  if ((await sha256Hex(bytes)) !== file.sha256) throw new PinnedIntegrity("not the pinned file");
  await cache?.put(file.url, new Response(bytes as BodyInit)).catch(() => undefined);
  return bytes;
}

/**
 * A pinned file from `cacheName`, or downloaded, verified byte-for-byte against its SHA-256
 * pin and cached there. Repeated loads in the same worker/session reuse the already-verified
 * in-memory bytes. Refuses any other bytes (PinnedIntegrity); a download that fails is a
 * PinnedDownload. `onDownload` hears when it isn't cached and is being downloaded.
 */
export function fetchPinned(file: Pinned, cacheName: string, onDownload?: () => void): Promise<Uint8Array> {
  const key = `${cacheName}\0${file.url}\0${file.sha256}`;
  const hit = verifiedMemory.get(key);
  if (hit) return hit;
  const loading = loadPinned(file, cacheName, onDownload).catch((e) => {
    if (verifiedMemory.get(key) === loading) verifiedMemory.delete(key);
    throw e;
  });
  verifiedMemory.set(key, loading);
  return loading;
}
