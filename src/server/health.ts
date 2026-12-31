/**
 * Repo health checks (ADR 0023): files every repo should have, version floors that agree across
 * the board, releases that are not stale, and actions on the board's newest major. A repo is
 * recognised as Python, Node and so on from its manifests, and a language's checks run on its repos
 * only. Read a clone's fetched default branch, or the default-branch commit from GitHub when
 * there is no clone.
 */

import { buildRows, type RepoRow } from "../shared/board.ts";
import {
  checkApplies,
  compareVersions,
  ECOSYSTEM_IDS,
  ECOSYSTEMS,
  type EcosystemId,
  pinnedFloor,
} from "../shared/health.ts";
import {
  type Config,
  HEALTH_CHECKS,
  type HealthBranchRules,
  type HealthCheckId,
  type HealthResult,
  type ReleaseMode,
  type RepoHealth,
  type Snapshot,
} from "../shared/types.ts";
import { git, Pool } from "./git.ts";
import { type Json, restGet } from "./github.ts";
import { defaultRef, npmPropertyLines, parsePyproject, releaseMode, stripYamlComment } from "./releases.ts";

/** An action a workflow uses at a version tag, such as `actions/checkout@v4`. */
export interface ActionUse {
  /** `owner/repo`, lower case; a path inside the repo is left out. */
  action: string;
  major: number;
  location?: HealthResult["location"];
}

/** What the checks read from one commit. A commit never changes, so each is read once. */
export interface HealthFacts {
  /** Names at the root of the tree. */
  root: string[];
  /** Names in `.github`. */
  github: string[];
  /** Workflow files in `.github/workflows`. */
  workflowCount: number;
  /** Actions the workflows use at a version tag; SHA and branch pins are left out. */
  uses: ActionUse[];
  releaseMode: ReleaseMode;
  /** From pyproject.toml; null when there is none. */
  python: { name: string | null; requiresPython: string | null } | null;
  /** From package.json; null when there is none or it is not JSON. */
  node: { name: string | null; private: boolean; engines: string | null; renovate: boolean } | null;
  floorLines?: Partial<Record<EcosystemId, number>>;
  /** Directories or files that could not be read. */
  unavailable?: Partial<Record<EcosystemId | "github" | "workflowList" | "workflows", string>>;
}

/** The newest tag of a clone's default branch and the date of its commit. */
export interface TagInfo {
  tag: string | null;
  date: string | null;
}

/** The floor every repo is compared with: pinned in settings, or the board's most common. */
export interface Baseline {
  floor: string;
  source: "pinned" | "board";
  /** Repos whose floor is this one, of those that declare one. */
  count: number;
  of: number;
}

/** What the checks compare a repo with: the other repos on the board. */
export type BoardContext = Record<EcosystemId, Baseline | null> & {
  /** The newest major of each action used anywhere on the board. */
  actions: Map<string, number>;
};

/** Everything one check needs about one repo. */
export interface CheckInput {
  facts: HealthFacts;
  board: BoardContext;
  tag: TagInfo | null;
  staleMonths: number;
  now: number;
  /** Whether GitHub deletes a pull request's branch once it is merged; null when not known. */
  deletesBranches: boolean | null;
  /** The repo is archived on GitHub, so read-only. */
  archived: boolean;
  /** Whether the viewer may change the repo's settings on GitHub; null when not known. */
  canAdminister: boolean | null;
  /** The address of a file of the commit on GitHub, or undefined when the repo is not there. */
  link: (file: string, line?: number) => string | undefined;
  /** The address of a page of the repo on GitHub, such as "actions". */
  page: (name: string) => string | undefined;
}

type Outcome = Omit<HealthResult, "id">;

/** Fewest repos that must declare a floor before the board's most common one counts. */
export const MIN_BASELINE_REPOS = 3;

