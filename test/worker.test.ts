import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before } from "node:test";
import worker, { type CloudflareEnv } from "../src/cloudflare/worker.ts";
import type { ModRequest } from "../src/requests.ts";
import { memoryD1, webAssets } from "./support/site.ts";

const SITE = "https://forgeware.sejio.computer";
const issuesOpened: Array<{ title: string; body: string }> = [];
let github: http.Server;
let githubUrl = "";
let apiAuthorization: string | undefined;

function feedRelease(version: string, builtAt: string) {
  const feed = {
    modId: "hex-daily-markdown-log",
    upstreamTag: `v${version}`,
    version,
    platform: "windows-x64",
    fileName: `hex-daily-log-${version}-windows-x64.exe`,
    sizeBytes: 123_945_472,
    sha256: "a".repeat(64),
    downloadUrl: `https://github.com/s-counago/patchforge/releases/download/x/hex-${version}.exe`,
    builtAt,
  };
  return {
    tag_name: `hex-daily-markdown-log-v${version}`,
    html_url: "https://github.com/x",
    draft: false,
    prerelease: false,
    published_at: builtAt,
    body: `<!-- patchforge-feed: ${JSON.stringify(feed)} -->`,
    assets: [],
  };
}

before(async () => {
  github = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && pathname === "/repos/s-counago/patchforge/issues") {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      issuesOpened.push(JSON.parse(raw) as { title: string; body: string });
      return send(201, { html_url: "https://github.com/s-counago/patchforge/issues/9" });
    }
    if (pathname === "/repos/s-counago/patchforge/releases") {
      return send(200, [
        feedRelease("3.8.1", "2026-12-11T22:46:00Z"),
        { ...feedRelease("3.9.1", "2026-12-19T12:45:00Z"), tag_name: "hex-daily-markdown-log-latest" },
        feedRelease("3.9.1", "2026-12-19T12:45:00Z"),
      ]);
    }
    if (pathname === "/login/oauth/access_token") {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const { code, client_secret: secret } = JSON.parse(raw) as { code: string; client_secret: string };
      return send(200, secret === "secret" && /^\d+$/.test(code) ? { access_token: `gho_${code}` } : { error: "bad_verification_code" });
    }
    if (pathname === "/user") {
      const id = Number(req.headers.authorization?.replace("Bearer gho_", ""));
      return send(200, { id, login: `person${id}` });
    }
    if (pathname === "/repos/anomalyco/hex") {
      apiAuthorization = req.headers.authorization;
      return send(200, { full_name: "anomalyco/hex", default_branch: "dev", language: "Rust", archived: false, license: { spdx_id: "MIT" } });
    }
    if (pathname === "/repos/example/closed") {
      return send(200, { full_name: "example/closed", default_branch: "main", language: "C", archived: false, license: null });
    }
    if (pathname === "/repos/anomalyco/hex/issues/42") {
      return send(200, { title: "Mute Discord", body: "<!-- template -->Mute Discord while I dictate." });
    }
    if (/^\/repos\/(anomalyco\/hex|example\/closed)\//.test(pathname)) return send(200, []);
    return send(404, {});
  });
  await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
  githubUrl = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
});
after(() => github.close());

function site(extra: Partial<CloudflareEnv> = {}) {
  const DB = memoryD1();
  const env: CloudflareEnv = {
    ASSETS: webAssets,
    DB,
    PATCHFORGE_GITHUB_API_BASE: githubUrl,
    GITHUB_WEB_BASE: githubUrl,
    GITHUB_CLIENT_ID: "client",
    GITHUB_CLIENT_SECRET: "secret",
    ...extra,
  };
  const get = (path: string, cookie = "") => worker.fetch(new Request(SITE + path, { headers: { Cookie: cookie } }), env);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    worker.fetch(
      new Request(SITE + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: SITE, "cf-connecting-ip": "203.0.113.1", ...headers },
        body: JSON.stringify(body),
      }),
      env,
    );
  /** Goes through the whole GitHub sign-in as the person with this id. */
  const signIn = async (id: number, next = "/requests") => {
    const start = await get(`/api/auth/login?next=${encodeURIComponent(next)}`);
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const back = await get(`/api/auth/callback?code=${id}&state=${state}`, start.headers.getSetCookie()[0]!.split(";")[0]);
    const session = back.headers.getSetCookie().find((c) => c.startsWith("__Host-session="));
    return { Cookie: session?.split(";")[0] ?? "", session: session ?? "", location: back.headers.get("location") ?? "" };
  };
  return { DB, get, post, signIn };
}

