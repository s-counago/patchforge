const state = {
  mods: [],
  jobs: [],
  sseConnected: false,
  publicMode: false,
};

function formatSizeMb(sizeBytes) {
  if (typeof sizeBytes !== "number" || sizeBytes <= 0) return "";
  return ` · ${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function switchTab(tabName) {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tabName);
  });
  document.querySelectorAll(".panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `tab-${tabName}`);
  });
}

function updateLiveBadge() {
  const el = document.getElementById("live-status-text");
  const activeCount = state.jobs.filter((j) => j.status === "queued" || j.status === "running").length;
  document.getElementById("queue-count").textContent = String(state.jobs.length);
  if (state.publicMode) {
    el.textContent = "En vivo · Catálogo público";
    return;
  }
  el.textContent = state.sseConnected
    ? `En vivo · Cola activa: ${activeCount}`
    : "Reconectando stream...";
}

function renderCatalog() {
  const grid = document.getElementById("catalog-grid");
  if (!state.mods.length) {
    grid.innerHTML = `<div class="empty-state">No hay mods en <code>mods/</code> todavía.</div>`;
    return;
  }

  grid.innerHTML = state.mods
    .map((mod) => {
      const platforms = Object.keys(mod.config.platforms || {});
      const auditOk = mod.audit.passed;
      const badgeClass = auditOk ? "badge-green" : "badge-red";
      const badgeText = auditOk ? "🟢 Verificado" : "🔴 Bloqueado";
      const tag = mod.state.lastVerifiedTag || "sin sincronizar";
      const rel = mod.release || null;
      const shortSha = rel?.sha256 ? `${rel.sha256.slice(0, 12)}…` : null;
      const downloadSection = rel
        ? `
          <div class="download-box">
            <div class="download-main">
              <a class="btn btn-primary btn-download" href="${escapeHtml(rel.downloadUrl)}" target="_blank" rel="noreferrer">
                ⬇ Descargar .exe (${escapeHtml(rel.upstreamTag)})${escapeHtml(formatSizeMb(rel.sizeBytes))}
              </a>
              ${
                rel.workflowRunUrl
                  ? `<a class="build-log-link" href="${escapeHtml(rel.workflowRunUrl)}" target="_blank" rel="noreferrer">Log de build público ↗</a>`
                  : `<a class="build-log-link" href="${escapeHtml(rel.releaseUrl)}" target="_blank" rel="noreferrer">Ver Release ↗</a>`
              }
            </div>
            ${
              rel.sha256
                ? `<div class="sha-row">
                     <span>SHA-256: <code>${escapeHtml(shortSha)}</code></span>
                     <button type="button" class="btn-mini" data-copy-sha="${escapeHtml(rel.sha256)}">Copiar SHA-256</button>
                   </div>`
                : ""
            }
          </div>
        `
        : `<div class="download-pending muted">⏳ Binario Windows pendiente de publicación en GitHub Releases.</div>`;

      return `
        <article class="card mod-card">
          <div class="mod-header">
            <div>
              <h3 class="mod-title">${escapeHtml(mod.config.name)}</h3>
              <a href="https://github.com/${escapeHtml(mod.config.upstream.repo)}" target="_blank" rel="noreferrer">
                ${escapeHtml(mod.config.upstream.repo)} @ ${escapeHtml(tag)}
              </a>
            </div>
            <span class="badge ${badgeClass}">${badgeText}</span>
          </div>
          <p class="muted">${escapeHtml(mod.config.description)}</p>
          <div class="pill-row">
            ${platforms.map((p) => `<span class="pill">${escapeHtml(p)}</span>`).join("")}
            <span class="pill">Tier: ${escapeHtml(mod.state.lastSyncTier || "N/A")}</span>
            <span class="pill">Tope IA: $${escapeHtml(mod.config.budget.maxEstimatedCostUsd)}</span>
          </div>
          <div class="audit-box ${auditOk ? "" : "failed"}">
            ${escapeHtml(mod.audit.humanSummary)}
          </div>
          ${downloadSection}
          <div class="actions-row">
            ${
              state.publicMode
                ? ""
                : `<button class="btn ${rel ? "btn-secondary" : "btn-primary"}" data-sync-mod="${escapeHtml(mod.id)}">Sincronizar ahora</button>`
            }
            <button class="btn btn-secondary" data-view-mod="${escapeHtml(mod.id)}">Ver Spec y Diff</button>
          </div>
        </article>
      `;
    })
    .join("");

  grid.querySelectorAll("[data-view-mod]").forEach((btn) => {
    btn.addEventListener("click", () => openModModal(btn.dataset.viewMod));
  });
  grid.querySelectorAll("[data-sync-mod]").forEach((btn) => {
    btn.addEventListener("click", () => triggerModSync(btn.dataset.syncMod));
  });
  grid.querySelectorAll("[data-copy-sha]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.copySha);
        btn.textContent = "Copiado ✓";
        setTimeout(() => (btn.textContent = "Copiar SHA-256"), 1500);
      } catch {
        // Ignore clipboard denial
      }
    });
  });
}

async function openModModal(modId) {
  const modal = document.getElementById("mod-modal");
  const title = document.getElementById("modal-title");
  const body = document.getElementById("modal-body");
  title.textContent = "Cargando...";
  body.innerHTML = `<p class="muted">Leyendo spec.md y patch.diff...</p>`;
  modal.classList.remove("hidden");

  try {
    const res = await fetch(`/api/mods/${encodeURIComponent(modId)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Error cargando mod");
    const m = data.mod;
    title.textContent = `${m.config.name} (${m.state.lastVerifiedTag || "draft"})`;
    body.innerHTML = `
      <div class="audit-box ${m.audit.passed ? "" : "failed"}">
        <strong>Auditoría estática:</strong> ${escapeHtml(m.audit.humanSummary)}<br/>
        <span class="muted">Archivos tocados: ${escapeHtml(m.audit.filesTouched.join(", "))}</span>
      </div>
      <h3>Especificación (spec.md)</h3>
      <pre class="log-pre">${escapeHtml(m.specMarkdown)}</pre>
      <h3>Parche verificado (patch.diff)</h3>
      <pre class="log-pre">${escapeHtml(m.patchDiff)}</pre>
    `;
  } catch (err) {
    body.innerHTML = `<p class="muted">Error: ${escapeHtml(err.message)}</p>`;
  }
}

