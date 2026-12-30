import { describe, expect, it, vi } from "vitest";
import { afterMergeInBackground } from "../src/server/afterMerge.ts";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, normaliseConfig } from "../src/server/config.ts";
import { RateLimitError } from "../src/server/github.ts";
import {
  decide,
  type GreenMergeGitHub,
  GreenMerger,
  NO_CHECKS_GRACE_MS,
  type PullRead,
  readPull,
} from "../src/server/greenMerge.ts";
import { ActionHistory, Refusal } from "../src/server/history.ts";
import { MergeNotDone } from "../src/server/pulls.ts";
import { Remote } from "../src/server/remote.ts";
import type { GreenMerge, MergeMethod } from "../src/shared/types.ts";
import { diffAlerts } from "../src/web/alerts.ts";

vi.mock("../src/server/afterMerge.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/afterMerge.ts")>()),
  afterMergeInBackground: vi.fn(),
}));

// the token normally comes from `gh auth token`
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (_file: string, _args: string[], _options: unknown, done: (e: null, out: string, err: string) => void) =>
    done(null, "test-token\n", ""),
}));

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);

function read(change: Partial<PullRead> = {}): PullRead {
  return {
    title: "Add the parser",
    state: "OPEN",
    isDraft: false,
    headSha: HEAD,
    baseRef: "main",
    mergeState: "CLEAN",
    reviewDecision: null,
    checks: "SUCCESS",
    autoMerge: false,
    autoMergeAllowed: false,
    methods: ["squash", "merge"],
    canMerge: true,
    stackedOn: null,
    ...change,
  };
}

describe("decide", () => {
  const merge = { headSha: HEAD };

  it("merges only a clean or hooked pull request at the head it was set at, with its checks passed", () => {
    expect(decide(merge, read())).toEqual({ kind: "merge" });
    expect(decide(merge, read({ mergeState: "HAS_HOOKS" }))).toEqual({ kind: "merge" });
    // no checks once the merger trusts that there are none (see the grace test below)
    expect(decide(merge, read({ checks: null }))).toEqual({ kind: "merge" });
  });

  it("waits for checks, a rerun, reviews and branch protection, never going past it", () => {
    for (const [change, note] of [
      [{ checks: "PENDING" }, /Waiting for its checks/],
      [{ checks: "EXPECTED" }, /Waiting for its checks/],
      [{ checks: "FAILURE" }, /rerun/],
      [{ isDraft: true }, /draft/],
      [{ reviewDecision: "CHANGES_REQUESTED" }, /Changes were requested/],
      [{ mergeState: "BLOCKED" }, /Branch protection/],
      [{ mergeState: "UNKNOWN" }, /work out/],
    ] as const) {
      const verdict = decide(merge, read(change as Partial<PullRead>));
      expect(verdict.kind).toBe("wait");
      expect(verdict.kind === "wait" && verdict.note).toMatch(note);
    }
  });

  it("stops on a push past the head, a closed or missing pull request, and notes one merged elsewhere", () => {
    expect(decide(merge, read({ headSha: OTHER }))).toMatchObject({ kind: "stop", note: /New commits/ });
    // only a new head clears these, and a new head stops it anyway
    expect(decide(merge, read({ mergeState: "DIRTY" }))).toMatchObject({ kind: "stop", note: /conflicts/ });
    expect(decide(merge, read({ mergeState: "BEHIND" }))).toMatchObject({ kind: "stop", note: /up to date/ });
    expect(decide(merge, read({ state: "CLOSED" }))).toMatchObject({ kind: "stop" });
    expect(decide(merge, null)).toMatchObject({ kind: "stop" });
    expect(decide(merge, read({ state: "MERGED" }))).toMatchObject({ kind: "merged" });
  });
});

