/** Request rules shared by the public Worker and the local Studio. No Node imports: this runs on the edge. */

export const REQUEST_PLATFORMS = ["windows-x64", "linux-x64", "android-arm64"] as const;
export type RequestPlatform = (typeof REQUEST_PLATFORMS)[number];

export const TITLE_MAX = 80;
export const BODY_MAX = 4000;
export const BODY_MIN = 20;

export interface ModRequest {
  id: string;
  repo: string;
  title: string;
  body: string;
  platforms: RequestPlatform[];
  sourceUrl: string | null;
  grade: "green" | "yellow";
  baseVersion: string | null;
  votes: number;
  /** Whether the person looking has voted. */
  voted: boolean;
  /** GitHub name of whoever asked. */
  author: string | null;
  createdAt: string;
}

export interface RequestInput {
  repo: string;
  title: string;
  body: string;
  platforms: RequestPlatform[];
  sourceUrl: string | null;
}

const OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})";
const NAME = "[A-Za-z0-9._-]{1,100}";
const SLUG = new RegExp(`^${OWNER}/${NAME}$`);
const GITHUB_URL = new RegExp(`^(?:https?://)?(?:www\\.)?github\\.com/(${OWNER})/(${NAME})(?:[/?#].*)?$`, "i");
const ISSUE_URL = new RegExp(
  `^(?:https?://)?(?:www\\.)?github\\.com/(${OWNER})/(${NAME})/issues/(\\d{1,9})(?:[/?#].*)?$`,
  "i",
);

export function parseRepo(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  const url = GITHUB_URL.exec(text);
  const slug = (url ? `${url[1]}/${url[2]}` : text).replace(/\.git$/i, "");
  if (!SLUG.test(slug) || /\/\.{1,2}$/.test(slug)) return null;
  return slug;
}

export function parseIssueUrl(raw: unknown): { repo: string; number: number; url: string } | null {
  if (typeof raw !== "string") return null;
  const match = ISSUE_URL.exec(raw.trim());
  if (!match) return null;
  const repo = `${match[1]}/${match[2]}`;
  return { repo, number: Number(match[3]), url: `https://github.com/${repo}/issues/${match[3]}` };
}

/** Drops control and bidirectional-override characters, which can hide text from a reviewer. */
export function cleanText(raw: unknown, max: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .trim()
    .slice(0, max);
}

export function parseRequestInput(raw: Record<string, unknown>): RequestInput {
  const issue = parseIssueUrl(raw.sourceUrl);
  const repo = parseRepo(raw.repo) ?? issue?.repo ?? null;
  if (!repo) throw new Error("Enter a GitHub repository, like owner/name.");
  const title = cleanText(raw.title, TITLE_MAX).replace(/\s+/g, " ");
  if (title.length < 3) throw new Error("Give the feature a short name.");
  const body = cleanText(raw.body, BODY_MAX);
  if (body.length < BODY_MIN) throw new Error(`Describe the feature in at least ${BODY_MIN} characters.`);
  const requested = Array.isArray(raw.platforms) ? raw.platforms : [];
  const platforms = REQUEST_PLATFORMS.filter((p) => requested.includes(p));
  return {
    repo,
    title,
    body,
    platforms: platforms.length > 0 ? platforms : ["windows-x64"],
    sourceUrl: issue?.url ?? null,
  };
}
