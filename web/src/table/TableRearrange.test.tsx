// @vitest-environment jsdom
import { apply, initialState, type TableEvent, type TableSetup, type TableState } from "@yama/core";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DispatchContext, TableScreen, type FollowingTable } from "./TablePlay";
import { LONG_PRESS_MS } from "./seatDrag";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("./wakeLock", () => ({ useScreenAwake: () => {} }));
vi.mock("../components/useCardArt", () => ({ useCardArt: () => new Map() }));
vi.mock("../install", () => ({
  useFullscreen: () => ({ supported: false, on: false, toggle: () => {} }),
  useInstall: () => ({ canPrompt: false, fromShareMenu: false, install: async () => {} }),
}));
vi.mock("../guest", () => ({ isGuest: () => true }));
vi.mock("./share", () => ({
  announceNext: vi.fn(),
  JoinSheet: () => null,
  ShareCard: () => null,
  startHosting: vi.fn(),
  useHosting: () => ({ gameId: null, following: null, movedTo: null }),
  joinUrl: () => "https://yama.ing/table",
}));

const fourPlayerSetup: TableSetup = {
  id: "game-rearrange",
  startedAt: "2026-12-14T18:00:00Z",
  format: "commander",
  startingLife: 40,
  players: [
    { seat: 0, name: "Alice", commanderName: "Atraxa", colorIdentity: "WUBG" },
    { seat: 1, name: "Bob", commanderName: "Krenko", colorIdentity: "R" },
    { seat: 2, name: "Cara", commanderName: "Meren", colorIdentity: "BG" },
    { seat: 3, name: "Dan", commanderName: "Urza", colorIdentity: "U" },
  ],
};

const soloSetup: TableSetup = {
  ...fourPlayerSetup,
  id: "game-solo",
  players: [fourPlayerSetup.players[0]!],
};

let host: HTMLElement;
let root: Root;

function Harness({
  setup = fourPlayerSetup,
  initial,
  following,
  onEvent,
}: {
  setup?: TableSetup;
  initial?: TableState;
  following?: FollowingTable;
  onEvent: (e: TableEvent) => void;
}) {
  const [state, setState] = useState<TableState>(() => initial ?? initialState(setup));
  const dispatch = (e: TableEvent) => {
    onEvent(e);
    setState((s) => apply(s, e));
  };
  return (
    <MemoryRouter initialEntries={["/table/play"]}>
      <DispatchContext.Provider value={dispatch}>
        <TableScreen game={{ setup, log: [] }} state={state} following={following} />
      </DispatchContext.Provider>
    </MemoryRouter>
  );
}

function makePointer(type: string, init: { clientX: number; clientY: number; pointerId?: number; button?: number; pointerType?: string }) {
  const ctor = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
  const ev = new ctor(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX,
    clientY: init.clientY,
    button: init.button ?? 0,
  });
  Object.defineProperty(ev, "pointerId", { value: init.pointerId ?? 1 });
  Object.defineProperty(ev, "pointerType", { value: init.pointerType ?? "touch" });
  return ev;
}

/** Assign deterministic screen-space rectangles to the 4 rendered seat panels (2x2 grid). */
function mockPanelRects() {
  const boxes = [
    { left: 0, top: 260, right: 180, bottom: 500, width: 180, height: 240 },
    { left: 0, top: 10, right: 180, bottom: 250, width: 180, height: 240 },
    { left: 190, top: 10, right: 370, bottom: 250, width: 180, height: 240 },
    { left: 190, top: 260, right: 370, bottom: 500, width: 180, height: 240 },
  ];
  const panels = [...document.querySelectorAll<HTMLElement>(".panel[data-seat]")];
  panels.forEach((panel, idx) => {
    const b = boxes[idx % boxes.length]!;
    panel.getBoundingClientRect = () =>
      ({
        ...b,
        x: b.left,
        y: b.top,
        toJSON: () => ({}),
      }) as DOMRect;
  });
  return panels;
}

