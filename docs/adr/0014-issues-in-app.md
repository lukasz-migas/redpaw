---
status: accepted
date: 2026-12-06
---

# Issues on their own page in the app

Until now every issue link left redpaw for github.com; only creating an issue happened in the app
(ADR 0010). Triage across many repos meant a browser tab per issue. redpaw now shows an issue on
its own page, built like the pull request page, and does the common writes from there.

## Write scope

These writes to GitHub, all through the REST API with the token of ADR 0005:

- comment (`POST /repos/{slug}/issues/{n}/comments`)
- close, as completed or not planned, and reopen (`PATCH /repos/{slug}/issues/{n}` with `state`
  and `state_reason`)
- add and remove labels (`POST` and `DELETE` on `/issues/{n}/labels`) and assignees (`POST` and
  `DELETE` on `/issues/{n}/assignees`). Only the changes are sent, so a label or assignee someone
  else set in the meantime stays
- edit the title and the description (the same `PATCH` as closing)
- link a branch to the issue (`createLinkedBranch`), added by ADR 0017

Nothing else: no comment edits or deletes, reactions, milestones, projects, locking, transfers or
sub-issues. They stay on github.com.

## Consequences

- The page is read live with GraphQL, so any issue of a repo on the board opens, closed ones too,
  not only the 20 the board keeps per repo. Repos that are not on the board are refused, like the
  pull request routes.
- The timeline shows comments and one-line events (closed, reopened, labeled, unlabeled, assigned,
  unassigned, referenced): the first 10 items and the newest 90, in one query. On a longer
  timeline the page marks how many items between them it did not read, and links to GitHub.
- A `#12` reference cannot say whether it is an issue or a pull request. It links to the issue page,
  which goes on to the pull request page when GitHub answers with a pull request. References to
  repos that are not on the board still go to GitHub.
- GitHub keeps no version on an issue, so a title or description saved from here could overwrite
  an edit made elsewhere. Before saving either, the server reads the issue again and refuses when
  the stored text differs from what the page showed; the page keeps the user's text.
- Controls are hidden when GitHub says the viewer may not use them: `viewerCanUpdate` for the
  title and description, `viewerCanClose` and `viewerCanReopen`, triage permission or more on the
  repo for labels and assignees, and no comment box on a locked issue without write permission.
  GitHub still checks every write.
- Labels and assignees come from the same lists as the new-issue dialog (the first 100 of each).
  Labels cannot be created from the app.
- After each write the page reads the issue again and the board reads GitHub again (all repos, as
  after a pull request action). The page does not poll.
- A comment, title or description being written is kept in the browser's localStorage per issue,
  so leaving the page does not lose it; it is removed once sent or cancelled. An edit draft keeps
  the text it replaces as it was when editing began, so the conflict check above still holds after
  the page has read the issue again.
- The issue browser on the board's Issues tab (open and closed, filters, search, paging) reads
  GitHub search with `is:issue`, so pull requests never take room in a page, and works out
  further pages from GitHub's count. Search allows 30 queries a minute and hands out the first
  1000 results of a query; the tab says when a search has more than that. A search is not read
  again while the tab keeps it, so loaded pages do not use up the limit, and results are not
  stored in the cache.
- The browser reads only repos on the board: the server refuses `repo:`, `org:`, `user:` and
  `owner:` in the free text and drops any result from another repo. `#12` (or `12`) reads issue
  12 of each repo searched, since GitHub search does not match numbers. One search names every
  board repo; GitHub skips repos it cannot see, and a board too large for one request address
  (some 250 repos) is asked to pick a repository.
- The board's Pull requests tab is the same browser with `is:pr`, under the same rules. It adds a
  Merged state (`is:merged`); Closed means closed without merging (`state:closed is:unmerged`).
