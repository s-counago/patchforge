import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { validateLocalCli } from "../agent.ts";
import { auditDiff } from "../auditor.ts";
import {
  fetchLatestModRelease,
  forgeRepoSlug,
  inspectRepository,
  type CompatibilityReport,
  type ModReleaseDownload,
} from "../github.ts";
import { getCatalogModDetail, listCatalogMods } from "../registry.ts";
import { DEFAULT_AUDIT_POLICY, validateModConfig } from "../schema.ts";
import { PortalDb, type BuildJob, type JobAiMode } from "./db.ts";
import { BuildQueue, normalizeRepoSlug, type QueueDependencies } from "./queue.ts";

export interface PortalServerDependencies extends QueueDependencies {
  fetchModReleaseFn?: (modId: string) => Promise<ModReleaseDownload | null>;
}

export interface PortalServerOptions {
  dbPath?: string;
  modsRoot?: string;
  webRoot?: string;
  publicMode?: boolean;
  deps?: PortalServerDependencies;
}

export interface PortalServerHandle {
  server: http.Server;
  db: PortalDb;
  queue: BuildQueue;
  close: () => Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const maxBytes = 256 * 1024;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new Error("Payload demasiado grande (máx. 256 KB).");
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("El cuerpo JSON debe ser un objeto.");
  }
  return parsed as Record<string, unknown>;
}

function assertSafePostHeaders(req: IncomingMessage, res: ServerResponse): boolean {
  const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    sendJson(res, 415, { error: "Content-Type debe ser application/json." });
    return false;
  }
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.length > 0) {
    let originHost = "";
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      sendJson(res, 403, { error: "Cabecera Origin inválida." });
      return false;
    }
    const reqHost = String(req.headers.host ?? "").toLowerCase();
    if (reqHost && originHost !== reqHost) {
      sendJson(res, 403, { error: "Petición cross-origin bloqueada." });
      return false;
    }
  }
  return true;
}

function serveStaticFile(res: ServerResponse, webRoot: string, urlPath: string): boolean {
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const resolvedRoot = path.resolve(webRoot);
  const fullPath = path.resolve(resolvedRoot, rel);
  if (!fullPath.startsWith(resolvedRoot)) {
    return false;
  }
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    return false;
  }
  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
    "Cache-Control": "no-cache",
  });
  fs.createReadStream(fullPath).pipe(res);
  return true;
}

