import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AttemptJob, CiProvider } from "../src/server/ci.ts";
import { Cache } from "../src/server/config.ts";
import { cleanLog, logTail, stepLogs } from "../src/server/logs.ts";
import { parseTests } from "../src/server/parsers/index.ts";
import { parseJunit } from "../src/server/parsers/junit.ts";
import { compareAttempts, compareTests, jobReport, runReports } from "../src/server/testview.ts";
import { unzip } from "../src/server/zip.ts";
import type { JobReport, JobSummary, RunDetail, StepSummary, TestChange, TestReport } from "../src/shared/types.ts";

// real job logs, see tests/fixtures/logs/README.md
const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const log = (name: string): string[] => cleanLog(fixture(`logs/${name}.log`));

describe("cleanLog and logTail", () => {
  it("strips timestamps and colour codes", () => {
    const lines = cleanLog(
      "﻿2026-12-05T13:15:25.1857393Z \x1b[31;1mFAILED\x1b[0m tests/a.py\r\n2026-12-05T13:15:26.0000000Z ",
    );
    expect(lines).toEqual(["FAILED tests/a.py", ""]);
    expect(log("vitest").some((line) => /\x1b|^\d{4}-\d\d-\d\dT/.test(line))).toBe(false);
  });

  it("ends at the failed step and marks the lines of the failure", () => {
    const tail = logTail(log("pytest"));
    expect(tail.at(-1)).toEqual({ text: "Process completed with exit code 1.", error: true });
    expect(tail.some((line) => line.text.startsWith("Post job cleanup"))).toBe(false);
    expect(tail.some((line) => line.text.includes("##["))).toBe(false);
    const errors = tail.filter((line) => line.error).map((line) => line.text);
    expect(errors).toContain("E           RuntimeError: The request instance has not been set on this response.");
    expect(errors.some((text) => text.includes("1 failed, 1419 passed"))).toBe(true);
  });

  it("keeps the last lines only, and does not call a count of zero an error", () => {
    const lines = [...Array.from({ length: 300 }, (_, index) => `line ${index}`), "##[group]Run tests", "##[endgroup]"];
    lines.push("test result: ok. 3 passed; 0 failed; 0 ignored", "no errors found", "error: linking failed");
    const tail = logTail(lines, 5);
    expect(tail).toEqual([
      { text: "Run tests", error: false },
      { text: "test result: ok. 3 passed; 0 failed; 0 ignored", error: false },
      { text: "no errors found", error: false },
      { text: "error: linking failed", error: true },
    ]);
    expect(logTail([])).toEqual([]);
  });
});

