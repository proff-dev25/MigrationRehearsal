/**
 * MigrationRehearsal — volume sensitivity sweep (v0.2.0).
 *
 * Re-runs the STATIC rehearsal at several volume percentages (scale = pct/100)
 * and compares the per-step cost-model estimates across volumes: where does the
 * worst estimated write-lock window cross the downtime budget?
 *
 * The cost model is LINEAR in rows — the sweep exposes the shape of the model,
 * it cannot reveal non-linear effects (cache, B-tree depth, I/O contention).
 * Every number here remains a cost-model ESTIMATE, never a measurement.
 * Deterministic: same dir + volumes + budget ⇒ same result (only meta.generatedAt
 * is wall-clock). Rehearse is sync and re-parses per call — one rehearsal per
 * volume is the intended reuse.
 */

import { getVersion } from "./reporter";
import { rehearse, TOOL_NAME } from "./rehearse";
import type { RehearsalReport } from "./types";

// ── volume parsing ───────────────────────────────────────────────────────────

/** Default sweep when no volumes are given: 20 % / 50 % / 100 %. */
export const DEFAULT_VOLUMES: readonly number[] = [20, 50, 100];

/**
 * parseVolumes(raw) → sorted, deduped integer percentages.
 * Accepts an array of numbers/strings or a comma string ("20,50,100").
 * Rules: 1–6 entries, each an integer between 5 and 100; undefined/null → the
 * default [20, 50, 100]. Throws an Error with an actionable message otherwise.
 */
export function parseVolumes(raw: unknown): number[] {
  if (raw === undefined || raw === null) return [...DEFAULT_VOLUMES];

  let entries: unknown[];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error('invalid volumes "" — give 1–6 volume percentages between 5 and 100, e.g. "20,50,100"');
    }
    entries = trimmed.split(",").map((part) => part.trim());
  } else if (Array.isArray(raw)) {
    entries = raw;
  } else {
    throw new Error(
      `invalid volumes ${JSON.stringify(raw)} — pass an array of percentages or a comma string, e.g. "20,50,100" or [20, 50, 100]`,
    );
  }

  if (entries.length < 1 || entries.length > 6) {
    throw new Error(
      `invalid volumes: ${entries.length} entr${entries.length === 1 ? "y" : "ies"} — use between 1 and 6 volume percentages (e.g. "20,50,100")`,
    );
  }

  const out: number[] = [];
  for (const entry of entries) {
    const n =
      typeof entry === "number"
        ? entry
        : typeof entry === "string" && entry.trim() !== ""
          ? Number(entry.trim())
          : NaN;
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 5 || n > 100) {
      throw new Error(
        `invalid volume "${typeof entry === "string" ? entry.trim() : String(entry)}" — each volume must be an integer percentage between 5 and 100 (e.g. "20,50,100")`,
      );
    }
    if (!out.includes(n)) out.push(n);
  }
  return out.sort((a, b) => a - b);
}

// ── result shapes ────────────────────────────────────────────────────────────

export interface VolumePoint {
  /** Rehearsal volume as a percentage of prod rows (scale = scalePct / 100). */
  scalePct: number;
  /** Estimated total duration across all steps at this volume (ms). */
  totalDurationMs: number;
  /** Worst estimated write-lock window among the LOCKING steps at this volume (ms). */
  maxLockMs: number;
  /** Locking steps whose estimated lock window exceeds the budget (empty when no budget). */
  stepsOverBudget: Array<{ step: string; lockMs: number }>;
  /** Pure lock-budget check — ignores baseline findings (runGate covers those). */
  gateWouldFail: boolean;
}

export interface StepSensitivity {
  step: string;
  tables: string;
  ops: string;
  /** Estimated lock window per volume, keyed by "20" | "50" | … (ms). */
  lockMsByVolume: Record<string, number>;
  /** Estimated duration per volume, keyed the same way (ms). */
  durationMsByVolume: Record<string, number>;
  /** First volume pct where this step's estimated lock window exceeds the budget, or null. */
  overBudgetAt: number | null;
}

