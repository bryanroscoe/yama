// The checklist on paper (sheet.ts has the layout and Bryan's rules for it). Drawn only while
// printing; white and letter size whatever the screen's mode; every page's foot carries the
// checklist's name, version and when it was printed, and "Page X of Y".
import { fmtDate, fmtDateTime, plural } from "@yama/core";
import { CardThumb } from "../components/ui";
import type { Checklist, Mark, Step } from "./model";
import { BOX, cssString, footerText, paperLabel, sheetOf, type SheetRow } from "./sheet";

export const SHEET_THUMB = "cl-sheet-thumb";
/** Whether a place is the heading the row sits under (then the row needn't say it). */
const isHeading = (place: string | null | undefined, title: string) => !!place && place.trim().toLocaleLowerCase() === title.trim().toLocaleLowerCase();
/** The page margin doesn't take the page's font: say it there. */
const FOOT = "font-family: Helvetica, Arial, sans-serif; font-size: 8pt; color: #555;";

function Box({ row }: { row: SheetRow }) {
  return (
    <td className="cl-b">
      <span className={`cl-b-box${row.status === "open" ? "" : " cl-b-marked"}`}>{BOX[row.status]}</span>
    </td>
  );
}

function Pic({ row, pictures }: { row: SheetRow; pictures: boolean }) {
  if (!pictures) return null;
  return (
    <td className="cl-im">
      <CardThumb className={SHEET_THUMB} src={row.card.image} eager />
    </td>
  );
}

