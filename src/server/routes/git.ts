/** Local git: reading and changing the worktrees on the board, and AI help with commits. */

import type { Hono } from "hono";
import { stream } from "hono/streaming";
import { commitChoice } from "../../shared/ai.ts";
import { localKey } from "../../shared/board.ts";
import { parseCommitQuery } from "../../shared/commitSearch.ts";
import type { BulkEvent, CommitDraft, CommitReview, MultiCommitItem, Summary } from "../../shared/types.ts";
import { MAX_COMMITS } from "../../shared/types.ts";
import type { AppEnv } from "../app.ts";
import { commitBlob, commitDetail, commitFileDiff, listCommits, listRefs } from "../commits.ts";
import {
  bulk,
  bulkSize,
  commit,
  fetchRepo,
  fileDiff,
  listChanges,
  openAtLine,
  openIn,
  pull,
  push,
  switchBranch,
  worktreeBlob,
} from "../gitActions.ts";
import { commitPushPull } from "../multiCommit.ts";
import {
  COMMIT_DIFF_BUDGET,
  COMMIT_INSTRUCTIONS,
  type CommitFile,
  commitExplainKey,
  commitMaterial,
  EXPLAIN_COMMIT_INSTRUCTIONS,
  explainMaterial,
  parseCommitMessage,
  parseFindings,
  REVIEW_INSTRUCTIONS,
  summarise,
  withUserInstructions,
} from "../summaries.ts";
import { attempt, blob, newPullOf, type RouteContext, readBody, sideOf, strings, unknownWorktree } from "./shared.ts";

