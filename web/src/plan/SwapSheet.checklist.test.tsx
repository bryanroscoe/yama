// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PlanDeck } from "@yama/core/plan";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { PlanView } from "./view";

const mock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../checklist/api", () => ({ createChecklist: mock.create }));
vi.mock("./PlanLayout", async (original) => ({ ...(await original<typeof import("./PlanLayout")>()), PlansHead: () => null }));
import { SwapSheetPage } from "./SwapSheet";

const deck: PlanDeck = {
  key: "test", name: "Test deck", status: "active", commander: [], sort: 0,
  source: "import", product: null, color_identity: null, owner_changes: [], bracket: null, groups: [], notes: [], deck_id: null, updated_at: "",
  states: {
    now: { id: "now", content_hash: "", computed_by: "test", updated_at: "", log: [], unresolved: [], cards: [{ name: "Old card", qty: 1, board: "main" }] },
    after: { id: "after", content_hash: "", computed_by: "test", updated_at: "", log: [], unresolved: [], cards: [{ name: "New card", qty: 1, board: "main", kind: "print", replaces: "Old card", swap: "swap" }] },
  },
};
const view = {
  b: { decks: [deck], swaps: [{ key: "swap", deck: deck.key, stage: "planned", in: "New card", out: "Old card", why: "Adds card draw.", why_out: "Costs too much mana." }], marks: {}, names: {}, cards: {} },
  markBy: new Map(),
  deck: (key: string) => (key === deck.key ? deck : undefined),
  card: () => undefined,
  oracleId: () => undefined,
  answers: new Map(),
  planOf: () => ({ state: "in_progress" }),
  today: "2026-12-04",
} as unknown as PlanView;

describe("Make a checklist on the swap sheet", () => {
  it("sends the swaps once: a retry after a lost reply carries the same id", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mock.create.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce({ id: "c9" });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={["/sheet"]}>
              <Routes>
                <Route element={<Outlet context={{ view }} />}>
                  <Route path="sheet" element={<SwapSheetPage />} />
                </Route>
                <Route path="/decks/checklists/:id" element={<p>Opened the checklist</p>} />
              </Routes>
            </MemoryRouter>
          </QueryClientProvider>,
        ),
      );
      const make = () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Make a checklist")!;
      await act(async () => make().click());
      // The first try fails on its way back; the button is there to press again.
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(mock.create).toHaveBeenCalledTimes(1);
        expect(make().disabled).toBe(false);
      });
      await act(async () => make().click());
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(host.textContent).toContain("Opened the checklist");
      });
      const [first, second] = mock.create.mock.calls.map((c) => c[0]);
      expect(second.op_id).toBe(first.op_id);
      expect(first).toMatchObject({ source: "swap_sheet", title: "Swap the prints into Test deck (2026-12-04)" });
      expect(first.steps[0].cards.map((c: { role: string; card: string }) => [c.role, c.card])).toEqual([["out", "Old card"], ["in", "New card"]]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      client.clear();
    }
  });
});
