# Contributing to redpaw

Thanks for your interest. This file covers how to set up the repo, what the checks are and how a
change gets in.

## Before you start

redpaw is not a replacement for a desktop git client. Local commit handling (branches, discard,
undo, amend, tags, partial staging, clone) stays in GitHub Desktop or the terminal; redpaw is for
seeing and acting across many repos at once, and for the GitHub side of the work. See
[docs/PLAN.md](docs/PLAN.md) for the build order and what is left out on purpose.

For a large feature, open an issue first so we can check it fits before you build it.

## Prerequisites

- Node 24 or newer, with npm
- `git`
- the GitHub CLI, logged in (`gh auth login`)
- [just](https://github.com/casey/just), optional; every recipe has an npm equivalent
- a Rust toolchain and Tauri's platform prerequisites, only to build the tray app

## Setup

```sh
npm ci
```

## Development loop

```sh
npm run dev
```

This starts the API with reload and the Vite dev server on http://localhost:5173. `just dev` does
the same. The other recipes are listed in the README and in the [justfile](justfile).

## Checks

CI runs four checks on every pull request and on `main`:

| Check | just | npm |
| --- | --- | --- |
| Lint and formatting with Biome | `just lint` | `npm run lint` |
| Type-check | `just typecheck` | `npm run typecheck` |
| Tests | `just test` | `npm test` |
| Build the web app | `just build` | `npm run build` |

Run them all with `just check` before you push. Without just, run the four npm commands above.
`just fmt` (or `npm run format`) formats the code and applies safe lint fixes.

## Git hooks

The repo ships hooks in `.githooks/`. Install `prek` on your machine, enable the hooks once per
clone, and install the Node dependencies in each worktree:

```sh
uv tool install prek
git config core.hooksPath .githooks
npm ci
```

They block commits made directly on `main` and pushes to `main`. They also run your global hooks
from `core.hooksPath`, if you have any.

Before each commit, the pre-commit hook:

- runs `biome check --write` on the staged files and stages the fixes again. Files that also have
  unstaged changes are left for you to review.
- runs the `prek` checks against the staged changes. Biome checks the staged files, and TypeScript
  checks the project when TypeScript or `tsconfig`/`package` JSON files are staged. Fix and stage
  any reported problems before retrying.

Run `prek run` to check staged changes without committing, or `prek run --all-files` to check the
whole worktree. To check the files selected in Redpaw's commit form, use **Run pre-commit hooks**.
The run uses a temporary index, so your staging is preserved. Hooks can apply fixes in the worktree.
The form shows the output and offers **Copy AI prompt** on failure. You can also find the output
for hook runs, commits, and pushes in **Action History**.

## Branches and pull requests

1. Create a branch: `git switch -c <branch-name>`.
2. Make the change, with tests, and run `just check`.
3. Push the branch and open a pull request against `main`.

Changes land on `main` through pull requests only.

## Design decisions

The reasons behind the design are in [docs/adr](docs/adr), one file per decision. If your change
alters behaviour that an ADR describes, update that ADR in the same pull request. New work and
open items are tracked in [docs/PLAN.md](docs/PLAN.md).

## Code conventions

- TypeScript throughout: the server in `src/server`, shared logic in `src/shared`, the React app
  in `src/web`.
- Biome does formatting and linting (`biome.json`): 2 spaces, double quotes, semicolons, trailing
  commas, 120 columns. Let `just fmt` do it.
- Exported functions and components get a doc comment (`/** ... */`) that says what they do.
- Tests live in `tests/` and use Vitest. Git tests build temporary repos; GitHub calls are tested
  against stubbed responses.
