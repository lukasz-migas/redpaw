import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { afterMerge, pruneAfterMerge, pullBaseAfterMerge } from "../src/server/afterMerge.ts";
import type { Board } from "../src/server/board.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const FEATURE = { headRef: "feature", baseRef: "main", crossRepository: false };

/**
 * A clone of a bare origin on main, with a branch `feature` one commit ahead that was "merged", and
 * `other`, another branch at the same commit. `dirty` edits a tracked file; `onFeature` leaves the
 * clone on `feature`, with main behind it unused and one commit ahead of origin.
 */
function fixture(options: { pull: boolean; prune: boolean; dirty?: boolean; onFeature?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), "redpaw-after-merge-"));
  dirs.push(root);
  const origin = join(root, "origin.git");
  const clone = join(root, "app");
  run(root, "init", "--bare", "-b", "main", origin);
  run(root, "clone", origin, clone);
  writeFileSync(join(clone, "a.txt"), "one\n");
  run(clone, "add", "a.txt");
  run(clone, "commit", "-m", "first");
  run(clone, "push", "origin", "main");
  run(clone, "checkout", "-b", "feature");
  run(clone, "commit", "--allow-empty", "-m", "work");
  const headSha = run(clone, "rev-parse", "HEAD");
  run(clone, "branch", "other");
  run(clone, "checkout", "main");
  if (options.onFeature) {
    run(clone, "commit", "--allow-empty", "-m", "unpushed");
    run(clone, "checkout", "feature");
  }
  if (options.dirty) writeFileSync(join(clone, "a.txt"), "two\n");
  const refreshed: { paths: string[]; scope: string }[] = [];
  const on = options.onFeature ? "feature" : "main";
  const board = {
    config: { pullDefaultAfterMerge: options.pull, pruneAfterMerge: options.prune },
    snapshot: {
      remote: { "acme/app": { defaultBranch: "main" } },
      local: [
        {
          path: clone,
          slug: "acme/app",
          origin: true,
          ...(options.onFeature ? { idleDefault: { name: "main", upstream: "origin/main" } } : {}),
          worktrees: [
            {
              path: clone,
              branch: on,
              upstream: "origin/main",
              changed: 0,
              untracked: 0,
              conflicted: 0,
              isMain: true,
            },
          ],
        },
      ],
    },
    refreshLocal: async (paths: string[], scope: string) => {
      refreshed.push({ paths, scope });
    },
  } as unknown as Board;
  return { board, clone, headSha, refreshed };
}

describe("pullBaseAfterMerge", () => {
  it("does nothing when the setting is off", async () => {
    const { board } = fixture({ pull: false, prune: false });
    expect(await pullBaseAfterMerge(board, "acme/app", "main")).toBeNull();
  });

  it("pulls a clean branch, named by the pull request's base", async () => {
    const { board, clone } = fixture({ pull: true, prune: false });
    expect(await pullBaseAfterMerge(board, "Acme/App", "main")).toEqual({ note: "pulled main", touched: [clone] });
  });

  it("only fetches a branch with changes, as git sees them now", async () => {
    const { board, clone } = fixture({ pull: true, prune: false, dirty: true });
    expect(await pullBaseAfterMerge(board, "acme/app", "main")).toEqual({
      note: "main has changes, fetched but not pulled",
      touched: [clone],
    });
  });

  it("only fetches a base the clone has no branch for", async () => {
    const { board, clone } = fixture({ pull: true, prune: false });
    expect(await pullBaseAfterMerge(board, "acme/app", "release/1.2")).toEqual({ note: null, touched: [clone] });
  });

  it("fetches and reports when a branch cannot be fast-forwarded", async () => {
    const { board, clone } = fixture({ pull: true, prune: false, onFeature: true });
    const result = await pullBaseAfterMerge(board, "acme/app", "main");
    expect(result?.note).toMatch(/^could not pull main/);
    expect(result?.touched).toEqual([clone]);
  });

  it("says nothing for a repo with no local clone", async () => {
    const { board } = fixture({ pull: true, prune: false });
    expect(await pullBaseAfterMerge(board, "acme/other", "main")).toEqual({ note: null, touched: [] });
  });
});

