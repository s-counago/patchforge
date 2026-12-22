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
    if (pathname === "/repos/anomalyco/hex") {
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
  const env: CloudflareEnv = { ASSETS: webAssets, DB, PATCHFORGE_GITHUB_API_BASE: githubUrl, ...extra };
  const get = (path: string) => worker.fetch(new Request(SITE + path), env);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    worker.fetch(
      new Request(SITE + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: SITE, "cf-connecting-ip": "203.0.113.1", ...headers },
        body: JSON.stringify(body),
      }),
      env,
    );
  return { DB, get, post };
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
  const { post } = site();
  const res = await post("/api/requests", {
    ...ASK,
    body: 'Add dark mode $(calc.exe) `whoami` "; rm -rf ~ #',
    platforms: ["windows-x64; calc.exe #", "linux-x64"],
  });
  assert.equal(res.status, 201);
  const raw = await res.text();
  assert.doesNotMatch(raw, /npx|command/i);
  const { request } = JSON.parse(raw) as { request: ModRequest };
  assert.deepEqual(request.platforms, ["linux-x64"]);
  assert.equal(request.body, 'Add dark mode $(calc.exe) `whoami` "; rm -rf ~ #');
});

test("each visitor has one vote, and addresses are not stored", async () => {
  const { DB, get, post } = site();
  const { id, votes } = await readRequest(await post("/api/requests", ASK));
  assert.equal(votes, 1, "asking counts as the first vote");
  const vote = async (ip: string) => (await readRequest(await post(`/api/requests/${id}/vote`, {}, { "cf-connecting-ip": ip }))).votes;
  assert.equal(await vote("203.0.113.1"), 1);
  assert.equal(await vote("203.0.113.2"), 2);
  assert.equal(await vote("203.0.113.2"), 2);
  assert.equal(await vote("2001:db8:1:2::5"), 3);
  assert.equal(await vote("2001:db8:1:2:ffff::9"), 3, "one IPv6 network is one visitor");
  assert.doesNotMatch(JSON.stringify(DB.raw.prepare("SELECT * FROM request_votes").all()), /203\.0|2001:db8/);
  assert.equal((await post("/api/requests/aaaaaaaaaaaa/vote", {})).status, 404);
  const { requests } = (await (await get("/api/requests")).json()) as { requests: ModRequest[] };
  assert.equal(requests[0]?.votes, 3);
});

test("publishing is capped per day and rate limited", async () => {
  const { post } = site();
  for (let i = 0; i < 5; i++) assert.equal((await post("/api/requests", ASK)).status, 201);
  assert.equal((await post("/api/requests", ASK)).status, 429);
  assert.equal((await post("/api/requests", ASK, { "cf-connecting-ip": "198.51.100.7" })).status, 201);
  const limited = site({ WRITE_LIMITER: { limit: async () => ({ success: false }) } });
  assert.equal((await limited.post("/api/requests", ASK)).status, 429);
});

test("requests are refused when they are incomplete, unlicensed, unknown or cross-origin", async () => {
  const { get, post } = site();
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

test("submissions open an issue for review and can be fetched again", async () => {
  issuesOpened.length = 0;
  const { get, post } = site({ GITHUB_ISSUES_TOKEN: "test-token" });
  const res = await post("/api/submissions", BUNDLE);
  assert.equal(res.status, 201);
  const { submissionId, issueUrl } = (await res.json()) as { submissionId: string; issueUrl: string };
  assert.equal(issueUrl, "https://github.com/s-counago/patchforge/issues/9");
  assert.match(issuesOpened[0]!.body, new RegExp(`submissions:import -- ${submissionId}`));
  assert.equal(issuesOpened[0]!.body.match(/^~~~~/gm)?.length, 2, "submitted text cannot close the quote");
  const { bundle } = (await (await get(`/api/submissions/${submissionId}`)).json()) as { bundle: Record<string, unknown> };
  assert.equal(bundle.patchDiff, BUNDLE.patchDiff);
  assert.equal(bundle.relativeModPath, undefined, "the submitter does not choose the path");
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
  const { get, post } = site();
  const { id } = await readRequest(await post("/api/requests", { ...ASK, title: 'x</title><script>alert("1")</script>' }));
  const html = await (await get(`/requests/${id}`)).text();
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /<title>x&lt;\/title&gt;/);
  assert.match(await (await get("/mods/hex-daily-markdown-log")).text(), /<title>Daily Markdown log for Hex · Forgeware<\/title>/);
  assert.equal((await get("/mods/nope")).status, 404);
  assert.equal((await get("/nope")).status, 404);
});
