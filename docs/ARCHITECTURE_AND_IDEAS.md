# PatchForge — Visión, Arquitectura y Lecciones Aprendidas

Documento vivo que recopila todas las ideas, restricciones de diseño, modos de fallo y conclusiones técnicas acordadas antes de arrancar la **Fase 3 (Portal Web Comunitario)**.

---

## 1. El problema y el cambio de paradigma

Con agentes de IA, **escribir** una modificación pequeña en un repositorio open source ya cuesta casi cero. El problema real es el **coste operativo (OPEX) de mantenerla**: forquear, instalar SDKs, compilar, firmar, resolver conflictos en cada release nueva y reinstalar en tus dispositivos.

**Cambio de paradigma:** no mantener *forks* tradicionales (que se pudren al primer rebase), sino **Recetas de Parches Vivos** separadas del repositorio original:
- `mod.yaml`: repo upstream, estrategia de versión (`releases`/`tags`/`branch` + `tagPattern`), plataformas, política de auditoría y presupuesto (*circuit breaker*).
- `spec.md`: especificación en lenguaje humano y criterios de aceptación de la función.
- `patch.diff`: último *unified diff* limpio verificado.
- Tests de regresión dentro del parche (para evitar el "falso verde").
- `state.json`: último tag y commit verificados.

---

## 2. Los dos perfiles de usuario

1. **Power User / Creador:**
   - Trae su IA (API / OpenRouter OAuth en web, o su suscripción local vía CLI).
   - Pega un repo público, comprueba compatibilidad, describe una función o contribuye un parche.
   - Recibe semáforo claro (🟡 diseñando / compilando / auditando → 🟢 listo o 🔴 bloqueado con motivo).
2. **Normi / Usuario final:**
   - **No ve Git, ni API keys, ni tags, ni compilación.**
   - Entra al catálogo comunitario, busca su app (ej. `Hex+ Auto-Log`), ve un resumen humano de seguridad (*"solo toca historial local, sin red"*) y pulsa **Instalar**.
   - Recibe actualizaciones transparentes cuando upstream saca nueva versión.

---

## 3. Regla de oro de infraestructura con presupuesto ~0€

> **No compilar 1 binario por cada usuario; compilar 1 binario por cada Mod (o Pack popular) y compartirlo entre miles de Normis.**

- **Portal web + DB + cola de trabajos:** un VPS básico (~4–5 €/mes) o hosting ligero con cola (si llegan muchos trabajos, esperan turno sin disparar costes).
- **Compilación y sandboxing inicial (0€):** **GitHub Actions en repos públicos** (runners gratuitos de Linux y Windows con aislamiento integrado).
- **Distribución y ancho de banda (0€):** **GitHub Releases** (binarios `.exe`, `.AppImage`, `.apk`, `SHA256SUMS.txt`, `latest.json`) + **GitHub Pages** (para servir el índice estático F-Droid en Android).
- **Escala futura:** cuando haya builds privados/de pago o necesidad de sandboxes interactivos rápidos, añadir runners propios (Hetzner) o sandboxes *pay-per-second* (Modal, Fly Machines, E2B, Daytona) con límite duro de gasto.

---

## 4. Plataformas y estrategia de distribución (sin Apple)

Se descarta **Apple (iOS/macOS)** deliberadamente por burocracia, coste de cuenta Developer (99$/año), caducidad de sideloading (7 días) y coste de runners macOS. Foco 100% en **Windows, Linux y Android**.

- **Windows:**
  - MVP: descarga directa del `.exe` standalone desde GitHub Releases + `SHA256SUMS.txt` + `latest.json`.
  - Evolución: inyectar/redirigir el auto-updater nativo de las apps que lo tengan (como `src/updater.rs` en Hex) hacia nuestro feed `latest.json`, o publicar manifiestos de **Scoop / Winget**.
- **Linux:**
  - `.AppImage` (con `AppImageUpdate`) / `.deb` / binario estático en GitHub Releases.
- **Android ("Play Store Custom"):**
  - Estándar abierto **F-Droid (`index-v2.json` firmado)** generado automáticamente en CI y servido en GitHub Pages.
  - **V1 (0 código Android que mantener):** los usuarios añaden la URL de nuestro repo en **Droid-ify** o **Obtainium**.
  - **V2 (100% Normi):** fork ligero con nuestra marca de un cliente F-Droid open source (**Droid-ify** / **Neo Store**) apuntando fijo a nuestro catálogo.
  - Cada mod se instala con su propio `applicationId` (ej. `com.patchforge.hex.dailylog`) y nombre visible tipo `Hex+` para convivir con la app oficial sin chocar.

---

## 5. Compliance de IA y uso de suscripciones

- **Anthropic (Claude Pro/Max):** prohíbe estrictamente usar tokens OAuth de suscripciones de consumo dentro de portales web de terceros (bloqueos y baneos). Solo permite API o *Platform OAuth with Linked Billing*.
- **OpenAI (ChatGPT Plus/Pro):** tiene *"Sign in with ChatGPT"* para apps aprobadas/partners, aparte de la API estándar.
- **OpenRouter OAuth (PKCE):** 100% *compliant* en web, conexión en 1 clic sin copiar keys (pago por créditos del usuario).
- **Solución híbrida implementada en PatchForge:**
  1. **En el portal web:** OpenRouter OAuth / Linked Billing / API key BYOK (con tope de gasto).
  2. **Para suscripciones de consumo (Claude Code, Codex, Gemini CLI):** modo **CLI local (`--agent local-cli`)**; el usuario corre 1 comando en su máquina usando legítimamente su suscripción local y sube el parche al portal comunitario, que lo audita, compila y distribuye.

