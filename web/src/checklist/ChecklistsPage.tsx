// `/decks/checklists`: every swap and sort sheet to work through, newest first, archived ones
// folded away. An assistant makes them (`make_checklist`), or the swap sheet does
// ("Make a checklist").
import { useQuery } from "@tanstack/react-query";
import { fmtDate } from "@yama/core";
import { Link } from "react-router";
import { Details, EmptyState, ErrorText, Loading, PageHeader } from "../components/ui";
import { checklistsKey, listChecklists } from "./api";
import { progressLine, type Summary } from "./model";
import "./checklist.css";

export function ChecklistsPage() {
  const q = useQuery({ queryKey: checklistsKey, queryFn: ({ signal }) => listChecklists(signal) });
  const open = (q.data ?? []).filter((c) => !c.archived_at);
  const archived = (q.data ?? []).filter((c) => c.archived_at);
  return (
    <main className="page checklists">
      <PageHeader title="Checklists" />
      <p className="dim cl-lede">
        Swap and sort sheets to work through card by card: tick each step done, skip the ones you won't do and mark the cards you can't find. Your assistant
        makes them (ask it for a checklist), or make one from the <Link to="/decks/plans/get/swap-sheet">swap sheet</Link>. Ticks don't move cards in Yama; your
        assistant reads them and moves the cards when you ask.
      </p>
      {q.isPending ? (
        <Loading>Loading your checklists…</Loading>
      ) : q.error ? (
        <ErrorText error={q.error} retry={() => void q.refetch()} />
      ) : !open.length && !archived.length ? (
        <EmptyState variant="panel" title="No checklists yet">
          Ask your assistant to make one for your next swap or sort, or open the swap sheet and choose Make a checklist.
        </EmptyState>
      ) : (
        <>
          {open.length ? <ChecklistRows items={open} /> : <EmptyState variant="compact">Every checklist is archived.</EmptyState>}
          {archived.length > 0 && (
            <Details label={`Archived (${archived.length})`}>
              <ChecklistRows items={archived} />
            </Details>
          )}
        </>
      )}
    </main>
  );
}

function ChecklistRows({ items }: { items: Summary[] }) {
  return (
    <ul className="cl-index">
      {items.map((c) => {
        const pct = c.counts.total ? Math.round(((c.counts.done + c.counts.skipped) / c.counts.total) * 100) : 0;
        return (
          <li key={c.id}>
            <Link to={`/decks/checklists/${encodeURIComponent(c.id)}`} className="cl-index-link">
              <span className="cl-index-title">{c.title}</span>
              <span className="dim small">
                {progressLine(c.counts)}. Changed {fmtDate(c.updated_at)}.
              </span>
              <span className="cl-bar" aria-hidden="true">
                <span className="cl-bar-done" style={{ width: `${pct}%` }} />
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
