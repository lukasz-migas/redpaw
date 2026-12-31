import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MissingFile } from "../src/server/commits.ts";
import { readLocalRepos } from "../src/server/git.ts";
import {
  backgroundFetch,
  bulk,
  bulkSyncPreview,
  checkoutPull,
  commit,
  createWorktree,
  editorUrl,
  fetchRepo,
  fileDiff,
  listChanges,
  mergeBaseInto,
  parseChanges,
  pull,
  pullBranch,
  pullConflicts,
  push,
  runPreCommit,
  startBranch,
  switchBranch,
  worktreeBlob,
  worktreeRefs,
} from "../src/server/gitActions.ts";
import { worktreeDir } from "../src/shared/board.ts";
import type { BulkResult, BulkSyncPreview, BulkSyncTarget, LocalRepo } from "../src/shared/types.ts";

async function runSync(repos: LocalRepo[], rows: BulkSyncPreview[]): Promise<BulkResult[]> {
  const selected = new Map<string, BulkSyncTarget[]>();
  for (const { target, skip } of rows) {
    if (skip) continue;
    selected.set(target.clone, [...(selected.get(target.clone) ?? []), target]);
  }
  const results: BulkResult[] = [];
  await bulk(
    selected,
    (target) => {
      const repo = repos.find((repo) => repo.path === target.clone);
      if (!repo) throw new Error("Missing clone in fixture");
      return { repo, worktree: repo.worktrees.find((worktree) => worktree.path === target.path) ?? null };
    },
    (_target, _repo, _worktree, run) => run(),
    async (result) => {
      results.push(result);
    },
  );
  return results;
}

describe("parseChanges", () => {
  it("reports a copy as an addition without selecting the source", () => {
    const output = "2 C. N... 100644 100644 100644 aaa aaa C100 copy.ts\0source.ts\0";
    expect(parseChanges(output)).toEqual([{ path: "copy.ts", kind: "added", staged: true }]);
  });

  it("reads every record type, including paths with spaces and renames", () => {
    const output = [
      "1 .M N... 100644 100644 100644 aaa bbb src/my file.ts",
      "1 A. N... 000000 100644 100644 000 bbb added.ts",
      "1 .D N... 100644 100644 000000 aaa aaa gone.ts",
      "2 R. N... 100644 100644 100644 aaa bbb R100 new name.ts",
      "old name.ts",
      "u UU N... 100644 100644 100644 100644 aaa bbb ccc clash.ts",
      "? notes/",
      "",
    ].join("\0");
    expect(parseChanges(output)).toEqual([
      { path: "added.ts", kind: "added", staged: true },
      { path: "clash.ts", kind: "conflicted", staged: false },
      { path: "gone.ts", kind: "deleted", staged: false },
      { path: "new name.ts", from: "old name.ts", kind: "renamed", staged: true },
      { path: "notes/", kind: "untracked", staged: false },
      { path: "src/my file.ts", kind: "modified", staged: false },
    ]);
  });
});

describe("fileDiff", () => {
  let dir: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" }).toString().trim();
  const write = (file: string, text: string) => writeFileSync(path.join(dir, file), text);

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-diff-")));
    git("init", "-q", "-b", "main");
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("diffs against the empty tree before the first commit", async () => {
    write("a.txt", "one\n");
    git("add", "a.txt");
    expect(await fileDiff(dir, "a.txt")).toContain("+one");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "first");
  });

  it("shows tracked changes and diffs each untracked file on its own", async () => {
    write("a.txt", "two\n");
    write("new.txt", "fresh\n");
    mkdirSync(path.join(dir, "notes"));
    write("notes/x.md", "x\n");

    const modified = await fileDiff(dir, "a.txt");
    expect(modified).toContain("-one");
    expect(modified).toContain("+two");
    expect(await fileDiff(dir, "new.txt")).toContain("+fresh");
    expect(await fileDiff(dir, "notes/x.md")).toMatch(/notes\/x\.md[\s\S]*\+x/);
  });

  it("refuses a path that is not a change", async () => {
    await expect(fileDiff(dir, "../etc/passwd")).rejects.toThrow("Not a changed file");
  });
});