/** The actions a workflow uses at a version tag (`@v4`, `@v4.1.0`); local, Docker, SHA and branch pins are left out. */
export function parseUses(text: string, file?: string): ActionUse[] {
  const uses: ActionUse[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const match = /^\s*(?:-\s+)?uses:\s*(["']?)([^"'\s]+)\1\s*$/.exec(stripYamlComment(line));
    const value = match?.[2];
    if (!value || value.startsWith("./") || value.startsWith("docker://")) continue;
    const at = value.lastIndexOf("@");
    if (at === -1) continue;
    const [owner, repo] = value.slice(0, at).split("/");
    const major = /^v?(\d+)(?:\.\d+){0,2}$/.exec(value.slice(at + 1))?.[1];
    if (owner && repo && major !== undefined)
      uses.push({
        action: `${owner}/${repo}`.toLowerCase(),
        major: Number(major),
        ...(file ? { location: { file, line: index + 1 } } : {}),
      });
  }
  return uses;
}

/**
 * The floor repos are compared with: the pinned one when given, else the most common floor
 * among `floors`, if at least MIN_BASELINE_REPOS declare one and no other floor is as common.
 */
export function baseline(floors: string[], pinned: string | null): Baseline | null {
  const same = (floor: string) => floors.filter((other) => compareVersions(other, floor) === 0).length;
  if (pinned) return { floor: pinned, source: "pinned", count: same(pinned), of: floors.length };
  if (floors.length < MIN_BASELINE_REPOS) return null;
  const counts = [...new Set(floors)].map((floor) => ({ floor, count: same(floor) }));
  counts.sort((a, b) => b.count - a.count);
  const [top, next] = counts;
  if (!top || (next && next.count === top.count)) return null;
  return { floor: top.floor, source: "board", count: top.count, of: floors.length };
}

/** Where a baseline comes from, for a message: "pinned in settings" or "7 of 9 repos". */
function baselineSource(base: Baseline): string {
  return base.source === "pinned" ? "pinned in settings" : `${base.count} of ${base.of} repos`;
}

/** The Python project of a repo, or null when it has none. */
function pythonProject(facts: HealthFacts): HealthFacts["python"] {
  return facts.python && (facts.python.name || facts.python.requiresPython) ? facts.python : null;
}

/**
 * How a repo is recognised as each kind of project, from what was read of its commit. Every
 * ecosystem needs one; the health checks that name it then run on its repos only.
 */
const ECOSYSTEM_DETECTORS: Record<EcosystemId, (facts: HealthFacts) => boolean> = {
  python: (facts) => pythonProject(facts) !== null,
  node: (facts) => facts.node !== null,
};

/** The kinds of project a repo is; empty for a repo with no manifest that is read. */
export function ecosystemsOf(facts: HealthFacts): EcosystemId[] {
  return ECOSYSTEM_IDS.filter((id) => ECOSYSTEM_DETECTORS[id](facts));
}

/** The version range each ecosystem's manifest declares, as written; null when it declares none. */
const DECLARED_RANGE: Record<EcosystemId, (facts: HealthFacts) => string | null> = {
  python: (facts) => pythonProject(facts)?.requiresPython ?? null,
  node: (facts) => facts.node?.engines ?? null,
};

/** The floors the repos declare for one ecosystem, for the board context. */
function declaredFloors(all: HealthFacts[], id: EcosystemId): string[] {
  return all.flatMap((facts) => {
    const spec = DECLARED_RANGE[id](facts);
    const floor = spec ? ECOSYSTEMS[id].parseFloor(spec) : null;
    return floor ? [floor] : [];
  });
}

/** What every repo is compared with, from the facts of every repo on the board and the settings. */
export function boardContext(
  all: HealthFacts[],
  settings: Pick<Config, (typeof ECOSYSTEMS)[EcosystemId]["floorKey"]>,
): BoardContext {
  const actions = new Map<string, number>();
  for (const use of all.flatMap((facts) => facts.uses)) {
    actions.set(use.action, Math.max(actions.get(use.action) ?? 0, use.major));
  }
  const floors = Object.fromEntries(
    ECOSYSTEM_IDS.map((id) => [
      id,
      baseline(declaredFloors(all, id), pinnedFloor(settings[ECOSYSTEMS[id].floorKey], id)),
    ]),
  ) as Record<EcosystemId, Baseline | null>;
  return { ...floors, actions };
}

/** Whether a repo publishes a package: a named Python project, or a package.json that is not private. */
export function publishes(facts: HealthFacts): boolean {
  return Boolean(pythonProject(facts)?.name || (facts.node?.name && !facts.node.private));
}

/** An outcome for release checks when package publishing is absent or unknown. */
function releaseScope(facts: HealthFacts): Outcome | null {
  if (publishes(facts)) return null;
  const message = facts.unavailable?.python ?? facts.unavailable?.node;
  return message ? { status: "unavailable", message } : { status: "n/a", message: "Publishes no package" };
}

/** The first name at the root that matches, any case. */
function rootFile(facts: HealthFacts, pattern: RegExp): string | undefined {
  return facts.root.find((name) => pattern.test(name));
}

const RENOVATE_ROOT = /^(renovate\.json5?|\.renovaterc(\.json5?)?)$/;
const RENOVATE_GITHUB = /^renovate\.json5?$/;
const DEPENDABOT = /^dependabot\.ya?ml$/;

/** Each check, as a pure function of what was read. */
export const CHECKS: Record<HealthCheckId, (input: CheckInput) => Outcome> = {
  license: ({ facts, link }) => {
    const file = rootFile(facts, /^(licen[cs]e|copying)([._-].*)?$/i);
    return file
      ? { status: "pass", message: file, url: link(file) }
      : { status: "fail", message: "No LICENSE, LICENCE or COPYING file at the root" };
  },

  readme: ({ facts, link }) => {
    const file = rootFile(facts, /^readme(\..*)?$/i);
    return file
      ? { status: "pass", message: file, url: link(file) }
      : { status: "fail", message: "No README at the root" };
  },

  ci: ({ facts, page }) => {
    if (facts.unavailable?.workflowList) return { status: "unavailable", message: facts.unavailable.workflowList };
    if (facts.workflowCount === 0) return { status: "fail", message: "No workflow in .github/workflows" };
    return {
      status: "pass",
      message: `${facts.workflowCount} workflow${facts.workflowCount === 1 ? "" : "s"}`,
      url: page("actions"),
    };
  },

  "deps-bot": ({ facts, link }) => {
    const dependabot = facts.github.find((name) => DEPENDABOT.test(name));
    if (dependabot) return { status: "pass", message: "Dependabot", url: link(`.github/${dependabot}`) };
    const inGithub = facts.github.find((name) => RENOVATE_GITHUB.test(name));
    const renovate = facts.root.find((name) => RENOVATE_ROOT.test(name)) ?? (inGithub && `.github/${inGithub}`);
    if (renovate) return { status: "pass", message: "Renovate", url: link(renovate) };
    if (facts.node?.renovate)
      return { status: "pass", message: "Renovate, in package.json", url: link("package.json") };
    const error = facts.unavailable?.github ?? facts.unavailable?.node;
    if (error) return { status: "unavailable", message: error };
    return { status: "warn", message: "No Dependabot or Renovate config" };
  },

  python: floorCheck("python"),

  node: floorCheck("node"),

  "release-workflow": ({ facts, page }) => {
    const scope = releaseScope(facts);
    if (scope) return scope;
    if (facts.releaseMode === "ci-release")
      return { status: "pass", message: "CI releases on a pushed tag", url: page("actions") };
    if (facts.releaseMode === "ci-publish")
      return { status: "pass", message: "CI publishes on a pushed tag", url: page("actions") };
    if (facts.unavailable?.workflows) return { status: "unavailable", message: facts.unavailable.workflows };
    return { status: "warn", message: "No workflow releases or publishes on a pushed tag" };
  },

  "release-age": ({ facts, tag, staleMonths, now, page }) => {
    const scope = releaseScope(facts);
    if (scope) return scope;
    if (!tag?.tag) return { status: "warn", message: "Never tagged" };
    const date = tag.date ? Date.parse(tag.date) : Number.NaN;
    if (Number.isNaN(date))
      return { status: "warn", message: `Last tag ${tag.tag}, date not known`, url: page("tags") };
    const months = Math.floor((now - date) / (30.44 * 24 * 3600 * 1000));
    const age = months < 1 ? "less than a month old" : `${months} month${months === 1 ? "" : "s"} old`;
    return {
      status: months >= staleMonths ? "warn" : "pass",
      message: `Last tag ${tag.tag} is ${age}`,
      url: page("tags"),
    };
  },

  actions: ({ facts, board, link, page }) => {
    if (facts.unavailable?.workflows) return { status: "unavailable", message: facts.unavailable.workflows };
    const used = new Map<string, ActionUse>();
    for (const use of facts.uses) {
      if (use.major < (used.get(use.action)?.major ?? Infinity)) used.set(use.action, use);
    }
    if (used.size === 0) return { status: "n/a", message: "No actions at a version tag" };
    const behind = [...used.values()].filter(({ action, major }) => major < (board.actions.get(action) ?? major));
    if (behind.length === 0) {
      return {
        status: "pass",
        message: `${used.size} action${used.size === 1 ? "" : "s"}, all on the board's newest major`,
      };
    }
    const location = behind.find((use) => use.location)?.location;
    return {
      status: "warn",
      message: behind
        .map(({ action, major }) => `${action}@v${major} (board uses v${board.actions.get(action)})`)
        .join(", "),
      url: location ? link(location.file, location.line) : page("actions"),
      location,
    };
  },

  "branch-cleanup": ({ deletesBranches, archived, canAdminister, page }) => {
    if (deletesBranches === null) return { status: "n/a", message: "Not read from GitHub" };
    if (archived) return { status: "n/a", message: "Archived, so read-only" };
    // the settings page is a 404 for anyone who may not change them
    const settings = canAdminister === false ? undefined : page("settings");
    if (deletesBranches)
      return { status: "pass", message: "GitHub deletes a pull request's branch once it is merged", url: settings };
    if (canAdminister === false)
      return { status: "n/a", message: "GitHub keeps merged branches; only an admin of the repo can change that" };
    return {
      status: "warn",
      message: 'GitHub keeps merged branches; turn on "Automatically delete head branches" in the repo\'s settings',
      url: settings,
    };
  },
};

/** The check that an ecosystem's declared version floor agrees with the board's. */
function floorCheck(id: EcosystemId): (input: CheckInput) => Outcome {
  const { label, manifest, floorField, parseFloor } = ECOSYSTEMS[id];
  return ({ facts, board, link }) => {
    const error = facts.unavailable?.[id];
    if (error) return { status: "unavailable", message: error, url: link(manifest) };
    if (!ECOSYSTEM_DETECTORS[id](facts)) return { status: "n/a", message: `No ${label} project` };
    const line = facts.floorLines?.[id];
    return {
      ...floorOutcome(floorField, DECLARED_RANGE[id](facts), parseFloor, board[id], link(manifest, line)),
      location: { file: manifest, line },
    };
  };
}

/** How a declared floor (`requires-python`, `engines.node`) compares with the board's. */
function floorOutcome(
  field: string,
  spec: string | null,
  parse: (spec: string) => string | null,
  base: Baseline | null,
  url: string | undefined,
): Outcome {
  if (!spec) return { status: "warn", message: `${field} is not declared`, url };
  const floor = parse(spec);
  if (!floor) return { status: "warn", message: `${field} "${spec}" sets no lower bound`, url };
  if (!base) {
    return {
      status: "n/a",
      message: `${field} "${spec}"; no board baseline (fewer than ${MIN_BASELINE_REPOS} repos declare one, or a tie)`,
      url,
    };
  }
  if (compareVersions(floor, base.floor) === 0) {
    return { status: "pass", message: `${field} "${spec}", as the board (${baselineSource(base)})`, url };
  }
  return {
    status: "warn",
    message: `${field} "${spec}"; the board asks for >=${base.floor} (${baselineSource(base)})`,
    url,
  };
}

/** The facts of a commit, by sha. */
const factsBySha = new Map<string, HealthFacts>();
const MAX_FACTS = 1000;

/** Largest manifest or workflow file read. */
const MAX_FILE_BYTES = 256 * 1024;
/** Limit individual REST requests so an audit cannot fill the shared GitHub request queue. */
const githubHealthPool = new Pool(4);
const MAX_REMOTE_WORKFLOWS = 100;
/** Return partial GitHub results before the browser's two-minute report timeout. */
const GITHUB_HEALTH_TIMEOUT_MS = 90_000;

type HealthGet = (pathname: string) => Promise<Json>;

interface TreeEntry {
  name: string;
  type: string;
  sha?: string;
  size?: number;
}

interface ReadScope {
  github: boolean;
  workflowList: boolean;
  workflows: boolean;
}

/**
 * What sits directly in a folder of a commit ("" for the root): each entry's name and git type
 * ("blob", "tree"). A folder the commit does not have is empty; any other git error throws, so a
 * failed read is never taken for a missing file.
 */
async function entriesAt(cwd: string, ref: string, folder: string): Promise<TreeEntry[]> {
  const out = await git(cwd, ["ls-tree", "-z", ref, ...(folder ? ["--", `${folder}/`] : [])]);
  return out
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      const full = line.slice(tab + 1);
      return { name: folder ? full.slice(folder.length + 1) : full, type: line.slice(0, tab).split(" ")[1] ?? "" };
    });
}

