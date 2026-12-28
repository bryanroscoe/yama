// @vitest-environment jsdom
// What a box scan says over the camera about the card just counted. The scanner itself is faked:
// only what it is told to show.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CollectionItem, Container } from "../api";
import type { ScanCandidate, ScannerViewProps } from "../scanner";

const got = vi.hoisted(() => ({ props: null as ScannerViewProps | null, pending: null as ScanCandidate | null, another: false, draw: () => undefined as void }));
vi.mock("../scanner", async (original) => {
  const { useReducer } = await import("react");
  return {
    ...(await original<typeof import("../scanner")>()),
    createServerCatalog: async () => ({}),
    ScannerView: (props: ScannerViewProps) => {
      const [, draw] = useReducer((n: number) => n + 1, 0);
      got.props = props;
      got.draw = draw;
      return <div className="over">{typeof props.overlay === "function" ? props.overlay(got.pending, { another: got.another }) : props.overlay}</div>;
    },
  };
});

await import("../scanner");
const { BoxCheckPage } = await import("./BoxCheckPage");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const boxes = [{ id: "red", kind: "box", name: "Bulk Red" }, { id: "blue", kind: "box", name: "Bulk Blue" }].map((b) => ({ ...b, copies: 1, parent_id: null, sections: 0, path: [b.name] })) as Container[];
const row = (name: string, container_id: string) =>
  ({ id: name, name, qty: 1, container_id, container_kind: "box", proxy: false, scryfall_id: `s-${name}`, set_code: "tst", collector_number: "1", finish: "nonfoil", lang: "en" }) as CollectionItem;
const card = (name: string) => ({ name, set: "tst", number: "1", scryfall_id: `s-${name}`, confidence: 1, method: "art" }) as ScanCandidate;

let root: Root;
let host: HTMLDivElement;
const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));
beforeEach(async () => {
  Object.assign(got, { props: null, pending: null, another: false });
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  client.setQueryData(["containers"], boxes);
  client.setQueryData(["collection", "box-check"], [row("Shock", "red"), row("Opt", "blue"), row("Ponder", "blue"), row("Negate", "red"), { ...row("Negate", "blue"), id: "negate-2" }]);
  act(() => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/collection/check/red"]}>
        <Routes><Route path="/collection/check/:id" element={<BoxCheckPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Scan with the camera")!.click());
  for (let i = 0; i < 100 && !got.props; i += 1) await wait(20);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const over = () => document.querySelector(".over")!.textContent;
const count = (name: string, copies = 1) => act(async () => void (await got.props!.onAccept!(card(name), copies, true)));
const reading = (another: boolean, pending: ScanCandidate | null = null) => act(() => { Object.assign(got, { another, pending }); got.draw(); });

it("keeps saying where a card is filed until the next card's answer", async () => {
  await count("Opt");
  expect(over()).toContain("Yama has it in Bulk Blue");
  // There's nothing below to press over the camera; the page says what to do.
  expect(over()).not.toContain("below");
  await reading(true);
  await wait(2600);
  expect(over()).toContain("Yama has it in Bulk Blue");
  // The next card's answer is on its sheet, so the last card's comes down, and stays down once it's counted.
  await reading(false, card("Shock"));
  expect(over()).toBe("");
  await count("Shock");
  await reading(false);
  expect(over()).toContain("Shock");
  expect(over()).not.toContain("Bulk Blue");
});

it("doesn't go back to an earlier card when the next is skipped or undone", async () => {
  await count("Opt");
  await reading(false, card("Shock"));
  await reading(false);
  expect(over()).toBe("");
  await count("Ponder");
  expect(over()).toContain("Bulk Blue");
  const shock = card("Shock");
  await act(async () => void (await got.props!.onAccept!(shock, 1, true)));
  await act(async () => void (await got.props!.onUndo!(shock)));
  expect(over()).toBe("");
});

it("clears a card that's where it belongs once the scanner reads another", async () => {
  await count("Shock");
  expect(over()).toContain("Yama has it here.");
  await reading(true);
  expect(over()).toBe("");
  await reading(false);
  expect(over()).toBe("");
});

it("says where the copy counted last goes when several are counted at once", async () => {
  // One of the two is filed here and the other in Bulk Blue; both are counted in the same moment.
  const at = Date.now() + 1000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(at);
  await count("Negate", 2);
  clock.mockRestore();
  expect(over()).toContain("Yama has it in Bulk Blue");
  act(() => got.props!.onClose!());
  expect(host.querySelector(".deck-check-verdict")!.textContent).toContain("Yama has it in Bulk Blue");
});
