/** Local git: reading and changing the worktrees on the board, and AI help with commits. */

import type { Hono } from "hono";
import { stream } from "hono/streaming";
import { commitChoice } from "../../shared/ai.ts";
import { localKey, mainReadError, sameRepo, worktreeDir } from "../../shared/board.ts";
import { parseCommitQuery } from "../../shared/commitSearch.ts";
import { findGroup, inGroup } from "../../shared/groups.ts";
import type {
  BulkEvent,
  BulkSyncTarget,
  CommitCheckout,
  CommitDraft,
  CommitReview,
  CreatedPull,
  LocalRepo,
  MultiCommitItem,
  MultiCommitOutcome,
  NewPull,
  PruneList,
  PruneRequest,
  Summary,
} from "../../shared/types.ts";
import { MAX_COMMITS } from "../../shared/types.ts";
import type { AppEnv } from "../app.ts";
import {
  branchStats,
  CommitHistoryChanged,
  commitBlob,
  commitDetail,
  commitFileDiff,
  defaultBase,
  listCommits,
  listRefs,
} from "../commits.ts";
import { isRecord } from "../config.ts";
import { git, hasCommit, type LocalScope, parseStatus } from "../git.ts";
import {
  bulk,
  bulkSyncPreview,
  commit,
  createWorktree,
  diffForChange,
  fetchRepo,
  fileDiff,
  listChanges,
  mergeBaseInto,
  openAtLine,
  openFileManager,
  openIn,
  openWithFiles,
  pruneBranch,
  pull,
  pullBranch,
  push,
  runPreCommit,
  switchBranch,
  worktreeBlob,
  worktreeRefs,
} from "../gitActions.ts";
import { listBranches, mergedPullHeads } from "../github.ts";
import { headline, newBatch, Refusal } from "../history.ts";
import { commitPushPull } from "../multiCommit.ts";
import { createPull } from "../newPull.ts";
import { pruneCandidates } from "../prune.ts";
import { isStashOid, previewStash, recoverStash, StashApplyError, stashFileDiff } from "../stash.ts";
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
import { WORKTREE_BUSY } from "../worktreeWrites.ts";
import {
  attempt,
  blob,
  message,
  newPullOf,
  type RouteContext,
  readBody,
  repoName,
  sideOf,
  strings,
  unknownWorktree,
  unreadableWorktree,
  worktreeFields,
} from "./shared.ts";

/** Validate and group the explicit set. Paths and refs still need to match tracked Git targets. */
function readSyncTargets(action: "fetch" | "pull", input: unknown): Map<string, BulkSyncTarget[]> {
  if (!Array.isArray(input) || input.length === 0) throw new Refusal("Select at least one sync target");
  const byClone = new Map<string, BulkSyncTarget[]>();
  for (const entry of input) {
    if (!isRecord(entry)) throw new Refusal("Invalid sync target");
    const { kind, path, clone, branch, refs } = entry;
    if (typeof path !== "string" || !path || typeof clone !== "string" || !clone) {
      throw new Refusal("A sync target must name its clone and path");
    }
    if (typeof refs !== "string" || !refs) throw new Refusal("A sync target must come from a preview");
    const target: BulkSyncTarget | null =
      action === "fetch"
        ? kind === "clone" && path === clone && branch === null
          ? { kind, clone, path, branch, refs }
          : null
        : (kind === "worktree" || (kind === "default" && path === clone)) && typeof branch === "string" && branch
          ? { kind, clone, path, branch, refs }
          : null;
    if (!target) throw new Refusal("Invalid sync target for this action");
    const entries = byClone.get(clone) ?? [];
    if (entries.some((other) => other.kind === kind && other.path === path)) {
      throw new Refusal("Select each sync target only once");
    }
    entries.push(target);
    byClone.set(clone, entries);
  }
  return byClone;
}

