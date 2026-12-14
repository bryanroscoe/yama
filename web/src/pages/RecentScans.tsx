// Server-backed history of recently scanned cards across sessions (GET /api/collection/recent),
// grouped by scan session so anything scanned into the wrong folder can be selected and moved at
// once — including into a brand new folder (Bryan, 14 Dec 2026).

import { fmtWhen, plural, priceSource, shortDate, treatmentLabel, usd } from "@yama/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api, type Container, type RecentScan } from "../api";
import { Button, CardThumb, CheckRow, DialogHead, EmptyState, ErrorText, Field, Loading } from "../components/ui";
import { groupRecentScans, planRecentMove } from "../scanner/recentScans";
import { NewContainer, NEW_PLACE } from "./Collection";
import { optionLabel, placeLabel, treeOrder } from "./containerTree";

const RECENT_QUERY_KEY = ["collection-recent"] as const;
const fetchRecentScans = ({ signal }: { signal?: AbortSignal }) =>
  api<RecentScan[]>("/api/collection/recent?limit=200", { signal });

interface ReconcileSnapshot {
  needs: boolean;
  reconciling: boolean;
  moving: boolean;
  owner: number | null;
  error: unknown;
  gen: number;
}

interface ReconcileStore extends ReconcileSnapshot {
  seq: number;
  activeMoves: number;
  controller: AbortController | null;
  listeners: Set<() => void>;
}

let nextInstanceId = 1;
const reconcileStores = new WeakMap<QueryClient, ReconcileStore>();

function storeFor(qc: QueryClient): ReconcileStore {
  let store = reconcileStores.get(qc);
  if (!store) {
    store = {
      needs: false,
      reconciling: false,
      moving: false,
      owner: null,
      error: null,
      gen: 0,
      seq: 0,
      activeMoves: 0,
      controller: null,
      listeners: new Set(),
    };
    reconcileStores.set(qc, store);
  }
  return store;
}

const snapshotOf = (store: ReconcileStore): ReconcileSnapshot => ({
  needs: store.needs,
  reconciling: store.reconciling,
  moving: store.moving,
  owner: store.owner,
  error: store.error,
  gen: store.gen,
});

function notify(store: ReconcileStore): void {
  for (const listener of store.listeners) listener();
}

const invalidateOtherCollection = (qc: QueryClient) =>
  qc.invalidateQueries({
    predicate: (q) => {
      const key = String(q.queryKey[0]);
      return (key.startsWith("collection") && key !== "collection-recent") || key === "containers";
    },
  });

async function reconcileStore(qc: QueryClient): Promise<boolean> {
  const store = storeFor(qc);
  // Defer reconciliation until every in-flight write settles so an outstanding POST cannot
  // commit or fail ambiguously after the refresh already ran.
  if (store.activeMoves > 0) {
    store.needs = true;
    store.reconciling = false;
    notify(store);
    return false;
  }
  const runId = ++store.seq;
  store.controller?.abort();
  const controller = new AbortController();
  store.controller = controller;
  store.needs = true;
  store.reconciling = true;
  store.error = null;
  store.owner = null;
  notify(store);
  try {
    await qc.cancelQueries({ queryKey: RECENT_QUERY_KEY, exact: true });
    if (store.seq !== runId || store.activeMoves > 0 || controller.signal.aborted) return false;
    // Fetch directly on the store's own signal so unmounting the last observer (or Strict Mode)
    // cannot abort the request and let fetchQuery resolve with restored stale cache data.
    const fresh = await fetchRecentScans({ signal: controller.signal });
    if (store.seq !== runId || store.activeMoves > 0 || controller.signal.aborted) return false;
    qc.setQueryData(RECENT_QUERY_KEY, fresh);
    void invalidateOtherCollection(qc);
    store.controller = null;
    store.needs = false;
    store.owner = null;
    store.error = null;
    store.reconciling = false;
    store.gen += 1;
    notify(store);
    return true;
  } catch (e) {
    if (store.seq === runId && store.activeMoves === 0 && !controller.signal.aborted) {
      store.controller = null;
      store.error = e;
      store.reconciling = false;
      notify(store);
    }
    return false;
  }
}

function pricedUsd(item: RecentScan): string | null {
  if (item.proxy || item.unit_price_usd == null || !Number.isFinite(item.unit_price_usd)) return null;
  return usd(item.unit_price_usd);
}

function folderSummary(items: readonly RecentScan[], containers: Container[]): string {
  const places = new Set(items.map((item) => placeLabel(item.container_id ?? "", containers) ?? item.container_name ?? "Not filed anywhere"));
  if (places.size === 1) return [...places][0]!;
  return `${places.size} folders`;
}

