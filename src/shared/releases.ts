/** Changelog drafts, tag suggestions and tag checks for the release train, shared by the server and the page. */

import type { ReleaseRepo } from "./types.ts";

/** A GitHub release found on the train, including unpublished drafts. */
export interface ReleaseLinkState {
  id: number;
  tag: string;
  draft: boolean;
  url: string;
}

/** Saved notes, the effective target commit, and uploaded asset filenames. */
export interface GitHubRelease extends ReleaseLinkState {
  notes: string;
  sha: string | null;
  assets: string[];
}

/** The release for a selected tag, and the commit of that tag if it already exists. */
export interface ReleaseDraftStatus {
  release: GitHubRelease | null;
  tagSha: string | null;
}

/** A tag push would override the target of this saved GitHub draft. */
export function draftTagRefusal(draft: GitHubRelease | null | undefined, sha: string | null): string | null {
  if (!draft?.draft || (draft.sha && draft.sha === sha)) return null;
  return draft.sha
    ? `The GitHub draft targets a different commit (${draft.sha.slice(0, 12)})`
    : "The GitHub draft target could not be verified";
}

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

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** The regular expression of one GitHub filter pattern, or null when it makes none. */
function patternRegex(pattern: string): RegExp | null {
  let source = "";
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index] ?? "";
    // each wildcard a group, so a "?" or "+" after it applies to all of it
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        source += "(?:.*)";
        index++;
      } else source += "(?:[^/]*)";
    } else if (char === "?" || char === "+") {
      // zero or one, or one or more, of the character before, as in a regular expression
      source += char;
    } else if (char === "[" && pattern.indexOf("]", index) > index) {
      const end = pattern.indexOf("]", index);
      source += pattern.slice(index, end + 1);
      index = end;
    } else if (char === "\\" && index + 1 < pattern.length) {
      source += literal(pattern[++index] ?? "");
    } else {
      source += literal(char);
    }
  }
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return null;
  }
}

/**
 * True when `tag` passes a GitHub workflow tag filter: the last pattern that matches decides, and a
 * pattern starting with "!" excludes. `*` matches anything but "/", `**` anything.
 */
export function matchesTagFilter(tag: string, patterns: string[]): boolean {
  let passes = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    if (patternRegex(negated ? pattern.slice(1) : pattern)?.test(tag)) passes = !negated;
  }
  return passes;
}

/**
 * Why `tag` cannot be pushed for `release` (ADR 0020), or null when it can: the repo must be ready
 * (which means its commit is GitHub's), still at `sha` when one is given, and for a repo released
 * by CI the tag must start a release workflow. Whether git takes the name and the tag is new is
 * for the server to check.
 */
export function tagRefusal(release: ReleaseRepo, tag: string, sha?: string): string | null {
  if (release.state !== "ready") return `${release.name} is not ready to release`;
  if (!release.sha || (sha !== undefined && sha !== release.sha)) {
    return `${release.defaultBranch ?? "The default branch"} has moved since the page was read; look again`;
  }
  if (!tag) return "Give a tag";
  if (/\s/.test(tag)) return "Give a tag without spaces";
  if (release.mode !== "manual" && !release.tagFilters.some((filter) => matchesTagFilter(tag, filter))) {
    return `No release workflow runs on ${tag}; they run on ${release.tagFilters.map((filter) => filter.join(", ")).join(" or ")}`;
  }
  return null;
}

/** GitHub's list of workflow runs for a pushed tag. */
export function tagRunsUrl(slug: string, tag: string): string {
  return `https://github.com/${slug}/actions?${new URLSearchParams({ query: `branch:${tag}` })}`;
}