describe("checkoutPull", () => {
  let dir: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" }).toString().trim();

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-checkout-")));
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    git("add", "a.txt");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "first");
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("goes ahead with new files inside a submodule, which a checkout leaves alone", async () => {
    const commitAs = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
    git("-c", "protocol.file.allow=always", "submodule", "add", "-q", dir, "vendor");
    git(...commitAs, "commit", "-qm", "add a submodule");
    writeFileSync(path.join(dir, "vendor", "a.txt"), "built\n");
    writeFileSync(path.join(dir, "vendor", "build.log"), "output\n");
    // a stand-in for gh, first on the PATH, so that nothing is asked of GitHub
    const bin = path.join(dir, ".git", "fake-bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$@" > "${path.join(bin, "args")}"\nexit 0\n`);
    chmodSync(path.join(bin, "gh"), 0o755);
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
    try {
      await expect(checkoutPull(dir, 1, "Org/App")).resolves.toBeUndefined();
      // the repo is named, so gh does not pick another remote's
      expect(readFileSync(path.join(bin, "args"), "utf8").trim()).toBe("pr checkout 1 --repo Org/App");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses while tracked files have changes, which would follow to the other branch", async () => {
    writeFileSync(path.join(dir, "a.txt"), "two\n");
    await expect(checkoutPull(dir, 1, "Org/App")).rejects.toThrow("uncommitted changes");
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  });
});

describe("worktreeBlob", () => {
  let dir: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" }).toString().trim();
  const write = (file: string, bytes: string) => writeFileSync(path.join(dir, file), bytes);

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-image-")));
    git("init", "-q", "-b", "main");
    write("logo.png", "old");
    write("gone.png", "gone");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@x", "-c", "commit.gpgsign=false", "commit", "-qm", "first");
    write("logo.png", "new");
    write("fresh.png", "fresh");
    rmSync(path.join(dir, "gone.png"));
    symlinkSync("/etc/hosts", path.join(dir, "link.png"));
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reads HEAD before and the disk after", async () => {
    expect((await worktreeBlob(dir, "logo.png", "before")).toString()).toBe("old");
    expect((await worktreeBlob(dir, "logo.png", "after")).toString()).toBe("new");
    expect((await worktreeBlob(dir, "fresh.png", "after")).toString()).toBe("fresh");
    expect((await worktreeBlob(dir, "gone.png", "before")).toString()).toBe("gone");
  });

  it("has no before for a new file and no after for a deleted one", async () => {
    await expect(worktreeBlob(dir, "fresh.png", "before")).rejects.toThrow(MissingFile);
    await expect(worktreeBlob(dir, "gone.png", "after")).rejects.toThrow(MissingFile);
  });

  it("never follows a link, and refuses unchanged files and other kinds of file", async () => {
    await expect(worktreeBlob(dir, "link.png", "after")).rejects.toThrow("not a file on disk");
    await expect(worktreeBlob(dir, "../x.png", "after")).rejects.toThrow("Not a changed file");
    await expect(worktreeBlob(dir, "notes.txt", "after")).rejects.toThrow("Not a file the diff can show");
  });
});

describe("pullConflicts", () => {
  let root: string;
  let dir: string;
  let head: string;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  const commitAs = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
  const write = (cwd: string, file: string, text: string) => writeFileSync(path.join(cwd, file), text);

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-conflicts-")));
    git(root, "init", "--bare", "-q", "-b", "main", "upstream.git");
    git(root, "clone", "-q", "upstream.git", "app");
    dir = path.join(root, "app");
    git(dir, "config", "user.name", "t");
    git(dir, "config", "user.email", "t@example.com");
    write(dir, "a.txt", "one\n");
    write(dir, "b.txt", "one\n");
    write(dir, "c.txt", "one\n");
    git(dir, "add", ".");
    git(dir, ...commitAs, "commit", "-qm", "first");
    git(dir, "push", "-q", "-u", "origin", "HEAD:main");
    // the pull request's head, kept where GitHub keeps it and not as a branch of the clone
    git(dir, "switch", "-q", "-c", "feature");
    write(dir, "a.txt", "feature\n");
    write(dir, "b.txt", "feature\n");
    git(dir, ...commitAs, "commit", "-qam", "feature");
    head = git(dir, "rev-parse", "HEAD");
    git(dir, "push", "-q", "origin", "HEAD:refs/pull/7/head");
    git(dir, "switch", "-q", "main");
    git(dir, "branch", "-q", "-D", "feature");
    // main moves on origin after the clone last fetched, so only a fetch sees the conflict
    git(root, "clone", "-q", "upstream.git", "other");
    const other = path.join(root, "other");
    write(other, "a.txt", "main\n");
    write(other, "c.txt", "main\n");
    git(other, ...commitAs, "commit", "-qam", "main");
    git(other, "push", "-q", "origin", "HEAD:main");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("fetches the base and the head and merges them in memory, leaving the worktree alone", async () => {
    const before = git(dir, "rev-parse", "HEAD");
    expect(await pullConflicts(dir, null, 7, "main")).toEqual({ files: ["a.txt"], inProgress: false });
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("answers with the unmerged files of a worktree that is mid-merge, and none once resolved", async () => {
    git(dir, "switch", "-q", "-c", "feature", head);
    expect(() => git(dir, ...commitAs, "merge", "-q", "origin/main")).toThrow();
    expect(await pullConflicts(dir, dir, 7, "main")).toEqual({ files: ["a.txt"], inProgress: true });
    write(dir, "a.txt", "resolved\n");
    git(dir, "add", "a.txt");
    expect(await pullConflicts(dir, dir, 7, "main")).toEqual({ files: [], inProgress: true });
    git(dir, "merge", "--abort");
  });

  it("refuses a base that is not a branch name", async () => {
    await expect(pullConflicts(dir, null, 7, "--upload-pack=x")).rejects.toThrow("Not a branch name");
    await expect(pullConflicts(dir, null, 7, "bad..name")).rejects.toThrow();
  });

  it("merges the base in without committing, leaving the markers in the conflicting files", async () => {
    // on the feature branch, which the test before checked out
    expect(await mergeBaseInto(dir, "main", head)).toEqual({ files: ["a.txt"], inProgress: true });
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toContain("<<<<<<<");
    // c.txt merged cleanly and waits in the index for the user's commit
    expect(git(dir, "diff", "--cached", "--name-only")).toContain("c.txt");
    await expect(mergeBaseInto(dir, "main", head)).rejects.toThrow("already in progress");
    git(dir, "merge", "--abort");
  });

  it("refuses with uncommitted changes, no branch, the base itself or a head that is not the pull request's", async () => {
    write(dir, "b.txt", "local\n");
    await expect(mergeBaseInto(dir, "main", head)).rejects.toThrow("uncommitted changes");
    git(dir, "checkout", "--", "b.txt");
    git(dir, "switch", "-q", "--detach");
    await expect(mergeBaseInto(dir, "main", head)).rejects.toThrow("No branch is checked out");
    git(dir, "switch", "-q", "main");
    await expect(mergeBaseInto(dir, "main", head)).rejects.toThrow("has main itself checked out");
    git(dir, "switch", "-q", "feature");
    await expect(mergeBaseInto(dir, "main", "f".repeat(40))).rejects.toThrow("Pull or push first");
  });

  it("refuses when the base is already merged in", async () => {
    git(dir, "switch", "-q", "-c", "caught-up", "origin/main");
    const tip = git(dir, "rev-parse", "HEAD");
    await expect(mergeBaseInto(dir, "main", tip)).rejects.toThrow("already has origin/main merged in");
    expect(git(dir, "status", "--porcelain")).toBe("");
    git(dir, "switch", "-q", "feature");
  });
});

describe("switchBranch", () => {
  let root: string;
  let dir: string;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  const commitAs = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
  const write = (file: string, text: string) => writeFileSync(path.join(dir, file), text);
  const branch = () => git(dir, "rev-parse", "--abbrev-ref", "HEAD");

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-switch-")));
    git(root, "init", "--bare", "-q", "-b", "main", "upstream.git");
    git(root, "clone", "-q", "upstream.git", "app");
    dir = path.join(root, "app");
    write("a.txt", "one\n");
    write("b.txt", "one\n");
    git(dir, "add", ".");
    git(dir, ...commitAs, "commit", "-qm", "first");
    git(dir, "push", "-q", "-u", "origin", "HEAD:main");
    // a branch that exists only on the remote
    git(dir, "switch", "-q", "-c", "remote-only");
    write("b.txt", "remote\n");
    git(dir, ...commitAs, "commit", "-qam", "on the remote");
    git(dir, "push", "-q", "origin", "remote-only");
    git(dir, "switch", "-q", "main");
    git(dir, "branch", "-q", "-D", "remote-only");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("creates a branch at HEAD and brings uncommitted changes along", async () => {
    write("a.txt", "changed on main\n");
    write("new.txt", "new\n");
    const head = git(dir, "rev-parse", "HEAD");

    await switchBranch(dir, "feat/feature-x", true);

    expect(branch()).toBe("feat/feature-x");
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect((await listChanges(dir)).map((change) => change.path)).toEqual(["a.txt", "new.txt"]);
  });

  it("switches to an existing branch, changes and all", async () => {
    await switchBranch(dir, "main", false);
    expect(branch()).toBe("main");
    expect((await listChanges(dir)).map((change) => change.path)).toEqual(["a.txt", "new.txt"]);
  });

  it("refuses when the changes would be overwritten, and leaves them where they are", async () => {
    write("b.txt", "clashes with remote-only\n");
    await expect(switchBranch(dir, "origin/remote-only", false)).rejects.toThrow();
    expect(branch()).toBe("main");
    expect((await listChanges(dir)).map((change) => change.path)).toEqual(["a.txt", "b.txt", "new.txt"]);
    git(dir, "checkout", "-q", "--", "b.txt");
  });

  it("checks out a remote branch as a local branch that tracks it", async () => {
    await switchBranch(dir, "origin/remote-only", false);
    expect(branch()).toBe("remote-only");
    expect(git(dir, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/remote-only");
  });

  it("refuses bad names, a name that is taken and branches the repo does not have", async () => {
    const names = ["-f", "bad name", "@{-1}", "a..b", "HEAD"];
    const answers = await Promise.all(
      names.map((name) =>
        switchBranch(dir, name, true).then(
          () => "switched",
          (error: Error) => error.message,
        ),
      ),
    );
    expect(answers).toEqual(names.map((name) => `Not a valid branch name: ${name}`));
    await expect(switchBranch(dir, "main", true)).rejects.toThrow("already exists");
    await expect(switchBranch(dir, "nope", false)).rejects.toThrow("No such branch");
    await expect(switchBranch(dir, "--orphan", false)).rejects.toThrow("No such branch");
    expect(branch()).toBe("remote-only");
  });
});

describe("startBranch", () => {
  let root: string;
  let dir: string;
  let other: string;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  const commitAs = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
  const write = (file: string, text: string) => writeFileSync(path.join(dir, file), text);
  const branchOf = (cwd: string) => git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
  const upstreamOf = (cwd: string) => {
    try {
      return git(cwd, "rev-parse", "--abbrev-ref", "@{upstream}");
    } catch {
      return null;
    }
  };

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-start-")));
    git(root, "init", "--bare", "-q", "-b", "main", "upstream.git");
    git(root, "clone", "-q", "upstream.git", "app");
    dir = path.join(root, "app");
    write("a.txt", "one\n");
    git(dir, "add", ".");
    git(dir, ...commitAs, "commit", "-qm", "first");
    git(dir, "push", "-q", "-u", "origin", "HEAD:main");
    // someone else moves main on and pushes a branch; this clone has not fetched either
    git(root, "clone", "-q", "upstream.git", "other");
    other = path.join(root, "other");
    writeFileSync(path.join(other, "b.txt"), "two\n");
    git(other, "add", ".");
    git(other, ...commitAs, "commit", "-qm", "second");
    git(other, "push", "-q", "origin", "HEAD:main", "HEAD:refs/heads/12-taken");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("names the new worktree after the clone and the branch", () => {
    expect(worktreeDir("/code/app", "12-crash")).toBe("/code/app-12-crash");
    expect(worktreeDir("/code/app", "feat/x")).toBe("/code/app-feat-x");
    expect(worktreeDir("/code/app/", "12-crash")).toBe("/code/app-12-crash");
  });

  it("starts a branch in a new worktree from the freshly fetched default branch, without an upstream", async () => {
    const started = await startBranch(dir, null, "12-crash", "main");
    expect(started.path).toBe(path.join(root, "app-12-crash"));
    expect(started.sha).toBe(git(other, "rev-parse", "HEAD"));
    expect(branchOf(started.path)).toBe("12-crash");
    expect(git(started.path, "rev-parse", "HEAD")).toBe(started.sha);
    expect(upstreamOf(started.path)).toBeNull();
    // the main clone stays where it was
    expect(branchOf(dir)).toBe("main");
  });

  it("starts a branch in a worktree without changes to tracked files; untracked files come along", async () => {
    write("notes.txt", "mine\n");
    const started = await startBranch(dir, dir, "13-in-place", "main");
    expect(started.path).toBe(dir);
    expect(branchOf(dir)).toBe("13-in-place");
    expect(git(dir, "rev-parse", "HEAD")).toBe(git(dir, "rev-parse", "origin/main"));
    expect(upstreamOf(dir)).toBeNull();
    expect((await listChanges(dir)).map((change) => change.path)).toEqual(["notes.txt"]);
  });

  it("refuses a worktree with uncommitted changes, and leaves it alone", async () => {
    write("a.txt", "changed\n");
    await expect(startBranch(dir, dir, "14-dirty", "main")).rejects.toThrow("uncommitted changes");
    expect(branchOf(dir)).toBe("13-in-place");
    git(dir, "checkout", "-q", "--", "a.txt");
  });

  it("refuses names that are taken, here or on origin, a folder that exists and bad names", async () => {
    await expect(startBranch(dir, null, "12-crash", "main")).rejects.toThrow(/already exists/);
    await expect(startBranch(dir, dir, "main", "main")).rejects.toThrow("A branch named main already exists");
    await expect(startBranch(dir, dir, "12-taken", "main")).rejects.toThrow(
      "origin already has a branch named 12-taken",
    );
    mkdirSync(path.join(root, "app-15-folder"));
    await expect(startBranch(dir, null, "15-folder", "main")).rejects.toThrow("already exists");
    await expect(startBranch(dir, null, "-f", "main")).rejects.toThrow("Not a valid branch name");
    await expect(startBranch(dir, null, "@{-1}", "main")).rejects.toThrow("Not a valid branch name");
    await expect(startBranch(dir, dir, "16-nobase", "nope")).rejects.toThrow("origin has no branch nope");
    expect(git(dir, "branch", "--list", "15-folder", "16-nobase")).toBe("");
    expect(branchOf(dir)).toBe("13-in-place");
  });
});

describe("createWorktree", () => {
  let root: string;
  let clone: string;
  let initial: string;
  let prHead: string;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  const commitArgs = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit"];

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-worktree-")));
    const upstream = path.join(root, "upstream.git");
    git(root, "init", "--bare", "-q", "-b", "main", upstream);
    git(root, "clone", "-q", upstream, "app");
    clone = path.join(root, "app");
    writeFileSync(path.join(clone, "a.txt"), "original\n");
    git(clone, "add", "a.txt");
    git(clone, ...commitArgs, "-qm", "initial");
    initial = git(clone, "rev-parse", "HEAD");
    git(clone, "push", "-q", "-u", "origin", "HEAD:main");
    git(clone, "tag", "release");
    git(clone, "branch", "topic");

    git(root, "clone", "-q", upstream, "fork");
    const fork = path.join(root, "fork");
    git(fork, ...commitArgs, "--allow-empty", "-qm", "fork contribution");
    prHead = git(fork, "rev-parse", "HEAD");
    git(fork, "push", "-q", "origin", "HEAD:refs/pull/17/head");
    const githubUrl = "https://github.com/Org/App.git";
    git(clone, "remote", "set-url", "origin", githubUrl);
    git(clone, "config", `url.${upstream}.insteadOf`, githubUrl);
    writeFileSync(path.join(clone, "a.txt"), "local edits\n");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("opens an existing branch while preserving the main checkout and its changes", async () => {
    expect(await worktreeRefs(clone)).toEqual(
      expect.arrayContaining(["refs/heads/topic", "refs/remotes/origin/main", "refs/tags/release"]),
    );
    const result = await createWorktree(clone, "topic", null);
    expect(result.path).toBe(path.join(root, "app-topic"));
    expect(git(result.path, "symbolic-ref", "HEAD")).toBe("refs/heads/topic");
    expect(git(clone, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(readFileSync(path.join(clone, "a.txt"), "utf8")).toBe("local edits\n");
    expect(readFileSync(path.join(result.path, "a.txt"), "utf8")).toBe("original\n");
  });

  it("creates a branch from a tagged commit without setting an upstream", async () => {
    const result = await createWorktree(clone, "fix/release", "refs/tags/release");
    expect(result.path).toBe(path.join(root, "app-fix-release"));
    expect(git(result.path, "symbolic-ref", "HEAD")).toBe("refs/heads/fix/release");
    expect(git(result.path, "rev-parse", "HEAD")).toBe(initial);
    expect(git(clone, "for-each-ref", "--format=%(upstream)", "refs/heads/fix/release")).toBe("");
  });

  it("refuses occupied branches, existing destinations and refs outside the picker", async () => {
    const occupied = worktreeDir(clone, "occupied");
    mkdirSync(occupied);
    await expect(createWorktree(clone, "main", null)).rejects.toThrow(`already checked out in ${clone}`);
    await expect(createWorktree(clone, "occupied", "HEAD")).rejects.toThrow("destination");
    await expect(createWorktree(clone, "wrong-ref", "refs/heads/main~0")).rejects.toThrow("Choose a branch or tag");
    expect(git(clone, "branch", "--list", "occupied", "wrong-ref")).toBe("");
    expect(statSync(occupied).isDirectory()).toBe(true);
  });

  it("uses the base repository's PR ref for a fork head and refuses a stale preview", async () => {
    const pull = { slug: "org/app", number: 17, sha: prHead };
    git(clone, "fetch", "origin", "main");
    const fetchHead = git(clone, "rev-parse", "FETCH_HEAD");
    await expect(createWorktree(clone, "pr-stale", { ...pull, sha: initial })).rejects.toThrow("head changed");
    expect(git(clone, "branch", "--list", "pr-stale")).toBe("");
    const result = await createWorktree(clone, "pr-17", pull);
    expect(git(result.path, "rev-parse", "HEAD")).toBe(prHead);
    expect(git(result.path, "symbolic-ref", "HEAD")).toBe("refs/heads/pr-17");
    expect(git(clone, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(git(clone, "rev-parse", "FETCH_HEAD")).toBe(fetchHead);
    expect(git(clone, "for-each-ref", "refs/redpaw")).toBe("");
    expect(readFileSync(path.join(clone, "a.txt"), "utf8")).toBe("local edits\n");
  });
});

describe("editorUrl", () => {
  it("builds the address each editor opens at a line", () => {
    expect(editorUrl("vscode", "/r/my app/a#b.ts", 12)).toBe("vscode://file/r/my%20app/a%23b.ts:12");
    expect(editorUrl("cursor", "/r/a.ts", 3)).toBe("cursor://file/r/a.ts:3");
    expect(editorUrl("zed", "/r/a.ts", 3)).toBe("zed://file/r/a.ts:3");
    expect(editorUrl("pycharm", "/r/my app/a&b.py", 7)).toBe("pycharm://open?file=%2Fr%2Fmy%20app%2Fa%26b.py&line=7");
  });
});

describe("write actions on real repos", () => {
  let root: string;
  let app: string;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  /** A clone of upstream.git that can commit without any global git config. */
  const clone = (name: string): string => {
    git(root, "clone", "upstream.git", name);
    const dir = path.join(root, name);
    git(dir, "config", "user.name", "t");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "commit.gpgsign", "false");
    return dir;
  };
  const write = (dir: string, file: string, text: string) => writeFileSync(path.join(dir, file), text);
  const committedFiles = (dir: string) => git(dir, "show", "--name-only", "--format=", "HEAD").split("\n").sort();

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-write-")));
    git(root, "init", "--bare", "-b", "main", "upstream.git");
    app = clone("app");
    write(app, "a.txt", "one\n");
    write(app, "keep.txt", "keep\n");
    git(app, "add", ".");
    git(app, "commit", "-m", "first");
    git(app, "push", "-u", "origin", "HEAD:main");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("reports the linked worktree that needs dependencies when its pre-commit hook refuses", async () => {
    mkdirSync(path.join(root, "hook-test"));
    const repo = clone(path.join("hook-test", "clone"));
    const worktree = path.join(root, "hook-test", "linked worktree");
    git(repo, "worktree", "add", "-b", "topic", worktree);
    const hook = path.join(repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, readFileSync(new URL("../.githooks/pre-commit", import.meta.url)), { mode: 0o755 });
    // Linked worktrees have a .git file, so share the clone's hooks by absolute path.
    git(repo, "config", "core.hooksPath", path.dirname(hook));
    write(worktree, "a.txt", "two\n");

    await expect(commit(worktree, ["a.txt"], "second")).rejects.toThrow(
      /Run 'npm ci' in .*linked worktree, then retry the commit\./,
    );
    expect(git(worktree, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
  });

  it("commits only the chosen files and leaves other staged work alone", async () => {
    write(app, "a.txt", "two\n");
    write(app, "new file.txt", "new\n");
    write(app, "other.txt", "staged by the user\n");
    git(app, "add", "other.txt");

    await commit(app, ["a.txt", "new file.txt"], "second");

    expect(git(app, "log", "-1", "--format=%s")).toBe("second");
    expect(committedFiles(app)).toEqual(["a.txt", "new file.txt"]);
    expect(await listChanges(app)).toEqual([{ path: "other.txt", kind: "added", staged: true }]);
    git(app, "rm", "--cached", "-q", "other.txt");
    rmSync(path.join(app, "other.txt"));
  });

  it("commits a staged rename and an unstaged deletion", async () => {
    git(app, "mv", "a.txt", "b.txt");
    rmSync(path.join(app, "keep.txt"));
    expect(await listChanges(app)).toEqual([
      { path: "b.txt", from: "a.txt", kind: "renamed", staged: true },
      { path: "keep.txt", kind: "deleted", staged: false },
    ]);

    await commit(app, ["b.txt", "keep.txt"], "rename and delete");

    expect(await listChanges(app)).toEqual([]);
    expect(git(app, "ls-files").split("\n").sort()).toEqual(["b.txt", "new file.txt"]);
  });

  it("refuses a partial commit that would re-add an ignored working copy", async () => {
    const repo = clone(".ignored-removal");
    const head = git(repo, "rev-parse", "HEAD");
    write(repo, ".git/info/exclude", "a.txt\n");
    git(repo, "rm", "--cached", "a.txt");
    write(repo, "a.txt", "ignored working copy\n");
    await expect(commit(repo, ["a.txt"], "remove from tracking")).rejects.toThrow("still exists on disk");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "diff", "--cached", "--name-status")).toBe("D\ta.txt");
  });

  it("refuses files that are not changed, an empty selection and an empty message", async () => {
    write(app, "b.txt", "three\n");
    await expect(commit(app, ["nope.txt"], "x")).rejects.toThrow("Not a changed file");
    await expect(commit(app, [":(glob)**"], "x")).rejects.toThrow("Not a changed file");
    await expect(commit(app, [], "x")).rejects.toThrow("No files selected");
    await expect(commit(app, ["b.txt"], "  ")).rejects.toThrow("empty");
    expect(git(app, "log", "-1", "--format=%s")).toBe("rename and delete");
    await commit(app, ["b.txt"], "third");
  });

  it("commits one file in a new directory and treats pattern characters in names literally", async () => {
    mkdirSync(path.join(app, "docs"));
    write(app, "docs/guide.md", "guide\n");
    write(app, "docs/notes.md", "notes\n");
    write(app, "odd[1]*.txt", "odd\n");
    write(app, "odd1x.txt", "would match odd[1]*.txt as a pattern\n");
    expect((await listChanges(app)).map((change) => change.path)).toEqual([
      "docs/guide.md",
      "docs/notes.md",
      "odd[1]*.txt",
      "odd1x.txt",
    ]);

    await commit(app, ["docs/guide.md", "odd[1]*.txt"], "folder and odd name");

    expect(committedFiles(app)).toEqual(["docs/guide.md", "odd[1]*.txt"]);
    expect(await listChanges(app)).toEqual([
      { path: "docs/notes.md", kind: "untracked", staged: false },
      { path: "odd1x.txt", kind: "untracked", staged: false },
    ]);
    rmSync(path.join(app, "docs/notes.md"));
    rmSync(path.join(app, "odd1x.txt"));
  });

  it("makes the first commit of a new repo", async () => {
    git(root, "init", "-b", "main", "fresh");
    const fresh = path.join(root, "fresh");
    git(fresh, "config", "user.name", "t");
    git(fresh, "config", "user.email", "t@example.com");
    git(fresh, "config", "commit.gpgsign", "false");
    write(fresh, "p.txt", "p\n");
    write(fresh, "q.txt", "q\n");
    await commit(fresh, ["p.txt"], "initial");
    expect(committedFiles(fresh)).toEqual(["p.txt"]);
    expect(await listChanges(fresh)).toEqual([{ path: "q.txt", kind: "untracked", staged: false }]);
  });

  it("concludes a merge once its conflicts are resolved", async () => {
    git(root, "init", "-b", "main", "merging");
    const repo = path.join(root, "merging");
    git(repo, "config", "user.name", "t");
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "config", "commit.gpgsign", "false");
    write(repo, "clash.txt", "base\n");
    write(repo, "clean.txt", "base\n");
    write(repo, "removed.txt", "base\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "base");
    git(repo, "switch", "-q", "-c", "side");
    write(repo, "clash.txt", "side\n");
    write(repo, "clean.txt", "side\n");
    git(repo, "rm", "removed.txt");
    git(repo, "commit", "-am", "on side");
    git(repo, "switch", "-q", "main");
    write(repo, "clash.txt", "main\n");
    git(repo, "commit", "-am", "on main");
    expect(() => git(repo, "merge", "side")).toThrow();

    write(repo, "clash.txt", "resolved\n");
    git(repo, "add", "clash.txt"); // marked resolved, as an editor's merge tool does
    write(repo, "later.txt", "not part of the merge\n");
    git(repo, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(path.join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\ngit diff --cached --name-status\n", {
      mode: 0o755,
    });
    const files = ["clash.txt", "removed.txt"];
    expect(await runPreCommit(repo, files)).toMatchObject({
      error: null,
      output: expect.stringContaining("D\tremoved.txt"),
    });
    await commit(repo, files, "merge side");

    expect(git(repo, "log", "-1", "--format=%s")).toBe("merge side");
    expect(git(repo, "log", "-1", "--format=%P").split(" ")).toHaveLength(2);
    expect(git(repo, "show", "HEAD:clash.txt")).toBe("resolved");
    expect(git(repo, "show", "HEAD:clean.txt")).toBe("side");
    expect(await listChanges(repo)).toEqual([{ path: "later.txt", kind: "untracked", staged: false }]);
  });

  it("pushes to the upstream, and publishes a branch that has none", async () => {
    await push(app);
    expect(git(root, "--git-dir=upstream.git", "log", "-1", "--format=%s", "main")).toBe("folder and odd name");

    git(app, "switch", "-q", "-c", "feature");
    write(app, "b.txt", "feature\n");
    await commit(app, ["b.txt"], "on feature");
    await push(app);
    expect(git(root, "--git-dir=upstream.git", "log", "-1", "--format=%s", "feature")).toBe("on feature");
    expect(git(app, "rev-parse", "--abbrev-ref", "feature@{upstream}")).toBe("origin/feature");
    git(app, "switch", "-q", "main");
  });

  it("pulls a fast-forward and refuses anything else", async () => {
    const other = clone("other");
    write(other, "from-other.txt", "1\n");
    git(other, "add", ".");
    git(other, "commit", "-m", "from other");
    git(other, "push");

    await fetchRepo(app);
    expect(git(app, "rev-list", "--count", "HEAD..origin/main")).toBe("1");
    await pull(app);
    expect(git(app, "log", "-1", "--format=%s")).toBe("from other");

    // diverge: one new commit on each side
    write(other, "from-other.txt", "2\n");
    git(other, "commit", "-am", "other again");
    git(other, "push");
    write(app, "b.txt", "local\n");
    await commit(app, ["b.txt"], "local only");
    await expect(pull(app)).rejects.toThrow();
    expect(git(app, "log", "-1", "--format=%s")).toBe("local only");
  });

  it("runs fetch and pull across repos and reports each outcome", async () => {
    const behind = clone("behind"); // cloned after the divergence, so already current
    const other = path.join(root, "other");
    write(other, "from-other.txt", "3\n");
    git(other, "commit", "-am", "third from other");
    git(other, "push");
    renameSync(path.join(root, "fresh"), path.join(root, "zz-fresh")); // no origin: skipped

    const repos = await readLocalRepos([root], []);
    const fetchPlan = await bulkSyncPreview("fetch", repos, 300_000);
    expect(fetchPlan.find((row) => row.name === "zz-fresh")?.skip).toBe("No origin remote");
    const fetched = await runSync(repos, fetchPlan);
    expect(fetched.map((result) => [result.name, result.ok]).sort()).toEqual([
      ["app", true],
      ["behind", true],
      ["other", true],
    ]);

    const again = await readLocalRepos([root], []);
    const pullPlan = await bulkSyncPreview("pull", again, 300_000);
    expect(pullPlan.find((row) => row.name === "app")).toMatchObject({
      upstream: "origin/main",
      ahead: 1,
      behind: 2,
      skip: "Branch and upstream have diverged",
    });
    const pulled = await runSync(again, pullPlan);
    expect(pulled.find((result) => result.clone === behind)?.ok).toBe(true);
    expect(git(behind, "log", "-1", "--format=%s")).toBe("third from other");
    expect(pulled.find((result) => result.clone === other)).toMatchObject({ ok: true, message: "Already up to date." });
    expect(pulled.some((result) => result.clone === app)).toBe(false);
    expect(git(app, "log", "-1", "--format=%s")).toBe("local only");
  });
});

describe("pullBranch", () => {
  let root: string;
  let app: string;
  let other: string;
  const commitAs = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-pull-branch-")));
    git(root, "init", "--bare", "-q", "-b", "main", "upstream.git");
    git(root, "clone", "-q", "upstream.git", "app");
    app = path.join(root, "app");
    git(app, ...commitAs, "commit", "-q", "--allow-empty", "-m", "first");
    git(app, "checkout", "-q", "-B", "main");
    git(app, "push", "-q", "-u", "origin", "main");
    git(app, "switch", "-q", "-c", "topic");
    git(root, "clone", "-q", "upstream.git", "other");
    other = path.join(root, "other");
    git(other, ...commitAs, "commit", "-q", "--allow-empty", "-m", "second");
    git(other, "push", "-q", "origin", "HEAD:main");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("fast-forwards a branch that is not checked out, leaving the worktree alone", async () => {
    await pullBranch(app, "main");
    expect(git(app, "rev-parse", "main")).toBe(git(other, "rev-parse", "HEAD"));
    expect(git(app, "branch", "--show-current")).toBe("topic");
  });

  it("is selectable on its own, and fetches what was not fetched yet", async () => {
    git(other, ...commitAs, "commit", "-q", "--allow-empty", "-m", "not fetched");
    git(other, "push", "-q", "origin", "HEAD:main");
    const repos = await readLocalRepos([], [app]);
    expect(repos[0]?.idleDefault).toMatchObject({ name: "main", behind: 0 });
    const preview = await bulkSyncPreview("pull", repos, 300_000);
    expect(preview).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: expect.objectContaining({ kind: "worktree", branch: "topic" }),
          skip: "No usable upstream branch",
        }),
        expect.objectContaining({ target: expect.objectContaining({ kind: "default", branch: "main" }), skip: null }),
      ]),
    );
    const results = await runSync(repos, preview);
    expect(results).toEqual([{ clone: app, path: app, name: "app (main, idle default)", ok: true, message: "Pulled" }]);
    expect(git(app, "rev-parse", "main")).toBe(git(other, "rev-parse", "HEAD"));
  });

  it("refuses a move that is not a fast-forward, and a branch without an upstream", async () => {
    git(app, ...commitAs, "commit", "-q", "--allow-empty", "-m", "local only");
    git(app, "branch", "-q", "-f", "main", "HEAD");
    git(other, ...commitAs, "commit", "-q", "--allow-empty", "-m", "third");
    git(other, "push", "-q", "origin", "HEAD:main");
    const before = git(app, "rev-parse", "main");
    await expect(pullBranch(app, "main")).rejects.toThrow(/non-fast-forward|rejected/);
    expect(git(app, "rev-parse", "main")).toBe(before);
    await expect(pullBranch(app, "topic")).rejects.toThrow(/no upstream/);
  });

  it("refuses a branch that a worktree has checked out", async () => {
    git(app, "switch", "-q", "main");
    git(app, "reset", "-q", "--keep", "origin/main~1");
    await expect(pullBranch(app, "main")).rejects.toThrow(/checked out/);
    expect(git(app, "rev-parse", "main")).toBe(git(app, "rev-parse", "origin/main~1"));
  });
});

describe("backgroundFetch", () => {
  let root = "";
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  const commitAs = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-background-fetch-")));
    git(root, "init", "--bare", "-q", "-b", "main", "upstream.git");
    git(root, "clone", "-q", "upstream.git", "other");
    const other = path.join(root, "other");
    writeFileSync(path.join(other, "a.txt"), "one\n");
    git(other, "add", ".");
    git(other, ...commitAs, "commit", "-qm", "first");
    git(other, "push", "-q", "-u", "origin", "HEAD:main");
    git(root, "clone", "-q", "upstream.git", "app");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("updates the remote-tracking branches and the time of FETCH_HEAD, never its content", async () => {
    const app = path.join(root, "app");
    const other = path.join(root, "other");
    await fetchRepo(app);
    const fetchHead = path.join(app, ".git", "FETCH_HEAD");
    const before = readFileSync(fetchHead, "utf8");
    utimesSync(fetchHead, new Date(2020, 0, 1), new Date(2020, 0, 1));
    writeFileSync(path.join(other, "a.txt"), "two\n");
    git(other, ...commitAs, "commit", "-qam", "second");
    git(other, "push", "-q");

    await backgroundFetch(app);
    expect(git(app, "rev-parse", "origin/main")).toBe(git(other, "rev-parse", "HEAD"));
    expect(readFileSync(fetchHead, "utf8")).toBe(before);
    expect(statSync(fetchHead).mtime.getFullYear()).toBeGreaterThan(2020);
  });
});
