export interface DeepScanFinding {
  category: "ci-secret" | "third-party-sdk" | "env-var" | "build-system";
  severity: "ok" | "info" | "warning" | "blocker";
  name: string;
  sourceFile: string;
  detail: string;
}

export interface DeepScanSummary {
  treeMode: "git-tree" | "root-fallback";
  totalRepoFiles: number;
  scannedFiles: string[];
  buildSystems: string[];
  ciSecrets: {
    buildRequired: string[];
    releaseOrSigningOnly: string[];
  };
  externalServices: string[];
  requiredEnvVars: string[];
  findings: DeepScanFinding[];
}

export interface RepoTreeEntry {
  path: string;
  type: "blob" | "tree";
  size?: number;
}

export interface FetchedRepoFile {
  path: string;
  content: string;
}

export type SecretClassification = "releaseOrSigningOnly" | "buildRequired";

const MAX_FILE_BYTES = 200 * 1024;
const MAX_BASE64_CHARS = Math.ceil((MAX_FILE_BYTES * 4) / 3) + 64;
const DEFAULT_MAX_FILES_TO_FETCH = 6;

const EXPLICIT_BUILD_REQUIRED_SECRET_PATTERNS: RegExp[] = [
  /^FIREBASE_/i,
  /^SUPABASE_/i,
  /^SENTRY_/i,
  /^GOOGLE_CLIENT_/i,
  /^OAUTH_/i,
  /^AUTH0_/i,
  /^CLERK_/i,
  /^STRIPE_/i,
  /^REVENUECAT_/i,
  /^PLAY_INTEGRITY/i,
  /^MAPBOX_/i,
  /^ALGOLIA_/i,
];

const EXPLICIT_RELEASE_OR_SIGNING_SECRET_PATTERNS: RegExp[] = [
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^CODECOV_TOKEN$/i,
  /^CARGO_REGISTRY_TOKEN$/i,
  /^CRATES_IO_TOKEN$/i,
  /^NPM_TOKEN$/i,
  /^TAURI_PRIVATE_KEY$/i,
  /^TAURI_KEY_PASSWORD$/i,
  /^TAURI_SIGNING_/i,
  /^CSC_LINK$/i,
  /^CSC_KEY_PASSWORD$/i,
  /^APPLE_/i,
  /^MACOS_/i,
  /^IOS_/i,
  /^NOTARIZE_/i,
  /^SIGNING_/i,
  /^KEYSTORE_/i,
  /^ANDROID_KEY/i,
  /^CERT_/i,
  /^EV_/i,
  /^AZURE_/i,
  /^WINDOWS_CERT/i,
  /^DISCORD_/i,
  /^SLACK_/i,
  /^TELEGRAM_/i,
  /^HOMEBREW_/i,
  /^AUR_/i,
  /^WINGET_/i,
];

const SECRET_TO_SERVICE_MAP: Array<{ regex: RegExp; service: string }> = [
  { regex: /^FIREBASE_/i, service: "Firebase" },
  { regex: /^SUPABASE_/i, service: "Supabase" },
  { regex: /^GOOGLE_CLIENT_/i, service: "Google OAuth" },
  { regex: /^AUTH0_/i, service: "Auth0" },
  { regex: /^CLERK_/i, service: "Clerk" },
  { regex: /^STRIPE_/i, service: "Stripe" },
  { regex: /^REVENUECAT_/i, service: "RevenueCat" },
  { regex: /^PLAY_INTEGRITY/i, service: "Google Play Integrity" },
  { regex: /^MAPBOX_/i, service: "Mapbox" },
  { regex: /^ALGOLIA_/i, service: "Algolia" },
];

const RELEASE_OR_PUBLISH_CONTEXT_REGEX =
  /\b(release|publish|deploy|sign|signing|notariz|codecov|coveralls|notify|notification|discord|slack|telegram|homebrew|winget|aur|snapcraft|flathub|upload-release|action-gh-release|tauri-action|sign-android-release)\b/i;

const BUILD_OR_TEST_COMMAND_REGEX =
  /\b(cargo\s+(?:build|check|test)|npm\s+(?:run\s+)?(?:build|test|check)|pnpm\s+(?:run\s+)?(?:build|test)|yarn\s+(?:build|test)|gradlew?\s+(?:assemble|bundle|build|test|check)|flutter\s+build|go\s+(?:build|test)|cmake\s+--build)\b/i;

/**
 * Decodes a base64 payload (such as GitHub `/contents/{path}`) into UTF-8 text
 * using pure Web-standard APIs (`atob`, `Uint8Array`, `TextDecoder`) so it works
 * identically in Node.js 24 and Cloudflare Workers without `nodejs_compat`.
 */
export function decodeBase64Utf8(base64: string): string | null {
  const cleaned = base64.replace(/\s+/g, "");
  if (cleaned.length > MAX_BASE64_CHARS) {
    return null;
  }
  const normalized = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const binary = atob(normalized);
    if (binary.length > MAX_FILE_BYTES) {
      return null;
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return null;
  }
}

function getBaseName(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx === -1 ? filePath : filePath.slice(idx + 1);
}

function getPathDepth(filePath: string): number {
  let depth = 0;
  for (let i = 0; i < filePath.length; i++) {
    if (filePath[i] === "/") depth++;
  }
  return depth;
}

