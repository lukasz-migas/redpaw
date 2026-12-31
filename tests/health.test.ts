import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { normaliseConfig } from "../src/server/config.ts";
import { restGet } from "../src/server/github.ts";
import {
  baseline,
  boardContext,
  CHECKS,
  type CheckInput,
  ecosystemsOf,
  type HealthFacts,
  healthBranchRules,
  parseUses,
  publishes,
  readFacts,
  repoHealth,
} from "../src/server/health.ts";
import {
  checkApplies,
  compareVersions,
  ECOSYSTEMS,
  HEALTH_INFO,
  healthRank,
  healthSummary,
  nodeFloor,
  pinnedFloor,
  pythonFloor,
} from "../src/shared/health.ts";
import { HEALTH_CHECKS, type LocalRepo, type RemoteRepo, type RepoHealth } from "../src/shared/types.ts";

vi.mock("../src/server/github.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/github.ts")>()),
  restGet: vi.fn(),
}));

const NOW = Date.parse("2026-12-08T12:00:00Z");

/** Facts of a commit with nothing in it, changed by `over`. */
const facts = (over: Partial<HealthFacts> = {}): HealthFacts => ({
  root: [],
  github: [],
  workflowCount: 0,
  uses: [],
  releaseMode: "manual",
  python: null,
  node: null,
  ...over,
});

/** The input of a check on `of`, with an empty board unless given. */
const input = (of: HealthFacts, over: Partial<CheckInput> = {}): CheckInput => ({
  facts: of,
  board: { python: null, node: null, actions: new Map() },
  tag: null,
  staleMonths: 6,
  now: NOW,
  deletesBranches: null,
  archived: false,
  canAdminister: null,
  link: (file) => `https://github.com/o/r/blob/main/${file}`,
  page: (name) => `https://github.com/o/r/${name}`,
  ...over,
});

describe("version floors", () => {
  it("reads the lowest Python a requires-python allows", () => {
    expect(pythonFloor(">=3.10")).toBe("3.10");
    expect(pythonFloor(">=3.9, <4")).toBe("3.9");
    expect(pythonFloor("~=3.11")).toBe("3.11");
    expect(pythonFloor("==3.12.*")).toBe("3.12");
    expect(pythonFloor(">=3.8,>=3.9")).toBe("3.9");
    expect(pythonFloor(">=3.10.0")).toBe("3.10");
    expect(pythonFloor("<4")).toBeNull();
    expect(pythonFloor("")).toBeNull();
  });

  it("reads the lowest Node an engines range allows, across every part of it", () => {
    expect(nodeFloor(">=20")).toBe("20");
    expect(nodeFloor(">=18.0.0")).toBe("18");
    expect(nodeFloor("^20.11 || >=22")).toBe("20.11");
    expect(nodeFloor("^22 || ^18.17.0")).toBe("18.17");
    expect(nodeFloor("20.x")).toBe("20");
    expect(nodeFloor("18 - 22")).toBe("18");
    expect(nodeFloor("*")).toBeNull();
    expect(nodeFloor("<20")).toBeNull();
    expect(nodeFloor(">=18 || *")).toBeNull();
  });

  it("reads a floor pinned in settings, with or without an operator", () => {
    expect(pinnedFloor("3.10", "python")).toBe("3.10");
    expect(pinnedFloor(" >=3.11 ", "python")).toBe("3.11");
    expect(pinnedFloor("v20.0", "node")).toBe("20");
    expect(pinnedFloor("^18.17", "node")).toBe("18.17");
    expect(pinnedFloor("", "python")).toBeNull();
    expect(pinnedFloor("latest", "node")).toBeNull();
  });

  it("compares versions by their numbers", () => {
    expect(compareVersions("3.10", "3.9")).toBeGreaterThan(0);
    expect(compareVersions("18", "18.0.0")).toBe(0);
    expect(compareVersions("20.1", "20.11")).toBeLessThan(0);
  });
});

describe("board baselines", () => {
  it("takes the most common floor once enough repos declare one and nothing ties it", () => {
    expect(baseline(["3.10", "3.10", "3.9"], null)).toEqual({ floor: "3.10", source: "board", count: 2, of: 3 });
    expect(baseline(["3.10", "3.10"], null)).toBeNull();
    expect(baseline(["3.10", "3.10", "3.9", "3.9"], null)).toBeNull();
  });

  it("prefers a floor pinned in settings, counting the repos that already agree", () => {
    expect(baseline(["3.10", "3.9"], "3.11")).toEqual({ floor: "3.11", source: "pinned", count: 0, of: 2 });
  });

  it("builds the board from every repo: floors, the newest major of each action, and pinned floors", () => {
    const py = (requiresPython: string | null) => facts({ python: { name: "p", requiresPython } });
    const all = [
      py(">=3.10"),
      py(">=3.10,<4"),
      py(">=3.9"),
      py(null),
      facts({ uses: [{ action: "actions/checkout", major: 3 }] }),
      facts({ uses: [{ action: "actions/checkout", major: 4 }] }),
    ];
    const board = boardContext(all, { healthPythonFloor: "", healthNodeFloor: "" });
    expect(board.python).toEqual({ floor: "3.10", source: "board", count: 2, of: 3 });
    expect(board.node).toBeNull();
    expect(board.actions.get("actions/checkout")).toBe(4);
    const pinned = boardContext(all, { healthPythonFloor: ">=3.11", healthNodeFloor: "nonsense" });
    expect(pinned.python).toMatchObject({ floor: "3.11", source: "pinned" });
    expect(pinned.node).toBeNull();
  });
});

