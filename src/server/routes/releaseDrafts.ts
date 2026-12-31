/** Read and save GitHub release drafts for repositories on the release train. */

import type { Hono } from "hono";
import { buildRows, mainReadError } from "../../shared/board.ts";
import type { AppEnv } from "../app.ts";
import { isSlug } from "../config.ts";
import { git } from "../git.ts";
import {
  createReleaseDraft,
  editReleaseDraft,
  recentReleases,
  releaseDraftStatus,
  releaseHead,
} from "../releaseDrafts.ts";
import { releaseTrain } from "../releases.ts";
import { attempt, message, type RouteContext, readBody, worktreeFields } from "./shared.ts";

async function validTag(cwd: string, tag: string): Promise<boolean> {
  return (
    Boolean(tag) &&
    (await git(cwd, ["check-ref-format", `refs/tags/${tag}`]).then(
      () => true,
      () => false,
    ))
  );
}

/** Register reads and draft-only writes for the Release train and the repo's Release tab. */
export function releaseDraftRoutes(app: Hono<AppEnv>, { board, record }: RouteContext): void {
  const pending = new Set<string>();
  const target = (key: unknown) => {
    if (typeof key !== "string" || board.config.hidden.includes(key)) return null;
    const row = buildRows(board.snapshot).find((candidate) => candidate.key === key);
    const slug = row?.remote?.slug ?? row?.local?.slug;
    return row?.local && isSlug(slug) ? { local: row.local, slug } : null;
  };

  app.get("/api/releases/draft", async (c) => {
    const repo = target(c.req.query("key"));
    if (!repo) return c.json({ error: "Choose a visible clone with a GitHub repository" }, 400);
    const tag = c.req.query("tag");
    if (tag === undefined) return attempt(c, 502, () => recentReleases(repo.slug));
    if (!(await validTag(repo.local.path, tag))) return c.json({ error: "Give a valid Git tag" }, 400);
    return attempt(c, 502, () => releaseDraftStatus(repo.slug, tag));
  });

  app.post("/api/releases/draft", async (c) => {
    const { key, tag, sha, notes, previous } = await readBody(c);
    const repo = target(key);
    if (!repo) return c.json({ error: "Choose a visible clone with a GitHub repository" }, 400);
    const { local, slug } = repo;
    const edit = previous as { id?: unknown; notes?: unknown } | null;
    if (
      typeof tag !== "string" ||
      typeof sha !== "string" ||
      typeof notes !== "string" ||
      (edit !== null && (!Number.isSafeInteger(edit?.id) || typeof edit?.notes !== "string"))
    ) {
      return c.json({ error: "A tag, target commit, notes and prior draft state are required" }, 400);
    }
    const readError = mainReadError(local);
    if (readError) return c.json({ error: readError }, 409);
    if (!(await validTag(local.path, tag))) return c.json({ error: "Give a valid Git tag" }, 400);
    const claim = `${slug.toLowerCase()}#${tag}`;
    if (pending.has(claim)) return c.json({ error: "This release draft is already being saved" }, 409);
    pending.add(claim);
    try {
      const train = await releaseTrain(board.snapshot, board.config.hidden);
      const assessed = train.find((candidate) => candidate.key === key && candidate.slug === slug);
      if (!assessed) return c.json({ error: "This repository is no longer on the release train" }, 409);
      if (assessed.mode === "ci-release")
        return c.json({ error: "The release workflow owns this GitHub release" }, 409);
      if (
        board.snapshot.releaseRun?.state === "running" &&
        board.snapshot.releaseRun.repos.some((r) => r.key === key)
      ) {
        return c.json({ error: "This repository is part of the release run" }, 409);
      }

      const { release, tagSha } = await releaseDraftStatus(slug, tag);
      if (release && !release.draft) return c.json({ error: `${tag} is already published on GitHub` }, 409);
      if (edit === null) {
        if (release) return c.json({ error: `A draft for ${tag} already exists on GitHub` }, 409);
        const assessedSha = tag === assessed.tag ? (assessed.tagSha ?? assessed.sha) : assessed.sha;
        if (!assessedSha || sha !== assessedSha || sha !== (tagSha ?? (await releaseHead(slug)))) {
          return c.json(
            { error: "The assessed target has changed. Fetch the repository and check the target again." },
            409,
          );
        }
      } else if (!release || release.id !== edit.id || release.notes !== edit.notes || release.sha !== sha) {
        return c.json(
          { error: "The GitHub draft changed. Reload it and review its notes and target before saving." },
          409,
        );
      }

      try {
        await record(
          c,
          {
            type: "git.release-draft",
            summary: `${release ? "Saved release notes for" : "Created release draft for"} ${tag}`,
            ...worktreeFields(local, null),
            target: tag,
          },
          async () => {
            if (release) await editReleaseDraft(slug, release.id, notes);
            else await createReleaseDraft(slug, tag, sha, notes);
          },
        );
      } catch (error) {
        // A rejected or interrupted create may still leave a release on GitHub. Never retry it here.
        if (!release) {
          const current = await releaseDraftStatus(slug, tag).catch(() => null);
          if (current?.release) {
            const state = current.release.draft ? "a draft" : "a published release";
            return c.json({ error: `GitHub now has ${state} for ${tag}. Review it before making changes.` }, 409);
          }
        }
        throw error;
      }
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: message(error) }, 502);
    } finally {
      pending.delete(claim);
    }
  });
}