export function createPortalServer(opts?: PortalServerOptions): PortalServerHandle {
  const dbPath = opts?.dbPath ?? path.join(process.cwd(), ".data", "patchforge.sqlite");
  const modsRoot = opts?.modsRoot ?? path.join(process.cwd(), "mods");
  const webRoot = opts?.webRoot ?? path.join(process.cwd(), "web");
  const publicMode = opts?.publicMode ?? process.env.PATCHFORGE_PUBLIC_MODE === "1";
  const inspectFn: (repo: string) => Promise<CompatibilityReport> =
    opts?.deps?.inspectRepoFn ?? inspectRepository;
  const fetchReleaseFn: (modId: string) => Promise<ModReleaseDownload | null> =
    opts?.deps?.fetchModReleaseFn ?? ((modId: string) => fetchLatestModRelease(modId));

  const db = new PortalDb(dbPath);
  const queue = new BuildQueue(db, modsRoot, opts?.deps);
  const sseClients = new Set<ServerResponse>();

  const resolveModRelease = async (
    modId: string,
    forceRefresh: boolean,
  ): Promise<ModReleaseDownload | null> => {
    if (!forceRefresh) {
      const cached = db.getCachedModRelease(modId);
      if (cached.hit) return cached.release;
    }
    const fresh = await fetchReleaseFn(modId).catch(() => null);
    db.saveCachedModRelease(modId, fresh);
    return fresh;
  };

  const broadcastJob = (job: BuildJob): void => {
    const frame = `event: job\ndata: ${JSON.stringify(job)}\n\n`;
    for (const client of sseClients) {
      if (!client.writableEnded) {
        client.write(frame);
      }
    }
  };

  queue.on("job", broadcastJob);

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname;

      // Health
      if (method === "GET" && pathname === "/api/health") {
        const jobs = db.listJobs(100);
        const queuedCount = jobs.filter((j) => j.status === "queued").length;
        const runningCount = jobs.filter((j) => j.status === "running").length;
        sendJson(res, 200, {
          ok: true,
          service: "patchforge-portal",
          publicMode,
          queuedCount,
          runningCount,
          totalMods: listCatalogMods(modsRoot).length,
        });
        return;
      }

      // SSE Real-time traffic-light stream
      if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.write(`event: snapshot\ndata: ${JSON.stringify({ jobs: db.listJobs(30) })}\n\n`);
        sseClients.add(res);
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      // Catalog list (Normi view + downloadable release metadata)
      if (method === "GET" && pathname === "/api/mods") {
        const forceRefresh = url.searchParams.get("refresh") === "1";
        const summaries = listCatalogMods(modsRoot);
        const mods = await Promise.all(
          summaries.map(async (mod) => ({
            ...mod,
            release: await resolveModRelease(mod.id, forceRefresh),
          })),
        );
        sendJson(res, 200, { mods, publicMode });
        return;
      }

      // Single mod detail (spec + patch + audit + downloadable release)
      const modMatch = /^\/api\/mods\/([a-z0-9-]+)$/.exec(pathname);
      if (method === "GET" && modMatch?.[1]) {
        const detail = getCatalogModDetail(modsRoot, modMatch[1]);
        if (!detail) {
          sendJson(res, 404, { error: "Mod no encontrado." });
          return;
        }
        const forceRefresh = url.searchParams.get("refresh") === "1";
        const release = await resolveModRelease(detail.id, forceRefresh);
        sendJson(res, 200, { mod: { ...detail, release } });
        return;
      }

      // Live compatibility inspector (🟢 / 🟡 / 🔴)
      if (method === "GET" && pathname === "/api/inspect") {
        const rawRepo = url.searchParams.get("repo") ?? "";
        const repo = normalizeRepoSlug(rawRepo);
        if (!repo) {
          sendJson(res, 400, {
            error: "Indica un repositorio válido (ej. anomalyco/hex o URL de GitHub).",
          });
          return;
        }
        const forceRefresh = url.searchParams.get("refresh") === "1";
        let report = forceRefresh ? null : db.getCachedInspection(repo);
        let cached = true;
        if (!report) {
          report = await inspectFn(repo);
          db.saveCachedInspection(repo, report);
          cached = false;
        }
        sendJson(res, 200, { report, cached });
        return;
      }

      // List queue / jobs
      if (method === "GET" && pathname === "/api/jobs") {
        const jobs = db.listJobs(50);
        const queuedIds = jobs
          .filter((j) => j.status === "queued")
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
          .map((j) => j.id);
        sendJson(res, 200, {
          jobs: jobs.map((j) => ({
            ...j,
            queuePosition: j.status === "queued" ? queuedIds.indexOf(j.id) + 1 : null,
          })),
        });
        return;
      }

      // Single job
      const jobMatch = /^\/api\/jobs\/([a-zA-Z0-9-]+)$/.exec(pathname);
      if (method === "GET" && jobMatch?.[1]) {
        const job = db.getJob(jobMatch[1]);
        if (!job) {
          sendJson(res, 404, { error: "Trabajo no encontrado." });
          return;
        }
        sendJson(res, 200, { job });
        return;
      }

      // Enqueue sync for an existing mod
      if (method === "POST" && pathname === "/api/jobs/sync") {
        if (!assertSafePostHeaders(req, res)) return;
        if (publicMode) {
          sendJson(res, 403, {
            error: "La ejecución de sync en servidor está desactivada en modo público.",
          });
          return;
        }
        const body = await readJsonBody(req);
        const modId = typeof body.modId === "string" ? body.modId : "";
        const targetTag = typeof body.targetTag === "string" ? body.targetTag : undefined;
        const aiMode =
          body.aiMode === "openrouter" || body.aiMode === "local-cli" ? body.aiMode : "none";
        const localCli =
          body.localCli !== undefined
            ? validateLocalCli(typeof body.localCli === "string" ? body.localCli : String(body.localCli))
            : undefined;
        const ephemeralApiKey =
          typeof body.apiKey === "string" && body.apiKey.trim().length > 0
            ? body.apiKey.trim()
            : undefined;
        const dryRun = body.dryRun === true;

        const job = queue.enqueueSync({
          modId,
          targetTag,
          aiMode,
          localCli,
          ephemeralApiKey,
          dryRun,
        });
        sendJson(res, 202, { job });
        return;
      }

      // Enqueue new community mod request
      if (method === "POST" && pathname === "/api/jobs/request-mod") {
        if (!assertSafePostHeaders(req, res)) return;
        const body = await readJsonBody(req);
        const repo = typeof body.repo === "string" ? body.repo : "";
        const name = typeof body.name === "string" ? body.name : "";
        const featurePrompt = typeof body.featurePrompt === "string" ? body.featurePrompt : "";
        const platforms = Array.isArray(body.platforms)
          ? body.platforms.filter((p): p is string => typeof p === "string")
          : ["windows-x64"];
        const aiMode: JobAiMode =
          body.aiMode === "openrouter" ||
          body.aiMode === "local-cli" ||
          body.aiMode === "community"
            ? body.aiMode
            : "local-cli";
        const localCli = validateLocalCli(
          typeof body.localCli === "string" ? body.localCli : "claude",
        );

        const job = queue.enqueueNewModRequest({
          repo,
          name,
          featurePrompt,
          platforms,
          aiMode,
          localCli,
        });
        sendJson(res, 202, { job });
        return;
      }

      // List audited community submissions
      if (method === "GET" && pathname === "/api/submissions") {
        const submissions = db.listSubmissions(30).map((s) => ({
          id: s.id,
          modId: s.modId,
          upstreamRepo: s.upstreamRepo,
          relativeModPath: s.relativeModPath,
          auditSummary: s.auditSummary,
          createdAt: s.createdAt,
        }));
        sendJson(res, 200, { submissions });
        return;
      }

      // Receive zero-clone mod submission from `npx forgeware submit`
      if (method === "POST" && pathname === "/api/submissions") {
        if (!assertSafePostHeaders(req, res)) return;
        const body = await readJsonBody(req);
        const patchDiff = typeof body.patchDiff === "string" ? body.patchDiff : "";
        const specMarkdown = typeof body.specMarkdown === "string" ? body.specMarkdown : "";
        const relativeModPath =
          typeof body.relativeModPath === "string" ? body.relativeModPath : "";
        const config = validateModConfig(body.config);

        if (!specMarkdown.trim()) {
          sendJson(res, 400, { ok: false, error: "Falta specMarkdown en el envío." });
          return;
        }

        // Enforce strict baseline audit policy on external submissions (never trust permissive flags)
        const strictAudit = auditDiff(patchDiff, {
          ...DEFAULT_AUDIT_POLICY,
          allowedPaths: config.auditPolicy.allowedPaths,
        });
        if (!strictAudit.passed) {
          sendJson(res, 400, {
            ok: false,
            error: `Bloqueado por auditoría de seguridad en servidor: ${strictAudit.humanSummary}`,
            audit: strictAudit,
          });
          return;
        }

        const submissionId = `sub_${crypto.randomUUID().slice(0, 12)}`;
        const createdAt = new Date().toISOString();
        db.saveSubmission({
          id: submissionId,
          modId: config.id,
          upstreamRepo: config.upstream.repo,
          relativeModPath: relativeModPath || `mods/${config.upstream.repo.replace("/", "-")}/${config.id}`,
          auditSummary: strictAudit.humanSummary,
          bundleJson: JSON.stringify(body),
          createdAt,
        });

        const forgeRepo = forgeRepoSlug();
        const issueTitle = `[Mod Submission] ${config.name} (${config.upstream.repo})`;
        const issueUrl = `https://github.com/${forgeRepo}/issues/new?title=${encodeURIComponent(issueTitle)}`;

        sendJson(res, 201, {
          ok: true,
          submissionId,
          issueUrl,
          audit: strictAudit,
          message: `Mod ${config.id} recibido y verificado por el auditor de servidor (${submissionId}).`,
        });
        return;
      }

      // Static frontend files
      if (method === "GET" && serveStaticFile(res, webRoot, pathname)) {
        return;
      }

      sendJson(res, 404, { error: "Ruta no encontrada." });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: msg });
    }
  });

  const close = async (): Promise<void> => {
    for (const client of sseClients) {
      client.end();
    }
    sseClients.clear();
    queue.off("job", broadcastJob);
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    db.close();
  };

  return { server, db, queue, close };
}
