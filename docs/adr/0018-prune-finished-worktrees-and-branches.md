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

Two writes to the clone, in this order, one branch at a time per clone:

- `git worktree remove <worktree>`, without `--force`, only while the worktree still has the
  branch checked out (the board's view may be up to 30 seconds old): git refuses while anything in
  the worktree is modified or untracked, and for a locked worktree. Ignored files go with the
  folder.
- `git branch -D <branch>`, only while the tip is still the commit that was checked. `-D` because
  git cannot see a squash-merged branch as merged; the check above stands in for git's own, and git
  still refuses a branch checked out in any worktree.

Still never: forcing, deleting the branch on GitHub, removing the main clone, deleting a branch
that is not finished. (A merge from redpaw can delete the merged branch on GitHub; see ADR 0025.
Prune itself still leaves GitHub alone.)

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
