// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, Link, Route, RouterProvider, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultCustomSpec, type CustomCard } from "@yama/core/print";
import { UnsavedPrompt, useUnsavedChanges } from "../unsaved";
import { CustomCards } from "./CustomCards";
import { customCardKey } from "./customApi";
import { CustomCardDialog, CustomCardEditor, CustomCardPage } from "./CustomCardStudio";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let qc: QueryClient;

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

async function mount(el: ReactElement, route = "/print/custom") {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        // A data router: the studio's unsaved-changes guard blocks navigation through it.
        createElement(RouterProvider, { router: createMemoryRouter([{ path: "*", element: el }], { initialEntries: [route] }) }),
      ),
    );
  });
  return host;
}

const okJson = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

const waitFor = async (check: () => boolean, ms = 1000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
  }
};

describe("CustomCards library and CustomCardEditor", () => {
  it("lists saved custom cards, filters by group, and offers Import/Export/Print actions", async () => {
    const cards: CustomCard[] = [
      {
        id: "berserk-01",
        name: "Dragonslayer",
        real_name: "Buster Sword",
        oracle_id: "5e060d58-4d6e-425c-b7d4-727669fcce5b",
        group_name: "Berserk",
        spec: defaultCustomSpec({ name: "Dragonslayer", realName: "Buster Sword", group: "Berserk" }),
        version: 1,
        created_at: "2026-12-14T12:00:00Z",
        updated_at: "2026-12-14T12:00:00Z",
      },
      {
        id: "other-01",
        name: "Custom Token",
        real_name: null,
        oracle_id: null,
        group_name: "Tokens",
        spec: defaultCustomSpec({ name: "Custom Token", group: "Tokens" }),
        version: 1,
        created_at: "2026-12-14T12:00:00Z",
        updated_at: "2026-12-14T12:00:00Z",
      },
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/print/custom-cards")) return okJson({ cards, max: 1000 });
      return okJson({});
    });

    const el = await mount(
      createElement(Routes, null, createElement(Route, { path: "/print/custom", element: createElement(CustomCards) })),
    );
    await waitFor(() => el.textContent?.includes("Dragonslayer") ?? false);

    expect(el.textContent).toContain("Dragonslayer");
    expect(el.textContent).toContain("Buster Sword");
    expect(el.textContent).toContain("Custom Token");
    expect(el.textContent).toContain("Import pack");
    expect(el.textContent).toContain("Export pack");
    expect(el.textContent).toContain("Print all");

    // Filter to the Berserk group.
    const select = el.querySelector("select")!;
    await act(async () => {
      select.value = "Berserk";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(el.textContent).toContain("Dragonslayer");
    expect(el.textContent).not.toContain("Custom Token");
    expect(el.textContent).toContain("Print 1");
  });

  it("auto-fills the Godzilla nickname bar when renaming a seeded Magic card and saves cleanly", async () => {
    const captured: { body: { spec?: { name?: string; realName?: string; oracleId?: string } } | null } = { body: null };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/print/card-seed/")) {
        return okJson({
          oracle_id: "5e060d58-4d6e-425c-b7d4-727669fcce5b",
          name: "Buster Sword",
          mana_cost: "{3}",
          type_line: "Artifact — Equipment",
          oracle_text: "Equipped creature gets +3/+2.\nEquip {2}",
          power: null,
          toughness: null,
          loyalty: null,
          colors: "",
          rarity: "mythic",
          artist: "Artist",
          printing_id: "374d7383-a1a7-4eea-91f7-290180e14cc9",
          faces: [],
        });
      }
      if (url.includes("/api/print/custom-cards/card-test-01") && init?.method === "PUT") {
        captured.body = JSON.parse(String(init.body));
        return okJson({
          id: "card-test-01",
          name: captured.body?.spec?.name ?? "Dragonslayer",
          real_name: captured.body?.spec?.realName ?? "Buster Sword",
          oracle_id: "5e060d58-4d6e-425c-b7d4-727669fcce5b",
          group_name: "Berserk",
          spec: captured.body?.spec,
          version: 1,
          created_at: "2026-12-14T12:00:00Z",
          updated_at: "2026-12-14T12:00:00Z",
        });
      }
      if (url.includes("/api/cards/autocomplete")) {
        return okJson(["Buster Sword", "Buster Blader"]);
      }
      return okJson([]);
    });

    const onSaved = vi.fn();
    const el = await mount(
      createElement(CustomCardEditor, {
        cardId: "card-test-01",
        initialSpec: defaultCustomSpec({ group: "Berserk" }),
        initialVersion: 0,
        seedOracleId: "5e060d58-4d6e-425c-b7d4-727669fcce5b",
        onSaved,
      }),
    );
    await waitFor(() => [...el.querySelectorAll("input")].some((i) => i.value === "Buster Sword"));

    // Autocomplete uses the real string[] response shape.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const lookupInput = [...el.querySelectorAll("input")].find((i) => i.getAttribute("list") === "cc-card-suggestions")!;
    await act(async () => {
      setter.call(lookupInput, "Buster");
      lookupInput.dispatchEvent(new Event("input", { bubbles: true }));
      lookupInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitFor(() => el.querySelectorAll("#cc-card-suggestions option").length === 2);
    expect([...el.querySelectorAll("#cc-card-suggestions option")].map((o) => o.getAttribute("value"))).toEqual([
      "Buster Sword",
      "Buster Blader",
    ]);

    // Rename "Buster Sword" -> "Dragonslayer": realName should populate automatically.
    const inputs = [...el.querySelectorAll("input")];
    const nameInput = inputs.find((i) => i.placeholder === "Dragonslayer")!;
    expect(nameInput.value).toBe("Buster Sword");
    await act(async () => {
      setter.call(nameInput, "Dragonslayer");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      nameInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitFor(() => [...el.querySelectorAll("input")].some((i) => i.placeholder.startsWith("Optional:") && i.value === "Buster Sword"));

    const nickInput = [...el.querySelectorAll("input")].find((i) => i.placeholder.startsWith("Optional:"))!;
    expect(nickInput.value).toBe("Buster Sword");

    const saveBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save")!;
    await act(async () => {
      saveBtn.click();
    });
    await waitFor(() => onSaved.mock.calls.length > 0);

    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(captured.body?.spec?.name).toBe("Dragonslayer");
    expect(captured.body?.spec?.realName).toBe("Buster Sword");
  });
});

describe("unsaved edits to a custom card", () => {
  const saved: CustomCard = {
    id: "card-kept-01",
    name: "Saved name",
    real_name: null,
    oracle_id: null,
    group_name: "",
    spec: defaultCustomSpec({ name: "Saved name" }),
    version: 3,
    created_at: "2026-12-14T12:00:00Z",
    updated_at: "2026-12-14T12:00:00Z",
  };
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  const nameInput = (el: HTMLElement) => [...el.querySelectorAll("input")].find((i) => i.placeholder === "Dragonslayer");
  const typeName = (el: HTMLElement, value: string) =>
    act(async () => {
      setter.call(nameInput(el), value);
      nameInput(el)!.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const button = (words: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === words);
  const click = (el: HTMLElement) => act(async () => el.click());
  const asked = () => document.body.textContent?.includes("Leave without saving?") ?? false;
  let failing = false;

  const mountPage = async () => {
    failing = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => (failing ? new Response("bad gateway", { status: 502 }) : okJson(saved)));
    const el = await mount(
      createElement(
        Routes,
        null,
        createElement(Route, { path: "/print/custom/:id", element: createElement("div", null, createElement(CustomCardPage), createElement(Link, { to: "/elsewhere" }, "Go")) }),
        createElement(Route, { path: "*", element: createElement("p", null, "Elsewhere") }),
      ),
      `/print/custom/${saved.id}`,
    );
    await waitFor(() => !!nameInput(el));
    return el;
  };

  it("keeps the editor when a background refetch fails", async () => {
    const el = await mountPage();
    await typeName(el, "Typed for twenty minutes");
    failing = true;
    await act(async () => void (await qc.refetchQueries({ queryKey: customCardKey(saved.id) })));
    expect(qc.getQueryState(customCardKey(saved.id))?.status).toBe("error");
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect(nameInput(el)?.value).toBe("Typed for twenty minutes");
  });

  it("asks before a link leaves typed edits, and not when nothing changed", async () => {
    const el = await mountPage();
    const link = [...el.querySelectorAll("a")].find((a) => a.textContent === "Go")!;
    await typeName(el, "Renamed");
    await click(link);
    expect(asked()).toBe(true);
    await click(button("Keep editing")!);
    expect(nameInput(el)?.value).toBe("Renamed");
    // Saved: leaves without a question.
    await click(button("Save custom card")!);
    await waitFor(() => el.textContent?.includes("Saved.") ?? false);
    await click(link);
    expect(asked()).toBe(false);
    expect(el.textContent).toContain("Elsewhere");
  });

  it("asks before the dialog closes over typed edits", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => okJson([]));
    const onClose = vi.fn();
    await mount(createElement(CustomCardDialog, { title: "Edit", existing: saved, onSaveAndUse: vi.fn(), onClose }));
    await click(button("Cancel")!);
    expect(onClose).toHaveBeenCalledTimes(1);
    await typeName(document.body, "Renamed");
    await click(button("Cancel")!);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(asked()).toBe(true);
    await click(button("Leave without saving")!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("keeps the dialog's editor when a deleted card is looked up again", async () => {
    let reply = async () => new Response("gone", { status: 404 });
    vi.spyOn(globalThis, "fetch").mockImplementation(() => reply());
    await mount(createElement(CustomCardDialog, { title: "Edit", existingId: saved.id, onSaveAndUse: vi.fn(), onClose: vi.fn() }));
    await waitFor(() => !!nameInput(document.body));
    await typeName(document.body, "Typed a lot");
    reply = () => new Promise((r) => setTimeout(() => r(new Response("bad gateway", { status: 502 })), 50));
    await act(async () => {
      const again = qc.refetchQueries({ queryKey: customCardKey(saved.id) });
      await new Promise((r) => setTimeout(r, 20));
      expect(qc.getQueryState(customCardKey(saved.id))?.status).toBe("pending");
      await again;
    });
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect(nameInput(document.body)?.value).toBe("Typed a lot");
  });

  it("asks for the page under the dialog while the card is loading or failed to", async () => {
    let answer = (_: Response) => {};
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise((r) => (answer = r)));
    const UnsavedProject = () => {
      const guard = useUnsavedChanges(true);
      const [open, setOpen] = useState(false);
      return createElement(
        "div",
        null,
        createElement(UnsavedPrompt, { guard }),
        createElement(Link, { to: "/elsewhere" }, "Go"),
        createElement("button", { onClick: () => setOpen(true) }, "Edit card"),
        open && createElement(CustomCardDialog, { title: "Edit", existingId: saved.id, onSaveAndUse: vi.fn(), onClose: vi.fn() }),
      );
    };
    await mount(
      createElement(Routes, null, createElement(Route, { path: "/print/p1", element: createElement(UnsavedProject) }), createElement(Route, { path: "*", element: createElement("p", null, "Elsewhere") })),
      "/print/p1",
    );
    const go = () => click([...document.querySelectorAll("a")].find((a) => a.textContent === "Go")!);
    await click(button("Edit card")!);
    expect(document.body.textContent).toContain("Loading the custom card");
    await go();
    expect(asked()).toBe(true);
    await click(button("Keep editing")!);
    await act(async () => {
      answer(new Response("bad gateway", { status: 502 }));
      await new Promise((r) => setTimeout(r, 30));
    });
    await go();
    expect(asked()).toBe(true);
    await click(button("Leave without saving")!);
    expect(document.body.textContent).toContain("Elsewhere");
  });

  it("says a card was deleted elsewhere and saves it anew", async () => {
    const el = await mountPage();
    await typeName(el, "Kept");
    let sent: { version?: number } | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method !== "PUT") return new Response("gone", { status: 404 });
      sent = JSON.parse(String(init.body));
      return okJson({ ...saved, version: 1 });
    });
    await act(async () => void (await qc.refetchQueries({ queryKey: customCardKey(saved.id) })));
    await waitFor(() => el.textContent?.includes("was deleted") ?? false);
    expect(el.textContent).toContain("was deleted");
    await click(button("Save custom card")!);
    await waitFor(() => !!sent);
    expect(sent!.version).toBe(0);
  });

  it("saves a card anew once a save finds it deleted", async () => {
    const onSaveAndUse = vi.fn();
    const versions: number[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method !== "PUT") return okJson([]);
      const { version } = JSON.parse(String(init.body));
      versions.push(version);
      return version === 0 ? okJson({ ...saved, version: 1 }) : new Response("custom card not found", { status: 404 });
    });
    await mount(createElement(CustomCardDialog, { title: "Edit", existing: saved, onSaveAndUse, onClose: vi.fn() }));
    await typeName(document.body, "Kept");
    await click(button("Save and use on card")!);
    await waitFor(() => document.body.textContent?.includes("was deleted") ?? false);
    expect(document.body.textContent).toContain("was deleted");
    await click(button("Save and use on card")!);
    await waitFor(() => onSaveAndUse.mock.calls.length > 0);
    expect(versions).toEqual([3, 0]);
    expect(onSaveAndUse).toHaveBeenCalledTimes(1);
  });

  it("doesn't pull you back to a new card left while it saved", async () => {
    let finish = () => {};
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) =>
      init?.method === "PUT" ? new Promise((r) => (finish = () => r(okJson(saved)))) : Promise.resolve(okJson([])),
    );
    const el = await mount(
      createElement(
        Routes,
        null,
        createElement(Route, { path: "/print/custom/new", element: createElement("div", null, createElement(CustomCardPage), createElement(Link, { to: "/elsewhere" }, "Go")) }),
        createElement(Route, { path: "/print/custom/:id", element: createElement("p", null, "Pulled back") }),
        createElement(Route, { path: "*", element: createElement("p", null, "Elsewhere") }),
      ),
      "/print/custom/new",
    );
    await typeName(el, "New card");
    await click(button("Save custom card")!);
    await click([...el.querySelectorAll("a")].find((a) => a.textContent === "Go")!);
    await click(button("Leave without saving")!);
    expect(el.textContent).toContain("Elsewhere");
    await act(async () => {
      finish();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(el.textContent).toContain("Elsewhere");
  });
});

