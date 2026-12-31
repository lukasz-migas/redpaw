/** The release train: which clones publish a package, in what order, their release notes, and pushing a tag. */

import type { Context, Hono } from "hono";
import { stream } from "hono/streaming";
import { buildRows, mainReadError, type RepoRow } from "../../shared/board.ts";
import { tagRefusal } from "../../shared/releases.ts";
import type { BulkEvent, BulkResult, ReleaseRepo } from "../../shared/types.ts";
import type { AppEnv } from "../app.ts";
import { rangeMessages } from "../commits.ts";
import { fetchRepo, pushTag } from "../gitActions.ts";
import { newBatch, Refusal } from "../history.ts";
import { RunError } from "../releaseRun.ts";
import { newTagProblem, releaseTrain } from "../releases.ts";
import { CHANGELOG_INSTRUCTIONS, withUserInstructions } from "../summaries.ts";
import { releaseDraftRoutes } from "./releaseDrafts.ts";
import { attempt, message, type RouteContext, readBody, worktreeFields } from "./shared.ts";

/** Register the routes of the release train. */
export function releaseRoutes(app: Hono<AppEnv>, context: RouteContext): void {
  const { board, ai, record, runner, history } = context;
  releaseDraftRoutes(app, context);
  /** The release train: every clone that publishes a package, upstream first. */
  app.get("/api/releases", (c) => attempt(c, 500, () => releaseTrain(board.snapshot, board.config.hidden)));

  /**
   * Fetch the clones on the release train, or the one named by `key`, so tags and releases made on
   * GitHub since the last fetch show up. The answer is JSON lines (see BulkEvent), each clone's
   * outcome sent as soon as it is known so the page can show progress.
   */
  app.post("/api/releases/fetch", async (c) => {
    const { key } = await readBody(c);
    let clones: RepoRow[];
    try {
      const keys = new Set(
        key === undefined
          ? (await releaseTrain(board.snapshot, board.config.hidden)).map((release) => release.key)
          : [key],
      );
      clones = buildRows(board.snapshot).filter(
        (row) => keys.has(row.key) && row.local && !board.config.hidden.includes(row.key),
      );
      const local = clones[0]?.local;
      const error = key !== undefined && local ? mainReadError(local) : undefined;
      if (error) return c.json({ error }, 409);
      clones = clones.filter(({ local }) => local?.origin && !mainReadError(local));
      if (key !== undefined && !clones.length)
        return c.json({ error: "No visible clone with an origin for this repo" }, 400);
    } catch (error) {
      return c.json({ error: message(error) }, 500);
    }
    c.header("Content-Type", "application/x-ndjson");
    return stream(c, async (out) => {
      const send = (event: BulkEvent) => out.writeln(JSON.stringify(event));
      await send({ total: clones.length });
      const batch = clones.length > 1 ? newBatch("Release train fetch") : null;
      if (batch) history.startBatch(batch, clones.length);
      await Promise.all(
        clones.map(async (row) => {
          const path = row.local?.path ?? "";
          const result: BulkResult = await record(
            c,
            {
              type: "git.fetch",
              summary: `Fetched ${row.name}`,
              ...(row.local ? worktreeFields(row.local, null) : {}),
              batch,
            },
            () => fetchRepo(path),
          ).then(
            () => ({ path, name: row.name, ok: true, message: "Fetched" }),
            (error: unknown) => ({ path, name: row.name, ok: false, message: message(error) }),
          );
          // the writes queue in order, so an outcome never waits for the next clone
          void send({ result });
        }),
      );
      // every fetch is caught above, so this is always reached
      if (batch) history.endBatch(batch);
      const slugs = clones.flatMap((row) => row.remote?.slug ?? row.local?.slug ?? []);
      // GitHub too, for the repos fetched, so their default-branch commit and checks match what was
      // just fetched; every outcome is sent, so a failed refresh only delays what the board shows.
      // Each is caught on its own, so a quick failure of one never ends the stream while the other
      // still runs.
      await Promise.all([
        board
          .refreshLocal(
            clones.map((row) => row.local?.path ?? ""),
            "clone",
          )
          .catch(() => undefined),
        slugs.length > 0 ? board.refreshRemote(slugs).catch(() => undefined) : undefined,
      ]);
    });
  });

  /** Release notes written by the summary provider from the commit messages since the latest tag. */
  app.post("/api/releases/changelog", async (c) => {
    const body = await readBody(c);
    const row = buildRows(board.snapshot).find((candidate) => candidate.key === body.key);
    if (!row?.local) return c.json({ error: "key is not a clone on the board" }, 400);
    const provider = ai(board.config.summaryAi);
    if (!provider) return c.json({ error: "AI summaries are turned off in the settings" }, 400);
    const cwd = row.local.path;
    const fields = {
      type: "ai.changelog" as const,
      summary: `Release notes for ${row.name} by ${provider.label}`,
      ...worktreeFields(row.local, null),
    };
    return attempt(c, 502, () =>
      record(c, fields, async () => {
        const release = (await releaseTrain(board.snapshot, [])).find((candidate) => candidate.key === row.key);
        if (!release) throw new Refusal(`${row.name} publishes no package`);
        if (release.commitCount === 0) throw new Refusal(`${row.name} has no commits since ${release.tag}`);
        const ref = release.defaultBranch ? `refs/remotes/origin/${release.defaultBranch}` : "HEAD";
        const messages = release.tag
          ? await rangeMessages(cwd, `refs/tags/${release.tag}`, ref).catch(() => null)
          : null;
        const material = [
          `Library: ${release.packages.map((pkg) => pkg.name).join(", ")}`,
          `Previous tag: ${release.tag ?? "none"}; next: ${release.nextTag}`,
          `Commit messages, oldest first:\n${(messages ?? release.commits.map((commit) => commit.subject).reverse()).map((text) => `---\n${text}`).join("\n")}`,
        ].join("\n\n");
        const instructions = withUserInstructions(CHANGELOG_INSTRUCTIONS, board.config.writingInstructions);
        const summary = await provider.complete(instructions, material);
        return { summary: summary.trim(), provider: provider.label };
      }),
    );
  });
  /**
   * Push a plain tag at the commit the train assesses (ADR 0020). Refused (409) unless the repo is
   * still ready at `sha` on the train the page shows and, for a repo released by CI, a release
   * workflow runs on the tag; refused before anything is recorded when git does not take the name
   * (400) or the tag exists (409). Only the push itself is recorded.
   */
  app.post("/api/releases/tag", async (c) => {
    const body = await readBody(c);
    const row = buildRows(board.snapshot).find((candidate) => candidate.key === body.key);
    const local = row?.local;
    if (!row || !local) return c.json({ error: "key is not a clone on the board" }, 400);
    const tag = typeof body.tag === "string" ? body.tag.trim() : "";
    if (!tag || typeof body.sha !== "string") return c.json({ error: "tag and sha are required" }, 400);
    const error = mainReadError(local);
    if (error) return c.json({ error }, 409);
    let release: ReleaseRepo | undefined;
    try {
      // with the hidden repos left out, as the page reads it, so the states match
      const train = await releaseTrain(board.snapshot, board.config.hidden);
      release = train.find((candidate) => candidate.key === row.key);
    } catch (error) {
      return c.json({ error: message(error) }, 500);
    }
    if (!release) return c.json({ error: `${row.name} is not on the release train` }, 400);
    const refusal = tagRefusal(release, tag, body.sha);
    if (refusal) return c.json({ error: refusal }, 409);
    let problem: Awaited<ReturnType<typeof newTagProblem>>;
    try {
      problem = await newTagProblem(local.path, tag);
    } catch (error) {
      return c.json({ error: `Could not ask origin about ${tag}: ${message(error)}` }, 502);
    }
    if (problem) return c.json({ error: problem.error }, problem.status);
    const sha = body.sha;
    return attempt(c, 502, () =>
      record(c, { type: "git.tag", summary: `Pushed tag ${tag}`, ...worktreeFields(local, null), target: tag }, () =>
        pushTag(local.path, sha, tag),
      ),
    );
  });

  /** Answer a release run request: the run as it now stands, or the refusal with its status. */
  const runAnswer = async (c: Context<AppEnv>, work: () => Promise<unknown>) => {
    try {
      await work();
      return c.json(runner.current);
    } catch (error) {
      return c.json({ error: message(error) }, error instanceof RunError ? error.status : 502);
    }
  };
  const keyOf = (body: Record<string, unknown>) => (typeof body.key === "string" ? body.key : "");

  /**
   * Start a release run (ADR 0021) of `{ repos: [{ key, tag }] }`: one confirmation for every tag
   * it lists. Refused (409) while another run is going, and (400) for a repo it cannot take.
   */
  app.post("/api/releases/run", async (c) => {
    const body = await readBody(c);
    const picks = (Array.isArray(body.repos) ? body.repos : []).flatMap((item: unknown) => {
      const pick = item as { key?: unknown; tag?: unknown } | null;
      return typeof pick?.key === "string" && typeof pick.tag === "string" ? [{ key: pick.key, tag: pick.tag }] : [];
    });
    return runAnswer(c, () => runner.start(picks, c.get("device")?.name ?? null));
  });

  /** Fetch a repo of the run and look again at what it waits for ("Check again"). */
  app.post("/api/releases/run/check", async (c) => {
    const key = keyOf(await readBody(c));
    return runAnswer(c, () => runner.check(key));
  });

  /** Leave out a bump: `{ key, upstream }`. */
  app.post("/api/releases/run/skip", async (c) => {
    const body = await readBody(c);
    const upstream = typeof body.upstream === "string" ? body.upstream : "";
    return runAnswer(c, () => runner.skip(keyOf(body), upstream));
  });

  /** Say that the release of a repo released by hand is made. */
  app.post("/api/releases/run/released", async (c) => {
    const key = keyOf(await readBody(c));
    return runAnswer(c, () => runner.released(key));
  });

  /** Run the step of a repo that failed again, checks included. */
  app.post("/api/releases/run/retry", async (c) => {
    const key = keyOf(await readBody(c));
    return runAnswer(c, () => runner.retry(key));
  });

  /** Change the planned tag of a repo whose tag is not pushed yet: `{ key, tag }`. */
  app.post("/api/releases/run/tag", async (c) => {
    const body = await readBody(c);
    const tag = typeof body.tag === "string" ? body.tag : "";
    return runAnswer(c, () => runner.setTag(keyOf(body), tag));
  });

  /** Cancel the run: nothing starts after this, and nothing is undone. */
  app.post("/api/releases/run/cancel", (c) => runAnswer(c, () => runner.cancel(c.get("device")?.name ?? null)));

  /** Put away a run that has ended. */
  app.post("/api/releases/run/dismiss", (c) => runAnswer(c, () => runner.dismiss()));
}
