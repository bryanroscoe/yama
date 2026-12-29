-- Printers, papers and cutters (Bryan, 28 Dec 2026: "Can we save these different offsets to the
-- concept of a printer, cutter, and/or paper to make it more extensible?"; ARCHITECTURE.md,
-- "Printers, papers and cutters"; print/gear.rs). A print profile becomes a combination of them
-- plus its sheet layout: the Cut offset belongs to the cutter and its mat, the back alignment and
-- colour to a printer with a paper, the cutting machine's settings to a paper on a cutter.
--
-- Nothing that prints or cuts today may move: a profile keeps the numbers it has. Where the
-- profiles sharing a piece of gear agree, the number is the gear's; where they don't, each keeps
-- its own (`own`) and the page asks which is right. The one exception is a Cut offset of 0 with
-- no cut sheet logged on that mat: never measured, so it takes the cutter's.

CREATE TABLE print_gear (
    id          TEXT PRIMARY KEY,
    owner_id    TEXT NOT NULL REFERENCES users(id),
    kind        TEXT NOT NULL CHECK (kind IN ('printer', 'paper', 'cutter')),
    name        TEXT NOT NULL,
    notes       TEXT NOT NULL DEFAULT '',
    -- A paper's page, as PrintSettings names it; null when not said.
    page        TEXT,
    page_w      REAL,
    page_h      REAL,
    -- Merged into another of its kind: kept only so what still names it finds that one.
    merged_into TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX print_gear_name ON print_gear (owner_id, kind, name) WHERE merged_into IS NULL;

-- The numbers, each with what it belongs to: 'cut_offset' (cutter; key = mat), 'backs' (printer and
-- paper; key = how the sheet is turned, "<flip>/<portrait|landscape>"), 'colour' (printer and
-- paper), 'cut_settings' (paper and cutter). No row: never set, which is not a 0.
CREATE TABLE print_numbers (
    owner_id    TEXT NOT NULL REFERENCES users(id),
    what        TEXT NOT NULL CHECK (what IN ('cut_offset', 'backs', 'colour', 'cut_settings')),
    printer_id  TEXT NOT NULL DEFAULT '',
    paper_id    TEXT NOT NULL DEFAULT '',
    cutter_id   TEXT NOT NULL DEFAULT '',
    key         TEXT NOT NULL DEFAULT '',
    value       TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (owner_id, what, printer_id, paper_id, cutter_id, key)
) WITHOUT ROWID;

-- Every calibration sheet ('back') and cut sheet ('cut') read, as profiles.rs checks them. A sheet
-- of a profile that names no gear for it has empty ids and stays that profile's (`profile_id`).
CREATE TABLE print_readings (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id    TEXT NOT NULL REFERENCES users(id),
    kind        TEXT NOT NULL CHECK (kind IN ('back', 'cut')),
    printer_id  TEXT NOT NULL DEFAULT '',
    paper_id    TEXT NOT NULL DEFAULT '',
    cutter_id   TEXT NOT NULL DEFAULT '',
    profile_id  TEXT NOT NULL,
    record      TEXT NOT NULL
);
CREATE INDEX print_readings_owner ON print_readings (owner_id, seq);

-- Each time the owner changed the cutter's own Print & Cut calibration (in Silhouette Studio):
-- cuts from before it say nothing about the cutter now. `upto` is the newest reading then, and
-- `after` the ids of that day's sheets cut after the change.
CREATE TABLE print_studio_changes (
    id          TEXT PRIMARY KEY,
    owner_id    TEXT NOT NULL REFERENCES users(id),
    cutter_id   TEXT NOT NULL,
    date        TEXT NOT NULL,
    time        TEXT,
    note        TEXT NOT NULL DEFAULT '',
    upto        INTEGER NOT NULL DEFAULT 0,
    after       TEXT NOT NULL DEFAULT '[]',
    created_at  TEXT NOT NULL
);
CREATE INDEX print_studio_changes_owner ON print_studio_changes (owner_id);

-- What to choose in the computer's print dialog for a printer and paper, in the owner's words.
-- `chosen`: the one to use; the others are alternatives.
CREATE TABLE print_presets (
    id          TEXT PRIMARY KEY,
    owner_id    TEXT NOT NULL REFERENCES users(id),
    printer_id  TEXT NOT NULL,
    paper_id    TEXT NOT NULL,
    doc         TEXT NOT NULL,
    chosen      INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
CREATE INDEX print_presets_owner ON print_presets (owner_id);

ALTER TABLE print_profiles ADD COLUMN printer_id TEXT NOT NULL DEFAULT '';
ALTER TABLE print_profiles ADD COLUMN paper_id TEXT NOT NULL DEFAULT '';
ALTER TABLE print_profiles ADD COLUMN cutter_id TEXT NOT NULL DEFAULT '';
-- Numbers this profile keeps for itself: {"cut_offset": "ask"} until the owner says which is
-- right, "keep" when they chose to keep it.
ALTER TABLE print_profiles ADD COLUMN own TEXT NOT NULL DEFAULT '{}';
-- calibration_log and cut_log stay as they were, unread from here on (print_readings has them).

-- ── the profiles there are, taken apart ─────────────────────────────────────

CREATE TABLE print_split AS
SELECT p.id, p.owner_id, TRIM(p.printer) AS printer, TRIM(p.paper) AS paper, p.created_at,
       CASE WHEN json_valid(p.settings) THEN CASE WHEN json_type(p.settings) = 'object' THEN p.settings ELSE '{}' END ELSE '{}' END AS s,
       CASE WHEN json_valid(p.calibration_log) THEN CASE WHEN json_type(p.calibration_log) = 'array' THEN p.calibration_log ELSE '[]' END ELSE '[]' END AS cal,
       CASE WHEN json_valid(p.cut_log) THEN CASE WHEN json_type(p.cut_log) = 'array' THEN p.cut_log ELSE '[]' END ELSE '[]' END AS cut,
       '' AS printer_id, '' AS paper_id, '' AS cutter_id, 'long' AS flip, 'portrait' AS way, 'sticky' AS mat
FROM print_profiles p;
UPDATE print_split SET
    flip = CASE WHEN json_extract(s, '$.flip') IN ('short', 'hand', 'hand-same') THEN json_extract(s, '$.flip') ELSE 'long' END,
    way = CASE WHEN json_type(s, '$.landscape') = 'true' THEN 'landscape' ELSE 'portrait' END,
    mat = CASE WHEN json_extract(s, '$.cutMat') = 'electrostatic' THEN 'electrostatic' ELSE 'sticky' END;

-- Printers and papers by their exact names; a blank one stays unnamed.
INSERT INTO print_gear (id, owner_id, kind, name, created_at, updated_at)
SELECT lower(hex(randomblob(16))), owner_id, 'printer', printer, MIN(created_at), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
FROM print_split WHERE printer != '' GROUP BY owner_id, printer;
-- A sheet printed on another paper than its profile's belongs to that paper.
INSERT INTO print_gear (id, owner_id, kind, name, created_at, updated_at)
SELECT lower(hex(randomblob(16))), owner_id, 'paper', paper, MIN(created_at), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
FROM (
    SELECT owner_id, paper, created_at FROM print_split WHERE paper != ''
    UNION ALL
    SELECT s.owner_id, TRIM(json_extract(r.value, '$.paper')), s.created_at FROM print_split s, json_each(s.cal) r
    WHERE s.printer != '' AND s.paper != '' AND r.type = 'object' AND CASE WHEN r.type = 'object' THEN json_type(r.value, '$.paper') = 'text' END
      AND TRIM(json_extract(r.value, '$.paper')) != '' AND TRIM(json_extract(r.value, '$.paper')) != s.paper COLLATE NOCASE
) GROUP BY owner_id, paper;
-- Profiles never named a cutter: an account that cuts has one.
INSERT INTO print_gear (id, owner_id, kind, name, created_at, updated_at)
SELECT lower(hex(randomblob(16))), owner_id, 'cutter', 'My cutter', MIN(created_at), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
FROM print_split WHERE json_extract(s, '$.registration') IN ('scm', 'silhouette') OR mat = 'electrostatic'
    OR COALESCE(json_extract(s, '$.cutShiftX'), 0) != 0 OR COALESCE(json_extract(s, '$.cutShiftY'), 0) != 0 OR cut != '[]'
GROUP BY owner_id;

UPDATE print_split SET
    printer_id = COALESCE((SELECT g.id FROM print_gear g WHERE g.owner_id = print_split.owner_id AND g.kind = 'printer' AND g.name = print_split.printer), ''),
    paper_id = COALESCE((SELECT g.id FROM print_gear g WHERE g.owner_id = print_split.owner_id AND g.kind = 'paper' AND g.name = print_split.paper), ''),
    cutter_id = CASE WHEN json_extract(s, '$.registration') IN ('scm', 'silhouette') OR mat = 'electrostatic'
        OR COALESCE(json_extract(s, '$.cutShiftX'), 0) != 0 OR COALESCE(json_extract(s, '$.cutShiftY'), 0) != 0 OR cut != '[]'
        THEN COALESCE((SELECT g.id FROM print_gear g WHERE g.owner_id = print_split.owner_id AND g.kind = 'cutter'), '') ELSE '' END;

-- A paper's page, when every profile on it uses the same one.
UPDATE print_gear SET
    page = (SELECT MIN(COALESCE(json_extract(s.s, '$.page'), 'letter')) FROM print_split s WHERE s.paper_id = print_gear.id),
    page_w = (SELECT MIN(json_extract(s.s, '$.pageW')) FROM print_split s WHERE s.paper_id = print_gear.id AND json_extract(s.s, '$.page') = 'custom'),
    page_h = (SELECT MIN(json_extract(s.s, '$.pageH')) FROM print_split s WHERE s.paper_id = print_gear.id AND json_extract(s.s, '$.page') = 'custom')
WHERE kind = 'paper' AND 1 = (
    SELECT COUNT(DISTINCT COALESCE(json_extract(s.s, '$.page'), 'letter') || CASE WHEN json_extract(s.s, '$.page') = 'custom'
        THEN printf('|%.3f|%.3f', json_extract(s.s, '$.pageW'), json_extract(s.s, '$.pageH')) ELSE '' END)
    FROM print_split s WHERE s.paper_id = print_gear.id);

-- The sheets, every one kept, in the order each profile had them.
INSERT INTO print_readings (owner_id, kind, printer_id, paper_id, profile_id, record)
SELECT s.owner_id, 'back',
       CASE WHEN s.printer_id != '' AND s.paper_id != '' THEN s.printer_id ELSE '' END,
       CASE WHEN s.printer_id = '' OR s.paper_id = '' THEN ''
            WHEN CASE WHEN r.type = 'object' THEN json_type(r.value, '$.paper') = 'text' END
                 AND TRIM(json_extract(r.value, '$.paper')) != '' AND TRIM(json_extract(r.value, '$.paper')) != s.paper COLLATE NOCASE
            THEN (SELECT g.id FROM print_gear g WHERE g.owner_id = s.owner_id AND g.kind = 'paper' AND g.name = TRIM(json_extract(r.value, '$.paper')))
            ELSE s.paper_id END,
       s.id, r.value
FROM print_split s, json_each(s.cal) r WHERE r.type = 'object' ORDER BY s.created_at, s.id, r.key;
INSERT INTO print_readings (owner_id, kind, paper_id, cutter_id, profile_id, record)
SELECT s.owner_id, 'cut', s.paper_id, s.cutter_id, s.id, r.value
FROM print_split s, json_each(s.cut) r WHERE r.type = 'object' ORDER BY s.created_at, s.id, r.key;

-- Each profile's numbers, with the gear they belong to. `same` compares them; `measured` is 0 for
-- one that was never set (all zero or empty, with no sheet behind it).
CREATE TABLE print_split_numbers (profile_id TEXT, owner_id TEXT, what TEXT, printer_id TEXT, paper_id TEXT, cutter_id TEXT, key TEXT, value TEXT, same TEXT, measured INTEGER);
INSERT INTO print_split_numbers
SELECT id, owner_id, 'cut_offset', '', '', cutter_id, mat, json_object('cutShiftX', x, 'cutShiftY', y), printf('%.6f|%.6f', x + 0.0, y + 0.0),
       x != 0 OR y != 0 OR EXISTS (SELECT 1 FROM print_readings r WHERE r.profile_id = q.id AND r.kind = 'cut' AND json_extract(r.record, '$.mat') = q.mat)
FROM (SELECT *, CASE WHEN json_type(s, '$.cutShiftX') IN ('integer', 'real') THEN json_extract(s, '$.cutShiftX') ELSE 0 END AS x,
                CASE WHEN json_type(s, '$.cutShiftY') IN ('integer', 'real') THEN json_extract(s, '$.cutShiftY') ELSE 0 END AS y
      FROM print_split WHERE cutter_id != '') q;
INSERT INTO print_split_numbers
SELECT id, owner_id, 'backs', printer_id, paper_id, '', flip || '/' || way, json_object('backRotate', r, 'backOffsetX', x, 'backOffsetY', y),
       printf('%.6f|%.6f|%.6f', r + 0.0, x + 0.0, y + 0.0),
       r != 0 OR x != 0 OR y != 0 OR EXISTS (
           SELECT 1 FROM print_readings l WHERE l.profile_id = q.id AND l.kind = 'back' AND l.paper_id = q.paper_id
             AND CASE WHEN COALESCE(json_type(l.record, '$.fed'), 'null') = 'null' THEN q.flip != 'hand-same'
                      ELSE json_extract(l.record, '$.fed.flip') = q.flip AND (json_type(l.record, '$.fed.landscape') = 'true') = (q.way = 'landscape') END)
FROM (SELECT *, CASE WHEN json_type(s, '$.backRotate') IN ('integer', 'real') THEN json_extract(s, '$.backRotate') ELSE 0 END AS r,
                CASE WHEN json_type(s, '$.backOffsetX') IN ('integer', 'real') THEN json_extract(s, '$.backOffsetX') ELSE 0 END AS x,
                CASE WHEN json_type(s, '$.backOffsetY') IN ('integer', 'real') THEN json_extract(s, '$.backOffsetY') ELSE 0 END AS y
      FROM print_split WHERE printer_id != '' AND paper_id != '') q;
INSERT INTO print_split_numbers
SELECT id, owner_id, 'colour', printer_id, paper_id, '', '', json_object('brightness', b, 'contrast', c, 'saturation', t, 'gamma', g),
       printf('%.6f|%.6f|%.6f|%.6f', b + 0.0, c + 0.0, t + 0.0, g + 0.0), b != 0 OR c != 0 OR t != 0 OR g != 1
FROM (SELECT *, CASE WHEN json_type(s, '$.brightness') IN ('integer', 'real') THEN json_extract(s, '$.brightness') ELSE 0 END AS b,
                CASE WHEN json_type(s, '$.contrast') IN ('integer', 'real') THEN json_extract(s, '$.contrast') ELSE 0 END AS c,
                CASE WHEN json_type(s, '$.saturation') IN ('integer', 'real') THEN json_extract(s, '$.saturation') ELSE 0 END AS t,
                CASE WHEN json_type(s, '$.gamma') IN ('integer', 'real') THEN json_extract(s, '$.gamma') ELSE 1 END AS g
      FROM print_split WHERE printer_id != '' AND paper_id != '');
INSERT INTO print_split_numbers
SELECT id, owner_id, 'cut_settings', '', paper_id, cutter_id, '', json_object('cutMaterial', m, 'cutDepth', d, 'cutForce', f, 'cutSpeed', v, 'cutPasses', n),
       json_array(m, printf('%.3f', d), printf('%.3f', f), printf('%.3f', v), printf('%.3f', n)), m != '' OR d IS NOT NULL OR f IS NOT NULL OR v IS NOT NULL OR n IS NOT NULL
FROM (SELECT *, CASE WHEN json_type(s, '$.cutMaterial') = 'text' THEN json_extract(s, '$.cutMaterial') ELSE '' END AS m,
                CASE WHEN json_type(s, '$.cutDepth') IN ('integer', 'real') THEN json_extract(s, '$.cutDepth') END AS d,
                CASE WHEN json_type(s, '$.cutForce') IN ('integer', 'real') THEN json_extract(s, '$.cutForce') END AS f,
                CASE WHEN json_type(s, '$.cutSpeed') IN ('integer', 'real') THEN json_extract(s, '$.cutSpeed') END AS v,
                CASE WHEN json_type(s, '$.cutPasses') IN ('integer', 'real') THEN json_extract(s, '$.cutPasses') END AS n
      FROM print_split WHERE paper_id != '' AND cutter_id != '');

-- Where the measured ones agree, the number is the gear's.
CREATE TABLE print_split_gear AS
SELECT owner_id, what, printer_id, paper_id, cutter_id, key, MIN(value) AS value, MIN(same) AS same
FROM print_split_numbers WHERE measured GROUP BY owner_id, what, printer_id, paper_id, cutter_id, key HAVING COUNT(DISTINCT same) = 1;
INSERT INTO print_numbers (owner_id, what, printer_id, paper_id, cutter_id, key, value, updated_at)
SELECT owner_id, what, printer_id, paper_id, cutter_id, key, value, strftime('%Y-%m-%dT%H:%M:%SZ', 'now') FROM print_split_gear;

UPDATE print_profiles SET
    printer_id = (SELECT printer_id FROM print_split s WHERE s.id = print_profiles.id),
    paper_id = (SELECT paper_id FROM print_split s WHERE s.id = print_profiles.id),
    cutter_id = (SELECT cutter_id FROM print_split s WHERE s.id = print_profiles.id),
    -- Measured, and another says otherwise; or never set, where the gear's number would move it.
    own = (SELECT json_group_object(n.what, 'ask') FROM print_split_numbers n
           LEFT JOIN print_split_gear g ON g.owner_id = n.owner_id AND g.what = n.what AND g.printer_id = n.printer_id
                AND g.paper_id = n.paper_id AND g.cutter_id = n.cutter_id AND g.key = n.key
           WHERE n.profile_id = print_profiles.id
             AND CASE WHEN n.measured THEN g.same IS NULL ELSE n.what != 'cut_offset' AND g.same IS NOT NULL AND g.same != n.same END);
-- The settings a profile holds are the numbers it uses: a never measured Cut offset is the cutter's now.
UPDATE print_profiles SET settings = (
    SELECT json_set(s.s, '$.cutShiftX', json_extract(g.value, '$.cutShiftX'), '$.cutShiftY', json_extract(g.value, '$.cutShiftY'))
    FROM print_split s JOIN print_split_numbers n ON n.profile_id = s.id
    JOIN print_split_gear g ON g.owner_id = n.owner_id AND g.what = n.what AND g.cutter_id = n.cutter_id AND g.key = n.key
    WHERE n.profile_id = print_profiles.id AND n.what = 'cut_offset')
WHERE id IN (
    SELECT n.profile_id FROM print_split_numbers n JOIN print_split_gear g ON g.owner_id = n.owner_id AND g.what = n.what AND g.cutter_id = n.cutter_id AND g.key = n.key
    WHERE n.what = 'cut_offset' AND NOT n.measured AND g.same != n.same);

DROP TABLE print_split_gear;
DROP TABLE print_split_numbers;
DROP TABLE print_split;
