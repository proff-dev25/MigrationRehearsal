import { Command, CommanderError } from "commander";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {
  buildTimeline,
  formatEst,
  formatMs,
  gateLines,
  getVersion,
  manifestTable,
  oscPlaybook,
  oscToMarkdown,
  parseScale,
  parseVolumes,
  rehearse,
  reportToCsv,
  reportToJson,
  reportToMarkdown,
  rollbackTable,
  runGate,
  sensitivity,
  stepsTable,
  summaryLines,
  timelineBars,
  findingDetails,
  findingsTable,
} from "../engine/index";
import type { RehearsalReport, SensitivityResult } from "../engine/index";

class UsageError extends Error {}

function failUsage(message: string): never {
  throw new UsageError(message);
}

/**
 * PATH RULE (hard requirement): every path MigrationRehearsal resolves — rehearsal
 * targets, baseline files — is anchored to the package root via import.meta.url,
 * NEVER process.cwd(), so the CLI behaves identically no matter where it is invoked
 * from. Relative arguments resolve against the package directory; absolute paths
 * rehearse migrations folders anywhere on this machine.
 */
const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const FIXTURE_DIR = resolve(PACKAGE_ROOT, "fixtures", "demo-db");

function resolveUserPath(input: string): string {
  return resolve(PACKAGE_ROOT, input);
}

function resolveRehearsalDir(input: string): string {
  const abs = resolveUserPath(input);
  if (!existsSync(abs)) failUsage(`rehearsal target does not exist: ${input}`);
  if (!statSync(abs).isDirectory()) failUsage(`rehearsal target is not a directory: ${input}`);
  return abs;
}

function resolveBaselineFile(file: string): string {
  return resolveUserPath(file);
}

/** cronatlas baseline format: a JSON array of ids or {"ids":[...]}. */
function loadBaselineIds(file: string): string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(resolveBaselineFile(file), "utf8"));
  } catch {
    failUsage(`cannot read baseline file (expected a JSON array of ids or {"ids":[...]}): ${file}`);
  }
  if (Array.isArray(raw)) return raw.map((id) => String(id));
  if (raw && typeof raw === "object" && Array.isArray((raw as { ids?: unknown }).ids)) {
    return (raw as { ids: unknown[] }).ids.map((id) => String(id));
  }
  failUsage(`baseline file format invalid (expected array of ids or {"ids":[...]}): ${file}`);
}

function parseScaleOption(raw: string | undefined): number {
  try {
    return parseScale(raw ?? "1");
  } catch {
    failUsage(`invalid --scale "${raw ?? ""}" (use a number between 0 and 1000, e.g. 0.2 for 20 % volume)`);
  }
}

function parseMaxLockSec(raw: string | undefined): number {
  const n = Number(raw ?? "30");
  if (!Number.isFinite(n) || n <= 0 || n > 3600) {
    failUsage(`invalid --max-lock-sec "${raw ?? ""}" (use a number of seconds between 0 and 3600)`);
  }
  return n;
}

function parseVolumesOption(raw: string | undefined): number[] {
  try {
    return parseVolumes(raw); // undefined → default [20, 50, 100]
  } catch (err) {
    failUsage(err instanceof Error ? err.message : String(err));
  }
}

function parseBudgetSec(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 3600) {
    failUsage(`invalid --budget "${raw}" (use a number of seconds between 1 and 3600)`);
  }
  return n;
}

/** Plain fixed-width table for the additive commands (no ANSI in cells). */
function plainTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]): string =>
    cells.map((c, i) => `${c}${" ".repeat(Math.max(0, widths[i] - c.length))}`).join("  ");
  return [line(headers), widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(line)].join("\n");
}

