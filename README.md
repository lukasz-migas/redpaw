# redpaw

<img src="assets/icon/generated/png/redpaw-128.png" alt="redpaw icon" width="96" align="right">

A local-first dashboard for many git repos at once: local state of every clone and worktree, open
pull requests and issues, CI status and pinned GitHub Actions workflows, in one view.

![redpaw board showing the Needs attention inbox with sample repositories](site/media/board-light.webp)

It runs on your machine, reads your clones with your own `git`, and talks to GitHub with the token
from the `gh` CLI. Your browser loads pictures in pull request descriptions and comments only
from GitHub; a picture on any other host is shown as a link.
Optional AI features send the relevant diffs, logs or other material to your chosen provider when
you ask for help.

## What you can do

- Commit whole files, push, fetch and fast-forward pull in any worktree. Fetch or pull every repo
  at once, or commit across several repos with optional pushes and pull requests. Retry a failed
  repo from the step that failed.
- Open worktrees in your editor or terminal, switch or create branches, and use **Start work** on an
  open issue to create a branch in a new or existing worktree. Open **Prune** in a repository's
  header. **Prune worktrees and branches** removes selected finished local branches and their clean
  linked worktrees, including branches merged by squash. **Prune GitHub branches** lets you review
  and delete branches whose current tip was merged into the default branch through a pull request.
- Search issues and pull requests across the board. Create an issue with `c`, then manage its
  description, comments, labels, assignees and state from its page, alongside its timeline and
  linked pull requests. Open pull requests from worktrees, inspect checks and unified or
  side-by-side diffs, review and merge, or check them out locally. A merge can delete the merged
  branch on GitHub; a setting chooses whether the merge dialog starts with that checked.
- Group open Renovate and Dependabot pull requests by dependency update. Merge the green ones
  in a confirmed batch or enable auto-merge for the ones still running checks.
- Use the **Health** column or a repo's **Health** tab to check for a license, README, CI, and
  dependency update tooling. Review version floors, release workflows, and stale releases.
- Work through **Needs attention** from the top: one ranked list of failing CI, reviews, pull
  requests to fix or merge, mentions and assigned issues, each with its next action. Move with `j`
  and `k`, mark an item done with `d` until it changes, or snooze it with `z`. Marks are shared
  across paired devices. Filter by repo, reason or unseen status and save filters for later.
- See which open pull requests and worktree branches would conflict with each other, and in which
  files, before either is merged. This covers committed work and needs git 2.38 or newer.
- **My activity** shows commits, pull requests and issues over a date range, with a timeline
  and charts by time and repo.
- Open a repo's **Insights** tab to see its commits, changed lines, pull requests, issues and
  comments over time, compared with the period before, with releases marked. It also shows how
  fast pull requests merge, the files that change most, who did what, and when work happens.
  Lines in lock files and bots are left out unless you ask for them, and every count opens the
  list behind it.
- Rerun or cancel the latest run of a pinned workflow. Open a run to see jobs, steps, annotations,
  failed tests and log excerpts with errors marked. The test view reads logs from pytest,
  `cargo test`, cargo-nextest, Vitest and Jest, plus JUnit XML artifacts when available. On a
  rerun, compare failed tests with the previous attempt.
- Use **Release train** to check release readiness in dependency order. For repos with a recognized
  tag-triggered publishing workflow, **Push tag** sends a lightweight tag at the assessed
  default-branch commit after confirmation. Follow a guided run when releases depend on one
  another, or choose **Draft release on GitHub** for manual releases.
- Follow actions in progress toasts. Run longer batches in the background and use **View in history**
  on a failed action to see what ran and why it failed. Open **Action history** from the clock in
  the header to search or filter local and paired-device actions, with up to 5,000 entries kept for
  180 days.
- Ask AI to summarize a pull request or CI failure, explain a commit, draft a commit message or pull
  request description, or write a standup from **My activity**.
- Get alerts when a pinned workflow starts or finishes, a review is requested, an issue is assigned
  to you, or you're mentioned in an issue or comment. Open the bell to turn issue assignments and
  mentions on or off separately or enable browser notifications.
