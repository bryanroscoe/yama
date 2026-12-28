import { SinglesAmount, singlesSourceLine } from "../components/DeckPrices";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { plural } from "@yama/core";
import { deckCounts, deckLogs, swapSource, swapStatus, type PlanDeck, type Swap } from "@yama/core/plan";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { api, type CollectionSummary, type DeckEntry, type DeckSummary, type DeckView } from "../api";
import { useMe } from "../auth";
import { AreaHead } from "../components/DeckTabs";
import { LoadFailed, queryFailure, RefreshFailed } from "../components/QueryError";
import { StandIn } from "../components/StandIn";
import { usePageTitle } from "../pageTitle";
import { BackLink, Button, ButtonLink, CardImage, EmptyState, ErrorText, Pips, StatusPill, toneOf } from "../components/ui";
import { pct } from "../lab/logic";
import { pairedFor, simShort, useRuns } from "../lab/paired";
import { outbox, useOutbox } from "../plan/outbox";
import { usePlan } from "../plan/store";
import { planView, type PlanView } from "../plan/view";
import "./decks.css";
import { ArtPanel, ArtCredits, artCredit } from "../components/ArtPanel";
import { BracketChips } from "../components/Bracket";
import { useDeckAnalysis } from "../decks/DeckAnalysis";
import { DeckStatsTab } from "../decks/DeckStatsTab";
import { DeckExport } from "../components/DeckExport";
import { ArchidektLink } from "../components/ArchidektLink";
import { DeckHistoryBody, HistoryTabNote } from "../components/DeckHistory";
import { DeckPlanTab } from "../decks/DeckPlanTab";
import { planTabNote } from "../decks/deckPlanHub";
import { PageTabs } from "../components/SectionTabs";
import { AskClaudeButton, AskClaudeSheet, useAskClaudeOffered } from "../advisor/AskClaude";
import { MenuSeparator, MoreMenu } from "../components/MoreMenu";
import { listProjects, projectsKey } from "../print/api";
import { ChangesBanner } from "../advisor/Changes";
import { CardSheet } from "./Cards";
import { CollectSheet } from "../decks/CollectSheet";
import { DeleteDeck, deleteWording } from "../decks/DeleteDeck";
import { NewConfiguration, ShareDeck, shareLabel } from "../decks/ShareDeck";
import { PublicDefaultBanner } from "../decks/PublicDefaultPrompt";
import { MythicSend, MythicSendButton } from "../bridges/mythic/MythicDeck";
import { copiesWhere } from "../decks/checkTargets";
import { groupConfigurations } from "../decks/configurations";
import { arrangeDecks, folderOf, foldersOf, isFiltered, readFilter, SORTS, writeFilter, type DeckFilter } from "../decks/deckIndex";
import { sortRate, usePreconRates, type PreconRate } from "../decks/preconRates";
import { confidenceMark } from "../lab/logic";
import { CLEARED, DeckIndexTools } from "../decks/DeckIndexTools";
import { DeckSettings } from "../decks/DeckSettings";
import { DeckAbout, EditDescription } from "../decks/DeckDescription";
import { Considering } from "../decks/Considering";
import { SwappableSpares } from "../decks/SwappableSpares";
import { DeckTiles, deckStatus, ListPicker, SavedListBar } from "../decks/DeckHeader";
import { DeckCardsTab, useCardControls } from "../decks/DeckCardsTab";
import { WhyBracket } from "../decks/WhyBracket";
import { boxBracket, bracketSwaps, SwapPanel } from "../decks/BracketSwaps";
import { usePlaygroupVariants } from "../decks/PlaygroupBuilds";
import { SampleHand } from "../decks/SampleHand";

/** "Own 87 of 100" (still short: warn) or "Own all 100" (good), and the phone tile's "Need 13" or
 *  "Complete". A proxy covers a card for play, so a deck of real cards and proxies is complete;
 *  the text then says how many are real and how many proxies: "90 real, 10 proxies". */