describe("repo types", () => {
  const node = { name: "n", private: true, engines: null, renovate: false };

  it("recognises a repo from its manifests, and a repo can be of several kinds", () => {
    expect(ecosystemsOf(facts())).toEqual([]);
    expect(ecosystemsOf(facts({ python: { name: "p", requiresPython: null } }))).toEqual(["python"]);
    expect(ecosystemsOf(facts({ node }))).toEqual(["node"]);
    expect(ecosystemsOf(facts({ node, python: { name: null, requiresPython: ">=3.10" } }))).toEqual(["python", "node"]);
    // a pyproject.toml with only tool settings is no Python project
    expect(ecosystemsOf(facts({ python: { name: null, requiresPython: null } }))).toEqual([]);
  });

  it("runs a language's checks on its repos only, and the others on every repo", () => {
    expect(checkApplies("license", [])).toBe(true);
    expect(checkApplies("python", [])).toBe(false);
    expect(checkApplies("python", ["node"])).toBe(false);
    expect(checkApplies("python", ["node", "python"])).toBe(true);
    expect(checkApplies("node", ["node"])).toBe(true);
  });

  it("declares every check, and every language check names a language that has a floor setting", () => {
    expect(Object.keys(HEALTH_INFO).sort()).toEqual([...HEALTH_CHECKS].sort());
    for (const info of Object.values(HEALTH_INFO)) {
      expect(info.label).not.toBe("");
      if (info.ecosystem) expect(ECOSYSTEMS[info.ecosystem].floorKey).toMatch(/^health\w+Floor$/);
    }
  });
});

describe("workflow actions", () => {
  it("reads actions at a version tag and leaves out local, Docker, SHA and branch pins", () => {
    const workflow = [
      "jobs:",
      "  test:",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - uses: 'actions/setup-python@v5.1.0' # pinned",
      "      - name: x",
      "        uses: github/codeql-action/init@v3",
      "      - uses: ./local-action",
      "      - uses: docker://alpine:3",
      "      - uses: owner/thing@0123456789abcdef0123456789abcdef01234567",
      "      - uses: owner/other@main",
      "      # - uses: actions/cache@v2",
      "  call:",
      "    uses: org/workflows/.github/workflows/ci.yml@v1",
    ].join("\n");
    expect(parseUses(workflow)).toEqual([
      { action: "actions/checkout", major: 4 },
      { action: "actions/setup-python", major: 5 },
      { action: "github/codeql-action", major: 3 },
      { action: "org/workflows", major: 1 },
    ]);
  });
});

