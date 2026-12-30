import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, normaliseConfig } from "../src/server/config.ts";
import { ActionHistory } from "../src/server/history.ts";
import { mapStack } from "../src/server/pulls.ts";
import { Remote } from "../src/server/remote.ts";

// the token normally comes from `gh auth token`
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (_file: string, _args: string[], _options: unknown, done: (e: null, out: string, err: string) => void) =>
    done(null, "test-token\n", ""),
}));

interface Pull {
  number: number;
  head: string;
  base: string;
  /** Number of the stack it is in. */
  stack?: number;
  state?: string;
  fork?: boolean;
}

describe("stacking pull requests (ADR 0036)", () => {
  let pulls: Pull[];
  let sent: { path: string; body: unknown; version: string }[];
  let refusal: { status: number; message: string } | null;
  let history: ActionHistory;
  let plan: (number: number) => Promise<Response>;
  let stack: (number: number, under: unknown) => Promise<Response>;
  let unstack: (number: number, leaving: unknown) => Promise<Response>;
  let left: Response;

  const node = (pull: Pull): Record<string, unknown> => {
    const members = pulls.filter((other) => pull.stack && other.stack === pull.stack);
    const entries = members.map((other, index) => ({
      position: index + 1,
      pullRequest: { number: other.number, title: other.head, state: other.state ?? "OPEN", isDraft: false },
    }));
    return {
      number: pull.number,
      title: pull.head,
      state: pull.state ?? "OPEN",
      isDraft: false,
      isCrossRepository: pull.fork === true,
      headRefName: pull.head,
      baseRefName: pull.base,
      stack: pull.stack
        ? // GitHub does not say in which order it lists them
          { number: pull.stack, baseRefName: members[0]?.base, entries: { nodes: entries.toReversed() } }
        : null,
    };
  };

  beforeEach(() => {
    pulls = [
      { number: 1, head: "one", base: "main" },
      { number: 2, head: "two", base: "one" },
      { number: 3, head: "three", base: "two" },
    ];
    sent = [];
    refusal = null;
    left = new Response(null, { status: 204 });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const path = url.replace("https://api.github.com", "");
      const body = JSON.parse(String(init.body ?? "null"));
      if (path !== "/graphql") {
        sent.push({ path, body, version: new Headers(init.headers).get("X-GitHub-Api-Version") ?? "" });
        if (!refusal && path.endsWith("/unstack")) return left;
        return refusal
          ? Response.json({ message: refusal.message }, { status: refusal.status })
          : Response.json({ number: 9 }, { status: 201 });
      }
      const { number, ref } = body.variables as { number?: number; ref?: string };
      const open = pulls.filter(
        (pull) => `refs/heads/${pull.head}` === ref && !pull.fork && (pull.state ?? "OPEN") === "OPEN",
      );
      const one = pulls.find((pull) => pull.number === number);
      return Response.json({
        data: {
          repository: {
            defaultBranchRef: { name: "main" },
            pullRequest: one ? node(one) : null,
            ref: { associatedPullRequests: { nodes: open.map(node) } },
          },
        },
      });
    });
    const board = {
      snapshot: { local: [], remote: { "org/app": { slug: "Org/App" } } },
      config: normaliseConfig({ roots: ["/code"] }),
      setGreenMerges: () => undefined,
      setRetries: () => undefined,
      setRateLimits: () => undefined,
      refreshRemote: async () => undefined,
    } as unknown as Board;
    history = new ActionHistory(":memory:");
    const app = createApp(board, new Cache(":memory:"), {} as CiProvider, new Remote(4318, null), () => null, history);
    const headers = { host: "127.0.0.1:4317", "content-type": "application/json" };
    plan = async (number) =>
      app.request(`/api/pull/stack-plan?slug=org/app&number=${number}`, { headers }, { local: true });
    const send = async (action: string, fields: Record<string, unknown>) => {
      const body = JSON.stringify({ slug: "org/app", ...fields });
      return app.request(`/api/pull/${action}`, { method: "POST", headers, body }, { local: true });
    };
    stack = (number, under) => send("stack", { number, under });
    unstack = (number, leaving) => send("unstack", { number, leaving });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("makes a new stack of every open pull request down to the branch the lowest goes into", async () => {
    expect(await (await plan(3)).json()).toMatchObject({
      under: [{ number: 1 }, { number: 2 }],
      base: "main",
      joins: null,
      added: [1, 2],
      blocked: null,
    });
    expect((await stack(3, [1, 2])).status).toBe(200);
    expect(sent).toEqual([
      { path: "/repos/Org/App/stacks", body: { pull_requests: [1, 2, 3] }, version: "2026-03-10" },
    ]);
    expect(history.list({}).entries[0]).toMatchObject({ type: "pull.stack", summary: "Stacked #3 on #2" });
  });

  it("joins a stack on top, with those in between", async () => {
    pulls = [
      { number: 0, head: "zero", base: "release", stack: 9, state: "MERGED" },
      { number: 1, head: "one", base: "zero", stack: 9 },
      { number: 2, head: "two", base: "one" },
      { number: 3, head: "three", base: "two" },
    ];
    expect(await (await plan(3)).json()).toMatchObject({ base: "release", joins: 9, added: [2], blocked: null });
    expect((await stack(3, [0, 1, 2])).status).toBe(400); // no pull request is number 0
    pulls = pulls.map((pull) => (pull.number === 0 ? { ...pull, number: 8 } : pull));
    expect((await stack(3, [8, 1, 2])).status).toBe(200);
    expect(sent).toMatchObject([{ path: "/repos/Org/App/stacks/9/add", body: { pull_requests: [2, 3] } }]);
  });

  it("sends nothing when the ones below are no longer those the page showed", async () => {
    expect((await stack(3, [2])).status).toBe(409);
    pulls = pulls.map((pull) => (pull.number === 2 ? { ...pull, base: "main" } : pull));
    expect((await stack(3, [1, 2])).status).toBe(409);
    expect((await stack(3, [])).status).toBe(400);
    expect((await stack(3, "2")).status).toBe(400);
    expect(sent).toEqual([]);
  });

  it.each<[string, Partial<Pull>[], string]>([
    ["in the middle of a stack", [{ stack: 9 }, { stack: 9 }, { base: "one" }], "not at the top"],
    ["on a branch of two pull requests", [{}, { head: "one", base: "release" }, { base: "one" }], "#1, #2"],
    ["in a circle", [{ base: "three" }], "circle"],
  ])("says why it cannot be stacked %s, and refuses it", async (_what, changed, why) => {
    pulls = pulls.map((pull, index) => ({ ...pull, ...changed[index] }));
    const answer = (await (await plan(3)).json()) as { under: { number: number }[]; blocked: string };
    expect(answer.blocked).toContain(why);
    const under = answer.under.map((pull) => pull.number);
    const refused = await stack(3, under.length > 0 ? under : [1]);
    expect(refused.status).toBe(400);
    expect(sent).toEqual([]);
  });

  it.each<[string, Partial<Pull>, string]>([
    ["is closed", { state: "CLOSED" }, "open"],
    ["comes from a fork", { fork: true }, "fork"],
    ["is in a stack", { stack: 9 }, "already"],
    ["goes into the default branch", { base: "main" }, "none to stack it on"],
  ])("refuses one that %s", async (_what, change, why) => {
    // also a pull request from the default branch, which is nothing to stack on
    pulls = [...pulls.slice(0, 2), { ...pulls[2]!, ...change }, { number: 4, head: "main", base: "release" }];
    const refused = await plan(3);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: expect.stringContaining(why) });
  });

  it("passes on why GitHub refused it", async () => {
    refusal = { status: 409, message: "Stack is being modified" };
    const refused = await stack(2, [1]);
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ error: "Stack is being modified" });
    expect(history.list({}).entries[0]).toMatchObject({ status: "failed", summary: "Stack #2 on #1" });
  });

  it("takes a stack apart, from any pull request in it", async () => {
    pulls = pulls.map((pull) => ({ ...pull, stack: 9 }));
    const done = await unstack(2, [1, 2, 3]);
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ ok: true });
    expect(sent).toEqual([{ path: "/repos/Org/App/stacks/9/unstack", body: null, version: "2026-03-10" }]);
    expect(history.list({}).entries[0]).toMatchObject({ type: "pull.unstack", summary: "Unstacked #1, #2, #3" });
  });

  it("leaves merged ones in the stack, and names one GitHub kept", async () => {
    pulls = pulls.map((pull) => ({ ...pull, stack: 9, state: pull.number === 1 ? "MERGED" : "OPEN" }));
    left = Response.json({
      pull_requests: [
        { number: 1, merged_at: "2026-12-30T10:00:00Z" },
        { number: 2, merged_at: null },
      ],
    });
    const done = await unstack(3, [2, 3]);
    expect(await done.json()).toEqual({ ok: true, note: expect.stringContaining("kept #2 in the stack") });
  });

  it("takes nothing apart when the stack is no longer the one the page showed", async () => {
    expect((await unstack(2, [1, 2])).status).toBe(409); // in no stack
    pulls = pulls.map((pull) => ({ ...pull, stack: 9 }));
    expect((await unstack(2, [1, 2])).status).toBe(409);
    expect((await unstack(2, [])).status).toBe(400);
    expect(sent).toEqual([]);
  });

  it("lists a stack bottom first, whatever order GitHub answers in", () => {
    pulls = pulls.map((pull) => ({ ...pull, stack: 9 }));
    const stackOf = mapStack(node(pulls[1]!));
    expect(stackOf).toMatchObject({ number: 9, base: "main", pulls: [{ number: 1 }, { number: 2 }, { number: 3 }] });
    expect(mapStack({ stack: null })).toBeNull();
  });
});
