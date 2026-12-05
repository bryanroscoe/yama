// Ticks on a checklist, kept on this device until the server has them, so a card table with no
// signal never loses one (the same idea as the plan's outbox, plan/outbox.ts, smaller). Each user
// has their own box in localStorage (`yama.checklist.outbox:<user id>`). A tick sets the step's
// whole mark (status and note) with the time it was made; the server keeps the newest, so a retry
// after a lost reply, or a tick from another device, settles the same way everywhere. Only the
// newest tick per step waits here: an older one for the same step would be overruled anyway.
//
// Sync posts each checklist's ticks to POST /api/checklists/<id>/marks: shortly after a tick, when
// the browser comes back online, and every 15 seconds while anything waits. A tick the server
// refuses (its step or checklist is gone) moves to `rejected` with the reason, for the page to say.
// Clearing a box (sign-out) fences off a reply still on its way.
//
// Every tab of the browser shares the box: each change reads it from storage again and writes it
// back in one go, so two tabs ticking at once don't drop each other's ticks, and a tab hears of
// another's changes through the storage event. A reply's marks are kept beside the box
// (`confirmedFor`), so a page read that left before the reply and lands after it can't show a
// step's old mark again. Sending doesn't need the checklist page open: the signed-in account's
// ticks are retried when the browser comes back online and every 20 seconds from any page.
import { useSyncExternalStore } from "react";
import { api, ApiError, isSignedInAs } from "../api";
import { isViewing } from "../viewingFlag";
import type { Status } from "./model";

export interface MarkOp {
  op_id: string;
  step: string;
  /** The step's action id when it was ticked: Yama refuses the tick if a replace changed the step. */
  uid?: string;
  status: Status;
  note: string;
  /** When the tick was made (RFC 3339); the newest wins on the server. */
  at: string;
}

export interface Queued {
  checklist: string;
  op: MarkOp;
}

export interface Box {
  pending: Queued[];
  rejected: (Queued & { error: string })[];
}

export interface MarkResult {
  op_id: string;
  status: "applied" | "duplicate" | "stale" | "rejected";
  error?: string;
}

export interface StepMark {
  id: string;
  /** The step's action id: a mark is for that action only (a replace may have changed the step since). */
  uid?: string;
  status: Status;
  note: string;
  marked_at: string | null;
  /** "assistant" when the mark Yama holds is an assistant's. */
  marked_by?: string | null;
}

export interface MarksReply {
  results: MarkResult[];
  steps: StepMark[];
}

export interface SyncState {
  syncing: boolean;
  /** The last attempt's error (no connection, server down); null after a good sync. */
  error: string | null;
}

interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The server takes up to 500 ops in one request. */
const BATCH = 500;
const DEBOUNCE_MS = 800;
const EMPTY: Box = { pending: [], rejected: [] };

export const boxKey = (userId: string) => `yama.checklist.outbox:${userId}`;

/** Put a tick in the box, replacing any tick still waiting for the same step. */
export function addOp(box: Box, checklist: string, op: MarkOp): Box {
  return {
    pending: [...box.pending.filter((q) => !(q.checklist === checklist && q.op.step === op.step)), { checklist, op }],
    rejected: box.rejected.filter((q) => !(q.checklist === checklist && q.op.step === op.step)),
  };
}

/**
 * What one reply does to the box: ticks the server took (or already had, or had newer than) leave;
 * refused ones move to `rejected`; ticks the reply doesn't mention, and any made since, stay.
 */
export function settle(box: Box, checklist: string, reply: MarksReply): Box {
  const byId = new Map(reply.results.map((r) => [r.op_id, r]));
  const pending: Queued[] = [];
  const rejected = [...box.rejected];
  for (const q of box.pending) {
    const r = q.checklist === checklist ? byId.get(q.op.op_id) : undefined;
    if (!r) pending.push(q);
    else if (r.status === "rejected") rejected.push({ ...q, error: r.error ?? "Yama refused this tick." });
  }
  return { pending, rejected };
}

/** Refuse every tick for one checklist that was in this request (the checklist is gone). */
export function refuseAll(box: Box, checklist: string, sent: ReadonlySet<string>, error: string): Box {
  const pending: Queued[] = [];
  const rejected = [...box.rejected];
  for (const q of box.pending) {
    if (q.checklist === checklist && sent.has(q.op.op_id)) rejected.push({ ...q, error });
    else pending.push(q);
  }
  return { pending, rejected };
}

type ReplyListener = (userId: string, checklist: string, reply: MarksReply) => void;

