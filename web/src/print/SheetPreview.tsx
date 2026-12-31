// A sheet as it will print: the exact page orientation, each copy in its slot with its bleed,
// cut guides clipped around the feed note, registration marks, corner clearing, sheet label and
// turn-over feed directions, drawn from the same layout and chrome code as the PDF.
import {
  backCutLayout,
  backFaceBeside,
  backsTurned,
  cellOf,
  cornerClearing,
  cutRadius as coreCutRadius,
  FILL_PAST,
  grid,
  guideLines,
  isPairedSplitBack,
  isTwoSidedDfc,
  nameAt,
  pictureAt,
  placedKey,
  printedArea,
  registrationMarks,
  sheetChrome,
  trimOf,
  turnedBox,
  turnedToPortrait,
  YAMA_PICTURES,
  type ImageRef,
  type PdfOp,
  type Placed,
  type PrintCard,
  type PrintMode,
  type PrintProject,
  type PrintSettings,
  type RoundRect,
  type SheetOptions,
  type SplitBackPairing,
  type YamaPictureSpec,
} from "@yama/core/print";
import { useId, type CSSProperties } from "react";
import { Button } from "../components/ui";
import { yamaImage } from "./images";
import { PrintImage } from "./PrintImage";

const pct = (v: number) => `${v * 100}%`;
/** Points to millimetres, matching the SVG viewBox units. */
const fromPt = (v: number) => (v * 25.4) / 72;
/** The PDF's FILL_PAST in mm, this drawing's unit. */
const PAST_MM = fromPt(FILL_PAST);

const cssColor = ([r, g, b]: [number, number, number]) => `rgb(${Math.round(r * 255)} ${Math.round(g * 255)} ${Math.round(b * 255)})`;

/** Local calendar date YYYY-MM-DD, matching render.ts's PDF sheet label. */
function todayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/**
 * The corner radius a cutting machine cuts, mm, as the cutting templates draw it (silhouette.ts
 * `cutRadius`): Silhouette Card Maker's own (3 mm, 1 for Japanese cards) whatever the setting,
 * else about a real card's when Round corners is on. Null with no cutting machine.
 */
export function cutRadius(s: PrintSettings): number | null {
  return s.registration === "none" ? null : coreCutRadius(s);
}

