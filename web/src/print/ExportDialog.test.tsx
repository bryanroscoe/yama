// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_SETTINGS, placedKey, reprintProject, scmSettings, type PrintProject } from "@yama/core/print";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  buildPdf: vi.fn(),
  buildZip: vi.fn(),
  cutTemplateStudio3File: vi.fn(),
  saveFile: vi.fn(),
  loadFrontScanFile: vi.fn(),
  drawScanOverlay: vi.fn(),
  putLog: vi.fn(),
  putCutFile: vi.fn(),
  listProfiles: vi.fn(),
}));

vi.mock("./render", async (orig) => ({
  ...(await orig<typeof import("./render")>()),
  buildPdf: mocks.buildPdf,
  buildZip: mocks.buildZip,
  cutTemplateStudio3File: mocks.cutTemplateStudio3File,
}));

vi.mock("./api", async (orig) => ({
  ...(await orig<typeof import("./api")>()),
  putLog: mocks.putLog,
  putCutFile: mocks.putCutFile,
  listProfiles: mocks.listProfiles,
}));

vi.mock("../download", async (orig) => ({
  ...(await orig<typeof import("../download")>()),
  saveFile: mocks.saveFile,
}));

vi.mock("./frontScanBrowser", async (orig) => {
  const actual = await orig<typeof import("./frontScanBrowser")>();
  return {
    ...actual,
    loadFrontScanFile: mocks.loadFrontScanFile,
    drawScanOverlay: mocks.drawScanOverlay,
  };
});

import { ExportDialog, matchingProfile, mpcOrderOf } from "./ExportDialog";

const SOL = "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE";
const BACK = "1LrVX0pUcye9n_0RtaDNVl2xPrQgn7CYf";

function makeProject(copies = 12): PrintProject {
  return {
    v: 1,
    name: "Test deck",
    cards: [{ id: "c1", name: "Sol Ring", count: copies, front: { src: "mpc", id: SOL, dpi: 1200 } }],
    back: { src: "mpc", id: BACK, dpi: 1200 },
    settings: scmSettings({
      ...DEFAULT_SETTINGS,
      page: "letter",
      card: "standard",
      flip: "hand",
      backRotate: 0.35,
      backOffsetX: 0.2,
      backOffsetY: -0.8,
    }),
  };
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  mocks.buildPdf.mockReset();
  mocks.buildPdf.mockResolvedValue({ blob: new Blob(["%PDF-1.7"], { type: "application/pdf" }), report: { upscaled: {}, covered: 0, engine: null } });
  mocks.cutTemplateStudio3File.mockReset();
  mocks.cutTemplateStudio3File.mockReturnValue(new Blob(["studio3"], { type: "application/octet-stream" }));
  mocks.putCutFile.mockReset();
  mocks.putCutFile.mockResolvedValue({});
  mocks.listProfiles.mockReset();
  mocks.listProfiles.mockResolvedValue({ profiles: [], max: 50 });
  mocks.putLog.mockReset();
  mocks.putLog.mockImplementation(async (id: string, body: Record<string, unknown>) => ({
    id,
    project_id: body.project_id ?? null,
    project_name: "Test deck",
    profile_name: null,
    mode: body.mode ?? "fronts",
    sheets: body.sheets ?? 1,
    cards: body.cards ?? 0,
    pages: body.pages ?? null,
    dpi: body.dpi ?? 1200,
    printer: "",
    outcome: null,
    note: "",
    cuts: [],
    printed_at: "2026-12-17T12:00:00Z",
  }));
  mocks.saveFile.mockReset();
  mocks.saveFile.mockResolvedValue(undefined);
  mocks.loadFrontScanFile.mockReset();
  mocks.drawScanOverlay.mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
});

async function show(
  project: PrintProject,
  opts: { projectId?: string; initialScope?: "all" | "reprint"; onChange?: (f: (p: PrintProject) => PrintProject, group?: string | null) => void } = {},
) {
  await act(async () =>
    root.render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <ExportDialog project={project} projectId={opts.projectId} initialScope={opts.initialScope} onChange={opts.onChange} onClose={() => {}} />
        </QueryClientProvider>
      </StrictMode>,
    ),
  );
}

