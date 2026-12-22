import { execFile, execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import YAML from "yaml";
import type { AgentAdapter } from "./agent.ts";
import { NullAgentAdapter } from "./agent.ts";
import { auditDiff, type AuditReport } from "./auditor.ts";
import { gitProgram } from "./exec.ts";
import {
  inspectRepository,
  resolveLatestUpstreamVersion,
  type CompatibilityReport,
} from "./github.ts";
import {
  DEFAULT_AUDIT_POLICY,
  DEFAULT_BUDGET,
  loadModConfig,
  loadModPatch,
  loadModSpec,
  loadModState,
  saveModPatch,
  saveModState,
  type ModConfig,
  type ModState,
  type PlatformBuildSpec,
  type TargetPlatform,
} from "./schema.ts";

export interface SyncOptions {
  modDir: string;
  targetTag?: string;
  /** Optional local repo path or file:// URL (great for offline/fast unit tests). */
  upstreamUrlOverride?: string;
  workRoot?: string;
  checkoutOutDir?: string;
  agent?: AgentAdapter;
  dryRun?: boolean;
  runTestCommand?: string;
}

export interface SyncResult {
  status: "green" | "blocked";
  modId: string;
  upstreamRepo: string;
  targetTag: string;
  targetSha: string;
  tierUsed: "tier1-git-apply" | "tier1-3way" | "tier2-ai-rebase" | null;
  aiAttempts: number;
  estimatedCostUsd: number;
  audit: AuditReport | null;
  checkoutDir: string | null;
  reason: string;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync(gitProgram(), args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function tryGitApply(
  checkoutDir: string,
  patchPath: string,
  threeWay: boolean,
): { ok: boolean; error: string } {
  const args = threeWay ? ["apply", "--3way", patchPath] : ["apply", "--check", patchPath];
  try {
    runGit(checkoutDir, args);
    if (!threeWay) {
      runGit(checkoutDir, ["apply", patchPath]);
    }
    return { ok: true, error: "" };
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    return { ok: false, error: (e.stderr || e.message || String(err)).trim() };
  }
}

function resetWorkingTree(checkoutDir: string): void {
  runGit(checkoutDir, ["reset", "--hard", "HEAD"]);
  runGit(checkoutDir, ["clean", "-fd"]);
}

function extractWorkingTreeDiff(checkoutDir: string): string {
  // Stage untracked files with intent-to-add and diff against HEAD so both
  // unstaged edits and files staged by `git apply --3way` are included.
  runGit(checkoutDir, ["add", "-N", "."]);
  const diff = runGit(checkoutDir, ["diff", "--binary", "HEAD"]);
  runGit(checkoutDir, ["reset"]);
  return diff;
}

async function cloneUpstreamAtRef(
  repoUrl: string,
  ref: string,
  destDir: string,
  signal?: AbortSignal,
): Promise<{ sha: string }> {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destDir), { recursive: true });

  // Async so Studio stays responsive while a large repository downloads
  await promisify(execFile)(gitProgram(), ["clone", "--depth", "1", "--branch", ref, repoUrl, destDir], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    signal,
  });

  const sha = runGit(destDir, ["rev-parse", "HEAD"]).trim();
  return { sha };
}

function runOptionalVerification(checkoutDir: string, command: string): { ok: boolean; output: string } {
  try {
    const output = execSync(command, {
      cwd: checkoutDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15 * 60 * 1000,
    });
    return { ok: true, output };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      output: `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message ?? ""}`.trim(),
    };
  }
}

