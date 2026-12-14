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
  sentOpIds: [] as string[][],
  failNextOp: false,
  holdNextOp: null as Promise<void> | null,
  holdNewBox: null as Promise<void> | null,
  holdRecentFetch: null as Promise<void> | null,
  failRecentFetch: false,
  recentFetches: 0,
  made: [] as unknown[],
  recent: [] as RecentScan[],
  containers: [] as Container[],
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
    if (path === "/api/containers") return got.containers;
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
    if (path.startsWith("/api/collection")) return [];
    throw new Error(`offline: ${path}`);
  },
}));

const { RecentScans } = await import("./RecentScans");
const { CollectionPage, MoveAllBar, ScanToCollection } = await import("./Collection");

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
    made: [],
    containers: [{ id: "box-old", kind: "box", name: "Trade Binder", copies: 4 }],
    recent: [
      scan({ op_id: "op-3", add_op_id: "op-3", item_id: "item-3", name: "Sol Ring", applied_at: "2026-12-14T21:00:00Z", container_id: null }),
      scan({ op_id: "op-2", add_op_id: "op-2", item_id: "item-2", name: "Command Tower", applied_at: "2026-12-14T20:55:00Z", container_id: null }),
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
    expect(sessions[0]!.textContent).toContain("Command Tower");
    expect(sessions[1]!.textContent).toContain("Rhystic Study");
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
});
