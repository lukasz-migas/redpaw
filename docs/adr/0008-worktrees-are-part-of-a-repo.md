---
status: accepted
date: 2026-12-05
---

# A repo is its main clone plus every linked worktree

Coding agents work in linked worktrees, often on branches that were never pushed, so a board that
inspects only the main clone would say "clean" while several worktrees hold unpushed work. redpaw
identifies a repo by its main worktree, reports every linked worktree under it, and flags the repo
when any one of them has uncommitted or unpushed work.

## Consequences

- A linked worktree found inside a scanned folder is never listed as its own repo; it is folded
  into the repo it belongs to.
- A worktree with no upstream branch still reports unpushed work: the count is the commits on HEAD
  that are on no remote at all. A plain ahead/behind comparison would report zero there.
- A repo with no remote has nowhere to push, so nothing in it counts as unpushed.
- Two separate clones of the same GitHub repo show as one row. The worktrees of the second clone
  are listed under it as well, marked as another clone, so their work is not hidden.
