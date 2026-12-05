# Saved CI logs

Real job logs from public repositories, downloaded on 2026-12-05 through the GitHub API and used by
`tests/testview.test.ts`. They are raw: timestamps and colour codes are still in them.

Each file is cut down to the failed step. Most lines of passing tests and of compiling are
left out (the first six are kept), so the totals in a log are larger than the number of test lines
around them. Nothing else was changed.

| File | Tool | Source |
| --- | --- | --- |
| `pytest.log` | pytest | https://github.com/encode/httpx/actions/runs/47524004352/job/145686318639 |
| `cargo-test.log` | cargo test | https://github.com/rust-lang/cargo/actions/runs/47530999097/job/145708009767 |
| `cargo-nextest.log` | cargo-nextest | https://github.com/tokio-rs/tokio/actions/runs/47347880024/job/145093287273 |
| `vitest.log` | vitest | https://github.com/vitest-dev/vitest/actions/runs/47092623911/job/144205509573 |
| `jest.log` | jest | https://github.com/webpack/webpack/actions/runs/47515528298/job/145660103148 |
| `jest-custom-reporter.log` | jest with the project's own reporter, which does not print `●` lines | https://github.com/babel/babel/actions/runs/47538988600/job/145732739303 |
