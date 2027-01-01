// Cards marked to reprint, added to a reprint project: from one project's page, or from every
// project that has marks (the Print proxies page). Yama picks what fills a sheet; the rest keep
// their marks for the next one.
import { addReprintCards, reprintLines, sheetFill, type PrintProject, type ReprintLine } from "@yama/core/print";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError } from "../api";
import { ActionBar, Button, ButtonLink, Dialog, EmptyState, ErrorText, Field, Loading, StatusPill } from "../components/ui";
import { getProject, listProjects, projectKey, projectsKey, type ProjectRow } from "./api";
import { newLineId } from "./fill";
import { PrintImage } from "./PrintImage";
import { clearTaken, emptyReprintProject, fillSheet, fillWords, isGone, movedId, nextReprintName, putReprints, reprintTargets } from "./reprintProject";
import { projectOf } from "./useProject";

/**
 * A project with marks. One open for editing gives `check`, which refuses when its copy on screen
 * isn't the saved one (its marks may be gone already), and `take`, which clears them there; any
 * other is cleared as saved.
 */
export interface ReprintSource {
  id: string;
  project: PrintProject;
  check?: () => Promise<void>;
  take?: (lines: ReprintLine[]) => void;
}

const NEW = "new";
const cardsWord = (n: number) => `${n} ${n === 1 ? "card" : "cards"}`;

type Row = ReprintLine & { key: string; source: ReprintSource; misfit: string | null };

