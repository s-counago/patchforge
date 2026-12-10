import { createPortalServer } from "./server.ts";

const port = Number(process.env.PORT ?? 3737);
const host = process.env.HOST ?? "127.0.0.1";
const dbPath = process.env.PATCHFORGE_DB_PATH || undefined;
const modsRoot = process.env.PATCHFORGE_MODS_ROOT || undefined;

const handle = createPortalServer({ dbPath, modsRoot });

handle.server.listen(port, host, () => {
  console.log(`\n🟢 PatchForge Portal escuchando en http://${host}:${port}`);
  console.log(`   - Catálogo Normi + Inspector 🟢/🟡/🔴 + Cola SQLite + Semáforo SSE\n`);
});

const shutdown = async (): Promise<void> => {
  console.log("\nCerrando PatchForge Portal...");
  await handle.close();
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
