# Decisiones Pendientes — Forgeware (antes PatchForge)

Lista viva de decisiones de producto, técnicas y legales. Las Fases 0–3 y la vertical slice E2E están en marcha; lo que sigue abierto condiciona la evolución pública y la Fase 4.

*Última revisión: 2026-12-22.*

---

## 1. Identidad y repositorio
- [x] **Nombre definitivo y dominio público (DECIDIDO):** **`Forgeware`**, desplegado públicamente en **`https://forgeware.sejio.computer`** sobre Cloudflare Workers + Static Assets.
- [x] **Licencia del proyecto (DECIDIDO):** `MIT` (`LICENSE` en la raíz) para facilitar adopción y contribuciones comunitarias en esta etapa inicial (revisable si más adelante se separa un producto B2B).
- [x] **Repo público en GitHub (HECHO):** `s-counago/patchforge`, público, bajo cuenta personal.
- [ ] **Organización y registro de mods:** decidir si el proyecto se mueve a una organización con el nombre definitivo, y si el registro comunitario vive en el mismo repo que el motor/portal o en un repo separado (`patchforge-registry`) para aceptar PRs comunitarios más limpio.

## 2. Alcance y evolución de la Fase 3 (Portal Web y Hosting)
- [x] **Web pública y Studio separados (DECIDIDO e IMPLEMENTADO):** la web enseña mods y recoge peticiones; Studio crea mods en el ordenador de cada persona. La web nunca genera comandos con texto de otras personas.
- [x] **Stack web del MVP (DECIDIDO e IMPLEMENTADO):** Backend Node 24 + TypeScript + SQLite nativo (`node:sqlite`) reutilizando directamente `src/` + frontend ligero sin build step (`web/`).
- [x] **Hosting público low-volume (DECIDIDO):** usar **Cloudflare** (Pages / Workers, y opcionalmente D1/R2 si crece) para el escaparate público y API ligera, manteniendo **GitHub Actions** únicamente para su uso legítimo open-source (compilar 1 vez por release nueva con logs públicos auditables). Se descarta GitHub Pages y se evita mantener un VPS Linux mientras el volumen sea bajo.
- [x] **Persistencia del resultado de un sync en CI (DECIDIDO e IMPLEMENTADO):** tras compilar y publicar en verde:
  - Si `tierUsed` es determinista (`tier1-git-apply` o `tier1-3way`), el job aislado `publish-and-persist` hace commit directo de `state.json` (y `patch.diff` actualizado) a `main`.
  - Si `tierUsed` es `tier2-ai-rebase`, abre/actualiza una rama + Pull Request automático para revisión humana del parche generado por IA.
- [x] **Creación del primer parche de un mod nuevo (DECIDIDO e IMPLEMENTADO):** flujo `npm run cli -- create` ejecutado en la máquina del creador (con su propio CLI `claude`/`codex`/`gemini` 100% ToS-compliant o BYOK OpenRouter) + validación automática con `auditor.ts` y comando de tests.
- [ ] **Receta de build por mod al escalar a más repos:**
  - Hoy cada plataforma referencia un workflow de confianza en `.github/workflows/` compilado sin permisos de escritura (`contents: read`, `persist-credentials: false`).
  - Antes de escalar a muchos upstreams distintos, decidir entre perfiles de target curados (`targets/<owner-repo>.yml`) o reutilizar workflows oficiales del upstream.
- [ ] **Credenciales de IA en la web pública:** evaluar OpenRouter OAuth (PKCE) solo si en el futuro se ofrece generación de parches en la nube; mientras tanto, la creación con IA ocurre en local (`cli create`) y el mantenimiento en CI usa Tier 1 (0 tokens) + clave opcional del repo para Tier 2.

## 3. Distribución y experiencia del Normi
- [x] **URL estable del feed `latest.json` y esquema de releases (DECIDIDO e IMPLEMENTADO):** cada build publica el Release inmutable `<mod-prefix>-<tag>` y además actualiza un Release rodante por mod (`<modId>-latest`) con su `latest.json` + binario + `SHA256SUMS.txt`. Así cualquier cliente (Catálogo local, Cloudflare o futuro updater) tiene una ruta determinista por `modId`.
- [x] **Protección frente a auto-sobrescritura en `Hex+` (IMPLEMENTADO):** compilar en Windows con `HEX_LOCAL_BUILD=1` y versión limpia sin `v` para desactivar el auto-updater oficial de Anomaly y evitar que sobrescriba el binario parcheado con la versión sin mod.
- [ ] **Auto-actualización futura en Windows / Linux:**
  - Evaluar manifiesto automático de **Scoop / Winget** (0 parches extra) o parche opcional de distribución sobre `src/updater.rs`.
- [ ] **Windows SmartScreen:**
  - Asumir el aviso de *"Editor desconocido"* en el MVP comunitario mostrando el hash `SHA-256` verificable y enlace directo a la ejecución pública de GitHub Actions.
  - Definir umbral de usuarios/ingresos para pagar firma de código (ej. Azure Trusted Signing).
- [ ] **Android y custodia de `keystore` (Fase 4):**
  - Antes de publicar el primer APK F-Droid (servido desde Cloudflare), definir custodia y backup cifrado de la `keystore` oficial.

## 4. Seguridad, moderación y legalidad
- [x] **Puerta de publicación al catálogo Normi (ACTIVA):** revisión humana por PR sobre `mods/` + auditoría estática automática en CI (`ci.yml`) + revisión humana también cuando Tier 2 reescribe un parche en CI.
- [x] **Agentes locales endurecidos (DECIDIDO e IMPLEMENTADO):** lista cerrada con permisos mínimos y rutas absolutas. Detalle en `docs/LOCAL_AGENTS.md`.
- [x] **Claude dentro de Studio (DECIDIDO):** se ofrece. Cada persona usa su propia app oficial y su propio plan en su ordenador, con un aviso de que Forgeware no tiene relación con Anthropic, OpenAI ni Google.
- [x] **Límites de abuso en endpoints públicos (IMPLEMENTADO):** límite por minuto en Cloudflare, 5 peticiones y 10 envíos al día por cuenta, un voto por persona. Pedir, votar y enviar mods exige entrar con GitHub, sin permisos sobre la cuenta (`src/cloudflare/accounts.ts`).
- [ ] **Marcas registradas y licencias:** mantener nombres diferenciados (`Hex+ (Community Mod)`), enlace visible al upstream y su licencia, y mecanismo rápido de *opt-out* para autores.

## 5. Escalado a varios mods y monetización
- [ ] **Packs combinados (`pack.yaml`):** evaluar combinar 2–3 mods compatibles sobre el mismo upstream en un único binario compartido.
- [ ] **Monetización y *Revenue Share*:** definir cuándo activar suscripciones / builds privados, porcentaje para mantenedores upstream (20–30%) y posible oferta B2B (*Zero-Maintenance Internal Forks*).
