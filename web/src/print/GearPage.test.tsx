// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ api: vi.fn(), ask: vi.fn() }));
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), api: mock.api }));
vi.mock("../components/confirm", () => ({ ask: mock.ask }));
import type { Gear } from "./api";
import { answerGear, fakeGear } from "./fakeGear";
import { GearPage } from "./GearPage";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
let gear: Gear;
let writes: { path: string; method: string; json?: unknown }[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  writes = [];
  gear = fakeGear(
    { printer: { printer1: "ET-8550" }, paper: { paperm01: "Matte 250g", paperg01: "Glossy" }, cutter: { cutter01: "CAMEO 5 Alpha" } },
    {
      setups: [
        { printer_id: "printer1", paper_id: "paperm01", backs: { "hand-same/landscape": { backRotate: 0, backOffsetX: 0, backOffsetY: 0.4 } }, colour: null, calibration_log: [], presets: [] },
        { printer_id: "printer1", paper_id: "paperg01", backs: {}, colour: null, calibration_log: [], presets: [] },
      ] as unknown as Gear["setups"],
    },
  );
  gear.printers[0]!.profiles = gear.papers[0]!.profiles = [{ id: "matte001", name: "Matte" }];
  gear.cutters[0]!.offsets = { electrostatic: { cutShiftX: 0, cutShiftY: -0.2 } };
  mock.ask.mockReset();
  mock.api.mockReset();
  mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: unknown }) => {
    if (init?.method) writes.push({ path, method: init.method, json: init.json });
    const made = answerGear(gear, path, init);
    if (made) return made;
    throw new Error(`unexpected ${path}`);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
});

const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const show = async () => {
  const router = createMemoryRouter([{ path: "/print/gear", element: <GearPage /> }], { initialEntries: ["/print/gear"] });
  await act(async () => root.render(<QueryClientProvider client={client}>{<RouterProvider router={router} />}</QueryClientProvider>));
  await settle();
};
const row = (name: string) => [...host.querySelectorAll<HTMLElement>(".pp-profile")].find((r) => r.querySelector("h3")?.textContent === name)!;
const press = async (label: string, within: ParentNode = host) => {
  await act(async () => [...within.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === label)!.click());
  await settle();
};
const fill = (label: string, value: string, within: ParentNode = host) =>
  act(async () => {
    const el = [...within.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select")!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });

describe("printers, papers and cutters", () => {
  it("shows what was measured, and what wasn't, for each", async () => {
    await show();
    expect(row("ET-8550 with Matte 250g").textContent).toContain("0.4");
    expect(row("ET-8550 with Glossy").textContent).toContain("Not calibrated");
    expect(row("CAMEO 5 Alpha").textContent).toContain("Electrostatic matCut offset");
    expect(row("ET-8550 with Matte 250g").querySelector("a")!.getAttribute("href")).toBe("/print/calibrate?profile=matte001");
  });

  it("adds a paper, and sends only what's changed on one", async () => {
    await show();
    await press("Add a paper");
    await fill("Name", "Crown 300g");
    await fill("Size", "a4");
    await press("Save");
    const added = gear.papers.at(-1)!;
    expect(writes[0]).toEqual({ path: `/api/print/gear/${added.id}`, method: "PUT", json: { kind: "paper", name: "Crown 300g", page: "a4" } });
    await press("Edit Glossy");
    await fill("Notes", "Dries slowly", row("Matte 250g").parentElement!);
    await press("Save");
    expect(writes[1]).toEqual({ path: "/api/print/gear/paperg01", method: "PUT", json: { notes: "Dries slowly" } });
    expect(row("Glossy").textContent).toContain("Dries slowly");
  });

  it("merges two papers only after saying which numbers stay", async () => {
    await show();
    await act(async () => row("Glossy").querySelector<HTMLButtonElement>(".more-menu > button")!.click());
    await press("Merge with another", document.querySelector(".more-menu-items")!);
    const form = host.querySelector("form[aria-label='Merge Glossy']")!;
    await fill("The same paper as", "paperm01", form);
    mock.ask.mockResolvedValue(false);
    await press("Merge", form);
    expect(mock.ask.mock.calls[0]![0].body).toContain('"Matte 250g" keeps its numbers');
    expect(writes).toEqual([]);
    mock.ask.mockResolvedValue(true);
    await press("Merge", form);
    expect(writes).toEqual([{ path: "/api/print/gear/paperg01/merge", method: "POST", json: { into: "paperm01" } }]);
    expect(row("Glossy")).toBeUndefined();
  });

  it("notes what to choose in the print dialog, with an alternative, and which one to use", async () => {
    await show();
    const at = () => row("ET-8550 with Matte 250g");
    await press("Add print dialog settings for ET-8550 with Matte 250g");
    expect([...at().querySelectorAll("button")].find((b) => b.textContent === "Save")!.disabled).toBe(true);
    await fill("Preset's name", "ICC - Matte (Letter)", at());
    await fill("On which computer", "Studio", at());
    await fill("Thick paper", "on", at());
    await press("Save", at());
    expect(writes[0]).toMatchObject({ method: "PUT", json: { printer_id: "printer1", paper_id: "paperm01", name: "ICC - Matte (Letter)", computer: "Studio", thick: true, quality: null, chosen: true } });
    expect(at().textContent).toContain("ICC - Matte (Letter)");
    await press("Add print dialog settings for ET-8550 with Matte 250g");
    await fill("Preset's name", "Draft", at());
    await press("Save", at());
    expect(writes[1]).toMatchObject({ json: { name: "Draft", chosen: false } });
    await press("Use Draft", at());
    expect(writes[2]).toMatchObject({ method: "PUT", json: { chosen: true } });
    expect(gear.setups[0]!.presets.filter((p) => p.chosen).map((p) => p.name)).toEqual(["Draft"]);
  });
});
