import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { LocalCliAdapter, NullAgentAdapter, validateLocalCli, type AllowedLocalCli } from "../agent.ts";
import { createMod, syncMod } from "../patcher.ts";
import { getCatalogModDetail } from "../registry.ts";
import type { RequestInput } from "../requests.ts";
import type { StudioDb, StudioJob } from "./db.ts";

export interface QueueDependencies {
  createModFn?: typeof createMod;
  syncModFn?: typeof syncMod;
}

const LOG_LIMIT = 40_000;

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "mod"
  );
}

/** Runs one build at a time and emits "job" and "output" events. */
export class BuildQueue extends EventEmitter {
  private readonly db: StudioDb;
  private readonly modsRoot: string;
  private readonly createModFn: typeof createMod;
  private readonly syncModFn: typeof syncMod;
  private readonly logs = new Map<string, string>();
  private active: { id: string; controller: AbortController; finished: Promise<void> } | null = null;
  private closed = false;

  constructor(db: StudioDb, modsRoot: string, deps?: QueueDependencies) {
    super();
    this.db = db;
    this.modsRoot = modsRoot;
    this.createModFn = deps?.createModFn ?? createMod;
    this.syncModFn = deps?.syncModFn ?? syncMod;
  }

  enqueueCreate(input: RequestInput & { agent: string; requestId: string | null }): StudioJob {
    return this.enqueue({
      kind: "create",
      name: input.title,
      repo: input.repo,
      body: input.body,
      platforms: input.platforms,
      agent: validateLocalCli(input.agent),
      requestId: input.requestId,
    });
  }

  enqueueUpdate(modId: string, agent: string | null): StudioJob {
    const mod = getCatalogModDetail(this.modsRoot, modId);
    if (!mod) throw new Error("That mod is not on this computer.");
    return this.enqueue({
      kind: "update",
      name: mod.config.name,
      repo: mod.config.upstream.repo,
      body: "",
      platforms: Object.keys(mod.config.platforms),
      agent: agent ? validateLocalCli(agent) : null,
      requestId: null,
      modId: mod.id,
      modDir: mod.dir,
    });
  }

  log(id: string): string {
    return this.logs.get(id) ?? "";
  }

  cancel(id: string): StudioJob {
    const job = this.db.get(id);
    if (!job) throw new Error("That build does not exist.");
    if (this.active?.id === id) this.active.controller.abort();
    else if (job.status === "queued") return this.update(id, { status: "cancelled", stage: "done" });
    return job;
  }

  update(id: string, patch: Partial<StudioJob>): StudioJob {
    const current = this.db.get(id);
    if (!current) throw new Error("That build does not exist.");
    const next = this.db.save({ ...current, ...patch, updatedAt: new Date().toISOString() });
    this.emit("job", next);
    return next;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.active?.controller.abort();
    await this.active?.finished;
  }

  private enqueue(
    input: Pick<StudioJob, "kind" | "name" | "repo" | "body" | "platforms" | "requestId"> & {
      agent: AllowedLocalCli | null;
      modId?: string;
      modDir?: string;
    },
  ): StudioJob {
    const now = new Date().toISOString();
    const job = this.db.save({
      id: crypto.randomUUID().replaceAll("-", "").slice(0, 12),
      modId: null,
      modDir: null,
      ...input,
      version: null,
      status: "queued",
      stage: "waiting",
      attempt: 0,
      addedLines: 0,
      filesTouched: [],
      error: null,
      submissionUrl: null,
      submissionId: null,
      createdAt: now,
      updatedAt: now,
    });
    this.emit("job", job);
    setImmediate(() => this.runNext());
    return job;
  }

  private runNext(): void {
    if (this.active || this.closed) return;
    const job = this.db.nextQueued();
    if (!job) return;
    const controller = new AbortController();
    const finished = this.run(job, controller.signal)
      .catch((err: unknown) => {
        this.update(job.id, {
          status: controller.signal.aborted ? "cancelled" : "failed",
          stage: "done",
          error: controller.signal.aborted ? null : err instanceof Error ? err.message : String(err),
        });
      })
      .then(() => {
        this.active = null;
        setImmediate(() => this.runNext());
      });
    this.active = { id: job.id, controller, finished };
  }

  private freeModDir(repo: string, name: string): { modDir: string; modId: string } {
    const parent = path.join(this.modsRoot, slug(repo));
    const base = slug(name);
    for (let n = 1; ; n++) {
      const short = n === 1 ? base : `${base}-${n}`;
      const modDir = path.join(parent, short);
      if (!fs.existsSync(modDir)) return { modDir, modId: `${slug(repo.split("/")[1] ?? "app")}-${short}`.slice(0, 48) };
    }
  }

  private async run(job: StudioJob, signal: AbortSignal): Promise<void> {
    this.update(job.id, { status: "running", stage: "inspecting" });
    const agent = job.agent
      ? new LocalCliAdapter({
          command: job.agent,
          signal,
          onOutput: (text) => {
            this.logs.set(job.id, (this.log(job.id) + text).slice(-LOG_LIMIT));
            this.emit("output", { id: job.id, text });
          },
        })
      : new NullAgentAdapter();

    if (job.kind === "update") {
      this.update(job.id, { stage: "writing" });
      const result = await this.syncModFn({ modDir: job.modDir!, agent });
      this.finish(job.id, signal, result, job.modDir);
      return;
    }

    const { modDir, modId } = this.freeModDir(job.repo, job.name);
    const result = await this.createModFn({
      repo: job.repo,
      name: job.name,
      featurePrompt: job.body,
      modId,
      outDir: modDir,
      platforms: job.platforms as Parameters<typeof createMod>[0]["platforms"],
      agent,
      signal,
      onStage: (stage, attempt) => this.update(job.id, { stage, attempt: attempt ?? 0 }),
    });
    this.finish(job.id, signal, result, result.modDir);
  }

  private finish(
    id: string,
    signal: AbortSignal,
    result: Pick<Awaited<ReturnType<typeof createMod>>, "modId" | "targetTag" | "audit" | "reason"> & { status: string },
    modDir: string | null,
  ): void {
    if (signal.aborted) {
      this.update(id, { status: "cancelled", stage: "done" });
      return;
    }
    const ok = result.status === "green";
    this.update(id, {
      status: ok ? "ready" : "failed",
      stage: "done",
      modId: result.modId,
      modDir: ok ? modDir : null,
      version: result.targetTag,
      addedLines: result.audit?.addedLines ?? 0,
      filesTouched: result.audit?.filesTouched ?? [],
      error: ok ? null : result.reason,
    });
  }
}
