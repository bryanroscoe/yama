// High-DPI custom proxy card renderer (HTML5 2D Canvas).
// Draws at exact physical card coordinates (63 × 88 mm + configurable bleed mm) so the same code
// renders fast live editor previews (150–300 dpi), crisp zoom previews (600 dpi), and razor-sharp
// 1200 dpi print PDFs / PNGs with native vector typography, metallic frames, and Scryfall SVG mana
// symbols (loaded at runtime with CORS; falls back cleanly to vector circles if offline).
import "@fontsource/cinzel/600.css";
import "@fontsource/cinzel/700.css";
import "@fontsource/eb-garamond/400.css";
import "@fontsource/eb-garamond/400-italic.css";
import "@fontsource/eb-garamond/600.css";
import "@fontsource/eb-garamond/700.css";
import {
  cleanCustomCardSpec,
  parseManaTokens,
  parseRichText,
  resolveFrameColor,
  type CustomCardSpec,
  type CustomFontStyle,
  type CustomRarity,
  type ManaLetter,
  type ResolvedColor,
  type RichParagraph,
  type TextRun,
} from "@yama/core/print";
import { symbolUrl } from "../components/ManaSymbols";
import { getUpload } from "./images";

// ── colour palettes (print-calibrated, rich & restrained) ───────────────────

interface ColorPalette {
  pinline: string;
  pinlineHi: string;
  frameTop: string;
  frameBot: string;
  modernBar: string;
  modernBox: string;
  modernBorder: string;
  darkTint: string;
  glow: string;
}

const PALETTES: Record<ResolvedColor, ColorPalette> = {
  W: {
    pinline: "#dfd6be",
    pinlineHi: "#fff9eb",
    frameTop: "#ece6d6",
    frameBot: "#cfc4a8",
    modernBar: "#f5f1e4",
    modernBox: "#f8f5ec",
    modernBorder: "#b9ae92",
    darkTint: "28, 25, 20",
    glow: "#efe2bc",
  },
  U: {
    pinline: "#4f90c4",
    pinlineHi: "#9cd2f7",
    frameTop: "#275d8c",
    frameBot: "#153859",
    modernBar: "#d6e6f2",
    modernBox: "#e5eff7",
    modernBorder: "#2c689c",
    darkTint: "12, 24, 36",
    glow: "#6fb6ec",
  },
  B: {
    pinline: "#8d7c86",
    pinlineHi: "#cbbbc6",
    frameTop: "#332c31",
    frameBot: "#191518",
    modernBar: "#d5cfd3",
    modernBox: "#e2dde0",
    modernBorder: "#4e444b",
    darkTint: "18, 14, 18",
    glow: "#a992a2",
  },
  R: {
    pinline: "#c9543e",
    pinlineHi: "#f2947b",
    frameTop: "#8b3124",
    frameBot: "#4d1711",
    modernBar: "#f2d6cf",
    modernBox: "#f7e6e1",
    modernBorder: "#a83d2c",
    darkTint: "32, 13, 11",
    glow: "#e2684f",
  },
  G: {
    pinline: "#4f8f61",
    pinlineHi: "#96d1a4",
    frameTop: "#285838",
    frameBot: "#153420",
    modernBar: "#d5e8da",
    modernBox: "#e5f0e8",
    modernBorder: "#326e46",
    darkTint: "12, 26, 17",
    glow: "#6db983",
  },
  gold: {
    pinline: "#d4ae5e",
    pinlineHi: "#f6dfa0",
    frameTop: "#a4823b",
    frameBot: "#5c461c",
    modernBar: "#efe3c2",
    modernBox: "#f5edd9",
    modernBorder: "#a38038",
    darkTint: "28, 22, 12",
    glow: "#e6c373",
  },
  artifact: {
    pinline: "#9ca8b4",
    pinlineHi: "#dce5ee",
    frameTop: "#6f7a85",
    frameBot: "#3a4149",
    modernBar: "#dde3e8",
    modernBox: "#e9edf0",
    modernBorder: "#687480",
    darkTint: "18, 21, 25",
    glow: "#bac7d4",
  },
  land: {
    pinline: "#b39972",
    pinlineHi: "#e4cfac",
    frameTop: "#7d684c",
    frameBot: "#453726",
    modernBar: "#e6dccb",
    modernBox: "#f0e8db",
    modernBorder: "#826b4b",
    darkTint: "24, 19, 14",
    glow: "#cfb285",
  },
  colorless: {
    pinline: "#b2b7c2",
    pinlineHi: "#e8ecf2",
    frameTop: "#555a66",
    frameBot: "#2a2d34",
    modernBar: "#e2e5ea",
    modernBox: "#eceef2",
    modernBorder: "#6b7280",
    darkTint: "18, 19, 23",
    glow: "#c8ced9",
  },
};

const RARITY_COLORS: Record<Exclude<CustomRarity, "none">, { fill: string; hi: string; stroke: string }> = {
  common: { fill: "#1b1d20", hi: "#4a4e54", stroke: "#d4d7dc" },
  uncommon: { fill: "#7a95a8", hi: "#d2e5f2", stroke: "#182026" },
  rare: { fill: "#c9a043", hi: "#f7e097", stroke: "#2b1f08" },
  mythic: { fill: "#d45a28", hi: "#ffb266", stroke: "#2b0d04" },
  special: { fill: "#8f5ec9", hi: "#d9b8ff", stroke: "#1f0e33" },
};

const MANA_FALLBACK_BG: Record<string, { bg: string; fg: string }> = {
  W: { bg: "#f4eed5", fg: "#1b1812" },
  U: { bg: "#9ed0f2", fg: "#0e2233" },
  B: { bg: "#b5a7b0", fg: "#161116" },
  R: { bg: "#ef9d84", fg: "#2a0e09" },
  G: { bg: "#96d1a4", fg: "#0e2516" },
  C: { bg: "#cbc8c4", fg: "#1a1a1a" },
  T: { bg: "#d0ccc6", fg: "#181818" },
  Q: { bg: "#222428", fg: "#f2efe8" },
};

function fontsFor(style: CustomFontStyle): { title: string; body: string; meta: string } {
  if (style === "clean") {
    return {
      title: '"Big Shoulders Display", "Cinzel", Georgia, serif',
      body: '"Atkinson Hyperlegible Next", system-ui, sans-serif',
      meta: '"Atkinson Hyperlegible Next", system-ui, sans-serif',
    };
  }
  if (style === "gothic") {
    return {
      title: '"Cinzel", Georgia, serif',
      body: '"EB Garamond", Georgia, serif',
      meta: '"Cinzel", "Atkinson Hyperlegible Next", serif',
    };
  }
  return {
    title: '"Cinzel", Georgia, serif',
    body: '"EB Garamond", Georgia, serif',
    meta: '"Atkinson Hyperlegible Next", system-ui, sans-serif',
  };
}

let fontsReadyPromise: Promise<void> | null = null;
async function ensureFontsLoaded(): Promise<void> {
  if (typeof document === "undefined" || !("fonts" in document)) return;
  if (!fontsReadyPromise) {
    fontsReadyPromise = Promise.allSettled([
      document.fonts.load('600 24px "Cinzel"'),
      document.fonts.load('700 24px "Cinzel"'),
      document.fonts.load('400 24px "EB Garamond"'),
      document.fonts.load('italic 400 24px "EB Garamond"'),
      document.fonts.load('600 24px "EB Garamond"'),
      document.fonts.load('700 24px "EB Garamond"'),
      document.fonts.load('700 24px "Big Shoulders Display"'),
      document.fonts.load('400 24px "Atkinson Hyperlegible Next"'),
      document.fonts.load('700 24px "Atkinson Hyperlegible Next"'),
      document.fonts.ready,
    ]).then(() => undefined);
  }
  await fontsReadyPromise;
}

// ── Scryfall SVG symbol image cache ─────────────────────────────────────────

const symbolCache = new Map<string, HTMLImageElement>();
const symbolInflight = new Map<string, Promise<HTMLImageElement | null>>();

