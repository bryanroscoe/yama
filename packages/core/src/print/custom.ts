// Custom proxy cards: card definitions, color/palette derivation, rich rules text parsing,
// and portable pack manifest helpers. Rendered natively at print DPI in the browser
// (web/src/print/customRender.ts); definitions sync privately per account (server/src/print/custom.rs)
// while user artwork stays in browser IndexedDB (keyed by SHA-256) or loads from Scryfall art crops.
import { isScryfallId, isUploadKey } from "./types";

/** Frame layouts the custom card renderer draws (server/src/print/custom.rs keeps the same list). */
export const CUSTOM_FRAMES = ["borderless", "showcase", "modern", "extended", "fullart-land"] as const;
export type CustomFrame = (typeof CUSTOM_FRAMES)[number];

/** Frame colour schemes ("auto" derives from manaCost and typeLine). */
export const CUSTOM_COLORS = ["auto", "W", "U", "B", "R", "G", "gold", "artifact", "land", "colorless"] as const;
export type CustomColor = (typeof CUSTOM_COLORS)[number];
export type ResolvedColor = Exclude<CustomColor, "auto">;
export type ManaLetter = "W" | "U" | "B" | "R" | "G";

/** Optional rarity diamond on the type bar. */
export const CUSTOM_RARITIES = ["none", "common", "uncommon", "rare", "mythic", "special"] as const;
export type CustomRarity = (typeof CUSTOM_RARITIES)[number];

/** Typography presets: classic (Cinzel + EB Garamond), gothic (bold engraved), clean (Big Shoulders + Atkinson). */
export const CUSTOM_FONT_STYLES = ["classic", "gothic", "clean"] as const;
export type CustomFontStyle = (typeof CUSTOM_FONT_STYLES)[number];

export const MAX_CUSTOM_CARDS = 1000;
export const MAX_CUSTOM_NAME = 150;
export const MAX_CUSTOM_TYPE = 160;
export const MAX_CUSTOM_RULES = 2000;
export const MAX_CUSTOM_FLAVOR = 600;
export const MAX_CUSTOM_MANA = 80;
export const MAX_CUSTOM_STAT = 12;
export const MAX_CUSTOM_GROUP = 80;
export const MAX_CUSTOM_SET = 16;
export const MAX_CUSTOM_COLLECTOR = 24;
export const MAX_CUSTOM_ARTIST = 100;
export const MAX_CUSTOM_FOOTER = 80;

/** Where a custom card's artwork comes from. */
export type CustomArt =
  | { src: "none" }
  | { src: "upload"; key: string; name?: string }
  | { src: "scryfall"; id: string; face?: "front" | "back" };

/** Framing of the artwork inside its window (or full bleed canvas). */
export interface CustomArtTransform {
  /** Zoom multiplier over cover fit (0.5 to 4; 1 fills the art area). */
  scale: number;
  /** Horizontal pan offset as a fraction of the art area (-1 to 1). */
  x: number;
  /** Vertical pan offset as a fraction of the art area (-1 to 1). */
  y: number;
}

/** One custom card's full editable specification. */
export interface CustomCardSpec {
  v: 1;
  /** Printed card title (e.g. "Dragonslayer"). */
  name: string;
  /** Optional official Magic card name shown in a Godzilla / Universes Beyond nickname bar (e.g. "Buster Sword"). */
  realName?: string;
  /** Linked Scryfall oracle_id when reskinning an existing Magic card. */
  oracleId?: string;
  /** Mana cost in brace notation, e.g. "{3}{R}{W}{B}". */
  manaCost?: string;
  /** Card type line, e.g. "Legendary Artifact — Equipment". */
  typeLine: string;
  /** Rules text with {W}/{2}/{T} symbols, newlines, *italic* or **bold**, and automatic (reminder text) italics. */
  rulesText?: string;
  /** Flavor text drawn in italics under a subtle divider rule. */
  flavorText?: string;
  /** Creature power and toughness (shown in bottom-right badge when either is set). */
  power?: string;
  toughness?: string;
  /** Planeswalker starting loyalty (shown when power/toughness are blank). */
  loyalty?: string;
  frame: CustomFrame;
  color: CustomColor;
  /** Optional explicit two-color pinline pair (e.g. "BR", "WB"). */
  pinlineColors?: string;
  /** Legendary crown flourish; undefined derives from "Legendary" in typeLine. */
  legendary?: boolean;
  rarity: CustomRarity;
  /** Set / deck tag shown in collector footer (e.g. "BSK"). */
  setCode?: string;
  /** Collector number in footer (e.g. "001/100"). */
  collectorNumber?: string;
  /** Artist credit shown at bottom left. */
  artist?: string;
  /** Footer notice (defaults to "Proxy · Not for sale"; empty hides it). */
  footerNote?: string;
  art: CustomArt;
  artTransform: CustomArtTransform;
  /** Opacity of translucent boxes on borderless/showcase/extended frames (0.15 to 1). */
  textBoxOpacity: number;
  /** Rules text size multiplier applied on top of auto-fit (0.7 to 1.3). */
  fontScale: number;
  fontStyle: CustomFontStyle;
  /** Library grouping label (e.g. "Berserk"). */
  group?: string;
}