export interface SensitivityResult {
  meta: {
    tool: "migrationrehearsal";
    version: string;
    generatedAt: string;
    dir: string;
  };
  volumes: VolumePoint[];
  perStep: StepSensitivity[];
  /** First volume where ANY step exceeds the budget; null when no budget or no cliff. */
  cliffPct: number | null;
  budgetSec: number | null;
  note: string;
}

// ── the sweep ────────────────────────────────────────────────────────────────

/**
 * sensitivity(dirInput, volumes, budgetSec) → SensitivityResult.
 * One static rehearsal per volume pct (rehearse(dir, pct / 100)); per-step
 * durationMs/lockWindowMs come straight from the RehearsalReport step shape.
 * budgetSec = null disables all budget logic (cliffPct null, nothing over budget).
 */
export function sensitivity(dirInput: string, volumes: number[], budgetSec: number | null): SensitivityResult {
  const vols = volumes.length > 0 ? volumes : [...DEFAULT_VOLUMES];
  const budgetMs = budgetSec !== null && budgetSec !== undefined ? Math.round(budgetSec * 1000) : null;

  const points: VolumePoint[] = [];
  const perStep = new Map<string, StepSensitivity>();
  const missingNotes: string[] = [];
  let dir = dirInput;

  for (const pct of vols) {
    const report: RehearsalReport = rehearse(dirInput, pct / 100);
    dir = report.meta.dir;

    // ── per-step cells for this volume (steps come from the same dir, so the
    //    set is identical across volumes — record 0 + note if one ever goes missing)
    for (const st of report.steps) {
      let cell = perStep.get(st.step);
      if (!cell) {
        cell = {
          step: st.step,
          tables: st.tables.join(", ") || "—",
          ops: st.ops.join("+"),
          lockMsByVolume: {},
          durationMsByVolume: {},
          overBudgetAt: null,
        };
        perStep.set(st.step, cell);
      }
      cell.lockMsByVolume[String(pct)] = st.estimate.lockWindowMs;
      cell.durationMsByVolume[String(pct)] = st.estimate.durationMs;
      if (budgetMs !== null && cell.overBudgetAt === null && st.estimate.lockWindowMs > budgetMs) {
        cell.overBudgetAt = pct;
      }
    }
    for (const cell of perStep.values()) {
      if (!(String(pct) in cell.lockMsByVolume)) {
        cell.lockMsByVolume[String(pct)] = 0;
        cell.durationMsByVolume[String(pct)] = 0;
        missingNotes.push(`${cell.step} missing at ${pct} % (recorded 0)`);
      }
    }

    // ── volume point: only LOCKING steps count toward maxLockMs / over-budget ──
    const locking = report.steps.filter((st) => st.estimate.locksWrites);
    const maxLockMs = locking.reduce((m, st) => Math.max(m, st.estimate.lockWindowMs), 0);
    const stepsOverBudget =
      budgetMs === null
        ? []
        : locking
            .filter((st) => st.estimate.lockWindowMs > budgetMs)
            .map((st) => ({ step: st.step, lockMs: st.estimate.lockWindowMs }));
    points.push({
      scalePct: pct,
      totalDurationMs: report.totals.durationMs,
      maxLockMs,
      stepsOverBudget,
      // Pure lock-budget check — ignores baseline findings (runGate covers those).
      gateWouldFail: budgetSec != null && stepsOverBudget.length > 0,
    });
  }

  const cliffPct = budgetMs === null ? null : (points.find((p) => p.stepsOverBudget.length > 0)?.scalePct ?? null);

  const note =
    "cost model is linear in rows — numbers are estimates; cliff = first volume whose worst estimated lock window exceeds the budget" +
    (missingNotes.length > 0 ? ` · ${missingNotes.join("; ")}` : "");

  return {
    meta: {
      tool: TOOL_NAME,
      version: getVersion(),
      generatedAt: new Date().toISOString(),
      dir,
    },
    volumes: points,
    perStep: [...perStep.values()],
    cliffPct,
    budgetSec: budgetSec ?? null,
    note,
  };
}
