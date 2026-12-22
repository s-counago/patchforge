import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/** Every file Studio serves. Nothing else on disk is reachable. */
export const STUDIO_ASSETS: Record<string, { file: string; type: string }> = {
  "/": { file: "studio/index.html", type: "text/html; charset=utf-8" },
  "/studio.css": { file: "studio/studio.css", type: "text/css; charset=utf-8" },
  "/studio.js": { file: "studio/studio.js", type: "text/javascript; charset=utf-8" },
  "/base.css": { file: "web/base.css", type: "text/css; charset=utf-8" },
  "/diff.js": { file: "web/diff.js", type: "text/javascript; charset=utf-8" },
  "/icon.svg": { file: "web/icon.svg", type: "image/svg+xml" },
  "/fonts/archivo.woff2": { file: "web/fonts/archivo.woff2", type: "font/woff2" },
};

type SeaModule = { isSea(): boolean; getRawAsset(key: string): ArrayBuffer };

function loadSea(): SeaModule | null {
  try {
    const sea = createRequire(process.execPath)("node:sea") as SeaModule;
    return sea.isSea() ? sea : null;
  } catch {
    return null;
  }
}

/** Reads from inside the executable when Studio ships as a single file, or from the package. */
export function readStudioAsset(file: string): Buffer {
  const sea = loadSea();
  if (sea) return Buffer.from(sea.getRawAsset(file));
  return fs.readFileSync(path.resolve(import.meta.dirname, "..", "..", file));
}