export function createOutbox(storage: () => KV | null, post: (checklist: string, ops: MarkOp[], signal: AbortSignal) => Promise<MarksReply>) {
  /** Each user's box as last read, with the stored text it came from. */
  const cache = new Map<string, { raw: string | null; box: Box }>();
  /** Users whose storage refused a write: their box lives in memory for this visit. */
  const memoryOnly = new Set<string>();
  /** The marks replies brought, by user and checklist, then step. */
  const confirmed = new Map<string, Map<string, StepMark>>();
  const states = new Map<string, SyncState>();
  const running = new Map<string, Promise<void>>();
  const generation = new Map<string, number>();
  const aborts = new Map<string, AbortController>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();
  const replyListeners = new Set<ReplyListener>();

  const notify = () => listeners.forEach((l) => l());

  /** The box as stored now (another tab may have changed it), parsed again only when it changed. */
  function read(userId: string): Box {
    const hit = cache.get(userId);
    if (memoryOnly.has(userId) && hit) return hit.box;
    let raw: string | null;
    try {
      raw = storage()?.getItem(boxKey(userId)) ?? null;
    } catch {
      return hit?.box ?? EMPTY;
    }
    if (hit && hit.raw === raw) return hit.box;
    let box = EMPTY;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<Box>;
        box = { pending: Array.isArray(parsed.pending) ? parsed.pending : [], rejected: Array.isArray(parsed.rejected) ? parsed.rejected : [] };
      } catch {
        box = EMPTY;
      }
    }
    cache.set(userId, { raw, box });
    return box;
  }

  /** Change the box: read it fresh, change it and store it in one go, so no other tab's tick is lost. */
  function update(userId: string, change: (box: Box) => Box) {
    const box = change(read(userId));
    const raw = box.pending.length || box.rejected.length ? JSON.stringify(box) : null;
    try {
      const s = storage();
      if (raw) s?.setItem(boxKey(userId), raw);
      else s?.removeItem(boxKey(userId));
      memoryOnly.delete(userId);
    } catch {
      // A full or blocked storage keeps the box in memory for this visit.
      memoryOnly.add(userId);
    }
    cache.set(userId, { raw, box });
    notify();
  }

  const state = (userId: string): SyncState => states.get(userId) ?? IDLE;
  const setState = (userId: string, s: SyncState) => {
    states.set(userId, s);
    notify();
  };

  async function syncOnce(userId: string): Promise<void> {
    const gen = generation.get(userId) ?? 0;
    const abort = new AbortController();
    aborts.set(userId, abort);
    setState(userId, { syncing: true, error: state(userId).error });
    let error: string | null = null;
    try {
      const lists = [...new Set(read(userId).pending.map((q) => q.checklist))];
      for (const checklist of lists) {
        const ops = read(userId).pending.filter((q) => q.checklist === checklist).slice(0, BATCH).map((q) => q.op);
        if (!ops.length) continue;
        try {
          const reply = await post(checklist, ops, abort.signal);
          if ((generation.get(userId) ?? 0) !== gen) return;
          // The server's marks first, so a step never shows its old mark between.
          const key = `${userId}\n${checklist}`;
          const known = confirmed.get(key) ?? new Map<string, StepMark>();
          for (const m of reply.steps) {
            const had = known.get(m.id);
            if (!had || (m.marked_at ?? "") >= (had.marked_at ?? "")) known.set(m.id, m);
          }
          confirmed.set(key, known);
          replyListeners.forEach((l) => l(userId, checklist, reply));
          update(userId, (box) => settle(box, checklist, reply));
        } catch (e) {
          if ((generation.get(userId) ?? 0) !== gen) return;
          if (e instanceof ApiError && (e.status === 404 || e.status === 400 || e.status === 422)) {
            const why = e.status === 404 ? "This checklist isn't in Yama any more." : e.message;
            update(userId, (box) => refuseAll(box, checklist, new Set(ops.map((o) => o.op_id)), why));
          } else {
            error = e instanceof Error ? e.message : String(e);
          }
        }
      }
    } finally {
      if ((generation.get(userId) ?? 0) === gen) {
        aborts.delete(userId);
        setState(userId, { syncing: false, error });
      }
    }
  }

  const outbox = {
    read,
    state,
    pendingCount: (userId: string | null | undefined) => (userId ? read(userId).pending.length : 0),
    sending: (userId: string | null | undefined) => (userId ? state(userId).syncing : false),
    /** Ticks for one checklist still on this device, by step. */
    pendingFor(userId: string, checklist: string): Map<string, MarkOp> {
      return new Map(read(userId).pending.filter((q) => q.checklist === checklist).map((q) => [q.op.step, q.op]));
    },
    rejectedFor(userId: string, checklist: string) {
      return read(userId).rejected.filter((q) => q.checklist === checklist);
    },
    /** The marks Yama's replies have brought for one checklist, by step: newer than a page read that left before them. */
    confirmedFor(userId: string, checklist: string): ReadonlyMap<string, StepMark> {
      return confirmed.get(`${userId}\n${checklist}`) ?? NONE;
    },
    enqueue(userId: string, checklist: string, op: MarkOp) {
      update(userId, (box) => addOp(box, checklist, op));
      outbox.schedule(userId);
    },
    dismissRejected(userId: string, checklist: string) {
      update(userId, (box) => ({ pending: box.pending, rejected: box.rejected.filter((q) => q.checklist !== checklist) }));
    },
    /** Another tab changed storage: tell the pages. */
    changed: notify,
    /** Send soon: taps close together go in one request. */
    schedule(userId: string, ms = DEBOUNCE_MS) {
      clearTimeout(timers.get(userId));
      timers.set(
        userId,
        setTimeout(() => {
          timers.delete(userId);
          void outbox.sync(userId);
        }, ms),
      );
    },
    /** Send what waits. One run at a time per user; a run started meanwhile joins it. */
    sync(userId: string): Promise<void> {
      // Never while viewing as someone, and never as another account than the box's.
      if (isViewing() || !isSignedInAs(userId) || !read(userId).pending.length) return Promise.resolve();
      const now = running.get(userId);
      if (now) return now;
      const run = (async () => {
        try {
          // Ticks made while a request was out go in the next one.
          for (let i = 0; i < 20 && read(userId).pending.length; i++) {
            const before = read(userId).pending.length;
            await syncOnce(userId);
            if (state(userId).error || read(userId).pending.length >= before) break;
          }
        } finally {
          running.delete(userId);
        }
      })();
      running.set(userId, run);
      return run;
    },
    /** Forget this user's box (sign-out); a reply still on its way is dropped. */
    clear(userId: string | null | undefined) {
      if (!userId) return;
      generation.set(userId, (generation.get(userId) ?? 0) + 1);
      aborts.get(userId)?.abort();
      aborts.delete(userId);
      clearTimeout(timers.get(userId));
      timers.delete(userId);
      running.delete(userId);
      states.delete(userId);
      cache.delete(userId);
      memoryOnly.delete(userId);
      for (const key of [...confirmed.keys()]) if (key.startsWith(`${userId}\n`)) confirmed.delete(key);
      try {
        storage()?.removeItem(boxKey(userId));
      } catch {
        // Nothing to remove.
      }
      notify();
    },
    subscribe(l: () => void) {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    onReply(l: ReplyListener) {
      replyListeners.add(l);
      return () => {
        replyListeners.delete(l);
      };
    },
  };
  return outbox;
}

