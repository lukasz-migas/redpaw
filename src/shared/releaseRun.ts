/**
 * Release runs (ADR 0021), the parts shared by the server and the page: versions and version
 * constraints, the requirement a bump suggests, the warnings of a plan, and which repos of a run
 * wait for the user.
 */

import type { ReleasePackage, ReleaseRepo, ReleaseRun, RunPhase, RunRepo } from "./types.ts";

type Ecosystem = ReleasePackage["ecosystem"];

/** The version a tag names: the tag without its prefix, so `v0.4.0` is `0.4.0`. */
export function tagVersion(tag: string): string {
  return tag.replace(/^[^\d]*/, "");
}

const PRE_RELEASE = /^\.(a|b|rc|dev)/;
const POST_RELEASE = /^\.post/;

/** The PEP 440 spelling of each pre- and post-release word. */
const SPELLING: Record<string, string> = {
  alpha: "a",
  beta: "b",
  c: "rc",
  pre: "rc",
  preview: "rc",
  rev: "post",
  r: "post",
};

/**
 * The part of a version after its numbers in one spelling, so `-rc.1`, `rc1` and `-RC-1` are all
 * `.rc1` and `-beta` is `.b0`, as PEP 440 normalises them (npm and PyPI spell them differently).
 */
function normaliseSuffix(rest: string): string {
  return rest
    .toLowerCase()
    .replace(
      /[-_.]?(alpha|beta|preview|pre|rc|c|a|b|post|rev|r|dev)[-_.]?(\d*)/g,
      (_, word: string, number: string) => {
        return `.${SPELLING[word] ?? word}${number ? Number(number) : 0}`;
      },
    );
}

/**
 * Compare two versions by their release numbers, so `0.4` and `0.4.0` are the same; with the same
 * numbers, a pre-release (`rc1`, `-beta`, `.dev0`) comes before the release and a post-release
 * after it. Negative when `a` is older, positive when newer, 0 when the same.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (version: string) => {
    const match = /^v?(\d+(?:\.\d+)*)(.*)$/i.exec(version.trim());
    if (!match) return { numbers: [] as number[], rank: 0, rest: version };
    const rest = normaliseSuffix((match[2] ?? "").replace(/\+.*$/, "")); // a local version does not order
    const rank = !rest ? 0 : PRE_RELEASE.test(rest) ? -1 : POST_RELEASE.test(rest) ? 1 : 0;
    return { numbers: (match[1] ?? "").split(".").map(Number), rank, rest };
  };
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.numbers.length, right.numbers.length);
  for (let index = 0; index < length; index++) {
    const difference = (left.numbers[index] ?? 0) - (right.numbers[index] ?? 0);
    if (difference !== 0) return difference;
  }
  if (left.rank !== right.rank) return left.rank - right.rank;
  return left.rest === right.rest ? 0 : left.rest < right.rest ? -1 : 1;
}

/** The newest of some versions, or null for none. */
function newest(versions: string[]): string | null {
  return versions.reduce<string | null>(
    (best, version) => (!best || compareVersions(version, best) > 0 ? version : best),
    null,
  );
}

const PEP_CLAUSE = /^\s*(===|~=|==|!=|<=|>=|<|>)\s*(\S+?)\s*$/;
const PEP_LOWER = new Set(["===", "~=", "==", ">=", ">"]);

/** A PEP 440 version spec as its clauses, such as `>=0.3,<1`; empty parentheses and spaces left out. */
export function pepClauses(spec: string): { op: string; version: string }[] | null {
  const text = spec.trim().replace(/^\((.*)\)$/, "$1");
  if (!text) return [];
  const clauses = text
    .split(",")
    .filter((clause) => clause.trim())
    .map((clause) => PEP_CLAUSE.exec(clause));
  if (clauses.some((clause) => !clause)) return null;
  return clauses.map((clause) => ({ op: clause?.[1] ?? "", version: clause?.[2] ?? "" }));
}

/** A version of an npm range token, with `x` and `*` parts read as 0: `0.4.x` is `0.4.0`. */
function npmVersion(text: string): string {
  return text.replace(/^v/i, "").replace(/\.(x|X|\*)/g, ".0");
}

const NPM_TOKEN = /^(\^|~|>=|>|<=|<|=)?\s*(v?\d[\w.*+-]*)$/;

/** An npm range that names no registry version: a workspace, a path, a URL or a git repo. */
const NPM_ELSEWHERE = /^(workspace:|file:|link:|portal:|npm:|git|github:|https?:)|\//;

