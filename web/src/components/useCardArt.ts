import { useQueries } from "@tanstack/react-query";
import { api, type SearchResult } from "../api";
import { cardSearchPath } from "../guest";
import { everyPage, matchesPictureCard, pictureBatches, term } from "./useCardPictures";

/** A card's art crop (loaded from Scryfall at runtime, never stored) and who painted it. */
export interface CardArt {
  art: string | null;
  artist: string | null;
}

async function lookup(name: string): Promise<CardArt | null> {
  const find = async (n: string) => (await api<SearchResult>(cardSearchPath(`!"${n}"`))).cards[0] ?? null;
  let card = await find(name);
  // Partner pairs arrive as "A and B". Some single cards have "and" in their names, so the whole
  // name goes first; only if that finds nothing is it read as a pair.
  if (!card && name.includes(" and ")) card = await find(name.split(" and ")[0]!);
  return card?.image_art_crop ? { art: card.image_art_crop, artist: card.artist } : null;
}

/**
 * Art crops by card name, looked up once per name and kept for the session. A name that can't
 * be found, or any lookup while offline, simply has no entry, so callers fall back to their
 * no-art look.
 */
export function useCardArt(names: (string | null | undefined)[]): Map<string, CardArt> {
  const unique = [...new Set(names.filter((n): n is string => !!n))];
  const results = useQueries({
    queries: unique.map((name) => ({
      queryKey: ["card-art", name],
      queryFn: () => lookup(name),
      staleTime: Infinity,
      gcTime: Infinity,
      retry: false,
    })),
  });
  const found = new Map<string, CardArt>();
  unique.forEach((name, i) => {
    const art = results[i]?.data;
    if (art) found.set(name, art);
  });
  return found;
}


/** History can contain hundreds of commanders: share exact-name searches instead of
 * spending a separate card-search request for each seat. Keep the same art/credit shape. */
export function useBatchedCardArt(names: (string | null | undefined)[]): Map<string, CardArt> {
  const unique = [...new Set(names.filter((n): n is string => !!n))].sort();
  const lookups = [...new Set(unique.flatMap((name) => name.includes(" and ") ? [name, name.split(" and ")[0]!] : [name]))].sort();
  const batches = pictureBatches(lookups);
  const results = useQueries({ queries: batches.map((batch) => ({
    queryKey: ["card-art-batch", batch],
    queryFn: () => everyPage(batch.map(term).join(" or ")),
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
  })) });
  const cards = results.flatMap((result) => result.data ?? []);
  const found = new Map<string, CardArt>();
  for (const name of unique) {
    const card = cards.find((c) => matchesPictureCard(c, name)) ?? (name.includes(" and ") ? cards.find((c) => matchesPictureCard(c, name.split(" and ")[0]!)) : undefined);
    if (card?.image_art_crop) found.set(name, { art: card.image_art_crop, artist: card.artist });
  }
  return found;
}
