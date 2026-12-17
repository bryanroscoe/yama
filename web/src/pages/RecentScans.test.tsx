// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollectionItem, Container, RecentScan } from "../api";
import type { ScannerViewProps } from "../scanner";
import { SCAN_CONTAINER_KEY } from "../scanner/recentScans";
import { ME_KEY } from "../session";

const got = vi.hoisted(() => ({
  props: null as ScannerViewProps | null,
  ops: [] as unknown[][],
  sentOpIds: [] as string[][],
  failNextOp: false,
  holdNextOp: null as Promise<void> | null,
  holdNewBox: null as Promise<void> | null,
  holdRecentFetch: null as Promise<void> | null,
  failRecentFetch: false,
  recentFetches: 0,
  containerFetches: 0,
  made: [] as unknown[],
  recent: [] as RecentScan[],
  containers: [] as Container[],
  collectionRows: [] as CollectionItem[],
}));

vi.mock("../plan/store", () => ({ usePlan: () => ({ bundle: null }) }));
vi.mock("../plan/outbox", () => ({ outbox: { localOps: () => [] }, useOutbox: () => ({}) }));

vi.mock("../scanner", async (original) => ({
  ...(await original<typeof import("../scanner")>()),
  ScannerView: (props: ScannerViewProps) => {
    got.props = props;
    return <div className="fake-scanner" />;
  },
}));

vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  api: async (path: string, init?: { method?: string; json?: unknown; signal?: AbortSignal }) => {
    if (path === "/api/me") return { id: "u1", email: "a@b.c", display_name: "Bryan", is_admin: true };
    if (path === "/api/collection/summary") return { copies: 5, proxies: 0, market_value_usd: 0, copies_without_price: 5, purchase_total_usd: 0, price_date: null };
    if (path === "/api/decks") return [];
    if (path.startsWith("/api/collection/recent")) {
      got.recentFetches += 1;
      if (got.holdRecentFetch) {
        const snapshot = got.recent;
        await new Promise<void>((resolve, reject) => {
          if (init?.signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          void got.holdRecentFetch!.then(resolve, reject);
        });
        return snapshot;
      }
      if (got.failRecentFetch) {
        throw new Error("recent refresh failed");
      }
      return got.recent;
    }
    if (path === "/api/containers" && init?.method === "POST") {
      got.made.push(init.json);
      await got.holdNewBox;
      const made: Container = { id: "box-new", kind: "box", name: (init.json as { name: string }).name, copies: 0 };
      got.containers = [...got.containers, made];
      return { id: "box-new" };
    }
    if (path === "/api/containers") {
      got.containerFetches += 1;
      return got.containers;
    }
    if (path === "/api/collection/ops" && init?.method === "POST") {
      const chunk = init.json as { op_id: string }[];
      got.sentOpIds.push(chunk.map((op) => op.op_id));
      await got.holdNextOp;
      if (got.failNextOp) {
        got.failNextOp = false;
        throw new Error("network timeout after commit");
      }
      got.ops.push(chunk);
      return { applied: 1, skipped_duplicates: 0 };
    }
    if (path.startsWith("/api/collection")) {
      const box = new URL(path, "http://y.test").searchParams.get("container");
      if (box === "none") return got.collectionRows.filter((r) => r.container_id === null);
      if (box) return got.collectionRows.filter((r) => r.container_id === box);
      return got.collectionRows;
    }
    throw new Error(`offline: ${path}`);
  },
}));

