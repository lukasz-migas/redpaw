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