/** A custom card record as persisted on the server. */
export interface CustomCard {
  id: string;
  name: string;
  real_name: string | null;
  oracle_id: string | null;
  group_name: string;
  spec: CustomCardSpec;
  version: number;
  created_at: string;
  updated_at: string;
}

/** Card metadata returned by `/api/print/card-seed/{oracle_id}` to prefill a reskin. */
export interface CardSeedFace {
  name: string;
  mana_cost: string | null;
  type_line: string;
  oracle_text: string;
  power: string | null;
  toughness: string | null;
  loyalty: string | null;
  colors: string;
}

export interface CardSeed {
  oracle_id: string;
  name: string;
  mana_cost: string | null;
  type_line: string;
  oracle_text: string;
  power: string | null;
  toughness: string | null;
  loyalty: string | null;
  colors: string;
  rarity: string | null;
  artist: string | null;
  printing_id: string | null;
  faces: CardSeedFace[];
}

export const DEFAULT_ART_TRANSFORM: CustomArtTransform = { scale: 1, x: 0, y: 0 };

export const DEFAULT_CUSTOM_SPEC: CustomCardSpec = {
  v: 1,
  name: "Untitled card",
  typeLine: "Creature — Knight",
  frame: "borderless",
  color: "auto",
  rarity: "rare",
  footerNote: "Proxy · Not for sale",
  art: { src: "none" },
  artTransform: { ...DEFAULT_ART_TRANSFORM },
  textBoxOpacity: 0.78,
  fontScale: 1,
  fontStyle: "classic",
};

const clamp = (v: unknown, lo: number, hi: number, dflt: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt;

const oneOf = <T extends string>(v: unknown, list: readonly T[], dflt: T): T =>
  typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : dflt;

/** Strip Unicode control chars, trim, cap at `max` Unicode code points, and trim end (matches server/src/print/custom.rs). */
const takeCodePoints = (s: string, max: number): string => {
  if (s.length <= max) return s;
  return Array.from(s).slice(0, max).join("");
};

const cleanLine = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const cleaned = v.replace(/\p{Cc}/gu, "").trim();
  const s = takeCodePoints(cleaned, max).trim();
  return s || undefined;
};

const cleanMultiline = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const cleaned = v
    .replace(/\r\n?/g, "\n")
    .replace(/(?!\n)\p{Cc}/gu, "")
    .trim();
  const s = takeCodePoints(cleaned, max).trim();
  return s || undefined;
};

export function cleanCustomArt(v: unknown): CustomArt {
  if (!v || typeof v !== "object") return { src: "none" };
  const o = v as Record<string, unknown>;
  if (o.src === "upload" && isUploadKey(o.key)) {
    const name = cleanLine(o.name, 200);
    return { src: "upload", key: o.key, ...(name ? { name } : {}) };
  }
  if (o.src === "scryfall" && isScryfallId(o.id)) {
    return { src: "scryfall", id: o.id, face: o.face === "back" ? "back" : "front" };
  }
  return { src: "none" };
}

export function cleanArtTransform(v: unknown): CustomArtTransform {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  return {
    scale: Math.round(clamp(o.scale, 0.5, 4, 1) * 1000) / 1000,
    x: Math.round(clamp(o.x, -1, 1, 0) * 1000) / 1000,
    y: Math.round(clamp(o.y, -1, 1, 0) * 1000) / 1000,
  };
}

