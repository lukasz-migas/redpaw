import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache } from "../src/server/config.ts";
import { ActionHistory } from "../src/server/history.ts";
import { publishedVersions } from "../src/server/registry.ts";
import * as releaseDrafts from "../src/server/releaseDrafts.ts";
import { REGISTRY_GRACE_MS, ReleaseRunner, type RunnerOptions } from "../src/server/releaseRun.ts";
import { findRequirement } from "../src/server/releases.ts";
import { Remote } from "../src/server/remote.ts";
import {
  asksAtLeast,
  compareVersions,
  isSlow,
  lowerBound,
  needsYou,
  planWarnings,
  raiseRequirement,
  raiseSpec,
  runRefusal,
  tagVersion,
  waitingForYou,
} from "../src/shared/releaseRun.ts";
import type { ReleaseRepo, ReleaseRun, RunRepo, RunSummary, Snapshot } from "../src/shared/types.ts";

const ZERO = { workflow: 0, registry: 0, fetch: 0, remote: 0 };

describe("versions", () => {
  it("reads the version of a tag and compares versions by their numbers", () => {
    expect(tagVersion("v0.4.0")).toBe("0.4.0");
    expect(tagVersion("release-1.2")).toBe("1.2");
    expect(tagVersion("2.0.0")).toBe("2.0.0");
    expect(compareVersions("0.4", "0.4.0")).toBe(0);
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0rc1", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0-beta.2", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0.post1", "1.0.0")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0+local", "1.0.0")).toBe(0);
  });

  it("reads a pre-release the same however npm, PyPI or a tag spells it", () => {
    expect(compareVersions(tagVersion("v2.0.0-rc1"), "2.0.0rc1")).toBe(0);
    expect(compareVersions("2.0.0-rc.1", "2.0.0rc1")).toBe(0);
    expect(compareVersions("1.0-beta.2", "1.0b2")).toBe(0);
    expect(compareVersions("1.0.0-alpha", "1.0.0a0")).toBe(0);
    expect(compareVersions("1.0a1", "1.0b1")).toBeLessThan(0);
    expect(compareVersions("1.0b1", "1.0rc1")).toBeLessThan(0);
    expect(compareVersions("1.0rc1+local", "1.0rc1")).toBe(0);
  });
});

describe("lower bounds", () => {
  it("reads the lower bound of a PEP 508 spec", () => {
    expect(lowerBound(">=0.3,<1", "python")).toBe("0.3");
    expect(lowerBound("(>=1.2)", "python")).toBe("1.2");
    expect(lowerBound("==0.4.*", "python")).toBe("0.4");
    expect(lowerBound("~=0.4.1", "python")).toBe("0.4.1");
    expect(lowerBound(">0.3, >=0.5", "python")).toBe("0.5");
    expect(lowerBound("<1", "python")).toBeNull();
    expect(lowerBound("", "python")).toBeNull();
    expect(lowerBound("!=0.3", "python")).toBeNull();
  });

  it("reads the lower bound of an npm range", () => {
    expect(lowerBound("^0.4.0", "npm")).toBe("0.4.0");
    expect(lowerBound("~1.2", "npm")).toBe("1.2");
    expect(lowerBound(">=1.0.0 <2", "npm")).toBe("1.0.0");
    expect(lowerBound("1.x", "npm")).toBe("1.0");
    expect(lowerBound("1.2.3", "npm")).toBe("1.2.3");
    expect(lowerBound("1.0.0 - 2.0.0", "npm")).toBe("1.0.0");
    expect(lowerBound("^1.0.0 || ^2.0.0", "npm")).toBe("1.0.0");
    expect(lowerBound("*", "npm")).toBeNull();
    expect(lowerBound("<2", "npm")).toBeNull();
    expect(lowerBound("workspace:*", "npm")).toBeNull();
    expect(lowerBound("file:../core", "npm")).toBeNull();
  });

  it("counts a requirement as raised only when its lower bound reaches the version", () => {
    expect(asksAtLeast(">=0.4.0", "python", "0.4.0")).toBe(true);
    expect(asksAtLeast(">=0.4", "python", "0.4.0")).toBe(true);
    expect(asksAtLeast(">=0.3,<1", "python", "0.4.0")).toBe(false);
    expect(asksAtLeast("", "python", "0.4.0")).toBe(false);
    expect(asksAtLeast("^0.5.0", "npm", "0.4.0")).toBe(true);
    expect(asksAtLeast("^0.3.0 || ^0.4.0", "npm", "0.4.0")).toBe(false);
  });
});

