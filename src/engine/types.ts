/**
 * MigrationRehearsal — shared types for the rehearsal engine.
 * Everything the parsers, cost model, rules, reporter, CLI and server exchange lives here.
 *
 * MigrationRehearsal is a STATIC rehearsal simulator: it parses migration files and a
 * stats manifest, then estimates durations and lock windows with a documented cost model.
 * It never touches a real database. Every duration/lock number in every output is an
 * ESTIMATE — labelled "estimated" or prefixed "~" everywhere it appears.
 */

export type Severity = "critical" | "high" | "medium" | "low" | "info";

export const SEVERITY_ORDER: readonly Severity[] = ["critical", "high", "medium", "low", "info"] as const;

/** Lower rank = worse severity. Deterministic ordering helper. */
export function severityRank(sev: Severity): number {
  return SEVERITY_ORDER.indexOf(sev);
}

export function isSeverity(v: string): v is Severity {
  return (SEVERITY_ORDER as readonly string[]).includes(v);
}

// ── stats manifest (tables.json) ─────────────────────────────────────────────

export interface TableStat {
  name: string;
  /** Estimated production row count (scaled by --scale during rehearsal). */
  rows: number;
  /** Average row size in bytes (used for human-readable table-size estimates). */
  avgRowBytes: number;
}

export interface StatsManifest {
  /** Absolute path of the tables.json file, or null when no manifest was found. */
  path: string | null;
  found: boolean;
  tables: TableStat[];
  /** Table names in lowercase for lookups. */
  known: Set<string>;
}

// ── parsed statements ────────────────────────────────────────────────────────

/** The operation family of one recognized SQL statement (drives the cost model). */
export type StatementOp =
  | "createTable"
  | "indexBuild" // CREATE [UNIQUE] INDEX / ALTER TABLE … ADD [UNIQUE] INDEX (MySQL)
  | "indexBuildGin" // CREATE INDEX … USING gin/gist/…
  | "typeChange" // ALTER COLUMN … TYPE / MODIFY column (rewrite risk)
  | "notNull" // ALTER COLUMN … SET NOT NULL
  | "addColumn" // ADD COLUMN [NOT NULL] [DEFAULT …]
  | "dropColumn"
  | "dropTable"
  | "dropIndex" // DROP INDEX (mainly down migrations; flat cost on the up side)
  | "foreignKey" // ADD CONSTRAINT … FOREIGN KEY
  | "uniqueConstraint" // ADD CONSTRAINT … UNIQUE  (index build)
  | "other"; // recognized as SQL but not one of the modeled shapes

/**
 * One recognized statement. Tolerant regex-level parsing — see parse.ts for the
 * documented limits (no AST, no CTEs, no DO blocks, no procedural bodies).
 */
export interface Statement {
  /** The cleaned, single-line SQL text (comments stripped). */
  sql: string;
  op: StatementOp;
  /** 1-based line number in the source file (first physical line of the statement). */
  line: number;
  tables: string[];
  column?: string;
  indexName?: string;
  /** New type text for typeChange/addColumn (as written in the SQL). */
  type?: string;
  /** True when the statement sets/keeps NOT NULL. */
  notNull?: boolean;
  /** True when a DEFAULT clause is present (PG11+ "fast default" → no scan). */
  hasDefault?: boolean;
  /** CREATE INDEX CONCURRENTLY (Postgres). */
  concurrently?: boolean;
  unique?: boolean;
  /** Access method after USING (gin, gist, btree, …). */
  using?: string;
  constraintName?: string;
  refTable?: string;
  /** FOREIGN KEY … NOT VALID present. */
  notValid?: boolean;
  /** CREATE TABLE column definitions (best-effort) — feeds the schema tracker for M002. */
  columns?: { name: string; type: string }[];
  /** BEGIN/COMMIT markers are kept for transaction analysis, op stays "other". */
  marker?: "begin" | "commit";
}

// ── discovered migration steps ───────────────────────────────────────────────

export type StepLayout = "sql" | "prisma";

export interface MigrationStep {
  /** Display name, e.g. "003_add_items_index.sql" or "20240101120000_create_orders". */
  step: string;
  /** Numeric order prefix (001 → 1, prisma timestamp → the number itself). */
  order: number;
  layout: StepLayout;
  /** Absolute path of the up migration file. */
  upFile: string;
  /** Absolute path of the down migration file, or null when missing (→ M006). */
  downFile: string | null;
  /** Raw up SQL. */
  upSql: string;
  /** Raw down SQL, or null. */
  downSql: string | null;
  /** Cleaned, recognized up statements in file order. */
  statements: Statement[];
  /** Distinct tables touched by the up statements (sorted). */
  tables: string[];
  /** Number of DDL statements inside one BEGIN…COMMIT block, or null when not wrapped. */
  transactionDdlCount: number | null;
}

// ── cost model ───────────────────────────────────────────────────────────────

/**
 * Estimated cost of running one statement/step at (scaled) production volume.
 * All numbers are ESTIMATES from the documented cost model — never measurements.
 */
