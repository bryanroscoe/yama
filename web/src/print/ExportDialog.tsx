// Printing: the PDF for a home printer (fronts, fronts and backs for a duplex printer, or the
// backs alone), every card's picture as a ZIP, a cutting machine's template, the calibration
// sheet, the list, and the same cards as a MakePlayingCards order. All made in this browser.
import { isDriveId, MPC_DEFAULT_STOCK, MPC_MAX, MPC_STOCKS, mpcBracket, mpcQuery, mpcXml, type MpcOrder, type MpcSlotImage, type MpcStock } from "@yama/core/plan";
import {
  backCutLayout,
  backMarkProblem,
  backFaceBeside,
  calibrationSheetSettings,
  cardCount,
  cardReprintState,
  clearReprints,
  pictureAt,
  cleanSettings,
  cutBorderProblem,
  cutSlotsFor,
  cutTrims,
  feedNoteProblem,
  feedWords,
  formatPageRange,
  frontFaceName,
  following,
  grid,
  imagesNeeded,
  isPairedSplitBack,
  isTwoSidedDfc,
  missingFaces,
  paginate,
  pictureDpi,
  placedKey,
  printListText,
  printProblem,
  reprintCounts,
  reprintPartWords,
  reprintProject,
  SCM_DISCORD,
  SCM_SITE,
  scmFor,
  scmProblem,
  setCardReprintPart,
  setCardReprints,
  sheetSizes,
  sheetTrims,
  sizeWords,
  slotsInAlphaBands,
  slotsUnderMarks,
  stepCardReprint,
  studio3Problem,
  studio3Untried,
  toggleCardReprint,
  twoCardsPerDfc,
  alphaBandWords,
  backsTurned,
  upscaleFor,
  UPSCALE_WORDS,
  turnedByHand,
  type BackFit,
  type ImageRef,
  type PrintCard,
  type PrintMode,
  type PrintProject,
  type PrintSettings,
  type ReprintPart,
  type SheetOptions,
  type SplitBackPairing,
  type Upscale,
} from "@yama/core/print";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useMe } from "../auth";
import { HelpPopover } from "../components/HelpPopover";
import { ActionBar, Button, CheckRow, CopyButton, Details, Dialog, ErrorText, Field, Pager, Segmented, StatusPill } from "../components/ui";
import { canLocalMacPreview, openPdf, openPendingPdfTab, saveFile } from "../download";
import { useHelper } from "../plan/mpcHelper";
import { listProfiles, logKey, profilesKey, projectsKey, putLog, type CutFormat, type LogEntry, type Profile } from "./api";
import { customCardsKey, listCustomCards } from "./customApi";
import { newLineId } from "./fill";
import { FeedGuide } from "./FeedGuide";
import { reprintPartOptions } from "./reprintParts";
import { FrontScanPanel } from "./FrontScanPanel";
import { noteCutFile, numbersNow } from "./gearNumbers";
import { getUpload } from "./images";
import { PresetFacts } from "./Presets";
import { PrintImage } from "./PrintImage";
import { buildPdf, calibrationPdf, buildZip, cutFileName, cutTemplate, cutTemplateDxfFile, cutTemplateStudio3File, cutTestPdf, fileName, studio3FileName, type ProfileWords, type Progress, type Report } from "./render";
import { cutWords, ScmSteps } from "./ScmSteps";
import { gearOf } from "./sheetMade";
import { SheetPreview } from "./SheetPreview";

/**
 * The profile this project prints with: the one it last used (`profileId`) while its settings are
 * still that profile's, else any whose settings they are (sheet order and empty slots aside, which
 * "Use it" keeps).
 */
export function matchingProfile(s: PrintSettings, profiles: Profile[]): Profile | null {
  const key = (x: PrintSettings) => JSON.stringify({ ...x, sort: "added", skip: [], profileId: null, calibrationCorrected: true, ...following(false) });
  const same = profiles.filter((p) => key(cleanSettings(p.settings)) === key(s));
  return same.find((p) => p.id === s.profileId) ?? same[0] ?? null;
}

/**
 * The profile a sheet's settings line names: the saved one the settings are, else the one they
 * changed from; undefined while the profiles aren't known, so the sheet says nothing rather than
 * "No saved profile".
 */
export function profileWords(settings: PrintSettings, profiles: Profile[] | undefined): ProfileWords | undefined {
  if (!profiles) return undefined;
  const same = matchingProfile(settings, profiles);
  const named = profiles.find((x) => x.id === settings.profileId);
  const gear = gearOf(named);
  return { profile: same?.name ?? null, changedFrom: same ? null : (named?.name ?? null), ...(gear && { gear }) };
}

/** Megabytes a picture takes in the PDF at this resolution, roughly (MPC Autofill's JPEGs at quality 95). */
const MB_PER_PICTURE: Record<number, number> = { 300: 0.2, 600: 0.7, 800: 1.2, 1200: 2.4 };

/** What the print will do to its pictures, before it starts. */
function plan(p: PrintProject, mode: PrintMode, pages: number[] | undefined, sheetOpts?: SheetOptions) {
  const s = p.settings;
  const refs = imagesNeeded(p, mode, pages, sheetOpts);
  const by: Partial<Record<Upscale, number>> = {};
  for (const r of refs) {
    const dpi = pictureDpi(r);
    const how = dpi ? upscaleFor(dpi, s) : "none";
    if (how !== "none") by[how] = (by[how] ?? 0) + 1;
  }
  const stamps = refs.filter((r) => r.src === "mpc" && r.stamp).length;
  // An upscaled picture is saved again: at best quality, about twice the size.
  const redrawn = Object.values(by).reduce((n, k) => n + (k ?? 0), 0);
  const mb = Math.round((refs.length + (s.pictureQuality === "best" ? redrawn : 0)) * (MB_PER_PICTURE[s.dpi] ?? 1.2));
  return {
    pictures: refs.length,
    by,
    stamps,
    mb,
    uploads: refs.filter((r): r is Extract<ImageRef, { src: "upload" }> => r.src === "upload"),
    customs: refs.filter((r): r is Extract<ImageRef, { src: "custom" }> => r.src === "custom"),
  };
}


/** "1-3, 5" as 0-based sheet numbers, or null when it can't be read. */
export function readRange(text: string, pages: number): number[] | null {
  const t = text.trim();
  if (!t) return Array.from({ length: pages }, (_, i) => i);
  const out = new Set<number>();
  for (const part of t.split(/[,\s]+/).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (a < 1 || b < a || b > pages) return null;
    for (let i = a; i <= b; i++) out.add(i - 1);
  }
  return [...out].sort((x, y) => x - y);
}

/**
 * The project as a MakePlayingCards order: each copy in print order, with its own front and the
 * back it actually prints (its back face or own back, else the card back), each an MPC Autofill
 * image. Anything else (a Scryfall picture, an upload, no picture) is refused by name rather than
 * swapped for another picture.
 */
export function mpcOrderOf(p: PrintProject, stock: MpcStock, foil: boolean): { order: MpcOrder | null; problem: string | null } {
  // MakePlayingCards prints both sides of every card: keep "pair" (two two-sided copies) and "both"
  // (normal-backed sleeve copy + two-sided copy) when requested, and treat "beside" as two-sided "behind" since MPC prints backs directly.
  const placed = paginate(p.cards, { ...p.settings, dfcBacks: p.settings.dfcBacks === "beside" ? "behind" : p.settings.dfcBacks }).flat();
  const quantity = placed.length;
  const bracket = mpcBracket(quantity);
  const fronts = new Map<string, MpcSlotImage>();
  const backs = new Map<string, MpcSlotImage>();
  const notMpc = new Set<string>();
  let usesCardBack = false;
  const ext = (ref: ImageRef & { src: "mpc" }) => (ref.name && /\.(png|jpe?g)$/i.exec(ref.name)?.[1]) || "png";
  const add = (into: Map<string, MpcSlotImage>, ref: ImageRef | null | undefined, name: string, slot: number) => {
    if (ref?.src !== "mpc" || !isDriveId(ref.id)) {
      notMpc.add(name);
      return;
    }
    const at = into.get(ref.id);
    if (at) at.slots.push(slot);
    else into.set(ref.id, { id: ref.id, name: `${name.replace(/[\\/:*?"<>|]/g, "")}.${ext(ref)}`, query: mpcQuery(name), slots: [slot] });
  };
  placed.forEach((pl, slot) => {
    if (pl.card.besideFace === "back") {
      add(fronts, pl.card.back, pl.card.backName ?? `${pl.card.name} back`, slot);
      usesCardBack = true;
      return;
    }
    if (pl.card.besideFace === "front") {
      add(fronts, pl.card.front, pl.card.name, slot);
      usesCardBack = true;
      return;
    }
    add(fronts, pl.card.front, pl.card.name, slot);
    if (pl.sleeveCopy) usesCardBack = true;
    else if (pl.card.back) add(backs, pl.card.back, pl.card.backName ?? `${pl.card.name} back`, slot);
    else if (pl.card.backName) notMpc.add(pl.card.backName);
    else usesCardBack = true;
  });
  // MakePlayingCards prints a back on every card: the card back, or (when every card has its own) any of theirs.
  const common = p.back?.src === "mpc" && isDriveId(p.back.id) ? p.back.id : !usesCardBack ? ([...backs.keys()][0] ?? null) : null;
  const problem = !quantity
    ? "No cards to print."
    : bracket == null
      ? `${quantity} cards is more than MakePlayingCards takes in one project (${MPC_MAX}).`
      : notMpc.size
        ? `MakePlayingCards needs an MPC Autofill picture for every face: ${[...notMpc].slice(0, 8).join(", ")}${notMpc.size > 8 ? ` and ${notMpc.size - 8} more` : ""} ${notMpc.size === 1 ? "has" : "have"} another kind of picture or none.`
        : usesCardBack && !common
          ? "Choose an MPC Autofill card back first: MakePlayingCards prints a back on every card."
          : foil && stock === "(P10) Plastic"
            ? "MakePlayingCards doesn't print foil on plastic."
            : null;
  if (problem || bracket == null || !common) return { order: null, problem: problem ?? "Choose an MPC Autofill card back first." };
  return { order: { v: 1, name: p.name, stock, foil, quantity, bracket, fronts: [...fronts.values()], backs: [...backs.values()], cardback: common }, problem: null };
}

