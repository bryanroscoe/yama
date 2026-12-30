import { Fragment, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { Link, Navigate, Outlet, Route, Routes, useLocation, useMatch, useNavigate, useNavigationType } from "react-router";
import { chooseGuest, useGuestChosen } from "./guest";
import { advancedOf, afterSignIn, Login, useMe } from "./auth";
import { useGuestSession } from "./guestPlay";
import { useCacheSweeps, useLapsedAccount } from "./session";
import { RequireAccount } from "./components/RequireAccount";
import { RailMe, TopBarMe } from "./components/RailMe";
import { RailPages, TabSections } from "./components/TabSections";
import { InstallBanner } from "./components/InstallBanner";
import { AppUpdate } from "./components/AppUpdate";
import { SITE_FOOT } from "./components/siteFrame";
import { SiteNotice } from "./components/SiteNotice";
import { StandIn } from "./components/StandIn";
import { SearchIcon, SidebarIcon } from "./components/icons";
import { RailTip } from "./components/RailTip";
import { Button, ButtonLink, ErrorText } from "./components/ui";
import { Wordmark, YamaMark } from "./components/Wordmark";
import { ViewBanner } from "./components/ViewBanner";
import { VIEWING_KEY } from "./viewingFlag";
import { area, Framed, Paged } from "./lazyPages";
import { FRAME_TABS, tab, tabOf, titleOf, WORKSHOP_TABS, type NavTab } from "./nav";
import { useFrameTitle, usePageTitle } from "./pageTitle";
import { chooseRail, isWorkspace, railFor, useRailChoice } from "./rail";
import { CardsPage } from "./pages/Cards";
import { OldLabRedirect } from "./lab/OldLabRedirect";
import { OldPlanRedirect } from "./plan/OldPlanRedirect";
// What's new is small and its notice shows on every page.
import { NewsNotice, WhatsNewPage } from "./pages/WhatsNew";
import { joinLink, useRestoreHosting } from "./table/share";
import { BugReportProvider } from "./bugs/BugReport";
import { tablePlay } from "./table/playLoader";
import { TableHome } from "./table/TableHome";
import { HomePage } from "./pages/Home";
import { unlockSound } from "./sound";

// Home, the life counter's setup and card search are part of the app itself: they're where Yama opens and what
// works offline before anything else has loaded. Every other area loads when first opened
// (lazyPages.tsx), with a stand-in shaped like it meanwhile.
const play = area(() => import("./play/pages"));
const lab = area(() => import("./lab/pages"));
const plan = area(() => import("./plan/pages"));
const admin = area(() => import("./admin/pages"));
const decks = area(() => import("./decks/pages"));
const mythic = area(() => import("./bridges/mythic/pages"));
const collection = area(() => import("./pages/Collection"));
const group = area(() => import("./pages/Group"));
const profile = area(() => import("./pages/Profile"));
const sharing = area(() => import("./pages/Sharing"));
const changes = area(() => import("./advisor/Changes"));
const research = area(() => import("./research/Research"));
const deckScan = area(() => import("./decks/DeckScanPage"));
const deckCheck = area(() => import("./decks/DeckCheckPage"));
const boxCheck = area(() => import("./pages/BoxCheckPage"));
const checkDeck = area(() => import("./check/CheckPage"));
const consent = area(() => import("./oauth/Consent"));
const guestTable = area(() => import("./table/GuestTable"));
const gameDetail = area(() => import("./table/GameDetail"));
const gameHistory = area(() => import("./table/GameHistory"));
const browse = area(() => import("./browse/Browse"));
const people = area(() => import("./browse/People"));
const sharedDeck = area(() => import("./shared/SharedDeck"));
const sharedProfile = area(() => import("./shared/SharedProfile"));
const print = area(() => import("./print/pages"));
const tabletop = area(() => import("./tabletop/pages"));

const PlayHome = play.page("PlayHome");
const GuestPlayHome = play.page("GuestPlayHome");
const PlayGame = play.page("PlayGame");
const WatchHome = play.page("WatchHome");
const WatchGame = play.page("WatchGame");
const LabLayout = lab.page("LabLayout");
const PreconsPage = lab.page("PreconsPage");
const PreconDetailPage = lab.page("PreconDetailPage");
const TryRoute = lab.page("TryRoute");
const CompareRoute = lab.page("CompareRoute");
const RunsPage = lab.page("RunsPage");
const BatchPage = lab.page("BatchPage");
const RunPage = lab.page("RunPage");
const RunDeckPage = lab.page("RunDeckPage");
const RunTablePage = lab.page("RunTablePage");
const PlanLayout = plan.page("PlanLayout");
const Plans = plan.page("Plans");
const PlanPage = plan.page("PlanPage");
const Archived = plan.page("Archived");
const GetCards = plan.page("GetCards");
const Trip = plan.page("Trip");
const WishListLayout = plan.page("WishListLayout");
const WishListPage = plan.page("WishListPage");
const Sourcing = plan.page("Sourcing");
const SwapSheetPage = plan.page("SwapSheetPage");
const ChecklistsPage = plan.page("ChecklistsPage");
const ChecklistPage = plan.page("ChecklistPage");
const MpcPrint = plan.page("MpcPrint");
const SwapCardsPage = plan.page("SwapCardsPage");
const PlanSettings = plan.page("PlanSettings");
const AdminLayout = admin.page("AdminLayout");
const PeoplePage = admin.page("PeoplePage");
const UsagePage = admin.page("UsagePage");
const ServerPage = admin.page("ServerPage");
const LabRunsPage = admin.page("LabRunsPage");
const BugReportsPage = admin.page("BugReportsPage");
const ScanPhotosPage = admin.page("ScanPhotosPage");
const ModerationPage = admin.page("ModerationPage");
const DesignPage = admin.page("DesignPage");
const BrowsePage = browse.page("BrowsePage");
const PublicPeoplePage = people.page("PeoplePage");
const SharedDeck = sharedDeck.page("SharedDeck");
const SharedProfile = sharedProfile.page("SharedProfile");
const DecksPage = decks.page("DecksPage");
const DeckPage = decks.page("DeckPage");
const ImportPage = decks.page("ImportPage");
const EditListPage = decks.page("EditListPage");
const BuildChoicesPage = decks.page("BuildChoicesPage");
const MythicImportPage = mythic.page("MythicImportPage");
const MythicSentPage = mythic.page("MythicSentPage");
const CollectionPage = collection.page("CollectionPage");
const ScanPage = collection.page("ScanPage");
const GroupPage = group.page("GroupPage");
const ProfilePage = profile.page("ProfilePage");
const SharingPage = sharing.page("SharingPage");
const ComparePage = sharing.page("ComparePage");
const TradePage = sharing.page("TradePage");
const ChangesPage = changes.page("ChangesPage");
const ResearchPage = research.page("ResearchPage");
const DatasetsPage = lab.page("DatasetsPage");
const DeckScanPage = deckScan.page("DeckScanPage");
const DeckCheckPage = deckCheck.page("DeckCheckPage");
const BoxCheckPage = boxCheck.page("BoxCheckPage");
const CheckPage = checkDeck.page("CheckPage");
const OAuthConsent = consent.page("OAuthConsent");
const GuestTable = guestTable.page("GuestTable");
const PrintProjects = print.page("PrintProjects");
const NewPrintProject = print.page("NewPrintProject");
const PrintBuilder = print.page("PrintBuilder");
const SharedPrint = print.page("SharedPrint");
const PrintLog = print.page("PrintLog");
const Calibrate = print.page("Calibrate");
const GearPage = print.page("GearPage");
const CustomCards = print.page("CustomCards");
const CustomCardPage = print.page("CustomCardPage");
const GameDetailPage = gameDetail.page("GameDetailPage");
const GameHistoryPage = gameHistory.page("GameHistoryPage");
const TablePlay = tablePlay.page("TablePlay");
const TabletopHome = tabletop.page("TabletopHome");
const TabletopRoom = tabletop.page("TabletopRoom");
const TabletopPhoneCam = tabletop.page("TabletopPhoneCam");

/** A deck's tabs (Cards, Stats, Plan, History) are one page at four addresses: its strip of tabs
 *  keeps its own place as they change (components/SectionTabs.tsx, PageTabs). Only a deck's:
 *  `/decks/plans/<key>` and `/decks/browse/<…>` are pages of their own, whatever they are called
 *  (a plan whose key is "history" opened from Plans without going to the top). */
export const scrollPageOf = (pathname: string) => pathname.replace(/^(\/decks\/(?!(?:plans|browse)\/)[^/]+)\/(?:stats|plan|history)\/?$/, "$1");

/**
 * A link opens its page at the top. Nothing else did: the window kept the last page's scroll, so
 * "All games" from the foot of Home opened Game history at its oldest game. Not on Back or
 * Forward (the browser puts the page where it was), and not when only the `?query` or the
 * `#section` changed (a filter, a tab, the pager or a section of the same page).
 *
 * A link to another page's `#section` goes to the top too, and then to its section: this runs as
 * the page is drawn, and whatever scrolls to a section (components/useScrollToHash.ts, WhyBracket,
 * Profile, Sharing) runs after that, when the section is there. A page with nothing to scroll it
 * (Plan settings' `#shopping-rules`) used to be left wherever the last page had been.
 */
function useOpenAtTop() {
  const { pathname } = useLocation();
  const type = useNavigationType();
  const last = useRef(pathname);
  useLayoutEffect(() => {
    const from = last.current;
    last.current = pathname;
    if (scrollPageOf(from) === scrollPageOf(pathname) || type === "POP") return;
    window.scrollTo(0, 0);
  }, [pathname, type]);
}

/**
 * The app's frame (nav.tsx has the tabs): on a laptop a left rail with the wordmark, the tabs and
 * you at its foot; on a phone a top bar with the wordmark, search and you, and five tabs along
 * the bottom. The full rail lists the open tab's pages under the tab; on a phone and beside the
 * slim rail they are a strip above the page (components/TabSections.tsx).
 *
 * The laptop rail is full or slim (rail.ts): slim, a column of icons named on hover, so a
 * workspace page such as the print builder has the window. Its toggle sits beside the wordmark.
 *
 * `pending` while a device that has no saved account waits for Yama's server to say who's signed
 * in: the frame and a stand-in, so the screen isn't blank, with nothing yet that depends on an
 * account.
 */
export function Shell({ pending = false }: { pending?: boolean }) {
  const me = useMe();
  const { pathname } = useLocation();
  const here = tabOf(pathname);
  // The Workshop shows with Advanced on (Settings): its tabs under a heading in the laptop rail,
  // and a row on the You page on a phone (five tabs there).
  const workshop = !pending && advancedOf(me.data) ? WORKSHOP_TABS.map(tab) : [];
  // Both bars' tabs in one list (FRAME_TABS): the stylesheet hides Scan on a laptop and Cards on a phone.
  const tabs = FRAME_TABS.map(tab);
  const rail = railFor(useRailChoice(), pathname);
  const slim = rail === "slim";
  const navInner = useRef<HTMLDivElement>(null);
  const railTab = (t: NavTab, className?: string) => (
    <Fragment key={t.id}>
      {/* Lit on every page that belongs to the tab; only the tab's own address is "the page".
          Slim, the name is for a screen reader and the tooltip (styles.css hides it from view). */}
      <Link to={t.to} onClick={t.id === "scan" ? () => void unlockSound() : undefined} className={[t.id === here?.id && "active", `nav-${t.id}`, className].filter(Boolean).join(" ")} aria-current={t.id === here?.id ? (pathname === t.to ? "page" : "true") : undefined} data-tip={slim ? t.label : undefined}>
        {t.icon}
        <span>{t.label}</span>
      </Link>
      {!pending && !slim && t.id === here?.id && <RailPages t={t} />}
    </Fragment>
  );
  return (
    <div className="shell" data-rail={rail} data-workspace={isWorkspace(pathname) || undefined}>
      <header className="topbar">
        <Link to="/" className="topbar-home" aria-label="Yama home">
          <Wordmark />
        </Link>
        <Link to="/cards" className="topbar-search" aria-label="Search cards">
          <SearchIcon />
        </Link>
        {!pending && <TopBarMe current={here?.id === "you"} />}
      </header>
      <nav className="nav" aria-label="Main">
        {/* Laptops: the nav is a full-height column (its border runs the whole page) and this
            block sticks to the window, so the account chip always sits at the window's foot. */}
        <div className="nav-inner" ref={navInner}>
          <div className="nav-top">
            <Link to="/" className="nav-home" aria-label="Yama home" data-tip={slim ? "Home" : undefined}>
              <Wordmark className="wordmark" />
              <YamaMark className="nav-mark" />
            </Link>
            <Button variant="quiet" className="nav-fold" aria-expanded={!slim} aria-label={slim ? "Expand sidebar" : "Collapse sidebar"} data-tip={slim ? "Expand sidebar" : "Collapse sidebar"} onClick={() => chooseRail(slim ? "full" : "slim")}>
              <SidebarIcon open={!slim} />
            </Button>
          </div>
          {/* In a short window this scrolls between the wordmark and you. */}
          <div className="nav-list">
            {tabs.map((t) => railTab(t))}
            {workshop.length > 0 && <p className="nav-heading"><span>Workshop</span></p>}
            {workshop.map((t) => railTab(t, "nav-workshop"))}
          </div>
          {!pending && <RailMe current={here?.id === "you"} slim={slim} />}
        </div>
      </nav>
      {/* Outside the nav, whose z-index would put the tip under the page's sticky section tabs. */}
      <RailTip rail={navInner} />
      {/* What's new is for people using Yama, not someone looking around. */}
      {me.data && <NewsNotice />}
      <AppUpdate />
      {!pending && <InstallBanner />}
      {!pending && <TabSections inRail={[...tabs, ...workshop].some((t) => t.id === here?.id)} />}
      {pending ? <StandIn /> : <Outlet />}
      {/* The public pages' footer links (About, Help, Privacy, Terms): Home is a public site's
          front door too. Plain links: the server draws those pages. */}
      <footer className="site-footer">
        <nav aria-label="About Yama">
          {SITE_FOOT.map(([href, label]) => <a key={href} href={href}>{label}</a>)}
        </nav>
        <SiteNotice />
      </footer>
    </div>
  );
}

export function App() {
  const me = useMe();
  useRestoreHosting(me.data?.id ?? null);
  const guestChosen = useGuestChosen();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const answered = useRef(false);
  if (!me.isPending) answered.current = true;
  useOpenAtTop();
  useFrameTitle(titleOf(pathname));
  // An account's cached data leaves this tab when the account signs out or another signs in
  // (session.ts does it as /api/me answers, before any page renders as someone else). A page
  // waiting for its account to sign in again keeps that data until it stops waiting: render
  // again then, so nothing still on screen holds on to what was just removed.
  useLapsedAccount();
  // The same after a save of the last account landed late and the cache was swept again.
  useCacheSweeps();
  const joining = useMatch("/table/join/:gameId");
  // Another tab started or stopped viewing as someone: this one reloads as whoever it is now.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === VIEWING_KEY) location.reload();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  // Nobody signed in: Yama opens as usual, nav and all (Bryan, 2026-11-01). The life counter and
  // card search work without an account (guest.ts); a page that keeps someone's own data asks
  // them to sign in where it would be (RequireAccount).
  // main.tsx keeps guest.ts and the life counter's game slot in step with who's signed in.
  const signedIn = !!me.data;
  // Following a shared table needs only its code, not an account, and works while Yama's
  // server is offline: the Cloudflare relay carries it.
  if (joining && joinLink(joining.params.gameId ?? "").relay === "edge") {
    return (
      <Routes>
        <Route path="/table/join/:gameId" element={<Paged page={GuestTable} kind="counter" title="Life counter" />} />
      </Routes>
    );
  }
  // Only on a device that has never signed in (or signed out) and before Yama's server first
  // answers: the frame of the app, so the screen isn't blank. Asking again later (the connection
  // came back after an unanswered start) leaves the open page, even a game, where it is.
  if (me.isPending && !answered.current) return <Shell pending />;
  // Only when it has never said who is signed in: once it has (signed out included), a later
  // check that gets no answer leaves the app as it is.
  if (me.error && me.data === undefined && !guestChosen) {
    return (
      <main className="login">
        <div className="login-inner">
          <h1 className="login-wordmark">
            <Wordmark />
          </h1>
          <ErrorText error={me.error} />
          <p className="dim">If you're offline, the life counter still works: signed in on this device before, or without an account.</p>
          {/* Counting without an account needs nothing from the server: straight to the life
              counter's setup, not Home, whose way in can't work offline. */}
          <Button
            variant="primary"
            onClick={() => {
              chooseGuest(true);
              void navigate("/play/table", { replace: true });
            }}
          >
            Count life without an account
          </Button>
          {/* The error says "try again": this is how, without reloading the page. */}
          <Button aria-disabled={me.isFetching || undefined} onClick={() => !me.isFetching && void me.refetch()}>
            {me.isFetching ? "Trying…" : "Try again"}
          </Button>
        </div>
      </main>
    );
  }
  return (
    // Report a bug from any page or dialog: signed in as yourself (viewing as someone is read-only).
    <BugReportProvider enabled={signedIn && !me.data?.viewing}>
    {me.data?.viewing && <ViewBanner me={me.data} />}
    <Routes>
      {/* The sign-in page: the public landing page around the ways in. Signed in, it goes on to
          the page that sent someone here. */}
      <Route path="/signin" element={signedIn ? <Navigate to={afterSignIn(search)} replace /> : <Login />} />
      {/* An app (Claude Code, a claude.ai connector) asking to use Yama's tools as you. */}
      <Route path="/oauth/authorize" element={signedIn ? <Paged page={OAuthConsent} kind="detail" /> : <Login />} />
      {/* The live counter takes the whole screen. */}
      <Route path="/table/play" element={<Paged page={TablePlay} kind="counter" title="Life counter" />} />
      {/* Full-screen pages that need an account: the focused sign-in page in front, and the same
          address opens once signed in. */}
      <Route path="/table/join/:gameId" element={signedIn ? <Paged page={GuestTable} kind="counter" title="Life counter" /> : <Login />} />
      {/* A guest player (guests.rs) plays its own games without an account. */}
      <Route path="/play/:id" element={signedIn ? <Paged page={PlayGame} kind="board" title="Play online" /> : <GuestOrSignIn><Paged page={PlayGame} kind="board" title="Play online" /></GuestOrSignIn>} />
      <Route path="/play/watch/:id" element={signedIn ? <Paged page={WatchGame} kind="board" title="Watch the computer play" /> : <Login />} />
      <Route path="/play/tabletop/:id" element={<Paged key={me.data?.id ?? "guest"} page={TabletopRoom} kind="board" title="Tabletop" />} />
      <Route path="/play/tabletop/:id/cam" element={<Paged key={me.data?.id ?? "guest"} page={TabletopPhoneCam} kind="counter" title="Tabletop camera" />} />
      <Route element={<Shell />}>
        {/* Home: where Yama opens and the wordmark goes. Keyed by who's signed in, so one
            account's decks and games never stay on screen as the next one's. */}
        <Route index element={<Framed><HomePage key={me.data?.id ?? "guest"} /></Framed>} />
        {/* The life counter's setup (it was `/` until 12 Nov 2026). Keyed by who's signed in: a
            session that ends (or starts) under an open setup starts it afresh, so no account's
            seats, decks or playgroup carry into a guest game. */}
        <Route path="play/table" element={<Framed><TableHome key={me.data?.id ?? "guest"} /></Framed>} />
        <Route path="play/tabletop" element={<Paged key={me.data?.id ?? "guest"} page={TabletopHome} title="Tabletop" />} />
        {/* Keyed by who is signed in, as the Table is: one account's results (with its own copies)
            never stay on screen as the next account's placeholder. */}
        <Route path="cards" element={<Framed><CardsPage key={me.data?.id ?? "guest"} /></Framed>} />
        <Route path="new" element={<Framed><WhatsNewPage /></Framed>} />
        {/* Browse: the decks people made public. Open to everyone; "browse" outranks "decks/:id". */}
        <Route path="decks/browse" element={<Paged page={BrowsePage} title="Browse decks" kind="tiles" />} />
        <Route path="decks/browse/people" element={<Paged page={PublicPeoplePage} title="Browse people" kind="tiles" />} />
        {/* A shared deck and a profile, open to everyone. The server answers these addresses too:
            with this app, named and previewed for the deck or the person (sharing/pages.rs). */}
        <Route path="d/:token" element={<Paged page={SharedDeck} kind="detail" />} />
        <Route path="u/:handle" element={<Paged page={SharedProfile} kind="tiles" />} />
        {/* Open to everyone: signed out, it offers a game against the computer as a guest. */}
        <Route path="play" element={signedIn ? <Paged page={PlayHome} title="Play online" /> : <Paged page={GuestPlayHome} title="Play online" />} />
        {/* Open to everyone: check a pasted list; it stays in the browser until it's saved (check/). */}
        <Route path="check" element={<Paged page={CheckPage} title="Check a deck" />} />
        {/* Open to everyone: a print project someone shared, to look at and print. "s" outranks ":id". */}
        <Route path="print/s/:token" element={<Paged page={SharedPrint} title="Print proxies" kind="detail" />} />
        <Route element={<RequireAccount />}>
          <Route path="table/games" element={<Paged page={GameHistoryPage} title="Game history" />} />
          <Route path="table/games/:id" element={<Paged page={GameDetailPage} kind="detail" />} />
          <Route path="play/watch" element={<Paged page={WatchHome} title="Watch the computer play" />} />
          <Route path="collection" element={<Paged page={CollectionPage} title="Collection" kind="tiles" />} />
          {/* The phone's Scan tab: the collection's scanner, open at once. */}
          <Route path="scan" element={<Paged page={ScanPage} title="Scan cards" />} />
          <Route path="decks" element={<Paged page={DecksPage} title="Decks" kind="tiles" />} />
          <Route path="decks/builds" element={<Paged page={BuildChoicesPage} />} />
          <Route path="decks/checklists" element={<Paged page={ChecklistsPage} title="Checklists" />} />
          <Route path="decks/checklists/:id" element={<Paged page={ChecklistPage} kind="detail" />} />
          {/* Print proxies (6 Dec 2026): proxy sheets printed at home. Static paths outrank ":id". */}
          <Route path="print" element={<Paged page={PrintProjects} title="Print proxies" />} />
          <Route path="print/new" element={<Paged page={NewPrintProject} title="Print proxies" />} />
          <Route path="print/log" element={<Paged page={PrintLog} title="Print log" />} />
          <Route path="print/calibrate" element={<Paged page={Calibrate} title="Calibrate" />} />
          <Route path="print/gear" element={<Paged page={GearPage} title="Equipment" />} />
          <Route path="print/custom" element={<Paged page={CustomCards} title="Custom cards" />} />
          <Route path="print/custom/new" element={<Paged page={CustomCardPage} title="New custom card" kind="detail" />} />
          <Route path="print/custom/:id" element={<Paged page={CustomCardPage} title="Custom card" kind="detail" />} />
          <Route path="print/:id" element={<Paged page={PrintBuilder} title="Print proxies" kind="detail" />} />
          {/* `/decks/research` keeps `?copy=` for shared plans' Save a copy; a note is an archived plan. */}
          <Route path="decks/research" element={<Paged page={ResearchPage} />} />
          <Route path="decks/research/*" element={<OldPlanRedirect />} />
          <Route path="decks/plans/archived/:reportId" element={<Paged page={ResearchPage} kind="detail" />} />
          <Route path="decks/plans/archived/:reportId/:deckKey" element={<Paged page={ResearchPage} kind="detail" />} />
          {/* Plans (2026-11-06): every deck's plan, Get the cards, the archive. Static "plans"
              outranks ":id", so plan pages never reach DeckPage. Every plan page comes with the
              layout, so only the layout needs a stand-in. */}
          <Route path="decks/plans" element={<Paged page={PlanLayout} />}>
            <Route index element={<Plans />} />
            <Route path="archived" element={<Archived />} />
            <Route path="settings" element={<PlanSettings />} />
            <Route path="get" element={<GetCards />} />
            <Route path="get/trip" element={<Trip />} />
            <Route path="get/sourcing" element={<Sourcing />} />
            <Route path="get/mpc" element={<MpcPrint />} />
            <Route path="get/swap-sheet" element={<SwapSheetPage />} />
            <Route path="get/swap-cards" element={<SwapCardsPage />} />
            <Route path=":key" element={<PlanPage />} />
            {/* A plan whose key is a page's name above (get, settings, archived). */}
            <Route path="d/:key" element={<PlanPage />} />
          </Route>
          {/* Old Plans addresses (until 2026-11-06): each opens its new home, none 404s. */}
          <Route path="decks/plan/*" element={<OldPlanRedirect />} />
          <Route path="decks/plan" element={<OldPlanRedirect />} />
          {/* Old links: the Lab was a section of Decks until 2026-10-28. Static "lab" outranks ":id". */}
          <Route path="decks/lab/*" element={<OldLabRedirect />} />
          {/* Datasets were a section of Decks until 2026-11-04; they're Lab evidence. */}
          <Route path="decks/datasets/*" element={<OldLabRedirect />} />
          <Route path="lab" element={<Paged page={LabLayout} kind="table" />}>
            <Route index element={<PreconsPage />} />
            <Route path="p/:id" element={<PreconDetailPage />} />
            <Route path="try" element={<TryRoute />} />
            <Route path="compare" element={<CompareRoute />} />
            <Route path="runs" element={<RunsPage />} />
            <Route path="runs/batch/:id" element={<BatchPage />} />
            <Route path="runs/:id" element={<RunPage />} />
            <Route path="runs/:id/decks/:deck" element={<RunDeckPage />} />
            <Route path="runs/:id/tables/:table" element={<RunTablePage />} />
            <Route path="datasets" element={<DatasetsPage />} />
            <Route path="datasets/:id" element={<DatasetsPage />} />
          </Route>
          <Route path="decks/changes" element={<Paged page={ChangesPage} />} />
          <Route path="decks/import" element={<Paged page={ImportPage} />} />
          <Route path="decks/:id" element={<Paged page={DeckPage} kind="detail" />} />
          {/* The deck page's Stats and History tabs (docs/redesign/deck-page/SPEC.md). */}
          <Route path="decks/:id/stats" element={<Paged page={DeckPage} kind="detail" />} />
          <Route path="decks/:id/plan" element={<Paged page={DeckPage} kind="detail" />} />
          <Route path="decks/:id/history" element={<Paged page={DeckPage} kind="detail" />} />
          <Route path="decks/:id/edit" element={<Paged page={EditListPage} kind="detail" />} />
          <Route path="decks/:id/scan" element={<Paged page={DeckScanPage} kind="detail" />} />
          <Route path="decks/:id/check" element={<Paged page={DeckCheckPage} kind="detail" />} />
          <Route path="profile" element={<Paged page={ProfilePage} title="You" />} />
          <Route path="sharing" element={<Paged page={SharingPage} title="Sharing settings" />} />
          <Route path="sharing/compare/:handle" element={<Paged page={ComparePage} kind="detail" />} />
          <Route path="collection/check/:id" element={<Paged page={BoxCheckPage} kind="detail" />} />
          <Route path="collection/trade" element={<Paged page={TradePage} title="Trade with a friend" />} />
          {/* The wish list is kept with the plans (one bundle), so it loads under their layout. */}
          <Route path="collection/wishlist" element={<Paged page={WishListLayout} title="Wish list" />}>
            <Route index element={<WishListPage />} />
          </Route>
          <Route path="group" element={<Paged page={GroupPage} title="Playgroup" />} />
          <Route path="group/mythic" element={<Paged page={MythicImportPage} />} />
          <Route path="mythic/sent" element={<Paged page={MythicSentPage} />} />
          <Route path="admin" element={<Paged page={AdminLayout} title="Admin" />}>
            <Route index element={<PeoplePage />} />
            <Route path="usage" element={<UsagePage />} />
            <Route path="server" element={<ServerPage />} />
            <Route path="lab" element={<LabRunsPage />} />
            <Route path="bugs" element={<BugReportsPage />} />
            <Route path="scan-photos" element={<ScanPhotosPage />} />
            <Route path="moderation" element={<ModerationPage />} />
            <Route path="design" element={<DesignPage />} />
          </Route>
        </Route>
        {/* /table is the address people guess for the life counter's setup. */}
        <Route path="table" element={<Navigate to="/play/table" replace />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
    </BugReportProvider>
  );
}

/** An address Yama doesn't have (an old or mistyped link): say so inside the app's frame, not a blank page. */
function NotFound() {
  usePageTitle("Not found");
  return (
    <main className="page">
      <h1>Not found</h1>
      <p className="dim">There's no page here. It may have moved, or the link has a typo.</p>
      <p>
        <ButtonLink to="/">
          Go home
        </ButtonLink>
      </p>
    </main>
  );
}

/** A guest player's own game, else the sign-in page (guestPlay.ts). */
function GuestOrSignIn({ children }: { children: ReactNode }) {
  const guest = useGuestSession();
  if (guest.isPending) return <Shell pending />;
  return guest.data?.guest ? <>{children}</> : <Login />;
}