export interface Estimate {
  /** Total estimated duration in ms (rounded). */
  durationMs: number;
  /** Estimated write-lock window in ms = duration × lockFactor (rounded). */
  lockWindowMs: number;
  /** Does the operation block writes on an existing, live table for the lock window? */
  locksWrites: boolean;
  /** Tables the estimate covers (display form). */
  table: string;
  /** Op names contributing to the estimate (for display). */
  ops: string[];
  /** Estimated rows the op scans/rewrites (after --scale), or null when volume unknown. */
  rows: number | null;
  /** True when any volume-dependent op had to fall back to the flat 5 ms unknown-row estimate. */
  volumeUnknown: boolean;
}

// ── rollback rehearsal ───────────────────────────────────────────────────────

export type RollbackStatus = "plausible" | "implausible" | "absent";

export interface RollbackCheck {
  status: RollbackStatus;
  /** Human explanation of the sanity-check verdict. */
  detail: string;
}

// ── findings ─────────────────────────────────────────────────────────────────

/**
 * Finding shape mirrors the sibling tools: stable id `CODE:stepFile`, one finding
 * per (rule, step) max, evidence lists the offending statements.
 */
export interface Finding {
  id: string;
  code: string;
  severity: Severity;
  title: string;
  /** Step display name (e.g. "003_add_items_index.sql"). */
  step: string;
  /** The primary offending statement (first one). */
  statement: string;
  detail: string;
  /** Supporting lines: statements, row counts, later-step dependents… */
  evidence: string[];
  fix: string;
  /** Anchor into docs/DOCS.md rules reference. */
  docsAnchor: string;
}

// ── the full rehearsal report ────────────────────────────────────────────────

export interface StepResult {
  step: string;
  order: number;
  layout: StepLayout;
  downFile: string | null;
  statements: string[];
  ops: string[];
  tables: string[];
  transactionDdlCount: number | null;
  estimate: Estimate;
  /** Max row count among the step's known tables after --scale (display), or null. */
  rows: number | null;
  rollback: RollbackCheck;
  /** Ids of the findings attached to this step. */
  findingIds: string[];
}

export interface RehearsalReport {
  meta: {
    tool: "migrationrehearsal";
    version: string;
    generatedAt: string;
    /** The directory the user pointed at (resolved). */
    dir: string;
    /** Resolved migrations directory actually used. */
    migrationsDir: string;
    /** 1 = full prod shape; 0.2 = rehearsal at 20 % volume. */
    scale: number;
    manifestFound: boolean;
    note: string;
  };
  manifest: {
    path: string | null;
    found: boolean;
    tables: TableStat[];
  };
  steps: StepResult[];
  findings: Finding[];
  stats: {
    total: number;
    bySeverity: { critical: number; high: number; medium: number; low: number; info: number };
    byCode: Record<string, number>;
  };
  totals: {
    durationMs: number;
    lockWindowMs: number;
    worstLockStep: string | null;
    worstLockMs: number;
  };
  rollback: { plausible: number; implausible: number; absent: number };
}

// ── gate ─────────────────────────────────────────────────────────────────────

export interface GateReason {
  kind: "lock-window" | "finding";
  /** Step name for lock-window reasons, finding id for finding reasons. */
  subject: string;
  detail: string;
}

export interface GateResult {
  verdict: "pass" | "block";
  /** Budget in ms (maxLockSec × 1000). */
  budgetMs: number;
  worstLockMs: number;
  worstLockStep: string | null;
  reasons: GateReason[];
  /** Steps whose estimated lock window exceeds the budget. */
  offendingSteps: { step: string; lockWindowMs: number }[];
  /** Critical/high finding ids not excluded by the baseline. */
  offendingFindings: string[];
  baselineIds: string[];
}

// ── UI timeline (precomputed bars) ───────────────────────────────────────────

export interface TimelineStep {
  step: string;
  order: number;
  ops: string[];
  tables: string[];
  rows: number | null;
  downFile: string | null;
  rollbackStatus: RollbackStatus;
  findingCodes: string[];
  locksWrites: boolean;
  /** Estimated duration (ms). */
  durationMs: number;
  /** Estimated write-lock window (ms). */
  lockWindowMs: number;
  /** duration / max(duration) across steps — the bar width fraction (0–1]. */
  barFrac: number;
  /** lockWindow / duration — the hatched LOCK BAND inside the bar (0–1]. */
  lockFrac: number;
  /** e.g. "~2.4s · locks writes ~2.4s" — always "estimated" via "~". */
  label: string;
}

export interface TimelineResult {
  meta: {
    tool: "migrationrehearsal";
    version: string;
    generatedAt: string;
    scale: number;
    dir: string;
    note: string;
  };
  totals: {
    steps: number;
    durationMs: number;
    lockWindowMs: number;
    worstLockStep: string | null;
    worstLockMs: number;
  };
  steps: TimelineStep[];
}
