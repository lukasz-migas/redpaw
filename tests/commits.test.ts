import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  branchStats,
  CommitHistoryChanged,
  commitBlob,
  commitDetail,
  commitFileDiff,
  listCommits,
  listRefs,
  MissingFile,
  parseCommitFiles,
  parseLog,
  searchArgs,
} from "../src/server/commits.ts";
import { ALL_BRANCHES, parseCommitQuery } from "../src/shared/commitSearch.ts";

describe("parseLog", () => {
  it("reads fields, parents, refs and the stat line of each record", () => {
    const record = (stat: string, ...fields: string[]) => `\x1e${fields.join("\x1f")}\n${stat}`;
    const output =
      record(
        "\n 3 files changed, 10 insertions(+), 2 deletions(-)\n",
        "b".repeat(40),
        "bbbbbbb",
        "Ann",
        "ann@x",
        "2026-01-02T00:00:00Z",
        "a1 a2",
        "HEAD -> main, tag: v1",
        "Merge",
      ) +
      record("\n 1 file changed, 1 deletion(-)\n", "c".repeat(40), "ccccccc", "Cy", "cy@x", "", "a1", "", "Trim") +
      record("", "a".repeat(40), "aaaaaaa", "Bo", "bo@x", "2026-01-01T00:00:00Z", "", "", "Empty, with | odd chars");
    const [merge, trim, empty] = parseLog(output);
    expect(merge).toMatchObject({
      shortSha: "bbbbbbb",
      parents: ["a1", "a2"],
      refs: ["HEAD -> main", "tag: v1"],
      fileCount: 3,
      additions: 10,
      deletions: 2,
    });
    expect(trim).toMatchObject({ subject: "Trim", fileCount: 1, additions: 0, deletions: 1 });
    expect(empty).toMatchObject({
      subject: "Empty, with | odd chars",
      parents: [],
      refs: [],
      unpushed: false,
      fileCount: 0,
      additions: 0,
      deletions: 0,
    });
  });
});

describe("parseCommitFiles", () => {
  it("joins name-status and numstat, including renames, binaries and spaces", () => {
    const nameStatus = ["M", "src/a file.ts", "R090", "old.ts", "new.ts", "A", "img.png", "D", "gone.ts", ""].join(
      "\0",
    );
    const numstat = ["3\t1\tsrc/a file.ts", "2\t2\t", "old.ts", "new.ts", "-\t-\timg.png", "0\t5\tgone.ts", ""].join(
      "\0",
    );
    expect(parseCommitFiles(nameStatus, numstat)).toEqual([
      { path: "src/a file.ts", kind: "modified", additions: 3, deletions: 1 },
      { path: "new.ts", from: "old.ts", kind: "renamed", additions: 2, deletions: 2 },
      { path: "img.png", kind: "added", additions: null, deletions: null },
      { path: "gone.ts", kind: "deleted", additions: 0, deletions: 5 },
    ]);
  });
});

