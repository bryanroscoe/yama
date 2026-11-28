// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { api } from "../api";
import { useBatchedCardArt } from "./useCardArt";

vi.mock("../api", () => ({ api: vi.fn() }));

it("loads a full six-player history page's art and credits with a bounded number of searches", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(api).mockImplementation(async (path) => {
    const query = new URL(path, "https://example.invalid").searchParams.get("q")!;
    const names = [...query.matchAll(/!"([^"]+)"/g)].map((m) => m[1]!).filter((n) => n !== "Amy and Bob");
    return { cards: names.map((name) => ({ name, image_art_crop: `https://art.invalid/${name}`, artist: `Artist ${name}` })), total: names.length, page_size: 50 } as never;
  });
  const names = [...Array.from({ length: 300 }, (_, i) => `Commander ${i}`), "Amy and Bob"];
  function Probe() { return <output>{JSON.stringify([...useBatchedCardArt(names)])}</output>; }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement("div"); const root = createRoot(host);
  try {
    await act(async () => { root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>); });
    await vi.waitFor(async () => {
      await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
      expect(JSON.parse(host.textContent || "[]")).toHaveLength(301);
    });
    const result = new Map<string, { art: string; artist: string }>(JSON.parse(host.textContent!));
    expect(result.get("Commander 299")?.artist).toBe("Artist Commander 299");
    expect(result.get("Amy and Bob")?.art).toBe("https://art.invalid/Amy");
    expect(vi.mocked(api).mock.calls.length).toBeLessThan(20);
  } finally { await act(async () => root.unmount()); client.clear(); }
});
