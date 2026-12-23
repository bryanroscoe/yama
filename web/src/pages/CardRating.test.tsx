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
  method: "card-rating-v4",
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

  it("counts the combos decks really run", () => {
    expect(ratingInputs({ ...detail, combos: 5 })).toContain("5 popular combos of two or three cards on Commander Spellbook; 0 printings in Commander precons.");
    expect(ratingInputs({ ...detail, combos: 1 })).toContain("1 popular combo of two or three cards on Commander Spellbook; 0 printings in Commander precons.");
  });

  it("doesn't say a new card's estimate is apart from its rating: it is read into it", () => {
    expect(ratingInputs({ ...detail, status: "new" }).find((l) => l.startsWith("Estimate"))).toBe(
      "Estimate from what it plays like: 49. Closest established cards: Open the Armory (62% alike, rated 70).",
    );
  });
});
