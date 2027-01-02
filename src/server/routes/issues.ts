/** Issues: the issue browser, new issues, one issue and its writes (ADR 0014), and starting work (ADR 0017). */

import type { Context, Hono } from "hono";
import { remoteKey, sameRepo } from "../../shared/board.ts";
import type { BulkIssueResult, LocalRepo, StartedWork } from "../../shared/types.ts";
import { BULK_ISSUE_ACTIONS, BULK_ISSUE_LIMIT, ISSUE_STATES } from "../../shared/types.ts";
import type { AppEnv } from "../app.ts";
import { openIn, startBranch } from "../gitActions.ts";
import { createIssue, issueOptions, listMentions, searchIssues } from "../github.ts";
import { headline, newBatch, Refusal } from "../history.ts";
import {
  CommentNotPosted,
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
  { board, cache, findWorktree, withWorktree, trackedSlug, pullTarget, record, history }: RouteContext,
): void {
  // ---- issues ----

  /** Labels and assignable people of one repo, for the new-issue dialog. */
  app.get("/api/issue-options", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c, [c.req.query("slug")], trackedSlug);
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
    if (!slug) return unknownRepo(c, [c.req.query("slug")], trackedSlug);
    return attempt(c, 502, () => listMentions(cache, slug));
  });

  app.post("/api/issues", async (c) => {
    const body = await readBody(c);
    const slug = trackedSlug(body.slug);
    if (!slug) return unknownRepo(c, [body.slug], trackedSlug);
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) return c.json({ error: "The issue needs a title" }, 400);
    const fields = { type: "issue.create" as const, summary: `Opened an issue: ${headline(title)}`, repo: slug };
    return attempt(c, 502, async () => {
      const created = await record(c, fields, async (known) => {
        const issue = await createIssue({
          slug,
          title,
          body: typeof body.body === "string" ? body.body : "",
          labels: strings(body.labels),
          assignees: strings(body.assignees),
        });
        known.summary = `Opened #${issue.number}: ${headline(title)}`;
        known.target = `#${issue.number}`;
        known.link = { page: "issue", slug, number: issue.number };
        return issue;
      });
      void board.refreshRemote([slug], { inbox: true }).catch(() => undefined);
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
  /** "+a, -b" for the labels or people a request adds and removes. */
  const changes = (add: string[], remove: string[]): string =>
    [...add.map((name) => `+${name}`), ...remove.map((name) => `-${name}`)].join(", ");
  /**
   * What an action will do: its summary and the work, built only from checked input. Throws on
   * input it refuses, before anything is recorded or sent.
   */
  type Planned = { summary: string; run: () => Promise<void> };
  const issueActions: Record<string, (slug: string, number: number, body: IssueBody) => Planned> = {
    comment: (slug, number, body) => {
      if (!text(body.body).trim()) throw new Error("The comment is empty");
      return { summary: `Commented on #${number}`, run: () => commentOnIssue(slug, number, text(body.body)) };
    },
    close: (slug, number, body) => {
      const reason = body.reason === "not_planned" ? "not_planned" : body.reason === "completed" ? "completed" : null;
      if (!reason) throw new Error("reason must be completed or not_planned");
      return {
        summary: `Closed #${number} as ${reason === "not_planned" ? "not planned" : "completed"}`,
        run: () => closeIssue(slug, number, reason, text(body.body)),
      };
    },
    reopen: (slug, number, body) => ({
      summary: `Reopened #${number}`,
      run: () => reopenIssue(slug, number, text(body.body)),
    }),
    labels: (slug, number, body) => {
      const [add, remove] = [strings(body.add), strings(body.remove)];
      return {
        summary: `Changed the labels of #${number} (${changes(add, remove)})`,
        run: () => changeLabels(slug, number, add, remove),
      };
    },
    assignees: (slug, number, body) => {
      const [add, remove] = [strings(body.add), strings(body.remove)];
      return {
        summary: `Changed the assignees of #${number} (${changes(add, remove)})`,
        run: () => changeAssignees(slug, number, add, remove),
      };
    },
    edit: (slug, number, body) => {
      const field = body.field === "title" || body.field === "body" ? body.field : null;
      if (!field) throw new Error("field must be title or body");
      if (field === "title" && !text(body.value).trim()) throw new Error("The issue needs a title");
      return {
        summary: `Edited the ${field === "title" ? "title" : "description"} of #${number}`,
        run: () =>
          editIssue(
            slug,
            number,
            field,
            field === "title" ? text(body.value).trim() : text(body.value),
            text(body.was),
          ),
      };
    },
  };
  /** The history entry of one issue action. */
  const actionFields = (name: string, target: { slug: string; number: number }, summary: string) => ({
    type: `issue.${name}` as "issue.comment",
    summary,
    repo: target.slug,
    target: `#${target.number}`,
    link: { page: "issue" as const, slug: target.slug, number: target.number },
  });

  /** The name of each bulk write in the action history, over the entries of its issues. */
  const BULK_LABEL: Record<(typeof BULK_ISSUE_ACTIONS)[number], string> = {
    comment: "Comment on issues",
    close: "Close issues",
    reopen: "Reopen issues",
    labels: "Label issues",
    assignees: "Assign issues",
  };

  /**
   * One write to many issues (ADR 0024): comment, close, reopen, labels or assignees, with the same body as
   * the one-issue route. The issues are changed one after another, as GitHub asks of writes, each
   * kept in the action history; one that fails does not stop the others. The board reads GitHub
   * once, after the last.
   */
  app.post("/api/issues/bulk", async (c) => {
    const body = await readBody(c);
    const action = BULK_ISSUE_ACTIONS.find((name) => name === body.action);
    if (!action) return c.json({ error: `action must be ${BULK_ISSUE_ACTIONS.join(", ")}` }, 400);
    const asked = Array.isArray(body.issues) ? (body.issues as Record<string, unknown>[]) : [];
    if (asked.length === 0 || asked.length > BULK_ISSUE_LIMIT) {
      return c.json({ error: `issues must name 1 to ${BULK_ISSUE_LIMIT} issues` }, 400);
    }
    const targets = new Map<string, { slug: string; number: number }>();
    for (const issue of asked) {
      const target = pullTarget(issue?.slug, issue?.number);
      if (!target) return unknownIssue(c);
      // an issue named twice is written once
      targets.set(`${target.slug.toLowerCase()}#${target.number}`, target);
    }
    const plan = issueActions[action] as (typeof issueActions)[string];
    const planned: { target: { slug: string; number: number }; plan: Planned }[] = [];
    for (const target of targets.values()) {
      try {
        planned.push({ target, plan: plan(target.slug, target.number, body) });
      } catch (error) {
        return c.json({ error: message(error) }, 400);
      }
    }
    const batch = newBatch(BULK_LABEL[action]);
    const results: BulkIssueResult[] = [];
    history.startBatch(batch, planned.length);
    try {
      for (const { target, plan } of planned) {
        try {
          await record(c, { ...actionFields(action, target, plan.summary), batch }, plan.run);
          results.push({ ...target, error: null });
        } catch (error) {
          results.push({ ...target, error: message(error) });
        }
      }
    } finally {
      history.endBatch(batch);
    }
    const slugs = [...new Set(planned.map(({ target }) => target.slug))];
    void board.refreshRemote(slugs, { inbox: true }).catch(() => undefined);
    return c.json(results);
  });

  for (const [name, plan] of Object.entries(issueActions)) {
    app.post(`/api/issue/${name}`, async (c) => {
      const body = await readBody(c);
      const target = pullTarget(body.slug, body.number);
      if (!target) return unknownIssue(c);
      let planned: Planned;
      try {
        planned = plan(target.slug, target.number, body);
      } catch (error) {
        return c.json({ error: message(error) }, 400);
      }
      try {
        await record(c, actionFields(name, target, planned.summary), planned.run);
      } catch (error) {
        // the state changed and only the comment failed: the board shows the new state
        if (error instanceof CommentNotPosted) {
          void board.refreshRemote([target.slug], { inbox: true }).catch(() => undefined);
        }
        return c.json({ error: message(error) }, error instanceof EditConflict ? 409 : 502);
      }
      void board.refreshRemote([target.slug], { inbox: true }).catch(() => undefined);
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
    const ofRepo = (repo: LocalRepo) => sameRepo(board.snapshot.remote, repo.slug, target.slug);
    let clone: string;
    let worktree: string | null = null;
    if (body.worktree === null || body.worktree === undefined) {
      // the first clone, as the board's row of the repo (buildRows), whose path the dialog shows
      const found = board.snapshot.local.find(ofRepo);
      if (!found) return c.json({ error: "This repository has no clone on this machine" }, 400);
      if (found.error) return c.json({ error: "The clone could not be read" }, 409);
      clone = found.path;
    } else {
      const found = findWorktree(body.worktree);
      if (!found || !ofRepo(found.repo)) {
        return c.json({ error: "worktree must be a worktree of this repository" }, 400);
      }
      clone = found.repo.path;
      worktree = found.worktree.path;
    }
    const base = board.snapshot.remote[remoteKey(board.snapshot.remote, target.slug)]?.defaultBranch;
    if (!base) return c.json({ error: "The default branch of this repository is not known yet" }, 400);
    const issueLink = { page: "issue" as const, slug: target.slug, number: target.number };
    const fields = {
      type: "git.start-work" as const,
      summary: `Started ${branch} for #${target.number}`,
      repo: target.slug,
      branch,
      path: worktree ?? clone,
      target: `#${target.number}`,
      link: issueLink,
    };
    let started: { path: string; sha: string };
    try {
      started = await record(c, fields, async (known) => {
        const start = () => startBranch(clone, worktree, branch, base);
        const result = await (worktree ? withWorktree(worktree, start) : start());
        known.path = result.path;
        if (!worktree) known.summary += " in a new worktree";
        return result;
      });
    } catch (error) {
      return c.json({ error: message(error) }, error instanceof Refusal ? 400 : 500);
    } finally {
      await board.refreshLocal([clone], "layout").catch(() => undefined);
    }
    const warnings: string[] = [];
    if (body.link === true) {
      try {
        const linkFields = {
          type: "issue.link" as const,
          summary: `Linked ${branch} to #${target.number}`,
          repo: target.slug,
          branch,
          target: `#${target.number}`,
          link: issueLink,
        };
        await record(c, linkFields, () => linkBranch(target.slug, target.number, branch, started.sha));
        void board.refreshRemote([target.slug], { inbox: true }).catch(() => undefined);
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
