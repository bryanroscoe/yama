// Printing and cutting a sheet with Silhouette Card Maker's template, step by step. Written from
// Bryan's first cut on a Cameo 5 Alpha (7 Dec 2026), where each of these went wrong once: a
// borderless print that enlarged the page and pushed the marks off it, Studio set to the other
// mark pattern, a 4-mark sheet printing into the Alpha's scan bands, a test cut taken for a
// registered one, settings too light for card stock, and fresh ink lifting on a new mat.
import { grid, PAGE_SIZES, SCM_BORDERLESS_INSET, SCM_BORDERLESS_MAT, scmFor, sheetSizes, type PrintSettings } from "@yama/core/print";

const mm = (v: number) => `${Math.round(v * 10) / 10}`;

/** The cut settings noted for this paper, as Studio's Send panel names them, or null when none are. */
export function cutWords(s: Pick<PrintSettings, "cutMaterial" | "cutDepth" | "cutForce" | "cutSpeed" | "cutPasses">): string | null {
  const parts = [
    s.cutMaterial.trim() || null,
    s.cutDepth != null ? `blade ${s.cutDepth}` : null,
    s.cutForce != null ? `force ${s.cutForce}` : null,
    s.cutSpeed != null ? `speed ${s.cutSpeed}` : null,
    s.cutPasses != null ? `${s.cutPasses} ${s.cutPasses === 1 ? "pass" : "passes"}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

export function ScmSteps({ s }: { s: PrintSettings }) {
  const found = scmFor(s);
  if (!("layout" in found)) return null;
  const g = grid(s);
  const size = sheetSizes(g, s);
  // Silhouette Card Maker's papers all have names (scmFor finds no template for your own size).
  const paper = s.page === "custom" ? "" : PAGE_SIZES[s.page].label.replace(/ \(.*$/, "");
  const three = s.scmMarks === 3;
  const cut = cutWords(s);
  // Over 12 inches either way, Silhouette Card Maker's template is on a 12 × 24 in mat.
  const bigMat = Math.max(g.pageW, g.pageH) > 304.8 + 0.01;
  return (
    <ol className="small pp-tips">
      <li>
        Download the template,{" "}
        <a href={found.url} rel="noreferrer" target="_blank">
          {found.template}
        </a>
        , and open it in Silhouette Studio (any edition, the free one too).
      </li>
      <li>
        In Studio's Page Setup, set Machine to{" "}
        {three ? (
          <>
            yours. On a Cameo 5 Alpha choose <b>CAMEO 5</b>, not CAMEO 5α: it then reads these 3 marks, the way Silhouette Card Maker tests it and most Alpha owners cut.
          </>
        ) : (
          <>
            <b>CAMEO 5α</b>.
          </>
        )}{" "}
        Studio should show {three ? "a square top left and an L top right and bottom left" : "an L in every corner"}, as this sheet prints them. If it shows the other pattern, the
        cutter looks for marks that aren't there.
      </li>
      <li>
        Print at <b>100%</b> on {paper} card stock, choosing the plain {paper} paper size
        {s.scmBorderless
          ? ` if it prints the marks whole (they're ${SCM_BORDERLESS_INSET} mm from the edge); its borderless size only with any enlarging (expansion, overspray) off, as that enlarges the page and pushes the marks off it`
          : ", not its borderless one, which enlarges the page and pushes the marks off it"}
        . In a Mac's print dialog choose Scale 100% and turn Scale to Fit off. Let the ink dry before the sheet goes on the mat: fresh ink lifts off on a sticky one.
      </li>
      <li>
        Measure the fronts before cutting. On a sheet with every slot filled, the printed cards measure{" "}
        <b>
          {mm(size.cards.w)} × {mm(size.cards.h)} mm
        </b>{" "}
        from outside edge to outside edge
        {size.marks && (
          <>
            , and the marks' corner lines are {mm(size.marks.w)} × {mm(size.marks.h)} mm apart, middle to middle
          </>
        )}
        . A few millimetres off means the print was scaled, and the cuts will drift.
      </li>
      <li>
        Put it on {bigMat ? "a 12 × 24 in mat" : "the mat"} <b>fronts up</b> (the marks are on the fronts)
        {found.layout.landscape && !bigMat ? ", sideways, its long edge going into the machine first," : bigMat ? ", turned as Studio shows it on the mat," : ""} with the{" "}
        {three ? "square" : "Ls"} where Studio shows {three ? "it" : "them"},{" "}
        {s.scmBorderless
          ? `${SCM_BORDERLESS_MAT} mm in from the grid's top and left edges, not against them: the borderless template's page is 13 mm larger each way.`
          : "against the grid's top left corner."}{" "}
        Cover the card next to the bottom left L with a light-coloured sticky note, so the machine doesn't take the card's edge for the mark, and peel it off once the marks are read
        (Silhouette Card Maker's guide).
      </li>
      <li>
        {cut ? <>Cut settings that worked for this paper: {cut}. </> : null}
        Test Cut doesn't read the marks, so try it on a scrap of the same paper: raise the force or add a pass until the shape drops out cleanly{cut ? "" : ", and note what worked under Cutting machine"}.
      </li>
      <li>
        Send. Watch the scan: if Studio says it couldn't find a mark, or offers to cut anyway, cancel, as a cut after a failed read lands in the wrong place. If it keeps misreading
        the same mark, cover the card nearest that one too, or leave that slot empty (Layout).
      </li>
    </ol>
  );
}
