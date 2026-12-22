import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AllowedLocalCli } from "../agent.ts";

export type JobStatus = "queued" | "running" | "ready" | "submitted" | "failed" | "cancelled";
export type JobStage = "waiting" | "inspecting" | "cloning" | "writing" | "checking" | "done";

export interface StudioJob {
  id: string;
  kind: "create" | "update";
  name: string;
  repo: string;
  body: string;
  platforms: string[];
  agent: AllowedLocalCli | null;
  /** Set when the build started from a request on the public board. */
  requestId: string | null;
  modId: string | null;
  modDir: string | null;
  version: string | null;
  status: JobStatus;
  stage: JobStage;
  attempt: number;
  addedLines: number;
  filesTouched: string[];
  error: string | null;
  submissionUrl: string | null;
  submissionId: string | null;
  /** Page on the site where the author signs in to finish sending. */
  confirmUrl?: string | null;
  createdAt: string;
  updatedAt: string;
}

export class StudioDb {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS studio_jobs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        job_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  save(job: StudioJob): StudioJob {
    this.db
      .prepare(
        `INSERT INTO studio_jobs (id, status, job_json, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, job_json = excluded.job_json`,
      )
      .run(job.id, job.status, JSON.stringify(job), job.createdAt);
    return job;
  }

  get(id: string): StudioJob | null {
    const row = this.db.prepare("SELECT job_json FROM studio_jobs WHERE id = ?").get(id) as
      | { job_json: string }
      | undefined;
    return row ? (JSON.parse(row.job_json) as StudioJob) : null;
  }

  list(limit = 50): StudioJob[] {
    const rows = this.db
      .prepare("SELECT job_json FROM studio_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(limit) as unknown as Array<{ job_json: string }>;
    return rows.map((row) => JSON.parse(row.job_json) as StudioJob);
  }

  nextQueued(): StudioJob | null {
    const row = this.db
      .prepare("SELECT job_json FROM studio_jobs WHERE status = 'queued' ORDER BY created_at, rowid LIMIT 1")
      .get() as { job_json: string } | undefined;
    return row ? (JSON.parse(row.job_json) as StudioJob) : null;
  }

  /** Builds left over from a Studio that was closed cannot resume. */
  failInterrupted(): void {
    for (const job of this.list(500)) {
      if (job.status === "queued" || job.status === "running") {
        this.save({ ...job, status: "failed", error: "Studio was closed before this finished." });
      }
    }
  }
}
