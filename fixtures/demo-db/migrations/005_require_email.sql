-- 005: SET NOT NULL on users.email — 8M rows validated under ACCESS EXCLUSIVE (M003, high).
ALTER TABLE users ALTER COLUMN email SET NOT NULL;
