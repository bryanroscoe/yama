// Pure helpers for remembering the collection scanner's chosen folder and grouping / moving
// server-backed recent scans (GET /api/collection/recent; Bryan, 14 Dec 2026).

import type { RecentScan } from "../api";

export const SCAN_CONTAINER_KEY = "yama.scan.container";

/** The maximum ops sent per POST /api/collection/ops request (server MAX_OPS = 500). */
const CHUNK_OPS = 400;

/** Default idle gap (ms) separating distinct scanning sessions in Recent scans. */
export const SESSION_GAP_MS = 15 * 60_000;

export function savedScanContainer(accountId: string | null): string {
  if (!accountId) return "";
  try {
    const raw = localStorage.getItem(SCAN_CONTAINER_KEY);
    if (!raw) return "";
    const parsed = JSON.parse(raw) as { account?: unknown; id?: unknown } | null;
    if (!parsed || parsed.account !== accountId || typeof parsed.id !== "string") return "";
    return parsed.id;
  } catch {
    return "";
  }
}

export function saveScanContainer(accountId: string | null, id: string): void {
  if (!accountId) return;
  try {
    if (!id) {
      localStorage.removeItem(SCAN_CONTAINER_KEY);
    } else {
      localStorage.setItem(SCAN_CONTAINER_KEY, JSON.stringify({ account: accountId, id }));
    }
  } catch {
    /* storage off: the folder lasts this scan only */
  }
}

export interface RecentScanSession {
  id: string;
  startedAt: string;
  endedAt: string;
  items: RecentScan[];
  copies: number;
}

/**
 * Group newest-first recent scans into sessions separated whenever the gap between adjacent
 * items exceeds `gapMs`.
 */
export function groupRecentScans(items: readonly RecentScan[], gapMs = SESSION_GAP_MS): RecentScanSession[] {
  const sessions: RecentScanSession[] = [];
  let prevAt: number | null = null;
  for (const item of items) {
    const at = Date.parse(item.applied_at);
    const valid = Number.isFinite(at);
    const cur = sessions[sessions.length - 1];
    const startNew =
      !cur ||
      (prevAt !== null && valid && Math.abs(prevAt - at) > gapMs);
    if (startNew) {
      sessions.push({
        id: item.op_id,
        startedAt: item.applied_at,
        endedAt: item.applied_at,
        items: [item],
        copies: item.qty,
      });
    } else {
      cur.items.push(item);
      cur.startedAt = item.applied_at;
      cur.copies += item.qty;
    }
    prevAt = valid ? at : null;
  }
  return sessions;
}

export type RecentMoveTarget = {
  op_id: string;
  qty: number;
};

export type RecentMoveOp = {
  op_id: string;
  kind: "update";
  item_id: string;
  container_id: string | null;
  split: number;
  for_ops: RecentMoveTarget[];
};

export interface RecentMoveBatch {
  chunks: RecentMoveOp[][];
  copies: number;
}

/**
 * Plan idempotent partial/whole-row moves for selected recent scans into `to`, aggregating
 * multiple selected ops that live in the same `item_id` into one update op so copies are never
 * moved or counted twice, while preserving per-scan `for_ops` provenance.
 */
export function planRecentMove(
  selected: readonly RecentScan[],
  to: string | null,
  newId: () => string,
): RecentMoveBatch {
  const byItem = new Map<string, { split: number; bySourceOp: Map<string, number> }>();
  let copies = 0;
  for (const item of selected) {
    if (item.qty <= 0) continue;
    if ((item.container_id ?? null) === to) continue;
    let entry = byItem.get(item.item_id);
    if (!entry) {
      entry = { split: 0, bySourceOp: new Map() };
      byItem.set(item.item_id, entry);
    }
    entry.split += item.qty;
    const sourceOpId = item.add_op_id ?? item.op_id;
    entry.bySourceOp.set(sourceOpId, (entry.bySourceOp.get(sourceOpId) ?? 0) + item.qty);
    copies += item.qty;
  }
  const ops: RecentMoveOp[] = [];
  for (const [item_id, entry] of byItem) {
    ops.push({
      op_id: newId(),
      kind: "update",
      item_id,
      container_id: to,
      split: entry.split,
      for_ops: Array.from(entry.bySourceOp, ([op_id, qty]) => ({ op_id, qty })),
    });
  }
  const chunks: RecentMoveOp[][] = [];
  for (let i = 0; i < ops.length; i += CHUNK_OPS) {
    chunks.push(ops.slice(i, i + CHUNK_OPS));
  }
  return { chunks, copies };
}
