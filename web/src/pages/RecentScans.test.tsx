// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Container, RecentScan } from "../api";
import type { ScannerViewProps } from "../scanner";
import { SCAN_CONTAINER_KEY } from "../scanner/recentScans";
import { ME_KEY } from "../session";

const got = vi.hoisted(() => ({
  props: null as ScannerViewProps | null,
  ops: [] as unknown[][],
  made: [] as unknown[],
  recent: [] as RecentScan[],
  containers: [] as Container[],
}));

vi.mock("../scanner", async (original) => ({
  ...(await original<typeof import("../scanner")>()),
  ScannerView: (props: ScannerViewProps) => {
    got.props = props;
    return <div className="fake-scanner" />;
  },
}));

vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  api: async (path: string, init?: { method?: string; json?: unknown }) => {
    if (path === "/api/me") return { id: "u1", email: "a@b.c", display_name: "Bryan", is_admin: true };
    if (path.startsWith("/api/collection/recent")) return got.recent;
    if (path === "/api/containers" && init?.method === "POST") {
      got.made.push(init.json);
      const made: Container = { id: "box-new", kind: "box", name: (init.json as { name: string }).name, copies: 0 };
      got.containers = [...got.containers, made];
      return { id: "box-new" };
    }
    if (path === "/api/containers") return got.containers;
    if (path === "/api/collection/ops" && init?.method === "POST") {
      got.ops.push(init.json as unknown[]);
      return { applied: 1, skipped_duplicates: 0 };
    }
    if (path.startsWith("/api/collection")) return [];
    throw new Error(`offline: ${path}`);
  },
}));

const { RecentScans } = await import("./RecentScans");
const { ScanToCollection } = await import("./Collection");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const scan = (over: Partial<RecentScan> = {}): RecentScan => ({
  op_id: "op-1",
  applied_at: "2026-12-14T20:00:00Z",
  item_id: "item-1",
  scryfall_id: "scry-1",
  oracle_id: "oracle-1",
  name: "Arcane Signet",
  set_code: "eoc",
  set_name: "Edge of Eternities Commander",
  collector_number: "101",
  image_small: null,
  qty: 1,
  condition: "NM",
  finish: "nonfoil",
  lang: "en",
  altered: false,
  signed: false,
  misprint: false,
  proxy: false,
  container_id: null,
  container_name: null,
  unit_price_usd: 1.5,
  price_date: "2026-12-14",
  ...over,
});

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(ME_KEY, JSON.stringify({ id: "u1", email: "a@b.c", display_name: "Bryan", is_admin: true }));
  Object.assign(got, {
    props: null,
    ops: [],
    made: [],
    containers: [{ id: "box-old", kind: "box", name: "Trade Binder", copies: 4 }],
    recent: [
      scan({ op_id: "op-3", item_id: "item-3", name: "Sol Ring", applied_at: "2026-12-14T21:00:00Z", container_id: null }),
      scan({ op_id: "op-2", item_id: "item-2", name: "Command Tower", applied_at: "2026-12-14T20:55:00Z", container_id: null }),
      scan({ op_id: "op-1", item_id: "item-1", name: "Rhystic Study", applied_at: "2026-12-14T18:00:00Z", container_id: "box-old", container_name: "Trade Binder" }),
    ],
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
});

const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));
async function until<T>(get: () => T | null | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 100; i += 1) {
    const v = get();
    if (v) return v;
    await wait(20);
  }
  throw new Error(`never saw ${what}`);
}
const setValue = (el: HTMLInputElement | HTMLSelectElement, value: string) =>
  act(() => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });

describe("RecentScans and remembered scan folder", () => {
  it("groups recent scans by session, creates a new box inline, moves selected cards, and persists the scan folder across reopens", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let scanOpen = true;
    const render = () =>
      createMemoryRouter([
        {
          path: "/",
          element: (
            <QueryClientProvider client={client}>
              {scanOpen ? (
                <ScanToCollection containers={got.containers} containersLoaded onClose={() => { scanOpen = false; }} />
              ) : (
                <RecentScans containers={got.containers} />
              )}
            </QueryClientProvider>
          ),
        },
      ]);

    act(() => root.render(<RouterProvider router={render()} />));
    const props = await until(() => got.props, "scanner");

    // Open Recent scans from inside the scanner (More -> Recent scans).
    expect(props.onShowRecent).toBeTypeOf("function");
    act(() => props.onShowRecent!());

    const sessions = await until(() => {
      const s = document.querySelectorAll(".recent-session");
      return s.length === 2 ? s : null;
    }, "two scan sessions");
    expect(sessions[0]!.textContent).toContain("Sol Ring");
    expect(sessions[0]!.textContent).toContain("Command Tower");
    expect(sessions[1]!.textContent).toContain("Rhystic Study");

    // Select all cards in the newest session.
    const selectAllBtn = sessions[0]!.querySelector("button")!;
    act(() => selectAllBtn.click());

    // Choose "New box, binder or deck box..." in Move selected to and create a new box.
    const select = document.querySelector<HTMLSelectElement>(".recent-move-bar select")!;
    await setValue(select, "__new");
    const nameInput = await until(() => document.querySelector<HTMLInputElement>('input[placeholder="Trade binder"]'), "new box name");
    await setValue(nameInput, "Star Trek Pulls");
    await act(async () => nameInput.form!.requestSubmit());
    await until(() => got.made.length === 1, "new box created");
    expect(got.made[0]).toEqual({ kind: "box", name: "Star Trek Pulls" });

    // Click Move 2 cards.
    const moveBtn = await until(
      () => [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 2 cards"),
      "Move 2 cards button",
    );
    await act(async () => moveBtn.click());
    await until(() => got.ops.length === 1, "move ops sent");
    expect(got.ops[0]).toEqual([
      expect.objectContaining({ kind: "update", item_id: "item-3", container_id: "box-new", split: 1 }),
      expect.objectContaining({ kind: "update", item_id: "item-2", container_id: "box-new", split: 1 }),
    ]);

    // The chosen destination persisted to localStorage so closing and reopening ScanToCollection files into it.
    expect(localStorage.getItem(SCAN_CONTAINER_KEY)).toContain("box-new");

    act(() => root.unmount());
    root = createRoot(host);
    got.props = null;
    got.ops.length = 0;
    scanOpen = true;
    act(() => root.render(<RouterProvider router={render()} />));
    const reopened = await until(() => got.props, "reopened scanner");
    await act(async () => void (await reopened.onAccept!({ name: "Sol Ring", set: "cmd", number: "200", scryfall_id: "p-sol", oracle_id: "o", finishes: ["nonfoil"], confidence: 1, method: "art" }, 1, false)));
    await until(() => got.ops.length === 1, "add op in remembered box");
    expect(got.ops[0]).toEqual([expect.objectContaining({ kind: "add", scryfall_id: "p-sol", container_id: "box-new" })]);
  });
});
