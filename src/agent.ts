import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface RebaseContext {
  checkoutDir: string;
  upstreamRepo: string;
  targetTag: string;
  specMarkdown: string;
  previousPatch: string;
  failureOutput: string;
  attempt: number;
  maxAttempts: number;
}

export interface CreateContext {
  checkoutDir: string;
  upstreamRepo: string;
  targetTag: string;
  modName: string;
  specMarkdown: string;
  failureOutput: string;
  attempt: number;
  maxAttempts: number;
}

export interface RebaseAttemptResult {
  /** Either a unified diff returned by the LLM or null if the adapter edited files directly in checkoutDir. */
  patchDiff: string | null;
  editedInPlace: boolean;
  estimatedCostUsd: number;
  summary: string;
}

export interface AgentAdapter {
  readonly name: string;
  rebasePatch(ctx: RebaseContext): Promise<RebaseAttemptResult>;
  createPatch?(ctx: CreateContext): Promise<RebaseAttemptResult>;
}

export class NullAgentAdapter implements AgentAdapter {
  readonly name = "none";
  async rebasePatch(): Promise<RebaseAttemptResult> {
    throw new Error(
      "Tier 1 (git apply) falló y no hay agente configurado (--agent openrouter o --agent local-cli).",
    );
  }
  async createPatch(): Promise<RebaseAttemptResult> {
    throw new Error(
      "Para generar el primer parche de un mod necesitas --agent local-cli o --agent openrouter (o usa --scaffold-only).",
    );
  }
}

function buildRebasePrompt(ctx: RebaseContext): string {
  return [
    `You are maintaining a living open-source mod on ${ctx.upstreamRepo} at tag ${ctx.targetTag}.`,
    `Attempt ${ctx.attempt}/${ctx.maxAttempts}.`,
    "",
    "## Mod Specification (spec.md)",
    ctx.specMarkdown.trim(),
    "",
    "## Previous Patch That Failed To Apply Cleanly",
    "```diff",
    ctx.previousPatch.trim(),
    "```",
    "",
    "## Failure / Conflict Output",
    "```text",
    ctx.failureOutput.trim().slice(0, 4000),
    "```",
    "",
    "## Strict Rules",
    "- Preserve the exact behavior and regression tests described in spec.md.",
    "- Do NOT add external dependencies (Cargo.toml / package.json) unless explicitly required.",
    "- Do NOT add network calls, process spawns, or unsafe code.",
    "- Keep the diff minimal and clean.",
  ].join("\n");
}

function buildCreatePrompt(ctx: CreateContext): string {
  const parts = [
    `You are creating a brand-new living open-source mod ("${ctx.modName}") on ${ctx.upstreamRepo} at tag/ref ${ctx.targetTag}.`,
    `Attempt ${ctx.attempt}/${ctx.maxAttempts}.`,
    "",
    "## Mod Specification (spec.md)",
    ctx.specMarkdown.trim(),
  ];

  if (ctx.failureOutput.trim().length > 0) {
    parts.push(
      "",
      "## Previous Attempt Failure (Audit or Test Output — FIX THIS)",
      "```text",
      ctx.failureOutput.trim().slice(0, 4000),
      "```",
    );
  }

  parts.push(
    "",
    "## Strict Rules",
    "- Implement the exact behavior requested in spec.md cleanly and minimally.",
    "- Include unit/regression test(s) where the project's test setup allows, so future upstream releases cannot silently break the feature.",
    "- Do NOT modify dependency manifests or lockfiles (Cargo.toml, Cargo.lock, package.json, go.mod, etc.).",
    "- Do NOT modify build scripts or CI workflows (build.rs, .github/, Makefile, CMakeLists.txt).",
    "- Do NOT add network calls, OS process spawns, or unsafe code.",
  );

  return parts.join("\n");
}

