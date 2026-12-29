// Reading the cut test sheet (core cutTestPages) back, in Layout, Cutter. One sheet, two looks:
// its lettered paper-edge gauges before cutting (where the printer put the page, and whether at
// 100%), then every card's scales on the mat after cutting (where the cutter put the cut). The cut
// readings fit one shift, which Cut offset cancels, and a turn and stretch, which it can't (core
// shared/cutFit.ts). Each sheet goes in the cut log of the print profile the project uses, kept by
// mat, so the offset to use is the average of several sheets, not the last.
// The calibration sheet's front has these same scales and its backs have their own: with those read
// too, the same button sets the back alignment (core readBackEdges). A calibration sheet is read
// from what it was printed and cut with (sheetMade.ts, checked against its label), whatever the
// project has now, so its numbers can be used, more of it read, and used again without adding up.
import {
  backEdgeScales,
  calibrationFrontGauges,
  calibrationFrontScales,
  CALIBRATION_MISFIT,
  CUT_AGREE_MM,
  CUT_BEND,
  CUT_MISFIT,
  CUT_ON_LINE,
  CUT_OUTLIER,
  cutRadius,
  cutRecordFits,
  cutScaleKey,
  cutSummary,
  cutTestGauges,
  cutTestRecord,
  cutTestScales,
  grid,
  parseCalibrationReading,
  readBackEdges,
  readCutTest,
  readCutTestGauges,
  type BackFit,
  type CutFit,
  type CutMat,
  type CutRecord,
  type CutTestScale,
  type PrintSettings,
} from "@yama/core/print";
import { fmtDateTime } from "@yama/core";
import { useEffect, useRef, useState } from "react";
import { ActionBar, Button, Details, ErrorText, Field, StatusPill } from "../components/ui";
import { logName, SheetWords, sheetOf, type ReaderLog, type UseNumbers } from "./CalibrationReader";
import { Fold } from "./Fold";
import { lastSheet, madeWith, onSheetMade, type SheetMade } from "./sheetMade";

