import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RatingDetail, RatingMark } from "../api";
import { CardRating, ratingInputs, settlingNote } from "./CardRating";

// A card 22 weeks out (Kang the Conqueror's age on 8 Dec 2026): rated from its own rank, still
// settling, with its look-alike estimate beside the rating.
const mark: RatingMark = {
  status: "rated",
  rating: 61.4,
  tier: "playable",
  why: "In about a third of blue-black decks; plays like Open the Armory (Strong).",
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
  method: "card-rating-v3",
  computed_at: "2026-12-08T10:00:00Z",
  estimate: 49.6,
  looks_like: [{ oracle_id: "armory", name: "Open the Armory", closeness: 0.62, rating: 70.2 }],
} satisfies RatingDetail;

describe("a rated card under six months out (8 Dec 2026)", () => {
  it("shows its estimate beside its own rating, said as an estimate", () => {
    expect(settlingNote(mark)).toBe("Still settling: under six months out; estimate 49 from the cards it plays like");
    const html = renderToStaticMarkup(<CardRating mark={mark} rank={9000} detail={detail} />);
    expect(html).toContain("Playable 61");
    expect(html).toContain("estimate 49 from the cards it plays like");
    expect(html).toContain("plays like Open the Armory (Strong)");
  });

  it("says in its inputs that the estimate isn't part of the rating", () => {
    expect(ratingInputs(detail)).toContain("Estimate from what it plays like, beside its rating and not part of it: 49. Closest established cards: Open the Armory (62% alike, rated 70).");
  });

  it("says only that it's settling when it has no estimate, and nothing past six months", () => {
    expect(settlingNote({ ...mark, estimate: undefined })).toBe("Still settling: under six months out");
    expect(settlingNote({ ...mark, provisional: false, estimate: undefined })).toBeNull();
    // A new card's estimate is read into its rating already; its page says so in its reason.
    expect(settlingNote({ ...mark, status: "new" })).toBeNull();
  });
});
