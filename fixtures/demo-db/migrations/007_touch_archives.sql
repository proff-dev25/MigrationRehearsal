-- 007: five DDL statements inside ONE transaction (M007, medium) touching `archives`,
-- a table missing from tables.json (M008, medium) — blast radius unknowable.
BEGIN;
CREATE INDEX idx_archives_key ON archives (archive_key);
ALTER TABLE archives ADD COLUMN purged_at timestamptz;
ALTER TABLE archives ADD COLUMN purge_reason varchar(200);
CREATE INDEX idx_archives_purged ON archives (purged_at);
ALTER TABLE events ADD COLUMN archived_at timestamptz;
COMMIT;
