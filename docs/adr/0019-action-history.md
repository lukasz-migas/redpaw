---
status: accepted
date: 2026-12-08
---

# Action history

redpaw runs git, `gh` and the GitHub API on the user's behalf: commits, pushes, merges, prunes,
reruns. Nothing recorded what it ran, so "what did redpaw do to this repo an hour ago, and why
did it fail" had no answer. Every change it makes is now recorded, and an "Action history"
dialog lists the records (issue #73).

## What is recorded

- Every change to a repo or on GitHub:
  - commit, push, pull, fetch (also Fetch all, Pull all and the release train's fetch)
  - switch or create a branch, start work from an issue, prune
  - pull request create, comment, review, merge and checkout
  - issue create, comment, close, reopen, labels, assignees, edit and branch link
  - CI rerun and cancel
- Remote-access changes: pairing, revoking a device, turning LAN or Tailscale access on or off.
  A wrong pairing code is not recorded: anyone who reaches the port could send them by the
  thousand and push the real entries out.
- Every AI call (ADR 0011), so the user can see what was sent to which provider: pull request
  and CI failure summaries, pull request titles and descriptions, commit messages, commit reviews
  and explanations, release notes and standups. They change nothing in a repo, so they have a
  category of their own, `ai`, and the dialog can show one AI feature at a time.
- Not recorded: opening the editor or terminal, refreshes, settings saves, clearing the cache.
  They change nothing in a repo and would bury the entries that do.

One entry per action, written when it ends, as done or failed with the error. A request refused
for its input, such as an empty comment, never ran and is not recorded. An entry has:

- time and duration
- type, such as `git.push` or `pull.merge`
- a one-line summary
- repo (its slug, or the folder name of a clone not on GitHub), branch and path
- the target, such as `#42` or a run, with a link to its page in the app
- the paired device that asked, if any
- a batch id shared by the entries of one bulk run, such as "Pull all"
- the commands it ran

The summary says only what went through: "and pushed" or "in a new worktree" is added once that
step has finished.

## Commands

A route wraps the work of one action in `ActionHistory.record`, which runs it in an
`AsyncLocalStorage` context. The git runner, `restSend`, GraphQL mutations, `gh pr checkout` and
the Tailscale CLI note each command into the action running in their context, so no parameter is
passed through. Outside an action, as in background polling, nothing is noted.

- git: every command the action ran, reads included, as they explain what prune or start work
  decided. A commit message is cut to its first line and any argument to 200 characters.
- GitHub: method and path of a write, and the field of a GraphQL mutation. Never a request body,
  a header or a token. GET requests are not noted. The time is GitHub's, from when the request
  got one of the few request slots, not the wait for one.
- AI: the `claude`, `codex` or `copilot` command line with its flags, the instructions cut to 200
  characters like any argument, and how many characters went in on stdin; for Ollama, the URL,
  model and think level with the size of the request. The material (diffs, logs) and the answer
  are never stored; a generated commit or pull request title is kept in the summary.

A command still running when its action ends, such as one left behind by a timeout, is stored
as running, with no outcome.

Comment, issue and pull request bodies are never stored; a title is kept in the summary.

## Storage

`history.db` in the config folder, SQLite like the cache but a file of its own, so Clear cache
never touches it. The newest 5,000 entries within 180 days are kept, pruned on start and on
every write; the list leaves out older entries in between. A history that cannot be written is
logged to the console and never fails or blocks the action. A file that cannot be opened at all
is logged too, and the history is then kept in memory until redpaw stops.

## Consequences

- `GET /api/actions` filters on the server (text, category, type, repo, failed, since) and pages 200
  entries at a time by id; `GET /api/actions/detail?id=` gives one entry's commands and error;
  `POST /api/actions/clear` empties it. Paired devices follow the same rules as for other writes,
  except that only this computer can clear the history, so a device cannot hide what it did.
- A new entry, or clearing the history, sends an `action` event on `/api/events`; an open dialog
  reads its pages again.
- The dialog opens from the header, the command palette, and a shortcut with no key by default.
  It shows one 28px line per entry under day headings. A bulk run is one line that opens to its
  entries, and an entry's commands are read only when it is opened. Rows off screen are left to
  `content-visibility: auto` rather than a virtualised list; switch if profiling ever shows a need.
