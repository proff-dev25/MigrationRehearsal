/**
 * MigrationRehearsal — the rehearsal orchestrator.
 *
 * rehearse(dir, scale) walks the discovered migration steps in order, tracks a
 * best-effort column-type schema (so narrowing can be detected), estimates each
 * step with the documented cost model at (scaled) production volume, rehearses
 * rollbacks statically, and applies rules M001–M008.
 *
 * Deterministic: the same migrations folder + manifest + scale always produce the
 * same steps, findings and estimates (only meta.generatedAt is wall-clock).
 * This is a STATIC simulator — no database is ever contacted.
 */

import { resolve } from "node:path";
import { estimateStatement, formatEst, formatMs, isDdlOp, typeWidth } from "./costs";
import { discoverSteps, loadManifest, parseSql, resolveTarget } from "./parse";
import { evaluateStep, sortFindings } from "./rules";
import { getVersion } from "./reporter";
import type {
  Estimate,
  Finding,
  GateResult,
  RehearsalReport,
  RollbackCheck,
  Statement,
  StepResult,
  TimelineResult,
  TimelineStep,
} from "./types";

export const TOOL_NAME = "migrationrehearsal";

/** Validate a --scale value (0 < scale ≤ 1000). */
export function parseScale(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 1000) {
    throw new Error(`invalid scale "${String(raw)}" (use a number between 0 and 1000, e.g. 0.2 for 20 % volume)`);
  }
  return n;
}

// ── rollback rehearsal (static sanity checks) ────────────────────────────────

interface RollbackContext {
  statements: Statement[];
  tables: string[];
  /** Column types as known BEFORE the up step ran (for narrowing-restore checks). */
  schemaBefore: Map<string, Map<string, string>>;
}

/** Parse the down SQL into statements (tolerant — same recognizer as the up side). */
function downStatements(downSql: string): Statement[] {
  return parseSql(downSql).statements;
}

/**
 * Rehearse the rollback statically:
 *  - absent → no down file (the M006 case);
 *  - plausible → down mentions the same table(s) and reverses the recognizable ops
 *    (CREATE INDEX → DROP INDEX, ADD COLUMN → DROP COLUMN, narrowing → wider type,
 *    CREATE TABLE → DROP TABLE, SET NOT NULL → DROP NOT NULL);
 *  - implausible → down exists but fails the applicable sanity checks.
 */
