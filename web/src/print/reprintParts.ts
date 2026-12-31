// Which of a double-faced card's two printed cards to reprint, as the card list and the print dialog offer it.
import { reprintPartWords, type PrintSettings, type ReprintPart } from "@yama/core/print";

type Option = { value: ReprintPart | "both"; label: string; title: string };

const TITLES: Record<Exclude<PrintSettings["dfcBacks"], "behind">, [both: string, first: string, second: string]> = {
  pair: ["Reprint both two-sided cards", "Reprint only the deck's two-sided card", "Reprint only the deck box's two-sided card"],
  both: [
    "Reprint both the deck-front copy and the two-sided clear-sleeve copy",
    "Reprint only the regular-backed front copy for the sleeved deck",
    "Reprint only the two-sided copy for a clear sleeve",
  ],
  beside: ["Reprint both the front and back face cards", "Reprint only the front face card", "Reprint only the back face card"],
};

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The choices for `dfcBacks`; none when a double-faced card prints as one card. */
export function reprintPartOptions(dfcBacks: PrintSettings["dfcBacks"]): Option[] {
  if (dfcBacks === "behind") return [];
  const words = reprintPartWords(dfcBacks);
  const [both, first, second] = TITLES[dfcBacks];
  return [
    { value: "both", label: "Both", title: both },
    { value: "front", label: capital(words.first), title: first },
    { value: dfcBacks === "beside" ? "back" : "two_sided", label: capital(words.second), title: second },
  ];
}
