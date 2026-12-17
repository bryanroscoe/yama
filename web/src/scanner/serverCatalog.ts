// ScanCatalog for the app: printings from the Rust server (GET /api/printings/lookup), names
// from the offline card bundle already kept in IndexedDB.

import { api, ApiError, signedInAccount, type Printing } from "../api";
import { offlineCardNames } from "../offline/cards";
import type { CatalogPrinting, ScanCatalog } from "./types";

const SKIP_LAYOUTS = new Set(["token", "double_faced_token", "emblem", "vanguard", "scheme", "planar", "art_series"]);
const LEGACY_ALIAS_CACHE_KEY = "yama-scan-aliases-v1";
const ALIAS_CACHE_KEY = "yama-scan-aliases-v2";
const ALIAS_FETCH_TIMEOUT_MS = 1500;

interface CachedAliases {
  owner: string | null;
  aliases: [string, string][];
}

function normalizeAliases(raw: unknown): [string, string][] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (x): x is [string, string] =>
      Array.isArray(x) && x.length >= 2 && typeof x[0] === "string" && typeof x[1] === "string",
  );
}

/** Drop any locally cached scanner aliases (call on account switch, logout, or auth failure). */
export function clearScanAliasCache() {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(ALIAS_CACHE_KEY);
    localStorage.removeItem(LEGACY_ALIAS_CACHE_KEY);
  } catch {
    /* ignore storage errors */
  }
}

function readCachedAliases(expectedOwner: string | null | undefined): [string, string][] {
  // Signed-out sessions never fall back to device-cached owner aliases.
  if (expectedOwner === null) {
    clearScanAliasCache();
    return [];
  }
  try {
    if (typeof localStorage === "undefined") return [];
    localStorage.removeItem(LEGACY_ALIAS_CACHE_KEY);
    const raw = localStorage.getItem(ALIAS_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<CachedAliases> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const cachedOwner = typeof parsed.owner === "string" ? parsed.owner : null;
    // In production session bootstrap (`startSession`), `expectedOwner` is always `string | null`.
    // Require exact owner match whenever a concrete owner is confirmed or cached.
    if (expectedOwner !== undefined) {
      if (cachedOwner !== expectedOwner) return [];
    } else if (cachedOwner !== null) {
      return [];
    }
    return normalizeAliases(parsed.aliases);
  } catch {
    return [];
  }
}

async function fetchScanAliases(): Promise<[string, string][]> {
  const ownerAtStart = signedInAccount();
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), ALIAS_FETCH_TIMEOUT_MS) : null;
  try {
    const res = await api<{ owner_id?: unknown; aliases?: unknown }>("/api/scan/aliases", ctrl ? { signal: ctrl.signal } : undefined);
    if (res && Array.isArray(res.aliases)) {
      const serverOwner = typeof res.owner_id === "string" && res.owner_id ? res.owner_id : null;
      const currentOwner = signedInAccount();
      // Ignore stale responses if the active account switched or logged out mid-request.
      if (
        currentOwner === null ||
        (typeof currentOwner === "string" && serverOwner !== null && currentOwner !== serverOwner) ||
        (ownerAtStart !== undefined && ownerAtStart !== currentOwner)
      ) {
        clearScanAliasCache();
        return [];
      }
      const clean = normalizeAliases(res.aliases);
      const cacheOwner = serverOwner ?? (typeof currentOwner === "string" ? currentOwner : null);
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.removeItem(LEGACY_ALIAS_CACHE_KEY);
          localStorage.setItem(ALIAS_CACHE_KEY, JSON.stringify({ owner: cacheOwner, aliases: clean } satisfies CachedAliases));
        }
      } catch {
        /* ignore storage quota failures */
      }
      return clean;
    }
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
      clearScanAliasCache();
      return [];
    }
    /* offline or test stub: fall back only to aliases scoped to the current confirmed owner */
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  return readCachedAliases(signedInAccount());
}

