// Print projects: proxy sheets printed at home (ARCHITECTURE.md, "Printing proxies at home").
//
// A project is a list of cards, the image chosen for each face, a common card back and how the
// sheets are laid out. Images are never stored by Yama: an MPC Autofill image is named by its
// Google Drive file id and loads from MPC Autofill's image service at print time, a Scryfall one
// by its printing's id, and a person's own upload stays in their browser (keyed by its SHA-256).
// The server keeps the project (server/src/print.rs); the browser builds the PDF.

/** Where one face's picture comes from. */
export type ImageRef =
  /** A community-made image MPC Autofill indexes (most are cards rebuilt from clean frames and art), by its Google Drive file id. */
  | {
      src: "mpc";
      id: string;
      name?: string;
      source?: string;
      dpi?: number | null;
      /** Bytes of the full image, when MPC Autofill knows: a larger file at the same dpi usually has more detail. */
      size?: number | null;
      /** MPC Autofill's tags for it ("Upscaled Scan", "Extended-Art", "AI Art", ...). */
      tags?: string[];
      /** Whether it has a holo stamp, once looked at (stamp.ts); missing until then. */
      stamp?: boolean;
      /** Chosen by hand in the picker: Yama's own passes (holo stamps) leave it alone. */
      picked?: boolean;
      /** Picked by Yama (its ranking): only these may be swapped by the holo stamp pass. */
      auto?: boolean;
    }
  /** A Scryfall printing's own picture, by the printing's id; `face` picks a double-faced card's side. */
  | { src: "scryfall"; id: string; face?: "front" | "back"; set?: string; number?: string; picked?: boolean }
  /** An image the person uploaded, kept in their browser only, by the SHA-256 of its bytes. `dpi`: its resolution on the card, measured when it was added. */
  | { src: "upload"; key: string; name?: string; dpi?: number | null }
  /** A picture Yama serves itself (YAMA_PICTURES): built-in 1200 dpi card backs (scanned, Proxy: The Gathering, and bleed-tolerant backs). */
  | { src: "yama"; id: YamaPictureId; picked?: boolean }
  /** A custom card designed in Yama's card maker: rendered at print DPI from the owner's saved spec. */
  | { src: "custom"; id: string; rev?: number; name?: string };

/**
 * Magic's own card back, as Scryfall serves it (backs.scryfall.io, 745 × 1040, about 300 dpi):
 * a Scryfall picture by this id is the back, not a printing. MPC Autofill indexes no official
 * back (MakePlayingCards refuses them), and Bryan asked for one (8 Dec 2026: "an official Magic:
 * The Gathering back"). Yama stores none of it; it loads from Scryfall when shown or printed.
 */
export const MAGIC_BACK_ID = "0aeebaf5-8c7d-4636-9e82-8c27447861f7";
export const MAGIC_BACK: ImageRef = { src: "scryfall", id: MAGIC_BACK_ID, face: "front", picked: true };
/** Whether a picture is Magic's own card back (MAGIC_BACK). */
export const isMagicBack = (ref: ImageRef | null | undefined) => ref?.src === "scryfall" && ref.id === MAGIC_BACK_ID;

export interface YamaPictureSpec {
  readonly dpi: number;
  /** Real artwork bleed around the 63 × 88 mm card in the print asset, mm (0 for exact-trim scans or tiled patterns). */
  readonly bleedMm: number;
  /** Seamless square tile period (mm) when tiled continuously across the sheet in sheet coordinates. */
  readonly tileMm?: number;
  /** Wrapped toroidal apron on each edge of a tiled print asset (mm) so adjacent PDF tiles never show hairlines. */
  readonly tilePadMm?: number;
  /** Designed to look clean even when back alignment is off by 2–3+ mm (no outer frame, real bleed or seamless sheet tiling). */
  readonly bleedTolerant: boolean;
}

/** Toroidal apron on Yama's 1200 dpi seamless tiles (4 px around a 1200 × 1200 core = 25.4 mm). */
const TILE_25_4_PAD_MM = (25.4 * 4) / 1200;

/**
 * Pictures Yama serves from its own build at `dpi`:
 * - `magic-back`: Bryan's 2400 dpi scan of a real Magic back (10 Dec 2026), FFT-descreened and
 *   color-graded to Scryfall's real-card palette with a pure black outer border (16 Dec 2026),
 *   shipped at 1200 dpi (0 mm bleed).
 * - `proxy-back`: "Proxy: The Gathering" / "PROXYMASTER" back built directly from that 1200 dpi
 *   scan (16 Dec 2026), keeping the real card's colors, border, oval, pips and "The Gathering"
 *   while replacing "MAGIC" with fractured 1993-style "PROXY" and "DECKMASTER" with "PROXYMASTER".
 * - `proxy-back-bleed`, `magic-back-bleed`, `mana-compass-bleed`: borderless 1200 dpi backs with
 *   6 mm of real, edge-matched bleed (`75 × 100 mm`) and generous safe center margins so ±2–3+ mm
 *   duplex shifts never clip borders or create seams between neighboring cards.
 * - `arcane-filigree-tile`, `celestial-weave-tile`, `dark-leather-tile`: 1200 dpi mathematically
 *   toroidal seamless patterns (`25.4 mm` repeat) tiled continuously in sheet coordinates across
 *   the back page inside each slot's printed area — zero border and zero interior seam across
 *   touching same-back slots, pairing with Outer back bleed (up to 5 mm) on exposed outer edges.
 */
