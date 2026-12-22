import { startStudio } from "./start.ts";

/** Entry point of the double-click Studio app. */
startStudio({ open: !process.argv.includes("--no-open") }).catch((err: unknown) => {
  console.error(`\n${err instanceof Error ? err.message : String(err)}\n\nPress Enter to close.`);
  process.stdin.once("data", () => process.exit(1));
});
