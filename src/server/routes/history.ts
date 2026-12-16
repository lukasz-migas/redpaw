/** Action history (ADR 0019): the list of what redpaw did, one entry in full, and clearing it. */

import type { Hono } from "hono";
import { isActionCategory, isActionType, OPERATIONS_WINDOW_MS } from "../../shared/actions.ts";
import type { AppEnv } from "../app.ts";
import type { ActionFilters } from "../history.ts";
import type { RouteContext } from "./shared.ts";

/** A whole number from 0, or undefined when missing; NaN when it is something else. */
const wholeNumber = (value: string | undefined): number | undefined => {
  if (value === undefined || value === "") return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : Number.NaN;
};

/** Register the routes of the action history. */
export function historyRoutes(app: Hono<AppEnv>, { history }: RouteContext): void {
  /**
   * A page of the history, newest first, narrowed by `q`, `category`, `except` (a category to leave
   * out), `type`, `repo`, `failed=1` and
   * `since` (milliseconds); the next page is asked for with `before`, the last id of this one.
   */
  app.get("/api/actions", (c) => {
    const { q, category, except, type, repo, failed } = c.req.query();
    if (category && !isActionCategory(category)) return c.json({ error: "category is not known" }, 400);
    if (except && !isActionCategory(except)) return c.json({ error: "except is not a known category" }, 400);
    if (type && !isActionType(type)) return c.json({ error: "type is not known" }, 400);
    const since = wholeNumber(c.req.query("since"));
    const before = wholeNumber(c.req.query("before"));
    if (Number.isNaN(since) || Number.isNaN(before)) {
      return c.json({ error: "since and before must be whole numbers" }, 400);
    }
    const filters: ActionFilters = {
      q: q || undefined,
      category: isActionCategory(category) ? category : undefined,
      except: isActionCategory(except) ? except : undefined,
      type: isActionType(type) ? type : undefined,
      repo: repo || undefined,
      failed: failed === "1",
      since,
      before,
    };
    return c.json(history.list(filters));
  });

  /**
   * The operations panel (issue #186): bulk runs running or from `since` on (milliseconds, the last
   * day by default) with their number of steps, and the entries since then.
   */
  app.get("/api/operations", (c) => {
    const since = wholeNumber(c.req.query("since"));
    if (Number.isNaN(since)) return c.json({ error: "since must be a whole number" }, 400);
    return c.json(history.operations(since ?? Date.now() - OPERATIONS_WINDOW_MS));
  });

  /** One entry with its error and the commands it ran. */
  app.get("/api/actions/detail", (c) => {
    const id = wholeNumber(c.req.query("id"));
    const detail = id === undefined || Number.isNaN(id) ? null : history.detail(id);
    return detail ? c.json(detail) : c.json({ error: "No such entry" }, 404);
  });

  /**
   * Forget every entry. Only on this machine: a paired device could otherwise hide what it did,
   * leaving no trace of it.
   */
  app.post("/api/actions/clear", (c) => {
    if (c.get("device")) {
      return c.json({ error: "The history can only be cleared on the computer that runs the server" }, 403);
    }
    history.clear();
    return c.json({ ok: true });
  });
}
