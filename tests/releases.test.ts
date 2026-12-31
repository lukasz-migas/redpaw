import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppEnv } from "../src/server/app.ts";
import {
  linkRepos,
  type Manifest,
  matchChecks,
  parseCount,
  parsePyproject,
  parseRequirement,
  parseWorkflow,
  readManifest,
  releaseMode,
  releaseOrder,
  releaseState,
  releaseTrain,
} from "../src/server/releases.ts";
import { releaseRoutes } from "../src/server/routes/releases.ts";
import type { RouteContext } from "../src/server/routes/shared.ts";
import { driftRoutes } from "../src/server/routes/versionDrift.ts";
import { versionDrift } from "../src/server/versionDrift.ts";
import {
  changelog,
  matchesTagFilter,
  newReleaseUrl,
  nextTag,
  parseConventional,
  tagRefusal,
  tagRunsUrl,
} from "../src/shared/releases.ts";
import type { LocalRepo, ReleaseRepo, RemoteRepo, Snapshot, WorktreeState } from "../src/shared/types.ts";
import { admitsRelease, type DriftBoard, stableTagVersion } from "../src/shared/versionDrift.ts";

const PYPROJECT = `
[build-system]
requires = ["hatchling"]  # not a dependency

[project]
name = "imspy_multi"
version = "0.4.0"
description = "Many datasets # at once"
dependencies = [
  "PySPA>=0.3.1",   # the core format
  'numpy',
  "koyo[extra] (>=1.2) ; python_version > '3.9'",
]

[project.optional-dependencies]
qt = ["qtextra>=0.2"]
dev = [
  "pytest",
]

[tool.something]
dependencies = ["not-this-one"]
`;

describe("reading manifests", () => {
  it("reads the project name, version, required dependencies and optional extras of a pyproject.toml", () => {
    expect(parsePyproject(PYPROJECT)).toEqual({
      name: "imspy_multi",
      version: "0.4.0",
      requiresPython: null,
      requiresPythonLine: null,
      dependencies: ["PySPA>=0.3.1", "numpy", "koyo[extra] (>=1.2) ; python_version > '3.9'"],
      optional: ["qtextra>=0.2", "pytest"],
    });
  });

  it("splits a requirement into its name and version constraint", () => {
    expect(parseRequirement("PySPA>=0.3.1")).toEqual({ name: "PySPA", spec: ">=0.3.1" });
    expect(parseRequirement("koyo[extra] (>=1.2) ; python_version > '3.9'")).toEqual({ name: "koyo", spec: ">=1.2" });
    expect(parseRequirement("pkg @ https://x/y.whl")).toEqual({ name: "pkg", spec: "" });
    expect(parseRequirement("  ")).toBeNull();
  });

  it("normalises Python names and reads package.json without its dev dependencies", () => {
    const manifest = readManifest(
      "k",
      PYPROJECT,
      JSON.stringify({
        name: "@org/ui",
        version: "1.0.0",
        dependencies: { React: "^19" },
        peerDependencies: { host: "*", shell: "*" },
        peerDependenciesMeta: { host: { optional: true } },
        optionalDependencies: { fsevents: "2" },
        devDependencies: { vitest: "1" },
      }),
    );
    expect(manifest.packages).toEqual([
      { ecosystem: "python", name: "imspy_multi", version: "0.4.0" },
      { ecosystem: "npm", name: "@org/ui", version: "1.0.0" },
    ]);
    expect(manifest.requires.map((requirement) => [requirement.name, requirement.optional])).toEqual([
      ["pyspa", false],
      ["numpy", false],
      ["koyo", false],
      ["qtextra", true],
      ["pytest", true],
      ["react", false],
      ["host", true],
      ["shell", false],
      ["fsevents", true],
    ]);
    expect(readManifest("k", null, "not json").packages).toEqual([]);
  });
});

