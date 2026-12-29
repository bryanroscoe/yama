import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RailPages, TabSections } from "./components/TabSections";
import { FRAME_TABS, MAIN_TABS, PHONE_TABS, TABS, WORKSHOP, WORKSHOP_TABS, phoneTabOf, sectionOf, sectionsFor, tab, tabOf, type NavTab, type Who } from "./nav";
// @ts-expect-error The polish tool's route reader is plain JavaScript with no types.
import { routesFromApp } from "../scripts/polish/routes.mjs";

// The Plans count reads the plan store and the offline outbox; neither matters to these pages.
vi.mock("./plan/store", () => ({ usePlan: () => ({ bundle: null }) }));
vi.mock("./plan/outbox", () => ({ outbox: { localOps: () => [] }, useOutbox: () => ({}) }));

afterEach(() => vi.unstubAllGlobals());

const guest: Who = { signedIn: false, power: false, evidence: false };
const account: Who = { ...guest, signedIn: true };
const owner: Who = { signedIn: true, power: true, evidence: true };

// The server draws the same frame on its public pages (server/src/public_page.rs).
const rust = readFileSync(new URL("../../server/src/public_page.rs", import.meta.url), "utf8");
const icons = readFileSync(new URL("./components/icons.tsx", import.meta.url), "utf8");

