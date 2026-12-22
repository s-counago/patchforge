#!/usr/bin/env node
import path from "node:path";
import { LocalCliAdapter, NullAgentAdapter, OpenRouterAdapter, type AgentAdapter } from "./agent.ts";
import { auditDiff } from "./auditor.ts";
import { inspectRepository, resolveLatestUpstreamVersion } from "./github.ts";
import { createMod, syncMod } from "./patcher.ts";
import { loadModConfig, loadModPatch, loadModState, type TargetPlatform } from "./schema.ts";
import { submitMod, type SubmitModResult, type SubmitMode } from "./submit.ts";

function printHelp(): void {
  console.log(`Forgeware — Living Open-Source Mods CLI

Uso:
  npx forgeware studio [--dir <carpeta>] [--port <n>] [--no-open]
  npx forgeware inspect <owner/repo> [--json]
  npx forgeware create <owner/repo> --name "<Nombre>" --prompt "<Función>" [--submit] [opciones]
  npx forgeware submit <mod-dir> [--mode auto|http|gh-pr] [--server <url>] [--dry-run] [--json]
  npx forgeware audit <mod-dir> [--json]
  npx forgeware check <mod-dir> [--json]
  npx forgeware sync <mod-dir> [opciones]

Opciones de create:
  --name <texto>           Nombre legible del mod (requerido)
  --prompt <texto>         Descripción detallada de la función a implementar (requerido)
  --id <mod-id>            ID explícito del mod (opcional)
  --out-dir <dir>          Carpeta destino (default: mods/<owner-repo>/<slug>)
  --platforms <lista>      Plataformas separadas por coma (ej. windows-x64,linux-x64)
  --target-tag <tag>       Forzar un tag/rama concreto
  --agent <tipo>           local-cli (default) | openrouter | none
  --local-cli <bin>        claude (default) | codex | agy | gemini
  --test-cmd <cmd>         Comando opcional de tests para validar antes de guardar
  --scaffold-only          Generar solo mod.yaml y spec.md sin invocar IA
  --overwrite              Sobrescribir si la carpeta destino ya existe
  --submit                 Auditar y enviar el mod automáticamente tras crearlo
  --mode <modo>            Transporte de envío para --submit: auto (default) | http | gh-pr
  --server <url>           URL del servidor Forgeware para envío HTTP
  --json                   Salida estructurada en JSON

Opciones de submit:
  --mode <modo>            auto (default) | http | gh-pr (PR vía GitHub API sin clonar repo)
  --server <url>           Servidor destino HTTP (default: https://forgeware.sejio.computer)
  --forge-repo <slug>      Repositorio catálogo para gh-pr (default: s-counago/patchforge)
  --dry-run                Validar y auditar el bundle localmente sin llamadas de red
  --json                   Salida estructurada en JSON

Opciones de sync:
  --target-tag <tag>       Forzar un tag/rama upstream concreto (ej. v3.8.1)
  --checkout-out <dir>     Conservar el repo parcheado en <dir> para compilarlo en CI
  --agent <tipo>           none (default) | openrouter | local-cli
  --local-cli <bin>        CLI local para --agent local-cli: claude (default) | codex | agy | gemini
  --test-cmd <cmd>         Comando opcional de verificación dentro del checkout
  --dry-run                No sobrescribe patch.diff ni state.json
  --json                   Salida estructurada en JSON (útil para GitHub Actions)
`);
}

