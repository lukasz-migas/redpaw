/**
 * Repo health checks (ADR 0023): files every repo should have, version floors that agree across
 * the board, releases that are not stale, and actions on the board's newest major. A repo is
 * recognised as Python, Node and so on from its manifests, and a language's checks run on its repos
 * only. Read with git from each clone's `origin/<default>` as last fetched, like the release train,
 * and from what the board last read of the repo on GitHub; read only.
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
  type HealthCheckId,
  type HealthResult,
  type ReleaseMode,
  type RepoHealth,
  type Snapshot,
} from "../shared/types.ts";
import { git } from "./git.ts";
import { defaultRef, parsePyproject, releaseMode, stripYamlComment } from "./releases.ts";

/** An action a workflow uses at a version tag, such as `actions/checkout@v4`. */
export interface ActionUse {
  /** `owner/repo`, lower case; a path inside the repo is left out. */
  action: string;
  major: number;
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
  link: (file: string) => string | undefined;
  /** The address of a page of the repo on GitHub, such as "actions". */
  page: (name: string) => string | undefined;
}

type Outcome = Omit<HealthResult, "id">;

/** Fewest repos that must declare a floor before the board's most common one counts. */
export const MIN_BASELINE_REPOS = 3;

/** The actions a workflow uses at a version tag (`@v4`, `@v4.1.0`); local, Docker, SHA and branch pins are left out. */
export function parseUses(text: string): ActionUse[] {
  const uses: ActionUse[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:-\s+)?uses:\s*(["']?)([^"'\s]+)\1\s*$/.exec(stripYamlComment(line));
    const value = match?.[2];
    if (!value || value.startsWith("./") || value.startsWith("docker://")) continue;
    const at = value.lastIndexOf("@");
    if (at === -1) continue;
    const [owner, repo] = value.slice(0, at).split("/");
    const major = /^v?(\d+)(?:\.\d+){0,2}$/.exec(value.slice(at + 1))?.[1];
    if (owner && repo && major !== undefined)
      uses.push({ action: `${owner}/${repo}`.toLowerCase(), major: Number(major) });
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

  ci: ({ facts, page }) =>
    facts.workflowCount > 0
      ? {
          status: "pass",
          message: `${facts.workflowCount} workflow${facts.workflowCount === 1 ? "" : "s"}`,
          url: page("actions"),
        }
      : { status: "fail", message: "No workflow in .github/workflows" },

  "deps-bot": ({ facts, link }) => {
    const dependabot = facts.github.find((name) => DEPENDABOT.test(name));
    if (dependabot) return { status: "pass", message: "Dependabot", url: link(`.github/${dependabot}`) };
    const inGithub = facts.github.find((name) => RENOVATE_GITHUB.test(name));
    const renovate = facts.root.find((name) => RENOVATE_ROOT.test(name)) ?? (inGithub && `.github/${inGithub}`);
    if (renovate) return { status: "pass", message: "Renovate", url: link(renovate) };
    if (facts.node?.renovate)
      return { status: "pass", message: "Renovate, in package.json", url: link("package.json") };
    return { status: "warn", message: "No Dependabot or Renovate config" };
  },

  python: floorCheck("python"),

  node: floorCheck("node"),

  "release-workflow": ({ facts, page }) => {
    if (!publishes(facts)) return { status: "n/a", message: "Publishes no package" };
    if (facts.releaseMode === "ci-release")
      return { status: "pass", message: "CI releases on a pushed tag", url: page("actions") };
    if (facts.releaseMode === "ci-publish")
      return { status: "pass", message: "CI publishes on a pushed tag", url: page("actions") };
    return { status: "warn", message: "No workflow releases or publishes on a pushed tag" };
  },

  "release-age": ({ facts, tag, staleMonths, now, page }) => {
    if (!publishes(facts)) return { status: "n/a", message: "Publishes no package" };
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

  actions: ({ facts, board, page }) => {
    const used = new Map<string, number>();
    for (const use of facts.uses) used.set(use.action, Math.min(used.get(use.action) ?? use.major, use.major));
    if (used.size === 0) return { status: "n/a", message: "No actions at a version tag" };
    const behind = [...used]
      .filter(([action, major]) => major < (board.actions.get(action) ?? major))
      .map(([action, major]) => `${action}@v${major} (board uses v${board.actions.get(action)})`);
    if (behind.length === 0) {
      return {
        status: "pass",
        message: `${used.size} action${used.size === 1 ? "" : "s"}, all on the board's newest major`,
      };
    }
    return { status: "warn", message: behind.join(", "), url: page("tree/HEAD/.github/workflows") };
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
    if (!ECOSYSTEM_DETECTORS[id](facts)) return { status: "n/a", message: `No ${label} project` };
    return floorOutcome(floorField, DECLARED_RANGE[id](facts), parseFloor, board[id], link(manifest));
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

/**
 * What sits directly in a folder of a commit ("" for the root): each entry's name and git type
 * ("blob", "tree"). A folder the commit does not have is empty; any other git error throws, so a
 * failed read is never taken for a missing file.
 */
async function entriesAt(cwd: string, ref: string, folder: string): Promise<{ name: string; type: string }[]> {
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

/** A file the commit is known to have, or null when it is too large to read. Throws on a git error. */
async function blobAt(cwd: string, ref: string, file: string): Promise<string | null> {
  const size = Number(await git(cwd, ["cat-file", "-s", `${ref}:${file}`]));
  if (size > MAX_FILE_BYTES) return null;
  return git(cwd, ["cat-file", "blob", `${ref}:${file}`]);
}

/** Read the facts of the commit at `ref` of the clone at `cwd`. Throws when git fails, so nothing half-read is kept. */
export async function readFacts(cwd: string, ref: string): Promise<HealthFacts> {
  const [root, github, inWorkflows] = await Promise.all([
    entriesAt(cwd, ref, ""),
    entriesAt(cwd, ref, ".github"),
    entriesAt(cwd, ref, ".github/workflows"),
  ]);
  const has = (name: string) => root.some((entry) => entry.type === "blob" && entry.name === name);
  const names = inWorkflows
    .filter((entry) => entry.type === "blob" && /\.ya?ml$/.test(entry.name))
    .map((entry) => entry.name);
  const [pyproject, packageJson, texts] = await Promise.all([
    has("pyproject.toml") ? blobAt(cwd, ref, "pyproject.toml") : null,
    has("package.json") ? blobAt(cwd, ref, "package.json") : null,
    Promise.all(names.map((name) => blobAt(cwd, ref, `.github/workflows/${name}`))),
  ]);
  const workflows = names.flatMap((name, index) => {
    const text = texts[index];
    return text == null ? [] : [{ name, text }];
  });
  let node: HealthFacts["node"] = null;
  if (packageJson !== null) {
    try {
      const json = JSON.parse(packageJson) as Record<string, unknown>;
      const engines = json.engines as Record<string, unknown> | undefined;
      node = {
        name: typeof json.name === "string" ? json.name : null,
        private: json.private === true,
        engines: typeof engines?.node === "string" ? engines.node : null,
        renovate: "renovate" in json,
      };
    } catch {
      // not JSON, so not a manifest the checks can read
    }
  }
  const project = pyproject === null ? null : parsePyproject(pyproject);
  return {
    root: root.map((entry) => entry.name),
    github: github.map((entry) => entry.name),
    workflowCount: names.length,
    uses: workflows.flatMap((workflow) => parseUses(workflow.text)),
    releaseMode: releaseMode(workflows).mode,
    python: project ? { name: project.name, requiresPython: project.requiresPython } : null,
    node,
  };
}

/** The facts of a commit, read once per sha. */
async function factsAt(cwd: string, ref: string, sha: string): Promise<HealthFacts> {
  const known = factsBySha.get(sha);
  if (known) return known;
  const facts = await readFacts(cwd, ref);
  if (factsBySha.size >= MAX_FACTS) factsBySha.clear();
  factsBySha.set(sha, facts);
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
  facts: HealthFacts | null;
  tag: TagInfo | null;
  /** The branch or commit links point at. */
  linkRef: string | null;
  /** Why the commit could not be read. */
  error?: string;
}

async function readRow(row: RepoRow): Promise<Read> {
  const cwd = row.local?.path ?? "";
  const { ref, branch } = await defaultRef(cwd, row.remote?.defaultBranch ?? null);
  const fromHead = ref === "HEAD";
  const sha = await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
    .then((out) => out.trim() || null)
    .catch(() => null);
  if (!sha) return { row, sha, fromHead, facts: null, tag: null, linkRef: null };
  let facts: HealthFacts;
  try {
    facts = await factsAt(cwd, ref, sha);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { row, sha, fromHead, facts: null, tag: null, linkRef: null, error: message };
  }
  const tag = publishes(facts) ? await tagAt(cwd, ref) : null;
  return { row, sha, fromHead, facts, tag, linkRef: fromHead ? sha : (branch ?? sha) };
}

/** The GitHub address of a repo, or null when it is not on GitHub. */
function githubUrl(row: RepoRow): string | null {
  if (row.remote?.url) return row.remote.url;
  return row.local?.slug ? `https://github.com/${row.local.slug}` : null;
}

/** The health of every visible clone on the board, with the checks turned on in `config`. */
export async function repoHealth(snapshot: Snapshot, config: Config, now = Date.now()): Promise<RepoHealth[]> {
  const enabled = HEALTH_CHECKS.filter((id) => config.healthChecks.includes(id));
  const rows = buildRows(snapshot).filter((row) => row.local && !config.hidden.includes(row.key));
  const reads = await Promise.all(rows.map(readRow));
  const board = boardContext(
    reads.flatMap((read) => (read.facts ? [read.facts] : [])),
    config,
  );
  return reads.map((read): RepoHealth => {
    const { row, sha, fromHead, facts, tag, linkRef, error } = read;
    if (error) return { key: row.key, sha, fromHead, ecosystems: [], results: [], error };
    if (!facts) {
      return {
        key: row.key,
        sha,
        fromHead,
        ecosystems: [],
        results: enabled.map((id) => ({ id, status: "n/a", message: "No commit to read" })),
      };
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
      link: (file) => (base && linkRef ? `${base}/blob/${linkRef}/${file}` : undefined),
      page: (name) => (base ? `${base}/${name}` : undefined),
    };
    const ecosystems = ecosystemsOf(facts);
    const results = enabled
      .filter((id) => checkApplies(id, ecosystems))
      .map((id): HealthResult => {
        const { url, ...outcome } = CHECKS[id](input);
        return { id, ...outcome, ...(url ? { url } : {}) };
      });
    return { key: row.key, sha, fromHead, ecosystems, results };
  });
}