describe("suggested requirements", () => {
  it("raises the lower bound of a PEP 508 requirement and keeps the rest", () => {
    expect(raiseSpec(">=0.3,<1", "python", "0.4.0")).toBe(">=0.4.0,<1");
    expect(raiseSpec("<1", "python", "0.4.0")).toBe(">=0.4.0,<1");
    expect(raiseSpec("", "python", "0.4.0")).toBe(">=0.4.0");
    expect(raiseSpec("==0.3.1", "python", "0.4.0")).toBe("==0.4.0");
    expect(raiseSpec(">0.3", "python", "0.4.0")).toBe(">=0.4.0");
    // a compatible release keeps its width, so its upper bound moves rather than tightening
    expect(raiseSpec("~=0.3", "python", "0.4.0")).toBe("~=0.4");
    expect(raiseSpec("~=0.3", "python", "0.4.2")).toBe(">=0.4.2,<1");
    expect(raiseSpec("~=0.3.1", "python", "0.4.0")).toBe("~=0.4.0");
    expect(raiseSpec("~=0.3,!=0.3.5", "python", "0.4.0")).toBe("~=0.4,!=0.3.5");
    expect(raiseRequirement("PySPA>=0.3.1", "python", "0.4.0")).toBe("PySPA>=0.4.0");
    expect(raiseRequirement("numpy", "python", "2.0")).toBe("numpy>=2.0");
    expect(raiseRequirement("koyo[extra] (>=1.2) ; python_version > '3.9'", "python", "1.3.0")).toBe(
      "koyo[extra] (>=1.3.0) ; python_version > '3.9'",
    );
    expect(raiseRequirement("core>=0.1,<1;python_version>'3.9'", "python", "0.2.0")).toBe(
      "core>=0.2.0,<1;python_version>'3.9'",
    );
  });

  it("raises an npm range, and suggests none for a dependency off the registry", () => {
    expect(raiseSpec("^0.3.0", "npm", "0.4.0")).toBe("^0.4.0");
    expect(raiseSpec(">=0.3.0 <1", "npm", "0.4.0")).toBe(">=0.4.0 <1");
    expect(raiseSpec("0.3.0", "npm", "0.4.0")).toBe("0.4.0");
    expect(raiseSpec("<1", "npm", "0.4.0")).toBe(">=0.4.0 <1");
    expect(raiseSpec("*", "npm", "0.4.0")).toBe("^0.4.0");
    expect(raiseSpec("^0.2.0 || ^0.3.0", "npm", "0.4.0")).toBe("^0.4.0");
    expect(raiseSpec("workspace:*", "npm", "0.4.0")).toBeNull();
    expect(raiseRequirement('"@o/core": "~0.3.0"', "npm", "0.4.0")).toBe('"@o/core": "~0.4.0"');
  });

  it("finds a requirement in a manifest and its line in the file", () => {
    const pyproject = '[project]\nname = "app"\ndependencies = [\n  "numpy",\n  "Core_Lib[x]>=0.1",  # ours\n]\n';
    const found = findRequirement(pyproject, "python", "core-lib");
    expect(found).toMatchObject({ current: "Core_Lib[x]>=0.1", spec: ">=0.1", line: 5 });
    expect(
      findRequirement(
        '[project]\noptional-dependencies = {}\n[project.optional-dependencies]\nqt = ["core"]\n',
        "python",
        "core",
      ),
    ).toBeNull();
    const json = '{\n  "name": "app",\n  "dependencies": {\n    "@o/core": "^0.3.0"\n  }\n}\n';
    const npm = findRequirement(json, "npm", "@o/core");
    expect(npm).toMatchObject({ current: '"@o/core": "^0.3.0"', spec: "^0.3.0", line: 4 });
  });
});

/** A repo of the train as the run reads it, ready unless said otherwise. */
function release(key: string, needs: string[] = [], overrides: Partial<ReleaseRepo> = {}): ReleaseRepo {
  return {
    key,
    slug: key,
    name: key.split("/")[1] ?? key,
    packages: [{ ecosystem: "python", name: key.split("/")[1] ?? key, version: null }],
    needs: needs.map((upstream) => ({
      key: upstream,
      name: upstream.split("/")[1] ?? upstream,
      spec: ">=0.1",
      optional: false,
    })),
    neededBy: [],
    defaultBranch: "main",
    sha: "a".repeat(40),
    fetchedAt: null,
    tag: "v0.1.0",
    tagDate: null,
    commits: [{ sha: "a".repeat(40), subject: "feat: x" }],
    commitCount: 1,
    checks: "SUCCESS",
    openPulls: 0,
    state: "ready",
    cycle: [],
    nextTag: "v0.2.0",
    mode: "ci-release",
    tagFilters: [["v*"]],
    ...overrides,
  };
}

