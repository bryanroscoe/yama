import { describe, expect, it } from "vitest";
import { asProfile, currentNumbers, following, layoutOf, layoutOnly, numberWords, ownWhatChanged, sameLayout, sheetNotes, upToDate, type GearProfile } from "./gear";
import { cleanSettings, DEFAULT_SETTINGS, type PrintSettings } from "./types";

const settings = (x: Partial<PrintSettings> = {}): PrintSettings => ({ ...DEFAULT_SETTINGS, flip: "hand-same", landscape: true, cutMat: "electrostatic", profileId: "profile-1", ...following(true), ...x });
const profile = (x: Partial<GearProfile> = {}): GearProfile => ({
  id: "profile-1",
  settings: { flip: "hand-same", landscape: true, cutMat: "electrostatic", cutShiftY: -0.2, backOffsetY: 0.4 },
  numbers: { backs: "gear", colour: "unset", cut_offset: "gear", cut_settings: "unset" },
  gear_numbers: {
    backs: { "hand-same/landscape": { backRotate: 0, backOffsetX: 0, backOffsetY: 0.4 }, "hand/landscape": { backRotate: 0.1, backOffsetX: 0, backOffsetY: -0.6 } },
    cut_offset: { electrostatic: { cutShiftX: 0, cutShiftY: -0.2 } },
  },
  ...x,
});
const now = (s: PrintSettings, p: GearProfile) => upToDate(s, p, cleanSettings(p.settings));

describe("a project that follows its profile", () => {
  it("has the numbers as they are now, for its own mat and turn", () => {
    const s = now(settings({ cutShiftY: -0.6, brightness: 9 }), profile());
    expect([s.cutShiftY, s.backOffsetY, s.brightness]).toEqual([-0.2, 0.4, 0]);
    expect(now(s, profile())).toBe(s);
    expect(now({ ...s, flip: "hand" }, profile()).backOffsetY).toBe(-0.6);
    // Never another mat's or turn's: not measured is 0 and says so.
    const other = now({ ...s, flip: "long", cutMat: "sticky" }, profile());
    expect([other.backOffsetY, other.cutShiftY]).toEqual([0, 0]);
    expect(currentNumbers("backs", { ...s, flip: "long" }, profile(), cleanSettings(profile().settings)).state).toBe("unset");
  });
  it("keeps a copy of its own when it doesn't follow", () => {
    const old = settings({ ...following(false), cutShiftY: -0.6 });
    expect(now(old, profile())).toBe(old);
    expect(now({ ...old, liveBacks: true }, profile())).toMatchObject({ cutShiftY: -0.6, backOffsetY: 0.4 });
    expect(cleanSettings({ profileId: "profile-1" })).toMatchObject(following(false));
  });
  it("uses the profile's own numbers where it keeps its own", () => {
    for (const state of ["ask", "own"] as const) {
      const p = profile({ settings: { ...(profile().settings as object), cutShiftX: 1 }, numbers: { ...profile().numbers, cut_offset: state } });
      expect(now(settings(), p)).toMatchObject({ cutShiftX: 1, cutShiftY: -0.2 });
      expect(currentNumbers("cut_offset", settings({ cutMat: "sticky" }), p, cleanSettings(p.settings)).state).toBe("unset");
    }
    const free = profile({ numbers: { backs: "free", colour: "free", cut_offset: "free", cut_settings: "free" }, gear_numbers: {} });
    expect(now(settings(), free)).toMatchObject({ backOffsetY: 0.4, cutShiftY: -0.2 });
  });
});

describe("a number changed by hand", () => {
  const was = now(settings(), profile());
  it("is the project's own from then on, with its group only", () => {
    expect(ownWhatChanged(was, { ...was, cutShiftX: 0.3 })).toMatchObject({ liveCutOffset: false, liveBacks: true, liveColour: true });
    expect(ownWhatChanged(was, { ...was, bleed: 2 })).toMatchObject(following(true));
  });
  it("isn't one that came with another profile, mat or turn", () => {
    expect(ownWhatChanged(was, { ...was, profileId: "profile-2", cutShiftX: 1 })).toMatchObject(following(true));
    expect(ownWhatChanged(was, { ...was, flip: "hand", backOffsetY: 0 })).toMatchObject(following(true));
    expect(ownWhatChanged({ ...was, ...following(false) }, { ...was, cutShiftX: 1 })).toMatchObject(following(true));
  });
});

it("a profile holds nothing that is the project's, and a new paper's layout no numbers", () => {
  expect(asProfile(settings({ skip: [1], sort: "name" }))).toMatchObject({ skip: [], sort: "added", profileId: null, ...following(false) });
  expect(layoutOnly(settings({ backOffsetY: 1, cutShiftX: 1, brightness: 5, gamma: 1.2, cutForce: 9, bleed: 2 }))).toMatchObject({ backOffsetY: 0, cutShiftX: 0, brightness: 0, gamma: 1, cutForce: null, bleed: 2 });
});

it("a layout has no measured number and nothing that is the project's", () => {
  const layout = layoutOf(cleanSettings({ flip: "hand", dpi: 600, backOffsetY: 0.4, brightness: 5, cutDepth: 3, liveBacks: true, profileId: "matte001", sort: "name" }));
  expect(layout).toMatchObject({ flip: "hand", dpi: 600 });
  for (const k of ["backOffsetY", "brightness", "cutShiftX", "cutDepth", "liveBacks", "profileId", "sort", "skip"]) expect(layout).not.toHaveProperty(k);
});

it("two layouts are the same whatever was measured, or whose they are", () => {
  const s = settings();
  expect(sameLayout(s, { ...s, ...following(false), cutShiftX: 1, backOffsetY: 2, gamma: 1.2, cutForce: 20, profileId: null, skip: [3] })).toBe(true);
  expect(sameLayout(s, { ...s, bleed: 2 })).toBe(false);
  expect(sameLayout(s, { ...s, cutMat: "sticky" })).toBe(false);
});

it("says numbers in one line", () => {
  expect(numberWords("backs", { backRotate: 0.25, backOffsetY: -0.6 })).toBe("turn 0.25°, right 0, down −0.6 mm");
  expect(numberWords("cut_offset", { cutShiftX: -0.1 })).toBe("right −0.1, down 0 mm");
  expect(numberWords("colour", {})).toBe("no change");
  expect(numberWords("cut_settings", { cutMaterial: "Cardstock", cutPasses: 1 })).toBe("Cardstock, 1 pass");
  expect(numberWords("cut_settings", {})).toBe("none noted");
});

it("reads why a sheet isn't counted, and nothing it can't", () => {
  expect(sheetNotes([{ id: "a", copy: true }, { id: "b", beforeStudio: true, profilePaper: "Matte" }, { id: "c", copy: "yes" }, null, { copy: true }])).toEqual({ a: { copy: true }, b: { beforeStudio: true, profilePaper: "Matte" }, c: {} });
  expect(sheetNotes(undefined)).toEqual({});
});