function ownership(owned: number | undefined, total: number, proxies = 0): { text: string; short: string; tone: "good" | "warn" } | null {
  if (owned === undefined) return null;
  const have = owned + proxies;
  const px = proxies === 1 ? "1 proxy" : `${proxies} proxies`;
  if (have >= total) {
    return proxies > 0
      ? { text: `${owned} real, ${px}`, short: "Complete", tone: "good" }
      : { text: `Own all ${total}`, short: "Complete", tone: "good" };
  }
  return {
    text: proxies > 0 ? `${owned} real, ${px}, need ${total - have}` : `Own ${owned} of ${total}`,
    short: `Need ${total - have}`,
    tone: "warn",
  };
}

/** "1 card", "100 cards": a deck tile's size when ownership isn't known. */
export function cardCount(n: number): string {
  return plural(n, "card");
}

/** A Commander deck is 100 cards with its commander. */
const FULL = 100;

/**
 * The first thing a deck tile's foot says. A list that isn't 100 cards says how far along it is
 * ("4 of 100 cards"), since "Need 4" would read as four cards from done. An account that keeps no
 * collection gets the plain size: nothing about owning cards until it owns one.
 */
export function tileStatus(d: Pick<DeckSummary, "acquisition_status" | "format" | "card_count" | "owned" | "proxies">, collects: boolean): { text: string; short: string; tone: "good" | "warn" | "bad" | null } {
  if (d.acquisition_status === "planned") return { text: "Planned deck", short: "Planned deck", tone: null };
  if (d.format === "commander" && d.card_count !== FULL) {
    const of = `${d.card_count} of ${FULL} cards`;
    return { text: of, short: of, tone: "bad" };
  }
  const own = collects ? ownership(d.owned, d.card_count, d.proxies ?? 0) : null;
  return own ?? { text: cardCount(d.card_count), short: cardCount(d.card_count), tone: null };
}

/**
 * Whether the account keeps a collection, from its summary (a copy or a proxy of anything) or,
 * until that is in, from `fallback` (what the decks on screen already say): an account with cards
 * never sees its "Need 3" turn up late and a new one never sees "Need 100" flash. A summary that
 * failed to load is not "owns nothing": the page then reads as it does for someone who collects.
 */
export function collectsFrom(summary: { data?: Pick<CollectionSummary, "copies" | "proxies">; isError: boolean }, fallback: boolean): boolean {
  if (summary.data) return summary.data.copies + (summary.data.proxies ?? 0) > 0;
  return summary.isError || fallback;
}

/** `collects` as above, and `known`: the summary itself has answered, so "no collection" is a fact and not a guess. */
function useCollects(fallback: boolean): { collects: boolean; known: boolean } {
  const summary = useQuery({ queryKey: ["collection-summary"], queryFn: ({ signal }) => api<CollectionSummary>("/api/collection/summary", { signal }) });
  return { collects: collectsFrom(summary, fallback), known: !!summary.data };
}

/** How many decks it takes before search, filters and sorting earn their room above the tiles. */
const TOOLS_FROM = 8;

/** A long deck name steps the hero title down, so three lines hold more of it. */
export function heroTitleSize(name: string): "" | " is-long" | " is-longer" {
  return name.length > 56 ? " is-longer" : name.length > 28 ? " is-long" : "";
}

/** "6 wins, 3 losses" from finished games with the deck, or "Not played yet". */
function record(d: Pick<DeckSummary, "games" | "wins" | "draws">): string | null {
  if (d.games === undefined) return null;
  if (!d.games) return "Not played yet";
  const wins = d.wins ?? 0;
  const draws = d.draws ?? 0;
  const losses = d.games - wins - draws;
  const parts = [`${wins} ${wins === 1 ? "win" : "wins"}`, `${losses} ${losses === 1 ? "loss" : "losses"}`];
  if (draws) parts.push(`${draws} ${draws === 1 ? "draw" : "draws"}`);
  return parts.join(", ");
}