/** Validate and normalize a custom card specification from storage or user input. */
export function cleanCustomCardSpec(v: unknown): CustomCardSpec {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const name = cleanLine(o.name, MAX_CUSTOM_NAME) ?? DEFAULT_CUSTOM_SPEC.name;
  const typeLine = cleanLine(o.typeLine, MAX_CUSTOM_TYPE) ?? "";
  const frame = oneOf(o.frame, CUSTOM_FRAMES, DEFAULT_CUSTOM_SPEC.frame);
  const color = oneOf(o.color, CUSTOM_COLORS, DEFAULT_CUSTOM_SPEC.color);
  const rarity = oneOf(o.rarity, CUSTOM_RARITIES, DEFAULT_CUSTOM_SPEC.rarity);
  const fontStyle = oneOf(o.fontStyle, CUSTOM_FONT_STYLES, DEFAULT_CUSTOM_SPEC.fontStyle);
  const out: CustomCardSpec = {
    v: 1,
    name,
    typeLine,
    frame,
    color,
    rarity,
    art: cleanCustomArt(o.art),
    artTransform: cleanArtTransform(o.artTransform),
    textBoxOpacity: Math.round(clamp(o.textBoxOpacity, 0.15, 1, frame === "modern" ? 0.96 : 0.78) * 100) / 100,
    fontScale: Math.round(clamp(o.fontScale, 0.7, 1.3, 1) * 100) / 100,
    fontStyle,
  };
  const realName = cleanLine(o.realName, MAX_CUSTOM_NAME);
  if (realName) out.realName = realName;
  if (typeof o.oracleId === "string" && isScryfallId(o.oracleId)) out.oracleId = o.oracleId;
  const manaCost = cleanLine(o.manaCost, MAX_CUSTOM_MANA);
  if (manaCost) out.manaCost = manaCost;
  const rulesText = cleanMultiline(o.rulesText, MAX_CUSTOM_RULES);
  if (rulesText) out.rulesText = rulesText;
  const flavorText = cleanMultiline(o.flavorText, MAX_CUSTOM_FLAVOR);
  if (flavorText) out.flavorText = flavorText;
  const power = cleanLine(o.power, MAX_CUSTOM_STAT);
  if (power) out.power = power;
  const toughness = cleanLine(o.toughness, MAX_CUSTOM_STAT);
  if (toughness) out.toughness = toughness;
  const loyalty = cleanLine(o.loyalty, MAX_CUSTOM_STAT);
  if (loyalty) out.loyalty = loyalty;
  if (typeof o.pinlineColors === "string") {
    const letters = [...new Set(o.pinlineColors.toUpperCase().replace(/[^WUBRG]/g, "").split(""))].slice(0, 2).join("");
    if (letters) out.pinlineColors = letters;
  }
  if (typeof o.legendary === "boolean") out.legendary = o.legendary;
  const setCode = cleanLine(o.setCode, MAX_CUSTOM_SET);
  if (setCode) out.setCode = setCode;
  const collectorNumber = cleanLine(o.collectorNumber, MAX_CUSTOM_COLLECTOR);
  if (collectorNumber) out.collectorNumber = collectorNumber;
  const artist = cleanLine(o.artist, MAX_CUSTOM_ARTIST);
  if (artist) out.artist = artist;
  if (o.footerNote === "") out.footerNote = "";
  else {
    const footer = cleanLine(o.footerNote, MAX_CUSTOM_FOOTER);
    out.footerNote = footer ?? DEFAULT_CUSTOM_SPEC.footerNote;
  }
  const group = cleanLine(o.group, MAX_CUSTOM_GROUP);
  if (group) out.group = group;
  return out;
}

export function defaultCustomSpec(overrides: Partial<CustomCardSpec> = {}): CustomCardSpec {
  return cleanCustomCardSpec({ ...DEFAULT_CUSTOM_SPEC, ...overrides });
}

