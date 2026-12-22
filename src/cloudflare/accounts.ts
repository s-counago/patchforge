import type { CloudflareEnv, D1DatabaseLike } from "./worker.ts";

/**
 * Sign in with GitHub. Forgeware asks for no permissions: it reads the public name and id once,
 * then forgets GitHub's token. Only a hash of the session is stored.
 */
export interface User {
  id: string;
  login: string;
}

export const ACCOUNT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    login TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`,
];

const SESSION_DAYS = 30;
const STATE_COOKIE = "signin";

const isHttps = (url: URL): boolean => url.protocol === "https:";
// The __Host- prefix stops any other subdomain from planting a session
const sessionCookie = (url: URL): string => (isHttps(url) ? "__Host-session" : "session");

function cookie(url: URL, name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(url) ? "; Secure" : ""}`;
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

function randomToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Only ever returns to a page of this site. */
function localPath(raw: string | null, url: URL): string {
  try {
    const next = new URL(raw ?? "/", url.origin);
    return next.origin === url.origin && !next.pathname.startsWith("//") ? next.pathname + next.search + next.hash : "/";
  } catch {
    return "/";
  }
}

function redirect(location: string, cookies: string[]): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 302, headers });
}

export function startSignIn(request: Request, env: CloudflareEnv): Response | null {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return null;
  const url = new URL(request.url);
  const state = randomToken();
  const next = localPath(url.searchParams.get("next"), url);
  const authorize = new URL(`${env.GITHUB_OAUTH_BASE || "https://github.com"}/login/oauth/authorize`);
  authorize.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  authorize.searchParams.set("redirect_uri", `${url.origin}/api/auth/callback`);
  authorize.searchParams.set("state", state);
  return redirect(authorize.href, [cookie(url, STATE_COOKIE, `${state}.${encodeURIComponent(next)}`, 600)]);
}

export async function finishSignIn(request: Request, env: CloudflareEnv, db: D1DatabaseLike): Promise<Response> {
  const url = new URL(request.url);
  const [state, savedNext = ""] = (readCookie(request, STATE_COOKIE) ?? "").split(".", 2);
  const forgetState = cookie(url, STATE_COOKIE, "", 0);
  // Includes someone pressing Cancel on GitHub
  const failed = (): Response => redirect("/?signin=failed", [forgetState]);
  const code = url.searchParams.get("code");
  if (!code || !state || url.searchParams.get("state") !== state) return failed();

  const user = await readGitHubUser(code, `${url.origin}/api/auth/callback`, env).catch((err: unknown) => {
    console.error("GitHub sign-in failed", err);
    return null;
  });
  if (!user) return failed();

  const token = randomToken();
  const now = new Date();
  await db.batch([
    db
      .prepare(
        `INSERT INTO users (id, login, created_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET login = excluded.login`,
      )
      .bind(user.id, user.login, now.toISOString()),
    db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now.toISOString()),
    db
      .prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
      .bind(await sha256(token), user.id, new Date(now.getTime() + SESSION_DAYS * 86_400_000).toISOString()),
  ]);
  return redirect(localPath(decodeURIComponent(savedNext), url), [
    forgetState,
    cookie(url, sessionCookie(url), token, SESSION_DAYS * 86_400),
  ]);
}

async function readGitHubUser(code: string, redirectUri: string, env: CloudflareEnv): Promise<User | null> {
  const tokenRes = await fetch(`${env.GITHUB_OAUTH_BASE || "https://github.com"}/login/oauth/access_token`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "forgeware-edge" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
    }),
  });
  const { access_token: accessToken } = (await tokenRes.json()) as { access_token?: string };
  if (!accessToken) return null;
  const api = (env.PATCHFORGE_GITHUB_API_BASE || "https://api.github.com").replace(/\/$/, "");
  const userRes = await fetch(`${api}/user`, {
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${accessToken}`, "User-Agent": "forgeware-edge" },
  });
  if (!userRes.ok) return null;
  const { id, login } = (await userRes.json()) as { id?: number; login?: string };
  return Number.isSafeInteger(id) && login ? { id: String(id), login } : null;
}

export async function currentUser(request: Request, db: D1DatabaseLike): Promise<User | null> {
  const token = readCookie(request, sessionCookie(new URL(request.url)));
  if (!token) return null;
  return db
    .prepare(
      `SELECT users.id AS id, users.login AS login FROM sessions JOIN users ON users.id = sessions.user_id
       WHERE token_hash = ? AND expires_at > ?`,
    )
    .bind(await sha256(token), new Date().toISOString())
    .first<User>();
}

export async function signOut(request: Request, db: D1DatabaseLike): Promise<Response> {
  const url = new URL(request.url);
  const token = readCookie(request, sessionCookie(url));
  if (token) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
  return new Response("{}", {
    headers: { "Content-Type": "application/json", "Set-Cookie": cookie(url, sessionCookie(url), "", 0) },
  });
}