export const YAMA_PICTURES = {
  "magic-back": { dpi: 1200, bleedMm: 0, bleedTolerant: false },
  "proxy-back": { dpi: 1200, bleedMm: 0, bleedTolerant: false },
  "proxy-back-bleed": { dpi: 1200, bleedMm: 6, bleedTolerant: true },
  "magic-back-bleed": { dpi: 1200, bleedMm: 6, bleedTolerant: true },
  "mana-compass-bleed": { dpi: 1200, bleedMm: 6, bleedTolerant: true },
  "arcane-filigree-tile": { dpi: 1200, bleedMm: 0, tileMm: 25.4, tilePadMm: TILE_25_4_PAD_MM, bleedTolerant: true },
  "celestial-weave-tile": { dpi: 1200, bleedMm: 0, tileMm: 25.4, tilePadMm: TILE_25_4_PAD_MM, bleedTolerant: true },
  "dark-leather-tile": { dpi: 1200, bleedMm: 0, tileMm: 25.4, tilePadMm: TILE_25_4_PAD_MM, bleedTolerant: true },
} as const satisfies Record<string, YamaPictureSpec>;
export type YamaPictureId = keyof typeof YAMA_PICTURES;
export const YAMA_PICTURE_IDS = Object.keys(YAMA_PICTURES) as YamaPictureId[];
export const isYamaPictureId = (id: unknown): id is YamaPictureId => typeof id === "string" && Object.hasOwn(YAMA_PICTURES, id);
export const yamaPicture = (id: YamaPictureId): YamaRef => ({ src: "yama", id, picked: true });
export const isYamaPicture = (ref: ImageRef | null | undefined, id: YamaPictureId) => ref?.src === "yama" && ref.id === id;
export const SCANNED_MAGIC_BACK: ImageRef = yamaPicture("magic-back");
export const isScannedMagicBack = (ref: ImageRef | null | undefined) => isYamaPicture(ref, "magic-back");
export const PROXY_MAGIC_BACK: ImageRef = yamaPicture("proxy-back");
export const isProxyMagicBack = (ref: ImageRef | null | undefined) => isYamaPicture(ref, "proxy-back");

/**
 * The picture a `cardBack` setting names: Magic's own (Scryfall's, or Yama's scan), any other
 * built-in Yama back (YAMA_PICTURES), or an MPC Autofill back (its details from `known`, MPC
 * Autofill's list of backs, when it's there). Null for none.
 */
export function backFromSetting(v: string | null | undefined, known: { id: string; name?: string; source?: string; dpi?: number | null }[] = []): ImageRef | null {
  if (v === "magic") return MAGIC_BACK;
  if (v === "magic-scan") return SCANNED_MAGIC_BACK;
  if (isYamaPictureId(v)) return yamaPicture(v);
  if (!v || !/^[A-Za-z0-9_-]{20,80}$/.test(v)) return null;
  const k = known.find((b) => b.id === v);
  return { src: "mpc", id: v, ...(k ? { name: k.name, source: k.source, dpi: k.dpi ?? null } : {}) };
}

/** A card back as a `cardBack` setting: Yama's/Scryfall's built-in backs or an MPC Autofill back; null for others (an upload stays in one browser). */
export const settingForBack = (ref: ImageRef | null | undefined): string | null =>
  isMagicBack(ref) ? "magic" : isScannedMagicBack(ref) ? "magic-scan" : ref?.src === "yama" ? ref.id : ref?.src === "mpc" ? ref.id : null;

export type MpcRef = Extract<ImageRef, { src: "mpc" }>;
export type ScryfallRef = Extract<ImageRef, { src: "scryfall" }>;
export type UploadRef = Extract<ImageRef, { src: "upload" }>;
export type YamaRef = Extract<ImageRef, { src: "yama" }>;
export type CustomRef = Extract<ImageRef, { src: "custom" }>;

/** Optional part of a double-faced card to reprint in `"both"` (Sleeve + two-sided) or `"beside"` (Split faces) mode. */
export const REPRINT_PARTS = ["front", "back", "two_sided"] as const;
export type ReprintPart = (typeof REPRINT_PARTS)[number];

/** One card line of a project: a card, how many copies, and the image for each face. */
export interface PrintCard {
  /** The line's own id (made by the client), so edits and the picker find it. */
  id: string;
  /** The card's name; a double-faced card's front face, or the whole name ("A // B"). */
  name: string;
  /** Copies printed, 1 to MAX_COPIES. */
  count: number;
  oracleId?: string | null;
  /** The front's picture; null until one is chosen. */
  front: ImageRef | null;
  /** A double-faced card's back face, by name: its picture is looked up like a front's. */
  backName?: string | null;
  /** This card's own back (a double-faced card's back face, or a custom back); none: the project's back. */
  back?: ImageRef | null;
  /** A token: MPC Autofill files tokens apart from cards. */
  token?: boolean;
  /** Named after an uploaded file: a shared project shows it as a custom card, since a file name can say anything. */
  nameFromFile?: boolean;
  /** This card's bleed, when it isn't the project's (mm; 0 for none). */
  bleed?: number | null;
  /** For sorting and filtering: type line, mana value, colors (WUBRG letters). */
  type?: string;
  mv?: number;
  colors?: string;
  /**
   * Exact slots marked to reprint on this line, persisted privately on the owner's project:
   * `"<copy>"` for single-faced cards (`0..MAX_COPIES-1`), or `"<copy>:front"`, `"<copy>:back"`,
   * `"<copy>:two_sided"` for double-faced cards. Omitted when empty.
   */
  reprints?: string[];
  /**
   * Runtime-only hint set by `buildReprint` for partial `"beside"` (split) double-faced reprints
   * so `paginate` places only the requested face while keeping `backName`, `front` and `back`
   * intact for dedicated-sheet placement and one-time opposite-face back pairing. Never persisted.
   */
  besideFace?: "front" | "back";
}

