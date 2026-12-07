// Holo stamps: whether an MPC Autofill image has one, looked at in this browser on a small copy
// (MPC Autofill's image service at 100 dpi, about 18 KB, CORS open) with stamp.ts, and kept here
// so each image is looked at once. Bryan, 7 Dec 2026: "figure out which ones don't have the stupid
// shiny sticker thing on there".
import { findStamp } from "@yama/core/print";
import { useEffect, useState } from "react";
import { mpcSmall, openPrintDb } from "./images";

/** Bumped when stamp.ts decides differently, so older answers are looked at again. */
const VERSION = 1;
/** Small copies fetched at once: polite to MPC Autofill's service. */
const AT_ONCE = 3;

/** true: has a stamp; false: has none; null: couldn't tell (the copy didn't load). */
type Answer = boolean | null;
const known = new Map<string, Answer>();
const pending = new Map<string, Promise<Answer>>();
const listeners = new Set<() => void>();
let running = 0;
const queue: (() => void)[] = [];

function slot(): Promise<void> {
  if (running < AT_ONCE) {
    running++;
    return Promise.resolve();
  }
  return new Promise((resolve) => queue.push(() => (running++, resolve())));
}
function done() {
  running--;
  queue.shift()?.();
}

async function stored(id: string): Promise<boolean | undefined> {
  const db = await openPrintDb();
  if (!db) return undefined;
  const got = await new Promise<{ stamp: boolean; v: number } | undefined>((resolve) => {
    try {
      const req = db.transaction("stamps").objectStore("stamps").get(id);
      req.onsuccess = () => resolve(req.result as { stamp: boolean; v: number } | undefined);
      req.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
  db.close();
  return got && got.v === VERSION ? got.stamp : undefined;
}

async function keep(id: string, stamp: boolean) {
  const db = await openPrintDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction("stamps", "readwrite");
      tx.objectStore("stamps").put({ stamp, v: VERSION, at: Date.now() }, id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
  db.close();
}

async function look(id: string): Promise<Answer> {
  const kept = await stored(id);
  if (kept !== undefined) return kept;
  await slot();
  try {
    const res = await fetch(mpcSmall(id), { credentials: "omit" });
    if (!res.ok) return null;
    const img = await createImageBitmap(await res.blob());
    const c = new OffscreenCanvas(img.width, img.height);
    const ctx = c.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(img, 0, 0);
    const px = ctx.getImageData(0, 0, img.width, img.height).data;
    img.close();
    const stamp = !!findStamp(px, c.width, c.height, { cardW: 63, cardH: 88 });
    await keep(id, stamp);
    return stamp;
  } catch {
    return null;
  } finally {
    done();
  }
}

/** A copy that didn't load is tried again after this long, not on every change meanwhile. */
const RETRY_MS = 5 * 60_000;
const failed = new Map<string, number>();

/** Whether an image has a holo stamp: kept, or looked at (a few at a time). */
export function checkStamp(id: string): Promise<Answer> {
  if (known.has(id)) return Promise.resolve(known.get(id)!);
  const at = failed.get(id);
  if (at && Date.now() - at < RETRY_MS) return Promise.resolve(null);
  let p = pending.get(id);
  if (!p) {
    p = look(id).then((a) => {
      if (a === null) failed.set(id, Date.now());
      else known.set(id, a);
      pending.delete(id);
      for (const l of listeners) l();
      return a;
    });
    pending.set(id, p);
  }
  return p;
}

/** What's known now, without looking: undefined until it has been looked at. */
export const knownStamp = (id: string): Answer | undefined => known.get(id);

/** An image's stamp, looked at when `look` is true; undefined while it's being looked at. */
export function useStamp(id: string | null, look = true): Answer | undefined {
  const [, bump] = useState(0);
  useEffect(() => {
    const l = () => bump((n) => n + 1);
    listeners.add(l);
    if (id && look && !known.has(id)) void checkStamp(id);
    return () => void listeners.delete(l);
  }, [id, look]);
  return id ? known.get(id) : undefined;
}
