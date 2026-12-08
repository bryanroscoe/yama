import { type BuylistValue, type DeckView, type PrintingsValue, type SinglesValue, type SealedPrice } from "../api";
import { Details } from "./ui";
import { shortDate, usd } from "@yama/core";

// A deck's singles have two market totals (Bryan, 8 Dec 2026: "we say a deck costs $2,000 but it
// might only cost like $100 if it was cheaper printings"): at its own printings and at the
// cheapest printings. Wherever a deck's price shows, both show, each labelled.

/** "at its printings", "at the box's printings" or "at these printings", by whose they are. */
export function atLabel(basis: PrintingsValue["basis"] | undefined): string {
  return basis === "box" ? "at the box's printings" : basis === "shared" ? "at these printings" : "at its printings";
}

/** The date or range of dates behind some totals: "Dec 8" or "Dec 6 to Dec 8". */
export function priceDates(values: (SinglesValue | undefined)[]): string | null {
  const dated = values.filter((v): v is SinglesValue => !!v?.newest_date);
  if (!dated.length) return null;
  const oldest = dated.map((v) => v.oldest_date ?? v.newest_date!).sort()[0]!;
  const newest = dated.map((v) => v.newest_date!).sort().at(-1)!;
  return oldest === newest ? shortDate(newest) : `${shortDate(oldest)} to ${shortDate(newest)}`;
}

/** A total's amount with what it leaves out: "$61.32" or "$61.32 (partial: 2 copies without a price)". */
function amount(v: SinglesValue) {
  return <><b>{usd(v.usd)}</b>{v.usd != null && v.unpriced_copies > 0 ? ` (partial: ${copies(v.unpriced_copies)} without a price)` : ""}</>;
}

/** One line for a list's singles: "$212.40 in singles at the box's printings, $98.10 at the
 *  cheapest printings. TCGplayer market via Scryfall, Dec 8". Without `at` (a server before
 *  2026-12-08, or a pasted list, which names no printings), the cheapest alone, labelled so. */
export function SinglesPrice({ value, at }: { value: SinglesValue | undefined; at?: PrintingsValue | null }) {
  if (!value) return null;
  const dates = priceDates([value, at ?? undefined]);
  return <span>
    {at ? <>{amount(at)} in singles {atLabel(at.basis)}, {amount(value)} at the cheapest printings</> : <>{amount(value)} in singles at the cheapest printings</>}
    {dates && <span className="dim small">. {value.source || at?.source}, {dates}</span>}
  </span>;
}

/** A deck tile's price: the amounts alone ("$2,000.00, $100.00 cheapest", with ", partial" when some
 *  copies have no price). The source and dates are said once for the whole grid, by
 *  `singlesSourceLine`. */
export function SinglesAmount({ value, at }: { value: SinglesValue | undefined; at?: PrintingsValue | null }) {
  if (!value) return null;
  const partial = (v: SinglesValue) => (v.usd != null && v.unpriced_copies > 0 ? ", partial" : "");
  const title = (v: SinglesValue, what: string) => `${what}: ${usd(v.usd)}${v.unpriced_copies > 0 ? `, ${copies(v.unpriced_copies)} without a price` : ""}`;
  if (!at) {
    if (value.usd == null) return <span>No price</span>;
    return <span title={title(value, "At the cheapest printings")}><b>{usd(value.usd)}</b>{partial(value)}</span>;
  }
  if (at.usd == null && value.usd == null) return <span>No price</span>;
  return <span title={`${title(at, "At its printings")}. ${title(value, "At the cheapest printings")}.`}>
    <b>{usd(at.usd)}</b>{partial(at)}<span className="dim">, {usd(value.usd)}{partial(value)} cheapest</span>
  </span>;
}

/** Where a grid of tile prices comes from and their dates, once: "Deck prices are what the
 *  singles cost at each deck's printings, then at the cheapest printings: TCGplayer market via
 *  Scryfall, Nov 19 to Nov 20." Null when no tile has a price. */
export function singlesSourceLine(values: (SinglesValue | undefined)[], ats: (PrintingsValue | undefined)[] = []): string | null {
  const all = [...values, ...ats];
  const dates = priceDates(all);
  if (!dates) return null;
  const sources = [...new Set(all.filter((v): v is SinglesValue => !!v?.newest_date).map((v) => v.source))].join(", ");
  const partial = all.some((v) => v && v.usd != null && v.unpriced_copies > 0);
  const how = ats.some(Boolean) ? "at each deck's printings, then at the cheapest printings" : "at the cheapest printings";
  return `Deck prices are what the singles cost ${how}: ${sources}, ${dates}.${partial ? " Partial means some cards have no price." : ""}`;
}

