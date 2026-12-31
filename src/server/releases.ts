/**
 * The release train: which repos on the board depend on which (from the pyproject.toml and
 * package.json on each default branch), what each has had since its latest tag, and the order to
 * release them in, and how each releases (from its workflows). Read only; the one write, pushing a
 * tag (ADR 0020), is in gitActions.ts.
 */

import { stat } from "node:fs/promises";
import path from "node:path";
import { buildRows, mainReadError, type RepoRow } from "../shared/board.ts";
import { draftTagRefusal, matchesTagFilter, nextTag } from "../shared/releases.ts";
import type {
  CheckState,
  ReleaseLink,
  ReleaseMode,
  ReleasePackage,
  ReleaseRepo,
  ReleaseState,
  RemoteRepo,
  Snapshot,
} from "../shared/types.ts";
import { isRecord, isSlug } from "./config.ts";
import { git } from "./git.ts";
import { releaseDraftStatus } from "./releaseDrafts.ts";

/** Commits since a tag listed per repo, at most. */
export const MAX_RELEASE_COMMITS = 100;
/** Maximum size of a manifest read from Git or a worktree. */
export const MAX_MANIFEST_BYTES = 256 * 1024;

type Ecosystem = ReleasePackage["ecosystem"];

/** A dependency a manifest asks for, by its normalised package name. */
export interface Requirement {
  ecosystem: Ecosystem;
  name: string;
  spec: string;
  /** Asked for only by an optional extra or as an npm optional dependency. */
  optional: boolean;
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
function tomlStrings(value: string, onString?: (text: string, offset: number) => void): string[] {
  return [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((match) => {
    const text = match[1] !== undefined ? match[1].replace(/\\(.)/g, "$1") : (match[2] ?? "");
    onString?.(text, match.index);
    return text;
  });
}

/**
 * The name, version, Python requirement, required dependencies and the dependencies of every
 * optional extra of a pyproject.toml. Reads only what the release train and the health checks
 * need, so not a full TOML parser: keys of `[project]` and `[project.optional-dependencies]`,
 * with string and array-of-string values.
 */
export function parsePyproject(
  text: string,
  onDependency?: (requirement: string, optional: boolean, line: number) => void,
): {
  name: string | null;
  version: string | null;
  requiresPython: string | null;
  requiresPythonLine: number | null;
  dependencies: string[];
  optional: string[];
} {
  const result = {
    name: null as string | null,
    version: null as string | null,
    requiresPython: null as string | null,
    requiresPythonLine: null as number | null,
    dependencies: [] as string[],
    optional: [] as string[],
  };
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
    const firstLine = index + 1;
    let value = pair[3] ?? "";
    if (value.startsWith("[")) {
      while (!arrayClosed(value) && index + 1 < lines.length) value += `\n${stripComment(lines[++index] ?? "")}`;
    }
    if (table === "project") {
      if (key === "name") result.name = tomlStrings(value)[0] ?? null;
      else if (key === "version") result.version = tomlStrings(value)[0] ?? null;
      else if (key === "requires-python") {
        result.requiresPython = tomlStrings(value)[0] ?? null;
        result.requiresPythonLine = firstLine;
      } else if (key === "dependencies")
        result.dependencies.push(
          ...tomlStrings(value, (requirement, offset) =>
            onDependency?.(requirement, false, firstLine + value.slice(0, offset).split("\n").length - 1),
          ),
        );
    } else if (table === "project.optional-dependencies") {
      result.optional.push(
        ...tomlStrings(value, (requirement, offset) =>
          onDependency?.(requirement, true, firstLine + value.slice(0, offset).split("\n").length - 1),
        ),
      );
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

/** The first required declaration of a package, for the guided release run. */
export function findRequirement(text: string, ecosystem: Ecosystem, name: string): ManifestDeclaration | null {
  const wanted = normaliseName(name, ecosystem);
  return (
    manifestFile(text, ecosystem)?.declarations.find(
      (entry) => !entry.optional && entry.name === wanted && (ecosystem === "python" || entry.registry),
    ) ?? null
  );
}

const NPM_DEPENDENCY_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"] as const;

export interface ManifestDeclaration extends Requirement {
  id: string;
  current: string;
  line: number | null;
  registry: boolean;
}

export interface ManifestFile {
  name: string | null;
  version: string | null;
  declarations: ManifestDeclaration[];
}

/** Property locations one level inside a package.json field. The JSON is already parsed. */
export function npmPropertyLines(text: string): Map<string, number> {
  const lines = new Map<string, number>();
  let field = "";
  let depth = 0;
  let line = 1;
  let offset = 0;
  for (const token of text.matchAll(/("(?:[^"\\]|\\.)*")(?:\s*(:))?|[{}[\]]/g)) {
    const [value, key, colon] = token;
    line += text.slice(offset, token.index).split("\n").length - 1;
    offset = token.index;
    if (value === "{" || value === "[") depth++;
    else if (value === "}" || value === "]") depth--;
    else if (key && colon && depth === 1) field = JSON.parse(key);
    else if (key && colon && depth === 2) lines.set(`${field}:${JSON.parse(key)}`, line);
  }
  return lines;
}

/** Read one manifest's package and dependency declarations with their source locations. */
export function manifestFile(text: string, ecosystem: Ecosystem): ManifestFile | null {
  const declarations: ManifestDeclaration[] = [];
  if (ecosystem === "python") {
    const occurrences = new Map<string, number>();
    const project = parsePyproject(text, (current, optional, line) => {
      const parsed = parseRequirement(current);
      if (!parsed) return;
      const name = normaliseName(parsed.name, ecosystem);
      const [requirement, ...marker] = current.split(";");
      const extras = /\[[^\]]*\]/.exec(requirement ?? "")?.[0] ?? "";
      const key = `${optional}:${name}${extras}:${marker.join(";").trim()}`;
      const occurrence = occurrences.get(key) ?? 0;
      occurrences.set(key, occurrence + 1);
      declarations.push({
        ecosystem,
        name,
        optional,
        current,
        line,
        spec: parsed.spec,
        id: `${key}:${occurrence}`,
        registry: !requirement?.includes("@"),
      });
    });
    if (!/^\s*\[project\]\s*(?:#.*)?$/m.test(text)) return null;
    return { name: project.name, version: project.version, declarations };
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(json)) return null;
  const lines = npmPropertyLines(text);
  const peerMeta = isRecord(json.peerDependenciesMeta) ? json.peerDependenciesMeta : {};
  const optionalDeps = isRecord(json.optionalDependencies) ? json.optionalDependencies : {};
  for (const field of NPM_DEPENDENCY_FIELDS) {
    const entries = json[field];
    if (!isRecord(entries)) continue;
    for (const [name, value] of Object.entries(entries)) {
      if (field === "dependencies" && Object.hasOwn(optionalDeps, name)) continue;
      const meta = peerMeta[name];
      const id = `${field}:${name}`;
      declarations.push({
        ecosystem,
        name: normaliseName(name, ecosystem),
        spec: String(value),
        optional:
          field === "optionalDependencies" ||
          (field === "peerDependencies" && isRecord(meta) && meta.optional === true),
        id,
        current: `${JSON.stringify(name)}: ${JSON.stringify(value)}`,
        line: lines.get(id) ?? null,
        registry: typeof value === "string",
      });
    }
  }
  return {
    name: typeof json.name === "string" ? json.name : null,
    version: typeof json.version === "string" ? json.version : null,
    declarations,
  };
}

/** What a pyproject.toml and a package.json (either may be missing) publish and ask for. */
export function readManifest(key: string, pyproject: string | null, packageJson: string | null): Manifest {
  const manifest: Manifest = { key, packages: [], requires: [] };
  for (const [ecosystem, text] of [
    ["python", pyproject],
    ["npm", packageJson],
  ] as const) {
    const file = text ? manifestFile(text, ecosystem) : null;
    if (!file) continue;
    if (file.name) manifest.packages.push({ ecosystem, name: file.name, version: file.version });
    manifest.requires.push(
      ...file.declarations.map(({ name, spec, optional }) => ({ ecosystem, name, spec, optional })),
    );
  }
  return manifest;
}

/**
 * For each repo, the other repos whose packages it asks for: one link per upstream repo, required
 * when any of its packages is required.
 */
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
    // required first, so a package asked for both ways links as required
    const requires = [...manifest.requires].sort((a, b) => Number(a.optional) - Number(b.optional));
    for (const requirement of requires) {
      const owner = owners.get(`${requirement.ecosystem}:${requirement.name}`);
      if (!owner || owner.key === manifest.key || links.some((link) => link.key === owner.key)) continue;
      links.push({ key: owner.key, name: owner.name, spec: requirement.spec, optional: requirement.optional });
    }
    needs.set(manifest.key, links);
  }
  return needs;
}

/** A path of keys from `start` along `edges` back to `start`, or null when there is none. */
function loopThrough(start: string, edges: Map<string, Set<string>>): string[] | null {
  const seen = new Set<string>();
  const walk = (key: string, path: string[]): string[] | null => {
    for (const next of edges.get(key) ?? []) {
      if (next === start) return [...path, start];
      if (seen.has(next)) continue;
      seen.add(next);
      const found = walk(next, [...path, next]);
      if (found) return found;
    }
    return null;
  };
  return walk(start, [start]);
}

/** The strongly connected components of a graph (Tarjan), each a list of its keys. */
function components(edges: Map<string, Set<string>>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const found: string[][] = [];
  const visit = (key: string) => {
    index.set(key, index.size);
    low.set(key, index.get(key) ?? 0);
    stack.push(key);
    onStack.add(key);
    for (const next of edges.get(key) ?? []) {
      if (!index.has(next)) {
        visit(next);
        low.set(key, Math.min(low.get(key) ?? 0, low.get(next) ?? 0));
      } else if (onStack.has(next)) {
        low.set(key, Math.min(low.get(key) ?? 0, index.get(next) ?? 0));
      }
    }
    if (low.get(key) === index.get(key)) {
      const component: string[] = [];
      let member: string | undefined;
      do {
        member = stack.pop();
        if (member === undefined) break;
        onStack.delete(member);
        component.push(member);
      } while (member !== key);
      found.push(component);
    }
  };
  for (const key of edges.keys()) if (!index.has(key)) visit(key);
  return found;
}

/**
 * Upstream first: each repo after every repo it requires, otherwise by name; optional links and
 * links to repos not in `names` do not count. When only dependency cycles are left, the cycles
 * that need nothing outside themselves go next, by name, each repo with its loop (keys, starting
 * and ending with it) in `cycles`; the order then carries on as before.
 */
export function releaseOrder(
  names: Map<string, string>,
  needs: Map<string, ReleaseLink[]>,
): { order: string[]; cycles: Map<string, string[]> } {
  const required = (key: string) =>
    (needs.get(key) ?? []).filter((link) => !link.optional && names.has(link.key)).map((link) => link.key);
  const waiting = new Map([...names.keys()].map((key) => [key, new Set(required(key))]));
  const byName = (a: string, b: string) => (names.get(a) ?? a).localeCompare(names.get(b) ?? b);
  const order: string[] = [];
  const cycles = new Map<string, string[]>();
  while (waiting.size > 0) {
    let ready = [...waiting].filter(([, upstream]) => upstream.size === 0).map(([key]) => key);
    if (ready.length === 0) {
      // a cycle whose members need only each other: none of them can wait for anything else
      for (const component of components(waiting)) {
        const members = new Set(component);
        if (!component.every((key) => [...(waiting.get(key) ?? [])].every((upstream) => members.has(upstream))))
          continue;
        const inside = new Map(component.map((key) => [key, waiting.get(key) ?? new Set<string>()]));
        for (const key of component) cycles.set(key, loopThrough(key, inside) ?? [key, key]);
        ready.push(...component);
      }
      // cannot happen (a finite graph always has such a cycle), but never loop forever
      if (ready.length === 0) ready = [...waiting.keys()];
    }
    ready.sort(byName);
    for (const key of ready) {
      order.push(key);
      waiting.delete(key);
    }
    for (const upstream of waiting.values()) for (const key of ready) upstream.delete(key);
  }
  return { order, cycles };
}

/** A YAML line without its comment: a "#" at the start or after a space, outside quotes. */
export function stripYamlComment(line: string): string {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "#" && (index === 0 || /\s/.test(line[index - 1] ?? ""))) return line.slice(0, index);
  }
  return line;
}

/** The items of a YAML scalar or flow list, such as `v*` or `["v*", 'release-*']`, unquoted. */
function yamlItems(value: string): string[] {
  const text = value.trim();
  const items = text.startsWith("[") ? text.replace(/^\[|\]$/g, "").split(",") : [text];
  return items.map((item) => item.trim().replace(/^(["'])(.*)\1$/, "$2")).filter(Boolean);
}

/** Steps that make a GitHub release, and steps that publish a package. */
const RELEASE_STEP = /action-gh-release|\bgh\s+release\s+create\b/;
const PUBLISH_STEP = /pypi-publish|\btwine\s+upload\b|\buv\s+publish\b|\bnpm\s+publish\b/;

/** Reusable workflows of the same repo that a workflow calls, by file name. */
const LOCAL_CALL = /\buses:\s*["']?\.\/\.github\/workflows\/([^"'\s@]+)/g;

/** A workflow as parseWorkflow reads it. */
export interface Workflow {
  /** The tag filter it runs on (GitHub patterns, "!" for one ignored; `**` for any tag), or null. */
  tags: string[] | null;
  /** It has a step that makes a GitHub release. */
  release: boolean;
  /** It has a step that publishes a package. */
  publish: boolean;
  /** The file names of the reusable workflows of the same repo it calls. */
  calls: string[];
}

/**
 * Whether a GitHub Actions workflow runs on a pushed tag, which steps it has, and which reusable
 * workflows of the repo it calls. Comments are ignored. Not a full YAML parser: reads the `on:`
 * trigger in block style, `on: push` and `on: [push, ...]`; flow lists may span lines.
 */
export function parseWorkflow(text: string): Workflow {
  const lines = text.split(/\r?\n/).map(stripYamlComment);
  const body = lines.join("\n");
  const found = { push: false, branches: false, tags: [] as string[], ignored: [] as string[] };
  const stack: { indent: number; key: string }[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    let content = line.trim();
    // a list may sit at the same indent as its key
    const item = content.startsWith("- ");
    const parent = (top: { indent: number }) => top.indent < indent || (item && top.indent === indent);
    while (stack.length > 0 && !parent(stack.at(-1) ?? { indent: 0 })) stack.pop();
    const where = stack.map((entry) => entry.key).join(".");
    // in the trigger, a flow list that does not close on its line goes on to the line that closes it
    const inTrigger = where === "on" || where.startsWith("on.") || /^(["']?)on\1\s*:/.test(content);
    if (inTrigger && /(^-\s+|:\s+)\[[^\]]*$/.test(content)) {
      while (!content.includes("]") && index + 1 < lines.length) content += ` ${(lines[++index] ?? "").trim()}`;
    }
    if (item) {
      const values = yamlItems(content.slice(2));
      if (where === "on" && values.includes("push")) found.push = true;
      else if (where === "on.push.tags") found.tags.push(...values);
      else if (where === "on.push.tags-ignore") found.ignored.push(...values);
      continue;
    }
    const pair = /^(["']?)([\w.-]+)\1\s*:(?:\s+(.*))?$/.exec(content);
    if (!pair) continue;
    const key = pair[2] ?? "";
    const value = pair[3]?.trim() ?? "";
    const path = where ? `${where}.${key}` : key;
    if (path === "on" && value) found.push = yamlItems(value).includes("push");
    else if (path === "on.push") found.push = true;
    else if (path === "on.push.branches" || path === "on.push.branches-ignore") found.branches = true;
    else if (path === "on.push.tags" && value) found.tags.push(...yamlItems(value));
    else if (path === "on.push.tags-ignore" && value) found.ignored.push(...yamlItems(value));
    if (!value) stack.push({ indent, key });
  }
  let tags: string[] | null = null;
  if (found.tags.length > 0) tags = found.tags;
  else if (found.ignored.length > 0) tags = ["**", ...found.ignored.map((pattern) => `!${pattern}`)];
  // a push trigger with only a branch filter runs on no tag; with no filter, on every tag
  else if (found.push && !found.branches) tags = ["**"];
  const calls = [...body.matchAll(LOCAL_CALL)].map((match) => match[1] ?? "");
  return { tags, release: RELEASE_STEP.test(body), publish: PUBLISH_STEP.test(body), calls };
}

/**
 * How a repo with these workflows (file name and text) releases (ADR 0020), and the tag filters of
 * the workflows that say so: `ci-release` when a workflow that runs on a pushed tag makes a GitHub
 * release, itself or through a reusable workflow it calls; `ci-publish` when one only publishes a
 * package; otherwise `manual`.
 */
export function releaseMode(workflows: { name: string; text: string }[]): {
  mode: ReleaseMode;
  tagFilters: string[][];
} {
  const parsed = new Map(workflows.map((workflow) => [workflow.name, parseWorkflow(workflow.text)]));
  const has = (name: string, step: "release" | "publish", seen: Set<string>): boolean => {
    const workflow = parsed.get(name);
    if (!workflow || seen.has(name)) return false;
    seen.add(name);
    return workflow[step] || workflow.calls.some((called) => has(called, step, seen));
  };
  const onTag = [...parsed].filter(([, workflow]) => workflow.tags !== null);
  const filters = (chosen: typeof onTag) => chosen.map(([, workflow]) => workflow.tags ?? []);
  const releasing = onTag.filter(([name]) => has(name, "release", new Set()));
  if (releasing.length > 0) return { mode: "ci-release", tagFilters: filters(releasing) };
  const publishing = onTag.filter(([name]) => has(name, "publish", new Set()));
  if (publishing.length > 0) return { mode: "ci-publish", tagFilters: filters(publishing) };
  return { mode: "manual", tagFilters: [] };
}

/**
 * Why `tag` cannot be pushed from the clone at `cwd` (ADR 0020), or null when it can: a name git
 * does not take for a tag (400), a tag in the clone or on origin, or a GitHub draft at a different
 * target (409). Throws if a remote check fails.
 */
export async function newTagProblem(
  cwd: string,
  tag: string,
  release: Pick<ReleaseRepo, "slug" | "sha">,
): Promise<{ status: 400 | 409; error: string } | null> {
  const ref = `refs/tags/${tag}`;
  const valid = await git(cwd, ["check-ref-format", ref]).then(
    () => true,
    () => false,
  );
  if (!valid) return { status: 400, error: `${tag} is not a name git takes for a tag` };
  if ((await git(cwd, ["rev-parse", "--verify", "--quiet", ref], { okCodes: [1] })).trim()) {
    return { status: 409, error: `${tag} already exists in the clone` };
  }
  const remote = await git(cwd, ["ls-remote", "--tags", "origin", ref], {
    timeout: 60_000,
  });
  if (remote.trim()) return { status: 409, error: `${tag} already exists on origin` };
  if (!isSlug(release.slug)) return null;
  const draft = await releaseDraftStatus(release.slug, tag);
  const error = draftTagRefusal(draft.release, release.sha);
  return error ? { status: 409, error } : null;
}

/**
 * How the commit assessed stands against GitHub's default branch: the same commit, a different one
 * (`stale`), or not known because GitHub has not reported the branch.
 */
export type CommitMatch = "same" | "stale" | "unreported";

/**
 * Unknown when the commit count could not be read (null) or while the commit assessed is not
 * GitHub's (`stale`), since its commits and checks may be out of date. Otherwise nothing since the
 * tag is released; failing CI comes first, then a required upstream repo with commits since its tag
 * or with history that could not be read (`upstreamWaiting`), then CI that has not finished; then
 * unknown when GitHub has not reported the commit at all. The rest is ready, including a commit
 * GitHub reports with no checks (a repo without CI). `checks` must be those of the commit assessed.
 */
export function releaseState(
  commitCount: number | null,
  checks: CheckState,
  upstreamWaiting: boolean,
  match: CommitMatch = "same",
): ReleaseState {
  if (commitCount === null || match === "stale") return "unknown";
  if (commitCount === 0) return "released";
  if (checks === "FAILURE" || checks === "ERROR") return "failing";
  if (upstreamWaiting) return "blocked";
  if (checks === "PENDING" || checks === "EXPECTED") return "pending";
  if (match === "unreported") return "unknown";
  return "ready";
}

/** A commit count printed by git, or an error when the output is not one. */
export function parseCount(output: string): number {
  const text = output.trim();
  if (!/^\d+$/.test(text)) throw new Error(`git did not print a commit count: ${text.slice(0, 80)}`);
  return Number(text);
}

/**
 * Where the commit assessed is against GitHub's when they differ: an older commit (the clone needs
 * a fetch), a newer one (GitHub was polled before the fetch), neither, or HEAD because the clone
 * has no copy of origin's default branch.
 */
export type Drift = "behind" | "ahead" | "apart" | "head";

/**
 * The checks GitHub reports for the commit the clone is at, how that commit matches GitHub's, and
 * a note when the checks are not known or there are none. `remote` is what the last GitHub poll
 * saw of the default branch; `drift` says how the commits differ when they do.
 */
export function matchChecks(
  sha: string | null,
  remote: { sha: string | null; checks: CheckState } | null,
  drift: Drift = "behind",
): { checks: CheckState; match: CommitMatch; note?: string } {
  if (!remote?.sha) {
    return { checks: null, match: "unreported", note: "GitHub has not reported this repo's default branch" };
  }
  if (sha !== remote.sha) {
    const local = sha ? sha.slice(0, 7) : "no commit";
    const github = remote.sha.slice(0, 7);
    const at = `The clone is at ${local}, GitHub's default branch at ${github}`;
    const note = {
      behind: `${at}; fetch to compare`,
      ahead: `${at} as of the last GitHub poll; the next poll reports checks for ${local}`,
      apart: `${at}, and neither contains the other`,
      head: `The clone has no copy of origin's default branch, so HEAD (${local}) is assessed, not GitHub's ${github}`,
    }[drift];
    return { checks: null, match: "stale", note };
  }
  if (remote.checks === null) return { checks: null, match: "same", note: `No checks reported for ${sha.slice(0, 7)}` };
  return { checks: remote.checks, match: "same" };
}

/** How the commit at `ref` differs from GitHub's `remoteSha`, or null when it does not. */
async function driftFrom(
  cwd: string,
  ref: string,
  sha: string | null,
  remoteSha: string | null,
): Promise<Drift | null> {
  if (!sha || !remoteSha || sha === remoteSha) return null;
  if (ref === "HEAD") return "head";
  const ok = (args: string[]) =>
    git(cwd, args).then(
      () => true,
      () => false,
    );
  // a commit the clone does not have yet is newer than anything it fetched
  if (!(await ok(["cat-file", "-e", `${remoteSha}^{commit}`]))) return "behind";
  if (await ok(["merge-base", "--is-ancestor", sha, remoteSha])) return "behind";
  if (await ok(["merge-base", "--is-ancestor", remoteSha, sha])) return "ahead";
  return "apart";
}

/** A file of a commit, or null when it is missing or too large. */
export async function fileAt(cwd: string, ref: string, file: string): Promise<string | null> {
  const size = await git(cwd, ["cat-file", "-s", `${ref}:${file}`]).catch(() => null);
  if (size === null || Number(size) > MAX_MANIFEST_BYTES) return null;
  return git(cwd, ["cat-file", "blob", `${ref}:${file}`]).catch(() => null);
}

/** The workflow files of a commit, by file name; none when it has no `.github/workflows`. */
async function workflowsAt(cwd: string, ref: string): Promise<{ name: string; text: string }[]> {
  const names = await git(cwd, ["ls-tree", "-z", "--name-only", `${ref}:.github/workflows`]).catch(() => "");
  const files = names.split("\0").filter((name) => /\.ya?ml$/.test(name));
  const texts = await Promise.all(files.map((name) => fileAt(cwd, ref, `.github/workflows/${name}`)));
  return files.flatMap((name, index) => {
    const text = texts[index];
    return text == null ? [] : [{ name, text }];
  });
}

/** How a commit releases, by its sha: a commit's workflows never change, so each is read once. */
const modes = new Map<string, ReturnType<typeof releaseMode>>();
const MAX_MODES = 1000;

/** How the commit at `ref` (`sha` when known) releases, from its workflows. */
async function releaseModeAt(cwd: string, ref: string, sha: string | null): Promise<ReturnType<typeof releaseMode>> {
  const known = sha ? modes.get(sha) : undefined;
  if (known) return known;
  const mode = releaseMode(await workflowsAt(cwd, ref));
  if (sha) {
    if (modes.size >= MAX_MODES) modes.clear();
    modes.set(sha, mode);
  }
  return mode;
}

/** When the clone was last fetched, from the time FETCH_HEAD was written; null when it never was. */
async function lastFetch(cwd: string): Promise<string | null> {
  const file = await git(cwd, ["rev-parse", "--git-path", "FETCH_HEAD"]).catch(() => null);
  if (!file) return null;
  const info = await stat(path.resolve(cwd, file.trim())).catch(() => null);
  return info ? info.mtime.toISOString() : null;
}

/** The local copy of the default branch on origin, else HEAD; and the branch's name. */
export async function defaultRef(cwd: string, known: string | null): Promise<{ ref: string; branch: string | null }> {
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

/**
 * The tags on `ref` that a release workflow runs on, by its GitHub tag filters, so the latest
 * release is not taken from the tag of another package in the same repo, or from a tag no release
 * starts from. Null when there are no filters, or when every tag passes or none does: the nearest
 * tag of any kind is then used, as before.
 */
async function releaseTags(cwd: string, ref: string, tagFilters: string[][]): Promise<string[] | null> {
  if (tagFilters.length === 0) return null;
  const tags = (await git(cwd, ["tag", "--merged", ref])).split("\n").filter(Boolean);
  return matchingReleaseTags(tags, tagFilters);
}

function matchingReleaseTags(tags: string[], tagFilters: string[][]): string[] | null {
  const passing = tags.filter((tag) => tagFilters.some((filter) => matchesTagFilter(tag, filter)));
  return passing.length === 0 || passing.length === tags.length ? null : passing;
}

/** Tags reachable from this fetched commit, applying the train's release workflow filters. */
export async function driftReleaseTags(cwd: string, sha: string): Promise<{ tag: string; matchesWorkflow: boolean }[]> {
  const { tagFilters } = await releaseModeAt(cwd, sha, sha);
  const tags = (await git(cwd, ["tag", "--merged", sha])).split("\n").filter(Boolean);
  const tagged = tags.map((tag) => ({
    tag,
    matchesWorkflow: tagFilters.some((filter) => matchesTagFilter(tag, filter)),
  }));
  const matching = tagged.filter(({ matchesWorkflow }) => matchesWorkflow);
  return matching.length ? matching : tagged;
}

/**
 * The tag, and the commits since it, of a clone's default branch: the nearest tag that a release
 * workflow with these tag filters runs on (see releaseTags).
 */
export async function sinceTag(cwd: string, ref: string, tagFilters: string[][] = []) {
  // git takes no "*", "?", "[" or "\" in a tag name, so each name matches only itself
  const only = ((await releaseTags(cwd, ref, tagFilters)) ?? []).flatMap((name) => ["--match", name]);
  const tag = (await git(cwd, ["describe", "--tags", "--abbrev=0", ...only, ref]).catch(() => "")).trim() || null;
  const range = tag ? `refs/tags/${tag}..${ref}` : ref;
  const [tagCommit, log, count] = await Promise.all([
    tag ? git(cwd, ["log", "-1", "--format=%H%x1f%cI", `refs/tags/${tag}`]).then((out) => out.trim()) : null,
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
  const [tagSha = null, tagDate = null] = tagCommit?.split("\x1f") ?? [];
  return { tag, tagSha, tagDate, commits, commitCount: parseCount(count) };
}

interface Read {
  row: RepoRow;
  manifest: Manifest;
  branch: string | null;
  sha: string | null;
  drift: Drift | null;
  fetchedAt: string | null;
  release: ReturnType<typeof releaseMode>;
  since: Awaited<ReturnType<typeof sinceTag>> | null;
  error?: string;
}

// Keep package ownership for unreadable clones whose manifests the train already read.
const lastReleaseReads = new WeakMap<Snapshot, Map<string, Read>>();

async function readRow(row: RepoRow, cache: Map<string, Read>): Promise<Read | null> {
  if (!row.local) return null;
  const cwd = row.local.path;
  const error = mainReadError(row.local);
  const previous = cache.get(cwd);
  if (error && previous) return { ...previous, row, since: null, error };
  const { ref, branch } = await defaultRef(cwd, row.remote?.defaultBranch ?? null);
  const [pyproject, packageJson] = await Promise.all([
    fileAt(cwd, ref, "pyproject.toml"),
    fileAt(cwd, ref, "package.json"),
  ]);
  const manifest = readManifest(row.key, pyproject, packageJson);
  if (manifest.packages.length === 0) {
    if (!error) cache.delete(cwd);
    return null;
  }
  if (error) {
    return {
      row,
      manifest,
      branch,
      sha: null,
      drift: null,
      fetchedAt: null,
      release: releaseMode([]),
      since: null,
      error,
    };
  }
  const [sha, fetchedAt] = await Promise.all([
    git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
      .then((out) => out.trim() || null)
      .catch(() => null),
    lastFetch(cwd),
  ]);
  const [drift, release] = await Promise.all([
    driftFrom(cwd, ref, sha, row.remote?.defaultBranchSha ?? null),
    releaseModeAt(cwd, ref, sha),
  ]);
  const read = { row, manifest, branch, sha, drift, fetchedAt, release, since: null };
  cache.set(cwd, read);
  try {
    return { ...read, since: await sinceTag(cwd, ref, release.tagFilters) };
  } catch (error) {
    return { ...read, since: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Why the GitHub data of a clone cannot be trusted for its default branch CI, or null when it can
 * or there is none to judge. A clone on GitHub with no GitHub data (not read yet, or never
 * readable), with a read that failed, or with data kept from an earlier read has CI that is not
 * known. A clone with no GitHub data and no slug is left to matchChecks, which reports it unreported.
 */
export function ciProblem(slug: string | null, remote: RemoteRepo | null | undefined): string | null {
  if (!remote) return slug ? "GitHub has not been read for this repository" : null;
  return remote.error ?? remote.stale ?? null;
}

/** The release train of every clone on the board that publishes a package, upstream first. */
export async function releaseTrain(snapshot: Snapshot, hidden: string[]): Promise<ReleaseRepo[]> {
  const rows = buildRows(snapshot).filter((row) => row.local && !hidden.includes(row.key));
  const cache = lastReleaseReads.get(snapshot) ?? new Map<string, Read>();
  lastReleaseReads.set(snapshot, cache);
  const paths = new Set(snapshot.local.map((repo) => repo.path));
  for (const path of cache.keys()) if (!paths.has(path)) cache.delete(path);
  const reads = (await Promise.all(rows.map((row) => readRow(row, cache)))).filter(
    (read): read is Read => read !== null,
  );
  const byKey = new Map(reads.map((read) => [read.row.key, read]));
  const needs = linkRepos(reads.map((read) => read.manifest));
  const names = new Map(reads.map((read) => [read.row.key, read.row.name]));
  const { order, cycles } = releaseOrder(names, needs);
  return order.map((key): ReleaseRepo => {
    const read = byKey.get(key) as Read;
    const own = needs.get(key) ?? [];
    const remote = read.row.remote;
    // CI that GitHub could not be read for, or was read for only earlier, is not known, not passing
    const ciUnknown = ciProblem(read.row.local?.slug ?? null, remote);
    const matched: ReturnType<typeof matchChecks> = ciUnknown
      ? { checks: null, match: "unreported", note: `CI is not known: ${ciUnknown}` }
      : matchChecks(
          read.sha,
          remote ? { sha: remote.defaultBranchSha, checks: remote.defaultBranchChecks } : null,
          read.drift ?? undefined,
        );
    const commitCount = read.since?.commitCount ?? 0;
    // a required upstream holds this one back while it has commits since its tag, or while its
    // history could not be read, whatever else it is
    const upstreamWaiting = own.some((link) => {
      if (link.optional) return false;
      const since = byKey.get(link.key)?.since;
      return since === null || (since?.commitCount ?? 0) > 0;
    });
    const state = releaseState(read.since?.commitCount ?? null, matched.checks, upstreamWaiting, matched.match);
    const neededBy = reads.flatMap((other) =>
      (needs.get(other.row.key) ?? [])
        .filter((link) => link.key === key)
        .map((link) => ({ key: other.row.key, name: other.row.name, spec: link.spec, optional: link.optional })),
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
      sha: read.sha,
      fetchedAt: read.fetchedAt,
      tag,
      tagSha: read.since?.tagSha ?? null,
      tagDate: read.since?.tagDate ?? null,
      commits,
      commitCount,
      checks: matched.checks,
      ...(matched.note ? { checksNote: matched.note } : {}),
      openPulls: (read.row.remote?.pulls ?? []).filter((pull) => pull.baseRef === read.branch).length,
      state,
      cycle: (cycles.get(key) ?? []).map((member) => names.get(member) ?? member),
      nextTag: nextTag(
        tag,
        commits.map((commit) => commit.subject),
        version,
      ),
      mode: read.release.mode,
      tagFilters: read.release.tagFilters,
      ...(read.error ? { error: read.error } : {}),
    };
  });
}