/** Read a file the commit is known to have. */
async function blobAt(cwd: string, ref: string, file: string): Promise<string> {
  const size = Number(await git(cwd, ["cat-file", "-s", `${ref}:${file}`]));
  if (size > MAX_FILE_BYTES) throw new Error(`${file} is too large for the health checks.`);
  return git(cwd, ["cat-file", "blob", `${ref}:${file}`]);
}

/** Read a clone's commit facts and report failures for the inputs that could not be read. */
export async function readFacts(
  cwd: string,
  ref: string,
  scope: ReadScope = { github: true, workflowList: true, workflows: true },
): Promise<HealthFacts> {
  return readFiles(
    await entriesAt(cwd, ref, ""),
    (folder) => entriesAt(cwd, ref, folder),
    (file) => blobAt(cwd, ref, file),
    scope,
  );
}

/** Keep other inputs usable when one file or directory cannot be read. */
async function readContent<T>(read: () => Promise<T>): Promise<{ value: T | null; error?: string }> {
  try {
    return { value: await read() };
  } catch (error) {
    return { value: null, error: error instanceof Error ? error.message : String(error) };
  }
}

async function readFiles(
  root: TreeEntry[],
  list: (folder: string, entry: TreeEntry) => Promise<TreeEntry[]>,
  read: (file: string, entry: TreeEntry) => Promise<string>,
  scope: ReadScope,
  workflowReadLimit = Infinity,
): Promise<HealthFacts> {
  const manifest = (file: string) =>
    readContent(async () => {
      const entry = root.find((entry) => entry.type === "blob" && entry.name === file);
      return entry ? read(file, entry) : null;
    });
  const manifests = Promise.all([manifest("pyproject.toml"), manifest("package.json")]);
  const folder = (entries: TreeEntry[], name: string, path: string, needed: boolean) =>
    readContent(async () => {
      const entry = needed && entries.find((entry) => entry.name === name && entry.type === "tree");
      return entry ? list(path, entry) : [];
    });
  const github = await folder(root, ".github", ".github", scope.github);
  const inWorkflows = await folder(github.value ?? [], "workflows", ".github/workflows", scope.workflowList);
  const workflowListError = scope.workflowList ? (github.error ?? inWorkflows.error) : undefined;
  const files = (inWorkflows.value ?? []).filter((entry) => entry.type === "blob" && /\.ya?ml$/.test(entry.name));
  const tooManyWorkflows = scope.workflows && files.length > workflowReadLimit;
  const floorLines: NonNullable<HealthFacts["floorLines"]> = {};
  const [[pyproject, packageJson], workflowReads] = await Promise.all([
    manifests,
    scope.workflows && !tooManyWorkflows
      ? Promise.all(
          files.map((entry) =>
            readContent(async () => ({
              name: entry.name,
              text: await read(`.github/workflows/${entry.name}`, entry),
            })),
          ),
        )
      : [],
  ]);
  const workflows = workflowReads.flatMap(({ value }) => (value ? [value] : []));
  const unavailable = {
    github: github.error,
    python: pyproject.error,
    node: packageJson.error,
    workflowList: workflowListError,
    workflows: tooManyWorkflows
      ? "Too many workflow files to audit through GitHub."
      : (workflowListError ?? workflowReads.find(({ error }) => error)?.error),
  };
  let node: HealthFacts["node"] = null;
  if (packageJson.value !== null) {
    try {
      const json = JSON.parse(packageJson.value) as Record<string, unknown>;
      const engines = json.engines as Record<string, unknown> | undefined;
      node = {
        name: typeof json.name === "string" ? json.name : null,
        private: json.private === true,
        engines: typeof engines?.node === "string" ? engines.node : null,
        renovate: "renovate" in json,
      };
      floorLines.node = npmPropertyLines(packageJson.value).get("engines:node");
    } catch {
      // not JSON, so not a manifest the checks can read
    }
  }
  const project = pyproject.value === null ? null : parsePyproject(pyproject.value);
  if (project?.requiresPythonLine) floorLines.python = project.requiresPythonLine;
  return {
    root: root.flatMap(({ name, type }) => (type === "blob" ? [name] : [])),
    github: (github.value ?? []).flatMap(({ name, type }) => (type === "blob" ? [name] : [])),
    workflowCount: files.length,
    uses: workflows.flatMap(({ name, text }) => parseUses(text, `.github/workflows/${name}`)),
    releaseMode: releaseMode(workflows).mode,
    python: project ? { name: project.name, requiresPython: project.requiresPython } : null,
    node,
    floorLines,
    ...(Object.values(unavailable).some(Boolean) ? { unavailable } : {}),
  };
}

