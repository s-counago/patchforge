# Roadmap y Siguientes Pasos — PatchForge

Estado actual del proyecto y plan ordenado de ejecución.

---

## Estado actual (Completado ✅)

- **Fase 0 — Autopsia real (`anomalyco/hex`):** validada compatibilidad 🟢 (Rust, MIT, build Windows sin secretos, `clippy.toml`, detección de releases mezclados).
- **Fase 1 — Motor de Parches Vivos (CLI TypeScript):**
  - `inspect` (🟢/🟡/🔴), `check`, `audit` (auditoría estática anti red/procesos/`unsafe`/dependencias) y `sync`.
  - Pipeline en 2 niveles: Tier 1A (`git apply`) → Tier 1B (`git fetch` puntual del tag base + `git apply --3way` a 0 tokens, probado en vivo en `v3.6.0 → v3.7.0`) → Tier 2 (IA *compliant* vía OpenRouter o CLI local con *circuit breaker*).
  - Primer mod real: `mods/anomalyco-hex/daily-markdown-log/` (Auto-log diario en `%USERPROFILE%\HexLogs\YYYY-MM-DD.md` con tests unitarios en Rust).
- **Fase 2 — Workflow gratuito de Windows (preparado):**
  - `.github/workflows/sync-and-build-windows.yml` listo para compilar `hex-daily-log-<version>-windows-x64.exe` + `SHA256SUMS.txt` + `latest.json` en GitHub Releases.
- **Fase 3 MVP — Portal Web Comunitario local (`npm run portal`):**
  - Catálogo Normi con modal `Spec + Diff`, Inspector 🟢/🟡/🔴 con caché SQLite, Creador Power User (CLI local compliant + OpenRouter BYOK), Cola FIFO en SQLite nativo (`node:sqlite`) y Semáforo en vivo por SSE.
- **Red de seguridad E2E (`npm run test:all`):**
  - 15/15 tests en verde (motor, portal/SQLite, CLI E2E y Playwright en Chrome real con servidor + Git + mock GitHub locales).

---

## Siguientes pasos — Corto plazo (Validación real)

1. **Primer build real en GitHub Actions (`Hex+ v3.7.0` para Windows)**
   - Disparar `.github/workflows/sync-and-build-windows.yml` en `s-counago/patchforge`.
   - Verificar que `cargo test --locked daily_markdown_log` y `cargo build --locked --release` pasan en verde en `windows-latest`.
   - Descargar `hex-daily-log-3.7.0-windows-x64.exe` en Windows, dictar una prueba real y confirmar que aparece `%USERPROFILE%\HexLogs\YYYY-MM-DD.md`.
2. **CI automático de tests en GitHub (`.github/workflows/ci.yml`)**
   - Ejecutar `npm run test:all` (typecheck + tests + Playwright) automáticamente en cada `push` y `pull_request` para que ningún cambio rompa el contrato.
3. **Conectar el Portal Web con GitHub Actions y GitHub Releases**
   - Añadir botón **Descargar `.exe` + SHA-256** en las tarjetas del Catálogo Normi leyendo el último GitHub Release / `latest.json`.
   - Permitir que la cola del Portal dispare `workflow_dispatch` en GitHub Actions para compilar gratis tras un `sync` verde.
4. **Probar Tier 2 real y añadir un segundo mod**
   - Validar en vivo `--agent local-cli` (`claude`/`codex`/`gemini`) ante un conflicto semántico real.
   - Añadir un segundo mod real (ej. *Pausar audio + silenciar Discord/juegos sin SMTC* en Hex, o un segundo repo open source distinto) para asegurar que el motor es genérico.
5. **Validar prueba de humo contra GitHub real (`npm run test:live`)**
   - Script opcional separado del E2E offline para comprobar periódicamente `anomalyco/hex` real sin afectar a la velocidad de `npm run test:all`.

---

## Mediano plazo — Portal público y experiencia Normi

6. **Auto-actualización transparente en Windows (y Linux)**
   - Evaluar parche base de distribución sobre `src/updater.rs` / `src/updater/windows.rs` (apuntando a nuestro `latest.json` con verificación HTTPS + SHA-256) y/o manifiesto automático para **Scoop / Winget** y **AppImageUpdate** en Linux.
7. **Autenticación, moderación y anti-abuso**
   - Login con GitHub OAuth para pedir/contribuir mods en la web, *rate limit* en la cola y puerta de revisión humana (PR al registro comunitario) antes de listar un mod nuevo para Normis.
8. **Despliegue en VPS (~5 €/mes)**
   - Contenedor/systemd en VPS barato (Hetzner/Netcup) con HTTPS automático (Caddy), backups diarios de `.data/patchforge.sqlite` y dominio definitivo.

---

## Fase 4 — Android, Packs y Monetización

9. **Android + repositorio F-Droid automático (`index-v2.json` en GitHub Pages)**
   - Definir custodia segura y backup cifrado de la `keystore` oficial del portal.
   - Compilar APKs con `applicationId` separado (`com.patchforge.*`) y generar el repo F-Droid automáticamente en CI (V1 instalable desde **Droid-ify** / **Obtainium**).
10. **Play Store Custom propia en Android**
    - Fork ligero de **Droid-ify** o **Neo Store** con nuestra marca apuntando exclusivamente al catálogo de PatchForge.
11. **Packs combinados y monetización sostenible**
    - Soporte de `pack.yaml` (combinar 2–3 mods populares en 1 binario compartido).
    - Cola prioritaria / builds privados + **revenue share (20–30%)** a los mantenedores de repos upstream.
    - Evaluar empaquetado B2B (*Zero-Maintenance Internal Forks*) para empresas con parches corporativos sobre open source.
