// Lists in and out of a print project: a pasted deck list, MPC Autofill's order.xml, and the
// project written back out as a list (with each MPC Autofill image's id, so the same pictures come
// back when it's pasted again).
import { isDriveId, MAX_COPIES, MAX_NAME, type PrintCard, type PrintProject } from "./types";

/** One line of a pasted list, as the print builder reads it. */
export interface PrintLine {
  count: number;
  name: string;
  /** A printing named on the line: "(C19) 221". */
  set?: string;
  number?: string;
  /** An MPC Autofill image named on the line: "[mpc:<id>]". */
  mpc?: string;
  /** Its back's MPC Autofill image: "[mpc-back:<id>]". */
  mpcBack?: string;
}

/** Headings a list may have; the cards under Maybeboard or Considering aren't printed. */
const HEADINGS = new Set([
  "commander", "commanders", "deck", "main", "mainboard", "maindeck", "sideboard", "side", "companion", "tokens", "token",
  "creatures", "creature", "lands", "land", "artifacts", "artifact", "enchantments", "enchantment", "instants", "instant",
  "sorceries", "sorcery", "planeswalkers", "planeswalker", "battles", "battle", "other", "spells",
  "maybeboard", "maybe", "considering",
]);
const SKIPPED = new Set(["maybeboard", "maybe", "considering"]);

/**
 * Read a pasted list: `1 Sol Ring`, `1x Sol Ring`, `Sol Ring x2`, a bare name, Arena and
 * Moxfield's `1 Sol Ring (C19) 221 *F*`, and Yama's own `[mpc:<id>]`. Headings and comments are
 * skipped, and so is everything under Maybeboard or Considering.
 */
