---
status: accepted
date: 2026-12-05
---

# Local-first: a backend on the user's machine, no hosted service

redpaw runs as a server on the user's own machine, because showing uncommitted and unpushed work and
committing from the dashboard need filesystem access that a hosted service can never have. It is
free and open source (MIT) with no accounts, tiers or hosted deployment; the original idea of a paid
web service was dropped during design.

## Considered Options

- **Hosted web service using only the forge API.** Easier to share and to reach from a phone, but it
  loses local state, which is the gap no other tool fills, and it means holding other people's
  GitHub tokens.
- **Desktop app (Electron or Tauri).** Rejected because the same server must also serve a phone
  (see ADR 0012), which a browser client does for free. Amended by ADR 0015: the app now ships as
  a tray app that runs the server, with the browser still the client.

## Consequences

- Single user by design. There is no user table and no auth for local use; device tokens arrive only
  with remote access (ADR 0012).
- Anything that would need an always-on public endpoint (webhooks, push notifications, a relay) is
  out of scope unless this decision is revisited.
