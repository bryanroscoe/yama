// The picker and builder fixes of 8 Dec 2026 (Bryan's feedback on picking cards): the close look,
// narrowing MPC Autofill's images, Magic's own card back, the upscalers in words, the cut line.
import { DEFAULT_SETTINGS, MAGIC_BACK, MAGIC_BACK_ID, newProject, type PrintCard } from "@yama/core/print";
import { describe, expect, it } from "vitest";
import { narrows } from "./ArtPicker";
import { scryfallImage, shownUrl, sourceLine, yamaImage } from "./images";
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
    expect(narrows({ name: "Proxy the Gathering - Color Corrected", source: "DrDolathan Cardbacks", tags: [] }, "Proxy: The Gathering")).toBe(true);
    expect(narrows({ name: "Proxy the Gathering - Color Corrected", source: "DrDolathan Cardbacks", tags: [] }, "“Proxy: The Gathering.”")).toBe(true);
    expect(narrows({ name: "Proxy the Gathering - Color Corrected", source: "DrDolathan Cardbacks", tags: [] }, "‘Proxy: The Gathering.’")).toBe(true);
    expect(narrows({ name: "Urza’s Saga", source: "M", tags: [] }, "Urza's Saga")).toBe(true);
    expect(narrows({ name: "Urza's Saga", source: "M", tags: [] }, "Urza’s Saga")).toBe(true);
    expect(narrows({ name: "Card v1.2", source: "M", tags: [] }, "v1.2")).toBe(true);
    expect(narrows({ name: "Card v12", source: "M", tags: [] }, "v1.2")).toBe(false);
    expect(narrows({ name: "Card 2", source: "M", tags: [] }, "Card 2.")).toBe(true);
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