function loadImage(src: string, crossOrigin?: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    if (crossOrigin) img.crossOrigin = crossOrigin;
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function getSymbolImage(code: string): Promise<HTMLImageElement | null> {
  const norm = code.toUpperCase();
  const cached = symbolCache.get(norm);
  if (cached) return Promise.resolve(cached);
  const pending = symbolInflight.get(norm);
  if (pending) return pending;
  const url = symbolUrl(norm);
  if (!url) return Promise.resolve(null);
  const p = loadImage(url, "anonymous")
    .then((img) => {
      if (img && img.naturalWidth > 0) {
        symbolCache.set(norm, img);
        return img;
      }
      return null;
    })
    .finally(() => {
      symbolInflight.delete(norm);
    });
  symbolInflight.set(norm, p);
  return p;
}

function drawManaSymbol(ctx: CanvasRenderingContext2D, code: string, img: HTMLImageElement | null, x: number, y: number, size: number, shadow: boolean) {
  ctx.save();
  if (shadow) {
    ctx.shadowColor = "rgba(0, 0, 0, 0.72)";
    ctx.shadowBlur = size * 0.14;
    ctx.shadowOffsetX = -size * 0.04;
    ctx.shadowOffsetY = size * 0.09;
  }
  if (img && img.naturalWidth > 0) {
    ctx.drawImage(img, x, y, size, size);
    ctx.restore();
    return;
  }
  // Crisp procedural vector fallback when offline or for custom symbols.
  const cx = x + size / 2;
  const cy = y + size / 2;
  const r = size / 2;
  const parts = code.toUpperCase().split("/");
  const style = MANA_FALLBACK_BG[parts[0] ?? ""] ?? { bg: "#ccc9c3", fg: "#181818" };
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  if (parts.length === 2 && MANA_FALLBACK_BG[parts[1]!]) {
    const grad = ctx.createLinearGradient(x, y, x + size, y + size);
    grad.addColorStop(0.48, style.bg);
    grad.addColorStop(0.52, MANA_FALLBACK_BG[parts[1]!]!.bg);
    ctx.fillStyle = grad;
  } else {
    ctx.fillStyle = style.bg;
  }
  ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.lineWidth = Math.max(0.75, size * 0.055);
  ctx.strokeStyle = "rgba(0,0,0,0.65)";
  ctx.stroke();
  ctx.fillStyle = style.fg;
  ctx.font = `700 ${size * (code.length > 2 ? 0.44 : code.length > 1 ? 0.56 : 0.68)}px "Atkinson Hyperlegible Next", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(code.replace("/", ""), cx, cy + size * 0.03);
  ctx.restore();
}

// ── art loading ─────────────────────────────────────────────────────────────

export type ArtResolver = (art: CustomCardSpec["art"]) => Promise<Blob | ImageBitmap | HTMLImageElement | null>;

function scryfallArtCropUrl(id: string, face: "front" | "back"): string {
  return `https://cards.scryfall.io/art_crop/${face}/${id[0]}/${id[1]}/${id}.jpg`;
}

async function resolveArtwork(art: CustomCardSpec["art"], customResolver?: ArtResolver): Promise<{ source: CanvasImageSource; width: number; height: number; close?: () => void } | null> {
  if (art.src === "none") return null;
  if (customResolver) {
    const got = await customResolver(art);
    if (!got) return null;
    if (got instanceof Blob) {
      const bmp = await createImageBitmap(got);
      return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
    }
    if ("close" in got && typeof got.close === "function") {
      return { source: got, width: got.width, height: got.height };
    }
    const img = got as HTMLImageElement;
    return img.naturalWidth > 0 ? { source: img, width: img.naturalWidth, height: img.naturalHeight } : null;
  }
  if (art.src === "upload") {
    const blob = await getUpload(art.key);
    if (!blob) return null;
    const bmp = await createImageBitmap(blob);
    return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
  }
  const img = await loadImage(scryfallArtCropUrl(art.id, art.face ?? "front"), "anonymous");
  return img && img.naturalWidth > 0 ? { source: img, width: img.naturalWidth, height: img.naturalHeight } : null;
}

// ── vector geometry helpers ─────────────────────────────────────────────────

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number | [number, number, number, number]) {
  const [tl, tr, br, bl] = Array.isArray(r) ? r : [r, r, r, r];
  const m = Math.min(w / 2, h / 2);
  const c = (v: number) => Math.max(0, Math.min(m, v));
  const rtl = c(tl);
  const rtr = c(tr);
  const rbr = c(br);
  const rbl = c(bl);
  ctx.beginPath();
  ctx.moveTo(x + rtl, y);
  ctx.lineTo(x + w - rtr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rtr);
  ctx.lineTo(x + w, y + h - rbr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rbr, y + h);
  ctx.lineTo(x + rbl, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rbl);
  ctx.lineTo(x, y + rtl);
  ctx.quadraticCurveTo(x, y, x + rtl, y);
  ctx.closePath();
}

function chamferRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, cut: number) {
  const c = Math.min(cut, w / 3, h / 3);
  ctx.beginPath();
  ctx.moveTo(x + c, y);
  ctx.lineTo(x + w - c, y);
  ctx.lineTo(x + w, y + c);
  ctx.lineTo(x + w, y + h - c);
  ctx.lineTo(x + w - c, y + h);
  ctx.lineTo(x + c, y + h);
  ctx.lineTo(x, y + h - c);
  ctx.lineTo(x, y + c);
  ctx.closePath();
}

function pinlineStroke(ctx: CanvasRenderingContext2D, x: number, w: number, pal: ColorPalette, dual: [ManaLetter, ManaLetter] | null): string | CanvasGradient {
  if (!dual) return pal.pinline;
  const g = ctx.createLinearGradient(x, 0, x + w, 0);
  g.addColorStop(0.28, PALETTES[dual[0]].pinline);
  g.addColorStop(0.72, PALETTES[dual[1]].pinline);
  return g;
}

function frameFill(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, pal: ColorPalette, dual: [ManaLetter, ManaLetter] | null): CanvasGradient {
  if (dual) {
    const g = ctx.createLinearGradient(x, y, x + w, y);
    g.addColorStop(0.32, PALETTES[dual[0]].frameTop);
    g.addColorStop(0.68, PALETTES[dual[1]].frameTop);
    return g;
  }
  const g = ctx.createLinearGradient(x, y, x, y + h);
  g.addColorStop(0, pal.frameTop);
  g.addColorStop(1, pal.frameBot);
  return g;
}