const IDLE: SyncState = { syncing: false, error: null };
const NONE: ReadonlyMap<string, StepMark> = new Map();

export const checklistOutbox = createOutbox(
  () => (typeof localStorage === "undefined" ? null : localStorage),
  async (checklist, ops, signal) => {
    return api<MarksReply>(`/api/checklists/${encodeURIComponent(checklist)}/marks`, { method: "POST", json: { ops }, signal });
  },
);

/** Whose ticks to send when no checklist page is open: the signed-in user auth.tsx remembers. */
function signedInUser(): string | null {
  try {
    return (JSON.parse(localStorage.getItem("yama.me") ?? "null") as { id?: string } | null)?.id ?? null;
  } catch {
    return null;
  }
}

if (typeof window !== "undefined" && typeof localStorage !== "undefined") {
  const retry = () => {
    const u = signedInUser();
    if (u && checklistOutbox.pendingCount(u) > 0) void checklistOutbox.sync(u);
  };
  window.addEventListener("online", retry);
  setInterval(() => navigator.onLine && retry(), 20_000);
  window.addEventListener("storage", (e) => {
    if (e.key === null || e.key.startsWith("yama.checklist.outbox:")) checklistOutbox.changed();
  });
}

/** The box and the sync state for one user, kept current. */
export function useChecklistOutbox(userId: string | undefined): { box: Box; state: SyncState } {
  const box = useSyncExternalStore(checklistOutbox.subscribe, () => (userId ? checklistOutbox.read(userId) : EMPTY));
  const state = useSyncExternalStore(checklistOutbox.subscribe, () => (userId ? checklistOutbox.state(userId) : IDLE));
  return { box, state };
}

/** A new tick's time. Never earlier than the last one this device made, so ticks keep their order. */
let last = 0;
export function tickTime(now = Date.now()): string {
  last = Math.max(now, last + 1);
  return new Date(last).toISOString();
}
