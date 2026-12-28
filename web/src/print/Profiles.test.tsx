// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanSettings, type PrintSettings } from "@yama/core/print";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ api: vi.fn(), ask: vi.fn() }));
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), api: mock.api }));
vi.mock("../components/confirm", () => ({ ask: mock.ask }));
import { LayoutPanel } from "./LayoutPanel";

const at = { created_at: "2026-12-06T10:00:00Z", updated_at: "2026-12-06T10:00:00Z" };
const HOME = cleanSettings({ page: "letter", landscape: true, flip: "hand" });
const START = [
  { ...at, id: "home0001", name: "Home", printer: "ET-8550", paper: "", notes: "", default: true, settings: HOME },
  { ...at, id: "duplex01", name: "A long name for thin glossy duplex", printer: "", paper: "Thin glossy", notes: "Best on High.\nLet it dry.", default: false, settings: cleanSettings({ page: "letter", flip: "long" }) },
];

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
let profiles: Record<string, unknown>[];
let writes: { path: string; method: string; json?: Record<string, unknown> }[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  writes = [];
  profiles = START;
  mock.ask.mockReset();
  mock.api.mockReset();
  mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: Record<string, unknown> }) => {
    if (init?.method) {
      writes.push({ path, method: init.method, json: init.json });
      const id = path.split("/").at(-1);
      if (init.method === "DELETE") return (profiles = profiles.filter((p) => p.id !== id)), {};
      const saved = { ...at, ...init.json, id };
      profiles = [...profiles.filter((p) => p.id !== id).map((p) => (init.json!.default ? { ...p, default: false } : p)), saved];
      return saved;
    }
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
    expect(writes.at(-1)).toMatchObject({ path: "/api/print/profiles/duplex01", method: "PUT", json: { paper: "Thin glossy", notes: "Best on High.\nLet it dry.", settings: { flip: "hand", profileId: null } } });
    await more(1, "Delete");
    expect(writes.at(-1)).toMatchObject({ path: "/api/print/profiles/duplex01", method: "DELETE" });
  });

  it("makes a profile the default without touching its settings", async () => {
    await show({ ...HOME, profileId: "home0001" });
    await more(1, "Make default");
    expect(writes).toMatchObject([{ path: "/api/print/profiles/duplex01", method: "PUT", json: { default: true, name: "A long name for thin glossy duplex", settings: { flip: "long" } } }]);
  });

  it("changes only the default on the profile as it is now, not as it was read", async () => {
    await show({ ...HOME, profileId: "home0001" });
    // Changed by Claude since this page read it.
    profiles = [START[0]!, { ...START[1]!, notes: "Newer notes", settings: { ...HOME, dpi: 600 } }];
    await more(1, "Make default");
    expect(writes.at(-1)!.json).toMatchObject({ default: true, notes: "Newer notes", settings: { dpi: 600, flip: "hand" } });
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
    expect(field("Printer").value).toBe("ET-8550");
    expect(field("Paper or card stock").value).toBe("");
    await press("Cancel", host);
    expect(document.activeElement?.textContent).toBe("New profile");
  });
});
