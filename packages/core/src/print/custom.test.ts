import { describe, expect, it } from "vitest";
import {
  cleanCustomCardSpec,
  cleanImage,
  cleanPackManifest,
  colorsFromMana,
  imageKey,
  parseManaTokens,
  parseRichText,
  pictureDpi,
  qualityOf,
  resolveFrameColor,
  specFromSeed,
  unzipEntries,
  zipStore,
} from "./index";

describe("custom card spec & color derivation", () => {
  it("parses braced and shorthand mana costs cleanly", () => {
    expect(parseManaTokens("{3}{R}{W}{B}")).toEqual(["3", "R", "W", "B"]);
    expect(parseManaTokens("{2}{B/R}{W/P}")).toEqual(["2", "B/R", "W/P"]);
    expect(parseManaTokens("3RWB")).toEqual(["3", "R", "W", "B"]);
    expect(colorsFromMana("{3}{R}{W}{B}")).toEqual(["W", "B", "R"]);
  });

  it("derives frame colors for mono, dual, 3+ gold, artifact, and lands", () => {
    expect(resolveFrameColor({ color: "auto", manaCost: "{3}", typeLine: "Artifact — Equipment" })).toMatchObject({
      scheme: "artifact",
      dual: null,
      isArtifact: true,
      isLegendary: false,
    });
    expect(resolveFrameColor({ color: "auto", manaCost: "{3}{R}{W}{B}", typeLine: "Legendary Creature — Human Knight" })).toMatchObject({
      scheme: "gold",
      dual: null,
      isLegendary: true,
    });
    expect(resolveFrameColor({ color: "auto", manaCost: "{2}{B}{R}", typeLine: "Legendary Creature — Demon Berserker" })).toMatchObject({
      scheme: "gold",
      dual: ["B", "R"],
      isLegendary: true,
    });
    expect(resolveFrameColor({ color: "auto", manaCost: "", typeLine: "Basic Land — Mountain" })).toMatchObject({
      scheme: "land",
      landSymbol: "R",
    });
    expect(resolveFrameColor({ color: "auto", manaCost: "", typeLine: "Land", rulesText: "{T}: Add {W} or {B}." })).toMatchObject({
      scheme: "land",
      dual: ["W", "B"],
    });
  });

  it("parses rules text with inline symbols, reminder italics, bold, and ASCII or Unicode-minus loyalty", () => {
    const paras = parseRichText("Overload {2}{W}{W} (You may cast this for {2}{W}{W}.)\n[+1]: Draw a **card**.\n−3: Destroy target creature.\n*Custom emphasis*");
    expect(paras).toHaveLength(4);
    expect(paras[0]!.runs).toEqual([
      { kind: "text", text: "Overload ", italic: false, bold: false },
      { kind: "symbol", code: "2" },
      { kind: "symbol", code: "W" },
      { kind: "symbol", code: "W" },
      { kind: "text", text: " ", italic: false, bold: false },
      { kind: "text", text: "(You may cast this for ", italic: true, bold: false },
      { kind: "symbol", code: "2" },
      { kind: "symbol", code: "W" },
      { kind: "symbol", code: "W" },
      { kind: "text", text: ".)", italic: true, bold: false },
    ]);
    expect(paras[1]!.loyalty).toBe("+1");
    expect(paras[1]!.runs).toEqual([
      { kind: "text", text: "Draw a ", italic: false, bold: false },
      { kind: "text", text: "card", italic: false, bold: true },
      { kind: "text", text: ".", italic: false, bold: false },
    ]);
    expect(paras[2]!.loyalty).toBe("-3");
    expect(paras[2]!.runs).toEqual([{ kind: "text", text: "Destroy target creature.", italic: false, bold: false }]);
    expect(paras[3]!.runs).toEqual([{ kind: "text", text: "Custom emphasis", italic: true, bold: false }]);
  });

  it("sanitizes custom card specs and clamps bounds", () => {
    const spec = cleanCustomCardSpec({
      name: "  Dragonslayer \u0007 ",
      realName: "Buster Sword",
      oracleId: "5e060d58-4d6e-425c-b7d4-727669fcce5b",
      typeLine: "Artifact — Equipment",
      frame: "showcase",
      color: "artifact",
      rarity: "mythic",
      artTransform: { scale: 99, x: -5, y: 0.25 },
      textBoxOpacity: 0.01,
      fontScale: 5,
      art: { src: "upload", key: "a".repeat(64), name: "dragonslayer.png" },
      footerNote: "",
    });
    expect(spec.name).toBe("Dragonslayer");
    expect(spec.realName).toBe("Buster Sword");
    expect(spec.artTransform).toEqual({ scale: 4, x: -1, y: 0.25 });
    expect(spec.textBoxOpacity).toBe(0.15);
    expect(spec.fontScale).toBe(1.3);
    expect(spec.footerNote).toBe("");
    expect(spec.art).toEqual({ src: "upload", key: "a".repeat(64), name: "dragonslayer.png" });
  });

  it("prefills a reskin from a card seed with Godzilla nickname", () => {
    const spec = specFromSeed(
      {
        oracle_id: "5e060d58-4d6e-425c-b7d4-727669fcce5b",
        name: "Buster Sword",
        mana_cost: "{3}",
        type_line: "Artifact — Equipment",
        oracle_text: "Equipped creature gets +3/+2.\nEquip {2}",
        power: null,
        toughness: null,
        loyalty: null,
        colors: "",
        rarity: "mythic",
        artist: "Someone",
        printing_id: "374d7383-a1a7-4eea-91f7-290180e14cc9",
        faces: [],
      },
      { customName: "Dragonslayer", group: "Berserk" },
    );
    expect(spec.name).toBe("Dragonslayer");
    expect(spec.realName).toBe("Buster Sword");
    expect(spec.oracleId).toBe("5e060d58-4d6e-425c-b7d4-727669fcce5b");
    expect(spec.manaCost).toBe("{3}");
    expect(spec.group).toBe("Berserk");
  });

  it("handles custom ImageRef validation, keys and 1200 dpi quality", () => {
    const ref = cleanImage({ src: "custom", id: "berserk-dragonslayer", rev: 3, name: "Dragonslayer" });
    expect(ref).toEqual({ src: "custom", id: "berserk-dragonslayer", rev: 3, name: "Dragonslayer" });
    expect(imageKey(ref!)).toBe("custom:berserk-dragonslayer:3");
    expect(pictureDpi(ref)).toBe(1200);
    expect(qualityOf(ref).tier).toBe("best");
    expect(cleanImage({ src: "custom", id: "../evil" })).toBeNull();
  });
});

