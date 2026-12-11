# Security policy

## Supported versions

redpaw is before 1.0. Only the latest release and the `main` branch get security fixes. Please
check that a problem still happens on `main` before you report it.

## Reporting a vulnerability

Report security problems privately through GitHub: open the repository's **Security** tab and
choose **Report a vulnerability**, or go straight to
https://github.com/lukasz-migas/redpaw/security/advisories/new.

Please do not open a public issue, pull request or discussion for a security problem.

A useful report includes:

- what an attacker can do, and from where (a web page, another device on the network, a paired
  device, a local program)
- the steps to reproduce it, or a proof of concept
- the redpaw version or commit, the operating system, the Node version, and whether you run it
  from source, the npm bundle, the standalone server or the tray app
- whether remote access was on, and through Tailscale or the local network
- any logs or requests that show the problem, with tokens and private repo data removed

## Security model

This is what redpaw is meant to guarantee. A way around any of it is in scope. The reasons are in
[docs/adr](docs/adr), mainly ADR 0005, 0007, 0011 and 0012.

- **Loopback only.** The main server listens on `127.0.0.1`. Requests on it must carry a local
  Host header (`localhost`, `127.0.0.1` or `[::1]`), which blocks DNS rebinding.
- **No calls from other web pages.** On every API request an Origin header must name the same host
  and port as the Host header, and when the browser sends Sec-Fetch-Site it must be `same-origin`
  or `none`. Every request that changes something must be sent as `application/json`.
- **Remote access is off by default.** When it is turned on, remote devices use a second port.
  Every request there needs a device token, whatever its headers say. A device gets its token by
  pairing: a random one-time code that expires after ten minutes and is kept in memory only. The
  token goes in an HttpOnly, SameSite=Strict cookie, and only its SHA-256 hash is stored, in
  `remote.json`. Revoking a device takes effect at once.
- **Plain HTTP is read-only.** A device on the local network connects over plain HTTP, so changes
  from it are refused. Changes from a phone need Tailscale Serve, which provides HTTPS.
  Remote access settings, pairing and revoking can only be changed on the machine that runs the
  server.
- **GitHub token.** The token comes from `gh auth token` and is kept in memory only. redpaw does
  not write it to its config or cache.
- **git.** The API offers a fixed set of git operations (ADR 0007), never an arbitrary command.
  Repository writes are limited to worktrees and GitHub repos on the board.
- **AI.** AI is off by default. Summaries and other AI help go through the user's own `claude`,
  `codex` or `copilot` CLI, or an Ollama instance on `127.0.0.1`. The CLIs run outside any project
  folder with tools turned off, and the material goes in on stdin, never on the command line. Diffs
  and logs are treated as untrusted data.
- **Local files.** Settings, the cache, action history and paired devices are kept in
  `~/.config/redpaw` (or `REDPAW_HOME`). redpaw creates that folder for the current user only and
  writes its files with user-only permissions.

## Out of scope

- Attacks that need an already compromised local account. Other programs running as the same user
  are trusted; there is no local secret between them and the server.
- Reading traffic on a local network when the local network switch is on. That connection is plain
  HTTP by design, which is why it is read-only.
- Problems in `git`, `gh`, Tailscale, the AI CLIs or Ollama themselves. Report those to their
  projects.
- Pictures on GitHub's own image hosts in pull request descriptions and comments, which the browser
  loads from GitHub. Pictures on any other host are shown as links and load nothing until opened.
