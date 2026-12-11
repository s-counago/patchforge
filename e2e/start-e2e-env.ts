import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createPortalServer } from "../src/web/server.ts";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Creates a real local Git repository mirroring `anomalyco/hex` v3.6.0 -> v3.7.0
 * (including the adjacent `mod persistence;` edit that triggers Tier 1B 3-way merge)
 * plus a local mods/ directory and a local mock GitHub REST API server.
 */
function setupLocalGitFixtures(tempRoot: string): {
  upstreamRoot: string;
  modsRoot: string;
  v360Sha: string;
  v370Sha: string;
} {
  const upstreamRoot = path.join(tempRoot, "upstreams");
  const hexRepoDir = path.join(upstreamRoot, "anomalyco", "hex");
  fs.mkdirSync(path.join(hexRepoDir, "src", "history"), { recursive: true });

  runGit(hexRepoDir, ["init", "-b", "dev"]);
  runGit(hexRepoDir, ["config", "user.name", "Hex Maintainer"]);
  runGit(hexRepoDir, ["config", "user.email", "hex@example.com"]);

  // v3.6.0 base
  fs.writeFileSync(
    path.join(hexRepoDir, "src", "history.rs"),
    [
      "pub mod captures;",
      "#[cfg(target_os = \"macos\")]",
      "pub(crate) mod paste_source;",
      "pub mod playback;",
      "pub mod recordings;",
      "pub mod stats;",
      "",
      "pub struct HistoryStore;",
      "impl HistoryStore {",
      "    pub fn record(&mut self, text: &str) {",
      "        self.save(text);",
      "    }",
      "    fn save(&mut self, _text: &str) {}",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  runGit(hexRepoDir, ["add", "."]);
  runGit(hexRepoDir, ["commit", "-m", "Hex v3.6.0"]);
  runGit(hexRepoDir, ["tag", "v3.6.0"]);
  const v360Sha = runGit(hexRepoDir, ["rev-parse", "HEAD"]).trim();

  // Create real mod patch on v3.6.0
  fs.writeFileSync(
    path.join(hexRepoDir, "src", "history", "daily_markdown_log.rs"),
    [
      "pub fn append_log(text: &str) {",
      "    let _ = text.trim();",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(hexRepoDir, "src", "history.rs"),
    [
      "pub mod captures;",
      "#[cfg(target_os = \"macos\")]",
      "pub(crate) mod paste_source;",
      "pub mod playback;",
      "pub mod daily_markdown_log;",
      "pub mod recordings;",
      "pub mod stats;",
      "",
      "pub struct HistoryStore;",
      "impl HistoryStore {",
      "    pub fn record(&mut self, text: &str) {",
      "        daily_markdown_log::append_log(text);",
      "        self.save(text);",
      "    }",
      "    fn save(&mut self, _text: &str) {}",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  runGit(hexRepoDir, ["add", "-N", "src/history/daily_markdown_log.rs"]);
  const v360Patch = runGit(hexRepoDir, ["diff", "--binary", "HEAD"]);
  runGit(hexRepoDir, ["reset", "--hard", "HEAD"]);
  runGit(hexRepoDir, ["clean", "-fd"]);

  // v3.7.0 upstream inserts `mod persistence;` right above `pub mod playback;`
  // so plain `git apply` fails and Tier 1B (`git apply --3way`) must resolve it at 0 tokens!
  fs.writeFileSync(
    path.join(hexRepoDir, "src", "history.rs"),
    [
      "pub mod captures;",
      "mod deferred;",
      "#[cfg(target_os = \"macos\")]",
      "pub(crate) mod paste_source;",
      "mod persistence;",
      "pub mod playback;",
      "pub mod recordings;",
      "pub mod stats;",
      "",
      "pub struct HistoryStore;",
      "impl HistoryStore {",
      "    pub fn record(&mut self, text: &str) {",
      "        self.save(text);",
      "    }",
      "    fn save(&mut self, _text: &str) {}",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  runGit(hexRepoDir, ["add", "."]);
  runGit(hexRepoDir, ["commit", "-m", "Hex v3.7.0 refactor"]);
  runGit(hexRepoDir, ["tag", "v3.7.0"]);
  const v370Sha = runGit(hexRepoDir, ["rev-parse", "HEAD"]).trim();

  // Create isolated mods/ directory with the v3.6.0 mod ready to sync to v3.7.0
  const modsRoot = path.join(tempRoot, "mods");
  const modDir = path.join(modsRoot, "anomalyco-hex", "daily-markdown-log");
  fs.mkdirSync(modDir, { recursive: true });
  fs.writeFileSync(
    path.join(modDir, "mod.yaml"),
    [
      "schemaVersion: 1",
      "id: hex-daily-markdown-log",
      'name: "Hex+ Auto-Log Diario en Markdown"',
      'description: "Guarda cada dictado en %USERPROFILE%\\\\HexLogs\\\\YYYY-MM-DD.md sin red ni dependencias."',
      "upstream:",
      "  repo: anomalyco/hex",
      "  strategy: releases",
      '  tagPattern: "^v\\\\d+\\\\.\\\\d+\\\\.\\\\d+$"',
      "  ignorePrereleases: true",
      "  fallbackBranch: dev",
      "platforms:",
      "  windows-x64:",
      '    artifactPath: "target/release/hex.exe"',
      '    outputNamePattern: "hex-daily-log-{version}-windows-x64.exe"',
      "auditPolicy:",
      "  allowNetworkCalls: false",
      "  allowProcessSpawn: false",
      "  allowUnsafeCode: false",
      "  allowDependencyChanges: false",
      "  allowBuildScriptChanges: false",
      "  allowedPaths:",
      '    - "src/history.rs"',
      '    - "src/history/daily_markdown_log.rs"',
      "budget:",
      "  maxAttempts: 3",
      "  maxEstimatedCostUsd: 0.5",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(modDir, "spec.md"),
    "# Mod: Hex+ Auto-Log Diario en Markdown\n\nGuarda cada dictado en %USERPROFILE%\\HexLogs\\YYYY-MM-DD.md.\n",
    "utf8",
  );
  fs.writeFileSync(path.join(modDir, "patch.diff"), v360Patch, "utf8");
  fs.writeFileSync(
    path.join(modDir, "state.json"),
    JSON.stringify(
      {
        lastVerifiedTag: "v3.6.0",
        lastVerifiedSha: v360Sha,
        lastSyncAt: "2026-12-10T10:00:00.000Z",
        lastSyncTier: "tier1-git-apply",
        lastAuditPassed: true,
        lastAuditSummary: "Inicializado sobre v3.6.0",
      },
      null,
      2,
    ),
    "utf8",
  );

  return { upstreamRoot, modsRoot, v360Sha, v370Sha };
}

function startMockGitHubApi(v370Sha: string): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    // 🟢 GREEN repo: anomalyco/hex (with mixed releases trap!)
    if (pathname === "/repos/anomalyco/hex") {
      return json(200, {
        full_name: "anomalyco/hex",
        default_branch: "dev",
        language: "Rust",
        archived: false,
        license: { spdx_id: "MIT" },
      });
    }
    if (pathname === "/repos/anomalyco/hex/releases") {
      return json(200, [
        {
          tag_name: "ios-beta-8d93b965",
          name: "Hex Mobile Beta",
          draft: false,
          prerelease: true,
          published_at: "2026-12-10T00:00:00Z",
          html_url: "https://github.com/anomalyco/hex/releases/tag/ios-beta-8d93b965",
          assets: [],
        },
        {
          tag_name: "ios-cohere-nano-v1",
          name: "Hex Mobile Model",
          draft: false,
          prerelease: false,
          published_at: "2026-12-07T18:00:00Z",
          html_url: "https://github.com/anomalyco/hex/releases/tag/ios-cohere-nano-v1",
          assets: [],
        },
        {
          tag_name: "v3.7.0",
          name: "Hex 3.7.0",
          draft: false,
          prerelease: false,
          published_at: "2026-12-07T20:00:00Z",
          html_url: "https://github.com/anomalyco/hex/releases/tag/v3.7.0",
          assets: [{ name: "hex-3.7.0-windows-x64.exe", browser_download_url: "https://example.com/hex.exe" }],
        },
      ]);
    }
    if (pathname === "/repos/anomalyco/hex/tags") {
      return json(200, [{ name: "v3.7.0", commit: { sha: v370Sha } }]);
    }
    if (pathname === "/repos/anomalyco/hex/git/ref/tags/v3.7.0") {
      return json(200, { object: { sha: v370Sha } });
    }
    if (pathname === "/repos/anomalyco/hex/contents") {
      return json(200, [
        { name: "Cargo.toml", type: "file" },
        { name: "android", type: "dir" },
      ]);
    }
    if (pathname === "/repos/anomalyco/hex/contents/.github/workflows") {
      return json(200, [
        { name: "check-windows.yml" },
        { name: "check-linux.yml" },
        { name: "build-desktop.yml" },
      ]);
    }

    // 🟡 YELLOW repo: example/foss-push-app (has google-services.json, no CI workflows)
    if (pathname === "/repos/example/foss-push-app") {
      return json(200, {
        full_name: "example/foss-push-app",
        default_branch: "main",
        language: "Kotlin",
        archived: false,
        license: { spdx_id: "Apache-2.0" },
      });
    }
    if (pathname === "/repos/example/foss-push-app/releases") return json(200, []);
    if (pathname === "/repos/example/foss-push-app/tags") {
      return json(200, [{ name: "v1.2.0", commit: { sha: "abc123" } }]);
    }
    if (pathname === "/repos/example/foss-push-app/contents") {
      return json(200, [
        { name: "android", type: "dir" },
        { name: "google-services.json", type: "file" },
      ]);
    }
    if (pathname === "/repos/example/foss-push-app/contents/.github/workflows") return json(404, {});

    // 🔴 RED repo: example/closed-app (no open-source license)
    if (pathname === "/repos/example/closed-app") {
      return json(200, {
        full_name: "example/closed-app",
        default_branch: "main",
        language: "TypeScript",
        archived: false,
        license: null,
      });
    }
    if (pathname === "/repos/example/closed-app/releases") return json(200, []);
    if (pathname === "/repos/example/closed-app/tags") return json(200, []);
    if (pathname === "/repos/example/closed-app/contents") return json(200, [{ name: "package.json", type: "file" }]);
    if (pathname === "/repos/example/closed-app/contents/.github/workflows") return json(404, {});

    // Rolling release feed for hex-daily-markdown-log-latest on s-counago/patchforge
    if (pathname === "/repos/s-counago/patchforge/releases/tags/hex-daily-markdown-log-latest") {
      const feed = {
        modId: "hex-daily-markdown-log",
        modName: "Hex+ Auto-Log Diario en Markdown",
        upstream: "anomalyco/hex",
        upstreamTag: "v3.7.0",
        version: "3.7.0",
        platform: "windows-x64",
        fileName: "hex-daily-log-3.7.0-windows-x64.exe",
        sizeBytes: 26_214_400,
        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        tierUsed: "tier1-3way",
        downloadUrl:
          "https://github.com/s-counago/patchforge/releases/download/hex-daily-markdown-log-v3.7.0/hex-daily-log-3.7.0-windows-x64.exe",
        workflowRunUrl: "https://github.com/s-counago/patchforge/actions/runs/999888777",
        builtAt: "2026-12-11T06:30:00Z",
      };
      return json(200, {
        tag_name: "hex-daily-markdown-log-latest",
        name: "Hex+ Auto-Log Diario en Markdown (latest -> v3.7.0)",
        body: `Release verificado.\n<!-- patchforge-feed: ${JSON.stringify(feed)} -->`,
        draft: false,
        prerelease: true,
        published_at: "2026-12-11T06:30:00Z",
        html_url: "https://github.com/s-counago/patchforge/releases/tag/hex-daily-markdown-log-v3.7.0",
        assets: [],
      });
    }

    return json(404, { message: `Mock GitHub route not found: ${pathname}` });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function main(): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "patchforge-e2e-"));
  const { upstreamRoot, modsRoot, v370Sha } = setupLocalGitFixtures(tempRoot);
  const mockGh = await startMockGitHubApi(v370Sha);

  process.env.PATCHFORGE_GITHUB_API_BASE = mockGh.baseUrl;
  process.env.PATCHFORGE_LOCAL_UPSTREAM_ROOT = upstreamRoot;

  const dbPath = path.join(tempRoot, "e2e.sqlite");
  const portal = createPortalServer({ dbPath, modsRoot });

  const port = Number(process.env.E2E_PORT ?? 3799);
  portal.server.listen(port, "127.0.0.1", () => {
    console.log(`[E2E] Portal real listo en http://127.0.0.1:${port}`);
    console.log(`[E2E] Mock GitHub API en ${mockGh.baseUrl}`);
    console.log(`[E2E] Git upstream fixture en ${upstreamRoot}`);
  });

  const cleanup = async () => {
    await portal.close();
    await new Promise<void>((resolve) => mockGh.server.close(() => resolve()));
    fs.rmSync(tempRoot, { recursive: true, force: true });
    process.exit(0);
  };

  process.on("SIGINT", () => void cleanup());
  process.on("SIGTERM", () => void cleanup());
}

void main();
