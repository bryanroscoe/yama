// `/print/log`: every PDF made for printing, newest first: which project, what it printed (fronts,
// fronts and backs, backs, a duplex test sheet), how many sheets and cards, at what resolution and
// with which profile, and the note and verdict the person left afterwards. Bryan, 7 Dec 2026:
// "maybe a log for prints as well as printer settings". Each cut tried on a print too, with the
// cutting machine's settings and whether it went through (8 Dec 2026: his first cut, on a print
// not yet dry, didn't go through everywhere, and only settings that worked had a place).
import { fmtDate, fmtDateTime } from "@yama/core";
import { MAT_WORDS, numberWords } from "@yama/core/print";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { HelpPopover } from "../components/HelpPopover";
import { ActionBar, BackLink, Button, EmptyState, ErrorText, Field, Loading, PageHeader, Segmented, StatusPill } from "../components/ui";
import { deleteLog, dropCutFile, listLog, logKey, putLog, type CutTry, type LogEntry, type OldCutFile } from "./api";
import "./print.css";

export const MODE_WORDS: Record<LogEntry["mode"], string> = { fronts: "Fronts", duplex: "Fronts and backs", backs: "Backs", alignment: "Duplex test sheet" };

const RESULT_WORDS: Record<CutTry["result"], string> = { through: "Went through", partly: "Only in places", not_through: "Didn't go through" };

