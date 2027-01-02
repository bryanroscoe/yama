// The calibration sheet (core calibration.ts) in Layout, Backs: its PDF, a box for each scale's
// reading, card by card, and the one turn and move of the whole back page they add up to. The
// readings stay here; the settings change only when "Use these numbers" is pressed. Yama moves
// every back together, so nothing here moves one card on its own. Each sheet read goes in the
// calibration log of the print profile the project uses (calibration belongs to the printer): hand
// feeding lands each sheet a little differently, so the average of several sheets beats the last.
import {
  AGREE_DEG,
  AGREE_MM,
  backSettingsWords,
  CALIBRATION_MISFIT,
  calibrationRecord,
  calibrationRecordFits,
  calibrationScales,
  calibrationSheetSettings,
  calibrationSummary,
  cutBorderProblem,
  cutSlotsFor,
  cutTrims,
  fedLike,
  grid,
  parseCalibrationReading,
  readCalibration,
  readingFits,
  sheetTurn,
  sheetTrims,
  studio3Problem,
  studio3Untried,
  tooFarApart,
  type BackFit,
  type CalibrationEdge,
  type CalibrationRecord,
  type PrintSettings,
  type SheetFeed,
  type SheetNote,
  type SheetTurn,
} from "@yama/core/print";
import { useRef, useState } from "react";
import { ActionBar, Button, CheckRow, Details, ErrorText, Field, StatusPill } from "../components/ui";
import { canLocalMacPreview, openPdf, openPendingPdfTab, saveFile } from "../download";
import { calibrationPdf, cutFileName, cutTemplateDxfFile, cutTemplateStudio3File, studio3FileName, type ProfileWords } from "./render";
import { Fold } from "./Fold";
import { rememberCutFile } from "./sheetMade";

const EDGE_WORDS: Record<CalibrationEdge, string> = { top: "Top", bottom: "Bottom", left: "Left side", right: "Right side" };
const mm = (v: number) => `${Math.abs(v).toFixed(2)} mm`;
const signed = (v: number, digits: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(digits)}`;
/** A set of back settings in one short line: "+0.35°, right 0.00, down −0.90". */
const fitText = (f: BackFit) => `${signed(f.backRotate, 2)}°, right ${signed(f.backOffsetX, 2)}, down ${signed(f.backOffsetY, 2)}`;
const TURN_WORDS: Record<SheetTurn, string> = { long: "Long edge", short: "Short edge", hand: "Other end first", "hand-same": "Same end first" };
const feedText = (f: SheetFeed | undefined) => (f ? `${TURN_WORDS[f.flip]}, ${f.landscape ? "landscape" : "portrait"}` : "Not recorded");
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** A corrected sheet whose readings come out this near 0 says the corrections work (as Card Maker's does). */
const WORKING = "Every scale reads about 0: the corrections work. Any change below is within what the sheet can read, so it is optional.";
const WORKS = { spread: CALIBRATION_MISFIT, turn: 0.05, shift: 0.15 };

/** The calibration sheet itself: its PDF, its cut file, and whether its backs print corrected. */
export function CalibrationSheet({ settings: s, onToggle, profile, now, primary = false, busy = false }: { settings: PrintSettings; /** The settings with their numbers as they are at this moment, for a project that follows its profile. */ now?: (s: PrintSettings) => Promise<PrintSettings>; onToggle: (corrected: boolean) => void; profile?: ProfileWords; /** The page's main button. */ primary?: boolean; /** The numbers are being saved: no sheet or cut file is made from them yet. */ busy?: boolean }) {
  const g = grid(calibrationSheetSettings(s));
  const scales = calibrationScales(s, g);
  // The sheet has every card's place, so its cut file does too: the project's own cuts only the places its cards fill.
  const cutSlots = cutSlotsFor(s);
  const { pageW, pageH, trims } = sheetTrims(s, cutSlots);
  const studio = !studio3Problem(s) && !cutBorderProblem(pageW, pageH, cutTrims(trims, s), s);
  const untried = studio ? studio3Untried(s) : null;
  const corrected = s.calibrationCorrected;
  const make = async (what: "sheet" | "open" | "cut") => {
    const tab = what === "open" && now ? openPendingPdfTab("Building Calibration sheet.pdf…") : null;
    const x = now ? await now(s) : s;
    if (what === "cut") {
      rememberCutFile(x, profile?.gear);
      return studio
        ? saveFile(cutTemplateStudio3File(x, undefined, cutSlots), studio3FileName("Calibration sheet", x))
        : saveFile(cutTemplateDxfFile(x, undefined, cutSlots), cutFileName("Calibration sheet", x, "dxf"));
    }
    return what === "open" ? openPdf(calibrationPdf(x, profile), "Calibration sheet.pdf", tab) : saveFile(calibrationPdf(x, profile), "Calibration sheet.pdf");
  };
  return (
    <>
      <ActionBar>
        <Button size="small" variant={primary ? "primary" : undefined} disabled={busy || !!g.backProblem || !scales.length} onClick={() => void make("sheet")}>
          Calibration sheet (PDF)
        </Button>
        <Button size="small" variant="outline" disabled={busy || !!g.backProblem || !scales.length} onClick={() => void make("open")}>
          {canLocalMacPreview() ? "Open in Preview" : "Open"}
        </Button>
        {s.registration !== "none" && (
          <Button
            size="small"
            variant="outline"
            disabled={busy || !!g.backProblem || !trims.length}
            onClick={() => void make("cut")}
          >
            Its cut file ({studio ? ".studio3" : "DXF"})
          </Button>
        )}
      </ActionBar>
      {untried && <p className="small dim">{untried}</p>}
      <CheckRow
        checked={corrected}
        onChange={(e) => onToggle(e.target.checked)}
        hint={`${
          corrected
            ? "On: its backs print with Turn the backs, Backs right and Backs down, so a working fix reads 0 on every scale."
            : "Off: its backs print raw, as if those were all 0, to measure the printer from scratch."
        } The sheet's label says which it was.`}
      >
        Print the calibration sheet with these corrections
      </CheckRow>
    </>
  );
}

