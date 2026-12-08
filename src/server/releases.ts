/**
 * The release train: which repos on the board depend on which (from the pyproject.toml and
 * package.json on each default branch), what each has had since its latest tag, and the order to
 * release them in. Read only; redpaw never creates tags or releases.
 */

import { buildRows, type RepoRow } from "../shared/board.ts";
import { nextTag } from "../shared/releases.ts";
import type {
  CheckState,
  ReleaseLink,
  ReleasePackage,
  ReleaseRepo,
  ReleaseState,
  RemoteRepo,
  Snapshot,
} from "../shared/types.ts";
import { git } from "./git.ts";

/** Commits since a tag listed per repo, at most. */
export const MAX_RELEASE_COMMITS = 100;
const MAX_MANIFEST_BYTES = 256 * 1024;

type Ecosystem = ReleasePackage["ecosystem"];

/** A dependency a manifest asks for, by its normalised package name. */
export interface Requirement {
  ecosystem: Ecosystem;
  name: string;
  spec: string;
}

/** What one repo publishes and what it asks for. */
export interface Manifest {
  key: string;
  packages: ReleasePackage[];
  requires: Requirement[];
}

/** A package name as its index compares it: PEP 503 for Python, lower case for npm. */
export function normaliseName(name: string, ecosystem: Ecosystem): string {
  const lower = name.trim().toLowerCase();
  return ecosystem === "python" ? lower.replace(/[-_.]+/g, "-") : lower;
}

/** A line without its TOML comment; a "#" inside a string stays. */
function stripComment(line: string): string {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote) {
      if (char === "\\" && quote === '"') index++;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "#") return line.slice(0, index);
  }
  return line;
}

/** True once every "[" of a TOML array, outside strings, has its "]". */
function arrayClosed(value: string): boolean {
  let depth = 0;
  let quote: string | null = null;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (quote) {
      if (char === "\\" && quote === '"') index++;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "[") depth++;
    else if (char === "]") depth--;
  }
  return depth <= 0;
}

/** The strings of a TOML value: one for a string, each item for an array of strings. */
function tomlStrings(value: string): string[] {
  return [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((match) =>
    match[1] !== undefined ? match[1].replace(/\\(.)/g, "$1") : (match[2] ?? ""),
  );
}

/**
 * The name, version and dependencies (required and every optional extra) of a pyproject.toml.
 * Reads only what the release train needs, so not a full TOML parser: keys of `[project]` and
 * `[project.optional-dependencies]`, with string and array-of-string values.
 */
export function parsePyproject(text: string): { name: string | null; version: string | null; dependencies: string[] } {
  const result = { name: null as string | null, version: null as string | null, dependencies: [] as string[] };
  const lines = text.split(/\r?\n/);
  let table = "";
  for (let index = 0; index < lines.length; index++) {
    const line = stripComment(lines[index] ?? "").trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      table = line.startsWith("[[") ? "" : line.slice(1, line.indexOf("]")).replace(/\s+/g, "");
      continue;
    }
    const pair = /^(["']?)([\w.-]+)\1\s*=\s*(.*)$/.exec(line);
    if (!pair) continue;
    const key = pair[2] ?? "";
    let value = pair[3] ?? "";
    if (value.startsWith("[")) {
      while (!arrayClosed(value) && index + 1 < lines.length) value += `\n${stripComment(lines[++index] ?? "")}`;
    }
    if (table === "project") {
      if (key === "name") result.name = tomlStrings(value)[0] ?? null;
      else if (key === "version") result.version = tomlStrings(value)[0] ?? null;
      else if (key === "dependencies") result.dependencies.push(...tomlStrings(value));
    } else if (table === "project.optional-dependencies") {
      result.dependencies.push(...tomlStrings(value));
    }
  }
  return result;
}

/** The package name and version constraint of a PEP 508 requirement such as "pkg[extra]>=1.0; python_version>'3.9'". */
export function parseRequirement(requirement: string): { name: string; spec: string } | null {
  const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*([^;@]*)/.exec(requirement);
  if (!match?.[1]) return null;
  const spec = (match[2] ?? "")
    .trim()
    .replace(/^\((.*)\)$/, "$1")
    .trim();
  return { name: match[1], spec };
}

/** What a pyproject.toml and a package.json (either may be missing) publish and ask for. */
export function readManifest(key: string, pyproject: string | null, packageJson: string | null): Manifest {
  const manifest: Manifest = { key, packages: [], requires: [] };
  if (pyproject) {
    const project = parsePyproject(pyproject);
    if (project.name) manifest.packages.push({ ecosystem: "python", name: project.name, version: project.version });
    for (const dependency of project.dependencies) {
      const parsed = parseRequirement(dependency);
      if (parsed)
        manifest.requires.push({ ecosystem: "python", name: normaliseName(parsed.name, "python"), spec: parsed.spec });
    }
  }
  if (packageJson) {
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(packageJson);
    } catch {
      // not a manifest the train can read
    }
    if (json && typeof json.name === "string") {
      manifest.packages.push({
        ecosystem: "npm",
        name: json.name,
        version: typeof json.version === "string" ? json.version : null,
      });
    }
    // development dependencies do not hold back a release
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      const dependencies = json?.[field];
      if (!dependencies || typeof dependencies !== "object") continue;
      for (const [name, spec] of Object.entries(dependencies)) {
        manifest.requires.push({ ecosystem: "npm", name: normaliseName(name, "npm"), spec: String(spec) });
      }
    }
  }
  return manifest;
}

