import { auditDiff } from "../auditor.ts";
import {
  fetchLatestFeed,
  fetchModHistory,
  inspectRepository,
  type CompatibilityReport,
  type GitHubRequestOptions,
  type ModReleaseDownload,
} from "../github.ts";
import {
  BODY_MAX,
  cleanText,
  parseIssueUrl,
  parseRepo,
  parseRequestInput,
  TITLE_MAX,
  type ModRequest,
  type RequestPlatform,
} from "../requests.ts";
import type { AuditPolicy } from "../schema.ts";
import { ACCOUNT_SCHEMA, currentUser, finishSignIn, signOut, startSignIn, type User } from "./accounts.ts";
import { CATALOG_BUNDLE } from "./catalog.generated.ts";

/** Outside submissions never choose their own policy. */
const STRICT_SUBMISSION_POLICY: AuditPolicy = {
  allowNetworkCalls: false,
  allowProcessSpawn: false,
  allowUnsafeCode: false,
  allowDependencyChanges: false,
  allowBuildScriptChanges: false,
};

const MAX_REQUESTS_PER_DAY = 5;
const MAX_SUBMISSIONS_PER_DAY = 10;
const MAX_DRAFTS_PER_DAY = 20;
const DRAFT_DAYS = 7;

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<unknown>;
}

interface RateLimiter {
  limit(input: { key: string }): Promise<{ success: boolean }>;
}

