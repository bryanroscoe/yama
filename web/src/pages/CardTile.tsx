// A card in a grid of cards: the picture, which opens it, then where yours is, its price and its
// rating. Card search's results and "Cards like this one" on a card's page both use it.

import { usd } from "@yama/core";
import type { ReactNode } from "react";
import type { Card } from "../api";
import { CardHover } from "../components/CardRef";
import { RatingMark } from "../components/RatingMark";
import { ReserveMark } from "../components/ReserveList";
import { Button, CardImage } from "../components/ui";

/** A card with what a grid shows under it. Offline hits have no price or ownership. */
export type TileCard = Card & { usd?: number | null; price_date?: string | null; owned?: number; owned_in?: string | null };

/** `money`: the line with your copies and the price (not offline). `owns`: whose copies to say (not signed out). */
export function CardTile({ card: c, onOpen, money = true, owns = true, children }: { card: TileCard; onOpen: (oracleId: string) => void; money?: boolean; owns?: boolean; children?: ReactNode }) {
  const owned = c.owned ?? 0;
  return (
    <li>
      <Button className="cards-card" data-id={c.oracle_id} onClick={() => onOpen(c.oracle_id)} aria-label={c.name}>
        <CardHover name={c.name} oracleId={c.oracle_id} image={c.image_normal}><CardImage src={c.image_normal} name={c.name}/></CardHover>
      </Button>
      {money && (
        <span className="cards-meta">
          {owns && (
            <span className={owned ? "own good" : "own"}>
              {owned === 0 ? "Not owned" : c.owned_in ? `In ${c.owned_in}` : `You own ${owned}`}
            </span>
          )}
          <span className="num price">{usd(c.usd)}</span>
        </span>
      )}
      {/* Under the price, on its own line: a card Wizards won't reprint (online, or a saved list that carries the flags). */}
      {c.reserved === true && <span className="cards-rl"><ReserveMark /></span>}
      <RatingMark className="cards-rating" mark={c.rating} rank={c.edhrec_rank} />
      {children}
    </li>
  );
}
