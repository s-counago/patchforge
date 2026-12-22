import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { createMod, syncMod } from "../src/patcher.ts";
import type { StudioJob } from "../src/studio/db.ts";
import { createStudioServer, type StudioOptions } from "../src/studio/server.ts";
import type { SubmitModResult } from "../src/submit.ts";

const AGENTS = [
  { id: "claude" as const, label: "Claude Code", setupUrl: "", installed: true, runsCommands: false },
  { id: "codex" as const, label: "Codex", setupUrl: "", installed: false, runsCommands: true },
];
const BUILD = { repo: "anomalyco/hex", title: "Pause audio", body: "Pause all music while I dictate.", platforms: ["windows-x64"], agent: "claude" };

type CreateFn = typeof createMod;
const created: CreateFn = async (opts) =>
  ({ status: "green", modId: opts.modId, modDir: opts.outDir, targetTag: "v3.9.1", reason: "", audit: { addedLines: 4, filesTouched: ["a.rs"] } }) as unknown as Awaited<ReturnType<CreateFn>>;

async function studio(deps: StudioOptions["deps"] = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "forgeware-studio-"));
  const handle = createStudioServer({ homeDir, dbPath: ":memory:", siteUrl: "http://127.0.0.1:1", deps: { detectAgentsFn: () => AGENTS, createModFn: created, ...deps } });
  await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(handle.server.address() as AddressInfo).port}`;
  const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url + p, { method: "POST", headers: { "Content-Type": "application/json", Origin: url, ...headers }, body: JSON.stringify(body) });
  const until = async (id: string, status: string): Promise<StudioJob> => {
    for (let i = 0; i < 100; i++) {
      const { job } = (await (await fetch(`${url}/api/builds/${id}`)).json()) as { job: StudioJob };
      if (job.status === status) return job;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Build never became ${status}`);
  };
  const close = async () => {
    await handle.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  };
  return { url, post, until, close };
}

const jobId = async (res: Response) => ((await res.json()) as { job: StudioJob }).job.id;

test("a build waits for review and is only sent when the person asks", async () => {
  const sent: string[] = [];
  const s = await studio({
    submitModFn: async (opts) => {
      sent.push(opts.mode ?? "");
      return { status: "submitted", submissionId: "abc", prUrl: null, issueUrl: "https://github.com/x/y/issues/1" } as unknown as SubmitModResult;
    },
  });
  try {
    const res = await s.post("/api/builds", BUILD);
    assert.equal(res.status, 202);
    const id = await jobId(res);
    const job = await s.until(id, "ready");
    assert.equal(job.version, "v3.9.1");
    assert.deepEqual(sent, []);
    assert.equal((await s.post(`/api/builds/${id}/submit`, {})).status, 200);
    assert.deepEqual(sent, ["http"]);
    assert.equal((await s.post(`/api/builds/${id}/submit`, {})).status, 409);
  } finally {
    await s.close();
  }
});

test("a saved mod can be rebuilt on a newer version", async () => {
  const synced: string[] = [];
  const homeDir = process.cwd();
  const handle = createStudioServer({
    homeDir,
    dbPath: ":memory:",
    deps: {
      syncModFn: async (opts) => {
        synced.push(path.basename(opts.modDir));
        return { status: "green", modId: "hex-daily-markdown-log", targetTag: "v9.0.0", reason: "", audit: null } as unknown as Awaited<ReturnType<typeof syncMod>>;
      },
    },
  });
  try {
    const job = handle.queue.enqueueUpdate("hex-daily-markdown-log", null);
    const done = await new Promise<StudioJob>((resolve) =>
      handle.queue.on("job", (next: StudioJob) => next.id === job.id && next.status === "ready" && resolve(next)),
    );
    assert.equal(done.version, "v9.0.0");
    assert.deepEqual(synced, ["daily-markdown-log"]);
    assert.throws(() => handle.queue.enqueueUpdate("nope", null), /not on this computer/);
  } finally {
    await handle.close();
  }
});

test("a running build can be cancelled and the next one still runs", async () => {
  let calls = 0;
  const s = await studio({
    createModFn: async (opts) => {
      if (calls++ > 0) return created(opts);
      return new Promise((_, reject) => opts.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    },
  });
  try {
    const first = await jobId(await s.post("/api/builds", BUILD));
    const second = await jobId(await s.post("/api/builds", BUILD));
    await s.until(first, "running");
    await s.post(`/api/builds/${first}/cancel`, {});
    await s.until(first, "cancelled");
    await s.until(second, "ready");
  } finally {
    await s.close();
  }
});

test("other websites cannot reach Studio", async () => {
  const s = await studio();
  try {
    assert.equal((await s.post("/api/builds", BUILD, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await s.post("/api/builds", BUILD, { "Content-Type": "text/plain" })).status, 415);
    // A domain pointed at 127.0.0.1 keeps its own name in Host
    const { port } = new URL(s.url);
    const status = await new Promise<number | undefined>((resolve) => {
      http.get({ host: "127.0.0.1", port, path: "/api/state", headers: { Host: `evil.example:${port}` } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
    });
    assert.equal(status, 403);
    assert.match((await fetch(s.url)).headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.equal((await fetch(`${s.url}/package.json`)).status, 404);
  } finally {
    await s.close();
  }
});

test("only installed AI apps can be chosen", async () => {
  const s = await studio();
  try {
    for (const agent of ["codex", "powershell.exe", ""]) {
      assert.equal((await s.post("/api/builds", { ...BUILD, agent })).status, 400, agent);
    }
  } finally {
    await s.close();
  }
});