export const PAGE_SIZES = {
  letter: { label: "Letter (8.5 × 11 in)", w: 215.9, h: 279.4 },
  legal: { label: "Legal (8.5 × 14 in)", w: 215.9, h: 355.6 },
  tabloid: { label: "Tabloid (11 × 17 in)", w: 279.4, h: 431.8 },
  superb: { label: "Super B (13 × 19 in)", w: 330.2, h: 482.6 },
  a4: { label: "A4 (210 × 297 mm)", w: 210, h: 297 },
  a3: { label: "A3 (297 × 420 mm)", w: 297, h: 420 },
  archb: { label: "Arch B (12 × 18 in)", w: 304.8, h: 457.2 },
} as const;
export type PageSize = keyof typeof PAGE_SIZES | "custom";

export const CARD_SIZES = {
  standard: { label: "Magic (63 × 88 mm)", w: 63, h: 88 },
  poker: { label: "Poker (2.5 × 3.5 in)", w: 63.5, h: 88.9 },
  japanese: { label: "Japanese (59 × 86 mm)", w: 59, h: 86 },
} as const;
export type CardSize = keyof typeof CARD_SIZES | "custom";

/** Resolutions a PDF can be built at, dots per inch of the card. MPC Autofill serves each. */
export const DPIS = [300, 600, 800, 1200] as const;
export type Dpi = (typeof DPIS)[number];

/**
 * How a picture below the PDF's resolution is brought up to it: not at all (the printer scales
 * it), bicubic (the browser's own smoothing), Lanczos (sharper), or AI (Real-ESRGAN, in the
 * browser, for pictures under AI_BELOW dpi; Lanczos for the rest).
 */
export const UPSCALERS = ["off", "bicubic", "lanczos", "ai"] as const;
export type Upscaler = (typeof UPSCALERS)[number];

/** How MPC Autofill's images for a card are ranked: sharpest first, most picked on Yama, or MPC Autofill's own order. */
export const IMAGE_ORDERS = ["quality", "popular", "mpc"] as const;
export type ImageOrder = (typeof IMAGE_ORDERS)[number];

/** How missing bleed is made: the edge pixels stretched outward, mirrored, or plain black. */
export const BLEED_FILLS = ["edge", "mirror", "black"] as const;
export type BleedFill = (typeof BLEED_FILLS)[number];

export const SORTS = ["added", "name", "type", "color", "mv"] as const;
export type Sort = (typeof SORTS)[number];

/** The cutting mat Silhouette Studio is set to: standard sticky 12 × 12 in or the Cameo 5 Electrostatic Mat (12 × 12 in). */
export const CUT_MATS = ["sticky", "electrostatic"] as const;
export type CutMat = (typeof CUT_MATS)[number];

