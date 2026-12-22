import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { createStudioServer } from "./server.ts";

/** The website links here, so the port is fixed unless someone overrides it. */
export const STUDIO_PORT = 3737;

function openBrowser(url: string): void {
  const [file, args] =
    process.platform === "win32"
      ? [path.join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe"), [url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  spawn(file as string, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

async function isStudioRunning(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
    return ((await res.json()) as { service?: string }).service === "forgeware-studio";
  } catch {
    return false;
  }
}

export async function startStudio(opts?: { homeDir?: string; port?: number; open?: boolean }): Promise<void> {
  const port = opts?.port ?? STUDIO_PORT;
  const url = `http://127.0.0.1:${port}`;
  const homeDir = path.resolve(opts?.homeDir ?? path.join(os.homedir(), "Forgeware"));
  const open = opts?.open ?? true;

  if (await isStudioRunning(url)) {
    console.log(`Forgeware Studio is already running at ${url}`);
    if (open) openBrowser(url);
    return;
  }

  const studio = createStudioServer({ homeDir });
  await new Promise<void>((resolve, reject) => {
    studio.server.once("error", (err: NodeJS.ErrnoException) =>
      reject(
        err.code === "EADDRINUSE"
          ? new Error(`Another program is using port ${port}. Close it, or start Studio with --port.`)
          : err,
      ),
    );
    studio.server.listen(port, "127.0.0.1", resolve);
  });
  console.log(`\nForgeware Studio is running at ${url}\nYour mods are saved in ${homeDir}\n\nKeep this window open while you use it. Press Ctrl+C to quit.\n`);
  if (open) openBrowser(url);

  const stop = (): void => {
    void studio.close().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
