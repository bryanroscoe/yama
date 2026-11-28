// @vitest-environment jsdom
import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, useSearchParams } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { GameHistoryPage } from "./GameHistory";

vi.mock("../api", async (original) => ({ ...await original<typeof import("../api")>(), api: vi.fn(async () => ({ games: [], has_more: false })) }));
vi.mock("../auth", () => ({ useMe: () => ({ data: { id: "u" } }) }));
vi.mock("./store", () => ({ usePendingDeletes: () => [] }));
vi.mock("../components/useCardArt", () => ({ useBatchedCardArt: () => new Map() }));
vi.mock("../bugs/BugButton", () => ({ BugButton: () => null }));

it("keeps every typed character while URL navigation is delayed, and follows Back", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.history.replaceState({}, "", "/group?playgroup=g&q=Ghalta");
  window.history.pushState({}, "", "/group?playgroup=g");
  let release!: () => void;
  let delayed = true;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  function SlowNavigation() { const [params] = useSearchParams(); if (delayed && params.has("q")) throw pending; return null; }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const group = { id: "g", name: "Friends", members: [] } as never;
  try {
    await act(async () => { root.render(<QueryClientProvider client={client}><BrowserRouter><Suspense fallback={<p>Waiting</p>}><GameHistoryPage embeddedGroup={group} /><SlowNavigation /></Suspense></BrowserRouter></QueryClientProvider>); });
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    let typed = "";
    for (const letter of "Éowyn, Shieldmaiden") {
      typed += letter;
      await act(async () => { set.call(input, input.value + letter); input.dispatchEvent(new Event("input", { bubbles: true })); });
      expect(input.value).toBe(typed);
    }
    delayed = false;
    await act(async () => { release(); await pending; });
    expect(new URL(window.location.href).searchParams.get("q")).toBe(typed);
    expect(input.value).toBe(typed);
    await act(async () => { window.history.back(); await new Promise((r) => setTimeout(r, 30)); });
    expect(input.value).toBe("Ghalta");
  } finally { await act(async () => root.unmount()); client.clear(); host.remove(); }
});
