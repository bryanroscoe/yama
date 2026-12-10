// Printing and cutting a sheet with Silhouette Card Maker's template, step by step. Written from
// Bryan's first cuts on a Cameo 5 Alpha (7 and 8 Dec 2026), where each of these went wrong once:
// a borderless print that enlarged the page and pushed the marks off it, Studio set to the other
// mark pattern, a 4-mark sheet printing into the Alpha's scan bands, a test cut taken for a
// registered one, settings too light for card stock, fresh ink lifting on a new mat, the cards'
// black borders read as marks, backs upside down after turning the sheet by hand, banding, and a
// cut on a print not yet dry that didn't go through everywhere.
import { feedNote, grid, PAGE_SIZES, SCM_BORDERLESS_INSET, SCM_BORDERLESS_MAT, scmFor, sheetSizes, type PrintSettings } from "@yama/core/print";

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
  const byHand = s.flip === "hand";
  const note = feedNote(g, s);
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
        , and open only that in Silhouette Studio (any edition, the free one too). Don't place or import the PDF in Studio: the template already has the cut lines, and the PDF
        goes to the printer.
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
        . In a Mac's print dialog choose Scale 100% and turn Scale to Fit off. In the printer's own settings choose quality <b>High</b>, a thick matte paper type and High Speed
        off, and feed the card stock from the rear feed.
      </li>
      <li>
        Thin lines at a regular spacing across the sheet, square to the way it feeds, are the printer's paper advance (banding), not the file: run its Horizontal Alignment.
        Blurry or doubled text calls for its Vertical Alignment.
      </li>
      {byHand ? (
        <li>
          For backs, print page 1 (the fronts), turn the sheet over, and put the other end into the printer first
          {note ? ", the end the note and arrows on the fronts point at," : ""} for page 2 (the backs). Don't use the printer's duplex. The backs land behind their fronts and come
          out upright.
        </li>
      ) : (
        <li>
          These backs are mirrored for a duplex printer turning the sheet on its {s.flip} edge. Turning it over by hand instead, other end first? Choose By hand under Backs, so
          the backs land behind their fronts and come out upright.
        </li>
      )}
      <li>
        Let the print dry overnight, or at least several hours, before it goes on the mat. Card stock that's still damp tears instead of cutting, and fresh ink lifts off on a sticky
        mat.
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
          : "against the grid's top left corner."}
        {s.scmClearCorners ? " The fronts are left white around the marks, so the machine doesn't take a card's black border for one." : ""}
      </li>
      <li>
        {cut ? <>Cut settings noted for this paper: {cut}. </> : null}
        Test Cut doesn't read the marks, so try it on a dry scrap of the same paper: raise the force or add a pass until the shape drops out cleanly{cut ? "" : ", and note the settings under Cutting machine"}.
      </li>
      <li>
        If a cut doesn't go through, change one thing at a time, in this order: lower the speed to 3; then 2 passes, or 3 if that's still short; then raise the force (and blade
        depth 5 to 6 for thick card stock). Cuts that miss in the same spots every time mean the sheet is lifting or the mat isn't gripping there; misses in random spots call for
        more force. Note each try, and whether it went through, in the print log.
      </li>
      <li>
        To lift cards off a sticky mat without tearing the card stock, flip the mat face-down on the table and peel the mat away from the cards, curling the mat instead of the
        cards. On a Cameo 5 Alpha, Silhouette's Electrostatic Mat holds card stock with no adhesive (choose it in Studio's Page Setup).
      </li>
      <li>
        Send. Watch the scan: if Studio says it couldn't find a mark, or offers to cut anyway, cancel, as a cut after a failed read lands in the wrong place. If a mark still
        misreads, leave the slot nearest it empty (Layout) and print that sheet again.
      </li>
    </ol>
  );
}