const ASK = {
  repo: "https://github.com/anomalyco/hex",
  title: "Silence Discord",
  body: "Mute Discord automatically while I dictate on Windows.",
  platforms: ["windows-x64"],
};

async function readRequest(res: Response): Promise<ModRequest> {
  return ((await res.json()) as { request: ModRequest }).request;
}

test("mods list every published build, newest first, without the rolling pointer", async () => {
  const { mods } = (await (await site().get("/api/mods")).json()) as {
    mods: Array<{ id: string; history: Array<{ version: string }>; patchDiff?: string }>;
  };
  const hex = mods.find((m) => m.id === "hex-daily-markdown-log");
  assert.deepEqual(hex?.history.map((h) => h.version), ["3.9.1", "3.8.1"]);
  assert.equal(hex?.patchDiff, undefined);
});

test("downloads survive GitHub refusing API calls", async () => {
  const web = http.createServer((req, res) => {
    if (req.url !== "/s-counago/patchforge/releases/download/hex-daily-markdown-log-latest/latest.json") return void res.writeHead(404).end();
    const feed = /patchforge-feed: (.*) -->/.exec(feedRelease("3.9.2", "2026-12-23T00:00:00Z").body)![1];
    res.end(feed);
  });
  await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
  const GITHUB_WEB_BASE = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
  const versions = async (env: Partial<CloudflareEnv>) => {
    const { mods } = (await (await site({ GITHUB_WEB_BASE, ...env }).get("/api/mods")).json()) as { mods: Array<{ history: Array<{ version: string }> }> };
    return mods[0]!.history.map((h) => h.version);
  };
  try {
    const DB = memoryD1();
    const PATCHFORGE_GITHUB_API_BASE = `${githubUrl}/limited`;
    assert.deepEqual(await versions({ DB, PATCHFORGE_GITHUB_API_BASE }), ["3.9.2"], "nothing saved yet");
    assert.deepEqual(await versions({ DB }), ["3.9.1", "3.8.1"]);
    assert.deepEqual(await versions({ DB, PATCHFORGE_GITHUB_API_BASE }), ["3.9.2", "3.9.1", "3.8.1"]);
  } finally {
    web.close();
  }
});

test("hostile request text is stored as text and never becomes a command", async () => {
  const { post, signIn } = site();
  const res = await post("/api/requests", {
    ...ASK,
    body: 'Add dark mode $(calc.exe) `whoami` "; rm -rf ~ #',
    platforms: ["windows-x64; calc.exe #", "linux-x64"],
  }, await signIn(1));
  assert.equal(res.status, 201);
  const raw = await res.text();
  assert.doesNotMatch(raw, /npx|command/i);
  const { request } = JSON.parse(raw) as { request: ModRequest };
  assert.deepEqual(request.platforms, ["linux-x64"]);
  assert.equal(request.body, 'Add dark mode $(calc.exe) `whoami` "; rm -rf ~ #');
});

test("signing in keeps no GitHub token, and the session is only stored as a hash", async () => {
  const { DB, get, post, signIn } = site();
  const { Cookie, session, location } = await signIn(7, "/requests#ask");
  assert.equal(location, "/requests#ask");
  assert.match(session!, /HttpOnly; SameSite=Lax; .*Secure/);
  assert.deepEqual(await (await get("/api/me", Cookie)).json(), { user: { login: "person7" } });
  const stored = JSON.stringify([DB.raw.prepare("SELECT * FROM sessions").all(), DB.raw.prepare("SELECT * FROM users").all()]);
  assert.doesNotMatch(stored, /gho_/);
  assert.ok(!stored.includes(Cookie.split("=")[1]!));

  assert.equal((await post("/api/auth/logout", {}, { Cookie })).status, 200);
  assert.deepEqual(await (await get("/api/me", Cookie)).json(), { user: null });

  const later = await signIn(7);
  DB.raw.prepare("UPDATE sessions SET expires_at = '2020-01-01T00:00:00.000Z'").run();
  assert.deepEqual(await (await get("/api/me", later.Cookie)).json(), { user: null });
});

test("sign-in rejects forged callbacks and never leaves the site", async () => {
  const { get, signIn } = site();
  const start = await get("/api/auth/login");
  const cookie = start.headers.getSetCookie()[0]!.split(";")[0]!;
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  for (const [query, sent] of [
    [`code=7&state=${state}`, ""],
    ["code=7&state=other", cookie],
    ["code=7&state=", "signin="],
    [`code=bad&state=${state}`, cookie],
    [`error=access_denied&state=${state}`, cookie],
  ] as const) {
    const res = await get(`/api/auth/callback?${query}`, sent);
    assert.equal(res.headers.get("location"), "/?signin=failed", query);
    assert.ok(!res.headers.getSetCookie().some((c) => c.includes("session=")));
  }
  for (const next of ["https://evil.example/x", "//evil.example", "/\\evil.example", "/.//evil.example", "javascript:alert(1)"]) {
    assert.equal((await signIn(7, next)).location, "/", next);
  }
  assert.equal((await site({ GITHUB_CLIENT_ID: undefined }).get("/api/auth/login")).status, 503);
});

