---
status: accepted
date: 2026-12-10
---

# Delete the branch after a merge

Merged branches pile up on GitHub in repos that do not delete them. A merge from redpaw can now
delete the pull request's branch on GitHub, as the "Delete branch" button on github.com does, and
a health check points at repos where GitHub keeps merged branches. This amends ADR 0018, which
ruled out deleting branches on GitHub, and widens the merge writes of ADR 0010 and ADR 0022.

## Setting and confirmation

One setting, "Delete the branch after merging" (General, Pull requests), off by default. It sets
where a checkbox starts in the merge dialog of a pull request and in the dialog of a batch merge
of dependency updates; the checkbox decides for that merge. Auto-merge, on its own or in a batch,
happens later on GitHub, so redpaw never deletes its branch; the repo setting below does. The
same goes for merge when green (ADR 0025), even where redpaw makes the merge from its polling. A
pull request's own merge dialog leaves the checkbox out for a branch in a fork and for a viewer who
may not push to the repo, and says the repo's settings delete the branch where that setting is on.

## What is deleted

After the merge, the pull request is read again, and its branch is deleted unless any of these
holds, in which case it stays and the action's summary says why:

- the pull request is not merged;
- the branch is in a fork;
- the branch is already gone, or is the default branch;
- its tip is not the head that was merged;
- another open pull request targets it, or comes from it (the same branch of the same repo; a
  branch of that name in a fork is another branch), which GitHub would close;
- GitHub says the viewer cannot delete it (protection, permissions).

The delete is `updateRefs` with the merged head as `beforeOid`, so GitHub refuses it when a push
came in after the read, and nothing pushed since the merge is lost.

A repo with GitHub's own "Automatically delete head branches" on is left to GitHub, so the two
deletes never race; the summary says the branch was left to GitHub's automatic delete, since
GitHub has rules of its own for which branches that removes. A failed read or delete never fails the merge, which has already happened.

## Health check

`branch-cleanup` warns when GitHub keeps merged branches in a repo, with a link to its settings.
It reads `deleteBranchOnMerge` from what the board already reads of each repo, so it costs no
extra API call. It is `n/a` for a repo not read from GitHub, an archived one (read-only), and one
whose settings the viewer may not change, since nothing can be done about it from here; the
settings link is left out for those, where GitHub shows a 404. `viewerCanAdminister` is part of
the poll's fingerprint, so a change in the viewer's rights is noticed at the next poll.

Unlike the other checks (ADR 0023, report only), this one can be fixed from redpaw: when it warns
and the board read `viewerCanAdminister` as true, the repo's Health tab shows "Turn on", which
sends `PATCH /repos/{slug}` with `delete_branch_on_merge: true` once a dialog confirms it. It
changes the repo for everyone who merges there, so the dialog says so; it is recorded in the
action history under pull requests, and the board reads the repo again so the check follows. The fingerprint of the board's
poll includes `deleteBranchOnMerge`, so a change made on github.com shows up too.

## Consequences

- The merge's entry in the action history ends with what happened to the branch, and the toast
  says the same.
- A branch deleted by mistake can be restored from the pull request's page on GitHub.
- The "Delete branch" button of a merged or closed pull request (ADR 0010) makes the same check for
  other open pull requests before it deletes, and refuses with the reason.
- Settings saved before this list the health checks they run, so `branch-cleanup` is off there
  until it is ticked in Settings, Repositories.