describe("the dependency graph", () => {
  const list = (items: string[]) => items.map((item) => `"${item}"`).join(", ");
  const manifest = (key: string, name: string, requires: string[] = [], extras: string[] = []): Manifest =>
    readManifest(
      key,
      `[project]\nname = "${name}"\ndependencies = [${list(requires)}]\n` +
        `[project.optional-dependencies]\nextra = [${list(extras)}]\n`,
      null,
    );
  const names = (keys: string[]) => new Map(keys.map((key) => [key, key]));

  it("links repos by the packages they ask for, one link per upstream repo", () => {
    const needs = linkRepos([
      manifest("core", "py-spa"),
      manifest("multi", "imspy-multi", ["PY_SPA>=0.3", "py.spa[x]", "numpy"]),
      manifest("app", "app", ["imspy-multi", "py-spa"]),
    ]);
    expect(needs.get("core")).toEqual([]);
    expect(needs.get("multi")).toEqual([{ key: "core", name: "py-spa", spec: ">=0.3", optional: false }]);
    expect(needs.get("app")?.map((link) => link.key)).toEqual(["multi", "core"]);
  });

  it("marks a link optional only when every package of it is asked for by an extra", () => {
    const needs = linkRepos([
      manifest("core", "core"),
      manifest("viz", "viz"),
      manifest("app", "app", ["core"], ["core[gui]", "viz>=1"]),
    ]);
    expect(needs.get("app")).toEqual([
      { key: "core", name: "core", spec: "", optional: false },
      { key: "viz", name: "viz", spec: ">=1", optional: true },
    ]);
  });

  it("orders upstream first, then by name, with cycles last and the repos needing them after", () => {
    const needs = linkRepos([
      manifest("app", "app", ["multi", "core"]),
      manifest("multi", "multi", ["core"]),
      manifest("core", "core"),
      manifest("alone", "alone"),
      manifest("a", "a", ["y"]),
      manifest("x", "x", ["y"]),
      manifest("y", "y", ["z"]),
      manifest("z", "z", ["x"]),
    ]);
    const { order, cycles } = releaseOrder(names(["app", "multi", "core", "alone", "a", "x", "y", "z"]), needs);
    expect(order).toEqual(["alone", "core", "multi", "app", "x", "y", "z", "a"]);
    expect(Object.fromEntries(cycles)).toEqual({
      x: ["x", "y", "z", "x"],
      y: ["y", "z", "x", "y"],
      z: ["z", "x", "y", "z"],
    });
  });

  it("puts a cycle after what it needs outside itself, and other cycles in dependency order", () => {
    // x <-> y, y needs n, n needs p, p <-> q
    const chained = linkRepos([
      manifest("x", "x", ["y"]),
      manifest("y", "y", ["x", "n"]),
      manifest("n", "n", ["p"]),
      manifest("p", "p", ["q"]),
      manifest("q", "q", ["p"]),
    ]);
    const first = releaseOrder(names(["x", "y", "n", "p", "q"]), chained);
    expect(first.order).toEqual(["p", "q", "n", "x", "y"]);
    expect(Object.fromEntries(first.cycles)).toEqual({
      p: ["p", "q", "p"],
      q: ["q", "p", "q"],
      x: ["x", "y", "x"],
      y: ["y", "x", "y"],
    });

    // a <-> b, c <-> d, c needs a
    const two = linkRepos([
      manifest("a", "a", ["b"]),
      manifest("b", "b", ["a"]),
      manifest("c", "c", ["d", "a"]),
      manifest("d", "d", ["c"]),
    ]);
    expect(releaseOrder(names(["c", "d", "a", "b"]), two).order).toEqual(["a", "b", "c", "d"]);
  });

  it("ignores links to repos it was not given", () => {
    const needs = new Map([["a", [{ key: "ghost", name: "ghost", spec: "", optional: false }]]]);
    expect(releaseOrder(names(["a"]), needs)).toEqual({ order: ["a"], cycles: new Map() });
  });

  it("orders by required links only, so an optional extra makes no cycle", () => {
    const needs = linkRepos([manifest("core", "core", [], ["plugin"]), manifest("plugin", "plugin", ["core"])]);
    const { order, cycles } = releaseOrder(names(["plugin", "core"]), needs);
    expect(order).toEqual(["core", "plugin"]);
    expect(cycles.size).toBe(0);
  });

  it("is ready with commits and green CI, blocked behind an unreleased upstream, failing first", () => {
    expect(releaseState(0, "FAILURE", true)).toBe("released");
    expect(releaseState(3, "SUCCESS", false)).toBe("ready");
    expect(releaseState(3, "SUCCESS", true)).toBe("blocked");
    expect(releaseState(3, "FAILURE", true)).toBe("failing");
    expect(releaseState(3, "PENDING", false)).toBe("pending");
  });

  it("is unknown for a commit GitHub has not reported or a different one, ready without any CI", () => {
    expect(releaseState(3, null, false, "same")).toBe("ready");
    expect(releaseState(3, null, false, "unreported")).toBe("unknown");
    expect(releaseState(0, null, false, "unreported")).toBe("released");
    expect(releaseState(0, "SUCCESS", false, "stale")).toBe("unknown");
    expect(releaseState(3, "SUCCESS", true, "unreported")).toBe("blocked");
  });
});

describe("matching checks to the commit", () => {
  const sha = "a".repeat(40);
  const other = "b".repeat(40);

  it("uses GitHub's checks only for the exact commit the clone is at", () => {
    expect(matchChecks(sha, { sha, checks: "SUCCESS" })).toEqual({ checks: "SUCCESS", match: "same" });
    expect(matchChecks(sha, { sha: other, checks: "SUCCESS" })).toEqual({
      checks: null,
      match: "stale",
      note: "The clone is at aaaaaaa, GitHub's default branch at bbbbbbb; fetch to compare",
    });
  });

  it("says why the commits differ: a fetch, a GitHub poll, diverged history or HEAD", () => {
    const remote = { sha: other, checks: "SUCCESS" as const };
    expect(matchChecks(sha, remote, "ahead").note).toContain("the next poll reports checks for aaaaaaa");
    expect(matchChecks(sha, remote, "apart").note).toContain("neither contains the other");
    expect(matchChecks(sha, remote, "head").note).toContain("HEAD (aaaaaaa) is assessed");
  });

  it("knows no checks without GitHub's commit, and notes a commit with no checks at all", () => {
    expect(matchChecks(sha, null)).toMatchObject({ checks: null, match: "unreported" });
    expect(matchChecks(sha, { sha: null, checks: "SUCCESS" })).toMatchObject({ checks: null, match: "unreported" });
    expect(matchChecks(sha, { sha, checks: null })).toEqual({
      checks: null,
      match: "same",
      note: "No checks reported for aaaaaaa",
    });
  });

  it("never calls a repo released or ready when its history or its CI could not be read", () => {
    expect(releaseState(null, "SUCCESS", false)).toBe("unknown");
    expect(releaseState(null, "SUCCESS", true)).toBe("unknown");
    expect(releaseState(3, null, false, "unreported")).toBe("unknown");
    expect(releaseState(3, null, true, "unreported")).toBe("blocked");
    // nothing to release needs no CI
    expect(releaseState(0, null, false, "unreported")).toBe("released");
  });

  it("reads a commit count, and refuses output that is not one rather than counting nothing", () => {
    expect(parseCount("12\n")).toBe(12);
    expect(parseCount("0")).toBe(0);
    expect(() => parseCount("")).toThrow("did not print a commit count");
    expect(() => parseCount("fatal: bad revision")).toThrow("did not print a commit count");
  });
});

