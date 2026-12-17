// Selective reprinting: mark damaged or mis-cut cards in a project and pack just those copies onto
// fresh sheet(s) with the exact same artwork, backs and layout — leaving the project's full list
// and printed sheet positions untouched.
import type { Placed } from "./layout";
import { frontFaceName } from "./sheet";
import { MAX_COPIES, type PrintCard, type PrintProject, type PrintSettings, type ReprintPart } from "./types";

/** Where a derived reprint card came from in the original project (for picking art from reprint preview). */
export interface ReprintSource {
  cardId: string;
  /** True when a `"beside"` back-only reprint places the original card's back face onto the derived front. */
  frontIsBack?: boolean;
}

/** The reprint part that applies in `dfcBacks`, or undefined when reprinting the full card. */
export function effectiveReprintPart(
  card: Pick<PrintCard, "backName" | "reprintPart">,
  dfcBacks: PrintSettings["dfcBacks"],
): ReprintPart | undefined {
  if (!card.backName || !card.reprintPart) return undefined;
  if (dfcBacks === "both") return card.reprintPart === "front" || card.reprintPart === "two_sided" ? card.reprintPart : undefined;
  if (dfcBacks === "beside") return card.reprintPart === "front" || card.reprintPart === "back" ? card.reprintPart : undefined;
  return undefined;
}

/** How many printed sheet slots a card line's reprint mark fills under `dfcBacks`. */
export function reprintLineSlots(
  card: Pick<PrintCard, "backName" | "reprint" | "reprintPart">,
  dfcBacks: PrintSettings["dfcBacks"],
): number {
  const n = card.reprint ?? 0;
  if (n < 1) return 0;
  if (!card.backName) return n;
  if (dfcBacks === "both" || dfcBacks === "beside") {
    return effectiveReprintPart(card, dfcBacks) ? n : n * 2;
  }
  return n;
}

/** Summary counts of everything currently marked for reprint in `project`. */
export function reprintCounts(project: Pick<PrintProject, "cards" | "settings">): { lines: number; copies: number; slots: number } {
  let lines = 0;
  let copies = 0;
  let slots = 0;
  for (const c of project.cards) {
    const n = c.reprint ?? 0;
    if (n < 1) continue;
    lines++;
    copies += n;
    slots += reprintLineSlots(c, project.settings.dfcBacks);
  }
  return { lines, copies, slots };
}

/** Return a copy of `card` with its reprint mark updated (or cleared when `reprint` is null/0). */
export function setCardReprint(card: PrintCard, reprint: number | null | undefined, part?: ReprintPart | null): PrintCard {
  const next: PrintCard = { ...card };
  delete next.reprint;
  delete next.reprintPart;
  if (reprint != null && Number.isFinite(reprint) && reprint >= 1) {
    next.reprint = Math.min(MAX_COPIES, Math.max(1, Math.round(reprint)));
    if (next.backName && part) next.reprintPart = part;
  }
  return next;
}

/** Remove reprint marks from every card line in `cards`. */
export function clearReprints(cards: PrintCard[]): PrintCard[] {
  return cards.map((c) => (c.reprint || c.reprintPart ? setCardReprint(c, null) : c));
}

/** Whether a specific placed slot on the full project's sheets is currently marked for reprint. */
export function isPlacedReprint(
  pl: Pick<Placed, "card" | "copy" | "face" | "sleeveCopy">,
  s: Pick<PrintSettings, "dfcBacks">,
): boolean {
  const n = pl.card.reprint ?? 0;
  if (n < 1 || pl.copy >= n) return false;
  if (!pl.card.backName) return true;
  const part = effectiveReprintPart(pl.card, s.dfcBacks);
  if (!part) return true;
  if (s.dfcBacks === "both") return part === "front" ? !!pl.sleeveCopy : !pl.sleeveCopy;
  if (s.dfcBacks === "beside") return part === "front" ? pl.face === "front" : pl.face === "back";
  return true;
}

/** Whether every placed slot on a sheet is already marked for reprint. */
export function isSheetMarkedReprint(placed: Placed[], s: Pick<PrintSettings, "dfcBacks">): boolean {
  return placed.length > 0 && placed.every((pl) => isPlacedReprint(pl, s));
}

