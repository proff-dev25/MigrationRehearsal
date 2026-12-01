/**
 * MigrationRehearsal — rules M001–M008.
 * Pure functions over the parsed steps + manifest + schema tracker. Same input ⇒
 * same findings, same ids, same order (severity → code → step → id). One finding
 * per (rule, step) max; id = `CODE:stepFile` so baselines stay diff-friendly.
 */

import { BIG_TABLE_ROWS, formatRows, typeWidth } from "./costs";
import { severityRank } from "./types";
import type { Estimate, Finding, MigrationStep, Severity, Statement, StatsManifest } from "./types";

export const DOCS_ANCHOR = "#rules-reference";

export interface RuleContext {
  step: MigrationStep;
  statements: Statement[];
  /** Distinct tables touched by the up statements. */
  tables: string[];
  /** Raw up-SQL of every LATER step (blast-radius grep for M004). */
  laterUpSql: { step: string; sql: string }[];
  manifest: StatsManifest;
  scale: number;
  /** Scaled prod rows for a table, or null when the manifest does not know it. */
  scaledRows: (table: string) => number | null;
  /** Column types as known BEFORE this step (table → column → type). */
  schemaBefore: Map<string, Map<string, string>>;
  /** The step's aggregated cost-model estimate. */
  estimate: Estimate;
}

function makeFinding(
  code: string,
  severity: Severity,
  title: string,
  ctx: RuleContext,
  statement: string,
  detail: string,
  evidence: string[],
  fix: string,
): Finding {
  return {
    id: `${code}:${ctx.step.step}`,
    code,
    severity,
    title,
    step: ctx.step.step,
    statement,
    detail,
    evidence,
    fix,
    docsAnchor: DOCS_ANCHOR,
  };
}

/** Word-boundary table mention (identifiers only — no path/quoting false hits). */
function mentions(sql: string, name: string): boolean {
  return new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(sql);
}

function rowsLabel(ctx: RuleContext, table: string): string {
  const rows = ctx.scaledRows(table);
  const scaleNote = ctx.scale === 1 ? "" : ` · scale ${ctx.scale}`;
  return rows === null ? "rows unknown (absent from tables.json)" : `${formatRows(rows)} rows (estimated${scaleNote})`;
}

/**
 * All rules for one step. Severity order: critical > high > medium > low > info.
 * M004 is intentionally silent in the bundled fixture (no destructive drops up) —
 * the rules below are each proven by exactly one fixture step.
 */
