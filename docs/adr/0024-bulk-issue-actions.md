---
status: accepted
date: 2026-12-09
---

# Bulk issue actions, sorting, and the issue browser on the repo page

Triage across many issues meant opening each one to close, label or assign it. The board's issue
browser (ADR 0014) now lets issues be ticked and changed together, and the repo page's Issues tab
is the same browser fixed to that repo, so it gains search, the state filter (open, closed, all),
the label, assignee and author filters, sorting and ticking. It used to list only the open issues
the board polls (20 per repo). The repo page's Pull requests tab is likewise the board's pull
request browser fixed to the repo, without ticking.

## Decisions

- Bulk writes are comment, close (completed or not planned, optionally with a comment), reopen
  (optionally with a comment), add or remove labels, and add or remove assignees, the writes
  ADR 0014 allows on one issue. The same comment goes on each issue. Title and description edits
  stay one issue at a time.
- `POST /api/issues/bulk` takes the action, its body as the one-issue route takes it, and up to 100
  issues of repos on the board. The whole request is checked before anything is sent. Issues are
  written one after another, as GitHub asks of content writes, each kept in the action history
  under one batch; one that fails does not stop the others. The answer lists each issue with its
  error or null, and the board reads GitHub once, after the last.
- Close is sent only for the ticked issues that are open, reopen only for closed ones.
- Labels and assignees offered to add are those every repo of the ticked issues has (the first 100
  of each, as in ADR 0014); those offered to remove are those the ticked issues carry. Labels are
  still never created from the app.
- Ticking belongs to one search: changing a filter or the order clears it. Shift-click ticks a run,
  and one box ticks every issue loaded. After a write, the issues that failed stay ticked.
- Keyboard triage: `j` and `k` move through the rows as before, `x` ticks the row moved to, and
  Shift+C closes the ticked open issues as completed, Shift+R opens the comment box, Shift+L the
  labels and Shift+A the assignees. They work on the board and the repo page and can be rebound in
  the settings.
- "No label" and "No assignee" filter on `no:label` and `no:assignee`, the usual triage queues. Each
  rules out the label or assignee filter, so setting one clears the other.
- The browsers sort as GitHub search can: recently or least recently updated, newest, oldest, most
  commented, most reactions. The order lives in the address (`sort`), the default left out. A
  number search (`#12`) ignores it.
- After a write the cached results change at once (searchCache.ts): an item moves to the top only
  when the search sorts by last update, and otherwise keeps its place.
- The repo page keeps each tab's filters in its own address (`q`, `state`, `label`, `assignee`,
  `author`, `nolabel`, `noassignee`, `sort`), so they come back with the tab, as the other tabs' settings do.
