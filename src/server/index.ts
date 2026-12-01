/**
 * MigrationRehearsal web server — Express on port 3114 (override with PORT).
 * Rehearses the bundled fixture on boot (like every sibling tool) and serves a
 * vanilla-JS UI plus a JSON API. Static rehearsal only — no database is ever
 * contacted; every duration/lock number in every response is an ESTIMATE.
 */
import express from "express";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { buildTimeline, getVersion, oscPlaybook, parseVolumes, parseScale, rehearse, reportToCsv, reportToMarkdown, runGate, sensitivity } from "../engine/index";
import { renderMarkdown } from "../md";
import type { RehearsalReport } from "../engine/types";

// ── PATH RULE ────────────────────────────────────────────────────────────────
// Every filesystem path anchors to this module's URL — NEVER process.cwd() —
// so the server runs from any cwd.
const HERE = fileURLToPath(new URL(".", import.meta.url)); // .../migrationrehearsal/src/server/
const ROOT = resolve(HERE, "..", ".."); // .../migrationrehearsal/
const FIXTURE_DIR = join(ROOT, "fixtures", "demo-db");
const UI_DIR = join(ROOT, "src", "ui");
const DOCS_MD = join(ROOT, "docs", "DOCS.md");

const PORT = Number(process.env.PORT) || 3114;
const BOOT_MS = Date.now();

let lastReport: RehearsalReport | null = null;
/** Current rehearsal target — null = bundled demo fixture. */
let lastTargetDir: string | null = null;
let lastTargetScale = 1;

// ── rehearsal history (in-memory ring buffer, newest first) ─────────────────
interface HistoryEntry {
  id: number;
  at: string;
  target: string;
  scale: number;
  summary: string;
  report: RehearsalReport;
}
const HISTORY_LIMIT = 8;
const history: HistoryEntry[] = [];
let historySeq = 0;

function recordHistory(report: RehearsalReport): void {
  history.unshift({
    id: ++historySeq,
    at: report.meta.generatedAt,
    target: report.meta.dir,
    scale: report.meta.scale,
    summary: `${report.steps.length} steps · ${report.stats.total} findings · worst est. lock ${(report.totals.worstLockMs / 1000).toFixed(1)}s`,
    report,
  });
  if (history.length > HISTORY_LIMIT) history.pop();
}

function runRehearsal(): RehearsalReport {
  const report = rehearse(lastTargetDir ?? FIXTURE_DIR, lastTargetScale);
  lastReport = report;
  recordHistory(report);
  return report;
}

/**
 * Resolve a user-supplied rehearsal target (UI "analyze any migrations folder").
 * Accepts absolute paths and paths relative to the MigrationRehearsal package root.
 * Throws with an actionable message when the target is not a directory.
 */
function resolveTargetInput(input: unknown): string {
  if (typeof input !== "string" || !input.trim()) {
    throw new Error('missing "path" in request body — e.g. { "path": "fixtures/demo-db" }');
  }
  const raw = input.trim();
  const abs = resolve(raw.startsWith("/") ? raw : join(ROOT, raw));
  if (!existsSync(abs)) throw new Error(`rehearsal target does not exist: ${abs}`);
  if (!statSync(abs).isDirectory()) throw new Error(`rehearsal target is not a directory: ${abs}`);
  return abs;
}

// Boot rehearsal — never crash the server on failure.
try {
  const bootReport = runRehearsal();
  console.log(`[migrationrehearsal] boot rehearsal complete: ${bootReport.steps.length} steps · ${bootReport.stats.total} findings`);
} catch (err) {
  console.error("[migrationrehearsal] boot rehearsal failed:", err);
}

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));
app.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

const h =
  (fn: express.RequestHandler): express.RequestHandler =>
  (req, res, next) => {
    // Promise.resolve().then(...) also catches synchronous throws from fn.
    Promise.resolve()
      .then(() => fn(req, res, next))
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) res.status(500).json({ error: message });
        else next(err);
      });
  };

app.get(
  "/api/health",
  h((_req, res) => {
    res.json({
      ok: true,
      name: "migrationrehearsal",
      version: getVersion(),
      uptimeSec: Math.round((Date.now() - BOOT_MS) / 1000),
      stepsRehearsed: lastReport?.steps.length ?? 0,
      worstLockSec: lastReport ? Math.round((lastReport.totals.worstLockMs / 1000) * 10) / 10 : 0,
      rehearsedAt: lastReport?.meta.generatedAt ?? null,
    });
  }),
);

app.get(
  "/api/report",
  h((_req, res) => {
    if (!lastReport) {
      res.status(500).json({ error: "no report available — boot rehearsal failed; POST /api/rehearse to retry" });
      return;
    }
    res.json(lastReport);
  }),
);

