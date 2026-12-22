import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { auditDiff, type AuditReport } from "./auditor.ts";
import {
  loadModConfig,
  loadModPatch,
  loadModSpec,
  loadModState,
  type ModConfig,
  type ModState,
} from "./schema.ts";

export type SubmitMode = "auto" | "http" | "gh-pr";

export interface SubmissionBundle {
  schemaVersion: 1;
  modId: string;
  relativeModPath: string; // e.g. "mods/anomalyco-hex/pause-audio"
  config: ModConfig;
  modYaml: string;
  specMarkdown: string;
  patchDiff: string;
  state: ModState;
  audit: AuditReport;
}

export interface SubmitModOptions {
  modDir: string;
  mode?: SubmitMode;
  serverUrl?: string;
  forgeRepo?: string;
  dryRun?: boolean;
  /** Optional fetch override for tests. */
  fetchFn?: typeof fetch;
  /** Optional gh CLI runner override for tests. */
  runGhFn?: (args: string[], input?: string) => string;
}

export interface SubmitModResult {
  status: "submitted" | "ready" | "blocked";
  method: "http" | "gh-pr" | "dry-run" | null;
  modId: string;
  relativeModPath: string;
  submissionId: string | null;
  /** The site page where the author signs in and confirms. Nothing is sent until then. */
  confirmUrl?: string | null;
  prUrl: string | null;
  issueUrl: string | null;
  serverUrl: string | null;
  forgeRepo: string;
  audit: AuditReport;
  bundle: SubmissionBundle;
  reason: string;
}

const DEFAULT_SERVER_URL = "https://forgeware.sejio.computer";
const DEFAULT_FORGE_REPO = "s-counago/patchforge";

function sanitizeSlugSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return cleaned || fallback;
}

export function deriveRelativeModPath(
  modDir: string,
  config: ModConfig,
): { upstreamSlug: string; shortSlug: string; relativeModPath: string } {
  const [rawOwner = "upstream", rawRepo = "app"] = config.upstream.repo.split("/");
  const ownerSlug = sanitizeSlugSegment(rawOwner, "upstream");
  const repoSlug = sanitizeSlugSegment(rawRepo, "app");
  const upstreamSlug = `${ownerSlug}-${repoSlug}`;

  const resolvedDir = path.resolve(modDir);
  const parentName = path.basename(path.dirname(resolvedDir)).toLowerCase();
  const baseName = path.basename(resolvedDir).toLowerCase();

  let shortSlug: string;
  if (parentName === upstreamSlug && /^[a-z0-9][a-z0-9-]*$/.test(baseName)) {
    shortSlug = baseName;
  } else {
    const repoPrefix = `${repoSlug}-`;
    shortSlug =
      config.id.startsWith(repoPrefix) && config.id.length > repoPrefix.length
        ? config.id.slice(repoPrefix.length)
        : config.id;
  }

  return {
    upstreamSlug,
    shortSlug,
    relativeModPath: `mods/${upstreamSlug}/${shortSlug}`,
  };
}

export function buildSubmissionBundle(modDir: string): SubmissionBundle {
  const resolvedModDir = path.resolve(modDir);
  const config = loadModConfig(resolvedModDir);
  const modYaml = fs.readFileSync(path.join(resolvedModDir, "mod.yaml"), "utf8");
  const specMarkdown = loadModSpec(resolvedModDir);
  const patchDiff = loadModPatch(resolvedModDir);
  const state = loadModState(resolvedModDir);
  const audit = auditDiff(patchDiff, config.auditPolicy);
  const { relativeModPath } = deriveRelativeModPath(resolvedModDir, config);

  return {
    schemaVersion: 1,
    modId: config.id,
    relativeModPath,
    config,
    modYaml,
    specMarkdown,
    patchDiff,
    state,
    audit,
  };
}

