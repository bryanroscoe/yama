// A public deck as a tile, the same one the Decks list draws: in Browse, on a profile and on Home.
import { ago, plural } from "@yama/core";
import { Link } from "react-router";
import { ArtPanel } from "../components/ArtPanel";
import { BracketChips } from "../components/Bracket";
import { ButtonLink, Pips } from "../components/ui";
import type { CameFrom, DeckArt } from "./data";
import "./shared.css";

export interface TileDeck {
  /** Its shared page is `/d/<token>`. */
  token: string;
  name: string;
  commanders: string[];
  color_identity: string;
  art: DeckArt | null;
  bracket: number | null;
  card_count: number;
  updated_at: string;
  /** Whose it is, where the page doesn't already say. */
  handle?: string;
  precon?: { id: string; name: string } | null;
}

/** `from`: the list this tile is in, for the deck page's way back. `lists`: how many other lists
 *  of the deck its page also has. */
export function PublicDeckTile({ deck: d, from, lists = 0 }: { deck: TileDeck; from: CameFrom; lists?: number }) {
  return (
    <>
      <Link to={`/d/${encodeURIComponent(d.token)}`} state={{ from }} className="deck-tile">
        {/* One credit line for every tile's art sits under the grid. */}
        <ArtPanel art={d.art?.url} artist={d.art?.artist} wash="bottom" empty={!d.commanders.length} credit={false}>
          <Pips identity={d.color_identity} />
          <span className="deck-tile-name">{d.name}</span>
          <span className="deck-tile-meta deck-tile-cmdr">{d.commanders.join(" and ") || "No commander set"}</span>
          {d.bracket != null && (
            <span className="deck-tile-meta deck-tile-bracket">
              <BracketChips declared={d.bracket} />
            </span>
          )}
          {d.precon && <span className="deck-tile-meta">Started from {d.precon.name}</span>}
          {lists > 0 && <span className="deck-tile-meta">And {plural(lists, "more list")}</span>}
          <span className="deck-tile-foot num">
            <span>{plural(d.card_count, "card")}</span>
            <span>Updated {ago(d.updated_at)}</span>
          </span>
        </ArtPanel>
      </Link>
      <span className="public-tile-foot">
        {d.handle && <Link className="public-tile-by" to={`/u/${encodeURIComponent(d.handle)}`} aria-label={`All public decks by @${d.handle}`}><span>@{d.handle}</span></Link>}
        <ButtonLink variant="quiet" size="small" to={`/decks/import?shared=${encodeURIComponent(d.token)}`} aria-label={`Save a copy of ${d.name}`}>
          Save a copy
        </ButtonLink>
      </span>
    </>
  );
}
