/**
 * What the board shows of the repo health checks (ADR 0023): their names, a repo's summary, and the
 * version floors, which the settings check too.
 */

import type { HealthCheckId, HealthResult, RepoHealth } from "./types.ts";

/**
 * A kind of project a repo can be, recognised from its manifests. A check that names one only runs
 * on repos of that kind, so a Node repo is never held to a Python floor.
 *
 * To add a language: add it here, say how a repo is recognised in `ECOSYSTEM_DETECTORS`
 * (server/health.ts), and declare its checks in `HEALTH_INFO` and `CHECKS`.
 */
export const ECOSYSTEMS = {
  python: {
    label: "Python",
    detects: "a pyproject.toml that names a project or sets requires-python",
    manifest: "pyproject.toml",
    floorField: "requires-python",
    floorKey: "healthPythonFloor",
    floorPlaceholder: ">=3.10",
    parseFloor: pythonFloor,
  },
  node: {
    label: "Node",
    detects: "a package.json",
    manifest: "package.json",
    floorField: "engines.node",
    floorKey: "healthNodeFloor",
    floorPlaceholder: ">=20",
    parseFloor: nodeFloor,
  },
} as const satisfies Record<string, EcosystemInfo>;

/** One entry of `ECOSYSTEMS`. */
interface EcosystemInfo {
  label: string;
  /** How a repo is recognised as one, to finish "Recognised by ..." in the settings. */
  detects: string;
  /** The file the language's version floor is declared in, and the field of it. */
  manifest: string;
  floorField: string;
  /** The setting that pins the floor for the whole board. */
  floorKey: "healthPythonFloor" | "healthNodeFloor";
  floorPlaceholder: string;
  /** The lowest version a declared range allows; null when it sets none. */
  parseFloor: (spec: string) => string | null;
}

export type EcosystemId = keyof typeof ECOSYSTEMS;

/** The ecosystems, in the order the settings list them. */
export const ECOSYSTEM_IDS = Object.keys(ECOSYSTEMS) as EcosystemId[];

/** What the settings and the health tab say of a check. */
export interface HealthCheckInfo {
  /** The name of the check. */
  label: string;
  /** One line on what it looks for. */
  help: string;
  /** The kind of repo it runs on; null for every repo. */
  ecosystem: EcosystemId | null;
  /** It compares the version floor of its ecosystem, which the settings can pin. */
  floor?: true;
}

/**
 * Every health check: its name, what it looks for and which repos it runs on. Declaring a check
 * means an id in `HEALTH_CHECKS` (types.ts), an entry here and its function in `CHECKS`
 * (server/health.ts); the compiler asks for all three.
 */
export const HEALTH_INFO: Record<HealthCheckId, HealthCheckInfo> = {
  license: { label: "License", help: "A LICENSE, LICENCE or COPYING file at the root.", ecosystem: null },
  readme: { label: "README", help: "A README at the root.", ecosystem: null },
  ci: { label: "CI workflow", help: "At least one workflow in .github/workflows.", ecosystem: null },
  "deps-bot": { label: "Dependency updates", help: "Dependabot or Renovate is set up.", ecosystem: null },
  actions: {
    label: "Action versions",
    help: "Workflow actions are on the newest major used anywhere on the board.",
    ecosystem: null,
  },
  "release-workflow": {
    label: "Release workflow",
    help: "A workflow releases or publishes on a pushed tag. Only for repos that publish a package.",
    ecosystem: null,
  },
  "release-age": {
    label: "Recent release",
    help: "The newest tag is not stale. Only for repos that publish a package.",
    ecosystem: null,
  },
  "branch-cleanup": {
    label: "Deletes merged branches",
    help: "GitHub deletes a pull request's branch once it is merged.",
    ecosystem: null,
  },
  python: {
    label: "Python version",
    help: "requires-python has the same lower bound as the rest of the board.",
    ecosystem: "python",
    floor: true,
  },
  node: {
    label: "Node version",
    help: "engines.node has the same lower bound as the rest of the board.",
    ecosystem: "node",
    floor: true,
  },
};

/** The name of each check, as the health tab and settings list it. */
export const HEALTH_LABEL = Object.fromEntries(
  (Object.entries(HEALTH_INFO) as [HealthCheckId, HealthCheckInfo][]).map(([id, info]) => [id, info.label]),
) as Record<HealthCheckId, string>;

/** Whether a check runs on a repo of these kinds. */
export function checkApplies(id: HealthCheckId, ecosystems: readonly EcosystemId[]): boolean {
  const needs = HEALTH_INFO[id].ecosystem;
  return needs === null || ecosystems.includes(needs);
}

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
export function pinnedFloor(text: string, kind: EcosystemId): string | null {
  const value = text.trim();
  if (!value) return null;
  const bare = /^v?(\d+(?:\.\d+)*)$/.exec(value)?.[1];
  if (bare) return normaliseVersion(bare);
  return ECOSYSTEMS[kind].parseFloor(value);
}
