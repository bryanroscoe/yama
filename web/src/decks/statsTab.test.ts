import { describe, expect, it } from "vitest";
import { bandOf, commanderPlace, listAnd, isStockConfiguration, landFaceCopies, colorShares, curveColumns, curveSpread, DIAL, dialAngle, dialArc, dialPoint, groupTotal, marginSpan, playsLike, inputsNote, pctWidth, points, POWER_BANDS, referenceOf, comparisonOf, earlierVersions, powerChange, qualityNote, stockListOf, comparisonOfDeck, otherDecks } from "./statsTab";
import { analysis, analysisView } from "./analysisFixture";
import type { DeckSummary } from "../api";

const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(1e-9);

describe("the power dial", () => {
  it("runs from 1 on the left to 10 on the right, 5.5 at the top", () => {
    near(dialAngle(1), Math.PI);
    near(dialAngle(10), 0);
    near(dialAngle(5.5), Math.PI / 2);
    const [x1, y1] = dialPoint(1);
    near(x1, DIAL.cx - DIAL.r);
    near(y1, DIAL.cy);
    const [xt, yt] = dialPoint(5.5, 100);
    near(xt, DIAL.cx);
    near(yt, DIAL.cy - 100);
  });

  it("keeps scores off the dial on it", () => {
    expect(dialAngle(0)).toBe(dialAngle(1));
    expect(dialAngle(12)).toBe(dialAngle(10));
    expect(dialAngle(Number.NaN)).toBe(dialAngle(1));
  });

  it("draws an arc clockwise between two levels, in either order", () => {
    expect(dialArc(1, 10)).toBe("M 30.0 160.0 A 130 130 0 0 1 290.0 160.0");
    expect(dialArc(10, 1)).toBe(dialArc(1, 10));
  });

  it("bands the brackets as the server's power_bracket does, with no gaps", () => {
    expect([bandOf(1), bandOf(5), bandOf(5.1), bandOf(7), bandOf(7.1), bandOf(10)]).toEqual([2, 2, 3, 3, 4, 4]);
    expect(POWER_BANDS[0]!.from).toBe(1);
    expect(POWER_BANDS.at(-1)!.to).toBe(10);
    POWER_BANDS.slice(1).forEach((b, i) => expect(b.from).toBe(POWER_BANDS[i]!.to));
  });

  it("marks the margin, kept on the dial", () => {
    expect(marginSpan(7.5, 0.4)).toEqual([7.1, 7.9]);
    expect(marginSpan(1.2, 0.5)).toEqual([1, 1.7]);
    expect(marginSpan(9.8, 0.5)).toEqual([9.3, 10]);
    expect(marginSpan(5, -1)).toEqual([5, 5]);
  });

  it("says what the list plays like, as a range when the margin reaches the next band", () => {
    expect(playsLike({ power_bracket: 2, bracket: { plays_like: [2, 2] } })).toBe("Plays like Bracket 2");
    expect(playsLike({ power_bracket: 3, bracket: { plays_like: [2, 3] } })).toBe("Plays like Bracket 2 to 3");
    // An older server sends only the band.
    expect(playsLike({ power_bracket: 4 })).toBe("Plays like Bracket 4");
    expect([inputsNote("high"), inputsNote("medium"), inputsNote("low")]).toEqual(["Every card read", "Some inputs missing", "Many inputs missing"]);
  });
});

describe("the five scores", () => {
  it("has the stock, Bracket 4 and cEDH marks", () => {
    expect(referenceOf("stock")?.value).toBe(40);
    expect(referenceOf("b4")?.value).toBe(75);
    expect(referenceOf("cedh")?.value).toBe(95);
    expect(referenceOf("none")).toBeNull();
  });

  it("keeps bars between 0 and 100 percent", () => {
    expect(pctWidth(-3)).toBe("0%");
    expect(pctWidth(104)).toBe("100%");
    expect(pctWidth(62.5)).toBe("62.5%");
  });

  it("shows points without a trailing .0 and adds up every copy", () => {
    expect(points(8)).toBe("8");
    expect(points(4.5)).toBe("4.5");
    expect(points(4.04)).toBe("4");
    expect(groupTotal([{ points: 6, copies: 11 }, { points: 2.5, copies: 1 }])).toBe(68.5);
  });
});

describe("the curve and colors", () => {
  const bucket = (mv: number, creatures: number, others: number) => ({ mv, creatures, others });
  const curve = [bucket(0, 0, 0), bucket(1, 2, 6), bucket(2, 5, 9), bucket(3, 6, 6), bucket(4, 4, 3), bucket(5, 3, 1), bucket(6, 2, 0), bucket(7, 1, 1)];

  it("shows 1 to 7+, and 0 only when something costs 0", () => {
    expect(curveColumns(curve).map((c) => c.label)).toEqual(["1", "2", "3", "4", "5", "6", "7+"]);
    expect(curveColumns(curve)[0]!.n).toBe(8);
    expect(curveColumns([bucket(0, 0, 1), ...curve.slice(1)])[0]).toEqual({ mv: 0, label: "0", n: 1 });
  });

  it("counts 2 or less, 3 or 4, and 5 or more", () => {
    expect(curveSpread(curve)).toEqual({ low: 22, mid: 19, high: 8 });
  });

  it("gives shares of symbols and of lands, unknown while lands aren't counted", () => {
    const shares = colorShares([{ color: "U", pips: 30, sources: 20 }, { color: "R", pips: 10, sources: 18 }], 36);
    expect(shares).toEqual([
      { color: "U", pips: 30, pipShare: 75, sources: 20, sourceShare: 56 },
      { color: "R", pips: 10, pipShare: 25, sources: 18, sourceShare: 50 },
    ]);
    expect(colorShares([{ color: "W", pips: 4, sources: null }], 36)[0]!.sourceShare).toBeNull();
  });
});

