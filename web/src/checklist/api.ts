// The checklist endpoints (server/src/checklists.rs). Marks go through the outbox (outbox.ts).
import { api } from "../api";
import type { Checklist, ChecklistCard, Summary } from "./model";

export const checklistsKey = ["checklists"] as const;
export const checklistKey = (id: string) => ["checklist", id] as const;

export const listChecklists = (signal?: AbortSignal) => api<{ checklists: Summary[] }>("/api/checklists", { signal }).then((r) => r.checklists);

export const getChecklist = (id: string, signal?: AbortSignal) => api<Checklist>(`/api/checklists/${encodeURIComponent(id)}`, { signal });

export interface NewStep {
  id?: string;
  section?: string;
  why?: string;
  cards: Omit<ChecklistCard, "oracle_id" | "image">[];
}

export interface NewChecklist {
  op_id: string;
  title: string;
  intro?: string;
  work?: string;
  source: "app" | "swap_sheet";
  steps: NewStep[];
}

export const createChecklist = (body: NewChecklist) => api<Checklist>("/api/checklists", { method: "POST", json: body });

export const updateChecklist = (id: string, body: { title?: string; archived?: boolean }) =>
  api<Summary>(`/api/checklists/${encodeURIComponent(id)}`, { method: "PATCH", json: body });

export const deleteChecklist = (id: string) => api<{ ok: boolean }>(`/api/checklists/${encodeURIComponent(id)}`, { method: "DELETE" });
