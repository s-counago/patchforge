import {
  fetchLatestModRelease,
  inspectRepository,
  type CompatibilityReport,
  type GitHubRequestOptions,
  type ModReleaseDownload,
} from "../github.ts";
import { CATALOG_BUNDLE } from "./catalog.generated.ts";

const ALLOWED_LOCAL_CLIS = ["claude", "codex", "gemini"] as const;
type AllowedLocalCli = (typeof ALLOWED_LOCAL_CLIS)[number];

export interface CloudflareEnv {
  ASSETS?: { fetch(request: Request): Promise<Response> };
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

function getEdgeCache(): EdgeCache | null {
  const c = (globalThis as { caches?: { default?: EdgeCache } }).caches?.default;
  return c ?? null;
}

function jsonResponse(status: number, data: unknown, extraHeaders?: Record<string, string>): Response {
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

function checkPostSecurity(request: Request): Response | null {
  const ct = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!ct.startsWith("application/json")) {
    return jsonResponse(415, { error: "Content-Type debe ser application/json." });
  }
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
    `https://cache.forgeware.internal/v1/inspect/${encodeURIComponent(repo.toLowerCase())}`,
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
        return jsonResponse(200, { jobs: [] });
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
        const aiMode = body.aiMode === "openrouter" ? "openrouter" : "local-cli";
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
        const cliCommand =
          aiMode === "local-cli"
            ? `npm run cli -- create ${cleanRepo} --id ${modId} --name "${modId}" --prompt "${safePrompt}" --platforms ${platformsArg} --agent local-cli --local-cli ${localCli}`
            : `OPENROUTER_API_KEY=... npm run cli -- create ${cleanRepo} --id ${modId} --name "${modId}" --prompt "${safePrompt}" --platforms ${platformsArg} --agent openrouter`;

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
          "## Comando rápido para contribuidores",
          "```bash",
          cliCommand,
          "```",
        ].join("\n");
        const issueUrl = `https://github.com/${forgeRepo}/issues/new?title=${encodeURIComponent(issueTitle)}&body=${encodeURIComponent(issueBody)}`;

        const reason = `Compatibilidad ${report.grade === "green" ? "🟢" : "🟡"} verificada sobre ${targetTag}. Puedes generarlo en tu máquina con el comando inferior o abrir la petición comunitaria en GitHub.`;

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
            status: aiMode === "local-cli" ? "awaiting_local_cli" : "green",
            stage: "done",
            tierUsed: null,
            aiAttempts: 0,
            estimatedCostUsd: 0,
            auditSummary: `Repositorio ${report.grade.toUpperCase()} · Estrategia ${report.recommendedStrategy}${report.recommendedTagPattern ? ` (${report.recommendedTagPattern})` : ""}`,
            resultReason: reason,
            cliCommand,
            issueUrl,
            logs: [
              { at: now, stage: "detecting", message: `Inspeccionando ${cleanRepo}...` },
              { at: now, stage: "done", message: reason },
            ],
            createdAt: now,
            updatedAt: now,
          },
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