function printSensitivity(result: SensitivityResult): void {
  const pcts = result.volumes.map((v) => v.scalePct);
  const maxPct = pcts[pcts.length - 1] ?? 0;
  const maxPoint = result.volumes[result.volumes.length - 1];
  console.log(`MigrationRehearsal sensitivity — ${result.meta.dir}`);
  console.log(
    `volumes: ${pcts.map((p) => `${p}%`).join(" ")} · ` +
      (result.budgetSec !== null
        ? `budget ${result.budgetSec}s per step (estimated lock windows vs budget)`
        : "no --budget given (estimated lock windows only)"),
  );
  console.log("");
  console.log("Per-volume summary (all numbers are cost-model estimates)");
  console.log(
    plainTable(
      ["VOLUME", "TOTAL EST. DURATION", "WORST LOCK", "STEPS OVER BUDGET"],
      result.volumes.map((v) => [
        `${v.scalePct}%`,
        formatEst(v.totalDurationMs),
        formatEst(v.maxLockMs),
        v.stepsOverBudget.length === 0
          ? "—"
          : `${v.stepsOverBudget.length} (${v.stepsOverBudget.map((s) => s.step).join(", ")})`,
      ]),
    ),
  );
  console.log("");
  console.log("Per-step estimated lock matrix");
  console.log(
    plainTable(
      ["STEP", "OPS", ...pcts.map((p) => `LOCK @${p}%`), "CLIFF"],
      result.perStep.map((s) => [
        s.step,
        s.ops,
        ...pcts.map((p) => formatMs(s.lockMsByVolume[String(p)] ?? 0)),
        s.overBudgetAt === null ? "—" : `${s.overBudgetAt}%`,
      ]),
    ),
  );
  console.log("");
  if (result.budgetSec !== null) {
    console.log(
      result.cliffPct === null
        ? `no scaling cliff: no volume up to ${maxPct}% produces an estimated lock window over the ${result.budgetSec}s budget`
        : `scaling cliff: first volume where an estimated lock window exceeds the budget — ${result.cliffPct} %`,
    );
    if (maxPoint) {
      console.log(
        `at ${maxPct}%: worst lock ${formatEst(maxPoint.maxLockMs)} · ${maxPoint.stepsOverBudget.length} step(s) over budget · gate would ${maxPoint.gateWouldFail ? "FAIL" : "pass"} (lock budget only)`,
      );
    }
  } else {
    console.log("cliff: n/a — pass --budget <sec> to locate the scaling cliff");
  }
  console.log(result.note);
}

function printRehearsal(report: RehearsalReport): void {
  for (const line of summaryLines(report)) console.log(line);
  console.log("");
  console.log(manifestTable(report).join("\n"));
  console.log("");
  console.log("Estimated per-step timeline (all numbers are cost-model estimates)");
  console.log(stepsTable(report).join("\n"));
  console.log("");
  console.log("Rollback rehearsal (static sanity checks)");
  console.log(rollbackTable(report).join("\n"));
  console.log("");
  console.log("Findings");
  if (report.findings.length === 0) console.log("  (none — every rule passed)");
  else console.log(findingsTable(report).join("\n"));
  console.log("");
  for (const line of findingDetails(report)) console.log(line);
}

/**
 * Golden outcome of the bundled fixture — computed from the engine's real cost-model
 * estimates and hardcoded here (and in README/docs) so regressions surface immediately.
 */
const GOLDEN = {
  steps: 7,
  findings: 7,
  bySeverity: { critical: 1, high: 3, medium: 3, low: 0, info: 0 },
  byCode: { M001: 1, M002: 1, M003: 1, M004: 0, M005: 1, M006: 1, M007: 1, M008: 1 },
  worstLockStep: "004_narrow_code.sql",
  worstLockMs: 2400,
  rollback: { plausible: 6, implausible: 0, absent: 1 },
  gateVerdict: "block",
} as const;

const VERSION = getVersion();

const program = new Command();

program
  .name("migrationrehearsal")
  .description(
    "A static migration rehearsal simulator — walks SQL migration steps against a prod-shape stats manifest, estimates durations and write-lock windows, rehearses rollbacks and gates on a downtime budget. Never touches a database: every number is a documented cost-model estimate.",
  )
  .version(VERSION, "-V, --version", "output the version number")
  .exitOverride();

program.addHelpText(
  "after",
  `
Examples:
  $ migrationrehearsal snapshot fixtures/demo-db
  $ migrationrehearsal rehearse fixtures/demo-db
  $ migrationrehearsal rehearse fixtures/demo-db --scale 0.2
  $ migrationrehearsal rehearse /path/to/migrations --json
  $ migrationrehearsal report fixtures/demo-db
  $ migrationrehearsal gate fixtures/demo-db --max-lock-sec 30
  $ migrationrehearsal gate fixtures/demo-db --max-lock-sec 30 --baseline baseline.json
  $ migrationrehearsal demo
  $ migrationrehearsal sensitivity fixtures/demo-db --budget 30
  $ migrationrehearsal sensitivity fixtures/demo-db --volumes "10,25,50,100" --budget 5 --json
  $ migrationrehearsal osc fixtures/demo-db --out playbook.md

Exit codes:
  0  clean / within budget / demo ran
  1  gate failed (downtime budget blown or critical/high finding without baseline)
  2  usage error (bad dir, bad scale, bad baseline)
`,
);

