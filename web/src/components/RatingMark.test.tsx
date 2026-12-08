import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RatingMark as Mark } from "../api";
import { barsOf, markLabel, markText, RatingMark, ratingWords } from "./RatingMark";

const rated = (rating: number, tier: Mark["tier"], why = "In about a quarter of blue decks."): Mark => ({ status: "rated", rating, tier, why });

describe("the card rating's mark (8 Dec 2026)", () => {
  it("fills a bar for each tier and says the number", () => {
    expect([rated(100, "top"), rated(74, "strong"), rated(61, "playable"), rated(40, null)].map(barsOf)).toEqual([3, 2, 1, 0]);
    // Rounded down, so the number never reads as the tier above: 79.9 is Strong and says 79.
    expect(markText(rated(79.9, "strong"))).toBe("79");
    expect(markText(rated(80, "top"))).toBe("80");
    expect(markText(rated(74.4, "strong"))).toBe("74");
    expect(markText(rated(74.4, "strong"), true)).toBe("Strong 74");
    expect(markText(rated(41, null), true)).toBe("Rated 41");
  });

  it("reads a new card for its age, and says when a card comes out", () => {
    const fed: Mark = { status: "new", rating: 44.6, tier: null, why: "3 weeks out and 41st of Star Trek's 462 by EDHREC rank.", weeks_out: 3.6 };
    expect(markText(fed)).toBe("New 44");
    expect(markText(fed, true)).toBe("New, rated 44");
    const ds9: Mark = { status: "new", rating: 72.1, tier: "strong", why: "", looks_playable: true };
    expect(markText(ds9)).toBe("Looks playable");
    expect(markText(ds9, true)).toBe("Looks playable, 72");
    const soon: Mark = { status: "prerelease", rating: null, tier: null, why: "Not released yet (Feb 5, 2027).", releases_on: "2027-02-05" };
    expect(markText(soon)).toBe("Not out yet");
    expect(markText(soon, true)).toBe("Not out yet");
    expect(markLabel(soon, null)).toBe("Not released yet, out Feb 5, 2027.");
    expect(markText({ status: "unranked", rating: null, tier: null, why: "" })).toBe("New");
    // Before a rank, the look-alike estimate, said as one.
    const estimated: Mark = { ...soon, estimate: 49.6, why: "Not released yet (Feb 5, 2027); plays like Open the Armory (Strong), so an estimate of 49." };
    expect(markText(estimated, true)).toBe("Not out yet, estimate 49");
    expect(markLabel(estimated, null)).toBe("Not released yet, out Feb 5, 2027. Estimated 49 of 100 from the cards it plays like.");
    expect(markText({ ...estimated, looks_playable: true })).toBe("Looks playable");
    expect(markText({ ...estimated, looks_playable: true }, true)).toBe("Not out yet, looks playable, estimate 49");
    expect(ratingWords({ ...estimated, looks_playable: true })).toBe(", not out yet, looks playable");
  });

  it("tells a screen reader the rating, the rank and why", () => {
    expect(markLabel(rated(100, "top"), 46)).toBe("Rated 100 of 100, Top. EDHREC rank 46. In about a quarter of blue decks.");
    expect(markLabel(rated(100, "top"), 46, false)).toBe("Rated 100 of 100, Top. EDHREC rank 46.");
    expect(ratingWords(rated(74.4, "strong"))).toBe(", rated 74, Strong");
    // In a list the screen reader hears the rating and rank, not the reason.
    expect(renderToStaticMarkup(<RatingMark mark={rated(61.4, "playable")} rank={2400} />)).toContain('<span class="visually-hidden">Rated 61 of 100, Playable. EDHREC rank 2,400.</span>');
    const html = renderToStaticMarkup(<RatingMark mark={rated(61.4, "playable")} rank={2400} />);
    expect(html).toContain('class="rating-mark is-playable"');
    expect(html).toContain('<span class="rating-mark-text num">61</span><span class="rating-mark-rank num">#2,400</span>');
    expect(html.match(/<i class="on"><\/i>/g)).toHaveLength(1);
    expect(renderToStaticMarkup(<RatingMark mark={rated(61.4, "playable")} rank={2400} words />)).toContain("EDHREC #2,400");
  });

  it("shows the rank alone for a card without a rating, and nothing with neither", () => {
    expect(renderToStaticMarkup(<RatingMark mark={null} rank={31000} />)).toContain("#31,000");
    expect(renderToStaticMarkup(<RatingMark mark={null} rank={null} />)).toBe("");
  });
});