function encodeGitHubContentPath(filePath: string): string {
  return filePath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

const BUILD_SYSTEM_DESCRIPTIONS: Record<string, string> = {
  cargo: "Sistema de build Cargo (Rust) detectado; compilable de forma reproducible en GitHub Actions.",
  npm: "Ecosistema Node.js / npm (package.json) detectado.",
  gradle: "Sistema de build Gradle detectado.",
  tauri: "Aplicación de escritorio/móvil Tauri detectada.",
  electron: "Aplicación de escritorio Electron detectada.",
  flutter: "Proyecto multiplataforma Flutter (pubspec.yaml) detectado.",
  go: "Módulo Go (go.mod) detectado.",
  cmake: "Configuración nativa CMake (CMakeLists.txt) detectada.",
};

export function detectBuildSystemsFromTree(
  entries: RepoTreeEntry[],
  fetchedFiles: FetchedRepoFile[] = [],
): { buildSystems: string[]; findings: DeepScanFinding[] } {
  const firstSourceBySystem = new Map<string, string>();
  const record = (system: string, sourceFile: string) => {
    if (!firstSourceBySystem.has(system)) {
      firstSourceBySystem.set(system, sourceFile);
    }
  };

  // Sort shallower paths first so root manifests appear as primary sourceFile
  const sortedBlobs = entries
    .filter((e) => e.type === "blob")
    .slice()
    .sort((a, b) => getPathDepth(a.path) - getPathDepth(b.path) || a.path.localeCompare(b.path));

  for (const entry of sortedBlobs) {
    const base = getBaseName(entry.path).toLowerCase();
    if (base === "cargo.toml") {
      record("cargo", entry.path);
    } else if (base === "package.json") {
      record("npm", entry.path);
    } else if (base === "build.gradle" || base === "build.gradle.kts") {
      record("gradle", entry.path);
    } else if (base === "tauri.conf.json") {
      record("tauri", entry.path);
    } else if (
      /^electron-builder\.(?:yml|yaml|json|json5|js|cjs|mjs)$/i.test(base) ||
      /^forge\.config\.(?:js|ts|cjs|mjs)$/i.test(base)
    ) {
      record("electron", entry.path);
    } else if (base === "pubspec.yaml") {
      record("flutter", entry.path);
    } else if (base === "go.mod") {
      record("go", entry.path);
    } else if (base === "cmakelists.txt") {
      record("cmake", entry.path);
    }
  }

  // Also inspect fetched package.json / Cargo.toml for electron or tauri dependencies
  for (const file of fetchedFiles) {
    const base = getBaseName(file.path).toLowerCase();
    if (base === "package.json") {
      const deps = extractPackageJsonDepNames(file.content);
      if (
        deps.some(
          (d) => d === "electron" || d === "electron-builder" || d.startsWith("@electron-forge/"),
        )
      ) {
        record("electron", file.path);
      }
      if (deps.some((d) => d.startsWith("@tauri-apps/"))) {
        record("tauri", file.path);
      }
    } else if (base === "cargo.toml") {
      const crates = extractCargoDepNames(file.content);
      if (crates.some((c) => c.name === "tauri")) {
        record("tauri", file.path);
      }
    }
  }

  const orderedOrder = ["cargo", "npm", "gradle", "tauri", "electron", "flutter", "go", "cmake"];
  const buildSystems: string[] = [];
  const findings: DeepScanFinding[] = [];

  for (const sys of orderedOrder) {
    const sourceFile = firstSourceBySystem.get(sys);
    if (sourceFile) {
      buildSystems.push(sys);
      findings.push({
        category: "build-system",
        severity: "ok",
        name: sys,
        sourceFile,
        detail: BUILD_SYSTEM_DESCRIPTIONS[sys] ?? `Sistema de build ${sys} detectado.`,
      });
    }
  }

  return { buildSystems, findings };
}

function scoreWorkflowPath(filePath: string): number {
  const name = getBaseName(filePath).toLowerCase();
  let score = 0;
  if (/(?:^|[-_.])(build|release|ci|check)(?:$|[-_.])/.test(name)) score += 10;
  else if (/(build|release|ci|check)/.test(name)) score += 6;
  if (/(windows|android|linux|desktop|apk)/.test(name)) score += 4;
  if (/(stale|label|greet|lock|codeql|dependabot|docs|lint-pr|cla)/.test(name)) score -= 8;
  return score;
}

function scoreManifestPath(filePath: string): number {
  const lower = filePath.toLowerCase();
  const base = getBaseName(lower);
  const depth = getPathDepth(lower);

  // Prioritize root primary manifests and Android app/build.gradle(.kts)
  if (lower === "cargo.toml") return 100;
  if (lower === "package.json") return 98;
  if (lower === "app/build.gradle.kts" || lower === "app/build.gradle") return 97;
  if (lower === "android/app/build.gradle.kts" || lower === "android/app/build.gradle") return 96;
  if (lower === "pubspec.yaml") return 95;
  if (lower === "src-tauri/cargo.toml") return 92;
  if (lower === "tauri.conf.json" || lower === "src-tauri/tauri.conf.json") return 90;
  if (lower === "build.gradle.kts" || lower === "build.gradle") return 88;
  if (lower === "go.mod") return 85;

  // Monorepo nested manifests
  if (/(?:^|\/)app\/build\.gradle(?:\.kts)?$/.test(lower)) return 84 - depth;
  if (base === "cargo.toml" || base === "package.json" || base === "pubspec.yaml") {
    return Math.max(40, 75 - depth * 10);
  }
  if (base === "build.gradle.kts" || base === "build.gradle") {
    return Math.max(35, 70 - depth * 10);
  }
  if (base === "tauri.conf.json") {
    return Math.max(35, 68 - depth * 10);
  }
  return -1;
}

function isEnvExamplePath(filePath: string): boolean {
  const base = getBaseName(filePath).toLowerCase();
  return base === ".env.example" || base === ".env.sample" || base === ".env.template";
}

/**
 * Selects up to `maxFiles` (default 6) key text files to inspect via `/contents/{path}`:
 * - Up to 3 relevant `.github/workflows/*.{yml,yaml}` files
 * - Primary dependency manifests (`Cargo.toml`, `package.json`, `app/build.gradle*`, `pubspec.yaml`, etc.)
 * - `.env.example` / `.env.sample` / `.env.template` if present
 */
export function selectCandidateFilesToFetch(
  entries: RepoTreeEntry[],
  maxFiles: number = DEFAULT_MAX_FILES_TO_FETCH,
): string[] {
  const eligibleBlobs = entries.filter(
    (e) =>
      e.type === "blob" &&
      (typeof e.size !== "number" || e.size <= MAX_FILE_BYTES) &&
      !/(?:^|\/)(?:node_modules|vendor|target|dist|build|\.git)\//i.test(e.path),
  );

  const workflowCandidates = eligibleBlobs
    .filter((e) => /^\.github\/workflows\/[^/]+\.(?:yml|yaml)$/i.test(e.path))
    .sort((a, b) => scoreWorkflowPath(b.path) - scoreWorkflowPath(a.path) || a.path.localeCompare(b.path))
    .map((e) => e.path);

  const envCandidates = eligibleBlobs
    .filter((e) => isEnvExamplePath(e.path))
    .sort((a, b) => getPathDepth(a.path) - getPathDepth(b.path) || a.path.localeCompare(b.path))
    .map((e) => e.path);

  const manifestCandidates = eligibleBlobs
    .map((e) => ({ path: e.path, score: scoreManifestPath(e.path) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .map((item) => item.path);

  const selected: string[] = [];
  const addUnique = (p: string | undefined) => {
    if (p && !selected.includes(p) && selected.length < maxFiles) {
      selected.push(p);
    }
  };

  // Reserve space for top env template (if any) and top primary manifests while giving up to 3 workflows
  const hasEnv = envCandidates.length > 0;
  const reservedForManifestsAndEnv = Math.min(
    manifestCandidates.length + (hasEnv ? 1 : 0),
    Math.max(1, maxFiles - Math.min(3, workflowCandidates.length)),
  );
  const initialWorkflowCap = Math.min(3, workflowCandidates.length, maxFiles - reservedForManifestsAndEnv);

  for (let i = 0; i < initialWorkflowCap; i++) {
    addUnique(workflowCandidates[i]);
  }
  if (hasEnv) {
    addUnique(envCandidates[0]);
  }
  for (const manifest of manifestCandidates) {
    if (selected.length >= maxFiles) break;
    addUnique(manifest);
  }
  // Fill any remaining slots up to 3 workflows, then remaining manifests/env templates
  for (let i = initialWorkflowCap; i < Math.min(3, workflowCandidates.length); i++) {
    addUnique(workflowCandidates[i]);
  }
  for (const envPath of envCandidates.slice(1)) {
    addUnique(envPath);
  }

  return selected;
}

export function classifyCiSecret(
  secretName: string,
  stepOrJobContext?: string,
): SecretClassification {
  for (const pattern of EXPLICIT_BUILD_REQUIRED_SECRET_PATTERNS) {
    if (pattern.test(secretName)) {
      return "buildRequired";
    }
  }
  for (const pattern of EXPLICIT_RELEASE_OR_SIGNING_SECRET_PATTERNS) {
    if (pattern.test(secretName)) {
      return "releaseOrSigningOnly";
    }
  }
  if (stepOrJobContext) {
    const isReleaseOrPublish = RELEASE_OR_PUBLISH_CONTEXT_REGEX.test(stepOrJobContext);
    const hasBuildOrTestCmd = BUILD_OR_TEST_COMMAND_REGEX.test(stepOrJobContext);
    if (isReleaseOrPublish && !hasBuildOrTestCmd) {
      return "releaseOrSigningOnly";
    }
  }
  return "buildRequired";
}

interface WorkflowContextChunk {
  contextHeader: string;
  body: string;
}

function splitWorkflowIntoContextChunks(yamlContent: string, filePath: string): WorkflowContextChunk[] {
  const lines = yamlContent.split(/\r?\n/);
  const chunks: WorkflowContextChunk[] = [];

  let inJobs = false;
  let currentJobHeader = getBaseName(filePath);
  let stepsIndent = -1;
  let stepItemIndent = -1;

  let activeHeader = currentJobHeader;
  let activeLines: string[] = [];

  const flushChunk = () => {
    if (activeLines.length === 0) return;
    const body = activeLines.join("\n");
    const stepMetaLines = activeLines.filter((l) =>
      /^\s*(?:-\s*)?(?:name|uses|run|if)\s*:/i.test(l),
    );
    chunks.push({
      contextHeader: `${activeHeader}\n${stepMetaLines.join("\n")}`,
      body,
    });
    activeLines = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      flushChunk();
      inJobs = /^jobs\s*:/.test(trimmed);
      stepsIndent = -1;
      stepItemIndent = -1;
      activeHeader = getBaseName(filePath);
      activeLines.push(rawLine);
      continue;
    }

    if (inJobs && indent === 2 && /^[A-Za-z0-9_-]+\s*:/.test(trimmed)) {
      flushChunk();
      const jobId = trimmed.split(":")[0]?.trim() ?? "";
      currentJobHeader = `${getBaseName(filePath)} job:${jobId}`;
      activeHeader = currentJobHeader;
      stepsIndent = -1;
      stepItemIndent = -1;
      activeLines.push(rawLine);
      continue;
    }

    if (inJobs && /^\s*steps\s*:\s*$/.test(rawLine)) {
      flushChunk();
      stepsIndent = indent;
      stepItemIndent = -1;
      activeHeader = currentJobHeader;
      continue;
    }

    if (stepsIndent >= 0 && indent >= stepsIndent && /^\s*-\s+/.test(rawLine)) {
      if (stepItemIndent === -1 || indent === stepItemIndent) {
        flushChunk();
        stepItemIndent = indent;
        activeHeader = currentJobHeader;
        activeLines.push(rawLine);
        continue;
      }
    }

    if (stepsIndent >= 0 && indent <= stepsIndent && !/^\s*-\s+/.test(rawLine)) {
      flushChunk();
      stepsIndent = -1;
      stepItemIndent = -1;
      activeHeader = currentJobHeader;
    }

    if (inJobs && stepsIndent === -1 && /^\s*name\s*:\s*(.+)$/.test(rawLine)) {
      currentJobHeader = `${currentJobHeader} ${trimmed}`;
      activeHeader = currentJobHeader;
    }

    activeLines.push(rawLine);
  }

  flushChunk();
  return chunks;
}

function extractSecretsFromExpressionText(text: string): string[] {
  const found: string[] = [];
  const exprRegex = /\$\{\{([\s\S]*?)\}\}/g;
  let exprMatch: RegExpExecArray | null;
  while ((exprMatch = exprRegex.exec(text)) !== null) {
    const inner = exprMatch[1] ?? "";
    const secretRegex = /\bsecrets(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\])/g;
    let secMatch: RegExpExecArray | null;
    while ((secMatch = secretRegex.exec(inner)) !== null) {
      const secretName = secMatch[1] ?? secMatch[2];
      if (secretName) {
        found.push(secretName);
      }
    }
  }
  return found;
}

export function analyzeWorkflowSecrets(files: FetchedRepoFile[]): {
  buildRequired: string[];
  releaseOrSigningOnly: string[];
  inferredServices: string[];
  findings: DeepScanFinding[];
} {
  const workflowFiles = files.filter((f) =>
    /(?:^|\/)\.github\/workflows\/[^/]+\.(?:yml|yaml)$/i.test(f.path),
  );

  const secretStatus = new Map<
    string,
    { classification: SecretClassification; sourceFile: string }
  >();

  for (const wf of workflowFiles) {
    const chunks = splitWorkflowIntoContextChunks(wf.content, wf.path);
    for (const chunk of chunks) {
      const secrets = extractSecretsFromExpressionText(chunk.body);
      for (const secretName of secrets) {
        const classification = classifyCiSecret(secretName, chunk.contextHeader);
        const existing = secretStatus.get(secretName);
        if (!existing) {
          secretStatus.set(secretName, { classification, sourceFile: wf.path });
        } else if (
          existing.classification === "releaseOrSigningOnly" &&
          classification === "buildRequired"
        ) {
          secretStatus.set(secretName, { classification: "buildRequired", sourceFile: wf.path });
        }
      }
    }
  }

  const buildRequired: string[] = [];
  const releaseOrSigningOnly: string[] = [];
  const inferredServices = new Set<string>();
  const findings: DeepScanFinding[] = [];

  for (const [secretName, info] of secretStatus.entries()) {
    if (info.classification === "buildRequired") {
      buildRequired.push(secretName);
      for (const entry of SECRET_TO_SERVICE_MAP) {
        if (entry.regex.test(secretName)) {
          inferredServices.add(entry.service);
        }
      }
      findings.push({
        category: "ci-secret",
        severity: "warning",
        name: secretName,
        sourceFile: info.sourceFile,
        detail: `Secreto CI de build/servicio (${secretName}) referenciado en ${info.sourceFile}; puede requerir stub o flag FOSS.`,
      });
    } else {
      releaseOrSigningOnly.push(secretName);
      findings.push({
        category: "ci-secret",
        severity: "info",
        name: secretName,
        sourceFile: info.sourceFile,
        detail: `Secreto CI solo de firma/publicación (${secretName}): no bloquea compilaciones FOSS propias.`,
      });
    }
  }

  return {
    buildRequired,
    releaseOrSigningOnly,
    inferredServices: [...inferredServices],
    findings,
  };
}

function extractPackageJsonDepNames(content: string): string[] {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const sections = [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ];
    const names = new Set<string>();
    for (const key of sections) {
      const obj = parsed[key];
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        for (const depName of Object.keys(obj as Record<string, unknown>)) {
          names.add(depName);
        }
      }
    }
    return [...names];
  } catch {
    return [];
  }
}

