# MigrationRehearsal — a static migration rehearsal & downtime gate

> Never discover a 40-minute table lock from your production terminal. Point it at a migrations folder and a prod-shape stats manifest; it walks each migration step, detects dangerous operations, estimates durations and write-lock windows at (optionally scaled) prod volume, rehearses rollbacks statically, and gates on a downtime budget.

**This is a static rehearsal simulator.** It parses migration files and a stats manifest, then estimates with a documented cost model. It never contacts a database, never runs Docker, never executes your SQL. Every duration and lock window in every output is labelled **estimated** (`~` prefix or `estimated` badge) — the tool's honesty is a feature.

## 1. Why unrehearsed migrations hurt

Migrations are the only code that runs *once* against *all* of production, under *lock*. Nobody rehearses them, so the same incidents repeat forever:

| Failure mode | Typical symptom |
| --- | --- |
| `CREATE INDEX` without `CONCURRENTLY` on a big table | Every write to that table blocks for the whole build — minutes to hours |
| Column type narrowing (`varchar(64)` → `varchar(8)`) | Full table rewrite under `ACCESS EXCLUSIVE` + data that no longer fits |
| `SET NOT NULL` / `ADD COLUMN … NOT NULL` with no `DEFAULT` | A validation scan of every row while holding the strongest lock |
| `ADD CONSTRAINT … FOREIGN KEY` without `NOT VALID` | Every existing row checked against the parent table under a write lock |
| No down migration | The rollback is written during the incident, under pressure, untested |
| Five DDL statements in one `BEGIN…COMMIT` | Every lock held until `COMMIT` — blast radius = sum of the slowest statement |
| A table missing from the stats manifest | Blast radius unknowable — nobody can even estimate the damage |

Code review catches none of this reliably, because review sees SQL, not *volume*. MigrationRehearsal makes the volume visible: the same SQL rehearsed against your real row counts, with a per-step lock timeline and a gate that blocks the deploy.

## 2. Quickstart (30 seconds)

```bash
bun install
bun run cli -- snapshot fixtures/demo-db        # validate tables.json + list the 7 steps
bun run cli -- rehearse fixtures/demo-db        # per-step timeline + findings + estimates
bun run cli -- rehearse fixtures/demo-db --scale 0.2   # rehearsal at 20 % prod volume
bun run cli -- report fixtures/demo-db          # standalone Markdown report on stdout
bun run cli -- gate fixtures/demo-db --max-lock-sec 30    # exit 1 — the demo fixture blows the findings gate
bun run demo                                    # golden gate — exit 1 on mismatch
PORT=3114 bun src/server/index.ts               # web UI → http://localhost:3114
```

The bundled fixture is deliberately risky: **7 steps · 7 findings — 1 critical / 3 high / 3 medium**; worst estimated lock `~2.4s` on `004_narrow_code.sql`; `gate --max-lock-sec 30` **BLOCKS**.

## 3. What it is / what it is NOT

- ✅ Deterministic static analysis: same migrations + manifest + scale ⇒ same findings and estimates.
- ✅ A cost model with published constants (below) — good enough to *order* migrations and catch the 40-minute mistakes.
- ✅ A downtime-budget gate with cronatlas-style baselines.
- ❌ Not a query planner — it does not run `EXPLAIN`, measure I/O, or know your indexes/cache/hardware.
- ❌ Not a migration runner — it never executes anything against a database.
- ❌ Not a SQL parser with 100 % syntax coverage — exotic statements land in the `other` bucket and are estimated flat, never guessed.

## 4. How to run — CLI reference

Paths: all tool-owned paths resolve via `import.meta.url` (never `process.cwd()`); relative arguments resolve against the MigrationRehearsal package directory, absolute paths rehearse any migrations folder on this machine.

