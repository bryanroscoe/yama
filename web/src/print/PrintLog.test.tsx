// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), api: mock.api }));
import { cutTryWords, PrintLog } from "./PrintLog";

const entry = {
  id: "log-entry-0001",
  project_id: "p1",
  project_name: "Blue tricks",
  profile_name: null,
  mode: "duplex",
  sheets: 1,
  cards: 8,
  pages: null,
  dpi: 1200,
  printer: "",
  outcome: null,
  note: "",
  cuts: [{ id: "cut-try-0001", at: "2026-12-08T20:00:00Z", material: "", depth: 4, force: 25, speed: 4, passes: null, result: "partly", note: "Not dry yet" }],
  printed_at: "2026-12-08T18:00:00Z",
};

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
  mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: unknown }) => {
    if (path.startsWith("/api/print/log/") && init?.method === "PUT") return entry;
    if (path.startsWith("/api/print/log")) return { entries: [entry], next: null, printed: 1, last_printed: entry.printed_at };
    throw new Error(`unexpected ${path}`);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("the print log's cuts", () => {
  it("shows each cut tried on a print, and notes another, starting from the last one's settings", async () => {
    const router = createMemoryRouter([{ path: "/print/log", element: <PrintLog /> }], { initialEntries: ["/print/log"] });
    await act(async () => root.render(<QueryClientProvider client={client}>{<RouterProvider router={router} />}</QueryClientProvider>));
    await settle();
    expect(host.textContent).toContain("Only in places blade 4, force 25, speed 4. Not dry yet");
    await act(async () => button("Note a cut").click());
    const field = (label: string) => [...host.querySelectorAll(".pp-num")].find((f) => f.textContent?.startsWith(label))!.querySelector("input")!;
    expect(field("Force").value).toBe("25");
    // Saved only once it says whether it went through.
    expect(button("Save the cut").disabled).toBe(true);
    await type(field("Speed"), "3");
    await type(field("Passes"), "2");
    await act(async () => button("Went through").click());
    await act(async () => button("Save the cut").click());
    await settle();
    const put = mock.api.mock.calls.find(([path, init]) => path === "/api/print/log/log-entry-0001" && init?.method === "PUT")!;
    expect(put[1].json.cut).toMatchObject({ depth: 4, force: 25, speed: 3, passes: 2, result: "through", material: "", note: "" });
    expect(put[1].json.cut.id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("lists cut files made with an offset that's out of date, until they're dismissed", async () => {
    let old = [{ id: "file0001", project_id: "p1", project_name: "Blue tricks", format: "studio3", made_at: "2026-12-20T18:00:00Z", cutter: "CAMEO 5 Alpha", mat: "electrostatic", offset: { cutShiftX: 0, cutShiftY: -0.6 }, now: { cutShiftX: 0, cutShiftY: -0.2 }, own_offset: true }];
    mock.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/api/print/cut-files/file0001" && init?.method === "DELETE") return (old = []), {};
      if (path.startsWith("/api/print/log")) return { entries: [entry], next: null, old_cut_files: old };
      throw new Error(`unexpected ${path}`);
    });
    const router = createMemoryRouter([{ path: "/print/log", element: <PrintLog /> }], { initialEntries: ["/print/log"] });
    await act(async () => root.render(<QueryClientProvider client={client}>{<RouterProvider router={router} />}</QueryClientProvider>));
    await settle();
    const said = () => host.querySelector("section[aria-label='Cut files to make again']");
    for (const words of ["Blue tricks", ".studio3", "CAMEO 5 Alpha", "−0.6", "Now", "−0.2", "choose \"Use the profile's\" in its Layout first"]) expect(said()!.textContent).toContain(words);
    await act(async () => button("Dismiss").click());
    await settle();
    expect(said()).toBeNull();
  });

  it("sends the same cut again when a save's answer is lost", async () => {
    const answer = mock.api.getMockImplementation()!;
    let lost = true;
    mock.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (init?.method === "PUT" && lost) {
        lost = false;
        throw new Error("connection lost");
      }
      return answer(path, init);
    });
    const router = createMemoryRouter([{ path: "/print/log", element: <PrintLog /> }], { initialEntries: ["/print/log"] });
    await act(async () => root.render(<QueryClientProvider client={client}>{<RouterProvider router={router} />}</QueryClientProvider>));
    await settle();
    await act(async () => button("Note a cut").click());
    await act(async () => button("Went through").click());
    await act(async () => button("Save the cut").click());
    await settle();
    expect(host.textContent).toContain("connection lost");
    await act(async () => button("Save the cut").click());
    await settle();
    const ids = mock.api.mock.calls.filter(([, init]) => init?.method === "PUT").map(([, init]) => init.json.cut.id);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });

  it("names a cut's settings as Silhouette Studio does", () => {
    expect(cutTryWords({ material: "Cardstock", depth: 4, force: 25, speed: 3, passes: 1 })).toBe("Cardstock, blade 4, force 25, speed 3, 1 pass");
    expect(cutTryWords({ material: "", depth: null, force: null, speed: null, passes: null })).toBe("settings not noted");
  });

  it("formats selective reprint log entries cleanly", async () => {
    const reprintEntry = { ...entry, id: "log-reprint-1", pages: "reprint", cards: 8 };
    const rangedReprint = { ...entry, id: "log-reprint-2", pages: "reprint 2", cards: 2 };
    mock.api.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/print/log")) return { entries: [reprintEntry, rangedReprint], next: null, printed: 2, last_printed: entry.printed_at };
      throw new Error(`unexpected ${path}`);
    });
    const router = createMemoryRouter([{ path: "/print/log", element: <PrintLog /> }], { initialEntries: ["/print/log"] });
    await act(async () => root.render(<QueryClientProvider client={client}>{<RouterProvider router={router} />}</QueryClientProvider>));
    await settle();
    expect(host.textContent).toContain("1 sheet, 8 cards, reprint, 1200 dpi.");
    expect(host.textContent).toContain("1 sheet, 2 cards, reprint (sheets 2), 1200 dpi.");
    expect(host.textContent).not.toContain("sheets reprint");
  });
});
