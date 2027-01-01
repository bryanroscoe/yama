// Selective reprinting: mark exact damaged or mis-cut card slots in a project and pack just those
// copies onto fresh sheet(s) with the exact same artwork, backs and layout — leaving the project's
// full list and printed sheet positions untouched.
import { grid, paginate, type Placed } from "./layout";
import { imageKey } from "./sheet";
import { cleanReprintKeys, MAX_COPIES, MAX_TITLE, parseReprintKey, type PrintCard, type PrintProject, type PrintSettings, type ReprintPart } from "./types";

/** Where a derived reprint card came from in the original project (for picking art from reprint preview). */
export interface ReprintSource {
  cardId: string;
}

type DfcBacks = PrintSettings["dfcBacks"];

/** Whether each double-faced copy prints as two cards, so a reprint can be of either one. */
export const twoCardsPerDfc = (dfcBacks: DfcBacks): boolean => dfcBacks !== "behind";

/** The part name of the second of a double-faced copy's two cards (the first is always `front`). */
const secondPartOf = (dfcBacks: DfcBacks): ReprintPart => (dfcBacks === "beside" ? "back" : "two_sided");

/** What a double-faced copy's two printed cards are called. */
export function reprintPartWords(dfcBacks: DfcBacks): { first: string; second: string } {
  if (dfcBacks === "pair") return { first: "deck", second: "deck box" };
  return dfcBacks === "both" ? { first: "deck front", second: "two-sided" } : { first: "front", second: "back" };
}

/** The canonical slot key for one placed card on a full-project sheet. */
export function placedReprintKey(
  pl: Pick<Placed, "card" | "copy" | "face" | "sleeveCopy" | "boxCopy">,
  s: Pick<PrintSettings, "dfcBacks">,
): string {
  if (!pl.card.backName) return String(pl.copy);
  if (s.dfcBacks === "both") return `${pl.copy}:${pl.sleeveCopy ? "front" : "two_sided"}`;
  if (s.dfcBacks === "pair") return `${pl.copy}:${pl.boxCopy ? "two_sided" : "front"}`;
  if (s.dfcBacks === "beside") return `${pl.copy}:${pl.face === "back" ? "back" : "front"}`;
  return `${pl.copy}:two_sided`;
}

/**
 * Normalize a card line's stored `reprints` slot keys for the current `dfcBacks` mode.
 * Handles mode switches cleanly without dropping checked cards or duplicating slots.
 */
export function normalizedReprintKeys(
  card: Pick<PrintCard, "backName" | "reprints"> & { count?: number },
  dfcBacks: PrintSettings["dfcBacks"],
): string[] {
  const raw = card.reprints;
  if (!raw?.length) return [];
  const cap = card.count != null ? Math.min(MAX_COPIES, Math.max(1, card.count)) : MAX_COPIES;
  const out: string[] = [];
  for (const item of raw) {
    const parsed = parseReprintKey(item);
    if (!parsed || parsed.copy >= cap) continue;
    if (!card.backName) {
      out.push(String(parsed.copy));
      continue;
    }
    if (dfcBacks === "behind") {
      out.push(`${parsed.copy}:two_sided`);
    } else if (dfcBacks !== "beside") {
      // "both" and "pair"
      if (parsed.part === "front") out.push(`${parsed.copy}:front`);
      else if (parsed.part === "two_sided" || parsed.part === "back") out.push(`${parsed.copy}:two_sided`);
      else out.push(`${parsed.copy}:front`, `${parsed.copy}:two_sided`);
    } else {
      // "beside"
      if (parsed.part === "front") out.push(`${parsed.copy}:front`);
      else if (parsed.part === "back") out.push(`${parsed.copy}:back`);
      else out.push(`${parsed.copy}:front`, `${parsed.copy}:back`);
    }
  }
  return cleanReprintKeys(out, !!card.backName, cap);
}

/** Summary of one card line's reprint marks for the Cards panel and ExportDialog checklist. */
export interface CardReprintState {
  checked: boolean;
  /** Actual printed sheet slots this line will occupy on the reprint sheets. */
  slots: number;
  /** Number of logical copies marked (unique copy indices; equals `slots` only when each copy is one card). */
  copies: number;
  /** Sleeve / front-face count (or total copies for single-faced / `"behind"`). */
  firstCount: number;
  /** Two-sided / deck-box / back-face count when a double-faced copy is two cards. */
  secondCount: number;
  /** For DFCs printed as two cards: `"both"`, a single part, `"mixed"` (asymmetric slots), or null. */
  part: ReprintPart | "both" | "mixed" | null;
}

