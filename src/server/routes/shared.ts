/**
 * What the route modules share: the services the app was built with, the lookups that keep every
 * request to worktrees and repos on the board, and the helpers that read requests and answer them.
 * The security checks are not here; they run once for every route, in app.ts.
 */

import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { remoteKey } from "../../shared/board.ts";
import { blobType } from "../../shared/files.ts";
import type { AiChoice, LocalRepo, NewPull, SearchFilters, WorktreeState } from "../../shared/types.ts";
import { LOGIN_FILTER, SCOPE_QUALIFIER, SEARCH_SORTS } from "../../shared/types.ts";
import type { AiProvider } from "../ai.ts";
import type { AppEnv } from "../app.ts";
import type { Board } from "../board.ts";
import type { CiProvider } from "../ci.ts";
import { MissingFile } from "../commits.ts";
import type { Cache } from "../config.ts";
import { isSlug } from "../config.ts";
import { onRateLimitPause } from "../github.ts";
import { GreenMerger } from "../greenMerge.ts";
import { type ActionFields, type ActionHistory, Refusal } from "../history.ts";
import type { ReleaseRunner } from "../releaseRun.ts";
import type { Remote } from "../remote.ts";
import { Queued, RetryQueue, retryGitHub } from "../retryQueue.ts";
import { claimWorktree, withWorktree } from "../worktreeWrites.ts";

/** The services and board lookups every route module receives. */
export interface RouteContext {
  board: Board;
  cache: Cache;
  ci: CiProvider;
  remote: Remote;
  ai: (choice: AiChoice) => AiProvider | null;
  /** Find a worktree, refusing unreadable targets unless the caller handles the error per item. */
  findWorktree: (
    dir: unknown,
    refuseUnreadable?: boolean,
  ) => { repo: LocalRepo; worktree: WorktreeState; error: string | undefined } | null;
  /** Reserve a worktree for a batch, returning its release function or null if already claimed. */
  claimWorktree: typeof claimWorktree;
  /** Run one write under the worktree claim, refusing overlaps. */
  withWorktree: typeof withWorktree;
  /** A repo's slug as GitHub spells it, if the repo is on the board. Requests never reach any other repo. */
  trackedSlug: (slug: unknown) => string | null;
  /** A repo on the board and a positive number, the shape of every run and job request. */
  numbered: (slug: unknown, id: unknown) => { slug: string; id: number } | null;
  /** A repo on the board and a positive number, the shape of every pull request and issue request. */
  pullTarget: (slug: unknown, number: unknown) => { slug: string; number: number } | null;
  history: ActionHistory;
  /** The release run (ADR 0021). */
  runner: ReleaseRunner;
  /** Pull requests set to merge when their checks pass (ADR 0025). */
  greenMerger: GreenMerger;
  /** Rate-limited GitHub writes waiting to be sent again (ADR 0028). */
  retries: RetryQueue;
  /** Run the work of one action and keep it in the action history, with the paired device that asked. */
  record: <T>(c: Context<AppEnv>, fields: ActionFields, work: (fields: ActionFields) => Promise<T>) => Promise<T>;
}

