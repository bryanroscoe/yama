-- Runs routed when they are made (lab/remote.rs, `route_new`) may be given back to saget's own lab
-- worker when the owner's workers go quiet (`return_stalled`); explicit pilot routes never are.
ALTER TABLE lab_execution_runs ADD COLUMN fallback INTEGER NOT NULL DEFAULT 0;
-- When a run was given back. Its unfinished Phase games are then saget's to play.
ALTER TABLE lab_execution_runs ADD COLUMN returned_at TEXT;
-- When work was last queued on the run (made, or more games added): the ten quiet minutes that
-- give a run back are counted from it, so new games get the same grace as a new run.
ALTER TABLE lab_execution_runs ADD COLUMN queued_at TEXT;
