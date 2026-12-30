/**
 * AI summaries of pull requests, failed runs and failed steps, kept in the cache. Each one written
 * is recorded in the action history (ADR 0019).
 */

import type { Hono } from "hono";
import { pullSubject, type Summary } from "../../shared/types.ts";
import { aiStatus } from "../ai.ts";
import type { AppEnv } from "../app.ts";
import { type ActionFields, Refusal } from "../history.ts";
import { fetchPull } from "../pulls.ts";
import {
  MAX_FAILED_JOBS,
  PULL_INSTRUCTIONS,
  pullMaterial,
  RUN_INSTRUCTIONS,
  runMaterial,
  stepMaterial,
  summarise,
  summaryKey,
  withUserInstructions,
} from "../summaries.ts";
import { jobReport } from "../testview.ts";
import { attempt, type RouteContext, readBody, unknownNumbered } from "./shared.ts";

/** What a summary's subject looks like; a pull request's ends in a branch name, up to 255 characters. */
const SUBJECT = /^[\w:.-]{1,80}$/;
const PULL_SUBJECT = /^[0-9a-f]{40}:\S{1,255}$/;

/** Register the routes of AI summaries. */
export function summaryRoutes(
  app: Hono<AppEnv>,
  { board, cache, ci, ai, trackedSlug, numbered, record }: RouteContext,
): void {
  app.get("/api/ai", (c) => attempt(c, 500, aiStatus));

  /**
   * The summary made earlier from the given pull request subject (`pullSubject`), run attempt or job
   * step, if any. Never calls a provider.
   */
  app.get("/api/summary", (c) => {
    const kind = c.req.query("kind");
    const slug = trackedSlug(c.req.query("slug"));
    const ref = c.req.query("ref") ?? "";
    if (
      (kind !== "pull" && kind !== "run" && kind !== "step") ||
      !slug ||
      !(kind === "pull" ? PULL_SUBJECT : SUBJECT).test(ref)
    ) {
      return c.json({ error: "kind, slug and ref are required" }, 400);
    }
    return c.json({ summary: cache.get<Summary>(summaryKey(kind, slug, ref)) });
  });

  /**
   * Write a summary of a pull request, a failed run, or one failed step of a job (`id` the job,
   * `step` its number) with the provider from the settings. Answers with the summary and the
   * subject it was made from: the head commit and base, or attempt, read now, which can be
   * newer than the page's.
   */
  app.post("/api/summary", async (c) => {
    const body = await readBody(c);
    const target = numbered(body.slug, body.id);
    if (!target || (body.kind !== "pull" && body.kind !== "run" && body.kind !== "step")) return unknownNumbered(c);
    const step = body.step;
    if (body.kind === "step" && !(typeof step === "number" && Number.isInteger(step) && step > 0)) {
      return c.json({ error: "step must be the number of a step" }, 400);
    }
    const provider = ai(board.config.summaryAi);
    if (!provider) return c.json({ error: "AI summaries are turned off in the settings" }, 400);
    const { slug, id } = target;
    const pullInstructions = withUserInstructions(PULL_INSTRUCTIONS, board.config.pullInstructions);
    const runInstructions = withUserInstructions(RUN_INSTRUCTIONS, board.config.runInstructions);
    const fields: ActionFields =
      body.kind === "pull"
        ? {
            type: "ai.pull-summary",
            summary: `Summary of #${id} by ${provider.label}`,
            repo: slug,
            target: `#${id}`,
            link: { page: "pull", slug, number: id },
          }
        : body.kind === "step"
          ? {
              type: "ai.run-summary",
              summary: `Summary of step ${step} of job ${id} by ${provider.label}`,
              repo: slug,
              target: `job ${id}`,
            }
          : {
              type: "ai.run-summary",
              summary: `Summary of run ${id} by ${provider.label}`,
              repo: slug,
              target: `run ${id}`,
              link: { page: "run", slug, number: id },
            };
    return attempt(c, 502, () =>
      record(c, fields, async (known) => {
        const shared = () => {
          known.summary = `${fields.summary}, shared with a request already running`;
        };
        if (body.kind === "pull") {
          const pull = await fetchPull(slug, id);
          const subject = pullSubject(pull);
          const key = summaryKey("pull", slug, subject);
          const summary = await summarise(cache, key, provider, pullInstructions, pullMaterial(pull), shared);
          return { summary, subject };
        }
        if (body.kind === "step") {
          const report = await jobReport(ci, cache, slug, id);
          if (report.job.status !== "completed") throw new Refusal("This job is still running");
          if (!report.job.steps.some((entry) => entry.number === step)) throw new Refusal("This job has no such step");
          const { runId } = report.job;
          if (runId) known.link = { page: "run", slug, number: runId };
          const subject = `${id}:${step}`;
          const key = summaryKey("step", slug, subject);
          const material = stepMaterial(report, step as number);
          return { summary: await summarise(cache, key, provider, runInstructions, material, shared), subject };
        }
        const run = await ci.getRun(slug, id);
        const failed = run.jobs.filter((job) => job.conclusion === "failure").slice(0, MAX_FAILED_JOBS);
        if (failed.length === 0) throw new Refusal("This run has no failed jobs to explain");
        const reports = await Promise.all(failed.map((job) => jobReport(ci, cache, slug, job.id)));
        const subject = `${id}:${run.attempt}`;
        const key = summaryKey("run", slug, subject);
        const material = runMaterial(run, reports);
        return { summary: await summarise(cache, key, provider, runInstructions, material, shared), subject };
      }),
    );
  });
}