- See a dot on the browser tab when something changed on the board while you were in another tab or
  window. It goes away when you come back.

See [docs/PLAN.md](docs/PLAN.md) for what comes next and [docs/adr](docs/adr) for why it is built
this way.

## Requirements

- Node 24 or newer
- `git`
- the GitHub CLI, logged in (`gh auth login`)

## Run

```sh
npm ci
npm run build
npm start
```

Open http://127.0.0.1:4317. On first run the board lists the folders of clones it found in common
places (`~/Documents/GitHub`, `~/code`, `~/dev`, `~/src`, `~/projects`) and whether `git`, `gh`
and the AI CLIs are set up. Add the suggested folders, or use **Settings > Repositories** to add
a folder of clones, individual clones or GitHub-only repos. Press `/` to search the board or run
commands.

For development, `npm run dev` starts the API with reload and the Vite dev server on
http://localhost:5173.

### Build a standalone server or tray app

- `just build-server` bundles the server and web app into `build/npm/`. Run the bundle with
  `node build/npm/redpaw.mjs`.
- `just build-sea` builds `build/sea/redpaw-server` (`redpaw-server.exe` on Windows), with the web
  app embedded. Building it requires Node 25.5 or newer. If you use Homebrew's Node, set
  `REDPAW_NODE` to an official Node binary. The resulting server needs `git` and `gh` on the machine
  that runs it.
- `just build-app` packages the standalone server with a Tauri tray icon. It also needs a Rust
  toolchain and Tauri's platform build prerequisites. Look for the output in
  `src-tauri/target/release/bundle/`. Use **Open redpaw** from the tray to open the board in your
  browser. The tray also offers **Launch at login**.

## Settings

| What | Where |
| --- | --- |
| Config and cache | `~/.config/redpaw/`, or the folder in `REDPAW_HOME` |
| Port | `REDPAW_PORT`, else `"port"` in `config.json`, default 4317 |
| Port for remote devices | `REDPAW_REMOTE_PORT`, default the port above plus one; closed until remote access is turned on |
| Remote access | the phone button in the header, on the computer that runs the server |
| Editor and terminal for "open in" | settings dialog; a fixed list of apps |
| AI | **Settings > AI**. Off by default. Choose a signed-in Claude, Codex or GitHub Copilot CLI, or a running Ollama instance with a local model. |
| Appearance | **Settings > Appearance**. The default Redpaw palette uses cream, pine and rust. Themes, text size, page widths and diff colours are saved per browser. |
| GitHub rate limits and cache | **Settings > Maintenance**. See limits, reset times, redpaw's requests in the last hour and recent refusals. Check cache size or clear cached responses, CI reports and AI summaries. |

On Windows, **Terminal** opens in Windows Terminal, with Windows PowerShell as a fallback.
You can also select Warp. VS Code, Cursor, Zed and PyCharm open from their usual install locations
or from `PATH`. For a custom install, add the folder containing the editor's `.exe` to `PATH` and
restart redpaw.

On Linux, **Terminal** uses the desktop's `xdg-terminal-exec` or `x-terminal-emulator` launcher
when available, then looks for installed terminals such as Ptyxis, GNOME Terminal, Konsole and
Xfce Terminal. You can also select Ghostty or Warp directly. Editor launchers are found on `PATH`,
in `~/.local/bin`, or in `/snap/bin`. For a standalone PyCharm install, add its `bin` folder to
`PATH` so redpaw can find `pycharm.sh`.

The GitHub token is read from `gh auth token` when first needed and kept in memory only. Polling
runs while a board tab is open, and GitHub polling slows down when all open tabs are hidden.

The main listener binds to `127.0.0.1`. The API checks that requests come from the app's origin
and limits repository writes to worktrees and GitHub repos on the board.

## Remote access

Remote access is off by default. Open the phone button in the header to choose how devices connect.

- **Tailscale**, for use from anywhere over HTTPS. Install Tailscale on the computer and on the
  phone and sign in on both; the button then sets up Tailscale Serve for you.
- **Local network**, for read-only access over plain HTTP on a network you trust.

