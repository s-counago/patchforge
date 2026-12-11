import type { ModConfig, UpdateStrategy } from "./schema.ts";

export interface GitHubRelease {
  tag_name: string;
  name: string | null;
  body?: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  html_url: string;
  assets: Array<{ name: string; size?: number; browser_download_url: string }>;
}

export interface ModReleaseDownload {
  modId: string;
  upstreamTag: string;
  version: string;
  platform: string;
  fileName: string;
  sizeBytes: number | null;
  sha256: string | null;
  downloadUrl: string;
  releaseUrl: string;
  workflowRunUrl: string | null;
  builtAt: string | null;
}

export interface GitHubTag {
  name: string;
  commit: { sha: string };
}

export interface ResolvedUpstreamVersion {
  tag: string;
  sha: string | null;
  publishedAt: string | null;
  source: "release" | "tag" | "branch";
  url: string;
}

export interface CompatibilityReport {
  repo: string;
  grade: "green" | "yellow" | "red";
  license: string | null;
  defaultBranch: string;
  language: string | null;
  recommendedStrategy: UpdateStrategy;
  recommendedTagPattern: string | null;
  latestDetectedVersion: string | null;
  detectedPlatforms: string[];
  workflows: string[];
  notes: string[];
}

export interface GitHubRequestOptions {
  apiBase?: string;
  githubToken?: string;
  forgeRepo?: string;
}

function readNodeEnv(key: string): string | undefined {
  if (typeof process !== "undefined" && process.env) {
    return process.env[key];
  }
  return undefined;
}

function ghApiBase(opts?: GitHubRequestOptions): string {
  return (opts?.apiBase || readNodeEnv("PATCHFORGE_GITHUB_API_BASE") || "https://api.github.com").replace(
    /\/$/,
    "",
  );
}

function ghHeaders(opts?: GitHubRequestOptions): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "forgeware-engine/0.1",
  };
  const token = opts?.githubToken || readNodeEnv("GITHUB_TOKEN") || readNodeEnv("GH_TOKEN");
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function fetchJson<T>(url: string, opts?: GitHubRequestOptions): Promise<T> {
  const res = await fetch(url, { headers: ghHeaders(opts) });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`GitHub API ${res.status} for ${url}: ${body.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

export function selectMatchingRelease(
  releases: GitHubRelease[],
  opts: { tagPattern?: string; ignorePrereleases: boolean },
): GitHubRelease | null {
  const regex = opts.tagPattern ? new RegExp(opts.tagPattern) : null;
  for (const rel of releases) {
    if (rel.draft) continue;
    if (opts.ignorePrereleases && rel.prerelease) continue;
    if (regex && !regex.test(rel.tag_name)) continue;
    return rel;
  }
  return null;
}

export function selectMatchingTag(
  tags: GitHubTag[],
  opts: { tagPattern?: string },
): GitHubTag | null {
  const regex = opts.tagPattern ? new RegExp(opts.tagPattern) : null;
  for (const tag of tags) {
    if (regex && !regex.test(tag.name)) continue;
    return tag;
  }
  return null;
}

export async function resolveLatestUpstreamVersion(
  config: ModConfig,
): Promise<ResolvedUpstreamVersion> {
  const { repo, strategy, tagPattern, ignorePrereleases, fallbackBranch } = config.upstream;

  if (strategy === "releases") {
    const releases = await fetchJson<GitHubRelease[]>(
      `${ghApiBase()}/repos/${repo}/releases?per_page=30`,
    );
    const matched = selectMatchingRelease(releases, { tagPattern, ignorePrereleases });
    if (matched) {
      let sha: string | null = null;
      try {
        const refData = await fetchJson<{ object?: { sha?: string } }>(
          `${ghApiBase()}/repos/${repo}/git/ref/tags/${encodeURIComponent(matched.tag_name)}`,
        );
        sha = refData.object?.sha ?? null;
      } catch {
        sha = null;
      }
      return {
        tag: matched.tag_name,
        sha,
        publishedAt: matched.published_at,
        source: "release",
        url: matched.html_url,
      };
    }
  }

  if (strategy === "tags" || strategy === "releases") {
    const tags = await fetchJson<GitHubTag[]>(
      `${ghApiBase()}/repos/${repo}/tags?per_page=30`,
    );
    const matched = selectMatchingTag(tags, { tagPattern });
    if (matched) {
      return {
        tag: matched.name,
        sha: matched.commit.sha,
        publishedAt: null,
        source: "tag",
        url: `https://github.com/${repo}/releases/tag/${encodeURIComponent(matched.name)}`,
      };
    }
  }

  const branchData = await fetchJson<{ commit: { sha: string; commit: { committer?: { date?: string } } } }>(
    `${ghApiBase()}/repos/${repo}/branches/${encodeURIComponent(fallbackBranch)}`,
  );
  return {
    tag: fallbackBranch,
    sha: branchData.commit.sha,
    publishedAt: branchData.commit.commit.committer?.date ?? null,
    source: "branch",
    url: `https://github.com/${repo}/tree/${encodeURIComponent(fallbackBranch)}`,
  };
}

