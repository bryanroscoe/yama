import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, type Container } from "../api";
import { batchesKey, type Batch, type BatchPreview } from "./api";
import { BatchDialog } from "./BatchDialog";

const state = vi.hoisted(() => ({ options: null as null | { mutationFn: () => Promise<unknown> } }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useMutation: (options: NonNullable<typeof state.options>) => {
    state.options = options;
    return { mutate: vi.fn(), isPending: false, error: null, data: undefined };
  },
}));
vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  api: vi.fn().mockResolvedValue({ batch: {}, replayed: false }),
}));
beforeEach(() => vi.clearAllMocks());

const preview: BatchPreview = {
  copies: 3,
  lines: [
    { name: "Sol Ring", scryfall_id: "p1", set: "c21", number: "263", qty: 2, exact: false },
    { name: "Delver of Secrets", scryfall_id: "p2", set: "isd", number: "51", qty: 1, exact: true },
  ],
  skipped: [{ name: "My Own Card", qty: 1 }],
  version: 3,
  status: "done",
  sets: 1,
};
const earlier: Batch = { id: "pb-1", project_version: 2, sets: 1, container_id: "box-1", container_name: "Proxies", copies: 3, lines: [], skipped: [], created_at: "2026-12-15T10:00:00Z" };

function render(batches: Batch[], saved = true, fresh = true) {
  // Fresh answers: a cached one being checked again keeps the button off (its own test below).
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: fresh ? Infinity : 0 } } });
  client.setQueryData(batchesKey("proj-1", 1, 3), { batches, preview });
  client.setQueryData(["containers"], [{ id: "box-1", name: "Proxies", kind: "box", copies: 3 } as Container]);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <BatchDialog projectId="proj-1" version={3} saved={saved} onClose={() => undefined} />
    </QueryClientProvider>,
  );
  client.clear();
  return html;
}

describe("adding a finished batch to the collection", () => {
  it("shows what it adds, under which printing, and what it can't", () => {
    const html = render([]);
    expect(html).toContain("3 proxies:");
    expect(html).toContain("2 Sol Ring");
    expect(html).toContain("C21 #263, reference printing");
    expect(html).toContain("ISD #51</span>");
    expect(html).toContain("Not added, no card to file them under: 1 My Own Card.");
    expect(html).toMatch(/<button[^>]*>Add 3 proxies<\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Add 3 proxies/);
  });

  it("asks before another batch, and waits for changes to save", () => {
    const again = render([earlier]);
    expect(again).toContain("Already added: 1 set on");
    expect(again).toContain("This is another finished batch");
    expect(again).toMatch(/<button[^>]*disabled=""[^>]*>Add 3 proxies/);
    expect(render([], false)).toMatch(/<button[^>]*disabled=""[^>]*>Add 3 proxies/);
  });

  it("waits while a cached answer is checked again, so a batch recorded meanwhile shows first", () => {
    expect(render([], true, false)).toMatch(/<button[^>]*disabled=""[^>]*>Add 3 proxies/);
  });

  it("sends one batch id however often it is sent, with the version previewed and the batches seen", async () => {
    render([earlier]);
    await state.options!.mutationFn();
    await state.options!.mutationFn();
    const sent = vi.mocked(api).mock.calls.map(([, init]) => (init as { json: { batch_id: string; version: number; sets: number; seen: number } }).json);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.batch_id).toBe(sent[1]!.batch_id);
    expect([sent[0]!.version, sent[0]!.sets, sent[0]!.seen]).toEqual([3, 1, 1]);
  });
});
