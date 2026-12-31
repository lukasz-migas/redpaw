import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, normaliseConfig } from "../src/server/config.ts";
import { readLocalRepos } from "../src/server/git.ts";
import { pruneBranch } from "../src/server/gitActions.ts";
import { type GitHubLookups, pruneCandidates } from "../src/server/prune.ts";
import { Remote } from "../src/server/remote.ts";
import type { BulkEvent, LocalRepo, PruneList, PruneRequest } from "../src/shared/types.ts";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
const commitAs = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];

function commitFile(cwd: string, name: string, text: string) {
  writeFileSync(path.join(cwd, name), text);
  run(cwd, "add", name);
  run(cwd, ...commitAs, "commit", "-qm", `add ${name}`);
}

function addSubmodule(worktree: string, source: string, name: string): string {
  run(worktree, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, name);
  run(worktree, ...commitAs, "commit", "-qm", `add ${name}`);
  return path.join(worktree, name);
}

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/**
 * A clone of a bare upstream on main, with linked worktrees for: `done` (merged into main with a
 * merge commit), `squashed` (a commit main never got), `fresh` (just started from main) and
 * `dirty` (merged, but with an untracked file), a branch `old` merged without a worktree, and a
 * long-lived `develop`, merged too, that origin still has.
 */
function makeClone(): { root: string; dir: string; wt: (name: string) => string } {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-prune-")));
  roots.push(root);
  run(root, "init", "--bare", "-q", "-b", "main", "upstream.git");
  run(root, "clone", "-q", "upstream.git", "app");
  const dir = path.join(root, "app");
  const wt = (name: string) => path.join(root, `app-${name}`);
  commitFile(dir, "a.txt", "one\n");
  for (const name of ["done", "old", "dirty", "develop"]) {
    run(dir, "switch", "-q", "-c", name);
    commitFile(dir, `${name}.txt`, `${name}\n`);
    run(dir, "switch", "-q", "main");
    run(dir, ...commitAs, "merge", "-q", "--no-ff", "-m", `merge ${name}`, name);
  }
  run(dir, "push", "-q", "-u", "origin", "main");
  run(dir, "push", "-q", "-u", "origin", "develop");
  run(dir, "remote", "set-head", "origin", "main");
  run(dir, "worktree", "add", "-q", wt("done"), "done");
  run(dir, "worktree", "add", "-q", wt("dirty"), "dirty");
  writeFileSync(path.join(wt("dirty"), "notes.txt"), "keep me\n");
  run(dir, "worktree", "add", "-q", "--no-track", "-b", "squashed", wt("squashed"), "origin/main");
  commitFile(wt("squashed"), "s.txt", "s\n");
  run(dir, "worktree", "add", "-q", "--no-track", "-b", "fresh", wt("fresh"), "origin/main");
  return { root, dir, wt };
}

async function readClone(root: string): Promise<LocalRepo> {
  const [repo] = await readLocalRepos([root], []);
  if (!repo) throw new Error("no clone found");
  return repo;
}