program
  .command("snapshot")
  .description("validate tables.json + list the discovered migration steps (no findings, always exit 0)")
  .argument("[dir]", "migrations folder (or a folder containing migrations/ + tables.json)", "fixtures/demo-db")
  .option("--scale <n>", "rehearse at this fraction of prod volume (0 < n ≤ 1000)", "1")
  .action((dir: string, opts: { scale?: string }) => {
    const scale = parseScaleOption(opts.scale);
    const report = rehearse(resolveRehearsalDir(dir), scale);
    for (const line of summaryLines(report)) console.log(line);
    console.log("");
    console.log(manifestTable(report).join("\n"));
    console.log("");
    const rows = report.steps.map((s) => [
      String(s.order),
      s.step,
      s.layout,
      String(s.statements.length),
      s.ops.join("+"),
      s.tables.join(", ") || "—",
      s.downFile ? "✓" : "✗",
    ]);
    const widths = ["ORDER", "STEP", "LAYOUT", "STMTS", "OPS", "TABLES", "DOWN"].map((h, i) =>
      Math.max(h.length, ...rows.map((r) => r[i].length)),
    );
    const line = (cells: string[]): string => cells.map((c, i) => `${c}${" ".repeat(Math.max(0, widths[i] - c.length))}`).join("  ");
    console.log(line(["ORDER", "STEP", "LAYOUT", "STMTS", "OPS", "TABLES", "DOWN"]));
    console.log(widths.map((w) => "-".repeat(w)).join("  "));
    for (const r of rows) console.log(line(r));
    console.log("");
    console.log(`${report.steps.length} step(s) discovered · manifest ${report.manifest.found ? "ok" : "MISSING (every table will trip M008)"}`);
  });

program
  .command("rehearse")
  .description("full rehearsal: per-step timeline + findings + estimated durations/lock windows (always exit 0)")
  .argument("[dir]", "migrations folder (or a folder containing migrations/ + tables.json)", "fixtures/demo-db")
  .option("--scale <n>", "rehearse at this fraction of prod volume (0 < n ≤ 1000)", "1")
  .option("--json", "print the full report as JSON instead of tables")
  .action((dir: string, opts: { scale?: string; json?: boolean }) => {
    const scale = parseScaleOption(opts.scale);
    const report = rehearse(resolveRehearsalDir(dir), scale);
    if (opts.json) {
      process.stdout.write(reportToJson(report));
      return;
    }
    printRehearsal(report);
    console.log("Estimated migration timeline");
    console.log(timelineBars(buildTimeline(report)).join("\n"));
  });

program
  .command("report")
  .description("render the rehearsal as a standalone Markdown document on stdout")
  .argument("[dir]", "migrations folder (or a folder containing migrations/ + tables.json)", "fixtures/demo-db")
  .action((dir: string) => {
    const report = rehearse(resolveRehearsalDir(dir), 1);
    process.stdout.write(reportToMarkdown(report));
  });

program
  .command("gate")
  .description("exit 1 if any estimated write-lock window exceeds --max-lock-sec or a critical/high finding survives the baseline")
  .argument("[dir]", "migrations folder (or a folder containing migrations/ + tables.json)", "fixtures/demo-db")
  .option("--max-lock-sec <s>", "downtime budget in seconds (max estimated write-lock window per step)", "30")
  .option("--baseline <file>", "baseline JSON (array of ids or {ids:[...]}) to exclude")
  .action((dir: string, opts: { maxLockSec?: string; baseline?: string }) => {
    const maxLockSec = parseMaxLockSec(opts.maxLockSec);
    const baselineIds = opts.baseline ? loadBaselineIds(opts.baseline) : [];
    const report = rehearse(resolveRehearsalDir(dir), 1);
    const gate = runGate(report, maxLockSec, baselineIds);
    console.log(gateLines(gate, maxLockSec).join("\n"));
    if (gate.verdict === "block") {
      process.exitCode = 1;
      return;
    }
    const excluded = report.findings.filter((f) => baselineIds.includes(f.id)).length;
    const note = excluded > 0 ? ` (${excluded} finding(s) excluded by baseline)` : "";
    console.log(`worst step is within budget and no critical/high finding survived the baseline${note}`);
  });

program
  .command("sensitivity")
  .description("re-rehearse at several volumes and compare estimated lock windows against a budget — informational, always exit 0")
  .argument("[dir]", "migrations folder (or a folder containing migrations/ + tables.json)", "fixtures/demo-db")
  .option("--volumes <list>", "comma-separated volume percentages (1–6 integers, 5–100)", "20,50,100")
  .option("--budget <sec>", "downtime budget in seconds (1–3600) — enables the scaling-cliff analysis")
  .option("--json", "print the SensitivityResult JSON instead of tables")
  .action((dir: string, opts: { volumes?: string; budget?: string; json?: boolean }) => {
    const volumes = parseVolumesOption(opts.volumes);
    const budgetSec = parseBudgetSec(opts.budget);
    const result = sensitivity(resolveRehearsalDir(dir), volumes, budgetSec);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    printSensitivity(result);
    // exit 0 always — the sweep is informational, the gate is the blocker
  });

