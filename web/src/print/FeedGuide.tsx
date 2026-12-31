// Visual flip and feed guide for printing backs: a tiny diagram of Page 1's printed corner mark
// (or leading short edge on landscape duplex sheets) and which way to turn and feed it for Page 2,
// derived from the same `feedGuide` and `feedNote` math as the PDF.
import { feedGuide, feedNote, grid, turnedByHand, type PrintSettings } from "@yama/core/print";

function FlipDiagram({
  flipAxis,
  dotCorner,
  dotFirst,
  hasArrows,
  landscapePdf,
}: {
  flipAxis: "short" | "long";
  dotCorner: "top-left" | "bottom-left" | null;
  dotFirst: boolean | null;
  hasArrows: boolean;
  landscapePdf: boolean;
}) {
  // Two miniature portrait sheets in physical paper-feed orientation:
  // Left = Page 1 held portrait (fronts facing you; for landscape duplex, kept portrait as it left
  // the output tray rather than turned sideways, with the leading short edge marked at top).
  // Right = Page 2 standing in a rear-feed tray (blank side facing you, bottom edge feeding down
  // into the rollers first).
  // - flipAxis === "short" (by hand other end first / short-edge): turn left-to-right so the bottom edge stays down
  //   into the rear slot (left ■ moves to right ■; top leading bar stays at top).
  // - flipAxis === "long" (by hand same end first / long-edge): flip top-to-bottom so the top edge moves down into the
  //   rear slot (top-left ■ moves to bottom-left ■; top leading bar moves to bottom).
  const showDot = !!dotCorner && dotFirst !== null;
  const p1DotY = dotCorner === "bottom-left" ? 39 : 11;
  const p2DotX = flipAxis === "short" ? 105 : 85;
  const p2DotY = dotFirst === true ? 39 : 11;
  const p2LeadY = flipAxis === "long" ? 43.5 : 7;
  return (
    <svg className="pp-feed-diagram" viewBox="0 0 124 62" width="124" height="62" aria-hidden="true">
      {/* Page 1: printed fronts facing you in physical portrait feed orientation */}
      <rect x="6" y="7" width="32" height="40" rx="2" fill="#f2efe8" stroke="#2a2e33" strokeWidth="1" />
      {landscapePdf ? (
        <>
          {/* Highlighted leading short edge that fed first on Page 1 */}
          <rect x="6" y="7" width="32" height="3.5" rx="1" fill="#0b0c0e" />
          {/* Sideways card thumbnails to show landscape art sitting across the portrait sheet */}
          <rect x="10" y="14" width="11" height="7" rx="1" fill="#2a2e33" opacity="0.28" />
          <rect x="23" y="14" width="11" height="7" rx="1" fill="#2a2e33" opacity="0.28" />
          <rect x="10" y="23.5" width="11" height="7" rx="1" fill="#2a2e33" opacity="0.28" />
          <rect x="23" y="23.5" width="11" height="7" rx="1" fill="#2a2e33" opacity="0.28" />
          <rect x="10" y="33" width="11" height="7" rx="1" fill="#2a2e33" opacity="0.28" />
          <rect x="23" y="33" width="11" height="7" rx="1" fill="#2a2e33" opacity="0.28" />
        </>
      ) : (
        <>
          <rect x="11" y="13" width="10" height="12" rx="1" fill="#2a2e33" opacity="0.28" />
          <rect x="23" y="13" width="10" height="12" rx="1" fill="#2a2e33" opacity="0.28" />
          <rect x="11" y="27" width="10" height="12" rx="1" fill="#2a2e33" opacity="0.28" />
          <rect x="23" y="27" width="10" height="12" rx="1" fill="#2a2e33" opacity="0.28" />
        </>
      )}
      {showDot && <rect x="8.5" y={p1DotY} width="4" height="4" fill="#0b0c0e" />}
      {hasArrows && (
        <>
          <polygon points={flipAxis === "long" ? "15,11 18,11 16.5,8.5" : "15,43 18,43 16.5,45.5"} fill="#0b0c0e" />
          <polygon points={flipAxis === "long" ? "26,11 29,11 27.5,8.5" : "26,43 29,43 27.5,45.5"} fill="#0b0c0e" />
        </>
      )}

      {/* Turn motion between Page 1 and Page 2 in the rear feed */}
      {flipAxis === "short" ? (
        /* Turn left-to-right around vertical axis: bottom edge stays down into the slot */
        <g stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round">
          <line x1="60" y1="13" x2="60" y2="41" strokeDasharray="2 2" strokeWidth="1" opacity="0.55" />
          <path d="M 50 24 A 11 11 0 0 1 70 24" />
          <polyline points="66,22.5 70,24.5 70.5,20" />
        </g>
      ) : (
        /* Flip top-to-bottom around horizontal axis: top edge moves down into the slot */
        <g stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round">
          <line x1="48" y1="27" x2="72" y2="27" strokeDasharray="2 2" strokeWidth="1" opacity="0.55" />
          <path d="M 57 16 A 11 11 0 0 1 57 38" />
          <polyline points="61,35 56.5,38 61,41" />
        </g>
      )}

      {/* Page 2: blank side facing you, bottom edge entering the rear feed first */}
      <rect x="82" y="7" width="32" height="40" rx="2" fill="#f2efe8" stroke="#2a2e33" strokeWidth="1" />
      {landscapePdf && <rect x="82" y={p2LeadY} width="32" height="3.5" rx="1" fill="none" stroke="#0b0c0e" strokeWidth="1" strokeDasharray="2 1.2" />}
      {showDot && <rect x={p2DotX} y={p2DotY} width="4" height="4" fill="none" stroke="#0b0c0e" strokeWidth="1" strokeDasharray="1.5 1" />}
      {/* Feed arrow pointing down into printer slot */}
      <g stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round">
        <line x1="98" y1="50" x2="98" y2="59" />
        <polyline points="94.5,55.5 98,59 101.5,55.5" />
      </g>
    </svg>
  );
}

export function FeedGuide({ settings: s, noteText, cutFromBack }: { settings: PrintSettings; noteText?: string; cutFromBack?: boolean }) {
  const g = grid(s);
  if (g.problem) return null;
  const guide = feedGuide(g, s, noteText, cutFromBack);
  const printsArrows = turnedByHand(s) && !!feedNote(g, s, noteText);
  return (
    <div className="pp-feed-guide">
      <div className="pp-feed-guide-top">
        <FlipDiagram flipAxis={guide.flipAxis} dotCorner={guide.dotCorner} dotFirst={guide.dotFirst} hasArrows={printsArrows} landscapePdf={guide.landscapePdf} />
        <b className="small pp-feed-guide-head">{guide.headline}</b>
      </div>
      <span className="small dim pp-feed-guide-detail">{guide.detail}</span>
    </div>
  );
}
