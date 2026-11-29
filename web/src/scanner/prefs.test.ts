// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fastPrintingChosen, setFastPrinting } from "./prefs";

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("whether exact or fast was chosen", () => {
  it("is false until chosen, then true either way", () => {
    expect(fastPrintingChosen()).toBe(false);
    setFastPrinting(false);
    expect(fastPrintingChosen()).toBe(true);
  });
  // Gemini re-check, 29 Nov 2026: with no storage the question would come back on every scan.
  it("counts as chosen when there's no storage to keep the answer", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(fastPrintingChosen()).toBe(true);
  });
});
