import { describe, expect, it } from "vitest";
import {
  atPullHead,
  buildAttention,
  buildRows,
  isUnseen,
  localTotals,
  reuseRows,
  scopeAttention,
  slugFromInput,
} from "../src/shared/board.ts";
import type { InboxItem, LocalRepo, PullSummary, RemoteRepo, Snapshot, WorktreeState } from "../src/shared/types.ts";

const worktree = (over: Partial<WorktreeState> = {}): WorktreeState => ({
  path: "/r/app",
  branch: "main",
  head: "abc1234",
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  changed: 0,
  untracked: 0,
  conflicted: 0,
  isMain: true,
  ...over,
});
const local = (over: Partial<LocalRepo> = {}): LocalRepo => ({
  path: "/r/app",
  name: "app",
  origin: "git@github.com:Org/App.git",
  slug: "Org/App",
  worktrees: [worktree()],
  lastCommit: null,
  ...over,
});
const pull = (over: Partial<PullSummary> = {}): PullSummary => ({
  number: 1,
  title: "t",
  url: "u",
  isDraft: false,
  updatedAt: "2026-01-01T00:00:00Z",
  createdAt: "2026-01-01T00:00:00Z",
  author: "me",
  headRef: "b",
  baseRef: "main",
  reviewDecision: null,
  checks: null,
  reviewRequested: [],
  mergeable: "UNKNOWN",
  headSha: "a".repeat(40),
  autoMerge: false,
  ...over,
});
const remote = (over: Partial<RemoteRepo> = {}): RemoteRepo => ({
  slug: "Org/App",
  url: "https://github.com/Org/App",
  isPrivate: true,
  isArchived: false,
  defaultBranch: "main",
  defaultBranchSha: null,
  defaultBranchChecks: "SUCCESS",
  pulls: [],
  pullCount: 0,
  issues: [],
  issueCount: 0,
  ...over,
});
const snapshot = (over: Partial<Snapshot>): Snapshot => ({
  viewer: "Me",
  local: [],
  remote: {},
  pins: [],
  inbox: [],
  inboxLeftOut: 0,
  inboxError: null,
  inboxSeen: {},
  githubError: null,
  localAt: null,
  remoteAt: null,
  pinsAt: null,
  ...over,
});

describe("buildRows", () => {
  it("joins local and remote by slug regardless of case, and keeps one-sided repos", () => {
    const rows = buildRows(
      snapshot({
        local: [local(), local({ path: "/r/notes", name: "notes", origin: null, slug: null })],
        remote: { "org/app": remote(), "zed/remote-only": remote({ slug: "Zed/remote-only" }) },
      }),
    );
    expect(rows.map((row) => [row.owner, row.name, !!row.local, !!row.remote])).toEqual([
      ["local", "notes", true, false],
      ["Org", "App", true, true],
      ["Zed", "remote-only", false, true],
    ]);
  });

  it("shows the worktrees of a second clone of the same repo in its row, marked as another clone", () => {
    const second = local({
      path: "/elsewhere/app",
      slug: "org/app",
      worktrees: [worktree({ path: "/elsewhere/app", ahead: 2 })],
    });
    const rows = buildRows(snapshot({ local: [local(), second], remote: { "org/app": remote() } }));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.local?.path).toBe("/r/app");
    expect(rows[0]?.local?.worktrees.map((w) => [w.path, w.clone])).toEqual([
      ["/r/app", undefined],
      ["/elsewhere/app", "/elsewhere/app"],
    ]);
    expect(buildAttention(rows, null).localWork).toHaveLength(1); // its unpushed commits count
    expect(second.worktrees[0]?.clone).toBeUndefined(); // the snapshot is left as it was
  });
});

describe("slugFromInput", () => {
  it("accepts owner/name and GitHub addresses of a repo", () => {
    for (const input of [
      "Org/App",
      "  Org/App ",
      "https://github.com/Org/App",
      "https://github.com/Org/App/",
      "github.com/Org/App/pull/3",
      "https://www.github.com/Org/App?tab=readme",
      "https://github.com/Org/App.git",
      "git@github.com:Org/App.git",
    ]) {
      expect([input, slugFromInput(input)]).toEqual([input, "Org/App"]);
    }
  });

  it("refuses anything else", () => {
    for (const input of ["", "App", "a/b/c", "https://gitlab.com/Org/App", "https://github.com/Org", "owner name/x"]) {
      expect([input, slugFromInput(input)]).toEqual([input, null]);
    }
  });
});

