// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, Link, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("./api", async (orig) => ({ ...(await orig<typeof import("./api")>()), api: mock.api }));
import { Shell } from "./App";
import { isWorkspace, RAIL_KEY, railFor, resetRailForTests } from "./rail";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  resetRailForTests();
  // The install banner asks whether Yama runs as an installed app.
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["me"], { id: "u1", email: "pat@example.com", display_name: "Pat Rivers", is_admin: false });
  mock.api.mockReset();
  mock.api.mockImplementation(async (path: string) => {
    if (path === "/api/decks") return [];
    throw new Error(`unexpected ${path}`);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  resetRailForTests();
});

async function show(path: string) {
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: <Shell />,
        children: [
          { path: "decks", element: <main className="page"><Link to="/print/p1">A print project</Link></main> },
          { path: "print", element: <main className="page">Print projects</main> },
          { path: "print/new", element: <main className="page">New project</main> },
          { path: "print/:id", element: <main className="page pp-builder"><Link to="/decks">Decks</Link></main> },
        ],
      },
    ],
    { initialEntries: [path] },
  );
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  );
}

/** The frame goes away (a followed table, the offline screen) and comes back. */
async function away() {
  await act(async () => root.unmount());
  root = createRoot(host);
}

const shell = () => host.querySelector<HTMLElement>(".shell")!;
const toggle = () => host.querySelector<HTMLButtonElement>(".nav-fold")!;
const tabs = () => [...host.querySelectorAll<HTMLAnchorElement>(".nav-list > a")];
const press = (el: HTMLElement) => act(async () => el.click());