/** For each repo, the other repos whose packages it asks for: one link per upstream repo. */
export function linkRepos(manifests: Manifest[]): Map<string, ReleaseLink[]> {
  const owners = new Map<string, { key: string; name: string }>();
  for (const manifest of manifests) {
    for (const pkg of manifest.packages) {
      owners.set(`${pkg.ecosystem}:${normaliseName(pkg.name, pkg.ecosystem)}`, { key: manifest.key, name: pkg.name });
    }
  }
  const needs = new Map<string, ReleaseLink[]>();
  for (const manifest of manifests) {
    const links: ReleaseLink[] = [];
    for (const requirement of manifest.requires) {
      const owner = owners.get(`${requirement.ecosystem}:${requirement.name}`);
      if (!owner || owner.key === manifest.key || links.some((link) => link.key === owner.key)) continue;
      links.push({ key: owner.key, name: owner.name, spec: requirement.spec });
    }
    needs.set(manifest.key, links);
  }
  return needs;
}

/**
 * Upstream first: each repo after every repo it needs, otherwise by name. Repos in a dependency
 * cycle come last, by name, and are named in `cycle`.
 */
export function releaseOrder(
  names: Map<string, string>,
  needs: Map<string, ReleaseLink[]>,
): { order: string[]; cycle: Set<string> } {
  const waiting = new Map(
    [...names.keys()].map((key) => [key, new Set((needs.get(key) ?? []).map((link) => link.key))]),
  );
  const byName = (a: string, b: string) => (names.get(a) ?? a).localeCompare(names.get(b) ?? b);
  const order: string[] = [];
  for (;;) {
    const ready = [...waiting].filter(([, upstream]) => upstream.size === 0).map(([key]) => key);
    if (ready.length === 0) break;
    ready.sort(byName);
    for (const key of ready) {
      order.push(key);
      waiting.delete(key);
    }
    for (const upstream of waiting.values()) for (const key of ready) upstream.delete(key);
  }
  const cycle = [...waiting.keys()].sort(byName);
  return { order: [...order, ...cycle], cycle: new Set(cycle) };
}

/**
 * Nothing since the tag is released. Otherwise failing CI comes first, then an upstream repo that
 * still has something to release, then CI that has not finished; the rest is ready. A commit count
 * that could not be read (null) or CI that could not be read ("UNKNOWN") is never taken as
 * released or passing: the repo is unknown, and so blocks the repos that need it.
 */
export function releaseState(
  commitCount: number | null,
  checks: CheckState | "UNKNOWN",
  upstream: ReleaseState[],
): ReleaseState {
  if (commitCount === null) return "unknown";
  if (commitCount === 0) return "released";
  if (checks === "FAILURE" || checks === "ERROR") return "failing";
  if (upstream.some((state) => state !== "released")) return "blocked";
  if (checks === "PENDING" || checks === "EXPECTED") return "pending";
  if (checks === "UNKNOWN") return "unknown";
  return "ready";
}

/** A commit count printed by git, or an error when the output is not one. */
export function parseCount(output: string): number {
  const text = output.trim();
  if (!/^\d+$/.test(text)) throw new Error(`git did not print a commit count: ${text.slice(0, 80)}`);
  return Number(text);
}

/** A file of a commit, or null when it is missing or too large. */
async function fileAt(cwd: string, ref: string, file: string): Promise<string | null> {
  const size = await git(cwd, ["cat-file", "-s", `${ref}:${file}`]).catch(() => null);
  if (size === null || Number(size) > MAX_MANIFEST_BYTES) return null;
  return git(cwd, ["cat-file", "blob", `${ref}:${file}`]).catch(() => null);
}

