/**
 * MigrationRehearsal — the cost model (single source of truth).
 *
 * EVERYTHING here is a static ESTIMATE. MigrationRehearsal never runs a database:
 * durations and lock windows are computed from per-row nanosecond constants and a
 * per-operation lock factor, scaled by the (optionally --scaled) production row
 * counts from tables.json. The constants are deliberately round — this is a
 * rehearsal for ordering and blast-radius decisions, not a benchmark.
 *
 * Cost model table (documented in docs/DOCS.md):
 *
 * | op                       | duration                          | lockFactor | locksWrites |
 * |--------------------------|-----------------------------------|------------|-------------|
 * | createTable              | 5 ms                              | 1.0        | no          |
 * | addColumn (w/ DEFAULT)   | 5 ms (PG11+ fast default)         | 1.0        | yes (brief) |
 * | addColumn (NOT NULL, no DEFAULT) | rows × 30 ns + 20 ms scan  | 1.0        | yes         |
 * | indexBuild               | rows × 120 ns + 50 ms base        | 1.0        | yes         |
 * | indexBuild CONCURRENTLY  | (rows × 120 ns + 50 ms) × 1.6     | 0.15       | no          |
 * | indexBuildGin            | rows × 400 ns                     | 1.0        | yes         |
 * | indexBuildGin CONCURRENTLY | (rows × 400 ns) × 1.6           | 0.15       | no          |
 * | typeChange (rewrite)     | rows × 200 ns                     | 1.0        | yes         |
 * | notNull (SET NOT NULL)   | rows × 30 ns + 20 ms scan         | 1.0        | yes         |
 * | foreignKey (NOT VALID)   | rows × 40 ns (validate phase)     | 0.15       | no (share)  |
 * | foreignKey (no NOT VALID)| rows × 40 ns                      | 1.0        | yes         |
 * | uniqueConstraint         | rows × 120 ns + 50 ms base        | 1.0        | yes         |
 * | dropColumn               | 5 ms (metadata-only, no rewrite)  | 1.0        | yes (brief) |
 * | dropTable                | 10 ms                             | 1.0        | yes         |
 * | other / unknown volume   | 5 ms flat fallback                | 1.0        | yes         |
 *
 * writeLockWindow = duration × lockFactor. All estimates are rounded to whole ms.
 */

import type { Statement, StatementOp } from "./types";

// ── type width ranking (exported — used for narrowing detection, M002) ──────

/** Width is only meaningful for comparisons; larger = wider. */
export const UNKNOWN_WIDTH = -1;

/**
 * Rank a SQL type by storage width. Returns UNKNOWN_WIDTH for types the model
 * does not know (narrowing checks are then skipped — never guessed).
 *
 * Implemented relations (per the documented model):
 *   text > varchar(n) > varchar(m<n) · bigint > integer > smallint ·
 *   numeric(10,2) > numeric(8,2) · double > float · jsonb == json (same width)
 */
export function typeWidth(rawType: string): number {
  const t = normalizeType(rawType);
  // exact-width families
  const varchar = /^varchar(?:ary)?\s*\(\s*(\d+)\s*\)$/.exec(t) ?? /^character\s+varying\s*\(\s*(\d+)\s*\)$/.exec(t);
  if (varchar) return Number(varchar[1]);
  const char = /^char(?:acter)?\s*\(\s*(\d+)\s*\)$/.exec(t);
  if (char) return Number(char[1]);
  const numeric = /^numeric(?:\s*\(\s*(\d+)\s*(?:,\s*\d+\s*)?\))?$/.exec(t);
  if (numeric) return numeric[1] !== undefined ? Number(numeric[1]) : 1000; // bare numeric: widest precision
  if (/^(big|bigserial|serial8)/.test(t)) return 900;
  if (/^(double|float8|precision)/.test(t)) return 800; // "double precision"
  if (/^(int|integer|serial|serial4|int4)/.test(t)) return 500;
  if (/^(float|float4|real)/.test(t)) return 400;
  if (/^(uuid)/.test(t)) return 300;
  if (/^(smallint|smallserial|serial2|int2)/.test(t)) return 200;
  if (/^(timestamptz|timestamp with time zone|timestamp)\b/.test(t)) return 60;
  if (/^(jsonb|json)/.test(t)) return 60; // jsonb/json treated as the SAME width — never "narrowing"
  if (/^(date)/.test(t)) return 40;
  if (/^(boolean|bool)/.test(t)) return 10;
  if (/^(text|string)/.test(t)) return 10000;
  // bare varchar/character varying = unlimited → text-width
  if (/^(varchar(?:ary)?|character varying)$/.test(t)) return 10000;
  return UNKNOWN_WIDTH;
}

