// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanSettings, layoutOf, type PrintSettings } from "@yama/core/print";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ api: vi.fn(), ask: vi.fn() }));
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), api: mock.api }));
vi.mock("../components/confirm", () => ({ ask: mock.ask }));
import type { Gear } from "./api";
import { answerGear, fakeGear, withNames } from "./fakeGear";
import { LayoutPanel } from "./LayoutPanel";

const at = { created_at: "2026-12-06T10:00:00Z", updated_at: "2026-12-06T10:00:00Z" };
const HOME = cleanSettings({ page: "letter", landscape: true, flip: "hand" });
const START = [
  { ...at, id: "home0001", name: "Home", printer_id: "printer1", printer: "ET-8550", paper_id: "", paper: "", notes: "", default: true, settings: HOME },
  { ...at, id: "duplex01", name: "A long name for thin glossy duplex", printer_id: "", printer: "", paper_id: "paperg01", paper: "Thin glossy", notes: "Best on High.\nLet it dry.", default: false, settings: cleanSettings({ page: "letter", flip: "long" }) },
];

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
let profiles: Record<string, unknown>[];
let gear: Gear;
let writes: { path: string; method: string; json?: Record<string, unknown> }[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  writes = [];
  profiles = START;
  gear = fakeGear({ printer: { printer1: "ET-8550" }, paper: { paperg01: "Thin glossy" } });
  mock.ask.mockReset();
  mock.api.mockReset();
  mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: Record<string, unknown> }) => {
    if (init?.method) {
      writes.push({ path, method: init.method, json: init.json });
      const made = answerGear(gear, path, init);
      if (made) return made;
      const id = path.split("/").at(-1);
      if (init.method === "DELETE") return (profiles = profiles.filter((p) => p.id !== id)), {};
      const old = init.method === "PATCH" ? profiles.find((p) => p.id === id)! : {};
      const saved = withNames(gear, { ...at, ...old, ...init.json, settings: { ...(old.settings as object), ...(init.json!.settings as object) }, id });
      profiles = [...profiles.filter((p) => p.id !== id).map((p) => (init.json!.default ? { ...p, default: false } : p)), saved];
      return saved;
    }
    if (path === "/api/print/gear") return answerGear(gear, path);
    if (path === "/api/print/profiles") return { profiles, max: 50 };
    throw new Error(`unexpected ${path}`);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
});

const show = async (settings: PrintSettings, set: (f: (s: PrintSettings) => PrintSettings) => void = vi.fn()) => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LayoutPanel settings={settings} set={set} initialTab="profiles" />
      </QueryClientProvider>,
    ),
  );
  // The profiles arrive a tick later.
  await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const rows = () => [...host.querySelectorAll<HTMLElement>(".pp-profile")];
const press = (label: string, within: ParentNode = document) =>
  act(async () => [...within.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === label)!.click());
const more = async (i: number, label: string) => {
  await act(async () => rows()[i]!.querySelector<HTMLButtonElement>(".more-menu > button")!.click());
  await press(label, document.querySelector(".more-menu-items")!);
};
const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const choice = (label: string) => [...host.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("select")!;
const choose = (label: string, value: string) =>
  act(async () => {
    choice(label).value = value;
    choice(label).dispatchEvent(new Event("change", { bubbles: true }));
  });
const type = (label: string, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(label), value);
    field(label).dispatchEvent(new Event("input", { bubbles: true }));
  });
