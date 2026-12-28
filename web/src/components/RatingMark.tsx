// The card rating's mark (Bryan, 8 Dec 2026: "a little rank symbol or power symbol or something
// next to every card in Yama as we're not only scanning them but looking at them so we kind of
// understand"). Beside a card wherever it's listed: three small bars for its tier (Top fills
// three, Strong two, Playable one), its rating, and its EDHREC rank. The rating is the server's
// (rating/, docs/card-rating.md): how much players want the card in the decks that can run it.
// Quiet on purpose: no color, white only where the tier is high.

import { count, fmtDate } from "@yama/core";
import type { RatingMark as Mark } from "../api";
import "./rating-mark.css";

export const TIER_WORD = { top: "Top", strong: "Strong", playable: "Playable" } as const;

/** How many of the three bars a mark fills. */
export function barsOf(mark: Mark | null | undefined): 0 | 1 | 2 | 3 {
  return mark?.tier === "top" ? 3 : mark?.tier === "strong" ? 2 : mark?.tier === "playable" ? 1 : 0;
}

/** "Feb 5, 2027", as the server's reason says it. */
export const releaseDay = (day: string): string => fmtDate(day);

/**
 * The mark's words. Short in a list ("74", "New 61", "Looks playable", "Not out yet"); with
 * `words` the tier is said too ("Strong 74", "Looks playable, 66").
 */
export function markText(mark: Mark, words = false): string {
  const n = whole(mark.rating);
  const tier = mark.tier ? TIER_WORD[mark.tier] : null;
  const est = whole(mark.estimate);
  switch (mark.status) {
    case "prerelease":
    case "unranked": {
      // A card not out yet: its reason gives the date beside the spelled-out mark.
      const head = mark.status === "prerelease" ? "Not out yet" : "New";
      if (!words) return mark.looks_playable ? "Looks playable" : head;
      if (est == null) return mark.status === "prerelease" ? head : "New, not ranked yet";
      return `${head}, ${mark.looks_playable ? "looks playable, " : ""}estimate ${est}`;
    }
    case "new":
      if (mark.looks_playable) return words && n != null ? `Looks playable, ${n}` : "Looks playable";
      if (!words) return n == null ? "New" : `New ${n}`;
      return n == null ? "New" : `New, ${tier ? `${tier} ` : "rated "}${n}`;
    default:
      if (n == null) return "";
      return words ? `${tier ?? "Rated"} ${n}` : String(n);
  }
}

/**
 * The rating as a whole number, rounded down: the server keeps one decimal and decides the tier
 * from it, so "80" is always Top and "79" never is.
 */
export const whole = (rating: number | null | undefined): number | null => (rating == null ? null : Math.floor(rating + 1e-9));

/**
 * What a screen reader hears: the rating, the rank and, with `why`, the reason. A list leaves the
 * reason to the card's own page, so a row's name stays short.
 */
export function markLabel(mark: Mark | null | undefined, rank: number | null | undefined, why = true): string {
  const parts: string[] = [];
  if (mark) {
    if (mark.status === "prerelease") parts.push(mark.releases_on ? `Not released yet, out ${releaseDay(mark.releases_on)}.` : "Not released yet.");
    else if (mark.status === "unranked") parts.push("New, not ranked on EDHREC yet.");
    const lp = mark.looks_playable ? ", looks playable" : "";
    if (mark.rating != null) parts.push(`Rated ${whole(mark.rating)} of 100${mark.tier ? `, ${TIER_WORD[mark.tier]}` : ""}${lp}.`);
    else if (mark.estimate != null) parts.push(`Estimated ${whole(mark.estimate)} of 100 from the cards it plays like${lp}.`);
  }
  if (rank != null) parts.push(`EDHREC rank ${count(rank)}.`);
  if (why && mark?.why && mark.status !== "prerelease") parts.push(mark.why);
  return parts.join(" ");
}

/** ", rated 74, Strong": a card's rating for a label that names the card already. */
export function ratingWords(mark: Mark | null | undefined): string {
  if (!mark) return "";
  if (mark.status === "prerelease" || mark.status === "unranked") return `, ${mark.status === "prerelease" ? "not out yet" : "new"}${mark.looks_playable ? ", looks playable" : ""}`;
  const n = whole(mark.rating);
  if (n == null) return "";
  return `, rated ${n}${mark.tier ? `, ${TIER_WORD[mark.tier]}` : ""}${mark.looks_playable ? ", looks playable" : ""}`;
}

/** The three bars, filled to the tier. */
export function RatingBars({ n }: { n: 0 | 1 | 2 | 3 }) {
  return (
    <span className="rating-bars" aria-hidden="true">
      {[1, 2, 3].map((i) => (
        <i key={i} className={i <= n ? "on" : undefined} />
      ))}
    </span>
  );
}

/**
 * A card's rating mark. Shows nothing for a card with neither a rating nor a rank. `words`
 * spells the tier out (the card page, the scanned card's sheet); `rank` off leaves the EDHREC
 * rank to the page around it.
 */
export function RatingMark({
  mark,
  rank,
  words = false,
  showRank = true,
  className,
}: {
  mark: Mark | null | undefined;
  rank?: number | null;
  words?: boolean;
  showRank?: boolean;
  className?: string;
}) {
  const r = showRank ? (rank ?? null) : null;
  const text = mark ? markText(mark, words) : "";
  if (!text && r == null) return null;
  // The pointer's title has the reason too; a screen reader gets it only where it's spelled out.
  const label = markLabel(mark, r, words);
  const title = markLabel(mark, r);
  const tier = mark?.tier ?? "none";
  const cls = ["rating-mark", `is-${tier}`, words && "is-words", mark?.looks_playable && "is-looks-playable", mark?.status === "prerelease" && "is-prerelease", className].filter(Boolean).join(" ");
  return (
    <span className={cls} title={title}>
      <span className="visually-hidden">{label}</span>
      <span className="rating-mark-shown" aria-hidden="true">
        {mark && mark.status !== "prerelease" && mark.status !== "unranked" && <RatingBars n={barsOf(mark)} />}
        {text && <span className="rating-mark-text num">{text}</span>}
        {r != null && <span className="rating-mark-rank num">{words ? "EDHREC " : ""}#{count(r)}</span>}
      </span>
    </span>
  );
}

/**
 * Where the rating comes from, beside it wherever its reason is shown (the plan: credit
 * Scryfall and Commander Spellbook with a link, as the combo pages do). `why` is that reason: one
 * that says Card Kingdom is buying the card credits where the offer was read.
 */
export function RatingCredit({ why, className }: { why?: string; className?: string }) {
  return (
    <span className={["rating-credit", className].filter(Boolean).join(" ")}>
      Yama's rating, from{" "}
      <a href="https://scryfall.com" target="_blank" rel="noreferrer">
        Scryfall
      </a>
      's EDHREC rank and market prices,{" "}
      <a href="https://commanderspellbook.com" target="_blank" rel="noreferrer">
        Commander Spellbook
      </a>
      's combos and the <a href="/commanders">commander records</a>.
      {why?.includes("Card Kingdom") && (
        <>
          {" "}
          Card Kingdom's buylist, through{" "}
          <a href="https://mtgjson.com" target="_blank" rel="noreferrer">
            MTGJSON
          </a>
          , isn't part of it.
        </>
      )}
    </span>
  );
}
