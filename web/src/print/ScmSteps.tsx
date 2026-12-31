// Printing and cutting a sheet on a Silhouette cutter, step by step. Combines what Bryan learned
// cutting proxies on a Cameo 5 Alpha (7–10 Dec 2026) with Card Maker's verified Cameo 5 +
// Electrostatic 12 × 12 in Mat + Epson ET-8550 cardstock workflow (11–15 Dec 2026):
// ready-to-open .studio3 files (Standard sticky 12 × 12 or Electrostatic 12 × 12 mat), DXF fallback
// for any paper size in Studio Free Edition, Cut Test Sheet offset calibration, outside-edge mark
// measurement, macOS ICC preset Scale-to-Fit and 20 mm Rear Slot traps, and checking a corner
// before unloading the mat.
import {
  activeRegistrationLength,
  cutPlacement,
  cutTrims,
  feedNote,
  grid,
  PAGE_SIZES,
  SCM_BORDERLESS_INSET,
  SCM_BORDERLESS_MAT,
  scmFor,
  scmTemplateCuts,
  sheetSizes,
  sheetTrims,
  studio3Problem,
  studio3SquarePage,
  studio3Untried,
  turnedByHand,
  type PrintSettings,
} from "@yama/core/print";

const mm = (v: number) => `${Math.round(v * 10) / 10}`;
const inch = (v: number) => `${(v / 25.4).toFixed(3)}`;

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