/** Read the immutable tree of a GitHub commit, walking only the folders used by the checks. */
async function readGitHubFacts(slug: string, sha: string, scope: ReadScope, get: HealthGet): Promise<HealthFacts> {
  const base = `/repos/${slug}/git`;
  const tree = async (oid: string | undefined): Promise<TreeEntry[]> => {
    if (!oid) throw new Error("GitHub did not return a directory SHA.");
    const data = await get(`${base}/trees/${encodeURIComponent(oid)}`);
    if (data?.truncated || !Array.isArray(data?.tree)) throw new Error("GitHub did not return the complete directory.");
    return data.tree.map((entry: Json): TreeEntry => {
      if (typeof entry?.path !== "string" || typeof entry?.type !== "string" || typeof entry?.sha !== "string") {
        throw new Error("GitHub returned an unreadable directory entry.");
      }
      return { name: entry.path, type: entry.type, sha: entry.sha, size: entry.size };
    });
  };
  const commit = await get(`${base}/commits/${encodeURIComponent(sha)}`);
  if (typeof commit?.tree?.sha !== "string") throw new Error("GitHub did not return the default-branch tree.");
  const root = await tree(commit.tree.sha);
  const read = async (file: string, entry: TreeEntry): Promise<string> => {
    if (!entry.sha || (entry.size ?? 0) > MAX_FILE_BYTES)
      throw new Error(`${file} could not be read for health checks.`);
    const data = await get(`${base}/blobs/${encodeURIComponent(entry.sha)}`);
    if (data?.encoding !== "base64" || typeof data.content !== "string")
      throw new Error(`GitHub did not provide the contents of ${file}.`);
    const content = Buffer.from(data.content, "base64");
    if (content.length > MAX_FILE_BYTES) throw new Error(`${file} is too large for the health checks.`);
    return content.toString("utf8");
  };
  return readFiles(root, (_folder, entry) => tree(entry.sha), read, scope, MAX_REMOTE_WORKFLOWS);
}

