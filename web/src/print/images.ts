// Where a print project's pictures come from. Yama stores none of them except its own built-in
// card backs (YAMA_PICTURES), which ship in the build: an MPC Autofill scan loads from MPC
// Autofill's own image service, a Scryfall printing from Scryfall, and an upload from this
// browser's storage, where it stays (keyed by the SHA-256 of its bytes).
import { detectBleedPx, dpiFromPixels, isMagicBack, MAGIC_BACK_ID, qualityOf, YAMA_PICTURES, yamaPicture, type ImageRef, type YamaPictureId } from "@yama/core/print";
import { useEffect, useState } from "react";
import arcaneFiligreePrint from "./backs/arcane-filigree-tile-1200.jpg";
import arcaneFiligreeShown from "./backs/arcane-filigree-tile-normal.jpg";
import celestialWeavePrint from "./backs/celestial-weave-tile-1200.jpg";
import celestialWeaveShown from "./backs/celestial-weave-tile-normal.jpg";
import darkLeatherPrint from "./backs/dark-leather-tile-1200.jpg";
import darkLeatherShown from "./backs/dark-leather-tile-normal.jpg";
import magicBackPrint from "./backs/magic-back-1200.jpg";
import magicBackShown from "./backs/magic-back-normal.jpg";
import magicBackBleedPrint from "./backs/magic-back-bleed-1200.jpg";
import magicBackBleedShown from "./backs/magic-back-bleed-normal.jpg";
import manaCompassPrint from "./backs/mana-compass-bleed-1200.jpg";
import manaCompassShown from "./backs/mana-compass-bleed-normal.jpg";
import proxyBackPrint from "./backs/proxy-back-1200.jpg";
import proxyBackShown from "./backs/proxy-back-normal.jpg";
import proxyBackBleedPrint from "./backs/proxy-back-bleed-1200.jpg";
import proxyBackBleedShown from "./backs/proxy-back-bleed-normal.jpg";

/** Built-in card back shipped in Yama's web build. */
export interface YamaBackInfo {
  readonly id: YamaPictureId;
  /** Value stored in `settings.cardBack` when chosen as a default profile back. */
  readonly settingId: string;
  readonly ref: ImageRef;
  readonly print: string;
  readonly normal: string;
  /** Short picker name. */
  readonly name: string;
  /** Attribution prefix used in `sourceLine`. */
  readonly label: string;
  /** Picker subtitle (resolution and bleed/tiling facts). */
  readonly facts: string;
  /** Search keywords for the card-back picker filter. */
  readonly words: string;
  readonly official?: boolean;
  readonly bleedTolerant: boolean;
  readonly tiled: boolean;
}

