-- Everyone's decks start public (Bryan, 30 Dec 2026: "let's default everybody to having their
-- decks be public please"). Accounts made since 12 Nov 2026 already do (0083). This is for the
-- ones from before that never answered the question about it and are still on the Private every
-- account then started with. One that chose Link only (in Sharing settings, or by saving a deck
-- that way, which is remembered) has said what it wants: it keeps that, and is still asked.
--
-- Only accounts with no public deck: their new decks start public from now on, and there is
-- nothing already shared that would become listed without its owner being asked. One that has
-- public decks under the old meaning is still asked. Whoever answered keeps their answer, and no
-- deck changes here: a private deck stays private until its owner shares it.
UPDATE users
   SET new_deck_visibility = 'public',
       public_listed_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
 WHERE public_listed_at IS NULL
   AND guest = 0
   AND new_deck_visibility = 'private'
   AND NOT EXISTS (SELECT 1 FROM decks d WHERE d.owner_id = users.id AND d.visibility = 'public' AND d.archived = 0);
