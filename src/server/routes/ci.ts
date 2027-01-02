/** CI: workflows and runs of the repos on the board, run actions, and the test view (ADR 0009). */

import type { Hono } from "hono";
import { jobRerunProblem } from "../../shared/ci.ts";
import type { RunAction } from "../../shared/types.ts";
import { MAX_COMMITS } from "../../shared/types.ts";
import { workflowInputProblem } from "../../shared/workflowDispatch.ts";
import type { AppEnv } from "../app.ts";
import { commitInfo, listBranches } from "../github.ts";
import { Refusal } from "../history.ts";
import { compareAttempts, jobReport, runReports } from "../testview.ts";
import { attempt, type RouteContext, readBody, unknownNumbered, unknownRepo } from "./shared.ts";

/** A full branch or tag ref, so a branch and tag of the same name stay distinct. */
function dispatchRef(value: unknown): string | null {
  return typeof value === "string" && value.length <= 255 && /^refs\/(heads|tags)\/.+/.test(value) && !/\s/.test(value)
    ? value
    : null;
}

/** Register the routes of CI and the test view. */
export function ciRoutes(app: Hono<AppEnv>, { board, cache, ci, trackedSlug, numbered, record }: RouteContext): void {
  // ---- CI ----

  /** Workflows and branches of a repo on the board, for the pin picker. */
  app.get("/api/workflows", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c, [c.req.query("slug")], trackedSlug);
    return attempt(c, 502, async () => {
      const [workflows, branches] = await Promise.all([ci.listWorkflows(slug), listBranches(cache, slug)]);
      return { workflows, branches };
    });
  });

  /** Inputs declared by the workflow file on the selected ref. */
  app.get("/api/workflows/dispatch", async (c) => {
    const target = numbered(c.req.query("slug"), c.req.query("workflowId"));
    const ref = dispatchRef(c.req.query("ref"));
    if (!target || !ref) {
      return c.json({ error: "Choose a workflow and a branch or tag from a repository on the board." }, 400);
    }
    return attempt(c, 502, () => ci.planDispatch(target.slug, target.id, ref));
  });

  app.post("/api/workflows/dispatch", async (c) => {
    const body = await readBody(c);
    const target = numbered(body.slug, body.workflowId);
    const ref = dispatchRef(body.ref);
    if (!target || !ref || typeof body.sha !== "string" || !/^[a-f0-9]{40}$/.test(body.sha)) {
      return c.json({ error: "Load the workflow inputs for the selected branch or tag before dispatching." }, 400);
    }
    const values = body.inputs;
    if (
      !values ||
      typeof values !== "object" ||
      Array.isArray(values) ||
      Object.values(values).some((value) => typeof value !== "string") ||
      JSON.stringify(values).length > 65_535
    ) {
      return c.json({ error: "Workflow inputs must be text and fit within GitHub's 65,535-character limit." }, 400);
    }
    const inputs = values as Record<string, string>;
    const { slug, id } = target;
    return attempt(c, 502, async () => {
      const plan = await ci.planDispatch(slug, id, ref);
      if (plan.sha !== body.sha) {
        throw new Refusal("The workflow file changed. Reload its inputs and review them before running.");
      }
      const problem = workflowInputProblem(plan.inputs, inputs);
      if (problem) throw new Refusal(problem);
      const kind = ref.startsWith("refs/tags/") ? "tag" : "branch";
      const name = ref.replace(/^refs\/(heads|tags)\//, "");
      const result = await record(
        c,
        {
          type: "ci.dispatch",
          summary: `Started ${plan.name} on ${kind} ${name}`,
          repo: slug,
          branch: kind === "branch" ? name : null,
          target: `${kind} ${name}`,
        },
        async (action) => {
          const started = await ci.dispatch(slug, id, ref, inputs);
          if (started.runId !== null) action.link = { page: "run", slug, number: started.runId };
          return started;
        },
      );
      void board.run("pins").catch(() => undefined);
      return result;
    });
  });

  /** Check state and pull requests of commits of a repo on the board, by full sha (comma separated). */
  app.get("/api/commit-info", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c, [c.req.query("slug")], trackedSlug);
    const shas = (c.req.query("shas") ?? "").split(",").filter(Boolean);
    if (shas.length > MAX_COMMITS || shas.some((sha) => !/^[0-9a-f]{40}$/.test(sha))) {
      return c.json({ error: `shas must be up to ${MAX_COMMITS} full commit shas` }, 400);
    }
    return attempt(c, 502, () => commitInfo(slug, shas));
  });

  /** Failed checks of a commit that the CI failures view already knows about. */
  app.get("/api/commit-ci-failures", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c, [c.req.query("slug")], trackedSlug);
    const sha = c.req.query("sha") ?? "";
    if (!/^[0-9a-f]{40}$/.test(sha)) return c.json({ error: "A full commit SHA is required." }, 400);
    return attempt(c, 502, () => ci.commitFailures(slug, sha));
  });

  /** Recent runs of every workflow of a repo on the board, for its page. */
  app.get("/api/runs", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c, [c.req.query("slug")], trackedSlug);
    return attempt(c, 502, () => ci.listRepoRuns(slug));
  });

  const runActions: Record<RunAction, (slug: string, runId: number) => Promise<void>> = {
    rerun: (slug, runId) => ci.rerun(slug, runId, false),
    "rerun-failed": (slug, runId) => ci.rerun(slug, runId, true),
    cancel: (slug, runId) => ci.cancel(slug, runId),
  };
  const runSummaries: Record<RunAction, (runId: number) => string> = {
    rerun: (runId) => `Re-ran run ${runId}`,
    "rerun-failed": (runId) => `Re-ran the failed jobs of run ${runId}`,
    cancel: (runId) => `Cancelled run ${runId}`,
  };
  for (const [name, run] of Object.entries(runActions) as [RunAction, (typeof runActions)[RunAction]][]) {
    app.post(`/api/runs/${name}`, async (c) => {
      const body = await readBody(c);
      const slug = trackedSlug(body.slug);
      if (!slug) return unknownRepo(c, [body.slug], trackedSlug);
      const runId = body.runId;
      if (typeof runId !== "number" || !Number.isSafeInteger(runId)) {
        return c.json({ error: "runId must be a number" }, 400);
      }
      const fields = {
        type: `ci.${name}` as const,
        summary: runSummaries[name](runId),
        repo: slug,
        target: `run ${runId}`,
        link: { page: "run" as const, slug, number: runId },
      };
      return attempt(c, 502, async () => {
        await record(c, fields, () => run(slug, runId));
        await board.run("pins");
      });
    });
  }

  const rerunningJobs = new Set<string>();
  app.post("/api/runs/rerun-job", async (c) => {
    const body = await readBody(c);
    const target = numbered(body.slug, body.runId);
    const { jobId, attempt: confirmedAttempt } = body;
    if (
      !target ||
      typeof body.runId !== "number" ||
      typeof jobId !== "number" ||
      !Number.isSafeInteger(jobId) ||
      jobId <= 0 ||
      typeof confirmedAttempt !== "number" ||
      !Number.isSafeInteger(confirmedAttempt) ||
      confirmedAttempt <= 0
    ) {
      return c.json({ error: "Choose a job, run and attempt from a repository on the board." }, 400);
    }
    const { slug, id: runId } = target;
    const key = `${slug.toLowerCase()}#${runId}`;
    if (rerunningJobs.has(key)) return c.json({ error: "A job rerun is already being requested for this run." }, 409);
    rerunningJobs.add(key);
    try {
      return await attempt(c, 502, async () => {
        await record(
          c,
          {
            type: "ci.rerun-job",
            summary: `Re-ran job ${jobId} from run ${runId}, attempt ${confirmedAttempt}`,
            repo: slug,
            target: `job ${jobId}, run ${runId}, attempt ${confirmedAttempt}`,
            link: { page: "run", slug, number: runId },
          },
          async (action) => {
            const current = await ci.getRun(slug, runId);
            if (current.run.id !== runId || current.attempt !== confirmedAttempt) {
              throw new Refusal("The run attempt changed. Refresh the run and choose a job from the latest attempt.");
            }
            const job = current.jobs.find((job) => job.id === jobId && (job.runId ?? runId) === runId);
            if (!job) throw new Refusal("This job is no longer in the latest attempt of the selected run.");
            const problem = jobRerunProblem(current, job, Date.now());
            if (problem) throw new Refusal(problem);
            action.summary = `Re-ran ${job.name} from run #${current.run.runNumber}, attempt ${confirmedAttempt}`;
            await ci.rerunJob(slug, jobId);
          },
        );
        void board.run("pins").catch(() => undefined);
      });
    } finally {
      rerunningJobs.delete(key);
    }
  });

  // ---- test view ----

  /** One run with its jobs and steps. */
  app.get("/api/run", async (c) => {
    const target = numbered(c.req.query("slug"), c.req.query("runId"));
    if (!target) return unknownNumbered(c);
    return attempt(c, 502, () => ci.getRun(target.slug, target.id));
  });

  /** Test results from the report files of a finished run. */
  app.get("/api/run/reports", async (c) => {
    const target = numbered(c.req.query("slug"), c.req.query("runId"));
    const tries = Number(c.req.query("attempt"));
    if (!target || !Number.isSafeInteger(tries) || tries <= 0) return unknownNumbered(c);
    return attempt(c, 502, () => runReports(ci, cache, target.slug, target.id, tries));
  });

  /** Failed tests of one attempt of a run (2 or later) set against the attempt before it. */
  app.get("/api/run/compare", async (c) => {
    const target = numbered(c.req.query("slug"), c.req.query("runId"));
    const tries = Number(c.req.query("attempt"));
    if (!target || !Number.isSafeInteger(tries) || tries < 2) {
      return c.json({ error: "slug must be a repository on the board, runId a number and attempt 2 or more" }, 400);
    }
    return attempt(c, 502, () => compareAttempts(ci, cache, target.slug, target.id, tries));
  });

  /** Log tail, annotations and parsed test results of one job. */
  app.get("/api/job", async (c) => {
    const target = numbered(c.req.query("slug"), c.req.query("jobId"));
    if (!target) return unknownNumbered(c);
    return attempt(c, 502, () => jobReport(ci, cache, target.slug, target.id));
  });
}
