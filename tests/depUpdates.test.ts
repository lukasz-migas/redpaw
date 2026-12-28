import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache } from "../src/server/config.ts";
import {
  autoMergeDepPull,
  fetchDepUpdates,
  fetchMergePreviews,
  mapDepPull,
  mergeDepPull,
  mergePickedPull,
  NO_CHECKS_AFTER_MS,
} from "../src/server/depUpdates.ts";
import { ActionHistory } from "../src/server/history.ts";
import { Remote } from "../src/server/remote.ts";
import {
  autoMergeable,
  depState,
  groupUpdates,
  isGreenUpdate,
  mergeable,
  notReady,
  parseUpdate,
} from "../src/shared/depUpdates.ts";
import type { BulkEvent, DepPull, FoundPull, MergePreview } from "../src/shared/types.ts";
import { pickedBatch } from "../src/web/components/PullMergeBar.tsx";

// the token normally comes from `gh auth token`
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (_file: string, _args: string[], _options: unknown, done: (e: null, out: string, err: string) => void) =>
    done(null, "test-token\n", ""),
}));

const HEAD = "a".repeat(40);

function pull(change: Partial<DepPull> = {}): DepPull {
  return {
    slug: "o/a",
    number: 1,
    title: "Bump hono from 4.13.23 to 4.13.24",
    url: "https://github.com/o/a/pull/1",
    bot: "dependabot",
    headSha: HEAD,
    isDraft: false,
    mergeable: "MERGEABLE",
    checks: "SUCCESS",
    failedCheckUrl: null,
    mergeMethod: "squash",
    autoMergeAllowed: true,
    autoMerge: false,
    updatedAt: "2026-12-08T10:00:00Z",
    ...change,
  };
}

function preview(change: Partial<MergePreview> = {}): MergePreview {
  return {
    slug: "o/a",
    number: 1,
    title: "Fix it",
    open: true,
    isDraft: false,
    mergeable: "MERGEABLE",
    checks: "SUCCESS",
    changesRequested: false,
    headSha: HEAD,
    baseRef: "main",
    ownHeadRef: "fix-it",
    mergeState: "CLEAN",
    mergeMethod: "squash",
    bot: false,
    approved: false,
    ...change,
  };
}

describe("pull requests picked for a batch merge", () => {
  it("says why one is not ready", () => {
    expect(notReady(preview())).toBeNull();
    // no checks at all in a repo without any; GitHub still working out conflicts is left to the server
    expect(notReady(preview({ checks: null, mergeable: "UNKNOWN" }))).toBeNull();
    for (const [change, why] of [
      [{ open: false }, /no longer open/],
      [{ isDraft: true }, /draft/],
      [{ mergeable: "CONFLICTING" }, /conflicts/],
      [{ checks: "FAILURE" }, /failing/],
      [{ checks: "PENDING" }, /running/],
      [{ checks: "EXPECTED" }, /not registered/],
      [{ mergeState: "BEHIND" }, /behind its base/],
      [{ mergeState: "UNSTABLE" }, /not green/],
      [{ mergeState: "BLOCKED" }, /protection blocks/],
      [{ mergeState: "BLOCKED", bot: true, approved: true }, /protection blocks/],
      [{ mergeMethod: null }, /no merge method/],
      [{ changesRequested: true }, /asks for changes/],
    ] as const) {
      expect(notReady(preview(change))).toMatch(why);
    }
    // the approval a batch gives a bot's may be all that protection waits for
    expect(notReady(preview({ mergeState: "BLOCKED", bot: true }))).toBeNull();
  });

  it("leaves out one that goes into the branch of another picked one, whatever becomes of that one", () => {
    const picked = [7, 8, 9].map((number) => ({ slug: "o/a", number, title: `PR ${number}` }));
    const batch = pickedBatch(picked, [
      preview({ number: 7, ownHeadRef: "first" }),
      preview({ number: 8, ownHeadRef: "second", baseRef: "first" }),
      // a fork's branch is not the base of the same name
      preview({ number: 9, ownHeadRef: null }),
    ]);
    expect(batch.pulls.map((pull) => pull.number)).toEqual([7, 9]);
    expect(batch.skipped).toEqual([
      { slug: "o/a", number: 8, title: "PR 8", why: "goes into the branch of #7, which is also selected" },
    ]);
  });

  it("takes the ready ones oldest first, and lists the rest with the reason", () => {
    const batch = pickedBatch(
      [
        { slug: "O/A", number: 9, title: "Nine" },
        { slug: "O/A", number: 2, title: "Two" },
        { slug: "O/A", number: 5, title: "Five" },
        { slug: "O/A", number: 7, title: "Seven" },
      ],
      [preview({ number: 9 }), preview({ number: 2 }), preview({ number: 5, checks: "FAILURE" })],
    );
    expect(batch.title).toBe("Merge 2 pull requests");
    expect(batch.pulls.map((pull) => pull.number)).toEqual([2, 9]);
    expect(batch.skipped).toEqual([
      { slug: "O/A", number: 5, title: "Five", why: "checks failing" },
      { slug: "O/A", number: 7, title: "Seven", why: "GitHub could not read it" },
    ]);
  });

  it("knows a green dependency update in the list", () => {
    const found = (change: Partial<FoundPull> = {}): FoundPull => ({
      slug: "o/a",
      number: 1,
      title: "Bump hono from 4.13.23 to 4.13.24",
      url: "https://github.com/o/a/pull/1",
      updatedAt: "2026-12-08T10:00:00Z",
      author: "dependabot[bot]",
      assignees: [],
      labels: [],
      state: "open",
      isDraft: false,
      mergeable: "MERGEABLE",
      checks: "SUCCESS",
      ...change,
    });
    expect(isGreenUpdate(found(), true)).toBe(true);
    // as the board's own read names the author
    expect(isGreenUpdate(found({ author: "renovate" }), true)).toBe(true);
    expect(isGreenUpdate(found({ checks: null }), false)).toBe(true);
    for (const change of [
      { author: "someone" },
      { author: null },
      { state: "merged" },
      { isDraft: true },
      { mergeable: "CONFLICTING" },
      { checks: "PENDING" },
      { checks: null },
      { checks: undefined },
    ] as Partial<FoundPull>[]) {
      expect(isGreenUpdate(found(change), true)).toBe(false);
    }
  });
});