async function triggerModSync(modId) {
  try {
    const res = await fetch("/api/jobs/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modId, aiMode: "none", dryRun: true }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "No se pudo encolar el sync");
    upsertJob(data.job);
    switchTab("queue");
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

function renderDeepScan(deep) {
  if (!deep) return "";
  const buildSecrets = deep.ciSecrets?.buildRequired || [];
  const releaseSecrets = deep.ciSecrets?.releaseOrSigningOnly || [];
  const extServices = deep.externalServices || [];
  const envVars = deep.requiredEnvVars || [];
  const buildSystems = deep.buildSystems || [];
  const scanned = deep.scannedFiles || [];
  const findings = (deep.findings || []).filter((f) => f.severity !== "ok");

  const severityBadge = {
    blocker: ["badge-red", "🔴 Bloqueante"],
    warning: ["badge-yellow", "🟡 Aviso"],
    info: ["badge-blue", "ℹ️ Info"],
  };

  return `
    <div class="deep-scan-box">
      <div class="deep-scan-head">
        <strong>Escaneo profundo estático</strong>
        <span class="muted">${escapeHtml(scanned.length)} archivo(s) clave leídos de ${escapeHtml(deep.totalRepoFiles || 0)} en el repo</span>
      </div>

      <div class="meta-grid">
        <div class="meta-item">
          <span>Build systems</span>
          <strong>${escapeHtml(buildSystems.join(", ") || "No detectado")}</strong>
        </div>
        <div class="meta-item">
          <span>Secretos requeridos en Build</span>
          <strong>${buildSecrets.length ? `⚠️ ${escapeHtml(buildSecrets.join(", "))}` : "🟢 Ninguno (0)"}</strong>
        </div>
        <div class="meta-item">
          <span>Secretos solo Firma / Release</span>
          <strong>${escapeHtml(releaseSecrets.join(", ") || "Ninguno")}</strong>
        </div>
        <div class="meta-item">
          <span>Servicios / SDKs externos</span>
          <strong>${extServices.length ? escapeHtml(extServices.join(", ")) : "🟢 Ninguno propietario"}</strong>
        </div>
      </div>

      ${
        envVars.length
          ? `<div class="pill-row">
               <span class="muted" style="font-size:0.78rem;">Variables .env:</span>
               ${envVars.map((v) => `<span class="pill"><code>${escapeHtml(v)}</code></span>`).join("")}
             </div>`
          : ""
      }

      ${
        findings.length
          ? `<div class="findings-list">
               ${findings
                 .map((f) => {
                   const [cls, lbl] = severityBadge[f.severity] || ["badge-blue", f.severity];
                   return `
                     <div class="finding-row">
                       <span class="badge ${cls}">${lbl}</span>
                       <div>
                         <strong>${escapeHtml(f.name)}</strong> <span class="muted">(${escapeHtml(f.sourceFile)})</span>
                         <div class="muted">${escapeHtml(f.detail)}</div>
                       </div>
                     </div>
                   `;
                 })
                 .join("")}
             </div>`
          : ""
      }

      ${
        scanned.length
          ? `<div class="muted" style="font-size:0.76rem; margin-top:6px;">
               Archivos inspeccionados: ${scanned.map((f) => `<code>${escapeHtml(f)}</code>`).join(" · ")}
             </div>`
          : ""
      }
    </div>
  `;
}

function renderInspection(report, cached) {
  const container = document.getElementById("inspect-result");
  const badgeMap = {
    green: { cls: "badge-green", label: "🟢 COMPATIBLE TOTAL" },
    yellow: { cls: "badge-yellow", label: "🟡 COMPATIBLE CON MATICES" },
    red: { cls: "badge-red", label: "🔴 INCOMPATIBLE" },
  };
  const b = badgeMap[report.grade] || badgeMap.yellow;

  container.innerHTML = `
    <div class="card">
      <div class="mod-header">
        <div>
          <h3 class="mod-title">${escapeHtml(report.repo)}</h3>
          <span class="muted">${cached ? "Resultado cacheado (10 min)" : "Consultado en vivo desde GitHub"}</span>
        </div>
        <span class="badge ${b.cls}">${b.label}</span>
      </div>

      <div class="meta-grid">
        <div class="meta-item"><span>Licencia</span><strong>${escapeHtml(report.license || "Desconocida")}</strong></div>
        <div class="meta-item"><span>Lenguaje</span><strong>${escapeHtml(report.language || "N/A")}</strong></div>
        <div class="meta-item"><span>Rama por defecto</span><strong>${escapeHtml(report.defaultBranch)}</strong></div>
        <div class="meta-item"><span>Última versión</span><strong>${escapeHtml(report.latestDetectedVersion || "N/A")}</strong></div>
        <div class="meta-item"><span>Estrategia</span><strong>${escapeHtml(report.recommendedStrategy)}</strong></div>
        <div class="meta-item"><span>Workflows CI</span><strong>${escapeHtml(report.workflows.length)}</strong></div>
      </div>

      <div class="pill-row">
        ${(report.detectedPlatforms || []).map((p) => `<span class="pill">${escapeHtml(p)}</span>`).join("")}
        ${report.recommendedTagPattern ? `<span class="pill">tagPattern: ${escapeHtml(report.recommendedTagPattern)}</span>` : ""}
      </div>

      ${renderDeepScan(report.deepScan)}

      ${
        report.notes.length
          ? `<ul class="muted" style="margin-top:12px; padding-left:18px;">${report.notes
              .map((n) => `<li>${escapeHtml(n)}</li>`)
              .join("")}</ul>`
          : ""
      }

      ${
        report.grade !== "red"
          ? `<div class="actions-row" style="margin-top:14px;">
               <button class="btn btn-primary" id="btn-use-inspected">Pedir / crear un mod para este repo →</button>
             </div>`
          : ""
      }
    </div>
  `;

  const useBtn = document.getElementById("btn-use-inspected");
  if (useBtn) {
    useBtn.addEventListener("click", () => {
      document.getElementById("req-repo").value = report.repo;
      switchTab("creator");
    });
  }
}

function stepClass(job, stepName) {
  const order = ["queued", "detecting", "patching", "auditing", "done"];
  if (job.status === "blocked" || job.stage === "failed") {
    const idx = order.indexOf(stepName);
    const failIdx = Math.max(1, order.indexOf(job.stage));
    if (idx < failIdx) return "done";
    if (idx === failIdx) return "failed";
    return "";
  }
  if (job.status === "green" || job.status === "awaiting_local_cli") {
    return "done";
  }
  const currentIdx = order.indexOf(job.stage);
  const idx = order.indexOf(stepName);
  if (idx < currentIdx) return "done";
  if (idx === currentIdx) return "active";
  return "";
}

function renderJobs() {
  const list = document.getElementById("job-list");
  updateLiveBadge();

  if (!state.jobs.length) {
    list.innerHTML = `<div class="empty-state">Todavía no hay trabajos en la cola. Prueba a sincronizar un mod del catálogo o pedir uno nuevo.</div>`;
    return;
  }

  const statusBadge = {
    queued: ["badge-blue", "⏳ En cola"],
    running: ["badge-yellow", "🟡 Procesando"],
    awaiting_local_cli: ["badge-blue", "💻 Listo para tu CLI local"],
    green: ["badge-green", "🟢 Luz verde"],
    blocked: ["badge-red", "🔴 Bloqueado"],
  };

  list.innerHTML = state.jobs
    .map((job) => {
      const [cls, label] = statusBadge[job.status] || ["badge-blue", job.status];
      const title =
        job.kind === "sync_mod"
          ? `Sync · ${job.modId}`
          : `Nuevo Mod · ${job.upstreamRepo} (${job.modId})`;

      const logsText = (job.logs || [])
        .map((l) => `[${l.at.slice(11, 19)}] (${l.stage}) ${l.message}`)
        .join("\n");

      return `
        <article class="card">
          <div class="mod-header">
            <div>
              <h3 class="mod-title">${escapeHtml(title)}</h3>
              <span class="muted">
                ${escapeHtml(job.upstreamRepo)}${job.targetTag ? ` @ ${escapeHtml(job.targetTag)}` : ""}
                · ID: <code>${escapeHtml(job.id)}</code>
              </span>
            </div>
            <span class="badge ${cls}">${label}</span>
          </div>

          <div class="stepper">
            <div class="step ${stepClass(job, "queued")}">1. En cola</div>
            <div class="step ${stepClass(job, "detecting")}">2. Upstream</div>
            <div class="step ${stepClass(job, "patching")}">3. Parche / IA</div>
            <div class="step ${stepClass(job, "auditing")}">4. Auditoría</div>
          </div>

          <div class="pill-row">
            <span class="pill">IA: ${escapeHtml(job.aiMode)}</span>
            ${job.tierUsed ? `<span class="pill">Tier: ${escapeHtml(job.tierUsed)}</span>` : ""}
            <span class="pill">Intentos IA: ${escapeHtml(job.aiAttempts)}</span>
            <span class="pill">Coste est.: $${escapeHtml(job.estimatedCostUsd)}</span>
          </div>

          ${
            job.resultReason
              ? `<div class="audit-box ${job.status === "blocked" ? "failed" : ""}" style="margin-top:10px;">
                   ${escapeHtml(job.resultReason)}
                 </div>`
              : ""
          }

          ${
            job.cliCommand
              ? `<div class="cmd-box">
                   <code>${escapeHtml(job.cliCommand)}</code>
                   <button class="btn btn-secondary" data-copy-cmd="${escapeHtml(job.cliCommand)}">Copiar</button>
                 </div>`
              : job.builderCommand
                ? `<details class="logs" style="margin-top:10px;">
                     <summary>¿Eres creador? Construir este mod en 1 comando (sin clonar Forgeware)</summary>
                     <div class="cmd-box">
                       <code>${escapeHtml(job.builderCommand)}</code>
                       <button class="btn btn-secondary" data-copy-cmd="${escapeHtml(job.builderCommand)}">Copiar</button>
                     </div>
                   </details>`
                : ""
          }

          ${
            job.issueUrl || typeof job.votes === "number"
              ? `<div class="actions-row" style="margin-top:10px;">
                   ${
                     state.publicMode && typeof job.votes === "number"
                       ? `<button class="btn btn-secondary" data-vote-job="${escapeHtml(job.id)}">👍 Quiero este mod (${escapeHtml(job.votes)})</button>`
                       : ""
                   }
                   ${
                     job.issueUrl
                       ? `<a class="btn btn-primary btn-download" href="${escapeHtml(job.issueUrl)}" target="_blank" rel="noreferrer">
                            Abrir petición comunitaria en GitHub ↗
                          </a>`
                       : ""
                   }
                 </div>`
              : ""
          }

          <details class="logs">
            <summary>Ver log en vivo (${(job.logs || []).length} eventos)</summary>
            <pre class="log-pre">${escapeHtml(logsText)}</pre>
          </details>
        </article>
      `;
    })
    .join("");

  list.querySelectorAll("[data-copy-cmd]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.copyCmd);
        btn.textContent = "Copiado ✓";
        setTimeout(() => (btn.textContent = "Copiar"), 1500);
      } catch {
        // Fallback ignored
      }
    });
  });

  list.querySelectorAll("[data-vote-job]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(btn.dataset.voteJob)}/vote`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        const data = await res.json();
        if (res.ok && data.job) {
          upsertJob(data.job);
        }
      } catch {
        btn.disabled = false;
      }
    });
  });
}