/** The context for the route modules of one app. */
export function routeContext(
  board: Board,
  cache: Cache,
  ci: CiProvider,
  remote: Remote,
  ai: (choice: AiChoice) => AiProvider | null,
  history: ActionHistory,
  runner: ReleaseRunner,
): RouteContext {
  const findWorktree: RouteContext["findWorktree"] = (dir, refuseUnreadable = true) => {
    for (const repo of board.snapshot.local) {
      const worktree = repo.worktrees.find((candidate) => candidate.path === dir);
      if (!worktree && repo.path !== dir) continue;
      const error = repo.error ?? worktree?.error;
      if (error && refuseUnreadable) throw unreadableWorktree(error);
      if (worktree) return { repo, worktree, error };
    }
    return null;
  };

  const trackedSlug = (slug: unknown): string | null => {
    const { remote } = board.snapshot;
    return isSlug(slug) ? (remote[remoteKey(remote, slug)]?.slug ?? null) : null;
  };

  const numbered = (slug: unknown, id: unknown): { slug: string; id: number } | null => {
    const tracked = trackedSlug(slug);
    const parsed = typeof id === "string" ? Number(id) : id;
    if (!tracked || typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed <= 0) return null;
    return { slug: tracked, id: parsed };
  };

  const pullTarget = (slug: unknown, number: unknown): { slug: string; number: number } | null => {
    const tracked = trackedSlug(slug);
    const parsed = typeof number === "string" ? Number(number) : number;
    if (!tracked || typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed <= 0) return null;
    return { slug: tracked, number: parsed };
  };

  const record: RouteContext["record"] = (c, fields, work) =>
    history.record({ ...fields, device: c.get("device")?.name ?? null }, work);

  const greenMerger = new GreenMerger(board, cache, history);
  const retries = new RetryQueue(history, board, retryGitHub(board, history, greenMerger));
  // pages say while a limit holds GitHub requests back, before a write is refused for it
  onRateLimitPause((pauses) => board.setRateLimits(pauses));

  return {
    board,
    cache,
    ci,
    remote,
    ai,
    findWorktree,
    claimWorktree,
    withWorktree,
    trackedSlug,
    numbered,
    pullTarget,
    history,
    runner,
    greenMerger,
    retries,
    record,
  };
}

/** How the action history names a clone's repo: its slug, or its folder name when it is not on GitHub. */
export function repoName(repo: LocalRepo): string {
  return repo.slug ?? repo.name;
}

/** The action history fields of a worktree: its repo, branch and path. */
export function worktreeFields(repo: LocalRepo, worktree: WorktreeState | null): Partial<ActionFields> {
  return { repo: repoName(repo), branch: worktree?.branch ?? null, path: worktree?.path ?? repo.path };
}

/** The text of an error, whatever was thrown. */
export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The strings of a value that should be an array of strings; anything else is dropped. */
export function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

/**
 * The pull request a request asks to open from the worktree at `path` of the repo `slug`, or null
 * without a base branch and a title. The target is the repo itself unless the request names one.
 */
export function newPullOf(body: Record<string, unknown>, path: string, slug: string): NewPull | null {
  const base = typeof body.base === "string" && body.base ? body.base : null;
  if (!base || typeof body.title !== "string" || !body.title.trim()) return null;
  const { expectedBranch } = body;
  if (expectedBranch !== undefined && (typeof expectedBranch !== "string" || !expectedBranch)) return null;
  return {
    path,
    expectedBranch,
    target: typeof body.target === "string" && body.target ? body.target : slug,
    base,
    title: body.title,
    body: typeof body.body === "string" ? body.body : "",
    draft: body.draft === true,
    reviewers: strings(body.reviewers),
    labels: strings(body.labels),
    assignees: strings(body.assignees),
    ...(body.stackOn === undefined ? {} : { stackOn: pullNumbers(body.stackOn) ?? [] }),
  };
}

/** The pull request numbers of a request, or null when it is not a list of them. */
export function pullNumbers(value: unknown): number[] | null {
  return Array.isArray(value) && value.every((item) => Number.isSafeInteger(item) && item > 0) ? value : null;
}

