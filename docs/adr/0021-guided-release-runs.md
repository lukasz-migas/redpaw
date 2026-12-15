---
status: accepted
date: 2026-12-08
---

# Guided release runs

The release train shows which repos need which (`repo2` needs `repo1>=0.3`) and can push one tag
at a time (ADR 0020). Releasing a chain of libraries is still done by hand, one repo after another:
tag `repo1`, wait for its workflow, wait for PyPI, raise the requirement in `repo2`, commit, wait
for CI, tag `repo2`, and so on. A release run does the waiting and the tagging, and tells the user
when and what to edit in between.

redpaw still edits no files (ADR 0007). A bump of a requirement is a guided step: redpaw says what
to change, opens the file at the line, and sees for itself when the change is on GitHub.

This amends ADR 0004, as redpaw now also reads the PyPI and npm registries, and ADR 0020, as tags
are pushed without a confirmation each, after one confirmation for the whole run.

## Planning a run

- A "Plan release run" button on the Release train tab opens a dialog with a checkbox per repo of
  the train. The user ticks the repos to release; the order comes from the train's dependency graph. Only required
  dependencies count, as on the train; optional extras neither order nor get a bump step.
- A ticked repo that requires an unticked repo with commits since its tag gets a warning. That repo
  is not added on its own.
- A repo in a dependency cycle, or with no GitHub slug, cannot be ticked.
- Each repo's tag comes from `nextTag`, and can be edited in the plan. The bump commit does not
  change it. Until the tag is pushed it can be changed from the run ("Change tag"); after that it is
  fixed.
- One confirmation lists every planned tag and every bump step. Confirming it allows each of those
  tags to be pushed without asking again.
- One run at a time. While it is active, the run panel sits on top of the tab, and starting another
  run is refused. A finished or cancelled run stays in the panel until dismissed.

## Steps

Each repo goes through these steps:

1. **Bump**, one per upstream repo in the run that it requires. Skipped for a repo with none.
2. **Ready**: the repo's train state is `ready`, by the existing rules: green CI on GitHub's commit
   of the default branch, which now includes the bump.
3. **Tag**: the planned tag is pushed as in ADR 0020, with every check of ADR 0020 run again just
   before the push.
4. **Workflow**: the release workflow run for the tag succeeded. For `manual` repos this step is
   the user clicking "It is released".
5. **Registry**: the version can be found on PyPI or npm.

A repo starts as soon as every upstream repo it requires in the run has finished its registry
step. Repos that depend on the same upstream run side by side, so the run is a graph, not a line.

A repo with no commits since its tag once its bumps are done or skipped, for example one whose only
bump was skipped, has nothing to release. Its tag, workflow and registry steps show as "nothing to
release", and downstream bumps ask for its current tag.

### Bump

The step shows:

- the file (`pyproject.toml` or `package.json`) and line in the repo's clone, with "Open in editor"
  at that line (the editor link already used from diffs);
- the requirement as it is and as it should be, with a copy button. The suggestion raises the lower
  bound to the released version and keeps everything else: upper bounds, extras, markers. For
  example `repo1>=0.3,<1` becomes `repo1>=0.4.0,<1`, and `^0.3.0` becomes `^0.4.0`;
- `run uv lock` when the repo has a `uv.lock`, `run npm install` when it has a `package-lock.json`;
- `set version = "X"` when the repo's own version is static in the manifest (most of the clones
  read it from the tag instead);
- a warning when the clone is not on its default branch;
- "Commit and push", which opens the existing "Commit in several repos" dialog for the repo with
  the manifest and the lock file ticked and the message filled in, such as
  `build: require repo1>=0.4.0`. Committing some other way works as well;
- "Skip this bump", when the repo does not need the new version.

The step is done when the manifest on `origin/<default>`, as last fetched, asks for the dependency
with a lower bound at least the released version. For PEP 508 the lower bound comes from `>=`,
`>`, `==` or `~=`; for npm ranges from `^`, `~`, `>=`, `>` or an exact version. A requirement with
no lower bound is not done. Lock files and the repo's own version are not checked; CI catches a
stale lock.

It is checked after every train fetch and from a "Check again" button, which fetches the repo
first (recorded as a fetch in the action history).

### Registry

The version is the tag without its prefix (`v0.4.0` is `0.4.0`), compared as a version, so `0.4`
and `0.4.0` are the same. It is looked for, for each package the repo publishes, in the package's
list of versions: PyPI's simple JSON index (`https://pypi.org/simple/<name>/`, PEP 691/700) and
npm's abbreviated package document (`https://registry.npmjs.org/<name>`, the name as written,
since npm still has some old names with capitals). Pre-releases are compared in PEP 440 spelling,
so the tag `v2.0.0-rc.1` matches PyPI's `2.0.0rc1`.
These are the only reads outside GitHub, need no token, and send nothing about the user.

