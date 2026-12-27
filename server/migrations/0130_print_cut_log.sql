-- A print profile's cut log (Bryan, 27 Dec 2026: "Then we should know by how much it's off on the
-- cutter and if the cutter needs to be adjusted"): every cut test sheet cut for that printer's
-- profile, oldest first, as JSON (profiles.rs checks it), each saying the mat it was cut on. Like
-- the calibration log it is the profile's own: saving a project's settings into the profile never
-- touches it, and no project or shared project holds a copy.
ALTER TABLE print_profiles ADD COLUMN cut_log TEXT NOT NULL DEFAULT '[]';
