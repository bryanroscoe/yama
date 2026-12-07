// The print project endpoints (server/src/print.rs) and MPC Autofill's image search
// (server/src/mpc.rs, through the server: mpcfill.com sends no CORS headers).
import type { MpcImage } from "@yama/core/plan";
import type { ImageRef, PrintProject } from "@yama/core/print";
import { api } from "../api";

export type Visibility = "private" | "link" | "public";

interface ProjectHead {
  id: string;
  name: string;
  copies: number;
  version: number;
  visibility: Visibility;
  share_token: string | null;
  deck_id: string | null;
  created_at: string;
  updated_at: string;
}

/** A project in the list: no document, its first picture for the tile. */
export interface ProjectRow extends ProjectHead {
  lines: number;
  cover: { name: string; front: ImageRef } | null;
}

/** A project with its document, as stored (clean it with `cleanProject` before use). */
export interface ProjectFull extends ProjectHead {
  doc: unknown;
}

export interface SharedProject {
  name: string;
  doc: unknown;
  visibility: Visibility;
  copies: number;
  updated_at: string;
  handle: string | null;
}

export const projectsKey = ["print-projects"] as const;
export const projectKey = (id: string) => ["print-project", id] as const;

const at = (id: string) => `/api/print/projects/${encodeURIComponent(id)}`;

export const listProjects = (signal?: AbortSignal) => api<{ projects: ProjectRow[]; max: number }>("/api/print/projects", { signal });

export const getProject = (id: string, signal?: AbortSignal) => api<ProjectFull>(at(id), { signal });

/** Save a project; `version` is the one this copy was made from (0 for a new project). */
export const saveProject = (id: string, p: PrintProject, version: number, deckId?: string | null) =>
  api<ProjectFull>(at(id), { method: "PUT", json: { name: p.name, doc: { cards: p.cards, back: p.back, settings: p.settings }, version, deck_id: deckId ?? null } });

export const deleteProject = (id: string) => api<{ deleted: string }>(at(id), { method: "DELETE" });

export const shareProject = (id: string, visibility: Visibility, resetLink = false) =>
  api<{ visibility: Visibility; share_token: string | null }>(`${at(id)}/share`, { method: "POST", json: { visibility, reset_link: resetLink } });

export const getShared = (token: string, signal?: AbortSignal) => api<SharedProject>(`/api/public/print/${encodeURIComponent(token)}`, { signal });

export const defaultsKey = ["print-defaults"] as const;
export const getDefaults = (signal?: AbortSignal) => api<{ settings: unknown }>("/api/print/defaults", { signal });
export const putDefaults = (settings: unknown) => api<{ settings: unknown }>("/api/print/defaults", { method: "PUT", json: { settings } });

/** What Yama knows about a name (print.rs `resolve`). */
export interface Resolved {
  name: string;
  found: boolean;
  oracle_id?: string;
  card?: string;
  type?: string;
  mv?: number;
  colors?: string;
  layout?: string | null;
  token?: boolean;
  back_name?: string | null;
  printing?: { id: string; set: string; number: string } | null;
}

export const resolveCards = (cards: { name: string; set?: string; number?: string }[]) => api<{ cards: Resolved[] }>("/api/print/resolve", { method: "POST", json: { cards } });

/** One of a card's printings, for the picker. */
export interface Printing {
  id: string;
  set: string;
  set_name: string;
  number: string;
  released: string | null;
  image: string | null;
  back_image: string | null;
  digital: boolean;
  promo_types: string[];
  frame_effects: string[];
  border: string | null;
  full_art: boolean;
}

export const printingsKey = (oracleId: string) => ["print-printings", oracleId] as const;
export const getPrintings = (oracleId: string, signal?: AbortSignal) => api<{ printings: Printing[] }>(`/api/print/printings/${encodeURIComponent(oracleId)}`, { signal });

/** MPC Autofill's images for each name, best first. */
export interface MpcAnswer {
  cards: Record<string, MpcImage[]>;
  tokens?: Record<string, MpcImage[]>;
  cardbacks: MpcImage[];
  source: string;
  fetched_at: string;
}

/** MPC Autofill takes 1,224 different names in one search (server/src/mpc.rs). */
export const MPC_NAMES = 1224;

export const searchMpc = (cards: string[], tokens: string[] = [], cardbacks = false) =>
  api<MpcAnswer>("/api/mpc/images", { method: "POST", json: { cards: cards.slice(0, MPC_NAMES), tokens: tokens.slice(0, Math.max(0, MPC_NAMES - cards.length)), cardbacks } });
