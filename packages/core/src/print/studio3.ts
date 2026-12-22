// Which project settings can be cut from a Silhouette Studio file; shared/studio3Writer.ts writes it.
import { pageSize } from "./layout";
import { STUDIO_SQUARE_CORNER } from "./shared/studio3Writer";
import { activeRegistrationLength, cutRadius, scmFor } from "./silhouette";
import type { PrintSettings } from "./types";

export * from "./shared/studio3Writer";

const LETTER = { w: 215.9, h: 279.4 };

export const studio3CornerRadius = (
  s: Pick<PrintSettings, "registration" | "card" | "cardW" | "cardH" | "roundCorners"> & { cornerRadius?: number | null },
) => cutRadius(s) || STUDIO_SQUARE_CORNER;

/** Why these settings can't produce a ready-to-open .studio3 file, or null when they can. */
export function studio3Problem(
  s: Pick<PrintSettings, "page" | "pageW" | "pageH" | "landscape" | "card" | "registration" | "scmMarks" | "scmBorderless" | "registrationInset">,
): string | null {
  if (s.registration === "none") return "Turn on Silhouette registration marks to download a Studio file.";
  const { w, h } = pageSize(s);
  const letter =
    (Math.abs(w - LETTER.w) < 0.05 && Math.abs(h - LETTER.h) < 0.05) ||
    (Math.abs(w - LETTER.h) < 0.05 && Math.abs(h - LETTER.w) < 0.05);
  if (!letter) return "The Studio file is made for US Letter paper only (use DXF for other paper sizes).";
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

/** Registration mark arm length stored in the .studio3 file for these settings, mm. */
export const studio3MarkLength = (s: Pick<PrintSettings, "registration" | "page" | "card" | "scmBorderless" | "registrationLength">) =>
  activeRegistrationLength(s);
