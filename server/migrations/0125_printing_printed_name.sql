-- Name printed on the physical card when it differs from the Oracle name (Scryfall's
-- `flavor_name` on Universes Beyond / Secret Lair alternate-name printings, or `printed_name`
-- on non-English printings; joined across faces with " // " for multi-face cards). NULL when
-- identical to `name` or not yet backfilled by default_cards importer version 6.
ALTER TABLE printings ADD COLUMN printed_name TEXT;