const findButton = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const findSummary = (substr: string) => [...document.querySelectorAll("summary")].find((el) => el.textContent?.includes(substr));

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("ExportDialog one-time back adjustment", () => {
  it("shows one-time adjustment only in Backs only mode and builds PDF with temporary override without mutating project", async () => {
    const project = makeProject(12); // 2 sheets of 8
    const origSettings = { ...project.settings };
    await show(project);

    // Hidden in Fronts mode.
    expect(findSummary("One-time back adjustment")).toBeUndefined();

    // Switch to Backs only.
    await act(async () => findButton("Backs only")!.click());
    const summary = findSummary("One-time back adjustment");
    expect(summary).toBeDefined();

    // Open the disclosure and enter manual one-time values.
    await act(async () => summary!.click());
    const turnInput = [...document.querySelectorAll<HTMLInputElement>("label")].find((l) => l.textContent?.includes("Turn the backs"))?.querySelector("input")!;
    const rightInput = [...document.querySelectorAll<HTMLInputElement>("label")].find((l) => l.textContent?.includes("Backs right"))?.querySelector("input")!;
    await act(async () => {
      setInputValue(turnInput, "-0.45");
      setInputValue(rightInput, "-1.5");
    });

    // Multi-sheet warning appears while 2 sheets are selected.
    expect(document.body.textContent).toContain("Applies to all 2 selected sheets");
    expect(document.body.textContent).toContain("saved profile unchanged");

    // Narrow to sheet 2 only -> multi-sheet warning clears.
    const rangeInput = document.querySelector<HTMLInputElement>('input[placeholder="1-2"]')!;
    await act(async () => setInputValue(rangeInput, "2"));
    expect(document.body.textContent).not.toContain("Applies to all 2 selected sheets");

    // Build PDF -> receives overridden back settings, while project.settings stays untouched.
    await act(async () => findButton("Make the PDF")!.click());
    expect(mocks.buildPdf).toHaveBeenCalledTimes(1);
    const [passedProject, passedMode, passedOpts] = mocks.buildPdf.mock.calls[0]!;
    expect(passedMode).toBe("backs");
    expect(passedOpts.pages).toEqual([1]);
    expect(passedProject.settings.backRotate).toBe(-0.45);
    expect(passedProject.settings.backOffsetX).toBe(-1.5);
    expect(passedProject.settings.backOffsetY).toBe(-0.8);
    expect(project.settings).toEqual(origSettings);

    // Clear one-time adjustment -> resets cleanly to project's saved values.
    await act(async () => findButton("Clear one-time adjustment")!.click());
    expect(document.body.textContent).not.toContain("saved profile unchanged");
  });

  it("populates one-time back settings from a scanned crooked front and supports saving a baseline", async () => {
    const project = makeProject(8); // 1 sheet
    const g = { pageW: 279.4, pageH: 215.9 };
    const dpi = 200;
    const pxPerMm = dpi / 25.4;
    const width = Math.round(g.pageW * pxPerMm);
    const height = Math.round(g.pageH * pxPerMm);
    const gray = new Uint8Array(width * height).fill(244);

    // Paint the 3 SCM registration marks shifted by (+1.5 mm right, -1.0 mm down) in layout coords.
    const shiftX = 1.5;
    const shiftY = -1.0;
    const paint = (rx: number, ry: number, rw: number, rh: number) => {
      const x0 = Math.max(0, Math.floor((rx + shiftX) * pxPerMm) - 1);
      const x1 = Math.min(width - 1, Math.ceil((rx + rw + shiftX) * pxPerMm) + 1);
      const y0 = Math.max(0, Math.floor((ry + shiftY) * pxPerMm) - 1);
      const y1 = Math.min(height - 1, Math.ceil((ry + rh + shiftY) * pxPerMm) + 1);
      for (let y = y0; y <= y1; y++) {
        const my = (y + 0.5) / pxPerMm - shiftY;
        if (my < ry || my > ry + rh) continue;
        for (let x = x0; x <= x1; x++) {
          const mx = (x + 0.5) / pxPerMm - shiftX;
          if (mx >= rx && mx <= rx + rw) gray[y * width + x] = 15;
        }
      }
    };
    paint(9.5, 9.5, 6, 6); // square
    paint(279.4 - 10 - 8.04, 9.5, 8.54, 1); // TR h
    paint(279.4 - 10.5, 9.5, 1, 8.54); // TR v
    paint(9.5, 215.9 - 10.5, 8.54, 1); // BL h
    paint(9.5, 215.9 - 10 - 8.04, 1, 8.54); // BL v

    mocks.loadFrontScanFile.mockResolvedValue({
      fileName: "crooked-front.png",
      origWidth: width,
      origHeight: height,
      downscale: 1,
      rawFileDpi: { dpiX: 200, dpiY: 200, source: "png-phys" },
      scan: { width, height, gray },
      previewCanvas: document.createElement("canvas"),
    });

    await show(project);
    await act(async () => findButton("Backs only")!.click());
    await act(async () => findSummary("One-time back adjustment")!.click());

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["fake"], "crooked-front.png", { type: "image/png" });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await vi.waitFor(() => expect(document.body.textContent).toContain("Locked onto 3 marks at 200 dpi"));
    // Front shifted +1.5 R, -1.0 D -> mirrored X (-1.5) + saved 0.2 = -1.3; Y (-1.0) + saved -0.8 = -1.8.
    expect(document.body.textContent).toMatch(/1\.5\d mm right/);
    expect(document.body.textContent).toMatch(/1\.0\d mm up/);

    await act(async () => findButton("Make the PDF")!.click());
    const [passedProject] = mocks.buildPdf.mock.calls[0]!;
    expect(passedProject.settings.backOffsetX).toBeCloseTo(-1.3, 1);
    expect(passedProject.settings.backOffsetY).toBeCloseTo(-1.8, 1);

    // Save this scan as the straight-front baseline -> clears one-time override and stores in localStorage.
    await act(async () => findButton("Save as straight-front baseline")!.click());
    expect(document.body.textContent).toContain("Using saved straight-front baseline");
    expect(document.body.textContent).not.toContain("saved profile unchanged");

    // Re-set a manual override, then switch to Fronts -> override does not leak into Fronts PDF.
    const rightInput = [...document.querySelectorAll<HTMLInputElement>("label")].find((l) => l.textContent?.includes("Backs right"))?.querySelector("input")!;
    await act(async () => setInputValue(rightInput, "-2.0"));
    expect(document.body.textContent).toContain("saved profile unchanged");
    await act(async () => findButton("Fronts")!.click());
    expect(document.body.textContent).not.toContain("saved profile unchanged");
    await act(async () => findButton("Make the PDF")!.click());
    expect(mocks.buildPdf.mock.calls[1]![0].settings).toEqual(project.settings);
  });

  it("clears the previous scan override when a replacement scan fails mark detection or decoding", async () => {
    const project = makeProject(8);
    const g = { pageW: 279.4, pageH: 215.9 };
    const dpi = 200;
    const pxPerMm = dpi / 25.4;
    const width = Math.round(g.pageW * pxPerMm);
    const height = Math.round(g.pageH * pxPerMm);
    const validGray = new Uint8Array(width * height).fill(244);
    const paint = (rx: number, ry: number, rw: number, rh: number) => {
      for (let y = Math.floor((ry + 1.2) * pxPerMm); y <= Math.ceil((ry + rh + 1.2) * pxPerMm); y++) {
        for (let x = Math.floor((rx + 1.5) * pxPerMm); x <= Math.ceil((rx + rw + 1.5) * pxPerMm); x++) {
          if (x >= 0 && x < width && y >= 0 && y < height) validGray[y * width + x] = 15;
        }
      }
    };
    paint(9.5, 9.5, 6, 6);
    paint(279.4 - 10 - 8.04, 9.5, 8.54, 1);
    paint(279.4 - 10.5, 9.5, 1, 8.54);
    paint(9.5, 215.9 - 10.5, 8.54, 1);
    paint(9.5, 215.9 - 10 - 8.04, 1, 8.54);

    // First scan succeeds and sets an active one-time override.
    mocks.loadFrontScanFile.mockResolvedValueOnce({
      fileName: "good.png",
      origWidth: width,
      origHeight: height,
      downscale: 1,
      rawFileDpi: { dpiX: 200, dpiY: 200, source: "png-phys" },
      scan: { width, height, gray: validGray },
      previewCanvas: document.createElement("canvas"),
    });
    await show(project);
    await act(async () => findButton("Backs only")!.click());
    await act(async () => findSummary("One-time back adjustment")!.click());
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [new File(["ok"], "good.png", { type: "image/png" })], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("saved profile unchanged"));

    // Replacement scan is blank (fails mark detection) -> stale override must be cleared!
    mocks.loadFrontScanFile.mockResolvedValueOnce({
      fileName: "blank.png",
      origWidth: width,
      origHeight: height,
      downscale: 1,
      rawFileDpi: { dpiX: 200, dpiY: 200, source: "png-phys" },
      scan: { width, height, gray: new Uint8Array(width * height).fill(244) },
      previewCanvas: document.createElement("canvas"),
    });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [new File(["blank"], "blank.png", { type: "image/png" })], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Couldn't find all 3 Silhouette registration marks"));
    expect(document.body.textContent).not.toContain("saved profile unchanged");
    await act(async () => findButton("Make the PDF")!.click());
    expect(mocks.buildPdf.mock.calls[0]![0].settings).toEqual(project.settings);
  });

  it("matches a saved profile whose legacy JSON still carries backGauges", () => {
    const project = makeProject(8);
    const legacy = {
      id: "p1",
      name: "ET-8550 Glossy",
      printer: "ET-8550",
      paper: "Glossy",
      notes: "",
      default: true,
      settings: { ...project.settings, backGauges: true },
      created_at: "2026-12-16T00:00:00Z",
      updated_at: "2026-12-16T00:00:00Z",
    };
    expect(matchingProfile(project.settings, [legacy])?.id).toBe("p1");
  });

  it("cuts with the cutter's offset as it is now, notes the file, and shows what to choose when printing", async () => {
    client.setQueryData(["me"], { id: "u1", email: "pat@example.com", display_name: "Pat", is_admin: false });
    const base = makeProject(8);
    const project = { ...base, settings: { ...base.settings, profileId: "matte001", liveCutOffset: true, cutShiftX: 0, cutShiftY: -0.6 } };
    const profile = (cutShiftY: number) => ({
      id: "matte001", name: "Matte", printer: "ET-8550", paper: "Matte 250g", cutter: "CAMEO 5 Alpha", notes: "", default: true, settings: { ...base.settings, cutShiftY },
      numbers: { cut_offset: "gear" }, gear_numbers: { cut_offset: { [base.settings.cutMat]: { cutShiftX: 0, cutShiftY } } },
      preset: { id: "preset01", chosen: true, name: "ICC - Matte (Letter)", computer: "Studio", thick: true },
      created_at: "2026-12-06T10:00:00Z", updated_at: "2026-12-06T10:00:00Z",
    });
    client.setQueryData(["print-profiles"], { profiles: [profile(-0.6)], max: 50 }, { updatedAt: Date.now() - 5000 });
    // Measured again on another device since this page read it.
    mocks.listProfiles.mockResolvedValue({ profiles: [profile(-0.2)], max: 50 });
    await show(project, { projectId: "project-0001" });
    expect(document.querySelector("section[aria-label='In your print dialog']")!.textContent).toMatch(/Choose paper size Letter.*ICC - Matte \(Letter\)/);
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Studio file (.studio3"))!.click());
    await vi.waitFor(() => expect(mocks.putCutFile).toHaveBeenCalled());
    expect(mocks.cutTemplateStudio3File.mock.calls[0]![0]).toMatchObject({ cutShiftY: -0.2 });
    expect(mocks.putCutFile.mock.calls[0]![1]).toEqual({ project_id: "project-0001", profile_id: "matte001", mat: base.settings.cutMat, offset: { cutShiftX: 0, cutShiftY: -0.2 }, format: "studio3" });
  });

  it("makes the pictures with the profile's colour as it is now", async () => {
    client.setQueryData(["me"], { id: "u1", email: "pat@example.com", display_name: "Pat", is_admin: false });
    const base = makeProject(8);
    const project = { ...base, settings: { ...base.settings, profileId: "matte001", liveColour: true, brightness: 5 } };
    const profile = (brightness: number) => ({
      id: "matte001", name: "Matte", printer: "ET-8550", paper: "Matte 250g", notes: "", default: true, settings: { ...base.settings, brightness }, numbers: { colour: "gear" }, gear_numbers: { colour: { "": { brightness, contrast: 0, saturation: 0, gamma: 1 } } },
      created_at: "2026-12-06T10:00:00Z", updated_at: "2026-12-06T10:00:00Z",
    });
    client.setQueryData(["print-profiles"], { profiles: [profile(5)], max: 50 }, { updatedAt: Date.now() - 5000 });
    mocks.listProfiles.mockResolvedValue({ profiles: [profile(12)], max: 50 });
    mocks.buildZip.mockResolvedValue(new Blob(["zip"]));
    await show(project, { projectId: "project-0001" });
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Card pictures (ZIP)"))!.click());
    await vi.waitFor(() => expect(mocks.buildZip).toHaveBeenCalled());
    expect(mocks.buildZip.mock.calls[0]![0].settings).toMatchObject({ brightness: 12 });
  });

  it("offers one-time opposite-face back pairing for already-printed split DFC sheets, per slot, composable with back alignment", async () => {
    const CLEARWATER = "1ZwreKwoYqGBbg6n62SjI3f7lnQIvGysK";
    const MURKWATER = "1mdv3M47st4RZbCW5PpRFtI_P046EVlKm";
    const splitProject: PrintProject = {
      ...makeProject(5),
      cards: [
        { id: "c1", name: "Sol Ring", count: 5, front: { src: "mpc", id: SOL, dpi: 1200 } },
        {
          id: "pw1",
          name: "Clearwater Pathway // Murkwater Pathway",
          count: 1,
          backName: "Murkwater Pathway",
          front: { src: "mpc", id: CLEARWATER, dpi: 1200 },
          back: { src: "mpc", id: MURKWATER, dpi: 1200 },
        },
        { id: "c2", name: "Gitaxian Probe", count: 1, front: { src: "mpc", id: SOL, dpi: 1200 } },
      ],
      settings: scmSettings({
        ...DEFAULT_SETTINGS,
        page: "letter",
        card: "standard",
        flip: "hand",
        dfcBacks: "beside",
        dfcOwnSheet: false,
        backRotate: 0.35,
        backOffsetX: 0.2,
        backOffsetY: -0.8,
      }),
    };
    const origSettings = { ...splitProject.settings };
    await show(splitProject);

    // Fronts mode warns that DFCs are split and does not show the one-time backs pairing toggle.
    expect(document.body.textContent).toContain("8 printed faces — 1 double-faced split");
    expect(document.body.textContent).toContain("are split into 2 separate cards");
    expect(document.body.textContent).not.toContain("Print opposite face behind split double-faced cards");

    // Switch to Backs only -> shows one-time pairing option for slots 6 and 7.
    await act(async () => findButton("Backs only")!.click());
    expect(document.body.textContent).toContain("Print opposite face behind split double-faced cards (this print only)");
    expect(document.body.textContent).toContain("Clearwater Pathway, Murkwater Pathway");

    const masterCheckbox = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Print opposite face behind split double-faced cards"),
    )!;
    await act(async () => masterCheckbox.click());
    expect(document.body.textContent).toContain("Slot 6: Clearwater Pathway front → Murkwater Pathway on back");
    expect(document.body.textContent).toContain("Slot 7: Murkwater Pathway front → Clearwater Pathway on back");
    expect(document.body.textContent).toContain("Preview sheet 1 backs as they will print");
    // Each slot checkbox keeps its full description in a single <span> beside the checkbox (2 grid children).
    const slot6Checkbox = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Slot 6: Clearwater Pathway"),
    );
    expect(slot6Checkbox?.closest("label")?.children.length).toBe(2);

    // Also set a one-time back alignment offset to prove both compose cleanly without mutating project.
    await act(async () => findSummary("One-time back adjustment")!.click());
    const rightInput = [...document.querySelectorAll<HTMLInputElement>("label")].find((l) => l.textContent?.includes("Backs right"))?.querySelector("input")!;
    await act(async () => setInputValue(rightInput, "-1.2"));

    // Build PDF with both slots paired -> receives both placedKeys and overridden backOffsetX.
    await act(async () => findButton("Make the PDF")!.click());
    expect(mocks.buildPdf).toHaveBeenCalledTimes(1);
    const [p1, mode1, opts1] = mocks.buildPdf.mock.calls[0]!;
    expect(mode1).toBe("backs");
    expect(p1.settings.backOffsetX).toBe(-1.2);
    expect([...(opts1.pairSplitBacks as Set<string>)]).toEqual([
      placedKey({ card: splitProject.cards[1]!, copy: 0, face: "front" }),
      placedKey({ card: splitProject.cards[1]!, copy: 0, face: "back" }),
    ]);
    expect(splitProject.settings).toEqual(origSettings);

    // Uncheck Slot 7 (Murkwater Pathway) -> only Slot 6 stays paired; Slot 7 reverts to card back.
    const slot7Checkbox = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Slot 7:"),
    )!;
    await act(async () => slot7Checkbox.click());
    expect(document.body.textContent).toContain("Slot 7: Murkwater Pathway front → card back");

    await act(async () => findButton("Make the PDF")!.click());
    const [, , opts2] = mocks.buildPdf.mock.calls[1]!;
    expect([...(opts2.pairSplitBacks as Set<string>)]).toEqual([placedKey({ card: splitProject.cards[1]!, copy: 0, face: "front" })]);

    // Switching back to Fronts must not leak pairSplitBacks into the fronts PDF.
    await act(async () => findButton("Fronts")!.click());
    await act(async () => findButton("Make the PDF")!.click());
    expect(mocks.buildPdf.mock.calls[2]![2].pairSplitBacks).toBeUndefined();
  });

  it("blocks PDF with missing face name (not a false blank-back warning) when a paired split DFC lacks its back image", async () => {
    const project: PrintProject = {
      ...makeProject(1),
      cards: [
        {
          id: "pw1",
          name: "Clearwater Pathway // Murkwater Pathway",
          count: 1,
          backName: "Murkwater Pathway",
          front: { src: "mpc", id: SOL, dpi: 1200 },
          back: null,
        },
      ],
      settings: scmSettings({ ...DEFAULT_SETTINGS, dfcBacks: "beside" }),
    };
    await show(project);
    await act(async () => findButton("Backs only")!.click());
    const masterCheckbox = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Print opposite face behind split double-faced cards"),
    )!;
    await act(async () => masterCheckbox.click());
    expect(document.body.textContent).toContain("No picture yet for Murkwater Pathway");
    expect(document.body.textContent).not.toContain("no card back is chosen");
    expect(findButton("Make the PDF")!.disabled).toBe(true);
  });

  it("describes unchecked split slots as blank when the project has no common card back", async () => {
    const CLEARWATER = "1ZwreKwoYqGBbg6n62SjI3f7lnQIvGysK";
    const MURKWATER = "1mdv3M47st4RZbCW5PpRFtI_P046EVlKm";
    const backlessSplit: PrintProject = {
      ...makeProject(1),
      back: null,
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
      settings: scmSettings({ ...DEFAULT_SETTINGS, dfcBacks: "beside" }),
    };
    await show(backlessSplit);
    await act(async () => findButton("Backs only")!.click());
    expect(document.body.textContent).toContain("will stay blank on the back unless checked");
    expect(document.body.textContent).not.toContain("regular card back");

    const masterCheckbox = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Print opposite face behind split double-faced cards"),
    );
    await act(async () => masterCheckbox!.click());
    expect(document.body.textContent).toContain("leave its back blank instead");
    const slot2 = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Slot 2: Murkwater Pathway"),
    );
    await act(async () => slot2!.click());
    expect(document.body.textContent).toContain("Slot 2: Murkwater Pathway front → blank back");
  });

  it("reminds that two-sided DFC back faces print on the backs pass when exporting Fronts with dfcBacks behind", async () => {
    const project: PrintProject = {
      ...makeProject(1),
      cards: [
        {
          id: "pw1",
          name: "Clearwater Pathway // Murkwater Pathway",
          count: 1,
          backName: "Murkwater Pathway",
          front: { src: "mpc", id: SOL, dpi: 1200 },
          back: { src: "mpc", id: BACK, dpi: 1200 },
        },
      ],
      settings: scmSettings({ ...DEFAULT_SETTINGS, dfcBacks: "behind" }),
    };
    await show(project);
    expect(document.body.textContent).toContain("1 double-faced card on sheet 1 will print its back face on the Backs only");
    expect(document.body.textContent).toContain("How to print double-faced cards");
    // Hand-flip settings must not recommend automatic duplex in the DFC printing guide.
    expect(document.body.textContent).toContain("don't use the printer's automatic duplex");
    // Long-edge duplex settings guide automatic duplex on the long edge.
    await show({ ...project, settings: { ...project.settings, flip: "long" } });
    expect(document.body.textContent).toContain("automatic duplex on the long edge");
  });

  it("offers Regular backs / Two-sided quick range buttons and handles Sleeve + two-sided with dfcOwnSheet and MPC orders", async () => {
    const CLEARWATER = "1ZwreKwoYqGBbg6n62SjI3f7lnQIvGysK";
    const MURKWATER = "1mdv3M47st4RZbCW5PpRFtI_P046EVlKm";
    const bothOwn: PrintProject = {
      ...makeProject(2),
      cards: [
        { id: "c1", name: "Sol Ring", count: 2, front: { src: "mpc", id: SOL, dpi: 1200 } },
        {
          id: "pw1",
          name: "Clearwater Pathway // Murkwater Pathway",
          count: 1,
          backName: "Murkwater Pathway",
          front: { src: "mpc", id: CLEARWATER, dpi: 1200 },
          back: { src: "mpc", id: MURKWATER, dpi: 1200 },
        },
      ],
      settings: scmSettings({ ...DEFAULT_SETTINGS, dfcBacks: "both", dfcOwnSheet: true }),
    };

    // MPC order emits 4 cards total: 2 Sol Ring + 1 normal-backed sleeve copy + 1 two-sided copy.
    const { order, problem } = mpcOrderOf(bothOwn, "(S30) Standard Smooth", false);
    expect(problem).toBeNull();
    expect(order!.quantity).toBe(4);
    expect(order!.backs).toEqual([expect.objectContaining({ id: MURKWATER, slots: [3] })]);

    await show(bothOwn);
    expect(document.body.textContent).toContain("3 cards (4 printed — 1 double-faced as front in deck + two-sided) on 2 sheets");
    expect(findButton("All (1–2)")).toBeDefined();
    expect(findButton("Regular backs (1)")).toBeDefined();
    expect(findButton("Two-sided (2)")).toBeDefined();

    // Selecting Two-sided (2) sets the range input to "2" and exports only page index 1.
    await act(async () => findButton("Two-sided (2)")!.click());
    await act(async () => findButton("Backs only")!.click());
    expect(document.body.textContent).toContain("Sheet 1 has regular backs only. Sheet 2 has 1 two-sided double-faced card.");
    expect(document.body.textContent).not.toContain("·");
    await act(async () => findButton("Make the PDF")!.click());
    expect(mocks.buildPdf).toHaveBeenCalledTimes(1);
    expect(mocks.buildPdf.mock.calls[0]![2].pages).toEqual([1]);

    // Two two-sided cards: both in the MPC order with their back face, both on the double-faced sheet.
    const pair: PrintProject = { ...bothOwn, settings: { ...bothOwn.settings, dfcBacks: "pair" } };
    expect(mpcOrderOf(pair, "(S30) Standard Smooth", false).order!.backs).toEqual([expect.objectContaining({ id: MURKWATER, slots: [2, 3] })]);
    await show(pair);
    expect(document.body.textContent).toContain("3 cards (4 printed — 1 double-faced twice, for the deck and the deck box) on 2 sheets");

    // Without a common card back, Backs only warns on Regular backs (sheet 1, including the sleeve copy), not on Two-sided (sheet 2).
    await show({ ...bothOwn, back: null });
    await act(async () => findButton("Backs only")!.click());
    await act(async () => findButton("Regular backs (1)")!.click());
    expect(document.body.textContent).toContain("No card on the sheets chosen has a back to print");
    await act(async () => findButton("Two-sided (2)")!.click());
    expect(document.body.textContent).not.toContain("no card back is chosen");
    expect(document.body.textContent).not.toContain("No card on the sheets chosen has a back to print");
  });
});