export interface CloudflareEnv {
  ASSETS?: { fetch(request: Request): Promise<Response> };
  DB?: D1DatabaseLike;
  WRITE_LIMITER?: RateLimiter;
  READ_LIMITER?: RateLimiter;
  PATCHFORGE_FORGE_REPO?: string;
  PATCHFORGE_GITHUB_API_BASE?: string;
  /** Optional, read-only: raises GitHub's request limit. */
  GITHUB_TOKEN?: string;
  /** Only tests change it. */
  GITHUB_WEB_BASE?: string;
  /** Optional secret with Issues write access on the forge repo: opens an issue per submission. */
  GITHUB_ISSUES_TOKEN?: string;
  /** OAuth app used only to sign people in. */
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** "1" once the npm package is live, so the site never points at a missing package. */
  FORGEWARE_NPM_PUBLISHED?: string;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface EdgeCache {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const SCHEMA = [
  ...ACCOUNT_SCHEMA,
  `CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    platforms TEXT NOT NULL,
    source_url TEXT,
    grade TEXT NOT NULL,
    base_version TEXT,
    author TEXT NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS request_votes (
    request_id TEXT NOT NULL,
    voter TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (request_id, voter)
  )`,
  `CREATE TABLE IF NOT EXISTS submissions (
    id TEXT PRIMARY KEY,
    mod_id TEXT NOT NULL,
    name TEXT NOT NULL,
    upstream_repo TEXT NOT NULL,
    bundle_json TEXT NOT NULL,
    issue_url TEXT,
    author TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS drafts (
    id TEXT PRIMARY KEY,
    mod_id TEXT NOT NULL,
    name TEXT NOT NULL,
    upstream_repo TEXT NOT NULL,
    bundle_json TEXT NOT NULL,
    submission_id TEXT,
    author TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
];

const readyDatabases = new WeakMap<D1DatabaseLike, Promise<string>>();

/** Creates the tables once per isolate and returns the salt used to anonymise visitors. */
function prepareDatabase(db: D1DatabaseLike): Promise<string> {
  let ready = readyDatabases.get(db);
  if (!ready) {
    ready = (async () => {
      await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
      await db
        .prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('visitor_salt', ?)")
        .bind(crypto.randomUUID() + crypto.randomUUID())
        .run();
      const row = await db
        .prepare("SELECT value FROM settings WHERE key = 'visitor_salt'")
        .first<{ value: string }>();
      if (!row) throw new Error("Could not prepare the database.");
      return row.value;
    })();
    ready.catch(() => readyDatabases.delete(db));
    readyDatabases.set(db, ready);
  }
  return ready;
}

function visitorAddress(request: Request): string {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  // One home gets a whole IPv6 /64, so count that as a single visitor
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? left
      : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups.slice(0, 4).join(":");
}

/** A salted hash, so the database never holds an IP address. */
async function visitorId(request: Request, salt: string): Promise<string> {
  const data = new TextEncoder().encode(`${salt}|${visitorAddress(request)}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** Identifies our app on public API calls, so GitHub gives the site its own limit. */
function githubAuthorization(env: CloudflareEnv): string | undefined {
  if (env.GITHUB_TOKEN) return `Bearer ${env.GITHUB_TOKEN}`;
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return undefined;
  return `Basic ${btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`)}`;
}

function requireDb(env: CloudflareEnv): D1DatabaseLike {
  if (!env.DB) throw new HttpError(503, "The request board is unavailable right now.");
  return env.DB;
}

async function requireUser(request: Request, db: D1DatabaseLike): Promise<User> {
  const user = await currentUser(request, db);
  if (!user) throw new HttpError(401, "Sign in with GitHub first.");
  return user;
}

const daysAgo = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();

async function enforceLimit(limiter: RateLimiter | undefined, request: Request): Promise<void> {
  if (!limiter) return;
  const { success } = await limiter.limit({ key: visitorAddress(request) });
  if (!success) throw new HttpError(429, "Too many requests. Wait a minute and try again.");
}

function assertSafePost(request: Request): void {
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json.");
  }
  // Browsers always send Origin on a POST; the CLI and Studio's server do not
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) {
    throw new HttpError(403, "Cross-origin request blocked.");
  }
}

async function readJson(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) {
    throw new HttpError(413, "That is too large to send.");
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > maxBytes) throw new HttpError(413, "That is too large to send.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(buffer) || "{}");
  } catch {
    throw new HttpError(400, "The request is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "The request must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

async function cached<T>(
  key: string,
  ttl: (value: T) => number,
  load: () => Promise<T>,
  ctx?: WorkerExecutionContext,
): Promise<T> {
  const cache = (globalThis as { caches?: { default?: EdgeCache } }).caches?.default;
  const cacheKey = new Request(`https://cache.forgeware.internal/v3/${key}`);
  const hit = await cache?.match(cacheKey);
  if (hit) return (await hit.json()) as T;
  const value = await load();
  if (cache) {
    const put = cache.put(
      cacheKey,
      new Response(JSON.stringify(value), {
        headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${ttl(value)}` },
      }),
    );
    if (ctx) ctx.waitUntil(put);
    else await put;
  }
  return value;
}

interface RequestRow {
  id: string;
  repo: string;
  title: string;
  body: string;
  platforms: string;
  source_url: string | null;
  grade: "green" | "yellow";
  base_version: string | null;
  votes: number;
  voted: number;
  author_login: string | null;
  created_at: string;
}

interface DraftRow {
  id: string;
  mod_id: string;
  name: string;
  upstream_repo: string;
  bundle_json: string;
  submission_id: string | null;
  issue_url: string | null;
}

interface DraftBundle {
  specMarkdown: string;
  patchDiff: string;
}

/** The first bound value is the id of the person looking, or an empty string. */
const SELECT_REQUEST = `SELECT id, repo, title, body, platforms, source_url, grade, base_version, created_at,
  (SELECT COUNT(*) FROM request_votes v WHERE v.request_id = requests.id) AS votes,
  EXISTS (SELECT 1 FROM request_votes v WHERE v.request_id = requests.id AND v.voter = ?) AS voted,
  (SELECT login FROM users WHERE users.id = requests.author) AS author_login
  FROM requests WHERE hidden = 0`;

function toRequest(row: RequestRow): ModRequest {
  return {
    id: row.id,
    repo: row.repo,
    title: row.title,
    body: row.body,
    platforms: row.platforms.split(",") as RequestPlatform[],
    sourceUrl: row.source_url,
    grade: row.grade,
    baseVersion: row.base_version,
    votes: row.votes,
    voted: Boolean(row.voted),
    author: row.author_login,
    createdAt: row.created_at,
  };
}

async function findRequest(env: CloudflareEnv, id: string, viewerId = ""): Promise<ModRequest | null> {
  const db = requireDb(env);
  await prepareDatabase(db);
  const row = await db.prepare(`${SELECT_REQUEST} AND id = ?`).bind(viewerId, id).first<RequestRow>();
  return row ? toRequest(row) : null;
}

/**
 * Every build of a mod. GitHub limits anonymous API calls, so when it refuses, the site falls
 * back to the last list it saw plus the newest build instead of losing its download button.
 */
async function readHistory(
  env: CloudflareEnv,
  modId: string,
  forgeRepo: string,
  ghOpts: GitHubRequestOptions,
): Promise<{ builds: ModReleaseDownload[]; fresh: boolean }> {
  const db = env.DB;
  const key = `history/${modId}`;
  try {
    const builds = await fetchModHistory(modId, forgeRepo, ghOpts);
    if (db && builds.length > 0) {
      await prepareDatabase(db);
      await db
        .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(key, JSON.stringify(builds))
        .run();
    }
    return { builds, fresh: true };
  } catch (err) {
    console.error("GitHub refused the release list", err);
  }
  const saved = async (): Promise<ModReleaseDownload[]> => {
    if (!db) return [];
    await prepareDatabase(db);
    const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
    return row ? (JSON.parse(row.value) as ModReleaseDownload[]) : [];
  };
  const [older, latest] = await Promise.all([
    saved().catch(() => []),
    fetchLatestFeed(modId, forgeRepo, env.GITHUB_WEB_BASE).catch(() => null),
  ]);
  const isNew = latest !== null && !older.some((build) => build.version === latest.version);
  return { builds: isNew ? [latest, ...older] : older, fresh: false };
}

async function assertUnderDailyCap(
  db: D1DatabaseLike,
  table: "requests" | "submissions" | "drafts",
  author: string,
  max: number,
): Promise<void> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE author = ? AND created_at > ?`)
    .bind(author, daysAgo(1))
    .first<{ n: number }>();
  if ((row?.n ?? 0) >= max) throw new HttpError(429, "You have reached today's limit. Try again tomorrow.");
}

function newId(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 12);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Serves the app shell with the title and link preview of the page being opened. */
async function servePage(
  env: CloudflareEnv,
  url: URL,
  status: number,
  meta: { title: string; description: string },
): Promise<Response> {
  if (!env.ASSETS) return json(404, { error: "Not found." });
  const shell = await env.ASSETS.fetch(new Request(new URL("/", url)));
  const title = escapeHtml(meta.title);
  const description = escapeHtml(meta.description.replace(/\s+/g, " ").slice(0, 200));
  const tags = [
    `<title>${title}</title>`,
    `<meta name="description" content="${description}" />`,
    `<meta property="og:title" content="${title}" />`,
    `<meta property="og:description" content="${description}" />`,
    `<meta property="og:url" content="${escapeHtml(url.origin + url.pathname)}" />`,
  ].join("\n    ");
  const html = (await shell.text()).replace(/<!--meta-->[\s\S]*?<!--\/meta-->/, () => tags);
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
      "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    },
  });
}

/** Keeps submitted text from pinging people or breaking out of the code block. */
function quoteForIssue(text: string): string {
  return `~~~~text\n${text.replaceAll("~~~~", "~~~").slice(0, 6000)}\n~~~~`;
}

async function openSubmissionIssue(
  env: CloudflareEnv,
  forgeRepo: string,
  input: { id: string; name: string; modId: string; upstreamRepo: string; author: string; spec: string; summary: string },
): Promise<string | null> {
  if (!env.GITHUB_ISSUES_TOKEN) return null;
  try {
    const base = (env.PATCHFORGE_GITHUB_API_BASE || "https://api.github.com").replace(/\/$/, "");
    const res = await fetch(`${base}/repos/${forgeRepo}/issues`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${env.GITHUB_ISSUES_TOKEN}`,
        "Content-Type": "application/json",
        "User-Agent": "forgeware-edge",
      },
      body: JSON.stringify({
        title: `Mod submission: ${input.modId} (${input.upstreamRepo})`,
        body: [
          `Sent by [${input.author}](https://github.com/${input.author}).`,
          "",
          `Submission \`${input.id}\` passed the automatic audit: ${input.summary}`,
          "",
          "Import it into a local branch to review it:",
          "```bash",
          `npm run submissions:import -- ${input.id}`,
          "```",
          "",
          "Written by the submitter:",
          quoteForIssue(`${input.name}\n\n${input.spec}`),
        ].join("\n"),
      }),
    });
    if (!res.ok) {
      console.error(`Could not open submission issue: GitHub ${res.status}`);
      return null;
    }
    return ((await res.json()) as { html_url?: string }).html_url ?? null;
  } catch (err) {
    console.error("Could not open submission issue", err);
    return null;
  }
}

