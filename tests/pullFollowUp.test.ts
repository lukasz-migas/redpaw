import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { graphql } from "../src/server/github.ts";
import {
  type MergedPullSource,
  prepareFollowUp,
  previewFollowUp,
  readMergedPullSource,
} from "../src/server/pullFollowUp.ts";
import { worktreeDir } from "../src/shared/board.ts";
import type { FollowUpRequest } from "../src/shared/pullFollowUp.ts";

vi.mock("../src/server/github.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/github.ts")>()),
  graphql: vi.fn(),
}));

describe("reading the merged pull request source", () => {
  const first = "a".repeat(40);
  const head = "b".repeat(40);
  const landing = "c".repeat(40);
  const page = (ids: string[], next: string | null, headRefOid = head) => ({
    data: {
      repository: {
        pullRequest: {
          state: "MERGED",
          baseRefName: "main",
          headRefOid,
          mergeCommit: { oid: landing },
          commits: {
            totalCount: 2,
            nodes: ids.map((oid) => ({ commit: { oid, messageHeadline: `Commit ${oid[0]}` } })),
            pageInfo: { hasNextPage: next !== null, endCursor: next },
          },
        },
      },
    },
  });
  const readPage = vi.mocked(graphql);
  beforeEach(() => readPage.mockReset());

  it("preserves commit order and follows the next cursor", async () => {
    readPage.mockResolvedValueOnce(page([first], "next")).mockResolvedValueOnce(page([head], null));
    const source = await readMergedPullSource("org/app", 17);
    expect(source).toMatchObject({ headSha: head, landingSha: landing, commits: [{ sha: first }, { sha: head }] });
    expect(readPage.mock.calls.map(([, variables]) => variables?.after)).toEqual([null, "next"]);
  });

  it.each([
    ["a missing commit", page([], null), "complete pull request commit list"],
    ["a duplicate commit", page([first], null), "complete pull request commit list"],
    ["a changed pull request head", page([landing], null, landing), "pull request changed"],
  ])("refuses %s on the second page", async (_name, second, error) => {
    readPage.mockResolvedValueOnce(page([first], "next")).mockResolvedValueOnce(second);
    await expect(readMergedPullSource("org/app", 17)).rejects.toThrow(error);
  });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

function configure(dir: string) {
  git(dir, "config", "user.name", "Redpaw fixture");
  git(dir, "config", "user.email", "fixture@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "config", "core.hooksPath", path.join(dir, ".git", "fixture-hooks"));
}

function commit(dir: string, file: string, contents: string, subject: string): { sha: string; subject: string } {
  writeFileSync(path.join(dir, file), contents);
  git(dir, "add", "--", file);
  git(dir, "commit", "-qm", subject);
  return { sha: git(dir, "rev-parse", "HEAD"), subject };
}

describe("merged pull request follow-ups", () => {
  let root: string;
  let origin: string;
  let author: string;
  let local: string;
  let initial: string;
  let source: MergedPullSource;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-follow-up-")));
    origin = path.join(root, "remote.git");
    git(root, "init", "--bare", "-q", "-b", "main", origin);
    git(root, "clone", "-q", origin, "author");
    author = path.join(root, "author");
    configure(author);
    initial = commit(author, "a.txt", "original\n", "initial").sha;
    git(author, "push", "-q", "origin", "main", "main:maintenance");

    git(root, "clone", "-q", origin, "local");
    local = path.join(root, "local");
    configure(local);
    const github = "https://github.com/Org/App.git";
    git(local, "remote", "set-url", "origin", github);
    git(local, "config", `url.${origin}.insteadOf`, github);
    git(local, "fetch", "-q", "origin", "main");
    writeFileSync(path.join(local, "a.txt"), "staged local changes\n");
    git(local, "add", "a.txt");
    writeFileSync(path.join(local, "a.txt"), "unstaged local changes\n");
    writeFileSync(path.join(local, "notes.txt"), "untracked notes\n");

    git(author, "switch", "-qc", "pull-head");
    const commits = [
      commit(author, "a.txt", "changed one\n", "first change"),
      commit(author, "optional.txt", "leave this out\n", "second change"),
      commit(author, "a.txt", "changed two\n", "third change"),
    ];
    const headSha = git(author, "rev-parse", "HEAD");
    git(author, "push", "-q", "origin", "HEAD:refs/pull/17/head");
    git(author, "switch", "-q", "main");
    source = { slug: "org/app", number: 17, headSha, base: "main", landingSha: null, commits };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function publishLanding() {
    source.landingSha = git(author, "rev-parse", "HEAD");
    git(author, "push", "-q", "origin", "main");
  }

  function merge() {
    git(author, "merge", "--no-ff", "-qm", "merge pull request", source.headSha);
    publishLanding();
  }

  function request(kind: FollowUpRequest["kind"], commits: string[] = []): FollowUpRequest {
    return {
      kind,
      headSha: source.headSha,
      target: kind === "revert" ? "main" : "maintenance",
      branch: `${kind}-17`,
      commits,
    };
  }

  function expectOriginalCheckout() {
    expect(git(local, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(git(local, "rev-parse", "HEAD")).toBe(initial);
    expect(git(local, "rev-parse", "FETCH_HEAD")).toBe(initial);
    expect(git(local, "show", ":a.txt")).toBe("staged local changes");
    expect(readFileSync(path.join(local, "a.txt"), "utf8")).toBe("unstaged local changes\n");
    expect(readFileSync(path.join(local, "notes.txt"), "utf8")).toBe("untracked notes\n");
    expect(git(local, "for-each-ref", "refs/redpaw")).toBe("");
  }

  it("reverts the entire first-parent delta of a merge, preserving later base work and the original checkout", async () => {
    const before = commit(author, "base.txt", "base change\n", "advance base").sha;
    merge();
    const target = commit(author, "later.txt", "later change\n", "after merge").sha;
    git(author, "push", "-q", "origin", "main");

    const input = request("revert");
    const plan = await previewFollowUp(local, source, input);
    expect(plan).toMatchObject({ ref: "refs/heads/main", targetSha: target, path: worktreeDir(local, input.branch) });
    expect(plan.changes).toMatchObject([
      { before, sha: source.landingSha, files: [{ path: "a.txt" }, { path: "optional.txt" }] },
    ]);
    expect(existsSync(plan.path)).toBe(false);
    expect(git(local, "rev-parse", "refs/remotes/origin/main")).toBe(initial);

    const result = await prepareFollowUp(local, source, input, plan.confirmation);
    expect(result).toEqual({
      path: plan.path,
      status: "ready",
      error: null,
      conflicts: [],
      files: ["a.txt", "optional.txt"],
    });
    expect(git(result.path, "rev-parse", "HEAD^")).toBe(target);
    expect(git(result.path, "show", "HEAD:a.txt")).toBe("original");
    expect(git(result.path, "ls-tree", "--name-only", "HEAD")).toBe("a.txt\nbase.txt\nlater.txt");
    expect(git(local, "rev-parse", "refs/remotes/origin/main")).toBe(target);
    expect(git(origin, "branch", "--list", input.branch)).toBe("");
    expectOriginalCheckout();
  });

  it("proves a squash with an unrelated base edit and reverts all of its changes", async () => {
    const before = commit(author, "base.txt", "preserve this\n", "advance base").sha;
    git(author, "merge", "--squash", source.headSha);
    git(author, "commit", "-qm", "squashed pull request");
    publishLanding();

    const input = request("revert");
    const plan = await previewFollowUp(local, source, input);
    expect(plan.changes).toMatchObject([
      { before, sha: source.landingSha, files: [{ path: "a.txt" }, { path: "optional.txt" }] },
    ]);
    const result = await prepareFollowUp(local, source, input, plan.confirmation);
    expect(result.status).toBe("ready");
    expect(git(result.path, "rev-parse", "HEAD^{tree}")).toBe(git(author, "rev-parse", `${before}^{tree}`));
    expectOriginalCheckout();
  });

  it("refuses the last SHA of a multi-commit rebase even when its resulting tree matches the full change", async () => {
    commit(author, "base.txt", "new on main\n", "advance base");
    git(author, "cherry-pick", ...source.commits.map(({ sha }) => sha));
    publishLanding();

    const input = request("revert");
    await expect(previewFollowUp(local, source, input)).rejects.toThrow("full landed change could not be verified");
    expect(existsSync(worktreeDir(local, input.branch))).toBe(false);
    expectOriginalCheckout();
  });

  it("refuses a squash whose landing also changes a file outside the original pull request", async () => {
    git(author, "merge", "--squash", source.headSha);
    commit(author, "extra.txt", "unrelated change\n", "squash plus unrelated files");
    publishLanding();

    await expect(previewFollowUp(local, source, request("revert"))).rejects.toThrow(
      "full landed change could not be verified",
    );
    expectOriginalCheckout();
  });

  it("refuses a landing reachable through a side branch instead of the original base's first-parent history", async () => {
    git(author, "switch", "-qc", "side");
    git(author, "merge", "--no-ff", "-qm", "merge on side", source.headSha);
    source.landingSha = git(author, "rev-parse", "HEAD");
    git(author, "switch", "-q", "main");
    git(author, "merge", "--no-ff", "-qm", "merge side", "side");
    git(author, "push", "-q", "origin", "main");

    await expect(previewFollowUp(local, source, request("revert"))).rejects.toThrow(
      "full landed change could not be verified",
    );
  });

  it("backports only distinct selected PR commits in their original order", async () => {
    merge();
    const [first, omitted, last] = source.commits.map(({ sha }) => sha);
    const input = request("backport", [last!, first!]);
    await expect(previewFollowUp(local, source, request("backport", [initial]))).rejects.toThrow(
      "Select distinct commits",
    );
    await expect(previewFollowUp(local, source, request("backport", [first!, first!]))).rejects.toThrow(
      "Select distinct commits",
    );

    const plan = await previewFollowUp(local, source, input);
    expect(plan.ref).toBe("refs/heads/maintenance");
    expect(plan.targetSha).toBe(initial);
    expect(plan.changes.map(({ sha }) => sha)).toEqual([first, last]);
    expect(plan.changes[1]?.before).toBe(omitted);
    const result = await prepareFollowUp(local, source, input, plan.confirmation);
    expect(result.status).toBe("ready");
    expect(result.files).toEqual(["a.txt"]);
    expect(git(result.path, "log", "--reverse", "--format=%s", `${initial}..HEAD`)).toBe("first change\nthird change");
    expect(git(result.path, "show", "HEAD:a.txt")).toBe("changed two");
    expect(existsSync(path.join(result.path, "optional.txt"))).toBe(false);
    expectOriginalCheckout();
  });

  it("refuses a moved target or source at confirmation without creating a worktree", async () => {
    merge();
    const input = request("backport", [source.headSha]);
    const plan = await previewFollowUp(local, source, input);
    git(author, "push", "-q", "origin", "HEAD:maintenance");
    await expect(prepareFollowUp(local, source, input, plan.confirmation)).rejects.toThrow("changed since the preview");

    const refreshed = await previewFollowUp(local, source, input);
    git(author, "push", "-q", "-f", "origin", "HEAD:refs/pull/17/head");
    await expect(prepareFollowUp(local, source, input, refreshed.confirmation)).rejects.toThrow(
      "head on origin differs",
    );
    expect(existsSync(plan.path)).toBe(false);
    expect(git(local, "branch", "--list", input.branch)).toBe("");
    expectOriginalCheckout();
  });

  it("refuses preview and confirmation while local replacements can change the displayed patch", async () => {
    merge();
    const input = request("backport", [source.headSha]);
    const plan = await previewFollowUp(local, source, input);
    git(local, "replace", source.headSha, initial);

    await expect(previewFollowUp(local, source, input)).rejects.toThrow("replacement refs");
    await expect(prepareFollowUp(local, source, input, plan.confirmation)).rejects.toThrow("replacement refs");
    expect(existsSync(plan.path)).toBe(false);
    expectOriginalCheckout();
  });

  it("keeps a multi-commit backport's partial progress and conflicted files in its new worktree", async () => {
    merge();
    git(author, "switch", "-qc", "maintenance", initial);
    const target = commit(author, "optional.txt", "maintenance edit\n", "maintenance change").sha;
    git(author, "push", "-q", "origin", "maintenance");

    const input = request(
      "backport",
      source.commits.map(({ sha }) => sha),
    );
    const plan = await previewFollowUp(local, source, input);
    const result = await prepareFollowUp(local, source, input, plan.confirmation);
    expect(result).toMatchObject({
      path: plan.path,
      status: "conflict",
      conflicts: ["optional.txt"],
      files: ["a.txt", "optional.txt"],
    });
    expect(git(result.path, "rev-parse", "CHERRY_PICK_HEAD")).toBe(source.commits[1]?.sha);
    expect(git(result.path, "show", "HEAD:a.txt")).toBe("changed one");
    expect(readFileSync(path.join(result.path, "optional.txt"), "utf8")).toContain("<<<<<<<");
    git(result.path, "cherry-pick", "--abort");
    expect(git(result.path, "rev-parse", "HEAD")).toBe(target);
    expectOriginalCheckout();
  });

  it("keeps a conflicted revert available for git revert --continue or --abort", async () => {
    merge();
    const target = commit(author, "a.txt", "different fix\n", "edit after landing").sha;
    git(author, "push", "-q", "origin", "main");

    const input = request("revert");
    const plan = await previewFollowUp(local, source, input);
    const result = await prepareFollowUp(local, source, input, plan.confirmation);
    expect(result).toMatchObject({
      path: plan.path,
      status: "conflict",
      conflicts: ["a.txt"],
      files: ["a.txt", "optional.txt"],
    });
    expect(git(result.path, "rev-parse", "REVERT_HEAD")).toBe(source.landingSha);
    git(result.path, "revert", "--abort");
    expect(git(result.path, "rev-parse", "HEAD")).toBe(target);
    expectOriginalCheckout();
  });
});
