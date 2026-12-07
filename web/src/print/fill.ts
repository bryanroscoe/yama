// Adding cards to a project and giving each face a picture: MPC Autofill's best scan first (or
// Scryfall's printing, when the project prefers it), the other when the first has none.
import type { MpcImage } from "@yama/core/plan";
import { imageKey, MAX_CARDS, MAX_COPIES, needsBack, parsePrintList, type ImageRef, type PrintCard, type PrintLine, type PrintProject } from "@yama/core/print";
import { resolveCards, searchMpc, type MpcAnswer, type Resolved } from "./api";

export const newLineId = () => (crypto.randomUUID ? crypto.randomUUID() : `l${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`).replace(/[^A-Za-z0-9_-]/g, "");

export const fromMpc = (img: MpcImage): ImageRef => ({ src: "mpc", id: img.id, name: img.name || undefined, source: img.source || undefined, dpi: img.dpi });

/** Card lines for pasted list lines, looked up in Yama's card data. */
export async function linesFor(lines: PrintLine[]): Promise<PrintCard[]> {
  if (!lines.length) return [];
  const { cards: found } = await resolveCards(lines.map((l) => ({ name: l.name, set: l.set, number: l.number })));
  return lines.map((l, i) => {
    const r: Resolved = found[i] ?? { name: l.name, found: false };
    const card: PrintCard = { id: newLineId(), name: r.found && r.card ? r.card : l.name, count: l.count, front: l.mpc ? { src: "mpc", id: l.mpc } : null };
    // A back named on the line is kept whatever the card is: a double-faced card's back face, or a card's own back.
    if (l.mpcBack) card.back = { src: "mpc", id: l.mpcBack };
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
 * Give every face that has no picture one: MPC Autofill's best image, or Scryfall's printing,
 * whichever the project prefers first, and the other when the first has none. Returns the lines (the ones it could fill, filled) and
 * the answer from MPC Autofill, for its card backs.
 */
export async function fillPictures(cards: PrintCard[], prefer: "mpc" | "scryfall", wantBacks = false): Promise<{ cards: PrintCard[]; mpc: MpcAnswer | null }> {
  // The faces MPC Autofill is asked about: every empty one when it comes first, else only those
  // Scryfall has no printing for (a custom card, a name Yama doesn't know).
  const names = new Set<string>();
  const tokens = new Set<string>();
  for (const raw of cards) {
    const c = raw as WithPrinting;
    if (!c.front && (prefer === "mpc" || !scryfallFront(c))) (c.token ? tokens : names).add(searchName(c));
    if (needsBack(c) && (prefer === "mpc" || !scryfallBack(c))) (c.token ? tokens : names).add(c.backName!);
  }
  const mpc = names.size || tokens.size || wantBacks ? await searchMpc([...names], [...tokens], wantBacks) : null;
  const best = (name: string, token: boolean): ImageRef | null => {
    const list = (token ? mpc?.tokens?.[name] : mpc?.cards[name]) ?? [];
    return list[0] ? fromMpc(list[0]) : null;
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
  return { cards: out, mpc };
}

const sameRef = (a: ImageRef | null | undefined, b: ImageRef | null | undefined) => (a && b ? imageKey(a) === imageKey(b) : !a && !b);

/**
 * Add lines to a project: a line for a card already there with the same pictures adds to its
 * count, the rest go at the end. Stops at the project's limits.
 */
export function addLines(p: PrintProject, add: PrintCard[]): PrintProject {
  const cards = [...p.cards];
  for (const a of add) {
    const same = cards.findIndex((c) => c.name === a.name && sameRef(c.front, a.front) && sameRef(c.back, a.back));
    if (same >= 0) {
      const c = cards[same]!;
      cards[same] = { ...c, count: Math.min(MAX_COPIES, c.count + a.count) };
    } else if (cards.length < MAX_CARDS) {
      cards.push(a);
    }
  }
  return { ...p, cards };
}
