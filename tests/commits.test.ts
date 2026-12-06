import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commitDetail, commitFileDiff, listCommits, parseCommitFiles, parseLog } from "../src/server/commits.ts";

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
});
