// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanSettings, newProject, ownWhatChanged, upToDate, type ImageRef, type PrintProject, type PrintSettings } from "@yama/core/print";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ api: vi.fn(), pdf: vi.fn(), save: vi.fn() }));
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), api: mock.api }));
vi.mock("./render", async (orig) => ({ ...(await orig<typeof import("./render")>()), colourTestPdf: mock.pdf }));
vi.mock("../download", async (orig) => ({ ...(await orig<typeof import("../download")>()), saveFile: mock.save }));
import { profilesKey, type Gear, type Profile } from "./api";
import { ColourTest } from "./ColourTest";
import { answerGear, fakeGear } from "./fakeGear";

const at = { created_at: "2026-12-27T10:00:00Z", updated_at: "2026-12-27T10:00:00Z" };
const FOIL = { ...at, id: "foil0001", name: "ET-8550 foil", printer_id: "printer1", printer: "ET-8550", paper_id: "paperh01", paper: "Holo", notes: "High.", default: false, settings: cleanSettings({ flip: "hand", dpi: 600 }) };
const front: ImageRef = { src: "scryfall", id: "11111111-1111-1111-1111-111111111111", face: "front" };

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
let profiles: Record<string, unknown>[];
let gear: Gear;
let writes: { path: string; json: Record<string, unknown> }[];
let s: PrintSettings;
let project: PrintProject;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  profiles = [FOIL];
  gear = fakeGear({ printer: { printer1: "ET-8550" }, paper: { paperh01: "Holo" } });
  writes = [];
  s = cleanSettings({ skip: [2], sort: "name" });
  project = { ...newProject("Schematics"), cards: [{ id: "a", name: "No picture", count: 1, front: null, back: null }, { id: "b", name: "Trill Symbiont", count: 1, front, back: null }] };
  for (const m of Object.values(mock)) m.mockReset();
  mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: Record<string, unknown> }) => {
    if (init?.method) writes.push({ path, json: init.json! });
    const made = answerGear(gear, path, init);
    if (made) return made;
    if (!init?.method) return { profiles, max: 50 };
    const old = init.method === "PATCH" ? profiles.find((p) => path.endsWith(String(p.id)))! : {};
    const saved = { ...at, ...old, ...init.json, settings: { ...(old.settings as object), ...(init.json!.settings as object) }, id: path.split("/").at(-1) };
    profiles = [...profiles.filter((p) => p.id !== saved.id), saved];
    return saved;
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
});

// As the builder takes an edit.
const set = (f: (x: PrintSettings) => PrintSettings) => (s = ownWhatChanged(s, f(s)));
const show = async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ColourTest settings={s} set={set} project={project} />
      </QueryClientProvider>,
    ),
  );
  await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const button = (words: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === words);
