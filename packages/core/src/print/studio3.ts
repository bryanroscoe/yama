// Which project settings can be cut from a Silhouette Studio file; shared/studio3Writer.ts writes it.
import { pageSize } from "./layout";
import { STUDIO_SQUARE_CORNER, studioPaper } from "./shared/studio3Writer";
import { activeRegistrationLength, cutRadius, scmFor } from "./silhouette";
import type { PrintSettings } from "./types";

export * from "./shared/studio3Writer";

export const studio3CornerRadius = (
  s: Pick<PrintSettings, "registration" | "card" | "cardW" | "cardH" | "roundCorners"> & { cornerRadius?: number | null },
) => cutRadius(s) || STUDIO_SQUARE_CORNER;

/** Why these settings can't produce a ready-to-open .studio3 file, or null when they can. */
export function studio3Problem(
  s: Pick<PrintSettings, "page" | "pageW" | "pageH" | "landscape" | "card" | "registration" | "scmMarks" | "scmBorderless" | "registrationInset">,
): string | null {
  if (s.registration === "none") return "Turn on Silhouette registration marks to download a Studio file.";
  const { w, h } = pageSize(s);
  if (!studioPaper(w, h)) return "The Studio file is made for US Letter and A4 paper only (use DXF for other paper sizes).";
  if (s.registration === "scm") {
    const found = scmFor(s);
    if ("problem" in found) return found.problem;
    if (s.scmMarks !== 3) return "The Studio file uses 3-corner registration marks (choose 3 corners, CAMEO 5 in Studio).";
    if (s.scmBorderless) return "The Studio file is for standard (10 mm inset) sheets; borderless sheets use Silhouette Card Maker's borderless template.";
    return null;
  }
  if (Math.abs(s.registrationInset - 10) > 0.01) return "The Studio file needs the marks' inset at 10 mm (use DXF for other insets).";
  return null;
}

/**
 * Studio keeps a page on the Electrostatic Mat no wider than it is tall, so a landscape sheet's file
 * has a square page the sheet fills the top of (cutTemplateStudio3): its size and the marks' bottom
 * inset, as Studio shows them. Null when the file's page is the paper itself.
 */
export function studio3SquarePage(s: Pick<PrintSettings, "page" | "pageW" | "pageH" | "landscape" | "cutMat">): { page: string; bottomInset: string } | null {
  const { w, h } = pageSize(s);
  if (s.cutMat !== "electrostatic" || w <= h) return null;
  const mm = (v: number) => `${Math.round(v * 10) / 10}`;
  return { page: studioPaper(w, h) === "letter" ? "an 11 × 11 in" : `a ${mm(w)} × ${mm(w)} mm`, bottomInset: `${mm(w - h + 10)} mm` };
}

/** What to do before trusting an A4 file, which nobody had opened in Studio or cut when it was added (29 Dec 2026); null for Letter. Drop it once one has been. */
export const studio3Untried = (s: Pick<PrintSettings, "page" | "pageW" | "pageH" | "landscape">): string | null => {
  const { w, h } = pageSize(s);
  return studioPaper(w, h) === "a4" ? "Studio files for A4 are new and none has been cut yet: make the first sheet plain paper, and check in Studio that the marks and cuts sit on the page as printed." : null;
};

/** Registration mark arm length stored in the .studio3 file for these settings, mm. */
export const studio3MarkLength = (s: Pick<PrintSettings, "registration" | "page" | "card" | "scmBorderless" | "registrationLength">) =>
  activeRegistrationLength(s);
