-- EDHREC rank over time for new cards (6 Dec 2026, docs/plans/card-rating.md, "New cards").
-- Scryfall's oracle file carries only today's rank, and a new card's first weeks are when its
-- rank moves most and says least, so nothing later can rebuild them. After each oracle import,
-- a card first printed on paper in the last 18 months gets a row when its rank differs from its
-- last row (cards/import.rs, record_new_card_ranks). The days read are the successful
-- oracle_cards rows in import_runs. Public card data; no account ever appears.
CREATE TABLE card_rank_history (
    oracle_id TEXT NOT NULL,
    -- The day of Scryfall's oracle file the rank came from (YYYY-MM-DD, UTC).
    observed_on TEXT NOT NULL,
    edhrec_rank INTEGER NOT NULL,
    PRIMARY KEY (oracle_id, observed_on)
) WITHOUT ROWID;
