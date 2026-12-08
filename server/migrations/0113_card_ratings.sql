-- A rating for every card (8 Dec 2026; docs/card-rating.md, plan docs/plans/card-rating.md).
-- Derived from public card data alone: Scryfall's EDHREC rank, color identity, printings and
-- market prices, Commander Spellbook's two-card combos, and the public commander records'
-- games by color identity. Rebuilt whole after each card import and price update
-- (server/src/rating/mod.rs, `refresh`); `method` names the formula that wrote the row, and a
-- row whose method isn't the server's current one is rebuilt at startup. No account appears.
CREATE TABLE card_ratings (
    oracle_id TEXT PRIMARY KEY,
    -- 'rated': out 16 weeks or more, rated from its EDHREC rank; 'new': under 16 weeks, its rank
    -- read for its age; 'unranked': out under 16 weeks with no rank yet; 'prerelease': not out yet.
    status TEXT NOT NULL,
    -- 0 to 100. NULL while there is nothing to rate it by (unranked, not out yet).
    rating REAL,
    -- 'top' (80 and up), 'strong' (68), 'playable' (55); NULL under 55 or unrated.
    tier TEXT,
    -- Scryfall's EDHREC rank when rated; and the rank the play share was read from: the same,
    -- or for a new card the final rank cards of its rank and age reached in the backtest.
    edhrec_rank INTEGER,
    read_rank INTEGER,
    -- Estimated share of the decks able to run the card that do (0 to 1), and the two shares
    -- under it: decks whose commanders' colors allow it, and the age allowance.
    play_share REAL,
    color_share REAL,
    age_share REAL,
    -- The cheapest paper printing's market price in any finish (USD) and its day. NULL is no
    -- price, never 0; the formula then reads it at the $0.50 floor.
    price_usd REAL,
    price_date TEXT,
    -- Two-card combos the card is half of (Commander Spellbook), and printings in Commander
    -- precon sets.
    combos INTEGER NOT NULL DEFAULT 0,
    precon_printings INTEGER NOT NULL DEFAULT 0,
    land INTEGER NOT NULL DEFAULT 0,
    -- The rating's index is the sum of these terms; rating = 94 + 20 × index, held to 0–100.
    play_term REAL,
    price_term REAL,
    combo_term REAL,
    precon_term REAL,
    land_term REAL,
    -- First paper printing (YYYY-MM-DD) and weeks since it, as of computed_at.
    first_printed TEXT,
    weeks_out REAL,
    -- A new card's place by EDHREC rank among the ranked cards first printed the same day,
    -- and the set most of them came in ("42nd of Star Trek's 462").
    set_name TEXT,
    set_place INTEGER,
    set_size INTEGER,
    -- A new card whose rank, read for its age, points into the top 5,000 while today's doesn't.
    looks_playable INTEGER NOT NULL DEFAULT 0,
    -- Under six months out: its rating is still settling.
    provisional INTEGER NOT NULL DEFAULT 0,
    -- One sentence saying why, as the card page, the scanner and the MCP tools show it.
    why TEXT NOT NULL,
    -- What every card list shows beside a card, as JSON (rating::Mark): read with one lookup
    -- wherever cards are listed.
    mark TEXT NOT NULL,
    method TEXT NOT NULL,
    computed_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE INDEX card_ratings_rating ON card_ratings (rating DESC);