describe("decide, on another base branch", () => {
  it("stops one that goes elsewhere now, but not one kept from before the base was noted", () => {
    const now = read({ baseRef: "release" });
    expect(decide({ headSha: HEAD, baseRef: "main" }, now)).toEqual({
      kind: "stop",
      note: "It now goes into release; set it again to merge it there",
    });
    expect(decide({ headSha: HEAD, baseRef: "release" }, now)).toEqual({ kind: "merge" });
    expect(decide({ headSha: HEAD }, now)).toEqual({ kind: "merge" });
  });

  it("notes the base when it is set, and never merges it into another", async () => {
    const merges: number[] = [];
    let baseRef = "main";
    const github: GreenMergeGitHub = {
      read: async () => read({ checks: baseRef === "main" ? "PENDING" : "SUCCESS", baseRef }),
      merge: async (_slug, number) => void merges.push(number),
      autoMerge: async () => undefined,
    };
    const merger = new GreenMerger(fakeBoard().board, new Cache(":memory:"), new ActionHistory(":memory:"), github);
    await merger.set("Org/App", 7, HEAD, null);
    await merger.checkSoon();
    expect(merger.list()).toMatchObject([{ state: "waiting", baseRef: "main" }]);
    baseRef = "release";
    await merger.checkSoon();
    expect(merger.list()).toMatchObject([{ state: "stopped" }]);
    expect(merges).toEqual([]);
  });
});

