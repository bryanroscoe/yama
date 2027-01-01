// Cards marked to reprint, added to a reprint project: from one project's page, or from every
// project that has marks (the Print proxies page). Yama picks what fills a sheet; the rest keep
// their marks for the next one. The cards go in and their marks come off in one save, or neither
// does, so a card is never in both places and never in neither.
import { addReprintCards, MAX_CARDS, reprintLines, setCardReprints, sheetFill, takeReprints, type PrintProject, type ReprintLine } from "@yama/core/print";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ApiError } from "../api";
import { ActionBar, Button, ButtonLink, Dialog, EmptyState, ErrorText, Field, Loading, StatusPill } from "../components/ui";
import { getProject, listProjects, projectKey, projectsKey, saveTogether, type ProjectFull, type ProjectRow, type SaveTogether } from "./api";
import { newLineId } from "./fill";
import { PrintImage } from "./PrintImage";
import { emptyReprintProject, fillSheet, fillWords, isGone, nextReprintName, reprintTargets } from "./reprintProject";
import { projectOf, type useProjectEditor } from "./useProject";

/** A project with marks, as loaded at `version`. One open for editing saves through its editor (`saveWith`). */
export interface ReprintSource {
  id: string;
  project: PrintProject;
  version: number;
  saveWith?: ReturnType<typeof useProjectEditor>["saveWith"];
}

const NEW = "new";
const unmark = (p: PrintProject, lines: ReadonlySet<string>): PrintProject => ({ ...p, cards: p.cards.map((c) => (lines.has(c.id) ? setCardReprints(c, []) : c)) });
const cardsWord = (n: number) => `${n} ${n === 1 ? "card" : "cards"}`;

type Row = ReprintLine & { key: string; source: ReprintSource; misfit: string | null };

