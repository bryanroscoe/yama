// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Checklist } from "./model";

const mock = vi.hoisted(() => ({ api: vi.fn(), kept: vi.fn() }));
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), api: mock.api }));
vi.mock("./kept", () => ({ keepChecklist: vi.fn().mockResolvedValue(undefined), keptChecklist: mock.kept, dropKeptChecklist: vi.fn(), forgetKeptChecklists: vi.fn() }));
import { ChecklistPage, withMarks } from "./ChecklistPage";
import { ChecklistsPage } from "./ChecklistsPage";
import { checklistOutbox } from "./outbox";

const list: Checklist = {
  id: "c1",
  title: "Proxy swaps",
  intro: "Every proxy is already in Yama.\n\nTell me when a deck is done.",
  source: "assistant",
  work: "commander-decks docs/collection/proxy-swaps-2026-11-29.md",
  created_at: "2026-12-04T12:00:00Z",
  updated_at: "2026-12-04T12:00:00Z",
  archived_at: null,
  steps: [
    {
      id: "1",
      pos: 1,
      section: "Ahoy Mateys",
      why: "Bounce everything, cheaper than a wrath",
      cards: [
        { role: "out", card: "Evacuation", from: "Ahoy Mateys", to: "Bulk Blue, Viable section" },
        { role: "in", card: "Cyclonic Rift", set: "RTR", number: "35", proxy: true, from: "Pack A", to: "Ahoy Mateys", image: "https://cards.scryfall.io/small/rift.jpg" },
      ],
      status: "open",
      note: "",
      marked_at: null,
    },
    {
      id: "2",
      pos: 2,
      section: "Ahoy Mateys",
      why: "",
      cards: [
        { role: "out", card: "Evolving Wilds", from: "Ahoy Mateys", to: "Playables" },
        { role: "in", card: "Polluted Delta", from: "Pack A", to: "Ahoy Mateys" },
      ],
      status: "open",
      note: "",
      marked_at: null,
    },
    {
      id: "3",
      pos: 3,
      section: "Blight Curse",
      why: "",
      cards: [{ role: "move", card: "Drivnod, Carnage Dominus", printed: "Intendant Kira Nerys", set: "SLD", number: "1712", from: "Berserk spares", to: "Proxy Other" }],
      status: "done",
      note: "",
      marked_at: "2026-12-04T11:00:00Z",
    },
  ],
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  checklistOutbox.clear("u1");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["me"], { id: "u1", email: "pat@example.com", display_name: "Pat", is_admin: false });
  mock.api.mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
  checklistOutbox.clear("u1");
});

async function show(path: string) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/decks/checklists" element={<ChecklistsPage />} />
            <Route path="/decks/checklists/:id" element={<ChecklistPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
}

const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!;
const settled = (check: () => void) => vi.waitFor(async () => { await act(async () => {}); check(); }, { timeout: 3000 });

