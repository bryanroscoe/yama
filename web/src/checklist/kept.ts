// Checklists opened on this device, kept in IndexedDB so a sheet still opens with no signal
// (Bryan works through them at a card table). One entry per account, the ten most recently
// opened; it leaves the device on sign-out and account deletion, with the unsent ticks
// (auth.tsx). Nothing is kept while an admin views as someone. Every change reads and writes the
// entry in one IndexedDB transaction, so two tabs saving at once keep both changes.
import { idbDelete, idbGet, idbUpdate } from "../offline/idb";
import { isViewing } from "../viewingFlag";
import { withMarks, type Checklist } from "./model";
import { checklistOutbox } from "./outbox";

const KEEP = 10;
const keptKey = (userId: string) => `yama.checklists:${userId}`;

interface Kept {
  /** Most recently opened first. */
  lists: Checklist[];
}

/**
 * Keep a fresh read. A read that left before a newer one (an older version) doesn't replace it,
 * and a step's mark already kept stays when it is newer than the read's: a reply's tick kept
 * while this read was on its way still counts after an offline reload.
 */
export async function keepChecklist(userId: string, list: Checklist): Promise<void> {
  await idbUpdate<Kept>(keptKey(userId), (kept) => {
    const merged = mergeKept(kept?.lists.find((l) => l.id === list.id), list);
    return merged ? { lists: [merged, ...(kept?.lists ?? []).filter((l) => l.id !== list.id)].slice(0, KEEP) } : undefined;
  }).catch(() => undefined);
}

/** What to keep for a fresh read, given the copy kept before: undefined keeps the old one (it's a newer version). */
export function mergeKept(had: Checklist | undefined, read: Checklist): Checklist | undefined {
  if (!had) return read;
  if ((had.version ?? 0) > (read.version ?? 0)) return undefined;
  return withMarks(read, { steps: had.steps });
}

export async function keptChecklist(userId: string, id: string): Promise<Checklist | undefined> {
  return (await idbGet<Kept>(keptKey(userId)).catch(() => undefined))?.lists.find((l) => l.id === id);
}

/** Forget a deleted checklist's copy. */
export async function dropKeptChecklist(userId: string, id: string): Promise<void> {
  await idbUpdate<Kept>(keptKey(userId), (kept) => (kept?.lists.some((l) => l.id === id) ? { lists: kept.lists.filter((l) => l.id !== id) } : undefined)).catch(() => undefined);
}

export async function forgetKeptChecklists(userId: string | null | undefined): Promise<void> {
  if (userId) await idbDelete(keptKey(userId)).catch(() => undefined);
}

/** Marks Yama took go into the kept copy too, so reopening offline after a reload doesn't show done steps as to do. */
export async function keepMarks(userId: string, id: string, reply: Parameters<typeof withMarks>[1]): Promise<void> {
  await idbUpdate<Kept>(keptKey(userId), (kept) =>
    kept?.lists.some((l) => l.id === id) ? { lists: kept.lists.map((l) => (l.id === id ? withMarks(l, reply) : l)) } : undefined,
  ).catch(() => undefined);
}

// From any page: a reply's marks reach the kept copy before the ticks leave the device's queue.
checklistOutbox.onReply((userId, id, reply) => {
  if (!isViewing()) void keepMarks(userId, id, reply);
});