export function PrintSheet({
  list,
  steps,
  total,
  scope,
  markOf,
  pictures,
  printedAt,
}: {
  list: Checklist & { version?: number };
  steps: readonly Step[];
  total: number;
  /** What part of the checklist this is, when not all of it: "the steps still to do". */
  scope: string | null;
  markOf: (s: Step) => Mark;
  pictures: boolean;
  printedAt: Date;
}) {
  const sheet = sheetOf(steps, markOf);
  const footer = footerText(list.title, list.version, printedAt);
  const paragraphs = list.intro.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const colors = steps.some((s) => s.cards.some((c) => c.color));
  const noteOf = (r: SheetRow) => {
    const m = markOf(r.step);
    return [r.step.why, m.note && `${m.byAssistant ? "Note" : "Your note"}: ${m.note}`].filter(Boolean).join(" ");
  };
  const pic = pictures ? 1 : 0;
  return (
    <div className="cl-sheet">
      {/* The footer lives in the page's margin, so it is on every page (Chrome and Edge print it). */}
      <style>{`@page { @bottom-left { content: ${cssString(footer)}; ${FOOT} } @bottom-right { content: "Page " counter(page) " of " counter(pages); ${FOOT} } }`}</style>
      <h1>{list.title}</h1>
      <p className="cl-sheet-meta">
        {scope ? `${plural(sheet.steps, "step")} of ${total}, ${scope}. ` : `${plural(sheet.steps, "step")}. `}
        Made {fmtDate(list.created_at)}
        {list.work ? ` from ${list.work}` : ""}. Printed {fmtDateTime(printedAt)}.
      </p>
      {paragraphs.map((p, i) => (
        <p className="cl-sheet-intro" key={i}>
          {p}
        </p>
      ))}
      {colors && <p className="cl-sheet-meta">Colors: W white, U blue, B black, R red, G green, C colorless; a land says Land and the colors it makes.</p>}

      {sheet.piles.length > 0 && (
        <table className="cl-st cl-st-piles">
          <thead>
            <tr>
              <th className="cl-st-title" colSpan={2}>
                Piles to set out
              </th>
            </tr>
            <tr>
              <th>Pile or box</th>
              <th className="num">Copies</th>
            </tr>
          </thead>
          <tbody>
            {sheet.piles.map((p) => (
              <tr key={p.name}>
                <td>{p.name}</td>
                <td className="num">{p.copies}</td>
              </tr>
            ))}
            <tr className="cl-st-total">
              <td>Total</td>
              <td className="num">{sheet.copies}</td>
            </tr>
          </tbody>
        </table>
      )}

      {sheet.swaps.map((s) => (
        <section className="cl-st-section" key={`swap:${s.title}`}>
          {s.title && <h2>{s.title}</h2>}
          <table className="cl-st">
            <thead>
              <tr>
                <th className="cl-st-title" colSpan={s.outsTo ? 3 : 4}>
                  1. Take out, A–Z ({plural(s.outs.length, "card")}){s.outsTo && <span> All go to {s.outsTo}.</span>}
                </th>
              </tr>
              <tr>
                <th className="cl-b" aria-label="Done" />
                <th>Card</th>
                <th>Color</th>
                {!s.outsTo && <th>Goes to</th>}
              </tr>
            </thead>
            <tbody>
              {s.outs.map((r) => (
                <tr key={r.key}>
                  <Box row={r} />
                  <td>
                    <b>{paperLabel(r.card)}</b>
                    <span className="cl-st-sub"> Replaced by {r.partner}</span>
                    {r.card.from && !isHeading(r.card.from, s.title) && <span className="cl-st-sub"> Out of {r.card.from}</span>}
                  </td>
                  <td className="cl-c">{r.card.color ?? ""}</td>
                  {!s.outsTo && <td>{r.card.to ?? ""}</td>}
                </tr>
              ))}
            </tbody>
          </table>
          <table className="cl-st">
            <thead>
              <tr>
                <th className="cl-st-title" colSpan={4 + pic}>
                  2. Put in, A–Z ({plural(s.ins.length, "card")}){s.insFrom && <span> All come from {s.insFrom}.</span>}
                </th>
              </tr>
              <tr>
                <th className="cl-b" aria-label="Done" />
                {pictures && <th className="cl-im" aria-label="Picture" />}
                <th>Card</th>
                <th>Color</th>
                <th>Why</th>
              </tr>
            </thead>
            <tbody>
              {s.ins.map((r) => (
                <tr key={r.key}>
                  <Box row={r} />
                  <Pic row={r} pictures={pictures} />
                  <td>
                    <b>{paperLabel(r.card)}</b>
                    <span className="cl-st-sub"> Replaces {r.partner}</span>
                    {r.card.to && !isHeading(r.card.to, s.title) && <span className="cl-st-sub"> Into {r.card.to}</span>}
                    {!s.insFrom && r.card.from && <span className="cl-st-sub"> From {r.card.from}</span>}
                  </td>
                  <td className="cl-c">{r.card.color ?? ""}</td>
                  <td className="cl-st-why">{noteOf(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}

      {sheet.sources.map((s) => (
        <section className="cl-st-section" key={`from:${s.from}`}>
          <table className="cl-st">
            <thead>
              <tr>
                <th className="cl-st-title" colSpan={(s.allTo ? 4 : 5) + pic}>
                  From {s.from}, A–Z ({plural(s.copies, "copy", "copies")}){s.allTo && <span> All go to {s.allTo}.</span>}
                </th>
              </tr>
              <tr>
                <th className="cl-b" aria-label="Done" />
                {pictures && <th className="cl-im" aria-label="Picture" />}
                <th>Card</th>
                <th>Color</th>
                {!s.allTo && <th>Goes to</th>}
                <th>Why</th>
              </tr>
            </thead>
            <tbody>
              {s.rows.map((r) => (
                <tr key={r.key}>
                  <Box row={r} />
                  <Pic row={r} pictures={pictures} />
                  <td>
                    <b>{paperLabel(r.card)}</b>
                    {r.step.section && r.step.section !== s.from && <span className="cl-st-sub"> {r.step.section}</span>}
                  </td>
                  <td className="cl-c">{r.card.color ?? ""}</td>
                  {!s.allTo && <td className="cl-st-to">{r.card.to ?? ""}</td>}
                  <td className="cl-st-why">{noteOf(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}
    </div>
  );
}