export async function inspectRepository(
  repo: string,
  opts?: GitHubRequestOptions,
): Promise<CompatibilityReport> {
  const base = ghApiBase(opts);
  const meta = await fetchJson<{
    full_name: string;
    default_branch: string;
    language: string | null;
    archived: boolean;
    license: { spdx_id?: string } | null;
  }>(`${base}/repos/${repo}`, opts);

  const [releases, tags, rootEntries, workflowEntries] = await Promise.all([
    fetchJson<GitHubRelease[]>(`${base}/repos/${repo}/releases?per_page=15`, opts).catch(
      () => [] as GitHubRelease[],
    ),
    fetchJson<GitHubTag[]>(`${base}/repos/${repo}/tags?per_page=15`, opts).catch(
      () => [] as GitHubTag[],
    ),
    fetchJson<Array<{ name: string; type: string }>>(
      `${base}/repos/${repo}/contents`,
      opts,
    ).catch(() => [] as Array<{ name: string; type: string }>),
    fetchJson<Array<{ name: string }>>(
      `${base}/repos/${repo}/contents/.github/workflows`,
      opts,
    ).catch(() => [] as Array<{ name: string }>),
  ]);

  const notes: string[] = [];
  const rootNames = new Set(rootEntries.map((e) => e.name.toLowerCase()));
  const workflows = workflowEntries.map((w) => w.name);

  // Detect semver tag pattern vs noisy/mixed releases
  const semverRegex = /^v\d+\.\d+\.\d+$/;
  const stableReleases = releases.filter((r) => !r.draft && !r.prerelease);
  const semverReleases = stableReleases.filter((r) => semverRegex.test(r.tag_name));
  const hasMixedReleases =
    stableReleases.length > 0 && semverReleases.length > 0 && semverReleases.length < stableReleases.length;

  let recommendedStrategy: UpdateStrategy = "branch";
  let recommendedTagPattern: string | null = null;
  let latestDetectedVersion: string | null = null;

  if (semverReleases.length > 0) {
    recommendedStrategy = "releases";
    recommendedTagPattern = "^v\\d+\\.\\d+\\.\\d+$";
    latestDetectedVersion = semverReleases[0]!.tag_name;
    if (hasMixedReleases) {
      notes.push(
        "Releases mezclados detectados (ej. betas o modelos aparte): se recomienda filtrar con tagPattern ^v\\d+\\.\\d+\\.\\d+$.",
      );
    }
  } else if (stableReleases.length > 0) {
    recommendedStrategy = "releases";
    latestDetectedVersion = stableReleases[0]!.tag_name;
  } else if (tags.length > 0) {
    recommendedStrategy = "tags";
    const semverTag = tags.find((t) => semverRegex.test(t.name));
    if (semverTag) {
      recommendedTagPattern = "^v\\d+\\.\\d+\\.\\d+$";
      latestDetectedVersion = semverTag.name;
    } else {
      latestDetectedVersion = tags[0]!.name;
    }
  } else {
    recommendedStrategy = "branch";
    latestDetectedVersion = meta.default_branch;
    notes.push(`Sin releases ni tags detectados; se usará la rama '${meta.default_branch}'.`);
  }

  // Detect platforms
  const detectedPlatforms = new Set<string>();
  const wfJoined = workflows.join(" ").toLowerCase();
  const assetJoined = stableReleases
    .flatMap((r) => r.assets.map((a) => a.name.toLowerCase()))
    .join(" ");

  if (wfJoined.includes("windows") || assetJoined.includes("windows") || assetJoined.includes(".exe")) {
    detectedPlatforms.add("windows-x64");
  }
  if (wfJoined.includes("linux") || assetJoined.includes("linux") || assetJoined.includes(".deb")) {
    detectedPlatforms.add("linux-x64");
  }
  if (rootNames.has("android") || wfJoined.includes("android") || assetJoined.includes(".apk")) {
    detectedPlatforms.add("android-arm64");
  }
  if (detectedPlatforms.size === 0 && (rootNames.has("cargo.toml") || rootNames.has("package.json"))) {
    detectedPlatforms.add("windows-x64");
    detectedPlatforms.add("linux-x64");
  }

  // Compatibility grade
  const license = meta.license?.spdx_id ?? null;
  let grade: CompatibilityReport["grade"] = "green";

  if (meta.archived) {
    grade = "yellow";
    notes.push("El repositorio está archivado (no recibirá actualizaciones upstream).");
  }
  if (!license || license === "NOASSERTION") {
    grade = "red";
    notes.push("No tiene una licencia open-source estándar reconocida (riesgo legal al redistribuir).");
  }
  if (workflows.length === 0) {
    if (grade === "green") grade = "yellow";
    notes.push("No se encontraron workflows en .github/workflows para inferir la receta de build.");
  }
  if (rootNames.has("google-services.json")) {
    if (grade === "green") grade = "yellow";
    notes.push("Detectado google-services.json (puede requerir modo FOSS para compilar en Android sin push).");
  }
  if (rootNames.has("cargo.toml")) {
    notes.push("Proyecto Rust detectado: compilable en runners públicos de GitHub Actions (Linux y Windows).");
  }

  return {
    repo: meta.full_name,
    grade,
    license,
    defaultBranch: meta.default_branch,
    language: meta.language,
    recommendedStrategy,
    recommendedTagPattern,
    latestDetectedVersion,
    detectedPlatforms: [...detectedPlatforms],
    workflows,
    notes,
  };
}