const press = async (words: string) => {
  await act(async () => button(words)!.click());
  await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const field = <E extends HTMLElement>(label: string, tag: string) => [...host.querySelectorAll("label")].find((l) => l.textContent!.startsWith(label))!.querySelector<E>(tag)!;
const pick = async (label: string, value: string) =>
  act(async () => {
    const el = field<HTMLSelectElement>(label, "select");
    el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
const type = async (label: string, value: string) =>
  act(async () => {
    const el = field<HTMLInputElement>(label, "input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("the colour test in the layout", () => {
  it("prints a card that has a picture, and changes nothing itself", async () => {
    const before = s;
    mock.pdf.mockResolvedValue(new Blob(["%PDF"]));
    await show();
    await type("Paper or card stock", "Holo");
    await press("Colour test sheet (PDF)");
    expect(mock.pdf.mock.calls[0]![1]).toMatchObject({ name: "Trill Symbiont" });
    expect(mock.pdf.mock.calls[0]![2]).toMatchObject({ stock: "Holo" });
    expect(mock.save.mock.calls[0]![1]).toBe("Colour test sheet.pdf");
    expect(s).toBe(before);
    expect(writes).toEqual([]);
  });

  it("stops when asked, with no error", async () => {
    mock.pdf.mockImplementation((_s, _c, { signal }: { signal: AbortSignal }) => new Promise((_, no) => signal.addEventListener("abort", () => no(new DOMException("Stopped", "AbortError")))));
    await show();
    await press("Colour test sheet (PDF)");
    expect(button("Colour test sheet (PDF)")!.disabled).toBe(true);
    await press("Stop");
    expect(button("Colour test sheet (PDF)")!.disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(mock.save).not.toHaveBeenCalled();
  });

  it("uses the pick on this project only when asked", async () => {
    await show();
    await pick("Best on this paper", "F");
    expect(s.brightness).toBe(0);
    await press("Use F on this project");
    expect(s).toMatchObject({ brightness: 20, saturation: 15, gamma: 1, skip: [2] });
    expect(writes).toEqual([]);
  });

  it("keeps the pick in a foil's profile, changing only its colour there and nothing on the project", async () => {
    await show();
    await pick("Best on this paper", "C");
    await pick("Or keep it in a print profile", "foil0001");
    await press("Save C in ET-8550 foil");
    // Only the colour is sent, so a change made elsewhere since this page read it stays.
    expect(writes).toEqual([{ path: "/api/print/profiles/foil0001", json: { settings: { brightness: 20, contrast: 0, saturation: 0, gamma: 1 }, at: { colour: { printer_id: "printer1", paper_id: "paperh01", key: "" } } } }]);
    expect(s.brightness).toBe(0);
    expect(host.textContent).toContain("It's used when you pick that profile.");
  });

  it("leaves a project that follows its profile's colour following it", async () => {
    s = cleanSettings({ ...FOIL.settings, profileId: "foil0001", liveColour: true });
    await show();
    await pick("Best on this paper", "C");
    await pick("Or keep it in a print profile", "foil0001");
    await press("Save C in ET-8550 foil");
    expect(s.liveColour).toBe(true);
    // What the builder does when the profile it follows has changed.
    const kept = client.getQueryData<{ profiles: Profile[] }>(profilesKey)!.profiles.find((x) => x.id === "foil0001")!;
    expect(upToDate(s, kept, cleanSettings(kept.settings))).toMatchObject({ liveColour: true, brightness: 20 });
  });

  it("puts a project with its own colour on that profile's once it's saved there", async () => {
    s = cleanSettings({ ...FOIL.settings, profileId: "foil0001", brightness: 5 });
    await show();
    await pick("Best on this paper", "C");
    await pick("Or keep it in a print profile", "foil0001");
    await press("Save C in ET-8550 foil");
    expect(s).toMatchObject({ liveColour: true, brightness: 20 });
  });

  it("saves one new profile when the answer to the first save is lost", async () => {
    await show();
    const answer = mock.api.getMockImplementation()!;
    mock.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      const saved = await answer(path, init);
      if (init?.method && writes.length === 1) throw new Error("offline");
      return saved;
    });
    await pick("Best on this paper", "C");
    await type("Profile name", "Holo");
    await press("Save new profile");
    expect(host.textContent).toContain("offline");
    await press("Save new profile");
    expect(writes).toHaveLength(2);
    expect(writes[1]!.path).toBe(writes[0]!.path);
    expect(host.textContent).toContain('in "Holo"');
  });

  it("doesn't name a profile the sheet wasn't printed with", async () => {
    s = cleanSettings({ brightness: 12 });
    profiles = [{ ...FOIL, name: "Bright", settings: s }];
    mock.pdf.mockResolvedValue(new Blob(["%PDF"]));
    await show();
    await press("Colour test sheet (PDF)");
    expect(mock.pdf.mock.calls[0]![2].profile).toMatchObject({ profile: null });
  });

  it("makes a new profile for the paper from this project's settings", async () => {
    s = cleanSettings({ ...s, landscape: true, backOffsetY: 0.4, cutShiftX: 0.2, profileId: "foil0001" });
    await show();
    await type("Paper or card stock", "Crown holo");
    await pick("Best on this paper", "H");
    expect(button("Save new profile")!.disabled).toBe(true);
    await type("Profile name", "ET-8550 holo");
    await press("Save new profile");
    const paper = gear.papers.at(-1)!;
    expect(writes[0]).toEqual({ path: `/api/print/gear/${paper.id}`, json: { kind: "paper", name: "Crown holo" } });
    // What was measured on the other paper isn't said of this one.
    expect(writes[1]!.json).toMatchObject({ name: "ET-8550 holo", printer_id: "printer1", paper_id: paper.id, default: false, keep_numbers: true, settings: { landscape: true, saturation: 15, gamma: 1.2, skip: [], profileId: null, backOffsetY: 0, cutShiftX: 0 } });
    expect(s.gamma).toBe(1);
  });
});
