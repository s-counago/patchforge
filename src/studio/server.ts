import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { detectLocalAgents } from "../agent.ts";
import { findProgram } from "../exec.ts";
import { getCatalogModDetail } from "../registry.ts";
import { parseRequestInput } from "../requests.ts";
import { submitMod } from "../submit.ts";
import { readStudioAsset, STUDIO_ASSETS } from "./assets.ts";
import { StudioDb, type StudioJob } from "./db.ts";
import { BuildQueue, type QueueDependencies } from "./queue.ts";

export const DEFAULT_SITE = "https://forgeware.sejio.computer";

export interface StudioOptions {
  /** Holds mods/ and Studio's own data. */
  homeDir: string;
  dbPath?: string;
  /** Public Forgeware site to read requests from and send mods to. */
  siteUrl?: string;
  deps?: QueueDependencies & { submitModFn?: typeof submitMod; detectAgentsFn?: typeof detectLocalAgents };
}

export interface StudioHandle {
  server: http.Server;
  queue: BuildQueue;
  close: () => Promise<void>;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
};

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

/**
 * Studio can start programs, so only pages it serves may talk to it. Checking Host as well as
 * Origin stops a website that points its own domain name at 127.0.0.1.
 */
function assertLocalCaller(req: IncomingMessage): void {
  const host = (req.headers.host ?? "").toLowerCase();
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) throw new HttpError(403, "Studio only answers on this computer.");
  if (req.method === "GET") return;
  if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json.");
  }
  if (req.headers.origin !== `http://${host}`) throw new HttpError(403, "Cross-origin request blocked.");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 64 * 1024) throw new HttpError(413, "That is too large to send.");
    chunks.push(chunk);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "The request must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

export function createStudioServer(opts: StudioOptions): StudioHandle {
  const modsRoot = path.join(opts.homeDir, "mods");
  const siteUrl = (opts.siteUrl || process.env.FORGEWARE_SERVER_URL || DEFAULT_SITE).replace(/\/+$/, "");
  const submitModFn = opts.deps?.submitModFn ?? submitMod;
  const detectAgentsFn = opts.deps?.detectAgentsFn ?? detectLocalAgents;
  const db = new StudioDb(opts.dbPath ?? path.join(opts.homeDir, ".data", "studio.sqlite"));
  db.failInterrupted();
  const queue = new BuildQueue(db, modsRoot, opts.deps);
  const clients = new Set<ServerResponse>();
  const broadcast = (event: string, data: unknown): void => {
    for (const client of clients) client.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  queue.on("job", (job) => broadcast("job", job));
  queue.on("output", (output) => broadcast("output", output));

  const fromSite = async (pathname: string): Promise<unknown> => {
    const res = await fetch(`${siteUrl}${pathname}`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (!res) throw new HttpError(502, "Could not reach Forgeware. Check your connection.");
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    if (!res.ok || !data) throw new HttpError(502, data?.error ?? "Forgeware is not answering right now.");
    return data;
  };

  /** The author finishes sending on the site, so ask it whether that has happened. */
  const checkConfirmed = async (job: StudioJob): Promise<StudioJob> => {
    const draft = /\/submit\/([a-f0-9]{32})$/.exec(job.confirmUrl ?? "")?.[1];
    if (job.status !== "ready" || !draft) return job;
    const data = (await fromSite(`/api/drafts/${draft}`).catch(() => null)) as {
      draft: { submissionId: string | null; issueUrl: string | null };
    } | null;
    if (!data?.draft.submissionId) return job;
    return queue.update(job.id, {
      status: "submitted",
      submissionId: data.draft.submissionId,
      submissionUrl: data.draft.issueUrl,
    });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    assertLocalCaller(req);
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    const get = req.method === "GET";
    const post = req.method === "POST";

    const asset = get && Object.hasOwn(STUDIO_ASSETS, pathname) ? STUDIO_ASSETS[pathname] : undefined;
    if (asset) {
      res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": asset.type });
      res.end(readStudioAsset(asset.file));
      return;
    }

    if (get && pathname === "/api/health") return sendJson(res, 200, { ok: true, service: "forgeware-studio" });

    if (get && pathname === "/api/state") {
      return sendJson(res, 200, {
        agents: detectAgentsFn(),
        git: findProgram("git") !== null,
        github: findProgram("gh") !== null,
        siteUrl,
        modsRoot,
        jobs: db.list(),
      });
    }

    if (get && pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform" });
      res.write(": connected\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    if (get && pathname === "/api/requests") return sendJson(res, 200, await fromSite("/api/requests"));
    const request = /^\/api\/requests\/([a-z0-9]{12})$/.exec(pathname);
    if (get && request) return sendJson(res, 200, await fromSite(`/api/requests/${request[1]}`));

    if (post && pathname === "/api/builds") {
      const body = await readJson(req);
      const requestId = typeof body.requestId === "string" && /^[a-z0-9]{12}$/.test(body.requestId) ? body.requestId : null;
      const agent = String(body.agent ?? "");
      if (!detectAgentsFn().some((a) => a.id === agent && a.installed)) {
        throw new HttpError(400, "Choose an AI app that is installed on this computer.");
      }
      // What the person reviewed on screen is what gets built, even if the public request changed since
      return sendJson(res, 202, { job: queue.enqueueCreate({ ...parseRequestInput(body), agent, requestId }) });
    }

    const update = /^\/api\/mods\/([a-z0-9-]+)\/update$/.exec(pathname);
    if (post && update?.[1]) {
      const body = await readJson(req);
      const agent = typeof body.agent === "string" && body.agent ? body.agent : null;
      return sendJson(res, 202, { job: queue.enqueueUpdate(update[1], agent) });
    }

    const action = /^\/api\/builds\/([a-z0-9]{12})(?:\/(cancel|submit))?$/.exec(pathname);
    const job = action?.[1] ? db.get(action[1]) : null;
    if (action && !job) throw new HttpError(404, "That build does not exist.");
    if (action && job && get && !action[2]) {
      const mod = job.modDir && job.modId ? getCatalogModDetail(modsRoot, job.modId) : null;
      return sendJson(res, 200, { job: await checkConfirmed(job), log: queue.log(job.id), patch: mod?.patchDiff ?? null });
    }
    if (job && post && action?.[2] === "cancel") return sendJson(res, 200, { job: queue.cancel(job.id) });
    if (job && post && action?.[2] === "submit") {
      const body = await readJson(req);
      if (job.status !== "ready" || !job.modDir) throw new HttpError(409, "Only a finished mod can be sent.");
      const result = await submitModFn({
        modDir: job.modDir,
        mode: body.via === "github" ? "gh-pr" : "http",
        serverUrl: siteUrl,
      });
      if (result.status !== "submitted") throw new HttpError(400, result.reason);
      if (result.confirmUrl) return sendJson(res, 200, { job: queue.update(job.id, { confirmUrl: result.confirmUrl }) });
      return sendJson(res, 200, {
        job: queue.update(job.id, {
          status: "submitted",
          submissionUrl: result.prUrl ?? result.issueUrl,
          submissionId: result.submissionId,
        }),
      });
    }

    throw new HttpError(404, "Not found.");
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      const status = err instanceof HttpError ? err.status : 400;
      if (res.headersSent) res.end();
      else sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    });
  });

  const close = async (): Promise<void> => {
    await queue.close();
    for (const client of clients) client.end();
    clients.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    db.close();
  };

  return { server, queue, close };
}
