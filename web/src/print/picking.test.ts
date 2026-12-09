// The picker and builder fixes of 8 Dec 2026 (Bryan's feedback on picking cards): the close look,
// narrowing MPC Autofill's images, Magic's own card back, the upscalers in words, the cut line.
import { DEFAULT_SETTINGS, MAGIC_BACK, MAGIC_BACK_ID, newProject, type PrintCard } from "@yama/core/print";
import { describe, expect, it } from "vitest";
import { narrows } from "./ArtPicker";
import { scryfallImage, sourceLine } from "./images";
import { upscaleSummary } from "./LayoutPanel";
import { cutRadius } from "./SheetPreview";
import { stepZoom, zoomUrl } from "./Zoom";

const DRIVE = "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE";

describe("the close look", () => {
  it("steps in and out, and stops at the ends", () => {
    expect(stepZoom(1, 1)).toBe(1.5);
    expect(stepZoom(1.5, 1)).toBe(2);
    expect(stepZoom(4, 1)).toBe(4);
    expect(stepZoom(2, -1)).toBe(1.5);
    expect(stepZoom(1, -1)).toBe(1);
  });

  it("shows the preview to begin with and a sharper copy from 2×", () => {
    const mpc = { src: "mpc" as const, id: DRIVE };
    expect(zoomUrl(mpc, 1)).toContain("-large-google_drive");
    expect(zoomUrl(mpc, 2)).toContain("dpi=600");
    const sf = { src: "scryfall" as const, id: "6ad8011d-3471-4369-9d68-b264cc027487" };
    expect(zoomUrl(sf, 1)).toContain("/normal/");
    expect(zoomUrl(sf, 3)).toContain("/png/");
    expect(zoomUrl({ src: "upload", key: "a".repeat(64) }, 1)).toBeNull();
  });
});

describe("narrowing MPC Autofill's images", () => {
  const img = { name: "Sol Ring (C21) Borderless.png", source: "MrTeferi", tags: ["Extended-Art"] };
  it("keeps an image when every word typed is in its file name, maker or tags, any case", () => {
    expect(narrows(img, "")).toBe(true);
    expect(narrows(img, "c21")).toBe(true);
    expect(narrows(img, "borderless teferi")).toBe(true);
    expect(narrows(img, "extended")).toBe(true);
    expect(narrows(img, "c21 showcase")).toBe(false);
  });
});

describe("Magic's own card back", () => {
  it("loads from Scryfall's backs host and says what it is", () => {
    expect(scryfallImage(MAGIC_BACK_ID, "front", "png")).toBe(`https://backs.scryfall.io/png/0/a/${MAGIC_BACK_ID}.png`);
    expect(scryfallImage(MAGIC_BACK_ID, "front", "normal")).toBe(`https://backs.scryfall.io/normal/0/a/${MAGIC_BACK_ID}.jpg`);
    expect(sourceLine(MAGIC_BACK)).toMatch(/^Official Magic card back, from Scryfall/);
    // A printing's picture is unchanged.
    expect(scryfallImage("6ad8011d-3471-4369-9d68-b264cc027487", "front", "png")).toContain("cards.scryfall.io/png/front/6/a/");
  });
});

describe("upscaling, in words", () => {
  const card = (id: string, dpi: number | null, src: "mpc" | "scryfall" = "mpc"): PrintCard => ({
    id,
    name: id,
    count: 1,
    front: src === "mpc" ? { src, id: `${DRIVE.slice(0, 30)}${id}`, dpi } : { src, id: "6ad8011d-3471-4369-9d68-b264cc027487" },
  });
  it("says when nothing is upscaled, by AI or otherwise", () => {
    const p = { ...newProject("t"), cards: [card("a", 1200), card("b", 1210)] };
    expect(upscaleSummary(p)).toBe("All 2 pictures in this project are already 1200 dpi or sharper: none needs upscaling, by AI or otherwise.");
  });
  it("counts the pictures each way touches", () => {
    const p = { ...newProject("t"), cards: [card("a", 1200), card("b", 800), card("c", null, "scryfall")] };
    expect(upscaleSummary({ ...p, settings: { ...p.settings, dpi: 1200, upscale: "ai" } })).toBe("In this project: 1 picture with AI, 1 picture with Standard; 1 picture already sharp enough.");
    expect(upscaleSummary({ ...p, settings: { ...p.settings, upscale: "off" } })).toBe("Upscaling is off: pictures print as they are.");
  });
});

describe("the cut line on the sheet", () => {
  it("follows the template's corners: Silhouette Card Maker's always, else the setting", () => {
    expect(cutRadius(DEFAULT_SETTINGS)).toBeNull();
    expect(cutRadius({ ...DEFAULT_SETTINGS, registration: "scm", roundCorners: false })).toBe(3);
    expect(cutRadius({ ...DEFAULT_SETTINGS, registration: "scm", card: "japanese" })).toBe(1);
    expect(cutRadius({ ...DEFAULT_SETTINGS, registration: "silhouette", roundCorners: true })).toBeCloseTo(3.2);
    expect(cutRadius({ ...DEFAULT_SETTINGS, registration: "silhouette", roundCorners: false })).toBe(0);
  });
});

describe("the default card back", () => {
  it("reads and writes the setting: Magic's own, an MPC Autofill back, or none", async () => {
    const { backFromSetting, cleanSettings, settingForBack } = await import("@yama/core/print");
    expect(backFromSetting("magic")).toEqual(MAGIC_BACK);
    expect(backFromSetting(DRIVE, [{ id: DRIVE, name: "Proxy The Gathering.png", source: "JuxT Cardbacks", dpi: 1210 }])).toEqual({ src: "mpc", id: DRIVE, name: "Proxy The Gathering.png", source: "JuxT Cardbacks", dpi: 1210 });
    expect(backFromSetting(DRIVE)).toEqual({ src: "mpc", id: DRIVE });
    expect(backFromSetting(null)).toBeNull();
    expect(backFromSetting("not an id")).toBeNull();
    expect(settingForBack(MAGIC_BACK)).toBe("magic");
    expect(settingForBack({ src: "mpc", id: DRIVE })).toBe(DRIVE);
    expect(settingForBack({ src: "upload", key: "a".repeat(64) })).toBeNull();
    expect(cleanSettings({ cardBack: "magic" }).cardBack).toBe("magic");
    expect(cleanSettings({ cardBack: "javascript:alert(1)" }).cardBack).toBeNull();
  });
});

describe("upscaling a picture of unknown resolution", () => {
  it("says it's measured when printing, not that it's sharp enough", () => {
    const p = { ...newProject("t"), cards: [{ id: "x", name: "x", count: 1, front: { src: "mpc" as const, id: DRIVE, dpi: null } }] };
    expect(upscaleSummary(p)).toBe("1 picture of unknown resolution is measured when printing.");
  });
});