program
  .command("osc")
  .description("render the online-migration (OSC) playbook for the risky operations as Markdown on stdout")
  .argument("[dir]", "migrations folder (or a folder containing migrations/ + tables.json)", "fixtures/demo-db")
  .option("--out <file>", "write the Markdown playbook to this file instead of stdout")
  .option("--json", "print the OscResult JSON instead of Markdown")
  .action((dir: string, opts: { out?: string; json?: boolean }) => {
    const report = rehearse(resolveRehearsalDir(dir), 1);
    const osc = oscPlaybook(report);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(osc, null, 2)}\n`);
      return;
    }
    const markdown = oscToMarkdown(osc);
    if (opts.out) {
      const target = resolveUserPath(opts.out);
      writeFileSync(target, markdown, "utf8");
      const recipeCount = osc.steps.reduce((n, s) => n + s.recipes.length, 0);
      console.log(`playbook written: ${target} (${osc.steps.length} step(s) · ${recipeCount} recipe(s))`);
      return;
    }
    process.stdout.write(markdown);
  });

program
  .command("demo")
  .description("rehearse the bundled fixture, verify the golden counts (exit 1 on mismatch)")
  .action(() => {
    let report: RehearsalReport;
    try {
      report = rehearse(FIXTURE_DIR, 1);
    } catch (err) {
      console.error(`demo fixture missing or unreadable: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
    printRehearsal(report);
    console.log("Estimated migration timeline");
    console.log(timelineBars(buildTimeline(report)).join("\n"));
    console.log("");
    console.log("Gate preview (--max-lock-sec 30, empty baseline — informational; run `gate` for exit 1):");
    const gate = runGate(report, 30, []);
    for (const line of gateLines(gate, 30)) console.log(`  ${line}`);
    console.log("");
    console.log("Golden verification (fixtures/demo-db):");
    const checks: Array<[string, boolean, string]> = [
      ["steps", report.steps.length === GOLDEN.steps, `${report.steps.length} (expected ${GOLDEN.steps})`],
      ["findings", report.stats.total === GOLDEN.findings, `${report.stats.total} (expected ${GOLDEN.findings})`],
      ...Object.entries(GOLDEN.bySeverity).map(
        ([sev, n]) =>
          [
            `severity ${sev}`,
            report.stats.bySeverity[sev as keyof typeof report.stats.bySeverity] === n,
            `${report.stats.bySeverity[sev as keyof typeof report.stats.bySeverity]} (expected ${n})`,
          ] as [string, boolean, string],
      ),
      ...Object.entries(GOLDEN.byCode).map(
        ([code, n]) =>
          [`rule ${code}`, (report.stats.byCode[code] ?? 0) === n, `${report.stats.byCode[code] ?? 0} (expected ${n})`] as [string, boolean, string],
      ),
      [
        "worst estimated lock step",
        report.totals.worstLockStep === GOLDEN.worstLockStep,
        `${report.totals.worstLockStep ?? "—"} (expected ${GOLDEN.worstLockStep})`,
      ],
      [
        "worst estimated lock",
        report.totals.worstLockMs === GOLDEN.worstLockMs,
        `${formatEst(report.totals.worstLockMs)} (${report.totals.worstLockMs}ms, expected ${GOLDEN.worstLockMs}ms)`,
      ],
      [
        "rollback plausible",
        report.rollback.plausible === GOLDEN.rollback.plausible,
        `${report.rollback.plausible} (expected ${GOLDEN.rollback.plausible})`,
      ],
      [
        "rollback implausible",
        report.rollback.implausible === GOLDEN.rollback.implausible,
        `${report.rollback.implausible} (expected ${GOLDEN.rollback.implausible})`,
      ],
      [
        "rollback absent",
        report.rollback.absent === GOLDEN.rollback.absent,
        `${report.rollback.absent} (expected ${GOLDEN.rollback.absent})`,
      ],
      [
        "gate verdict at 30s budget",
        gate.verdict === GOLDEN.gateVerdict,
        `${gate.verdict} (expected ${GOLDEN.gateVerdict})`,
      ],
    ];
    let allOk = true;
    for (const [name, ok, actual] of checks) {
      allOk = allOk && ok;
      console.log(`  ${ok ? "✓" : "✗"} ${name}: ${actual}`);
    }
    console.log(allOk ? "\n✓ golden outcome verified — README and docs match reality" : "\n✗ golden MISMATCH — update GOLDEN in src/cli/index.ts, README and docs");
    process.exitCode = allOk ? 0 : 1;
  });

async function main(): Promise<void> {
  try {
    await program.parseAsync(process.argv);
  } catch (err) {
    if (err instanceof CommanderError) {
      process.exitCode = err.code === "commander.helpDisplayed" || err.code === "commander.version" ? 0 : 2;
      return;
    }
    const message = err instanceof UsageError ? err.message : err instanceof Error ? err.message : String(err);
    console.error(`migrationrehearsal: ${message}`);
    process.exitCode = 2;
  }
}

void main();