/** Register the routes of local git. Every one names a worktree on the board. */
export function gitRoutes(app: Hono<AppEnv>, { board, cache, ai, findWorktree, trackedSlug }: RouteContext): void {
  /** Changed and untracked files of one worktree, for the commit dialog. */
  app.get("/api/git/changes", async (c) => {
    const found = findWorktree(c.req.query("path"));
    if (!found) return unknownWorktree(c);
    return attempt(c, 500, () => listChanges(found.worktree.path));
  });

  /** The diff of one changed file of a worktree, against HEAD. */
  app.get("/api/git/diff", async (c) => {
    const found = findWorktree(c.req.query("path"));
    if (!found) return unknownWorktree(c);
    const file = c.req.query("file") ?? "";
    return attempt(c, 500, async () => ({ patch: await fileDiff(found.worktree.path, file) }));
  });

  /** The newest commits of a worktree's branch. */
  app.get("/api/git/commits", async (c) => {
    const found = findWorktree(c.req.query("path"));
    if (!found) return unknownWorktree(c);
    const limit = Math.min(MAX_COMMITS, Math.max(1, Math.floor(Number(c.req.query("limit"))) || 50));
    const query = parseCommitQuery(c.req.query("q") ?? "");
    const ref = c.req.query("ref") || undefined;
    return attempt(c, 500, () => listCommits(found.worktree.path, limit, found.repo.origin !== null, { query, ref }));
  });

  /** Branch names of a worktree's repo, for the branch picker of the commits tab. */
  app.get("/api/git/refs", async (c) => {
    const found = findWorktree(c.req.query("path"));
    if (!found) return unknownWorktree(c);
    return attempt(c, 500, () => listRefs(found.worktree.path));
  });

  /**
   * A picture or rich text file of a worktree for a diff: with `sha`, before or after that commit changed it
   * (compared with `base` when given, for a range of commits); without, as in HEAD or on disk now.
   */
  app.get("/api/git/blob", async (c) => {
    const found = findWorktree(c.req.query("path"));
    if (!found) return unknownWorktree(c);
    const { sha, file = "", base } = c.req.query();
    const side = sideOf(c.req.query("side"));
    if (!side) return c.json({ error: "side must be before or after" }, 400);
    return blob(c, file, Boolean(sha), () =>
      sha
        ? commitBlob(found.worktree.path, sha, file, side, base || undefined)
        : worktreeBlob(found.worktree.path, file, side),
    );
  });

  /** Open a file of a worktree in the editor chosen in the settings, at a line. */
  app.post("/api/open-file", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    const line = Number(body.line);
    if (typeof body.file !== "string" || !body.file || !Number.isSafeInteger(line) || line < 1) {
      return c.json({ error: "file and a line number are needed" }, 400);
    }
    return attempt(c, 500, () => openAtLine(found.worktree.path, body.file as string, line, board.config.editor));
  });

  /** One commit of a worktree's repo in full, with the files it changed. */
  app.get("/api/git/commit", async (c) => {
    const found = findWorktree(c.req.query("path"));
    if (!found) return unknownWorktree(c);
    return attempt(c, 500, () => commitDetail(found.worktree.path, c.req.query("sha") ?? ""));
  });

  /** The diff of one file a commit changed, or a range of commits changed when `base` is given. */
  app.get("/api/git/commit-diff", async (c) => {
    const found = findWorktree(c.req.query("path"));
    if (!found) return unknownWorktree(c);
    const { sha = "", file = "", base } = c.req.query();
    return attempt(c, 500, async () => ({
      patch: await commitFileDiff(found.worktree.path, sha, file, base || undefined),
    }));
  });

  /** Commit the chosen files, whole, and optionally push. */
  app.post("/api/git/commit", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    const { path } = found.worktree;
    return attempt(c, 500, async () => {
      try {
        await commit(path, strings(body.files), typeof body.message === "string" ? body.message : "");
        if (body.push === true) await push(path);
      } finally {
        // also after a failure: the commit may have landed before the push failed
        await board.refreshLocal([path], body.push === true ? "clone" : "worktree");
      }
    });
  });

  const fullSha = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);

  /**
   * "Commit in several repos": commit, push and open a pull request in each worktree in turn. The
   * answer is JSON lines, one MultiCommitOutcome per worktree as soon as it is known; a failure
   * stops only its own worktree. A retry names the commit made before (see commitPushPull). The
   * worktrees are refreshed together at the end.
   */
  app.post("/api/git/commit-many", async (c) => {
    const raw = (await readBody(c)).items;
    if (!Array.isArray(raw) || raw.length === 0) return c.json({ error: "items must be a list of worktrees" }, 400);
    const items: { item: MultiCommitItem; slug: string | null }[] = [];
    for (const entry of raw as Record<string, unknown>[]) {
      const found = findWorktree(entry?.path);
      if (!found) return unknownWorktree(c);
      const { path } = found.worktree;
      if (items.some((known) => known.item.path === path)) return c.json({ error: `${path} is named twice` }, 400);
      if (entry.commit != null && !fullSha(entry.commit)) {
        return c.json({ error: "commit must be a full commit sha" }, 400);
      }
      const slug = trackedSlug(found.repo.slug);
      const asked = entry.pull && typeof entry.pull === "object" ? (entry.pull as Record<string, unknown>) : null;
      const pull = asked && slug ? newPullOf(asked, path, slug) : null;
      if (entry.pull != null && !pull) {
        return c.json({ error: "A pull request needs a repository on GitHub, a base branch and a title" }, 400);
      }
      const item: MultiCommitItem = {
        path,
        files: strings(entry.files),
        message: typeof entry.message === "string" ? entry.message : "",
        push: entry.push === true,
        pull,
        commit: fullSha(entry.commit) ? entry.commit : null,
      };
      items.push({ item, slug });
    }
    c.header("Content-Type", "application/x-ndjson");
    return stream(c, async (out) => {
      // one at a time: worktrees of one repo share its refs and locks
      for (const { item, slug } of items) {
        await out.writeln(JSON.stringify(await commitPushPull(cache, slug, item)));
      }
      // every outcome is sent; a failed refresh of the board only delays what it shows
      const paths = items.map(({ item }) => item.path);
      const pushed = items.some(({ item }) => item.push);
      await board.refreshLocal(paths, pushed ? "clone" : "worktree").catch(() => undefined);
      if (items.some(({ item }) => item.pull)) void board.run("remote").catch(() => undefined);
    });
  });

  /** The chosen changed files of a worktree with as many of their diffs as can be sent. */
  const chosenDiffs = async (path: string, names: string[]): Promise<CommitFile[]> => {
    const chosen = new Set(names);
    const changes = (await listChanges(path)).filter((change) => chosen.has(change.path));
    if (changes.length === 0) throw new Error("No files selected");
    // read diffs one by one until there is no room left to send them
    const files: CommitFile[] = [];
    let room = COMMIT_DIFF_BUDGET;
    for (const change of changes) {
      const patch = room > 0 ? await fileDiff(path, change.path) : null;
      if (patch && patch.length <= room) room -= patch.length; // one that does not fit is left out, the rest may fit
      files.push({ path: change.path, kind: change.kind, patch });
    }
    return files;
  };

  /**
   * An AI review of the chosen files before they are committed, by the provider chosen for commit
   * messages: findings with file and line. Advice only; the commit does not wait for it.
   */
  app.post("/api/git/review", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    const provider = ai(commitChoice(board.config));
    if (!provider) return c.json({ error: "AI commit messages are turned off in the settings" }, 400);
    const { path } = found.worktree;
    return attempt(c, 502, async (): Promise<CommitReview> => {
      const files = await chosenDiffs(path, strings(body.files));
      const answer = await provider.complete(REVIEW_INSTRUCTIONS, commitMaterial(files));
      return { findings: parseFindings(answer, new Set(files.map((file) => file.path))), provider: provider.label };
    });
  });

  /** The explanation of a commit written earlier, or null. */
  app.get("/api/git/explain", (c) => {
    const sha = c.req.query("sha");
    if (!fullSha(sha)) return c.json({ error: "sha must be a full commit sha" }, 400);
    return c.json({ summary: cache.get<Summary>(commitExplainKey(sha)) });
  });

  /** Explain a commit with the summary provider, from its message and diff; kept by sha. */
  app.post("/api/git/explain", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    if (!fullSha(body.sha)) return c.json({ error: "sha must be a full commit sha" }, 400);
    const provider = ai(board.config.summaryAi);
    if (!provider) return c.json({ error: "AI summaries are turned off in the settings" }, 400);
    const { path } = found.worktree;
    const sha = body.sha;
    return attempt(c, 502, async () => {
      const detail = await commitDetail(path, sha);
      const files: CommitFile[] = [];
      let room = COMMIT_DIFF_BUDGET;
      for (const file of detail.files) {
        const patch = room > 0 ? await commitFileDiff(path, sha, file.path) : null;
        if (patch && patch.length <= room) room -= patch.length;
        files.push({ path: file.path, kind: file.kind, patch });
      }
      const material = explainMaterial(detail, files);
      return {
        summary: await summarise(cache, commitExplainKey(sha), provider, EXPLAIN_COMMIT_INSTRUCTIONS, material),
      };
    });
  });

  /** A commit message for the chosen files, written by the provider chosen for commit messages. */
  app.post("/api/git/commit-message", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    const provider = ai(commitChoice(board.config));
    if (!provider) return c.json({ error: "AI commit messages are turned off in the settings" }, 400);
    const { path } = found.worktree;
    return attempt(c, 502, async (): Promise<CommitDraft> => {
      const files = await chosenDiffs(path, strings(body.files));
      const instructions = withUserInstructions(COMMIT_INSTRUCTIONS, board.config.commitInstructions);
      const message = parseCommitMessage(await provider.complete(instructions, commitMaterial(files)));
      if (!message.title) throw new Error(`${provider.label} did not answer with a commit message`);
      return { ...message, provider: provider.label };
    });
  });

  const worktreeActions = { push, pull } as const;
  for (const name of ["push", "pull"] as const) {
    app.post(`/api/git/${name}`, async (c) => {
      const found = findWorktree((await readBody(c)).path);
      if (!found) return unknownWorktree(c);
      return attempt(c, 500, async () => {
        await worktreeActions[name](found.worktree.path);
        await board.refreshLocal([found.worktree.path], "clone");
      });
    });
  }

  /**
   * Switch a worktree to one of its repo's branches, or create a branch at HEAD and switch to it.
   * Uncommitted changes come along (ADR 0016).
   */
  app.post("/api/git/switch", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    if (typeof body.branch !== "string" || !body.branch) return c.json({ error: "branch must be a name" }, 400);
    const branch = body.branch;
    return attempt(c, 500, async () => {
      try {
        await switchBranch(found.worktree.path, branch, body.create === true);
      } finally {
        // also after a failure: a post-checkout hook may fail after the switch
        await board.refreshLocal([found.worktree.path], "worktree");
      }
    });
  });

  /** Fetch all remotes of the repo that owns the given worktree. */
  app.post("/api/git/fetch", async (c) => {
    const found = findWorktree((await readBody(c)).path);
    if (!found) return unknownWorktree(c);
    return attempt(c, 500, async () => {
      await fetchRepo(found.repo.path);
      await board.refreshLocal([found.repo.path], "clone");
    });
  });

  /**
   * "Fetch all" and "pull all" across every repo that is not hidden. The answer is JSON lines (see
   * BulkEvent), each outcome sent as soon as it is known so the page can show progress.
   */
  app.post("/api/git/bulk", async (c) => {
    const { action } = await readBody(c);
    if (action !== "fetch" && action !== "pull") {
      return c.json({ error: "action must be fetch or pull" }, 400);
    }
    const hidden = new Set(board.config.hidden);
    const repos = board.snapshot.local.filter((repo) => !hidden.has(localKey(repo)));
    c.header("Content-Type", "application/x-ndjson");
    return stream(c, async (out) => {
      const send = (event: BulkEvent) => out.writeln(JSON.stringify(event));
      await send({ total: bulkSize(action, repos) });
      // the writes queue in order, so an outcome never waits for the next repo
      await bulk(action, repos, (result) => void send({ result }));
      // every outcome is sent; a failed refresh of the board only delays what it shows
      await board
        .refreshLocal(
          repos.map((repo) => repo.path),
          "clone",
        )
        .catch(() => undefined);
    });
  });

  /** Open a worktree in the editor or terminal chosen in the settings. */
  app.post("/api/open", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    if (body.target !== "editor" && body.target !== "terminal") {
      return c.json({ error: "target must be editor or terminal" }, 400);
    }
    const choice = body.target === "editor" ? board.config.editor : board.config.terminal;
    return attempt(c, 500, () => openIn(found.worktree.path, choice));
  });
}
