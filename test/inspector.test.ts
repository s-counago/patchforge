import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { inspectRepository } from "../src/github.ts";
import {
  analyzeEnvExampleFiles,
  analyzeThirdPartySdks,
  analyzeWorkflowSecrets,
  classifyCiSecret,
  decodeBase64Utf8,
  detectBuildSystemsFromTree,
  selectCandidateFilesToFetch,
  type RepoTreeEntry,
} from "../src/inspector.ts";

function toGitHubBase64Content(text: string): {
  type: "file";
  encoding: "base64";
  size: number;
  content: string;
} {
  const buf = Buffer.from(text, "utf8");
  // Wrap every 60 chars with \n just like real GitHub REST API `/contents/{path}`
  const rawB64 = buf.toString("base64");
  const wrapped = rawB64.replace(/(.{60})/g, "$1\n");
  return {
    type: "file",
    encoding: "base64",
    size: buf.byteLength,
    content: wrapped,
  };
}

test("decodeBase64Utf8 decodes multiline UTF-8 payloads and rejects >200KB payloads", () => {
  const sample = "Descripción en español con acentos (áéíóú, ñ) y emojis 🟢🦀\nLínea 2";
  const payload = toGitHubBase64Content(sample);
  assert.equal(decodeBase64Utf8(payload.content), sample);

  const oversized = Buffer.alloc(205 * 1024, "a").toString("base64");
  assert.equal(decodeBase64Utf8(oversized), null);
});

test("detectBuildSystemsFromTree and selectCandidateFilesToFetch support monorepos and respect 6-file cap", () => {
  const entries: RepoTreeEntry[] = [
    { path: ".github/workflows/stale.yml", type: "blob", size: 600 },
    { path: ".github/workflows/labeler.yml", type: "blob", size: 500 },
    { path: ".github/workflows/ci.yml", type: "blob", size: 1200 },
    { path: ".github/workflows/build-windows.yml", type: "blob", size: 1800 },
    { path: ".github/workflows/release.yml", type: "blob", size: 2200 },
    { path: "Cargo.toml", type: "blob", size: 950 },
    { path: "package.json", type: "blob", size: 1100 },
    { path: "src-tauri/tauri.conf.json", type: "blob", size: 800 },
    { path: "android/app/build.gradle.kts", type: "blob", size: 2400 },
    { path: ".env.example", type: "blob", size: 300 },
    { path: "packages/huge/package.json", type: "blob", size: 250 * 1024 },
  ];

  const { buildSystems } = detectBuildSystemsFromTree(entries);
  assert.deepEqual(buildSystems, ["cargo", "npm", "gradle", "tauri"]);

  const selected = selectCandidateFilesToFetch(entries, 6);
  assert.equal(selected.length, 6);
  // Prioritizes ci / build / release workflows over stale / labeler
  assert.ok(!selected.includes(".github/workflows/stale.yml"));
  assert.ok(!selected.includes(".github/workflows/labeler.yml"));
  // Includes .env.example and primary root manifests
  assert.ok(selected.includes(".env.example"));
  assert.ok(selected.includes("Cargo.toml"));
  assert.ok(selected.includes("package.json"));
  // Never selects >200KB manifest
  assert.ok(!selected.includes("packages/huge/package.json"));
});

