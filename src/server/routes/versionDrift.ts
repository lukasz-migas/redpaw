import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { buildRows } from "../../shared/board.ts";
import type { AppEnv } from "../app.ts";
import { loadBump, type SavedBump, saveBump, versionDrift } from "../versionDrift.ts";
import { attempt, message, type RouteContext, readBody } from "./shared.ts";

/** Register the drift report and the resumable plan for one upstream package. */
export function driftRoutes(app: Hono<AppEnv>, { board }: RouteContext, file: string | null): void {
  let run: SavedBump | null | undefined;
  const current = () => {
    if (run === undefined) run = loadBump(file);
    return run;
  };
  const measure = () => versionDrift(board.snapshot, board.config.hidden, current());
  const store = (next: SavedBump | null) => {
    saveBump(file, next);
    run = next;
  };

  app.get("/api/releases/drift", (c) => attempt(c, 500, measure));

  app.post("/api/releases/drift/start", async (c) => {
    const body = await readBody(c);
    const keys = new Set(Array.isArray(body.repos) ? body.repos : []);
    if (!keys.size || [...keys].some((key) => typeof key !== "string")) {
      return c.json({ error: "Select at least one downstream repo" }, 400);
    }
    try {
      if (current()) return c.json({ error: "End the current bump run first" }, 409);
      const { groups } = await measure();
      const group = groups.find(
        ({ upstream, package: name, tag, ecosystem }) =>
          upstream === body.upstream && name === body.package && tag === body.tag && ecosystem === body.ecosystem,
      );
      const repos = group?.repos.filter((repo) => keys.has(repo.key));
      if (!group || !repos || repos.length !== keys.size) {
        return c.json({ error: "Version drift changed. Refresh the list and review the affected repos." }, 409);
      }
      if (current()) return c.json({ error: "End the current bump run first" }, 409);
      const { repos: _, ...target } = group;
      store({ id: randomUUID(), target, repos: repos.map(({ key, name }) => ({ key, name })) });
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: message(error) }, 500);
    }
  });

  app.post("/api/releases/drift/worktree", async (c) => {
    const { id, key, worktree } = await readBody(c);
    try {
      const active = current();
      if (!active || active.id !== id) return c.json({ error: "The bump run has changed" }, 409);
      const repo = active.repos.find((repo) => repo.key === key);
      const row = buildRows(board.snapshot).find((row) => row.key === key);
      if (
        !repo ||
        !row ||
        board.config.hidden.includes(row.key) ||
        typeof worktree !== "string" ||
        !row.local?.worktrees.some(({ path }) => path === worktree)
      ) {
        return c.json({ error: "Choose a worktree of a repo in this bump run" }, 400);
      }
      store({ ...active, repos: active.repos.map((item) => (item === repo ? { ...item, worktree } : item)) });
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: message(error) }, 500);
    }
  });

  app.post("/api/releases/drift/end", async (c) => {
    const { id } = await readBody(c);
    try {
      const active = current();
      if (!active || active.id !== id) return c.json({ error: "The bump run has changed" }, 409);
      store(null);
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: message(error) }, 500);
    }
  });
}
