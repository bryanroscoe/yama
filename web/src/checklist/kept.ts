// Checklists opened on this device, kept in IndexedDB so a sheet still opens with no signal
// (Bryan works through them at a card table). One entry per account, the ten most recently
// opened; it leaves the device on sign-out and account deletion, with the unsent ticks
// (auth.tsx). Nothing is kept while an admin views as someone.
import { idbDelete, idbGet, idbPut } from "../offline/idb";
import { isViewing } from "../viewingFlag";
import { withMarks, type Checklist } from "./model";
import { checklistOutbox } from "./outbox";

const KEEP = 10;
const keptKey = (userId: string) => `yama.checklists:${userId}`;

interface Kept {
  /** Most recently opened first. */
  lists: Checklist[];
}

export async function keepChecklist(userId: string, list: Checklist): Promise<void> {
  const had = (await idbGet<Kept>(keptKey(userId)).catch(() => undefined))?.lists ?? [];
  await idbPut(keptKey(userId), { lists: [list, ...had.filter((l) => l.id !== list.id)].slice(0, KEEP) } satisfies Kept).catch(() => undefined);
}

export async function keptChecklist(userId: string, id: string): Promise<Checklist | undefined> {
  return (await idbGet<Kept>(keptKey(userId)).catch(() => undefined))?.lists.find((l) => l.id === id);
}

/** Forget a deleted checklist's copy. */
export async function dropKeptChecklist(userId: string, id: string): Promise<void> {
  const had = (await idbGet<Kept>(keptKey(userId)).catch(() => undefined))?.lists;
  if (had?.some((l) => l.id === id)) await idbPut(keptKey(userId), { lists: had.filter((l) => l.id !== id) } satisfies Kept).catch(() => undefined);
}

export async function forgetKeptChecklists(userId: string | null | undefined): Promise<void> {
  if (userId) await idbDelete(keptKey(userId)).catch(() => undefined);
}

/** Marks Yama took go into the kept copy too, so reopening offline after a reload doesn't show done steps as to do. */
export async function keepMarks(userId: string, id: string, reply: Parameters<typeof withMarks>[1]): Promise<void> {
  const had = (await idbGet<Kept>(keptKey(userId)).catch(() => undefined))?.lists;
  const list = had?.find((l) => l.id === id);
  if (!had || !list) return;
  await idbPut(keptKey(userId), { lists: had.map((l) => (l.id === id ? withMarks(l, reply) : l)) } satisfies Kept).catch(() => undefined);
}

// From any page: a reply's marks reach the kept copy before the ticks leave the device's queue.
checklistOutbox.onReply((userId, id, reply) => {
  if (!isViewing()) void keepMarks(userId, id, reply);
});