/** The lowest version one alternative of an npm range (no `||`) lets in, or null when it sets none. */
function npmAlternativeLower(range: string): string | null {
  const hyphen = /^\s*(\S+)\s+-\s+\S+\s*$/.exec(range);
  if (hyphen) return npmVersion(hyphen[1] ?? "");
  const lows: string[] = [];
  for (const token of range.trim().split(/\s+/).filter(Boolean)) {
    const match = NPM_TOKEN.exec(token);
    if (!match) return null;
    if (match[1] === "<" || match[1] === "<=") continue;
    lows.push(npmVersion(match[2] ?? ""));
  }
  return newest(lows);
}

/**
 * The lowest version a dependency spec lets in, or null when it sets no lower bound (or cannot be
 * read). PEP 508: from `>=`, `>`, `==`, `===` and `~=`. npm: from `^`, `~`, `>=`, `>`, an exact
 * version or the start of a hyphen range; for `a || b`, the lower of the two.
 */
export function lowerBound(spec: string, ecosystem: Ecosystem): string | null {
  if (ecosystem === "python") {
    const clauses = pepClauses(spec);
    if (!clauses) return null;
    return newest(
      clauses.filter((clause) => PEP_LOWER.has(clause.op)).map((clause) => clause.version.replace(/\.\*$/, "")),
    );
  }
  const text = spec.trim();
  if (!text || NPM_ELSEWHERE.test(text)) return null;
  const alternatives = text.split("||").map(npmAlternativeLower);
  if (alternatives.some((low) => low === null)) return null;
  return alternatives.reduce<string | null>(
    (lowest, low) => (lowest === null || compareVersions(low as string, lowest) < 0 ? low : lowest),
    null,
  );
}

/** True when `spec` lets in only `version` or newer: its lower bound is at least `version`. */
export function asksAtLeast(spec: string, ecosystem: Ecosystem, version: string): boolean {
  const low = lowerBound(spec, ecosystem);
  return low !== null && compareVersions(low, version) >= 0;
}

/**
 * The spec with its lower bound raised to `version` and everything else kept, or null when no
 * suggestion can be made. PEP 508: `>=0.3,<1` becomes `>=0.4.0,<1`, a pin moves with it, and a
 * spec with no lower bound gets `>=0.4.0` in front. npm: `^0.3.0` becomes `^0.4.0`; a spec that
 * names no lower bound (`*`, `latest`) becomes `^0.4.0`, and one with `||` or a hyphen range is
 * replaced by `^0.4.0`; one that is not a registry version (a workspace, a path) has none.
 */
export function raiseSpec(spec: string, ecosystem: Ecosystem, version: string): string | null {
  if (ecosystem === "python") {
    const parenthesised = /^\s*\(.*\)\s*$/.test(spec);
    const clauses = pepClauses(spec);
    if (!clauses) return null;
    let raised = false;
    const next = clauses.map((clause) => {
      if (!PEP_LOWER.has(clause.op)) return `${clause.op}${clause.version}`;
      raised = true;
      if (clause.op === "~=") return compatibleRelease(clause.version, version);
      return `${clause.op === ">" ? ">=" : clause.op === "===" ? "==" : clause.op}${version}`;
    });
    const text = (raised ? next : [`>=${version}`, ...next]).join(",");
    return parenthesised ? `(${text})` : text;
  }
  const text = spec.trim();
  if (NPM_ELSEWHERE.test(text)) return null;
  if (!text || text === "*" || text === "latest" || text.includes("||") || /\s-\s/.test(text)) return `^${version}`;
  const tokens = text.split(/\s+/);
  if (tokens.some((token) => !NPM_TOKEN.test(token))) return `^${version}`;
  let raised = false;
  const next = tokens.map((token) => {
    const [, op = "", value = ""] = NPM_TOKEN.exec(token) ?? [];
    if (op === "<" || op === "<=") return `${op}${value}`;
    raised = true;
    return `${op === ">" ? ">=" : op === "=" ? "" : op}${version}`;
  });
  return raised ? next.join(" ") : `>=${version} ${next.join(" ")}`;
}

/**
 * A `~=` clause raised to `version` that keeps the original's width, so the upper bound moves with
 * the release instead of tightening: `~=0.3` raised to 0.4.0 is `~=0.4` (still below 1), not
 * `~=0.4.0` (below 0.5). When the release does not fit that width (0.4.2), the same range is
 * written out: `>=0.4.2,<1`.
 */