/** The facts of a commit, reused when the audited commit stays the same. */
async function factsAt(key: string, read: () => Promise<HealthFacts>): Promise<HealthFacts> {
  const known = factsBySha.get(key);
  if (known) return known;
  const facts = await read();
  if (facts.unavailable) return facts;
  if (factsBySha.size >= MAX_FACTS) factsBySha.clear();
  factsBySha.set(key, facts);
  return facts;
}

/** The newest tag reachable from `ref` and the date of its commit. Not cached: a fetch can bring a tag to the same commit. */
async function tagAt(cwd: string, ref: string): Promise<TagInfo> {
  const tag = (await git(cwd, ["describe", "--tags", "--abbrev=0", ref]).catch(() => "")).trim() || null;
  if (!tag) return { tag: null, date: null };
  const date = (await git(cwd, ["log", "-1", "--format=%cI", `refs/tags/${tag}`]).catch(() => "")).trim() || null;
  return { tag, date };
}

interface Read {
  row: RepoRow;
  sha: string | null;
  fromHead: boolean;
  source: "clone" | "github";
  ref?: string;
  facts: HealthFacts | null;
  tag: TagInfo | null;
  /** Why the commit could not be read. */
  error?: string;
}

async function readRow(row: RepoRow, scope: ReadScope, get: HealthGet): Promise<Read> {
  const blank = { row, sha: null, fromHead: false, facts: null, tag: null };
  const contents = JSON.stringify(scope);
  if (!row.local) {
    const remote = row.remote;
    const sha = remote?.defaultBranchSha ?? null;
    const ref = remote?.defaultBranch ?? undefined;
    const read = { ...blank, sha, ref, source: "github" as const };
    if (!remote || !sha || !ref)
      return { ...read, error: remote?.error ?? "GitHub has no readable default-branch commit." };
    try {
      const facts = await factsAt(`${row.key}:${sha}:${contents}`, () => readGitHubFacts(remote.slug, sha, scope, get));
      return { ...read, facts };
    } catch (error) {
      return { ...read, error: error instanceof Error ? error.message : String(error) };
    }
  }
  const cwd = row.local.path;
  const { ref, branch } = await defaultRef(cwd, row.remote?.defaultBranch ?? null);
  const fromHead = ref === "HEAD";
  const sha = await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
    .then((out) => out.trim() || null)
    .catch(() => null);
  const read = { ...blank, sha, ref: fromHead ? "HEAD" : `origin/${branch}`, fromHead, source: "clone" as const };
  if (!sha || row.local.error) return { ...read, error: row.local.error ?? "The clone has no readable commit." };
  let facts: HealthFacts;
  try {
    facts = await factsAt(`${sha}:${contents}`, () => readFacts(cwd, sha, scope));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ...read, error: message };
  }
  const tag = publishes(facts) ? await tagAt(cwd, sha) : null;
  return { ...read, facts, tag };
}

