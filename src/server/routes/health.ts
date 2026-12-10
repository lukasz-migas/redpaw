/** Repo health checks (ADR 0023), and the one setting they can turn on (ADR 0025). */

import type { Hono } from "hono";
import type { AppEnv } from "../app.ts";
import { repoHealth } from "../health.ts";
import { turnOnBranchDeletion } from "../pulls.ts";
import { attempt, message, type RouteContext, readBody } from "./shared.ts";

/** Register the routes of the repo health checks. */
export function healthRoutes(app: Hono<AppEnv>, { board, trackedSlug, record }: RouteContext): void {
  /**
   * The health checks of every visible clone, read from its default branch as last fetched. Not
   * `/api/health`, which the tray app probes (ADR 0015).
   */
  app.get("/api/repo-health", (c) => attempt(c, 500, () => repoHealth(board.snapshot, board.config)));

  /** Turn on GitHub's deleting of merged branches in a repo on the board, for its health check. */
  app.post("/api/repo/delete-merged-branches", async (c) => {
    const slug = trackedSlug((await readBody(c)).slug);
    if (!slug) return c.json({ error: "slug must be a repository on the board" }, 400);
    const fields = {
      type: "pull.auto-delete-branches" as const,
      summary: "Turned on deleting merged branches on GitHub",
      repo: slug,
    };
    try {
      await record(c, fields, () => turnOnBranchDeletion(slug));
    } catch (error) {
      return c.json({ error: message(error) }, 502);
    }
    // the board reads the setting again, and the health check follows
    void board.refreshRemote([slug]).catch(() => undefined);
    return c.json({ ok: true });
  });
}