describe("release drafts", () => {
  const commits = (subjects: string[]) => subjects.map((subject, index) => ({ sha: `${index}`.repeat(8), subject }));

  it("groups conventional commits, oldest first, and lists other subjects plainly", () => {
    expect(parseConventional("feat(ui)!: new look")).toEqual({
      type: "feat",
      scope: "ui",
      breaking: true,
      text: "new look",
    });
    // newest first, as git log lists them
    expect(changelog(commits(["fix: crash", "Update readme", "feat(io): read imzML", "fix(io): path"]))).toBe(
      [
        "## Features",
        "",
        "- **io:** read imzML (2222222)",
        "",
        "## Fixes",
        "",
        "- **io:** path (3333333)",
        "- crash (0000000)",
        "",
        "## Other",
        "",
        "- Update readme (1111111)",
      ].join("\n"),
    );
    expect(changelog(commits(["Second", "First", "chore: x"]))).toBe(
      "- chore: x (2222222)\n- First (1111111)\n- Second (0000000)",
    );
  });

  it("suggests the manifest version when newer, else bumps the tag by what the commits say", () => {
    expect(nextTag("v1.2.3", ["fix: a"], "1.2.3")).toBe("v1.2.4");
    expect(nextTag("v1.2.3", ["feat: a", "fix: b"], null)).toBe("v1.3.0");
    expect(nextTag("v1.2.3", ["feat!: a"], null)).toBe("v2.0.0");
    expect(nextTag("0.4.1", ["feat!: a"], null)).toBe("0.5.0");
    expect(nextTag("v0.4.1", ["Plain"], "0.6.0")).toBe("v0.6.0");
    expect(nextTag(null, [], null)).toBe("v0.1.0");
    expect(nextTag(null, [], "2.0.0")).toBe("v2.0.0");
  });

  it("opens GitHub's new release page with the draft", () => {
    const url = new URL(newReleaseUrl("org/app", "v1.0.0", "main", "## Fixes\n- a & b"));
    expect(url.pathname).toBe("/org/app/releases/new");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      tag: "v1.0.0",
      target: "main",
      title: "v1.0.0",
      body: "## Fixes\n- a & b",
    });
  });
});

/** A workflow like most on the board: tests on main, and on a v* tag publishes and makes the release. */
const CI_RELEASE = `
name: CI
on:
  push:
    branches:
      - main
    tags:
      - "v*" # Push events to matching v*, i.e. v1.0
  pull_request:
  workflow_dispatch:

jobs:
  deploy:
    if: success() && startsWith(github.ref, 'refs/tags/')
    steps:
      - run: twine upload dist/*
      - uses: softprops/action-gh-release@v3
        with:
          generate_release_notes: true
`;