/** Toggle a single placed slot on a full-project sheet when picking cards to reprint visually. */
export function togglePlacedReprint(
  card: PrintCard,
  pl: Pick<Placed, "copy" | "face" | "sleeveCopy">,
  s: Pick<PrintSettings, "dfcBacks">,
): PrintCard {
  const n = card.reprint ?? 0;
  const cap = Math.min(MAX_COPIES, Math.max(card.count, 1));
  if (card.backName && (s.dfcBacks === "both" || s.dfcBacks === "beside")) {
    const slotPart: ReprintPart = s.dfcBacks === "both" ? (pl.sleeveCopy ? "front" : "two_sided") : pl.face === "back" ? "back" : "front";
    const otherPart: ReprintPart = s.dfcBacks === "both" ? (slotPart === "front" ? "two_sided" : "front") : slotPart === "front" ? "back" : "front";
    const curPart = effectiveReprintPart(card, s.dfcBacks);
    if (n < 1) return setCardReprint(card, 1, slotPart);
    if (curPart === slotPart) {
      if (pl.copy < n) return n <= 1 ? setCardReprint(card, null) : setCardReprint(card, n - 1, slotPart);
      return setCardReprint(card, Math.min(cap, n + 1), slotPart);
    }
    if (curPart === otherPart) {
      return setCardReprint(card, Math.max(n, Math.min(cap, pl.copy + 1)), undefined);
    }
    // Both parts currently marked: unchecking a 1-copy slot narrows to the other part; multi-copy steps down.
    if (pl.copy < n) {
      if (n <= 1) return setCardReprint(card, 1, otherPart);
      return setCardReprint(card, n - 1, undefined);
    }
    return setCardReprint(card, Math.min(cap, n + 1), undefined);
  }
  if (pl.copy < n) {
    return n <= 1 ? setCardReprint(card, null) : setCardReprint(card, n - 1);
  }
  return setCardReprint(card, Math.min(cap, n + 1));
}

/** Mark every slot on a single full-project sheet for reprint (respecting sleeve/two-sided or split faces on that sheet). */
export function markSheetReprint(
  cards: PrintCard[],
  sheetPlaced: Placed[],
  s: Pick<PrintSettings, "dfcBacks">,
): PrintCard[] {
  if (!sheetPlaced.length) return cards;
  const byId = new Map<string, Placed[]>();
  for (const pl of sheetPlaced) {
    const list = byId.get(pl.card.id);
    if (list) list.push(pl);
    else byId.set(pl.card.id, [pl]);
  }
  return cards.map((card) => {
    const slots = byId.get(card.id);
    if (!slots?.length) return card;
    const cap = Math.min(MAX_COPIES, Math.max(card.count, 1));
    if (card.backName && (s.dfcBacks === "both" || s.dfcBacks === "beside")) {
      const hasFirst = s.dfcBacks === "both" ? slots.some((pl) => !!pl.sleeveCopy) : slots.some((pl) => pl.face === "front");
      const hasSecond = s.dfcBacks === "both" ? slots.some((pl) => !pl.sleeveCopy) : slots.some((pl) => pl.face === "back");
      const firstCopies = new Set(slots.filter((pl) => (s.dfcBacks === "both" ? !!pl.sleeveCopy : pl.face === "front")).map((pl) => pl.copy)).size;
      const secondCopies = new Set(slots.filter((pl) => (s.dfcBacks === "both" ? !pl.sleeveCopy : pl.face === "back")).map((pl) => pl.copy)).size;
      const sheetCopies = Math.min(cap, Math.max(1, firstCopies, secondCopies));
      const sheetPart: ReprintPart | undefined =
        hasFirst && hasSecond ? undefined : hasFirst ? "front" : s.dfcBacks === "both" ? "two_sided" : "back";
      const curN = card.reprint ?? 0;
      if (curN < 1) return setCardReprint(card, sheetCopies, sheetPart);
      const curPart = effectiveReprintPart(card, s.dfcBacks);
      const mergedPart = curPart === sheetPart ? curPart : undefined;
      return setCardReprint(card, Math.min(cap, Math.max(curN, sheetCopies)), mergedPart);
    }
    const copiesOnSheet = Math.min(cap, Math.max(1, new Set(slots.map((pl) => pl.copy)).size));
    return setCardReprint(card, Math.min(cap, Math.max(card.reprint ?? 0, copiesOnSheet)));
  });
}