test("analyzeWorkflowSecrets classifies signing/release secrets vs build-required secrets", () => {
  assert.equal(classifyCiSecret("GITHUB_TOKEN"), "releaseOrSigningOnly");
  assert.equal(classifyCiSecret("APPLE_CERTIFICATE"), "releaseOrSigningOnly");
  assert.equal(classifyCiSecret("KEYSTORE_BASE64"), "releaseOrSigningOnly");
  assert.equal(classifyCiSecret("ANDROID_KEY_ALIAS"), "releaseOrSigningOnly");
  assert.equal(classifyCiSecret("WINDOWS_CERT_PFX"), "releaseOrSigningOnly");
  assert.equal(classifyCiSecret("FIREBASE_TOKEN"), "buildRequired");
  assert.equal(classifyCiSecret("PLAY_INTEGRITY_DECISION_KEY"), "buildRequired");
  assert.equal(classifyCiSecret("CLERK_SECRET_KEY"), "buildRequired");

  const workflowYaml = [
    "name: CI & Release",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Run unit tests",
    "        env:",
    "          # Commented secret ${{ secrets.SHOULD_BE_IGNORED }}",
    "          CUSTOM_TEST_LICENSE: ${{ secrets.CUSTOM_TEST_LICENSE }}",
    "          ALGOLIA_API_KEY: ${{ secrets.ALGOLIA_API_KEY }}",
    "        run: cargo test",
    "  publish:",
    "    runs-on: macos-latest",
    "    steps:",
    "      - name: Sign and publish GitHub Release",
    "        uses: softprops/action-gh-release@v2",
    "        env:",
    "          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
    "          APPLE_CERTIFICATE: ${{ secrets.APPLE_CERTIFICATE }}",
    "          DISCORD_WEBHOOK: ${{ secrets.DISCORD_WEBHOOK }}",
    "          SNAPCRAFT_UPLOAD_TOKEN: ${{ secrets.SNAPCRAFT_UPLOAD_TOKEN }}",
  ].join("\n");

  const res = analyzeWorkflowSecrets([
    { path: ".github/workflows/release.yml", content: workflowYaml },
  ]);

  assert.deepEqual(res.buildRequired.sort(), ["ALGOLIA_API_KEY", "CUSTOM_TEST_LICENSE"]);
  assert.deepEqual(res.releaseOrSigningOnly.sort(), [
    "APPLE_CERTIFICATE",
    "DISCORD_WEBHOOK",
    "GITHUB_TOKEN",
    "SNAPCRAFT_UPLOAD_TOKEN",
  ]);
  assert.ok(!res.buildRequired.includes("SHOULD_BE_IGNORED"));
  assert.ok(res.inferredServices.includes("Algolia"));
});

test("analyzeThirdPartySdks distinguishes hard blockers, FOSS-flavor warnings, and benign info SDKs", () => {
  const entries: RepoTreeEntry[] = [
    { path: "ios/Runner/GoogleService-Info.plist", type: "blob" },
    { path: "Cargo.toml", type: "blob" },
    { path: "package.json", type: "blob" },
    { path: "pubspec.yaml", type: "blob" },
    { path: "app/build.gradle.kts", type: "blob" },
  ];

  const cargoToml = [
    "[package]",
    'name = "sentry-named-app"',
    'version = "0.1.0"',
    "",
    "[dependencies]",
    'reqwest = { version = "0.12", features = ["json"] }',
    'sentry = "0.34"',
  ].join("\n");

  const packageJson = JSON.stringify({
    name: "hybrid-client",
    dependencies: {
      "@supabase/supabase-js": "^2.45.0",
      "@sentry/browser": "^8.0.0",
      openai: "^4.0.0",
      "@anthropic-ai/sdk": "^0.30.0",
    },
  });

  const pubspecYaml = [
    "name: mobile_shell",
    "dependencies:",
    "  flutter:",
    "    sdk: flutter",
    "  firebase_core: ^3.0.0",
    "  purchases_flutter: ^8.0.0",
  ].join("\n");

  // Play Integrity isolated in `playImplementation` alongside `foss` productFlavor -> warning (optional)
  const gradleFossOptional = [
    "android {",
    "  productFlavors {",
    '    create("foss") {}',
    '    create("play") {}',
    "  }",
    "}",
    "dependencies {",
    '  playImplementation("com.google.android.play:integrity:1.4.0")',
    '  implementation("com.google.android.gms:play-services-auth:21.0.0")',
    '  implementation("io.sentry:sentry-android:7.14.0")',
    "}",
  ].join("\n");

  const res = analyzeThirdPartySdks(entries, [
    { path: "Cargo.toml", content: cargoToml },
    { path: "package.json", content: packageJson },
    { path: "pubspec.yaml", content: pubspecYaml },
    { path: "app/build.gradle.kts", content: gradleFossOptional },
  ]);

  // No hard blocker when Play Integrity is clearly scoped to `playImplementation` with a `foss` flavor
  assert.equal(
    res.findings.some((f) => f.severity === "blocker"),
    false,
  );
  assert.ok(res.externalServices.includes("Firebase"));
  assert.ok(res.externalServices.includes("Supabase"));
  assert.ok(res.externalServices.includes("RevenueCat"));
  assert.ok(res.externalServices.includes("Google Play Services"));

  // Informational SDKs (Sentry, reqwest, openai, @anthropic-ai/sdk) stay severity === "info"
  const infoNames = new Set(
    res.findings.filter((f) => f.severity === "info").map((f) => f.name),
  );
  assert.ok(infoNames.has("reqwest"));
  assert.ok(infoNames.has("sentry"));
  assert.ok(infoNames.has("@sentry/browser"));
  assert.ok(infoNames.has("sentry-android"));
  assert.ok(infoNames.has("openai"));
  assert.ok(infoNames.has("@anthropic-ai/sdk"));
});