export function cardReprintState(
  card: Pick<PrintCard, "backName" | "reprints"> & { count?: number },
  dfcBacks: PrintSettings["dfcBacks"],
): CardReprintState {
  const keys = normalizedReprintKeys(card, dfcBacks);
  if (!keys.length) return { checked: false, slots: 0, copies: 0, firstCount: 0, secondCount: 0, part: null };
  if (!card.backName || dfcBacks === "behind") {
    return { checked: true, slots: keys.length, copies: keys.length, firstCount: keys.length, secondCount: 0, part: null };
  }
  const secondPart = secondPartOf(dfcBacks);
  const firstCopies: number[] = [];
  const secondCopies: number[] = [];
  const allCopies = new Set<number>();
  for (const k of keys) {
    const parsed = parseReprintKey(k)!;
    allCopies.add(parsed.copy);
    if (parsed.part === "front") firstCopies.push(parsed.copy);
    else if (parsed.part === secondPart) secondCopies.push(parsed.copy);
  }
  let part: CardReprintState["part"];
  if (firstCopies.length > 0 && secondCopies.length === 0) part = "front";
  else if (secondCopies.length > 0 && firstCopies.length === 0) part = secondPart;
  else if (firstCopies.length === secondCopies.length && firstCopies.every((c, i) => c === secondCopies[i])) part = "both";
  else part = "mixed";
  return {
    checked: true,
    slots: keys.length,
    copies: allCopies.size,
    firstCount: firstCopies.length,
    secondCount: secondCopies.length,
    part,
  };
}

/** How many printed sheet slots a card line's reprint marks fill under `dfcBacks`. */
export function reprintLineSlots(
  card: Pick<PrintCard, "backName" | "reprints"> & { count?: number },
  dfcBacks: PrintSettings["dfcBacks"],
): number {
  return normalizedReprintKeys(card, dfcBacks).length;
}

/** Summary counts of everything currently marked for reprint in `project`. */
export function reprintCounts(project: Pick<PrintProject, "cards" | "settings">): { lines: number; copies: number; slots: number } {
  let lines = 0;
  let copies = 0;
  let slots = 0;
  for (const c of project.cards) {
    const st = cardReprintState(c, project.settings.dfcBacks);
    if (!st.checked) continue;
    lines++;
    copies += st.copies;
    slots += st.slots;
  }
  return { lines, copies, slots };
}

/** Return a copy of `card` with its `reprints` array replaced (omitted when empty). */
export function setCardReprints(card: PrintCard, keys: readonly string[] | null | undefined): PrintCard {
  const next: PrintCard = { ...card };
  delete next.reprints;
  delete next.besideFace;
  const cleaned = cleanReprintKeys(keys ?? [], !!next.backName, next.count);
  if (cleaned.length) next.reprints = cleaned;
  return next;
}

/**
 * Change a card line's project copy count while reconciling any reprint slot marks that would
 * otherwise point past the remaining copies (remapping them onto unmarked in-range slots so
 * visual selection and whole-sheet marking stay exact).
 */
export function setCardCount(card: PrintCard, nextCount: number, dfcBacks: PrintSettings["dfcBacks"]): PrintCard {
  const clamped = Math.min(MAX_COPIES, Math.max(1, Math.floor(nextCount)));
  if (clamped >= card.count || !card.reprints?.length) return { ...card, count: clamped };
  const keys = normalizedReprintKeys(card, dfcBacks);
  const kept = new Set<string>();
  const overflow: { copy: number; part?: ReprintPart }[] = [];
  for (const k of keys) {
    const p = parseReprintKey(k);
    if (!p) continue;
    if (p.copy < clamped) kept.add(k);
    else overflow.push(p);
  }
  for (const item of overflow) {
    for (let copy = 0; copy < clamped; copy++) {
      const candidate = item.part ? `${copy}:${item.part}` : String(copy);
      if (!kept.has(candidate)) {
        kept.add(candidate);
        break;
      }
    }
  }
  return setCardReprints({ ...card, count: clamped }, [...kept]);
}