describe("health checks", () => {
  it("finds a license and a README at the root in any case, and fails without them", () => {
    expect(CHECKS.license(input(facts({ root: ["LICENSE.md"] })))).toMatchObject({
      status: "pass",
      message: "LICENSE.md",
    });
    expect(CHECKS.license(input(facts({ root: ["licence"] })))).toMatchObject({ status: "pass" });
    expect(CHECKS.license(input(facts({ root: ["COPYING"] })))).toMatchObject({ status: "pass" });
    expect(CHECKS.license(input(facts({ root: ["src"] })))).toMatchObject({ status: "fail" });
    expect(CHECKS.readme(input(facts({ root: ["readme.rst"] })))).toEqual({
      status: "pass",
      message: "readme.rst",
      url: "https://github.com/o/r/blob/main/readme.rst",
    });
    expect(CHECKS.readme(input(facts({ root: ["READ.md"] })))).toMatchObject({ status: "fail" });
  });

  it("fails without a workflow", () => {
    expect(CHECKS.ci(input(facts({ workflowCount: 2 })))).toMatchObject({ status: "pass", message: "2 workflows" });
    expect(CHECKS.ci(input(facts()))).toMatchObject({ status: "fail" });
  });

  it("finds Dependabot or Renovate in any of their places, and warns without either", () => {
    const check = (over: Partial<HealthFacts>) => CHECKS["deps-bot"](input(facts(over)));
    expect(check({ github: ["dependabot.yml"] })).toMatchObject({ status: "pass", message: "Dependabot" });
    expect(check({ root: [".renovaterc.json"] })).toMatchObject({ status: "pass", message: "Renovate" });
    expect(check({ github: ["renovate.json5"] })).toEqual({
      status: "pass",
      message: "Renovate",
      url: "https://github.com/o/r/blob/main/.github/renovate.json5",
    });
    expect(check({ node: { name: "x", private: false, engines: null, renovate: true } })).toMatchObject({
      status: "pass",
    });
    expect(check({ root: ["renovate.txt"], github: ["workflows"] })).toMatchObject({ status: "warn" });
  });

  it("compares requires-python with the board", () => {
    const board = {
      python: { floor: "3.10", source: "board" as const, count: 7, of: 9 },
      node: null,
      actions: new Map(),
    };
    const check = (requiresPython: string | null, name: string | null = "p") =>
      CHECKS.python(input(facts({ python: { name, requiresPython } }), { board }));
    expect(check(">=3.10")).toMatchObject({
      status: "pass",
      message: 'requires-python ">=3.10", as the board (7 of 9 repos)',
    });
    expect(check(">=3.9")).toMatchObject({
      status: "warn",
      message: 'requires-python ">=3.9"; the board asks for >=3.10 (7 of 9 repos)',
    });
    expect(check(null)).toMatchObject({ status: "warn", message: "requires-python is not declared" });
    expect(check("<4")).toMatchObject({ status: "warn" });
    expect(CHECKS.python(input(facts()))).toMatchObject({ status: "n/a" });
    // a pyproject.toml with only tool settings is no Python project
    expect(CHECKS.python(input(facts({ python: { name: null, requiresPython: null } })))).toMatchObject({
      status: "n/a",
    });
    // no baseline: nothing to compare with
    expect(CHECKS.python(input(facts({ python: { name: "p", requiresPython: ">=3.9" } })))).toMatchObject({
      status: "n/a",
    });
  });

  it("compares engines.node with a pinned floor, for any package.json", () => {
    const board = {
      python: null,
      node: { floor: "20", source: "pinned" as const, count: 1, of: 2 },
      actions: new Map(),
    };
    const node = (engines: string | null) => ({ name: null, private: true, engines, renovate: false });
    expect(CHECKS.node(input(facts({ node: node(">=20.0.0") }), { board }))).toMatchObject({
      status: "pass",
      message: 'engines.node ">=20.0.0", as the board (pinned in settings)',
    });
    expect(CHECKS.node(input(facts({ node: node("^18") }), { board }))).toMatchObject({ status: "warn" });
    expect(CHECKS.node(input(facts(), { board }))).toMatchObject({ status: "n/a" });
  });

  it("checks releases only for repos that publish a package", () => {
    const library = facts({ python: { name: "lib", requiresPython: null } });
    const app = facts({ node: { name: "app", private: true, engines: null, renovate: false } });
    expect(publishes(library)).toBe(true);
    expect(publishes(app)).toBe(false);
    expect(CHECKS["release-workflow"](input(app))).toMatchObject({ status: "n/a" });
    expect(CHECKS["release-workflow"](input(library))).toMatchObject({ status: "warn" });
    expect(CHECKS["release-workflow"](input({ ...library, releaseMode: "ci-publish" }))).toMatchObject({
      status: "pass",
      message: "CI publishes on a pushed tag",
    });
    expect(CHECKS["release-age"](input(app))).toMatchObject({ status: "n/a" });
    expect(CHECKS["release-age"](input(library))).toMatchObject({ status: "warn", message: "Never tagged" });
    const tagged = (date: string) => CHECKS["release-age"](input(library, { tag: { tag: "v1.2.0", date } }));
    expect(tagged("2026-11-20T00:00:00Z")).toMatchObject({
      status: "pass",
      message: "Last tag v1.2.0 is less than a month old",
    });
    expect(tagged("2026-03-01T00:00:00Z")).toMatchObject({
      status: "warn",
      message: "Last tag v1.2.0 is 9 months old",
    });
    expect(
      CHECKS["release-age"](input(library, { tag: { tag: "v1", date: "2026-03-01T00:00:00Z" }, staleMonths: 12 })),
    ).toMatchObject({
      status: "pass",
    });
  });

  it("warns about actions behind the board's newest major, once per action", () => {
    const board = {
      python: null,
      node: null,
      actions: new Map([
        ["actions/checkout", 5],
        ["actions/setup-node", 4],
      ]),
    };
    const uses = [
      { action: "actions/checkout", major: 4, location: { file: "build.yml", line: 2 } },
      { action: "actions/checkout", major: 3, location: { file: "test.yml", line: 7 } },
      { action: "actions/setup-node", major: 4 },
    ];
    expect(CHECKS.actions(input(facts({ uses }), { board }))).toMatchObject({
      status: "warn",
      message: "actions/checkout@v3 (board uses v5)",
      location: { file: "test.yml", line: 7 },
    });
    const current = [
      { action: "actions/checkout", major: 5 },
      { action: "actions/setup-node", major: 4 },
    ];
    expect(CHECKS.actions(input(facts({ uses: current }), { board }))).toMatchObject({
      status: "pass",
      message: "2 actions, all on the board's newest major",
    });
    expect(CHECKS.actions(input(facts()))).toMatchObject({ status: "n/a" });
  });

  it("warns about a repo where GitHub keeps merged branches", () => {
    const check = CHECKS["branch-cleanup"];
    expect(check(input(facts(), { deletesBranches: true }))).toMatchObject({
      status: "pass",
      url: "https://github.com/o/r/settings",
    });
    expect(check(input(facts(), { deletesBranches: false }))).toMatchObject({ status: "warn" });
    expect(check(input(facts()))).toMatchObject({ status: "n/a" });
    // nothing anyone here can change: archived, or not an admin, whose settings link is a 404
    expect(check(input(facts(), { deletesBranches: false, archived: true }))).toMatchObject({ status: "n/a" });
    expect(check(input(facts(), { deletesBranches: false, canAdminister: false }))).toEqual({
      status: "n/a",
      message: "GitHub keeps merged branches; only an admin of the repo can change that",
    });
    expect(check(input(facts(), { deletesBranches: true, canAdminister: false })).url).toBeUndefined();
  });
});