const EDGE_WORDS: Record<CutTestScale["edge"], string> = { top: "Top", bottom: "Bottom", left: "Left side", right: "Right side" };
const MAT_WORDS: Record<CutMat, string> = { sticky: "Standard mat", electrostatic: "Electrostatic mat" };
const mm = (v: number) => `${Math.abs(v).toFixed(2)} mm`;
const signed = (v: number, digits = 2) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(digits)}`;
const offsetText = (f: CutFit) => `right ${signed(f.cutShiftX)}, down ${signed(f.cutShiftY)}`;
const way = (v: number, plus: string, minus: string) => `${mm(v)} ${v < 0 ? minus : plus}`;
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
/** A print this far from 100% (mm per 100 mm) is scaled, not just paper cut a little off size. */
const SCALED = 0.4;
/** A number as a sheet's label prints it, like +0.35 or −0.6; null when it isn't one. */
const signedNumber = (text: string): number | null => {
  const t = text.trim().replace(",", ".").replace("−", "-");
  const n = Number(t);
  return t && Number.isFinite(n) && Math.abs(n) <= 50 ? n : null;
};
/** Gauge readings: mm from the paper's edge, like 4.2. */
const gaugeValue = (text: string): number | null => {
  const t = text.trim().replace(/\s*mm$/i, "").replace(",", ".");
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n <= 20 ? n : NaN;
};

type Sheet = "cut" | "calibration";

/** What a calibration sheet is taken to be printed with until told: the last one made in this browser for its printer, paper, turn, cutter and mat, else the settings now. */
const startFrom = (project: PrintSettings, gear?: string) => {
  const last = lastSheet(project, gear);
  return { madeAt: last?.at ?? null, started: last?.made ?? madeWith(project) };
};

/** What a calibration sheet was printed with, as its back's label says, and cut with, as its cut file's name does. */
const MADE_FIELDS: [keyof SheetMade, string, string][] = [
  ["backRotate", "Turn the backs", "°"],
  ["backOffsetX", "Backs right", "mm"],
  ["backOffsetY", "Backs down", "mm"],
  ["cutShiftX", "Landed right", "mm"],
  ["cutShiftY", "Landed down", "mm"],
];

/** The scales and gauges one of the two sheets prints, with what it was printed with in place of the project's own settings. */
function sheetParts(sheet: Sheet, project: PrintSettings, slots: number[], made: SheetMade) {
  // With the sheet's own alignment as the settings, corrections on or off comes to the same thing.
  const s: PrintSettings = sheet === "calibration" ? { ...project, ...made, calibrationCorrected: true } : project;
  // A calibration sheet has every card's scales, however few of them the project's own cards fill.
  const scales = sheet === "calibration" ? calibrationFrontScales(s) : cutTestScales(s, slots);
  const gauges = sheet === "calibration" ? calibrationFrontGauges(s) : cutTestGauges(s);
  const g = grid(s);
  const at = (v: number) => Math.round(v * 1000) / 1000;
  // Readings belong to the sheet they were read off: these cards, this mat, and for the cut test
  // this offset, so one is never worked out from a cut file the sheet wasn't cut with.
  const layout = [
    sheet,
    g.pageW,
    g.pageH,
    s.cutMat,
    ...(sheet === "cut" ? [s.cutShiftX, s.cutShiftY] : [s.flip]),
    ...scales.map((k) => `${cutScaleKey(k)}@${at(k.at.x)},${at(k.at.y)}`),
    ...gauges.map((x) => `${x.label}${x.edge}@${at(x.at.x)},${at(x.at.y)}`),
  ].join(" ");
  return { s, scales, gauges, layout };
}

export function CutReader({
  settings: live,
  slots,
  onApply,
  onApplyBacks,
  log,
  logPending = false,
  logBusy = false,
  onRecord,
  onSkip,
  onRemove,
  newId = () => crypto.randomUUID().replace(/-/g, ""),
  gear,
  ownPage = false,
  place = "",
  failed,
}: {
  settings: PrintSettings;
  /** The slots the cut test sheet prints (cutSlotsFor), so the card numbers match the sheet. */
  slots: number[];
  /** If it fails the readings stay, to use again. */
  onApply: UseNumbers<CutFit>;
  /** Whose numbers these are now: the profile's cutter, printer and paper, by id. */
  place?: string;
  /** Why a sheet or its numbers weren't saved: shown by the buttons. */
  failed?: unknown;
  /** Sets the back alignment from the calibration sheet's back edges; without it their boxes aren't shown. */
  onApplyBacks?: UseNumbers<BackFit>;
  /** The cut log of the profile this project uses; null when it uses none, so there's nowhere to keep one. */
  log?: ReaderLog<CutRecord> | null;
  /** The profile's log hasn't loaded: a sheet waits for it rather than going unlogged. */
  logPending?: boolean;
  /** A change to the log is being saved: the average waits for it. */
  logBusy?: boolean;
  onRecord?: (record: CutRecord) => Promise<unknown>;
  onSkip?: (id: string, skip: boolean) => void;
  onRemove?: (id: string) => void;
  newId?: () => string;
  /** The profile's printer, paper and cutter (sheetMade.ts `gearOf`), whose last calibration sheet this reads. */
  gear?: string;
  /** On the Calibrate page: starts on the calibration sheet, and the boxes are the page rather than a fold. */
  ownPage?: boolean;
}) {
  // A sheet whose numbers weren't saved stays as it was cut: the profile may have another mat, or other numbers, by now.
  const [held, setHeld] = useState<PrintSettings | null>(null);
  const project = held ?? live;
  const [sheet, setSheet] = useState<Sheet>(ownPage ? "calibration" : "cut");
  // What the calibration sheet was printed with: typed off its label, else the last one made in this browser, else the settings now.
  const [madeText, setMadeText] = useState<Partial<Record<keyof SheetMade, string>>>({});
  // Kept as they were when the sheet was picked: using its readings changes the settings, and must not change what it was printed with.
  const [{ madeAt, started }, setStarted] = useState(() => startFrom(project, gear));
  // This calibration sheet's readings have been used or logged: they stay, but only as this sheet's.
  const [used, setUsed] = useState(false);
  // Its record in the log, so reading more of it replaces that one: one sheet counts once.
  const [logged, setLogged] = useState<{ id: string; profile: string } | null>(null);
  const madeOf = (k: keyof SheetMade) => (madeText[k] === undefined ? started[k] : signedNumber(madeText[k]));
  const badMade = (sheet === "calibration" ? MADE_FIELDS : []).filter(([k]) => madeOf(k) === null).map(([, label]) => label);
  const made = Object.fromEntries(MADE_FIELDS.map(([k]) => [k, madeOf(k) ?? 0])) as unknown as SheetMade;
  const { s, scales, gauges, layout } = sheetParts(sheet, project, slots, made);
  const g = grid(s);
  const backs = sheet === "calibration" && onApplyBacks && !g.backProblem ? backEdgeScales(s) : [];
  const [typed, setTyped] = useState<{ layout: string; values: Record<string, string> }>({ layout, values: {} });
  const values = typed.layout === layout ? typed.values : {};
  const setValue = (k: string, v: string) => {
    const all = { ...values, [k]: v };
    if (!Object.values(values).some((x) => x.trim())) readAt.current = { place, paper: activePaper };
    if (!Object.values(all).some((x) => x.trim())) release();
    setTyped({ layout, values: all });
    // The backs aren't in the cut log: reading them after the fronts is still the same sheet there.
    if (!k.startsWith("back-")) setSheetId(newId());
    setUnlogged(false);
    setMoved(false);
  };
  const name = (i: number) => `card ${scales[i]!.card} ${EDGE_WORDS[scales[i]!.edge].toLowerCase()}`;
  const parsed = scales.map((k) => parseCalibrationReading(values[cutScaleKey(k)] ?? ""));
  // On the cut test sheet a card's sides read R or L and its top and bottom D or U.
  const fits = (k: Pick<CutTestScale, "reads">, r: { dir: string | null }) => !r.dir || (k.reads === "x" ? r.dir === "R" || r.dir === "L" : r.dir === "D" || r.dir === "U");
  const unreadable = scales.flatMap((k, i) => ((values[cutScaleKey(k)] ?? "").trim() && !parsed[i] ? [name(i)] : []));
  const wrongWay = scales.flatMap((k, i) => (parsed[i] && !fits(k, parsed[i]!) ? [name(i)] : []));
  const readings = scales.map((k, i) => (parsed[i] && fits(k, parsed[i]!) ? parsed[i]!.value : null));
  const fit = !badMade.length && readings.some((v) => v !== null) ? readCutTest(s, readings, scales) : null;
  const gaugeReads = gauges.map((x) => gaugeValue(values[`gauge-${x.label}`] ?? ""));
  const badGauges = gauges.flatMap((x, i) => (Number.isNaN(gaugeReads[i]) ? [x.label] : []));
  const paperRead = readCutTestGauges(
    s,
    gauges,
    gaugeReads.map((v) => (v === null || Number.isNaN(v) ? null : v)),
  );
  const cards = [...new Set(scales.map((k) => k.card))];
  const backCards = [...new Set(backs.map((k) => k.card))];
  const backKey = (k: { card: number; edge: CutTestScale["edge"] }) => `back-${k.card}-${k.edge}`;
  const backName = (i: number) => `back of card ${backs[i]!.card} ${EDGE_WORDS[backs[i]!.edge].toLowerCase()}`;
  const backParsed = backs.map((k) => parseCalibrationReading(values[backKey(k)] ?? ""));
  const backBad = backs.flatMap((k, i) => ((values[backKey(k)] ?? "").trim() && (!backParsed[i] || !fits(k, backParsed[i]!)) ? [backName(i)] : []));
  const backReadings = backs.map((k, i) => (backParsed[i] && fits(k, backParsed[i]!) ? backParsed[i]!.value : null));
  const backRead = backReadings.some((v) => v !== null);

  const records = log?.records ?? [];
  // Whose log it is, by id: a profile can be renamed while a sheet is read.
  const logId = log?.id ?? log?.profile ?? "";
  const summary = cutSummary(records, live.cutMat);
  const otherMat = records.filter((r) => !r.skip && r.mat !== live.cutMat).length;
  const [paper, setPaper] = useState(log?.paper ?? "");
  const [paperTouched, setPaperTouched] = useState(false);
  const activePaper = paperTouched ? paper : (log?.paper ?? paper);
  const [saving, setSaving] = useState(false);
  const [sheetId, setSheetId] = useState(newId);
  const [unlogged, setUnlogged] = useState(false);
  // What a sheet's numbers are for: these can change while it is being saved, and then its offset
  // (worked out from the old mat, offset or profile) must not land on the new ones.
  const now = [live.cutShiftX, live.cutShiftY, live.backRotate, live.backOffsetX, live.backOffsetY];
  const target = `${held ? sheetParts(sheet, live, slots, made).layout : layout} ${now.join(" ")} ${MADE_FIELDS.map(([k]) => made[k]).join(" ")} ${s.profileId ?? ""} ${logId}`;
  const latest = useRef(target);
  latest.current = target;
  const [moved, setMoved] = useState(false);
  // The backs' numbers are the paper's this sheet was on, when that isn't the profile's.
  const backsPaper = log?.paper && activePaper.trim() && activePaper.trim().toLowerCase() !== log.paper.trim().toLowerCase() ? activePaper.trim() : undefined;

  /** Starts on a sheet: a calibration sheet from the last one made here, with these readings (none unless they're its own). */
  const start = (next: Sheet, kept: Record<string, string> = {}) => {
    const from = startFrom(live, gear);
    release();
    setStarted(from);
    setMadeText({});
    setSheet(next);
    setTyped({ layout: sheetParts(next, live, slots, from.started).layout, values: kept });
    setSheetId(newId());
    setUsed(false);
    setLogged(null);
    setUnlogged(false);
    setMoved(false);
  };
  // A sheet made while this is open (in Export) is the one to read, unless another's numbers are being typed.
  const untouched = !used && !Object.keys(madeText).length && !Object.values(values).some((v) => v.trim());
  const refresh = useRef(() => {});
  refresh.current = () => {
    if (untouched) setStarted(startFrom(live, gear));
  };
  useEffect(() => onSheetMade(() => refresh.current()), []);
  // Another printer, paper, turn, cutter or mat: its own last sheet, not the one before's.
  useEffect(() => refresh.current(), [live.profileId, gear, live.flip, live.landscape, live.cutMat]);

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
  const apply = async (saves: () => unknown[]) => {
    setSaving(true);
    try {
      await Promise.all(saves());
      return true;
    } catch {
      return false;
    } finally {
      setSaving(false);
    }
  };

  const keep = async (next?: CutFit) => {
    const read = readAt.current;
    readAt.current = null;
    setSwitched(!!read && read.place !== place);
    setMoved(false);
    if (read && read.place !== place) return holdPaper(read.paper);
    // The log's gauges are the cut test sheet's letters; the calibration front's numbers aren't kept there.
    const gaugeMap = sheet === "calibration" ? {} : Object.fromEntries(gauges.flatMap((x, i) => (typeof gaugeReads[i] === "number" && !Number.isNaN(gaugeReads[i]) ? [[x.label, gaugeReads[i] as number]] : [])));
    const record = fit && typeof fit !== "string" ? cutTestRecord(s, scales, readings, fit, today(), sheetId, { paper: activePaper, gauges: gaugeMap }) : null;
    setUnlogged(!!record && !!log && !cutRecordFits(record));
    setHeld(project);
    if (record && log && onRecord && cutRecordFits(record)) {
      setSaving(true);
      try {
        await onRecord(record);
      } catch {
        return holdPaper(); // the caller shows the error
      } finally {
        setSaving(false);
      }
      if (sheet === "calibration") {
        if (logged && logged.id !== sheetId && logged.profile === logId) onRemove?.(logged.id);
        setLogged({ id: sheetId, profile: logId });
        setUsed(true);
      }
      if (latest.current !== target) {
        setMoved(!!next);
        return next ? holdPaper() : release();
      }
    }
    const saves = () => [onApply(next!, ...sheetOf(live, project)), backFix && onApplyBacks?.(backFix.next, ...sheetOf(live, project, backsPaper))];
    if (next && !(await apply(saves))) return holdPaper();
    release();
    // A calibration sheet's readings stay: they give the same settings however often they're used, and its backs may still be to read.
    if (sheet === "calibration") {
      if (next) setUsed(true);
      return;
    }
    setTyped({ layout, values: {} });
    setSheetId(newId());
  };

  const reading = fit && typeof fit !== "string" ? fit : null;
  const misread = !!reading && reading.checked && (reading.spread > CUT_MISFIT || reading.worst.by > CUT_OUTLIER);
  // The backs, less the cut's own error: only once the front's readings can be trusted for it.
  const backResult = backRead && reading && !misread ? readBackEdges(s, { fit: reading, readings, scales }, backReadings, backs) : null;
  const backFit = backResult && typeof backResult !== "string" ? backResult : null;
  const backMisread = !!backFit && (backFit.spread > CALIBRATION_MISFIT || backFit.worst.by > CUT_OUTLIER);
  const backFix = backFit && !backMisread ? backFit : null;
  const bent = !!reading && !misread && reading.bend > CUT_BEND;
  const asNow = made.cutShiftX === project.cutShiftX && made.cutShiftY === project.cutShiftY;
  const onLine = (sheet === "cut" || asNow) && !!reading && !misread && !bent && reading.checked && reading.covers && Math.hypot(reading.shift.x, reading.shift.y) <= CUT_ON_LINE;
  // Which of the turn and stretch does more of what an offset can't, to say where to look.
  const turnPart = reading ? (Math.abs(reading.turn) * Math.PI * Math.max(g.pageW, g.pageH)) / 360 : 0;
  const stretchPart = reading ? (Math.max(Math.abs(reading.stretch.x), Math.abs(reading.stretch.y)) * Math.max(g.pageW, g.pageH)) / 200 : 0;

  if (!scales.length) return null;
  return (
    <Fold label="Read the cut test sheet" open={ownPage}>
      <Field label="Sheet you printed">
        <select
          value={sheet}
          disabled={saving}
          onChange={(e) => {
            // Both sheets have the same scales on the cards they share: what's typed stays, unless it was already used as this sheet's.
            start(e.target.value as Sheet, used ? {} : values);
          }}
        >
          <option value="cut">Cut test sheet</option>
          <option value="calibration">Calibration sheet</option>
        </select>
      </Field>
      {sheet === "calibration" && (
        <fieldset className="pp-gauge-card is-wide">
          <legend>Printed and cut with</legend>
          <p className="small dim">
            Check these: the backs' turn and move are on the back's label (0 if it says raw), and Landed right and down are in the name of the cut file you cut it with, after R and D
            (0 if the name has neither).{" "}
            {madeAt ? `They start as the last calibration sheet made in this browser, ${fmtDateTime(madeAt, { year: false })}.` : "They start as the settings when you picked this sheet."} The new numbers are worked out from these, so it's fine if you've
            already used the reading against the light.
          </p>
          <div className="pp-pair">
            {MADE_FIELDS.map(([k, label, unit]) => (
              <Field key={k} className="pp-num" label={`${label} (${unit})`}>
                <input
                  type="text"
                  autoComplete="off"
                  aria-label={`Printed with: ${label}`}
                  value={madeText[k] ?? String(started[k])}
                  disabled={saving}
                  onChange={(e) => {
                    setMadeText({ ...madeText, [k]: e.target.value });
                    setSheetId(newId());
                  }}
                />
              </Field>
            ))}
          </div>
          {badMade.length > 0 && <p className="small pp-layout-warn">Not a number: {list(badMade)}.</p>}
        </fieldset>
      )}
      <p className="small dim">
        One sheet, read twice: the cut test sheet, or the front of the calibration sheet (Backs), which has the same marks and scales. <b>Before cutting</b>, photograph it or read the edge gauges: the printer. <b>After cutting</b>, with the sheet still on the mat, read
        every scale by its card's number: the cutter. Type where the line sits on each, like R 0.3 or U 0.5 (0 on the red line, or a signed number: plus is R or D). Leave a box
        empty if you can't read it.
      </p>
      {cutRadius(s) > 0 && (
        <p className="small dim">
          Look at the corners too: the cut should follow each red curve, and the lines round it are 0.5 mm apart. If the straight edges are on the red but the corners aren't, Cut offset can't fix it:
          that's the blade turning. Try cutting slower, and check the blade isn't worn or dirty.
        </p>
      )}
      {gauges.length > 0 && (
        <fieldset className="pp-gauge-card is-wide">
          <legend>Before cutting: edge gauges</legend>
          <p className="small dim">The gap from the paper's edge to each blue line, in mm (4 if the print sits right).</p>
          <div className="pp-pair">
            {gauges.map((x) => (
              <Field key={x.label} className="pp-num" label={`${x.label} ${x.edge === "top" ? "top" : x.edge === "bottom" ? "bottom" : x.edge === "left" ? "left side" : "right side"}`}>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="4.0"
                  autoComplete="off"
                  aria-label={`Gauge ${x.label}, gap from the paper's edge in mm`}
                  value={values[`gauge-${x.label}`] ?? ""}
                  disabled={saving}
                  onChange={(e) => setValue(`gauge-${x.label}`, e.target.value)}
                />
              </Field>
            ))}
          </div>
          {badGauges.length > 0 && <p className="small pp-layout-warn">Not a gap in mm: gauge {list(badGauges)}.</p>}
          {paperRead && <PaperResult read={paperRead} />}
        </fieldset>
      )}
      {log && (
        <Field label="Paper or card stock used (optional)">
          <input
            type="text"
            maxLength={120}
            placeholder="e.g. plain copy paper"
            value={activePaper}
            disabled={saving}
            onChange={(e) => {
              setPaperTouched(true);
              setPaper(e.target.value);
            }}
          />
        </Field>
      )}
      <p className="small dim">
        After cutting on the {MAT_WORDS[s.cutMat].toLowerCase()}, with Cut offset {offsetText({ cutShiftX: s.cutShiftX, cutShiftY: s.cutShiftY })} mm in its cut file:
      </p>
      {cards.map((card) => (
        <fieldset key={card} className="pp-gauge-card">
          <legend>Card {card}</legend>
          <div className="pp-pair">
            {scales.map((k) =>
              k.card === card ? (
                <Field
                  key={cutScaleKey(k)}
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
                    aria-label={`Card ${card}, ${EDGE_WORDS[k.edge].toLowerCase()} scale, where the cut crosses it in mm`}
                    value={values[cutScaleKey(k)] ?? ""}
                    disabled={saving}
                    onChange={(e) => setValue(cutScaleKey(k), e.target.value)}
                  />
                </Field>
              ) : null,
            )}
          </div>
        </fieldset>
      ))}
      {backs.length > 0 && (
        <Details label="Backs of a cut calibration sheet">
          <p className="small dim">
            Cut a calibration sheet printed on both sides? Turn the cards over and read the red scales across their edges, by the number on the back. Yama takes off what the cut
            itself missed by (the readings above) and works out the back alignment. Good for card stock too thick or shiny to see through.
          </p>
          {backCards.map((card) => (
            <fieldset key={card} className="pp-gauge-card">
              <legend>Back of card {card}</legend>
              <div className="pp-pair">
                {backs.map((k) =>
                  k.card === card ? (
                    <Field
                      key={backKey(k)}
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
                        aria-label={`Back of card ${card}, ${EDGE_WORDS[k.edge].toLowerCase()} scale, where the cut crosses it in mm`}
                        value={values[backKey(k)] ?? ""}
                        disabled={saving}
                        onChange={(e) => setValue(backKey(k), e.target.value)}
                      />
                    </Field>
                  ) : null,
                )}
              </div>
            </fieldset>
          ))}
          {backBad.length > 0 && <p className="small pp-layout-warn">Not a reading: {list(backBad)}. Side scales read R or L, top and bottom scales D or U, like R 0.5.</p>}
          {backRead && !reading && <p className="small dim">Read the fronts' scales above too: the backs are worked out against where the cut landed.</p>}
          {backRead && misread && <p className="small dim">Check the fronts' readings first: the backs are worked out against them.</p>}
          {typeof backResult === "string" && <p className="small dim">{backResult}</p>}
        </Details>
      )}
      {unreadable.length > 0 && <p className="small pp-layout-warn">Not a reading: {list(unreadable)}. Type R, L, D or U and a number, like R 0.5.</p>}
      {wrongWay.length > 0 && <p className="small pp-layout-warn">Side scales read R or L, top and bottom scales D or U: check {list(wrongWay)}.</p>}
      <p className="small visually-hidden" aria-live="polite">
        {reading ? `Cut offset right ${reading.next.cutShiftX}, down ${reading.next.cutShiftY}.` : typeof fit === "string" ? fit : ""}
      </p>
      {typeof fit === "string" && <p className="small dim">{fit}</p>}
      {reading && (
        <div className="pp-gauge-result">
          <p className="small">
            The cut landed <strong>{way(reading.shift.x, "right", "left")}</strong> and <strong>{way(reading.shift.y, "down", "up")}</strong> of the print, on average (
            {reading.used} {reading.used === 1 ? "reading" : "readings"}).
          </p>
          {misread ? (
            <p className="small pp-layout-warn">
              <StatusPill tone="warn">Check</StatusPill> The readings miss one shift, turn and stretch of the whole cut by {mm(reading.spread)} on average (most at {name(reading.worst.index)}, by{" "}
              {mm(reading.worst.by)}): look for a misread or an L typed as R, or the sheet moved on the mat while it cut.
            </p>
          ) : bent ? (
            <p className="small pp-layout-warn">
              <StatusPill tone="warn">Not only a shift</StatusPill> The cut is also turned {Math.abs(reading.turn).toFixed(2)}° {reading.turn >= 0 ? "clockwise" : "anticlockwise"} and{" "}
              {reading.stretch.x >= 0 ? "longer" : "shorter"} by {Math.abs(reading.stretch.x).toFixed(2)} mm per 100 mm across, {reading.stretch.y >= 0 ? "longer" : "shorter"} by{" "}
              {Math.abs(reading.stretch.y).toFixed(2)} down: that moves the cut up to {mm(reading.bend)} at some edges, which no Cut offset cancels.{" "}
              {turnPart >= stretchPart
                ? "A turn is the sheet sitting crooked on the mat or a mark read wrong: push the sheet square into the mat's corner, keep the marks clean and well lit, and cut it again."
                : "A stretch is the print not at 100% (check Scale to Fit is off and the gauges above), or the cutter's own distance setting (Silhouette's Cut Line Distance calibration: only if every sheet shows the same stretch)."}
            </p>
          ) : (
            <p className="small dim">
              {reading.checked
                ? reading.model === "full" && reading.covers
                  ? `The readings fit one shift within ${mm(reading.left)}: no turn or stretch worth fixing.`
                  : `The readings fit within ${mm(reading.spread)}. Read cards in opposite corners of the sheet to check for a turn or stretch too: from one part of it, either looks like a shift.`
                : "Read more scales to check for a misread."}
            </p>
          )}
          {onLine && (
            <p className="small">
              <StatusPill tone="good">On the line</StatusPill> The cut lands within what the sheet can read: Cut offset is right as it is.
            </p>
          )}
          {reading.clamped && (
            <p className="small pp-layout-warn">
              <StatusPill tone="warn">Check</StatusPill> That's further than Cut offset goes (±3 mm), so it is held at the limit: check the readings and the mat.
            </p>
          )}
          {project.cutMat !== live.cutMat && (
            <p className="small">
              This sheet was cut on the {MAT_WORDS[project.cutMat].toLowerCase()}, not the {MAT_WORDS[live.cutMat].toLowerCase()} set now: its numbers are saved for the {MAT_WORDS[project.cutMat].toLowerCase()}.
            </p>
          )}
          <p className="small">
            Landed right {project.cutShiftX} → <strong>{reading.next.cutShiftX}</strong> mm, Landed down {project.cutShiftY} → <strong>{reading.next.cutShiftY}</strong> mm.
          </p>
          {backMisread && (
            <p className="small pp-layout-warn">
              <StatusPill tone="warn">Check</StatusPill> The backs' readings miss one move of the whole page by {mm(backFit!.spread)} on average (most at {backName(backFit!.worst.index)}): look for a
              misread. The back alignment stays as it is.
            </p>
          )}
          {backFix && (
            <p className="small">
              Turn the backs {project.backRotate}° → <strong>{backFix.next.backRotate}°</strong>, Backs right {project.backOffsetX} → <strong>{backFix.next.backOffsetX}</strong> mm, Backs down{" "}
              {project.backOffsetY} → <strong>{backFix.next.backOffsetY}</strong> mm.{" "}
              {backFix.clamped
                ? "That's as far as they go: check the readings."
                : backFix.checked
                  ? `The backs' readings fit one move of the whole page within ${mm(backFix.spread)}.`
                  : "Read more of the backs' scales to check for a misread."}
            </p>
          )}
          {sheet === "calibration" && reading.next.cutShiftX === project.cutShiftX && reading.next.cutShiftY === project.cutShiftY && (!backFix || (backFix.next.backRotate === project.backRotate && backFix.next.backOffsetX === project.backOffsetX && backFix.next.backOffsetY === project.backOffsetY)) && (
            <p className="small">
              <StatusPill tone="good">Set</StatusPill> {ownPage ? "The profile" : "This project"} has these numbers.
            </p>
          )}
          <ActionBar>
            <Button size="small" disabled={logPending || saving} onClick={() => void keep(reading.next)}>
              Use these numbers
            </Button>
            {log && (
              <Button size="small" variant="outline" disabled={saving} onClick={() => void keep()}>
                Only add this sheet to the log
              </Button>
            )}
            {sheet === "calibration" && used && (
              <Button size="small" variant="quiet" disabled={saving} onClick={() => start("calibration")}>
                Read another sheet
              </Button>
            )}
          </ActionBar>
          {!!failed && <ErrorText error={failed} small />}
          {log ? (
            <p className="small dim">
              Either way the sheet goes in the cut log of {logName(log)}.{backFix ? ` The backs' numbers are only set${backsPaper ? `, for ${backsPaper}` : ""}, not logged.` : ""}
            </p>
          ) : (
            log === null && <p className="small dim">Save these settings as a profile to keep a cut log.</p>
          )}
        </div>
      )}
      {switched && (
        <p className="small pp-layout-warn" role="status">
          <StatusPill tone="warn">Check</StatusPill> The printer, paper or cutter changed since you started reading this sheet, so nothing was saved. If it's right now, press it again.
        </p>
      )}
      {moved && (
        <p className="small pp-layout-warn">
          <StatusPill tone="warn">Check</StatusPill> The sheet is in the log, but the settings changed while it was saving, so Cut offset was left as it is.
        </p>
      )}
      {unlogged && (
        <p className="small pp-layout-warn">
          <StatusPill tone="warn">Check</StatusPill> The last sheet wasn't added to the log: a reading is past the end of its scale, or the turn or stretch is more than a cutter makes, so it was misread.
        </p>
      )}
      <p className="small dim">
        Fix a shift in one place: Cut offset here (kept for the cutter, by mat) or Silhouette Studio's own Print &amp; Cut calibration on the machine, never both. If both mats read the
        same shift, it's the machine: calibrate it in Studio, note the day under Studio calibration, and cut a new test here.
      </p>
      {log && records.length > 0 && (
        <Details label={`Cut log (${records.length})`}>
          <p className="small dim">
            The cut log of {logName(log)}. Untick a sheet that moved on the mat or was misread to leave it out of the average. Only sheets cut on the {MAT_WORDS[live.cutMat].toLowerCase()} count
            for it{otherMat ? ` (${otherMat} on the other mat)` : ""}.
          </p>
          <div className="pp-cal-log">
            <table className="plain">
              <thead>
                <tr>
                  <th>Use</th>
                  <th>Date</th>
                  <th>Cut with</th>
                  <th>Says it should be</th>
                  <th className="r">Turn, stretch</th>
                  <th className="r">Fit</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {records.map((r, i) => ({ r, i, note: r.id ? log.notes?.[r.id] : undefined })).map(({ r, i, note }) => (
                  <tr key={r.id ?? i} className={r.skip || r.mat !== live.cutMat ? "few" : undefined}>
                    <td>
                      <input
                        type="checkbox"
                        checked={!r.skip && r.mat === live.cutMat}
                        disabled={!r.id || logBusy || r.mat !== live.cutMat || !!note?.copy || !!note?.beforeStudio}
                        aria-label={`Use cut sheet ${i + 1} in the average`}
                        onChange={(e) => r.id && onSkip?.(r.id, !e.target.checked)}
                      />
                    </td>
                    <td title={[r.paper, r.note].filter(Boolean).join(" — ") || undefined}>
                      {r.date}
                      <div className="small dim">{MAT_WORDS[r.mat]}</div>
                      <SheetWords paper={r.paper} note={note} />
                    </td>
                    <td>{offsetText(r.cutWith)}</td>
                    <td>{offsetText(r.says)}</td>
                    <td className="r">
                      {signed(r.turn)}°, {signed(r.stretchX)} / {signed(r.stretchY)}
                    </td>
                    <td className="r">{mm(r.spread)}</td>
                    <td>
                      <Button size="small" variant="quiet" danger disabled={!r.id || logBusy} aria-label={`Remove cut sheet ${i + 1} from the log`} onClick={() => r.id && onRemove?.(r.id)}>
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
                {summary.sheets === 1 ? "One sheet says" : `${summary.sheets} sheets average`} <strong>{offsetText(summary.average)}</strong>.
                {summary.sheets > 1 && ` They differ by up to ${summary.range.cutShiftX.toFixed(2)} mm right and ${summary.range.cutShiftY.toFixed(2)} mm down.`}
              </p>
              {summary.sheets < 2 ? (
                <p className="small dim">Cut another sheet to see whether the cutter lands the same way twice.</p>
              ) : summary.agree ? (
                <p className="small dim">They agree within {CUT_AGREE_MM} mm: the average is as close as this cutter cuts.</p>
              ) : (
                <p className="small pp-layout-warn">
                  <StatusPill tone="warn">Varies</StatusPill> They don't agree: each sheet lands a little differently. Use the average, and load the mat the same way every time.
                </p>
              )}
              <p className="small">
                Landed right {live.cutShiftX} → <strong>{summary.average.cutShiftX}</strong> mm, Landed down {live.cutShiftY} → <strong>{summary.average.cutShiftY}</strong> mm.
              </p>
              <ActionBar>
                <Button
                  size="small"
                  disabled={logBusy || (summary.average.cutShiftX === live.cutShiftX && summary.average.cutShiftY === live.cutShiftY)}
                  onClick={() => void apply(() => [onApply({ ...summary.average })])}
                >
                  Use the average
                </Button>
              </ActionBar>
            </div>
          ) : (
            <p className="small dim">No sheet cut on the {MAT_WORDS[live.cutMat].toLowerCase()} yet.</p>
          )}
        </Details>
      )}
      {!!failed && !reading && <ErrorText error={failed} small />}
    </Fold>
  );
}

/** What the edge gauges say about the print on the paper. */
function PaperResult({ read }: { read: NonNullable<ReturnType<typeof readCutTestGauges>> }) {
  const scaled = [read.scaleX, read.scaleY].some((v) => v !== null && Math.abs(v) > SCALED);
  const parts = [
    read.x !== null && `${way(read.x, "right", "left")}`,
    read.y !== null && `${way(read.y, "down", "up")}`,
  ].filter(Boolean) as string[];
  const sizes = [read.scaleX !== null && `${signed(read.scaleX)} mm per 100 mm across`, read.scaleY !== null && `${signed(read.scaleY)} down`].filter(Boolean) as string[];
  // Plus is bigger than it should be.
  return (
    <>
      <p className="small">
        {parts.length ? <>The print sits {list(parts)} on the paper. </> : "Read gauges on opposite edges to see where the print sits. "}
        {sizes.length > 0 && <>Its size is off by {list(sizes)} (plus is bigger). </>}
        {read.turn === null && parts.length > 0 && <>Read both gauges on one edge to tell a turn from a shift.</>}
        {read.turn !== null && <>It is turned {Math.abs(read.turn).toFixed(2)}° {read.turn >= 0 ? "clockwise" : "anticlockwise"} on the paper.</>}
      </p>
      {scaled ? (
        <p className="small pp-layout-warn">
          <StatusPill tone="warn">Scaled</StatusPill> That's more than paper cut a little off size: the printer didn't print at 100%. Turn Scale to Fit off (and borderless expansion, if
          any) before cutting, or the cut can't match.
        </p>
      ) : (
        <p className="small dim">
          Where the print sits on the paper doesn't move the cut: the cutter finds the marks. It matters for how near the cards come to the paper's edge.
        </p>
      )}
    </>
  );
}