function isStaleUpdate(existing, incoming) {
  const existingLogs = (existing.logs || []).length;
  const incomingLogs = (incoming.logs || []).length;
  if (existing.updatedAt && incoming.updatedAt && existing.updatedAt > incoming.updatedAt) {
    return true;
  }
  if (existingLogs > incomingLogs) {
    return true;
  }
  const terminal = new Set(["green", "blocked", "awaiting_local_cli"]);
  if (terminal.has(existing.status) && !terminal.has(incoming.status)) {
    return true;
  }
  return false;
}

function upsertJob(job) {
  const idx = state.jobs.findIndex((j) => j.id === job.id);
  if (idx >= 0) {
    if (isStaleUpdate(state.jobs[idx], job)) {
      return;
    }
    state.jobs[idx] = job;
  } else {
    state.jobs.unshift(job);
  }
  renderJobs();
}

async function loadCatalog(forceRefresh = false) {
  const query = forceRefresh === true ? "?refresh=1" : "";
  const res = await fetch(`/api/mods${query}`);
  const data = await res.json();
  state.mods = data.mods || [];
  state.publicMode = Boolean(data.publicMode);
  renderCatalog();
}

async function loadJobs() {
  const res = await fetch("/api/jobs");
  const data = await res.json();
  state.jobs = data.jobs || [];
  renderJobs();
}

