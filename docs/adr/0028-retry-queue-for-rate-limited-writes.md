---
status: accepted
date: 2026-12-15
---

# Retry queue for rate-limited GitHub writes

Merging several pull requests one after another ran into GitHub's secondary rate limit. The error
said "trying again after 05:22 PM", but that was only the pause of new requests (`RateLimitError`
in github.ts): the merges that failed were never sent again, and three pull requests stayed open.
A write refused for a rate limit now goes into a retry queue, is sent again once the limit resets,
and is checked again on GitHub before each retry, so nothing already done or no longer valid is
sent.

## Fewer refusals

- Every GitHub write (a REST request other than GET, and a GraphQL mutation) is sent one at a time,
  each at least a second after the one before started, as GitHub asks of clients to stay clear of
  its secondary limits. Reads are not held up. The tests send writes unspaced
  (`REDPAW_WRITE_SPACING_MS=0`).
- The snapshot carries `rateLimits`, the limits used up and when each resets. While one is in force,
  the header shows a warning saying until when; it opens Settings, Maintenance, with GitHub's usage.

## What is queued

- Only rate-limit refusals: a request held back by the local pause, or refused by GitHub (403 or
  429 with GitHub's rate-limit signs). Both mean GitHub changed nothing, so a retry cannot do a
  thing twice. Other failures (conflicts, new commits, 5xx, timeouts) are not queued; what can be
  queued is decided in one place (`RetryQueue.guard`), so temporary failures can join later.
- Only these writes, from wherever they are asked for:
  - `pull.merge`: the PR page, and "Merge N green" of the Dependency updates tab (ADR 0022)
  - `pull.update-branch`: the PR page
  - `pull.auto-merge`: GitHub's auto-merge from the PR page, "Merge when green" (ADR 0025, when no
    failed workflows are rerun with it), and "Auto-merge N" of the Dependency updates tab
- Not comments, reviews with a body or new pull requests and issues: the queue would have to keep
  their bodies, which the history never does (ADR 0019), and "already done" is hard to tell. Not git
  commands, which do not go through GitHub's API.
- At most one queued item per pull request and action. Asking again replaces it (with the new head
  and options); doing it by hand, successfully, ends it as "done by hand".

## Retrying

- Automatic: the first retry runs once the limit resets, plus 5 seconds. Each item can also be
  retried now or cancelled.
- One at a time, at least 3 seconds apart, so the queue itself does not set off the limit again. A
  rate-limited retry holds back the whole queue until the new reset.
- With every page closed too, as long as redpaw runs. This is a deliberate exception to ADR 0006:
  a retry is one write the user already asked for, at a known time, not polling.
- Before each retry the pull request is read again:
  - merged (or, for auto-merge, auto-merge already on, or already kept to merge when green): ends
    as "no longer needed"
  - gone, closed, moved past the head the user saw, a draft (for merges), or with conflicts: ends as
    dropped, with the reason; nothing unseen is ever merged (ADR 0010)
  - update-branch no longer behind its base: "no longer needed"
  - otherwise the original action runs again with its own checks: the PR page's merge re-reads
    `mergeable`, a dependency merge re-runs every check of ADR 0022 (bot author, green checks,
    `mergeable_state`, an approval already given is not given again), and merge when green re-runs
    its own `set`.
- Rate-limited again: it waits for the new reset. It expires after 5 rate-limited attempts or 24
  hours, whichever comes first.
- A queued item keeps what is needed to repeat the action exactly: merge method,
  delete-branch-after-merge, the head the user saw, the base for an update, the batch and the
  paired device that asked.

## Storage and display

- Queued items, and those that ended in the last day, are kept in `history.db`, in a table of
  their own (`retries`), so a restart keeps them and Clear cache never drops them. Clearing the
  action history leaves them too.
- The snapshot carries `retries`: the waiting ones and those that ended in the last day. They are
  listed in the Operations panel (ADR 0029), whose header button shows their count while some
  wait; the command palette and a shortcut with no key by default open it too. Each row shows the
  action, the pull request, why it waits or how it ended, the attempts and the next try, with
  "Retry now" and "Cancel", and "Cancel all" when more than one waits. "Retry now" puts an item
  first, but still waits for a limit in force: a try before the reset would only be refused again
  and use up one of its tries.
- The page that asked gets a "queued" answer (202) instead of an error and says when the retry is,
  in the page's own time zone (a paired device may be in another one); the PR page shows the queued
  action in place of its Merge button. A dependency batch counts a queued pull request apart from
  the failed ones, with when it is retried.
- How an item ended is an alert (ADR 0012): for one that ended while a page was open, and for one
  that ended while none was, when a page next opens (the ids already alerted are kept in the
  browser). One the user cancelled or did by hand gives none. This is the one alert not worked out
  from two looks at the board, since retries run with every page closed.

## Action history

- The failed attempt stays a failed entry, its error saying it was queued. Each retry is an entry
  of its own, done or failed, including one that found the retry no longer needed or no longer
  valid. All of them share the item's retry id (`retry_id`), as a batch shares its batch id.
- Cancelling a queued item is recorded as `pull.cancel-retry`.
- Failed merges, updates and auto-merges no longer say what did not happen ("Merged #160" became
  "Merge #160"); the summary says "Merged" only once the merge went through.

## Consequences

- `POST /api/retries/run` and `POST /api/retries/cancel` (`id`). Paired devices may use them under
  the same rules as other writes.
- Merge when green (ADR 0025): a rate-limited merge keeps waiting and is tried again on its next
  read, instead of stopping. It does not go into the retry queue, which would check the same things
  twice.
- An auto-merge asked through merge when green is sent again through it, so it is dropped when that
  setting was turned off meanwhile. One that also reruns failed workflows is not queued: a retry
  would lose reruns that went through, or start again ones that did not.