/** Toggle a card line checked/unchecked from a list checkbox. */
export function toggleCardReprint(card: PrintCard, checked: boolean, dfcBacks: PrintSettings["dfcBacks"]): PrintCard {
  if (!checked) return setCardReprints(card, []);
  if (!card.backName) return setCardReprints(card, ["0"]);
  if (twoCardsPerDfc(dfcBacks)) return setCardReprints(card, ["0:front", `0:${secondPartOf(dfcBacks)}`]);
  return setCardReprints(card, ["0:two_sided"]);
}

/** Change which DFC part(s) are marked on a checked card line (both, the first card or the second). */
export function setCardReprintPart(
  card: PrintCard,
  wanted: ReprintPart | "both",
  dfcBacks: PrintSettings["dfcBacks"],
): PrintCard {
  if (!card.backName || !twoCardsPerDfc(dfcBacks)) return card;
  const secondPart = secondPartOf(dfcBacks);
  const current = normalizedReprintKeys(card, dfcBacks);
  const copySet = new Set<number>();
  for (const k of current) {
    const parsed = parseReprintKey(k);
    if (parsed) copySet.add(parsed.copy);
  }
  const copies = copySet.size ? [...copySet].sort((a, b) => a - b) : [0];
  const next: string[] = [];
  for (const copy of copies) {
    if (wanted === "both") next.push(`${copy}:front`, `${copy}:${secondPart}`);
    else next.push(`${copy}:${wanted}`);
  }
  return setCardReprints(card, next);
}

/** Increment (+1) or decrement (-1) the reprint copy count on a checked card line. */
export function stepCardReprint(card: PrintCard, delta: 1 | -1, dfcBacks: PrintSettings["dfcBacks"]): PrintCard {
  const st = cardReprintState(card, dfcBacks);
  if (!st.checked || st.part === "mixed") return card;
  const keys = normalizedReprintKeys(card, dfcBacks);
  const copySet = new Set<number>();
  for (const k of keys) {
    const parsed = parseReprintKey(k);
    if (parsed) copySet.add(parsed.copy);
  }
  const copies = [...copySet].sort((a, b) => a - b);
  if (delta < 0) {
    if (copies.length <= 1) return card;
    const drop = copies[copies.length - 1]!;
    return setCardReprints(
      card,
      keys.filter((k) => parseReprintKey(k)?.copy !== drop),
    );
  }
  let addCopy = -1;
  const maxCopy = Math.min(MAX_COPIES, Math.max(1, card.count));
  for (let i = 0; i < maxCopy; i++) {
    if (!copySet.has(i)) {
      addCopy = i;
      break;
    }
  }
  if (addCopy < 0) return card;
  const added: string[] = [];
  if (!card.backName) {
    added.push(String(addCopy));
  } else if (dfcBacks === "behind") {
    added.push(`${addCopy}:two_sided`);
  } else {
    const secondPart = secondPartOf(dfcBacks);
    if (st.part === "front") added.push(`${addCopy}:front`);
    else if (st.part === secondPart) added.push(`${addCopy}:${secondPart}`);
    else added.push(`${addCopy}:front`, `${addCopy}:${secondPart}`);
  }
  return setCardReprints(card, [...keys, ...added]);
}

/** Remove reprint marks from every card line in `cards`. */
export function clearReprints(cards: PrintCard[]): PrintCard[] {
  return cards.map((c) => (c.reprints?.length ? setCardReprints(c, []) : c));
}

/** Whether a specific placed slot on the full project's sheets is currently marked for reprint. */
export function isPlacedReprint(
  pl: Pick<Placed, "card" | "copy" | "face" | "sleeveCopy" | "boxCopy">,
  s: Pick<PrintSettings, "dfcBacks">,
): boolean {
  const keys = normalizedReprintKeys(pl.card, s.dfcBacks);
  return keys.includes(placedReprintKey(pl, s));
}

/** Whether every placed slot on a sheet is already marked for reprint. */
export function isSheetMarkedReprint(placed: Placed[], s: Pick<PrintSettings, "dfcBacks">): boolean {
  return placed.length > 0 && placed.every((pl) => isPlacedReprint(pl, s));
}

