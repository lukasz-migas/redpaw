import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache } from "../src/server/config.ts";
import { ActionHistory } from "../src/server/history.ts";
import { fetchBehind, reRequestReviews, updatePullBranch } from "../src/server/pulls.ts";
import { Remote } from "../src/server/remote.ts";
import { pullNudges } from "../src/shared/board.ts";
import type { PullSummary } from "../src/shared/types.ts";

// the token normally comes from `gh auth token`
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (_file: string, _args: string[], _options: unknown, done: (e: null, out: string, err: string) => void) =>
    done(null, "test-token\n", ""),
}));

const HEAD = "a".repeat(40);
const NOW = Date.parse("2026-12-10T12:00:00Z");
const DAY = 86_400_000;

function pull(change: Partial<PullSummary> = {}): PullSummary {
  return {
    number: 7,
    title: "Add the parser",
    url: "https://github.com/o/a/pull/7",
    isDraft: false,
    updatedAt: new Date(NOW - DAY / 2).toISOString(),
    createdAt: new Date(NOW - 6 * DAY).toISOString(),
    author: "me",
    headRef: "parser",
    baseRef: "main",
    reviewDecision: null,
    checks: "SUCCESS",
    reviewRequested: [],
    mergeable: "MERGEABLE",
    headSha: HEAD,
    autoMerge: false,
    ...change,
  };
}

describe("pullNudges", () => {
  const texts = (change: Partial<PullSummary>, behind: number | null = null) =>
    pullNudges(pull(change), behind, NOW).map((nudge) => nudge.text);

  it("says how far behind its base it is", () => {
    expect(texts({}, 3)).toEqual(["3 behind main"]);
    expect(texts({}, 0)).toEqual([]);
    expect(texts({}, null)).toEqual([]);
  });

  it("says when it was approved but not merged, unless something still holds it", () => {
    expect(texts({ reviewDecision: "APPROVED" })).toEqual(["approved, not merged"]);
    expect(texts({ reviewDecision: "APPROVED", checks: "PENDING" })).toEqual([]);
    expect(texts({ reviewDecision: "APPROVED", mergeable: "CONFLICTING" })).toEqual([]);
    expect(texts({ reviewDecision: "APPROVED", autoMerge: true })).toEqual([]);
    expect(pullNudges(pull({ reviewDecision: "APPROVED" }), null, NOW, true)).toEqual([]);
  });

  it("says it waits for a review, and for how long once that is two days", () => {
    expect(texts({ reviewDecision: "REVIEW_REQUIRED" })).toEqual(["waiting for review"]);
    expect(texts({ reviewRequested: ["ann"] })).toEqual(["waiting for review"]);
    const quiet = { reviewRequested: ["ann"], updatedAt: new Date(NOW - 4 * DAY).toISOString() };
    expect(pullNudges(pull(quiet), null, NOW)).toEqual([
      { tone: "warn", text: "waiting 4 days for review", detail: "Review asked of ann; no activity on it for 4 days" },
    ]);
    expect(texts({ reviewDecision: "CHANGES_REQUESTED", reviewRequested: ["ann"] })).toEqual([]);
  });

  it("has nothing for a draft", () => {
    expect(texts({ isDraft: true, reviewDecision: "REVIEW_REQUIRED" }, 5)).toEqual([]);
  });
});