For either option, press **Show pairing code** and scan the QR code with the phone. The code works
once and expires after ten minutes. Paired devices connected through Tailscale can also make
changes. Use the same dialog on the computer running redpaw to revoke a device or change remote
access settings.

Remote devices connect to a second port and use a token issued during pairing. redpaw stores hashes
of these tokens in `remote.json` in the config folder. When running from source, run `npm run build`
before using remote access so the server can serve the web app to the phone.

## AI data

When you ask for AI help, redpaw passes the relevant material through your CLI login or to your
local Ollama model. For example, a pull request summary uses the title, description and diff, and
a CI summary uses failed steps, test results and log excerpts. Ollama processes that material on
the machine running redpaw. Pictures in AI replies appear as links.

## Layout

- `src/server` - API, git inspection and writes, GitHub client, CI provider, polling, log parsers
  (`parsers/`), AI providers, remote access (`remote.ts`, `tailscale.ts`)
- `src/shared` - types and the pure logic that turns a snapshot into board rows and attention lists
- `src/web` - React app
- `src-tauri` - desktop tray and standalone server lifecycle
- `tests` - Vitest unit tests, including git tests that build temporary repos

## Development

Common tasks are in the [justfile](justfile) (needs [just](https://github.com/casey/just)). The npm
scripts still work without it.

| Command | What it does |
|---|---|
| `just install` | install dependencies from the lockfile |
| `just dev` | API with reload plus the Vite dev server on http://localhost:5173 |
| `just build` | build the web app into `dist/` |
| `just start` | build, then serve on http://127.0.0.1:4317 |
| `just test [args]` | run the tests; extra args go to Vitest, e.g. `just test git` |
| `just test-watch` | run the tests in watch mode |
| `just typecheck` | type-check with `tsc` |
| `just lint` | lint and check formatting with Biome, without changing files |
| `just fmt` | format, sort imports and apply safe lint fixes |
| `just fix` | also apply Biome's unsafe fixes; review the diff afterwards |
| `just check` | lint, type-check, test and build, as CI would |
| `just clean` | remove `dist/` and `build/` |

Run `just check` before pushing. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full workflow, and
[SECURITY.md](SECURITY.md) to report a security problem.

## Project website

Run `just build-docs` to generate the site in `build/site/`. With Python 3 installed, run
`just serve-docs` to build and serve it on the first available port starting at 8000. The command
prints the local URL. Start at a different port with `just serve-docs 8080`.
Run `just check-docs` to build the site and check internal links, section anchors, and screenshot
theme pairs.
The build reuses the app's **What's new** notes from
[src/web/whatsNew.ts](src/web/whatsNew.ts).

The `{{media:...}}` markers on each page name the screenshot slots. Use `-light` and `-dark`
suffixes for theme variants in `site/media/`. For example, `board-light.webp` and
`board-dark.webp` supply the board screenshot on Home and Features. A single WebP, PNG, or
JPEG, such as `board.webp`, works in both themes.

Run `just docs-screenshots` to rebuild the app, capture each screen in light and dark with
fictional data, and rebuild the site. The command needs Chrome or Chromium and `cwebp`.
Set `REDPAW_CHROME` to the browser executable if Chrome is outside its standard macOS location
or unavailable as `google-chrome` on your PATH. Add new captures in
[scripts/docs-screenshots.ts](scripts/docs-screenshots.ts) and use the same name in the page's
media marker. Update the sample responses in
[scripts/docs-screenshot-fixture.ts](scripts/docs-screenshot-fixture.ts) when a screen needs new data.

Set **Settings > Pages > Source** to **GitHub Actions** in the GitHub repository. The
[Project website workflow](.github/workflows/pages.yml) builds changes on pull requests and
publishes from `main` when the site or its source assets change. You can also run it manually from
the Actions tab.

Publishing from a private repository requires an eligible GitHub plan. The Pages site can be public
even while source and issue links still require repository access.
[GitHub Pages availability and visibility](https://docs.github.com/en/pages/getting-started-with-github-pages/creating-a-github-pages-site).