describe("parseUpdate", () => {
  it("reads the package and version from Dependabot and Renovate titles", () => {
    for (const [title, name, to] of [
      ["Bump hono from 4.13.23 to 4.13.24", "hono", "4.13.24"],
      ["build(deps): bump hono from 4.13.23 to 4.13.24 in /web", "hono", "4.13.24"],
      ["chore(deps-dev): Bump @types/node from 26.6.10 to 26.6.11", "@types/node", "26.6.11"],
      ["chore(deps): update dependency hono to v4.13.24", "hono", "4.13.24"],
      ["Update dependency @types/node to v26.6.11", "@types/node", "26.6.11"],
      ["fix(deps): update rust crate serde to 1.0.200", "serde", "1.0.200"],
      ["chore(deps): update actions/checkout action to v5", "actions/checkout", "5"],
      ["chore(deps): update dependency vite to v8.4.2 [SECURITY]", "vite", "8.4.2"],
      ["Update dependency eslint to v10 (major)", "eslint", "10"],
      ["chore(deps): update biome monorepo to v2.6.11", "biome monorepo", "2.6.11"],
    ] as const) {
      expect([title, parseUpdate(title)]).toEqual([title, { name, to }]);
    }
  });

  it("keeps the title of an update that names no single package", () => {
    expect(parseUpdate("chore(deps): lock file maintenance")).toEqual({ name: "lock file maintenance", to: null });
    expect(parseUpdate("Bump the npm group across 1 directory with 3 updates")).toEqual({
      name: "Bump the npm group with 3 updates",
      to: null,
    });
    expect(parseUpdate("Update all non-major dependencies")).toEqual({
      name: "Update all non-major dependencies",
      to: null,
    });
  });
});

describe("groupUpdates", () => {
  it("groups both bots' pull requests for the same update, the largest group first", () => {
    const groups = groupUpdates([
      pull({ slug: "o/c", number: 3 }),
      pull({ slug: "o/z", number: 9, title: "chore(deps): update dependency vite to v8.4.2" }),
      pull({ slug: "o/b", number: 2, bot: "renovate", title: "chore(deps): update dependency Hono to v4.13.24" }),
      pull({ slug: "o/a", number: 5, title: "Bump hono from 4.13.22 to 4.13.23" }),
    ]);
    expect(groups.map((group) => [group.name, group.to, group.pulls.map((item) => item.slug)])).toEqual([
      ["hono", "4.13.24", ["o/b", "o/c"]],
      ["hono", "4.13.23", ["o/a"]],
      ["vite", "8.4.2", ["o/z"]],
    ]);
  });
});

