/**
 * MigrationRehearsal — online-migration (OSC) playbook generator (v0.2.0).
 *
 * Turns a RehearsalReport into deterministic, engine-specific recipes for the
 * operations the cost model prices as dangerous:
 *   - index builds / unique constraints WITHOUT CONCURRENTLY  → build online
 *   - type changes (full table rewrite)                        → expand-and-contract
 *   - SET NOT NULL (validation scan)                           → CHECK … NOT VALID dance
 *   - FOREIGN KEY without NOT VALID                            → NOT VALID + VALIDATE
 *   - long DDL transactions (M007 shape)                       → split per statement
 *
 * Statement structure (table/column/index/constraint names) is recovered by
 * re-running the SAME tolerant recognizer (parse.recognizeStatement) over the
 * report's per-step statement strings — deterministic, no guessing. The recipes
 * are generic online-migration templates: validate on staging against your
 * engine version. Same report ⇒ same playbook.
 */

import { recognizeStatement } from "./parse";
import { getVersion } from "./reporter";
import { TOOL_NAME } from "./rehearse";
import type { RehearsalReport, Statement } from "./types";

export interface OscRecipe {
  op: string;
  title: string;
  engine: "postgres" | "mysql" | "any";
  sql: string[];
  notes: string[];
}

export interface OscStep {
  step: string;
  ops: string[];
  recipes: OscRecipe[];
  /** Finding ids for this step (from report.findings) the recipes are based on. */
  basedOnFindings: string[];
}

export interface OscResult {
  meta: { tool: "migrationrehearsal"; version: string; generatedAt: string };
  steps: OscStep[];
  disclaimer: string;
}

export const OSC_DISCLAIMER =
  "Generic online-migration templates — validate on staging against your engine version.";

/** DDL-in-one-transaction threshold — mirrors rule M007. */
const LONG_TXN_DDL = 5;

// ── helpers ──────────────────────────────────────────────────────────────────

/** Content of the LAST balanced (...) group of a single-line statement — index column lists. */
function indexColumns(sql: string): string | null {
  const open = sql.lastIndexOf("(");
  if (open < 0) return null;
  const close = sql.lastIndexOf(")");
  if (close <= open) return null;
  const body = sql.slice(open + 1, close).trim();
  return body || null;
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^\w$]+/g, "_").replace(/^_+|_+$/g, "") || "col";
}

function quotedList(list: string | null): string {
  return list ?? "<columns>";
}

// ── recipes by op ────────────────────────────────────────────────────────────

/** Non-concurrent index build / unique constraint → online build recipes. */
function indexRecipes(s: Statement): OscRecipe[] {
  const table = s.tables[0] ?? "<table>";
  const cols = quotedList(indexColumns(s.sql));
  const name =
    s.indexName ?? s.constraintName ?? `idx_${sanitizeId(table)}_${sanitizeId(cols.split(",")[0] ?? "col")}`;
  const unique = s.unique === true || s.op === "uniqueConstraint";
  const pgVerb = unique ? "CREATE UNIQUE INDEX CONCURRENTLY" : "CREATE INDEX CONCURRENTLY";
  const mysqlVerb = unique ? "ADD UNIQUE INDEX" : "ADD INDEX";
  const recipes: OscRecipe[] = [
    {
      op: s.op,
      title: `Index \`${name}\` on \`${table}\` built without CONCURRENTLY — build it online`,
      engine: "postgres",
      sql: [`${pgVerb} ${name} ON ${table} (${cols});`],
      notes: [
        "CREATE INDEX CONCURRENTLY cannot run inside a transaction block — run it standalone (no BEGIN…COMMIT around it)",
        "takes ~1.6× longer than a plain build in the cost model but never blocks writes",
        "a failed concurrent build leaves an INVALID index — DROP INDEX and retry",
      ],
    },
    {
      op: s.op,
      title: `Index \`${name}\` on \`${table}\` — MySQL online DDL`,
      engine: "mysql",
      sql: [`ALTER TABLE ${table} ${mysqlVerb} ${name} (${cols}), ALGORITHM=INPLACE, LOCK=NONE;`],
      notes: [
        "InnoDB online DDL: ALGORITHM=INPLACE, LOCK=NONE keeps reads and writes flowing (MySQL ≥ 5.6)",
        "older MySQL or very large tables: use gh-ost or pt-online-schema-change instead",
      ],
    },
  ];
  return recipes;
}