describe("readPull", () => {
  it("names the lowest open pull request of a stack, unless it is the one read (ADR 0034)", async () => {
    // GitHub does not say in which order it lists them
    const entries = [
      { number: 12, state: "OPEN" },
      { number: 11, state: "OPEN" },
      { number: 10, state: "MERGED" },
    ].map((pullRequest, index) => ({ position: 3 - index, pullRequest }));
    let stack: unknown = { entries: { nodes: entries } };
    vi.stubGlobal(
      "fetch",
      async () => new Response(JSON.stringify({ data: { repository: { pullRequest: { state: "OPEN", stack } } } })),
    );
    try {
      expect((await readPull("org/app", 12))?.stackedOn).toBe(11);
      expect((await readPull("org/app", 11))?.stackedOn).toBeNull();
      stack = null;
      expect((await readPull("org/app", 7))?.stackedOn).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** A board with one repo, as much of one as the merger uses. */
function fakeBoard(mergeWhenGreen = true) {
  const published: GreenMerge[][] = [];
  const refreshed: string[][] = [];
  const board = {
    config: normaliseConfig({ mergeWhenGreen }),
    snapshot: { local: [], remote: { "org/app": { slug: "Org/App" } } },
    greenMerger: null,
    setGreenMerges: (merges: GreenMerge[]) => published.push(merges),
    refreshRemote: async (slugs: string[]) => {
      refreshed.push(slugs);
    },
  };
  return { board: board as unknown as Board, raw: board, published, refreshed };
}

/** GitHub as the merger sees it: `reads` answer in turn (the last one repeats), writes are kept. */
function fakeGitHub(...reads: (PullRead | null)[]) {
  const writes: { kind: string; method: MergeMethod; headSha: string }[] = [];
  let failMerge: Error | null = null;
  const github: GreenMergeGitHub = {
    read: async () => (reads.length > 1 ? reads.shift() : reads[0]) ?? null,
    merge: async (_slug, _number, method, headSha) => {
      if (failMerge) throw failMerge;
      writes.push({ kind: "merge", method, headSha });
    },
    autoMerge: async (_slug, _number, method, headSha) => {
      writes.push({ kind: "auto-merge", method, headSha });
    },
  };
  return { github, writes, failNext: (error: Error) => (failMerge = error) };
}

describe("GreenMerger", () => {
  it("starts requested reruns only after validation and before enabling auto-merge", async () => {
    const { board } = fakeBoard(false);
    const { github, writes } = fakeGitHub(read({ autoMergeAllowed: true, mergeState: "BLOCKED", checks: "FAILURE" }));
    const merger = new GreenMerger(board, new Cache(":memory:"), new ActionHistory(":memory:"), github);
    let reran = false;
    await expect(
      merger.set("Org/App", 7, OTHER, null, async () => {
        reran = true;
      }),
    ).rejects.toThrow(/new commits/);
    expect(reran).toBe(false);
    await merger.set("Org/App", 7, HEAD, null, async () => {
      expect(writes).toEqual([]);
      reran = true;
    });
    expect(reran).toBe(true);
    expect(writes).toHaveLength(1);
  });

  it("does not enable auto-merge when the requested rerun fails", async () => {
    const { github, writes } = fakeGitHub(read({ autoMergeAllowed: true, mergeState: "BLOCKED", checks: "FAILURE" }));
    const merger = new GreenMerger(fakeBoard().board, new Cache(":memory:"), new ActionHistory(":memory:"), github);
    await expect(
      merger.set("Org/App", 7, HEAD, null, async () => {
        throw new Error("rerun failed");
      }),
    ).rejects.toThrow("rerun failed");
    expect(writes).toEqual([]);
  });

  it("explains how to proceed when a requested rerun has no failing checks", async () => {
    const { github, writes } = fakeGitHub(read({ checks: "PENDING" }));
    const merger = new GreenMerger(fakeBoard().board, new Cache(":memory:"), new ActionHistory(":memory:"), github);
    const rerun = vi.fn();
    await expect(merger.set("Org/App", 7, HEAD, null, rerun)).rejects.toThrow(/unchecked/);
    expect(rerun).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("asks GitHub to auto-merge where branch protection waits, without keeping it", async () => {
    const { board } = fakeBoard(false);
    const { github, writes } = fakeGitHub(read({ autoMergeAllowed: true, mergeState: "BLOCKED", checks: "PENDING" }));
    const merger = new GreenMerger(board, new Cache(":memory:"), new ActionHistory(":memory:"), github);
    expect(await merger.set("Org/App", 7, HEAD, "merge")).toMatchObject({ via: "github", method: "merge" });
    expect(writes).toEqual([{ kind: "auto-merge", method: "merge", headSha: HEAD }]);
    expect(merger.list()).toEqual([]);
  });

  it("keeps one GitHub cannot wait for, then merges it once its checks pass, recorded in the history", async () => {
    const { board, published, refreshed } = fakeBoard();
    const { github, writes } = fakeGitHub(
      read({ checks: "PENDING", mergeState: "UNSTABLE" }), // set
      read({ checks: "PENDING", mergeState: "UNSTABLE" }), // the check set starts
      read({ checks: "PENDING", mergeState: "UNSTABLE" }), // the one asked for meanwhile runs after it
      read(), // green
    );
    const history = new ActionHistory(":memory:");
    const merger = new GreenMerger(board, new Cache(":memory:"), history, github);
    expect(await merger.set("Org/App", 7, HEAD, null)).toMatchObject({ via: "redpaw", method: "squash" });
    await merger.checkSoon();
    expect(merger.list()).toMatchObject([{ state: "waiting", note: "Waiting for its checks" }]);
    expect(writes).toEqual([]);

    await merger.checkSoon();
    expect(writes).toEqual([{ kind: "merge", method: "squash", headSha: HEAD }]);
    expect(merger.list()).toMatchObject([{ state: "merged" }]);
    expect(published.at(-1)).toMatchObject([{ state: "merged" }]);
    expect(refreshed).toEqual([["Org/App"]]);
    expect(history.list({}).entries.map((entry) => [entry.type, entry.summary, entry.status])).toEqual([
      ["pull.merge", "Merged #7 (squash) once its checks passed", "ok"],
    ]);
  });

  it("merges a head with no checks only once it stayed without any for the grace period", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { board } = fakeBoard();
      const { github, writes } = fakeGitHub(read({ checks: null }));
      const merger = new GreenMerger(board, new Cache(":memory:"), new ActionHistory(":memory:"), github);
      await merger.set("Org/App", 7, HEAD, null);
      await merger.checkSoon();
      expect(merger.list()).toMatchObject([{ state: "waiting", note: "Waiting for its checks" }]);
      vi.setSystemTime(Date.now() + NO_CHECKS_GRACE_MS - 1000);
      await merger.checkSoon();
      expect(writes).toEqual([]);

      vi.setSystemTime(Date.now() + 1000);
      await merger.checkSoon();
      expect(writes).toEqual([{ kind: "merge", method: "squash", headSha: HEAD }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts the grace period again when checks showed up in between", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { board } = fakeBoard();
      const { github, writes } = fakeGitHub(
        read({ checks: null }), // set
        read({ checks: null }), // first seen without checks
        read({ checks: "PENDING", mergeState: "UNSTABLE" }),
        read({ checks: null }),
      );
      const merger = new GreenMerger(board, new Cache(":memory:"), new ActionHistory(":memory:"), github);
      await merger.set("Org/App", 7, HEAD, null);
      await merger.checkSoon();
      vi.setSystemTime(Date.now() + NO_CHECKS_GRACE_MS);
      await merger.checkSoon();
      await merger.checkSoon();
      expect(writes).toEqual([]);
      expect(merger.list()).toMatchObject([{ state: "waiting" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses before keeping one that moved, is a draft, has GitHub's auto-merge on or cannot be merged", async () => {
    for (const [change, error] of [
      [{ mergeState: "BEHIND" }, /up to date/],
      [{ mergeState: "DIRTY" }, /conflicts/],
      [{ headSha: OTHER }, /new commits/],
      [{ isDraft: true }, /draft/],
      [{ autoMerge: true }, /already on/],
      [{ canMerge: false }, /cannot merge/],
      [{ state: "MERGED" }, /already merged/],
    ] as const) {
      const { github } = fakeGitHub(read(change as Partial<PullRead>));
      const merger = new GreenMerger(fakeBoard().board, new Cache(":memory:"), new ActionHistory(":memory:"), github);
      await expect(merger.set("Org/App", 7, HEAD, null)).rejects.toThrow(error);
      await expect(merger.set("Org/App", 7, HEAD, null)).rejects.toBeInstanceOf(Refusal);
      expect(merger.list()).toEqual([]);
    }
  });

  it("keeps none while the setting is off, and stops those waiting once it is turned off", async () => {
    const off = new GreenMerger(
      fakeBoard(false).board,
      new Cache(":memory:"),
      new ActionHistory(":memory:"),
      fakeGitHub(read({ checks: "PENDING" })).github,
    );
    await expect(off.set("Org/App", 7, HEAD, null)).rejects.toThrow(/settings/);

    const { board, raw } = fakeBoard();
    const merger = new GreenMerger(
      board,
      new Cache(":memory:"),
      new ActionHistory(":memory:"),
      fakeGitHub(read({ checks: "PENDING" })).github,
    );
    await merger.set("Org/App", 7, HEAD, null);
    raw.config = normaliseConfig({ mergeWhenGreen: false });
    merger.tick(true);
    expect(merger.list()).toMatchObject([{ state: "stopped", note: /turned off/ }]);
  });

  it("does not merge one stopped by turning the setting off while its read was under way", async () => {
    const { board, raw } = fakeBoard();
    let answer: (pull: PullRead) => void = () => undefined;
    const merges: string[] = [];
    let reads = 0;
    const github: GreenMergeGitHub = {
      read: (): Promise<PullRead> =>
        ++reads <= 3 ? Promise.resolve(read({ checks: "PENDING" })) : new Promise((resolve) => (answer = resolve)),
      merge: async () => {
        merges.push("merge");
      },
      autoMerge: async () => undefined,
    };
    const merger = new GreenMerger(board, new Cache(":memory:"), new ActionHistory(":memory:"), github);
    await merger.set("Org/App", 7, HEAD, null);
    await merger.checkSoon(); // reads 2 and 3: the check set starts, and the one asked for meanwhile
    const checking = merger.checkSoon(); // its read waits for `answer`
    await vi.waitFor(() => expect(reads).toBe(4));
    raw.config = normaliseConfig({ mergeWhenGreen: false });
    merger.tick(true);
    answer(read());
    await checking;
    expect(merges).toEqual([]);
    expect(merger.list()).toMatchObject([{ state: "stopped", note: /turned off/ }]);
  });

  it("logs a check that fails to save or show, instead of leaving it unhandled", async () => {
    const { board, raw } = fakeBoard();
    const merger = new GreenMerger(
      board,
      new Cache(":memory:"),
      new ActionHistory(":memory:"),
      fakeGitHub(read({ checks: "PENDING" })).github,
    );
    await merger.set("Org/App", 7, HEAD, null);
    await merger.checkSoon();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    raw.setGreenMerges = () => {
      throw new Error("disk full");
    };
    merger.tick(true, Date.now() + 61_000);
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(expect.stringMatching(/disk full/)));
    logged.mockRestore();
  });

  it("stops one with new commits, and one GitHub refuses to merge, with the reason", async () => {
    const moved = fakeGitHub(read({ checks: "PENDING" }), read({ headSha: OTHER }));
    const merger = new GreenMerger(
      fakeBoard().board,
      new Cache(":memory:"),
      new ActionHistory(":memory:"),
      moved.github,
    );
    await merger.set("Org/App", 7, HEAD, null);
    await merger.checkSoon();
    expect(merger.list()).toMatchObject([{ state: "stopped", note: /New commits/ }]);
    expect(moved.writes).toEqual([]);

    const refused = fakeGitHub(read({ checks: "PENDING" }), read());
    refused.failNext(new Error("Base branch was modified"));
    const other = new GreenMerger(
      fakeBoard().board,
      new Cache(":memory:"),
      new ActionHistory(":memory:"),
      refused.github,
    );
    await other.set("Org/App", 7, HEAD, null);
    await other.checkSoon();
    expect(other.list()).toMatchObject([{ state: "stopped", note: /Base branch was modified/ }]);
  });

  it("keeps waiting, and merges on a later read, when the merge hits a rate limit (ADR 0028)", async () => {
    const limited = fakeGitHub(read({ checks: "PENDING" }), read());
    const until = Date.now() + 60_000;
    limited.failNext(new RateLimitError(until, "all"));
    const history = new ActionHistory(":memory:");
    const merger = new GreenMerger(fakeBoard().board, new Cache(":memory:"), history, limited.github);
    await merger.set("Org/App", 7, HEAD, null);
    await merger.checkSoon();
    expect(merger.list()).toMatchObject([{ state: "waiting", note: /secondary rate limit reached.*stays waiting/ }]);
    // the failed try does not say it merged
    expect(history.list({}).entries[0]).toMatchObject({
      status: "failed",
      summary: "Merge #7 (squash) once its checks passed",
    });
    limited.failNext(null as unknown as Error);
    // a read before the limit resets does not try, nor record, the merge again
    await merger.checkSoon();
    expect(merger.list()).toMatchObject([{ state: "waiting" }]);
    expect(history.list({}).entries).toHaveLength(1);
    vi.useFakeTimers({ toFake: ["Date"], now: until + 1 });
    await merger.checkSoon();
    vi.useRealTimers();
    expect(merger.list()).toMatchObject([{ state: "merged" }]);
    expect(limited.writes).toEqual([{ kind: "merge", method: "squash", headSha: HEAD }]);
  });

  it("refuses one stacked on another open one, and stops one that became so (ADR 0034)", async () => {
    const above = fakeGitHub(read({ stackedOn: 6 }));
    const merger = new GreenMerger(
      fakeBoard().board,
      new Cache(":memory:"),
      new ActionHistory(":memory:"),
      above.github,
    );
    await expect(merger.set("Org/App", 7, HEAD, null)).rejects.toThrow("merge #6 first");
    expect(decide({ headSha: HEAD }, read({ stackedOn: 6 }))).toMatchObject({ kind: "stop", note: /merge #6 first/ });
    expect(above.writes).toEqual([]);
  });

  it("keeps waiting while GitHub is still merging one, and notes it merged later (ADR 0034)", async () => {
    const slow = fakeGitHub(read({ checks: "PENDING" }), read(), read(), read({ state: "MERGED" }));
    slow.failNext(new MergeNotDone("GitHub is still merging it; look again in a moment"));
    const history = new ActionHistory(":memory:");
    const merger = new GreenMerger(fakeBoard().board, new Cache(":memory:"), history, slow.github);
    await merger.set("Org/App", 7, HEAD, null);
    await merger.checkSoon();
    expect(merger.list()).toMatchObject([{ state: "waiting", note: /still merging/ }]);
    // the next read leaves it alone, and the one after finds it merged
    await merger.checkSoon();
    expect(history.list({}).entries).toHaveLength(1);
    await merger.checkSoon();
    expect(merger.list()).toMatchObject([{ state: "merged", note: "Merged on GitHub" }]);
  });

  it("runs what follows a merge once one GitHub took is merged, also after a restart (ADR 0034)", async () => {
    const after = vi.mocked(afterMergeInBackground);
    after.mockClear();
    const cache = new Cache(":memory:");
    const history = new ActionHistory(":memory:");
    const slow = fakeGitHub(read({ checks: "PENDING" }), read());
    slow.failNext(new MergeNotDone("GitHub is still merging it; look again in a moment"));
    const first = new GreenMerger(fakeBoard().board, cache, history, slow.github);
    await first.set("Org/App", 7, HEAD, null);
    await first.checkSoon();
    expect(after).not.toHaveBeenCalled();

    const { board, refreshed } = fakeBoard();
    const again = new GreenMerger(board, cache, history, fakeGitHub(read({ state: "MERGED" })).github);
    await again.checkSoon();
    expect(again.list()).toMatchObject([{ state: "merged" }]);
    expect(after).toHaveBeenCalledTimes(1);
    expect(after.mock.calls[0]?.[2]).toMatchObject({ slug: "Org/App", number: 7, headSha: HEAD });
    expect(refreshed).toEqual([["Org/App"]]);
  });

  it("leaves one merged elsewhere to whoever merged it", async () => {
    const after = vi.mocked(afterMergeInBackground);
    after.mockClear();
    const { board } = fakeBoard();
    const elsewhere = fakeGitHub(read({ checks: "PENDING" }), read({ state: "MERGED" }));
    const merger = new GreenMerger(board, new Cache(":memory:"), new ActionHistory(":memory:"), elsewhere.github);
    await merger.set("Org/App", 7, HEAD, null);
    await merger.checkSoon();
    expect(merger.list()).toMatchObject([{ state: "merged", note: "Merged on GitHub" }]);
    expect(after).not.toHaveBeenCalled();
  });

  it("keeps waiting ones across a restart, and forgets one that was stopped", async () => {
    const cache = new Cache(":memory:");
    const history = new ActionHistory(":memory:");
    const pending = fakeGitHub(read({ checks: "PENDING" }));
    const first = new GreenMerger(fakeBoard().board, cache, history, pending.github);
    await first.set("Org/App", 7, HEAD, null);
    await first.set("Org/App", 8, HEAD, null);
    expect(first.stop("Org/App", 8)).toBe(true);
    expect(first.stop("Org/App", 8)).toBe(false);

    const { board, published } = fakeBoard();
    const again = new GreenMerger(board, cache, history, pending.github);
    expect(again.list().map((merge) => merge.number)).toEqual([7]);
    expect(published).toHaveLength(1); // shown on the board at once
  });

  it("reads the waiting ones a minute apart while a page is shown, three while every page is hidden", async () => {
    let reads = 0;
    const github: GreenMergeGitHub = {
      read: async () => {
        reads++;
        return read({ checks: "PENDING" });
      },
      merge: async () => undefined,
      autoMerge: async () => undefined,
    };
    const merger = new GreenMerger(fakeBoard().board, new Cache(":memory:"), new ActionHistory(":memory:"), github);
    await merger.set("Org/App", 7, HEAD, null);
    await merger.checkSoon();
    const after = reads;
    const start = Date.now();
    merger.tick(true, start + 30_000);
    merger.tick(false, start + 90_000);
    await merger.checkSoon(); // nothing was due; this is the only read
    expect(reads).toBe(after + 1);
    merger.tick(true, Date.now() + 61_000);
    await merger.checkSoon();
    expect(reads).toBe(after + 3); // the tick's read, then the one asked for
  });
});

describe("merge when green routes", () => {
  it("refuses, without recording it, to stop one that is not waiting or set one with a bad head", async () => {
    const { board } = fakeBoard();
    const history = new ActionHistory(":memory:");
    const app = createApp(board, new Cache(":memory:"), {} as CiProvider, new Remote(4318, null), () => null, history);
    const post = (path: string, body: unknown) =>
      app.request(
        path,
        {
          method: "POST",
          headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        { local: true },
      );
    expect((await post("/api/pull/merge-when-green", { slug: "org/app", number: 7, headSha: "nope" })).status).toBe(
      400,
    );
    const stop = await post("/api/pull/stop-merge-when-green", { slug: "org/app", number: 7 });
    expect(stop.status).toBe(400);
    expect(await stop.json()).toEqual({ error: "It was not set to merge when green" });
    expect(history.list({}).entries).toEqual([]);
  });
});

describe("merge when green alerts", () => {
  const merge = (state: GreenMerge["state"], note: string | null = null): GreenMerge => ({
    slug: "Org/App",
    number: 7,
    title: "Add the parser",
    headSha: HEAD,
    method: "squash",
    state,
    note,
    since: "2026-12-10T10:00:00Z",
    endedAt: state === "waiting" ? null : "2026-12-10T11:00:00Z",
  });

  it("tells when one that was waiting merges or stops, and stays quiet on load", () => {
    const quiet = { pins: null, reviews: null };
    expect(diffAlerts({ ...quiet, merges: null }, { ...quiet, merges: [merge("merged")] })).toEqual([]);
    expect(
      diffAlerts({ ...quiet, merges: [merge("waiting")] }, { ...quiet, merges: [merge("merged", "Merged (squash)")] }),
    ).toMatchObject([{ mark: "ok", title: "Merged #7", href: "#/pull/Org/App/7" }]);
    expect(
      diffAlerts({ ...quiet, merges: [merge("waiting")] }, { ...quiet, merges: [merge("stopped", "New commits")] }),
    ).toMatchObject([{ mark: "bad", body: "Org/App: New commits" }]);
    expect(diffAlerts({ ...quiet, merges: [merge("merged")] }, { ...quiet, merges: [merge("merged")] })).toEqual([]);
  });
});
