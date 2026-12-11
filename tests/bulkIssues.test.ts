import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache } from "../src/server/config.ts";
import { ActionHistory } from "../src/server/history.ts";
import { Remote } from "../src/server/remote.ts";
import { bulkOutcome } from "../src/web/components/IssueBulkBar.tsx";

// the token normally comes from `gh auth token`
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (_file: string, _args: string[], _options: unknown, done: (e: null, out: string, err: string) => void) =>
    done(null, "test-token\n", ""),
}));

describe("bulk issue writes", () => {
  afterEach(() => vi.unstubAllGlobals());

  const setup = () => {
    const refreshed: string[][] = [];
    const board = {
      snapshot: { local: [], remote: { "org/app": { slug: "Org/App" } } },
      config: { hidden: [] },
      refreshRemote: async (slugs: string[]) => void refreshed.push(slugs),
    } as unknown as Board;
    const history = new ActionHistory(":memory:");
    const app = createApp(board, new Cache(":memory:"), {} as CiProvider, new Remote(4318, null), () => null, history);
    const post = (body: unknown, path = "/api/issues/bulk") =>
      app.request(
        path,
        {
          method: "POST",
          headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        { local: true },
      );
    return { history, post, refreshed };
  };

  it("writes each issue once, in turn, past a failure, under one batch, and reads the board once", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      sent.push(`${init.method ?? "GET"} ${new URL(url).pathname} ${init.body ?? ""}`);
      if (url.endsWith("/issues/2")) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      return new Response("{}");
    });
    const { history, post, refreshed } = setup();
    const issues = [1, 2, 3, 1].map((number) => ({ slug: "org/app", number }));

    const answer = await post({ action: "close", reason: "not_planned", issues });

    expect(answer.status).toBe(200);
    const results = await answer.json();
    expect(results).toEqual([
      { slug: "Org/App", number: 1, error: null },
      { slug: "Org/App", number: 2, error: expect.stringContaining("Not Found") },
      { slug: "Org/App", number: 3, error: null },
    ]);
    expect(sent.map((line) => line.split(" ").slice(0, 2).join(" "))).toEqual([
      "PATCH /repos/Org/App/issues/1",
      "PATCH /repos/Org/App/issues/2",
      "PATCH /repos/Org/App/issues/3",
    ]);
    expect(sent[0]).toContain('"state_reason":"not_planned"');
    expect(refreshed).toEqual([["Org/App"]]);
    const entries = history.list({}).entries;
    expect(entries.map((entry) => [entry.summary, entry.status, entry.batchLabel])).toEqual([
      ["Closed #3 as not planned", "ok", "Close issues"],
      ["Closed #2 as not planned", "failed", "Close issues"],
      ["Closed #1 as not planned", "ok", "Close issues"],
    ]);
    expect(new Set(entries.map((entry) => entry.batchId)).size).toBe(1);
    expect(bulkOutcome("close", results)).toMatch(/^Closed 2 of 3 issues\. Not changed: Org\/App#2: .*Not Found/);
  });

  it("comments on each issue, and closes before posting the comment", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      sent.push(`${init.method ?? "GET"} ${new URL(url).pathname} ${init.body ?? ""}`);
      return new Response("{}");
    });
    const { history, post } = setup();
    const issues = [5, 6].map((number) => ({ slug: "org/app", number }));

    await post({ action: "comment", body: "Fixed in #9", issues });
    await post({ action: "close", reason: "completed", body: "Fixed in #9", issues: issues.slice(0, 1) });

    expect(sent).toEqual([
      'POST /repos/Org/App/issues/5/comments {"body":"Fixed in #9"}',
      'POST /repos/Org/App/issues/6/comments {"body":"Fixed in #9"}',
      expect.stringMatching(/^PATCH \/repos\/Org\/App\/issues\/5 .*"state":"closed"/),
      'POST /repos/Org/App/issues/5/comments {"body":"Fixed in #9"}',
    ]);
    expect(history.list({}).entries.map((entry) => entry.batchLabel)).toEqual([
      "Close issues",
      "Comment on issues",
      "Comment on issues",
    ]);
  });

  it("closes a pull request with the comment from its page, the comment after the state", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      sent.push(`${init.method ?? "GET"} ${new URL(url).pathname} ${init.body ?? ""}`);
      return new Response("{}");
    });
    const { post } = setup();

    const answer = await post({ slug: "org/app", number: 8, body: "Superseded by #9" }, "/api/pull/close");

    expect(answer.status).toBe(200);
    expect(sent).toEqual([
      'PATCH /repos/Org/App/pulls/8 {"state":"closed"}',
      'POST /repos/Org/App/issues/8/comments {"body":"Superseded by #9"}',
    ]);
  });

  it("says an issue was closed when only its comment failed, and reads the board", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/comments")
        ? new Response(JSON.stringify({ message: "Validation Failed" }), { status: 422 })
        : new Response("{}"),
    );
    const { post, refreshed } = setup();

    const answer = await post({ slug: "org/app", number: 3, reason: "completed", body: "Done" }, "/api/issue/close");

    expect(answer.status).toBe(502);
    expect((await answer.json()).error).toBe(
      "Closed #3, but the comment was not posted: Validation Failed. Post it again as a comment.",
    );
    expect(refreshed).toEqual([["Org/App"]]);
  });

  it("sends only the label changes asked for", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      sent.push(`${init.method ?? "GET"} ${decodeURIComponent(new URL(url).pathname)} ${init.body ?? ""}`);
      return new Response("[]");
    });
    const { post } = setup();
    const issues = [{ slug: "org/app", number: 4 }];

    const answer = await post({ action: "labels", add: ["bug"], remove: ["needs triage"], issues });

    expect(await answer.json()).toEqual([{ slug: "Org/App", number: 4, error: null }]);
    expect(sent).toEqual([
      'POST /repos/Org/App/issues/4/labels {"labels":["bug"]}',
      "DELETE /repos/Org/App/issues/4/labels/needs triage ",
    ]);
  });
});
