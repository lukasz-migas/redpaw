/** What the run page shows about a job and a run beyond their status (ADR 0009). */

import type {
  AttemptComparison,
  AttemptJobRef,
  JobReport,
  JobSummary,
  TestChange,
  TestReport,
} from "../shared/types.ts";
import type { AttemptJob, CiProvider } from "./ci.ts";
import type { Cache } from "./config.ts";
import { cleanLog, logTail, stepLogs } from "./logs.ts";
import { parseTests } from "./parsers/index.ts";
import { parseJunit } from "./parsers/junit.ts";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Log tail, annotations and parsed test results of one job. A finished job never changes (a rerun
 * makes a new job), so its report is kept in the cache once the log could be read. A job in
 * progress gets the log written so far, cut into steps, and is read again on every request.
 * `known` is the job as the caller read it moments ago, which saves asking for it again.
 */
export async function jobReport(
  ci: CiProvider,
  cache: Cache,
  slug: string,
  jobId: number,
  known?: JobSummary,
): Promise<JobReport> {
  // "job3": reports kept earlier lack step logs, or cut them only by the second
  const key = `job3:${slug.toLowerCase()}:${jobId}`;
  const cached = cache.get<JobReport>(key);
  if (cached) return cached;
  const job = known ?? (await ci.getJob(slug, jobId));
  if (job.status !== "completed") {
    const empty: JobReport = { job, log: [], steps: [], logError: null, annotations: [], tests: [] };
    if (job.status !== "in_progress") return empty; // queued or waiting: nothing written yet
    try {
      const raw = await ci.jobLog(slug, jobId);
      return { ...empty, log: logTail(cleanLog(raw)), steps: stepLogs(raw, job.steps) };
    } catch (error) {
      return { ...empty, logError: message(error) };
    }
  }
  const [log, annotations] = await Promise.allSettled([ci.jobLog(slug, jobId), ci.annotations(slug, jobId)]);
  const lines = log.status === "fulfilled" ? cleanLog(log.value) : [];
  const report: JobReport = {
    job,
    log: logTail(lines),
    steps: log.status === "fulfilled" ? stepLogs(log.value, job.steps) : [],
    logError: log.status === "rejected" ? message(log.reason) : null,
    annotations: annotations.status === "fulfilled" ? annotations.value : [],
    tests: parseTests(lines),
  };
  if (log.status === "fulfilled" && annotations.status === "fulfilled") cache.set(key, report);
  return report;
}

/**
 * Test results from the report files a finished run stored (layer 3). Kept per attempt, since a
 * rerun replaces the files, and only once that attempt is finished and still the newest: a run
 * that is still going has not stored all its files, and GitHub lists files per run, so those of
 * an earlier attempt cannot be told from the newest one's.
 */
export async function runReports(
  ci: CiProvider,
  cache: Cache,
  slug: string,
  runId: number,
  attempt: number,
): Promise<TestReport[]> {
  const key = `junit:${slug.toLowerCase()}:${runId}:${attempt}`;
  const cached = cache.get<TestReport[]>(key);
  if (cached) return cached;
  const [run, files] = await Promise.all([ci.getRun(slug, runId), ci.reportFiles(slug, runId)]);
  const reports = files.flatMap((file) => parseJunit(file.text, file.name) ?? []);
  if (run.run.status === "completed" && run.attempt === attempt) cache.set(key, reports);
  return reports;
}

/** A job as one side of a comparison sees it. */
interface Side {
  attempt: number;
  job: AttemptJob | undefined;
  /** False when the job was carried over from an earlier attempt instead of running in this one. */
  ran: boolean;
  report: JobReport | undefined;
}

/** A failed test of one side. */
interface Failed {
  source: string;
  name: string;
  message: string;
}

/** Tests a report counted, or null when its tool does not say how many passed. */
function total(tests: TestReport): number | null {
  return tests.passed === null ? null : tests.passed + tests.failed + (tests.skipped ?? 0);
}

/**
 * Why a side cannot show that a test it does not list as failed passed, or null when it can: the
 * job ran in that attempt and finished, its log was read, the same tool printed its totals there,
 * named every failure, and counted at least as many tests as on the other side (`other`), so it
 * did not stop early or run fewer tests.
 */
function noResult(side: Side, source: string, other: TestReport | undefined): string | null {
  const where = `attempt ${side.attempt}`;
  if (!side.job) return `no job of this name in ${where}`;
  if (!side.ran) return `the job was not run again in ${where}`;
  if (side.job.status !== "completed") return `the job has not finished in ${where}`;
  if (side.job.conclusion === "skipped") return `the job was skipped in ${where}`;
  if (!side.report || side.report.logError) {
    // a job cancelled before it started wrote no log
    if (side.job.conclusion === "cancelled") return `the job was cancelled in ${where}`;
    return `the log of ${where} could not be read${side.report?.logError ? `: ${side.report.logError}` : ""}`;
  }
  const tests = side.report.tests.find((report) => report.source === source);
  if (!tests) return `no ${source} results in the log of ${where}`;
  if (tests.failures.length < tests.failed) {
    return `the log of ${where} names ${tests.failures.length} of ${tests.failed} failures`;
  }
  const ran = total(tests);
  const before = other ? total(other) : null;
  if (ran === null || before === null) return `the ${source} totals do not say how many tests passed`;
  if (ran < before) return `fewer tests ran in ${where} (${ran}, against ${before})`;
  return null;
}

/** Failed tests of one side by tool and name; none when the job did not run there. */
function failedTests(side: Side): Map<string, Failed> {
  const found = new Map<string, Failed>();
  if (!side.ran) return found;
  for (const tests of side.report?.tests ?? []) {
    for (const failure of tests.failures) {
      const key = `${tests.source}\n${failure.name}`;
      if (!found.has(key)) found.set(key, { source: tests.source, ...failure });
    }
  }
  return found;
}

