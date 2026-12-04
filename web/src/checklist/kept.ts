// Checklists opened on this device, kept in IndexedDB so a sheet still opens with no signal
// (Bryan works through them at a card table). One entry per account, the ten most recently
// opened; it leaves the device on sign-out and account deletion, with the unsent ticks
// (auth.tsx). Nothing is kept while an admin views as someone.
import { idbDelete, idbGet, idbPut } from "../offline/idb";
import type { Checklist } from "./model";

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
