import { beforeEach, describe, expect, it, vi } from "vitest";
import { createServerCatalog } from "./serverCatalog";
import { decide } from "./pipeline";
import { NameIndex } from "./fuzzy";

const apiMock = vi.hoisted(() => vi.fn());

vi.mock("../offline/cards", () => ({ offlineCardNames: async () => [
  { i: "keep", n: "Keep Card" }, { i: "double", n: "Front Face // Back Face" },
  { i: "brainstorm", n: "Brainstorm" }, { i: "adventure", n: "Harmonized Trio // Brainstorm" },
] }));
vi.mock("../api", () => ({ api: apiMock, ApiError: class extends Error {} }));

describe("identity-only scan catalog", () => {
  beforeEach(() => {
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

  it("loads UB printed-name and custom reskin aliases, caches offline, and never overrides standalone card names", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    });
    apiMock.mockResolvedValueOnce({
      aliases: [
        ["Dracula, Lord of Blood", "Front Face // Back Face"],
        ["Guts's Greatsword", "Keep Card"],
        ["Brainstorm", "Harmonized Trio // Brainstorm"],
      ],
    });
    const catalog = await createServerCatalog({ identityOnly: true });
    const names = new NameIndex(catalog.names());
    expect((await decide("", "Dracula, Lord of Blood", { catalog, names }))[0]?.name).toBe("Front Face // Back Face");
    expect((await decide("", "Guts's Greatsword", { catalog, names }))[0]?.name).toBe("Keep Card");
    // Standalone Oracle card name is never clobbered by an alias.
    expect(catalog.fullName?.("Brainstorm")).toBe("Brainstorm");

    // Offline fallback uses cached aliases.
    apiMock.mockRejectedValueOnce(new Error("offline"));
    const cached = await createServerCatalog({ identityOnly: true });
    expect(cached.fullName?.("Guts's Greatsword")).toBe("Keep Card");
    vi.unstubAllGlobals();
  });
});