/** Build a custom card spec prefilled from a real Magic card (for reskinning / altering). */
export function specFromSeed(seed: CardSeed, opts: { face?: "front" | "back"; customName?: string; frame?: CustomFrame; group?: string; useScryfallArt?: boolean } = {}): CustomCardSpec {
  const faceIdx = opts.face === "back" && seed.faces.length > 1 ? 1 : 0;
  const face = seed.faces[faceIdx];
  const officialName = face?.name ?? seed.name;
  const customName = opts.customName?.trim() || officialName;
  const realName = customName.toLowerCase() !== officialName.toLowerCase() ? officialName : undefined;
  const typeLine = face?.type_line ?? seed.type_line;
  const isBasicLand = /^Basic\s+.*Land\b/i.test(typeLine);
  const rarity = seed.rarity && (CUSTOM_RARITIES as readonly string[]).includes(seed.rarity) ? (seed.rarity as CustomRarity) : "rare";
  const art: CustomArt = opts.useScryfallArt && seed.printing_id ? { src: "scryfall", id: seed.printing_id, face: faceIdx === 1 ? "back" : "front" } : { src: "none" };
  return cleanCustomCardSpec({
    ...DEFAULT_CUSTOM_SPEC,
    name: customName,
    realName,
    oracleId: seed.oracle_id,
    manaCost: face ? (face.mana_cost ?? undefined) : (seed.mana_cost ?? undefined),
    typeLine,
    rulesText: face ? face.oracle_text : seed.oracle_text,
    power: face ? (face.power ?? undefined) : (seed.power ?? undefined),
    toughness: face ? (face.toughness ?? undefined) : (seed.toughness ?? undefined),
    loyalty: face ? (face.loyalty ?? undefined) : (seed.loyalty ?? undefined),
    frame: opts.frame ?? (isBasicLand ? "fullart-land" : "borderless"),
    color: "auto",
    rarity,
    artist: opts.useScryfallArt ? (seed.artist ?? undefined) : undefined,
    art,
    group: opts.group,
  });
}

// ── mana and colour derivation ──────────────────────────────────────────────

const WUBRG_ORDER: readonly ManaLetter[] = ["W", "U", "B", "R", "G"];

/** Parse mana symbols from a cost string: "{3}{R}{W}{B}" -> ["3", "R", "W", "B"]. */
export function parseManaTokens(cost: string | undefined | null): string[] {
  if (!cost) return [];
  const trimmed = cost.trim();
  if (!trimmed) return [];
  const braced = [...trimmed.matchAll(/\{([^{}\s]{1,12})\}/g)].map((m) => m[1]!.toUpperCase());
  if (braced.length) return braced;
  // Also accept bare shorthand like "3RWB" or "2G" when someone types without braces.
  const out: string[] = [];
  for (const m of trimmed.toUpperCase().matchAll(/\d+|[WUBRGCXYZSTQ]/g)) out.push(m[0]!);
  return out;
}

/** Extract WUBRG letters present in a mana cost, in canonical WUBRG order. */
export function colorsFromMana(cost: string | undefined | null): ManaLetter[] {
  const seen = new Set<ManaLetter>();
  for (const tok of parseManaTokens(cost)) {
    for (const ch of tok) {
      if (ch === "W" || ch === "U" || ch === "B" || ch === "R" || ch === "G") seen.add(ch);
    }
  }
  return WUBRG_ORDER.filter((c) => seen.has(c));
}

/** Basic/subtype land colours inferred from a land's type line or rules text. */
export function landColorsOf(typeLine: string, rulesText?: string): ManaLetter[] {
  const seen = new Set<ManaLetter>();
  const t = typeLine.toLowerCase();
  if (/\bplains\b/.test(t)) seen.add("W");
  if (/\bisland\b/.test(t)) seen.add("U");
  if (/\bswamp\b/.test(t)) seen.add("B");
  if (/\bmountain\b/.test(t)) seen.add("R");
  if (/\bforest\b/.test(t)) seen.add("G");
  if (!seen.size && rulesText) {
    for (const m of rulesText.matchAll(/Add\b[^\n.]{0,60}/gi)) {
      for (const c of colorsFromMana(m[0])) seen.add(c);
    }
  }
  return WUBRG_ORDER.filter((c) => seen.has(c));
}

