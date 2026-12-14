import { compareVersions, pepClauses, raiseRequirement, raiseSpec, tagVersion } from "./releaseRun.ts";
import type { ReleasePackage } from "./types.ts";

export type DriftEcosystem = ReleasePackage["ecosystem"];

export interface DriftTarget {
  upstream: string;
  package: string;
  ecosystem: DriftEcosystem;
  tag: string;
  version: string;
}

export interface DriftRequirement {
  file: "pyproject.toml" | "package.json";
  line: number | null;
  editorLine?: number | null;
  id: string;
  current: string;
  suggested: string | null;
}

export interface DriftRepo {
  key: string;
  name: string;
  defaultBranch: string | null;
  worktree?: string;
  requirements: DriftRequirement[];
  lockFiles: string[];
  status: "blocked" | "unknown" | "done";
}

export interface DriftGroup extends DriftTarget {
  repos: DriftRepo[];
}

export interface DriftRun {
  id: string;
  target: DriftTarget;
  repos: DriftRepo[];
}

export interface DriftBoard {
  groups: DriftGroup[];
  run: DriftRun | null;
}

const PY_RELEASE = /^v?\d+(?:\.\d+)*(?:(?:[-_.]?(?:a|alpha|b|beta|c|rc|pre|preview|post|rev|r|dev)[-_.]?\d*))?$/i;
const PY_POST = /[-_.]?(?:post|rev|r)[-_.]?(\d*)$/i;
const NPM_RELEASE =
  /^v?(0|[1-9]\d*)(?:\.(0|[1-9]\d*|[xX*]))?(?:\.(0|[1-9]\d*|[xX*]))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const NPM_STABLE = /^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** The stable version named by a train tag, when this ecosystem can use it. */
export function stableTagVersion(
  tag: string,
  ecosystem: DriftEcosystem,
  name = "",
  matchesWorkflow = false,
): string | null {
  const scoped = name && tag.startsWith(`${name}@`);
  if (!scoped && tag.includes("@")) return null;
  const value = scoped ? tag.slice(name.length + 1) : matchesWorkflow ? tagVersion(tag) : tag.replace(/^release-/i, "");
  const pattern = ecosystem === "npm" ? NPM_STABLE : /^v?\d+(?:\.\d+)*(?:[-_.]?(?:post|rev|r)[-_.]?\d*)?$/i;
  return pattern.test(value) ? value.replace(/^v/i, "") : null;
}

/** Order two supported versions of a release. */
export function compareDriftVersions(version: string, bound: string, ecosystem: DriftEcosystem): number {
  const order = compareVersions(version, bound);
  if (ecosystem !== "python") return order;
  const boundPost = PY_POST.exec(bound);
  const targetPost = PY_POST.exec(version);
  return boundPost && targetPost && compareVersions(version.replace(PY_POST, ""), bound.replace(PY_POST, "")) === 0
    ? Number(targetPost[1]) - Number(boundPost[1])
    : order;
}

function pythonClause(op: string, bound: string, version: string): boolean | null {
  if (op === "===") return version.toLowerCase() === bound.toLowerCase();
  if ((op === "==" || op === "!=") && /^v?\d+(?:\.\d+)*\.\*$/i.test(bound)) {
    const prefix = bound.replace(/^v/i, "").slice(0, -2).split(".").map(Number);
    const parts =
      version
        .match(/^\d+(?:\.\d+)*/)?.[0]
        .split(".")
        .map(Number) ?? [];
    const same = prefix.every((number, index) => number === (parts[index] ?? 0));
    return op === "==" ? same : !same;
  }
  if (!PY_RELEASE.test(bound)) return null;
  const order = compareDriftVersions(version, bound, "python");
  switch (op) {
    case "==":
      return order === 0;
    case "!=":
      return order !== 0;
    case ">=":
      return order >= 0;
    case "<=":
      return order <= 0;
    case ">":
      return (
        order > 0 &&
        !(PY_POST.test(version) && !PY_POST.test(bound) && compareVersions(version.replace(PY_POST, ""), bound) === 0)
      );
    case "<":
      return order < 0;
    case "~=": {
      const prefix = bound
        .match(/^v?(\d+(?:\.\d+)+)/i)?.[1]
        ?.split(".")
        .map(Number);
      if (!prefix) return null;
      prefix.pop();
      const parts =
        version
          .match(/^\d+(?:\.\d+)*/)?.[0]
          .split(".")
          .map(Number) ?? [];
      return order >= 0 && prefix.every((number, index) => number === (parts[index] ?? 0));
    }
    default:
      return null;
  }
}

