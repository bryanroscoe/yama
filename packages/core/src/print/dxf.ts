import type { Rect } from "./layout";
import { cardContourPoints, type Point2D } from "./silhouette";

const n = (v: number) => (Math.round(v * 1000) / 1000).toString();

function layerEntry(name: string, aciColor: number): string {
  return ["0", "LAYER", "2", name, "70", "0", "62", String(aciColor), "6", "CONTINUOUS"].join("\n");
}

function polylineEntity(layer: string, points: Point2D[], pageH: number, closed = true): string {
  const lines: string[] = ["0", "POLYLINE", "8", layer, "66", "1", "70", closed ? "1" : "0"];
  for (const pt of points) {
    lines.push("0", "VERTEX", "8", layer, "10", n(pt.x), "20", n(pageH - pt.y), "30", "0");
  }
  lines.push("0", "SEQEND");
  return lines.join("\n");
}

/**
 * Generates an ASCII DXF R12 (AC1009) cut file in exact millimetres.
 * Opens in every edition of Silhouette Studio (including the free Basic Edition):
 * - `CUT` (ACI colour 1 = Red): outer card trim outlines (square or rounded corners).
 *
 * Holds NO registration marks: Studio treats every shape in a DXF as a line to cut, so marks
 * drawn inside the file would be cut out instead of scanned. Turn on registration marks in
 * Studio's Page Setup -> Registration Marks panel; the printed sheet carries matching marks.
 */
export function cutTemplateDxf(pageW: number, pageH: number, trims: Rect[], radius: number): string {
  const entities = trims.map((trim) => polylineEntity("CUT", cardContourPoints(trim, radius), pageH, true));
  return [
    "0",
    "SECTION",
    "2",
    "HEADER",
    "9",
    "$ACADVER",
    "1",
    "AC1009",
    "9",
    "$INSUNITS",
    "70",
    "4",
    "9",
    "$MEASUREMENT",
    "70",
    "1",
    "9",
    "$EXTMIN",
    "10",
    "0",
    "20",
    "0",
    "30",
    "0",
    "9",
    "$EXTMAX",
    "10",
    n(pageW),
    "20",
    n(pageH),
    "30",
    "0",
    "0",
    "ENDSEC",
    "0",
    "SECTION",
    "2",
    "TABLES",
    "0",
    "TABLE",
    "2",
    "LAYER",
    "70",
    "1",
    layerEntry("CUT", 1),
    "0",
    "ENDTAB",
    "0",
    "ENDSEC",
    "0",
    "SECTION",
    "2",
    "ENTITIES",
    ...entities,
    "0",
    "ENDSEC",
    "0",
    "EOF",
    "",
  ].join("\n");
}
