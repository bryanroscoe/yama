// Someone's shared deck (`/d/<token>`), drawn as the deck's own page is (Bryan, 30 Dec 2026: "I
// really want the public commander pages to look a lot more like the private commander pages"):
// the same hero, tiles, card views and Stats tab, from the parts of the deck its owner shares.
// Open to everyone. What needs the deck's owner (editing, plans, history, copies owned) isn't here.
import { fmtDate, percent } from "@yama/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router";
import { publicOrigin, shareUrl, type DeckAnalysis, type DeckView } from "../api";
import { ArtPanel, artCredit } from "../components/ArtPanel";
import { bracketName } from "../components/Bracket";
import { CopyButton } from "../components/CopyButton";
import { DeckExport } from "../components/DeckExport";
import { DeckPrices } from "../components/DeckPrices";
import { MenuSeparator, MoreMenu } from "../components/MoreMenu";
import { LoadFailed, queryFailure, RefreshFailed } from "../components/QueryError";
import { PageTabs } from "../components/SectionTabs";
import { StandIn } from "../components/StandIn";
import { useScrollToHash } from "../components/useScrollToHash";
import { BackLink, Button, ButtonLink, Details, Pips, StatusPill } from "../components/ui";
import { DeckCardsTab, useCardControls } from "../decks/DeckCardsTab";
import { Paragraphs } from "../decks/DeckDescription";
import { valueTile } from "../decks/DeckHeader";
import { ColorSection, CombosPanel, CommanderRecordSection, CurveSection, FlagsSection, PowerSection, ThemesSection } from "../decks/DeckStatsTab";
import { SampleHand } from "../decks/SampleHand";
import { WhyBracketPanel } from "../decks/WhyBracket";
import { CardSheet } from "../pages/Cards";
import { heroTitleSize } from "../pages/Decks";
import { usePageTitle } from "../pageTitle";
import { asDeckView, cameFrom, useOwnDeck, useSharedDeck, type SharedConfiguration, type SharedDeck as Deck, type Simulated } from "./data";
import "../pages/decks.css";
import "./shared.css";

const NO_CARDS: ReadonlySet<string> = new Set();

export function SharedDeck() {
  const { token = "" } = useParams();
  const deck = useSharedDeck(token);
  usePageTitle(deck.data?.name);
  if (queryFailure(deck) === "page")
    return (
      <main className="page">
        <LoadFailed query={deck} notHere="This deck isn't shared. Its link may have changed, or its owner made it private." />
      </main>
    );
  if (!deck.data) return <StandIn kind="detail" />;
  return <DeckPage deck={deck.data} query={deck} token={token} />;
}

