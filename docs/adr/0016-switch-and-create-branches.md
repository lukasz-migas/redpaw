---
status: accepted
date: 2026-12-07
---

# Switch and create branches from a worktree, taking uncommitted changes along

Work often starts on the wrong branch: changes made on `main` that belong on `feat/x`, which may
not exist yet. Committing them where they belong meant leaving redpaw for the terminal. A worktree
on the repo page can now switch to another branch, or create a branch at HEAD and switch to it,
and its uncommitted changes come along. This amends ADR 0007, which left branch management to the
editor or terminal, and the "Not planned" list of the plan.

## Write scope

Two writes to the clone, both `git switch`:

- create: `git switch --create <name>` at HEAD.
- switch: `git switch <branch>` to a local branch, or `git switch --track <remote>/<branch>` for a
  remote branch, which makes a local branch of the same name that tracks it.

Never `--force`, `--merge` or `--discard-changes`. When the uncommitted changes would be
overwritten by the other branch, git refuses and nothing changes.

Still never: deleting or renaming branches, resetting, discarding changes.

## Consequences

- The branch to switch to must be one `git for-each-ref` lists for the repo (local, or remote
  without its `HEAD`), so a request never names an arbitrary revision or flag.
- A new name must pass `git check-ref-format --branch` unchanged, so shorthands such as `@{-1}`
  are refused, and must not start with `-` or be taken by a local branch.
- No confirmation: switching back undoes a switch, and git keeps the changes.
- A branch checked out in another worktree is refused by git itself.
- The new branch has no upstream; the worktree's "Publish branch" and "Create pull request"
  take it from there.
