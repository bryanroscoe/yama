// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router";
import { expect, it, vi } from "vitest";
import { GroupPage } from "./Group";
import { api } from "../api";

vi.mock("../api", async (original) => ({ ...await original<typeof import("../api")>(), api: vi.fn() }));
vi.mock("../auth", () => ({ useMe: () => ({ data: { id: "u" } }), useAdvanced: () => false }));
vi.mock("../components/useCardArt", () => ({ useCardArt: () => new Map(), useBatchedCardArt: () => new Map() }));
vi.mock("../table/store", () => ({ usePendingDeletes: () => [] }));
vi.mock("./GroupMembers", () => ({ Members: () => null }));

it("requests stats for the selected table size and resets it when switching groups", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const groups = [{ id: "a", name: "Friends", members: [] }, { id: "b", name: "Two", members: [] }];
  const stats = { games: 0, player_counts: [{ players: 2, games: 3 }, { players: 4, games: 7 }], players: [], commanders: [] };
  vi.mocked(api).mockImplementation(async (url) => (url.includes("/stats") ? stats : url === "/api/playgroups" ? groups : []) as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["playgroups"], groups);
  client.setQueryData(["stats", "a", null], stats);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/group?view=stats"]}><GroupPage /></MemoryRouter></QueryClientProvider>); });
    expect(host.querySelector('a[href="/group?playgroup=a&view=games"]')?.textContent).toBe("Games");
    expect(host.querySelector('summary')?.textContent).toContain("Members");
    const size = host.querySelector<HTMLSelectElement>('select:not([aria-label="Playgroup"])')!;
    expect(size.textContent).toContain("2 players (3 games)");
    await act(async () => { size.value = "2"; size.dispatchEvent(new Event("change", { bubbles: true })); await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(api).toHaveBeenCalledWith("/api/playgroups/a/stats?player_count=2", expect.anything());
    expect(host.textContent).toContain("No finished 2-player games yet.");
    const group = host.querySelector<HTMLSelectElement>('select[aria-label="Playgroup"]')!;
    await act(async () => { group.value = "b"; group.dispatchEvent(new Event("change", { bubbles: true })); await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(api).toHaveBeenCalledWith("/api/playgroups/b/stats", expect.anything());
    expect(host.querySelector<HTMLSelectElement>('select:not([aria-label="Playgroup"])')!.value).toBe("all");
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});


function LocationProbe() { const location = useLocation(); return <output data-route>{JSON.stringify(location.state)}</output>; }

it("opens the selected group's pictured game history by default with management collapsed", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const groups = [{ id: "couple", name: "Bryan & Chelsey", members: [] }];
  const game = { id: "saved", mode: "in_person", playgroup_id: "couple", status: "finished", started_at: "2026-10-10T12:00:00Z", winner_seat: 0, seats: [{ seat: 0, display_name: "Bryan", commander_name: "Éowyn, Shieldmaiden" }, { seat: 1, display_name: "Chelsey", commander_name: "Ghalta, Primal Hunger" }] };
  vi.mocked(api).mockImplementation(async (url) => (url === "/api/playgroups" ? groups : url.startsWith("/api/games/history?") ? { games: [game], has_more: true } : []) as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["playgroups"], groups);
  const host = document.createElement("div"); const root = createRoot(host);
  try {
    await act(async () => { root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/group?playgroup=couple"]}><GroupPage /><LocationProbe /></MemoryRouter></QueryClientProvider>); await new Promise((r) => setTimeout(r, 20)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(host.querySelector('a[aria-current="page"]')?.textContent).toBe("Games");
    expect(api).toHaveBeenCalledWith(expect.stringContaining("playgroup=couple"), expect.anything());
    expect(host.querySelector('a[href="/table/games/saved"]')?.textContent).toContain("Éowyn");
    expect(host.querySelectorAll('.gh-commander')).toHaveLength(2);
    expect(host.querySelector('details.gh-controls a[href="/table/games?filter=ungrouped"]')?.textContent).toBe("Assign past games");
    expect(host.querySelector('details.gh-controls')?.hasAttribute('open')).toBe(false);
    expect(host.querySelector('details.grp-manage')?.hasAttribute('open')).toBe(false);
    expect(host.querySelector('.gh-select')).toBeNull();
    const next = [...host.querySelectorAll('button')].find((b) => b.textContent === "Next")!;
    await act(async () => { next.click(); await new Promise((r) => setTimeout(r, 20)); });
    expect(api).toHaveBeenCalledWith(expect.stringMatching(/offset=50.*playgroup=couple/), expect.anything());
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    await act(async () => { host.querySelector<HTMLAnchorElement>('a[href="/table/games/saved"]')!.click(); });
    const state = JSON.parse(host.querySelector('[data-route]')!.textContent!);
    const back = new URL(state.history, "https://example.invalid");
    expect(back.pathname).toBe("/group");
    expect(back.searchParams.get("playgroup")).toBe("couple");
    expect(back.searchParams.get("offset")).toBe("50");
  } finally { await act(async () => root.unmount()); client.clear(); }
});
