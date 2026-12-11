---
status: accepted
date: 2026-12-08
---

# Batch merging dependency updates

Renovate and Dependabot open the same update in many repos, and each pull request was opened,
checked and merged one by one on github.com (issue #103). A "Dependency updates" tab lists the bots'
open pull requests across the board, grouped by the update they make, and merges a group's green
ones in one confirmed batch, or turns on auto-merge for the ones still running their checks.

This widens the GitHub writes of ADR 0010, where a merge is one pull request on its own page, to
several pull requests after one confirmation.

## Reading

- One GraphQL search per bot (`author:app/renovate`, `author:app/dependabot`), over the owners of
  the board's repos as `user:` qualifiers, 20 owners per search, not a `repo:` term per repo (ADR
  0006). Pull requests in the owners' other repos are dropped after reading. The searches are
  queued with the app's other searches, one at a time, and run while the tab is shown, again each
  minute, never by the board's poll. Each search reads the newest 100; the tab says how many more
  GitHub found, some of which may be in repos not on the board.
- A search GitHub refuses or does not finish fails the whole read, and the tab says it could not
  read the updates, rather than showing an empty or partial list.
- Grouped by the package and version read from the title (`Bump hono from 4.13.23 to 4.13.24`,
  `update dependency hono to v4.13.24`), the same update from both bots in one group. A title that
  names no single package (a grouped update, lock file maintenance) is a group of its own.
- Each pull request shows as green, checks running, failing, conflicts or draft. A head with no
  checks counts as green only in a repo whose default branch has none; elsewhere its checks have
  not registered yet (GitHub has no rollup in the moments after a bot pushes), and it counts as
  running. A failing one links to the run page of its first failing check, or to the check on
  GitHub when it is not a workflow run.

## Writes

Only the bots' pull requests: the server checks the author on GitHub (a `Bot` named `renovate` or
`dependabot`) before each write, whatever the request says.

"Merge N green" takes the group's green pull requests in repos that allow a merge method. Each is,
one after another:

1. read again: refused when it is no longer open, has commits past the head the tab showed, is a
   draft, or its checks are not green (none counts as above, and a head with none is refused
   as "not registered yet" while its commit is under 2 minutes old, as checks run only on pull
   requests give no earlier hint; the bots write a new commit on each push);
2. its `mergeable_state` read: refused, before any approval, unless GitHub reports it `clean` or
   `has_hooks`, or `blocked` without the viewer's approval (which the approval may lift). So one
   with conflicts, behind its base or with checks not green is not approved;
3. approved, unless the viewer's latest review already approves it;
4. merged with the repo's merge method (the viewer's default when allowed, else the first
   allowed), at the head the tab showed, only when GitHub reports it `clean` or `has_hooks`.
   `blocked` means branch protection still wants something, and the merge is refused rather than
   sent: an admin's merge through the API would go past protection. While GitHub says `unknown`,
   or `blocked` right after the approval, it is read again up to three times, two seconds apart.

"Auto-merge N" takes the group's pull requests whose checks are still running, in repos that allow
auto-merge and where it is not on yet. Each is read again as above (failed checks refused), and
refused before any approval when GitHub could merge it now (`clean`; "Merge" takes it instead, as
GitHub refuses auto-merge there) or it has conflicts. Then it is approved the same way and set to
auto-merge with the repo's merge method and the head the tab showed. GitHub merges it once its
checks pass and protection allows, so nothing is bypassed.

A failure in one pull request leaves the others to go on. Nothing is retried on its own. A batch
claims its pull requests when it starts and releases each when done; one asked for by a second
batch meanwhile is reported there as "Another batch is working on it", not acted on twice. Claims
live in the server's memory, so they cover one server, which is all a local app has.

## Consequences

- `GET /api/deps?repo=...` lists, and `POST /api/deps/merge` (`action` `merge` or `auto-merge`, up
  to 100 pull requests with their head sha) answers in JSON lines like "Pull all", one result per
  pull request.
- Each pull request is one action history entry (ADR 0019), `pull.merge` or the new
  `pull.auto-merge`, with the approval and the merge as its commands, and one batch id per batch
  ("Merge dependency updates", "Auto-merge dependency updates").
- A board tab, "Dependency updates" (`u`), after Pull requests. It has no count, as that would need
  the searches on every poll.
- Closing a bot's pull request, commenting on it (`@dependabot rebase`, Renovate's rebase box) and
  updating a branch that is behind stay on GitHub.