describe("commit history of a real repo", () => {
  let dir: string;
  let remote: string;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  const commitAll = (message: string) =>
    git(dir, "-c", "user.name=T", "-c", "user.email=t@x", "-c", "commit.gpgsign=false", "commit", "-qam", message);

  beforeAll(() => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-commits-")));
    dir = path.join(root, "work");
    remote = path.join(root, "remote.git");
    git(root, "init", "-q", "--bare", remote);
    git(root, "init", "-q", "-b", "main", dir);
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    writeFileSync(path.join(dir, "old name.txt"), "keep\nkeep\nkeep\n");
    git(dir, "add", ".");
    commitAll("first");
    git(dir, "remote", "add", "origin", remote);
    git(dir, "push", "-q", "origin", "main");
    writeFileSync(path.join(dir, "a.txt"), "two\n");
    git(dir, "mv", "old name.txt", "new name.txt");
    commitAll("second\n\nWith a body.");
  });

  afterAll(() => rmSync(path.dirname(dir), { recursive: true, force: true }));

  it("lists newest first, marks unpushed commits and reports more", async () => {
    const log = await listCommits(dir, 1, true);
    expect(log.more).toBe(true);
    expect(log.commits.map((commit) => [commit.subject, commit.unpushed])).toEqual([["second", true]]);
    const all = await listCommits(dir, 10, true);
    expect(all.more).toBe(false);
    expect(all.commits.map((commit) => [commit.subject, commit.unpushed])).toEqual([
      ["second", true],
      ["first", false],
    ]);
    // the rename counts as a changed file without changed lines
    expect(all.commits.map(({ fileCount, additions, deletions }) => [fileCount, additions, deletions])).toEqual([
      [2, 1, 1],
      [2, 4, 0],
    ]);
  });

  it("shows a commit with body, files and stats, and the diff of one file", async () => {
    const [second, first] = (await listCommits(dir, 10, true)).commits;
    const detail = await commitDetail(dir, second?.shortSha ?? "");
    expect(detail).toMatchObject({ sha: second?.sha, subject: "second", body: "With a body.", committer: "T" });
    expect(detail.files).toEqual([
      { path: "a.txt", kind: "modified", additions: 1, deletions: 1 },
      { path: "new name.txt", from: "old name.txt", kind: "renamed", additions: 0, deletions: 0 },
    ]);
    const patch = await commitFileDiff(dir, second?.sha ?? "", "a.txt");
    expect(patch).toContain("-one");
    expect(patch).toContain("+two");
    // a root commit is compared with the empty tree
    expect((await commitDetail(dir, first?.sha ?? "")).files.map((file) => file.kind)).toEqual(["added", "added"]);
  });

  it("refuses anything that is not a sha of the repo or a file of the commit", async () => {
    await expect(commitDetail(dir, "HEAD")).rejects.toThrow("Not a commit sha");
    await expect(commitDetail(dir, "--output=/tmp/x")).rejects.toThrow("Not a commit sha");
    await expect(commitDetail(dir, "0".repeat(40))).rejects.toThrow("No such commit");
    const head = git(dir, "rev-parse", "HEAD");
    await expect(commitFileDiff(dir, head, "../etc/passwd")).rejects.toThrow("Not a file of this commit");
  });

  it("has an empty history before the first commit", async () => {
    const empty = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-empty-")));
    git(empty, "init", "-q");
    expect(await listCommits(empty, 10, false)).toEqual({ commits: [], more: false });
    rmSync(empty, { recursive: true, force: true });
  });

  it("keeps children above their parents even when a merge predates one parent", async () => {
    const tree = git(dir, "rev-parse", "HEAD^{tree}");
    const make = (subject: string, date: string, ...parents: string[]) =>
      execFileSync(
        "git",
        ["-c", "commit.gpgsign=false", "commit-tree", tree, "-m", subject, ...parents.flatMap((sha) => ["-p", sha])],
        {
          cwd: dir,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Tester",
            GIT_COMMITTER_NAME: "Tester",
            GIT_AUTHOR_EMAIL: "tester@x",
            GIT_COMMITTER_EMAIL: "tester@x",
            GIT_AUTHOR_DATE: date,
            GIT_COMMITTER_DATE: date,
          },
        },
      )
        .toString()
        .trim();
    const older = "2026-01-01T00:00:00Z";
    const base = git(dir, "rev-parse", "HEAD~1");
    const main = make("Main line", older, base);
    const side = make("Side line with a fast clock", "2099-01-01T00:00:00Z", base);
    const merge = make("Merge", older, main, side);
    git(dir, "branch", "graph-fixture", merge);
    try {
      const options = { ref: "graph-fixture" };
      const { commits } = await listCommits(dir, 10, false, options);
      const positions = new Map(commits.map(({ sha }, index) => [sha, index]));
      expect(commits[0]).toMatchObject({ sha: merge, parents: [main, side] });
      for (const [index, commit] of commits.entries()) {
        for (const parent of commit.parents) expect(positions.get(parent)).toBeGreaterThan(index);
      }
      const firstPage = await listCommits(dir, 2, false, options);
      expect(firstPage).toEqual({ commits: commits.slice(0, 2), more: true });
      const after = firstPage.commits.at(-1)?.sha ?? "";
      const nextPage = await listCommits(dir, 2, false, { ...options, page: { offset: 2, after } });
      expect(nextPage).toEqual({ commits: commits.slice(2), more: false });

      git(dir, "branch", "-f", "graph-fixture", make("New tip", older, merge));
      await expect(listCommits(dir, 2, false, { ...options, page: { offset: 2, after } })).rejects.toThrow(
        CommitHistoryChanged,
      );
    } finally {
      git(dir, "branch", "-D", "graph-fixture");
    }
  });

  it("reads beyond 500 commits and stops at the end of history", async () => {
    const ref = "long-history";
    const count = 505;
    const input = Array.from({ length: count }, (_, index) => {
      const subject = `Commit ${index + 1}`;
      return `commit refs/heads/${ref}\ncommitter Tester <tester@x> ${1700000000 + index} +0000\ndata ${subject.length}\n${subject}\n`;
    }).join("");
    execFileSync("git", ["fast-import", "--quiet"], { cwd: dir, input, stdio: "pipe" });
    try {
      const first = await listCommits(dir, 500, false, { ref });
      expect(first.commits).toHaveLength(500);
      expect(first.more).toBe(true);
      const after = first.commits.at(-1)?.sha ?? "";
      const older = await listCommits(dir, 50, false, { ref, page: { offset: 500, after } });
      expect(older.commits.map(({ subject }) => subject)).toEqual([
        "Commit 5",
        "Commit 4",
        "Commit 3",
        "Commit 2",
        "Commit 1",
      ]);
      expect(older.more).toBe(false);
    } finally {
      git(dir, "branch", "-D", ref);
    }
  });

  it("counts the commits of HEAD and compares them with origin's copy of the default branch", async () => {
    // main is one commit ahead of origin/main, which the base is
    expect(await branchStats(dir, null)).toEqual({
      commits: 2,
      last: { subject: "second", date: expect.any(String) },
      base: "origin/main",
      baseBranch: "main",
      ahead: 1,
      behind: 0,
    });
    git(dir, "switch", "-q", "-c", "side", "HEAD~1");
    try {
      writeFileSync(path.join(dir, "side.txt"), "side\n");
      git(dir, "add", "side.txt");
      commitAll("side one");
      writeFileSync(path.join(dir, "side.txt"), "side two\n");
      commitAll("side two");
      git(dir, "push", "-q", "origin", "main");
      // origin/main now has "second", which side lacks
      expect(await branchStats(dir, "main")).toMatchObject({
        commits: 3,
        last: { subject: "side two" },
        base: "origin/main",
        ahead: 2,
        behind: 1,
      });
      // a default branch named by GitHub that this clone does not have falls back to main
      expect(await branchStats(dir, "trunk")).toMatchObject({ baseBranch: "main", ahead: 2, behind: 1 });
      // leaving out the default branch's commits keeps only the branch's own, also of another branch
      const own = await listCommits(dir, 10, true, { exclude: "refs/remotes/origin/main" });
      expect(own.commits.map((commit) => [commit.subject, commit.unpushed])).toEqual([
        ["side two", true],
        ["side one", true],
      ]);
      const ofMain = await listCommits(dir, 10, true, { ref: "main", exclude: "refs/remotes/origin/main" });
      expect(ofMain.commits).toEqual([]);
    } finally {
      git(dir, "switch", "-q", "main");
    }
  });

  it("compares with the local default branch when there is no remote, and counts nothing without commits", async () => {
    const local = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-local-")));
    const commitEmpty = (message: string) =>
      git(
        local,
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@x",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        message,
      );
    try {
      git(local, "init", "-q", "-b", "master");
      expect(await branchStats(local, null)).toEqual({
        commits: 0,
        last: null,
        base: null,
        baseBranch: null,
        ahead: 0,
        behind: 0,
      });
      commitEmpty("root");
      git(local, "switch", "-q", "-c", "topic");
      commitEmpty("topic");
      expect(await branchStats(local, null)).toEqual({
        commits: 2,
        last: { subject: "topic", date: expect.any(String) },
        base: "master",
        baseBranch: "master",
        ahead: 1,
        behind: 0,
      });
    } finally {
      rmSync(local, { recursive: true, force: true });
    }
  });
});

