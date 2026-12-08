import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Cache } from "../src/server/config.ts";
import {
  fetchRepos,
  githubUsage,
  graphql,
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
