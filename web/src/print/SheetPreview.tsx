// A sheet as it will print: the page in proportion, each copy in its slot with its bleed, and
// the cut guides and registration marks the PDF draws, from the same layout code.
import { backOf, cellOf, grid, guideLines, registrationMarks, trimOf, type Placed, type PrintCard, type PrintProject } from "@yama/core/print";
import { Button } from "../components/ui";
import { PrintImage } from "./PrintImage";

const pct = (v: number) => `${v * 100}%`;

/** How far a thumbnail reaches past its card, mm: MPC Autofill's scans carry about 3 mm of bleed. */
const thumbExtent = (src: string | undefined) => (src === "mpc" ? 3.2 : 0);

export function SheetPreview({
  project,
  placed,
  side,
  onPick,
  label,
}: {
  project: PrintProject;
  placed: Placed[];
  side: "front" | "back";
  onPick?: (card: PrintCard, face: "front" | "back") => void;
  label: string;
}) {
  const s = project.settings;
  const g = grid(s);
  const W = g.pageW;
  const H = g.pageH;
  const lines = guideLines(g, s, placed.map((p) => p.slot), side);
  const marks = side === "front" ? registrationMarks(g, s).marks : [];
  const skipped = new Set(s.skip);
  return (
    <figure className="pp-page" style={{ aspectRatio: `${W} / ${H}` }} aria-label={label}>
      {/* Slots left empty, outlined faintly so the grid reads. */}
      {Array.from({ length: g.perPage }, (_, i) => i)
        .filter((i) => skipped.has(i))
        .map((i) => {
          const t = trimOf(cellOf(g, s, i, side), s);
          return <span key={`skip-${i}`} className="pp-skipped" style={{ left: pct(t.x / W), top: pct(t.y / H), width: pct(t.w / W), height: pct(t.h / H) }} aria-hidden="true" />;
        })}
      {placed.map((pl) => {
        const face = side === "front" ? pl.card.front : backOf(project, pl.card);
        const trim = trimOf(cellOf(g, s, pl.slot, side), s);
        const bleed = Math.min(pl.card.bleed ?? s.bleed, s.bleed);
        const clip = { x: trim.x - bleed, y: trim.y - bleed, w: trim.w + 2 * bleed, h: trim.h + 2 * bleed };
        const ext = Math.max(thumbExtent(face?.src), 0);
        const img = { left: pct((-ext + bleed) / clip.w), top: pct((-ext + bleed) / clip.h), width: pct((trim.w + 2 * ext) / clip.w), height: pct((trim.h + 2 * ext) / clip.h) };
        const name = side === "back" && pl.card.backName ? pl.card.backName : pl.card.name;
        const style = { left: pct(clip.x / W), top: pct(clip.y / H), width: pct(clip.w / W), height: pct(clip.h / H) };
        const picture = <PrintImage image={face} name={side === "back" && !face ? "Card back" : name} className="pp-slot-img" style={img} />;
        return onPick ? (
          <Button key={`${pl.card.id}-${pl.copy}`} className="pp-slot" style={style} onClick={() => onPick(pl.card, side)} title={`${name}: change its picture`}>
            {picture}
          </Button>
        ) : (
          <span key={`${pl.card.id}-${pl.copy}`} className="pp-slot" style={style}>
            {picture}
          </span>
        );
      })}
      <svg className="pp-guides" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
        {lines.map((l, i) => (
          <line key={i} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} stroke={s.guideColor} strokeWidth={Math.max(0.2, (s.guideWidth * 25.4) / 72)} strokeDasharray={s.guideStyle === "dashed" ? "1.06 0.7" : undefined} />
        ))}
        {marks.map((m, i) => (
          <rect key={`m${i}`} x={m.x} y={m.y} width={m.w} height={m.h} fill="#000" />
        ))}
      </svg>
    </figure>
  );
}