describe("stepLogs", () => {
  const step = (number: number, startedAt: string | null): StepSummary => ({
    number,
    name: `step ${number}`,
    status: "completed",
    conclusion: "success",
    startedAt,
    completedAt: null,
  });
  const texts = (logs: ReturnType<typeof stepLogs>) =>
    Object.fromEntries(logs.map((log) => [log.number, log.lines.map((line) => line.text)]));

  it("gives each line to the step that had started when it was written", () => {
    const raw = [
      "\uFEFF2026-12-05T13:15:20.1000000Z Current runner version",
      "2026-12-05T13:15:24.9000000Z ##[group]Run actions/checkout@v6",
      "2026-12-05T13:15:24.9500000Z ##[endgroup]",
      "2026-12-05T13:15:30.0000000Z ##[group]Run pytest",
      "\u001b[31mcontinued without a time\u001b[0m",
      "2026-12-05T13:15:31.5000000Z ##[error]Process completed with exit code 1.",
      "",
    ].join("\n");
    const logs = stepLogs(raw, [
      step(1, "2026-12-05T13:15:20Z"),
      step(2, "2026-12-05T13:15:24Z"),
      step(3, "2026-12-05T13:15:30Z"),
      step(4, null),
    ]);
    expect(texts(logs)).toEqual({
      1: ["Current runner version"],
      2: ["Run actions/checkout@v6"],
      3: ["Run pytest", "continued without a time", "Process completed with exit code 1."],
    });
    expect(logs.find((log) => log.number === 3)?.lines.at(-1)?.error).toBe(true);
  });

  it("cuts at the line that starts a step, not at the whole second it started in", () => {
    const raw = [
      "2026-12-05T13:15:20.1000000Z ##[group]Run make build",
      "2026-12-05T13:15:30.2000000Z build finished",
      "2026-12-05T13:15:30.6000000Z ##[group]Run ./composite",
      "2026-12-05T13:15:30.7000000Z ##[group]Run inner script",
      "2026-12-05T13:15:31.0000000Z inner output",
      "2026-12-05T13:15:39.9000000Z Post job cleanup.",
      "2026-12-05T13:15:40.1000000Z cleaned",
    ].join("\n");
    const logs = stepLogs(raw, [
      step(1, "2026-12-05T13:15:20Z"),
      step(2, "2026-12-05T13:15:30Z"),
      // a start time rounded up past its first line
      step(3, "2026-12-05T13:15:40Z"),
    ]);
    expect(texts(logs)).toEqual({
      1: ["Run make build", "build finished"],
      2: ["Run ./composite", "Run inner script", "inner output"],
      3: ["Post job cleanup.", "cleaned"],
    });
  });

  it("gives no lines to a skipped step", () => {
    const raw = ["2026-12-05T13:15:20.1000000Z ##[group]Run one", "2026-12-05T13:15:21.5000000Z ##[group]Run two"].join(
      "\n",
    );
    const skipped = { ...step(2, "2026-12-05T13:15:21Z"), conclusion: "skipped" as const };
    const logs = stepLogs(raw, [step(1, "2026-12-05T13:15:20Z"), skipped, step(3, "2026-12-05T13:15:21Z")]);
    expect(texts(logs)).toEqual({ 1: ["Run one"], 3: ["Run two"] });
  });

  it("keeps the end of a long step and counts what it left out", () => {
    const raw = Array.from({ length: 1200 }, (_, i) => `2026-12-05T13:15:20.0000000Z line ${i}`).join("\n");
    const [log] = stepLogs(raw, [step(1, "2026-12-05T13:15:20Z")]);
    expect(log?.omitted).toBe(200);
    expect(log?.lines[0]?.text).toBe("line 200");
  });

  it("splits nothing when no step has a start time", () => {
    expect(stepLogs("2026-12-05T13:15:20.0000000Z x", [step(1, null)])).toEqual([]);
  });
});

