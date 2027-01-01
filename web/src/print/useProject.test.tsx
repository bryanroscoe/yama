// @vitest-environment jsdom
// A change saved together with another project's: what went elsewhere never comes back here.
import { DEFAULT_SETTINGS, type PrintProject } from "@yama/core/print";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), api: mock.api }));
const { useProjectEditor } = await import("./useProject");

const marked = { id: "a", name: "Sol Ring", count: 3, front: null, reprints: ["0"] };
const off = (p: PrintProject): PrintProject => ({ ...p, cards: p.cards.map(({ reprints: _, ...c }) => c) });
let server: { version: number; cards: { count: number; reprints?: string[] }[] };
let saves: (string[] | undefined)[];
let ed: ReturnType<typeof useProjectEditor>;
let root: ReturnType<typeof createRoot>;
const stored = () => ({ id: "p1", name: "Blue", version: server.version, doc: { cards: structuredClone(server.cards), back: null, settings: DEFAULT_SETTINGS } });
const store = (cards: PrintProject["cards"]) => {
  server = { version: server.version + 1, cards: structuredClone(cards) };
  saves.push(server.cards[0]!.reprints);
  return stored();
};

function Editor() {
  ed = useProjectEditor("p1");
  return null;
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ shouldAdvanceTime: true });
  server = { version: 1, cards: [marked] };
  saves = [];
  mock.api.mockReset();
  mock.api.mockImplementation(async (_: string, init?: { json?: { version: number; doc: PrintProject } }) => {
    if (!init?.json) return stored();
    expect(init.json.version).toBe(server.version);
    return store(init.json.doc.cards);
  });
  root = createRoot(document.createElement("div"));
  const router = createMemoryRouter([{ path: "*", element: <Editor /> }]);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(async () => { await act(async () => {}); expect(ed.project).not.toBeNull(); });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

it("keeps them out of a change made while that save was on its way", async () => {
  let answer = () => {};
  let joint!: Promise<void>;
  await act(async () => {
    joint = ed.saveWith(off, off, async (next, version) => {
      expect(version).toBe(1);
      await new Promise<void>((r) => (answer = r));
      return store(next.cards) as never;
    });
  });
  await act(async () => ed.change((p) => ({ ...p, cards: p.cards.map((c) => ({ ...c, count: 2 })) })));
  // Its autosave comes due and waits for the slow one.
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(saves).toEqual([]);
  await act(async () => {
    answer();
    await joint;
  });
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(saves.length).toBeGreaterThan(1);
  expect(saves.every((r) => !r)).toBe(true);
  expect(server.cards).toMatchObject([{ count: 2 }]);
  expect(ed.save).toBe("saved");
});

it("keeps them out of the undo steps, and leaves everything alone when the save is refused", async () => {
  await act(async () => ed.change((p) => ({ ...p, cards: p.cards.map((c) => ({ ...c, count: 2 })) })));
  await act(async () => {
    await expect(ed.saveWith(off, off, async () => Promise.reject(new Error("changed elsewhere")))).rejects.toThrow("changed elsewhere");
  });
  expect(ed.project!.cards[0]!.reprints).toEqual(["0"]);
  await act(async () => ed.saveWith(off, off, async (next) => store(next.cards) as never));
  await act(async () => ed.undo());
  expect(ed.project!.cards[0]).toMatchObject({ count: 3 });
  expect(ed.project!.cards[0]!.reprints).toBeUndefined();
});
