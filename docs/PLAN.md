# Plan

redpaw is a free, MIT-licensed, local-first dashboard for managing many git repos in one place.
The reasons behind the design are in [docs/adr](./adr). This file is the build order and the list of
what is deliberately left out.

Last updated: 2026-12-05.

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

- [ ] Look at the UI in a browser at desktop and phone width; nothing has been checked visually yet
- [ ] Try `npm run dev` (never run; the build and `npm start` have been)
- [ ] Add a LICENSE file with the copyright line
- [ ] `git init` and first commit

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

- [ ] Look at every new screen in a browser: commit dialog, bulk dialog, issue dialog, PR page
- [ ] Try each GitHub write once for real: rerun, cancel, create issue, comment, approve, request
      changes, merge. The tests only check the request that is sent, against a stub
- [ ] Try "open in" and "check out locally"; neither has been run
- [x] Diff viewer library: `@pierre/diffs`, with syntax highlighting and side-by-side (ADR 0010)
- [ ] Look at the new diff in a browser: colours against the dark theme, comments under lines,
      side-by-side on a narrow screen, a pull request with many files
- [x] Markdown renderer for descriptions and comments: `react-markdown` with `remark-gfm`
- [x] Mentions and issue references linked; pictures shown, uploads in private repos included
- [ ] Look at rendered markdown in a browser: lists, tables, code blocks, pictures, a long
      description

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

- [ ] Look at the run page, the summary panel and the AI settings in a browser; none has been seen
- [ ] Try Ollama for real. It is not installed on the development machine, so that provider has
      only run against a stubbed server
- [ ] Try a pull request summary for real; only the run summary has been through the `claude` CLI
- [ ] Try the run page on a run that is still in flight (polling, a job finishing while open)
- [ ] The cache gains a row per opened job and per summary and nothing removes them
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
- [ ] Look at the remote access dialog, the pairing screen and the alerts in a browser
- [ ] Browser notifications on phones need a service worker; today a phone only gets the count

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

Still to review:

- [ ] Run `/code-review` in the redpaw folder. The review above ran in a stale copy that held only
      step 1, so git writes, pull request actions, the test view, AI summaries and remote access
      have not been reviewed.

## Later

- [ ] Publish as one npm package with a single command (needs a server compile step, ADR 0003)
- [ ] A second CI provider, to prove the interface
- [ ] Codex and Copilot as AI providers
- [ ] Issue-thread summaries and a daily cross-repo digest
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
- Hunk staging, branch management, rebase, conflict resolution
- Force-push, discarding changes, deleting branches
- Running tests from the dashboard