export interface PrintSettings {
  page: PageSize;
  /** The page's size in mm, portrait; used as is for "custom". */
  pageW: number;
  pageH: number;
  landscape: boolean;
  card: CardSize;
  cardW: number;
  cardH: number;
  /** Columns and rows of cards; null fits as many as the page holds. */
  columns: number | null;
  rows: number | null;
  /** Space between cards' bleed edges, mm. */
  gapX: number;
  gapY: number;
  /** Moves the whole grid, mm (right and down). */
  offsetX: number;
  offsetY: number;
  /** Moves the backs on their own, mm, to match a printer's duplex drift. */
  backOffsetX: number;
  backOffsetY: number;
  /** Bleed printed around each card, mm. */
  bleed: number;
  bleedFill: BleedFill;
  /** Cut guides on each card: none, short marks at its corners, or lines along its edges across the page. */
  guides: "none" | "corners" | "lines";
  /** Ticks in the page margin in line with every cut. */
  marginMarks: boolean;
  guideStyle: "solid" | "dashed";
  /** #rrggbb */
  guideColor: string;
  /** Points. */
  guideWidth: number;
  /** Corner marks' length, mm. */
  guideLength: number;
  /** Guides on the back pages too. */
  guidesOnBacks: boolean;
  /** Cut-line ticks in the white margin outside the black border on back pages only, independent of front guides. */
  backMarginGuides: boolean;
  /**
   * Registration marks for a cutting machine: Silhouette Card Maker's (its layout, so its
   * ready-made Silhouette Studio templates cut the sheet; silhouette.ts), or Silhouette's type 1
   * marks for a layout of your own (cut with the SVG template).
   */
  registration: "none" | "silhouette" | "scm";
  /** Silhouette Card Maker's marks: 3 corners (most Silhouette machines) or 4 (the Cameo 5 Alpha's own). */
  scmMarks: 3 | 4;
  /** Its borderless layouts, for a printer that prints to the paper's edge (marks 3.5 mm in). */
  scmBorderless: boolean;
  /**
   * Leave the fronts white near Silhouette Card Maker's marks past half a millimetre outside each
   * card's rounded cut (silhouette.ts, SCM_CLEAR_ZONE), so the machine can't take a card's black
   * border for a mark.
   */
  scmClearCorners: boolean;
  /** The marks' distance from the page edge, mm. */
  registrationInset: number;
  /** The marks' arm length for a layout of your own, mm (5 to 20; Silhouette Studio defaults to 8.89 mm / 0.35 in). */
  registrationLength: number;
  /** Which 12 × 12 in mat the .studio3 cutting file is set up for: standard sticky or the Cameo 5 Electrostatic Mat. */
  cutMat: CutMat;
  /**
   * How far the cutter landed off the print on a Cut Test Sheet, mm (plus is right or down, ±3 mm).
   * Cut files (.studio3, .dxf, .svg) shift the cut lines back by (−cutShiftX, −cutShiftY).
   */
  cutShiftX: number;
  cutShiftY: number;
  /**
   * How the sheet is turned over for the backs: by a duplex printer on its long or short edge, or
   * by hand ("hand": fronts printed, the sheet turned over and fed other end first, as Bryan does
   * on a rear-fed printer, 8 Dec 2026). By hand, the backs land as a short-edge turn of a sheet fed
   * portrait would put them, and the PDF's pages are portrait, as the paper goes in.
   */
  flip: "long" | "short" | "hand";
  /** Turns the backs, degrees clockwise as you look at them, to match a printer that feeds the second side a little askew. */
  backRotate: number;
  /**
   * Print the calibration sheet's backs with Turn the backs, Backs right and Backs down, to check
   * them: a working fix reads 0 everywhere. Off prints them raw, as if each were 0, to measure the
   * printer from scratch; the reading is then the whole fix (calibration.ts, calibrationBase).
   */
  calibrationCorrected: boolean;
  /**
   * Extra bleed on the backs' outside edges, mm: the outer cards' backs reach this much further
   * past their cut (Silhouette Card Maker's `--extend_bleed_backs`). The cut follows the fronts,
   * so a back that shifts when the sheet goes through again shows white at the sheet's edge
   * without it; between cards the next card's back covers it.
   */
  backOuterBleed: number;
  /**
   * Silhouette Studio's cut settings to use for this paper (its Send panel), noted to come back
   * to: the material's name ("" when none), blade depth, force, speed and passes (null when not
   * noted). Yama only shows them; Studio keeps its own. Each cut tried, and whether it went
   * through, goes in the print log (log.rs, `cuts`).
   */
  cutMaterial: string;
  cutDepth: number | null;
  cutForce: number | null;
  cutSpeed: number | null;
  cutPasses: number | null;
  /**
   * How double-faced cards print:
   * - `"both"` (default): two cards per copy — one normal-backed front copy to keep sleeved in the
   *   deck plus one true two-sided copy (front + back face) to keep outside the deck in a clear sleeve.
   * - `"behind"`: one two-sided card (back face behind its front).
   * - `"beside"`: two separate regular-backed cards (front face and back face side by side).
   */
  dfcBacks: "beside" | "behind" | "both";
  /**
   * Put double-faced cards on their own fresh sheet(s) at the end (default `true`; in `"both"` mode,
   * the normal-backed deck-front copies stay with the regular sheets while the true two-sided
   * clear-sleeve copies move to their own sheets).
   */
  dfcOwnSheet: boolean;
  dpi: Dpi;
  /** How pictures below `dpi` are brought up to it. */
  upscale: Upscaler;
  /** The source tried first for a card without a picture. */
  prefer: "mpc" | "scryfall";
  /** Which of MPC Autofill's images a card gets first, and the picker's order. */
  imageOrder: ImageOrder;
  /** Prefer images without a holo stamp (looked at in the browser; stamp.ts). */
  avoidStamp: boolean;
  /** Paint out the holo stamp of any picture that still has one, when the PDF is made. */
  coverStamp: boolean;
  /** Colour, for a printer that prints darker or duller than the screen: each 0 (or gamma 1) leaves the pictures as they are. Percent. */
  brightness: number;
  contrast: number;
  saturation: number;
  /** Above 1 lightens the shadows and mid tones. */
  gamma: number;
  /** How a picture Yama redraws is saved: JPEG at 100 ("best") or 92 ("smaller", a much smaller file). */
  pictureQuality: "best" | "smaller";
  /** The print profile last used on it, if its settings are still that profile's (the print log names it). */
  profileId: string | null;
  sort: Sort;
  /** Slots left empty on every page (0-based, row by row). */
  skip: number[];
  /** Rounded corners on the cut template, as a real card has. */
  roundCorners: boolean;
  /** Explicit rounded-corner cut radius override in mm (preserved when converting an SCM layout to custom Silhouette), or null for custom Silhouette's default radius. */
  cornerRadius: number | null;
  /** The project's name and "sheet 2 of 5, fronts" small in the bottom margin. */
  pageLabels: boolean;
  /** How to turn the sheet over for its backs, printed in the front's margin whenever backs follow. */
  feedNotes: boolean;
  /**
   * The card back new projects start with (kept in the default profile): "magic" for Scryfall's
   * official back (MAGIC_BACK), "magic-scan" for Yama's 1200 dpi scanned back (SCANNED_MAGIC_BACK),
   * any built-in Yama picture id in YAMA_PICTURES (such as "proxy-back" or the bleed-tolerant backs),
   * an MPC Autofill back by its Drive id, or null for MPC Autofill's first. Bryan, 8 Dec 2026:
   * "Need to be able to set the default back easily".
   */
  cardBack: string | null;
}

/** Back settings as a calibration sheet reads them: Turn the backs, Backs right and Backs down. */
export interface BackFit {
  backRotate: number;
  backOffsetX: number;
  backOffsetY: number;
}

/**
 * One calibration sheet as read, kept in its print profile's calibration log (calibration belongs
 * to the printer, not a project). After Card Maker's log (14 Dec 2026): hand feeding lands each
 * sheet a little differently, so the settings to use are the average of several sheets, not the last.
 */
