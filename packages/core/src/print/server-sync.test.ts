// Lists the server keeps in step with packages/core: read from its Rust source.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, ODD_TAGS, ODD_WORDS } from "./index";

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
});
