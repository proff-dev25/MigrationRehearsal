/**
 * MigrationRehearsal — rendering: version lookup, JSON, ANSI CLI tables,
 * Markdown report, CSV export. All duration/lock columns are labelled as
 * ESTIMATES everywhere they appear.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatBytes, formatEst, formatMs, formatRows } from "./costs";
import type { Finding, GateResult, RehearsalReport, Severity, TimelineResult } from "./types";

// PATH RULE: the package root is anchored to this module's URL — never process.cwd().
const ROOT_DIR = fileURLToPath(new URL("../..", import.meta.url));

export function getVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT_DIR, "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function reportToJson(report: RehearsalReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

// ── terminal rendering (ANSI colors, NO_COLOR respected) ────────────────────

const R = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const GREEN = "\x1b[32m";
const CYAN = "\x1b[36m";
const RED = "\x1b[31m";

const SEV_COLORS: Record<Severity, string> = {
  critical: "\x1b[31m", // red
  high: "\x1b[38;5;208m", // orange
  medium: "\x1b[33m", // amber
  low: "\x1b[90m", // gray
  info: "\x1b[37m", // light gray
};

function colorEnabled(): boolean {
  return !process.env.NO_COLOR;
}

function paint(code: string, s: string): string {
  return colorEnabled() ? `${code}${s}${R}` : s;
}

function sevPaint(sev: Severity, s: string): string {
  return paint(SEV_COLORS[sev], s);
}

function visibleWidth(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function table(headers: string[], rows: string[][]): string[] {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => visibleWidth(r[i] ?? ""))));
  const line = (cells: string[]): string =>
    cells.map((c, i) => `${c}${" ".repeat(Math.max(0, widths[i] - visibleWidth(c)))}`).join("  ");
  const out = [line(headers), widths.map((w) => "-".repeat(w)).join("  ")];
  for (const r of rows) out.push(line(r));
  return out;
}

// ── summary + manifest ───────────────────────────────────────────────────────

export function summaryLines(report: RehearsalReport): string[] {
  const s = report.stats;
  const sev = [
    sevPaint("critical", `critical ${s.bySeverity.critical}`),
    sevPaint("high", `high ${s.bySeverity.high}`),
    sevPaint("medium", `medium ${s.bySeverity.medium}`),
    sevPaint("low", `low ${s.bySeverity.low}`),
    sevPaint("info", `info ${s.bySeverity.info}`),
  ].join(paint(DIM, " · "));
  return [
    `${paint(BOLD, "MigrationRehearsal")} v${report.meta.version} — rehearsing ${report.meta.migrationsDir}`,
    `scale: ${report.meta.scale} · steps: ${report.steps.length} · findings: ${s.total} · estimated total duration ${formatEst(report.totals.durationMs)} · estimated total write-lock ${formatEst(report.totals.lockWindowMs)}`,
    sev,
    paint(DIM, report.meta.note),
  ];
}

export function manifestTable(report: RehearsalReport): string[] {
  const rows = report.manifest.tables.map((t) => [
    t.name,
    formatRows(t.rows),
    `${formatBytes(t.avgRowBytes)}/row`,
    formatBytes(t.rows * t.avgRowBytes),
  ]);
  const head = ["TABLE", "ROWS (PROD)", "AVG ROW", "EST. TABLE SIZE"];
  const body = report.manifest.found ? table(head, rows) : ["(no tables.json found — every table is unknown to the cost model)"];
  const out = [`stats manifest: ${report.manifest.path ?? "not found"}`];
  out.push(...body);
  if (report.meta.scale !== 1) {
    out.push(`rehearsal volume: ${(report.meta.scale * 100).toFixed(0)} % of prod (rows scaled by --scale)`);
  }
  return out;
}

// ── per-step timeline table (the CLI "timeline") ─────────────────────────────

export function stepsTable(report: RehearsalReport): string[] {
  const rows = report.steps.map((s) => [
    s.step,
    s.ops.join("+"),
    s.tables.join(", ") || "—",
    s.rows === null ? "?" : formatRows(s.rows),
    formatEst(s.estimate.durationMs),
    s.estimate.locksWrites ? formatEst(s.estimate.lockWindowMs) : paint(GREEN, `brief (${formatMs(s.estimate.lockWindowMs)})`),
    s.downFile ? paint(GREEN, "✓ down") : sevPaint("high", "✗ no down"),
    s.findingIds.length > 0 ? s.findingIds.map((id) => id.split(":")[0]).join(",") : "—",
  ]);
  return table(
    ["STEP", "OPS", "TABLES", "ROWS (EST.)", "EST. DURATION", "EST. LOCK WINDOW", "ROLLBACK", "FINDINGS"],
    rows,
  );
}

/** Vertical timeline with ▇ bars — the CLI mirror of the UI Timeline tab. */
export function timelineBars(t: TimelineResult): string[] {
  const out = [`estimated migration timeline (scale ${t.meta.scale}) — bar = duration, ▓ = lock band`, ""];
  const maxChars = 34;
  for (const s of t.steps) {
    const total = Math.max(1, Math.round(s.barFrac * maxChars));
    const lock = Math.round(s.lockFrac * total);
    const bar = paint(CYAN, "▇".repeat(Math.max(0, total - lock))) + paint(RED, "▓".repeat(lock));
    const worst = s.step === t.totals.worstLockStep ? paint(RED, "  ← worst estimated lock") : "";
    out.push(`  ${s.step}`);
    out.push(`    ${bar}  ${s.label}${worst}`);
    out.push(paint(DIM, `    ops: ${s.ops.join(", ")} · tables: ${s.tables.join(", ") || "—"} · rows: ${formatRows(s.rows)}${s.downFile ? " · down: ✓" : " · down: ✗"}`));
  }
  out.push("");
  out.push(
    `totals (estimated): duration ${formatEst(t.totals.durationMs)} · write-lock ${formatEst(t.totals.lockWindowMs)} · worst step ${t.totals.worstLockStep ?? "—"} at ${formatEst(t.totals.worstLockMs)}`,
  );
  return out;
}