describe("pruneAfterMerge", () => {
  it("does nothing when the setting is off", async () => {
    const { board, headSha } = fixture({ pull: false, prune: false });
    expect(await pruneAfterMerge(board, "acme/app", headSha, FEATURE)).toBeNull();
  });

  it("removes the pull request's branch, not another branch at the same commit", async () => {
    const { board, clone, headSha } = fixture({ pull: false, prune: true });
    expect(await pruneAfterMerge(board, "acme/app", headSha, FEATURE)).toEqual({
      note: "removed the local branch feature",
      touched: [clone],
    });
    expect(run(clone, "branch", "--list", "feature")).toBe("");
    expect(run(clone, "branch", "--list", "other")).toContain("other");
  });

  it("keeps a branch that moved on since the merge", async () => {
    const { board, clone } = fixture({ pull: false, prune: true });
    expect(await pruneAfterMerge(board, "acme/app", "0".repeat(40), FEATURE)).toEqual({ note: null, touched: [] });
    expect(run(clone, "branch", "--list", "feature")).toContain("feature");
  });

  it.each([false, true])("checks initialized submodules during post-merge cleanup (dirty: %s)", async (dirty) => {
    const { board, clone } = fixture({ pull: false, prune: true });
    const worktree = join(clone, "..", "feature");
    run(clone, "worktree", "add", "-q", worktree, "feature");
    run(
      worktree,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      join(clone, "..", "origin.git"),
      "vendor",
    );
    run(worktree, "commit", "-qm", "add a submodule");
    const headSha = run(worktree, "rev-parse", "HEAD");
    const submodule = join(worktree, "vendor");
    writeFileSync(join(submodule, "a.txt"), "keep the local edit");
    const repo = board.snapshot.local[0]!;
    repo.worktrees.push({
      path: worktree,
      branch: "feature",
      head: headSha.slice(0, 7),
      upstream: null,
      ahead: 0,
      behind: 0,
      changed: 1,
      untracked: 0,
      conflicted: 0,
      isMain: false,
    });
    if (!dirty) run(submodule, "restore", "a.txt");

    const result = await pruneAfterMerge(board, "acme/app", headSha, FEATURE);

    if (dirty) {
      expect(result?.note).toContain('Submodule "vendor": modified or untracked files ("a.txt")');
      expect(result?.touched).toEqual([]);
      expect(run(clone, "rev-parse", "feature")).toBe(headSha);
    } else {
      expect(result).toEqual({ note: "removed the local branch feature and its worktree", touched: [clone] });
      expect(run(clone, "branch", "--list", "feature")).toBe("");
    }
    expect(existsSync(worktree)).toBe(dirty);
  });

  it("removes nothing when the branches are not known or are a fork's", async () => {
    const { board, headSha } = fixture({ pull: false, prune: true });
    expect(await pruneAfterMerge(board, "acme/app", headSha, null)).toEqual({ note: null, touched: [] });
    expect(await pruneAfterMerge(board, "acme/app", headSha, { ...FEATURE, crossRepository: true })).toEqual({
      note: null,
      touched: [],
    });
  });
});

describe("afterMerge", () => {
  it("joins the notes and refreshes the clones it changed once", async () => {
    const { board, clone, headSha, refreshed } = fixture({ pull: true, prune: true });
    expect(await afterMerge(board, "acme/app", headSha, FEATURE)).toBe("pulled main; removed the local branch feature");
    expect(refreshed).toEqual([{ paths: [clone], scope: "layout" }]);
  });

  it("is silent when both settings are off", async () => {
    const { board, headSha, refreshed } = fixture({ pull: false, prune: false });
    expect(await afterMerge(board, "acme/app", headSha, FEATURE)).toBeNull();
    expect(refreshed).toEqual([]);
  });
});
