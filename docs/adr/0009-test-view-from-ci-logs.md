---
status: accepted
date: 2026-12-05
---

# The test view reads CI output in three layers and never runs tests

The test view exists to monitor what CI is doing and to restart it, not to run tests. It must work
for any language on day one without editing each repo's workflow, so it is built in layers:

1. **Generic, every repo.** Failed job, failed step, log tail with error lines highlighted, GitHub
   annotations, and an AI summary of the failure.
2. **Structured log parsers** behind a small plugin interface, one file per framework. First:
   pytest, `cargo test`, vitest and jest.
3. **JUnit XML artifacts** when a repo already uploads them, since every major framework can emit
   that format.

## Considered Options

- **Require JUnit XML uploads.** The cleanest data, but every repo would need a workflow change
  before the view shows anything.
- **Run tests locally from the dashboard.** A different product; rejected.

## Consequences

- Log parsers show failed test names and counts only. Passed tests and durations appear only when a
  job prints them or uploads JUnit XML, and there is no per-test history.
- Layer 1 means no language is ever unsupported, only less detailed.
