import * as childProcess from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalScanner } from "../src/server/git.ts";
import { worktreeClonePaths } from "../src/shared/board.ts";

// pass every call through, so the test can see which git commands a scan ran
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

/** The git subcommands run since the last call, sorted. */
function ran(): string[] {
  const spy = vi.mocked(childProcess.spawn);
  const commands = spy.mock.calls.map((call) => (call[1] as string[])[1] ?? "");
  spy.mockClear();
  return commands.sort();
}

describe("LocalScanner", () => {
  let root: string;
  let app: string;
  let linked: string;
  const git = (cwd: string, ...args: string[]) =>
    childProcess
      .execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
        { cwd, encoding: "utf8", stdio: "pipe" },
      )
      .trim();
  /** Move the clone's layout stamps into the past, as if the last change was long ago. */
  const settle = () => {
    const past = new Date(Date.now() - 3_600_000);
    for (const name of ["worktrees", "config", "refs/remotes/origin/HEAD"]) {
      const file = path.join(app, ".git", name);
      if (existsSync(file)) utimesSync(file, past, past);
    }
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-scan-")));
    git(root, "init", "-q", "--bare", "-b", "main", "upstream.git");
    git(root, "clone", "-q", "upstream.git", "repos/app");
    app = path.join(root, "repos", "app");
    writeFileSync(path.join(app, "a.txt"), "one\n");
    git(app, "add", ".");
    git(app, "commit", "-qm", "first");
    git(app, "push", "-q", "-u", "origin", "HEAD:main");
    linked = path.join(root, "wt", "app-agent");
    git(app, "worktree", "add", "-q", "-b", "agent", linked, "origin/main");
    git(linked, "branch", "--unset-upstream");
    settle();
    vi.mocked(childProcess.spawn).mockClear();
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("reuses the clone layout and reruns only status when nothing changed", async () => {
    const scanner = new LocalScanner();
    const first = await scanner.scan([path.join(root, "repos")], [], []);
    expect(ran()).toEqual(["config", "log", "rev-list", "status", "status", "symbolic-ref", "worktree"]);

    const again = await scanner.scan([path.join(root, "repos")], [], []);
    expect(again).toEqual(first);
    // the agent worktree has no upstream, so its unpushed commits are still counted each time
    expect(ran()).toEqual(["rev-list", "status", "status"]);
  });

  it("sees edits and outside commits on the next pass", async () => {
    const scanner = new LocalScanner();
    const roots = [path.join(root, "repos")];
    await scanner.scan(roots, [], []);
    writeFileSync(path.join(linked, "new.txt"), "x\n");
    git(app, "commit", "-q", "--allow-empty", "-m", "second");
    ran();

    const [repo] = await scanner.scan(roots, [], []);
    expect(repo?.worktrees.find((worktree) => worktree.path === linked)?.untracked).toBe(1);
    expect(repo?.lastCommit?.subject).toBe("second");
    expect(ran()).toEqual(["log", "rev-list", "status", "status"]); // HEAD moved, so the last commit is read
  });

  it("notices worktrees added or removed by other git commands", async () => {
    const scanner = new LocalScanner();
    const roots = [path.join(root, "repos")];
    await scanner.scan(roots, [], []);
    const extra = path.join(root, "wt", "app-extra");
    git(app, "worktree", "add", "-q", "-b", "extra", extra, "origin/main");
    settle(); // even with a stamp old enough to be trusted, the change is seen

    let [repo] = await scanner.scan(roots, [], []);
    expect(repo?.worktrees.map((worktree) => worktree.path)).toEqual([app, linked, extra]);
    expect(ran()).toContain("worktree");

    git(app, "worktree", "remove", extra);
    settle();
    [repo] = await scanner.scan(roots, [], []);
    expect(repo?.worktrees.map((worktree) => worktree.path)).toEqual([app, linked]);

    rmSync(linked, { recursive: true, force: true }); // deleted without telling git
    [repo] = await scanner.scan(roots, [], []);
    expect(repo?.worktrees.map((worktree) => worktree.path)).toEqual([app]);
  });

  it("notices a new remote and a new clone under a root", async () => {
    const scanner = new LocalScanner();
    const roots = [path.join(root, "repos")];
    await scanner.scan(roots, [], []);
    git(app, "remote", "set-url", "origin", "git@github.com:Owner/App.git");
    settle();
    let repos = await scanner.scan(roots, [], []);
    expect(repos[0]?.slug).toBe("Owner/App");

    git(root, "clone", "-q", "upstream.git", "repos/second");
    repos = await scanner.scan(roots, [], []);
    expect(repos.map((repo) => repo.name)).toEqual(["app", "second"]);
  });

  it("follows the last commit of a bare clone after a commit in a worktree of its HEAD branch", async () => {
    // the usual layout for bare clones: proj/.bare, a proj/.git file naming it, worktrees beside it
    const proj = path.join(root, "proj");
    git(root, "clone", "-q", "--bare", "upstream.git", "proj/.bare");
    writeFileSync(path.join(proj, ".git"), "gitdir: ./.bare\n");
    const main = path.join(proj, "main");
    git(proj, "worktree", "add", "-q", main, "main");
    const past = new Date(Date.now() - 3_600_000);
    for (const name of ["worktrees", "config"]) utimesSync(path.join(proj, ".bare", name), past, past);
    const scanner = new LocalScanner();
    const [before] = await scanner.scan([], [proj], []);
    expect(before?.lastCommit?.subject).toBe("first");
    expect(worktreeClonePaths(before!)).toEqual([before?.path]);

    git(main, "commit", "-q", "--allow-empty", "-m", "from the worktree");
    const [after] = await scanner.refresh([main], "worktree");
    expect(after?.lastCommit?.subject).toBe("from the worktree");
  });

  it("refreshes only the worktree, the clone or the layout an action touched", async () => {
    const scanner = new LocalScanner();
    git(root, "clone", "-q", "upstream.git", "repos/other");
    await scanner.scan([path.join(root, "repos")], [], []);
    ran();

    writeFileSync(path.join(linked, "new.txt"), "x\n");
    let repos = await scanner.refresh([linked], "worktree");
    expect(repos[0]?.worktrees.find((worktree) => worktree.path === linked)?.untracked).toBe(1);
    expect(ran()).toEqual(["rev-list", "status"]);

    await scanner.refresh([app], "clone");
    expect(ran()).toEqual(["rev-list", "status", "status"]); // not the other clone

    const fresh = path.join(root, "wt", "app-fresh");
    git(app, "worktree", "add", "-q", "-b", "fresh", fresh, "origin/main");
    settle();
    ran();
    repos = await scanner.refresh([app], "layout");
    expect(repos[0]?.worktrees.map((worktree) => worktree.path)).toContain(fresh);
    expect(ran()).toContain("worktree");

    expect(await scanner.refresh(["/not/on/the/board"], "clone")).toEqual(repos);
    expect(ran()).toEqual([]);
  });
  it("shows the default branch while no worktree has it checked out, and how far behind it is", async () => {
    const scanner = new LocalScanner();
    const roots = [path.join(root, "repos")];
    let [repo] = await scanner.scan(roots, [], []);
    expect(repo?.idleDefault).toBeUndefined();

    git(app, "switch", "-q", "-c", "topic");
    git(root, "clone", "-q", "upstream.git", "elsewhere");
    const elsewhere = path.join(root, "elsewhere");
    git(elsewhere, "commit", "-q", "--allow-empty", "-m", "upstream work");
    git(elsewhere, "push", "-q", "origin", "HEAD:main");
    git(app, "fetch", "-q");
    ran();

    [repo] = await scanner.scan(roots, [], []);
    expect(repo?.idleDefault).toEqual({
      name: "main",
      head: git(app, "rev-parse", "--short=7", "main"),
      upstream: "origin/main",
      upstreamOid: git(elsewhere, "rev-parse", "HEAD"),
      ahead: 0,
      behind: 1,
    });
    // read on every pass, since a fetch moves it without touching the layout
    expect(ran()).toContain("for-each-ref");

    git(app, "switch", "-q", "main");
    [repo] = await scanner.scan(roots, [], []);
    expect(repo?.idleDefault).toBeUndefined();
  });

  it("counts the default branch as checked out where git does: a gone worktree, a rebase", async () => {
    const scanner = new LocalScanner();
    const roots = [path.join(root, "repos")];
    git(app, "switch", "-q", "-c", "topic");
    const gone = path.join(root, "wt", "app-main");
    git(app, "worktree", "add", "-q", gone, "main");
    rmSync(gone, { recursive: true, force: true });
    let [repo] = await scanner.scan(roots, [], [], true);
    expect(repo?.worktrees.map((worktree) => worktree.path)).not.toContain(gone);
    expect(repo?.idleDefault).toBeUndefined();

    git(app, "worktree", "prune");
    [repo] = await scanner.scan(roots, [], [], true);
    expect(repo?.idleDefault?.name).toBe("main");

    // a rebase of main stopped on a conflict leaves the worktree detached, main still taken
    git(app, "switch", "-q", "main");
    writeFileSync(path.join(app, "a.txt"), "main\n");
    git(app, "commit", "-qam", "main side");
    git(app, "switch", "-q", "topic");
    writeFileSync(path.join(app, "a.txt"), "topic\n");
    git(app, "commit", "-qam", "topic side");
    expect(() => git(app, "rebase", "topic", "main")).toThrow();
    [repo] = await scanner.scan(roots, [], [], true);
    expect(repo?.worktrees.find((worktree) => worktree.isMain)?.branch).toBeNull();
    expect(repo?.idleDefault).toBeUndefined();
    git(app, "rebase", "--abort");
  });

  it("follows origin/HEAD when the remote's default branch changes, without a full scan", async () => {
    const scanner = new LocalScanner();
    const roots = [path.join(root, "repos")];
    git(app, "push", "-q", "origin", "main:trunk");
    git(app, "fetch", "-q");
    git(app, "branch", "-q", "--track", "trunk", "origin/trunk");
    git(app, "remote", "set-head", "origin", "main");
    settle();
    let [repo] = await scanner.scan(roots, [], []);
    expect(repo?.idleDefault).toBeUndefined();

    git(app, "remote", "set-head", "origin", "trunk");
    settle();
    [repo] = await scanner.scan(roots, [], []);
    expect(repo?.idleDefault?.name).toBe("trunk");
  });
});
