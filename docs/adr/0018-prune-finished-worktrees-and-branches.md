---
status: accepted
date: 2026-12-08
---

# Prune finished worktrees and their branches

With many coding agents each working in a worktree of its own (ADR 0017), finished worktrees and
their branches pile up, and clearing them meant going to the terminal for every one. A "Prune"
dialog now lists the branches whose work has landed, with check boxes, and removes the
chosen ones with their worktrees. This amends ADR 0007, ADR 0016 and ADR 0017, which ruled out
deleting branches and worktrees (issue #61).

## What counts as finished

A local branch of a clone with a remote is finished when either:

- its tip is in `origin/<default>` (merged with a merge commit, or fast-forwarded), or
- GitHub has a pull request into the default branch, merged, whose head commit is exactly the
  branch tip. This covers squash and rebase merges, whose commits never reach the default branch.

Never offered: the default branch, the branch of the main clone, a branch checked out in a
worktree that cannot be read, and a branch merged only by ancestry that has not moved since it was
made (its reflog has only the tip), such as an issue branch just started from the default branch,
which is "merged" too. A branch made at a merged pull request's head (`gh pr checkout`) has not
moved either, but is finished, so the rule does not apply to it.

Offered, but unchecked, with the reason shown (a "doubt"):

- its tip is a commit of the default branch's own first-parent history: a branch that may never
  have had work of its own once its reflog has expired, or an old `master` after a rename;
- the branch it tracks still exists on origin, as for `develop` or `release/*`. For a repo on the
  board GitHub's branch list is asked, since redpaw's fetch does not prune remote-tracking
  branches; otherwise the fetched ones are used. In a repo that does not delete merged branches on
  GitHub, every branch starts unchecked.

## Write scope

Removal runs in this order, one branch at a time per clone:

- `git worktree remove <worktree>`, only while the worktree still has the branch checked out
  (the board's view may be up to 30 seconds old). Git refuses modified or untracked files and
  locked worktrees. Ignored files go with the folder.
- If Git refuses because of initialized submodules, manual Prune and opt-in cleanup after
  merge use the same checks. Read the worktree and each nested submodule for tracked and
  untracked changes, regardless of submodule ignore settings. Keep the worktree if a submodule
  has a stash, commits in its refs or reflogs outside its local remote-tracking branches, or
  repository storage we cannot verify. T3 Code's checkpoint refs (`refs/t3/*/checkpoints/*`) do
  not count: it adds one to every submodule on each agent turn, changed or not, so they would block
  every such worktree. They go with the worktree. The prune result names the path and reason. After the
  checks, recheck the branch and its tip and retry with one `--force`. Git still refuses locked
  worktrees. These checks use local Git state and run under Redpaw's worktree claim. External Git
  processes can still change state during removal.
- `git branch -D <branch>`, only while the tip is still the commit that was checked. `-D` because
  git cannot see a squash-merged branch as merged; the check above stands in for git's own, and git
  still refuses a branch checked out in any worktree.

Prune preserves locked worktrees, the main clone, unfinished branches, and branches on GitHub.
ADR 0026 describes branch deletion on GitHub when redpaw merges a pull request.

## Consequences

- The dialog is the confirmation. Every finished branch without changes or doubt starts checked;
  one with uncommitted or untracked files in its worktree is shown, greyed out, and cannot be
  checked.
- The request names each branch with its clone and the sha the dialog showed. The server lists the
  finished branches again and refuses one that is no longer finished, has moved, or has changes.
- The ancestry check uses the local `origin/<default>`, so a branch merged since the last fetch
  shows up after a fetch (or through its pull request). The default branch is the one GitHub names,
  otherwise `origin/HEAD`.
- GitHub is asked only about branches git cannot see as merged, and only for repos on the board.
  When it cannot be asked, those branches are left out and the dialog says why; at removal, a
  chosen branch left out that way is reported with GitHub's reason.
- The dialog opens from a repo's header for every clone on that row, or from the board
  header for every clone that is not hidden.
