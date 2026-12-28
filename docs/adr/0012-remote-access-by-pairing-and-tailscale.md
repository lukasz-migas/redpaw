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

## As built (step 4)

- **Two ports.** The app still listens on 127.0.0.1:4317 for the machine itself. Remote devices
  come in on a second port (4318, or `REDPAW_REMOTE_PORT`), which is closed until a way in is
  switched on. A request is trusted because of the port it arrived on, never because of a header:
  Tailscale Serve forwards from loopback, so a request from the tailnet looks local to the socket,
  and headers can be forged. Everything on the second port needs a device token.
- **Ways in.** The local network switch opens the second port on every interface, as plain HTTP.
  The Tailscale button opens it on loopback only and runs
  `tailscale serve --bg --https=443 http://127.0.0.1:4318`; turning it off runs
  `tailscale serve --https=443 off`, and only when Serve on port 443 points at redpaw. If Serve
  already uses port 443 for something else, redpaw leaves it alone and says so. Whatever the CLI
  prints when Serve or HTTPS is not enabled for the tailnet is shown as it is, link included.
- **Pairing.** The computer shows a QR code of `<address>/#/pair/<code>`. The code is random
  (128 bits), works once and for ten minutes, and is kept in memory only. The phone trades it for a
  random token (256 bits) in a cookie that scripts cannot read (HttpOnly, SameSite=Strict, Secure
  behind Tailscale). Only the SHA-256 of a token is stored, in `remote.json` in the config folder.
- **Revoking** a device takes effect at once, an open event stream included.
- **What a paired device may do.** Through Tailscale, everything the board offers, writes
  included. Over the local network the connection is plain HTTP, where anyone on the network can
  read the device token, so such a device can only read: every change is refused, and the page
  says so in a banner. Which of the two a request is comes from the socket, as with the ports:
  Tailscale Serve connects from loopback, a device on the local network does not. Remote access
  itself (the switches, pairing, revoking) can only be changed from the machine that runs the
  server.
- **Requests from other pages** are refused on both ports. An Origin header must name the same
  host and port as the Host header, so a page served from another port of the same machine does
  not count as the app. When the browser says where a request comes from (Sec-Fetch-Site), only
  the app's own page and an address the user typed are let in. A change must be sent as
  `application/json`, which a browser lets another site send only after asking the server, and
  the server never says yes. This stops web pages; it does not stop another program running as
  the same user, which is trusted (there is no local secret).
- **Alerts** are worked out in the browser by comparing two looks at the board: the latest run of
  a pinned workflow started or finished, or a review was newly requested. They show as a count on
  the bell and in the page title, and as browser notifications when the user turns those on.
  Nothing is sent while the page is closed. Phone browsers mostly cannot show notifications from a
  page without a service worker, so on a phone the count is what there is.
- **The tab is marked** (2026-12-28) with a dot on its icon and in its title when an alert comes in or
  the board changes while the user is in another tab or window, until they are back. A change is an
  issue or pull request that opened, closed or was updated, or checks that ended. Local edits do not
  count: they are mostly the user's own and would keep the dot on. Both the icon and the title are
  set, as a pinned tab shows only the icon and Safari may not follow a changed icon.
- The simple account was discussed on 2026-12-05 and is not needed for now.