describe("the laptop rail", () => {
  it("is full on an ordinary page, with a toggle that says what it will do", async () => {
    await show("/decks");
    expect(shell().dataset.rail).toBe("full");
    expect(toggle().getAttribute("aria-label")).toBe("Collapse sidebar");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    // Full, the tabs have their names in words and no tooltips.
    expect(tabs().map((a) => a.textContent)).toEqual(["Play", "Decks", "Cards", "Scan", "Collection", "Playgroup"]);
    expect(tabs().some((a) => a.dataset.tip)).toBe(false);
  });

  it("goes slim and back from its toggle, and this device remembers the choice", async () => {
    await show("/decks");
    await press(toggle());
    expect(shell().dataset.rail).toBe("slim");
    expect(toggle().getAttribute("aria-label")).toBe("Expand sidebar");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.getItem(RAIL_KEY)).toBe("slim");
    await press(toggle());
    expect(shell().dataset.rail).toBe("full");
    expect(localStorage.getItem(RAIL_KEY)).toBe("full");
  });

  it("opens as this device left it", async () => {
    localStorage.setItem(RAIL_KEY, "slim");
    resetRailForTests();
    await show("/decks");
    expect(shell().dataset.rail).toBe("slim");
  });

  it("keeps every tab's name for a screen reader when slim, and names it on hover", async () => {
    await show("/decks");
    await press(toggle());
    for (const a of tabs()) {
      // The words stay in the link (styles.css hides them from view, not from a screen reader).
      const name = a.querySelector("span")?.textContent;
      expect(name).toBeTruthy();
      expect(a.textContent).toBe(name);
      expect(a.getAttribute("aria-hidden")).toBeNull();
      expect(a.dataset.tip).toBe(name);
    }
    expect(host.querySelector(".nav-home")?.getAttribute("aria-label")).toBe("Yama home");
    const decks = tabs().find((a) => a.textContent === "Decks")!;
    await act(async () => decks.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
    expect(host.querySelector(".rail-tip")?.textContent).toBe("Decks");
    expect(host.querySelector(".rail-tip")?.getAttribute("aria-hidden")).toBe("true");
    // Drawn outside the nav, whose layer would put it under a page's sticky section tabs.
    expect(host.querySelector(".nav .rail-tip")).toBeNull();
    // Escape puts it away.
    await act(async () => decks.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(host.querySelector(".rail-tip")).toBeNull();
    // The keyboard's focus names an item too.
    await act(async () => toggle().focus());
    expect(host.querySelector(".rail-tip")?.textContent).toBe("Expand sidebar");
    await act(async () => toggle().blur());
    expect(host.querySelector(".rail-tip")).toBeNull();
  });

  it("shows you as your avatar alone when slim, your name and sync status kept for a screen reader", async () => {
    await show("/decks");
    await press(toggle());
    const me = host.querySelector<HTMLAnchorElement>(".rail-me")!;
    expect(me.querySelector(".avatar")?.textContent).toBe("PR");
    expect(me.textContent).toContain("Pat Rivers");
    expect(me.dataset.tip).toMatch(/^Pat Rivers: /);
    // No art in the slim rail, so no artist's credit either.
    expect(host.querySelector(".rail-credit")).toBeNull();
  });

  it("lists the open tab's pages under it while full, and leaves them to the strip when slim", async () => {
    await show("/decks");
    const pages = () => [...host.querySelectorAll<HTMLAnchorElement>(".nav-pages a")].map((a) => a.textContent);
    expect(host.querySelector(".nav a.nav-decks + .nav-pages")).not.toBeNull();
    expect(pages()).toEqual(["My decks", "Browse", "Precons", "Commanders", "Check a deck"]);
    expect(host.querySelector(".nav-pages a.active")?.textContent).toBe("My decks");
    expect(host.querySelector(".tab-sections")?.className).toContain("in-rail");
    await press(toggle());
    expect(pages()).toEqual([]);
    expect(host.querySelector(".tab-sections")).not.toBeNull();
  });

  it("scrolls the open tab's pages into view, where the browser answers with a promise too", async () => {
    // Chrome's does; an effect that hands it back to React breaks the frame on the next page.
    const scroll = vi.fn(async () => {});
    Element.prototype.scrollIntoView = scroll as unknown as typeof Element.prototype.scrollIntoView;
    try {
      await show("/print/p1");
      await press(toggle());
      await press(host.querySelector<HTMLAnchorElement>("main a")!);
      expect(scroll).toHaveBeenCalled();
      await press(toggle());
      expect(shell().dataset.rail).toBe("slim");
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it("has the Workshop's tabs under their heading only with Advanced on", async () => {
    await show("/print");
    expect(host.querySelector(".nav-heading")).toBeNull();
    // Without it the rail has no Print tab, so the strip stays to reach that tab's pages.
    expect(host.querySelector(".nav-pages")).toBeNull();
    expect(host.querySelector(".tab-sections.for-laptop")?.className).not.toContain("in-rail");
    await act(async () => client.setQueryData(["me"], { id: "u1", email: "pat@example.com", display_name: "Pat Rivers", is_admin: false, advanced: true }));
    // The query tells the page on its next tick.
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(host.querySelector(".nav-heading")?.textContent).toBe("Workshop");
    expect(tabs().map((a) => a.textContent)).toEqual(["Play", "Decks", "Cards", "Scan", "Collection", "Playgroup", "Plans", "Print", "Simulations"]);
    expect([...host.querySelectorAll(".nav-pages a")].map((a) => a.textContent)).toEqual(["Projects", "Custom cards", "Calibrate", "Equipment", "Print log"]);
    expect(host.querySelector(".tab-sections.for-laptop")?.className).toContain("in-rail");
  });

  it("starts slim on a workspace page until someone chooses", async () => {
    await show("/print/p1");
    expect(shell().dataset.rail).toBe("slim");
    expect(shell().dataset.workspace).toBe("true");
    // Leaving for an ordinary page brings the full rail back: nobody chose.
    await press(host.querySelector<HTMLAnchorElement>("main a")!);
    expect(shell().dataset.rail).toBe("full");
    expect(shell().dataset.workspace).toBeUndefined();
  });

  it("follows the choice everywhere once it is made, workspaces included", async () => {
    await show("/print/p1");
    await press(toggle());
    expect(shell().dataset.rail).toBe("full");
    expect(localStorage.getItem(RAIL_KEY)).toBe("full");
    await press(host.querySelector<HTMLAnchorElement>("main a")!);
    expect(shell().dataset.rail).toBe("full");
    await press(toggle());
    await press(host.querySelector<HTMLAnchorElement>("main a")!);
    expect(host.querySelector("main")?.className).toContain("pp-builder");
    expect(shell().dataset.rail).toBe("slim");
  });

  it("picks up a choice another tab made while the frame was away", async () => {
    await show("/decks");
    expect(shell().dataset.rail).toBe("full");
    await away();
    localStorage.setItem(RAIL_KEY, "slim");
    await show("/decks");
    expect(shell().dataset.rail).toBe("slim");
  });

  it("still toggles where this device's storage is blocked", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    resetRailForTests();
    await show("/decks");
    expect(shell().dataset.rail).toBe("full");
    await press(toggle());
    expect(shell().dataset.rail).toBe("slim");
    // Kept in memory while the page is open, even when the frame goes away and comes back.
    await away();
    await show("/decks");
    expect(shell().dataset.rail).toBe("slim");
  });
});

describe("which pages are workspaces", () => {
  it("is a print project, not the list, a new one, the log or a shared one", () => {
    expect(isWorkspace("/print/p1")).toBe(true);
    expect(isWorkspace("/print/p1/")).toBe(true);
    for (const path of ["/print", "/print/new", "/print/log", "/print/calibrate", "/print/custom", "/print/custom/", "/print/custom/new", "/print/s/tok", "/decks", "/", "/decks/print"]) expect(isWorkspace(path)).toBe(false);
  });

  it("decides the rail only while nobody has chosen", () => {
    expect(railFor(null, "/print/p1")).toBe("slim");
    expect(railFor(null, "/decks")).toBe("full");
    expect(railFor("full", "/print/p1")).toBe("full");
    expect(railFor("slim", "/decks")).toBe("slim");
  });
});
