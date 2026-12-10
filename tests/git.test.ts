import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseSlug, parseStatus, parseWorktreeList, readLocalRepos } from "../src/server/git.ts";

describe("parseSlug", () => {
  it.each([
    ["git@github.com:owner/repo.git", "owner/repo"],
    ["https://github.com/owner/repo", "owner/repo"],
    ["https://github.com/owner/repo.git", "owner/repo"],
    ["ssh://git@github.com/owner/my.repo.git", "owner/my.repo"],
    ["https://user@github.com/owner/repo/", "owner/repo"],
    ["git@gitlab.com:owner/repo.git", null],
    [null, null],
  ])("%s -> %s", (url, slug) => {
    expect(parseSlug(url)).toBe(slug);
  });
});

describe("parseStatus", () => {
  it("reads branch, upstream, counts", () => {
    const status = parseStatus(
      [
        "# branch.oid 1234567890abcdef",
        "# branch.head main",
        "# branch.upstream origin/main",
        "# branch.ab +2 -3",
        "1 .M N... 100644 100644 100644 aaa bbb src/a.ts",
        "2 R. N... 100644 100644 100644 aaa bbb R100 new.ts\told.ts",
        "u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.ts",
        "? notes.txt",
        "? scratch/",
      ].join("\n"),
    );
    expect(status).toEqual({
      branch: "main",
      head: "1234567",
      upstream: "origin/main",
      ahead: 2,
      behind: 3,
      changed: 2,
      untracked: 2,
      conflicted: 1,
    });
  });

  it("handles detached HEAD and a repo without commits", () => {
    expect(parseStatus("# branch.oid abcdef1234\n# branch.head (detached)").branch).toBeNull();
    expect(parseStatus("# branch.oid (initial)\n# branch.head main").head).toBeNull();
  });

  it("treats an upstream without ahead/behind as gone", () => {
    const status = parseStatus("# branch.oid abc\n# branch.head x\n# branch.upstream origin/x");
    expect(status.upstream).toBeNull();
  });
});

describe("parseWorktreeList", () => {
  it("lists worktrees with their branch and bare and prunable flags", () => {
    const output = [
      "worktree /repos/app\nHEAD abc\nbranch refs/heads/main",
      "worktree /wt/app-feature\nHEAD def\ndetached",
      "worktree /wt/gone\nHEAD def\nbranch refs/heads/old\nprunable gitdir file points to non-existent location",
      "worktree /repos/bare.git\nbare",
    ].join("\n\n");
    expect(parseWorktreeList(`${output}\n`)).toEqual([
      { path: "/repos/app", bare: false, prunable: false, branch: "main" },
      { path: "/wt/app-feature", bare: false, prunable: false, branch: null },
      { path: "/wt/gone", bare: false, prunable: true, branch: "old" },
      { path: "/repos/bare.git", bare: true, prunable: false, branch: null },
    ]);
  });
});

describe("readLocalRepos", () => {
  let root: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
      { cwd, stdio: "pipe" },
    );

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-")));
    // upstream.git <- app (clone, with an extra worktree) ; plain (no remote)
    git(root, "init", "--bare", "-b", "main", "upstream.git");
    git(root, "clone", "upstream.git", "app");
    const app = path.join(root, "app");
    writeFileSync(path.join(app, "a.txt"), "one\n");
    git(app, "add", ".");
    git(app, "commit", "-m", "first");
    git(app, "push", "-u", "origin", "HEAD:main");
    git(app, "remote", "set-url", "origin", "git@github.com:Owner/App.git");
    // main worktree: one unpushed commit, one modified file, one untracked file
    writeFileSync(path.join(app, "a.txt"), "two\n");
    git(app, "commit", "-am", "second");
    writeFileSync(path.join(app, "a.txt"), "three\n");
    writeFileSync(path.join(app, "new.txt"), "x\n");
    // linked worktree outside the root, on a branch with no upstream and one commit of its own
    const linked = path.join(root, "elsewhere", "app-agent");
    git(app, "worktree", "add", "-b", "agent", linked, "origin/main");
    git(linked, "branch", "--unset-upstream");
    writeFileSync(path.join(linked, "b.txt"), "agent\n");
    git(linked, "add", ".");
    git(linked, "commit", "-m", "agent work");
    git(root, "init", "-b", "main", "plain");
    writeFileSync(path.join(root, "plain", "p.txt"), "p\n");
    git(path.join(root, "plain"), "add", ".");
    git(path.join(root, "plain"), "commit", "-m", "local only");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("finds clones under a root and reports every worktree", async () => {
    const repos = await readLocalRepos([root], []);
    expect(repos.map((repo) => repo.name)).toEqual(["app", "plain"]);

    const app = repos[0]!;
    expect(app.slug).toBe("Owner/App");
    expect(app.lastCommit?.subject).toBe("second");
    expect(app.worktrees).toHaveLength(2);
    const main = app.worktrees.find((worktree) => worktree.isMain)!;
    expect(main).toMatchObject({
      branch: "main",
      upstream: "origin/main",
      ahead: 1,
      behind: 0,
      changed: 1,
      untracked: 1,
    });
    const agent = app.worktrees.find((worktree) => !worktree.isMain)!;
    // no upstream: unpushed work is still counted against the remotes
    expect(agent).toMatchObject({ branch: "agent", upstream: null, ahead: 1, changed: 0, untracked: 0 });

    const plain = repos[1]!;
    expect(plain.slug).toBeNull();
    // nowhere to push to, so nothing counts as unpushed
    expect(plain.worktrees[0]).toMatchObject({ ahead: 0, changed: 0 });
  });

  it("does not list a linked worktree as its own repo", async () => {
    const linked = path.join(root, "elsewhere", "app-agent");
    const repos = await readLocalRepos([], [linked, path.join(root, "app")]);
    expect(repos).toHaveLength(1);
    expect(repos[0]!.path).toBe(path.join(root, "app"));
  });

  it("leaves out excluded clones, also when reached through a linked worktree", async () => {
    const app = path.join(root, "app");
    const linked = path.join(root, "elsewhere", "app-agent");
    expect((await readLocalRepos([root], [], [app])).map((repo) => repo.name)).toEqual(["plain"]);
    expect(await readLocalRepos([], [linked], [app])).toEqual([]);
  });
});
