/**
 * Pull requests: opening one from a worktree (ADR 0013), the pull request browser, one pull
 * request and its actions (ADR 0010), and pull requests merged in a batch: dependency updates
 * (ADR 0022) or those picked from the list (ADR 0033).
 */

import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { stream } from "hono/streaming";
import { atPullHead, mainReadError, remoteKey, sameRepo, worktreeClonePaths, worktreeDir } from "../../shared/board.ts";
import { isAttachmentUrl } from "../../shared/markdown.ts";
import type { FollowUpRequest } from "../../shared/pullFollowUp.ts";
import {
  type BulkEvent,
  type DepTarget,
  describeRetry,
  MERGE_BATCH_LIMIT,
  type MergeMethod,
  PULL_STATES,
} from "../../shared/types.ts";
import { afterMergeInBackground } from "../afterMerge.ts";
import type { AppEnv } from "../app.ts";
import { rerunFailedAtHead } from "../ci.ts";
import { autoMergeDepPull, fetchDepUpdates, fetchMergePreviews, mergeDepPull, mergePickedPull } from "../depUpdates.ts";
import { checkoutPull, pullConflicts } from "../gitActions.ts";
import { attachmentLocation, listBranches, searchPulls } from "../github.ts";
import type { SetResult } from "../greenMerge.ts";
import { headline, newBatch, Refusal } from "../history.ts";
import { CommentNotPosted, changeAssignees, changeLabels, EditConflict, editIssue } from "../issues.ts";
import { createPull, planPull, pullDraftMaterial } from "../newPull.ts";
import { isSha, prepareFollowUp, previewFollowUp, readMergedPullSource } from "../pullFollowUp.ts";
import {
  addPullReviewLine,
  changePullBase,
  changePullReviewThread,
  changeReviewers,
  commentOnPull,
  deleteMergedBranch,
  deletePullBranch,
  disablePullAutoMerge,
  enablePullAutoMerge,
  fetchBehind,
  fetchPull,
  mergeCheckedPull,
  PullChanged,
  pullBlob,
  pullChanges,
  pullText,
  reRequestReviews,
  reviewPullFromConversation,
  setFileViewed,
  setPullDraft,
  setPullState,
  submitPendingPullReview,
  updatePullBranch,
} from "../pulls.ts";
import { Queued, type RetrySpec } from "../retryQueue.ts";
import { planStack, stackPull, unstackPulls } from "../stacks.ts";
import { PULL_DRAFT_INSTRUCTIONS, parseCommitMessage, withUserInstructions } from "../summaries.ts";
import {
  attempt,
  blob,
  message,
  newPullOf,
  pullNumbers,
  type RouteContext,
  readBody,
  searchRequest,
  sideOf,
  strings,
  unknownRepo,
  unreadableWorktree,
} from "./shared.ts";

const MERGE_METHODS: readonly MergeMethod[] = ["merge", "squash", "rebase"];

/** A full commit id, the only form a commit is named by in a request. */
const FULL_SHA = /^[0-9a-f]{40}$/;

/** "+a, -b" for the labels or people a request adds and removes. */
const changes = (add: string[], remove: string[]): string =>
  [...add.map((name) => `+${name}`), ...remove.map((name) => `-${name}`)].join(", ");

/** Pull requests one behind count request may ask about. */
const MAX_BEHIND = 50;

