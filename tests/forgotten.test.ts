import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forgottenWork } from "../src/server/forgotten.ts";
import { FORGOTTEN_KINDS, type LocalRepo, type WorktreeState } from "../src/shared/types.ts";

describe("forgottenWork", () => {
  let root: string;
  let dir: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" }).toString().trim();
  const commit = (message: string) =>
    git("-c", "user.name=T", "-c", "user.email=t@x", "-c", "commit.gpgsign=false", "commit", "-qam", message);
  const all = new Set(FORGOTTEN_KINDS);
  const worktree = (extra: Partial<WorktreeState> = {}): WorktreeState => ({
    path: dir,
    branch: "main",
    head: "abc1234",
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    changed: 1,
    untracked: 0,
    conflicted: 0,
    isMain: true,
    ...extra,
  });
  const repo = (worktrees: WorktreeState[]): LocalRepo => ({
    path: dir,
    name: "app",
    origin: "git@github.com:org/app.git",
    slug: "org/app",
    worktrees,
    lastCommit: null,
  });

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-forgotten-")));
    dir = path.join(root, "work");
    const bare = path.join(root, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", bare]);
    execFileSync("git", ["init", "-q", "-b", "main", dir]);
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    git("add", ".");
    commit("First");
    git("remote", "add", "origin", bare);
    // a branch merged into main and pushed with it
    git("checkout", "-q", "-b", "done");
    writeFileSync(path.join(dir, "a.txt"), "two\n");
    commit("Done work");
    git("checkout", "-q", "main");
    git("merge", "-q", "--ff-only", "done");
    git("push", "-q", "origin", "main");
    git("remote", "set-head", "origin", "main");
    // a branch with a commit on no remote, not checked out
    git("checkout", "-q", "-b", "local-only");
    writeFileSync(path.join(dir, "a.txt"), "three\n");
    commit("Never pushed");
    git("checkout", "-q", "main");
    // a stash
    writeFileSync(path.join(dir, "a.txt"), "stashed\n");
    git("stash", "push", "-q", "-m", "half done");
    // a change made long ago
    writeFileSync(path.join(dir, "a.txt"), "old change\n");
    const old = new Date(Date.now() - 30 * 86_400_000);
    utimesSync(path.join(dir, "a.txt"), old, old);
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("finds every kind", async () => {
    const found = await forgottenWork(repo([worktree()]), 14, all);
    expect(found?.unpushed).toMatchObject([
      { branch: "local-only", ahead: 1, subject: "Never pushed", checkedOut: false },
    ]);
    expect(found?.stashes).toMatchObject([{ name: "stash@{0}", message: "On main: half done" }]);
    expect(found?.stale).toMatchObject([{ path: dir, branch: "main", files: 1 }]);
    expect(found?.merged).toEqual(["done"]);
  });

  it("leaves out changes made recently, the kinds not asked for, and checked out merged branches", async () => {
    const found = await forgottenWork(
      repo([worktree(), worktree({ path: `${dir}-x`, branch: "done", changed: 0 })]),
      60,
      new Set(["stale", "merged"] as const),
    );
    // the stale change is younger than 60 days, and "done" is checked out in the second worktree
    expect(found).toBeNull();
  });

  it("is null when there is nothing", async () => {
    expect(await forgottenWork(repo([worktree()]), 60, new Set(["stale"] as const))).toBeNull();
  });
});
