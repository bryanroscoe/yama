import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { MpcImage } from "@yama/core/plan";
import { loadMpcDfcMode, MpcPrint, mpcThumb, type MpcImages } from "./MpcPrint";

const lines = vi.hoisted(() => ({ value: [] as { card: string; back: string | null }[] }));
vi.mock("@yama/core/plan", async (orig) => ({ ...(await orig<typeof import("@yama/core/plan")>()), printPlan: () => ({ next: { lines: lines.value } }), inForceBundle: (b: unknown) => b }));
vi.mock("./PlanLayout", () => ({ usePlanOutlet: () => ({ view: { b: {}, answers: {}, today: "2026-11-05" } }), PlansHead: ({ title }: { title: string }) => <h1>{title}</h1> }));

const ID = (n: string) => `1${n.padEnd(32, "x")}`;
const img = (id: string, source = "MrTeferi"): MpcImage => ({ id, name: `${id}.png`, source, dpi: 1200, size: null, ext: "png" });

function page(answer: MpcImages | null) {
  const qc = new QueryClient();
  const names = [...new Set(lines.value.flatMap((l) => (l.back ? [l.card, l.back] : [l.card])))].sort();
  if (answer) qc.setQueryData(["mpc-images", names], answer);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/decks/plans/get/mpc"]}>
        <MpcPrint />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Print with MakePlayingCards", () => {
  it("says so when nothing is waiting to print", () => {
    lines.value = [];
    expect(page(null)).toContain("No prints waiting.");
  });

  it("shows each card's best image with its source, double-faced backs, card backs and the order file", () => {
    lines.value = [
      { card: "Sol Ring", back: null },
      { card: "Sol Ring", back: null },
      { card: "Delver of Secrets", back: "Insectile Aberration" },
    ];
    const html = page({
      cards: { "Sol Ring": [img(ID("sol")), img(ID("sol2"), "JohnPrime")], "Delver of Secrets": [img(ID("delver"))], "Insectile Aberration": [img(ID("insect"))] },
      cardbacks: [img(ID("back"))],
      source: "MPC Autofill (mpcfill.com)",
      fetched_at: "2026-11-05T19:00:00Z",
    });
    expect(html).toContain(`src="${mpcThumb(ID("sol"))}"`);
    // Sol Ring twice, and the one Delver twice.
    expect(html.split("Front, 2 copies. MrTeferi, 1200 dpi")).toHaveLength(3);
    expect(html).toContain("Other images (1)");
    expect(html).toContain("Back face, 2 copies. MrTeferi, 1200 dpi");
    expect(html).toContain('<option value="pair" selected="">Two-sided for deck and deck box (2 cards)</option>');
    expect(html).toContain("Front in deck + two-sided in clear sleeve (2 cards)");
    expect(html).toContain("Two-sided only (1 card)");
    expect(html).toContain("3 cards (4 printed — 1 double-faced twice, for the deck and the deck box) in a 18-card project.");
    expect(html).toMatch(/<button type="button" class="outline">Download order.xml<\/button>/);
    expect(html).toContain("Load unpacked");
    expect(html).toContain("Yama stores none of them.");
  });

  it("holds the order back while a card has no image", () => {
    lines.value = [{ card: "Sol Ring", back: null }, { card: "Obscure Card", back: null }];
    const html = page({ cards: { "Sol Ring": [img(ID("sol"))], "Obscure Card": [] }, cardbacks: [img(ID("back"))], source: "MPC Autofill (mpcfill.com)", fetched_at: "2026-11-05T19:00:00Z" });
    expect(html).toContain("MPC Autofill has no image for Obscure Card.");
    expect(html).toContain("No image chosen for Obscure Card.");
    expect(html).toMatch(/<button type="button" class="outline" disabled="">Download order.xml<\/button>/);
  });

  it("honors a saved two-sided-only preference from localStorage", () => {
    const store = new Map<string, string>([["yama.mpc", JSON.stringify({ dfc: "behind" })]]);
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
    try {
      lines.value = [
        { card: "Sol Ring", back: null },
        { card: "Delver of Secrets", back: "Insectile Aberration" },
      ];
      const html = page({
        cards: { "Sol Ring": [img(ID("sol"))], "Delver of Secrets": [img(ID("delver"))], "Insectile Aberration": [img(ID("insect"))] },
        cardbacks: [img(ID("back"))],
        source: "MPC Autofill (mpcfill.com)",
        fetched_at: "2026-11-05T19:00:00Z",
      });
      expect(html).toContain("2 cards (1 two-sided) in a 18-card project.");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reads an older saved choice: its \"both\" was only the default then", () => {
    const store = new Map<string, string>([["yama.mpc", JSON.stringify({ dfc: "both", foil: true })]]);
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
    try {
      expect(loadMpcDfcMode()).toBe("pair");
      store.set("yama.mpc", JSON.stringify({ dfcMode: "both" }));
      expect(loadMpcDfcMode()).toBe("both");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows expanded front and back copy counts for repeated double-faced cards in both mode", () => {
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify({ dfcMode: "both" }), setItem: () => {} });
    lines.value = [
      { card: "Delver of Secrets", back: "Insectile Aberration" },
      { card: "Delver of Secrets", back: "Insectile Aberration" },
    ];
    const html = page({
      cards: { "Delver of Secrets": [img(ID("delver"))], "Insectile Aberration": [img(ID("insect"))] },
      cardbacks: [img(ID("back"))],
      source: "MPC Autofill (mpcfill.com)",
      fetched_at: "2026-11-05T19:00:00Z",
    });
    vi.unstubAllGlobals();
    expect(html).toContain("Front, 4 copies (2 deck + 2 two-sided). MrTeferi, 1200 dpi");
    expect(html).toContain("Back face, 2 copies. MrTeferi, 1200 dpi");
    expect(html).toContain("2 cards (4 printed — 2 double-faced as front in deck + two-sided in clear sleeve) in a 18-card project.");
  });
});