test("analyzeEnvExampleFiles flags server/SaaS backend env vars while ignoring comments and BYOK keys", () => {
  const envContent = [
    "# Database & Auth",
    "PORT=3000",
    "DATABASE_URL=postgresql://localhost:5432/prod",
    "POSTGRES_PASSWORD=supersecret",
    "REDIS_URL=redis://localhost:6379",
    "SUPABASE_SERVICE_ROLE_KEY=eyJ...",
    "NEXTAUTH_SECRET=changeme",
    "CLERK_SECRET_KEY=sk_live_123",
    "# Optional BYOK & telemetry",
    "OPENAI_API_KEY=",
    "SENTRY_DSN=",
  ].join("\n");

  const res = analyzeEnvExampleFiles([{ path: ".env.example", content: envContent }]);
  assert.deepEqual(res.requiredEnvVars, [
    "DATABASE_URL",
    "POSTGRES_PASSWORD",
    "REDIS_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "NEXTAUTH_SECRET",
    "CLERK_SECRET_KEY",
  ]);
  assert.ok(res.inferredServices.includes("Supabase"));
  assert.ok(res.inferredServices.includes("Clerk"));
  assert.equal(
    res.findings.filter((f) => f.severity === "warning").length,
    6,
  );
  assert.equal(
    res.findings.filter((f) => f.severity === "info").length,
    2,
  );
});

