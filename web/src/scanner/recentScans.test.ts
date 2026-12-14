// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import type { RecentScan } from "../api";
import { groupRecentScans, planRecentMove, savedScanContainer, saveScanContainer, SCAN_CONTAINER_KEY } from "./recentScans";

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

beforeEach(() => {
  localStorage.clear();
});

describe("savedScanContainer / saveScanContainer", () => {
  it("scopes saved folder per account and ignores unauthenticated calls", () => {
    saveScanContainer(null, "box-1");
    expect(localStorage.getItem(SCAN_CONTAINER_KEY)).toBeNull();
    expect(savedScanContainer(null)).toBe("");

    saveScanContainer("u1", "box-1");
    expect(savedScanContainer("u1")).toBe("box-1");
    expect(savedScanContainer("u2")).toBe("");

    saveScanContainer("u1", "");
    expect(savedScanContainer("u1")).toBe("");
    expect(localStorage.getItem(SCAN_CONTAINER_KEY)).toBeNull();
  });
});

describe("groupRecentScans", () => {
  it("groups newest-first scans into sessions separated by gaps > 15 minutes", () => {
    const items = [
      scan({ op_id: "op-3", applied_at: "2026-12-14T21:00:00Z", qty: 2 }),
      scan({ op_id: "op-2", applied_at: "2026-12-14T20:50:00Z", qty: 1 }),
      scan({ op_id: "op-1", applied_at: "2026-12-14T20:20:00Z", qty: 3 }),
    ];
    const sessions = groupRecentScans(items);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toMatchObject({ id: "op-3", endedAt: "2026-12-14T21:00:00Z", startedAt: "2026-12-14T20:50:00Z", copies: 3 });
    expect(sessions[0]!.items.map((x) => x.op_id)).toEqual(["op-3", "op-2"]);
    expect(sessions[1]).toMatchObject({ id: "op-1", endedAt: "2026-12-14T20:20:00Z", startedAt: "2026-12-14T20:20:00Z", copies: 3 });
  });

  it("returns empty array for empty input", () => {
    expect(groupRecentScans([])).toEqual([]);
  });
});

describe("planRecentMove", () => {
  it("aggregates ops sharing one item_id, skips items already in destination, and chunks >400 ops", () => {
    let n = 0;
    const nextId = () => `mv-${++n}`;
    const selected = [
      scan({ op_id: "a:none", add_op_id: "a", item_id: "item-1", qty: 1, container_id: null }),
      scan({ op_id: "b", item_id: "item-1", qty: 2, container_id: null }),
      scan({ op_id: "c", item_id: "item-2", qty: 1, container_id: "box-a" }),
      scan({ op_id: "d", item_id: "item-3", qty: 0, container_id: null }),
    ];
    const batch = planRecentMove(selected, "box-a", nextId);
    expect(batch.copies).toBe(3);
    expect(batch.chunks).toEqual([
      [
        {
          op_id: "mv-1",
          kind: "update",
          item_id: "item-1",
          container_id: "box-a",
          split: 3,
          for_ops: [
            { op_id: "a", qty: 1 },
            { op_id: "b", qty: 2 },
          ],
        },
      ],
    ]);

    const toUnfiled = planRecentMove(
      [scan({ op_id: "c", item_id: "item-2", qty: 2, container_id: "box-a" })],
      null,
      nextId,
    );
    expect(toUnfiled.copies).toBe(2);
    expect(toUnfiled.chunks).toEqual([
      [{ op_id: "mv-2", kind: "update", item_id: "item-2", container_id: null, split: 2, for_ops: [{ op_id: "c", qty: 2 }] }],
    ]);

    const many = Array.from({ length: 450 }, (_, i) =>
      scan({ op_id: `op-${i}`, item_id: `item-${i}`, qty: 1, container_id: null }),
    );
    const big = planRecentMove(many, "box-a", nextId);
    expect(big.copies).toBe(450);
    expect(big.chunks).toHaveLength(2);
    expect(big.chunks[0]).toHaveLength(400);
    expect(big.chunks[1]).toHaveLength(50);
  });
});
