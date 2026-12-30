# Plan

redpaw is a free, MIT-licensed, local-first dashboard for managing many git repos in one place.
The reasons behind the design are in [docs/adr](./adr). This file is the build order and the list of
what is deliberately left out.

Last updated: 2026-12-10.

redpaw is not a replacement for a desktop git client. Local commit handling (branches, discard,
undo, amend, tags, partial staging, clone) stays in GitHub Desktop or the terminal; redpaw is for
seeing and acting across many repos at once, and for the GitHub side of the work without opening
github.com. Decided 2026-12-06.

## Step 1 - Read-only board (built)

- [x] Repo discovery: scanned folders, individual clone paths, GitHub-only repos, all set in the UI
- [x] Local state for every worktree: branch, uncommitted, untracked, unpushed, behind
- [x] GitHub overview: open PRs, open issues, default-branch check status, private repos included
- [x] Pinned workflows: repo + workflow + branch, recent runs, live jobs and steps while running
- [x] Board: pinned strip, "needs attention" lists, repo table grouped by owner, filter, hide
- [x] Repo drill-down: worktrees, PRs, issues, links to GitHub
- [x] Live updates over server-sent events, polling only while a tab is open
- [x] Localhost only, non-local Host and Origin refused
- [x] Unit tests on fixtures and temporary git repos

Open items from step 1:

- [x] Look at the UI in a browser at desktop width (checked by hand on 2026-12-06)
- [x] Look at the UI at phone width (user tested, 2026-12-10)
- [ ] Try `npm run dev` (never run; the build and `npm start` have been)
- [x] Add a LICENSE file with the copyright line
- [x] `git init` and first commit

## Step 2 - Write actions (built)

Local git (ADR 0007):

- [x] Stage whole files, commit, push
- [x] Fetch and fast-forward pull, per repo and per worktree
- [x] "Fetch all" and "pull all" across repos, with confirmation
- [x] "Open in" button for editor and terminal

GitHub:

- [x] Rerun failed jobs, rerun all, cancel on a pinned workflow
- [x] Quick-create issue dialog on a keyboard shortcut (`c`): repo, title, markdown body, labels,
      assignees
- [x] One-page PR view (ADR 0010): checks, full diff, existing comments read-only, per-file link to
      GitHub
- [x] PR actions: comment, approve, request changes, merge (with confirmation), check out locally

Structure:

- [x] Extract the CI provider interface from the GitHub Actions calls (ADR 0004)
- [x] Tests: write paths against temporary git repos; GitHub writes against stubbed responses

Open items from step 2:

- [x] Look at every new screen in a browser: commit dialog, bulk dialog, issue dialog, PR page
      (desktop width, 2026-12-06)
- [ ] Try each GitHub write once for real: rerun, cancel, create issue, comment, approve, request
      changes, merge. The tests only check the request that is sent, against a stub
- [ ] Try "open in" and "check out locally"; neither has been run
- [x] Diff viewer library: `@pierre/diffs`, with syntax highlighting and side-by-side (ADR 0010)
- [x] Look at the new diff in a browser: colours against the dark theme, comments under lines, a
      pull request with many files (desktop width, 2026-12-06)
- [x] Side-by-side diff on a narrow screen (user tested, 2026-12-10)
- [x] Markdown renderer for descriptions and comments: `react-markdown` with `remark-gfm`
- [x] Mentions and issue references linked; pictures shown, uploads in private repos included
- [x] Look at rendered markdown in a browser: lists, tables, code blocks, pictures, a long
      description (2026-12-06)

## Step 3 - Test view and AI summaries (built)

Test view (ADR 0009):

- [x] Layer 1: failed job, failed step, log tail with error lines highlighted, annotations
- [x] Layer 2: parser plugin interface, then pytest, `cargo test` (and cargo-nextest), vitest and
      jest parsers
- [x] Layer 3: JUnit XML artifacts where a repo uploads them
- [x] Parser tests driven by saved real CI logs
- [x] Run page, linked from pinned workflows and from the checks of a pull request

AI (ADR 0011):

- [x] Summary interface with a `claude -p` implementation
- [x] Ollama implementation
- [x] Summaries of PR diffs and of CI failures, cached by head commit or run id
- [x] Provider choice in settings; everything works with no provider installed

Checked for real on 2026-12-05, against public repos: reading a failed run, its job log,
annotations and pytest results; unpacking and reading JUnit artifacts; one failure summary written
by the `claude` CLI.

Open items from step 3:

- [x] Look at the run page, the summary panel and the AI settings in a browser (2026-12-06)
- [ ] Try Ollama for real. It is not installed on the development machine, so that provider has
      only run against a stubbed server