describe("plans", () => {
  it("warns about a required repo left out with unreleased commits, and refuses cycles and repos off GitHub", () => {
    const train = [
      release("o/core"),
      release("o/util", [], { commitCount: 0 }),
      release("o/app", ["o/core", "o/util"]),
    ];
    expect(planWarnings(train, new Set(["o/app"]))).toEqual([
      "app needs core, which has unreleased commits and is not in the run",
    ]);
    expect(planWarnings(train, new Set(["o/app", "o/core"]))).toEqual([]);
    expect(runRefusal(release("o/a", [], { cycle: ["a", "b", "a"] }))).toContain("cycle");
    expect(runRefusal(release("o/a", [], { slug: null }))).toContain("Not on GitHub");
    expect(runRefusal(release("o/a"))).toBeNull();
  });
});

/** A board as the runner sees it, which keeps every run it was handed. */
function stubBoard(snapshot: Partial<Snapshot> = { local: [], remote: {} }) {
  const published: (ReleaseRun | null)[] = [];
  const remoteReads: string[][] = [];
  const board = {
    snapshot: { remoteAt: new Date().toISOString(), ...snapshot } as Snapshot,
    config: { hidden: [] as string[] },
    setReleaseRun: (run: ReleaseRun | null) => void published.push(run),
    run: async () => undefined,
    // like the board, a refresh replaces what it read rather than changing it in place
    refreshLocal: async () => {
      board.snapshot.local = [...board.snapshot.local];
    },
    refreshRemote: async (slugs: string[]) => void remoteReads.push(slugs),
    // only the poll's time here; the board also counts its reads of single repos
    remoteReadOf: () => Date.parse(board.snapshot.remoteAt ?? "") || 0,
  };
  return { board: board as unknown as RunnerOptions["board"], published, remoteReads };
}

