// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  canRearrangeSeats,
  DRAG_THRESHOLD_PX,
  exceededThreshold,
  hitTestSeat,
  LONG_PRESS_MS,
  nextTapSelection,
  readHubRect,
  readSeatRects,
  type SeatRect,
} from "./seatDrag";

describe("seat drag helpers", () => {
  const rects: SeatRect[] = [
    { seat: 0, left: 0, right: 180, top: 260, bottom: 500 },
    { seat: 1, left: 0, right: 180, top: 10, bottom: 250 },
    { seat: 2, left: 190, right: 370, top: 10, bottom: 250 },
    { seat: 3, left: 190, right: 370, top: 260, bottom: 500 },
  ];

  it("checks travel distance against the drag threshold", () => {
    expect(DRAG_THRESHOLD_PX).toBe(10);
    expect(LONG_PRESS_MS).toBe(450);
    expect(exceededThreshold(100, 100, 106, 108)).toBe(false); // exact 10px
    expect(exceededThreshold(100, 100, 100, 110)).toBe(false);
    expect(exceededThreshold(100, 100, 100, 111)).toBe(true);
    expect(exceededThreshold(100, 100, 108, 108)).toBe(true); // ~11.31px
  });

  it("hit-tests screen-space rects and ignores the dragged source seat", () => {
    expect(hitTestSeat(rects, 90, 380)).toBe(0);
    expect(hitTestSeat(rects, 90, 380, 0)).toBeNull();
    expect(hitTestSeat(rects, 280, 120, 0)).toBe(2);
    expect(hitTestSeat(rects, 185, 120, 0)).toBeNull(); // in the gap between columns
    expect(hitTestSeat(rects, 280, 5, 0)).toBeNull(); // above the grid
    // Inclusive edge bounds
    expect(hitTestSeat(rects, 190, 260, 0)).toBe(3);
    // Point over the center hub returns null even when a panel sits behind it.
    const hub = { left: 150, right: 220, top: 230, bottom: 280 };
    expect(hitTestSeat(rects, 200, 265, 0, hub)).toBeNull();
    expect(hitTestSeat(rects, 230, 265, 0, hub)).toBe(3);
  });

  it("reads the center hub bounding box when present and visible", () => {
    const container = document.createElement("div");
    expect(readHubRect(container)).toBeNull();
    const hub = document.createElement("button");
    hub.className = "hub hub-done";
    hub.getBoundingClientRect = () =>
      ({ left: 140, right: 220, top: 290, bottom: 350, width: 80, height: 60, x: 140, y: 290, toJSON: () => ({}) }) as DOMRect;
    container.append(hub);
    expect(readHubRect(container)).toEqual({ left: 140, right: 220, top: 290, bottom: 350 });
    expect(readHubRect(null)).toBeNull();
  });

  it("reads mounted seat panels with non-zero bounding boxes", () => {
    const container = document.createElement("div");
    const makePanel = (seat: string, rect: Partial<DOMRect>) => {
      const el = document.createElement("section");
      el.className = "panel";
      el.dataset.seat = seat;
      el.getBoundingClientRect = () =>
        ({
          left: rect.left ?? 0,
          right: rect.right ?? 0,
          top: rect.top ?? 0,
          bottom: rect.bottom ?? 0,
          width: rect.width ?? 0,
          height: rect.height ?? 0,
          x: rect.left ?? 0,
          y: rect.top ?? 0,
          toJSON: () => ({}),
        }) as DOMRect;
      container.append(el);
    };
    makePanel("0", { left: 10, right: 110, top: 20, bottom: 120, width: 100, height: 100 });
    makePanel("1", { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }); // hidden/unmeasured
    makePanel("bad", { left: 10, right: 50, top: 10, bottom: 50, width: 40, height: 40 });
    makePanel("2", { left: 120, right: 220, top: 20, bottom: 120, width: 100, height: 100 });

    expect(readSeatRects(container)).toEqual([
      { seat: 0, left: 10, right: 110, top: 20, bottom: 120 },
      { seat: 2, left: 120, right: 220, top: 20, bottom: 120 },
    ]);
    expect(readSeatRects(null)).toEqual([]);
  });

  it("handles tap-to-swap selection transitions", () => {
    expect(nextTapSelection(null, 1)).toEqual({ selected: 1, swap: null });
    expect(nextTapSelection(1, 1)).toEqual({ selected: null, swap: null });
    expect(nextTapSelection(1, 3)).toEqual({ selected: null, swap: [1, 3] });
  });

  it("restricts seat rearrangement to host whole-table games with 2+ players outside commander damage", () => {
    expect(canRearrangeSeats({ following: false, personal: false, playerCount: 4, attack: false, taking: false })).toBe(true);
    expect(canRearrangeSeats({ following: true, personal: false, playerCount: 4, attack: false, taking: false })).toBe(false);
    expect(canRearrangeSeats({ following: false, personal: true, playerCount: 4, attack: false, taking: false })).toBe(false);
    expect(canRearrangeSeats({ following: false, personal: false, playerCount: 1, attack: false, taking: false })).toBe(false);
    expect(canRearrangeSeats({ following: false, personal: false, playerCount: 4, attack: true, taking: false })).toBe(false);
    expect(canRearrangeSeats({ following: false, personal: false, playerCount: 4, attack: false, taking: true })).toBe(false);
  });
});
