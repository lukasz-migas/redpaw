import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../src/server/app.ts";
import { normaliseConfig } from "../src/server/config.ts";
import { GitHubError, graphql, restGet, restSend } from "../src/server/github.ts";
import { releaseTrain } from "../src/server/releases.ts";
import { releaseDraftRoutes } from "../src/server/routes/releaseDrafts.ts";
import type { RouteContext } from "../src/server/routes/shared.ts";
import type { ReleaseMode, ReleaseRepo } from "../src/shared/types.ts";

vi.mock(import("../src/server/github.ts"), async (original) => ({
  ...(await original()),
  graphql: vi.fn(),
  restGet: vi.fn(),
  restSend: vi.fn(),
}));
vi.mock(import("../src/server/releases.ts"), async (original) => ({ ...(await original()), releaseTrain: vi.fn() }));

const key = "org/app";
const tag = "v1.0.0";
const sha = "a".repeat(40);
const later = "b".repeat(40);
const url = `https://github.com/${key}/releases/tag/${tag}`;
const api = `/repos/${key}`;
const missing = () => new GitHubError(404, "Not found");

function githubRelease(notes: string, draft = true) {
  return {
    id: 42,
    tag_name: tag,
    html_url: url,
    target_commitish: sha,
    draft,
    body: notes,
    assets: [
      { name: "app.zip", state: "uploaded" },
      { name: "app.dmg", state: "starter" },
    ],
  };
}