function drawArtworkInBox(
  ctx: CanvasRenderingContext2D,
  art: { source: CanvasImageSource; width: number; height: number } | null,
  box: { x: number; y: number; w: number; h: number },
  transform: CustomCardSpec["artTransform"],
  pal: ColorPalette,
  dual: [ManaLetter, ManaLetter] | null,
  refBox: { x: number; y: number; w: number; h: number } = box,
) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(box.x, box.y, box.w, box.h);
  ctx.clip();
  if (!art) {
    // Atmospheric dark-fantasy placeholder gradient anchored to the trimmed card bounds.
    const bg = ctx.createRadialGradient(refBox.x + refBox.w * 0.5, refBox.y + refBox.h * 0.36, refBox.w * 0.05, refBox.x + refBox.w * 0.5, refBox.y + refBox.h * 0.5, Math.max(refBox.w, refBox.h) * 0.85);
    bg.addColorStop(0, dual ? PALETTES[dual[0]].frameTop : pal.frameTop);
    bg.addColorStop(0.55, dual ? PALETTES[dual[1]].frameBot : pal.frameBot);
    bg.addColorStop(1, "#090a0c");
    ctx.fillStyle = bg;
    ctx.fillRect(box.x, box.y, box.w, box.h);
    // Subtle center filigree diamond.
    ctx.strokeStyle = "rgba(255,255,255,0.09)";
    ctx.lineWidth = Math.max(1, refBox.w * 0.0025);
    const cx = refBox.x + refBox.w / 2;
    const cy = refBox.y + refBox.h * 0.36;
    const r = refBox.w * 0.14;
    ctx.beginPath();
    ctx.moveTo(cx, cy - r * 1.4);
    ctx.lineTo(cx + r, cy);
    ctx.lineTo(cx, cy + r * 1.4);
    ctx.lineTo(cx - r, cy);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
    return;
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  // Compute cover scale and pan strictly against `refBox` (trimmed card bounds) so changing bleed
  // never shifts or zooms the artwork inside the cut line.
  const cover = Math.max(refBox.w / art.width, refBox.h / art.height);
  const scale = cover * transform.scale;
  const dw = art.width * scale;
  const dh = art.height * scale;
  const dx = refBox.x + (refBox.w - dw) / 2 + transform.x * refBox.w * 0.5;
  const dy = refBox.y + (refBox.h - dh) / 2 + transform.y * refBox.h * 0.5;
  ctx.fillStyle = "#08090b";
  ctx.fillRect(box.x, box.y, box.w, box.h);
  // Extend edge pixels smoothly into any bleed region beyond the source image bounds.
  const leftGap = dx - box.x;
  const topGap = dy - box.y;
  const rightGap = box.x + box.w - (dx + dw);
  const bottomGap = box.y + box.h - (dy + dh);
  if (topGap > 0.5) ctx.drawImage(art.source, 0, 0, art.width, 1, dx, box.y, dw, topGap + 1);
  if (bottomGap > 0.5) ctx.drawImage(art.source, 0, art.height - 1, art.width, 1, dx, dy + dh - 1, dw, bottomGap + 1);
  if (leftGap > 0.5) ctx.drawImage(art.source, 0, 0, 1, art.height, box.x, dy, leftGap + 1, dh);
  if (rightGap > 0.5) ctx.drawImage(art.source, art.width - 1, 0, 1, art.height, dx + dw - 1, dy, rightGap + 1, dh);
  if (leftGap > 0.5 && topGap > 0.5) ctx.drawImage(art.source, 0, 0, 1, 1, box.x, box.y, leftGap + 1, topGap + 1);
  if (rightGap > 0.5 && topGap > 0.5) ctx.drawImage(art.source, art.width - 1, 0, 1, 1, dx + dw - 1, box.y, rightGap + 1, topGap + 1);
  if (leftGap > 0.5 && bottomGap > 0.5) ctx.drawImage(art.source, 0, art.height - 1, 1, 1, box.x, dy + dh - 1, leftGap + 1, bottomGap + 1);
  if (rightGap > 0.5 && bottomGap > 0.5) ctx.drawImage(art.source, art.width - 1, art.height - 1, 1, 1, dx + dw - 1, dy + dh - 1, rightGap + 1, bottomGap + 1);
  ctx.drawImage(art.source, dx, dy, dw, dh);
  ctx.restore();
}

// ── rich rules + flavor text layout engine ──────────────────────────────────

type LayoutAtom =
  | { kind: "word"; text: string; italic: boolean; bold: boolean; w: number }
  | { kind: "space"; w: number }
  | { kind: "symbol"; code: string; w: number };

interface WrappedLine {
  atoms: LayoutAtom[];
  width: number;
}

interface LaidOutParagraph {
  loyalty?: string;
  lines: WrappedLine[];
  isFlavor: boolean;
}

function setRunFont(ctx: CanvasRenderingContext2D, bodyFont: string, sizePx: number, italic: boolean, bold: boolean) {
  ctx.font = `${italic ? "italic " : ""}${bold ? "700 " : "400 "}${sizePx}px ${bodyFont}`;
}

function wrapParagraph(
  ctx: CanvasRenderingContext2D,
  para: RichParagraph,
  maxWidth: number,
  sizePx: number,
  bodyFont: string,
  isFlavor: boolean,
): LaidOutParagraph {
  const symSize = sizePx * 0.94;
  const atoms: LayoutAtom[] = [];
  for (const run of para.runs) {
    if (run.kind === "symbol") {
      atoms.push({ kind: "symbol", code: run.code, w: symSize + sizePx * 0.06 });
    } else {
      setRunFont(ctx, bodyFont, sizePx, run.italic, run.bold);
      // Split on whitespace while allowing CJK ideographs/kana/hangul to wrap between characters.
      const tokens = run.text.split(/(\s+|[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af])/);
      for (const tok of tokens) {
        if (!tok) continue;
        if (/^\s+$/.test(tok)) {
          atoms.push({ kind: "space", w: ctx.measureText(" ").width });
        } else {
          atoms.push({ kind: "word", text: tok, italic: run.italic, bold: run.bold, w: ctx.measureText(tok).width });
        }
      }
    }
  }
  // Keep trailing punctuation attached to preceding symbol (e.g. "{2}." or "{T},") so punctuation never wraps alone.
  const isCjkChar = (a: LayoutAtom) => a.kind === "word" && /^[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]$/.test(a.text);
  const lines: WrappedLine[] = [];
  let cur: LayoutAtom[] = [];
  let curW = 0;
  let i = 0;
  while (i < atoms.length) {
    const atom = atoms[i]!;
    if (atom.kind === "space" && cur.length === 0) {
      i++;
      continue;
    }
    // Group consecutive non-space, non-CJK atoms (e.g. "{2}{W}{W},") into one break unit.
    const unit: LayoutAtom[] = [atom];
    let unitW = atom.w;
    if (atom.kind !== "space" && !isCjkChar(atom)) {
      while (i + 1 < atoms.length && atoms[i + 1]!.kind !== "space" && !isCjkChar(atoms[i + 1]!)) {
        i++;
        unit.push(atoms[i]!);
        unitW += atoms[i]!.w;
      }
    }
    if (cur.length > 0 && atom.kind !== "space" && curW + unitW > maxWidth) {
      while (cur.length > 0 && cur[cur.length - 1]!.kind === "space") {
        curW -= cur.pop()!.w;
      }
      lines.push({ atoms: cur, width: curW });
      cur = [...unit];
      curW = unitW;
    } else {
      cur.push(...unit);
      curW += unitW;
    }
    i++;
  }
  while (cur.length > 0 && cur[cur.length - 1]!.kind === "space") {
    curW -= cur.pop()!.w;
  }
  if (cur.length > 0) lines.push({ atoms: cur, width: curW });
  return { ...(para.loyalty ? { loyalty: para.loyalty } : {}), lines, isFlavor };
}

interface TextBlockLayout {
  fontSize: number;
  lineHeight: number;
  paraGap: number;
  dividerGap: number;
  rules: LaidOutParagraph[];
  flavor: LaidOutParagraph[];
  totalHeight: number;
  widthOverflow: boolean;
}

function layoutTextBlock(
  ctx: CanvasRenderingContext2D,
  rulesParas: RichParagraph[],
  flavorParas: RichParagraph[],
  boxW: number,
  maxH: number,
  baseFontPx: number,
  minFontPx: number,
  bodyFont: string,
  loyaltyIndentPx: number,
): TextBlockLayout {
  const measureAt = (fontSize: number): TextBlockLayout => {
    const lineHeight = fontSize * 1.24;
    const paraGap = fontSize * 0.42;
    const dividerGap = rulesParas.length && flavorParas.length ? fontSize * 0.78 : 0;
    const rules = rulesParas.map((p) => wrapParagraph(ctx, p, boxW - (p.loyalty ? loyaltyIndentPx : 0), fontSize, bodyFont, false));
    const flavor = flavorParas.map((p) => wrapParagraph(ctx, p, boxW, fontSize * 0.94, bodyFont, true));
    let h = 0;
    let widthOverflow = false;
    rules.forEach((p, idx) => {
      const availW = boxW - (p.loyalty ? loyaltyIndentPx : 0);
      if (p.lines.some((l) => l.width > availW + 0.5)) widthOverflow = true;
      const ph = Math.max(p.loyalty ? lineHeight * 1.25 : 0, p.lines.length * lineHeight);
      h += ph + (idx > 0 ? paraGap : 0);
    });
    h += dividerGap;
    flavor.forEach((p, idx) => {
      if (p.lines.some((l) => l.width > boxW + 0.5)) widthOverflow = true;
      h += p.lines.length * (lineHeight * 0.94) + (idx > 0 ? paraGap * 0.7 : 0);
    });
    return { fontSize, lineHeight, paraGap, dividerGap, rules, flavor, totalHeight: h, widthOverflow };
  };

  let size = baseFontPx;
  let result = measureAt(size);
  while ((result.totalHeight > maxH || result.widthOverflow) && size > minFontPx) {
    size = Math.max(minFontPx, size * 0.93);
    result = measureAt(size);
    if (size === minFontPx) break;
  }
  return result;
}

