/** Repo health checks (ADR 0023), and the one setting they can turn on (ADR 0026). */

import type { Hono } from "hono";
import { remoteKey } from "../../shared/board.ts";
import type { AppEnv } from "../app.ts";
import { healthBranchRules, repoHealth } from "../health.ts";
import { turnOnBranchDeletion } from "../pulls.ts";
import { attempt, message, type RouteContext, readBody, unknownRepo } from "./shared.ts";

/** Register the routes of the repo health checks. */
export function healthRoutes(app: Hono<AppEnv>, { board, trackedSlug, record }: RouteContext): void {
  /**
   * The health checks of every visible repo. `/api/health` is the tray app's probe.
   */
  app.get("/api/repo-health", (c) => attempt(c, 500, () => repoHealth(board.snapshot, board.config)));

  /** Effective ruleset rules are read only when opening one repo's Health tab. */
  app.get("/api/repo/health-rules", (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    const key = slug && remoteKey(board.snapshot.remote, slug);
    if (!slug || !key || board.config.hidden.includes(key)) {
      return c.json({ error: "Choose a visible GitHub repository on the board." }, 400);
    }
    const repo = board.snapshot.remote[key];
    const branch = repo?.defaultBranch;
    if (!branch || repo.error) return c.json({ error: "GitHub's default branch is unavailable." }, 409);
    return attempt(c, 502, () => healthBranchRules(slug, branch));
  });

  /** Turn on GitHub's deleting of merged branches in a repo on the board, for its health check. */
  app.post("/api/repo/delete-merged-branches", async (c) => {
    const body = await readBody(c);
    const slug = trackedSlug(body.slug);
    if (!slug) return unknownRepo(c, [body.slug], trackedSlug);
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