/** Lowercase, collapse whitespace, strip array/[] suffix noise for width ranking. */
function normalizeType(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\[\s*\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Human comparison label for a type change, e.g. "varchar(64) → varchar(8)". */
export function typeChangeLabel(from: string, to: string): string {
  return `${from} → ${to}`;
}

// ── cost constants ───────────────────────────────────────────────────────────

export const NS_PER_MS = 1_000_000;

/** Per-row nanosecond costs. */
export const COST = {
  indexBuildRowNs: 120,
  indexBuildBaseMs: 50,
  ginRowNs: 400,
  typeRewriteRowNs: 200,
  notNullRowNs: 30,
  notNullBaseMs: 20,
  fkRowNs: 40,
} as const;

/** Flat metadata-op costs (ms). */
export const FLAT = {
  createTableMs: 5,
  addColumnMs: 5,
  dropColumnMs: 5,
  dropTableMs: 10,
  unknownMs: 5,
} as const;

/** Concurrent index builds take longer but only briefly block writes. */
export const CONCURRENT_DURATION_FACTOR = 1.6;
export const CONCURRENT_LOCK_FACTOR = 0.15;
/** VALIDATE CONSTRAINT phase takes a SHARE UPDATE EXCLUSIVE lock — brief. */
export const NOT_VALID_LOCK_FACTOR = 0.15;

/** Rows at/below which a row-scaled op cannot be estimated → flat fallback (also drives M008 context). */
export const UNKNOWN_ROWS_FLAT_MS = FLAT.unknownMs;

/** The 1M-row threshold used by M001/M003/M005. */
export const BIG_TABLE_ROWS = 1_000_000;

// ── per-statement estimate ───────────────────────────────────────────────────

export interface StatementCost {
  durationMs: number;
  lockFactor: number;
  locksWrites: boolean;
  rowsUsed: number | null;
  volumeUnknown: boolean;
}

/**
 * Estimate one statement at `rows` (already scaled) production rows for its
 * table. `rows === null` means the table is unknown to the manifest → flat
 * fallback estimate (and the step is flagged M008 by the rules engine).
 * Deterministic: same (statement, rows) ⇒ same numbers.
 */
export function estimateStatement(stmt: Statement, rows: number | null): StatementCost {
  const op: StatementOp = stmt.op;
  const hasRows = rows !== null && Number.isFinite(rows) && rows >= 0;
  const r = hasRows ? (rows as number) : 0;

  const rowCost = (nsPerRow: number, baseMs = 0): number => {
    if (!hasRows) return UNKNOWN_ROWS_FLAT_MS;
    return Math.round((r * nsPerRow) / NS_PER_MS) + baseMs;
  };

  switch (op) {
    case "createTable":
      return { durationMs: FLAT.createTableMs, lockFactor: 1, locksWrites: false, rowsUsed: null, volumeUnknown: false };
    case "addColumn":
      // NOT NULL without DEFAULT forces a full-table scan to validate → scan cost.
      if (stmt.notNull && !stmt.hasDefault) {
        return {
          durationMs: rowCost(COST.notNullRowNs, COST.notNullBaseMs),
          lockFactor: 1,
          locksWrites: true,
          rowsUsed: hasRows ? r : null,
          volumeUnknown: !hasRows,
        };
      }
      // PG11+ fast default: metadata-only.
      return { durationMs: FLAT.addColumnMs, lockFactor: 1, locksWrites: true, rowsUsed: null, volumeUnknown: false };
    case "notNull":
      // SET NOT NULL always scans to validate existing rows (ACCESS EXCLUSIVE during validate).
      return {
        durationMs: rowCost(COST.notNullRowNs, COST.notNullBaseMs),
        lockFactor: 1,
        locksWrites: true,
        rowsUsed: hasRows ? r : null,
        volumeUnknown: !hasRows,
      };
    case "indexBuild": {
      const base = rowCost(COST.indexBuildRowNs, COST.indexBuildBaseMs);
      if (stmt.concurrently) {
        return {
          durationMs: Math.round(base * CONCURRENT_DURATION_FACTOR),
          lockFactor: CONCURRENT_LOCK_FACTOR,
          locksWrites: false,
          rowsUsed: hasRows ? r : null,
          volumeUnknown: !hasRows,
        };
      }
      return { durationMs: base, lockFactor: 1, locksWrites: true, rowsUsed: hasRows ? r : null, volumeUnknown: !hasRows };
    }
    case "indexBuildGin": {
      const ginBase = rowCost(COST.ginRowNs);
      if (stmt.concurrently) {
        return {
          durationMs: Math.round(ginBase * CONCURRENT_DURATION_FACTOR),
          lockFactor: CONCURRENT_LOCK_FACTOR,
          locksWrites: false,
          rowsUsed: hasRows ? r : null,
          volumeUnknown: !hasRows,
        };
      }
      return {
        durationMs: ginBase,
        lockFactor: 1,
        locksWrites: true,
        rowsUsed: hasRows ? r : null,
        volumeUnknown: !hasRows,
      };
    }
    case "typeChange":
      return {
        durationMs: rowCost(COST.typeRewriteRowNs),
        lockFactor: 1,
        locksWrites: true,
        rowsUsed: hasRows ? r : null,
        volumeUnknown: !hasRows,
      };
    case "foreignKey":
      if (stmt.notValid) {
        // Split: ADD CONSTRAINT … NOT VALID is instant; the later VALIDATE CONSTRAINT
        // scans under a SHARE UPDATE EXCLUSIVE lock (writes continue).
        return {
          durationMs: rowCost(COST.fkRowNs),
          lockFactor: NOT_VALID_LOCK_FACTOR,
          locksWrites: false,
          rowsUsed: hasRows ? r : null,
          volumeUnknown: !hasRows,
        };
      }
      return {
        durationMs: rowCost(COST.fkRowNs),
        lockFactor: 1,
        locksWrites: true,
        rowsUsed: hasRows ? r : null,
        volumeUnknown: !hasRows,
      };
    case "uniqueConstraint":
      return {
        durationMs: rowCost(COST.indexBuildRowNs, COST.indexBuildBaseMs),
        lockFactor: 1,
        locksWrites: true,
        rowsUsed: hasRows ? r : null,
        volumeUnknown: !hasRows,
      };
    case "dropColumn":
      return { durationMs: FLAT.dropColumnMs, lockFactor: 1, locksWrites: true, rowsUsed: null, volumeUnknown: false };
    case "dropIndex":
      return { durationMs: UNKNOWN_ROWS_FLAT_MS, lockFactor: 1, locksWrites: true, rowsUsed: null, volumeUnknown: false };
    case "dropTable":
      return { durationMs: FLAT.dropTableMs, lockFactor: 1, locksWrites: true, rowsUsed: null, volumeUnknown: false };
    case "other":
    default:
      return { durationMs: UNKNOWN_ROWS_FLAT_MS, lockFactor: 1, locksWrites: true, rowsUsed: null, volumeUnknown: false };
  }
}

/** Ops that count as DDL for the M007 long-transaction rule. */
export const DDL_OPS: readonly StatementOp[] = [
  "createTable",
  "indexBuild",
  "indexBuildGin",
  "typeChange",
  "notNull",
  "addColumn",
  "dropColumn",
  "dropTable",
  "dropIndex",
  "foreignKey",
  "uniqueConstraint",
];

export function isDdlOp(op: StatementOp): boolean {
  return DDL_OPS.includes(op);
}

// ── formatting (every output is an ESTIMATE) ─────────────────────────────────

/**
 * Format an estimated duration: "1490ms" under 1s, "1.5s" under 60s,
 * "~2m 5s" at or above 60s. The "~" prefix marks long estimates as approximate.
 */
export function formatMs(ms: number): string {
  const m = Math.max(0, Math.round(ms));
  if (m < 1000) return `${m}ms`;
  if (m < 60_000) {
    const s = m / 1000;
    return `${s >= 10 ? Math.round(s) : Math.round(s * 10) / 10}s`;
  }
  const mins = Math.floor(m / 60_000);
  const secs = Math.round((m % 60_000) / 1000);
  return `~${mins}m ${secs}s`;
}

/** "~1.5s" — the tilde makes the estimate explicit in labels/UI. */
export function formatEst(ms: number): string {
  return `~${formatMs(ms)}`;
}

/** Decimal byte humanizer for estimated table sizes (rows × avgRowBytes). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u += 1;
  }
  return `${v >= 100 || u === 0 ? Math.round(v) : Math.round(v * 10) / 10} ${units[u]}`;
}

/** 12000000 → "12.0M" (display only). */
export function formatRows(rows: number | null): string {
  if (rows === null || !Number.isFinite(rows)) return "?";
  if (rows >= 1_000_000) return `${Math.round((rows / 1_000_000) * 10) / 10}M`;
  if (rows >= 1_000) return `${Math.round(rows / 1_000)}k`;
  return String(Math.round(rows));
}
