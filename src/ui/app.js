/* MigrationRehearsal UI — vanilla SPA. No build step, no CDNs, no dependencies.
 * Tabs: Dashboard | Timeline | Risks | Gate | Sensitivity | History | Docs.
 * Tab data is lazy-loaded on first open and cached in memory.
 * Every duration/lock number shown carries an "estimated" marker (~ prefix or badge).
 */
(() => {
  "use strict";

  // Spec helper: every API call carries the XTransformPort marker.
  const api = (p, opts) =>
    fetch(p + (p.includes("?") ? "&" : "?") + "XTransformPort=" + window.XT_PORT, opts).then((r) => {
      if (!r.ok) {
        // Surface the server's actionable message when it sends one (JSON {error}).
        return r
          .json()
          .catch(() => null)
          .then((body) => {
            const detail = body && typeof body === "object" && body.error ? ": " + body.error : "";
            throw new Error("HTTP " + r.status + detail);
          });
      }
      return r.json();
    });

  const SEV_RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  const FILTERS = ["all", "critical", "high", "medium", "low", "info"];
  const CODES = ["M001", "M002", "M003", "M004", "M005", "M006", "M007", "M008"];

  const state = {
    report: null,
    timeline: null,
    history: null,
    docs: null,
    gate: null,
    sensitivity: null,
    osc: null,
    filter: "all",
    loaded: { dashboard: false, timeline: false, risks: false, gate: false, sensitivity: false, history: false, docs: false },
  };

  const $ = (sel) => document.querySelector(sel);
  const panes = {
    dashboard: $("#pane-dashboard"),
    timeline: $("#pane-timeline"),
    risks: $("#pane-risks"),
    gate: $("#pane-gate"),
    sensitivity: $("#pane-sensitivity"),
    history: $("#pane-history"),
    docs: $("#pane-docs"),
    creator: $("#pane-creator") /* __creator_tab_support__ */,
  };
  const errorBanner = $("#error-banner");

  const esc = (s) =>
    String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

  function showError(on) {
    errorBanner.classList.toggle("hidden", !on);
  }

  function toast(msg, isError) {
    const root = $("#toast-root");
    const el = document.createElement("div");
    el.className = "toast" + (isError ? " error" : "");
    el.textContent = msg;
    root.appendChild(el);
    requestAnimationFrame(() => el.classList.add("show"));
    setTimeout(() => {
      el.classList.remove("show");
      setTimeout(() => el.remove(), 250);
    }, 3200);
  }

  function setVersion(v) {
    const badge = $("#version-badge");
    if (badge && v) badge.textContent = "v" + v;
  }

  const estBadge = '<span class="est-badge" title="cost-model estimate, not a measurement">estimated</span>';
  const fmtDur = (ms) => {
    const m = Math.max(0, Math.round(ms));
    if (m < 1000) return m + "ms";
    if (m < 60000) {
      const s = m / 1000;
      return (s >= 10 ? Math.round(s) : Math.round(s * 10) / 10) + "s";
    }
    return "~" + Math.floor(m / 60000) + "m " + Math.round((m % 60000) / 1000) + "s";
  };
  const fmtRows = (rows) => {
    if (rows === null || rows === undefined) return "?";
    if (rows >= 1e6) return Math.round((rows / 1e6) * 10) / 10 + "M";
    if (rows >= 1e3) return Math.round(rows / 1e3) + "k";
    return String(Math.round(rows));
  };
  const fmtBytes = (b) => {
    if (!Number.isFinite(b) || b <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let v = b;
    let u = 0;
    while (v >= 1000 && u < units.length - 1) {
      v /= 1000;
      u += 1;
    }
    return (v >= 100 || u === 0 ? Math.round(v) : Math.round(v * 10) / 10) + " " + units[u];
  };

  // ── Dashboard ───────────────────────────────────────────────
  function renderDashboard(report) {
    const sev = report.stats.bySeverity;
    const worst = report.totals.worstLockMs;
    $("#stat-tiles").innerHTML =
      '<div class="card stat steps"><div class="stat-label">Migration steps</div><div class="stat-value">' +
      report.steps.length + '</div><div class="stat-sub">' + esc(report.meta.migrationsDir.split("/").slice(-2).join("/")) +
      ' · scale ' + report.meta.scale + '</div></div>' +
      '<div class="card stat findings"><div class="stat-label">Findings</div><div class="stat-value">' +
      report.stats.total + '</div><div class="stat-sub">' +
      '<span class="code-chip critical">C ' + sev.critical + '</span> ' +
      '<span class="code-chip high">H ' + sev.high + '</span> ' +
      '<span class="code-chip medium">M ' + sev.medium + '</span></div></div>' +
      '<div class="card stat ' + (worst > 0 ? "lock" : "pass") + '"><div class="stat-label">Worst estimated lock</div>' +
      '<div class="stat-value">~' + fmtDur(worst) + "</div>" +
      '<div class="stat-sub">' + esc(report.totals.worstLockStep ?? "—") + estBadge + "</div></div>" +
      '<div class="card stat ' + (report.stats.bySeverity.critical + report.stats.bySeverity.high > 0 ? "block" : "pass") +
      '"><div class="stat-label">Gate verdict (30s budget)</div><div class="stat-value">' +
      (report.stats.bySeverity.critical + report.stats.bySeverity.high > 0 ? "BLOCK" : "PASS") +
      '</div><div class="stat-sub">rollback: ' + report.rollback.plausible + " plausible · " + report.rollback.absent +
      " absent · " + report.rollback.implausible + " implausible</div></div>";

    const m = report.manifest;
    let manifestHtml;
    if (m.found && m.tables.length > 0) {
      manifestHtml =
        '<div class="subtle" style="margin-bottom:8px">source: ' + esc(m.path) + " — rows scaled ×" + report.meta.scale + " for this rehearsal</div>" +
        '<div class="scroll-x"><table class="matrix"><thead><tr><th>TABLE</th><th>ROWS (PROD)</th><th>AVG ROW</th><th>EST. TABLE SIZE</th></tr></thead><tbody>' +
        m.tables
          .map(
            (t) =>
              "<tr><td>" + esc(t.name) + '</td><td class="num">' + t.rows + '</td><td class="num">' + fmtBytes(t.avgRowBytes) +
              '</td><td class="num">' + fmtBytes(t.rows * t.avgRowBytes) + estBadge + "</td></tr>",
          )
          .join("") +
        "</tbody></table></div>";
    } else {
      manifestHtml = '<div class="subtle">no tables.json found — every table is unknown (M008) and all estimates fall back to flat 5ms</div>';
    }
    $("#manifest-body").innerHTML = manifestHtml;

    // risk cards: one per step that has findings, ordered by severity then step order
    const byStep = new Map();
    for (const f of report.findings) {
      if (!byStep.has(f.step)) byStep.set(f.step, []);
      byStep.get(f.step).push(f);
    }
    const orderOf = (name) => {
      const st = report.steps.find((s) => s.step === name);
      return st ? st.order : Number.MAX_SAFE_INTEGER;
    };
    const stepNames = [...byStep.keys()].sort((a, b) => orderOf(a) - orderOf(b));
    $("#risk-cards").innerHTML =
      stepNames.length === 0
        ? '<div class="empty">No findings — every rule passed for every step.</div>'
        : stepNames
            .map((step) => {
              const st = report.steps.find((s) => s.step === step);
              const cards = byStep
                .get(step)
                .slice()
                .sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity])
                .map(renderFindingCard)
                .join("");
              const est = st ? st.estimate : null;
              return (
                '<div class="card" style="margin-bottom:14px"><div class="finding-head"><span class="tl-name">' + esc(step) + "</span>" +
                (est
                  ? '<span class="chip">est. duration ~' + fmtDur(est.durationMs) + "</span>" +
                    '<span class="chip ' + (est.locksWrites ? "" : "pass") + '">' +
                    (est.locksWrites ? "locks writes ~" + fmtDur(est.lockWindowMs) : "brief locks only") + "</span>"
                  : "") +
                (st ? '<span class="rollback-chip ' + st.rollback.status + '" title="' + esc(st.rollback.detail) + '">down: ' + st.rollback.status + "</span>" : "") +
                "</div>" +
                '<div class="tl-meta">ops: ' + esc(st ? st.ops.join(", ") : "?") + " · tables: " + esc(st ? st.tables.join(", ") : "?") +
                " · rows: " + fmtRows(st ? st.rows : null) + estBadge + "</div>" +
                cards +
                "</div>"
              );
            })
            .join("");
  }

  function renderFindingCard(f) {
    return (
      '<div class="finding sev-' + f.severity + '"><div class="finding-head">' +
      '<span class="code-chip ' + f.severity + '">' + esc(f.code) + "</span>" +
      '<span class="chip ' + f.severity + '">' + f.severity + "</span>" +
      '<span class="finding-title">' + esc(f.title) + "</span>" +
      '<span class="finding-step">' + esc(f.step) + "</span></div>" +
      '<div class="stmt">' + esc(f.statement) + "</div>" +
      '<div class="finding-msg">' + esc(f.detail) + "</div>" +
      (f.evidence && f.evidence.length
        ? '<div class="finding-evidence">' + f.evidence.map((e) => "· " + esc(e)).join("<br>") + "</div>"
        : "") +
      '<div class="finding-fix"><span class="arrow">→ Fix:</span> ' + esc(f.fix) + "</div>" +
      "</div>"
    );
  }

  // ── Timeline (showpiece) ────────────────────────────────────
  function renderTimeline(t) {
    $("#timeline-subtitle").textContent =
      "scale " + t.meta.scale + " · " + t.totals.steps + " steps · total estimated duration ~" + fmtDur(t.totals.durationMs) +
      " · total estimated write-lock ~" + fmtDur(t.totals.lockWindowMs) + " · worst step: " + (t.totals.worstLockStep ?? "—");
    $("#timeline-body").innerHTML = t.steps
      .map((s) => {
        const lockPct = Math.min(100, Math.max(0, s.lockFrac * 100)).toFixed(1);
        const barPct = Math.min(100, Math.max(0, s.barFrac * 100)).toFixed(1);
        const codes = s.findingCodes.length
          ? s.findingCodes.map((c) => '<span class="code-chip ' + codeSeverity(c, t) + '">' + c + "</span>").join(" ")
          : "";
        return (
          '<div class="tl-step' + (s.step === t.totals.worstLockStep ? " worst" : "") + '"><div class="tl-head">' +
          '<span class="tl-name">' + esc(s.step) + "</span>" +
          '<span class="tl-label">~' + fmtDur(s.durationMs) + " · " +
          (s.locksWrites
            ? '<span class="locks">locks writes ~' + fmtDur(s.lockWindowMs) + "</span>"
            : '<span class="brief">no write locks</span>') +
          "</span>" + estBadge +
          '<span class="tl-tags">' + codes +
          '<span class="rollback-chip ' + s.rollbackStatus + '">down: ' + s.rollbackStatus + "</span></span></div>" +
          '<div class="tl-track"><div class="tl-bar" style="width:' + barPct + '%"><div class="tl-lockband" style="width:' +
          (s.locksWrites || s.lockFrac > 0 ? lockPct : "0") + '%"></div></div></div>' +
          '<div class="tl-meta">ops: ' + esc(s.ops.join(", ")) + " · tables: " + esc(s.tables.join(", ") || "—") +
          " · rows: " + fmtRows(s.rows) +
          (s.downFile ? " · down: " + esc(s.downFile) : ' · <span class="miss">down: none (M006)</span>') +
          "</div></div>"
        );
      })
      .join("");
  }

  function codeSeverity(code, t) {
    // color the code chip by the worst severity of that code in the report findings
    const r = state.report;
    if (!r) return "medium";
    const f = r.findings.find((x) => x.code === code);
    return f ? f.severity : "medium";
  }

  // ── Risks ───────────────────────────────────────────────────
  function renderRisks() {
    const report = state.report;
    if (!report) return;
    const filters = $("#severity-filters");
    filters.innerHTML = FILTERS.map((f) => {
      const n = f === "all" ? report.stats.total : report.stats.bySeverity[f];
      return '<button class="filter-chip' + (state.filter === f ? " active" : "") + '" data-filter="' + f + '" type="button">' +
        f + " (" + n + ")</button>";
    }).join("");
    filters.querySelectorAll(".filter-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        state.filter = chip.dataset.filter;
        renderRisks();
      });
    });
    const list = report.findings.filter((f) => state.filter === "all" || f.severity === state.filter);
    $("#findings-body").innerHTML =
      list.length === 0
        ? '<div class="empty">No findings at this severity.</div>'
        : list.map(renderFindingCard).join("");
  }

  // ── Gate ────────────────────────────────────────────────────
  function renderGate(g) {
    const pass = g.verdict === "pass";
    const body = $("#gate-body");
    let html =
      '<div class="verdict ' + (pass ? "pass" : "block") + '">' +
      (pass ? "✓ PASS" : "✗ BLOCK") +
      '<span class="subtle">downtime budget ' + g.budgetMs / 1000 + "s · worst estimated lock ~" + fmtDur(g.worstLockMs) +
      " (" + esc(g.worstLockStep ?? "—") + ") · " + g.reasons.length + " reason(s)</span></div>";
    if (!pass && g.reasons.length > 0) {
      html += g.reasons
        .map(
          (r) =>
            '<div class="reason"><div class="reason-head"><span class="code-chip ' +
            (r.kind === "finding" ? "critical" : "high") + '">' + (r.kind === "finding" ? "finding" : "lock window") + "</span>" +
            '<span class="finding-step">' + esc(r.subject) + "</span></div>" +
            '<div class="reason-detail">' + esc(r.detail) + "</div></div>",
        )
        .join("");
    }
    if (pass) {
      html += '<div class="empty">Every step is within budget and no critical/high finding survives an empty baseline.</div>';
    }
    body.innerHTML = html;
  }

  async function runGate() {
    const btn = $("#gate-run");
    const input = $("#gate-maxlock");
    const sec = Number(input.value || "30");
    if (!Number.isFinite(sec) || sec <= 0) {
      toast("invalid budget — use seconds between 1 and 3600", true);
      return;
    }
    btn.disabled = true;
    try {
      const g = await api("/api/gate?maxLockSec=" + encodeURIComponent(String(sec)));
      state.gate = g;
      renderGate(g);
      toast(g.verdict === "pass" ? "gate PASS at " + sec + "s budget" : "gate BLOCKS at " + sec + "s budget — " + g.reasons.length + " reason(s)", g.verdict !== "pass");
    } catch (err) {
      showError(true);
      toast("gate failed: " + err.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  // ── Sensitivity (v0.2.0) ────────────────────────────────────
  function renderSensitivityControls() {
    return (
      '<div class="card target-card">' +
      '<div class="card-title">Volume sensitivity sweep</div>' +
      '<div class="target-row">' +
      '<label class="gate-label" for="sens-volumes">Volumes (% of prod, comma-separated)</label>' +
      '<input id="sens-volumes" class="target-input gate-input" type="text" spellcheck="false" value="20,50,100" />' +
      '<label class="gate-label" for="sens-budget">Budget (s/step)</label>' +
      '<input id="sens-budget" class="target-input gate-input" type="number" min="1" max="3600" step="1" value="30" />' +
      '<button class="btn" id="sens-run" type="button">▶ Run analysis</button>' +
      "</div>" +
      '<div class="subtle">Re-runs the static rehearsal at each volume and compares the estimated write-lock windows against the budget. The cost model is linear in rows — the sweep exposes where estimates cross the budget, nothing more.</div>' +
      "</div>"
    );
  }

  function renderSensitivity(s) {
    const results = $("#sens-results");
    if (!results) return;
    const pcts = s.volumes.map((v) => v.scalePct);
    const maxPct = pcts[pcts.length - 1] ?? 0;
    const maxPoint = s.volumes[s.volumes.length - 1];
    const cliff = s.cliffPct === null ? "—" : s.cliffPct + " %";
    const worstOver = maxPoint ? maxPoint.stepsOverBudget.length : 0;
    const overNames = maxPoint && maxPoint.stepsOverBudget.length ? maxPoint.stepsOverBudget.map((x) => x.step).join(", ") : "none";

    // 3 stat cards
    let html =
      '<div class="stats" style="grid-template-columns: repeat(3, 1fr);">' +
      '<div class="card stat ' + (s.cliffPct === null ? "pass" : "lock") + '"><div class="stat-label">Scaling cliff' +
      (s.budgetSec === null ? " (no budget)" : " @" + s.budgetSec + "s") + '</div><div class="stat-value">' + esc(cliff) + "</div>" +
      '<div class="stat-sub">first volume over budget · estimated' + estBadge + "</div></div>" +
      '<div class="card stat lock"><div class="stat-label">Worst lock @' + maxPct + "%</div>" +
      '<div class="stat-value">~' + (maxPoint ? fmtDur(maxPoint.maxLockMs) : "?") + "</div>" +
      '<div class="stat-sub">worst estimated write-lock window' + estBadge + "</div></div>" +
      '<div class="card stat ' + (worstOver > 0 ? "block" : "pass") + '"><div class="stat-label">Steps over budget @' + maxPct + "%</div>" +
      '<div class="stat-value">' + worstOver + "</div>" +
      '<div class="stat-sub" title="' + esc(overNames) + '">' + esc(overNames.length > 44 ? overNames.slice(0, 43) + "…" : overNames) + "</div></div>" +
      "</div>";

    // per-volume summary chips
    html +=
      '<div class="sens-chips">' +
      s.volumes
        .map(
          (v) =>
            '<span class="chip ' + (v.gateWouldFail ? "high" : "pass") + '" title="estimated, cost-model only">@' + v.scalePct +
            "% · ~" + fmtDur(v.totalDurationMs) + " total · worst ~" + fmtDur(v.maxLockMs) + " · " +
            v.stepsOverBudget.length + " over</span>",
        )
        .join("") +
      "</div>";

    // per-step lock matrix
    html +=
      '<div class="card" style="margin-bottom:14px"><div class="card-title">Per-step estimated lock matrix</div>' +
      '<div class="scroll-x"><table class="matrix"><thead><tr><th>STEP</th><th>TABLES</th>' +
      pcts.map((p) => "<th>LOCK @" + p + "%</th>").join("") + "</tr></thead><tbody>" +
      s.perStep
        .map((row) => {
          const cells = pcts
            .map((p) => {
              const lock = row.lockMsByVolume[String(p)] ?? 0;
              const over = row.overBudgetAt !== null && p >= row.overBudgetAt && lock > 0;
              const cliffMark = row.overBudgetAt === p ? ' <span class="cliff-mark" title="first volume over budget">⚑cliff</span>' : "";
              return (
                '<td class="num' + (over ? " over-cell" : "") + '">~' + fmtDur(lock) +
                (over ? '<span class="over-badge">over</span>' : "") + cliffMark + "</td>"
              );
            })
            .join("");
          return "<tr><td>" + esc(row.step) + '</td><td class="num">' + esc(row.tables) + "</td>" + cells + "</tr>";
        })
        .join("") +
      "</tbody></table></div>" +
      '<div class="subtle" style="margin-top:8px">' + esc(s.note) + "</div></div>";

    results.innerHTML = html;
  }

  async function runSensitivity() {
    const btn = $("#sens-run");
    const results = $("#sens-results");
    if (!btn || !results) return;
    const volumesRaw = ($("#sens-volumes").value || "").trim();
    const budgetRaw = ($("#sens-budget").value || "").trim();
    const payload = {};
    if (volumesRaw) payload.volumes = volumesRaw;
    if (budgetRaw !== "") {
      const budget = Number(budgetRaw);
      if (Number.isFinite(budget)) payload.budget = budget;
    }
    btn.disabled = true;
    results.innerHTML = '<div class="skeleton card-skel"></div>';
    try {
      const s = await api("/api/sensitivity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      state.sensitivity = s;
      renderSensitivity(s);
      toast(
        s.cliffPct === null
          ? "sensitivity sweep done — no volume crosses the budget"
          : "sensitivity sweep done — scaling cliff at " + s.cliffPct + " %",
        s.cliffPct !== null,
      );
    } catch (err) {
      showError(true);
      results.innerHTML = '<div class="empty">Sensitivity analysis failed: ' + esc(err.message) + "</div>";
    } finally {
      btn.disabled = false;
    }
  }

  // ── OSC playbook (v0.2.0) ───────────────────────────────────
  function oscToMarkdownLocal(osc) {
    const L = [];
    L.push("# Online-migration playbook");
    L.push("");
    if (!osc.steps.length) {
      L.push("_No risky operations detected._");
      L.push("");
    }
    for (const s of osc.steps) {
      L.push("## " + s.step);
      L.push("");
      L.push("ops: " + s.ops.join(", ") + (s.basedOnFindings.length ? " · findings basis: " + s.basedOnFindings.join(", ") : ""));
      L.push("");
      for (const r of s.recipes) {
        L.push("### " + r.title);
        L.push("");
        L.push("op: " + r.op + " · engine: " + r.engine);
        L.push("");
        L.push("```sql");
        for (const line of r.sql) L.push(line);
        L.push("```");
        L.push("");
        for (const n of r.notes) L.push("- " + n);
        L.push("");
      }
    }
    L.push("> " + osc.disclaimer);
    return L.join("\n");
  }

  function copyPlaybook() {
    const osc = state.osc;
    if (!osc) return;
    const md = oscToMarkdownLocal(osc);
    const done = () => toast("⧉ playbook copied (markdown)");
    const fallback = () => {
      const ta = document.createElement("textarea");
      ta.value = md;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        done();
      } catch (e) {
        toast("copy failed — clipboard unavailable", true);
      }
      ta.remove();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(md).then(done, fallback);
    } else {
      fallback();
    }
  }

  function renderOsc(osc) {
    const card = $("#osc-card");
    if (!card) return;
    const engineClass = (engine) => (engine === "postgres" ? "medium" : engine === "mysql" ? "high" : "info");
    card.innerHTML =
      '<div class="card" style="margin-top:14px"><div class="card-title">Online-migration playbook (OSC)</div>' +
      '<div class="finding-head" style="margin-bottom:10px">' +
      '<span class="subtle">' + osc.steps.length + ' step(s) with risky operations · deterministic from the current report</span>' +
      '<button class="btn ghost" id="osc-copy" type="button">⧉ Copy playbook (markdown)</button></div>' +
      (osc.steps.length === 0
        ? '<div class="empty">No risky operations detected — nothing needs an online migration.</div>'
        : osc.steps
            .map(
              (s) =>
                '<div class="osc-step"><div class="tl-name">' + esc(s.step) + "</div>" +
                '<div class="tl-meta">ops: ' + esc(s.ops.join(", ")) +
                (s.basedOnFindings.length
                  ? " · findings: " + s.basedOnFindings.map((f) => esc(f.split(":")[0])).join(", ")
                  : "") +
                "</div>" +
                s.recipes
                  .map(
                    (r) =>
                      '<div class="osc-recipe"><div class="finding-head"><span class="finding-title">' + esc(r.title) + "</span>" +
                      '<span class="code-chip ' + engineClass(r.engine) + '">' + esc(r.engine) + "</span>" +
                      '<span class="chip">' + esc(r.op) + "</span></div>" +
                      '<pre class="osc-sql">' + r.sql.map((line) => esc(line)).join("\n") + "</pre>" +
                      (r.notes.length
                        ? '<ul class="osc-notes">' + r.notes.map((n) => "<li>" + esc(n) + "</li>").join("") + "</ul>"
                        : "") +
                      "</div>",
                  )
                  .join("") +
                "</div>",
            )
            .join("")) +
      '<div class="subtle" style="margin-top:10px">⚠ ' + esc(osc.disclaimer) + "</div></div>";
    const copyBtn = $("#osc-copy");
    if (copyBtn) copyBtn.addEventListener("click", copyPlaybook);
  }

  async function loadOsc() {
    try {
      const osc = await api("/api/osc");
      state.osc = osc;
      renderOsc(osc);
    } catch (err) {
      const card = $("#osc-card");
      if (card) card.innerHTML = '<div class="empty">OSC playbook unavailable: ' + esc(err.message) + "</div>";
    }
  }

  async function loadSensitivity() {
    const body = $("#sensitivity-body");
    body.innerHTML =
      renderSensitivityControls() +
      '<div id="sens-results"><div class="empty">Run the analysis to sweep the volumes (defaults: 20 / 50 / 100 %).</div></div>' +
      '<div id="osc-card"><div class="skeleton card-skel"></div></div>';
    $("#sens-run").addEventListener("click", () => void runSensitivity());
    $("#sens-volumes").addEventListener("keydown", (e) => {
      if (e.key === "Enter") void runSensitivity();
    });
    $("#sens-budget").addEventListener("keydown", (e) => {
      if (e.key === "Enter") void runSensitivity();
    });
    void loadOsc(); // playbook card, lazy on first open
    await runSensitivity(); // initial sweep with the default volumes
    state.loaded.sensitivity = true;
  }

  // ── History ─────────────────────────────────────────────────
  function renderHistory(entries) {
    const list = $("#history-list");
    if (!entries || entries.length === 0) {
      list.innerHTML = '<div class="empty">No rehearsals yet.</div>';
      return;
    }
    list.innerHTML = entries
      .map(
        (e) =>
          '<button class="history-item" data-id="' + e.id + '" type="button">' +
          '<span class="history-target">' + esc(e.target) + " · ×" + e.scale + "</span>" +
          '<span class="history-meta">' + esc((e.at || "").replace("T", " ").slice(0, 19)) + " · " + esc(e.summary) + "</span></button>",
      )
      .join("");
    list.querySelectorAll(".history-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const entry = (state.history ?? []).find((x) => String(x.id) === btn.dataset.id);
        if (entry) {
          adoptReport(entry.report);
          switchTab("dashboard");
          toast("reopened rehearsal #" + entry.id);
        }
      });
    });
  }

  // ── Docs ────────────────────────────────────────────────────
  function renderDocs(data) {
    $("#docs-body").innerHTML = data.html;
  }

  // ── data loading ────────────────────────────────────────────
  function adoptReport(report) {
    state.report = report;
    state.timeline = null;
    state.gate = null;
    state.sensitivity = null;
    state.osc = null;
    state.filter = "all";
    renderDashboard(report);
    state.loaded.dashboard = true;
    state.loaded.timeline = false;
    state.loaded.risks = false;
    state.loaded.gate = false;
    state.loaded.sensitivity = false;
    // refresh whichever extra tabs were already open
    if (state.loaded.history) void loadHistory();
    if (panes.timeline.classList.contains("hidden") === false) void loadTimeline();
    if (panes.risks.classList.contains("hidden") === false) {
      state.loaded.risks = false;
      void loadRisks();
    }
    if (panes.sensitivity.classList.contains("hidden") === false) {
      void loadSensitivity();
    }
  }

  async function loadReport() {
    const report = await api("/api/report");
    adoptReport(report);
  }

  async function loadTimeline() {
    const body = $("#timeline-body");
    body.innerHTML = '<div class="skeleton card-skel"></div><div class="skeleton card-skel"></div>';
    try {
      const t = await api("/api/timeline");
      state.timeline = t;
      renderTimeline(t);
      state.loaded.timeline = true;
    } catch (err) {
      body.innerHTML = '<div class="empty">Timeline unavailable: ' + esc(err.message) + "</div>";
    }
  }

  async function loadRisks() {
    try {
      if (!state.report) await loadReport();
      renderRisks();
      state.loaded.risks = true;
    } catch (err) {
      $("#findings-body").innerHTML = '<div class="empty">Findings unavailable: ' + esc(err.message) + "</div>";
    }
  }

  async function loadHistory() {
    try {
      const data = await api("/api/history");
      state.history = data.entries ?? [];
      renderHistory(state.history);
      state.loaded.history = true;
    } catch (err) {
      // history is a pro feature — never break the tab over it
      $("#history-list").innerHTML = '<div class="subtle">history unavailable: ' + esc(err.message) + "</div>";
    }
  }

  async function loadDocs() {
    try {
      const data = await api("/api/docs");
      state.docs = data;
      renderDocs(data);
      state.loaded.docs = true;
    } catch (err) {
      $("#docs-body").innerHTML = '<div class="empty">Docs unavailable: ' + esc(err.message) + "</div>";
    }
  }

  // ── rehearse / reset / export ───────────────────────────────
  async function onRehearse() {
    const btn = $("#rehearse-btn");
    const path = $("#target-input").value.trim();
    const scale = Number($("#scale-select").value) || 1;
    btn.disabled = true;
    try {
      const report = await api("/api/rehearse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(path ? { path, scale } : { scale }),
      });
      adoptReport(report);
      toast("rehearsed " + report.steps.length + " steps · " + report.stats.total + " findings · worst est. lock ~" + fmtDur(report.totals.worstLockMs));
    } catch (err) {
      showError(true);
      toast("rehearsal failed: " + err.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  async function onReset() {
    const btn = $("#reset-btn");
    btn.disabled = true;
    try {
      const report = await api("/api/reset", { method: "POST" });
      $("#target-input").value = "";
      $("#scale-select").value = "1";
      adoptReport(report);
      toast("restored the bundled demo fixture");
    } catch (err) {
      showError(true);
      toast("reset failed: " + err.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  function onExport(format) {
    const url = "/api/export?format=" + format + "&XTransformPort=" + window.XT_PORT;
    const a = document.createElement("a");
    a.href = url;
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast("downloading " + format.toUpperCase() + " export");
  }

  // ── tabs ────────────────────────────────────────────────────
  function switchTab(name) {
    for (const [key, pane] of Object.entries(panes)) {
      pane.classList.toggle("hidden", key !== name);
    }
    document.querySelectorAll(".tab").forEach((b) => {
      const active = b.dataset.tab === name;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", active ? "true" : "false");
    });
    if (name === "timeline" && !state.loaded.timeline) void loadTimeline();
    if (name === "risks" && !state.loaded.risks) void loadRisks();
    if (name === "sensitivity" && !state.loaded.sensitivity) void loadSensitivity();
    if (name === "history" && !state.loaded.history) void loadHistory();
    if (name === "docs" && !state.loaded.docs) void loadDocs();
    if (name === "creator") { /* __creator_tab_support__ static pane */ }
    if (name === "gate" && !state.loaded.gate) {
      state.loaded.gate = true; // gate renders on demand; nothing to prefetch
    }
  }

  // ── boot ────────────────────────────────────────────────────
  function bind() {
    document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
    $("#rehearse-btn").addEventListener("click", () => void onRehearse());
    $("#reset-btn").addEventListener("click", () => void onReset());
    $("#target-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") void onRehearse();
    });
    $("#gate-run").addEventListener("click", () => void runGate());
    $("#gate-maxlock").addEventListener("keydown", (e) => {
      if (e.key === "Enter") void runGate();
    });
    $("#history-refresh").addEventListener("click", () => void loadHistory());
    const bindExport = (id, format) => {
      const btn = $(id);
      if (btn) btn.addEventListener("click", () => onExport(format));
    };
    bindExport("#export-json", "json");
    bindExport("#export-md", "md");
    bindExport("#export-csv", "csv");
  }

  async function boot() {
    bind();
    try {
      const health = await api("/api/health");
      setVersion(health.version);
      showError(false);
    } catch {
      showError(true);
    }
    try {
      await loadReport();
    } catch {
      showError(true);
      $("#risk-cards").innerHTML = '<div class="empty">No report available — POST /api/rehearse to retry.</div>';
    }
  }

  void boot();
})();
