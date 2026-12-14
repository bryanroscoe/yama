import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPinned, sha256Hex, type Pinned } from "./ortWebgpu";

describe("fetchPinned", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("skips re-hashing cached bytes when verified x-yama-sha256 header and size match", async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const sha256 = await sha256Hex(payload);
    const pinned: Pinned = { url: "https://cdn.example/ort.wasm", size: payload.byteLength, sha256 };
    const store = new Map<string, Response>();
    store.set(pinned.url, new Response(payload, { headers: { "x-yama-sha256": sha256 } }));

    vi.stubGlobal("caches", {
      open: async () => ({
        match: async (u: string) => store.get(u),
        put: async (u: string, r: Response) => void store.set(u, r),
        delete: async (u: string) => store.delete(u),
      }),
    });
    const digestSpy = vi.spyOn(crypto.subtle, "digest");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const got = await fetchPinned(pinned, "test-cache");
    expect(Array.from(got)).toEqual([1, 2, 3, 4, 5]);
    expect(digestSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("verifies a legacy cache entry without header once and stamps x-yama-sha256", async () => {
    const payload = new Uint8Array([9, 8, 7]);
    const sha256 = await sha256Hex(payload);
    const pinned: Pinned = { url: "https://cdn.example/legacy.wasm", size: payload.byteLength, sha256 };
    const store = new Map<string, Response>();
    store.set(pinned.url, new Response(payload));

    vi.stubGlobal("caches", {
      open: async () => ({
        match: async (u: string) => store.get(u),
        put: async (u: string, r: Response) => void store.set(u, r),
        delete: async (u: string) => store.delete(u),
      }),
    });
    const digestSpy = vi.spyOn(crypto.subtle, "digest");

    const first = await fetchPinned(pinned, "test-cache");
    expect(Array.from(first)).toEqual([9, 8, 7]);
    expect(digestSpy).toHaveBeenCalledTimes(1);
    expect(store.get(pinned.url)?.headers.get("x-yama-sha256")).toBe(sha256);

    digestSpy.mockClear();
    const second = await fetchPinned(pinned, "test-cache");
    expect(Array.from(second)).toEqual([9, 8, 7]);
    expect(digestSpy).not.toHaveBeenCalled();
  });

  it("evicts and re-downloads when cached size or hash is wrong", async () => {
    const good = new Uint8Array([10, 20, 30, 40]);
    const bad = new Uint8Array([1, 2]);
    const sha256 = await sha256Hex(good);
    const pinned: Pinned = { url: "https://cdn.example/bad.wasm", size: good.byteLength, sha256 };
    const store = new Map<string, Response>();
    store.set(pinned.url, new Response(bad, { headers: { "x-yama-sha256": sha256 } }));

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
    expect(store.get(pinned.url)?.headers.get("x-yama-sha256")).toBe(sha256);
  });
});
