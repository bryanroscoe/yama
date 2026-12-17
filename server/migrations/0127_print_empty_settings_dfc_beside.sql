-- Before 16 Dec 2026 (since 7 Dec 2026), an empty `settings: {}` object on a saved print project
-- (for example, one created via MCP for an account with no default profile) defaulted `dfcBacks`
-- to "beside". Now that default is "behind" (two-sided). Preserve "beside" on any existing
-- project created on or after 7 Dec 2026 whose saved settings are empty and that has a
-- double-faced card, so already-printed front sheets keep the same slots and keep the one-time
-- split-back pairing option.
UPDATE print_projects
   SET doc = json_set(doc, '$.settings', json('{"dfcBacks":"beside"}'))
 WHERE created_at >= '2026-12-07'
   AND (
     json_type(doc, '$.settings') IS NULL
     OR (json_type(doc, '$.settings') = 'object' AND json(json_extract(doc, '$.settings')) = '{}')
   )
   AND json_type(doc, '$.cards') = 'array'
   AND EXISTS (
     SELECT 1 FROM json_each(doc, '$.cards') c
      WHERE json_type(c.value, '$.backName') = 'text'
        AND length(trim(json_extract(c.value, '$.backName'))) > 0
   );
