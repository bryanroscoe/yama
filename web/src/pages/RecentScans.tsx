// Server-backed history of recently scanned cards across sessions (GET /api/collection/recent),
// grouped by scan session so anything scanned into the wrong folder can be selected and moved at
// once — including into a brand new folder (Bryan, 14 Dec 2026).

import { fmtWhen, plural, treatmentLabel, usd } from "@yama/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Container, type RecentScan } from "../api";
import { Button, CardThumb, CheckRow, DialogHead, EmptyState, ErrorText, Field, Loading } from "../components/ui";
import { groupRecentScans, planRecentMove } from "../scanner/recentScans";
import { NewContainer, NEW_PLACE } from "./Collection";
import { optionLabel, placeLabel, treeOrder } from "./containerTree";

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
  onClose,
}: {
  containers: Container[];
  defaultTo?: string;
  onChooseFolder?: (id: string) => void;
  onClose?: () => void;
}) {
  const qc = useQueryClient();
  const recent = useQuery({
    queryKey: ["collection-recent"],
    queryFn: ({ signal }) => api<RecentScan[]>("/api/collection/recent?limit=200", { signal }),
  });

  const items = useMemo(() => recent.data ?? [], [recent.data]);
  const sessions = useMemo(() => groupRecentScans(items), [items]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [to, setTo] = useState(defaultTo);
  const [making, setMaking] = useState(false);
  const makingRef = useRef(making);
  makingRef.current = making;
  const [alsoUse, setAlsoUse] = useState(true);
  const [moving, setMoving] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [needsReconcile, setNeedsReconcile] = useState(false);
  const [moveError, setMoveError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** Retains planned ops and their client-generated `op_id`s across retries so `applied_ops` deduplicates split moves. */
  const pendingMove = useRef<{
    key: string;
    dest: string | null;
    batch: ReturnType<typeof planRecentMove>;
    sentChunks: number;
    attempted: boolean;
  } | null>(null);
  const reconcileSeq = useRef(0);

  const invalidateOtherCollection = () =>
    qc.invalidateQueries({
      predicate: (q) => {
        const key = String(q.queryKey[0]);
        return (key.startsWith("collection") && key !== "collection-recent") || key === "containers";
      },
    });

  const reconcile = async (): Promise<boolean> => {
    const seq = ++reconcileSeq.current;
    setReconciling(true);
    setMoveError(null);
    try {
      const [, res] = await Promise.all([
        invalidateOtherCollection(),
        recent.refetch({ cancelRefetch: true }),
      ]);
      if (reconcileSeq.current !== seq) return false;
      if (res.status !== "success" || res.isError || res.error) {
        setMoveError(res.error ?? new Error("Couldn't refresh recent scans"));
        return false;
      }
      setNeedsReconcile(false);
      return true;
    } catch (e) {
      if (reconcileSeq.current === seq) setMoveError(e);
      return false;
    } finally {
      if (reconcileSeq.current === seq) setReconciling(false);
    }
  };

  const discardPendingMove = (nextDest?: string) => {
    const prev = pendingMove.current;
    if (!prev) return;
    if (nextDest === undefined || (nextDest || null) !== prev.dest) {
      pendingMove.current = null;
      if (prev.attempted || prev.sentChunks > 0) {
        setNeedsReconcile(true);
        void reconcile();
      }
    }
  };

  useEffect(() => {
    discardPendingMove(defaultTo);
    setTo(defaultTo);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultTo]);

  useEffect(
    () => () => {
      if (pendingMove.current?.attempted || (pendingMove.current?.sentChunks ?? 0) > 0) {
        void invalidateOtherCollection();
        void qc.invalidateQueries({ queryKey: ["collection-recent"] });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Drop selections that no longer appear in the latest list.
  const validIds = useMemo(() => new Set(items.map((x) => x.op_id)), [items]);
  const chosenItems = useMemo(() => items.filter((x) => selected.has(x.op_id)), [items, selected]);
  const chosenCopies = useMemo(() => chosenItems.reduce((n, x) => n + x.qty, 0), [chosenItems]);
  const locked = moving || reconciling;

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
    if (chosenItems.length === 0 || locked || making || needsReconcile) return;
    setMoving(true);
    setMoveError(null);
    setNotice(null);
    const dest = to || null;
    const where = placeLabel(to, containers);
    const intentKey = `${dest ?? ""}::${chosenItems
      .map((x) => `${x.op_id}:${x.item_id}:${x.qty}:${x.container_id ?? ""}`)
      .sort()
      .join("|")}`;
    const state =
      pendingMove.current?.key === intentKey
        ? pendingMove.current
        : { key: intentKey, dest, batch: planRecentMove(chosenItems, dest, () => crypto.randomUUID()), sentChunks: 0, attempted: false };
    pendingMove.current = state;
    try {
      if (state.batch.copies === 0) {
        pendingMove.current = null;
        setSelected(new Set());
        if (alsoUse && onChooseFolder) onChooseFolder(to);
        setNotice(`Selected cards are already ${where ? `in ${where}` : "not filed anywhere"}.`);
        return;
      }
      for (let i = state.sentChunks; i < state.batch.chunks.length; i += 1) {
        state.attempted = true;
        await api("/api/collection/ops", { method: "POST", json: state.batch.chunks[i] });
        state.sentChunks = i + 1;
      }
      pendingMove.current = null;
      setSelected(new Set());
      if (alsoUse && onChooseFolder) onChooseFolder(to);
      setNotice(`Moved ${plural(state.batch.copies, "card")} ${dest ? (where ? `into ${where}` : "into the chosen folder") : "out of their box"}.`);
      setNeedsReconcile(true);
      await reconcile();
    } catch (e) {
      setMoveError(e);
    } finally {
      setMoving(false);
    }
  };

  return (
    <div className="recent-scans stack">
      {onClose ? <DialogHead onClose={onClose}>Recent scans</DialogHead> : <h2>Recent scans</h2>}
      <ErrorText
        error={recent.error ?? moveError}
        retry={needsReconcile ? () => void reconcile() : recent.error ? () => void recent.refetch() : undefined}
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
              <Button variant="primary" disabled={locked || making || needsReconcile || chosenCopies === 0} onClick={() => void move()}>
                {moving ? "Moving…" : reconciling ? "Refreshing…" : chosenCopies > 0 ? `Move ${plural(chosenCopies, "card")}` : "Move selected"}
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

          <div className="recent-sessions stack">
            {sessions.map((session) => {
              const allChosen = session.items.every((x) => selected.has(x.op_id));
              return (
                <section key={session.id} className="recent-session stack" aria-label={`Scan session ${fmtWhen(session.endedAt)}`}>
                  <div className="recent-session-head">
                    <div>
                      <strong>{fmtWhen(session.endedAt)}</strong>{" "}
                      <span className="dim small">
                        {plural(session.copies, "card")} · {folderSummary(session.items, containers)}
                      </span>
                    </div>
                    <Button size="small" variant="quiet" disabled={locked} onClick={() => toggleSession(session.items)}>
                      {allChosen ? "Deselect" : "Select all"}
                    </Button>
                  </div>
                  <ul className="recent-list">
                    {session.items.map((item) => {
                      const place = placeLabel(item.container_id ?? "", containers) ?? item.container_name ?? "Not filed anywhere";
                      const price = item.proxy ? null : usd(item.unit_price_usd);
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
                                {price ? `, ${price}` : ""}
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