const panelFor = (seat: number) => document.querySelector<HTMLElement>(`.panel[data-seat="${seat}"]`);
const surfaceFor = (seat: number) => panelFor(seat)?.querySelector<HTMLButtonElement>(".rearrange-surface") ?? null;
const whoFor = (seat: number) => panelFor(seat)?.querySelector<HTMLButtonElement>(".who") ?? null;
const findButton = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.getAttribute("aria-label") === name || b.textContent?.trim() === name,
  );

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("yama.table.view", "table");
  localStorage.setItem("yama.table.layout.4", "sides");
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("rearranging seats directly on the table", () => {
  it("shows the Seats toggle only on host whole-table games with 2+ players", () => {
    const events: TableEvent[] = [];
    act(() => root.render(<Harness onEvent={(e) => events.push(e)} />));
    expect(findButton("Move seats")).toBeTruthy();

    // Switching to "My seat" hides the toggle.
    act(() => findButton("My seat")!.click());
    expect(document.querySelector(".table.table-personal")).toBeTruthy();
    expect(findButton("Move seats")).toBeUndefined();

    // Solo game in whole-table view hides the toggle (fresh mount so view state initializes to "table").
    localStorage.setItem("yama.table.view", "table");
    act(() => root.render(<Harness key="solo" setup={soloSetup} onEvent={(e) => events.push(e)} />));
    expect(document.querySelector(".table.table-personal")).toBeNull();
    expect(findButton("Move seats")).toBeUndefined();

    // Following a shared table in whole-table view hides the toggle.
    localStorage.setItem("yama.table.view", "table");
    act(() =>
      root.render(
        <Harness
          key="following"
          onEvent={(e) => events.push(e)}
          following={{ seat: 1, onChooseSeat: () => {}, status: "Connected" }}
        />,
      ),
    );
    expect(document.querySelector(".table.table-personal")).toBeNull();
    expect(findButton("Move seats")).toBeUndefined();
  });

  it("unlocks rearrange mode, suspends life/sheet/out/commander/lethal controls, and exits cleanly via Done or Escape", () => {
    vi.useFakeTimers();
    const events: TableEvent[] = [];
    const lethalState = apply(initialState(fourPlayerSetup), { type: "life", seat: 0, delta: -40 });
    act(() => root.render(<Harness initial={lethalState} onEvent={(e) => events.push(e)} />));

    // Before unlock: life buttons, Out? prompt, commander damage buttons are present.
    expect(panelFor(0)!.querySelector(".tap.minus")).toBeTruthy();
    expect(panelFor(0)!.querySelector(".out-prompt")).toBeTruthy();
    expect(panelFor(0)!.querySelector(".cmdr-btns")).toBeTruthy();

    // Unlock via top bar toggle.
    act(() => findButton("Move seats")!.click());
    expect(document.querySelector(".table.rearranging")).toBeTruthy();
    expect(panelFor(0)!.querySelector(".tap.minus")).toBeNull();
    expect(panelFor(0)!.querySelector(".tap.plus")).toBeNull();
    expect(panelFor(0)!.querySelector(".out-prompt")).toBeNull();
    expect(panelFor(0)!.querySelector(".cmdr-btns")).toBeNull();
    expect(surfaceFor(0)).toBeTruthy();
    expect(document.querySelector(".hub.hub-done")?.textContent).toBe("Done");

    // LethalSheet auto-popup stays suppressed while rearranging even after its 900ms timer.
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(document.querySelector('[aria-label="Out of the game?"]')).toBeNull();

    // Opening Table menu and pressing Escape closes ONLY the menu, leaving rearrange mode active.
    act(() => findButton("Table menu")!.click());
    expect(document.querySelector('[role="dialog"][aria-label="Table menu"]')).toBeTruthy();
    act(() => {
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[role="dialog"][aria-label="Table menu"]')).toBeNull();
    expect(document.querySelector(".table.rearranging")).toBeTruthy();

    // Pressing Escape with no dialog open exits rearrange mode.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(document.querySelector(".table.rearranging")).toBeNull();
    expect(panelFor(0)!.querySelector(".tap.minus")).toBeTruthy();

    // Re-entering and clicking center hub Done exits cleanly too.
    act(() => findButton("Move seats")!.click());
    expect(document.querySelector(".table.rearranging")).toBeTruthy();
    act(() => document.querySelector<HTMLButtonElement>(".hub.hub-done")!.click());
    expect(document.querySelector(".table.rearranging")).toBeNull();
  });

  it("drags a rotated seat onto another seat in screen space and swaps their places", () => {
    const vibrate = vi.fn();
    Object.defineProperty(navigator, "vibrate", { value: vibrate, configurable: true });
    const events: TableEvent[] = [];
    act(() => root.render(<Harness onEvent={(e) => events.push(e)} />));

    act(() => findButton("Move seats")!.click());
    mockPanelRects();

    // Confirm panels are rotated in "sides" layout (90deg and 270deg).
    expect(panelFor(0)!.querySelector<HTMLElement>(".panel-inner")!.style.transform).toContain("rotate(90deg)");
    expect(panelFor(2)!.querySelector<HTMLElement>(".panel-inner")!.style.transform).toContain("rotate(270deg)");

    const areaBefore0 = panelFor(0)!.style.gridArea;
    const areaBefore2 = panelFor(2)!.style.gridArea;

    const surface0 = surfaceFor(0)!;
    const capture = vi.fn();
    surface0.setPointerCapture = capture;

    // Drag seat 0 (left bottom box) across to seat 2 (right top box: 190..370, 10..250).
    act(() => {
      surface0.dispatchEvent(makePointer("pointerdown", { clientX: 90, clientY: 380, pointerId: 7 }));
    });
    expect(capture).toHaveBeenCalledWith(7);
    expect(document.querySelector(".seat-drag-ghost")).toBeNull();

    act(() => {
      surface0.dispatchEvent(makePointer("pointermove", { clientX: 280, clientY: 120, pointerId: 7 }));
    });
    const ghost = document.querySelector(".seat-drag-ghost");
    expect(ghost).toBeTruthy();
    expect(ghost!.textContent).toContain("Alice");
    expect(ghost!.textContent).toContain("Swap with Cara");
    expect(panelFor(0)!.classList.contains("is-dragging")).toBe(true);
    expect(panelFor(2)!.classList.contains("is-drop-target")).toBe(true);
    expect(surfaceFor(2)!.textContent).toContain("Swap with Cara");

    act(() => {
      surface0.dispatchEvent(makePointer("pointerup", { clientX: 280, clientY: 120, pointerId: 7 }));
    });

    expect(events).toEqual([{ type: "swap_places", a: 0, b: 2 }]);
    expect(vibrate).toHaveBeenCalledWith(12);
    expect(document.querySelector(".seat-drag-ghost")).toBeNull();
    // Panels traded grid areas.
    expect(panelFor(0)!.style.gridArea).toBe(areaBefore2);
    expect(panelFor(2)!.style.gridArea).toBe(areaBefore0);
  });

  it("supports tap-to-swap, deselection, and keyboard activation while unlocked", () => {
    const events: TableEvent[] = [];
    act(() => root.render(<Harness onEvent={(e) => events.push(e)} />));
    act(() => findButton("Move seats")!.click());

    // Tap seat 1 -> selected.
    act(() => surfaceFor(1)!.click());
    expect(surfaceFor(1)!.getAttribute("aria-pressed")).toBe("true");
    expect(surfaceFor(3)!.getAttribute("aria-label")).toBe("Swap Bob with Dan");

    // Tap seat 1 again -> deselects with no swap.
    act(() => surfaceFor(1)!.click());
    expect(surfaceFor(1)!.getAttribute("aria-pressed")).toBe("false");
    expect(events).toEqual([]);

    // Keyboard/click select seat 1 then seat 3 -> swaps and clears selection.
    act(() => {
      surfaceFor(1)!.focus();
      surfaceFor(1)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      surfaceFor(1)!.click();
    });
    act(() => {
      surfaceFor(3)!.focus();
      surfaceFor(3)!.click();
    });
    expect(events).toEqual([{ type: "swap_places", a: 1, b: 3 }]);
    expect(surfaceFor(1)!.getAttribute("aria-pressed")).toBe("false");
    expect(surfaceFor(3)!.getAttribute("aria-pressed")).toBe("false");
  });

  it("long-pressing a player's name chip unlocks and drags in one fluid gesture while quick taps still open PlayerSheet", () => {
    vi.useFakeTimers();
    const vibrate = vi.fn();
    Object.defineProperty(navigator, "vibrate", { value: vibrate, configurable: true });
    const events: TableEvent[] = [];
    act(() => root.render(<Harness onEvent={(e) => events.push(e)} />));
    mockPanelRects();

    // Quick tap on Alice's .who opens PlayerSheet without unlocking rearrange mode.
    const aliceWho = whoFor(0)!;
    act(() => {
      aliceWho.dispatchEvent(makePointer("pointerdown", { clientX: 90, clientY: 460, pointerId: 1 }));
      vi.advanceTimersByTime(100);
      aliceWho.dispatchEvent(makePointer("pointerup", { clientX: 90, clientY: 460, pointerId: 1 }));
      aliceWho.click();
    });
    expect(document.querySelector(".table.rearranging")).toBeNull();
    expect(document.querySelector(".player-sheet")).toBeTruthy();

    // Close PlayerSheet.
    act(() => findButton("Done")!.click());
    expect(document.querySelector(".player-sheet")).toBeNull();

    // Pressing .who and drifting >10px before 450ms cancels long-press.
    act(() => {
      whoFor(0)!.dispatchEvent(makePointer("pointerdown", { clientX: 90, clientY: 460, pointerId: 2 }));
      window.dispatchEvent(makePointer("pointermove", { clientX: 115, clientY: 460, pointerId: 2 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 50);
      window.dispatchEvent(makePointer("pointerup", { clientX: 115, clientY: 460, pointerId: 2 }));
    });
    expect(document.querySelector(".table.rearranging")).toBeNull();

    // Long-pressing .who for 450ms unlocks, vibrates, immediately starts dragging, and drops onto seat 1.
    act(() => {
      whoFor(0)!.dispatchEvent(makePointer("pointerdown", { clientX: 90, clientY: 460, pointerId: 3 }));
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(vibrate).toHaveBeenCalledWith(12);
    expect(document.querySelector(".table.rearranging")).toBeTruthy();
    expect(document.querySelector(".seat-drag-ghost")?.textContent).toContain("Alice");

    act(() => {
      window.dispatchEvent(makePointer("pointermove", { clientX: 90, clientY: 120, pointerId: 3 }));
    });
    expect(panelFor(1)!.classList.contains("is-drop-target")).toBe(true);

    act(() => {
      window.dispatchEvent(makePointer("pointerup", { clientX: 90, clientY: 120, pointerId: 3 }));
      // Trailing synthetic click must not open PlayerSheet or select a seat.
      whoFor(0)!.click();
    });
    expect(events).toEqual([{ type: "swap_places", a: 0, b: 1 }]);
    expect(document.querySelector(".player-sheet")).toBeNull();
    expect(surfaceFor(0)!.getAttribute("aria-pressed")).toBe("false");
  });

  it("offers 'Move seats on the table' inside TableMenu's Swap places section and switches from My seat cleanly", () => {
    const events: TableEvent[] = [];
    localStorage.setItem("yama.table.view", "mine");
    act(() => root.render(<Harness onEvent={(e) => events.push(e)} />));
    expect(document.querySelector(".table.table-personal")).toBeTruthy();

    act(() => findButton("Table menu")!.click());
    const moveBtn = findButton("Move seats on the table");
    expect(moveBtn).toBeTruthy();

    // Existing tap-two-names swap buttons in SwapPlaces still work.
    const swapSection = document.querySelector('section[aria-labelledby="tm-places"]')!;
    const swapBtns = [...swapSection.querySelectorAll<HTMLButtonElement>(".tm-pick-row button")];
    act(() => swapBtns[0]!.click());
    act(() => swapBtns[1]!.click());
    expect(events).toEqual([{ type: "swap_places", a: 0, b: 1 }]);

    // Clicking "Move seats on the table" closes menu, switches to whole table, and unlocks.
    act(() => moveBtn!.click());
    expect(document.querySelector('[role="dialog"][aria-label="Table menu"]')).toBeNull();
    expect(document.querySelector(".table.table-personal")).toBeNull();
    expect(document.querySelector(".table.rearranging")).toBeTruthy();

    // Switching back to "My seat" exits rearrange mode cleanly.
    act(() => findButton("My seat")!.click());
    expect(document.querySelector(".table.rearranging")).toBeNull();
    expect(document.querySelector(".table.table-personal")).toBeTruthy();
  });

  it("stays mutually exclusive with commander damage mode", () => {
    const events: TableEvent[] = [];
    act(() => root.render(<Harness onEvent={(e) => events.push(e)} />));

    // Enter commander damage mode on seat 0.
    act(() => panelFor(0)!.querySelector<HTMLButtonElement>('button[title="Deal commander damage"]')!.click());
    expect(document.querySelector(".table.attacking")).toBeTruthy();

    // Clicking Seats exits commander damage mode and unlocks rearrange mode.
    act(() => findButton("Move seats")!.click());
    expect(document.querySelector(".table.attacking")).toBeNull();
    expect(document.querySelector(".table.rearranging")).toBeTruthy();
  });

  it("cancels drag cleanly on pointercancel or drop outside target panels, and keeps Hold on +/- untouched", () => {
    vi.useFakeTimers();
    const events: TableEvent[] = [];
    act(() => root.render(<Harness onEvent={(e) => events.push(e)} />));

    // Holding .tap.minus still repeats life loss via Hold and never triggers rearrange mode.
    const minus = panelFor(0)!.querySelector<HTMLButtonElement>(".tap.minus")!;
    minus.setPointerCapture = vi.fn();
    act(() => {
      minus.dispatchEvent(makePointer("pointerdown", { clientX: 40, clientY: 380, pointerId: 11 }));
      vi.advanceTimersByTime(500);
      minus.dispatchEvent(makePointer("pointerup", { clientX: 40, clientY: 380, pointerId: 11 }));
    });
    expect(document.querySelector(".table.rearranging")).toBeNull();
    expect(events.some((e) => e.type === "life" && e.seat === 0 && e.delta < 0)).toBe(true);
    events.length = 0;

    // Unlock and start dragging seat 0, then cancel mid-drag -> no swap, no stuck ghost.
    act(() => findButton("Move seats")!.click());
    mockPanelRects();
    const surface0 = surfaceFor(0)!;
    surface0.setPointerCapture = vi.fn();

    act(() => {
      surface0.dispatchEvent(makePointer("pointerdown", { clientX: 90, clientY: 380, pointerId: 12 }));
      surface0.dispatchEvent(makePointer("pointermove", { clientX: 280, clientY: 120, pointerId: 12 }));
    });
    expect(document.querySelector(".seat-drag-ghost")).toBeTruthy();
    act(() => {
      surface0.dispatchEvent(makePointer("pointercancel", { clientX: 280, clientY: 120, pointerId: 12 }));
    });
    expect(document.querySelector(".seat-drag-ghost")).toBeNull();
    expect(events).toEqual([]);

    // Drag seat 0 out to empty space (top bar y=2) and release -> no swap, trailing click ignored.
    act(() => {
      surface0.dispatchEvent(makePointer("pointerdown", { clientX: 90, clientY: 380, pointerId: 13 }));
      surface0.dispatchEvent(makePointer("pointermove", { clientX: 90, clientY: 2, pointerId: 13 }));
      surface0.dispatchEvent(makePointer("pointerup", { clientX: 90, clientY: 2, pointerId: 13 }));
      surface0.click();
    });
    expect(events).toEqual([]);
    expect(surface0.getAttribute("aria-pressed")).toBe("false");
  });

  it("stops an active Hold life repeat when unlocking seats via multitouch long-press", () => {
    vi.useFakeTimers();
    const events: TableEvent[] = [];
    act(() => root.render(<Harness onEvent={(e) => events.push(e)} />));

    const minus = panelFor(1)!.querySelector<HTMLButtonElement>(".tap.minus")!;
    minus.setPointerCapture = vi.fn();
    const who0 = whoFor(0)!;

    // Hold minus on seat 1 while simultaneously long-pressing Alice's name on seat 0.
    act(() => {
      minus.dispatchEvent(makePointer("pointerdown", { clientX: 40, clientY: 120, pointerId: 21 }));
      who0.dispatchEvent(makePointer("pointerdown", { clientX: 90, clientY: 460, pointerId: 22 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 10);
    });
    expect(document.querySelector(".table.rearranging")).toBeTruthy();
    const countAtUnlock = events.filter((e) => e.type === "life").length;

    // Once Hold unmounts, advancing timers must not emit any further life events.
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(events.filter((e) => e.type === "life")).toHaveLength(countAtUnlock);
  });

  it("ignores overlapping second touches on Hold so unlocking seats leaves no orphaned timer", () => {
    vi.useFakeTimers();
    const events: TableEvent[] = [];
    act(() => root.render(<Harness onEvent={(e) => events.push(e)} />));

    const minus = panelFor(1)!.querySelector<HTMLButtonElement>(".tap.minus")!;
    minus.setPointerCapture = vi.fn();

    // Two overlapping pointers press the same minus button before unlocking seats.
    act(() => {
      minus.dispatchEvent(makePointer("pointerdown", { clientX: 40, clientY: 120, pointerId: 51 }));
      vi.advanceTimersByTime(100);
      minus.dispatchEvent(makePointer("pointerdown", { clientX: 45, clientY: 125, pointerId: 52 }));
      // Releasing the ignored second pointer must not step life or clear the first pointer.
      minus.dispatchEvent(makePointer("pointerup", { clientX: 45, clientY: 125, pointerId: 52 }));
      findButton("Move seats")!.click();
    });
    expect(document.querySelector(".table.rearranging")).toBeTruthy();
    expect(events.filter((e) => e.type === "life")).toHaveLength(0);

    // No orphaned timer fires after Hold unmounts.
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(events.filter((e) => e.type === "life")).toHaveLength(0);
  });

  it("stops Hold via window listeners when pointer capture throws and pointer releases outside", () => {
    vi.useFakeTimers();
    const events: TableEvent[] = [];
    act(() => root.render(<Harness onEvent={(e) => events.push(e)} />));

    const minus = panelFor(1)!.querySelector<HTMLButtonElement>(".tap.minus")!;
    minus.setPointerCapture = vi.fn(() => {
      throw new DOMException("Failed", "InvalidStateError");
    });

    // Pointer presses the button when capture throws, then releases outside on window.
    act(() => {
      minus.dispatchEvent(makePointer("pointerdown", { clientX: 40, clientY: 120, pointerId: 61 }));
      vi.advanceTimersByTime(200);
      window.dispatchEvent(makePointer("pointerup", { clientX: 300, clientY: 300, pointerId: 61 }));
      vi.advanceTimersByTime(1500);
    });
    expect(events.filter((e) => e.type === "life")).toHaveLength(0);

    // Subsequent tap works cleanly (button is not wedged) and stops its timer.
    act(() => {
      minus.dispatchEvent(makePointer("pointerdown", { clientX: 40, clientY: 120, pointerId: 62 }));
      minus.dispatchEvent(makePointer("pointerup", { clientX: 40, clientY: 120, pointerId: 62 }));
      vi.advanceTimersByTime(1000);
    });
    expect(events).toEqual([{ type: "life", seat: 1, delta: -1 }]);
  });

  it("cancels a pending name long-press when the automatic lethal dialog opens", () => {
    vi.useFakeTimers();
    const events: TableEvent[] = [];
    const lethalState = apply(initialState(fourPlayerSetup), { type: "life", seat: 2, delta: -40 });
    act(() => root.render(<Harness initial={lethalState} onEvent={(e) => events.push(e)} />));

    // Start long-pressing Alice at 600ms; lethal dialog fires at 900ms (before the 1050ms long-press).
    act(() => {
      vi.advanceTimersByTime(600);
      whoFor(0)!.dispatchEvent(makePointer("pointerdown", { clientX: 90, clientY: 460, pointerId: 31 }));
      vi.advanceTimersByTime(350);
    });
    expect(document.querySelector('[role="dialog"][aria-label="Out of the game?"]')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(300);
    });
    // Lethal dialog remains open and rearrange mode did not activate.
    expect(document.querySelector('[role="dialog"][aria-label="Out of the game?"]')).toBeTruthy();
    expect(document.querySelector(".table.rearranging")).toBeNull();
  });

  it("ignores drops over the center Done hub even when a seat panel extends behind it", () => {
    const events: TableEvent[] = [];
    act(() => root.render(<Harness onEvent={(e) => events.push(e)} />));
    act(() => findButton("Move seats")!.click());
    mockPanelRects();
    const hub = document.querySelector<HTMLElement>(".hub.hub-done")!;
    hub.getBoundingClientRect = () =>
      ({ left: 150, right: 230, top: 230, bottom: 290, width: 80, height: 60, x: 150, y: 230, toJSON: () => ({}) }) as DOMRect;

    const surface0 = surfaceFor(0)!;
    surface0.setPointerCapture = vi.fn();
    act(() => {
      surface0.dispatchEvent(makePointer("pointerdown", { clientX: 90, clientY: 380, pointerId: 41 }));
      // Move to (200, 270): inside seat 3's rect AND inside the Done hub's rect.
      surface0.dispatchEvent(makePointer("pointermove", { clientX: 200, clientY: 270, pointerId: 41 }));
    });
    expect(panelFor(3)!.classList.contains("is-drop-target")).toBe(false);
    act(() => {
      surface0.dispatchEvent(makePointer("pointerup", { clientX: 200, clientY: 270, pointerId: 41 }));
    });
    expect(events).toEqual([]);
  });

  it("cancels an active seat drag on window blur so returning and clicking another seat does not swap", () => {
    const events: TableEvent[] = [];
    act(() => root.render(<Harness onEvent={(e) => events.push(e)} />));
    act(() => findButton("Move seats")!.click());
    mockPanelRects();

    const surface0 = surfaceFor(0)!;
    const surface2 = surfaceFor(2)!;
    // Simulate capture unavailable, start dragging seat 0, then lose window focus.
    surface0.setPointerCapture = undefined as unknown as typeof surface0.setPointerCapture;
    act(() => {
      surface0.dispatchEvent(makePointer("pointerdown", { clientX: 90, clientY: 380, pointerId: 71 }));
      window.dispatchEvent(makePointer("pointermove", { clientX: 260, clientY: 120, pointerId: 71 }));
    });
    expect(document.querySelector(".seat-drag-ghost")).toBeTruthy();

    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(document.querySelector(".seat-drag-ghost")).toBeNull();

    // Returning and clicking seat 2 (same or different pointerId) selects seat 2 instead of swapping 0 and 2.
    act(() => {
      surface2.dispatchEvent(makePointer("pointerdown", { clientX: 280, clientY: 120, pointerId: 71 }));
      surface2.dispatchEvent(makePointer("pointerup", { clientX: 280, clientY: 120, pointerId: 71 }));
      surface2.click();
    });
    expect(events).toEqual([]);
    expect(panelFor(2)!.classList.contains("is-selected")).toBe(true);
  });

  it("cancels a pending name long-press when the window loses focus", () => {
    vi.useFakeTimers();
    act(() => root.render(<Harness onEvent={() => {}} />));
    act(() => {
      whoFor(0)!.dispatchEvent(makePointer("pointerdown", { clientX: 90, clientY: 460, pointerId: 72 }));
      vi.advanceTimersByTime(200);
      window.dispatchEvent(new Event("blur"));
      vi.advanceTimersByTime(500);
    });
    expect(document.querySelector(".table.rearranging")).toBeNull();
  });
});
