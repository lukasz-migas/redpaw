/**
 * The seam between the board and a CI system (ADR 0004). The board, the API and the web app know
 * only this interface; GitHub Actions is the one implementation so far.
 */

import { type CommitFailures, failedRun } from "../shared/ci.ts";
import type { Annotation, JobSummary, RepoRun, RunDetail, RunSummary, Workflow } from "../shared/types.ts";
import type { WorkflowDispatchPlan, WorkflowDispatchResult } from "../shared/workflowDispatch.ts";
import type { Cache } from "./config.ts";
import { GitHubError, type Json, restDownload, restGet, restSend } from "./github.ts";
import { Refusal } from "./history.ts";
import { parseDispatchInputs } from "./workflowDispatch.ts";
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
  /** Read the registered workflow and the inputs it declares on a branch or tag. */
  planDispatch(slug: string, workflowId: number, ref: string): Promise<WorkflowDispatchPlan>;
  /** Start a workflow on the selected ref and ask GitHub for the resulting run ID. */
  dispatch(
    slug: string,
    workflowId: number,
    ref: string,
    inputs: Record<string, string>,
  ): Promise<WorkflowDispatchResult>;
  /** Recent runs of one workflow on one branch, newest first, with jobs for runs still in flight. */
  listRuns(slug: string, workflowId: number, branch: string): Promise<RunSummary[]>;
  /** Recent runs of every workflow of a repo, newest first, without jobs. */
  listRepoRuns(slug: string): Promise<RepoRun[]>;
  /** The runs a pushed tag started, newest first, without jobs. */
  tagRuns(slug: string, tag: string): Promise<RunSummary[]>;
  /** Failed check runs and commit statuses on the given commit, without logs or job reads. */
  commitFailures(slug: string, sha: string): Promise<CommitFailures>;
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
  /** Start a job and its dependent jobs again. */
  rerunJob(slug: string, jobId: number): Promise<void>;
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
/** Pages of 100 checks and statuses read for a failing commit at most. */
const MAX_CHECK_PAGES = 3;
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
    ...(Number.isSafeInteger(job.run_attempt) ? { runAttempt: job.run_attempt } : {}),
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
export function githubActions(cache: Cache, pageSize = 100): CiProvider {
  return {
    async listWorkflows(slug) {
      const workflows: Workflow[] = [];
      for (let page = 1; ; page += 1) {
        const data = await restGet(cache, `/repos/${slug}/actions/workflows?per_page=${pageSize}&page=${page}`);
        const listed: Json[] = data.workflows ?? [];
        workflows.push(...listed.map(({ id, name, path, state }) => ({ id, name, path, state })));
        if (listed.length < pageSize || workflows.length >= data.total_count) return workflows;
      }
    },

    async planDispatch(slug, workflowId, ref) {
      const workflow = await restGet(null, `/repos/${slug}/actions/workflows/${workflowId}`);
      if (workflow.state !== "active") throw new Refusal("This workflow is disabled on GitHub.");
      if (typeof workflow.path !== "string" || !/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(workflow.path)) {
        throw new Refusal("GitHub did not provide a workflow file.");
      }
      const path = workflow.path.split("/").map(encodeURIComponent).join("/");
      const file = await restGet(null, `/repos/${slug}/contents/${path}?ref=${encodeURIComponent(ref)}`).catch(
        (error) => {
          if (error instanceof GitHubError && error.status === 404) {
            throw new Refusal("This workflow file was not found on the selected branch or tag.");
          }
          throw error;
        },
      );
      if (
        file.type !== "file" ||
        file.encoding !== "base64" ||
        typeof file.content !== "string" ||
        typeof file.sha !== "string" ||
        file.content.length > 512_000
      ) {
        throw new Refusal("GitHub did not return a readable workflow file.");
      }
      const inputs = parseDispatchInputs(Buffer.from(file.content, "base64").toString("utf8"));
      if (inputs === null) throw new Refusal("This workflow does not declare workflow_dispatch on the selected ref.");
      if (inputs.some(({ type }) => type === "environment")) {
        const environments: string[] = [];
        for (let page = 1; ; page += 1) {
          const data = await restGet(null, `/repos/${slug}/environments?per_page=${pageSize}&page=${page}`);
          const listed: Json[] = data.environments ?? [];
          environments.push(...listed.map((environment) => environment.name));
          if (listed.length < pageSize || environments.length >= data.total_count) break;
        }
        for (const input of inputs) {
          if (input.type === "environment") input.options = environments;
        }
      }
      return { name: String(workflow.name ?? workflow.path), sha: file.sha, inputs };
    },

    async dispatch(slug, workflowId, ref, inputs) {
      const result = await restSend("POST", `/repos/${slug}/actions/workflows/${workflowId}/dispatches`, {
        ref,
        inputs,
        return_run_details: true,
      });
      const runId = result?.workflow_run_id;
      return { runId: Number.isSafeInteger(runId) && runId > 0 ? runId : null };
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

    async commitFailures(slug, sha) {
      const base = `/repos/${slug}/commits/${sha}`;
      const list = async (path: string, field: string) => {
        const items: Json[] = [];
        for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
          const body = await restGet(null, `${base}/${path}${page > 1 ? `&page=${page}` : ""}`).catch(
            (error: unknown) => {
              if (page === 1) throw error;
              return null;
            },
          );
          if (!body) return { items, partial: true };
          const listed: Json[] = body[field] ?? [];
          items.push(...listed);
          if (items.length >= body.total_count || listed.length === 0) {
            return { items, partial: items.length < body.total_count };
          }
        }
        return { items, partial: true };
      };
      const [checkRuns, statuses] = await Promise.allSettled([
        list("check-runs?filter=latest&per_page=100", "check_runs"),
        list("status?per_page=100", "statuses"),
      ]);
      const runs = checkRuns.status === "fulfilled" ? checkRuns.value.items : [];
      const contexts = statuses.status === "fulfilled" ? statuses.value.items : [];
      const checks = [
        ...runs
          .filter(failedRun)
          .map((check) => ({ name: check.name, url: check.details_url || check.html_url || null })),
        ...contexts
          .filter(({ state }) => state === "failure" || state === "error")
          .map((status) => ({ name: status.context, url: status.target_url || null })),
      ];
      if (checkRuns.status === "rejected" && statuses.status === "rejected") throw checkRuns.reason;
      const partial =
        checkRuns.status === "rejected" ||
        statuses.status === "rejected" ||
        checkRuns.value.partial ||
        statuses.value.partial;
      return { checks, ...(partial ? { warning: "Only some checks could be read." } : {}) };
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

    async rerunJob(slug, jobId) {
      await restSend("POST", `/repos/${slug}/actions/jobs/${jobId}/rerun`);
    },

    async cancel(slug, runId) {
      await restSend("POST", `/repos/${slug}/actions/runs/${runId}/cancel`);
    },
  };
}
