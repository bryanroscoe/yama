// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanSettings, DEFAULT_SETTINGS, PAGE_SIZES, type PageSize, type PrintSettings, scmSettings, studio3Problem } from "@yama/core/print";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), api: mock.api }));
import { ApiError } from "../api";
import type { Gear } from "./api";
import { Calibrate } from "./Calibrate";
import { answerGear, fakeGear, withNames } from "./fakeGear";
import { gearOf, rememberSheet } from "./sheetMade";

const at = { created_at: "2026-12-28T10:00:00Z", updated_at: "2026-12-28T10:00:00Z" };
const SCM = scmSettings({ ...DEFAULT_SETTINGS, registration: "scm", landscape: true, flip: "hand-same", cutMat: "electrostatic" });
const own = { printer_id: "printer1", cutter_id: "cutter01", printer: "ET-8550", cutter: "CAMEO 5 Alpha" };
const states = { backs: "gear", colour: "unset", cut_offset: "gear", cut_settings: "unset" };
const BACKS_AT = { backs: { printer_id: "printer1", paper_id: "paperm01", key: "hand-same/landscape" } };
const cutAt = (key: string, cutter_id = "cutter01") => ({ cut_offset: { cutter_id, key } });
const offsets = { sticky: { cutShiftX: 0.7, cutShiftY: 0 }, electrostatic: { cutShiftX: 0, cutShiftY: 0 } };
const matte = { ...at, ...own, id: "matte001", name: "Matte", paper_id: "paperm01", paper: "Matte 250g", numbers: states, gear_numbers: { cut_offset: offsets, backs: { "hand-same/landscape": {} } }, notes: "Rear slot", default: true, settings: SCM };
const glossy = { ...at, ...own, id: "glossy01", name: "Thin glossy", paper_id: "paperg01", paper: "Glossy", numbers: states, gear_numbers: { cut_offset: offsets, backs: { "hand/landscape": { backOffsetX: 0.4 } } }, notes: "", default: false, settings: { ...SCM, flip: "hand", backOffsetX: 0.4 } };

type Row = Record<string, unknown> & { id: string };
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
let profiles: Row[];
let gear: Gear;
let writes: { path: string; method: string; json: Record<string, unknown>; refused?: boolean }[];
let fail: boolean;
let hold: Promise<void> | null;
let router: ReturnType<typeof createMemoryRouter>;
let lost: boolean;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  localStorage.clear();
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  writes = [];
  fail = false;
  hold = null;
  lost = false;
  profiles = [matte, glossy];
  gear = fakeGear({ printer: { printer1: "ET-8550" }, paper: { paperm01: "Matte 250g", paperg01: "Glossy" }, cutter: { cutter01: "CAMEO 5 Alpha" } });
  mock.api.mockReset();
  mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: Record<string, unknown> }) => {
    if (!init?.method) {
      if (path === "/api/print/profiles") return { profiles, max: 50 };
      if (path === "/api/print/gear") return answerGear(gear, path);
      throw new Error(`unexpected ${path}`);
    }
    if (hold) await hold;
    if (fail) throw new Error("No connection");
    writes.push({ path, method: init.method, json: init.json! });
    const made = answerGear(gear, path, init);
    if (made) return made;
    const id = path.split("/")[4]!;
    const old = profiles.find((p) => p.id === id);
    // Refused when the profile isn't where the page saw it (server gear.rs `still_at`).
    for (const [g, said] of Object.entries((init.json!.at ?? {}) as Record<string, Record<string, string>>)) {
      const s = old!.settings as typeof SCM;
      const now: Record<string, unknown> = { ...old, key: g === "cut_offset" ? s.cutMat : `${s.flip}/${s.landscape ? "landscape" : "portrait"}` };
      if (Object.entries(said).some(([k, v]) => now[k] !== v)) {
        writes.at(-1)!.refused = true;
        throw new ApiError(409, "This profile was changed somewhere else.");
      }
    }
    const log = path.endsWith("/cuts") ? "cut_log" : path.endsWith("/calibration") ? "calibration_log" : null;
    const patched = init.method === "PATCH" ? { ...old!, ...init.json, settings: { ...(old!.settings as object), ...(init.json!.settings as object) } } : null;
    const next = (patched ? patched : log ? { ...old!, [log]: [...((old![log] as unknown[]) ?? []), init.json!.record] } : { ...at, ...old, ...init.json, id }) as Row;
    // A new paper has nothing measured on it, unless its backs were saved first (server gear.rs).
    const backsOf = (p: Row) => gear.setups.find((x) => x.printer_id === p.printer_id && x.paper_id === p.paper_id)?.backs;
    const there = backsOf(next);
    const settings = { ...(next.settings as typeof SCM) };
    const mine = there?.[`${settings.flip}/${settings.landscape ? "landscape" : "portrait"}`];
    const saved = withNames(gear, old ? next : { ...next, settings: { ...settings, ...mine }, numbers: { ...states, backs: mine ? "gear" : "unset" }, gear_numbers: { cut_offset: offsets, ...(there && { backs: there }) } }) as Row;
    profiles = old ? profiles.map((p) => (p.id === id ? saved : p)) : [...profiles, saved];
    if (lost) throw new Error("No connection");
    return saved;
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
});

