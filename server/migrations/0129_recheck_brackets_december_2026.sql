-- Wizards' December 14, 2026 update changed the Game Changer list (Mana Drain, Entomb and others
-- in, Consecrated Sphinx out). Nothing asks Commander Spellbook about an unchanged list again, so
-- stored answers kept the old list. Queue each live deck's current version once; the old answer
-- shows until the new one arrives.
UPDATE deck_version_checks SET requested_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), attempts = 0
 WHERE source = 'commander_spellbook' AND checked_at < '2026-12-15'
   AND version_id IN (SELECT current_version_id FROM decks WHERE archived = 0);
