/** Issues: the issue browser, new issues, one issue and its writes (ADR 0014), and starting work (ADR 0017). */

import type { Context, Hono } from "hono";
import type { LocalRepo, StartedWork } from "../../shared/types.ts";
import { ISSUE_STATES } from "../../shared/types.ts";
import type { AppEnv } from "../app.ts";
import { openIn, startBranch } from "../gitActions.ts";
import { createIssue, issueOptions, listMentions, searchIssues } from "../github.ts";
import {
  changeAssignees,
  changeLabels,
  closeIssue,
  commentOnIssue,
  EditConflict,
  editIssue,
  fetchIssue,
  linkBranch,
  reopenIssue,
} from "../issues.ts";
import { attempt, message, type RouteContext, readBody, searchRequest, strings, unknownRepo } from "./shared.ts";

/** Register the routes of issues. Every one names a repo on the board. */
export function issueRoutes(
  app: Hono<AppEnv>,
  { board, cache, findWorktree, trackedSlug, pullTarget }: RouteContext,
): void {
  // ---- issues ----

  /** Labels and assignable people of one repo, for the new-issue dialog. */
  app.get("/api/issue-options", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c);
    return attempt(c, 502, () => issueOptions(cache, slug));
  });

  /** A page of the issue browser: issues of the given repos matching the filters, from GitHub search. */
  app.get("/api/issues/search", async (c) => {
    const asked = searchRequest(c, ISSUE_STATES, trackedSlug);
    if (asked instanceof Response) return asked;
    return attempt(c, 502, () => searchIssues(asked.filters, asked.page));
  });

  /** Recently updated issues and pull requests of a repo, for the "#" list of a text box. */
  app.get("/api/mentions", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c);
    return attempt(c, 502, () => listMentions(cache, slug));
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

  // ---- one issue (ADR 0014) ----

  const unknownIssue = (c: Context) =>
    c.json({ error: "slug must be a repository on the board and number an issue number" }, 400);

  app.get("/api/issue", async (c) => {
    const target = pullTarget(c.req.query("slug"), c.req.query("number"));
    if (!target) return unknownIssue(c);
    return attempt(c, 502, () => fetchIssue(target.slug, target.number));
  });

  type IssueBody = Record<string, unknown>;
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  const issueActions: Record<string, (slug: string, number: number, body: IssueBody) => Promise<void>> = {
    comment: (slug, number, body) => {
      if (!text(body.body).trim()) throw new Error("The comment is empty");
      return commentOnIssue(slug, number, text(body.body));
    },
    close: (slug, number, body) => {
      const reason = body.reason === "not_planned" ? "not_planned" : body.reason === "completed" ? "completed" : null;
      if (!reason) throw new Error("reason must be completed or not_planned");
      return closeIssue(slug, number, reason, text(body.body));
    },
    reopen: (slug, number, body) => reopenIssue(slug, number, text(body.body)),
    labels: (slug, number, body) => changeLabels(slug, number, strings(body.add), strings(body.remove)),
    assignees: (slug, number, body) => changeAssignees(slug, number, strings(body.add), strings(body.remove)),
    edit: (slug, number, body) => {
      const field = body.field === "title" || body.field === "body" ? body.field : null;
      if (!field) throw new Error("field must be title or body");
      if (field === "title" && !text(body.value).trim()) throw new Error("The issue needs a title");
      return editIssue(
        slug,
        number,
        field,
        field === "title" ? text(body.value).trim() : text(body.value),
        text(body.was),
      );
    },
  };
  for (const [name, run] of Object.entries(issueActions)) {
    app.post(`/api/issue/${name}`, async (c) => {
      const body = await readBody(c);
      const target = pullTarget(body.slug, body.number);
      if (!target) return unknownIssue(c);
      try {
        await run(target.slug, target.number, body);
      } catch (error) {
        return c.json({ error: message(error) }, error instanceof EditConflict ? 409 : 502);
      }
      void board.run("remote").catch(() => undefined);
      return c.json({ ok: true });
    });
  }

  /**
   * Start work on an issue (ADR 0017): a new branch from origin's default branch, checked out in a
   * clean worktree of a clone of the issue's repo or in a new worktree next to the clone, then
   * linked to the issue on GitHub and opened in the editor when asked. Once the branch exists, a
   * failed link or editor is reported as a warning and the branch stays.
   */
  app.post("/api/issue/start", async (c) => {
    const body = await readBody(c);
    const target = pullTarget(body.slug, body.number);
    if (!target) return unknownIssue(c);
    if (typeof body.branch !== "string" || !body.branch) return c.json({ error: "branch must be a name" }, 400);
    const branch = body.branch;
    const ofRepo = (repo: LocalRepo) => repo.slug?.toLowerCase() === target.slug.toLowerCase();
    let clone: string;
    let worktree: string | null = null;
    if (body.worktree === null || body.worktree === undefined) {
      // the first clone, as the board's row of the repo (buildRows), whose path the dialog shows
      const found = board.snapshot.local.find(ofRepo);
      if (!found) return c.json({ error: "This repository has no clone on this machine" }, 400);
      clone = found.path;
    } else {
      const found = findWorktree(body.worktree);
      if (!found || !ofRepo(found.repo)) {
        return c.json({ error: "worktree must be a worktree of this repository" }, 400);
      }
      clone = found.repo.path;
      worktree = found.worktree.path;
    }
    const base = board.snapshot.remote[target.slug.toLowerCase()]?.defaultBranch;
    if (!base) return c.json({ error: "The default branch of this repository is not known yet" }, 400);
    let started: { path: string; sha: string };
    try {
      started = await startBranch(clone, worktree, branch, base);
    } catch (error) {
      return c.json({ error: message(error) }, 500);
    } finally {
      await board.refreshLocal([clone], "layout").catch(() => undefined);
    }
    const warnings: string[] = [];
    if (body.link === true) {
      try {
        await linkBranch(target.slug, target.number, branch, started.sha);
        void board.run("remote").catch(() => undefined);
      } catch (error) {
        warnings.push(`The branch was made, but GitHub did not link it to the issue: ${message(error)}`);
      }
    }
    if (body.open === true) {
      await openIn(started.path, board.config.editor).catch((error) =>
        warnings.push(`Could not open the editor: ${message(error)}`),
      );
    }
    const answer: StartedWork = { path: started.path, branch, warnings };
    return c.json(answer);
  });
}
