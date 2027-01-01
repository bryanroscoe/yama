// `/print`: your print projects, in the order chosen, and a new one. `/print/new` makes one straight
// away (from a deck's page with `?deck=`) and opens it.
import { backFromSetting, cleanSettings, newProject } from "@yama/core/print";
import { fmtDate } from "@yama/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { api, type DeckView } from "../api";
import { HelpPopover } from "../components/HelpPopover";
import { ActionBar, Button, ButtonLink, Dialog, EmptyState, ErrorText, Loading, PageHeader, Segmented, StatusPill } from "../components/ui";
import { deleteProject, getDefaults, listProjects, projectsKey, saveProject, type ProjectRow, type Status } from "./api";
import { newLineId } from "./fill";
import { PrintImage } from "./PrintImage";
import { PROJECT_SORTS, sortProjects, storedSort, storeSort, type ProjectSort } from "./projectSort";
import { CombineReprints } from "./ReprintDialog";
import "./print.css";

const VISIBILITY: Record<string, string> = { private: "Private", link: "Link only", public: "Public" };

/**
 * Make an empty project with the account's default profile's settings; its id. Give the same
 * `id` to a retry (the first answer may have been lost): the server makes it once.
 */
export async function createProject(opts: { name?: string; deckId?: string | null; id?: string } = {}): Promise<string> {
  const p = newProject(opts.name);
  try {
    const d = await getDefaults();
    if (d.settings) p.settings = cleanSettings(d.settings);
    // The card back new projects start with (the default profile's), whatever cards come in.
    p.back = backFromSetting(p.settings.cardBack);
  } catch {
    // Yama's defaults, then.
  }
  const id = opts.id ?? newLineId();
  await saveProject(id, p, 0, opts.deckId ?? null);
  return id;
}

export function NewPrintProject() {
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const [error, setError] = useState<unknown>(null);
  const started = useRef(false);
  const deck = search.get("deck");
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      // From a deck: named after it, and kept with it (its page's More menu shows the project).
      const name = deck ? await api<DeckView>(`/api/decks/${encodeURIComponent(deck)}`).then((d) => `${d.name} proxies`).catch(() => undefined) : undefined;
      return createProject({ name, deckId: deck });
    })()
      .then((id) => navigate(`/print/${id}${deck ? `?deck=${encodeURIComponent(deck)}` : ""}`, { replace: true }))
      .catch(setError);
  }, [deck, navigate]);
  return <main className="page">{error ? <ErrorText error={error} /> : <Loading>Starting a print project…</Loading>}</main>;
}

function Row({ p, onDelete }: { p: ProjectRow; onDelete: () => void }) {
  return (
    <li className="pp-row">
      <Link to={`/print/${encodeURIComponent(p.id)}`} className="pp-row-link">
        <PrintImage image={p.cover?.front} name={p.cover?.name ?? p.name} className="pp-row-pic" />
        <span className="pp-row-text">
          <b>{p.name}</b>
          <span className="small dim">
            <StatusPill tone={p.status === "done" ? "good" : "neutral"}>{p.status === "done" ? "Done" : "In progress"}</StatusPill>
            {p.for_reprints && (
              <>
                {" "}
                <StatusPill>Reprints</StatusPill>
              </>
            )}
            {(p.reprints ?? 0) > 0 && (
              <>
                {" "}
                <StatusPill tone="warn">{p.reprints} to reprint</StatusPill>
              </>
            )}{" "}
            {p.copies} {p.copies === 1 ? "card" : "cards"}, {VISIBILITY[p.visibility] ?? p.visibility}. {p.printed ? `Printed ${p.printed} ${p.printed === 1 ? "time" : "times"}, last ${fmtDate(p.last_printed!)}.` : "Not printed yet."} Changed {fmtDate(p.updated_at)}.
          </span>
        </span>
      </Link>
      <Button size="small" variant="quiet" danger onClick={onDelete} aria-label={`Delete ${p.name}`}>
        Delete
      </Button>
    </li>
  );
}

