---
status: accepted
date: 2026-12-07
---

# Ship as a tray app: Tauri around a single-executable Node server

Until now redpaw was installed with `npm install`, `npm run build` and `npm start`, which needs Node
and a terminal. It now also ships as an installable app on macOS, Windows and Linux, for the public.
The app is a tray (menubar) icon that runs the server; the UI stays in the browser. This amends
ADR 0002, whose rejection of a desktop window still holds, and settles the compile step that
ADR 0003 left open.

## Decision

- **Tray only, no window.** "Open redpaw" opens `http://127.0.0.1:<port>` in the default browser,
  where an installed PWA may take it over. On macOS there is no dock icon (`LSUIElement`).
- **Tauri** for the tray, installers and updates.
- **The server is one Node 24 single executable (SEA)** per platform: esbuild bundles the server
  into one file, `dist/` is embedded as SEA assets, and the result is `redpaw-server`. Tauri starts
  it as a sidecar. The same binary is the standalone CLI for Linux and Homebrew.
- **npm stays a channel.** `npx redpaw` and `npm i -g redpaw` ship the same bundled server, which
  is the compile step ADR 0003 asked for (Node does not strip types inside `node_modules`).

## Considered Options

- **Electron.** Runs the server unchanged, but about 250 MB installed.
- **Tauri with a window on the system webview.** Rejected: the browser Notification API is missing
  in WKWebView and WebKitGTK, external links need routing to the system browser, and Linux renders
  with WebKitGTK. The browser already does all of this.
- **Bun or Deno `compile`.** Smaller (60-90 MB), but leaves Node (ADR 0003) and Bun has no
  `node:sqlite`.
- **A plain `node` binary plus loose JS files in the app.** Simpler to debug, but gives no
  standalone CLI.

## Behaviour

- The server lives as long as the tray app. Closing the browser tab keeps it running; tray >
  Quit stops it. "Launch at login" is offered, off by default.
- If something already answers `/api/health` as redpaw on the port (for example `npx redpaw`), the
  app uses it instead of starting a second server.
- The first launch opens onboarding in the browser. Later launches, including at login, start
  quietly. Launching the app again while it runs opens the browser.
- The port stays fixed at 4317, because an installed PWA, its localStorage and paired phones are
  bound to the exact origin. An app started from Finder or the Start menu does not see
  `REDPAW_PORT`, so `config.json` gains an optional `port`; the environment variable still wins.
  A port taken by something else is an error in the tray, never a silent move to another port.
- A server that exits unexpectedly is restarted, at most 3 times a minute; after that the tray
  shows the error with "Open logs". Server output goes to `~/.config/redpaw/logs/server.log`,
  rotated.
- Tray menu: Open redpaw, a status line (running, error, remote access on), Launch at login,
  Check for updates, Open config folder, Quit. Everything else stays in the web UI.
- Settings stay in `~/.config/redpaw` on every platform, Windows included, so the app and the CLI
  share them. `REDPAW_HOME` still overrides.

## External tools

`git` and `gh` stay required; `claude`, `codex`, Ollama and `tailscale` stay optional. None are
bundled. An app started outside a terminal does not get the shell's PATH, so at startup the server
reads it from the login shell (`$SHELL -ilc 'echo $PATH'` on macOS and Linux). Onboarding shows
which tools are missing.

## Distribution

- macOS (Apple Silicon; Intel only if the build costs nothing extra): signed and notarized `.dmg`.
- Windows (x64): NSIS installer, unsigned until there is a certificate, so SmartScreen warns.
- Linux (x64): `.AppImage`, `.deb` and the plain `redpaw-server` binary. Stock GNOME shows tray
  icons only with the AppIndicator extension; that is documented, and the CLI is the alternative.
- Later: Homebrew cask (the app) and formula (the CLI), and winget.
- Updates through the Tauri updater plugin, with a signed `latest.json` on GitHub Releases. The
  public key is in `tauri.conf.json`. Updater files stay off (`createUpdaterArtifacts`) until the
  release workflow holds the private key, so until then "Check for updates" finds no `latest.json`
  and says it could not check.
- A `v*` tag runs a GitHub Actions matrix (macOS arm64, Windows x64, Linux x64) that builds, signs
  and uploads to a draft GitHub Release. The version lives only in `package.json`, which
  `tauri.conf.json` points to; the version in `Cargo.toml` is a placeholder nothing reads. The first
  release is 0.1.0.
- The bundle identifier is `io.github.lukasz-migas.redpaw`. It names the app to macOS (launch at
  login, notarization), so it should not change after the first release.

## Sidecar

The tray starts the server with `std::process` rather than Tauri's shell plugin: it needs only to
start it with its output going to the log, see whether it has exited and kill it, and one fewer
plugin means one fewer permission. Tauri places the executable next to the app's own (`externalBin`);
`scripts/stage-sidecar.ts` names it by target triple as Tauri expects. A server left running
because the tray was killed by a signal, rather than quit, is reused on the next launch as one
"started outside the app", and Quit does not stop it.

## Consequences

- The server executable alone is 156 MB on macOS arm64 (44 MB gzipped): 144 MB of Node 26 and
  13 MB of web app. Smaller than Electron, far from a typical Tauri app.
- The executable must be built from an official Node binary (nodejs.org, or `actions/setup-node`
  in CI). Homebrew's Node is linked as a shared library and cannot become one; the build script
  takes `REDPAW_NODE` for that case. Building needs Node 25.5 or newer (`--build-sea`).
- The repo gains `src-tauri/` and needs a Rust toolchain locally and in CI.
- On macOS the sidecar must be signed with the hardened runtime and the entitlements V8 needs for
  its JIT, or notarization fails.
- CI holds the Apple signing and notarization credentials and the updater signing key.
- Server code must bundle cleanly with esbuild: no files read relative to the source tree at
  runtime. The web app comes from the executable's assets (`src/server/webApp.ts`), or from the
  `dist/` folder the bundler places next to the npm bundle.