export function DecksPage() {
  const decks = useQuery({ queryKey: ["decks"], queryFn: ({ signal }) => api<DeckSummary[]>("/api/decks", { signal }) });
  // "Start a deck" on a precon (older links to /decks?precon=…) opens the import page with its stock list.
  const [params, setParams] = useSearchParams();
  const precon = params.get("precon");
  // Folder, colors, bracket, search and sort (decks/deckIndex.ts), kept in the address.
  // By the address's own string, so a new params object for the same address isn't a new filter.
  const address = params.toString();
  const filter = useMemo(() => readFilter(new URLSearchParams(address)), [address]);
  const groups = useMemo(() => groupConfigurations(decks.data ?? []), [decks.data]);
  const mains = useMemo(() => groups.map((g) => g.main), [groups]);
  const folders = useMemo(() => foldersOf(mains), [mains]);
  const byPrecon = filter.sort === "precon";
  const rates = usePreconRates(byPrecon);
  const rateOf = (d: Pick<DeckSummary, "precon_id">): PreconRate | null => (d.precon_id ? rates.get(d.precon_id) ?? null : null);
  const shown = useMemo(() => arrangeDecks(groups, filter, (d) => (d.precon_id ? sortRate(rates.get(d.precon_id)) : null)), [groups, filter, rates]);
  // Offered once a deck reads as started from a precon (or while the address asks for it).
  const sorts = useMemo(() => SORTS.filter((s) => s.value !== "precon" || byPrecon || mains.some((d) => d.precon_id)), [mains, byPrecon]);
  const { collects } = useCollects(!!decks.data?.some((d) => (d.owned ?? 0) + (d.proxies ?? 0) > 0));
  if (precon) return <Navigate to={`/decks/import?precon=${encodeURIComponent(precon)}`} replace />;
  // Once shown the tools stay, so clearing a search doesn't take the box away mid-typing. A short
  // list is all on screen already: the tools wait until there are enough decks to need them.
  const tools = useRef(false);
  if (groups.length >= TOOLS_FROM || isFiltered(filter)) tools.current = true;
  const priceLine = singlesSourceLine(shown.map((g) => g.main.singles_value), shown.map((g) => g.main.printings_value));
  const none = decks.data?.length === 0;
  // The router moves the address before React renders it. One change is laid over the filter the
  // address holds now, not the one last rendered, so quick typing never drops a letter and a
  // second change never puts back what the first one changed.
  const change = (patch: Partial<DeckFilter>, typing = false) => {
    const now = new URLSearchParams(window.location.search);
    setParams(writeFilter(now, { ...readFilter(now), ...patch }), { replace: typing });
  };
  return (
    <main className="page">
      <AreaHead
        index
        title="Decks"
        action={
          // With no decks the empty state below carries the one primary button.
          <ButtonLink variant={none ? "outline" : "primary"} aria-label="Add a deck" to="/decks/import">
            <span className="wide-only">Add a deck</span>
            <span className="phone-only">Add</span>
          </ButtonLink>
        }
      />
      <ChangesBanner />
      <PublicDefaultBanner />
      <ErrorText error={decks.error} />
      {none && (
        <EmptyState
          action={
            <>
              <ButtonLink variant="primary" to="/decks/import">Add a deck</ButtonLink>
              <ButtonLink variant="outline" to="/lab?start=1">Start from a precon</ButtonLink>
            </>
          }
        >
          No decks yet. Paste a list from anywhere, or start from a precon you own.
        </EmptyState>
      )}
      {decks.data && tools.current && (
        <DeckIndexTools filter={filter} onChange={change} folders={folders} hasUnfiled={mains.some((d) => folderOf(d) === null)} shown={shown.length} total={groups.length} sorts={sorts} />
      )}
      {byPrecon && shown.length > 0 && (
        <p className="small dim deck-tiles-note">
          By the model win rate of the stock precon each deck was started from, as the Precons table rates it, not of your own list. Decks not started from a rated
          precon, or from one the simulator can't judge, are last.
        </p>
      )}
      {groups.length > 0 && shown.length === 0 && (
        <EmptyState variant="boxed" action={<Button onClick={() => change(CLEARED)}>Clear filters</Button>}>
          No decks match.
        </EmptyState>
      )}
      {/* Sorted by record, every tile shows its record, on a phone too. */}
      <ul className={`deck-tiles${filter.sort === "record" ? " by-record" : ""}`}>
        {/* Configurations and bracket builds live on the deck's own page, not under its tile. */}
        {shown.map(({ main }) => (
          <li key={main.id}>
            {/* The folder shows on each tile unless the list is already down to one folder. */}
            <DeckTile d={main} folder={filter.folder === null ? folderOf(main) : null} collects={collects} precon={byPrecon ? rateOf(main) : null} />
          </li>
        ))}
      </ul>
      {/* The tiles show amounts only; where they come from and their dates are said once, here. */}
      {priceLine && <p className="small dim deck-tiles-prices">{priceLine}</p>}
      {!!decks.data?.some((d) => d.commander_image) && (
        <ArtCredits artists={decks.data.filter((d) => d.commander_image).map((d) => d.commander_artist)} />
      )}
    </main>
  );
}

