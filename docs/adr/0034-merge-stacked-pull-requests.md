---
status: accepted
date: 2026-12-28
---

# Merge stacked pull requests from the bottom up

GitHub refuses its usual merge call (`PUT /pulls/{n}/merge`) for a pull request in one of its stacks
and asks for the asynchronous one (`PUT /pulls/{n}/merge-async`). That one also merges every open
pull request below the one named, all or none, and its `sha` guards only the named one's head.

## Decisions

- Only the lowest open pull request of a stack is merged. One above it is refused, naming the one to
  merge first. Merging the rest with it would merge heads the user was not shown, which ADR 0010
  rules out. The cost is one merge per pull request; a "merge all N" with a confirmation listing each
  one can come later.
- `mergePull` reads whether the pull request is in a stack just before merging, so the pull request
  page, merge when green, the batches and the retry queue all follow the same rule. One in no stack
  is merged with the usual call, as before, for one more read.
- It asks for a direct merge with the chosen method, never bypassing rules, and reads the result
  every second for up to a minute. Only "merged" counts as merged: until then no branch is deleted
  and no local clone is updated.
- One GitHub is still merging, or has in a merge queue, is reported as such. Merge when green keeps
  it waiting, and a later read finds it merged and does what follows a merge. Asked again meanwhile,
  GitHub names the merge already under way, which is then waited for.
- A batch checks the stack before it approves a bot's pull request, so a refused one is not approved.
- Merge when green, where redpaw keeps the pull request itself, refuses one above another open one
  and stops one that became so: GitHub rebases it after the merge below, and a new head stops it
  anyway (ADR 0025).
- GitHub's own auto-merge is left as it was. It covers the pull requests below only when asked to
  (`includeStack`), which redpaw does not do.

A pull request whose base is another one's branch, but that is in no GitHub stack, is not affected.
