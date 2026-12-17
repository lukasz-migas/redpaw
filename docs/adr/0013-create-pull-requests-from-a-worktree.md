---
status: accepted
date: 2026-12-06
---

# Create pull requests from a worktree, pushing the branch first

Opening a pull request was the one common step that still sent the user to github.com. redpaw now
creates it from a worktree on the repo page: it shows the commits and files that will be in it,
fills the description from the repo's template or an AI draft, pushes the branch when needed, and
creates the pull request through the REST API.

## Write scope

This adds one write to GitHub (create a pull request, then request reviewers and set labels and
assignees on it) and no new write to the clone. The push is the existing push of ADR 0007: it
publishes a branch without an upstream to origin under its own name, or pushes to the upstream.
It never forces.

## Consequences

- The head branch is read from git (`git status` of the worktree), never taken from the request.
  A detached HEAD, a branch without commits, or a branch that tracks a remote other than origin is
  refused.
- The worktree must be on the board and its repo on GitHub and on the board. The target is the
  clone's own repo or, for a fork, the parent GitHub names; the head is then `owner:branch`.
- The base must be one of the target's branches GitHub lists (the first 100, plus the default
  branch).
- The commits and files shown come from the local clone (`base..head` from the merge base with the
  local copy of the base branch), so a clone that never fetched the base shows nothing and says
  so. This keeps the preview fast and uses the same diff viewer as the commits tab.
- Warnings do not block: the branch is behind the base, there are uncommitted changes, or an open
  pull request for the branch exists (the dialog links to it, and the server refuses to create a
  second one). "Commit in several repos" takes that open pull request as its result instead, so
  a retry after GitHub opened one without saying so never opens a second.
- A worktree's commit form can commit, push and open a pull request in one action (the menu next
  to "Commit and push"). The pull request goes into the default branch, takes the commit's title
  and description, and is ready for review. It is offered only where "Create pull request" is. If
  opening it fails, the commit and push stay and the row offers the dialog to finish by hand.
- Reviewers, labels and assignees are set after the pull request exists. If GitHub refuses one of
  them, the pull request stays and the dialog shows what failed.
- The AI draft uses the summary provider (ADR 0011) with the user's pull request instructions. It
  sends the commit messages and as much of the diff as fits the usual budget.
