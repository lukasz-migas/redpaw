---
status: accepted
date: 2026-12-30
---

# Change the base branch of an open pull request

The base was picked when a pull request was created (ADR 0013), but a wrong one could only be put
right on GitHub. With several branches in work at once, one often goes into another first.

## Decisions

- A pencil beside the base on the pull request page opens one dialog that picks the branch and
  confirms. It is offered to whoever may edit the pull request, and lists the repo's branches on GitHub.
- The page sends the base it showed. When GitHub has another by then, nothing is changed.
- What would merge it without asking again was set for the old base, so it is stopped first: GitHub's
  auto-merge, merge when green (ADR 0025) and merges in the retry queue (ADR 0028). They stay stopped
  when GitHub then refuses the change, and the error says so. The other order could merge it into a
  base nobody approved.
- While redpaw is merging it (merge when green, or the retry queue), the change is refused, as that merge
  could still land in the new base.
- Merge when green also notes the base it was set at and stops on another, for a base changed on
  GitHub. That includes GitHub itself moving a pull request whose base branch was deleted.
- An AI summary is kept per head commit and base, since another base is another diff. Summaries
  written before this are not found again and have to be written once more.
- One in a GitHub stack (ADR 0034) is refused, as GitHub does not document what that does to the stack.
- One changed to the branch of another open pull request is then offered a stack on its page (ADR 0036).
