// `/print/:id`: one print project. On a laptop or desktop, a viewport-locked workbench with no
// outer page scroll: cards on the left, the exact PDF sheet preview in the middle, and five
// focused layout tabs on the right; every change saves a moment later and can be undone.
import { fmtDate } from "@yama/core";
import type { MpcImage } from "@yama/core/plan";
import {
  applyMix,
  backsTurned,
  buildReprint,
  cleanSettings,
  DEFAULT_SETTINGS,
  clearReprints,
  feedGuide,
  feedWords,
  formatPageRange,
  grid,
  isPlacedReprint,
  isSheetMarkedReprint,
  isTwoSidedDfc,
  markSheetReprint,
  MAX_CARDS,
  mixLines,
  ownWhatChanged,
  paginate,
  placedKey,
  printProblem,
  reprintCounts,
  settingForBack,
  sheetFill,
  togglePlacedReprint,
  turnedToPortrait,
  upToDate,
  type ImageRef,
  type Placed,
  type PrintCard,
  type PrintProject,
  type PrintSettings,
} from "@yama/core/print";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { api, ApiError, type DeckView } from "../api";
import { HelpPopover } from "../components/HelpPopover";
import { SITE_FOOT } from "../components/siteFrame";
import { ActionBar, BackLink, Button, EmptyState, ErrorText, Loading, PageHeader, Pager, Segmented, StatusPill } from "../components/ui";
import { UnsavedPrompt } from "../unsaved";
import { defaultsKey, getDefaults, listLog, listProfiles, logKey, patchProfile, profilesKey, projectKey, projectsKey, putDefaults, searchMpc, setStatus, type ProjectFull, type Status } from "./api";
import { ArtPicker, mpcKey, seedMpc, type Target } from "./ArtPicker";
import { BatchDialog } from "./BatchDialog";
import { addCards, CardsPanel, deckLines } from "./CardsPanel";
import { ExportDialog } from "./ExportDialog";
import { stampPass, swappedFaces, unlookedFaces, withStampPass } from "./fill";
import { sourceLine } from "./images";
import { LayoutPanel, type LayoutTab } from "./LayoutPanel";
import { PrintImage } from "./PrintImage";
import { ReprintDialog } from "./ReprintDialog";
import { ShareDialog } from "./ShareDialog";
import { SheetPreview } from "./SheetPreview";
import { useProjectEditor, type SaveState } from "./useProject";
import { ZoomButton, ZoomDialog } from "./Zoom";
import "./print.css";

const SAVE_WORDS: Record<SaveState, string> = {
  saved: "Saved",
  waiting: "Not saved yet",
  saving: "Saving…",
  error: "Not saved",
  conflict: "Changed elsewhere",
};

const VISIBILITY: Record<string, string> = { private: "Private", link: "Link only", public: "Public" };

/** The sheet's zooms: the whole sheet in the window, then closer (scrolled). */
const SHEET_ZOOMS: [number, string][] = [
  [1, "Fit"],
  [1.5, "1.5×"],
  [2, "2×"],
  [3, "3×"],
];

/** Width (px) at which Cards, Sheets and Layout sit side by side in three panes. */
const WIDE_BUILDER_PX = 1060;

/** Which side panels are shown, kept on this device (Bryan, 8 Dec 2026: "I want to collapse the main section easily"). */
const PANELS_KEY = "yama.print.panels";
type Panels = { cards: boolean; layout: boolean };
function storedPanels(): Panels {
  try {
    const v = JSON.parse(localStorage.getItem(PANELS_KEY) ?? "null") as Partial<Panels> | null;
    return { cards: v?.cards !== false, layout: v?.layout !== false };
  } catch {
    return { cards: true, layout: true };
  }
}
function keepPanels(p: Panels) {
  try {
    localStorage.setItem(PANELS_KEY, JSON.stringify(p));
  } catch {
    // Storage blocked: the choice lasts this visit.
  }
}

/** A side panel's fixed heading: its name and Hide, sitting above the scrollable body. */
function PanelHead({ title, onHide }: { title: string; onHide: () => void }) {
  return (
    <div className="pp-panel-head">
      <h2 className="pp-panel-title">{title}</h2>
      <Button size="small" variant="quiet" onClick={onHide} title={`Hide the ${title.toLowerCase()} panel; the sheet takes its room`}>
        Hide
      </Button>
    </div>
  );
}

/** The route: one editor per project, so nothing of one project's editing carries over to the next. */
export function PrintBuilder() {
  const { id = "" } = useParams();
  return <Builder key={id} id={id} />;
}

