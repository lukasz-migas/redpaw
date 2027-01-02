/** Preview and prune merged branches in a GitHub repository on the board. */

import type { Hono } from "hono";
import { stream } from "hono/streaming";
import { type BulkEvent, REMOTE_PRUNE_BATCH_LIMIT, type RemotePruneRequest } from "../../shared/types.ts";
import type { AppEnv } from "../app.ts";
import { newBatch } from "../history.ts";
import { pruneRemoteBranch, remotePruneCandidates } from "../remotePrune.ts";
import { attempt, message, type RouteContext, readBody, unknownRepo } from "./shared.ts";

/** Register the read-only preview and the explicit batch delete. */
export function remotePruneRoutes(app: Hono<AppEnv>, { cache, history, record, trackedSlug }: RouteContext): void {
  app.get("/api/repo/prune-branches", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c, [c.req.query("slug")], trackedSlug);
    return attempt(c, 502, () => remotePruneCandidates(cache, slug));
  });

  app.post("/api/repo/prune-branches", async (c) => {
    const body = await readBody(c);
    const slug = trackedSlug(body.slug);
    if (!slug) return unknownRepo(c, [body.slug], trackedSlug);
    const items: unknown[] = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0 || items.length > REMOTE_PRUNE_BATCH_LIMIT) {
      return c.json({ error: `items must list 1 to ${REMOTE_PRUNE_BATCH_LIMIT} GitHub branches` }, 400);
    }
    const selected = new Map<string, RemotePruneRequest>();
    for (const item of items) {
      const { branch, sha } = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
      if (typeof branch !== "string" || !branch || typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
        return c.json({ error: "Each item needs a branch name and a full commit SHA" }, 400);
      }
      if (selected.has(branch)) return c.json({ error: `${branch} is listed twice` }, 400);
      selected.set(branch, { branch, sha });
    }

    const batch = newBatch("Prune GitHub branches");
    c.header("Content-Type", "application/x-ndjson");
    return stream(c, async (out) => {
      const send = (event: BulkEvent) => out.writeln(JSON.stringify(event));
      history.startBatch(batch, selected.size);
      try {
        await send({ total: selected.size });
        for (const item of selected.values()) {
          const name = item.branch;
          const fields = {
            type: "git.prune-remote" as const,
            summary: `Could not delete ${name} on GitHub`,
            repo: slug,
            branch: name,
            batch,
          };
          try {
            await record(c, fields, async (known) => {
              await pruneRemoteBranch(slug, item);
              known.summary = `Deleted ${name} on GitHub`;
            });
            await send({ result: { path: slug, name, ok: true, message: "Deleted on GitHub" } });
          } catch (error) {
            await send({ result: { path: slug, name, ok: false, message: message(error) } });
          }
        }
      } finally {
        history.endBatch(batch);
      }
    });
  });
}