function drawLoyaltyBadge(ctx: CanvasRenderingContext2D, label: string, x: number, y: number, w: number, h: number) {
  ctx.save();
  ctx.fillStyle = "#111216";
  ctx.strokeStyle = "#d5d8de";
  ctx.lineWidth = Math.max(1, h * 0.07);
  const up = label.startsWith("+");
  const down = label.startsWith("-") || label.startsWith("−");
  ctx.beginPath();
  if (up) {
    ctx.moveTo(x + w / 2, y);
    ctx.lineTo(x + w, y + h * 0.34);
    ctx.lineTo(x + w * 0.88, y + h);
    ctx.lineTo(x + w * 0.12, y + h);
    ctx.lineTo(x, y + h * 0.34);
  } else if (down) {
    ctx.moveTo(x + w * 0.12, y);
    ctx.lineTo(x + w * 0.88, y);
    ctx.lineTo(x + w, y + h * 0.66);
    ctx.lineTo(x + w / 2, y + h);
    ctx.lineTo(x, y + h * 0.66);
  } else {
    roundRectPath(ctx, x, y + h * 0.08, w, h * 0.84, h * 0.28);
  }
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "#f5f3ee";
  ctx.font = `700 ${h * 0.56}px "Atkinson Hyperlegible Next", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label.replace("-", "−"), x + w / 2, y + h * (up ? 0.58 : down ? 0.44 : 0.52));
  ctx.restore();
}

function drawTextBlock(
  ctx: CanvasRenderingContext2D,
  layout: TextBlockLayout,
  box: { x: number; y: number; w: number; h: number },
  bodyFont: string,
  inkColor: string,
  flavorColor: string,
  dividerColor: string,
  symbols: Map<string, HTMLImageElement | null>,
  loyaltyIndentPx: number,
  textShadow: boolean,
) {
  // Clip strictly inside the rules/flavor box so overflowing text never bleeds over the P/T badge or footer.
  ctx.save();
  ctx.beginPath();
  ctx.rect(box.x, box.y, box.w, box.h);
  ctx.clip();
  const startY = box.y + Math.max(0, (box.h - layout.totalHeight) / 2);
  let y = startY;

  const drawParagraphs = (list: LaidOutParagraph[], fontSize: number, lineH: number, color: string, gap: number) => {
    list.forEach((p, idx) => {
      if (idx > 0) y += gap;
      const x0 = box.x + (p.loyalty ? loyaltyIndentPx : 0);
      if (p.loyalty) {
        const bw = loyaltyIndentPx * 0.8;
        const bh = lineH * 1.15;
        drawLoyaltyBadge(ctx, p.loyalty, box.x, y + (Math.max(1, p.lines.length) * lineH - bh) / 2, bw, bh);
      }
      const symSize = fontSize * 0.94;
      for (const line of p.lines) {
        let x = x0;
        const baseline = y + lineH * 0.78;
        for (const atom of line.atoms) {
          if (atom.kind === "space") {
            x += atom.w;
          } else if (atom.kind === "symbol") {
            drawManaSymbol(ctx, atom.code, symbols.get(atom.code) ?? null, x + fontSize * 0.02, y + (lineH - symSize) * 0.52, symSize, false);
            x += atom.w;
          } else {
            ctx.save();
            setRunFont(ctx, bodyFont, fontSize, atom.italic, atom.bold);
            ctx.fillStyle = color;
            ctx.textAlign = "left";
            ctx.textBaseline = "alphabetic";
            if (textShadow) {
              ctx.shadowColor = "rgba(0, 0, 0, 0.78)";
              ctx.shadowBlur = fontSize * 0.16;
              ctx.shadowOffsetY = fontSize * 0.05;
            }
            ctx.fillText(atom.text, x, baseline);
            ctx.restore();
            x += atom.w;
          }
        }
        y += lineH;
      }
    });
  };

  drawParagraphs(layout.rules, layout.fontSize, layout.lineHeight, inkColor, layout.paraGap);
  // Subtle center diamond accent on the flavor divider.
  if (layout.rules.length && layout.flavor.length) {
    const dy = y + layout.dividerGap * 0.5;
    const cx = box.x + box.w / 2;
    ctx.save();
    const g = ctx.createLinearGradient(box.x, dy, box.x + box.w, dy);
    g.addColorStop(0, "transparent");
    g.addColorStop(0.14, dividerColor);
    g.addColorStop(0.86, dividerColor);
    g.addColorStop(1, "transparent");
    ctx.strokeStyle = g;
    ctx.lineWidth = Math.max(1, layout.fontSize * 0.055);
    ctx.beginPath();
    ctx.moveTo(box.x + box.w * 0.05, dy);
    ctx.lineTo(box.x + box.w * 0.95, dy);
    ctx.stroke();
    const dr = Math.max(1.5, layout.fontSize * 0.14);
    ctx.beginPath();
    ctx.moveTo(cx, dy - dr);
    ctx.lineTo(cx + dr * 1.15, dy);
    ctx.lineTo(cx, dy + dr);
    ctx.lineTo(cx - dr * 1.15, dy);
    ctx.closePath();
    ctx.fillStyle = dividerColor;
    ctx.fill();
    ctx.restore();
    y += layout.dividerGap;
  }
  drawParagraphs(layout.flavor, layout.fontSize * 0.94, layout.lineHeight * 0.94, flavorColor, layout.paraGap * 0.7);
  ctx.restore();
}

// ── ornaments: legendary crown, rarity diamond, P/T & loyalty shields ───────

function drawLegendaryCrown(
  ctx: CanvasRenderingContext2D,
  cx: number,
  topY: number,
  barW: number,
  barH: number,
  pal: ColorPalette,
  dual: [ManaLetter, ManaLetter] | null,
  gothic: boolean,
) {
  ctx.save();
  const half = barW * 0.5;
  const stroke = pinlineStroke(ctx, cx - half, barW, pal, dual);
  const crestH = barH * (gothic ? 0.44 : 0.35);
  // Subtle sculpted wings flanking the top edge of the title bar.
  ctx.beginPath();
  ctx.moveTo(cx - half * 0.94, topY + barH * 0.14);
  ctx.lineTo(cx - half * 0.86, topY - crestH * 0.45);
  ctx.lineTo(cx - half * 0.72, topY - crestH * 0.12);
  ctx.lineTo(cx - half * 0.14, topY - crestH * 0.12);
  ctx.lineTo(cx, topY - crestH);
  ctx.lineTo(cx + half * 0.14, topY - crestH * 0.12);
  ctx.lineTo(cx + half * 0.72, topY - crestH * 0.12);
  ctx.lineTo(cx + half * 0.86, topY - crestH * 0.45);
  ctx.lineTo(cx + half * 0.94, topY + barH * 0.14);
  ctx.closePath();
  ctx.fillStyle = "rgba(10, 11, 14, 0.84)";
  ctx.fill();
  ctx.strokeStyle = stroke;
  ctx.lineWidth = Math.max(1, barH * 0.085);
  ctx.stroke();

  // Center jewel point.
  const j = crestH * 0.34;
  ctx.beginPath();
  ctx.moveTo(cx, topY - crestH * 0.78);
  ctx.lineTo(cx + j * 0.7, topY - crestH * 0.35);
  ctx.lineTo(cx, topY - crestH * 0.04);
  ctx.lineTo(cx - j * 0.7, topY - crestH * 0.35);
  ctx.closePath();
  ctx.fillStyle = pal.pinlineHi;
  ctx.fill();
  ctx.restore();
}

function drawRarityGem(ctx: CanvasRenderingContext2D, rarity: CustomRarity, cx: number, cy: number, r: number) {
  if (rarity === "none") return;
  const c = RARITY_COLORS[rarity];
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx + r * 0.88, cy);
  ctx.lineTo(cx, cy + r);
  ctx.lineTo(cx - r * 0.88, cy);
  ctx.closePath();
  const g = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
  g.addColorStop(0, c.hi);
  g.addColorStop(0.55, c.fill);
  g.addColorStop(1, c.stroke);
  ctx.fillStyle = g;
  ctx.fill();
  ctx.strokeStyle = c.stroke;
  ctx.lineWidth = Math.max(0.8, r * 0.16);
  ctx.stroke();
  ctx.restore();
}

function drawFittedText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxW: number, fontWeight: string, maxPx: number, minPx: number, family: string, align: CanvasTextAlign = "left") {
  let px = maxPx;
  ctx.font = `${fontWeight} ${px}px ${family}`;
  const measured = ctx.measureText(text).width;
  if (measured > maxW && measured > 0) {
    px = Math.max(minPx, px * (maxW / measured));
    ctx.font = `${fontWeight} ${px}px ${family}`;
  }
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, y, maxW);
}

// ── main render entry point ─────────────────────────────────────────────────

export interface CustomRenderOptions {
  /** Output resolution in DPI (150 for thumbnails, 300 for studio, 600 for zoom, 1200 for print). */
  dpi?: number;
  /** Physical card size in mm (defaults to standard Magic 63 × 88 mm). */
  cardW?: number;
  cardH?: number;
  /** Bleed added on each side in mm (0 for trimmed card, 3.175 for MPC/Silhouette bleed, up to 10 mm for outer back bleed). */
  bleedMm?: number;
  /** Draw subtle dashed trim guide and rounded card corner preview (used in the studio bleed toggle). */
  showGuides?: boolean;
  /** Optional custom art resolver (used by tests & headless batch renderers). */
  resolveArt?: ArtResolver;
  /** Throw if a selected artwork source (upload or Scryfall) cannot be loaded instead of drawing a placeholder. */
  strictArt?: boolean;
  /** Throw if rules/flavor text overflows the text box even at minimum font size (used by print/PNG exports). */
  strictText?: boolean;
  /** Optional callback reporting layout metrics (actual bleed and whether rules/flavor text overflowed). */
  onMetrics?: (metrics: { overflowed: boolean; bleedMm: number }) => void;
}

/** Collect every mana/card symbol code referenced anywhere in the spec so we preload them in parallel. */
function collectSymbols(spec: CustomCardSpec, rules: RichParagraph[], flavor: RichParagraph[], landSymbol: ManaLetter | "C"): string[] {
  const out = new Set<string>(parseManaTokens(spec.manaCost));
  for (const p of [...rules, ...flavor]) {
    for (const r of p.runs) {
      if (r.kind === "symbol") out.add(r.code);
    }
  }
  if (spec.frame === "fullart-land") out.add(landSymbol);
  return [...out];
}

/** Render a custom proxy card onto an HTMLCanvasElement at the exact physical size and DPI. */
export async function renderCustomCardCanvas(rawSpec: CustomCardSpec, opts: CustomRenderOptions = {}): Promise<HTMLCanvasElement> {
  const spec = cleanCustomCardSpec(rawSpec);
  const dpi = Math.max(72, Math.min(1200, opts.dpi ?? 300));
  const cardW = opts.cardW ?? 63;
  const cardH = opts.cardH ?? 88;
  const bleed = Math.max(0, Math.min(10, opts.bleedMm ?? 0));
  const pxmm = dpi / 25.4;

  const canvasW = Math.max(1, Math.round((cardW + 2 * bleed) * pxmm));
  const canvasH = Math.max(1, Math.round((cardH + 2 * bleed) * pxmm));
  const canvas = document.createElement("canvas");
  canvas.width = canvasW;
  canvas.height = canvasH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;

  // Scale coordinates so 1 unit == 1 mm relative to the trimmed card's top-left corner (0, 0).
  // Canvas covers [-bleed, cardW + bleed] × [-bleed, cardH + bleed].
  const { scheme, dual, isLegendary, landSymbol } = resolveFrameColor(spec);
  const pal = PALETTES[scheme];
  const fonts = fontsFor(spec.fontStyle);
  const rulesParas = parseRichText(spec.rulesText, false);
  const flavorParas = parseRichText(spec.flavorText, true);
  const manaTokens = parseManaTokens(spec.manaCost);
  const neededSymbols = collectSymbols(spec, rulesParas, flavorParas, landSymbol);

  const [, art, symbolPairs] = await Promise.all([
    ensureFontsLoaded(),
    resolveArtwork(spec.art, opts.resolveArt),
    Promise.all(neededSymbols.map(async (code) => [code, await getSymbolImage(code)] as const)),
  ]);
  const symbols = new Map<string, HTMLImageElement | null>(symbolPairs);

  if (opts.strictArt && spec.art.src !== "none" && !art) {
    canvas.width = 0;
    canvas.height = 0;
    throw new Error(
      spec.art.src === "upload"
        ? `Artwork for "${spec.name}" isn't in this browser. Import its .yama.zip pack in Custom cards or re-upload the art before exporting.`
        : `Couldn't load Scryfall artwork for "${spec.name}". Check your connection and try again.`,
    );
  }

  let overflowed = false;
  try {
    // Work in exact pixels mapped through mm helpers so canvas text rendering stays crisp at every DPI.
    const u = (mm: number) => mm * pxmm;
    const ox = u(bleed);
    const oy = u(bleed);
    const W = u(cardW);
    const H = u(cardH);

    // Base black bleed ground (clean edge for modern/showcase/extended bottom).
    ctx.fillStyle = "#0a0b0d";
    ctx.fillRect(0, 0, canvasW, canvasH);

    const isFullBleedArt = spec.frame === "borderless" || spec.frame === "fullart-land";
    const isExtended = spec.frame === "extended";
    const isModern = spec.frame === "modern";
    const isShowcase = spec.frame === "showcase";

    // ── 1. Outer border, frame body, and artwork placement ─────────────────
    const borderMm = 2.65;
    const innerX = ox + u(borderMm);
    const innerY = oy + u(borderMm);
    const innerW = W - u(borderMm * 2);
    const innerH = H - u(borderMm * 2);

    if (isFullBleedArt) {
      drawArtworkInBox(ctx, art, { x: 0, y: 0, w: canvasW, h: canvasH }, spec.artTransform, pal, dual, { x: ox, y: oy, w: W, h: H });
      // Subtle edge readability washes anchored to the trimmed card edges so bleed never shifts tones.
      const topWash = ctx.createLinearGradient(0, oy, 0, oy + u(19));
      topWash.addColorStop(0, "rgba(6, 7, 10, 0.56)");
      topWash.addColorStop(1, "rgba(6, 7, 10, 0)");
      ctx.fillStyle = topWash;
      ctx.fillRect(0, 0, canvasW, oy + u(19));

      const botWash = ctx.createLinearGradient(0, oy + H - u(32), 0, oy + H);
      botWash.addColorStop(0, "rgba(6, 7, 10, 0)");
      botWash.addColorStop(0.55, "rgba(6, 7, 10, 0.42)");
      botWash.addColorStop(1, "rgba(6, 7, 10, 0.82)");
      ctx.fillStyle = botWash;
      ctx.fillRect(0, oy + H - u(32), canvasW, canvasH - (oy + H - u(32)));
    } else if (isExtended) {
      // Top 62% full-bleed edge-to-edge art; bottom 42% fades smoothly into classic framed base.
      const artBottomY = oy + H * 0.62;
      drawArtworkInBox(ctx, art, { x: 0, y: 0, w: canvasW, h: artBottomY }, spec.artTransform, pal, dual, { x: ox, y: oy, w: W, h: H * 0.62 });
      // Bottom black border area & frame transition.
      const fade = ctx.createLinearGradient(0, oy + H * 0.5, 0, oy + H * 0.62);
      fade.addColorStop(0, "rgba(10, 11, 13, 0)");
      fade.addColorStop(1, "#0a0b0d");
      ctx.fillStyle = fade;
      ctx.fillRect(0, oy + H * 0.5, canvasW, H * 0.14);
      // Subtle frame strip behind bottom text box.
      ctx.save();
      roundRectPath(ctx, innerX, oy + u(49.5), innerW, H - u(54.8), u(1.8));
      ctx.fillStyle = frameFill(ctx, innerX, oy + u(49.5), innerW, H - u(54.8), pal, dual);
      ctx.fill();
      ctx.restore();
    } else if (isModern) {
      // Classic shaded M15 card body inside crisp black border.
      ctx.save();
      roundRectPath(ctx, innerX, innerY, innerW, innerH - u(2.8), u(2.2));
      ctx.fillStyle = frameFill(ctx, innerX, innerY, innerW, innerH - u(2.8), pal, dual);
      ctx.fill();
      // Subtle inner sheen along top of frame body.
      const sheen = ctx.createLinearGradient(innerX, innerY, innerX, innerY + innerH);
      sheen.addColorStop(0, "rgba(255,255,255,0.16)");
      sheen.addColorStop(0.25, "rgba(255,255,255,0.03)");
      sheen.addColorStop(0.85, "rgba(0,0,0,0.06)");
      sheen.addColorStop(1, "rgba(0,0,0,0.28)");
      ctx.fillStyle = sheen;
      ctx.fill();
      ctx.strokeStyle = "rgba(0,0,0,0.45)";
      ctx.lineWidth = u(0.35);
      ctx.stroke();
      ctx.restore();
    } else if (isShowcase) {
      // Dark Grimoire / Gothic Showcase: dark obsidian border + full-bleed art behind gothic pinline cage!
      drawArtworkInBox(ctx, art, { x: innerX, y: innerY, w: innerW, h: innerH - u(3.2) }, spec.artTransform, pal, dual);
      // Gothic dark vignette around edges of the art window so etched iron pinlines pop.
      const vig = ctx.createRadialGradient(ox + W / 2, oy + H * 0.37, W * 0.24, ox + W / 2, oy + H * 0.48, H * 0.65);
      vig.addColorStop(0, "rgba(0,0,0,0)");
      vig.addColorStop(0.7, "rgba(8,9,12,0.34)");
      vig.addColorStop(1, "rgba(6,7,10,0.82)");
      ctx.fillStyle = vig;
      ctx.fillRect(innerX, innerY, innerW, innerH - u(3.2));

      // Double-etched gothic outer cage.
      ctx.save();
      chamferRectPath(ctx, innerX, innerY, innerW, innerH - u(3.2), u(2.6));
      ctx.strokeStyle = pinlineStroke(ctx, innerX, innerW, pal, dual);
      ctx.lineWidth = u(0.45);
      ctx.stroke();
      chamferRectPath(ctx, innerX + u(0.85), innerY + u(0.85), innerW - u(1.7), innerH - u(4.9), u(2.0));
      ctx.strokeStyle = "rgba(255,255,255,0.16)";
      ctx.lineWidth = u(0.2);
      ctx.stroke();
      ctx.restore();
    }

    // ── 2. Full-Art Land layout (dedicated clean path) ─────────────────────
    if (spec.frame === "fullart-land") {
      const barX = ox + u(4.0);
      const barW = W - u(8.0);
      const titleY = oy + u(4.2);
      const titleH = u(5.6);

      if (isLegendary) {
        drawLegendaryCrown(ctx, ox + W / 2, titleY, barW, titleH, pal, dual, false);
      }

      // Floating translucent title bar.
      ctx.save();
      roundRectPath(ctx, barX, titleY, barW, titleH, u(1.6));
      ctx.fillStyle = `rgba(${pal.darkTint}, ${Math.min(0.86, spec.textBoxOpacity)})`;
      ctx.fill();
      ctx.strokeStyle = pinlineStroke(ctx, barX, barW, pal, dual);
      ctx.lineWidth = u(0.42);
      ctx.stroke();
      ctx.fillStyle = "#f7f3ea";
      ctx.shadowColor = "rgba(0,0,0,0.75)";
      ctx.shadowBlur = u(0.5);
      drawFittedText(ctx, spec.name, barX + u(2.4), titleY + titleH * 0.52, barW - u(4.8), "700", u(3.15), u(2.0), fonts.title);
      ctx.restore();

      // Optional Godzilla nickname plate under title.
      if (spec.realName) {
        const nickW = barW * 0.84;
        const nickX = ox + (W - nickW) / 2;
        const nickY = titleY + titleH + u(0.35);
        const nickH = u(3.5);
        ctx.save();
        roundRectPath(ctx, nickX, nickY, nickW, nickH, [0, 0, u(1.2), u(1.2)]);
        ctx.fillStyle = "rgba(10, 11, 14, 0.84)";
        ctx.fill();
        ctx.strokeStyle = pinlineStroke(ctx, nickX, nickW, pal, dual);
        ctx.lineWidth = u(0.32);
        ctx.stroke();
        ctx.fillStyle = "#e5dfd2";
        drawFittedText(ctx, spec.realName, ox + W / 2, nickY + nickH * 0.53, nickW - u(3.2), "italic 600", u(2.25), u(1.5), fonts.body, "center");
        ctx.restore();
      }

      // Bottom type bar + centered luminous mana emblem medallion.
      const typeY = oy + H - u(13.6);
      const typeH = u(5.0);
      ctx.save();
      roundRectPath(ctx, barX, typeY, barW, typeH, u(1.5));
      ctx.fillStyle = `rgba(${pal.darkTint}, ${Math.min(0.86, spec.textBoxOpacity)})`;
      ctx.fill();
      ctx.strokeStyle = pinlineStroke(ctx, barX, barW, pal, dual);
      ctx.lineWidth = u(0.4);
      ctx.stroke();
      ctx.fillStyle = "#f2ede2";
      drawFittedText(ctx, spec.typeLine || "Basic Land", barX + u(2.2), typeY + typeH * 0.53, barW - u(10), "600", u(2.45), u(1.6), fonts.title);
      drawRarityGem(ctx, spec.rarity, barX + barW - u(3.0), typeY + typeH * 0.5, u(1.35));
      ctx.restore();

      // Mana emblem centered above type bar.
      const medR = u(5.4);
      const medCx = ox + W / 2;
      const medCy = typeY - medR - u(1.5);
      ctx.save();
      ctx.beginPath();
      ctx.arc(medCx, medCy, medR, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(${pal.darkTint}, 0.82)`;
      ctx.fill();
      ctx.strokeStyle = pinlineStroke(ctx, medCx - medR, medR * 2, pal, dual);
      ctx.lineWidth = u(0.5);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(medCx, medCy, medR * 0.85, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(255,255,255,0.2)";
      ctx.lineWidth = u(0.2);
      ctx.stroke();
      const symD = medR * 1.28;
      drawManaSymbol(ctx, landSymbol, symbols.get(landSymbol) ?? null, medCx - symD / 2, medCy - symD / 2, symD, true);
      ctx.restore();

      drawFooter(ctx, spec, ox, oy, W, H, u, fonts.meta);
      if (opts.showGuides) drawBleedGuides(ctx, ox, oy, W, H, u);
      opts.onMetrics?.({ overflowed: false, bleedMm: bleed });
      return canvas;
    }

    // ── 3. Standard / Borderless / Showcase / Extended shared layout metrics ──
    const barX = ox + u(isModern ? 4.3 : isShowcase ? 4.6 : 3.9);
    const barW = W - (barX - ox) * 2;
    const titleY = oy + u(isModern ? 4.3 : isShowcase ? 4.9 : isLegendary ? 4.5 : 4.1);
    const titleH = u(5.5);

    if (isLegendary) {
      drawLegendaryCrown(ctx, ox + W / 2, titleY, barW, titleH, pal, dual, isShowcase);
    }

    // Modern framed artwork window (drawn before nickname plate so nickname can overlap top of art cleanly!).
    const hasNickname = !!spec.realName;
    const nickH = hasNickname ? u(3.55) : 0;
    const nickY = titleY + titleH + u(0.25);

    if (isModern) {
      const artX = barX + u(0.35);
      const artY = titleY + titleH + u(0.75);
      const artW = barW - u(0.7);
      const artH = u(38.8);
      drawArtworkInBox(ctx, art, { x: artX, y: artY, w: artW, h: artH }, spec.artTransform, pal, dual);
      ctx.save();
      ctx.strokeStyle = pinlineStroke(ctx, artX, artW, pal, dual);
      ctx.lineWidth = u(0.45);
      ctx.strokeRect(artX, artY, artW, artH);
      ctx.strokeStyle = "rgba(0,0,0,0.55)";
      ctx.lineWidth = u(0.22);
      ctx.strokeRect(artX + u(0.25), artY + u(0.25), artW - u(0.5), artH - u(0.5));
      ctx.restore();
    }

    // ── 4. Title bar + Mana cost symbols ───────────────────────────────────
    const darkChrome = !isModern;
    ctx.save();
    if (isShowcase) chamferRectPath(ctx, barX, titleY, barW, titleH, u(1.3));
    else roundRectPath(ctx, barX, titleY, barW, titleH, u(1.5));
    ctx.fillStyle = isModern ? pal.modernBar : `rgba(${pal.darkTint}, ${Math.min(0.92, spec.textBoxOpacity + 0.08)})`;
    ctx.fill();
    ctx.strokeStyle = pinlineStroke(ctx, barX, barW, pal, dual);
    ctx.lineWidth = u(isShowcase ? 0.48 : 0.42);
    ctx.stroke();

    // Draw mana symbols right-aligned inside title bar.
    const symSize = u(3.25);
    const symGap = u(0.42);
    let manaBlockW = 0;
    if (manaTokens.length > 0) {
      const totalManaW = manaTokens.length * symSize + (manaTokens.length - 1) * symGap;
      const startX = barX + barW - u(1.8) - totalManaW;
      const symY = titleY + (titleH - symSize) / 2;
      manaTokens.forEach((tok, idx) => {
        drawManaSymbol(ctx, tok, symbols.get(tok) ?? null, startX + idx * (symSize + symGap), symY, symSize, true);
      });
      manaBlockW = totalManaW + u(2.2);
    }

    ctx.fillStyle = darkChrome ? "#f7f3ea" : "#141210";
    if (darkChrome) {
      ctx.shadowColor = "rgba(0,0,0,0.75)";
      ctx.shadowBlur = u(0.45);
    }
    const titlePadL = u(2.1);
    const titleMaxW = Math.max(u(10), barW - titlePadL - manaBlockW - u(1.6));
    drawFittedText(ctx, spec.name, barX + titlePadL, titleY + titleH * 0.52, titleMaxW, "700", u(3.05), u(1.85), fonts.title);
    ctx.restore();

    // ── 5. Godzilla / Universes Beyond Nickname Plate ──────────────────────
    if (hasNickname && spec.realName) {
      const nickW = barW * 0.86;
      const nickX = ox + (W - nickW) / 2;
      ctx.save();
      if (isShowcase) chamferRectPath(ctx, nickX, nickY, nickW, nickH, u(0.9));
      else roundRectPath(ctx, nickX, nickY, nickW, nickH, [u(0.3), u(0.3), u(1.3), u(1.3)]);
      ctx.fillStyle = isModern ? "rgba(22, 20, 18, 0.9)" : `rgba(8, 9, 12, ${Math.min(0.94, spec.textBoxOpacity + 0.12)})`;
      ctx.fill();
      ctx.strokeStyle = pinlineStroke(ctx, nickX, nickW, pal, dual);
      ctx.lineWidth = u(0.34);
      ctx.stroke();
      ctx.fillStyle = "#ece6d9";
      drawFittedText(ctx, spec.realName, ox + W / 2, nickY + nickH * 0.53, nickW - u(3.2), "italic 600", u(2.15), u(1.45), fonts.body, "center");
      ctx.restore();
    }

    // ── 6. Compute Text Box & Type Bar vertical geometry ───────────────────
    const hasPT = !!(spec.power || spec.toughness);
    const hasLoyalty = !hasPT && !!spec.loyalty;
    const footerTopY = oy + H - u(6.4);
    const boxBottomY = footerTopY - u(hasPT || hasLoyalty ? 1.5 : 0.6);
    const typeH = u(4.8);
    const textPadX = u(2.5);
    const textPadY = u(2.1);
    const boxInnerW = barW - textPadX * 2;
    const baseRulesPx = u(2.68) * spec.fontScale;
    const minRulesPx = u(1.55);
    const loyaltyIndentPx = u(6.2);

    // For Modern and Extended, type bar sits at the classic vertical anchor (~49.8 mm).
    // For Borderless and Showcase, the text box adapts smoothly to content length so short cards
    // show off more of the custom artwork while long-text commanders still fit comfortably!
    let boxTopY: number;
    let typeY: number;
    const hasText = rulesParas.length > 0 || flavorParas.length > 0;

    if (isModern || isExtended) {
      typeY = oy + u(49.9);
      boxTopY = typeY + typeH + u(0.55);
    } else {
      const maxBoxH = u(33.5);
      const minBoxH = hasText ? u(14.0) : u(4.0);
      const probe = layoutTextBlock(ctx, rulesParas, flavorParas, boxInnerW, maxBoxH - textPadY * 2, baseRulesPx, minRulesPx, fonts.body, loyaltyIndentPx);
      const idealH = hasText ? Math.min(maxBoxH, Math.max(minBoxH, probe.totalHeight + textPadY * 2 + u(hasPT || hasLoyalty ? 2.6 : 1.0))) : 0;
      boxTopY = boxBottomY - idealH;
      typeY = boxTopY - typeH - u(hasText ? 0.65 : 0);
    }

    // ── 7. Type Line Bar + Rarity Diamond ──────────────────────────────────
    ctx.save();
    if (isShowcase) chamferRectPath(ctx, barX, typeY, barW, typeH, u(1.1));
    else roundRectPath(ctx, barX, typeY, barW, typeH, u(1.35));
    ctx.fillStyle = isModern ? pal.modernBar : `rgba(${pal.darkTint}, ${Math.min(0.92, spec.textBoxOpacity + 0.08)})`;
    ctx.fill();
    ctx.strokeStyle = pinlineStroke(ctx, barX, barW, pal, dual);
    ctx.lineWidth = u(isShowcase ? 0.45 : 0.4);
    ctx.stroke();

    ctx.fillStyle = darkChrome ? "#f4efe5" : "#141210";
    if (darkChrome) {
      ctx.shadowColor = "rgba(0,0,0,0.75)";
      ctx.shadowBlur = u(0.4);
    }
    const raritySpace = spec.rarity !== "none" ? u(5.2) : u(2.0);
    drawFittedText(ctx, spec.typeLine, barX + u(2.1), typeY + typeH * 0.53, barW - u(2.1) - raritySpace, "600", u(2.42), u(1.55), fonts.title);
    drawRarityGem(ctx, spec.rarity, barX + barW - u(2.9), typeY + typeH * 0.5, u(1.35));
    ctx.restore();

    // ── 8. Rules & Flavor Text Box ─────────────────────────────────────────
    const boxH = Math.max(0, boxBottomY - boxTopY);
    // Modern and Extended pin the type bar, so a short custom card size can leave no text box at all.
    const noTextBox = hasText && boxH <= u(2);
    if (noTextBox) overflowed = true;
    if (boxH > u(2)) {
      ctx.save();
      if (isShowcase) chamferRectPath(ctx, barX, boxTopY, barW, boxH, u(1.4));
      else roundRectPath(ctx, barX, boxTopY, barW, boxH, u(1.2));
      if (isModern) {
        ctx.fillStyle = pal.modernBox;
      } else if (isExtended) {
        ctx.fillStyle = `rgba(${pal.darkTint}, ${Math.min(0.95, spec.textBoxOpacity + 0.1)})`;
      } else {
        ctx.fillStyle = `rgba(${pal.darkTint}, ${spec.textBoxOpacity})`;
      }
      ctx.fill();
      ctx.strokeStyle = pinlineStroke(ctx, barX, barW, pal, dual);
      ctx.lineWidth = u(isShowcase ? 0.45 : 0.4);
      ctx.stroke();
      if (isShowcase) {
        chamferRectPath(ctx, barX + u(0.7), boxTopY + u(0.7), barW - u(1.4), boxH - u(1.4), u(0.9));
        ctx.strokeStyle = "rgba(255,255,255,0.12)";
        ctx.lineWidth = u(0.18);
        ctx.stroke();
      }
      ctx.restore();

      if (hasText) {
        const innerPadBottom = textPadY + (hasPT || hasLoyalty ? u(1.4) : 0);
        const availH = Math.max(u(4), boxH - textPadY - innerPadBottom);
        const layout = layoutTextBlock(ctx, rulesParas, flavorParas, boxInnerW, availH, baseRulesPx, minRulesPx, fonts.body, loyaltyIndentPx);
        overflowed = layout.totalHeight > availH + 0.5 || layout.widthOverflow;
        const useLightInk = !isModern;
        drawTextBlock(
          ctx,
          layout,
          { x: barX + textPadX, y: boxTopY + textPadY, w: boxInnerW, h: availH },
          fonts.body,
          useLightInk ? "#f6f2e8" : "#151311",
          useLightInk ? "#ddd6c7" : "#3a352e",
          useLightInk ? "rgba(235, 224, 198, 0.52)" : "rgba(40, 34, 24, 0.45)",
          symbols,
          loyaltyIndentPx,
          useLightInk,
        );
      }
    }

    // ── 9. Power / Toughness Box or Planeswalker Loyalty Shield ────────────
    if (hasPT) {
      const ptText = `${spec.power ?? "0"}/${spec.toughness ?? "0"}`;
      const ptW = u(Math.max(10.6, 5.8 + ptText.length * 1.45));
      const ptH = u(5.2);
      const ptX = barX + barW - ptW + u(0.6);
      const ptY = boxBottomY - ptH * 0.62;
      ctx.save();
      if (isShowcase) chamferRectPath(ctx, ptX, ptY, ptW, ptH, u(1.1));
      else roundRectPath(ctx, ptX, ptY, ptW, ptH, u(1.4));
      ctx.shadowColor = "rgba(0,0,0,0.55)";
      ctx.shadowBlur = u(0.9);
      ctx.shadowOffsetY = u(0.35);
      ctx.fillStyle = isModern ? pal.modernBar : `rgba(${pal.darkTint}, 0.96)`;
      ctx.fill();
      ctx.shadowColor = "transparent";
      ctx.strokeStyle = pinlineStroke(ctx, ptX, ptW, pal, dual);
      ctx.lineWidth = u(0.5);
      ctx.stroke();
      ctx.fillStyle = isModern ? "#141210" : "#faf6ed";
      drawFittedText(ctx, ptText, ptX + ptW / 2, ptY + ptH * 0.53, ptW - u(2.0), "700", u(3.25), u(2.0), fonts.title, "center");
      ctx.restore();
    } else if (hasLoyalty && spec.loyalty) {
      const lw = u(9.2);
      const lh = u(6.4);
      const lx = barX + barW - lw + u(0.5);
      const ly = boxBottomY - lh * 0.65;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(lx + lw * 0.1, ly);
      ctx.lineTo(lx + lw * 0.9, ly);
      ctx.lineTo(lx + lw, ly + lh * 0.56);
      ctx.lineTo(lx + lw / 2, ly + lh);
      ctx.lineTo(lx, ly + lh * 0.56);
      ctx.closePath();
      ctx.fillStyle = "#111216";
      ctx.fill();
      ctx.strokeStyle = pinlineStroke(ctx, lx, lw, pal, dual);
      ctx.lineWidth = u(0.5);
      ctx.stroke();
      ctx.fillStyle = "#faf6ed";
      drawFittedText(ctx, spec.loyalty, lx + lw / 2, ly + lh * 0.46, lw - u(2.0), "700", u(3.2), u(1.9), fonts.title, "center");
      ctx.restore();
    }

    // ── 10. Collector / Artist / Proxy Footer (cleanly inside safe trim) ───
    drawFooter(ctx, spec, ox, oy, W, H, u, fonts.meta);

    if (opts.showGuides) {
      drawBleedGuides(ctx, ox, oy, W, H, u);
    }

    opts.onMetrics?.({ overflowed, bleedMm: bleed });
    if (opts.strictText && overflowed) {
      canvas.width = 0;
      canvas.height = 0;
      if (noTextBox) throw new Error(`"${spec.name}" has no room for its text at this card size. Use the Borderless frame or a taller card.`);
      throw new Error(`Rules or flavor text on "${spec.name}" overflows the text box. Shorten the text or lower Text size in Custom cards before exporting.`);
    }

    return canvas;
  } finally {
    art?.close?.();
  }
}

function drawFooter(
  ctx: CanvasRenderingContext2D,
  spec: CustomCardSpec,
  ox: number,
  oy: number,
  W: number,
  H: number,
  u: (mm: number) => number,
  metaFont: string,
) {
  const leftParts = [spec.setCode?.toUpperCase(), spec.collectorNumber, spec.artist ? `Art: ${spec.artist}` : null].filter(Boolean);
  const left = leftParts.join(" · ");
  const right = spec.footerNote ?? "";
  if (!left && !right) return;
  const y = oy + H - u(3.35);
  const pad = u(4.2);
  ctx.save();
  ctx.font = `600 ${u(1.48)}px ${metaFont}`;
  ctx.fillStyle = "rgba(232, 228, 220, 0.86)";
  ctx.shadowColor = "rgba(0,0,0,0.85)";
  ctx.shadowBlur = u(0.45);
  ctx.textBaseline = "middle";
  if (left) {
    ctx.textAlign = "left";
    ctx.fillText(left, ox + pad, y, right ? W * 0.62 : W - pad * 2);
  }
  if (right) {
    ctx.textAlign = "right";
    ctx.fillText(right, ox + W - pad, y, W * 0.36);
  }
  ctx.restore();
}

function drawBleedGuides(ctx: CanvasRenderingContext2D, ox: number, oy: number, W: number, H: number, u: (mm: number) => number) {
  ctx.save();
  // Trim cut line (63 × 88 mm with 3 mm rounded corners).
  roundRectPath(ctx, ox, oy, W, H, u(3.0));
  ctx.strokeStyle = "rgba(240, 180, 90, 0.9)";
  ctx.lineWidth = Math.max(1.2, u(0.22));
  ctx.setLineDash([u(1.4), u(1.0)]);
  ctx.stroke();
  ctx.restore();
}

/** Render a custom card to a PNG or JPEG Blob, releasing the canvas immediately afterward. */
export async function renderCustomCardBlob(
  spec: CustomCardSpec,
  opts: CustomRenderOptions & { format?: "image/png" | "image/jpeg"; quality?: number } = {},
): Promise<Blob> {
  const canvas = await renderCustomCardCanvas(spec, opts);
  const format = opts.format ?? "image/png";
  const quality = opts.quality ?? 0.96;
  try {
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("The browser couldn't render that custom card. Try a lower resolution."))),
        format,
        quality,
      );
    });
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