describe("health summary", () => {
  const health = (...statuses: ("pass" | "warn" | "fail" | "n/a")[]): RepoHealth => ({
    key: "o/r",
    sha: "x",
    fromHead: false,
    ecosystems: [],
    results: statuses.map((status) => ({ id: "license", status, message: status })),
  });

  it("gives the worst outcome and lists what fails before what warns", () => {
    expect(healthSummary(health("warn", "pass", "fail"))).toMatchObject({
      worst: "fail",
      issues: [{ status: "fail" }, { status: "warn" }],
    });
    expect(healthSummary(health("pass", "n/a"))).toEqual({ worst: "pass", issues: [] });
    expect(healthSummary(health("n/a"))).toEqual({ worst: null, issues: [] });
    expect(healthSummary(undefined)).toEqual({ worst: null, issues: [] });
  });

  it("ranks failing above warning above passing, more issues higher, nothing to rank last", () => {
    const rank = (...statuses: ("pass" | "warn" | "fail" | "n/a")[]) => healthRank(healthSummary(health(...statuses)));
    expect(rank("fail") ?? 0).toBeGreaterThan(rank("warn", "warn") ?? 0);
    expect(rank("warn", "warn") ?? 0).toBeGreaterThan(rank("warn") ?? 0);
    expect(rank("warn") ?? 0).toBeGreaterThan(rank("pass") ?? 0);
    expect(rank("n/a")).toBeNull();
  });
});

