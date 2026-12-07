---
status: accepted
date: 2026-12-07
---

# Start work from an issue: a branch from the default branch, in a clean or new worktree

Starting on an issue meant leaving redpaw: fetch, make a branch named after the issue, maybe a
worktree, link it on GitHub, open the editor. The issue page now does this in one dialog. This
amends ADR 0007, which listed the writes to a clone, and ADR 0014, which listed the writes to an
issue.

## Write scope

Writes to the clone, all with the installed git (ADR 0007):

- `git fetch origin`, so the branch starts from the current default branch.
- In an existing worktree: `git switch --no-track --create <name> origin/<default>`.
- Or a new worktree: `git worktree add --no-track -b <name> <folder> origin/<default>`, where the
  folder is `<clone>-<name>` next to the main clone (a `/` in the name becomes `-`).

One write to GitHub, when asked (on by default): the GraphQL mutation `createLinkedBranch`, which
links the branch to the issue under Development. GitHub creates the branch on the repo as it
links it, at the commit the local branch starts from.

Still never: forcing, resetting, discarding changes, deleting or renaming branches or worktrees.

## Consequences

- The branch name must pass `git check-ref-format --branch` unchanged and not start with `-`, as
  in ADR 0016. It is refused when a local branch or `origin/<name>` has it, and a new worktree is
  refused when its folder exists. The suggested name is `<number>-<title words>`, as GitHub names
  branches it creates for an issue, at most 50 characters.
- An existing worktree must be a worktree on the board of a clone of the issue's repo, and must
  have no changes to tracked files (conflicts included). Untracked files are allowed and come
  along. The dialog greys out worktrees that do not qualify; the server checks again.
- `--no-track`: tracking `origin/<default>` would send a plain push to the default branch. The
  new branch has no upstream; "Publish branch" or "Create pull request" pushes it under its own
  name (ADR 0013), which fast-forwards the branch GitHub made when linking.
- The default branch comes from the board's GitHub data. Before the first GitHub read it is not
  known and the request is refused.
- Once the local branch exists, nothing undoes it. A link GitHub refuses (no push permission, a
  name taken on GitHub in the meantime) or an editor that does not open is reported as a warning
  next to the result; the branch stays. The link can then be made from the issue on GitHub.
- A new worktree goes next to the first clone of the repo, the one the board's row is built from;
  the dialog shows the folder it will make.
- The issue page lists the branches linked to the issue (the first 100). A linked branch checked
  out in a worktree here gets a "Create pull request" link to the repo page.
- A pull request into the clone's own repo, from a branch whose name starts with an issue number
  that lists the branch as linked, starts its description with `Closes #<number>`. The name alone
  is not trusted: `2024-cleanup` closes nothing unless issue 2024 links it. An AI draft of the
  description keeps the line, unless the draft already closes that issue itself. A pull request into
  the parent of a fork does not get it, since the number belongs to the fork.
