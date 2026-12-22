/** The Insights tab of a repo (ADR 0031): its commits from the clone, and the rest from GitHub. */

import type { Hono } from "hono";
import { buildRows, mainReadError } from "../../shared/board.ts";
import type { AppEnv } from "../app.ts";
import { readHistory, recentGitHubHistory } from "../insights.ts";
import { attempt, type RouteContext } from "./shared.ts";

/** Register the routes of the Insights tab. */
export function insightRoutes(app: Hono<AppEnv>, { board }: RouteContext): void {
  const rowOf = (key: string | undefined) => buildRows(board.snapshot).find((row) => row.key === key);

  /** The commits of the default branch of the clone of the repo `key`, as last fetched. */
  app.get("/api/repo/insights/commits", (c) => {
    const row = rowOf(c.req.query("key"));
    const local = row?.local;
    if (!local) return c.json({ error: "key is not a clone on the board" }, 400);
    const error = mainReadError(local);
    if (error) return c.json({ error }, 409);
    return attempt(c, 500, () => readHistory(local.path, row.remote?.defaultBranch ?? null));
  });

  /** The pull requests, issues and comments of the repo `key`, from the moment `since`, or all of them. */
  app.get("/api/repo/insights/github", (c) => {
    const row = rowOf(c.req.query("key"));
    const remote = row?.remote;
    if (!remote) return c.json({ error: "key is not a GitHub repository on the board" }, 400);
    const asked = c.req.query("since");
    const since = asked ? Date.parse(asked) : Number.NEGATIVE_INFINITY;
    if (Number.isNaN(since)) return c.json({ error: "since must be a date" }, 400);
    const local = row.local && !mainReadError(row.local) ? row.local : null;
    const clone = local && { path: local.path, branch: remote.defaultBranch ?? null };
    return attempt(c, 502, () => recentGitHubHistory(remote.slug, since, clone));
  });
}
