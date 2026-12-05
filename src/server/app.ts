/**
 * HTTP API. Every write is a fixed operation on a worktree or a GitHub repo that is already on
 * the board; no route runs a command or touches a path or repo taken on trust from a request.
 */

import { type Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { localKey } from "../shared/board.ts";
import { isAttachmentUrl } from "../shared/markdown.ts";
import type { LocalRepo, MergeMethod, RunAction, WorktreeState } from "../shared/types.ts";
import type { Board } from "./board.ts";
import type { CiProvider } from "./ci.ts";
import type { Cache } from "./config.ts";
import { isSlug, normaliseConfig } from "./config.ts";
import { bulk, checkoutPull, commit, fetchRepo, listChanges, openIn, pull, push } from "./gitActions.ts";
import { attachmentLocation, createIssue, issueOptions, listBranches } from "./github.ts";
import { commentOnPull, fetchPull, mergePull, reviewPull } from "./pulls.ts";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MERGE_METHODS: readonly MergeMethod[] = ["merge", "squash", "rebase"];

function isLocal(value: string | undefined, isUrl: boolean): boolean {
  if (!value) return false;
  try {
    return LOCAL_HOSTS.has(new URL(isUrl ? value : `http://${value}`).hostname);
  } catch {
    return false;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

async function readBody(c: Context): Promise<Record<string, unknown>> {
  const value: unknown = await c.req.json().catch(() => null);
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** Build the API. The server only listens on loopback; these checks also stop other web pages from calling it. */
export function createApp(board: Board, cache: Cache, ci: CiProvider): Hono {
  const app = new Hono();

  /** The worktree a request names, if the board knows it. Requests never reach any other folder. */
  const findWorktree = (dir: unknown): { repo: LocalRepo; worktree: WorktreeState } | null => {
    for (const repo of board.snapshot.local) {
      const worktree = repo.worktrees.find((candidate) => candidate.path === dir);
      if (worktree) return { repo, worktree };
    }
    return null;
  };

  /** A repo's slug as GitHub spells it, if the repo is on the board. Requests never reach any other repo. */
  const trackedSlug = (slug: unknown): string | null =>
    isSlug(slug) ? (board.snapshot.remote[slug.toLowerCase()]?.slug ?? null) : null;

  const unknownWorktree = (c: Context) => c.json({ error: "path is not a worktree on the board" }, 400);
  const unknownRepo = (c: Context) => c.json({ error: "slug is not a repository on the board" }, 400);

  /** Answer with the action's result, or with its error under the given status. */
  const attempt = async (c: Context, status: 500 | 502, action: () => Promise<unknown>) => {
    try {
      return c.json((await action()) ?? { ok: true });
    } catch (error) {
      return c.json({ error: message(error) }, status);
    }
  };

  app.use("/api/*", async (c, next) => {
    // Host must be loopback (blocks DNS rebinding); a cross-site Origin is refused (blocks CSRF).
    const origin = c.req.header("origin");
    if (!isLocal(c.req.header("host"), false) || (origin && !isLocal(origin, true))) {
      return c.json({ error: "Only local requests are allowed" }, 403);
    }
    await next();
  });

  app.get("/api/snapshot", (c) => c.json(board.snapshot));

  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      await stream.writeSSE({ event: "snapshot", data: JSON.stringify(board.snapshot) });
      const unsubscribe = board.subscribe((patch) => {
        void stream.writeSSE({ event: "patch", data: JSON.stringify(patch) });
      });
      await new Promise<void>((resolve) => stream.onAbort(resolve));
      unsubscribe();
    }),
  );

  app.get("/api/config", (c) => c.json(board.config));

  app.put("/api/config", async (c) => {
    const config = normaliseConfig(await c.req.json().catch(() => null));
    board.setConfig(config);
    return c.json(config);
  });

  app.post("/api/refresh", async (c) => {
    await board.refresh();
    return c.json({ ok: true });
  });

  // ---- local git ----

  /** Changed and untracked files of one worktree, for the commit dialog. */
  app.get("/api/git/changes", async (c) => {
    const found = findWorktree(c.req.query("path"));
    if (!found) return unknownWorktree(c);
    return attempt(c, 500, () => listChanges(found.worktree.path));
  });

  /** Commit the chosen files, whole, and optionally push. */
  app.post("/api/git/commit", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    const { path } = found.worktree;
    return attempt(c, 500, async () => {
      try {
        await commit(path, strings(body.files), typeof body.message === "string" ? body.message : "");
        if (body.push === true) await push(path);
      } finally {
        await board.run("local"); // also after a failure: the commit may have landed before the push failed
      }
    });
  });

  const worktreeActions = { push, pull } as const;
  for (const name of ["push", "pull"] as const) {
    app.post(`/api/git/${name}`, async (c) => {
      const found = findWorktree((await readBody(c)).path);
      if (!found) return unknownWorktree(c);
      return attempt(c, 500, async () => {
        await worktreeActions[name](found.worktree.path);
        await board.run("local");
      });
    });
  }

  /** Fetch all remotes of the repo that owns the given worktree. */
  app.post("/api/git/fetch", async (c) => {
    const found = findWorktree((await readBody(c)).path);
    if (!found) return unknownWorktree(c);
    return attempt(c, 500, async () => {
      await fetchRepo(found.repo.path);
      await board.run("local");
    });
  });

  /** "Fetch all" and "pull all" across every repo that is not hidden. */
  app.post("/api/git/bulk", async (c) => {
    const { action } = await readBody(c);
    if (action !== "fetch" && action !== "pull") {
      return c.json({ error: "action must be fetch or pull" }, 400);
    }
    const hidden = new Set(board.config.hidden);
    const repos = board.snapshot.local.filter((repo) => !hidden.has(localKey(repo)));
    return attempt(c, 500, async () => {
      const results = await bulk(action, repos);
      await board.run("local");
      return results;
    });
  });

  /** Open a worktree in the editor or terminal chosen in the settings. */
  app.post("/api/open", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    if (body.target !== "editor" && body.target !== "terminal") {
      return c.json({ error: "target must be editor or terminal" }, 400);
    }
    const choice = body.target === "editor" ? board.config.editor : board.config.terminal;
    return attempt(c, 500, () => openIn(found.worktree.path, choice));
  });

  // ---- CI ----

  /** Workflows and branches of one repo, for the pin picker. */
  app.get("/api/workflows", async (c) => {
    const slug = c.req.query("slug");
    if (!isSlug(slug)) return c.json({ error: "slug must be owner/name" }, 400);
    return attempt(c, 502, async () => {
      const [workflows, branches] = await Promise.all([ci.listWorkflows(slug), listBranches(cache, slug)]);
      return { workflows, branches };
    });
  });

  const runActions: Record<RunAction, (slug: string, runId: number) => Promise<void>> = {
    rerun: (slug, runId) => ci.rerun(slug, runId, false),
    "rerun-failed": (slug, runId) => ci.rerun(slug, runId, true),
    cancel: (slug, runId) => ci.cancel(slug, runId),
  };
  for (const [name, run] of Object.entries(runActions)) {
    app.post(`/api/runs/${name}`, async (c) => {
      const body = await readBody(c);
      const slug = trackedSlug(body.slug);
      if (!slug) return unknownRepo(c);
      const runId = body.runId;
      if (typeof runId !== "number" || !Number.isSafeInteger(runId)) {
        return c.json({ error: "runId must be a number" }, 400);
      }
      return attempt(c, 502, async () => {
        await run(slug, runId);
        await board.run("pins");
      });
    });
  }

  // ---- issues ----

  /** Labels and assignable people of one repo, for the new-issue dialog. */
  app.get("/api/issue-options", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c);
    return attempt(c, 502, () => issueOptions(cache, slug));
  });

  app.post("/api/issues", async (c) => {
    const body = await readBody(c);
    const slug = trackedSlug(body.slug);
    if (!slug) return unknownRepo(c);
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) return c.json({ error: "The issue needs a title" }, 400);
    return attempt(c, 502, async () => {
      const created = await createIssue({
        slug,
        title,
        body: typeof body.body === "string" ? body.body : "",
        labels: strings(body.labels),
        assignees: strings(body.assignees),
      });
      void board.run("remote").catch(() => undefined);
      return created;
    });
  });

  // ---- pull requests ----

  const pullTarget = (slug: unknown, number: unknown): { slug: string; number: number } | null => {
    const tracked = trackedSlug(slug);
    const parsed = typeof number === "string" ? Number(number) : number;
    if (!tracked || typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed <= 0) return null;
    return { slug: tracked, number: parsed };
  };
  const unknownPull = (c: Context) =>
    c.json({ error: "slug must be a repository on the board and number a pull request number" }, 400);

  app.get("/api/pull", async (c) => {
    const target = pullTarget(c.req.query("slug"), c.req.query("number"));
    if (!target) return unknownPull(c);
    return attempt(c, 502, () => fetchPull(target.slug, target.number));
  });

  // Pictures uploaded to GitHub need a login in private repos. The browser has none, so it asks
  // here and is sent on to the signed address GitHub gives the token. Only upload addresses pass.
  app.get("/api/image", async (c) => {
    const url = c.req.query("url");
    if (!isAttachmentUrl(url)) return c.json({ error: "url must be a file uploaded to GitHub" }, 400);
    try {
      const location = await attachmentLocation(url);
      return location ? c.redirect(location, 302) : c.json({ error: "GitHub did not return the file" }, 404);
    } catch (error) {
      return c.json({ error: message(error) }, 502);
    }
  });

  type PullBody = Record<string, unknown>;
  const pullActions: Record<string, (slug: string, number: number, body: PullBody) => Promise<void>> = {
    comment: (slug, number, body) => {
      const text = typeof body.body === "string" ? body.body.trim() : "";
      if (!text) throw new Error("The comment is empty");
      return commentOnPull(slug, number, text);
    },
    approve: (slug, number, body) =>
      reviewPull(slug, number, "APPROVE", typeof body.body === "string" ? body.body : ""),
    "request-changes": (slug, number, body) => {
      const text = typeof body.body === "string" ? body.body.trim() : "";
      if (!text) throw new Error("Say what should change");
      return reviewPull(slug, number, "REQUEST_CHANGES", text);
    },
    merge: (slug, number, body) => {
      const method = MERGE_METHODS.find((candidate) => candidate === body.method);
      if (!method) throw new Error("method must be merge, squash or rebase");
      if (typeof body.headSha !== "string" || !body.headSha) throw new Error("headSha is missing");
      return mergePull(slug, number, method, body.headSha);
    },
    checkout: async (slug, number) => {
      const clone = board.snapshot.local.find((repo) => repo.slug?.toLowerCase() === slug.toLowerCase());
      if (!clone) throw new Error("This repository has no clone on this machine");
      await checkoutPull(clone.path, number);
      await board.run("local");
    },
  };
  for (const [name, run] of Object.entries(pullActions)) {
    app.post(`/api/pull/${name}`, async (c) => {
      const body = await readBody(c);
      const target = pullTarget(body.slug, body.number);
      if (!target) return unknownPull(c);
      return attempt(c, 502, async () => {
        await run(target.slug, target.number, body);
        if (name !== "checkout") void board.run("remote").catch(() => undefined);
      });
    });
  }

  return app;
}
