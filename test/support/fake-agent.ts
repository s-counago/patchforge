import fs from "node:fs";
import path from "node:path";

const SCRIPT = `
let prompt = "";
process.stdin.on("data", (d) => (prompt += d)).on("end", () => {
  console.log("editing files");
  if (prompt.includes("FAKE_AGENT_HANG")) return setInterval(() => {}, 1000);
  require("fs").writeFileSync("forgeware_mod.txt", "added by the mod\\n");
});
`;

/** Puts a stand-in "claude" first in PATH. Returns a function that undoes it. */
export function installFakeAgent(binDir: string): () => void {
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "fake.cjs"), SCRIPT);
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(binDir, "claude.cmd"), `@"${process.execPath}" "%~dp0fake.cjs"\r\n`);
  } else {
    fs.writeFileSync(path.join(binDir, "claude"), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/fake.cjs"\n`, { mode: 0o755 });
  }
  const before = process.env.PATH;
  // Real installs are left out, so tests never spend anyone's plan
  const kept = (before ?? "")
    .split(path.delimiter)
    .filter((dir) => !["claude", "codex", "agy"].some((n) => [n, `${n}.exe`, `${n}.cmd`].some((f) => fs.existsSync(path.join(dir, f)))));
  process.env.PATH = [binDir, ...kept].join(path.delimiter);
  return () => {
    process.env.PATH = before;
  };
}
