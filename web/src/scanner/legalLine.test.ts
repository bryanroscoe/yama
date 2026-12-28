// A title crop that reads the card's legal line means the card was cut upside down (pipeline.ts,
// readTitles). The reads are Bryan's, from his Scanner diagnostics of 23 Nov 2026.
import { describe, expect, it, vi } from "vitest";
import { NameIndex } from "./fuzzy";
import { titleRead } from "./fuse";
import { legalLine, readTitles } from "./pipeline";
import type { OcrEngine, Quad } from "./types";

describe("the legal line", () => {
  it("is told from a title, however the reader garbles it", () => {
    for (const t of [
      "T & 2026 Wizards of the Coast 2026 C8S. LEON TUKKER",
      "e & 2026 Wizards of he Coas UKKER 2026 CaS",
      "2026 CBS. M &O2026 Wizards of theCoast >HARKALÉ Lnt",
      "TM&O 2026 Wizards of the Coast ÞHARKALÉ LNAT",
      "PROXY - NOT FOR SALE",
      "MPC Proxy",
    ])
      expect(legalLine(t)).toBe(true);
    expect(legalLine("O2026 WIZARDS")).toBe(true);
    expect(legalLine("0 2026 WZARDS OF THE COAST")).toBe(true);
    // Real names, and Un-cards that name Wizards of the Coast (review of #205: no year in any).
    for (const t of [
      "Sunpetal Grove",
      "Forest",
      "Wizard's Retort",
      "Coastal Piracy",
      "Wizard Class",
      "Wizards of Thay",
      "Of the Coast",
      "Wizards of the _____",
      "The Ultimate Nightmare of Wizards of the Coast® Customer Service",
      "",
    ])
      expect(legalLine(t)).toBe(false);
  });

  it("makes the title be read from the card's other end", async () => {
    const frame = { width: 400, height: 560, data: new Uint8ClampedArray(400 * 560 * 4) };
    const quad: Quad = [[50, 50], [350, 50], [350, 510], [50, 510]];
    const reads = ["2026 CBs. LỆ LINAT", "TM&O 2026 Wizards of the Coast", "Sunpetal Grove", "Sunpetal Grove"];
    let i = 0;
    const ocr = { read: async () => ({ text: reads[i++] ?? "", confidence: 90 }) } as unknown as OcrEngine;
    // Its caller is told, since the collector line is at the other end too.
    const flipped = vi.fn();
    expect(await readTitles(frame, quad, ocr, { flipped })).toEqual(["Sunpetal Grove", "Sunpetal Grove"]);
    expect(flipped).toHaveBeenCalledTimes(1);
    // A title read the right way up: read once.
    i = 2;
    expect(await readTitles(frame, quad, ocr, { flipped })).toEqual(["Sunpetal Grove", "Sunpetal Grove"]);
    expect(i).toBe(4);
    expect(flipped).toHaveBeenCalledTimes(1);
  });

  it("tries the Godzilla/UB nickname bar and flips 180° when an upside-down proxy has no copyright line", async () => {
    const frame = { width: 400, height: 560, data: new Uint8ClampedArray(400 * 560 * 4) };
    const quad: Quad = [[50, 50], [350, 50], [350, 510], [50, 510]];
    const names = new NameIndex(["Scrubland", "Savannah", "Plains", "Buster Sword"]);
    const isDone = (texts: readonly string[]) => {
      const t = titleRead(texts, { names, catalog: {} });
      return !!t && t.score >= 0.8 && t.margin >= 0.05;
    };

    // Clear upright card stops after NAME_REGION + ALT_NAME_REGION (2 reads).
    let calls = 0;
    const uprightOcr = { read: async () => ({ text: calls++ === 0 ? "Scrubland" : "Scrubland", confidence: 95 }) } as unknown as OcrEngine;
    expect(await readTitles(frame, quad, uprightOcr, { isDone })).toEqual(["Scrubland", "Scrubland"]);
    expect(calls).toBe(2);

    // Godzilla/UB nickname bar succeeds on 3rd read.
    const nickReads = ["Guts's Greatsword", "Guts's Greatsword", "Buster Sword"];
    let ni = 0;
    const nickOcr = { read: async () => ({ text: nickReads[ni++] ?? "", confidence: 95 }) } as unknown as OcrEngine;
    const flipped = vi.fn();
    const gotNick = await readTitles(frame, quad, nickOcr, { isDone, flipped });
    expect(gotNick).toContain("Buster Sword");
    expect(ni).toBe(3);
    expect(flipped).not.toHaveBeenCalled();

    // Upside-down proxy without copyright line: read bottom type line ("Forest Plains", "est Plains"),
    // skip false-matching Plains, flip 180°, and read "Savannah".
    const upsideReads = ["Forest Plains", "est Plains", "Okob Alexander", "Savannah"];
    let ui = 0;
    const upsideOcr = { read: async () => ({ text: upsideReads[ui++] ?? "", confidence: 95 }) } as unknown as OcrEngine;
    const gotFlipped = await readTitles(frame, quad, upsideOcr, { isDone, flipped });
    expect(gotFlipped).toContain("Savannah");
    expect(ui).toBe(4);
    expect(flipped).toHaveBeenCalledTimes(1);
    // Neither end says the name: nothing is known of which way up it is.
    const noOcr = { read: async () => ({ text: "", confidence: 0 }) } as unknown as OcrEngine;
    await readTitles(frame, quad, noOcr, { isDone, flipped });
    expect(flipped).toHaveBeenCalledTimes(1);
  });
});
