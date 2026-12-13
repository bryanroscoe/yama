// The back skew gauges (core gauge.ts) in Layout, Backs: the switch that prints them, a box for
// each gauge's reading off the cut sheet, and the turn and offsets that would cancel what they
// show. The readings stay here; the settings change only when "Use these numbers" is pressed.
import { backGauges, grid, readGauges, type BackGauge, type GaugeEdge, type PrintSettings } from "@yama/core/print";
import { useState } from "react";
import { ActionBar, Button, CheckRow, Field, StatusPill } from "../components/ui";

const ENDS: Record<GaugeEdge, [string, string]> = {
  top: ["top, left end", "top, right end"],
  bottom: ["bottom, left end", "bottom, right end"],
  left: ["left side, upper end", "left side, lower end"],
  right: ["right side, upper end", "right side, lower end"],
};

/** Where on its card a gauge is, as the back is held: by where it sits, not by how many of its edge's gauges printed. */
const endOf = (x: BackGauge) => ENDS[x.edge][(x.out.y ? x.at.x > x.centre.x : x.at.y > x.centre.y) ? 1 : 0];

/** A reading as typed ("0.5", "−0.5", "-1,25"); null for an empty box or one that isn't a number. */
export function parseReading(text: string): number | null {
  const t = text
    .trim()
    .replace(/\s*mm$/i, "")
    .replace(/[−–]/g, "-")
    .replace(",", ".");
  if (!t) return null;
  const v = Number(t);
  return Number.isFinite(v) ? v : null;
}

const mm = (v: number) => `${Math.abs(v).toFixed(1)} mm`;
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