export function PrintProjects() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const q = useQuery({ queryKey: projectsKey, queryFn: ({ signal }) => listProjects(signal) });
  const [deleting, setDeleting] = useState<ProjectRow | null>(null);
  const [show, setShow] = useState<Status | "all">("all");
  const [sort, setSort] = useState<ProjectSort>(storedSort);
  const [combining, setCombining] = useState(false);
  // One id per new project: pressed again after a lost answer, it's the same project.
  const attempt = useRef<string | null>(null);
  const make = useMutation({
    mutationFn: () => createProject({ id: (attempt.current ??= newLineId()) }),
    onSuccess: (id) => {
      attempt.current = null;
      navigate(`/print/${id}`);
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => deleteProject(id),
    onSuccess: () => {
      setDeleting(null);
      void qc.invalidateQueries({ queryKey: projectsKey });
    },
  });
  const all = q.data?.projects ?? [];
  // A finished project's marks are usually left over; its own page still offers them.
  const marked = all.filter((p) => p.status !== "done" && (p.reprints ?? 0) > 0);
  const markedCards = marked.reduce((n, p) => n + (p.reprints ?? 0), 0);
  const rows = sortProjects(show === "all" ? all : all.filter((p) => p.status === show), sort);
  return (
    <main className="page pp-projects">
      <PageHeader
        title="Print proxies"
        actions={
          <ActionBar>
            <HelpPopover label="Print proxies">
              <p>
                Print proxy sheets at home and cut them out. Start from a list or one of your decks: each card gets MPC Autofill's sharpest image, and Yama makes the PDF in
                your browser.
              </p>
            </HelpPopover>
            {/* Phones only: a laptop lists them beside Projects (nav.tsx). */}
            <ButtonLink to="/print/custom" variant="outline" className="pp-phone-link">Custom cards</ButtonLink>
            <ButtonLink to="/print/calibrate" variant="outline" className="pp-phone-link">Calibrate</ButtonLink>
            <ButtonLink to="/print/gear" variant="outline" className="pp-phone-link">Equipment</ButtonLink>
            <ButtonLink to="/print/log" variant="outline" className="pp-phone-link">Print log</ButtonLink>
            <Button variant="primary" disabled={make.isPending} onClick={() => make.mutate()}>
              New project
            </Button>
          </ActionBar>
        }
      />
      {make.error && <ErrorText error={make.error} />}
      {q.isPending ? (
        <Loading>Loading your projects…</Loading>
      ) : q.error ? (
        <ErrorText error={q.error} retry={() => void q.refetch()} />
      ) : !all.length ? (
        <EmptyState variant="panel" title="No print projects yet" action={<Button onClick={() => make.mutate()}>New project</Button>}>
          Start one, or open a deck and choose Print proxies from its More menu.
        </EmptyState>
      ) : (
        <>
        {markedCards > 0 && (
          <div className="pp-reprint-bar is-page small" role="region" aria-label="Marked to reprint">
            <div className="pp-reprint-head">
              <span>
                <StatusPill tone="warn">Reprint</StatusPill> {markedCards} {markedCards === 1 ? "card" : "cards"} marked in {marked.length} {marked.length === 1 ? "project" : "projects"}
              </span>
              <Button size="small" onClick={() => setCombining(true)}>
                Combine reprints
              </Button>
            </div>
          </div>
        )}
        <div className="pp-list-tools">
        <Segmented
          label="Show"
          value={show}
          options={[
            ["all", `All (${all.length})`],
            ["in_progress", `In progress (${all.filter((p) => p.status !== "done").length})`],
            ["done", `Done (${all.filter((p) => p.status === "done").length})`],
          ]}
          onChange={setShow}
          compact
        />
        {all.length > 1 && (
          <label className="pp-list-sort">
            <span>Sort by</span>
            <select
              value={sort}
              onChange={(e) => {
                const next = e.target.value as ProjectSort;
                setSort(next);
                storeSort(next);
              }}
            >
              {PROJECT_SORTS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        </div>
        {!rows.length ? (
          <EmptyState variant="compact">None {show === "done" ? "done" : "in progress"} yet.</EmptyState>
        ) : (
          <ul className="pp-rows">
            {rows.map((p) => (
              <Row key={p.id} p={p} onDelete={() => setDeleting(p)} />
            ))}
          </ul>
        )}
        </>
      )}
      {combining && <CombineReprints rows={marked} onClose={() => setCombining(false)} />}
      {deleting && (
        <Dialog title={`Delete ${deleting.name}?`} onClose={() => setDeleting(null)} centered alert>
          <div className="stack">
          <p>The project and its layout go for good{deleting.visibility !== "private" ? ", and its link stops working" : ""}. Your uploaded pictures stay in this browser.</p>
          {remove.error && <ErrorText error={remove.error} small />}
          <ActionBar align="end">
            <Button variant="quiet" onClick={() => setDeleting(null)}>
              Keep it
            </Button>
            <Button variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate(deleting.id)}>
              Delete
            </Button>
          </ActionBar>
          </div>
        </Dialog>
      )}
    </main>
  );
}
