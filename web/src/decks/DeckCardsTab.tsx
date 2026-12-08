// The deck page's Cards tab (SPEC 1b and 0b; boards Deck and PhoneDeck): every list control in view
// (Show, View, Group by, Sort, the total and Copy the list), the type bar that jumps to a group,
// and collapsible groups with their count and price.
import { useMemo, useState, type ReactNode } from "react";
import { type DeckEntry, type DeckView, type LinePrice } from "../api";
import { artCredits } from "../components/ArtPanel";
import { CardHover } from "../components/CardRef";
import { RatingMark, ratingWords } from "../components/RatingMark";
import { Crop } from "../components/Crop";
import { RESERVE_LIST_MEANS } from "../components/ReserveList";
import { Button, CardImage, CopyButton, EmptyState, Segmented } from "../components/ui";
import { cardGroups, cardRows, copiesShown, copyChip, copyKinds, priceOf, rowPriceDates, showCounts, shownText, stackColumns, type CardGroupBy, type CardRow, type CardShow, type CardSort } from "./cardList";
import { printingLabel } from "./priceList";
import "./cards-tab.css";
import { shortDate, usd } from "@yama/core";

export type CardView = "pictures" | "stacks" | "list" | "table";

/** Which printings a line's price at its printings counts: "UNF 235, foil", "the cheapest",
 *  "UNF 235, foil and 29 at the cheapest", or "3 printings". */
export function linePrintings(p: LinePrice): string {
  const one = (x: LinePrice["printings"][number]) => `${printingLabel(x)}${x.finish !== "nonfoil" ? `, ${x.finish}` : ""}`;
  const partial = p.unpriced ? `, ${p.unpriced} without a price` : "";
  if (!p.printings.length) return `the cheapest${partial}`;
  if (p.printings.length === 1) return `${one(p.printings[0]!)}${p.cheapest_copies ? ` and ${p.cheapest_copies} at the cheapest` : ""}${partial}`;
  return `${p.printings.length + (p.cheapest_copies ? 1 : 0)} printings${partial}`;
}

/** A choice kept on this device (the layout you like), read safely. */
function stored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}
function keep(key: string, v: string) {
  try {
    localStorage.setItem(key, v);
  } catch {
    // Storage blocked: the choice lasts for this page.
  }
}


const copies = (n: number) => (n === 1 ? "1 card" : `${n} cards`);

const VIEW_NAME: Record<CardView, string> = { pictures: "Pictures", stacks: "Stacks", list: "List", table: "Table" };

export function useCardControls() {
  const [show, setShow] = useState<CardShow>("all");
  const [view, setViewState] = useState<CardView>(() => stored("yama.deck.view", ["pictures", "stacks", "list", "table"] as const, typeof window !== "undefined" && window.matchMedia?.("(min-width: 900px)").matches ? "pictures" : "list"));
  const [groupBy, setGroupState] = useState<CardGroupBy>(() => stored("yama.deck.group", ["type", "mv", "none"] as const, "type"));
  const [sort, setSortState] = useState<CardSort>(() => stored("yama.deck.sort", ["mv", "name", "price"] as const, "mv"));
  return {
    show,
    setShow,
    view,
    setView: (v: CardView) => (keep("yama.deck.view", v), setViewState(v)),
    groupBy,
    setGroupBy: (v: CardGroupBy) => (keep("yama.deck.group", v), setGroupState(v)),
    sort,
    setSort: (v: CardSort) => (keep("yama.deck.sort", v), setSortState(v)),
  };
}

