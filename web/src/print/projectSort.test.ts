// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import type { ProjectRow } from "./api";
import { PROJECT_SORTS, sortProjects, storedSort, storeSort, type ProjectSort } from "./projectSort";

const row = (name: string, created: number, updated: number, printed: number | null, copies: number, reprints = 0) => {
  const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T10:00:00Z`;
  return { id: name, name, created_at: day(created), updated_at: day(updated), last_printed: printed && day(printed), copies, reprints } as unknown as ProjectRow;
};
const rows = [row("Finish 10", 3, 20, null, 8), row("finish 2", 5, 10, 9, 30, 2), row("Draft", 1, 15, 14, 8, 5), row("Alpha", 9, 12, null, 1)];

beforeEach(() => localStorage.clear());

it("puts projects in each order, and ones it can't tell apart by last changed", () => {
  const names = (s: ProjectSort) => sortProjects(rows, s).map((r) => r.name);
  expect(Object.fromEntries(PROJECT_SORTS.map(([s]) => [s, names(s)]))).toEqual({
    changed: ["Finish 10", "Draft", "Alpha", "finish 2"],
    printed: ["Draft", "finish 2", "Finish 10", "Alpha"],
    created: ["Alpha", "finish 2", "Finish 10", "Draft"],
    name: ["Alpha", "Draft", "finish 2", "Finish 10"],
    cards: ["finish 2", "Finish 10", "Draft", "Alpha"],
    reprints: ["Draft", "finish 2", "Finish 10", "Alpha"],
  });
  expect(rows[0]!.name).toBe("Finish 10");
});

it("keeps the choice on this device, and falls back to last changed", () => {
  expect(storedSort()).toBe("changed");
  storeSort("printed");
  expect(storedSort()).toBe("printed");
  localStorage.setItem("yama.printSort", "sideways");
  expect(storedSort()).toBe("changed");
  const blocked = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  expect(storedSort()).toBe("changed");
  blocked.mockRestore();
});