function isSubpathOrSame(parentDir: string, targetDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetDir));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export async function syncMod(opts: SyncOptions): Promise<SyncResult> {
  const modDir = path.resolve(opts.modDir);
  const config: ModConfig = loadModConfig(modDir);
  const spec = loadModSpec(modDir);
  const previousPatch = loadModPatch(modDir);
  const prevState: ModState = loadModState(modDir);
  const agent = opts.agent ?? new NullAgentAdapter();

  let targetTag = opts.targetTag;
  if (!targetTag) {
    const resolved = await resolveLatestUpstreamVersion(config);
    targetTag = resolved.tag;
  }

  const ownsTempWorkRoot = !opts.workRoot;
  const workRoot = opts.workRoot
    ? path.resolve(opts.workRoot)
    : fs.mkdtempSync(path.join(os.tmpdir(), "forgeware-work-"));
  const safeTag = targetTag.replace(/[^a-zA-Z0-9._-]/g, "_");
  const checkoutDir = opts.checkoutOutDir
    ? path.resolve(opts.checkoutOutDir)
    : path.join(workRoot, `${config.id}-${safeTag}`);
  const tempPatchFile = path.join(workRoot, `${config.id}-${safeTag}.patch`);

  const envUpstreamRoot = process.env.PATCHFORGE_LOCAL_UPSTREAM_ROOT;
  const repoUrl =
    opts.upstreamUrlOverride ??
    (envUpstreamRoot
      ? path.join(envUpstreamRoot, ...config.upstream.repo.split("/"))
      : `https://github.com/${config.upstream.repo}.git`);

  try {
    const { sha: targetSha } = await cloneUpstreamAtRef(repoUrl, targetTag, checkoutDir);

    fs.mkdirSync(workRoot, { recursive: true });
    fs.writeFileSync(tempPatchFile, previousPatch, "utf8");

    let tierUsed: SyncResult["tierUsed"] = null;
    let aiAttempts = 0;
    let estimatedCostUsd = 0;
    let lastError = "";

    // Tier 1A: Clean deterministic git apply (0 tokens)
    const cleanApply = tryGitApply(checkoutDir, tempPatchFile, false);
    if (cleanApply.ok) {
      tierUsed = "tier1-git-apply";
    } else {
      lastError = cleanApply.error;
      resetWorkingTree(checkoutDir);

      // Tier 1B: Fetch the previous verified base tag (shallow) so git has the
      // exact base blobs needed for a real 3-way merge (still 0 tokens!).
      if (prevState.lastVerifiedTag && prevState.lastVerifiedTag !== targetTag) {
        try {
          runGit(checkoutDir, [
            "fetch",
            "--depth",
            "1",
            "origin",
            "tag",
            prevState.lastVerifiedTag,
          ]);
        } catch {
          // Best-effort: fallback still runs even if base ref isn't a tag.
        }
      }

      const threeWayApply = tryGitApply(checkoutDir, tempPatchFile, true);
      if (threeWayApply.ok) {
        tierUsed = "tier1-3way";
      } else {
        lastError = `${cleanApply.error}\n--- 3-way fallback ---\n${threeWayApply.error}`;
        resetWorkingTree(checkoutDir);
      }
    }

    // If Tier 1 applied cleanly, optionally verify with test command before declaring victory
    if (tierUsed && opts.runTestCommand) {
      const testRes = runOptionalVerification(checkoutDir, opts.runTestCommand);
      if (!testRes.ok) {
        lastError = `El parche aplicó limpio (${tierUsed}), pero falló la verificación:\n${testRes.output}`;
        tierUsed = null;
        resetWorkingTree(checkoutDir);
      }
    }

    // Tier 2: AI Rebase with strict circuit breaker (maxAttempts & maxEstimatedCostUsd)
    if (!tierUsed && agent.name !== "none") {
      for (let attempt = 1; attempt <= config.budget.maxAttempts; attempt++) {
        if (estimatedCostUsd >= config.budget.maxEstimatedCostUsd) {
          lastError = `Circuit breaker activado: coste estimado ($${estimatedCostUsd.toFixed(4)}) alcanzó el tope ($${config.budget.maxEstimatedCostUsd}).`;
          break;
        }

        aiAttempts = attempt;
        resetWorkingTree(checkoutDir);

        let aiResult;
        try {
          aiResult = await agent.rebasePatch({
            checkoutDir,
            upstreamRepo: config.upstream.repo,
            targetTag,
            specMarkdown: spec,
            previousPatch,
            failureOutput: lastError,
            attempt,
            maxAttempts: config.budget.maxAttempts,
          });
        } catch (err) {
          lastError = `Agente falló en intento ${attempt}: ${err instanceof Error ? err.message : String(err)}`;
          continue;
        }

        estimatedCostUsd = Number((estimatedCostUsd + aiResult.estimatedCostUsd).toFixed(4));

        if (!aiResult.editedInPlace) {
          if (!aiResult.patchDiff) {
            lastError = `Agente no devolvió diff en intento ${attempt}.`;
            continue;
          }
          fs.writeFileSync(tempPatchFile, aiResult.patchDiff, "utf8");
          const applyAttempt = tryGitApply(checkoutDir, tempPatchFile, false);
          if (!applyAttempt.ok) {
            lastError = `El diff del agente (intento ${attempt}) no aplicó:\n${applyAttempt.error}`;
            continue;
          }
        }

        const candidateDiff = extractWorkingTreeDiff(checkoutDir);
        const candidateAudit = auditDiff(candidateDiff, config.auditPolicy);
        if (!candidateAudit.passed) {
          lastError = `El parche del agente (intento ${attempt}) fue bloqueado por auditoría:\n${candidateAudit.findings
            .filter((f) => f.severity === "violation")
            .map((f) => `- [${f.rule}] ${f.file}: ${f.detail}`)
            .join("\n")}`;
          continue;
        }

        if (opts.runTestCommand) {
          const testRes = runOptionalVerification(checkoutDir, opts.runTestCommand);
          if (!testRes.ok) {
            lastError = `El parche del agente (intento ${attempt}) falló los tests:\n${testRes.output}`;
            continue;
          }
        }

        tierUsed = "tier2-ai-rebase";
        break;
      }
    }

    if (!tierUsed) {
      return {
        status: "blocked",
        modId: config.id,
        upstreamRepo: config.upstream.repo,
        targetTag,
        targetSha,
        tierUsed: null,
        aiAttempts,
        estimatedCostUsd,
        audit: null,
        checkoutDir: opts.checkoutOutDir ? checkoutDir : null,
        reason: lastError || "No se pudo aplicar ni rebasar el parche.",
      };
    }

    const finalDiff = extractWorkingTreeDiff(checkoutDir);
    const audit = auditDiff(finalDiff, config.auditPolicy);

    if (!audit.passed) {
      return {
        status: "blocked",
        modId: config.id,
        upstreamRepo: config.upstream.repo,
        targetTag,
        targetSha,
        tierUsed,
        aiAttempts,
        estimatedCostUsd,
        audit,
        checkoutDir: opts.checkoutOutDir ? checkoutDir : null,
        reason: `Auditoría de seguridad bloqueó el parche: ${audit.humanSummary}`,
      };
    }

    if (!opts.dryRun) {
      if (tierUsed !== "tier1-git-apply") {
        saveModPatch(modDir, finalDiff);
      }
      const nextState: ModState = {
        ...prevState,
        lastVerifiedTag: targetTag,
        lastVerifiedSha: targetSha,
        lastSyncAt: new Date().toISOString(),
        lastSyncTier: tierUsed,
        lastAuditPassed: audit.passed,
        lastAuditSummary: audit.humanSummary,
      };
      saveModState(modDir, nextState);
    }

    return {
      status: "green",
      modId: config.id,
      upstreamRepo: config.upstream.repo,
      targetTag,
      targetSha,
      tierUsed,
      aiAttempts,
      estimatedCostUsd,
      audit,
      checkoutDir: opts.checkoutOutDir ? checkoutDir : null,
      reason: `Luz verde en ${targetTag} usando ${tierUsed} (${audit.humanSummary})`,
    };
  } finally {
    fs.rmSync(tempPatchFile, { force: true });
    if (!opts.checkoutOutDir) {
      fs.rmSync(checkoutDir, { recursive: true, force: true });
    }
    if (
      ownsTempWorkRoot &&
      (!opts.checkoutOutDir || !isSubpathOrSame(workRoot, checkoutDir))
    ) {
      fs.rmSync(workRoot, { recursive: true, force: true });
    }
  }
}