describe("log parsers on saved CI logs", () => {
  it("reads pytest, taking the test name from the traceback when the summary does not list it", () => {
    expect(parseTests(log("pytest"))).toEqual([
      {
        source: "pytest",
        passed: 1419,
        failed: 1,
        skipped: 1,
        failures: [
          {
            name: "test_digest_auth_case_insensitive_params",
            message: "RuntimeError: The request instance has not been set on this response.",
          },
        ],
      },
    ]);
  });

  it("reads pytest's short summary, and counts errors as failures", () => {
    const [report] = parseTests([
      "=========================== short test summary info ============================",
      'FAILED tests/test_sample.py::test_compares - AssertionError: quotes " and <ta...',
      "ERROR tests/test_sample.py::test_errors - RuntimeError: fixture broke",
      "============== 2 failed, 2 passed, 1 skipped, 1 error in 0.02s ===============",
    ]);
    expect(report).toMatchObject({ passed: 2, failed: 3, skipped: 1 });
    expect(report?.failures.map((failure) => failure.name)).toEqual([
      "tests/test_sample.py::test_compares",
      "tests/test_sample.py::test_errors",
    ]);
  });

  it("reads cargo test, adding up its test binaries", () => {
    const [report, ...others] = parseTests(log("cargo-test"));
    expect(others).toEqual([]);
    // three binaries ran in the step: 192 + 0 + 4448 passed, 0 + 9 + 16 ignored
    expect(report).toMatchObject({ source: "cargo test", passed: 4640, failed: 7, skipped: 25 });
    expect(report?.failures).toHaveLength(7);
    expect(report?.failures[1]).toEqual({
      name: "git_sha256::sha256_basic",
      message: "tests/testsuite/git_sha256.rs:268:10: ---- expected: tests/testsuite/git_sha256.rs:260:27",
    });
  });

  it("reads cargo-nextest without counting the output of its failed tests twice", () => {
    const [report, ...others] = parseTests(log("cargo-nextest"));
    expect(others).toEqual([]);
    expect(report).toMatchObject({ source: "cargo nextest", passed: 1207, failed: 3, skipped: 12 });
    expect(report?.failures).toEqual(
      ["acquire_drop", "add_permits", "rwlock_write_drop"].map((start) => ({
        name: expect.stringMatching(new RegExp(`^tokio::sync_semaphore ${start}_recovers_`)),
        message: expect.stringMatching(/^tokio\/tests\/sync_semaphore\.rs:\d+:13: waker panic$/),
      })),
    );
  });

  it("reads vitest", () => {
    expect(parseTests(log("vitest"))).toEqual([
      {
        source: "vitest",
        passed: 1855,
        failed: 1,
        skipped: 99,
        failures: [
          {
            name: "main test/config/deps-optimizer.test.ts:59 > optimizer preserves export * from deps with CJS main and ESM module field",
            message:
              "Error: Snapshot `optimizer preserves export * from deps with CJS main and ESM module field 1` mismatched",
          },
        ],
      },
    ]);
  });

  it("reads jest, listing each failed test once", () => {
    const [report, ...others] = parseTests(log("jest"));
    expect(others).toEqual([]);
    expect(report).toMatchObject({ source: "jest", passed: 47419, failed: 2, skipped: 26 });
    expect(report?.failures.map((failure) => failure.name)).toEqual([
      "ConfigCacheTestCases › loader-threads › error-message › error-message should pre-compile to fill disk cache (2nd)",
      "ConfigCacheTestCases › loader-threads › error-message › error-message should compile",
    ]);
  });

  it("falls back to the failed files when a jest reporter does not print test names", () => {
    expect(parseTests(log("jest-custom-reporter"))).toEqual([
      {
        source: "jest",
        passed: 61626,
        failed: 1,
        skipped: 28,
        failures: [
          {
            name: "packages/babel-helper-fixtures/test/index.js",
            message: "task files > reads the files that are in the task directory",
          },
        ],
      },
    ]);
  });

  it("finds nothing in a log without tests", () => {
    expect(
      parseTests(["Run npm run build", "error TS2322: Type 'string' is not assignable", "Tests are fine"]),
    ).toEqual([]);
  });
});

describe("JUnit reports", () => {
  // written by pytest 9 for a small sample; only the local path and host name were replaced
  const xml = fixture("junit/pytest.xml");

  it("reads test cases, failures, errors and skips", () => {
    const report = parseJunit(xml, "results/pytest.xml");
    expect(report).toMatchObject({ source: "results/pytest.xml", passed: 2, failed: 3, skipped: 1 });
    expect(report?.failures).toEqual([
      { name: "tests.test_sample::test_compares", message: 'AssertionError: quotes " and <tags> & more' },
      { name: "tests.test_sample::test_errors", message: 'failed on setup with "RuntimeError: fixture broke"' },
      { name: "tests.test_sample.TestGroup::test_param[2]", message: "assert 2 < 2" },
    ]);
  });

  it("takes the message from the text when there is no attribute, and survives odd markup", () => {
    const report = parseJunit(
      `<testsuite><testcase name='a > b' classname="s"><failure><![CDATA[\n expected <1>\n got 2]]></failure></testcase>
       <testcase name="c"/><testcase name="d"><system-out>fine</system-out></testcase></testsuite>`,
      "x",
    );
    expect(report).toEqual({
      source: "x",
      passed: 2,
      failed: 1,
      skipped: 0,
      failures: [{ name: "s::a > b", message: "expected <1>" }],
    });
    expect(parseJunit("<coverage/>", "x")).toBeNull();
  });
});