function defaultRunGh(args: string[], input?: string): string {
  return execFileSync("gh", args, {
    encoding: "utf8",
    input,
    stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
}

function isGhAuthenticated(runGh: (args: string[], input?: string) => string): boolean {
  try {
    runGh(["auth", "status"]);
    return true;
  } catch {
    return false;
  }
}

function ghApiJson<T>(
  runGh: (args: string[], input?: string) => string,
  method: "GET" | "POST" | "PATCH" | "PUT",
  endpoint: string,
  body?: Record<string, unknown>,
): T {
  const args = ["api", "-X", method, "-H", "Accept: application/vnd.github+json", endpoint];
  let input: string | undefined;
  if (body !== undefined) {
    args.push("--input", "-");
    input = JSON.stringify(body);
  }
  const raw = runGh(args, input).trim();
  return (raw ? JSON.parse(raw) : {}) as T;
}

async function submitViaHttp(opts: {
  bundle: SubmissionBundle;
  serverUrl: string;
  forgeRepo: string;
  fetchImpl: typeof fetch;
}): Promise<SubmitModResult> {
  const normalizedServer = opts.serverUrl.replace(/\/+$/, "");
  const endpoint = `${normalizedServer}/api/submissions`;

  const response = await opts.fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "forgeware-cli/0.1.0",
    },
    body: JSON.stringify(opts.bundle),
  });

  const rawText = await response.text().catch(() => "");
  let payload: Record<string, unknown> = {};
  if (rawText.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      if (!response.ok) {
        throw new Error(
          `Error al enviar mod a ${endpoint} (HTTP ${response.status}): ${rawText.slice(0, 240)}`,
        );
      }
      throw new Error(`Respuesta JSON inválida desde ${endpoint}.`);
    }
  }

  if (!response.ok || payload.ok === false) {
    const errDetail =
      (typeof payload.error === "string" && payload.error) ||
      (typeof payload.message === "string" && payload.message) ||
      rawText.slice(0, 240) ||
      `HTTP ${response.status}`;
    throw new Error(`Envío HTTP rechazado por ${endpoint} (${response.status}): ${errDetail}`);
  }

  const submissionId = typeof payload.submissionId === "string" ? payload.submissionId : null;
  const confirmUrl =
    typeof payload.confirmUrl === "string" && payload.confirmUrl.startsWith(`${normalizedServer}/submit/`)
      ? payload.confirmUrl
      : null;
  const issueUrl = typeof payload.issueUrl === "string" ? payload.issueUrl : null;
  const prUrl = typeof payload.prUrl === "string" ? payload.prUrl : null;
  const message =
    typeof payload.message === "string" && payload.message.trim().length > 0
      ? payload.message
      : `Mod ${opts.bundle.modId} enviado correctamente a ${normalizedServer}.`;

  return {
    status: "submitted",
    method: "http",
    modId: opts.bundle.modId,
    relativeModPath: opts.bundle.relativeModPath,
    submissionId,
    confirmUrl,
    prUrl,
    issueUrl,
    serverUrl: normalizedServer,
    forgeRepo: opts.forgeRepo,
    audit: opts.bundle.audit,
    bundle: opts.bundle,
    reason: message,
  };
}