/** The GitHub address of a repo, or null when it is not on GitHub. */
function githubUrl(row: RepoRow): string | null {
  if (row.remote?.url) return row.remote.url;
  return row.local?.slug ? `https://github.com/${row.local.slug}` : null;
}

/** The health of every visible repo on the board, with the checks turned on in `config`. */
export async function repoHealth(
  snapshot: Pick<Snapshot, "local" | "remote" | "remoteReads">,
  config: Config,
  now = Date.now(),
): Promise<RepoHealth[]> {
  const enabled = HEALTH_CHECKS.filter((id) => config.healthChecks.includes(id));
  const rows = buildRows(snapshot).filter((row) => !config.hidden.includes(row.key));
  if (enabled.length === 0) {
    return rows.map(({ key }) => ({ key, sha: null, fromHead: false, ecosystems: [], results: [] }));
  }
  const workflows = enabled.includes("actions") || enabled.includes("release-workflow");
  const workflowList = workflows || enabled.includes("ci");
  const scope = { github: workflowList || enabled.includes("deps-bot"), workflowList, workflows };
  const deadline = new AbortController();
  const expired = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    deadline.abort(new Error("GitHub reads timed out during the health audit."));
    expired.resolve();
  }, GITHUB_HEALTH_TIMEOUT_MS);
  const get: HealthGet = async (pathname) => {
    const data = await Promise.race([
      expired.promise,
      githubHealthPool.run(() => {
        deadline.signal.throwIfAborted();
        return restGet(null, pathname, deadline.signal);
      }),
    ]);
    // A report can stop waiting even when the GitHub request is still queued for a slot.
    deadline.signal.throwIfAborted();
    return data;
  };
  const reads = await Promise.all(rows.map((row) => readRow(row, scope, get))).finally(() => clearTimeout(timer));
  const board = boardContext(
    reads.flatMap((read) => (read.facts ? [read.facts] : [])),
    config,
  );
  return reads.map((read): RepoHealth => {
    const { row, sha, fromHead, facts, tag, error, source, ref } = read;
    const githubRead = snapshot.remoteReads?.[row.key];
    const stale =
      fromHead && (row.local?.origin || row.remote)
        ? "The clone has no fetched default branch. Assessed from local HEAD."
        : source === "clone" && sha && row.remote?.defaultBranchSha && sha !== row.remote.defaultBranchSha
          ? "The fetched commit differs from the last default-branch commit reported by GitHub."
          : row.remote?.stale || row.remote?.error || githubRead?.cached || githubRead?.error
            ? "The latest GitHub state is unavailable. The report uses the last known repository data."
            : undefined;
    const provenance = { key: row.key, sha, fromHead, source, ref, stale };
    if (!facts) {
      return { ...provenance, ecosystems: [], results: [], error };
    }
    const base = githubUrl(row);
    const input: CheckInput = {
      facts,
      board,
      tag,
      staleMonths: config.healthStaleMonths,
      now,
      deletesBranches: row.remote?.deleteBranchOnMerge ?? null,
      archived: row.remote?.isArchived === true,
      canAdminister: row.remote?.viewerCanAdminister ?? null,
      link: (file, line) => {
        const path = file.split("/").map(encodeURIComponent).join("/");
        return base && sha ? `${base}/blob/${sha}/${path}${line ? `#L${line}` : ""}` : undefined;
      },
      page: (name) => (base ? `${base}/${name}` : undefined),
    };
    const ecosystems = ecosystemsOf(facts);
    const checkableEcosystems = ECOSYSTEM_IDS.filter((id) => ecosystems.includes(id) || facts.unavailable?.[id]);
    const results = enabled
      .filter((id) => checkApplies(id, checkableEcosystems))
      .map((id): HealthResult => {
        if (source === "github" && id === "release-age" && publishes(facts)) {
          return {
            id,
            status: "unavailable",
            message: "Checking the nearest tag reachable from the default branch requires a clone.",
            url: input.page("tags"),
          };
        }
        if (row.remote && id === "branch-cleanup" && input.deletesBranches === null) {
          return { id, status: "unavailable", message: "The GitHub branch deletion setting is unavailable." };
        }
        const { url, ...outcome } = CHECKS[id](input);
        return { id, ...outcome, ...(url ? { url } : {}) };
      });
    return { ...provenance, ecosystems, results };
  });
}

