/**
 * The seam between the board and a CI system (ADR 0004). The board, the API and the web app know
 * only this interface; GitHub Actions is the one implementation so far.
 */

import type { Annotation, JobSummary, RepoRun, RunDetail, RunSummary, Workflow } from "../shared/types.ts";
import type { Cache } from "./config.ts";
import { type Json, restDownload, restGet, restSend } from "./github.ts";
import { unzip } from "./zip.ts";

/** A file with test results that a run stored, for example JUnit XML. */
export interface ReportFile {
  name: string;
  text: string;
}

/** A job as one attempt of a run lists it, with the attempt it actually ran in. */
export interface AttemptJob extends JobSummary {
  /**
   * Earlier than the attempt asked for when a rerun of failed jobs carried the job over from an
   * attempt before, without running it again.
   */
  ranIn: number;
}

export interface CiProvider {
  /** Workflows (pipelines) defined in a repo. */
  listWorkflows(slug: string): Promise<Workflow[]>;
  /** Recent runs of one workflow on one branch, newest first, with jobs for runs still in flight. */
  listRuns(slug: string, workflowId: number, branch: string): Promise<RunSummary[]>;
  /** Recent runs of every workflow of a repo, newest first, without jobs. */
  listRepoRuns(slug: string): Promise<RepoRun[]>;
  /** The runs a pushed tag started, newest first, without jobs. */
  tagRuns(slug: string, tag: string): Promise<RunSummary[]>;
  /** One run with the jobs of its latest attempt. */
  getRun(slug: string, runId: number): Promise<RunDetail>;
  getJob(slug: string, jobId: number): Promise<JobSummary>;
  /** The jobs of one attempt of a run, including those it carried over from an earlier attempt. */
  attemptJobs(slug: string, runId: number, attempt: number): Promise<AttemptJob[]>;
  /** The end of a finished job's log as plain text, as the CI system wrote it. */
  jobLog(slug: string, jobId: number): Promise<string>;
  /** Messages a job attached to files or to the run. */
  annotations(slug: string, jobId: number): Promise<Annotation[]>;
  /** XML test reports among the files a run stored. Empty when it stored none. */
  reportFiles(slug: string, runId: number): Promise<ReportFile[]>;
  /** Start a finished run again: all of its jobs, or only the failed ones. */
  rerun(slug: string, runId: number, failedOnly: boolean): Promise<void>;
  /** Stop a run that is queued or in progress. */
  cancel(slug: string, runId: number): Promise<void>;
}

/** Only this much of the end of a log is read; the failure is at the end. */
const LOG_BYTES = 2_000_000;
/** Artifacts are searched for reports only when their name suggests test results. */
const REPORT_ARTIFACT = /test|junit|xunit|report|result/i;
const ARTIFACT_BYTES = 20_000_000;
const REPORT_BYTES = 5_000_000;
const MAX_ARTIFACTS = 5;
const MAX_REPORTS = 20;
/** Pages of 100 jobs read for one run or attempt at most: a thousand jobs. */
const MAX_JOB_PAGES = 10;
/** Runs listed on a repo page. */
const REPO_RUNS = 20;

