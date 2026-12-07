// `/print/s/:token`: a print project someone shared. Anyone may look at its sheets and make the
// PDF in their own browser; someone signed in can save a copy to their account and change it.
// The owner's own uploads aren't shared (they stay in the owner's browser) and show as missing.
import { cardCount, grid, paginate } from "@yama/core/print";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ApiError } from "../api";
import { useMe } from "../auth";
import { ActionBar, Button, EmptyState, ErrorText, Loading, PageHeader, Pager, Segmented } from "../components/ui";
import { getShared, saveProject } from "./api";
import { ExportDialog } from "./ExportDialog";
import { newLineId } from "./fill";
import { sourceLine } from "./images";
import { PrintImage } from "./PrintImage";
import { SheetPreview } from "./SheetPreview";
import { projectOf } from "./useProject";
import "./print.css";

export function SharedPrint() {
  const { token = "" } = useParams();
  const me = useMe();
  const navigate = useNavigate();
  const q = useQuery({ queryKey: ["print-shared", token], queryFn: ({ signal }) => getShared(token, signal), retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 2 });
  const [side, setSide] = useState<"front" | "back">("front");
  const [sheet, setSheet] = useState(0);
  const [exporting, setExporting] = useState(false);
  const copy = useMutation({
    mutationFn: async () => {
      const p = projectOf(q.data!);
      const id = newLineId();
      await saveProject(id, { ...p, name: `${p.name} (copy)` }, 0);
      return id;
    },
    onSuccess: (id) => navigate(`/print/${id}`),
  });
  if (q.isPending) return <Loading page>Loading the sheets…</Loading>;
  if (q.error) {
    return (
      <main className="page">
        {q.error instanceof ApiError && q.error.status === 404 ? (
          <EmptyState variant="panel" title="Nothing here">This link was changed or the project isn't shared any more.</EmptyState>
        ) : (
          <ErrorText error={q.error} retry={() => void q.refetch()} />
        )}
      </main>
    );
  }
  const project = projectOf(q.data);
  const s = project.settings;
  const g = grid(s);
  const pages = paginate(project.cards, s, g);
  const page = Math.min(sheet, Math.max(0, pages.length - 1));
  const by = q.data.handle ? (
    <>
      Shared by <a href={`/u/${encodeURIComponent(q.data.handle)}`}>@{q.data.handle}</a>
    </>
  ) : (
    "Shared on Yama"
  );
  return (
    <main className="page pp-builder pp-shared">
      <PageHeader
        title={project.name}
        sub={
          <p className="small dim">
            {by}. {cardCount(project)} cards on {pages.length} {pages.length === 1 ? "sheet" : "sheets"}.
          </p>
        }
        actions={
          <ActionBar>
            {me.data ? (
              <Button disabled={copy.isPending} onClick={() => copy.mutate()}>
                Save a copy
              </Button>
            ) : (
              <Link to="/">Sign in to save a copy</Link>
            )}
            <Button variant="primary" disabled={!project.cards.length} onClick={() => setExporting(true)}>
              Print
            </Button>
          </ActionBar>
        }
      />
      {copy.error && <ErrorText error={copy.error} small />}
      <div className="pp-workspace pp-workspace-shared">
        <section className="pp-panel pp-panel-sheets" aria-label="Sheets">
          <div className="pp-sheet-bar">
            <Segmented label="Side" value={side} options={[["front", "Fronts"], ["back", "Backs"]]} onChange={setSide} compact />
            {pages.length > 1 && <Pager label="Sheets" page={page + 1} pages={pages.length} onPrevious={page > 0 ? () => setSheet(page - 1) : undefined} onNext={page < pages.length - 1 ? () => setSheet(page + 1) : undefined} />}
          </div>
          {g.problem ? <EmptyState variant="boxed">{g.problem}</EmptyState> : <SheetPreview project={project} placed={pages[page] ?? []} side={side} label={`Sheet ${page + 1}`} />}
        </section>
        <section className="pp-panel pp-panel-cards" aria-label="Cards">
          <ul className="pp-lines">
            {project.cards.map((c) => (
              <li key={c.id} className="pp-line">
                <span className="pp-line-pic">
                  <PrintImage image={c.front} name={c.name} />
                </span>
                <span className="pp-line-text">
                  <b>
                    {c.count} {c.name}
                  </b>
                  <span className="small dim">{c.front ? sourceLine(c.front) : "No picture"}</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      </div>
      {exporting && <ExportDialog project={project} onClose={() => setExporting(false)} />}
      <p className="small dim pp-credit">
        Pictures from <a href="https://mpcfill.com" rel="noreferrer" target="_blank">MPC Autofill</a>, a community index of print-ready card images (most rebuilt from clean frames and art, each named with its maker), and Scryfall. Yama stores none
        of them. Proxies are for playing, not for selling.
        {" "}
        {/* A page the server draws, whoever shared the sheets (with a handle or not). */}
        <a href={`/print/s/${encodeURIComponent(token)}/report`} rel="nofollow">
          Report this
        </a>
      </p>
    </main>
  );
}