export function evaluateStep(ctx: RuleContext): Finding[] {
  const findings: Finding[] = [];
  const stmts = ctx.statements;
  const firstSql = (pred: (s: Statement) => boolean): string =>
    (stmts.find(pred) ?? stmts[0] ?? { sql: "" }).sql;

  // ── M001 (critical) — index.not-concurrent ────────────────────────────────
  const nonConcurrent = stmts.filter(
    (s) => (s.op === "indexBuild" || s.op === "indexBuildGin") && !s.concurrently,
  );
  const m001Targets = nonConcurrent.filter((s) => {
    const rows = ctx.scaledRows(s.tables[0] ?? "");
    return rows !== null && rows >= BIG_TABLE_ROWS;
  });
  if (m001Targets.length > 0) {
    const s = m001Targets[0];
    const evidence = m001Targets.map((x) => `${x.sql} — on ${x.tables[0]}: ${rowsLabel(ctx, x.tables[0])}`);
    findings.push(
      makeFinding(
        "M001",
        "critical",
        "Index build without CONCURRENTLY on a big table",
        ctx,
        s.sql,
        `CREATE INDEX without CONCURRENTLY on ${s.tables[0]} (${rowsLabel(ctx, s.tables[0])}) blocks every write for the whole build — under the cost model that is an estimated ${ctx.estimate.lockWindowMs >= 1000 ? `${Math.round(ctx.estimate.lockWindowMs / 100) / 10}s` : `${ctx.estimate.lockWindowMs}ms`} write-lock window for this step`,
        evidence,
        "Build with CREATE INDEX CONCURRENTLY (takes ~1.6× longer, never blocks writes), or ship the index during a declared maintenance window.",
      ),
    );
  }

  // ── M002 (high) — column.type-narrowing ───────────────────────────────────
  const narrowings: { s: Statement; from: string; to: string }[] = [];
  for (const s of stmts) {
    if (s.op !== "typeChange" || !s.type || !s.column) continue;
    const oldType = ctx.schemaBefore.get(s.tables[0] ?? "")?.get(s.column);
    if (!oldType) continue; // previous type unknown → narrowing check skipped, never guessed
    const wOld = typeWidth(oldType);
    const wNew = typeWidth(s.type);
    if (wOld !== -1 && wNew !== -1 && wNew < wOld) narrowings.push({ s, from: oldType, to: s.type });
  }
  if (narrowings.length > 0) {
    const first = narrowings[0];
    const evidence = narrowings.map((n) => `${n.s.tables[0]}.${n.s.column}: ${n.from} → ${n.to} — values wider than ${n.to} will fail or be truncated`);
    findings.push(
      makeFinding(
        "M002",
        "high",
        "Column type narrowing (full rewrite + data-loss risk)",
        ctx,
        first.s.sql,
        `${first.s.tables[0]}.${first.s.column} shrinks ${first.from} → ${first.to}: the table is fully rewritten under an ACCESS EXCLUSIVE lock and existing values may not fit`,
        evidence,
        "Verify max(length) fits the new width first (SELECT max(length(col))), add a CHECK constraint as NOT VALID, then widen later — or accept the rewrite in a maintenance window.",
      ),
    );
  }

  // ── M003 (high) — column.not-null-no-default ──────────────────────────────
  const notNulls = stmts.filter(
    (s) =>
      (s.op === "notNull" && s.notNull) ||
      (s.op === "addColumn" && s.notNull && !s.hasDefault),
  );
  const m003Targets = notNulls.filter((s) => {
    const rows = ctx.scaledRows(s.tables[0] ?? "");
    return rows !== null && rows >= BIG_TABLE_ROWS;
  });
  if (m003Targets.length > 0) {
    const s = m003Targets[0];
    const evidence = m003Targets.map((x) => `${x.sql} — on ${x.tables[0]}: ${rowsLabel(ctx, x.tables[0])}`);
    findings.push(
      makeFinding(
        "M003",
        "high",
        "NOT NULL without DEFAULT on a big table",
        ctx,
        s.sql,
        s.op === "notNull"
          ? `SET NOT NULL must validate every existing row of ${s.tables[0]} (${rowsLabel(ctx, s.tables[0])}) — a full table scan under ACCESS EXCLUSIVE`
          : `ADD COLUMN … NOT NULL with no DEFAULT forces a full scan of ${s.tables[0]} (${rowsLabel(ctx, s.tables[0])}) to backfill the constraint`,
        evidence,
        "Add the column nullable, backfill in batches, add the NOT NULL constraint NOT VALID, then VALIDATE CONSTRAINT — or provide a DEFAULT (PG11+ fast default keeps it metadata-only).",
      ),
    );
  }

  // ── M004 (high) — destructive.drop ────────────────────────────────────────
  const drops = stmts.filter((s) => s.op === "dropTable" || s.op === "dropColumn");
  if (drops.length > 0) {
    const dependents: string[] = [];
    for (const d of drops) {
      for (const t of d.tables) {
        for (const later of ctx.laterUpSql) {
          if (mentions(later.sql, t)) dependents.push(`later step ${later.step} still references ${t}`);
        }
      }
      if (d.op === "dropColumn" && d.column) {
        for (const later of ctx.laterUpSql) {
          if (mentions(later.sql, `${d.tables[0]}`) && mentions(later.sql, d.column)) {
            dependents.push(`later step ${later.step} still references ${d.tables[0]}.${d.column}`);
          }
        }
      }
    }
    const evidence = [
      ...drops.map((d) =>
        d.op === "dropTable"
          ? `${d.sql} — the table and all its data are gone`
          : `${d.sql} — the column and its data are gone (metadata-only, no rewrite)`,
      ),
      ...[...new Set(dependents)],
    ];
    const first = drops[0];
    findings.push(
      makeFinding(
        "M004",
        "high",
        first.op === "dropTable" ? "Destructive DROP TABLE" : "Destructive DROP COLUMN",
        ctx,
        first.sql,
        `${first.op === "dropTable" ? `Dropping table(s) ${first.tables.join(", ")}` : `Dropping column ${first.tables[0]}.${first.column}`} destroys data and every later step still depending on it fails`,
        evidence,
        "Expand-then-contract: create the replacement, migrate reads/writes, stop writing, drop in a later release — never in the same deploy.",
      ),
    );
  }

  // ── M005 (medium) — fk.not-valid-missing ──────────────────────────────────
  const fks = stmts.filter((s) => s.op === "foreignKey" && !s.notValid);
  const m005Targets = fks.filter((s) => {
    const rows = ctx.scaledRows(s.tables[0] ?? "");
    return rows !== null && rows >= BIG_TABLE_ROWS;
  });
  if (m005Targets.length > 0) {
    const s = m005Targets[0];
    const evidence = m005Targets.map(
      (x) => `${x.sql} — on ${x.tables[0]}: ${rowsLabel(ctx, x.tables[0])}${x.constraintName ? ` (constraint ${x.constraintName})` : ""}`,
    );
    findings.push(
      makeFinding(
        "M005",
        "medium",
        "FOREIGN KEY added without NOT VALID",
        ctx,
        s.sql,
        `ADD CONSTRAINT … FOREIGN KEY without NOT VALID scans ${s.tables[0]} (${rowsLabel(ctx, s.tables[0])}) while holding a write-blocking lock — every existing row is checked against ${s.refTable ?? "the referenced table"}`,
        evidence,
        "Add the constraint NOT VALID (instant), then run VALIDATE CONSTRAINT separately (share lock, writes continue).",
      ),
    );
  }

  // ── M006 (high) — rollback.missing-down ───────────────────────────────────
  if (ctx.step.downFile === null) {
    findings.push(
      makeFinding(
        "M006",
        "high",
        "No down migration",
        ctx,
        firstSql(() => true),
        `${ctx.step.step} has no down migration — most rollbacks don't exist when you need them, and this one would have to be written during an incident`,
        [`${ctx.step.step}: no ${ctx.step.layout === "prisma" ? "down.sql" : "down file"} found`],
        "Write the down migration in the same PR as the up (reversible-migration rule); rehearse it before merge.",
      ),
    );
  }

  // ── M007 (medium) — ddl.long-transaction ──────────────────────────────────
  const ddlInTxn = ctx.step.transactionDdlCount;
  if (ddlInTxn !== null && ddlInTxn >= 5) {
    findings.push(
      makeFinding(
        "M007",
        "medium",
        "Long DDL transaction",
        ctx,
        firstSql(() => true),
        `${ddlInTxn} DDL statements inside one BEGIN…COMMIT — every lock taken by the transaction is held until COMMIT, multiplying the blast radius of the slowest statement`,
        [`${ctx.step.step}: ${ddlInTxn} DDL statements between BEGIN and COMMIT (estimated)`],
        "Split the transaction: one DDL statement per migration step, or batch into several commits.",
      ),
    );
  }

  // ── M008 (medium) — stats.unknown-table ───────────────────────────────────
  const unknownTables = ctx.tables.filter((t) => !ctx.manifest.known.has(t.toLowerCase()));
  if (unknownTables.length > 0) {
    const s = stmts.find((st) => st.tables.some((t) => unknownTables.includes(t)));
    findings.push(
      makeFinding(
        "M008",
        "medium",
        "Table missing from the stats manifest",
        ctx,
        (s ?? stmts[0] ?? { sql: "" }).sql,
        `${unknownTables.join(", ")} ${unknownTables.length === 1 ? "is" : "are"} absent from tables.json — the blast radius is unknowable and every volume-based estimate falls back to a flat 5ms placeholder`,
        unknownTables.map((t) => `${t}: no rows/avgRowBytes in the stats manifest`),
        `Add ${unknownTables.join(", ")} with its production rows + avgRowBytes to tables.json, then rehearse again.`,
      ),
    );
  }

  return findings;
}

/** Deterministic global ordering for findings (severity → code → step → id). */
export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) =>
      severityRank(a.severity) - severityRank(b.severity) ||
      (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) ||
      (a.step < b.step ? -1 : a.step > b.step ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}