export interface CreateModOptions {
  repo: string;
  name: string;
  featurePrompt: string;
  modId?: string;
  outDir?: string;
  modsRoot?: string;
  platforms?: TargetPlatform[];
  targetTag?: string;
  upstreamUrlOverride?: string;
  workRoot?: string;
  inspectRepoFn?: (repo: string) => Promise<CompatibilityReport>;
  agent?: AgentAdapter;
  runTestCommand?: string;
  scaffoldOnly?: boolean;
  overwrite?: boolean;
  signal?: AbortSignal;
  onStage?: (stage: "cloning" | "writing" | "checking", attempt?: number) => void;
}

export interface CreateModResult {
  status: "green" | "scaffolded" | "blocked";
  modId: string;
  modDir: string | null;
  upstreamRepo: string;
  targetTag: string | null;
  targetSha: string | null;
  aiAttempts: number;
  estimatedCostUsd: number;
  audit: AuditReport | null;
  reason: string;
}

function slugifyId(raw: string): string {
  return (
    raw
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "custom-mod"
  );
}

function normalizeUpstreamSlug(raw: string): string | null {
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

function defaultPlatformSpec(
  platform: TargetPlatform,
  modId: string,
  repoName: string,
  language: string | null,
): PlatformBuildSpec {
  const lang = (language ?? "").toLowerCase();
  const ext = platform === "windows-x64" ? ".exe" : platform === "android-arm64" ? ".apk" : "";
  if (lang === "rust") {
    return {
      testCommand: "cargo test --locked --release",
      buildCommand: "cargo build --locked --release",
      artifactPath: `target/release/${repoName}${platform === "windows-x64" ? ".exe" : ""}`,
      outputNamePattern: `${modId}-{version}-${platform}${ext}`,
    };
  }
  return {
    artifactPath: `dist/${repoName}${ext}`,
    outputNamePattern: `${modId}-{version}-${platform}${ext}`,
  };
}

function buildInitialSpecMarkdown(opts: {
  name: string;
  upstreamRepo: string;
  featurePrompt: string;
}): string {
  return [
    `# Mod: ${opts.name}`,
    "",
    "## Upstream",
    `- **Repositorio:** \`${opts.upstreamRepo}\``,
    "",
    "## Objetivo funcional",
    opts.featurePrompt.trim(),
    "",
    "## Restricciones técnicas y de seguridad (obligatorias)",
    "1. **Cero dependencias nuevas:** NO modificar manifiestos ni lockfiles (`Cargo.toml`, `Cargo.lock`, `package.json`, `go.mod`, etc.).",
    "2. **Sin efectos laterales peligrosos:** NO añadir llamadas de red, creación de procesos (`Command::new` / `child_process`) ni bloques `unsafe`.",
    "3. **Sin tocar scripts de build/CI:** NO modificar `build.rs`, `.github/`, `Makefile` ni `CMakeLists.txt`.",
    "4. **Tests de regresión incluidos:** Incluir pruebas unitarias que fallen si una actualización futura de upstream rompe silenciosamente el comportamiento.",
    "",
  ].join("\n");
}

export async function createMod(opts: CreateModOptions): Promise<CreateModResult> {
  const cleanRepo = normalizeUpstreamSlug(opts.repo);
  if (!cleanRepo) {
    throw new Error("Repositorio inválido. Usa formato owner/repo o URL de GitHub.");
  }
  if (!opts.name || opts.name.trim().length < 2) {
    throw new Error("Indica un nombre para el mod (--name).");
  }
  if (!opts.featurePrompt || opts.featurePrompt.trim().length < 10) {
    throw new Error("Describe la función del mod con al menos 10 caracteres (--prompt).");
  }

  const inspectFn = opts.inspectRepoFn ?? inspectRepository;
  const report = await inspectFn(cleanRepo);
  const repoShort = cleanRepo.split("/")[1] ?? "app";
  const featureSlug = slugifyId(opts.name);
  const modId = opts.modId ? slugifyId(opts.modId) : slugifyId(`${repoShort}-${featureSlug}`);

  if (report.grade === "red") {
    return {
      status: "blocked",
      modId,
      modDir: null,
      upstreamRepo: cleanRepo,
      targetTag: report.latestDetectedVersion,
      targetSha: null,
      aiAttempts: 0,
      estimatedCostUsd: 0,
      audit: null,
      reason: `Repositorio marcado 🔴 INCOMPATIBLE: ${report.notes.join(" ")}`,
    };
  }

  const modsRoot = path.resolve(opts.modsRoot ?? path.join(process.cwd(), "mods"));
  const modDir = opts.outDir
    ? path.resolve(opts.outDir)
    : path.join(modsRoot, cleanRepo.replace("/", "-"), featureSlug);

  if (fs.existsSync(path.join(modDir, "mod.yaml")) && !opts.overwrite) {
    throw new Error(
      `Ya existe un mod en ${modDir}. Usa --overwrite o elige otro --out-dir / --name.`,
    );
  }

  const validPlatforms: TargetPlatform[] = ["windows-x64", "linux-x64", "android-arm64"];
  const requestedPlatforms = (
    opts.platforms && opts.platforms.length > 0
      ? opts.platforms
      : report.detectedPlatforms.filter((p): p is TargetPlatform =>
          (validPlatforms as string[]).includes(p),
        )
  );
  const chosenPlatforms: TargetPlatform[] =
    requestedPlatforms.length > 0 ? requestedPlatforms : ["windows-x64"];

  const platformsMap: Partial<Record<TargetPlatform, PlatformBuildSpec>> = {};
  for (const p of chosenPlatforms) {
    platformsMap[p] = defaultPlatformSpec(p, modId, repoShort, report.language);
  }

  const config: ModConfig = {
    schemaVersion: 1,
    id: modId,
    name: opts.name.trim(),
    description: opts.featurePrompt.trim(),
    upstream: {
      repo: cleanRepo,
      strategy: report.recommendedStrategy,
      ...(report.recommendedTagPattern ? { tagPattern: report.recommendedTagPattern } : {}),
      ignorePrereleases: true,
      fallbackBranch: report.defaultBranch || "main",
    },
    platforms: platformsMap,
    auditPolicy: { ...DEFAULT_AUDIT_POLICY },
    budget: { ...DEFAULT_BUDGET },
  };

  const specMarkdown = buildInitialSpecMarkdown({
    name: config.name,
    upstreamRepo: cleanRepo,
    featurePrompt: opts.featurePrompt,
  });

  const targetTag = opts.targetTag ?? report.latestDetectedVersion ?? report.defaultBranch;

  if (opts.scaffoldOnly) {
    fs.mkdirSync(modDir, { recursive: true });
    fs.writeFileSync(path.join(modDir, "mod.yaml"), YAML.stringify(config), "utf8");
    fs.writeFileSync(path.join(modDir, "spec.md"), specMarkdown, "utf8");
    saveModState(modDir, {
      lastVerifiedTag: null,
      lastVerifiedSha: null,
      lastSyncAt: null,
      lastSyncTier: null,
      lastAuditPassed: null,
      lastAuditSummary: null,
    });
    return {
      status: "scaffolded",
      modId,
      modDir,
      upstreamRepo: cleanRepo,
      targetTag,
      targetSha: null,
      aiAttempts: 0,
      estimatedCostUsd: 0,
      audit: null,
      reason: `Scaffold creado en ${modDir} (mod.yaml + spec.md). Añade patch.diff o ejecuta create con --agent.`,
    };
  }

  const agent = opts.agent ?? new NullAgentAdapter();
  if (agent.name === "none" || typeof agent.createPatch !== "function") {
    return {
      status: "blocked",
      modId,
      modDir: null,
      upstreamRepo: cleanRepo,
      targetTag,
      targetSha: null,
      aiAttempts: 0,
      estimatedCostUsd: 0,
      audit: null,
      reason:
        "Se requiere un agente con soporte de creación (--agent local-cli o --agent openrouter), o pasa --scaffold-only.",
    };
  }

  const ownsTempWorkRoot = !opts.workRoot;
  const workRoot = opts.workRoot
    ? path.resolve(opts.workRoot)
    : fs.mkdtempSync(path.join(os.tmpdir(), "forgeware-work-"));
  const safeTag = targetTag.replace(/[^a-zA-Z0-9._-]/g, "_");
  const checkoutDir = path.join(workRoot, `create-${modId}-${safeTag}`);
  const tempPatchFile = path.join(workRoot, `create-${modId}-${safeTag}.patch`);
  fs.mkdirSync(workRoot, { recursive: true });

  const envUpstreamRoot = process.env.PATCHFORGE_LOCAL_UPSTREAM_ROOT;
  const repoUrl =
    opts.upstreamUrlOverride ??
    (envUpstreamRoot
      ? path.join(envUpstreamRoot, ...cleanRepo.split("/"))
      : `https://github.com/${cleanRepo}.git`);

  let targetSha = "";
  let aiAttempts = 0;
  let estimatedCostUsd = 0;
  let lastError = "";
  let verifiedDiff: string | null = null;
  let verifiedAudit: AuditReport | null = null;

  try {
    opts.onStage?.("cloning");
    targetSha = (await cloneUpstreamAtRef(repoUrl, targetTag, checkoutDir, opts.signal)).sha;
    for (let attempt = 1; attempt <= config.budget.maxAttempts; attempt++) {
      if (estimatedCostUsd >= config.budget.maxEstimatedCostUsd) {
        lastError = `Circuit breaker activado: coste estimado ($${estimatedCostUsd.toFixed(4)}) alcanzó el tope ($${config.budget.maxEstimatedCostUsd}).`;
        break;
      }

      if (opts.signal?.aborted) {
        lastError = "Build cancelled.";
        break;
      }

      aiAttempts = attempt;
      resetWorkingTree(checkoutDir);
      opts.onStage?.("writing", attempt);

      let aiResult;
      try {
        aiResult = await agent.createPatch({
          checkoutDir,
          upstreamRepo: cleanRepo,
          targetTag,
          modName: config.name,
          specMarkdown,
          failureOutput: lastError,
          attempt,
          maxAttempts: config.budget.maxAttempts,
        });
      } catch (err) {
        lastError = `Agente falló en intento ${attempt}: ${err instanceof Error ? err.message : String(err)}`;
        continue;
      }

      estimatedCostUsd = Number((estimatedCostUsd + aiResult.estimatedCostUsd).toFixed(4));

      if (!aiResult.editedInPlace) {
        if (!aiResult.patchDiff) {
          lastError = `Agente no devolvió diff en intento ${attempt}.`;
          continue;
        }
        fs.writeFileSync(tempPatchFile, aiResult.patchDiff, "utf8");
        const applyRes = tryGitApply(checkoutDir, tempPatchFile, false);
        if (!applyRes.ok) {
          lastError = `El diff generado (intento ${attempt}) no aplicó con git apply:\n${applyRes.error}`;
          continue;
        }
      }

      opts.onStage?.("checking", attempt);
      const candidateDiff = extractWorkingTreeDiff(checkoutDir);
      const candidateAudit = auditDiff(candidateDiff, config.auditPolicy);
      if (!candidateAudit.passed) {
        lastError = `El parche generado (intento ${attempt}) fue bloqueado por auditoría:\n${candidateAudit.findings
          .filter((f) => f.severity === "violation")
          .map((f) => `- [${f.rule}] ${f.file}: ${f.detail}`)
          .join("\n")}`;
        continue;
      }

      if (opts.runTestCommand) {
        const testRes = runOptionalVerification(checkoutDir, opts.runTestCommand);
        if (!testRes.ok) {
          lastError = `El parche generado (intento ${attempt}) falló la verificación (${opts.runTestCommand}):\n${testRes.output}`;
          continue;
        }
      }

      // Round-trip check: ensure extracted diff applies cleanly on a reset tree
      resetWorkingTree(checkoutDir);
      fs.writeFileSync(tempPatchFile, candidateDiff, "utf8");
      const roundTrip = tryGitApply(checkoutDir, tempPatchFile, false);
      if (!roundTrip.ok) {
        lastError = `El diff extraído no aplicó en round-trip limpio:\n${roundTrip.error}`;
        continue;
      }

      verifiedDiff = candidateDiff;
      verifiedAudit = candidateAudit;
      break;
    }
  } finally {
    fs.rmSync(tempPatchFile, { force: true });
    fs.rmSync(checkoutDir, { recursive: true, force: true });
    if (ownsTempWorkRoot) {
      fs.rmSync(workRoot, { recursive: true, force: true });
    }
  }

  if (!verifiedDiff || !verifiedAudit) {
    return {
      status: "blocked",
      modId,
      modDir: null,
      upstreamRepo: cleanRepo,
      targetTag,
      targetSha,
      aiAttempts,
      estimatedCostUsd,
      audit: null,
      reason: lastError || "No se pudo generar un parche válido para el nuevo mod.",
    };
  }

  // Lock allowedPaths to the exact files touched by the verified initial patch
  config.auditPolicy = {
    ...config.auditPolicy,
    allowedPaths: verifiedAudit.filesTouched,
  };

  fs.mkdirSync(modDir, { recursive: true });
  fs.writeFileSync(path.join(modDir, "mod.yaml"), YAML.stringify(config), "utf8");
  fs.writeFileSync(path.join(modDir, "spec.md"), specMarkdown, "utf8");
  saveModPatch(modDir, verifiedDiff);
  saveModState(modDir, {
    lastVerifiedTag: targetTag,
    lastVerifiedSha: targetSha,
    lastSyncAt: new Date().toISOString(),
    lastSyncTier: "tier1-git-apply",
    lastAuditPassed: true,
    lastAuditSummary: verifiedAudit.humanSummary,
  });

  return {
    status: "green",
    modId,
    modDir,
    upstreamRepo: cleanRepo,
    targetTag,
    targetSha,
    aiAttempts,
    estimatedCostUsd,
    audit: verifiedAudit,
    reason: `Mod creado y verificado en ${modDir} sobre ${targetTag} (${verifiedAudit.humanSummary})`,
  };
}