app.post(
  "/api/rehearse",
  h((req, res) => {
    const body = (req.body ?? {}) as { path?: unknown; scale?: unknown };
    let scale = lastTargetScale;
    if (body.scale !== undefined) {
      try {
        scale = parseScale(body.scale);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    if (body.path !== undefined) {
      // User pointed the UI at a migrations folder — validate, then adopt it.
      try {
        lastTargetDir = resolveTargetInput(body.path);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    lastTargetScale = scale;
    try {
      res.json(runRehearsal());
    } catch (err) {
      // Bad target contents (invalid tables.json, unreadable steps) — actionable 400.
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }),
);

app.post(
  "/api/reset",
  h((_req, res) => {
    lastTargetDir = null; // back to the bundled demo fixture
    lastTargetScale = 1;
    try {
      res.json(runRehearsal());
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }),
);

// Downtime-budget gate — verdict JSON only; nothing exits server-side.
app.get(
  "/api/gate",
  h((req, res) => {
    if (!lastReport) {
      res.status(500).json({ error: "no report available — boot rehearsal failed; POST /api/rehearse to retry" });
      return;
    }
    let maxLockSec = 30;
    const raw = req.query.maxLockSec;
    if (raw !== undefined) {
      const n = typeof raw === "string" ? Number(raw) : NaN;
      if (!Number.isFinite(n) || n <= 0 || n > 3600) {
        res.status(400).json({ error: "invalid maxLockSec — use a number of seconds between 0 and 3600" });
        return;
      }
      maxLockSec = n;
    }
    res.json({ maxLockSec, ...runGate(lastReport, maxLockSec, []) });
  }),
);

// Step timeline data — bar widths + hatched LOCK BAND fractions, precomputed.
app.get(
  "/api/timeline",
  h((_req, res) => {
    if (!lastReport) {
      res.status(500).json({ error: "no report available — boot rehearsal failed; POST /api/rehearse to retry" });
      return;
    }
    res.json(buildTimeline(lastReport));
  }),
);

// Rehearsal history — newest first; full reports for one-click revisit.
app.get(
  "/api/history",
  h((_req, res) => {
    res.json({
      entries: history.map((e) => ({ id: e.id, at: e.at, target: e.target, scale: e.scale, summary: e.summary, report: e.report })),
    });
  }),
);

// Volume sensitivity sweep — re-rehearses the CURRENT target at several volumes;
// read-only analysis, records NO history (like the timeline).
app.post(
  "/api/sensitivity",
  h((req, res) => {
    const body = (req.body ?? {}) as { path?: unknown; volumes?: unknown; budget?: unknown };
    if (body.path !== undefined) {
      // User pointed the sweep at a migrations folder — validate, then adopt it (same as /api/rehearse).
      try {
        lastTargetDir = resolveTargetInput(body.path);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    let volumes: number[];
    try {
      volumes = parseVolumes(body.volumes);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    let budget: number | null = null;
    if (body.budget !== undefined) {
      const n = typeof body.budget === "number" ? body.budget : Number(body.budget);
      if (!Number.isFinite(n) || n <= 0 || n > 3600) {
        res.status(400).json({ error: "invalid budget — use a number of seconds between 1 and 3600" });
        return;
      }
      budget = n;
    }
    try {
      res.json(sensitivity(lastTargetDir ?? FIXTURE_DIR, volumes, budget));
    } catch (err) {
      // Bad target contents (invalid tables.json, unreadable steps) — actionable 400.
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }),
);

// Online-migration playbook for the CURRENT target — read-only, records no history.
app.get(
  "/api/osc",
  h((_req, res) => {
    const dir = lastTargetDir ?? FIXTURE_DIR; // mirror how runRehearsal() resolves the current target
    try {
      const report = lastReport && lastReport.meta.dir === dir ? lastReport : rehearse(dir, lastTargetScale);
      res.json(oscPlaybook(report));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }),
);

// Report export — download the current report as JSON, Markdown or CSV.
app.get(
  "/api/export",
  h((req, res) => {
    if (!lastReport) {
      res.status(500).json({ error: "no report available — boot rehearsal failed; POST /api/rehearse to retry" });
      return;
    }
    const format = req.query.format === "md" ? "md" : req.query.format === "csv" ? "csv" : "json";
    if (format === "md") {
      res.set("Content-Type", "text/markdown; charset=utf-8");
      res.set("Content-Disposition", 'attachment; filename="migrationrehearsal-report.md"');
      res.send(reportToMarkdown(lastReport));
      return;
    }
    if (format === "csv") {
      res.set("Content-Type", "text/csv; charset=utf-8");
      res.set("Content-Disposition", 'attachment; filename="migrationrehearsal-steps.csv"');
      res.send(reportToCsv(lastReport));
      return;
    }
    res.set("Content-Type", "application/json; charset=utf-8");
    res.set("Content-Disposition", 'attachment; filename="migrationrehearsal-report.json"');
    res.send(JSON.stringify(lastReport, null, 2));
  }),
);

app.get(
  "/api/docs",
  h((_req, res) => {
    const markdown = readFileSync(DOCS_MD, "utf8");
    res.json({ markdown, html: renderMarkdown(markdown) });
  }),
);

function sendIndex(res: express.Response): void {
  let html = readFileSync(join(UI_DIR, "index.html"), "utf8");
  html = html.split("__XT_PORT__").join(String(PORT));
  if (html.includes("__XT_PORT__")) {
    // Template bug guard: the placeholder must be replaced exactly once.
    res.status(500).json({ error: "UI template still contains __XT_PORT__ after replacement — template bug" });
    return;
  }
  res.type("html").send(html);
}

app.get("/", h((_req, res) => sendIndex(res)));
app.get("/index.html", h((_req, res) => sendIndex(res)));

app.use(express.static(UI_DIR));

app.use("/api", (_req, res) => {
  res.status(404).json({
    error: "not found",
    hint: "try /api/health, /api/report, POST /api/rehearse, POST /api/reset, /api/gate?maxLockSec=30, /api/timeline, POST /api/sensitivity, /api/osc, /api/history, /api/export?format=json|md|csv, /api/docs",
  });
});

app.listen(PORT, () => {
  console.log(`[migrationrehearsal] UI + API listening on http://localhost:${PORT}`);
});
