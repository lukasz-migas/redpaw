/**
 * Work in progress that will conflict with other work in progress (ADR 0032): the open pull
 * requests and worktree branches of a clone, merged with each other in memory. Only what is
 * committed counts. Read only: no worktree, index or branch is touched.
 */

import { generatedKind } from "../shared/files.ts";
import type { Collision, CollisionSide, LocalRepo, RemoteRepo } from "../shared/types.ts";
import { git, hasCommit } from "./git.ts";
import { isPartial } from "./insights.ts";
import { defaultBranch } from "./prune.ts";

/** Branches compared, at most, per clone: open pull requests first, then worktrees. */
const MAX_HEADS = 40;
/** Merge results and file lists kept in memory; each belongs to two commits, so it never goes stale. */
const MAX_KEPT = 10_000;

const nulList = (output: string) => output.split("\0").filter(Boolean);

const kept = new Map<string, Promise<unknown>>();

/** The answer for two commits, worked out once. A failure is not kept. */
function once<T>(key: string, work: () => Promise<T>): Promise<T> {
  const held = kept.get(key) as Promise<T> | undefined;
  if (held) return held;
  const result = work();
  kept.set(key, result);
  result.catch(() => kept.delete(key));
  const [oldest] = kept.keys();
  if (kept.size > MAX_KEPT && oldest !== undefined) kept.delete(oldest);
  return result;
}

/** The files `head` changed since it left `base`, without lock files and generated ones. */
function changedFiles(clone: string, base: string, head: string): Promise<string[]> {
  return once(`${clone} diff ${base} ${head}`, async () => {
    const output = await git(clone, ["diff", "--name-only", "--no-renames", "-z", `${base}...${head}`]);
    return nulList(output).filter((file) => generatedKind(file) === null);
  });
}

/** Merge two commits in memory: the tree that gives, and the files that conflict. */
function merged(clone: string, ours: string, theirs: string): Promise<{ tree: string; conflicts: string[] }> {
  return once(`${clone} merge ${ours} ${theirs}`, async () => {
    // exit code 1 means the merge has conflicts; the first entry is the tree it wrote
    const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs];
    const [tree = "", ...files] = nulList(await git(clone, args, { okCodes: [1] }));
    return { tree, conflicts: [...new Set(files)] };
  });
}

/** A side of a possible collision, with what is needed to compare it with the others. */
interface Head {
  side: CollisionSide;
  base: string;
  files: Set<string>;
  /** Files it already conflicts on with its own base branch, whoever else changes them. */
  behind: Set<string>;
}

/** The open pull requests and worktree branches of a clone that have work their base branch lacks. */
async function readHeads(repo: LocalRepo, remote: RemoteRepo | null): Promise<Head[]> {
  const main = await defaultBranch(repo, remote?.defaultBranch ?? null);
  if (!main) return [];
  const refs = new Map(
    (
      await git(repo.path, [
        "for-each-ref",
        "--format=%(refname)%00%(objectname)%00%(upstream:track)",
        "refs/heads",
        "refs/remotes/origin",
      ])
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name = "", sha = "", track = ""] = line.split("\0");
        return [name, { sha, gone: track === "[gone]" }];
      }),
  );
  const checkedOut = Map.groupBy(
    repo.worktrees.filter((worktree) => worktree.branch && worktree.branch !== main && !worktree.error),
    (worktree) => worktree.branch as string,
  );
  const sides: { side: CollisionSide; base: string }[] = [];
  for (const pull of remote?.pulls ?? []) {
    const worktrees = checkedOut.get(pull.headRef) ?? [];
    checkedOut.delete(pull.headRef);
    const local = worktrees.length > 0 ? refs.get(`refs/heads/${pull.headRef}`)?.sha : undefined;
    const fetched = await hasCommit(repo.path, pull.headSha);
    // commits not pushed yet count too, when the branch here goes on from the pull request's head
    const ahead =
      local &&
      fetched &&
      (await git(repo.path, ["merge-base", "--is-ancestor", pull.headSha, local]).then(
        () => true,
        () => false,
      ));
    const sha = ahead ? local : fetched ? pull.headSha : null;
    if (!sha) continue;
    const { number, title, url, author } = pull;
    sides.push({
      side: {
        sha,
        branch: pull.headRef,
        pull: { number, title, url, author },
        worktrees: worktrees.map(({ path }) => path),
      },
      base: pull.baseRef,
    });
  }
  for (const [branch, worktrees] of checkedOut) {
    const ref = refs.get(`refs/heads/${branch}`);
    // a branch whose upstream was deleted has most likely landed
    if (!ref || ref.gone) continue;
    sides.push({
      side: { sha: ref.sha, branch, pull: null, worktrees: worktrees.map(({ path }) => path) },
      base: main,
    });
  }

  const heads: Head[] = [];
  for (const { side, base } of sides.slice(0, MAX_HEADS)) {
    const baseSha = refs.get(`refs/remotes/origin/${base}`)?.sha;
    if (!baseSha) continue;
    const files = await changedFiles(repo.path, baseSha, side.sha);
    if (files.length === 0) continue;
    const landing = await merged(repo.path, baseSha, side.sha);
    // merging it would change nothing: it has landed already, as after a squash merge
    if (landing.tree === (await git(repo.path, ["rev-parse", `${baseSha}^{tree}`])).trim()) continue;
    heads.push({ side, base, files: new Set(files), behind: new Set(landing.conflicts) });
  }
  return heads;
}

/**
 * The pairs of open pull requests and worktree branches of a clone, going into the same base
 * branch, that conflict with each other. A pull request whose commits were not fetched is left
 * out. Merges run one at a time, so the board's own git reads never wait behind them.
 */
export async function findCollisions(repo: LocalRepo, remote: RemoteRepo | null): Promise<Collision[]> {
  if (!repo.origin || repo.error) return [];
  if ((remote?.pulls.length ?? 0) + repo.worktrees.length < 2) return [];
  // comparing would download the files a partial clone left out
  if (await isPartial(repo.path)) return [];
  const heads = await readHeads(repo, remote);
  const found: Collision[] = [];
  for (const [index, a] of heads.entries()) {
    for (const b of heads.slice(index + 1)) {
      if (a.base !== b.base || a.side.sha === b.side.sha) continue;
      const shared = [...a.files].filter((file) => b.files.has(file) && !a.behind.has(file) && !b.behind.has(file));
      if (shared.length === 0) continue;
      const { conflicts } = await merged(repo.path, a.side.sha, b.side.sha);
      const files = shared.filter((file) => conflicts.includes(file));
      if (files.length > 0) found.push({ clone: repo.path, slug: repo.slug, a: a.side, b: b.side, files });
    }
  }
  return found;
}