- [ ] Try a pull request summary for real; only the run summary has been through the `claude` CLI
- [ ] Try the run page on a run that is still in flight (polling, a job finishing while open)
- [x] The cache gains a row per opened job and per summary and nothing removes them: entries are
      dropped by age and size per kind, and the settings show the cache size and can clear it (#45)
- [x] Zip and JUnit reading moved to `fflate` and `fast-xml-parser`

## Step 4 - Remote access (built)

ADR 0012:

- [x] Device tokens: one-time QR pairing code, revocable, stored hashed
- [x] Local-network switch (off by default)
- [x] Tailscale setup: detect install and sign-in, one button to configure Serve, show the QR
- [x] Token required for every non-local client, on a port of its own
- [x] Alerts: a count on the bell and in the page title, and optional browser notifications, when
      a pinned workflow starts or finishes or a review is requested

Checked for real on 2026-12-05 with the server running and `curl` as the phone: the second port
refuses an unpaired device, a forged Host header and the remote access routes; a pairing code works
once; a revoked device loses its open stream at once; the port closes when the last way in is
turned off.

Open items from step 4:

- [ ] Try it with a real phone: scan the QR code, use the board at phone width
- [ ] Try the Tailscale button for real. Tailscale is not installed on the development machine, so
      that part has only run against a stand-in for its CLI, written from its documentation and
      source
- [ ] Try the local network switch for real. The port has only been opened on loopback so far;
      macOS may ask whether Node may accept incoming connections
- [ ] Look at the remote access dialog, the pairing screen and the alerts in a browser and on a
      phone
- [ ] Browser notifications on phones need a service worker; today a phone only gets the count

## Built since step 4

- [x] Codex and Copilot CLIs as AI providers, with a reasoning effort setting per AI feature
- [x] AI commit messages in the commit form, with the user's own instructions
- [x] Commits tab on the repo page: newest commits of a worktree's branch, a commit opened in place
      with its message, files and the diff of each file (unified or side by side)
- [x] Commits tab: GitHub check state and the pull requests of each pushed commit (in the working
      tree on `fix/review-findings`, not committed yet)
- [x] App icons and logos, Biome lint, a CI workflow
- [x] Repo page tabs with keyboard shortcuts; log search in the CI job view; diff syntax theme and
      colour-blind change colours in the settings
- [x] Pull requests tab on the board (`p`): the issue browser's search over `is:pr`, open, merged,
      closed or all, each opening the pull request page (#26)
- [x] Look at the Pull requests tab in a browser and try a search for real (user tested,
      2026-12-10)
- [x] Needs attention as a personal inbox (#37): open issues assigned to the viewer, pull requests
      waiting for their review and open items that mention them, from GitHub search
      (`assignee:@me`, `user-review-requested:@me`, `mentions:@me`) over the board repos, read with
      the overview poll and revalidated by ETag, the newest 100 of each search (the tab says how
      many more GitHub found). Each item opens its page in the app. Seen marks
      (kept by the server, so every device shares them) and saved filters of repos, reasons and
      unseen items (in the settings)
- [x] Look at the inbox in a browser and try it for real: seen marks across two tabs, a saved filter
      (user tested, 2026-12-10)
- [x] Run page of a rerun: failed tests set against the attempt before, as newly failing, still
      failing, passed on rerun, or not run or unknown, each linked to its job and step (#44,
      ADR 0009)
- [ ] Try the attempt comparison on a real rerun of failed jobs, and check that GitHub lists the
      jobs it carried over with their old `run_attempt`
- [x] Prune finished worktrees (#61, ADR 0018): branches merged into the default branch, or the
      head of a merged pull request, listed with check boxes and removed with their worktrees;
      from a repo's Worktrees tab or the board header for every repo
- [ ] Try prune once for real: a merge-commit branch, a squash-merged one, one with changes

Checked on 2026-12-06: commit diffs load for every file of the last 15 commits of 45 local repos,
and every text diff of this repo's history draws in the browser. Binary files show "No text
changes to show", which step 5 replaces for images.

## Step 5 - Image diffs and history search

The two gaps found when using the commits tab. Both read only; nothing here writes to a clone.

Image diffs (a must). Today an image shows "No text changes to show" in the commits tab, the
uncommitted changes and the pull request page.

- [x] Server: `GET /api/git/blob?path&rev&file` returns one file's bytes at a commit (`git show
      rev:file`), or from disk for an uncommitted change. Only image types (png, jpg, gif, webp,
      avif, bmp, ico, svg), a size cap (10 MB), the right content type, and the file must be one the
      commit or the changes list. SVG is served with a strict content security policy so it cannot
      run scripts
- [x] `ImageDiff` component, picked in `PatchView` when the file is an image:
  - added or deleted: the one image, with its size in pixels and bytes
  - changed: four modes, as in GitHub Desktop: side by side, swipe (a slider over the two),
    onion skin (fade between them) and difference (changed pixels highlighted, drawn on a canvas)
  - a checkerboard behind transparent images; fit to the pane, click for full size
  - SVG: a toggle between the picture and the text diff
- [x] Commits tab and uncommitted changes: before is the first parent (or HEAD), after is the
      commit (or the file on disk)
- [x] Pull request page: before and after from the base and head commits through the GitHub
      contents API, served through the server so images in private repos load
- [x] The file list marks images with an icon instead of "binary"
- [x] Tests: the route refuses non-image files, files outside the commit and oversized files; the
      component picks the right mode for added, deleted and changed

History search, in the commits tab:

- [x] A search box over the commit list. Plain text searches the message (`git log --grep -i
      --fixed-strings`); prefixes narrow it:
  - `author:name` (`--author`)
  - `path:src/foo` (commits that touched a file or folder; `-- path`)
  - `code:text` (commits that added or removed the text, `-S`; slower, so it says so)
  - `since:2026-11-01`, `until:...` and short forms like `since:2w`
  - a sha or sha prefix jumps to that commit
- [x] A branch picker: the worktree's branch (today's behaviour), another local or remote branch,
      or all branches (`--all`), read only
- [x] Results load in pages like the list today; matches in subjects are highlighted
- [x] Every search value goes to git as one argument, never as a pattern for the shell, and only
      the fixed flags above are built (ADR 0007)
- [x] The search is kept in the address (`#/repo/<key>?tab=commits&q=...`), and a commit has its
      own link (`&commit=<sha>`, also `&ref=<branch>`) so the back button and shared links work
- [x] Search across every repo on the board from the command palette ("commits: text"), grouped
      by repo, newest first, capped per repo
- [x] Tests: the parsing of the search prefixes, and each prefix against a temporary repo

Smaller diff improvements:

- [x] Word-level highlights inside changed lines (`lineDiffType` in `@pierre/diffs`), with a
      setting (words were already the library default; the setting adds characters and off)
- [x] "Open in editor at this line" from a diff line, for every editor in the settings (VS Code,
      Cursor, Zed and PyCharm all take a line). Clicking a line number on the new side opens it
      (commits tab and uncommitted changes, where the file is on disk)

## Step 6 - Create pull requests in the app

Open a pull request from a pushed or unpushed branch without going to github.com. Needs a new ADR
(0013) for the write scope: push the branch, then create the pull request.

Entry points:

- [x] A "Create pull request" button on a worktree row of the repo page when its branch is not the
      default branch and has no open pull request
- [x] The same offer after a commit and push from the commit form (the row's button shows as soon
      as the branch can have a pull request, so it is there once the commit form is done)
- [x] The command palette: "Create pull request" for the current repo page. The dialog is kept in
      the address (`&newPull=<worktree path>`), so back closes it

The dialog:

- [x] Head: the worktree's branch, read from git and never from the request. Base: the default
      branch, changeable from the repo's branches (`listBranches`)
- [x] Title: the commit subject when there is one commit, otherwise the branch name made readable
- [x] Body: markdown with a preview tab; prefilled from the repo's pull request template
      (`.github/pull_request_template.md` and the other places GitHub looks) when there is one
- [x] "Draft with AI": a title and description written from the commit messages and the diff, by
      the provider chosen for summaries (ADR 0011), with the user's pull request instructions
- [x] Draft checkbox; reviewers, assignees and labels from the same lists as the issue dialog
- [x] What will be in it: the commits and the changed files between base and head, with the diff
      viewer of the commits tab (`git log base..head`, `git diff base...head`)
- [x] Warnings, not blocks: the branch is behind the base, the branch has uncommitted changes, a
      pull request for this branch already exists (link to it instead)

On create:

- [x] Push first when the branch has no upstream or is ahead (the existing `push`, which publishes
      a new branch; never force)
- [x] `POST /repos/{slug}/pulls`, then request the reviewers and set labels and assignees
- [x] Open the new pull request on its in-app page, and refresh the board
- [x] A clone of a fork: offer the parent repo as the target (`owner:branch` as head); the parent
      comes from GitHub's answer for the clone's repo
- [x] Tests: the requests sent against a stub, the push happening only when needed, the head
      branch taken from git, a refusal for a worktree or repo not on the board

## Step 7 - Cross-repo views

What a one-repo client cannot do. All read only unless said otherwise.

Release train, for a set of libraries that depend on each other:

- [x] Dependency graph of the repos on the board, read from each clone's `pyproject.toml`
      (`[project].dependencies` and optional extras) and `package.json`, matching dependency names
      to repos on the board
- [x] Per repo: latest tag on the default branch, commits since that tag, default-branch CI state,
      open pull requests into the default branch, and the version the downstream repos ask for
- [x] Ordered upstream first, so releases go in the right order; a repo is "ready" when it has
      commits since its tag and green CI, and "blocked" when an upstream repo it needs is not
      released yet
- [x] A changelog draft from the commits since the tag (grouped by conventional-commit type when
      the messages use it), with an optional AI rewrite, and a button that opens GitHub's new
      release page with the draft filled in. redpaw never creates releases itself; pushing a tag
      came in with step 15 (ADR 0020)
- [x] Tests: graph building from fixture `pyproject.toml` files, the ordering, the ready and
      blocked rules
- Notes: a "Release train" board tab. Manifests are read from `origin/<default branch>` as last
  fetched; development dependencies (npm `devDependencies`) do not count. Failing CI wins over
  blocked; "CI running" is its own state. The suggested tag is the manifest version when it is
  newer than the tag, otherwise a semver bump from the conventional-commit types
- [x] CI counts only for the exact commit assessed: the GitHub poll also reads the default
      branch's commit. A clone at a different commit is "unknown", with why (behind GitHub, ahead
      of the last poll, diverged, or no origin ref), as is a repo GitHub has not reported; a
      commit GitHub reports with no checks at all (no CI) can be ready. Each card shows the commit
      and when the clone was last fetched (FETCH_HEAD). A required upstream blocks only while it
      has commits since its tag. Fetching from the train also polls GitHub again
- [x] Optional extras (npm `optionalDependencies` and optional peers) are shown apart from
      required dependencies and neither order nor block a release; a repo in a dependency cycle
      shows its loop, and a cycle comes after whatever it needs outside itself

Same change in many repos:

- [x] Choose several repos with uncommitted changes on the board (for example after a version bump
      or a CI file update done in the editor), see each repo's changed files with checkboxes, and
      write one commit message for all, with an optional per-repo override
- [x] Commit and push each, then optionally open a pull request in each from step 6 when the
      branch is not the default branch
- [x] One confirmation, then a result per repo as in "pull all"; a failure in one repo does not
      stop the others
- [x] Uses only the existing whole-file commit and push (ADR 0007); redpaw does not edit files
- [x] Each repo reports its commit (with the sha), push and pull request apart, and a failed repo
      can be retried from the step that failed. A retry checks HEAD is still the commit made, skips
      a push origin already has, and takes the branch's open pull request instead of opening a
      second (only into the same base), so nothing is committed or opened twice. A worktree
      another batch is still working in is left alone, and one whose answer was lost shows as
      unknown instead of being retried. The worktrees are refreshed together when the batch ends
      (#36)
- Notes: "Commit in several repos" on the uncommitted tab; worktrees with conflicts are left out.
  A pull request takes its title and description from the commit message and goes to the
  default branch. The whole batch is one request, `POST /api/git/commit-many`, answered as JSON
  lines like "pull all"

My day and my week:

- [x] A timeline across every repo: my commits (local history, all branches, by my git email),
      pull requests I opened, merged or reviewed, issues I opened or closed (GitHub search API)
- [x] The past 24 hours, 7 days, 30 days, or a date range; grouped by day, then repo
- [x] "Write a standup": an AI summary (done, in progress, waiting on others) to copy as markdown;
      replaces the daily digest that was in "Later"
- [x] Summary cards and plots above the timeline (#27): commits (and how many are pushed), lines
      added and deleted in my commits, pull requests opened, merged and reviewed, issues opened and
      closed; stacked bars per day (per hour for one day) and per repo, plain SVG with hover
- Notes: a "My activity" board tab, also with a plain markdown copy that needs no AI. Reviews are
  dated by the pull request's last update, since GitHub cannot search by review date

Forgotten work:

- [x] A "forgotten work" list on the attention tab, across every repo:
  - local branches with commits on no remote, including branches that are not checked out
  - stashes, with their age
  - worktrees with uncommitted changes that nobody touched for N days (newest changed file)
  - local branches already merged into the default branch, as information only; deleting them
    stays in the terminal
- [x] N and which kinds to show in the settings
- [x] Tests against temporary repos for each kind

Rich diffs, building on the blob route of step 5:

- [x] Jupyter notebooks: cells instead of JSON, with a source diff per cell, outputs (text and
      pictures) before and after, and execution counts and metadata hidden by default
- [x] Markdown: a "Rendered" toggle showing the old and new text rendered side by side
- [x] CSV and TSV: a table with added, removed and changed rows marked, up to a row cap, falling
      back to the text diff
- Notes: the blob routes now serve `.ipynb`, `.md`, `.csv` and `.tsv` as plain text; one shared
  sequence diff (src/shared/richDiff.ts) matches notebook cells and table rows

## Step 8 - AI helpers

All through the providers of ADR 0011, off until a provider is chosen, and sending a diff or a log
only when asked.

- [x] Review before commit: a button in the commit form that reads the chosen changes and lists
      findings with file and line (debug prints, secrets, leftover TODOs, likely bugs), each
      opening the diff at that line. Never blocks the commit
- [x] Explain this commit: a short summary in the opened commit of the commits tab, cached by sha
- [x] Pull request descriptions (step 6) use the existing pull request instructions setting;
      standups and changelog drafts (step 7) get one instructions setting of their own
- [x] Tests: each prompt's material against fixtures, the cache, nothing sent while AI is off

Notes: the review uses the commit message provider (it reads the same diff) and asks for a JSON
list; findings about files that were not sent, or without a message, are dropped. Explanations use
the summary provider and are kept under `summary:commit:<sha>`, so every clone of a repo shares one.

## Step 9 - Issues in the app

Read and work on an issue without going to github.com, on its own page like a pull request.
Decided 2026-12-06; see ADR 0014.

- [x] Issue page at `#/issue/<owner>/<repo>/<number>`: title, state, author, labels, assignees,
      description, and a timeline of comments with one-line events (closed or reopened with the
      reason, labeled or unlabeled, assigned or unassigned, referenced). The first 100 timeline
      items, with a note and a GitHub link past that. Linked pull requests listed, each opening
      the pull request page. Any issue of a repo on the board, open or closed, read live
- [x] A number that is a pull request goes to the pull request page instead
- [x] Actions: comment; close as completed or not planned (with a comment when there is text);
      reopen; labels and assignees from the same lists as the issue dialog, sent once when the
      picker is done (only the changes are sent); edit the title and the description in place. No confirmation
- [x] Before saving a title or description, read the issue again and refuse if either changed on
      GitHub since the page loaded; the user's text is kept
- [x] Controls the viewer may not use are hidden, from GitHub's `viewerCan...` fields
- [x] After each change the page reads the issue again and the board refreshes that repo
- [x] Links that open the page: board Issues tab, repo page Issues tab, command palette, activity,
      the issue dialog after creating one, and `#12` / `owner/repo#12` in markdown when the repo is
      on the board (other repos still go to GitHub)
- [x] Tests: each write against a stub, the edit conflict check, the timeline mapping, routes
- [x] Timeline: the first 10 items and the newest 90, with the number not read marked between them
- [x] Command palette: `owner/repo#12`, or `#12` on a repo page, opens that issue or pull
      request, closed ones too
- [x] The issue is read again when its tab is shown again (30 seconds after the last read)
- [x] Drafts of a comment, the title and the description are kept in the browser until sent or
      cancelled
- [x] Shortcuts on the issue page: `e` edits the description, `l` the labels, `a` the assignees, `r`
      goes to the comment box (changeable in the settings, under "Issue page")
- [ ] Try each issue write once for real: comment, close (both reasons), reopen, labels, assignees,
      title, description, and the conflict refusal

Left out: editing or deleting comments, reactions, milestones, projects, locking, transferring,
sub-issues, issue-thread summaries.

## Step 10 - Start work from an issue

From an issue page, create a branch for it in a local clone of its repo and start working, without
going to the terminal. Decided in ADR 0017.

- [x] "Start work" on the issue page when the repo has a clone on this machine: a branch named
      from the number and title (`12-crash-on-start`), from the default branch after a fetch
- [x] Choice of checking it out in a new worktree next to the clone (the default) or in any
      worktree of the repo without uncommitted changes to tracked files
- [x] Link the branch to the issue on GitHub (`createLinkedBranch`), so the issue shows it under
      Development and a pull request from it closes the issue; a refused link leaves the branch
      and says why
- [x] Open the worktree in the editor afterwards, if chosen
- [x] The issue page lists linked branches; a pull request from one prefills "Closes #12"
- [x] Tests: the branch name, the refusals, the git commands run
- [ ] Try it once for real: new worktree, existing worktree, link refused (repo without push access)

## Step 11 - Issue alerts

The bell covers pinned workflows and review requests. Add the issue events that need the user.

- [x] Alert when an issue is assigned to the user, and when the user is mentioned in an issue or
      one of its comments, in a repo on the board
- [x] From the notifications API (`/notifications`, reasons `assign` and `mention`), polled with
      the rest of the GitHub data; read state stays on GitHub
- [x] Each alert opens the issue page; browser notifications as for the existing alerts
- [x] A setting to turn each kind off
- [x] Tests: mapping notifications to alerts, repos not on the board left out, no repeat alerts

## Step 12 - Installable app

Ship redpaw as a tray app for macOS, Windows and Linux, and as an npm package, from one bundled
server. Decided 2026-12-07; the reasons are in ADR 0015. New dependencies (Tauri crates and plugins)
to be confirmed before they are added; esbuild was added as a dev dependency on 2026-12-07.

- [x] Bundle the server with esbuild (`npm run build:server`, into `build/npm/`); serve `dist/`
      from SEA assets when packaged, from disk otherwise
- [x] Node SEA build of `redpaw-server` (`npm run build:sea`, into `build/sea/`). Built and run on
      macOS arm64 only so far; Windows and Linux come with the release workflow
- [x] npm package (`npx redpaw`, `npm i -g redpaw`) from the same bundle: built and run, not
      published. Check that the name `redpaw` is free on npm first
- [x] Optional `port` in `config.json`; `REDPAW_PORT` still wins
- [x] PATH from the login shell at startup, in the single executable only. Tried with a Finder-like
      environment: `claude`, `codex` and `copilot` were found
- [x] Onboarding lists missing tools (`git`, `gh` required): the empty board shows them, with the
      folders of clones found in common places, ticked, to add in one click (#102). Settings,
      Maintenance shows the same checks; each folder to scan shows its repo count or why it has
      none, in the settings and on a board that found nothing (#101)
- [x] Logs to `~/.config/redpaw/logs/server.log`, moved to `server.log.1` past 5 MB when the
      server starts (not while it runs)
- [x] `src-tauri/`: tray only, no window, no dock icon on macOS, single instance. Built on macOS
      arm64 (`npm run build:app`, 155 MiB `.app`); `.dmg`, Windows and Linux not built yet
- [x] Sidecar lifecycle: start with the app, stop on Quit, reuse a redpaw already on the port
      (`GET /api/health`), restart at most 3 times a minute, error in the tray when the port is
      taken by something else. Start, restart after a kill and reuse were tried for real; Quit,
      the port-taken status and the tray menu have not been clicked by hand yet
- [x] First launch opens the browser (the web app shows onboarding); later launches are quiet;
      launching again opens the browser
- [x] Tray menu: Open redpaw, status line (a button to the logs when the server stopped), Launch
      at login, Check for updates, Open config folder, Quit
- [ ] Updater key: the public key is in `tauri.conf.json`. Still to do: put the private key and
      its password in CI secrets, and turn on `createUpdaterArtifacts` with the release workflow.
      Until then "Check for updates" says it could not check
- [ ] Try the tray by hand: every menu item, Launch at login, a second launch, a taken port
- [ ] A monochrome template icon for the macOS menubar; it uses the app icon for now
- [ ] Release workflow on `v*` tags: macOS arm64 (signed, notarized, sidecar with hardened runtime
      and JIT entitlements), Windows x64 (NSIS, unsigned), Linux x64 (`.AppImage`, `.deb`, plain
      binary), to a draft release; version only in `package.json`; first release 0.1.0
- [ ] README: install per platform, SmartScreen warning on Windows, GNOME
      AppIndicator note
- [ ] Later: Homebrew cask and formula, winget, Intel macOS if free, Windows signing
- [x] Tests: port validation, PATH parsing and a real shell, serving embedded assets
      (`tests/packaging.test.ts`)
- [x] Tests for the Tauri side: health check parsing and the port from config.json
      (`cargo test` in `src-tauri/`)

## Step 13 - Action history

A record of what redpaw ran on the user's repos and on GitHub, and a dialog to look through it
(issue #73). Decided in ADR 0019.

- [x] Record every git or GitHub change and every remote-access change, done or failed, with the
      commands it ran (no bodies or tokens), in `history.db`: newest 5,000 within 180 days
- [x] One entry per repo or worktree for Fetch all, Pull all, prune and commit in several repos,
      sharing a batch
- [x] `GET /api/actions` with filters and paging, `GET /api/actions/detail`, `POST /api/actions/clear`,
      and an `action` event on `/api/events`
- [x] Dialog from the header, the palette and a shortcut: one line per entry under day headings, a
      batch as one line, commands and error when an entry is opened, more on scrolling, arrow
      keys and Enter, `/` to search
- [x] Tests: the store, filters and retention, command capture, the routes that record, the rows
      of the dialog
- [ ] Try it by hand with a few hundred entries: Pull all, a failed push, a merge, a remote device
- [x] Later: "View in history" from the toast of a failed action (step 14)

## Step 14 - Toasts

Make it clear what runs in the background and how it ended (issue #72). The toasts themselves,
with a progress bar for work done in steps, came first; this step finishes them.

- [x] Release train fetch streams its outcomes as JSON lines (`BulkEvent`), so its toast shows how
      many clones of how many are fetched
- [x] "View in history" on the warning or error toast of an action the history records (git and
      GitHub writes, the bulk dialogs; not opening an editor): opens the Action history dialog with
      Failed only on and the other filters cleared
- [x] A line along the bottom edge of a success or info toast runs out with its 4 seconds; the time
      stands still while the pointer is on the toast or it has focus. Warnings, errors and running
      work have no line and stay
- [x] Each kind tinted with its colour (`--ok`, `--warn`, `--bad`, `--info`), with its own icon;
      running work stays plain
- [x] A `warning` kind: work in steps where some failed and some worked; all failed stays an error
- [x] Tests: holding and releasing, warning or error, the link only where asked, the tint and line
      in the markup, the release fetch stream
- [ ] Try it by hand: hover a success toast, a partial Pull all, View in history from a failed push

## Step 15 - Push release tags

Most repos on the board release from CI on a pushed `v*` tag, and GitHub's release page published
the release before CI had run. The release train can now push the tag instead. Decided in ADR 0020.

- [x] How each repo releases, read from `.github/workflows/*.yml` on `origin/<default>`:
      `ci-release` (a workflow on a pushed tag makes the GitHub release, itself or in a reusable
      workflow of the repo it calls), `ci-publish` (it only publishes the package), `manual`; with
      the tag filters of those workflows. Read once per commit sha
- [x] "Push tag" on the release draft: a confirmation, then
      `git push --no-follow-tags origin <sha>:refs/tags/<tag>`, a plain tag at the commit assessed,
      alone, with no local tag. The main button for the two CI modes;
      the release page link stays on every card and is the main button for `manual`
- [x] Refused, and not recorded, unless the repo is ready and still at the commit the page showed
      (hidden repos left out, as on the page), the tag is a valid name that exists neither in the
      clone nor on origin, and, for the CI modes, a release workflow runs on it. Never forced,
      moved or deleted
- [x] Recorded in the action history (`git.tag`); after the push the clone is fetched, and the card
      links to the tag's workflow runs, and for `ci-publish` and `manual` to the release page with
      the pushed tag
- [x] Tests: workflow triggers (block and flow lists, also over several lines, push with no
      filter, branches only, `tags-ignore`, comments), reusable workflows, the mode, GitHub tag
      patterns (with `?` and `+` after a wildcard), the refusals, the route against a bare origin
      with `push.followTags` set, the mode read from origin's default branch
- [ ] Try it by hand on a library with a release workflow, and on one without

## Step 16 - Guided release runs

Release a chain of libraries in order: redpaw waits for each release to reach PyPI or npm, tells
the user what requirement to raise downstream, sees the change on GitHub, waits for CI and pushes
the next tag. redpaw still edits no files. Decided in ADR 0021.

- [x] "Plan release run" on the Release train tab: a dialog with a checkbox per repo, the order
      from the train's graph, a warning for a ticked repo whose unticked upstream has commits since
      its tag; repos in a cycle or with no slug cannot be ticked. The list shows each repo's state
      pill, filters by name, sorts by release order, name or state, and can hide repos with nothing
      since their tag
- [x] One confirmation with every planned tag (from `nextTag`, editable) and every bump step; a
      tag can be changed from the run until it is pushed, then it is fixed
- [x] Steps per repo: bump (one per required upstream in the run), ready, tag, workflow, registry.
      A repo starts when every required upstream in the run is on the registry; independent
      branches run side by side. A repo with no commits since its tag has "nothing to release",
      and downstream asks for its current tag
- [x] Bump step: file and line with "Open in editor", the requirement as it is and as suggested
      (lower bound raised, upper bound, extras and markers kept) with a copy button, `uv lock` or
      `npm install` when a lock file is there, `version = "X"` for a static version, a warning when
      the clone is off its default branch, "Commit and push" into the existing commit dialog with
      the files ticked and the message filled in, and "Skip this bump"
- [x] Bump done when the manifest on `origin/<default>` asks for a lower bound at least the
      released version (PEP 508 `>=`, `>`, `==`, `~=`; npm `^`, `~`, `>=`, `>`, exact); checked
      after each train fetch and from "Check again", which fetches first
- [x] Workflow step: the tag's run read every 60 s through the CI provider; `manual` repos wait for
      "It is released"
- [x] Registry step: the PyPI simple JSON index and the npm abbreviated document per published
      package, every 30 s; versions compared as
      versions; a package never on the registry finishes with the workflow, with a note
- [x] Waiting: user steps never time out; automated waits say "taking longer than usual" after
      30 minutes; a failure stops that repo and its downstream only; nothing extra polled with no
      run active
- [x] An alert (bell and browser notification, step 11) and a tab badge when a step needs the user
- [x] One run at a time, in the sidecar, saved to `release-run.json` in the config folder after each
      change and resumed on start. A tag push cut off by a stop is "unknown" and settled by
      `git ls-remote --tags origin`, never pushed again on its own
- [x] "Retry" on a failed step (checks run again), "Cancel run" (undoes nothing); a card's own
      "Push tag" and release page disabled while its repo is in the run
- [x] Action history (ADR 0019): run start, end, cancel and each tag push, one batch id per run
- [x] Tests: the step graph (order, side-by-side branches, a failure stopping only downstream,
      nothing to release), bump detection from fixture manifests (PEP 508 and npm ranges, upper
      bounds, extras, markers, no lower bound), the suggested requirement, version comparison,
      the registry rules against a stub (found, not yet, never published), saving and resuming,
      the unknown tag push settled by a bare origin, the card buttons disabled during a run
- [ ] Try it by hand on three libraries that depend on each other in a line, and on two that
      share one upstream

## Step 17 - Dependency updates

Merge the same Renovate or Dependabot update across many repos at once (issue #103). Decided in
ADR 0022.

- [x] "Dependency updates" board tab (`u`): the bots' open pull requests of the board's repos, from
      one GraphQL search per bot per 20 owners (`user:`, not `repo:` per repo, ADR 0006), queued
      with the other searches and read again each minute while shown, grouped by package and target
      version read from the title, the largest group first, with "7 repos: 6 green, 1 failing" per
      group. A refused search shows as an error, not an empty list
- [x] A head with no checks yet is running, not green, in a repo whose default branch has checks
- [x] Each pull request opens its page in the app; a failing one links to the run page of its first
      failing check
- [x] "Merge N green": one confirmation, then per pull request: read again (still open, same head,
      not a draft, green, a bot's), read its `mergeable_state` and refuse it before approving unless
      it is `clean` or `blocked` for want of an approval, approve unless already approved, merge
      with the repo's merge method at the head shown, only when GitHub reports it `clean`;
      `blocked` is refused, never bypassed. A result per pull request as in "Pull all"
- [x] "Auto-merge N" for the ones whose checks are running, in repos that allow it; one GitHub
      could merge now or with conflicts is refused before it is approved
- [x] A pull request claimed by a running batch is refused by a second batch; a batch asked for
      while one runs starts when it ends
- [x] Action history: one entry per pull request (`pull.merge`, `pull.auto-merge`), one batch id
- [x] Tests: title parsing for both bots, grouping, the states, the searches and their mapping, the
      checks before a merge (moved, failing, not a bot's, closed, draft, no merge method, blocked,
      conflicts, not yet known, no checks yet), a refused search, auto-merge, the route's refusals,
      its streamed results and history, and claims
- [ ] Look at the tab in a browser and try a batch merge and an auto-merge for real

## Step 18 - Repo health checks

Keep an ecosystem of repos consistent: a Health column on the Repositories tab and a Health tab on
the repo page. Decided in ADR 0023 (issue 108).

- [x] Checks read with git from `origin/<default>` as last fetched, once per commit sha: license,
      README, CI workflow, Dependabot or Renovate, `requires-python` and `engines.node` against
      the board's most common floor (or one pinned in settings), a release workflow and a tag
      newer than N months for repos that publish a package, actions on the board's newest major
- [x] pass, warn, fail or n/a per check; the column shows the worst and a count, sortable; the
      tab lists each check with a link to GitHub. Visible clones only; report only
- [x] Settings, Health: a checkbox per check, the stale months, the Python and Node floors
- [x] Tests: each check on fixtures, floors and baselines, `uses:` parsing, the summary and sort,
      and the whole read against temporary git repos
- [x] Look at the column and the tab in a browser, at desktop and phone width (user tested,
      2026-12-10)
- [ ] Later: GitHub-only repos through the contents API; branch protection where the token can
      read it

## Step 19 - My pull requests and merge when green

Every open pull request of the viewer with what it waits on, and merging when checks pass (issue
#106). Merge when green is decided in ADR 0025.

- [x] Setting, off by default: an Auto-merge button on open pull requests in the board's and the
      repo page's pull request lists and on the PR page
- [x] GitHub's auto-merge where the repo allows it and protection is waiting (BLOCKED); otherwise
      redpaw keeps it in `cache.db` and merges it at the head shown, while a page is open, once
      every check passed and GitHub reports it CLEAN or HAS_HOOKS. A push stops it; failed checks
      wait for a rerun
- [x] Alerts when one merges or stops; action history entries for setting, stopping and merging
- [x] Tests: the decision rules, GitHub's path, merging and stopping, the setting, a restart, the
      polling rate, the routes and the alerts
- [ ] Try it in a browser on a repo without branch protection and on one with required checks
- [x] "Mine" is the Pull requests tab's "Created by me" toggle, which lists open ones by default.
      The viewer's own open pull requests the board polls show their age and what they wait on:
      commits behind base (one GraphQL `compare` against `refs/pull/N/head`, 20 pull requests per
      query, read every 3 minutes while listed), approved but not merged, waiting for review (with
      the days once it is 2 or more, counted from the last activity, as GitHub keeps no date for a
      review request). Conflicts, checks and the review decision were on the row already
- [x] Row actions, each only when it applies: Ready for review (a draft), Update branch (behind
      base, no conflicts; `PUT .../update-branch` at the head shown, `pull.update-branch`),
      Re-request review (changes requested; asks again those whose latest review requested changes
      or commented, not bots, `pull.re-request-review`)
- [x] Tests: the nudges, update branch, re-requesting reviews, behind counts and their route
- [x] Look at the rows in a browser, at desktop and phone width (user tested, 2026-12-10)
- [ ] Later: only the newest 20 open pull requests per repo are polled, so an older one of the
      viewer's lists without the extras

## Step 20 - Hand work to a coding agent

A failed run, a failed test or an issue handed to `claude` or `codex` in a terminal, in a
worktree, with the prompt written (issue #105). Decided in ADR 0027.

- [x] Setting, off by default, under AI: on/off, default agent, the user's instructions for runs
      and tests and for issues; an agent that is not installed is greyed out
- [x] "Hand to agent" on a failed run, on each failed test of the run page, and on the issue page
      (a worktree on a linked branch, else "Start work" first, with its own "Then hand it to a
      coding agent" box)
- [x] Dialog: worktree (the run's branch or a linked one first; a note when another is picked),
      agent, terminal, and the prompt to read and change
- [x] Launcher: prompt in a private temp file read by a generated `sh` script, never quoted into a
      command line; Terminal and iTerm by `open -a`, Ghostty by `-e`, Warp refused, Linux by
      `x-terminal-emulator -e`
- [x] Tests: settings, the three prompts and their size limit, the script run end to end with a
      fake agent and hostile text, terminal commands, the routes and their refusals
- [ ] Try it for real in Terminal, iTerm and Ghostty, with both `claude -- "<prompt>"` and
      `codex -- "<prompt>"`, and on Linux

## Step 21 - Repo insights

A repo's Insights tab: what happened over a period, who did it, and where. Decided in ADR 0031.

- [x] Commits and changed lines from the clone, pull requests, issues and comments from GitHub;
      without a clone, only the GitHub half
- [x] Periods of 30 days, 90 days, 1 year, all time and since the last release, each compared with
      the period before; releases marked on the plot
- [x] Lines in lock files and generated files, and everything by bots, left out unless asked for
- [x] Pull request flow (time to merge, time to first review, open the longest), hotspots by file
      and folder, people, a year calendar and a weekday by hour grid
- [x] Every card, bar and person opens the list it counts, with its state in the address
- [x] Tests: the counting, reading history from real clones, the GitHub reads, the routes, the tab
- [ ] Insights across repos, and copying them as an image or Markdown (not asked for yet)

## Step 22 - Next up queue, collisions and live local state

- [x] Needs attention as one ranked queue with the next action of each item, done and snooze
      (ADR 0032)
- [x] Warnings for open pull requests and worktree branches that conflict with each other, in the
      queue, on the pull request page and on the worktree rows (ADR 0032)
- [x] The last local scan shown at once on start, and git folders watched so commits and branch
      switches show within about a second (ADR 0006)
- [ ] Collisions with changes that are not committed yet
- [ ] Snooze a pull request until its checks finish (#104)

## Step 23 - Merge several pull requests from the list

Merge the pull requests of a repo, dependency updates above all, in one go. Decided in ADR 0033.

- [x] Open pull requests can be ticked on the board's and the repo page's Pull requests tab, as
      issues can (shift-click, select all, `x`), with a button that ticks the green dependency updates
- [x] "Merge N" reads them again, then asks once: the ready ones with their merge method and base,
      the others with why they are left out. Only green ones are merged; those left open stay ticked
- [x] The checks, results, history, claims and retry queue of the dependency batch; only bots' pull
      requests are approved
- [x] Every open pull request listed shows its checks, not only the 20 per repo the board polls
- [x] Tests: the reasons, the order, the green updates, no approval for a person's, stacked pull
      requests, the preview read and the route
- [ ] Try a batch merge for real
- [ ] Later: update branches that are behind and merge them once their checks pass

## Step 24 - Pull requests from the keyboard

- [x] Going back to a list returns to the row a page was opened from, or the nearest one left when it
      has gone, at the same scroll position; the repo link of a page keeps the filters of the list
- [x] Lists of pull requests and issues: `1` open, `2` merged, `3` closed, `4` any state, `y` created
      by me, `shift+y` assigned to me, and `m` opens the pull request moved to and asks to merge it,
      or with some ticked asks to merge those together (step 23)
- [x] Pull request page: `1`, `2`, `3` for its tabs, `v` marks the file moved to as viewed and goes to
      the next, `a` asks to approve, `m` asks to merge, `shift+j` and `shift+k` go to the next and
      previous pull request of the list it was opened from (the open ones of its repo otherwise)
- [x] Files changed: `shift+v` opens the next file not viewed yet and `c` goes to the next unresolved
      thread, from any tab of the page (the first part of #185)
- [x] Cmd or Ctrl+Enter posts the comment, as on the issue page
- [x] No single or held key approves or merges: both ask first, and the merge dialog got the same
      guards against a held Enter as the other confirmations
- [x] Files changed returns to the file and line at the top of the page when left, on the same head
      commit and with the same changes shown (all, since the last review, or one commit); a file
      viewed since gives way to the next one not viewed (the third part of #185)
- [x] Unchanged lines of a diff expand where they are folded, with the mouse or with Tab and Enter:
      both sides of the file are read on the first press, up to 512 KB each, at the commits the diff
      is between; what cannot be read is said, with GitHub as the place to see it (the second part
      of #185)

Left out: moving on by itself after an approval or a merge, keys for closing, drafts and deleting
the branch, a list of all shortcuts on `?`.

## Step 25 - Base branches and stacks

- [x] The base branch of an open pull request can be changed on its page, which first stops whatever
      was set to merge it into the old one (ADR 0035)
- [x] AI summaries are kept per base; an AI draft of a new pull request says when it was written for
      another base, and one still being written for it is not used
- [x] Try a change of base for real
- [x] An open pull request that goes into the branch of another can be stacked on it, from its page
      or while it is created (ADR 0036)
- [x] Stacks are shown: the position in lists, the whole stack on the pull request page
- [x] Try making a stack, and adding to one, for real
- [x] A stack can be taken apart from the page of a pull request in it (ADR 0036)
- [ ] Try taking a stack apart for real

## Review findings (2026-12-05)

From a code review that read only the step 1 code. All ten were checked against the current code
and still applied. Worst first. All ten fixed on 2026-12-05, each with a test that fails on the old
code; the refusal to start on a broken `config.json` was also tried for real.

Settings lost or server down:

- [x] `src/server/app.ts`, `PUT /api/config`: a body that is empty or not JSON is saved as an empty
      config and wipes the settings. Answer 400 unless the body is a JSON object. With a test.
- [x] `src/server/config.ts`, `loadConfig`: a `config.json` with a syntax error counts as empty, and
      the next change in the UI overwrites it. Refuse to start, naming the file and the error; only
      a missing file means defaults. With a test.
- [x] `src/server/board.ts`, `tick` and `setConfig`: a refresh that throws (for example a locked
      `cache.db`) is an unhandled rejection and exits the server. Catch and log, and let the remote
      run that follows a local scan still happen. With a test.

Stale or missing live data:

- [x] `src/server/board.ts`, `tick`: while a local scan is still running, the remote fetch starts
      with an empty or old repo list and then runs a second time. Treat remote as not due while
      local is busy or a chained remote run is waiting. With a test.
- [x] `src/server/app.ts`, `GET /api/events`: a browser that disconnects during the first write
      leaves a listener behind, so the board keeps polling with no page open. Register the abort
      handler before the first await. With a test.
- [x] `src/server/app.ts`, `GET /api/events`: an update that lands between sending the snapshot
      and subscribing is lost, and the page stays stale. Subscribe first, then send the snapshot.
      With a test.

Board behaviour:

- [x] `src/server/config.ts`, `normaliseConfig`, and `onPin` in `src/web/App.tsx`: the same
      workflow and branch can be pinned twice, and unpinning one removes both. Drop duplicate pins
      by id, and do not add a pin that is already there. With a test.
- [x] `src/shared/board.ts`, `buildRows`: a second clone of the same GitHub repo is left off the
      board, so its uncommitted or unpushed work is never shown. Merge its worktrees into the
      existing row, marked as another clone (ADR 0008). With a test.

Nits:

- [x] `src/web/api.ts`, `useSnapshot`: after an error response the event stream is closed for good
      and the page says "reconnecting" forever. When the stream is closed, open a new one after a
      delay.
- [x] `src/web/components/SettingsDialog.tsx`, "GitHub only": an entry that is not `owner/name`
      appears and then vanishes without a word. Accept a pasted GitHub address as well, and show an
      error for anything else. With a test for the parsing.

Review of steps 5 to 8 (2026-12-06), all fixed with a test that fails on the old code, except the
rendered view, which was checked in the browser:

- [x] Commits tab: picking a branch failed in every clone with a remote (`--not` after
      `--end-of-options` in the unpushed check)
- [x] New pull request: a branch whose upstream is the base branch (made from `origin/main`) could
      push into it. Refused now; a branch whose upstream has another name is pushed to it by name
- [x] Pull request pictures and rich files were cached for a day under an address without the
      head; the address carries the head sha now
- [x] Rendered views of uncommitted files did not update after another edit; read again when the
      window gets the focus back, as the text diff is
- [x] A search for a number that looks like a sha (a ticket id) failed; it searches the messages
      when no commit has that sha
- [x] Activity and "All branches" listed stash commits (`--all`); they read branches and remotes
- [x] The base branch picker read only the first 100 branches; up to a thousand now
- [x] Forgotten work showed hidden repos
- [x] Committing in two worktrees of one repo gave results that could not be told apart
- [x] Doc comments on the new exported components

Still to review:

- [ ] Run `/code-review` in the redpaw folder. The review above ran in a stale copy that held only
      step 1, so git writes, pull request actions, the test view, AI summaries and remote access
      have not been reviewed.

## Later

- [ ] A second CI provider, to prove the interface
- [x] Codex and Copilot as AI providers
- [ ] Issue-thread summaries (the cross-repo digest moved to step 7)
- [x] Full issue browser (step 9 follow-up), on the board's Issues tab: open and closed, filters by
      repo, label, assignee and author, search, paging, all from GitHub search (`is:issue`)
- [ ] Manually triggering workflows with inputs
- [ ] Issue templates in quick-create
- [ ] Multiple GitHub accounts
- [ ] Virtualised repo table, once someone has enough repos to need it

## Parked for discussion

- A simple account or relay so the phone can reach the server without Tailscale. Discussed on
  2026-12-05: not needed for the time being; redpaw stays self-hosted and uses Tailscale for
  access away from home (ADR 0012)
- Push notifications to a closed phone app

Both need a hosted component, which ADR 0002 rules out for now.

## Not planned

- Hosted service, paid tiers
- Native iOS and Android apps
- Forges other than GitHub
- Writing line comments on pull requests
- Local commit handling, left to GitHub Desktop or the terminal (decided 2026-12-06): deleting
  branches, discarding changes, undoing or amending commits, staging part of a file, tags, cloning,
  rebase, conflict resolution. Switching and creating branches came back in on 2026-12-07
  (ADR 0016), and pruning finished branches with their worktrees on 2026-12-08 (ADR 0018)
- Force-push
- Creating releases on GitHub; the release train in step 7 links to GitHub's own page. Pushing a
  release tag came back in on 2026-12-08 (ADR 0020); moving or deleting tags stays out
- Running tests from the dashboard
