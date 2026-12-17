import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearScanAliasCache, createServerCatalog } from "./serverCatalog";
import { decide } from "./pipeline";
import { NameIndex } from "./fuzzy";

const apiMock = vi.hoisted(() => vi.fn());
const accountState = vi.hoisted(() => ({ id: undefined as string | null | undefined }));

vi.mock("../offline/cards", () => ({ offlineCardNames: async () => [
  { i: "keep", n: "Keep Card" }, { i: "double", n: "Front Face // Back Face" },
  { i: "brainstorm", n: "Brainstorm" }, { i: "adventure", n: "Harmonized Trio // Brainstorm" },
] }));
vi.mock("../api", () => {
  class MockApiError extends Error {
    constructor(readonly status: number, message: string) {
      super(message);
    }
  }
  return {
    api: apiMock,
    ApiError: MockApiError,
    signedInAccount: () => accountState.id,
  };
});

describe("identity-only scan catalog", () => {
  beforeEach(() => {
    accountState.id = undefined;
    apiMock.mockReset();
    apiMock.mockImplementation(() => {
      throw new Error("No network in identity mode");
    });
  });

  it("recognizes plan names and either face without any printing request, and keeps unrelated cards", async () => {
    const catalog = await createServerCatalog({ identityOnly: true, extraNames: ["Plan Card", "Front Face", "Plan Card"] });
    expect(catalog.names()).toEqual(["Keep Card", "Front Face // Back Face", "Front Face", "Back Face", "Brainstorm", "Harmonized Trio // Brainstorm", "Harmonized Trio", "Plan Card"]);
    const names = new NameIndex(catalog.names());
    for (const [read, expected] of [["Plan Card", "Plan Card"], ["Back Face", "Front Face // Back Face"], ["Keep Card", "Keep Card"]]) {
      const found = await decide("R 0214\nMOM EN", read!, { catalog, names });
      expect(found[0]?.name).toBe(expected);
    }
    expect(await catalog.lookup("mom", "214", "en")).toBe(null);
    expect(await catalog.printingsOf?.("Plan Card")).toEqual([]);
    expect((await decide("", "Brainstorm", { catalog, names }))[0]?.name).toBe("Brainstorm");
  });

  it("loads UB printed-name and custom reskin aliases, scopes offline cache by owner, and drops aliases on auth error or account switch", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    accountState.id = "alice";
    apiMock.mockResolvedValueOnce({
      owner_id: "alice",
      aliases: [
        ["Dracula, Lord of Blood", "Front Face // Back Face"],
        ["Guts's Greatsword", "Keep Card"],
        ["brainstorm", "Harmonized Trio // Brainstorm"],
        ["Brainstorm", "Harmonized Trio // Brainstorm"],
      ],
    });
    const catalog = await createServerCatalog({ identityOnly: true });
    const names = new NameIndex(catalog.names());
    expect((await decide("", "Dracula, Lord of Blood", { catalog, names }))[0]?.name).toBe("Front Face // Back Face");
    expect((await decide("", "Guts's Greatsword", { catalog, names }))[0]?.name).toBe("Keep Card");
    // Standalone Oracle card name is never clobbered by an alias, regardless of case.
    expect(catalog.fullName?.("Brainstorm")).toBe("Brainstorm");
    expect(catalog.fullName?.("brainstorm")).toBe("brainstorm");

    // Offline fallback uses cached aliases only for the same confirmed owner.
    apiMock.mockRejectedValueOnce(new Error("offline"));
    const cached = await createServerCatalog({ identityOnly: true });
    expect(cached.names()).toContain("Guts's Greatsword");
    expect(cached.fullName?.("Guts's Greatsword")).toBe("Keep Card");

    // Hanging alias request times out at 1.5 s and falls back cleanly instead of blocking startup.
    vi.useFakeTimers();
    apiMock.mockImplementationOnce(
      (_path: string, opts?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
        }),
    );
    const pendingCatalog = createServerCatalog({ identityOnly: true });
    await vi.advanceTimersByTimeAsync(1500);
    const timedOut = await pendingCatalog;
    expect(timedOut.fullName?.("Guts's Greatsword")).toBe("Keep Card");
    vi.useRealTimers();

    // Different account or signed-out state must NOT receive Alice's cached aliases.
    accountState.id = "bob";
    apiMock.mockRejectedValueOnce(new Error("offline"));
    const bobOffline = await createServerCatalog({ identityOnly: true });
    expect(bobOffline.names()).not.toContain("Guts's Greatsword");
    expect(bobOffline.fullName?.("Guts's Greatsword")).toBe("Guts's Greatsword");

    accountState.id = null;
    apiMock.mockRejectedValueOnce(new Error("offline"));
    const signedOut = await createServerCatalog({ identityOnly: true });
    expect(signedOut.names()).not.toContain("Guts's Greatsword");
    expect(signedOut.fullName?.("Guts's Greatsword")).toBe("Guts's Greatsword");

    // 401/403 clears any cached aliases and returns empty.
    accountState.id = "alice";
    const { ApiError } = await import("../api");
    apiMock.mockRejectedValueOnce(new ApiError(401, "unauthorized"));
    const after401 = await createServerCatalog({ identityOnly: true });
    expect(after401.names()).not.toContain("Guts's Greatsword");
    expect(after401.fullName?.("Guts's Greatsword")).toBe("Guts's Greatsword");
    expect(store.size).toBe(0);

    // Extra deck/plan names not present in offlineCardNames are also protected case-insensitively from aliases.
    accountState.id = "alice";
    apiMock.mockResolvedValueOnce({
      owner_id: "alice",
      aliases: [["sol ring", "Arcane Signet"], ["Sol Ring", "Arcane Signet"]],
    });
    const extraProtected = await createServerCatalog({ identityOnly: true, extraNames: ["Sol Ring"] });
    expect(extraProtected.fullName?.("Sol Ring")).toBe("Sol Ring");
    expect(extraProtected.fullName?.("sol ring")).toBe("sol ring");

    clearScanAliasCache();
    vi.unstubAllGlobals();
  });
});
