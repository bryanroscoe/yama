// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultCustomSpec, type CustomCard } from "@yama/core/print";
import { CustomCards } from "./CustomCards";
import { CustomCardEditor } from "./CustomCardStudio";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

async function mount(el: ReactElement, route = "/print/custom") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(MemoryRouter, { initialEntries: [route] }, el),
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
