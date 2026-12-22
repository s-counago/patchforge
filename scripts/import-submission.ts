/**
 * Writes a submission from the public site into mods/ so it can be reviewed as a normal diff.
 * Nothing from the submission runs. Usage: npm run submissions:import -- <id>
 */
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { auditDiff } from "../src/auditor.ts";
import { DEFAULT_AUDIT_POLICY, DEFAULT_BUDGET, validateModConfig } from "../src/schema.ts";
import { deriveRelativeModPath } from "../src/submit.ts";

const [id] = process.argv.slice(2);
if (!id || !/^[a-z0-9]{12}$/.test(id)) throw new Error("Usage: npm run submissions:import -- <submission id>");
const site = (process.env.FORGEWARE_SERVER_URL ?? "https://forgeware.sejio.computer").replace(/\/+$/, "");

const res = await fetch(`${site}/api/submissions/${id}`);
if (!res.ok) throw new Error(`${site} answered ${res.status}`);
const { bundle, author } = (await res.json()) as {
  author: string | null;
  bundle: { config: unknown; specMarkdown: string; patchDiff: string };
};

const submitted = validateModConfig(bundle.config);
const audit = auditDiff(bundle.patchDiff, DEFAULT_AUDIT_POLICY);
if (!audit.passed) throw new Error(`Blocked by the audit: ${audit.humanSummary}`);

// The submitter picks the feature, never the policy, the budget or which workflow runs
const config = validateModConfig({
  ...submitted,
  platforms: Object.fromEntries(
    Object.entries(submitted.platforms).map(([name, spec]) => [name, { ...spec, workflow: undefined }]),
  ),
  auditPolicy: { ...DEFAULT_AUDIT_POLICY, allowedPaths: audit.filesTouched },
  budget: DEFAULT_BUDGET,
});
const target = deriveRelativeModPath(path.join("submission", config.id), config).relativeModPath;
if (fs.existsSync(target)) throw new Error(`${target} already exists. Move it away first.`);

fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(path.join(target, "mod.yaml"), YAML.stringify(config));
fs.writeFileSync(path.join(target, "spec.md"), bundle.specMarkdown);
fs.writeFileSync(path.join(target, "patch.diff"), bundle.patchDiff);

console.log(`Imported into ${target}, sent by https://github.com/${author}\n${audit.humanSummary}\n`);
console.log("Read these before you commit. CI would run them as written:");
for (const [name, spec] of Object.entries(config.platforms)) {
  console.log(`  ${name}: test=${spec.testCommand ?? "none"} build=${spec.buildCommand ?? "none"}`);
}
