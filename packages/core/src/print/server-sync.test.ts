// Lists the server keeps in step with packages/core: read from its Rust source.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CUSTOM_COLORS, CUSTOM_FONT_STYLES, CUSTOM_FRAMES, CUSTOM_RARITIES, DEFAULT_SETTINGS, ODD_TAGS, ODD_WORDS, REPRINT_PARTS, YAMA_PICTURES } from "./index";

const rust = (file: string) => readFileSync(new URL(`../../../../server/src/${file}`, import.meta.url), "utf8");
const list = (source: string, name: string) => {
  const m = new RegExp(`const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\]`).exec(source);
  if (!m) throw new Error(`no ${name}`);
  return [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
};

describe("the server's copies", () => {
  it("keeps every setting the web has, and no other", () => {
    expect(list(rust("print.rs"), "SETTINGS").sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort());
  });

  it("ranks the same tags after the rest", () => {
    expect(list(rust("mpc.rs"), "ODD_TAGS")).toEqual([...ODD_TAGS]);
    expect(list(rust("mpc.rs"), "ODD_WORDS")).toEqual([...ODD_WORDS]);
  });

  it("keeps built-in Yama picture ids in step", () => {
    expect(list(rust("print.rs"), "YAMA_PICTURES")).toEqual(Object.keys(YAMA_PICTURES));
  });

  it("keeps reprint part values in step", () => {
    expect(list(rust("print.rs"), "REPRINT_PARTS")).toEqual([...REPRINT_PARTS]);
  });

  it("keeps custom card frame, color, rarity and font lists in step", () => {
    const src = rust("print/custom.rs");
    expect(list(src, "CUSTOM_FRAMES")).toEqual([...CUSTOM_FRAMES]);
    expect(list(src, "CUSTOM_COLORS")).toEqual([...CUSTOM_COLORS]);
    expect(list(src, "CUSTOM_RARITIES")).toEqual([...CUSTOM_RARITIES]);
    expect(list(src, "CUSTOM_FONT_STYLES")).toEqual([...CUSTOM_FONT_STYLES]);
  });
});
