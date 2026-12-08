/**
 * Pull requests: opening one from a worktree (ADR 0013), the pull request browser, and one pull
 * request and its actions (ADR 0010).
 */

import type { Context, Hono } from "hono";
import { isAttachmentUrl } from "../../shared/markdown.ts";
import { type MergeMethod, PULL_STATES } from "../../shared/types.ts";
import type { AppEnv } from "../app.ts";
import { checkoutPull } from "../gitActions.ts";
import { attachmentLocation, searchPulls } from "../github.ts";
import { headline } from "../history.ts";
import { createPull, planPull, pullDraftMaterial } from "../newPull.ts";
import { commentOnPull, fetchPull, mergePull, pullBlob, reviewPull } from "../pulls.ts";
import { PULL_DRAFT_INSTRUCTIONS, parseCommitMessage, withUserInstructions } from "../summaries.ts";
import { attempt, blob, message, newPullOf, type RouteContext, readBody, searchRequest, sideOf } from "./shared.ts";

const MERGE_METHODS: readonly MergeMethod[] = ["merge", "squash", "rebase"];

/** Register the routes of pull requests. Every one names a repo on the board. */
export function pullRoutes(
  app: Hono<AppEnv>,
  { board, cache, ai, findWorktree, trackedSlug, pullTarget, record }: RouteContext,
): void {
  // ---- new pull requests (ADR 0013) ----

  /** A worktree on the board whose repo is on GitHub and on the board, for opening a pull request. */
  const pullSource = (dir: unknown): { path: string; slug: string; branch: string | null } | null => {
    const found = findWorktree(dir);
    const slug = trackedSlug(found?.repo.slug);
    return found && slug ? { path: found.worktree.path, slug, branch: found.worktree.branch } : null;
  };
  const unknownSource = (c: Context) =>
    c.json({ error: "path must be a worktree on the board of a repository on GitHub" }, 400);
  const wanted = (target: unknown, base: unknown) => ({
    target: typeof target === "string" && target ? target : undefined,
    base: typeof base === "string" && base ? base : undefined,
  });

  /** What a pull request from a worktree's branch would contain, with its warnings. */
  app.get("/api/pull/plan", async (c) => {
    const source = pullSource(c.req.query("path"));
    if (!source) return unknownSource(c);
    const { target, base } = c.req.query();
    return attempt(c, 502, () => planPull(cache, source.path, source.slug, wanted(target, base)));
  });

  /** A title and description for a new pull request, written by the summary provider. */
  app.post("/api/pull/draft", async (c) => {
    const body = await readBody(c);
    const source = pullSource(body.path);
    if (!source) return unknownSource(c);
    const provider = ai(board.config.summaryAi);
    if (!provider) return c.json({ error: "AI summaries are turned off in the settings" }, 400);
    return attempt(c, 502, async () => {
      const plan = await planPull(cache, source.path, source.slug, wanted(body.target, body.base));
      const material = await pullDraftMaterial(source.path, plan);
      const instructions = withUserInstructions(PULL_DRAFT_INSTRUCTIONS, board.config.pullInstructions);
      const draft = parseCommitMessage(await provider.complete(instructions, material));
      if (!draft.title) throw new Error(`${provider.label} did not answer with a title`);
      return { ...draft, provider: provider.label };
    });
  });

  /** Push the worktree's branch if needed and open a pull request from it. */
  app.post("/api/pull/create", async (c) => {
    const body = await readBody(c);
    const source = pullSource(body.path);
    if (!source) return unknownSource(c);
    const request = newPullOf(body, source.path, source.slug);
    if (!request) return c.json({ error: "A base branch and a title are needed" }, 400);
    const fields = {
      type: "pull.create" as const,
      summary: `Opened a pull request: ${headline(request.title)}`,
      repo: source.slug,
      branch: source.branch,
      path: source.path,
    };
    return attempt(c, 502, async () => {
      const created = await record(c, fields, async (known) => {
        const pull = await createPull(cache, source.path, source.slug, request);
        known.repo = pull.slug;
        known.target = `#${pull.number}`;
        known.link = { page: "pull", slug: pull.slug, number: pull.number };
        known.summary = pull.existing
          ? `Found #${pull.number} already open: ${headline(request.title)}`
          : `Opened #${pull.number}: ${headline(request.title)}`;
        return pull;
      });
      void board.refreshLocal([source.path], "clone").catch(() => undefined);
      void board.run("remote").catch(() => undefined);
      return created;
    });
  });

  // ---- pull requests ----

  /** A page of the pull request browser, as the issue browser's. */
  app.get("/api/pulls/search", async (c) => {
    const asked = searchRequest(c, PULL_STATES, trackedSlug);
    if (asked instanceof Response) return asked;
    return attempt(c, 502, () => searchPulls(asked.filters, asked.page));
  });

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

  /** A picture or rich text file a pull request changed, before or after, for a diff. */
  app.get("/api/pull/blob", async (c) => {
    const target = pullTarget(c.req.query("slug"), c.req.query("number"));
    if (!target) return unknownPull(c);
    const side = sideOf(c.req.query("side"));
    if (!side) return c.json({ error: "side must be before or after" }, 400);
    const { file = "", from, head } = c.req.query();
    // kept by the browser only when the address names the head it was read at
    const known = head !== undefined && /^[0-9a-f]{40}$/.test(head) ? head : null;
    return blob(c, side === "before" && from ? from : file, known !== null, () =>
      pullBlob(target.slug, target.number, file, from || null, side, known),
    );
  });

  type PullBody = Record<string, unknown>;
  /**
   * What an action will do: its summary and the work, built only from checked input. Throws on
   * input it refuses, before anything is recorded or sent.
   */
  type Planned = { summary: string; run: () => Promise<void> };
  const pullActions: Record<string, (slug: string, number: number, body: PullBody) => Planned> = {
    comment: (slug, number, body) => {
      const text = typeof body.body === "string" ? body.body.trim() : "";
      if (!text) throw new Error("The comment is empty");
      return { summary: `Commented on #${number}`, run: () => commentOnPull(slug, number, text) };
    },
    approve: (slug, number, body) => ({
      summary: `Approved #${number}`,
      run: () => reviewPull(slug, number, "APPROVE", typeof body.body === "string" ? body.body : ""),
    }),
    "request-changes": (slug, number, body) => {
      const text = typeof body.body === "string" ? body.body.trim() : "";
      if (!text) throw new Error("Say what should change");
      return {
        summary: `Requested changes on #${number}`,
        run: () => reviewPull(slug, number, "REQUEST_CHANGES", text),
      };
    },
    merge: (slug, number, body) => {
      const method = MERGE_METHODS.find((candidate) => candidate === body.method);
      if (!method) throw new Error("method must be merge, squash or rebase");
      const headSha = body.headSha;
      if (typeof headSha !== "string" || !headSha) throw new Error("headSha is missing");
      return { summary: `Merged #${number} (${method})`, run: () => mergePull(slug, number, method, headSha) };
    },
    checkout: (slug, number) => {
      const clone = board.snapshot.local.find((repo) => repo.slug?.toLowerCase() === slug.toLowerCase());
      if (!clone) throw new Error("This repository has no clone on this machine");
      return { summary: `Checked out #${number}`, run: () => checkoutPull(clone.path, number) };
    },
  };
  for (const [name, plan] of Object.entries(pullActions)) {
    app.post(`/api/pull/${name}`, async (c) => {
      const body = await readBody(c);
      const target = pullTarget(body.slug, body.number);
      if (!target) return unknownPull(c);
      let planned: Planned;
      try {
        planned = plan(target.slug, target.number, body);
      } catch (error) {
        return c.json({ error: message(error) }, 400);
      }
      const fields = {
        type: `pull.${name}` as "pull.comment",
        summary: planned.summary,
        repo: target.slug,
        target: `#${target.number}`,
        link: { page: "pull" as const, slug: target.slug, number: target.number },
      };
      return attempt(c, 502, async () => {
        await record(c, fields, planned.run);
        // after the action, so the board's own reads are not recorded as part of it
        const clone = board.snapshot.local.find((repo) => repo.slug?.toLowerCase() === target.slug.toLowerCase());
        if (name === "checkout" && clone) await board.refreshLocal([clone.path], "layout");
        else if (name !== "checkout") void board.run("remote").catch(() => undefined);
      });
    });
  }
}
