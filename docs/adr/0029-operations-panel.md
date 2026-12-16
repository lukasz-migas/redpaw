---
status: accepted
date: 2026-12-16
---

# Operations panel

A bulk run such as "Pull all" showed its progress only in a toast of the page that started it.
Action history (ADR 0019) and the retry queue (ADR 0028) were separate dialogs. After a reload, or
on another device, it took several steps to tell what finished, what failed and what still waits.
One "Operations" panel now shows bulk runs as they go, what the actions of the last day came to,
and the retry queue (issue #186). It replaces the Retry queue dialog.

## What is kept

- Each bulk run (Fetch all, Pull all, Prune, Commit in several repos, bulk issue actions, the
  dependency batch, the release train fetch) keeps a row in a `batches` table of `history.db`: its
  id (the batch id its entries already share), label, number of steps, and when it started and
  ended. The route starts it before its first step and ends it in a `finally`.
- A bulk run still running when redpaw starts again was cut off. It is marked interrupted, and the
  steps it never recorded are shown as unknown: how they ended cannot be established. A second
  redpaw that opens the same folder and then fails to take the port marks the runs of the first
  one too; the end of such a run clears the mark. A run that
  ended normally with fewer entries than steps is not called unknown, as a step refused before it
  ran is never recorded (ADR 0019).
- The release run (ADR 0021) has its own page and no number of steps, so it keeps no row; its
  entries are still grouped by their batch id.
- Nothing more is stored about a step than the history already keeps. Batches follow the
  history's retention: an ended one goes once it is past the age limit or older than the oldest
  entry kept, and clearing the history drops every ended one.

## The panel

- `GET /api/operations` gives the batches running or from the last day and the newest 200 entries
  of the last day, with every entry of those batches; the panel says when entries were left out.
  AI calls are left out, as they change nothing. It is read only while the panel is open, and again
  after `action` events, which starting and ending a batch now send too: at most every half second
  while they keep coming, so the progress of a run shows as it goes.
- The page groups entries by batch, and the tries of one queued write (sharing its retry id) into
  one step. A step is done, failed, waiting to retry or being sent again, taken from its last try
  and its retry queue item. A step opens to its history entry, with the commands it ran.
- Sections: the retry queue (as the dialog had it), running bulk runs with a progress bar, then the
  last 24 hours, newest first. "Open action history" leads to the full, searchable history.

## Retrying

Only what the retry queue already covers is offered: "Retry now" and "Cancel" on a waiting item,
in the queue's section and under its step. They go through `POST /api/retries/run` and `cancel`,
so the head checks, the list of writes that may be queued and one item per pull request and action
stay as ADR 0028 has them. Failed steps outside the queue offer no retry.

## Consequences

- The header button of the panel is always shown, with the count of waiting retries as before. The
  palette entry and shortcut keep their id (`retryQueue`), so keys bound to it still work.
- The progress toasts stay for the page that started a run.