const field = (label: string) => [...host.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;

describe("print profiles", () => {
  it("says the same facts about every profile, notes folded", async () => {
    await show({ ...HOME, profileId: "home0001" });
    const facts = rows().map((r) => [...r.querySelectorAll("dl > div")].map((d) => [...d.children].map((c) => c.textContent)));
    expect(facts).toEqual([
      [["Printer", "ET-8550"], ["Paper", "Not set"], ["Page", "Letter, landscape"], ["Backs", "By hand, other end first"], ["Colour", "No change"]],
      [["Printer", "Not set"], ["Paper", "Thin glossy"], ["Page", "Letter, portrait"], ["Backs", "Duplex, long edge"], ["Colour", "No change"]],
    ]);
    // A foil stock's own colour.
    profiles = [START[0]!, { ...START[1]!, settings: cleanSettings({ page: "letter", flip: "long", brightness: 20, saturation: 15 }) }];
    await act(async () => client.invalidateQueries());
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(rows()[1]!.textContent).toContain("Brightness +20, saturation +15");
    expect(rows()[0]!.querySelector("details")).toBeNull();
    const notes = rows()[1]!.querySelector("details")!;
    expect(notes.open).toBe(false);
    expect(notes.textContent).toContain("Let it dry.");
    // The one in use says so in place of its Use button.
    expect(rows()[0]!.textContent).toContain("In use");
    expect(rows()[0]!.querySelector('[aria-label="Use Home"]')).toBeNull();
  });

  it("uses a profile in one press, keeping the project's own order", async () => {
    let s: PrintSettings = { ...HOME, sort: "name", profileId: "home0001" } as PrintSettings;
    await show(s, (f) => (s = f(s)));
    await press("Use A long name for thin glossy duplex");
    expect(s).toMatchObject({ flip: "long", profileId: "duplex01", sort: "name" });
  });

  it("asks before deleting or updating, and does neither on Cancel", async () => {
    await show({ ...HOME, profileId: "home0001" });
    mock.ask.mockResolvedValue(false);
    await more(1, "Delete");
    await more(1, "Update from this project");
    expect(mock.ask).toHaveBeenCalledTimes(2);
    expect(writes).toEqual([]);
    mock.ask.mockResolvedValue(true);
    await more(1, "Update from this project");
    // Its layout only: a measured number is saved where it was measured, never copied from a project.
    expect(writes.at(-1)).toEqual({ path: "/api/print/profiles/duplex01", method: "PATCH", json: { settings: layoutOf(HOME) } });
    expect(writes.at(-1)!.json!.settings).toMatchObject({ flip: "hand", landscape: true });
    for (const k of ["backOffsetY", "brightness", "cutShiftX", "cutDepth", "liveBacks", "profileId", "sort", "skip"]) expect(writes.at(-1)!.json!.settings).not.toHaveProperty(k);
    await more(1, "Delete");
    expect(writes.at(-1)).toMatchObject({ path: "/api/print/profiles/duplex01", method: "DELETE" });
  });

  it("says what goes with a deleted profile: sheets logged on it alone, not its printer and paper's", async () => {
    const none = { backRotate: 0, backOffsetX: 0, backOffsetY: 0 };
    const calibration_log = [{ id: "sheet0001", date: "2026-12-28", printedWith: none, says: { ...none, backOffsetX: 0.4 }, spread: 0.1 }];
    profiles = [START[0]!, { ...START[1]!, calibration_log }, { ...START[1]!, id: "whole001", name: "Whole", printer_id: "printer1", printer: "ET-8550", notes: "", calibration_log }];
    await show({ ...HOME, profileId: "home0001" });
    mock.ask.mockResolvedValue(false);
    await more(1, "Delete");
    expect(mock.ask.mock.lastCall![0].body).toBe("Its printer, paper and cutter keep the numbers and sheets saved for them. Its notes and calibration log go too.");
    await more(2, "Delete");
    expect(mock.ask.mock.lastCall![0].body).toBe("Its printer, paper and cutter keep the numbers and sheets saved for them.");
  });

  it("makes a profile the default without touching its settings", async () => {
    await show({ ...HOME, profileId: "home0001" });
    await more(1, "Make default");
    // Nothing else is sent, so a change Claude made since this page read it stays.
    expect(writes).toEqual([{ path: "/api/print/profiles/duplex01", method: "PATCH", json: { default: true } }]);
  });

  it("offers Use on a profile with the same settings the project doesn't follow", async () => {
    profiles = [START[0]!, { ...START[1]!, settings: HOME }];
    let s: PrintSettings = { ...HOME, profileId: "deleted1" };
    await show(s, (f) => (s = f(s)));
    expect(host.querySelector(".pp-profiles")!.textContent).not.toContain("In use");
    await press("Use A long name for thin glossy duplex");
    expect(s.profileId).toBe("duplex01");
  });

  it("holds the other profiles' default and update while one is being edited", async () => {
    await show({ ...HOME, profileId: "home0001" });
    await more(0, "Edit");
    await act(async () => rows()[1]!.querySelector<HTMLButtonElement>(".more-menu > button")!.click());
    const off = [...document.querySelectorAll<HTMLButtonElement>(".more-menu-items button")].filter((b) => b.disabled).map((b) => b.textContent);
    expect(off).toEqual(["Update from this project", "Make default"]);
  });

  it("edits in the profile's own place, and Cancel goes back to it", async () => {
    await show({ ...HOME, profileId: "home0001" });
    await more(1, "Edit");
    expect(rows()[1]!.querySelector("form")).not.toBeNull();
    expect(field("Profile name").value).toBe("A long name for thin glossy duplex");
    await press("Cancel", rows()[1]!);
    expect(host.querySelector("form")).toBeNull();
    expect(document.activeElement).toBe(rows()[1]);
  });

  it("starts a new profile with the printer in use", async () => {
    await show({ ...HOME, profileId: "home0001" });
    await press("New profile");
    await settle();
    expect(choice("Printer").value).toBe("printer1");
    expect(choice("Paper or card stock").value).toBe("");
    await press("Cancel", host);
    expect(document.activeElement?.textContent).toBe("New profile");
  });

  it("adds a new paper with the profile, once, when the first answer is lost", async () => {
    await show({ ...HOME, backOffsetY: 0.4, profileId: "home0001" });
    const answer = mock.api.getMockImplementation()!;
    let lose = true;
    mock.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      const out = await answer(path, init);
      if (init?.method && path.startsWith("/api/print/profiles/") && lose) {
        lose = false;
        throw new Error("offline");
      }
      return out;
    });
    await press("New profile");
    await settle();
    await type("Profile name", "Koala");
    await choose("Paper or card stock", "new");
    await type("New paper's name", "Koala matte");
    await press("Save profile", host);
    await settle();
    expect(host.textContent).toContain("offline");
    await press("Save profile", host);
    await settle();
    expect(gear.papers).toHaveLength(2);
    const saves = writes.filter((w) => w.path.startsWith("/api/print/profiles/"));
    expect(new Set(saves.map((w) => w.path)).size).toBe(1);
    expect(saves.at(-1)!.json).toMatchObject({ name: "Koala", printer_id: "printer1", paper_id: gear.papers[1]!.id });
  });

  it("says when the project or a profile isn't laid out for its paper's size, and changes neither", async () => {
    gear.papers = gear.papers.map((p) => ({ ...p, page: "a4" }));
    profiles = START.map((p) => ({ ...p, paper_id: "paperg01" }));
    const set = vi.fn();
    await show({ ...HOME, profileId: "home0001" }, set);
    await settle();
    const name = gear.papers[0]!.name;
    expect(host.querySelector(".pp-profile-bar")!.textContent).toContain(`This project is laid out for Letter, but ${name} is saved as A4.`);
    expect(rows()[0]!.textContent).toContain(`This profile is laid out for Letter, but ${name} is saved as A4.`);
    // A new profile from this project, on that paper.
    await press("New profile");
    await settle();
    expect(host.querySelector(".pp-profile-form")!.textContent).not.toContain("saved as");
    await choose("Paper or card stock", gear.papers[0]!.id);
    expect(host.querySelector(".pp-profile-form")!.textContent).toContain("This project is laid out for Letter");
    expect(set).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("says nothing about size when the paper has none saved, or it's the page's", async () => {
    profiles = START.map((p) => ({ ...p, paper_id: "paperg01" }));
    await show({ ...HOME, profileId: "home0001" });
    await settle();
    expect(host.textContent).not.toContain("is saved as");
    await act(async () => root.unmount());
    root = createRoot(host);
    client.clear();
    gear.papers = gear.papers.map((p) => ({ ...p, page: "custom", page_w: 216, page_h: 279 }));
    await show({ ...HOME, profileId: "home0001" });
    await settle();
    expect(host.textContent).not.toContain("is saved as");
  });

  it("says when a project's number is its own, and puts it back or saves it to the profile", async () => {
    const numbers = { backs: "gear", colour: "unset", cut_offset: "unset", cut_settings: "unset" };
    profiles = [{ ...START[0]!, numbers, gear_numbers: { backs: { "hand/landscape": { backOffsetY: 0.4 } } }, settings: { ...HOME, backOffsetY: 0.4 } }];
    const following = { liveBacks: true, liveColour: true, liveCutOffset: true, liveCutSettings: true };
    let s: PrintSettings = cleanSettings({ ...HOME, ...following, liveBacks: false, backOffsetY: 1, profileId: "home0001" });
    const own = () => host.querySelector(".pp-own-numbers");
    await show(s, (f) => (s = f(s)));
    expect(own()!.textContent).toContain("Back alignment");
    await press("Use the profile's", own()!);
    await settle();
    // The builder then takes the profile's 0.4 (PrintBuilder.test.tsx).
    expect(s.liveBacks).toBe(true);
    expect(writes).toEqual([]);
    s = { ...s, liveBacks: false, backOffsetY: 1 };
    await show(s, (f) => (s = f(s)));
    mock.ask.mockResolvedValue(true);
    await press("Save these to the profile", own()!);
    await settle();
    expect(writes).toEqual([{ path: "/api/print/profiles/home0001", method: "PATCH", json: { settings: { backOffsetY: 1 }, at: { backs: expect.objectContaining({ key: "hand/landscape" }) } } }]);
    expect(s).toMatchObject({ liveBacks: true, backOffsetY: 1 });
    await show(s);
    expect(own()).toBeNull();
  });
});