describe("the steps of a run", () => {
  /** A runner over a train it is handed, with the outside stubbed. */
  function setup(train: ReleaseRepo[]) {
    const local = train.map((repo) => ({
      path: `/r/${repo.name}`,
      name: repo.name,
      origin: "o",
      slug: repo.slug,
      worktrees: [],
    }));
    const { board, published } = stubBoard({ local, remote: {} } as unknown as Snapshot);
    const pushed: string[] = [];
    const runs = new Map<string, RunSummary[]>();
    const versions = new Map<string, string[] | null>();
    const runner = new ReleaseRunner({
      board,
      ci: { tagRuns: async (slug, tag) => runs.get(`${slug}@${tag}`) ?? [] },
      history: new ActionHistory(":memory:"),
      file: null,
      train: async () => train,
      fetch: async () => undefined,
      push: async (_cwd, _sha, tag) => void pushed.push(tag),
      tagProblem: async () => null,
      versions: async (_ecosystem, name) => (versions.has(name) ? (versions.get(name) ?? null) : []),
      intervals: ZERO,
    });
    const passed = (slug: string, tag: string, conclusion = "success") =>
      runs.set(`${slug}@${tag}`, [
        {
          id: 1,
          runNumber: 1,
          status: "completed",
          conclusion,
          title: "Release",
          event: "push",
          sha: "aaaaaaa",
          url: `https://github.com/${slug}/actions/runs/1`,
          createdAt: "",
          updatedAt: "",
        },
      ]);
    const repo = (key: string) => runner.current?.repos.find((candidate) => candidate.key === key) as RunRepo;
    return { runner, pushed, versions, passed, repo, published };
  }

  it("releases upstream first, side by side where it can, and stops only downstream of a failure", async () => {
    const train = [
      release("o/core"),
      release("o/solo"),
      release("o/app", ["o/core"]),
      release("o/cli", ["o/core"]),
      release("o/top", ["o/app"]),
    ];
    const { runner, pushed, versions, passed, repo } = setup(train);
    await runner.start(train.map((candidate) => ({ key: candidate.key, tag: candidate.nextTag })));
    // core and solo need nothing in the run: both tagged at once; the rest wait for core
    expect(pushed).toEqual(["v0.2.0", "v0.2.0"]);
    expect(repo("o/core").phase).toBe("workflow");
    expect(repo("o/app").phase).toBe("waiting");
    expect(repo("o/app").note).toBe("Waits for core");

    // core's workflow fails: core needs you, app and cli wait for it, solo goes on
    passed("o/core", "v0.2.0", "failure");
    passed("o/solo", "v0.2.0");
    versions.set("solo", ["0.1.0", "0.2.0"]);
    await runner.tick();
    expect(repo("o/core").problem).toMatchObject({ kind: "failed" });
    expect(repo("o/core").problem?.message).toContain("ended failure");
    expect(repo("o/solo").phase).toBe("done");
    expect(repo("o/app").note).toBe("Waits for core, which needs you");
    expect(waitingForYou(runner.current).map((candidate) => candidate.key)).toEqual(["o/core"]);

    // rerun on GitHub, then Retry: core waits for PyPI, then app and cli both get their bump
    passed("o/core", "v0.2.0");
    await runner.retry("o/core");
    expect(repo("o/core").phase).toBe("registry");
    expect(repo("o/core").note).toBe("Waiting for core 0.2.0 on PyPI");
    versions.set("core", ["0.2"]);
    await runner.tick();
    expect(repo("o/core")).toMatchObject({ phase: "done", version: "0.2.0" });
    for (const key of ["o/app", "o/cli"]) {
      expect(repo(key).phase).toBe("bump");
      expect(repo(key).bumps).toMatchObject([{ upstream: "o/core", version: "0.2.0", state: "todo" }]);
      expect(needsYou(repo(key))).toBe(true);
    }

    // a skipped bump moves on; the run finishes once every repo is released
    await runner.skip("o/app", "o/core");
    await runner.skip("o/cli", "o/core");
    expect(pushed).toEqual(["v0.2.0", "v0.2.0", "v0.2.0", "v0.2.0"]);
    for (const key of ["o/app", "o/cli"]) passed(key, "v0.2.0");
    versions.set("app", ["0.2.0"]);
    versions.set("cli", null); // not on PyPI: waited for a while, in case it is a first release
    await runner.tick();
    expect(repo("o/cli")).toMatchObject({ phase: "registry", note: expect.stringContaining("does not have it yet") });
    repo("o/cli").since = new Date(Date.now() - REGISTRY_GRACE_MS - 1000).toISOString();
    await runner.tick(); // never there: the workflow counts
    expect(repo("o/cli")).toMatchObject({ phase: "done", note: expect.stringContaining("not there after 15 minutes") });
    expect(repo("o/top").phase).toBe("bump");
    await runner.skip("o/top", "o/app");
    passed("o/top", "v0.2.0");
    versions.set("top", ["0.2.0"]);
    await runner.tick();
    expect(runner.current?.state).toBe("finished");
    await expect(runner.skip("o/top", "o/app")).rejects.toThrow("No release run is going");
  });

  it("counts a repo with nothing since its tag as released, at the version of that tag", async () => {
    const train = [
      release("o/core", [], { state: "released", commitCount: 0, tag: "v1.4.0" }),
      release("o/app", ["o/core"]),
    ];
    const { runner, pushed, repo } = setup(train);
    await runner.start([
      { key: "o/core", tag: "v1.5.0" },
      { key: "o/app", tag: "v0.2.0" },
    ]);
    expect(repo("o/core")).toMatchObject({ phase: "nothing", version: "1.4.0", note: "Nothing since v1.4.0" });
    expect(repo("o/app").bumps[0]).toMatchObject({ version: "1.4.0", state: "todo" });
    expect(pushed).toEqual([]);
  });

  it("waits for the user on a repo released by hand, and lets a tag change only until it is pushed", async () => {
    const train = [release("o/core", [], { mode: "manual", tagFilters: [] }), release("o/app", ["o/core"])];
    const { runner, versions, repo } = setup(train);
    await runner.start([
      { key: "o/core", tag: "v0.2.0" },
      { key: "o/app", tag: "v0.2.0" },
    ]);
    expect(repo("o/core")).toMatchObject({ phase: "workflow", note: expect.stringContaining("say it is released") });
    expect(needsYou(repo("o/core"))).toBe(true);
    await expect(runner.setTag("o/core", "v0.3.0")).rejects.toThrow("already pushed");
    await runner.setTag("o/app", "v0.3.0");
    await expect(runner.setTag("o/app", "v 1")).rejects.toThrow("without spaces");
    expect(repo("o/app").tag).toBe("v0.3.0");
    versions.set("core", ["0.2.0"]);
    await runner.released("o/core");
    expect(repo("o/core").phase).toBe("done");
    await expect(runner.released("o/core")).rejects.toThrow("not waiting");
  });

  it("refuses a second run, a repo it cannot take, and a tag with spaces; cancel undoes nothing", async () => {
    const train = [release("o/core"), release("o/loop", [], { cycle: ["loop", "x", "loop"] })];
    const { runner, pushed } = setup(train);
    await expect(runner.start([])).rejects.toThrow("Choose at least one");
    await expect(runner.start([{ key: "o/gone", tag: "v1" }])).rejects.toThrow("not on the release train");
    await expect(runner.start([{ key: "o/loop", tag: "v1" }])).rejects.toThrow("cycle");
    await expect(runner.start([{ key: "o/core", tag: "v 1" }])).rejects.toThrow("without spaces");
    await runner.start([{ key: "o/core", tag: "v0.2.0" }]);
    await expect(runner.start([{ key: "o/core", tag: "v0.3.0" }])).rejects.toThrow("already going");
    await expect(runner.dismiss()).rejects.toThrow("still going");
    await runner.cancel();
    expect(runner.current?.state).toBe("cancelled");
    expect(pushed).toEqual(["v0.2.0"]);
    await runner.dismiss();
    expect(runner.current).toBeNull();
  });

  it("reads GitHub only for the repos waiting for CI, and not while the board read it lately", async () => {
    const train = [release("o/core", [], { state: "pending" }), release("o/app", [], { state: "blocked" })];
    const local = train.map((repo) => ({ path: `/r/${repo.name}`, name: repo.name, slug: repo.slug, worktrees: [] }));
    const { board, remoteReads } = stubBoard({ local, remote: {} } as unknown as Snapshot);
    const fetched: string[] = [];
    const runner = new ReleaseRunner({
      board,
      ci: { tagRuns: async () => [] },
      history: new ActionHistory(":memory:"),
      file: null,
      train: async () => train,
      fetch: async (cwd) => void fetched.push(cwd),
      intervals: { ...ZERO, remote: 60_000 },
    });
    // the board polled just now (a page is open): nothing more is read
    await runner.start(train.map((candidate) => ({ key: candidate.key, tag: "v0.2.0" })));
    runner.stop();
    expect(remoteReads).toEqual([]);
    // the board has not polled for a while (no page open): only core, which waits for CI, is read
    board.snapshot.remoteAt = new Date(Date.now() - 120_000).toISOString();
    await runner.tick();
    await runner.tick();
    expect(remoteReads).toEqual([["o/core"]]);
    expect(fetched).toEqual([]); // GitHub shows no newer commit, so the clone is not fetched
    board.snapshot.remote = { "o/core": { defaultBranchSha: "b".repeat(40) } } as unknown as Snapshot["remote"];
    await runner.tick();
    expect(fetched).toEqual(["/r/core"]);
  });

  it("asks origin after a failed push, and never pushes a tag whose push may have gone through", async () => {
    const train = [release("o/a"), release("o/b"), release("o/c")];
    const { board } = stubBoard({
      local: train.map((repo) => ({ path: `/r/${repo.name}`, name: repo.name, slug: repo.slug, worktrees: [] })),
      remote: {},
    } as unknown as Snapshot);
    const sha = "a".repeat(40);
    // a landed despite the error, b did not, and origin cannot be asked about c at first
    const onOrigin: Record<string, string | null | Error> = { "/r/a": sha, "/r/b": null, "/r/c": new Error("offline") };
    const pushes: string[] = [];
    const runner = new ReleaseRunner({
      board,
      ci: { tagRuns: async () => [] },
      history: new ActionHistory(":memory:"),
      file: null,
      train: async () => train,
      fetch: async () => undefined,
      push: async (cwd) => {
        pushes.push(cwd);
        throw new Error("timed out");
      },
      tagProblem: async () => null,
      remoteTag: async (cwd) => {
        const answer = onOrigin[cwd];
        if (answer instanceof Error) throw answer;
        return answer ?? null;
      },
      intervals: ZERO,
    });
    await runner.start(train.map((candidate) => ({ key: candidate.key, tag: "v0.2.0" })));
    runner.stop();
    const repo = (key: string) => runner.current?.repos.find((candidate) => candidate.key === key) as RunRepo;
    expect(repo("o/a")).toMatchObject({ phase: "workflow", problem: null, sha });
    expect(repo("o/b")).toMatchObject({ phase: "tag", sha: null, problem: { kind: "failed" } });
    expect(repo("o/c")).toMatchObject({ phase: "tag", sha, problem: { kind: "unknown" } });
    // Retry on c asks origin again instead of pushing: there it is, at the planned commit
    onOrigin["/r/c"] = sha;
    await runner.retry("o/c");
    expect(repo("o/c")).toMatchObject({ phase: "workflow", problem: null });
    expect(pushes).toEqual(["/r/a", "/r/b", "/r/c"]);
    expect(repo("o/b").problem?.message).toContain("timed out");
  });

  it("scans the clones first after a restart with no page open", async () => {
    const { board } = stubBoard({ local: [], remote: {}, localAt: null } as unknown as Snapshot);
    const scans: string[] = [];
    board.run = async (slice) => {
      scans.push(slice);
      board.snapshot.localAt = new Date().toISOString();
    };
    const runner = new ReleaseRunner({
      board,
      ci: { tagRuns: async () => [] },
      history: new ActionHistory(":memory:"),
      file: null,
    });
    await runner.start([{ key: "o/a", tag: "v1" }]).catch(() => undefined); // nothing on the train
    expect(scans).toEqual(["local"]);
  });

  it("flags an automated wait that takes longer than usual", () => {
    const repo = { phase: "registry", mode: "ci-release", problem: null, since: new Date(0).toISOString() } as RunRepo;
    expect(isSlow(repo, 31 * 60_000)).toBe(true);
    expect(isSlow(repo, 29 * 60_000)).toBe(false);
    expect(isSlow({ ...repo, phase: "bump" }, 31 * 60_000)).toBe(false);
    expect(isSlow({ ...repo, phase: "workflow", mode: "manual" }, 31 * 60_000)).toBe(false);
  });
});