interface CargoCrateEntry {
  name: string;
  optional: boolean;
}

function extractCargoDepNames(content: string): CargoCrateEntry[] {
  const lines = content.split(/\r?\n/);
  const crates = new Map<string, boolean>();
  let inDepSection = false;

  for (const rawLine of lines) {
    const noComment = rawLine.replace(/#.*$/, "").trim();
    if (!noComment) continue;

    const sectionMatch = /^\[([^\]]+)\]$/.exec(noComment);
    if (sectionMatch?.[1]) {
      const section = sectionMatch[1].trim();
      const inlineDepMatch =
        /^(?:workspace\.)?(?:target\.[^.]+\.)?(?:dev-|build-)?dependencies\.([A-Za-z0-9_-]+)$/i.exec(
          section,
        );
      if (inlineDepMatch?.[1]) {
        inDepSection = false;
        const crateName = inlineDepMatch[1];
        if (!crates.has(crateName)) crates.set(crateName, false);
        continue;
      }
      inDepSection =
        /^(?:dependencies|dev-dependencies|build-dependencies|workspace\.dependencies|target\..+\.(?:dependencies|dev-dependencies|build-dependencies))$/i.test(
          section,
        );
      continue;
    }

    if (!inDepSection) continue;

    const keyMatch = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(noComment);
    if (keyMatch?.[1] && keyMatch[2]) {
      const key = keyMatch[1];
      const rhs = keyMatch[2];
      const pkgRename = /\bpackage\s*=\s*"([^"]+)"/.exec(rhs);
      const crateName = pkgRename?.[1] ?? key;
      const isOptional = /\boptional\s*=\s*true\b/.test(rhs);
      const prev = crates.get(crateName);
      crates.set(crateName, prev === undefined ? isOptional : prev && isOptional);
    }
  }

  return [...crates.entries()].map(([name, optional]) => ({ name, optional }));
}

