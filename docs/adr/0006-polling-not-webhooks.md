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
- Pinned workflows back off while idle: every 20 seconds while a run is queued or in progress or
  the last change was under 10 minutes ago, every minute up to an hour, then every 3 minutes. A
  pins refresh someone asks for (after a rerun or a settings change) reads every pin at once.
- At most 6 GitHub requests run at once, and identical reads in flight (a REST GET of one path, one
  GraphQL query) are shared between callers. Writes are never shared.
- When GitHub reports a used-up rate limit, requests that count against it fail at once with a
  message until the reset, so polling stops reaching GitHub; the board shows why it is not updating.
- When one query of the overview fails, only its repos keep their last data, marked out of date.
