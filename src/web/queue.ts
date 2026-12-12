import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import {
  LocalCliAdapter,
  NullAgentAdapter,
  OpenRouterAdapter,
  validateLocalCli,
  type AgentAdapter,
} from "../agent.ts";
import { inspectRepository, type CompatibilityReport } from "../github.ts";
import { syncMod, type SyncOptions, type SyncResult } from "../patcher.ts";
import { getCatalogModDetail } from "../registry.ts";
import {
  type BuildJob,
  type JobAiMode,
  type JobStage,
  type PortalDb,
} from "./db.ts";

export interface EnqueueSyncInput {
  modId: string;
  targetTag?: string;
  aiMode?: JobAiMode;
  localCli?: string;
  /** Ephemeral in-memory key; never persisted to SQLite. */
  ephemeralApiKey?: string;
  dryRun?: boolean;
}

export interface EnqueueModRequestInput {
  repo: string;
  name: string;
  featurePrompt: string;
  platforms: string[];
  aiMode: JobAiMode;
  localCli?: string;
}

export interface QueueDependencies {
  syncModFn?: (opts: SyncOptions) => Promise<SyncResult>;
  inspectRepoFn?: (repo: string) => Promise<CompatibilityReport>;
}

export class BuildQueue extends EventEmitter {
  private readonly db: PortalDb;
  private readonly modsRoot: string;
  private readonly syncModFn: (opts: SyncOptions) => Promise<SyncResult>;
  private readonly inspectRepoFn: (repo: string) => Promise<CompatibilityReport>;
  private readonly ephemeralSecrets = new Map<string, string>();
  private processing = false;

  constructor(db: PortalDb, modsRoot: string, deps?: QueueDependencies) {
    super();
    this.db = db;
    this.modsRoot = modsRoot;
    this.syncModFn = deps?.syncModFn ?? syncMod;
    this.inspectRepoFn = deps?.inspectRepoFn ?? inspectRepository;
  }

