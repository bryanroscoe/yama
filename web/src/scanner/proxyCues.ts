// A proxy in a pile of real cards (docs/plans/proxy-scanning.md, stage 3). Scanning with the finish
// at Regular, the collector line can say a card is likely a proxy: it reads "NOT FOR SALE", "PROXY"
// or "PLAYTEST", or it reads, exactly, the set and number of a real printing of another card or
// another artwork than the art found. The scanner then asks ("This might be a proxy", with "File as
// a proxy"), never files it as one by itself: real promos carry some of those stamps too.

import { printedSets } from "./evidence";

export type ProxyCue =
  /** The line reads one of the stamps proxies carry. */
  | { kind: "stamp"; text: string }
  /** The line names a real printing of another card, or another artwork of this one. */
  | { kind: "line"; set: string; number: string; name: string; other: "card" | "art" };

/** The stamps, as the reader may read them (O for 0, I or 1 for L). */
const STAMPS: [RegExp, string][] = [
  [/N[O0]T\s*F[O0]R\s*SA[LI1]E/, "NOT FOR SALE"],
  [/(?:^|[^A-Z])PR[O0]XY(?:[^A-Z]|$)/, "PROXY"],
  [/P[LI1]AYTEST/, "PLAYTEST"],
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

/** The set and number one read shows: the first number on its lines, and each set code printed before a language. */
function claimsOf(read: string): LineClaim[] {
  const lines = read.toUpperCase().split(/\n+/);
  let number: string | null = null;
  for (const line of lines) {
    for (const t of line.split(/\s+/)) {
      const m = NUMBER.exec(t);
      if (m) {
        number = m[1]!;
        break;
      }
    }
    if (number) break;
  }
  if (!number) return [];
  const sets = [...new Set(lines.flatMap((l) => printedSets(l)))];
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

const bare = (n: string) => n.toUpperCase().replace(/^0+(?=.)/, "");

/**
 * The first claim that names a real printing of another card (by `sameCard`), or of this card with
 * another artwork than `art` (when both are known). `printingsOf` loads a set's printings (null for
 * a set Yama doesn't know: no cue).
 */
export async function wrongLine(
  claims: readonly LineClaim[],
  found: { name: string; illustrationId: string | null },
  printingsOf: (set: string) => Promise<readonly ClaimPrinting[] | null>,
  sameCard: (a: string, b: string) => boolean,
): Promise<Extract<ProxyCue, { kind: "line" }> | null> {
  for (const c of claims) {
    const printings = await printingsOf(c.set).catch(() => null);
    const hit = printings?.find((p) => bare(p.collector_number) === bare(c.number) && (p.lang ?? "en") === "en");
    if (!hit) continue;
    if (!sameCard(hit.name, found.name)) return { kind: "line", set: c.set, number: hit.collector_number, name: hit.name, other: "card" };
    const arts = [hit.illustration_id, hit.back_illustration_id].filter((a): a is string => !!a);
    if (found.illustrationId && arts.length > 0 && !arts.includes(found.illustrationId)) return { kind: "line", set: c.set, number: hit.collector_number, name: hit.name, other: "art" };
  }
  return null;
}

/** The cue the collector line's reads give, if any: a stamp first, else a line naming another printing. */
export async function proxyCue(
  reads: readonly string[],
  found: { name: string; illustrationId: string | null },
  printingsOf: (set: string) => Promise<readonly ClaimPrinting[] | null>,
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
 * (two crops agreeing are looked for first): an early exact read must not settle past it.
 */
export async function proxyCues(
  reads: readonly string[],
  found: { name: string; illustrationId: string | null },
  printingsOf: (set: string) => Promise<readonly ClaimPrinting[] | null>,
  sameCard: (a: string, b: string) => boolean,
): Promise<{ stamp: Extract<ProxyCue, { kind: "stamp" }> | null; line: Extract<ProxyCue, { kind: "line" }> | null }> {
  const said = proxyStamp(reads);
  const stamp = said ? { kind: "stamp" as const, text: said } : null;
  const line = (await wrongLine(lineClaims(reads, 2), found, printingsOf, sameCard)) ?? (await wrongLine(lineClaims(reads, 1), found, printingsOf, sameCard));
  return { stamp, line };
}