export function BackGauges({ settings: s, onToggle, onApply }: { settings: PrintSettings; onToggle: (on: boolean) => void; onApply: (next: Pick<PrintSettings, "backRotate" | "backOffsetX" | "backOffsetY">) => void }) {
  const g = grid(s);
  const gauges = backGauges(s, g);
  // Readings belong to the sheet they were read off: printed with these gauges, where they are,
  // on this page, with these back settings. Any change to those (a number typed in by hand, an
  // undo, a profile, another card size) clears them, so a correction is never worked out from a
  // layout or settings the sheet wasn't printed with.
  const at = (v: number) => Math.round(v * 1000) / 1000;
  const layout = [
    g.pageW,
    g.pageH,
    s.backRotate,
    s.backOffsetX,
    s.backOffsetY,
    ...gauges.map((x) => `${x.letter}${x.slot}${x.edge}@${at(x.at.x)},${at(x.at.y)}/${at(x.centre.x)},${at(x.centre.y)}`),
  ].join(" ");
  const [typed, setTyped] = useState<{ layout: string; values: Record<string, string> }>({ layout, values: {} });
  const values = typed.layout === layout ? typed.values : {};
  const readings = gauges.map((x) => parseReading(values[x.letter] ?? ""));
  const unreadable = gauges.filter((x, i) => (values[x.letter] ?? "").trim() && readings[i] === null).map((x) => x.letter);
  const fix = readings.some((v) => v !== null) ? readGauges(s, gauges, readings) : null;
  // The cut has to follow the fronts: a cutting machine reads their marks, a trimmer their guides.
  const nothingToCutBy = s.registration === "none" && s.guides === "none" && !s.marginMarks;
  const slots = [...new Set(gauges.map((x) => x.slot))];

  return (
    <div className="pp-gauges">
      <CheckRow checked={s.backGauges} onChange={(e) => onToggle(e.target.checked)}>
        Print skew gauges on the backs
      </CheckRow>
      <p className="small dim">
        Lettered rulers just outside the outer cards' backs, in the margin that's cut away. The cut follows the fronts, so where it lands on each ruler says how far the back was
        turned and shifted, and Yama works out the numbers for Turn the backs, Backs right and Backs down.
      </p>
      {s.backGauges && (
        <>
          {nothingToCutBy && (
            <p className="small pp-layout-warn">
              <StatusPill tone="warn">Check</StatusPill> The fronts have nothing to cut along: turn on cut guides or marks in the margin (Sheet), or use a cutting machine (Cutter).
            </p>
          )}
          {gauges.length === 0 ? (
            <p className="small dim">This layout leaves no room for them: they need about 3 mm of paper past the outer cards' edges.</p>
          ) : (
            <>
              <p className="small dim">
                {s.registration === "none" ? "Cut along the fronts' guides, not the backs'. " : "Cut with the machine as usual. "}
                Then hold the leftover frame back side up with the letters upright{s.pageLabels ? " (the sheet's label reads normally; the card backs may be upside down)" : ""}. At
                each gauge, type the number of the first line still on the frame (the blue line is 0, lines are 0.5 mm apart, numbered each mm), less any gap between the cut and
                that line. A cut short of the blue line reads minus the gap, like −0.5. Leave a box empty if you can't read it. Read a sheet printed with the numbers set now.
              </p>
              <p className="small dim">A back that lands off its cut can show a sliver of ruler at a card's edge: use a spare sheet, and turn the gauges off for the keepers.</p>
              {slots.map((slot) => (
                <fieldset key={slot} className="pp-gauge-card">
                  <legend>Slot {slot + 1}</legend>
                  <div className="pp-pair">
                    {gauges
                      .filter((x) => x.slot === slot)
                      .map((x) => {
                        return (
                          <Field
                            key={x.letter}
                            className="pp-num"
                            label={
                              <>
                                {x.letter} <span className="dim">{endOf(x)}</span>
                              </>
                            }
                          >
                            <input
                              type="text"
                              placeholder="mm"
                              autoComplete="off"
                              aria-label={`${x.letter} ${endOf(x)}, reading in mm`}
                              value={values[x.letter] ?? ""}
                              onChange={(e) => setTyped({ layout, values: { ...values, [x.letter]: e.target.value } })}
                            />
                          </Field>
                        );
                      })}
                  </div>
                </fieldset>
              ))}
              {unreadable.length > 0 && <p className="small pp-layout-warn">Not a number: {list(unreadable)}.</p>}
              {/* Always there, so a screen reader announces the first result as well as later ones. */}
              <p className="small visually-hidden" aria-live="polite">
                {fix && typeof fix !== "string" ? `Turned ${Math.abs(fix.turn).toFixed(2)}° ${fix.turn < 0 ? "anticlockwise" : "clockwise"}; Turn the backs ${fix.next.backRotate}, Backs right ${fix.next.backOffsetX}, Backs down ${fix.next.backOffsetY}.` : (fix ?? "")}
              </p>
              {typeof fix === "string" && <p className="small dim">{fix}</p>}
              {fix && typeof fix !== "string" && (
                <div className="pp-gauge-result">
                  <p className="small">
                    The backs came out turned{" "}
                    <strong>{Math.abs(fix.turn) < 0.005 ? "0.00°" : `${Math.abs(fix.turn).toFixed(2)}° ${fix.turn > 0 ? "clockwise" : "anticlockwise"}`}</strong>
                    {fix.shift.x !== null && (
                      <>
                        , <strong>{mm(fix.shift.x)} {fix.shift.x < 0 ? "left" : "right"}</strong>
                      </>
                    )}
                    {fix.shift.y !== null && (
                      <>
                        , <strong>{mm(fix.shift.y)} {fix.shift.y < 0 ? "up" : "down"}</strong>
                      </>
                    )}{" "}
                    of the cuts, on the back as you hold it.
                    {fix.shift.x === null && " No gauge on a side was read, so Backs right stays."}
                    {fix.shift.y === null && " No gauge on a top or bottom was read, so Backs down stays."}
                  </p>
                  {fix.worst.by > 0.5 ? (
                    <p className="small pp-layout-warn">
                      <StatusPill tone="warn">Check</StatusPill> {fix.worst.letters.length > 1 ? `Gauges ${list(fix.worst.letters)} miss` : `Gauge ${fix.worst.letters[0]} misses`} the rest
                      by {mm(fix.worst.by)}: look again before using these.
                    </p>
                  ) : (
                    <p className="small dim">
                      {fix.checked
                        ? `The readings agree within about ${mm(Math.max(0.1, fix.spread))}.`
                        : fix.alone.length
                          ? `Nothing checks ${list(fix.alone)}: read the other gauge on the same card's side or top and bottom to catch a misread.`
                          : "Read more gauges to check for a misread."}
                    </p>
                  )}
                  {fix.apart > 0.25 && (
                    <p className="small dim">The cards sat up to {mm(fix.apart)} apart from one another; the backs move together, so these numbers split the difference.</p>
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
            </>
          )}
        </>
      )}
    </div>
  );
}