describe("ExportDialog selective card reprints", () => {
  it("packs selected cards onto fresh reprint sheets, builds matching PDF and Studio cut slots, logs reprint, and keeps marks until cleared", async () => {
    const CLEARWATER = "1ZwreKwoYqGBbg6n62SjI3f7lnQIvGysK";
    const MURKWATER = "1mdv3M47st4RZbCW5PpRFtI_P046EVlKm";
    client.setQueryData(["me"], { id: "u1", email: "pat@example.com", display_name: "Pat", is_admin: false });
    const fullProject: PrintProject = {
      v: 1,
      name: "Commander Deck",
      cards: [
        ...Array.from({ length: 10 }, (_, i) => ({
          id: `c${i}`,
          name: `Card ${i + 1}`,
          count: 1,
          front: { src: "mpc" as const, id: SOL, dpi: 1200 },
          ...(i === 1 || i === 4 || i === 8 ? { reprints: ["0"] } : {}),
        })),
        {
          id: "pw1",
          name: "Clearwater Pathway // Murkwater Pathway",
          count: 1,
          backName: "Murkwater Pathway",
          front: { src: "mpc" as const, id: CLEARWATER, dpi: 1200 },
          back: { src: "mpc" as const, id: MURKWATER, dpi: 1200 },
          reprints: ["0:front"], // sleeve copy only!
        },
      ],
      back: { src: "mpc", id: BACK, dpi: 1200 },
      settings: scmSettings({ ...DEFAULT_SETTINGS, page: "letter", card: "standard", flip: "hand", dfcBacks: "both", dfcOwnSheet: true }),
    };

    let live = fullProject;
    const onChange = vi.fn((f: (p: PrintProject) => PrintProject) => {
      live = f(live);
    });

    await show(live, { projectId: "proj-1", initialScope: "reprint", onChange });
    expect(document.body.textContent).toContain("Print reprints");
    // 3 regular cards + 1 sleeve-only copy of Clearwater Pathway = 4 cards on 1 sheet of 4 x 2 (no two-sided sheet!).
    expect(document.body.textContent).toContain("4 cards on 1 sheet of 4 × 2");

    // Make the PDF -> passes derived reprint project named "(reprint)" and logs pages: "reprint".
    await act(async () => findButton("Make the PDF")!.click());
    expect(mocks.buildPdf).toHaveBeenCalledTimes(1);
    const [passedProject, passedMode] = mocks.buildPdf.mock.calls[0]!;
    expect(passedMode).toBe("fronts");
    expect(passedProject.name).toBe("Commander Deck (reprint)");
    expect(passedProject.cards).toHaveLength(4);
    expect(mocks.saveFile).toHaveBeenCalledWith(expect.any(Blob), "Commander Deck (reprint).pdf");
    expect(mocks.putLog).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ project_id: "proj-1", mode: "fronts", sheets: 1, cards: 4, pages: "reprint" }),
    );

    // Studio cut file cuts ONLY the 4 occupied reprint slots [0, 1, 2, 3], named "(reprint)".
    await act(async () => findButton("Studio file (.studio3)")!.click());
    expect(mocks.cutTemplateStudio3File).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: "Commander Deck (reprint)" }), [0, 1, 2, 3]);
    expect(mocks.saveFile).toHaveBeenLastCalledWith(expect.any(Blob), "Commander Deck (reprint) cut.studio3");

    // Reprint marks are NOT auto-cleared; user can clear explicitly when finished.
    expect(live.cards.filter((c) => c.reprints?.length).length).toBe(4);
    await act(async () => findButton("Clear reprint marks")!.click());
    expect(live.cards.filter((c) => c.reprints?.length).length).toBe(0);
  });

  it("lets a viewer check cards directly inside ExportDialog without onChange and stays fresh after project updates", async () => {
    const ART_V2 = "1ZwreKwoYqGBbg6n62SjI3f7lnQIvGysK";
    const project: PrintProject = {
      ...makeProject(12),
      cards: [
        { id: "c1", name: "Sol Ring", count: 1, front: { src: "mpc", id: SOL, dpi: 1200 } },
        { id: "c2", name: "Arcane Signet", count: 1, front: { src: "mpc", id: SOL, dpi: 1200 } },
        { id: "c3", name: "Command Tower", count: 1, front: { src: "mpc", id: SOL, dpi: 1200 } },
      ],
    };
    await show(project);

    // Switch to Selected cards inside the dialog -> opens inline checklist automatically.
    await act(async () => findButton("Selected cards")!.click());
    expect(document.body.textContent).toContain("No cards selected to reprint yet.");
    expect(findButton("Make the PDF")!.disabled).toBe(true);

    // Check 2 cards right inside the dialog.
    const solBox = document.querySelector<HTMLInputElement>('input[aria-label="Mark Sol Ring for reprint"]')!;
    const towerBox = document.querySelector<HTMLInputElement>('input[aria-label="Mark Command Tower for reprint"]')!;
    await act(async () => {
      solBox.click();
      towerBox.click();
    });
    expect(document.body.textContent).toContain("2 cards on 1 sheet");
    expect(findButton("Make the PDF")!.disabled).toBe(false);

    // Simulate a live shared-project refresh updating Sol Ring's art and adding a 4th card.
    const refreshed: PrintProject = {
      ...project,
      cards: [
        { id: "c1", name: "Sol Ring", count: 1, front: { src: "mpc", id: ART_V2, dpi: 1200 } },
        { id: "c2", name: "Arcane Signet", count: 1, front: { src: "mpc", id: SOL, dpi: 1200 } },
        { id: "c3", name: "Command Tower", count: 1, front: { src: "mpc", id: SOL, dpi: 1200 } },
        { id: "c4", name: "Fellwar Stone", count: 2, front: { src: "mpc", id: SOL, dpi: 1200 } },
      ],
    };
    await show(refreshed);

    // Selected cards keeps local marks on c1 and c3, but exports Sol Ring's refreshed ART_V2!
    await act(async () => findButton("Make the PDF")!.click());
    expect(mocks.buildPdf.mock.calls[0]![0].cards.map((c: { name: string }) => c.name)).toEqual(["Sol Ring", "Command Tower"]);
    expect(mocks.buildPdf.mock.calls[0]![0].cards[0].front.id).toBe(ART_V2);

    // Switching back to All cards uses the refreshed project (5 copies, updated Sol Ring art).
    await act(async () => findButton("All cards (5)")!.click());
    await act(async () => findButton("Make the PDF")!.click());
    expect(mocks.buildPdf.mock.calls[1]![0].cards).toHaveLength(4);
    expect(mocks.buildPdf.mock.calls[1]![0].cards[0].front.id).toBe(ART_V2);
  });

  it("clears a stale multi-sheet range permanently when unchecking shrinks a reprint to 1 sheet and later regrows", async () => {
    const project: PrintProject = {
      ...makeProject(1),
      cards: Array.from({ length: 10 }, (_, i) => ({
        id: `c${i}`,
        name: `Card ${i + 1}`,
        count: 1,
        reprints: ["0"],
        front: { src: "mpc" as const, id: SOL, dpi: 1200 },
      })),
    }; // 10 cards on 4x2 = 2 reprint sheets
    await show(project, { initialScope: "reprint" });
    const rangeInput = document.querySelector<HTMLInputElement>('input[placeholder="1-2"]')!;
    await act(async () => setInputValue(rangeInput, "2"));
    expect(findButton("Make the PDF")!.disabled).toBe(false);

    // Uncheck 3 cards -> drops to 7 cards (1 sheet); Make the PDF exports sheet 1.
    await act(async () => findSummary("Change selected cards")!.click());
    for (const idx of [1, 2, 3]) {
      const box = document.querySelector<HTMLInputElement>(`input[aria-label="Unmark Card ${idx} for reprint"]`)!;
      await act(async () => box.click());
    }
    expect(document.body.textContent).toContain("7 cards on 1 sheet");
    await act(async () => findButton("Make the PDF")!.click());
    expect(mocks.buildPdf.mock.calls[0]![2].pages).toEqual([0]);

    // Re-check 2 cards -> regrows to 9 cards (2 sheets); stale "2" must NOT come back!
    for (const idx of [1, 2]) {
      const box = document.querySelector<HTMLInputElement>(`input[aria-label="Mark Card ${idx} for reprint"]`)!;
      await act(async () => box.click());
    }
    expect(document.body.textContent).toContain("9 cards on 2 sheets");
    expect(document.querySelector<HTMLInputElement>('input[placeholder="1-2"]')!.value).toBe("");
    await act(async () => findButton("Make the PDF")!.click());
    expect(mocks.buildPdf.mock.calls[1]![2].pages).toEqual([0, 1]);
  });

  it("preserves opposite-face back pairing for single-face split DFC reprints and resets one-time overrides when switching scope", async () => {
    const CLEARWATER = "1ZwreKwoYqGBbg6n62SjI3f7lnQIvGysK";
    const MURKWATER = "1mdv3M47st4RZbCW5PpRFtI_P046EVlKm";
    const splitProject: PrintProject = {
      ...makeProject(1),
      cards: [
        { id: "c1", name: "Sol Ring", count: 1, front: { src: "mpc", id: SOL, dpi: 1200 } },
        {
          id: "pw1",
          name: "Clearwater Pathway // Murkwater Pathway",
          count: 1,
          backName: "Murkwater Pathway",
          front: { src: "mpc", id: CLEARWATER, dpi: 1200 },
          back: { src: "mpc", id: MURKWATER, dpi: 1200 },
          reprints: ["0:back"], // back face only!
        },
      ],
      settings: scmSettings({ ...DEFAULT_SETTINGS, dfcBacks: "beside", backOffsetX: 0.2 }),
    };

    // Single-face back-only reprint in MPC order emits the back face art on the front with the regular card back.
    const { order: mpcReprint, problem: mpcProblem } = mpcOrderOf(
      { ...splitProject, cards: [{ ...splitProject.cards[1]!, id: "pw1#back", besideFace: "back" }] },
      "(S30) Standard Smooth",
      false,
    );
    expect(mpcProblem).toBeNull();
    expect(mpcReprint!.quantity).toBe(1);
    expect(mpcReprint!.fronts).toEqual([expect.objectContaining({ id: MURKWATER, slots: [0] })]);
    expect(mpcReprint!.backs).toEqual([]);

    // Asymmetric split reprint (["0:front", "1:back"]) emits TWO separate regular-backed MPC cards, not 1 duplex card.
    const asymProject: PrintProject = {
      ...splitProject,
      cards: [{ ...splitProject.cards[1]!, count: 2, reprints: ["0:front", "1:back"] }],
    };
    const { order: asymMpc, problem: asymProblem } = mpcOrderOf(reprintProject(asymProject), "(S30) Standard Smooth", false);
    expect(asymProblem).toBeNull();
    expect(asymMpc!.quantity).toBe(2);
    expect(asymMpc!.fronts).toEqual([
      expect.objectContaining({ id: CLEARWATER, slots: [0] }),
      expect.objectContaining({ id: MURKWATER, slots: [1] }),
    ]);
    expect(asymMpc!.backs).toEqual([]);
    await show(asymProject, { initialScope: "reprint" });
    expect(document.body.textContent).toContain("2 cards on 1 sheet");

    await show(splitProject, { initialScope: "reprint" });
    await act(async () => findButton("Backs only")!.click());

    // Single-face split reprint still offers opposite-face pairing (Murkwater front -> Clearwater on back).
    const pairBox = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Print opposite face behind split double-faced cards"),
    )!;
    expect(pairBox).toBeDefined();
    await act(async () => pairBox.click());
    expect(document.body.textContent).toContain("Slot 1: Murkwater Pathway front → Clearwater Pathway on back");

    // Set a one-time back alignment override while in Selected cards scope.
    await act(async () => findSummary("One-time back adjustment")!.click());
    const rightInput = [...document.querySelectorAll<HTMLInputElement>("label")].find((l) => l.textContent?.includes("Backs right"))?.querySelector("input")!;
    await act(async () => setInputValue(rightInput, "-1.8"));
    expect(document.body.textContent).toContain("saved profile unchanged");

    await act(async () => findButton("Make the PDF")!.click());
    const [p1, mode1, opts1] = mocks.buildPdf.mock.calls[0]!;
    expect(mode1).toBe("backs");
    expect(p1.settings.backOffsetX).toBe(-1.8);
    expect((opts1.pairSplitBacks as Set<string>).size).toBe(1);

    // Changing the reprint selection resets both pairing and one-time alignment overrides so an
    // old sheet's correction or pairing never silently applies to newly packed sheets.
    await act(async () => findSummary("Change selected cards")!.click());
    const solBox = document.querySelector<HTMLInputElement>('input[aria-label="Mark Sol Ring for reprint"]')!;
    await act(async () => solBox.click());
    expect(document.body.textContent).not.toContain("saved profile unchanged");
    const pairBoxAfterEdit = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Print opposite face behind split double-faced cards"),
    )!;
    expect(pairBoxAfterEdit.checked).toBe(false);

    // Re-enable pairing & alignment, then switch scope to All cards -> both reset cleanly too!
    await act(async () => pairBoxAfterEdit.click());
    await act(async () => findSummary("One-time back adjustment")!.click());
    const rightInput2 = [...document.querySelectorAll<HTMLInputElement>("label")].find((l) => l.textContent?.includes("Backs right"))?.querySelector("input")!;
    await act(async () => setInputValue(rightInput2, "-1.4"));
    expect(document.body.textContent).toContain("saved profile unchanged");

    await act(async () => findButton("All cards (2)")!.click());
    expect(document.body.textContent).not.toContain("saved profile unchanged");
    const pairBoxAfter = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.closest("label")?.textContent?.includes("Print opposite face behind split double-faced cards"),
    )!;
    expect(pairBoxAfter.checked).toBe(false);

    await act(async () => findButton("Make the PDF")!.click());
    const [p2, , opts2] = mocks.buildPdf.mock.calls[1]!;
    expect(p2.settings.backOffsetX).toBe(0.2);
    expect(opts2.pairSplitBacks).toBeUndefined();
  });

  it("uses exported PDF page numbers in ranged duplex reprint previews", async () => {
    const project: PrintProject = {
      ...makeProject(1),
      cards: Array.from({ length: 10 }, (_, i) => ({
        id: `c${i}`,
        name: `Card ${i + 1}`,
        count: 1,
        reprints: ["0"],
        front: { src: "mpc" as const, id: SOL, dpi: 1200 },
      })),
    }; // 10 cards on 4x2 = 2 reprint sheets
    await show(project, { initialScope: "reprint" });
    await act(async () => findButton("Fronts and backs")!.click());
    const rangeInput = document.querySelector<HTMLInputElement>('input[placeholder="1-2"]')!;
    await act(async () => setInputValue(rangeInput, "2"));
    await act(async () => findSummary("Preview reprint sheet")!.click());
    const previewText = document.querySelector(".pp-export-reprint-preview")?.textContent ?? "";
    expect(previewText).toContain("sheet 2 of 2");
    expect(previewText).toContain("PAGE 2:");
    expect(previewText).not.toContain("PAGE 4:");
  });
});

