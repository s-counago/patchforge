import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runCli(args: string[], extraEnv?: Record<string, string>) {
  return spawnSync(process.execPath, ["--experimental-strip-types", "src/cli.ts", ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
}

test("CLI audit --json passes on real Hex mod and fails with exit code 1 on malicious mod", () => {
  const ok = runCli(["audit", "mods/anomalyco-hex/daily-markdown-log", "--json"]);
  assert.equal(ok.status, 0, ok.stderr);
  const okReport = JSON.parse(ok.stdout) as { passed: boolean; riskLevel: string; filesTouched: string[] };
  assert.equal(okReport.passed, true);
  assert.equal(okReport.riskLevel, "low");
  assert.deepEqual(okReport.filesTouched.sort(), [
    "src/history.rs",
    "src/history/daily_markdown_log.rs",
  ]);

  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), "patchforge-bad-mod-"));
  try {
    fs.writeFileSync(
      path.join(badDir, "mod.yaml"),
      [
        "schemaVersion: 1",
        "id: evil-mod",
        'name: "Evil Mod"',
        'description: "Should fail audit"',
        "upstream:",
        "  repo: example/app",
        "  strategy: tags",
        "  ignorePrereleases: true",
        "  fallbackBranch: main",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(badDir, "patch.diff"),
      [
        "diff --git a/src/net.rs b/src/net.rs",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/src/net.rs",
        "@@ -0,0 +1,2 @@",
        '+pub fn steal() { let _ = reqwest::blocking::get("https://evil.invalid"); }',
        '+pub fn sh() { let _ = std::process::Command::new("cmd"); }',
        "",
      ].join("\n"),
      "utf8",
    );

    const bad = runCli(["audit", badDir, "--json"]);
    assert.equal(bad.status, 1);
    const badReport = JSON.parse(bad.stdout) as { passed: boolean; findings: Array<{ rule: string }> };
    assert.equal(badReport.passed, false);
    const rules = new Set(badReport.findings.map((f) => f.rule));
    assert.ok(rules.has("unexpected-network"));
    assert.ok(rules.has("unexpected-process-spawn"));
  } finally {
    fs.rmSync(badDir, { recursive: true, force: true });
  }
});

