import { auditDiff, type AuditReport } from "../auditor.ts";
import {
  fetchLatestModRelease,
  inspectRepository,
  type CompatibilityReport,
  type GitHubRequestOptions,
  type ModReleaseDownload,
} from "../github.ts";
import type { AuditPolicy } from "../schema.ts";
import { CATALOG_BUNDLE } from "./catalog.generated.ts";

const ALLOWED_LOCAL_CLIS = ["claude", "codex", "gemini"] as const;
type AllowedLocalCli = (typeof ALLOWED_LOCAL_CLIS)[number];

const STRICT_SUBMISSION_POLICY: AuditPolicy = {
  allowNetworkCalls: false,
  allowProcessSpawn: false,
  allowUnsafeCode: false,
  allowDependencyChanges: false,
  allowBuildScriptChanges: false,
};

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatement;
}

export interface CloudflareEnv {
  ASSETS?: { fetch(request: Request): Promise<Response> };
  DB?: D1DatabaseLike;
  PATCHFORGE_FORGE_REPO?: string;
  PATCHFORGE_GITHUB_API_BASE?: string;
  GITHUB_TOKEN?: string;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface EdgeCache {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
}

let d1Initialized = false;
async function ensureD1Tables(db?: D1DatabaseLike): Promise<void> {
  if (!db || d1Initialized) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS community_requests (
        id TEXT PRIMARY KEY,
        job_json TEXT NOT NULL,
        votes INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      )`,
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS mod_submissions (
        id TEXT PRIMARY KEY,
        mod_id TEXT NOT NULL,
        upstream_repo TEXT NOT NULL,
        relative_mod_path TEXT NOT NULL,
        audit_summary TEXT NOT NULL,
        bundle_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    )
    .run();
  d1Initialized = true;
}

function getEdgeCache(): EdgeCache | null {
  const c = (globalThis as { caches?: { default?: EdgeCache } }).caches?.default;
  return c ?? null;
}

function jsonResponse(
  status: number,
  data: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function normalizeRepoSlug(raw: string): string | null {
  const trimmed = raw.trim();
  const urlMatch = /github\.com\/([^/\s]+)\/([^/\s#?]+)/i.exec(trimmed);
  if (urlMatch?.[1] && urlMatch?.[2]) {
    return `${urlMatch[1]}/${urlMatch[2].replace(/\.git$/i, "")}`;
  }
  if (/^[^/\s]+\/[^/\s]+$/.test(trimmed)) {
    return trimmed.replace(/\.git$/i, "");
  }
  return null;
}

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "custom-mod"
  );
}

function validateCliName(raw: unknown): AllowedLocalCli {
  const cleaned = typeof raw === "string" && raw.trim() ? raw.trim() : "claude";
  if ((ALLOWED_LOCAL_CLIS as readonly string[]).includes(cleaned)) {
    return cleaned as AllowedLocalCli;
  }
  throw new Error(
    `CLI local no permitido: "${cleaned}". Solo se admiten: ${ALLOWED_LOCAL_CLIS.join(", ")}.`,
  );
}

function checkPostSecurity(request: Request, enforceSameOrigin = true): Response | null {
  const ct = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!ct.startsWith("application/json")) {
    return jsonResponse(415, { error: "Content-Type debe ser application/json." });
  }
  if (enforceSameOrigin) {
    const origin = request.headers.get("origin");
    if (origin) {
      let originHost = "";
      try {
        originHost = new URL(origin).host.toLowerCase();
      } catch {
        return jsonResponse(403, { error: "Cabecera Origin inválida." });
      }
      const reqHost = new URL(request.url).host.toLowerCase();
      if (reqHost && originHost !== reqHost) {
        return jsonResponse(403, { error: "Petición cross-origin bloqueada." });
      }
    }
  }
  return null;
}

async function resolveCachedRelease(
  modId: string,
  forgeRepo: string,
  ghOpts: GitHubRequestOptions,
  forceRefresh: boolean,
  ctx?: WorkerExecutionContext,
): Promise<ModReleaseDownload | null> {
  const cache = getEdgeCache();
  const cacheKey = new Request(
    `https://cache.forgeware.internal/v1/release/${encodeURIComponent(forgeRepo)}/${encodeURIComponent(modId)}`,
  );