async function handle(request: Request, env: CloudflareEnv, ctx?: WorkerExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();
  const forgeRepo = (env.PATCHFORGE_FORGE_REPO || "s-counago/patchforge").trim();
  const ghOpts: GitHubRequestOptions = {
    apiBase: env.PATCHFORGE_GITHUB_API_BASE,
    githubToken: env.GITHUB_TOKEN,
    authorization: githubAuthorization(env),
    forgeRepo,
  };

  const loadHistory = async (modId: string): Promise<ModReleaseDownload[]> => {
    const { builds } = await cached(
      `builds/${encodeURIComponent(forgeRepo)}/${modId}`,
      ({ fresh }) => (fresh ? 900 : 120),
      () => readHistory(env, modId, forgeRepo, ghOpts),
      ctx,
    );
    return builds;
  };
  const inspect = (repo: string): Promise<CompatibilityReport> =>
    cached(
      `inspect/${encodeURIComponent(repo.toLowerCase())}`,
      () => 600,
      async () => {
        try {
          return await inspectRepository(repo, ghOpts);
        } catch (err) {
          const message = err instanceof Error ? err.message : "";
          if (message.includes("GitHub API 404")) {
            throw new HttpError(404, `${repo} does not exist on GitHub, or it is private.`);
          }
          throw new HttpError(502, "GitHub is not answering right now. Try again in a few minutes.");
        }
      },
      ctx,
    );

  if (method === "GET" && pathname === "/api/health") {
    return json(200, { ok: true, service: "forgeware-edge", d1Bound: Boolean(env.DB), totalMods: CATALOG_BUNDLE.length });
  }

  if (method === "GET" && pathname === "/api/auth/login") {
    const response = startSignIn(request, env);
    if (!response) throw new HttpError(503, "Signing in is not available right now.");
    return response;
  }
  if (method === "GET" && pathname === "/api/auth/callback") {
    await enforceLimit(env.READ_LIMITER, request);
    const db = requireDb(env);
    await prepareDatabase(db);
    return finishSignIn(request, env, db);
  }
  if (method === "POST" && pathname === "/api/auth/logout") {
    assertSafePost(request);
    const db = requireDb(env);
    await prepareDatabase(db);
    return signOut(request, db);
  }
  if (method === "GET" && pathname === "/api/me") {
    const db = requireDb(env);
    await prepareDatabase(db);
    const user = await currentUser(request, db);
    return json(200, { user: user && { login: user.login } });
  }

  if (method === "GET" && pathname === "/api/mods") {
    const mods = await Promise.all(
      CATALOG_BUNDLE.map(async ({ specMarkdown: _spec, patchDiff: _patch, ...mod }) => ({
        ...mod,
        history: await loadHistory(mod.id),
      })),
    );
    return json(200, { mods });
  }

  const modMatch = /^\/api\/mods\/([a-z0-9-]+)$/.exec(pathname);
  if (method === "GET" && modMatch) {
    const mod = CATALOG_BUNDLE.find((m) => m.id === modMatch[1]);
    if (!mod) throw new HttpError(404, "That mod does not exist.");
    return json(200, { mod: { ...mod, history: await loadHistory(mod.id) } });
  }

  if (method === "GET" && pathname === "/api/studio") {
    const windowsUrl = await cached<{ url: string | null }>(
      `studio/${encodeURIComponent(forgeRepo)}`,
      ({ url: found }) => (found ? 300 : 60),
      async () => {
        const file = `https://github.com/${forgeRepo}/releases/download/studio-latest/forgeware-studio-windows-x64.exe`;
        const res = await fetch(file, { method: "HEAD", redirect: "manual" }).catch(() => null);
        return { url: res && res.status >= 200 && res.status < 400 ? file : null };
      },
      ctx,
    );
    return json(200, { windowsUrl: windowsUrl.url, npm: env.FORGEWARE_NPM_PUBLISHED === "1" });
  }

  if (method === "GET" && pathname === "/api/inspect") {
    await enforceLimit(env.READ_LIMITER, request);
    const repo = parseRepo(url.searchParams.get("repo"));
    if (!repo) throw new HttpError(400, "Enter a GitHub repository, like owner/name.");
    return json(200, { report: await inspect(repo) });
  }

  // Prefills a request from a GitHub issue
  if (method === "GET" && pathname === "/api/issue") {
    await enforceLimit(env.READ_LIMITER, request);
    const authorization = githubAuthorization(env);
    const issue = parseIssueUrl(url.searchParams.get("url"));
    if (!issue) throw new HttpError(400, "Paste the link of a GitHub issue.");
    const base = (env.PATCHFORGE_GITHUB_API_BASE || "https://api.github.com").replace(/\/$/, "");
    const res = await fetch(`${base}/repos/${issue.repo}/issues/${issue.number}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "forgeware-edge",
        ...(authorization ? { Authorization: authorization } : {}),
      },
    });
    if (res.status === 404) throw new HttpError(404, "That issue does not exist, or it is private.");
    if (!res.ok) throw new HttpError(502, "GitHub is not answering right now. Try again in a few minutes.");
    const data = (await res.json()) as { title?: string; body?: string | null };
    return json(200, {
      repo: issue.repo,
      sourceUrl: issue.url,
      title: cleanText(data.title, TITLE_MAX),
      body: cleanText((data.body ?? "").replace(/<!--[\s\S]*?-->/g, ""), BODY_MAX),
    });
  }

  if (method === "GET" && pathname === "/api/requests") {
    const db = requireDb(env);
    await prepareDatabase(db);
    const rows = await db
      .prepare(`${SELECT_REQUEST} ORDER BY votes DESC, created_at DESC LIMIT 100`)
      .bind((await currentUser(request, db))?.id ?? "")
      .all<RequestRow>();
    return json(200, { requests: (rows.results ?? []).map(toRequest) });
  }

  if (method === "POST" && pathname === "/api/requests") {
    assertSafePost(request);
    await enforceLimit(env.WRITE_LIMITER, request);
    const db = requireDb(env);
    await prepareDatabase(db);
    const author = (await requireUser(request, db)).id;
    const raw = await readJson(request, 32 * 1024);
    let input;
    try {
      input = parseRequestInput(raw);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : "Check the form and try again.");
    }
    await assertUnderDailyCap(db, "requests", author, MAX_REQUESTS_PER_DAY);
    const report = await inspect(input.repo);
    if (report.grade === "red") {
      return json(422, {
        error: report.license
          ? `${report.repo} depends on private services, so a modded build would not work.`
          : `${report.repo} has no open-source licence, so its code cannot be modified and shared.`,
        report,
      });
    }
    const id = newId();
    const now = new Date().toISOString();
    await db.batch([
      db
        .prepare(
          `INSERT INTO requests (id, repo, title, body, platforms, source_url, grade, base_version, author, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          report.repo,
          input.title,
          input.body,
          input.platforms.join(","),
          input.sourceUrl,
          report.grade,
          report.latestDetectedVersion,
          author,
          now,
        ),
      db
        .prepare("INSERT INTO request_votes (request_id, voter, created_at) VALUES (?, ?, ?)")
        .bind(id, author, now),
    ]);
    return json(201, { request: await findRequest(env, id, author) });
  }

  const requestMatch = /^\/api\/requests\/([a-z0-9]{12})(\/vote)?$/.exec(pathname);
  if (requestMatch?.[1]) {
    const id = requestMatch[1];
    if (method === "POST" && requestMatch[2]) {
      assertSafePost(request);
      await enforceLimit(env.WRITE_LIMITER, request);
      const db = requireDb(env);
      await prepareDatabase(db);
      const voter = (await requireUser(request, db)).id;
      if (!(await findRequest(env, id))) throw new HttpError(404, "That request does not exist.");
      await db
        .prepare("INSERT OR IGNORE INTO request_votes (request_id, voter, created_at) VALUES (?, ?, ?)")
        .bind(id, voter, new Date().toISOString())
        .run();
      return json(200, { request: await findRequest(env, id, voter) });
    }
    if (method === "GET" && !requestMatch[2]) {
      const db = requireDb(env);
      await prepareDatabase(db);
      const found = await findRequest(env, id, (await currentUser(request, db))?.id);
      if (!found) throw new HttpError(404, "That request does not exist.");
      return json(200, { request: found });
    }
  }

  // Studio and the CLI leave a draft here. It is only sent once its author signs in and confirms it.
  if (method === "POST" && pathname === "/api/submissions") {
    assertSafePost(request);
    await enforceLimit(env.WRITE_LIMITER, request);
    const db = requireDb(env);
    const body = await readJson(request, 512 * 1024);
    const cfg = (body.config ?? {}) as Record<string, unknown>;
    const upstream = (cfg.upstream ?? {}) as Record<string, unknown>;
    const modId = typeof cfg.id === "string" && /^[a-z0-9][a-z0-9-]{1,63}$/.test(cfg.id) ? cfg.id : null;
    const name = cleanText(cfg.name, TITLE_MAX).replace(/\s+/g, " ");
    const upstreamRepo = parseRepo(upstream.repo);
    const patchDiff = typeof body.patchDiff === "string" ? body.patchDiff : "";
    const specMarkdown = cleanText(body.specMarkdown, 20_000);
    if (!modId || !name || !upstreamRepo || !specMarkdown) {
      throw new HttpError(400, "The mod is incomplete: it needs an id, a name, a repository and a spec.");
    }
    const audit = auditDiff(patchDiff, STRICT_SUBMISSION_POLICY);
    if (!audit.passed) {
      return json(400, { ok: false, error: `The security audit blocked this mod: ${audit.humanSummary}`, audit });
    }
    const sender = await visitorId(request, await prepareDatabase(db));
    await db.prepare("DELETE FROM drafts WHERE created_at < ?").bind(daysAgo(DRAFT_DAYS)).run();
    await assertUnderDailyCap(db, "drafts", sender, MAX_DRAFTS_PER_DAY);
    const draftId = crypto.randomUUID().replaceAll("-", "");
    await db
      .prepare(
        `INSERT INTO drafts (id, mod_id, name, upstream_repo, bundle_json, author, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        draftId,
        modId,
        name,
        upstreamRepo,
        JSON.stringify({ config: cfg, specMarkdown, patchDiff, state: body.state ?? null }),
        sender,
        new Date().toISOString(),
      )
      .run();
    const confirmUrl = `${url.origin}/submit/${draftId}`;
    return json(201, {
      ok: true,
      confirmUrl,
      audit,
      message: `One step left: open ${confirmUrl} and sign in with GitHub to send ${name}.`,
    });
  }

  const draftMatch = /^\/api\/drafts\/([a-f0-9]{32})(\/confirm)?$/.exec(pathname);
  if (draftMatch?.[1] && method === (draftMatch[2] ? "POST" : "GET")) {
    const db = requireDb(env);
    await prepareDatabase(db);
    const findDraft = () =>
      db
        .prepare(
          `SELECT d.id, d.mod_id, d.name, d.upstream_repo, d.bundle_json, d.submission_id, s.issue_url
           FROM drafts d LEFT JOIN submissions s ON s.id = d.submission_id WHERE d.id = ? AND d.created_at > ?`,
        )
        .bind(draftMatch[1], daysAgo(DRAFT_DAYS))
        .first<DraftRow>();
    let draft = await findDraft();
    if (!draft) throw new HttpError(404, "This mod is no longer waiting. Send it again from Studio.");
    if (draftMatch[2] && !draft.submission_id) {
      assertSafePost(request);
      await enforceLimit(env.WRITE_LIMITER, request);
      const user = await requireUser(request, db);
      await assertUnderDailyCap(db, "submissions", user.id, MAX_SUBMISSIONS_PER_DAY);
      const submissionId = newId();
      // One transaction: pressing twice sends it once, and a failure leaves the draft ready to retry
      await db.batch([
        db
          .prepare(
            `INSERT INTO submissions (id, mod_id, name, upstream_repo, bundle_json, author, created_at)
             SELECT ?, mod_id, name, upstream_repo, bundle_json, ?, ? FROM drafts WHERE id = ? AND submission_id IS NULL`,
          )
          .bind(submissionId, user.id, new Date().toISOString(), draft.id),
        db.prepare("UPDATE drafts SET submission_id = ? WHERE id = ? AND submission_id IS NULL").bind(submissionId, draft.id),
      ]);
      draft = (await findDraft()) ?? draft;
      if (draft.submission_id === submissionId) {
        const bundle = JSON.parse(draft.bundle_json) as DraftBundle;
        const issueUrl = await openSubmissionIssue(env, forgeRepo, {
          id: submissionId,
          name: draft.name,
          modId: draft.mod_id,
          upstreamRepo: draft.upstream_repo,
          author: user.login,
          spec: bundle.specMarkdown,
          summary: auditDiff(bundle.patchDiff, STRICT_SUBMISSION_POLICY).humanSummary,
        });
        if (issueUrl) {
          await db.prepare("UPDATE submissions SET issue_url = ? WHERE id = ?").bind(issueUrl, submissionId).run();
        }
      }
      draft = (await findDraft()) ?? draft;
    }
    const { patchDiff, specMarkdown } = JSON.parse(draft.bundle_json) as DraftBundle;
    return json(200, {
      draft: {
        name: draft.name,
        repo: draft.upstream_repo,
        patchDiff,
        specMarkdown,
        submissionId: draft.submission_id,
        issueUrl: draft.issue_url,
      },
    });
  }

  if (method === "GET" && pathname === "/api/submissions") {
    const db = requireDb(env);
    await prepareDatabase(db);
    const rows = await db
      .prepare(
        `SELECT id, mod_id AS modId, name, upstream_repo AS upstreamRepo, issue_url AS issueUrl, created_at AS createdAt,
           (SELECT login FROM users WHERE users.id = submissions.author) AS author
         FROM submissions ORDER BY created_at DESC LIMIT 50`,
      )
      .all();
    return json(200, { submissions: rows.results ?? [] });
  }

  const submissionMatch = /^\/api\/submissions\/([a-z0-9]{12})$/.exec(pathname);
  if (method === "GET" && submissionMatch) {
    const db = requireDb(env);
    await prepareDatabase(db);
    const row = await db
      .prepare(
        "SELECT bundle_json, (SELECT login FROM users WHERE users.id = submissions.author) AS author FROM submissions WHERE id = ?",
      )
      .bind(submissionMatch[1])
      .first<{ bundle_json: string; author: string | null }>();
    if (!row) throw new HttpError(404, "That submission does not exist.");
    return json(200, { bundle: JSON.parse(row.bundle_json) as unknown, author: row.author });
  }

  if (pathname.startsWith("/api/")) throw new HttpError(404, "Not found.");

  if (method === "GET" || method === "HEAD") {
    const modPage = /^\/mods\/([a-z0-9-]+)$/.exec(pathname);
    if (modPage) {
      const mod = CATALOG_BUNDLE.find((m) => m.id === modPage[1]);
      return mod
        ? servePage(env, url, 200, { title: `${mod.config.name} · Forgeware`, description: mod.config.description })
        : servePage(env, url, 404, { title: "Mod not found · Forgeware", description: "This mod does not exist." });
    }
    const requestPage = /^\/requests\/([a-z0-9]{12})$/.exec(pathname);
    if (requestPage?.[1]) {
      const found = await findRequest(env, requestPage[1]).catch(() => null);
      return found
        ? servePage(env, url, 200, { title: `${found.title} for ${found.repo} · Forgeware`, description: found.body })
        : servePage(env, url, 404, { title: "Request not found · Forgeware", description: "This request does not exist." });
    }
    if (pathname === "/requests") {
      return servePage(env, url, 200, {
        title: "Requested mods · Forgeware",
        description: "Vote for the features open-source apps are missing, or ask for one.",
      });
    }
    if (/^\/submit\/[a-f0-9]{32}$/.test(pathname)) {
      return servePage(env, url, 200, { title: "Send a mod · Forgeware", description: "Check your mod and send it for review." });
    }
    if (pathname === "/studio") {
      return servePage(env, url, 200, {
        title: "Forgeware Studio",
        description: "Build a mod on your computer with the Claude, ChatGPT or Google AI plan you already have.",
      });
    }
    const asset = await env.ASSETS?.fetch(request);
    if (asset && asset.status !== 404) return asset;
    return servePage(env, url, 404, { title: "Page not found · Forgeware", description: "This page does not exist." });
  }
  throw new HttpError(405, "Method not allowed.");
}

export default {
  async fetch(request: Request, env: CloudflareEnv = {}, ctx?: WorkerExecutionContext): Promise<Response> {
    try {
      return await handle(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.message });
      console.error(err);
      return json(500, { error: "Something went wrong on our side. Try again." });
    }
  },
};