describe("unzip", () => {
  // made with the zip tool: reports/pytest.xml and coverage.xml deflated or stored, notes.txt stored
  const zip = readFileSync(new URL("./fixtures/junit/artifact.zip", import.meta.url));

  it("unpacks the wanted files, deflated or stored", () => {
    const xml = unzip(zip, (name) => name.endsWith(".xml"), 1_000_000, 10);
    expect(xml.map((entry) => entry.name)).toEqual(["reports/pytest.xml", "coverage.xml"]);
    expect(xml[0]?.data.toString("utf8")).toBe(fixture("junit/pytest.xml"));
    expect(unzip(zip, (name) => name === "notes.txt", 1_000, 10)[0]?.data.toString("utf8")).toBe(
      "plain notes, stored without compression\n",
    );
  });

  it("respects the limits and refuses what is not a zip", () => {
    expect(unzip(zip, () => true, 1_000, 10).map((entry) => entry.name)).toEqual(["coverage.xml", "notes.txt"]);
    expect(unzip(zip, () => true, 1_000_000, 1)).toHaveLength(1);
    expect(() => unzip(Buffer.from("not a zip file at all, just text"), () => true, 1_000, 10)).toThrow(
      "invalid zip data",
    );
  });

  it("does not unpack more than a file claims to hold", () => {
    // understate the size of reports/pytest.xml in the directory, as a zip bomb would;
    // the last copy of the name is the one in the directory, 46 bytes into its entry
    const lying = Buffer.from(zip);
    lying.writeUInt32LE(100, lying.lastIndexOf("reports/pytest.xml") - 46 + 24);
    let unpacked: number;
    try {
      unpacked = unzip(lying, (name) => name === "reports/pytest.xml", 1_000, 10)[0]?.data.length ?? -1;
    } catch {
      unpacked = 0;
    }
    expect(unpacked).toBeGreaterThanOrEqual(0);
    expect(unpacked).toBeLessThanOrEqual(100);
  });
});