const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));
const show = async (path = "/print/calibrate") => {
  router = createMemoryRouter([{ path: "/print/calibrate", element: <Calibrate /> }, { path: "/decks", element: <p>Decks</p> }], { initialEntries: [path] });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  );
  await tick();
};
const press = async (words: string, within: ParentNode = host) => {
  await act(async () => [...within.querySelectorAll("button")].find((b) => b.textContent === words)!.click());
  await tick();
  await tick();
};
const type = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
// Profiles opened before stay on the page, hidden: the one shown is the one meant.
const bench = () => [...host.querySelectorAll<HTMLElement>(".pp-cal-page")].find((x) => !x.closest("div[hidden]"))!;
const step = (name: string) => bench().querySelector<HTMLElement>(`section[aria-label="${name}"]`)!;
const numbers = () => bench().querySelector<HTMLFormElement>(".pp-cal-numbers")!;
const choose = async (id: string) => {
  await act(async () => {
    const select = host.querySelector("select")!;
    select.value = id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await tick();
};
const addPaper = () => host.querySelector<HTMLFormElement>("form[aria-label='Add a paper']")!;
const field = (label: string) => [...host.querySelectorAll("label")].find((l) => l.textContent === label)!.querySelector("input")!;
const pickIn = async (label: string, value: string, within: ParentNode = host) => {
  await act(async () => {
    const select = [...within.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("select")!;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await tick();
};
const number = (label: string) => [...numbers().querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
const BACKS = "Read the backs against a light";
const CUT = "Read where the cut landed";

describe("calibrating without a project", () => {
  it("starts on the default profile, or the one in the address, and switches", async () => {
    await show();
    expect(host.querySelector("select")!.value).toBe("matte001");
    expect(host.textContent).toContain("By hand, same end first");
    await act(async () => {
      const select = host.querySelector("select")!;
      select.value = "glossy01";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.textContent).toContain("By hand, other end first");
    expect(number("Backs right").value).toBe("0.4");
  });

  it("names each profile's printer and paper, unless its name already does, and says when one isn't set", async () => {
    profiles = [
      { ...matte, name: "Test" },
      { ...glossy, name: "et-8550, thin glossy" },
      { ...glossy, id: "blank001", name: "Duplex", printer_id: "", printer: "", paper_id: "", paper: "" },
      { ...glossy, id: "pro10001", name: "PRO-100 (glossy)", printer: "PRO-10" },
      { ...glossy, id: "blank002", name: "Tray 2", paper_id: "", paper: "" },
    ];
    await show();
    expect([...host.querySelector("select")!.options].map((o) => o.textContent)).toEqual([
      "Test: ET-8550, Matte 250g (default)",
      "et-8550, thin glossy",
      "Duplex (no printer or paper set)",
      "PRO-100 (glossy): PRO-10",
      "Tray 2: ET-8550 (no paper set)",
    ]);
  });

  it("adds a paper with this one's layout as the server has it, not its numbers", async () => {
    await show();
    // Changed elsewhere since the page loaded.
    profiles = [{ ...matte, settings: { ...SCM, bleed: 2, backOffsetY: 0.5, brightness: 12 }, calibration_log: [{ id: "x" }] }, glossy];
    await press("Add a paper");
    await type(host.querySelector<HTMLInputElement>("form[aria-label='Add a paper'] input")!, " Crown 300g ");
    await press("Add paper");
    expect(writes).toHaveLength(2);
    const id = gear.papers.at(-1)!.id;
    expect(writes[0]).toEqual({ path: `/api/print/gear/${id}`, method: "PUT", json: { kind: "paper", name: "Crown 300g", page: "letter" } });
    // The cutter's offset comes with the cutter: nothing measured is copied from the other paper.
    expect(writes[1]).toMatchObject({ method: "PUT", json: { name: "ET-8550, Crown 300g", printer_id: "printer1", paper_id: id, cutter_id: "cutter01", notes: "", default: false, settings: { bleed: 2, backOffsetY: 0, brightness: 0 } } });
    expect(writes[1]!.path).not.toContain("matte001");
    expect(host.querySelector("select")!.selectedOptions[0]!.textContent).toBe("ET-8550, Crown 300g");
    expect(number("Backs down").value).toBe("0");
    expect(numbers().textContent).toContain("Not calibrated for this paper yet");
    expect(numbers().textContent).toContain("No sheet logged yet for the backs or the cut");
    // The numbers saved next are this paper's alone.
    await type(number("Backs down"), "-0.6");
    await press("Save", numbers());
    expect(writes[2]!.path).toBe(writes[1]!.path);
    // Only what was typed: another device may have measured the rest since.
    expect(writes[2]!.json).toEqual({ settings: { backOffsetY: -0.6 }, at: { backs: { printer_id: "printer1", paper_id: id, key: "hand-same/landscape" } } });
  });

  describe("the backs a new paper starts with", () => {
    const KEY = "hand-same/landscape";
    const KOALA = { backRotate: 0, backOffsetX: 0, backOffsetY: 0.5 };
    const has = (paper_id: string, backs: Gear["setups"][number]["backs"]) => gear.setups.push({ printer_id: "printer1", paper_id, backs, colour: null, calibration_log: [], presets: [] });
    const options = () => [...[...addPaper().querySelectorAll("label")].find((l) => l.textContent?.startsWith("Back alignment"))!.querySelectorAll("option")].map((o) => o.textContent);
    const crown = async () => {
      await show();
      await press("Add a paper");
      await type(host.querySelector<HTMLInputElement>("form[aria-label='Add a paper'] input")!, "Crown");
    };
    const made = () => writes.at(-1)!.json as { notes: string };

    it("copies another paper's when asked, turned the same way, and notes it", async () => {
      has("paperm01", { [KEY]: KOALA });
      has("paperg01", { "hand/landscape": { backOffsetX: 0.4 } }); // another turn's: not offered
      await crown();
      expect(options()).toEqual(["Start unmeasured", "Copy Matte 250g: turn 0°, right 0, down 0.5 mm"]);
      expect(addPaper().textContent).toContain("Its backs start unmeasured");
      await pickIn("Back alignment", "paperm01");
      expect(addPaper().textContent).not.toContain("start unmeasured, since");
      // Said under the list too, where a phone cuts the option short.
      expect(addPaper().textContent).toContain("Starts at turn 0°, right 0, down 0.5 mm, the same as Matte 250g.");
      await press("Add paper");
      const id = gear.papers.at(-1)!.id;
      expect(writes.map((w) => w.path.split("/")[3])).toEqual(["gear", "numbers", "profiles"]);
      expect(writes[1]!.json).toEqual({ what: "backs", printer_id: "printer1", paper_id: id, cutter_id: "", key: KEY, value: KOALA, if_unset: true });
      expect(made().notes).toBe("Backs copied from Matte 250g, not measured on this paper.");
      expect(number("Backs down").value).toBe("0.5");
      expect(numbers().textContent).not.toContain("Not calibrated for this paper yet");
      expect(numbers().textContent).toContain("No sheet logged yet for the backs");
    });

    it("copies nothing unless asked", async () => {
      has("paperm01", { [KEY]: KOALA });
      await crown();
      await press("Add paper");
      expect(writes.map((w) => w.path.split("/")[3])).toEqual(["gear", "profiles"]);
      expect(made().notes).toBe("");
    });

    it("says what a paper already has, and never copies over it", async () => {
      gear.papers.push({ ...gear.papers[0]!, id: "paperc01", name: "Crown", page: "a4" });
      has("paperm01", { [KEY]: KOALA });
      has("paperc01", { [KEY]: { backRotate: 0, backOffsetX: 0, backOffsetY: 0.3 } });
      await show();
      await press("Add a paper");
      await pickIn("Paper or card stock", "paperc01");
      expect(addPaper().textContent).toContain("Backs: turn 0°, right 0, down 0.3 mm, already saved for this paper on this printer.");
      expect(addPaper().textContent).not.toContain("unmeasured");
      await press("Add paper");
      expect(writes.map((w) => w.path.split("/")[3])).toEqual(["profiles"]);
      expect(number("Backs down").value).toBe("0.3");
    });

    it("keeps a number measured on another device while the form was open", async () => {
      gear.papers.push({ ...gear.papers[0]!, id: "paperc01", name: "Crown", page: "a4" });
      has("paperm01", { [KEY]: KOALA });
      await show();
      await press("Add a paper");
      await pickIn("Paper or card stock", "paperc01");
      await pickIn("Back alignment", "paperm01");
      gear = { ...gear, setups: [...gear.setups, { printer_id: "printer1", paper_id: "paperc01", backs: { [KEY]: { backOffsetY: -0.6 } }, colour: null, calibration_log: [], presets: [] }] };
      await press("Add paper");
      expect(writes.map((w) => w.path.split("/")[3])).toEqual(["profiles"]);
      expect(made().notes).toBe("");
    });

    it("keeps one measured in the moment before the copy arrives, and doesn't say it was copied", async () => {
      has("paperm01", { [KEY]: KOALA });
      gear.papers.push({ ...gear.papers[0]!, id: "paperc01", name: "Crown", page: "a4" });
      await show();
      await press("Add a paper");
      await pickIn("Paper or card stock", "paperc01");
      await pickIn("Back alignment", "paperm01");
      const answer = mock.api.getMockImplementation()!;
      mock.api.mockImplementation(async (path: string, init?: { method?: string }) => {
        if (path === "/api/print/numbers") has("paperc01", { [KEY]: { backRotate: 0, backOffsetX: 0, backOffsetY: -0.6 } });
        return answer(path, init);
      });
      await press("Add paper");
      expect(writes.map((w) => w.path.split("/")[3])).toEqual(["numbers", "profiles"]);
      expect(made().notes).toBe("");
      expect(number("Backs down").value).toBe("-0.6");
    });
  });

  describe("a paper's own size", () => {
    const sized = (id: string, name: string, page: PageSize | null, w: number | null = null, h: number | null = null) => {
      gear.papers.push({ ...gear.papers[0]!, id, name, page, page_w: w, page_h: h });
    };
    const size = () => [...addPaper().querySelectorAll("label")].find((l) => l.textContent?.startsWith("Paper size"))?.querySelector("select");
    const papersOffered = () => [...addPaper().querySelector("select")!.options].map((o) => o.textContent);
    const addButton = () => addPaper().querySelector<HTMLButtonElement>("button[type=submit]")!;
    const made = () => writes.filter((w) => w.path.startsWith("/api/print/profiles/")).at(-1)!.json as { paper_id: string; settings: PrintSettings };
    const note = () => bench().querySelector(".pp-cal-steps > .pp-layout-warn")?.textContent ?? "";
    const A4 = { page: "a4", pageW: 210, pageH: 297, landscape: true, columns: 4, rows: 2, registration: "scm", scmMarks: 3, scmBorderless: false, cutMat: "electrostatic", flip: "hand-same", bleed: 0.625 };

    it("lays an A4 paper picked from the list out for A4, from a Letter profile", async () => {
      sized("papera41", "Koala 300g", "a4");
      sized("papernone", "Plain", null);
      await show();
      await press("Add a paper");
      // Only the ones with no profile on this printer.
      expect(papersOffered()).toEqual(["Choose a paper", "Koala 300g (A4)", "Plain", "A new paper…"]);
      expect(addButton().disabled).toBe(true);
      await pickIn("Paper or card stock", "papera41");
      expect(size()).toBeUndefined();
      expect(addPaper().textContent).toContain("Layout: A4, landscape, 4 × 2 (8 cards a sheet), Silhouette Card Maker's 3 marks 10 mm from the edges. \"Matte\" is Letter, so this one is laid out again for A4.");
      await press("Add paper");
      // The paper is there already, with its size: nothing about it is written.
      expect(writes.map((w) => w.method + w.path.split("/")[3])).toEqual(["PUTprofiles"]);
      expect(made()).toMatchObject({ name: "ET-8550, Koala 300g", printer_id: "printer1", paper_id: "papera41", cutter_id: "cutter01", settings: { ...A4, cutShiftX: 0, cutShiftY: 0, backOffsetY: 0 } });
      expect(studio3Problem(cleanSettings(made().settings))).toBeNull();
      expect(step("Print the calibration sheet").textContent).toContain("A4, landscape");
      expect(numbers().textContent).toContain("Not calibrated for this paper yet");
      expect(note()).toBe("");
    });

    it("does the same when that paper's name is typed", async () => {
      sized("papera41", "Koala 300g", "a4");
      await show();
      await press("Add a paper");
      await pickIn("Paper or card stock", "new");
      expect(size()!.value).toBe("letter");
      await type(field("New paper's name"), "koala 300G ");
      expect(size()).toBeUndefined();
      expect(addPaper().textContent).toContain("You already have this paper, saved as A4.");
      await press("Add paper");
      expect(writes).toHaveLength(1);
      expect(made()).toMatchObject({ name: "ET-8550, Koala 300g", paper_id: "papera41", settings: A4 });
    });

    it("saves a new paper's size on it, and lays it out for that", async () => {
      await show();
      await press("Add a paper");
      await type(addPaper().querySelector("input")!, "Koala");
      expect(addPaper().textContent).toContain("Layout: Letter, landscape, 4 × 2 (8 cards a sheet)");
      await pickIn("Paper size", "a4");
      expect(addPaper().textContent).toContain("so this one is laid out again for A4");
      await press("Add paper");
      expect(writes[0]!.json).toEqual({ kind: "paper", name: "Koala", page: "a4" });
      expect(made().settings).toMatchObject(A4);
    });

    it("copies the layout for a paper with no size saved and says so, or saves the size he gives", async () => {
      sized("papernone", "Plain", null);
      await show();
      await press("Add a paper");
      await pickIn("Paper or card stock", "papernone");
      expect(size()!.value).toBe("");
      expect(addPaper().textContent).toContain("Layout: Letter, landscape");
      expect(addPaper().textContent).toContain("this paper has no size saved");
      await pickIn("Paper size", "a4");
      expect(addPaper().textContent).toContain("Layout: A4, landscape");
      await pickIn("Paper size", "");
      await press("Add paper");
      expect(writes).toHaveLength(1);
      expect(made().settings).toMatchObject({ page: "letter", landscape: true });
      expect(note()).toBe("");
      await act(async () => root.unmount());
      client.clear();
      root = createRoot(host);
      profiles = [matte, glossy];
      writes = [];
      await show();
      await press("Add a paper");
      await pickIn("Paper or card stock", "papernone");
      await pickIn("Paper size", "a4");
      await press("Add paper");
      expect(writes[0]).toEqual({ path: "/api/print/gear/papernone", method: "PUT", json: { page: "a4" } });
      expect(made().settings).toMatchObject(A4);
    });

    it("won't save a size with no layout, and says why", async () => {
      sized("papersb1", "Koala big", "superb");
      await show();
      await press("Add a paper");
      await pickIn("Paper or card stock", "papersb1");
      expect(addPaper().textContent).toContain("its layout can't be made for Super B: Silhouette Card Maker's templates are for Letter, Legal, Tabloid, A4, A3 and Arch B paper.");
      expect(addButton().disabled).toBe(true);
      await act(async () => addPaper().requestSubmit());
      expect(writes).toEqual([]);
    });

    it("makes nothing when the paper's size was changed elsewhere, and shows the new layout", async () => {
      sized("papera41", "Koala 300g", null);
      await show();
      await press("Add a paper");
      await pickIn("Paper or card stock", "papera41");
      gear.papers = gear.papers.map((p) => (p.id === "papera41" ? { ...p, page: "a4" } : p));
      await press("Add paper");
      expect(writes).toEqual([]);
      expect(addPaper().textContent).toContain("was just changed somewhere else");
      expect(addPaper().textContent).toContain("Layout: A4, landscape");
      await press("Add paper");
      expect(made().settings).toMatchObject(A4);
    });

    it("keeps a new paper's name in the form when only the paper was saved", async () => {
      await show();
      await press("Add a paper");
      await type(addPaper().querySelector("input")!, "Koala");
      await pickIn("Paper size", "a4");
      const answer = mock.api.getMockImplementation()!;
      mock.api.mockImplementation(async (path: string, init?: { method?: string }) => {
        if (init?.method && path.startsWith("/api/print/profiles/")) throw new Error("No connection");
        return answer(path, init);
      });
      await press("Add paper");
      expect(addPaper().querySelector("input")!.value).toBe("Koala");
      expect(addPaper().textContent).toContain("You already have this paper, saved as A4.");
      // Another name now is another paper, not that one again.
      mock.api.mockImplementation(answer);
      await type(addPaper().querySelector("input")!, "Koala thick");
      await press("Add paper");
      expect(gear.papers.slice(2).map((p) => p.name)).toEqual(["Koala", "Koala thick"]);
      expect(made().paper_id).toBe(gear.papers.at(-1)!.id);
    });

    it("leaves a paper that was added after all alone when another is named instead", async () => {
      await show();
      await press("Add a paper");
      await type(addPaper().querySelector("input")!, "Koala");
      await pickIn("Paper size", "a4");
      // Saved, but the answer never came.
      lost = true;
      await press("Add paper");
      const koala = profiles[2];
      await type(addPaper().querySelector("input")!, "Thick");
      // And again.
      await press("Add paper");
      lost = false;
      await press("Add paper");
      expect(profiles.map((p) => p.name)).toEqual(["Matte", "Thin glossy", "ET-8550, Koala", "ET-8550, Thick"]);
      expect(profiles[2]).toEqual(koala);
      expect(gear.papers.slice(2).map((p) => p.name)).toEqual(["Koala", "Thick"]);
      expect(made().paper_id).toBe(gear.papers.at(-1)!.id);
    });

    it("takes a typed name for the paper spelled just so before one in another case", async () => {
      sized("papera41", "Koala", "a4");
      sized("paperlt1", "koala", "letter");
      await show();
      await press("Add a paper");
      await pickIn("Paper or card stock", "new");
      await type(field("New paper's name"), "koala");
      expect(addPaper().textContent).toContain("saved as Letter");
      await press("Add paper");
      expect(made()).toMatchObject({ paper_id: "paperlt1", settings: { page: "letter" } });
    });

    it("never saves a new paper with the size left out for another", async () => {
      sized("papernone", "Plain", null);
      await show();
      await press("Add a paper");
      await pickIn("Paper or card stock", "new");
      await type(field("New paper's name"), "Plain");
      await pickIn("Paper size", "a4");
      await pickIn("Paper size", "");
      await type(field("New paper's name"), "Plain thick");
      expect(size()!.value).toBe("letter");
      await press("Add paper");
      expect(writes[0]!.json).toEqual({ kind: "paper", name: "Plain thick", page: "letter" });
    });

    it("says when a profile isn't laid out for its paper's size, and only then", async () => {
      const set = (page: PageSize | null, w: number | null = null, h: number | null = null) => (gear.papers = gear.papers.map((p) => (p.id === "paperm01" ? { ...p, page, page_w: w, page_h: h } : p)));
      const seen = async () => {
        await act(async () => root.unmount());
        client.clear();
        root = createRoot(host);
        await show();
        await tick();
        return note();
      };
      set("a4");
      expect(await seen()).toContain("This profile is laid out for Letter, but Matte 250g is saved as A4. Its calibration sheet and cut file would be for the wrong page.");
      expect(writes).toEqual([]);
      for (const [page, w, h] of [["letter"], [null], ["custom", 216, 279], ["custom", 279.4, 215.9]] as [PageSize | null, number?, number?][]) {
        set(page, w, h);
        expect(await seen()).toBe("");
      }
      set("custom", 216, 330);
      expect(await seen()).toContain("saved as 216 × 330 mm");
      // And a custom page on the profile's side.
      set("a4");
      profiles = [{ ...matte, settings: { ...DEFAULT_SETTINGS, page: "custom", pageW: PAGE_SIZES.a4.w, pageH: PAGE_SIZES.a4.h } }];
      expect(await seen()).toBe("");
    });

    it("says so in Edit details as the paper is chosen", async () => {
      sized("papera41", "Koala 300g", "a4");
      await show();
      await press("Edit details");
      const form = () => host.querySelector(".pp-profile-form")!.textContent;
      expect(form()).not.toContain("saved as");
      await pickIn("Paper or card stock", "papera41");
      expect(form()).toContain("This profile is laid out for Letter, but Koala 300g is saved as A4. Choosing the paper doesn't change the layout.");
      await press("Save profile");
      expect(writes.map((w) => w.json)).toEqual([{ paper_id: "papera41" }]);
      expect(note()).toContain("saved as A4");
    });
  });

  it("keeps what was typed when a paper couldn't be added, and sends the same one again", async () => {
    await show();
    await press("Add a paper");
    await type(host.querySelector<HTMLInputElement>("form[aria-label='Add a paper'] input")!, "Crown");
    // Saved, but the answer never came.
    lost = true;
    await press("Add paper");
    expect(addPaper().textContent).toContain("No connection");
    expect(addPaper().querySelector("input")!.value).toBe("Crown");
    lost = false;
    await press("Add paper");
    expect(profiles).toHaveLength(3);
    expect(gear.papers).toHaveLength(3);
    expect(document.activeElement?.textContent).toBe("Add a paper");
  });

  it("says which paper it is, one there or a new one, without touching its settings", async () => {
    await show();
    await press("Edit details");
    await pickIn("Paper or card stock", "paperg01");
    await press("Save profile");
    expect(writes).toEqual([{ path: "/api/print/profiles/matte001", method: "PATCH", json: { paper_id: "paperg01" } }]);
    await press("Edit details");
    await pickIn("Paper or card stock", "new");
    expect([...host.querySelectorAll("button")].find((b) => b.textContent === "Save profile")!.disabled).toBe(true);
    await type(field("New paper's name"), "Koala matte");
    await press("Save profile");
    const id = gear.papers.at(-1)!.id;
    expect(writes.slice(1)).toEqual([
      { path: `/api/print/gear/${id}`, method: "PUT", json: { kind: "paper", name: "Koala matte" } },
      { path: "/api/print/profiles/matte001", method: "PATCH", json: { paper_id: id } },
    ]);
  });

  it("saves the paper named last when an earlier one was made and the profile wasn't", async () => {
    await show();
    await press("Edit details");
    await pickIn("Paper or card stock", "new");
    await type(field("New paper's name"), "Koala");
    const answer = mock.api.getMockImplementation()!;
    const refuse = async (path: string, init?: { method?: string }) => {
      if (init?.method && path.startsWith("/api/print/profiles/")) throw new Error("No connection");
      return answer(path, init);
    };
    mock.api.mockImplementation(refuse);
    await press("Save profile");
    // A new one, not Koala again.
    await type(field("New paper's name"), "Thick");
    await press("Save profile");
    expect(gear.papers.slice(2).map((p) => p.name)).toEqual(["Koala", "Thick"]);
    // And one there already.
    mock.api.mockImplementation(answer);
    await type(field("New paper's name"), "glossy");
    await press("Save profile");
    expect(writes.at(-1)).toEqual({ path: "/api/print/profiles/matte001", method: "PATCH", json: { paper_id: "paperg01" } });
    expect(gear.papers).toHaveLength(4);
  });

  it("changes only the words edited, on the profile as the server has it now", async () => {
    await show();
    await press("Edit details");
    // Elsewhere, meanwhile: another default, new notes, a new number.
    profiles = [{ ...matte, default: false, notes: "Front tray", settings: { ...SCM, backOffsetY: 0.5 } }, { ...glossy, default: true }];
    await type(field("Profile name"), "Koala matte");
    await press("Save profile");
    expect(writes[0]!.json).toEqual({ name: "Koala matte" });
    expect(number("Backs down").value).toBe("0.5");
    await press("Edit details");
    await press("Save profile");
    expect(writes).toHaveLength(1);
    expect(host.querySelector("select")).not.toBeNull();
  });

  it("keeps what's typed for one paper while another is added or shown", async () => {
    await show();
    await type(number("Backs down"), "-0.6");
    await press("Add a paper");
    await type(addPaper().querySelector("input")!, "Crown");
    await press("Add paper");
    expect(number("Backs down").value).toBe("0");
    expect(numbers().textContent).not.toContain("Not saved yet");
    await choose("matte001");
    expect(number("Backs down").value).toBe("-0.6");
    expect(numbers().textContent).toContain("Not saved yet");
  });

  it("adds a paper only once numbers on their way are saved", async () => {
    await show();
    let free = () => {};
    hold = new Promise((r) => (free = r));
    await type(number("Backs down"), "-0.6");
    await press("Save", numbers());
    await press("Add a paper");
    await type(addPaper().querySelector("input")!, "Crown");
    expect([...addPaper().querySelectorAll("button")][0]!.disabled).toBe(true);
    await act(async () => free());
    await tick();
    hold = null;
    await press("Add paper");
    expect((writes[0]!.json.settings as typeof SCM).backOffsetY).toBe(-0.6);
    expect((writes[2]!.json.settings as typeof SCM).backOffsetY).toBe(0);
  });

  it("doesn't come back to a page left while a paper was being added", async () => {
    await show();
    await press("Add a paper");
    await type(addPaper().querySelector("input")!, "Crown");
    let free = () => {};
    hold = new Promise((r) => (free = r));
    await press("Add paper");
    await act(async () => router.navigate("/decks"));
    await act(async () => free());
    await tick();
    expect(writes).toHaveLength(2);
    expect(router.state.location.pathname).toBe("/decks");
  });

  it("reads a cut from this paper's own last sheet, never another's", async () => {
    rememberSheet({ ...SCM, profileId: "matte001", cutShiftX: 0.2 }, gearOf(matte));
    rememberSheet({ ...SCM, profileId: "glossy01", cutShiftX: 1 }, gearOf(glossy));
    // The same paper turned another way, and on the other mat.
    rememberSheet({ ...SCM, flip: "hand", profileId: "matte001", cutShiftX: 2 }, gearOf(matte));
    rememberSheet({ ...SCM, cutMat: "sticky", profileId: "matte001", cutShiftX: 2.5 }, gearOf(matte));
    await show();
    await press("3. Cut", bench());
    for (const box of step(CUT).querySelectorAll<HTMLInputElement>("input[aria-label$='where the cut crosses it in mm']")) if (!box.getAttribute("aria-label")!.startsWith("Back of")) await type(box, "0");
    await press("Use these numbers", step(CUT));
    expect(writes.find((w) => w.path.endsWith("/cuts"))!.json.record).toMatchObject({ says: { cutShiftX: 0.2 } });
  });

  it("counts a sheet once when its profile is renamed while it's read", async () => {
    await show();
    await press("3. Cut", bench());
    const boxes = [...step(CUT).querySelectorAll<HTMLInputElement>("input[aria-label$='where the cut crosses it in mm']")].filter((b) => !b.getAttribute("aria-label")!.startsWith("Back of"));
    for (const box of boxes) await type(box, "0");
    await press("Use these numbers", step(CUT));
    const first = (writes.find((w) => w.path.endsWith("/cuts"))!.json.record as Row).id;
    await press("Edit details");
    await type([...host.querySelectorAll("label")].find((l) => l.textContent === "Profile name")!.querySelector("input")!, "Koala");
    await press("Save profile");
    await type(boxes[0]!, "0.1");
    await press("Use these numbers", step(CUT));
    expect(writes.some((w) => w.method === "DELETE" && w.path.endsWith(`/cuts/${first}`))).toBe(true);
  });

  it("opens the profile the address names", async () => {
    await show("/print/calibrate?profile=glossy01");
    expect(host.querySelector("select")!.value).toBe("glossy01");
  });

  it("logs the backs read against a light and saves their numbers in the profile, leaving the rest of it alone", async () => {
    await show();
    await press("2. Backs");
    expect(step(BACKS).hidden).toBe(false);
    for (const box of step(BACKS).querySelectorAll<HTMLInputElement>("input[aria-label*='scale, reading in mm']")) await type(box, /top|bottom/.test(box.getAttribute("aria-label")!) ? "R 0.3" : "D 0.5");
    await press("Use these numbers", step(BACKS));
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(["POST /api/print/profiles/matte001/calibration", "PATCH /api/print/profiles/matte001"]);
    expect(writes[1]!.json).toEqual({ settings: { backRotate: 0, backOffsetX: 0.3, backOffsetY: 0.5 }, at: BACKS_AT });
    expect(number("Backs down").value).toBe("0.5");
    expect(numbers().textContent).toContain('Saved in "Matte"');
    expect(step(BACKS).textContent).toContain("Calibration log (1)");
  });

  it("starts the cut's reader on the calibration sheet and saves the cutter and the backs together", async () => {
    await show();
    await press("3. Cut");
    expect([...step(CUT).querySelectorAll("select")].some((x) => x.value === "calibration")).toBe(true);
    for (const box of step(CUT).querySelectorAll<HTMLInputElement>("input[aria-label$='where the cut crosses it in mm']")) {
      const label = box.getAttribute("aria-label")!;
      const side = /side scale/.test(label);
      await type(box, label.startsWith("Back of") ? (side ? "L 0.2" : "U 0.4") : side ? "R 0.2" : "D 0.4");
    }
    await press("Use these numbers", step(CUT));
    const puts = writes.filter((w) => w.method === "PATCH");
    expect(puts).toHaveLength(1);
    const saved = puts[0]!.json.settings as typeof SCM;
    expect(saved).toMatchObject({ cutShiftX: 0.2, cutShiftY: 0.4 });
    expect(saved.backOffsetX !== 0 || saved.backOffsetY !== 0).toBe(true);
  });

  it("keeps numbers typed by hand until they're saved, and through a failed save", async () => {
    await show();
    await type(number("Landed down"), "-0.4");
    expect(writes).toHaveLength(0);
    expect(numbers().textContent).toContain("Not saved yet");
    fail = true;
    await press("Save", numbers());
    expect(numbers().textContent).toContain("No connection");
    expect(number("Landed down").value).toBe("-0.4");
    fail = false;
    await press("Save", numbers());
    expect((writes[0]!.json.settings as typeof SCM).cutShiftY).toBe(-0.4);
    expect(numbers().textContent).toContain('Saved in "Matte"');
  });

  it("sends only the numbers changed, for the server to put in the profile as it is now", async () => {
    await show();
    await type(number("Backs right"), "0.2");
    await press("Save", numbers());
    expect(writes).toEqual([{ path: "/api/print/profiles/matte001", method: "PATCH", json: { settings: { backOffsetX: 0.2 }, at: BACKS_AT } }]);
  });

  it("makes no sheet or cut file from numbers still being saved", async () => {
    await show();
    const files = () => [...step("Print the calibration sheet").querySelectorAll("button")];
    expect(files().length).toBe(3);
    expect(files().some((b) => b.disabled)).toBe(false);
    let free = () => {};
    hold = new Promise((r) => (free = r));
    await type(number("Backs right"), "0.2");
    await press("Save", numbers());
    expect(files().every((b) => b.disabled)).toBe(true);
    await act(async () => free());
    await tick();
    expect(files().some((b) => b.disabled)).toBe(false);
  });

  it("keeps the numbers to change back when they move the backs off the page", async () => {
    await show();
    await type(number("Backs right"), "50");
    await press("Save", numbers());
    expect(host.textContent).toContain("Change the numbers saved here");
    expect(step("Print the calibration sheet").querySelector("button")!.disabled).toBe(true);
    await type(number("Backs right"), "0");
    await press("Save", numbers());
    expect(host.textContent).not.toContain("Change the numbers saved here");
  });

  it("says why there's no cut to read on a profile with no marks", async () => {
    profiles = [{ ...matte, settings: DEFAULT_SETTINGS }];
    await show();
    await press("3. Cut");
    expect(step(CUT).textContent).toContain("prints no Silhouette marks");
    expect(numbers().textContent).not.toContain("Landed");
  });

  it("makes a first profile when there is none", async () => {
    profiles = [];
    await show();
    await press("Make a profile");
    expect(writes[0]).toMatchObject({ method: "PUT", json: { name: "My printer", default: true } });
    expect(host.querySelector("select")).not.toBeNull();
  });

  it("shows the other mat's own offset, and saves only the mat unless it's typed", async () => {
    await show();
    await type(number("Landed right"), "0.3");
    await act(async () => number("Landed right").dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    await pickIn("Cutting mat", "sticky", numbers());
    // What was typed was for the first mat.
    expect(number("Landed right").value).toBe("0.7");
    await press("Save", numbers());
    expect(writes.at(-1)!.json).toEqual({ settings: { cutMat: "sticky" } });
    // One number typed on the other mat: only that one, laid over the mat's own by the server.
    profiles = [matte, glossy];
    await act(async () => client.invalidateQueries());
    await tick();
    await pickIn("Cutting mat", "sticky", numbers());
    await type(number("Landed down"), "0.2");
    await press("Save", numbers());
    expect(writes.at(-1)!.json).toEqual({ settings: { cutMat: "sticky", cutShiftY: 0.2 }, at: cutAt("electrostatic") });
    profiles = [{ ...matte, gear_numbers: { cut_offset: { electrostatic: offsets.electrostatic } } }, glossy];
    await act(async () => client.invalidateQueries());
    await tick();
    await pickIn("Cutting mat", "sticky", numbers());
    expect(numbers().textContent).toContain("Not tested on this mat yet");
    // The field reads 0 already: cleared, then typed. Only it is sent: the other may have been measured elsewhere since.
    await type(number("Landed down"), "");
    await type(number("Landed down"), "0");
    await press("Save", numbers());
    expect(writes.at(-1)!.json).toEqual({ settings: { cutMat: "sticky", cutShiftY: 0 }, at: cutAt("electrostatic") });
  });

  /** Another device changes the profile; this page hasn't read it again. */
  const elsewhere = (change: Row | Record<string, unknown>) => void (profiles = [withNames(gear, { ...profiles[0]!, ...change }) as Row, glossy]);

  it("keeps a number typed before the profile's mat was changed elsewhere, for the mat it was typed for", async () => {
    await show();
    await type(number("Landed down"), "-0.4");
    elsewhere({ settings: { ...SCM, cutMat: "sticky", ...offsets.sticky } });
    await press("Save", numbers());
    expect(writes).toEqual([{ path: "/api/print/profiles/matte001", method: "PATCH", json: { settings: { cutShiftY: -0.4 }, at: cutAt("electrostatic") }, refused: true }]);
    expect(numbers().textContent).toContain("changed somewhere else");
    expect(numbers().textContent).toContain("Not saved yet");
    expect([number("Landed down").value, numbers().querySelector("select")!.value]).toEqual(["-0.4", "electrostatic"]);
    await press("Save", numbers());
    expect(writes.at(-1)).toEqual({ path: "/api/print/profiles/matte001", method: "PATCH", json: { settings: { cutMat: "electrostatic", cutShiftY: -0.4 }, at: cutAt("sticky") } });
    expect(numbers().textContent).toContain('Saved in "Matte"');
  });

  it("asks again before a number typed for one mat is saved, when the page learns of the new mat before Save", async () => {
    await show();
    await type(number("Landed down"), "-0.4");
    elsewhere({ settings: { ...SCM, cutMat: "sticky", ...offsets.sticky } });
    await act(async () => client.invalidateQueries());
    await tick();
    expect([number("Landed down").value, numbers().querySelector("select")!.value]).toEqual(["-0.4", "electrostatic"]);
    await press("Save", numbers());
    expect(writes[0]).toMatchObject({ json: { at: cutAt("electrostatic") }, refused: true });
  });

  it("keeps a sheet's readings when the profile's cutter was changed elsewhere, to use again", async () => {
    gear = fakeGear({ printer: { printer1: "ET-8550" }, paper: { paperm01: "Matte 250g", paperg01: "Glossy" }, cutter: { cutter01: "CAMEO 5 Alpha", cutter02: "Old cutter" } });
    await show();
    await press("3. Cut");
    const boxes = [...step(CUT).querySelectorAll<HTMLInputElement>("input[aria-label$='where the cut crosses it in mm']")].filter((b) => !b.getAttribute("aria-label")!.startsWith("Back of"));
    for (const box of boxes) await type(box, /side scale/.test(box.getAttribute("aria-label")!) ? "R 0.2" : "D 0.4");
    elsewhere({ cutter_id: "cutter02" });
    await press("Use these numbers", step(CUT));
    expect(writes).toMatchObject([{ path: "/api/print/profiles/matte001/cuts", json: { at: { cut_offset: { cutter_id: "cutter01" } } }, refused: true }]);
    expect(step(CUT).textContent).toContain("changed somewhere else");
    expect(boxes[0]!.value).toMatch(/0\.[24]/);
    expect(numbers().textContent).toContain("Old cutter");
    writes = [];
    await press("Use these numbers", step(CUT));
    expect(writes.map((w) => [w.method, w.json.at, w.refused])).toEqual([["POST", { cut_offset: { cutter_id: "cutter02" } }, undefined], ["PATCH", cutAt("electrostatic", "cutter02"), undefined]]);
    expect(writes[1]!.json.settings).toEqual({ cutShiftX: 0.2, cutShiftY: 0.4 });
  });

  it("keeps a sheet's numbers for the paper it was read on when the profile was given another", async () => {
    await show();
    await press("2. Backs");
    for (const box of step(BACKS).querySelectorAll<HTMLInputElement>("input[aria-label*='scale, reading in mm']")) await type(box, /top|bottom/.test(box.getAttribute("aria-label")!) ? "R 0.3" : "D 0.5");
    // Glossy's own backs are other numbers than this sheet was printed with.
    elsewhere({ paper_id: "paperg01", settings: { ...SCM, backOffsetX: 0.8, backOffsetY: -1 }, gear_numbers: { cut_offset: offsets, backs: { "hand-same/landscape": {} } } });
    await press("Use these numbers", step(BACKS));
    // It names its paper, so it's in that paper's log; its numbers aren't the other paper's.
    expect(writes[0]).toMatchObject({ path: "/api/print/profiles/matte001/calibration", json: { record: { paper: "Matte 250g" } } });
    expect(writes.filter((w) => w.method !== "POST" && !w.refused)).toEqual([]);
    expect(step(BACKS).textContent).toContain("This sheet was on Matte 250g, not Glossy");
    writes = [];
    await press("Use these numbers", step(BACKS));
    expect(writes.at(-1)).toMatchObject({ path: "/api/print/numbers", json: { what: "backs", paper_id: "paperm01", value: { backOffsetX: 0.3, backOffsetY: 0.5 } } });
  });

  const readCut = async () => {
    for (const box of step(CUT).querySelectorAll<HTMLInputElement>("input[aria-label$='where the cut crosses it in mm']")) {
      const label = box.getAttribute("aria-label")!;
      if (!label.startsWith("Back of")) await type(box, /side scale/.test(label) ? "R 0.2" : "D 0.4");
    }
  };

  it("saves a cut sheet's numbers for the mat it was cut on when the profile was switched to the other", async () => {
    await show();
    await press("3. Cut");
    await pickIn("Sheet you printed", "cut", step(CUT));
    await readCut();
    const from = matte.settings as typeof SCM & { cutShiftX: number; cutShiftY: number };
    elsewhere({ settings: { ...from, cutMat: "sticky", ...offsets.sticky } });
    await press("Use these numbers", step(CUT));
    expect(writes.at(-1)).toMatchObject({ method: "PATCH", json: { at: cutAt("electrostatic") }, refused: true });
    expect(step(CUT).textContent).toContain("changed somewhere else");
    expect(step(CUT).textContent).toContain("its numbers are saved for the electrostatic mat");
    // Its numbers aren't waiting in the form, on a mat they aren't for.
    expect(numbers().textContent).not.toContain("Not saved yet");
    expect(numbers().querySelector("select")!.value).toBe("sticky");
    writes = [];
    await press("Use these numbers", step(CUT));
    const next = { cutShiftX: Math.round((offsets.electrostatic.cutShiftX + 0.2) * 100) / 100, cutShiftY: Math.round((offsets.electrostatic.cutShiftY + 0.4) * 100) / 100 };
    expect(writes.filter((w) => w.method !== "POST")).toMatchObject([{ path: "/api/print/numbers", method: "PUT", json: { what: "cut_offset", cutter_id: "cutter01", key: "electrostatic", value: next } }]);
    expect(step(CUT).textContent).not.toContain("changed somewhere else");
  });

  it("says so first when the cutter changed after the first reading was typed", async () => {
    gear = fakeGear({ printer: { printer1: "ET-8550" }, paper: { paperm01: "Matte 250g", paperg01: "Glossy" }, cutter: { cutter01: "CAMEO 5 Alpha", cutter02: "Old cutter" } });
    await show();
    await press("3. Cut");
    await readCut();
    elsewhere({ cutter_id: "cutter02" });
    await act(async () => client.invalidateQueries());
    await tick();
    await press("Use these numbers", step(CUT));
    expect(writes).toEqual([]);
    expect(step(CUT).textContent).toContain("changed since you started reading this sheet, so nothing was saved");
    await press("Use these numbers", step(CUT));
    expect(writes.map((w) => [w.method, w.json.at])).toEqual([["POST", { cut_offset: { cutter_id: "cutter02" } }], ["PATCH", cutAt("electrostatic", "cutter02")]]);
    expect(step(CUT).textContent).not.toContain("changed since you started");
  });

  it("puts a sheet read on another paper in that paper's numbers, and leaves this one's", async () => {
    await show();
    await press("2. Backs");
    await type([...step(BACKS).querySelectorAll("label")].find((l) => l.textContent?.startsWith("Paper or card stock used"))!.querySelector("input")!, "Glossy");
    for (const box of step(BACKS).querySelectorAll<HTMLInputElement>("input[aria-label*='scale, reading in mm']")) await type(box, /top|bottom/.test(box.getAttribute("aria-label")!) ? "R 0.3" : "D 0.5");
    expect(step(BACKS).textContent).toContain("This sheet was on Glossy, not Matte 250g");
    await press("Use these numbers", step(BACKS));
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(["POST /api/print/profiles/matte001/calibration", "PUT /api/print/numbers"]);
    expect(writes[1]!.json).toMatchObject({ what: "backs", printer_id: "printer1", paper_id: "paperg01", key: "hand-same/landscape", value: { backRotate: 0, backOffsetX: 0.3, backOffsetY: 0.5 } });
    expect(number("Backs down").value).toBe("0");
    expect(step(BACKS).textContent).toContain("in the log of Glossy, and so are its numbers");
  });

  it("asks which offset is right when two profiles disagree, for only the profiles it's about", async () => {
    const value = { cutShiftX: -0.1, cutShiftY: -0.2 };
    gear.questions = [
      { what: "cut_offset", printer_id: "", paper_id: "", cutter_id: "cutter01", key: "electrostatic", current: null, choices: [{ value, profiles: [{ id: "matte001", name: "Matte" }] }, { value: { cutShiftX: 0, cutShiftY: -0.2 }, profiles: [{ id: "other001", name: "Other" }] }] },
    ];
    await show();
    await tick();
    const question = () => bench().querySelector(".pp-question");
    expect(question()!.textContent).toContain("Cut offset for CAMEO 5 Alpha, electrostatic mat");
    await press("Use this", question()!);
    expect(writes[0]).toMatchObject({ path: "/api/print/numbers", method: "PUT", json: { what: "cut_offset", cutter_id: "cutter01", key: "electrostatic", value, everyone: true } });
    // The number saved for it now isn't sent back as this page read it: the profile goes back to it.
    gear.questions = [{ what: "cut_offset", printer_id: "", paper_id: "", cutter_id: "cutter01", key: "electrostatic", current: { cutShiftX: 0, cutShiftY: -0.5 }, choices: [{ value, profiles: [{ id: "matte001", name: "Matte" }] }] }];
    await act(async () => client.invalidateQueries());
    await tick();
    writes = [];
    await act(async () => question()!.querySelector<HTMLButtonElement>("button[aria-label*='0.5']")!.click());
    await tick();
    expect(writes.map((w) => [w.path, w.json])).toEqual([["/api/print/profiles/matte001", { own: { cut_offset: "follow" } }]]);
    gear.questions = [{ what: "cut_offset", printer_id: "", paper_id: "", cutter_id: "cutter01", key: "electrostatic", current: null, choices: [{ value, profiles: [{ id: "matte001", name: "Matte" }] }, { value: { cutShiftX: 0, cutShiftY: -0.2 }, profiles: [{ id: "other001", name: "Other" }] }] }];
    await act(async () => client.invalidateQueries());
    await tick();
    writes = [];
    await press("Keep each profile's own", question()!);
    expect(writes.map((w) => [w.path, w.json])).toEqual([
      ["/api/print/profiles/matte001", { own: { cut_offset: "keep" } }],
      ["/api/print/profiles/other001", { own: { cut_offset: "keep" } }],
    ]);
    await choose("glossy01");
    expect(question()).toBeNull();
  });

  it("notes a Studio calibration with which of that day's cuts came after it, and asks for a new cut", async () => {
    const cut = (id: string, date: string) => ({ id, date, mat: "electrostatic", cutWith: { cutShiftX: 0, cutShiftY: 0 }, says: { cutShiftX: 0, cutShiftY: -0.6 }, readings: { "1-top": -0.6 }, turn: 0, stretchX: 0, stretchY: 0, spread: 0 });
    gear.cutters[0]!.cut_log = [cut("early", "2026-12-20"), cut("morning", "2026-12-27"), cut("evening", "2026-12-27")];
    await show();
    await press("3. Cut");
    await press("I calibrated it in Studio", step(CUT));
    const form = step(CUT).querySelector<HTMLFormElement>("form[aria-label='Studio calibration']")!;
    await type(form.querySelector<HTMLInputElement>("input[type=date]")!, "2026-12-27");
    await type(form.querySelector<HTMLInputElement>("input[type=time]")!, "15:17");
    const boxes = [...form.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
    expect(boxes).toHaveLength(2);
    await act(async () => boxes[1]!.click());
    gear.cutters[0]!.needs_test = ["electrostatic"];
    await press("Save", form);
    expect(writes[0]).toMatchObject({ path: "/api/print/gear/cutter01/studio", method: "POST", json: { date: "2026-12-27", time: "15:17", after: ["evening"] } });
    expect(step(CUT).textContent).toContain("You calibrated CAMEO 5 Alpha in Studio on Dec 27, 2026, 15:17");
  });

  it("shows what to choose in the print dialog", async () => {
    profiles = [{ ...matte, preset: { id: "preset01", chosen: true, name: "ICC - Matte (Letter)", computer: "Studio", thick: true, notes: "Rear slot" } }, glossy];
    await show();
    const said = step("Print the calibration sheet").querySelector("section[aria-label='In your print dialog']")!;
    for (const words of ["ICC - Matte (Letter)", "Studio", "Thick paperOn", "Rear slot", "Choose paper size Letter"]) expect(said.textContent).toContain(words);
  });
});