describe("how a repo releases", () => {
  it("reads the tags a workflow runs on, and whether it makes a release or publishes", () => {
    expect(parseWorkflow(CI_RELEASE)).toEqual({ tags: ["v*"], release: true, publish: true, calls: [] });
    // a list at the same indent as its key, a flow list, and quoted keys
    expect(parseWorkflow("\"on\":\n  push:\n    tags:\n    - v*\n    - 'release-*'\n").tags).toEqual([
      "v*",
      "release-*",
    ]);
    expect(parseWorkflow("on:\n  push:\n    tags: [v*, 'x*']\n").tags).toEqual(["v*", "x*"]);
    // a flow list over several lines, in the trigger only
    expect(parseWorkflow('on:\n  push:\n    tags: [\n      "v*",\n      "x*"\n    ]\n').tags).toEqual(["v*", "x*"]);
    expect(parseWorkflow("on: [\n  push\n]\n").tags).toEqual(["**"]);
    const run = 'jobs:\n  x:\n    steps:\n      - run: echo [\non:\n  push:\n    tags: ["v*"]\n';
    expect(parseWorkflow(run).tags).toEqual(["v*"]);
  });

  it("knows a push with no filter runs on every tag, and one with only branches on none", () => {
    expect(parseWorkflow("on: push\n").tags).toEqual(["**"]);
    expect(parseWorkflow("on: [push, pull_request]\n").tags).toEqual(["**"]);
    expect(parseWorkflow("on:\n  - pull_request\n  - push\n").tags).toEqual(["**"]);
    expect(parseWorkflow("on:\n  push:\n  pull_request:\n").tags).toEqual(["**"]);
    expect(parseWorkflow("on:\n  push:\n    branches: [main]\n").tags).toBeNull();
    expect(parseWorkflow("on:\n  push:\n    tags-ignore:\n      - 'nightly*'\n").tags).toEqual(["**", "!nightly*"]);
    expect(parseWorkflow("on:\n  pull_request:\n  workflow_dispatch:\n").tags).toBeNull();
    expect(parseWorkflow("on: workflow_dispatch\n").tags).toBeNull();
  });

  it("ignores commented-out steps and triggers", () => {
    const commented =
      "on:\n  push:\n    tags:\n#      - 'v*'\n      - 'x*'\n#  - uses: pypa/gh-action-pypi-publish@master\n";
    expect(parseWorkflow(commented)).toEqual({ tags: ["x*"], release: false, publish: false, calls: [] });
    expect(parseWorkflow("on: push # not on tags? it is\nrun: echo '#gh release create'\n").release).toBe(true);
  });

  it("is ci-release, ci-publish or manual by the workflows that run on a tag", () => {
    const publish = "on:\n  push:\n    tags: ['v*']\njobs:\n  x:\n    steps:\n      - run: uv publish\n";
    const releaseOnDispatch = "on: workflow_dispatch\njobs:\n  x:\n    steps:\n      - run: gh release create v1\n";
    const files = (...texts: string[]) => texts.map((text, index) => ({ name: `w${index}.yml`, text }));
    expect(releaseMode(files(CI_RELEASE, publish))).toEqual({ mode: "ci-release", tagFilters: [["v*"]] });
    expect(releaseMode(files(publish, releaseOnDispatch))).toEqual({ mode: "ci-publish", tagFilters: [["v*"]] });
    expect(releaseMode(files(releaseOnDispatch))).toEqual({ mode: "manual", tagFilters: [] });
    expect(releaseMode([])).toEqual({ mode: "manual", tagFilters: [] });
  });

  it("follows the reusable workflows a tag workflow calls, and stops at a loop", () => {
    const caller = "on:\n  push:\n    tags: ['v*']\njobs:\n  release:\n    uses: ./.github/workflows/release.yml\n";
    const callee =
      "on: workflow_call\njobs:\n  x:\n    uses: './.github/workflows/ci.yml'\n    steps:\n      - uses: softprops/action-gh-release@v3\n";
    expect(parseWorkflow(caller).calls).toEqual(["release.yml"]);
    const workflows = [
      { name: "ci.yml", text: caller },
      { name: "release.yml", text: callee },
    ];
    expect(releaseMode(workflows)).toEqual({ mode: "ci-release", tagFilters: [["v*"]] });
    expect(releaseMode([{ name: "ci.yml", text: caller }])).toEqual({ mode: "manual", tagFilters: [] });
  });

  it("matches tags as GitHub's filters do", () => {
    expect(matchesTagFilter("v1.2.0", ["v*"])).toBe(true);
    expect(matchesTagFilter("1.2.0", ["v*"])).toBe(false);
    expect(matchesTagFilter("v1/beta", ["v*"])).toBe(false);
    expect(matchesTagFilter("v1/beta", ["v**"])).toBe(true);
    expect(matchesTagFilter("v1.2.0", ["v[0-9]+.[0-9]+.[0-9]+"])).toBe(true);
    expect(matchesTagFilter("v1.2.0rc1", ["v[0-9]+.[0-9]+.[0-9]+"])).toBe(false);
    expect(matchesTagFilter("v1.0-rc1", ["v*", "!v*-rc*"])).toBe(false);
    expect(matchesTagFilter("nightly-1", ["**", "!nightly*"])).toBe(false);
    // "?" and "+" after a wildcard apply to all of it
    expect(matchesTagFilter("v1.0.0", ["v*+"])).toBe(true);
    expect(matchesTagFilter("v1/0", ["v**+"])).toBe(true);
    expect(matchesTagFilter("v", ["v*?"])).toBe(true);
    expect(matchesTagFilter("v1", ["?v"])).toBe(false); // not a pattern git or GitHub can use
    expect(matchesTagFilter("v1", [])).toBe(false);
  });

  it("allows a tag only for a ready repo still at the commit, and one a release workflow runs on", () => {
    const ready = {
      name: "core",
      state: "ready",
      sha: "a".repeat(40),
      defaultBranch: "main",
      mode: "ci-release",
      tagFilters: [["v*"]],
    } as ReleaseRepo;
    expect(tagRefusal(ready, "v1.0.0")).toBeNull();
    expect(tagRefusal(ready, "v1.0.0", "a".repeat(40))).toBeNull();
    expect(tagRefusal(ready, "v1.0.0", "b".repeat(40))).toContain("main has moved");
    expect(tagRefusal({ ...ready, state: "pending" }, "v1.0.0")).toBe("core is not ready to release");
    expect(tagRefusal(ready, "1.0.0")).toBe("No release workflow runs on 1.0.0; they run on v*");
    expect(tagRefusal(ready, "v1 0")).toBe("Give a tag without spaces");
    expect(tagRefusal(ready, "")).toBe("Give a tag");
    expect(tagRefusal({ ...ready, mode: "manual", tagFilters: [] }, "1.0.0")).toBeNull();
  });

  it("links to the workflow runs of a tag", () => {
    expect(tagRunsUrl("org/core", "v1.0.0")).toBe("https://github.com/org/core/actions?query=branch%3Av1.0.0");
  });
});

