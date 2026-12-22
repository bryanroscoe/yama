// The Decks list's "Precon win rate" sort: each deck by the simulated win rate of the stock precon
// it was started from (the server's `precon_id` on a deck, the Precons table's model win rate).
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { api } from "../api";
import type { Confidence, PreconList } from "../lab/api";
import { cantJudge, preconKey } from "../lab/logic";

export interface PreconRate {
  /** The precon's name, as the Precons table shows it. */
  name: string;
  /** The model's chance of winning a 4-player pod of the run's field. */
  rate: number;
  games: number;
  confidence: Confidence | null;
}

/** Each rated precon's model win rate, by the id its list is filed under (what a deck's
 *  `precon_id` names). Between precons filed under the same list, the one filed under itself. */
export function preconRates(list: PreconList | undefined): Map<string, PreconRate> {
  const out = new Map<string, PreconRate>();
  for (const p of list?.precons ?? []) {
    const rate = p.rating?.p4_field;
    if (rate == null) continue;
    const key = preconKey(p);
    if (out.has(key) && p.id !== key) continue;
    out.set(key, { name: p.name, rate, games: p.rating!.games, confidence: p.rating!.confidence ?? null });
  }
  return out;
}

/** What the sort reads: null for a precon the simulator can't judge, so it comes after the ones it
 *  can, as in the Precons table. */
export function sortRate(r: PreconRate | null | undefined): number | null {
  return r && !cantJudge(r.confidence) ? r.rate : null;
}

/** The rates, read (the Precons page's own query, so either page fills the other's) only when
 *  `enabled`: the sort is in use. Empty until they are in. */
export function usePreconRates(enabled: boolean): Map<string, PreconRate> {
  const list = useQuery({ queryKey: ["lab", "precons"], queryFn: ({ signal }) => api<PreconList>("/api/precons", { signal }), staleTime: 5 * 60_000, enabled });
  return useMemo(() => preconRates(list.data), [list.data]);
}
