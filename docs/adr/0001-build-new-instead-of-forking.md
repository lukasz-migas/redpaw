---
status: accepted
date: 2026-12-05
---

# Build a new tool instead of forking an existing dashboard

A survey on 2026-12-05 found no free tool that joins local git state, issues, pull request review,
per-test results, pinned CI workflows, commit and push, and pluggable AI summaries in one web app.
We build redpaw from scratch and borrow ideas only, because the closest projects cannot be extended
into it without fighting their design or licence.

## Considered Options

- **Fork Gitdeck (MIT, React, multi-account).** Closest in shape, but read-only by design and
  forge-side only: it has no local backend, so local state and commit/push have nowhere to live.
- **Reuse Pipedash for CI (16 providers).** GPL-3.0, which would force that licence on redpaw (MIT).
- **Use Orca or T3 Code.** Both cover git, PRs and checks, but are organised per agent worktree, not
  as a cross-repo board, and have no test view or pinned workflows.
- **GitKraken Launchpad.** Proprietary, desktop only, private repos need a paid plan.