export function forgeRepoSlug(opts?: GitHubRequestOptions): string {
  return (opts?.forgeRepo || readNodeEnv("PATCHFORGE_FORGE_REPO") || "s-counago/patchforge").trim();
}

export async function fetchLatestModRelease(
  modId: string,
  forgeRepo?: string,
  opts?: GitHubRequestOptions,
): Promise<ModReleaseDownload | null> {
  const resolvedRepo = forgeRepo || forgeRepoSlug(opts);
  const rollingTag = `${modId}-latest`;
  let rel: GitHubRelease;
  try {
    rel = await fetchJson<GitHubRelease>(
      `${ghApiBase(opts)}/repos/${resolvedRepo}/releases/tags/${encodeURIComponent(rollingTag)}`,
      opts,
    );
  } catch {
    return null;
  }

  // 1. Fast path: embedded <!-- patchforge-feed: {...} --> JSON inside the release body (0 extra hops)
  const embeddedMatch = /<!--\s*patchforge-feed:\s*(\{[\s\S]*?\})\s*-->/.exec(rel.body ?? "");
  if (embeddedMatch?.[1]) {
    try {
      const feed = JSON.parse(embeddedMatch[1]) as Record<string, unknown>;
      if (typeof feed.downloadUrl === "string" && typeof feed.fileName === "string") {
        return {
          modId: typeof feed.modId === "string" ? feed.modId : modId,
          upstreamTag: typeof feed.upstreamTag === "string" ? feed.upstreamTag : rel.tag_name,
          version:
            typeof feed.version === "string"
              ? feed.version
              : String(feed.upstreamTag ?? rel.tag_name).replace(/^v/i, ""),
          platform: typeof feed.platform === "string" ? feed.platform : "windows-x64",
          fileName: feed.fileName,
          sizeBytes: typeof feed.sizeBytes === "number" ? feed.sizeBytes : null,
          sha256: typeof feed.sha256 === "string" ? feed.sha256 : null,
          downloadUrl: feed.downloadUrl,
          releaseUrl: rel.html_url,
          workflowRunUrl: typeof feed.workflowRunUrl === "string" ? feed.workflowRunUrl : null,
          builtAt: typeof feed.builtAt === "string" ? feed.builtAt : rel.published_at,
        };
      }
    } catch {
      // Fall through to latest.json asset
    }
  }

  // 2. Fallback: fetch attached latest.json asset
  const latestAsset = rel.assets.find((a) => a.name === "latest.json");
  if (latestAsset) {
    try {
      const res = await fetch(latestAsset.browser_download_url);
      if (res.ok) {
        const rawText = (await res.text()).trim();
        const feed = JSON.parse(rawText) as Record<string, unknown>;
        if (typeof feed.downloadUrl === "string" && typeof feed.fileName === "string") {
          return {
            modId: typeof feed.modId === "string" ? feed.modId : modId,
            upstreamTag: typeof feed.upstreamTag === "string" ? feed.upstreamTag : rel.tag_name,
            version:
              typeof feed.version === "string"
                ? feed.version
                : String(feed.upstreamTag ?? rel.tag_name).replace(/^v/i, ""),
            platform: typeof feed.platform === "string" ? feed.platform : "windows-x64",
            fileName: feed.fileName,
            sizeBytes: typeof feed.sizeBytes === "number" ? feed.sizeBytes : null,
            sha256: typeof feed.sha256 === "string" ? feed.sha256 : null,
            downloadUrl: feed.downloadUrl,
            releaseUrl: rel.html_url,
            workflowRunUrl: typeof feed.workflowRunUrl === "string" ? feed.workflowRunUrl : null,
            builtAt: typeof feed.builtAt === "string" ? feed.builtAt : rel.published_at,
          };
        }
      }
    } catch {
      // Fall through to binary asset inspection
    }
  }

  // 3. Direct binary asset fallback
  const binAsset = rel.assets.find((a) => /\.(exe|apk|appimage|deb|zip)$/i.test(a.name));
  if (!binAsset) return null;

  return {
    modId,
    upstreamTag: rel.tag_name,
    version: rel.tag_name.replace(/^v/i, ""),
    platform: binAsset.name.includes("windows") ? "windows-x64" : "unknown",
    fileName: binAsset.name,
    sizeBytes: binAsset.size ?? null,
    sha256: null,
    downloadUrl: binAsset.browser_download_url,
    releaseUrl: rel.html_url,
    workflowRunUrl: null,
    builtAt: rel.published_at,
  };
}
