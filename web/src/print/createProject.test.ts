// A new project starts with the default profile's card back, whichever way its cards come in
// (Codex review of #270: uploads alone skipped it).
import { MAGIC_BACK, type PrintProject } from "@yama/core/print";
import { describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ defaults: null as unknown, saved: [] as PrintProject[] }));
vi.mock("./api", async (orig) => ({
  ...(await orig<typeof import("./api")>()),
  getDefaults: vi.fn(async () => ({ settings: mock.defaults })),
  saveProject: vi.fn(async (_id: string, p: PrintProject) => {
    mock.saved.push(p);
    return {};
  }),
}));

const { createProject } = await import("./PrintProjects");

describe("a new project's card back", () => {
  it("is the default profile's", async () => {
    mock.defaults = { cardBack: "magic" };
    await createProject({ name: "Uploads" });
    expect(mock.saved.at(-1)!.back).toEqual(MAGIC_BACK);
    mock.defaults = { cardBack: "1LrVX0pUcye9n_0RtaDNVl2xPrQgn7CYf" };
    await createProject({ name: "MPC" });
    expect(mock.saved.at(-1)!.back).toEqual({ src: "mpc", id: "1LrVX0pUcye9n_0RtaDNVl2xPrQgn7CYf" });
  });

  it("is none to begin with when no default names one", async () => {
    mock.defaults = null;
    await createProject({ name: "Plain" });
    expect(mock.saved.at(-1)!.back).toBeNull();
  });
});
