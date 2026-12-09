-- Cuts tried on a print (8 Dec 2026): each print log entry keeps the cutting machine's settings
-- for every cut tried on that print, whether it went through, and a note. Bryan's first cut on a
-- print not yet dry didn't go through everywhere, at settings a project only kept if they worked;
-- the tries that didn't are worth keeping too. A JSON list, at most 20, each
-- {"id", "at", "material", "depth", "force", "speed", "passes", "result", "note"}; written only by
-- print/log.rs, which checks every field.
ALTER TABLE print_log ADD COLUMN cuts TEXT NOT NULL DEFAULT '[]';
