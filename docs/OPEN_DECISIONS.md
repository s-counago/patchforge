# Decisiones Pendientes — PatchForge

Lista viva de decisiones de producto, técnicas y legales que conviene ir cerrando antes o durante la **Fase 3 (Portal Web Comunitario)** y **Fase 4 (Tienda Android / Monetización)**.

---

## 1. Identidad y repositorio
- [ ] **Nombre definitivo y dominio:** `PatchForge` es provisional. Elegir nombre final (breve, fácil de buscar y sin conflictos de marca).
- [ ] **Organización / Repo público en GitHub:** decidir si el registro comunitario de mods vive en el mismo repo que el motor/portal o en un repo separado (`patchforge-registry`) para aceptar PRs comunitarios más limpio.

## 2. Alcance exacto de la Fase 3 (Portal Web)
- [ ] **MVP del portal — ¿qué entra primero?**
  - *Opción A (más rápida, 0€ de riesgo):* Catálogo público para Normis + Inspector 🟢/🟡/🔴 de repos en vivo + vista de estado/semáforo de cada mod + guía/comando de 1 línea para contribuir mods desde CLI local (`claude`/`codex`/`gemini`) vía PR.
  - *Opción B (completa con cola):* Todo lo anterior + formulario web *"Pide un mod en la nube"* con cola persistente en SQLite/Postgres + OpenRouter OAuth (PKCE) disparando builds automáticamente.
- [ ] **Backend de ejecución para la cola web:**
  - ¿Disparar workflows en **GitHub Actions** vía API (`workflow_dispatch`) desde nuestro backend (coste 0€, tope de concurrencia controlado por cola)?
  - ¿O añadir un worker propio en el VPS (Docker) / sandbox *pay-per-second* (Modal/E2B/Fly) para el paso de creación inicial del mod con IA?
- [ ] **Stack web concreto:**
  - Elegir framework del portal (ej. **Next.js**, **Astro + API**, o **Vite/React + Hono/Fastify** con SQLite/Drizzle — todos 100% TypeScript compartiendo directamente `src/schema.ts`, `src/github.ts`, `src/auditor.ts`).

## 3. Distribución y experiencia del Normi
- [ ] **Auto-updater en Windows para Hex+:**
  - Decidir si creamos un segundo parche base ("distribution patch") sobre `src/updater.rs` y `src/updater/windows.rs` para que `Hex+` se actualice solo apuntando a nuestro `latest.json` (sustituyendo la comprobación del certificado de Anomaly por SHA-256 + HTTPS), o si en MVP simplemente se descarga desde el portal / Scoop.
- [ ] **Windows SmartScreen:**
  - Asumir el aviso de *"Editor desconocido"* en el MVP comunitario (explicándolo claramente con hash SHA-256 y enlace directo al log público de GitHub Actions para transparencia total).
  - Definir a partir de qué nivel de usuarios/ingresos merece la pena pagar firma de código (ej. Azure Trusted Signing).
- [ ] **Android y custodia de `keystore` (Fase 4):**
  - Antes de publicar el primer APK en el repo F-Droid, definir dónde se guarda y respalda cifrada la `keystore` oficial del portal (perderla rompe todas las actualizaciones futuras de los usuarios).

## 4. Seguridad, moderación y legalidad
- [ ] **Puerta de publicación al catálogo Normi:**
  - Aunque la auditoría estática (`src/auditor.ts`) bloquee automáticamente red/procesos/`unsafe`/dependencias, ¿se exige revisión humana de un mantenedor del portal antes de listar un mod nuevo para Normis? *(Recomendado: SÍ al inicio).*
- [ ] **Límites de abuso en la cola pública:**
  - Login requerido (GitHub OAuth) para encolar trabajos o inspeccionar masivamente, con *rate limit* por usuario para evitar que alguien sature los minutos de GitHub Actions o la cuota de API de GitHub.
- [ ] **Marcas registradas y licencias:**
  - Política estándar de naming para evitar problemas de *trademark*: usar nombres claramente diferenciados (ej. `Hex — Community Mod: Daily Log` o `Hex+ (Unofficial Build)`), enlazar siempre al repo/licencia original y permitir *opt-out* rápido si algún autor no quiere aparecer.
  - Definir qué licencias se aceptan automáticamente en el inspector (`MIT`, `Apache-2.0`, `BSD-*`, `GPL-*`, `MPL-2.0`, etc. — recordando que en GPL hay que publicar siempre el código/diff resultante, cosa que PatchForge ya hace por diseño).

## 5. Escalado a varios mods y monetización
- [ ] **Combinación de múltiples mods en una misma app ("Packs"):**
  - Decidir si en V1 es estrictamente **1 mod = 1 build** o si soportamos `pack.yaml` (lista ordenada de 2–3 mods aplicados en secuencia sobre el mismo upstream).
- [ ] **Monetización y *Revenue Share*:**
  - Definir cuándo activar suscripciones (ej. al superar X usuarios activos o al necesitar runners propios) y fijar el porcentaje transparente destinado a mantenedores upstream (ej. 20–30%).
  - Evaluar en paralelo si se empaqueta el motor `src/patcher.ts` + CLI como producto **B2B** para equipos con forks corporativos.
