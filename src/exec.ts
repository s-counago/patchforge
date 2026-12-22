import fs from "node:fs";
import path from "node:path";

/**
 * Absolute path of a program, looked up in PATH only. Spawning a bare name on Windows also
 * searches the working directory, so an upstream repo shipping its own git.exe or claude.exe
 * would be executed.
 */
export function findProgram(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d));
  const extensions = process.platform === "win32" ? [".exe", ".cmd"] : [""];
  for (const ext of extensions) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name + ext);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (process.platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Not in this directory
      }
    }
  }
  return null;
}

let gitPath: string | undefined;

export function gitProgram(): string {
  if (!gitPath) {
    const found = findProgram("git");
    if (!found) throw new Error("Git is not installed on this computer. Get it from https://git-scm.com/downloads");
    gitPath = found;
  }
  return gitPath;
}