/** Whose printings a total counted: "Your copies' printings for 60 copies, the printings the list
 *  names for 10, the cheapest printing for 30 with no printing of their own." */
export function basisLine(at: PrintingsValue): string {
  const listed = at.basis === "box" ? "the printing in the precon's own set" : "the printings the list names";
  // Servers before per-copy pricing (8 Dec 2026) sent `default_copies` instead.
  const rest = at.cheapest_copies ?? 0;
  const parts = [
    at.own_copies ? `your copies' printings for ${copies(at.own_copies)}` : "",
    at.listed_copies ? `${listed} for ${copies(at.listed_copies)}` : "",
    rest ? `the cheapest printing for ${copies(rest)} ${at.basis === "box" ? "its set doesn't print" : "with no printing of their own"}` : "",
  ].filter(Boolean);
  if (!parts.length) return "";
  const text = parts.join(", ");
  return `${text[0]!.toUpperCase()}${text.slice(1)}.`;
}

/** The two totals side by side, each with what it counts. */
export function BothTotals({ at, cheapest, pasted = false }: { at?: PrintingsValue | null; cheapest: SinglesValue | undefined; pasted?: boolean }) {
  if (!cheapest) return null;
  const dates = priceDates([cheapest, at ?? undefined]);
  // What a total leaves out, never a $0 for what has no price.
  const left = (v: SinglesValue) => (v.unpriced_copies <= 0 ? "" : v.usd == null ? `${copies(v.unpriced_copies)} without a price.` : `Partial: ${copies(v.unpriced_copies)} without a price.`);
  return <>
    <dl className="deck-value-split deck-value-both">
      {at && <div>
        <dt>{atLabel(at.basis).replace(/^at/, "At")}</dt>
        <dd><b className="num">{usd(at.usd)}</b> <span className="dim">{[basisLine(at), left(at)].filter(Boolean).join(" ")}</span></dd>
      </div>}
      <div>
        <dt>At the cheapest printings</dt>
        <dd><b className="num">{usd(cheapest.usd)}</b> <span className="dim">{["Each card's cheapest nonfoil paper printing.", pasted ? "A pasted list is read by name, so it has no printings of its own." : "", left(cheapest)].filter(Boolean).join(" ")}</span></dd>
      </div>
    </dl>
    {dates && <p className="dim small">{cheapest.source || at?.source}, {dates}. Market prices, not store quotes or buylist offers.</p>}
  </>;
}

const copies = (n: number) => (n === 1 ? "1 copy" : `${n} copies`);
const unpriced = (n: number | undefined) => (n ? `, ${n} without a price` : "");

/** What's left to get costs, or null when none of it has a price (unknown, not $0). */
export function neededCost(o: DeckView["ownership"]): number | null {
  return o.needed_cost_usd === 0 && o.needed_without_price > 0 ? null : o.needed_cost_usd;
}

/** Your part of the deck's value: the real cards you own, the cards proxies stand in for (what
 *  real copies would cost) and what's left to get. Same prices as the singles value. */
export function OwnershipValue({ o }: { o: DeckView["ownership"] }) {
  const proxies = o.proxies ?? 0;
  return <dl className="deck-value-split">
    <div>
      <dt>Real cards you own</dt>
      <dd>{o.owned ? <><b className="num">{usd(o.owned_value_usd ?? null)}</b> <span className="dim">{copies(o.owned)}{unpriced(o.owned_without_price)}</span></> : <b>None yet</b>}</dd>
    </div>
    {proxies > 0 && <div>
      <dt>Proxies</dt>
      <dd><b className="num">{usd(o.proxy_value_usd ?? null)}</b> <span className="dim">to replace {copies(proxies)} with real cards{unpriced(o.proxies_without_price)}</span></dd>
    </div>}
    <div>
      <dt>Still to get</dt>
      <dd>{o.needed ? <><b className="num">{usd(neededCost(o))}</b> <span className="dim">{copies(o.needed)}, basics excluded{unpriced(o.needed_without_price)}</span></> : <b>Nothing</b>}</dd>
    </div>
  </dl>;
}