/** The local copy of the default branch on origin, else HEAD; and the branch's name. */
async function defaultRef(cwd: string, known: string | null): Promise<{ ref: string; branch: string | null }> {
  const branch =
    known ??
    (await git(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
      .then((out) => out.trim().replace(/^origin\//, ""))
      .catch(() => null));
  if (branch) {
    const ok = await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]).catch(() => null);
    if (ok) return { ref: `refs/remotes/origin/${branch}`, branch };
  }
  return { ref: "HEAD", branch };
}

/** The tag, and the commits since it, of a clone's default branch. */
export async function sinceTag(cwd: string, ref: string) {
  const tag = (await git(cwd, ["describe", "--tags", "--abbrev=0", ref]).catch(() => "")).trim() || null;
  const range = tag ? `refs/tags/${tag}..${ref}` : ref;
  const [tagDate, log, count] = await Promise.all([
    tag ? git(cwd, ["log", "-1", "--format=%cI", `refs/tags/${tag}`]).then((out) => out.trim()) : null,
    git(cwd, ["log", "--no-merges", `--max-count=${MAX_RELEASE_COMMITS}`, "--format=%H%x1f%s", range]),
    git(cwd, ["rev-list", "--count", "--no-merges", range]),
  ]);
  const commits = log
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha = "", subject = ""] = line.split("\x1f");
      return { sha, subject };
    });
  return { tag, tagDate, commits, commitCount: parseCount(count) };
}

interface Read {
  row: RepoRow;
  manifest: Manifest;
  branch: string | null;
  since: Awaited<ReturnType<typeof sinceTag>> | null;
  error?: string;
}

async function readRow(row: RepoRow): Promise<Read | null> {
  const cwd = row.local?.path;
  if (!cwd) return null;
  const { ref, branch } = await defaultRef(cwd, row.remote?.defaultBranch ?? null);
  const [pyproject, packageJson] = await Promise.all([
    fileAt(cwd, ref, "pyproject.toml"),
    fileAt(cwd, ref, "package.json"),
  ]);
  const manifest = readManifest(row.key, pyproject, packageJson);
  if (manifest.packages.length === 0) return null;
  try {
    return { row, manifest, branch, since: await sinceTag(cwd, ref) };
  } catch (error) {
    return { row, manifest, branch, since: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Why the default branch CI of a clone cannot be trusted, or null when it can. A clone on GitHub
 * with no GitHub data (not read yet, or never readable), with a read that failed, or with data
 * kept from an earlier read has CI that is not known. A clone not on GitHub has no CI to wait for.
 */
export function ciProblem(slug: string | null, remote: RemoteRepo | null | undefined): string | null {
  if (!remote) return slug ? "GitHub has not been read for this repository" : null;
  return remote.error ?? remote.stale ?? null;
}

/** The release train of every clone on the board that publishes a package, upstream first. */
export async function releaseTrain(snapshot: Snapshot, hidden: string[]): Promise<ReleaseRepo[]> {
  const rows = buildRows(snapshot).filter((row) => row.local && !hidden.includes(row.key));
  const reads = (await Promise.all(rows.map(readRow))).filter((read): read is Read => read !== null);
  const byKey = new Map(reads.map((read) => [read.row.key, read]));
  const needs = linkRepos(reads.map((read) => read.manifest));
  const { order, cycle } = releaseOrder(new Map(reads.map((read) => [read.row.key, read.row.name])), needs);
  const states = new Map<string, ReleaseState>();
  return order.map((key): ReleaseRepo => {
    const read = byKey.get(key) as Read;
    const own = needs.get(key) ?? [];
    const checks = read.row.remote?.defaultBranchChecks ?? null;
    const commitCount = read.since?.commitCount ?? 0;
    const upstream = own
      .map((link) => states.get(link.key))
      .filter((state): state is ReleaseState => state !== undefined);
    // CI that GitHub could not be read for, or was read for only earlier, is not known, not passing
    const ciUnknown = ciProblem(read.row.local?.slug ?? null, read.row.remote);
    const state = releaseState(read.since?.commitCount ?? null, ciUnknown ? "UNKNOWN" : checks, upstream);
    const error = read.error ?? (state === "unknown" && ciUnknown ? `CI is not known: ${ciUnknown}` : undefined);
    states.set(key, state);
    const neededBy = reads.flatMap((other) =>
      (needs.get(other.row.key) ?? [])
        .filter((link) => link.key === key)
        .map((link) => ({ key: other.row.key, name: other.row.name, spec: link.spec })),
    );
    const tag = read.since?.tag ?? null;
    const commits = read.since?.commits ?? [];
    const version = read.manifest.packages.find((pkg) => pkg.version)?.version ?? null;
    return {
      key,
      slug: read.row.remote?.slug ?? read.row.local?.slug ?? null,
      name: read.row.name,
      packages: read.manifest.packages,
      needs: own,
      neededBy,
      defaultBranch: read.branch,
      tag,
      tagDate: read.since?.tagDate ?? null,
      commits,
      commitCount,
      checks,
      openPulls: (read.row.remote?.pulls ?? []).filter((pull) => pull.baseRef === read.branch).length,
      state,
      cycle: cycle.has(key),
      nextTag: nextTag(
        tag,
        commits.map((commit) => commit.subject),
        version,
      ),
      ...(error ? { error } : {}),
    };
  });
}