describe("depState and what a batch may take", () => {
  it("reads each pull request's state, a draft and conflicts before checks", () => {
    expect(depState(pull())).toBe("ready");
    expect(depState(pull({ checks: null }))).toBe("ready");
    expect(depState(pull({ checks: "PENDING" }))).toBe("pending");
    expect(depState(pull({ checks: "ERROR" }))).toBe("failing");
    expect(depState(pull({ checks: "PENDING", mergeable: "CONFLICTING" }))).toBe("conflict");
    expect(depState(pull({ isDraft: true, checks: "FAILURE" }))).toBe("draft");
  });

  it("merges green ones and sets running ones to auto-merge where the repo allows", () => {
    const group = {
      name: "hono",
      to: "4.13.24",
      pulls: [
        pull({ number: 1 }),
        pull({ number: 2, checks: "FAILURE" }),
        pull({ number: 3, mergeMethod: null }),
        pull({ number: 4, checks: "PENDING" }),
        pull({ number: 5, checks: "PENDING", autoMerge: true }),
        pull({ number: 6, checks: "PENDING", autoMergeAllowed: false }),
      ],
    };
    expect(mergeable(group).map((item) => item.number)).toEqual([1]);
    expect(autoMergeable(group).map((item) => item.number)).toEqual([4]);
  });
});

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown> | undefined;
}