/** A log as a reader shows it. */
export interface ReaderLog<R> {
  id?: string;
  /** The profile it's reached through. */
  profile: string;
  /** Whose sheets they are, when a printer and paper or a cutter keeps them: "ET-8550 with Matte 250g". */
  of?: string;
  paper?: string;
  records: R[];
  /** Why a sheet isn't counted, by its id. */
  notes?: Record<string, SheetNote>;
}
/** The log, named: its gear's, or else the profile's own. */
export const logName = (log: Pick<ReaderLog<unknown>, "profile" | "of">) => log.of ?? `"${log.profile}"`;

/** Under a logged sheet: its paper, and why it isn't counted. */
export function SheetWords({ paper, note }: { paper?: string; note?: SheetNote }) {
  return (
    <>
      {(paper || note?.profilePaper) && <div className="small dim">{paper || `${note!.profilePaper} (the profile's paper)`}</div>}
      {note?.copy && <div className="small">Same sheet as another here: counted once</div>}
      {note?.beforeStudio && <div className="small">From before the cutter was calibrated in Studio</div>}
    </>
  );
}

/** Uses a sheet's numbers, and settles once they're saved. `paper`: another paper than the profile's, when it was on one. `from`: the settings it was read with, when their mat or turn is another than now: the numbers are for that one. */
export type UseNumbers<N> = (next: N, paper?: string, from?: PrintSettings) => unknown;
/** The arguments after the numbers: nothing for a sheet of the settings' own paper, mat and turn. */
export const sheetOf = (live: PrintSettings, read: PrintSettings, paper?: string): [paper?: string, from?: PrintSettings] =>
  read.cutMat !== live.cutMat || sheetTurn(read) !== sheetTurn(live) ? [paper, read] : paper ? [paper] : [];