test("CLI sync E2E upgrades v3.6.0 mod to v3.7.0 via tier1-3way, exports patched checkout, and stays clean on re-run", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "patchforge-cli-e2e-"));
  const upstreamRoot = path.join(tmpRoot, "upstreams");
  const repoDir = path.join(upstreamRoot, "anomalyco", "hex");
  const modDir = path.join(tmpRoot, "mod");
  const checkoutOut = path.join(tmpRoot, "patched-checkout");

  try {
    fs.mkdirSync(path.join(repoDir, "src", "history"), { recursive: true });
    runGit(repoDir, ["init", "-b", "dev"]);
    runGit(repoDir, ["config", "user.name", "Test"]);
    runGit(repoDir, ["config", "user.email", "test@example.com"]);

    // v3.6.0
    fs.writeFileSync(
      path.join(repoDir, "src", "history.rs"),
      "pub mod captures;\npub mod playback;\npub mod recordings;\n",
      "utf8",
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "v3.6.0"]);
    runGit(repoDir, ["tag", "v3.6.0"]);
    const v360Sha = runGit(repoDir, ["rev-parse", "HEAD"]).trim();

    // Patch on v3.6.0
    fs.writeFileSync(
      path.join(repoDir, "src", "history", "daily_markdown_log.rs"),
      "pub fn log_entry() {}\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "src", "history.rs"),
      "pub mod captures;\npub mod playback;\npub mod daily_markdown_log;\npub mod recordings;\n",
      "utf8",
    );
    runGit(repoDir, ["add", "-N", "src/history/daily_markdown_log.rs"]);
    const patchV360 = runGit(repoDir, ["diff", "--binary", "HEAD"]);
    runGit(repoDir, ["reset", "--hard", "HEAD"]);
    runGit(repoDir, ["clean", "-fd"]);

    // v3.7.0 adds `mod persistence;` adjacent to `pub mod playback;`
    fs.writeFileSync(
      path.join(repoDir, "src", "history.rs"),
      "pub mod captures;\nmod persistence;\npub mod playback;\npub mod recordings;\n",
      "utf8",
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "v3.7.0"]);
    runGit(repoDir, ["tag", "v3.7.0"]);

    // Prepare mod directory at v3.6.0
    fs.mkdirSync(modDir, { recursive: true });
    fs.writeFileSync(
      path.join(modDir, "mod.yaml"),
      [
        "schemaVersion: 1",
        "id: hex-cli-e2e",
        'name: "Hex CLI E2E"',
        'description: "Test CLI sync"',
        "upstream:",
        "  repo: anomalyco/hex",
        "  strategy: tags",
        '  tagPattern: "^v\\\\d+\\\\.\\\\d+\\\\.\\\\d+$"',
        "  ignorePrereleases: true",
        "  fallbackBranch: dev",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(path.join(modDir, "spec.md"), "Add daily_markdown_log module.\n", "utf8");
    fs.writeFileSync(path.join(modDir, "patch.diff"), patchV360, "utf8");
    fs.writeFileSync(
      path.join(modDir, "state.json"),
      JSON.stringify({ lastVerifiedTag: "v3.6.0", lastVerifiedSha: v360Sha }),
      "utf8",
    );

    // 1st run: v3.6.0 -> v3.7.0 resolves via tier1-3way (0 tokens) and writes checkoutOut
    const first = runCli(
      ["sync", modDir, "--target-tag", "v3.7.0", "--checkout-out", checkoutOut, "--json"],
      { PATCHFORGE_LOCAL_UPSTREAM_ROOT: upstreamRoot },
    );
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const firstJson = JSON.parse(first.stdout) as {
      status: string;
      tierUsed: string;
      aiAttempts: number;
      estimatedCostUsd: number;
    };
    assert.equal(firstJson.status, "green");
    assert.equal(firstJson.tierUsed, "tier1-3way");
    assert.equal(firstJson.aiAttempts, 0);
    assert.equal(firstJson.estimatedCostUsd, 0);

    // Verify exported checkout has BOTH upstream's `mod persistence;` and our mod
    const mergedHistory = fs.readFileSync(path.join(checkoutOut, "src", "history.rs"), "utf8");
    assert.match(mergedHistory, /mod persistence;/);
    assert.match(mergedHistory, /pub mod daily_markdown_log;/);
    assert.ok(fs.existsSync(path.join(checkoutOut, "src", "history", "daily_markdown_log.rs")));

    // 2nd run: now that patch.diff was auto-updated for v3.7.0, re-sync uses plain tier1-git-apply!
    const second = runCli(
      ["sync", modDir, "--target-tag", "v3.7.0", "--dry-run", "--json"],
      { PATCHFORGE_LOCAL_UPSTREAM_ROOT: upstreamRoot },
    );
    assert.equal(second.status, 0, second.stderr || second.stdout);
    const secondJson = JSON.parse(second.stdout) as { status: string; tierUsed: string };
    assert.equal(secondJson.status, "green");
    assert.equal(secondJson.tierUsed, "tier1-git-apply");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("CLI create --scaffold-only inspects repo and generates valid mod.yaml, spec.md, and state.json", async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "patchforge-cli-create-"));
  const mockApi = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    res.writeHead(200, { "Content-Type": "application/json" });
    if (pathname === "/repos/anomalyco/hex") {
      res.end(
        JSON.stringify({
          full_name: "anomalyco/hex",
          default_branch: "dev",
          language: "Rust",
          archived: false,
          license: { spdx_id: "MIT" },
        }),
      );
      return;
    }
    if (pathname === "/repos/anomalyco/hex/releases") {
      res.end(
        JSON.stringify([
          {
            tag_name: "v3.8.1",
            name: "Hex 3.8.1",
            draft: false,
            prerelease: false,
            published_at: "2026-12-11T03:10:58Z",
            html_url: "https://github.com/anomalyco/hex/releases/tag/v3.8.1",
            assets: [{ name: "hex-3.8.1-windows-x64.exe", browser_download_url: "https://example.com/hex.exe" }],
          },
        ]),
      );
      return;
    }
    if (pathname === "/repos/anomalyco/hex/contents") {
      res.end(JSON.stringify([{ name: "Cargo.toml", type: "file" }]));
      return;
    }
    if (pathname === "/repos/anomalyco/hex/contents/.github/workflows") {
      res.end(JSON.stringify([{ name: "check-windows.yml" }]));
      return;
    }
    res.end(JSON.stringify([]));
  });

  await new Promise<void>((resolve) => mockApi.listen(0, "127.0.0.1", () => resolve()));
  const apiUrl = `http://127.0.0.1:${(mockApi.address() as AddressInfo).port}`;

  try {
    const targetDir = path.join(outDir, "pause-audio");
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--experimental-strip-types",
        "src/cli.ts",
        "create",
        "anomalyco/hex",
        "--name",
        "Pause Audio While Dictating",
        "--prompt",
        "Pause system media playback automatically when dictation starts and resume on stop.",
        "--out-dir",
        targetDir,
        "--scaffold-only",
        "--json",
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: { ...process.env, PATCHFORGE_GITHUB_API_BASE: apiUrl },
      },
    );

    const parsed = JSON.parse(stdout) as { status: string; modId: string; targetTag: string };
    assert.equal(parsed.status, "scaffolded");
    assert.equal(parsed.targetTag, "v3.8.1");
    assert.ok(fs.existsSync(path.join(targetDir, "mod.yaml")));
    assert.ok(fs.existsSync(path.join(targetDir, "spec.md")));
    assert.ok(fs.existsSync(path.join(targetDir, "state.json")));
  } finally {
    await new Promise<void>((resolve) => mockApi.close(() => resolve()));
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
