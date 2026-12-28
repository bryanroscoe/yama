// A card's rating on its page (8 Dec 2026; docs/card-rating.md): the mark with its tier and EDHREC
// rank, why in a sentence or two, where it comes from, and behind the "?" how it's made and this
// card's own inputs.

import { count, shortDate, usd } from "@yama/core";
import type { RatingDetail, RatingMark as Mark } from "../api";
import { HelpPopover } from "../components/HelpPopover";
import { RatingCredit, RatingMark } from "../components/RatingMark";

const pct = (p: number) => (p >= 0.1 ? `about ${Math.round(p * 100)}%` : p >= 0.01 ? `about ${(p * 100).toFixed(1)}%` : "under 1%");

/** This card's inputs, as the "?" lists them. */
export function ratingInputs(d: RatingDetail): string[] {
  const out: string[] = [];
  if (d.play_share != null && d.read_rank != null) {
    const read = d.status === "new" && d.edhrec_rank != null ? `its EDHREC rank #${count(d.edhrec_rank)}, read for its age as #${count(d.read_rank)}` : `EDHREC rank #${count(d.read_rank)}`;
    out.push(`Played in ${pct(d.play_share)} of the decks that can run it, from ${read}.`);
  }
  if (d.status !== "prerelease") {
    out.push(d.price_usd != null ? `Price read: ${usd(d.price_usd)}, its cheapest paper printing's market price on ${shortDate(d.price_date) ?? "an unknown date"} (TCGplayer, through Scryfall).` : "No market price recorded, so it's read as $0.50.");
    out.push(`${d.combos === 1 ? "1 popular combo" : `${count(d.combos)} popular combos`} of two or three cards on Commander Spellbook; ${d.precon_printings === 1 ? "1 printing" : `${count(d.precon_printings)} printings`} in Commander precons.`);
  }
  if (d.estimate != null) {
    const near = (d.looks_like ?? []).map((l) => `${l.name} (${Math.round(l.closeness * 100)}% alike, rated ${Math.floor(l.rating)})`);
    const beside = d.status === "rated" ? ", beside its rating and not part of it" : "";
    out.push(`Estimate from what it plays like${beside}: ${Math.floor(d.estimate)}${near.length ? `. Closest established cards: ${near.join(", ")}` : ""}.`);
  }
  if (d.theme != null && d.theme_rating != null) {
    out.push(`Read against the decks built for its theme (${d.theme}, Scryfall's tag), it rates ${Math.floor(d.theme_rating)}, beside its rating and not part of it.`);
  }
  if (d.ck_offer_usd != null) {
    out.push(`Card Kingdom's best offer for a nonfoil copy: ${usd(d.ck_offer_usd)} on ${shortDate(d.ck_offer_date) ?? "an unknown date"} (its buylist, through MTGJSON), beside the rating and not part of it.`);
  }
  out.push(`Rated ${shortDate(d.computed_at.slice(0, 10)) ?? d.computed_at.slice(0, 10)}, method ${d.method}.`);
  return out;
}

export function CardRating({ mark, rank, detail }: { mark: Mark | null | undefined; rank: number | null; detail?: RatingDetail | null }) {
  if (!mark && rank == null) return null;
  return (
    <section className="cp-rating" aria-label="Rating">
      <div className="cp-rating-head">
        <RatingMark mark={mark} rank={rank} words />
        {mark?.provisional && mark.status === "rated" && <span className="dim">Still settling: under six months out</span>}
        <HelpPopover label="how cards are rated">
          <p>
            Yama's rating says how much players want a card in the decks that can run it, from 0 to 100. Its EDHREC rank is turned into a share of the decks whose
            commanders' colors allow it, then the price people pay counts, a little for combos of two or three cards that many decks run and a little off for reprints in precons. Top is 80 and up,
            Strong 68, Playable 55.
          </p>
          <p>
            For its first 16 weeks a card's rank is read for its age: where cards of that rank and age ended up. Looks playable marks a new card whose rank points into
            the top 5,000. Before a card has a rank, it gets an estimate instead: what the established cards it plays most like (Scryfall's role tags and its rules
            text) and cards of its kind rate. A card keeps that estimate beside its rating until it is six months out. Until then its reason also says when Card
            Kingdom is buying it: a store betting on demand, which doesn't change the rating. A card made for one kind of deck, such as Elves, can say what it rates in
            those decks. It's demand, not a test of strength, and it doesn't know your deck.
          </p>
          {detail && (
            <ul>
              {ratingInputs(detail).map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          )}
        </HelpPopover>
      </div>
      {mark?.why && <p className="cp-rating-why">{mark.why}</p>}
      {(mark?.rating != null || mark?.estimate != null) && <RatingCredit why={mark.why} className="cp-rating-credit" />}
    </section>
  );
}