async function submitViaGhPr(opts: {
  bundle: SubmissionBundle;
  forgeRepo: string;
  runGh: (args: string[], input?: string) => string;
}): Promise<SubmitModResult> {
  const { bundle, forgeRepo, runGh } = opts;
  if (!/^[^/\s]+\/[^/\s]+$/.test(forgeRepo)) {
    throw new Error(`Repositorio destino inválido: ${forgeRepo} (esperado owner/repo).`);
  }
  const [forgeOwner = "s-counago", forgeName = "patchforge"] = forgeRepo.split("/");

  const viewer = ghApiJson<{ login: string }>(runGh, "GET", "user");
  if (!viewer.login) {
    throw new Error("No se pudo obtener el usuario autenticado de GitHub CLI (gh api user).");
  }

  const repoMeta = ghApiJson<{ default_branch?: string }>(runGh, "GET", `repos/${forgeRepo}`);
  const defaultBranch = repoMeta.default_branch || "main";

  const baseRef = ghApiJson<{ object: { sha: string } }>(
    runGh,
    "GET",
    `repos/${forgeRepo}/git/ref/heads/${encodeURIComponent(defaultBranch)}`,
  );
  const baseCommitSha = baseRef.object.sha;

  const baseCommit = ghApiJson<{ tree: { sha: string } }>(
    runGh,
    "GET",
    `repos/${forgeRepo}/git/commits/${baseCommitSha}`,
  );
  const baseTreeSha = baseCommit.tree.sha;

  let pushOwner = forgeOwner;
  let pushRepo = forgeRepo;

  if (viewer.login.toLowerCase() !== forgeOwner.toLowerCase()) {
    const fork = ghApiJson<{ full_name?: string; owner?: { login?: string } }>(
      runGh,
      "POST",
      `repos/${forgeRepo}/forks`,
      {},
    );
    pushOwner = fork.owner?.login || viewer.login;
    pushRepo = fork.full_name || `${pushOwner}/${forgeName}`;

    try {
      ghApiJson(runGh, "POST", `repos/${pushRepo}/merge-upstream`, {
        branch: defaultBranch,
      });
    } catch {
      // Fresh forks are already synced or still initializing asynchronously
    }
  }

  const createBlobWithRetry = async (content: string): Promise<string> => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const created = ghApiJson<{ sha: string }>(
          runGh,
          "POST",
          `repos/${pushRepo}/git/blobs`,
          {
            content,
            encoding: "utf-8",
          },
        );
        return created.sha;
      } catch (err) {
        lastErr = err;
        if (attempt < 4) {
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  };

  const files: Array<{ path: string; content: string }> = [
    { path: `${bundle.relativeModPath}/mod.yaml`, content: bundle.modYaml },
    { path: `${bundle.relativeModPath}/spec.md`, content: bundle.specMarkdown },
    { path: `${bundle.relativeModPath}/patch.diff`, content: bundle.patchDiff },
    {
      path: `${bundle.relativeModPath}/state.json`,
      content: `${JSON.stringify(bundle.state, null, 2)}\n`,
    },
  ];

  const treeEntries: Array<{
    path: string;
    mode: "100644";
    type: "blob";
    sha: string;
  }> = [];

  for (const file of files) {
    const sha = await createBlobWithRetry(file.content);
    treeEntries.push({
      path: file.path,
      mode: "100644",
      type: "blob",
      sha,
    });
  }

  const createdTree = ghApiJson<{ sha: string }>(
    runGh,
    "POST",
    `repos/${pushRepo}/git/trees`,
    {
      base_tree: baseTreeSha,
      tree: treeEntries,
    },
  );

  const createdCommit = ghApiJson<{ sha: string }>(
    runGh,
    "POST",
    `repos/${pushRepo}/git/commits`,
    {
      message: `feat(mod): submit ${bundle.modId} for ${bundle.config.upstream.repo}`,
      tree: createdTree.sha,
      parents: [baseCommitSha],
    },
  );

  const branchName = `mod/${bundle.modId}`;
  try {
    ghApiJson(runGh, "POST", `repos/${pushRepo}/git/refs`, {
      ref: `refs/heads/${branchName}`,
      sha: createdCommit.sha,
    });
  } catch {
    ghApiJson(runGh, "PATCH", `repos/${pushRepo}/git/refs/heads/${branchName}`, {
      sha: createdCommit.sha,
      force: true,
    });
  }

  const headRef =
    pushOwner.toLowerCase() === forgeOwner.toLowerCase()
      ? branchName
      : `${pushOwner}:${branchName}`;
  const prBody = [
    `## Community Mod Submission: ${bundle.config.name}`,
    "",
    `- **Mod ID:** \`${bundle.modId}\``,
    `- **Target Path:** \`${bundle.relativeModPath}\``,
    `- **Upstream:** \`${bundle.config.upstream.repo}\` (verified tag: \`${bundle.state.lastVerifiedTag ?? "unverified"}\`)`,
    `- **Static Audit:** 🟢 ${bundle.audit.humanSummary}`,
    "",
    "Submitted via standalone `npx forgeware submit` (zero-clone Git Data API).",
  ].join("\n");

  let prUrl: string | null = null;
  let prNumber: number | null = null;
  try {
    const pr = ghApiJson<{ html_url: string; number: number }>(
      runGh,
      "POST",
      `repos/${forgeRepo}/pulls`,
      {
        title: `feat(mod): ${bundle.config.name} (${bundle.config.upstream.repo})`,
        head: headRef,
        base: defaultBranch,
        body: prBody,
      },
    );
    prUrl = pr.html_url;
    prNumber = pr.number;
  } catch (err) {
    const existing = ghApiJson<Array<{ html_url: string; number: number }>>(
      runGh,
      "GET",
      `repos/${forgeRepo}/pulls?state=open&head=${encodeURIComponent(`${pushOwner}:${branchName}`)}`,
    );
    if (existing[0]) {
      prUrl = existing[0].html_url;
      prNumber = existing[0].number;
    } else {
      throw err;
    }
  }

  return {
    status: "submitted",
    method: "gh-pr",
    modId: bundle.modId,
    relativeModPath: bundle.relativeModPath,
    submissionId: prNumber !== null ? `pr-${prNumber}` : null,
    prUrl,
    issueUrl: null,
    serverUrl: null,
    forgeRepo,
    audit: bundle.audit,
    bundle,
    reason: `Pull Request abierto en ${forgeRepo}: ${prUrl ?? headRef}`,
  };
}

