DROP INDEX idx_archives_purged;
DROP INDEX idx_archives_key;
ALTER TABLE events DROP COLUMN archived_at;
ALTER TABLE archives DROP COLUMN purge_reason;
ALTER TABLE archives DROP COLUMN purged_at;
