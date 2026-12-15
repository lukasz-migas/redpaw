---
status: accepted
date: 2026-12-10
---

# Merge pull requests when their checks pass

A pull request often waits only for CI. GitHub's auto-merge covers that, but only in a repo that
allows it and has branch protection waiting for checks. Without protection, GitHub refuses to turn
it on while checks run ("unstable status") and, once they pass, says to merge it instead. Many of
the board's repos have no protection, so the PR page's Auto-merge button could not help there.
"Merge when green" (part of issue #106) covers both cases.

## Decision

- A setting, off by default: "Offer to merge pull requests when their checks pass". While it is
  off, nothing changes: the PR page keeps GitHub's own Auto-merge button where the repo allows it.
- With it on, open pull requests the board polls get an Auto-merge button, in the board's and the
  repo page's pull request lists and on the PR page. Nothing is merged unless someone pressed it
  for that pull request.
- The server reads the pull request again first (`POST /api/pull/merge-when-green`) and refuses one
  that is not open, has commits past the head the page showed, is a draft, already has GitHub's
  auto-merge, or that the viewer cannot merge (`viewerPermission` below WRITE). Then:
  - when the repo allows auto-merge and GitHub reports it BLOCKED (protection is waiting), GitHub's
    auto-merge is turned on, at that head. GitHub merges it later, with redpaw closed too;
  - otherwise redpaw keeps it, with the head and the merge method, in `cache.db`, so a restart
    keeps it.
- Kept ones are read on the board's polling (ADR 0006), so only while a page is open: every
  minute while a page is shown, every 3 minutes while every page is hidden, and once right after
  being set. One GraphQL query per pull request.
- A kept one is merged, at the head it was set at, only when every check passed (a head with no
  checks in a repo whose default branch has some is waiting for them, as in ADR 0022; elsewhere it
  counts as having none only once it stayed without any across reads for 2 minutes, kept in memory,
  since checks run only on pull requests give no earlier hint; checks slower than that to register
  are missed), no review asks for changes, and GitHub reports it CLEAN or HAS_HOOKS. BLOCKED is
  never merged, since an admin's merge through the API would go past branch protection.
- A push past that head stops it, so nothing unseen is merged (as ADR 0010 merges). So do closing
  it, its repo leaving the board, turning the setting off, and a merge GitHub refuses (with
  GitHub's reason). So do conflicts and being behind a base it must be up to date with, since only
  a new head clears them, and it is refused at once when set in either. Failed checks only make it
  wait: a rerun that passes still merges it. So does a merge refused by a GitHub rate limit, which
  is tried again on a later read (ADR 0028).
- Approvals are not given: these are the viewer's or a colleague's pull requests, not bots' ones
  (ADR 0022).

## Consequences

- The snapshot carries `greenMerges`: the waiting ones with what each waits for, and those that
  merged or stopped in the last hour, so open pages raise an alert when one merges or stops.
- Setting it is one action history entry (`pull.auto-merge`), stopping it another
  (`pull.disable-auto-merge`), and redpaw's merge is a `pull.merge` entry with no device, as it
  comes from the polling, not from a request.
- With every page closed, nothing kept by redpaw merges; it merges at the next read once a page is
  open again. Merging with no page open would need polling without one, which ADR 0006 rules out
  for now.
- Clearing the response cache in the settings also forgets the waiting ones after a restart.
