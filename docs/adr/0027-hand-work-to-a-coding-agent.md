---
status: accepted
date: 2026-12-11
---

# Hand a failure or an issue to a coding agent in a terminal

Fixing a failed run or an issue meant copying the failed steps, test names or issue text into a
coding agent by hand. "Hand to agent" on a failed run, a failed test or an issue now opens the
terminal in a worktree with `claude` or `codex` running and a prompt built from what redpaw
already has. redpaw still edits no files: like "Open in" (ADR 0007) it only starts a tool. This
amends ADR 0011, whose rules for untrusted material cover headless summaries, not an agent the
user watches.

## What is passed

- **A failed run:** the run's address, then the material of a run summary (ADR 0011): for its first
  three failed jobs, the failed steps, parsed test failures, annotations and the last 120 log
  lines.
- **A failed test:** the run's address, the test's name, message and where it was read from, and,
  for a test from a job log, that job's failed steps and the end of its log.
- **An issue:** its title, address, labels, body, and the title and address of each pull request
  linked to it. Comments are left out.

Each prompt starts with a short built-in instruction (find the cause or do the work in the current
worktree; do not push), then the user's own instructions for runs or for issues from the settings,
then the material in a block marked as data with a random tag, as `markedPrompt` does for Copilot.
The dialog shows the whole prompt and the user can change it before starting. A prompt is at most
100 000 bytes, below Linux's limit of 128 KiB for one argument; the material is cut to fit.

## How it is started

- redpaw writes the prompt to `prompt.txt` and a launcher script to `agent.command` in a new
  private folder under the system temp folder (`mkdtemp`, mode 0700; files 0600 and 0700). The
  script sets PATH to the server's own (the login shell's, ADR 0015), reads the prompt with
  `p="$(cat prompt.txt)"`, removes the folder, changes to the worktree, runs `claude -- "$p"` or
  `codex -- "$p"`, and then the user's shell, so the window stays useful when the agent exits.
  Without a prompt or the worktree it says why and does not start the agent; the folder is gone
  either way.
  The prompt never passes through shell quoting; every path in the script is one redpaw chose,
  single-quoted.
- macOS: Terminal and iTerm open the script with `open -a`; Ghostty gets it with
  `open -na Ghostty --args -e`. Warp cannot be given a command to run and is refused. Linux runs
  `x-terminal-emulator -e <script>`. The agent launcher requires a POSIX shell script, so it is
  currently available on macOS and Linux.
- The worktree must be on the board. The agent must answer `--version`. The terminal is one of the
  fixed ids; no command line comes from the request or the config file.
- No flags besides the prompt: the agent runs with the user's own configuration, model and
  permission mode. redpaw never passes `--dangerously-skip-permissions`, `--yolo`, `--full-auto`
  or anything like them.

## Where it is offered

- The run page of a completed run with a failed job, and each failed test the run page lists. The
  worktree on the run's branch is chosen; when there is none, any worktree of the repo can be
  picked, with a note that it is on another branch. No branch is checked out or made for a run.
- The issue page: a worktree with a branch linked to the issue is chosen; when there is none, the
  "Start work" dialog opens with "Then hand it to a coding agent" ticked (ADR 0017), and the hand-off
  dialog follows once the branch exists. That box is also in "Start work" itself.

## Consequences

- **Off by default.** A setting under AI, "Coding agent", turns it on, picks the default agent
  (Claude) and holds the user's instructions for runs and for issues. While it is off nothing is
  shown and the server refuses the request.
- An agent that is not installed is greyed out in the settings and the dialog.
- **The material is untrusted** and the agent has tools. What stands between them: the user reads
  and can edit the prompt first, the material is marked as data, and the agent asks before it acts
  as it normally would. An issue from a stranger deserves the same care as one pasted by hand.
- It follows "Open in" for remote devices: a device through Tailscale may start an agent on the
  server's machine; a read-only device on the local network may not.
- It is not recorded in the action history (ADR 0019), as opening the editor or terminal is not.
- redpaw removes the folder itself only when it never asked the terminal to open the script. Once
  `open` has run, the terminal may still run the script after an error or a timeout and needs the
  prompt; if it never does, the folder stays in the temp folder until the system clears it.
