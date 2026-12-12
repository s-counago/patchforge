import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CompatibilityReport, ModReleaseDownload } from "../github.ts";

export type JobKind = "sync_mod" | "request_new_mod";
export type JobStatus = "queued" | "running" | "awaiting_local_cli" | "green" | "blocked";
export type JobStage = "queued" | "detecting" | "patching" | "auditing" | "done" | "failed";
export type JobAiMode = "none" | "openrouter" | "local-cli" | "community";

export interface StoredModSubmission {
  id: string;
  modId: string;
  upstreamRepo: string;
  relativeModPath: string;
  auditSummary: string;
  bundleJson: string;
  createdAt: string;
}

export interface JobLogEntry {
  at: string;
  stage: JobStage;
  message: string;
}

export interface BuildJob {
  id: string;
  kind: JobKind;
  modId: string;
  modDir: string | null;
  upstreamRepo: string;
  targetTag: string | null;
  featurePrompt: string | null;
  platforms: string[];
  aiMode: JobAiMode;
  localCli: string | null;
  dryRun: boolean;
  status: JobStatus;
  stage: JobStage;
  tierUsed: string | null;
  aiAttempts: number;
  estimatedCostUsd: number;
  auditSummary: string | null;
  resultReason: string | null;
  cliCommand: string | null;
  logs: JobLogEntry[];
  createdAt: string;
  updatedAt: string;
}

interface JobRow {
  id: string;
  kind: JobKind;
  mod_id: string;
  mod_dir: string | null;
  upstream_repo: string;
  target_tag: string | null;
  feature_prompt: string | null;
  platforms_json: string;
  ai_mode: JobAiMode;
  local_cli: string | null;
  dry_run: number;
  status: JobStatus;
  stage: JobStage;
  tier_used: string | null;
  ai_attempts: number;
  estimated_cost_usd: number;
  audit_summary: string | null;
  result_reason: string | null;
  cli_command: string | null;
  logs_json: string;
  created_at: string;
  updated_at: string;
}

