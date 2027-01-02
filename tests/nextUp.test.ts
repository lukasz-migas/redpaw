import { describe, expect, it } from "vitest";
import { buildAttention, buildRows } from "../src/shared/board.ts";
import { buildQueue, isPutAway, isWaiting, type QueueItem, scopeQueue, snoozeTimes } from "../src/shared/nextUp.ts";
import type { Collision, CollisionSide, GreenMerge, InboxItem, PullSummary, RemoteRepo } from "../src/shared/types.ts";
import { overlapsOf } from "../src/web/components/Overlaps.tsx";

const url = (number: number, slug = "Org/App") => `https://github.com/${slug}/pull/${number}`;
const pull = (number: number, over: Partial<PullSummary> = {}): PullSummary => ({
  number,
  title: `PR ${number}`,
  url: url(number),
  isDraft: false,
  updatedAt: "2026-12-01T00:00:00Z",
  createdAt: "2026-12-01T00:00:00Z",
  author: "me",
  headRef: `b${number}`,
  baseRef: "main",
  reviewDecision: null,
  checks: "SUCCESS",
  reviewRequested: [],
  mergeable: "MERGEABLE",
  headSha: `head${number}`,
  autoMerge: false,
  ...over,
});
const remote = (over: Partial<RemoteRepo> = {}): RemoteRepo => ({
  slug: "Org/App",
  url: "https://github.com/Org/App",
  isPrivate: true,
  isArchived: false,
  defaultBranch: "main",
  defaultBranchSha: "tip",
  defaultBranchChecks: "SUCCESS",
  pulls: [],
  pullCount: 0,
  issues: [],
  issueCount: 0,
  ...over,
});
const entry = (number: number, reasons: InboxItem["reasons"], over: Partial<InboxItem> = {}): InboxItem => ({
  slug: "Org/App",
  number,
  kind: "issue",
  title: `Issue ${number}`,
  url: url(number),
  updatedAt: "2026-12-05T00:00:00Z",
  author: "them",
  reasons,
  ...over,
});
const side = (branch: string, of: PullSummary | null = null): CollisionSide => ({
  sha: `sha-${branch}`,
  branch,
  pull: of,
  worktrees: of ? [] : [`/r/${branch}`],
});
const collision = (a: CollisionSide, b: CollisionSide): Collision => ({
  clone: "/r/app",
  slug: "Org/App",
  a,
  b,
  files: ["a.ts"],
});

const queue = (
  repo: Partial<RemoteRepo>,
  {
    inbox = [],
    ...more
  }: { inbox?: InboxItem[]; collisions?: Collision[]; greenMerges?: GreenMerge[]; seen?: Record<string, string> } = {},
): QueueItem[] => {
  const rows = buildRows({
    local: [],
    remote: { "org/app": remote(repo), "org/lib": remote({ slug: "Org/Lib", url: "https://github.com/Org/Lib" }) },
  });
  return buildQueue(buildAttention(rows, "Me", inbox), rows, { viewer: "Me", ...more });
};
const listed = (items: QueueItem[]) => items.map((item) => [item.action, item.number]);

