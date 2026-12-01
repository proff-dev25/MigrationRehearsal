-- 004: narrowing varchar(64) → varchar(8) on 12M rows: full table rewrite under
-- ACCESS EXCLUSIVE + potential data loss (M002, high). Down restores the wide type.
ALTER TABLE orders ALTER COLUMN code TYPE varchar(8);