const SHARED_LABEL: Record<string, string> = { link: "Link only", public: "Public" };

function DeckTile({ d, folder = null, collects, precon = null }: { d: DeckSummary; folder?: string | null; collects: boolean; precon?: PreconRate | null }) {
  const status = tileStatus(d, collects);
  const played = record(d);
  return (
    <Link to={`/decks/${d.id}`} className="deck-tile">
      {/* One credit line for every tile's art sits under the grid. */}
      <ArtPanel art={d.commander_image} artist={d.commander_artist} wash="bottom" empty={!d.commanders.length} credit={false}>
        <Pips identity={d.color_identity} />
        <span className="deck-tile-name">{d.name}</span>
        <span className="deck-tile-meta deck-tile-cmdr">{d.commanders.join(" and ") || "No commander set"}</span>
        {(d.bracket != null || d.estimate) && (
          <span className="deck-tile-meta deck-tile-bracket">
            <BracketChips declared={d.bracket} estimate={d.estimate} />
          </span>
        )}
        {d.singles_value && <span className="deck-tile-meta num"><SinglesAmount value={d.singles_value} at={d.printings_value} /></span>}
        <span className="deck-tile-foot num">
          {status.tone ? (
            <span className={`deck-own ${status.tone}`}>
              <span className="wide-only">{status.text}</span>
              <span className="phone-only">{status.short}</span>
            </span>
          ) : (
            <span>{status.text}</span>
          )}
          {played && <span className="deck-record">{played}</span>}
          {precon && (
            <span className="deck-precon-rate" title={`${precon.name}, stock list: ${pct(precon.rate, 1)} model win rate in 4-player pods, ${plural(precon.games, "simulated game")}`}>
              Precon {pct(precon.rate, 1)}
              {confidenceMark(precon.confidence) && `, ${confidenceMark(precon.confidence)}`}
            </span>
          )}
          {folder && <span className="deck-folder">In {folder}</span>}
          {SHARED_LABEL[d.visibility] && <span className="deck-shared">{SHARED_LABEL[d.visibility]}</span>}
        </span>
      </ArtPanel>
    </Link>
  );
}

