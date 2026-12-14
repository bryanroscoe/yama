// Adding cards to a project and giving each face a picture: MPC Autofill's image the project
// ranks first (the sharpest, by default), or Scryfall's printing when the project prefers it, the
// other when the first has none. And the holo stamp pass: each MPC Autofill picture looked at,
// and one with a stamp swapped for a stamp-free one as good, or a step down (stamps.ts).
import type { MpcImage } from "@yama/core/plan";
import { imageKey, MAX_CARDS, MAX_COPIES, needsBack, parsePrintList, qualityScore, rankImages, STAMP_COST, type ImageRef, type MpcRef, type PrintCard, type PrintLine, type PrintProject, type PrintSettings } from "@yama/core/print";
import { resolveCards, searchMpc, type MpcAnswer, type Resolved } from "./api";
import { checkStamp, knownStamp } from "./stamps";

export const newLineId = () => (crypto.randomUUID ? crypto.randomUUID() : `l${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`).replace(/[^A-Za-z0-9_-]/g, "");

/** An MPC Autofill image as a picture: `picked` when the person chose it in the picker, else Yama's own pick (`auto`). */
export function fromMpc(img: MpcImage, picked = false): MpcRef {
  const ref: MpcRef = { src: "mpc", id: img.id, name: img.name || undefined, source: img.source || undefined, dpi: img.dpi };
  if (img.size != null) ref.size = img.size;
  if (img.tags?.length) ref.tags = img.tags;
  const stamp = knownStamp(img.id);
  if (typeof stamp === "boolean") ref.stamp = stamp;
  if (picked) ref.picked = true;
  else ref.auto = true;
  return ref;
}

/** A card's MPC Autofill images in the project's order. */
export const ranked = (list: MpcImage[], s: Pick<PrintSettings, "imageOrder" | "avoidStamp">) =>
  rankImages(list, s.imageOrder, { avoidStamp: s.avoidStamp, stamp: (id) => knownStamp(id) ?? undefined });

/** Card lines for pasted list lines, looked up in Yama's card data. */
export async function linesFor(lines: PrintLine[]): Promise<PrintCard[]> {
  if (!lines.length) return [];
  const { cards: found } = await resolveCards(lines.map((l) => ({ name: l.name, set: l.set, number: l.number })));
  return lines.map((l, i) => {
    const r: Resolved = found[i] ?? { name: l.name, found: false };
    // An image named on the line is the person's choice: the holo stamp pass leaves it.
    const card: PrintCard = { id: newLineId(), name: r.found && r.card ? r.card : l.name, count: l.count, front: l.mpc ? { src: "mpc", id: l.mpc, picked: true } : null };
    // A back named on the line is kept whatever the card is: a double-faced card's back face, or a card's own back.
    if (l.mpcBack) card.back = { src: "mpc", id: l.mpcBack, picked: true };
    if (r.found) {
      card.oracleId = r.oracle_id ?? null;
      card.type = r.type;
      card.mv = r.mv;
      card.colors = r.colors;
      if (r.token) card.token = true;
      if (r.back_name) {
        card.backName = r.back_name;
        if (!card.back) card.back = null;
      }
      // Kept until both faces have pictures: the Scryfall printing is the fallback for either.
      if (r.printing) (card as PrintCard & { printing?: Resolved["printing"] }).printing = r.printing;
    }
    return card;
  });
}

/** Read a pasted list into card lines. */
export const linesFromText = (text: string) => linesFor(parsePrintList(text));

type WithPrinting = PrintCard & { printing?: Resolved["printing"] };

const scryfallFront = (c: WithPrinting): ImageRef | null => (c.printing ? { src: "scryfall", id: c.printing.id, face: "front", set: c.printing.set, number: c.printing.number } : null);
const scryfallBack = (c: WithPrinting): ImageRef | null => (c.printing && c.backName ? { src: "scryfall", id: c.printing.id, face: "back", set: c.printing.set, number: c.printing.number } : null);

/** MPC Autofill's search name for a card: a double-faced card by its front face. */
const searchName = (c: PrintCard) => c.name;

/**
 * Give every face that has no picture one: MPC Autofill's first image in the project's order, or
 * Scryfall's printing, whichever the project prefers first, and the other when the first has none.
 * Returns the lines (the ones it could fill, filled), the answer from MPC Autofill (for its card
 * backs), and MPC Autofill's error when it didn't answer: the lines still come back, with
 * Scryfall's pictures where Yama has them.
 */