  enqueueSync(input: EnqueueSyncInput): BuildJob {
    const mod = getCatalogModDetail(this.modsRoot, input.modId);
    if (!mod) {
      throw new Error(`Mod no encontrado en el catálogo: ${input.modId}`);
    }

    const now = new Date().toISOString();
    const id = crypto.randomUUID().slice(0, 12);
    const aiMode: JobAiMode = input.aiMode ?? "none";
    const validatedLocalCli =
      aiMode === "local-cli" || input.localCli !== undefined
        ? validateLocalCli(input.localCli)
        : null;

    if (input.ephemeralApiKey) {
      this.ephemeralSecrets.set(id, input.ephemeralApiKey);
    }

    const job: BuildJob = {
      id,
      kind: "sync_mod",
      modId: mod.id,
      modDir: mod.dir,
      upstreamRepo: mod.config.upstream.repo,
      targetTag: input.targetTag?.trim() || null,
      featurePrompt: null,
      platforms: Object.keys(mod.config.platforms),
      aiMode,
      localCli: validatedLocalCli,
      dryRun: Boolean(input.dryRun),
      status: "queued",
      stage: "queued",
      tierUsed: null,
      aiAttempts: 0,
      estimatedCostUsd: 0,
      auditSummary: null,
      resultReason: null,
      cliCommand: null,
      logs: [
        {
          at: now,
          stage: "queued",
          message: `Trabajo encolado para sincronizar ${mod.config.name} (${mod.config.upstream.repo}).`,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    this.db.createJob(job);
    this.emitUpdate(job);
    this.scheduleNext();
    return job;
  }

  enqueueNewModRequest(input: EnqueueModRequestInput): BuildJob {
    const cleanRepo = normalizeRepoSlug(input.repo);
    if (!cleanRepo) {
      throw new Error("Repositorio inválido. Usa formato owner/repo o URL de GitHub.");
    }
    if (!input.featurePrompt || input.featurePrompt.trim().length < 10) {
      throw new Error("Describe la función deseada con al menos 10 caracteres.");
    }

    const now = new Date().toISOString();
    const id = crypto.randomUUID().slice(0, 12);
    const slug = slugify(`${cleanRepo.split("/")[1] ?? "app"}-${input.name || "custom"}`);
    const localCli = validateLocalCli(input.localCli);

    const job: BuildJob = {
      id,
      kind: "request_new_mod",
      modId: slug,
      modDir: null,
      upstreamRepo: cleanRepo,
      targetTag: null,
      featurePrompt: input.featurePrompt.trim(),
      platforms: input.platforms.length > 0 ? input.platforms : ["windows-x64"],
      aiMode: input.aiMode,
      localCli,
      dryRun: false,
      status: "queued",
      stage: "queued",
      tierUsed: null,
      aiAttempts: 0,
      estimatedCostUsd: 0,
      auditSummary: null,
      resultReason: null,
      cliCommand: null,
      logs: [
        {
          at: now,
          stage: "queued",
          message: `Petición comunitaria encolada para ${cleanRepo} (${input.platforms.join(", ") || "windows-x64"}).`,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    this.db.createJob(job);
    this.emitUpdate(job);
    this.scheduleNext();
    return job;
  }

  private scheduleNext(): void {
    if (this.processing) return;
    setImmediate(() => {
      void this.drainQueue();
    });
  }

  async drainQueue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (true) {
        const nextJob = this.db.getNextQueuedJob();
        if (!nextJob) break;
        await this.processJob(nextJob);
      }
    } finally {
      this.processing = false;
    }
  }

  private pushStage(jobId: string, stage: JobStage, message: string): void {
    const updated = this.db.appendJobLog(jobId, stage, message);
    if (updated) this.emitUpdate(updated);
  }

  private emitUpdate(job: BuildJob): void {
    this.emit("job", job);
  }

  private resolveAgent(job: BuildJob): AgentAdapter {
    if (job.aiMode === "none" || job.aiMode === "community") return new NullAgentAdapter();
    if (job.aiMode === "local-cli") {
      return new LocalCliAdapter({ command: job.localCli ?? "claude" });
    }
    const apiKey = this.ephemeralSecrets.get(job.id);
    return new OpenRouterAdapter({ apiKey });
  }

  private async processJob(job: BuildJob): Promise<void> {
    const running = this.db.updateJob(job.id, { status: "running", stage: "detecting" });
    if (running) this.emitUpdate(running);

    try {
      if (job.kind === "sync_mod") {
        await this.runSyncJob(job);
      } else {
        await this.runNewModRequestJob(job);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failed = this.db.appendJobLog(job.id, "failed", `Error: ${msg}`);
      const finalized = this.db.updateJob(job.id, {
        status: "blocked",
        stage: "failed",
        resultReason: msg,
        logs: failed?.logs,
      });
      if (finalized) this.emitUpdate(finalized);
    } finally {
      this.ephemeralSecrets.delete(job.id);
    }
  }

  private async runSyncJob(job: BuildJob): Promise<void> {
    if (!job.modDir) {
      throw new Error("El trabajo de sync no tiene modDir asociado.");
    }

    this.pushStage(
      job.id,
      "detecting",
      `Consultando versión objetivo para ${job.upstreamRepo}${job.targetTag ? ` (forzado: ${job.targetTag})` : ""}...`,
    );

    const agent = this.resolveAgent(job);

    this.pushStage(
      job.id,
      "patching",
      `Clonando upstream en sandbox y ejecutando Tier 1 (0 tokens) + auditoría estática (agente fallback: ${agent.name})...`,
    );

    const result = await this.syncModFn({
      modDir: job.modDir,
      targetTag: job.targetTag ?? undefined,
      agent,
      dryRun: job.dryRun,
    });

    this.pushStage(
      job.id,
      "auditing",
      result.audit
        ? result.audit.humanSummary
        : `Resultado del rebase: ${result.reason}`,
    );

    const isGreen = result.status === "green";
    const finalized = this.db.updateJob(job.id, {
      targetTag: result.targetTag,
      status: isGreen ? "green" : "blocked",
      stage: isGreen ? "done" : "failed",
      tierUsed: result.tierUsed,
      aiAttempts: result.aiAttempts,
      estimatedCostUsd: result.estimatedCostUsd,
      auditSummary: result.audit?.humanSummary ?? null,
      resultReason: result.reason,
    });
    if (finalized) {
      this.pushStage(
        job.id,
        finalized.stage,
        isGreen
          ? `🟢 Luz verde en ${result.targetTag} (${result.tierUsed}, $${result.estimatedCostUsd}).`
          : `🔴 Bloqueado: ${result.reason}`,
      );
    }
  }

  private async runNewModRequestJob(job: BuildJob): Promise<void> {
    this.pushStage(
      job.id,
      "detecting",
      `Inspeccionando compatibilidad de ${job.upstreamRepo} en GitHub...`,
    );

    let report = this.db.getCachedInspection(job.upstreamRepo);
    if (!report) {
      report = await this.inspectRepoFn(job.upstreamRepo);
      this.db.saveCachedInspection(job.upstreamRepo, report);
    }

    if (report.grade === "red") {
      const reason = `Repositorio marcado 🔴 INCOMPATIBLE: ${report.notes.join(" ")}`;
      const blocked = this.db.updateJob(job.id, {
        status: "blocked",
        stage: "failed",
        targetTag: report.latestDetectedVersion,
        resultReason: reason,
      });
      if (blocked) this.pushStage(job.id, "failed", reason);
      return;
    }

    this.pushStage(
      job.id,
      "auditing",
      `Compatibilidad ${report.grade === "green" ? "🟢" : "🟡"} (${report.license ?? "sin licencia"}, ${report.language ?? "desconocido"}, última versión: ${report.latestDetectedVersion ?? report.defaultBranch}).`,
    );

    const cliBin = job.localCli || "claude";
    const safePrompt = (job.featurePrompt ?? "").replace(/[\r\n]+/g, " ").replace(/"/g, "'");
    const platformsArg = (job.platforms || ["windows-x64"]).join(",");
    const targetVer = report.latestDetectedVersion ?? report.defaultBranch;
    const compliantCommand =
      job.aiMode === "community"
        ? null
        : job.aiMode === "local-cli"
          ? `npx forgeware create ${job.upstreamRepo} --id ${job.modId} --name "${job.modId}" --prompt "${safePrompt}" --platforms ${platformsArg} --agent local-cli --local-cli ${cliBin} --submit`
          : `OPENROUTER_API_KEY=... npx forgeware create ${job.upstreamRepo} --id ${job.modId} --name "${job.modId}" --prompt "${safePrompt}" --platforms ${platformsArg} --agent openrouter --submit`;

    const reason =
      job.aiMode === "community"
        ? `Petición comunitaria registrada (${report.grade.toUpperCase()}) sobre ${targetVer}. Sin terminal: cualquier creador puede construirla con 1 comando.`
        : job.aiMode === "local-cli"
          ? `Listo para tu suscripción local (${cliBin}, 100% ToS-compliant, sin clonar este repo). Ejecuta el comando en cualquier carpeta para generar, auditar y enviar el mod.`
          : `Petición validada (${report.grade.toUpperCase()}) sobre ${targetVer}. Spec registrada: "${safePrompt.slice(0, 120)}".`;

    const nextStatus = job.aiMode === "local-cli" ? "awaiting_local_cli" : "green";
    const updated = this.db.updateJob(job.id, {
      targetTag: report.latestDetectedVersion ?? report.defaultBranch,
      status: nextStatus,
      stage: "done",
      cliCommand: compliantCommand,
      auditSummary: `Repositorio ${report.grade.toUpperCase()} · Estrategia ${report.recommendedStrategy}${report.recommendedTagPattern ? ` (${report.recommendedTagPattern})` : ""}`,
      resultReason: reason,
    });
    if (updated) {
      this.pushStage(job.id, "done", reason);
    }
  }
}

export function normalizeRepoSlug(raw: string): string | null {
  const trimmed = raw.trim();
  const urlMatch = /github\.com\/([^/\s]+)\/([^/\s#?]+)/i.exec(trimmed);
  if (urlMatch?.[1] && urlMatch?.[2]) {
    return `${urlMatch[1]}/${urlMatch[2].replace(/\.git$/i, "")}`;
  }
  if (/^[^/\s]+\/[^/\s]+$/.test(trimmed)) {
    return trimmed.replace(/\.git$/i, "");
  }
  return null;
}

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "custom-mod"
  );
}
