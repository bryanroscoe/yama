import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../api";
import { addOp, boxKey, createOutbox, settle, tickTime, type MarkOp, type MarksReply } from "./outbox";

const op = (op_id: string, step: string, status: MarkOp["status"] = "done", note = ""): MarkOp => ({ op_id, step, status, note, at: "2026-12-04T12:00:00.000Z" });

function memory() {
  const data = new Map<string, string>();
  return { data, kv: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) } };
}

describe("checklist ticks on the device", () => {
  it("keeps only the newest tick per step", () => {
    let box = addOp({ pending: [], rejected: [] }, "c1", op("a", "1"));
    box = addOp(box, "c1", op("b", "2"));
    box = addOp(box, "c1", op("c", "1", "missing"));
    box = addOp(box, "c2", op("d", "1"));
    expect(box.pending.map((q) => [q.checklist, q.op.op_id])).toEqual([
      ["c1", "b"],
      ["c1", "c"],
      ["c2", "d"],
    ]);
  });

  it("a reply clears what the server took, had or had newer, and keeps refusals with their reason", () => {
    let box = addOp({ pending: [], rejected: [] }, "c1", op("a", "1"));
    box = addOp(box, "c1", op("b", "2"));
    box = addOp(box, "c1", op("c", "3"));
    box = addOp(box, "c1", op("d", "4"));
    const reply: MarksReply = {
      results: [
        { op_id: "a", status: "applied" },
        { op_id: "b", status: "duplicate" },
        { op_id: "c", status: "rejected", error: "No step 3 in this checklist." },
      ],
      steps: [],
    };
    const after = settle(box, "c1", reply);
    expect(after.pending.map((q) => q.op.op_id)).toEqual(["d"]);
    expect(after.rejected).toMatchObject([{ op: { op_id: "c" }, error: "No step 3 in this checklist." }]);
  });

  it("sends each checklist's ticks, survives a lost connection, and drops a deleted checklist's ticks as refused", async () => {
    const { data, kv } = memory();
    const post = vi.fn<(checklist: string, ops: MarkOp[], signal: AbortSignal) => Promise<MarksReply>>();
    const box = createOutbox(() => kv, post);
    box.enqueue("u1", "c1", op("a", "1"));
    box.enqueue("u1", "gone", op("b", "1"));
    expect(JSON.parse(data.get(boxKey("u1"))!).pending).toHaveLength(2);
    expect(box.pendingCount("u1")).toBe(2);

    post.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    post.mockRejectedValueOnce(new ApiError(404, "not found"));
    await box.sync("u1");
    expect(box.state("u1").error).toBe("Failed to fetch");
    expect(box.pendingFor("u1", "c1").get("1")?.op_id).toBe("a");
    expect(box.rejectedFor("u1", "gone")).toMatchObject([{ error: "This checklist isn't in Yama any more." }]);

    const replies: string[] = [];
    box.onReply((_u, checklist) => replies.push(checklist));
    post.mockResolvedValueOnce({ results: [{ op_id: "a", status: "applied" }], steps: [{ id: "1", status: "done", note: "", marked_at: "2026-12-04T12:00:00.000Z" }] });
    await box.sync("u1");
    expect(post).toHaveBeenLastCalledWith("c1", [op("a", "1")], expect.anything());
    expect(replies).toEqual(["c1"]);
    expect(box.pendingCount("u1")).toBe(0);
    expect(box.state("u1").error).toBeNull();
    // The refusal stays until dismissed; then nothing is left on the device.
    box.dismissRejected("u1", "gone");
    expect(data.has(boxKey("u1"))).toBe(false);
  });

  it("forgets a user's ticks on sign-out, and a reply on its way then changes nothing", async () => {
    const { data, kv } = memory();
    let answer: (r: MarksReply) => void = () => undefined;
    const post = vi.fn(() => new Promise<MarksReply>((r) => (answer = r)));
    const box = createOutbox(() => kv, post);
    box.enqueue("u1", "c1", op("a", "1"));
    const run = box.sync("u1");
    box.clear("u1");
    answer({ results: [{ op_id: "a", status: "rejected", error: "late" }], steps: [] });
    await run;
    expect(box.pendingCount("u1")).toBe(0);
    expect(box.rejectedFor("u1", "c1")).toEqual([]);
    expect(data.size).toBe(0);
  });

  it("two tabs sharing the box keep each other's ticks", async () => {
    const { kv } = memory();
    const post = vi.fn<(checklist: string, ops: MarkOp[], signal: AbortSignal) => Promise<MarksReply>>();
    const tabA = createOutbox(() => kv, post);
    const tabB = createOutbox(() => kv, post);
    // Each tab has read the (empty) box before the other writes.
    expect(tabA.pendingCount("u1")).toBe(0);
    expect(tabB.pendingCount("u1")).toBe(0);
    tabA.enqueue("u1", "c1", op("a", "1"));
    tabB.enqueue("u1", "c1", op("b", "2"));
    const fresh = createOutbox(() => kv, post);
    expect([...fresh.pendingFor("u1", "c1").keys()].sort()).toEqual(["1", "2"]);
    // A reply in one tab takes off the shared box only what it answers; a tick the other tab
    // made meanwhile stays.
    post.mockResolvedValueOnce({ results: [{ op_id: "a", status: "applied" }, { op_id: "b", status: "applied" }], steps: [] });
    post.mockRejectedValue(new TypeError("Failed to fetch"));
    tabB.enqueue("u1", "c1", op("c", "3"));
    await tabA.sync("u1");
    expect([...fresh.pendingFor("u1", "c1").keys()]).toEqual(["3"]);
  });

  it("keeps the marks replies bring, newest per step, so an older page read can't show an old mark", async () => {
    const { kv } = memory();
    const post = vi.fn<(checklist: string, ops: MarkOp[], signal: AbortSignal) => Promise<MarksReply>>();
    const box = createOutbox(() => kv, post);
    box.enqueue("u1", "c1", op("a", "1"));
    post.mockResolvedValueOnce({ results: [{ op_id: "a", status: "applied" }], steps: [{ id: "1", status: "done", note: "", marked_at: "2026-12-04T12:00:00.000Z" }] });
    await box.sync("u1");
    expect(box.confirmedFor("u1", "c1").get("1")).toMatchObject({ status: "done" });
    expect(box.confirmedFor("u1", "c2").size).toBe(0);
    box.clear("u1");
    expect(box.confirmedFor("u1", "c1").size).toBe(0);
  });

  it("gives every tick a later time than the one before, even within a millisecond", () => {
    const a = tickTime(1_000);
    const b = tickTime(1_000);
    const c = tickTime(500);
    expect(a < b && b < c).toBe(true);
  });
});