describe("land faces and stock lists", () => {
  const card = (name: string, typeLine: string | null, qty = 1, board: "main" | "side" | "commander" = "main") =>
    ({ name, qty, board, cmc: typeLine == null ? null : 0, typeLine, manaCost: null, producedMana: "U" });

  it("counts every copy with a land on either face, as sources are counted", () => {
    expect(landFaceCopies([
      card("Island", "Basic Land — Island", 12),
      card("Sea Gate Restoration // Sea Gate, Reborn", "Sorcery // Land"),
      card("Sol Ring", "Artifact"),
      card("Spare Island", "Basic Land — Island", 2, "side"),
      card("Unknown", null),
    ])).toBe(13);
  });

  it("knows a stock list by either name, in any case", () => {
    for (const n of ["stock", "Stock", "ORIGINAL", "original"]) expect(isStockConfiguration(n)).toBe(true);
    for (const n of ["Bracket 3", "stocky", null, undefined]) expect(isStockConfiguration(n)).toBe(false);
  });
});

describe("comparing the five scores", () => {
  const view = analysisView(6.2);
  it("offers this deck's own stock list and earlier versions, with their power", () => {
    expect(stockListOf(view)?.id).toBe("stock");
    expect(earlierVersions(view).map((v) => v.id)).toEqual(["v1"]);
    const own = comparisonOf("own-stock", view);
    expect(own?.name).toBe("this deck's stock list");
    expect(own?.power).toBe(3.4);
    expect(own?.value("speed")).toBe(51);
    expect(comparisonOf("version:v1", view)?.name).toBe("version 1");
    expect(comparisonOf("version:nope", view)).toBeNull();
  });
  it("keeps the typical marks the same on every score", () => {
    const b4 = comparisonOf("b4", view);
    expect(b4?.value("mana")).toBe(75);
    expect(b4?.power).toBeNull();
    expect(comparisonOf("none", view)).toBeNull();
  });
  it("says how far power moved", () => {
    expect(powerChange(6.2, 3.4)).toBe("+2.8");
    expect(powerChange(3.4, 6.2)).toBe("−2.8");
    expect(powerChange(5, 5.04)).toBe("the same");
    expect(powerChange(6.26, 3.44)).toBe("+2.9");
  });
});

describe("comparing with another deck", () => {
  it("uses that deck's own scores and power", () => {
    const other = analysis(7.1);
    const c = comparisonOfDeck("Atraxa", other);
    expect(c?.name).toBe("Atraxa");
    expect(c?.power).toBe(7.1);
    expect(c?.value("speed")).toBe(other.vectors.find((v) => v.key === "speed")!.score);
    expect(comparisonOfDeck("Atraxa", null)).toBeNull();
  });
  it("offers your other decks with a saved list, by name", () => {
    const d = (id: string, name: string, v: string | null) => ({ id, name, current_version_id: v }) as DeckSummary;
    expect(otherDecks([d("me", "Lorehold", "v"), d("b", "Zur", "v"), d("c", "Atraxa", "v"), d("e", "Empty", null)], "me").map((x) => x.id)).toEqual(["c", "b"]);
    expect(otherDecks(undefined, "me")).toEqual([]);
  });
});

describe("the commander's record", () => {
  it("places a commander among those with enough games, beside the middle one", () => {
    expect(commanderPlace({ place: 12, placed: 1640, typical: 0.351, min_games: 100 })).toBe("#12 of 1,640 commanders with 100 or more games. The middle one wins 35.1%.");
    expect(commanderPlace({ place: 1, placed: 1, typical: null, min_games: 100 })).toBe("#1 of 1 commander with 100 or more games.");
  });

  it("says why a commander with few games has no place", () => {
    expect(commanderPlace({ place: null, placed: 1640, typical: 0.351, min_games: 100 })).toBe("Too few games to place it among commanders: that takes 100 games. A rate from this few can be far off.");
    expect(listAnd([])).toBe("");
    expect(listAnd(["A"])).toBe("A");
    expect(listAnd(["A", "B"])).toBe("A and B");
    expect(listAnd(["A", "B", "C"])).toBe("A, B and C");
  });
});

describe("the card quality note", () => {
  it("says which way card quality moved the level, and stays quiet when it barely did", () => {
    expect(qualityNote({ average: 0.33, reading: 5.9, moved: -0.35, ranked: 61, nonland: 62 })).toBe(
      "How widely Commander decks play these cards reads as 5.9 on its own, so it lowered the power level by 0.3. Popular isn't the same as strong, so it counts for half.",
    );
    expect(qualityNote({ average: 0.3, reading: 6.0, moved: 0.62, ranked: 55, nonland: 56 })).toContain("raised the power level by 0.6");
    expect(qualityNote({ average: 0.25, reading: 4.8, moved: 0.04, ranked: 60, nonland: 60 })).toBeNull();
    expect(qualityNote(null)).toBeNull();
    expect(qualityNote(undefined)).toBeNull();
  });
});
