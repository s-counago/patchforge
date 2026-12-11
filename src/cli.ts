import path from "node:path";
import { LocalCliAdapter, NullAgentAdapter, OpenRouterAdapter, type AgentAdapter } from "./agent.ts";
import { auditDiff } from "./auditor.ts";
import { inspectRepository, resolveLatestUpstreamVersion } from "./github.ts";
import { createMod, syncMod } from "./patcher.ts";
import { loadModConfig, loadModPatch, loadModState, type TargetPlatform } from "./schema.ts";

function printHelp(): void {
  console.log(`Forgeware — Living Open-Source Mods CLI

Uso:
  npm run cli -- inspect <owner/repo> [--json]
  npm run cli -- check <mod-dir> [--json]
  npm run cli -- audit <mod-dir> [--json]
  npm run cli -- sync <mod-dir> [opciones]
  npm run cli -- create <owner/repo> --name "<Nombre>" --prompt "<Función>" [opciones]

Opciones de sync:
  --target-tag <tag>       Forzar un tag/rama upstream concreto (ej. v3.8.1)
  --checkout-out <dir>     Conservar el repo parcheado en <dir> para compilarlo en CI
  --agent <tipo>           none (default) | openrouter | local-cli
  --local-cli <bin>        CLI local para --agent local-cli: claude (default) | codex | gemini
  --test-cmd <cmd>         Comando opcional de verificación dentro del checkout
  --dry-run                No sobrescribe patch.diff ni state.json
  --json                   Salida estructurada en JSON (útil para GitHub Actions)

Opciones de create:
  --name <texto>           Nombre legible del mod (requerido)
  --prompt <texto>         Descripción detallada de la función a implementar (requerido)
  --id <mod-id>            ID explícito del mod (opcional)
  --out-dir <dir>          Carpeta destino (default: mods/<owner-repo>/<slug>)
  --platforms <lista>      Plataformas separadas por coma (ej. windows-x64,linux-x64)
  --target-tag <tag>       Forzar un tag/rama concreto
  --agent <tipo>           local-cli (default) | openrouter | none
  --local-cli <bin>        claude (default) | codex | gemini
  --test-cmd <cmd>         Comando opcional de tests para validar antes de guardar
  --scaffold-only          Generar solo mod.yaml y spec.md sin invocar IA
  --overwrite              Sobrescribir si la carpeta destino ya existe
  --json                   Salida estructurada en JSON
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

  if (command === "inspect") {
    if (!target) throw new Error("Uso: inspect <owner/repo>");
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
    if (!target) throw new Error("Uso: check <mod-dir>");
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
    if (!target) throw new Error("Uso: audit <mod-dir>");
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
    if (!target) throw new Error("Uso: sync <mod-dir>");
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
      throw new Error('Uso: create <owner/repo> --name "<Nombre>" --prompt "<Función>"');
    }
    const name = typeof flags.name === "string" ? flags.name : "";
    const featurePrompt = typeof flags.prompt === "string" ? flags.prompt : "";
    const scaffoldOnly = Boolean(flags["scaffold-only"]);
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

    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const icon =
        result.status === "green" ? "🟢" : result.status === "scaffolded" ? "🟡" : "🔴";
      console.log(`\n${icon} Create ${result.status.toUpperCase()} — ${result.modId}`);
      console.log(`  Upstream: ${result.upstreamRepo} @ ${result.targetTag ?? "N/A"}`);
      if (result.modDir) console.log(`  Carpeta:  ${result.modDir}`);
      console.log(`  IA:       ${result.aiAttempts} intento(s), ~$${result.estimatedCostUsd}`);
      console.log(`  Resumen:  ${result.reason}\n`);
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