describe("localTotals", () => {
  it("sums across worktrees", () => {
    const totals = localTotals(
      local({
        worktrees: [
          worktree({ changed: 2, ahead: 1 }),
          worktree({ isMain: false, untracked: 3 }),
          worktree({ isMain: false }),
        ],
      }),
    );
    expect(totals).toEqual({ changed: 2, untracked: 3, ahead: 1, behind: 0, busyWorktrees: 2 });
  });
});

describe("reuseRows", () => {
  const second = local({ path: "/r/app-2", worktrees: [worktree({ path: "/r/app-2" })] });
  const other = local({ path: "/r/lib", name: "lib", slug: "Org/Lib", origin: "git@github.com:Org/Lib.git" });

  it("returns the previous rows when nothing changed, even for a repo cloned twice", () => {
    const state = { local: [local(), second, other], remote: { "org/app": remote() } };
    const previous = buildRows(state);
    // a timestamp-only update or a fresh copy of the same data
    expect(reuseRows(previous, buildRows(state))).toBe(previous);
    expect(reuseRows(previous, buildRows(structuredClone(state)))).toBe(previous);
  });

  it("keeps the rows that did not change and takes the new ones", () => {
    const previous = buildRows({ local: [local(), other], remote: { "org/app": remote() } });
    const next = reuseRows(
      previous,
      buildRows({ local: [local(), other], remote: { "org/app": remote({ pullCount: 2 }) } }),
    );
    expect(next).not.toBe(previous);
    expect(next[0]?.remote?.pullCount).toBe(2);
    expect(next[0]).not.toBe(previous[0]);
    expect(next[1]).toBe(previous[1]);
  });

  it("returns a new list when a row is added or removed, keeping the rows that stay", () => {
    const previous = buildRows({ local: [local()], remote: {} });
    const added = reuseRows(previous, buildRows({ local: [local(), other], remote: {} }));
    expect(added).not.toBe(previous);
    expect(added[0]).toBe(previous[0]);
    const removed = reuseRows(added, buildRows({ local: [other], remote: {} }));
    expect(removed).toHaveLength(1);
    expect(removed[0]).toBe(added[1]);
  });
});

describe("buildAttention", () => {
  const rows = buildRows(
    snapshot({
      local: [local({ worktrees: [worktree(), worktree({ isMain: false, ahead: 2 })] })],
      remote: {
        "org/app": remote({
          defaultBranchChecks: "FAILURE",
          pulls: [
            pull({ number: 1, checks: "FAILURE" }),
            pull({ number: 2, reviewDecision: "APPROVED" }),
            pull({ number: 3, reviewDecision: "CHANGES_REQUESTED" }),
            pull({ number: 4, checks: "FAILURE", isDraft: true }),
            pull({ number: 5 }),
            pull({ number: 6, author: "other", reviewRequested: ["ME"] }),
            pull({ number: 7, author: "other" }),
          ],
          issues: [
            { number: 9, title: "i", url: "u", updatedAt: "", author: "x", assignees: ["me"], labels: [] },
            { number: 10, title: "j", url: "u", updatedAt: "", author: "x", assignees: [], labels: [] },
          ],
        }),
      },
    }),
  );

  it("collects each kind of attention item", () => {
    const attention = buildAttention(rows, "Me");
    expect(attention.failingCi.map((row) => row.name)).toEqual(["App"]);
    expect(attention.localWork.map((row) => row.name)).toEqual(["App"]);
    expect(attention.myPulls.map((item) => [item.pull.number, item.reason])).toEqual([
      [1, "failing"],
      [2, "approved"],
      [3, "changes requested"],
    ]);
    expect(attention.reviewRequested.map((item) => item.pull.number)).toEqual([6]);
    expect(attention.issues.map((item) => item.issue.number)).toEqual([9, 10]);
  });

  it("still reports CI and local work before the viewer is known", () => {
    const attention = buildAttention(rows, null);
    expect(attention.failingCi).toHaveLength(1);
    expect(attention.localWork).toHaveLength(1);
    expect(attention.myPulls).toHaveLength(0);
  });

  it("lists every open issue, whoever it belongs to, newest first across repos", () => {
    const issue = (number: number, updatedAt: string) => ({
      number,
      title: "t",
      url: `u${number}`,
      updatedAt,
      author: "someone",
      assignees: [],
      labels: [],
    });
    const two = buildRows(
      snapshot({
        remote: {
          "org/app": remote({ issues: [issue(1, "2026-12-03T00:00:00Z"), issue(2, "2026-12-01T00:00:00Z")] }),
          "org/lib": remote({ slug: "Org/Lib", issues: [issue(3, "2026-12-02T00:00:00Z")] }),
        },
      }),
    );
    expect(buildAttention(two, null).issues.map((item) => item.issue.number)).toEqual([1, 3, 2]);
  });
});

