// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, Link, Outlet, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), api: mock.api }));
// Holo stamps are looked at on MPC Autofill's image service: here every picture has none.
vi.mock("./stamps", () => ({ checkStamp: vi.fn(async () => false), knownStamp: () => undefined, useStamp: () => undefined }));
import { cleanSettings, DEFAULT_SETTINGS } from "@yama/core/print";
import { mpcXml } from "@yama/core/plan";
import { ApiError } from "../api";
import { mpcOrderOf } from "./ExportDialog";
import { PrintBuilder } from "./PrintBuilder";
import { PrintProjects } from "./PrintProjects";
import { SharedPrint } from "./SharedPrint";

const SOL = "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE";
const BACK = "1LrVX0pUcye9n_0RtaDNVl2xPrQgn7CYf";
const doc = {
  cards: [
    { id: "a", name: "Sol Ring", count: 4, front: { src: "mpc", id: SOL, source: "Chilli", dpi: 1200 } },
    { id: "b", name: "Delver of Secrets // Insectile Aberration", count: 1, backName: "Insectile Aberration", front: null, back: null },
  ],
  back: { src: "mpc", id: BACK },
  // The back face behind its front, as these counts were written for; "beside" is core's to test.
  settings: { page: "letter", dfcBacks: "behind" },
};
const project = { id: "p1", name: "Blue tricks", copies: 5, version: 3, visibility: "private", share_token: null, deck_id: null, created_at: "2026-12-06T10:00:00Z", updated_at: "2026-12-06T10:00:00Z", doc };

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["me"], { id: "u1", email: "pat@example.com", display_name: "Pat", is_admin: false });
  mock.api.mockReset();
  mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { version?: number } }) => {
    if (path === "/api/print/projects/p1" && !init?.method) return project;
    if (path === "/api/print/projects/p2" && !init?.method) return { ...project, id: "p2", name: "Red burn", version: 7, doc: { ...doc, cards: [doc.cards[0]] } };
    if (path === "/api/print/projects/p1" && init?.method === "PUT") return { ...project, version: (init.json?.version ?? 0) + 1 };
    if (path === "/api/print/defaults") return { settings: null };
    if (path === "/api/mpc/images") return { cards: { "Sol Ring": [{ id: SOL, name: "Sol Ring.png", source: "Chilli", dpi: 1200, size: null, ext: "png" }] }, tokens: {}, cardbacks: [], source: "MPC Autofill", fetched_at: "2026-12-06T10:00:00Z" };
    if (path === "/api/print/projects") return { projects: [{ ...project, lines: 2, cover: { name: "Sol Ring", front: doc.cards[0]!.front } }], max: 200 };
    if (path === "/api/public/print/tok") return { name: "Blue tricks", doc, visibility: "link", copies: 5, updated_at: "2026-12-06T10:00:00Z", handle: "pat" };
    if (path === "/api/decks") return [];
    if (path.startsWith("/api/print/log")) return { entries: [], next: null };
    if (path === "/api/print/profiles") return { profiles: [], max: 50 };
    throw new Error(`unexpected ${path}`);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
});

async function show(path: string) {
  // A data router, as the app has: the builder asks before leaving work that couldn't be saved.
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: (
          <>
            <Outlet />
            <Link to="/print/p2" className="test-next">Next project</Link>
          </>
        ),
        children: [
          { path: "print", element: <PrintProjects /> },
          { path: "print/s/:token", element: <SharedPrint /> },
          { path: "print/:id", element: <PrintBuilder /> },
        ],
      },
    ],
    { initialEntries: [path] },
  );
  await act(async () =>
    root.render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </StrictMode>,
    ),
  );
}

const settled = (check: () => void, timeout = 3000) => vi.waitFor(async () => { await act(async () => {}); check(); }, { timeout });
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label)!;

