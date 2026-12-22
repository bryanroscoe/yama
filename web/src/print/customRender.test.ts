// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { defaultCustomSpec } from "@yama/core/print";
import { exportCustomPack, importCustomPack } from "./customApi";
import { renderCustomCardCanvas } from "./customRender";

afterEach(() => vi.restoreAllMocks());

/** A 2D context that draws nothing and measures text by its length. */
function stubCanvas() {
  const ctx: object = new Proxy(
    {},
    {
      get: (target, key) => {
        if (key in target) return Reflect.get(target, key);
        if (key === "measureText") return (s: string) => ({ width: s.length * 5 });
        return () => ({ addColorStop: () => undefined });
      },
      set: (target, key, value) => Reflect.set(target, key, value),
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as never);
}

it("says so when a short card leaves no room for the text, instead of dropping it", async () => {
  stubCanvas();
  const spec = defaultCustomSpec({ name: "Short card", frame: "modern", rulesText: "Draw a card." });
  const overflowed: boolean[] = [];
  const onMetrics = (m: { overflowed: boolean }) => overflowed.push(m.overflowed);
  await renderCustomCardCanvas(spec, { dpi: 300, onMetrics });
  await renderCustomCardCanvas(spec, { dpi: 300, cardW: 44, cardH: 63, onMetrics });
  expect(overflowed).toEqual([false, true]);
  await expect(renderCustomCardCanvas(spec, { dpi: 300, cardW: 44, cardH: 63, strictText: true })).rejects.toThrow("no room for its text");
});

it("counts art a pack was exported without as missing on import", async () => {
  const spec = defaultCustomSpec({ name: "Dragonslayer", art: { src: "upload", key: "a".repeat(64), name: "guts.png" } });
  const card = { id: "card-pack-01", name: spec.name, real_name: null, oracle_id: null, group_name: "", spec, version: 1, created_at: "", updated_at: "" };
  const pack = await exportCustomPack([card]);
  expect(pack.missingArt).toBe(1);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ cards: [card], imported: 1, kept: 0 }), { status: 200, headers: { "Content-Type": "application/json" } }));
  expect((await importCustomPack(pack.blob)).missingArt).toBe(1);
});