describe("pruneCandidates", () => {
  const names = (list: { branch: string }[]) => list.map((candidate) => candidate.branch).sort();

  it("finds branches merged into the default branch, and squash merges by their pull request", async () => {
    const { root, dir, wt } = makeClone();
    const repo = await readClone(root);
    const squashedTip = run(dir, "rev-parse", "squashed");
    // made at the merged pull request's head, as `gh pr checkout` does, so it never moved
    run(dir, "branch", "pr-7", squashedTip);
    const asked: string[][] = [];
    const github: GitHubLookups = {
      pullHeads: async (shas, base) => {
        asked.push([base, ...shas]);
        return { [squashedTip]: 7 };
      },
      branches: async () => ["main", "develop"],
    };
    const { candidates, warnings } = await pruneCandidates(repo, null, github);
    expect(warnings).toEqual([]);
    const byBranch = Object.fromEntries(candidates.map((candidate) => [candidate.branch, candidate]));
    // main is the default branch and the main clone's; fresh never moved
    expect(names(candidates)).toEqual(["develop", "dirty", "done", "old", "pr-7", "squashed"]);
    expect(byBranch.done).toMatchObject({
      worktree: wt("done"),
      pull: null,
      base: "main",
      changes: 0,
      clone: dir,
      doubt: null,
    });
    expect(byBranch.old).toMatchObject({ worktree: null, pull: null, changes: 0, doubt: null });
    expect(byBranch.dirty).toMatchObject({ worktree: wt("dirty"), changes: 1 });
    expect(byBranch.squashed).toMatchObject({ worktree: wt("squashed"), pull: 7, sha: squashedTip, doubt: null });
    expect(byBranch["pr-7"]).toMatchObject({ worktree: null, pull: 7 });
    expect(byBranch.develop?.doubt).toBe("origin/develop still exists, so it may still be in use");
    // GitHub is asked only about what git cannot see as merged
    expect(asked).toEqual([["main", squashedTip, squashedTip]]);
  });

  it("has no doubt about a branch GitHub has deleted, though it was not pruned from the fetched ones", async () => {
    const { root } = makeClone();
    const repo = await readClone(root);
    const github: GitHubLookups = { pullHeads: async () => ({}), branches: async () => ["main"] };
    const { candidates } = await pruneCandidates(repo, "main", github);
    expect(candidates.find((candidate) => candidate.branch === "develop")?.doubt).toBeNull();
  });

  it("doubts a branch without a reflog whose tip is a commit of the default branch itself", async () => {
    const { root, dir } = makeClone();
    run(dir, "reflog", "expire", "--expire=now", "refs/heads/fresh");
    const repo = await readClone(root);
    const { candidates } = await pruneCandidates(repo, "main", null);
    expect(candidates.find((candidate) => candidate.branch === "fresh")?.doubt).toBe(
      "Its tip is a commit of main itself, so it may never have had work of its own",
    );
  });

  it("leaves out squash merges and warns when GitHub cannot be asked", async () => {
    const { root } = makeClone();
    const repo = await readClone(root);
    const failing = async () => {
      throw new Error("rate limited");
    };
    const { candidates, warnings, unchecked } = await pruneCandidates(repo, "main", {
      pullHeads: failing,
      branches: failing,
    });
    expect(names(candidates)).toEqual(["develop", "dirty", "done", "old"]);
    expect(unchecked).toBe("app: merged pull requests could not be checked on GitHub (rate limited)");
    expect(warnings).toEqual([unchecked, "app: branches on GitHub could not be read (rate limited)"]);
    // the fetched origin/develop stands in for GitHub's answer
    expect(candidates.find((candidate) => candidate.branch === "develop")?.doubt).not.toBeNull();
  });

  it("finds nothing without a remote", async () => {
    const { root } = makeClone();
    const repo = await readClone(root);
    expect(await pruneCandidates({ ...repo, origin: false }, "main", null)).toEqual({
      candidates: [],
      warnings: [],
      unchecked: null,
    });
  });
});

