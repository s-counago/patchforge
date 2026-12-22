import type { AuditPolicy } from "./schema.ts";

export interface AuditFinding {
  severity: "violation" | "warning";
  rule: string;
  file: string;
  detail: string;
}

export interface AuditReport {
  passed: boolean;
  riskLevel: "low" | "medium" | "high";
  filesTouched: string[];
  addedFiles: string[];
  modifiedFiles: string[];
  deletedFiles: string[];
  addedLines: number;
  removedLines: number;
  findings: AuditFinding[];
  humanSummary: string;
}

interface ParsedFileDiff {
  path: string;
  status: "added" | "modified" | "deleted";
  addedCodeLines: string[];
  removedLineCount: number;
  /** Content a reviewer cannot read as text: binary data or a symbolic link. */
  opaque: boolean;
}

const DEPENDENCY_FILES = new Set([
  "Cargo.toml",
  "Cargo.lock",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "go.mod",
  "go.sum",
  "build.gradle",
  "build.gradle.kts",
]);

const BUILD_OR_CI_PATTERNS = [
  /^build\.rs$/,
  /^\.github\//,
  /^scripts\//,
  /^Makefile$/,
  /^CMakeLists\.txt$/,
];

const NETWORK_PATTERNS: Array<{ regex: RegExp; label: string }> = [
  { regex: /\bstd::net::/, label: "std::net usage" },
  { regex: /\breqwest::/, label: "reqwest HTTP client" },
  { regex: /\bTcpStream\b|\bUdpSocket\b/, label: "raw socket usage" },
  { regex: /\bfetch\s*\(/, label: "fetch() network call" },
  { regex: /\bhttps?:\/\/(?!example\.com)/i, label: "hardcoded URL" },
];

const PROCESS_SPAWN_PATTERNS: Array<{ regex: RegExp; label: string }> = [
  { regex: /\bstd::process::Command\b|\bCommand::new\s*\(/, label: "OS process spawn (Command::new)" },
  { regex: /\bchild_process\b/, label: "Node child_process import" },
];

const UNSAFE_PATTERNS: Array<{ regex: RegExp; label: string }> = [
  { regex: /\bunsafe\s*\{|\bunsafe\s+fn\b/, label: "Rust unsafe block/fn" },
];

export function parseUnifiedDiff(diffText: string): ParsedFileDiff[] {
  const files: ParsedFileDiff[] = [];
  const lines = diffText.split(/\r?\n/);

  let current: ParsedFileDiff | null = null;
  // Lines left in the hunk, from its header. Added code can itself start with "++", so the
  // "+++" prefix alone does not mean a file header.
  let oldLeft = 0;
  let newLeft = 0;

  for (const line of lines) {
    if (current && (oldLeft > 0 || newLeft > 0)) {
      if (line.startsWith("+")) {
        current.addedCodeLines.push(line.slice(1));
        newLeft--;
      } else if (line.startsWith("-")) {
        current.removedLineCount += 1;
        oldLeft--;
      } else if (!line.startsWith("\\")) {
        oldLeft--;
        newLeft--;
      }
      continue;
    }

    if (line.startsWith("diff --git ")) {
      if (current) {
        files.push(current);
      }
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const filePath = match?.[2] ?? "unknown";
      current = {
        path: filePath,
        status: "modified",
        addedCodeLines: [],
        removedLineCount: 0,
        opaque: false,
      };
      continue;
    }

    if (!current) continue;

    if (line.startsWith("new file mode ")) {
      current.status = "added";
      if (line.includes("120000")) current.opaque = true;
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      current.status = "deleted";
      continue;
    }
    if (line.startsWith("GIT binary patch") || line.startsWith("Binary files ")) {
      current.opaque = true;
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      newLeft = Number(hunk[2] ?? 1);
    }
  }

  if (current) {
    files.push(current);
  }
  return files;
}

/** Only whole-line comments. After a block comment, code can continue on the same line. */
function isCommentLine(line: string): boolean {
  return /^\s*(\/\/|#\s)/.test(line);
}

export function auditDiff(diffText: string, policy: AuditPolicy): AuditReport {
  const parsedFiles = parseUnifiedDiff(diffText);
  const findings: AuditFinding[] = [];

  const addedFiles: string[] = [];
  const modifiedFiles: string[] = [];
  const deletedFiles: string[] = [];
  let addedLines = 0;
  let removedLines = 0;

  if (parsedFiles.length === 0) {
    findings.push({
      severity: "violation",
      rule: "empty-patch",
      file: "(patch)",
      detail: "El parche está vacío o no es un unified diff válido.",
    });
  }

  for (const file of parsedFiles) {
    if (file.status === "added") addedFiles.push(file.path);
    else if (file.status === "deleted") deletedFiles.push(file.path);
    else modifiedFiles.push(file.path);

    addedLines += file.addedCodeLines.length;
    removedLines += file.removedLineCount;

    const baseName = file.path.split("/").pop() ?? file.path;

    if (policy.allowedPaths && policy.allowedPaths.length > 0) {
      const allowed = policy.allowedPaths.some((prefix) => file.path.startsWith(prefix));
      if (!allowed) {
        findings.push({
          severity: "violation",
          rule: "path-outside-scope",
          file: file.path,
          detail: `Archivo fuera de las rutas permitidas (${policy.allowedPaths.join(", ")}).`,
        });
      }
    }

    if (!policy.allowDependencyChanges && DEPENDENCY_FILES.has(baseName)) {
      findings.push({
        severity: "violation",
        rule: "dependency-change",
        file: file.path,
        detail: `Modificación de archivo de dependencias (${baseName}) bloqueada por política.`,
      });
    }

    if (
      !policy.allowBuildScriptChanges &&
      BUILD_OR_CI_PATTERNS.some((pattern) => pattern.test(file.path))
    ) {
      findings.push({
        severity: "violation",
        rule: "build-or-ci-change",
        file: file.path,
        detail: `Modificación de scripts de build/CI (${file.path}) bloqueada por política.`,
      });
    }

    if (file.opaque) {
      findings.push({
        severity: "violation",
        rule: "unreadable-content",
        file: file.path,
        detail: "El parche añade contenido binario o un enlace simbólico, que no se puede revisar como texto.",
      });
    }

    if (file.path.startsWith("src/updater")) {
      findings.push({
        severity: "warning",
        rule: "updater-touched",
        file: file.path,
        detail: "El parche modifica el subsistema de auto-actualización.",
      });
    }

    for (const rawLine of file.addedCodeLines) {
      if (isCommentLine(rawLine)) continue;

      if (!policy.allowNetworkCalls) {
        for (const p of NETWORK_PATTERNS) {
          if (p.regex.test(rawLine)) {
            findings.push({
              severity: "violation",
              rule: "unexpected-network",
              file: file.path,
              detail: `Patrón de red detectado (${p.label}): "${rawLine.trim().slice(0, 80)}"`,
            });
          }
        }
      }

      if (!policy.allowProcessSpawn) {
        for (const p of PROCESS_SPAWN_PATTERNS) {
          if (p.regex.test(rawLine)) {
            findings.push({
              severity: "violation",
              rule: "unexpected-process-spawn",
              file: file.path,
              detail: `Ejecución de proceso detectada (${p.label}): "${rawLine.trim().slice(0, 80)}"`,
            });
          }
        }
      }

      if (!policy.allowUnsafeCode) {
        for (const p of UNSAFE_PATTERNS) {
          if (p.regex.test(rawLine)) {
            findings.push({
              severity: "violation",
              rule: "unexpected-unsafe",
              file: file.path,
              detail: `Código unsafe detectado (${p.label}): "${rawLine.trim().slice(0, 80)}"`,
            });
          }
        }
      }
    }
  }

  const violations = findings.filter((f) => f.severity === "violation");
  const warnings = findings.filter((f) => f.severity === "warning");
  const passed = violations.length === 0;
  const riskLevel: AuditReport["riskLevel"] =
    violations.length > 0 ? "high" : warnings.length > 0 ? "medium" : "low";

  const filesTouched = parsedFiles.map((f) => f.path);
  const netNote = policy.allowNetworkCalls ? "red permitida por política" : "sin llamadas de red";
  const depNote = policy.allowDependencyChanges
    ? "cambios de dependencias permitidos"
    : "sin dependencias nuevas";

  const humanSummary = passed
    ? `Auditado OK (${riskLevel}): ${addedFiles.length} archivo(s) nuevo(s), ${modifiedFiles.length} modificado(s), +${addedLines}/-${removedLines} líneas (${netNote}, ${depNote}).`
    : `Auditado BLOQUEADO: ${violations.length} infracción(es) detectada(s) en ${filesTouched.length} archivo(s).`;

  return {
    passed,
    riskLevel,
    filesTouched,
    addedFiles,
    modifiedFiles,
    deletedFiles,
    addedLines,
    removedLines,
    findings,
    humanSummary,
  };
}