// ── findings ─────────────────────────────────────────────────────────────────

export function findingsTable(report: RehearsalReport, subset?: Finding[]): string[] {
  const rows = (subset ?? report.findings).map((f) => [
    sevPaint(f.severity, f.code),
    sevPaint(f.severity, f.severity),
    f.step,
    truncate(f.title, 44),
  ]);
  return table(["CODE", "SEVERITY", "STEP", "TITLE"], rows);
}

export function findingDetails(report: RehearsalReport, subset?: Finding[]): string[] {
  const out: string[] = [];
  for (const f of subset ?? report.findings) {
    out.push(sevPaint(f.severity, `${f.code} ${f.severity}  ${f.title}`));
    out.push(`  step:   ${f.step}`);
    out.push(`  stmt:   ${truncate(f.statement, 110)}`);
    out.push(`  detail: ${f.detail}`);
    for (const e of f.evidence) out.push(paint(DIM, `  · ${truncate(e, 110)}`));
    out.push(paint(CYAN, `  → fix:  ${f.fix}`));
    out.push("");
  }
  return out;
}

export function rollbackTable(report: RehearsalReport): string[] {
  const rows = report.steps.map((s) => [
    s.step,
    s.rollback.status === "absent"
      ? sevPaint("high", "absent")
      : s.rollback.status === "implausible"
        ? sevPaint("medium", "implausible")
        : paint(GREEN, "plausible"),
    truncate(s.rollback.detail, 96),
  ]);
  return table(["STEP", "DOWN VERDICT", "DETAIL"], rows);
}

// ── gate ─────────────────────────────────────────────────────────────────────

export function gateLines(gate: GateResult, maxLockSec: number): string[] {
  const lines: string[] = [];
  lines.push(
    `${paint(BOLD, "MigrationRehearsal gate")} — downtime budget ${maxLockSec}s (max estimated write-lock window per step)`,
  );
  lines.push(
    `worst estimated lock: ${gate.worstLockStep ?? "—"} at ${formatEst(gate.worstLockMs)} · budget ${maxLockSec}s · baseline ids: ${gate.baselineIds.length}`,
  );
  if (gate.verdict === "pass") {
    lines.push(paint(GREEN, "✓ PASS — every step is within budget and no critical/high finding survives the baseline"));
    return lines;
  }
  lines.push(paint(RED, `✗ BLOCK — ${gate.reasons.length} reason(s)`));
  for (const r of gate.reasons) {
    lines.push(`  ${r.kind === "lock-window" ? sevPaint("high", "lock") : sevPaint("critical", "finding")}  ${r.subject}: ${r.detail}`);
  }
  return lines;
}

// ── markdown report (report command + /api/export?format=md) ─────────────────

function mdCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function reportToMarkdown(report: RehearsalReport): string {
  const L: string[] = [];
  L.push(`# MigrationRehearsal report — ${report.meta.dir}`);
  L.push("");
  L.push(
    `Generated by MigrationRehearsal v${report.meta.version} at ${report.meta.generatedAt} · scale ${report.meta.scale} · ` +
      `${report.steps.length} steps · ${report.stats.total} findings · **all numbers are cost-model estimates**`,
  );
  L.push("");
  L.push(`> ${report.meta.note}`);
  L.push("");
  L.push("## Summary");
  L.push("");
  L.push(`| Severity | Count |`);
  L.push(`| --- | --- |`);
  L.push(`| critical | ${report.stats.bySeverity.critical} |`);
  L.push(`| high | ${report.stats.bySeverity.high} |`);
  L.push(`| medium | ${report.stats.bySeverity.medium} |`);
  L.push(`| low | ${report.stats.bySeverity.low} |`);
  L.push(`| info | ${report.stats.bySeverity.info} |`);
  L.push(`| **total** | **${report.stats.total}** |`);
  L.push("");
  L.push("## Stats manifest");
  L.push("");
  L.push(`Source: \`${report.manifest.path ?? "not found"}\``);
  L.push("");
  L.push(`| Table | Rows (prod) | Avg row | Est. table size |`);
  L.push(`| --- | --- | --- | --- |`);
  for (const t of report.manifest.tables) {
    L.push(`| ${t.name} | ${t.rows} | ${formatBytes(t.avgRowBytes)} | ${formatBytes(t.rows * t.avgRowBytes)} |`);
  }
  L.push("");
  L.push("## Estimated timeline");
  L.push("");
  L.push(`| Step | Ops | Tables | Rows (est.) | Est. duration | Est. lock window | Locks writes | Down |`);
  L.push(`| --- | --- | --- | --- | --- | --- | --- | --- |`);
  for (const s of report.steps) {
    L.push(
      `| ${mdCell(s.step)} | ${mdCell(s.ops.join("+"))} | ${mdCell(s.tables.join(", "))} | ${s.rows === null ? "?" : formatRows(s.rows)} | ${formatEst(s.estimate.durationMs)} | ${formatEst(s.estimate.lockWindowMs)} | ${s.estimate.locksWrites ? "yes" : "no (brief)"} | ${s.downFile ? "✓" : "✗"} |`,
    );
  }
  L.push("");
  L.push(
    `Totals (estimated): duration ${formatEst(report.totals.durationMs)} · write-lock ${formatEst(report.totals.lockWindowMs)} · worst step \`${report.totals.worstLockStep ?? "—"}\` at ${formatEst(report.totals.worstLockMs)}`,
  );
  L.push("");
  L.push("## Rollback rehearsal");
  L.push("");
  L.push(`| Step | Down verdict | Detail |`);
  L.push(`| --- | --- | --- |`);
  for (const s of report.steps) {
    L.push(`| ${mdCell(s.step)} | ${s.rollback.status} | ${mdCell(s.rollback.detail)} |`);
  }
  L.push("");
  if (report.findings.length > 0) {
    L.push("## Findings");
    L.push("");
    L.push(`| CODE | SEVERITY | STEP | TITLE | DETAIL | FIX |`);
    L.push(`| --- | --- | --- | --- | --- | --- |`);
    for (const f of report.findings) {
      L.push(
        `| ${f.code} | ${f.severity} | ${mdCell(f.step)} | ${mdCell(f.title)} | ${mdCell(f.detail)} | ${mdCell(f.fix)} |`,
      );
    }
    L.push("");
  }
  L.push("## Suggested gate");
  L.push("");
  L.push("```bash");
  L.push(`migrationrehearsal gate ${report.meta.dir} --max-lock-sec 30`);
  L.push("```");
  L.push("");
  return L.join("\n");
}

// ── CSV export (per-step rows) ───────────────────────────────────────────────

/** Quote a cell when it contains a quote, comma or newline; double inner quotes. */
function csvCell(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** One flat CSV table — one row per migration step. */
export function reportToCsv(report: RehearsalReport): string {
  const header = [
    "step",
    "order",
    "layout",
    "ops",
    "tables",
    "rows_est",
    "estimated_duration_ms",
    "estimated_lock_window_ms",
    "locks_writes",
    "down_file",
    "rollback_status",
    "finding_codes",
  ];
  const lines = [header.join(",")];
  for (const s of report.steps) {
    const codes = report.findings.filter((f) => f.step === s.step).map((f) => f.code);
    lines.push(
      [
        csvCell(s.step),
        String(s.order),
        s.layout,
        csvCell(s.ops.join("+")),
        csvCell(s.tables.join(";")),
        s.rows === null ? "" : String(s.rows),
        String(s.estimate.durationMs),
        String(s.estimate.lockWindowMs),
        s.estimate.locksWrites ? "true" : "false",
        csvCell(s.downFile ?? ""),
        s.rollback.status,
        csvCell(codes.join(";")),
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}
