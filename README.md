# Forgeware — Motor y Catálogo de Software Open-Source Forjado a Medida

Motor en TypeScript para crear y mantener **mods comunitarios declarativos** encima de repositorios open-source (como `anomalyco/hex`), con sincronización automática de releases, auditoría estática de seguridad, *rebase* por IA con *circuit breaker*, compilación aislada en GitHub Actions y escaparate público en Cloudflare (`https://forgeware.sejio.computer`).

## Documentación del proyecto

- `docs/ROADMAP.md` — Estado actual y siguientes pasos ordenados (corto plazo, portal público y Fase 4).
- `docs/ARCHITECTURE_AND_IDEAS.md` — Visión completa, arquitectura, compliance de IA, modos de fallo, monetización y lecciones de Fase 0–3 + E2E.
- `docs/OPEN_DECISIONS.md` — Checklist de decisiones pendientes de producto, técnica, seguridad y negocio.

## Arquitectura del motor

- `src/schema.ts` — Esquema tipado y validación de `mod.yaml` y `state.json`.
- `src/github.ts` — Inspector de compatibilidad (🟢/🟡/🔴) y detector inteligente de releases/tags con `tagPattern`.
- `src/auditor.ts` — Auditor estático de seguridad sobre `git diff` (bloquea red, procesos, `unsafe`, cambios en dependencias o scripts de build salvo política explícita).
- `src/agent.ts` — Adaptadores *compliant* de agente para Tier 2:
  - `openrouter`: API/OAuth créditos (`OPENROUTER_API_KEY` / `PATCHFORGE_AI_API_KEY`).
  - `local-cli`: invoca tu propio CLI local (`claude`, `codex`, `gemini`) usando tu suscripción local.
- `src/patcher.ts` — Pipeline de creación (`createMod`) y mantenimiento en 2 niveles (`syncMod`):
  - **Tier 1 (0 tokens):** `git apply` limpio + fallback `--3way` con fetch puntual del tag base.
  - **Tier 2 (IA con circuit breaker):** crea o re-aplica según `spec.md` respetando `budget.maxAttempts` y `budget.maxEstimatedCostUsd`.
- `src/cli.ts` — Interfaz CLI (`inspect`, `check`, `audit`, `sync`, `create`).
- `src/web/` + `web/` — Portal Web Comunitario (Catálogo con descarga directa de Releases + SHA-256, Inspector 🟢/🟡/🔴 con caché SQLite, Creador Power User y Cola SSE en tiempo real).

## Primer mod real incluido

`mods/anomalyco-hex/daily-markdown-log/` — **Hex+ Auto-Log Diario en Markdown**:
- Guarda cada transcripción completada en `%USERPROFILE%\HexLogs\YYYY-MM-DD.md` (`~/HexLogs/YYYY-MM-DD.md` en Linux/macOS).
- 0 dependencias nuevas (`Cargo.lock` intacto), 0 llamadas de red, tests unitarios incluidos en Rust.

## Uso sin clonar este repositorio (CLI standalone `forgeware`)

Una vez publicado en npm (o ejecutando el paquete empaquetado tras `npm run build`):

```bash
npx forgeware inspect anomalyco/hex
npx forgeware create anomalyco/hex --name "Mi Mod" --prompt "Descripción detallada..." --agent local-cli --local-cli claude --submit
npx forgeware submit ./mods/anomalyco-hex/mi-mod
```

## Comandos de desarrollo local

```bash
npm install
npm run build                                              # Compila el paquete CLI standalone en dist/
npm test                                                   # 26 tests (motor, Inspector v2, CLI standalone, SQLite y Worker)
npm run test:e2e                                           # 4 tests Playwright E2E (servidor real + Chrome headless)
npm run test:all                                           # Typecheck + 30/30 tests
npm run portal                                             # Arranca Forgeware Studio en http://127.0.0.1:3737
npm run cf:deploy                                          # Empaqueta catálogo y despliega en Cloudflare (forgeware.sejio.computer)
```

## Compilar el `.exe` gratis en GitHub Actions (Fase 2)

1. Crea un repositorio **público** en GitHub y sube este proyecto.
2. *(Opcional, solo para Tier 2 cuando upstream rompa el diff)* Añade `OPENROUTER_API_KEY` en *Settings → Secrets and variables → Actions*.
3. Ejecuta manualmente el workflow **Sync & Build Hex+ (Windows x64)** (o espera al cron diario).
4. Descarga tu `hex-daily-log-<version>-windows-x64.exe` listo desde la pestaña **Releases**.