describe("job and run reports", () => {
  const job: JobSummary = {
    id: 7,
    name: "tests",
    status: "completed",
    conclusion: "failure",
    url: "https://github.com/o/r/actions/runs/1/job/7",
    steps: [
      { number: 1, name: "Run tests", status: "completed", conclusion: "failure", startedAt: null, completedAt: null },
    ],
  };
  const stub = (overrides: Partial<CiProvider>): { ci: CiProvider; calls: string[] } => {
    const calls: string[] = [];
    const never = async (): Promise<never> => {
      throw new Error("not expected");
    };
    const ci: CiProvider = {
      listWorkflows: never,
      planDispatch: never,
      dispatch: never,
      listRuns: never,
      listRepoRuns: never,
      tagRuns: never,
      commitFailures: never,
      getRun: never,
      rerun: never,
      rerunJob: never,
      cancel: never,
      getJob: async () => job,
      attemptJobs: never,
      jobLog: async () => fixture("logs/pytest.log"),
      annotations: async () => [{ level: "failure", title: null, message: "exit code 1", path: ".github", line: 1 }],
      reportFiles: async () => [],
      ...overrides,
    };
    for (const name of Object.keys(ci) as (keyof CiProvider)[]) {
      const original = ci[name] as (...args: unknown[]) => Promise<unknown>;
      (ci as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        calls.push(name);
        return original(...args);
      };
    }
    return { ci, calls };
  };

  it("puts log tail, annotations and parsed tests together, and reads a finished job only once", async () => {
    const { ci, calls } = stub({});
    const cache = new Cache(":memory:");
    const report = await jobReport(ci, cache, "O/R", 7);
    expect(report.job).toEqual(job);
    expect(report.logError).toBeNull();
    expect(report.log.at(-1)?.text).toBe("Process completed with exit code 1.");
    expect(report.annotations).toHaveLength(1);
    expect(report.tests).toMatchObject([{ source: "pytest", failed: 1 }]);
    expect(await jobReport(ci, cache, "o/r", 7)).toEqual(report);
    expect(calls).toEqual(["getJob", "jobLog", "annotations"]);
  });

  it("reads the log of a job in flight every time without keeping it, and says why a log is missing", async () => {
    const cache = new Cache(":memory:");
    const inFlight = { ...job, status: "in_progress", conclusion: null };
    const running = stub({
      getJob: async () => ({
        ...inFlight,
        steps: [
          { ...inFlight.steps[0], status: "in_progress", startedAt: "2026-12-05T13:15:20Z" },
        ] as JobSummary["steps"],
      }),
      jobLog: async () => "2026-12-05T13:15:21.0000000Z collecting tests",
    });
    const live = await jobReport(running.ci, cache, "o/r", 7);
    expect(live).toMatchObject({ tests: [], annotations: [], logError: null });
    expect(live.steps).toEqual([{ number: 1, lines: [{ text: "collecting tests", error: false }], omitted: 0 }]);
    await jobReport(running.ci, cache, "o/r", 7);
    expect(running.calls).toEqual(["getJob", "jobLog", "getJob", "jobLog"]);

    const queued = stub({ getJob: async () => ({ ...inFlight, status: "queued" }) });
    expect(await jobReport(queued.ci, cache, "o/r", 7)).toMatchObject({ log: [], steps: [], logError: null });
    expect(queued.calls).toEqual(["getJob"]);

    const refused = stub({
      getJob: async () => inFlight,
      jobLog: async () => {
        throw new Error("GitHub responded 404 Not Found");
      },
    });
    expect(await jobReport(refused.ci, cache, "o/r", 7)).toMatchObject({ logError: "GitHub responded 404 Not Found" });

    const gone = stub({
      jobLog: async () => {
        throw new Error("GitHub responded 410 Gone");
      },
    });
    expect(await jobReport(gone.ci, cache, "o/r", 7)).toMatchObject({ log: [], logError: "GitHub responded 410 Gone" });
    await jobReport(gone.ci, cache, "o/r", 7);
    expect(gone.calls.filter((name) => name === "getJob")).toHaveLength(2); // a failed read is tried again
  });

  /** A run at its second attempt, as `getRun` answers. */
  const runAt = (status: "completed" | "in_progress"): RunDetail =>
    ({
      slug: "o/r",
      workflowName: "CI",
      branch: "main",
      attempt: 2,
      run: { status },
      jobs: [],
    }) as unknown as RunDetail;

  it("reads report files once per finished attempt of a run", async () => {
    let status: "completed" | "in_progress" = "in_progress";
    const { ci, calls } = stub({
      getRun: async () => runAt(status),
      reportFiles: async () => [
        { name: "results/pytest.xml", text: fixture("junit/pytest.xml") },
        { name: "results/coverage.xml", text: "<coverage/>" },
      ],
    });
    const cache = new Cache(":memory:");
    const reads = () => calls.filter((name) => name === "reportFiles").length;
    // a run that is still going is read again: it has not stored all its files yet
    const reports = await runReports(ci, cache, "o/r", 1, 2);
    expect(reports).toMatchObject([{ source: "results/pytest.xml", failed: 3 }]);
    await runReports(ci, cache, "o/r", 1, 2);
    expect(reads()).toBe(2);
    status = "completed";
    // the files GitHub lists are the newest attempt's, so they are not kept as an earlier one's
    await runReports(ci, cache, "o/r", 1, 1);
    await runReports(ci, cache, "o/r", 1, 1);
    expect(reads()).toBe(4);
    expect(await runReports(ci, cache, "o/r", 1, 2)).toEqual(reports);
    expect(await runReports(ci, cache, "o/r", 1, 2)).toEqual(reports);
    expect(reads()).toBe(5);
  });
});