/** Register the routes of local git. Every one names a worktree on the board. */
export function gitRoutes(
  app: Hono<AppEnv>,
  {
    board,
    cache,
    ai,
    findWorktree,
    claimWorktree,
    withWorktree,
    trackedSlug,
    pullTarget,
    record,
    history,
  }: RouteContext,
): void {
  const findClone = (dir: unknown) => {
    const clone = board.snapshot.local.find((repo) => repo.path === dir);
    if (!clone) return null;
    const error = mainReadError(clone);
    if (error) throw unreadableWorktree(error);
    return clone;
  };
  // Commit objects are readable directly from a bare clone as well as a checked-out worktree.
  const commitPath = (dir: unknown) => findWorktree(dir)?.worktree.path ?? findClone(dir)?.path;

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

  /** The default branch as GitHub names it, when the repo of a worktree is on the board. */
  const knownDefault = (repo: LocalRepo): string | null => {
    const slug = repo.slug?.toLowerCase();
    return (slug && board.snapshot.remote[slug]?.defaultBranch) || null;
  };

  /** A page of a worktree's history; with `branchOnly=1`, only commits absent from the default branch. */
  app.get("/api/git/commits", async (c) => {
    const found = findWorktree(c.req.query("path"));
    if (!found) return unknownWorktree(c);
    const limit = Math.min(MAX_COMMITS, Math.max(1, Math.floor(Number(c.req.query("limit"))) || 50));
    const offset = Number(c.req.query("offset") ?? 0);
    const after = c.req.query("after") ?? "";
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      (offset > 0 ? !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(after) : after)
    ) {
      return c.json({ error: "An older page requires a positive offset and the previous commit's full SHA" }, 400);
    }
    const query = parseCommitQuery(c.req.query("q") ?? "");
    const ref = c.req.query("ref") || undefined;
    const cwd = found.worktree.path;
    try {
      let exclude: string | undefined;
      if (c.req.query("branchOnly") === "1") {
        const base = await defaultBase(cwd, knownDefault(found.repo));
        if (!base) throw new Error("This repository has no default branch to compare with");
        exclude = base.ref;
      }
      const page = offset > 0 ? { offset, after } : undefined;
      return c.json(await listCommits(cwd, limit, found.repo.origin, { query, ref, exclude, page }));
    } catch (error) {
      return c.json({ error: message(error) }, error instanceof CommitHistoryChanged ? 409 : 500);
    }
  });

  /** Branch names of a worktree's repo, for the branch picker of the commits tab. */
  app.get("/api/git/refs", async (c) => {
    const found = findWorktree(c.req.query("path"));
    if (!found) return unknownWorktree(c);
    return attempt(c, 500, () => listRefs(found.worktree.path));
  });

  /** Fully qualified refs the chosen clone can open in a new worktree. */
  app.get("/api/git/worktree-refs", async (c) => {
    const clone = findClone(c.req.query("path"));
    if (!clone) return unknownWorktree(c);
    return attempt(c, 500, async () => ({ refs: await worktreeRefs(clone.path) }));
  });

  /** Commit count of a worktree's HEAD and how far it is ahead of and behind the default branch. */
  app.get("/api/git/branch-stats", async (c) => {
    const found = findWorktree(c.req.query("path"));
    if (!found) return unknownWorktree(c);
    return attempt(c, 500, () => branchStats(found.worktree.path, knownDefault(found.repo)));
  });

  /**
   * A picture or rich text file of a worktree for a diff: with `sha`, before or after that commit changed it
   * (compared with `base` when given, for a range of commits); without, as in HEAD or on disk now.
   */
  app.get("/api/git/blob", async (c) => {
    const { path, sha, file = "", base } = c.req.query();
    const cwd = sha ? commitPath(path) : findWorktree(path)?.worktree.path;
    if (!cwd) return unknownWorktree(c);
    const side = sideOf(c.req.query("side"));
    if (!side) return c.json({ error: "side must be before or after" }, 400);
    return blob(c, file, Boolean(sha), () =>
      sha ? commitBlob(cwd, sha, file, side, base || undefined) : worktreeBlob(cwd, file, side),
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
    const { path, sha = "", file = "", base } = c.req.query();
    const cwd = commitPath(path);
    if (!cwd) return unknownWorktree(c);
    return attempt(c, 500, async () => ({
      patch: await commitFileDiff(cwd, sha, file, base || undefined),
    }));
  });

  /** Refresh even after a failure, since hooks can leave changes or a commit can precede a failed push. */
  const writeWorktree = <T>(path: string, scope: LocalScope, work: () => Promise<T>): Promise<T> =>
    withWorktree(path, async () => {
      try {
        return await work();
      } finally {
        // The board reports read failures separately from the result of the Git write.
        await board.refreshLocal([path], scope).catch(() => undefined);
      }
    });

  /** Create a parallel checkout in the clone's usual worktree location. */
  app.post("/api/git/worktree", async (c) => {
    const body = await readBody(c);
    const clone = findClone(body.path);
    if (!clone) return unknownWorktree(c);
    const { branch, startRef, headSha } = body;
    if (typeof branch !== "string" || !branch) return c.json({ error: "Choose a branch name." }, 400);
    const target = pullTarget(body.slug, body.number);
    let start: Parameters<typeof createWorktree>[2];
    if (target) {
      if (
        !clone.slug ||
        !sameRepo(board.snapshot.remote, clone.slug, target.slug) ||
        typeof headSha !== "string" ||
        !/^[a-f0-9]{40}$/.test(headSha)
      ) {
        return c.json({ error: "Choose a clone of this pull request's repository and reload the pull request." }, 400);
      }
      // the clone's own name, which its origin is checked against
      start = { ...target, slug: clone.slug, sha: headSha };
    } else {
      if (body.slug !== undefined || body.number !== undefined || (startRef !== null && typeof startRef !== "string")) {
        return c.json({ error: "Choose a local branch, starting ref, or pull request." }, 400);
      }
      start = startRef;
    }
    const fields = {
      type: "git.worktree" as const,
      summary: target ? `Created worktree for #${target.number} on ${branch}` : `Created worktree on ${branch}`,
      repo: repoName(clone),
      path: worktreeDir(clone.path, branch),
      branch,
      link: target ? { page: "pull" as const, ...target } : undefined,
    };
    return attempt(c, 500, () =>
      writeWorktree(clone.path, "layout", () => record(c, fields, () => createWorktree(clone.path, branch, start))),
    );
  });

  /** Use the clone's exact path since a GitHub repo may have several independent clones on the board. */
  const stashClone = (clone: unknown) => board.snapshot.local.find((repo) => repo.path === clone && !repo.error);

  app.get("/api/git/stash", async (c) => {
    const { clone, oid } = c.req.query();
    const repo = stashClone(clone);
    if (!repo || !isStashOid(oid)) return c.json({ error: "Choose a stash in a clone on the board" }, 400);
    return attempt(c, 500, () => previewStash(repo, oid));
  });

  app.get("/api/git/stash-diff", async (c) => {
    const { clone, oid, file, untracked } = c.req.query();
    const repo = stashClone(clone);
    if (!repo || !isStashOid(oid) || !file || file.includes("\0")) {
      return c.json({ error: "Choose a file in a stash on the board" }, 400);
    }
    return attempt(c, 500, () => stashFileDiff(repo.path, oid, file, untracked === "1"));
  });

  app.post("/api/git/stash-apply", async (c) => {
    const { clone, oid, path, head, branch } = await readBody(c);
    const repo = stashClone(clone);
    if (!repo || !isStashOid(oid) || !isStashOid(head) || (branch !== null && typeof branch !== "string")) {
      return c.json({ error: "Choose a stash and a previewed worktree on the board" }, 400);
    }
    const target = repo.worktrees.find((worktree) => worktree.path === path);
    if (!target) return c.json({ error: "Choose a worktree in the same clone as the stash" }, 400);

    return attempt(c, 500, async () => {
      const fields = {
        ...worktreeFields(repo, target),
        branch,
        type: "git.stash-apply" as const,
        summary: `Applied stash ${oid.slice(0, 12)}`,
        target: oid,
      };
      try {
        return await writeWorktree(target.path, "worktree", () =>
          record(c, fields, () => recoverStash(repo.path, oid, { path: target.path, head, branch })),
        );
      } catch (error) {
        // A failed Git apply is a completed attempt with an outcome to display, including partial changes.
        if (error instanceof StashApplyError) return error.result;
        throw error;
      }
    });
  });

  /**
   * Commit the chosen files, whole, and optionally push. With `pull` (a base and a title) a pushed
   * commit also opens a pull request, or finds the branch's open one, as `POST /api/pull/create`.
   */
  app.post("/api/git/commit", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    const { path } = found.worktree;
    const text = typeof body.message === "string" ? body.message : "";
    const slug = trackedSlug(found.repo.slug);
    let request: NewPull | null = null;
    if (body.pull != null) {
      const wanted = typeof body.pull === "object" ? (body.pull as Record<string, unknown>) : {};
      request = slug && body.push === true ? newPullOf(wanted, path, slug) : null;
      if (!request) {
        return c.json({ error: "A pull request needs a push, a repository on GitHub, a base branch and a title" }, 400);
      }
    }
    const fields = {
      type: "git.commit" as const,
      summary: `Committed "${headline(text)}"`,
      ...worktreeFields(found.repo, found.worktree),
    };
    let step: "commit" | "push" | "pull" = "commit";
    let localCommit: CommitCheckout | undefined;
    let created: CreatedPull | undefined;
    try {
      await writeWorktree(path, body.push === true ? "clone" : "worktree", () =>
        record(c, fields, async (known) => {
          if (request) {
            // a plain push to another upstream name could land on the base branch; the dialog handles those
            const status = parseStatus(await git(path, ["status", "--porcelain=v2", "--branch"]));
            if (status.upstream && status.upstream !== `origin/${status.branch}`) {
              throw new Refusal(`${status.branch} tracks ${status.upstream}; open its pull request from the dialog`);
            }
          }
          await commit(path, strings(body.files), text);
          if (body.push !== true) return;
          step = "push";
          const checkout = await Promise.all([
            git(path, ["rev-parse", "--verify", "HEAD"]),
            git(path, ["symbolic-ref", "-q", "HEAD"], { okCodes: [1] }),
          ]).catch(() => null);
          if (checkout) {
            const [head, branch] = checkout;
            localCommit = { head: head.trim(), branch: branch.trim().replace(/^refs\/heads\//, "") || null };
          }
          await push(path);
          known.summary += " and pushed";
          if (!request || !slug) return;
          step = "pull";
          // the message as committed, after any commit-msg hook rewrote it
          const [title = "", ...rest] = (await git(path, ["log", "-1", "--format=%B"])).trim().split("\n");
          const committed = { title: title.trim(), body: rest.join("\n").trim() };
          const pull = await createPull(cache, path, slug, { ...request, ...committed }, { reuseOpen: true });
          created = pull;
          known.summary += `, ${pull.existing ? "found" : "opened"} #${pull.number}`;
          known.target = `#${pull.number}`;
          known.link = { page: "pull", slug: pull.slug, number: pull.number };
        }),
      );
      if (created) void board.refreshRemote([created.slug], { inbox: true }).catch(() => undefined);
      return c.json({ ok: true, pull: created ?? null });
    } catch (error) {
      return c.json({ error: message(error), step, localCommit }, error instanceof Refusal ? 400 : 500);
    }
  });

  /** Run the pre-commit hooks on selected files and refresh any changes the hooks made. */
  app.post("/api/git/pre-commit", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    const { path } = found.worktree;
    const fields = {
      type: "git.pre-commit" as const,
      summary: "Ran pre-commit hooks",
      ...worktreeFields(found.repo, found.worktree),
    };
    return attempt(c, 500, () =>
      writeWorktree(path, "worktree", () =>
        record(c, fields, async (known) => {
          const result = await runPreCommit(path, strings(body.files));
          known.error = result.error;
          return result;
        }),
      ),
    );
  });

  /** A full commit sha: 40 hex digits, or 64 in a SHA-256 repo. */
  const fullSha = (value: unknown): value is string =>
    typeof value === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(value);

  /** An entry of "commit in several repos" with the types it needs, before it is checked further. */
  const wellFormed = (entry: unknown): entry is Record<string, unknown> & { path: string; files: unknown[] } => {
    const value = entry as Record<string, unknown> | null;
    return (
      typeof value === "object" &&
      value !== null &&
      typeof value.path === "string" &&
      Array.isArray(value.files) &&
      typeof value.message === "string" &&
      typeof value.push === "boolean" &&
      (value.commit == null || typeof value.commit === "string") &&
      (value.pull == null || typeof value.pull === "object")
    );
  };

  /**
   * "Commit in several repos": commit, push and open a pull request in each worktree in turn. The
   * answer is JSON lines, one MultiCommitOutcome per entry as soon as it is known; a problem with
   * one entry, or a failure in it, stops only that entry. A retry names the commit made before
   * (see commitPushPull). A worktree another batch is still working in is left alone. The
   * worktrees are refreshed together at the end.
   */
  app.post("/api/git/commit-many", async (c) => {
    const raw = (await readBody(c)).items;
    if (!Array.isArray(raw) || raw.length === 0 || !raw.every(wellFormed)) {
      return c.json({ error: "items must be a list of worktrees with files, a message and push" }, 400);
    }
    type Planned = { item: MultiCommitItem; slug: string | null; problem: MultiCommitOutcome["failed"] };
    const planned: Planned[] = [];
    for (const entry of raw) {
      const found = findWorktree(entry.path, false);
      const path = found?.worktree.path ?? entry.path;
      const slug = found ? trackedSlug(found.repo.slug) : null;
      const pull = entry.pull && slug ? newPullOf(entry.pull as Record<string, unknown>, path, slug) : null;
      const item: MultiCommitItem = {
        path,
        files: strings(entry.files),
        message: entry.message as string,
        push: entry.push as boolean,
        pull,
        commit: fullSha(entry.commit) ? entry.commit : null,
      };
      const problem = (step: "commit" | "pull", error: string) => ({ step, error });
      planned.push({
        item,
        slug,
        problem:
          !found || found.error
            ? problem("commit", found?.error ?? "path is not a worktree on the board")
            : planned.some((known) => known.item.path === path)
              ? problem("commit", "This worktree is named twice in the batch")
              : entry.commit != null && !fullSha(entry.commit)
                ? problem("commit", "commit must be a full commit sha")
                : entry.pull != null && !pull
                  ? problem("pull", "A pull request needs a repository on GitHub, a base branch and a title")
                  : null,
      });
    }
    // claimed now, so a second batch cannot start on one this batch has not reached yet
    const claimed = new Map<string, () => void>();
    for (const { item, problem } of planned) {
      if (problem?.step === "commit") continue;
      const release = claimWorktree(item.path);
      if (release) claimed.set(item.path, release);
    }
    const batch = newBatch("Commit in several repos");
    c.header("Content-Type", "application/x-ndjson");
    return stream(c, async (out) => {
      /** Repos where a pull request was opened or found, read from GitHub again at the end. */
      const pullSlugs: string[] = [];
      history.startBatch(batch, planned.length);
      try {
        // one at a time: worktrees of one repo share its refs and locks
        for (const { item, slug, problem } of planned) {
          let outcome: MultiCommitOutcome;
          const release = claimed.get(item.path);
          if (problem?.step === "commit") {
            outcome = { path: item.path, commit: item.commit, pushed: false, pull: null, failed: problem };
          } else if (!release) {
            const failed = { step: "commit" as const, error: WORKTREE_BUSY };
            outcome = { path: item.path, commit: item.commit, pushed: false, pull: null, failed };
          } else {
            const found = findWorktree(item.path, false);
            if (!found || found.error) {
              release();
              claimed.delete(item.path);
              const failed = { step: "commit" as const, error: found?.error ?? "path is not a worktree on the board" };
              outcome = { path: item.path, commit: item.commit, pushed: false, pull: null, failed };
              await out.writeln(JSON.stringify(outcome));
              continue;
            }
            const start = {
              type: "git.commit" as const,
              summary: `Committed "${headline(item.message)}"`,
              ...worktreeFields(found.repo, found.worktree),
              batch,
            };
            outcome = await record(c, start, async (fields) => {
              const result = await commitPushPull(cache, slug, item);
              if (result.pushed) fields.summary += " and pushed";
              if (result.pull) {
                fields.summary += `, #${result.pull.number}`;
                fields.target = `#${result.pull.number}`;
                fields.link = { page: "pull", slug: result.pull.slug, number: result.pull.number };
              }
              if (result.failed) fields.error = `${result.failed.step} failed: ${result.failed.error}`;
              // a pull request refused before the batch started fails the item once the rest is done
              else if (problem) fields.error = `${problem.step} failed: ${problem.error}`;
              return result;
            });
            // the commit and push went ahead; the pull request that could not be asked for is what failed
            if (problem && !outcome.failed) outcome.failed = problem;
            release();
            claimed.delete(item.path);
          }
          if (outcome.pull) pullSlugs.push(outcome.pull.slug);
          await out.writeln(JSON.stringify(outcome));
        }
      } finally {
        for (const release of claimed.values()) release();
        history.endBatch(batch);
      }
      // every outcome is sent; a failed refresh of the board only delays what it shows
      const paths = [
        ...new Set(planned.filter(({ problem }) => problem?.step !== "commit").map(({ item }) => item.path)),
      ];
      const pushed = planned.some(({ item }) => item.push);
      if (paths.length > 0) await board.refreshLocal(paths, pushed ? "clone" : "worktree").catch(() => undefined);
      if (pullSlugs.length > 0) void board.refreshRemote(pullSlugs, { inbox: true }).catch(() => undefined);
    });
  });

  /** The chosen changed files of a worktree with as many of their diffs as can be sent. */
  const chosenDiffs = async (path: string, names: string[]): Promise<CommitFile[]> => {
    const chosen = new Set(names);
    const changes = (await listChanges(path)).filter((change) => chosen.has(change.path));
    if (changes.length === 0) throw new Refusal("No files selected");
    // read diffs one by one until there is no room left to send them
    const files: CommitFile[] = [];
    let room = COMMIT_DIFF_BUDGET;
    for (const change of changes) {
      const patch = room > 0 ? await diffForChange(path, change) : null;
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
    const fields = {
      type: "ai.commit-review" as const,
      summary: `Review of changes to commit by ${provider.label}`,
      ...worktreeFields(found.repo, found.worktree),
    };
    return attempt(c, 502, () =>
      record(c, fields, async (known): Promise<CommitReview> => {
        const files = await chosenDiffs(path, strings(body.files));
        const answer = await provider.complete(REVIEW_INSTRUCTIONS, commitMaterial(files));
        const findings = parseFindings(answer, new Set(files.map((file) => file.path)));
        known.summary = `${fields.summary}: ${findings.length} ${findings.length === 1 ? "finding" : "findings"} in ${files.length} ${files.length === 1 ? "file" : "files"}`;
        return { findings, provider: provider.label };
      }),
    );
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
    const fields = {
      type: "ai.commit-explain" as const,
      summary: `Explanation of ${sha.slice(0, 7)} by ${provider.label}`,
      ...worktreeFields(found.repo, found.worktree),
      target: sha.slice(0, 7),
    };
    return attempt(c, 502, () =>
      record(c, fields, async (known) => {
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
          summary: await summarise(
            cache,
            commitExplainKey(sha),
            provider,
            EXPLAIN_COMMIT_INSTRUCTIONS,
            material,
            () => {
              known.summary = `${fields.summary}, shared with a request already running`;
            },
          ),
        };
      }),
    );
  });

  /** A commit message for the chosen files, written by the provider chosen for commit messages. */
  app.post("/api/git/commit-message", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    const provider = ai(commitChoice(board.config));
    if (!provider) return c.json({ error: "AI commit messages are turned off in the settings" }, 400);
    const { path } = found.worktree;
    const fields = {
      type: "ai.commit-message" as const,
      summary: `Commit message by ${provider.label}`,
      ...worktreeFields(found.repo, found.worktree),
    };
    return attempt(c, 502, () =>
      record(c, fields, async (known): Promise<CommitDraft> => {
        const files = await chosenDiffs(path, strings(body.files));
        const instructions = withUserInstructions(COMMIT_INSTRUCTIONS, board.config.commitInstructions);
        const message = parseCommitMessage(await provider.complete(instructions, commitMaterial(files)));
        if (!message.title) throw new Error(`${provider.label} did not answer with a commit message`);
        known.summary = `${fields.summary}: ${headline(message.title)}`;
        return { ...message, provider: provider.label };
      }),
    );
  });

  for (const name of ["push", "pull"] as const) {
    app.post(`/api/git/${name}`, async (c) => {
      const body = await readBody(c);
      const found = findWorktree(body.path);
      if (!found) return unknownWorktree(c);
      const retry = body.retry as Partial<CommitCheckout> | undefined;
      const expectedBranch = name === "pull" ? body.expectedBranch : undefined;
      if (expectedBranch !== undefined && (typeof expectedBranch !== "string" || !expectedBranch)) {
        return c.json({ error: "expectedBranch must be a branch name" }, 400);
      }
      const branch = expectedBranch ?? found.worktree.branch;
      const fields = {
        type: `git.${name}` as const,
        summary: `${name === "push" ? "Pushed" : "Pulled"} ${branch ?? "HEAD"}`,
        ...worktreeFields(found.repo, found.worktree),
        branch,
      };
      const path = found.worktree.path;
      return attempt(c, 500, () =>
        writeWorktree(path, "clone", () =>
          record(c, fields, async () => {
            if (name === "pull") {
              await pull(path, expectedBranch);
              return;
            }
            const pushedBranch = await push(path);
            if (!retry) return;
            if (retry.branch !== pushedBranch || !fullSha(retry.head)) return { ok: true, recovered: false };
            const recovered = await git(path, ["merge-base", "--is-ancestor", retry.head, "@{upstream}"]).then(
              () => true,
              () => false,
            );
            return { ok: true, recovered };
          }),
        ),
      );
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
    const create = body.create === true;
    const fields = {
      type: create ? ("git.branch" as const) : ("git.switch" as const),
      summary: create ? `Created branch ${branch} and switched to it` : `Switched to ${branch}`,
      ...worktreeFields(found.repo, found.worktree),
      branch,
    };
    const path = found.worktree.path;
    return attempt(c, 500, () =>
      writeWorktree(path, "worktree", () => record(c, fields, () => switchBranch(path, branch, create))),
    );
  });

  /**
   * Merge origin's `base` into the branch a worktree has checked out at `head`, a pull request's
   * head, leaving conflicts in the files for the editor and the commit to the user. Answers with
   * the files left unmerged.
   */
  app.post("/api/git/merge-base", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    if (typeof body.base !== "string" || !body.base) return c.json({ error: "base must be a branch name" }, 400);
    if (typeof body.head !== "string" || !/^[0-9a-f]{40}$/.test(body.head)) {
      return c.json({ error: "head must be a full commit id" }, 400);
    }
    const base = body.base;
    const head = body.head;
    const fields = {
      type: "git.merge" as const,
      summary: `Merged origin/${base} into ${found.worktree.branch ?? "HEAD"}`,
      ...worktreeFields(found.repo, found.worktree),
    };
    const path = found.worktree.path;
    return attempt(c, 500, () =>
      writeWorktree(path, "clone", () => record(c, fields, () => mergeBaseInto(path, base, head))),
    );
  });

  /**
   * Fast-forward a clone's default branch while no worktree has it checked out. The request names
   * the clone by its main path; the branch is the one the board shows for it.
   */
  app.post("/api/git/pull-default", async (c) => {
    const dir = (await readBody(c)).path;
    const repo = board.snapshot.local.find((candidate) => candidate.path === dir);
    if (!repo) return c.json({ error: "path is not a clone on the board" }, 400);
    if (repo.error) return c.json({ error: "The clone could not be read" }, 409);
    const branch = repo.idleDefault?.name;
    if (!branch) return c.json({ error: "The default branch is checked out or missing" }, 400);
    const fields = {
      type: "git.pull" as const,
      summary: `Pulled ${branch}`,
      ...worktreeFields(repo, null),
      branch,
    };
    return attempt(c, 500, async () => {
      try {
        await record(c, fields, () => pullBranch(repo.path, branch));
      } finally {
        // also after a refusal: the fetch moved the remote-tracking branch all the same
        await board.refreshLocal([repo.path], "clone");
      }
    });
  });

  /**
   * Whether a clone on the board has the commit `sha`, a full id: GitHub's tip of a branch the
   * clone does not have is news a fetch would bring.
   */
  app.get("/api/git/has-commit", async (c) => {
    const dir = c.req.query("path");
    const repo = board.snapshot.local.find((candidate) => candidate.path === dir);
    if (!repo) return c.json({ error: "path is not a clone on the board" }, 400);
    const sha = c.req.query("sha") ?? "";
    if (!/^[0-9a-f]{40}$/.test(sha)) return c.json({ error: "sha must be a full commit id" }, 400);
    return attempt(c, 500, async () => ({ known: await hasCommit(repo.path, sha) }));
  });

  /** Fetch all remotes of the repo that owns the given worktree. */
  app.post("/api/git/fetch", async (c) => {
    const found = findWorktree((await readBody(c)).path);
    if (!found) return unknownWorktree(c);
    const fields = {
      type: "git.fetch" as const,
      summary: `Fetched ${repoName(found.repo)}`,
      ...worktreeFields(found.repo, null),
    };
    return attempt(c, 500, async () => {
      await record(c, fields, () => fetchRepo(found.repo.path));
      await board.refreshLocal([found.repo.path], "clone");
    });
  });

  /** Resolve the current board or group scope, including changes made while a bulk run waits. */
  const syncScope = (name: unknown): LocalRepo[] => {
    const group = findGroup(board.config.groups, typeof name === "string" ? name : null);
    if (name != null && !group) throw new Refusal(`There is no repository group named ${String(name)}`);
    const hidden = new Set(board.config.hidden);
    const excluded = new Set(board.config.excluded);
    return board.snapshot.local.filter(
      (repo) => !excluded.has(repo.path) && !hidden.has(localKey(repo)) && (!group || inGroup(group, localKey(repo))),
    );
  };

  /** Preview the selectable targets in the current scope without contacting a remote. */
  app.post("/api/git/bulk/preview", async (c) => {
    const { action, group } = await readBody(c);
    if (action !== "fetch" && action !== "pull") return c.json({ error: "action must be fetch or pull" }, 400);
    return attempt(c, 500, () =>
      bulkSyncPreview(action, syncScope(group), (board.config.autoFetchMinutes ?? 5) * 60_000),
    );
  });

  /** Run the confirmed set and stream the outcome of every target. */
  app.post("/api/git/bulk", async (c) => {
    const { action, group, targets } = await readBody(c);
    if (action !== "fetch" && action !== "pull") return c.json({ error: "action must be fetch or pull" }, 400);
    let repos: LocalRepo[];
    let selection: Map<string, BulkSyncTarget[]>;
    try {
      repos = syncScope(group);
      selection = readSyncTargets(action, targets);
    } catch (error) {
      return c.json({ error: message(error) }, 400);
    }
    const refresh = repos.filter((repo) => selection.has(repo.path)).map((repo) => repo.path);
    const resolve = (target: BulkSyncTarget) => {
      const repo = syncScope(group).find((entry) => entry.path === target.clone);
      if (!repo) throw new Refusal("The selected clone is no longer in this scope");
      if (!repo.origin || repo.error) throw new Refusal("The selected clone is unreadable or has no origin");
      const worktree = repo.worktrees.find((entry) => entry.path === target.path);
      if (target.kind === "worktree" && !worktree) throw new Refusal("The selected worktree is no longer tracked");
      return { repo, worktree: target.kind === "worktree" ? (worktree ?? null) : null };
    };
    c.header("Content-Type", "application/x-ndjson");
    return stream(c, async (out) => {
      const total = [...selection.values()].reduce((sum, items) => sum + items.length, 0);
      await out.writeln(JSON.stringify({ total } satisfies BulkEvent));
      const batch = newBatch(action === "fetch" ? "Fetch selected" : "Pull selected");
      history.startBatch(batch, total);
      try {
        await bulk(
          selection,
          resolve,
          (target, repo, worktree, run) => {
            const write = () =>
              record(
                c,
                {
                  type: `git.${action}`,
                  summary: action === "fetch" ? `Fetched ${repoName(repo)}` : `Pulled ${target.branch}`,
                  ...worktreeFields(repo, worktree),
                  branch: target.branch,
                  batch,
                },
                run,
              );
            return withWorktree(repo.path, () =>
              target.path !== repo.path ? withWorktree(target.path, write) : write(),
            );
          },
          async (result) => {
            await out.writeln(JSON.stringify({ result } satisfies BulkEvent));
          },
        );
      } finally {
        history.endBatch(batch);
      }
      if (refresh.length) await board.refreshLocal(refresh, "clone").catch(() => undefined);
    });
  });

  /** The finished branches of one clone, asking GitHub only about a repo on the board. */
  const prunableOf = (repo: LocalRepo) => {
    const remote = repo.slug ? board.snapshot.remote[repo.slug.toLowerCase()] : undefined;
    const slug = remote?.slug;
    return pruneCandidates(
      repo,
      remote?.defaultBranch ?? null,
      slug
        ? {
            pullHeads: (shas, base) => mergedPullHeads(slug, shas, base),
            branches: () => listBranches(cache, slug),
          }
        : null,
    );
  };

  /**
   * Finished branches and their worktrees, for the prune dialog (ADR 0018): of the clones that own
   * the worktrees named by `path` (repeated for a row of several clones), or of every clone not
   * hidden when there is none.
   */
  app.get("/api/git/prune", async (c) => {
    const paths = c.req.queries("path") ?? [];
    let repos: LocalRepo[];
    if (paths.length > 0) {
      const found = paths.map((path) => findWorktree(path));
      if (found.some((entry) => !entry)) return unknownWorktree(c);
      repos = [...new Map(found.flatMap((entry) => (entry ? [[entry.repo.path, entry.repo]] : []))).values()];
    } else {
      const hidden = new Set(board.config.hidden);
      repos = board.snapshot.local.filter((repo) => !hidden.has(localKey(repo)));
    }
    return attempt(c, 500, async (): Promise<PruneList> => {
      const lists = await Promise.all(repos.map(prunableOf));
      return {
        candidates: lists.flatMap((list) => list.candidates),
        warnings: lists.flatMap((list) => list.warnings),
      };
    });
  });

  const isPruneRequest = (value: unknown): value is PruneRequest => {
    const item = value as Record<string, unknown> | null;
    return (
      typeof item === "object" &&
      item !== null &&
      typeof item.clone === "string" &&
      typeof item.branch === "string" &&
      typeof item.sha === "string"
    );
  };

  /**
   * Remove the chosen finished branches with their worktrees. Each is checked again first: it must
   * still be finished, at the commit the dialog showed, with nothing uncommitted in its worktree.
   * One failure never stops the rest. The answer is JSON lines (see BulkEvent), each branch's
   * outcome sent as soon as it is known so the dialog can show progress.
   */
  app.post("/api/git/prune", async (c) => {
    const body = await readBody(c);
    const items = (Array.isArray(body.items) ? body.items : []).filter(isPruneRequest);
    if (items.length === 0) return c.json({ error: "items must name the branches to prune" }, 400);
    const repos = board.snapshot.local.filter((repo) => items.some((item) => item.clone === repo.path));
    const batch = newBatch("Prune");
    c.header("Content-Type", "application/x-ndjson");
    return stream(c, async (out) => {
      const send = (event: BulkEvent) => out.writeln(JSON.stringify(event));
      const report = (item: PruneRequest, ok: boolean, text: string) =>
        void send({ result: { path: item.clone, name: item.branch, ok, message: text } });
      await send({ total: items.length });
      history.startBatch(batch, items.length);
      for (const item of items) {
        if (!repos.some((repo) => repo.path === item.clone)) report(item, false, "Not a clone on the board");
      }
      try {
        await Promise.all(
          repos.map(async (repo) => {
            const mine = items.filter((entry) => entry.clone === repo.path);
            let listed: Awaited<ReturnType<typeof prunableOf>>;
            try {
              listed = await prunableOf(repo);
            } catch (error) {
              for (const item of mine) report(item, false, message(error));
              return;
            }
            const { candidates, unchecked } = listed;
            // one at a time per clone: removals share its refs and worktree list
            for (const item of mine) {
              const candidate = candidates.find((entry) => entry.branch === item.branch);
              const fields = {
                type: "git.prune" as const,
                summary: `Pruned ${item.branch}`,
                repo: repoName(repo),
                branch: item.branch,
                path: candidate?.worktree ?? repo.path,
                target: item.sha.slice(0, 7),
                batch,
              };
              try {
                const done = await record(c, fields, async () => {
                  // a branch left out because GitHub could not be asked is reported with that reason
                  if (!candidate) {
                    throw new Error(unchecked ?? "Not finished any more, or checked out in the main clone");
                  }
                  if (candidate.sha !== item.sha) throw new Error(`${item.branch} has moved since it was listed`);
                  const prune = () => pruneBranch(repo.path, candidate.branch, candidate.sha, candidate.worktree);
                  return candidate.worktree ? withWorktree(candidate.worktree, prune) : prune();
                });
                report(item, true, done);
              } catch (error) {
                report(item, false, message(error));
              }
            }
          }),
        );
      } finally {
        history.endBatch(batch);
        // a removed worktree changes the clone's layout
        await board
          .refreshLocal(
            repos.map((repo) => repo.path),
            "layout",
          )
          .catch(() => undefined);
      }
    });
  });

  /**
   * Open a worktree in the file manager or the editor or terminal chosen in the settings. The editor can also be given
   * `files` of the worktree to open, such as the ones a pull request conflicts on.
   */
  app.post("/api/open", async (c) => {
    const body = await readBody(c);
    const found = findWorktree(body.path);
    if (!found) return unknownWorktree(c);
    if (body.target !== "editor" && body.target !== "terminal" && body.target !== "file manager") {
      return c.json({ error: "target must be editor, terminal or file manager" }, 400);
    }
    if (body.target === "file manager") return attempt(c, 500, () => openFileManager(found.worktree.path));
    const files = Array.isArray(body.files) ? body.files.filter((file) => typeof file === "string") : [];
    if (body.target === "editor" && files.length > 0) {
      return attempt(c, 500, () => openWithFiles(found.worktree.path, files, board.config.editor));
    }
    const choice = body.target === "editor" ? board.config.editor : board.config.terminal;
    return attempt(c, 500, () => openIn(found.worktree.path, choice));
  });
}
