-- A routed run whose workers went quiet is given back to saget's own lab worker (lab/remote.rs,
-- `return_stalled`). Once returned, the built-in dispatcher plays its unfinished Phase games.
ALTER TABLE lab_execution_runs ADD COLUMN returned_at TEXT;
