// `/print/:id`: one print project. Cards on the left, the sheets as they'll print in the middle,
// the layout on the right; every change saves a moment later and can be undone.
import { cleanSettings, grid, paginate, type ImageRef, type PrintCard, type PrintProject, type PrintSettings } from "@yama/core/print";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { ApiError } from "../api";
import { ActionBar, BackLink, Button, EmptyState, ErrorText, Loading, PageHeader, Pager, Segmented, StatusPill } from "../components/ui";
import { defaultsKey, getDefaults, searchMpc } from "./api";
import { ArtPicker, seedMpc, type Target } from "./ArtPicker";
import { addCards, CardsPanel, deckLines } from "./CardsPanel";
import { ExportDialog } from "./ExportDialog";
import { sourceLine } from "./images";
import { LayoutPanel } from "./LayoutPanel";
import { PrintImage } from "./PrintImage";
import { ShareDialog } from "./ShareDialog";
import { SheetPreview } from "./SheetPreview";
import { useProjectEditor, type SaveState } from "./useProject";
import "./print.css";

const SAVE_WORDS: Record<SaveState, string> = {
  saved: "Saved",
  waiting: "Saving soon",
  saving: "Saving…",
  error: "Not saved",
  conflict: "Changed elsewhere",
};

const VISIBILITY: Record<string, string> = { private: "Private", link: "Shared by link", public: "Public" };

/** The route: one editor per project, so nothing of one project's editing carries over to the next. */
export function PrintBuilder() {
  const { id = "" } = useParams();
  return <Builder key={id} id={id} />;
}

