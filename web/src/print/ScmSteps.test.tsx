// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CARD_SIZES, cleanSettings, DEFAULT_SETTINGS, PAGE_SIZES, scmSettings, type PrintProject, type PrintSettings } from "@yama/core/print";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), api: mock.api }));
import { ExportDialog } from "./ExportDialog";
import { LayoutPanel, RECOMMENDED } from "./LayoutPanel";
import { cutWords, ScmSteps } from "./ScmSteps";

const letter = (over: Partial<PrintSettings> = {}): PrintSettings =>
  scmSettings({ ...DEFAULT_SETTINGS, page: "letter", pageW: PAGE_SIZES.letter.w, pageH: PAGE_SIZES.letter.h, card: "standard", cardW: CARD_SIZES.standard.w, cardH: CARD_SIZES.standard.h, registration: "scm", ...over });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  mock.api.mockReset();
  mock.api.mockImplementation(async (path: string) => {
    if (path === "/api/me") return null;
    if (path === "/api/print/profiles") return { profiles: [], max: 50 };
    throw new Error(`unexpected ${path}`);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
});

const show = async (node: React.ReactNode) => {
  await act(async () => root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
};

describe("cutting with Silhouette Card Maker", () => {
  it("says which machine to choose in Studio for the marks the sheet has", async () => {
    await show(<ScmSteps s={letter()} />);
    expect(host.textContent).toContain("On a Cameo 5 Alpha choose CAMEO 5, not CAMEO 5α");
    expect(host.textContent).toContain("a square top left and an L top right and bottom left");
    await show(<ScmSteps s={letter({ scmMarks: 4 })} />);
    expect(host.textContent).toContain("set Machine to CAMEO 5α");
    expect(host.textContent).toContain("an L in every corner");
  });

  it("gives the sizes to measure, the mat placement and the plain paper size", async () => {
    await show(<ScmSteps s={letter()} />);
    expect(host.textContent).toContain("257 × 178.5 mm");
    expect(host.textContent).toContain("259.4 × 195.9 mm apart");
    expect(host.textContent).toContain("the plain Letter paper size, not its borderless one");
    expect(host.textContent).toContain("fronts up");
    expect(host.textContent).toContain("against the grid's top left corner");
    await show(<ScmSteps s={letter({ scmBorderless: true })} />);
    expect(host.textContent).toContain("6.5 mm in from the grid's top and left edges");
  });

  it("names the cut settings noted for the paper", async () => {
    expect(cutWords(DEFAULT_SETTINGS)).toBeNull();
    const s = letter({ cutMaterial: "Cardstock, Plain", cutDepth: 6, cutForce: 30, cutSpeed: 3, cutPasses: 2 });
    expect(cutWords(s)).toBe("Cardstock, Plain, blade 6, force 30, speed 3, 2 passes");
    await show(<ScmSteps s={s} />);
    expect(host.textContent).toContain("Cut settings noted for this paper: Cardstock, Plain, blade 6, force 30, speed 3, 2 passes.");
  });

  it("says what Bryan learned printing and cutting at home on 8 Dec 2026", async () => {
    await show(<ScmSteps s={letter({ flip: "hand" })} />);
    const text = host.textContent!;
    // Studio gets the template alone.
    expect(text).toContain("open only that in Silhouette Studio");
    expect(text).toContain("Don't place or import the PDF in Studio");
    // Printer settings, and banding is the printer's, not the file's.
    expect(text).toContain("quality High, a thick matte paper type and High Speed off, and feed the card stock from the rear feed");
    expect(text).toContain("paper advance (banding), not the file: run its Horizontal Alignment");
    expect(text).toContain("Vertical Alignment");
    // Turned over by hand, other end first.
    expect(text).toContain("print page 1 (the fronts), turn the sheet over, and put the other end into the printer first, the end the note and arrows on the fronts point at,");
    expect(text).toContain("Don't use the printer's duplex");
    // Dry before cutting; what to change when a cut doesn't go through, in order.
    expect(text).toContain("Let the print dry overnight, or at least several hours");
    expect(text).toContain("damp tears instead of cutting");
    expect(text).toContain("lower the speed to 3; then 2 passes, or 3 if that's still short; then raise the force");
    expect(text).toContain("miss in the same spots every time mean the sheet is lifting or the mat isn't gripping there; misses in random spots call for more force");
    // No sticky note (the Alpha doesn't pause between reading the marks and cutting): an empty slot instead.
    expect(text).not.toMatch(/sticky note/i);
    expect(text).toContain("If a mark still misreads, leave the slot nearest it empty");
    expect(text).toContain("left white around the marks");
    // 10 Dec 2026 cutting lessons: blade depth 5-6, peeling sticky mat face-down, Electrostatic Mat.
    expect(text).toContain("blade depth 5 to 6 for thick card stock");
    expect(text).toContain("flip the mat face-down on the table and peel the mat away from the cards");
    expect(text).toContain("Electrostatic Mat");
    // A duplex turn says how to switch to the hand turn.
    await show(<ScmSteps s={letter({ flip: "long" })} />);
    expect(host.textContent).toContain("Choose By hand under Backs");
  });

  it("offers the hand turn, feed-note toggle, feed guide and cleared corners across the layout tabs", async () => {
    let s = letter({ flip: "long" });
    const set = vi.fn((f: (x: PrintSettings) => PrintSettings) => {
      s = cleanSettings(f(s));
    });
    const tab = async (name: string) => {
      const btn = [...host.querySelectorAll("button")].find((b) => b.textContent === name)!;
      await act(async () => btn.click());
    };
    await show(<LayoutPanel settings={s} set={set} />);
    await tab("Backs");
    const hand = [...host.querySelectorAll("button")].find((b) => b.textContent === "By hand, other end first")!;
    await act(async () => hand.click());
    expect(s.flip).toBe("hand");
    await show(<LayoutPanel settings={s} set={set} />);
    expect(host.textContent).toContain("Square (■) end goes in first");
    const feedBox = [...host.querySelectorAll("label")].find((l) => l.textContent?.includes("Print turn-over directions on both sides"))!.querySelector("input")!;
    expect(feedBox.checked).toBe(true);
    await act(async () => feedBox.click());
    expect(s.feedNotes).toBe(false);

    await tab("Cutter");
    const clear = [...host.querySelectorAll("label")].find((l) => l.textContent?.includes("Leave the fronts white around the marks"))!.querySelector("input")!;
    expect(clear.checked).toBe(true);
    await act(async () => clear.click());
    expect(s.scmClearCorners).toBe(false);
  });

  it("marks one recommended choice in each setting, whichever is chosen, and changes nothing by marking", async () => {
    const set = vi.fn();
    const tagged = () => [...host.querySelectorAll(".segment-tag")].map((t) => t.closest("button")!.textContent);
    await show(<LayoutPanel settings={letter({ flip: "hand" })} set={set} initialTab="backs" />);
    expect(tagged()).toEqual(["By hand, same end first Recommended", "Two-sided for deck and deck box (2 cards) Recommended"]);
    const pressed = [...host.querySelectorAll("button")].find((b) => b.textContent === "By hand, other end first")!;
    expect(pressed.getAttribute("aria-pressed")).toBe("true");
    const tab = async (name: string) => act(async () => [...host.querySelectorAll<HTMLButtonElement>(".pp-layout-tabs button")].find((b) => b.textContent === name)!.click());
    await tab("Cutter");
    expect(tagged()).toEqual(["3 corners (any machine) Recommended"]);
    await tab("Quality");
    expect(tagged()).toEqual(["1200 Recommended", "AI Recommended", "Best quality Recommended", "MPC Autofill first Recommended"]);
    expect(host.textContent).toContain("Best quality (recommended)");
    expect(set).not.toHaveBeenCalled();
  });

  it("recommends what a new project starts with, but for the turn", () => {
    const { flip, ...rest } = RECOMMENDED;
    expect(DEFAULT_SETTINGS).toMatchObject(rest);
    // Same end first is recommended; the default waits for sheets printed both ways (ARCHITECTURE.md, 22 Dec 2026).
    expect(flip).toBe("hand-same");
  });

  it("opens each tab's help with the recommended way, a sheet with no cutter included", async () => {
    await show(<LayoutPanel settings={cleanSettings({ ...DEFAULT_SETTINGS })} set={vi.fn()} />);
    for (const [name, says] of [
      ["Sheet", "Bleed 1 mm"],
      ["Backs", "Only add this sheet to the log"],
      ["Cutter", "Cutting by hand: None"],
      ["Quality", "600 dpi and Smaller file"],
    ] as const) {
      await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".pp-layout-tabs button")].find((b) => b.textContent === name)!.click());
      await act(async () => host.querySelector<HTMLButtonElement>(".pp-tab-head .help-pop-button")!.click());
      const help = host.querySelector(".pp-tab-head .help-pop-body")!;
      expect(help.querySelector("p")!.textContent).toBe("Recommended");
      expect(help.textContent).toContain(says);
    }
  });

  it("warns in Backs when turn-over directions cannot fit on the sheet", async () => {
    const s = letter({ scmBorderless: true, scmMarks: 4, flip: "hand" });
    await show(<LayoutPanel settings={s} set={vi.fn()} initialTab="backs" />);
    expect(host.textContent).toContain("4-mark scan bands cover the margin here");
  });

  it("keeps an unsaved profile draft across layout tab switches", async () => {
    await show(<LayoutPanel settings={letter()} set={vi.fn()} initialTab="profiles" />);
    const saveBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "New profile")!;
    await act(async () => saveBtn.click());
    const nameInput = [...host.querySelectorAll("label")].find((l) => l.textContent?.includes("Profile name"))!.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput, "ET-8550 Glossy");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sheetBtn = [...host.querySelectorAll<HTMLButtonElement>(".pp-layout-tabs button")].find((b) => b.textContent === "Sheet")!;
    const profilesBtn = [...host.querySelectorAll<HTMLButtonElement>(".pp-layout-tabs button")].find((b) => b.textContent === "Profiles")!;
    await act(async () => sheetBtn.click());
    await act(async () => profilesBtn.click());
    const restored = [...host.querySelectorAll("label")].find((l) => l.textContent?.includes("Profile name"))!.querySelector("input")!;
    expect(restored.value).toBe("ET-8550 Glossy");
  });

  it("turns a Cameo 5 Alpha's 4-mark sheet that prints in its scan bands back to 3 marks", async () => {
    let s = letter({ scmBorderless: true, scmMarks: 4 });
    const set = vi.fn((f: (x: PrintSettings) => PrintSettings) => {
      s = f(s);
    });
    await show(<LayoutPanel settings={s} set={set} />);
    expect(host.textContent).toContain("sit where a Cameo 5 Alpha scans for 4 marks");
    const button = [...host.querySelectorAll("button")].find((b) => b.textContent === "Use 3 marks")!;
    await act(async () => button.click());
    expect(s.scmMarks).toBe(3);
    await show(<LayoutPanel settings={s} set={set} />);
    expect(host.textContent).not.toContain("scans for 4 marks");
  });

  it("keeps the space typed between words of the material's name, and trims it when the field is left", async () => {
    let s = letter();
    const set = vi.fn((f: (x: PrintSettings) => PrintSettings) => {
      s = cleanSettings(f(s));
    });
    await show(<LayoutPanel settings={s} set={set} initialTab="cutter" />);
    const input = host.querySelector<HTMLInputElement>('input[placeholder="Cardstock, Plain"]')!;
    const type = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await show(<LayoutPanel settings={s} set={set} initialTab="cutter" />);
    };
    await type("Cardstock ");
    expect(s.cutMaterial).toBe("Cardstock ");
    await type("Cardstock Plain ");
    await act(async () => {
      input.focus();
      input.blur();
    });
    expect(s.cutMaterial).toBe("Cardstock Plain");
  });

  it("lets a cut setting be retyped through a number out of range", async () => {
    let s = letter({ cutForce: 30 });
    const set = vi.fn((f: (x: PrintSettings) => PrintSettings) => {
      s = cleanSettings(f(s));
    });
    await show(<LayoutPanel settings={s} set={set} initialTab="cutter" />);
    const input = [...host.querySelectorAll(".pp-num")].find((f) => f.textContent?.startsWith("Force"))!.querySelector("input")!;
    const type = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await show(<LayoutPanel settings={s} set={set} initialTab="cutter" />);
    };
    // Deleting the 3 of 30 leaves 0, out of range: kept as typed, the setting unchanged.
    await type("0");
    expect(s.cutForce).toBe(30);
    expect(input.value).toBe("0");
    await type("20");
    expect(s.cutForce).toBe(20);
    await type("");
    expect(s.cutForce).toBeNull();
  });

  it("offers A4 sheets a Studio file on both mats, with the page Studio will show, and says to try plain paper first", async () => {
    const a4 = (over: Partial<PrintSettings> = {}) => scmSettings({ ...DEFAULT_SETTINGS, page: "a4", pageW: PAGE_SIZES.a4.w, pageH: PAGE_SIZES.a4.h, ...over });
    const button = (words: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === words)!;
    await show(<LayoutPanel settings={a4()} set={() => {}} initialTab="cutter" />);
    expect(button("Studio file (.studio3)").disabled).toBe(false);
    expect(button("DXF (Studio Free)").disabled).toBe(false);
    expect(host.textContent).toContain("make the first sheet plain paper");
    expect(host.textContent).not.toContain("custom page with");

    await show(<LayoutPanel settings={a4({ cutMat: "electrostatic" })} set={() => {}} initialTab="cutter" />);
    expect(button("Studio file (.studio3)").disabled).toBe(false);
    expect(host.textContent).toContain("Uses a 297 × 297 mm custom page with a 97 mm bottom mark inset");
    await show(<ScmSteps s={a4({ cutMat: "electrostatic" })} />);
    expect(host.textContent).toContain("ready-to-open .studio3 cut file");
    expect(host.textContent).toContain("uses a 297 × 297 mm custom page with a 97 mm bottom mark inset");
    expect(host.textContent).toContain("make the first sheet plain paper");

    // Letter says what it did, with no such warning.
    await show(<ScmSteps s={letter({ cutMat: "electrostatic" })} />);
    expect(host.textContent).toContain("uses an 11 × 11 in custom page with a 73.5 mm bottom mark inset");
    expect(host.textContent).not.toContain("make the first sheet plain paper");

    // Four marks, borderless and other papers: why not, with the DXF still there.
    const a3 = scmSettings({ ...DEFAULT_SETTINGS, page: "a3", pageW: PAGE_SIZES.a3.w, pageH: PAGE_SIZES.a3.h });
    for (const [s, why] of [[a4({ scmMarks: 4 }), "3-corner registration marks"], [a4({ scmBorderless: true }), "borderless sheets use"], [a3, "US Letter and A4 paper only"]] as const) {
      await show(<LayoutPanel settings={s} set={() => {}} initialTab="cutter" />);
      expect(button("Studio file (.studio3)").disabled).toBe(true);
      expect(button("DXF (Studio Free)").disabled).toBe(false);
      expect(host.textContent).toContain(why);
      expect(host.textContent).not.toContain("make the first sheet plain paper");
    }
  });

  it("says to try plain paper first in the Print dialog once, with or without the cutting steps", async () => {
    const card = { id: "c1", name: "Sol Ring", count: 8, front: { src: "mpc" as const, id: "1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1", dpi: 1200 } };
    const project = (over: Partial<PrintSettings>): PrintProject => ({
      v: 1, name: "A4", back: null, cards: [card],
      settings: { ...scmSettings({ ...DEFAULT_SETTINGS, page: "a4", pageW: PAGE_SIZES.a4.w, pageH: PAGE_SIZES.a4.h }), ...over },
    });
    // Moved 1 mm, the sheet no longer matches Card Maker's template, so its steps are left out; the Studio file is still offered.
    for (const [offsetX, steps] of [[0, true], [1, false]] as const) {
      await show(<ExportDialog key={offsetX} project={project({ offsetX })} onClose={() => {}} />);
      const said = document.body.textContent!;
      expect([...document.body.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Studio file (.studio3"))).toBe(true);
      expect(said.includes("Cutting it with Silhouette Card Maker")).toBe(steps);
      expect(said.split("make the first sheet plain paper")).toHaveLength(2);
    }
  });

  it("supports Electrostatic 12x12 Mat, Cut offset, force up to 50, and custom Silhouette mode steps", async () => {
    let s = letter();
    const set = vi.fn((f: (x: PrintSettings) => PrintSettings) => {
      s = cleanSettings(f(s));
    });
    await show(<LayoutPanel settings={s} set={set} initialTab="cutter" />);
    const esBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Electrostatic 12 × 12 in"))!;
    await act(async () => esBtn.click());
    expect(s.cutMat).toBe("electrostatic");
    await show(<LayoutPanel settings={s} set={set} initialTab="cutter" />);
    expect(host.textContent).toContain("Studio file (.studio3)");
    expect(host.textContent).toContain("Cut test sheet (PDF)");
    expect(host.textContent).toContain("DXF (Studio Free)");
    expect(host.textContent).toContain("Force (1 to 50)");

    // Electrostatic steps include bed power, 3.9 mm mat warning, and don't-unload-mat recovery.
    await show(<ScmSteps s={s} />);
    expect(host.textContent).toContain("Electrostatic Mat (12 × 12 in)");
    expect(host.textContent).toContain("3.9 mm");
    expect(host.textContent).toContain("bed power ON");
    expect(host.textContent).toContain("don't unload the mat yet");
    expect(host.textContent).toContain("260.4 × 196.9 mm outside edge to outside edge");

    // Custom Silhouette layout renders steps with DXF As-is guidance on paper Studio files aren't made for.
    const customA3 = cleanSettings({ ...DEFAULT_SETTINGS, page: "a3", pageW: PAGE_SIZES.a3.w, pageH: PAGE_SIZES.a3.h, registration: "silhouette", columns: 3, rows: 2, landscape: true });
    await show(<ScmSteps s={customA3} />);
    expect(host.textContent).toContain("Open: As-is");
    expect(host.textContent).toContain("Center to Page");

    // Partial slot selection (1 card on 3×2 A3 landscape) gives single-card Move To placement instead of Center to Page.
    await show(<ScmSteps s={customA3} slots={[0]} />);
    expect(host.textContent).toContain("63 × 88 mm");
    expect(host.textContent).toContain("Transform → Move To");
    expect(host.textContent).not.toContain("Center to Page");

    // Saved Cut offset reminds user to add remaining readings on follow-up tests, and uses project's occupied slots for border check.
    const oneCardProject: PrintProject = {
      v: 1,
      name: "One card",
      cards: [{ id: "c1", name: "Sol Ring", count: 1, front: null }],
      back: null,
      settings: letter({ cutShiftX: -2 }),
    };
    await show(<LayoutPanel settings={oneCardProject.settings} set={set} project={oneCardProject} initialTab="cutter" />);
    expect(host.textContent).toContain("Add any remaining shift to these numbers");
    // Full 8-card grid with cutShiftX = -2 would exceed right cut border, but single occupied slot [0] fits.
    const studioBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Studio file (.studio3)")!;
    expect(studioBtn.disabled).toBe(false);

    // ExportDialog uses the selected sheet range for cut border validation, DXF placement, and mixed-sheet warning.
    const twoSheetProject: PrintProject = {
      v: 1,
      name: "Nine cards",
      cards: [{ id: "c1", name: "Sol Ring", count: 9, front: { src: "mpc", id: "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE", dpi: 1200 } }],
      back: null,
      settings: letter({ cutShiftX: -2 }),
    };
    await show(<ExportDialog project={twoSheetProject} onClose={() => {}} />);
    const dlg = () => document.querySelector("[role=dialog]")!;
    expect(dlg().textContent).toContain("Selected sheets have different numbers of cards");
    const exportStudioBtn = () => [...dlg().querySelectorAll("button")].find((b) => b.textContent?.startsWith("Studio file (.studio3"))!;
    // All sheets (1-2) includes full sheet 1 whose right column crosses the cut border when cutShiftX = -2.
    expect(exportStudioBtn().disabled).toBe(true);
    // Selecting only sheet 2 (1 card in slot 0) clears the cut-border block and the mixed-sheet warning.
    const rangeInput = [...dlg().querySelectorAll("label")].find((l) => l.textContent?.includes("Sheets (1 to 2"))!.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(rangeInput, "2");
      rangeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(dlg().textContent).not.toContain("Selected sheets have different numbers of cards");
    expect(exportStudioBtn().disabled).toBe(false);

    // SCM fallback without .studio3 (e.g. 4-mark Letter with partial sheet 2 and cutShiftX = 1) shows DXF placement and Registration Marks setup instead of only the unmodified upstream template.
    const shiftedFourMark: PrintProject = {
      v: 1,
      name: "Four mark shifted",
      cards: [{ id: "c1", name: "Sol Ring", count: 9, front: { src: "mpc", id: "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE", dpi: 1200 } }],
      back: null,
      settings: letter({ scmMarks: 4, cutShiftX: 1 }),
    };
    await show(<ExportDialog project={shiftedFourMark} onClose={() => {}} />);
    const rangeInput4 = [...dlg().querySelectorAll("label")].find((l) => l.textContent?.includes("Sheets (1 to 2"))!.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(rangeInput4, "2");
      rangeInput4.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(dlg().textContent).toContain("Open: As-is");
    expect(dlg().textContent).toContain("63 × 88 mm");
    expect(dlg().textContent).toContain("Transform → Move To");
    expect(dlg().textContent).toContain("Turn on Type 1 Registration Marks");

    // Borderless SCM with a partial sheet uses the +13 mm virtual Studio media size, 10 mm Studio mark inset, and +6.5 mm shifted Move To coordinates (matching the 6.5 mm mat offset).
    await show(<ScmSteps s={letter({ scmBorderless: true })} slots={[0]} />);
    expect(host.textContent).toContain("228.9 × 292.4 mm");
    expect(host.textContent).toContain("inset 10 mm");
    expect(host.textContent).not.toContain("inset 3.5 mm");
    expect(host.textContent).toContain("at top-left (18.7, 12.9) mm");
    expect(host.textContent).toContain("6.5 mm in from the grid's top and left edges");

    // 4-mark A4 puts cards inside Cameo 5 Alpha scan bands: Cut test sheet (PDF) is disabled alongside regular PDF export.
    const a4FourMark: PrintProject = {
      v: 1,
      name: "A4 four mark",
      cards: [{ id: "c1", name: "Sol Ring", count: 8, front: { src: "mpc", id: "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE", dpi: 1200 } }],
      back: null,
      settings: scmSettings({ ...DEFAULT_SETTINGS, page: "a4", pageW: PAGE_SIZES.a4.w, pageH: PAGE_SIZES.a4.h, scmMarks: 4 }),
    };
    await show(<ExportDialog project={a4FourMark} onClose={() => {}} />);
    const cutTestBtn = [...dlg().querySelectorAll("button")].find((b) => b.textContent === "Cut test sheet (PDF)")!;
    expect(cutTestBtn.disabled).toBe(true);
  });
});
