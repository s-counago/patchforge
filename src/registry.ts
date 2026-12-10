import fs from "node:fs";
import path from "node:path";
import { auditDiff, type AuditReport } from "./auditor.ts";
import {
  loadModConfig,
  loadModPatch,
  loadModSpec,
  loadModState,
  type ModConfig,
  type ModState,
} from "./schema.ts";

export interface CatalogModSummary {
  id: string;
  dir: string;
  relativeDir: string;
  config: ModConfig;
  state: ModState;
  audit: AuditReport;
}

export interface CatalogModDetail extends CatalogModSummary {
  specMarkdown: string;
  patchDiff: string;
}

function findModDirs(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const results: string[] = [];

  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (entries.some((e) => e.isFile() && e.name === "mod.yaml")) {
      results.push(dir);
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        walk(path.join(dir, entry.name));
      }
    }
  };

  walk(rootDir);
  return results.sort();
}

export function listCatalogMods(modsRoot: string): CatalogModSummary[] {
  const root = path.resolve(modsRoot);
  const dirs = findModDirs(root);
  const summaries: CatalogModSummary[] = [];

  for (const dir of dirs) {
    const config = loadModConfig(dir);
    const state = loadModState(dir);
    const patch = loadModPatch(dir);
    const audit = auditDiff(patch, config.auditPolicy);
    summaries.push({
      id: config.id,
      dir,
      relativeDir: path.relative(process.cwd(), dir).replace(/\\/g, "/"),
      config,
      state,
      audit,
    });
  }

  return summaries;
}

export function getCatalogModDetail(modsRoot: string, modId: string): CatalogModDetail | null {
  const mods = listCatalogMods(modsRoot);
  const found = mods.find((m) => m.id === modId);
  if (!found) return null;
  return {
    ...found,
    specMarkdown: loadModSpec(found.dir),
    patchDiff: loadModPatch(found.dir),
  };
}