export function CalibrationReader({
  settings: live,
  onToggle,
  onApply,
  log,
  logPending = false,
  logBusy = false,
  onRecord,
  onSkip,
  onRemove,
  newId = () => crypto.randomUUID().replace(/-/g, ""),
  profile,
  now,
  ownPage = false,
  place = "",
  failed,
}: {
  settings: PrintSettings;
  onToggle: (corrected: boolean) => void;
  /** If it fails the readings stay, to use again. */
  onApply: UseNumbers<BackFit>;
  /** Whose numbers these are now: the profile's printer and paper, by id. */
  place?: string;
  /** Why a sheet or its numbers weren't saved: shown by the buttons. */
  failed?: unknown;
  /** The calibration log of the profile this project uses; null when it uses none, so there's nowhere to keep one. */
  log?: ReaderLog<CalibrationRecord> | null;
  /** The profile's log hasn't loaded (still loading, or failed): a sheet waits for it rather than going unlogged. */
  logPending?: boolean;
  /** A change to the log is being saved: the average waits for it, so it is never taken from the old log. */
  logBusy?: boolean;
  /** Adds a sheet to that log; the readings stay until it is saved. */
  onRecord?: (record: CalibrationRecord) => Promise<unknown>;
  /** Leaves a sheet out of the average, or puts it back, by its id. */
  onSkip?: (id: string, skip: boolean) => void;
  /** Takes a sheet out of the log, by its id. */
  onRemove?: (id: string) => void;
  newId?: () => string;
  /** The profile the sheet's settings line names (profileWords). */
  profile?: ProfileWords;
  now?: (s: PrintSettings) => Promise<PrintSettings>;
  /** On the Calibrate page: the sheet is made in a step of its own, and the boxes are the page rather than a fold. */
  ownPage?: boolean;
}) {
  // A sheet whose numbers weren't saved stays as it was printed: the profile may have other numbers, or another turn, by now.
  const [held, setHeld] = useState<PrintSettings | null>(null);
  const s = held ?? live;
  // The sheet as printed: with the back corrections, or raw.
  const g = grid(calibrationSheetSettings(s));
  const scales = calibrationScales(s, g);
  const corrected = s.calibrationCorrected;
  // Readings belong to the sheet they were read off: this page, these cards, these back settings.
  // Any change to those (a number typed in, an undo, a profile, another card size) clears them, so
  // a correction is never worked out from settings the sheet wasn't printed with.
  const at = (v: number) => Math.round(v * 1000) / 1000;
  const layoutOf = (s: PrintSettings, g: ReturnType<typeof grid>, scales: ReturnType<typeof calibrationScales>) =>
    [g.pageW, g.pageH, s.flip, s.calibrationCorrected, ...(s.calibrationCorrected ? [s.backRotate, s.backOffsetX, s.backOffsetY] : []), ...scales.map((k) => `${k.card}${k.edge}@${at(k.zero.x)},${at(k.zero.y)}`)].join(" ");
  const layout = layoutOf(s, g, scales);
  const [typed, setTyped] = useState<{ layout: string; values: Record<string, string> }>({ layout, values: {} });
  const values = typed.layout === layout ? typed.values : {};
  const key = (i: number) => `${scales[i]!.card}-${scales[i]!.edge}`;
  const name = (i: number) => `card ${scales[i]!.card} ${EDGE_WORDS[scales[i]!.edge].toLowerCase()}`;
  const parsed = scales.map((_, i) => parseCalibrationReading(values[key(i)] ?? ""));
  const unreadable = scales.flatMap((_, i) => ((values[key(i)] ?? "").trim() && !parsed[i] ? [name(i)] : []));
  const wrongWay = scales.flatMap((k, i) => (parsed[i] && !readingFits(k, parsed[i]!) ? [name(i)] : []));
  const readings = scales.map((k, i) => (parsed[i] && readingFits(k, parsed[i]!) ? parsed[i]!.value : null));
  const fix = readings.some((v) => v !== null) ? readCalibration(s, readings, scales) : null;
  const cards = [...new Set(scales.map((k) => k.card))];
  const works = fix && typeof fix !== "string" && corrected && fix.checked && fix.spread <= WORKS.spread && Math.abs(fix.turn) < WORKS.turn && Math.hypot(fix.x, fix.y) < WORKS.shift;
  const records = log?.records ?? [];
  const applies = records.filter((r) => fedLike(r, live));
  const summary = calibrationSummary(applies);
  const corrections = live.backRotate !== 0 || live.backOffsetX !== 0 || live.backOffsetY !== 0;
  const fedAnotherWay = corrections && records.length > 0 && !applies.length;
  const usedPaperMap = new Map<string, string>();
  for (const r of applies) {
    if (r.skip) continue;
    const trimmed = r.paper?.trim();
    if (!trimmed) continue;
    const k = trimmed.toLowerCase();
    if (!usedPaperMap.has(k)) usedPaperMap.set(k, trimmed);
  }
  const usedPapers = [...usedPaperMap.values()];
  const mixedPaper = usedPapers.length > 1;
  const [paper, setPaper] = useState(log?.paper ?? "");
  const [paperTouched, setPaperTouched] = useState(false);
  const activePaper = paperTouched ? paper : (log?.paper ?? paper);
  const [saving, setSaving] = useState(false);
  // One id per set of readings, kept across a failed save: a save the server took whose answer
  // was lost then comes back as the same sheet, which the log keeps once.
  const [sheetId, setSheetId] = useState(newId);
  const [unlogged, setUnlogged] = useState(false);
  // As in CutReader: the settings or profile can change while a sheet is being saved, and then its numbers aren't for them.
  const liveGrid = held ? grid(calibrationSheetSettings(live)) : g;
  const target = `${layoutOf(live, liveGrid, held ? calibrationScales(live, liveGrid) : scales)} ${live.landscape} ${live.profileId ?? ""} ${log?.id ?? log?.profile ?? ""}`;
  const latest = useRef(target);
  latest.current = target;
  const [moved, setMoved] = useState(false);
  // The printer's log for another paper, when this sheet was on one: its numbers go there too.
  const other = log?.of && log.paper && activePaper.trim() && activePaper.trim().toLowerCase() !== log.paper.trim().toLowerCase() ? activePaper.trim() : undefined;
  const [went, setWent] = useState<{ paper: string; set: boolean } | null>(null);
  // Where the numbers were for when the first reading was typed: it can change under a half-read sheet.
  const readAt = useRef<{ place: string; paper: string } | null>(null);
  const [switched, setSwitched] = useState(false);
  /** Nothing was set: the sheet stays the one of the paper it was read on, whichever the profile has when it's used again. */
  const holdPaper = (on = activePaper) => {
    if (paperTouched || !on) return;
    setPaper(on);
    setPaperTouched(true);
    paperHeld.current = true;
  };
  const paperHeld = useRef(false);
  const release = () => {
    setHeld(null);
    if (paperHeld.current) {
      paperHeld.current = false;
      setPaperTouched(false);
    }
  };
  /** Whether they were saved; the caller shows why not. */
  const apply = async (next: BackFit, of: ReturnType<typeof sheetOf> = []) => {
    setSaving(true);
    try {
      await onApply(next, ...of);
      return true;
    } catch {
      return false;
    } finally {
      setSaving(false);
    }
  };
  /**
   * Keeps this sheet in the profile's log, then uses its numbers if asked and clears the boxes for
   * the next one. If saving fails, nothing changes, so the readings stay to try again.
   */
  const keep = async (next?: BackFit) => {
    const read = readAt.current;
    readAt.current = null;
    setSwitched(!!read && read.place !== place);
    setMoved(false);
    if (read && read.place !== place) return holdPaper(read.paper);
    const record = fix && typeof fix !== "string" ? calibrationRecord(s, readings, fix, today(), sheetId, scales, activePaper) : null;
    // A sheet read this far off was misread: its numbers still apply (held at the limits), but it stays out of the log.
    setUnlogged(!!record && !!log && !calibrationRecordFits(record));
    setWent(null);
    setHeld(s);
    if (record && log && onRecord && calibrationRecordFits(record)) {
      setSaving(true);
      try {
        await onRecord(record);
      } catch {
        return holdPaper(); // the caller shows the error
      } finally {
        setSaving(false);
      }
      if (latest.current !== target) {
        setMoved(!!next);
        return next ? holdPaper() : clear();
      }
    }
    if (next && !(await apply(next, sheetOf(live, s, other)))) return holdPaper();
    if (other) setWent({ paper: other, set: !!next });
    clear();
  };
  const clear = () => {
    release();
    setTyped({ layout, values: {} });
    setSheetId(newId());
  };
  const sheetWords = corrected
    ? `a sheet printed with the corrections on, at ${held ? "these numbers" : "the numbers set now"} (${backSettingsWords(s)}): if they work, every scale reads 0`
    : "a raw sheet, printed with the corrections off: the readings are the whole fix, from 0";

  return (
    <div className="pp-gauges">
      {!ownPage && (
        <>
          <CalibrationSheet settings={live} onToggle={onToggle} profile={profile} now={now} />
          <p className="small dim">
            Two low-ink pages. Test feed direction on plain paper first, then calibrate on the <b>same card stock</b> you print cards on (plain paper and heavy stock can feed in
            opposite vertical directions on rear-fed printers). Print page 1, then page 2 on its other side, and hold it against a window, bright lamp or phone flashlight with the
            back's writing upright. {s.registration === "none" ? "It has a scale across every card's edges too, front and back: cut it to see where your cuts land." : "It has the Silhouette marks and a scale across every card's edges, front and back: after reading it against the light, cut it with its cut file (every card's place, however few your project fills) and type where the cut crossed them in Cutter, Read the cut test sheet."}
          </p>
        </>
      )}
      {fedAnotherWay && (
        <>
          <p className="small pp-layout-warn">
            <StatusPill tone="warn">Check</StatusPill> Every logged sheet was fed another way, so these corrections may not fit.
          </p>
          <ActionBar>
            <Button size="small" variant="outline" disabled={saving} onClick={() => void apply({ backRotate: 0, backOffsetX: 0, backOffsetY: 0 })}>
              Set the corrections to 0
            </Button>
          </ActionBar>
        </>
      )}
      {scales.length > 0 && (
        <Fold label="Type the calibration readings" open={ownPage}>
          <p className="small dim">
            For each card, by the number printed on it, type where the line crosses each scale: R or L and the mm on its top and bottom scales, D or U on its sides, like R 0.5 or
            U 0.3 (0 on the blue line, or a signed number: plus is R or D). Leave a box empty if you can't read it. Read {sheetWords}. Yama works out one
            turn and one move for the whole back page: the printer prints it as one piece.
          </p>
          {log && (
            <Field label="Paper or card stock used (optional)">
              <input
                type="text"
                maxLength={120}
                placeholder="e.g. Koala DS Matte 250g"
                value={activePaper}
                disabled={saving}
                onChange={(e) => {
                  setPaperTouched(true);
                  setPaper(e.target.value);
                }}
              />
            </Field>
          )}
          {cards.map((card) => (
            <fieldset key={card} className="pp-gauge-card">
              <legend>Card {card}</legend>
              <div className="pp-pair">
                {scales.map((k, i) =>
                  k.card === card ? (
                    <Field
                      key={key(i)}
                      className="pp-num"
                      label={
                        <>
                          {EDGE_WORDS[k.edge]} <span className="dim">{k.reads === "x" ? "R/L" : "D/U"}</span>
                        </>
                      }
                    >
                      <input
                        type="text"
                        placeholder={k.reads === "x" ? "R 0.5" : "D 0.5"}
                        autoComplete="off"
                        aria-label={`Card ${card}, ${EDGE_WORDS[k.edge].toLowerCase()} scale, reading in mm`}
                        value={values[key(i)] ?? ""}
                        // The sheet being saved is these readings: they clear once it is in the log.
                        disabled={saving}
                        onChange={(e) => {
                          const all = { ...values, [key(i)]: e.target.value };
                          if (!Object.values(values).some((v) => v.trim())) readAt.current = { place, paper: activePaper };
                          if (!Object.values(all).some((v) => v.trim())) release();
                          setTyped({ layout, values: all });
                          setSheetId(newId());
                          setUnlogged(false);
                        }}
                      />
                    </Field>
                  ) : null,
                )}
              </div>
            </fieldset>
          ))}
          {unreadable.length > 0 && <p className="small pp-layout-warn">Not a reading: {list(unreadable)}. Type R, L, D or U and a number, like R 0.5.</p>}
          {wrongWay.length > 0 && <p className="small pp-layout-warn">Top and bottom scales read R or L, side scales D or U: check {list(wrongWay)}.</p>}
          {/* Always there, so a screen reader announces the first result as well as later ones. */}
          <p className="small visually-hidden" aria-live="polite">
            {fix && typeof fix !== "string" ? `${works ? `${WORKING} ` : ""}Turn the backs ${fix.next.backRotate}, Backs right ${fix.next.backOffsetX}, Backs down ${fix.next.backOffsetY}.` : (fix ?? "")}
          </p>
          {typeof fix === "string" && <p className="small dim">{fix}</p>}
          {fix && typeof fix !== "string" && (
            <div className="pp-gauge-result">
              <p className="small">
                The back page needs turning{" "}
                <strong>{Math.abs(fix.turn) < 0.005 ? "0.00°" : `${Math.abs(fix.turn).toFixed(2)}° ${fix.turn > 0 ? "clockwise" : "anticlockwise"}`}</strong> and moving{" "}
                <strong>
                  {mm(fix.x)} {fix.x < 0 ? "left" : "right"}
                </strong>
                ,{" "}
                <strong>
                  {mm(fix.y)} {fix.y < 0 ? "up" : "down"}
                </strong>
                , as you hold the back ({fix.used} {fix.used === 1 ? "reading" : "readings"}).
              </p>
              {fix.spread > CALIBRATION_MISFIT ? (
                <p className="small pp-layout-warn">
                  <StatusPill tone="warn">Check</StatusPill> The readings miss one move of the whole page by {mm(fix.spread)} on average (most at {name(fix.worst.index)}, by{" "}
                  {mm(fix.worst.by)}): look for a misread or an L typed as R, and check the sheet printed at 100%.
                </p>
              ) : (
                <p className="small dim">{fix.checked ? `The readings fit one move of the whole page within ${mm(fix.spread)}.` : "Read more scales to check for a misread."}</p>
              )}
              {works && (
                <p className="small">
                  <StatusPill tone="good">Working</StatusPill> {WORKING}
                </p>
              )}
              {!corrected && fix.checked && fix.spread <= CALIBRATION_MISFIT && (
                <p className="small dim">After using these, turn on Print the calibration sheet with these corrections and print it again: if they work, every scale reads 0.</p>
              )}
              {fix.clamped && (
                <p className="small pp-layout-warn">
                  <StatusPill tone="warn">Check</StatusPill> That's further than Turn the backs (±3°) or Backs right and down (±50 mm) go, so these are held at the limit: check the readings.
                </p>
              )}
              {other && (
                <p className="small">
                  This sheet was on {other}, not {log!.paper}: its numbers are for that paper, and {log!.paper} keeps its own.
                </p>
              )}
              {sheetTurn(s) !== sheetTurn(live) && (
                <p className="small">
                  This sheet was turned another way than now: its numbers are saved for {feedText({ flip: s.flip, landscape: s.landscape }).toLowerCase()}.
                </p>
              )}
              <p className="small">
                Turn the backs {s.backRotate}° → <strong>{fix.next.backRotate}°</strong>, Backs right {s.backOffsetX} → <strong>{fix.next.backOffsetX}</strong> mm, Backs down{" "}
                {s.backOffsetY} → <strong>{fix.next.backOffsetY}</strong> mm.
              </p>
              <ActionBar>
                <Button
                  size="small"
                  disabled={logPending || saving}
                  onClick={() => void keep(fix.next)}
                >
                  Use these numbers
                </Button>
                {log && (
                  <Button size="small" variant="outline" disabled={saving} onClick={() => void keep()}>
                    Only add this sheet to the log
                  </Button>
                )}
              </ActionBar>
              {!!failed && <ErrorText error={failed} small />}
              {log ? (
                <p className="small dim">Either way the sheet goes in the calibration log of {other ? other : logName(log)}.</p>
              ) : (
                log === null && <p className="small dim">Save these settings as a profile to keep a calibration log.</p>
              )}
            </div>
          )}
          {went && (
            <p className="small" role="status">
              The sheet is in the log of {went.paper}{went.set ? ", and so are its numbers" : ""}.
            </p>
          )}
          {switched && (
            <p className="small pp-layout-warn" role="status">
              <StatusPill tone="warn">Check</StatusPill> The printer or paper changed since you started reading this sheet, so nothing was saved. If it's right now, press it again.
            </p>
          )}
          {moved && (
            <p className="small pp-layout-warn">
              <StatusPill tone="warn">Check</StatusPill> The sheet is in the log, but the settings changed while it was saving, so the back alignment was left as it is.
            </p>
          )}
          {unlogged && (
            <p className="small pp-layout-warn">
              <StatusPill tone="warn">Check</StatusPill> The last sheet wasn't added to the log: a reading is further off than a calibration sheet can measure, so it was misread.
            </p>
          )}
        </Fold>
      )}
      {log && records.length > 0 && (
        <Details label={`Calibration log (${records.length})`}>
          <p className="small dim">The calibration log of {logName(log)}. Untick a sheet that was misfed or misread to leave it out of the average. Sheets fed another way than {feedText({ flip: live.flip, landscape: live.landscape }).toLowerCase()} are left out.</p>
          <div className="pp-cal-log">
            <table className="plain">
              <thead>
                <tr>
                  <th>Use</th>
                  <th>Date</th>
                  <th>Printed with</th>
                  <th>Says it should be</th>
                  <th className="r">Fit</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {records.map((r, i) => ({ r, i, note: r.id ? log.notes?.[r.id] : undefined })).map(({ r, i, note }) => (
                  <tr key={r.id ?? i} className={r.skip || !fedLike(r, live) ? "few" : undefined}>
                    <td>
                      <input
                        type="checkbox"
                        checked={!r.skip && fedLike(r, live)}
                        disabled={!r.id || logBusy || !fedLike(r, live) || !!note?.copy}
                        aria-label={`Use sheet ${i + 1} in the average`}
                        onChange={(e) => r.id && onSkip?.(r.id, !e.target.checked)}
                      />
                    </td>
                    <td title={[r.paper, r.note].filter(Boolean).join(" — ") || undefined}>
                      {r.date}
                      <div className="small dim">{feedText(r.fed)}</div>
                      <SheetWords paper={r.paper} note={note} />
                    </td>
                    <td>{r.printedWith.corrected ? fitText(r.printedWith) : "Raw"}</td>
                    <td>{fitText(r.says)}</td>
                    <td className="r">{mm(r.spread)}</td>
                    <td>
                      <Button size="small" variant="quiet" danger disabled={!r.id || logBusy} aria-label={`Remove sheet ${i + 1} from the log`} onClick={() => r.id && onRemove?.(r.id)}>
                        Remove
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {summary ? (
            <div className="pp-gauge-result">
              <p className="small">
                {summary.sheets === 1 ? "One sheet says" : `${summary.sheets} sheets average`} <strong>{fitText(summary.average)}</strong>.
                {summary.sheets > 1 && ` They differ by up to ${summary.range.backRotate.toFixed(2)}°, ${summary.range.backOffsetX.toFixed(2)} mm right and ${summary.range.backOffsetY.toFixed(2)} mm down.`}
              </p>
              {summary.sheets < 2 ? (
                <p className="small dim">Print another sheet to see whether the printer lands the same way twice.</p>
              ) : summary.agree ? (
                <p className="small dim">
                  They agree within {AGREE_DEG}° and {AGREE_MM} mm: the average is as close as this printer feeds.
                </p>
              ) : tooFarApart(summary) ? (
                <p className="small pp-layout-warn">
                  <StatusPill tone="warn">Too far apart</StatusPill> Don't use this average: the paper probably sat in different places in the feeder. Untick the sheets that aren't how it feeds now, and keep the
                  side guides snug and where they are.
                </p>
              ) : (
                <p className="small pp-layout-warn">
                  <StatusPill tone="warn">Varies</StatusPill> They don't agree: each sheet lands a little differently. Use the average rather than the last sheet, and feed the same way every time.
                </p>
              )}
              {mixedPaper && (
                <p className="small pp-layout-warn">
                  <StatusPill tone="warn">Mixed paper</StatusPill> Used sheets list different stocks ({usedPapers.join(", ")}). Plain paper and heavy card stock feed differently:
                  untick mismatched sheets before applying the average.
                </p>
              )}
              <p className="small">
                Turn the backs {live.backRotate}° → <strong>{summary.average.backRotate}°</strong>, Backs right {live.backOffsetX} → <strong>{summary.average.backOffsetX}</strong> mm, Backs down{" "}
                {live.backOffsetY} → <strong>{summary.average.backOffsetY}</strong> mm.
              </p>
              <ActionBar>
                <Button
                  size="small"
                  disabled={
                    logBusy ||
                    mixedPaper ||
                    tooFarApart(summary) ||
                    (summary.average.backRotate === live.backRotate && summary.average.backOffsetX === live.backOffsetX && summary.average.backOffsetY === live.backOffsetY)
                  }
                  onClick={() => void apply({ ...summary.average })}
                >
                  Use the average
                </Button>
              </ActionBar>
            </div>
          ) : (
            <p className="small dim">{applies.length ? "Every sheet is left out of the average." : "No sheet fed this way yet."}</p>
          )}
        </Details>
      )}
      {!!failed && (!fix || typeof fix === "string") && <ErrorText error={failed} small />}
    </div>
  );
}
