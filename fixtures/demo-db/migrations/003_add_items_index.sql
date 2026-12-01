-- 003: the classic 3am incident — a plain CREATE INDEX on 12M rows.
-- Every write to orders is blocked for the whole build (M001, critical).
CREATE INDEX idx_orders_items ON orders (items_count);