describe("comparing attempts", () => {
  const step = (number: number, name: string, conclusion: string): StepSummary => ({
    number,
    name,
    status: "completed",
    conclusion,
    startedAt: null,
    completedAt: null,
  });
  /** A finished job; its "Run tests" step fails when the job does. */
  const job = (id: number, name: string, conclusion: string, ranIn: number): AttemptJob => ({
    id,
    name,
    status: "completed",
    conclusion,
    url: `https://github.com/o/r/actions/runs/1/job/${id}`,
    steps: [step(1, "Set up job", "success"), step(2, "Run tests", conclusion === "failure" ? "failure" : "success")],
    ranIn,
  });
  /** pytest results: `passed` passing tests, one skipped, and the named failures. */
  const pytest = (passed: number | null, ...failed: string[]): TestReport => ({
    source: "pytest",
    passed,
    failed: failed.length,
    skipped: 1,
    failures: failed.map((name) => ({ name, message: `${name} broke` })),
  });
  const report = (of: JobSummary, ...tests: TestReport[]): JobReport => ({
    job: of,
    log: [],
    steps: [],
    logError: null,
    annotations: [],
    tests,
  });
  const byId = (...reports: JobReport[]) => new Map(reports.map((entry) => [entry.job.id, entry]));
  const kinds = (changes: TestChange[]) => changes.map((change) => [change.kind, change.name, change.reason]);

  it("sorts tests of a full rerun into new, still failing and recovered, linked to job and step", () => {
    const before = job(1, "tests", "failure", 1);
    const after = job(2, "tests", "failure", 2);
    const changes = compareTests(
      2,
      [before],
      [after],
      byId(report(before, pytest(8, "a", "b")), report(after, pytest(8, "b", "c"))),
    );
    expect(kinds(changes)).toEqual([
      ["recovered", "a", null],
      ["still", "b", null],
      ["new", "c", null],
    ]);
    expect(changes.find((change) => change.name === "c")).toMatchObject({
      source: "pytest",
      message: "c broke",
      job: { id: 2, name: "tests", url: after.url, step: { number: 2, name: "Run tests" } },
      previousJob: { id: 1, step: { number: 2, name: "Run tests" } },
    });
  });

  it("counts a rerun of failed jobs only for the jobs that ran again", () => {
    const lint = job(10, "lint", "success", 1);
    // passed, but with a failing test it was told to ignore
    const lenient = job(11, "lenient", "success", 1);
    const failedTests = job(12, "tests", "failure", 1);
    const rerunTests = job(13, "tests", "success", 2);
    const changes = compareTests(
      2,
      [lint, lenient, failedTests],
      // GitHub lists the jobs it carried over under the new attempt with their old id and attempt
      [lint, lenient, rerunTests],
      byId(
        report(lint),
        report(lenient, pytest(5, "flaky")),
        report(failedTests, pytest(9, "a")),
        report(rerunTests, pytest(10)),
      ),
    );
    expect(kinds(changes)).toEqual([
      ["unknown", "flaky", "the job was not run again in attempt 2"],
      ["recovered", "a", null],
    ]);
    // the passing job points at the step that failed before
    expect(changes[1]).toMatchObject({ job: { id: 13, step: { number: 2, name: "Run tests" } } });
  });

  it("tells a carried over job by its id even when it claims the later attempt", () => {
    const lenient = job(11, "lenient", "success", 1);
    const changes = compareTests(2, [lenient], [{ ...lenient, ranIn: 2 }], byId(report(lenient, pytest(5, "flaky"))));
    expect(kinds(changes)).toEqual([["unknown", "flaky", "the job was not run again in attempt 2"]]);
  });

  it("never calls a test recovered when the later attempt has no result for it", () => {
    const before = job(1, "tests", "failure", 1);
    const after = job(2, "tests", "success", 2);
    const reason = (...reports: JobReport[]) =>
      compareTests(2, [before], [after], byId(report(before, pytest(9, "a")), ...reports))[0]?.reason;
    expect(reason()).toBe("the log of attempt 2 could not be read");
    expect(reason({ ...report(after), logError: "GitHub responded 410 Gone" })).toBe(
      "the log of attempt 2 could not be read: GitHub responded 410 Gone",
    );
    const cargo: TestReport = { source: "cargo test", passed: 3, failed: 0, skipped: 0, failures: [] };
    expect(reason(report(after, cargo))).toBe("no pytest results in the log of attempt 2");
    // the tool stopped at its first failure (pytest -x), so "a" may not have run
    expect(reason(report(after, pytest(2, "z")))).toBe("fewer tests ran in attempt 2 (4, against 11)");
    expect(reason(report(after, { ...pytest(10, "z"), failed: 2 }))).toBe("the log of attempt 2 names 1 of 2 failures");
    expect(reason(report(after, pytest(null)))).toBe("the pytest totals do not say how many tests passed");
    expect(reason(report(after, pytest(10)))).toBeNull();

    const running = compareTests(
      2,
      [before],
      [{ ...after, status: "in_progress", conclusion: null }],
      byId(report(before, pytest(9, "a"))),
    );
    expect(kinds(running)).toEqual([["unknown", "a", "the job has not finished in attempt 2"]]);
    const ended = (conclusion: string) =>
      compareTests(2, [before], [{ ...after, conclusion }], byId(report(before, pytest(9, "a"))))[0]?.reason;
    expect(ended("skipped")).toBe("the job was skipped in attempt 2");
    expect(ended("cancelled")).toBe("the job was cancelled in attempt 2");
    const gone = compareTests(2, [before], [], byId(report(before, pytest(9, "a"))));
    expect(kinds(gone)).toEqual([["unknown", "a", "no job of this name in attempt 2"]]);
    expect(gone[0]).toMatchObject({ job: null, previousJob: { id: 1 } });
  });

  it("calls a test new only when the earlier attempt shows it passing", () => {
    const before = job(1, "tests", "success", 1);
    const after = job(2, "tests", "failure", 2);
    const compare = (...reports: JobReport[]) =>
      kinds(compareTests(2, [before], [after], byId(report(after, pytest(9, "a")), ...reports)));
    expect(compare(report(before, pytest(10)))).toEqual([["new", "a", null]]);
    expect(compare()).toEqual([["unknown", "a", "the log of attempt 1 could not be read"]]);
    expect(compare(report(before, pytest(5)))).toEqual([
      ["unknown", "a", "fewer tests ran in attempt 1 (6, against 11)"],
    ]);
    expect(kinds(compareTests(2, [], [after], byId(report(after, pytest(9, "a")))))).toEqual([
      ["unknown", "a", "no job of this name in attempt 1"],
    ]);
  });

  it("keeps the same test in different jobs apart", () => {
    const old = [job(1, "tests (3.12)", "failure", 1), job(2, "tests (3.13)", "failure", 1)] as const;
    const now = [job(3, "tests (3.12)", "success", 2), job(4, "tests (3.13)", "failure", 2)] as const;
    const changes = compareTests(
      2,
      [...old],
      [...now],
      byId(
        report(old[0], pytest(9, "a")),
        report(old[1], pytest(9, "a")),
        report(now[0], pytest(10)),
        report(now[1], pytest(9, "a")),
      ),
    );
    expect(changes.map((change) => [change.kind, change.job?.name])).toEqual([
      ["recovered", "tests (3.12)"],
      ["still", "tests (3.13)"],
    ]);
  });

  it("pairs jobs that share a name by id when carried over, else by their order", () => {
    // a reusable workflow called twice: both callers name their job "tests"
    const first = job(1, "tests", "failure", 1);
    const second = job(2, "tests", "success", 1);
    const rerun = job(5, "tests", "success", 2);
    const failedOnly = compareTests(
      2,
      [first, second],
      // the carried over job is listed first, yet the rerun one stands for the first job
      [second, rerun],
      byId(report(first, pytest(9, "a")), report(second, pytest(5, "lenient")), report(rerun, pytest(10))),
    );
    expect(failedOnly.map((change) => [change.kind, change.name, change.job?.id, change.previousJob?.id])).toEqual([
      ["unknown", "lenient", 2, 2],
      ["recovered", "a", 5, 1],
    ]);

    const old = [job(1, "tests", "failure", 1), job(2, "tests", "failure", 1)] as const;
    const now = [job(4, "tests", "failure", 2), job(3, "tests", "success", 2)] as const;
    const full = compareTests(
      2,
      [...old],
      [...now],
      byId(
        report(old[0], pytest(9, "a")),
        report(old[1], pytest(9, "b")),
        report(now[0], pytest(9, "b")),
        report(now[1], pytest(10)),
      ),
    );
    // none of either is dropped, and each pairs with the job created in the same place
    expect(full.map((change) => [change.kind, change.name, change.job?.id, change.previousJob?.id])).toEqual([
      ["recovered", "a", 3, 1],
      ["still", "b", 4, 2],
    ]);
    const fewer = compareTests(
      2,
      [...old],
      [now[1]],
      byId(report(old[0], pytest(9, "a")), report(old[1], pytest(9, "b")), report(now[1], pytest(10))),
    );
    expect(kinds(fewer)).toEqual([
      ["recovered", "a", null],
      ["unknown", "b", "no job of this name in attempt 2"],
    ]);
  });

  it("reads the logs of jobs that did not pass in either attempt, and of their namesakes", async () => {
    const lint = job(10, "lint", "success", 1);
    const jobs = [
      lint,
      job(11, "tests", "failure", 1),
      job(12, "tests", "failure", 2),
      job(13, "docs", "success", 1),
      job(14, "docs", "failure", 2),
    ];
    const logs: Record<number, string> = {
      11: "FAILED tests/a.py::test_a - boom\nFAILED tests/a.py::test_b - boom\n=== 2 failed, 8 passed in 1.00s ===",
      12: "FAILED tests/a.py::test_b - boom again\n=== 1 failed, 9 passed in 1.00s ===",
      13: "=== 4 passed in 1.00s ===",
      14: "FAILED tests/d.py::test_d - broken link\n=== 1 failed, 3 passed in 1.00s ===",
    };
    const read: number[] = [];
    const ci = {
      attemptJobs: async (_slug: string, _runId: number, attempt: number) =>
        jobs.filter((entry) => entry === lint || entry.ranIn === attempt),
      // the jobs of an attempt are known already, so they are not asked for again
      getJob: async () => {
        throw new Error("not expected");
      },
      jobLog: async (_slug: string, id: number) => {
        read.push(id);
        return logs[id] ?? "";
      },
      annotations: async () => [],
    } as unknown as CiProvider;
    const cache = new Cache(":memory:");
    const comparison = await compareAttempts(ci, cache, "o/r", 1, 2);
    expect(read.sort()).toEqual([11, 12, 13, 14]);
    expect(comparison).toMatchObject({ attempt: 2, previous: 1 });
    expect(comparison.tests.map((change) => [change.kind, change.name, change.message])).toEqual([
      ["recovered", "tests/a.py::test_a", "boom"],
      ["still", "tests/a.py::test_b", "boom again"],
      ["new", "tests/d.py::test_d", "broken link"],
    ]);
    // the report kept for the run page holds the job as a job summary, without the attempt
    expect((await jobReport(ci, cache, "o/r", 12)).job).not.toHaveProperty("ranIn");
  });

  it("reads a few logs at a time", async () => {
    const jobs = Array.from({ length: 10 }, (_, index) => job(index + 1, `tests ${index}`, "failure", 2));
    let reading = 0;
    let most = 0;
    const ci = {
      attemptJobs: async (_slug: string, _runId: number, attempt: number) => (attempt === 2 ? jobs : []),
      jobLog: async () => {
        reading += 1;
        most = Math.max(most, reading);
        await new Promise((resolve) => setTimeout(resolve, 1));
        reading -= 1;
        return "";
      },
      annotations: async () => [],
    } as unknown as CiProvider;
    await compareAttempts(ci, new Cache(":memory:"), "o/r", 1, 2);
    expect(most).toBe(4);
  });
});
