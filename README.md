# redpaw

A local-first dashboard for many git repos at once: local state of every clone and worktree, open
pull requests and issues, CI status and pinned GitHub Actions workflows, in one view.

It runs on your machine, reads your clones with your own `git`, and talks to GitHub with the token
from the `gh` CLI. Nothing is sent anywhere else, with two exceptions: pictures in pull request
text are loaded from the hosts they are on, and AI summaries, which are off until you choose a
provider, send a diff or a log to that provider when you ask for one.

## Status

All four planned steps are built. On top of the board it can:

- commit whole files, push, fetch and fast-forward pull in any worktree, and fetch or pull every
  repo at once
- open a worktree in your editor or terminal
- rerun or cancel the latest run of a pinned workflow
- create an issue in any repo (press `c`)
- show an issue on one page, with its timeline and linked pull requests, and comment on it, close or
  reopen it, set its labels and assignees, and edit its title and description
- list the open Renovate and Dependabot pull requests of every repo, grouped by update, and merge
  a group's green ones, or turn on auto-merge, in one confirmed batch that never bypasses branch
  protection
- show a pull request on one page, with its checks, conversation and a syntax-highlighted diff
  (unified or side by side), and comment on it, approve it, request changes, merge it or check it
  out locally
- show a workflow run on one page: jobs and steps, and for each finished job the failed tests
  read from its log (pytest, cargo test, cargo-nextest, vitest, jest), its annotations and the end
  of the log with error lines marked; results from JUnit XML artifacts when the run stored any
- write an AI summary of a pull request or of a failed run when you ask for one, with the `claude`
  CLI or a local Ollama model
- be used from your phone, over the local network or over Tailscale, after pairing the phone once
  with a QR code
- tell you when a pinned workflow starts or finishes and when a review is requested, with a count
  on the bell and, if you like, browser notifications

It never force-pushes, discards changes or deletes branches. The new screens and the GitHub writes
have automated tests but have not been tried by hand yet; see the open items in the plan.

See [docs/PLAN.md](docs/PLAN.md) for what comes next and [docs/adr](docs/adr) for why it is built
this way.

## Requirements

- Node 24 or newer
- `git`
- the GitHub CLI, logged in (`gh auth login`)

## Run

```sh
npm install
npm run build
npm start
```

Open http://127.0.0.1:4317. On first run the board lists the folders of clones it found in common
places (`~/Documents/GitHub`, `~/code`, `~/dev`, `~/src`, `~/projects`) and whether `git`, `gh`
and the AI CLIs are set up; add the ticked folders in one click, or pick folders under the settings
button.

For development, `npm run dev` starts the API with reload and the Vite dev server on
http://localhost:5173.

## Settings

| What | Where |
| --- | --- |
| Config and cache | `~/.config/redpaw/`, or the folder in `REDPAW_HOME` |
| Port | `REDPAW_PORT`, else `"port"` in `config.json`, default 4317 |
| Port for remote devices | `REDPAW_REMOTE_PORT`, default the port above plus one; closed until remote access is turned on |
| Remote access | the phone button in the header, on the computer that runs the server |
| Editor and terminal for "open in" | settings dialog; a fixed list of apps |
| AI summaries | settings dialog; off, Claude (needs the `claude` CLI, logged in) or Ollama (needs it running, with a model) |

The GitHub token is read from `gh auth token` when first needed and kept in memory only.

The server listens on 127.0.0.1 only and refuses requests with a non-local Host or Origin header.
Writes are accepted only for worktrees and GitHub repos that are already on the board.

## Remote access

Off by default. Under the phone button you can let other devices in, in two ways:

- **Tailscale**, for use from anywhere over HTTPS. Install Tailscale on the computer and on the
  phone and sign in on both; the button then sets up Tailscale Serve for you.
- **Local network**, for devices on the same network. This is plain HTTP, so use it on networks you
  trust.

Either way a device has to be paired once: press "Show pairing code" and scan the QR code with the
phone. The code works once and for ten minutes. A paired device can do everything the board offers;
you can revoke it in the same dialog, and remote access itself can only be changed on the computer.

Remote devices connect to a second port, and everything that arrives there needs the token of a
paired device. Tokens are stored hashed in `remote.json` in the config folder. The page a phone
loads comes from the build, so run `npm run build` before using remote access.

Pictures in pull request descriptions and comments are loaded from wherever they are hosted, so
that host sees a request from your browser. Everything else goes to GitHub only, unless you turn AI
summaries on.

An AI summary is written only when you press its button. With Claude, the title, description and
diff of the pull request (or the failed steps and the end of the logs of the run) go to Anthropic
through your own `claude` login; with Ollama they stay on your machine. The model gets no tools, and
pictures in its answer are shown as links, not loaded.

## Layout

- `src/server` - API, git inspection and writes, GitHub client, CI provider, polling, log parsers
  (`parsers/`), AI providers, remote access (`remote.ts`, `tailscale.ts`)
- `src/shared` - types and the pure logic that turns a snapshot into board rows and attention lists
- `src/web` - React app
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
| `just clean` | remove `dist/` |

Run `just check` before pushing.
