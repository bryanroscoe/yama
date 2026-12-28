// Reading the cut test sheet (sheet.ts cutTestPages) back: its scales and gauges as this project
// lays them out, fitted by the shared cutFit.ts, and the record its print profile's cut log keeps.
// Bryan, 27 Dec 2026: "I should have one that I take a picture of and send to you to get the
// numbers ... another one where I then cut it ... Then we should know by how much it's off on the
// cutter and if the cutter needs to be adjusted." One sheet, photographed twice: before cutting
// (the gauges: the printer) and after (the scales: the cutter).
import { grid } from "./layout";
import { gaugeAlong, PAPER_GAP, type PaperGauge } from "./paperGauges";
import { CUT_TEST_REACH, cutTestScales, type CutTestScale } from "./sheet";
import { fitCut, readPaperGauges, type CutReading, type CutRecord, type PaperReading } from "./shared/cutFit";
import type { PrintSettings } from "./types";

/** A scale's key in a cut record and the reader: "<card>-<edge>", like 3-left. */
export const cutScaleKey = (k: Pick<CutTestScale, "card" | "edge">) => `${k.card}-${k.edge}`;

/** What a cut test sheet cut with this project's cut file says: `readings` follow `scales` (mm, plus for R or D, null where unread). */
export function readCutTest(s: PrintSettings, readings: (number | null | undefined)[], scales: CutTestScale[] = cutTestScales(s)): CutReading | string {
  const g = grid(s);
  return fitCut({ cutShiftX: s.cutShiftX, cutShiftY: s.cutShiftY }, { w: g.pageW, h: g.pageH }, scales, readings);
}

/** What its paper-edge gauges say, read before cutting: `readings` follow `gauges` (mm from the paper's edge to the blue line). */
export function readCutTestGauges(s: PrintSettings, gauges: PaperGauge[], readings: (number | null | undefined)[]): PaperReading | null {
  const g = grid(s);
  return readPaperGauges(
    { w: g.pageW, h: g.pageH },
    PAPER_GAP,
    gauges.map((x) => ({ edge: x.edge, along: gaugeAlong(x) })),
    readings,
  );
}

/** A cut sheet's record for its profile's cut log. */
export function cutTestRecord(
  s: PrintSettings,
  scales: CutTestScale[],
  readings: (number | null | undefined)[],
  fit: CutReading,
  date: string,
  id?: string,
  extra?: { paper?: string; gauges?: Record<string, number>; note?: string },
): CutRecord {
  const read = Object.fromEntries(scales.flatMap((k, i) => (typeof readings[i] === "number" && Number.isFinite(readings[i]) ? [[cutScaleKey(k), readings[i] as number]] : [])));
  const paper = extra?.paper?.trim();
  const note = extra?.note?.trim();
  return {
    ...(id ? { id } : {}),
    date,
    mat: s.cutMat,
    cutWith: { cutShiftX: s.cutShiftX, cutShiftY: s.cutShiftY },
    readings: read,
    says: fit.says,
    turn: fit.turn,
    stretchX: fit.stretch.x,
    stretchY: fit.stretch.y,
    spread: fit.spread,
    ...(extra?.gauges && Object.keys(extra.gauges).length ? { gauges: extra.gauges } : {}),
    ...(paper ? { paper } : {}),
    ...(note ? { note } : {}),
  };
}

/**
 * Whether a record is fit for the log: every reading on its scale (a cut can't cross one further
 * out than it reaches), and a turn and stretch a real cutter could make. Beyond those the sheet
 * was misread; its numbers may still be used, but it stays out of the average.
 */
export function cutRecordFits(r: CutRecord): boolean {
  return Object.values(r.readings).every((v) => Math.abs(v) <= CUT_TEST_REACH + 0.25) && Math.abs(r.turn) <= 2 && Math.abs(r.stretchX) <= 3 && Math.abs(r.stretchY) <= 3;
}