describe("Yama's built-in card backs", () => {
  it("ship in the build, print at 1200 dpi with no bleed of their own, and round-trip as settings and stored pictures", async () => {
    const { backFromSetting, cleanImage, cleanSettings, imageKey, pictureDpi, PROXY_MAGIC_BACK, SCANNED_MAGIC_BACK, settingForBack } = await import("@yama/core/print");
    expect(yamaImage("magic-back", "print")).toMatch(/magic-back-1200.*\.jpg$/);
    expect(yamaImage("magic-back", "normal")).toMatch(/magic-back-normal.*\.jpg$/);
    expect(shownUrl(SCANNED_MAGIC_BACK)).toBe(yamaImage("magic-back", "normal"));
    expect(zoomUrl(SCANNED_MAGIC_BACK, 1)).toBe(yamaImage("magic-back", "normal"));
    expect(zoomUrl(SCANNED_MAGIC_BACK, 2)).toBe(yamaImage("magic-back", "print"));
    expect(sourceLine(SCANNED_MAGIC_BACK)).toMatch(/^Official Magic card back, scanned for Yama, /);
    expect(pictureDpi(SCANNED_MAGIC_BACK)).toBe(1200);
    expect(imageKey(SCANNED_MAGIC_BACK)).toBe("yama:magic-back");
    expect(backFromSetting("magic-scan")).toEqual(SCANNED_MAGIC_BACK);
    expect(settingForBack(SCANNED_MAGIC_BACK)).toBe("magic-scan");
    expect(cleanSettings({ cardBack: "magic-scan" }).cardBack).toBe("magic-scan");
    expect(cleanSettings({ cardBack: "magic-back" }).cardBack).toBe("magic-scan");
    expect(cleanImage(SCANNED_MAGIC_BACK)).toEqual(SCANNED_MAGIC_BACK);

    expect(yamaImage("proxy-back", "print")).toMatch(/proxy-back-1200.*\.jpg$/);
    expect(yamaImage("proxy-back", "normal")).toMatch(/proxy-back-normal.*\.jpg$/);
    expect(shownUrl(PROXY_MAGIC_BACK)).toBe(yamaImage("proxy-back", "normal"));
    expect(zoomUrl(PROXY_MAGIC_BACK, 1)).toBe(yamaImage("proxy-back", "normal"));
    expect(zoomUrl(PROXY_MAGIC_BACK, 2)).toBe(yamaImage("proxy-back", "print"));
    expect(sourceLine(PROXY_MAGIC_BACK)).toMatch(/^Proxy: The Gathering card back, made for Yama, /);
    expect(pictureDpi(PROXY_MAGIC_BACK)).toBe(1200);
    expect(imageKey(PROXY_MAGIC_BACK)).toBe("yama:proxy-back");
    expect(backFromSetting("proxy-back")).toEqual(PROXY_MAGIC_BACK);
    expect(settingForBack(PROXY_MAGIC_BACK)).toBe("proxy-back");
    expect(cleanSettings({ cardBack: "proxy-back" }).cardBack).toBe("proxy-back");
    expect(cleanImage(PROXY_MAGIC_BACK)).toEqual(PROXY_MAGIC_BACK);

    expect(cleanImage({ src: "yama", id: "../../etc/passwd" })).toBeNull();
  });

  it("includes six 1200 dpi bleed-tolerant backs (three 6 mm real-bleed, three seamless sheet tiles) with clean settings round-trips", async () => {
    const { backFromSetting, cleanImage, cleanSettings, imageKey, pictureDpi, settingForBack, YAMA_PICTURES, yamaPicture } = await import("@yama/core/print");
    const bleedIds = ["proxy-back-bleed", "magic-back-bleed", "mana-compass-bleed"] as const;
    const tileIds = ["arcane-filigree-tile", "celestial-weave-tile", "dark-leather-tile"] as const;
    for (const id of bleedIds) {
      const ref = yamaPicture(id);
      expect(YAMA_PICTURES[id].bleedTolerant).toBe(true);
      expect(YAMA_PICTURES[id].bleedMm).toBe(6);
      expect(yamaImage(id, "print")).toMatch(new RegExp(`${id}-1200.*\\.jpg$`));
      expect(yamaImage(id, "normal")).toMatch(new RegExp(`${id}-normal.*\\.jpg$`));
      expect(shownUrl(ref)).toBe(yamaImage(id, "normal"));
      expect(zoomUrl(ref, 1)).toBe(yamaImage(id, "normal"));
      expect(zoomUrl(ref, 2)).toBe(yamaImage(id, "print"));
      expect(sourceLine(ref)).toContain("bleed-tolerant card back, made for Yama, 1200 dpi, best");
      expect(pictureDpi(ref)).toBe(1200);
      expect(imageKey(ref)).toBe(`yama:${id}`);
      expect(backFromSetting(id)).toEqual(ref);
      expect(settingForBack(ref)).toBe(id);
      expect(cleanSettings({ cardBack: id }).cardBack).toBe(id);
      expect(cleanImage(ref)).toEqual(ref);
    }
    for (const id of tileIds) {
      const ref = yamaPicture(id);
      expect(YAMA_PICTURES[id].bleedTolerant).toBe(true);
      expect(YAMA_PICTURES[id].tileMm).toBe(25.4);
      expect(YAMA_PICTURES[id].tilePadMm).toBeGreaterThan(0);
      expect(yamaImage(id, "print")).toMatch(new RegExp(`${id}-1200.*\\.jpg$`));
      expect(yamaImage(id, "normal")).toMatch(new RegExp(`${id}-normal.*\\.jpg$`));
      expect(shownUrl(ref)).toBe(yamaImage(id, "normal"));
      expect(zoomUrl(ref, 1)).toBe(yamaImage(id, "normal"));
      expect(zoomUrl(ref, 2)).toBe(yamaImage(id, "print"));
      expect(sourceLine(ref)).toContain("seamless pattern card back, made for Yama, 1200 dpi, best");
      expect(pictureDpi(ref)).toBe(1200);
      expect(imageKey(ref)).toBe(`yama:${id}`);
      expect(backFromSetting(id)).toEqual(ref);
      expect(settingForBack(ref)).toBe(id);
      expect(cleanSettings({ cardBack: id }).cardBack).toBe(id);
      expect(cleanImage(ref)).toEqual(ref);
    }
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