export async function fillPictures(
  cards: PrintCard[],
  s: Pick<PrintSettings, "prefer" | "imageOrder" | "avoidStamp">,
  wantBacks = false,
): Promise<{ cards: PrintCard[]; mpc: MpcAnswer | null; mpcError: unknown }> {
  const prefer = s.prefer;
  // The faces MPC Autofill is asked about: every empty one when it comes first, else only those
  // Scryfall has no printing for (a custom card, a name Yama doesn't know).
  const names = new Set<string>();
  const tokens = new Set<string>();
  for (const raw of cards) {
    const c = raw as WithPrinting;
    if (!c.front && (prefer === "mpc" || !scryfallFront(c))) (c.token ? tokens : names).add(searchName(c));
    if (needsBack(c) && (prefer === "mpc" || !scryfallBack(c))) (c.token ? tokens : names).add(c.backName!);
  }
  let mpc: MpcAnswer | null = null;
  let mpcError: unknown = null;
  if (names.size || tokens.size || wantBacks) {
    try {
      mpc = await searchMpc([...names], [...tokens], wantBacks);
    } catch (e) {
      mpcError = e;
    }
  }
  const best = (name: string, token: boolean): ImageRef | null => {
    const list = (token ? mpc?.tokens?.[name] : mpc?.cards[name]) ?? [];
    const first = ranked(list, s)[0];
    return first ? fromMpc(first) : null;
  };
  // The preferred source first, the other when it has nothing.
  const pick = (viaMpc: () => ImageRef | null, viaScryfall: () => ImageRef | null) => (prefer === "mpc" ? (viaMpc() ?? viaScryfall()) : (viaScryfall() ?? viaMpc()));
  const out = cards.map((raw) => {
    const c = { ...raw } as WithPrinting;
    if (!c.front) c.front = pick(() => best(searchName(c), !!c.token), () => scryfallFront(c));
    if (needsBack(c)) c.back = pick(() => best(c.backName!, !!c.token), () => scryfallBack(c));
    delete c.printing;
    return c as PrintCard;
  });
  return { cards: out, mpc, mpcError };
}

const sameRef = (a: ImageRef | null | undefined, b: ImageRef | null | undefined) => (a && b ? imageKey(a) === imageKey(b) : !a && !b);

/**
 * The face a merged line keeps: the same picture either way, but when the added line's is the
 * person's pick (chosen by hand, or in an MPC Autofill order), it stays theirs: the holo stamp
 * pass may no longer swap it. What's known of its stamp is kept.
 */
function mergedRef<T extends ImageRef | null | undefined>(was: T, add: T): T {
  if (!was || !add || add.src === "upload" || add.src === "custom" || !add.picked || (was.src !== "upload" && was.src !== "custom" && was.picked)) return was;
  if (was.src === "mpc" && add.src === "mpc") {
    const { auto: _auto, ...rest } = was;
    return { ...rest, ...add, stamp: add.stamp ?? was.stamp, picked: true } as T;
  }
  return add;
}

/**
 * Add lines to a project: a line for a card already there with the same pictures adds to its
 * count (past 100 copies, the rest make a new line), the rest go at the end. Stops at the
 * project's limits; `added` says how many copies went in.
 */
export function addLines(p: PrintProject, add: PrintCard[]): PrintProject & { added: number } {
  const cards = [...p.cards];
  let added = 0;
  for (const a of add) {
    let left = a.count;
    const same = cards.findIndex((c) => c.name === a.name && sameRef(c.front, a.front) && sameRef(c.back, a.back) && c.count < MAX_COPIES);
    if (same >= 0) {
      const c = cards[same]!;
      const fits = Math.min(left, MAX_COPIES - c.count);
      cards[same] = { ...c, front: mergedRef(c.front, a.front), back: mergedRef(c.back, a.back), count: c.count + fits };
      left -= fits;
      added += fits;
    }
    let first = true;
    while (left > 0 && cards.length < MAX_CARDS) {
      const n = Math.min(left, MAX_COPIES);
      cards.push({ ...a, id: first && same < 0 ? a.id : newLineId(), count: n });
      first = false;
      left -= n;
      added += n;
    }
  }
  return { ...p, cards, added };
}

/** A line's MPC Autofill face, and the name it's searched by. */
interface Face {
  line: string;
  face: "front" | "back";
  ref: MpcRef;
  name: string;
  token: boolean;
}

