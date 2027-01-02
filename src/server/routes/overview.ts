/** Views across every repo on the board: the user's activity, forgotten work and commit search. */

import type { Context, Hono } from "hono";
import { localKey } from "../../shared/board.ts";
import { ALL_BRANCHES, isEmptyQuery, parseCommitQuery } from "../../shared/commitSearch.ts";
import { activityInGroup, findGroup } from "../../shared/groups.ts";
import type { Activity, Collision, RepoCommitMatches } from "../../shared/types.ts";
import { allMyCommits, byDate, recentGitHubActivity, standupMaterial, validRange } from "../activity.ts";
import type { AppEnv } from "../app.ts";
import { findCollisions } from "../collisions.ts";
import { listCommits } from "../commits.ts";
import { forgottenWork } from "../forgotten.ts";
import { Refusal } from "../history.ts";
import { STANDUP_INSTRUCTIONS, withUserInstructions } from "../summaries.ts";
import { attempt, message, type RouteContext, readBody } from "./shared.ts";

/** Commits per repo in a search across every repo. */
const SEARCH_PER_REPO = 5;

/** Register the routes that look across every repo on the board. */
export function overviewRoutes(app: Hono<AppEnv>, { board, cache, ai, record }: RouteContext): void {
  /** The user's commits, pull requests, reviews and issues between two dates, newest first. */
  const activity = async (from: string, to: string): Promise<Activity> => {
    const viewer = board.snapshot.viewer;
    const problems = viewer ? [] : ["GitHub: not signed in, so only local commits are shown"];
    const [commits, github] = await Promise.all([
      allMyCommits(board.snapshot.local, from, to),
      viewer
        ? recentGitHubActivity(cache, viewer, from, to).catch((error: unknown) => {
            problems.push(`GitHub: ${message(error)}`);
            return [];
          })
        : [],
    ]);
    return { items: byDate([...commits, ...github]), problems };
  };
  const badRange = (c: Context) =>
    c.json({ error: "from and to must be dates (YYYY-MM-DD), in order and at most two months apart" }, 400);

  app.get("/api/activity", async (c) => {
    const { from, to } = c.req.query();
    if (!validRange(from, to)) return badRange(c);
    return attempt(c, 502, () => activity(from as string, to as string));
  });

  /**
   * A standup written by the summary provider from the activity between two dates, of the repos of
   * the repo group `group` names when it names one, and after `since` (ms) when given.
   */
  app.post("/api/activity/standup", async (c) => {
    const body = await readBody(c);
    if (!validRange(body.from, body.to)) return badRange(c);
    const provider = ai(board.config.summaryAi);
    if (!provider) return c.json({ error: "AI summaries are turned off in the settings" }, 400);
    const group = findGroup(board.config.groups, typeof body.group === "string" ? body.group : null);
    if (body.group !== undefined && body.group !== null && !group) {
      return c.json({ error: `There is no repository group named ${String(body.group)}` }, 400);
    }
    const [from, to] = [body.from as string, body.to as string];
    // only what happened after this moment, when the window starts mid-day (the past 24 hours)
    const since = typeof body.since === "number" && Number.isFinite(body.since) ? body.since : null;
    const fields = {
      type: "ai.standup" as const,
      summary: `Standup for ${since !== null ? "the past 24 hours" : from === to ? from : `${from} to ${to}`}${group ? ` (${group.name})` : ""} by ${provider.label}`,
    };
    return attempt(c, 502, () =>
      record(c, fields, async () => {
        const items = activityInGroup((await activity(from, to)).items, group, board.snapshot.remote).filter(
          (item) => since === null || Date.parse(item.date) >= since,
        );
        if (items.length === 0) throw new Refusal("There is no activity to write about");
        const instructions = withUserInstructions(STANDUP_INSTRUCTIONS, board.config.writingInstructions);
        const summary = await provider.complete(instructions, standupMaterial(items, from, to, since));
        return { summary: summary.trim(), provider: provider.label };
      }),
    );
  });

  /** Forgotten work in every clone on the board that is not hidden, of the kinds chosen in the settings. */
  app.get("/api/forgotten", async (c) => {
    const { forgottenDays, forgottenKinds } = board.config;
    const kinds = new Set(forgottenKinds);
    const hidden = new Set(board.config.hidden);
    const shown = board.snapshot.local.filter((repo) => !hidden.has(localKey(repo)));
    const repos = await Promise.all(shown.map((repo) => forgottenWork(repo, forgottenDays, kinds).catch(() => null)));
    return c.json(repos.filter((repo) => repo !== null));
  });

  let reading: Promise<Collision[]> | null = null;

  /**
   * Open pull requests and worktree branches that conflict with each other, in every clone that is
   * not hidden, one clone at a time. A pair found in two clones of one repo is listed once, from the
   * clone that has more of it checked out. Pages asking at the same time share one read.
   */
  app.get("/api/collisions", async (c) => {
    const read = async () => {
      const hidden = new Set(board.config.hidden);
      const { local, remote } = board.snapshot;
      const pairs = new Map<string, Collision>();
      const checkouts = ({ a, b }: Collision) => a.worktrees.length + b.worktrees.length;
      for (const repo of local.filter((clone) => !hidden.has(localKey(clone)))) {
        const onGitHub = repo.slug ? remote[repo.slug.toLowerCase()] : undefined;
        for (const pair of await findCollisions(repo, onGitHub ?? null).catch(() => [])) {
          const key = [pair.a, pair.b].map((side) => side.pull?.url ?? `${repo.path}:${side.branch}`).join(" ");
          const held = pairs.get(key);
          if (!held || checkouts(pair) > checkouts(held)) pairs.set(key, pair);
        }
      }
      return [...pairs.values()];
    };
    reading ??= read().finally(() => {
      reading = null;
    });
    return c.json(await reading);
  });

  /** Commits that match a search, in every repo on the board, all branches, newest first per repo. */
  app.get("/api/search/commits", async (c) => {
    const query = parseCommitQuery(c.req.query("q") ?? "");
    if (isEmptyQuery(query)) return c.json({ error: "The search is empty" }, 400);
    const results = await Promise.all(
      board.snapshot.local.map(async (repo): Promise<RepoCommitMatches | null> => {
        const log = await listCommits(repo.path, SEARCH_PER_REPO, false, { query, ref: ALL_BRANCHES }).catch(
          () => null,
        );
        return log && log.commits.length > 0 ? { path: repo.path, commits: log.commits } : null;
      }),
    );
    return c.json(results.filter((result) => result !== null));
  });
}