/** Rerun the latest failed workflow runs for a commit, before enabling auto-merge. */
export async function rerunFailedAtHead(slug: string, headSha: string): Promise<number> {
  const latest = new Map<number, Json>();
  for (let page = 1; page <= 10; page += 1) {
    const body = await restGet(null, `/repos/${slug}/actions/runs?head_sha=${headSha}&per_page=100&page=${page}`);
    const runs: Json[] = body.workflow_runs ?? [];
    for (const run of runs) {
      if (run.head_sha === headSha && !latest.has(run.workflow_id)) latest.set(run.workflow_id, run);
    }
    if (runs.length < 100) break;
    if (page === 10) throw new Error("Too many workflow runs to choose which ones to rerun");
  }
  const failed = [...latest.values()].filter((run) => run.status === "completed" && run.conclusion === "failure");
  if (!failed.length) throw new Error("No failed GitHub Actions workflows were found for this commit");
  let started = 0;
  for (const run of failed) {
    try {
      await restSend("POST", `/repos/${slug}/actions/runs/${run.id}/rerun-failed-jobs`);
      started += 1;
    } catch (error) {
      throw new Error(
        `Started ${started} of ${failed.length} workflow reruns; auto-merge was not enabled: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return started;
}

function mapRun(run: Json): RunSummary {
  return {
    id: run.id,
    runNumber: run.run_number,
    status: run.status,
    conclusion: run.conclusion ?? null,
    title: run.display_title ?? run.head_commit?.message ?? "",
    event: run.event,
    sha: String(run.head_sha ?? "").slice(0, 7),
    url: run.html_url,
    createdAt: run.created_at,
    updatedAt: run.updated_at,
  };
}

function mapJob(job: Json): JobSummary {
  return {
    id: job.id,
    runId: job.run_id,
    name: job.name,
    status: job.status,
    conclusion: job.conclusion ?? null,
    url: job.html_url,
    steps: (job.steps ?? []).map((step: Json) => ({
      number: step.number,
      name: step.name,
      status: step.status,
      conclusion: step.conclusion ?? null,
      startedAt: step.started_at ?? null,
      completedAt: step.completed_at ?? null,
    })),
  };
}

/** The jobs of a run's latest attempt, page by page up to MAX_JOB_PAGES, so a large matrix is read whole. */
async function listJobs(slug: string, runId: number): Promise<JobSummary[]> {
  const jobs: JobSummary[] = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
    // not cached: jobs of a run in flight change on every poll, and one cache row per run would pile up
    const listed: Json[] =
      (await restGet(null, `/repos/${slug}/actions/runs/${runId}/jobs?per_page=100&page=${page}`)).jobs ?? [];
    jobs.push(...listed.map(mapJob));
    if (listed.length < 100) break;
  }
  return jobs;
}

/** GitHub Actions as a CI provider. */
export function githubActions(cache: Cache): CiProvider {
  return {
    async listWorkflows(slug) {
      const body = await restGet(cache, `/repos/${slug}/actions/workflows?per_page=100`);
      return (body.workflows ?? []).map(
        (workflow: Json): Workflow => ({
          id: workflow.id,
          name: workflow.name,
          path: workflow.path,
          state: workflow.state,
        }),
      );
    },

    async listRuns(slug, workflowId, branch) {
      const query = `branch=${encodeURIComponent(branch)}&per_page=10`;
      const body = await restGet(cache, `/repos/${slug}/actions/workflows/${workflowId}/runs?${query}`);
      return Promise.all(
        (body.workflow_runs ?? []).map(async (run: Json): Promise<RunSummary> => {
          const summary = mapRun(run);
          if (run.status !== "completed") {
            summary.jobs = await listJobs(slug, run.id).catch(() => []);
          }
          return summary;
        }),
      );
    },

    async listRepoRuns(slug) {
      const body = await restGet(cache, `/repos/${slug}/actions/runs?per_page=${REPO_RUNS}`);
      return (body.workflow_runs ?? []).map(
        (run: Json): RepoRun => ({
          ...mapRun(run),
          workflowId: run.workflow_id,
          workflowName: run.name ?? "",
          branch: run.head_branch ?? null,
        }),
      );
    },

    async tagRuns(slug, tag) {
      const query = new URLSearchParams({ event: "push", branch: tag, per_page: "20" });
      const body = await restGet(cache, `/repos/${slug}/actions/runs?${query}`);
      return (body.workflow_runs ?? []).map(mapRun);
    },

    async getRun(slug, runId) {
      const [run, jobs] = await Promise.all([
        restGet(null, `/repos/${slug}/actions/runs/${runId}`),
        listJobs(slug, runId),
      ]);
      return {
        slug,
        workflowName: run.name ?? "",
        branch: run.head_branch ?? null,
        attempt: run.run_attempt ?? 1,
        run: mapRun(run),
        jobs,
      };
    },

    async getJob(slug, jobId) {
      return mapJob(await restGet(null, `/repos/${slug}/actions/jobs/${jobId}`));
    },

    async attemptJobs(slug, runId, attempt) {
      const jobs: AttemptJob[] = [];
      for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
        const path = `/repos/${slug}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`;
        const listed: Json[] = (await restGet(null, path)).jobs ?? [];
        jobs.push(...listed.map((job): AttemptJob => ({ ...mapJob(job), ranIn: job.run_attempt ?? attempt })));
        if (listed.length < 100) break;
      }
      return jobs;
    },

    async jobLog(slug, jobId) {
      return (await restDownload(`/repos/${slug}/actions/jobs/${jobId}/logs`, LOG_BYTES, true)).toString("utf8");
    },

    async annotations(slug, jobId) {
      // a job is also a check run with the same id; that is where its annotations are
      const body = await restGet(null, `/repos/${slug}/check-runs/${jobId}/annotations?per_page=50`);
      return (body as Json[]).map(
        (annotation): Annotation => ({
          level: annotation.annotation_level ?? "notice",
          title: annotation.title || null,
          message: annotation.message ?? "",
          path: annotation.path ?? "",
          line: annotation.start_line ?? null,
        }),
      );
    },

    async reportFiles(slug, runId) {
      const body = await restGet(null, `/repos/${slug}/actions/runs/${runId}/artifacts?per_page=100`);
      const artifacts = ((body.artifacts ?? []) as Json[])
        .filter((a) => !a.expired && a.size_in_bytes <= ARTIFACT_BYTES && REPORT_ARTIFACT.test(a.name))
        .slice(0, MAX_ARTIFACTS);
      const files: ReportFile[] = [];
      for (const artifact of artifacts) {
        const zip = await restDownload(`/repos/${slug}/actions/artifacts/${artifact.id}/zip`, ARTIFACT_BYTES);
        for (const entry of unzip(zip, (name) => name.endsWith(".xml"), REPORT_BYTES, MAX_REPORTS - files.length)) {
          files.push({ name: `${artifact.name}/${entry.name}`, text: entry.data.toString("utf8") });
        }
      }
      return files;
    },

    async rerun(slug, runId, failedOnly) {
      const action = failedOnly ? "rerun-failed-jobs" : "rerun";
      await restSend("POST", `/repos/${slug}/actions/runs/${runId}/${action}`);
    },

    async cancel(slug, runId) {
      await restSend("POST", `/repos/${slug}/actions/runs/${runId}/cancel`);
    },
  };
}