| Command | Flags | What it does | Exit codes |
| --- | --- | --- | --- |
| `migrationrehearsal snapshot [dir]` | `--scale <n>` (default 1) | Validate `tables.json` + list discovered steps (order, layout, statements, ops, tables, down ✓/✗). No findings. | 0, 2 |
| `migrationrehearsal rehearse [dir]` | `--scale <n>`, `--json` | Full rehearsal: summary, manifest, per-step estimate table, rollback table, findings + details, vertical ▇/▓ timeline | 0, 2 |
| `migrationrehearsal report [dir]` | — | The rehearsal as a standalone Markdown document on stdout | 0, 2 |
| `migrationrehearsal gate [dir]` | `--max-lock-sec <s>` (default 30), `--baseline <file>` | Exit **1** when any step's estimated write-lock window exceeds the budget or any critical/high finding survives the baseline | 0, 1, 2 |
| `migrationrehearsal sensitivity [dir]` | `--volumes <list>` (default "20,50,100"), `--budget <sec>`, `--json` | Re-rehearse at several volume percentages (1–6 integers, 5–100) and compare per-step estimated lock windows against the budget: per-volume summary table, per-step lock matrix, scaling cliff. Informational — always exit 0 | 0, 2 |
| `migrationrehearsal osc [dir]` | `--out <file>`, `--json` | Render the online-migration (OSC) playbook for the risky operations as Markdown on stdout (or `--out`): per-step recipes (CONCURRENTLY / expand-and-contract / NOT VALID / split-transaction) with concrete SQL + notes | 0, 2 |
| `migrationrehearsal demo` | — | Rehearse the bundled fixture, verify the golden counts (includes informational gate preview); exit 1 on golden mismatch | 0, 1 |

Exit codes: **0** clean / within budget · **1** gate failed or demo golden mismatch · **2** usage error (bad dir, bad scale, bad baseline).

