// Different pictures on one card's copies (Bryan, 1 Jan 2027: "the ability to have multiple
// different arts for a card in a print. They don't all need to have the same art"). Each picture
// is a line of its own in the project, as it always was; here the card's copies are shared out
// among its lines, and lines made and taken out to match.
import { setCardCount, setCardReprints } from "./reprint";
import { imageKey } from "./sheet";
import { MAX_CARDS, MAX_COPIES, type ImageRef, type PrintCard, type PrintProject } from "./types";

/** One picture of a card and how many of its copies have it. `id` is its line's, or a new line's. */
export interface MixRow {
  id: string;
  front: ImageRef | null;
  count: number;
}

export const mixTotal = (rows: readonly MixRow[]) => rows.reduce((n, r) => n + r.count, 0);

const sameBack = (a: PrintCard, b: PrintCard) => (a.back && b.back ? imageKey(a.back) === imageKey(b.back) : !a.back && !b.back);

/**
 * The lines whose copies are shared out together: the card's own, and every other line of the same
 * card. A line with another back of its own, another bleed, or from another project (a reprint) is
 * a different print, so it's left alone. A double-faced card's back face may differ: each art has its own.
 */
export const mixLines = (cards: readonly PrintCard[], card: PrintCard): PrintCard[] =>
  cards.filter(
    (c) =>
      c.id === card.id ||
      (c.name === card.name &&
        !!c.token === !!card.token &&
        (c.backName ?? null) === (card.backName ?? null) &&
        (!!card.backName || sameBack(c, card)) &&
        (c.bleed ?? null) === (card.bleed ?? null) &&
        (c.from ?? null) === (card.from ?? null)),
  );

/** The row with the fewest copies that can take one more (the first of equals), or the most that can give one (the last). */
function pick(rows: readonly MixRow[], want: "fewest" | "most", not?: string): MixRow | undefined {
  let best: MixRow | undefined;
  for (const r of rows) {
    if (r.id === not || (want === "fewest" ? r.count >= MAX_COPIES : r.count <= 1)) continue;
    if (!best || (want === "fewest" ? r.count < best.count : r.count >= best.count)) best = r;
  }
  return best;
}

/** `rows` holding `total` copies: added to the fewest, or taken from the most. Each keeps at least one. */
export function mixWithTotal(rows: readonly MixRow[], total: number): MixRow[] {
  const out = rows.map((r) => ({ ...r }));
  for (let n = mixTotal(out); n !== total; n += n < total ? 1 : -1) {
    const r = pick(out, n < total ? "fewest" : "most");
    if (!r) break;
    r.count += n < total ? 1 : -1;
  }
  return out;
}

/**
 * Another picture, with an even share of the copies, taken from the pictures that have the most:
 * 12 copies go 6 and 6, then 4, 4 and 4. With fewer copies than pictures it adds a copy.
 */
export function mixAdd(rows: readonly MixRow[], add: { id: string; front: ImageRef | null }, total: number): MixRow[] {
  const share = Math.min(MAX_COPIES, Math.max(1, Math.floor(total / (rows.length + 1))));
  const rest = mixWithTotal(rows, Math.max(rows.length, total - share));
  return mixWithTotal([...rest, { ...add, count: share }], Math.max(total, rows.length + 1));
}

/** One picture fewer: the others take its copies. The last one stays. */
export function mixRemove(rows: readonly MixRow[], id: string, total: number): MixRow[] {
  const rest = rows.filter((r) => r.id !== id);
  return rest.length ? mixWithTotal(rest, Math.max(total, rest.length)) : [...rows];
}

/** One copy more or fewer of a picture, the others making up the difference. Unchanged when none can. */
export function mixStep(rows: readonly MixRow[], id: string, by: 1 | -1): MixRow[] {
  const mine = rows.find((r) => r.id === id);
  const other = pick(rows, by > 0 ? "most" : "fewest", id);
  if (!mine || !other || mine.count + by < 1 || mine.count + by > MAX_COPIES) return [...rows];
  return rows.map((r) => (r.id === id ? { ...r, count: r.count + by } : r.id === other.id ? { ...r, count: r.count - by } : r));
}

/** A picture kept or chosen here is the person's choice: the holo stamp pass leaves it alone. What's since been learned of it stays. */
function chosen(front: ImageRef, now: ImageRef | null): ImageRef {
  const ref = now && imageKey(now) === imageKey(front) ? now : front;
  if (ref.src === "upload" || ref.src === "custom") return ref;
  if (ref.src !== "mpc") return { ...ref, picked: true };
  const { auto: _, ...rest } = ref;
  return { ...rest, picked: true };
}

/**
 * The project with a card's copies as `rows` have them, `before` being the rows they were made
 * from: those lines get their counts and pictures, one whose picture was taken out goes, and each
 * new picture gets a line after the card's own, like it in everything else. Copies and lines added
 * to the project meanwhile stay. A card whose lines are together keeps its place on the sheets, so
 * no other card moves while its total is the same.
 */
export function applyMix(project: PrintProject, cardId: string, before: readonly MixRow[], rows: readonly MixRow[]): PrintProject {
  const was = new Map(before.map((r) => [r.id, r]));
  const wanted = new Map(rows.map((r) => [r.id, r]));
  const own = project.cards.find((c) => c.id === cardId) ?? project.cards.find((c) => was.has(c.id));
  if (!own || !rows.length) return project;
  const added = rows.filter((r) => !was.has(r.id)).map((r): PrintCard => ({ ...setCardReprints({ ...own, count: r.count }, []), id: r.id, front: r.front && chosen(r.front, null) }));
  const cards = project.cards.flatMap((c) => {
    const from = was.get(c.id);
    const row = wanted.get(c.id);
    const count = from ? c.count + (row?.count ?? 0) - from.count : c.count;
    const line = count === c.count ? c : setCardCount(c, count, project.settings.dfcBacks);
    const kept = !from ? [c] : row ? [{ ...line, front: row.front ? chosen(row.front, c.front) : c.front }] : count > 0 ? [line] : [];
    return c.id === own.id ? [...kept, ...added] : kept;
  });
  return cards.length > MAX_CARDS ? project : { ...project, cards };
}