/** Register the routes of pull requests. Every one names a repo on the board. */
export function pullRoutes(
  app: Hono<AppEnv>,
  {
    board,
    cache,
    ai,
    findWorktree,
    withWorktree,
    trackedSlug,
    pullTarget,
    record,
    greenMerger,
    history,
    retries,
  }: RouteContext,
): void {
  /** The first clone of the repo `slug` on this machine. */
  const cloneOf = (slug: string) =>
    board.snapshot.local.find((repo) => sameRepo(board.snapshot.remote, repo.slug, slug));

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
    const fields = {
      type: "ai.pull-draft" as const,
      summary: `Pull request title and description by ${provider.label}`,
      repo: source.slug,
      branch: source.branch,
      path: source.path,
    };
    return attempt(c, 502, () =>
      record(c, fields, async (known) => {
        const plan = await planPull(cache, source.path, source.slug, wanted(body.target, body.base));
        const material = await pullDraftMaterial(source.path, plan);
        const instructions = withUserInstructions(PULL_DRAFT_INSTRUCTIONS, board.config.pullInstructions);
        const draft = parseCommitMessage(await provider.complete(instructions, material));
        if (!draft.title) throw new Error(`${provider.label} did not answer with a title`);
        known.summary = `${fields.summary}: ${headline(draft.title)}`;
        return { ...draft, provider: provider.label };
      }),
    );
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
      const created = await withWorktree(source.path, () =>
        record(c, fields, async (known) => {
          const pull = await createPull(cache, source.path, source.slug, request);
          known.repo = pull.slug;
          known.target = `#${pull.number}`;
          known.link = { page: "pull", slug: pull.slug, number: pull.number };
          known.summary = pull.existing
            ? `Found #${pull.number} already open: ${headline(request.title)}`
            : `Opened #${pull.number}: ${headline(request.title)}`;
          return pull;
        }),
      );
      void board.refreshLocal([source.path], "clone").catch(() => undefined);
      void board.refreshRemote([created.slug], { inbox: true }).catch(() => undefined);
      return created;
    });
  });

  // ---- pull requests ----

  /** A page of the pull request browser, as the issue browser's. */
  app.get("/api/pulls/search", async (c) => {
    const asked = searchRequest(c, PULL_STATES, trackedSlug);
    if (asked instanceof Response) return asked;
    return attempt(c, 502, () => searchPulls(asked.filters, asked.page, c.req.query("queue") === "1"));
  });

  const unknownPull = (c: Context) =>
    c.json({ error: "slug must be a repository on the board and number a pull request number" }, 400);

  /** The pull requests a request names as `pull`, repeated, each `slug#number`, or the answer that refuses it. */
  const namedPulls = (c: Context, max: number): { slug: string; number: number }[] | Response => {
    const asked = c.req.queries("pull") ?? [];
    if (asked.length === 0 || asked.length > max) {
      return c.json({ error: `pull must name 1 to ${max} pull requests` }, 400);
    }
    const targets = asked.flatMap((item) => {
      const at = item.lastIndexOf("#");
      return (at > 0 && pullTarget(item.slice(0, at), item.slice(at + 1))) || [];
    });
    if (targets.length < asked.length) {
      return c.json({ error: "each pull must be slug#number of a repository on the board" }, 400);
    }
    return targets;
  };

  /**
   * How many commits pull requests are behind their base (issue #106), asked for as `pull`, repeated,
   * each `slug#number`; answers by lower-cased `slug#number`, null when GitHub could not compare them.
   */
  app.get("/api/pulls/behind", async (c) => {
    const targets = namedPulls(c, MAX_BEHIND);
    if (targets instanceof Response) return targets;
    return attempt(c, 502, () => fetchBehind(targets));
  });

  /**
   * How the pull requests picked for a batch merge stand now (ADR 0033), named as for the behind
   * counts; one GitHub could not read is left out of the answer.
   */
  app.get("/api/pulls/merge-preview", async (c) => {
    const targets = namedPulls(c, MERGE_BATCH_LIMIT);
    if (targets instanceof Response) return targets;
    return attempt(c, 502, () => fetchMergePreviews(targets));
  });

  app.get("/api/pull", async (c) => {
    const target = pullTarget(c.req.query("slug"), c.req.query("number"));
    if (!target) return unknownPull(c);
    return attempt(c, 502, () => fetchPull(target.slug, target.number));
  });

  /** All original commits of a merged PR, including ones outside the conversation's list. */
  app.get("/api/pull/follow-up/commits", async (c) => {
    const target = pullTarget(c.req.query("slug"), c.req.query("number"));
    if (!target) return unknownPull(c);
    return attempt(c, 502, async () => {
      const { headSha, commits } = await readMergedPullSource(target.slug, target.number);
      return { headSha, commits };
    });
  });

  /** Preview a local follow-up, or confirm one against freshly read GitHub and Git refs. */
  const followUp = async (c: Context<AppEnv>, confirm: boolean): Promise<Response> => {
    const body = await readBody(c);
    const target = pullTarget(body.slug, body.number);
    if (!target) return unknownPull(c);
    const clone = board.snapshot.local.find((repo) => repo.path === body.path);
    if (
      !clone?.slug ||
      !sameRepo(board.snapshot.remote, clone.slug, target.slug) ||
      !worktreeClonePaths(clone).includes(clone.path)
    )
      return c.json({ error: "Choose a readable clone of the pull request's repository." }, 400);
    const { kind, headSha, target: base, branch, commits, confirmation } = body;
    if (
      (kind !== "revert" && kind !== "backport") ||
      !isSha(headSha) ||
      typeof base !== "string" ||
      !base ||
      typeof branch !== "string" ||
      !branch ||
      !Array.isArray(commits) ||
      !commits.every(isSha) ||
      (kind === "revert" && commits.length > 0) ||
      (confirm && (typeof confirmation !== "string" || !/^[0-9a-f]{64}$/.test(confirmation)))
    )
      return c.json({ error: "Choose a target, follow-up branch and, for a backport, pull request commits." }, 400);

    const request: FollowUpRequest = { kind, headSha, target: base, branch, commits };
    // read under the clone's own name, which its origin is checked against
    const { path, slug } = clone;
    return attempt(c, 502, () =>
      withWorktree(path, async () => {
        try {
          const source = await readMergedPullSource(slug, target.number);
          if (!confirm || typeof confirmation !== "string") return await previewFollowUp(path, source, request);
          const verb = kind === "revert" ? "revert" : "backport";
          const destination = worktreeDir(path, branch);
          return await record(
            c,
            {
              type: kind === "revert" ? "pull.revert" : "pull.backport",
              summary: `Preparing a ${verb} of #${target.number} for ${base}`,
              repo: target.slug,
              branch,
              path: destination,
              target: `#${target.number}`,
              link: { page: "pull", ...target },
            },
            async (known) => {
              const result = await withWorktree(destination, () =>
                prepareFollowUp(path, source, request, confirmation),
              );
              known.summary =
                result.status === "ready"
                  ? `Prepared a ${verb} of #${target.number} for ${base}`
                  : `Stopped preparing a ${verb} of #${target.number} in ${branch}`;
              if (result.error) known.error = result.error;
              return result;
            },
          );
        } finally {
          if (confirm) await board.refreshLocal([path], "layout").catch(() => undefined);
        }
      }),
    );
  };
  app.post("/api/pull/follow-up/preview", (c) => followUp(c, false));
  app.post("/api/pull/follow-up/prepare", (c) => followUp(c, true));

  /**
   * The files a pull request conflicts on, worked out in its clone on this machine. `base`, `branch`
   * and `head` are its base branch, its branch and its head commit, as the page last read them; a
   * worktree with that branch at that commit is asked first, in case a merge is under way there.
   */
  app.get("/api/pull/conflicts", async (c) => {
    const target = pullTarget(c.req.query("slug"), c.req.query("number"));
    if (!target) return unknownPull(c);
    const { base = "", branch = "", head = "" } = c.req.query();
    if (!base || !/^[0-9a-f]{40}$/.test(head)) {
      return c.json({ error: "base must be a branch name and head a full commit id" }, 400);
    }
    const clone = cloneOf(target.slug);
    if (!clone) return c.json({ error: "This repository has no clone on this machine" }, 404);
    if (clone.error) return c.json({ error: "The clone could not be read" }, 409);
    const worktree =
      clone.worktrees.find((candidate) => !candidate.error && atPullHead(candidate, branch, head))?.path ?? null;
    return attempt(c, 502, async () => {
      try {
        return await pullConflicts(clone.path, worktree, target.number, base);
      } finally {
        // the fetch moved origin's base branch for every worktree of the clone
        await board.refreshLocal([clone.path], "clone").catch(() => undefined);
      }
    });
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

  /**
   * A file a pull request changed, before or after, for a diff: a picture or rich text file as
   * `blob`, any text file as `text`, for the unchanged lines around its changes.
   */
  app.get("/api/pull/:kind{blob|text}", async (c) => {
    const target = pullTarget(c.req.query("slug"), c.req.query("number"));
    if (!target) return unknownPull(c);
    const side = sideOf(c.req.query("side"));
    if (!side) return c.json({ error: "side must be before or after" }, 400);
    const { file = "", from, head, base } = c.req.query();
    // kept by the browser only when the address names the head it was read at
    const known = head !== undefined && FULL_SHA.test(head) ? head : null;
    // a base names the commit the before side is read at, in place of the merge base; "none" is
    // for a commit with no parent, whose after side is still read at that commit
    if (base !== undefined && (!known || (base !== "none" && !FULL_SHA.test(base)))) {
      return c.json({ error: "base must be a full commit id or none, and head a full commit id" }, 400);
    }
    const range = base !== undefined && known ? { before: base === "none" ? null : base, after: known } : null;
    const [read, type] = c.req.param("kind") === "text" ? [pullText, "text/plain; charset=utf-8"] : [pullBlob];
    return blob(
      c,
      side === "before" && from ? from : file,
      known !== null,
      () => read(target.slug, target.number, file, from || null, side, known, range),
      type,
    );
  });

  /**
   * The files one commit of a pull request changed (no `base`), or that changed from commit `base`
   * to commit `head`, as the files list of the pull request page shows them.
   */
  app.get("/api/pull/changes", async (c) => {
    const target = pullTarget(c.req.query("slug"), c.req.query("number"));
    if (!target) return unknownPull(c);
    const { head = "", base } = c.req.query();
    if (!FULL_SHA.test(head) || (base !== undefined && !FULL_SHA.test(base))) {
      return c.json({ error: "head, and base when given, must be full commit ids" }, 400);
    }
    return attempt(c, 502, () => pullChanges(target.slug, head, base ?? null));
  });

  type PullBody = Record<string, unknown>;
  /**
   * What an action will do: its summary and the work, built only from checked input. Throws on
   * input it refuses, before anything is recorded or sent. The work may answer with a note (a
   * string) for the user, which it also adds to the recorded summary. `retry` is how the retry
   * queue repeats it when GitHub's rate limit refuses it (ADR 0028).
   */
  type Planned = {
    summary: string;
    run: (known: { summary: string }) => Promise<unknown>;
    retry?: Pick<RetrySpec, "action" | "headSha" | "method" | "deleteBranch" | "baseRef">;
  };
  const pullActions: Record<string, (slug: string, number: number, body: PullBody) => Planned> = {
    comment: (slug, number, body) => {
      const text = typeof body.body === "string" ? body.body.trim() : "";
      if (!text) throw new Error("The comment is empty");
      return { summary: `Commented on #${number}`, run: () => commentOnPull(slug, number, text) };
    },
    approve: (slug, number, body) => ({
      summary: `Approved #${number}`,
      run: () => reviewPullFromConversation(slug, number, "APPROVE", typeof body.body === "string" ? body.body : ""),
    }),
    "request-changes": (slug, number, body) => {
      const text = typeof body.body === "string" ? body.body.trim() : "";
      if (!text) throw new Error("Say what should change");
      return {
        summary: `Requested changes on #${number}`,
        run: () => reviewPullFromConversation(slug, number, "REQUEST_CHANGES", text),
      };
    },
    merge: (slug, number, body) => {
      const method = MERGE_METHODS.find((candidate) => candidate === body.method);
      if (!method) throw new Error("method must be merge, squash or rebase");
      const headSha = body.headSha;
      if (typeof headSha !== "string" || !headSha) throw new Error("headSha is missing");
      const deleteBranch = body.deleteBranch === true;
      return {
        // says "Merged" only once it went through
        summary: `Merge #${number} (${method})`,
        run: async (known) => {
          await mergeCheckedPull(slug, number, method, headSha);
          known.summary = `Merged #${number} (${method})`;
          if (!deleteBranch) return;
          const note = await deleteMergedBranch(slug, number, headSha);
          known.summary += `; ${note}`;
          return note;
        },
        retry: { action: "merge", headSha, method, deleteBranch, baseRef: null },
      };
    },
    "auto-merge": (slug, number, body) => {
      const method = MERGE_METHODS.find((candidate) => candidate === body.method);
      if (!method) throw new Error("method must be merge, squash or rebase");
      const headSha = body.headSha;
      if (typeof headSha !== "string" || !headSha) throw new Error("headSha is missing");
      return {
        summary: `Turn on auto-merge for #${number} (${method})`,
        run: async (known) => {
          await enablePullAutoMerge(slug, number, method, headSha);
          known.summary = `Turned on auto-merge for #${number} (${method})`;
        },
        retry: { action: "auto-merge", headSha, method, deleteBranch: false, baseRef: null },
      };
    },
    "update-branch": (slug, number, body) => {
      const headSha = body.headSha;
      const baseRef = body.baseRef;
      if (typeof headSha !== "string" || !FULL_SHA.test(headSha)) throw new Error("headSha is missing");
      if (typeof baseRef !== "string" || !baseRef) throw new Error("baseRef is missing");
      return {
        summary: `Request a branch update for #${number}`,
        run: async (known) => {
          await updatePullBranch(slug, number, headSha, baseRef);
          known.summary = `Requested a branch update for #${number}`;
        },
        retry: { action: "update-branch", headSha, method: null, deleteBranch: false, baseRef },
      };
    },
    "re-request-review": (slug, number) => ({
      summary: `Asked for another review of #${number}`,
      run: async () => {
        await reRequestReviews(slug, number);
      },
    }),
    "disable-auto-merge": (slug, number) => ({
      summary: `Turned off auto-merge for #${number}`,
      run: () => disablePullAutoMerge(slug, number),
    }),
    // the comment box goes with it, as when closing an issue
    close: (slug, number, body) => ({
      summary: `Closed #${number}`,
      run: () => setPullState(slug, number, "closed", typeof body.body === "string" ? body.body : ""),
    }),
    reopen: (slug, number) => ({ summary: `Reopened #${number}`, run: () => setPullState(slug, number, "open") }),
    ready: (slug, number) => ({
      summary: `Marked #${number} ready for review`,
      run: () => setPullDraft(slug, number, false),
    }),
    // not "draft": /api/pull/draft writes the text of a new pull request
    "convert-to-draft": (slug, number) => ({
      summary: `Converted #${number} to a draft`,
      run: () => setPullDraft(slug, number, true),
    }),
    "delete-branch": (slug, number, body) => {
      const branch = typeof body.branch === "string" ? body.branch : "";
      if (!branch) throw new Error("branch is missing");
      return {
        summary: `Deleted the branch ${branch} of #${number}`,
        run: () => deletePullBranch(slug, number, branch),
      };
    },
    reviewers: (slug, number, body) => {
      const [add, remove] = [strings(body.add), strings(body.remove)];
      return {
        summary: `Changed the reviewers of #${number} (${changes(add, remove)})`,
        run: () => changeReviewers(slug, number, add, remove),
      };
    },
    // a pull request is an issue to GitHub, so its labels and assignees change as an issue's do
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
    checkout: (slug, number) => {
      const clone = cloneOf(slug);
      if (!clone) throw new Error("This repository has no clone on this machine");
      const error = mainReadError(clone);
      if (error) throw unreadableWorktree(error);
      return {
        summary: `Checked out #${number}`,
        // by the clone's own name, so gh finds its origin also after a rename on GitHub
        run: () => withWorktree(clone.path, () => checkoutPull(clone.path, number, clone.slug ?? slug)),
      };
    },
    base: (slug, number, body) => {
      const { base, was } = body;
      if (typeof base !== "string" || !base) throw new Error("base is missing");
      if (typeof was !== "string" || !was) throw new Error("was is missing");
      return {
        summary: `Change the base branch of #${number} from ${was} to ${base}`,
        run: async (known) => {
          const note = await changePullBase(slug, number, base, was, () => {
            if (retries.isMerging(slug, number) || greenMerger.isMerging(slug, number)) {
              throw new Refusal("redpaw is merging it right now; look again in a moment");
            }
            const kept = greenMerger.stop(slug, number);
            return retries.dropMerges(slug, number) || kept;
          });
          known.summary = `Changed the base branch of #${number} from ${was} to ${base}`;
          return note;
        },
      };
    },
    stack: (slug, number, body) => {
      const under = pullNumbers(body.under);
      if (!under?.length) throw new Error("under must list the pull requests below it");
      const on = `#${number} on #${under.at(-1)}`;
      return {
        summary: `Stack ${on}`,
        run: async (known) => {
          await stackPull(slug, number, under);
          known.summary = `Stacked ${on}`;
        },
      };
    },
    unstack: (slug, number, body) => {
      const leaving = pullNumbers(body.leaving);
      if (!leaving?.length) throw new Error("leaving must list the pull requests to take out of the stack");
      const which = leaving.map((other) => `#${other}`).join(", ");
      return {
        summary: `Unstack ${which}`,
        run: async (known) => {
          const note = await unstackPulls(slug, number, leaving);
          known.summary = `Unstacked ${which}${note ? `; ${note}` : ""}`;
          return note;
        },
      };
    },
    edit: (slug, number, body) => {
      const field = body.field === "title" || body.field === "body" ? body.field : null;
      if (!field) throw new Error("field must be title or body");
      const value = typeof body.value === "string" ? body.value : "";
      if (field === "title" && !value.trim()) throw new Error("The pull request needs a title");
      const was = typeof body.was === "string" ? body.was : "";
      return {
        summary: `Edited the ${field === "title" ? "title" : "description"} of #${number}`,
        run: () => editIssue(slug, number, field, field === "title" ? value.trim() : value, was),
      };
    },
  };
  /** Branches of a repo on the board, for changing the base of a pull request. */
  app.get("/api/pull/bases", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c, [c.req.query("slug")], trackedSlug);
    return attempt(c, 502, async () => ({ branches: await listBranches(cache, slug) }));
  });

  /** What stacking a pull request on the one whose branch it goes into would do (ADR 0036). */
  app.get("/api/pull/stack-plan", async (c) => {
    const target = pullTarget(c.req.query("slug"), c.req.query("number"));
    if (!target) return unknownPull(c);
    return attempt(c, 502, () => planStack(target.slug, target.number));
  });

  for (const [name, plan] of Object.entries(pullActions)) {
    app.post(`/api/pull/${name}`, async (c) => {
      const body = await readBody(c);
      const target = pullTarget(body.slug, body.number);
      if (!target) return unknownPull(c);
      let planned: Planned;
      try {
        planned = plan(target.slug, target.number, body);
      } catch (error) {
        if (error instanceof HTTPException) throw error;
        return c.json({ error: message(error) }, 400);
      }
      const fields = {
        type: `pull.${name}` as "pull.comment",
        summary: planned.summary,
        repo: target.slug,
        target: `#${target.number}`,
        link: { page: "pull" as const, slug: target.slug, number: target.number },
      };
      const device = c.get("device")?.name ?? null;
      const retry = planned.retry;
      let note: unknown;
      try {
        note = await record(c, fields, (known) => {
          if (!retry) return planned.run(known);
          const spec = { ...retry, ...target, source: "pull" as const, device, batchId: null, batchLabel: null };
          return retries.guard(spec, known, () => planned.run(known));
        });
        if (retry) retries.settle(target.slug, target.number, retry.action);
        if (name === "merge" && typeof body.headSha === "string") {
          afterMergeInBackground(board, history, { ...target, headSha: body.headSha }, device);
        }
        // after the action, so the board's own reads are not recorded as part of it
        const clone = cloneOf(target.slug);
        if (name === "checkout" && clone) await board.refreshLocal([clone.path], "layout");
        else if (name !== "checkout") void board.refreshRemote([target.slug], { inbox: true }).catch(() => undefined);
      } catch (error) {
        // not sent: the page says when it is tried again
        if (error instanceof Queued) return c.json({ queued: error.item, message: error.message }, 202);
        if (error instanceof CommentNotPosted || error instanceof PullChanged) {
          void board.refreshRemote([target.slug], { inbox: true }).catch(() => undefined);
        }
        const conflict = error instanceof EditConflict || error instanceof PullChanged;
        return c.json({ error: message(error) }, error instanceof Refusal ? 400 : conflict ? 409 : 502);
      }
      return c.json(typeof note === "string" ? { ok: true, note } : { ok: true });
    });
  }

  /**
   * Set a pull request to merge once its checks pass (ADR 0025), at `headSha`, the head the page
   * showed, with `method` when the repo allows it, else its default: GitHub's auto-merge where branch
   * protection waits for checks, otherwise kept by redpaw. Answers which one it was.
   */
  app.post("/api/pull/merge-when-green", async (c) => {
    const body = await readBody(c);
    const target = pullTarget(body.slug, body.number);
    if (!target) return unknownPull(c);
    const headSha = body.headSha;
    if (typeof headSha !== "string" || !/^[0-9a-f]{40}$/.test(headSha)) {
      return c.json({ error: "headSha must be a full commit id" }, 400);
    }
    const method = MERGE_METHODS.find((candidate) => candidate === body.method) ?? null;
    const fields = {
      type: "pull.auto-merge" as const,
      summary: `Did not set #${target.number} to merge when its checks pass`,
      repo: target.slug,
      target: `#${target.number}`,
      link: { page: "pull" as const, slug: target.slug, number: target.number },
    };
    // queued when rate-limited (ADR 0028), unless failed workflows are rerun with it: a rerun that
    // went through would be lost, and one that did not would run again unasked
    const spec: RetrySpec | null =
      body.rerunFailed === true
        ? null
        : {
            ...target,
            action: "auto-merge",
            source: "merge-when-green",
            headSha,
            method,
            deleteBranch: false,
            baseRef: null,
            device: c.get("device")?.name ?? null,
            batchId: null,
            batchLabel: null,
          };
    // one that cannot be set as it is (moved, a draft, behind...) is a Refusal: 400, and not recorded
    return attempt(c, 502, async () => {
      const result = await record(c, fields, async (known) => {
        let rerunCount = 0;
        const setIt = (): Promise<SetResult> =>
          greenMerger.set(
            target.slug,
            target.number,
            headSha,
            method,
            body.rerunFailed === true
              ? async () => {
                  rerunCount = await rerunFailedAtHead(target.slug, headSha);
                  known.summary = `Reran ${rerunCount} failed workflow(s); did not set #${target.number} to merge`;
                }
              : undefined,
          );
        const set = await (spec ? retries.guard(spec, known, setIt) : setIt()).catch((error: unknown) => {
          if (rerunCount) {
            throw new Error(
              `Started ${rerunCount} workflow rerun(s), but auto-merge was not enabled: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          throw error;
        });
        known.summary = `${set.summary}${rerunCount ? `; reran ${rerunCount} failed workflow(s)` : ""}`;
        return set;
      });
      retries.settle(target.slug, target.number, "auto-merge");
      if (result.via === "github") void board.refreshRemote([target.slug]).catch(() => undefined);
      return result;
    });
  });

  /** Stop a pull request redpaw keeps to merge when green. Nothing is sent to GitHub. */
  app.post("/api/pull/stop-merge-when-green", async (c) => {
    const body = await readBody(c);
    const target = pullTarget(body.slug, body.number);
    if (!target) return unknownPull(c);
    const fields = {
      type: "pull.disable-auto-merge" as const,
      summary: `Stopped #${target.number} from merging when its checks pass`,
      repo: target.slug,
      target: `#${target.number}`,
      link: { page: "pull" as const, slug: target.slug, number: target.number },
    };
    return attempt(c, 502, async () => {
      await record(c, fields, async () => {
        if (!greenMerger.stop(target.slug, target.number)) throw new Refusal("It was not set to merge when green");
      });
      return { ok: true };
    });
  });

  /**
   * Mark a file viewed, or not, for the viewer, as GitHub's "Viewed" checkbox does. Not recorded in
   * the action history: it is the viewer's own reading progress, and changes nothing others see.
   */
  app.post("/api/pull/viewed", async (c) => {
    const body = await readBody(c);
    const target = pullTarget(body.slug, body.number);
    if (!target) return unknownPull(c);
    if (typeof body.path !== "string" || !body.path || typeof body.viewed !== "boolean") {
      return c.json({ error: "path must be a file and viewed true or false" }, 400);
    }
    const { path, viewed } = body;
    return attempt(c, 502, () => setFileViewed(target.slug, target.number, path, viewed));
  });

  /** Inline review writes use the displayed head and never enter the retry queue. */
  app.post("/api/pull/inline-review", async (c) => {
    const body = await readBody(c);
    const target = pullTarget(body.slug, body.number);
    if (!target) return unknownPull(c);
    const { head, reviewId, patchId, path, side, line, replacement, event, revision, threadId, action } = body;
    if (typeof head !== "string" || !FULL_SHA.test(head))
      return c.json({ error: "Expected a full head commit ID" }, 400);
    const content = typeof body.body === "string" ? body.body : "";
    try {
      if (action === "add") {
        if (
          (reviewId !== null && (typeof reviewId !== "string" || !reviewId)) ||
          typeof patchId !== "string" ||
          !/^[0-9a-f]{64}$/.test(patchId) ||
          typeof path !== "string" ||
          !path ||
          (side !== "LEFT" && side !== "RIGHT") ||
          typeof line !== "number" ||
          !Number.isInteger(line) ||
          line < 1 ||
          line > 2_147_483_647 ||
          (replacement !== undefined && typeof replacement !== "string")
        )
          return c.json({ error: "Expected a position in the displayed pull request diff" }, 400);
        await addPullReviewLine(
          target.slug,
          target.number,
          head,
          reviewId,
          { patchId, path, side, line },
          content,
          replacement,
        );
      } else if (action === "submit") {
        if (
          typeof reviewId !== "string" ||
          !reviewId ||
          typeof revision !== "string" ||
          !/^[0-9a-f]{64}$/.test(revision) ||
          (event !== "COMMENT" && event !== "APPROVE" && event !== "REQUEST_CHANGES")
        ) {
          return c.json({ error: "Choose a decision for the pending review" }, 400);
        }
        await submitPendingPullReview(target.slug, target.number, head, reviewId, revision, event, content);
        void board.refreshRemote([target.slug], { inbox: true }).catch(() => undefined);
      } else if (action === "reply" || action === "resolve" || action === "reopen") {
        if (typeof threadId !== "string" || !threadId) return c.json({ error: "Expected a review thread ID" }, 400);
        await changePullReviewThread(target.slug, target.number, head, threadId, action, content);
      } else {
        return c.json({ error: "Unknown inline review action" }, 400);
      }
    } catch (error) {
      return c.json(
        { error: message(error) },
        error instanceof PullChanged ? 409 : error instanceof Refusal ? 400 : 502,
      );
    }
    return c.json({ ok: true });
  });

  // ---- dependency updates (ADR 0022) ----

  /** Open Renovate and Dependabot pull requests of the repos asked for (as `repo`, repeated), grouped by update. */
  app.get("/api/deps", async (c) => {
    const asked = c.req.queries("repo") ?? [];
    const slugs = asked.map(trackedSlug);
    if (slugs.length === 0 || slugs.some((slug) => slug === null)) return unknownRepo(c, asked, trackedSlug);
    // a repo whose default branch has checks runs CI; one the board has not read counts as running it
    const { remote } = board.snapshot;
    const hasChecks = (slug: string) => remote[remoteKey(remote, slug)]?.defaultBranchChecks !== null;
    return attempt(c, 502, () => fetchDepUpdates([...new Set(slugs as string[])], hasChecks));
  });

  /** Pull requests a merge batch is working on, by lower-cased `slug#number`. */
  const claimed = new Set<string>();

  /**
   * Merge, or turn on auto-merge for, pull requests in a batch, one after another: bots' ones from
   * the Dependency updates tab (`deps`), or any `picked` from the list, which are only merged. Each is
   * checked again on GitHub first (see depUpdates.ts). The answer is JSON lines (see BulkEvent),
   * as for "pull all"; a failure in one leaves the others to go on.
   */
  const mergeBatch = async (c: Context<AppEnv>, source: "deps" | "picked"): Promise<Response> => {
    const body = await readBody(c);
    const action = source === "picked" ? "merge" : body.action;
    if (action !== "merge" && action !== "auto-merge")
      return c.json({ error: "action must be merge or auto-merge" }, 400);
    // an auto-merge happens later, on GitHub, so only a merge made here can delete the branch
    const deleteBranch = action === "merge" && body.deleteBranch === true;
    const asked = Array.isArray(body.pulls) ? (body.pulls as unknown[]) : [];
    if (asked.length === 0 || asked.length > MERGE_BATCH_LIMIT) {
      return c.json({ error: `pulls must list 1 to ${MERGE_BATCH_LIMIT} pull requests` }, 400);
    }
    const targets: DepTarget[] = [];
    for (const item of asked) {
      const fields = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
      const target = pullTarget(fields.slug, fields.number);
      const headSha = fields.headSha;
      if (!target || typeof headSha !== "string" || !/^[0-9a-f]{40}$/.test(headSha)) {
        return c.json({ error: "each pull request needs a repository on the board, a number and a head sha" }, 400);
      }
      if (targets.some((known) => known.slug === target.slug && known.number === target.number)) {
        return c.json({ error: `${target.slug}#${target.number} is listed twice` }, 400);
      }
      targets.push({ ...target, headSha });
    }
    // claimed now, so a second batch cannot start on one this batch has not reached yet
    const keyOf = (target: DepTarget) => `${target.slug}#${target.number}`.toLowerCase();
    const busy = new Set(targets.filter((target) => claimed.has(keyOf(target))).map(keyOf));
    const mine = targets.filter((target) => !busy.has(keyOf(target)));
    for (const target of mine) claimed.add(keyOf(target));
    const run = (target: DepTarget) => {
      if (action === "auto-merge") return autoMergeDepPull(target);
      return source === "picked" ? mergePickedPull(target) : mergeDepPull(target);
    };
    const what = source === "picked" ? "pull requests" : "dependency updates";
    const device = c.get("device")?.name ?? null;
    c.header("Content-Type", "application/x-ndjson");
    return stream(c, async (out) => {
      const send = (event: BulkEvent) => out.writeln(JSON.stringify(event));
      const batch = newBatch(`${action === "merge" ? "Merge" : "Auto-merge"} ${what}`);
      history.startBatch(batch, targets.length);
      try {
        await send({ total: targets.length });
        for (const target of targets) {
          const name = `${target.slug}#${target.number}`;
          if (busy.has(keyOf(target))) {
            // never ran, so not recorded
            await send({ result: { path: name, name, ok: false, message: "Another batch is working on it" } });
            continue;
          }
          const fields = {
            type: `pull.${action}` as const,
            summary:
              action === "merge"
                ? `Did not merge #${target.number}`
                : `Did not turn on auto-merge for #${target.number}`,
            repo: target.slug,
            target: `#${target.number}`,
            link: { page: "pull" as const, slug: target.slug, number: target.number },
            batch,
          };
          // a rate-limited one goes into the retry queue (ADR 0028); the claim below is let go, as the
          // queue keeps one item per pull request and checks it again before each retry
          const spec: RetrySpec = {
            ...target,
            action,
            source,
            method: null,
            deleteBranch,
            baseRef: null,
            device,
            batchId: batch.id,
            batchLabel: batch.label,
          };
          try {
            const done = await record(c, fields, (known) =>
              retries.guard(spec, known, async () => {
                let result = await run(target);
                if (deleteBranch) result += `; ${await deleteMergedBranch(target.slug, target.number, target.headSha)}`;
                known.summary = result;
                return result;
              }),
            );
            retries.settle(target.slug, target.number, action);
            if (action === "merge") afterMergeInBackground(board, history, target, device);
            await send({ result: { path: name, name, ok: true, message: done } });
          } catch (error) {
            // a queued one says when it is retried, which the page shows in its own time zone
            const queued = error instanceof Queued ? { message: error.item.note, queuedAt: error.item.nextAt } : null;
            await send({ result: { path: name, name, ok: false, message: message(error), ...queued } });
          } finally {
            claimed.delete(keyOf(target));
          }
        }
        if (mine.length > 0)
          void board
            .refreshRemote(
              mine.map((target) => target.slug),
              { inbox: true },
            )
            .catch(() => undefined);
      } finally {
        // also when the stream broke off before every one was reached
        for (const target of mine) claimed.delete(keyOf(target));
        history.endBatch(batch);
      }
    });
  };
  app.post("/api/deps/merge", (c) => mergeBatch(c, "deps"));
  app.post("/api/pulls/merge", (c) => mergeBatch(c, "picked"));

  // ---- retry queue (ADR 0028) ----

  /** The waiting item a request names, or the answer that refuses it. */
  const waitingRetry = (c: Context, id: unknown) => {
    const item = typeof id === "string" ? retries.get(id) : null;
    return item?.state === "waiting" ? item : c.json({ error: "It is not waiting in the retry queue" }, 400);
  };

  /** Try a waiting write again now, rather than when the rate limit resets. The retry itself is recorded. */
  app.post("/api/retries/run", async (c) => {
    const item = waitingRetry(c, (await readBody(c)).id);
    if (item instanceof Response) return item;
    retries.runNow(item.id);
    return c.json({ ok: true });
  });

  /** Take a waiting write out of the queue, so it is never sent. Nothing is sent to GitHub. */
  app.post("/api/retries/cancel", async (c) => {
    const item = waitingRetry(c, (await readBody(c)).id);
    if (item instanceof Response) return item;
    const fields = {
      type: "pull.cancel-retry" as const,
      summary: `Cancelled the queued ${describeRetry(item)}`,
      repo: item.slug,
      target: `#${item.number}`,
      link: { page: "pull" as const, slug: item.slug, number: item.number },
      retry: item.id,
    };
    return attempt(c, 500, async () => {
      await record(c, fields, async () => {
        if (!retries.cancel(item.id)) throw new Refusal("It is not waiting in the retry queue");
      });
      return { ok: true };
    });
  });
}