function extractPubspecDepNames(content: string): string[] {
  const lines = content.split(/\r?\n/);
  const deps = new Set<string>();
  let inDepBlock = false;

  for (const rawLine of lines) {
    const noComment = rawLine.replace(/#.*$/, "");
    if (!noComment.trim()) continue;

    const indent = noComment.length - noComment.trimStart().length;
    const trimmed = noComment.trim();

    if (indent === 0) {
      inDepBlock = /^(?:dependencies|dev_dependencies)\s*:/.test(trimmed);
      continue;
    }

    if (inDepBlock && indent === 2) {
      const match = /^([A-Za-z0-9_]+)\s*:/.exec(trimmed);
      if (match?.[1] && match[1] !== "flutter" && match[1] !== "flutter_test") {
        deps.add(match[1]);
      }
    }
  }

  return [...deps];
}

function stripCStyleComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");
}

export function analyzeThirdPartySdks(
  entries: RepoTreeEntry[],
  files: FetchedRepoFile[],
): {
  externalServices: string[];
  findings: DeepScanFinding[];
} {
  const externalServices = new Set<string>();
  const findings: DeepScanFinding[] = [];
  const seenFindingKeys = new Set<string>();

  const pushFinding = (finding: DeepScanFinding, serviceName?: string) => {
    const key = `${finding.category}:${finding.name}:${finding.sourceFile}`;
    if (!seenFindingKeys.has(key)) {
      seenFindingKeys.add(key);
      findings.push(finding);
    }
    if (serviceName) {
      externalServices.add(serviceName);
    }
  };

  // 1. Tree-level proprietary service config files anywhere in the repo
  for (const entry of entries) {
    if (entry.type !== "blob") continue;
    const base = getBaseName(entry.path);
    if (base.toLowerCase() === "google-services.json") {
      pushFinding(
        {
          category: "third-party-sdk",
          severity: "warning",
          name: "google-services.json",
          sourceFile: entry.path,
          detail: `Detectado ${entry.path} (configuración Firebase/GMS; puede requerir sabor FOSS o mock para compilar sin push oficial).`,
        },
        "Firebase",
      );
    } else if (base === "GoogleService-Info.plist" || base.toLowerCase() === "googleservice-info.plist") {
      pushFinding(
        {
          category: "third-party-sdk",
          severity: "warning",
          name: "GoogleService-Info.plist",
          sourceFile: entry.path,
          detail: `Detectado ${entry.path} (configuración Firebase iOS; puede requerir configuración alternativa en builds propias).`,
        },
        "Firebase",
      );
    }
  }

  // 2. Manifest inspection
  for (const file of files) {
    const base = getBaseName(file.path).toLowerCase();

    if (base === "build.gradle" || base === "build.gradle.kts") {
      const cleaned = stripCStyleComments(file.content);
      const hasFossFlavor =
        /\b(?:create|register)\s*\(\s*["'](?:foss|fdroid|libre)["']\s*\)/i.test(cleaned) ||
        /\bproductFlavors\s*\{[\s\S]*?\b(?:foss|fdroid|libre)\b/i.test(cleaned);
      const lines = cleaned.split("\n");

      for (const line of lines) {
        const isProprietaryFlavorScoped =
          hasFossFlavor &&
          /^\s*(?:play|gplay|gms|google|playStore|proprietary)(?:Implementation|Api|CompileOnly|RuntimeOnly)\b/i.test(
            line,
          );

        // Hard blockers: Google Play Integrity & SafetyNet
        if (/\bcom\.google\.android\.play:integrity\b|\blibs\.play\.integrity\b/i.test(line)) {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: isProprietaryFlavorScoped ? "warning" : "blocker",
              name: "com.google.android.play:integrity",
              sourceFile: file.path,
              detail: isProprietaryFlavorScoped
                ? "Google Play Integrity API detectada pero aislada en un flavor propietario (existe variante FOSS)."
                : "Google Play Integrity API detectada: la app verifica la firma/atestación oficial de Play Store y bloquea builds con firma personalizada.",
            },
            "Google Play Integrity",
          );
        }

        if (/\bplay-services-safetynet\b|\blibs\.play\.services\.safetynet\b/i.test(line)) {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: isProprietaryFlavorScoped ? "warning" : "blocker",
              name: "play-services-safetynet",
              sourceFile: file.path,
              detail: isProprietaryFlavorScoped
                ? "SafetyNet detectado únicamente bajo un flavor propietario con alternativa FOSS."
                : "Google SafetyNet Attestation detectado: verifica firma oficial de Google Play y rechaza builds modificadas.",
            },
            "Google SafetyNet",
          );
        }

        // Firebase SDKs
        const firebaseMatch =
          /\b(firebase-(?:messaging|auth|firestore|admin|core|analytics|crashlytics|config|database|storage)(?:-ktx)?)\b/i.exec(
            line,
          );
        if (firebaseMatch?.[1]) {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: firebaseMatch[1],
              sourceFile: file.path,
              detail: `SDK de Firebase (${firebaseMatch[1]}) detectado: suele requerir google-services.json o variante FOSS sin GMS.`,
            },
            "Firebase",
          );
        } else if (/\bcom\.google\.gms[.:]google-services\b/i.test(line)) {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: "com.google.gms.google-services",
              sourceFile: file.path,
              detail: "Plugin Gradle google-services detectado: requiere google-services.json o tarea condicional FOSS.",
            },
            "Firebase",
          );
        }

        // Google Play Services Auth / Maps / Billing / RevenueCat
        const gmsMatch = /\b(play-services-(?:auth|maps)(?:-[a-z0-9-]+)?)\b/i.exec(line);
        if (gmsMatch?.[1]) {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: gmsMatch[1],
              sourceFile: file.path,
              detail: `Google Play Services (${gmsMatch[1]}) detectado: algunas funciones dependen del certificado SHA-1 oficial o GMS.`,
            },
            "Google Play Services",
          );
        }

        if (/\bcom\.android\.billingclient:billing\b/i.test(line)) {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: "com.android.billingclient:billing",
              sourceFile: file.path,
              detail: "Google Play Billing detectado: las compras in-app requieren firma y cuenta oficial de Play Store.",
            },
            "Google Play Billing",
          );
        }

        if (/\bpurchases-android\b|\bcom\.revenuecat\.purchases:purchases\b/i.test(line)) {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: "purchases-android",
              sourceFile: file.path,
              detail: "SDK de RevenueCat (purchases-android) detectado: servicio externo de suscripciones/pagos.",
            },
            "RevenueCat",
          );
        }

        // Informational: Sentry
        if (/\bsentry-android\b|\bio\.sentry:sentry-android\b/i.test(line)) {
          pushFinding({
            category: "third-party-sdk",
            severity: "info",
            name: "sentry-android",
            sourceFile: file.path,
            detail: "Telemetría Sentry (sentry-android) detectada: el DSN suele ser opcional en builds locales/FOSS.",
          });
        }
      }
    } else if (base === "package.json") {
      const deps = extractPackageJsonDepNames(file.content);
      for (const dep of deps) {
        if (
          dep === "firebase" ||
          dep === "firebase-admin" ||
          dep.startsWith("@firebase/") ||
          dep.startsWith("@react-native-firebase/")
        ) {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: dep,
              sourceFile: file.path,
              detail: `Dependencia Firebase (${dep}) detectada: requiere configuración de proyecto Firebase o modo local.`,
            },
            "Firebase",
          );
        } else if (dep.startsWith("@clerk/") || dep === "clerk") {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: dep,
              sourceFile: file.path,
              detail: `Autenticación alojada Clerk (${dep}) detectada: requiere claves de API del servicio Clerk.`,
            },
            "Clerk",
          );
        } else if (dep.startsWith("@auth0/") || dep === "auth0" || dep === "nextjs-auth0") {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: dep,
              sourceFile: file.path,
              detail: `Autenticación alojada Auth0 (${dep}) detectada: requiere tenant/credenciales de Auth0.`,
            },
            "Auth0",
          );
        } else if (dep === "@supabase/supabase-js" || dep.startsWith("@supabase/")) {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: dep,
              sourceFile: file.path,
              detail: `SDK BaaS Supabase (${dep}) detectado: requiere instancia/credenciales de Supabase.`,
            },
            "Supabase",
          );
        } else if (dep.startsWith("@revenuecat/") || dep === "react-native-purchases") {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: dep,
              sourceFile: file.path,
              detail: `SDK RevenueCat (${dep}) detectado: servicio externo de facturación/suscripciones.`,
            },
            "RevenueCat",
          );
        } else if (dep.startsWith("@sentry/")) {
          pushFinding({
            category: "third-party-sdk",
            severity: "info",
            name: dep,
            sourceFile: file.path,
            detail: `SDK Sentry (${dep}) detectado: el DSN es normalmente opcional en builds locales/FOSS.`,
          });
        } else if (dep === "openai" || dep === "@anthropic-ai/sdk") {
          pushFinding({
            category: "third-party-sdk",
            severity: "info",
            name: dep,
            sourceFile: file.path,
            detail: `SDK de IA BYOK (${dep}) detectado: compatible con claves propias del usuario.`,
          });
        }
      }
    } else if (base === "cargo.toml") {
      const crates = extractCargoDepNames(file.content);
      for (const crate of crates) {
        const lower = crate.name.toLowerCase();
        if (lower === "sentry" || lower.startsWith("sentry-")) {
          pushFinding({
            category: "third-party-sdk",
            severity: "info",
            name: crate.name,
            sourceFile: file.path,
            detail: `Crate Sentry (${crate.name}) detectado: el DSN suele ser opcional en builds locales/FOSS.`,
          });
        } else if (lower === "reqwest") {
          pushFinding({
            category: "third-party-sdk",
            severity: "info",
            name: crate.name,
            sourceFile: file.path,
            detail: "Cliente HTTP estándar (reqwest) detectado: compatible con compilación local/BYOK.",
          });
        } else if (lower === "openai" || lower === "async-openai" || lower === "anthropic") {
          pushFinding({
            category: "third-party-sdk",
            severity: "info",
            name: crate.name,
            sourceFile: file.path,
            detail: `SDK de IA BYOK (${crate.name}) detectado: compatible con clave propia del usuario.`,
          });
        }
      }
    } else if (base === "pubspec.yaml") {
      const deps = extractPubspecDepNames(file.content);
      for (const dep of deps) {
        if (
          dep === "google_play_integrity" ||
          dep === "play_integrity" ||
          dep === "flutter_safetynet_attestation"
        ) {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "blocker",
              name: dep,
              sourceFile: file.path,
              detail: `Play Integrity / SafetyNet (${dep}) detectado en Flutter: verifica firma oficial de Play Store y rechaza builds propias.`,
            },
            "Google Play Integrity",
          );
        } else if (
          dep === "firebase_core" ||
          dep === "firebase_messaging" ||
          dep === "firebase_auth" ||
          dep === "cloud_firestore" ||
          dep.startsWith("firebase_")
        ) {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: dep,
              sourceFile: file.path,
              detail: `Plugin Flutter Firebase (${dep}) detectado: requiere configuración Firebase o sabor FOSS.`,
            },
            "Firebase",
          );
        } else if (dep === "google_sign_in" || dep === "google_maps_flutter") {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: dep,
              sourceFile: file.path,
              detail: `Servicio Google Play (${dep}) detectado en Flutter.`,
            },
            "Google Play Services",
          );
        } else if (dep === "in_app_purchase_android") {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: dep,
              sourceFile: file.path,
              detail: "Google Play Billing (in_app_purchase_android) detectado en Flutter.",
            },
            "Google Play Billing",
          );
        } else if (dep === "purchases_flutter") {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: dep,
              sourceFile: file.path,
              detail: "RevenueCat (purchases_flutter) detectado en Flutter.",
            },
            "RevenueCat",
          );
        } else if (dep === "supabase_flutter") {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: dep,
              sourceFile: file.path,
              detail: "Supabase BaaS (supabase_flutter) detectado en Flutter.",
            },
            "Supabase",
          );
        } else if (dep === "auth0_flutter") {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: dep,
              sourceFile: file.path,
              detail: "Auth0 (auth0_flutter) detectado en Flutter.",
            },
            "Auth0",
          );
        } else if (dep === "clerk_flutter") {
          pushFinding(
            {
              category: "third-party-sdk",
              severity: "warning",
              name: dep,
              sourceFile: file.path,
              detail: "Clerk (clerk_flutter) detectado en Flutter.",
            },
            "Clerk",
          );
        } else if (dep === "sentry_flutter" || dep === "sentry") {
          pushFinding({
            category: "third-party-sdk",
            severity: "info",
            name: dep,
            sourceFile: file.path,
            detail: `Telemetría Sentry (${dep}) detectada: DSN habitualmente opcional en builds FOSS.`,
          });
        }
      }
    }
  }

  return {
    externalServices: [...externalServices],
    findings,
  };
}