/** Why these sheets won't line up with Silhouette Card Maker's template, if they won't. */
function ScmNote({ s }: { s: PrintSettings }) {
  const found = scmFor(s);
  const problem = "problem" in found ? found.problem : scmProblem(s);
  if (!problem) return null;
  return (
    <p className="small">
      <StatusPill tone="warn">Check</StatusPill> Silhouette Card Maker: {problem}
    </p>
  );
}

/** Whether the cutting steps are for these sheets: not when Card Maker's template won't line up with them. */
const hasCutSteps = (s: PrintSettings) => s.registration !== "none" && !(s.registration === "scm" && ("problem" in scmFor(s) || scmProblem(s)));

/** How to print and cut the sheets with Silhouette Studio (SCM or custom Silhouette layout). */
function SilhouetteCut({ s, slots, backMarks }: { s: PrintSettings; slots: number[]; backMarks: boolean }) {
  if (!hasCutSteps(s)) return null;
  return (
    <Details
      label={s.registration === "scm" ? "Cutting it with Silhouette Card Maker" : "Cutting it with Silhouette"}
      open
      help={
        <p>
          <a href={SCM_SITE} rel="noreferrer" target="_blank">
            Silhouette Card Maker
          </a>
          's{" "}
          <a href={SCM_DISCORD} rel="noreferrer" target="_blank">
            Discord
          </a>{" "}
          helps with cutting problems.
        </p>
      }
    >
      <ScmSteps s={s} slots={slots} backMarks={backMarks} />
    </Details>
  );
}

/** How the print came out, said after: good, or a reprint, and a note for next time. */
function HowItPrinted({ entry }: { entry: LogEntry }) {
  const qc = useQueryClient();
  const [note, setNote] = useState(entry.note);
  const [saved, setSaved] = useState<LogEntry>(entry);
  const [error, setError] = useState<unknown>(null);
  const send = async (change: { outcome?: LogEntry["outcome"]; note?: string }) => {
    setError(null);
    try {
      setSaved(await putLog(entry.id, change));
      void qc.invalidateQueries({ queryKey: logKey() });
      void qc.invalidateQueries({ queryKey: logKey(entry.project_id ?? undefined) });
    } catch (e) {
      setError(e);
    }
  };
  return (
    <div className="pp-printed">
      <p className="small">In your print log. When it's printed: how did it come out?</p>
      <ActionBar>
        <Button size="small" aria-pressed={saved.outcome === "good"} onClick={() => void send({ outcome: "good" })}>
          Came out well
        </Button>
        <Button size="small" aria-pressed={saved.outcome === "reprint"} onClick={() => void send({ outcome: "reprint" })}>
          Needs a reprint
        </Button>
      </ActionBar>
      <Field label="A note for next time (paper, printer settings, how it lined up)">
        <textarea rows={2} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} onBlur={() => note !== saved.note && void send({ note })} />
      </Field>
      {!!error && <ErrorText error={error} small />}
    </div>
  );
}