describe("the print builder", () => {
  it("shows the project's cards, its sheet and what still needs a picture", async () => {
    await show("/print/p1");
    await settled(() => expect(host.querySelector<HTMLInputElement>(".pp-name")?.value).toBe("Blue tricks"));
    const text = host.textContent!;
    expect(text).toContain("Sol Ring");
    // The resolution in its badge, the source beside it (not said twice).
    expect(text).toContain("1200 dpi  MPC Autofill, Chilli");
    expect(text).toContain("No picture for its back face");
    // Five copies on one Letter sheet of nine.
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(5);
    expect(host.querySelector(".pp-guides line")).not.toBeNull();
    expect(host.querySelector(`img[src*="${SOL}"]`)).not.toBeNull();
  });

  it("saves a change against the version it was made from, and undoes it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show("/print/p1");
      await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
      await act(async () => button("One more Sol Ring").click());
      expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(6);
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      await settled(() => expect(mock.api.mock.calls.some(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT")).toBe(true));
      const put = mock.api.mock.calls.find(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT")!;
      expect(put[1].json.version).toBe(3);
      expect(put[1].json.doc.cards[0].count).toBe(5);
      await act(async () => button("Undo").click());
      expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prints a card's copies with different pictures, shared out evenly, as one undo step", async () => {
    const OTHER = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: object) => {
      if (path !== "/api/mpc/images") return base(path, init);
      const img = (id: string, source: string) => ({ id, name: "Sol Ring.png", source, dpi: 1200, size: null, ext: "png" });
      return { cards: { "Sol Ring": [img(SOL, "Chilli"), img(OTHER, "MrTeferi")] }, tokens: {}, cardbacks: [], source: "MPC Autofill", fetched_at: "2026-12-06T10:00:00Z" };
    });
    const shown = (id: string) => host.querySelectorAll(`.pp-page .pp-slot img[src*="${id}"]`).length;
    const tile = (words: string) => [...document.querySelectorAll<HTMLButtonElement>(".pp-choice")].find((b) => b.title.includes(words))!;
    await show("/print/p1");
    await settled(() => expect(shown(SOL)).toBe(4));
    await act(async () => button("Different pictures on the copies of Sol Ring").click());
    await settled(() => expect(tile("MrTeferi")).toBeDefined());
    expect(button("Use these pictures").disabled).toBe(true);
    expect(tile("Chilli").textContent).toContain("4 copies");
    await act(async () => tile("MrTeferi").click());
    // The picker stays open, and nothing changes until they're used.
    expect(tile("MrTeferi").textContent).toContain("2 copies");
    expect(shown(OTHER)).toBe(0);
    await act(async () => button("One more with MPC Autofill, Chilli").click());
    expect(document.querySelector(".pp-mix-bar")!.textContent).toContain("4 copies, 2 pictures");
    // A picture taken out and put back is its own line again; the page's Undo waits behind the picker.
    await act(async () => tile("Chilli").click());
    await act(async () => tile("Chilli").click());
    await act(async () => button("One more with Sol Ring, MPC Autofill, Chilli").click());
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true })));
    // Closing, or leaving the page, asks first; Keep editing keeps what was chosen.
    for (const away of [() => button("Close").click(), () => host.querySelector<HTMLAnchorElement>(".test-next")!.click()]) {
      await act(async () => away());
      expect(document.body.textContent).toContain("If you leave now, the pictures you chose will be lost.");
      await act(async () => button("Keep editing").click());
      expect(document.querySelector(".pp-mix-bar")!.textContent).toContain("4 copies, 2 pictures");
    }
    await act(async () => button("Use these pictures").click());
    expect(document.querySelector(".pp-picker")).toBeNull();
    expect([shown(SOL), shown(OTHER)]).toEqual([3, 1]);
    expect(host.querySelectorAll(".pp-line")).toHaveLength(3);
    await act(async () => button("Undo").click());
    expect([shown(SOL), shown(OTHER)]).toEqual([4, 0]);
  });

  it("lets a full project trade one picture for another, but not add one", async () => {
    const [A, B] = ["1AbCdEfGhIjKlMnOpQrStUvWxYz012345", "1ZbCdEfGhIjKlMnOpQrStUvWxYz012345"];
    const base = mock.api.getMockImplementation()!;
    const sol = (id: string, image: string) => ({ id, name: "Sol Ring", count: 2, front: { src: "mpc", id: image, source: "Chilli", dpi: 1200, picked: true } });
    const cards = [sol("a", SOL), sol("b", A), ...Array.from({ length: 998 }, (_, i) => ({ id: `z${i}`, name: "Plains", count: 1, front: null }))];
    const img = (id: string, source: string) => ({ id, name: "Sol Ring.png", source, dpi: 1200, size: null, ext: "png" });
    mock.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/api/print/projects/p1" && !init?.method) return { ...project, doc: { ...doc, cards } };
      if (path === "/api/mpc/images") return { cards: { "Sol Ring": [img(SOL, "Chilli"), img(A, "MrTeferi"), img(B, "Third")] }, tokens: {}, cardbacks: [], source: "MPC Autofill", fetched_at: "2026-12-06T10:00:00Z" };
      return base(path, init);
    });
    const tile = (words: string) => [...document.querySelectorAll<HTMLButtonElement>(".pp-choice")].find((b) => b.title.includes(words))!;
    const bar = () => document.querySelector(".pp-mix-bar")!.textContent;
    await show("/print/p1");
    // A thousand cards take a slow CI machine over 3 seconds to draw (2 Jan 2027).
    await settled(() => expect(button("Different pictures on the copies of Sol Ring")).toBeDefined(), 20_000);
    await act(async () => button("Different pictures on the copies of Sol Ring").click());
    await settled(() => expect(tile("Third")).toBeDefined());
    await act(async () => tile("Third").click());
    expect(bar()).toContain("no room for another");
    await act(async () => tile("MrTeferi").click());
    await act(async () => tile("Third").click());
    expect(bar()).toContain("4 copies, 2 pictures");
    expect(bar()).not.toContain("no room");
    // The line taken out can't come back on top of the one that took its place.
    await act(async () => tile("MrTeferi").click());
    expect(bar()).toContain("no room for another");
    await act(async () => host.querySelector<HTMLAnchorElement>(".test-next")!.click());
    await act(async () => button("Leave without saving").click());
    await settled(() => expect(host.querySelector<HTMLInputElement>(".pp-name")?.value).toBe("Red burn"));
    expect(document.querySelector(".pp-picker")).toBeNull();
  }, 40_000);

  it("takes its profile's new numbers while it follows them, and keeps one typed here as its own", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const at = { created_at: "2026-12-06T10:00:00Z", updated_at: "2026-12-06T10:00:00Z", name: "Matte", printer: "ET-8550", paper: "Matte 250g", notes: "", default: true };
      const kept = cleanSettings({ page: "letter", flip: "hand", landscape: true, backOffsetY: 0.4, brightness: 5 });
      const live = { liveBacks: true, liveColour: true, liveCutOffset: true, liveCutSettings: true };
      const profile = {
        ...at, id: "matte001", printer_id: "printer1", paper_id: "paperm01", cutter_id: "", cutter: "", settings: kept,
        numbers: { backs: "gear", colour: "gear", cut_offset: "unset", cut_settings: "unset" }, gear_numbers: { backs: { "hand/landscape": { backOffsetY: 0.4 } }, colour: { "": { brightness: 5 } } },
      };
      const answer = mock.api.getMockImplementation()!;
      mock.api.mockImplementation(async (path: string, init?: { method?: string }) => {
        if (path === "/api/print/profiles") return { profiles: [profile], max: 50 };
        // Its own copy of the colour, from before: following only the backs.
        if (path === "/api/print/projects/p1" && !init?.method) return { ...project, doc: { ...doc, settings: { ...doc.settings, ...live, liveColour: false, flip: "hand", landscape: true, profileId: "matte001", backOffsetY: 0.1, brightness: 12 } } };
        return answer(path, init);
      });
      const saved = () => mock.api.mock.calls.filter(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT").at(-1)?.[1].json.doc.settings;
      await show("/print/p1");
      await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      await settled(() => expect(saved()).toMatchObject({ backOffsetY: 0.4, liveBacks: true, brightness: 12, liveColour: false }));
      // Not a change of the user's to undo.
      expect(button("Undo").disabled).toBe(true);
      // The layout's Backs tab, not the preview's Backs side.
      await act(async () => [...document.querySelectorAll("button")].filter((b) => b.textContent === "Backs").at(-1)!.click());
      const field = [...document.querySelectorAll("label")].find((l) => l.textContent?.startsWith("Backs down"))!.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "1");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      await settled(() => expect(saved()).toMatchObject({ backOffsetY: 1, liveBacks: false, liveCutOffset: true }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes quick changes to one count one undo step, and undoes no further", async () => {
    await show("/print/p1");
    await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
    await act(async () => button("One fewer Sol Ring").click());
    await act(async () => {
      button("One more Delver of Secrets // Insectile Aberration").click();
      button("One more Delver of Secrets // Insectile Aberration").click();
    });
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(6);
    await act(async () => button("Undo").click());
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(4);
    await act(async () => button("Undo").click());
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(5);
  });

  it("drops a custom card's private type line when its line is renamed, as the new name can be shared", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const custom = { id: "c", name: "Secret title", nameFromFile: true, type: "Private words", count: 1, front: { src: "custom", id: "custom-card-01", rev: 1 } };
      const answer = mock.api.getMockImplementation()!;
      mock.api.mockImplementation(async (path: string, init?: { method?: string }) =>
        path === "/api/print/projects/p1" && !init?.method ? { ...project, doc: { ...doc, cards: [custom] } } : path.startsWith("/api/print/custom-cards") ? { cards: [], max: 1000 } : answer(path, init),
      );
      await show("/print/p1");
      await settled(() => expect(host.querySelector(".pp-line-more")).not.toBeNull());
      await act(async () => host.querySelector<HTMLElement>(".pp-line-more summary, .pp-line-more button")!.click());
      const name = [...host.querySelectorAll<HTMLInputElement>(".pp-line-more input")].find((i) => i.value === "Secret title")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Dragon");
        name.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      const put = () => mock.api.mock.calls.find(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT");
      await settled(() => expect(put()).toBeDefined());
      const line = put()![1].json.doc.cards[0];
      expect(line.name).toBe("Dragon");
      expect(line.type).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts afresh on another project", async () => {
    await show("/print/p1");
    await settled(() => expect(host.querySelector<HTMLInputElement>(".pp-name")?.value).toBe("Blue tricks"));
    await act(async () => button("One more Sol Ring").click());
    await act(async () => (host.querySelector(".test-next") as HTMLAnchorElement).click());
    await settled(() => expect(host.querySelector<HTMLInputElement>(".pp-name")?.value).toBe("Red burn"));
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(4);
    expect(button("Undo").disabled).toBe(true);
    // Leaving the first project saved its change, against its own version.
    await settled(() => expect(mock.api.mock.calls.some(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT" && i.json.version === 3)).toBe(true));
    expect(mock.api.mock.calls.some(([p, i]) => p === "/api/print/projects/p2" && i?.method === "PUT")).toBe(false);
  });

  it("gives a plain card's own back to that card's lines only", async () => {
    const plain = {
      ...project,
      doc: {
        ...doc,
        cards: [
          { id: "a", name: "Sol Ring", count: 1, front: { src: "mpc", id: SOL } },
          { id: "c", name: "Sol Ring", count: 1, front: { src: "mpc", id: SOL } },
          { id: "d", name: "Island", count: 1, front: { src: "mpc", id: SOL } },
        ],
      },
    };
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { version?: number } }) => (path === "/api/print/projects/p1" && !init?.method ? plain : base(path, init)));
    const back = `${"k".repeat(25)}`;
    client.setQueryData(["print-mpc-backs"], [{ id: back, name: "Back.png", source: "Backs", dpi: 800, size: null, ext: "png" }]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show("/print/p1");
      await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
      // Sol Ring's More, then Give this card a different back.
      await act(async () => button("Give this card a different back").click());
      await settled(() => expect(document.body.textContent).toContain("Use for every Sol Ring in this project"));
      await act(async () => (document.querySelector('[role=dialog] input[type=checkbox]') as HTMLInputElement).click());
      // Magic's own back comes first, then MPC Autofill's backs: this picks MPC Autofill's.
      await settled(() => expect(document.querySelector('[role=dialog] .pp-choice[title*="Backs"]')).not.toBeNull());
      expect((document.querySelector("[role=dialog] .pp-choice") as HTMLElement).title).toContain("Official Magic card back");
      await act(async () => (document.querySelector('[role=dialog] .pp-choice[title*="Backs"]') as HTMLButtonElement).click());
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      await settled(() => expect(mock.api.mock.calls.some(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT")).toBe(true));
      const put = mock.api.mock.calls.find(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT")!;
      const backs = put[1].json.doc.cards.map((c: { name: string; back?: { id: string } | null }) => [c.name, c.back?.id ?? null]);
      expect(backs).toEqual([
        ["Sol Ring", back],
        ["Sol Ring", back],
        ["Island", null],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks a project done, and records that its pictures have no holo stamp", async () => {
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { status?: string; version?: number } }) =>
      path === "/api/print/projects/p1/status" ? { status: init?.json?.status, done_at: "2026-12-07T10:00:00Z" } : base(path, init),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show("/print/p1");
      await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
      await act(async () => button("Done").click());
      await settled(() => expect(mock.api.mock.calls.some(([p, i]) => p === "/api/print/projects/p1/status" && i?.json?.status === "done")).toBe(true));
      // The stamp pass looked at Sol Ring's picture (none): saved with the project.
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      await settled(() => expect(mock.api.mock.calls.some(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT" && i.json.doc.cards[0].front.stamp === false)).toBe(true));
    } finally {
      vi.useRealTimers();
    }
  });

  it("changes only the card back of the default profile, not the numbers it was read with", async () => {
    client.setQueryData(["print-mpc-backs"], [{ id: "k".repeat(25), name: "Proxy The Gathering.png", source: "JuxT Cardbacks", dpi: 1210, size: null, ext: "png" }]);
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/api/print/defaults") return { settings: { ...DEFAULT_SETTINGS, profileId: "matte001", cutShiftY: -0.6 } };
      if (path === "/api/print/profiles/matte001") return { id: "matte001", settings: {} };
      return base(path, init);
    });
    await show("/print/p1");
    await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
    await act(async () => (host.querySelector(".pp-back .pp-line-pic") as HTMLButtonElement).click());
    await settled(() => expect(document.body.textContent).toContain("New projects start with the back I pick"));
    await act(async () => (document.querySelector('[role=dialog] input[type=checkbox]') as HTMLInputElement).click());
    await act(async () => (document.querySelector("[role=dialog] .pp-choice") as HTMLButtonElement).click());
    await settled(() => expect(document.body.textContent).toContain("New projects will start with this card back."));
    expect(mock.api.mock.calls.filter(([p, i]) => i?.method && p.startsWith("/api/print/") && !p.startsWith("/api/print/projects")).map(([p, i]) => [p, i.method, i.json])).toEqual([["/api/print/profiles/matte001", "PATCH", { settings: { cardBack: "magic" } }]]);
  });

  it("makes a card back the one new projects start with", async () => {
    client.setQueryData(["print-mpc-backs"], [{ id: "k".repeat(25), name: "Proxy The Gathering.png", source: "JuxT Cardbacks", dpi: 1210, size: null, ext: "png" }]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show("/print/p1");
      await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
      await act(async () => (host.querySelector(".pp-back .pp-line-pic") as HTMLButtonElement).click());
      await settled(() => expect(document.body.textContent).toContain("New projects start with the back I pick"));
      await act(async () => (document.querySelector('[role=dialog] input[type=checkbox]') as HTMLInputElement).click());
      // Magic's own, first in the list.
      await act(async () => (document.querySelector("[role=dialog] .pp-choice") as HTMLButtonElement).click());
      await settled(() => expect(mock.api.mock.calls.some(([p, i]) => p === "/api/print/defaults" && i?.method === "PUT")).toBe(true));
      const put = mock.api.mock.calls.find(([p, i]) => p === "/api/print/defaults" && i?.method === "PUT")!;
      expect(put[1].json.settings.cardBack).toBe("magic");
      // The profile this makes keeps double-faced cards as new projects have them.
      expect(cleanSettings(put[1].json.settings)).toMatchObject({ dfcBacks: "pair", dfcOwnSheet: true });
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      await settled(() => expect(mock.api.mock.calls.some(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT")).toBe(true));
      const saved = mock.api.mock.calls.find(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT")!;
      expect(saved[1].json.doc.back.id).toBe("0aeebaf5-8c7d-4636-9e82-8c27447861f7");
      expect(saved[1].json.doc.settings.cardBack).toBe("magic");
      expect(document.body.textContent).toContain("New projects will start with this card back.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("picks Yama's scan of the official back", async () => {
    client.setQueryData(["print-mpc-backs"], []);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show("/print/p1");
      await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
      await act(async () => (host.querySelector(".pp-back .pp-line-pic") as HTMLButtonElement).click());
      await settled(() => expect(document.body.textContent).toContain("Official Magic card back, scanned"));
      // Second in the list, after Scryfall's.
      await act(async () => (document.querySelectorAll("[role=dialog] .pp-choice")[1] as HTMLButtonElement).click());
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      await settled(() => expect(mock.api.mock.calls.some(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT")).toBe(true));
      const saved = mock.api.mock.calls.find(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT")!;
      expect(saved[1].json.doc.back).toEqual({ src: "yama", id: "magic-back", picked: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("picks Yama's Proxy: The Gathering back", async () => {
    client.setQueryData(["print-mpc-backs"], []);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show("/print/p1");
      await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
      await act(async () => (host.querySelector(".pp-back .pp-line-pic") as HTMLButtonElement).click());
      await settled(() => expect(document.body.textContent).toContain("Proxy: The Gathering card back"));
      // Third in the list, after Scryfall's and Yama's scanned official back.
      await act(async () => (document.querySelectorAll("[role=dialog] .pp-choice")[2] as HTMLButtonElement).click());
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      await settled(() => expect(mock.api.mock.calls.some(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT")).toBe(true));
      const saved = mock.api.mock.calls.find(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT")!;
      expect(saved[1].json.doc.back).toEqual({ src: "yama", id: "proxy-back", picked: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("finds each built-in back by its own words in the backs' filter", async () => {
    client.setQueryData(["print-mpc-backs"], []);
    await show("/print/p1");
    await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
    await act(async () => (host.querySelector(".pp-back .pp-line-pic") as HTMLButtonElement).click());
    await settled(() => expect(document.querySelector("[role=dialog] input[type=search]")).not.toBeNull());
    const filter = document.querySelector("[role=dialog] input[type=search]") as HTMLInputElement;
    const shown = () => [...document.querySelectorAll("[role=dialog] .pp-choice")].map((b) => b.getAttribute("title"));
    const type = (v: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(filter, v);
        filter.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await type("yama");
    expect(shown()).toEqual([
      "Official Magic card back, scanned for Yama, 1200 dpi",
      "Proxy: The Gathering card back, made for Yama, 1200 dpi",
      "Proxy: The Gathering (bleed-tolerant), 6 mm real bleed, no border, made for Yama, 1200 dpi",
      "Official Magic card back (bleed-tolerant), 6 mm real bleed, no border, made for Yama, 1200 dpi",
      "Five-Color Compass (bleed-tolerant), 6 mm real bleed, no border, made for Yama, 1200 dpi",
      "Arcane Filigree, seamless sheet pattern, edge-to-edge bleed, made for Yama, 1200 dpi",
      "Celestial Astrolabe, seamless sheet pattern, edge-to-edge bleed, made for Yama, 1200 dpi",
      "Diamond Grimoire Leather, seamless sheet pattern, edge-to-edge bleed, made for Yama, 1200 dpi",
    ]);
    await type("Bleed-tolerant");
    expect(shown()).toHaveLength(6);
    await type("Five-Color Compass");
    expect(shown()).toEqual(["Five-Color Compass (bleed-tolerant), 6 mm real bleed, no border, made for Yama, 1200 dpi"]);
    await type("Proxy: The Gathering");
    expect(shown()).toEqual([
      "Proxy: The Gathering card back, made for Yama, 1200 dpi",
      "Proxy: The Gathering (bleed-tolerant), 6 mm real bleed, no border, made for Yama, 1200 dpi",
    ]);
    await type("seamless");
    expect(shown()).toEqual([
      "Arcane Filigree, seamless sheet pattern, edge-to-edge bleed, made for Yama, 1200 dpi",
      "Celestial Astrolabe, seamless sheet pattern, edge-to-edge bleed, made for Yama, 1200 dpi",
      "Diamond Grimoire Leather, seamless sheet pattern, edge-to-edge bleed, made for Yama, 1200 dpi",
    ]);
    await type("scryfall");
    expect(shown()).toEqual(["Official Magic card back, from Scryfall, 300 dpi"]);
    await type("");
    const boxes = [...document.querySelectorAll<HTMLInputElement>("[role=dialog] .pp-picker-filters input[type=checkbox]")];
    // First checkbox: 1200 dpi only (drops Scryfall 300 dpi, keeps all 8 Yama 1200 dpi backs).
    await act(async () => boxes[0]!.click());
    expect(shown()).toHaveLength(8);
    expect(shown()[0]).toBe("Official Magic card back, scanned for Yama, 1200 dpi");
    // Second checkbox: Bleed-tolerant only (keeps strictly the 6 bleed-tolerant backs).
    await act(async () => boxes[1]!.click());
    expect(shown()).toEqual([
      "Proxy: The Gathering (bleed-tolerant), 6 mm real bleed, no border, made for Yama, 1200 dpi",
      "Official Magic card back (bleed-tolerant), 6 mm real bleed, no border, made for Yama, 1200 dpi",
      "Five-Color Compass (bleed-tolerant), 6 mm real bleed, no border, made for Yama, 1200 dpi",
      "Arcane Filigree, seamless sheet pattern, edge-to-edge bleed, made for Yama, 1200 dpi",
      "Celestial Astrolabe, seamless sheet pattern, edge-to-edge bleed, made for Yama, 1200 dpi",
      "Diamond Grimoire Leather, seamless sheet pattern, edge-to-edge bleed, made for Yama, 1200 dpi",
    ]);
  });

  it("offers the official back when MPC Autofill doesn't answer", async () => {
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { cardbacks?: boolean } }) => {
      if (path === "/api/mpc/images" && init?.json?.cardbacks) throw new Error("MPC Autofill didn't answer");
      return base(path, init);
    });
    await show("/print/p1");
    await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
    await act(async () => (host.querySelector(".pp-back .pp-line-pic") as HTMLButtonElement).click());
    await settled(() => expect(document.body.textContent).toContain("MPC Autofill didn't answer"));
    expect((document.querySelector("[role=dialog] .pp-choice") as HTMLElement).title).toContain("Official Magic card back");
  });

  it("opens the picture picker, layout tabs, backs cue and the print dialog with the feed guide", async () => {
    await show("/print/p1");
    await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
    // Switching Layout tabs shows the Backs feed guide and toggle.
    const layoutBacks = [...host.querySelectorAll<HTMLButtonElement>(".pp-layout-tabs button")].find((b) => b.textContent?.trim() === "Backs")!;
    await act(async () => layoutBacks.click());
    expect(host.querySelector(".pp-feed-guide")).not.toBeNull();
    expect(host.textContent).toContain("Print turn-over directions on both sides");
    // Switching the sheet preview to Backs shows the one-line orientation cue.
    const sheetBacks = [...host.querySelectorAll<HTMLButtonElement>(".pp-sheet-bar button")].find((b) => b.textContent?.trim() === "Backs")!;
    await act(async () => sheetBacks.click());
    expect(host.querySelector(".pp-sheet-cue")?.textContent).toContain("Long-edge duplex");
    // Compact desktop footer keeps the unofficial notice visible.
    expect(host.querySelector("footer.pp-credit")?.textContent).toContain("Unofficial fan software");

    await act(async () => (host.querySelector(".pp-lines .pp-line-pic") as HTMLButtonElement).click());
    await settled(() => expect(document.body.textContent).toContain("Picture for Sol Ring"));
    expect(document.body.textContent).toContain("Use for every Sol Ring in this project");
    await act(async () => button("Close").click());
    await act(async () => button("Print").click());
    await settled(() => expect(document.body.textContent).toContain("Make the PDF"));
    // Export dialog shows the visual flip/feed guide when printing backs.
    await act(async () => button("Fronts and backs").click());
    expect(document.querySelector("[role=dialog] .pp-feed-guide")).not.toBeNull();
    const dialogFronts = [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find((b) => b.textContent?.trim() === "Fronts")!;
    await act(async () => dialogFronts.click());
    // The Delver has no picture yet: the PDF waits for one.
    expect(document.body.textContent).toContain("No picture yet for Delver of Secrets // Insectile Aberration");
    expect(button("Make the PDF").disabled).toBe(true);
  });

  it("flags split double-faced cards and switches them to two-sided in one click, and finds cards by back face name", async () => {
    const splitDoc = {
      cards: [
        { id: "a", name: "Sol Ring", count: 1, front: { src: "mpc", id: SOL, source: "Chilli", dpi: 1200 } },
        {
          id: "b",
          name: "Clearwater Pathway",
          count: 1,
          backName: "Murkwater Pathway",
          front: { src: "mpc", id: SOL, source: "Chilli", dpi: 1200 },
          back: { src: "mpc", id: BACK, source: "Chilli", dpi: 1200 },
        },
      ],
      back: { src: "mpc", id: BACK },
      settings: { page: "letter", dfcBacks: "beside" },
    };
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { version?: number } }) =>
      path === "/api/print/projects/p1" && !init?.method ? { ...project, doc: splitDoc } : base(path, init),
    );
    await show("/print/p1");
    await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());

    // 1 Sol Ring + 2 split Pathway faces = 3 slots, plus the split-faces banner.
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(3);
    expect(host.textContent).toContain("Split faces");
    expect(host.textContent).toContain("1 double-faced card prints as 2 separate cards");
    expect(host.textContent).toContain("Back face: Murkwater Pathway (prints as 2nd card)");

    // Filter finds the card by its back face name even when c.name only has the front face.
    const findInput = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(findInput, "murkwater");
      findInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelectorAll(".pp-lines .pp-line")).toHaveLength(1);
    expect(host.querySelector(".pp-lines")?.textContent).toContain("Clearwater Pathway");

    // One-click secondary switch collapses Clearwater/Murkwater back to 1 two-sided card (2 slots total).
    await act(async () => button("Two-sided only (1 card)").click());
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(2);
    expect(host.textContent).not.toContain("Split faces");
    expect(host.textContent).toContain("Back face: Murkwater Pathway (prints on back)");
  });

  it("qualifies split double-faced card copy in Layout → Backs when no common card back is chosen", async () => {
    const backlessSplitDoc = {
      cards: [
        {
          id: "b",
          name: "Clearwater Pathway",
          count: 1,
          backName: "Murkwater Pathway",
          front: { src: "mpc", id: SOL, source: "Chilli", dpi: 1200 },
          back: { src: "mpc", id: BACK, source: "Chilli", dpi: 1200 },
        },
      ],
      back: null,
      settings: { page: "letter", dfcBacks: "beside" },
    };
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { version?: number } }) =>
      path === "/api/print/projects/p1" && !init?.method ? { ...project, doc: backlessSplitDoc } : base(path, init),
    );
    await show("/print/p1");
    await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
    const layoutBacks = [...host.querySelectorAll<HTMLButtonElement>(".pp-layout-tabs button")].find((b) => b.textContent === "Backs")!;
    await act(async () => layoutBacks.click());
    expect(host.textContent).toContain("backs stay blank unless you choose a card back");
    expect(host.textContent).not.toContain("(with the regular card back)");
  });

  it("moves double-faced cards to their own sheet in one click and supports Sleeve + two-sided mode", async () => {
    const dfcDoc = {
      cards: [
        { id: "a", name: "Sol Ring", count: 2, front: { src: "mpc", id: SOL, source: "Chilli", dpi: 1200 } },
        {
          id: "b",
          name: "Clearwater Pathway",
          count: 1,
          backName: "Murkwater Pathway",
          front: { src: "mpc", id: SOL, source: "Chilli", dpi: 1200 },
          back: { src: "mpc", id: BACK, source: "Chilli", dpi: 1200 },
        },
      ],
      back: { src: "mpc", id: BACK },
      settings: { page: "letter", dfcBacks: "behind", dfcOwnSheet: false },
    };
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { version?: number } }) =>
      path === "/api/print/projects/p1" && !init?.method ? { ...project, doc: dfcDoc } : base(path, init),
    );
    await show("/print/p1");
    await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());

    // Mixed Sheet 1 shows the two-sided count and one-click Move to own sheet button.
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(3);
    expect(host.textContent).toContain("1 of 3 cards print a back face on the back");
    await act(async () => button("Move to own sheet").click());

    // Sheet 1 now holds only the 2 regular-backed Sol Rings and offers a direct jump to Sheet 2.
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(2);
    expect(host.textContent).toContain("Regular backs only on this sheet");
    await act(async () => button("Two-sided sheet (2)").click());
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(1);
    expect(host.textContent).toContain("Two-sided sheet");
    expect(host.textContent).toContain("1 card prints its back face on the back");

    // Switch Layout → Backs to Front in deck + two-sided (2 cards): CardsPanel updates and Sheet 1 gets the deck-front copy too.
    const layoutBacks = [...host.querySelectorAll<HTMLButtonElement>(".pp-layout-tabs button")].find((b) => b.textContent === "Backs")!;
    await act(async () => layoutBacks.click());
    await act(async () => button("Front in deck + two-sided (2 cards)").click());
    expect(host.textContent).toContain("Back face: Murkwater Pathway (1 deck front + 1 two-sided)");
    // Sheet 2 still has the 1 true two-sided copy; Sheet 1 now has 3 slots (2 Sol Ring + 1 deck-front copy).
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(1);
    await act(async () => button("Previous").click());
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(3);
    expect(host.textContent).toContain("includes 1 deck-front copy");

    // The usual way: both cards two-sided, so both are on the double-faced sheet and Sheet 1 has none.
    await act(async () => button("Two-sided for deck and deck box (2 cards) Recommended").click());
    expect(host.textContent).toContain("Back face: Murkwater Pathway (2 two-sided: deck + deck box)");
    expect(host.textContent).toContain("1 goes in the deck, 1 stays in the deck box");
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(2);
    await act(async () => button("Two-sided sheet (2)").click());
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(2);
    expect(host.textContent).toContain("All 2 cards print their back faces on the back");
  });

  it.each([
    ["paired", "pair" as const, 2, 4, 4],
    ["an odd number of", "behind" as const, 3, 3, 4],
  ])("imports an order of %s double-faced cards in pairs", async (_, dfcBacks, count, ordered, printed) => {
    const delver = { id: "d", name: "Delver of Secrets // Insectile Aberration", count, backName: "Insectile Aberration", front: { src: "mpc" as const, id: SOL }, back: { src: "mpc" as const, id: "9".repeat(33) } };
    const paired = { v: 1 as const, name: "Order", cards: [delver], back: { src: "mpc" as const, id: BACK }, settings: { ...DEFAULT_SETTINGS, dfcBacks } };
    const { order } = mpcOrderOf(paired, "(S30) Standard Smooth", false);
    expect(order!.quantity).toBe(ordered);
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { version?: number } }) => {
      if (path === "/api/print/projects/p1" && !init?.method) return { ...project, doc: { ...doc, cards: [], settings: { page: "letter", dfcBacks: "pair" } } };
      if (path === "/api/print/resolve") return { cards: [{ name: "Delver of Secrets", found: true, card: delver.name, oracle_id: "o1", back_name: delver.backName }] };
      return base(path, init);
    });
    await show("/print/p1");
    await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
    const input = host.querySelector<HTMLInputElement>('input[aria-label="MPC Autofill order.xml"]')!;
    Object.defineProperty(input, "files", { value: [new File([mpcXml(order!)], "order.xml", { type: "text/xml" })] });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await settled(() => expect(host.textContent).toContain("two-sided: deck + deck box"));
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(printed);
    // A card beyond the order's own is said, never added in silence.
    expect(host.textContent!.includes("so 1 more prints than the order had")).toBe(printed > ordered);
  });

  it("checks cards to reprint in the list and on the sheet, previews repacked reprint sheets, saves, and clears", async () => {
    const cards = Array.from({ length: 12 }, (_, i) => ({
      id: `c${i}`,
      name: i === 0 ? "Sol Ring" : `Card ${i + 1}`,
      count: i === 0 ? 3 : 1,
      front: { src: "mpc", id: SOL, source: "Chilli", dpi: 1200 },
    }));
    const fullDoc = { cards, back: { src: "mpc", id: BACK }, settings: { page: "letter", dfcBacks: "behind" } };
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { version?: number } }) =>
      path === "/api/print/projects/p1" && !init?.method ? { ...project, doc: fullDoc } : base(path, init),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show("/print/p1");
      await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());
      // Full project: 14 copies on 2 sheets (9 on sheet 1, 5 on sheet 2).
      expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(9);

      // Check Sol Ring (3 copies in project -> defaults to 1 reprint copy) and bump reprint count to 2.
      const solCheck = host.querySelector<HTMLInputElement>('input[aria-label="Mark Sol Ring for reprint"]')!;
      await act(async () => solCheck.click());
      expect(host.textContent).toContain("1 of 3");
      await act(async () => button("One more reprint of Sol Ring").click());
      expect(host.textContent).toContain("2 of 3");

      // Pick a card directly on the sheet preview via "Pick to reprint".
      await act(async () => button("Pick to reprint").click());
      expect(host.textContent).toContain("Click cards on this sheet to mark them for reprint (2 marked)");
      // Click slot 3 (Card 2, since Sol Ring occupies slots 0, 1, 2).
      const card2Slot = host.querySelector<HTMLButtonElement>('button[aria-label="Mark Card 2 for reprint"]')!;
      await act(async () => card2Slot.click());
      expect(host.textContent).toContain("(3 marked)");
      // Badge marks the selected slots on the full sheet without shifting any slots.
      expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(9);
      expect(host.querySelectorAll(".pp-slot-badge")).toHaveLength(3);

      // Switch to Reprints preview: packs the 3 reprint cards onto 1 fresh sheet!
      await act(async () => button("Preview reprints").click());
      expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(3);
      expect(host.textContent).toContain("3 cards packed onto 1 sheet (original sheets unchanged)");

      // Filter Cards panel to "To reprint (2)".
      await act(async () => button("To reprint (2)").click());
      expect(host.querySelectorAll(".pp-lines .pp-line")).toHaveLength(2);

      // Header offers "Print reprints (3)" opening ExportDialog straight into Reprint scope.
      await act(async () => button("Print reprints (3)").click());
      expect(document.body.textContent).toContain("Print reprints");
      expect(document.body.textContent).toContain("2× Sol Ring, Card 2");
      await act(async () => button("Close").click());

      // Auto-save persists exact reprint slot keys on PUT.
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      await settled(() => expect(mock.api.mock.calls.some(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT")).toBe(true));
      const put = mock.api.mock.calls.find(([p, i]) => p === "/api/print/projects/p1" && i?.method === "PUT")!;
      expect(put[1].json.doc.cards[0].reprints).toEqual(["0", "1"]);
      expect(put[1].json.doc.cards[1].reprints).toEqual(["0"]);
      expect(put[1].json.doc.cards[2].reprints).toBeUndefined();

      // Clear reprints from Reprints view resets both sheetView and showMode to All, so marking
      // another card later stays on All sheets and in the full Cards list.
      await act(async () => button("Clear").click());
      expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(9);
      expect(host.querySelectorAll(".pp-lines .pp-line")).toHaveLength(12);
      expect(button("Print reprints (3)")).toBeUndefined();

      const card3Check = host.querySelector<HTMLInputElement>('input[aria-label="Mark Card 3 for reprint"]')!;
      await act(async () => card3Check.click());
      // Still showing All sheets (9 slots) and all 12 card lines, not snapping back into Reprints/To reprint!
      expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(9);
      expect(host.querySelectorAll(".pp-lines .pp-line")).toHaveLength(12);

      // Undo unmarks Card 3, then a second Undo restores the cleared 3 marks.
      await act(async () => button("Undo").click());
      await act(async () => button("Undo").click());
      expect(button("Print reprints (3)")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("adds its marked cards to a new reprint project in one save, and Undo can't bring their marks back", async () => {
    const base = mock.api.getMockImplementation()!;
    let now = { ...project, version: 3, doc: { ...doc, cards: [{ ...doc.cards[0]!, reprints: ["0", "1"] }, doc.cards[1]!] } } as typeof project;
    type Sent = { id: string; name: string; version: number; doc: { cards: { name: string; count: number; from?: string; reprints?: string[] }[]; forReprints?: boolean } };
    let sent: Sent[] = [];
    mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: unknown }) => {
      const save = (p: Sent) => (now = { ...now, version: now.version + 1, doc: p.doc as unknown as typeof doc });
      // Opening it learns about holo stamps, which saves: the version moves on.
      if (path === "/api/print/projects/p1") return init?.method ? save(init.json as Sent) : now;
      if (path === "/api/print/projects" && init?.method === "PUT") {
        sent = (init.json as { projects: Sent[] }).projects;
        return { projects: sent.map((p) => (p.id === "p1" ? save(p) : { ...project, ...p, version: 1 })) };
      }
      return base(path, init);
    });
    await show("/print/p1");
    await settled(() => expect(button("Add to a reprint project")).toBeDefined());
    await act(async () => button("Add to a reprint project").click());
    await settled(() => expect(document.body.textContent).toContain("Reprint 01: 2 of 9 spots filled."));
    const version = () => now.version;
    await act(async () => button("Add 2 cards").click());
    await settled(() => expect(document.body.textContent).toContain("Added 2 cards to Reprint 01"));
    expect(sent[0]).toMatchObject({ name: "Reprint 01", version: 0, doc: { forReprints: true, cards: [{ name: "Sol Ring", count: 2, from: "Blue tricks" }] } });
    expect(sent[1]).toMatchObject({ id: "p1", version: version() - 1 });
    expect(sent[1]!.doc.cards.every((c) => !c.reprints)).toBe(true);
    expect(document.querySelector(`a[href="/print/${sent[0]!.id}"]`)?.textContent).toBe("Open Reprint 01");
    await act(async () => button("Close").click());
    expect(button("Add to a reprint project")).toBeUndefined();
    expect(host.querySelector(".pp-status")!.textContent).toContain("Saved.");
    // A later change still saves from the version that save made, and undoing it leaves the marks off.
    await act(async () => host.querySelector<HTMLInputElement>('input[aria-label="Mark Sol Ring for reprint"]')!.click());
    expect(button("Add to a reprint project")).toBeDefined();
    await act(async () => button("Undo").click());
    expect(button("Add to a reprint project")).toBeUndefined();
    if (!(button("Undo") as HTMLButtonElement).disabled) await act(async () => button("Undo").click());
    expect(button("Add to a reprint project")).toBeUndefined();
  });

  it("says so when a project was changed elsewhere, and leaves the marks", async () => {
    const base = mock.api.getMockImplementation()!;
    let version = 3;
    mock.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/api/print/projects/p1") return { ...project, version: init?.method ? ++version : version, doc: { ...doc, cards: [{ ...doc.cards[0]!, reprints: ["0"] }] } };
      if (init?.method === "PUT" && path === "/api/print/projects") throw new ApiError(409, "changed elsewhere");
      if (path.startsWith("/api/print/projects/")) throw new ApiError(404, "no such project");
      return base(path, init);
    });
    await show("/print/p1");
    await settled(() => expect(button("Add to a reprint project")).toBeDefined());
    await act(async () => button("Add to a reprint project").click());
    await settled(() => expect(button("Add 1 card")).toBeDefined());
    await act(async () => button("Add 1 card").click());
    await settled(() => expect(document.body.textContent).toContain("so nothing was added"));
    await act(async () => button("Cancel").click());
    expect(button("Add to a reprint project")).toBeDefined();
  });

  it("hides Move to own sheet in Reprints preview so previewing reprints cannot rearrange original sheets", async () => {
    const dfcDoc = {
      cards: [
        { id: "a", name: "Sol Ring", count: 2, front: { src: "mpc", id: SOL, source: "Chilli", dpi: 1200 }, reprints: ["0"] },
        {
          id: "b",
          name: "Clearwater Pathway",
          count: 1,
          backName: "Murkwater Pathway",
          front: { src: "mpc", id: SOL, source: "Chilli", dpi: 1200 },
          back: { src: "mpc", id: BACK, source: "Chilli", dpi: 1200 },
          reprints: ["0:two_sided"],
        },
      ],
      back: { src: "mpc", id: BACK },
      settings: { page: "letter", dfcBacks: "behind", dfcOwnSheet: false },
    };
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { version?: number } }) =>
      path === "/api/print/projects/p1" && !init?.method ? { ...project, doc: dfcDoc } : base(path, init),
    );
    await show("/print/p1");
    await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());

    // All sheets view offers Move to own sheet.
    expect(button("Move to own sheet")).toBeDefined();
    // Switch to Reprints sheet preview -> Move to own sheet is hidden so it cannot mutate project.settings.dfcOwnSheet.
    await act(async () => button("Reprints (1)").click());
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(2);
    expect(button("Move to own sheet")).toBeUndefined();
  });

  it("shifts sheets toward the leading edge, toggles outer-margin back guides, and prints offsets on the sheet preview", async () => {
    const scmDoc = {
      cards: [{ id: "a", name: "Sol Ring", count: 6, front: { src: "mpc", id: SOL, source: "Chilli", dpi: 1200 } }],
      back: { src: "mpc", id: BACK },
      settings: { page: "letter", card: "standard", landscape: true, columns: 4, rows: 2, bleed: 0.625, registration: "scm", flip: "long" },
    };
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { version?: number } }) =>
      path === "/api/print/projects/p1" && !init?.method ? { ...project, doc: scmDoc } : base(path, init),
    );
    await show("/print/p1");
    await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());

    // Sheet tab shows live full-grid margins and the Portrait 3 x 2 leading-edge preset.
    expect(host.textContent).toContain("Full-grid margins (front): left 11.2 mm, right 11.2 mm");
    await act(async () => button("Portrait 3 × 2 at leading edge").click());
    expect(host.textContent).toMatch(/Full-grid margins \(front\): top \d+\.\d mm, bottom (7[89]|8\d)\.\d mm/);
    // Sheet preview margin label immediately shows the active grid offset!
    expect(host.querySelector(".pp-guides")?.textContent).toContain("Grid right 0.00 mm, down -");
    // Fronts stay guide-free even with outer-margin back guides enabled.
    expect(host.querySelectorAll(".pp-guides line")).toHaveLength(0);

    // Switching to Layout → Backs exposes the one-click outer-margin back guides toggle.
    const layoutBacks = [...host.querySelectorAll<HTMLButtonElement>(".pp-layout-tabs button")].find((b) => b.textContent?.trim() === "Backs")!;
    await act(async () => layoutBacks.click());
    const guidesCheck = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Print cut guides outside the black border on backs"),
    )!;
    expect(guidesCheck).toBeDefined();
    expect(guidesCheck.checked).toBe(true);

    // Sheet preview on Backs renders the margin guide lines outside the black border.
    const sheetBacks = [...host.querySelectorAll<HTMLButtonElement>(".pp-sheet-bar button")].find((b) => b.textContent?.trim() === "Backs")!;
    await act(async () => sheetBacks.click());
    expect(host.querySelectorAll(".pp-guides line").length).toBeGreaterThan(0);

    // Turning the back guides checkbox off clears lines from the back preview without altering fronts.
    await act(async () => guidesCheck.click());
    expect(host.querySelectorAll(".pp-guides line")).toHaveLength(0);

    // Switching flip to By hand surfaces honest back margins on the Sheet tab.
    await act(async () => button("By hand, other end first").click());
    const layoutSheet = [...host.querySelectorAll<HTMLButtonElement>(".pp-layout-tabs button")].find((b) => b.textContent?.trim() === "Sheet")!;
    await act(async () => layoutSheet.click());
    expect(host.textContent).toContain("Back margins:");
    expect(host.textContent).toContain("Switch flip to same end first under Backs");

    // Enabling Sheet -> Marks in the margin + Guides on backs too marks the Backs outer-margin checkbox as inherited/disabled.
    const marginCheck = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Marks in the margin"),
    )!;
    const guidesOnBacksCheck = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Guides on backs too"),
    )!;
    await act(async () => marginCheck.click());
    await act(async () => guidesOnBacksCheck.click());
    await act(async () => layoutBacks.click());
    const inheritedCheck = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Print cut guides outside the black border on backs"),
    )!;
    expect(inheritedCheck.checked).toBe(true);
    expect(inheritedCheck.disabled).toBe(true);
  });

  it("shows trailing-edge 1.5-inch clearance, shifts away from trailing and down, and offers validated SCM-to-custom conversion and auto-duplex presets", async () => {
    const handDoc = {
      cards: [{ id: "a", name: "Sol Ring", count: 8, front: { src: "mpc", id: SOL, source: "Chilli", dpi: 1200 } }],
      back: { src: "mpc", id: BACK },
      settings: { page: "letter", card: "standard", landscape: true, columns: 4, rows: 2, bleed: 0.625, registration: "scm", flip: "hand" },
    };
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { version?: number } }) =>
      path === "/api/print/projects/p1" && !init?.method ? { ...project, doc: handDoc } : base(path, init),
    );
    await show("/print/p1");
    await settled(() => expect(host.querySelector(".pp-name")).not.toBeNull());

    // Reports exact trailing-edge margin and how far it sits inside the last 1.5 inches (38.1 mm).
    expect(host.textContent).toContain("Trailing edge (left): 11.2 mm (0.44 in) — 26.9 mm inside the last 1.5 in.");

    // Typing manual right + down offsets on 3-mark SCM discloses the SCM mismatch and offers a validated one-click conversion rather than mutating registration silently.
    const moveRightInput = [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Move right"),
    )!;
    const moveDownInput = [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Move down"),
    )!;
    const setNum = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setNum.call(moveRightInput, "1.5");
      moveRightInput.dispatchEvent(new Event("input", { bubbles: true }));
      moveRightInput.dispatchEvent(new Event("change", { bubbles: true }));
      setNum.call(moveDownInput, "4");
      moveDownInput.dispatchEvent(new Event("input", { bubbles: true }));
      moveDownInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.textContent).toContain("Its template has the grid centred");
    await act(async () => button("Keep layout (custom Silhouette)").click());
    expect(host.textContent).not.toContain("Its template has");
    expect(host.querySelector(".pp-guides")?.textContent).toContain("Grid right 1.50 mm, down 4.00 mm");

    // One-click 2D Shift away from trailing & down moves both right and down without warnings.
    await act(async () => button("Shift away from trailing & down").click());
    expect(host.querySelector(".pp-guides")?.textContent).toMatch(/Grid right 1\.80 mm, down 6\.[5-9]0 mm/);

    // Landscape 3 x 2 trailing-clear preset keeps landscape + hand flip while clearing the last 1.5 in.
    await act(async () => button("Landscape 3 × 2 clear of trailing 1.5 in").click());
    expect(host.textContent).toContain("clears the last 1.5 in (38.1 mm).");
    expect(host.textContent).toContain("3 × 2: 6 cards a sheet");

    // Switching flip to auto-duplex (unknown driver feed direction) offers explicit left/right clearance presets.
    const layoutBacks = [...host.querySelectorAll<HTMLButtonElement>(".pp-layout-tabs button")].find((b) => b.textContent?.trim() === "Backs")!;
    await act(async () => layoutBacks.click());
    await act(async () => button("By the printer, long edge").click());
    const layoutSheet = [...host.querySelectorAll<HTMLButtonElement>(".pp-layout-tabs button")].find((b) => b.textContent?.trim() === "Sheet")!;
    await act(async () => layoutSheet.click());
    expect(button("Landscape 3 × 2 (clear right 1.5 in)")).toBeDefined();
    await act(async () => button("Landscape 3 × 2 (clear right 1.5 in)").click());
    expect(host.textContent).toMatch(/Short-edge margins: left 10\.\d mm .*, right 7[5-9]\.\d mm/);

    // Square custom paper with Landscape toggled still reports bottom trailing edge and Move to top edge (never shifting toward bottom).
    await act(async () => button("Center").click());
    const pageSelect = [...host.querySelectorAll<HTMLSelectElement>("select")].find((el) => el.closest("label")?.textContent?.startsWith("Page"))!;
    await act(async () => {
      pageSelect.value = "custom";
      pageSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const widthInput = [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')].find((el) => el.closest("label")?.textContent?.includes("Width (mm)"))!;
    const heightInput = [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')].find((el) => el.closest("label")?.textContent?.includes("Height (mm)"))!;
    await act(async () => {
      setNum.call(widthInput, "220");
      widthInput.dispatchEvent(new Event("input", { bubbles: true }));
      widthInput.dispatchEvent(new Event("change", { bubbles: true }));
      setNum.call(heightInput, "220");
      heightInput.dispatchEvent(new Event("input", { bubbles: true }));
      heightInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.textContent).toContain("Trailing edge (bottom):");
    expect(button("Move to top edge")).toBeDefined();
    expect(button("Shift right & down")).toBeUndefined();
  });
});

describe("the other print pages", () => {
  it("lists the account's projects, including pending reprint badges", async () => {
    const base = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { version?: number } }) =>
      path === "/api/print/projects"
        ? { projects: [{ ...project, lines: 2, reprints: 8, cover: { name: "Sol Ring", front: doc.cards[0]!.front } }], max: 200 }
        : base(path, init),
    );
    await show("/print");
    await settled(() => expect(host.textContent).toContain("Blue tricks"));
    expect(host.textContent).toContain("8 to reprint");
    expect(host.textContent).toContain("5 cards, Private.");
  });

  it.each([
    ["offers to combine the marks of projects in progress only", ["in_progress", "done"], "4 cards marked in 1 project"],
    ["doesn't offer it for finished projects alone", ["done", "done"], null],
  ])("%s", async (_, statuses, words) => {
    const base = mock.api.getMockImplementation()!;
    const projects = statuses.map((status, i) => ({ ...project, id: `p-${i}`, name: `Project ${i}`, status, reprints: i ? 16 : 4, lines: 2, cover: null }));
    mock.api.mockImplementation(async (path: string, init?: object) => (path === "/api/print/projects" ? { projects, max: 200 } : base(path, init)));
    await show("/print");
    await settled(() => expect(host.textContent).toContain("16 to reprint"));
    if (words) expect(host.textContent).toContain(words);
    else expect(button("Combine reprints")).toBeUndefined();
  });

  it("shows a shared project to anyone, with who shared it", async () => {
    await show("/print/s/tok");
    await settled(() => expect(host.textContent).toContain("Shared by @pat"));
    expect(host.querySelectorAll(".pp-page .pp-slot")).toHaveLength(5);
    expect(host.querySelector('a[href="/print/s/tok/report"]')).not.toBeNull();
  });
});
