// A sheet as it will print: the page in proportion, each copy in its slot with its bleed, and
// the cut guides and registration marks the PDF draws, from the same layout code.
import { backFaceBeside, backsTurned, cellOf, cornerClearing, FILL_PAST, grid, guideLines, nameAt, pictureAt, printedArea, registrationMarks, SCM_RADIUS, trimOf, type Placed, type PrintCard, type PrintProject, type PrintSettings, type RoundRect } from "@yama/core/print";
import { useId } from "react";
import { Button } from "../components/ui";
import { PrintImage } from "./PrintImage";

const pct = (v: number) => `${v * 100}%`;
/** The PDF's FILL_PAST in mm, this drawing's unit. */
const PAST_MM = (FILL_PAST * 25.4) / 72;

/**
 * The corner radius a cutting machine cuts, mm, as the cutting templates draw it (layout.ts
 * `cutTemplate`): Silhouette Card Maker's own (3 mm, 1 for Japanese cards) whatever the setting,
 * else about a real card's when Round corners is on. Null with no cutting machine.
 */
export function cutRadius(s: PrintSettings): number | null {
  if (s.registration === "none") return null;
  if (s.registration === "scm") return s.card === "japanese" ? 1 : SCM_RADIUS;
  return s.roundCorners ? Math.min(3.2, s.cardW / 10) : 0;
}

/** A rounded rectangle as an SVG path. */
const roundRect = ({ x, y, w, h, r }: RoundRect) => `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;

/** How far a thumbnail reaches past its card, mm: MPC Autofill's scans carry about 3 mm of bleed. */
const thumbExtent = (src: string | undefined) => (src === "mpc" ? 3.2 : 0);

export function SheetPreview({
  project,
  placed,
  side,
  onPick,
  label,
  size = "small",
}: {
  project: PrintProject;
  placed: Placed[];
  side: "front" | "back";
  /** A slot pressed: which of the card's pictures it shows ("cardBack": the project's card back). */
  onPick?: (card: PrintCard, face: "front" | "back" | "cardBack") => void;
  label: string;
  /** "large" when the sheet is zoomed in: the larger previews, so the cards stay sharp. */
  size?: "small" | "large";
}) {
  const s = project.settings;
  const g = grid(s);
  const W = g.pageW;
  const H = g.pageH;
  const lines = guideLines(g, s, placed.map((p) => p.slot), side);
  const marks = side === "front" ? registrationMarks(g, s).marks : [];
  // The fronts' corners left white around Silhouette Card Maker's marks, as the PDF does.
  const clearing = side === "front" ? cornerClearing(g, s) : null;
  const clipId = `pp-clear-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const skipped = new Set(s.skip);
  // On the backs, as they print: turned half way round when the printer mirrors rows, and by the backs' own turn.
  const turned = side === "back" && backsTurned(g);
  const turn = side === "back" && s.backRotate ? { transform: `rotate(${s.backRotate}deg)` } : undefined;
  const filled = new Set(placed.map((pl) => pl.slot));
  // Where a cutting machine cuts each card, corners as it rounds them, on the fronts.
  const radius = side === "front" ? cutRadius(s) : null;
  const cuts = radius == null ? [] : placed.map((pl) => trimOf(cellOf(g, s, pl.slot, side), s));
  return (
    <figure className="pp-page" style={{ aspectRatio: `${W} / ${H}`, ...turn }} aria-label={label}>
      {/* Slots left empty, outlined faintly so the grid reads. */}
      {Array.from({ length: g.perPage }, (_, i) => i)
        .filter((i) => skipped.has(i))
        .map((i) => {
          const t = trimOf(cellOf(g, s, i, side), s);
          return <span key={`skip-${i}`} className="pp-skipped" style={{ left: pct(t.x / W), top: pct(t.y / H), width: pct(t.w / W), height: pct(t.h / H) }} aria-hidden="true" />;
        })}
      {placed.map((pl) => {
        const face = pictureAt(project, pl, side);
        const trim = trimOf(cellOf(g, s, pl.slot, side), s);
        const bleed = Math.min(pl.card.bleed ?? s.bleed, s.bleed);
        const ext = Math.max(thumbExtent(face?.src), 0);
        // As the PDF clips it: on the backs, the outer cards reach further past the sheet's edge,
        // shown here as far as the thumbnail itself reaches (the PDF's picture is made to reach).
        const area = printedArea(g, s, pl.slot, side, bleed, filled);
        const reach = Math.max(bleed, ext);
        const l = Math.min(trim.x - area.x, reach);
        const t = Math.min(trim.y - area.y, reach);
        const r = Math.min(area.x + area.w - trim.x - trim.w, reach);
        const b = Math.min(area.y + area.h - trim.y - trim.h, reach);
        const clip = { x: trim.x - l, y: trim.y - t, w: trim.w + l + r, h: trim.h + t + b };
        const img = { left: pct((trim.x - ext - clip.x) / clip.w), top: pct((trim.y - ext - clip.y) / clip.h), width: pct((trim.w + 2 * ext) / clip.w), height: pct((trim.h + 2 * ext) / clip.h) };
        const name = nameAt(project, pl, side);
        // Which picture a press changes: the face the slot shows, or on the backs the card's own
        // back (a back face behind it, or a back of its own), else the project's card back.
        const which = side === "front" ? pl.face : pl.face === "front" && !backFaceBeside(pl.card, s) && (pl.card.backName || pl.card.back) ? "back" : "cardBack";
        const style = { left: pct(clip.x / W), top: pct(clip.y / H), width: pct(clip.w / W), height: pct(clip.h / H) };
        const picture = <PrintImage image={face} size={size} name={side === "back" && !face ? "Card back" : name} className={`pp-slot-img${turned ? " is-turned" : ""}`} style={img} />;
        const key = `${pl.card.id}-${pl.copy}-${pl.face}`;
        return onPick ? (
          <Button key={key} className="pp-slot" style={style} onClick={() => onPick(pl.card, which)} title={`${name}: change its picture`}>
            {picture}
          </Button>
        ) : (
          <span key={key} className="pp-slot" style={style}>
            {picture}
          </span>
        );
      })}
      <svg className="pp-guides" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
        {lines.map((l, i) => (
          <line key={i} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} stroke={s.guideColor} strokeWidth={Math.max(0.2, (s.guideWidth * 25.4) / 72)} strokeDasharray={s.guideStyle === "dashed" ? "1.06 0.7" : undefined} />
        ))}
        {clearing?.zones.map((z, i) => (
          <g key={`c${i}`}>
            <clipPath id={`${clipId}-${i}`}>
              <rect x={z.x} y={z.y} width={z.w} height={z.h} />
            </clipPath>
            {/* The fill reaches past its clip, as the PDF's does (FILL_PAST): ending on the clip's edge drew a white hairline across the cards. */}
            <path clipPath={`url(#${clipId}-${i})`} fill="#fff" fillRule="evenodd" d={`M${z.x - PAST_MM} ${z.y - PAST_MM}h${z.w + 2 * PAST_MM}v${z.h + 2 * PAST_MM}h${-z.w - 2 * PAST_MM}Z ${clearing.keep.map(roundRect).join(" ")}`} />
          </g>
        ))}
        {marks.map((m, i) => (
          <rect key={`m${i}`} x={m.x} y={m.y} width={m.w} height={m.h} fill="#000" />
        ))}
        {cuts.map((t, i) => (
          <rect key={`cut${i}`} className="pp-cut-line" x={t.x} y={t.y} width={t.w} height={t.h} rx={radius ?? 0} ry={radius ?? 0} fill="none" />
        ))}
      </svg>
    </figure>
  );
}
