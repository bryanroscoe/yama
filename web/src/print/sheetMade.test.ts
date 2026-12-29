// @vitest-environment jsdom
import { cleanSettings, type PrintSettings } from "@yama/core/print";
import { beforeEach, expect, it, vi } from "vitest";
import { gearOf, lastSheet, rememberCutFile, rememberSheet } from "./sheetMade";

const profile = (id: string, printer_id = "printer1", paper_id = "paperm01", cutter_id = "cutter01") => gearOf({ id, printer_id, paper_id, cutter_id });
const s = (more: Partial<PrintSettings> = {}) => cleanSettings({ flip: "hand-same", landscape: true, cutMat: "electrostatic", ...more });

beforeEach(() => localStorage.clear());

it("a sheet is remembered for the whole combination it was made with", () => {
  rememberSheet(s({ cutShiftX: 0.2 }), profile("one"));
  // Another profile of the same printer, paper and cutter reads the same sheet.
  expect(lastSheet(s(), profile("two"))!.made.cutShiftX).toBe(0.2);
  for (const other of [profile("one", "printer2"), profile("one", "printer1", "paperg01"), profile("one", "printer1", "paperm01", "cutter02")]) expect(lastSheet(s(), other)).toBeNull();
  expect(lastSheet(s({ flip: "hand" }), profile("one"))).toBeNull();
  expect(lastSheet(s({ landscape: false }), profile("one"))).toBeNull();
  expect(lastSheet(s({ cutMat: "sticky" }), profile("one"))).toBeNull();
});

it("a profile with no printer or paper named keeps its own", () => {
  rememberSheet(s({ cutShiftX: 0.2 }), profile("one", "", ""));
  expect(lastSheet(s(), profile("one", "", ""))).not.toBeNull();
  expect(lastSheet(s(), profile("two", "", ""))).toBeNull();
});

it("a sheet printed before the mat was changed is the one cut on the new mat, with that cut file's offset", () => {
  rememberSheet(s({ backOffsetY: 0.4, cutShiftX: 0.2 }), profile("one"));
  rememberCutFile(s({ cutMat: "sticky", backOffsetY: 0.9, cutShiftX: 0.7 }), profile("one"));
  expect(lastSheet(s({ cutMat: "sticky" }), profile("one"))!.made).toMatchObject({ backOffsetY: 0.4, cutShiftX: 0.7 });
  expect(lastSheet(s(), profile("one"))!.made.cutShiftX).toBe(0.2);
});

it("the newest sheet printed is the one a cut file is for, not an older one cut on that mat", () => {
  vi.useFakeTimers({ now: new Date("2026-12-28T10:00:00Z") });
  try {
    rememberSheet(s({ cutMat: "sticky", backOffsetY: 0.1 }), profile("one"));
    vi.setSystemTime(new Date("2026-12-28T11:00:00Z"));
    rememberSheet(s({ backOffsetY: 0.4 }), profile("one"));
    rememberCutFile(s({ cutMat: "sticky", backOffsetY: 0.9, cutShiftX: 0.7 }), profile("one"));
    const last = lastSheet(s({ cutMat: "sticky" }), profile("one"))!;
    expect(last.made).toMatchObject({ backOffsetY: 0.4, cutShiftX: 0.7 });
    expect(last.at).toBe("2026-12-28T11:00:00.000Z");
  } finally {
    vi.useRealTimers();
  }
});
