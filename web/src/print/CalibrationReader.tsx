// The calibration sheet (core calibration.ts) in Layout, Backs: its PDF, a box for each scale's
// reading, card by card, and the one turn and move of the whole back page they add up to. The
// readings stay here; the settings change only when "Use these numbers" is pressed. Yama moves
// every back together, so nothing here moves one card on its own.
import { CALIBRATION_MISFIT, calibrationScales, grid, parseCalibrationReading, readCalibration, readingFits, type CalibrationEdge, type PrintSettings } from "@yama/core/print";
import { useState } from "react";
import { ActionBar, Button, Details, Field, StatusPill } from "../components/ui";
import { saveFile } from "../download";
import { calibrationPdf } from "./render";

const EDGE_WORDS: Record<CalibrationEdge, string> = { top: "Top", bottom: "Bottom", left: "Left side", right: "Right side" };
const mm = (v: number) => `${Math.abs(v).toFixed(2)} mm`;
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

export function CalibrationReader({ settings: s, onApply }: { settings: PrintSettings; onApply: (next: Pick<PrintSettings, "backRotate" | "backOffsetX" | "backOffsetY">) => void }) {
  const g = grid(s);
  const scales = calibrationScales(s, g);
  // Readings belong to the sheet they were read off: this page, these cards, these back settings.
  // Any change to those (a number typed in, an undo, a profile, another card size) clears them, so
  // a correction is never worked out from settings the sheet wasn't printed with.
  const at = (v: number) => Math.round(v * 1000) / 1000;
  const layout = [g.pageW, g.pageH, s.backRotate, s.backOffsetX, s.backOffsetY, ...scales.map((k) => `${k.card}${k.edge}@${at(k.zero.x)},${at(k.zero.y)}`)].join(" ");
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

  return (
    <div className="pp-gauges">
      <ActionBar>
        <Button size="small" disabled={!!g.backProblem || !scales.length} onClick={() => void saveFile(calibrationPdf(s), "Calibration sheet.pdf")}>
          Calibration sheet (PDF)
        </Button>
      </ActionBar>
      <p className="small dim">
        Two pages on plain paper, almost all thin lines. Print page 1, then page 2 on its other side, fed just as you feed a sheet of cards. Hold it against a light from the back with
        its writing upright: where the dark line from the front crosses each card's scales is how far to move the back there.
      </p>
      {scales.length > 0 && (
        <Details label="Type the calibration readings">
          <p className="small dim">
            For each card, by the number printed on it, type where the line crosses each scale: R or L and the mm on its top and bottom scales, D or U on its sides, like R 0.5 or
            U 0.3 (0 on the blue line, or a signed number: plus is R or D). Leave a box empty if you can't read it. Read a sheet printed with the numbers set now. Yama works out one
            turn and one move for the whole back page: the printer prints it as one piece.
          </p>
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
                        onChange={(e) => setTyped({ layout, values: { ...values, [key(i)]: e.target.value } })}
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
            {fix && typeof fix !== "string" ? `Turn the backs ${fix.next.backRotate}, Backs right ${fix.next.backOffsetX}, Backs down ${fix.next.backOffsetY}.` : (fix ?? "")}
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
              {fix.clamped && (
                <p className="small pp-layout-warn">
                  <StatusPill tone="warn">Check</StatusPill> That's further than Turn the backs (±3°) or Backs right and down (±50 mm) go, so these are held at the limit: check the readings.
                </p>
              )}
              <p className="small">
                Turn the backs {s.backRotate}° → <strong>{fix.next.backRotate}°</strong>, Backs right {s.backOffsetX} → <strong>{fix.next.backOffsetX}</strong> mm, Backs down{" "}
                {s.backOffsetY} → <strong>{fix.next.backOffsetY}</strong> mm.
              </p>
              <ActionBar>
                <Button
                  size="small"
                  onClick={() => {
                    onApply(fix.next);
                    setTyped({ layout, values: {} });
                  }}
                >
                  Use these numbers
                </Button>
              </ActionBar>
            </div>
          )}
        </Details>
      )}
    </div>
  );
}