export interface CalibrationRecord {
  /** The record's own id (made by the client, or from an assistant's op_id), so a retry adds it once. */
  id?: string;
  /** The day it was read, YYYY-MM-DD. */
  date: string;
  /** What its back was printed with (all 0 on a raw sheet), and whether the corrections were on. */
  printedWith: BackFit & { corrected: boolean };
  /** Its scale readings, mm (plus is R or D), by "<card>-<edge>" as Yama's sheet numbers them. */
  readings: Record<string, number>;
  /** The back settings this sheet says are right, unrounded. */
  says: BackFit;
  /** How far its readings miss one whole-page move (root mean square, mm). */
  spread: number;
  /** Left out of the average (a misfed or misread sheet). */
  skip?: boolean;
  /** Paper or card stock this sheet was printed on (plain paper and heavy card stock feed differently). */
  paper?: string;
  note?: string;
}

/** Sheets one profile's log keeps: the newest. */
export const MAX_CALIBRATION_LOG = 100;
export const MAX_CALIBRATION_NOTE = 500;
export const MAX_CALIBRATION_PAPER = 120;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const fitOf = (v: unknown): BackFit | null => {
  const o = v as Partial<BackFit> | null;
  return o && typeof o === "object" && finite(o.backRotate) && finite(o.backOffsetX) && finite(o.backOffsetY)
    ? { backRotate: o.backRotate, backOffsetX: o.backOffsetX, backOffsetY: o.backOffsetY }
    : null;
};

/**
 * Whether the server keeps a sheet (print/profiles.rs `clean_calibration_record`): readings and
 * offsets within ±100 mm, turns within ±10°, a fit from 0 to 100 mm. Past those it was misread.
 */
export function calibrationRecordFits(r: CalibrationRecord): boolean {
  const fit = (f: BackFit) => Math.abs(f.backRotate) <= 10 && Math.abs(f.backOffsetX) <= 100 && Math.abs(f.backOffsetY) <= 100;
  return fit(r.says) && fit(r.printedWith) && r.spread >= 0 && r.spread <= 100 && Object.values(r.readings).every((v) => Math.abs(v) <= 100);
}

/** A calibration log as stored: broken records dropped, the newest MAX_CALIBRATION_LOG kept. */
export function cleanCalibrationLog(v: unknown): CalibrationRecord[] {
  if (!Array.isArray(v)) return [];
  return v.slice(-MAX_CALIBRATION_LOG).flatMap((raw): CalibrationRecord[] => {
    const o = (raw && typeof raw === "object" ? raw : null) as Partial<CalibrationRecord> | null;
    const printed = fitOf(o?.printedWith);
    const says = fitOf(o?.says);
    if (!o || typeof o.date !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(o.date) || !printed || !says || !finite(o.spread)) return [];
    const readings = Object.fromEntries(
      Object.entries(o.readings && typeof o.readings === "object" ? o.readings : {}).filter(([k, r]) => /^\d+-(top|bottom|left|right)$/.test(k) && finite(r)),
    );
    return [
      {
        ...(typeof o.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(o.id) ? { id: o.id } : {}),
        date: o.date.slice(0, 10),
        printedWith: { ...printed, corrected: o.printedWith?.corrected !== false },
        readings,
        says,
        spread: o.spread,
        ...(o.skip === true ? { skip: true } : {}),
        ...(typeof o.paper === "string" && o.paper.trim() ? { paper: o.paper.trim().slice(0, MAX_CALIBRATION_PAPER) } : {}),
        ...(typeof o.note === "string" && o.note.trim() ? { note: o.note.trim().slice(0, MAX_CALIBRATION_NOTE) } : {}),
      },
    ];
  });
}

export interface PrintProject {
  v: 1;
  name: string;
  cards: PrintCard[];
  /** The common card back; null prints no backs. */
  back: ImageRef | null;
  settings: PrintSettings;
}

export const MAX_CARDS = 1000;
export const MAX_COPIES = 100;
export const MAX_NAME = 150;
export const MAX_TITLE = 200;

export const DEFAULT_SETTINGS: PrintSettings = {
  page: "letter",
  pageW: PAGE_SIZES.letter.w,
  pageH: PAGE_SIZES.letter.h,
  landscape: false,
  card: "standard",
  cardW: CARD_SIZES.standard.w,
  cardH: CARD_SIZES.standard.h,
  columns: null,
  rows: null,
  gapX: 0,
  gapY: 0,
  offsetX: 0,
  offsetY: 0,
  backOffsetX: 0,
  backOffsetY: 0,
  bleed: 1,
  bleedFill: "edge",
  guides: "corners",
  marginMarks: true,
  guideStyle: "solid",
  guideColor: "#808080",
  guideWidth: 0.5,
  guideLength: 4,
  guidesOnBacks: false,
  backMarginGuides: false,
  registration: "none",
  scmMarks: 3,
  scmBorderless: false,
  scmClearCorners: true,
  registrationInset: 10,
  registrationLength: 8.89,
  cutMat: "sticky",
  cutShiftX: 0,
  cutShiftY: 0,
  flip: "long",
  backRotate: 0,
  calibrationCorrected: true,
  backOuterBleed: 2,
  cutMaterial: "",
  cutDepth: null,
  cutForce: null,
  cutSpeed: null,
  cutPasses: null,
  dfcBacks: "both",
  dfcOwnSheet: true,
  dpi: 1200,
  upscale: "ai",
  prefer: "mpc",
  imageOrder: "quality",
  avoidStamp: true,
  coverStamp: false,
  brightness: 0,
  contrast: 0,
  saturation: 0,
  gamma: 1,
  pictureQuality: "best",
  profileId: null,
  sort: "added",
  skip: [],
  roundCorners: true,
  cornerRadius: null,
  pageLabels: true,
  feedNotes: true,
  cardBack: null,
};