`[dir]` accepts either a **wrapped** folder (`<dir>/migrations/` + `<dir>/tables.json` — the fixture's shape) or the migrations directory itself (manifest looked up in the dir, then its parent).

`--scale 0.2` multiplies every row count: the rehearsal runs at 20 % volume. Thresholds (1M rows) apply to the scaled counts, so findings are stable across scales.

Baselines use the cronatlas format — a JSON array of finding ids or `{"ids":[…]}`. Ids are `Mxxx:<stepFile>`, stable per rule per step.

## 5. How it works

```
 ┌──────────────────────── inputs ────────────────────────┐
 │ migrations dir: NNN_name.sql (+ NNN_name.down.sql)     │
 │   or prisma layout: <ts>_<name>/migration.sql (+down)  │
 │ tables.json: { tables: { <name>: { rows, avgRowBytes }}}│
 │ --scale: multiply every row count                      │
 └──────────────────────────┬─────────────────────────────┘
                            ▼
   parse.ts — tolerant regex-level statements (comment stripping,
   string-aware `;` splitting), op recognition, step discovery,
   manifest loading/validation
                            ▼
   schema tracker — CREATE TABLE / ADD COLUMN / ALTER TYPE / DROP…
   tracked across ordered steps so NARROWING can be proven (M002)
                            ▼
   costs.ts — documented cost model → per-statement duration +
   lock factor → per-step estimate (durationMs, lockWindowMs, locksWrites)
                            ▼
   rules.ts — M001–M008, stable ids Mxxx:<stepFile>, one finding per rule/step
                            ▼
   rehearse.ts — ordered walk, rollback rehearsal (static sanity checks), gate
                            ▼
   RehearsalReport { meta, manifest, steps[], findings[], stats, totals, rollback }
        ┌───────────────────┴───────────────────┐
        ▼                                       ▼
  CLI (tables / bars / JSON / gate)     Express server → web UI
```

### Parsers (engine/parse.ts — tolerant, documented limits)

Recognized statement shapes (case-insensitive, `;`-split, `--` and `/* */` comments stripped, string-aware):

| Shape | Recognized as |
| --- | --- |
| `CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] <name> ON <table> (…) [USING gin\|gist…]` | `indexBuild` / `indexBuildGin` (+ `concurrently`, `unique`) |
| `ALTER TABLE <t> ALTER [COLUMN] <c> TYPE <type> [USING …]` (Postgres) | `typeChange` |
| `ALTER TABLE <t> MODIFY [COLUMN] <c> <type> …` (MySQL) | `typeChange` |
| `ALTER TABLE <t> ALTER [COLUMN] <c> SET NOT NULL` | `notNull` |
| `ALTER TABLE <t> ADD [COLUMN] [IF NOT EXISTS] <c> <type> [NOT NULL] [DEFAULT …]` | `addColumn` (+ notNull/hasDefault flags) |
| `ALTER TABLE <t> ADD CONSTRAINT <n> FOREIGN KEY (…) REFERENCES <t2> [NOT VALID]` | `foreignKey` |
| `ALTER TABLE <t> ADD CONSTRAINT <n> UNIQUE (…)` / `ADD [UNIQUE] INDEX …` (MySQL) | `uniqueConstraint` / `indexBuild` |
| `ALTER TABLE <t> DROP [COLUMN] <c>` | `dropColumn` |
| `DROP TABLE [IF EXISTS] <a, b, …> [CASCADE]` | `dropTable` (fans out per table) |
| `DROP INDEX [CONCURRENTLY] [IF EXISTS] <name> [ON <t>]` | `dropIndex` |
| `CREATE [TEMP…] TABLE [IF NOT EXISTS] <t> (…)` | `createTable` (+ best-effort column types for the schema tracker) |
| `BEGIN;` / `START TRANSACTION;` / `COMMIT;` | transaction markers (DDL counted per block for M007) |
| anything else | `other` — estimated flat 5ms, never guessed |

**Limits (by design):** regex-level, not an AST — no CTE/`DO $$`/procedural parsing; statements with unrecognized shapes contribute a flat 5ms and can fire M008 only via recognized tables; MySQL and Postgres styles are both accepted; schema-qualified names keep their table component.

### Stats manifest (`tables.json`)

Looked up in the target dir, then (for the wrapped layout) beside `migrations/`, then the parent dir:

```json
{
  "tables": {
    "orders": { "rows": 12000000, "avgRowBytes": 180 },
    "users":  { "rows": 8000000,  "avgRowBytes": 220 }
  }
}
```

- `rows` is the production row count (required, number ≥ 0); `avgRowBytes` is optional (default 0) and only feeds the human-readable estimated table size.
- A missing manifest is not an error: every touched table then trips **M008** and all volume-based estimates fall back to a flat 5ms.
- Estimates use `rows × scale`, rounded after scaling.

### Type width ranking (engine/costs.ts)

Used to prove narrowing (M002). Exported as `typeWidth()`:

| Relation | Constants |
| --- | --- |
| `text` > `varchar(n)` > `varchar(m<n)` | text 10000 · varchar(n) = n |
| `bigint` > `integer` > `smallint` | 900 · 500 · 200 |
| `numeric(10,2)` > `numeric(8,2)` | numeric(p) = p (bare numeric = widest) |
| `double` > `float` | 800 · 400 |
| `jsonb` == `json` | both 60 — never “narrowing” between them |
| unknown types | `UNKNOWN_WIDTH` (-1) → narrowing check skipped, never guessed |

### Cost model (engine/costs.ts — single source, table below)

| op | duration | lockFactor | locksWrites |
| --- | --- | --- | --- |
| `createTable` | 5 ms | 1.0 | no (brand-new object) |
| `addColumn` with `DEFAULT` | 5 ms (PG11+ fast default) | 1.0 | yes (brief) |
| `addColumn` `NOT NULL` no `DEFAULT` / `SET NOT NULL` | rows × 30 ns + 20 ms | 1.0 | yes |
| `indexBuild` | rows × 120 ns + 50 ms | 1.0 | yes |
| `indexBuild CONCURRENTLY` | (rows × 120 ns + 50 ms) × **1.6** | 0.15 | no (brief locks) |
| `indexBuildGin` | rows × 400 ns | 1.0 | yes |
| `indexBuildGin CONCURRENTLY` | (rows × 400 ns) × **1.6** | 0.15 | no (brief locks) |
| `typeChange` (narrowing/widening rewrite) | rows × 200 ns | 1.0 | yes |
| `foreignKey` without `NOT VALID` | rows × 40 ns | 1.0 | yes |
| `foreignKey` with `NOT VALID` | rows × 40 ns (validate phase) | 0.15 | no (share lock) |
| `uniqueConstraint` | rows × 120 ns + 50 ms | 1.0 | yes |
| `dropColumn` | 5 ms (metadata-only, no rewrite) | 1.0 | yes (brief) |
| `dropTable` | 10 ms | 1.0 | yes |
| `dropIndex` / `other` / unknown volume | 5 ms flat | 1.0 | yes |

- `writeLockWindow = duration × lockFactor`, per statement; a step's window is the sum (statements run sequentially).
- Unknown volume (table absent from the manifest) → flat 5ms fallback + M008.
- Every number is rounded to whole ms and rendered via `formatMs` / `formatEst`: `1490ms` → `1.5s`, `≥60s` → `~2m 5s`. The `~` marks long estimates as approximate.

### Rollback rehearsal (static)

For each step: **absent** (no down file → M006), or sanity-checked as **plausible / implausible**:

- down mentions the same table(s) as the up step, **or** an op-specific reversal matched;
- `CREATE INDEX <n>` → down should `DROP INDEX <n>`;
- `ADD COLUMN <c>` → down should `DROP COLUMN <c>` (or drop the table);
- narrowing type change → down should restore a type at least as wide as the original (heuristic, via the schema tracker);
- `CREATE TABLE <t>` → down should `DROP TABLE <t>`;
- `SET NOT NULL` → down should `DROP NOT NULL`.

Down files are sanity-checked, **not rule-audited** — findings never come from down SQL (a rollback is *supposed* to drop things).

### The gate

`gate --max-lock-sec 30` **exits 1** when either:

1. any step's estimated write-lock window exceeds `maxLockSec × 1000` ms, or
2. any critical/high finding is not in the baseline (`--baseline <file>`, cronatlas format).

`--baseline` supports incremental adoption: write once with the ids you accept, commit it, and the gate only blocks *new* rot. The server's `/api/gate` returns the same verdict as JSON without exiting anything.

## 6. HTTP API (default port 3114)

| Method | Path | Response |
| --- | --- | --- |
| GET | `/api/health` | `{ok, name: "migrationrehearsal", version, uptimeSec, stepsRehearsed, worstLockSec, rehearsedAt}` |
| GET | `/api/report` | The last `RehearsalReport` JSON (boot rehearses the bundled fixture) |
| POST | `/api/rehearse` | `{path?, scale?}` → rehearse any migrations folder (relative paths resolve against the package root; must be a directory) and return the fresh report. Bad path/scale → 400 with an actionable message |
| POST | `/api/reset` | Back to the bundled demo fixture (scale 1) |
| GET | `/api/gate?maxLockSec=30` | Gate verdict JSON — `{verdict: "pass"\|"block", budgetMs, worstLockMs, reasons[], offendingSteps[], offendingFindings[]}`; nothing exits server-side |
| GET | `/api/timeline` | Step timeline data with precomputed bar fractions: `{steps: [{step, durationMs, lockWindowMs, barFrac, lockFrac, label, …}], totals}` |
| POST | `/api/sensitivity` | `{path?, volumes?, budget?}` → volume sensitivity sweep: re-rehearses the target at each volume pct (`rehearse(dir, pct/100)`) and returns `{volumes: [{scalePct, totalDurationMs, maxLockMs, stepsOverBudget[], gateWouldFail}], perStep[], cliffPct, budgetSec, note}`. `volumes` accepts an array or comma string (1–6 integers, 5–100); `budget` is seconds 1–3600. Bad input → 400 with an actionable message. Read-only — records no history |
| GET | `/api/osc` | Online-migration playbook for the CURRENT target: `{steps: [{step, ops, recipes: [{op, title, engine, sql[], notes[]}], basedOnFindings[]}], disclaimer}` — deterministic from the report. Read-only — records no history |
| GET | `/api/history` | Last 8 rehearsals, newest first (`{entries: [{id, at, target, scale, summary, report}]}`) |
| GET | `/api/export?format=json\|md\|csv` | Download the current report (csv = one row per step) |
| GET | `/api/docs` | `{markdown, html}` — this document rendered |
| GET | `/` | The web UI (`__XT_PORT__` replaced with the real port, exactly once) |
| * | unknown `/api/*` | JSON 404 with a hint |

HTML and API responses carry `Cache-Control: no-store`. The port comes from `process.env.PORT` and defaults to **3114**.

## 7. Web UI guide

Seven tabs, vanilla JS, no build step, no CDN:

- **Dashboard** — the *Rehearse a migrations folder* input card (path + volume scale select 100 %/50 %/20 % + **Rehearse** + **Demo fixture**), four stat tiles (steps · findings by severity · worst estimated lock · gate verdict), the stats-manifest table, and risk cards per step (code chip, severity color, statement excerpt, fix recipe, per-step estimate + down verdict), plus `⬇ JSON / ⬇ MD / ⬇ CSV` export buttons.
- **Timeline** (the showpiece) — a vertical step list where each step renders a horizontal bar: cyan run-time segment + a **hatched red LOCK BAND** proportional to the estimated write-lock window, labelled `~2.4s · locks writes ~2.4s` with `estimated` badges, op/table/rows metadata and the worst-lock step highlighted.
- **Risks** — severity filter chips and one card per finding (severity-tinted, statement, evidence, fix).
- **Gate** — budget input (seconds) + **Run gate** → pass/block verdict banner + one card per reason (lock window over budget, surviving critical/high finding).
- **Sensitivity** — a volume sweep control card (volumes text input, default `20,50,100`, budget seconds, default 30, **Run analysis**) → three stat tiles (scaling cliff · worst lock @ max volume · steps over budget), per-volume summary chips, the per-step estimated lock matrix (one column per volume, red `OVER` badges + ⚑ cliff markers), the honest cost-model note — plus the **online-migration playbook card**: per-step recipe groups (op title, engine chip, fenced SQL block, notes) with a `⧉ Copy playbook (markdown)` button (lazy-loaded from `GET /api/osc`; copy builds the markdown locally).
- **History** — the last 8 rehearsals (target, scale, time, summary); click to reopen the full report.
- **Docs** — this file, rendered by the dependency-free Markdown renderer.

Every fetch goes through the `XTransformPort` helper (`?XTransformPort=<port>` on every request); skeletons show while loading; toasts confirm actions; an `⚠ API unreachable` banner appears when the server is down.

## 8. CLI ⇄ UI parity

| Data | CLI surface | UI surface | Same source |
| --- | --- | --- | --- |
| Manifest + steps | `snapshot` | Dashboard manifest table | `rehearse()` |
| Per-step estimates | `rehearse` table / timeline bars | Timeline tab bars | `buildTimeline()` |
| Findings | `rehearse` findings + details | Dashboard risk cards + Risks tab | `findings[]` |
| Rollback verdicts | `rehearse` rollback table | per-step `down:` chips | `checkRollback()` |
| Gate | `gate` (exit 1/0) | Gate tab verdict banner | `runGate()` |
| Volume sensitivity sweep | `sensitivity` (per-volume table + lock matrix + cliff line) | Sensitivity tab stat tiles + chips + lock matrix | `sensitivity()` |
| OSC playbook | `osc` (Markdown / `--out file`) | Sensitivity tab playbook card + ⧉ copy (markdown) | `oscPlaybook()` |
| Scale rehearsal | `--scale 0.2` | scale select (100 %/50 %/20 %) | `parseScale()` |
| JSON report | `rehearse --json` | `GET /api/report` | same JSON |
| Docs | `docs/DOCS.md` | Docs tab | same file via `/api/docs` |

## 9. Rules reference (M001–M008)

| Code | Severity | Catches | Fix recipe | Proven by (fixture) |
| --- | --- | --- | --- | --- |
| M001 `index.not-concurrent` | critical | `CREATE INDEX` without `CONCURRENTLY` on a table with ≥ 1,000,000 (scaled) rows — blocks writes for the whole build | `CREATE INDEX CONCURRENTLY` (≈1.6× longer, never blocks writes) or a declared maintenance window | `003_add_items_index.sql` (12M rows) |
| M002 `column.type-narrowing` | high | Type change to a **narrower** type — full rewrite + potential data loss (`varchar(64)` → `varchar(8)`) | Verify max length fits, widen instead, or accept the rewrite in a window | `004_narrow_code.sql` |
| M003 `column.not-null-no-default` | high | `SET NOT NULL` / `ADD COLUMN … NOT NULL` without `DEFAULT` on ≥ 1M rows — full scan under `ACCESS EXCLUSIVE` | Backfill in batches, add `NOT VALID`, then `VALIDATE`; or add a `DEFAULT` (fast default) | `005_require_email.sql` (8M rows) |
| M004 `destructive.drop` | high | `DROP TABLE` / `DROP COLUMN` — blast radius = the table + any later step still referencing it (dependents noted in evidence) | Expand-then-contract across releases; never drop in the same deploy | (intentionally silent in the fixture — golden M004: 0) |
| M005 `fk.not-valid-missing` | medium | `ADD CONSTRAINT … FOREIGN KEY` without `NOT VALID` on ≥ 1M rows — scan + write lock | `NOT VALID` now, `VALIDATE CONSTRAINT` later (share lock) | `006_add_fk.sql` (12M rows) |
| M006 `rollback.missing-down` | high | Step has no `.down.sql` / `down.sql` — most rollbacks don't exist when you need them | Write the down migration in the same PR; rehearse before merge | `006_add_fk.sql` |
| M007 `ddl.long-transaction` | medium | ≥ 5 DDL statements inside one `BEGIN…COMMIT` — every lock held until commit | One DDL statement per step, or several commits | `007_touch_archives.sql` (5 DDL) |
| M008 `stats.unknown-table` | medium | Step touches a table absent from `tables.json` — blast radius unknowable, estimates fall back to 5ms | Add the table's rows/avgRowBytes to the manifest and rehearse again | `007_touch_archives.sql` (`archives`) |

One finding per (rule, step) max; id = `Mxxx:<stepFile>`; `docsAnchor` links to this section.

## 10. Golden numbers (bundled fixture, scale 1)

| Metric | Value |
| --- | --- |
| Steps | **7** |
| Findings | **7** (M001:1 · M002:1 · M003:1 · M004:0 · M005:1 · M006:1 · M007:1 · M008:1) |
| Severity | critical 1 · high 3 · medium 3 · low 0 · info 0 |
| Worst estimated lock | **`004_narrow_code.sql` at 2400ms (~2.4s)** |
| Step estimates (duration / lock window) | 001: 5ms/5ms · 002: 5ms/5ms · 003: 1490ms/1490ms · 004: 2400ms/2400ms · 005: 260ms/260ms · 006: 480ms/480ms · 007: 25ms/25ms |
| Totals (estimated) | duration ~4.7s · write-lock ~4.7s |
| Rollback | plausible 6 · implausible 0 · absent 1 (`006`) |
| Gate at 30s budget | **BLOCK** (M001/M002/M003/M006 not baselined; every lock window individually under 30s) |

`bun run demo` verifies all of the above against the engine's real output. (Note the arithmetic: the rewrite cost of the narrowing — 200ns/row on 12M rows — out-costs the non-concurrent index build — 120ns/row + 50ms — so the **worst** estimated lock window is step 004, not 003.)

## 11. How it helps developers

1. **Before merging a migration** — `migrationrehearsal gate migrations --max-lock-sec 30` in CI. The first run tells you the deploy will hold a 2.4s write lock on `orders` and that step 6 has no rollback. Fix it while it's cheap: `CONCURRENTLY`, `NOT VALID`, batched backfill.
2. **Planning a maintenance window** — the Timeline tab shows which step dominates. With `--scale 0.2` you can sanity-check that estimates scale the way you expect before betting the window on them.
3. **Onboarding onto an old codebase** — `rehearse` the existing migrations folder: the M006/M008 counts alone tell you how much of the history is unrecoverable and unmeasured.

## 12. Limitations & roadmap

- Estimates are **linear in rows** with fixed constants — no B-tree depth, WAL, replication lag, cache or hardware modeling. They are ordering-grade, not SLA-grade.
- Narrowing detection depends on the schema tracker: a type change on a table never created/altered within the migration set has no known previous width and is skipped (never guessed).
- Regex-level parsing (no AST): exotic DDL lands in `other` (flat 5ms). CTEs and procedural bodies are not parsed.
- The gate's lock metric is per-step and additive within a step; it does not simulate concurrent traffic during the window.
- Roadmap: per-dialect constant packs (MySQL/Postgres), statement graph for cross-step dependency ordering, baseline diffing per branch, `--out` for reports.

## 13. FAQ

**Does it run my migrations?** Never. It reads SQL files and a JSON manifest. The only `eval`-free, dependency-free risk is a regex.

**Where do the constants come from?** Published, round numbers chosen for ordering-grade fidelity (see the cost-model table). They are intentionally conservative and easy to reason about — the tool optimizes for *finding the 40-minute mistakes*, not for predicting the 2.4-second window to the millisecond.

**Why is `002_add_status.sql` clean?** `ADD COLUMN … DEFAULT 'new' NOT NULL` carries a DEFAULT: PostgreSQL 11+ stores a *fast default* and skips both the scan and the rewrite. The fixture keeps it clean deliberately — M003 fires only for NOT NULL *without* DEFAULT (and `SET NOT NULL`, which has no DEFAULT concept).

**Why does the worst estimated lock belong to 004 and not 003?** The cost model prices rewrites at 200ns/row and index builds at 120ns/row (+50ms). On the same 12M-row table, 2400ms > 1490ms. The index build is the more *famous* incident; the rewrite is the more *expensive* one here.

**Windows/Mac?** Yes — pure Node ≥ 20, no native deps, no database drivers.

## What's new in v0.2.0

Everything below is **additive** — the M-rules, cost model, gate and the demo golden are untouched.

- **Volume sensitivity sweep** — `migrationrehearsal sensitivity [dir] --volumes "20,50,100" [--budget <sec>] [--json]` re-runs the static rehearsal at 1–6 volume percentages (5–100, deduped, sorted) and compares the per-step estimated lock windows against the budget: per-volume summary table (total estimated duration · worst lock · steps over budget), the per-step lock matrix (one column per volume, with the per-step cliff), and the **scaling cliff** line — the first volume whose worst estimated lock window exceeds the budget. Informational: always exit 0. Engine module: `src/engine/sensitivity.ts` (`parseVolumes`, `sensitivity`); the note says it plainly: *the cost model is linear in rows — numbers are estimates*.
- **Online-migration (OSC) playbook** — `migrationrehearsal osc [dir] [--out <file>] [--json]` turns a report into deterministic, engine-specific recipes for the risky ops: non-concurrent index builds → `CREATE INDEX CONCURRENTLY` / `ALGORITHM=INPLACE, LOCK=NONE` (+ gh-ost / pt-osc notes), type changes → expand-and-contract with a batched backfill and rename swap, `SET NOT NULL` → `CHECK … NOT VALID` → `VALIDATE CONSTRAINT` → metadata-only `SET NOT NULL`, un-validated foreign keys → `NOT VALID` + `VALIDATE CONSTRAINT`, long DDL transactions → one statement per transaction. Recipes carry the real table/column/index/constraint names (recovered with the same tolerant recognizer) and the step's finding ids as `basedOnFindings`. Markdown on stdout or `--out <file>`; ends with the disclaimer: *Generic online-migration templates — validate on staging against your engine version.*
- **HTTP API** — `POST /api/sensitivity` (`{path?, volumes?, budget?}`, 400 on bad volumes/budget) and `GET /api/osc`; both read-only (no history entries), both adopt/serve the **current** target exactly like `/api/rehearse` and `/api/timeline` do. The `/api/*` 404 hint lists both.
- **Web UI** — new **Sensitivity** tab (after Gate): control card (volumes input pre-filled `20,50,100`, budget seconds default 30, **Run analysis**), three stat tiles (scaling cliff · worst lock @ max volume · steps over budget), per-volume summary chips, the per-step lock matrix with red `OVER` badges + ⚑ cliff markers, the note — and the OSC playbook card with per-step recipe groups (engine chip + fenced SQL + notes) and a `⧉ Copy playbook (markdown)` button. Version badge/footer bumped to **v0.2.0**.