describe("version drift ranges", () => {
  it("only uses a package-scoped tag for that package", () => {
    expect(stableTagVersion("@org/core@2.0.0", "npm", "@org/core", true)).toBe("2.0.0");
    expect(stableTagVersion("@org/other@2.0.0", "npm", "@org/core", true)).toBeNull();
    expect(stableTagVersion("v2.0.0+build_no", "npm")).toBeNull();
  });

  it.each([
    ["python", ">=0.3", "0.9", true],
    ["python", ">=0.3,<0.9", "0.9", false],
    ["python", "!=0.9", "0.9", false],
    ["python", "==0.9.*", "0.9", true],
    ["python", "~=0.8.1", "0.9", false],
    ["python", "~=0.8", "0.9", true],
    ["python", ">0.9", "0.9.post1", false],
    ["python", ">=0.9.post2", "0.9.post10", true],
    ["python", ">=1!0.3", "0.9", null],
    ["python", ">=1,", "0.9", false],
    ["npm", "^0.8.1", "0.9.0", false],
    ["npm", "^0.8.1 || ~0.9", "0.9.0", true],
    ["npm", ">=0.8 <0.9", "0.9.0", false],
    ["npm", "0.8 - 0.9", "0.9.4", true],
    ["npm", "0.9.x", "0.9.4", true],
    ["npm", "^0.0.2", "0.0.3", false],
    ["npm", "<=1.x", "1.9.0", true],
    ["npm", ">=1.0.0-rc.1", "1.0.0", true],
    ["npm", "workspace:*", "0.9.0", null],
    ["npm", "~>1.2", "2.0.0", false],
    ["npm", "~>1.2", "1.2.3", true],
    ["npm", "1.2.3-beta_0", "2.0.0", null],
    ["npm", "1.2.3-00", "2.0.0", null],
  ] as const)("checks %s range %s against %s", (ecosystem, spec, target, expected) => {
    expect(admitsRelease(spec, ecosystem, target)).toBe(expected);
  });
});