export interface ResolvedFrameColor {
  scheme: ResolvedColor;
  /** Two-colour pinline/frame pair for dual-colour cards (e.g. ["B", "R"] for Rakdos). */
  dual: [ManaLetter, ManaLetter] | null;
  /** Whether the card is also an artifact (tints colored artifacts like Embercleave or Mask of Griselbrand). */
  isArtifact: boolean;
  /** Whether to draw the legendary crown flourish. */
  isLegendary: boolean;
  /** Primary mana symbol for full-art lands ("W".."G" or "C"). */
  landSymbol: ManaLetter | "C";
}

/** Derive the exact visual frame colour scheme, dual gradient, legendary flag and land emblem. */
export function resolveFrameColor(spec: Pick<CustomCardSpec, "color" | "manaCost" | "typeLine" | "rulesText" | "pinlineColors" | "legendary">): ResolvedFrameColor {
  const t = spec.typeLine.toLowerCase();
  const isLand = /\bland\b/.test(t);
  const isArtifact = /\bartifact\b/.test(t);
  const isLegendary = spec.legendary ?? /\blegendary\b/.test(t);
  const mana = colorsFromMana(spec.manaCost);
  const landCols = isLand ? landColorsOf(spec.typeLine, spec.rulesText) : [];
  const landSymbol: ManaLetter | "C" = landCols.length === 1 ? landCols[0]! : mana.length === 1 ? mana[0]! : spec.color === "W" || spec.color === "U" || spec.color === "B" || spec.color === "R" || spec.color === "G" ? spec.color : "C";

  const explicitDual: [ManaLetter, ManaLetter] | null =
    spec.pinlineColors && spec.pinlineColors.length === 2
      ? [spec.pinlineColors[0] as ManaLetter, spec.pinlineColors[1] as ManaLetter]
      : null;

  if (spec.color !== "auto") {
    return {
      scheme: spec.color,
      dual: explicitDual ?? (spec.color === "gold" && mana.length === 2 ? [mana[0]!, mana[1]!] : null),
      isArtifact,
      isLegendary,
      landSymbol,
    };
  }
  if (isLand) {
    return {
      scheme: "land",
      dual: explicitDual ?? (landCols.length === 2 ? [landCols[0]!, landCols[1]!] : null),
      isArtifact,
      isLegendary,
      landSymbol,
    };
  }
  if (mana.length === 0) {
    return { scheme: isArtifact ? "artifact" : "colorless", dual: explicitDual, isArtifact, isLegendary, landSymbol };
  }
  if (mana.length === 1) {
    return { scheme: mana[0]!, dual: explicitDual, isArtifact, isLegendary, landSymbol };
  }
  if (mana.length === 2) {
    return { scheme: "gold", dual: explicitDual ?? [mana[0]!, mana[1]!], isArtifact, isLegendary, landSymbol };
  }
  return { scheme: "gold", dual: explicitDual, isArtifact, isLegendary, landSymbol };
}

// ── rich rules & flavor text parser ─────────────────────────────────────────

export type TextRun =
  | { kind: "text"; text: string; italic: boolean; bold: boolean }
  | { kind: "symbol"; code: string };

export interface RichParagraph {
  /** Optional Planeswalker loyalty prefix like "+1", "-3", "0". */
  loyalty?: string;
  runs: TextRun[];
}

const INLINE_TOKEN = /(\{[^{}\s]{1,12}\}|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\([^()\n]+\))/g;

/**
 * Parse rules text into paragraphs of styled text and inline `{...}` symbols.
 * Automatically italicizes Magic reminder text in parentheses and `*italic*` spans,
 * supports `**bold**`, and extracts Planeswalker loyalty prefixes (`[+2]: ...` or `-3: ...`).
 */