describe("the inbox on the attention tab", () => {
  const entry = (number: number, slug: string, reasons: InboxItem["reasons"]): InboxItem => ({
    slug,
    number,
    kind: "issue",
    title: "t",
    url: `https://github.com/${slug}/issues/${number}`,
    updatedAt: "2026-12-05T00:00:00Z",
    author: "them",
    reasons,
  });
  const rows = buildRows(
    snapshot({
      remote: {
        "org/app": remote({ defaultBranchChecks: "FAILURE", pulls: [pull({ number: 4, checks: "FAILURE" })] }),
        "org/lib": remote({ slug: "Org/Lib" }),
      },
    }),
  );
  const inbox = [
    entry(1, "Org/App", ["assigned"]),
    entry(2, "org/lib", ["review-requested", "mentioned"]),
    entry(3, "Org/Hidden", ["mentioned"]),
  ];
  const attention = buildAttention(rows, "me", inbox);

  it("keeps only items of the repos shown, whatever the case of their slug", () => {
    expect(attention.inbox.map(({ row, item }) => [row.name, item.number])).toEqual([
      ["App", 1],
      ["Lib", 2],
    ]);
  });

  it("counts an item as unseen until it is seen at or after its last change", () => {
    const item = entry(1, "Org/App", ["assigned"]);
    expect(isUnseen(item, {})).toBe(true);
    expect(isUnseen(item, { [item.url]: "2026-12-01T00:00:00Z" })).toBe(true);
    expect(isUnseen(item, { [item.url]: "2026-12-05T00:00:00Z" })).toBe(false);
    // the same time written another way (with milliseconds) is no change
    expect(isUnseen(item, { [item.url]: "2026-12-05T00:00:00.000Z" })).toBe(false);
  });

  it("narrows every list to the repos of a filter, and the inbox to its reasons and unseen items", () => {
    const numbers = (scope: Parameters<typeof scopeAttention>[1], seen: Record<string, string> = {}) => {
      const shown = scopeAttention(attention, scope, seen);
      return [shown.failingCi.length, shown.myPulls.length, shown.inbox.map(({ item }) => item.number)];
    };
    expect(numbers({ repos: [], reasons: [], unseen: false })).toEqual([1, 1, [1, 2]]);
    expect(numbers({ repos: ["ORG/LIB"], reasons: [], unseen: false })).toEqual([0, 0, [2]]);
    expect(numbers({ repos: [], reasons: ["mentioned"], unseen: false })).toEqual([1, 1, [2]]);
    const seen = { "https://github.com/Org/App/issues/1": "2026-12-05T00:00:00Z" };
    expect(numbers({ repos: [], reasons: [], unseen: true }, seen)).toEqual([1, 1, [2]]);
  });
});

describe("atPullHead", () => {
  const sha = "abc1234def5678abc1234def5678abc1234def56";
  it("needs the branch name and the head commit to match", () => {
    expect(atPullHead({ branch: "feature", head: "abc1234" }, "feature", sha)).toBe(true);
    // a fork's main is not the local main
    expect(atPullHead({ branch: "main", head: "0000000" }, "main", sha)).toBe(false);
    expect(atPullHead({ branch: "other", head: "abc1234" }, "feature", sha)).toBe(false);
    expect(atPullHead({ branch: "feature", head: null }, "feature", sha)).toBe(false);
  });
});
