// `/print/log`: every PDF made for printing, newest first: which project, what it printed (fronts,
// fronts and backs, backs, the alignment test), how many sheets and cards, at what resolution and
// with which profile, and the note and verdict the person left afterwards. Bryan, 7 Dec 2026:
// "maybe a log for prints as well as printer settings".
import { fmtDate, fmtDateTime } from "@yama/core";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { ActionBar, BackLink, Button, EmptyState, ErrorText, Field, Loading, PageHeader, StatusPill } from "../components/ui";
import { deleteLog, listLog, logKey, putLog, type LogEntry } from "./api";
import "./print.css";

export const MODE_WORDS: Record<LogEntry["mode"], string> = { fronts: "Fronts", duplex: "Fronts and backs", backs: "Backs", alignment: "Duplex alignment test" };

function Entry({ e }: { e: LogEntry }) {
  const qc = useQueryClient();
  const [note, setNote] = useState(e.note);
  const save = useMutation({
    mutationFn: (change: { outcome?: LogEntry["outcome"]; note?: string }) => putLog(e.id, change),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["print-log"] }),
  });
  const remove = useMutation({ mutationFn: () => deleteLog(e.id), onSuccess: () => void qc.invalidateQueries({ queryKey: ["print-log"] }) });
  const facts = [
    `${e.sheets} ${e.sheets === 1 ? "sheet" : "sheets"}`,
    e.cards ? `${e.cards} cards` : null,
    e.pages ? `sheets ${e.pages}` : null,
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
        <ActionBar>
          <Button size="small" variant="quiet" aria-pressed={e.outcome === "good"} onClick={() => save.mutate({ outcome: e.outcome === "good" ? null : "good" })}>
            Came out well
          </Button>
          <Button size="small" variant="quiet" aria-pressed={e.outcome === "reprint"} onClick={() => save.mutate({ outcome: e.outcome === "reprint" ? null : "reprint" })}>
            Needs a reprint
          </Button>
          <Button size="small" variant="quiet" danger disabled={remove.isPending} onClick={() => remove.mutate()}>
            Remove
          </Button>
        </ActionBar>
        {(save.error || remove.error) && <ErrorText error={save.error ?? remove.error} small />}
      </span>
    </li>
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
      <PageHeader title="Print log" />
      <p className="dim pp-lede">
        Every PDF you made for printing, newest first, with your notes on how it came out. Yama adds one each time Print makes a PDF from one of your projects.
      </p>
      {q.isPending ? (
        <Loading>Loading your print log…</Loading>
      ) : q.error ? (
        <ErrorText error={q.error} retry={() => void q.refetch()} />
      ) : !entries.length ? (
        <EmptyState variant="panel" title="Nothing printed yet">
          Open a project and choose Print: each PDF you make shows here.
        </EmptyState>
      ) : (
        <>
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