/** Toggle a single placed slot on a full-project sheet when picking cards to reprint visually. */
export function togglePlacedReprint(
  card: PrintCard,
  pl: Pick<Placed, "copy" | "face" | "sleeveCopy" | "boxCopy">,
  s: Pick<PrintSettings, "dfcBacks">,
): PrintCard {
  const keys = new Set(normalizedReprintKeys(card, s.dfcBacks));
  const key = placedReprintKey({ ...pl, card }, s);
  if (keys.has(key)) keys.delete(key);
  else keys.add(key);
  return setCardReprints(card, [...keys]);
}

/** Mark every slot on a single full-project sheet for reprint (unioning exact copy indices and DFC parts). */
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
    const keys = new Set(normalizedReprintKeys(card, s.dfcBacks));
    for (const pl of slots) keys.add(placedReprintKey(pl, s));
    return setCardReprints(card, [...keys]);
  });
}

function stripReprint(card: PrintCard, count: number): PrintCard {
  const next: PrintCard = { ...card, count };
  delete next.reprints;
  delete next.besideFace;
  return next;
}

/**
 * Build a derived `PrintProject` containing only the slots marked for reprint, packed cleanly onto
 * fresh sheet(s) with the exact same artwork, backs, bleed, sorting, skip slots and cutter settings.
 * Double-faced cards share those sheets even when the project keeps them on their own, so a few
 * reprints never cost an extra sheet.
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
    const st = cardReprintState(c, s.dfcBacks);
    if (!st.checked) continue;
    if (!c.backName || s.dfcBacks === "behind") {
      const derived = stripReprint(c, Math.min(MAX_COPIES, st.slots));
      cards.push(derived);
      sources.set(derived.id, { cardId: c.id });
      continue;
    }
    if (s.dfcBacks === "pair") {
      // Normalized to `dfcBacks: "behind"` below: the deck's and the deck box's copies are the same
      // two-sided card, so they reprint as one line of that many (two past a line's most copies).
      for (let left = st.slots, id = c.id; left > 0; left -= MAX_COPIES, id = uniqueId(c.id)) {
        const twoSided = { ...stripReprint(c, Math.min(MAX_COPIES, left)), id };
        cards.push(twoSided);
        sources.set(twoSided.id, { cardId: c.id });
      }
      continue;
    }
    if (s.dfcBacks === "both") {
      // Normalized to `dfcBacks: "behind"` below: sleeve copies become regular-backed cards
      // (no `backName`/`back`), and two-sided copies stay DFCs (back face printed behind front).
      if (st.firstCount > 0) {
        const sleeve = stripReprint(c, Math.min(MAX_COPIES, st.firstCount));
        if (st.secondCount > 0) sleeve.id = uniqueId(c.id);
        delete sleeve.backName;
        delete sleeve.back;
        cards.push(sleeve);
        sources.set(sleeve.id, { cardId: c.id });
      }
      if (st.secondCount > 0) {
        const twoSided = stripReprint(c, Math.min(MAX_COPIES, st.secondCount));
        cards.push(twoSided);
        sources.set(twoSided.id, { cardId: c.id });
      }
      continue;
    }
    // `dfcBacks === "beside"`: group matching copy indices that have both faces marked first so
    // full-copy reprints stay paired for MPC orders, and emit any unmatched single-face slots with
    // `besideFace` so `pairSplitBacks`, `missingFaces`, ZIP and text lists stay exact.
    const keys = normalizedReprintKeys(c, "beside");
    const frontSet = new Set<number>();
    const backSet = new Set<number>();
    for (const k of keys) {
      const p = parseReprintKey(k);
      if (!p) continue;
      if (p.part === "front") frontSet.add(p.copy);
      else if (p.part === "back") backSet.add(p.copy);
    }
    let bothCount = 0;
    let frontOnlyCount = 0;
    let backOnlyCount = 0;
    for (const copy of frontSet) {
      if (backSet.has(copy)) bothCount++;
      else frontOnlyCount++;
    }
    for (const copy of backSet) {
      if (!frontSet.has(copy)) backOnlyCount++;
    }
    let emitted = false;
    const emitBeside = (count: number, besideFace?: "front" | "back") => {
      if (count <= 0) return;
      const entry = stripReprint(c, Math.min(MAX_COPIES, count));
      if (emitted) entry.id = uniqueId(c.id);
      if (besideFace) entry.besideFace = besideFace;
      cards.push(entry);
      sources.set(entry.id, { cardId: c.id });
      emitted = true;
    };
    emitBeside(bothCount);
    emitBeside(frontOnlyCount, "front");
    emitBeside(backOnlyCount, "back");
  }

  const settings: PrintSettings = { ...s, dfcBacks: s.dfcBacks === "beside" ? "beside" : "behind", dfcOwnSheet: false };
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

/** One marked line of a project, as the cards that go into a reprint project. */
export interface ReprintLine {
  /** The line it was marked on, and the exact marks taken from it (for `takeReprints`). */
  cardId: string;
  keys: string[];
  name: string;
  front: PrintCard["front"];
  /** Cards it prints. */
  slots: number;
  /** A double-faced card's back has no picture, so it can't be reprinted two-sided yet. */
  noBack: boolean;
  cards: PrintCard[];
}