export function ScmSteps({ s, slots, backMarks = false }: { s: PrintSettings; slots?: number[]; backMarks?: boolean }) {
  if (s.registration === "none") return null;
  const isScm = s.registration === "scm";
  const found = isScm ? scmFor(s) : null;
  if (isScm && (!found || !("layout" in found))) return null;
  const g = grid(s);
  const size = sheetSizes(g, s);
  const paper = s.page === "custom" ? `${mm(g.pageW)} × ${mm(g.pageH)} mm` : PAGE_SIZES[s.page].label.replace(/ \(.*$/, "");
  const three = !isScm || s.scmMarks === 3;
  const byHand = turnedByHand(s);
  const end = s.flip === "hand-same" ? "same" : "other";
  const note = feedNote(g, s);
  const cut = cutWords(s);
  const esMat = s.cutMat === "electrostatic";
  const canStudio3 = !studio3Problem(s);
  const square = canStudio3 ? studio3SquarePage(s) : null;
  const untried = canStudio3 ? studio3Untried(s) : null;
  const landscape = found && "layout" in found ? found.layout.landscape : g.pageW > g.pageH;
  const bigMat = Math.max(g.pageW, g.pageH) > 304.8 + 0.01;
  const { pageW, pageH, trims } = sheetTrims(s, slots);
  // Borderless SCM uses a Studio page 13 mm larger each way (+6.5 mm per edge) with 10 mm Studio marks so the marks sit 3.5 mm from the physical sheet.
  const borderlessPad = isScm && s.scmBorderless ? SCM_BORDERLESS_MAT : 0;
  const studioW = pageW + 2 * borderlessPad;
  const studioH = pageH + 2 * borderlessPad;
  const placement = cutPlacement(
    studioW,
    studioH,
    cutTrims(trims, s).map((t) => ({ ...t, x: t.x + borderlessPad, y: t.y + borderlessPad })),
  );
  const markLen = activeRegistrationLength(s);
  const studioInset = isScm ? 10 : s.registrationInset;
  // Upstream SCM templates only match an unmodified full sheet on the standard mat with zero cut offset; otherwise Yama's own files carry the exact slots, mat and shift.
  const matchesUpstreamTemplate = !!(found && "layout" in found) && scmTemplateCuts(s, slots);

  return (
    <ol className="small pp-tips">
      <li>
        {canStudio3 ? (
          <>
            Download Yama's ready-to-open <b>.studio3</b> cut file ({esMat ? "Electrostatic 12 × 12 in Mat" : "Standard 12 × 12 in mat"}, CAMEO 5, 3 marks, your skipped slots and
            cut offset already baked in)
            {matchesUpstreamTemplate && found && "layout" in found && (
              <>
                {" "}
                — or Silhouette Card Maker's template,{" "}
                <a href={found.url} rel="noreferrer" target="_blank">
                  {found.template}
                </a>
              </>
            )}{" "}
            — and open only that in Silhouette Studio (any edition, the free one too). Don't place or import the PDF in Studio: the cut file already has the cut lines, and the PDF
            goes to the printer.
            {untried && <> {untried}</>}
          </>
        ) : matchesUpstreamTemplate && found && "layout" in found ? (
          <>
            Download the template,{" "}
            <a href={found.url} rel="noreferrer" target="_blank">
              {found.template}
            </a>
            , and open only that in Silhouette Studio (any edition, the free one too). Don't place or import the PDF in Studio: the template already has the cut lines, and the PDF
            goes to the printer.
          </>
        ) : (
          <>
            Download Yama's generated <b>.dxf</b> cut file (opens in Silhouette Studio Free Edition; .svg needs Designer Edition) and open only that in Studio. Don't place or import
            the PDF in Studio. In Studio's Preferences → Import → DXF choose <b>Open: As-is</b> so Studio doesn't auto-scale it
            {placement && (
              <>
                : the selected cut lines should measure{" "}
                <b>
                  {mm(placement.w)} × {mm(placement.h)} mm
                </b>{" "}
                and sit{" "}
                {placement.centered ? (
                  <>
                    centred on the page (<b>Transform → Center to Page</b>)
                  </>
                ) : (
                  <>
                    at top-left <b>({mm(placement.x)}, {mm(placement.y)}) mm</b> (Transform → Move To)
                  </>
                )}
              </>
            )}
            .
            {found && "layout" in found && (
              <>
                {" "}
                (Not Silhouette Card Maker's {found.template}: it cuts every slot, with no cut offset, set for the standard mat.)
              </>
            )}
          </>
        )}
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
        Check Mat is{" "}
        <b>{bigMat ? "12 × 24 in" : esMat ? "Electrostatic Mat (12 × 12 in)" : "Cameo 12 × 12 in (standard)"}</b>
        {!bigMat && " (picking the wrong mat shifts cuts vertically by 3.9 mm)"}.
        {!canStudio3 && !matchesUpstreamTemplate && (
          <>
            {" "}
            {borderlessPad > 0 ? (
              <>
                Set Studio's custom media size to{" "}
                <b>
                  {mm(studioW)} × {mm(studioH)} mm
                </b>{" "}
                (13 mm larger each way so Studio's 10 mm marks land {SCM_BORDERLESS_INSET} mm from your sheet), and turn
              </>
            ) : (
              "Turn"
            )}{" "}
            on Type 1 Registration Marks: inset <b>{mm(studioInset)} mm</b> ({inch(studioInset)} in), length <b>{mm(markLen)} mm</b> ({inch(markLen)} in), thickness <b>1 mm</b>{" "}
            (0.039 in).
          </>
        )}{" "}
        Studio should show {three ? "a square top left and an L top right and bottom left" : "an L in every corner"}, as this sheet prints them. If it shows the other pattern, the
        cutter looks for marks that aren't there.
      </li>
      <li>
        Print at <b>100%</b> on {paper} card stock, choosing the plain {paper} paper size
        {isScm && s.scmBorderless
          ? ` if it prints the marks whole (they're ${SCM_BORDERLESS_INSET} mm from the edge); its borderless size only with any enlarging (expansion, overspray) off, as that enlarges the page and pushes the marks off it`
          : ", not its borderless one, which enlarges the page and pushes the marks off it"}
        . In a Mac's print dialog choose Scale 100% and turn Scale to Fit off — <b>re-check Scale 100% after picking any saved ICC preset</b>, because macOS custom presets often
        re-enable Scale to Fit. In the printer's own settings choose quality <b>High</b>, a thick matte paper type and High Speed off, and feed the card stock from the rear feed
        (on an Epson ET-8550 use the top Rear Paper Tray, not the single-sheet straight-through Rear Paper Feed Slot / Velvet Fine Art preset whose 20 mm bottom margin clips
        marks). When using an ICC ColorSync profile, leave Yama's colour sliders at 0 and gamma at 1.
      </li>
      <li>
        Thin lines at a regular spacing across the sheet, square to the way it feeds, are the printer's paper advance (banding), not the file: run its Horizontal Alignment.
        Blurry or doubled text across the whole page calls for its Vertical Alignment. If text blurs or shifts only in the final 1.5 inches (38 mm) of heavy card stock — after the
        trailing edge releases from the main feed pinch roller — printer calibration cannot cancel that variable tail kick: keep High Speed off, turn on Thick Paper (wider platen
        gap) if your driver offers it, and shift the grid away from the trailing edge under Layout → Sheet (or leave the affected trailing slot empty).
      </li>
      {byHand ? (
        <li>
          For backs, print page 1 (the fronts), turn the sheet over, and put the {end} end into the printer first
          {note ? ", the end the note and arrows on the fronts point at," : ""} for page 2 (the backs). Don't use the printer's duplex. The backs land behind their fronts and come
          out upright.{!backMarks && " Both sides print turn-over arrows so either side can go first."}
        </li>
      ) : (
        <li>
          These backs are mirrored for a duplex printer turning the sheet on its {s.flip} edge. Turning it over by hand instead? Choose By hand under Backs, for
          the end you put in first, so the backs land behind their fronts and come out upright.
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
            , and the marks' corner lines are {mm(size.marks.w)} × {mm(size.marks.h)} mm apart, middle to middle (
            <b>
              {mm(size.marks.w + 1)} × {mm(size.marks.h + 1)} mm
            </b>{" "}
            outside edge to outside edge)
          </>
        )}
        . A few millimetres off means the print was scaled, and the cuts will drift.
      </li>
      <li>
        Put it on {bigMat ? "a 12 × 24 in mat" : esMat ? "the Electrostatic Mat" : "the mat"} <b>fronts up</b> (the marks are on the fronts)
        {landscape && !bigMat ? ", sideways, its long edge going into the machine first," : bigMat ? ", turned as Studio shows it on the mat," : ""} with the{" "}
        {three ? "square" : "Ls"} where Studio shows {three ? "it" : "them"},{" "}
        {isScm && s.scmBorderless
          ? `${SCM_BORDERLESS_MAT} mm in from the grid's top and left edges, not against them: the borderless template's page is 13 mm larger each way.`
          : "against the grid's top left corner."}
        {esMat && !bigMat && (
          <>
            {" "}
            Turn the Electrostatic Mat bed power ON and smooth the protective sheet flat with no trapped air bubbles before loading.
            {square &&
              ` Studio locks the Electrostatic Mat to portrait, so Yama's .studio3 uses ${square.page} custom page with a ${square.bottomInset} bottom mark inset — align your landscape sheet to the top-left of the page outline.`}
          </>
        )}
        {s.scmClearCorners ? " The fronts are left white around the marks, so the machine doesn't take a card's black border for one." : ""}
      </li>
      <li>
        {cut ? <>Cut settings noted for this paper: {cut}. </> : null}
        Test Cut doesn't read the marks, so try it on a dry scrap of the same paper: raise the force or add a pass until the shape drops out cleanly
        {cut ? "" : ", and note the settings under Cutting machine"}. If registered cuts land consistently shifted from the printed edges, print the <b>Cut test sheet (PDF)</b> on
        plain paper, cut it, and enter where the cut crossed the scales under Cutter → Cut offset (if an offset is already saved, add any remaining shift to it), then download the
        cut file again.
      </li>
      <li>
        If a cut doesn't go through, change one thing at a time, in this order: lower the speed to 3; then 2 passes, or 3 if that's still short; then raise the force (and blade
        depth 5 to 6 for thick card stock). Cuts that miss in the same spots every time mean the sheet is lifting or the mat isn't gripping there; misses in random spots call for
        more force. Note each try, and whether it went through, in the print log.
      </li>
      <li>
        {esMat ? (
          <>
            On the <b>Electrostatic Mat</b>, turn electrostatic suction off after cutting and lift cards cleanly with no adhesive peeling (if using a sticky mat instead, flip the mat
            face-down on the table and peel the mat away from the cards, curling the mat instead of the cards).
          </>
        ) : (
          <>
            To lift cards off a sticky mat without tearing the card stock, flip the mat face-down on the table and peel the mat away from the cards, curling the mat instead of the
            cards. On a Cameo 5 or Cameo 5 Alpha, Silhouette's Electrostatic Mat holds card stock with no adhesive (choose Electrostatic 12 × 12 in under Cutter so Yama writes it
            into the .studio3 file).
          </>
        )}
      </li>
      <li>
        Send. Watch the scan: if Studio says it couldn't find a mark, or offers to cut anyway, cancel, as a cut after a failed read lands in the wrong place. When cutting
        finishes, <b>don't unload the mat yet</b> — lift a corner of one card first; if it isn't cut all the way through, press Send again while the sheet stays registered on the
        mat. If a mark still misreads, leave the slot nearest it empty (Layout) and print that sheet again.
      </li>
    </ol>
  );
}
