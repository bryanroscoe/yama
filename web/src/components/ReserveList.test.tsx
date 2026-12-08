import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PrintingHistory } from "../api";
import { historyCount, historyDates, historyLine, ReserveMark } from "./ReserveList";

const alpha = { set_code: "lea", set_name: "Limited Edition Alpha", released_at: "1993-08-05" };
const a25 = { set_code: "a25", set_name: "Masters 25", released_at: "2018-03-16" };
const coming = { set_code: "fdn", set_name: "Foundations", released_at: "2027-02-05" };

describe("the Reserve List mark and a card's printing history", () => {
  it("says what the mark means, short in a list and in full on the card page", () => {
    expect(renderToStaticMarkup(<ReserveMark />)).toContain(">Reserve List<");
    const long = renderToStaticMarkup(<ReserveMark long />);
    expect(long).toContain("Reserve List: won&#x27;t be reprinted");
    expect(long).toContain('title="On the Reserve List: Wizards has promised never to reprint it."');
    expect(long).toContain('class="tag rl"');
  });

  it("names the first, last and announced printings, never whether a card is in print", () => {
    const h: PrintingHistory = { printings: 14, sets: 9, first: alpha, last: a25, next: coming };
    expect(historyCount(h)).toBe("14 printings in 9 sets");
    expect(historyDates(h)).toEqual([
      { label: "First printed", value: "Aug 1993, Limited Edition Alpha" },
      { label: "Last printed", value: "Mar 2018, Masters 25" },
      { label: "Announced", value: "Feb 5, 2027, Foundations" },
    ]);
    expect(historyLine(h)).toBe("14 printings in 9 sets. First printed Aug 1993, Limited Edition Alpha. Last printed Mar 2018, Masters 25. Announced: Feb 5, 2027, Foundations.");
    expect(historyLine(h)).not.toMatch(/in print|out of print/i);
  });

  it("says a card printed once once, and a card not out yet as such", () => {
    expect(historyLine({ printings: 1, sets: 1, first: alpha, last: alpha, next: null })).toBe("1 printing in 1 set. Printed Aug 1993, Limited Edition Alpha.");
    expect(historyLine({ printings: 0, sets: 0, first: null, last: null, next: coming })).toBe("None out yet. Announced: Feb 5, 2027, Foundations.");
    expect(historyLine({ printings: 0, sets: 0, first: null, last: null, next: null })).toBe("No paper printing for play.");
  });
});
