// Printing: the PDF for a home printer (fronts, fronts and backs for a duplex printer, or the
// backs alone), every card's picture as a ZIP, a cutting machine's template, a duplex alignment
// test, the list, and the same cards as a MakePlayingCards order. All made in this browser.
import { isDriveId, MPC_DEFAULT_STOCK, MPC_MAX, MPC_STOCKS, mpcBracket, mpcQuery, mpcXml, type MpcOrder, type MpcSlotImage, type MpcStock } from "@yama/core/plan";
import { backOf, cardCount, grid, missingFaces, paginate, printListText, type ImageRef, type PrintMode, type PrintProject } from "@yama/core/print";
import { useRef, useState } from "react";
import { ActionBar, Button, CheckRow, CopyButton, Details, Dialog, ErrorText, Field, Segmented, StatusPill } from "../components/ui";
import { saveFile } from "../download";
import { useHelper } from "../plan/mpcHelper";
import { alignmentPdf, buildPdf, buildZip, cutTemplate, fileName, type Progress } from "./render";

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
  const placed = paginate(p.cards, p.settings).flat();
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
    add(fronts, pl.card.front, pl.card.name, slot);
    if (pl.card.back) add(backs, pl.card.back, pl.card.backName ?? `${pl.card.name} back`, slot);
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