function compatibleRelease(original: string, version: string): string {
  const width = Math.max(2, original.split(".").length);
  const numbers = (/^\d+(?:\.\d+)*/.exec(version)?.[0] ?? version).split(".");
  const kept = Array.from({ length: width }, (_, index) => numbers[index] ?? "0");
  const prefix = kept.join(".");
  if (compareVersions(prefix, version) === 0) return `~=${prefix}`;
  const upper = [...kept.slice(0, width - 2), String(Number(kept[width - 2]) + 1)].join(".");
  return `>=${version},<${upper}`;
}

const PEP_REQUIREMENT = /^(\s*[A-Za-z0-9][A-Za-z0-9._-]*\s*(?:\[[^\]]*\])?\s*)([^;@]*)(.*)$/s;

/**
 * A requirement as written, with its version spec raised to `version` (see raiseSpec), or null
 * when no suggestion can be made. For Python a PEP 508 string, whose name, extras and markers are
 * kept: `koyo[x]>=1.2; python_version>'3.9'`. For npm the `"name": "spec"` line of package.json.
 */
export function raiseRequirement(requirement: string, ecosystem: Ecosystem, version: string): string | null {
  if (ecosystem === "npm") {
    const match = /^("[^"]+"\s*:\s*)"([^"]*)"(.*)$/.exec(requirement.trim());
    if (!match) return null;
    const spec = raiseSpec(match[2] ?? "", "npm", version);
    return spec === null ? null : `${match[1]}"${spec}"${match[3]}`;
  }
  const match = PEP_REQUIREMENT.exec(requirement);
  if (!match) return null;
  const [, name = "", spec = "", rest = ""] = match;
  const raised = raiseSpec(spec, "python", version);
  if (raised === null) return null;
  const trailing = /\s*$/.exec(spec)?.[0] ?? "";
  // "pkg ; marker" keeps a space before the marker even when it had no spec
  return `${name}${raised}${rest && !trailing && !spec ? " " : trailing}${rest}`;
}

/**
 * What a plan should warn about: a chosen repo that requires a repo left out of the run which has
 * commits since its tag, so the release may need that repo too. It is not added on its own.
 */
export function planWarnings(train: ReleaseRepo[], chosen: Set<string>): string[] {
  const byKey = new Map(train.map((release) => [release.key, release]));
  return train
    .filter((release) => chosen.has(release.key))
    .flatMap((release) =>
      release.needs
        .filter((link) => !link.optional && !chosen.has(link.key) && (byKey.get(link.key)?.commitCount ?? 0) > 0)
        .map((link) => `${release.name} needs ${link.name}, which has unreleased commits and is not in the run`),
    );
}

/** Why a repo of the train cannot be put in a run, or null when it can. */
export function runRefusal(release: ReleaseRepo): string | null {
  if (release.cycle.length > 0) return "In a dependency cycle, so its place in the order is only a guess";
  if (!release.slug) return "Not on GitHub, so its CI and workflows cannot be followed";
  return null;
}

/** Phases that end a repo's part in a run: released, or nothing to release. */
export function isDone(phase: RunPhase): boolean {
  return phase === "done" || phase === "nothing";
}

/**
 * True when a repo of an active run waits for the user: a requirement to raise, a release to make
 * by hand, or a step that failed or ended in an unknown way.
 */
export function needsYou(repo: RunRepo): boolean {
  if (repo.problem) return true;
  if (repo.phase === "bump") return repo.bumps.some((bump) => bump.state === "todo");
  return repo.phase === "workflow" && repo.mode === "manual";
}

/** Phases that wait for GitHub or a registry, and so can take longer than usual. */
const AUTOMATED: RunPhase[] = ["ready", "tag", "workflow", "registry"];

/** An automated wait is "taking longer than usual" after this long. */
export const SLOW_MS = 30 * 60_000;

/** True when a repo has waited for GitHub or a registry longer than usual (ADR 0021). */
export function isSlow(repo: RunRepo, now: number): boolean {
  if (repo.problem || !AUTOMATED.includes(repo.phase)) return false;
  if (repo.phase === "workflow" && repo.mode === "manual") return false;
  return now - Date.parse(repo.since) > SLOW_MS;
}

/** The repos of an active run that wait for the user; none when no run is active. */
export function waitingForYou(run: ReleaseRun | null | undefined): RunRepo[] {
  return run?.state === "running" ? run.repos.filter(needsYou) : [];
}