When the registry does not have the package at all (a 404 for the package itself), it is waited
for like a missing version for 15 minutes after the workflow, since a first release takes a moment
to show. If it is still not there, for example because it goes to TestPyPI or a private index, or
is not published at all, the step finishes with the workflow and says why.

## Waiting

- Steps that wait for the user (bump, "It is released") never time out.
- Steps that wait for GitHub or a registry have no time limit either, but say "taking longer than
  usual" after 30 minutes.
- A failed workflow run or failing CI stops that repo and everything downstream of it. Repos on
  other branches of the graph go on.
- Reads are kept to the repos of the run, and to what each one waits for, to spare GitHub's rate
  limits. Nothing is read for a repo that waits for the user or for an upstream repo, and nothing
  extra is polled while no run is active.
- While a workflow step is waiting, that repo's runs for the tag are read every 60 seconds through
  the CI provider (ADR 0004), as a conditional request, so an unchanged answer costs no quota. Only
  runs at the pushed commit count, so an old run of a deleted tag with the same name is ignored.
  While a registry step is waiting, the registry is read every 30 seconds.
- While a repo waits for CI, its state comes from the board's GitHub poll when a page has it
  running. When the board has not read GitHub for 2 minutes (no page open), the run reads only the
  repos waiting for CI, in one small query, at most every 2 minutes. It never starts the board's
  full poll.
- A clone is fetched only when GitHub shows a default branch commit it does not have, at most once
  a minute, and never twice at once.
- The release train is read again only when something it depends on changed: the board's clones or
  GitHub data, the hidden repos, or the default branch of a repo of the run on disk. After a
  restart with no page open, the clones are scanned first (local only).
- When a step needs the user (a bump, a failure, a `manual` release), redpaw raises an alert: the
  bell, and a browser notification when those are on (step 11). The Release train tab shows a
  badge.

## Writes

The only write of a run is the tag push of ADR 0020. Bump commits are made by the user, in the
commit dialog or elsewhere. Nothing is retried on its own: a failed step waits for "Retry", which
runs the step from the start, checks included.

The planned tag cannot be pushed from a card while its repo is in an active run. The card's own
"Push tag" and release page buttons are disabled and say "part of the release run".

"Cancel run" stops every step not yet started and undoes nothing; tags already pushed stay, as in
ADR 0020.

## Storage and restarts

The run lives in the sidecar, not in the page, so it goes on with the page closed. Its state is
saved to `release-run.json` in the config folder after every change. On start, redpaw reads it and
carries on.

A tag push still running when redpaw stopped comes back as "unknown" and is never pushed again on
its own. On start, `git ls-remote --tags origin` decides: the planned tag at the planned commit
means the step is done, and no such tag means the step waits for "Retry". The tag at another
commit stops the repo: the user deletes it on origin or changes the planned tag, then retries.

A push that fails is settled the same way, as it can fail after origin took the tag (a timeout, a
dropped connection). When origin cannot be asked, the step is "unknown", and "Retry" asks again
rather than pushing.

## Consequences

- The run's start, end and cancel, and each tag push, are recorded in the action history
  (ADR 0019), with one batch id for the run ("Release run").
- Paired devices (ADR 0012) see the run and can act on it as on other writes, as the run lives on
  the server.
- `pyproject.toml` and `package.json` are the only manifests, as on the train. Other languages come
  with their manifests.
- Two new outside hosts, pypi.org and registry.npmjs.org, both read only. A repo publishing to an
  index other than these waits on its workflow alone.
- A run can take an hour or more, and needs redpaw running for the waits, as nothing is hosted
  (ADR 0002). Closing the tray app pauses it.

## Version drift and bump runs

The Release train also reports direct, required Python and npm dependencies that exclude an upstream
package's latest stable release tag. The report uses the board's primary clone for each repository
and reads both sides from the fetched default branch. The tag must be reachable from that branch.
The same workflow tag filters used by the train apply. Requirements that reference Git, a path,
or an unsupported range are left out of the count.

Bump everywhere creates a separate checklist for one package and version. The user chooses the
downstream repositories and can pick an editable worktree for each. The server saves the chosen
repos, worktrees, and target in `bump-run.json`. Opening a file and suggesting a lockfile command
use the editable worktree. Check again fetches the primary clone, which is also the source of the
drift report and completion checks. The user edits the requirement and can use the existing commit,
push, and optional pull request flow. Those Git and GitHub actions use their existing history entries.

A repo is verified once every remaining required declaration on the fetched default branch allows
the selected version, or the required dependency is gone. An open PR or a change to an unverifiable
reference remains pending. Later releases can change the report while the saved run keeps its
original target. Ending the checklist removes its saved plan.