function Builder({ id }: { id: string }) {
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const ed = useProjectEditor(id);
  const defaults = useQuery({ queryKey: defaultsKey, queryFn: ({ signal }) => getDefaults(signal), staleTime: 5 * 60_000 });
  const [side, setSide] = useState<"front" | "back">("front");
  const [sheet, setSheet] = useState(0);
  const [picking, setPicking] = useState<Target | null>(null);
  const [exporting, setExporting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [deckBusy, setDeckBusy] = useState<unknown>(null);
  const project = ed.project;
  const qc = useQueryClient();

  // Once a project opens, one MPC Autofill search for all its names, so changing a picture shows
  // the choices at once (searches are limited per account; the server keeps answers for a day).
  const seeded = useRef(false);
  useEffect(() => {
    if (!project || seeded.current || !project.cards.length) return;
    seeded.current = true;
    const cards = new Set<string>();
    const tokens = new Set<string>();
    for (const c of project.cards) {
      (c.token ? tokens : cards).add(c.name);
      if (c.backName) (c.token ? tokens : cards).add(c.backName);
    }
    void searchMpc([...cards], [...tokens], true)
      .then((a) => seedMpc(qc, a))
      .catch(() => undefined);
  }, [project, qc]);

  // `?deck=<id>` (Print proxies on a deck's page): add that deck's cards once.
  const deckId = search.get("deck");
  const adding = useRef(false);
  useEffect(() => {
    if (!project || !deckId || adding.current) return;
    adding.current = true;
    setDeckBusy(true);
    void (async () => {
      try {
        seeded.current = true;
        await addCards(ed.change, project, await deckLines(deckId), qc);
        setDeckBusy(null);
      } catch (e) {
        setDeckBusy(e);
      } finally {
        const next = new URLSearchParams(search);
        next.delete("deck");
        setSearch(next, { replace: true });
      }
    })();
  }, [project, deckId, ed.change, search, setSearch, qc]);

  // Undo and redo from the keyboard, outside text fields (they keep their own).
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z" || (t && (t.closest("input, textarea, select") || t.isContentEditable))) return;
      e.preventDefault();
      if (e.shiftKey) ed.redo();
      else ed.undo();
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [ed]);

  if (ed.query.isPending) return <Loading page>Loading the project…</Loading>;
  if (ed.query.error) {
    const missing = ed.query.error instanceof ApiError && ed.query.error.status === 404;
    return (
      <main className="page">
        <BackLink to="/print" label="Back to print projects" text="Print proxies" />
        {missing ? <EmptyState variant="panel" title="No such project">It may have been deleted, or it belongs to another account.</EmptyState> : <ErrorText error={ed.query.error} retry={() => void ed.query.refetch()} />}
      </main>
    );
  }
  if (!project || !ed.head) return <Loading page>Loading the project…</Loading>;

  const s = project.settings;
  const g = grid(s);
  const pages = paginate(project.cards, s, g);
  const page = Math.min(sheet, Math.max(0, pages.length - 1));
  const placed = pages[page] ?? [];
  const set = (f: (x: PrintSettings) => PrintSettings, group?: string) => ed.change((p) => ({ ...p, settings: cleanSettings(f(p.settings)) }), group ?? null);
  const savedDefaults = defaults.data?.settings ? cleanSettings(defaults.data.settings) : null;
  const hasUploads = project.cards.some((c) => c.front?.src === "upload" || c.back?.src === "upload") || project.back?.src === "upload";

  const pick = (image: ImageRef | null, everyLine: boolean) => {
    if (!picking) return;
    if (picking.kind === "back") return ed.change((p) => ({ ...p, back: image }));
    const { card, face } = picking;
    ed.change((p) => ({
      ...p,
      cards: p.cards.map((c) => {
        // Every line of the card: by its name, and for a back face by that face's name (a plain
        // card's own back goes on the other lines of that card only, never on every plain card).
        const same = c.id === card.id || (everyLine && (face === "front" || !card.backName ? c.name === card.name && (face === "front" || !c.backName) : c.backName === card.backName));
        if (!same) return c;
        return face === "front" ? { ...c, front: image } : { ...c, back: image };
      }),
    }));
  };
  const onPick = (card: PrintCard, face: "front" | "back") => setPicking({ kind: "face", card, face });
  // On the backs: a double-faced card's back face, a card's own back, or else the card back.
  const onPickSheet = (card: PrintCard, face: "front" | "back") =>
    face === "front" || card.backName || card.back ? onPick(card, face) : setPicking({ kind: "back", current: project.back });

  return (
    <main className="page pp-builder">
      <BackLink to="/print" label="Back to print projects" text="Print proxies" />
      <PageHeader
        title={
          <input
            className="pp-name"
            aria-label="Project name"
            value={project.name}
            maxLength={200}
            onChange={(e) => ed.change((p: PrintProject) => ({ ...p, name: e.target.value || " " }), "name")}
            onBlur={() => project.name.trim() || ed.change((p) => ({ ...p, name: "Untitled proxies" }))}
          />
        }
        sub={
          <p className="small dim pp-status" role="status">
            {SAVE_WORDS[ed.save]}. {VISIBILITY[ed.head.visibility]}. {project.cards.reduce((n, c) => n + c.count, 0)} cards.
          </p>
        }
        actions={
          <ActionBar>
            <Button variant="quiet" size="small" disabled={!ed.canUndo} onClick={ed.undo} title="Undo (Ctrl or Cmd Z)">
              Undo
            </Button>
            <Button variant="quiet" size="small" disabled={!ed.canRedo} onClick={ed.redo} title="Redo (Shift Ctrl or Cmd Z)">
              Redo
            </Button>
            <Button onClick={() => setSharing(true)}>Share</Button>
            <Button variant="primary" disabled={!project.cards.length} onClick={() => setExporting(true)}>
              Print
            </Button>
          </ActionBar>
        }
      />
      {ed.save === "conflict" && (
        <div className="pp-banner" role="alert">
          <span>
            <StatusPill tone="warn">Check</StatusPill> This project was changed in another tab or on another device since this copy loaded.
          </span>
          <ActionBar>
            <Button size="small" onClick={() => void ed.takeSaved()}>
              Load that version
            </Button>
            <Button size="small" variant="quiet" onClick={() => void ed.keepMine()}>
              Keep this one
            </Button>
          </ActionBar>
        </div>
      )}
      {ed.save === "error" && (
        <div className="pp-banner">
          <ErrorText error={ed.saveError} retry={() => void ed.retrySave()} small />
        </div>
      )}
      {deckBusy === true && <Loading small>Adding the deck's cards and finding their pictures…</Loading>}
      {!!deckBusy && deckBusy !== true && <ErrorText error={deckBusy} small />}

      <div className="pp-workspace">
        <div className="pp-side">
          <section className="pp-panel pp-panel-cards" aria-label="Cards">
            <CardsPanel project={project} change={ed.change} onPick={onPick} />
            <div className="pp-back">
              <Button className="pp-line-pic" onClick={() => setPicking({ kind: "back", current: project.back })} title="Change the card back">
                <PrintImage image={project.back} name="Card back" />
              </Button>
              <span className="pp-line-text">
                <b>Card back</b>
                <span className="small dim">{project.back ? sourceLine(project.back) : "None: fronts only"}</span>
              </span>
            </div>
          </section>

          <section className="pp-panel pp-panel-layout" aria-label="Layout">
            <LayoutPanel settings={s} set={set} savedDefaults={savedDefaults} />
          </section>
        </div>

        <section className="pp-panel pp-panel-sheets" aria-label="Sheets">
          <div className="pp-sheet-bar">
            <Segmented label="Side" value={side} options={[["front", "Fronts"], ["back", "Backs"]]} onChange={setSide} compact />
            {pages.length > 1 && <Pager label="Sheets" page={page + 1} pages={pages.length} onPrevious={page > 0 ? () => setSheet(page - 1) : undefined} onNext={page < pages.length - 1 ? () => setSheet(page + 1) : undefined} />}
          </div>
          {g.problem ? (
            <EmptyState variant="boxed">{g.problem}</EmptyState>
          ) : (
            <SheetPreview project={project} placed={placed} side={side} onPick={onPickSheet} label={`Sheet ${page + 1} of ${Math.max(1, pages.length)}, ${side === "front" ? "fronts" : "backs, as they print"}`} />
          )}
          {side === "back" && <p className="small dim">The backs are mirrored here as they print, so each lands behind its front.</p>}
        </section>

      </div>

      {picking && <ArtPicker target={picking} onPick={pick} onClose={() => setPicking(null)} />}
      {exporting && <ExportDialog project={project} onClose={() => setExporting(false)} />}
      {sharing && <ShareDialog head={ed.head} hasUploads={hasUploads} onClose={() => setSharing(false)} />}
      <p className="small dim pp-credit">
        Pictures from <a href="https://mpcfill.com" rel="noreferrer" target="_blank">MPC Autofill</a>, a community index of print-ready card images (most rebuilt from clean frames and art, each named with its maker), and Scryfall. Yama stores none
        of them. Proxies are for playing, not for selling. <Button variant="quiet" size="small" onClick={() => navigate("/print")}>All projects</Button>
      </p>
    </main>
  );
}