const SERVER_OR_SAAS_ENV_PATTERNS: Array<{ regex: RegExp; service?: string }> = [
  { regex: /^DATABASE_URL$/ },
  { regex: /^DIRECT_URL$/ },
  { regex: /^POSTGRES_[A-Z0-9_]+$/ },
  { regex: /^REDIS_URL$/ },
  { regex: /^UPSTASH_REDIS_[A-Z0-9_]+$/ },
  { regex: /^MONGODB_URI$/ },
  { regex: /^SUPABASE_SERVICE_ROLE_KEY$/, service: "Supabase" },
  { regex: /^(?:NEXT_PUBLIC_)?SUPABASE_(?:URL|ANON_KEY)$/, service: "Supabase" },
  { regex: /^NEXTAUTH_SECRET$/ },
  { regex: /^AUTH_SECRET$/ },
  { regex: /^CLERK_SECRET_KEY$/, service: "Clerk" },
  { regex: /^(?:NEXT_PUBLIC_)?CLERK_PUBLISHABLE_KEY$/, service: "Clerk" },
  { regex: /^AUTH0_(?:SECRET|CLIENT_SECRET)$/, service: "Auth0" },
  { regex: /^STRIPE_(?:SECRET_KEY|WEBHOOK_SECRET)$/, service: "Stripe" },
  { regex: /^FIREBASE_(?:PRIVATE_KEY|CLIENT_EMAIL|API_KEY|PROJECT_ID)$/, service: "Firebase" },
  { regex: /^REVENUECAT_[A-Z0-9_]+$/, service: "RevenueCat" },
];