function connectSSE() {
  const es = new EventSource("/api/events");
  es.onopen = () => {
    state.sseConnected = true;
    updateLiveBadge();
  };
  es.onerror = () => {
    state.sseConnected = false;
    updateLiveBadge();
  };
  es.addEventListener("snapshot", (ev) => {
    const payload = JSON.parse(ev.data);
    state.jobs = payload.jobs || [];
    renderJobs();
  });
  es.addEventListener("job", (ev) => {
    const job = JSON.parse(ev.data);
    upsertJob(job);
    if (job.status === "green") {
      void loadCatalog();
    }
  });
}

// Event bindings
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

document.getElementById("btn-refresh-catalog").addEventListener("click", () => loadCatalog(true));
document.getElementById("btn-refresh-jobs").addEventListener("click", loadJobs);
document.getElementById("modal-close").addEventListener("click", () => {
  document.getElementById("mod-modal").classList.add("hidden");
});
document.getElementById("mod-modal").addEventListener("click", (ev) => {
  if (ev.target.id === "mod-modal") {
    document.getElementById("mod-modal").classList.add("hidden");
  }
});

document.querySelectorAll("[data-fill-repo]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.getElementById("inspect-repo").value = btn.dataset.fillRepo;
    document.getElementById("inspect-form").requestSubmit();
  });
});