describe("a run in real repos", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-run-")));
    vi.spyOn(releaseDrafts, "releaseDraftStatus").mockResolvedValue({ tagSha: null, release: null });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
      {
        cwd,
        encoding: "utf8",
      },
    ).trim();

  /** A library with a release workflow on `v*`, tagged v0.1.0 and one commit past it, cloned from a bare origin. */
  function library(name: string, dependencies: string[]): { clone: string; origin: string } {
    const seed = path.join(root, `${name}-seed`);
    git(root, "init", "-q", "-b", "main", seed);
    const deps = dependencies.map((dep) => `  "${dep}",\n`).join("");
    writeFileSync(
      path.join(seed, "pyproject.toml"),
      `[project]\nname = "${name}"\ndynamic = ["version"]\ndependencies = [\n${deps}]\n`,
    );
    mkdirSync(path.join(seed, ".github", "workflows"), { recursive: true });
    writeFileSync(
      path.join(seed, ".github", "workflows", "release.yml"),
      "on:\n  push:\n    tags: ['v*']\njobs:\n  x:\n    steps:\n      - uses: softprops/action-gh-release@v3\n",
    );
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "feat: first");
    git(seed, "tag", "v0.1.0");
    git(seed, "commit", "-qm", "fix: second", "--allow-empty");
    const origin = path.join(root, `${name}.git`);
    git(root, "clone", "-q", "--bare", seed, origin);
    git(root, "clone", "-q", `${name}.git`, name);
    return { clone: path.join(root, name), origin };
  }

  const remoteOf = (slug: string, sha: string) => ({
    slug,
    url: `https://github.com/${slug}`,
    isPrivate: false,
    isArchived: false,
    defaultBranch: "main",
    defaultBranchSha: sha,
    defaultBranchChecks: "SUCCESS",
    pulls: [],
    pullCount: 0,
    issues: [],
    issueCount: 0,
  });

  it("tags core, waits for its release, guides the bump in app, sees it on origin, then tags app", async () => {
    const core = library("core", []);
    const app = library("app", ["core>=0.1.0"]);
    const remote = {
      "o/core": remoteOf("o/core", git(core.clone, "rev-parse", "HEAD")),
      "o/app": remoteOf("o/app", git(app.clone, "rev-parse", "HEAD")),
    };
    const repo = (clone: string, name: string) => ({
      path: clone,
      name,
      origin: "upstream",
      slug: `o/${name}`,
      worktrees: [],
    });
    const { board, published } = stubBoard({
      local: [repo(core.clone, "core"), repo(app.clone, "app")],
      remote,
    } as unknown as Snapshot);
    const runs = new Map<string, RunSummary[]>();
    const versions = new Map<string, string[]>();
    const history = new ActionHistory(":memory:");
    const file = path.join(root, "release-run.json");
    const runner = new ReleaseRunner({
      board,
      ci: { tagRuns: async (slug, tag) => runs.get(`${slug}@${tag}`) ?? [] },
      history,
      file,
      versions: async (_ecosystem, name) => versions.get(name) ?? [],
      intervals: ZERO,
    });
    const step = (key: string) => runner.current?.repos.find((candidate) => candidate.key === key) as RunRepo;
    // a run at the pushed commit, after an old failed one of a tag of the same name, since deleted
    const passed = (slug: string, tag: string) =>
      runs.set(`${slug}@${tag}`, [
        { status: "completed", conclusion: "failure", url: "old", title: "Release", sha: "0000000" } as RunSummary,
        {
          status: "completed",
          conclusion: "success",
          url: "u",
          title: "Release",
          sha: step(slug).sha?.slice(0, 7),
        } as RunSummary,
      ]);

    await runner.start([
      { key: "o/app", tag: "v0.1.1" },
      { key: "o/core", tag: "v0.2.0" },
    ]);
    // upstream first, and core's tag pushed at the commit assessed, as a plain tag
    expect(runner.current?.repos.map((candidate) => candidate.key)).toEqual(["o/core", "o/app"]);
    expect(git(core.origin, "rev-parse", "refs/tags/v0.2.0")).toBe(remote["o/core"].defaultBranchSha);
    expect(step("o/core")).toMatchObject({ phase: "workflow", note: "No workflow run for v0.2.0 yet" });
    expect(step("o/app").phase).toBe("waiting");
    // saved after every change, and sent to the pages
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(runner.current);
    expect(published.at(-1)).toEqual(runner.current);

    passed("o/core", "v0.2.0");
    versions.set("core", ["0.1.0", "0.2.0"]);
    await runner.tick();
    expect(step("o/core").phase).toBe("done");
    // the bump: what to change, and where in the clone's own copy
    expect(step("o/app")).toMatchObject({ phase: "bump", lockFiles: [], staticVersion: false });
    expect(step("o/app").bumps).toEqual([
      expect.objectContaining({
        upstream: "o/core",
        file: "pyproject.toml",
        version: "0.2.0",
        current: "core>=0.1.0",
        suggested: "core>=0.2.0",
        line: 5,
        state: "todo",
      }),
    ]);

    // edited in the clone but not pushed: still to do
    const manifest = path.join(app.clone, "pyproject.toml");
    writeFileSync(manifest, readFileSync(manifest, "utf8").replace("core>=0.1.0", "core>=0.2.0"));
    await runner.tick();
    expect(step("o/app").bumps[0]?.state).toBe("todo");
    // committed and pushed: done, then app waits for GitHub to report CI on the new commit
    git(app.clone, "commit", "-qam", "build: require core>=0.2.0");
    git(app.clone, "push", "-q", "origin", "main");
    await runner.tick();
    expect(step("o/app").phase).toBe("ready");
    expect(step("o/app").note).toContain("next poll");
    expect(git(app.origin, "tag")).toBe("v0.1.0");

    // green on the new commit: app is tagged there
    const bumped = git(app.clone, "rev-parse", "HEAD");
    board.snapshot.remote = { ...remote, "o/app": remoteOf("o/app", bumped) } as unknown as Snapshot["remote"];
    await runner.tick();
    expect(git(app.origin, "rev-parse", "refs/tags/v0.1.1")).toBe(bumped);
    passed("o/app", "v0.1.1");
    versions.set("app", ["0.1.1"]);
    await runner.tick();
    expect(runner.current?.state).toBe("finished");
    const entries = history.list({}).entries.map((entry) => [entry.type, entry.summary, entry.batchLabel]);
    expect(entries.reverse()).toEqual([
      ["git.release-run", "Started a release run of core, app", "Release run"],
      ["git.tag", "Pushed tag v0.2.0", "Release run"],
      ["git.tag", "Pushed tag v0.1.1", "Release run"],
      ["git.release-run", "Finished the release run of core, app", "Release run"],
    ]);
  });

  it("settles a tag push cut off by a stop from origin, never pushing it again on its own", async () => {
    const core = library("core", []);
    const app = library("app", []);
    const coreSha = git(core.clone, "rev-parse", "HEAD");
    const appSha = git(app.clone, "rev-parse", "HEAD");
    git(core.clone, "push", "-q", "origin", `${coreSha}:refs/tags/v0.2.0`); // went through
    const lib = library("lib", []);
    const libSha = git(lib.clone, "rev-parse", "HEAD");
    git(lib.clone, "push", "-q", "origin", `${libSha}:refs/tags/v0.2.0`); // the name is taken, at another commit
    const repo = (clone: string, name: string, sha: string): RunRepo => ({
      key: `o/${name}`,
      name,
      slug: `o/${name}`,
      path: clone,
      defaultBranch: "main",
      mode: "ci-release",
      packages: [],
      tag: "v0.2.0",
      upstream: [],
      bumps: [],
      lockFiles: [],
      staticVersion: false,
      phase: "tag",
      since: new Date().toISOString(),
      problem: null,
      note: null,
      pushing: true,
      sha,
      version: null,
      runUrl: null,
    });
    const file = path.join(root, "release-run.json");
    const saved: ReleaseRun = {
      id: "r1",
      batch: { id: "r1", label: "Release run" },
      startedAt: new Date().toISOString(),
      endedAt: null,
      state: "running",
      repos: [
        repo(core.clone, "core", coreSha),
        repo(app.clone, "app", appSha),
        repo(lib.clone, "lib", "f".repeat(40)),
      ],
    };
    writeFileSync(file, JSON.stringify(saved));
    const pushed: string[] = [];
    const { board } = stubBoard();
    const runner = new ReleaseRunner({
      board,
      ci: { tagRuns: async () => [] },
      history: new ActionHistory(":memory:"),
      file,
      train: async () => [],
      push: async (_cwd, _sha, tag) => void pushed.push(tag),
      intervals: ZERO,
    });
    await runner.load();
    runner.stop();
    const [settledCore, settledApp, settledLib] = runner.current?.repos ?? [];
    expect(settledCore).toMatchObject({ phase: "workflow", pushing: false, problem: null });
    expect(settledApp).toMatchObject({ phase: "tag", pushing: false, sha: null, problem: { kind: "failed" } });
    expect(settledApp?.problem?.message).toContain("origin does not have it");
    // the planned tag is taken: the user can change the tag, then retry
    expect(settledLib).toMatchObject({ phase: "tag", sha: null, problem: { kind: "failed" } });
    expect(settledLib?.problem?.message).toContain("delete it on origin or change the tag");
    await runner.setTag("o/lib", "v0.2.1");
    expect(settledLib?.tag).toBe("v0.2.1");
    expect(pushed).toEqual([]);
    expect(JSON.parse(readFileSync(file, "utf8")).repos[1].pushing).toBe(false);
  });
});

