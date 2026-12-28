// "Cards like this one" on a card's page (28 Dec 2026; docs/card-rating.md, "Cards like this one"):
// what does the same job, with the ones you have free first. Opened from a deck, only cards that
// could go in it.

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api, type Found, type SimilarAnswer } from "../api";
import { HelpPopover } from "../components/HelpPopover";
import { ShowMore, Tag } from "../components/ui";
import { CardTile } from "./CardTile";

/** How many of each half show before "Show all". */
const SHOWN = 6;

export function SimilarCards({ oracleId, deckId, onOpen }: { oracleId: string; deckId?: string; onOpen: (oracleId: string) => void }) {
  // Asked again each time a card opens: your decks and copies change, here or on another device.
  const similar = useQuery({
    queryKey: ["search", "similar", oracleId, deckId ?? null],
    queryFn: ({ signal }) => api<SimilarAnswer>(`/api/cards/${encodeURIComponent(oracleId)}/similar${deckId ? `?deck=${encodeURIComponent(deckId)}` : ""}`, { signal }),
    staleTime: 0,
    retry: false,
  });
  // An extra: while it loads, offline, or with nothing close, the page goes without it.
  if (!similar.data) return null;
  return <SimilarCardsView data={similar.data} inDeck={!!deckId} onOpen={onOpen} />;
}

export function SimilarCardsView({ data, inDeck, onOpen }: { data: SimilarAnswer; inDeck: boolean; onOpen: (oracleId: string) => void }) {
  const { yours, others } = data;
  if (yours.length + others.length === 0) return null;
  return (
    <section className="cp-like" aria-label="Cards like this one">
      <div className="help-heading">
        <h2>Cards like this one</h2>
        <HelpPopover label="how these are found">
          <p>
            Cards that do the same job, by Scryfall's role tags and the rules text, the closest and best rated first. Read both cards before you swap one for the other: close isn't the same.
          </p>
          <p>
            {yours.length ? "The first group has a real copy of yours that isn't in a deck or among its spares." : "You have no real copy of these outside your decks and their spares."}
            {inDeck ? " Only cards in this deck's colors that it doesn't have are listed." : ""}
          </p>
        </HelpPopover>
      </div>
      {inDeck && <p className="cp-note">For this deck: its colors, and not in it already.</p>}
      <Group title="Yours, not in a deck" cards={yours} onOpen={onOpen} />
      <Group title={yours.length ? "Others" : null} cards={others} onOpen={onOpen} />
    </section>
  );
}

function Group({ title, cards, onOpen }: { title: string | null; cards: Found[]; onOpen: (oracleId: string) => void }) {
  const [all, setAll] = useState(false);
  if (cards.length === 0) return null;
  return (
    <>
      {title && <h3>{title}</h3>}
      <ul className="cards-grid cp-like-grid">
        {cards.slice(0, all ? undefined : SHOWN).map((c) => (
          <CardTile key={c.oracle_id} card={c} onOpen={onOpen}>
            {c.same && <Tag className="cp-like-same">Same but for the name</Tag>}
          </CardTile>
        ))}
      </ul>
      {cards.length > SHOWN && <ShowMore total={cards.length} expanded={all} onToggle={() => setAll((a) => !a)} />}
    </>
  );
}