---

## 6. Los 6 modos de fallo críticos y sus mitigaciones

| # | Modo de fallo | Mitigación en PatchForge |
|---|---|---|
| 1 | **Falso verde** (compila, pero la feature murió en silencio) | Cada mod debe incluir tests de regresión propios (`verify.test.*`) ejecutados antes de publicar. |
| 2 | **Infierno de build heterogéneo** | Reutilizar los `.github/workflows/` oficiales del repo upstream; clasificar repos al entrar. |
| 3 | **Secretos / APIs de terceros** (Firebase, OAuth, Play Integrity) | Filtro automático **🟢 Compatible total** (local/BYOK) · **🟡 Modo FOSS** (sin push Google) · **🔴 Incompatible** (backend/firma propietarios). |
| 4 | **Rewrites grandes y bucle quemador de tokens** | Pipeline 2 niveles (Tier 1A `git apply` → Tier 1B `git apply --3way` a 0 tokens → Tier 2 IA) + **circuit breaker** (`maxAttempts` y `maxEstimatedCostUsd`). |
| 5 | **Prompt injection / cadena de suministro** | Agente y build en sandbox aislado sin acceso a secretos de firma; auditor estático bloquea red/procesos/`unsafe`/`Cargo.toml`/CI; firma al final en paso aislado. |
| 6 | **Fricción OS** (SmartScreen Windows, keystore Android) | Windows: builds transparentes + SHA256 (certificado EV en el futuro). Android: custodia segura de keystore + `applicationId` separado. |

---

## 7. Colaboración con mantenedores y monetización

- **Relación con mantenedores:**
  - **NO** pedir sus credenciales oficiales de producción para builds arbitrarios (riesgo de baneo de cuenta y responsabilidad).
  - **SÍ** colaborar en tres frentes: (1) mantener un target de build FOSS limpio, (2) posicionar PatchForge como el *"Steam Workshop / laboratorio de mods"* que les quita presión de features nicho y valida demanda real, y (3) **revenue share (20–30%)** vía GitHub Sponsors / Open Collective cuando el portal genere ingresos.
- **Vías de monetización futuras:**
  1. **B2C Infraestructura / Prioridad:** gratis en cola comunitaria; suscripción pequeña (5–15 €/mes) por cola prioritaria, builds privados o packs combinados a medida.
  2. **Tienda / Packs comunitarios:** el sistema resuelve y compila 1 vez cada mod/pack popular y lo distribuye a miles (margen muy alto al amortizar IA y CI).
  3. **B2B ("Zero-Maintenance Internal Forks"):** la vía más rentable a medio plazo — mantener forks corporativos privados con 3–4 parches internos sobre open source (150–500 €/mes por repo), sin depender de tiendas móviles ni arriesgar *Sherlocking*.

---

## 8. Lecciones reales validadas en Fase 0–2 (`anomalyco/hex`)

1. Los repos reales tienen ramas default inesperadas (`dev`) y mezclan releases no-semver marcados como estables (`ios-cohere-nano-v1` junto a `v3.7.0`) → `tagPattern` en `mod.yaml` es imprescindible.
2. Muchos repos tienen reglas estrictas de lint (`clippy.toml` prohíbe `std::env::var` y `SystemTime::now`) y tests de forma de código (`code_shape_tests.rs`) → la `spec.md` del mod debe incluir estas reglas explícitamente.
3. Un clon `--depth 1` no puede hacer `git apply --3way` porque le falta el *blob* base → hacer un `git fetch --depth 1 origin tag <lastVerifiedTag>` puntual bajo demanda resolvió el conflicto real `v3.6.0 → v3.7.0` a **0 tokens**.
4. `git apply --3way` deja los cambios en el índice (*staging*), por lo que la extracción del diff debe hacerse contra `HEAD` (`git diff --binary HEAD`).
5. Diseñar funciones auxiliares desacopladas de structs internos grandes (ej. `append_entry_to_dir` en vez de construir `HistoryDraft` entero en tests) hace que los parches sobrevivan mucho mejor a futuras versiones de upstream.

---

## 9. Lecciones añadidas en Fase 3 y Suite Playwright E2E

1. **SQLite nativo de Node 24 (`node:sqlite`):** permite persistencia real en disco (`.data/patchforge.sqlite`) y pruebas rápidas `:memory:` con cero compilación nativa C++ en Windows.
2. **Race condition real REST vs. SSE en frontend:** cuando un trabajo usa caché (ej. inspección ya guardada en SQLite), el worker termina en ~1 ms y emite el evento SSE final *antes* de que el cliente termine de parsear la respuesta `202` (`queued`) del `POST`. El estado de trabajos en cliente debe ser **monotónico** (`isStaleUpdate`) para jamás sobrescribir un estado más avanzado con uno anterior.
3. **E2E verdaderos sin depender de internet ni cuota de GitHub:** inyectar `PATCHFORGE_GITHUB_API_BASE` y `PATCHFORGE_LOCAL_UPSTREAM_ROOT` permite levantar el servidor real sin mocks internos contra un mock HTTP local y un repo Git real en disco, ejecutando los 15 tests (incluyendo Chrome real con Playwright) en ~9 segundos.

