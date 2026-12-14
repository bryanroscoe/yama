// How sharp a picture prints, which of MPC Autofill's images a card gets first, and how a picture
// below the PDF's resolution is brought up to it (ARCHITECTURE.md, "Print proxies: quality,
// upscaling, holo stamps, profiles and the print log").
//
// Bryan, 7 Dec 2026: "an easy way to know the quality of the image ... good upscalers, including
// AI upscalers ... Ideally we would stick to 1,200 ... the most important one I want is high
// quality. I also want the ability for ones that don't have that sticker on it."
import { YAMA_PICTURES, type ImageOrder, type ImageRef, type PrintCard, type PrintProject, type PrintSettings } from "./types";

/** Scryfall's PNG is 745 px across a 63 mm card: about 300 dpi. */
export const SCRYFALL_DPI = 300;
/** The resolution Yama aims for: MPC Autofill's best images are made at it. */
export const TARGET_DPI = 1200;
/** Pictures under this are upscaled with AI when the project asks for AI; the rest with Lanczos. */
export const AI_BELOW = 600;
/** MPC Autofill's tag for a scan of a printed card blown up to print size: it began near 300 dpi, whatever its file says. */
export const UPSCALED_TAG = "Upscaled Scan";
/**
 * Tags of an image that isn't the card as printed: other art, another name, no text. Ranked by
 * quality or popularity, they come after the rest (server/src/mpc.rs `ODD_TAGS`; keep the two in step).
 */
export const ODD_TAGS = [
  "Altered Art", "Pixel Art", "Pop-Out Art", "Sketch Art", "Custom Art", "AI Art", "AI Remaster", "Artist Art", "Switched Art",
  "Alternate Name", "Nickname", "Textless", "NSFW",
] as const;
/**
 * Words in an image's file name that mean other art, since MPC Autofill's makers tag few of
 * their images ("Treasure (Gundam)", "Arcane Signet (Sketch Dan Scott)"). Matched as whole
 * words, ignoring case (server/src/mpc.rs `ODD_WORDS`; keep the two in step).
 */
export const ODD_WORDS = ["sketch", "sketchified", "gundam", "anime", "manga", "chibi", "cartoon", "pixel", "pixelated", "textless", "altered", "custom", "midjourney", "godzilla", "popout", "pop-out", "fanart"] as const;
const ODD_NAME = new RegExp(`(^|[^a-z])(${ODD_WORDS.map((w) => w.replace("-", "\\-")).join("|")})([^a-z]|$)`, "i");

export const isOdd = (img: { tags?: string[]; name?: string | null }) => !!img.tags?.some((t) => (ODD_TAGS as readonly string[]).includes(t)) || ODD_NAME.test(img.name ?? "");

/** What an upscaled scan ranks as. */
const UPSCALED_SCORE = 600;
/** What a holo stamp costs an image when the project avoids them: one step down (1200 to 800). */
export const STAMP_COST = 400;

export type Tier = "best" | "great" | "good" | "low";

/** Each tier's word and the least dpi in it. MPC Autofill rounds an image's dpi, so 1200 is "best". */
export const TIERS: Record<Tier, { word: string; min: number }> = {
  best: { word: "Best", min: 1150 },
  great: { word: "Great", min: 780 },
  good: { word: "Good", min: 580 },
  low: { word: "Low", min: 0 },
};

export function tierOf(dpi: number | null | undefined): Tier | null {
  if (dpi == null || !Number.isFinite(dpi) || dpi <= 0) return null;
  return dpi >= TIERS.best.min ? "best" : dpi >= TIERS.great.min ? "great" : dpi >= TIERS.good.min ? "good" : "low";
}

/** What Yama knows of a picture's resolution on the card, in dots per inch. */
export function pictureDpi(ref: ImageRef | null | undefined): number | null {
  if (!ref) return null;
  if (ref.src === "scryfall") return SCRYFALL_DPI;
  if (ref.src === "yama") return YAMA_PICTURES[ref.id].dpi;
  if (ref.src === "custom") return TARGET_DPI;
  // A dpi of 0 (or less) is one nobody knows.
  return ref.dpi && ref.dpi > 0 ? ref.dpi : null;
}

export const isUpscaledScan = (ref: { tags?: string[] } | null | undefined) => !!ref?.tags?.includes(UPSCALED_TAG);

export interface Quality {
  dpi: number | null;
  tier: Tier | null;
  /** An upscaled scan: its dpi says more than it holds. */
  upscaledScan: boolean;
  /** "1200 dpi, best", in a few words. */
  words: string;
}

export function qualityOf(ref: ImageRef | null | undefined): Quality {
  const dpi = pictureDpi(ref);
  const upscaledScan = ref?.src === "mpc" && isUpscaledScan(ref);
  const tier = upscaledScan ? tierOf(Math.min(dpi ?? UPSCALED_SCORE, UPSCALED_SCORE)) : tierOf(dpi);
  const words = !ref ? "No picture" : dpi == null || !tier ? "resolution unknown" : upscaledScan ? `${dpi} dpi, an upscaled scan` : `${dpi} dpi, ${TIERS[tier].word.toLowerCase()}`;
  return { dpi, tier, upscaledScan, words };
}

/** The resolution an image ranks by: its dpi up to TARGET_DPI, an upscaled scan as 600. */
export function qualityScore(img: { dpi?: number | null; tags?: string[] }): number {
  const dpi = Math.min(img.dpi ?? 0, TARGET_DPI);
  return isUpscaledScan(img) ? Math.min(dpi, UPSCALED_SCORE) : dpi;
}

