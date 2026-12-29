import { DEFAULT_SETTINGS } from "@yama/core/print";
import { QueryClient } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import type { Profile } from "./api";
import { saveNumbers } from "./gearNumbers";

const api = vi.hoisted(() => ({ putNumbers: vi.fn(async () => ({})), patchProfile: vi.fn(async (id: string) => ({ id })) }));
vi.mock("./api", async (original) => ({ ...(await original<typeof import("./api")>()), ...api }));
beforeEach(() => void vi.clearAllMocks());

const kept = { ...DEFAULT_SETTINGS, cutMat: "electrostatic" as const, cutShiftX: 0.4, cutShiftY: -0.6, brightness: 5 };
const profile = {
  id: "matte001", name: "Matte", settings: kept, printer_id: "printer1", paper_id: "paper001", cutter_id: "cutter01",
  numbers: { backs: "gear", colour: "gear", cut_offset: "gear", cut_settings: "gear" },
} as unknown as Profile;

it("saves only what was measured, never a project's other numbers with it", async () => {
  // A project with numbers of its own, on the other mat.
  const project = { ...kept, cutMat: "sticky" as const, cutShiftX: 0.2, cutShiftY: 0.8, gamma: 1.4 };
  await saveNumbers(new QueryClient(), profile, project, { cutShiftX: 0.5, brightness: 9 });
  expect(api.putNumbers.mock.calls).toEqual([[{ what: "cut_offset", printer_id: "", paper_id: "", cutter_id: "cutter01", key: "sticky", value: { cutShiftX: 0.5 } }]]);
  expect(api.patchProfile.mock.calls).toEqual([["matte001", { brightness: 9 }, { colour: { printer_id: "printer1", paper_id: "paper001", key: "" } }]]);
});