const OPTIONAL_OR_BYOK_ENV_REGEX =
  /^(?:SENTRY_DSN|SENTRY_AUTH_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|OPENROUTER_API_KEY)$/;

export function analyzeEnvExampleFiles(files: FetchedRepoFile[]): {
  requiredEnvVars: string[];
  inferredServices: string[];
  findings: DeepScanFinding[];
} {
  const envFiles = files.filter((f) => isEnvExamplePath(f.path));
  const requiredEnvVars = new Set<string>();
  const inferredServices = new Set<string>();
  const findings: DeepScanFinding[] = [];
  const seenKeys = new Set<string>();

  for (const file of envFiles) {
    const lines = file.content.split(/\r?\n/);
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      const normalizedLine = trimmed.startsWith("export ") ? trimmed.slice(7).trimStart() : trimmed;
      const keyMatch = /^([A-Z][A-Z0-9_]+)=/.exec(normalizedLine);
      const key = keyMatch?.[1];
      if (!key) continue;

      if (OPTIONAL_OR_BYOK_ENV_REGEX.test(key)) {
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          findings.push({
            category: "env-var",
            severity: "info",
            name: key,
            sourceFile: file.path,
            detail: `Variable opcional / BYOK (${key}) en ${file.path}: no impide uso local autónomo.`,
          });
        }
        continue;
      }

      let matchedBackendOrSaas = false;
      for (const rule of SERVER_OR_SAAS_ENV_PATTERNS) {
        if (rule.regex.test(key)) {
          matchedBackendOrSaas = true;
          if (rule.service) {
            inferredServices.add(rule.service);
          }
          break;
        }
      }

      if (matchedBackendOrSaas) {
        requiredEnvVars.add(key);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          findings.push({
            category: "env-var",
            severity: "warning",
            name: key,
            sourceFile: file.path,
            detail: `Variable de backend/SaaS requerida (${key}) en ${file.path}: parece una aplicación servidor/SaaS que necesita credenciales o base de datos externa en lugar de un cliente autónomo.`,
          });
        }
      }
    }
  }

  return {
    requiredEnvVars: [...requiredEnvVars],
    inferredServices: [...inferredServices],
    findings,
  };
}