function stripReprint(card: PrintCard, count: number): PrintCard {
  const next: PrintCard = { ...card, count };
  delete next.reprint;
  delete next.reprintPart;
  return next;
}

/**
 * Build a derived `PrintProject` containing only the cards marked for reprint, packed cleanly onto
 * fresh sheet(s) with the exact same artwork, backs, bleed, sorting, skip slots and cutter settings.
 * `sources` maps each derived card id back to its original card id in `project`.
 */
export function buildReprint(project: PrintProject): { project: PrintProject; sources: Map<string, ReprintSource> } {
  const s = project.settings;
  const used = new Set(project.cards.map((c) => c.id));
  const uniqueId = (base: string) => {
    let id = `${base}_s`;
    while (used.has(id)) id += "_";
    used.add(id);
    return id;
  };
  const cards: PrintCard[] = [];
  const sources = new Map<string, ReprintSource>();

  for (const c of project.cards) {
    const n = c.reprint ?? 0;
    if (n < 1) continue;
    const count = Math.min(MAX_COPIES, Math.max(1, Math.round(n)));
    if (!c.backName || s.dfcBacks === "behind") {
      const derived = stripReprint(c, count);
      cards.push(derived);
      sources.set(derived.id, { cardId: c.id });
      continue;
    }
    const part = effectiveReprintPart(c, s.dfcBacks);
    if (s.dfcBacks === "both") {
      // Normalized to `dfcBacks: "behind"` below: sleeve copies become regular-backed cards
      // (no `backName`/`back`), and two-sided copies stay DFCs (back face printed behind front).
      if (part === "front") {
        const sleeve = stripReprint(c, count);
        delete sleeve.backName;
        delete sleeve.back;
        cards.push(sleeve);
        sources.set(sleeve.id, { cardId: c.id });
      } else if (part === "two_sided") {
        const twoSided = stripReprint(c, count);
        cards.push(twoSided);
        sources.set(twoSided.id, { cardId: c.id });
      } else {
        const sleeve = stripReprint(c, count);
        sleeve.id = uniqueId(c.id);
        delete sleeve.backName;
        delete sleeve.back;
        cards.push(sleeve);
        sources.set(sleeve.id, { cardId: c.id });

        const twoSided = stripReprint(c, count);
        cards.push(twoSided);
        sources.set(twoSided.id, { cardId: c.id });
      }
      continue;
    }
    // `dfcBacks === "beside"`
    if (part === "front") {
      const frontOnly = stripReprint(c, count);
      frontOnly.name = frontFaceName(c);
      delete frontOnly.backName;
      delete frontOnly.back;
      cards.push(frontOnly);
      sources.set(frontOnly.id, { cardId: c.id });
    } else if (part === "back") {
      const backOnly = stripReprint(c, count);
      backOnly.name = c.backName;
      backOnly.front = c.back ?? null;
      delete backOnly.backName;
      delete backOnly.back;
      cards.push(backOnly);
      sources.set(backOnly.id, { cardId: c.id, frontIsBack: true });
    } else {
      const bothFaces = stripReprint(c, count);
      cards.push(bothFaces);
      sources.set(bothFaces.id, { cardId: c.id });
    }
  }

  const settings: PrintSettings = s.dfcBacks === "both" ? { ...s, dfcBacks: "behind" } : { ...s };
  return {
    project: {
      v: 1,
      name: `${project.name} (reprint)`,
      cards,
      back: project.back,
      settings,
    },
    sources,
  };
}

/** Convenience wrapper returning the derived reprint `PrintProject`. */
export function reprintProject(project: PrintProject): PrintProject {
  return buildReprint(project).project;
}