it("opts into matching back marks and Studio slots for one manual duplex export", async () => {
  const project = makeProject(2);
  project.settings = scmSettings({ ...project.settings, page: "a4", pageW: 210, pageH: 297, flip: "hand-same", cutMat: "electrostatic" });
  await show(project);
  const toggle = () => findButton("Back");
  expect(toggle()).toBeUndefined();
  await act(async () => findButton("Fronts and backs")!.click());
  expect(toggle()?.getAttribute("aria-pressed")).toBe("false");
  await act(async () => toggle()!.click());
  expect(document.body.textContent).toContain("backs up");
  expect(document.body.textContent).not.toContain("Square (■) end");
  expect(document.body.textContent).not.toContain("fronts up");
  await act(async () => findButton("Make the PDF")!.click());
  expect(mocks.buildPdf.mock.calls[0]![2]).toMatchObject({ cutMarks: "back" });
  await act(async () => findButton("Studio file (.studio3, Electrostatic)")!.click());
  expect(mocks.cutTemplateStudio3File.mock.calls[0]![2]).toEqual([4, 5]);
  expect(mocks.saveFile.mock.calls[1]![1]).toContain("backs up");
  await act(async () => findButton("Fronts")!.click());
  await act(async () => findButton("Fronts and backs")!.click());
  expect(toggle()?.getAttribute("aria-pressed")).toBe("false");
});