export function DeckPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  // Switching to another configuration of the same deck keeps this one on screen until the
  // other arrives, instead of an empty page; everything but the switcher is inert meanwhile
  // (the hero's actions, the whole body, the action bar), so nothing acts on the deck just left.
  const deck = useQuery({
    queryKey: ["deck", id],
    queryFn: ({ signal }) => api<DeckView>(`/api/decks/${id}`, { signal }),
    placeholderData: (prev) => (prev?.configurations.some((c) => c.id === id) ? prev : undefined),
  });
  usePageTitle(deck.data?.name);
  const prefetch = (other: string) => void qc.prefetchQuery({ queryKey: ["deck", other], queryFn: ({ signal }) => api<DeckView>(`/api/decks/${other}`, { signal }), staleTime: 30_000 });
  const decks = useQuery({ queryKey: ["decks"], queryFn: ({ signal }) => api<DeckSummary[]>("/api/decks", { signal }) });
  const printProjects = useQuery({ queryKey: projectsKey, queryFn: ({ signal }) => listProjects(signal), staleTime: 60_000, retry: false });
  const cards = useCardControls();
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [goldfish, setGoldfish] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [archidekt, setArchidekt] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [mythic, setMythic] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [asking, setAsking] = useState(false);
  const [describing, setDescribing] = useState(false);
  const askOffered = useAskClaudeOffered();
  // "?collect=1": the end of a deck import offers to add its cards to the collection.
  const [search, setSearch] = useSearchParams();
  // The deck's sections are tabs (design/tokens.md, rule 4; deck page SPEC): Cards at /decks/:id,
  // Stats and History at /decks/:id/stats and /history, so links and Back land on the same tab.
  const { pathname } = useLocation();
  const tab = (["stats", "plan", "history"] as const).find((t) => pathname.endsWith(`/${t}`)) ?? "cards";
  const tabHref = (t: string) => `/decks/${id}${t === "cards" ? "" : `/${t}`}${search.size ? `?${search}` : ""}`;
  const offer = search.get("collect") === "1";
  // "offer": the page opened it by itself (?collect=1). "asked": the person pressed Add to
  // collection, which opens the whole sheet even while the offer's one line is on screen.
  const [collecting, setCollecting] = useState<"offer" | "asked" | null>(offer ? "offer" : null);
  const closeCollect = () => {
    setCollecting(null);
    if (offer) setSearch((cur) => {
      const next = new URLSearchParams(cur);
      next.delete("collect");
      return next;
    }, { replace: true });
  };
  const plan = useDeckPlan(deck.data?.id);
  const variants = usePlaygroupVariants(deck.data?.id ?? id ?? "");
  const analysis = useDeckAnalysis(deck.data?.id ?? "", deck.data?.version_id ?? null);
  const measures = analysis.data?.current?.power_bracket ?? null;
  const { collects, known: collectsKnown } = useCollects(!!deck.data && deck.data.ownership.owned + (deck.data.ownership.proxies ?? 0) > 0);
  // Another configuration: close any sheet opened on the one just left, so nothing saves to it.
  const shownId = useRef(id);
  useEffect(() => {
    if (shownId.current === id) return;
    shownId.current = id;
    setCollecting(null);
    setEditing(false);
    setGoldfish(false);
    setExporting(false);
    setArchidekt(false);
    setSharing(false);
    setMythic(false);
    setConfiguring(false);
    setDeleting(false);
    setAsking(false);
    setDescribing(false);
    setOpen(null);
  }, [id]);

  // Only with no deck to show: a refresh that failed leaves the page, and any sheet open on it.
  if (queryFailure(deck) === "page") return <main className="page"><LoadFailed query={deck} /></main>;
  const d = deck.data;
  // Still on its way: the deck page's own stand-in (the one its code showed), not an empty page
  // with the site's footer at the top. A busy server can take seconds (Bryan, 8 Dec 2026).
  if (!d) return <StandIn kind="detail" />;
  const v = d.validation;
  const o = d.ownership;
  const commanderEntries = d.cards.filter((e) => e.board === "commander");
  const commander = commanderEntries.find((e) => e.card?.image_art_crop)?.card;
  const summary = decks.data?.find((x) => x.id === d.id);
  // Its proxy print projects, in progress or done (print/), newest first: at most three in the menu.
  const proxies = (printProjects.data?.projects ?? []).filter((p) => p.deck_id === d.id).slice(0, 3);
  const heroName = d.parent_id ? d.configurations.find((c) => c.id === d.parent_id)?.name ?? d.name : d.name;
  const openByName = (name: string) => {
    const hit = d.cards.find((c) => c.name === name);
    if (hit) setOpen(hit.oracle_id);
  };

  const status = deckStatus(d, collects);
  // An account with no collection, on its own deck's list in the box: one line offers to start one.
  // Only once the summary says so: while it loads, or if it failed, nobody is told they own nothing.
  const offerCollection = collectsKnown && !collects && v.ok && d.acquisition_status !== "planned" && !d.parent_id && o.cards > 0;
  // Play it at a lower bracket: the plan's swap bags, previewed from the List picker (?at=3).
  // Only a plan in force's bags are instructions for the box (as on Print swap cards).
  const planInForce = !!plan && ["in_progress", "done"].includes(plan.view.planOf(plan.deck).state);
  const brackets = planInForce ? bracketSwaps(plan!.deck.bracket) : [];
  const atSwaps = brackets.find((b) => String(b.bracket) === search.get("at")) ?? null;
  const outAt = new Set(atSwaps?.swaps.map((s) => s.out) ?? []);
  const atHref = (b: number | null) => {
    const next = new URLSearchParams(search);
    if (b == null) next.delete("at");
    else next.set("at", String(b));
    return `${pathname}${next.size ? `?${next}` : ""}`;
  };
  // The ActionBar (design/tokens.md, rule 2; SPEC section 0): Edit list, Check cards, Share, More.
  const checkActions = <>
    <Link className="deck-check-action" to={`/decks/${d.id}/check`}><span>Check physical cards</span><span className="more-menu-note">Compare with this list without saving changes</span></Link>
    <Link className="deck-check-action" to={`/decks/${d.id}/scan`}><span>Scan a new version</span><span className="more-menu-note">Save a list from your physical cards</span></Link>
    {collects && <Button className="deck-check-action" onClick={() => { cards.setShow("need"); if (tab !== "cards") navigate(tabHref("cards")); }}><span>Find missing cards</span><span className="more-menu-note">Compare this list with my collection</span></Button>}
  </>;
  const moreActions = <>
    <Button onClick={() => navigate("/play/table", { state: { deckId: d.id } })}>Play</Button>
    <Button onClick={() => navigate("/play/tabletop", { state: { startDeckId: d.id } })}>Tabletop</Button>
    <Button onClick={() => setGoldfish(true)}>Sample hand</Button>
    <MenuSeparator />
    <Button onClick={() => setExporting(true)}>Copy or export</Button>
    <Button onClick={() => setArchidekt(true)}>
      <span>Archidekt link</span>
      <span className="more-menu-note">Make or update it on Archidekt and copy its link</span>
    </Button>
    {proxies.map((p) => (
      <Button key={p.id} onClick={() => navigate(`/print/${encodeURIComponent(p.id)}`)}>
        <span>Proxies: {p.status === "done" ? "done" : "in progress"}</span>
        <span className="more-menu-note">{p.name}</span>
      </Button>
    ))}
    <Button onClick={() => navigate(`/print/new?deck=${encodeURIComponent(d.id)}`)}>{proxies.length ? "Print more proxies" : "Print proxies"}</Button>
    <MythicSendButton className="" onClick={() => setMythic(true)} />
    <MenuSeparator />
    <Button onClick={() => setCollecting("asked")}>Add to collection</Button>
    <Button onClick={() => setEditing(true)}>Deck settings</Button>
    <Button onClick={() => setDescribing(true)}>{d.description ? "Edit the description" : "Add a description"}</Button>
    {askOffered && <AskClaudeButton onClick={() => setAsking(true)} />}
    <MenuSeparator />
    <Button danger onClick={() => setDeleting(true)}>{deleteWording(d).action}</Button>
  </>;

  return (
    <main className="deck-page">
      <ArtPanel as="header" className="deck-hero" art={commander?.image_art_crop} artist={commander?.artist} wash="bottom" toGround credit={false}>
        <BackLink to="/decks" label="Back to decks" text="Decks" onArt />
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
              <span>{commanderEntries.map((e) => e.name).join(" and ") || "No commander set"}</span>
            </span>
            <h1 className={`hero-title${heroTitleSize(heroName)}`} title={heroName.length > 28 ? heroName : undefined}>{heroName}</h1>
            <span className="hero-status">
              <StatusPill tone={toneOf(status.tone)}>{status.pill}</StatusPill>
              <span>{status.line}</span>
            </span>
          </div>
          <div className="wide-only"><DeckTiles deck={d} summary={summary} measures={measures} hrefFor={tabHref} /></div>
        </div>
      </ArtPanel>

      <div className="page deck-body" inert={deck.isPlaceholderData} aria-busy={deck.isPlaceholderData}>
        <RefreshFailed query={deck} what="this deck" />
        <div className="phone-only"><DeckTiles deck={d} summary={summary} measures={measures} hrefFor={tabHref} /></div>
        <div className="deck-actionbar">
          <div className="deck-actions" role="toolbar" aria-label="Deck actions">
            <ButtonLink variant="primary" to={`/decks/${d.id}/edit`}>Edit list</ButtonLink>
            <MoreMenu label="Check cards" align="start">{checkActions}</MoreMenu>
            <Button onClick={() => setSharing(true)}>{shareLabel(d.visibility)}</Button>
            <MoreMenu title={d.name}>{moreActions}</MoreMenu>
          </div>
          {d.configurations.length > 1 || variants.length > 0 || brackets.length > 0 ? (
            <ListPicker
              deck={d}
              shownId={id ?? d.id}
              onPrefetch={prefetch}
              onNewList={() => setConfiguring(true)}
              variants={variants}
              brackets={brackets.map((b) => ({ bracket: b.bracket, count: b.swaps.length }))}
              boxBracket={planInForce ? boxBracket(plan!.deck.bracket) : null}
              at={atSwaps?.bracket ?? null}
              atHref={planInForce ? atHref : undefined}
            />
          ) : (
            <Button variant="quiet" className="deck-new-list" onClick={() => setConfiguring(true)}>Save a copy as a new list</Button>
          )}
        </div>
        <SavedListBar deck={d} />
        {offerCollection && (
          <p className="deck-collect-offer">
            Own these cards? <Button variant="quiet" onClick={() => setCollecting("asked")}>Add them to your collection</Button>
          </p>
        )}
        {!v.ok && v.errors.length > 1 && <ul className="small deck-errors">{v.errors.map((e) => <li key={e}>{e}</li>)}</ul>}

        <DeckAbout deck={d} onEdit={() => setDescribing(true)} />
        {editing && <DeckSettings key={d.id} deck={d} onClose={() => setEditing(false)} />}
        {describing && <EditDescription key={d.id} deck={d} onClose={() => setDescribing(false)} />}
        {deleting && <DeleteDeck deck={d} onClose={() => setDeleting(false)} />}
        {asking && askOffered && <AskClaudeSheet context={{ kind: "deck", ref: d.id }} about={d.name} ideasFor={plan?.deck.key ?? null} onClose={() => setAsking(false)} />}
        {goldfish && <SampleHand deck={d} art={commander?.image_art_crop ?? null} artist={commander?.artist ?? null} onClose={() => setGoldfish(false)} />}
        {exporting && <DeckExport deck={d} onClose={() => setExporting(false)} />}
        {archidekt && <ArchidektLink key={d.id} deck={d} onClose={() => setArchidekt(false)} />}
        {sharing && <ShareDeck deck={d} onClose={() => setSharing(false)} />}
        {mythic && <MythicSend deck={d} onClose={() => setMythic(false)} />}
        {configuring && <NewConfiguration deck={d} onClose={() => setConfiguring(false)} />}
        {/* Keyed by who opened it: asking for the sheet replaces the offer's line with the sheet itself. */}
        {collecting && <CollectSheet key={collecting} deckId={d.id} offer={collecting === "offer"} onClose={closeCollect} />}

        <PageTabs
          tabs={[
            { id: "cards", label: "Cards", note: o.cards },
            { id: "stats", label: "Stats" },
            { id: "plan", label: "Plan", note: planTabNote(plan) },
            { id: "history", label: "History", note: <HistoryTabNote deckId={d.id} currentVersionId={d.version_id} /> },
          ]}
          current={tab}
          hrefFor={tabHref}
          label="Deck sections"
        />

        {atSwaps && plan && (tab === "cards" || tab === "stats") && (
          <SwapPanel at={atSwaps.bracket} swaps={atSwaps.swaps} view={plan.view} printHref={`/decks/builds?savedDeck=${d.id}&from=${encodeURIComponent(`saved:${d.id}`)}&to=${encodeURIComponent(`plan:${plan.deck.key}:b${atSwaps.bracket}`)}`} backHref={atHref(null)} />
        )}
        {tab === "cards" && (
          <div className="cards-layout">
            <DeckCardsTab
              deck={d}
              controls={cards}
              outAt={outAt}
              atBracket={atSwaps?.bracket ?? null}
              status={(e) => (collects ? <CardStatus e={e} deckName={d.name} small plan={plan} /> : null)}
              onOpen={setOpen}
              plain={!collects}
              valueShown
            />
            <WhyBracket deck={d} at={atSwaps?.bracket ?? null} outAt={outAt} onCard={openByName} />
          </div>
        )}
        {tab === "cards" && <Considering cards={d.maybe ?? []} deckId={d.id} onOpen={setOpen} />}
        {tab === "cards" && <SwappableSpares deckId={d.id} onOpen={setOpen} />}

        {/* Stats: everything about the deck that isn't the list (design: the deck's Stats tab). */}
        {tab === "stats" && <DeckStatsTab deck={d} onCard={openByName} />}
        {tab === "plan" && <section className="deck-plan-tab-wrap" aria-label="Plan"><DeckPlanTab deckId={d.id} deckName={d.name} />{plan?.sim && <p className="deck-sim">{plan.sim}</p>}</section>}
        {tab === "history" && <section className="deck-history-tab" aria-label="History"><DeckHistoryBody deckId={d.id} currentVersionId={d.version_id} /></section>}
        {open && <CardSheet key={open} oracleId={open} deckId={d.id} onClose={() => setOpen(null)} />}
      </div>

    </main>
  );
}