describe("buildQueue", () => {
  it("ranks what waits for the viewer by its next action", () => {
    const items = queue(
      {
        defaultBranchChecks: "FAILURE",
        pulls: [
          pull(1, { reviewDecision: "APPROVED" }),
          pull(2, { mergeable: "CONFLICTING" }),
          pull(3, { checks: "FAILURE", mergeable: "CONFLICTING" }),
          pull(4, { reviewDecision: "CHANGES_REQUESTED", checks: "FAILURE" }),
          pull(5, { author: "other", reviewRequested: ["me"] }),
        ],
      },
      { inbox: [entry(8, ["assigned"]), entry(9, ["assigned", "mentioned"])] },
    );
    expect(listed(items)).toEqual([
      ["fix-main", null],
      ["review", 5],
      ["address-review", 4],
      ["fix-pull", 3],
      ["resolve", 2],
      ["merge", 1],
      ["mention", 9],
      ["assigned", 8],
    ]);
  });

  it("offers a merge only when nothing else is waited for", () => {
    const merging = { slug: "org/app", number: 7, state: "waiting" } as GreenMerge;
    const items = queue(
      {
        pulls: [
          pull(1),
          pull(2, { checks: "PENDING", reviewDecision: "APPROVED" }),
          pull(3, { reviewDecision: "REVIEW_REQUIRED" }),
          pull(4, { reviewRequested: ["other"] }),
          pull(5, { autoMerge: true }),
          pull(6, { isDraft: true }),
          pull(7),
          pull(8, { checks: null, mergeable: "UNKNOWN" }),
        ],
      },
      { greenMerges: [merging] },
    );
    expect(listed(items)).toEqual([
      ["merge", 1],
      ["merge", 8],
    ]);
  });

  it.each(["Old/App", "Org/App"])("leaves out one set to merge when green as %s in a renamed repo", (slug) => {
    const rows = buildRows({ local: [], remote: { "old/app": remote({ pulls: [pull(1), pull(7)] }) } });
    const greenMerges = [{ slug, number: 7, state: "waiting" } as GreenMerge];
    const items = buildQueue(buildAttention(rows, "Me", []), rows, { viewer: "Me", greenMerges });
    expect(listed(items)).toEqual([["merge", 1]]);
  });

  it("lists something once, under its first action, and unseen before seen before older", () => {
    const seen = { [url(5)]: "2026-12-05T00:00:00Z" };
    const items = queue(
      {
        pulls: [
          pull(5, { author: "a", reviewRequested: ["me"], updatedAt: "2026-12-05T00:00:00Z" }),
          pull(6, { author: "a", reviewRequested: ["me"], updatedAt: "2026-12-02T00:00:00Z" }),
        ],
      },
      { inbox: [entry(5, ["review-requested", "mentioned"]), entry(7, ["review-requested"])], seen },
    );
    expect(listed(items)).toEqual([
      ["review", 7],
      ["review", 5],
      ["review", 6],
    ]);
    expect(items[1]?.inbox?.number).toBe(5);
    expect(items.map((item) => isWaiting(item, seen))).toEqual([true, false, true]);
  });

  it("lists the viewer's side of a collision, or adds it to what the pull request waits for", () => {
    const [mine, newer] = [pull(1, { checks: "PENDING" }), pull(2)];
    const theirs = pull(3, { author: "other" });
    const items = queue(
      { pulls: [mine, newer, theirs] },
      {
        collisions: [
          collision(side("b1", mine), side("b3", theirs)),
          collision(side("b1", mine), side("agent")),
          collision(side("b2", newer), side("b1", mine)),
          collision(side("b3", theirs), side("b4", pull(4, { author: "other" }))),
        ],
      },
    );
    expect(items.map((item) => [item.action, item.title, item.overlaps.map((o) => o.with.branch)])).toEqual([
      ["merge", "PR 2", ["b1"]],
      ["collision", "PR 1", ["b3"]],
      ["collision", "agent", ["b1"]],
    ]);
    expect(items[2]).toMatchObject({ kind: "worktree", url: "", id: "collision:/r/app:agent" });
  });

  it("filters by repo, by inbox reason and to unseen items", () => {
    const seen = { [url(8)]: "2026-12-05T00:00:00Z" };
    const lib = entry(9, ["mentioned"], { slug: "org/lib", url: url(9, "Org/Lib") });
    const items = queue({ pulls: [pull(1)] }, { inbox: [entry(8, ["assigned"]), lib] });
    const numbers = (scope: Partial<Parameters<typeof scopeQueue>[1]>) =>
      scopeQueue(items, { repos: [], reasons: [], unseen: false, ...scope }, seen).map((item) => item.number);
    expect(numbers({})).toEqual([1, 9, 8]);
    expect(numbers({ repos: ["ORG/LIB"] })).toEqual([9]);
    expect(numbers({ reasons: ["assigned"] })).toEqual([8]);
    expect(numbers({ unseen: true })).toEqual([1, 9]);
  });

  it.each(["Old/App", "Org/App"])("filters by a repo renamed on GitHub as %s", (slug) => {
    const rows = buildRows({ local: [], remote: { "old/app": remote({ pulls: [pull(1)] }) } });
    const items = buildQueue(buildAttention(rows, "Me", []), rows, { viewer: "Me" });
    expect(listed(scopeQueue(items, { repos: [slug], reasons: [], unseen: false }, {}))).toEqual([["merge", 1]]);
  });
});

describe("isPutAway", () => {
  it("keeps a done item away until it changes, and a snoozed one until its time", () => {
    const [item] = queue({ pulls: [pull(1)] }) as [QueueItem];
    const now = Date.parse("2026-12-22T12:00:00Z");
    const put = (version: string, until: string | null) => isPutAway(item, { [item.id]: { version, until } }, now);
    expect(isPutAway(item, {}, now)).toBe(false);
    expect(put("head1", null)).toBe(true);
    expect(put("head0", null)).toBe(false); // pushed to since
    expect(put("head0", "2026-12-23T09:00:00Z")).toBe(true);
    expect(put("head1", "2026-12-22T09:00:00Z")).toBe(false);
  });
});

it("snoozes for 3 hours, until tomorrow morning or until next Monday morning", () => {
  const days = (now: Date) => snoozeTimes(now).map(({ until }) => [until.getDate(), until.getHours()]);
  expect(days(new Date(2026, 11, 22, 14))).toEqual([
    [22, 17],
    [23, 9],
    [28, 9],
  ]);
  expect(days(new Date(2026, 11, 28, 8))[2]).toEqual([4, 9]); // on a Monday, the one after
  expect(days(new Date(2026, 11, 27, 8))[2]).toEqual([28, 9]); // on a Sunday, the day after
});

it("finds what one side of the collisions conflicts with, whichever side it is", () => {
  const [a, b, c] = [side("a"), side("b"), side("c")];
  const found = overlapsOf([collision(a, b), collision(c, a), collision(b, c)], ({ branch }) => branch === "a");
  expect(found.map((overlap) => overlap.with.branch)).toEqual(["b", "c"]);
});