/** An MPC Autofill image as it's ranked: the server's answer, and how many Yama accounts picked it. */
export interface RankImage {
  id: string;
  name?: string | null;
  dpi: number | null;
  size: number | null;
  tags?: string[];
  picks?: number;
}

export interface RankOptions {
  /** Prefer images without a holo stamp: one with costs a step of quality. */
  avoidStamp?: boolean;
  /** Whether an image has a stamp, when it has been looked at. */
  stamp?: (id: string) => boolean | undefined;
}

/**
 * MPC Autofill's images for a card, the one to use first. "quality": the card as printed before
 * other art (ODD_TAGS, ODD_WORDS), then the sharpest (dpi up to 1200, an upscaled scan as 600, a
 * holo stamp a step down when avoided; ties to the stamp-free one, then MPC Autofill's order,
 * which follows its curated ranking of makers: a bigger file is more often busier art than
 * sharper). "popular": the most picked on Yama, then as "quality". "mpc": MPC Autofill's own
 * order, images with a stamp after the rest when avoided.
 */
export function rankImages<T extends RankImage>(list: readonly T[], order: ImageOrder, opts: RankOptions = {}): T[] {
  const stamped = (img: T) => !!opts.avoidStamp && opts.stamp?.(img.id) === true;
  const rows = list.map((img, i) => ({ img, i, odd: isOdd(img), stamp: stamped(img), score: qualityScore(img) - (stamped(img) ? STAMP_COST : 0) }));
  const byQuality = (a: (typeof rows)[number], b: (typeof rows)[number]) => b.score - a.score || Number(a.stamp) - Number(b.stamp) || a.i - b.i;
  const sorters: Record<ImageOrder, (a: (typeof rows)[number], b: (typeof rows)[number]) => number> = {
    quality: (a, b) => Number(a.odd) - Number(b.odd) || byQuality(a, b),
    popular: (a, b) => Number(a.stamp) - Number(b.stamp) || (b.img.picks ?? 0) - (a.img.picks ?? 0) || Number(a.odd) - Number(b.odd) || byQuality(a, b),
    mpc: (a, b) => Number(a.stamp) - Number(b.stamp) || a.i - b.i,
  };
  return rows.sort(sorters[order]).map((r) => r.img);
}

export type Upscale = "none" | "bicubic" | "lanczos" | "ai";

/** How a picture printing at `dpi` is brought to the PDF's resolution. */
export function upscaleFor(dpi: number, s: Pick<PrintSettings, "dpi" | "upscale">): Upscale {
  if (!(dpi > 0) || dpi >= s.dpi * 0.97 || s.upscale === "off") return "none";
  if (s.upscale === "ai") return dpi < AI_BELOW ? "ai" : "lanczos";
  return s.upscale;
}

/** The upscalers by the names the layout gives them (LayoutPanel.tsx): AI is Real-ESRGAN, Standard is Lanczos, Fast is the browser's bicubic. */
export const UPSCALE_WORDS: Record<Upscale, string> = { none: "as it is", bicubic: "Fast", lanczos: "Standard", ai: "AI" };

/** One face's picture in the project, for the quality summary. */
export interface FacePicture {
  card: PrintCard;
  face: "front" | "back";
  ref: ImageRef;
  quality: Quality;
}

/** Every face picture the project prints, each card line's once (the common back once). */
export function facePictures(p: PrintProject): FacePicture[] {
  const out: FacePicture[] = [];
  for (const c of p.cards) {
    if (c.front) out.push({ card: c, face: "front", ref: c.front, quality: qualityOf(c.front) });
    if (c.back) out.push({ card: c, face: "back", ref: c.back, quality: qualityOf(c.back) });
  }
  return out;
}

export interface QualitySummary {
  /** Face pictures in each tier. */
  tiers: Record<Tier, number>;
  /** Pictures whose resolution Yama doesn't know (an MPC Autofill image without dpi, an older upload). */
  unknown: number;
  /** Faces with no picture yet. */
  missing: number;
  /** MPC Autofill images known to have a holo stamp. */
  stamps: number;
  /** Upscaled scans. */
  upscaled: number;
  /** The card lines whose front prints below `below` dpi, worst first. */
  lowest: { name: string; dpi: number }[];
}

export function qualitySummary(p: PrintProject, below = AI_BELOW): QualitySummary {
  const tiers: Record<Tier, number> = { best: 0, great: 0, good: 0, low: 0 };
  let unknown = 0;
  let missing = 0;
  let stamps = 0;
  let upscaled = 0;
  const lowest: { name: string; dpi: number }[] = [];
  for (const c of p.cards) {
    if (!c.front) missing++;
    if (c.backName && !c.back) missing++;
  }
  for (const f of facePictures(p)) {
    if (f.quality.tier) tiers[f.quality.tier]++;
    else unknown++;
    if (f.ref.src === "mpc" && f.ref.stamp) stamps++;
    if (f.quality.upscaledScan) upscaled++;
    const dpi = f.quality.upscaledScan ? Math.min(f.quality.dpi ?? UPSCALED_SCORE, UPSCALED_SCORE) : f.quality.dpi;
    if (f.face === "front" && dpi != null && dpi < below) lowest.push({ name: f.card.name, dpi });
  }
  lowest.sort((a, b) => a.dpi - b.dpi || a.name.localeCompare(b.name));
  return { tiers, unknown, missing, stamps, upscaled, lowest };
}

/** A picture's resolution on a card from its pixel size and the bleed it was made with (an upload). */
export function dpiFromPixels(w: number, h: number, cardW: number, cardH: number, bleedPx: number): number {
  const across = ((w - 2 * bleedPx) / cardW) * 25.4;
  const down = ((h - 2 * bleedPx) / cardH) * 25.4;
  return Math.round(Math.min(across, down));
}
