/** What the run page shows about a job and a run beyond their status (ADR 0009). */

import type { JobReport, TestReport } from "../shared/types.ts";
import type { CiProvider } from "./ci.ts";
import type { Cache } from "./config.ts";
import { cleanLog, logTail } from "./logs.ts";
import { parseTests } from "./parsers/index.ts";
import { parseJunit } from "./parsers/junit.ts";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Log tail, annotations and parsed test results of one job. A finished job never changes (a rerun
 * makes a new job), so its report is kept in the cache once the log could be read.
 */
export async function jobReport(ci: CiProvider, cache: Cache, slug: string, jobId: number): Promise<JobReport> {
  const key = `job:${slug.toLowerCase()}:${jobId}`;
  const cached = cache.get<JobReport>(key);
  if (cached) return cached;
  const job = await ci.getJob(slug, jobId);
  if (job.status !== "completed") return { job, log: [], logError: null, annotations: [], tests: [] };
  const [log, annotations] = await Promise.allSettled([ci.jobLog(slug, jobId), ci.annotations(slug, jobId)]);
  const lines = log.status === "fulfilled" ? cleanLog(log.value) : [];
  const report: JobReport = {
    job,
    log: logTail(lines),
    logError: log.status === "rejected" ? message(log.reason) : null,
    annotations: annotations.status === "fulfilled" ? annotations.value : [],
    tests: parseTests(lines),
  };
  if (log.status === "fulfilled" && annotations.status === "fulfilled") cache.set(key, report);
  return report;
}

/**
 * Test results from the report files a finished run stored (layer 3). Kept per attempt, since a
 * rerun replaces the files.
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
  const files = await ci.reportFiles(slug, runId);
  const reports = files.flatMap((file) => parseJunit(file.text, file.name) ?? []);
  cache.set(key, reports);
  return reports;
}