function parseFlags(args: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = args[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

function parseSubmitMode(raw: string | boolean | undefined): SubmitMode | undefined {
  if (raw === undefined) return undefined;
  if (raw === "auto" || raw === "http" || raw === "gh-pr") {
    return raw;
  }
  throw new Error(`Modo de envío inválido: ${String(raw)} (usa auto | http | gh-pr)`);
}

function printSubmitSummary(result: SubmitModResult): void {
  const icon = result.status === "blocked" ? "🔴" : result.status === "ready" ? "🟡" : "🟢";
  console.log(`\n${icon} Submit ${result.status.toUpperCase()} — ${result.modId}`);
  console.log(`  Ruta catálogo: ${result.relativeModPath}`);
  console.log(`  Método:        ${result.method ?? "bloqueado"}`);
  console.log(`  Auditoría:     ${result.audit.humanSummary}`);
  if (result.submissionId) console.log(`  Submission ID: ${result.submissionId}`);
  if (result.prUrl) console.log(`  Pull Request:  ${result.prUrl}`);
  if (result.issueUrl) console.log(`  Issue URL:     ${result.issueUrl}`);
  console.log(`  Resumen:       ${result.reason}\n`);
}

function buildAgent(
  flags: Record<string, string | boolean>,
  defaultAgent = "none",
): AgentAdapter {
  const agentKind = typeof flags.agent === "string" ? flags.agent : defaultAgent;
  if (agentKind === "none") return new NullAgentAdapter();
  if (agentKind === "openrouter") return new OpenRouterAdapter();
  if (agentKind === "local-cli") {
    const cmd = typeof flags["local-cli"] === "string" ? flags["local-cli"] : undefined;
    return new LocalCliAdapter({ command: cmd });
  }
  throw new Error(`Agente desconocido: ${agentKind} (usa none | openrouter | local-cli)`);
}

async function main(): Promise<void> {
  const [command, target, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  const asJson = Boolean(flags.json);

  if (!command || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  if (command === "--version" || command === "-v") {
    console.log("0.1.0");
    return;
  }

  if (command === "studio") {
    const studioFlags = parseFlags(process.argv.slice(3));
    // Loaded on demand: other commands must not require node:sqlite
    const { startStudio } = await import("./studio/start.ts");
    await startStudio({
      homeDir: typeof studioFlags.dir === "string" ? studioFlags.dir : undefined,
      port: typeof studioFlags.port === "string" ? Number(studioFlags.port) : undefined,
      open: !studioFlags["no-open"],
    });
    return;
  }

  if (command === "inspect") {
    if (!target) throw new Error("Uso: npx forgeware inspect <owner/repo>");
    const report = await inspectRepository(target);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    const badge =
      report.grade === "green"
        ? "🟢 COMPATIBLE TOTAL"
        : report.grade === "yellow"
          ? "🟡 COMPATIBLE CON MATICES"
          : "🔴 INCOMPATIBLE";
    console.log(`\n${badge} — ${report.repo}`);
    console.log(`  Licencia:          ${report.license ?? "Desconocida"}`);
    console.log(`  Lenguaje:          ${report.language ?? "Desconocido"}`);
    console.log(`  Rama por defecto:  ${report.defaultBranch}`);
    console.log(`  Última versión:    ${report.latestDetectedVersion ?? "N/A"}`);
    console.log(
      `  Estrategia:        ${report.recommendedStrategy}${report.recommendedTagPattern ? ` (tagPattern: ${report.recommendedTagPattern})` : ""}`,
    );
    console.log(`  Plataformas:       ${report.detectedPlatforms.join(", ") || "No detectadas"}`);
    console.log(`  Workflows CI:      ${report.workflows.length}`);
    if (report.notes.length > 0) {
      console.log("  Notas:");
      for (const note of report.notes) console.log(`    - ${note}`);
    }
    console.log("");
    return;
  }

  if (command === "check") {
    if (!target) throw new Error("Uso: npx forgeware check <mod-dir>");
    const modDir = path.resolve(target);
    const config = loadModConfig(modDir);
    const state = loadModState(modDir);
    const latest = await resolveLatestUpstreamVersion(config);
    const updateAvailable = state.lastVerifiedTag !== latest.tag;
    const output = {
      modId: config.id,
      upstream: config.upstream.repo,
      lastVerifiedTag: state.lastVerifiedTag,
      latestTag: latest.tag,
      latestSha: latest.sha,
      publishedAt: latest.publishedAt,
      updateAvailable,
      url: latest.url,
    };
    if (asJson) {
      console.log(JSON.stringify(output, null, 2));
      return;
    }
    console.log(`\nMod: ${config.name} (${config.upstream.repo})`);
    console.log(`  Verificado:  ${state.lastVerifiedTag ?? "(nunca)"}`);
    console.log(`  Upstream:    ${latest.tag} (${latest.source})`);
    console.log(
      `  Estado:      ${updateAvailable ? "🟡 ACTUALIZACIÓN DISPONIBLE" : "🟢 AL DÍA"}\n`,
    );
    return;
  }

  if (command === "audit") {
    if (!target) throw new Error("Uso: npx forgeware audit <mod-dir>");
    const modDir = path.resolve(target);
    const config = loadModConfig(modDir);
    const patch = loadModPatch(modDir);
    const report = auditDiff(patch, config.auditPolicy);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
      if (!report.passed) process.exitCode = 1;
      return;
    }
    console.log(`\nAuditoría de seguridad — ${config.name}`);
    console.log(`  ${report.passed ? "🟢" : "🔴"} ${report.humanSummary}`);
    console.log(`  Archivos: ${report.filesTouched.join(", ") || "(ninguno)"}`);
    for (const f of report.findings) {
      console.log(`  [${f.severity.toUpperCase()} / ${f.rule}] ${f.file}: ${f.detail}`);
    }
    console.log("");
    if (!report.passed) process.exitCode = 1;
    return;
  }

  if (command === "sync") {
    if (!target) throw new Error("Uso: npx forgeware sync <mod-dir>");
    const result = await syncMod({
      modDir: target,
      targetTag: typeof flags["target-tag"] === "string" ? flags["target-tag"] : undefined,
      checkoutOutDir:
        typeof flags["checkout-out"] === "string" ? flags["checkout-out"] : undefined,
      agent: buildAgent(flags),
      runTestCommand: typeof flags["test-cmd"] === "string" ? flags["test-cmd"] : undefined,
      dryRun: Boolean(flags["dry-run"]),
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const icon = result.status === "green" ? "🟢" : "🔴";
      console.log(`\n${icon} Sync ${result.status.toUpperCase()} — ${result.modId} @ ${result.targetTag}`);
      console.log(`  Commit:   ${result.targetSha}`);
      console.log(`  Tier:     ${result.tierUsed ?? "ninguno"}`);
      console.log(`  IA:       ${result.aiAttempts} intento(s), ~$${result.estimatedCostUsd}`);
      console.log(`  Resumen:  ${result.reason}`);
      if (result.checkoutDir) {
        console.log(`  Checkout: ${result.checkoutDir}`);
      }
      console.log("");
    }
    if (result.status !== "green") {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "create") {
    if (!target) {
      throw new Error('Uso: npx forgeware create <owner/repo> --name "<Nombre>" --prompt "<Función>"');
    }
    const name = typeof flags.name === "string" ? flags.name : "";
    const featurePrompt = typeof flags.prompt === "string" ? flags.prompt : "";
    const scaffoldOnly = Boolean(flags["scaffold-only"]);
    const wantSubmit = Boolean(flags.submit);
    const submitMode = parseSubmitMode(flags.mode);

    if (wantSubmit && scaffoldOnly) {
      throw new Error("No se puede combinar --submit con --scaffold-only (falta patch.diff).");
    }

    const validPlatforms = new Set<TargetPlatform>(["windows-x64", "linux-x64", "android-arm64"]);
    const platforms =
      typeof flags.platforms === "string"
        ? flags.platforms
            .split(",")
            .map((s) => s.trim())
            .filter((p): p is TargetPlatform => validPlatforms.has(p as TargetPlatform))
        : undefined;

    const result = await createMod({
      repo: target,
      name,
      featurePrompt,
      modId: typeof flags.id === "string" ? flags.id : undefined,
      outDir: typeof flags["out-dir"] === "string" ? flags["out-dir"] : undefined,
      platforms,
      targetTag: typeof flags["target-tag"] === "string" ? flags["target-tag"] : undefined,
      agent: scaffoldOnly ? new NullAgentAdapter() : buildAgent(flags, "local-cli"),
      runTestCommand: typeof flags["test-cmd"] === "string" ? flags["test-cmd"] : undefined,
      scaffoldOnly,
      overwrite: Boolean(flags.overwrite),
    });

    let submission: SubmitModResult | undefined;
    if (wantSubmit && result.status === "green" && result.modDir) {
      submission = await submitMod({
        modDir: result.modDir,
        mode: submitMode,
        serverUrl: typeof flags.server === "string" ? flags.server : undefined,
        forgeRepo: typeof flags["forge-repo"] === "string" ? flags["forge-repo"] : undefined,
        dryRun: Boolean(flags["dry-run"]),
      });
    }

    if (asJson) {
      const payload = submission ? { ...result, submission } : result;
      console.log(JSON.stringify(payload, null, 2));
    } else {
      const icon =
        result.status === "green" ? "🟢" : result.status === "scaffolded" ? "🟡" : "🔴";
      console.log(`\n${icon} Create ${result.status.toUpperCase()} — ${result.modId}`);
      console.log(`  Upstream: ${result.upstreamRepo} @ ${result.targetTag ?? "N/A"}`);
      if (result.modDir) console.log(`  Carpeta:  ${result.modDir}`);
      console.log(`  IA:       ${result.aiAttempts} intento(s), ~$${result.estimatedCostUsd}`);
      console.log(`  Resumen:  ${result.reason}`);
      if (!submission && result.modDir) {
        if (result.status === "green") {
          console.log(`  Enviar:   npx forgeware submit "${result.modDir}"`);
        } else if (result.status === "scaffolded") {
          console.log(
            `  Siguiente: añade patch.diff y ejecuta npx forgeware audit "${result.modDir}" && npx forgeware submit "${result.modDir}"`,
          );
        }
      }
      console.log("");
      if (submission) {
        printSubmitSummary(submission);
      }
    }

    if (result.status === "blocked" || submission?.status === "blocked") {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "submit") {
    if (!target) {
      throw new Error(
        "Uso: npx forgeware submit <mod-dir> [--mode auto|http|gh-pr] [--server <url>] [--dry-run] [--json]",
      );
    }
    const mode = parseSubmitMode(flags.mode);
    const result = await submitMod({
      modDir: target,
      mode,
      serverUrl: typeof flags.server === "string" ? flags.server : undefined,
      forgeRepo: typeof flags["forge-repo"] === "string" ? flags["forge-repo"] : undefined,
      dryRun: Boolean(flags["dry-run"]),
    });

    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printSubmitSummary(result);
    }
    if (result.status === "blocked") {
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Comando desconocido: ${command}`);
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
