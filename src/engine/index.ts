/**
 * MigrationRehearsal engine — public surface.
 * rehearse() is the scan() equivalent: everything (CLI, server, gate, timeline)
 * is a pure function of its output.
 */
export { parseScale, rehearse, runGate, buildTimeline, checkRollback, TOOL_NAME } from "./rehearse";
export {
  getVersion,
  reportToJson,
  reportToMarkdown,
  reportToCsv,
  summaryLines,
  manifestTable,
  stepsTable,
  timelineBars,
  findingsTable,
  findingDetails,
  rollbackTable,
  gateLines,
} from "./reporter";
export { loadManifest, discoverSteps, resolveTarget, parseSql, recognizeStatement, stripComments } from "./parse";
export { estimateStatement, typeWidth, formatMs, formatEst, formatRows, formatBytes, BIG_TABLE_ROWS } from "./costs";
export { evaluateStep, sortFindings } from "./rules";
export { parseVolumes, sensitivity, DEFAULT_VOLUMES } from "./sensitivity";
export type { VolumePoint, StepSensitivity, SensitivityResult } from "./sensitivity";
export { oscPlaybook, oscToMarkdown, OSC_DISCLAIMER } from "./osc";
export type { OscRecipe, OscStep, OscResult } from "./osc";
export type {
  Severity,
  TableStat,
  StatsManifest,
  Statement,
  StatementOp,
  MigrationStep,
  Estimate,
  RollbackCheck,
  RollbackStatus,
  Finding,
  StepResult,
  RehearsalReport,
  GateResult,
  TimelineResult,
  TimelineStep,
} from "./types";
