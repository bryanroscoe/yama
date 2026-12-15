-- Speed up reading an account's recent collection ops (GET /api/collection/recent).
CREATE INDEX IF NOT EXISTS applied_ops_owner_at
ON applied_ops(owner_id, applied_at)
WHERE kind IN ('add', 'adjust', 'update', 'remove');
