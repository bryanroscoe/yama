// Cards marked to reprint in one or more projects, put together in another (a reprint project),
// so a few failures from each fill one sheet. Saved in two steps that can each be sent again: the
// cards go into the reprint project under ids made once, then their marks come off where they
// were. A lost answer between the two never adds a card twice.
import { addReprintCards, MAX_CARDS, sheetFill, takeReprints, type PrintCard, type PrintProject, type ReprintLine } from "@yama/core/print";
import { ApiError } from "../api";
import { getProject, saveProject, type ProjectFull, type ProjectRow } from "./api";
import { projectOf } from "./useProject";

/** Saves tried against a project that keeps changing elsewhere. */
const TRIES = 3;
const conflict = (e: unknown) => e instanceof ApiError && e.status === 409;

/** A new reprint project's name, after the ones there are: "Reprint 03" after "Reprint 02 · fuzzy cards". */
export function nextReprintName(names: string[]): string {
  const used = names.map((n) => /^reprint\s+(\d{1,4})\b/i.exec(n.trim())).map((m) => (m ? Number(m[1]) : 0));
  return `Reprint ${String(Math.max(0, ...used) + 1).padStart(2, "0")}`;
}

/** An empty reprint project laid out like `like`, in the order its cards are added. */
export const emptyReprintProject = (name: string, like: PrintProject): PrintProject => ({
  v: 1,
  name,
  cards: [],
  back: like.back,
  settings: { ...like.settings, sort: "added" },
  forReprints: true,
});

/** Projects cards may be added to: in progress and never printed (a printed one's sheets are on paper). Reprint projects first. */
export function reprintTargets(rows: ProjectRow[], sources: ReadonlySet<string>): ProjectRow[] {
  const open = rows.filter((r) => r.status !== "done" && !r.printed && !sources.has(r.id));
  return [...open.filter((r) => r.for_reprints), ...open.filter((r) => !r.for_reprints)];
}

/**
 * Which of `lines` fill the sheet `target` is on, in order: each goes in if no new sheet is
 * needed for it, or when that sheet is full, if it fits on the next.
 */
export function fillSheet<T extends Pick<ReprintLine, "cards" | "noBack">>(target: PrintProject, lines: T[]): T[] {
  const before = sheetFill(target);
  const pick = (sheets: number) => {
    let p = target;
    return lines.filter((l) => {
      if (l.noBack) return false;
      const next = addReprintCards(p, l.cards);
      if (sheetFill(next).sheets > sheets) return false;
      p = next;
      return true;
    });
  };
  const here = before.sheets ? pick(before.sheets) : [];
  return here.length ? here : pick(before.sheets + 1);
}

/** "6 of 8 spots filled", with the sheet named past the first. */
export function fillWords(p: PrintProject): string {
  const f = sheetFill(p);
  const spots = `${f.last} of ${f.holds} spots filled`;
  return f.sheets > 1 ? `${f.sheets} sheets, the last with ${spots}` : spots;
}

/**
 * Puts `cards` in a project, once: ones there already (a try whose answer was lost) are left.
 * `fresh` makes the project.
 */
export async function putReprints(id: string, cards: PrintCard[], fresh?: PrintProject): Promise<ProjectFull> {
  for (let i = 1; ; i++) {
    const was = fresh && i === 1 ? null : await getProject(id);
    const p = was ? projectOf(was) : fresh!;
    const there = new Set(p.cards.map((c) => c.id));
    const add = cards.filter((c) => !there.has(c.id));
    if (was && !add.length) return was;
    if (p.cards.length + add.length > MAX_CARDS) throw new Error(`A project holds ${MAX_CARDS} lines: pick another one.`);
    try {
      return await saveProject(id, addReprintCards(p, add), was?.version ?? 0);
    } catch (e) {
      if (!conflict(e) || i >= TRIES) throw e;
    }
  }
}

/** Takes the marks off a saved project for the lines that went into a reprint project. */
export async function clearTaken(id: string, taken: ReprintLine[]): Promise<ProjectFull> {
  for (let i = 1; ; i++) {
    const was = await getProject(id);
    const p = projectOf(was);
    const next = takeReprints(p, taken);
    if (next === p) return was;
    try {
      return await saveProject(id, next, was.version);
    } catch (e) {
      if (!conflict(e) || i >= TRIES) throw e;
    }
  }
}