/** A job and its failed step, or else the step named like the failed step of the other side's job. */
function jobRef(job: JobSummary | undefined, other: JobSummary | undefined): AttemptJobRef | null {
  if (!job) return null;
  const otherFailed = other?.steps.find((step) => step.conclusion === "failure");
  const step =
    job.steps.find((entry) => entry.conclusion === "failure") ??
    job.steps.find((entry) => entry.name === otherFailed?.name);
  return { id: job.id, name: job.name, url: job.url, step: step ? { number: step.number, name: step.name } : null };
}

/**
 * The same job in two attempts, earlier one first; either is missing when the other attempt has no
 * counterpart. A job carried over is the same job in both, by id. The others are matched by name
 * and, when several jobs share a name (a reusable workflow called twice, say), by their order of
 * id among them: GitHub creates the jobs of an attempt in the same order every time.
 */
function pairJobs(before: AttemptJob[], after: AttemptJob[]): [AttemptJob | undefined, AttemptJob | undefined][] {
  const earlier = new Map(before.map((job) => [job.id, job]));
  const pairs: [AttemptJob | undefined, AttemptJob | undefined][] = after
    .filter((job) => earlier.has(job.id))
    .map((job) => [earlier.get(job.id), job]);
  const carried = new Set(pairs.map(([, job]) => job?.id));
  const others = (jobs: AttemptJob[]) => jobs.filter((job) => !carried.has(job.id)).sort((a, b) => a.id - b.id);
  const then = others(before);
  const now = others(after);
  for (const name of new Set([...now, ...then].map((job) => job.name))) {
    const thenNamed = then.filter((job) => job.name === name);
    const nowNamed = now.filter((job) => job.name === name);
    for (let index = 0; index < Math.max(thenNamed.length, nowNamed.length); index += 1) {
      pairs.push([thenNamed[index], nowNamed[index]]);
    }
  }
  return pairs;
}

/**
 * Set the failed tests of attempt `attempt` against those of the attempt before, job by job (jobs
 * are paired by `pairJobs`, tests by tool and name). `reports` holds the job reports read, by job id.
 *
 * A test failing in both is still failing. One failing only in the later attempt is new, and one
 * failing only in the earlier attempt has recovered, but only when the other side shows it passing
 * (see `noResult`); otherwise it is unknown, with the reason. A job that a rerun of failed jobs
 * carried over did not run in the later attempt, so it shows nothing there, never a recovery.
 */
export function compareTests(
  attempt: number,
  before: AttemptJob[],
  after: AttemptJob[],
  reports: ReadonlyMap<number, JobReport>,
): TestChange[] {
  const earlier = new Set(before.map((job) => job.id));
  const changes: TestChange[] = [];
  for (const [previousJob, job] of pairJobs(before, after)) {
    const ran = job !== undefined && job.ranIn === attempt && !earlier.has(job.id);
    // the earlier attempt counts with what it carried over: that is how it ended
    const then: Side = {
      attempt: attempt - 1,
      job: previousJob,
      ran: true,
      report: previousJob && reports.get(previousJob.id),
    };
    const now: Side = { attempt, job, ran, report: ran ? reports.get(job.id) : undefined };
    const failedThen = failedTests(then);
    const failedNow = failedTests(now);
    const results = (side: Side, source: string) => side.report?.tests.find((tests) => tests.source === source);
    const refs = { job: jobRef(job, previousJob), previousJob: jobRef(previousJob, job) };
    for (const [key, test] of new Map([...failedThen, ...failedNow])) {
      let kind: TestChange["kind"] = "still";
      let reason: string | null = null;
      if (!failedThen.has(key)) {
        reason = noResult(then, test.source, results(now, test.source));
        kind = reason === null ? "new" : "unknown";
      } else if (!failedNow.has(key)) {
        reason = noResult(now, test.source, results(then, test.source));
        kind = reason === null ? "recovered" : "unknown";
      }
      changes.push({ kind, name: test.name, source: test.source, message: test.message, ...refs, reason });
    }
  }
  return changes;
}

/** Job logs read at once when comparing attempts. */
const LOG_READERS = 4;

/**
 * Failed tests of one attempt of a run (2 or later) set against the attempt before it, from the
 * logs of the jobs that did not pass in either (see `compareTests`). Job reports come from the
 * cache when the run page has read them already.
 */
export async function compareAttempts(
  ci: CiProvider,
  cache: Cache,
  slug: string,
  runId: number,
  attempt: number,
): Promise<AttemptComparison> {
  const [before, after] = await Promise.all([
    ci.attemptJobs(slug, runId, attempt - 1),
    ci.attemptJobs(slug, runId, attempt),
  ]);
  const jobs = [...before, ...after].filter((job) => job.status === "completed" && job.conclusion !== "skipped");
  // only a job that did not pass can hold failed tests; its namesake in the other attempt is read too
  const failing = new Set(jobs.filter((job) => job.conclusion !== "success").map((job) => job.name));
  const wanted = new Map(jobs.filter((job) => failing.has(job.name)).map(({ ranIn: _, ...job }) => [job.id, job]));
  const queue = [...wanted.values()];
  const reports = new Map<number, JobReport>();
  // a few logs at a time: each is a download of up to 2 MB
  const reader = async (): Promise<void> => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      // a log that cannot be read leaves the job without a report, which shows as unknown
      const report = await jobReport(ci, cache, slug, job.id, job).catch(() => null);
      if (report) reports.set(job.id, report);
    }
  };
  await Promise.all(Array.from({ length: LOG_READERS }, reader));
  return { attempt, previous: attempt - 1, tests: compareTests(attempt, before, after, reports) };
}