// Warm the mocked ../scanner module graph at file load so the first test's 2 s `until` wait for
// React.lazy(() => import("../scanner")) doesn't race cold module loading on busy CI runners.
await import("../scanner");
const { RecentScans } = await import("./RecentScans");
const { CollectionPage, MoveAllBar, ScanPage, ScanToCollection } = await import("./Collection");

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
    sentOpIds: [],
    failNextOp: false,
    holdNextOp: null,
    holdNewBox: null,
    holdRecentFetch: null,
    failRecentFetch: false,
    recentFetches: 0,
    containerFetches: 0,
    made: [],
    collectionRows: [],
    containers: [{ id: "box-old", kind: "box", name: "Trade Binder", copies: 4 }],
    recent: [
      scan({ op_id: "op-3", add_op_id: "op-3", item_id: "item-3", name: "Sol Ring", applied_at: "2026-12-14T21:00:00Z", container_id: null }),
      scan({ op_id: "op-2", add_op_id: "op-2", item_id: "item-2", name: "Drivnod, Carnage Dominus", printed_name: "Intendant Kira Nerys", applied_at: "2026-12-14T20:55:00Z", container_id: null }),
      scan({ op_id: "op-1", add_op_id: "op-1", item_id: "item-1", name: "Rhystic Study", applied_at: "2026-12-14T18:00:00Z", container_id: "box-old", container_name: "Trade Binder" }),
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
    expect(sessions[0]!.textContent).toContain("Intendant Kira Nerys (Drivnod, Carnage Dominus)");
    expect(sessions[1]!.textContent).toContain("Rhystic Study");
    expect(sessions[0]!.querySelector(".recent-session-head")!.textContent).not.toContain("·");
    expect(document.querySelector(".recent-scans")!.textContent).toContain("Prices: TCGplayer market via Scryfall, Dec 14.");

    // Select all cards in the newest session.
    const selectAllBtn = sessions[0]!.querySelector("button")!;
    act(() => selectAllBtn.click());

    // Choose "New box, binder or deck box..." in Move selected to: Move stays disabled while creating.
    const select = document.querySelector<HTMLSelectElement>(".recent-move-bar select")!;
    await setValue(select, "__new");
    const nameInput = await until(() => document.querySelector<HTMLInputElement>('input[placeholder="Trade binder"]'), "new box name");
    const disabledWhileMaking = [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 2 cards")!;
    expect(disabledWhileMaking.disabled).toBe(true);
    let releaseNewBox = () => undefined as void;
    got.holdNewBox = new Promise<void>((r) => (releaseNewBox = r));
    await setValue(nameInput, "Star Trek Pulls");
    await act(async () => nameInput.form!.requestSubmit());
    await until(() => got.made.length === 1, "new box request sent");
    expect(disabledWhileMaking.disabled).toBe(true);
    await act(async () => releaseNewBox());
    got.holdNewBox = null;
    expect(got.made[0]).toEqual({ kind: "box", name: "Star Trek Pulls" });

    // Click Move 2 cards once creation settles.
    const moveBtn = await until(
      () => [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 2 cards" && !b.disabled),
      "Move 2 cards button",
    );
    await act(async () => moveBtn.click());
    await until(() => got.ops.length === 1, "move ops sent");
    expect(got.ops[0]).toEqual([
      expect.objectContaining({ kind: "update", item_id: "item-3", container_id: "box-new", split: 1, for_ops: [{ op_id: "op-3", qty: 1 }] }),
      expect.objectContaining({ kind: "update", item_id: "item-2", container_id: "box-new", split: 1, for_ops: [{ op_id: "op-2", qty: 1 }] }),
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

  it("reuses the same op_id values when retrying a failed move and generates new IDs for the next move", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const prevRecent = got.recent;
    got.recent = prevRecent.slice(0, 1);
    got.sentOpIds.length = 0;
    got.failNextOp = true;

    try {
      act(() =>
        root.render(
          <QueryClientProvider client={client}>
            <RecentScans containers={got.containers} defaultTo="box-1" />
          </QueryClientProvider>,
        ),
      );
      const selectAllBtn = await until(() => document.querySelector<HTMLButtonElement>(".recent-session button"), "Select all button");
      act(() => selectAllBtn.click());
      const moveBtn = await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 1 card"),
        "Move 1 card button",
      );
      await act(async () => moveBtn.click());
      await until(() => document.querySelector(".error")?.textContent?.includes("network timeout"), "move error shown");
      expect(got.sentOpIds).toHaveLength(1);

      // Retry: same op_id must be sent so server deduplicates via applied_ops.
      await act(async () => moveBtn.click());
      await until(() => document.querySelector(".scan-note")?.textContent?.includes("Moved 1 card"), "retry succeeded");
      expect(got.sentOpIds).toHaveLength(2);
      expect(got.sentOpIds[1]).toEqual(got.sentOpIds[0]);
      expect(got.ops).toHaveLength(1);

      // Subsequent new move must allocate a fresh op_id.
      const selectAllAgain = document.querySelector<HTMLButtonElement>(".recent-session button")!;
      act(() => selectAllAgain.click());
      const selectEl = document.querySelector<HTMLSelectElement>(".recent-move-bar select")!;
      await setValue(selectEl, "box-old");
      const moveAgain = [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent?.startsWith("Move "))!;
      await act(async () => moveAgain.click());
      await until(() => got.sentOpIds.length === 3, "third move sent");
      expect(got.sentOpIds[2]).not.toEqual(got.sentOpIds[0]);
    } finally {
      got.failNextOp = false;
      got.recent = prevRecent;
    }
  });

  it("disables MoveAllBar Move while creating a new box", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onMove = vi.fn();
    let release = () => undefined as void;
    got.holdNewBox = new Promise<void>((r) => (release = r));
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <MoveAllBar
            containers={got.containers}
            chosen=""
            moving={null}
            notice={null}
            count={2}
            onMove={onMove}
            onClear={() => undefined}
          />
        </QueryClientProvider>,
      ),
    );
    const select = await until(() => document.querySelector<HTMLSelectElement>(".scan-move-all select"), "MoveAllBar select");
    const moveBtn = [...document.querySelectorAll<HTMLButtonElement>(".scan-move-all button")].find((b) => b.textContent === "Move 2 cards")!;
    expect(moveBtn.disabled).toBe(false);

    await setValue(select, "__new");
    const nameInput = await until(() => document.querySelector<HTMLInputElement>('input[placeholder="Trade binder"]'), "new box name");
    expect(moveBtn.disabled).toBe(true);
    await act(async () => moveBtn.click());
    expect(onMove).not.toHaveBeenCalled();

    await setValue(nameInput, "Session Box");
    await act(async () => nameInput.form!.requestSubmit());
    await until(() => got.made.length === 1, "box request");
    expect(moveBtn.disabled).toBe(true);

    await act(async () => release());
    got.holdNewBox = null;
    await until(() => !moveBtn.disabled, "Move re-enabled after box creation");
    act(() => moveBtn.click());
    expect(onMove).toHaveBeenCalledWith("box-new");
  });

  it("files loosely when opening the scanner from Loose cards even if another folder is remembered", async () => {
    localStorage.setItem(SCAN_CONTAINER_KEY, JSON.stringify({ account: "u1", id: "box-old" }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createMemoryRouter([{ path: "/collection", element: <QueryClientProvider client={client}><CollectionPage /></QueryClientProvider> }], {
      initialEntries: ["/collection?box=none"],
    });
    act(() => root.render(<RouterProvider router={router} />));

    const scanBtn = await until(
      () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Scan cards"),
      "Loose cards Scan cards button",
    );
    act(() => scanBtn.click());

    const props = await until(() => got.props, "scanner opened from Loose cards");
    await act(async () => void (await props.onAccept!({ name: "Sol Ring", set: "cmd", number: "200", scryfall_id: "p-sol", oracle_id: "o", finishes: ["nonfoil"], confidence: 1, method: "art" }, 1, false)));
    await until(() => got.ops.length === 1, "add op");
    expect(got.ops[0]).toEqual([expect.objectContaining({ kind: "add", scryfall_id: "p-sol", container_id: null })]);
    // Remembering box-old for unscoped /scan stays intact.
    expect(localStorage.getItem(SCAN_CONTAINER_KEY)).toContain("box-old");
  });

  it("disables session selection while moving and reconciles uncertain moves before allowing a replacement batch", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const prevRecent = got.recent;
    got.recent = prevRecent.slice(0, 1);

    try {
      act(() =>
        root.render(
          <QueryClientProvider client={client}>
            <RecentScans containers={got.containers} defaultTo="box-old" />
          </QueryClientProvider>,
        ),
      );

      const selectAllBtn = await until(() => document.querySelector<HTMLButtonElement>(".recent-session button"), "Select all button");
      act(() => selectAllBtn.click());
      const moveBtn = await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 1 card"),
        "Move 1 card button",
      );

      // Hold the first move in flight: session Select/Deselect must be disabled while moving.
      let releaseOp = () => undefined as void;
      got.holdNextOp = new Promise<void>((r) => (releaseOp = r));
      got.failNextOp = true;
      act(() => void moveBtn.click());
      await until(() => moveBtn.disabled && selectAllBtn.disabled, "controls locked while moving");

      // Server actually committed the move to box-old before returning the dropped response.
      got.recent = [scan({ op_id: "op-3", add_op_id: "op-3", item_id: "item-moved", name: "Sol Ring", applied_at: "2026-12-14T21:00:00Z", container_id: "box-old", container_name: "Trade Binder" })];
      await act(async () => releaseOp());
      got.holdNextOp = null;
      await until(() => document.querySelector(".error")?.textContent?.includes("network timeout"), "move error shown");

      // Deselecting and reselecting invalidates/refetches recent scans; if the first refresh fails, Move stays blocked until Retry succeeds.
      got.failRecentFetch = true;
      const fetchesBefore = got.recentFetches;
      act(() => selectAllBtn.click()); // deselect -> discards uncertain pendingMove -> reconciles
      const retryBtn = await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".error button")].find((b) => b.textContent === "Try again"),
        "reconcile Try again button",
      );
      expect(got.recentFetches).toBeGreaterThan(fetchesBefore);
      act(() => selectAllBtn.click()); // reselect while needsReconcile is still true
      await wait(20);
      expect(moveBtn.disabled).toBe(true);
      await act(async () => moveBtn.click());
      expect(got.sentOpIds).toHaveLength(1);

      // Click Retry to complete reconciliation; refreshed item is already in box-old so Move emits no duplicate ops.
      got.failRecentFetch = false;
      await act(async () => retryBtn.click());
      await until(() => !moveBtn.disabled, "Move re-enabled after reconciliation");
      await act(async () => moveBtn.click());
      expect(got.sentOpIds).toHaveLength(1);
      await until(() => document.querySelector(".scan-note")?.textContent?.includes("already in Trade Binder"), "already in destination notice");
    } finally {
      got.holdNextOp = null;
      got.failNextOp = false;
      got.failRecentFetch = false;
      got.recent = prevRecent;
    }
  });

  it("cancels pre-write in-flight recent reads during reconciliation and keeps Move disabled if post-move refresh fails", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const prevRecent = got.recent;
    got.recent = prevRecent.slice(0, 1);

    try {
      act(() =>
        root.render(
          <QueryClientProvider client={client}>
            <RecentScans containers={got.containers} defaultTo="box-old" />
          </QueryClientProvider>,
        ),
      );

      const selectAllBtn = await until(() => document.querySelector<HTMLButtonElement>(".recent-session button"), "Select all button");
      act(() => selectAllBtn.click());

      // Start an in-flight background refetch carrying pre-write inventory while a move runs and fails.
      let releasePreWriteFetch = () => undefined as void;
      got.holdRecentFetch = new Promise<void>((r) => (releasePreWriteFetch = r));
      void client.invalidateQueries({ queryKey: ["collection-recent"] });
      await until(() => got.recentFetches >= 2, "pre-write refetch started");

      got.failNextOp = true;
      const moveBtn = [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 1 card")!;
      await act(async () => moveBtn.click());
      await until(() => document.querySelector(".error")?.textContent?.includes("network timeout"), "move error shown");

      // Post-write inventory moved the item on the server while the pre-write refetch is still hung.
      const postWriteItem = scan({ op_id: "op-3", add_op_id: "op-3", item_id: "item-moved", name: "Sol Ring", applied_at: "2026-12-14T21:00:00Z", container_id: "box-old", container_name: "Trade Binder" });
      got.recent = [postWriteItem];
      got.holdRecentFetch = null;

      // Deselecting triggers reconcile() with cancelRefetch: true, cancelling the stale pre-write request and
      // rendering the fresh post-write folder instead of settling for the stale in-flight response.
      const fetchesBeforeReconcile = got.recentFetches;
      act(() => selectAllBtn.click());
      await act(async () => releasePreWriteFetch());
      await until(() => got.recentFetches > fetchesBeforeReconcile, "fresh post-write fetch started");
      await until(() => document.querySelector(".recent-place")?.textContent === "Trade Binder", "post-write inventory shown");

      // If a successful POST's follow-up refresh fails, Move remains locked until Retry succeeds.
      const selectEl = document.querySelector<HTMLSelectElement>(".recent-move-bar select")!;
      await setValue(selectEl, "");
      const postSuccessRetry = await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".recent-session button")][0],
        "session button",
      );
      act(() => postSuccessRetry.click());
      got.failRecentFetch = true;
      const moveSecondBtn = [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 1 card")!;
      await act(async () => moveSecondBtn.click());
      const tryAgainBtn = await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".error button")].find((b) => b.textContent === "Try again"),
        "post-success refresh Try again button",
      );
      act(() => postSuccessRetry.click());
      await wait(20);
      expect(moveSecondBtn.disabled).toBe(true);
      got.failRecentFetch = false;
      await act(async () => tryAgainBtn.click());
      await until(() => !moveSecondBtn.disabled, "Move unlocked after post-move refresh");
    } finally {
      got.holdRecentFetch = null;
      got.holdNextOp = null;
      got.failNextOp = false;
      got.failRecentFetch = false;
      got.recent = prevRecent;
    }
  });

  it("keeps StrictMode remounts locked until an independent post-write refresh completes and omits prices when none are available", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const prevRecent = got.recent;
    got.recent = [scan({ op_id: "op-3", add_op_id: "op-3", item_id: "item-3", name: "Sol Ring", unit_price_usd: null, price_date: null, container_id: null })];

    try {
      act(() =>
        root.render(
          <StrictMode>
            <QueryClientProvider client={client}>
              <RecentScans containers={got.containers} defaultTo="box-old" />
            </QueryClientProvider>
          </StrictMode>,
        ),
      );

      const selectAll = await until(() => document.querySelector<HTMLButtonElement>(".recent-session button"), "StrictMode Select all");
      expect(document.querySelector(".recent-scans")!.textContent).not.toContain("Prices:");
      expect(document.querySelector(".recent-scans")!.textContent).not.toContain("No price");

      act(() => selectAll.click());
      let releaseOp = () => undefined as void;
      let releaseRefresh = () => undefined as void;
      got.holdNextOp = new Promise<void>((r) => (releaseOp = r));
      got.holdRecentFetch = new Promise<void>((r) => (releaseRefresh = r));
      const fetchesBeforeMove = got.recentFetches;
      const moveBtn = [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 1 card")!;
      act(() => void moveBtn.click());
      await until(() => got.sentOpIds.length === 1, "POST sent");

      // Server commits the move before responding, then post-write refresh starts and blocks in flight.
      got.recent = [
        scan({
          op_id: "op-3",
          add_op_id: "op-3",
          item_id: "item-moved",
          name: "Sol Ring",
          unit_price_usd: null,
          price_date: null,
          container_id: "box-old",
          container_name: "Trade Binder",
        }),
      ];
      got.holdNextOp = null;
      await act(async () => releaseOp());
      await until(() => got.recentFetches > fetchesBeforeMove, "post-write refresh in flight");

      // User closes and reopens StrictMode RecentScans before the independent refresh finishes.
      act(() => root.unmount());
      root = createRoot(host);
      act(() =>
        root.render(
          <StrictMode>
            <QueryClientProvider client={client}>
              <RecentScans containers={got.containers} defaultTo="" />
            </QueryClientProvider>
          </StrictMode>,
        ),
      );
      const selectAllReopened = await until(() => document.querySelector<HTMLButtonElement>(".recent-session button"), "reopened StrictMode Select all");
      // While the post-write refresh is still in flight, selection/Move remain locked against stale cache.
      expect(selectAllReopened.disabled).toBe(true);
      const moveReopened = [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.disabled)!;
      await act(async () => moveReopened.click());
      expect(got.sentOpIds).toHaveLength(1);
      expect(document.querySelector(".recent-place")?.textContent).toBe("Not filed anywhere");

      // Resolving the observer-independent refresh updates cache with post-write data and unlocks controls.
      got.holdRecentFetch = null;
      await act(async () => releaseRefresh());
      await until(() => document.querySelector(".recent-place")?.textContent === "Trade Binder", "post-write destination after independent refresh");
      await until(() => !selectAllReopened.disabled, "controls unlocked after independent refresh");
    } finally {
      got.holdRecentFetch = null;
      got.holdNextOp = null;
      got.failNextOp = false;
      got.failRecentFetch = false;
      got.recent = prevRecent;
    }
  });

  it("defers reconciliation until an outstanding POST settles when defaultTo changes with two mounted observers", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const prevRecent = got.recent;
    got.recent = prevRecent.slice(0, 1);

    const renderBoth = (defaultA: string) =>
      act(() =>
        root.render(
          <QueryClientProvider client={client}>
            <div className="obs-a">
              <RecentScans containers={got.containers} defaultTo={defaultA} />
            </div>
            <div className="obs-b">
              <RecentScans containers={got.containers} defaultTo="box-old" />
            </div>
          </QueryClientProvider>,
        ),
      );

    try {
      renderBoth("box-old");
      const selectA = await until(() => document.querySelector<HTMLButtonElement>(".obs-a .recent-session button"), "observer A Select all");
      const selectB = await until(() => document.querySelector<HTMLButtonElement>(".obs-b .recent-session button"), "observer B Select all");
      act(() => {
        selectA.click();
        selectB.click();
      });

      let releaseOp = () => undefined as void;
      got.holdNextOp = new Promise<void>((r) => (releaseOp = r));
      got.failNextOp = true;
      const fetchesAtPostStart = got.recentFetches;
      const moveA = [...document.querySelectorAll<HTMLButtonElement>(".obs-a .recent-move-bar button")].find((b) => b.textContent === "Move 1 card")!;
      const moveB = [...document.querySelectorAll<HTMLButtonElement>(".obs-b .recent-move-bar button")].find((b) => b.textContent === "Move 1 card")!;
      act(() => void moveA.click());
      await until(() => moveA.disabled && moveB.disabled, "both observers locked while POST is in flight");

      // Change defaultTo mid-POST: must not start reconciliation prematurely before the POST settles.
      renderBoth("");
      await wait(20);
      expect(got.recentFetches).toBe(fetchesAtPostStart);
      expect(moveA.disabled).toBe(true);
      expect(moveB.disabled).toBe(true);

      // Post settles with an uncertain failure while refresh also fails: post-settlement reconcile runs,
      // and BOTH observers remain blocked until reconciliation succeeds.
      got.failRecentFetch = true;
      await act(async () => releaseOp());
      got.holdNextOp = null;
      await until(() => got.recentFetches > fetchesAtPostStart, "post-settlement reconcile ran");
      const retryA = await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".obs-a .error button")].find((b) => b.textContent === "Try again"),
        "observer A Try again",
      );
      await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".obs-b .error button")].find((b) => b.textContent === "Try again"),
        "observer B Try again",
      );
      expect(moveA.disabled).toBe(true);
      expect(moveB.disabled).toBe(true);

      got.failRecentFetch = false;
      got.recent = [scan({ op_id: "op-3", add_op_id: "op-3", item_id: "item-moved", name: "Sol Ring", applied_at: "2026-12-14T21:00:00Z", container_id: "box-old", container_name: "Trade Binder" })];
      await act(async () => retryA.click());
      await until(() => !moveB.disabled, "both observers unlocked after reconciliation succeeds");
      expect(document.querySelector(".obs-b .recent-place")?.textContent).toBe("Trade Binder");
    } finally {
      got.holdRecentFetch = null;
      got.holdNextOp = null;
      got.failNextOp = false;
      got.failRecentFetch = false;
      got.recent = prevRecent;
    }
  });

  it("keeps reconciliation lock across close and reopen when post-move refresh fails or a failed move is abandoned", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const prevRecent = got.recent;
    got.recent = prevRecent.slice(0, 1);

    try {
      // Case 1: POST succeeds while follow-up refresh fails, then dialog closes and reopens on the same QueryClient.
      act(() =>
        root.render(
          <QueryClientProvider client={client}>
            <RecentScans containers={got.containers} defaultTo="box-old" />
          </QueryClientProvider>,
        ),
      );
      const selectAll1 = await until(() => document.querySelector<HTMLButtonElement>(".recent-session button"), "first mount Select all");
      act(() => selectAll1.click());
      got.failRecentFetch = true;
      const move1 = [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 1 card")!;
      await act(async () => move1.click());
      await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".error button")].find((b) => b.textContent === "Try again"),
        "refresh error Try again before unmount",
      );

      // Unmount and remount RecentScans while refresh still fails: cached stale item stays visible,
      // auto-reconcile runs again and fails, and Move must stay disabled across remount.
      act(() => root.unmount());
      root = createRoot(host);
      const fetchesBeforeRemount = got.recentFetches;
      got.recent = [scan({ op_id: "op-3", add_op_id: "op-3", item_id: "item-moved", name: "Sol Ring", applied_at: "2026-12-14T21:00:00Z", container_id: "box-old", container_name: "Trade Binder" })];
      act(() =>
        root.render(
          <QueryClientProvider client={client}>
            <RecentScans containers={got.containers} defaultTo="" />
          </QueryClientProvider>,
        ),
      );
      const selectAll2 = await until(() => document.querySelector<HTMLButtonElement>(".recent-session button"), "remounted Select all");
      await until(() => got.recentFetches > fetchesBeforeRemount, "remount triggered reconcile fetch");
      const retryRemount = await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".error button")].find((b) => b.textContent === "Try again"),
        "Try again shown after remount",
      );
      act(() => selectAll2.click());
      const moveRemount = [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 1 card")!;
      expect(moveRemount.disabled).toBe(true);
      await act(async () => moveRemount.click());
      expect(got.sentOpIds).toHaveLength(1);

      // Succeeding reconciliation unlocks Move with fresh inventory.
      got.failRecentFetch = false;
      await act(async () => retryRemount.click());
      await until(() => document.querySelector(".recent-place")?.textContent === "Trade Binder", "fresh inventory shown after Try again");
      await until(() => !moveRemount.disabled, "Move unlocked after successful Try again");

      // Case 2: Failed POST left pending, user closes RecentScans -> unmount triggers reconcile;
      // reopening while refresh fails must remain locked until refresh succeeds.
      got.failNextOp = true;
      await act(async () => moveRemount.click());
      await until(() => document.querySelector(".error")?.textContent?.includes("network timeout"), "move error on second move");

      got.failRecentFetch = true;
      act(() => root.unmount());
      root = createRoot(host);
      got.recent = [scan({ op_id: "op-3", add_op_id: "op-3", item_id: "item-moved", name: "Sol Ring", applied_at: "2026-12-14T21:00:00Z", container_id: null, container_name: null })];
      act(() =>
        root.render(
          <QueryClientProvider client={client}>
            <RecentScans containers={got.containers} defaultTo="box-old" />
          </QueryClientProvider>,
        ),
      );
      const selectAll3 = await until(() => document.querySelector<HTMLButtonElement>(".recent-session button"), "second remount Select all");
      const retryRemount2 = await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".error button")].find((b) => b.textContent === "Try again"),
        "Try again shown after abandoned failed POST",
      );
      act(() => selectAll3.click());
      const moveRemount2 = [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 1 card")!;
      expect(moveRemount2.disabled).toBe(true);

      got.failRecentFetch = false;
      await act(async () => retryRemount2.click());
      await until(() => document.querySelector(".recent-place")?.textContent === "Not filed anywhere", "post-write destination loaded");
      await until(() => !moveRemount2.disabled, "Move unlocked after final Try again");
    } finally {
      got.holdRecentFetch = null;
      got.holdNextOp = null;
      got.failNextOp = false;
      got.failRecentFetch = false;
      got.recent = prevRecent;
    }
  });

  it("locks active-session rows, keeps foil proxies distinct, and serializes RecentScans moves with scanner writes", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const prevRecent = got.recent;
    const prevRows = got.collectionRows;

    try {
      const router = createMemoryRouter([
        {
          path: "/",
          element: (
            <QueryClientProvider client={client}>
              <ScanToCollection containers={got.containers} containersLoaded onClose={() => undefined} />
            </QueryClientProvider>
          ),
        },
      ]);
      act(() => root.render(<RouterProvider router={router} />));
      const props = await until(() => got.props, "scanner mounted");

      const solBase: CollectionItem = {
        id: "row-sol-loose",
        scryfall_id: "p-sol",
        oracle_id: "o-sol",
        name: "Sol Ring",
        set_code: "cmd",
        set_name: "Commander",
        collector_number: "200",
        rarity: "uncommon",
        image_small: null,
        image_normal: null,
        type_line: "Artifact",
        color_identity: "",
        qty: 2,
        condition: "NM",
        finish: "nonfoil",
        lang: "en",
        altered: false,
        signed: false,
        misprint: false,
        proxy: false,
        container_id: null,
        container_name: null,
        container_kind: null,
        purchase_price: null,
        unit_price_usd: 1.5,
        price_date: "2026-12-14",
      };
      const candidate1 = { name: "Sol Ring", set: "cmd", number: "200", scryfall_id: "p-sol", oracle_id: "o-sol", finishes: ["nonfoil"], confidence: 1, method: "art" as const };
      const candidate2 = { ...candidate1 };
      const proxyCand = { name: "Mox Diamond", set: "sth", number: "138", scryfall_id: "p-px", oracle_id: "o-px", finishes: ["nonfoil", "foil"], finish: "proxy" as const, confidence: 1, method: "art" as const };

      // 1 older Sol Ring already in Loose; scan two Sol Rings, Undo one, and scan one nonfoil proxy.
      got.collectionRows = [{ ...solBase, qty: 2 }];
      await act(async () => void (await props.onAccept!(candidate1, 1, false)));
      got.collectionRows = [{ ...solBase, qty: 3 }];
      await act(async () => void (await props.onAccept!(candidate2, 1, false)));
      await act(async () => await props.onUndo!(candidate1));
      got.collectionRows = [
        { ...solBase, qty: 2 },
        { ...solBase, id: "row-px-nf", scryfall_id: "p-px", oracle_id: "o-px", name: "Mox Diamond", set_code: "sth", collector_number: "138", qty: 1, finish: "nonfoil", proxy: true },
      ];
      await act(async () => void (await props.onAccept!(proxyCand, 1, false)));
      const opsBeforeRecent = got.ops.length;

      // Recent scans includes: the surviving active Sol Ring (disallowed even if op_id differs after Undo),
      // an unrelated FOIL proxy of Mox Diamond (allowed — must not collide with active nonfoil proxy),
      // and an earlier Rhystic Study in box-old (allowed).
      got.recent = [
        scan({ op_id: "scan-sol-replayed", add_op_id: "scan-sol-replayed", item_id: "row-sol-loose", scryfall_id: "p-sol", name: "Sol Ring", finish: "nonfoil", proxy: false, applied_at: "2026-12-14T21:00:00Z", container_id: null }),
        scan({ op_id: "op-px-foil", add_op_id: "op-px-foil", item_id: "row-px-foil", scryfall_id: "p-px", name: "Mox Diamond", finish: "foil", proxy: true, applied_at: "2026-12-14T20:59:00Z", container_id: null }),
        scan({ op_id: "op-earlier", add_op_id: "op-earlier", item_id: "row-earlier", scryfall_id: "p-rhystic", name: "Rhystic Study", applied_at: "2026-12-14T18:00:00Z", container_id: "box-old", container_name: "Trade Binder" }),
      ];

      act(() => props.onShowRecent!());
      const rows = await until(() => {
        const els = document.querySelectorAll(".recent-row");
        return els.length === 3 ? els : null;
      }, "three recent rows rendered");

      // Active-session Sol Ring is locked out with clear guidance and no middle-dot.
      const solRow = rows[0]!;
      expect(solRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled).toBe(true);
      expect(solRow.textContent).toContain("in this scan session, move in Review all");
      expect(solRow.textContent).not.toContain("·");

      // Foil proxy does NOT collide with the active nonfoil proxy.
      const foilProxyCheckbox = rows[1]!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      expect(foilProxyCheckbox.disabled).toBe(false);

      // Select all on the first session selects only the foil proxy, leaving active Sol Ring unchecked.
      const firstSelectAll = document.querySelectorAll<HTMLButtonElement>(".recent-session button")[0]!;
      act(() => firstSelectAll.click());
      expect(foilProxyCheckbox.checked).toBe(true);
      expect(solRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
      act(() => firstSelectAll.click()); // uncheck foil proxy

      // Move the earlier Rhystic Study (box-old -> Loose) while holding the POST, close Recent scans mid-POST,
      // and invoke Undo on candidate2: Undo must wait for the in-flight RecentScans POST in `enqueue`.
      const secondSelectAll = document.querySelectorAll<HTMLButtonElement>(".recent-session button")[1]!;
      act(() => secondSelectAll.click());
      const destSelect = document.querySelector<HTMLSelectElement>(".recent-move-bar select")!;
      await setValue(destSelect, "");
      let releaseMoveOp = () => undefined as void;
      got.holdNextOp = new Promise<void>((r) => (releaseMoveOp = r));
      const moveBtn = [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 1 card")!;
      act(() => void moveBtn.click());
      await until(() => got.sentOpIds.length === opsBeforeRecent + 1, "RecentScans POST started");

      const closeBtn = document.querySelector<HTMLButtonElement>(".recent-scans button.dialog-close")!;
      act(() => closeBtn.click());

      let undoResolved = false;
      const undoPromise = props.onUndo!(candidate2).then(() => {
        undoResolved = true;
      });
      await wait(20);
      expect(undoResolved).toBe(false);
      expect(got.sentOpIds).toHaveLength(opsBeforeRecent + 1);

      got.holdNextOp = null;
      await act(async () => releaseMoveOp());
      await act(async () => undoPromise);
      expect(got.ops.at(-1)).toEqual([expect.objectContaining({ kind: "adjust", item_id: "row-sol-loose", delta: -1 })]);
    } finally {
      got.holdNextOp = null;
      got.collectionRows = prevRows;
      got.recent = prevRecent;
    }
  });

  it("invalidates collection and container queries immediately after a move even if recent refresh fails", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const prevRecent = got.recent;
    got.recent = prevRecent.slice(0, 1);
    client.setQueryData(["containers"], got.containers);
    client.setQueryData(["collection", "all"], []);

    try {
      act(() =>
        root.render(
          <QueryClientProvider client={client}>
            <RecentScans containers={got.containers} defaultTo="box-old" />
          </QueryClientProvider>,
        ),
      );
      const selectAll = await until(() => document.querySelector<HTMLButtonElement>(".recent-session button"), "Select all");
      act(() => selectAll.click());
      got.failRecentFetch = true;
      const moveBtn = [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 1 card")!;
      await act(async () => moveBtn.click());
      await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".error button")].find((b) => b.textContent === "Try again"),
        "refresh error shown",
      );
      expect(client.getQueryState(["containers"])?.isInvalidated).toBe(true);
      expect(client.getQueryState(["collection", "all"])?.isInvalidated).toBe(true);
    } finally {
      got.failRecentFetch = false;
      got.recent = prevRecent;
    }
  });

  it("locks stale cached Recent scans across Undo until a post-undo refresh succeeds", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const prevRecent = got.recent;
    const prevRows = got.collectionRows;
    const solItem: CollectionItem = {
      id: "row-sol-loose",
      scryfall_id: "p-sol",
      oracle_id: "o-sol",
      name: "Sol Ring",
      set_code: "cmd",
      set_name: "Commander",
      collector_number: "200",
      rarity: "uncommon",
      image_small: null,
      image_normal: null,
      type_line: "Artifact",
      color_identity: "",
      qty: 2,
      condition: "NM",
      finish: "nonfoil",
      lang: "en",
      altered: false,
      signed: false,
      misprint: false,
      proxy: false,
      container_id: null,
      container_name: null,
      container_kind: null,
      purchase_price: null,
      unit_price_usd: 1.5,
      price_date: "2026-12-14",
    };
    const cand = { name: "Sol Ring", set: "cmd", number: "200", scryfall_id: "p-sol", oracle_id: "o-sol", finishes: ["nonfoil"], confidence: 1, method: "art" as const };

    try {
      const router = createMemoryRouter([
        {
          path: "/",
          element: (
            <QueryClientProvider client={client}>
              <ScanToCollection containers={got.containers} containersLoaded onClose={() => undefined} />
            </QueryClientProvider>
          ),
        },
      ]);
      act(() => root.render(<RouterProvider router={router} />));
      const props = await until(() => got.props, "scanner mounted");

      // Scan Sol Ring onto an existing copy in Loose, then warm RecentScans cache.
      got.collectionRows = [{ ...solItem, qty: 2 }];
      await act(async () => void (await props.onAccept!(cand, 1, false)));
      got.recent = [scan({ op_id: "op-sol-warm", add_op_id: "op-sol-warm", item_id: "row-sol-loose", scryfall_id: "p-sol", name: "Sol Ring", container_id: null })];
      act(() => props.onShowRecent!());
      await until(() => document.querySelector(".recent-row"), "warm recent list rendered");
      act(() => document.querySelector<HTMLButtonElement>(".recent-scans button.dialog-close")!.click());

      // Undo via scanner (whose query invalidation waits 1.5 s) and hold the reopened refresh.
      let rejectRecent: (err: Error) => void = () => undefined;
      got.holdRecentFetch = new Promise<void>((_, reject) => {
        rejectRecent = reject;
      });
      await act(async () => await props.onUndo!(cand));
      const opsAfterUndo = got.ops.length;
      got.recent = [];

      act(() => props.onShowRecent!());
      const refreshingBtn = await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Refreshing…"),
        "Move button locked while post-undo refresh runs",
      );
      expect(refreshingBtn.disabled).toBe(true);
      expect(document.querySelector<HTMLButtonElement>(".recent-session button")!.disabled).toBe(true);
      expect(document.querySelector<HTMLInputElement>('.recent-row input[type="checkbox"]')!.disabled).toBe(true);
      await act(async () => refreshingBtn.click());
      expect(got.ops).toHaveLength(opsAfterUndo);

      // Even if the post-undo refresh fails, Move stays blocked until Retry succeeds.
      got.holdRecentFetch = null;
      await act(async () => rejectRecent(new Error("recent refresh failed")));
      const retryBtn = await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".error button")].find((b) => b.textContent === "Try again"),
        "post-undo Retry button",
      );
      act(() => document.querySelector<HTMLButtonElement>(".recent-session button")!.click());
      await setValue(document.querySelector<HTMLSelectElement>(".recent-move-bar select")!, "box-old");
      const moveAfterFailure = await until(
        () => [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 1 card"),
        "Move 1 card button still locked after failed post-undo refresh",
      );
      expect(moveAfterFailure.disabled).toBe(true);
      await act(async () => moveAfterFailure.click());
      expect(got.ops).toHaveLength(opsAfterUndo);

      await act(async () => retryBtn.click());
      await until(() => document.querySelector(".recent-scans")?.textContent?.includes("No recent scans found yet."), "fresh post-undo empty history rendered");
      expect(got.ops).toHaveLength(opsAfterUndo);
    } finally {
      got.holdRecentFetch = null;
      got.failRecentFetch = false;
      got.collectionRows = prevRows;
      got.recent = prevRecent;
    }
  });

  it("retires cleared row counts while keeping pending entries after Clear the list", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const prevRecent = got.recent;
    const prevRows = got.collectionRows;
    const containers: Container[] = [
      { id: "box-old", kind: "box", name: "Box A", copies: 1 },
      { id: "box-b", kind: "box", name: "Box B", copies: 0 },
    ];
    const solRowA: CollectionItem = {
      id: "row-sol-a",
      scryfall_id: "p-sol",
      oracle_id: "o-sol",
      name: "Sol Ring",
      set_code: "cmd",
      set_name: "Commander",
      collector_number: "200",
      rarity: "uncommon",
      image_small: null,
      image_normal: null,
      type_line: "Artifact",
      color_identity: "",
      qty: 1,
      condition: "NM",
      finish: "nonfoil",
      lang: "en",
      altered: false,
      signed: false,
      misprint: false,
      proxy: false,
      container_id: "box-old",
      container_name: "Box A",
      container_kind: "box",
      purchase_price: null,
      unit_price_usd: 1.5,
      price_date: "2026-12-14",
    };
    const candSol1 = { name: "Sol Ring", set: "cmd", number: "200", scryfall_id: "p-sol", oracle_id: "o-sol", finishes: ["nonfoil"], confidence: 1, method: "art" as const };
    const candPending = { name: "Mox Diamond", set: "sth", number: "138", scryfall_id: "p-mox", oracle_id: "o-mox", finishes: ["nonfoil"], confidence: 1, method: "art" as const };
    const candSol2 = { ...candSol1 };

    try {
      const router = createMemoryRouter([
        {
          path: "/",
          element: (
            <QueryClientProvider client={client}>
              <ScanToCollection containers={containers} initialContainer="box-old" containersLoaded onClose={() => undefined} />
            </QueryClientProvider>
          ),
        },
      ]);
      act(() => root.render(<RouterProvider router={router} />));
      const props = await until(() => got.props, "scanner mounted");

      // Scan Sol Ring into Box A, then create an unsaved failed pending Mox Diamond entry, then Clear the list.
      got.collectionRows = [{ ...solRowA, qty: 1 }];
      await act(async () => void (await props.onAccept!(candSol1, 1, false)));
      got.failNextOp = true;
      await act(async () => void (await props.onAccept!(candPending, 1, false)));
      act(() => props.onClear!());
      const remaining = await until(() => (got.props?.recentCards?.length === 1 ? got.props.recentCards : null), "cleared settled entry while keeping pending entry");
      expect(remaining[0]!.name).toBe("Mox Diamond");

      // Move the earlier Box A Sol Ring to Box B via Recent scans, then scan a new Sol Ring into Box A and Undo it.
      got.recent = [scan({ op_id: "op-sol-a", add_op_id: "op-sol-a", item_id: "row-sol-a", scryfall_id: "p-sol", name: "Sol Ring", container_id: "box-old", container_name: "Box A" })];
      act(() => got.props!.onShowRecent!());
      const selectAll = await until(() => document.querySelector<HTMLButtonElement>(".recent-session button"), "Select all for cleared Sol Ring");
      expect(selectAll.disabled).toBe(false);
      act(() => selectAll.click());
      await setValue(document.querySelector<HTMLSelectElement>(".recent-move-bar select")!, "box-b");
      const alsoUseBox = document.querySelector<HTMLInputElement>('.recent-move-bar input[type="checkbox"]');
      if (alsoUseBox?.checked) act(() => alsoUseBox.click());
      got.recent = [scan({ op_id: "op-sol-a", add_op_id: "op-sol-a", item_id: "row-sol-b", scryfall_id: "p-sol", name: "Sol Ring", container_id: "box-b", container_name: "Box B" })];
      got.collectionRows = [{ ...solRowA, id: "row-sol-b", container_id: "box-b", container_name: "Box B", qty: 1 }];
      const moveBtn = [...document.querySelectorAll<HTMLButtonElement>(".recent-move-bar button")].find((b) => b.textContent === "Move 1 card")!;
      await act(async () => moveBtn.click());
      await until(() => document.querySelector(".recent-place")?.textContent === "Box B", "Sol Ring moved to Box B");
      act(() => document.querySelector<HTMLButtonElement>(".recent-scans button.dialog-close")!.click());

      got.collectionRows = [
        { ...solRowA, id: "row-sol-b", container_id: "box-b", container_name: "Box B", qty: 1 },
        { ...solRowA, id: "row-sol-a2", container_id: "box-old", container_name: "Box A", qty: 1 },
      ];
      await act(async () => void (await got.props!.onAccept!(candSol2, 1, false)));
      await act(async () => await got.props!.onUndo!(candSol2));
      expect(got.ops.at(-1)).toEqual([expect.objectContaining({ kind: "adjust", item_id: "row-sol-a2", delta: -1 })]);
    } finally {
      got.failNextOp = false;
      got.collectionRows = prevRows;
      got.recent = prevRecent;
    }
  });

  it("shows distinct finish and treatment labels on proxy scans", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const prevRecent = got.recent;
    got.recent = [
      scan({ op_id: "px-reg", item_id: "i-px-reg", name: "Mox Diamond", finish: "nonfoil", proxy: true, applied_at: "2026-12-14T21:02:00Z" }),
      scan({ op_id: "px-foil", item_id: "i-px-foil", name: "Mox Diamond", finish: "foil", proxy: true, applied_at: "2026-12-14T21:01:00Z" }),
      scan({ op_id: "px-bl", item_id: "i-px-bl", name: "Mox Diamond", finish: "foil", proxy: true, border_color: "borderless", applied_at: "2026-12-14T21:00:00Z" }),
    ];

    try {
      act(() =>
        root.render(
          <QueryClientProvider client={client}>
            <RecentScans containers={got.containers} />
          </QueryClientProvider>,
        ),
      );
      const rows = await until(() => {
        const els = document.querySelectorAll(".recent-row");
        return els.length === 3 ? els : null;
      }, "three proxy rows");
      expect(rows[0]!.textContent).toContain("regular, proxy");
      expect(rows[1]!.textContent).toContain("foil, proxy");
      expect(rows[2]!.textContent).toContain("Borderless, foil, proxy");
      expect(document.querySelector(".recent-scans")!.textContent).not.toContain("Prices:");
      expect(document.querySelector(".recent-scans")!.textContent).not.toContain("·");
    } finally {
      got.recent = prevRecent;
    }
  });

  it("keeps /scan Recent scans unmounted behind the open camera so scanner writes do not refetch history until opened", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const prevRecent = got.recent;
    const prevRows = got.collectionRows;
    const solRow: CollectionItem = {
      id: "row-sol-scanpage",
      scryfall_id: "p-sol",
      oracle_id: "o-sol",
      name: "Sol Ring",
      set_code: "cmd",
      set_name: "Commander",
      collector_number: "200",
      rarity: "uncommon",
      image_small: null,
      image_normal: null,
      type_line: "Artifact",
      color_identity: "",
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
      container_kind: null,
      purchase_price: null,
      unit_price_usd: 1.5,
      price_date: "2026-12-14",
    };
    const cand1 = { name: "Sol Ring", set: "cmd", number: "200", scryfall_id: "p-sol", oracle_id: "o-sol", finishes: ["nonfoil"], confidence: 1, method: "art" as const };
    const cand2 = { ...cand1 };
    const cand3 = { name: "Arcane Signet", set: "eoc", number: "101", scryfall_id: "p-arc", oracle_id: "o-arc", finishes: ["nonfoil"], confidence: 1, method: "art" as const };

    try {
      const router = createMemoryRouter([
        {
          path: "/",
          element: (
            <QueryClientProvider client={client}>
              <ScanPage />
            </QueryClientProvider>
          ),
        },
        { path: "/decks", element: <div /> },
        { path: "/collection", element: <div /> },
      ]);
      act(() => root.render(<RouterProvider router={router} />));
      const props = await until(() => got.props, "ScanPage scanner mounted");
      await until(() => client.getQueryState(["containers"])?.status === "success", "containers loaded on /scan");

      // Page-level RecentScans stays unmounted while camera is open: zero history fetches on load.
      expect(got.recentFetches).toBe(0);
      expect(document.querySelector(".recent-scans")).toBeNull();

      // Scanner adds and Undo do not fetch recent history or bypass the debounced container invalidation.
      got.collectionRows = [{ ...solRow, qty: 1 }];
      await act(async () => void (await props.onAccept!(cand1, 1, false)));
      got.collectionRows = [{ ...solRow, qty: 2 }];
      await act(async () => void (await props.onAccept!(cand2, 1, false)));
      await act(async () => await props.onUndo!(cand2));
      expect(got.recentFetches).toBe(0);
      expect(client.getQueryState(["containers"])?.isInvalidated).toBe(false);

      // Opening Recent scans inside the scanner reconciles once, and stays at one fetch past the 1.5 s scanner debounce.
      got.recent = [scan({ op_id: "op-sol-kept", add_op_id: "op-sol-kept", item_id: "row-sol-scanpage", scryfall_id: "p-sol", name: "Sol Ring", container_id: null })];
      act(() => props.onShowRecent!());
      await until(() => document.querySelector(".recent-row")?.textContent?.includes("Sol Ring"), "in-scanner Recent scans loaded");
      await wait(1650);
      expect(got.recentFetches).toBe(1);

      act(() => document.querySelector<HTMLButtonElement>(".recent-scans button.dialog-close")!.click());

      // Another scan after closing the dialog does not fetch history while the camera stays open.
      got.collectionRows = [
        { ...solRow, qty: 1 },
        { ...solRow, id: "row-arc-scanpage", scryfall_id: "p-arc", oracle_id: "o-arc", name: "Arcane Signet", collector_number: "101", qty: 1 },
      ];
      await act(async () => void (await props.onAccept!(cand3, 1, false)));
      expect(got.recentFetches).toBe(1);

      // Closing the camera mounts page-level RecentScans and flushes the debounce with one container GET and one recent GET.
      got.recent = [
        scan({ op_id: "op-arc", add_op_id: "op-arc", item_id: "row-arc-scanpage", scryfall_id: "p-arc", name: "Arcane Signet", applied_at: "2026-12-14T21:05:00Z", container_id: null }),
        scan({ op_id: "op-sol-kept", add_op_id: "op-sol-kept", item_id: "row-sol-scanpage", scryfall_id: "p-sol", name: "Sol Ring", applied_at: "2026-12-14T21:00:00Z", container_id: null }),
      ];
      const containersBeforeClose = got.containerFetches;
      act(() => props.onClose!());
      await until(() => document.querySelector(".recent-scans")?.textContent?.includes("Arcane Signet"), "page RecentScans loaded after camera close");
      await wait(50);
      expect(got.recentFetches).toBe(2);
      expect(got.containerFetches).toBe(containersBeforeClose + 1);
    } finally {
      got.collectionRows = prevRows;
      got.recent = prevRecent;
    }
  });

  it("refreshes collection and container caches when closing after an ambiguous scanner POST failure", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const prevRecent = got.recent;
    const cand = { name: "Sol Ring", set: "cmd", number: "200", scryfall_id: "p-sol", oracle_id: "o-sol", finishes: ["nonfoil"], confidence: 1, method: "art" as const };
    client.setQueryData(["collection", "all"], []);

    try {
      const router = createMemoryRouter([
        {
          path: "/",
          element: (
            <QueryClientProvider client={client}>
              <ScanPage />
            </QueryClientProvider>
          ),
        },
        { path: "/decks", element: <div /> },
        { path: "/collection", element: <div /> },
      ]);
      act(() => root.render(<RouterProvider router={router} />));
      const props = await until(() => got.props, "ScanPage scanner mounted");
      await until(() => client.getQueryState(["containers"])?.status === "success", "containers loaded on /scan");
      const containersBefore = got.containerFetches;

      got.failNextOp = true;
      await act(async () => void (await props.onAccept!(cand, 1, false)));
      expect(got.recentFetches).toBe(0);
      expect(client.getQueryState(["containers"])?.isInvalidated).toBe(false);

      act(() => props.onClose!());
      const closeWithoutSaving = await until(
        () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Close without saving"),
        "Close without saving button",
      );
      await act(async () => closeWithoutSaving.click());

      await until(() => document.querySelector(".recent-scans")?.textContent?.includes("Sol Ring"), "page RecentScans rendered after closing");
      await wait(50);
      expect(client.getQueryState(["collection", "all"])?.isInvalidated).toBe(true);
      expect(got.containerFetches).toBe(containersBefore + 1);
      expect(got.recentFetches).toBe(1);
    } finally {
      got.failNextOp = false;
      got.recent = prevRecent;
    }
  });
});
