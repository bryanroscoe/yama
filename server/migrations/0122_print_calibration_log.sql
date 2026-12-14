-- A print profile's calibration log (Bryan, 14 Dec 2026: "Let's make sure Yama knows about these
-- ratings"): every calibration sheet read for that printer and paper, oldest first, as JSON
-- (profiles.rs checks it). Calibration belongs to the printer, so the log is the profile's own:
-- saving a project's settings into the profile never touches it, and no project or shared project
-- holds a copy.
ALTER TABLE print_profiles ADD COLUMN calibration_log TEXT NOT NULL DEFAULT '[]';