/** Type change (full rewrite under ACCESS EXCLUSIVE) → expand-and-contract. */
function typeChangeRecipe(s: Statement): OscRecipe {
  const table = s.tables[0] ?? "<table>";
  const col = s.column ?? "<column>";
  const type = s.type ?? "<new_type>";
  return {
    op: "typeChange",
    title: `\`${table}.${col}\` → \`${type}\` rewrites the whole table — go expand-and-contract`,
    engine: "any",
    sql: [
      `-- 1) expand: add the new column nullable (instant, no rewrite)`,
      `ALTER TABLE ${table} ADD COLUMN ${col}_new ${type};`,
      `-- 2) dual-write ${col}_new in the application, then backfill in batches:`,
      `UPDATE ${table} SET ${col}_new = ${col} WHERE ${col}_new IS NULL LIMIT 10000; -- loop until 0 rows (batch ~10k)`,
      `-- 3) verify the backfill finished:`,
      `SELECT count(*) FROM ${table} WHERE ${col}_new IS NULL; -- must be 0`,
      `-- 4) contract: swap the names in one transaction`,
      `ALTER TABLE ${table} RENAME COLUMN ${col} TO ${col}_old;`,
      `ALTER TABLE ${table} RENAME COLUMN ${col}_new TO ${col};`,
    ],
    notes: [
      "Postgres: ALTER COLUMN TYPE rewrites the whole table under ACCESS EXCLUSIVE — the cost model's worst per-row op (200ns/row)",
      "MySQL: run the change with gh-ost / pt-online-schema-change (change-column) instead of in-place ALTERs on big tables",
      "keep the old column for one release; drop it only after every reader is off it",
    ],
  };
}

/** SET NOT NULL (validation scan) → CHECK constraint NOT VALID dance. */
function notNullRecipe(s: Statement): OscRecipe {
  const table = s.tables[0] ?? "<table>";
  const col = s.column ?? "<column>";
  const cname = `${sanitizeId(table)}_${sanitizeId(col)}_nn`;
  return {
    op: "notNull",
    title: `\`SET NOT NULL\` on \`${table}.${col}\` — validate with a CHECK constraint, not a full scan`,
    engine: "postgres",
    sql: [
      `ALTER TABLE ${table} ADD CONSTRAINT ${cname} CHECK (${col} IS NOT NULL) NOT VALID;`,
      `ALTER TABLE ${table} VALIDATE CONSTRAINT ${cname};`,
      `ALTER TABLE ${table} ALTER COLUMN ${col} SET NOT NULL;`,
    ],
    notes: [
      "NOT VALID adds the CHECK instantly — no scan of existing rows",
      "VALIDATE CONSTRAINT scans under SHARE UPDATE EXCLUSIVE — reads and writes continue",
      "the final SET NOT NULL is then metadata-only (the validated CHECK already proves it) — brief lock",
      "MySQL: no partial validation — add the column nullable, backfill, then enforce NOT NULL via pt-online-schema-change or app-side checks",
    ],
  };
}

/** FOREIGN KEY without NOT VALID → split into instant add + validate. */
function foreignKeyRecipes(s: Statement): OscRecipe[] {
  const table = s.tables[0] ?? "<table>";
  const ref = s.refTable ?? "<parent>";
  const cname = s.constraintName ?? `fk_${sanitizeId(table)}_${sanitizeId(ref)}`;
  const fkCols = /foreign\s+key\s*\(([^)]*)\)/i.exec(s.sql)?.[1]?.trim() ?? "<fk_columns>";
  const refCols = /references\s+[\w".]+\s*\(([^)]*)\)/i.exec(s.sql)?.[1]?.trim() ?? "<ref_columns>";
  const fk = `FOREIGN KEY (${fkCols}) REFERENCES ${ref} (${refCols})`;
  return [
    {
      op: "foreignKey",
      title: `\`FOREIGN KEY ${cname}\` without NOT VALID scans \`${table}\` under a write lock — split it`,
      engine: "postgres",
      sql: [
        `ALTER TABLE ${table} ADD CONSTRAINT ${cname} ${fk} NOT VALID;`,
        `ALTER TABLE ${table} VALIDATE CONSTRAINT ${cname};`,
      ],
      notes: [
        "NOT VALID skips the scan of existing rows — the constraint still applies to new rows immediately",
        "VALIDATE CONSTRAINT scans under SHARE UPDATE EXCLUSIVE — writes continue",
      ],
    },
    {
      op: "foreignKey",
      title: `\`FOREIGN KEY ${cname}\` — MySQL: add it online`,
      engine: "mysql",
      sql: [`ALTER TABLE ${table} ADD CONSTRAINT ${cname} ${fk};`],
      notes: [
        "run during low traffic — the FK build scans both tables",
        "large tables: pt-online-schema-change / gh-ost",
      ],
    },
  ];
}

