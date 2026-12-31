import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache } from "../src/server/config.ts";
import { Remote } from "../src/server/remote.ts";
import type { PullDetail } from "../src/shared/types.ts";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (_file: string, _args: string[], _options: unknown, done: (e: null, out: string, err: string) => void) =>
    done(null, "test-token\n", ""),
}));

const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const BASE = "c".repeat(40);
const PATH = "src/renamed.ts";
const PULL_URL = "https://github.com/o/r/pull/5";
const PATCH = "@@ -2,2 +9,2 @@\n context\n-old\n+new";
const DRAFT_COMMENT = { id: "pending-line", body: "Original comment" };
const ROOT = {
  id: "comment",
  fullDatabaseId: "3000000001",
  state: "SUBMITTED",
  body: "Root comment",
  url: `${PULL_URL}#discussion_r3000000001`,
};

describe("inline reviews against GitHub", () => {
  let app: ReturnType<typeof createApp>;
  let writes: { name: string; variables: unknown }[];
  let head: string;
  let moveOnFileRead: boolean;
  let patch: string | null;
  let pending: {
    id: string;
    commit: { oid: string };
    body?: string;
    comments: {
      totalCount: number;
      nodes: { id: string; body: string }[];
      pageInfo?: { hasNextPage: boolean; endCursor: string };
    };
    viewerDidAuthor: boolean;
  } | null;
  let viewerDidAuthor: boolean;
  let resolved: boolean;
  let mayResolve: boolean;
  let threadNumber: number;
  let failSubmit: boolean;
  let laterDraftComment: typeof DRAFT_COMMENT;
  let replies: (typeof ROOT)[];

  const get = async (): Promise<PullDetail> => {
    const response = await app.request(
      "/api/pull?slug=o/r&number=5",
      { headers: { host: "localhost" } },
      { local: true },
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  const send = (fields: Record<string, unknown>, route = "inline-review") =>
    app.request(
      `/api/pull/${route}`,
      {
        method: "POST",
        headers: { host: "localhost", "content-type": "application/json" },
        body: JSON.stringify({ slug: "o/r", number: 5, head: HEAD, ...fields }),
      },
      { local: true },
    );

  beforeEach(() => {
    const board = {
      snapshot: { local: [], remote: { "o/r": { slug: "o/r" } } },
      config: { hidden: [] },
      refreshRemote: async () => undefined,
    } as unknown as Board;
    app = createApp(board, new Cache(":memory:"), {} as CiProvider, new Remote(4318, null), () => null);
    writes = [];
    head = HEAD;
    moveOnFileRead = false;
    patch = PATCH;
    pending = null;
    viewerDidAuthor = false;
    resolved = false;
    mayResolve = true;
    threadNumber = 5;
    failSubmit = false;
    laterDraftComment = { id: "later", body: "Original later comment" };
    replies = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/files?per_page=100&page=1")) {
        if (moveOnFileRead) head = NEXT;
        return Response.json([
          { filename: PATH, previous_filename: "src/old.ts", status: "renamed", additions: 1, deletions: 1, patch },
        ]);
      }
      const body = JSON.parse(String(init.body));
      if (url.endsWith("/reviews")) {
        writes.push({ name: "review", variables: body });
        return Response.json({}, { status: 201 });
      }
      if (url.endsWith("/comments/3000000001/replies")) {
        writes.push({ name: "reply", variables: body });
        replies.push({ ...ROOT, id: "reply", url: `${PULL_URL}#discussion_r3000000002`, body: body.body });
        return Response.json({}, { status: 201 });
      }
      const thread = {
        id: "thread",
        path: PATH,
        line: 10,
        diffSide: "RIGHT",
        isResolved: resolved,
        viewerCanReply: true,
        viewerCanResolve: mayResolve,
        viewerCanUnresolve: true,
        pullRequest: { number: threadNumber, headRefOid: head, repository: { nameWithOwner: "o/r" } },
        comments: { nodes: [ROOT], totalCount: 1 + replies.length },
        replies: { nodes: [ROOT, ...replies].slice(-19) },
      };
      const pull = {
        id: "pull",
        number: 5,
        url: PULL_URL,
        state: "OPEN",
        headRefOid: head,
        baseRefOid: BASE,
        baseRefName: "main",
        viewerDidAuthor,
        pendingReviews: { nodes: pending ? [pending] : [] },
        reviewThreads: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "page-1" } },
      };
      const query: string = body.query;
      const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
      if (name === "PullReviewState" || name === "PullPage") {
        return Response.json({ data: { repository: { pullRequest: pull } } });
      }
      if (name === "PullThreads") {
        expect(body.variables.after).toBe("page-1");
        return Response.json({ data: { repository: { pullRequest: { reviewThreads: { nodes: [thread] } } } } });
      }
      if (name === "PendingReviewComments") {
        expect(body.variables.after).toBe("draft-page-1");
        return Response.json({
          data: {
            node: {
              body: pending?.body,
              state: "PENDING",
              pullRequest: { headRefOid: head },
              comments: { totalCount: 2, nodes: [laterDraftComment] },
            },
          },
        });
      }
      if (name === "ReviewThreadForWrite") return Response.json({ data: { node: thread } });
      if (name === "StartPendingReview") {
        writes.push({ name, variables: body.variables });
        pending = {
          id: "draft",
          commit: { oid: HEAD },
          comments: { totalCount: 1, nodes: [DRAFT_COMMENT] },
          viewerDidAuthor: true,
        };
        return Response.json({ data: { addPullRequestReview: { pullRequestReview: { id: "draft" } } } });
      }
      if (name === "AddPendingReviewThread" && pending) {
        writes.push({ name, variables: body.variables });
        pending.comments.totalCount += 1;
        pending.comments.nodes.push({ id: "suggestion", body: body.variables.input.body });
        return Response.json({ data: { addPullRequestReviewThread: { thread: { id: "new-thread" } } } });
      }
      if (name === "SubmitPendingReview") {
        writes.push({ name, variables: body.variables });
        if (failSubmit) return Response.json({ errors: [{ message: "GitHub refused this review decision" }] });
        pending = null;
        return Response.json({ data: { submitPullRequestReview: { pullRequestReview: { id: "draft" } } } });
      }
      const field = query.match(/\{ (resolveReviewThread|unresolveReviewThread)\(/)?.[1];
      if (field) {
        writes.push({ name: field, variables: body.variables });
        resolved = field === "resolveReviewThread";
        return Response.json({ data: { [field]: { thread: { id: "thread" } } } });
      }
      throw new Error(`Unexpected GitHub request for ${url}`);
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("adds comments on both sides of a renamed file and submits the same draft explicitly", async () => {
    const initial = await get();
    const position = { path: PATH, patchId: initial.files[0]?.reviewPatchId };
    expect(
      (await send({ ...position, action: "add", reviewId: null, side: "LEFT", line: 3, body: "Why remove this?" }))
        .status,
    ).toBe(200);
    const first = (await get()).pendingReview!;
    expect(first).toMatchObject({ id: "draft", head: HEAD, commentCount: 1 });
    expect(
      (await send({ ...position, action: "add", reviewId: "draft", side: "RIGHT", line: 10, replacement: "  better" }))
        .status,
    ).toBe(200);
    const second = (await get()).pendingReview!;
    expect((await send({ action: "submit", reviewId: "draft", revision: second.revision })).status).toBe(400);
    expect(
      (await send({ action: "submit", reviewId: "draft", revision: first.revision, event: "REQUEST_CHANGES" })).status,
    ).toBe(409);
    expect(
      (
        await send({
          action: "submit",
          reviewId: "draft",
          revision: second.revision,
          event: "REQUEST_CHANGES",
          body: "Please revise",
        })
      ).status,
    ).toBe(200);
    expect((await get()).pendingReview).toBeNull();
    expect(writes).toEqual([
      {
        name: "StartPendingReview",
        variables: {
          input: {
            pullRequestId: "pull",
            commitOID: HEAD,
            threads: [{ path: PATH, side: "LEFT", line: 3, body: "Why remove this?" }],
          },
        },
      },
      {
        name: "AddPendingReviewThread",
        variables: {
          input: {
            pullRequestReviewId: "draft",
            path: PATH,
            side: "RIGHT",
            line: 10,
            body: "```suggestion\n  better\n```",
          },
        },
      },
      {
        name: "SubmitPendingReview",
        variables: { input: { pullRequestReviewId: "draft", event: "REQUEST_CHANGES", body: "Please revise" } },
      },
    ]);
  });

  it("refuses context, changed or incomplete patches, and a push during diff validation", async () => {
    const patchId = (await get()).files[0]?.reviewPatchId;
    const add = { action: "add", path: PATH, patchId, side: "RIGHT", line: 10, body: "Review comment", reviewId: null };
    expect((await send({ ...add, line: 9 })).status).toBe(400);
    patch = PATCH.replace("+new", "+changed");
    expect((await send(add)).status).toBe(409);
    patch = PATCH.replace("+new", "");
    expect((await get()).files[0]?.reviewPatchId).toBeUndefined();
    expect((await send(add)).status).toBe(400);
    patch = PATCH;
    moveOnFileRead = true;
    const stale = await send(add);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: expect.stringContaining("head changed") });
    expect(writes).toEqual([]);
  });

  it("keeps a prior GitHub draft intact when its head is stale or submission fails", async () => {
    pending = {
      id: "existing",
      commit: { oid: NEXT },
      comments: { totalCount: 1, nodes: [DRAFT_COMMENT] },
      viewerDidAuthor: true,
    };
    const patchId = (await get()).files[0]?.reviewPatchId;
    expect(
      (await send({ action: "add", reviewId: "existing", path: PATH, patchId, side: "RIGHT", line: 10, body: "More" }))
        .status,
    ).toBe(409);
    const submit = {
      action: "submit",
      reviewId: "existing",
      revision: (await get()).pendingReview?.revision,
      event: "COMMENT",
    };
    expect((await send(submit)).status).toBe(409);
    expect(writes).toEqual([]);
    pending.commit.oid = HEAD;
    failSubmit = true;
    const refused = await send(submit);
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ error: "GitHub refused this review decision" });
    expect((await get()).pendingReview).toMatchObject({ id: "existing", commentCount: 1 });
  });

  it.each(["summary", "comment", "comment on a later page"])(
    "refuses submission when GitHub changed the pending %s",
    async (change) => {
      const comment = { ...DRAFT_COMMENT };
      pending = {
        id: "existing",
        commit: { oid: HEAD },
        body: "Draft summary",
        comments: { totalCount: 1, nodes: [comment] },
        viewerDidAuthor: true,
      };
      if (change === "comment on a later page") {
        pending.comments.totalCount = 2;
        pending.comments.pageInfo = { hasNextPage: true, endCursor: "draft-page-1" };
      }
      const shown = (await get()).pendingReview!;
      if (change === "summary") pending.body = "New summary on GitHub";
      else if (change === "comment") comment.body = "New comment on GitHub";
      else laterDraftComment.body = "New comment on GitHub";
      const response = await send({
        action: "submit",
        reviewId: shown.id,
        revision: shown.revision,
        event: "COMMENT",
        body: shown.body,
      });
      expect(response.status).toBe(409);
      expect(writes).toEqual([]);
    },
  );

  it("requires authors to submit a comment and keeps conversation actions from bypassing the draft", async () => {
    pending = {
      id: "draft",
      commit: { oid: HEAD },
      comments: { totalCount: 1, nodes: [{ id: "line", body: "Draft comment" }] },
      viewerDidAuthor: true,
    };
    const shown = (await get()).pendingReview!;
    for (const route of ["approve", "request-changes"]) {
      expect((await send({ body: "Review decision" }, route)).status).toBe(409);
    }
    viewerDidAuthor = true;
    const submit = { action: "submit", reviewId: shown.id, revision: shown.revision, body: "Review decision" };
    for (const event of ["APPROVE", "REQUEST_CHANGES"]) {
      expect((await send({ ...submit, event })).status).toBe(400);
    }
    expect(writes).toEqual([]);
    expect((await send({ ...submit, event: "COMMENT" })).status).toBe(200);
    expect(writes.map(({ name }) => name)).toEqual(["SubmitPendingReview"]);
  });

  it("reports omitted replies while preserving the root and newest replies", async () => {
    replies = Array.from({ length: 20 }, (_, index) => ({
      ...ROOT,
      id: `reply-${index}`,
      body: `Reply ${index}`,
      url: `${PULL_URL}#reply-${index}`,
    }));
    const thread = (await get()).threads[0];
    expect(thread?.comments[0]?.body).toBe("Root comment");
    expect(thread?.comments.at(-1)?.body).toBe("Reply 19");
    expect(thread).toMatchObject({ omittedReplies: 1 });
  });

  it("refreshes paginated replies and resolution and refuses unauthorized or unrelated threads", async () => {
    expect((await get()).threads[0]).toMatchObject({ id: "thread", isResolved: false, canReply: true });
    const threadId = "thread";
    expect((await send({ action: "reply", threadId, body: "Done" })).status).toBe(200);
    expect((await get()).threads[0]?.comments.map(({ body }) => body)).toEqual(["Root comment", "Done"]);
    mayResolve = false;
    expect((await send({ action: "resolve", threadId })).status).toBe(400);
    mayResolve = true;
    expect((await send({ action: "resolve", threadId })).status).toBe(200);
    expect((await get()).threads.filter((thread) => !thread.isResolved)).toHaveLength(0);
    expect((await send({ action: "reopen", threadId })).status).toBe(200);
    expect((await get()).threads.filter((thread) => !thread.isResolved)).toHaveLength(1);
    threadNumber = 9;
    expect((await send({ action: "resolve", threadId })).status).toBe(400);
    expect(writes).toEqual([
      { name: "reply", variables: { body: "Done" } },
      { name: "resolveReviewThread", variables: { id: threadId } },
      { name: "unresolveReviewThread", variables: { id: threadId } },
    ]);
  });
});
