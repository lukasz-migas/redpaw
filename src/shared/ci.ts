import type { JobSummary, RunDetail, RunSummary } from "./types.ts";

/** Whether a finished workflow, job or step ended in failure. */
export function failedRun(run: Pick<RunSummary, "status" | "conclusion">): boolean {
  return (
    run.status === "completed" &&
    (run.conclusion === "failure" || run.conclusion === "timed_out" || run.conclusion === "startup_failure")
  );
}

const RERUN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Why a job of the current attempt cannot be rerun, or null when GitHub can be asked. */
export function jobRerunProblem({ run, attempt }: RunDetail, job: JobSummary, now: number): string | null {
  if (run.status !== "completed") return "Wait for this run to finish before rerunning a job.";
  if (now - Date.parse(run.createdAt) >= RERUN_WINDOW_MS) return "GitHub only allows reruns within 30 days.";
  if (job.runAttempt !== undefined && job.runAttempt !== attempt) return "This job belongs to an earlier attempt.";
  if (job.status !== "completed" || job.conclusion === null || job.conclusion === "skipped") {
    return "This job did not finish and cannot be rerun.";
  }
  return null;
}

/** The failing checks read for a commit, with a warning if the read was partial. */
export interface CommitFailures {
  checks: { name: string; url: string | null }[];
  warning?: string;
}