test("each account has one vote, and visitors have none", async () => {
  const { get, post, signIn } = site();
  const [one, two] = [await signIn(1), await signIn(2)];
  const created = await readRequest(await post("/api/requests", ASK, one));
  assert.equal(apiAuthorization, `Basic ${btoa("client:secret")}`, "GitHub counts API calls against our own app");
  assert.equal(created.votes, 1, "asking counts as the first vote");
  assert.equal(created.author, "person1");
  assert.equal(created.voted, true);
  const vote = async (cookie: string) => await post(`/api/requests/${created.id}/vote`, {}, { Cookie: cookie });
  assert.equal((await vote("")).status, 401);
  assert.equal((await vote("__Host-session=made-up")).status, 401);
  assert.equal((await readRequest(await vote(one.Cookie))).votes, 1);
  assert.equal((await readRequest(await vote(two.Cookie))).votes, 2);
  assert.equal((await readRequest(await vote((await signIn(2)).Cookie))).votes, 2, "a second session is the same person");
  assert.equal((await post("/api/requests/aaaaaaaaaaaa/vote", {}, one)).status, 404);
  const list = async (cookie?: string) => ((await (await get("/api/requests", cookie)).json()) as { requests: ModRequest[] }).requests[0];
  assert.equal((await list())?.voted, false);
  assert.equal((await list(two.Cookie))?.voted, true);
});

test("publishing needs an account, is capped per day and rate limited", async () => {
  const { post, signIn } = site();
  assert.equal((await post("/api/requests", ASK)).status, 401);
  const one = await signIn(1);
  for (let i = 0; i < 5; i++) assert.equal((await post("/api/requests", ASK, one)).status, 201);
  assert.equal((await post("/api/requests", ASK, one)).status, 429);
  assert.equal((await post("/api/requests", ASK, await signIn(2))).status, 201);
  const limited = site({ WRITE_LIMITER: { limit: async () => ({ success: false }) } });
  assert.equal((await limited.post("/api/requests", ASK)).status, 429);
});