describe("pruneBranch", () => {
  it("removes the worktree folder and the branch", async () => {
    const { dir, wt } = makeClone();
    const sha = run(dir, "rev-parse", "done");
    expect(await pruneBranch(dir, "done", sha, wt("done"))).toBe("Removed the worktree and the branch");
    expect(existsSync(wt("done"))).toBe(false);
    expect(run(dir, "branch", "--list", "done")).toBe("");
    expect(await pruneBranch(dir, "old", run(dir, "rev-parse", "old"), null)).toBe("Deleted the branch");
  });

  it("refuses a branch that moved, and a worktree with untracked files, keeping both", async () => {
    const { dir, wt } = makeClone();
    await expect(pruneBranch(dir, "done", run(dir, "rev-parse", "main"), wt("done"))).rejects.toThrow(
      "done has moved since it was checked",
    );
    expect(existsSync(wt("done"))).toBe(true);
    await expect(pruneBranch(dir, "dirty", run(dir, "rev-parse", "dirty"), wt("dirty"))).rejects.toThrow();
    expect(existsSync(path.join(wt("dirty"), "notes.txt"))).toBe(true);
    expect(run(dir, "branch", "--list", "dirty")).not.toBe("");
  });

  it("refuses a worktree that has switched to another branch since it was listed", async () => {
    const { dir, wt } = makeClone();
    run(wt("done"), "switch", "-q", "-c", "next-thing");
    await expect(pruneBranch(dir, "done", run(dir, "rev-parse", "done"), wt("done"))).rejects.toThrow(
      "The worktree is no longer on done",
    );
    expect(existsSync(wt("done"))).toBe(true);
    expect(run(dir, "branch", "--list", "done")).not.toBe("");
  });

  it("keeps a locked worktree containing an initialized submodule", async () => {
    const { root, dir, wt } = makeClone();
    const submodule = addSubmodule(wt("done"), path.join(root, "upstream.git"), "vendor");
    const sha = run(dir, "rev-parse", "done");
    run(dir, "worktree", "lock", wt("done"));

    await expect(pruneBranch(dir, "done", sha, wt("done"))).rejects.toThrow("locked working tree");
    expect(existsSync(submodule)).toBe(true);
    expect(run(dir, "rev-parse", "done")).toBe(sha);
  });

  it("finds initialized submodules after more than 16 MiB of ordinary index entries", async () => {
    const { root, dir, wt } = makeClone();
    const worktree = wt("done");
    addSubmodule(worktree, path.join(root, "upstream.git"), "vendor");
    const sha = run(dir, "rev-parse", "done");
    const index = execFileSync("git", ["ls-files", "-v", "--stage", "-z"], { cwd: worktree }).toString("base64");
    const script = `
      const entry = 'H 100644 ' + '0'.repeat(40) + ' 0\\tordinary.txt\\0';
      process.stdout.write(entry.repeat(Math.ceil(17 * 1024 * 1024 / entry.length)));
      process.stdout.write(Buffer.from(process.argv[1], 'base64'));
    `;
    const launch = vi.mocked(spawn);
    const original = launch.getMockImplementation()!;
    launch.mockImplementation((command, args, options) =>
      command === "git" && args?.includes("ls-files") && options?.cwd === worktree
        ? original(process.execPath, ["-e", script, index], options)
        : original(command, args, options),
    );
    try {
      await expect(pruneBranch(dir, "done", sha, worktree)).resolves.toBe("Removed the worktree and the branch");
      expect(existsSync(worktree)).toBe(false);
    } finally {
      launch.mockImplementation(original);
    }
  });

  it("checks nested submodules even when Git is configured to hide their changes", async () => {
    const { root, dir, wt } = makeClone();
    const outerOrigin = path.join(root, "outer");
    run(root, "clone", "-q", "upstream.git", outerOrigin);
    addSubmodule(outerOrigin, path.join(root, "upstream.git"), "inner");
    run(outerOrigin, "config", "-f", ".gitmodules", "submodule.inner.ignore", "all");
    run(outerOrigin, ...commitAs, "commit", "-qam", "ignore nested changes");
    const outer = addSubmodule(wt("done"), outerOrigin, "vendor");
    run(wt("done"), "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive");
    run(wt("done"), "config", "submodule.vendor.ignore", "all");
    run(outer, "config", "status.showUntrackedFiles", "no");
    const notes = path.join(outer, "inner", "notes.txt");
    writeFileSync(notes, "local work");
    const sha = run(dir, "rev-parse", "done");

    expect(run(wt("done"), "status", "--porcelain")).toBe("");
    await expect(pruneBranch(dir, "done", sha, wt("done"))).rejects.toThrow(
      `Submodule ${JSON.stringify(path.join("vendor", "inner"))}: modified or untracked files`,
    );
    expect(existsSync(notes)).toBe(true);
    expect(run(dir, "rev-parse", "done")).toBe(sha);

    rmSync(notes);
    expect(await pruneBranch(dir, "done", sha, wt("done"))).toBe("Removed the worktree and the branch");
    expect(existsSync(wt("done"))).toBe(false);
  });

  it.each(["branch", "reflog", "stash"])("keeps submodule work in a %s after its index is clean", async (kind) => {
    const { root, dir, wt } = makeClone();
    const submodule = addSubmodule(wt("done"), path.join(root, "upstream.git"), "vendor");
    const pinned = run(submodule, "rev-parse", "HEAD");
    if (kind === "stash") {
      writeFileSync(path.join(submodule, "a.txt"), "stash this");
      run(submodule, ...commitAs, "stash", "push");
    } else {
      run(submodule, "switch", "--detach", pinned);
      run(submodule, ...commitAs, "commit", "--allow-empty", "-qm", "local commit");
      if (kind === "branch") run(submodule, "branch", "keep-local");
      run(submodule, "switch", "--detach", pinned);
      if (kind === "branch") run(submodule, "reflog", "expire", "--expire=all", "--all");
    }
    const sha = run(dir, "rev-parse", "done");

    expect(run(wt("done"), "status", "--porcelain", "--ignore-submodules=none")).toBe("");
    await expect(pruneBranch(dir, "done", sha, wt("done"))).rejects.toThrow(
      kind === "stash" ? 'Submodule "vendor": it has a stash' : 'Submodule "vendor": it has Git history outside',
    );
    expect(existsSync(submodule)).toBe(true);
    expect(run(dir, "rev-parse", "done")).toBe(sha);
  });

  it("ignores refs a tool keeps in a submodule, but not a local branch or tag beside them", async () => {
    const { root, dir, wt } = makeClone();
    const submodule = addSubmodule(wt("done"), path.join(root, "upstream.git"), "vendor");
    const checkpoint = (ordinal: number) => {
      const commit = run(submodule, ...commitAs, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "checkpoint");
      run(submodule, "update-ref", `refs/some-tool/checkpoints/${ordinal}`, commit);
    };
    checkpoint(0);
    const local = run(submodule, ...commitAs, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "local work");
    const sha = run(dir, "rev-parse", "done");

    for (const ref of ["refs/heads/keep-local", "refs/tags/keep-local"]) {
      run(submodule, "update-ref", ref, local);
      await expect(pruneBranch(dir, "done", sha, wt("done"))).rejects.toThrow(
        'Submodule "vendor": it has Git history outside',
      );
      expect(existsSync(submodule)).toBe(true);
      run(submodule, "update-ref", "-d", ref);
    }

    checkpoint(1);
    expect(await pruneBranch(dir, "done", sha, wt("done"))).toBe("Removed the worktree and the branch");
    expect(existsSync(wt("done"))).toBe(false);
  });

  it("keeps a deinitialized submodule's unverified repository", async () => {
    const { root, dir, wt } = makeClone();
    const submodule = addSubmodule(wt("done"), path.join(root, "upstream.git"), "vendor");
    const gitDir = run(submodule, "rev-parse", "--absolute-git-dir");
    run(wt("done"), "submodule", "deinit", "--", "vendor");
    const sha = run(dir, "rev-parse", "done");

    await expect(pruneBranch(dir, "done", sha, wt("done"))).rejects.toThrow(
      /unverified submodule repository at .*vendor/,
    );
    expect(existsSync(gitDir)).toBe(true);
    expect(run(dir, "rev-parse", "done")).toBe(sha);
  });
});

