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

## As built (step 3)

- The view is the run page, `#/run/owner/name/<run id>`, reached from a pinned workflow and from
  the checks of a pull request. Each finished job shows its steps, the parsed results, its
  annotations and the last 200 log lines up to the first failed step.
- Only the last 2 MB of a log are downloaded. A finished job is read once and its report is kept
  in the cache, one row per job that was opened, for 14 days (100 MB at most; see `Cache` in
  `src/server/config.ts`).
- A parser is a file in `src/server/parsers` exporting a `LogParser`, listed in `index.ts`. Each
  one keys on the totals line its tool prints, so a log can yield several reports. The cargo parser
  also reads cargo-nextest. Every parser is tested against a real CI log saved in
  `tests/fixtures/logs`.
- Artifact zip files are unpacked with `fflate` and JUnit XML is parsed with `fast-xml-parser`,
  behind `zip.ts` and `parsers/junit.ts`. Both started as small readers of our own; the libraries
  replaced them on 2026-12-05 to cover zip64 and XML that a regex reader would trip on. Only
  `<testcase>` with `<failure>`, `<error>` and `<skipped>` is read, in suites nested to any depth.
  A report that is not readable XML is left out; an encrypted zip is not supported.
- To keep a page load cheap, reports are looked for only in artifacts whose name contains test,
  junit, xunit, report or result, that are under 20 MB, and in at most five of them per run.

## Comparing attempts (2026-12-08, #44)

- A rerun's run page sets the failed tests of the attempt on show (the latest one, N) against
  attempt N-1, never an older one. A carried over job is matched by its id, other jobs by name,
  and jobs that share a name by their order of id, as GitHub creates them in the same order on
  every attempt. Tests are matched by tool and name within a job.
- The data is the job logs (layer 2), read for every job that did not pass in either attempt and
  for its namesake in the other one. JUnit reports are left out: they belong to the run, not a job,
  and a rerun replaces them, so they cannot tell a job that ran again from one carried over.
- A test failing in both attempts is still failing. One failing only in N is newly failing, and
  one failing only in N-1 passed on rerun, but only when the other attempt shows it passing: its
  job ran in that attempt and finished, the same tool printed its totals there and named every
  failure, and counted at least as many tests as in the failing attempt, so it did not stop early
  (pytest -x, a cargo test binary that failed first) or run fewer tests. Anything else is "not run
  or unknown", with the reason.
- On a rerun of failed jobs GitHub lists the jobs that passed before under the new attempt with
  their old id and `run_attempt`. Such a job did not run in N, so its tests are never counted as
  passing there. Attempt N-1 counts with the jobs it carried over itself, as that is how it ended.
- Log parsers print failed tests only, so "passed" is read from a complete run of the same tool on
  the same commit that does not list the test. A test skipped in the passing attempt is still
  counted as passed, since the totals do not name skipped tests.