export function DeckCardsTab({
  deck,
  controls,
  outAt,
  atBracket,
  status,
  onOpen,
  plain = false,
  valueShown = false,
}: {
  deck: Pick<DeckView, "cards" | "ownership">;
  controls: ReturnType<typeof useCardControls>;
  /** Cards going out at the bracket being previewed. */
  outAt: ReadonlySet<string>;
  atBracket: number | null;
  /** Where your copies are, or that you need it (the list view's second line). */
  status: (e: DeckEntry) => ReactNode;
  onOpen: (oracleId: string) => void;
  /** A list that belongs to no account (the Check a deck page), or an account with no collection:
   *  nothing about owning its cards, so no Show filter, no "Need" chips and no Copy column. */
  plain?: boolean;
  /** The page already shows the whole deck's price with its source and date (the deck page's
   *  Value tile), so the total isn't repeated here while the whole deck is showing. */
  valueShown?: boolean;
}) {
  const { setShow, view, setView, groupBy, setGroupBy, sort, setSort } = controls;
  const show: CardShow = plain ? "all" : controls.show;
  const rows = useMemo(() => cardRows(deck.cards), [deck.cards]);
  const counts = showCounts(rows);
  const groups = useMemo(() => cardGroups(rows, show, groupBy, sort), [rows, show, groupBy, sort]);
  const total = priceOf(rows, show);
  // Your deck's own printings have their own prices (not the Check a deck page's pasted list),
  // shown for the whole deck: a filter's copies aren't split by printing.
  const ownPrinting = show === "all" && rows.some((r) => r.entry.at_printings !== undefined);
  // A phone keeps the layout, grouping and sort behind one "View" button, so the cards start
  // near the top; a laptop shows them all (cards-tab.css).
  const [viewOpen, setViewOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      return new Set((localStorage.getItem("yama.deck.collapsed") ?? "").split("|").filter(Boolean));
    } catch {
      return new Set();
    }
  });
  const toggle = (id: string) => {
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setCollapsed(next);
    try {
      localStorage.setItem("yama.deck.collapsed", [...next].join("|"));
    } catch {
      // Storage blocked: the choice lasts for this page.
    }
  };
  const typeBar = groupBy === "type" && show === "all" ? groups : [];
  const artists = view === "list" ? groups.flatMap((g) => (collapsed.has(g.id) ? [] : g.rows.map((r) => (r.entry.card?.image_art_crop ? r.entry.card.artist : null)))) : [];
  const empty =
    show === "need" ? "Nothing to get. Every card is a real copy or a proxy." : show === "proxy" ? "No proxies in this list." : "No cards in this list yet.";

  // A stack shows only the name bar, so its chip is short ("Out"); the card's label says the rest.
  const chip = (r: CardRow, short = false) => {
    if (outAt.has(r.entry.name)) return <span className="card-chip out">{short ? "Out" : `Out at Bracket ${atBracket}`}</span>;
    if (plain) return null;
    const c = copyChip(r, show);
    return c ? <span className={`card-chip ${c.tone}`}>{c.text}</span> : null;
  };
  // A card Wizards won't reprint says so in every view but the stacks (their name bars have no
  // room; the card's label says it there).
  const rl = (r: CardRow) => (r.entry.card?.reserved === true ? <span className="card-chip rl" title={RESERVE_LIST_MEANS}>Reserve List</span> : null);
  // Each card's price has its own date: the line names the range, and an older one its own day.
  const { oldest, newest } = rowPriceDates(rows);
  const priceLine = newest
    ? `TCGplayer market via Scryfall, ${oldest && oldest !== newest ? `${shortDate(oldest)} to ` : ""}${shortDate(newest)}`
    : `TCGplayer market via Scryfall, ${shortDate(deck.ownership.price_date) || "date unknown"}`;
  const older = (r: CardRow) => {
    const d = r.entry.cheapest_printing?.date;
    return d && newest && d < newest ? shortDate(d) : null;
  };
  // A line at its printings names its own date when it's older than the newest of the deck's
  // prices (both totals), as a cheapest price older than the rest does.
  const newestOfAll = [newest, ...rows.map((r) => r.entry.at_printings?.date)].filter((d): d is string => !!d).sort().at(-1) ?? null;
  const olderAt = (r: CardRow) => {
    const d = r.entry.at_printings?.date;
    return d && newestOfAll && d < newestOfAll ? shortDate(d) : null;
  };
  const label = (r: CardRow) => {
    const n = copiesShown(r, show);
    return `${n > 1 ? `${n} ` : ""}${r.entry.name}${r.need && !plain ? `, need ${r.need}` : ""}${r.proxy && !r.real ? ", proxy" : ""}${outAt.has(r.entry.name) ? `, out at Bracket ${atBracket}` : ""}${r.entry.card?.reserved === true ? ", Reserve List" : ""}${ratingWords(r.entry.card?.rating)}`;
  };

  return (
    <div className="cards-tab">
      <div className={`cards-controls${viewOpen ? " is-open" : ""}`}>
        <div className="cards-controls-row">
          {!plain && <Segmented<CardShow> as="span" compact
            label="Show"
            value={show}
            onChange={setShow}
            options={[
              ["all", <>Whole deck <span className="num">{counts.all}</span></>],
              ["need", <>Still need <span className="num">{counts.need}</span></>],
              ["proxy", <>Proxies <span className="num">{counts.proxy}</span></>],
            ]}
          />}
          <Button className="phone-only cards-view-toggle" aria-expanded={viewOpen} onClick={() => setViewOpen(!viewOpen)}>
            View: {VIEW_NAME[view]}
          </Button>
          <Segmented<CardView> as="span" compact className="cards-fold" label="View" value={view} onChange={setView} options={[["pictures", "Pictures"], ["stacks", "Stacks"], ["list", "List"], ["table", "Table"]]} />
          {/* No total for a view with no cards: "No price" there would read as unknown, not nothing. */}
          {groups.length > 0 && !(valueShown && show === "all") && (
            <span className="cards-total">
              <b className="num">{total.usd != null ? usd(total.usd) : "No price"}</b>
              <span className="dim">At the cheapest printings. {total.unpriced ? `${copies(total.unpriced)} without a price. ` : ""}{priceLine}</span>
            </span>
          )}
          <CopyButton text={shownText(rows, show)} label="Copy the list" className="cards-copy" />
        </div>
        <div className="cards-controls-row cards-fold">
          <span className="cards-control-label">
            <span aria-hidden="true">Group by</span>
            <Segmented<CardGroupBy> as="span" compact label="Group by" value={groupBy} onChange={setGroupBy} options={[["type", "Type"], ["mv", "Mana value"], ["none", "None"]]} />
          </span>
          <span className="cards-control-label">
            <span aria-hidden="true">Sort</span>
            <Segmented<CardSort> as="span" compact label="Sort" value={sort} onChange={setSort} options={[["mv", "Mana value"], ["name", "Name"], ["price", "Price"]]} />
          </span>
        </div>
      </div>

      {typeBar.length > 1 && (
        <nav className="type-bar" aria-label="Jump to a card type">
          <span className="type-bar-track" aria-hidden="true">
            {typeBar.map((g, i) => (
              <span key={g.id} style={{ flexGrow: g.count, background: `var(--type-${i % 8})` }} />
            ))}
          </span>
          <span className="type-bar-links">
            {typeBar.map((g, i) => (
              <a key={g.id} href={`#${g.id}`}>
                <span className="type-bar-dot" style={{ background: `var(--type-${i % 8})` }} aria-hidden="true" />
                {g.title} <span className="dim num">{g.count}</span>
              </a>
            ))}
          </span>
        </nav>
      )}

      {groups.length === 0 && <EmptyState variant="boxed">{empty}</EmptyState>}

      {view === "stacks" ? <div className="cards-stacks">{groups.map(group)}</div> : groups.map(group)}
      {artists.some(Boolean) && <p className="cards-credits dim">{artCredits(artists)}</p>}
    </div>
  );

  function group(g: (typeof groups)[number]) {
    const open = !collapsed.has(g.id);
    return (
      <section key={g.id} id={g.id} className="cards-group" aria-labelledby={`${g.id}-h`}>
        <h2 className="cards-group-head" id={`${g.id}-h`}>
          <Button aria-expanded={open} onClick={() => toggle(g.id)}>
            <span className="cards-group-title">{g.title}</span>
            <span className="dim num">{g.count}</span>
            <span className="cards-group-price dim num">
              {g.usd != null ? usd(g.usd) : ""}
              {g.unpriced ? `${g.usd != null ? ", " : ""}${g.unpriced} without a price` : ""}
            </span>
            <svg className="cards-group-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </Button>
        </h2>
        {open && view === "pictures" && (
          <div className="cards-pictures">
            {g.rows.map((r) => (
              <Button key={r.key} className="cards-picture" onClick={() => onOpen(r.entry.oracle_id)} aria-label={label(r)}>
                <CardHover name={r.entry.name} oracleId={r.entry.oracle_id} image={r.entry.card?.image_normal}>
                  <CardImage src={r.entry.card?.image_normal} name={r.entry.name} />
                </CardHover>
                {copiesShown(r, show) > 1 && <span className="qty-badge num">×{copiesShown(r, show)}</span>}
                {chip(r)}
                {rl(r)}
                <RatingMark className="cards-picture-rating" mark={r.entry.card?.rating} rank={r.entry.card?.edhrec_rank} />
              </Button>
            ))}
          </div>
        )}
        {open && view === "stacks" && (
          <div className="cards-stack-cols">
            {stackColumns(g.rows).map((col, i) => (
              <div key={i} className="cards-stack">
                {col.map((r) => (
                  // A marked card shows a strip under its name bar for the marks (cards-tab.css).
                  <Button key={r.key} className={copiesShown(r, show) > 1 || chip(r, true) ? "cards-stack-card is-marked" : "cards-stack-card"} onClick={() => onOpen(r.entry.oracle_id)} aria-label={label(r)}>
                    <CardImage src={r.entry.card?.image_normal} name={r.entry.name} />
                    <span className="cards-stack-marks">
                      {copiesShown(r, show) > 1 && <span className="qty-badge num">×{copiesShown(r, show)}</span>}
                      {chip(r, true)}
                    </span>
                  </Button>
                ))}
              </div>
            ))}
          </div>
        )}
        {open && view === "list" && (
          <div className="cards-rows">
            {g.rows.map((r) => (
              <Button key={r.key} className="cards-row" onClick={() => onOpen(r.entry.oracle_id)}>
                <Crop src={r.entry.card?.image_art_crop} size="sm" />
                <span className="cards-row-text">
                  <span className="cards-row-name">
                    {copiesShown(r, show) > 1 ? `${copiesShown(r, show)} ` : ""}
                    <CardHover name={r.entry.name} oracleId={r.entry.oracle_id} image={r.entry.card?.image_normal} />
                  </span>
                  {/* The chip sits under the name, not beside it, so the name keeps the row's width. */}
                  <span className="cards-row-sub">
                    {chip(r)}
                    {rl(r)}
                    {status(r.entry)}
                    <RatingMark mark={r.entry.card?.rating} rank={r.entry.card?.edhrec_rank} />
                  </span>
                </span>
                <span className="cards-row-price dim num">{r.entry.cheapest_usd != null ? usd(r.entry.cheapest_usd * copiesShown(r, show)) : "No price"}</span>
              </Button>
            ))}
          </div>
        )}
        {open && view === "table" && (
          <div className="cards-table-wrap">
            <table className="cards-table">
              <thead>
                <tr>
                  <th scope="col">Card</th>
                  <th scope="col">Mana value</th>
                  {!plain && <th scope="col">Copy</th>}
                  <th scope="col">Cheapest printing</th>
                  <th scope="col">Rating</th>
                  <th scope="col" className="num">{ownPrinting ? "At the cheapest" : "Price"}</th>
                  {ownPrinting && <th scope="col" className="num">At its printing</th>}
                </tr>
              </thead>
              <tbody>
                {g.rows.map((r) => {
                  const n = copiesShown(r, show);
                  const p = r.entry.cheapest_printing;
                  return (
                    <tr key={r.key}>
                      <td>
                        <Button className="cards-table-name" onClick={() => onOpen(r.entry.oracle_id)}>
                          {n > 1 ? `${n} ` : ""}
                          <CardHover name={r.entry.name} oracleId={r.entry.oracle_id} image={r.entry.card?.image_normal} />
                        </Button>
                        {rl(r) && <> {rl(r)}</>}
                      </td>
                      <td className="num">{r.type === "Lands" ? "" : r.mv}</td>
                      {!plain && <td>{outAt.has(r.entry.name) ? chip(r) : copyKinds(r, show)}</td>}
                      <td className="dim">
                        {p ? (
                          <a href={`https://scryfall.com/card/${encodeURIComponent(p.set_code)}/${encodeURIComponent(p.collector_number)}`} target="_blank" rel="noreferrer">
                            {p.set_name} ({printingLabel(p)})
                          </a>
                        ) : null}
                      </td>
                      <td>
                        <RatingMark mark={r.entry.card?.rating} rank={r.entry.card?.edhrec_rank} />
                      </td>
                      <td className="num">
                        {r.entry.cheapest_usd != null ? usd(r.entry.cheapest_usd * n) : <span className="dim">No price</span>}
                        {older(r) && <span className="dim cards-older"> {older(r)}</span>}
                      </td>
                      {ownPrinting && (
                        <td className="num">
                          {r.entry.at_printings ? (
                            <>
                              {r.entry.at_printings.usd != null ? usd(r.entry.at_printings.usd) : <span className="dim">No price</span>}
                              <span className="dim cards-older"> {linePrintings(r.entry.at_printings)}{olderAt(r) ? `, ${olderAt(r)}` : ""}</span>
                            </>
                          ) : null}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    );
  }
}