function DeckPage({ deck: d, query, token }: { deck: Deck; query: ReturnType<typeof useSharedDeck>; token: string }) {
  const { state } = useLocation();
  const [search] = useSearchParams();
  const own = useOwnDeck(d.token);
  const view = useMemo(() => asDeckView(d), [d]);
  const controls = useCardControls();
  const [open, setOpen] = useState<string | null>(null);
  const [goldfish, setGoldfish] = useState(false);
  const [exporting, setExporting] = useState(false);
  // Another list of the deck: a sheet opened on the one just left closes with it.
  const shownToken = useRef(token);
  useEffect(() => {
    if (shownToken.current === token) return;
    shownToken.current = token;
    setOpen(null);
    setGoldfish(false);
    setExporting(false);
  }, [token]);
  useScrollToHash(true);

  const tab = search.get("tab") === "stats" ? "stats" : "cards";
  const tabHref = (t: string) => `/d/${encodeURIComponent(token)}${t === "stats" ? "?tab=stats" : ""}`;
  const v = d.validation;
  const a = d.analysis;
  const commanders = view.cards.filter((e) => e.board === "commander");
  const commander = commanders.find((e) => e.card?.image_art_crop)?.card;
  const images = useMemo(() => new Map(view.cards.map((c) => [c.name, c.card?.image_small ?? c.card?.image_normal ?? null])), [view]);
  const inDeck = useMemo(() => new Set(view.cards.map((c) => c.name)), [view]);
  const openByName = (name: string) => {
    const hit = view.cards.find((c) => c.name === name);
    if (hit) setOpen(hit.oracle_id);
  };
  const profile = d.handle ? `/u/${encodeURIComponent(d.handle)}` : null;
  const back = cameFrom(state) ?? (profile ? { to: profile, text: `@${d.handle}` } : { to: "/decks/browse", text: "Browse" });
  const copyHref = `/decks/import?shared=${encodeURIComponent(d.token)}`;

  return (
    <main className="deck-page shared-deck">
      <ArtPanel as="header" className="deck-hero" art={commander?.image_art_crop} artist={commander?.artist} wash="bottom" toGround credit={false}>
        <BackLink to={back.to} text={back.text} onArt />
        {commander && (
          <span className="hero-credit">
            <span className="hero-credit-card">{commander.name}. </span>
            {artCredit(commander.artist)}.
          </span>
        )}
        <div className="hero-inner">
          <div className="hero-text">
            <span className="hero-sub">
              <Pips identity={v.color_identity} />
              <span>{commanders.map((e) => e.name).join(" and ") || "No commander set"}</span>
            </span>
            <h1 className={`hero-title${heroTitleSize(d.name)}`} title={d.name.length > 28 ? d.name : undefined}>{d.name}</h1>
            <span className="hero-status">
              <StatusPill tone={v.ok ? "good" : "bad"}>{v.ok ? "Commander-legal" : "Not legal yet"}</StatusPill>
              <span>
                {profile && <>By <Link to={profile} className="hero-by">@{d.handle}</Link>. </>}
                Updated {fmtDate(d.updated_at)}
              </span>
            </span>
          </div>
          <div className="wide-only"><Tiles view={view} analysis={a} hrefFor={tabHref} state={state} /></div>
        </div>
      </ArtPanel>

      <div className="page deck-body" inert={query.isPlaceholderData} aria-busy={query.isPlaceholderData}>
        <RefreshFailed query={query} what="this deck" />
        <div className="phone-only"><Tiles view={view} analysis={a} hrefFor={tabHref} state={state} /></div>
        <div className="deck-actionbar">
          <div className="deck-actions" role="toolbar" aria-label="Deck actions">
            {own && <ButtonLink variant="primary" to={`/decks/${own.id}`}>Open your deck</ButtonLink>}
            <ButtonLink variant={own ? "secondary" : "primary"} to={copyHref}>Save a copy</ButtonLink>
            <CopyButton text={shareUrl(d.token)} label="Copy link" />
            <MoreMenu title={d.name}>
              <Button onClick={() => setGoldfish(true)}>Sample hand</Button>
              <Button onClick={() => setExporting(true)}>Copy or export</Button>
              {profile && <Link to={profile}>More decks by @{d.handle}</Link>}
              <Link to="/decks/browse">Browse public decks</Link>
              <MenuSeparator />
              <a href={`${publicOrigin()}/d/${encodeURIComponent(d.token)}/report`} rel="nofollow">Report this deck</a>
            </MoreMenu>
          </div>
          {d.configurations.length > 1 && <Lists lists={d.configurations} token={token} state={state} />}
        </div>
        {!v.ok && v.errors.length > 0 && <ul className="small deck-errors">{v.errors.map((e) => <li key={e}>{e}</li>)}</ul>}
        {d.description?.trim() && (
          <section className="deck-about" aria-labelledby="shared-about">
            <div className="deck-about-head"><h2 id="shared-about">About this deck</h2></div>
            <Paragraphs text={d.description} />
          </section>
        )}

        {goldfish && <SampleHand deck={view} art={commander?.image_art_crop ?? null} artist={commander?.artist ?? null} onClose={() => setGoldfish(false)} />}
        {exporting && <DeckExport deck={view} shared onClose={() => setExporting(false)} />}

        <PageTabs tabs={[{ id: "cards", label: "Cards", note: v.total }, { id: "stats", label: "Stats" }]} current={tab} hrefFor={tabHref} state={state} label="Deck sections" />

        {tab === "cards" && (
          <div className="cards-layout">
            <DeckCardsTab deck={view} controls={controls} outAt={NO_CARDS} atBracket={null} status={() => null} onOpen={setOpen} plain valueShown />
            <WhyBracketPanel deck={view} result={d.check} power={a} statsHref={tabHref("stats")} at={null} outAt={NO_CARDS} onCard={openByName}>
              <p className="why-bracket-source dim">
                {d.bracket != null ? "The bracket is the one its owner declares. " : ""}
                {d.check && <>Combos and flags from <a href="https://commanderspellbook.com/" target="_blank" rel="noreferrer">Commander Spellbook</a>.</>}
              </p>
            </WhyBracketPanel>
          </div>
        )}

        {tab === "stats" && (
          <section className="deck-stats-tab" aria-label="Stats">
            <PowerSection deckId="" versionId={null} cards={view.cards} images={images} inDeck={inDeck} onCard={openByName} given={a} shared />
            {d.commander_record && <CommanderRecordSection record={d.commander_record} />}
            <div className="stats-pair">
              <CurveSection deck={view} />
              <ColorSection cards={view.cards} />
            </div>
            {a && a.themes.length > 0 && <ThemesSection analysis={a} images={images} inDeck={inDeck} onCard={openByName} />}
            <CombosPanel result={d.check} images={images} inDeck={inDeck} onCard={openByName} />
            <FlagsSection deck={view} onCard={openByName} />
            {d.simulated && <SimulatedPanel sim={d.simulated} />}
            <div className="stats-panel stats-value" id="deck-value">
              <DeckPrices singles={view.singles_value} printings={view.printings_value} />
            </div>
            {(v.warnings.length > 0 || !!v.prerelease?.length) && (
              <section className="stats-panel" aria-labelledby="shared-legal">
                <h2 id="shared-legal" className="stats-h">{v.ok ? "Legal, with warnings" : "Not legal yet"}</h2>
                <ul className="stats-list">
                  {v.warnings.map((w) => <li key={w}>{w}</li>)}
                  {v.prerelease?.map((p) => <li key={p}>{p}</li>)}
                </ul>
              </section>
            )}
          </section>
        )}
        {open && <CardSheet key={open} oracleId={open} onClose={() => setOpen(null)} readOnly hit={view.cards.find((c) => c.oracle_id === open)?.card ?? undefined} />}
      </div>
    </main>
  );
}

