/** Repo health checks (ADR 0022). */

import type { Hono } from "hono";
import type { AppEnv } from "../app.ts";
import { repoHealth } from "../health.ts";
import { attempt, type RouteContext } from "./shared.ts";

/** Register the routes of the repo health checks. */
export function healthRoutes(app: Hono<AppEnv>, { board }: RouteContext): void {
  /**
   * The health checks of every visible clone, read from its default branch as last fetched. Not
   * `/api/health`, which the tray app probes (ADR 0015).
   */
  app.get("/api/repo-health", (c) => attempt(c, 500, () => repoHealth(board.snapshot, board.config)));
}
