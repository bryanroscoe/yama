-- Changes an assistant made to a print project's card lines (the MCP's remove_from_print_project),
-- by the op_id it sent, so a retry is answered with what the first call did instead of being
-- refused as out of date. `asked` is a digest of the changes asked for: the same op_id with other
-- changes is refused. Deleted with the project, and with the account.
CREATE TABLE print_project_ops (
    owner_id    TEXT NOT NULL REFERENCES users(id),
    op_id       TEXT NOT NULL,
    project_id  TEXT NOT NULL,
    asked       TEXT NOT NULL,
    version     INTEGER NOT NULL,
    summary     TEXT NOT NULL,
    applied_at  TEXT NOT NULL,
    PRIMARY KEY (owner_id, op_id)
);
CREATE INDEX print_project_ops_project ON print_project_ops (project_id);
