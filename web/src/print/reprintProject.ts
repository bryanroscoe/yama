// Cards marked to reprint in one or more projects, put together in another (a reprint project),
// so a few failures from each fill one sheet.
import { addReprintCards, sheetFill, type PrintProject, type ReprintLine } from "@yama/core/print";
import { ApiError } from "../api";
import type { ProjectRow } from "./api";

/** A new reprint project's name, after the ones there are: "Reprint 03" after "Reprint 02 · fuzzy cards". */
export function nextReprintName(names: string[]): string {
  const used = names.map((n) => /^reprint\s+(\d{1,4})\b/i.exec(n.trim())).map((m) => (m ? Number(m[1]) : 0));
  return `Reprint ${String(Math.max(0, ...used) + 1).padStart(2, "0")}`;
}

/** An empty reprint project laid out like `like`, in the order its cards are added and with every slot used. */
export const emptyReprintProject = (name: string, like: PrintProject): PrintProject => ({
  v: 1,
  name,
  cards: [],
  back: like.back,
  settings: { ...like.settings, sort: "added", skip: [] },
  forReprints: true,
});

/** Projects cards may be added to: in progress and never printed (a printed one's sheets are on paper). Reprint projects first. */
export function reprintTargets(rows: ProjectRow[], sources: ReadonlySet<string>): ProjectRow[] {
  const open = rows.filter((r) => r.status !== "done" && !r.printed && !sources.has(r.id));
  return [...open.filter((r) => r.for_reprints), ...open.filter((r) => !r.for_reprints)];
}

/**
 * Which of `lines` fill the sheet `target` is on, in order: each goes in if no new sheet is
 * needed for it, or when that sheet is full, if it fits on the next. A line longer than a
 * sheet goes alone.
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
  const some = here.length ? here : pick(before.sheets + 1);
  return some.length ? some : lines.filter((l) => !l.noBack).slice(0, 1);
}

/** "6 of 8 spots filled", with the sheet named past the first. */
export function fillWords(p: PrintProject): string {
  const f = sheetFill(p);
  const spots = `${f.last} of ${f.holds} spots filled`;
  return f.sheets > 1 ? `${f.sheets} sheets, the last with ${spots}` : spots;
}

export const isGone = (e: unknown) => e instanceof ApiError && e.status === 404;
