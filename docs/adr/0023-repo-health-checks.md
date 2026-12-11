---
status: accepted
date: 2026-12-08
---

# Repo health checks

The board holds an ecosystem of libraries that should look alike: each with a license, a README,
CI, a dependency bot, the same Python or Node floor, a release workflow, recent releases, and
actions on current majors. Nothing showed where one had drifted. Issue 108.

## What is checked

Read with git from each clone's `origin/<default>` as last fetched, the same way the release train
reads its manifests (ADR 0020): `git ls-tree` for the root and `.github`, `git cat-file` for
`pyproject.toml`, `package.json` and the workflow files. When the clone has no copy of origin's
default branch, HEAD is read and the repo page says so. No GitHub API call is made. A git read
that fails shows as an error on the repo and is tried again on the next request; only a path the
commit does not have counts as missing.

| Check | Fails or warns when | Outcome |
| --- | --- | --- |
| license | no `LICENSE*`, `LICENCE*` or `COPYING*` at the root, any case | fail |
| readme | no `README*` at the root, any case | fail |
| ci | no `*.yml` or `*.yaml` in `.github/workflows` | fail |
| deps-bot | no `.github/dependabot.yml`, Renovate file (`renovate.json(5)`, `.renovaterc(.json(5))`, `.github/renovate.json(5)`) or `renovate` key in `package.json` | warn |
| python | `[project].requires-python` missing, without a lower bound, or with a different floor than the baseline | warn |
| node | `engines.node` of the root `package.json`, the same way | warn |
| release-workflow | the repo publishes a package and no workflow releases or publishes on a pushed tag (the release mode of ADR 0020) | warn |
| release-age | the repo publishes a package and its newest tag is missing or older than N months (default 6) | warn |
| actions | a workflow uses `owner/repo@vN` with N below the highest major of that action anywhere on the board | warn |
| branch-cleanup | GitHub keeps a pull request's branch after it is merged (ADR 0026); read from the board's GitHub data | warn |

Each repo is recognised as one or more kinds of project (ecosystems) from its manifests: Python
(a `pyproject.toml` that names a project or sets `requires-python`) and Node (a `package.json`).
A check that names an ecosystem (`python`, `node`) is left out of the results of repos of another
kind, so a Node repo is never held to a Python floor. The health tab says which kinds it found, or
that it found none and so skipped the language checks.
Languages are declared in `ECOSYSTEMS` (`src/shared/health.ts`) with a detector in
`src/server/health.ts`; checks are declared in `HEALTH_INFO` with the ecosystem they need, and the
settings page is built from those declarations.

A check that does apply but has nothing to compare is `n/a`: no package published, no action at a
version tag, or no baseline to compare with. A repo publishes a package when its
pyproject.toml names a project or its `package.json` has a name and is not private.

Floors are compared by their lower bound only (`>=3.9,<4` is 3.9; `^18.17 || >=20` is 18.17),
with trailing zeros ignored. The baseline is the floor pinned in settings, else the most common
floor on the board, provided at least three repos declare one and no other floor is as common.
Action majors are compared with the board rather than with each action's latest release, which
would cost an API call per action and is not what "consistent" means here; SHA, branch, local
and Docker pins are left out.

## Which repos

Visible clones only. GitHub-only repos have no files to read without the contents API, so they
show a dash; that can come later. Hidden repos are neither checked nor counted in a baseline.
Local-only clones are checked, without links.

## Where it shows

A Health column on the Repositories tab: the worst outcome and how many checks warn or fail, a
tooltip listing them, sortable (fail, then warn, then pass, then none, more issues first). A
Health tab on the repo page (shortcut `h`) lists every check with its message and a link to the
file or page on GitHub. Report only: nothing is fixed from redpaw, apart from the
`branch-cleanup` setting (ADR 0026).

Settings, Health: a checkbox per check, grouped by the kind of repo it runs on, with the months
after which a release is stale and the pinned Python and Node floors next to their checks. A floor
can be written as a specifier (`>=3.10`, `^20`) or a bare version (`3.10`); one that sets no lower
bound is flagged in settings and the board's is used.

## Consequences

- `GET /api/repo-health` computes everything on each request (`/api/health` is the tray app's
  probe, ADR 0015); the page asks again when the board's local or GitHub state changes, and once
  saved health settings reach the server. What a commit holds is read once per sha and kept in
  memory; the newest tag is read each time, since a fetch can tag a commit.
- Each check is a pure function of what was read, the board and the settings, so it is tested on
  fixtures without git.
- Results follow the last fetch, as on the release train.
- Branch protection is left out for now: reading it needs admin rights on most repos and one API
  call per repo.