/** Inline checklist for choosing which cards (and copies / DFC parts) to reprint right inside the Print dialog. */
function ReprintPicker({
  cards,
  dfcBacks,
  disabled,
  onEdit,
}: {
  cards: PrintCard[];
  dfcBacks: PrintSettings["dfcBacks"];
  disabled: boolean;
  onEdit: (f: (cards: PrintCard[]) => PrintCard[], group?: string | null) => void;
}) {
  const [filter, setFilter] = useState("");
  const [onlyChecked, setOnlyChecked] = useState(false);
  const markedLines = cards.filter((c) => cardReprintState(c, dfcBacks).checked).length;
  useEffect(() => {
    if (markedLines === 0) setOnlyChecked(false);
  }, [markedLines]);
  const activeOnly = onlyChecked && markedLines > 0;
  const needle = filter.trim().toLowerCase();
  const shown = cards.filter(
    (c) =>
      (!activeOnly || cardReprintState(c, dfcBacks).checked) &&
      (!needle || c.name.toLowerCase().includes(needle) || (c.backName?.toLowerCase().includes(needle) ?? false)),
  );
  const update = (id: string, f: (c: PrintCard) => PrintCard, group?: string) => onEdit((list) => list.map((c) => (c.id === id ? f(c) : c)), group);
  return (
    <div className="pp-reprint-picker">
      <div className="pp-reprint-picker-top">
        <Field label="Find a card">
          <input
            type="search"
            value={filter}
            disabled={disabled}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && filter) {
                e.stopPropagation();
                setFilter("");
              }
            }}
          />
        </Field>
        {markedLines > 0 && (
          <ActionBar>
            <Segmented
              label="Show cards"
              value={activeOnly ? "checked" : "all"}
              options={[
                ["all", `All (${cards.length})`],
                ["checked", `Checked (${markedLines})`],
              ]}
              onChange={(v) => setOnlyChecked(v === "checked")}
              disabled={disabled}
              compact
            />
            <Button
              size="small"
              variant="quiet"
              disabled={disabled}
              onClick={() => {
                setOnlyChecked(false);
                onEdit(clearReprints);
              }}
            >
              Clear all
            </Button>
          </ActionBar>
        )}
      </div>
      {!shown.length ? (
        <p className="small dim">No matching cards.</p>
      ) : (
        <ul className="pp-reprint-list">
          {shown.map((card) => {
            const rs = cardReprintState(card, dfcBacks);
            const showQty = rs.checked && rs.part !== "mixed" && (card.count > 1 || rs.copies > 1);
            const showMixed = rs.checked && rs.part === "mixed";
            const showPart = rs.checked && !!card.backName && twoCardsPerDfc(dfcBacks);
            const partWords = reprintPartWords(dfcBacks);
            return (
              <li key={card.id} className={`pp-reprint-row${rs.checked ? " is-reprint" : ""}`}>
                <input
                  type="checkbox"
                  className="pp-line-check"
                  checked={rs.checked}
                  disabled={disabled}
                  aria-label={rs.checked ? `Unmark ${card.name} for reprint` : `Mark ${card.name} for reprint`}
                  onChange={(e) => update(card.id, (c) => toggleCardReprint(c, e.target.checked, dfcBacks), `reprint-${card.id}`)}
                />
                <span className="pp-reprint-thumb">
                  <PrintImage image={card.front} name={card.name} />
                </span>
                <span className="pp-reprint-name">
                  <b>{card.name}</b>
                  {card.count > 1 && <span className="small dim"> ({card.count} in project)</span>}
                  {showMixed && (
                    <span className="small dim">
                      {" "}
                      ({rs.firstCount} {partWords.first}, {rs.secondCount} {partWords.second})
                    </span>
                  )}
                </span>
                {showQty && (
                  <span className="pp-reprint-qty small">
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={disabled || rs.copies <= 1}
                      aria-label={`One fewer reprint of ${card.name}`}
                      onClick={() => update(card.id, (c) => stepCardReprint(c, -1, dfcBacks), `reprint-count-${card.id}`)}
                    >
                      −
                    </Button>
                    <span>{rs.copies}</span>
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={disabled || rs.copies >= card.count}
                      aria-label={`One more reprint of ${card.name}`}
                      onClick={() => update(card.id, (c) => stepCardReprint(c, 1, dfcBacks), `reprint-count-${card.id}`)}
                    >
                      +
                    </Button>
                  </span>
                )}
                {showPart && (
                  <div className="pp-reprint-part">
                    <Segmented<ReprintPart | "both">
                      label={`Which ${dfcBacks === "beside" ? "face" : "copy"} of ${card.name} to reprint`}
                      value={rs.part && rs.part !== "mixed" ? rs.part : undefined}
                      options={reprintPartOptions(dfcBacks)}
                      onChange={(v) => update(card.id, (c) => setCardReprintPart(c, v, dfcBacks), `reprint-part-${card.id}`)}
                      disabled={disabled}
                      compact
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/**
 * The print dialog. `projectId` is the owner's project: a PDF made from it goes in their print
 * log. A shared project's viewer prints without one.
 */
export function ExportDialog({
  project,
  projectId,
  initialScope = "all",
  onChange,
  onClose,
}: {
  project: PrintProject;
  projectId?: string;
  initialScope?: "all" | "reprint";
  onChange?: (f: (p: PrintProject) => PrintProject, group?: string | null) => void;
  onClose: () => void;
}) {
  // For read-only callers (shared projects without `onChange`), keep ONLY local reprint slot marks
  // by card id and overlay them onto live `project.cards` so refreshes never serve stale artwork or counts.
  const [localMarks, setLocalMarks] = useState<Map<string, string[]>>(() => new Map());
  const sourceProject: PrintProject = onChange
    ? project
    : {
        ...project,
        cards: project.cards.map((c) => {
          const marks = localMarks.get(c.id);
          return marks === undefined ? c : setCardReprints(c, marks);
        }),
      };
  const [scope, setScope] = useState<"all" | "reprint">(initialScope);
  const [previewSide, setPreviewSide] = useState<"front" | "back">("front");
  const [previewSheet, setPreviewSheet] = useState(0);
  const [scanReset, setScanReset] = useState(0);
  const reprintSummary = reprintCounts(sourceProject);
  const activeProject = scope === "reprint" ? reprintProject(sourceProject) : project;
  const s = activeProject.settings;
  const g = grid(s);
  const all = paginate(activeProject.cards, s, g);
  const sheets = all.length;
  const [mode, setMode] = useState<PrintMode>("fronts");
  const [backOverride, setBackOverride] = useState<BackFit | null>(null);
  const [pairSplitEnabled, setPairSplitEnabled] = useState(false);
  const [excludedSplitKeys, setExcludedSplitKeys] = useState<Set<string>>(() => new Set());
  const activeOverride =
    mode === "backs" &&
    backOverride &&
    (backOverride.backRotate !== s.backRotate || backOverride.backOffsetX !== s.backOffsetX || backOverride.backOffsetY !== s.backOffsetY)
      ? backOverride
      : null;
  // For this print alone: the profile's own back alignment doesn't come back over it.
  const effectiveSettings = activeOverride ? { ...s, ...activeOverride, liveBacks: false } : s;
  const effectiveProject = activeOverride ? { ...activeProject, settings: effectiveSettings } : activeProject;
  const effectiveGrid = activeOverride ? grid(effectiveSettings) : g;
  const [range, setRange] = useState("");
  useEffect(() => {
    if (sheets <= 1 && range !== "") setRange("");
  }, [sheets, range]);
  const editCards = (f: (cards: PrintCard[]) => PrintCard[], group?: string | null) => {
    if (scope === "reprint") {
      setRange("");
      setBackOverride(null);
      setPairSplitEnabled(false);
      setExcludedSplitKeys(new Set());
      setPreviewSheet(0);
      setScanReset((n) => n + 1);
    }
    if (onChange) {
      onChange((p) => ({ ...p, cards: f(p.cards) }), group ?? null);
    } else {
      setLocalMarks((cur) => {
        const overlaid = project.cards.map((c) => {
          const marks = cur.get(c.id);
          return marks === undefined ? c : setCardReprints(c, marks);
        });
        const next = new Map(cur);
        for (const c of f(overlaid)) next.set(c.id, c.reprints ?? []);
        return next;
      });
    }
  };
  const [busy, setBusy] = useState<Progress | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const [logged, setLogged] = useState<LogEntry | null>(null);
  const stop = useRef<AbortController | null>(null);
  const pages = sheets <= 1 ? (sheets === 1 ? [0] : []) : readRange(range, sheets);
  const selectedPages = pages ?? [];
  const placedTotal = all.reduce((n, p) => n + p.length, 0);
  const splitSlots = selectedPages.flatMap((pageIdx) =>
    (all[pageIdx] ?? [])
      .filter((pl) => backFaceBeside(pl.card, s))
      .map((pl) => ({
        pageIdx,
        sheetNumber: pageIdx + 1,
        slotNumber: pl.slot + 1,
        key: placedKey(pl),
        frontLabel: pl.face === "back" ? (pl.card.backName ?? pl.card.name) : frontFaceName(pl.card),
        backLabel: pl.face === "back" ? frontFaceName(pl.card) : (pl.card.backName ?? pl.card.name),
      })),
  );
  const hasCommonBack = !!project.back;
  const activePairedKeys = new Set(splitSlots.filter((item) => !excludedSplitKeys.has(item.key)).map((item) => item.key));
  const activePairSplitBacks: SplitBackPairing | undefined = mode === "backs" && pairSplitEnabled && activePairedKeys.size > 0 ? activePairedKeys : undefined;
  const sheetOpts: SheetOptions | undefined = activePairSplitBacks ? { pairSplitBacks: activePairSplitBacks } : undefined;
  const twoSidedPages: number[] = [];
  const regularOnlyPages: number[] = [];
  let twoSidedTotal = 0;
  for (let idx = 0; idx < all.length; idx++) {
    const pg = all[idx]!;
    let hasTwoSided = false;
    let hasSplit = false;
    for (const pl of pg) {
      if (isTwoSidedDfc(pl, s)) {
        hasTwoSided = true;
        twoSidedTotal++;
      } else if (backFaceBeside(pl.card, s)) {
        hasSplit = true;
      }
    }
    if (hasTwoSided) twoSidedPages.push(idx);
    else if (!hasSplit) regularOnlyPages.push(idx);
  }
  const dfcBehindOnSelected = selectedPages.flatMap((i) => all[i] ?? []).filter((pl) => isTwoSidedDfc(pl, s)).length;
  const missing = pages ? missingFaces(effectiveProject, mode, pages, sheetOpts) : [];
  // What the chosen sheets' backs actually show, card by card (a back face beside its front leaves the card back behind both unless paired for this backs print).
  const placedSelected = selectedPages.flatMap((i) => all[i] ?? []);
  const backs = placedSelected.map((pl) => pictureAt(effectiveProject, pl, "back", sheetOpts));
  const blankBacks =
    mode === "fronts"
      ? 0
      : placedSelected.filter((pl, idx) => {
          if (backs[idx]) return false;
          // Missing DFC face pictures are reported by `missing`, not as a missing common card back.
          if (isPairedSplitBack(effectiveProject, pl, activePairSplitBacks)) return false;
          if (isTwoSidedDfc(pl, s)) return false;
          return true;
        }).length;
  const [withIds, setWithIds] = useState(true);
  const [zipBacks, setZipBacks] = useState(true);
  const [stock, setStock] = useState<MpcStock>(MPC_DEFAULT_STOCK);
  const [foil, setFoil] = useState(false);
  const helper = useHelper();
  const mpc = mpcOrderOf(activeProject, stock, foil);
  const me = useMe();
  const qc = useQueryClient();
  const mine = !!projectId && !!me.data;
  const profiles = useQuery({ queryKey: profilesKey, queryFn: ({ signal }) => listProfiles(signal), enabled: mine, staleTime: 60_000 });
  const matchedProfile = matchingProfile(project.settings, profiles.data?.profiles ?? []);
  const preset = (matchedProfile ?? profiles.data?.profiles.find((p) => p.id === project.settings.profileId))?.preset;
  // The profile each sheet's settings line names (profileWords), from the project's own settings
  // (a reprint changes how double-faced backs print, not the profile); unknown on someone else's
  // project. A one-time back adjustment is the profile changed for this print alone.
  const wordsFor = (oneTime: boolean): ProfileWords | undefined => {
    const words = mine ? profileWords(project.settings, profiles.data?.profiles) : undefined;
    return words && oneTime ? { ...words, profile: null, changedFrom: words.profile ?? words.changedFrom } : words;
  };
  const [requestedMarks, setRequestedMarks] = useState<NonNullable<SheetOptions["cutMarks"]>>("front");
  const [fileSide, setFileSide] = useState<"front" | "back">("front");
  const canCutBack = mode !== "fronts" && s.flip === "hand-same" && s.landscape && s.page === "a4"
    && s.cutMat === "electrostatic" && !studio3Problem(s);
  const cutMarks = canCutBack ? requestedMarks : "front";
  const both = cutMarks === "both";
  const backMarks = cutMarks !== "front";
  // The file selector changes only the cutter downloads, never the PDF or its validation.
  const cutFromBack = cutMarks === "back" || (both && fileSide === "back");
  const problem = printProblem(effectiveGrid, mode) ?? (backMarks ? backMarkProblem(effectiveSettings) : null);
  const noScmTemplate = s.registration === "scm" && "problem" in scmFor(s);
  const studio3Issue = s.registration !== "none" ? studio3Problem(s) : null;
  const frontSlots = cutSlotsFor(s, activeProject, pages ?? undefined);
  const front = { settings: s, slots: frontSlots };
  const back = backMarks ? backCutLayout(s, frontSlots) : null;
  const cutSlots = cutFromBack && back ? back.slots : frontSlots;
  const cutName = activeProject.name + (cutFromBack ? " (backs up)" : both ? " (fronts up)" : "");
  const pdfName = activeProject.name + (both ? " (marks on both sides)" : backMarks ? " (back cut)" : "");
  const cutProject = (p: PrintProject) => cutFromBack ? { ...p, settings: backCutLayout(p.settings, []).settings } : p;
  const borderIssue = ({ settings, slots }: typeof front) => {
    if (s.registration === "none" || g.problem) return null;
    const { pageW, pageH, trims } = sheetTrims(settings, slots);
    return cutBorderProblem(pageW, pageH, cutTrims(trims, settings), settings);
  };
  const cutBorderIssue = (cutMarks !== "back" ? borderIssue(front) : null) ?? (back && borderIssue(back));
  const chosenSheetLayouts = new Set((pages ?? all.map((_, i) => i)).map((i) => (all[i] ?? []).map((pl) => pl.slot).join(",")));
  const mixedCutSheets = chosenSheetLayouts.size > 1;
  // Show conflicts from either face in the project's original slot numbering.
  const occupied = [...new Set((pages ?? []).flatMap((i) => all[i]?.map((pl) => pl.slot) ?? []))];
  const frontHits = cutMarks === "back" ? [] : slotsUnderMarks(g, s, frontSlots);
  const backHits = back ? slotsUnderMarks(g, back.settings, back.slots).map((slot) => frontSlots[back.slots.indexOf(slot)]!) : [];
  const underMarks = [...new Set([...(mode === "backs" ? [] : frontHits.filter(i => occupied.includes(i))), ...backHits])];
  const banded = mode !== "backs" ? slotsInAlphaBands(g, s, occupied) : [];
  const cutScanBlocked = frontHits.length > 0 || backHits.length > 0 || slotsInAlphaBands(g, s, cutSlots).length > 0;
  const backBlocked = backMarks && (!!problem || cutScanBlocked || !!cutBorderIssue);
  const sizes = sheetSizes(g, s);
  const exportSheets = Math.max(1, (pages ?? all).length);
  const noteText = mode === "duplex" ? `PAGE ${2 * exportSheets}: ${feedWords(s)}` : `BACKS: ${feedWords(s)}`;
  const feedIssue = mode !== "backs" && (mode === "duplex" || backs.some(Boolean)) ? feedNoteProblem(g, s, noteText) : null;
  const ahead = plan(effectiveProject, mode, pages ?? undefined, sheetOpts);
  const customList = useQuery({ queryKey: customCardsKey, queryFn: ({ signal }) => listCustomCards({ signal }), enabled: ahead.customs.length > 0 && !!me.data, staleTime: 60_000 });
  // An upload or custom card art this browser doesn't have: said before anything downloads.
  const [lostUploads, setLostUploads] = useState<string[]>([]);
  const [lostCustomArt, setLostCustomArt] = useState<string[]>([]);
  const uploadKeys = ahead.uploads.map((u) => u.key).join(",");
  const customIds = ahead.customs.map((c) => c.id).join(",");
  useEffect(() => {
    let live = true;
    void Promise.all(ahead.uploads.map(async (u) => ((await getUpload(u.key)) ? null : u.name || "an upload"))).then((lost) => live && setLostUploads(lost.filter((x): x is string => !!x)));
    return () => {
      live = false;
    };
    // The uploads the print needs, by key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uploadKeys]);
  useEffect(() => {
    let live = true;
    const saved = customList.data?.cards;
    if (!ahead.customs.length || !saved) {
      setLostCustomArt([]);
      return;
    }
    void Promise.all(
      ahead.customs.map(async (ref) => {
        const card = saved.find((c) => c.id === ref.id);
        if (!card) return `${ref.name || "A custom card"} (deleted)`;
        if (card.spec.art.src === "upload" && !(await getUpload(card.spec.art.key))) return card.name;
        return null;
      }),
    ).then((lost) => live && setLostCustomArt(lost.filter((x): x is string => !!x)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customIds, customList.data]);
  const gpu = typeof navigator !== "undefined" && "gpu" in navigator;

  const run = async (
    what: string,
    // `now` puts the numbers the project follows as they are at this moment into a project.
    make: (signal: AbortSignal, onProgress: (p: Progress) => void, now: (p: PrintProject) => PrintProject) => Promise<Blob | { blob: Blob; report: Report }> | Blob,
    named: string | ((s: PrintSettings) => string),
    log?: LogEntry["mode"],
    { deliver = "download", cut }: { deliver?: "download" | "open"; cut?: CutFormat } = {},
  ) => {
    const ctl = new AbortController();
    stop.current = ctl;
    const pendingTab = deliver === "open" ? openPendingPdfTab(`Building ${typeof named === "string" ? named : named(s)}…`) : null;
    setError(null);
    setDone(null);
    setLogged(null);
    setBusy({ done: 0, total: 0, label: what });
    try {
      const up = await numbersNow(qc, s);
      const now = (p: PrintProject) => ({ ...p, settings: up(p.settings) });
      const name = typeof named === "string" ? named : named(up(s));
      const made = await make(ctl.signal, (p) => !ctl.signal.aborted && setBusy(p), now);
      // Stop pressed while the last picture was being made: nothing to save.
      if (ctl.signal.aborted) {
        pendingTab?.close();
        return;
      }
      const blob = made instanceof Blob ? made : made.blob;
      const report = made instanceof Blob ? null : made.report;
      const opened = deliver === "open" ? await openPdf(blob, name, pendingTab) : (await saveFile(blob, name), "download" as const);
      const did = report
        ? [
            ...Object.entries(report.upscaled).map(([how, n]) => `${n} upscaled (${UPSCALE_WORDS[how as Upscale]}${how === "ai" && report.engine ? `, on the ${report.engine === "webgpu" ? "GPU" : "CPU"}` : ""})`),
            report.covered ? `${report.covered} holo ${report.covered === 1 ? "stamp" : "stamps"} ${s.coverStamp === "spot" ? "left empty for a sticker" : "painted out"}` : null,
          ].filter(Boolean)
        : [];
      const verb = opened === "preview-app" ? "opened in Preview" : opened === "tab" ? "opened in a new tab" : "is ready";
      const printTip = cut ? "" : ` Print it on paper size ${sizeWords(s)}, at actual size (100%), not "Fit".`;
      setDone(`${name} ${verb} (${(blob.size / 1048576).toFixed(1)} MB)${did.length ? `: ${did.join(", ")}` : ""}.${printTip}`);
      if (cut && mine) noteCutFile(qc, projectId, up(s), cut);
      if (log && mine) {
        const placed = (pages ?? []).flatMap((i) => all[i] ?? []);
        const profile = matchingProfile(project.settings, profiles.data?.profiles ?? []);
        const rawRange = sheets > 1 ? range.trim() : "";
        // Keep the print log's pages string within the 200-char server cap without ever truncating
        // away the highest printed sheet number (used by MCP's `add_to_print_project` safety guard).
        const loggedPages =
          log === "alignment"
            ? null
            : scope === "reprint"
              ? !rawRange
                ? "reprint"
                : rawRange.length <= 192
                  ? `reprint ${rawRange}`
                  : pages?.length
                    ? `reprint ${pages[0]! + 1}-${pages[pages.length - 1]! + 1}`
                    : "reprint"
              : !rawRange
                ? null
                : rawRange.length <= 200
                  ? rawRange
                  : pages?.length
                    ? `${pages[0]! + 1}-${pages[pages.length - 1]! + 1} (${pages.length} sheets)`
                    : rawRange.slice(0, 200);
        try {
          const entry = await putLog(newLineId(), {
            project_id: projectId,
            mode: log,
            sheets: log === "alignment" ? 1 : (pages ?? []).length,
            cards: log === "alignment" ? 0 : placed.length,
            pages: loggedPages,
            dpi: s.dpi,
            profile_name: profile?.name ?? null,
            printer: profile?.printer ?? "",
          });
          setLogged(entry);
          void qc.invalidateQueries({ queryKey: logKey() });
          void qc.invalidateQueries({ queryKey: logKey(projectId) });
          void qc.invalidateQueries({ queryKey: projectsKey });
        } catch {
          // The PDF is made; the log can miss one.
        }
      }
    } catch (e) {
      pendingTab?.close();
      if (!ctl.signal.aborted) setError(e);
    } finally {
      setBusy(null);
      stop.current = null;
    }
  };

  const suffix = mode === "fronts" ? "" : mode === "duplex" ? " (duplex)" : " (backs)";
  const cardsTotal = cardCount(activeProject);
  const extraSlots = placedTotal - cardsTotal;
  const splitNamesSummary = [...new Set(splitSlots.map((item) => item.frontLabel))].slice(0, 4).join(", ");
  const regularRangeText = formatPageRange(regularOnlyPages);
  const twoSidedRangeText = formatPageRange(twoSidedPages);
  const markedCards = sourceProject.cards
    .map((c) => ({ card: c, rs: cardReprintState(c, sourceProject.settings.dfcBacks) }))
    .filter(({ rs }) => rs.checked);
  const markedSummary = markedCards
    .slice(0, 6)
    .map(({ card, rs }) => {
      if (rs.part === "mixed") {
        const words = reprintPartWords(sourceProject.settings.dfcBacks);
        return `${card.name} (${rs.firstCount} ${words.first}, ${rs.secondCount} ${words.second})`;
      }
      return rs.copies > 1 ? `${rs.copies}× ${card.name}` : card.name;
    })
    .join(", ");
  const previewSheets = selectedPages.length ? selectedPages : all.map((_, i) => i);
  const clampedPreviewPos = Math.min(previewSheet, Math.max(0, previewSheets.length - 1));
  const previewSheetIdx = previewSheets[clampedPreviewPos] ?? 0;
  return (
    <Dialog title={scope === "reprint" ? "Print reprints" : "Print"} onClose={() => (stop.current?.abort(), onClose())} className="pp-export">
      <div className="stack">
      {sourceProject.cards.length > 0 && (
        <Segmented
          label="Cards to print"
          value={scope}
          options={[
            ["all", `All cards (${cardCount(sourceProject)})`],
            ["reprint", reprintSummary.slots > 0 ? `Selected to reprint (${reprintSummary.slots})` : "Selected cards"],
          ]}
          onChange={(next) => {
            if (next === scope) return;
            setScope(next);
            setRange("");
            setBackOverride(null);
            setPairSplitEnabled(false);
            setExcludedSplitKeys(new Set());
            setPreviewSheet(0);
            setDone(null);
            setLogged(null);
            setError(null);
          }}
          disabled={!!busy}
        />
      )}
      {scope === "reprint" && (
        <div className="pp-reprint-box">
          {reprintSummary.slots === 0 ? (
            <p className="small dim">
              Check the cards that failed or need reprinting — Yama packs them onto fresh sheet(s) with the exact same pictures, backs and cut layout without changing your saved project.
            </p>
          ) : (
            <p className="small">
              <StatusPill tone="warn">Reprint</StatusPill> {markedSummary}
              {markedCards.length > 6 ? `, and ${markedCards.length - 6} more` : ""}.
            </p>
          )}
          <Details label={reprintSummary.slots === 0 ? "Choose cards to reprint" : "Change selected cards"} open={reprintSummary.slots === 0}>
            <ReprintPicker cards={sourceProject.cards} dfcBacks={sourceProject.settings.dfcBacks} disabled={!!busy} onEdit={editCards} />
          </Details>
          {reprintSummary.slots > 0 && !problem && sheets > 0 && (
            <Details label={`Preview reprint ${previewSheets.length === 1 ? "sheet" : `sheets (${previewSheets.length})`}`}>
              <div className="pp-export-reprint-preview">
                <div className="pp-sheet-bar">
                  <Segmented
                    label="Reprint preview side"
                    value={previewSide}
                    options={[
                      ["front", "Fronts"],
                      ["back", "Backs"],
                    ]}
                    onChange={setPreviewSide}
                    compact
                  />
                  {previewSheets.length > 1 && (
                    <Pager
                      label="Reprint preview sheets"
                      page={clampedPreviewPos + 1}
                      pages={previewSheets.length}
                      onPrevious={clampedPreviewPos > 0 ? () => setPreviewSheet(clampedPreviewPos - 1) : undefined}
                      onNext={clampedPreviewPos < previewSheets.length - 1 ? () => setPreviewSheet(clampedPreviewPos + 1) : undefined}
                    />
                  )}
                </div>
                <SheetPreview
                  project={effectiveProject}
                  cutMarks={cutMarks}
                  placed={all[previewSheetIdx] ?? []}
                  side={previewSide}
                  sheet={previewSheetIdx}
                  total={sheets}
                  mode={mode}
                  frontPage={2 * clampedPreviewPos + 1}
                  backPage={2 * clampedPreviewPos + 2}
                  pairSplitBacks={activePairSplitBacks}
                  label={`Reprint sheet ${previewSheetIdx + 1} of ${sheets}, ${previewSide === "front" ? "fronts" : "backs"}`}
                />
              </div>
            </Details>
          )}
        </div>
      )}
      <div className="help-heading pp-help-line">
        <p className="dim">
          {scope === "reprint" && reprintSummary.slots === 0 ? (
            "No cards selected to reprint yet."
          ) : (
            <>
              {cardsTotal} {cardsTotal === 1 ? "card" : "cards"}
              {s.dfcBacks === "beside" && extraSlots > 0
                ? ` (${placedTotal} printed faces — ${extraSlots} double-faced split)`
                : s.dfcBacks === "both" && extraSlots > 0
                  ? ` (${placedTotal} printed — ${extraSlots} double-faced as front in deck + two-sided)`
                  : s.dfcBacks === "pair" && extraSlots > 0
                    ? ` (${placedTotal} printed — ${extraSlots} double-faced twice, for the deck and the deck box)`
                    : twoSidedTotal > 0
                      ? ` (${twoSidedTotal} two-sided)`
                      : ""}{" "}
              on {sheets} {sheets === 1 ? "sheet" : "sheets"} of {g.cols} × {g.rows}, at {s.dpi} dpi.
            </>
          )}
        </p>
        <HelpPopover label="How the PDF is made">
          <p>The PDF is made in this browser: Yama fetches each picture from MPC Autofill or Scryfall, adds the bleed and puts the pages together.</p>
          {mode === "duplex" && (
            <p>
              {turnedByHand(s) ? (
                <>
                  Each sheet's fronts, then its backs, mirrored to land behind them when you turn the sheet over by hand and put the {s.flip === "hand-same" ? "same" : "other"} end into the printer first
                  {backsTurned(g) ? " (on this sheet, upside down too, so they come out upright once a card is turned over)" : ""}. Don't use the printer's duplex.
                </>
              ) : (
                <>
                  Each sheet's fronts, then its backs, mirrored to land behind them on a duplex printer turning on its {s.flip} edge
                  {backsTurned(g) ? " (on this sheet, upside down too, so they come out upright once a card is turned over)" : ""}.
                </>
              )}{" "}
              Print the calibration sheet first (Layout, Backs).
            </p>
          )}
          {mode === "backs" && (
            <p>
              The backs alone, mirrored{backsTurned(g) ? " and upside down" : ""}, to print on the other side of sheets you've already printed:{" "}
              {turnedByHand(s) ? `turn each sheet over and put the ${s.flip === "hand-same" ? "same" : "other"} end into the printer first.` : `put them back turned over their ${s.flip} edge.`}
            </p>
          )}
        </HelpPopover>
      </div>
      <Segmented
        label="What to print"
        value={mode}
        options={[
          ["fronts", "Fronts"],
          ["duplex", "Fronts and backs"],
          ["backs", "Backs only"],
        ]}
        onChange={(next) => { if (next !== mode) { setRequestedMarks("front"); setFileSide("front"); setMode(next); setDone(null); } }}
        disabled={!!busy}
      />
      {canCutBack && mode === "duplex" && (
        <>
          <h3>Cutting marks</h3>
          <Segmented
            label="Cutting marks"
            value={cutMarks}
            options={[["front", "Front"], ["back", "Back"], ["both", "Both sides"]]}
            disabled={!!busy}
            onChange={(side) => { if (side !== cutMarks) { setRequestedMarks(side); setFileSide("front"); setDone(null); } }}
          />
        </>
      )}
      {canCutBack && mode === "backs" && (
        <CheckRow checked={backMarks} disabled={!!busy} onChange={(e) => { setRequestedMarks(e.target.checked ? "back" : "front"); setDone(null); }}>
          Add cutting marks to the backs
        </CheckRow>
      )}
      {backMarks && (
        <p className="small">
          {both
            ? "This PDF has marks on both sides. Cut once per sheet. Choose the file for the side facing up on the mat."
            : "Use the back cut file with the backs facing up on the mat."}{" "}
          Print the fronts first. Backs have no feed arrows, labels or guides. Back cutting is experimental. The builder previews the front cut.
        </p>
      )}
      {mode !== "fronts" && <FeedGuide settings={s} noteText={noteText} cutFromBack={mode === "duplex" && cutMarks === "back"} />}
      {feedIssue && (
        <p className="small">
          <StatusPill tone="warn">Check</StatusPill> {feedIssue}
        </p>
      )}
      {blankBacks > 0 && (
        <p className="small">
          <StatusPill tone="warn">Check</StatusPill>{" "}
          {blankBacks === backs.length
            ? `No card on ${pages!.length === sheets ? "these sheets" : "the sheets chosen"} has a back to print: choose a card back (at the top of the cards), or their backs come out blank.`
            : `${blankBacks} ${blankBacks === 1 ? "card has" : "cards have"} no back face of ${blankBacks === 1 ? "its" : "their"} own and no card back is chosen: ${blankBacks === 1 ? "its back comes" : "their backs come"} out blank. Choose a card back (at the top of the cards) to fill them.`}
        </p>
      )}
      {sheets > 1 && (
        <>
          <Field label={`Sheets (1 to ${sheets}; blank for all)`} error={pages ? undefined : "Write sheets like 1-3, 5"}>
            <input value={range} onChange={(e) => setRange(e.target.value)} placeholder={`1-${sheets}`} disabled={!!busy} />
          </Field>
          {twoSidedPages.length > 0 && regularOnlyPages.length > 0 && (
            <div className="pp-range-picks small">
              <Button size="small" variant={!range.trim() ? "outline" : "quiet"} disabled={!!busy} onClick={() => setRange("")}>
                All (1–{sheets})
              </Button>
              <Button size="small" variant={range.trim() === regularRangeText ? "outline" : "quiet"} disabled={!!busy} onClick={() => setRange(regularRangeText)}>
                Regular backs ({regularRangeText.length <= 36 ? regularRangeText : `${regularOnlyPages.length} sheets`})
              </Button>
              <Button size="small" variant={range.trim() === twoSidedRangeText ? "outline" : "quiet"} disabled={!!busy} onClick={() => setRange(twoSidedRangeText)}>
                Two-sided ({twoSidedRangeText.length <= 36 ? twoSidedRangeText : `${twoSidedPages.length} sheets`})
              </Button>
            </div>
          )}
        </>
      )}
      {twoSidedTotal > 0 && (
        <div className="pp-dfc-guide small">
          {mode === "fronts" && dfcBehindOnSelected > 0 ? (
            <p className="dim">
              {dfcBehindOnSelected} double-faced {dfcBehindOnSelected === 1 ? "card" : "cards"} on {selectedPages.length === 1 ? `sheet ${selectedPages[0]! + 1}` : "these sheets"}{" "}
              will print {dfcBehindOnSelected === 1 ? "its back face" : "their back faces"} on the Backs only (or Fronts and backs) pass.
            </p>
          ) : (
            <p className="dim">
              {regularOnlyPages.length > 0
                ? `${regularOnlyPages.length === 1 ? `Sheet ${regularRangeText} has` : `Sheets ${regularRangeText} have`} regular backs only. ${twoSidedPages.length === 1 ? `Sheet ${twoSidedRangeText} has` : `Sheets ${twoSidedRangeText} have`} ${twoSidedTotal} two-sided double-faced ${twoSidedTotal === 1 ? "card" : "cards"}.`
                : `${twoSidedTotal} two-sided double-faced ${twoSidedTotal === 1 ? "card prints" : "cards print"} ${twoSidedTotal === 1 ? "its back face" : "their back faces"} behind the front on ${twoSidedPages.length === 1 ? `sheet ${twoSidedRangeText}` : `sheets ${twoSidedRangeText}`}.`}
            </p>
          )}
          <Details label="How to print double-faced cards">
            <ol className="pp-dfc-steps">
              <li>
                In <b>Layout → Backs</b>, <b>Two-sided for deck and deck box (2 cards)</b> (default) prints the same two-sided card twice: one goes in the deck, one stays in the
                deck box. <b>Two-sided only (1 card)</b> prints just the one. Keep <b>Put double-faced cards on their own sheets</b>{" "}
                checked so two-sided cards stay on separate final sheet(s).
              </li>
              {turnedByHand(s) ? (
                <>
                  <li>
                    Print <b>Fronts</b> first (every card's front face, including two-sided cards).
                  </li>
                  <li>
                    Turn each sheet over by hand using the feed guide and print <b>Backs only</b> (don't use the printer's automatic duplex). Yama places each double-faced card's
                    back face behind its front—mirrored and rotated to match—and puts the regular card back behind the rest.
                  </li>
                </>
              ) : (
                <>
                  <li>
                    Use <b>Fronts and backs</b> for automatic duplex on the {s.flip} edge, or print <b>Fronts</b> first and turn the sheets over their {s.flip} edge to print{" "}
                    <b>Backs only</b> on the second pass.
                  </li>
                  <li>
                    Yama places each double-faced card's back face behind its front—mirrored and rotated to match—and puts the regular card back behind the rest.
                  </li>
                </>
              )}
            </ol>
          </Details>
        </div>
      )}
      {mode !== "backs" && splitSlots.length > 0 && (
        <p className="small">
          <StatusPill tone="warn">Check</StatusPill> Double-faced cards on {selectedPages.length === 1 ? `sheet ${selectedPages[0]! + 1}` : "these sheets"} are split into 2
          separate cards ({splitNamesSummary}
          {splitSlots.length > 4 ? "…" : ""}). Switch Layout → Backs → Double-faced cards to Two-sided for deck and deck box (2 cards) or Two-sided only (1 card) before
          printing fronts to print them two-sided.
        </p>
      )}
      {mode === "backs" && splitSlots.length > 0 && (
        <div className="pp-split-backs">
          <CheckRow
            checked={pairSplitEnabled}
            disabled={!!busy}
            onChange={(e) => {
              const on = e.target.checked;
              setPairSplitEnabled(on);
              if (on) setExcludedSplitKeys(new Set());
            }}
          >
            Print opposite face behind split double-faced cards (this print only)
          </CheckRow>
          {!pairSplitEnabled ? (
            <p className="small dim">
              {splitSlots.length === 1
                ? `Slot ${splitSlots[0]!.slotNumber} (${splitSlots[0]!.frontLabel}) is split from a double-faced card and will ${hasCommonBack ? "print the regular card back" : "stay blank on the back"} unless checked.`
                : `${splitSlots.length} slots on ${selectedPages.length === 1 ? `sheet ${selectedPages[0]! + 1}` : "these sheets"} (${splitNamesSummary}${splitSlots.length > 4 ? "…" : ""}) are split double-faced faces and will ${hasCommonBack ? "print the regular card back" : "stay blank on the back"} unless checked.`}
            </p>
          ) : (
            <>
              <p className="small">
                {activePairedKeys.size > 0 ? (
                  <>
                    <StatusPill tone="good">One-time</StatusPill> Printing the opposite face behind{" "}
                    {activePairedKeys.size === splitSlots.length
                      ? `${splitSlots.length === 1 ? "this split slot" : `all ${splitSlots.length} split slots`}`
                      : `${activePairedKeys.size} of ${splitSlots.length} split slots`}{" "}
                    (saved project unchanged). Uncheck any slot to {hasCommonBack ? "print the regular card back behind it" : "leave its back blank"} instead.
                  </>
                ) : (
                  <span className="dim">
                    All split slots unchecked — {hasCommonBack ? "printing the regular card back behind them" : "leaving their backs blank"}.
                  </span>
                )}
              </p>
              <ul className="pp-split-slot-list">
                {splitSlots.map((item) => {
                  const checked = !excludedSplitKeys.has(item.key);
                  return (
                    <li key={item.key}>
                      <CheckRow
                        checked={checked}
                        disabled={!!busy}
                        onChange={(e) =>
                          setExcludedSplitKeys((cur) => {
                            const next = new Set(cur);
                            if (e.target.checked) next.delete(item.key);
                            else next.add(item.key);
                            return next;
                          })
                        }
                      >
                        <span>
                          {selectedPages.length > 1 ? `Sheet ${item.sheetNumber}, slot ${item.slotNumber}` : `Slot ${item.slotNumber}`}: <b>{item.frontLabel}</b> front →{" "}
                          {checked ? (
                            <>
                              <b>{item.backLabel}</b> on back
                            </>
                          ) : (
                            <span className="dim">{hasCommonBack ? "card back" : "blank back"}</span>
                          )}
                        </span>
                      </CheckRow>
                    </li>
                  );
                })}
              </ul>
              {selectedPages.length === 1 && activePairSplitBacks && !problem && (
                <Details label={`Preview sheet ${selectedPages[0]! + 1} backs as they will print`}>
                  <div className="pp-export-back-preview">
                    <SheetPreview
                      project={effectiveProject}
                      cutMarks={cutMarks}
                      placed={all[selectedPages[0]!] ?? []}
                      side="back"
                      sheet={selectedPages[0]!}
                      total={sheets}
                      mode="backs"
                      pairSplitBacks={activePairSplitBacks}
                      label={`Sheet ${selectedPages[0]! + 1} backs preview with one-time opposite faces`}
                    />
                  </div>
                </Details>
              )}
            </>
          )}
        </div>
      )}
      {mode === "backs" && (
        <FrontScanPanel
          key={`${scope}-${scanReset}`}
          settings={s}
          profileId={matchedProfile?.id ?? project.settings.profileId}
          override={backOverride}
          onChange={setBackOverride}
          selectedSheets={pages?.length ?? sheets}
          disabled={!!busy}
        />
      )}
      {problem && (
        <p className="small">
          <StatusPill tone="warn">Check</StatusPill> {problem}
        </p>
      )}
      {s.registration === "scm" && <ScmNote s={s} />}
      {banded.length > 0 && (
        <p className="small">
          <StatusPill tone="warn">Check</StatusPill> {alphaBandWords(banded)} (Layout, Cutting machine)
        </p>
      )}
      {underMarks.length > 0 && (
        <p className="small">
          <StatusPill tone="warn">Check</StatusPill> A registration mark would print on the card in slot {underMarks.map((i) => i + 1).join(", ")}. Leave {underMarks.length === 1 ? "it" : "them"} empty
          (Layout, Page and card), use fewer columns or rows, or turn the marks off.
        </p>
      )}
      {lostUploads.length > 0 && (
        <p className="small">
          <StatusPill tone="warn">Check</StatusPill> {lostUploads.slice(0, 5).join(", ")}
          {lostUploads.length > 5 ? ` and ${lostUploads.length - 5} more` : ""}: an uploaded picture this browser doesn't have. Upload it again here, or choose another picture.
        </p>
      )}
      {lostCustomArt.length > 0 && (
        <p className="small">
          <StatusPill tone="warn">Check</StatusPill> {lostCustomArt.slice(0, 5).join(", ")}
          {lostCustomArt.length > 5 ? ` and ${lostCustomArt.length - 5} more` : ""}: custom card artwork isn't in this browser (import its .yama.zip pack in Custom cards, or re-upload the art).
        </p>
      )}
      <p className="small dim">
        {ahead.pictures} {ahead.pictures === 1 ? "picture" : "pictures"}, about {ahead.mb} MB of PDF at {s.dpi} dpi.
        {Object.entries(ahead.by).map(([how, n]) => ` ${n} below ${s.dpi} dpi will be upscaled (${UPSCALE_WORDS[how as Upscale]}).`)}
        {ahead.by.ai
          ? ` AI upscaling downloads ${gpu ? "11" : "5"} MB the first time, then takes ${gpu ? "a few seconds" : "about a minute (this browser can't use the graphics card)"} a picture.`
          : ""}
        {ahead.stamps ? (s.coverStamp ? ` ${ahead.stamps} with a holo stamp: ${s.coverStamp === "spot" ? "left empty for a sticker" : "painted out"}.` : ` ${ahead.stamps} still ${ahead.stamps === 1 ? "has" : "have"} a holo stamp (Layout, Quality: paint them out, or leave a spot for a sticker).`) : ""}
      </p>
      {missing.length > 0 && (
        <p className="small">
          <StatusPill tone="warn">Check</StatusPill> No picture yet for {missing.slice(0, 8).join(", ")}
          {missing.length > 8 ? ` and ${missing.length - 8} more` : ""}. Choose one for each first.
        </p>
      )}
      {activeOverride && (
        <p className="small">
          <StatusPill tone="good">One-time</StatusPill> Printing backs with Turn {activeOverride.backRotate}°, Right {activeOverride.backOffsetX} mm, Down{" "}
          {activeOverride.backOffsetY} mm (saved profile unchanged).
        </p>
      )}
      {busy ? (
        <div className="pp-progress" role="status">
          <progress max={busy.total || 1} value={busy.done} aria-label={busy.label} />
          <span className="small">{busy.label}</span>
          <Button variant="quiet" size="small" onClick={() => stop.current?.abort()}>
            Stop
          </Button>
        </div>
      ) : (
        <ActionBar>
          <Button
            variant="primary"
            disabled={backBlocked || !sheets || !pages?.length || missing.length > 0 || !!problem || underMarks.length > 0 || banded.length > 0 || lostUploads.length > 0 || lostCustomArt.length > 0 || noScmTemplate}
            onClick={() =>
              void run(
                "Getting the pictures",
                (signal, onProgress, now) => buildPdf(now(effectiveProject), mode, { ...(backMarks ? { cutMarks } : {}), pages: pages ?? undefined, pairSplitBacks: activePairSplitBacks, signal, onProgress, profile: wordsFor(!!activeOverride) }),
                fileName({ name: pdfName + suffix }, "pdf"),
                mode,
              )
            }
          >
            Make the PDF
          </Button>
          <Button
            variant="outline"
            disabled={backBlocked || !sheets || !pages?.length || missing.length > 0 || !!problem || underMarks.length > 0 || banded.length > 0 || lostUploads.length > 0 || lostCustomArt.length > 0 || noScmTemplate}
            onClick={() =>
              void run(
                "Getting the pictures",
                (signal, onProgress, now) => buildPdf(now(effectiveProject), mode, { ...(backMarks ? { cutMarks } : {}), pages: pages ?? undefined, pairSplitBacks: activePairSplitBacks, signal, onProgress, profile: wordsFor(!!activeOverride) }),
                fileName({ name: pdfName + suffix }, "pdf"),
                mode,
                { deliver: "open" },
              )
            }
          >
            {canLocalMacPreview() ? "Open in Preview" : "Open PDF"}
          </Button>
        </ActionBar>
      )}
      {preset && (
        <section className="pp-preset" aria-label="In your print dialog">
          <h3>In your print dialog</h3>
          <p className="small">
            Choose <b>paper size {sizeWords(s)}</b> as well: a saved preset can leave it on another size.
          </p>
          <PresetFacts preset={preset} />
        </section>
      )}
      {done && <p className="small" role="status">{done}</p>}
      {logged && <HowItPrinted entry={logged} />}
      {done && scope === "reprint" && reprintSummary.slots > 0 && (
        <div className="pp-reprint-done small">
          <span className="dim">Reprint marks stay checked so you can print backs, download the cut file, or uncheck cards as you inspect them.</span>
          <Button size="small" variant="quiet" onClick={() => editCards(clearReprints)}>
            Clear reprint marks
          </Button>
        </div>
      )}
      {!!error && <ErrorText error={error} small />}
      {s.registration !== "none" && !g.problem && (
        <>
          {both && (
            <>
              <h3>Cut file for</h3>
              <Segmented label="Cut file for" value={fileSide} options={[["front", "Fronts up"], ["back", "Backs up"]]} disabled={!!busy} onChange={(side) => { setFileSide(side); setDone(null); }} />
            </>
          )}
          {cutBorderIssue && (
            <p className="small">
              <StatusPill tone="warn">Check</StatusPill> {cutBorderIssue}
            </p>
          )}
          <ActionBar>
            {!studio3Issue && (
              <Button
                size="small"
                disabled={backBlocked || !!busy || !pages || !sheets || !!cutBorderIssue || !cutSlots.length}
                onClick={() => void run("Writing the Studio file", (_, __, now) => cutTemplateStudio3File(cutProject(now(activeProject)).settings, activeProject, cutSlots), (x) => studio3FileName(cutName, x), undefined, { cut: "studio3" })}
              >
                {both ? (cutFromBack ? "Back cut (.studio3)" : "Front cut (.studio3)") : s.cutMat === "electrostatic" ? "Studio file (.studio3, Electrostatic)" : "Studio file (.studio3)"}
              </Button>
            )}
            <Button size="small" variant="outline" disabled={backBlocked || !!busy || !pages || !sheets || !cutSlots.length || cutScanBlocked} onClick={() => void run("Drawing the cut test", (_, __, now) => cutTestPdf(cutProject(now(activeProject)).settings, activeProject, cutSlots, wordsFor(false), cutFromBack), cutFromBack ? "Back cut test sheet.pdf" : both ? "Front cut test sheet.pdf" : "Cut test sheet.pdf")}>
              Cut test sheet (PDF)
            </Button>
            {studio3Issue && (
              <Button
                size="small"
                variant="outline"
                disabled={backBlocked || !!busy || !pages || !sheets || !cutSlots.length}
                onClick={() => void run("Writing the DXF", (_, __, now) => cutTemplateDxfFile(cutProject(now(activeProject)).settings, activeProject, cutSlots), (x) => cutFileName(cutName, x, "dxf"), undefined, { cut: "dxf" })}
              >
                Cutting template (DXF)
              </Button>
            )}
          </ActionBar>
          {/* The cutting steps say it too, when they show. */}
          {!studio3Issue && !hasCutSteps(s) && studio3Untried(s) && <p className="small dim">{studio3Untried(s)}</p>}
          {mixedCutSheets && (
            <p className="small dim">
              Selected sheets have different numbers of cards: the cut file covers all {cutSlots.length} occupied slots across them (select a partial sheet alone to cut only its
              slots).
            </p>
          )}
        </>
      )}
      {cutFromBack ? (
        <Details label="Cutting from the back" open>
          <ol className="pp-tips">
            <li>Check duplex alignment first with the ordinary front calibration sheet and its front cut file. Keep the same mat offset. Right and down are always as you look at the marks.</li>
            <li>Try plain A4 first at 100%. On the ET-8550 print the front, let it dry, then turn it over and feed the same end first for the back. Check the two sides against light.</li>
            <li>Open the matching back cut file in Studio. Choose CAMEO 5 on the Alpha for three marks. Keep the 297 × 297 mm page and 97 mm bottom inset. Leave the paths as supplied.</li>
            <li>Let both sides dry overnight. Power on the Electrostatic Mat. Lay the sheet <b>backs up</b>, long edge first, paper flush with the top left of the grid and the black square at upper left. Cancel if registration fails.</li>
            <li>The cut test checks the cutter alone in back view. Use its matching file and read any remaining shift facing the marks. Skip the front reader. Add a consistent shift by hand under Cutter → Cut offset (Landed right and Landed down), then download again.</li>
            <li>Test one dry sheet of the same stock before a batch. Check both faces for alignment, fray and ink transfer. Cutting from the back may move the rough edge to the front.</li>
          </ol>
        </Details>
      ) : <SilhouetteCut s={s} slots={cutSlots} backMarks={backMarks} />}

      <Details label="Printing tips">
        <ul className="small pp-tips">
          <li>
            Choose <b>paper size {sizeWords(s)}</b> in the print dialog. A saved macOS preset can leave it on another size, which moves or cuts off the cutting marks.
          </li>
          <li>
            Print at <b>actual size (100%)</b>. "Fit to page" shrinks the cards a few percent and a borderless paper size enlarges them; either way cuts drift. On macOS, always
            re-check Scale 100% after choosing a saved ICC preset (macOS presets often re-enable Scale to Fit). On a sheet of fronts with every slot filled, the printed cards
            measure {Math.round(sizes.cards.w * 10) / 10} × {Math.round(sizes.cards.h * 10) / 10} mm from outside edge to outside edge. The calibration sheet's 50 mm ruler shows
            it too.
          </li>
          {s.registration === "scm" && s.scmBorderless ? (
            <li>
              Set the paper type in the printer's own settings to your card stock or photo paper, at its best quality. Print on the plain paper size if it prints the marks 3.5 mm
              from the edge whole; borderless only with any enlarging (overspray, expansion) off, so they print where they should.
            </li>
          ) : (
            <li>Set the paper type in the printer's own settings to your card stock or photo paper, at its best quality, and turn borderless printing off.</li>
          )}
          <li>
            Print one sheet first. With backs, test feed direction on plain paper, then print the calibration sheet on the <b>same card stock</b> you print cards on (plain paper
            and heavy stock feed differently), hold it to a bright light or phone flashlight, and type its readings in Layout, Backs.
          </li>
          {turnedByHand(s) ? (
            <li>
              Turning the sheet by hand: print the fronts, turn the sheet over and put the {s.flip === "hand-same" ? "same" : "other"} end into the printer first, then print the backs. Try it first with the
              calibration sheet on plain paper.
            </li>
          ) : (
            <li>
              No duplex printer? Choose By hand, {s.flip === "long" ? "same" : "other"} end first under Layout, Backs. Try it first with the calibration sheet
              on plain paper, marking which edge went in first and which side printed.
            </li>
          )}
          <li>Let the ink dry before cutting, longer before it goes on a cutting mat; a corner rounder at about 3 mm gives a card's corners.</li>
          {s.registration !== "none" && cutWords(s) && <li>Cut settings noted for this paper: {cutWords(s)}.</li>}
          <li>
            If prints come out darker or duller than the screen, raise brightness or gamma (Layout, Quality) and save it in a profile — or if you print with an ICC ColorSync
            profile, leave Yama's colour sliders at 0 and gamma at 1.
          </li>
        </ul>
      </Details>

      <Details
        label="More files"
        help={
          <ul className="pp-tips">
            <li>Pictures (ZIP): each card line's front and back picture with bleed, numbered in card order.</li>
            <li>Cutting templates (DXF / SVG): cut outlines only (no marks), shifted by Cut offset. DXF opens in Silhouette Studio Free Edition; SVG needs Designer Edition.</li>
            <li>Calibration sheet: two low-ink pages; held to a light, its scales say how to turn and move the backs (read them in Layout, Backs), and the 50 mm ruler checks actual size. It has the cutter's marks and a scale across every card's edges, front and back, so you can cut it too (read them in Layout, Cutter).</li>
          </ul>
        }
      >
        <ActionBar>
          <Button
            disabled={!!busy || !activeProject.cards.some((c) => (c.besideFace === "back" ? c.back : c.front)) || lostUploads.length > 0 || lostCustomArt.length > 0}
            onClick={() => void run("Making the pictures", (signal, onProgress, now) => buildZip(now(activeProject), { signal, onProgress, backs: zipBacks }), fileName(activeProject, "zip"))}
          >
            Card pictures (ZIP)
          </Button>
          <Button disabled={backBlocked || !!busy || !pages || !sheets || !!g.problem || !cutSlots.length} onClick={() => void run("Writing the DXF", (_, __, now) => cutTemplateDxfFile(cutProject(now(activeProject)).settings, activeProject, cutSlots), (x) => cutFileName(cutName, x, "dxf"), undefined, { cut: "dxf" })}>
            Cutting template (DXF)
          </Button>
          <Button disabled={backBlocked || !!busy || !pages || !sheets || !!g.problem || !cutSlots.length} onClick={() => void run("Drawing the template", (_, __, now) => cutTemplate(cutProject(now(activeProject)), cutSlots), (x) => cutFileName(cutName, x, "svg"), undefined, { cut: "svg" })}>
            Cutting template (SVG)
          </Button>
          <Button disabled={cutFromBack || !!busy || !!grid(calibrationSheetSettings(s)).backProblem} onClick={() => void run("Drawing the sheet", (_, __, now) => calibrationPdf(now(activeProject).settings, wordsFor(false)), "Calibration sheet.pdf", "alignment")}>
            {cutFromBack ? "Calibration sheet (front cuts only)" : `Calibration sheet (${s.calibrationCorrected ? "corrections on" : "raw"})`}
          </Button>
        </ActionBar>
        <CheckRow checked={zipBacks} onChange={(e) => setZipBacks(e.target.checked)}>
          Include backs
        </CheckRow>
        <CheckRow checked={withIds} onChange={(e) => setWithIds(e.target.checked)}>
          Include picture sources
        </CheckRow>
        <ActionBar>
          <CopyButton text={printListText(activeProject, { images: withIds })} label="Copy card list" />
          <Button disabled={!activeProject.cards.length} onClick={() => void saveFile(new Blob([printListText(activeProject, { images: withIds })], { type: "text/plain" }), fileName(activeProject, "txt"))}>Download card list</Button>
        </ActionBar>
      </Details>

      <Details
        label="Order from MakePlayingCards instead"
        help={
          <>
            <p>The same cards and pictures as a MakePlayingCards project, printed and cut by them on card stock. Yama never adds anything to a cart.</p>
            {!helper.version && <p>Download order.xml and open it in MPC Autofill's desktop tool to fill the order.</p>}
          </>
        }
      >
        <Field label="Card stock">
          <select value={stock} onChange={(e) => setStock(e.target.value as MpcStock)}>
            {MPC_STOCKS.map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
          </select>
        </Field>
        <CheckRow checked={foil} onChange={(e) => setFoil(e.target.checked)}>
          Holographic foil
        </CheckRow>
        {mpc.problem && (
          <p className="small">
            <StatusPill tone="warn">Check</StatusPill> {mpc.problem}
          </p>
        )}
        <ActionBar>
          {helper.version && (
            <Button disabled={!mpc.order} onClick={() => mpc.order && helper.send(mpc.order)}>
              Fill in on MakePlayingCards
            </Button>
          )}
          <Button variant="outline" disabled={!mpc.order} onClick={() => mpc.order && void saveFile(new Blob([mpcXml(mpc.order)], { type: "application/xml" }), "order.xml")}>
            Download order.xml
          </Button>
        </ActionBar>
        {helper.reply?.type === "started" && <p className="small">Opened MakePlayingCards in a new tab. Press Fill in on the Yama panel there.</p>}
        {helper.reply?.type === "refused" && (
          <p className="small">
            <StatusPill tone="warn">Check</StatusPill> {helper.reply.error}
          </p>
        )}
      </Details>
      </div>
    </Dialog>
  );
}