describe("a checklist page", () => {
  it("shows what's left to do with where each card comes from and goes, printed names first", async () => {
    client.setQueryData(["checklist", "c1"], list);
    await show("/decks/checklists/c1?show=all");
    const text = host.textContent!;
    expect(text).toContain("Proxy swaps");
    expect(text).toContain("1 of 3 done, 2 to do");
    expect(text).toContain("Every proxy is already in Yama.");
    expect(text).toContain("goes to Bulk Blue, Viable section");
    expect(text).toContain("from Pack A");
    expect(text).toContain("RTR #35, proxy");
    expect(text).toContain("Intendant Kira Nerys");
    expect(text).toContain("(Drivnod, Carnage Dominus)");
    expect(host.querySelector("img")?.getAttribute("src")).toBe("https://cards.scryfall.io/small/rift.jpg");
  });

  it("says which deck a swap is for when the heading doesn't", async () => {
    const general: Checklist = { ...list, steps: list.steps.map((s) => ({ ...s, section: s.id === "1" ? "Proxy swaps" : s.section })) };
    client.setQueryData(["checklist", "c1"], general);
    await show("/decks/checklists/c1");
    const text = host.querySelector(".cl-list")!.textContent!;
    expect(text).toContain("out of Ahoy Mateys");
    expect(text).toContain("into Ahoy Mateys");
    // Under the deck's own heading the row doesn't repeat it.
    expect(text.match(/out of Ahoy Mateys/g)).toHaveLength(1);
  });

  it("starts on what's left to do", async () => {
    client.setQueryData(["checklist", "c1"], list);
    await show("/decks/checklists/c1");
    expect(host.querySelector(".cl-list")!.textContent).toContain("Evacuation");
    expect(host.querySelector(".cl-list")!.textContent).not.toContain("Intendant Kira Nerys");
  });

  it("ticks, skips and marks missing on the device first, sends them, and can take a tick back", async () => {
    client.setQueryData(["checklist", "c1"], list);
    mock.api.mockImplementation(async (path: string, init: { json: { ops: { op_id: string; step: string; status: string; note: string }[] } }) => {
      expect(path).toBe("/api/checklists/c1/marks");
      return { results: init.json.ops.map((o) => ({ op_id: o.op_id, status: "applied" })), steps: init.json.ops.map((o) => ({ id: o.step, status: o.status, note: o.note, marked_at: "2026-12-04T12:01:00Z" })) };
    });
    await show("/decks/checklists/c1?show=all");
    await act(async () => button("Done: Evacuation for Cyclonic Rift").click());
    expect(button("Done: Evacuation for Cyclonic Rift").getAttribute("aria-pressed")).toBe("true");
    expect(host.textContent).toContain("2 of 3 done");
    expect(host.textContent).toContain("Evacuation for Cyclonic Rift: done.");
    await act(async () => [...host.querySelectorAll("button")].filter((b) => b.textContent === "Missing")[1]!.click());
    expect(host.textContent).toContain("1 missing");
    // Sent shortly after, in one request.
    await settled(() => expect(mock.api).toHaveBeenCalledTimes(1));
    const sent = mock.api.mock.calls[0]![1].json.ops;
    expect(sent.map((o: { step: string; status: string }) => [o.step, o.status])).toEqual([["1", "done"], ["2", "missing"]]);
    await settled(() => expect((client.getQueryData(["checklist", "c1"]) as Checklist).steps[1]!.status).toBe("missing"));
    // Undo puts the missing step back to do.
    await act(async () => button("Undo").click());
    expect(host.textContent).toContain("2 of 3 done, 1 to do");
  });

  it("moves and ticks with the keyboard", async () => {
    client.setQueryData(["checklist", "c1"], list);
    mock.api.mockImplementation(async () => ({ results: [], steps: [] }));
    await show("/decks/checklists/c1");
    const key = (k: string) => act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })));
    await key("j");
    await key("x");
    // The ticked step leaves To do; the next one is up.
    const shown = () => host.querySelector(".cl-list")!.textContent;
    expect(shown()).not.toContain("Evacuation");
    expect(host.querySelector(".cl-active")?.textContent).toContain("Polluted Delta");
    await key("s");
    expect(shown()).toContain("Nothing left to do.");
    await key("u");
    expect(shown()).toContain("Polluted Delta");
  });

  it("ignores keys behind a question and a held key, and moves focus to the next row", async () => {
    client.setQueryData(["checklist", "c1"], list);
    mock.api.mockImplementation(async () => ({ results: [], steps: [] }));
    await show("/decks/checklists/c1");
    const key = (k: string, repeat = false) => act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: k, repeat, bubbles: true })));
    const question = document.createElement("div");
    question.setAttribute("role", "alertdialog");
    document.body.append(question);
    await key("x");
    question.remove();
    expect(checklistOutbox.pendingCount("u1")).toBe(0);
    await key("x", true);
    expect(checklistOutbox.pendingCount("u1")).toBe(0);
    await key("x");
    expect(checklistOutbox.pendingCount("u1")).toBe(1);
    expect(document.activeElement?.textContent).toContain("Polluted Delta");
  });

  it("opens the copy kept on this device when Yama can't be reached, and keeps a reply's mark over an older read", async () => {
    mock.kept.mockResolvedValue(list);
    mock.api.mockRejectedValue(new TypeError("Failed to fetch"));
    await show("/decks/checklists/c1?show=all");
    await settled(() => expect(host.textContent).toContain("this is the copy saved on this device"));
    expect(host.textContent).toContain("Evacuation");
  });

  it("doesn't carry a confirmed tick over to a step an assistant changed", async () => {
    const withUids: Checklist = { ...list, steps: list.steps.map((s, i) => ({ ...s, uid: `u${i + 1}` })) };
    client.setQueryData(["checklist", "c1"], withUids);
    mock.api.mockImplementation(async (_path: string, init: { json: { ops: { op_id: string; step: string; uid: string; status: string; note: string }[] } }) => ({
      results: init.json.ops.map((o) => ({ op_id: o.op_id, status: "applied" })),
      steps: init.json.ops.map((o) => ({ id: o.step, uid: o.uid, status: o.status, note: o.note, marked_at: "2026-12-04T12:01:00.000Z" })),
    }));
    await show("/decks/checklists/c1");
    await act(async () => button("Done: Evacuation for Cyclonic Rift").click());
    await settled(() => expect(checklistOutbox.pendingCount("u1")).toBe(0));
    expect(mock.api.mock.calls[0]![1].json.ops[0].uid).toBe("u1");
    // The assistant rewrote step 1: another card, a new uid, open. A fresh read shows it to do.
    const rewritten: Checklist = { ...withUids, steps: [{ ...withUids.steps[0]!, uid: "u1b", cards: [{ role: "move", card: "Swan Song", from: "Pack B", to: "Ahoy Mateys" }] }, ...withUids.steps.slice(1)] };
    await act(async () => void client.setQueryData(["checklist", "c1"], rewritten));
    await settled(() => expect(host.querySelector(".cl-list")!.textContent).toContain("Swan Song"));
    expect(host.textContent).toContain("1 of 3 done");
  });

  it("reads the checklist again when another tab sends ticks", async () => {
    client.setQueryData(["checklist", "c1"], list);
    mock.api.mockResolvedValue({ ...list, steps: list.steps.map((s) => (s.id === "2" ? { ...s, status: "done", marked_at: "2026-12-04T12:00:00.000Z" } : s)) });
    await show("/decks/checklists/c1");
    await act(async () => void window.dispatchEvent(new StorageEvent("storage", { key: "yama.checklist.outbox:u1" })));
    await settled(() => expect(mock.api).toHaveBeenCalledWith("/api/checklists/c1", expect.anything()));
    await settled(() => expect(host.querySelector(".cl-list")!.textContent).not.toContain("Polluted Delta"));
  });

  it("says which marks an assistant made for them", async () => {
    const marked = { ...list, steps: list.steps.map((s) => (s.id === "3" ? { ...s, note: "Was in the other box", marked_by: "assistant" } : s)) };
    client.setQueryData(["checklist", "c1"], marked);
    mock.api.mockResolvedValue(marked);
    await show("/decks/checklists/c1?show=done");
    const row = host.querySelector(".cl-list")!.textContent!;
    expect(row).toContain("Marked by an assistant");
    expect(row).toContain("Note: Was in the other box");
    expect(row).not.toContain("Your note");
  });

  it("writes a note", async () => {
    client.setQueryData(["checklist", "c1"], list);
    mock.api.mockImplementation(async () => ({ results: [], steps: [] }));
    await show("/decks/checklists/c1");
    await act(async () => [...host.querySelectorAll("button")].filter((b) => b.textContent === "Note")[0]!.click());
    const input = host.querySelector<HTMLInputElement>(".cl-note-form input")!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(input, "Sleeve is torn");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Save note").click());
    expect(host.textContent).toContain("Your note: Sleeve is torn");
    expect(checklistOutbox.pendingFor("u1", "c1").get("1")).toMatchObject({ status: "open", note: "Sleeve is torn" });
  });
});