describe("the public pages' frame", () => {
  it("has the app's five tabs, by the same names, opening the same pages", () => {
    const table = rust.match(/SITE_TABS: \[[^\]]*\] = \[([^]*?)\n\];/)?.[1] ?? "";
    const tabs = [...table.matchAll(/\("(\/[^"]*)", "([^"]+)", icon!/g)].map((m) => [m[1], m[2]]);
    expect(tabs).toEqual(MAIN_TABS.map((id) => [tab(id).to, tab(id).label]));
  });

  it("lists the Decks pages someone signed out sees in the app, by the same names", () => {
    const table = rust.match(/DECKS_PAGES: \[[^\]]*\] =\s*\[([^\n]*)\];/)?.[1] ?? "";
    const pages = [...table.matchAll(/\("(\/[^"]*)", "([^"]+)"\)/g)].map((m) => [m[1], m[2]]);
    expect(pages.length).toBeGreaterThan(0);
    const app = sectionsFor(tab("decks"), guest).map((s) => [s.to, s.label]);
    // Every page the server lists is one the app lists, in the app's order (the app may list more).
    expect(app.filter(([to]) => pages.some(([p]) => p === to))).toEqual(pages);
  });

  it("draws its icons as the app does", () => {
    const drawn = [...rust.matchAll(/icon!\(r#"(.*?)"#\)/g)].map((m) => m[1] ?? "");
    expect(drawn).toHaveLength(6);
    const app = icons.replace(/\s*\/>/g, "/>");
    for (const shapes of drawn) for (const shape of shapes.match(/<[a-z]+ [^>]*\/>/g) ?? []) expect(app, shape).toContain(shape);
  });
});

describe("the phone's bottom bar", () => {
  // Bryan, 22 Nov 2026: "the card explorer is not that interesting, let's replace that with a scanner button".
  it("has Scan in Cards' place; search stays in the phone's top bar", () => {
    expect(PHONE_TABS.map((id) => tab(id).label)).toEqual(["Play", "Decks", "Scan", "Collection", "Playgroup"]);
    expect(tab("scan").to).toBe("/scan");
  });

  it("is drawn with the laptop's rail from one list, each bar's own five in its own order", () => {
    expect(FRAME_TABS.filter((id) => MAIN_TABS.includes(id))).toEqual(MAIN_TABS);
    expect(FRAME_TABS.filter((id) => PHONE_TABS.includes(id))).toEqual(PHONE_TABS);
    expect(new Set(FRAME_TABS)).toEqual(new Set([...MAIN_TABS, ...PHONE_TABS]));
    // Each bar hides the other's own tab (styles.css).
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.nav a\.nav-cards,?[^{]*\{[^}]*display: none/);
    expect(css).toMatch(/\.nav a\.nav-scan \{\s*display: none/);
  });
});

describe("the tabs", () => {
  it("are Play, Decks, Cards, Collection and Playgroup, with the Workshop's tabs and You beside them", () => {
    expect(MAIN_TABS.map((id) => tab(id).label)).toEqual(["Play", "Decks", "Cards", "Collection", "Playgroup"]);
    expect(TABS.map((t) => t.label)).toEqual(["Play", "Decks", "Cards", "Scan", "Collection", "Playgroup", "Plans", "Print", "Simulations", "You"]);
    expect(WORKSHOP_TABS.map((id) => tab(id).label)).toEqual(["Plans", "Print", "Simulations"]);
    // The names Bryan chose (12 Nov 2026): Playgroup, not Group; Life counter, not Table.
    const words = TABS.flatMap((t) => [t.label, ...t.sections.map((s) => s.label)]);
    for (const old of ["Table", "Group", "Lab", "Sharing"]) expect(words).not.toContain(old);
    expect(words).toContain("Life counter");
  });

  it("each open on one of their own pages", () => {
    for (const t of TABS) expect(tabOf(t.to)?.id, t.label).toBe(t.id);
  });

  it("hold every address the app has had, old ones included", () => {
    const where: Record<string, string[]> = {
      play: ["/play/table", "/table", "/table/games", "/table/games/abc", "/play", "/play/watch", "/play/abc"],
      decks: ["/decks", "/decks/", "/decks/import", "/decks/changes", "/decks/abc", "/decks/abc/stats", "/decks/abc/edit", "/lab", "/lab/p/riders"],
      cards: ["/cards"],
      scan: ["/scan"],
      collection: ["/collection", "/collection/wishlist", "/collection/trade", "/sharing/compare/pat"],
      playgroup: ["/group", "/group/mythic", "/mythic/sent"],
      plans: [
        "/decks/plans",
        "/decks/plans/get",
        "/decks/plans/get/trip",
        "/decks/plans/blight-curse",
        "/decks/plans/d/get",
        "/decks/plans/settings",
        "/decks/plans/archived/abc",
        "/decks/plan/trip",
        "/decks/research",
        "/decks/research/abc",
        "/decks/builds",
        "/decks/checklists",
        "/decks/checklists/abc",
      ],
      print: ["/print", "/print/new", "/print/abc", "/print/log", "/print/calibrate", "/print/gear", "/print/custom", "/print/custom/new", "/print/custom/abc", "/print/s/tok"],
      simulations: [
        "/lab/try",
        "/lab/compare",
        "/lab/runs",
        "/lab/runs/abc/decks/1",
        "/lab/runs/batch/abc",
        "/lab/datasets",
        "/lab/datasets/playgroup-history",
      ],
      you: ["/profile", "/sharing", "/new", "/admin", "/admin/usage"],
    };
    for (const [id, paths] of Object.entries(where)) for (const path of paths) expect(tabOf(path)?.id, path).toBe(id);
    // Home belongs to no tab: the wordmark goes there.
    expect(tabOf("/")).toBeNull();
    expect(tabOf("/nowhere")).toBeNull();
    // A page whose name only starts like a tab's isn't under it.
    expect(tabOf("/decksx")).toBeNull();
    expect(tabOf("/labs")).toBeNull();
  });

  it("hold every route the app has: a new page says which tab it belongs to", () => {
    // Pages with no tab: Home (the wordmark goes there), and the sign-in and consent pages and
    // the full-screen life counter and online board, which draw no frame. Add a route to a tab
    // in nav.tsx, not to this list.
    const frameless = ["/", "/signin", "/oauth/authorize", "/table/play", "/table/join/:gameId", "/play/:id", "/play/watch/:id", "/play/tabletop/:id", "/play/tabletop/:id/cam"];
    const routes = (routesFromApp(readFileSync(new URL("./App.tsx", import.meta.url), "utf8")) as string[]).filter((r) => !frameless.includes(r));
    expect(routes.length).toBeGreaterThan(40);
    const tabless = routes.filter((r) => !tabOf(r.replace(/:\w+/g, "x")));
    expect(tabless).toEqual([]);
  });

  it("list a section only for the people it is for", () => {
    const listed = (t: NavTab, who: Who) => sectionsFor(t, who).map((s) => s.label);
    const labels = (id: Parameters<typeof tab>[0], who: Who) => listed(tab(id), who);
    expect(labels("play", guest)).toEqual(["Life counter", "Tabletop", "Play online"]);
    // Every account may watch the computer play and start a simulation, power user or not.
    expect(labels("play", account)).toEqual(["Life counter", "Tabletop", "Play online", "Watch", "Game history"]);
    expect(labels("play", owner)).toEqual(["Life counter", "Tabletop", "Play online", "Watch", "Game history"]);
    expect(labels("plans", account)).toEqual(["All plans", "Get the cards", "Swap cards", "Checklists"]);
    expect(labels("print", account)).toEqual(["Projects", "Custom cards", "Calibrate", "Equipment", "Print log"]);
    expect(labels("simulations", account)).toEqual(["Lab runs", "Try a change", "Compare decks"]);
    expect(labels("simulations", owner)).toEqual(["Lab runs", "Try a change", "Compare decks", "Datasets"]);
    // Mythic Tools is listed only where the server can read Mythic Tools, and with Advanced on.
    expect(labels("playgroup", { ...owner, mythic: true })).toEqual(["Games and stats"]);
    expect(labels("playgroup", { ...owner, mythic: true, advanced: true })).toEqual(["Games and stats", "Mythic Tools"]);
    // A phone has the Workshop's pages in one strip.
    const workshop = ["Plans", "Get the cards", "Swap cards", "Checklists", "Print proxies", "Lab runs", "Try a change", "Compare decks"];
    expect(listed(WORKSHOP, account)).toEqual(workshop);
    expect(listed(WORKSHOP, { ...owner, mythic: true })).toEqual([...workshop, "Datasets", "Mythic Tools"]);
    // Precons is the account's own table signed in and the public reference signed out.
    expect(sectionsFor(tab("decks"), account).map((s) => s.to)).toEqual(["/decks", "/decks/browse", "/lab", "/commanders", "/check"]);
    expect(sectionsFor(tab("decks"), guest).map((s) => s.to)).toEqual(["/decks", "/decks/browse", "/precons", "/commanders", "/check"]);
    // Check a deck is for everyone, and its page lights the Decks tab.
    expect(tabOf("/check")?.id).toBe("decks");
  });

  it("know which of a tab's pages a page is, and that a deck or a plan's own page is none of them", () => {
    const at = (path: string, who = owner) => sectionOf(tabOf(path)!, path, who)?.label ?? null;
    expect(at("/play/table")).toBe("Life counter");
    expect(at("/play")).toBe("Play online");
    expect(at("/play/watch")).toBe("Watch");
    expect(at("/table/games/abc")).toBe("Game history");
    expect(at("/decks")).toBe("My decks");
    expect(at("/decks/import")).toBe("My decks");
    expect(at("/decks/abc")).toBeNull();
    expect(at("/lab/p/riders")).toBe("Precons");
    expect(at("/decks/plans")).toBe("All plans");
    expect(at("/decks/plans/archived/abc")).toBe("All plans");
    expect(at("/decks/research/abc")).toBe("All plans");
    expect(at("/print/abc")).toBe("Projects");
    expect(at("/print/custom/abc")).toBe("Custom cards");
    expect(at("/print/log")).toBe("Print log");
    expect(at("/decks/plans/blight-curse")).toBeNull();
    expect(at("/decks/plans/get/trip")).toBe("Get the cards");
    expect(at("/lab/runs/abc")).toBe("Lab runs");
    expect(at("/sharing/compare/pat")).toBe("Trade with a friend");
    // Not for this account: the page still belongs to the tab, with no entry to mark.
    expect(at("/lab/datasets", account)).toBeNull();
    // Every account may start a simulation, so its pages are entries for everyone.
    expect(at("/lab/try", account)).toBe("Try a change");
    expect(at("/play/watch", account)).toBe("Watch");
  });
});

interface Me {
  id: string;
  power?: boolean;
  is_admin?: boolean;
  advanced?: boolean;
}

/** The frame's `part` at `path` for `me`, with `owned` as the account's datasets. */
function draw(part: ReactNode, path: string, me: Me | null, owned: unknown[], mythic = false) {
  vi.stubGlobal("location", { origin: "https://yama.ing" });
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(["me"], me);
  if (me) client.setQueryData(["datasets", me.id], owned);
  client.setQueryData(["mythic-bridge"], mythic);
  const html = renderToStaticMarkup(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}>{part}</MemoryRouter></QueryClientProvider>);
  client.clear();
  return html;
}
/** Each screen's strips (styles.css): one without a class of its own is on both. */
const strips = (html: string, other: string) => (html.match(/<nav [^]*?<\/nav>/g) ?? []).filter((nav) => !nav.includes(other)).join("");
const strip = (path: string, me: Me | null = { id: "u1" }, owned: unknown[] = [], mythic = false) => strips(draw(<TabSections />, path, me, owned, mythic), "for-phone");
const phoneStrip = (path: string, me: Me | null = { id: "u1" }, owned: unknown[] = [], mythic = false) => strips(draw(<TabSections />, path, me, owned, mythic), "for-laptop");
const railPages = (path: string, me: Me | null = { id: "u1" }, mythic = false) => draw(<RailPages t={tabOf(path)!} />, path, me, [], mythic);
const current = (html: string) => [...html.matchAll(/<a [^>]*aria-current="(?:page|true)"[^>]*href="([^"]+)"/g)].map((m) => m[1] ?? "");
const links = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1] ?? "");