describe("searchArgs", () => {
  it("passes each value as one argument, matched literally and ignoring case", () => {
    expect(searchArgs(parseCommitQuery('"--all" author:ann code:-x since:3d path:src'))).toEqual({
      flags: ["--regexp-ignore-case", "--fixed-strings", "--grep=--all", "--author=ann", "-S-x", "--since=3 days ago"],
      paths: ["src"],
    });
  });
});

describe("searching and pictures in a real repo", () => {
  let dir: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" }).toString().trim();
  const commitAs = (author: string, message: string) =>
    git(
      "-c",
      `user.name=${author}`,
      "-c",
      "user.email=x@x",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      message,
    );
  const PNG_A = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]);
  const PNG_B = Buffer.from([0x89, 0x50, 0x4e, 0x47, 2]);
  const sha = (subject: string) => git("log", "--all", "--format=%H", `--grep=^${subject}$`);

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-search-")));
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(dir, "logo.png"), PNG_A);
    writeFileSync(path.join(dir, "notes.txt"), "plain\n");
    git("add", ".");
    commitAs("Ann Lee", "Add logo");
    writeFileSync(path.join(dir, "logo.png"), PNG_B);
    writeFileSync(path.join(dir, "notes.txt"), "plain\nTODO later\n");
    git("add", ".");
    commitAs("Bo", "Fix the Parser");
    git("mv", "logo.png", "icon.png");
    commitAs("Bo", "Rename logo");
    git("rm", "-q", "icon.png");
    commitAs("Bo", "Drop icon");
    git("checkout", "-q", "-b", "side");
    commitAs("Cy", "Side work");
    git("checkout", "-q", "main");
    commitAs("Bo", "Close ticket 1234567");
    // a stash, whose commits are on no branch
    writeFileSync(path.join(dir, "notes.txt"), "half done\n");
    git("-c", "user.name=Bo", "-c", "user.email=x@x", "stash", "-q");
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const subjects = async (input: string, ref?: string) =>
    (await listCommits(dir, 10, false, { query: parseCommitQuery(input), ref })).commits.map((c) => c.subject);

  it("searches messages, authors, paths, added code and dates", async () => {
    expect(await subjects("parser")).toEqual(["Fix the Parser"]);
    expect(await subjects("author:ann")).toEqual(["Add logo"]);
    expect(await subjects("path:notes.txt")).toEqual(["Fix the Parser", "Add logo"]);
    expect(await subjects("code:TODO")).toEqual(["Fix the Parser"]);
    expect(await subjects("since:2000-01-01 author:cy")).toEqual([]);
    expect(await subjects("until:2000-01-01")).toEqual([]);
    // a search that looks like a flag is only text
    expect(await subjects('"--all"')).toEqual([]);
  });

  it("paginates search matches, skipping matching commits only", async () => {
    const query = parseCommitQuery("author:Bo");
    const first = await listCommits(dir, 2, false, { query });
    expect(first.more).toBe(true);
    const after = first.commits.at(-1)?.sha ?? "";
    const older = await listCommits(dir, 2, false, { query, page: { offset: 2, after } });
    expect(older.commits.map(({ subject }) => subject)).toEqual(["Rename logo", "Fix the Parser"]);
    expect(older.more).toBe(false);
  });

  it("reads another branch or every branch, and refuses unknown ones", async () => {
    expect(await subjects("author:cy")).toEqual([]);
    expect(await subjects("author:cy", "side")).toEqual(["Side work"]);
    expect(await subjects("author:cy", ALL_BRANCHES)).toEqual(["Side work"]);
    expect((await subjects("", ALL_BRANCHES)).filter((subject) => /^(WIP|index) on/.test(subject))).toEqual([]);
    await expect(subjects("", "nope")).rejects.toThrow("No such branch: nope");
    await expect(subjects("", "--output=/tmp/x")).rejects.toThrow("No such branch");
  });

  it("jumps to one commit by sha", async () => {
    expect(await subjects(sha("Add logo").slice(0, 8))).toEqual(["Add logo"]);
    // a number that is no commit's sha is searched for in the messages
    expect(await subjects("1234567")).toEqual(["Close ticket 1234567"]);
    expect(await subjects("0000000")).toEqual([]);
  });

  it("lists branches", async () => {
    expect(await listRefs(dir)).toEqual({ current: "main", local: ["main", "side"], remote: [] });
  });

  it("reads a picture before and after the commits that added, changed, renamed and deleted it", async () => {
    expect(await commitBlob(dir, sha("Add logo"), "logo.png", "after")).toEqual(PNG_A);
    await expect(commitBlob(dir, sha("Add logo"), "logo.png", "before")).rejects.toThrow(MissingFile);
    expect(await commitBlob(dir, sha("Fix the Parser"), "logo.png", "before")).toEqual(PNG_A);
    expect(await commitBlob(dir, sha("Fix the Parser"), "logo.png", "after")).toEqual(PNG_B);
    // a rename reads the old name before
    expect(await commitBlob(dir, sha("Rename logo"), "icon.png", "before")).toEqual(PNG_B);
    await expect(commitBlob(dir, sha("Drop icon"), "icon.png", "after")).rejects.toThrow(MissingFile);
  });

  it("refuses files that are not pictures or not part of the commit", async () => {
    await expect(commitBlob(dir, sha("Fix the Parser"), "notes.txt", "after")).rejects.toThrow(
      "Not a file the diff can show",
    );
    await expect(commitBlob(dir, sha("Side work"), "logo.png", "after")).rejects.toThrow("Not a file of this commit");
  });

  // last, since it adds a remote
  it("marks the unpushed commits of another branch than HEAD", async () => {
    const bare = `${dir}-remote.git`;
    execFileSync("git", ["init", "-q", "--bare", bare]);
    try {
      git("remote", "add", "origin", bare);
      git("push", "-q", "origin", "main");
      const { commits } = await listCommits(dir, 10, true, { ref: "side" });
      expect(commits.map((commit) => [commit.subject, commit.unpushed])).toEqual([
        ["Side work", true],
        ["Drop icon", false],
        ["Rename logo", false],
        ["Fix the Parser", false],
        ["Add logo", false],
      ]);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});