function collectRepoContextForCreate(checkoutDir: string): string {
  const ignoredDirs = new Set([".git", "node_modules", "target", "dist", "build", ".next", "vendor"]);
  const fileList: string[] = [];

  const walk = (dir: string): void => {
    if (fileList.length >= 140) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (fileList.length >= 140) break;
      if (entry.name.startsWith(".") && entry.name !== ".cargo") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name)) walk(full);
      } else if (entry.isFile()) {
        fileList.push(path.relative(checkoutDir, full).replace(/\\/g, "/"));
      }
    }
  };
  walk(checkoutDir);

  const keyCandidates = [
    "Cargo.toml",
    "package.json",
    "clippy.toml",
    "src/lib.rs",
    "src/main.rs",
    "src/index.ts",
    "src/main.ts",
  ];
  const snippets: string[] = [
    "### Repository file tree (sample)",
    "```text",
    fileList.join("\n"),
    "```",
  ];
  for (const rel of keyCandidates) {
    const abs = path.join(checkoutDir, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const content = fs.readFileSync(abs, "utf8").slice(0, 6000);
      snippets.push(`### File: ${rel}\n\`\`\`\n${content}\n\`\`\``);
    }
  }
  return snippets.join("\n\n");
}

function extractDiffBlock(text: string): string {
  const fenced = /```diff\r?\n([\s\S]*?)```/m.exec(text);
  if (fenced?.[1]) return `${fenced[1].trim()}\n`;
  const idx = text.indexOf("diff --git ");
  if (idx >= 0) return `${text.slice(idx).trim()}\n`;
  throw new Error("El modelo no devolvió un bloque unified diff válido.");
}

/**
 * ToS-compliant cloud adapter using OpenRouter (OAuth/credits) or any OpenAI-compatible API endpoint.
 */
export class OpenRouterAdapter implements AgentAdapter {
  readonly name = "openrouter";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;

  constructor(opts?: { apiKey?: string; baseUrl?: string; model?: string }) {
    const apiKey = opts?.apiKey ?? process.env.PATCHFORGE_AI_API_KEY ?? process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      throw new Error("Falta PATCHFORGE_AI_API_KEY o OPENROUTER_API_KEY para usar el agente OpenRouter.");
    }
    this.apiKey = apiKey;
    this.baseUrl = (
      opts?.baseUrl ??
      process.env.PATCHFORGE_AI_BASE_URL ??
      "https://openrouter.ai/api/v1"
    ).replace(/\/$/, "");
    this.model = opts?.model ?? process.env.PATCHFORGE_AI_MODEL ?? "anthropic/claude-sonnet-4";
  }

  async rebasePatch(ctx: RebaseContext): Promise<RebaseAttemptResult> {
    // Include snippets of files mentioned in the previous diff so the LLM has real context.
    const touchedFiles = [...ctx.previousPatch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map(
      (m) => m[2]!,
    );
    const fileContexts: string[] = [];
    for (const relPath of touchedFiles) {
      const absPath = path.join(ctx.checkoutDir, relPath);
      if (fs.existsSync(absPath)) {
        const content = fs.readFileSync(absPath, "utf8");
        fileContexts.push(
          `### Current upstream file: ${relPath}\n\`\`\`\n${content.slice(0, 12000)}\n\`\`\``,
        );
      }
    }

    const prompt = [
      buildRebasePrompt(ctx),
      "",
      ...fileContexts,
      "",
      "Return ONLY a single ```diff ... ``` unified git patch that applies cleanly with `git apply`.",
    ].join("\n");

    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
        "HTTP-Referer": "https://patchforge.local",
        "X-Title": "PatchForge Living Patches",
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0.1,
        messages: [
          {
            role: "system",
            content:
              "You are a careful systems engineer rebasing a minimal open-source patch. Always respond with a valid unified git diff.",
          },
          { role: "user", content: prompt },
        ],
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`AI API error ${response.status}: ${errText.slice(0, 300)}`);
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = payload.choices?.[0]?.message?.content ?? "";
    const diff = extractDiffBlock(content);

    // Conservative cost estimate when provider doesn't return exact USD cost
    const promptTokens = payload.usage?.prompt_tokens ?? 4000;
    const completionTokens = payload.usage?.completion_tokens ?? 1500;
    const estimatedCostUsd = Number(
      ((promptTokens / 1_000_000) * 3 + (completionTokens / 1_000_000) * 15).toFixed(4),
    );

    return {
      patchDiff: diff,
      editedInPlace: false,
      estimatedCostUsd,
      summary: `OpenRouter (${this.model}) generó un parche actualizado (~$${estimatedCostUsd}).`,
    };
  }

  async createPatch(ctx: CreateContext): Promise<RebaseAttemptResult> {
    const prompt = [
      buildCreatePrompt(ctx),
      "",
      collectRepoContextForCreate(ctx.checkoutDir),
      "",
      "Return ONLY a single ```diff ... ``` unified git patch (`diff --git a/... b/...`) that applies cleanly with `git apply`.",
    ].join("\n");

    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
        "HTTP-Referer": "https://patchforge.local",
        "X-Title": "PatchForge Living Patches",
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0.1,
        messages: [
          {
            role: "system",
            content:
              "You are a careful systems engineer creating a minimal, audited open-source patch. Always respond with a valid unified git diff.",
          },
          { role: "user", content: prompt },
        ],
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`AI API error ${response.status}: ${errText.slice(0, 300)}`);
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = payload.choices?.[0]?.message?.content ?? "";
    const diff = extractDiffBlock(content);

    const promptTokens = payload.usage?.prompt_tokens ?? 5000;
    const completionTokens = payload.usage?.completion_tokens ?? 2000;
    const estimatedCostUsd = Number(
      ((promptTokens / 1_000_000) * 3 + (completionTokens / 1_000_000) * 15).toFixed(4),
    );

    return {
      patchDiff: diff,
      editedInPlace: false,
      estimatedCostUsd,
      summary: `OpenRouter (${this.model}) creó el primer parche del mod (~$${estimatedCostUsd}).`,
    };
  }
}