/** The hero's tiles, as on the deck page; its Record tile is the owner's, so Power stands there. */
function Tiles({ view, analysis: a, hrefFor, state }: { view: DeckView; analysis: DeckAnalysis | null; hrefFor: (tab: string) => string; state: unknown }) {
  const value = valueTile(view);
  const measures = a ? `measures ${a.power_bracket}` : null;
  return (
    <div className="deck-head-tiles">
      <Link className="deck-head-tile" state={state} to={`${hrefFor("cards")}#why-bracket-head`}>
        <span className="deck-head-tile-label">Bracket</span>
        <b className="num">{view.bracket ?? "None"}</b>
        <span className="deck-head-tile-note">
          {view.bracket != null ? [bracketName(view.bracket), measures].filter(Boolean).join(", ") : ["Not declared", measures].filter(Boolean).join(", ")}
        </span>
      </Link>
      <Link className="deck-head-tile" state={state} to={`${hrefFor("stats")}#deck-value`}>
        <span className="deck-head-tile-label">Value</span>
        <b className="num">{value.big}</b>
        <span className="deck-head-tile-note">{value.note}</span>
      </Link>
      <Link className="deck-head-tile" state={state} to={hrefFor("stats")}>
        <span className="deck-head-tile-label">Power</span>
        <b className="num">{a ? a.power.toFixed(1) : "None"}</b>
        <span className="deck-head-tile-note">{a ? `Of 10, give or take ${a.margin.toFixed(1)}` : "Not worked out"}</span>
      </Link>
    </div>
  );
}

/** Which of the deck's shared lists this is, picked as on the deck page. */
function Lists({ lists, token, state }: { lists: SharedConfiguration[]; token: string; state: unknown }) {
  const current = lists.find((c) => c.token === token) ?? lists.find((c) => c.current);
  const item = (c: SharedConfiguration) => (
    <Link key={c.token} to={`/d/${encodeURIComponent(c.token)}`} state={state} aria-current={c.token === current?.token ? "page" : undefined}>{c.label}</Link>
  );
  const main = lists.filter((c) => !c.legacy);
  const older = lists.filter((c) => c.legacy);
  return (
    <div className="deck-list-picker">
      <span className="deck-list-picker-label" aria-hidden="true">List</span>
      <MoreMenu className="deck-list-picker-button" label={<span><span className="phone-only dim">List </span>{current?.label}</span>} title="Which list">
        {main.map(item)}
        {older.length > 0 && main.length > 0 && <MenuSeparator />}
        {older.length > 0 && <span className="more-menu-head">Older snapshots</span>}
        {older.map(item)}
      </MoreMenu>
    </div>
  );
}

/** The simulated games its owner shares: AI against AI, each list with its interval. */
export function SimulatedPanel({ sim: s }: { sim: Simulated }) {
  const range = (i: [number, number] | null) => (i ? `${Math.round(i[0] * 100)} to ${Math.round(i[1] * 100)}%` : "no interval");
  return (
    <section className="stats-panel" aria-labelledby="shared-sim">
      <h2 id="shared-sim" className="stats-h">Simulated games</h2>
      <p className="dim small shared-sim-note">
        AI against AI in a rules engine, not a forecast of games at a table. {s.difficulty} AI, {s.pod}-player pods, analyzed {fmtDate(s.analysed_at)}. Raw win rates with {Math.round(s.level)}% intervals; every list played the same pods.
      </p>
      <ul className="shared-sim-rows">
        {s.rows.map((r) => (
          <li key={r.label} aria-current={r.current ? "true" : undefined}>
            <span>{r.label}{r.current ? ", this list" : ""}</span>
            <b className="num">{r.win_rate == null ? "Not known" : percent(r.win_rate, 1)}</b>
            <span className="dim small num">{r.wins} of {r.games} games won, interval {range(r.interval)}</span>
            {r.caution && <span className="small shared-sim-caution">{r.caution}</span>}
          </li>
        ))}
      </ul>
      {s.differences.length > 0 && (
        <>
          <h3 className="combo-group-h">Paired differences</h3>
          <ul className="stats-list">
            {s.differences.map((x) => <li key={x.text}>{x.text}{x.caution && <span className="small shared-sim-caution"> {x.caution}</span>}</li>)}
          </ul>
        </>
      )}
      {!s.matches && <p className="dim small shared-sim-note">This deck's own cards differ from its plan's list, so it has no result here. The lists shown are ones whose cards match theirs.</p>}
      <Details label="Run details">
        <p>Engine {s.engine ?? "not recorded"}. Runner {s.runner ?? "not recorded"}. Card data {s.card_data ?? "not recorded"}. {s.games} games.</p>
      </Details>
    </section>
  );
}