export function parseRichText(text: string | undefined | null, defaultItalic = false): RichParagraph[] {
  if (!text) return [];
  const raw = text.replace(/\r\n?/g, "\n").split("\n");
  const out: RichParagraph[] = [];
  for (const line of raw) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let body = trimmed;
    let loyalty: string | undefined;
    const lm = /^\[?([+\-\u2212]?\d+|[+\-\u2212]?X)\]?:\s*(.+)$/.exec(trimmed);
    if (lm && !defaultItalic) {
      loyalty = lm[1]!.replace("\u2212", "-");
      body = lm[2]!;
    }
    const runs: TextRun[] = [];
    const pushText = (s: string, italic: boolean, bold: boolean) => {
      if (!s) return;
      // Split symbols even inside italic reminder text: "({T}: Add {R}.)"
      if (s.includes("{")) {
        let last = 0;
        for (const sm of s.matchAll(/\{([^{}\s]{1,12})\}/g)) {
          const at = sm.index ?? 0;
          if (at > last) runs.push({ kind: "text", text: s.slice(last, at), italic, bold });
          runs.push({ kind: "symbol", code: sm[1]!.toUpperCase() });
          last = at + sm[0].length;
        }
        if (last < s.length) runs.push({ kind: "text", text: s.slice(last), italic, bold });
        return;
      }
      runs.push({ kind: "text", text: s, italic, bold });
    };
    let last = 0;
    for (const m of body.matchAll(INLINE_TOKEN)) {
      const at = m.index ?? 0;
      if (at > last) pushText(body.slice(last, at), defaultItalic, false);
      const tok = m[0]!;
      if (tok.startsWith("{") && tok.endsWith("}")) {
        runs.push({ kind: "symbol", code: tok.slice(1, -1).toUpperCase() });
      } else if (tok.startsWith("**") && tok.endsWith("**")) {
        pushText(tok.slice(2, -2), defaultItalic, true);
      } else if (tok.startsWith("*") && tok.endsWith("*")) {
        pushText(tok.slice(1, -1), true, false);
      } else if (tok.startsWith("(") && tok.endsWith(")")) {
        pushText(tok, true, false);
      } else {
        pushText(tok, defaultItalic, false);
      }
      last = at + tok.length;
    }
    if (last < body.length) pushText(body.slice(last), defaultItalic, false);
    out.push({ ...(loyalty ? { loyalty } : {}), runs });
  }
  return out;
}

// ── portable custom card pack format (.yama.zip) ────────────────────────────

export const CUSTOM_PACK_VERSION = 1;
/** Shared size ceiling (512 MiB) enforced by both pack export and pack import. */
export const MAX_CUSTOM_PACK_BYTES = 512 * 1024 * 1024;

export interface CustomCardPackEntry {
  id: string;
  spec: CustomCardSpec;
  /** Optional saved version at export time so re-imports never silently revert newer local edits. */
  version?: number;
  /** Path inside the ZIP for uploaded artwork (e.g. "art/<sha256>.png"), when art.src === "upload". */
  artFile?: string;
}

export interface CustomCardPackManifest {
  v: 1;
  name?: string;
  exportedAt?: string;
  cards: CustomCardPackEntry[];
}

/**
 * Strictly validate a decoded pack manifest JSON.
 * Every card entry must carry a valid id and a spec object with a non-empty card name (unlike the
 * interactive studio fallback, malformed pack entries are rejected rather than turned into
 * "Untitled card").
 */
export function cleanPackManifest(v: unknown): CustomCardPackManifest | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.v !== CUSTOM_PACK_VERSION || !Array.isArray(o.cards) || o.cards.length === 0 || o.cards.length > MAX_CUSTOM_CARDS) return null;
  const seen = new Set<string>();
  const cards: CustomCardPackEntry[] = [];
  for (const raw of o.cards) {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    const id = typeof r.id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(r.id) ? r.id : null;
    if (!id || seen.has(id)) return null;
    if (!r.spec || typeof r.spec !== "object" || Array.isArray(r.spec)) return null;
    const rawSpec = r.spec as Record<string, unknown>;
    if (!cleanLine(rawSpec.name, MAX_CUSTOM_NAME)) return null;
    seen.add(id);
    const spec = cleanCustomCardSpec(rawSpec);
    let artFile: string | undefined;
    if (r.artFile !== undefined && r.artFile !== null) {
      if (typeof r.artFile !== "string") return null;
      const safe = /^[A-Za-z0-9_./-]{1,200}$/.test(r.artFile) && !r.artFile.includes("..") && !r.artFile.startsWith("/");
      if (safe) artFile = r.artFile;
    }
    const version =
      typeof r.version === "number" && Number.isInteger(r.version) && r.version > 0 && r.version <= 1_000_000_000 ? r.version : undefined;
    cards.push({ id, spec, ...(version !== undefined ? { version } : {}), ...(artFile ? { artFile } : {}) });
  }
  return {
    v: 1,
    name: cleanLine(o.name, 150),
    exportedAt: cleanLine(o.exportedAt, 40),
    cards,
  };
}
