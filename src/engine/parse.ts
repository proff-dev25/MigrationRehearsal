/**
 * MigrationRehearsal — tolerant regex-level SQL parsing + migration step discovery.
 *
 * Documented limits (this is a static rehearsal simulator, not a SQL engine):
 *  - statements are recognized by regex, not an AST — exotic syntax falls into the
 *    "other" bucket and is estimated flat, never guessed;
 *  - only `;`-separated statements; `DO $$ … $$` bodies, CTEs and procedural code
 *    are not parsed (the body between $$ quotes is treated as part of one statement);
 *  - string literals are respected when splitting/comment-stripping, so a `;` or
 *    `--` inside quotes cannot break a statement;
 *  - `DROP TABLE a, b` fans out per table; schema-qualified names keep their last
 *    component for matching.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { MigrationStep, Statement, StatementOp, StatsManifest, TableStat } from "./types";

// ── SQL hygiene: comments out, statements split, line numbers kept ──────────

interface RawStatement {
  sql: string;
  line: number;
}

/** Strip `--` and block comments (string-literal aware) from SQL text. */
export function stripComments(sql: string): string {
  let out = "";
  let inString = false;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (inString) {
      out += ch;
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === "'") {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Split on `;` (string-aware), returning trimmed statements with 1-based line numbers. */
export function splitStatements(sql: string): RawStatement[] {
  const clean = stripComments(sql);
  const out: RawStatement[] = [];
  let buf = "";
  let startLine = 1;
  let line = 1;
  let inString = false;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === "\n") line += 1;
    if (inString) {
      buf += ch;
      if (ch === "'") {
        if (clean[i + 1] === "'") {
          buf += "'";
          i += 1;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
      buf += ch;
      continue;
    }
    if (ch === ";") {
      const trimmed = buf.trim().replace(/\s+/g, " ");
      if (trimmed) out.push({ sql: trimmed, line: startLine });
      buf = "";
      startLine = line + 1;
      continue;
    }
    if (!buf.trim() && ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") startLine = line;
    buf += ch;
  }
  const tail = buf.trim().replace(/\s+/g, " ");
  if (tail) out.push({ sql: tail, line: startLine });
  return out;
}

// ── helpers ──────────────────────────────────────────────────────────────────

/** "public.orders" → "orders"; `"Orders"` → Orders (matched case-insensitively later). */
export function normalizeTableName(raw: string): string {
  const noQuotes = raw.replace(/"/g, "").trim();
  const parts = noQuotes.split(".");
  return (parts[parts.length - 1] ?? noQuotes).trim();
}

/** Content of the first balanced (...) group starting at `openIdx` (string-aware). */
function balancedBody(sql: string, openIdx: number): { body: string; end: number } | null {
  let depth = 0;
  let inString = false;
  for (let i = openIdx; i < sql.length; i += 1) {
    const ch = sql[i];
    if (inString) {
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          i += 1;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === "'") inString = true;
    else if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return { body: sql.slice(openIdx + 1, i), end: i };
    }
  }
  return null;
}

const TABLE_CONSTRAINT_RE =
  /^(constraint|primary|unique|foreign|check|exclude|key|index)\b/i;

/**
 * Extract (name, type) pairs from a CREATE TABLE body — best effort, for the
 * schema tracker that powers narrowing detection (M002). Constraint lines are skipped.
 */
export function parseCreateTableColumns(body: string): { name: string; type: string }[] {
  const cols: { name: string; type: string }[] = [];
  // split on top-level commas
  const items: string[] = [];
  let depth = 0;
  let cur = "";
  let inString = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (inString) {
      cur += ch;
      if (ch === "'") inString = false;
      continue;
    }
    if (ch === "'") {
      inString = true;
      cur += ch;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      items.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  items.push(cur);

  for (const raw of items) {
    const item = raw.trim().replace(/\s+/g, " ");
    if (!item || TABLE_CONSTRAINT_RE.test(item)) continue;
    const m = /^"?([\w$]+)"?\s+([a-zA-Z]+(?:\s+(?:precision|varying|without|with|zone|time))?(?:\s*\(\s*\d+\s*(?:,\s*\d+)?\s*\))?)/.exec(item);
    if (!m) continue;
    cols.push({ name: m[1], type: m[2] });
  }
  return cols;
}

/** Detect whether an ALTER tail sets NOT NULL / carries a DEFAULT, and clean the bare type. */
function splitAlterTail(tail: string): { type: string; notNull: boolean; hasDefault: boolean } {
  const notNull = /\bnot\s+null\b/i.test(tail);
  const hasDefault = /\bdefault\b/i.test(tail);
  let type = tail;
  type = type.replace(/\bnot\s+null\b/gi, " ");
  type = type.replace(/\bnull\b/gi, " ");
  type = type.replace(/\bdefault\b.*$/i, " ");
  type = type.replace(/\bcollate\b.*$/i, " ");
  type = type.replace(/\breferences\b.*$/i, " ");
  type = type.replace(/\bcheck\b.*$/i, " ");
  type = type.replace(/\bon\s+(delete|update)\b.*$/i, " ");
  type = type.replace(/\bprimary\s+key\b/gi, " ");
  type = type.replace(/\bunique\b/gi, " ");
  type = type.replace(/\bauto_increment\b/gi, " ");
  type = type.trim().replace(/\s+/g, " ");
  return { type, notNull, hasDefault };
}

function usingGin(sql: string): string | undefined {
  const m = /\busing\s+(gin|gist|brin|spgist)\b/i.exec(sql);
  return m ? m[1].toLowerCase() : undefined;
}

// ── statement recognition ────────────────────────────────────────────────────

/**
 * Recognize one cleaned statement. Tolerant and case-insensitive. Returns null
 * for empty input. BEGIN/COMMIT markers come back with `marker` set.
 */
export function recognizeStatement(rawSql: string, line: number): Statement | null {
  const sql = rawSql.trim().replace(/\s+/g, " ");
  if (!sql) return null;
  const base = { sql, line };

  // transaction markers (kept for transaction analysis, excluded from DDL)
  if (/^begin(\s+(work|transaction))?$|^start\s+transaction$/i.test(sql)) {
    return { ...base, op: "other", tables: [], marker: "begin" };
  }
  if (/^commit(\s+(work|transaction))?$/i.test(sql)) {
    return { ...base, op: "other", tables: [], marker: "commit" };
  }

  // CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] name? ON table [USING m] (...)
  const createIndex =
    /^create\s+(unique\s+)?index\s+(concurrently\s+)?(if\s+not\s+exists\s+)?(?:(\w+|"[^"]+")\s+)?on\s+([\w".]+)\s*/i.exec(sql);
  if (createIndex) {
    const using = usingGin(sql);
    return {
      ...base,
      op: using ? "indexBuildGin" : "indexBuild",
      tables: [normalizeTableName(createIndex[5])],
      indexName: createIndex[4]?.replace(/"/g, ""),
      unique: Boolean(createIndex[1]?.trim()),
      concurrently: Boolean(createIndex[2]?.trim()),
      using,
    };
  }

  // DROP INDEX [CONCURRENTLY] [IF EXISTS] name [ON table]  (down migrations use this)
  const dropIndex = /^drop\s+index\s+(concurrently\s+)?(if\s+exists\s+)?([\w"]+)(\s+on\s+([\w".]+))?/i.exec(sql);
  if (dropIndex) {
    return {
      ...base,
      op: "dropIndex",
      tables: dropIndex[5] ? [normalizeTableName(dropIndex[5])] : [],
      indexName: dropIndex[3].replace(/"/g, ""),
      concurrently: Boolean(dropIndex[1]?.trim()),
    };
  }

  // DROP TABLE [IF EXISTS] a, b [CASCADE|RESTRICT]
  const dropTable = /^drop\s+table\s+(if\s+exists\s+)?(.+?)(\s+cascade|\s+restrict)?$/i.exec(sql);
  if (dropTable) {
    const tables = dropTable[2]
      .split(",")
      .map((t) => normalizeTableName(t))
      .filter((t) => /^[\w$]+$/.test(t));
    return { ...base, op: "dropTable", tables };
  }

  // ALTER TABLE <t> …  (the big family — ordered most-specific first)
  const alter = /^alter\s+table\s+(if\s+exists\s+)?([\w".]+)\s+(.*)$/i.exec(sql);
  if (alter) {
    const table = normalizeTableName(alter[2]);
    const rest = alter[3].trim();

    // ADD CONSTRAINT … FOREIGN KEY
    const fk =
      /^add\s+constraint\s+([\w"]+)\s+foreign\s+key\s*\([^)]*\)\s*references\s+([\w".]+)\s*(\([^)]*\))?\s*(not\s+valid)?/i.exec(rest);
    if (fk) {
      return {
        ...base,
        op: "foreignKey",
        tables: [...new Set([table, normalizeTableName(fk[2])])],
        constraintName: fk[1].replace(/"/g, ""),
        refTable: normalizeTableName(fk[2]),
        notValid: Boolean(fk[4]?.trim()),
      };
    }

    // ADD CONSTRAINT … UNIQUE (index build)
    const uq = /^add\s+constraint\s+([\w"]+)\s+unique\s*\(/i.exec(rest);
    if (uq) {
      return { ...base, op: "uniqueConstraint", tables: [table], constraintName: uq[1].replace(/"/g, ""), unique: true };
    }

    // ADD [UNIQUE] INDEX … (MySQL)
    const mysqlIdx = /^add\s+(unique\s+)?(?:index|key)\s+(if\s+not\s+exists\s+)?(?:(\w+|"[^"]+")\s+)?(using\s+\w+\s+)?\(/i.exec(rest);
    if (mysqlIdx) {
      const using = usingGin(sql);
      return {
        ...base,
        op: using ? "indexBuildGin" : "indexBuild",
        tables: [table],
        indexName: mysqlIdx[3]?.replace(/"/g, ""),
        unique: Boolean(mysqlIdx[1]?.trim()),
        using,
      };
    }

    // DROP COLUMN
    const dropCol = /^drop\s+(?:column\s+)?(if\s+exists\s+)?([\w"]+)/i.exec(rest);
    if (dropCol) {
      return { ...base, op: "dropColumn", tables: [table], column: dropCol[2].replace(/"/g, "") };
    }

    // ALTER [COLUMN] c TYPE type [USING …]  (Postgres)
    const typeChange = /^alter\s+(?:column\s+)?([\w"]+)\s+type\s+([^,]+?)(\s+using\b.*)?$/i.exec(rest);
    if (typeChange) {
      return {
        ...base,
        op: "typeChange",
        tables: [table],
        column: typeChange[1].replace(/"/g, ""),
        type: typeChange[2].trim(),
      };
    }

    // ALTER [COLUMN] c SET NOT NULL
    const setNotNull = /^alter\s+(?:column\s+)?([\w"]+)\s+set\s+not\s+null$/i.exec(rest);
    if (setNotNull) {
      return { ...base, op: "notNull", tables: [table], column: setNotNull[1].replace(/"/g, ""), notNull: true };
    }

    // MODIFY [COLUMN] c type …  (MySQL type change)
    const modify = /^modify\s+(?:column\s+)?([\w"]+)\s+(.+)$/i.exec(rest);
    if (modify) {
      const tail = splitAlterTail(modify[2]);
      return {
        ...base,
        op: "typeChange",
        tables: [table],
        column: modify[1].replace(/"/g, ""),
        type: tail.type,
        notNull: tail.notNull,
        hasDefault: tail.hasDefault,
      };
    }

    // ADD [COLUMN] [IF NOT EXISTS] c type …  — checked LAST so CONSTRAINT/INDEX/UNIQUE win
    const addCol = /^add\s+(?:column\s+)?(if\s+not\s+exists\s+)?([\w"]+)\s+(.+)$/i.exec(rest);
    if (addCol) {
      const tail = splitAlterTail(addCol[3]);
      return {
        ...base,
        op: "addColumn",
        tables: [table],
        column: addCol[2].replace(/"/g, ""),
        type: tail.type,
        notNull: tail.notNull,
        hasDefault: tail.hasDefault,
      };
    }

    return { ...base, op: "other", tables: [table] };
  }

  // CREATE TABLE [IF NOT EXISTS] t ( … )
  const createTable =
    /^create\s+(?:unlogged\s+|temp(?:orary)\s+|global\s+|local\s+)*table\s+(if\s+not\s+exists\s+)?([\w".]+)\s*\(/i.exec(sql);
  if (createTable) {
    const open = sql.indexOf("(", createTable.index + createTable[0].length - 1);
    const body = open >= 0 ? balancedBody(sql, open) : null;
    return {
      ...base,
      op: "createTable",
      tables: [normalizeTableName(createTable[2])],
      columns: body ? parseCreateTableColumns(body.body) : [],
    };
  }

  return { ...base, op: "other", tables: [] };
}

export interface ParsedSql {
  /** Recognized statements in order, BEGIN/COMMIT markers EXCLUDED. */
  statements: Statement[];
  /** For each BEGIN…COMMIT block: the number of DDL statements inside. */
  transactionDdlCounts: number[];
}

/** Parse one SQL file: split → recognize → collect transaction statistics. */
export function parseSql(sqlText: string): ParsedSql {
  const raws = splitStatements(sqlText);
  const statements: Statement[] = [];
  const transactionDdlCounts: number[] = [];
  let inTxn = false;
  let txnDdl = 0;
  for (const raw of raws) {
    const stmt = recognizeStatement(raw.sql, raw.line);
    if (!stmt) continue;
    if (stmt.marker === "begin") {
      inTxn = true;
      txnDdl = 0;
      continue;
    }
    if (stmt.marker === "commit") {
      if (inTxn) transactionDdlCounts.push(txnDdl);
      inTxn = false;
      txnDdl = 0;
      continue;
    }
    if (inTxn) txnDdl += 1;
    statements.push(stmt);
  }
  return { statements, transactionDdlCounts };
}

// ── migration step discovery ─────────────────────────────────────────────────

const PRISMA_DIR_RE = /^\d{6,}[_-][\w-]+$/;

/**
 * Discover ordered migration steps in a migrations directory.
 *  - plain layout: `NNN_name.sql` (+ optional `NNN_name.down.sql`)
 *  - prisma layout: `<timestamp>_<name>/migration.sql` (+ optional `down.sql`)
 * Sorted by numeric prefix, then name. Deterministic.
 */
export function discoverSteps(migrationsDir: string): MigrationStep[] {
  const entries = readdirSync(migrationsDir, { withFileTypes: true });

  // Prisma layout: subfolders with migration.sql
  const prismaDirs = entries
    .filter((e) => e.isDirectory() && PRISMA_DIR_RE.test(e.name))
    .map((e) => e.name)
    .sort();
  const prismaSteps: MigrationStep[] = [];
  for (const d of prismaDirs) {
    const upFile = join(migrationsDir, d, "migration.sql");
    if (!existsSync(upFile)) continue;
    const downFile = join(migrationsDir, d, "down.sql");
    const order = Number.parseInt(d, 10);
    prismaSteps.push({
      step: d,
      order: Number.isFinite(order) ? order : Number.MAX_SAFE_INTEGER,
      layout: "prisma",
      upFile,
      downFile: existsSync(downFile) ? downFile : null,
      upSql: readFileSync(upFile, "utf8"),
      downSql: existsSync(downFile) ? readFileSync(downFile, "utf8") : null,
      statements: [],
      tables: [],
      transactionDdlCount: null,
    });
  }
  if (prismaSteps.length > 0) {
    for (const s of prismaSteps) {
      const parsed = parseSql(s.upSql);
      s.statements = parsed.statements;
      s.transactionDdlCount = parsed.transactionDdlCounts.length > 0 ? Math.max(...parsed.transactionDdlCounts) : null;
      s.tables = [...new Set(parsed.statements.flatMap((st) => st.tables))].sort();
    }
    return prismaSteps;
  }

  // Plain layout: NNN_name.sql (skip *.down.sql files as steps)
  const upFiles = entries
    .filter((e) => e.isFile() && /\.sql$/i.test(e.name) && !/\.down\.sql$/i.test(e.name))
    .map((e) => e.name)
    .filter((n) => /^\d+/.test(n))
    .sort();
  const steps: MigrationStep[] = [];
  for (const name of upFiles) {
    const upFile = join(migrationsDir, name);
    const stem = name.replace(/\.sql$/i, "");
    const downName = `${stem}.down.sql`;
    const downFile = join(migrationsDir, downName);
    const order = Number.parseInt(name, 10);
    const upSql = readFileSync(upFile, "utf8");
    const parsed = parseSql(upSql);
    steps.push({
      step: name,
      order: Number.isFinite(order) ? order : Number.MAX_SAFE_INTEGER,
      layout: "sql",
      upFile,
      downFile: existsSync(downFile) ? downFile : null,
      upSql,
      downSql: existsSync(downFile) ? readFileSync(downFile, "utf8") : null,
      statements: parsed.statements,
      tables: [...new Set(parsed.statements.flatMap((st) => st.tables))].sort(),
      transactionDdlCount: parsed.transactionDdlCounts.length > 0 ? Math.max(...parsed.transactionDdlCounts) : null,
    });
  }
  return steps.sort((a, b) => a.order - b.order || (a.step < b.step ? -1 : a.step > b.step ? 1 : 0));
}

// ── stats manifest (tables.json) ─────────────────────────────────────────────

/**
 * Load + validate a tables.json stats manifest. The first candidate that exists
 * wins; when none exist the manifest is `found: false` with no tables (every
 * touched table then trips M008 — blast radius unknowable).
 * Valid shape: `{ "tables": { "<name>": { "rows": n, "avgRowBytes": n } } }`.
 */
export function loadManifest(candidates: string[]): StatsManifest {
  for (const candidate of candidates) {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(candidate, "utf8"));
    } catch (err) {
      throw new Error(
        `stats manifest is not valid JSON: ${candidate} (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    if (typeof raw !== "object" || raw === null) {
      throw new Error(`stats manifest must be a JSON object with a "tables" map: ${candidate}`);
    }
    const tablesRaw = (raw as { tables?: unknown }).tables;
    if (typeof tablesRaw !== "object" || tablesRaw === null || Array.isArray(tablesRaw)) {
      throw new Error(`stats manifest must contain a "tables" object: ${candidate}`);
    }
    const tables: TableStat[] = [];
    for (const [name, value] of Object.entries(tablesRaw as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null) {
        throw new Error(`stats manifest table "${name}" must be an object with "rows" (and optional "avgRowBytes")`);
      }
      const v = value as { rows?: unknown; avgRowBytes?: unknown };
      const rows = typeof v.rows === "number" ? v.rows : Number(v.rows);
      if (!Number.isFinite(rows) || rows < 0) {
        throw new Error(`stats manifest table "${name}" has an invalid "rows" value (expected a number ≥ 0)`);
      }
      const bytes = typeof v.avgRowBytes === "number" ? v.avgRowBytes : Number(v.avgRowBytes ?? 0);
      if (!Number.isFinite(bytes) || bytes < 0) {
        throw new Error(`stats manifest table "${name}" has an invalid "avgRowBytes" value (expected a number ≥ 0)`);
      }
      tables.push({ name, rows, avgRowBytes: bytes });
    }
    tables.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return {
      path: candidate,
      found: true,
      tables,
      known: new Set(tables.map((t) => t.name.toLowerCase())),
    };
  }
  return { path: null, found: false, tables: [], known: new Set() };
}

// ── directory resolution ─────────────────────────────────────────────────────

export interface ResolvedTarget {
  /** The directory the user pointed at (absolute). */
  root: string;
  /** The migrations directory actually used (root, or root/migrations when present). */
  migrationsDir: string;
  /** tables.json candidates, first existing wins. */
  manifestCandidates: string[];
  /** "wrapped" when root/migrations was used, "flat" when root itself holds the steps. */
  layout: "wrapped" | "flat";
}

/**
 * Accept either a "wrapped" directory (`<dir>/migrations/` + `<dir>/tables.json`,
 * the bundled fixture's shape) or the migrations directory itself (manifest in
 * the dir or its parent). Throws with an actionable message when unusable.
 */
export function resolveTarget(input: string): ResolvedTarget {
  const root = resolve(input);
  if (!existsSync(root)) throw new Error(`rehearsal target does not exist: ${input}`);
  const st = statSync(root);
  if (!st.isDirectory()) throw new Error(`rehearsal target is not a directory: ${input}`);

  const wrapped = join(root, "migrations");
  if (existsSync(wrapped) && statSync(wrapped).isDirectory()) {
    return {
      root,
      migrationsDir: wrapped,
      manifestCandidates: [join(root, "tables.json"), join(wrapped, "tables.json")],
      layout: "wrapped",
    };
  }
  return {
    root,
    migrationsDir: root,
    manifestCandidates: [join(root, "tables.json"), join(resolve(root, ".."), "tables.json")],
    layout: "flat",
  };
}

/** True when the input is an absolute path (server-side resolution uses this). */
export function isAbsolutePath(p: string): boolean {
  return isAbsolute(p);
}

/** Basename helper re-export (used by the CLI/server for display). */
export function baseName(p: string): string {
  return basename(p);
}
