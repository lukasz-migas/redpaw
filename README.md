# redpaw

A local-first dashboard for many git repos at once: local state of every clone and worktree, open
pull requests and issues, CI status and pinned GitHub Actions workflows, in one view.

It runs on your machine, reads your clones with your own `git`, and talks to GitHub with the token
from the `gh` CLI. Nothing is sent anywhere else, with one exception: pictures in pull request
text are loaded from the hosts they are on.

## Status

Step 2 of 4. On top of the board it can:

- commit whole files, push, fetch and fast-forward pull in any worktree, and fetch or pull every
  repo at once
- open a worktree in your editor or terminal
- rerun or cancel the latest run of a pinned workflow
- create an issue in any repo (press `c`)
- show a pull request on one page, with its checks, conversation and a syntax-highlighted diff
  (unified or side by side), and comment on it, approve it, request changes, merge it or check it
  out locally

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

Open http://127.0.0.1:4317 and add a folder of clones under the settings button.

For development, `npm run dev` starts the API with reload and the Vite dev server on
http://localhost:5173.

## Settings

| What | Where |
| --- | --- |
| Config and cache | `~/.config/redpaw/`, or the folder in `REDPAW_HOME` |
| Port | `REDPAW_PORT`, default 4317 |
| Editor and terminal for "open in" | settings dialog; a fixed list of apps |

The GitHub token is read from `gh auth token` when first needed and kept in memory only.

The server listens on 127.0.0.1 only and refuses requests with a non-local Host or Origin header.
Writes are accepted only for worktrees and GitHub repos that are already on the board.

Pictures in pull request descriptions and comments are loaded from wherever they are hosted, so
that host sees a request from your browser. Everything else goes to GitHub only.

## Layout

- `src/server` - API, git inspection and writes, GitHub client, CI provider, polling
- `src/shared` - types and the pure logic that turns a snapshot into board rows and attention lists
- `src/web` - React app
- `tests` - Vitest unit tests, including git tests that build temporary repos

```sh
npm test
npm run typecheck
```