export function checkRollback(
  downSql: string | null,
  layout: "sql" | "prisma",
  ctx: RollbackContext,
): RollbackCheck {
  if (downSql === null) {
    return {
      status: "absent",
      detail: `no ${layout === "prisma" ? "down.sql" : ".down.sql"} — a rollback would have to be written under fire`,
    };
  }
  const downs = downStatements(downSql);
  if (downs.length === 0) {
    return { status: "implausible", detail: "down file exists but contains no recognizable statements" };
  }
  const downTables = new Set(downs.flatMap((s) => s.tables.map((t) => t.toLowerCase())));
  const upTables = ctx.tables.map((t) => t.toLowerCase());
  const touchesSameTable = upTables.some((t) => downTables.has(t));

  const ups = ctx.statements;
  const passed: string[] = [];
  const failed: string[] = [];

  // CREATE TABLE → down should DROP TABLE
  for (const up of ups.filter((s) => s.op === "createTable")) {
    const t = (up.tables[0] ?? "").toLowerCase();
    const reverses = downs.some((d) => d.op === "dropTable" && d.tables.map((x) => x.toLowerCase()).includes(t));
    if (reverses) passed.push(`DROP TABLE ${up.tables[0]}`);
    else failed.push(`no DROP TABLE ${up.tables[0]} in down`);
  }

  // CREATE INDEX → down should DROP INDEX <name>
  for (const up of ups.filter((s) => s.op === "indexBuild" || s.op === "indexBuildGin")) {
    const name = up.indexName;
    const reverses = name
      ? downs.some((d) => d.op === "dropIndex" && (d.indexName ?? "").toLowerCase() === name.toLowerCase())
      : downs.some((d) => d.op === "dropIndex");
    if (reverses) passed.push(`DROP INDEX ${name ?? ""}`.trim());
    else failed.push(`no DROP INDEX ${name ?? ""} in down`.trim());
  }

  // ADD COLUMN → down should DROP COLUMN (or DROP TABLE)
  for (const up of ups.filter((s) => s.op === "addColumn")) {
    const col = (up.column ?? "").toLowerCase();
    const t = (up.tables[0] ?? "").toLowerCase();
    const reverses =
      downs.some((d) => d.op === "dropColumn" && (d.column ?? "").toLowerCase() === col) ||
      downs.some((d) => d.op === "dropTable" && d.tables.map((x) => x.toLowerCase()).includes(t));
    if (reverses) passed.push(`DROP COLUMN ${up.column}`);
    else failed.push(`no DROP COLUMN ${up.column} in down`);
  }

  // narrowing type change → down should restore a type at least as wide
  for (const up of ups.filter((s) => s.op === "typeChange")) {
    const oldType = ctx.schemaBefore.get(up.tables[0] ?? "")?.get(up.column ?? "");
    if (!oldType || !up.type || !up.column) continue;
    const wOld = typeWidth(oldType);
    const wUp = typeWidth(up.type);
    if (wOld === -1 || wUp === -1 || wUp >= wOld) continue; // not a narrowing — generic check
    const tableLower = (up.tables[0] ?? "").toLowerCase();
    const colLower = up.column.toLowerCase();
    const restores = downs.some((d) => {
      if (d.op !== "typeChange") return false;
      if ((d.tables[0] ?? "").toLowerCase() !== tableLower) return false;
      if ((d.column ?? "").toLowerCase() !== colLower) return false;
      const wDown = d.type ? typeWidth(d.type) : -1;
      return wDown !== -1 && wDown >= wOld;
    });
    if (restores) passed.push(`restores ${oldType} on ${up.column}`);
    else failed.push(`down does not restore ${oldType} on ${up.column}`);
  }

  // SET NOT NULL → down should DROP NOT NULL
  for (const up of ups.filter((s) => s.op === "notNull")) {
    const reverses = downs.some((d) => /drop\s+not\s+null/i.test(d.sql));
    if (reverses) passed.push("DROP NOT NULL");
    else failed.push("no DROP NOT NULL in down");
  }

  // Verdict: any failed op-specific check → implausible. Otherwise plausible when
  // either an op-specific check passed or the down at least touches the same table(s)
  // (PG `DROP INDEX idx` has no table name — the op-specific check is what proves it).
  if (failed.length > 0) {
    return { status: "implausible", detail: `down exists but: ${failed.join("; ")}` };
  }
  if (passed.length > 0) {
    return { status: "plausible", detail: `down reverses the up op(s): ${passed.join(", ")}` };
  }
  if (touchesSameTable) {
    return { status: "plausible", detail: `down touches the same table(s): ${ctx.tables.join(", ")}` };
  }
  return {
    status: "implausible",
    detail: `down does not mention any table touched by the up step (${ctx.tables.join(", ") || "none"})`,
  };
}

// ── the rehearsal itself ─────────────────────────────────────────────────────

/**
 * rehearse(dirInput, scale) → RehearsalReport.
 * Throws (actionable message) when the target is unusable, tables.json is invalid,
 * or scale is out of range.
 */
