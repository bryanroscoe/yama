// @vitest-environment jsdom
// Marked cards from several projects put together on one sheet, and never twice.
import { DEFAULT_SETTINGS, type PrintCard } from "@yama/core/print";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api";
import type { ProjectRow } from "./api";

const mock = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), api: mock.api }));

const { CombineReprints } = await import("./ReprintDialog");
const { nextReprintName } = await import("./reprintProject");

type Saved = { id: string; name: string; version: number; status: string; printed: number; doc: { cards: PrintCard[]; back: unknown; settings: object; forReprints?: boolean } };
const back = { src: "mpc", id: "b".repeat(24) };
const settings = { ...DEFAULT_SETTINGS, landscape: true, columns: 4, rows: 2 };
const line = (id: string, count: number, marked: number): PrintCard => ({
  id,
  name: `Card ${id}`,
  count,
  front: { src: "mpc", id: "f".repeat(24) },
  ...(marked ? { reprints: Array.from({ length: marked }, (_, i) => String(i)) } : {}),
});
let store: Map<string, Saved>;
type Sent = Pick<Saved, "id" | "name" | "version" | "doc"> & { unprinted?: boolean };
/** Called around a save being stored, to fail it or lose its answer. */
let onSave: (when: "before" | "after") => void;

const add = (id: string, name: string, cards: PrintCard[], more: Partial<Saved> & { forReprints?: boolean } = {}) => {
  const { forReprints, ...rest } = more;
  store.set(id, { id, name, version: 1, status: "in_progress", printed: 0, doc: { cards, back, settings, ...(forReprints ? { forReprints } : {}) }, ...rest });
};
const row = (p: Saved) =>
  ({
    ...p,
    doc: undefined,
    for_reprints: !!p.doc.forReprints,
    copies: p.doc.cards.reduce((n, c) => n + c.count, 0),
    reprints: p.doc.cards.reduce((n, c) => n + (c.reprints?.length ?? 0), 0),
  }) as unknown as ProjectRow;
const marks = (id: string) => store.get(id)!.doc.cards.map((c) => c.reprints?.length ?? 0);

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  store = new Map();
  onSave = () => undefined;
  mock.api.mockReset();
  mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { projects: Sent[] } }) => {
    if (path === "/api/print/projects" && init?.method === "PUT") {
      const all = init.json!.projects;
      onSave("before");
      // All of them or none, as the server does it.
      for (const p of all) {
        const was = store.get(p.id);
        if (p.version && !was) throw new ApiError(404, "no such project");
        if ((was?.version ?? 0) !== p.version || (p.unprinted && was?.printed)) throw new ApiError(409, "changed elsewhere");
      }
      for (const p of all) store.set(p.id, { status: "in_progress", printed: 0, ...store.get(p.id), id: p.id, name: p.name, version: p.version + 1, doc: structuredClone(p.doc) });
      onSave("after");
      return { projects: all.map((p) => structuredClone(store.get(p.id)!)) };
    }
    if (path === "/api/print/projects") return { projects: [...store.values()].map(row), max: 200 };
    const was = store.get(path.replace("/api/print/projects/", ""));
    if (!was) throw new ApiError(404, "no such project");
    return structuredClone(was);
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const open = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rows = [...store.values()].map(row).filter((r) => r.reprints);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <CombineReprints rows={rows} onClose={() => undefined} />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settled(() => expect(document.querySelectorAll(".pp-reprint-row").length).toBeGreaterThan(0));
};
const settled = (check: () => void) => vi.waitFor(async () => { await act(async () => {}); check(); }, { timeout: 3000 });
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
const text = () => document.body.textContent!;
const made = () => [...store.values()].find((p) => p.doc.forReprints && p.name === "Reprint 03")!;

