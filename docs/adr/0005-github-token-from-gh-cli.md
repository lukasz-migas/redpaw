---
status: accepted
date: 2026-12-05
---

# Take the GitHub token from the gh CLI and never store it

redpaw has no sign-in of its own. It runs `gh auth token` and keeps the result in memory only, then
calls the GitHub GraphQL and REST APIs directly. This gives access to every private repo the user
can already reach with no setup, and leaves no credential in redpaw's config or cache.

## Considered Options

- **Own OAuth app or GitHub App.** Needs a registered app and a callback, which only makes sense for
  a hosted service (rejected in ADR 0002).
- **Personal access token pasted into settings.** Works, but puts a long-lived secret on disk.
- **Shelling out to `gh` for every request.** Simple, but one process per repo per refresh is too
  slow for dozens of repos. A single GraphQL query fetches PRs, issues and check status for several
  repos at once.

## Consequences

- The gh CLI is a hard requirement, and it must be logged in.
- On a 401 the cached token is dropped and gh is asked again.