/**
 * A project's marked cards, ready for another project (Bryan, 1 Jan 2027: "add the reprinting
 * cards to a new reprint project ... so I can combine them up to 8 cards"). Each is the physical
 * card: its own back picture goes with it, and a double-faced card becomes a card with that back,
 * so it prints once per mark whatever the other project does with double-faced cards.
 */
export function reprintLines(project: PrintProject): ReprintLine[] {
  const { project: derived, sources } = buildReprint(project);
  const beside = derived.settings.dfcBacks === "beside";
  const plain = (c: PrintCard, back: PrintCard["back"]): PrintCard => {
    const { backName: _name, back: _back, besideFace: _face, ...rest } = c;
    return { ...rest, ...(back ? { back } : {}), from: (c.from ?? project.name).slice(0, MAX_TITLE) };
  };
  const byLine = new Map<string, PrintCard[]>();
  const noBack = new Set<string>();
  for (const c of derived.cards) {
    const cards: PrintCard[] = [];
    if (c.backName && !beside && !c.back) noBack.add(sources.get(c.id)!.cardId);
    if (!c.backName) cards.push(plain(c, c.back ?? project.back));
    else if (!beside) cards.push(plain(c, c.back));
    else {
      if (c.besideFace !== "back") cards.push(plain(c, project.back));
      if (c.besideFace !== "front") cards.push({ ...plain(c, project.back), id: `${c.id}_b`, name: c.backName, front: c.back ?? null });
    }
    const id = sources.get(c.id)!.cardId;
    byLine.set(id, [...(byLine.get(id) ?? []), ...cards]);
  }
  return project.cards.flatMap((c) => {
    const cards = byLine.get(c.id);
    if (!cards) return [];
    return [
      {
        cardId: c.id,
        keys: normalizedReprintKeys(c, project.settings.dfcBacks),
        name: c.name,
        front: c.front,
        slots: cards.reduce((n, x) => n + x.count, 0),
        noBack: noBack.has(c.id),
        cards,
      },
    ];
  });
}

/** `project` with these cards at its end. One whose back is the project's card back follows it. */
export function addReprintCards(project: PrintProject, cards: PrintCard[]): PrintProject {
  const same = project.back ? imageKey(project.back) : null;
  return {
    ...project,
    cards: [
      ...project.cards,
      ...cards.map((c) => {
        if (!c.back || imageKey(c.back) !== same) return c;
        const { back: _, ...rest } = c;
        return rest;
      }),
    ],
  };
}

/** `project` without the marks that went into a reprint project; marks made since stay. */
export function takeReprints(project: PrintProject, taken: Pick<ReprintLine, "cardId" | "keys">[]): PrintProject {
  const by = new Map(taken.map((t) => [t.cardId, new Set(t.keys)]));
  let changed = false;
  const cards = project.cards.map((c) => {
    const keys = by.get(c.id);
    if (!keys || !c.reprints?.length) return c;
    const now = normalizedReprintKeys(c, project.settings.dfcBacks);
    const left = now.filter((k) => !keys.has(k));
    if (left.length === now.length) return c;
    changed = true;
    return setCardReprints(c, left);
  });
  return changed ? { ...project, cards } : project;
}

/** How full a project's sheets are: the sheets, the cards on the last one and the cards one holds. */
export function sheetFill(project: Pick<PrintProject, "cards" | "settings">): { sheets: number; last: number; holds: number } {
  const g = grid(project.settings);
  const skipped = new Set(project.settings.skip.filter((i) => i >= 0 && i < g.perPage)).size;
  const pages = paginate(project.cards, project.settings, g);
  return { sheets: pages.length, last: pages[pages.length - 1]?.length ?? 0, holds: Math.max(0, g.perPage - skipped) };
}