export function detectPlatformsFromTreeAndFiles(opts: {
  entries: RepoTreeEntry[];
  workflows: string[];
  assetNames: string[];
  buildSystems: string[];
  fetchedFiles: FetchedRepoFile[];
}): string[] {
  const platforms = new Set<string>();
  const wfJoined = opts.workflows.join(" ").toLowerCase();
  const assetJoined = opts.assetNames.join(" ").toLowerCase();

  if (
    wfJoined.includes("windows") ||
    assetJoined.includes("windows") ||
    assetJoined.includes(".exe") ||
    assetJoined.includes(".msi")
  ) {
    platforms.add("windows-x64");
  }
  if (
    wfJoined.includes("linux") ||
    assetJoined.includes("linux") ||
    assetJoined.includes(".deb") ||
    assetJoined.includes(".appimage") ||
    assetJoined.includes(".rpm")
  ) {
    platforms.add("linux-x64");
  }

  const hasAndroidPath = opts.entries.some(
    (e) =>
      e.path.toLowerCase() === "android" ||
      e.path.toLowerCase().startsWith("android/") ||
      /(?:^|\/)androidmanifest\.xml$/i.test(e.path) ||
      /(?:^|\/)app\/build\.gradle(?:\.kts)?$/i.test(e.path),
  );
  if (
    hasAndroidPath ||
    wfJoined.includes("android") ||
    assetJoined.includes(".apk") ||
    assetJoined.includes(".aab")
  ) {
    platforms.add("android-arm64");
  }

  // Inspect fetched workflow & manifest contents for runner / target clues
  for (const file of opts.fetchedFiles) {
    const lowerPath = file.path.toLowerCase();
    const lowerContent = file.content.toLowerCase();
    if (lowerPath.startsWith(".github/workflows/")) {
      if (
        /\bwindows-(?:latest|20\d\d)\b/.test(lowerContent) ||
        lowerContent.includes("x86_64-pc-windows-msvc")
      ) {
        platforms.add("windows-x64");
      }
      if (
        /\bubuntu-(?:latest|\d\d\.\d\d)\b/.test(lowerContent) &&
        /\b(?:tauri|electron|appimage|cargo\s+build.*--release|x86_64-unknown-linux-gnu|\.deb)\b/.test(
          lowerContent,
        )
      ) {
        platforms.add("linux-x64");
      }
      if (
        /\b(?:assemblerelease|bundlerelease|setup-android|android-actions)\b/.test(lowerContent)
      ) {
        platforms.add("android-arm64");
      }
    } else if (lowerPath.endsWith("build.gradle") || lowerPath.endsWith("build.gradle.kts")) {
      if (/\bcom\.android\.application\b|\bandroid\s*\{/.test(lowerContent)) {
        platforms.add("android-arm64");
      }
    } else if (lowerPath.endsWith("tauri.conf.json")) {
      platforms.add("windows-x64");
      platforms.add("linux-x64");
    } else if (lowerPath.endsWith("cargo.toml")) {
      if (/\bcfg\s*\(\s*(?:windows|target_os\s*=\s*"windows")\s*\)|\bwindows(?:-sys)?\s*=/.test(lowerContent)) {
        platforms.add("windows-x64");
      }
      if (/\bcfg\s*\(\s*target_os\s*=\s*"linux"\s*\)/.test(lowerContent)) {
        platforms.add("linux-x64");
      }
      if (/\bcargo-apk\b|\bndk(?:-glue|-context)?\s*=/.test(lowerContent)) {
        platforms.add("android-arm64");
      }
    } else if (lowerPath.endsWith("package.json")) {
      if (/"(?:react-native|@capacitor\/android)"/.test(lowerContent)) {
        platforms.add("android-arm64");
      }
    }
  }

  const sysSet = new Set(opts.buildSystems);
  if (sysSet.has("tauri") || sysSet.has("electron")) {
    platforms.add("windows-x64");
    platforms.add("linux-x64");
  }

  if (
    platforms.size === 0 &&
    (sysSet.has("cargo") || sysSet.has("npm") || sysSet.has("tauri") || sysSet.has("go"))
  ) {
    platforms.add("windows-x64");
    platforms.add("linux-x64");
  }

  return [...platforms];
}

export function analyzeRepositoryStatic(opts: {
  treeMode: "git-tree" | "root-fallback";
  entries: RepoTreeEntry[];
  fetchedFiles: FetchedRepoFile[];
}): DeepScanSummary {
  const totalRepoFiles = opts.entries.filter((e) => e.type === "blob").length;
  const scannedFiles = opts.fetchedFiles.map((f) => f.path);

  const buildSysResult = detectBuildSystemsFromTree(opts.entries, opts.fetchedFiles);
  const secretsResult = analyzeWorkflowSecrets(opts.fetchedFiles);
  const sdkResult = analyzeThirdPartySdks(opts.entries, opts.fetchedFiles);
  const envResult = analyzeEnvExampleFiles(opts.fetchedFiles);

  const externalServices = new Set<string>([
    ...sdkResult.externalServices,
    ...secretsResult.inferredServices,
    ...envResult.inferredServices,
  ]);

  const findings: DeepScanFinding[] = [
    ...buildSysResult.findings,
    ...secretsResult.findings,
    ...sdkResult.findings,
    ...envResult.findings,
  ];

  return {
    treeMode: opts.treeMode,
    totalRepoFiles,
    scannedFiles,
    buildSystems: buildSysResult.buildSystems,
    ciSecrets: {
      buildRequired: secretsResult.buildRequired,
      releaseOrSigningOnly: secretsResult.releaseOrSigningOnly,
    },
    externalServices: [...externalServices],
    requiredEnvVars: envResult.requiredEnvVars,
    findings,
  };
}

async function fetchOptionalJson<T>(
  url: string,
  headers: Record<string, string>,
): Promise<T | null> {
  try {
    const res = await fetch(url, { headers });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function fetchGitHubFileContent(
  apiBase: string,
  repo: string,
  filePath: string,
  headers: Record<string, string>,
): Promise<FetchedRepoFile | null> {
  const encodedPath = encodeGitHubContentPath(filePath);
  const data = await fetchOptionalJson<{
    type?: string;
    size?: number;
    encoding?: string;
    content?: string;
  }>(`${apiBase}/repos/${repo}/contents/${encodedPath}`, headers);

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }
  if (typeof data.size === "number" && data.size > MAX_FILE_BYTES) {
    return null;
  }
  if (typeof data.content !== "string") {
    return null;
  }

  const encoding = (data.encoding ?? "base64").toLowerCase();
  if (encoding === "base64") {
    const decoded = decodeBase64Utf8(data.content);
    if (decoded === null) return null;
    return { path: filePath, content: decoded };
  }
  if (encoding === "utf-8" || encoding === "utf8" || encoding === "none") {
    if (data.content.length > MAX_FILE_BYTES) return null;
    return { path: filePath, content: data.content };
  }
  return null;
}

export async function runRepositoryDeepScan(opts: {
  apiBase: string;
  repo: string;
  defaultBranch: string;
  headers: Record<string, string>;
  releaseAssetNames?: string[];
}): Promise<{
  deepScan: DeepScanSummary;
  entries: RepoTreeEntry[];
  fetchedFiles: FetchedRepoFile[];
  workflows: string[];
  detectedPlatforms: string[];
}> {
  const treeResponse = await fetchOptionalJson<{
    tree?: Array<{ path?: string; type?: string; size?: number }>;
  }>(
    `${opts.apiBase}/repos/${opts.repo}/git/trees/${encodeURIComponent(opts.defaultBranch)}?recursive=1`,
    opts.headers,
  );

  let treeMode: "git-tree" | "root-fallback" = "git-tree";
  const entries: RepoTreeEntry[] = [];
  let workflows: string[] = [];

  if (
    treeResponse &&
    typeof treeResponse === "object" &&
    !Array.isArray(treeResponse) &&
    Array.isArray(treeResponse.tree)
  ) {
    for (const raw of treeResponse.tree) {
      if (!raw || typeof raw.path !== "string" || !raw.path) continue;
      if (raw.type === "commit") continue;
      const entryType: "blob" | "tree" = raw.type === "tree" ? "tree" : "blob";
      entries.push({
        path: raw.path,
        type: entryType,
        size: typeof raw.size === "number" ? raw.size : undefined,
      });
      if (entryType === "blob" && /^\.github\/workflows\/[^/]+$/i.test(raw.path)) {
        workflows.push(getBaseName(raw.path));
      }
    }
  } else {
    treeMode = "root-fallback";
    const [rootRaw, workflowRaw] = await Promise.all([
      fetchOptionalJson<Array<{ name?: string; path?: string; type?: string; size?: number }>>(
        `${opts.apiBase}/repos/${opts.repo}/contents`,
        opts.headers,
      ),
      fetchOptionalJson<Array<{ name?: string; path?: string; type?: string; size?: number }>>(
        `${opts.apiBase}/repos/${opts.repo}/contents/.github/workflows`,
        opts.headers,
      ),
    ]);

    const rootEntries = Array.isArray(rootRaw) ? rootRaw : [];
    const workflowEntries = Array.isArray(workflowRaw) ? workflowRaw : [];

    for (const item of rootEntries) {
      const name = typeof item?.name === "string" ? item.name : "";
      if (!name) continue;
      const entryPath = typeof item?.path === "string" && item.path ? item.path : name;
      entries.push({
        path: entryPath,
        type: item?.type === "dir" || item?.type === "tree" ? "tree" : "blob",
        size: typeof item?.size === "number" ? item.size : undefined,
      });
    }

    for (const wf of workflowEntries) {
      const name = typeof wf?.name === "string" ? wf.name : "";
      if (!name) continue;
      workflows.push(name);
      const wfPath =
        typeof wf?.path === "string" && wf.path ? wf.path : `.github/workflows/${name}`;
      if (!entries.some((e) => e.path === wfPath)) {
        entries.push({
          path: wfPath,
          type: wf?.type === "dir" || wf?.type === "tree" ? "tree" : "blob",
          size: typeof wf?.size === "number" ? wf.size : undefined,
        });
      }
    }
  }

  const candidates = selectCandidateFilesToFetch(entries, DEFAULT_MAX_FILES_TO_FETCH);
  const fetchedResults = await Promise.all(
    candidates.map((filePath) =>
      fetchGitHubFileContent(opts.apiBase, opts.repo, filePath, opts.headers),
    ),
  );
  const fetchedFiles = fetchedResults.filter((f): f is FetchedRepoFile => f !== null);

  const deepScan = analyzeRepositoryStatic({
    treeMode,
    entries,
    fetchedFiles,
  });

  const detectedPlatforms = detectPlatformsFromTreeAndFiles({
    entries,
    workflows,
    assetNames: opts.releaseAssetNames ?? [],
    buildSystems: deepScan.buildSystems,
    fetchedFiles,
  });

  return {
    deepScan,
    entries,
    fetchedFiles,
    workflows,
    detectedPlatforms,
  };
}