describe("my pull requests against GitHub", () => {
  let calls: { method: string; url: string; body: Record<string, unknown> | undefined }[];
  /** Answers by "METHOD path", GraphQL by "graphql <operation>"; an array is answered in turn. */
  let answers: Record<string, unknown>;

  beforeEach(() => {
    calls = [];
    answers = {};
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      const path = url.replace("https://api.github.com", "");
      calls.push({ method, url: path, body });
      const operation = /^\s*(?:query|mutation)\s*(\w+)?/.exec(body?.query ?? "")?.[1] ?? "mutation";
      let answer = answers[url.endsWith("/graphql") ? `graphql ${operation}` : `${method} ${path}`] ?? {};
      if (Array.isArray(answer)) answer = answer.length > 1 ? answer.shift() : answer[0];
      return Response.json(answer, { status: path.endsWith("/update-branch") ? 202 : 200 });
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("requests a branch update at the head shown after checking the base", async () => {
    answers["GET /repos/o/a/pulls/7"] = { base: { ref: "main" } };
    await updatePullBranch("o/a", 7, HEAD, "main");
    expect(calls).toEqual([
      { method: "GET", url: "/repos/o/a/pulls/7", body: undefined },
      { method: "PUT", url: "/repos/o/a/pulls/7/update-branch", body: { expected_head_sha: HEAD } },
    ]);
  });

  it("requires the confirmed base and records GitHub's acceptance as a request", async () => {
    const board = {
      snapshot: { local: [], remote: { "o/a": { slug: "o/a" } } },
      config: { hidden: [] },
      refreshRemote: async () => undefined,
    } as unknown as Board;
    const history = new ActionHistory(":memory:");
    const app = createApp(board, new Cache(":memory:"), {} as CiProvider, new Remote(4318, null), () => null, history);
    const send = (baseRef?: string) =>
      app.request(
        "/api/pull/update-branch",
        {
          method: "POST",
          headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
          body: JSON.stringify({ slug: "o/a", number: 7, headSha: HEAD, baseRef }),
        },
        { local: true },
      );
    expect((await send()).status).toBe(400);
    expect(calls).toEqual([]);

    answers["GET /repos/o/a/pulls/7"] = { base: { ref: "release" }, head: { sha: HEAD } };
    const retargeted = await send("main");
    expect(retargeted.status).toBe(409);
    expect(await retargeted.json()).toMatchObject({ error: expect.stringContaining("base branch changed") });
    expect(calls).toEqual([{ method: "GET", url: "/repos/o/a/pulls/7", body: undefined }]);

    expect((await send("release")).status).toBe(200);
    expect(calls.at(-1)).toEqual({
      method: "PUT",
      url: "/repos/o/a/pulls/7/update-branch",
      body: { expected_head_sha: HEAD },
    });
    expect(history.list({}).entries).toContainEqual(
      expect.objectContaining({
        type: "pull.update-branch",
        status: "ok",
        summary: "Requested a branch update for #7",
      }),
    );
  });

  it("asks again those who requested changes or commented, not bots, the author or those already asked", async () => {
    const review = (login: string, state: string, type = "User") => ({ state, author: { __typename: type, login } });
    answers["graphql PullReviewers"] = {
      data: {
        repository: {
          pullRequest: {
            author: { login: "me" },
            latestReviews: {
              nodes: [
                review("ann", "CHANGES_REQUESTED"),
                review("bob", "COMMENTED"),
                review("cat", "APPROVED"),
                review("dan", "CHANGES_REQUESTED"),
                review("copilot", "COMMENTED", "Bot"),
                review("Me", "COMMENTED"),
              ],
            },
            reviewRequests: { nodes: [{ requestedReviewer: { login: "Dan" } }] },
          },
        },
      },
    };
    expect(await reRequestReviews("o/a", 7)).toEqual(["ann", "bob"]);
    expect(calls.at(-1)).toEqual({
      method: "POST",
      url: "/repos/o/a/pulls/7/requested_reviewers",
      body: { reviewers: ["ann", "bob"] },
    });
  });

  it("refuses when nobody can be asked again, before any write", async () => {
    answers["graphql PullReviewers"] = {
      data: {
        repository: {
          pullRequest: { author: { login: "me" }, latestReviews: { nodes: [] }, reviewRequests: { nodes: [] } },
        },
      },
    };
    await expect(reRequestReviews("o/a", 7)).rejects.toThrow(/Nobody/);
    expect(calls.filter((call) => call.method !== "POST" || !call.url.endsWith("/graphql"))).toEqual([]);
  });

  it("reads how far behind each one is, 20 to a query, with null where GitHub could not compare", async () => {
    const behind = (count: number | null) => ({
      pullRequest: { baseRef: count === null ? null : { compare: { behindBy: count } } },
    });
    const many = Array.from({ length: 21 }, (_, index) => ({ slug: "O/A", number: index + 1 }));
    answers["graphql PullsBehind"] = [
      {
        data: Object.fromEntries(
          many.slice(0, 20).map((_, index) => [`p${index}`, behind(index === 1 ? null : index)]),
        ),
      },
      { data: { p0: behind(9) } },
    ];
    const found = await fetchBehind(many);
    expect(found["o/a#1"]).toBe(0);
    expect(found["o/a#2"]).toBeNull();
    expect(found["o/a#20"]).toBe(19);
    expect(found["o/a#21"]).toBe(9);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.body?.variables).toMatchObject({ o0: "O", n0: "A", k0: 1, h0: "refs/pull/1/head" });
  });

  it("answers the behind counts only for pull requests of repos on the board", async () => {
    const board = {
      snapshot: { local: [], remote: { "org/app": { slug: "Org/App" } } },
      config: { hidden: [] },
    } as unknown as Board;
    const app = createApp(
      board,
      new Cache(":memory:"),
      {} as CiProvider,
      new Remote(4318, null),
      () => null,
      new ActionHistory(":memory:"),
    );
    const get = (query: string) =>
      app.request(`/api/pulls/behind?${query}`, { headers: { host: "127.0.0.1:4317" } }, { local: true });
    expect((await get("pull=other%2Frepo%231")).status).toBe(400);
    expect((await get("")).status).toBe(400);
    answers["graphql PullsBehind"] = { data: { p0: { pullRequest: { baseRef: { compare: { behindBy: 2 } } } } } };
    const response = await get("pull=org%2Fapp%237");
    expect(await response.json()).toEqual({ "org/app#7": 2 });
  });
});