/** A cut's settings as Silhouette Studio's Send panel names them. */
export function cutTryWords(c: Pick<CutTry, "material" | "depth" | "force" | "speed" | "passes">): string {
  const parts = [
    c.material || null,
    c.depth != null ? `blade ${c.depth}` : null,
    c.force != null ? `force ${c.force}` : null,
    c.speed != null ? `speed ${c.speed}` : null,
    c.passes != null ? `${c.passes} ${c.passes === 1 ? "pass" : "passes"}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "settings not noted";
}

const SETTINGS = [
  ["depth", "Blade", 10],
  ["force", "Force", 50],
  ["speed", "Speed", 30],
  ["passes", "Passes", 10],
] as const;

/** A cut tried on this print: the settings (started from the last try's), whether it went through, a note. */
function CutForm({ last, onSave, onCancel, busy }: { last: CutTry | undefined; onSave: (c: Omit<CutTry, "at">) => void; onCancel: () => void; busy: boolean }) {
  // One id for this try, so saving again after a lost answer changes the cut instead of adding a second.
  const [id] = useState(() => crypto.randomUUID().replace(/-/g, ""));
  const [material, setMaterial] = useState(last?.material ?? "");
  const [nums, setNums] = useState<Record<(typeof SETTINGS)[number][0], string>>({
    depth: last?.depth?.toString() ?? "",
    force: last?.force?.toString() ?? "",
    speed: last?.speed?.toString() ?? "",
    passes: last?.passes?.toString() ?? "",
  });
  const [result, setResult] = useState<CutTry["result"] | null>(null);
  const [note, setNote] = useState("");
  const value = (k: (typeof SETTINGS)[number][0], max: number) => {
    const v = Number(nums[k]);
    return nums[k].trim() === "" || !Number.isFinite(v) ? null : Math.round(Math.min(max, Math.max(1, v)));
  };
  return (
    <fieldset className="pp-cut">
      <legend>A cut tried on this print</legend>
      <Field label="Material">
        <input value={material} maxLength={32} placeholder="Cardstock, Plain" onChange={(ev) => setMaterial(ev.target.value)} />
      </Field>
      <div className="pp-pair">
        {SETTINGS.map(([k, label, max]) => (
          <Field key={k} label={`${label} (1 to ${max})`} className="pp-num">
            <input type="number" inputMode="numeric" min={1} max={max} step={1} value={nums[k]} onChange={(ev) => setNums((n) => ({ ...n, [k]: ev.target.value }))} />
          </Field>
        ))}
      </div>
      <Segmented
        label="Did it cut through?"
        value={result ?? undefined}
        options={[
          ["through", RESULT_WORDS.through],
          ["partly", RESULT_WORDS.partly],
          ["not_through", RESULT_WORDS.not_through],
        ]}
        onChange={setResult}
      />
      <Field label="Note">
        <input value={note} maxLength={300} placeholder="Where it missed; how long the print had dried" onChange={(ev) => setNote(ev.target.value)} />
      </Field>
      <ActionBar>
        <Button
          size="small"
          disabled={!result || busy}
          onClick={() =>
            result &&
            onSave({
              id,
              material: material.trim(),
              depth: value("depth", 10),
              force: value("force", 50),
              speed: value("speed", 30),
              passes: value("passes", 10),
              result,
              note: note.trim(),
            })
          }
        >
          Save the cut
        </Button>
        <Button size="small" variant="quiet" onClick={onCancel}>
          Cancel
        </Button>
      </ActionBar>
    </fieldset>
  );
}

function Entry({ e }: { e: LogEntry }) {
  const qc = useQueryClient();
  const [note, setNote] = useState(e.note);
  const [cutting, setCutting] = useState(false);
  const save = useMutation({
    mutationFn: (change: Parameters<typeof putLog>[1]) => putLog(e.id, change),
    onSuccess: (_, change) => {
      if (change.cut) setCutting(false);
      void qc.invalidateQueries({ queryKey: ["print-log"] });
    },
  });
  const cuts = e.cuts ?? [];
  const remove = useMutation({ mutationFn: () => deleteLog(e.id), onSuccess: () => void qc.invalidateQueries({ queryKey: ["print-log"] }) });
  const pagesLabel = !e.pages
    ? null
    : e.pages === "reprint"
      ? "reprint"
      : e.pages.startsWith("reprint ")
        ? `reprint (sheets ${e.pages.slice(8)})`
        : `sheets ${e.pages}`;
  const facts = [
    `${e.sheets} ${e.sheets === 1 ? "sheet" : "sheets"}`,
    e.cards ? `${e.cards} cards` : null,
    pagesLabel,
    e.dpi ? `${e.dpi} dpi` : null,
    e.profile_name ? `profile ${e.profile_name}` : null,
    e.printer || null,
  ].filter(Boolean);
  return (
    <li className="pp-row pp-log-row">
      <span className="pp-row-text">
        <b>
          {e.project_id ? <Link to={`/print/${encodeURIComponent(e.project_id)}`}>{e.project_name}</Link> : e.project_name}: {MODE_WORDS[e.mode]}
        </b>
        <span className="small dim">
          {e.outcome && <StatusPill tone={e.outcome === "good" ? "good" : "warn"}>{e.outcome === "good" ? "Came out well" : "Needs a reprint"}</StatusPill>} {fmtDateTime(e.printed_at)}. {facts.join(", ")}.
        </span>
        <Field label="Note">
          <textarea rows={1} value={note} maxLength={1000} onChange={(ev) => setNote(ev.target.value)} onBlur={() => note !== e.note && save.mutate({ note })} />
        </Field>
        {cuts.length > 0 && (
          <ul className="small pp-cuts" aria-label="Cuts tried">
            {cuts.map((c) => (
              <li key={c.id}>
                <StatusPill tone={c.result === "through" ? "good" : "warn"}>{RESULT_WORDS[c.result]}</StatusPill> {cutTryWords(c)}
                {c.note ? `. ${c.note}` : ""}{" "}
                <Button size="small" variant="quiet" disabled={save.isPending} onClick={() => save.mutate({ remove_cut: c.id })}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
        {cutting && <CutForm last={cuts[cuts.length - 1]} busy={save.isPending} onSave={(cut) => save.mutate({ cut })} onCancel={() => setCutting(false)} />}
        <ActionBar>
          <Button size="small" variant="quiet" aria-pressed={e.outcome === "good"} onClick={() => save.mutate({ outcome: e.outcome === "good" ? null : "good" })}>
            Came out well
          </Button>
          <Button size="small" variant="quiet" aria-pressed={e.outcome === "reprint"} onClick={() => save.mutate({ outcome: e.outcome === "reprint" ? null : "reprint" })}>
            Needs a reprint
          </Button>
          {!cutting && e.mode !== "alignment" && (
            <Button size="small" variant="quiet" onClick={() => setCutting(true)}>
              Note a cut
            </Button>
          )}
          <Button size="small" variant="quiet" danger disabled={remove.isPending} onClick={() => remove.mutate()}>
            Remove
          </Button>
        </ActionBar>
        {(save.error || remove.error) && <ErrorText error={save.error ?? remove.error} small />}
      </span>
    </li>
  );
}

/** Cut files on their computer from before the Cut offset last changed: a file can't change, so it has to be made again. */
function OldCutFiles({ files }: { files: OldCutFile[] }) {
  const qc = useQueryClient();
  const drop = useMutation({ mutationFn: (id: string) => dropCutFile(id), onSuccess: () => void qc.invalidateQueries({ queryKey: ["print-log"] }) });
  if (!files.length) return null;
  return (
    <section className="pp-question" aria-label="Cut files to make again">
      <p>
        <StatusPill tone="warn">Make again</StatusPill> {files.length === 1 ? "A cut file you downloaded has" : "Cut files you downloaded have"} an old Cut offset
      </p>
      <p className="small dim">You've measured the cutter again since. Open the project and choose Print to make the file with the offset it has now.</p>
      <ul>
        {files.map((f) => (
          <li key={f.id}>
            <span>
              <Link to={`/print/${encodeURIComponent(f.project_id)}`}>{f.project_name}</Link>{" "}
              <span className="small dim">
                .{f.format} made {fmtDateTime(f.made_at)}
                {f.cutter ? ` for ${f.cutter}` : ""}, {MAT_WORDS[f.mat].toLowerCase()}: {numberWords("cut_offset", f.offset)}. Now {numberWords("cut_offset", f.now)}.
                {f.own_offset && " This project keeps its own Cut offset: choose \"Use the profile's\" in its Layout first, or the new file will have the old one too."}
              </span>
            </span>
            <Button size="small" variant="quiet" disabled={drop.isPending} aria-label={`Dismiss the cut file of ${f.project_name}`} onClick={() => drop.mutate(f.id)}>
              Dismiss
            </Button>
          </li>
        ))}
      </ul>
      {drop.error && <ErrorText error={drop.error} small />}
    </section>
  );
}

export function PrintLog() {
  const q = useInfiniteQuery({
    queryKey: logKey(),
    queryFn: ({ signal, pageParam }) => listLog(undefined, signal, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
  });
  const entries = q.data?.pages.flatMap((p) => p.entries) ?? [];
  return (
    <main className="page pp-projects">
      <BackLink to="/print" label="Back to print projects" text="Print proxies" />
      <PageHeader
        title="Print log"
        actions={
          <HelpPopover label="Print log">
            <p>
              Every PDF you made for printing, newest first, with your notes on how it came out and each cut you tried on it, whether it went through or not. Yama adds one
              each time Print makes a PDF from one of your projects.
            </p>
          </HelpPopover>
        }
      />
      {q.isPending ? (
        <Loading>Loading your print log…</Loading>
      ) : q.error ? (
        <ErrorText error={q.error} retry={() => void q.refetch()} />
      ) : !entries.length ? (
        <>
          <OldCutFiles files={q.data.pages[0]?.old_cut_files ?? []} />
          <EmptyState variant="panel" title="Nothing printed yet">
            Open a project and choose Print: each PDF you make shows here.
          </EmptyState>
        </>
      ) : (
        <>
          <OldCutFiles files={q.data.pages[0]?.old_cut_files ?? []} />
          <ul className="pp-rows">
            {entries.map((e) => (
              <Entry key={e.id} e={e} />
            ))}
          </ul>
          {q.hasNextPage && (
            <ActionBar>
              <Button disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                {q.isFetchingNextPage ? "Loading…" : `Older prints (before ${fmtDate(entries[entries.length - 1]!.printed_at)})`}
              </Button>
            </ActionBar>
          )}
        </>
      )}
    </main>
  );
}