/** The plan linked to a Yama deck: its counts in a line, its swaps by card, and its simulated strength. */
interface DeckPlanInfo {
  deck: PlanDeck;
  view: PlanView;
  /** The first thing to do, and (laptops) the next. */
  line: string;
  more: string;
  swapsByIn: Map<string, Swap>;
  sim: string | null;
}

function useDeckPlan(deckId: string | undefined): DeckPlanInfo | null {
  const userId = useMe().data?.id;
  const plan = usePlan(userId);
  const box = useOutbox(userId);
  const runs = useRuns(!!plan.bundle?.decks.some((p) => p.deck_id === deckId));
  return useMemo(() => {
    const deck = plan.bundle?.decks.find((p) => p.deck_id === deckId && p.status !== "archived");
    if (!plan.bundle || !deck || !userId) return null;
    const view = planView(plan.bundle, outbox.localOps(userId));
    const swaps = view.swapsOf(deck.key).filter((s) => !s.retired);
    const c = deckCounts(deck, swaps, view.answers, view.ctx.orders);
    const prints = c.printsOnOrder + c.printsNext;
    const parts: string[] = [];
    if (prints) parts.push(`${prints} ${prints === 1 ? "swap waits" : "swaps wait"} on prints`);
    if (c.planned - c.ready - prints > 0) parts.push(`${c.planned - c.ready - prints} more to get`);
    if (c.undecided) parts.push(`${c.undecided} ${c.undecided === 1 ? "proposal" : "proposals"} to review`);
    const line = parts[0] ?? (c.planned ? `all ${c.planned} swaps in hand` : "no swaps yet");
    const more = parts.slice(1, 2).join(", ");
    const swapsByIn = new Map(swaps.filter((s) => s.stage === "planned").map((s) => [s.in, s]));
    const paired = pairedFor(runs.data, deck.key);
    const now = paired?.versions.find((x) => x.state === "now");
    const after = paired?.versions.find((x) => x.state === "after");
    const sim =
      paired && (now || after)
        ? `Raw simulated win rate ${[now ? `${pct(now.variant.win_rate)} now` : null, after ? `${pct(after.variant.win_rate)} after prints` : null].filter(Boolean).join(", ")}. ${simShort(paired.run, paired.versions)}.`
        : null;
    return { deck, view, line, more, swapsByIn, sim };
    // `box` moves when a tap lands in the outbox, so the counts follow answers made here.
  }, [plan.bundle, box, deckId, userId, runs.data]);
}

