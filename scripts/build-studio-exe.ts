import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";
// @ts-expect-error postject ships no types
import { inject } from "postject";
import { STUDIO_ASSETS } from "../src/studio/assets.ts";

/**
 * Packs Forgeware Studio, its pages and Node.js itself into one Windows executable
 * (https://nodejs.org/api/single-executable-applications.html).
 */
const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, "dist-exe");
const exePath = path.join(outDir, "forgeware-studio-windows-x64.exe");

/**
 * Drops the Authenticode signature Node.js ships with. Injecting code invalidates it,
 * and a broken signature looks worse to Windows than none.
 */
function removeSignature(exe: Buffer): Buffer {
  const pe = exe.readUInt32LE(0x3c);
  if (exe.toString("latin1", pe, pe + 4) !== "PE\0\0" || exe.readUInt16LE(pe + 24) !== 0x20b) {
    throw new Error("Expected a 64-bit Windows executable");
  }
  const entry = pe + 24 + 112 + 4 * 8;
  const offset = exe.readUInt32LE(entry);
  const size = exe.readUInt32LE(entry + 4);
  if (offset === 0) return exe;
  if (offset + size !== exe.length) throw new Error("The signature is not at the end of the file");
  exe.fill(0, entry, entry + 8);
  return exe.subarray(0, offset);
}

if (process.platform !== "win32" || process.arch !== "x64") {
  throw new Error("Build the Windows app on Windows x64: it embeds the Node.js that runs this script");
}

fs.mkdirSync(outDir, { recursive: true });
const bundle = path.join(outDir, "studio.cjs");
const blob = path.join(outDir, "studio.blob");
const seaConfig = path.join(outDir, "sea.json");

await build({
  entryPoints: [path.join(root, "src", "studio", "app.ts")],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  define: { "import.meta.dirname": "__dirname" },
  logLevel: "warning",
});
fs.writeFileSync(
  seaConfig,
  JSON.stringify({
    main: bundle,
    output: blob,
    disableExperimentalSEAWarning: true,
    // Node.js notices mean nothing to someone who double-clicked an app
    execArgv: ["--no-warnings"],
    assets: Object.fromEntries(Object.values(STUDIO_ASSETS).map(({ file }) => [file, path.join(root, file)])),
  }),
);
execFileSync(process.execPath, ["--experimental-sea-config", seaConfig], { stdio: "inherit" });

fs.writeFileSync(exePath, removeSignature(fs.readFileSync(process.execPath)));
await inject(exePath, "NODE_SEA_BLOB", fs.readFileSync(blob), {
  sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
});

// Node.js for Windows is installed without its licence file
const nodeLicense = await fetch(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`);
if (!nodeLicense.ok) throw new Error(`Could not download the Node.js licence: ${nodeLicense.status}`);
const licenses = [
  ["yaml", path.join(root, "node_modules", "yaml", "LICENSE")],
  ["Archivo font", path.join(root, "web", "fonts", "OFL.txt")],
  ["Forgeware", path.join(root, "LICENSE")],
] as const;
fs.writeFileSync(
  path.join(outDir, "LICENSES.txt"),
  [
    `===== Node.js =====\n\n${await nodeLicense.text()}`,
    ...licenses.map(([name, file]) => `===== ${name} =====\n\n${fs.readFileSync(file, "utf8")}`),
  ].join("\n\n"),
);

const exe = fs.readFileSync(exePath);
const sha256 = crypto.createHash("sha256").update(exe).digest("hex");
fs.writeFileSync(`${exePath}.sha256`, `${sha256}  ${path.basename(exePath)}\n`);
console.log(`${exePath}\n${(exe.length / 1024 / 1024).toFixed(0)} MB, SHA-256 ${sha256}`);
