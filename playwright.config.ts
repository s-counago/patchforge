import { defineConfig } from "@playwright/test";
import fs from "node:fs";

const hasSystemChrome =
  process.platform === "win32" &&
  (fs.existsSync("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe") ||
    fs.existsSync("C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"));

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  use: {
    baseURL: "http://127.0.0.1:3798",
    headless: true,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    ...(hasSystemChrome && !process.env.CI ? { channel: "chrome" } : {}),
  },
  webServer: {
    command: "node --experimental-strip-types e2e/start-e2e-env.ts",
    url: "http://127.0.0.1:3737/api/health",
    reuseExistingServer: false,
    timeout: 20_000,
  },
});