describe("combining reprints", () => {
  beforeEach(() => {
    add("blue-0001", "Blue tricks", [line("a", 3, 2), line("b", 1, 0), line("c", 4, 3)]);
    add("red-00001", "Red burn", [line("a", 1, 1), line("d", 4, 4), line("e", 2, 2)]);
    add("done-0002", "Reprint 02 · fuzzy cards", [line("z", 8, 0)], { status: "done" });
  });

  it("fills one sheet of a new reprint project from both, and leaves the rest marked", async () => {
    await open();
    // 2 + 3 + 1, then not the four that don't fit, then the two that do.
    await settled(() => expect(text()).toContain("Reprint 03: 8 of 8 spots filled. 4 cards stay marked."));
    await act(async () => button("Add 8 cards").click());
    await settled(() => expect(text()).toContain("Added 8 cards to Reprint 03: 8 of 8 spots filled. 4 cards still marked."));
    const p = made();
    expect(p.doc.cards.map((c) => [c.name, c.count, c.from])).toEqual([
      ["Card a", 2, "Blue tricks"],
      ["Card c", 3, "Blue tricks"],
      ["Card a", 1, "Red burn"],
      ["Card e", 2, "Red burn"],
    ]);
    expect(new Set(p.doc.cards.map((c) => c.id)).size).toBe(4);
    await settled(() => expect([marks("blue-0001"), marks("red-00001")]).toEqual([[0, 0, 0], [0, 4, 0]]));
  });

  it("goes on with the reprint project that has room, and takes only what is picked", async () => {
    add("wait-0001", "Mixed pile", [line("x", 5, 0)], { forReprints: true });
    await open();
    await settled(() => expect(text()).toContain("Mixed pile: 8 of 8 spots filled."));
    const card = document.querySelector<HTMLInputElement>('input[aria-label="Add Card a from Blue tricks"]')!;
    await act(async () => card.click());
    await settled(() => expect(text()).toContain("Mixed pile: 6 of 8 spots filled."));
    await act(async () => button("Add 1 card").click());
    await settled(() => expect(marks("red-00001")).toEqual([0, 4, 2]));
    expect(marks("blue-0001")).toEqual([2, 0, 3]);
    expect(store.get("wait-0001")!.doc.cards).toHaveLength(2);
  });

  it("starts another when the one waiting is full, and never offers a printed one", async () => {
    add("full-0001", "Full pile", [line("x", 8, 0)], { forReprints: true });
    add("prin-0001", "Printed pile", [line("x", 2, 0)], { forReprints: true, printed: 1 });
    await open();
    await settled(() => expect(text()).toContain("Reprint 03: 8 of 8"));
    expect(text()).toContain("Full pile (8 cards)");
    expect(text()).not.toContain("Printed pile");
  });

  const total = () => [...store.values()].filter((p) => p.doc.forReprints).reduce((n, p) => n + p.doc.cards.reduce((m, c) => m + c.count, 0), 0);
  const change = (id: string, f: (p: Saved) => void) => {
    const p = store.get(id)!;
    f(p);
    p.version += 1;
  };

  it("changes nothing when the save fails, and adds once when only its answer was lost", async () => {
    await open();
    await settled(() => expect(button("Add 8 cards")).toBeDefined());
    onSave = (when) => {
      if (when === "before") throw new Error("offline");
    };
    await act(async () => button("Add 8 cards").click());
    await settled(() => expect(text()).toContain("offline"));
    expect([marks("blue-0001"), marks("red-00001"), total()]).toEqual([[2, 0, 3], [1, 4, 2], 0]);
    onSave = (when) => {
      if (when === "after") throw new Error("answer lost");
    };
    await act(async () => button("Add 8 cards").click());
    await settled(() => expect(text()).toContain("Added 8 cards to Reprint 03"));
    expect([marks("blue-0001"), marks("red-00001"), total()]).toEqual([[0, 0, 0], [0, 4, 0], 8]);
  });

  it("adds once when the answer was lost and nothing could be read after it", async () => {
    await open();
    await settled(() => expect(button("Add 8 cards")).toBeDefined());
    const real = mock.api.getMockImplementation()!;
    let down = false;
    mock.api.mockImplementation(async (path: string, init?: object) => {
      if (down) throw new Error("offline");
      return real(path, init);
    });
    onSave = (when) => {
      if (when === "after") {
        down = true;
        throw new Error("answer lost");
      }
    };
    await act(async () => button("Add 8 cards").click());
    await settled(() => expect(text()).toContain("answer lost"));
    down = false;
    onSave = () => undefined;
    // Another project picked meanwhile: the marks are gone, so nothing more goes in.
    const box = document.querySelector<HTMLInputElement>('input[aria-label="Add Card e from Red burn"]')!;
    await act(async () => box.click());
    await act(async () => button("Add 6 cards").click());
    await settled(() => expect(text()).toContain("so nothing was added"));
    expect(total()).toBe(8);
    // What's really marked shows, and can still be added.
    await settled(() => expect(document.querySelectorAll(".pp-reprint-row")).toHaveLength(1));
    await settled(() => expect(button("Add 4 cards")).toBeDefined());
    await act(async () => button("Add 4 cards").click());
    await settled(() => expect(text()).toContain("Added 4 cards"));
    expect(total()).toBe(12);
  });

  it("won't add marks that went elsewhere meanwhile, and shows what's left", async () => {
    await open();
    await settled(() => expect(button("Add 8 cards")).toBeDefined());
    change("blue-0001", (p) => p.doc.cards.forEach((c) => delete c.reprints));
    await act(async () => button("Add 8 cards").click());
    await settled(() => expect(text()).toContain("so nothing was added"));
    expect(total()).toBe(0);
    await settled(() => expect(text()).not.toContain("Card c"));
    await settled(() => expect(button("Add 7 cards")).toBeDefined());
  });

  it("takes the same slot again when it's marked again", async () => {
    store.clear();
    add("blue-0001", "Blue tricks", [line("a", 3, 1)]);
    add("wait-0001", "Mixed pile", [line("x", 1, 0)], { forReprints: true });
    for (const front of ["1", "2"]) {
      change("blue-0001", (p) => Object.assign(p.doc.cards[0]!, { reprints: ["0"], front: { src: "mpc", id: front.repeat(24) } }));
      await open();
      await settled(() => expect(button("Add 1 card")).toBeDefined());
      await act(async () => button("Add 1 card").click());
      await settled(() => expect(text()).toContain("Added 1 card to Mixed pile"));
      await act(async () => root.render(null));
    }
    expect(store.get("wait-0001")!.doc.cards.slice(1).map((c) => (c.front as { id: string }).id[0])).toEqual(["1", "2"]);
  });

  it("leaves out a marked project that was deleted, and takes a line longer than a sheet", async () => {
    store.clear();
    add("long-0001", "Basics", [line("a", 10, 10)]);
    add("gone-0001", "Gone", [line("g", 1, 1)]);
    const real = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: object) => {
      if (path === "/api/print/projects/gone-0001") throw new ApiError(404, "no such project");
      return real(path, init);
    });
    await open();
    await settled(() => expect(text()).toContain("Reprint 01: 2 sheets, the last with 2 of 8 spots filled."));
    expect(text()).not.toContain("Card g");
  });
});

it("numbers the next reprint project after the ones there are", () => {
  expect(nextReprintName(["Draft 08", "Reprint 01 · B2 (page 1 only)", "reprint 12"])).toBe("Reprint 13");
  expect(nextReprintName(["Berserk 500-order reprints"])).toBe("Reprint 01");
});