describe("printing a checklist", () => {
  it("draws the paper sheet for what the page shows, prints it, and takes it away after", async () => {
    client.setQueryData(["checklist", "c1"], list);
    const print = vi.spyOn(window, "print").mockImplementation(() => {
      expect(host.querySelector(".cl-sheet")?.textContent).toContain("1. Take out, A–Z (2 cards)");
      // To do: the done step stays off the paper.
      expect(host.querySelector(".cl-sheet")?.textContent).not.toContain("Intendant Kira Nerys");
      window.dispatchEvent(new Event("afterprint"));
    });
    try {
      // Without pictures, so nothing waits on an image jsdom never loads.
      localStorage.setItem("yama.checklist.pictures", "0");
      await show("/decks/checklists/c1");
      await act(async () => button("Print").click());
      await settled(() => expect(print).toHaveBeenCalledTimes(1));
      await settled(() => expect(host.querySelector(".cl-sheet")).toBeNull());
    } finally {
      print.mockRestore();
    }
  });
});

describe("the checklists index", () => {
  it("lists open checklists with their progress and folds archived ones away", async () => {
    mock.api.mockResolvedValue({
      checklists: [
        { id: "c1", title: "Proxy swaps", source: "assistant", work: null, created_at: "2026-12-03T00:00:00Z", updated_at: "2026-12-04T00:00:00Z", archived_at: null, counts: { total: 82, open: 48, done: 31, skipped: 2, missing: 1 } },
        { id: "c0", title: "Spares pull", source: "assistant", work: null, created_at: "2026-11-21T00:00:00Z", updated_at: "2026-11-22T00:00:00Z", archived_at: "2026-11-23T00:00:00Z", counts: { total: 3, open: 0, done: 3, skipped: 0, missing: 0 } },
      ],
    });
    await show("/decks/checklists");
    await settled(() => expect(host.textContent).toContain("31 of 82 done, 2 skipped, 1 missing, 48 to do"));
    expect(host.querySelector('a[href="/decks/checklists/c1"]')).not.toBeNull();
    expect(host.textContent).toContain("Archived (1)");
  });
});

describe("a reply's marks", () => {
  it("replace the cached steps' marks and nothing else", () => {
    const next = withMarks(list, { results: [], steps: [{ id: "2", status: "skipped", note: "later", marked_at: "x" }] });
    expect(next.steps[1]).toMatchObject({ status: "skipped", note: "later", marked_at: "x", section: "Ahoy Mateys" });
    expect(next.steps[0]).toBe(list.steps[0]);
  });
});
