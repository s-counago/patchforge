import { expect, test } from "@playwright/test";

test.describe("PatchForge Portal — Suite E2E completa", () => {
  test("Catálogo Normi carga con SSE en vivo y muestra modal Spec + Diff", async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => consoleErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");

    // Stream SSE conectado
    await expect(page.locator("#live-status-text")).toContainText("En vivo");

    // Tarjeta de Hex+ en Catálogo
    const hexCard = page.locator(".mod-card").filter({ hasText: "Hex+ Auto-Log Diario en Markdown" });
    await expect(hexCard).toBeVisible();
    await expect(hexCard).toContainText("🟢 Verificado");
    await expect(hexCard).toContainText("anomalyco/hex @ v3.6.0");
    await expect(hexCard).toContainText("windows-x64");
    await expect(hexCard).toContainText("sin llamadas de red");
    await expect(hexCard).toContainText("sin dependencias nuevas");

    // Botón de descarga directa .exe + SHA-256 + log público de build
    const downloadLink = hexCard.getByRole("link", { name: /Descargar \.exe \(v3\.7\.0\)/ });
    await expect(downloadLink).toBeVisible();
    await expect(downloadLink).toHaveAttribute("href", /hex-daily-log-3\.7\.0-windows-x64\.exe$/);
    await expect(hexCard).toContainText("25.0 MB");
    await expect(hexCard).toContainText("SHA-256:");
    await expect(hexCard).toContainText("e3b0c44298fc");
    await expect(hexCard.getByRole("link", { name: /Log de build público/ })).toBeVisible();

    // Abrir modal Spec + Diff
    await hexCard.getByRole("button", { name: "Ver Spec y Diff" }).click();
    const modal = page.locator("#mod-modal");
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("HexLogs");
    await expect(modal).toContainText("daily_markdown_log.rs");
    await expect(modal).toContainText("Auditoría estática:");

    // Cerrar modal
    await page.locator("#modal-close").click();
    await expect(modal).toBeHidden();

    expect(consoleErrors).toEqual([]);
  });

  test("Inspector clasifica 🟢 / 🟡 / 🔴 correctamente, cachea en SQLite y oculta acción en 🔴", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: /Inspector/ }).click();

    // 1. 🟢 anomalyco/hex (usando el chip rápido)
    await page.getByRole("button", { name: "anomalyco/hex" }).click();
    const result = page.locator("#inspect-result");
    await expect(result).toContainText("🟢 COMPATIBLE TOTAL");
    await expect(result).toContainText("v3.7.0");
    await expect(result).toContainText("dev");
    await expect(result).toContainText("MIT");
    await expect(result).toContainText("tagPattern");
    await expect(result).toContainText("Consultado en vivo desde GitHub");
    await expect(result.getByRole("button", { name: /Pedir \/ crear un mod/ })).toBeVisible();

    // 2. Segunda consulta al mismo repo → servida desde caché SQLite
    await page.getByRole("button", { name: "Analizar repo" }).click();
    await expect(result).toContainText("Resultado cacheado (10 min)");

    // 3. 🟡 Repo con google-services.json
    await page.locator("#inspect-repo").fill("example/foss-push-app");
    await page.getByRole("button", { name: "Analizar repo" }).click();
    await expect(result).toContainText("🟡 COMPATIBLE CON MATICES");
    await expect(result).toContainText("google-services.json");
    await expect(result.getByRole("button", { name: /Pedir \/ crear un mod/ })).toBeVisible();

    // 4. 🔴 Repo sin licencia open-source → bloqueado, sin botón de crear mod
    await page.locator("#inspect-repo").fill("https://github.com/example/closed-app");
    await page.getByRole("button", { name: "Analizar repo" }).click();
    await expect(result).toContainText("🔴 INCOMPATIBLE");
    await expect(result).toContainText("licencia open-source");
    await expect(result.getByRole("button", { name: /Pedir \/ crear un mod/ })).toHaveCount(0);
  });

  test("Sincronizar ahora ejecuta git clone + tier1-3way real (v3.6.0 → v3.7.0) y actualiza semáforo por SSE", async ({
    page,
  }) => {
    await page.goto("/");

    const hexCard = page.locator(".mod-card").filter({ hasText: "Hex+ Auto-Log Diario en Markdown" });
    await expect(hexCard).toBeVisible();

    // Dispara sync real (clona repo Git local v3.7.0, falla apply directo por `mod persistence;`,
    // hace fetch del tag base v3.6.0 y resuelve con tier1-3way a $0!)
    await hexCard.getByRole("button", { name: "Sincronizar ahora" }).click();

    // Debe cambiar automáticamente a la pestaña Cola y Semáforo
    await expect(page.locator("#tab-queue")).toHaveClass(/active/);

    const jobCard = page.locator("#job-list article.card").filter({ hasText: "Sync · hex-daily-markdown-log" }).first();
    await expect(jobCard).toBeVisible();

    // Sin recargar página, SSE debe empujar el estado final 🟢 Luz verde
    await expect(jobCard).toContainText("🟢 Luz verde");
    await expect(jobCard).toContainText("anomalyco/hex @ v3.7.0");
    await expect(jobCard).toContainText("Tier: tier1-3way");
    await expect(jobCard).toContainText("Intentos IA: 0");
    await expect(jobCard).toContainText("Coste est.: $0");

    // Los 4 pasos del semáforo deben estar en estado done
    await expect(jobCard.locator(".stepper .step.done")).toHaveCount(4);

    // Logs desplegables contienen los eventos reales del flujo
    await jobCard.locator("details.logs summary").click();
    await expect(jobCard.locator(".log-pre")).toContainText("tier1-3way");
  });

  test("Flujo Power User (CLI local compliant) + bloqueo 🔴 + persistencia SQLite tras recarga", async ({
    page,
  }) => {
    await page.goto("/");

    // Desde Inspector -> botón "Pedir / crear un mod" pre-rellena el formulario
    await page.getByRole("tab", { name: /Inspector/ }).click();
    await page.getByRole("button", { name: "anomalyco/hex" }).click();
    await page.getByRole("button", { name: /Pedir \/ crear un mod/ }).click();

    await expect(page.locator("#tab-creator")).toHaveClass(/active/);
    await expect(page.locator("#req-repo")).toHaveValue("anomalyco/hex");

    // Crear petición usando suscripción propia (codex CLI local)
    await page.locator("#req-name").fill("Pausar Discord");
    await page
      .locator("#req-prompt")
      .fill("Silenciar automáticamente Discord y juegos sin controles multimedia al empezar a dictar.");
    await page.locator("#req-local-cli").selectOption("codex");
    await page.getByRole("button", { name: "Encolar y validar petición" }).click();

    await expect(page.locator("#tab-queue")).toHaveClass(/active/);
    const cliJobCard = page.locator("#job-list article.card").filter({ hasText: "hex-pausar-discord" }).first();
    await expect(cliJobCard).toContainText("💻 Listo para tu CLI local");
    await expect(cliJobCard.locator(".cmd-box code")).toContainText("npx forgeware create anomalyco/hex");
    await expect(cliJobCard.locator(".cmd-box code")).toContainText("--agent local-cli --local-cli codex --submit");

    // Probar también envío de repo 🔴 incompatible en el creador → debe bloquearse
    await page.getByRole("tab", { name: /Pedir \/ Crear Mod/ }).click();
    await page.locator("#req-repo").fill("example/closed-app");
    await page.locator("#req-name").fill("Intento Cerrado");
    await page.locator("#req-prompt").fill("Intentar crear un mod sobre un repositorio sin licencia open source.");
    await page.getByRole("button", { name: "Encolar y validar petición" }).click();

    await expect(page.locator("#tab-queue")).toHaveClass(/active/);
    const redJobCard = page.locator("#job-list article.card").filter({ hasText: "closed-app-intento-cerrado" }).first();
    await expect(redJobCard).toContainText("🔴 Bloqueado");
    await expect(redJobCard).toContainText("INCOMPATIBLE");

    // Recarga completa del navegador → SQLite mantiene todo el historial en la cola
    await page.reload();
    await page.getByRole("tab", { name: /Cola y Semáforo/ }).click();
    await expect(page.locator("#job-list article.card").filter({ hasText: "hex-pausar-discord" }).first()).toBeVisible();
    await expect(page.locator("#job-list article.card").filter({ hasText: "closed-app-intento-cerrado" }).first()).toBeVisible();
  });
});
