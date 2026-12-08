/** The release train: which clones publish a package, in what order, and their release notes. */

import type { Hono } from "hono";
import { buildRows } from "../../shared/board.ts";
import type { AppEnv } from "../app.ts";
import { rangeMessages } from "../commits.ts";
import { fetchRepo } from "../gitActions.ts";
import { newBatch } from "../history.ts";
import { releaseTrain } from "../releases.ts";
import { CHANGELOG_INSTRUCTIONS, withUserInstructions } from "../summaries.ts";
import { attempt, type RouteContext, readBody, worktreeFields } from "./shared.ts";

/** Register the routes of the release train. */
export function releaseRoutes(app: Hono<AppEnv>, { board, ai, record }: RouteContext): void {
  /** The release train: every clone that publishes a package, upstream first. */
  app.get("/api/releases", (c) => attempt(c, 500, () => releaseTrain(board.snapshot, board.config.hidden)));

  /**
   * Fetch the clones on the release train, or the one named by `key`, so tags and releases made on
   * GitHub since the last fetch show up.
   */
  app.post("/api/releases/fetch", async (c) => {
    const { key } = await readBody(c);
    return attempt(c, 500, async () => {
      const train = new Set((await releaseTrain(board.snapshot, board.config.hidden)).map((release) => release.key));
      const clones = buildRows(board.snapshot).filter(
        (row) => train.has(row.key) && (key === undefined || row.key === key) && row.local?.origin,
      );
      const batch = clones.length > 1 ? newBatch("Release train fetch") : null;
      const results = await Promise.allSettled(
        clones.map((row) =>
          record(
            c,
            {
              type: "git.fetch",
              summary: `Fetched ${row.name}`,
              ...(row.local ? worktreeFields(row.local, null) : {}),
              batch,
            },
            () => fetchRepo(row.local?.path ?? ""),
          ),
        ),
      );
      // GitHub too, so its default-branch commit and checks match what was just fetched
      await Promise.all([
        board.refreshLocal(
          clones.map((row) => row.local?.path ?? ""),
          "clone",
        ),
        board.run("remote").catch(() => undefined),
      ]);
      const failed = clones.filter((_, index) => results[index]?.status === "rejected").map((row) => row.name);
      if (failed.length > 0) throw new Error(`Could not fetch ${failed.join(", ")}`);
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
    return attempt(c, 502, async () => {
      const release = (await releaseTrain(board.snapshot, [])).find((candidate) => candidate.key === row.key);
      if (!release) throw new Error(`${row.name} publishes no package`);
      if (release.commitCount === 0) throw new Error(`${row.name} has no commits since ${release.tag}`);
      const ref = release.defaultBranch ? `refs/remotes/origin/${release.defaultBranch}` : "HEAD";
      const messages = release.tag ? await rangeMessages(cwd, `refs/tags/${release.tag}`, ref).catch(() => null) : null;
      const material = [
        `Library: ${release.packages.map((pkg) => pkg.name).join(", ")}`,
        `Previous tag: ${release.tag ?? "none"}; next: ${release.nextTag}`,
        `Commit messages, oldest first:\n${(messages ?? release.commits.map((commit) => commit.subject).reverse()).map((text) => `---\n${text}`).join("\n")}`,
      ].join("\n\n");
      const instructions = withUserInstructions(CHANGELOG_INSTRUCTIONS, board.config.writingInstructions);
      const summary = await provider.complete(instructions, material);
      return { summary: summary.trim(), provider: provider.label };
    });
  });
}