function Builder({ id }: { id: string }) {
  const [search, setSearch] = useSearchParams();
  const ed = useProjectEditor(id);
  const [side, setSide] = useState<"front" | "back">("front");
  const [sheet, setSheet] = useState(0);
  const [reprintSheet, setReprintSheet] = useState(0);
  const [sheetView, setSheetView] = useState<"all" | "reprint">("all");
  const [pickReprint, setPickReprint] = useState(false);
  const [picking, setPicking] = useState<Target | null>(null);
  const [exporting, setExporting] = useState<false | "all" | "reprint">(false);
  const [sharing, setSharing] = useState(false);
  const [moving, setMoving] = useState(false);
  const [batching, setBatching] = useState(false);
  const [panels, setPanels] = useState<Panels>(storedPanels);
  const [narrowPane, setNarrowPane] = useState<"cards" | "layout">("cards");
  const [narrowHidden, setNarrowHidden] = useState(false);
  const [layoutTab, setLayoutTab] = useState<LayoutTab>("sheet");
  const [wide, setWide] = useState(true);
  const builderRef = useRef<HTMLElement>(null);
  const showPanel = (k: keyof Panels, on: boolean) =>
    setPanels((p) => {
      const next = { ...p, [k]: on };
      keepPanels(next);
      return next;
    });
  const [sheetZoom, setSheetZoom] = useState(1);
  const [lookBack, setLookBack] = useState(false);
  const [backNote, setBackNote] = useState<string | null>(null);
  const [backError, setBackError] = useState<unknown>(null);
  const [deckBusy, setDeckBusy] = useState<unknown>(null);
  const project = ed.project;
  const qc = useQueryClient();
  const [ready, setReady] = useState(false);

  // Switch between three side-by-side panes and a tabbed side pane by the builder's own width,
  // so toggling the laptop rail switches cleanly without burying Layout under 100 cards.
  useLayoutEffect(() => {
    const el = builderRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const sync = (w: number) => {
      if (w > 0) setWide(w >= WIDE_BUILDER_PX);
    };
    sync(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      sync(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [!!project]);

  // Once a project opens, one MPC Autofill search for all its names, so changing a picture shows
  // the choices at once and the holo stamp pass has others to offer (searches are limited per
  // account; the server keeps answers for a day). A card named after an uploaded file isn't
  // searched: its name is a file name, which may say anything.
  const seeded = useRef(false);
  useEffect(() => {
    if (!project || seeded.current) return;
    seeded.current = true;
    const cards = new Set<string>();
    const tokens = new Set<string>();
    for (const c of project.cards) {
      if (c.nameFromFile) continue;
      if (c.front?.src === "custom" && !c.oracleId) continue;
      (c.token ? tokens : cards).add(c.name);
      if (c.backName) (c.token ? tokens : cards).add(c.backName);
    }
    if (!cards.size && !tokens.size) return setReady(true);
    void searchMpc([...cards], [...tokens], true)
      .then((a) => seedMpc(qc, a))
      .catch(() => undefined)
      .finally(() => setReady(true));
  }, [project, qc]);

  // The holo stamp pass: every MPC Autofill picture Yama picked is looked at once (a small copy,
  // in this browser), and when the project avoids stamps, one that has one gives way to the best
  // without (as sharp, or a step down). One undo step.
  const [stampNote, setStampNote] = useState<string | null>(null);
  const passing = useRef(false);
  /** The project changed while a pass ran: look again when it ends (cards added meanwhile). */
  const again = useRef(false);
  const [rerun, setRerun] = useState(0);
  const now = useRef(project);
  now.current = project;
  /** Faces the pass has looked at this visit, by "line:face:image": never swapped twice (an undone swap stays undone). */
  const looked = useRef(new Set<string>());
  // Stopped when the page goes (made in the effect, so a remount gets a fresh one).
  const stopPass = useRef<AbortController | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    stopPass.current = stop;
    return () => stop.abort();
  }, []);
  useEffect(() => {
    if (!project || !ready) return;
    if (passing.current) {
      again.current = true;
      return;
    }
    const faces = unlookedFaces(project);
    if (!faces.length) return;
    passing.current = true;
    const was = new Map(faces.map((f) => [`${f.line}:${f.face}`, f.ref.id]));
    const signal = stopPass.current?.signal;
    void stampPass(project, (name, token) => qc.getQueryData<MpcImage[]>(mpcKey(name, token)), (done, total) => setStampNote(total > 3 && done < total ? `Looking for holo stamps: ${done} of ${total}` : null), signal)
      .then((found) => {
        if (signal?.aborted) return;
        // A face looked at before keeps its picture: only its stamp is recorded.
        for (const f of faces) {
          const key = `${f.line}:${f.face}`;
          const got = found.get(key);
          if (got && got.pick.id !== f.ref.id && looked.current.has(`${key}:${f.ref.id}`)) found.set(key, { ...got, pick: { ...f.ref, stamp: got.stamp } });
          looked.current.add(`${key}:${f.ref.id}`);
        }
        // Swaps counted against the project as it is now (a face changed meanwhile is left alone).
        const live = now.current;
        const after = live ? withStampPass(live, found, was) : null;
        const swapped = live && after ? swappedFaces(live, after) : 0;
        // A swap is an undo step; learning that pictures have no stamp isn't.
        ed.change((p) => withStampPass(p, found, was), swapped ? "stamps" : null, { quiet: !swapped });
        setStampNote(swapped ? `Swapped ${swapped} ${swapped === 1 ? "picture" : "pictures"} with a holo stamp for ${swapped === 1 ? "one" : "ones"} without (Undo puts them back).` : null);
      })
      .catch(() => setStampNote(null))
      .finally(() => {
        passing.current = false;
        if (again.current) {
          again.current = false;
          setRerun((n) => n + 1);
        }
      });
  }, [project, ready, qc, ed, rerun]);

  const status = useMutation({
    mutationFn: (s: Status) => setStatus(id, s),
    onSuccess: (r) => {
      qc.setQueryData<ProjectFull>(projectKey(id), (old) => (old ? { ...old, status: r.status, done_at: r.done_at } : old));
      void qc.invalidateQueries({ queryKey: projectsKey });
    },
  });
  const log = useQuery({ queryKey: logKey(id), queryFn: ({ signal }) => listLog(id, signal), staleTime: 60_000 });
  const deckName = useQuery({
    queryKey: ["deck", ed.head?.deck_id ?? "none", "name"],
    queryFn: ({ signal }) => api<DeckView>(`/api/decks/${encodeURIComponent(ed.head!.deck_id!)}`, { signal }).then((d) => d.name),
    enabled: !!ed.head?.deck_id,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const [title, setTitle] = useState<string | null>(null);

  // Leaving with a change not saved yet: save it, then go. If it can't be saved, the prompt asks
  // (the save's error shows it); if it's still changing, the way out is dropped, to try again.
  const asking = ed.guard.asking;
  useEffect(() => {
    if (!asking || ed.save === "error" || ed.save === "conflict") return;
    let live = true;
    void ed.saveNow().then((ok) => {
      if (!live) return;
      if (ok) ed.guard.leave();
      else if (!ed.saveFailed()) ed.guard.stay();
    });
    return () => {
      live = false;
    };
    // Once each time leaving is asked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asking]);
  const printed = log.data?.printed ?? 0;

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
        setReady(true);
        const next = new URLSearchParams(search);
        next.delete("deck");
        setSearch(next, { replace: true });
      }
    })();
  }, [project, deckId, ed.change, search, setSearch, qc]);

  // The numbers it follows are its profile's as they are now: measured again, in Calibrate or by
  // Claude, they change here too, saved without an undo step of their own.
  const profiles = useQuery({ queryKey: profilesKey, queryFn: ({ signal }) => listProfiles(signal), staleTime: 60_000 });
  const settingsNow = project?.settings;
  useEffect(() => {
    const p = settingsNow && profiles.data?.profiles.find((x) => x.id === settingsNow.profileId);
    if (!p) return;
    const kept = cleanSettings(p.settings);
    if (upToDate(settingsNow, p, kept) === settingsNow) return;
    ed.change((x) => (x.settings.profileId === p.id ? { ...x, settings: upToDate(x.settings, p, kept) } : x), null, { quiet: true });
  }, [settingsNow, profiles.data, ed.change]);

  // Undo and redo from the keyboard, outside text fields (they keep their own) and the picture
  // picker, which holds changes not in the project yet.
  const pickerOpen = !!picking;
  useEffect(() => {
    if (pickerOpen) return;
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const key = e.key.toLowerCase();
      if (!(e.metaKey || e.ctrlKey) || (key !== "z" && key !== "y") || (t && (t.closest("input, textarea, select") || t.isContentEditable))) return;
      e.preventDefault();
      // Shift Z, or Windows' Ctrl Y, redoes.
      if (e.shiftKey || key === "y") ed.redo();
      else ed.undo();
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [ed, pickerOpen]);

  const reprintSlotsCount = project ? reprintCounts(project).slots : 0;
  useEffect(() => {
    if (reprintSlotsCount === 0) {
      setSheetView("all");
      setReprintSheet(0);
    }
  }, [reprintSlotsCount]);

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
  const reprintSummary = reprintCounts(project);
  const reprint = reprintSummary.slots > 0 ? buildReprint(project) : null;
  const reprintPages = reprint ? paginate(reprint.project.cards, reprint.project.settings, g) : [];
  const activeSheetView = sheetView === "reprint" && reprint ? "reprint" : "all";
  const activePages = activeSheetView === "reprint" ? reprintPages : pages;
  const activePage = Math.min(activeSheetView === "reprint" ? reprintSheet : page, Math.max(0, activePages.length - 1));
  const activePlaced = activePages[activePage] ?? [];
  const activeSettings = activeSheetView === "reprint" && reprint ? reprint.project.settings : s;
  const setActivePage = (n: number) => (activeSheetView === "reprint" ? setReprintSheet(n) : setSheet(n));
  const markedOnSheet =
    activeSheetView === "all" && reprintSummary.slots > 0 ? new Set(placed.filter((pl) => isPlacedReprint(pl, s)).map(placedKey)) : undefined;
  const sheetAllMarked = activeSheetView === "all" && isSheetMarkedReprint(placed, s);
  const totalCopies = project.cards.reduce((n, c) => n + c.count, 0);
  // A reprint project says what its sheet still has room for.
  const fill = project.forReprints ? sheetFill(project) : null;
  const spotsFree = fill?.sheets ? fill.holds - fill.last : 0;
  const dfcCopies = project.cards.reduce((n, c) => n + (c.backName ? c.count : 0), 0);
  const twoSidedSheetIndices: number[] = [];
  for (let idx = 0; idx < activePages.length; idx++) {
    if (activePages[idx]!.some((pl) => isTwoSidedDfc(pl, activeSettings))) twoSidedSheetIndices.push(idx);
  }
  const currentTwoSided = activePlaced.filter((pl) => isTwoSidedDfc(pl, activeSettings)).length;
  const currentSleeve = activePlaced.filter((pl) => !!pl.sleeveCopy).length;
  const allTwoSidedOnSheet = activePlaced.length > 0 && currentTwoSided === activePlaced.length;
  const portraitPdf = turnedToPortrait(g, s);
  const sheetRatio = portraitPdf ? g.pageH / g.pageW : g.pageW / g.pageH;
  const guide = !g.problem ? feedGuide(g, s, `PAGE ${2 * Math.max(1, activePages.length)}: ${feedWords(s)}`) : null;
  const set = (f: (x: PrintSettings) => PrintSettings, group?: string) => ed.change((p) => ({ ...p, settings: ownWhatChanged(p.settings, cleanSettings(f(p.settings))) }), group ?? null);
  const hasUploads =
    project.cards.some((c) => c.front?.src === "upload" || c.front?.src === "custom" || c.back?.src === "upload" || c.back?.src === "custom") ||
    project.back?.src === "upload" ||
    project.back?.src === "custom";

  const pick = (image: ImageRef | null, everyLine: boolean) => {
    if (!picking) return;
    if (picking.kind === "back") {
      // "New projects start with the back I pick": into the project's settings, and the default
      // profile's. An upload stays in one browser, so it can't be one: the default stays as it was.
      if (everyLine && image?.src === "upload") {
        setBackError(null);
        setBackNote("An uploaded back stays in this browser, so it can't be the one new projects start with: your default is unchanged.");
        return ed.change((p) => ({ ...p, back: image }));
      }
      const cardBack = everyLine ? settingForBack(image) : undefined;
      ed.change((p) => ({ ...p, back: image, ...(cardBack !== undefined ? { settings: { ...p.settings, cardBack } } : {}) }));
      if (cardBack !== undefined) void makeDefaultBack(cardBack);
      return;
    }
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
  const onPick = (card: PrintCard, face: "front" | "back", mix = false) => setPicking({ kind: "face", card, face, mix });
  const mixing = picking?.kind === "face" && picking.face === "front" ? picking.card : null;
  /** The card back new projects start with, saved in the default profile (made as "My defaults" when there's none). */
  const makeDefaultBack = async (cardBack: string | null) => {
    try {
      const d = await getDefaults();
      // With no profile yet this makes one: the double-faced settings are named, as leaving them
      // out means a saved profile's older ones.
      const { dfcBacks, dfcOwnSheet } = DEFAULT_SETTINGS;
      const profileId = (d.settings as Partial<PrintSettings> | null)?.profileId;
      // Only the back: its other settings, and its numbers, are the server's.
      if (profileId) await patchProfile(profileId, { cardBack });
      else await putDefaults({ ...((d.settings as object | null) ?? { dfcBacks, dfcOwnSheet }), cardBack });
      void qc.invalidateQueries({ queryKey: profilesKey });
      void qc.invalidateQueries({ queryKey: defaultsKey });
      setBackNote(cardBack ? "New projects will start with this card back." : "New projects will start with MPC Autofill's first card back.");
    } catch (e) {
      setBackNote(null);
      setBackError(e);
    }
  };
  // On the backs: a double-faced card's back face, a card's own back, or else the card back.
  const onPickSheet = (card: PrintCard, face: "front" | "back" | "cardBack") => (face === "cardBack" ? setPicking({ kind: "back", current: project.back }) : onPick(card, face));
  const onPickReprintSheet = (card: PrintCard, face: "front" | "back" | "cardBack") => {
    if (face === "cardBack") return setPicking({ kind: "back", current: project.back });
    const src = reprint?.sources.get(card.id);
    const orig = project.cards.find((c) => c.id === (src?.cardId ?? card.id));
    if (!orig) return;
    onPick(orig, face);
  };
  const onToggleSheetReprint = (pl: Placed) =>
    ed.change((p) => ({ ...p, cards: p.cards.map((c) => (c.id === pl.card.id ? togglePlacedReprint(c, pl, p.settings) : c)) }));

  const cardsBody = (
    <div className="pp-panel-body pp-cards-body">
      {/* The card back first, so it isn't below a hundred cards. */}
      <div className="pp-back">
        <span className="pp-line-pics">
          <span className="pp-line-pic-wrap">
            <Button className="pp-line-pic" onClick={() => setPicking({ kind: "back", current: project.back })} title="Change the card back">
              <PrintImage image={project.back} name="Card back" />
            </Button>
            {project.back && <ZoomButton name="the card back" onClick={() => setLookBack(true)} className="is-small" />}
          </span>
        </span>
        <span className="pp-line-text">
          <b>Card back</b>
          <span className="small dim">{project.back ? sourceLine(project.back) : "None: backs print blank"}</span>
          {backNote && (
            <span className="small" role="status">
              {backNote}
            </span>
          )}
          {!!backError && <ErrorText error={backError} small />}
        </span>
      </div>
      <CardsPanel project={project} change={ed.change} onPick={onPick} onPrintReprints={() => setExporting("reprint")} onMoveReprints={() => setMoving(true)} />
    </div>
  );

  const sheetsPanel = (
    <section className="pp-panel pp-panel-sheets" aria-label="Sheets" style={{ "--pp-ratio": sheetRatio, "--pp-sheet-zoom": sheetZoom } as CSSProperties}>
      <div className="pp-sheet-bar">
        <span className="help-heading">
          <Segmented label="Side" value={side} options={[["front", "Fronts"], ["back", "Backs"]]} onChange={setSide} compact />
          {side === "back" && (
            <HelpPopover label="Backs on the sheet">
              <p>
                The backs are mirrored here as they print, so each lands behind its front
                {backsTurned(g) ? ", and upside down: turning the sheet over its edge turns them the right way up" : ""}.
              </p>
              {guide && (
                <p>
                  <b>{guide.headline}.</b> {guide.detail}
                </p>
              )}
            </HelpPopover>
          )}
        </span>
        {reprint && (
          <Segmented
            label="Sheet view"
            value={activeSheetView}
            options={[
              ["all", `All (${pages.length})`],
              ["reprint", `Reprints (${reprintPages.length})`],
            ]}
            onChange={(v) => {
              setSheetView(v);
              if (v === "reprint") setPickReprint(false);
            }}
            compact
          />
        )}
        {activeSheetView === "all" && project.cards.length > 0 && (
          <Button
            size="small"
            variant={pickReprint ? "outline" : "quiet"}
            aria-pressed={pickReprint}
            onClick={() => setPickReprint((v) => !v)}
            title="Click cards on the sheet to mark or unmark them for reprint"
          >
            {pickReprint ? "Picking reprints" : "Pick to reprint"}
          </Button>
        )}
        <Segmented label="Zoom" value={sheetZoom} options={SHEET_ZOOMS} onChange={setSheetZoom} compact />
        {activePages.length > 1 && (
          <Pager
            label="Sheets"
            page={activePage + 1}
            pages={activePages.length}
            onPrevious={activePage > 0 ? () => setActivePage(activePage - 1) : undefined}
            onNext={activePage < activePages.length - 1 ? () => setActivePage(activePage + 1) : undefined}
          />
        )}
      </div>
      {activeSheetView === "all" && pickReprint && (
        <div className="pp-sheet-reprint-bar small">
          <span>
            <StatusPill tone="warn">Pick to reprint</StatusPill> Click cards on this sheet to mark them for reprint
            {reprintSummary.slots > 0 ? ` (${reprintSummary.slots} marked)` : ""}.
          </span>
          <ActionBar>
            <Button
              size="small"
              variant="quiet"
              disabled={!placed.length || sheetAllMarked}
              onClick={() => ed.change((p) => ({ ...p, cards: markSheetReprint(p.cards, placed, p.settings) }))}
            >
              {sheetAllMarked ? "Whole sheet marked" : "Mark whole sheet"}
            </Button>
            {reprint && (
              <Button
                size="small"
                variant="quiet"
                onClick={() => {
                  setPickReprint(false);
                  setSheetView("reprint");
                }}
              >
                Preview reprints
              </Button>
            )}
            <Button size="small" variant="quiet" onClick={() => setPickReprint(false)}>
              Done
            </Button>
          </ActionBar>
        </div>
      )}
      {activeSheetView === "reprint" && reprint && (
        <div className="pp-sheet-reprint-bar small">
          <span>
            <StatusPill tone="warn">Reprint sheets</StatusPill> {reprintSummary.slots} {reprintSummary.slots === 1 ? "card" : "cards"} packed onto {reprintPages.length}{" "}
            {reprintPages.length === 1 ? "sheet" : "sheets"} (original sheets unchanged).
          </span>
          <ActionBar>
            <Button size="small" variant="primary" onClick={() => setExporting("reprint")}>
              Print reprints
            </Button>
            <Button size="small" onClick={() => setMoving(true)} title="Put them on a sheet with cards to reprint from other projects">
              Add to a reprint project
            </Button>
            <Button
              size="small"
              variant="quiet"
              onClick={() => {
                setSheetView("all");
                setReprintSheet(0);
                ed.change((p) => ({ ...p, cards: clearReprints(p.cards) }));
              }}
            >
              Clear
            </Button>
          </ActionBar>
        </div>
      )}
      {side === "back" && guide && <p className="small dim pp-sheet-cue">{guide.headline}</p>}
      {dfcCopies > 0 && s.dfcBacks !== "beside" && (allTwoSidedOnSheet || currentTwoSided > 0 || twoSidedSheetIndices.length > 0) && (
        <div className="pp-sheet-dfc-bar small">
          {allTwoSidedOnSheet ? (
            <span>
              <StatusPill tone="good">Two-sided sheet</StatusPill>{" "}
              {currentTwoSided === 1 ? "1 card prints its back face on the back." : `All ${currentTwoSided} cards print their back faces on the back.`}
            </span>
          ) : currentTwoSided > 0 ? (
            <>
              <span>
                <StatusPill>Two-sided</StatusPill> {currentTwoSided} of {activePlaced.length} {activePlaced.length === 1 ? "card prints" : "cards print"} a back face on the back
                {currentSleeve > 0 ? ` (${currentSleeve} deck-front ${currentSleeve === 1 ? "copy uses" : "copies use"} regular back)` : ""}.
              </span>
              {!s.dfcOwnSheet && activeSheetView === "all" && (
                <Button size="small" variant="quiet" onClick={() => set((x) => ({ ...x, dfcOwnSheet: true }), "dfcOwnSheet")}>
                  Move to own sheet
                </Button>
              )}
            </>
          ) : twoSidedSheetIndices.length > 0 ? (
            <>
              <span className="dim">
                Regular backs only on this sheet{currentSleeve > 0 ? ` (includes ${currentSleeve} deck-front ${currentSleeve === 1 ? "copy" : "copies"})` : ""}.
              </span>
              <Button size="small" variant="quiet" onClick={() => setActivePage(twoSidedSheetIndices[0]!)}>
                Two-sided {twoSidedSheetIndices.length === 1 ? `sheet (${twoSidedSheetIndices[0]! + 1})` : `sheets (${formatPageRange(twoSidedSheetIndices)})`}
              </Button>
            </>
          ) : null}
        </div>
      )}
      {printProblem(g, side === "front" ? "fronts" : "backs") ? (
        <div className="pp-page-stage">
          <EmptyState variant="boxed">{printProblem(g, side === "front" ? "fronts" : "backs")}</EmptyState>
        </div>
      ) : (
        <div className={["pp-page-stage", sheetZoom > 1 && "is-zoomed"].filter(Boolean).join(" ")}>
          <SheetPreview
            project={activeSheetView === "reprint" && reprint ? reprint.project : project}
            placed={activePlaced}
            side={side}
            sheet={activePage}
            total={Math.max(1, activePages.length)}
            onPick={activeSheetView === "reprint" ? onPickReprintSheet : pickReprint ? undefined : onPickSheet}
            onToggleReprint={activeSheetView === "all" && pickReprint ? onToggleSheetReprint : undefined}
            markedKeys={markedOnSheet}
            size={sheetZoom > 1 ? "large" : "small"}
            label={`${activeSheetView === "reprint" ? "Reprint sheet" : "Sheet"} ${activePage + 1} of ${Math.max(1, activePages.length)}, ${side === "front" ? "fronts" : "backs, as they print"}`}
          />
        </div>
      )}
    </section>
  );

  return (
    <main ref={builderRef} className="page pp-builder">
      <div className="pp-top">
        <BackLink to="/print" label="Back to print projects" text="Print proxies" />
        <PageHeader
          title={
            <input
              className="pp-name"
              aria-label="Project name"
              value={title ?? project.name}
              maxLength={200}
              onChange={(e) => {
                setTitle(e.target.value);
                const name = e.target.value.trim();
                if (name) ed.change((p: PrintProject) => ({ ...p, name }), "name");
              }}
              onBlur={() => setTitle(null)}
            />
          }
          sub={
            <p className="small dim pp-status" role="status">
              {SAVE_WORDS[ed.save]}. {VISIBILITY[ed.head.visibility]}. {totalCopies} {totalCopies === 1 ? "card" : "cards"}{spotsFree > 0 ? `, ${spotsFree} ${spotsFree === 1 ? "spot" : "spots"} free` : ""}.
              {deckName.data ? (
                <>
                  {" "}
                  Made from <Link to={`/decks/${ed.head.deck_id}`}>{deckName.data}</Link>.
                </>
              ) : null}
              {printed && log.data?.last_printed ? (
                <>
                  {" "}
                  <Link to="/print/log">
                    Printed {printed} {printed === 1 ? "time" : "times"}
                  </Link>
                  , last {fmtDate(log.data.last_printed)}.
                </>
              ) : null}
            </p>
          }
          actions={
            <ActionBar>
              <Segmented
                label="Status"
                value={(status.data?.status ?? ed.head.status) as Status}
                options={[
                  ["in_progress", "In progress"],
                  ["done", "Done"],
                ]}
                onChange={(v) => status.mutate(v)}
                disabled={status.isPending}
                compact
              />
              <Button variant="quiet" size="small" disabled={!ed.canUndo} onClick={ed.undo} title="Undo (Ctrl or Cmd Z)">
                Undo
              </Button>
              <Button variant="quiet" size="small" disabled={!ed.canRedo} onClick={ed.redo} title="Redo (Shift Ctrl or Cmd Z)">
                Redo
              </Button>
              <Button size="small" variant="quiet" disabled={ed.save === "saved" || ed.save === "saving" || ed.save === "conflict"} onClick={() => void ed.saveNow()} title="Yama saves each change a moment after it's made; this saves now">
                {ed.save === "saved" ? "Saved" : ed.save === "saving" ? "Saving…" : "Save now"}
              </Button>
              {(status.data?.status ?? ed.head.status) === "done" && !project.forReprints && <Button onClick={() => setBatching(true)}>Add to collection</Button>}
              <Button onClick={() => setSharing(true)}>Share</Button>
              {reprintSummary.slots > 0 && (
                <Button variant="primary" onClick={() => setExporting("reprint")}>
                  Print reprints ({reprintSummary.slots})
                </Button>
              )}
              <Button variant={reprintSummary.slots > 0 ? "outline" : "primary"} disabled={!project.cards.length} onClick={() => setExporting("all")}>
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
                Use the other version
              </Button>
              <Button size="small" variant="quiet" onClick={() => void ed.keepMine()}>
                Keep mine
              </Button>
            </ActionBar>
          </div>
        )}
        {ed.save === "error" && (
          <div className="pp-banner">
            <ErrorText error={ed.saveError} retry={() => void ed.retrySave()} small />
          </div>
        )}
        {s.dfcBacks === "beside" && dfcCopies > 0 && (
          <div className="pp-banner">
            <span className="small">
              <StatusPill tone="warn">Split faces</StatusPill> {dfcCopies} double-faced {dfcCopies === 1 ? "card prints" : "cards print"} as 2 separate cards (front and back side by
              side). Already printed fronts? Print their backs under Print → Backs only first, then switch.
            </span>
            <ActionBar>
              <Button size="small" variant="primary" onClick={() => set((x) => ({ ...x, dfcBacks: "pair", dfcOwnSheet: true }), "dfcBacks")}>
                Two-sided for deck and deck box (2 cards)
              </Button>
              <Button size="small" variant="quiet" onClick={() => set((x) => ({ ...x, dfcBacks: "behind" }), "dfcBacks")}>
                Two-sided only (1 card)
              </Button>
            </ActionBar>
          </div>
        )}
        {deckBusy === true && <Loading small>Adding the deck's cards and finding their pictures…</Loading>}
        {!!deckBusy && deckBusy !== true && <ErrorText error={deckBusy} small />}
        {status.error && <ErrorText error={status.error} small />}
        {stampNote && (
          <p className="small dim pp-stamp-note" role="status">
            {stampNote}
          </p>
        )}
      </div>
      {(ed.save === "error" || ed.save === "conflict") && <UnsavedPrompt guard={ed.guard} what="this project's changes (they couldn't be saved)" />}

      {/* Single stable workspace tree across wide and compact viewports so resizing across 1060 px,
          toggling the rail, or switching Cards/Layout never unmounts panes or drops typed input. */}
      <div
        className={[
          "pp-workspace pp-workspace-edit",
          wide ? "is-wide" : "is-compact",
          wide && !panels.cards && "no-cards",
          wide && !panels.layout && "no-layout",
          !wide && narrowHidden && "no-side",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        <div className="pp-side pp-side-start" hidden={!wide && !narrowHidden && narrowPane !== "cards"}>
          {wide && !panels.cards && (
            <Button className="pp-panel-stub" onClick={() => showPanel("cards", true)} title="Show the cards panel">
              Cards ({totalCopies})
            </Button>
          )}
          {!wide && narrowHidden && (
            <Button className="pp-panel-stub" onClick={() => setNarrowHidden(false)} title="Show cards and layout">
              Cards and Layout
            </Button>
          )}
          <section className="pp-panel pp-panel-cards" aria-label="Cards" hidden={wide ? !panels.cards : narrowHidden || narrowPane !== "cards"}>
            {wide ? (
              <PanelHead title="Cards" onHide={() => showPanel("cards", false)} />
            ) : (
              <div className="pp-panel-head">
                <Segmented
                  label="Side panel"
                  value={narrowPane}
                  options={[
                    ["cards", `Cards (${totalCopies})`],
                    ["layout", "Layout"],
                  ]}
                  onChange={setNarrowPane}
                  compact
                />
                <Button size="small" variant="quiet" className="pp-compact-hide" onClick={() => setNarrowHidden(true)} title="Hide the side panel; the sheet takes its room">
                  Hide
                </Button>
              </div>
            )}
            {cardsBody}
          </section>
        </div>

        {sheetsPanel}

        <div className="pp-side pp-side-end" hidden={!wide && (narrowHidden || narrowPane !== "layout")}>
          {wide && !panels.layout && (
            <Button className="pp-panel-stub" onClick={() => showPanel("layout", true)} title="Show the layout panel">
              Layout
            </Button>
          )}
          <section className="pp-panel pp-panel-layout" aria-label="Layout" hidden={wide ? !panels.layout : narrowHidden || narrowPane !== "layout"}>
            {wide ? (
              <PanelHead title="Layout" onHide={() => showPanel("layout", false)} />
            ) : (
              <div className="pp-panel-head">
                <Segmented
                  label="Side panel"
                  value={narrowPane}
                  options={[
                    ["cards", `Cards (${totalCopies})`],
                    ["layout", "Layout"],
                  ]}
                  onChange={setNarrowPane}
                  compact
                />
                <Button size="small" variant="quiet" className="pp-compact-hide" onClick={() => setNarrowHidden(true)} title="Hide the side panel; the sheet takes its room">
                  Hide
                </Button>
              </div>
            )}
            <LayoutPanel settings={s} set={set} project={project} projectId={id} tab={layoutTab} onTabChange={setLayoutTab} />
          </section>
        </div>
      </div>

      {picking && (
        <ArtPicker
          target={picking}
          onPick={pick}
          onClose={() => setPicking(null)}
          settings={s}
          mix={
            mixing
              ? {
                  rows: mixLines(project.cards, mixing).map((c) => ({ id: c.id, front: c.front, count: c.count })),
                  room: MAX_CARDS - project.cards.length,
                  onUse: (rows, before) => ed.change((p) => applyMix(p, mixing.id, before, rows)),
                }
              : undefined
          }
        />
      )}
      {lookBack && project.back && <ZoomDialog image={project.back} name="Card back" onClose={() => setLookBack(false)} />}
      {exporting && <ExportDialog project={project} projectId={id} initialScope={exporting} onChange={ed.change} onClose={() => setExporting(false)} />}
      {moving && (
        <ReprintDialog
          sources={[
            {
              id,
              project,
              version: ed.version(),
              saveWith: ed.saveWith,
            },
          ]}
          onClose={() => setMoving(false)}
        />
      )}
      {batching && <BatchDialog projectId={id} version={ed.version()} saved={ed.save === "saved"} onClose={() => setBatching(false)} />}
      {sharing && <ShareDialog head={ed.head} hasUploads={hasUploads} onClose={() => setSharing(false)} saveNow={ed.saveNow} version={ed.version} />}
      <footer className="small dim pp-credit">
        <span>
          Pictures from <a href="https://mpcfill.com" rel="noreferrer" target="_blank">MPC Autofill</a> and Scryfall. Proxies are for playing, not for selling. Unofficial fan software, not endorsed by Wizards of the Coast.
        </span>
        <span className="pp-credit-links">
          {SITE_FOOT.map(([href, label]) => (
            <a key={href} href={href}>
              {label}
            </a>
          ))}
        </span>
      </footer>
    </main>
  );
}