describe("repoHealth in real repos", () => {
  let root: string;
  const run = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@x", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      stdio: "pipe",
    })
      .toString()
      .trim();
  const clone = (name: string, files: Record<string, string>): LocalRepo => {
    const dir = path.join(root, name);
    execFileSync("git", ["init", "-q", "-b", "main", dir]);
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    }
    run(dir, "add", ".");
    run(dir, "commit", "-qm", "First");
    return { path: dir, name, origin: false, slug: `org/${name}`, worktrees: [], lastCommit: null };
  };

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-health-")));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("reads each clone's default branch, compares it with the others and skips hidden repos", async () => {
    const workflow = "on: push\njobs:\n  t:\n    steps:\n      - uses: actions/checkout@v4\n";
    const good = clone("good", {
      LICENSE: "MIT\n",
      "README.md": "# good\n",
      ".github/workflows/ci.yml": workflow,
      ".github/dependabot.yml": "version: 2\n",
      "pyproject.toml": '[project]\nname = "good"\nrequires-python = ">=3.10"\n',
    });
    // the default branch as last fetched is what is read, not the working tree
    run(good.path, "update-ref", "refs/remotes/origin/main", "HEAD");
    run(good.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    run(good.path, "tag", "v1.0.0");
    const bare = clone("bare", {
      ".github/workflows/ci.yml": workflow.replace("@v4", "@v3"),
      "pyproject.toml": '[project]\nname = "bare"\nrequires-python = ">=3.9"\n',
    });
    const web = clone("web", {
      LICENSE: "MIT\n",
      "README.md": "# web\n",
      "package.json": '{"name":"web","private":true,"engines":{"node":">=20"}}\n',
    });
    const hidden = clone("hidden", { "pyproject.toml": '[project]\nname = "hidden"\nrequires-python = ">=3.9"\n' });
    run(good.path, "rm", "-q", "LICENSE");
    run(good.path, "commit", "-qm", "Drop the license, not fetched");

    const snapshot = { local: [good, bare, web, hidden], remote: {} };
    const config = normaliseConfig({ hidden: ["org/hidden"], healthPythonFloor: ">=3.10" });
    const health = await repoHealth(snapshot, config, NOW);
    expect(health.map((repo) => repo.key)).toEqual(["org/bare", "org/good", "org/web"]);
    const byKey = new Map(health.map((repo) => [repo.key, repo]));
    const outcome = (key: string) =>
      Object.fromEntries((byKey.get(key)?.results ?? []).map((result) => [result.id, result.status]));

    expect(byKey.get("org/good")).toMatchObject({ fromHead: false });
    expect(outcome("org/good")).toEqual({
      license: "pass",
      readme: "pass",
      ci: "pass",
      "deps-bot": "pass",
      python: "pass",
      "release-workflow": "warn",
      "release-age": "pass",
      actions: "pass",
      "branch-cleanup": "n/a",
    });
    expect(byKey.get("org/good")?.results[0]?.url).toBe(
      `https://github.com/org/good/blob/${run(good.path, "rev-parse", "origin/main")}/LICENSE`,
    );

    // no origin/main: read from HEAD, and links point at the commit read
    expect(byKey.get("org/bare")).toMatchObject({ fromHead: true });
    expect(outcome("org/bare")).toEqual({
      license: "fail",
      readme: "fail",
      ci: "pass",
      "deps-bot": "warn",
      python: "warn",
      "release-workflow": "warn",
      "release-age": "warn",
      actions: "warn",
      "branch-cleanup": "n/a",
    });
    const actions = byKey.get("org/bare")?.results.find((result) => result.id === "actions");
    expect(actions?.message).toBe("actions/checkout@v3 (board uses v4)");

    // a Node repo is not held to a Python floor, nor a Python repo to a Node one
    expect(byKey.get("org/good")?.ecosystems).toEqual(["python"]);
    expect(byKey.get("org/web")?.ecosystems).toEqual(["node"]);
    const webChecks = (byKey.get("org/web")?.results ?? []).map((result) => result.id);
    expect(webChecks).toContain("node");
    expect(webChecks).not.toContain("python");

    // a failed read throws rather than passing for a commit with no files
    await expect(readFacts(good.path, "refs/remotes/origin/missing")).rejects.toThrow();

    // checks turned off are left out
    const some = await repoHealth(snapshot, { ...config, healthChecks: ["readme", "license"] }, NOW);
    expect(some[0]?.results.map((result) => result.id)).toEqual(["license", "readme"]);

    const disabled = await repoHealth(snapshot, { ...config, healthChecks: [] }, NOW);
    expect(disabled.map(({ key, results }) => [key, results])).toEqual([
      ["org/bare", []],
      ["org/good", []],
      ["org/web", []],
    ]);
  });

  it("keeps directory checks and proof of publishing when a workflow exceeds the read limit", async () => {
    const library = clone("oversized-workflow", {
      LICENSE: "MIT\n",
      "README.md": "# library\n",
      "pyproject.toml": '[project]\nname = "lib"\nrequires-python = ">=3.10"\n',
      ".github/workflows/large.yml": `on: push\n#${"x".repeat(256 * 1024)}\n`,
      ".github/workflows/publish.yml":
        "on:\n  push:\n    tags: ['v*']\njobs:\n  publish:\n    steps:\n      - run: twine upload dist/*\n",
    });
    run(library.path, "tag", "v1.0.0");
    const snapshot = { local: [library], remote: {} };
    const config = normaliseConfig({
      healthChecks: ["license", "readme", "ci", "python", "actions", "release-workflow", "release-age"],
      healthPythonFloor: "3.10",
    });
    const [health] = await repoHealth(snapshot, config, NOW);
    expect(health?.error).toBeUndefined();
    expect(Object.fromEntries(health!.results.map(({ id, status }) => [id, status]))).toEqual({
      license: "pass",
      readme: "pass",
      ci: "pass",
      python: "pass",
      "release-workflow": "pass",
      "release-age": "pass",
      actions: "unavailable",
    });
    expect(health?.results.find(({ id }) => id === "actions")?.message).toContain(".github/workflows/large.yml");
  });
});