export function newProject(name = "Untitled proxies"): PrintProject {
  return { v: 1, name, cards: [], back: null, settings: { ...DEFAULT_SETTINGS } };
}

/** A Google Drive file id, as MPC Autofill names an image. */
export const isDriveId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{20,80}$/.test(id);
/** A Scryfall id (a UUID). */
export const isScryfallId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
/** The key of an upload: the SHA-256 of its bytes in hex. */
export const isUploadKey = (k: unknown): k is string => typeof k === "string" && /^[0-9a-f]{64}$/.test(k);

const num = (v: unknown, lo: number, hi: number, dflt: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt);
/** A whole number in range, or null when it isn't one (a setting nobody has noted). */
const optNum = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.round(Math.min(hi, Math.max(lo, v))) : null);
const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);
const oneOf = <T extends string | number>(v: unknown, all: readonly T[], dflt: T): T => (all.includes(v as T) ? (v as T) : dflt);

/** MPC Autofill's tags on an image: at most 12 short words. */
export function cleanTags(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((t): t is string => typeof t === "string").map((t) => t.trim().slice(0, 40)).filter(Boolean))].slice(0, 12);
}

/** An image reference as stored, or null when it isn't one. */
export function cleanImage(v: unknown): ImageRef | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.src === "mpc" && isDriveId(o.id)) {
    const dpi = typeof o.dpi === "number" && Number.isFinite(o.dpi) ? Math.round(o.dpi) : null;
    const out: MpcRef = { src: "mpc", id: o.id, name: str(o.name, 300), source: str(o.source, 200), dpi };
    if (typeof o.size === "number" && Number.isFinite(o.size) && o.size >= 0) out.size = Math.round(o.size);
    const tags = cleanTags(o.tags);
    if (tags.length) out.tags = tags;
    if (typeof o.stamp === "boolean") out.stamp = o.stamp;
    if (o.picked === true) out.picked = true;
    if (o.auto === true && !out.picked) out.auto = true;
    return out;
  }
  if (o.src === "scryfall" && isScryfallId(o.id)) {
    const out: ScryfallRef = { src: "scryfall", id: o.id, face: o.face === "back" ? "back" : "front", set: str(o.set, 10), number: str(o.number, 20) };
    if (o.picked === true) out.picked = true;
    return out;
  }
  if (o.src === "upload" && isUploadKey(o.key)) {
    const out: UploadRef = { src: "upload", key: o.key, name: str(o.name, 300) };
    if (typeof o.dpi === "number" && Number.isFinite(o.dpi) && o.dpi > 0 && o.dpi <= 10_000) out.dpi = Math.round(o.dpi);
    return out;
  }
  if (o.src === "yama" && isYamaPictureId(o.id)) {
    const out: YamaRef = { src: "yama", id: o.id };
    if (o.picked === true) out.picked = true;
    return out;
  }
  if (o.src === "custom" && typeof o.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(o.id)) {
    const out: CustomRef = { src: "custom", id: o.id };
    if (typeof o.rev === "number" && Number.isInteger(o.rev) && o.rev >= 0 && o.rev <= 1_000_000_000) out.rev = o.rev;
    const name = str(o.name, MAX_NAME);
    if (name) out.name = name;
    return out;
  }
  return null;
}