export function ReprintDialog({ sources, onClose }: { sources: ReprintSource[]; onClose: () => void }) {
  const qc = useQueryClient();
  const projects = useQuery({ queryKey: projectsKey, queryFn: ({ signal }) => listProjects(signal) });
  const [chosen, setChosen] = useState<string | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  // Made once per opening, so sending again after a lost answer makes one project.
  const [newId] = useState(newLineId);

  const all = (projects.data?.projects ?? []).filter((p) => p.id !== newId);
  const targets = reprintTargets(all, new Set(sources.map((s) => s.id)));
  // The newest reprint project not printed yet, unless its sheet is full: then a new one.
  const waiting = targets.find((t) => t.for_reprints) ?? null;
  const loadId = chosen === null ? waiting?.id : chosen === NEW ? undefined : chosen;
  const loaded = useQuery({
    queryKey: projectKey(loadId ?? "none"),
    queryFn: ({ signal }) => getProject(loadId!, signal),
    enabled: !!loadId,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const there = loadId && loaded.data ? projectOf(loaded.data) : null;

  const rows: Row[] = sources.flatMap((source) =>
    reprintLines(source.project).map((l) => ({
      ...l,
      cards: l.cards.map((c) => ({ ...c, id: movedId(source.id, l, c.id) })),
      key: `${source.id}:${l.cardId}`,
      source,
      misfit: null,
    })),
  );
  const name = nextReprintName(all.map((p) => p.name));
  const like = (rows.find((r) => picked?.has(r.key)) ?? rows[0])?.source.project;
  const fresh = like ? emptyReprintProject(name, like) : null;
  const fill = there && sheetFill(there);
  const full = !!fill && fill.sheets > 0 && fill.last >= fill.holds;
  const choice = chosen ?? (waiting && !full ? waiting.id : NEW);
  const target = choice === NEW ? fresh : there;

  const fits = target
    ? rows.map((r): Row => {
        const s = r.source.project.settings;
        const other = s.cardW !== target.settings.cardW || s.cardH !== target.settings.cardH;
        return { ...r, misfit: r.noBack ? "Its back face has no picture yet" : other ? "Another card size" : null };
      })
    : rows;
  const can = fits.filter((r) => !r.misfit);
  const auto = target && !picked ? new Set(fillSheet(target, can).map((r) => r.key)) : null;
  const on = can.filter((r) => (picked ?? auto)?.has(r.key));
  const count = on.reduce((n, r) => n + r.slots, 0);
  const left = fits.reduce((n, r) => n + r.slots, 0) - count;
  // Ones there already (their marks were never cleared) aren't counted twice.
  const has = new Set(target?.cards.map((c) => c.id));
  const after = target ? addReprintCards(target, on.flatMap((r) => r.cards).filter((c) => !has.has(c.id))) : null;

  // What went in, once it has: a failure after that only has marks left to clear.
  const [put, setPut] = useState<{ id: string; project: PrintProject; rows: Row[]; left: number } | null>(null);
  const add = useMutation({
    mutationFn: async () => {
      let went = put;
      if (!went) {
        // Trying again sends these cards to this project, whatever the lists say by then.
        setChosen(choice);
        setPicked(new Set(on.map((r) => r.key)));
        for (const source of new Set(on.map((r) => r.source))) await source.check?.();
        const id = choice === NEW ? newId : choice;
        const saved = await putReprints(id, on.flatMap((r) => r.cards), choice === NEW ? fresh! : undefined);
        went = { id, project: projectOf(saved), rows: on, left };
        setPut(went);
        qc.setQueryData(projectKey(id), saved);
      }
      for (const source of new Set(went.rows.map((r) => r.source))) {
        const taken = went.rows.filter((r) => r.source === source);
        if (source.take) source.take(taken);
        else {
          const cleared = await clearTaken(source.id, taken);
          if (cleared) qc.setQueryData(projectKey(source.id), cleared);
        }
      }
    },
    // A try that failed may still have saved the cards.
    onSettled: () => void qc.invalidateQueries({ queryKey: projectsKey }),
  });
  // The server never answered, so the cards may be in: only the same again is safe.
  const unsure = !!add.error && !put && !(add.error instanceof ApiError && add.error.status < 500);
  const locked = add.isPending || unsure;
  const close = () => {
    // Closing wouldn't stop the save, and would lose the marks it has still to clear.
    if (!add.isPending) onClose();
  };
  const added = put?.rows.reduce((n, r) => n + r.slots, 0) ?? 0;
  const toggle = (key: string, want: boolean) => {
    const next = new Set(on.map((r) => r.key));
    if (want) next.add(key);
    else next.delete(key);
    setPicked(next);
  };
  const many = sources.length > 1;
  const error = projects.error ?? loaded.error;
  const waitingFor = projects.isPending || (!!loadId && loaded.isFetching);

  return (
    <Dialog title={many ? "Combine reprints" : "Add to a reprint project"} onClose={close}>
      <div className="stack">
        {put ? (
          <>
            <p role="status">
              Added {cardsWord(added)} to {put.project.name}: {fillWords(put.project)}.{put.left > 0 ? ` ${cardsWord(put.left)} still marked.` : ""}
            </p>
            {add.isPending && <Loading small>Clearing their marks…</Loading>}
            {add.error && (
              <>
                <p className="small">Their marks couldn't all be cleared, so they'd be offered again.</p>
                <ErrorText error={add.error} retry={() => add.mutate()} small />
              </>
            )}
            <ActionBar>
              <ButtonLink variant="primary" to={`/print/${encodeURIComponent(put.id)}`}>
                Open {put.project.name}
              </ButtonLink>
              <Button variant="quiet" disabled={add.isPending} onClick={close}>
                Close
              </Button>
            </ActionBar>
          </>
        ) : error ? (
          <ErrorText error={error} retry={() => void (projects.error ? projects.refetch() : loaded.refetch())} />
        ) : projects.isPending ? (
          <Loading small>Loading your projects…</Loading>
        ) : !rows.length ? (
          <EmptyState variant="compact">No cards are marked to reprint.</EmptyState>
        ) : (
          <>
            <Field label="Add to">
              <select
                value={choice}
                disabled={locked}
                onChange={(e) => {
                  setChosen(e.target.value);
                  setPicked(null);
                }}
              >
                <option value={NEW}>New project: {name}</option>
                <TargetOptions label="Reprint projects" rows={targets.filter((t) => t.for_reprints)} />
                <TargetOptions label="Other projects not printed yet" rows={targets.filter((t) => !t.for_reprints)} />
              </select>
            </Field>
            <ul className="pp-reprint-list" aria-label="Cards to add">
              {fits.map((r) => (
                <li key={r.key}>
                  <label className="pp-reprint-row">
                    <input
                      type="checkbox"
                      checked={on.includes(r)}
                      disabled={!!r.misfit || waitingFor || locked}
                      aria-label={`Add ${r.name}${many ? ` from ${r.source.project.name}` : ""}`}
                      onChange={(e) => toggle(r.key, e.target.checked)}
                    />
                    <span className="pp-reprint-thumb">
                      <PrintImage image={r.front} name={r.name} />
                    </span>
                    <span className="pp-reprint-name">
                      {r.name}
                      {many && <span className="small dim"> From {r.source.project.name}</span>}
                      {r.misfit && (
                        <span className="small">
                          {" "}
                          <StatusPill tone="warn">Check</StatusPill> {r.misfit}
                        </span>
                      )}
                    </span>
                    <span className="small dim">{r.slots > 1 ? cardsWord(r.slots) : ""}</span>
                  </label>
                </li>
              ))}
            </ul>
            {waitingFor || !after ? (
              <Loading small>Looking at its sheet…</Loading>
            ) : (
              <p className="small" role="status">
                {choice === NEW ? name : after.name}: {fillWords(after)}.{left > 0 ? ` ${cardsWord(left)} ${left === 1 ? "stays" : "stay"} marked.` : ""}
              </p>
            )}
            {add.error && <ErrorText error={add.error} small />}
            <ActionBar>
              <Button variant="primary" disabled={!count || waitingFor || !after || add.isPending} onClick={() => add.mutate()}>
                {add.isPending ? "Adding…" : `Add ${cardsWord(count)}`}
              </Button>
              <Button variant="quiet" disabled={add.isPending} onClick={close}>
                Cancel
              </Button>
            </ActionBar>
          </>
        )}
      </div>
    </Dialog>
  );
}

function TargetOptions({ label, rows }: { label: string; rows: ProjectRow[] }) {
  if (!rows.length) return null;
  return (
    <optgroup label={label}>
      {rows.map((r) => (
        <option key={r.id} value={r.id}>
          {r.name} ({cardsWord(r.copies)})
        </option>
      ))}
    </optgroup>
  );
}

/** Every project with marks, in one dialog. */
export function CombineReprints({ rows, onClose }: { rows: ProjectRow[]; onClose: () => void }) {
  // The ones marked when it opened: a project whose marks are cleared stays listed until it closes.
  const [ids] = useState(() => rows.map((r) => r.id));
  const loads = useQueries({
    queries: ids.map((id) => ({
      queryKey: projectKey(id),
      queryFn: ({ signal }: { signal: AbortSignal }) => getProject(id, signal),
      refetchOnMount: "always" as const,
      refetchOnWindowFocus: false,
    })),
  });
  // One deleted in another tab has nothing to add.
  const gone = (q: (typeof loads)[number]) => isGone(q.error);
  const failed = loads.find((q) => q.error && !gone(q));
  const [ready, setReady] = useState(false);
  if (!ready && loads.every((q) => !q.isFetching && (gone(q) || (q.data && !q.error)))) setReady(true);
  if (!ready) {
    return (
      <Dialog title="Combine reprints" onClose={onClose}>
        {failed ? <ErrorText error={failed.error} retry={() => loads.forEach((q) => q.error && void q.refetch())} /> : <Loading small>Loading the marked cards…</Loading>}
      </Dialog>
    );
  }
  return <ReprintDialog sources={loads.flatMap((q, i) => (q.data && !gone(q) ? [{ id: ids[i]!, project: projectOf(q.data) }] : []))} onClose={onClose} />;
}
