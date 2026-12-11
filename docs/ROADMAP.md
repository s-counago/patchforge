# Roadmap y Siguientes Pasos — PatchForge

Estado actual del proyecto y plan ordenado hacia la **Vertical Slice E2E** y publicación en Cloudflare.

*Última revisión: 2026-12-11. Las decisiones de diseño y producto están en `docs/OPEN_DECISIONS.md`.*

---

## Estado actual (Completado ✅)

- **Fase 0 — Autopsia real (`anomalyco/hex`):** compatibilidad 🟢 validada (Rust, MIT, build Windows sin secretos propietarios, `clippy.toml`, filtrado de releases mezclados con `tagPattern`).
- **Fase 1 — Motor de Parches Vivos (`src/`):**
  - Comandos `inspect` (🟢/🟡/🔴), `check`, `audit`, `sync` y `create` (creación de mods nuevos asistida por IA con auditoría estática y validación de tests).
  - Pipeline en 2 niveles: Tier 1A (`git apply`) → Tier 1B (`git fetch` puntual del tag base + `git apply --3way` a 0 tokens) → Tier 2 (IA *compliant* vía CLI local u OpenRouter con *circuit breaker*).
  - Primer mod real: `mods/anomalyco-hex/daily-markdown-log/` (`Hex+ Auto-Log Diario en Markdown`), compatible a 0 tokens hasta `v3.8.1`.
- **Fase 2 — CI de verificación y Build Windows aislado en GitHub Actions:**
  - `.github/workflows/ci.yml`: ejecuta `npm run test:all` (typecheck + unit/SQLite/CLI + Playwright E2E) en cada push y PR con `contents: read`.
  - `.github/workflows/sync-and-build-windows.yml`: sincroniza, compila `Hex+` en Windows sin permisos de escritura (`contents: read`, `persist-credentials: false`, `HEX_LOCAL_BUILD=1`), y en un job separado (`publish-and-persist`) publica tanto el Release versionado como el Release rodante `<modId>-latest` (`latest.json` + `.exe` + `SHA256SUMS.txt`), persistiendo `state.json`/`patch.diff` en `main` (o PR si intervino Tier 2).
- **Fase 3 — Portal Web Comunitario con descargas reales y seguridad endurecida:**
  - Catálogo Normi conectado a los Releases publicados (`latest.json` cacheado en SQLite) con botón directo **Descargar `.exe`**, hash **SHA-256** copiable y enlace al log público de compilación.
  - Pestaña *"Pedir / Crear Mod"* conectada al comando real `npm run cli -- create`.
  - Lista cerrada para `localCli` (`claude`, `codex`, `gemini`), validación de `Content-Type`/`Origin` y `PATCHFORGE_PUBLIC_MODE=1` para despliegues públicos sin ejecución local.
  - Licencia `MIT` añadida en `LICENSE`.

---

## Siguientes pasos inmediatos (Vertical Slice E2E → Público)

1. **Verificar en Windows el primer binario publicado (`Hex+ v3.8.1`)**
   - Descargar `hex-daily-log-3.8.1-windows-x64.exe` desde el botón del Catálogo (servido desde el Release `hex-daily-markdown-log-latest`).
   - Hacer un dictado real y comprobar `%USERPROFILE%\HexLogs\YYYY-MM-DD.md` y que el auto-updater oficial permanece en `updates off`.
2. **Segundo mod real creado con `npm run cli -- create`**
   - Generar un segundo mod completo (sobre `anomalyco/hex` o un segundo repo open-source 🟢) usando el nuevo flujo `create` con suscripción CLI local, verificando su test de regresión y auditoría.
3. **Escaparate público low-volume en Cloudflare (Pages / Workers)**
   - Publicar la cara pública del portal en Cloudflare (0 € en low-volume, dominio propio, HTTPS y anti-DDoS de serie):
     - Catálogo Normi leyendo `<modId>-latest` con caché en Edge.
     - Inspector de compatibilidad `🟢/🟡/🔴` en vivo con caché.
     - Flujo de petición de mods nuevos (generando el comando `cli create` para Power Users o Issue estructurado para la comunidad).
4. **Distribución sin fricción en Windows / Linux**
   - Publicar manifiesto automático de **Scoop** (actualizaciones en 1 comando sin tocar `updater.rs`) y añadir target Linux (`.deb` / binario) aprovechando el mismo pipeline aislado.

---

## Fase 4 — Android, Packs y Sostenibilidad

5. **Android + repositorio F-Droid (`index-v2.json` servido vía Cloudflare)**
   - Definir custodia segura y backup cifrado de la `keystore` oficial.
   - Compilar APKs con `applicationId` propio (`com.patchforge.*`) instalables desde **Droid-ify** / **Obtainium** (y futuro fork ligero de tienda propia).
6. **Packs combinados (`pack.yaml`) y sostenibilidad**
   - Combinar 2–3 mods compatibles sobre el mismo upstream en un único build compartido.
   - Cola prioritaria / builds privados + **revenue share (20–30%)** a mantenedores upstream + exploración B2B (*Zero-Maintenance Internal Forks*).
