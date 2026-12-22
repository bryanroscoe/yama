// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type DeckView } from "../api";
import { ArchidektLink, archidektCards } from "./ArchidektLink";

vi.mock("../api", async (original) => ({ ...(await original<typeof import("../api")>()), api: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = (name: string, board: string, qty = 1, printing: object | null = null) => ({ oracle_id: name, name, qty, board, printing }) as unknown as DeckView["cards"][number];
const deck = {
  id: "d1",
  name: "Elves",
  cards: [entry("Lathril, Blade of the Elves", "commander", 1, { set_code: "khc", collector_number: "2", finish: "foil", from: "owned" }), entry("Forest", "main", 30), entry("Gone", "main", 0)],
} as unknown as DeckView;

let host: HTMLElement;
let root: Root;
const flush = async () => {
  for (let i = 0; i < 5; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
};
const render = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <ArchidektLink deck={deck} onClose={() => {}} />
      </QueryClientProvider>,
    ),
  );
};

beforeEach(() => {
  vi.mocked(api).mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("Archidekt link", () => {
  it("sends each line with the printing the export names", () => {
    expect(archidektCards(deck)).toEqual([
      { name: "Lathril, Blade of the Elves", qty: 1, board: "commander", set_code: "khc", collector_number: "2", finish: "foil" },
      { name: "Forest", qty: 30, board: "main", set_code: null, collector_number: null, finish: null },
    ]);
  });

  it("signed in to Archidekt, sends at once and offers the link to copy", async () => {
    vi.mocked(api).mockImplementation(async (path: string) => {
      if (path === "/api/archidekt") return { available: true, username: "bryan" };
      if (path === "/api/decks/d1/archidekt") return { url: "https://archidekt.com/decks/5001", result: "created", missing: ["Gone Card"] };
      throw new Error(`unexpected ${path}`);
    });
    render();
    await flush();
    const send = vi.mocked(api).mock.calls.find(([p]) => p === "/api/decks/d1/archidekt")!;
    expect(send[1]).toMatchObject({ method: "POST", json: { force: false } });
    expect(document.body.textContent).toContain("Made a deck on Archidekt.");
    expect(document.activeElement?.textContent).toBe("Copy link");
    expect(document.querySelector<HTMLInputElement>("input[readonly]")!.value).toBe("https://archidekt.com/decks/5001");
    expect(document.body.textContent).toContain("Archidekt has no card for Gone Card");
    expect(document.body.textContent).toContain("Signed in to Archidekt as bryan.");
  });

  it("not signed in, asks for the Archidekt sign-in and sends nothing", async () => {
    vi.mocked(api).mockResolvedValue({ available: true, username: null });
    render();
    await flush();
    expect(document.querySelector('input[name="archidekt-login"]')).not.toBeNull();
    expect(document.querySelector('input[name="archidekt-password"]')).not.toBeNull();
    expect(vi.mocked(api).mock.calls.map(([p]) => p)).toEqual(["/api/archidekt"]);
  });

  it("says why it asks again when the Archidekt sign-in has expired", async () => {
    let username: string | null = "bryan";
    vi.mocked(api).mockImplementation(async (path: string) => {
      if (path === "/api/archidekt") return { available: true, username };
      username = null;
      throw new Error("Sign in to Archidekt again: Yama's sign-in there has expired.");
    });
    render();
    await flush();
    expect(document.querySelector('input[name="archidekt-login"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Yama's sign-in there has expired.");
  });

  it("shows a failed disconnect", async () => {
    vi.mocked(api).mockImplementation(async (path: string) => {
      if (path === "/api/archidekt") return { available: true, username: "bryan" };
      if (path === "/api/archidekt/account") throw new Error("The server is busy.");
      return { url: "https://archidekt.com/decks/5001", result: "unchanged", missing: [] };
    });
    render();
    await flush();
    const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "Disconnect")!;
    act(() => button.click());
    await flush();
    expect(document.body.textContent).toContain("The server is busy.");
  });
});
