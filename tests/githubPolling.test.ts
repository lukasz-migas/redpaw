import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Cache } from "../src/server/config.ts";
import {
  fetchRepos,
  githubUsage,
  graphql,
  onRateLimitPause,
  RateLimitError,
  requestKind,
  restGet,
  restSend,
} from "../src/server/github.ts";
import type { RemoteRepo } from "../src/shared/types.ts";

// the token normally comes from `gh auth token`
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (_file: string, _args: string[], _options: unknown, done: (e: null, out: string, err: string) => void) =>
    done(null, "test-token\n", ""),
}));

type Answer = { status?: number; body?: unknown; headers?: Record<string, string> };

/** A secondary limit refusal that names no time to wait. */
const SECONDARY: Answer = { status: 403, body: { message: "You have exceeded a secondary rate limit." } };
type Handler = (url: string, init: RequestInit) => Answer | Promise<Answer>;

let calls: { method: string; url: string; body: string }[];
let handler: Handler;

/** Let pending promises and queued requests move on. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// rate limit pauses live in the module and last an hour at most, and the backoff of secondary limits
// is forgotten an hour after a pause, so every test starts three hours later
let clock = Date.UTC(2026, 0, 1);

beforeEach(() => {
  clock += 3 * 3_600_000;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
  calls = [];
  handler = () => ({ body: {} });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ method: init.method ?? "GET", url, body: String(init.body ?? "") });
    const answer = await handler(url, init);
    // a 304 has no body
    const body = answer.status === 304 ? null : JSON.stringify(answer.body ?? {});
    return new Response(body, { status: answer.status ?? 200, headers: answer.headers });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("GitHub request limits", () => {
  it("sends at most six requests at once and starts the next as one finishes", async () => {
    const waiting: (() => void)[] = [];
    handler = () => new Promise((resolve) => waiting.push(() => resolve({ body: [] })));
    const all = Promise.all(Array.from({ length: 10 }, (_, i) => restGet(null, `/repos/o/r${i}`)));
    await settle();
    expect(calls).toHaveLength(6);
    waiting.shift()?.();
    await settle();
    expect(calls).toHaveLength(7);
    while (waiting.length) {
      waiting.shift()?.();
      await settle();
    }
    expect(await all).toHaveLength(10);
    expect(calls).toHaveLength(10);
  });

  it("never runs more than six at once when new requests arrive while a waiting one is woken", async () => {
    let active = 0;
    let most = 0;
    const waiting: (() => void)[] = [];
    handler = async () => {
      active += 1;
      most = Math.max(most, active);
      await new Promise<void>((resolve) => waiting.push(resolve));
      active -= 1;
      return { body: [] };
    };
    const all: Promise<unknown>[] = Array.from({ length: 7 }, (_, i) => restGet(null, `/repos/o/a${i}`));
    await settle();
    // one finishes; a new request starts at each step of the microtask queue meanwhile
    waiting.shift()?.();
    for (let step = 0; step < 40; step += 1) {
      all.push(restGet(null, `/repos/o/b${step}`));
      await Promise.resolve();
    }
    while (waiting.length > 0 || active > 0) {
      waiting.shift()?.();
      await settle();
    }
    await Promise.all(all);
    expect(most).toBe(6);
  });

  it("sends one search at a time, without holding a request slot while one waits", async () => {
    const waiting = new Map<string, () => void>();
    handler = (url) => new Promise((resolve) => waiting.set(url, () => resolve({ body: { items: [] } })));
    const answer = async (url: string) => {
      waiting.get(`https://api.github.com${url}`)?.();
      await settle();
    };
    const searches = Promise.all([1, 2, 3].map((n) => restGet(null, `/search/issues?q=${n}`)));
    const other = restGet(null, "/repos/o/r");
    await settle();
    expect(calls.map((call) => call.url).sort()).toEqual([
      "https://api.github.com/repos/o/r",
      "https://api.github.com/search/issues?q=1",
    ]);
    await answer("/search/issues?q=1");
    expect(calls.at(-1)?.url).toBe("https://api.github.com/search/issues?q=2");
    await answer("/search/issues?q=2");
    expect(calls.at(-1)?.url).toBe("https://api.github.com/search/issues?q=3");
    await answer("/search/issues?q=3");
    await answer("/repos/o/r");
    await Promise.all([searches, other]);
    expect(calls).toHaveLength(4);
  });

  it("shares an identical read in flight and asks again once it has finished", async () => {
    handler = () => ({ body: { n: calls.length } });
    const [a, b] = await Promise.all([restGet(null, "/repos/o/r/runs"), restGet(null, "/repos/o/r/runs")]);
    expect(calls).toHaveLength(1);
    expect(a).toBe(b);
    await restGet(null, "/repos/o/r/runs");
    expect(calls).toHaveLength(2);
  });

  it("marks a cached response as still in use when GitHub answers that it has not changed", async () => {
    const cache = new Cache(":memory:");
    const touch = vi.spyOn(cache, "touch");
    handler = () => ({ body: { n: 1 }, headers: { etag: '"v1"' } });
    expect(await restGet(cache, "/repos/o/r/labels")).toEqual({ n: 1 });
    expect(touch).not.toHaveBeenCalled();
    handler = () => ({ status: 304 });
    expect(await restGet(cache, "/repos/o/r/labels")).toEqual({ n: 1 });
    expect(touch).toHaveBeenCalledWith("etag:/repos/o/r/labels");
  });

  it("revalidates reads not kept on disk by ETag from memory", async () => {
    const sent: (string | undefined)[] = [];
    handler = (_url, init) => {
      sent.push((init.headers as Record<string, string>)["If-None-Match"]);
      return sent.length === 1 ? { body: { n: 1 }, headers: { etag: '"v1"' } } : { status: 304 };
    };
    expect(await restGet(null, "/repos/o/r/actions/runs/1/jobs")).toEqual({ n: 1 });
    expect(await restGet(null, "/repos/o/r/actions/runs/1/jobs")).toEqual({ n: 1 });
    expect(sent).toEqual([undefined, '"v1"']);
  });

  it("shares identical GraphQL queries but never mutations or REST writes", async () => {
    handler = () => ({ body: { data: { ok: true } } });
    await Promise.all([graphql("query { a }", { x: 1 }), graphql("query { a }", { x: 1 })]);
    expect(calls).toHaveLength(1);
    await Promise.all([graphql("query { a }", { x: 1 }), graphql("query { a }", { x: 2 })]);
    expect(calls).toHaveLength(3);
    await Promise.all([graphql("mutation { b }"), graphql("mutation { b }")]);
    expect(calls).toHaveLength(5);
    await Promise.all([
      restSend("POST", "/repos/o/r/issues", { t: 1 }),
      restSend("POST", "/repos/o/r/issues", { t: 1 }),
    ]);
    expect(calls).toHaveLength(7);
  });
});

describe("GitHub rate limits", () => {
  const inSeconds = (seconds: number) => String(Math.floor(clock / 1000) + seconds);

  it("stops sending requests of a used-up limit until it resets, and says why", async () => {
    handler = () => ({
      status: 403,
      body: { message: "API rate limit exceeded" },
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": inSeconds(600), "x-ratelimit-resource": "core" },
    });
    await expect(restGet(null, "/repos/o/r")).rejects.toThrow(/rate limit reached/);
    handler = () => ({ body: { data: { ok: true } } });
    const refused = await restGet(null, "/repos/o/r").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RateLimitError);
    expect((refused as RateLimitError).until).toBe(clock + 600_000);
    await expect(restSend("POST", "/repos/o/r/issues", {})).rejects.toThrow(RateLimitError);
    expect(calls).toHaveLength(1); // neither reached GitHub
    await graphql("query { a }"); // GraphQL has its own limit
    expect(calls).toHaveLength(2);

    vi.setSystemTime(clock + 600_000);
    await restGet(null, "/repos/o/r");
    expect(calls).toHaveLength(3);
  });

  it("holds every request back for the retry-after of a secondary limit", async () => {
    handler = () => ({ status: 429, headers: { "retry-after": "30" } });
    await expect(graphql("query { a }")).rejects.toThrow(RateLimitError);
    handler = () => ({ body: [] });
    await expect(restGet(null, "/repos/o/r")).rejects.toThrow(RateLimitError);
    expect(calls).toHaveLength(1);
    vi.setSystemTime(clock + 30_000);
    await restGet(null, "/repos/o/r");
    expect(calls).toHaveLength(2);
  });

  it("still refuses for the rate limit when a listener of it fails, and tells the others (ADR 0028)", async () => {
    const told: unknown[] = [];
    const stops = [
      onRateLimitPause(() => {
        throw new Error("page gone");
      }),
      onRateLimitPause((pauses) => told.push(pauses)),
    ];
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      handler = () => ({ status: 429, headers: { "retry-after": "30" } });
      await expect(restSend("PUT", "/repos/o/r/pulls/1/merge", {})).rejects.toThrow(RateLimitError);
      expect(told).toEqual([
        [expect.objectContaining({ resource: "all", until: new Date(clock + 30_000).toISOString() })],
      ]);
      expect(logged).toHaveBeenCalledWith("Could not report a GitHub rate limit:", expect.any(Error));
    } finally {
      for (const stop of stops) stop();
      logged.mockRestore();
    }
  });

  it("waits a minute after a secondary limit that names no time", async () => {
    handler = () => ({ status: 403, body: { message: "You have exceeded a secondary rate limit." } });
    await expect(restGet(null, "/repos/o/r")).rejects.toThrow(RateLimitError);
    vi.setSystemTime(clock + 59_000);
    await expect(restGet(null, "/repos/o/r")).rejects.toThrow(RateLimitError);
    vi.setSystemTime(clock + 60_000);
    handler = () => ({ body: [] });
    await restGet(null, "/repos/o/r");
    expect(calls).toHaveLength(2);
  });

  it("waits twice as long each time a secondary limit that names no time comes back", async () => {
    handler = () => SECONDARY;
    const pausedFor = async () => {
      const error = (await restGet(null, `/repos/o/r?${calls.length}`).catch((e: unknown) => e)) as RateLimitError;
      return (error.until - Date.now()) / 60_000;
    };
    expect(await pausedFor()).toBe(1);
    vi.setSystemTime(clock + 60_000);
    expect(await pausedFor()).toBe(2);
    vi.setSystemTime(clock + 3 * 60_000);
    expect(await pausedFor()).toBe(4);
    // an hour after the last pause ended, a minute again
    vi.setSystemTime(clock + 7 * 60_000 + 3_600_000);
    expect(await pausedFor()).toBe(1);
  });

  it("does not wait longer for refusals of requests sent before the pause began", async () => {
    const waiting: (() => void)[] = [];
    handler = () => new Promise((resolve) => waiting.push(() => resolve(SECONDARY)));
    const refused = Promise.all(
      [1, 2].map((n) => restGet(null, `/repos/o/r${n}`).catch((error: unknown) => error as RateLimitError)),
    );
    await settle();
    while (waiting.length) {
      waiting.shift()?.();
      await settle();
    }
    expect((await refused).map((error) => error.until)).toEqual([clock + 60_000, clock + 60_000]);
  });

  it("uses the last answer a limit allows, then pauses", async () => {
    handler = () => ({
      body: { id: 1 },
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": inSeconds(60) },
    });
    expect(await restGet(null, "/repos/o/r")).toEqual({ id: 1 });
    await expect(restGet(null, "/repos/o/r")).rejects.toThrow(RateLimitError);
    expect(calls).toHaveLength(1);
  });

  it("does not take a refusal for lack of access as a rate limit", async () => {
    handler = () => ({ status: 403, body: { message: "Resource not accessible by integration" } });
    await expect(restGet(null, "/repos/o/r")).rejects.toThrow("GitHub responded 403");
    await expect(restGet(null, "/repos/o/r")).rejects.toThrow("GitHub responded 403");
    expect(calls).toHaveLength(2);
  });
});

describe("GitHub usage", () => {
  it("names a request by what asks, without the parts that vary", () => {
    const sha = "a".repeat(40);
    expect(requestKind("GET", "https://api.github.com/repos/o/r/actions/runs/12/jobs?per_page=100")).toBe(
      "GET /repos/:repo/actions/runs/:n/jobs",
    );
    expect(requestKind("GET", `https://api.github.com/repos/o/r/compare/${sha}...${sha}?per_page=1`)).toBe(
      "GET /repos/:repo/compare/:range",
    );
    expect(requestKind("GET", "https://api.github.com/search/issues?q=x")).toBe("GET /search/issues");
  });

  it("counts the last hour by kind: not-modified answers free, GraphQL by what the query cost", async () => {
    const limits = { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4000", "x-ratelimit-used": "1000" };
    handler = (url, init): Answer => {
      if (url.endsWith("/graphql")) {
        const { query } = JSON.parse(String(init.body)) as { query: string };
        expect(query).toBe("query Overview { a  rateLimit { cost } }"); // asks what it cost
        return {
          body: { data: { a: 1, rateLimit: { cost: 7 } } },
          headers: { ...limits, "x-ratelimit-resource": "graphql", "x-ratelimit-reset": "2000000000" },
        };
      }
      return calls.length === 2 ? { body: [], headers: { etag: '"v1"' } } : { status: 304 }; // after the query
    };
    expect((await graphql("query Overview { a }")).data).toEqual({ a: 1 }); // the cost is not handed out
    await restGet(null, "/repos/o/r/actions/runs/5/jobs");
    await restGet(null, "/repos/o/r/actions/runs/5/jobs");
    const usage = githubUsage();
    expect(usage.requests).toEqual([
      { resource: "graphql", kind: "graphql Overview", sent: 1, free: 0, points: 7 },
      { resource: "core", kind: "GET /repos/:repo/actions/runs/:n/jobs", sent: 2, free: 1, points: 1 },
    ]);
    expect(usage.limits.find((limit) => limit.resource === "graphql")).toEqual({
      resource: "graphql",
      limit: 5000,
      remaining: 4000,
      used: 1000,
      resetAt: new Date(2_000_000_000_000).toISOString(),
    });

    vi.setSystemTime(clock + 3_600_001); // an hour later
    expect(githubUsage().requests).toEqual([]);
  });

  it("names the limit that refused a request and keeps what GitHub said", async () => {
    handler = () => ({
      status: 403,
      body: { message: "API rate limit exceeded for user." },
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.floor(clock / 1000) + 60),
        "x-ratelimit-resource": "search",
      },
    });
    await expect(restGet(null, "/search/issues?q=x")).rejects.toThrow(/GitHub search rate limit reached/);
    await expect(restGet(null, "/search/issues?q=y")).rejects.toThrow(/GitHub search rate limit reached/);
    handler = () => ({ status: 403, body: { message: "You have exceeded a secondary rate limit." } });
    await expect(restGet(null, "/repos/o/r")).rejects.toThrow(/GitHub secondary rate limit reached/);
    expect(githubUsage().refusals.slice(0, 2)).toEqual([
      {
        at: new Date(clock).toISOString(),
        until: new Date(clock + 60_000).toISOString(),
        resource: "core",
        secondary: true,
        kind: "GET /repos/:repo",
        status: 403,
        message: "You have exceeded a secondary rate limit.",
      },
      {
        at: new Date(clock).toISOString(),
        until: new Date(clock + 60_000).toISOString(),
        resource: "search",
        secondary: false,
        kind: "GET /search/issues",
        status: 403,
        message: "API rate limit exceeded for user.",
      },
    ]);
  });
});

describe("fetchRepos", () => {
  const slugs = Array.from({ length: 9 }, (_, i) => `o/r${i}`); // two queries: eight repos and one
  const node = (slug: string) => ({ nameWithOwner: slug, url: `https://github.com/${slug}`, isPrivate: false });
  /** Answers the query of the first eight repos and fails the other. */
  const firstQueryOnly: Handler = (_url, init) => {
    const { query } = JSON.parse(String(init.body)) as { query: string };
    if (query.includes('"r8"')) return { status: 502 };
    const data: Record<string, unknown> = { viewer: { login: "me" } };
    slugs.slice(0, 8).forEach((slug, i) => {
      data[`r${i}`] = node(slug);
    });
    return { body: { data } };
  };

  it("keeps the last good data of the repos of a failed query, marked stale", async () => {
    handler = firstQueryOnly;
    const previous = {
      "o/r8": { slug: "o/r8", url: "u", pullCount: 3, issueCount: 1, pulls: [], issues: [] } as unknown as RemoteRepo,
    };
    const { viewer, repos } = await fetchRepos(slugs, previous);
    expect(viewer).toBe("me");
    expect(repos["o/r0"]?.slug).toBe("o/r0");
    expect(repos["o/r0"]?.stale).toBeUndefined();
    expect(repos["o/r8"]).toMatchObject({ pullCount: 3, stale: "GitHub responded 502 " });
    expect(repos["o/r8"]?.error).toBeUndefined();
  });

  it("reports a repo of a failed query with no earlier data as failed", async () => {
    handler = firstQueryOnly;
    const { repos } = await fetchRepos(slugs);
    expect(repos["o/r8"]).toMatchObject({ slug: "o/r8", error: "GitHub responded 502 ", pulls: [] });
  });

  it("fails as a whole only when no query got through", async () => {
    handler = () => ({ status: 502 });
    await expect(fetchRepos(slugs)).rejects.toThrow("GitHub responded 502");
  });
});

