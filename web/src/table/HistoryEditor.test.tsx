// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { api } from "../api";
import { HistoryEditor } from "./HistoryEditor";

vi.mock("../api", async (original) => ({ ...await original<typeof import("../api")>(), api: vi.fn() }));
vi.mock("../components/ui", async (original) => ({ ...await original<typeof import("../components/ui")>(), Dialog: ({ children }: { children: React.ReactNode }) => <section>{children}</section> }));

async function open(ids: string[], failFirst = false, failGroups = false) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const groups = [{ id: "friends", name: "Friends", members: [{ id: "member", user_id: "friend", guest_name: null, display_name: "Sam" }] }];
  const snapshots = ids.map((id) => ({ id, expected: `snapshot-${id}`, playgroup_id: null, players: [{ seat: 0, member_id: null, user_id: null, display_name: "Old name", guest_name: "Old name", ai_kind: null }] }));
  let writes = 0;
  let groupReads = 0;
  vi.mocked(api).mockReset();
  vi.mocked(api).mockImplementation(async (url, options) => {
    if (options?.method === "POST") { if (failFirst && writes++ === 0) throw new Error("Connection lost"); return { saved: ids.length } as never; }
    if (url === "/api/playgroups" && failGroups && groupReads++ === 0) throw new Error("Groups unavailable");
    const requested = new URL(url, "https://example.test").searchParams.get("ids")?.split(",") ?? ids;
    return (url === "/api/playgroups" ? groups : { games: requested.map((id) => snapshots.find((g) => g.id === id) ?? { ...snapshots[0], id, expected: `snapshot-${id}` }) }) as never;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const close = vi.fn();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(<QueryClientProvider client={client}><MemoryRouter><HistoryEditor ids={ids} onClose={close} /></MemoryRouter></QueryClientProvider>); await new Promise((r) => setTimeout(r, 20)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const choose = async (index: number, value: string) => act(async () => { const input = host.querySelectorAll("select")[index]!; input.value = value; input.dispatchEvent(new Event("change", { bubbles: true })); });
  const save = async () => act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); await new Promise((r) => setTimeout(r, 20)); });
  const rerender = async (nextIds: string[]) => {
    await act(async () => { root.render(<QueryClientProvider client={client}><MemoryRouter><HistoryEditor ids={nextIds} onClose={close} /></MemoryRouter></QueryClientProvider>); await new Promise((r) => setTimeout(r, 20)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  };
  const dispose = async () => { await act(async () => root.unmount()); client.clear(); host.remove(); };
  return { host, choose, save, close, dispose, client, snapshots, rerender };
}
it("uses a fresh snapshot and explicit member identity, reusing the operation after a lost response", async () => {
  const view = await open(["one"], true);
  try {
    await view.choose(0, "friends"); await view.choose(1, "member:member");
    await view.save(); expect(view.host.textContent).toContain("Connection lost");
    await act(async () => {
      // A reconnect/invalidation can deliver newer server data after the first save committed.
      // It must not replace the snapshot the person reviewed or the submitted retry request.
      view.snapshots[0] = { ...view.snapshots[0]!, expected: "newer-server-snapshot" };
      await view.client.invalidateQueries({ queryKey: ["history-edit"] });
    });
    await view.save();
    const writes = vi.mocked(api).mock.calls.filter(([, options]) => options?.method === "POST");
    expect(writes).toHaveLength(2);
    expect(writes[0]![1]!.json).toEqual(writes[1]![1]!.json);
    expect(writes[0]![1]!.json).toMatchObject({ op_id: expect.any(String), games: [{ id: "one", expected: "snapshot-one", playgroup_id: "friends", players: [{ seat: 0, member_id: "member", guest_name: null }] }] });
    expect(view.close).toHaveBeenCalledOnce();
  } finally { await view.dispose(); }
});
it("assigns multiple games without silently changing their recorded players", async () => {
  const view = await open(["one", "two"]);
  try {
    expect(view.host.querySelectorAll("select")).toHaveLength(1);
    await view.choose(0, "friends");
    expect(view.host.textContent).toContain("visible to members");
    await view.save();
    const write = vi.mocked(api).mock.calls.find(([, options]) => options?.method === "POST")!;
    expect(write[1]!.json).toMatchObject({ games: [{ id: "one", expected: "snapshot-one", playgroup_id: "friends", players: [] }, { id: "two", expected: "snapshot-two", playgroup_id: "friends", players: [] }] });
  } finally { await view.dispose(); }
});

it("drops the previous game's frozen form when navigation changes the game", async () => {
  const view = await open(["one"]);
  try {
    await view.choose(0, "friends"); await view.choose(1, "member:member");
    await view.rerender(["two"]);
    expect(view.host.querySelector("select")!.value).toBe("");
    await view.choose(0, "friends"); await view.save();
    const write = vi.mocked(api).mock.calls.find(([, options]) => options?.method === "POST")!;
    expect(write[1]!.json).toMatchObject({ games: [{ id: "two", expected: "snapshot-two", playgroup_id: "friends", players: [] }] });
  } finally { await view.dispose(); }
});

it("retries both group loading and the saved-game preview after a loading error", async () => {
  const view = await open(["one"], false, true);
  try {
    expect(view.host.textContent).toContain("Groups unavailable");
    await act(async () => { [...view.host.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click(); await new Promise((r) => setTimeout(r, 20)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(view.host.querySelector("form")).not.toBeNull();
    expect(view.host.textContent).not.toContain("Groups unavailable");
  } finally { await view.dispose(); }
});
