/**
 * "Commit in several repos" in one worktree: commit the chosen files, push, and open a pull
 * request, reporting how far it got. A retry starts again at the step that failed, after checking
 * what the earlier attempt left: HEAD is still the commit it made, origin has the commit, or the
 * branch already has an open pull request. So a retry never commits or opens a pull request twice.
 * Uses only the commit and push of ADR 0007 and the pull request of ADR 0013.
 */

import type { MultiCommitItem, MultiCommitOutcome } from "../shared/types.ts";
import type { Cache } from "./config.ts";
import { git, parseStatus } from "./git.ts";
import { commit, push } from "./gitActions.ts";
import { createPull } from "./newPull.ts";

const headOf = async (cwd: string): Promise<string> => (await git(cwd, ["rev-parse", "--verify", "HEAD"])).trim();

/**
 * Commit, push and open a pull request in one worktree, as far as `item` asks; `slug` is the
 * worktree's repo on GitHub, needed for the pull request. Never throws: a failure ends the steps
 * and is reported with the step it happened in.
 */
export async function commitPushPull(
  cache: Cache,
  slug: string | null,
  item: MultiCommitItem,
): Promise<MultiCommitOutcome> {
  // a commit made before stays recorded whatever happens now, so no retry commits the files again
  const outcome: MultiCommitOutcome = {
    path: item.path,
    commit: item.commit,
    pushed: false,
    pull: null,
    failed: null,
  };
  let step: "commit" | "push" | "pull" = "commit";
  try {
    if (item.commit) {
      // the commit landed before: check it is still there instead of committing again
      const head = await headOf(item.path);
      if (head !== item.commit) {
        throw new Error(
          `HEAD moved away from ${item.commit.slice(0, 7)}, the commit made before (after a rebase, for example). Push it by hand, or commit what is left in a new batch.`,
        );
      }
    } else {
      await commit(item.path, item.files, item.message);
    }
    outcome.commit = await headOf(item.path);
    if (!item.push) return outcome;

    step = "push";
    const status = parseStatus(await git(item.path, ["status", "--porcelain=v2", "--branch"]));
    // with an upstream that has every commit of HEAD, the push happened before
    if (!status.upstream || status.ahead > 0) await push(item.path);
    outcome.pushed = true;
    if (!item.pull) return outcome;

    step = "pull";
    if (!slug) throw new Error("This repository is not on GitHub");
    outcome.pull = await createPull(cache, item.path, slug, item.pull, { reuseOpen: true });
  } catch (error) {
    outcome.failed = { step, error: error instanceof Error ? error.message : String(error) };
  }
  return outcome;
}