export interface ServerCatalogOptions {
  /**
   * Known set codes. The server has no set list endpoint yet, so without this every plausible
   * code is tried (more lookups, and OCR confusions such as "M0M" for "MOM" are fixed only by
   * trying the lookalike spellings in turn).
   */
  setCodes?: Iterable<string>;
  /** Extra names from a saved plan, available even before the full offline catalog downloads. */
  extraNames?: Iterable<string>;
  /** Identity checks need no printing lookup and can run entirely on the device. */
  identityOnly?: boolean;
}

export async function createServerCatalog(opts: ServerCatalogOptions = {}): Promise<ScanCatalog> {
  const [cards, aliases] = await Promise.all([offlineCardNames().catch(() => null), fetchScanAliases()]);
  const names: string[] = [];
  const full = new Map<string, string>();
  const oracle = new Map<string, string>();
  for (const c of cards ?? []) {
    if (c.y && SKIP_LAYOUTS.has(c.y)) continue;
    names.push(c.n);
    oracle.set(c.n, c.i);
    if (c.n.includes(" // ")) {
      for (const face of c.n.split(" // ")) {
        names.push(face);
        full.set(face, c.n);
      }
    }
  }
  for (const name of opts.extraNames ?? []) {
    names.push(name);
    if (name.includes(" // ")) for (const face of name.split(" // ")) {
      names.push(face);
      full.set(face, name);
    }
  }
  const oracleLower = new Set<string>();
  for (const name of oracle.keys()) oracleLower.add(name.toLowerCase());
  const protectedLower = new Set(oracleLower);
  for (const name of opts.extraNames ?? []) {
    const t = name.trim().toLowerCase();
    if (t) protectedLower.add(t);
  }
  for (const [alias, canonical] of aliases) {
    if (!alias || !canonical) continue;
    // Standalone Oracle and explicit deck/plan card names must never be overwritten by an alias, regardless of case.
    if (protectedLower.has(alias.toLowerCase())) continue;
    names.push(alias);
    if (!full.has(alias)) full.set(alias, canonical);
  }
  for (const [key] of [...full]) {
    if (protectedLower.has(key.toLowerCase())) full.delete(key);
  }
  const sets = opts.setCodes ? new Set([...opts.setCodes].map((s) => s.toLowerCase())) : null;
  const cache = new Map<string, Promise<CatalogPrinting | null>>();
  const toPrinting = (p: Printing): CatalogPrinting => ({
    scryfall_id: p.scryfall_id,
    name: p.name,
    set: p.set_code,
    number: p.collector_number,
    lang: p.lang,
    image: p.image_normal,
  });
  const printingsOf = new Map<string, Promise<CatalogPrinting[]>>();

  return {
    hasSet: (code) => !opts.identityOnly && (sets ? sets.has(code) : /^[a-z0-9]{2,5}$/.test(code) && /[a-z]/.test(code)),
    lookup(set, number, lang) {
      if (opts.identityOnly) return Promise.resolve(null);
      const key = `${set}/${number}/${lang}`;
      let hit = cache.get(key);
      if (!hit) {
        const q = new URLSearchParams({ set, number, lang });
        hit = api<Printing>(`/api/printings/lookup?${q}`)
          .then(toPrinting)
          .catch((e) => {
            if (e instanceof ApiError && e.status === 404) return null;
            cache.delete(key); // network trouble: try again next frame
            throw e;
          });
        cache.set(key, hit);
      }
      return hit;
    },
    async printingsOf(name) {
      if (opts.identityOnly) return [];
      const id = oracle.get(name);
      if (!id) return [];
      let list = printingsOf.get(id);
      if (!list) {
        list = api<{ printings: Printing[] }>(`/api/cards/${encodeURIComponent(id)}`).then((d) =>
          d.printings.filter((p) => p.lang === "en").map(toPrinting),
        );
        list.catch(() => printingsOf.delete(id));
        printingsOf.set(id, list);
      }
      return list;
    },
    names: () => [...new Set(names)],
    fullName: (n) => full.get(n) ?? n,
  };
}
