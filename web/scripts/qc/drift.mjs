// How far each stylesheet is from the scales in design/tokens.md: spacing between the steps,
// corners written as a number instead of a token, and colors written out. design/system/drift.json
// holds today's counts, and they only go down (qc.test.mjs). `npm run qc -- drift` shows them,
// and `--lower` writes them down after some are fixed.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO } from "./pages.mjs";

const DRIFT = "design/system/drift.json";
export const KINDS = { spacing: "spacing off the scale", corners: "corners without a token", colors: "colors without a token" };
/** The steps of design/tokens.md, with the small ones inside a control (3 px is the segmented
 *  track's) and the large ones between regions, as `npm run polish` measures (SPACING_SCALE there). */
const SCALE = new Set([0, 1, 2, 3, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48, 56, 64]);

/** A solid color written out: #hex, rgb(1 2 3), hsl(…) without an opacity, or a common name. */
const COLOR = /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\((?![^)]*(?:\/|,[^,)]*,[^,)]*,))[^)]*\)|(?<![\w-])(?:white|black|gray|grey|red|green|blue|orange|yellow|gold|silver)(?![\w-])/gi;

/** Each value off the scales in a stylesheet, as {kind, line, text}. */
export function offScale(css) {
  // Comments blanked, line breaks kept, so a line number is the file's own.
  const text = css.replace(/\/\*[^]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
  const found = [];
  const add = (kind, at, what) => found.push({ kind, line: text.slice(0, at).split("\n").length, text: what.replace(/\s+/g, " ").trim() });
  for (const m of text.matchAll(/(?<![\w-])([\w-]+)\s*:\s*([^;{}]+)/g)) {
    const [all, prop, value] = m;
    // A custom property is where a value gets its name.
    if (prop.startsWith("--")) continue;
    if (/^(padding|margin|gap|row-gap|column-gap)(-|$)/.test(prop)) {
      const off = [...value.matchAll(/(?<![\w.])(\d*\.?\d+)(px|rem)\b/g)].map((v) => Number(v[1]) * (v[2] === "rem" ? 16 : 1)).filter((v) => v < 64 && !SCALE.has(v));
      off.forEach(() => add("spacing", m.index, all));
    }
    // 4 px and under is a bar or a check mark's own shape.
    if (/^border-(.+-)?radius$/.test(prop)) {
      const off = [...value.matchAll(/(?<![\w.])(\d*\.?\d+)(px|rem)\b/g)].filter((v) => Number(v[1]) * (v[2] === "rem" ? 16 : 1) > 4);
      if (off.length) add("corners", m.index, all);
    }
    // A mask's color is never seen, and one with an opacity is a wash or a shadow over something.
    if (!prop.includes("mask")) [...value.replace(/url\([^)]*\)/g, "").matchAll(COLOR)].forEach(() => add("colors", m.index, all));
  }
  return found;
}

/** Every stylesheet of the app but the online board's, which has its own stream of work. */
export function drift(root = REPO) {
  const under = (dir) =>
    readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? under(`${dir}/${e.name}`) : e.name.endsWith(".css") ? [`${dir}/${e.name}`] : []));
  return Object.fromEntries(
    under("web/src")
      .filter((f) => f !== "web/src/play/board.css")
      .sort()
      .map((f) => [f, offScale(readFileSync(join(root, f), "utf8"))]),
  );
}

export const allowed = (root = REPO) => JSON.parse(readFileSync(join(root, DRIFT), "utf8"));

const countOf = (found, kind) => found.filter((f) => f.kind === kind).length;

/** What has more than its count, in words. */
export function tooMuch(now, most) {
  const over = [];
  for (const [file, found] of Object.entries(now))
    for (const kind of Object.keys(KINDS)) {
      const n = countOf(found, kind);
      const max = most[file]?.[kind] ?? 0;
      if (n > max) over.push(`${file}: ${n} ${KINDS[kind]}, ${max} allowed: ${found.filter((f) => f.kind === kind).map((f) => `line ${f.line} (${f.text})`).join("; ")}`);
    }
  return over;
}

/** Writes the counts down. A count never goes up here: a new one is fixed, not allowed. */
export function lower(root = REPO, start = false) {
  const most = start ? null : allowed(root);
  const next = {};
  for (const [file, found] of Object.entries(drift(root))) {
    const row = {};
    for (const kind of Object.keys(KINDS)) {
      const n = most ? Math.min(countOf(found, kind), most[file]?.[kind] ?? 0) : countOf(found, kind);
      if (n) row[kind] = n;
    }
    if (Object.keys(row).length) next[file] = row;
  }
  writeFileSync(join(root, DRIFT), `{\n${Object.entries(next).map(([f, row]) => `  ${JSON.stringify(f)}: ${JSON.stringify(row)}`).join(",\n")}\n}\n`);
  return next;
}