describe("release run routes", () => {
  it("answers with the run, or the refusal and its status", async () => {
    const { board } = stubBoard();
    const ci = { tagRuns: async () => [] } as unknown as CiProvider;
    const history = new ActionHistory(":memory:");
    const runner = new ReleaseRunner({ board, ci, history, file: null, train: async () => [release("o/core")] });
    const app = createApp(
      board as unknown as Board,
      new Cache(":memory:"),
      ci,
      new Remote(4318, null),
      undefined,
      history,
      runner,
    );
    const post = (url: string, body: unknown) =>
      app.request(
        url,
        {
          method: "POST",
          headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        { local: true },
      );
    expect((await post("/api/releases/run", { repos: [] })).status).toBe(400);
    expect((await post("/api/releases/run/cancel", {})).status).toBe(409);
    // core has no clone on this board
    const refused = await post("/api/releases/run", { repos: [{ key: "o/core", tag: "v0.2.0" }] });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain("no clone");
    expect((await post("/api/releases/run/retry", { key: "o/core" })).status).toBe(409);
  });
});

describe("registry", () => {
  it("asks npm for a package by its name as written", async () => {
    const urls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ versions: { "1.0.0": {} } }), { status: 200 });
    }) as typeof fetch;
    try {
      expect(await publishedVersions("npm", "JSONStream")).toEqual(["1.0.0"]);
      expect(await publishedVersions("npm", "@scope/Pkg")).toEqual(["1.0.0"]);
    } finally {
      globalThis.fetch = real;
    }
    expect(urls).toEqual(["https://registry.npmjs.org/JSONStream", "https://registry.npmjs.org/@scope%2fPkg"]);
  });
});
