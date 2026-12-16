// Where a print project's pictures come from. Yama stores none of them except its own built-in
// card backs (YAMA_PICTURES), which ship in the build: an MPC Autofill scan loads from MPC
// Autofill's own image service, a Scryfall printing from Scryfall, and an upload from this
// browser's storage, where it stays (keyed by the SHA-256 of its bytes).
import { detectBleedPx, dpiFromPixels, isMagicBack, MAGIC_BACK_ID, qualityOf, type ImageRef, type YamaPictureId } from "@yama/core/print";
import { useEffect, useState } from "react";
import magicBackPrint from "./backs/magic-back-1200.jpg";
import magicBackShown from "./backs/magic-back-normal.jpg";
import proxyBackPrint from "./backs/proxy-back-1200.jpg";
import proxyBackShown from "./backs/proxy-back-normal.jpg";

/** MPC Autofill's small thumbnail of a scan (its image bucket). */
export const mpcThumb = (id: string) => `https://img.mpcautofill.com/${encodeURIComponent(id)}-small-google_drive`;
/** Its larger preview, for the picker's close look. */
export const mpcLarge = (id: string) => `https://img.mpcautofill.com/${encodeURIComponent(id)}-large-google_drive`;
/** The scan for printing, at `dpi` (MPC Autofill's image service resizes it; CORS open). */
export const mpcFull = (id: string, dpi: number) => `https://cdn.mpcautofill.com/images/google_drive/full/${encodeURIComponent(id)}.jpg?dpi=${dpi}&jpgQuality=95`;
/** A small copy (about 270 × 370 px, 18 KB) that the browser may read, for finding a holo stamp. */
export const mpcSmall = (id: string) => `https://cdn.mpcautofill.com/images/google_drive/full/${encodeURIComponent(id)}.jpg?dpi=100&jpgQuality=80`;

/** A Scryfall printing's picture: `normal` (488 × 680) to show, `png` (745 × 1040) to print. */
export function scryfallImage(id: string, face: "front" | "back", kind: "normal" | "png" | "small"): string {
  // Magic's own card back lives on Scryfall's backs host, in the same sizes.
  if (id === MAGIC_BACK_ID) return `https://backs.scryfall.io/${kind}/${id[0]}/${id[1]}/${id}.${kind === "png" ? "png" : "jpg"}`;
  return `https://cards.scryfall.io/${kind}/${face}/${id[0]}/${id[1]}/${id}.${kind === "png" ? "png" : "jpg"}`;
}

/** One of Yama's own pictures: `print` at its full resolution, `normal` (488 × 680) to show. */
export function yamaImage(id: YamaPictureId, kind: "normal" | "print"): string {
  switch (id) {
    case "magic-back":
      return kind === "print" ? magicBackPrint : magicBackShown;
    case "proxy-back":
      return kind === "print" ? proxyBackPrint : proxyBackShown;
  }
}

// ── uploads, in this browser only ──────────────────────────────────────────

const DB = "yama-print";
const STORE = "uploads";
/** Kept for this visit when the browser has no IndexedDB (a private window). */
const memory = new Map<string, { blob: Blob; name: string }>();

/** The print builder's own database in this browser: uploads, and which MPC Autofill images have a holo stamp (stamps.ts). */
export function openPrintDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, 2);
      req.onupgradeneeded = () => {
        for (const store of [STORE, "stamps"]) if (!req.result.objectStoreNames.contains(store)) req.result.createObjectStore(store);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}
const open = openPrintDb;

async function hex(bytes: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Keep an uploaded picture in this browser; its key is the SHA-256 of its bytes. */
export async function putUpload(file: Blob, name: string): Promise<string> {
  const key = await hex(await file.arrayBuffer());
  memory.set(key, { blob: file, name });
  const db = await open();
  if (db) {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put({ blob: file, name, added: Date.now() }, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  }
  return key;
}

/** An uploaded picture, if this browser has it. */
export async function getUpload(key: string): Promise<Blob | null> {
  const kept = memory.get(key);
  if (kept) return kept.blob;
  const db = await open();
  if (!db) return null;
  const found = await new Promise<{ blob: Blob; name: string } | null>((resolve) => {
    const req = db.transaction(STORE).objectStore(STORE).get(key);
    req.onsuccess = () => resolve((req.result as { blob: Blob; name: string } | undefined) ?? null);
    req.onerror = () => resolve(null);
  });
  db.close();
  if (found) memory.set(key, found);
  return found?.blob ?? null;
}

const urls = new Map<string, string>();

/** An object URL for an upload, or null while it loads or when this browser doesn't have it. */
export function useUploadUrl(key: string | null): string | null | undefined {
  const [url, setUrl] = useState<string | null | undefined>(() => (key ? urls.get(key) : null));
  useEffect(() => {
    if (!key) return setUrl(null);
    const known = urls.get(key);
    if (known) return setUrl(known);
    let live = true;
    setUrl(undefined);
    void getUpload(key).then((blob) => {
      if (!live) return;
      if (!blob) return setUrl(null);
      const u = URL.createObjectURL(blob);
      urls.set(key, u);
      setUrl(u);
    });
    return () => {
      live = false;
    };
  }, [key]);
  return url;
}

/** The address to show a picture at (not for printing), when it isn't an upload. */
export function shownUrl(ref: ImageRef, size: "small" | "large" = "small"): string | null {
  if (ref.src === "mpc") return size === "small" ? mpcThumb(ref.id) : mpcLarge(ref.id);
  if (ref.src === "scryfall") return scryfallImage(ref.id, ref.face ?? "front", "normal");
  if (ref.src === "yama") return yamaImage(ref.id, "normal");
  return null;
}

/**
 * Where a picture comes from and how sharp it is, in a few words. `quality: false` leaves the
 * sharpness out, for a line that shows it in its own badge beside.
 */
export function sourceLine(ref: ImageRef, { quality = true }: { quality?: boolean } = {}): string {
  const q = quality ? qualityOf(ref).words : null;
  if (isMagicBack(ref)) return ["Official Magic card back, from Scryfall", q].filter(Boolean).join(", ");
  if (ref.src === "yama") {
    const label = ref.id === "proxy-back" ? "Proxy: The Gathering card back, made for Yama" : "Official Magic card back, scanned for Yama";
    return [label, q].filter(Boolean).join(", ");
  }
  if (ref.src === "mpc") return ["MPC Autofill", ref.source, q].filter(Boolean).join(", ");
  if (ref.src === "scryfall") return ["Scryfall", ref.set && ref.number ? `${ref.set.toUpperCase()} ${ref.number}` : null, q].filter(Boolean).join(", ");
  if (ref.src === "custom") return [ref.name ? `Custom card, ${ref.name}` : "Custom card", q].filter(Boolean).join(", ");
  return [ref.name ? `Your upload, ${ref.name}` : "Your upload", ref.dpi ? q : null].filter(Boolean).join(", ");
}

/** The resolution an uploaded picture prints at, from its size (with any bleed it carries). */
export async function uploadDpi(file: Blob, cardW: number, cardH: number): Promise<number | null> {
  try {
    const img = await createImageBitmap(file);
    let b = detectBleedPx(img.width, img.height, cardW, cardH);
    if (b && (b * cardW) / (img.width - 2 * b) > 4.5) b = 0;
    const dpi = dpiFromPixels(img.width, img.height, cardW, cardH, b);
    img.close();
    return dpi > 0 ? dpi : null;
  } catch {
    return null;
  }
}