describe("fetchRepos fingerprints", () => {
  /** When the open issue of each repo was last updated; changing it changes the repo's fingerprint. */
  let updated: Record<string, string>;
  /** Repos GitHub does not know. */
  let missing: Set<string>;
  /** Repos with an open pull request whose head branch cannot be read. */
  let headless: Set<string>;

  /** The query name and the repo names (without owner) of each GraphQL request sent. */
  const sent = () =>
    calls.map((call) => {
      const { query } = JSON.parse(call.body) as { query: string };
      return [/^query (\w+)/.exec(query)?.[1], [...query.matchAll(/name: "([^"]+)"/g)].map((m) => m[1])];
    });

  beforeEach(() => {
    updated = { a: "2026-01-01T00:00:00Z", b: "2026-01-01T00:00:00Z" };
    missing = new Set();
    headless = new Set();
    handler = (_url, init) => {
      const { query } = JSON.parse(String(init.body)) as { query: string };
      const data: Record<string, unknown> = { viewer: { login: "me" } };
      const errors: unknown[] = [];
      for (const [, index, name] of query.matchAll(/r(\d+): repository\(owner: "o", name: "([^"]+)"\)/g)) {
        if (missing.has(name as string)) {
          data[`r${index}`] = null;
          errors.push({ path: [`r${index}`], message: "Could not resolve to a Repository" });
          continue;
        }
        const issue = { number: 1, title: "t", url: "u", updatedAt: updated[name as string] };
        const pulls = headless.has(name as string)
          ? [{ number: 2, updatedAt: "2026-01-01T00:00:00Z", headRef: null }]
          : [];
        data[`r${index}`] = {
          nameWithOwner: `o/${name}`,
          url: `https://github.com/o/${name}`,
          isPrivate: false,
          isArchived: false,
          defaultBranchRef: null,
          pullRequests: { totalCount: pulls.length, nodes: pulls },
          issues: { totalCount: 1, nodes: [issue] },
        };
      }
      return { body: { data, errors } };
    };
  });

  it("reads in full only the repos whose fingerprint changed", async () => {
    const first = await fetchRepos(["o/a", "o/b"]);
    expect(sent()).toEqual([
      ["RepoFingerprint", ["a", "b"]],
      ["RepoOverview", ["a", "b"]],
    ]);

    calls = [];
    const second = await fetchRepos(["o/a", "o/b"], first.repos);
    expect(sent()).toEqual([["RepoFingerprint", ["a", "b"]]]);
    expect(second.viewer).toBe("me");
    expect(second.repos).toEqual(first.repos);

    calls = [];
    updated.a = "2026-01-02T00:00:00Z";
    const third = await fetchRepos(["o/a", "o/b"], second.repos);
    expect(sent()).toEqual([
      ["RepoFingerprint", ["a", "b"]],
      ["RepoOverview", ["a"]],
    ]);
    expect(third.repos["o/a"]?.issues[0]?.updatedAt).toBe("2026-01-02T00:00:00Z");
    expect(Object.keys(third.repos)).toEqual(["o/a", "o/b"]);
  });

  it("reads every repo in full again after half an hour, whatever the system clock does", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.setSystemTime(clock);
    const first = await fetchRepos(["o/a"]);
    vi.setSystemTime(clock - 3_600_000); // the clock is set back an hour
    vi.advanceTimersByTime(30 * 60_000 - 1);
    calls = [];
    await fetchRepos(["o/a"], first.repos);
    expect(sent()).toEqual([["RepoFingerprint", ["a"]]]);
    vi.advanceTimersByTime(1);
    calls = [];
    await fetchRepos(["o/a"], first.repos);
    expect(sent()).toEqual([
      ["RepoFingerprint", ["a"]],
      ["RepoOverview", ["a"]],
    ]);
  });

  it("reads a repo in full again when its last data is stale", async () => {
    const first = await fetchRepos(["o/a"]);
    calls = [];
    await fetchRepos(["o/a"], { "o/a": { ...(first.repos["o/a"] as RemoteRepo), stale: "GitHub responded 502" } });
    expect(sent()).toEqual([
      ["RepoFingerprint", ["a"]],
      ["RepoOverview", ["a"]],
    ]);
  });

  it("reports a repo missing from the fingerprint query without reading it in full", async () => {
    missing.add("b");
    const { repos } = await fetchRepos(["o/a", "o/b"]);
    expect(sent()).toEqual([
      ["RepoFingerprint", ["a", "b"]],
      ["RepoOverview", ["a"]],
    ]);
    expect(repos["o/b"]).toMatchObject({ slug: "o/b", error: "Could not resolve to a Repository" });
  });

  it("reads a repo in full each time while a pull request's head branch cannot be read", async () => {
    headless.add("a");
    const first = await fetchRepos(["o/a", "o/b"]);
    calls = [];
    await fetchRepos(["o/a", "o/b"], first.repos);
    expect(sent()).toEqual([
      ["RepoFingerprint", ["a", "b"]],
      ["RepoOverview", ["a"]],
    ]);
  });

  it("skips the fingerprint query when asked to", async () => {
    const first = await fetchRepos(["o/a"]);
    calls = [];
    const { viewer } = await fetchRepos(["o/a"], first.repos, false);
    expect(viewer).toBe("me");
    expect(sent()).toEqual([["RepoOverview", ["a"]]]);
  });

  it("keeps a repo read without the fingerprint query from being read in full again unchanged", async () => {
    const first = await fetchRepos(["o/a"], {}, false);
    calls = [];
    await fetchRepos(["o/a"], first.repos);
    expect(sent()).toEqual([["RepoFingerprint", ["a"]]]);
  });

  it("fails as a whole when the full reads fail and no repo is known to be current", async () => {
    const answer = handler;
    handler = (url, init) => (String(init.body).includes("RepoOverview") ? { status: 502 } : answer(url, init));
    await expect(fetchRepos(["o/a", "o/b"])).rejects.toThrow("GitHub responded 502");
  });

  it("marks only the changed repos stale when their full read fails", async () => {
    const first = await fetchRepos(["o/a", "o/b"]);
    const answer = handler;
    handler = (url, init) => (String(init.body).includes("RepoOverview") ? { status: 502 } : answer(url, init));
    updated.a = "2026-01-02T00:00:00Z";
    const { repos } = await fetchRepos(["o/a", "o/b"], first.repos);
    expect(repos["o/a"]?.stale).toBe("GitHub responded 502 ");
    expect(repos["o/b"]).toEqual(first.repos["o/b"]);
  });

  it("reads the repos in full when the fingerprint query fails", async () => {
    const answer = handler;
    handler = (url, init) => (String(init.body).includes("RepoFingerprint") ? { status: 502 } : answer(url, init));
    const { viewer, repos } = await fetchRepos(["o/a"]);
    expect(viewer).toBe("me");
    expect(repos["o/a"]?.stale).toBeUndefined();
    expect(sent()).toEqual([
      ["RepoFingerprint", ["a"]],
      ["RepoOverview", ["a"]],
    ]);
  });
});
