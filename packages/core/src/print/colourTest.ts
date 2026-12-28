// The colour test sheet (Bryan, 27 Dec 2026, about foil card stock: "Should we have any sort of
// built-in preprocessing to brighten them up at all since it prints on gray"): one card printed
// with several colour settings, each named on its card, so the right one for a paper is picked by
// eye from a real print. A foil sheet's silver base shows through the ink and a home printer has
// no white ink, so how much lighter to print is that paper's own; nothing here is applied unasked.

import { frontCell, grid, helveticaWidth, paginate, trimOf } from "./layout";
import { pt, type PdfOp, type PdfPage } from "./pdf";
import { changesColour, type Colour } from "./resample";
import { sheetPages, type Prepared, type SheetAbout } from "./sheet";
import type { ImageRef, PrintCard, PrintProject, PrintSettings } from "./types";

export interface ColourTry {
  /** The letter printed on its card. */
  letter: string;
  colour: Colour;
}

const tried = (letter: string, brightness: number, saturation: number, gamma = 1): ColourTry => ({ letter, colour: { brightness, contrast: 0, saturation, gamma } });

/**
 * The settings on the sheet, A the picture as it is. Brightness and saturation do most of the work
 * on foil; H lifts only the dark parts. Each card prints its numbers too, so an old sheet still
 * reads right if these change.
 */
export const COLOUR_TRIES: readonly ColourTry[] = [
  tried("A", 0, 0),
  tried("B", 10, 0),
  tried("C", 20, 0),
  tried("D", 30, 0),
  tried("E", 10, 15),
  tried("F", 20, 15),
  tried("G", 20, 30),
  tried("H", 0, 15, 1.2),
];

const plus = (n: number) => `${n > 0 ? "+" : ""}${n}`;

/** A colour setting in words: "brightness +20, saturation +15", or "no change". */
export function colourWords(c: Colour): string {
  if (!changesColour(c)) return "no change";
  return [
    c.brightness !== 0 && `brightness ${plus(c.brightness)}`,
    c.contrast !== 0 && `contrast ${plus(c.contrast)}`,
    c.saturation !== 0 && `saturation ${plus(c.saturation)}`,
    c.gamma !== 1 && `gamma ${c.gamma}`,
  ]
    .filter(Boolean)
    .join(", ");
}

/** A project's settings with a colour setting in place of its own. */
export const withColour = (s: PrintSettings, c: Colour): PrintSettings => ({ ...s, brightness: c.brightness, contrast: c.contrast, saturation: c.saturation, gamma: c.gamma });

/** The sheet as a project: `card`'s front once for each setting, its own layout, fronts only. */
export function colourTestProject(settings: PrintSettings, card: Pick<PrintCard, "name" | "front" | "bleed">, stock = ""): PrintProject {
  return {
    v: 1,
    name: ["Colour test", stock.trim(), card.name].filter(Boolean).join(", "),
    // Its order is the letters', whatever order the project prints in.
    settings: { ...withColour(settings, COLOUR_TRIES[0]!.colour), sort: "added" },
    back: null,
    cards: COLOUR_TRIES.map((t) => ({ id: `colour-${t.letter}`, name: card.name, count: 1, front: card.front, back: null, bleed: card.bleed ?? null })),
  };
}

/** Points per mm of capital height in Helvetica. */
const CAP = 0.72;

/** The colour test's pages: `prepared` gives the picture made with each try's colour. */
export function colourTestPages(p: PrintProject, prepared: (letter: string) => Prepared | null, made?: string, about?: SheetAbout): PdfPage[] {
  const s = p.settings;
  const g = grid(s);
  // Each card's picture is the same one, so it's asked for by the card that holds it.
  const refs = new Map<ImageRef, string>();
  const cards = p.cards.map((c, i) => {
    const front = c.front && { ...c.front };
    if (front) refs.set(front, COLOUR_TRIES[i]!.letter);
    return { ...c, front };
  });
  const pages = sheetPages({ ...p, cards }, "fronts", (ref) => prepared(refs.get(ref) ?? ""), undefined, made, { about });
  return paginate(cards, s, g).map((placed, i) => {
    const page = pages[i]!;
    const labels = placed.flatMap((pl): PdfOp[] => {
      const t = COLOUR_TRIES[cards.indexOf(pl.card)];
      if (!t) return [];
      const trim = trimOf(frontCell(g, s, pl.slot), s);
      const text = `${t.letter}: ${colourWords(t.colour)}`;
      const size = Math.min(8, (8 * (trim.w - 8)) / helveticaWidth(text, 8));
      const w = helveticaWidth(text, size) + 3;
      const h = 4.6;
      // Along the card's foot, on a plain strip: bare foil on foil stock, so its black letters read on any card.
      const box = { x: trim.x + (trim.w - w) / 2, y: trim.y + trim.h - 2.4 - h, w, h };
      return [
        { op: "rect", x: pt(box.x), y: pt(g.pageH - box.y - box.h), w: pt(box.w), h: pt(box.h), color: [1, 1, 1] },
        { op: "text", x: pt(box.x + 1.5), y: pt(g.pageH - box.y - box.h / 2) - (size * CAP) / 2, size, text, color: [0, 0, 0] },
      ];
    });
    return { ...page, ops: [...page.ops, ...labels] };
  });
}
