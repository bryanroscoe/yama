// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { replay, type DeckPower, type TableSetup } from "@yama/core";
import type { DeckSummary } from "../api";
import { Panel, PlayerSheet } from "./TablePlay";
import { reconcileRestoredSeat, seatDeckPower, seatDeckTitle, toDeckPower } from "./deckPower";
import { emptySeat } from "./seats";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const samplePower: DeckPower = {
  power: 6.3,
  margin: 0.7,
  powerBracket: 3,
  playsLike: [3, 3],
  label: "Upgraded",
};

const sampleDeck = (overrides: Partial<DeckSummary> = {}): DeckSummary => ({
  id: "d-rohan",
  name: "Riders of Rohan",
  format: "commander",
  bracket: 3,
  estimate: null,
  power: { power: 7.4, margin: 0.6, power_bracket: 3, plays_like: [3, 4], label: "High-power casual" },
  color_identity: "WUR",
  commanders: ["Éowyn, Shieldmaiden"],
  commander_image: null,
  commander_artist: null,
  card_count: 100,
  updated_at: "2026-12-14T00:00:00Z",
  current_version_id: "v-rohan-2",
  parent_id: null,
  configuration: null,
  visibility: "private",
  share_token: null,
  folder: null,
  container_id: null,
  container_name: null,
  ...overrides,
} as DeckSummary);

describe("deck power helpers", () => {
  it("converts snake_case API power summaries and rejects malformed values", () => {
    expect(
      toDeckPower({ power: 6.3, margin: 0.7, power_bracket: 3, plays_like: [2, 3], label: "Focused casual" }),
    ).toEqual({
      power: 6.3,
      margin: 0.7,
      powerBracket: 3,
      playsLike: [2, 3],
      label: "Focused casual",
    });
    expect(toDeckPower(null)).toBeUndefined();
    expect(toDeckPower({ power: Number.NaN, margin: 0.7, power_bracket: 3, plays_like: [3, 3], label: "Bad" })).toBeUndefined();
  });

  it("prefers the live deck summary for your own deck, falls back offline, and drops deleted decks", () => {
    const decks = [sampleDeck()];
    // Restored lastSetup carried an older reading (6.3); once /api/decks loads, the current version's 7.4 wins.
    expect(seatDeckPower({ deckId: "d-rohan", deckPower: samplePower }, decks)?.power).toBe(7.4);
    // Offline (/api/decks hasn't loaded): keeps the saved reading.
    expect(seatDeckPower({ deckId: "d-rohan", deckPower: samplePower }, undefined)?.power).toBe(6.3);
    // Deck deleted since lastSetup was stored: drops stale power instead of guessing.
    expect(seatDeckPower({ deckId: "d-gone", deckPower: samplePower }, decks)).toBeUndefined();
    // Friend's public deck or stock precon (no own deckId): preserves its reading.
    expect(seatDeckPower({ deckId: undefined, deckPower: samplePower }, decks)?.power).toBe(6.3);
    // Commander-only / custom typed deck: shows nothing.
    expect(seatDeckPower({ deckId: undefined, deckPower: undefined }, decks)).toBeUndefined();
  });

  it("shows the deck name in PlayerSheet only when it adds information beyond the commander line", () => {
    expect(seatDeckTitle({ deckLabel: "Riders of Rohan (stock)", commanderName: "Éowyn, Shieldmaiden" })).toBe("Riders of Rohan (stock)");
    expect(seatDeckTitle({ deckLabel: "Éowyn, Shieldmaiden", commanderName: "Éowyn, Shieldmaiden" })).toBeUndefined();
    expect(
      seatDeckTitle({
        deckLabel: "Tymna the Weaver and Kraum, Ludevic's Opus",
        commanderName: "Tymna the Weaver",
        partnerName: "Kraum, Ludevic's Opus",
      }),
    ).toBeUndefined();
    expect(seatDeckTitle({ deckLabel: undefined, commanderName: "Atraxa, Praetors' Voice" })).toBeUndefined();
  });

  it("reconciles commanders, colors, version and power together when a restored deck changed since last game", async () => {
    const oldSeat = {
      ...emptySeat(),
      name: "Bryan",
      userId: "u-me",
      deckId: "d-rohan",
      deckVersionId: "v-rohan-1",
      commanderName: "Éowyn, Shieldmaiden",
      colorIdentity: "WUR",
      art: "old.jpg",
      deckPower: samplePower,
    };
    const updatedDeck = sampleDeck({
      current_version_id: "v-rohan-2",
      commanders: ["Aragorn, King of Gondor"],
      color_identity: "WUR",
      commander_image: "aragorn.jpg",
      commander_artist: "Artist",
    });

    // Commander changed in v2: reconciles commander, art, version and power together.
    const reconciled = await reconcileRestoredSeat(oldSeat, [updatedDeck], "u-me", async () => ({
      commanderName: "Aragorn, King of Gondor",
      colorIdentity: "WUR",
      art: "aragorn.jpg",
      artist: "Artist",
      partnerName: undefined,
    }));
    expect(reconciled).toMatchObject({
      deckVersionId: "v-rohan-2",
      commanderName: "Aragorn, King of Gondor",
      art: "aragorn.jpg",
      preconId: undefined,
    });
    expect(reconciled.deckPower?.power).toBe(7.4);

    // Same commander in v2 (e.g. swapped non-commander cards): advances version & power without refetching commander.
    let called = false;
    const sameCmdr = await reconcileRestoredSeat(oldSeat, [sampleDeck()], "u-me", async () => {
      called = true;
      return null;
    });
    expect(called).toBe(false);
    expect(sameCmdr.deckVersionId).toBe("v-rohan-2");
    expect(sameCmdr.commanderName).toBe("Éowyn, Shieldmaiden");
    expect(sameCmdr.deckPower?.power).toBe(7.4);

    // Deleted/archived deck drops deckId, deckVersionId and deckPower cleanly.
    const deleted = await reconcileRestoredSeat(oldSeat, [], "u-me", async () => null);
    expect(deleted.deckId).toBeUndefined();
    expect(deleted.deckVersionId).toBeUndefined();
    expect(deleted.deckPower).toBeUndefined();

    // Offline (/api/decks not loaded): keeps stored seat and power.
    const offline = await reconcileRestoredSeat(oldSeat, undefined, "u-me", async () => null);
    expect(offline.deckVersionId).toBe("v-rohan-1");
    expect(offline.deckPower?.power).toBe(6.3);
  });
});