export function parsePrintList(text: string): PrintLine[] {
  const out: PrintLine[] = [];
  let skipping = false;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    const head = line.replace(/^(?:\/\/|#)+/, "").trim().replace(/:+$/, "").toLowerCase();
    const word = head.split(/[ (]/)[0] ?? "";
    // A heading is the word alone, perhaps with its count: "Sideboard:", "Deck (99)".
    if (/^(?:\/\/|#)/.test(line) || (HEADINGS.has(word) && /^[a-z]+(?:\s*\(\d+\))?$/.test(head))) {
      if (HEADINGS.has(word)) skipping = SKIPPED.has(word);
      continue;
    }
    if (skipping) continue;
    const mpc = /\[mpc:([A-Za-z0-9_-]{20,80})\]/.exec(line)?.[1];
    const mpcBack = /\[mpc-back:([A-Za-z0-9_-]{20,80})\]/.exec(line)?.[1];
    line = line.replace(/\[mpc(?:-back)?:[^\]]*\]/g, "").trim();
    let count = 1;
    const lead = /^(\d{1,4})\s*[xX]?\s+(.*)$/.exec(line);
    if (lead) {
      count = Number(lead[1]);
      line = lead[2]!.trim();
    }
    // A printing: "(SET) number", then foil or other marks.
    let set: string | undefined;
    let number: string | undefined;
    const printing = /\s\(([A-Za-z0-9]{2,6})\)(?:\s+([A-Za-z0-9-★†]+))?/.exec(line);
    let name = line;
    if (printing) {
      set = printing[1]!.toLowerCase();
      number = printing[2];
      name = line.slice(0, printing.index);
    } else {
      const cut = [" *", " #"].map((m) => name.indexOf(m)).filter((i) => i >= 0);
      if (cut.length) name = name.slice(0, Math.min(...cut));
    }
    const trailing = /^(.*?)\s+[xX](\d{1,4})$/.exec(name.trim());
    if (trailing && !lead) {
      name = trailing[1]!;
      count = Number(trailing[2]);
    }
    name = name.trim().slice(0, MAX_NAME);
    if (!name || count < 1) continue;
    const entry: PrintLine = { count: Math.min(count, MAX_COPIES), name };
    if (set) entry.set = set;
    if (number) entry.number = number;
    if (mpc && isDriveId(mpc)) entry.mpc = mpc;
    if (mpcBack && isDriveId(mpcBack)) entry.mpcBack = mpcBack;
    out.push(entry);
  }
  return out;
}

/** The project as a list: one line per card, with its printing or MPC Autofill image when asked. */
export function printListText(p: Pick<PrintProject, "cards">, opts: { images?: boolean } = {}): string {
  return p.cards
    .map((c) => {
      const onlyBack = c.besideFace === "back";
      const onlyFront = c.besideFace === "front";
      const faceName = onlyBack ? (c.backName ?? c.name) : onlyFront && c.backName ? c.name.split(" // ")[0]! : c.name;
      const primary = onlyBack ? c.back : c.front;
      let line = `${c.count} ${faceName}`;
      if (opts.images) {
        if (primary?.src === "scryfall" && primary.set && primary.number) line += ` (${primary.set.toUpperCase()}) ${primary.number}`;
        if (primary?.src === "mpc") line += ` [mpc:${primary.id}]`;
        if (!onlyBack && !onlyFront && c.back?.src === "mpc") line += ` [mpc-back:${c.back.id}]`;
      }
      return line;
    })
    .join("\n");
}

/** What an MPC Autofill order.xml holds, slot by slot. */
export interface MpcXmlOrder {
  /** Each slot's front and back image id, and the name the front was searched by. */
  slots: { front: string; back: string | null; query: string; backQuery: string | null }[];
  cardback: string | null;
}

const tag = (xml: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)?.[1] ?? null;
const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

function xmlCards(block: string | null): { id: string; slots: number[]; query: string }[] {
  if (!block) return [];
  const out: { id: string; slots: number[]; query: string }[] = [];
  for (const m of block.matchAll(/<card>([\s\S]*?)<\/card>/g)) {
    const id = tag(m[1]!, "id")?.trim() ?? "";
    const slots = (tag(m[1]!, "slots") ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .map(Number)
      .filter((x) => Number.isInteger(x) && x >= 0 && x < 5000);
    const query = unescape((tag(m[1]!, "query") ?? tag(m[1]!, "name") ?? "").trim()).replace(/\.(png|jpe?g)$/i, "");
    if (isDriveId(id) && slots.length) out.push({ id, slots, query });
  }
  return out;
}

/** Read MPC Autofill's order.xml (its own editor's, or Yama's). Null when it isn't one. */
export function parseMpcXml(xml: string): MpcXmlOrder | null {
  if (!/<order>/.test(xml)) return null;
  const fronts = xmlCards(tag(xml, "fronts"));
  const backs = xmlCards(tag(xml, "backs"));
  const cardbackRaw = tag(xml, "cardback")?.trim() ?? null;
  const cardback = cardbackRaw && isDriveId(cardbackRaw) ? cardbackRaw : null;
  const size = Math.max(0, ...fronts.flatMap((f) => f.slots.map((s) => s + 1)));
  const slots: MpcXmlOrder["slots"] = [];
  for (let i = 0; i < size; i++) {
    const f = fronts.find((x) => x.slots.includes(i));
    if (!f) continue;
    const b = backs.find((x) => x.slots.includes(i));
    slots.push({ front: f.id, back: b?.id ?? null, query: f.query, backQuery: b?.query ?? null });
  }
  return slots.length ? { slots, cardback } : null;
}

/** An order's slots as card lines: neighbouring slots with the same pictures become one line. */
export function cardsFromMpcXml(order: MpcXmlOrder, newId: () => string): PrintCard[] {
  const out: PrintCard[] = [];
  for (const s of order.slots) {
    const last = out[out.length - 1];
    // The order's own images: the person's choices, which the holo stamp pass leaves alone.
    const back = s.back ? { src: "mpc" as const, id: s.back, picked: true } : undefined;
    if (last && last.front?.src === "mpc" && last.front.id === s.front && (last.back?.src === "mpc" ? last.back.id : null) === (s.back ?? null) && last.count < MAX_COPIES) {
      last.count++;
      continue;
    }
    // MPC Autofill writes a token's search as "t:treasure" and a card back's as "b:...".
    const token = /^t:/i.test(s.query);
    const query = s.query.replace(/^[tb]:\s*/i, "");
    // Each word's first letter up, not the letter after an apostrophe ("Urza's Saga").
    const name = query ? query.replace(/(^|[\s\-/(])(\p{L})/gu, (_, before: string, c: string) => before + c.toUpperCase()) : "Card";
    const card: PrintCard = { id: newId(), name: name.slice(0, MAX_NAME), count: 1, front: { src: "mpc", id: s.front, picked: true } };
    if (back) card.back = back;
    if (token) card.token = true;
    out.push(card);
  }
  return out;
}