/** Dated printing-specific references precede market estimates. The public feed cannot establish
 *  an economical sale, so no automatic cash total or arbitrary bulk-price cutoff is applied. */
export function BuylistReferences({ b }: { b: BuylistValue }) {
  const notes = [
    b.no_offer_copies > 0 && `${copies(b.no_offer_copies)} with no buylist price (unknown, not $0)`,
    b.unmatched_copies > 0 && `${copies(b.unmatched_copies)} not near-mint English, so the price doesn't apply`,
    b.basics > 0 && `${b.basics === 1 ? "1 basic land" : `${b.basics} basic lands`}; review each printing, including premium versions`,
  ].filter(Boolean);
  return <section aria-label="Buylist references">
    <h2>Buylist references</h2>
    {b.copies === 0
      ? <p>None of this deck's cards are real copies in your collection, so there's nothing to price for selling.</p>
      : <p>{b.offered_copies > 0 ? `A dated price for ${b.offered_copies} of your ${copies(b.copies)}` : `No buylist price for any of your ${copies(b.copies)}`}.
          <span className="dim"> {b.provider}, {shortDate(b.date)}: prices for near-mint copies, not a confirmed sale or an offer from your stores.</span>
        </p>}
    <p className="dim small">Review cards individually before estimating saleable cash. Separate ordinary basics and bulk; check premium printings, quantity limits, shipping, fees and final condition grading. These prices are not added into a resale total.</p>
    {notes.length > 0 && <p className="dim small">{notes.join("; ")}.</p>}
    {b.cards.length > 0 && <Details label="Prices by printing">
      <ul className="buylist-cards">{b.cards.map((c) => <li key={`${c.name}-${c.set_code}-${c.collector_number}-${c.finish}`}>
        {c.qty} {c.name} <span className="dim">({c.set_code?.toUpperCase()} {c.collector_number}{c.finish !== "nonfoil" ? `, ${c.finish}` : ""})</span>: <span className="num">{usd(c.offer_usd)}</span>{c.qty > 1 ? " each" : ""}{c.basic ? <span className="dim"> (basic land; review this printing)</span> : null}
      </li>)}</ul>
    </Details>}
  </section>;
}

export function DeckPrices({ singles, printings, sealed, precon = false, pasted = false, ownership, buylist }: { singles: SinglesValue | undefined; printings?: PrintingsValue | null; sealed?: SealedPrice | null; precon?: boolean; pasted?: boolean; ownership?: DeckView["ownership"]; buylist?: BuylistValue | null }) {
  return <>
  {buylist && <BuylistReferences b={buylist} />}
  <section aria-label="Deck market value">
    <h2>Market value (estimate)</h2>
    {precon && <p>Sealed deck: {sealed ? <><a href={sealed.url} target="_blank" rel="noreferrer">{usd(sealed.usd)}</a>. {sealed.source}, {shortDate(sealed.price_date)} ({sealed.product_name})</> : "No price"}</p>}
    <BothTotals at={printings} cheapest={singles} pasted={pasted} />
    {ownership && <>
      <p className="dim small">Your part, at the cheapest printings:</p>
      <OwnershipValue o={ownership} />
    </>}
    <Details label="How market value is estimated">
      {precon && !sealed && <p>No matching sealed market price yet.</p>}
      {printings && <p>{printings.basis === "box"
        ? "At the box's printings: each card at its printing in the precon's own set, in that printing's usual finish (nonfoil when it comes that way); a card the set doesn't print, such as a basic from the main set, at its cheapest printing."
        : printings.basis === "shared"
          ? "At these printings: each card at the printing the list names, else at the owner's own copies when they share their collection, in each printing's finish; any other copy at its cheapest printing."
          : "At its printings: your real copies of each card, each at its own printing and finish (the deck's box first, each copy counted once), then the printing the imported list named for the rest. Copies with no printing of their own, proxies and cards the list names none for, count at their cheapest printing. A printing with no price in its finish counts as without a price."}</p>}
      <p>At the cheapest printings: each card at its cheapest eligible nonfoil paper printing, what the list costs to put together. A deck can cost far more at its printings than at the cheapest.</p>
      <p>Both include commanders, basics and cards played as proxies, and exclude sideboards. Condition and language aren't priced. Market references aren't store quotes or resale offers{buylist ? ", and separate from the buylist references above" : ""}.</p>
    </Details>
  </section>
  </>;
}