export function ReprintDialog({ sources, onClose }: { sources: ReprintSource[]; onClose: () => void }) {
  const qc = useQueryClient();
  const projects = useQuery({ queryKey: projectsKey, queryFn: ({ signal }) => listProjects(signal) });
  const [chosen, setChosen] = useState<string | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  // The same until something turns out changed, so sending again after a lost answer makes one project.
  const [newId, setNewId] = useState(newLineId);
  // A card's id where it goes, the same each time it's sent from here.
  const ids = useRef(new Map<string, string>());
  const idFor = (key: string) => {
    if (!ids.current.has(key)) ids.current.set(key, newLineId());
    return ids.current.get(key)!;
  };

  const all = (projects.data?.projects ?? []).filter((p) => p.id !== newId);
  const targets = reprintTargets(all, new Set(sources.map((s) => s.id)));
  // The newest reprint project not printed yet, unless its sheet is full: then a new one.
  const waiting = targets.find((t) => t.for_reprints) ?? null;
  // One picked and then deleted, done or printed elsewhere isn't a choice any more.
  const wanted = chosen === NEW || targets.some((t) => t.id === chosen) ? chosen : null;
  const loadId = wanted === null ? waiting?.id : wanted === NEW ? undefined : wanted;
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
      cards: l.cards.map((c) => ({ ...c, id: idFor(`${source.id}:${c.id}`) })),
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
  const choice = wanted ?? (waiting && !full ? waiting.id : NEW);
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
  const after = target ? addReprintCards(target, on.flatMap((r) => r.cards)) : null;

  const [put, setPut] = useState<{ id: string; project: PrintProject; count: number; left: number } | null>(null);
  const add = useMutation({
    mutationFn: async () => {
      if (!after) return;
      if (after.cards.length > MAX_CARDS) throw new Error(`A project holds ${MAX_CARDS} lines: pick another one.`);
      const id = choice === NEW ? newId : choice;
      const into: SaveTogether = { id, project: after, version: choice === NEW ? 0 : loaded.data!.version, unprinted: true };
      const from = [...new Set(on.map((r) => r.source))].map((source) => ({ source, lines: on.filter((r) => r.source === source) }));
      const open = from.find((f) => f.source.saveWith);
      const others = from.filter((f) => f !== open).map((f): SaveTogether => ({ id: f.source.id, project: takeReprints(f.source.project, f.lines), version: f.source.version }));
      const keep = (saved: ProjectFull[]) => saved.forEach((p) => qc.setQueryData(projectKey(p.id), p));
      const send = async (all: SaveTogether[]): Promise<ProjectFull[]> => {
        try {
          return await saveTogether(all);
        } catch (e) {
          // The answer to this save, or to the same one sent before, may have been lost: the
          // cards are there if it went through, and then so is every other change in it. Only
          // just these cards: with others picked since, it was another save.
          const there = await getProject(id).catch(() => null);
          const mine = new Set(ids.current.values());
          const landed = there ? projectOf(there).cards.map((c) => c.id).filter((c) => mine.has(c)) : [];
          const sent = on.flatMap((r) => r.cards.map((c) => c.id));
          if (landed.length !== sent.length || !sent.every((c) => landed.includes(c))) throw e;
          const now = await Promise.all(all.slice(1).map((s) => getProject(s.id)));
          // Changed again since: the copy open here isn't the one saved.
          if (open && now[now.length - 1]!.version !== all[all.length - 1]!.version + 1) throw e;
          return [there!, ...now];
        }
      };
      if (open) {
        await open.source.saveWith!(
          (p) => takeReprints(p, open.lines),
          // In an older step the same mark may name another copy (its count or double-faced setting
          // was different), so every mark on these lines comes off there.
          (p) => unmark(p, new Set(open.lines.map((l) => l.cardId))),
          async (project, version) => {
            const saved = await send([into, ...others, { id: open.source.id, project, version }]);
            keep(saved.slice(0, -1));
            return saved[saved.length - 1]!;
          },
        );
      } else keep(await send([into, ...others]));
      setPut({ id, project: after, count, left });
    },
    onError: (e) => {
      // Something changed elsewhere, so nothing was saved: show what's there and marked now.
      if (!(e instanceof ApiError && (e.status === 409 || e.status === 404))) return;
      // Sent next, it's another save: an earlier one whose answer was lost may have used these ids.
      setPicked(null);
      setNewId(newLineId());
      ids.current.clear();
      for (const key of [loadId, ...sources.filter((s) => !s.saveWith).map((s) => s.id)]) if (key) void qc.invalidateQueries({ queryKey: projectKey(key) });
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: projectsKey }),
  });
  const moved = add.error instanceof ApiError && add.error.status === 409;
  const close = () => {
    // Closing wouldn't stop the save.
    if (!add.isPending) onClose();
  };
  const toggle = (key: string, want: boolean) => {
    const next = new Set(on.map((r) => r.key));
    if (want) next.add(key);
    else next.delete(key);
    setPicked(next);
  };
  const many = sources.length > 1;
  // One that couldn't be read again still shows as it was: a save from an old copy is refused.
  const error = (!projects.data && projects.error) || (!loaded.data && loaded.error);
  const waitingFor = projects.isPending || (!!loadId && loaded.isFetching);

  const editing = sources.some((s) => s.saveWith);
  const changed = moved && (
    <p className="small" role="alert">
      {editing
        ? "One of these projects was changed in another tab or on another device, so nothing was added. Try again; if this stays, reload the page."
        : "One of these projects was changed in another tab or on another device, so nothing was added. This is what's marked now."}
    </p>
  );

  return (
    <Dialog title={editing ? "Add to a reprint project" : "Combine reprints"} onClose={close}>
      <div className="stack">
        {put ? (
          <>
            <p role="status">
              Added {cardsWord(put.count)} to {put.project.name}: {fillWords(put.project)}.{put.left > 0 ? ` ${cardsWord(put.left)} still marked.` : ""}
            </p>
            <ActionBar>
              <ButtonLink variant="primary" to={`/print/${encodeURIComponent(put.id)}`}>
                Open {put.project.name}
              </ButtonLink>
              <Button variant="quiet" onClick={close}>
                Close
              </Button>
            </ActionBar>
          </>
        ) : error ? (
          <ErrorText error={error} retry={() => void (!projects.data ? projects.refetch() : loaded.refetch())} />
        ) : projects.isPending ? (
          <Loading small>Loading your projects…</Loading>
        ) : !rows.length ? (
          <>
            {changed}
            <EmptyState variant="compact">No cards are marked to reprint.</EmptyState>
          </>
        ) : (
          <>
            <Field label="Add to">
              <select
                value={choice}
                disabled={add.isPending}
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
            <ul className="pp-reprint-list is-tall" aria-label="Cards to add">
              {fits.map((r) => (
                <li key={r.key}>
                  <label className="pp-reprint-row">
                    <input
                      type="checkbox"
                      checked={on.includes(r)}
                      disabled={!!r.misfit || waitingFor || add.isPending}
                      aria-label={`Add ${r.name}${many ? ` from ${r.source.project.name}` : ""}`}
                      onChange={(e) => toggle(r.key, e.target.checked)}
                    />
                    <span className="pp-reprint-thumb">
                      <PrintImage image={r.front} name={r.name} />
                    </span>
                    <span className="pp-reprint-name">
                      {r.name}
                      {many && <span className="small dim">From {r.source.project.name}</span>}
                      {r.misfit && (
                        <span className="small">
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
            {changed}
            {add.error && !moved && <ErrorText error={add.error} small />}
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
  return <ReprintDialog sources={loads.flatMap((q, i) => (q.data && !gone(q) ? [{ id: ids[i]!, project: projectOf(q.data), version: q.data.version }] : []))} onClose={onClose} />;
}