describe("GitHub-only repo health", () => {
  const get = vi.mocked(restGet);
  const sha = "1".repeat(40);
  const remote = (name: string, changes: Partial<RemoteRepo> = {}): RemoteRepo => ({
    slug: `org/${name}`,
    url: `https://github.com/org/${name}`,
    isPrivate: false,
    isArchived: false,
    defaultBranch: "release/main",
    defaultBranchSha: sha,
    defaultBranchChecks: null,
    pulls: [],
    pullCount: 0,
    issues: [],
    issueCount: 0,
    ...changes,
  });

  afterEach(() => get.mockReset());

  it("checks the board's default-branch commit and pins manifest and workflow links to their lines", async () => {
    const files: Record<string, string> = {
      project: '[project]\nname = "lib"\nrequires-python = ">=3.9"\n',
      npm: '{\n  "private": true,\n  "engines": {\n    "node": ">=18"\n  }\n}',
      ci: "jobs:\n  ci:\n    steps:\n      - uses: actions/checkout@v3\n",
      latest: "jobs:\n  ci:\n    steps:\n      - uses: actions/checkout@v4\n",
    };
    get.mockImplementation(async (_cache, url) => {
      const [org, repo, , kind, oid] = url.slice("/repos/".length).split("/");
      expect(org).toBe("org");
      if (kind === "commits" && oid === sha) return { tree: { sha: "root" } };
      if (kind === "trees" && oid === "root") {
        return {
          tree: [
            { path: ".github", type: "tree", sha: "github" },
            ...(repo === "old"
              ? [
                  { path: "pyproject.toml", type: "blob", sha: "project" },
                  { path: "package.json", type: "blob", sha: "npm" },
                ]
              : []),
          ],
        };
      }
      if (kind === "trees" && oid === "github")
        return { tree: [{ path: "workflows", type: "tree", sha: "workflows" }] };
      if (kind === "trees" && oid === "workflows") {
        return { tree: [{ path: "build ci.yml", type: "blob", sha: repo === "old" ? "ci" : "latest" }] };
      }
      if (kind === "blobs" && oid && files[oid]) {
        return { encoding: "base64", content: Buffer.from(files[oid]).toString("base64") };
      }
      throw new Error(`Unexpected GitHub request ${url}`);
    });
    const snapshot = {
      local: [],
      remote: { "org/old": remote("old", { stale: "Refresh failed" }), "org/new": remote("new") },
    };
    const config = normaliseConfig({ healthPythonFloor: "3.10", healthNodeFloor: "20" });
    const report = (await repoHealth(snapshot, config, NOW)).find(({ key }) => key === "org/old");
    expect(report).toMatchObject({ sha, ref: "release/main", source: "github", stale: expect.any(String) });
    const link = (file: string, line: number) => `https://github.com/org/old/blob/${sha}/${file}#L${line}`;
    expect(report?.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "python", status: "warn", url: link("pyproject.toml", 3) }),
        expect.objectContaining({ id: "node", status: "warn", url: link("package.json", 4) }),
        expect.objectContaining({
          id: "actions",
          status: "warn",
          location: { file: ".github/workflows/build ci.yml", line: 4 },
          url: link(".github/workflows/build%20ci.yml", 4),
        }),
        expect.objectContaining({ id: "release-age", status: "unavailable" }),
        expect.objectContaining({ id: "branch-cleanup", status: "unavailable" }),
      ]),
    );
    get.mockClear();
    await repoHealth(snapshot, config, NOW);
    expect(get).not.toHaveBeenCalled();
  });

  it("isolates inaccessible and truncated trees from a repo with a complete empty tree", async () => {
    get.mockImplementation(async (_cache, url) => {
      if (url.startsWith("/repos/org/denied/")) throw new Error("GitHub responded 403 Forbidden");
      if (url.endsWith(`/commits/${sha}`)) return { tree: { sha: "root" } };
      return { tree: [], truncated: url.startsWith("/repos/org/truncated/") };
    });
    const snapshot = {
      local: [],
      remote: {
        "org/denied": remote("denied"),
        "org/empty": remote("empty"),
        "org/truncated": remote("truncated"),
        "org/no-tip": remote("no-tip", { defaultBranchSha: null }),
        "org/hidden": remote("hidden"),
      },
    };
    const config = normaliseConfig({ hidden: ["org/hidden"], healthChecks: ["license"] });
    expect(await repoHealth(snapshot, config, NOW)).toMatchObject([
      { key: "org/denied", error: "GitHub responded 403 Forbidden", results: [] },
      { key: "org/empty", results: [{ id: "license", status: "fail" }] },
      { key: "org/no-tip", error: expect.any(String), results: [] },
      { key: "org/truncated", error: "GitHub did not return the complete directory.", results: [] },
    ]);
    expect(get.mock.calls.some(([, url]) => url.includes("/org/hidden/") || url.includes("/org/no-tip/"))).toBe(false);
  });

  it("ignores directories with names reserved for health check files", async () => {
    get.mockImplementation(async (_cache, url) => {
      if (url.endsWith(`/commits/${sha}`)) return { tree: { sha: "root" } };
      if (url.endsWith("/trees/root")) {
        return { tree: ["LICENSE", "README.md", ".github"].map((path) => ({ path, type: "tree", sha: path })) };
      }
      return { tree: [{ path: "dependabot.yml", type: "tree", sha: "deps" }] };
    });
    const snapshot = { local: [], remote: { "org/dirs": remote("dirs") } };
    const config = normaliseConfig({ healthChecks: ["license", "readme", "deps-bot"] });
    expect(await repoHealth(snapshot, config, NOW)).toMatchObject([
      {
        results: [
          { id: "license", status: "fail" },
          { id: "readme", status: "fail" },
          { id: "deps-bot", status: "warn" },
        ],
      },
    ]);
  });

  it("keeps root findings when the workflows directory cannot be read", async () => {
    vi.useFakeTimers();
    const releaseTree = Promise.withResolvers<void>();
    get.mockImplementation(async (_cache, url) => {
      if (url.endsWith(`/commits/${sha}`)) return { tree: { sha: "root" } };
      if (url.endsWith("/trees/root")) return { tree: [{ path: ".github", type: "tree", sha: "github" }] };
      if (url.endsWith("/trees/github")) return { tree: [{ path: "workflows", type: "tree", sha: "workflows" }] };
      await releaseTree.promise;
      throw new Error("GitHub did not return the complete directory.");
    });
    const snapshot = { local: [], remote: { "org/slow-tree": remote("slow-tree") } };
    const config = normaliseConfig({ healthChecks: ["license", "ci", "actions"] });
    const report = repoHealth(snapshot, config, NOW);
    try {
      await vi.advanceTimersByTimeAsync(90_000);
      expect(await report).toMatchObject([
        {
          results: [
            { id: "license", status: "fail" },
            { id: "ci", status: "unavailable" },
            { id: "actions", status: "unavailable" },
          ],
        },
      ]);
    } finally {
      releaseTree.resolve();
      vi.useRealTimers();
    }
  });

  it("skips directory reads when enabled checks only use the root", async () => {
    get.mockImplementation(async (_cache, url) => {
      if (url.endsWith(`/commits/${sha}`)) return { tree: { sha: "root" } };
      if (url.endsWith("/trees/root")) return { tree: [{ path: ".github", type: "tree", sha: "github" }] };
      throw new Error("GitHub did not return the complete directory.");
    });
    const snapshot = { local: [], remote: { "org/root-only": remote("root-only") } };
    const config = normaliseConfig({ healthChecks: ["license"] });
    expect(await repoHealth(snapshot, config, NOW)).toMatchObject([{ results: [{ id: "license", status: "fail" }] }]);
    expect(get.mock.calls.map(([, url]) => url.split("/").at(-1))).toEqual([sha, "root"]);
  });

  it("bounds workflow downloads across repos and skips them for checks based on directory entries", async () => {
    const files = Array.from({ length: 12 }, (_, index) => ({
      path: `ci-${index}.yml`,
      type: "blob",
      sha: `ci-${index}`,
    }));
    const releaseBlobs = Promise.withResolvers<void>();
    const blob = { encoding: "base64", content: Buffer.from("- uses: actions/checkout@v4\n").toString("base64") };
    let downloads = 0;
    let holdBlobs = false;
    get.mockImplementation(async (_cache, url) => {
      if (url.includes("/rules/branches/")) return [];
      if (url.endsWith(`/commits/${sha}`)) return { tree: { sha: "root" } };
      if (url.endsWith("/trees/root")) return { tree: [{ path: ".github", type: "tree", sha: "github" }] };
      if (url.endsWith("/trees/github")) return { tree: [{ path: "workflows", type: "tree", sha: "workflows" }] };
      if (url.endsWith("/trees/workflows")) return { tree: files };
      if (url.includes("/blobs/")) {
        downloads++;
        if (holdBlobs) await releaseBlobs.promise;
        return blob;
      }
      throw new Error(`Unexpected GitHub request ${url}`);
    });
    const snapshot = {
      local: [],
      remote: { "org/build-a": remote("build-a"), "org/build-b": remote("build-b") },
    };
    const treeChecks = await repoHealth(snapshot, normaliseConfig({ healthChecks: ["ci"] }), NOW);
    expect(treeChecks.map(({ results }) => results[0]?.status)).toEqual(["pass", "pass"]);
    expect(downloads).toBe(0);

    holdBlobs = true;
    const report = repoHealth(snapshot, normaliseConfig({ healthChecks: ["actions"] }), NOW);
    try {
      await vi.waitFor(() => expect(downloads).toBe(4));
      await expect(healthBranchRules("org/other", "main")).resolves.toEqual({ branch: "main", rules: [] });
      expect(downloads).toBe(4);
    } finally {
      releaseBlobs.resolve();
      await report;
    }
    expect(downloads).toBe(24);
    expect((await report).map(({ results }) => results[0]?.status)).toEqual(["pass", "pass"]);
  });

  it("returns completed checks by the GitHub deadline and stops queued workflow downloads", async () => {
    vi.useFakeTimers();
    const releaseBlobs = Promise.withResolvers<void>();
    const activeSignals: AbortSignal[] = [];
    const license = { path: "LICENSE", type: "blob", sha: "license" };
    const workflowFiles = Array.from({ length: 24 }, (_, index) => ({
      path: `ci-${index}.yml`,
      type: "blob",
      sha: `ci-${index}`,
    }));
    get.mockImplementation(async (_cache, url, signal) => {
      if (url.endsWith(`/commits/${sha}`)) return { tree: { sha: "root" } };
      if (url.endsWith("/trees/root")) {
        return {
          tree: url.includes("/slow/") ? [license, { path: ".github", type: "tree", sha: "github" }] : [license],
        };
      }
      if (url.endsWith("/trees/github")) return { tree: [{ path: "workflows", type: "tree", sha: "workflows" }] };
      if (url.endsWith("/trees/workflows")) return { tree: workflowFiles };
      if (url.includes("/blobs/") && signal) {
        activeSignals.push(signal);
        // Simulate a read that has not settled even after cancellation is requested.
        await releaseBlobs.promise;
        signal.throwIfAborted();
      }
      throw new Error(`Unexpected GitHub request ${url}`);
    });
    const snapshot = { local: [], remote: { "org/fast": remote("fast"), "org/slow": remote("slow") } };
    const config = normaliseConfig({ healthChecks: ["license", "ci", "actions"] });
    let result: RepoHealth[] | undefined;
    const report = repoHealth(snapshot, config, NOW).then((health) => {
      result = health;
    });
    try {
      await vi.advanceTimersByTimeAsync(89_999);
      expect(activeSignals).toHaveLength(4);
      expect(result).toBeUndefined();

      await vi.advanceTimersByTimeAsync(1);
      expect(result).toMatchObject([
        {
          key: "org/fast",
          results: [
            { id: "license", status: "pass" },
            { id: "ci", status: "fail" },
            { id: "actions", status: "n/a" },
          ],
        },
        {
          key: "org/slow",
          results: [
            { id: "license", status: "pass" },
            { id: "ci", status: "pass" },
            { id: "actions", status: "unavailable", message: "GitHub reads timed out during the health audit." },
          ],
        },
      ]);
      expect(activeSignals.every((signal) => signal.aborted)).toBe(true);
      releaseBlobs.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(activeSignals).toHaveLength(4);
    } finally {
      releaseBlobs.resolve();
      vi.useRealTimers();
      await report;
    }
  });

  it("retries an unreadable manifest and preserves outcomes based on known files", async () => {
    let denied = true;
    get.mockImplementation(async (_cache, url) => {
      if (url.endsWith(`/commits/${sha}`)) return { tree: { sha: "root" } };
      if (url.endsWith("/trees/root"))
        return {
          tree: [
            { path: "LICENSE", type: "blob", sha: "license" },
            { path: "package.json", type: "blob", sha: "manifest" },
          ],
        };
      if (url.endsWith("/blobs/manifest")) {
        if (denied) throw new Error("GitHub responded 403 Forbidden");
        const manifest = '{"name":"lib","renovate":{},"engines":{"node":">=20"}}';
        return { encoding: "base64", content: Buffer.from(manifest).toString("base64") };
      }
      throw new Error(`Unexpected GitHub request ${url}`);
    });
    const snapshot = { local: [], remote: { "org/retry": remote("retry") } };
    const config = normaliseConfig({
      healthChecks: ["license", "deps-bot", "node", "release-workflow"],
      healthNodeFloor: "20",
    });
    const outcomes = async () => {
      const [health] = await repoHealth(snapshot, config, NOW);
      expect(health?.error).toBeUndefined();
      return Object.fromEntries(health!.results.map(({ id, status }) => [id, status]));
    };
    expect(await outcomes()).toEqual({
      license: "pass",
      "deps-bot": "unavailable",
      node: "unavailable",
      "release-workflow": "unavailable",
    });
    denied = false;
    expect(await outcomes()).toEqual({ license: "pass", "deps-bot": "pass", node: "pass", "release-workflow": "warn" });
  });

  it("reads effective rules for a branch and keeps denied reads distinct from empty rulesets", async () => {
    get
      .mockResolvedValueOnce([
        {
          type: "required_status_checks",
          ruleset_id: 1,
          ruleset_source: "org",
          parameters: { required_status_checks: [{ context: "tests" }] },
        },
        {
          type: "pull_request",
          ruleset_id: 2,
          ruleset_source: "org/repo",
          parameters: { required_approving_review_count: 2 },
        },
      ])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("GitHub responded 403 Forbidden"));
    await expect(healthBranchRules("org/repo", "release/main")).resolves.toEqual({
      branch: "release/main",
      rules: [
        { type: "required_status_checks", rulesetId: 1, source: "org", checks: ["tests"] },
        { type: "pull_request", rulesetId: 2, source: "org/repo", approvals: 2 },
      ],
    });
    expect(get).toHaveBeenNthCalledWith(1, null, "/repos/org/repo/rules/branches/release%2Fmain?per_page=100&page=1");
    await expect(healthBranchRules("org/repo", "release/main")).resolves.toEqual({ branch: "release/main", rules: [] });
    await expect(healthBranchRules("org/denied", "release/main")).rejects.toThrow("403 Forbidden");
  });
});
