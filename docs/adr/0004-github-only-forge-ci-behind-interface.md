---
status: accepted
date: 2026-12-05
---

# GitHub is the only forge; only CI sits behind a provider interface

Repos, pull requests and issues come from GitHub alone, with one account. CI is the one area meant
to be open-ended: GitHub Actions is the first provider, and a second provider (GitLab CI, CircleCI,
Buildkite, Jenkins) must be addable without touching the board.

We did not abstract the forge because nobody needs a second one yet, and an abstraction designed
from a single example would be wrong. Clones whose origin is not on github.com still appear on the
board, with local state only.

## Consequences

- The interface is `CiProvider` in `src/server/ci.ts`, extracted in plan step 2: list workflows,
  list runs, rerun, cancel. The board and the API depend on it; `githubActions` is the only
  implementation.
- Step 3 added what the test view needs: one run with its jobs, one job, the end of a job's log as
  plain text, a job's annotations, and the XML report files a run stored. The log is handed over
  as the CI system wrote it; cleaning it (`src/server/logs.ts`) knows the GitHub Actions line
  format and will need a second variant for a second provider.
- A pin still names its repo by GitHub slug. A second provider will need a provider field on the
  pin; it was not added ahead of time.
- Multiple GitHub accounts are deferred; the token lookup is a single function so adding them later
  does not reshape anything.
