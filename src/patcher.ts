import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AgentAdapter } from "./agent.ts";
import { NullAgentAdapter } from "./agent.ts";
import { auditDiff, type AuditReport } from "./auditor.ts";
import { resolveLatestUpstreamVersion } from "./github.ts";
import {
  loadModConfig,
  loadModPatch,
  loadModSpec,
  loadModState,
  saveModPatch,
  saveModState,
  type ModConfig,
  type ModState,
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
  return execFileSync("git", args, {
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

function cloneUpstreamAtRef(
  repoUrl: string,
  ref: string,
  destDir: string,
): { sha: string } {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destDir), { recursive: true });

  execFileSync("git", ["clone", "--depth", "1", "--branch", ref, repoUrl, destDir], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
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

  const workRoot = path.resolve(opts.workRoot ?? path.join(process.cwd(), ".work"));
  const safeTag = targetTag.replace(/[^a-zA-Z0-9._-]/g, "_");
  const checkoutDir = opts.checkoutOutDir
    ? path.resolve(opts.checkoutOutDir)
    : path.join(workRoot, `${config.id}-${safeTag}`);

  const envUpstreamRoot = process.env.PATCHFORGE_LOCAL_UPSTREAM_ROOT;
  const repoUrl =
    opts.upstreamUrlOverride ??
    (envUpstreamRoot
      ? path.join(envUpstreamRoot, ...config.upstream.repo.split("/"))
      : `https://github.com/${config.upstream.repo}.git`);
  const { sha: targetSha } = cloneUpstreamAtRef(repoUrl, targetTag, checkoutDir);

  const tempPatchFile = path.join(workRoot, `${config.id}-${safeTag}.patch`);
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

  fs.rmSync(tempPatchFile, { force: true });

  if (!tierUsed) {
    if (!opts.checkoutOutDir) {
      fs.rmSync(checkoutDir, { recursive: true, force: true });
    }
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
    if (!opts.checkoutOutDir) {
      fs.rmSync(checkoutDir, { recursive: true, force: true });
    }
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

  if (!opts.checkoutOutDir) {
    fs.rmSync(checkoutDir, { recursive: true, force: true });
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
}
