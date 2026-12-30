---
status: accepted
date: 2026-12-30
---

# Make and show GitHub stacks

redpaw merged stacks (ADR 0034) but neither showed them nor made them. A pull request that goes into
the branch of another is not in a stack by itself: GitHub has to be asked, and only its REST API can.

## Decisions

- The offer appears where the base is another open pull request's branch: on the page of an open pull
  request, also right after its base was changed (ADR 0035), and as an unticked box in the new pull
  request dialog. There is no separate screen to build a stack in.
- redpaw follows the branches down from there. It ends at a stack that is there already, which the
  pull request joins on top with those in between, or at a branch no open pull request comes from,
  and then all of them make a new stack.
- The stack is shown before it is made, and the page sends the pull requests it showed below. When
  they are others by then, nothing is sent.
- Not possible, each with its reason: a pull request from a fork, one on a pull request in the middle
  of a stack, a branch that several open pull requests come from, and a circle of branches. GitHub
  adds only on top and stacks no forks; the others have no single answer.
- A pull request from the default branch, such as one into a release branch, is never offered as the
  one below, or everything going into the default branch would be offered a stack on it.
- When a new pull request is created but not stacked, it stays, and the dialog says why.
- The pull request page lists the whole stack, top first as on GitHub. Merge is off above another open
  one, with the one to merge first named; the server checks that again (ADR 0034).
- Lists show the position from the bottom, such as 2/3. It is part of the cheap check for changes too,
  as GitHub does not say whether stacking counts as an update of the pull request.
- A stack is taken apart from the page of any pull request in it, after a dialog that names those that
  leave. GitHub has no way to take out only some: all that are not merged leave, except those queued to
  merge, which are then named. They keep their base branches, so one can be merged into the branch
  below it, which GitHub does not do within a stack. When the stack is no longer the one shown,
  nothing is sent.