document.getElementById("inspect-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const repo = document.getElementById("inspect-repo").value.trim();
  const btn = document.getElementById("btn-inspect");
  const out = document.getElementById("inspect-result");
  btn.disabled = true;
  out.innerHTML = `<div class="empty-state">Analizando ${escapeHtml(repo)} en GitHub...</div>`;
  try {
    const res = await fetch(`/api/inspect?repo=${encodeURIComponent(repo)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Error analizando repo");
    renderInspection(data.report, data.cached);
  } catch (err) {
    out.innerHTML = `<div class="audit-box failed">Error: ${escapeHtml(err.message)}</div>`;
  } finally {
    btn.disabled = false;
  }
});

document.querySelectorAll('input[name="aiMode"]').forEach((radio) => {
  radio.addEventListener("change", () => {
    const picker = document.getElementById("local-cli-picker");
    picker.style.display = radio.value === "local-cli" && radio.checked ? "grid" : "none";
  });
});

document.getElementById("request-mod-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const repo = document.getElementById("req-repo").value.trim();
  const name = document.getElementById("req-name").value.trim();
  const featurePrompt = document.getElementById("req-prompt").value.trim();
  const platforms = [...document.querySelectorAll('input[name="platform"]:checked')].map(
    (el) => el.value,
  );
  const aiMode = document.querySelector('input[name="aiMode"]:checked')?.value || "local-cli";
  const localCli = document.getElementById("req-local-cli").value;

  try {
    const res = await fetch("/api/jobs/request-mod", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repo, name, featurePrompt, platforms, aiMode, localCli }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "No se pudo encolar la petición");
    upsertJob(data.job);
    switchTab("queue");
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
});

// Boot
async function boot() {
  await loadCatalog();
  await loadJobs();
  if (state.publicMode) {
    state.sseConnected = true;
    updateLiveBadge();
    return;
  }
  connectSSE();
}

void boot();
