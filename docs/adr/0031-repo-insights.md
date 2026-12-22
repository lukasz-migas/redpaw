---
status: accepted
date: 2026-12-22
---

# Repo insights from the clone and GitHub

GitHub's Insights pages spread a repo's numbers over several pages, count lock files as work and
cannot be clicked through to what they count. redpaw shows them in one tab of the repo page.

## Where the numbers come from

- Commits and changed lines: `git log --no-merges --numstat` on the clone's default branch as last
  fetched. That is one read-only command (ADR 0007), costs no API calls and gives the files too.
  GitHub's own statistics API was the alternative: it answers 202 until it has computed them, knows
  only weekly sums per person, and leaves lines out for repos with 10,000 commits or more.
- Pull requests, reviews and issues: GraphQL, last updated first, until the period and the one
  before it are covered. Comments: REST, in conversations and on code. The pull requests open the
  longest are a query of their own, because nobody may have touched them in the period.
- Without a clone only the GitHub half is shown, and a note says what a clone adds.
- A partial clone (`git clone --filter`) gives commits but no lines or hotspots, and a note says so.
  Counting lines would make git download the contents of every old file, one commit at a time.
- GitHub answers 404 for the comments in conversations of a repo with both issues and pull requests
  turned off, as mirrors often have. That counts as no comments, not as a failed read.

## Decisions

- The server sends the history, and the browser counts it. One list of events feeds the cards,
  plots, people and drill-down lists, so a number and its list cannot disagree, and switching bots
  or generated files needs no new read.
- Nothing is read until the tab is open, and it is never part of the polling of ADR 0006. What
  GitHub said is kept in memory for 10 minutes per repo; Refresh forgets it.
- Lines in lock files and generated files are left out by default, by the same rules that fold
  them in a diff, and so is everything by bots. A note says how much was left out.
- Commit authors are matched to GitHub accounts by email, so a person with several emails counts
  once. The clone's `.mailmap` applies first.
- Merging and closing count for the author of the pull request, since GitHub's list does not say
  cheaply who pressed the button. Closing an issue or a pull request is not counted for anyone.
- Weekdays and hours are by the author's own clock, days in plots by the clock of the browser.
- A change from the period before is shown without a colour: more commits or lines is not better.

## Limits

Read at most: 10,000 commits, 2,000 pull requests, 1,000 issues, 2,000 comments in conversations
and 2,000 on code, 200 tags, 30 reviews per pull request. When a limit cuts a period short, a note
under the plot names what is missing and from when, and the comparison is left out. A shallow clone
is treated the same way, and the lines of its oldest commits are not counted: without their parents
they seem to add every file. "From when" goes by when commits were made, not written, because a
rebased commit can have been written years before the ones around it.
