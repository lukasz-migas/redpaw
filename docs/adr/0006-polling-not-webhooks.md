---
status: accepted
date: 2026-12-05
---

# Keep data fresh by polling, and only while someone is watching

A server on a laptop cannot receive GitHub webhooks without a public tunnel, so redpaw polls: local
git state every 30 seconds, the GitHub overview every 3 minutes, pinned workflows every 20 seconds.
Polling runs only while at least one browser tab holds the event stream open, and changes are pushed
to tabs as patches. While every open tab is hidden, GitHub is polled less often: the overview every
10 minutes and no pinned workflow more often than once a minute.

## Consequences

- REST calls revalidate with ETags, because a "not modified" answer does not count against the
  GitHub rate limit. Answers not worth keeping in `cache.db` (jobs of a run in flight, a pull
  request's files) keep their ETag in memory instead. GraphQL calls cannot do this, so the overview
  interval stays long, and each poll first asks a cheap fingerprint of every repo (10 repos per
  query for one point, no nested lists: counts, newest `updatedAt`, default branch and the checks
  of the listed pull requests' heads; 50 repos per query came close to GitHub's 10 second timeout).
  Only repos whose fingerprint changed since their last full read are read in full, 8 per query
  (about 7 points); so is a repo with a pull request whose head branch cannot be read, and every
  repo every 30 minutes, for what the fingerprint misses (such as a label's new color).
  Fingerprints live in memory, so a restart reads all in full. A release run waiting for CI reads
  its repos in full without a fingerprint, since it expects a change.
- A tab says when it is hidden or shown again (the Page Visibility API), by the id its event stream
  got with the snapshot, so a forgotten background tab or a phone left on the page does not use up
  the rate limit. Alerts still reach a hidden tab, only later. Saying so is allowed on a plain
  remote connection too, as it changes nothing but the polling rate.
- The rate limit is shared by everything signed in to the account (the gh CLI, agents, editors).
  So the settings show each limit as GitHub last reported it, next to what this server sent in the
  last hour by kind of request (GraphQL queries by their cost, which each query asks for), and the
  latest refusals with the limit that refused and GitHub's message. A refusal is also logged.
- With no tab open nothing is refreshed, so there can be no background alerts. Browser
  notifications work only while a tab is open; push to a closed phone is parked (see the plan).
- A patch carries only the parts that changed, and the clones and GitHub repos go per repo, so one
  pull request changing sends that repo, not the whole overview (about 180 KB at 100 repos). Each
  event stream writes one event at a time: what comes while a write still waits for the browser is
  held (patches merged into one) and sent after it, so a slow or stalled connection never builds a
  queue.
- The last GitHub snapshot is persisted so the board is populated immediately on start. It is
  written again only after a refresh that read GitHub or changed something, not after a pins check
  that read no pin.
- Pinned workflows back off while idle: every 20 seconds while a run is queued or in progress or
  the last change was under 10 minutes ago, every minute up to an hour, then every 3 minutes. A
  pins refresh someone asks for (after a rerun or a settings change) reads every pin at once.
- At most 6 GitHub requests run at once, and identical reads in flight (a REST GET of one path, one
  GraphQL query) are shared between callers. Writes are never shared. Searches go one at a time,
  as GitHub asks: four inbox searches sent at once met a secondary limit with 4 of 30 used.
- When GitHub reports a used-up rate limit, requests that count against it fail at once with a
  message until the reset, so polling stops reaching GitHub; the board shows why it is not updating.
  A secondary limit that names no time pauses every request for a minute, twice as long for each
  one that comes back within an hour of the last pause ending, up to 16 minutes.
- When one query of the overview fails, only its repos keep their last data, marked out of date.
- The inbox on the attention tab (assigned issues, review requests and mentions of the viewer) is
  read with the overview: four GitHub searches with `@me` (mentions take one for issues and one for
  pull requests, since search wants `is:issue` or `is:pr`), revalidated by ETag. The searches do not
  name the board's repos: a `repo:` term per repo made long, heavy searches that met GitHub's
  secondary limits, so they search all of GitHub and items of other repos are dropped after
  reading. Each reads the newest 100 matches, in any repo, so a busy account can push board items
  past the page; the tab says how many more GitHub found. Search has its own rate limit (30 a
  minute), which one poll every 3 minutes stays far below. When a search fails or GitHub did not
  finish it, the last inbox stays with the reason.
- Which inbox items the viewer has seen is kept by the server in `cache.db`, not in the browser, so
  a phone and a laptop agree. It is not a setting: marking an item seen must not save
  `config.json` and refresh the board. A mark of an item that left the inbox is dropped once the
  change it marks is 90 days old, so an item missing from one read does not come back unseen.
  Saved filters of the tab are settings and live in `config.json`; saving only them does not
  refresh the board.
