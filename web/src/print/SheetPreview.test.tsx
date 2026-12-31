// @vitest-environment jsdom
import { CARD_SIZES, DEFAULT_SETTINGS, HAND_NOTE, PAGE_SIZES, grid, paginate, placedKey, scmSettings, type PrintProject, type PrintSettings } from "@yama/core/print";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SheetPreview } from "./SheetPreview";
import { FeedGuide } from "./FeedGuide";

const scmLetter = (over: Partial<PrintSettings> = {}): PrintSettings =>
  scmSettings({
    ...DEFAULT_SETTINGS,
    page: "letter",
    pageW: PAGE_SIZES.letter.w,
    pageH: PAGE_SIZES.letter.h,
    card: "standard",
    cardW: CARD_SIZES.standard.w,
    cardH: CARD_SIZES.standard.h,
    ...over,
  });

const makeProject = (settings: PrintSettings, withBack = true): PrintProject => ({
  v: 1,
  name: "Test deck",
  cards: [{ id: "c1", name: "Sol Ring", count: 8, front: { src: "mpc", id: "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE", dpi: 1200 } }],
  back: withBack ? { src: "yama", id: "magic-back", picked: true } : null,
  settings,
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const render = async (node: React.ReactNode) => {
  await act(async () => root.render(node));
};

describe("SheetPreview WYSIWYG parity with PDF", () => {
  it("turns a landscape hand-flip sheet to portrait and draws the exact PDF feed note, arrows and label", async () => {
    const p = makeProject(scmLetter());
    const g = grid(p.settings);
    const placed = paginate(p.cards, p.settings, g)[0]!;
    await render(<SheetPreview project={p} placed={placed} side="front" sheet={0} total={2} label="Sheet 1" made="2026-12-10" />);

    const figure = host.querySelector<HTMLElement>("figure.pp-page")!;
    expect(figure.dataset.portrait).toBe("true");
    // Portrait aspect ratio: 215.9 / 279.4 (short side over long side).
    expect(figure.style.aspectRatio).toBe("215.9 / 279.4");
    const inner = host.querySelector<HTMLElement>(".pp-page-inner")!;
    expect(inner.style.transform).toBe("rotate(-90deg)");

    const texts = [...host.querySelectorAll(".pp-guides text")].map((t) => t.textContent);
    expect(texts).toContain(`PAGE 2: ${HAND_NOTE}`);
    expect(texts).toContain("Test deck, 2026-12-10, sheet 1 of 2, fronts, template letter-standard-v6, 3 marks");
    // Two triangular feed arrows beside the hand-flip note.
    expect(host.querySelectorAll(".pp-guides polygon")).toHaveLength(2);
  });

  it("hides the feed note and arrows when feedNotes is off or on backs, and restores clipped guide lines", async () => {
    const withNote = makeProject({ ...DEFAULT_SETTINGS, flip: "hand", feedNotes: true });
    const placed = paginate(withNote.cards, withNote.settings, grid(withNote.settings))[0]!;
    await render(<SheetPreview project={withNote} placed={placed} side="front" sheet={0} total={1} label="Sheet 1" made="2026-12-10" />);
    const textsOn = [...host.querySelectorAll(".pp-guides text")].map((t) => t.textContent);
    expect(textsOn).toContain(`PAGE 2: ${HAND_NOTE}`);
    expect(host.querySelectorAll(".pp-guides polygon")).toHaveLength(2);
    const linesWithNote = host.querySelectorAll(".pp-guides line").length;

    const withoutNote = makeProject({ ...DEFAULT_SETTINGS, flip: "hand", feedNotes: false });
    await render(<SheetPreview project={withoutNote} placed={placed} side="front" sheet={0} total={1} label="Sheet 1" made="2026-12-10" />);
    const textsOff = [...host.querySelectorAll(".pp-guides text")].map((t) => t.textContent);
    expect(textsOff.some((t) => t?.includes("TURN THE SHEET"))).toBe(false);
    expect(host.querySelectorAll(".pp-guides polygon")).toHaveLength(0);
    // Turning off the feed note restores the bottom margin ticks that cleared its box.
    expect(host.querySelectorAll(".pp-guides line").length).toBeGreaterThan(linesWithNote);

    // On tight Letter 3×3 backs (outer bleed leaves < 4.6 mm bottom margin), back has no hand-flip note.
    await render(<SheetPreview project={withNote} placed={placed} side="back" sheet={0} total={1} label="Sheet 1 backs" made="2026-12-10" />);
    const backTexts = [...host.querySelectorAll(".pp-guides text")].map((t) => t.textContent);
    expect(backTexts).toContain("Test deck, 2026-12-10, sheet 1 of 1, backs, 3 × 3");
    expect(backTexts.some((t) => t?.includes("TURN THE SHEET"))).toBe(false);
    expect(host.querySelectorAll(".pp-guides polygon")).toHaveLength(0);

    // On roomy SCM Letter backs with backRotate, label & arrows render in an unrotated overlay outside .pp-page-turn.
    const scm = makeProject(scmLetter({ backRotate: 0.5, backOffsetX: -0.8, backOffsetY: 0.3 }));
    const scmPlaced = paginate(scm.cards, scm.settings, grid(scm.settings))[0]!;
    await render(<SheetPreview project={scm} placed={scmPlaced} side="back" sheet={0} total={1} label="SCM back" made="2026-12-15" />);
    const turn = host.querySelector<HTMLElement>(".pp-page-turn")!;
    expect(turn.style.transform).toBe("rotate(0.5deg)");
    expect(turn.querySelectorAll(".pp-guides text")).toHaveLength(0);
    expect(turn.querySelectorAll(".pp-guides polygon")).toHaveLength(0);
    const scmBackTexts = [...host.querySelectorAll(".pp-page-inner > .pp-guides text")].map((t) => t.textContent);
    expect(scmBackTexts).toContain(`PAGE 1: ${HAND_NOTE}`);
    expect(scmBackTexts.some((t) => t?.includes("Turn the backs 0.50°, Backs right -0.80 mm, Backs down 0.30 mm"))).toBe(true);
    expect(host.querySelectorAll(".pp-page-inner > .pp-guides polygon")).toHaveLength(2);
  });

  it("omits the feed note when the project has no backs", async () => {
    const p = makeProject(scmLetter(), false);
    const placed = paginate(p.cards, p.settings, grid(p.settings))[0]!;
    await render(<SheetPreview project={p} placed={placed} side="front" sheet={0} total={1} label="Sheet 1" made="2026-12-10" />);
    const texts = [...host.querySelectorAll(".pp-guides text")].map((t) => t.textContent);
    expect(texts.some((t) => t?.includes("TURN THE SHEET"))).toBe(false);
    expect(host.querySelectorAll(".pp-guides polygon")).toHaveLength(0);
  });

  it("matches PDF outer back bleed box for Scryfall/Yama backs and reflects real feed arrows in FeedGuide", async () => {
    const s: PrintSettings = { ...DEFAULT_SETTINGS, bleed: 1, backOuterBleed: 2 };
    const p = makeProject(s, true);
    const g = grid(s);
    const placed = paginate(p.cards, s, g)[0]!;
    await render(<SheetPreview project={p} placed={placed} side="back" sheet={0} total={1} label="Sheet 1 backs" made="2026-12-10" />);
    // Corner card (slot 0) on the back gets 1 mm inner bleed + 3 mm (1 + 2) outer bleed => 67 mm wide.
    const slot0 = host.querySelector<HTMLElement>(".pp-slot")!;
    expect(parseFloat(slot0.style.width)).toBeCloseTo(((63 + 1 + 3) / g.pageW) * 100, 1);

    // FeedGuide suppresses arrows when Alpha 4-mark scan bands suppress feedNote on the fronts.
    await render(<FeedGuide settings={scmLetter({ scmBorderless: true, scmMarks: 4 })} />);
    expect(host.querySelectorAll(".pp-feed-diagram polygon")).toHaveLength(0);

    // Landscape long-edge duplex matches the portrait leading-edge diagram (top-to-bottom flip).
    await render(<FeedGuide settings={{ ...scmLetter(), flip: "long" }} />);
    expect(host.textContent).toContain("hold Page 1 portrait with its leading short edge");
    expect(host.textContent).toContain("flip top-to-bottom");

    // Multi-sheet narrow hand-flip: PAGE 2 fits at 5 pt, PAGE 10 does not -> arrows and headline both drop.
    const tightMulti: PrintSettings = { ...DEFAULT_SETTINGS, page: "custom", pageW: 165, pageH: 200, columns: 1, rows: 1, flip: "hand" };
    await render(<FeedGuide settings={tightMulti} noteText={`PAGE 2: ${HAND_NOTE}`} />);
    expect(host.querySelectorAll(".pp-feed-diagram polygon")).toHaveLength(2);
    expect(host.textContent).toContain("Arrow end goes in first");
    await render(<FeedGuide settings={tightMulti} noteText={`PAGE 10: ${HAND_NOTE}`} />);
    expect(host.querySelectorAll(".pp-feed-diagram polygon")).toHaveLength(0);
    expect(host.textContent).toContain("Bottom edge goes in first");
  });

  it("previews one-time opposite-face backs on split double-faced slots", async () => {
    const CLEARWATER = "1ZwreKwoYqGBbg6n62SjI3f7lnQIvGysK";
    const MURKWATER = "1mdv3M47st4RZbCW5PpRFtI_P046EVlKm";
    const p: PrintProject = {
      v: 1,
      name: "Split sheet",
      cards: [
        {
          id: "pw1",
          name: "Clearwater Pathway // Murkwater Pathway",
          count: 1,
          backName: "Murkwater Pathway",
          front: { src: "mpc", id: CLEARWATER, dpi: 1200 },
          back: { src: "mpc", id: MURKWATER, dpi: 1200 },
        },
      ],
      back: { src: "yama", id: "magic-back", picked: true },
      settings: scmLetter({ dfcBacks: "beside" }),
    };
    const placed = paginate(p.cards, p.settings, grid(p.settings))[0]!;
    expect(placed).toHaveLength(2);
    await render(
      <SheetPreview
        project={p}
        placed={placed}
        side="back"
        sheet={0}
        total={1}
        mode="backs"
        pairSplitBacks={new Set([placedKey(placed[0]!)])}
        label="Paired back preview"
        made="2026-12-16"
      />,
    );
    const imgs = [...host.querySelectorAll<HTMLImageElement>(".pp-slot img")];
    expect(imgs).toHaveLength(2);
    // Slot 0 (Clearwater front) shows Murkwater on its back; Slot 1 (unchecked) keeps the common card back.
    expect(imgs[0]!.src).toContain(MURKWATER);
    expect(imgs[0]!.alt).toBe("Murkwater Pathway");
    expect(imgs[1]!.src).not.toContain(CLEARWATER);
  });

  it("shows real 6 mm bleed for bleed-tolerant backs and continuous sheet-space SVG patterns for seamless tiles", async () => {
    const s = scmLetter({ backOuterBleed: 3 });
    const g = grid(s);

    // Real 6 mm bleed back: preview image extends 6 mm past the 63 mm trim into the clip box.
    const bleedProj: PrintProject = {
      ...makeProject(s, true),
      back: { src: "yama", id: "proxy-back-bleed", picked: true },
    };
    const placed = paginate(bleedProj.cards, s, g)[0]!;
    await render(<SheetPreview project={bleedProj} placed={placed} side="back" sheet={0} total={1} label="Bleed back" made="2026-12-16" />);
    const slot0Img = host.querySelector<HTMLImageElement>(".pp-slot img.pp-slot-img")!;
    // Slot 0 clip width = 63 + 0.625 (inner) + 3.625 (outer) = 67.25 mm; image spans 63 + 12 = 75 mm (> 100% of clip).
    expect(parseFloat(slot0Img.style.width)).toBeCloseTo((75 / 67.25) * 100, 1);

    // Seamless sheet-tiled back: every slot renders an SVG pattern anchored at the exact same sheet centre (W/2, H/2).
    const tileProj: PrintProject = {
      ...makeProject(s, true),
      back: { src: "yama", id: "arcane-filigree-tile", picked: true },
    };
    await render(<SheetPreview project={tileProj} placed={placed} side="back" sheet={0} total={1} label="Tiled back" made="2026-12-16" />);
    const patterns = [...host.querySelectorAll("svg.pp-slot-tile pattern")];
    expect(patterns).toHaveLength(placed.length);
    for (const pat of patterns) {
      expect(pat.getAttribute("patternUnits")).toBe("userSpaceOnUse");
      expect(Number(pat.getAttribute("x"))).toBeCloseTo(g.pageW / 2, 3);
      expect(Number(pat.getAttribute("y"))).toBeCloseTo(g.pageH / 2, 3);
      expect(Number(pat.getAttribute("width"))).toBeCloseTo(25.4, 3);
    }

    // Custom half-size card (31.5 × 44 mm) with 6 mm bleed back: preview scales bleed proportionally (3 mm, matching render.ts).
    const halfSettings: PrintSettings = { ...DEFAULT_SETTINGS, card: "custom", cardW: 31.5, cardH: 44, bleed: 1, backOuterBleed: 0, columns: 1, rows: 1 };
    const halfProj: PrintProject = {
      ...makeProject(halfSettings, false),
      cards: [{ id: "c1", name: "Sol Ring", count: 1, front: { src: "scryfall", id: "11111111-1111-4111-8111-111111111111", face: "front" } }],
      back: { src: "yama", id: "proxy-back-bleed", picked: true },
    };
    const halfPlaced = paginate(halfProj.cards, halfSettings, grid(halfSettings))[0]!;
    await render(<SheetPreview project={halfProj} placed={halfPlaced} side="back" sheet={0} total={1} label="Half card bleed back" made="2026-12-16" />);
    const halfImg = host.querySelector<HTMLImageElement>(".pp-slot img.pp-slot-img")!;
    // Clip width = 31.5 + 2 = 33.5 mm; scaled 75 mm image at 0.5× = 37.5 mm (NOT 31.5 + 12 = 43.5 mm).
    expect(parseFloat(halfImg.style.width)).toBeCloseTo((37.5 / 33.5) * 100, 1);
  });

  it("distinguishes sleeve copy and two-sided copy slots when dfcBacks is both", async () => {
    const CLEARWATER = "1ZwreKwoYqGBbg6n62SjI3f7lnQIvGysK";
    const MURKWATER = "1mdv3M47st4RZbCW5PpRFtI_P046EVlKm";
    const p: PrintProject = {
      v: 1,
      name: "Both mode",
      cards: [
        {
          id: "pw1",
          name: "Clearwater Pathway // Murkwater Pathway",
          count: 1,
          backName: "Murkwater Pathway",
          front: { src: "mpc", id: CLEARWATER, dpi: 1200 },
          back: { src: "mpc", id: MURKWATER, dpi: 1200 },
        },
      ],
      back: { src: "yama", id: "magic-back", picked: true },
      settings: scmLetter({ dfcBacks: "both", dfcOwnSheet: false }),
    };
    const placed = paginate(p.cards, p.settings, grid(p.settings))[0]!;
    expect(placed).toHaveLength(2);
    const picked: string[] = [];
    await render(
      <SheetPreview
        project={p}
        placed={placed}
        side="back"
        sheet={0}
        total={1}
        onPick={(_card, face) => picked.push(face)}
        label="Both mode backs"
        made="2026-12-17"
      />,
    );
    const slots = [...host.querySelectorAll<HTMLButtonElement>("button.pp-slot")];
    expect(slots).toHaveLength(2);
    expect(slots[0]!.title).toContain("deck front");
    expect(slots[0]!.getAttribute("aria-label")).toContain("deck front");
    expect(slots[1]!.title).toContain("Murkwater Pathway");
    expect(slots[1]!.getAttribute("aria-label")).toContain("Murkwater Pathway");
    await act(async () => {
      slots[0]!.click();
      slots[1]!.click();
    });
    expect(picked).toEqual(["cardBack", "back"]);
  });

  it("shows Reprint badges on marked slots and toggles reprint selection when onToggleReprint is set", async () => {
    const p: PrintProject = {
      v: 1,
      name: "Reprint pick",
      cards: [
        {
          id: "pw1",
          name: "Clearwater Pathway // Murkwater Pathway",
          count: 1,
          backName: "Murkwater Pathway",
          front: { src: "mpc", id: "1ZwreKwoYqGBbg6n62SjI3f7lnQIvGysK", dpi: 1200 },
          back: { src: "mpc", id: "1mdv3M47st4RZbCW5PpRFtI_P046EVlKm", dpi: 1200 },
        },
      ],
      back: { src: "yama", id: "magic-back", picked: true },
      settings: scmLetter({ dfcBacks: "both", dfcOwnSheet: false }),
    };
    const placed = paginate(p.cards, p.settings, grid(p.settings))[0]!;
    const toggled: string[] = [];
    await render(
      <SheetPreview
        project={p}
        placed={placed}
        side="front"
        sheet={0}
        total={1}
        markedKeys={new Set([placedKey(placed[0]!)])}
        onToggleReprint={(pl) => toggled.push(placedKey(pl))}
        label="Reprint pick sheet"
        made="2026-12-17"
      />,
    );
    const slots = [...host.querySelectorAll<HTMLButtonElement>("button.pp-slot")];
    expect(slots).toHaveLength(2);
    expect(slots[0]!.classList.contains("is-reprint")).toBe(true);
    expect(slots[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(slots[0]!.getAttribute("aria-label")).toContain("Unmark");
    expect(slots[0]!.getAttribute("aria-label")).toContain("deck front");
    expect(slots[1]!.classList.contains("is-reprint")).toBe(false);
    expect(slots[1]!.getAttribute("aria-pressed")).toBe("false");
    expect(slots[1]!.getAttribute("aria-label")).toContain("Mark");
    expect(slots[1]!.getAttribute("aria-label")).toContain("two-sided");
    expect(host.querySelectorAll(".pp-slot-badge")).toHaveLength(1);

    await act(async () => {
      slots[0]!.click();
      slots[1]!.click();
    });
    expect(toggled).toEqual([placedKey(placed[0]!), placedKey(placed[1]!)]);
  });
});

it("previews the marked back with the artwork offset and no guides or labels", async () => {
  const p = makeProject(scmLetter({ page: "a4", pageW: 210, pageH: 297, flip: "hand-same", cutMat: "electrostatic", backOffsetX: 0.1, backOffsetY: -1.9 }));
  const placed = paginate(p.cards, p.settings, grid(p.settings))[0]!;
  const marks = () => host.querySelectorAll('.pp-guides rect[fill="#000"]');
  await render(<SheetPreview project={p} placed={placed} side="back" cutMarks="both" label="Backs" />);
  expect(marks()).toHaveLength(5);
  expect(marks()[0]!.parentElement!.getAttribute("transform")).toBe("translate(0.1 -1.9)");
  expect(host.querySelectorAll(".pp-guides :is(text, polygon, line)")).toHaveLength(0);
  await render(<SheetPreview project={p} placed={placed} side="front" cutMarks="back" label="Fronts" />);
  expect(marks()).toHaveLength(0);
  await render(<SheetPreview project={p} placed={placed} side="front" cutMarks="both" label="Fronts" />);
  expect(marks()).toHaveLength(5);
});
