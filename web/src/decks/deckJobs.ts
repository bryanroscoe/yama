// What a deck has of each job, and what could come out of it (server/src/similar/cuts.rs), in words.
import { useQuery } from "@tanstack/react-query";
import { api, type DeckCut, type DeckJob, type DeckJobName, type DeckJobs } from "../api";

/** The hash that opens Edit the list on the cards that could come out: the Stats tab links to it. */
export const CUTS_HASH = "#cuts";

/** By the deck's saved list. `versionId` is that list's, so a save asks again
 *  and the last list's answer isn't shown for this one. Undefined while the deck itself loads. */
export function useDeckJobs(deckId: string | undefined, versionId: string | null | undefined) {
  return useQuery({
    queryKey: ["deck-jobs", deckId, versionId],
    queryFn: ({ signal }) => api<DeckJobs>(`/api/decks/${encodeURIComponent(deckId!)}/jobs`, { signal }),
    enabled: !!deckId && versionId !== undefined,
    staleTime: 0,
    retry: false,
  });
}

export const JOB_NAMES: Record<DeckJobName, string> = { lands: "Lands", ramp: "Ramp", draw: "Card draw", removal: "Removal", wipes: "Board wipes", protection: "Protection" };

/** Where the deck stands: "2 more than usual". */
export function besideUsual({ count, low, high }: Pick<DeckJob, "count" | "low" | "high">): string {
  if (count < low) return `${low - count} fewer than usual`;
  if (count > high) return `${count - high} more than usual`;
  return "Usual";
}

/** Places on a job's bar, in percent: its count, and where the usual ones start and end. */
export function jobBar({ count, low, high }: Pick<DeckJob, "count" | "low" | "high">) {
  const full = Math.max(high * 1.5, count * 1.1, 4);
  const at = (n: number) => Math.round((1000 * n) / full) / 10;
  return { count: at(count), low: at(low), high: at(high) };
}

const DOES: Record<DeckJobName, string> = { lands: "lands", ramp: "ramp cards", draw: "cards that draw", removal: "removal cards", wipes: "board wipes", protection: "cards that protect" };

/** Why a card could come out, in one sentence. */
export function cutReason({ why, little, shares, rated_above, of }: Pick<DeckCut, "why" | "little" | "shares" | "rated_above" | "of">): string {
  if (why.kind === "apart") return "Shares little with this deck, and isn't ramp, card draw, removal or protection.";
  if (why.kind === "crowded") return `One of ${why.count} ${DOES[why.job]}. Decks of these colors usually run up to ${why.high}.`;
  const rated = `${rated_above} of the other ${of} cards compared are rated higher`;
  if (little || !shares?.length) return `${little ? "Shares little with this deck, and" : "By its rating:"} ${rated}.`;
  return `Shares ${shares.map((s) => s.what).join(" and ")} with this deck, but ${rated}.`;
}