test("inspectRepository Deep Scan v2 classifies Rust green, Firebase Android yellow, Play Integrity red, SaaS env yellow, and root-fallback", async () => {
  const mockServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    // -------------------------------------------------------------------------
    // 1) Clean self-contained Rust desktop repo (anomalyco/hex) -> GREEN
    // -------------------------------------------------------------------------
    if (pathname === "/repos/anomalyco/hex") {
      return sendJson(200, {
        full_name: "anomalyco/hex",
        default_branch: "dev",
        language: "Rust",
        archived: false,
        license: { spdx_id: "MIT" },
      });
    }
    if (pathname === "/repos/anomalyco/hex/releases") {
      return sendJson(200, [
        {
          tag_name: "v3.8.1",
          name: "Hex 3.8.1",
          draft: false,
          prerelease: false,
          published_at: "2026-12-11T00:00:00Z",
          html_url: "https://github.com/anomalyco/hex/releases/tag/v3.8.1",
          assets: [
            {
              name: "hex-3.8.1-windows-x64.exe",
              browser_download_url: "https://example.com/hex.exe",
            },
          ],
        },
      ]);
    }
    if (pathname === "/repos/anomalyco/hex/tags") {
      return sendJson(200, [{ name: "v3.8.1", commit: { sha: "1111111" } }]);
    }
    if (pathname === "/repos/anomalyco/hex/git/trees/dev") {
      return sendJson(200, {
        sha: "tree-hex",
        truncated: false,
        tree: [
          { path: ".github/workflows/release.yml", type: "blob", size: 1200 },
          { path: ".github/workflows/check-windows.yml", type: "blob", size: 700 },
          { path: "Cargo.toml", type: "blob", size: 850 },
          { path: "src/main.rs", type: "blob", size: 2100 },
        ],
      });
    }
    if (pathname === "/repos/anomalyco/hex/contents/.github/workflows/release.yml") {
      return sendJson(
        200,
        toGitHubBase64Content(
          [
            "name: Release Desktop",
            "jobs:",
            "  build-and-sign:",
            "    runs-on: windows-latest",
            "    steps:",
            "      - run: cargo build --release",
            "      - name: Sign & Notarize Release",
            "        env:",
            "          APPLE_CERTIFICATE: ${{ secrets.APPLE_CERTIFICATE }}",
            "          APPLE_CERTIFICATE_PASSWORD: ${{ secrets.APPLE_CERTIFICATE_PASSWORD }}",
            "          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
            "        run: echo signing",
          ].join("\n"),
        ),
      );
    }
    if (pathname === "/repos/anomalyco/hex/contents/.github/workflows/check-windows.yml") {
      return sendJson(
        200,
        toGitHubBase64Content(
          "name: Check\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: cargo build --release\n",
        ),
      );
    }
    if (pathname === "/repos/anomalyco/hex/contents/Cargo.toml") {
      return sendJson(
        200,
        toGitHubBase64Content(
          [
            "[package]",
            'name = "hex"',
            'version = "3.8.1"',
            "",
            "[dependencies]",
            'serde = "1.0"',
            'reqwest = "0.12"',
            'sentry = { version = "0.34", optional = true }',
          ].join("\n"),
        ),
      );
    }

    // -------------------------------------------------------------------------
    // 2) Android app with nested app/google-services.json + firebase-messaging
    //    + FIREBASE_TOKEN in CI -> YELLOW
    // -------------------------------------------------------------------------
    if (pathname === "/repos/example/firebase-chat") {
      return sendJson(200, {
        full_name: "example/firebase-chat",
        default_branch: "main",
        language: "Kotlin",
        archived: false,
        license: { spdx_id: "GPL-3.0" },
      });
    }
    if (pathname === "/repos/example/firebase-chat/releases") return sendJson(200, []);
    if (pathname === "/repos/example/firebase-chat/tags") {
      return sendJson(200, [{ name: "v2.1.0", commit: { sha: "2222222" } }]);
    }
    if (pathname === "/repos/example/firebase-chat/git/trees/main") {
      return sendJson(200, {
        sha: "tree-fb",
        tree: [
          { path: ".github/workflows/android-ci.yml", type: "blob", size: 900 },
          { path: "build.gradle.kts", type: "blob", size: 400 },
          { path: "app/build.gradle.kts", type: "blob", size: 1500 },
          { path: "app/google-services.json", type: "blob", size: 1100 },
          { path: "app/src/main/AndroidManifest.xml", type: "blob", size: 800 },
        ],
      });
    }
    if (pathname === "/repos/example/firebase-chat/contents/.github/workflows/android-ci.yml") {
      return sendJson(
        200,
        toGitHubBase64Content(
          [
            "name: Android CI",
            "jobs:",
            "  build:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - name: Assemble APK",
            "        env:",
            "          FIREBASE_TOKEN: ${{ secrets.FIREBASE_TOKEN }}",
            "          ANDROID_KEYSTORE_PASS: ${{ secrets.ANDROID_KEYSTORE_PASS }}",
            "        run: ./gradlew assembleRelease",
          ].join("\n"),
        ),
      );
    }
    if (pathname === "/repos/example/firebase-chat/contents/app/build.gradle.kts") {
      return sendJson(
        200,
        toGitHubBase64Content(
          [
            "plugins {",
            '  id("com.android.application")',
            '  id("com.google.gms.google-services")',
            "}",
            "dependencies {",
            '  implementation("com.google.firebase:firebase-messaging:24.0.0")',
            "}",
          ].join("\n"),
        ),
      );
    }
    if (pathname === "/repos/example/firebase-chat/contents/build.gradle.kts") {
      return sendJson(200, toGitHubBase64Content("// Root build.gradle.kts\n"));
    }

    // -------------------------------------------------------------------------
    // 3) App with com.google.android.play:integrity in app/build.gradle -> RED
    // -------------------------------------------------------------------------
    if (pathname === "/repos/example/bank-wallet") {
      return sendJson(200, {
        full_name: "example/bank-wallet",
        default_branch: "main",
        language: "Kotlin",
        archived: false,
        license: { spdx_id: "Apache-2.0" },
      });
    }
    if (pathname === "/repos/example/bank-wallet/releases") return sendJson(200, []);
    if (pathname === "/repos/example/bank-wallet/tags") {
      return sendJson(200, [{ name: "v1.0.0", commit: { sha: "3333333" } }]);
    }
    if (pathname === "/repos/example/bank-wallet/git/trees/main") {
      return sendJson(200, {
        sha: "tree-integrity",
        tree: [
          { path: ".github/workflows/build.yml", type: "blob", size: 500 },
          { path: "app/build.gradle", type: "blob", size: 1100 },
        ],
      });
    }
    if (pathname === "/repos/example/bank-wallet/contents/.github/workflows/build.yml") {
      return sendJson(
        200,
        toGitHubBase64Content("name: Build\njobs:\n  apk:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./gradlew assembleDebug\n"),
      );
    }
    if (pathname === "/repos/example/bank-wallet/contents/app/build.gradle") {
      return sendJson(
        200,
        toGitHubBase64Content(
          [
            "plugins { id 'com.android.application' }",
            "dependencies {",
            "  implementation 'com.google.android.play:integrity:1.3.0'",
            "}",
          ].join("\n"),
        ),
      );
    }

    // -------------------------------------------------------------------------
    // 4) SaaS web app with .env.example (DATABASE_URL + CLERK_SECRET_KEY)
    //    + @clerk/nextjs in package.json -> YELLOW
    // -------------------------------------------------------------------------
    if (pathname === "/repos/example/cloud-saas") {
      return sendJson(200, {
        full_name: "example/cloud-saas",
        default_branch: "main",
        language: "TypeScript",
        archived: false,
        license: { spdx_id: "MIT" },
      });
    }
    if (pathname === "/repos/example/cloud-saas/releases") return sendJson(200, []);
    if (pathname === "/repos/example/cloud-saas/tags") {
      return sendJson(200, [{ name: "v0.9.0", commit: { sha: "4444444" } }]);
    }
    if (pathname === "/repos/example/cloud-saas/git/trees/main") {
      return sendJson(200, {
        sha: "tree-saas",
        tree: [
          { path: ".github/workflows/ci.yml", type: "blob", size: 600 },
          { path: "package.json", type: "blob", size: 900 },
          { path: ".env.example", type: "blob", size: 350 },
          { path: "src/index.ts", type: "blob", size: 1200 },
        ],
      });
    }
    if (pathname === "/repos/example/cloud-saas/contents/.github/workflows/ci.yml") {
      return sendJson(
        200,
        toGitHubBase64Content(
          "name: CI\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n",
        ),
      );
    }
    if (pathname === "/repos/example/cloud-saas/contents/package.json") {
      return sendJson(
        200,
        toGitHubBase64Content(
          JSON.stringify({
            name: "cloud-saas",
            dependencies: {
              next: "15.0.0",
              "@clerk/nextjs": "^6.0.0",
            },
          }),
        ),
      );
    }
    if (pathname === "/repos/example/cloud-saas/contents/.env.example") {
      return sendJson(
        200,
        toGitHubBase64Content(
          [
            "# Required SaaS credentials",
            "DATABASE_URL=postgresql://user:pass@localhost:5432/saas",
            "CLERK_SECRET_KEY=sk_test_example",
          ].join("\n"),
        ),
      );
    }

    // -------------------------------------------------------------------------
    // 5) Legacy mock without /git/trees endpoint -> graceful root-fallback
    // -------------------------------------------------------------------------
    if (pathname === "/repos/example/legacy-fallback") {
      return sendJson(200, {
        full_name: "example/legacy-fallback",
        default_branch: "main",
        language: "Rust",
        archived: false,
        license: { spdx_id: "MIT" },
      });
    }
    if (pathname === "/repos/example/legacy-fallback/releases") return sendJson(200, []);
    if (pathname === "/repos/example/legacy-fallback/tags") {
      return sendJson(200, [{ name: "v1.0.0", commit: { sha: "5555555" } }]);
    }
    if (pathname === "/repos/example/legacy-fallback/contents") {
      return sendJson(200, [{ name: "Cargo.toml", type: "file" }]);
    }
    if (pathname === "/repos/example/legacy-fallback/contents/.github/workflows") {
      return sendJson(200, [{ name: "ci.yml", type: "file" }]);
    }

    return sendJson(404, { message: `Not found: ${pathname}` });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
  const apiBase = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`;

  try {
    // 1) Clean Rust desktop repo -> GREEN
    const hexReport = await inspectRepository("anomalyco/hex", { apiBase });
    assert.equal(hexReport.grade, "green");
    assert.ok(hexReport.deepScan);
    assert.equal(hexReport.deepScan.treeMode, "git-tree");
    assert.equal(hexReport.deepScan.totalRepoFiles, 4);
    assert.ok(hexReport.deepScan.buildSystems.includes("cargo"));
    assert.ok(hexReport.deepScan.ciSecrets.releaseOrSigningOnly.includes("APPLE_CERTIFICATE"));
    assert.ok(hexReport.deepScan.ciSecrets.releaseOrSigningOnly.includes("GITHUB_TOKEN"));
    assert.deepEqual(hexReport.deepScan.ciSecrets.buildRequired, []);
    assert.deepEqual(hexReport.deepScan.externalServices, []);
    assert.ok(hexReport.detectedPlatforms.includes("windows-x64"));
    assert.ok(hexReport.detectedPlatforms.includes("linux-x64"));

    // 2) Android app with nested app/google-services.json + firebase-messaging + FIREBASE_TOKEN -> YELLOW
    const fbReport = await inspectRepository("example/firebase-chat", { apiBase });
    assert.equal(fbReport.grade, "yellow");
    assert.ok(fbReport.deepScan);
    assert.ok(fbReport.deepScan.buildSystems.includes("gradle"));
    assert.ok(fbReport.deepScan.externalServices.includes("Firebase"));
    assert.ok(fbReport.deepScan.ciSecrets.buildRequired.includes("FIREBASE_TOKEN"));
    assert.ok(fbReport.deepScan.ciSecrets.releaseOrSigningOnly.includes("ANDROID_KEYSTORE_PASS"));
    assert.deepEqual(fbReport.detectedPlatforms, ["android-arm64"]);
    assert.ok(fbReport.notes.some((n) => n.includes("app/google-services.json")));

    // 3) App with com.google.android.play:integrity -> RED blocker
    const integrityReport = await inspectRepository("example/bank-wallet", { apiBase });
    assert.equal(integrityReport.grade, "red");
    assert.ok(integrityReport.deepScan);
    const blockerFinding = integrityReport.deepScan.findings.find(
      (f) => f.severity === "blocker" && f.name === "com.google.android.play:integrity",
    );
    assert.ok(blockerFinding, "Expected Play Integrity blocker finding");
    assert.equal(blockerFinding.sourceFile, "app/build.gradle");
    assert.match(blockerFinding.detail, /Play Store|firma/i);
    assert.ok(integrityReport.deepScan.externalServices.includes("Google Play Integrity"));

    // 4) SaaS web app with .env.example (DATABASE_URL + CLERK_SECRET_KEY) + @clerk/nextjs -> YELLOW
    const saasReport = await inspectRepository("example/cloud-saas", { apiBase });
    assert.equal(saasReport.grade, "yellow");
    assert.ok(saasReport.deepScan);
    assert.ok(saasReport.deepScan.buildSystems.includes("npm"));
    assert.ok(saasReport.deepScan.requiredEnvVars.includes("DATABASE_URL"));
    assert.ok(saasReport.deepScan.requiredEnvVars.includes("CLERK_SECRET_KEY"));
    assert.ok(saasReport.deepScan.externalServices.includes("Clerk"));
    assert.ok(
      saasReport.deepScan.findings.some(
        (f) => f.category === "third-party-sdk" && f.name === "@clerk/nextjs",
      ),
    );
    assert.ok(
      saasReport.deepScan.findings.some(
        (f) => f.category === "env-var" && f.name === "DATABASE_URL",
      ),
    );

    // 5) Fallback to /contents + /contents/.github/workflows when /git/trees returns 404
    const fallbackReport = await inspectRepository("example/legacy-fallback", { apiBase });
    assert.equal(fallbackReport.grade, "green");
    assert.ok(fallbackReport.deepScan);
    assert.equal(fallbackReport.deepScan.treeMode, "root-fallback");
    assert.ok(fallbackReport.deepScan.buildSystems.includes("cargo"));
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
});
