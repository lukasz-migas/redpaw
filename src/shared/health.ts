/**
 * What the board shows of the repo health checks (ADR 0023): their names, a repo's summary, and the
 * version floors, which the settings check too.
 */

import type { HealthCheckId, HealthResult, RepoHealth } from "./types.ts";

/** The name of each check, as the health tab and settings list it. */
export const HEALTH_LABEL: Record<HealthCheckId, string> = {
  license: "License",
  readme: "README",
  ci: "CI workflow",
  "deps-bot": "Dependency updates",
  python: "Python version",
  node: "Node version",
  "release-workflow": "Release workflow",
  "release-age": "Recent release",
  actions: "Action versions",
  "branch-cleanup": "Deletes merged branches",
};

/** A repo's health at a glance: its worst outcome (null when no check applies) and what is not passing. */
export interface HealthSummary {
  worst: "fail" | "warn" | "pass" | null;
  issues: HealthResult[];
}

/** The worst outcome of a repo's checks and the checks that warn or fail, failures first. */
export function healthSummary(health: RepoHealth | undefined): HealthSummary {
  const results = health?.results ?? [];
  const fails = results.filter((result) => result.status === "fail");
  const warns = results.filter((result) => result.status === "warn");
  const worst =
    fails.length > 0
      ? "fail"
      : warns.length > 0
        ? "warn"
        : results.some((result) => result.status === "pass")
          ? "pass"
          : null;
  return { worst, issues: [...fails, ...warns] };
}

const WORST_RANK = { fail: 3, warn: 2, pass: 1 } as const;

/** A number that sorts failing repos first, then warning, then passing, more issues first; null when no check applies. */
export function healthRank(summary: HealthSummary): number | null {
  return summary.worst ? WORST_RANK[summary.worst] * 1000 + summary.issues.length : null;
}

/** The parts of a version as numbers, without trailing zeros: "3.10.0" is [3, 10]. */
function versionParts(version: string): number[] {
  const parts = version.split(".").map(Number);
  while (parts.length > 1 && parts.at(-1) === 0) parts.pop();
  return parts;
}

/** A version written without trailing zeros, so "18.0.0" and "18" are the same floor. */
function normaliseVersion(version: string): string {
  return versionParts(version).join(".");
}

/** Negative when `a` is the older version, positive when it is the newer, zero when they are equal. */
export function compareVersions(a: string, b: string): number {
  const [left, right] = [versionParts(a), versionParts(b)];
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * The lowest Python a `requires-python` specifier such as ">=3.9,<4" allows, as a version ("3.9");
 * null when it sets none. With several lower bounds, the highest wins.
 */
export function pythonFloor(spec: string): string | null {
  let floor: string | null = null;
  for (const clause of spec.split(",")) {
    const match = /^\s*(?:>=|~=|===?|>)\s*v?(\d+(?:\.\d+)*)/.exec(clause);
    if (match?.[1] && (floor === null || compareVersions(match[1], floor) > 0)) floor = match[1];
  }
  return floor === null ? null : normaliseVersion(floor);
}

/**
 * The lowest Node an `engines.node` range such as "^18.17 || >=20" allows, as a version ("18.17");
 * null when some part of it has no lower bound ("*", "<20").
 */
export function nodeFloor(spec: string): string | null {
  let floor: string | null = null;
  for (const branch of spec.split("||")) {
    const match = /^\s*(?:>=|>|\^|~|=)?\s*v?(\d+(?:\.\d+){0,2})/.exec(branch);
    if (!match?.[1]) return null;
    if (floor === null || compareVersions(match[1], floor) < 0) floor = match[1];
  }
  return floor === null ? null : normaliseVersion(floor);
}

/**
 * The floor a version typed in settings pins: a specifier as the manifests write it (">=3.10",
 * "^20"), or a bare version ("3.10"), which counts as its own floor. Null when it is empty or
 * sets none.
 */
export function pinnedFloor(text: string, kind: "python" | "node"): string | null {
  const value = text.trim();
  if (!value) return null;
  const bare = /^v?(\d+(?:\.\d+)*)$/.exec(value)?.[1];
  if (bare) return normaliseVersion(bare);
  return kind === "python" ? pythonFloor(value) : nodeFloor(value);
}
