import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  linkRepos,
  type Manifest,
  parseCount,
  parsePyproject,
  parseRequirement,
  readManifest,
  releaseOrder,
  releaseState,
  releaseTrain,
} from "../src/server/releases.ts";
import { changelog, newReleaseUrl, nextTag, parseConventional } from "../src/shared/releases.ts";
import type { LocalRepo, Snapshot } from "../src/shared/types.ts";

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
  it("reads the project name, version and every dependency of a pyproject.toml", () => {
    expect(parsePyproject(PYPROJECT)).toEqual({
      name: "imspy_multi",
      version: "0.4.0",
      dependencies: ["PySPA>=0.3.1", "numpy", "koyo[extra] (>=1.2) ; python_version > '3.9'", "qtextra>=0.2", "pytest"],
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
        devDependencies: { vitest: "1" },
      }),
    );
    expect(manifest.packages).toEqual([
      { ecosystem: "python", name: "imspy_multi", version: "0.4.0" },
      { ecosystem: "npm", name: "@org/ui", version: "1.0.0" },
    ]);
    expect(manifest.requires.map((requirement) => requirement.name)).toEqual([
      "pyspa",
      "numpy",
      "koyo",
      "qtextra",
      "pytest",
      "react",
    ]);
    expect(readManifest("k", null, "not json").packages).toEqual([]);
  });
});

describe("the dependency graph", () => {
  const manifest = (key: string, name: string, requires: string[] = []): Manifest =>
    readManifest(
      key,
      `[project]\nname = "${name}"\ndependencies = [${requires.map((r) => `"${r}"`).join(", ")}]\n`,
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
    expect(needs.get("multi")).toEqual([{ key: "core", name: "py-spa", spec: ">=0.3" }]);
    expect(needs.get("app")?.map((link) => link.key)).toEqual(["multi", "core"]);
  });

  it("orders upstream first, then by name, with cycles last", () => {
    const needs = linkRepos([
      manifest("app", "app", ["multi", "core"]),
      manifest("multi", "multi", ["core"]),
      manifest("core", "core"),
      manifest("alone", "alone"),
      manifest("x", "x", ["y"]),
      manifest("y", "y", ["x"]),
    ]);
    const { order, cycle } = releaseOrder(names(["app", "multi", "core", "alone", "x", "y"]), needs);
    expect(order).toEqual(["alone", "core", "multi", "app", "x", "y"]);
    expect([...cycle]).toEqual(["x", "y"]);
  });

  it("is ready with commits and green CI, blocked behind an unreleased upstream, failing first", () => {
    expect(releaseState(0, "FAILURE", ["ready"])).toBe("released");
    expect(releaseState(3, "SUCCESS", [])).toBe("ready");
    expect(releaseState(3, null, ["released"])).toBe("ready");
    expect(releaseState(3, "SUCCESS", ["released", "ready"])).toBe("blocked");
    expect(releaseState(3, "FAILURE", ["ready"])).toBe("failing");
    expect(releaseState(3, "PENDING", [])).toBe("pending");
  });

  it("never calls a repo released or ready when its history or its CI could not be read", () => {
    expect(releaseState(null, "SUCCESS", [])).toBe("unknown");
    expect(releaseState(3, "UNKNOWN", [])).toBe("unknown");
    expect(releaseState(3, "UNKNOWN", ["ready"])).toBe("blocked");
    expect(releaseState(3, "UNKNOWN", ["released"])).toBe("unknown");
    // nothing to release needs no CI
    expect(releaseState(0, "UNKNOWN", [])).toBe("released");
    // and an unknown upstream holds back what needs it
    expect(releaseState(3, "SUCCESS", ["unknown"])).toBe("blocked");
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
    return { path: dir, name, origin: null, slug: null, worktrees: [], lastCommit: null };
  };

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-releases-")));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("reads each clone's tag and the commits since it, and orders the train", async () => {
    const core = clone("core", '[project]\nname = "core"\nversion = "1.0.0"\n');
    run(core.path, "tag", "v1.0.0");
    writeFileSync(path.join(core.path, "a.txt"), "x\n");
    run(core.path, "add", ".");
    run(core.path, "commit", "-qm", "fix: a bug");
    const app = clone("app", '[project]\nname = "app"\ndependencies = ["core>=1.0"]\n');
    run(app.path, "tag", "v0.2.0");
    const plain = clone("docs", "[tool.x]\n");
    const snapshot = { local: [app, plain, core], remote: {} } as unknown as Snapshot;

    const train = await releaseTrain(snapshot, []);
    expect(train.map((release) => [release.name, release.state, release.tag, release.commitCount])).toEqual([
      ["core", "ready", "v1.0.0", 1],
      ["app", "released", "v0.2.0", 0],
    ]);
    expect(train[0]).toMatchObject({
      neededBy: [{ key: app.path, name: "app", spec: ">=1.0" }],
      nextTag: "v1.0.1",
      commits: [{ subject: "fix: a bug" }],
    });

    // a commit in app after core moved on: app now waits for core
    writeFileSync(path.join(app.path, "b.txt"), "y\n");
    run(app.path, "add", ".");
    run(app.path, "commit", "-qm", "feat: use core");
    const again = await releaseTrain(snapshot, [core.path]);
    expect(again.map((release) => [release.name, release.state])).toEqual([["app", "ready"]]);
    expect((await releaseTrain(snapshot, [])).map((release) => release.state)).toEqual(["ready", "blocked"]);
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
    expect(train[0]?.error).toBe("CI is not known: Repository not found");
    expect(train[1]?.error).toBeUndefined();
  });

  it("does not call a repo ready on CI kept from an earlier read, or on CI never read", async () => {
    const lib = { ...clone("lib2", '[project]\nname = "lib2"\n'), slug: "o/lib2" };
    const remote = {
      slug: "o/lib2",
      url: "https://github.com/o/lib2",
      isPrivate: false,
      isArchived: false,
      defaultBranch: "main",
      defaultBranchChecks: "SUCCESS",
      pulls: [],
      pullCount: 0,
      issues: [],
      issueCount: 0,
      stale: "GitHub responded 502 Bad Gateway",
    };
    const stale = await releaseTrain({ local: [lib], remote: { "o/lib2": remote } } as unknown as Snapshot, []);
    expect(stale.map((release) => [release.state, release.error])).toEqual([
      ["unknown", "CI is not known: GitHub responded 502 Bad Gateway"],
    ]);
    const unread = await releaseTrain({ local: [lib], remote: {} } as unknown as Snapshot, []);
    expect(unread.map((release) => [release.state, release.error])).toEqual([
      ["unknown", "CI is not known: GitHub has not been read for this repository"],
    ]);
    const { stale: _, ...fresh } = remote;
    const read = await releaseTrain({ local: [lib], remote: { "o/lib2": fresh } } as unknown as Snapshot, []);
    expect(read.map((release) => release.state)).toEqual(["ready"]);
  });
});