/** The faces the stamp pass still has to look at: MPC Autofill pictures Yama picked, stamp not known. */
export function unlookedFaces(p: PrintProject): Face[] {
  const out: Face[] = [];
  for (const c of p.cards) {
    if (c.front?.src === "mpc" && !c.front.picked && c.front.stamp === undefined) out.push({ line: c.id, face: "front", ref: c.front, name: c.name, token: !!c.token });
    if (c.backName && c.back?.src === "mpc" && !c.back.picked && c.back.stamp === undefined) out.push({ line: c.id, face: "back", ref: c.back, name: c.backName, token: !!c.token });
  }
  return out;
}

/** Candidates looked at for one face with a stamp, before settling for it. */
const TRY = 8;

/** What the pass found for one face: its picture's stamp, the picture it would use, and the name it searched. */
export interface Looked {
  stamp: boolean;
  pick: MpcRef;
  name: string;
}

/**
 * The holo stamp pass: each face's picture looked at; one Yama picked (`auto`) that has a stamp,
 * when the project avoids them, gets the best stamp-free image the project's order puts level with
 * it or a step below (a 1200 dpi picture with a stamp gives way to an 800 dpi one without).
 * `images` gives a card's MPC Autofill images, when they've been fetched. Returns what it found by
 * "line:face"; `withStampPass` decides, against the project as it is then, what goes in.
 */
export async function stampPass(
  p: PrintProject,
  images: (name: string, token: boolean) => MpcImage[] | undefined,
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal,
): Promise<Map<string, Looked>> {
  const faces = unlookedFaces(p);
  const out = new Map<string, Looked>();
  let done = 0;
  onProgress?.(0, faces.length);
  for (const f of faces) {
    if (signal?.aborted) break;
    const stamp = await checkStamp(f.ref.id);
    done++;
    onProgress?.(done, faces.length);
    if (stamp === null) continue;
    let pick: MpcRef = { ...f.ref, stamp };
    const list = stamp && p.settings.avoidStamp && f.ref.auto ? images(f.name, f.token) : undefined;
    if (list?.length) {
      // Look at the images ranked above a step down, best first, until one has no stamp.
      for (const img of rankImages(list, p.settings.imageOrder).slice(0, TRY)) {
        if (img.id === f.ref.id) continue;
        if ((await checkStamp(img.id)) === false) break;
      }
      // The best among those known to have no stamp, and the picture it has now: never one
      // stamped image (or one that couldn't be looked at) for another, and never more than a
      // step down from it, whatever the order (most picked could otherwise trade 1200 dpi for 300).
      const floor = qualityScore(list.find((img) => img.id === f.ref.id) ?? f.ref) - STAMP_COST;
      const best = ranked(
        list.filter((img) => img.id === f.ref.id || (knownStamp(img.id) === false && qualityScore(img) >= floor)),
        p.settings,
      )[0];
      if (best && best.id !== f.ref.id) pick = fromMpc(best);
    }
    out.set(`${f.line}:${f.face}`, { stamp, pick, name: f.name });
  }
  return out;
}

/**
 * The project with what the stamp pass found, checked against the project as it is now: a face
 * whose picture changed meanwhile is left alone; a swap goes in only if the project still avoids
 * stamps, the picture is still Yama's own pick and the card still has the name it was searched by.
 * Otherwise only the picture's stamp is recorded.
 */
export function withStampPass(p: PrintProject, found: Map<string, Looked>, was: Map<string, string>): PrintProject {
  let changed = false;
  const cards = p.cards.map((c) => {
    let next = c;
    for (const face of ["front", "back"] as const) {
      const key = `${c.id}:${face}`;
      const got = found.get(key);
      const now = c[face];
      if (!got || now?.src !== "mpc" || now.id !== was.get(key)) continue;
      const name = face === "front" ? c.name : c.backName;
      const swap = got.pick.id !== now.id && p.settings.avoidStamp && !!now.auto && !now.picked && name === got.name;
      next = { ...next, [face]: swap ? got.pick : { ...now, stamp: got.stamp } };
      changed = true;
    }
    return next;
  });
  return changed ? { ...p, cards } : p;
}

/** How many faces' MPC Autofill pictures differ between a project and a later copy of it (lines matched in order). */
export function swappedFaces(before: PrintProject, after: PrintProject): number {
  let n = 0;
  after.cards.forEach((c, i) => {
    for (const f of ["front", "back"] as const) {
      const a = c[f];
      const b = before.cards[i]?.[f];
      if (a?.src === "mpc" && b?.src === "mpc" && a.id !== b.id) n++;
    }
  });
  return n;
}