/** Active repository and organization rulesets that apply to the default branch. */
export async function healthBranchRules(slug: string, branch: string): Promise<HealthBranchRules> {
  const rules: HealthBranchRules["rules"] = [];
  for (let page = 1; page <= 10; page++) {
    const path = `/repos/${slug}/rules/branches/${encodeURIComponent(branch)}?per_page=100&page=${page}`;
    const data = await restGet(null, path);
    if (!Array.isArray(data)) throw new Error("GitHub did not return the branch rules.");
    for (const rule of data) {
      if (typeof rule?.type !== "string" || !Number.isSafeInteger(rule.ruleset_id)) {
        throw new Error("GitHub returned an unreadable branch rule.");
      }
      const checks = rule.parameters?.required_status_checks;
      const approvals = rule.parameters?.required_approving_review_count;
      rules.push({
        type: rule.type,
        source: String(rule.ruleset_source ?? ""),
        rulesetId: rule.ruleset_id,
        ...(Array.isArray(checks)
          ? { checks: checks.flatMap((check) => (typeof check?.context === "string" ? [check.context] : [])) }
          : {}),
        ...(typeof approvals === "number" ? { approvals } : {}),
      });
    }
    if (data.length < 100) return { branch, rules };
  }
  throw new Error("GitHub returned more branch rules than Redpaw can display.");
}
