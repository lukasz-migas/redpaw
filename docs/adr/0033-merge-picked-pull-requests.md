---
status: accepted
date: 2026-12-25
---

# Merge several pull requests picked from the list

The Dependency updates tab (ADR 0022) merges one update across many repos. One repo with many open
updates still took one merge per update, and other pull requests could only be merged one by one.
The pull request list of the board and of the repo page, which had no ticking (ADR 0024), now lets
open pull requests be ticked and merged after one confirmation.

## Decisions

- Any open pull request can be ticked, a bot's or a person's. A button ticks the dependency updates
  that are green as far as the list knows.
- The list can be old, as a search is not read again on its own. So "Merge N" first reads the ticked
  ones again (`GET /api/pulls/merge-preview`) and the confirmation shows them as they are then: the
  ready ones, with their merge method and base branch, and the others with why they are left out.
- Only green ones are merged, with the checks and the repo's merge method of ADR 0022. Branch
  protection is never bypassed.
- Only the pull requests of Renovate and Dependabot are approved. A person's is never approved by a
  batch: approving is a review. One with a review asking for changes is left out, as in ADR 0025.
- They are merged by repo, the oldest first. A pull request going into the branch of another picked
  one is left out: once that one is merged, its commits would land on a finished branch and never
  reach the default one. It can be picked again after that merge, once its base is changed. Leaving
  it out before the batch starts also covers a batch split over requests and one retried later.
- One that conflicts or falls behind after an earlier merge (a shared lock file) is reported, left
  open and stays ticked, to be run again once the bot has rebased it. Updating branches, waiting for
  checks and merging in rounds were left out: a long background job that uses much CI.

## Consequences

- `POST /api/pulls/merge` answers as `POST /api/deps/merge` does and shares its code: claims, history
  (batch "Merge pull requests"), the retry queue (source `picked`) and deleting branches.
- The pull request search also reads the checks of the open ones on the page, in the query that
  already read whether they conflict, so every open row shows its checks.
- A stack is merged one pull request per batch.