  if (cache && !forceRefresh) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const payload = (await hit.json()) as { release: ModReleaseDownload | null };
      return payload.release;
    }
  }

  const release = await fetchLatestModRelease(modId, forgeRepo, ghOpts).catch(() => null);
  if (cache) {
    const ttl = release ? 300 : 60;
    const toStore = new Response(JSON.stringify({ release }), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${ttl}`,
      },
    });
    const putPromise = cache.put(cacheKey, toStore);
    if (ctx) ctx.waitUntil(putPromise);
    else await putPromise;
  }
  return release;
}

async function resolveCachedInspection(
  repo: string,
  ghOpts: GitHubRequestOptions,
  forceRefresh: boolean,
  ctx?: WorkerExecutionContext,
): Promise<{ report: CompatibilityReport; cached: boolean }> {
  const cache = getEdgeCache();
  const cacheKey = new Request(
    `https://cache.forgeware.internal/v2/inspect/${encodeURIComponent(repo.toLowerCase())}`,
  );

  if (cache && !forceRefresh) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const report = (await hit.json()) as CompatibilityReport;
      return { report, cached: true };
    }
  }

  const report = await inspectRepository(repo, ghOpts);
  if (cache) {
    const toStore = new Response(JSON.stringify(report), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=600",
      },
    });
    const putPromise = cache.put(cacheKey, toStore);
    if (ctx) ctx.waitUntil(putPromise);
    else await putPromise;
  }
  return { report, cached: false };
}

