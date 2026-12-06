/** Changelog drafts and tag suggestions for the release train, shared by the server and the page. */

/** Conventional-commit types, in the order a changelog lists their sections. */
const SECTIONS: [string, string[]][] = [
  ["Breaking changes", []],
  ["Features", ["feat"]],
  ["Fixes", ["fix"]],
  ["Performance", ["perf"]],
  ["Documentation", ["docs"]],
  ["Maintenance", ["refactor", "test", "build", "ci", "chore", "style", "revert"]],
  ["Other", []],
];

const CONVENTIONAL = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/;

/** The type, scope and text of a conventional-commit subject, or null for any other subject. */
export function parseConventional(
  subject: string,
): { type: string; scope: string | null; breaking: boolean; text: string } | null {
  const match = CONVENTIONAL.exec(subject.trim());
  if (!match) return null;
  return {
    type: (match[1] ?? "").toLowerCase(),
    scope: match[2] || null,
    breaking: match[3] === "!",
    text: match[4] ?? "",
  };
}

/**
 * A markdown changelog of commit subjects, oldest first in each section. Grouped by conventional
 * type when most subjects use it, otherwise a plain list.
 */
export function changelog(commits: { sha: string; subject: string }[]): string {
  const ordered = [...commits].reverse();
  const parsed = ordered.map((commit) => ({ commit, conventional: parseConventional(commit.subject) }));
  const line = (text: string, sha: string) => `- ${text} (${sha.slice(0, 7)})`;
  if (parsed.filter((entry) => entry.conventional).length * 2 < parsed.length) {
    return ordered.map((commit) => line(commit.subject, commit.sha)).join("\n");
  }
  const sections = new Map<string, string[]>(SECTIONS.map(([title]) => [title, []]));
  for (const { commit, conventional } of parsed) {
    const title = !conventional
      ? "Other"
      : conventional.breaking
        ? "Breaking changes"
        : (SECTIONS.find(([, types]) => types.includes(conventional.type))?.[0] ?? "Other");
    const text = conventional
      ? `${conventional.scope ? `**${conventional.scope}:** ` : ""}${conventional.text}`
      : commit.subject;
    sections.get(title)?.push(line(text, commit.sha));
  }
  return [...sections]
    .filter(([, lines]) => lines.length > 0)
    .map(([title, lines]) => `## ${title}\n\n${lines.join("\n")}`)
    .join("\n\n");
}

const SEMVER = /^(\D*)(\d+)\.(\d+)\.(\d+)/;

function versionParts(version: string): [number, number, number] | null {
  const match = SEMVER.exec(version);
  return match ? [Number(match[2]), Number(match[3]), Number(match[4])] : null;
}

function newer(a: [number, number, number], b: [number, number, number]): boolean {
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return (a[index] ?? 0) > (b[index] ?? 0);
  }
  return false;
}

/**
 * The tag to suggest next: the version in the package manifest when it is newer than the tag (the
 * usual "bump, then tag"), otherwise the tag bumped by what the commits say: major for a breaking
 * change (minor before 1.0), minor for a feature, patch for the rest.
 */
export function nextTag(tag: string | null, subjects: string[], manifestVersion: string | null): string {
  const prefix = tag ? (SEMVER.exec(tag)?.[1] ?? "v") : "v";
  const current = tag ? versionParts(tag) : null;
  const manifest = manifestVersion ? versionParts(manifestVersion) : null;
  if (manifest && (!current || newer(manifest, current))) return `${prefix}${manifest.join(".")}`;
  if (!current) return `${prefix}0.1.0`;
  const parsed = subjects.map(parseConventional);
  const [major, minor, patch] = current;
  if (parsed.some((entry) => entry?.breaking)) {
    return major === 0 ? `${prefix}0.${minor + 1}.0` : `${prefix}${major + 1}.0.0`;
  }
  if (parsed.some((entry) => entry?.type === "feat")) return `${prefix}${major}.${minor + 1}.0`;
  return `${prefix}${major}.${minor}.${patch + 1}`;
}

/** Longest release description sent in the address; GitHub refuses very long addresses. */
const MAX_URL_BODY = 6000;

/** GitHub's new release page with the tag, target branch, title and description filled in. */
export function newReleaseUrl(slug: string, tag: string, target: string, body: string): string {
  const query = new URLSearchParams({
    tag,
    target,
    title: tag,
    body: body.length > MAX_URL_BODY ? `${body.slice(0, MAX_URL_BODY)}\n\n...` : body,
  });
  return `https://github.com/${slug}/releases/new?${query}`;
}
