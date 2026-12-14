// A proxy in a pile of real cards (docs/plans/proxy-scanning.md, stage 3). Scanning with the finish
// at Regular, the collector line can say a card is likely a proxy: it reads "NOT FOR SALE", "PROXY"
// or "PLAYTEST", or it reads, exactly, the set and number of a real printing of another card or
// another artwork than the art found. The scanner then asks ("This might be a proxy", with "File as
// a proxy"), never files it as one by itself: real promos carry some of those stamps too.

import { printedSets } from "./evidence";
import { LANGS } from "./parse";

export type ProxyCue =
  /** The line reads one of the stamps proxies carry. */
  | { kind: "stamp"; text: string }
  /** The line names a real printing of another card, or another artwork of this one. */
  | { kind: "line"; set: string; number: string; name: string; other: "card" | "art" };

/** The stamps, as the reader may read them (O for 0, I or 1 for L). */
const STAMPS: [RegExp, string][] = [
  [/N[O0]T\s*F[O0]R\s*SA[LI1]E/, "NOT FOR SALE"],
  [/N[O0]T\s*F[O0]R\s*RESA[LI1]E/, "NOT FOR RESALE"],
  [/(?:^|[^A-Z])PR[O0]X(?:Y|IES)(?:[^A-Z]|$)/, "PROXY"],
  [/P[LI1]AYTEST/, "PLAYTEST"],
  [/MPCF[I1L][LI1]{1,2}|MAKEP[LI1]AY[I1L]NGCARDS/, "MPC"],
];

/** The stamp the reads show, if any. */
export function proxyStamp(reads: readonly string[]): string | null {
  for (const read of reads) {
    const text = read.toUpperCase();
    for (const [re, said] of STAMPS) if (re.test(text)) return said;
  }
  return null;
}

/** A set code and collector number the line reads. */
export interface LineClaim {
  set: string;
  number: string;
}

const NUMBER = /^0*(\d{1,4}[A-Z]?)(?:\/\d+)?$/;
const GLUED_NUMBER = /^[CURMSBLTP]0+(\d{1,3}[A-Z]?)$/;
const LEGAL_LINE = /\b(?:WIZARDS?|COAST|LLC|INC|CBS)\b|[©™]/i;
const LEGAL_START = /(?:^|[\s*•·])(?:TM|WIZARDS?|COAST|LLC|INC|CBS)(?:\b|$)|[©™]/i;
const LANG_ALT = Object.keys(LANGS)
  .sort((a, b) => b.length - a.length)
  .join("|");

/** Part of an uppercased line before any set code detected on it, so trailing years or text aren't read as collector numbers. */
function beforeSet(line: string, sets: readonly string[]): string {
  if (sets.length === 0) return line;
  let earliest = -1;
  const note = (idx: number) => {
    if (idx >= 0 && (earliest < 0 || idx < earliest)) earliest = idx;
  };
  for (const raw of sets) {
    const s = raw.toUpperCase();
    const standalone = new RegExp(`(?:^|[^A-Z0-9])(${s})(?![A-Z0-9])`).exec(line);
    if (standalone) note(standalone.index + standalone[0].length - standalone[1]!.length);
    if (new RegExp(`^${s}(?=[EO]?(?:${LANG_ALT}))`).test(line)) note(0);
    for (let k = 1; k < s.length; k += 1) {
      if (k <= 2 && s.length - k <= 2) {
        const split = new RegExp(`(?:^|[^A-Z0-9])(${s.slice(0, k)}[^A-Z0-9]+${s.slice(k)}[^A-Z0-9]+(?:${LANG_ALT})(?![A-Z0-9]))`).exec(line);
        if (split) note(split.index + split[0].length - split[1]!.length);
      }
    }
  }
  return earliest >= 0 ? line.slice(0, earliest) : "";
}

function numberOnLine(line: string, lineSets: readonly string[]): string | null {
  if (LEGAL_LINE.test(line) && lineSets.length === 0) return null;
  const body = beforeSet(line.split(LEGAL_START)[0] ?? "", lineSets);
  for (const t of body.split(/\s+/)) {
    const clean = t.trim();
    if (!clean) continue;
    const m = NUMBER.exec(clean);
    if (m) return m[1]!;
    if (clean.length >= 4) {
      const glued = GLUED_NUMBER.exec(clean);
      if (glued) return glued[1]!;
    }
  }
  return null;
}

/** The set and number one read shows: the first number before legal/set text, and each set code printed before a language. */
function claimsOf(read: string): LineClaim[] {
  const lines = read.toUpperCase().split(/\n+/);
  const perLine = lines.map((l) => printedSets(l));
  let number: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    number = numberOnLine(lines[i]!, perLine[i]!);
    if (number) break;
  }
  if (!number) return [];
  const sets = [...new Set(perLine.flat())];
  return sets.map((set) => ({ set: set.toLowerCase(), number }));
}

/**
 * The set and number the reads agree on: read the same in at least `agree` of them (each read is a
 * crop of the same frame), so one stray read never claims a printing.
 */