export function rehearse(dirInput: string, scale = 1): RehearsalReport {
  const s = parseScale(scale);
  const target = resolveTarget(resolve(dirInput)); // absolute by the time it lands here
  const manifest = loadManifest(target.manifestCandidates);
  const steps = discoverSteps(target.migrationsDir);

  const scaledRows = (table: string): number | null => {
    const stat = manifest.tables.find((t) => t.name.toLowerCase() === table.toLowerCase());
    if (!stat) return null;
    return Math.round(stat.rows * s);
  };

  /** table → column → type (best-effort, drives M002 + rollback plausibility). */
  const schema: Map<string, Map<string, string>> = new Map();

  const stepResults: StepResult[] = [];
  const allFindings: Finding[] = [];

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const schemaBefore = new Map([...schema.entries()].map(([t, cols]) => [t, new Map(cols)]));

    // ── estimates (cost model) ──
    const ops: string[] = [];
    let durationMs = 0;
    let lockWindowMs = 0;
    let locksWrites = false;
    let rowsUsed: number | null = null;
    let volumeUnknown = false;
    for (const stmt of step.statements) {
      const rows = scaledRows(stmt.tables[0] ?? "");
      const cost = estimateStatement(stmt, rows);
      durationMs += cost.durationMs;
      lockWindowMs += Math.round(cost.durationMs * cost.lockFactor);
      locksWrites = locksWrites || cost.locksWrites;
      volumeUnknown = volumeUnknown || cost.volumeUnknown;
      if (cost.rowsUsed !== null) rowsUsed = rowsUsed === null ? cost.rowsUsed : Math.max(rowsUsed, cost.rowsUsed);
      if (!ops.includes(stmt.op)) ops.push(stmt.op);
    }

    const estimate: Estimate = {
      durationMs,
      lockWindowMs,
      locksWrites,
      table: step.tables.join(", "),
      ops,
      rows: rowsUsed,
      volumeUnknown,
    };

    // ── rules ──
    const laterUpSql = steps.slice(i + 1).map((later) => ({ step: later.step, sql: later.upSql }));
    const findingsForStep = evaluateStep({
      step,
      statements: step.statements,
      tables: step.tables,
      laterUpSql,
      manifest,
      scale: s,
      scaledRows,
      schemaBefore,
      estimate,
    });
    allFindings.push(...findingsForStep);

    // ── rollback rehearsal (uses pre-step schema for restore checks) ──
    const rollback = checkRollback(step.downSql, step.layout, {
      statements: step.statements,
      tables: step.tables,
      schemaBefore,
    });

    stepResults.push({
      step: step.step,
      order: step.order,
      layout: step.layout,
      downFile: step.downFile === null ? null : step.downFile.split("/").pop() ?? null,
      statements: step.statements.map((st) => st.sql),
      ops,
      tables: step.tables,
      transactionDdlCount: step.transactionDdlCount,
      estimate,
      rows: rowsUsed,
      rollback,
      findingIds: findingsForStep.map((f) => f.id),
    });

    // ── schema tracking (AFTER evaluation — rules saw the pre-step state) ──
    for (const stmt of step.statements) {
      const table = (stmt.tables[0] ?? "").toLowerCase();
      if (!table) continue;
      switch (stmt.op) {
        case "createTable": {
          const cols = new Map<string, string>();
          for (const c of stmt.columns ?? []) cols.set(c.name.toLowerCase(), c.type);
          schema.set(table, cols);
          break;
        }
        case "addColumn":
          if (stmt.column && stmt.type) {
            if (!schema.has(table)) schema.set(table, new Map());
            schema.get(table)!.set(stmt.column.toLowerCase(), stmt.type);
          }
          break;
        case "typeChange":
          if (stmt.column && stmt.type) {
            if (!schema.has(table)) schema.set(table, new Map());
            schema.get(table)!.set(stmt.column.toLowerCase(), stmt.type);
          }
          break;
        case "dropColumn":
          if (stmt.column) schema.get(table)?.delete(stmt.column.toLowerCase());
          break;
        case "dropTable":
          schema.delete(table);
          break;
        default:
          break;
      }
    }
  }

  const findings = sortFindings(allFindings);
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  const byCode: Record<string, number> = {};
  for (const f of findings) {
    bySeverity[f.severity] += 1;
    byCode[f.code] = (byCode[f.code] ?? 0) + 1;
  }

  let worstLockStep: string | null = null;
  let worstLockMs = 0;
  let totalDuration = 0;
  let totalLock = 0;
  for (const r of stepResults) {
    totalDuration += r.estimate.durationMs;
    totalLock += r.estimate.lockWindowMs;
    if (r.estimate.lockWindowMs > worstLockMs) {
      worstLockMs = r.estimate.lockWindowMs;
      worstLockStep = r.step;
    }
  }

  const rollback = { plausible: 0, implausible: 0, absent: 0 };
  for (const r of stepResults) rollback[r.rollback.status] += 1;

  const note =
    `static rehearsal at scale ${s} — every duration/lock number is a cost-model ESTIMATE, ` +
    `not a measurement; ${manifest.found ? `manifest: ${manifest.tables.length} table(s)` : "no tables.json found — every table is unknown (M008)"}`;

  return {
    meta: {
      tool: TOOL_NAME,
      version: getVersion(),
      generatedAt: new Date().toISOString(),
      dir: target.root,
      migrationsDir: target.migrationsDir,
      scale: s,
      manifestFound: manifest.found,
      note,
    },
    manifest: { path: manifest.path, found: manifest.found, tables: manifest.tables },
    steps: stepResults,
    findings,
    stats: { total: findings.length, bySeverity, byCode },
    totals: { durationMs: totalDuration, lockWindowMs: totalLock, worstLockStep, worstLockMs },
    rollback,
  };
}

