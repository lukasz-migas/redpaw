---
status: accepted
date: 2026-12-05
---

# Use the installed git binary, with a fixed and narrow set of operations

redpaw shells out to the user's `git` instead of using a git library, so the user's credentials,
commit signing, hooks and config apply exactly as they do in a terminal. The API exposes only fixed
operations and never an endpoint that runs an arbitrary command, because the server is a remote
control for every configured repo and will be reachable from a phone (ADR 0012).

## Write scope

Allowed: stage whole files, commit, push, fetch, fast-forward pull, including "fetch all" and
"pull all" across repos. The default branch can also be fast-forwarded while no worktree has it
checked out, by fetching its upstream into it (`git fetch <remote> <ref>:refs/heads/<branch>`, never
with `+`); git refuses a move that is not a fast-forward. "Pull all" includes it.

The commit form can run the configured pre-commit hooks with `git hook run pre-commit`. Git
stages the same whole files in a temporary index for the run, preserving the user's staging.
Hooks can edit files in the worktree. The form shows the result, and Action History keeps it.

Never: force-push, discard or reset local changes, delete branches (except a finished branch with
its worktree, ADR 0018).

Merges and every bulk action ask for confirmation.

Creating a pull request pushes the branch with the same push when needed (ADR 0013).

Switching to a branch, or creating one at HEAD, with the uncommitted changes coming along
(ADR 0016).

Starting a branch for an issue from origin's default branch, in a worktree without changes to
tracked files or in a new worktree next to the clone (ADR 0017).

Creating a linked worktree next to a clone on the board uses `git worktree add`. It can check out
an existing local branch or start a new branch from a local ref. For a pull request, Git fetches
`refs/pull/<number>/head` from the clone's origin and checks that it matches the commit shown.
New branches start without an upstream.

Removing a finished branch, one whose work landed in the default branch, with its worktree
(ADR 0018).

## Considered Options

- **isomorphic-git or libgit2 bindings.** Would bypass credential helpers, signing and hooks, or
  need a native module.
- **Hunk staging, branch management, rebase, conflict resolution in the UI.** Left to the editor or
  terminal, reached by an "open in" button. Switching and creating branches were taken in later
  (ADR 0016). The dashboard's advantage is cross-repo bulk actions, not being a git client.

## Consequences

- Read commands run with `--no-optional-locks` so background polling never blocks the user's own
  git commands.
- Git processes are capped (8 at once) with a timeout.
- A commit takes exactly the files chosen in the dialog, whole (`git commit --only`). Hunks staged
  by hand for one of those files are committed as part of the whole file; changes staged for other
  files stay staged and are not committed.
- File names from a request must be paths `git status` reports, and are passed to git as literal
  names, never as patterns.
- "Commit in several repos" reports the commit, push and pull request of each worktree apart. A
  retry names the commit made before instead of the files: HEAD must still be that commit, and
  the push is skipped when the upstream already has it, so a retry never commits twice.
- Every write names a worktree by path, and the path must be a worktree already on the board.
- "Open in" starts one of a fixed list of editors and terminals, chosen in the settings by id. The
  command line is never taken from a request or from the config file.
- Checking out a pull request in the main clone runs `gh pr checkout`, because it handles forks. It
  is the one write that does not go through `git` directly.