/** The JSON object of a request body, or an empty object when the body is not one. */
export async function readBody(c: Context): Promise<Record<string, unknown>> {
  const value: unknown = await c.req.json().catch(() => null);
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** Answer 400: the request names a path that is not a worktree on the board. */
export const unknownWorktree = (c: Context) => c.json({ error: "path is not a worktree on the board" }, 400);

/** A known Git action target whose latest read failed. */
export function unreadableWorktree(error: string): HTTPException {
  return new HTTPException(409, { message: error, res: Response.json({ error }, { status: 409 }) });
}

/** Answer 400, naming those of the `asked` repos that are not on the board, or saying that none was given. */
export const unknownRepo = (c: Context, asked: unknown[], trackedSlug: RouteContext["trackedSlug"]) => {
  const unknown = asked.filter((slug) => isSlug(slug) && !trackedSlug(slug));
  if (unknown.length === 0) return c.json({ error: "Choose a GitHub repository, as owner/name" }, 400);
  const are = unknown.length === 1 ? "is" : "are";
  const error = `${unknown.join(", ")} ${are} not on the board. Check Settings > Repositories, then refresh the board.`;
  return c.json({ error }, 400);
};
/** Answer 400: the request names no repository on the board, or no valid `item`, such as a positive run number. */
export const unknownNumbered = (c: Context, item = "number") => {
  const error = `This repository is not on the board, or the ${item} is not valid. Check Settings > Repositories, then refresh the board.`;
  return c.json({ error }, 400);
};

/**
 * Answer with the action's result, or with its error under the given status; a `Refusal` under
 * 400, as the request never ran. A write the retry queue took (ADR 0028) answers 202 with the item.
 */
export const attempt = async (c: Context, status: 500 | 502, action: () => Promise<unknown>) => {
  try {
    return c.json((await action()) ?? { ok: true });
  } catch (error) {
    if (error instanceof Queued) return c.json({ queued: error.item, message: error.message }, 202);
    return c.json({ error: message(error) }, error instanceof Refusal ? 400 : status);
  }
};

/**
 * Answer with the bytes of a picture or a rich text file, or 404 when the file does not exist on
 * that side; `type` is the content type when not the one its name gives. An SVG opened on its own cannot run scripts or load anything.
 */
export const blob = async (
  c: Context,
  file: string,
  immutable: boolean,
  read: () => Promise<Buffer>,
  type = blobType(file),
) => {
  try {
    const bytes = await read();
    return c.body(new Uint8Array(bytes), 200, {
      "Content-Type": type ?? "application/octet-stream",
      "Cache-Control": immutable ? "private, max-age=86400" : "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    });
  } catch (error) {
    return c.json({ error: message(error) }, error instanceof MissingFile ? 404 : 500);
  }
};

/** The side of a diff a request names, or null. */
export const sideOf = (value: unknown): "before" | "after" | null =>
  value === "before" || value === "after" ? value : null;

/**
 * The filters and page of a request to the issue or pull request browser (repos as `repo`,
 * repeated), or the answer that refuses it. `states` are the states that browser shows.
 */
export function searchRequest<State extends string>(
  c: Context,
  states: readonly State[],
  trackedSlug: RouteContext["trackedSlug"],
): { filters: SearchFilters<State>; page: number } | Response {
  const asked = c.req.queries("repo") ?? [];
  const slugs = asked.map(trackedSlug);
  if (slugs.length === 0 || slugs.some((slug) => slug === null)) return unknownRepo(c, asked, trackedSlug);
  // the old and the new name of a renamed repo are one repo
  const repos = [...new Set(slugs as string[])];
  const state = states.find((name) => name === (c.req.query("state") ?? "open"));
  if (!state) return c.json({ error: `state must be ${states.join(", ")}` }, 400);
  const assignee = c.req.query("assignee")?.trim() ?? "";
  const author = c.req.query("author")?.trim() ?? "";
  for (const login of [assignee, author]) {
    if (login && !LOGIN_FILTER.test(login)) return c.json({ error: `${login} is not a GitHub login` }, 400);
  }
  const text = c.req.query("q") ?? "";
  // the repos on the board are all a search may read; the repository filter picks among them
  if (SCOPE_QUALIFIER.test(text)) {
    return c.json({ error: "repo:, org:, user: and owner: are not allowed; use the repository filter" }, 400);
  }
  const page = Number(c.req.query("page") ?? 1);
  if (!Number.isInteger(page) || page < 1) return c.json({ error: "page must be a whole number from 1" }, 400);
  const label = c.req.query("label") ?? "";
  const sort = SEARCH_SORTS.find((name) => name === (c.req.query("sort") ?? "updated"));
  if (!sort) return c.json({ error: `sort must be ${SEARCH_SORTS.join(", ")}` }, 400);
  // a label or assignee wins over "no label" or "no assignee", which would match nothing with it
  const noLabel = c.req.query("nolabel") === "1" && !label.trim();
  const noAssignee = c.req.query("noassignee") === "1" && !assignee;
  const filters = { repos, state, text, label, assignee, author, noLabel, noAssignee, sort };
  return { filters, page };
}