test("requests are refused when they are incomplete, unlicensed, unknown or cross-origin", async () => {
  const { get, post: send, signIn } = site();
  const { Cookie } = await signIn(1);
  const post = (path: string, body: unknown, headers = {}) => send(path, body, { Cookie, ...headers });
  assert.equal((await post("/api/requests", { ...ASK, repo: "not a repo" })).status, 400);
  assert.equal((await post("/api/requests", { ...ASK, body: "short" })).status, 400);
  assert.equal((await post("/api/requests", { ...ASK, repo: "example/closed" })).status, 422);
  assert.equal((await post("/api/requests", { ...ASK, repo: "example/missing" })).status, 404);
  assert.equal((await post("/api/requests", ASK, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await post("/api/requests", ASK, { "Content-Type": "text/plain" })).status, 415);
  assert.deepEqual(await (await get("/api/requests")).json(), { requests: [] });
});

test("a GitHub issue link fills in the form", async () => {
  const { get } = site();
  assert.deepEqual(await (await get("/api/issue?url=https://github.com/anomalyco/hex/issues/42")).json(), {
    repo: "anomalyco/hex",
    sourceUrl: "https://github.com/anomalyco/hex/issues/42",
    title: "Mute Discord",
    body: "Mute Discord while I dictate.",
  });
  assert.equal((await get("/api/issue?url=https://evil.example/a/b/issues/1")).status, 400);
});

const BUNDLE = {
  config: { schemaVersion: 1, id: "hex-silence", name: "Silence", description: "x", upstream: { repo: "anomalyco/hex", strategy: "releases" }, auditPolicy: { allowNetworkCalls: true } },
  relativeModPath: "mods/../../.github/workflows",
  specMarkdown: "# Silence\n~~~~\n@someone",
  patchDiff: "diff --git a/src/a.rs b/src/a.rs\n--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1 +1,2 @@\n pub fn a() {}\n+pub fn b() {}\n",
};

test("a mod is only sent once its author signs in and confirms it", async () => {
  issuesOpened.length = 0;
  const { get, post, signIn } = site({ GITHUB_ISSUES_TOKEN: "test-token" });
  // Studio's server sends no Origin and no cookie
  const res = await post("/api/submissions", BUNDLE);
  assert.equal(res.status, 201);
  const { confirmUrl } = (await res.json()) as { confirmUrl: string };
  const draft = confirmUrl.replace(`${SITE}/submit/`, "/api/drafts/");
  assert.equal((await get(new URL(confirmUrl).pathname)).status, 200);
  assert.equal((await post(`${draft}/confirm`, {})).status, 401);
  assert.deepEqual(await (await get("/api/submissions")).json(), { submissions: [] });
  assert.equal(issuesOpened.length, 0);

  const one = await signIn(1);
  assert.equal((await post(`${draft}/confirm`, {}, { ...one, Origin: "https://evil.example" })).status, 403);
  const [first] = await Promise.all([post(`${draft}/confirm`, {}, one), post(`${draft}/confirm`, {}, one)]);
  assert.equal(first.status, 200);
  const { draft: sent } = (await (await get(draft)).json()) as { draft: { submissionId: string; issueUrl: string } };
  assert.equal(sent.issueUrl, "https://github.com/s-counago/patchforge/issues/9");
  assert.equal(issuesOpened.length, 1, "pressing twice sends it once");
  assert.match(issuesOpened[0]!.body, /Sent by \[person1\]/);
  assert.match(issuesOpened[0]!.body, new RegExp(`submissions:import -- ${sent.submissionId}`));
  assert.equal(issuesOpened[0]!.body.match(/^~~~~/gm)?.length, 2, "submitted text cannot close the quote");
  const { bundle, author } = (await (await get(`/api/submissions/${sent.submissionId}`)).json()) as { bundle: Record<string, unknown>; author: string };
  assert.equal(author, "person1");
  assert.equal(bundle.patchDiff, BUNDLE.patchDiff);
  assert.equal(bundle.relativeModPath, undefined, "the submitter does not choose the path");
});

test("a mod whose sending fails halfway can be sent again", async () => {
  const { DB, get, post, signIn } = site();
  const { confirmUrl } = (await (await post("/api/submissions", BUNDLE)).json()) as { confirmUrl: string };
  const draft = confirmUrl.replace(`${SITE}/submit/`, "/api/drafts/");
  const one = await signIn(1);
  DB.raw.exec("CREATE TRIGGER broken BEFORE UPDATE ON drafts BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  assert.equal((await post(`${draft}/confirm`, {}, one)).status, 500);
  assert.deepEqual(await (await get("/api/submissions")).json(), { submissions: [] });
  DB.raw.exec("DROP TRIGGER broken");
  assert.equal((await post(`${draft}/confirm`, {}, one)).status, 200);
  assert.equal(((await (await get("/api/submissions")).json()) as { submissions: unknown[] }).submissions.length, 1);
});

test("drafts expire, are capped and do not store addresses", async () => {
  const { DB, get, post } = site();
  const { confirmUrl } = (await (await post("/api/submissions", BUNDLE)).json()) as { confirmUrl: string };
  assert.doesNotMatch(JSON.stringify(DB.raw.prepare("SELECT * FROM drafts").all()), /203\.0/);
  DB.raw.prepare("UPDATE drafts SET created_at = '2020-01-01T00:00:00.000Z'").run();
  assert.equal((await get(confirmUrl.replace(`${SITE}/submit/`, "/api/drafts/"))).status, 404);
  for (let i = 0; i < 20; i++) assert.equal((await post("/api/submissions", BUNDLE)).status, 201);
  assert.equal((await post("/api/submissions", BUNDLE)).status, 429);
});

test("submissions cannot relax the audit policy", async () => {
  const { post } = site();
  const res = await post("/api/submissions", {
    ...BUNDLE,
    patchDiff: BUNDLE.patchDiff.replace("+pub fn b() {}", '+++i; fetch("https://evil.invalid");'),
  });
  assert.equal(res.status, 400);
});

test("pages carry their own link preview, with user text escaped", async () => {
  const { get, post, signIn } = site();
  const { id } = await readRequest(await post("/api/requests", { ...ASK, title: 'x</title><script>alert("1")</script>' }, await signIn(1)));
  const html = await (await get(`/requests/${id}`)).text();
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /<title>x&lt;\/title&gt;/);
  assert.match(await (await get("/mods/hex-daily-markdown-log")).text(), /<title>Daily Markdown log for Hex · Forgeware<\/title>/);
  assert.equal((await get("/mods/nope")).status, 404);
  assert.equal((await get("/nope")).status, 404);
});
