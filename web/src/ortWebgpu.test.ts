import { afterEach, describe, expect, it, vi } from "vitest";
import { clearPinnedMemoryForTests, fetchPinned, PinnedDownload, sha256Hex, type Pinned } from "./ortWebgpu";

describe("fetchPinned", () => {
  afterEach(() => {
    clearPinnedMemoryForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("verifies Cache API bytes on first read and reuses verified in-memory bytes without re-hashing", async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const sha256 = await sha256Hex(payload);
    const pinned: Pinned = { url: "https://cdn.example/ort.wasm", size: payload.byteLength, sha256 };
    const store = new Map<string, Response>();
    store.set(pinned.url, new Response(payload));

    const openSpy = vi.fn(async () => ({
      match: async (u: string) => store.get(u),
      put: async (u: string, r: Response) => void store.set(u, r),
      delete: async (u: string) => store.delete(u),
    }));
    vi.stubGlobal("caches", { open: openSpy });
    const digestSpy = vi.spyOn(crypto.subtle, "digest");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const first = await fetchPinned(pinned, "test-cache");
    expect(Array.from(first)).toEqual([1, 2, 3, 4, 5]);
    expect(digestSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    digestSpy.mockClear();
    openSpy.mockClear();
    const second = await fetchPinned(pinned, "test-cache");
    expect(Array.from(second)).toEqual([1, 2, 3, 4, 5]);
    expect(digestSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("rejects and evicts same-length corrupted cache bytes even if x-yama-sha256 header matches", async () => {
    const good = new Uint8Array([10, 20, 30, 40]);
    const sameLenBad = new Uint8Array([10, 20, 30, 99]);
    const sha256 = await sha256Hex(good);
    const pinned: Pinned = { url: "https://cdn.example/bad.wasm", size: good.byteLength, sha256 };
    const store = new Map<string, Response>();
    store.set(pinned.url, new Response(sameLenBad, { headers: { "x-yama-sha256": sha256 } }));

    vi.stubGlobal("caches", {
      open: async () => ({
        match: async (u: string) => store.get(u),
        put: async (u: string, r: Response) => void store.set(u, r),
        delete: async (u: string) => store.delete(u),
      }),
    });
    const fetchSpy = vi.fn(async () => new Response(good));
    vi.stubGlobal("fetch", fetchSpy);
    const onDownload = vi.fn();

    const got = await fetchPinned(pinned, "test-cache", onDownload);
    expect(Array.from(got)).toEqual([10, 20, 30, 40]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(onDownload).toHaveBeenCalledTimes(1);
  });

  it("evicts failed downloads from memory so a retry succeeds", async () => {
    const good = new Uint8Array([7, 8, 9]);
    const sha256 = await sha256Hex(good);
    const pinned: Pinned = { url: "https://cdn.example/retry.wasm", size: good.byteLength, sha256 };
    const store = new Map<string, Response>();
    vi.stubGlobal("caches", {
      open: async () => ({
        match: async (u: string) => store.get(u),
        put: async (u: string, r: Response) => void store.set(u, r),
        delete: async (u: string) => store.delete(u),
      }),
    });
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(new Response("err", { status: 503 }))
      .mockResolvedValueOnce(new Response(good));
    vi.stubGlobal("fetch", fetchSpy);

    await expect(fetchPinned(pinned, "test-cache")).rejects.toBeInstanceOf(PinnedDownload);
    const got = await fetchPinned(pinned, "test-cache");
    expect(Array.from(got)).toEqual([7, 8, 9]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
