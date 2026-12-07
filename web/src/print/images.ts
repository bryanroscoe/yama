// Where a print project's pictures come from. Yama stores none of them: an MPC Autofill scan
// loads from MPC Autofill's own image service, a Scryfall printing from Scryfall, and an upload
// from this browser's storage, where it stays (keyed by the SHA-256 of its bytes).
import type { ImageRef } from "@yama/core/print";
import { useEffect, useState } from "react";

/** MPC Autofill's small thumbnail of a scan (its image bucket). */
export const mpcThumb = (id: string) => `https://img.mpcautofill.com/${encodeURIComponent(id)}-small-google_drive`;
/** Its larger preview, for the picker's close look. */
export const mpcLarge = (id: string) => `https://img.mpcautofill.com/${encodeURIComponent(id)}-large-google_drive`;
/** The scan for printing, at `dpi` (MPC Autofill's image service resizes it; CORS open). */
export const mpcFull = (id: string, dpi: number) => `https://cdn.mpcautofill.com/images/google_drive/full/${encodeURIComponent(id)}.jpg?dpi=${dpi}&jpgQuality=95`;

/** A Scryfall printing's picture: `normal` (488 × 680) to show, `png` (745 × 1040) to print. */
export function scryfallImage(id: string, face: "front" | "back", kind: "normal" | "png" | "small"): string {
  return `https://cards.scryfall.io/${kind}/${face}/${id[0]}/${id[1]}/${id}.${kind === "png" ? "png" : "jpg"}`;
}

/** Scryfall's PNG is 745 px wide: about 300 dots per inch on a 63 mm card. */
export const SCRYFALL_DPI = 300;

// ── uploads, in this browser only ──────────────────────────────────────────

const DB = "yama-print";
const STORE = "uploads";
/** Kept for this visit when the browser has no IndexedDB (a private window). */
const memory = new Map<string, { blob: Blob; name: string }>();

function open(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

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
  return null;
}

/** Where a picture comes from, in a few words. */
export function sourceLine(ref: ImageRef): string {
  if (ref.src === "mpc") return ["MPC Autofill", ref.source, ref.dpi ? `${ref.dpi} dpi` : null].filter(Boolean).join(", ");
  if (ref.src === "scryfall") return ["Scryfall", ref.set && ref.number ? `${ref.set.toUpperCase()} ${ref.number}` : null, `${SCRYFALL_DPI} dpi`].filter(Boolean).join(", ");
  return ref.name ? `Your upload, ${ref.name}` : "Your upload";
}
