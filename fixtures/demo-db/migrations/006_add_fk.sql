-- 006: FK added WITHOUT NOT VALID → full scan of orders under a write lock (M005, medium).
-- Deliberately NO down file → M006 (high): the rollback does not exist.
ALTER TABLE orders ADD CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users (id);
