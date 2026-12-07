// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CARD_SIZES, cleanSettings, DEFAULT_SETTINGS, PAGE_SIZES, scmSettings, type PrintSettings } from "@yama/core/print";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), api: mock.api }));
import { LayoutPanel } from "./LayoutPanel";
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
    expect(host.textContent).toContain("Cut settings that worked for this paper: Cardstock, Plain, blade 6, force 30, speed 3, 2 passes.");
  });

  it("turns a Cameo 5 Alpha's 4-mark sheet that prints in its scan bands back to 3 marks", async () => {
    let s = letter({ scmBorderless: true, scmMarks: 4 });
    const set = vi.fn((f: (x: PrintSettings) => PrintSettings) => {
      s = f(s);
    });
    await show(<LayoutPanel settings={s} set={set} />);
    expect(host.textContent).toContain("print in the bands a Cameo 5 Alpha scans for 4 marks");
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
    await show(<LayoutPanel settings={s} set={set} />);
    const input = host.querySelector<HTMLInputElement>('input[placeholder="Cardstock, Plain"]')!;
    const type = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await show(<LayoutPanel settings={s} set={set} />);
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
    await show(<LayoutPanel settings={s} set={set} />);
    const input = [...host.querySelectorAll(".pp-num")].find((f) => f.textContent?.startsWith("Force"))!.querySelector("input")!;
    const type = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await show(<LayoutPanel settings={s} set={set} />);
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
});