describe("POST /api/git/prune", () => {
  let clone: { root: string; dir: string; wt: (name: string) => string };
  let repo: LocalRepo;
  let refreshed: string[];

  const board = {
    get snapshot() {
      return { local: [repo], remote: {} };
    },
    config: normaliseConfig({}),
    refreshLocal: async (paths: string[], scope: string) => void refreshed.push(`${scope} ${paths.join(",")}`),
  } as unknown as Board;
  const app = createApp(board, new Cache(":memory:"), {} as CiProvider, new Remote(4318, null));
  const prune = async (items: PruneRequest[]) => {
    const response = await app.request(
      "/api/git/prune",
      {
        method: "POST",
        headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
        body: JSON.stringify({ items }),
      },
      { local: true },
    );
    if (response.status !== 200) return { status: response.status, total: null, body: [] };
    // JSON lines: the count first, then each branch's outcome as it is known
    const events = (await response.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as BulkEvent);
    const [first, ...rest] = events;
    return {
      status: response.status,
      total: first && "total" in first ? first.total : null,
      body: rest.flatMap((event) => ("result" in event ? [event.result] : [])),
    };
  };

  beforeEach(async () => {
    clone = makeClone();
    repo = await readClone(clone.root);
    refreshed = [];
  });

  it("checks every branch again before removing it, and reads the clone's layout again", async () => {
    const { dir, wt } = clone;
    const sha = (branch: string) => run(dir, "rev-parse", branch);
    const { status, total, body } = await prune([
      { clone: dir, branch: "done", sha: sha("done") },
      { clone: dir, branch: "old", sha: sha("main") },
      { clone: dir, branch: "dirty", sha: sha("dirty") },
      { clone: dir, branch: "fresh", sha: sha("fresh") },
      { clone: dir, branch: "main", sha: sha("main") },
      { clone: "/elsewhere", branch: "x", sha: sha("main") },
    ]);
    expect(status).toBe(200);
    expect(total).toBe(6);
    expect(body.map(({ name, ok, message }) => [name, ok, message])).toEqual([
      ["x", false, "Not a clone on the board"],
      ["done", true, "Removed the worktree and the branch"],
      ["old", false, "old has moved since it was listed"],
      ["dirty", false, expect.stringContaining("contains modified or untracked files")],
      ["fresh", false, "Not finished any more, or checked out in the main clone"],
      ["main", false, "Not finished any more, or checked out in the main clone"],
    ]);
    expect(existsSync(wt("done"))).toBe(false);
    expect(run(dir, "branch", "--list", "old")).not.toBe("");
    expect(refreshed).toEqual([`layout ${dir}`]);
  });

  it("uses live status before removing an initialized submodule through manual Prune", async () => {
    const { root, dir, wt } = clone;
    addSubmodule(wt("done"), path.join(root, "upstream.git"), "vendor/space here");
    run(dir, ...commitAs, "merge", "-q", "--no-ff", "-m", "merge with submodule", "done");
    run(dir, "push", "-q", "origin", "main");
    run(dir, "-c", "protocol.file.allow=always", "submodule", "update", "--init");
    repo = await readClone(root);
    const sha = run(dir, "rev-parse", "done");
    const request = [{ clone: dir, branch: "done", sha }];

    const draft = path.join(wt("done"), "draft.txt");
    run(dir, "config", "status.showUntrackedFiles", "no");
    writeFileSync(draft, "keep this");
    const blocked = await prune(request);
    expect(blocked.body).toMatchObject([
      { name: "done", ok: false, message: 'The worktree: modified or untracked files ("draft.txt")' },
    ]);
    expect(existsSync(draft)).toBe(true);
    expect(run(dir, "rev-parse", "done")).toBe(sha);

    repo = await readClone(root);
    expect(repo.worktrees.find(({ branch }) => branch === "done")?.untracked).toBe(1);
    rmSync(draft);
    const { body } = await prune(request);

    expect(body).toMatchObject([{ name: "done", ok: true, message: "Removed the worktree and the branch" }]);
    expect(existsSync(wt("done"))).toBe(false);
    expect(run(dir, "branch", "--list", "done")).toBe("");
    expect(run(dir, "submodule", "status")).toContain(" vendor/space here");
    expect(existsSync(path.join(dir, "vendor", "space here", "a.txt"))).toBe(true);
  });

  it("lists each clone once, however many of its worktrees name it, and refuses a folder not on the board", async () => {
    const { dir, wt } = clone;
    const list = (paths: string[]) =>
      app.request(
        `/api/git/prune?${new URLSearchParams(paths.map((entry) => ["path", entry]))}`,
        { headers: { host: "127.0.0.1:4317" } },
        { local: true },
      );
    const response = await list([dir, wt("done")]);
    expect(response.status).toBe(200);
    const body = (await response.json()) as PruneList;
    expect(body.candidates.map((candidate) => candidate.branch).sort()).toEqual(["develop", "dirty", "done", "old"]);
    expect((await list([dir, "/etc"])).status).toBe(400);
  });

  it("refuses a request that names no branch", async () => {
    expect((await prune([])).status).toBe(400);
    expect(refreshed).toEqual([]);
  });
});
