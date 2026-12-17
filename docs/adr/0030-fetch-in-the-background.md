---
status: accepted
date: 2026-12-17
---

# Fetch clones in the background

Commits pushed from another device stayed out of sight until someone fetched by hand, because the
ahead and behind counts come from the local remote-tracking branches. redpaw now fetches each
clone in the background while a page is open, so such a branch shows as behind, ready to pull, and
an alert says so. This is the first git write redpaw makes without being asked; ADR 0007 allows
fetch, and asks for confirmation of bulk actions the user starts, which this is not. A fetch moves
what the remote's configured refspecs say, normally remote-tracking branches and tags, as the
Fetch button does; it never touches a worktree.

## When a clone is fetched

- On the polling tick of ADR 0006, so only while a page holds the event stream open. Each clone
  is fetched every 5 minutes by default (Settings, General, Background fetch: on or off, and the
  interval from 1 to 60 minutes in `config.json`), at most every 10 minutes while every page is
  hidden.
- At the next tick when the GitHub overview poll sees a repo's default branch head
  (`defaultBranchSha`, already in the fingerprint) differ from the last read. That costs no extra
  API call, so a push to the default branch shows within about 3 minutes. It skips the interval,
  not the wait after a failed fetch. Reads of single repos do not count: they mostly follow a write
  of redpaw's own, and after a merge the after-merge pull would meet a background fetch of the same
  clone and fail on a ref lock. A push that such a read sees first waits for the interval.
- Other branches have no such signal without reading every branch's head from GitHub (more
  GraphQL cost), so they wait for the interval.
- Only clones with an origin that git could read and that are not hidden. The fetch is the one
  "Fetch" runs (`git fetch --all`), so other remotes are fetched too, but with
  `--no-write-fetch-head`: a command the user started may be about to read FETCH_HEAD (the
  conflict check of a pull request). Only the file's time moves, which the release train shows as
  when the clone was last fetched.
- At most 2 at once, out of the 4 network git processes, so a fetch or pull the user starts never
  waits behind a whole round. Those GitHub showed moving go first, then the ones fetched longest
  ago.

## Failures and alerts

- A background fetch that fails (VPN off, remote gone, no credentials) is logged on the server
  and shows no toast, since nobody asked for it. That clone waits at least 30 minutes for the next
  try. Prompts cannot hang it (`NO_PROMPT_ENV`, ssh `BatchMode`).
- Background fetches are not recorded in the action history, as with the other polling.
- The page raises a "new commits to pull" alert when a branch with an upstream, in a worktree or the
  idle default branch, goes from 0 behind to more. A branch behind already, a new clone or a switched
  branch gives none, and a push from this machine never makes a branch behind. A fetch by hand can
  raise the alert too. With 4 or more repos at once the alerts become one. The kind can be turned
  off for the browser in the alerts dialog, like the issue alerts.

## Consequences

- Nothing is pulled automatically: the user pulls from the repo view, as before.
- A fetch the user starts can meet a background fetch of the same clone, and git may then refuse
  one of them over a ref lock; trying again works.
- The "not fetched yet" hint for the idle default branch now shows only briefly, until the fetch at
  the next tick.