describe("score screen deck power", () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const render = (node: React.ReactNode) => {
    act(() => root.render(node));
    return host.innerHTML;
  };

  const setup = (format: TableSetup["format"], deckPower?: DeckPower): TableSetup => ({
    id: "g-power",
    startedAt: "2026-12-14T18:00:00Z",
    format,
    startingLife: format === "commander" ? 40 : 20,
    players: [
      {
        seat: 0,
        name: "Bryan",
        colorIdentity: "WUR",
        commanderName: format === "commander" ? "Éowyn, Shieldmaiden" : undefined,
        deckLabel: "Riders of Rohan (stock)",
        deckVersionId: deckPower ? "v-rohan-stock" : undefined,
        deckPower,
      },
      {
        seat: 1,
        name: "Sam",
        colorIdentity: "WUBG",
        commanderName: format === "commander" ? "Atraxa, Praetors' Voice" : undefined,
      },
    ],
  });

  it("shows compact power on the score screen panel and full details in PlayerSheet", () => {
    const state = replay(setup("commander", samplePower), []);
    const panelHtml = render(
      <Panel
        p={state.players[0]!}
        rot={0}
        area="a"
        active={false}
        state={state}
        pending={null}
        fill="W"
        onOpen={() => {}}
        onKnockOut={() => {}}
      />,
    );
    expect(panelHtml).toContain("who-power");
    expect(panelHtml).toContain("Power 6.3");
    expect(panelHtml).toContain("Éowyn, Shieldmaiden");
    expect(panelHtml).not.toContain("·");

    const sheetHtml = render(<PlayerSheet state={state} seat={0} onClose={() => {}} />);
    expect(sheetHtml).toContain("ps-power");
    expect(sheetHtml).toContain("Deck power");
    expect(sheetHtml).toContain("6.3");
    expect(sheetHtml).toContain("±0.7");
    expect(sheetHtml).toContain("Riders of Rohan (stock)");
    expect(sheetHtml).toContain("Plays like Bracket 3, upgraded");
    expect(sheetHtml).not.toContain("·");
  });

  it("shows nothing on commander-only seats or non-Commander games", () => {
    const cmdrOnly = replay(setup("commander", undefined), []);
    const panelHtml = render(
      <Panel
        p={cmdrOnly.players[1]!}
        rot={0}
        area="b"
        active={false}
        state={cmdrOnly}
        pending={null}
        fill="U"
        onOpen={() => {}}
        onKnockOut={() => {}}
      />,
    );
    expect(panelHtml).not.toContain("who-power");
    expect(panelHtml).not.toContain("Power ");

    const sheetHtml = render(<PlayerSheet state={cmdrOnly} seat={1} onClose={() => {}} />);
    expect(sheetHtml).not.toContain("ps-power");
    expect(sheetHtml).not.toContain("Deck power");

    const limited = replay(setup("limited", samplePower), []);
    const limitedPanel = render(
      <Panel
        p={limited.players[0]!}
        rot={0}
        area="a"
        active={false}
        state={limited}
        pending={null}
        fill="W"
        onOpen={() => {}}
        onKnockOut={() => {}}
      />,
    );
    expect(limitedPanel).not.toContain("who-power");
    const limitedSheet = render(<PlayerSheet state={limited} seat={0} onClose={() => {}} />);
    expect(limitedSheet).not.toContain("ps-power");
  });
});