export const ALLOWED_LOCAL_CLIS = ["claude", "codex", "gemini"] as const;
export type AllowedLocalCli = (typeof ALLOWED_LOCAL_CLIS)[number];

export function validateLocalCli(raw: string | undefined | null): AllowedLocalCli {
  const cleaned = (raw ?? "claude").trim();
  if ((ALLOWED_LOCAL_CLIS as readonly string[]).includes(cleaned)) {
    return cleaned as AllowedLocalCli;
  }
  throw new Error(
    `CLI local no permitido: "${cleaned}". Solo se admiten: ${ALLOWED_LOCAL_CLIS.join(", ")}.`,
  );
}

/**
 * ToS-compliant local CLI adapter: runs the user's own installed CLI (claude, codex, gemini)
 * directly on their machine using their own subscription, editing the sandbox checkout in place.
 */
export class LocalCliAdapter implements AgentAdapter {
  readonly name: string;
  private readonly command: AllowedLocalCli;
  private readonly argsTemplate: string[];

  constructor(opts?: { command?: string; argsTemplate?: string[] }) {
    this.command = validateLocalCli(opts?.command ?? process.env.PATCHFORGE_LOCAL_CLI ?? "claude");
    this.argsTemplate = opts?.argsTemplate ?? ["-p", "{PROMPT}"];
    this.name = `local-cli:${this.command}`;
  }

  async rebasePatch(ctx: RebaseContext): Promise<RebaseAttemptResult> {
    const prompt = [
      buildRebasePrompt(ctx),
      "",
      "Edit the files directly in this repository working tree so the mod works cleanly on this version.",
      "Do NOT commit your changes; leave them in the working tree so PatchForge can extract `git diff`.",
    ].join("\n");

    const args = this.argsTemplate.map((arg) => (arg === "{PROMPT}" ? prompt : arg));
    execFileSync(this.command, args, {
      cwd: ctx.checkoutDir,
      stdio: "inherit",
      timeout: 5 * 60 * 1000,
    });

    return {
      patchDiff: null,
      editedInPlace: true,
      estimatedCostUsd: 0,
      summary: `CLI local (${this.command}) actualizó los archivos del mod en el sandbox.`,
    };
  }

  async createPatch(ctx: CreateContext): Promise<RebaseAttemptResult> {
    const prompt = [
      buildCreatePrompt(ctx),
      "",
      "Explore this repository and edit/create the necessary source files directly in the working tree.",
      "Do NOT commit your changes; leave them uncommitted in the working tree so PatchForge can extract and audit `git diff`.",
    ].join("\n");

    const args = this.argsTemplate.map((arg) => (arg === "{PROMPT}" ? prompt : arg));
    execFileSync(this.command, args, {
      cwd: ctx.checkoutDir,
      stdio: "inherit",
      timeout: 8 * 60 * 1000,
    });

    return {
      patchDiff: null,
      editedInPlace: true,
      estimatedCostUsd: 0,
      summary: `CLI local (${this.command}) creó el primer parche del mod en el sandbox.`,
    };
  }
}