describe("releaseTrain in real repos", () => {
  let root: string;
  const run = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@x", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      stdio: "pipe",
    })
      .toString()
      .trim();
  const clone = (name: string, pyproject: string): LocalRepo => {
    const dir = path.join(root, name);
    execFileSync("git", ["init", "-q", "-b", "main", dir]);
    writeFileSync(path.join(dir, "pyproject.toml"), pyproject);
    run(dir, "add", ".");
    run(dir, "commit", "-qm", "First");
    return { path: dir, name, origin: false, slug: `org/${name}`, worktrees: [], lastCommit: null };
  };

  /** Stand in for a GitHub poll that saw green checks on the clone's current commit. */
  /** Stand in for a fetch: origin's default branch in the clone moves to its HEAD. */
  const fetched = (repo: LocalRepo) => run(repo.path, "update-ref", "refs/remotes/origin/main", "HEAD");
  const green = (repo: LocalRepo) => {
    const slug = `org/${repo.name}`;
    fetched(repo);
    remote[slug] = {
      slug,
      url: `https://github.com/${slug}`,
      isPrivate: false,
      isArchived: false,
      defaultBranch: "main",
      defaultBranchSha: run(repo.path, "rev-parse", "HEAD"),
      defaultBranchChecks: "SUCCESS",
      pulls: [],
      pullCount: 0,
      issues: [],
      issueCount: 0,
    };
  };
  let remote: Record<string, RemoteRepo>;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-releases-")));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("reports all blocking declarations and resumes verification against the selected tag", async () => {
    const core = clone("drift-core", '[project]\nname = "Drift_Core"\n');
    const app = clone(
      "drift-app",
      `[project]
name = "drift-app"
dependencies = [
  "drift-core==0.8; python_version < '3.12'",
  "drift-core>=0.4,<0.9; python_version >= '3.12'",
  "drift-core>=0.4",
]
[project.optional-dependencies]
gui = ["drift-core<0.7"]
`,
    );
    const direct = clone(
      "drift-direct",
      '[project]\nname = "direct"\ndependencies = ["drift-core @ git+https://example.test/lib"]\n',
    );
    const alternate = clone(
      "drift-alternate",
      [
        "# Edited copy",
        "[project]",
        'name = "drift-app"',
        "dependencies = [",
        "  \"drift-core==0.8; python_version < '3.12'\",",
        "  \"drift-core>=0.4,<0.9; python_version >= '3.12'\",",
        "]",
      ].join("\n"),
    );
    alternate.slug = app.slug;
    alternate.worktrees = [{ path: alternate.path, branch: "bump-core" } as WorktreeState];
    app.worktrees = [{ path: app.path, branch: "main" } as WorktreeState];
    writeFileSync(path.join(alternate.path, "uv.lock"), "");

    mkdirSync(path.join(core.path, ".github", "workflows"), { recursive: true });
    writeFileSync(path.join(core.path, ".github", "workflows", "release.yml"), CI_RELEASE.replace('"v*"', '"core-v*"'));
    run(core.path, "add", ".");
    run(core.path, "commit", "-qm", "Release only package tags");
    for (const repo of [core, app, direct, alternate]) {
      fetched(repo);
      run(repo.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    }
    run(core.path, "tag", "core-v0.9");
    run(core.path, "tag", "core-v1.1rc1");
    run(core.path, "tag", "v99.0");
    run(core.path, "commit", "--allow-empty", "-qm", "Unfetched work");
    run(core.path, "tag", "core-v1.2");
    const appOrigin = path.join(root, "drift-app-origin.git");
    run(app.path, "clone", "--bare", app.path, appOrigin);
    run(app.path, "remote", "add", "origin", appOrigin);
    app.origin = true;
    const snapshot = { local: [app, alternate, core, direct], remote: {} } as unknown as Snapshot;
    const file = path.join(root, "bump-run.json");
    const server = () => {
      const api = new Hono<AppEnv>();
      const context = {
        board: { snapshot, config: { hidden: [] }, refreshLocal: async () => {}, refreshRemote: async () => {} },
        record: (_c, fields, action) => action(fields),
      } satisfies Pick<RouteContext, "record"> & { board: unknown };
      driftRoutes(api, context as unknown as RouteContext, file);
      releaseRoutes(api, context as unknown as RouteContext);
      return api;
    };
    let api = server();
    const read = async (): Promise<DriftBoard> => (await api.request("/api/releases/drift")).json();
    const write = (route: string, body: unknown) =>
      api.request(`/api/releases/drift/${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    const report = await read();
    expect(report.groups).toHaveLength(1);
    const group = report.groups[0];
    expect(group).toMatchObject({
      package: "Drift_Core",
      tag: "core-v0.9",
      repos: [
        {
          key: "org/drift-app",
          requirements: [
            { file: "pyproject.toml", line: 4, suggested: "drift-core==0.9; python_version < '3.12'" },
            { file: "pyproject.toml", line: 5, suggested: null },
          ],
        },
      ],
    });
    const selections = { ...group, repos: ["org/drift-app"] };
    const starts = await Promise.all([write("start", selections), write("start", selections)]);
    expect(starts.map((response) => response.status).sort()).toEqual([200, 409]);

    const active = (await read()).run;
    expect((await write("worktree", { id: active?.id, key: "org/drift-app", worktree: core.path })).status).toBe(400);
    expect((await write("worktree", { id: active?.id, key: "org/drift-app", worktree: alternate.path })).status).toBe(
      200,
    );
    api = server();
    const resumed = (await read()).run;
    expect(resumed).toMatchObject({
      target: { version: "0.9" },
      repos: [
        {
          status: "blocked",
          worktree: alternate.path,
          lockFiles: ["uv.lock"],
          requirements: [
            { line: 4, editorLine: 5 },
            { line: 5, editorLine: 6 },
          ],
        },
      ],
    });
    writeFileSync(
      path.join(app.path, "pyproject.toml"),
      '[project]\nname = "drift-app"\ndependencies = ["drift-core>=0.9,<1"]\n',
    );
    run(app.path, "commit", "-qam", "Allow 0.9");
    expect((await read()).run?.repos[0]?.status).toBe("blocked");

    run(appOrigin, "fetch", app.path, "main:refs/heads/main");
    const check = await api.request("/api/releases/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "org/drift-app" }),
    });
    expect(check.status).toBe(200);
    const results = (await check.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(results).toContainEqual({ result: { path: app.path, name: app.name, ok: true, message: "Fetched" } });
    expect((await read()).run?.repos[0]?.status).toBe("done");

    writeFileSync(
      path.join(app.path, "pyproject.toml"),
      '[project]\nname = "drift-app"\ndependencies = ["drift-core @ git+https://example.test/lib"]\n',
    );
    run(app.path, "commit", "-qam", "Switch to a direct reference");
    fetched(app);
    expect((await read()).run?.repos[0]?.status).toBe("unknown");
    run(app.path, "revert", "--no-edit", "HEAD");
    fetched(app);
    fetched(core);
    const refreshed = await read();
    expect(refreshed.groups[0]?.version).toBe("1.2");
    expect(refreshed.run?.repos[0]?.status).toBe("done");

    expect((await write("end", { id: "another-run" })).status).toBe(409);
    expect((await write("end", { id: resumed?.id })).status).toBe(200);
    expect((await read()).run).toBeNull();
  }, 15_000);

  it("checks npm dependencies and required peers, ignoring optional and development declarations", async () => {
    const core = clone("npm-core", "");
    const app = clone("npm-app", "");
    for (const [repo, manifest] of [
      [core, { name: "@org/core", version: "2.0.0" }],
      [
        app,
        {
          name: "@org/app",
          dependencies: { "@org/core": "^1.0.0" },
          peerDependencies: { "@org/core": ">=1.0.0 <2" },
          devDependencies: { "@org/core": "^1.0.0" },
        },
      ],
    ] as const) {
      writeFileSync(path.join(repo.path, "package.json"), JSON.stringify(manifest, null, 2));
      run(repo.path, "add", "package.json");
      run(repo.path, "commit", "-qm", "Write package.json");
      fetched(repo);
      run(repo.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    }
    run(core.path, "tag", "@org/core@2.0.0");
    const snapshot = { local: [app, core], remote: {} } as unknown as Snapshot;
    expect((await versionDrift(snapshot, [], null)).groups[0]).toMatchObject({
      package: "@org/core",
      version: "2.0.0",
      repos: [
        {
          requirements: [
            { file: "package.json", line: 4, suggested: '"@org/core": "^2.0.0"' },
            { file: "package.json", line: 7, suggested: null },
          ],
        },
      ],
    });
    writeFileSync(
      path.join(app.path, "package.json"),
      JSON.stringify({
        name: "@org/app",
        dependencies: { "@org/core": "^1.0.0" },
        optionalDependencies: { "@org/core": "^1.0.0" },
        peerDependencies: { "@org/core": "^1.0.0" },
        peerDependenciesMeta: { "@org/core": { optional: true } },
      }),
    );
    run(app.path, "commit", "-qam", "Make core optional");
    fetched(app);
    expect((await versionDrift(snapshot, [], null)).groups).toEqual([]);
  });

  it("keeps required dependencies blocked when a known upstream cannot be read", async () => {
    const core = clone("offline-core", '[project]\nname = "offline-core"\n');
    const app = clone("offline-app", '[project]\nname = "offline-app"\ndependencies = ["offline-core"]\n');
    const optional = clone(
      "offline-optional",
      '[project]\nname = "offline-optional"\n[project.optional-dependencies]\nextra = ["offline-core"]\n',
    );
    remote = {};
    for (const repo of [core, app, optional]) green(repo);
    const snapshot = { local: [core, app, optional], remote } as Snapshot;
    expect((await releaseTrain(snapshot, [])).find(({ name }) => name === app.name)?.state).toBe("blocked");

    renameSync(core.path, `${core.path}-moved`);
    snapshot.local = [{ ...core, error: "Git failed" }, app, optional];
    const train = await releaseTrain(snapshot, []);
    expect(train.find(({ name }) => name === app.name)?.state).toBe("blocked");
    expect(train.find(({ name }) => name === core.name)).toMatchObject({ state: "unknown", error: "Git failed" });
    expect(train.find(({ name }) => name === optional.name)?.state).toBe("ready");
  });

  it("reads each clone's tag and the commits since it, and orders the train", async () => {
    const core = clone("core", '[project]\nname = "core"\nversion = "1.0.0"\n');
    run(core.path, "tag", "v1.0.0");
    writeFileSync(path.join(core.path, "a.txt"), "x\n");
    run(core.path, "add", ".");
    run(core.path, "commit", "-qm", "fix: a bug");
    const app = clone("app", '[project]\nname = "app"\ndependencies = ["core>=1.0"]\n');
    run(app.path, "tag", "v0.2.0");
    const plain = clone("docs", "[tool.x]\n");
    remote = {};
    const snapshot = { local: [app, plain, core], remote } as unknown as Snapshot;

    // without GitHub, CI is not known for core's commit
    const unknown = await releaseTrain(snapshot, []);
    expect(unknown.map((release) => [release.name, release.state, release.tag, release.commitCount])).toEqual([
      ["core", "unknown", "v1.0.0", 1],
      ["app", "released", "v0.2.0", 0],
    ]);
    expect(unknown[0]?.sha).toBe(run(core.path, "rev-parse", "HEAD"));
    expect(unknown[0]?.fetchedAt).toBeNull();

    // green checks on the exact commit make core ready
    green(core);
    green(app);
    const train = await releaseTrain(snapshot, []);
    expect(train.map((release) => [release.name, release.state, release.tag, release.commitCount])).toEqual([
      ["core", "ready", "v1.0.0", 1],
      ["app", "released", "v0.2.0", 0],
    ]);
    expect(train[0]?.checks).toBe("SUCCESS");
    expect(train[0]).toMatchObject({ mode: "manual", tagFilters: [] });
    expect(train[0]).toMatchObject({
      neededBy: [{ key: "org/app", name: "app", spec: ">=1.0", optional: false }],
      nextTag: "v1.0.1",
      commits: [{ subject: "fix: a bug" }],
    });

    // a commit in app, fetched before GitHub is polled again: its checks are for app's old commit
    const before = run(app.path, "rev-parse", "HEAD");
    writeFileSync(path.join(app.path, "b.txt"), "y\n");
    run(app.path, "add", ".");
    run(app.path, "commit", "-qm", "feat: use core");
    fetched(app);
    const stale = await releaseTrain(snapshot, ["org/core"]);
    expect(stale.map((release) => [release.name, release.state, release.checks])).toEqual([["app", "unknown", null]]);
    expect(stale[0]?.checksNote).toContain(before.slice(0, 7));
    expect(stale[0]?.checksNote).toContain("next poll");

    // checks on app's new commit: app now waits for core
    green(app);
    const again = await releaseTrain(snapshot, ["org/core"]);
    expect(again.map((release) => [release.name, release.state])).toEqual([["app", "ready"]]);
    expect((await releaseTrain(snapshot, [])).map((release) => release.state)).toEqual(["ready", "blocked"]);

    // core tagged, then GitHub moves on past the clone: core is unknown, but holds nothing back
    run(core.path, "tag", "v1.0.1");
    const ghost = "c".repeat(40);
    const coreRemote = remote["org/core"];
    if (coreRemote) remote["org/core"] = { ...coreRemote, defaultBranchSha: ghost };
    const behind = await releaseTrain(snapshot, []);
    expect(behind.map((release) => [release.name, release.state])).toEqual([
      ["core", "unknown"],
      ["app", "ready"],
    ]);
    expect(behind[0]?.checksNote).toContain("fetch to compare");
  });

  it("reads how a repo releases from the workflows on origin's default branch", async () => {
    const lib = clone("wf", '[project]\nname = "wf"\n');
    mkdirSync(path.join(lib.path, ".github", "workflows"), { recursive: true });
    // git quotes a name like this one unless asked for NUL-separated names
    writeFileSync(path.join(lib.path, ".github", "workflows", "release-ü.yml"), CI_RELEASE);
    writeFileSync(path.join(lib.path, ".github", "workflows", "notes.md"), "on: push\ngh release create\n");
    run(lib.path, "add", ".");
    run(lib.path, "commit", "-qm", "ci: release on tags");
    const snapshot = { local: [lib], remote: {} } as unknown as Snapshot;
    // not fetched yet: origin's default branch does not have the workflow
    run(lib.path, "update-ref", "refs/remotes/origin/main", "HEAD~1");
    run(lib.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    expect((await releaseTrain(snapshot, []))[0]).toMatchObject({ mode: "manual", tagFilters: [] });
    fetched(lib);
    expect((await releaseTrain(snapshot, []))[0]).toMatchObject({ mode: "ci-release", tagFilters: [["v*"]] });
  });

  it("takes the latest tag a release workflow runs on, not a nearer tag of another package", async () => {
    const mono = clone("mono", '[project]\nname = "a"\nversion = "1.0.0"\n');
    mkdirSync(path.join(mono.path, ".github", "workflows"), { recursive: true });
    writeFileSync(path.join(mono.path, ".github", "workflows", "release.yml"), CI_RELEASE.replace('"v*"', '"a@*"'));
    run(mono.path, "add", ".");
    run(mono.path, "commit", "-qm", "ci: release a on tags");
    run(mono.path, "tag", "a@1.0.0");
    writeFileSync(path.join(mono.path, "b.txt"), "x\n");
    run(mono.path, "add", ".");
    run(mono.path, "commit", "-qm", "feat: something in b");
    run(mono.path, "tag", "b@2.0.0");
    fetched(mono);
    const snapshot = { local: [mono], remote: {} } as unknown as Snapshot;
    expect((await releaseTrain(snapshot, []))[0]).toMatchObject({
      tagFilters: [["a@*"]],
      tag: "a@1.0.0",
      commitCount: 1,
      nextTag: "a@1.1.0",
    });

    // with no tag the workflow runs on, the nearest tag is still used
    run(mono.path, "tag", "-d", "a@1.0.0");
    expect((await releaseTrain(snapshot, []))[0]).toMatchObject({ tag: "b@2.0.0", commitCount: 0 });
  });

  it("does not call a repo ready when GitHub could not be read for its CI, and holds back what needs it", async () => {
    const lib = { ...clone("lib", '[project]\nname = "lib"\n'), slug: "o/lib" };
    const user = clone("user", '[project]\nname = "user"\ndependencies = ["lib"]\n');
    const remote = {
      slug: "o/lib",
      url: "https://github.com/o/lib",
      isPrivate: false,
      isArchived: false,
      defaultBranch: null,
      defaultBranchChecks: null,
      pulls: [],
      pullCount: 0,
      issues: [],
      issueCount: 0,
      error: "Repository not found",
    };
    const snapshot = { local: [lib, user], remote: { "o/lib": remote } } as unknown as Snapshot;
    const train = await releaseTrain(snapshot, []);
    expect(train.map((release) => [release.name, release.state])).toEqual([
      ["lib", "unknown"],
      ["user", "blocked"],
    ]);
    expect(train[0]?.checksNote).toBe("CI is not known: Repository not found");
    expect(train[0]?.error).toBeUndefined();
  });

  it("does not call a repo ready on CI kept from an earlier read, or on CI never read", async () => {
    const lib = { ...clone("lib2", '[project]\nname = "lib2"\n'), slug: "o/lib2" };
    const remote = {
      slug: "o/lib2",
      url: "https://github.com/o/lib2",
      isPrivate: false,
      isArchived: false,
      defaultBranch: "main",
      defaultBranchSha: run(lib.path, "rev-parse", "HEAD"),
      defaultBranchChecks: "SUCCESS",
      pulls: [],
      pullCount: 0,
      issues: [],
      issueCount: 0,
      stale: "GitHub responded 502 Bad Gateway",
    };
    const stale = await releaseTrain({ local: [lib], remote: { "o/lib2": remote } } as unknown as Snapshot, []);
    expect(stale.map((release) => [release.state, release.checksNote])).toEqual([
      ["unknown", "CI is not known: GitHub responded 502 Bad Gateway"],
    ]);
    const unread = await releaseTrain({ local: [lib], remote: {} } as unknown as Snapshot, []);
    expect(unread.map((release) => [release.state, release.checksNote])).toEqual([
      ["unknown", "CI is not known: GitHub has not been read for this repository"],
    ]);
    const { stale: _, ...fresh } = remote;
    const read = await releaseTrain({ local: [lib], remote: { "o/lib2": fresh } } as unknown as Snapshot, []);
    expect(read.map((release) => release.state)).toEqual(["ready"]);
  });
});
