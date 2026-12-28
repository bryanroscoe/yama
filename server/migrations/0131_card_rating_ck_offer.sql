-- Card Kingdom's best buylist offer for a nonfoil copy of a card under six months out or not out
-- yet, beside its rating as a reason and never part of it (27 Dec 2026; docs/card-rating.md, "Card
-- Kingdom is buying it"). From `price_point` (MTGJSON's Card Kingdom buylist), with the day it was
-- read. NULL when Yama has no offer on file, which isn't proof the store won't buy it: never 0.
ALTER TABLE card_ratings ADD COLUMN ck_offer_usd REAL;
ALTER TABLE card_ratings ADD COLUMN ck_offer_date TEXT;