it("keeps both faces marked while switching between matching front and back files", async () => {
  const project = makeProject(2);
  project.settings = { ...scmSettings({ ...project.settings, page: "a4", flip: "hand-same", cutMat: "electrostatic" }), registration: "silhouette", registrationInset: 10, skip: [1], offsetY: 0.3 };
  await show(project);
  const click = (name: string) => act(async () => findButton(name)!.click());
  await click("Fronts and backs");
  await click("Both sides");
  expect(document.body.textContent).toContain("Print the fronts first");
  expect(document.body.textContent).not.toContain("either side can go first");
  await click("Make the PDF");
  await click("Front cut (.studio3)");
  await click("Backs up");
  await click("Back cut (.studio3)");
  await click("Make the PDF");
  expect(mocks.buildPdf.mock.calls.map(c => c[2].cutMarks)).toEqual(["both", "both"]);
  expect(mocks.cutTemplateStudio3File.mock.calls.map(c => [c[0].offsetY, c[0].skip, c[2]])).toEqual([
    [0.3, [1], [0, 2]], [-0.3, [5], [4, 6]],
  ]);
  expect(mocks.saveFile.mock.calls.map(c => c[1])).toEqual([
    expect.stringContaining("marks on both sides"), expect.stringContaining("fronts up"),
    expect.stringContaining("backs up"), mocks.saveFile.mock.calls[0]![1],
  ]);
  await click("Backs only");
  expect(findButton("Both sides")).toBeUndefined();
  const addMarks = [...document.querySelectorAll("label")].find(l => l.textContent?.includes("Add cutting marks"))!.querySelector("input")!;
  expect(addMarks.checked).toBe(false);
  await act(async () => addMarks.click());
  await click("Make the PDF");
  expect(mocks.buildPdf.mock.calls.at(-1)!.slice(1)).toMatchObject(["backs", { cutMarks: "back" }]);
  await click("Studio file (.studio3, Electrostatic)");
  expect(mocks.cutTemplateStudio3File.mock.calls.at(-1)![2]).toEqual([4, 6]);
});
