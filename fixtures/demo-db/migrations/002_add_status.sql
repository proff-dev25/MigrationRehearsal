-- 002: clean — ADD COLUMN with DEFAULT + NOT NULL is a PG11+ "fast default"
-- (metadata-only, no full-table scan). MigrationRehearsal keeps this clean by design.
ALTER TABLE orders ADD COLUMN status varchar(20) DEFAULT 'new' NOT NULL;
