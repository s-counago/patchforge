import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildAgentInvocation, LocalCliAdapter } from "../src/agent.ts";
import { auditDiff } from "../src/auditor.ts";
import { findProgram } from "../src/exec.ts";
import { parseIssueUrl, parseRepo } from "../src/requests.ts";
import { DEFAULT_AUDIT_POLICY } from "../src/schema.ts";
import { installFakeAgent } from "./support/fake-agent.ts";

const HOSTILE = 'x" & calc.exe & $(calc) `calc` %PATH%';

test("request text never reaches a shell", () => {
  for (const agent of ["claude", "codex", "gemini"] as const) {
    for (const executable of ["C:\\bin\\agent.exe", "C:\\bin\\agent.cmd"]) {
      const call = buildAgentInvocation(agent, executable, HOSTILE);
      assert.equal(call.stdin, HOSTILE);
      assert.ok(!call.args.some((arg) => arg.includes("calc")));
    }
  }
  const agy = buildAgentInvocation("agy", "C:\\bin\\agy.exe", HOSTILE);
  assert.equal(agy.shell, false);
  assert.equal(agy.args.at(-1), `--print=${HOSTILE}`);
  assert.throws(() => buildAgentInvocation("agy", "C:\\bin\\agy.cmd", HOSTILE), /official app/);
});

test("programs planted in the working directory are never picked", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forgeware-plant-"));
  const file = path.join(dir, process.platform === "win32" ? "claude.exe" : "claude");
  fs.writeFileSync(file, "", { mode: 0o755 });
  const cwd = process.cwd();
  try {
    process.chdir(dir);
    assert.equal(findProgram("claude", { PATH: ["", ".", "bin"].join(path.delimiter) }), null);
    assert.equal(findProgram("claude", { PATH: dir }), file);
  } finally {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the adapter runs the agent in the checkout, streams output, and can be cancelled", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forgeware-agent-"));
  const restore = installFakeAgent(path.join(dir, "bin"));
  const checkoutDir = path.join(dir, "checkout");
  fs.mkdirSync(checkoutDir);
  const ctx = { checkoutDir, upstreamRepo: "a/b", targetTag: "v1", modName: "m", failureOutput: "", attempt: 1, maxAttempts: 1 };
  try {
    let output = "";
    await new LocalCliAdapter({ command: "claude", onOutput: (text) => (output += text) }).createPatch({ ...ctx, specMarkdown: HOSTILE });
    assert.match(output, /editing/);
    assert.equal(fs.existsSync(path.join(checkoutDir, "forgeware_mod.txt")), true);

    const controller = new AbortController();
    const slow = new LocalCliAdapter({ command: "claude", signal: controller.signal, onOutput: () => controller.abort() });
    await assert.rejects(slow.createPatch({ ...ctx, specMarkdown: "FAKE_AGENT_HANG" }), /cancelled/);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("the audit reads every added line, including ones that look like diff headers", () => {
  const diff = (line: string) => `diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1,2 @@\n let i;\n${line}\n`;
  for (const line of ['+++i, fetch("https://evil.test");', '+/* */ fetch("https://evil.test");', '+* fetch("https://evil.test");']) {
    assert.equal(auditDiff(diff(line), DEFAULT_AUDIT_POLICY).passed, false, line);
  }
  assert.equal(auditDiff(diff("+++i;"), DEFAULT_AUDIT_POLICY).addedLines, 1);
  const binary = "diff --git a/x.bin b/x.bin\nnew file mode 100644\nindex 0..1\nGIT binary patch\nliteral 3\nKcmZ\n";
  assert.equal(auditDiff(binary, DEFAULT_AUDIT_POLICY).passed, false);
  const link = "diff --git a/l b/l\nnew file mode 120000\n--- /dev/null\n+++ b/l\n@@ -0,0 +1 @@\n+/etc/passwd\n";
  assert.equal(auditDiff(link, DEFAULT_AUDIT_POLICY).passed, false);
});

test("repository and issue links are parsed strictly", () => {
  assert.equal(parseRepo("https://github.com/anomalyco/hex.git"), "anomalyco/hex");
  assert.equal(parseRepo("anomalyco/hex"), "anomalyco/hex");
  for (const bad of ["--upload-pack=x/y", "a/..", "a/b/c", "https://evil.com/a/b", "a b/c", ""]) assert.equal(parseRepo(bad), null, bad);
  assert.equal(parseIssueUrl("https://github.com/a/b/issues/7#issuecomment-1")?.url, "https://github.com/a/b/issues/7");
  assert.equal(parseIssueUrl("https://github.com/a/b/pull/7"), null);
});
