/**
 * The seam between the board and a CI system (ADR 0004). The board, the API and the web app know
 * only this interface; GitHub Actions is the one implementation so far.
 */

import type { JobSummary, RunSummary, Workflow } from "../shared/types.ts";
import type { Cache } from "./config.ts";
import { type Json, restGet, restSend } from "./github.ts";

export interface CiProvider {
  /** Workflows (pipelines) defined in a repo. */
  listWorkflows(slug: string): Promise<Workflow[]>;
  /** Recent runs of one workflow on one branch, newest first, with jobs for runs still in flight. */
  listRuns(slug: string, workflowId: number, branch: string): Promise<RunSummary[]>;
  /** Start a finished run again: all of its jobs, or only the failed ones. */
  rerun(slug: string, runId: number, failedOnly: boolean): Promise<void>;
  /** Stop a run that is queued or in progress. */
  cancel(slug: string, runId: number): Promise<void>;
}

async function listJobs(slug: string, runId: number): Promise<JobSummary[]> {
  // not cached: jobs of a run in flight change on every poll, and one cache row per run would pile up
  const body = await restGet(null, `/repos/${slug}/actions/runs/${runId}/jobs?per_page=100`);
  return (body.jobs ?? []).map(
    (job: Json): JobSummary => ({
      id: job.id,
      name: job.name,
      status: job.status,
      conclusion: job.conclusion ?? null,
      url: job.html_url,
      steps: (job.steps ?? []).map((step: Json) => ({
        number: step.number,
        name: step.name,
        status: step.status,
        conclusion: step.conclusion ?? null,
      })),
    }),
  );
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
          const summary: RunSummary = {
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
          if (run.status !== "completed") {
            summary.jobs = await listJobs(slug, run.id).catch(() => []);
          }
          return summary;
        }),
      );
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
