import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, normaliseConfig } from "../src/server/config.ts";
import { ActionHistory } from "../src/server/history.ts";
import { Remote } from "../src/server/remote.ts";
import { summaryKey } from "../src/server/summaries.ts";
import { pullSubject, type RetryItem } from "../src/shared/types.ts";
import { pullTextUrl } from "../src/web/api.ts";

// the token normally comes from `gh auth token`
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (_file: string, _args: string[], _options: unknown, done: (e: null, out: string, err: string) => void) =>
    done(null, "test-token\n", ""),
}));

const HEAD = "a".repeat(40);
/** A pull request ready to merge, as merge when green and the retry queue read it. */
const green = {
  squashMergeAllowed: true,
  viewerPermission: "ADMIN",
  defaultBranchRef: { target: { statusCheckRollup: { state: "SUCCESS" } } },
  pullRequest: {
    state: "OPEN",
    headRefOid: HEAD,
    baseRefName: "main",
    mergeStateStatus: "CLEAN",
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
  },
};

describe("changing the base branch of a pull request (ADR 0035)", () => {
  let pull: Record<string, unknown>;
  let refusal: unknown;
  let limited: boolean;
  /** Holds back the answer to a GraphQL read, or to a merge. */
  let hold: Promise<unknown> | null;
  let lost: boolean;
  let contents: string[];
  /** Writes sent to GitHub, a GraphQL one by its mutation. */
  let sent: string[];
  let published: RetryItem[][];
  let cache: Cache;
  let history: ActionHistory;
  let post: (path: string, body: unknown) => Promise<Response>;
  let get: (path: string) => Promise<Response>;

  beforeEach(() => {
    pull = {
      state: "open",
      base: { ref: "main" },
      head: { ref: "feature", sha: HEAD, repo: { full_name: "Org/App" } },
      mergeable: true,
    };
    refusal = null;
    limited = false;
    hold = null;
    lost = false;
    contents = [];
    sent = [];
    published = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      const path = url.replace("https://api.github.com", "");
      if (limited) {
        return Response.json({ message: "You have exceeded a secondary rate limit" }, { status: 403 });
      }
      if (path === "/graphql") {
        const { query } = JSON.parse(String(init.body)) as { query: string };
        if (query.includes("GreenMergePull")) {
          await hold;
          return Response.json({ data: { repository: green } });
        }
        if (!query.includes("disablePullRequestAutoMerge")) {
          return Response.json({ data: { repository: { pullRequest: { id: "P1" } } } });
        }
        sent.push("disable auto-merge");
        return Response.json({ data: { disablePullRequestAutoMerge: { pullRequest: { id: "P1" } } } });
      }
      if (path.includes("/compare/")) {
        return Response.json({ merge_base_commit: { sha: /compare\/(.+)\.\.\./.exec(path)?.[1] } });
      }
      if (path.includes("/contents/")) {
        contents.push(path);
        return new Response("text");
      }
      if (method === "GET") {
        return Response.json(path.includes("/branches") ? [{ name: "main" }, { name: "release" }] : pull);
      }
      sent.push(`${method} ${path} ${init.body}`);
      if (lost) throw new Error("socket hang up");
      if (path.endsWith("/merge")) await hold;
      return refusal ? Response.json(refusal, { status: 422 }) : Response.json({});
    });
    const board = {
      snapshot: { local: [], remote: { "org/app": { slug: "Org/App" } } },
      config: normaliseConfig({ roots: ["/code"], mergeWhenGreen: true }),
      setGreenMerges: () => undefined,
      setRetries: (items: RetryItem[]) => published.push(items),
      setRateLimits: () => undefined,
      refreshRemote: async () => undefined,
    } as unknown as Board;
    cache = new Cache(":memory:");
    history = new ActionHistory(":memory:");
    const app = createApp(board, cache, {} as CiProvider, new Remote(4318, null), () => null, history);
    const headers = { host: "127.0.0.1:4317", "content-type": "application/json" };
    post = async (path, body) =>
      app.request(path, { method: "POST", headers, body: JSON.stringify(body) }, { local: true });
    get = async (path) => app.request(path, { headers }, { local: true });
  });

  afterEach(() => vi.unstubAllGlobals());

  const change = (base = "release", was = "main") => post("/api/pull/base", { slug: "org/app", number: 7, base, was });

  it("offers the branches of the repo and sends the chosen one, recorded with both names", async () => {
    expect(await (await get("/api/pull/bases?slug=org/app")).json()).toEqual({ branches: ["main", "release"] });
    expect((await get("/api/pull/bases?slug=other/repo")).status).toBe(400);
    expect(await (await change()).json()).toEqual({ ok: true });
    expect(sent).toEqual(['PATCH /repos/Org/App/pulls/7 {"base":"release"}']);
    expect(history.list({}).entries[0]).toMatchObject({
      type: "pull.base",
      status: "ok",
      summary: "Changed the base branch of #7 from main to release",
    });
  });

  it("sends nothing when it changed meanwhile, is closed, is stacked, or the base makes no sense", async () => {
    expect((await change("release", "develop")).status).toBe(409);
    expect((await change("main")).status).toBe(400);
    expect((await change("feature")).status).toBe(400);
    expect((await change("")).status).toBe(400);
    pull.stack = { number: 3 };
    expect(await (await change()).json()).toEqual({ error: expect.stringContaining("GitHub stack") });
    pull = { ...pull, stack: null, state: "closed" };
    expect((await change()).status).toBe(400);
    expect(sent).toEqual([]);
  });

  it("takes a branch of a fork's own name as the base", async () => {
    pull.head = { ref: "release", repo: { full_name: "ann/app" } };
    expect((await change()).status).toBe(200);
  });

  it("turns GitHub's auto-merge off before the change, and says so also when the change is refused", async () => {
    pull.auto_merge = { merge_method: "squash" };
    expect(await (await change()).json()).toMatchObject({
      note: expect.stringContaining("no longer merges by itself"),
    });
    expect(sent).toEqual(["disable auto-merge", 'PATCH /repos/Org/App/pulls/7 {"base":"release"}']);

    refusal = { message: "Validation Failed", errors: [{ message: "There are no new commits" }] };
    const refused = await change();
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({
      error: expect.stringMatching(/^Validation Failed: There are no new commits\. Also, it no longer merges/),
    });
    // GitHub may have changed it when its answer is lost
    lost = true;
    const { error } = (await (await change()).json()) as { error: string };
    expect(error).toContain("it no longer merges by itself");
    expect(error).not.toContain("as it was");
  });

  it("changes nothing while merge when green merges it", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const set = await post("/api/pull/merge-when-green", { slug: "org/app", number: 7, headSha: HEAD });
    expect(set.status).toBe(200);
    hold = promise;
    await vi.waitFor(() => expect(sent).toMatchObject([expect.stringContaining("PUT")]));
    const refused = change();
    // an unfixed change waits behind the merge, as writes go one at a time
    setTimeout(resolve, 50);
    expect(await (await refused).json()).toEqual({ error: expect.stringContaining("merging it right now") });
    expect(sent).toHaveLength(1);
  });

  it("reads the before side of the diff at the new base", async () => {
    const [one, two] = ["b".repeat(40), "c".repeat(40)];
    const url = (base: string) => pullTextUrl("org/app", 7, HEAD, "a.ts", null, "before", undefined, base);
    pull.base = { ref: "main", sha: one };
    await get(url("main"));
    await change();
    pull.base = { ref: "release", sha: two };
    // the browser keeps what an address gave it for a day
    expect(url("release")).not.toBe(url("main"));
    await get(url("release"));
    expect(contents.map((path) => path.split("ref=")[1])).toEqual([one, two]);
  });

  it("ends a merge waiting in the retry queue", async () => {
    limited = true;
    const merge = { slug: "org/app", number: 7, method: "merge", headSha: HEAD };
    expect((await post("/api/pull/merge", merge)).status).toBe(202);
    expect(published.at(-1)).toMatchObject([{ state: "waiting" }]);
    limited = false;
    // past the hold a rate limit puts on every request
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
    try {
      expect(await (await change()).json()).toMatchObject({ note: expect.any(String) });
    } finally {
      vi.restoreAllMocks();
    }
    expect(published.at(-1)).toMatchObject([{ state: "dropped", note: "Its base branch was changed" }]);
  });

  it("changes nothing while a queued merge is being sent again", async () => {
    limited = true;
    const merge = { slug: "org/app", number: 7, method: "merge", headSha: HEAD };
    expect((await post("/api/pull/merge", merge)).status).toBe(202);
    limited = false;
    const { promise, resolve } = Promise.withResolvers<void>();
    hold = promise;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
    try {
      const id = published.at(-1)?.[0]?.id;
      await post("/api/retries/run", { id });
      await vi.waitFor(() => expect(published.at(-1)).toMatchObject([{ state: "running" }]));
      const refused = await change();
      expect(await refused.json()).toEqual({ error: expect.stringContaining("merging it right now") });
      expect(refused.status).toBe(400);
      expect(sent).toEqual([]);
      resolve();
      await vi.waitFor(() => expect(published.at(-1)).toMatchObject([{ state: "done" }]));
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("keeps the AI summary of each base apart", async () => {
    const [main, release] = ["main", "release/1.x"].map((baseRef) => pullSubject({ headSha: HEAD, baseRef }));
    const summary = { text: "Into main", provider: "Test", createdAt: "2026-12-30T10:00:00Z" };
    cache.set(summaryKey("pull", "Org/App", main ?? ""), summary);
    const read = async (ref = "") =>
      (await get(`/api/summary?kind=pull&slug=org/app&ref=${encodeURIComponent(ref)}`)).json();
    expect(await read(main)).toEqual({ summary });
    expect(await read(release)).toEqual({ summary: null });
  });
});
