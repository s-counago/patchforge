import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

export type UpdateStrategy = "releases" | "tags" | "branch";
export type TargetPlatform = "windows-x64" | "linux-x64" | "android-arm64";

export interface AuditPolicy {
  allowNetworkCalls: boolean;
  allowProcessSpawn: boolean;
  allowUnsafeCode: boolean;
  allowDependencyChanges: boolean;
  allowBuildScriptChanges: boolean;
  allowedPaths?: string[];
}

export interface RebaseBudget {
  maxAttempts: number;
  maxEstimatedCostUsd: number;
}

export interface PlatformBuildSpec {
  workflow?: string;
  testCommand?: string;
  buildCommand?: string;
  artifactPath: string;
  outputNamePattern: string;
}

export interface ModConfig {
  schemaVersion: 1;
  id: string;
  name: string;
  description: string;
  /** Translations shown on the site. The main name and description are in English. */
  i18n?: { es?: { name: string; description: string } };
  upstream: {
    repo: string; // e.g. "anomalyco/hex"
    strategy: UpdateStrategy;
    tagPattern?: string; // regex string, e.g. "^v\\d+\\.\\d+\\.\\d+$"
    ignorePrereleases: boolean;
    fallbackBranch: string;
  };
  platforms: Partial<Record<TargetPlatform, PlatformBuildSpec>>;
  auditPolicy: AuditPolicy;
  budget: RebaseBudget;
}

export interface ModState {
  lastVerifiedTag: string | null;
  lastVerifiedSha: string | null;
  lastSyncAt: string | null;
  lastSyncTier: "tier1-git-apply" | "tier1-3way" | "tier2-ai-rebase" | null;
  lastAuditPassed: boolean | null;
  lastAuditSummary: string | null;
}

export const DEFAULT_AUDIT_POLICY: AuditPolicy = {
  allowNetworkCalls: false,
  allowProcessSpawn: false,
  allowUnsafeCode: false,
  allowDependencyChanges: false,
  allowBuildScriptChanges: false,
};

export const DEFAULT_BUDGET: RebaseBudget = {
  maxAttempts: 3,
  maxEstimatedCostUsd: 0.5,
};

export function validateModConfig(raw: unknown): ModConfig {
  if (!raw || typeof raw !== "object") {
    throw new Error("mod.yaml must be a YAML object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new Error(`Unsupported schemaVersion: ${String(obj.schemaVersion)} (expected 1)`);
  }
  if (typeof obj.id !== "string" || !/^[a-z0-9-]+$/.test(obj.id)) {
    throw new Error(`Invalid mod id: ${String(obj.id)} (use lowercase letters, digits, hyphens)`);
  }
  if (typeof obj.name !== "string" || obj.name.trim().length === 0) {
    throw new Error("mod.yaml requires a non-empty name");
  }
  if (typeof obj.description !== "string") {
    throw new Error("mod.yaml requires a description");
  }
  const upstream = obj.upstream as Record<string, unknown> | undefined;
  if (!upstream || typeof upstream.repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(upstream.repo)) {
    throw new Error(`Invalid upstream.repo: ${String(upstream?.repo)} (expected owner/repo)`);
  }
  const strategy = upstream.strategy;
  if (strategy !== "releases" && strategy !== "tags" && strategy !== "branch") {
    throw new Error(`Invalid upstream.strategy: ${String(strategy)}`);
  }
  if (upstream.tagPattern !== undefined) {
    if (typeof upstream.tagPattern !== "string") {
      throw new Error("upstream.tagPattern must be a regex string");
    }
    // Validate regex syntax eagerly
    new RegExp(upstream.tagPattern);
  }

  const auditPolicy: AuditPolicy = {
    ...DEFAULT_AUDIT_POLICY,
    ...((obj.auditPolicy as Partial<AuditPolicy> | undefined) ?? {}),
  };

  const budget: RebaseBudget = {
    ...DEFAULT_BUDGET,
    ...((obj.budget as Partial<RebaseBudget> | undefined) ?? {}),
  };
  if (budget.maxAttempts < 1 || budget.maxAttempts > 10) {
    throw new Error("budget.maxAttempts must be between 1 and 10");
  }
  if (budget.maxEstimatedCostUsd <= 0 || budget.maxEstimatedCostUsd > 20) {
    throw new Error("budget.maxEstimatedCostUsd must be between 0 and 20");
  }

  const rawEs = (obj.i18n as { es?: { name?: unknown; description?: unknown } } | undefined)?.es;
  const es =
    typeof rawEs?.name === "string" && typeof rawEs.description === "string"
      ? { name: rawEs.name.trim(), description: rawEs.description.trim() }
      : undefined;

  return {
    schemaVersion: 1,
    id: obj.id,
    name: obj.name,
    description: obj.description.trim(),
    ...(es ? { i18n: { es } } : {}),
    upstream: {
      repo: upstream.repo,
      strategy,
      tagPattern: upstream.tagPattern as string | undefined,
      ignorePrereleases: upstream.ignorePrereleases !== false,
      fallbackBranch: typeof upstream.fallbackBranch === "string" ? upstream.fallbackBranch : "main",
    },
    platforms: (obj.platforms as Partial<Record<TargetPlatform, PlatformBuildSpec>>) ?? {},
    auditPolicy,
    budget,
  };
}

export function loadModConfig(modDir: string): ModConfig {
  const filePath = path.join(modDir, "mod.yaml");
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing mod.yaml in ${modDir}`);
  }
  const parsed = YAML.parse(fs.readFileSync(filePath, "utf8"));
  return validateModConfig(parsed);
}

export function loadModSpec(modDir: string): string {
  const filePath = path.join(modDir, "spec.md");
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing spec.md in ${modDir}`);
  }
  return fs.readFileSync(filePath, "utf8");
}

export function loadModPatch(modDir: string): string {
  const filePath = path.join(modDir, "patch.diff");
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing patch.diff in ${modDir}`);
  }
  return fs.readFileSync(filePath, "utf8");
}

export function saveModPatch(modDir: string, diffText: string): void {
  fs.writeFileSync(path.join(modDir, "patch.diff"), diffText, "utf8");
}

export function loadModState(modDir: string): ModState {
  const filePath = path.join(modDir, "state.json");
  if (!fs.existsSync(filePath)) {
    return {
      lastVerifiedTag: null,
      lastVerifiedSha: null,
      lastSyncAt: null,
      lastSyncTier: null,
      lastAuditPassed: null,
      lastAuditSummary: null,
    };
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as ModState;
}

export function saveModState(modDir: string, state: ModState): void {
  fs.writeFileSync(path.join(modDir, "state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}
