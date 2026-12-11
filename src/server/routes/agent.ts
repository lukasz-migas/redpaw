/** Handing a failed run, a failed test or an issue to a coding agent (ADR 0027). */

import type { Hono } from "hono";
import { AGENTS, type AgentId, type HandoffTest, TERMINALS, type TerminalId } from "../../shared/types.ts";
import {
  checkPrompt,
  handoffPrompt,
  issueHandoffMaterial,
  launchAgent,
  runHandoffMaterial,
  testHandoffMaterial,
} from "../agent.ts";
import { hasCli } from "../ai.ts";
import type { AppEnv } from "../app.ts";
import { Refusal } from "../history.ts";
import { fetchIssue } from "../issues.ts";
import { MAX_FAILED_JOBS } from "../summaries.ts";
import { jobReport } from "../testview.ts";
import { attempt, type RouteContext, readBody, unknownNumbered, unknownWorktree } from "./shared.ts";

/** Longest test name or message taken from a request; the run page shows them from the job's report. */
const MAX_TEST_TEXT = 20_000;

/** A failed test from a request, or null when it is not one. */
function handoffTest(value: unknown): HandoffTest | null {
  if (!value || typeof value !== "object") return null;
  const { source, name, message } = value as Record<string, unknown>;
  if (typeof source !== "string" || typeof name !== "string" || !name.trim()) return null;
  return {
    source: source.slice(0, 200),
    name: name.slice(0, MAX_TEST_TEXT),
    message: typeof message === "string" ? message.slice(0, MAX_TEST_TEXT) : "",
  };
}

/** Register the routes of the agent hand-off; both refuse while it is off in the settings. */
export function agentRoutes(app: Hono<AppEnv>, { board, cache, ci, numbered, findWorktree }: RouteContext): void {
  const off = "Handing work to a coding agent is turned off in the settings";

  /**
   * The prompt for a failed run (`id` the run), one failed test of a run (`id` the run, `job` its
   * job when it came from a job's log, `test` the test as the page shows it) or an issue (`id` its
   * number). The user may change it before it is sent to `/api/agent/launch`.
   */
  app.post("/api/agent/prompt", async (c) => {
    if (!board.config.agentHandoff) return c.json({ error: off }, 400);
    const body = await readBody(c);
    const target = numbered(body.slug, body.id);
    if (!target || (body.kind !== "run" && body.kind !== "test" && body.kind !== "issue")) return unknownNumbered(c);
    const { slug, id } = target;
    const { config } = board;
    if (body.kind === "issue") {
      return attempt(c, 502, async () => {
        const found = await fetchIssue(slug, id);
        if (!("issue" in found)) throw new Refusal(`#${id} is a pull request`);
        return { prompt: handoffPrompt("issue", issueHandoffMaterial(found.issue), config.agentIssueInstructions) };
      });
    }
    if (body.kind === "test") {
      const test = handoffTest(body.test);
      if (!test) return c.json({ error: "test must name a failed test" }, 400);
      const job = body.job;
      if (job !== null && job !== undefined && !(typeof job === "number" && Number.isInteger(job) && job > 0)) {
        return c.json({ error: "job must be the id of a job" }, 400);
      }
      return attempt(c, 502, async () => {
        const run = await ci.getRun(slug, id);
        const report = typeof job === "number" ? await jobReport(ci, cache, slug, job) : null;
        // a report kept earlier may not name its run; the run's own jobs then decide
        const ofRun = report?.job.runId !== undefined ? report.job.runId === id : run.jobs.some((j) => j.id === job);
        if (report && !ofRun) throw new Refusal("This job is not part of the run");
        const material = testHandoffMaterial(run, report, test);
        return { prompt: handoffPrompt("test", material, config.agentRunInstructions) };
      });
    }
    return attempt(c, 502, async () => {
      const run = await ci.getRun(slug, id);
      const failed = run.jobs.filter((job) => job.conclusion === "failure").slice(0, MAX_FAILED_JOBS);
      if (failed.length === 0) throw new Refusal("This run has no failed jobs");
      const reports = await Promise.all(failed.map((job) => jobReport(ci, cache, slug, job.id, job)));
      return { prompt: handoffPrompt("run", runHandoffMaterial(run, reports), config.agentRunInstructions) };
    });
  });

  /** Open a terminal in a worktree on the board, with the agent running on the prompt. */
  app.post("/api/agent/launch", async (c) => {
    if (!board.config.agentHandoff) return c.json({ error: off }, 400);
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    if (typeof body.agent !== "string" || !Object.hasOwn(AGENTS, body.agent)) {
      return c.json({ error: `agent must be one of ${Object.keys(AGENTS).join(", ")}` }, 400);
    }
    if (typeof body.terminal !== "string" || !Object.hasOwn(TERMINALS, body.terminal)) {
      return c.json({ error: `terminal must be one of ${Object.keys(TERMINALS).join(", ")}` }, 400);
    }
    const checked = checkPrompt(body.prompt);
    if ("error" in checked) return c.json(checked, 400);
    const agent = body.agent as AgentId;
    const terminal = body.terminal as TerminalId;
    return attempt(c, 500, async () => {
      if (!(await hasCli(agent))) throw new Refusal(`${AGENTS[agent]} (${agent}) is not installed on this machine`);
      await launchAgent(found.worktree.path, agent, terminal, checked.prompt);
    });
  });
}