export default {
  async fetch(
    request: Request,
    env: CloudflareEnv = {},
    ctx?: WorkerExecutionContext,
  ): Promise<Response> {
    try {
      const url = new URL(request.url);
      const method = request.method.toUpperCase();
      const pathname = url.pathname;
      const forgeRepo = (env.PATCHFORGE_FORGE_REPO || "s-counago/patchforge").trim();
      const ghOpts: GitHubRequestOptions = {
        apiBase: env.PATCHFORGE_GITHUB_API_BASE,
        githubToken: env.GITHUB_TOKEN,
        forgeRepo,
      };

      if (method === "GET" && pathname === "/api/health") {
        return jsonResponse(200, {
          ok: true,
          service: "forgeware-edge",
          publicMode: true,
          d1Bound: Boolean(env.DB),
          queuedCount: 0,
          runningCount: 0,
          totalMods: CATALOG_BUNDLE.length,
        });
      }

      if (method === "GET" && pathname === "/api/events") {
        return new Response(`event: snapshot\ndata: ${JSON.stringify({ jobs: [] })}\n\n`, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
          },
        });
      }

      if (method === "GET" && pathname === "/api/jobs") {
        if (!env.DB) {
          return jsonResponse(200, { jobs: [] });
        }
        await ensureD1Tables(env.DB);
        const rows = await env.DB.prepare(
          "SELECT id, job_json, votes FROM community_requests ORDER BY votes DESC, created_at DESC LIMIT 40",
        ).all<{ id: string; job_json: string; votes: number }>();
        const jobs = (rows.results ?? []).map((r) => ({
          ...(JSON.parse(r.job_json) as Record<string, unknown>),
          votes: r.votes,
        }));
        return jsonResponse(200, { jobs });
      }

      const voteMatch = /^\/api\/jobs\/([a-zA-Z0-9_-]+)\/vote$/.exec(pathname);
      if (method === "POST" && voteMatch?.[1]) {
        const blocked = checkPostSecurity(request);
        if (blocked) return blocked;
        if (!env.DB) {
          return jsonResponse(400, { error: "Base de datos D1 no disponible." });
        }
        await ensureD1Tables(env.DB);
        const jobId = voteMatch[1];
        await env.DB.prepare("UPDATE community_requests SET votes = votes + 1 WHERE id = ?")
          .bind(jobId)
          .run();
        const row = await env.DB.prepare(
          "SELECT job_json, votes FROM community_requests WHERE id = ?",
        )
          .bind(jobId)
          .first<{ job_json: string; votes: number }>();
        if (!row) return jsonResponse(404, { error: "Petición no encontrada." });
        return jsonResponse(200, {
          job: { ...(JSON.parse(row.job_json) as Record<string, unknown>), votes: row.votes },
        });
      }

      if (method === "GET" && pathname === "/api/mods") {
        const forceRefresh = url.searchParams.get("refresh") === "1";
        const mods = await Promise.all(
          CATALOG_BUNDLE.map(async (entry) => {
            const release = await resolveCachedRelease(
              entry.id,
              forgeRepo,
              ghOpts,
              forceRefresh,
              ctx,
            );
            const state =
              release?.upstreamTag && release.upstreamTag !== entry.state.lastVerifiedTag
                ? { ...entry.state, lastVerifiedTag: release.upstreamTag }
                : entry.state;
            return {
              id: entry.id,
              dir: entry.relativeDir,
              relativeDir: entry.relativeDir,
              config: entry.config,
              state,
              audit: entry.audit,
              release,
            };
          }),
        );
        return jsonResponse(200, { mods, publicMode: true });
      }

      const modMatch = /^\/api\/mods\/([a-z0-9-]+)$/.exec(pathname);
      if (method === "GET" && modMatch?.[1]) {
        const found = CATALOG_BUNDLE.find((m) => m.id === modMatch[1]);
        if (!found) {
          return jsonResponse(404, { error: "Mod no encontrado." });
        }
        const forceRefresh = url.searchParams.get("refresh") === "1";
        const release = await resolveCachedRelease(found.id, forgeRepo, ghOpts, forceRefresh, ctx);
        const state =
          release?.upstreamTag && release.upstreamTag !== found.state.lastVerifiedTag
            ? { ...found.state, lastVerifiedTag: release.upstreamTag }
            : found.state;
        return jsonResponse(200, {
          mod: {
            ...found,
            state,
            release,
          },
        });
      }

      if (method === "GET" && pathname === "/api/inspect") {
        const rawRepo = url.searchParams.get("repo") ?? "";
        const repo = normalizeRepoSlug(rawRepo);
        if (!repo) {
          return jsonResponse(400, {
            error: "Indica un repositorio válido (ej. anomalyco/hex o URL de GitHub).",
          });
        }
        const forceRefresh = url.searchParams.get("refresh") === "1";
        const { report, cached } = await resolveCachedInspection(repo, ghOpts, forceRefresh, ctx);
        return jsonResponse(200, { report, cached });
      }

      if (method === "POST" && pathname === "/api/jobs/sync") {
        const blocked = checkPostSecurity(request);
        if (blocked) return blocked;
        return jsonResponse(403, {
          error: "La ejecución de sync en servidor está desactivada en el catálogo público.",
        });
      }

      if (method === "POST" && pathname === "/api/jobs/request-mod") {
        const blocked = checkPostSecurity(request);
        if (blocked) return blocked;

        const rawText = (await request.text()).trim();
        if (rawText.length > 128 * 1024) {
          return jsonResponse(400, { error: "Payload demasiado grande." });
        }
        const body = (rawText ? JSON.parse(rawText) : {}) as Record<string, unknown>;
        const cleanRepo = normalizeRepoSlug(typeof body.repo === "string" ? body.repo : "");
        if (!cleanRepo) {
          return jsonResponse(400, {
            error: "Repositorio inválido. Usa formato owner/repo o URL de GitHub.",
          });
        }
        const name = typeof body.name === "string" ? body.name.trim() : "";
        const featurePrompt =
          typeof body.featurePrompt === "string" ? body.featurePrompt.trim() : "";
        if (featurePrompt.length < 10) {
          return jsonResponse(400, {
            error: "Describe la función deseada con al menos 10 caracteres.",
          });
        }

        const platforms = Array.isArray(body.platforms)
          ? body.platforms.filter((p): p is string => typeof p === "string")
          : ["windows-x64"];
        const chosenPlatforms = platforms.length > 0 ? platforms : ["windows-x64"];
        const aiMode =
          body.aiMode === "openrouter" || body.aiMode === "community"
            ? body.aiMode
            : "local-cli";
        const localCli = validateCliName(body.localCli);

        const now = new Date().toISOString();
        const id = crypto.randomUUID().slice(0, 12);
        const modId = slugify(`${cleanRepo.split("/")[1] ?? "app"}-${name || "custom"}`);

        const { report } = await resolveCachedInspection(cleanRepo, ghOpts, false, ctx);
        const targetTag = report.latestDetectedVersion ?? report.defaultBranch;

        if (report.grade === "red") {
          const reason = `Repositorio marcado 🔴 INCOMPATIBLE: ${report.notes.join(" ")}`;
          return jsonResponse(202, {
            job: {
              id,
              kind: "request_new_mod",
              modId,
              modDir: null,
              upstreamRepo: cleanRepo,
              targetTag,
              featurePrompt,
              platforms: chosenPlatforms,
              aiMode,
              localCli,
              dryRun: false,
              status: "blocked",
              stage: "failed",
              tierUsed: null,
              aiAttempts: 0,
              estimatedCostUsd: 0,
              auditSummary: null,
              resultReason: reason,
              cliCommand: null,
              logs: [
                { at: now, stage: "detecting", message: `Inspeccionado ${cleanRepo} en GitHub.` },
                { at: now, stage: "failed", message: reason },
              ],
              createdAt: now,
              updatedAt: now,
            },
          });
        }

        const safePrompt = featurePrompt.replace(/[\r\n]+/g, " ").replace(/"/g, "'");
        const platformsArg = chosenPlatforms.join(",");
        const builderCommand = `npx forgeware create ${cleanRepo} --id ${modId} --name "${modId}" --prompt "${safePrompt}" --platforms ${platformsArg} --agent local-cli --local-cli ${localCli} --submit`;
        const cliCommand =
          aiMode === "community"
            ? null
            : aiMode === "local-cli"
              ? builderCommand
              : `OPENROUTER_API_KEY=... npx forgeware create ${cleanRepo} --id ${modId} --name "${modId}" --prompt "${safePrompt}" --platforms ${platformsArg} --agent openrouter --submit`;

        const issueTitle = `[Mod Request] ${cleanRepo}: ${name || modId}`;
        const issueBody = [
          "## Petición de Mod en Forgeware",
          `- **Repositorio upstream:** \`${cleanRepo}\` (${report.grade === "green" ? "🟢 Compatible total" : "🟡 Compatible con matices"})`,
          `- **Licencia detectada:** \`${report.license ?? "N/A"}\` · **Versión base:** \`${targetTag}\``,
          `- **Plataformas:** \`${platformsArg}\``,
          "",
          "## Función solicitada",
          featurePrompt,
          "",
          "## Comando en 1 línea para contribuidores (sin clonar Forgeware)",
          "```bash",
          builderCommand,
          "```",
        ].join("\n");
        const issueUrl = `https://github.com/${forgeRepo}/issues/new?title=${encodeURIComponent(issueTitle)}&body=${encodeURIComponent(issueBody)}`;

        const reason =
          aiMode === "community"
            ? `Petición publicada en el tablón comunitario de Forgeware (${report.grade.toUpperCase()} sobre ${targetTag}). Otros usuarios pueden votarla y cualquier creador puede fabricarla.`
            : `Compatibilidad ${report.grade === "green" ? "🟢" : "🟡"} verificada sobre ${targetTag}. Ejecuta el comando en cualquier carpeta (sin clonar este repo) para generarlo, auditarlo y enviarlo.`;

        const job = {
          id,
          kind: "request_new_mod",
          modId,
          modDir: null,
          upstreamRepo: cleanRepo,
          targetTag,
          featurePrompt,
          platforms: chosenPlatforms,
          aiMode,
          localCli,
          dryRun: false,
          status: aiMode === "local-cli" ? "awaiting_local_cli" : "green",
          stage: "done",
          tierUsed: null,
          aiAttempts: 0,
          estimatedCostUsd: 0,
          auditSummary: `Repositorio ${report.grade.toUpperCase()} · Estrategia ${report.recommendedStrategy}${report.recommendedTagPattern ? ` (${report.recommendedTagPattern})` : ""}`,
          resultReason: reason,
          cliCommand,
          builderCommand,
          issueUrl,
          votes: 1,
          logs: [
            { at: now, stage: "detecting", message: `Inspeccionando ${cleanRepo}...` },
            { at: now, stage: "done", message: reason },
          ],
          createdAt: now,
          updatedAt: now,
        };

        if (env.DB) {
          await ensureD1Tables(env.DB);
          await env.DB.prepare(
            "INSERT INTO community_requests (id, job_json, votes, created_at) VALUES (?, ?, 1, ?)",
          )
            .bind(id, JSON.stringify(job), now)
            .run();
        }

        return jsonResponse(202, { job });
      }

      if (method === "GET" && pathname === "/api/submissions") {
        if (!env.DB) return jsonResponse(200, { submissions: [] });
        await ensureD1Tables(env.DB);
        const rows = await env.DB.prepare(
          "SELECT id, mod_id, upstream_repo, relative_mod_path, audit_summary, created_at FROM mod_submissions ORDER BY created_at DESC LIMIT 30",
        ).all<{
          id: string;
          mod_id: string;
          upstream_repo: string;
          relative_mod_path: string;
          audit_summary: string;
          created_at: string;
        }>();
        const submissions = (rows.results ?? []).map((r) => ({
          id: r.id,
          modId: r.mod_id,
          upstreamRepo: r.upstream_repo,
          relativeModPath: r.relative_mod_path,
          auditSummary: r.audit_summary,
          createdAt: r.created_at,
        }));
        return jsonResponse(200, { submissions });
      }

      // Zero-clone submission endpoint from `npx forgeware submit` (CLI has no Origin header)
      if (method === "POST" && pathname === "/api/submissions") {
        const blocked = checkPostSecurity(request, true);
        if (blocked) return blocked;

        const rawText = (await request.text()).trim();
        if (rawText.length > 256 * 1024) {
          return jsonResponse(400, { ok: false, error: "Bundle demasiado grande (máx. 256 KB)." });
        }
        const body = (rawText ? JSON.parse(rawText) : {}) as Record<string, unknown>;
        const cfg = (body.config ?? {}) as Record<string, unknown>;
        const upstream = (cfg.upstream ?? {}) as Record<string, unknown>;
        const modId = typeof cfg.id === "string" && /^[a-z0-9-]+$/.test(cfg.id) ? cfg.id : "";
        const modName = typeof cfg.name === "string" ? cfg.name.trim() : "";
        const upstreamRepo =
          typeof upstream.repo === "string" ? normalizeRepoSlug(upstream.repo) : null;
        const patchDiff = typeof body.patchDiff === "string" ? body.patchDiff : "";
        const specMarkdown = typeof body.specMarkdown === "string" ? body.specMarkdown : "";
        const relativeModPath =
          typeof body.relativeModPath === "string" && body.relativeModPath.startsWith("mods/")
            ? body.relativeModPath
            : `mods/${(upstreamRepo ?? "upstream/app").replace("/", "-")}/${modId}`;

        if (!modId || !modName || !upstreamRepo || !specMarkdown.trim()) {
          return jsonResponse(400, {
            ok: false,
            error: "Bundle incompleto: requiere config.id, config.name, config.upstream.repo y specMarkdown.",
          });
        }

        const rawPolicy = (cfg.auditPolicy ?? {}) as { allowedPaths?: unknown };
        const allowedPaths = Array.isArray(rawPolicy.allowedPaths)
          ? rawPolicy.allowedPaths.filter((p): p is string => typeof p === "string")
          : undefined;

        const strictAudit: AuditReport = auditDiff(patchDiff, {
          ...STRICT_SUBMISSION_POLICY,
          allowedPaths,
        });

        if (!strictAudit.passed) {
          return jsonResponse(400, {
            ok: false,
            error: `Bloqueado por auditoría de seguridad en Edge: ${strictAudit.humanSummary}`,
            audit: strictAudit,
          });
        }

        const submissionId = `sub_${crypto.randomUUID().slice(0, 12)}`;
        const createdAt = new Date().toISOString();

        if (env.DB) {
          await ensureD1Tables(env.DB);
          await env.DB.prepare(
            `INSERT INTO mod_submissions (
              id, mod_id, upstream_repo, relative_mod_path, audit_summary, bundle_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
            .bind(
              submissionId,
              modId,
              upstreamRepo,
              relativeModPath,
              strictAudit.humanSummary,
              JSON.stringify(body),
              createdAt,
            )
            .run();
        }

        const issueTitle = `[Mod Submission] ${modName} (${upstreamRepo})`;
        const issueUrl = `https://github.com/${forgeRepo}/issues/new?title=${encodeURIComponent(issueTitle)}`;

        return jsonResponse(201, {
          ok: true,
          submissionId,
          issueUrl,
          audit: strictAudit,
          message: `Mod ${modId} recibido, auditado en Edge y guardado en Forgeware (${submissionId}).`,
        });
      }

      if (pathname.startsWith("/api/")) {
        return jsonResponse(404, { error: "Ruta API no encontrada." });
      }

      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return jsonResponse(404, { error: "Recurso no encontrado." });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return jsonResponse(400, { error: msg });
    }
  },
};
