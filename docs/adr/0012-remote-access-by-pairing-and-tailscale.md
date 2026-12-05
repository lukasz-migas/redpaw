---
status: accepted
date: 2026-12-05
---

# Phone access by QR pairing over LAN or Tailscale, with no relay

The phone uses the same responsive web app, served by the server on the user's machine. The server
listens on localhost only by default. Remote access is opt-in: a switch for the local network, a
one-button Tailscale Serve setup for HTTPS from anywhere, and a one-time QR pairing code that the
phone trades for a revocable device token. This copies the direct routes T3 Code offers and leaves
out its account-based relay, which is the one part that cannot be free to run.

## Considered Options

- **Vendor relay with accounts (the T3 Connect model).** Works away from home with nothing
  installed on the phone, but needs a hosted service (rejected in ADR 0002). Parked, not rejected:
  the user wants to revisit a simple account later.
- **Native iOS and Android apps.** A second codebase and two app stores for no extra capability.
  Deferred indefinitely.

## Consequences

- Away from home the phone needs Tailscale installed and signed in. redpaw detects Tailscale and
  configures Serve, but does not bundle it and cannot do the two installs.
- Every screen must work at phone width from the start.
- Requests with a non-local Host or Origin header are refused even on localhost, which blocks DNS
  rebinding and cross-site requests. Any non-local client must present a device token; device
  tokens are stored hashed.
- No push notifications to a closed phone app, since that needs a push service.