function finishSummary(item: RecentScan): string {
  if (item.proxy) return "proxy";
  return [treatmentLabel(item, item.finish), item.finish === "nonfoil" ? "regular" : item.finish].filter(Boolean).join(", ");
}

export function RecentScans({
  containers,
  defaultTo = "",
  onChooseFolder,
  onMoved,
  onMoveUncertain,
  onClose,
}: {
  containers: Container[];
  defaultTo?: string;
  onChooseFolder?: (id: string) => void;
  onMoved?: (moved: readonly RecentScan[], dest: string | null, uncertain: boolean) => void;
  onMoveUncertain?: (attempted: readonly RecentScan[], dest: string | null) => void;
  onClose?: () => void;
}) {
  const qc = useQueryClient();
  const store = storeFor(qc);
  const instanceId = useRef<number | null>(null);
  if (instanceId.current === null) instanceId.current = nextInstanceId++;
  const mountedRef = useRef(true);
  const [syncState, setSyncState] = useState<ReconcileSnapshot>(() => snapshotOf(store));

  useEffect(() => {
    const onChange = () => setSyncState(snapshotOf(store));
    store.listeners.add(onChange);
    onChange();
    return () => {
      store.listeners.delete(onChange);
    };
  }, [store]);

  const recent = useQuery({
    queryKey: RECENT_QUERY_KEY,
    queryFn: fetchRecentScans,
    refetchOnMount: store.needs ? false : true,
  });

  useEffect(() => {
    if (store.needs && store.owner === null && !store.reconciling) {
      void reconcileStore(qc);
    }
  }, [qc, store]);

  const items = useMemo(() => recent.data ?? [], [recent.data]);
  const sessions = useMemo(() => groupRecentScans(items), [items]);
  const priceAttribution = useMemo(() => {
    const priced = items.filter((item) => pricedUsd(item) !== null);
    if (priced.length === 0) return { newest: null as string | null, label: null as string | null };
    const dates = priced
      .map((item) => item.price_date)
      .filter((d): d is string => Boolean(d && shortDate(d)))
      .sort();
    const oldest = dates[0] ?? null;
    const newest = dates[dates.length - 1] ?? null;
    const label =
      oldest && newest && oldest !== newest
        ? `TCGplayer market via Scryfall, ${shortDate(oldest)} to ${shortDate(newest)}`
        : priceSource(newest);
    return { newest, label };
  }, [items]);

  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [to, setTo] = useState(defaultTo);
  const [making, setMaking] = useState(false);
  const makingRef = useRef(making);
  makingRef.current = making;
  const [alsoUse, setAlsoUse] = useState(true);
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** Retains planned ops and their client-generated `op_id`s across retries so `applied_ops` deduplicates split moves. */
  const pendingMove = useRef<{
    key: string;
    gen: number;
    dest: string | null;
    batch: ReturnType<typeof planRecentMove>;
    movedItems: RecentScan[];
    sentChunks: number;
    attempted: boolean;
    discarded: boolean;
    hadDuplicate: boolean;
  } | null>(null);

  const reconcile = () => {
    if (mountedRef.current) setMoveError(null);
    return reconcileStore(qc);
  };

  useEffect(() => {
    setMoveError(null);
  }, [syncState.gen]);

  const discardPendingMove = (nextDest?: string) => {
    const prev = pendingMove.current;
    if (!prev) return;
    if (nextDest === undefined || (nextDest || null) !== prev.dest) {
      prev.discarded = true;
      pendingMove.current = null;
      if (prev.attempted || prev.sentChunks > 0) {
        store.needs = true;
        if (store.owner === instanceId.current) store.owner = null;
        setMoveError(null);
        notify(store);
        if (store.activeMoves === 0) void reconcile();
      }
    }
  };

  useEffect(() => {
    discardPendingMove(defaultTo);
    setTo(defaultTo);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultTo]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const prev = pendingMove.current;
      if (prev && (prev.attempted || prev.sentChunks > 0)) {
        prev.discarded = true;
        pendingMove.current = null;
        store.needs = true;
        if (store.owner === instanceId.current) store.owner = null;
        notify(store);
        if (store.activeMoves === 0) void reconcileStore(qc);
      }
    };
  }, [qc, store]);

  // Drop selections that no longer appear in the latest list.
  const validIds = useMemo(() => new Set(items.map((x) => x.op_id)), [items]);
  const chosenItems = useMemo(() => items.filter((x) => selected.has(x.op_id)), [items, selected]);
  const chosenCopies = useMemo(() => chosenItems.reduce((n, x) => n + x.qty, 0), [chosenItems]);
  const dest = to || null;
  const intentKey = useMemo(
    () =>
      `${dest ?? ""}::${chosenItems
        .map((x) => `${x.op_id}:${x.item_id}:${x.qty}:${x.container_id ?? ""}`)
        .sort()
        .join("|")}`,
    [chosenItems, dest],
  );
  const canRetryPending = Boolean(
    syncState.needs &&
      syncState.owner === instanceId.current &&
      pendingMove.current &&
      pendingMove.current.key === intentKey &&
      pendingMove.current.gen === syncState.gen,
  );
  const blockedByReconcile = syncState.needs && !canRetryPending;
  const locked = moving || syncState.moving || syncState.reconciling;

  const toggleItem = (opId: string) => {
    if (locked) return;
    discardPendingMove();
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(opId)) next.delete(opId);
      else next.add(opId);
      return next;
    });
  };

  const toggleSession = (sessionItems: readonly RecentScan[]) => {
    if (locked) return;
    discardPendingMove();
    const allChosen = sessionItems.every((x) => selected.has(x.op_id) && validIds.has(x.op_id));
    setSelected((prev) => {
      const next = new Set(prev);
      for (const x of sessionItems) {
        if (allChosen) next.delete(x.op_id);
        else next.add(x.op_id);
      }
      return next;
    });
  };

  const move = async () => {
    if (chosenItems.length === 0 || store.activeMoves > 0 || store.reconciling || locked || making || blockedByReconcile) return;
    setMoving(true);
    store.activeMoves += 1;
    store.moving = true;
    store.seq += 1;
    store.controller?.abort();
    store.controller = null;
    store.reconciling = false;
    notify(store);
    let released = false;
    const releaseMove = () => {
      if (released) return;
      released = true;
      store.activeMoves = Math.max(0, store.activeMoves - 1);
      store.moving = store.activeMoves > 0;
    };
    setMoveError(null);
    setNotice(null);
    const where = placeLabel(to, containers);
    const state =
      pendingMove.current?.key === intentKey && pendingMove.current.gen === store.gen
        ? pendingMove.current
        : {
            key: intentKey,
            gen: store.gen,
            dest,
            batch: planRecentMove(chosenItems, dest, () => crypto.randomUUID()),
            movedItems: chosenItems.filter((x) => (x.container_id ?? null) !== dest),
            sentChunks: 0,
            attempted: false,
            discarded: false,
            hadDuplicate: false,
          };
    pendingMove.current = state;
    try {
      if (state.batch.copies === 0) {
        pendingMove.current = null;
        if (mountedRef.current) {
          setSelected(new Set());
          if (alsoUse && onChooseFolder) onChooseFolder(to);
          setNotice(`Selected cards are already ${where ? `in ${where}` : "not filed anywhere"}.`);
        }
        return;
      }
      for (let i = state.sentChunks; i < state.batch.chunks.length; i += 1) {
        state.attempted = true;
        store.needs = true;
        store.owner = instanceId.current;
        store.error = null;
        notify(store);
        const res = await api<{ applied?: number; skipped_duplicates?: number }>("/api/collection/ops", { method: "POST", json: state.batch.chunks[i] });
        if ((res?.skipped_duplicates ?? 0) > 0) state.hadDuplicate = true;
        state.sentChunks = i + 1;
      }
      pendingMove.current = null;
      releaseMove();
      onMoved?.(state.movedItems, dest, state.hadDuplicate);
      store.needs = true;
      store.owner = null;
      notify(store);
      if (mountedRef.current) {
        setSelected(new Set());
        if (alsoUse && onChooseFolder) onChooseFolder(to);
        setNotice(`Moved ${plural(state.batch.copies, "card")} ${dest ? (where ? `into ${where}` : "into the chosen folder") : "out of their box"}.`);
      }
      await reconcile();
    } catch (e) {
      releaseMove();
      if (state.attempted || state.sentChunks > 0) {
        onMoveUncertain?.(state.movedItems, dest);
        if (mountedRef.current && !state.discarded) {
          store.needs = true;
          store.owner = instanceId.current;
          notify(store);
          setMoveError(e);
        } else {
          store.needs = true;
          if (store.owner === instanceId.current) store.owner = null;
          notify(store);
          if (mountedRef.current) setMoveError(null);
          void reconcileStore(qc);
        }
      } else {
        notify(store);
        if (mountedRef.current) setMoveError(e);
      }
    } finally {
      releaseMove();
      notify(store);
      if (mountedRef.current) setMoving(false);
    }
  };

  return (
    <div className="recent-scans stack">
      {onClose ? <DialogHead onClose={onClose}>Recent scans</DialogHead> : <h2>Recent scans</h2>}
      <ErrorText
        error={syncState.reconciling ? null : (syncState.error ?? recent.error ?? moveError)}
        retry={
          syncState.reconciling
            ? undefined
            : blockedByReconcile
              ? () => void reconcile()
              : recent.error
                ? () => void recent.refetch()
                : undefined
        }
      />
      {recent.isPending && items.length === 0 ? (
        <Loading>Loading recent scans…</Loading>
      ) : items.length === 0 ? (
        <EmptyState variant="compact">No recent scans found yet.</EmptyState>
      ) : (
        <>
          <div className="recent-move-bar stack">
            <div className="row">
              <Field label="Move selected to">
                <select
                  value={making ? NEW_PLACE : to}
                  disabled={locked}
                  onChange={(e) => {
                    if (e.target.value === NEW_PLACE) return setMaking(true);
                    setMaking(false);
                    discardPendingMove(e.target.value);
                    setTo(e.target.value);
                  }}
                >
                  <option value="">Not filed anywhere</option>
                  {treeOrder(containers).map((c) => (
                    <option key={c.id} value={c.id}>
                      {optionLabel(c, containers)}
                    </option>
                  ))}
                  <option value={NEW_PLACE}>New box, binder or deck box…</option>
                </select>
              </Field>
              <Button variant="primary" disabled={locked || making || blockedByReconcile || chosenCopies === 0} onClick={() => void move()}>
                {moving ? "Moving…" : syncState.reconciling ? "Refreshing…" : chosenCopies > 0 ? `Move ${plural(chosenCopies, "card")}` : "Move selected"}
              </Button>
            </div>
            {making && (
              <NewContainer
                kind="box"
                onClose={() => setMaking(false)}
                onCreated={(id) => {
                  if (makingRef.current) {
                    discardPendingMove(id);
                    setTo(id);
                  }
                }}
              />
            )}
            {onChooseFolder && (
              <CheckRow checked={alsoUse} disabled={locked} onChange={(e) => setAlsoUse(e.target.checked)}>
                Also file new scans here
              </CheckRow>
            )}
            {notice && (
              <p className="scan-note" role="status">
                {notice}
              </p>
            )}
          </div>

          {priceAttribution.label && <p className="dim small">Prices: {priceAttribution.label}.</p>}

          <div className="recent-sessions stack">
            {sessions.map((session) => {
              const allChosen = session.items.every((x) => selected.has(x.op_id));
              return (
                <section key={session.id} className="recent-session stack" aria-label={`Scan session ${fmtWhen(session.endedAt)}`}>
                  <div className="recent-session-head">
                    <div>
                      <strong>{fmtWhen(session.endedAt)}</strong>{" "}
                      <span className="dim small">
                        {plural(session.copies, "card")}, {folderSummary(session.items, containers)}
                      </span>
                    </div>
                    <Button size="small" variant="quiet" disabled={locked} onClick={() => toggleSession(session.items)}>
                      {allChosen ? "Deselect" : "Select all"}
                    </Button>
                  </div>
                  <ul className="recent-list">
                    {session.items.map((item) => {
                      const place = placeLabel(item.container_id ?? "", containers) ?? item.container_name ?? "Not filed anywhere";
                      const price = pricedUsd(item);
                      return (
                        <li key={item.op_id} className="recent-row">
                          <label className="recent-row-pick">
                            <input type="checkbox" checked={selected.has(item.op_id)} disabled={locked} onChange={() => toggleItem(item.op_id)} />
                            <CardThumb className="scan-added-thumb" src={item.image_small} fallback={<span className="scan-added-thumb card-fallback" aria-hidden="true" />} />
                            <span className="recent-row-info">
                              <strong>
                                {item.name ?? item.scryfall_id}
                                {item.qty > 1 ? ` ×${item.qty}` : ""}
                              </strong>
                              <span className="dim small">
                                {item.set_code ? `${item.set_code.toUpperCase()} #${item.collector_number ?? ""}` : item.scryfall_id}
                                {`, ${finishSummary(item)}`}
                                {price ? (
                                  <span title={priceSource(item.price_date)}>
                                    {`, ${price}`}
                                    {!item.price_date || !shortDate(item.price_date)
                                      ? priceAttribution.newest
                                        ? " (date unknown)"
                                        : ""
                                      : priceAttribution.newest && item.price_date < priceAttribution.newest
                                        ? ` (${shortDate(item.price_date)})`
                                        : ""}
                                  </span>
                                ) : (
                                  ""
                                )}
                              </span>
                              <span className="recent-place small">{place}</span>
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
