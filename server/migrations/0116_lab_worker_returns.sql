-- Runs routed when they are made (lab/remote.rs, `route_new`) may be given back to saget's own lab
-- worker when the owner's workers go quiet (`return_stalled`); explicit pilot routes never are.
ALTER TABLE lab_execution_runs ADD COLUMN fallback INTEGER NOT NULL DEFAULT 0;
-- When a run was given back. Its unfinished Phase games are then saget's to play.
ALTER TABLE lab_execution_runs ADD COLUMN returned_at TEXT;