export async function submitMod(opts: SubmitModOptions): Promise<SubmitModResult> {
  const mode: SubmitMode = opts.mode ?? "auto";
  const explicitServer = Boolean(
    (opts.serverUrl && opts.serverUrl.trim().length > 0) ||
      (process.env.FORGEWARE_SERVER_URL && process.env.FORGEWARE_SERVER_URL.trim().length > 0),
  );
  const resolvedServerUrl = (
    opts.serverUrl ||
    process.env.FORGEWARE_SERVER_URL ||
    DEFAULT_SERVER_URL
  )
    .trim()
    .replace(/\/+$/, "");
  const resolvedForgeRepo = (
    opts.forgeRepo ||
    process.env.PATCHFORGE_FORGE_REPO ||
    DEFAULT_FORGE_REPO
  ).trim();

  const bundle = buildSubmissionBundle(opts.modDir);

  if (!bundle.audit.passed) {
    return {
      status: "blocked",
      method: null,
      modId: bundle.modId,
      relativeModPath: bundle.relativeModPath,
      submissionId: null,
      prUrl: null,
      issueUrl: null,
      serverUrl: null,
      forgeRepo: resolvedForgeRepo,
      audit: bundle.audit,
      bundle,
      reason: `Envío bloqueado por auditoría de seguridad local: ${bundle.audit.humanSummary}`,
    };
  }

  if (opts.dryRun) {
    return {
      status: "ready",
      method: "dry-run",
      modId: bundle.modId,
      relativeModPath: bundle.relativeModPath,
      submissionId: null,
      prUrl: null,
      issueUrl: null,
      serverUrl: resolvedServerUrl,
      forgeRepo: resolvedForgeRepo,
      audit: bundle.audit,
      bundle,
      reason: `Bundle validado y auditado localmente (${bundle.relativeModPath}). Dry-run: sin llamadas de red.`,
    };
  }

  const fetchImpl = opts.fetchFn ?? fetch;
  const runGh = opts.runGhFn ?? defaultRunGh;

  if (mode === "http") {
    return submitViaHttp({
      bundle,
      serverUrl: resolvedServerUrl,
      forgeRepo: resolvedForgeRepo,
      fetchImpl,
    });
  }

  if (mode === "gh-pr") {
    if (!isGhAuthenticated(runGh)) {
      throw new Error(
        "GitHub CLI (gh) no está instalado o autenticado. Ejecuta 'gh auth login' o usa '--mode http'.",
      );
    }
    return submitViaGhPr({
      bundle,
      forgeRepo: resolvedForgeRepo,
      runGh,
    });
  }

  // mode === "auto"
  if (explicitServer) {
    return submitViaHttp({
      bundle,
      serverUrl: resolvedServerUrl,
      forgeRepo: resolvedForgeRepo,
      fetchImpl,
    });
  }

  if (isGhAuthenticated(runGh)) {
    return submitViaGhPr({
      bundle,
      forgeRepo: resolvedForgeRepo,
      runGh,
    });
  }

  return submitViaHttp({
    bundle,
    serverUrl: resolvedServerUrl,
    forgeRepo: resolvedForgeRepo,
    fetchImpl,
  });
}