/** Long DDL transaction → one statement per transaction. */
function transactionSplitRecipe(stmts: Statement[], ddlCount: number): OscRecipe {
  const lines: string[] = ["-- one DDL statement per transaction:"];
  for (const s of stmts) {
    lines.push("BEGIN;", `${s.sql};`, "COMMIT;", "");
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return {
    op: "transactionDdl",
    title: `${ddlCount} DDL statements share one transaction — split them`,
    engine: "any",
    sql: lines,
    notes: [
      "postgres DDL is transactional: every lock taken inside BEGIN…COMMIT is held until COMMIT — one slow DDL holds one lock window",
      "splitting isolates failures — one bad statement no longer rolls back (or locks for) the whole batch",
    ],
  };
}

// ── the playbook ─────────────────────────────────────────────────────────────

/**
 * oscPlaybook(report) → OscResult. Deterministic from the report: one OscStep
 * per migration step that has at least one risky statement (or a long DDL
 * transaction); recipes carry the real table/column/index/constraint names.
 */
export function oscPlaybook(report: RehearsalReport): OscResult {
  const steps: OscStep[] = [];

  for (const step of report.steps) {
    // Recover statement structure with the SAME recognizer the rehearsal used.
    const stmts: Statement[] = step.statements
      .map((sql, i) => recognizeStatement(sql, i + 1))
      .filter((s): s is Statement => s !== null);

    const recipes: OscRecipe[] = [];
    for (const s of stmts) {
      if ((s.op === "indexBuild" || s.op === "uniqueConstraint") && !s.concurrently) {
        recipes.push(...indexRecipes(s));
      } else if (s.op === "typeChange") {
        recipes.push(typeChangeRecipe(s));
      } else if (s.op === "notNull") {
        recipes.push(notNullRecipe(s));
      } else if (s.op === "foreignKey" && !s.notValid) {
        recipes.push(...foreignKeyRecipes(s));
      }
    }
    if (step.transactionDdlCount !== null && step.transactionDdlCount >= LONG_TXN_DDL) {
      recipes.push(transactionSplitRecipe(stmts, step.transactionDdlCount));
    }

    if (recipes.length === 0) continue;
    steps.push({
      step: step.step,
      ops: step.ops,
      recipes,
      basedOnFindings: step.findingIds,
    });
  }

  return {
    meta: { tool: TOOL_NAME, version: getVersion(), generatedAt: new Date().toISOString() },
    steps,
    disclaimer: OSC_DISCLAIMER,
  };
}

// ── markdown rendering (osc command + the UI's copy button) ──────────────────

/** Render an OscResult as a standalone Markdown playbook document. */
export function oscToMarkdown(osc: OscResult): string {
  const L: string[] = [];
  L.push(`# Online-migration playbook — ${osc.meta.tool} v${osc.meta.version}`);
  L.push("");
  L.push(
    `Generated at ${osc.meta.generatedAt} · ${osc.steps.length} step(s) with risky operations · every duration behind these decisions is a cost-model estimate`,
  );
  L.push("");
  if (osc.steps.length === 0) {
    L.push("_No risky operations detected — nothing needs an online migration._");
    L.push("");
  }
  for (const s of osc.steps) {
    L.push(`## ${s.step}`);
    L.push("");
    L.push(
      `ops: \`${s.ops.join(", ")}\`` +
        (s.basedOnFindings.length > 0
          ? ` · findings basis: ${s.basedOnFindings.map((f) => `\`${f}\``).join(", ")}`
          : " · findings basis: —"),
    );
    L.push("");
    for (const r of s.recipes) {
      L.push(`### ${r.title}`);
      L.push("");
      L.push(`op \`${r.op}\` · engine: **${r.engine}**`);
      L.push("");
      L.push("```sql");
      for (const line of r.sql) L.push(line);
      L.push("```");
      L.push("");
      for (const n of r.notes) L.push(`- ${n}`);
      L.push("");
    }
  }
  L.push(`> ${osc.disclaimer}`);
  L.push("");
  return L.join("\n");
}