/** Settings as stored, each field in range and every missing one at its default. */
export function cleanSettings(v: unknown): PrintSettings {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const d = DEFAULT_SETTINGS;
  const page = oneOf(o.page, [...(Object.keys(PAGE_SIZES) as (keyof typeof PAGE_SIZES)[]), "custom"], d.page);
  const card = oneOf(o.card, [...(Object.keys(CARD_SIZES) as (keyof typeof CARD_SIZES)[]), "custom"], d.card);
  const preset = page === "custom" ? null : PAGE_SIZES[page];
  const cardPreset = card === "custom" ? null : CARD_SIZES[card];
  const grid = (x: unknown) => (typeof x === "number" && Number.isInteger(x) && x >= 1 && x <= 20 ? x : null);
  const color = typeof o.guideColor === "string" && /^#[0-9a-fA-F]{6}$/.test(o.guideColor) ? o.guideColor.toLowerCase() : d.guideColor;
  const registration = oneOf(o.registration, ["none", "silhouette", "scm"] as const, d.registration);
  const dfcBacks = oneOf(o.dfcBacks, ["beside", "behind", "both"] as const, d.dfcBacks);
  // Existing saved projects and profiles that explicitly saved "behind" or "beside" before
  // `dfcOwnSheet` existed keep `dfcOwnSheet: false` unless they explicitly opted in; new/empty
  // settings and `"both"` default `dfcOwnSheet` to `d.dfcOwnSheet` (`true`).
  const dfcOwnSheet = typeof o.dfcOwnSheet === "boolean" ? o.dfcOwnSheet : dfcBacks === "both" ? d.dfcOwnSheet : false;
  return {
    page,
    pageW: preset ? preset.w : num(o.pageW, 50, 1500, d.pageW),
    pageH: preset ? preset.h : num(o.pageH, 50, 1500, d.pageH),
    landscape: o.landscape === true,
    card,
    cardW: cardPreset ? cardPreset.w : num(o.cardW, 20, 300, d.cardW),
    cardH: cardPreset ? cardPreset.h : num(o.cardH, 20, 300, d.cardH),
    columns: grid(o.columns),
    rows: grid(o.rows),
    gapX: num(o.gapX, 0, 50, d.gapX),
    gapY: num(o.gapY, 0, 50, d.gapY),
    offsetX: num(o.offsetX, -80, 80, d.offsetX),
    offsetY: num(o.offsetY, -80, 80, d.offsetY),
    backOffsetX: num(o.backOffsetX, -50, 50, d.backOffsetX),
    backOffsetY: num(o.backOffsetY, -50, 50, d.backOffsetY),
    bleed: num(o.bleed, 0, 5, d.bleed),
    bleedFill: oneOf(o.bleedFill, BLEED_FILLS, d.bleedFill),
    guides: oneOf(o.guides, ["none", "corners", "lines"] as const, d.guides),
    marginMarks: typeof o.marginMarks === "boolean" ? o.marginMarks : d.marginMarks,
    guideStyle: oneOf(o.guideStyle, ["solid", "dashed"] as const, d.guideStyle),
    guideColor: color,
    guideWidth: num(o.guideWidth, 0.1, 4, d.guideWidth),
    guideLength: num(o.guideLength, 1, 20, d.guideLength),
    guidesOnBacks: o.guidesOnBacks === true,
    backMarginGuides: typeof o.backMarginGuides === "boolean" ? o.backMarginGuides : registration === "scm",
    registration,
    scmMarks: o.scmMarks === 4 ? 4 : 3,
    scmBorderless: o.scmBorderless === true,
    scmClearCorners: typeof o.scmClearCorners === "boolean" ? o.scmClearCorners : d.scmClearCorners,
    // Silhouette Studio reads marks no nearer the edge than 10 mm (MPC Autofill's Silhouette layout says the same).
    registrationInset: num(o.registrationInset, 10, 30, d.registrationInset),
    registrationLength: num(o.registrationLength, 5, 20, d.registrationLength),
    cutMat: oneOf(o.cutMat, CUT_MATS, d.cutMat),
    cutShiftX: num(o.cutShiftX, -3, 3, d.cutShiftX),
    cutShiftY: num(o.cutShiftY, -3, 3, d.cutShiftY),
    flip: oneOf(o.flip, ["long", "short", "hand"] as const, d.flip),
    backRotate: num(o.backRotate, -3, 3, d.backRotate),
    calibrationCorrected: typeof o.calibrationCorrected === "boolean" ? o.calibrationCorrected : d.calibrationCorrected,
    backOuterBleed: num(o.backOuterBleed, 0, 5, d.backOuterBleed),
    // Silhouette Studio's ranges: blade 1 to 10, force 1 to 50 (Cameo 5), speed 1 to 30, up to 10 passes.
    // Not trimmed here: this runs on every keystroke, and would eat the space typed between two
    // words. The field trims it when it loses focus.
    cutMaterial: typeof o.cutMaterial === "string" ? o.cutMaterial.slice(0, 32) : d.cutMaterial,
    cutDepth: optNum(o.cutDepth, 1, 10),
    cutForce: optNum(o.cutForce, 1, 50),
    cutSpeed: optNum(o.cutSpeed, 1, 30),
    cutPasses: optNum(o.cutPasses, 1, 10),
    // Double-faced cards default to `"both"` (front in deck + two-sided in a clear sleeve) on their
    // own sheets; saved projects and profiles that explicitly chose `"behind"` or `"beside"` keep it.
    dfcBacks,
    dfcOwnSheet,
    dpi: oneOf<Dpi>(o.dpi, DPIS, d.dpi),
    upscale: oneOf(o.upscale, UPSCALERS, d.upscale),
    prefer: oneOf(o.prefer, ["mpc", "scryfall"] as const, d.prefer),
    imageOrder: oneOf(o.imageOrder, IMAGE_ORDERS, d.imageOrder),
    avoidStamp: typeof o.avoidStamp === "boolean" ? o.avoidStamp : d.avoidStamp,
    coverStamp: o.coverStamp === true,
    brightness: Math.round(num(o.brightness, -40, 40, d.brightness)),
    contrast: Math.round(num(o.contrast, -40, 40, d.contrast)),
    saturation: Math.round(num(o.saturation, -60, 60, d.saturation)),
    gamma: Math.round(num(o.gamma, 0.5, 2, d.gamma) * 100) / 100,
    pictureQuality: oneOf(o.pictureQuality, ["best", "smaller"] as const, d.pictureQuality),
    profileId: typeof o.profileId === "string" && /^[A-Za-z0-9_-]{8,32}$/.test(o.profileId) ? o.profileId : null,
    sort: oneOf(o.sort, SORTS, d.sort),
    skip: Array.isArray(o.skip) ? [...new Set(o.skip.filter((x): x is number => typeof x === "number" && Number.isInteger(x) && x >= 0 && x < 400))].sort((a, b) => a - b) : [],
    roundCorners: typeof o.roundCorners === "boolean" ? o.roundCorners : d.roundCorners,
    cornerRadius: typeof o.cornerRadius === "number" && Number.isFinite(o.cornerRadius) && o.cornerRadius > 0 && o.cornerRadius <= 20 ? o.cornerRadius : null,
    pageLabels: typeof o.pageLabels === "boolean" ? o.pageLabels : d.pageLabels,
    feedNotes: typeof o.feedNotes === "boolean" ? o.feedNotes : d.feedNotes,
    cardBack:
      o.cardBack === "magic" || o.cardBack === "magic-scan"
        ? o.cardBack
        : o.cardBack === "magic-back"
          ? "magic-scan"
          : isYamaPictureId(o.cardBack) || isDriveId(o.cardBack)
            ? o.cardBack
            : null,
  };
}

const REPRINT_PART_ORDER: Record<ReprintPart, number> = { front: 0, two_sided: 1, back: 2 };

