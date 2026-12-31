import { describe, expect, it } from "vitest";
import { groupPullQueue } from "../src/shared/pullQueue.ts";
import type { FoundPull, GreenMerge } from "../src/shared/types.ts";

const details: NonNullable<FoundPull["queue"]> = {
  headSha: "head",
  baseRef: "main",
  mergeState: "CLEAN",
  reviewDecision: null,
  reviewRequests: 0,
  autoMerge: false,
  canMerge: true,
};

const pull = (number: number, extra: Partial<FoundPull> = {}): FoundPull => ({
  slug: "org/repo",
  number,
  title: `Pull request ${number}`,
  url: `https://github.com/org/repo/pull/${number}`,
  updatedAt: `2026-12-${String(number).padStart(2, "0")}T12:00:00Z`,
  author: "me",
  assignees: [],
  labels: [],
  state: "open",
  isDraft: false,
  checks: "SUCCESS",
  mergeable: "MERGEABLE",
  queue: details,
  ...extra,
});

describe("the pull request queue", () => {
  it("groups each PR once and orders a group by recent activity", () => {
    const authored = [
      pull(1, { queue: { ...details, reviewDecision: "CHANGES_REQUESTED" }, checks: "ERROR" }),
      pull(2, { checks: "FAILURE" }),
      pull(3),
      pull(6),
      pull(7, { isDraft: true }),
      pull(9, { state: "closed" }),
    ];
    const queue = { ...details, reviewRequests: 1 };
    const reviews = [
      pull(4, { author: "reviewee", queue }),
      pull(5, { author: "reviewee", queue, isDraft: true }),
      pull(8, { queue: undefined }),
      pull(9),
      pull(10),
    ];
    const groups = groupPullQueue(authored, reviews, new Map());
    expect(
      Object.fromEntries([...groups].map(([group, entries]) => [group, entries.map(({ pull }) => pull.number)])),
    ).toEqual({ respond: [1], checks: [2], merge: [6, 3], draft: [7], review: [8, 4], waiting: [5] });
  });

  it("requires GitHub to report merge readiness and provides the next step when it does not", () => {
    const groups = groupPullQueue(
      [
        pull(1, { queue: { ...details, mergeState: "BLOCKED" } }),
        pull(2, { queue: { ...details, mergeState: "BEHIND" } }),
        pull(3, { mergeable: "CONFLICTING" }),
        pull(4, { queue: undefined, checks: undefined }),
        pull(5, { queue: { ...details, canMerge: false } }),
        pull(6, { stack: { position: 2, size: 2 } }),
        pull(7, { queue: { ...details, reviewDecision: "REVIEW_REQUIRED" } }),
        pull(8, { checks: "PENDING" }),
      ],
      [],
      new Map(),
    );
    expect(groups.get("update")?.[0]?.reason).toContain("update from main");
    expect(groups.get("conflicts")?.[0]?.reason).toContain("Conflicts with main");
    expect(groups.get("merge")).toBeUndefined();
    expect(groups.get("waiting")?.map(({ reason }) => reason)).toEqual([
      "Checks are running",
      "GitHub requires a review",
      "A pull request lower in the stack must merge first",
      "Merging is unavailable with your repository access or settings",
      "GitHub details are unavailable",
      "GitHub branch rules are blocking the merge",
    ]);
  });

  it("treats auto-merge and an active merge-when-green as waiting, at the queued head and base", () => {
    const pending: GreenMerge = {
      slug: "org/repo",
      number: 2,
      title: "Pull request 2",
      headSha: "head",
      baseRef: "main",
      method: "squash",
      state: "waiting",
      note: null,
      since: "2026-12-01",
      endedAt: null,
    };
    const groups = groupPullQueue(
      [pull(1, { queue: { ...details, autoMerge: true } }), pull(2), pull(3), pull(4)],
      [],
      new Map([
        ["org/repo#2", pending],
        ["org/repo#3", { ...pending, number: 3, headSha: "old" }],
        ["org/repo#4", { ...pending, number: 4, baseRef: "old" }],
      ]),
    );
    expect(groups.get("waiting")?.map(({ pull }) => pull.number)).toEqual([2, 1]);
    expect(groups.get("merge")?.map(({ pull }) => pull.number)).toEqual([4, 3]);
  });
});