export function lineClaims(reads: readonly string[], agree = 2): LineClaim[] {
  const counts = new Map<string, { claim: LineClaim; n: number }>();
  for (const read of reads) {
    for (const c of new Map(claimsOf(read).map((c) => [`${c.set} ${c.number}`, c])).values()) {
      const key = `${c.set} ${c.number}`;
      const had = counts.get(key);
      counts.set(key, { claim: c, n: (had?.n ?? 0) + 1 });
    }
  }
  return [...counts.values()].filter((c) => c.n >= agree).map((c) => c.claim);
}

/** A set's printings, as the set lock loads them (setlock.ts `lockedSet`). */
export interface ClaimPrinting {
  name: string;
  collector_number: string;
  lang?: string;
  illustration_id: string | null;
  back_illustration_id?: string | null;
}

/** Normalise a collector number for comparing (uppercase without leading zeroes). */
export const bareNumber = (n: string) => n.toUpperCase().replace(/^0+(?=.)/, "");

async function inspectClaims(
  claims: readonly LineClaim[],
  found: { name: string; illustrationId: string | null },
  printingsOf: (set: string, number?: string) => Promise<readonly ClaimPrinting[] | null>,
  sameCard: (a: string, b: string) => boolean,
): Promise<{ wrong: Extract<ProxyCue, { kind: "line" }> | null; matchesOwn: boolean }> {
  let wrong: Extract<ProxyCue, { kind: "line" }> | null = null;
  let matchesOwn = false;
  for (const c of claims) {
    const printings = await printingsOf(c.set, c.number).catch(() => null);
    const hit = printings?.find((p) => bareNumber(p.collector_number) === bareNumber(c.number) && (p.lang ?? "en") === "en");
    if (!hit) continue;
    if (!sameCard(hit.name, found.name)) {
      wrong ??= { kind: "line", set: c.set, number: hit.collector_number, name: hit.name, other: "card" };
      continue;
    }
    const arts = [hit.illustration_id, hit.back_illustration_id].filter((a): a is string => !!a);
    if (found.illustrationId && arts.length > 0 && !arts.includes(found.illustrationId)) {
      wrong ??= { kind: "line", set: c.set, number: hit.collector_number, name: hit.name, other: "art" };
      continue;
    }
    matchesOwn = true;
  }
  return { wrong, matchesOwn };
}

/**
 * The first claim that names a real printing of another card (by `sameCard`), or of this card with
 * another artwork than `art` (when both are known). `printingsOf` loads a set's printings (null for
 * a set Yama doesn't know: no cue).
 */
export async function wrongLine(
  claims: readonly LineClaim[],
  found: { name: string; illustrationId: string | null },
  printingsOf: (set: string, number?: string) => Promise<readonly ClaimPrinting[] | null>,
  sameCard: (a: string, b: string) => boolean,
): Promise<Extract<ProxyCue, { kind: "line" }> | null> {
  return (await inspectClaims(claims, found, printingsOf, sameCard)).wrong;
}

/** The cue the collector line's reads give, if any: a stamp first, else a line naming another printing. */
export async function proxyCue(
  reads: readonly string[],
  found: { name: string; illustrationId: string | null },
  printingsOf: (set: string, number?: string) => Promise<readonly ClaimPrinting[] | null>,
  sameCard: (a: string, b: string) => boolean,
): Promise<ProxyCue | null> {
  const stamp = proxyStamp(reads);
  if (stamp) return { kind: "stamp", text: stamp };
  return wrongLine(lineClaims(reads), found, printingsOf, sameCard);
}

/** What the sheet says of a cue. */
export function cueWords(cue: ProxyCue): string {
  if (cue.kind === "stamp") return `Its collector line reads “${cue.text}”.`;
  const at = `${cue.set.toUpperCase()} ${cue.number}`;
  return cue.other === "card" ? `Its collector line reads ${at}, which is ${cue.name}.` : `Its collector line reads ${at}, a printing of ${cue.name} with other art.`;
}

/**
 * What the collector line's reads say, each kind kept apart: a stamp only asks (real promos carry
 * some), while a line naming another card's or artwork's real printing also stops the line settling
 * the printing. The line is checked even when a stamp is read, and one exact crop of it is enough
 * (two crops agreeing are looked for first): an early exact read must not settle past it. An agreed
 * or single-frame read matching the card's own printing keeps a stray crop from claiming otherwise.
 */
export async function proxyCues(
  reads: readonly string[],
  found: { name: string; illustrationId: string | null },
  printingsOf: (set: string, number?: string) => Promise<readonly ClaimPrinting[] | null>,
  sameCard: (a: string, b: string) => boolean,
): Promise<{ stamp: Extract<ProxyCue, { kind: "stamp" }> | null; line: Extract<ProxyCue, { kind: "line" }> | null }> {
  const said = proxyStamp(reads);
  const stamp = said ? { kind: "stamp" as const, text: said } : null;
  const strong = lineClaims(reads, 2);
  const strongRes = await inspectClaims(strong, found, printingsOf, sameCard);
  if (strongRes.wrong) return { stamp, line: strongRes.wrong };
  if (strongRes.matchesOwn) return { stamp, line: null };
  const seen = new Set(strong.map((c) => `${c.set} ${c.number}`));
  const weak = lineClaims(reads, 1).filter((c) => !seen.has(`${c.set} ${c.number}`));
  if (weak.length === 0) return { stamp, line: null };
  const weakRes = await inspectClaims(weak, found, printingsOf, sameCard);
  return { stamp, line: weakRes.matchesOwn ? null : weakRes.wrong };
}
