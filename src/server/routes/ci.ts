/** CI: workflows and runs of the repos on the board, run actions, and the test view (ADR 0009). */

import type { Hono } from "hono";
import type { RunAction } from "../../shared/types.ts";
import { MAX_COMMITS } from "../../shared/types.ts";
import type { AppEnv } from "../app.ts";
import { isSlug } from "../config.ts";
import { commitInfo, listBranches } from "../github.ts";
import { compareAttempts, jobReport, runReports } from "../testview.ts";
import { attempt, type RouteContext, readBody, unknownNumbered, unknownRepo } from "./shared.ts";

/** Register the routes of CI and the test view. */
export function ciRoutes(app: Hono<AppEnv>, { board, cache, ci, trackedSlug, numbered }: RouteContext): void {
  // ---- CI ----

  /** Workflows and branches of one repo, for the pin picker. */
  app.get("/api/workflows", async (c) => {
    const slug = c.req.query("slug");
    if (!isSlug(slug)) return c.json({ error: "slug must be owner/name" }, 400);
    return attempt(c, 502, async () => {
      const [workflows, branches] = await Promise.all([ci.listWorkflows(slug), listBranches(cache, slug)]);
      return { workflows, branches };
    });
  });

  /** Check state and pull requests of commits of a repo on the board, by full sha (comma separated). */
  app.get("/api/commit-info", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c);
    const shas = (c.req.query("shas") ?? "").split(",").filter(Boolean);
    if (shas.length > MAX_COMMITS || shas.some((sha) => !/^[0-9a-f]{40}$/.test(sha))) {
      return c.json({ error: `shas must be up to ${MAX_COMMITS} full commit shas` }, 400);
    }
    return attempt(c, 502, () => commitInfo(slug, shas));
  });

  /** Recent runs of every workflow of a repo on the board, for its page. */
  app.get("/api/runs", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c);
    return attempt(c, 502, () => ci.listRepoRuns(slug));
  });

  const runActions: Record<RunAction, (slug: string, runId: number) => Promise<void>> = {
    rerun: (slug, runId) => ci.rerun(slug, runId, false),
    "rerun-failed": (slug, runId) => ci.rerun(slug, runId, true),
    cancel: (slug, runId) => ci.cancel(slug, runId),
  };
  for (const [name, run] of Object.entries(runActions)) {
    app.post(`/api/runs/${name}`, async (c) => {
      const body = await readBody(c);
      const slug = trackedSlug(body.slug);
      if (!slug) return unknownRepo(c);
      const runId = body.runId;
      if (typeof runId !== "number" || !Number.isSafeInteger(runId)) {
        return c.json({ error: "runId must be a number" }, 400);
      }
      return attempt(c, 502, async () => {
        await run(slug, runId);
        await board.run("pins");
      });
    });
  }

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
