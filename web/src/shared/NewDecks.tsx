// The newest public decks on Home, with the way into Browse and People (Bryan, 30 Dec 2026).
import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { api } from "../api";
import { ArtCredits } from "../components/ArtPanel";
import { ButtonLink } from "../components/ui";
import type { Listing } from "../browse/Browse";
import { PublicDeckTile } from "./DeckTile";

const SHOWN = 4;
const HOME = { to: "/", text: "Home" };

/** `own`: the share tokens of the reader's own decks, which they don't need to discover. */
export function NewDecks({ own }: { own?: ReadonlySet<string> }) {
  const heading = useId();
  const list = useQuery({ queryKey: ["browse", ""], queryFn: ({ signal }) => api<Listing>("/api/public/browse", { signal }), staleTime: 5 * 60_000 });
  const decks = list.data?.decks.filter((d) => !own?.has(d.token)).slice(0, SHOWN) ?? [];
  return (
    <section aria-labelledby={heading}>
      <h2 id={heading}>Decks people are building</h2>
      {decks.length > 0 && (
        <div>
          <ul className="deck-tiles public-tiles">
            {decks.map((d) => <li key={d.token}><PublicDeckTile deck={d} from={HOME} /></li>)}
          </ul>
          <ArtCredits artists={decks.map((d) => d.art?.artist)} />
        </div>
      )}
      <div className="home-start">
        <ButtonLink to="/decks/browse">Browse decks</ButtonLink>
        <ButtonLink variant="outline" to="/decks/browse/people">Browse people</ButtonLink>
      </div>
    </section>
  );
}