describe("the strip of a tab's pages", () => {
  it("marks exactly one page current on every page that shows it", () => {
    expect(current(strip("/play/table"))).toEqual(["/play/table"]);
    expect(current(strip("/play"))).toEqual(["/play"]);
    expect(current(strip("/table/games"))).toEqual(["/table/games"]);
    expect(current(strip("/decks"))).toEqual(["/decks"]);
    expect(current(strip("/decks/import"))).toEqual(["/decks"]);
    expect(current(strip("/decks/changes"))).toEqual(["/decks"]);
    expect(current(strip("/lab/p/riders"))).toEqual(["/lab"]);
    expect(current(strip("/decks/builds"))).toEqual(["/decks/builds"]);
    expect(current(strip("/decks/plan/trip"))).toEqual(["/decks/plans"]);
    expect(current(strip("/decks/plans/archived/abc"))).toEqual(["/decks/plans"]);
    expect(current(strip("/decks/plans/get/sourcing"))).toEqual(["/decks/plans/get"]);
    expect(current(strip("/collection/trade"))).toEqual(["/collection/trade"]);
    expect(current(strip("/collection/wishlist"))).toEqual(["/collection/wishlist"]);
    // The wish list is for every account, whatever Advanced says.
    expect(links(strip("/collection"))).toEqual(["/collection", "/collection/wishlist", "/collection/trade"]);
  });

  it("calls only an entry's own address the current page; a page under it marks the place", () => {
    expect(strip("/lab/runs")).toMatch(/aria-current="page"[^>]*href="\/lab\/runs"/);
    expect(strip("/lab/runs/abc")).toMatch(/aria-current="true"[^>]*href="\/lab\/runs"/);
    expect(strip("/decks/import")).toMatch(/aria-current="true"[^>]*href="\/decks"/);
  });

  it("stays off a page that has its own way back, and off tabs with one page", () => {
    for (const path of ["/", "/decks/abc", "/decks/abc/stats", "/decks/plans/blight-curse", "/cards", "/group", "/profile", "/sharing", "/admin", "/nowhere"]) expect(strip(path), path).toBe("");
  });

  it("lists a phone the whole Workshop in one strip, marking Print proxies on every print page", () => {
    const pages = ["/decks/plans", "/decks/plans/get", "/decks/builds", "/decks/checklists", "/print", "/lab/runs", "/lab/try", "/lab/compare"];
    for (const [path, at] of [["/decks/plans", "/decks/plans"], ["/print", "/print"], ["/print/log", "/print"], ["/print/custom/new", "/print"], ["/lab/runs/abc", "/lab/runs"]] as const) {
      expect(links(phoneStrip(path)), path).toEqual(pages);
      expect(current(phoneStrip(path)), path).toEqual([at]);
    }
    // Mythic Tools is a Workshop page there, so the Playgroup page keeps no strip.
    const me = { id: "u1", advanced: true };
    for (const path of ["/group/mythic", "/mythic/sent"]) expect(current(phoneStrip(path, me, [], true)), path).toEqual(["/group/mythic"]);
    expect(phoneStrip("/group", me, [], true)).toBe("");
    expect(phoneStrip("/decks/plans/blight-curse")).toBe("");
    expect(phoneTabOf("/decks/plans/blight-curse/")?.id).toBe("workshop");
    // Any other tab's strip is one for both screens.
    expect(phoneStrip("/decks")).toBe(strip("/decks"));
  });

  it("lists a laptop only its own tab's pages", () => {
    expect(links(strip("/decks/plans"))).toEqual(["/decks/plans", "/decks/plans/get", "/decks/builds", "/decks/checklists"]);
    expect(links(strip("/print/abc"))).toEqual(["/print", "/print/custom", "/print/calibrate", "/print/gear", "/print/log"]);
    expect(current(strip("/print/abc"))).toEqual(["/print"]);
    expect(links(strip("/group", { id: "u1", advanced: true }, [], true))).toEqual(["/group", "/group/mythic"]);
    expect(strip("/group", { id: "u1", advanced: false }, [], true)).toBe("");
  });

  it("lists the simulation pages for every account, and Datasets for accounts that have one", () => {
    const plain = links(strip("/lab/runs"));
    expect(plain).toEqual(["/lab/runs", "/lab/try", "/lab/compare"]);
    expect(links(strip("/lab/runs", { id: "u1", power: true }))).toEqual(plain);
    expect(links(strip("/lab/runs", { id: "u1" }, [{ id: "playgroup-history" }]))).toContain("/lab/datasets");
    expect(links(strip("/lab/runs", { id: "u1", power: true, is_admin: true }))).toContain("/lab/datasets");
    // The Datasets page lists itself while open, whoever is looking, so the strip never comes
    // and goes there while the account's datasets are still being asked for.
    expect(current(strip("/lab/datasets"))).toEqual(["/lab/datasets"]);
    expect(current(strip("/lab/datasets/playgroup-history"))).toEqual(["/lab/datasets"]);
  });

  it("gives someone signed out the public precon and commander pages as document links", () => {
    const html = strip("/decks", null);
    expect(links(html)).toEqual(["/decks", "/decks/browse", "https://yama.ing/precons", "https://yama.ing/commanders", "/check"]);
    expect(links(strip("/decks"))).toEqual(["/decks", "/decks/browse", "/lab", "https://yama.ing/commanders", "/check"]);
    expect(links(strip("/play/table", null))).toEqual(["/play/table", "/play/tabletop", "/play"]);
  });

  it("says online play is in alpha where it is reached", () => {
    const html = strip("/play/table");
    expect(html).toMatch(/href="\/play"[^>]*>Play online<span[^>]*alpha-tag/);
    expect(html.match(/alpha-tag/g)).toHaveLength(1);
  });
});