export function ExportDialog({ project, onClose }: { project: PrintProject; onClose: () => void }) {
  const s = project.settings;
  const g = grid(s);
  const sheets = paginate(project.cards, s, g).length;
  const hasBacks = !!project.back || project.cards.some((c) => c.backName || c.back);
  const [mode, setMode] = useState<PrintMode>("fronts");
  const [range, setRange] = useState("");
  const [busy, setBusy] = useState<Progress | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const stop = useRef<AbortController | null>(null);
  const pages = readRange(range, sheets);
  const missing = pages ? missingFaces(project, mode, pages) : [];
  const noBack = mode !== "fronts" && project.cards.some((c) => !backOf(project, c) && !c.backName);
  const [withIds, setWithIds] = useState(true);
  const [stock, setStock] = useState<MpcStock>(MPC_DEFAULT_STOCK);
  const [foil, setFoil] = useState(false);
  const helper = useHelper();
  const mpc = mpcOrderOf(project, stock, foil);

  const run = async (what: string, make: (signal: AbortSignal, onProgress: (p: Progress) => void) => Promise<Blob> | Blob, name: string) => {
    const ctl = new AbortController();
    stop.current = ctl;
    setError(null);
    setDone(null);
    setBusy({ done: 0, total: 0, label: what });
    try {
      const blob = await make(ctl.signal, setBusy);
      // Stop pressed while the last picture was being made: nothing to save.
      if (ctl.signal.aborted) return;
      await saveFile(blob, name);
      setDone(`${name} is ready (${(blob.size / 1048576).toFixed(1)} MB).`);
    } catch (e) {
      if (!ctl.signal.aborted) setError(e);
    } finally {
      setBusy(null);
      stop.current = null;
    }
  };

  const suffix = mode === "fronts" ? "" : mode === "duplex" ? " (duplex)" : " (backs)";
  return (
    <Dialog title="Print" onClose={() => (stop.current?.abort(), onClose())} className="pp-export">
      <p className="dim">
        {cardCount(project)} {cardCount(project) === 1 ? "card" : "cards"} on {sheets} {sheets === 1 ? "sheet" : "sheets"} of {g.cols} × {g.rows}, at {s.dpi} dpi. The PDF is made in this
        browser: Yama fetches each picture from MPC Autofill or Scryfall, adds the bleed and puts the pages together.
      </p>
      <Segmented
        label="What to print"
        value={mode}
        options={[
          ["fronts", "Fronts"],
          ["duplex", "Fronts and backs"],
          ["backs", "Backs only"],
        ]}
        onChange={setMode}
        disabled={!!busy}
      />
      {mode === "duplex" && <p className="small dim">Each sheet's fronts, then its backs, mirrored to land behind them on a duplex printer turning on its {s.flip} edge. Print the alignment test first.</p>}
      {mode === "backs" && <p className="small dim">The backs alone, mirrored, to print on the other side of sheets you've already printed.</p>}
      {mode !== "fronts" && !hasBacks && <p className="small"><StatusPill tone="warn">Check</StatusPill> No card back is chosen and no card has a back face, so the backs come out blank.</p>}
      {mode !== "fronts" && hasBacks && noBack && <p className="small dim">Cards with no back of their own and no card back chosen leave their backs blank.</p>}
      {sheets > 1 && (
        <Field label={`Sheets (1 to ${sheets}; blank for all)`} error={pages ? undefined : "Write sheets like 1-3, 5"}>
          <input value={range} onChange={(e) => setRange(e.target.value)} placeholder={`1-${sheets}`} inputMode="numeric" disabled={!!busy} />
        </Field>
      )}
      {g.problem && (
        <p className="small">
          <StatusPill tone="warn">Check</StatusPill> {g.problem}
        </p>
      )}
      {missing.length > 0 && (
        <p className="small">
          <StatusPill tone="warn">Check</StatusPill> No picture yet for {missing.slice(0, 8).join(", ")}
          {missing.length > 8 ? ` and ${missing.length - 8} more` : ""}. Choose one for each first.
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
            disabled={!sheets || !pages?.length || missing.length > 0 || !!g.problem}
            onClick={() => void run("Getting the pictures", (signal, onProgress) => buildPdf(project, mode, { pages: pages ?? undefined, signal, onProgress }), fileName({ name: project.name + suffix }, "pdf"))}
          >
            Make the PDF
          </Button>
        </ActionBar>
      )}
      {done && <p className="small" role="status">{done}</p>}
      {!!error && <ErrorText error={error} small />}

      <Details label="More files">
        <ActionBar>
          <Button disabled={!!busy || !project.cards.some((c) => c.front)} onClick={() => void run("Making the pictures", (signal, onProgress) => buildZip(project, { signal, onProgress }), fileName(project, "zip"))}>
            Card pictures (ZIP)
          </Button>
          <Button disabled={!!busy} onClick={() => void run("Drawing the template", () => cutTemplate(project), fileName({ name: `${project.name} cut template` }, "svg"))}>
            Cutting template (SVG)
          </Button>
          <Button disabled={!!busy} onClick={() => void run("Drawing the test", () => alignmentPdf(s), "Duplex alignment test.pdf")}>
            Duplex alignment test
          </Button>
        </ActionBar>
        <p className="small dim">
          The ZIP has each card's picture with the sheet's bleed, numbered in print order. The template outlines each card's cut on the first sheet, with the registration
          marks, for a cutting machine. The alignment test prints a cross on each slot, front and back: held to a light, the distance between them is the back offset to set.
        </p>
        <CheckRow checked={withIds} onChange={(e) => setWithIds(e.target.checked)}>
          With each MPC Autofill picture's id and each Scryfall printing
        </CheckRow>
        <ActionBar>
          <CopyButton text={printListText(project, { images: withIds })} label="Copy the list" />
          <Button onClick={() => void saveFile(new Blob([printListText(project, { images: withIds })], { type: "text/plain" }), fileName(project, "txt"))}>Download the list</Button>
        </ActionBar>
      </Details>

      <Details label="Order from MakePlayingCards instead">
        <p className="small dim">The same cards and pictures as a MakePlayingCards project, printed and cut by them on card stock. Yama never adds anything to a cart.</p>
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
        {!helper.version && (
          <p className="small dim">
            With the Yama print helper for Chrome (<code>extension/mpc</code> in Yama's code, loaded unpacked), Yama fills the project in on MakePlayingCards for you.
            Without it, order.xml works with MPC Autofill's own desktop tool.
          </p>
        )}
      </Details>
    </Dialog>
  );
}
