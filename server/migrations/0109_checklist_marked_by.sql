-- Who made a checklist step's mark (5 Dec 2026): NULL is the person (the web page, offline ticks),
-- 'assistant' an assistant through the MCP (`mark_checklist`), when the person says the physical
-- work is finished. The page says so on the step. A mark keeps its maker through a replace, as it
-- keeps its status and note.
ALTER TABLE checklist_steps ADD COLUMN marked_by TEXT CHECK (marked_by IN ('assistant'));
