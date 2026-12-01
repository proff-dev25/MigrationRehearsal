# demo-db — the deliberately risky migration fixture

A deterministic rehearsal fixture: a prod-shape stats manifest plus 7 ordered SQL
migration steps that each prove exactly one rule of the M001–M008 catalog
(two steps prove two). Point MigrationRehearsal at this folder —
`migrationrehearsal rehearse fixtures/demo-db` — and the golden outcome below is
what the engine must produce. `bun run demo` verifies it automatically.

## Layout

```
demo-db/
├── tables.json          # prod shape: orders 12M rows / 180B, users 8M / 220B, events 40M / 64B
└── migrations/          # plain SQL layout: NNN_name.sql + optional NNN_name.down.sql
```

`archives` is intentionally ABSENT from `tables.json` — that is what drives M008.

## Planted bugs (step → expected rules + estimated cost-model numbers at scale 1)

| Step | SQL | Expected findings | Estimated duration / lock window (scale 1) | Down verdict |
| --- | --- | --- | --- | --- |
| `001_create_orders.sql` (+down) | `CREATE TABLE orders (… code varchar(64) …)` | — (clean; metadata-only on a brand-new table) | 5ms / 5ms (locks writes: no) | plausible (`DROP TABLE orders`) |
| `002_add_status.sql` (+down) | `ADD COLUMN status varchar(20) DEFAULT 'new' NOT NULL` | — (DEFAULT present → PG11+ fast default, deliberately clean) | 5ms / 5ms | plausible (`DROP COLUMN status`) |
| `003_add_items_index.sql` (+down) | `CREATE INDEX idx_orders_items ON orders (items_count)` — no CONCURRENTLY | **M001 critical** (12M rows) | 12M × 120ns + 50ms = **1490ms / 1490ms** | plausible (`DROP INDEX idx_orders_items`) |
| `004_narrow_code.sql` (+down) | `ALTER COLUMN code TYPE varchar(8)` (tracked from `varchar(64)` in 001) | **M002 high** (narrowing + full rewrite) | 12M × 200ns = **2400ms / 2400ms — worst estimated lock** | plausible (restores `varchar(64)`) |
| `005_require_email.sql` (+down) | `ALTER TABLE users ALTER COLUMN email SET NOT NULL` | **M003 high** (8M rows, no DEFAULT concept for SET NOT NULL) | 8M × 30ns + 20ms = 260ms / 260ms | plausible (`DROP NOT NULL`) |
| `006_add_fk.sql` (NO down) | `ADD CONSTRAINT fk_orders_user FOREIGN KEY …` — no NOT VALID | **M005 medium** + **M006 high** | 12M × 40ns = 480ms / 480ms | **absent** |
| `007_touch_archives.sql` (+down) | `BEGIN;` 5 DDL statements `COMMIT;` touching `archives` (not in manifest) + `events` | **M007 medium** (5 DDL in one txn) + **M008 medium** (`archives` unknown) | 5 × 5ms = 25ms / 25ms | plausible (drops both indexes + all 3 columns) |

## Golden outcome (scale 1)

- **steps: 7**
- **findings: 7** — M001:1, M002:1, M003:1, M004:0, M005:1, M006:1, M007:1, M008:1
- severity: **1 critical / 3 high / 3 medium**
- worst estimated lock: **`004_narrow_code.sql` at 2400ms (~2.4s)** — the type
  rewrite (200ns/row) out-costs the index build (120ns/row) on the same 12M-row table
- rollback rehearsal: **6 plausible · 0 implausible · 1 absent** (`006` has no down)
- gate at `--max-lock-sec 30` with an empty baseline: **BLOCK** (4 critical/high findings;
  all lock windows are individually under 30s)

All numbers are cost-model **estimates** — never measurements. M004 (destructive
drop) is intentionally silent here: no up step drops anything, which is exactly
the golden `M004: 0`.