// ── gate ─────────────────────────────────────────────────────────────────────

/**
 * The downtime-budget gate: BLOCK when any step's estimated write-lock window
 * exceeds `maxLockSec`, or when any critical/high finding is not excluded by the
 * baseline (cronatlas baseline format: array of ids or {"ids":[…]}).
 */
export function runGate(report: RehearsalReport, maxLockSec: number, baselineIds: string[]): GateResult {
  const budgetMs = Math.round(maxLockSec * 1000);
  const base = new Set(baselineIds);
  const offendingSteps = report.steps
    .filter((st) => st.estimate.lockWindowMs > budgetMs)
    .map((st) => ({ step: st.step, lockWindowMs: st.estimate.lockWindowMs }));
  const offendingFindings = report.findings
    .filter((f) => (f.severity === "critical" || f.severity === "high") && !base.has(f.id))
    .map((f) => f.id);
  const reasons: GateResult["reasons"] = [];
  for (const st of offendingSteps) {
    reasons.push({
      kind: "lock-window",
      subject: st.step,
      detail: `estimated write-lock window ${formatEst(st.lockWindowMs)} exceeds the ${maxLockSec}s downtime budget`,
    });
  }
  for (const id of offendingFindings) {
    const f = report.findings.find((x) => x.id === id);
    if (f) {
      reasons.push({ kind: "finding", subject: id, detail: `${f.severity}: ${f.title} — ${f.detail}` });
    }
  }
  return {
    verdict: reasons.length > 0 ? "block" : "pass",
    budgetMs,
    worstLockMs: report.totals.worstLockMs,
    worstLockStep: report.totals.worstLockStep,
    reasons,
    offendingSteps,
    offendingFindings,
    baselineIds: [...base].sort(),
  };
}

// ── UI timeline (precomputed bar fractions) ──────────────────────────────────

/** Build the Timeline tab payload: bar widths + hatched LOCK BAND fractions. */
export function buildTimeline(report: RehearsalReport): TimelineResult {
  const maxDuration = Math.max(1, ...report.steps.map((st) => st.estimate.durationMs));
  const steps: TimelineStep[] = report.steps.map((st) => {
    const duration = Math.max(1, st.estimate.durationMs);
    const lockFrac = Math.min(1, st.estimate.lockWindowMs / duration);
    const findingCodes = report.findings.filter((f) => f.step === st.step).map((f) => f.code);
    const label = st.estimate.locksWrites
      ? `${formatEst(st.estimate.durationMs)} · locks writes ${formatEst(st.estimate.lockWindowMs)}`
      : `${formatEst(st.estimate.durationMs)} · no write locks (estimated)`;
    return {
      step: st.step,
      order: st.order,
      ops: st.ops,
      tables: st.tables,
      rows: st.rows,
      downFile: st.downFile,
      rollbackStatus: st.rollback.status,
      findingCodes,
      locksWrites: st.estimate.locksWrites,
      durationMs: st.estimate.durationMs,
      lockWindowMs: st.estimate.lockWindowMs,
      barFrac: Math.min(1, st.estimate.durationMs / maxDuration),
      lockFrac,
      label,
    };
  });
  return {
    meta: {
      tool: TOOL_NAME,
      version: report.meta.version,
      generatedAt: report.meta.generatedAt,
      scale: report.meta.scale,
      dir: report.meta.dir,
      note: report.meta.note,
    },
    totals: {
      steps: report.steps.length,
      durationMs: report.totals.durationMs,
      lockWindowMs: report.totals.lockWindowMs,
      worstLockStep: report.totals.worstLockStep,
      worstLockMs: report.totals.worstLockMs,
    },
    steps,
  };
}

/** DDL-op re-export for consumers that classify statements (keeps costs.ts the single source). */
export { isDdlOp, formatMs };