/** What the plan says about one card of the deck, when it's one of the plan's swaps. */
function PlanCardLine({ plan, name }: { plan: DeckPlanInfo; name: string }) {
  const s = plan.swapsByIn.get(name);
  if (!s) return null;
  const status = swapStatus(s, deckLogs(plan.deck), plan.view.deckName, plan.view.ctx.orders);
  return (
    <span className="dim">
      In the plan{s.out ? ` for ${s.out}` : ""}
      {status ? `: ${status.label.charAt(0).toLowerCase()}${status.label.slice(1)}` : ""}. {swapSource(s, plan.view.ctx)}
    </span>
  );
}

/** A card row's second line: where your real copies are, or what the plan says about a card you
 *  don't own yet. A card that is only a proxy or still needed says so on its chip ("Proxy",
 *  "Need"), so the line doesn't repeat it. */
function CardStatus({ e, deckName, small = false, plan }: { e: DeckEntry; deckName: string; small?: boolean; plan?: DeckPlanInfo | null }) {
  const cls = small ? "small" : "";
  if (e.owned > 0) {
    const all = Object.entries(e.locations).map(([k, n]) => `${k}${n > 1 ? ` ×${n}` : ""}`).join(", ");
    return <span className={`${cls} dim`} title={all}>{copiesWhere(e, deckName)}</span>;
  }
  if (e.proxies > 0) return null;
  const s = plan?.swapsByIn.get(e.name);
  const status = s && plan ? swapStatus(s, deckLogs(plan.deck), plan.view.deckName, plan.view.ctx.orders) : null;
  return status ? <span className={`${cls} dim`}>Plan: {status.label.charAt(0).toLowerCase()}{status.label.slice(1)}</span> : null;
}
