# MigrationRehearsal

![license](https://img.shields.io/badge/license-MIT-22d3ee)
![status](https://img.shields.io/badge/status-beta-orange)
![node](https://img.shields.io/badge/node-%3E%3E20-blue)
![bun](https://img.shields.io/badge/bun-tested-f472b6)
![golden](https://img.shields.io/badge/golden-7%20steps%20%C2%B7%207%20findings-22d3ee)

**A static migration rehearsal & downtime gate.** Current release: **v0.2.0** — new: volume sensitivity sweep + online-migration (OSC) playbook.

MigrationRehearsal walks your SQL migration steps against a prod-shape stats manifest (`tables.json`: per-table rows + avg row bytes), detects dangerous operations, estimates durations and write-lock windows at (optionally scaled) prod volume, rehearses rollbacks statically, and gates on a downtime budget — from one CLI and one web UI with full parity.

**It is a static simulator:** it parses migrations + manifest and estimates with a documented
cost model. It does **not** run `EXPLAIN`, connect to a database, or measure real I/O. Every
duration/lock number in every output is labelled **estimated**. The bundled fixture's
`tables.json` uses prod-scale **row counts for math** (e.g. events 40M rows) — that shapes
estimates only; **M004** (`destructive.drop`) is intentionally **not planted** (golden **M004: 0**).

## Why

Unrehearsed migrations are how teams discover a 40-minute table lock from their production terminal:

- `CREATE INDEX` without `CONCURRENTLY` on 12M rows → writes blocked for the whole build
- `varchar(64)` → `varchar(8)` → full rewrite under `ACCESS EXCLUSIVE` + data-loss risk
- `SET NOT NULL` with no `DEFAULT` → a full validation scan while holding the strongest lock
- `FOREIGN KEY` without `NOT VALID` → every existing row checked under a write lock
- no down migration → the rollback gets written during the incident
- 5 DDL statements in one transaction → every lock held until `COMMIT`
- a table missing from the manifest → blast radius unknowable

## 30-second quickstart

```bash
bun install
bun run cli -- rehearse fixtures/demo-db     # 7 steps · 7 findings: 1 critical / 3 high / 3 medium
bun run cli -- snapshot fixtures/demo-db     # validate tables.json + list the steps
bun run cli -- report fixtures/demo-db       # Markdown report on stdout
bun run cli -- gate fixtures/demo-db --max-lock-sec 30    # exit 1 — gate works
bun run cli -- sensitivity fixtures/demo-db --budget 1    # volume sweep · scaling cliff at 50 %
bun run cli -- osc fixtures/demo-db                       # online-migration playbook (Markdown)
bun run demo                                 # golden gate — rehearse + verify counts (exit 1 on mismatch)
PORT=3114 bun src/server/index.ts            # web UI → http://localhost:3114
```

## Golden numbers (bundled fixture, scale 1)

- **7 steps · 7 findings** — M001:1 · M002:1 · M003:1 · M004:0 · M005:1 · M006:1 · M007:1 · M008:1
- severity **1 critical / 3 high / 3 medium**
- worst estimated lock: **`004_narrow_code.sql` at 2400ms (~2.4s)** — the narrowing rewrite (200ns/row) out-costs the non-concurrent index build (120ns/row + 50ms) on the same 12M-row table
- per-step estimates (duration / lock window): 001 5ms/5ms · 002 5ms/5ms · 003 **1490ms**/1490ms · 004 **2400ms**/2400ms · 005 260ms/260ms · 006 480ms/480ms · 007 25ms/25ms — totals ~4.7s / ~4.7s
- rollback rehearsal: **6 plausible · 0 implausible · 1 absent** (`006_add_fk.sql` has no down)
- `gate --max-lock-sec 30` → **BLOCK** (M001/M002/M003/M006 survive an empty baseline)

## What you get

- **Snapshot** — `tables.json` validation + ordered step discovery (plain `NNN_name.sql` (+ `.down.sql`) **and** Prisma `<timestamp>_<name>/migration.sql` layouts)
- **Per-step estimated timeline** — duration + write-lock window per step from a documented cost model (see `docs/DOCS.md`), scaleable via `--scale 0.2`
- **Findings M001–M008** — stable ids (`Mxxx:<stepFile>`), severity-scored, each proven by the fixture
- **Rollback rehearsal** — absent / plausible / implausible verdicts with op-specific sanity checks
- **Downtime-budget gate** — `gate --max-lock-sec 30 --baseline <file>` (cronatlas baseline format) exits 1 on budget blowouts or surviving critical/high findings
- **Volume sensitivity sweep (v0.2.0)** — `sensitivity [dir] --volumes "20,50,100" --budget <sec>` re-rehearses at 1–6 volume percentages and finds the **scaling cliff**: the first volume whose worst estimated lock window exceeds the budget (per-step lock matrix included; informational, exit 0)
- **Online-migration playbook (v0.2.0)** — `osc [dir] [--out <file>]` renders deterministic, engine-specific recipes (CONCURRENTLY, expand-and-contract, NOT VALID → VALIDATE, split transactions) for every risky op, with concrete SQL and staging-first disclaimer
- **Web UI** — Dashboard (input card + stat tiles + manifest + risk cards), Timeline (hatched LOCK BAND bars), Risks, Gate, **Sensitivity (v0.2.0: volume sweep + OSC playbook card with ⧉ copy-as-markdown)**, History (last 8), Docs — no build step, no CDNs

## CLI

| Command | Flags | Exit codes |
| --- | --- | --- |
| `snapshot [dir]` | `--scale <n>` | 0 / 2 |
| `rehearse [dir]` | `--scale <n>`, `--json` | 0 / 2 |
| `report [dir]` | — | 0 / 2 |
| `gate [dir]` | `--max-lock-sec <s>` (default 30), `--baseline <file>` | 0 / 1 / 2 |
| `sensitivity [dir]` | `--volumes <list>` (default "20,50,100"), `--budget <sec>`, `--json` | 0 / 2 |
| `osc [dir]` | `--out <file>`, `--json` | 0 / 2 |
| `demo` | — | 0 |

`[dir]` accepts a wrapped folder (`migrations/` + `tables.json`) or the migrations folder itself (manifest in the dir or its parent). Relative paths resolve against the package root; absolute paths rehearse any folder on this machine.

## Analyze any migrations folder

The Dashboard input card (or `POST /api/rehearse {"path": "…", "scale": 0.2}`) points the UI at any migrations folder on this machine — the same deterministic engine the CLI runs. **Demo fixture** restores the bundled example at any time.

## Pro features

- **Rehearsal history** — the last 8 rehearsals (boot, demo, custom targets) with one-click reopen (`GET /api/history`)
- **Report export** — `⬇ JSON / ⬇ MD / ⬇ CSV` downloads (`GET /api/export?format=json|md|csv`; CSV is one row per step)
- **Timeline API** — `GET /api/timeline` precomputes bar + LOCK BAND fractions for the UI
- **Gate API** — `GET /api/gate?maxLockSec=30` returns the verdict as JSON (nothing exits server-side)
- **Sensitivity API (v0.2.0)** — `POST /api/sensitivity {volumes?, budget?, path?}` returns the volume sweep + scaling cliff as JSON (read-only, no history)
- **OSC API (v0.2.0)** — `GET /api/osc` returns the online-migration playbook for the current target as JSON (read-only, no history)

## Learn more

- Full documentation: [`docs/DOCS.md`](docs/DOCS.md) — cost-model table, parsers, manifest format, rules catalog with fix recipes, HTTP API table, UI guide, CLI⇄UI parity, limitations.
- The bundled fixture `fixtures/demo-db/` documents every planted bug and the exact expected numbers.