describe("dependency batches against GitHub", () => {
  let calls: Call[];
  /**
   * Answers by "METHOD path" (GraphQL by its operation name); an array is answered in turn, and a
   * function is called for its answer.
   */
  let answers: Record<string, unknown>;

  beforeEach(() => {
    calls = [];
    answers = {};
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url: url.replace("https://api.github.com", ""), body });
      const operation = /^\s*(?:query|mutation)\s*(\w+)?/.exec(body?.query ?? "")?.[1] ?? "mutation";
      const key = url.endsWith("/graphql")
        ? `graphql ${operation}`
        : `${method} ${url.replace("https://api.github.com", "")}`;
      let answer = answers[key] ?? {};
      if (Array.isArray(answer)) answer = answer.length > 1 ? answer.shift() : answer[0];
      if (typeof answer === "function") answer = await answer();
      return new Response(JSON.stringify(answer), { status: 200, headers: { etag: `"${calls.length}"` } });
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  const now = (change: Record<string, unknown> = {}, repo: Record<string, unknown> = {}) => ({
    data: {
      repository: {
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: false,
        autoMergeAllowed: true,
        viewerDefaultMergeMethod: "SQUASH",
        ...repo,
        pullRequest: {
          id: "PR_1",
          state: "OPEN",
          isDraft: false,
          headRefOid: HEAD,
          author: { __typename: "Bot", login: "renovate" },
          viewerLatestReview: null,
          autoMergeRequest: null,
          commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
          ...change,
        },
      },
    },
  });
  const target = { slug: "o/a", number: 7, headSha: HEAD };
  const writes = () => calls.filter((call) => call.method !== "GET" && !call.url.endsWith("/graphql"));
  const noWait = async () => undefined;

  it("searches each bot in the repos asked about and keeps only those repos", async () => {
    const node = (slug: string, number: number) => ({
      number,
      title: "Bump hono from 4.13.23 to 4.13.24",
      url: `https://github.com/${slug}/pull/${number}`,
      isDraft: false,
      updatedAt: "2026-12-08T10:00:00Z",
      headRefOid: HEAD,
      mergeable: "MERGEABLE",
      autoMergeRequest: null,
      repository: { nameWithOwner: slug, mergeCommitAllowed: true, viewerDefaultMergeMethod: "MERGE" },
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                state: "FAILURE",
                contexts: {
                  nodes: [
                    { __typename: "CheckRun", conclusion: "SUCCESS", detailsUrl: "https://x/ok" },
                    {
                      __typename: "CheckRun",
                      conclusion: "FAILURE",
                      detailsUrl: "https://github.com/o/a/actions/runs/5/job/6",
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    });
    answers["graphql DepUpdates"] = [
      { data: { search: { issueCount: 0, nodes: [] } } },
      { data: { search: { issueCount: 140, nodes: [node("o/a", 1), node("other/repo", 2)] } } },
    ];
    const found = await fetchDepUpdates(["o/a", "o/b"], () => true);
    expect(calls.map((call) => (call.body?.variables as { q: string }).q)).toEqual([
      "is:pr is:open archived:false author:app/renovate user:o",
      "is:pr is:open archived:false author:app/dependabot user:o",
    ]);
    expect(found.leftOut).toBe(138);
    expect(found.groups).toHaveLength(1);
    expect(found.groups[0]?.pulls).toEqual([
      expect.objectContaining({
        slug: "o/a",
        bot: "dependabot",
        checks: "FAILURE",
        failedCheckUrl: "https://github.com/o/a/actions/runs/5/job/6",
        mergeMethod: "merge",
        autoMergeAllowed: false,
      }),
    ]);
  });

  it("fails the read when GitHub refuses a search, rather than showing nothing to merge", async () => {
    answers["graphql DepUpdates"] = { data: { search: null }, errors: [{ message: "Search timed out" }] };
    await expect(fetchDepUpdates(["o/a"], () => true)).rejects.toThrow("Search timed out");
  });

  it("counts a head with no checks yet as waiting in a repo that runs checks", () => {
    const node = {
      number: 1,
      title: "Bump hono from 4.13.23 to 4.13.24",
      url: "https://github.com/o/a/pull/1",
      headRefOid: HEAD,
      repository: { nameWithOwner: "o/a", squashMergeAllowed: true, viewerDefaultMergeMethod: "SQUASH" },
      commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
    };
    expect(depState(mapDepPull(node, "renovate", true))).toBe("pending");
    expect(depState(mapDepPull(node, "renovate", false))).toBe("ready");
  });

  it("approves, waits for GitHub to call it clean, and merges at the head shown", async () => {
    answers["graphql DepPullNow"] = now();
    answers["GET /repos/o/a/pulls/7"] = [
      { head: { sha: HEAD }, mergeable_state: "unknown" },
      { head: { sha: HEAD }, mergeable_state: "clean" },
    ];
    expect(await mergeDepPull(target, noWait)).toBe("Approved and merged #7 (squash)");
    expect(writes().map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: "POST", url: "/repos/o/a/pulls/7/reviews", body: { event: "APPROVE", body: "" } },
      { method: "PUT", url: "/repos/o/a/pulls/7/merge", body: { merge_method: "squash", sha: HEAD } },
    ]);
  });

  it("merges the lowest open one of a stack with GitHub's asynchronous endpoint (ADR 0034)", async () => {
    answers["graphql DepPullNow"] = now({ viewerLatestReview: { state: "APPROVED" } });
    answers["GET /repos/o/a/pulls/7"] = { head: { sha: HEAD }, mergeable_state: "clean", stack: { number: 3 } };
    answers["GET /repos/o/a/stacks/3"] = {
      pull_requests: [
        { number: 7, state: "open" },
        { number: 8, state: "open" },
      ],
    };
    answers["PUT /repos/o/a/pulls/7/merge-async"] = { status: "pending", details: { uuid: "u1" } };
    answers["GET /repos/o/a/pulls/7/merge-async/u1"] = { status: "merged", details: { sha: "def" } };
    expect(await mergeDepPull(target, noWait)).toBe("Merged #7 (squash)");
    expect(writes().map((call) => call.url)).toEqual(["/repos/o/a/pulls/7/merge-async"]);
  });

  it("does not approve one above another open one of its stack (ADR 0034)", async () => {
    const entries = [6, 7].map((number) => ({ pullRequest: { number, state: "OPEN" } }));
    answers["graphql DepPullNow"] = now({ stack: { entries: { nodes: entries } } });
    answers["GET /repos/o/a/pulls/7"] = { head: { sha: HEAD }, mergeable_state: "clean", stack: { number: 3 } };
    answers["GET /repos/o/a/stacks/3"] = {
      pull_requests: [
        { number: 6, state: "open" },
        { number: 7, state: "open" },
      ],
    };
    await expect(mergeDepPull(target, noWait)).rejects.toThrow("merge #6 first");
    expect(writes()).toEqual([]);
  });

  it("does not approve twice", async () => {
    answers["graphql DepPullNow"] = now({ viewerLatestReview: { state: "APPROVED" } });
    answers["GET /repos/o/a/pulls/7"] = { head: { sha: HEAD }, mergeable_state: "clean" };
    expect(await mergeDepPull(target, noWait)).toBe("Merged #7 (squash)");
    expect(writes().map((call) => call.method)).toEqual(["PUT"]);
  });

  it("leaves open one that branch protection blocks, without bypassing it", async () => {
    answers["graphql DepPullNow"] = now();
    answers["GET /repos/o/a/pulls/7"] = { head: { sha: HEAD }, mergeable_state: "blocked" };
    await expect(mergeDepPull(target, noWait)).rejects.toThrow(/Branch protection blocks the merge/);
    expect(writes().map((call) => call.url)).toEqual(["/repos/o/a/pulls/7/reviews"]);
  });

  it("approves none that GitHub would not merge, such as one with conflicts", async () => {
    answers["graphql DepPullNow"] = now();
    answers["GET /repos/o/a/pulls/7"] = { head: { sha: HEAD }, mergeable_state: "dirty" };
    await expect(mergeDepPull(target, noWait)).rejects.toThrow(/merge conflicts/);
    expect(writes()).toEqual([]);
  });

  it("does not merge one whose checks have not started in a repo that runs checks", async () => {
    answers["graphql DepPullNow"] = now(
      { commits: { nodes: [{ commit: { statusCheckRollup: null } }] } },
      { defaultBranchRef: { target: { statusCheckRollup: { state: "SUCCESS" } } } },
    );
    await expect(mergeDepPull(target, noWait)).rejects.toThrow(/have not registered yet/);
    expect(writes()).toEqual([]);
  });

  it("merges a head with no checks in a repo without any only once it is no longer fresh", async () => {
    const pushed = (ago: number) => ({
      commits: {
        nodes: [{ commit: { committedDate: new Date(Date.now() - ago).toISOString(), statusCheckRollup: null } }],
      },
    });
    answers["graphql DepPullNow"] = now(pushed(10_000));
    answers["GET /repos/o/a/pulls/7"] = { head: { sha: HEAD }, mergeable_state: "clean" };
    await expect(mergeDepPull(target, noWait)).rejects.toThrow(/have not registered yet/);
    // no date at all counts as fresh
    answers["graphql DepPullNow"] = now({ commits: { nodes: [{ commit: { statusCheckRollup: null } }] } });
    await expect(mergeDepPull(target, noWait)).rejects.toThrow(/have not registered yet/);
    expect(writes()).toEqual([]);

    answers["graphql DepPullNow"] = now(pushed(NO_CHECKS_AFTER_MS + 1000));
    expect(await mergeDepPull(target, noWait)).toBe("Approved and merged #7 (squash)");
  });

  it("refuses before any write one that moved, failed, is not a bot's, or is closed", async () => {
    for (const [change, error] of [
      [{ headRefOid: "b".repeat(40) }, /new commits/],
      [{ commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } }, /not green/],
      [{ author: { __typename: "User", login: "renovate" } }, /not a Renovate or Dependabot/],
      [{ state: "MERGED" }, /already merged/],
      [{ isDraft: true }, /draft/],
    ] as const) {
      answers["graphql DepPullNow"] = now(change);
      await expect(mergeDepPull(target, noWait)).rejects.toThrow(error);
    }
    answers["graphql DepPullNow"] = now({}, { mergeCommitAllowed: false, squashMergeAllowed: false });
    await expect(mergeDepPull(target, noWait)).rejects.toThrow(/no merge method/);
    expect(writes()).toEqual([]);
  });

  it("merges a person's pull request picked from the list without approving it", async () => {
    const person = { author: { __typename: "User", login: "someone" } };
    answers["graphql DepPullNow"] = now(person);
    answers["GET /repos/o/a/pulls/7"] = { head: { sha: HEAD }, mergeable_state: "clean" };
    expect(await mergePickedPull(target, noWait)).toBe("Merged #7 (squash)");
    expect(writes().map((call) => call.url)).toEqual(["/repos/o/a/pulls/7/merge"]);
  });

  it("approves a bot's picked from the list", async () => {
    answers["graphql DepPullNow"] = now();
    answers["GET /repos/o/a/pulls/7"] = { head: { sha: HEAD }, mergeable_state: "clean" };
    expect(await mergePickedPull(target, noWait)).toBe("Approved and merged #7 (squash)");
  });

  it("refuses a person's without any write when it is blocked, not green, or a review asks for changes", async () => {
    // a person's account named after a bot is still a person
    const author = { __typename: "User", login: "renovate" };
    answers["GET /repos/o/a/pulls/7"] = { head: { sha: HEAD }, mergeable_state: "blocked" };
    for (const [change, error] of [
      [{}, /Branch protection blocks the merge/],
      [{ reviewDecision: "CHANGES_REQUESTED" }, /asks for changes/],
      [{ commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } }, /not green/],
      [{ headRefOid: "b".repeat(40) }, /new commits/],
    ] as const) {
      answers["graphql DepPullNow"] = now({ author, ...change });
      await expect(mergePickedPull(target, noWait)).rejects.toThrow(error);
    }
    expect(writes()).toEqual([]);
  });

  it("reads how picked pull requests stand, leaving out one GitHub cannot read", async () => {
    const node = {
      title: "Fix it",
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      headRefOid: HEAD,
      headRefName: "fix-it",
      baseRefName: "main",
      isCrossRepository: false,
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
      viewerLatestReview: null,
      author: { __typename: "User", login: "someone" },
      commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
    };
    answers["graphql MergePreviews"] = {
      data: {
        p0: {
          squashMergeAllowed: true,
          viewerDefaultMergeMethod: "SQUASH",
          defaultBranchRef: { target: { statusCheckRollup: { state: "SUCCESS" } } },
          pullRequest: node,
        },
        p1: { squashMergeAllowed: true, pullRequest: null },
      },
      errors: [{ message: "Could not resolve to a PullRequest" }],
    };
    expect(
      await fetchMergePreviews([
        { slug: "o/a", number: 1 },
        { slug: "o/a", number: 2 },
      ]),
    ).toEqual([preview({ checks: "EXPECTED" })]);
  });

  it("previews a head with no checks as the merge judges it: waiting while fresh, green once settled", async () => {
    const read = async (committedDate: string | undefined) => {
      const commits = { nodes: [{ commit: { committedDate, statusCheckRollup: null } }] };
      answers["graphql MergePreviews"] = {
        data: { p0: { squashMergeAllowed: true, defaultBranchRef: null, pullRequest: { state: "OPEN", commits } } },
      };
      return (await fetchMergePreviews([{ slug: "o/a", number: 1 }]))[0]?.checks;
    };
    const pushed = (ago: number) => new Date(Date.now() - ago).toISOString();
    expect(await read(pushed(10_000))).toBe("EXPECTED");
    expect(await read(undefined)).toBe("EXPECTED");
    expect(await read(pushed(NO_CHECKS_AFTER_MS + 1000))).toBeNull();
  });

  it("turns on auto-merge with the repo's method at the head shown", async () => {
    answers["graphql DepPullNow"] = now({
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
    });
    answers["GET /repos/o/a/pulls/7"] = { head: { sha: HEAD }, mergeable_state: "blocked" };
    answers["graphql mutation"] = { data: { enablePullRequestAutoMerge: { pullRequest: { number: 7 } } } };
    expect(await autoMergeDepPull(target, noWait)).toBe("Approved #7 and turned on auto-merge (squash)");
    const mutation = calls.find((call) => String(call.body?.query).includes("enablePullRequestAutoMerge"));
    expect(mutation?.body?.variables).toEqual({ id: "PR_1", method: "SQUASH", head: HEAD });
  });

  it("does not turn on auto-merge where it is on, not allowed, or GitHub refuses", async () => {
    answers["graphql DepPullNow"] = now({ autoMergeRequest: { enabledAt: "2026-12-08T10:00:00Z" } });
    expect(await autoMergeDepPull(target, noWait)).toBe("Auto-merge was already on for #7");
    answers["graphql DepPullNow"] = now({}, { autoMergeAllowed: false });
    await expect(autoMergeDepPull(target, noWait)).rejects.toThrow(/does not allow auto-merge/);
    answers["graphql DepPullNow"] = now();
    for (const [state, error] of [
      ["clean", /merge it instead/],
      ["dirty", /merge conflicts/],
    ] as const) {
      answers["GET /repos/o/a/pulls/7"] = { head: { sha: HEAD }, mergeable_state: state };
      await expect(autoMergeDepPull(target, noWait)).rejects.toThrow(error);
    }
    expect(writes()).toEqual([]);
    answers["GET /repos/o/a/pulls/7"] = { head: { sha: HEAD }, mergeable_state: "blocked" };
    answers["graphql DepPullNow"] = now({ viewerLatestReview: { state: "APPROVED" } });
    answers["graphql mutation"] = {
      data: { enablePullRequestAutoMerge: null },
      errors: [{ message: "Pull request is in clean status" }],
    };
    await expect(autoMergeDepPull(target, noWait)).rejects.toThrow("Pull request is in clean status");
  });

  /** An app on a board with one repo, and a way to post a batch to it. */
  const batchApp = () => {
    const board = {
      snapshot: { local: [], remote: { "org/app": { slug: "Org/App" } } },
      config: { hidden: [] },
      run: async () => undefined,
    } as unknown as Board;
    const history = new ActionHistory(":memory:");
    const app = createApp(board, new Cache(":memory:"), {} as CiProvider, new Remote(4318, null), () => null, history);
    const post = (numbers: number[], path = "/api/deps/merge") =>
      app.request(
        path,
        {
          method: "POST",
          headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
          body: JSON.stringify({
            action: "merge",
            pulls: numbers.map((number) => ({ slug: "org/app", number, headSha: HEAD })),
          }),
        },
        { local: true },
      );
    return { history, post };
  };
  const eventsOf = async (response: Response) =>
    (await response.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as BulkEvent);

  it("streams a result per pull request and records each under one batch", async () => {
    answers["graphql DepPullNow"] = [now({ viewerLatestReview: { state: "APPROVED" } }), now({ state: "CLOSED" })];
    answers["GET /repos/Org/App/pulls/7"] = { head: { sha: HEAD }, mergeable_state: "clean" };
    const { history, post } = batchApp();
    const events = await eventsOf(await post([7, 8]));
    expect(events).toEqual([
      { total: 2 },
      { result: { path: "Org/App#7", name: "Org/App#7", ok: true, message: "Merged #7 (squash)" } },
      { result: { path: "Org/App#8", name: "Org/App#8", ok: false, message: "It is already closed" } },
    ]);
    const entries = history.list({}).entries;
    expect(entries.map((entry) => [entry.type, entry.summary, entry.status, entry.batchLabel])).toEqual([
      ["pull.merge", "Did not merge #8", "failed", "Merge dependency updates"],
      ["pull.merge", "Merged #7 (squash)", "ok", "Merge dependency updates"],
    ]);
    expect(new Set(entries.map((entry) => entry.batchId)).size).toBe(1);
  });

  it("merges what was picked from the list under its own batch name, past a failure", async () => {
    const person = { author: { __typename: "User", login: "someone" } };
    answers["graphql DepPullNow"] = [now({ ...person, state: "CLOSED" }), now(person)];
    answers["GET /repos/Org/App/pulls/8"] = { head: { sha: HEAD }, mergeable_state: "clean" };
    const { history, post } = batchApp();
    const events = await eventsOf(await post([7, 8], "/api/pulls/merge"));
    expect(events.slice(1)).toEqual([
      { result: { path: "Org/App#7", name: "Org/App#7", ok: false, message: "It is already closed" } },
      { result: { path: "Org/App#8", name: "Org/App#8", ok: true, message: "Merged #8 (squash)" } },
    ]);
    expect(history.list({}).entries.map((entry) => entry.batchLabel)).toEqual([
      "Merge pull requests",
      "Merge pull requests",
    ]);
  });

  it("leaves to the batch working on it a pull request a second batch asks for", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    answers["graphql DepPullNow"] = async () => {
      await held;
      return now({ viewerLatestReview: { state: "APPROVED" } });
    };
    answers["GET /repos/Org/App/pulls/7"] = { head: { sha: HEAD }, mergeable_state: "clean" };
    const { history, post } = batchApp();
    const first = await post([7]);
    const second = await eventsOf(await post([7]));
    expect(second).toEqual([
      { total: 1 },
      { result: { path: "Org/App#7", name: "Org/App#7", ok: false, message: "Another batch is working on it" } },
    ]);
    release();
    expect((await eventsOf(first))[1]).toEqual({
      result: { path: "Org/App#7", name: "Org/App#7", ok: true, message: "Merged #7 (squash)" },
    });
    expect(history.list({}).entries.map((entry) => entry.summary)).toEqual(["Merged #7 (squash)"]);
    // released when the first batch is done
    expect((await eventsOf(await post([7])))[1]).toMatchObject({ result: { ok: true } });
  });
});
