import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RatingDetail, RatingMark } from "../api";
import { CardRating, ratingInputs } from "./CardRating";

// A card 22 weeks out (Kang the Conqueror's age on 8 Dec 2026): rated from its own rank, still
// settling, with its look-alike estimate beside the rating.
const mark: RatingMark = {
  status: "rated",
  rating: 61.4,
  tier: "playable",
  why: "In under 1% of white decks; estimate 49 from what it plays like, Open the Armory (Strong).",
  provisional: true,
  estimate: 49.6,
};
const detail = {
  status: "rated",
  rating: 61.4,
  tier: "playable",
  edhrec_rank: 9000,
  read_rank: 9000,
  play_share: 0.002,
  color_share: 0.3,
  age_share: 0.5,
  price_usd: 1.2,
  price_date: "2026-12-08",
  combos: 0,
  precon_printings: 0,
  land: false,
  first_printed: "2026-07-07",
  weeks_out: 22,
  set_name: null,
  set_place: null,
  set_size: null,
  looks_playable: false,
  provisional: true,
  why: mark.why,
  method: "card-rating-v6",
  computed_at: "2026-12-08T10:00:00Z",
  estimate: 49.6,
  looks_like: [{ oracle_id: "armory", name: "Open the Armory", closeness: 0.62, rating: 70.2 }],
} satisfies RatingDetail;

describe("a rated card under six months out (8 Dec 2026)", () => {
  it("shows its estimate beside its own rating, said as an estimate", () => {
    const html = renderToStaticMarkup(<CardRating mark={mark} rank={9000} detail={detail} />);
    expect(html).toContain("Playable 61");
    expect(html).toContain("Still settling: under six months out");
    expect(html).toContain('<p class="cp-rating-why">In under 1% of white decks; estimate 49 from what it plays like, Open the Armory (Strong).</p>');
  });

  it("says in its inputs that the estimate isn't part of the rating", () => {
    expect(ratingInputs(detail)).toContain("Estimate from what it plays like, beside its rating and not part of it: 49. Closest established cards: Open the Armory (62% alike, rated 70).");
  });

  it("says a small share once, not \"about under 1%\"", () => {
    expect(ratingInputs(detail)[0]).toBe("Played in under 1% of the decks that can run it, from EDHREC rank #9,000.");
    expect(ratingInputs({ ...detail, play_share: 0.021 })[0]).toBe("Played in about 2.1% of the decks that can run it, from EDHREC rank #9,000.");
  });

  it("counts the combos decks really run", () => {
    expect(ratingInputs({ ...detail, combos: 5 })).toContain("5 popular combos of two or three cards on Commander Spellbook; 0 printings in Commander precons.");
    expect(ratingInputs({ ...detail, combos: 1 })).toContain("1 popular combo of two or three cards on Commander Spellbook; 0 printings in Commander precons.");
  });

  it("says what Card Kingdom is buying it for, and that it isn't part of the rating (27 Dec 2026)", () => {
    const why = `${mark.why} Card Kingdom is buying it, for up to $2.30 (Dec 27, 2026).`;
    const html = renderToStaticMarkup(<CardRating mark={{ ...mark, why }} rank={9000} detail={{ ...detail, why, ck_offer_usd: 2.3, ck_offer_date: "2026-12-27" }} />);
    expect(html).toContain("Card Kingdom is buying it, for up to $2.30 (Dec 27, 2026).</p>");
    expect(html).toContain('href="https://mtgjson.com"');
    expect(renderToStaticMarkup(<CardRating mark={mark} rank={9000} detail={detail} />)).not.toContain("mtgjson.com");
    expect(ratingInputs({ ...detail, ck_offer_usd: 2.3, ck_offer_date: "2026-12-27" })).toContain(
      "Card Kingdom's best offer for a nonfoil copy: $2.30 on Dec 27 (its buylist, through MTGJSON), beside the rating and not part of it.",
    );
    // No offer on file is silence, never $0.
    expect(ratingInputs({ ...detail, ck_offer_usd: null, ck_offer_date: null }).some((l) => l.includes("Card Kingdom"))).toBe(false);
  });

  it("says what it rates in its theme's decks, and that it isn't part of the rating (28 Dec 2026)", () => {
    expect(ratingInputs({ ...detail, theme: "typal-elf", theme_rating: 68.9 })).toContain(
      "Read against the decks built for its theme (typal-elf, Scryfall's tag), it rates 68, beside its rating and not part of it.",
    );
    expect(ratingInputs({ ...detail, theme: null, theme_rating: null }).some((l) => l.includes("theme"))).toBe(false);
  });

  it("doesn't say a new card's estimate is apart from its rating: it is read into it", () => {
    expect(ratingInputs({ ...detail, status: "new" }).find((l) => l.startsWith("Estimate"))).toBe(
      "Estimate from what it plays like: 49. Closest established cards: Open the Armory (62% alike, rated 70).",
    );
  });
});
