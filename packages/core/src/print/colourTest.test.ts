import { describe, expect, it } from "vitest";
import { scmSettings } from "./silhouette";
import { cleanSettings, DEFAULT_SETTINGS, type ImageRef } from "./types";
import { COLOUR_TRIES, colourTestPages, colourTestProject, colourWords, withColour } from "./colourTest";
import type { Prepared } from "./sheet";

const card = { name: "Trill Symbiont", front: { src: "scryfall", id: "11111111-1111-1111-1111-111111111111", face: "front" } as ImageRef, bleed: null };

describe("the colour test sheet", () => {
  it("tries eight settings a project can hold, one of them no change", () => {
    expect(COLOUR_TRIES.map((t) => t.letter).join("")).toBe("ABCDEFGH");
    expect(COLOUR_TRIES.filter((t) => colourWords(t.colour) === "no change").map((t) => t.letter)).toEqual(["A"]);
    expect(new Set(COLOUR_TRIES.map((t) => colourWords(t.colour))).size).toBe(8);
    for (const t of COLOUR_TRIES) {
      const s = cleanSettings(withColour(DEFAULT_SETTINGS, t.colour));
      expect({ brightness: s.brightness, contrast: s.contrast, saturation: s.saturation, gamma: s.gamma }).toEqual(t.colour);
    }
    expect(colourWords({ brightness: 20, contrast: -5, saturation: 15, gamma: 1.2 })).toBe("brightness +20, contrast -5, saturation +15, gamma 1.2");
  });

  it("prints the card once at each setting, named on it, on the project's own layout", () => {
    for (const settings of [DEFAULT_SETTINGS, scmSettings({ ...DEFAULT_SETTINGS, registration: "scm", landscape: true })]) {
      const p = colourTestProject({ ...settings, brightness: 12, sort: "name" }, card, " holo ");
      expect(p.name).toBe("Colour test, holo, Trill Symbiont");
      expect(p.cards).toHaveLength(8);
      expect(p.back).toBeNull();
      // The project's own colour isn't added on top.
      expect(p.settings).toMatchObject({ brightness: 0, saturation: 0, gamma: 1, landscape: settings.landscape, registration: settings.registration });
      const asked: string[] = [];
      const pages = colourTestPages(p, (letter) => {
        asked.push(letter);
        return { key: `im-${letter}`, extent: { l: 0, t: 0, r: 0, b: 0 } } satisfies Prepared;
      });
      expect(new Set(asked)).toEqual(new Set("ABCDEFGH"));
      const ops = pages.flatMap((x) => x.ops);
      const texts = ops.flatMap((o) => (o.op === "text" ? [o] : []));
      const drawn = ops.flatMap((o) => (o.op === "image" ? [o] : []));
      for (const t of COLOUR_TRIES) {
        const said = texts.filter((o) => o.text === `${t.letter}: ${colourWords(t.colour)}`);
        expect(said).toHaveLength(1);
        // On the picture made with that setting, not a neighbour's.
        const on = drawn.filter((o) => said[0]!.x > o.x && said[0]!.x < o.x + o.w && said[0]!.y > o.y && said[0]!.y < o.y + o.h);
        expect(on.map((o) => o.image)).toEqual([`im-${t.letter}`]);
      }
    }
  });
});