describe("ZIP pack round-trip and manifest validation", () => {
  it("writes and reads stored ZIP archives cleanly", async () => {
    const enc = new TextEncoder();
    const manifest = {
      v: 1,
      name: "Berserk pack",
      cards: [
        {
          id: "berserk-01",
          spec: cleanCustomCardSpec({ name: "Dragonslayer", realName: "Buster Sword", typeLine: "Artifact — Equipment" }),
          artFile: "art/01.png",
        },
      ],
    };
    const parts = zipStore([
      { name: "manifest.json", data: enc.encode(JSON.stringify(manifest)) },
      { name: "art/01.png", data: new Uint8Array([137, 80, 78, 71]) },
    ]);
    const total = parts.reduce((n, p) => n + p.length, 0);
    const buf = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      buf.set(p, at);
      at += p.length;
    }
    const entries = await unzipEntries(buf);
    expect(entries.map((e) => e.name)).toEqual(["manifest.json", "art/01.png"]);
    const parsed = cleanPackManifest(JSON.parse(new TextDecoder().decode(entries[0]!.data)));
    expect(parsed?.cards).toHaveLength(1);
    expect(parsed?.cards[0]!.spec.name).toBe("Dragonslayer");
    expect(Array.from(entries[1]!.data)).toEqual([137, 80, 78, 71]);
  });

  it("rejects traversal paths in pack manifest artFile and malformed card specs", () => {
    const parsed = cleanPackManifest({
      v: 1,
      cards: [{ id: "card-12345678", spec: { name: "Test", typeLine: "Artifact" }, artFile: "../../etc/passwd" }],
    });
    expect(parsed?.cards[0]!.artFile).toBeUndefined();

    // Missing or empty spec.name must fail manifest validation instead of turning into "Untitled card".
    expect(cleanPackManifest({ v: 1, cards: [{ id: "card-12345678", spec: {} }] })).toBeNull();
    expect(cleanPackManifest({ v: 1, cards: [{ id: "card-12345678", spec: "not-an-object" }] })).toBeNull();
    expect(
      cleanPackManifest({
        v: 1,
        cards: [
          { id: "card-12345678", spec: { name: "One" } },
          { id: "card-12345678", spec: { name: "Duplicate" } },
        ],
      }),
    ).toBeNull();
  });

  it("rejects corrupted CRC-32 and enforces maxTotalBytes on ZIP archives", async () => {
    const parts = zipStore([{ name: "manifest.json", data: new TextEncoder().encode('{"v":1}') }]);
    const total = parts.reduce((n, p) => n + p.length, 0);
    const buf = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      buf.set(p, at);
      at += p.length;
    }
    // Enforce maxTotalBytes cleanly.
    await expect(unzipEntries(buf, { maxTotalBytes: 3 })).rejects.toThrow(/too large/i);

    // Flip a byte inside the stored payload: CRC check must catch corruption.
    const corrupt = buf.slice();
    const pos = 30 + "manifest.json".length;
    corrupt[pos] = (corrupt[pos] ?? 0) ^ 0xff;
    await expect(unzipEntries(corrupt)).rejects.toThrow(/integrity check/i);
  });

  it("normalizes control characters and Unicode code point limits identically to server", () => {
    const spec = cleanCustomCardSpec({
      name: "  \u0000Dragon\u0085slayer\t ",
      rulesText: "Line 1\r\nLine\u0007 2\rLine 3",
      setCode: "🐉".repeat(20),
    });
    expect(spec.name).toBe("Dragonslayer");
    expect(spec.rulesText).toBe("Line 1\nLine 2\nLine 3");
    // 16 Unicode scalar values (matches Rust chars().take(16)), never splitting a surrogate pair.
    expect(Array.from(spec.setCode!).length).toBe(16);
    expect(spec.setCode).toBe("🐉".repeat(16));
  });
});
