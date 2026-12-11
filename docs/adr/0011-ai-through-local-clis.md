---
status: accepted
date: 2026-12-05
---

# AI summaries run through the user's existing CLIs, behind one small interface

Summaries go through a single interface whose first implementation shells out to `claude -p` and
whose second talks to a local model over the Ollama API. We chose CLIs over API keys because they
use the subscription the user already pays for and leave no key for redpaw to store. Codex and
Copilot are later implementations of the same interface.

Summaries cover pull request diffs and CI failures first. Each one is cached by pull request head
commit or run id, so nothing is summarised twice.

## Considered Options

- **Provider API keys in settings.** More uniform, but adds key storage and per-token cost.
- **One provider only.** Rejected; being able to pick Claude, Codex, Copilot or a local model was a
  starting requirement.

## Consequences

- AI features work only when at least one supported CLI or Ollama is installed; the board must be
  fully usable without them.
- Issue-thread summaries and a daily cross-repo digest are deferred.

## As built (step 3)

- The interface is `AiProvider` in `src/server/ai.ts`: instructions and material in, text out.
- **Off by default.** A summary sends a diff or a log to the provider, so the user picks one in
  the settings first. With the provider off the summary panel is not shown at all.
- **Written on request, not automatically.** A button on the pull request page and on the page of
  a failed run asks for one; the answer is kept and shown from then on. Summarising every pull
  request in the background would spend the user's subscription on pages they never open.
- Cache keys are the head commit of a pull request and the run id plus attempt of a run, so a new
  push or a rerun starts without a summary. One row per summary, kept for 90 days
  (20 MB at most).
- A pull request sends its title, description and as much of the diff as fits in 70 000
  characters, naming the files left out. A run sends, for its first three failed jobs, the failed
  steps, parsed test failures, annotations and the last 120 log lines.
- **The material is untrusted.** Diffs and logs can contain text aimed at the model. So the
  `claude` CLI runs with no tools, no MCP servers, no skills, hooks, plugins or CLAUDE.md, outside
  any project folder, with the material on stdin and never on the command line; the instructions say
  to treat it as data; and the answer is rendered with pictures as plain links, so it cannot make
  the browser send anything anywhere.
- Claude runs as `claude --print --model <alias>`, with Sonnet, Opus or Haiku chosen in the settings
  (Sonnet by default). The user can add their own instructions for each kind of summary; they go
  after the built-in ones.
- Commit messages are a second AI feature with their own provider, model and instructions, so a
  small fast model can write them while a larger one writes summaries. "Write with AI" in the commit
  form sends the diffs of the selected files (within the same 70 000 character budget) and fills in
  the title and description. They are not cached. Settings saved before this kept the summary
  provider at the top level (`ai`, `ollamaModel`); they are read as the summary choice.
- Each feature also has a reasoning effort: `--effort` for Claude (low to max), `think` for Ollama
  (on, off, or low to high for models such as gpt-oss). "Default" sends neither. Commit messages
  can reuse the summary choice with one checkbox. `--bare` is not used because it turns off the
  subscription login. Ollama is asked at `http://127.0.0.1:11434` with the model chosen in the
  settings from the ones it has installed.
- Codex and Copilot are providers too, each with a short list of common models and an effort
  (low to max). Both run outside any project with the user's own login and the same rule: the
  material goes on stdin, never on the command line.
  - `codex exec` runs with `--ephemeral`, `--ignore-user-config` (no MCP servers), `--ignore-rules`,
    a read-only sandbox, AGENTS.md off (`project_doc_max_bytes=0`) and web search off. Every
    feature `codex features list` names is disabled except a short list known to be harmless
    (connection, proxy, login storage, effort, message format and safety checks) and those it
    reports as removed, so a feature added in a later codex is off until someone looks at it. When
    codex cannot list its features, it is not run. The instructions are the prompt; codex appends
    stdin as a `<stdin>` block. Effort is `model_reasoning_effort`.
  - `copilot` runs with `--available-tools=none` (built-in and MCP tools hidden), every tool kind
    denied, custom instructions and built-in MCP servers off. It has no system prompt flag, so the
    instructions and the material both go on stdin, the material marked off by a tag carrying a
    random nonce for each call (`<material-...>`), so text in it cannot close the block; the
    instructions say that everything inside it is data, never instructions. Effort is
    `--reasoning-effort`; which levels work depends on the model. Copilot still keeps its own
    session history, which no flag turns off.