describe("which screen draws what", () => {
  const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
  /** What `css` hides inside each `query` block, by selector. */
  const hidden = (css: string, query: string) =>
    css.split(/^(?=@media)/m).filter((block) => block.startsWith(`@media (${query}) {`)).flatMap((block) => {
      const body = block.slice(0, block.search(/^\}/m)).replace(/\/\*[^]*?\*\//g, "");
      return [...body.slice(body.indexOf("{") + 1).matchAll(/([^{}]+)\{([^}]*)\}/g)].filter((m) => /display: none/.test(m[2]!)).flatMap((m) => m[1]!.split(",").map((s) => s.trim()));
    });

  it("is one list of pages each: the rail's, or that screen's strip", () => {
    const css = read("./styles.css");
    expect(hidden(css, "min-width: 900px")).toEqual(expect.arrayContaining([".tab-sections.for-phone", '.shell[data-rail="full"] > .tab-sections.in-rail']));
    expect(hidden(css, "max-width: 899px")).toContain(".tab-sections.for-laptop");
    // A phone's bar is its five tabs and nothing of the rail's.
    const phone = css.match(/\.nav \.nav-top,([^{]*)\{\s*display: none/)?.[1] ?? "";
    for (const part of [".nav a.nav-workshop", ".nav .nav-heading", ".nav .nav-pages"]) expect(phone).toContain(part);
  });

  it("has the Print page's own buttons to its other pages only on a phone", () => {
    expect(hidden(read("./print/print.css"), "min-width: 900px")).toContain(".button.pp-phone-link");
  });
});

describe("the open tab's pages in the full rail", () => {
  it("are the strip's, with the same one marked", () => {
    for (const path of ["/play/table", "/decks", "/lab/p/riders", "/collection/wishlist", "/decks/plans/get/trip", "/print/log", "/lab/runs/abc"]) {
      expect(links(railPages(path)), path).toEqual(links(strip(path)));
      expect(current(railPages(path)), path).toEqual(current(strip(path)));
    }
  });

  it("stay on a page with its own way back, none marked, and a tab with one page has none", () => {
    for (const path of ["/decks/abc", "/decks/plans/blight-curse"]) {
      expect(links(railPages(path)).length, path).toBeGreaterThan(1);
      expect(current(railPages(path)), path).toEqual([]);
    }
    for (const path of ["/cards", "/group"]) expect(railPages(path), path).toBe("");
  });
});