describe("release train drafts", () => {
  let app: Hono<AppEnv>;
  let remote: ReturnType<typeof githubRelease> | null;
  let branchSha: string;
  let tagSha: string | null;
  let assessed: ReleaseRepo;

  beforeEach(() => {
    vi.resetAllMocks();
    remote = null;
    branchSha = sha;
    tagSha = null;
    assessed = { key, slug: key, defaultBranch: "main", sha, tag: null, mode: "manual" } as ReleaseRepo;
    vi.mocked(releaseTrain).mockImplementation(async () => [assessed]);
    vi.mocked(graphql).mockImplementation(async (query) => ({
      data: {
        repository: query.includes("ReleaseHead")
          ? { defaultBranchRef: { target: { oid: branchSha } } }
          : { release: remote ? { databaseId: remote.id } : null },
      },
    }));
    vi.mocked(restGet).mockImplementation(async (_cache, pathname) => {
      switch (pathname) {
        case `${api}/releases?per_page=100`:
          return remote ? [remote] : [];
        case `${api}/releases/tags/${tag}`:
          if (remote && !remote.draft) return remote;
          break;
        case `${api}/releases/42`:
          return remote;
        case `${api}/git/ref/tags%2F${tag}`:
          if (tagSha) return { object: { type: "tag", sha: "c".repeat(40) } };
          break;
        case `${api}/git/tags/${"c".repeat(40)}`:
          return { object: { type: "commit", sha: tagSha } };
      }
      throw missing();
    });
    vi.mocked(restSend).mockImplementation(async (method, _pathname, body) => {
      remote = githubRelease((body as { body: string }).body);
      expect(method === "POST" || method === "PATCH").toBe(true);
      return remote;
    });
    app = new Hono<AppEnv>();
    const context = {
      board: {
        config: { hidden: [] },
        snapshot: { local: [{ path: process.cwd(), slug: key, name: "app", worktrees: [] }], remote: {} },
      },
      record: (_c: unknown, _fields: unknown, work: () => Promise<unknown>) => work(),
    };
    releaseDraftRoutes(app, context as unknown as RouteContext);
  });

  function read(tagName?: string) {
    return app.request(`/api/releases/draft?${new URLSearchParams({ key, ...(tagName ? { tag: tagName } : {}) })}`);
  }

  function save(previous: { id: number; notes: string } | null = null, target = sha) {
    return app.request("/api/releases/draft", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, tag, sha: target, notes: "Edited notes", previous }),
    });
  }

  it.each<ReleaseMode>(["manual", "ci-publish"])("creates and resumes an unpublished %s draft", async (mode) => {
    assessed.mode = mode;
    expect(await (await read(tag)).json()).toEqual({ release: null, tagSha: null });
    expect((await save()).status).toBe(200);
    expect(restSend).toHaveBeenCalledWith("POST", `${api}/releases`, {
      tag_name: tag,
      name: tag,
      target_commitish: sha,
      body: "Edited notes",
      draft: true,
    });
    // The card can still find it after the clone fetches the tag and the default branch advances.
    assessed = { ...assessed, sha: later, tag, tagSha: sha, state: "released" };
    branchSha = later;
    tagSha = sha;
    expect(await (await read()).json()).toEqual([{ id: 42, draft: true, tag, url }]);
    expect(await (await read(tag)).json()).toEqual({
      tagSha: sha,
      release: { id: 42, tag, draft: true, url, sha, notes: "Edited notes", assets: ["app.zip"] },
    });
    expect((await save({ id: 42, notes: "Edited notes" })).status).toBe(200);
    expect(restSend).toHaveBeenLastCalledWith("PATCH", `${api}/releases/42`, { body: "Edited notes" });
  });

  it("allows a draft for an assessed tag already pushed by the maintainer", async () => {
    assessed = { ...assessed, sha: later, tag, tagSha: sha };
    branchSha = later;
    tagSha = sha;
    expect((await save()).status).toBe(200);
    expect(restSend).toHaveBeenCalledWith(
      "POST",
      `${api}/releases`,
      expect.objectContaining({ target_commitish: sha }),
    );
  });

  it("shows CI-owned releases and refuses to create or edit them", async () => {
    assessed.mode = "ci-release";
    expect((await save()).status).toBe(409);
    remote = githubRelease("CI notes");
    expect(await (await read(tag)).json()).toMatchObject({ release: { id: 42, notes: "CI notes" } });
    expect((await save({ id: 42, notes: "CI notes" })).status).toBe(409);
    expect(restSend).not.toHaveBeenCalled();
  });

  it("refuses stale targets, new drafts, stale notes and releases that became published", async () => {
    branchSha = later;
    expect((await save()).status).toBe(409);
    tagSha = later;
    expect((await save()).status).toBe(409);
    tagSha = null;
    branchSha = sha;
    remote = githubRelease("Saved elsewhere");
    expect((await save()).status).toBe(409);
    expect((await save({ id: 42, notes: "Old notes" })).status).toBe(409);
    expect((await save({ id: 42, notes: "Saved elsewhere" }, later)).status).toBe(409);
    remote = githubRelease("Saved elsewhere", false);
    expect((await save({ id: 42, notes: "Saved elsewhere" })).status).toBe(409);
    expect(await (await read(tag)).json()).toMatchObject({ release: { draft: false, notes: "Saved elsewhere" } });
    expect(restSend).not.toHaveBeenCalled();
  });

  it("surfaces GitHub failures and rereads on retry before writing again", async () => {
    vi.mocked(restSend).mockRejectedValueOnce(new Error("GitHub is unavailable"));
    const unavailable = await save();
    expect(unavailable.status).toBe(502);
    expect(await unavailable.json()).toEqual({ error: "GitHub is unavailable" });
    vi.mocked(restSend).mockImplementationOnce(async () => {
      remote = githubRelease("Saved despite interruption");
      throw new Error("GitHub request timed out");
    });
    const response = await save();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("GitHub now has a draft") });
    expect((await save()).status).toBe(409);
    expect(restSend).toHaveBeenCalledTimes(2);
  });
});

it("keeps unique expected filenames per repository and preserves their case", () => {
  expect(
    normaliseConfig({ releaseAssets: { "Org/App": [" app.zip ", "app.zip", "App.dmg", "", 15], bad: ["x"] } })
      .releaseAssets,
  ).toEqual({ "org/app": ["app.zip", "App.dmg"] });
});