describe("a custom card started from a Magic card", () => {
  const seed = {
    oracle_id: "5e060d58-4d6e-425c-b7d4-727669fcce5b",
    name: "Buster Sword",
    mana_cost: "{3}",
    type_line: "Artifact — Equipment",
    oracle_text: "Equip {2}",
    power: null,
    toughness: null,
    loyalty: null,
    colors: "",
    rarity: "mythic",
    artist: "Scryfall Artist",
    printing_id: "374d7383-a1a7-4eea-91f7-290180e14cc9",
    faces: [],
  };
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  const input = (find: (i: HTMLInputElement) => boolean) => [...document.querySelectorAll("input")].find(find)!;
  const type = (i: HTMLInputElement, value: string) =>
    act(async () => {
      setter.call(i, value);
      i.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const click = (words: string) =>
    act(async () => [...document.querySelectorAll<HTMLElement>("button, [role=tab]")].find((b) => b.textContent?.trim() === words)!.click());
  const title = () => input((i) => i.placeholder === "Dragonslayer");
  const nickname = () => input((i) => i.placeholder.startsWith("Optional:"));
  let sent: { spec: { artist?: string } } | null = null;

  const mountEditor = async (spec = defaultCustomSpec(), seedStatus = 200, version = 0) => {
    sent = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).includes("/card-seed/")) return seedStatus === 200 ? okJson(seed) : new Response("no answer", { status: seedStatus });
      if (init?.method === "PUT") sent = JSON.parse(String(init.body));
      return okJson({ id: "card-seed-01", spec: sent?.spec, version: 1 });
    });
    const el = await mount(createElement(CustomCardEditor, { cardId: "card-seed-01", initialSpec: spec, initialVersion: version, seedOracleId: seed.oracle_id }));
    if (seedStatus === 200 && version === 0) await waitFor(() => title().value === "Buster Sword");
    return el;
  };

  it("drops the nickname bar when the title goes back to the card's own name", async () => {
    await mountEditor();
    await type(title(), "Buster Swordd");
    expect(nickname().value).toBe("Buster Sword");
    await type(title(), "Buster Sword");
    expect(nickname().value).toBe("");
    await type(title(), "Dragonslayer");
    expect(nickname().value).toBe("Buster Sword");
  });

  it("drops the Scryfall artist's credit with their art", async () => {
    await mountEditor();
    await click("Art");
    await click("Use Scryfall art");
    await click("Save");
    await waitFor(() => !!sent);
    expect(sent!.spec.artist).toBe("Scryfall Artist");
    sent = null;
    await click("Clear art");
    await click("Save");
    await waitFor(() => !!sent);
    expect(sent!.spec.artist).toBeUndefined();
  });

  it("keeps an artist typed on a saved card when its Scryfall art goes", async () => {
    await mountEditor(defaultCustomSpec({ artist: "Typed", art: { src: "scryfall", id: seed.printing_id, face: "front" } }), 200, 3);
    await click("Art");
    await click("Clear art");
    await click("Save");
    await waitFor(() => !!sent);
    expect(sent!.spec.artist).toBe("Typed");
  });

  it("says when the uploaded art isn't in this browser, until it's chosen again", async () => {
    const file = new File(["guts"], "guts.png", { type: "image/png" });
    const key = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("guts")))].map((b) => b.toString(16).padStart(2, "0")).join("");
    vi.stubGlobal("createImageBitmap", async () => ({ width: 744, height: 1039, close: () => undefined }));
    const el = await mountEditor(defaultCustomSpec({ art: { src: "upload", key, name: "guts.png" } }));
    await click("Art");
    const missing = () => el.textContent?.includes("This artwork isn't in this browser.") ?? false;
    await waitFor(missing);
    expect(missing()).toBe(true);
    const picker = input((i) => i.getAttribute("aria-label") === "Choose custom artwork");
    Object.defineProperty(picker, "files", { value: [file] });
    await act(async () => void picker.dispatchEvent(new Event("change", { bubbles: true })));
    await waitFor(() => el.textContent?.includes("Uploaded art: guts.png") ?? false);
    expect(missing()).toBe(false);
    vi.unstubAllGlobals();
  });

  it("says when the card couldn't be loaded, but not when there's no such card", async () => {
    const error = (el: HTMLElement) => el.querySelector(".error, [role=alert]");
    const el = await mountEditor(defaultCustomSpec(), 502);
    await waitFor(() => !!error(el));
    expect(error(el)).toBeTruthy();
    act(() => root!.unmount());
    host!.remove();
    const other = await mountEditor(defaultCustomSpec(), 404);
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(error(other)).toBeNull();
  });
});