function rowToJob(row: JobRow): BuildJob {
  return {
    id: row.id,
    kind: row.kind,
    modId: row.mod_id,
    modDir: row.mod_dir,
    upstreamRepo: row.upstream_repo,
    targetTag: row.target_tag,
    featurePrompt: row.feature_prompt,
    platforms: JSON.parse(row.platforms_json) as string[],
    aiMode: row.ai_mode,
    localCli: row.local_cli,
    dryRun: Boolean(row.dry_run),
    status: row.status,
    stage: row.stage,
    tierUsed: row.tier_used,
    aiAttempts: row.ai_attempts,
    estimatedCostUsd: row.estimated_cost_usd,
    auditSummary: row.audit_summary,
    resultReason: row.result_reason,
    cliCommand: row.cli_command,
    logs: JSON.parse(row.logs_json) as JobLogEntry[],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class PortalDb {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        mod_id TEXT NOT NULL,
        mod_dir TEXT,
        upstream_repo TEXT NOT NULL,
        target_tag TEXT,
        feature_prompt TEXT,
        platforms_json TEXT NOT NULL DEFAULT '[]',
        ai_mode TEXT NOT NULL DEFAULT 'none',
        local_cli TEXT,
        dry_run INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        stage TEXT NOT NULL,
        tier_used TEXT,
        ai_attempts INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd REAL NOT NULL DEFAULT 0,
        audit_summary TEXT,
        result_reason TEXT,
        cli_command TEXT,
        logs_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inspection_cache (
        repo TEXT PRIMARY KEY,
        report_json TEXT NOT NULL,
        cached_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS release_cache (
        mod_id TEXT PRIMARY KEY,
        release_json TEXT,
        cached_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mod_submissions (
        id TEXT PRIMARY KEY,
        mod_id TEXT NOT NULL,
        upstream_repo TEXT NOT NULL,
        relative_mod_path TEXT NOT NULL,
        audit_summary TEXT NOT NULL,
        bundle_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  createJob(job: BuildJob): BuildJob {
    this.db
      .prepare(`
        INSERT INTO jobs (
          id, kind, mod_id, mod_dir, upstream_repo, target_tag, feature_prompt,
          platforms_json, ai_mode, local_cli, dry_run, status, stage, tier_used,
          ai_attempts, estimated_cost_usd, audit_summary, result_reason, cli_command,
          logs_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        job.id,
        job.kind,
        job.modId,
        job.modDir,
        job.upstreamRepo,
        job.targetTag,
        job.featurePrompt,
        JSON.stringify(job.platforms),
        job.aiMode,
        job.localCli,
        job.dryRun ? 1 : 0,
        job.status,
        job.stage,
        job.tierUsed,
        job.aiAttempts,
        job.estimatedCostUsd,
        job.auditSummary,
        job.resultReason,
        job.cliCommand,
        JSON.stringify(job.logs),
        job.createdAt,
        job.updatedAt,
      );
    return job;
  }

  getJob(id: string): BuildJob | null {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  listJobs(limit = 50): BuildJob[] {
    const rows = this.db
      .prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?")
      .all(limit) as unknown as JobRow[];
    return rows.map(rowToJob);
  }

  getNextQueuedJob(): BuildJob | null {
    const row = this.db
      .prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1")
      .get() as JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  updateJob(id: string, patch: Partial<BuildJob>): BuildJob | null {
    const current = this.getJob(id);
    if (!current) return null;
    const next: BuildJob = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(`
        UPDATE jobs SET
          target_tag = ?,
          status = ?,
          stage = ?,
          tier_used = ?,
          ai_attempts = ?,
          estimated_cost_usd = ?,
          audit_summary = ?,
          result_reason = ?,
          cli_command = ?,
          logs_json = ?,
          updated_at = ?
        WHERE id = ?
      `)
      .run(
        next.targetTag,
        next.status,
        next.stage,
        next.tierUsed,
        next.aiAttempts,
        next.estimatedCostUsd,
        next.auditSummary,
        next.resultReason,
        next.cliCommand,
        JSON.stringify(next.logs),
        next.updatedAt,
        id,
      );
    return next;
  }

  appendJobLog(id: string, stage: JobStage, message: string): BuildJob | null {
    const current = this.getJob(id);
    if (!current) return null;
    const logs = [...current.logs, { at: new Date().toISOString(), stage, message }];
    return this.updateJob(id, { stage, logs });
  }

  getCachedInspection(repo: string, maxAgeMs = 10 * 60 * 1000): CompatibilityReport | null {
    const key = repo.toLowerCase();
    const row = this.db
      .prepare("SELECT report_json, cached_at FROM inspection_cache WHERE repo = ?")
      .get(key) as { report_json: string; cached_at: number } | undefined;
    if (!row) return null;
    if (Date.now() - row.cached_at > maxAgeMs) return null;
    return JSON.parse(row.report_json) as CompatibilityReport;
  }

  saveCachedInspection(repo: string, report: CompatibilityReport): void {
    const key = repo.toLowerCase();
    this.db
      .prepare(`
        INSERT INTO inspection_cache (repo, report_json, cached_at)
        VALUES (?, ?, ?)
        ON CONFLICT(repo) DO UPDATE SET report_json = excluded.report_json, cached_at = excluded.cached_at
      `)
      .run(key, JSON.stringify(report), Date.now());
  }

  getCachedModRelease(
    modId: string,
    hitMaxAgeMs = 5 * 60 * 1000,
    missMaxAgeMs = 60 * 1000,
  ): { hit: true; release: ModReleaseDownload | null } | { hit: false } {
    const key = modId.toLowerCase();
    const row = this.db
      .prepare("SELECT release_json, cached_at FROM release_cache WHERE mod_id = ?")
      .get(key) as { release_json: string | null; cached_at: number } | undefined;
    if (!row) return { hit: false };
    const maxAge = row.release_json ? hitMaxAgeMs : missMaxAgeMs;
    if (Date.now() - row.cached_at > maxAge) return { hit: false };
    return {
      hit: true,
      release: row.release_json ? (JSON.parse(row.release_json) as ModReleaseDownload) : null,
    };
  }

  saveCachedModRelease(modId: string, release: ModReleaseDownload | null): void {
    const key = modId.toLowerCase();
    this.db
      .prepare(`
        INSERT INTO release_cache (mod_id, release_json, cached_at)
        VALUES (?, ?, ?)
        ON CONFLICT(mod_id) DO UPDATE SET release_json = excluded.release_json, cached_at = excluded.cached_at
      `)
      .run(key, release ? JSON.stringify(release) : null, Date.now());
  }

  saveSubmission(entry: StoredModSubmission): StoredModSubmission {
    this.db
      .prepare(`
        INSERT INTO mod_submissions (
          id, mod_id, upstream_repo, relative_mod_path, audit_summary, bundle_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.id,
        entry.modId,
        entry.upstreamRepo,
        entry.relativeModPath,
        entry.auditSummary,
        entry.bundleJson,
        entry.createdAt,
      );
    return entry;
  }

  listSubmissions(limit = 30): StoredModSubmission[] {
    const rows = this.db
      .prepare("SELECT * FROM mod_submissions ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{
      id: string;
      mod_id: string;
      upstream_repo: string;
      relative_mod_path: string;
      audit_summary: string;
      bundle_json: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      modId: r.mod_id,
      upstreamRepo: r.upstream_repo,
      relativeModPath: r.relative_mod_path,
      auditSummary: r.audit_summary,
      bundleJson: r.bundle_json,
      createdAt: r.created_at,
    }));
  }
}