/** A rounded rectangle as an SVG path. */
const roundRect = ({ x, y, w, h, r }: RoundRect) => `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;

/** Standard Magic card trim (mm): the source trim behind MPC Autofill and Yama's real-bleed backs. */
const MAGIC = { w: 63, h: 88 };

/** How far a preview picture reaches past a 63 × 88 mm Magic trim, mm (MPC Autofill ~3.2 mm, bleed-tolerant Yama backs their real bleed). */
const thumbExtent = (ref: ImageRef | null | undefined) => (ref?.src === "mpc" ? 3.2 : ref?.src === "yama" ? YAMA_PICTURES[ref.id].bleedMm : 0);

/** Render PDF text and polygon ops (sheet labels, feed note, feed arrows) in layout mm coordinates. */
function ChromeOps({ ops, pageH, prefix }: { ops: PdfOp[]; pageH: number; prefix: string }) {
  return (
    <>
      {ops.map((op, i) => {
        if (op.op === "poly") {
          const pts = op.points.map(([x, y]) => `${fromPt(x)},${pageH - fromPt(y)}`).join(" ");
          return <polygon key={`${prefix}-p-${i}`} points={pts} fill={cssColor(op.color)} />;
        }
        if (op.op === "text") {
          const x = fromPt(op.x);
          const y = pageH - fromPt(op.y);
          const rot = op.up ? `rotate(-90 ${x} ${y})` : op.down ? `rotate(90 ${x} ${y})` : undefined;
          return (
            <text
              key={`${prefix}-t-${i}`}
              x={x}
              y={y}
              fill={cssColor(op.color)}
              transform={rot}
              className="pp-pdf-text"
              fontSize={fromPt(op.size)}
            >
              {op.text}
            </text>
          );
        }
        return null;
      })}
    </>
  );
}

export function SheetPreview({
  project,
  placed,
  side,
  sheet = 0,
  total = 1,
  mode,
  backPage,
  frontPage,
  onPick,
  onToggleReprint,
  markedKeys,
  label,
  size = "small",
  made,
  pairSplitBacks,
  cutMarks = "front",
}: {
  project: PrintProject;
  placed: Placed[];
  side: "front" | "back";
  /** 0-based sheet index and total sheets, for the printed sheet label and PAGE n feed note. */
  sheet?: number;
  total?: number;
  /** Override export mode / page numbers when previewing a specific export subset. */
  mode?: PrintMode;
  backPage?: number;
  frontPage?: number;
  /** A slot pressed: which of the card's pictures it shows ("cardBack": the project's card back). */
  onPick?: (card: PrintCard, face: "front" | "back" | "cardBack") => void;
  /** When picking cards to reprint directly on the sheet, pressing a slot toggles it instead of opening the art picker. */
  onToggleReprint?: (pl: Placed) => void;
  /** Placed slot keys (`placedKey`) currently marked to reprint, shown with a corner badge. */
  markedKeys?: ReadonlySet<string>;
  label: string;
  /** "large" when the sheet is zoomed in: the larger previews, so the cards stay sharp. */
  size?: "small" | "large";
  /** Override date string for deterministic tests. */
  made?: string;
  /** One-time backs-only opposite-face pairing for split double-faced slots. */
  pairSplitBacks?: SplitBackPairing;
  cutMarks?: SheetOptions["cutMarks"];
}) {
  const s = project.settings;
  const g = grid(s);
  const W = g.pageW;
  const H = g.pageH;
  const portrait = turnedToPortrait(g, s);
  const sheetOpts = pairSplitBacks ? { pairSplitBacks } : undefined;
  const hasBacks = !!project.back || placed.some((pl) => pictureAt(project, pl, "back", sheetOpts));
  const chrome = sheetChrome(project, placed, side, {
    sheet,
    total,
    mode: mode ?? (hasBacks ? "duplex" : "fronts"),
    backPage: backPage ?? 2 * sheet + 2,
    frontPage: frontPage ?? 2 * sheet + 1,
    made: made ?? todayIso(),
    pairSplitBacks,
  });
  const rawAvoid = [chrome.noteBox, ...chrome.labelBoxes].filter((r) => r !== undefined);
  const backAvoid = side === "back" && s.backRotate ? rawAvoid.map((r) => turnedBox(r, { x: W / 2, y: H / 2 }, -s.backRotate)) : rawAvoid;
  const markedBack = side === "back" && cutMarks !== "front";
  const lines = markedBack ? [] : guideLines(g, s, placed.map((p) => p.slot), side, backAvoid);
  const chromeOps = markedBack ? [] : [...chrome.label, ...chrome.note];
  const rotatedChrome = chromeOps.filter((op) => !op.unrotated);
  const fixedChrome = chromeOps.filter((op) => op.unrotated);
  // As in the PDF, the back's registration layer follows the artwork inside its rotation.
  const markSettings = markedBack ? backCutLayout(s, []).settings : side === "front" && cutMarks !== "back" ? s : null;
  const marks = markSettings ? registrationMarks(g, markSettings).marks : [];
  const clearing = markSettings ? cornerClearing(g, markSettings) : null;
  const clipId = `pp-clear-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const tileId = `pp-tile-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const skipped = new Set(s.skip);
  // On the backs, as they print: turned half way round when the printer mirrors rows, and by the backs' own turn.
  const turned = side === "back" && backsTurned(g);
  const backTurn: CSSProperties | undefined = side === "back" && s.backRotate ? { transform: `rotate(${s.backRotate}deg)` } : undefined;
  // Turned to portrait: the outer layer rotates 90° CCW identically to pdf.ts's `portrait` matrix,
  // so marks, cards, labels and the feed note sit in the exact printed PDF corners.
  const innerStyle: CSSProperties = portrait
    ? { left: 0, top: "100%", width: pct(W / H), height: pct(H / W), transformOrigin: "0 0", transform: "rotate(-90deg)" }
    : { inset: 0 };
  const filled = new Set(placed.map((pl) => pl.slot));
  // Where a cutting machine cuts each card, corners as it rounds them, on the fronts.
  const radius = side === "front" ? cutRadius(s) : null;
  const cuts = radius == null ? [] : placed.map((pl) => trimOf(cellOf(g, s, pl.slot, side), s));
  return (
    <figure
      className="pp-page"
      data-portrait={portrait ? "true" : undefined}
      style={{ aspectRatio: portrait ? `${H} / ${W}` : `${W} / ${H}` }}
      aria-label={label}
    >
      <div className="pp-page-inner" style={innerStyle}>
        <div className="pp-page-turn" style={backTurn}>
          {/* Slots left empty, outlined faintly so the grid reads. */}
          {Array.from({ length: g.perPage }, (_, i) => i)
            .filter((i) => skipped.has(i))
            .map((i) => {
              const t = trimOf(cellOf(g, s, i, side), s);
              return <span key={`skip-${i}`} className="pp-skipped" style={{ left: pct(t.x / W), top: pct(t.y / H), width: pct(t.w / W), height: pct(t.h / H) }} aria-hidden="true" />;
            })}
          {placed.map((pl) => {
            const face = pictureAt(project, pl, side, sheetOpts);
            const trim = trimOf(cellOf(g, s, pl.slot, side), s);
            const bleed = Math.min(pl.card.bleed ?? s.bleed, s.bleed);
            const yamaSpec: YamaPictureSpec | null = face?.src === "yama" ? YAMA_PICTURES[face.id] : null;
            const ext = Math.max(thumbExtent(face), 0);
            // Match the PDF's exact clip box (including backOuterBleed on outside edges): where the
            // thumbnail itself lacks bleed (Scryfall / 0-bleed Yama scan), the dark slot extends to
            // the full printed area while the card art stays locked to its exact trim coordinates.
            // For Magic-proportioned real-bleed art (MPC / Yama 6 mm backs) on custom card sizes,
            // scale relative to the 63 × 88 mm source trim (cover-crop centred) just as render.ts does.
            const clip = printedArea(g, s, pl.slot, side, bleed, filled);
            const img =
              ext > 0
                ? (() => {
                    const scale = Math.max(trim.w / MAGIC.w, trim.h / MAGIC.h);
                    const imgW = (MAGIC.w + 2 * ext) * scale;
                    const imgH = (MAGIC.h + 2 * ext) * scale;
                    const imgX = trim.x + (trim.w - imgW) / 2;
                    const imgY = trim.y + (trim.h - imgH) / 2;
                    return { left: pct((imgX - clip.x) / clip.w), top: pct((imgY - clip.y) / clip.h), width: pct(imgW / clip.w), height: pct(imgH / clip.h) };
                  })()
                : { left: pct((trim.x - clip.x) / clip.w), top: pct((trim.y - clip.y) / clip.h), width: pct(trim.w / clip.w), height: pct(trim.h / clip.h) };
            const name = nameAt(project, pl, side, sheetOpts);
            // Which picture a press changes: the face the slot shows, or on the backs the card's own
            // back (a back face behind it, or a back of its own), else the project's card back.
            const which =
              side === "front"
                ? pl.face
                : isPairedSplitBack(project, pl, pairSplitBacks)
                  ? pl.face === "back"
                    ? "front"
                    : "back"
                  : isTwoSidedDfc(pl, s) || (!pl.card.backName && !pl.sleeveCopy && !!pl.card.back)
                    ? "back"
                    : "cardBack";
            const slotTitle =
              side === "front"
                ? pl.sleeveCopy
                  ? `${name} (deck front — regular back): change its picture`
                  : isTwoSidedDfc(pl, s)
                    ? `${name} (two-sided — back: ${pl.card.backName}): change its picture`
                    : `${name}: change its picture`
                : pl.sleeveCopy
                  ? `Card back behind ${pl.card.name} (deck front): change its picture`
                  : `${name}: change its picture`;
            const style = { left: pct(clip.x / W), top: pct(clip.y / H), width: pct(clip.w / W), height: pct(clip.h / H) };
            const patId = `${tileId}-${pl.slot}`;
            const picture =
              face?.src === "yama" && yamaSpec?.tileMm ? (
                <svg className="pp-slot-img pp-slot-tile" viewBox={`${clip.x} ${clip.y} ${clip.w} ${clip.h}`} preserveAspectRatio="none" role="img" aria-label={name}>
                  <defs>
                    <pattern id={patId} patternUnits="userSpaceOnUse" x={W / 2} y={H / 2} width={yamaSpec.tileMm} height={yamaSpec.tileMm}>
                      <image
                        href={yamaImage(face.id, "print")}
                        x={-(yamaSpec.tilePadMm ?? 0)}
                        y={-(yamaSpec.tilePadMm ?? 0)}
                        width={yamaSpec.tileMm + 2 * (yamaSpec.tilePadMm ?? 0)}
                        height={yamaSpec.tileMm + 2 * (yamaSpec.tilePadMm ?? 0)}
                        preserveAspectRatio="none"
                        transform={turned ? `rotate(180 ${yamaSpec.tileMm / 2} ${yamaSpec.tileMm / 2})` : undefined}
                      />
                    </pattern>
                  </defs>
                  <rect x={clip.x} y={clip.y} width={clip.w} height={clip.h} fill={`url(#${patId})`} />
                </svg>
              ) : (
                <PrintImage image={face} size={size} name={side === "back" && !face ? "Card back" : name} className={`pp-slot-img${turned ? " is-turned" : ""}`} style={img} />
              );
            const key = placedKey(pl);
            const marked = !!markedKeys?.has(key);
            const slotClass = `pp-slot${marked ? " is-reprint" : ""}${onToggleReprint ? " is-picking" : ""}`;
            const badge = marked ? (
              <span className="pp-slot-badge" aria-hidden="true">
                Reprint
              </span>
            ) : null;
            if (onToggleReprint) {
              const partNote = pl.sleeveCopy ? " (deck front)" : !isTwoSidedDfc(pl, s) ? "" : s.dfcBacks !== "pair" ? " (two-sided)" : pl.boxCopy ? " (two-sided, deck box)" : " (two-sided, deck)";
              const toggleLabel = `${marked ? "Unmark" : "Mark"} ${name}${partNote} for reprint`;
              return (
                <Button key={key} className={slotClass} style={style} aria-pressed={marked} onClick={() => onToggleReprint(pl)} title={toggleLabel} aria-label={toggleLabel}>
                  {picture}
                  {badge}
                </Button>
              );
            }
            return onPick ? (
              <Button key={key} className={slotClass} style={style} onClick={() => onPick(pl.card, which)} title={slotTitle} aria-label={slotTitle}>
                {picture}
                {badge}
              </Button>
            ) : (
              <span key={key} className={slotClass} style={style}>
                {picture}
                {badge}
              </span>
            );
          })}
          <svg className="pp-guides" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
            {lines.map((l, i) => (
              <line key={i} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} stroke={s.guideColor} strokeWidth={Math.max(0.2, fromPt(s.guideWidth))} strokeDasharray={s.guideStyle === "dashed" ? "1.06 0.7" : undefined} />
            ))}
            <g transform={markedBack ? `translate(${s.backOffsetX} ${s.backOffsetY})` : undefined}>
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
            </g>
            {cuts.map((t, i) => (
              <rect key={`cut${i}`} className="pp-cut-line" x={t.x} y={t.y} width={t.w} height={t.h} rx={radius ?? 0} ry={radius ?? 0} fill="none" />
            ))}
            <ChromeOps ops={rotatedChrome} pageH={H} prefix="rot" />
          </svg>
        </div>
        {fixedChrome.length > 0 && (
          <svg className="pp-guides" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
            <ChromeOps ops={fixedChrome} pageH={H} prefix="fix" />
          </svg>
        )}
      </div>
    </figure>
  );
}