function npmToken(token: string, version: string): boolean | null {
  const [, op = "", range = ""] = /^(\^|~>?|>=|>|<=|<|=)?(.*)$/.exec(token) ?? [];
  if (/^[xX*]$/.test(range)) return !["<", ">"].includes(op);
  const match = NPM_RELEASE.exec(range);
  if (!match) return null;
  const [, major = "", minor, patch, pre] = match;
  const partialMinor = minor === undefined || /^[xX*]$/.test(minor);
  const partialPatch = partialMinor || patch === undefined || /^[xX*]$/.test(patch);
  if (pre && (partialPatch || pre.split(".").some((id) => /^0\d+$/.test(id)))) return null;
  const numbers = [Number(major), partialMinor ? 0 : Number(minor), partialPatch ? 0 : Number(patch)];
  if (!numbers.every(Number.isSafeInteger)) return null;
  const low = numbers.join(".");
  // The target is stable, so at the same release numbers it is greater than any prerelease.
  const order = compareVersions(version, low) || (pre ? 1 : 0);
  const [a = 0, b = 0, c = 0] = numbers;
  const next = partialMinor ? `${a + 1}.0.0` : `${a}.${b + 1}.0`;
  switch (op) {
    case ">=":
      return order >= 0;
    case ">":
      return partialPatch ? compareVersions(version, next) >= 0 : order > 0;
    case "<=":
      return partialPatch ? compareVersions(version, next) < 0 : order <= 0;
    case "<":
      return order < 0;
    case "^": {
      const upper = a > 0 || partialMinor ? `${a + 1}.0.0` : b > 0 || partialPatch ? `0.${b + 1}.0` : `0.0.${c + 1}`;
      return order >= 0 && compareVersions(version, upper) < 0;
    }
    case "~":
    case "~>":
      return order >= 0 && compareVersions(version, next) < 0;
    default:
      return partialPatch ? order >= 0 && compareVersions(version, next) < 0 : order === 0;
  }
}

/** Whether a stable release satisfies the supported registry range, or null when it cannot be checked. */
export function admitsRelease(spec: string, ecosystem: DriftEcosystem, version: string): boolean | null {
  const text = spec.trim();
  if (ecosystem === "python") {
    const clauses = pepClauses(text);
    const matches = clauses?.map(({ op, version: bound }) => pythonClause(op, bound, version));
    return matches && !matches.includes(null) ? matches.every((match) => match) : null;
  }
  const alternatives = text.split("||").map((alternative) => {
    const range = alternative.trim();
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(range);
    const tokens = hyphen
      ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`]
      : range
          .replace(/([~^=<>]+)\s+/g, "$1")
          .split(/\s+/)
          .filter(Boolean);
    const matches = tokens.map((token) => npmToken(token, version));
    return matches.includes(null) ? null : matches.every((match) => match);
  });
  return alternatives.includes(null) ? null : alternatives.some((match) => match);
}

/** Suggest moving a pin or an implicit range when the resulting range can admit the target. */
export function driftSuggestion(current: string, spec: string, target: DriftTarget): string | null {
  const movable = target.ecosystem === "python" ? /^(?:==(?!=)|~=)[^,*]+$/ : /^(?:[=^~])?v?\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
  if (!movable.test(spec)) return null;
  const next = raiseSpec(spec, target.ecosystem, target.version);
  return next !== null && admitsRelease(next, target.ecosystem, target.version) === true
    ? raiseRequirement(current, target.ecosystem, target.version)
    : null;
}
