---
status: accepted
date: 2026-12-05
---

# Keep data fresh by polling, and only while someone is watching

A server on a laptop cannot receive GitHub webhooks without a public tunnel, so redpaw polls: local
git state every 30 seconds, the GitHub overview every 3 minutes, pinned workflows every 20 seconds.
Polling runs only while at least one browser tab holds the event stream open, and changes are pushed
to tabs as patches.

## Consequences

- REST calls revalidate with ETags, because a "not modified" answer does not count against the
  GitHub rate limit. GraphQL calls cannot do this, so the overview interval stays long.
- With no tab open nothing is refreshed, so there can be no background alerts. Browser
  notifications work only while a tab is open; push to a closed phone is parked (see the plan).
- The last GitHub snapshot is persisted so the board is populated immediately on start.