/** Parse and validate one canonical reprint slot key (`"<copy>"` or `"<copy>:<part>"`). */
export function parseReprintKey(raw: unknown): { copy: number; part?: ReprintPart } | null {
  if (typeof raw !== "string") return null;
  const m = /^(0|[1-9]\d*)(?::(front|back|two_sided))?$/.exec(raw);
  if (!m) return null;
  const copy = Number(m[1]);
  if (!Number.isInteger(copy) || copy < 0 || copy >= MAX_COPIES) return null;
  const part = m[2] as ReprintPart | undefined;
  return part ? { copy, part } : { copy };
}

/** Canonical, deduplicated, sorted list of reprint slot keys for a card line. */
export function cleanReprintKeys(v: unknown, isDfc: boolean, maxCount = MAX_COPIES): string[] {
  if (!Array.isArray(v)) return [];
  const cap = Math.min(MAX_COPIES, Math.max(1, Math.floor(maxCount)));
  const seen = new Map<string, { copy: number; part?: ReprintPart }>();
  for (const item of v) {
    const parsed = parseReprintKey(item);
    if (!parsed || parsed.copy >= cap) continue;
    if (isDfc ? !parsed.part : !!parsed.part) continue;
    const key = parsed.part ? `${parsed.copy}:${parsed.part}` : String(parsed.copy);
    if (!seen.has(key)) seen.set(key, parsed);
    if (seen.size >= cap * 2) break;
  }
  return [...seen.entries()]
    .sort(([, a], [, b]) => a.copy - b.copy || (a.part ? REPRINT_PART_ORDER[a.part] : -1) - (b.part ? REPRINT_PART_ORDER[b.part] : -1))
    .map(([k]) => k);
}

/** A card line as stored, or null when it isn't one. */
export function cleanCard(v: unknown): PrintCard | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const name = typeof o.name === "string" ? o.name.trim().slice(0, MAX_NAME) : "";
  const id = typeof o.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(o.id) ? o.id : null;
  if (!name || !id) return null;
  const count = typeof o.count === "number" && Number.isInteger(o.count) ? Math.min(MAX_COPIES, Math.max(1, o.count)) : 1;
  const card: PrintCard = { id, name, count, front: cleanImage(o.front) };
  if (typeof o.oracleId === "string" && o.oracleId.length <= 64) card.oracleId = o.oracleId;
  if (typeof o.backName === "string" && o.backName.trim()) card.backName = o.backName.trim().slice(0, MAX_NAME);
  if (o.back !== undefined) card.back = cleanImage(o.back);
  if (o.token === true) card.token = true;
  if (o.nameFromFile === true) card.nameFromFile = true;
  if (typeof o.bleed === "number" && Number.isFinite(o.bleed)) card.bleed = Math.min(5, Math.max(0, o.bleed));
  if (typeof o.type === "string") card.type = o.type.slice(0, 200);
  if (typeof o.mv === "number" && Number.isFinite(o.mv)) card.mv = o.mv;
  if (typeof o.colors === "string") card.colors = o.colors.replace(/[^WUBRGC]/g, "").slice(0, 6);
  const reprints = cleanReprintKeys(o.reprints, !!card.backName, count);
  if (reprints.length) card.reprints = reprints;
  return card;
}

/** A project as stored or sent, made safe to use: unknown fields dropped, the rest in range. */
export function cleanProject(v: unknown): PrintProject {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const seen = new Set<string>();
  const cards = (Array.isArray(o.cards) ? o.cards : [])
    .map(cleanCard)
    .filter((c): c is PrintCard => !!c && !seen.has(c.id) && !!seen.add(c.id))
    .slice(0, MAX_CARDS);
  return {
    v: 1,
    name: (typeof o.name === "string" && o.name.trim() ? o.name.trim() : "Untitled proxies").slice(0, MAX_TITLE),
    cards,
    back: cleanImage(o.back),
    settings: cleanSettings(o.settings),
  };
}

/** Copies the project prints. */
export const cardCount = (p: { cards: PrintCard[] }) => p.cards.reduce((n, c) => n + c.count, 0);

/** The image printed on a card's back: its own, else the project's. */
export const backOf = (p: PrintProject, c: PrintCard): ImageRef | null => (c.back !== undefined && c.back !== null ? c.back : c.backName ? null : p.back);

/** Whether a card has a back face of its own that still needs a picture. */
export const needsBack = (c: PrintCard) => !!c.backName && !c.back;

const WUBRG = "WUBRG";
const colorRank = (colors: string | undefined) => {
  const c = (colors ?? "").replace(/C/g, "");
  if (!c) return 6; // colorless last
  if (c.length > 1) return 5; // multicolor before colorless
  return WUBRG.indexOf(c);
};
const typeRank = (type: string | undefined) => {
  const t = (type ?? "").split(" // ")[0] ?? "";
  const order = ["Token", "Creature", "Planeswalker", "Battle", "Instant", "Sorcery", "Artifact", "Enchantment", "Land"];
  const i = order.findIndex((o) => t.includes(o));
  return i < 0 ? order.length : i;
};

/** The cards in the order the sheets print them. */
export function sorted(cards: PrintCard[], sort: Sort): PrintCard[] {
  if (sort === "added") return cards;
  const by = (a: PrintCard, b: PrintCard) => a.name.localeCompare(b.name);
  const key: Record<Exclude<Sort, "added">, (a: PrintCard, b: PrintCard) => number> = {
    name: by,
    type: (a, b) => typeRank(a.type) - typeRank(b.type) || by(a, b),
    color: (a, b) => colorRank(a.colors) - colorRank(b.colors) || by(a, b),
    mv: (a, b) => (a.mv ?? 0) - (b.mv ?? 0) || by(a, b),
  };
  return [...cards].sort(key[sort]);
}
