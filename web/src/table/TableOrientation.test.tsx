// @vitest-environment jsdom
import { initialState, replay, type LoggedEvent, type TableSetup } from "@yama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TableScreen } from "./TablePlay";
import { setLayout } from "./layouts";
import { Dialog } from "../components/Dialog";
import { PickerSheet } from "../components/GamePicker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../components/useCardArt", () => ({ useCardArt: () => new Map() }));
vi.mock("./wakeLock", () => ({ useScreenAwake: () => {} }));
vi.mock("./share", () => ({
  announceNext: vi.fn(),
  JoinSheet: () => null,
  ShareCard: () => null,
  startHosting: vi.fn(),
  useHosting: () => ({ gameId: null, connected: false }),
  joinUrl: () => "https://yama.ing/table/join/g1",
}));
vi.mock("../install", () => ({
  useFullscreen: () => ({ supported: false, on: false, toggle: vi.fn() }),
  useInstall: () => ({ canPrompt: false, fromShareMenu: false, install: vi.fn() }),
}));

const setup: TableSetup = {
  id: "orient-game",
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

let host: HTMLElement;
let root: Root;

function renderTable(log: LoggedEvent[] = []) {
  const state = log.length ? replay(setup, log) : initialState(setup);
  act(() => {
    root.render(
      <MemoryRouter>
        <TableScreen game={{ setup, log }} state={state} />
      </MemoryRouter>,
    );
  });
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const whoButton = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button.who")].find((b) => b.querySelector(".name-text")?.textContent === name)!;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  localStorage.setItem("yama.table.view", "table");
  // "ends" for 4 players gives one seat per orientation: 0°, 90°, 180°, 270°.
  setLayout(4, "ends");
  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.style.overflow = "";
  vi.useRealTimers();
});

describe("table player popup orientation", () => {
  it("opens each player's sheet in the orientation of their card", () => {
    renderTable();

    act(() => whoButton("Alice").click());
    expect(dialog()?.getAttribute("aria-label")).toBe("Player");
    expect(dialog()?.hasAttribute("data-rotate")).toBe(false);
    act(() => document.querySelector<HTMLElement>(".scrim")!.click());

    act(() => whoButton("Bob").click());
    expect(dialog()?.getAttribute("data-rotate")).toBe("90");
    expect(dialog()?.classList.contains("sheet-sideways")).toBe(true);
    act(() => document.querySelector<HTMLElement>(".scrim")!.click());

    act(() => whoButton("Cara").click());
    expect(dialog()?.getAttribute("data-rotate")).toBe("180");
    expect(dialog()?.classList.contains("sheet-sideways")).toBe(false);
    act(() => document.querySelector<HTMLElement>(".scrim")!.click());

    act(() => whoButton("Dan").click());
    expect(dialog()?.getAttribute("data-rotate")).toBe("270");
    expect(dialog()?.classList.contains("sheet-sideways")).toBe(true);
  });

  it("turns the lethal loss prompt and manual Knock out dialog to match the losing player's card", () => {
    const log: LoggedEvent[] = [{ seq: 1, at: "2026-12-14T18:05:00Z", event: { type: "life", seat: 2, delta: -40 } }];
    renderTable(log);

    // Clicking the on-panel "Out?" button opens KnockOut in Cara's orientation (180°).
    const outBtn = document.querySelector<HTMLButtonElement>("button.out-prompt")!;
    act(() => outBtn.click());
    expect(dialog()?.getAttribute("aria-label")).toBe("Knock out");
    expect(dialog()?.getAttribute("data-rotate")).toBe("180");
    act(() => document.querySelector<HTMLElement>(".scrim")!.click());

    // After the tap-settle delay, the automatic LethalSheet opens in Cara's orientation (180°).
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(dialog()?.getAttribute("aria-label")).toBe("Out of the game?");
    expect(dialog()?.getAttribute("data-rotate")).toBe("180");
    expect(dialog()?.classList.contains("sheet-oriented")).toBe(true);
  });

  it("follows the player's new card orientation after swapping seats", () => {
    const log: LoggedEvent[] = [
      { seq: 1, at: "2026-12-14T18:01:00Z", event: { type: "swap_places", a: 0, b: 3 } },
      { seq: 2, at: "2026-12-14T18:05:00Z", event: { type: "life", seat: 0, delta: -40 } },
    ];
    renderTable(log);

    // Seat 0 (Alice) moved into seat 3's spot (270°).
    act(() => whoButton("Alice").click());
    expect(dialog()?.getAttribute("data-rotate")).toBe("270");
    act(() => document.querySelector<HTMLElement>(".scrim")!.click());

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(dialog()?.getAttribute("aria-label")).toBe("Out of the game?");
    expect(dialog()?.getAttribute("data-rotate")).toBe("270");
    expect(dialog()?.classList.contains("sheet-sideways")).toBe(true);
  });

  it("keeps popups upright in personal ('My seat') view and for whole-table menus", () => {
    localStorage.setItem("yama.table.view", "mine");
    localStorage.setItem(`yama.guest.${setup.id}`, "2");
    const log: LoggedEvent[] = [{ seq: 1, at: "2026-12-14T18:05:00Z", event: { type: "life", seat: 2, delta: -40 } }];
    renderTable(log);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(dialog()?.getAttribute("aria-label")).toBe("Out of the game?");
    expect(dialog()?.hasAttribute("data-rotate")).toBe(false);
    act(() => document.querySelector<HTMLElement>(".scrim")!.click());

    // Switch back to the rotated whole-table view and confirm the Table menu stays upright.
    const wholeTableBtn = [...document.querySelectorAll<HTMLButtonElement>(".table-view-switch button")].find((b) => b.textContent === "Whole table")!;
    act(() => wholeTableBtn.click());
    expect(document.querySelector(".table-personal")).toBeNull();
    expect(whoButton("Cara")).toBeDefined();

    const menuBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Table menu"]')!;
    act(() => menuBtn.click());
    expect(dialog()?.getAttribute("aria-label")).toBe("Table menu");
    expect(dialog()?.hasAttribute("data-rotate")).toBe(false);
  });

  it("propagates the enclosing rotated dialog's orientation to portaled touch pickers", () => {
    act(() => {
      root.render(
        <Dialog label="Player" rotate={270} onClose={() => {}}>
          <PickerSheet
            label="Pick a deck"
            query=""
            onQuery={() => {}}
            options={[{ key: "1", value: "1", label: "Atraxa" }]}
            onPick={() => {}}
            onClose={() => {}}
          />
        </Dialog>,
      );
    });
    const picker = document.querySelector<HTMLElement>(".picker")!;
    expect(picker.getAttribute("data-rotate")).toBe("270");
    expect(picker.classList.contains("picker-oriented")).toBe(true);
    expect(picker.classList.contains("picker-sideways")).toBe(true);
  });
});
