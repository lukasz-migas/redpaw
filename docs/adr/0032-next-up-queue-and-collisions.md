---
status: accepted
date: 2026-12-22
---

# One queue of what to do next, and warnings about branches that will conflict

Needs attention was three lists (inbox, failing default branches, your pull requests). Which item to
start with was left to the reader, and nothing could be put aside. With several agents working in
worktrees, two branches can also change the same lines for days before a merge shows it.

## The queue

- One list, ranked by what to do: fix CI on a default branch, review, address a review, fix the
  checks of your pull request, resolve its conflicts, merge it, check an overlap, read a mention,
  pick up an assigned issue. Within an action: unseen first, then the newest change.
- Something that waits for several reasons is listed once, under the first of them.
- Merge is offered when the checks passed (or there are none), no conflict is known, and it is
  approved, or no review is required and none you asked for is open. A pull request that waits for
  others, or already merges by itself (ADR 0025), is not listed: there is nothing to do.
- **Done** hides an item until it changes: a new commit for checks and merges, any update for the
  rest. **Snooze** hides it until a time, whatever happens. The marks are kept on the server, like
  the seen marks, so paired devices agree. The newest 1,000 are kept.
- The queue is worked out in the browser from the snapshot, so it costs no request to GitHub. It
  knows the 20 newest open pull requests of each repo that the board polls, and the inbox.

## Collisions

- The open pull requests and worktree branches of a clone that go into the same base branch are
  merged with each other in memory (`git merge-tree`, git 2.38 or newer), when they change a file
  in common. Comparing file names alone was not taken: most branches that share a file merge fine.
- Only what is committed counts. A worktree on a pull request's branch is part of that pull request,
  with the commits it did not push yet.
- Left out: lock files and generated files, files a branch already conflicts on with its base, and
  branches that have landed or whose upstream is gone.
- A pull request counts once its commits are in the clone. The background fetch (ADR 0030) brings
  those of the repo's own branches, not of forks. Two worktrees in different clones of one repo are
  not compared. A partial clone is skipped, because merging would download the files it left out.
- Read when a page asks, again when a branch gets a commit, and every 5 minutes. The result for two
  commits never changes, so it is kept in memory. Merges run one at a time: with 40 branches that
  all change one file, the most that is compared per clone, the first read took about 10 seconds and
  the next ones under a second.
- The queue lists only pairs with a pull request of yours or a worktree branch without one. The
  pull request page and the worktree rows show every pair.