export const YAMA_BACKS: Record<YamaPictureId, YamaBackInfo> = {
  "magic-back": {
    id: "magic-back",
    settingId: "magic-scan",
    ref: yamaPicture("magic-back"),
    print: magicBackPrint,
    normal: magicBackShown,
    name: "Official Magic card back, scanned",
    label: "Official Magic card back, scanned for Yama",
    facts: "Official Magic card back, scanned for Yama, 1200 dpi",
    words: "magic the gathering official real wizards scanned classic card back",
    official: true,
    bleedTolerant: YAMA_PICTURES["magic-back"].bleedTolerant,
    tiled: false,
  },
  "proxy-back": {
    id: "proxy-back",
    settingId: "proxy-back",
    ref: yamaPicture("proxy-back"),
    print: proxyBackPrint,
    normal: proxyBackShown,
    name: "Proxy: The Gathering card back",
    label: "Proxy: The Gathering card back, made for Yama",
    facts: "Proxy: The Gathering card back, made for Yama, 1200 dpi",
    words: "proxy the gathering proxymaster playtest classic scanned card back",
    bleedTolerant: YAMA_PICTURES["proxy-back"].bleedTolerant,
    tiled: false,
  },
  "proxy-back-bleed": {
    id: "proxy-back-bleed",
    settingId: "proxy-back-bleed",
    ref: yamaPicture("proxy-back-bleed"),
    print: proxyBackBleedPrint,
    normal: proxyBackBleedShown,
    name: "Proxy: The Gathering (bleed-tolerant)",
    label: "Proxy: The Gathering bleed-tolerant card back, made for Yama",
    facts: "Proxy: The Gathering (bleed-tolerant), 6 mm real bleed, no border, made for Yama, 1200 dpi",
    words: "proxy the gathering proxymaster playtest classic bleed tolerant borderless forgiving no border offset leather card back",
    bleedTolerant: YAMA_PICTURES["proxy-back-bleed"].bleedTolerant,
    tiled: false,
  },
  "magic-back-bleed": {
    id: "magic-back-bleed",
    settingId: "magic-back-bleed",
    ref: yamaPicture("magic-back-bleed"),
    print: magicBackBleedPrint,
    normal: magicBackBleedShown,
    name: "Official Magic card back (bleed-tolerant)",
    label: "Official Magic bleed-tolerant card back, made for Yama",
    facts: "Official Magic card back (bleed-tolerant), 6 mm real bleed, no border, made for Yama, 1200 dpi",
    words: "magic the gathering official real wizards deckmaster bleed tolerant borderless forgiving no border offset leather card back",
    official: true,
    bleedTolerant: YAMA_PICTURES["magic-back-bleed"].bleedTolerant,
    tiled: false,
  },
  "mana-compass-bleed": {
    id: "mana-compass-bleed",
    settingId: "mana-compass-bleed",
    ref: yamaPicture("mana-compass-bleed"),
    print: manaCompassPrint,
    normal: manaCompassShown,
    name: "Five-Color Compass (bleed-tolerant)",
    label: "Five-Color Compass bleed-tolerant card back, made for Yama",
    facts: "Five-Color Compass (bleed-tolerant), 6 mm real bleed, no border, made for Yama, 1200 dpi",
    words: "five color wubrg compass medallion pentagram gold obsidian black dark bleed tolerant borderless forgiving no border offset card back",
    bleedTolerant: YAMA_PICTURES["mana-compass-bleed"].bleedTolerant,
    tiled: false,
  },
  "arcane-filigree-tile": {
    id: "arcane-filigree-tile",
    settingId: "arcane-filigree-tile",
    ref: yamaPicture("arcane-filigree-tile"),
    print: arcaneFiligreePrint,
    normal: arcaneFiligreeShown,
    name: "Arcane Filigree (seamless pattern)",
    label: "Arcane Filigree seamless pattern card back, made for Yama",
    facts: "Arcane Filigree, seamless sheet pattern, edge-to-edge bleed, made for Yama, 1200 dpi",
    words: "arcane filigree damask baroque gold bronze dark charcoal seamless pattern tile bleed tolerant borderless forgiving no border offset card back",
    bleedTolerant: YAMA_PICTURES["arcane-filigree-tile"].bleedTolerant,
    tiled: true,
  },
  "celestial-weave-tile": {
    id: "celestial-weave-tile",
    settingId: "celestial-weave-tile",
    ref: yamaPicture("celestial-weave-tile"),
    print: celestialWeavePrint,
    normal: celestialWeaveShown,
    name: "Celestial Astrolabe (seamless pattern)",
    label: "Celestial Astrolabe seamless pattern card back, made for Yama",
    facts: "Celestial Astrolabe, seamless sheet pattern, edge-to-edge bleed, made for Yama, 1200 dpi",
    words: "celestial astrolabe stars moon cosmic midnight blue navy gold sacred geometry seamless pattern tile bleed tolerant borderless forgiving no border offset card back",
    bleedTolerant: YAMA_PICTURES["celestial-weave-tile"].bleedTolerant,
    tiled: true,
  },
  "dark-leather-tile": {
    id: "dark-leather-tile",
    settingId: "dark-leather-tile",
    ref: yamaPicture("dark-leather-tile"),
    print: darkLeatherPrint,
    normal: darkLeatherShown,
    name: "Diamond Grimoire Leather (seamless pattern)",
    label: "Diamond Grimoire Leather seamless pattern card back, made for Yama",
    facts: "Diamond Grimoire Leather, seamless sheet pattern, edge-to-edge bleed, made for Yama, 1200 dpi",
    words: "diamond grimoire tooled leather brown espresso casino bee lattice gold seamless pattern tile bleed tolerant borderless forgiving no border offset card back",
    bleedTolerant: YAMA_PICTURES["dark-leather-tile"].bleedTolerant,
    tiled: true,
  },
};

export const YAMA_BACK_LIST: readonly YamaBackInfo[] = Object.values(YAMA_BACKS);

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

/** One of Yama's own pictures: `print` at its full resolution, `normal` to show. */
export function yamaImage(id: YamaPictureId, kind: "normal" | "print"): string {
  const b = YAMA_BACKS[id];
  return kind === "print" ? b.print : b.normal;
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

/** Keep an uploaded picture in this browser; its key is the SHA-256 of its bytes. Fails when the browser can't store it. */
export async function putUpload(file: Blob, name: string): Promise<string> {
  const key = await hex(await file.arrayBuffer());
  const db = await open();
  if (db) {
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).put({ blob: file, name, added: Date.now() }, key);
        tx.oncomplete = () => resolve();
        // Out of space, a commit aborts without an error event of its own.
        tx.onabort = tx.onerror = () => reject(new Error(`This browser couldn't store "${name}". It may be out of space.`));
      });
    } finally {
      db.close();
    }
  }
  memory.set(key, { blob: file, name });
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
    return [YAMA_BACKS[ref.id].label, q].filter(Boolean).join(", ");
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
