/**
 * HTTP API. Every write is a fixed operation on a worktree or a GitHub repo that is already on
 * the board; no route runs a command or touches a path or repo taken on trust from a request.
 */

import { type Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { stream, streamSSE } from "hono/streaming";
import { commitChoice } from "../shared/ai.ts";
import { buildRows, localKey } from "../shared/board.ts";
import { ALL_BRANCHES, isEmptyQuery, parseCommitQuery } from "../shared/commitSearch.ts";
import { blobType } from "../shared/files.ts";
import { isAttachmentUrl } from "../shared/markdown.ts";
import type {
  Activity,
  AiChoice,
  BulkEvent,
  CommitDraft,
  CommitReview,
  Config,
  Device,
  IssueFilters,
  LocalRepo,
  MergeMethod,
  RemoteStatus,
  RunAction,
  Session,
  StartedWork,
  Summary,
  WorktreeState,
} from "../shared/types.ts";
import { APP_NAME, LOGIN_FILTER, MAX_COMMITS, type RepoCommitMatches, SCOPE_QUALIFIER } from "../shared/types.ts";
import { allMyCommits, byDate, myGitHubActivity, standupMaterial, validRange } from "./activity.ts";
import { type AiProvider, aiProvider, aiStatus } from "./ai.ts";
import type { Board } from "./board.ts";
import type { CiProvider } from "./ci.ts";
import {
  commitBlob,
  commitDetail,
  commitFileDiff,
  listCommits,
  listRefs,
  MissingFile,
  rangeMessages,
} from "./commits.ts";
import type { Cache } from "./config.ts";
import { isRecord, isSlug, normaliseConfig } from "./config.ts";
import { forgottenWork } from "./forgotten.ts";
import {
  bulk,
  bulkSize,
  checkoutPull,
  commit,
  fetchRepo,
  fileDiff,
  listChanges,
  openAtLine,
  openIn,
  pull,
  push,
  startBranch,
  switchBranch,
  worktreeBlob,
} from "./gitActions.ts";
import {
  attachmentLocation,
  commitInfo,
  createIssue,
  issueOptions,
  listBranches,
  listMentions,
  searchIssues,
} from "./github.ts";
import {
  changeAssignees,
  changeLabels,
  closeIssue,
  commentOnIssue,
  EditConflict,
  editIssue,
  fetchIssue,
  linkBranch,
  reopenIssue,
} from "./issues.ts";
import { createPull, planPull, pullDraftMaterial } from "./newPull.ts";
import { commentOnPull, fetchPull, mergePull, pullBlob, reviewPull } from "./pulls.ts";
import { releaseTrain } from "./releases.ts";
import { DEVICE_COOKIE, deviceName, lanUrls, type Remote } from "./remote.ts";
import {
  CHANGELOG_INSTRUCTIONS,
  COMMIT_DIFF_BUDGET,
  COMMIT_INSTRUCTIONS,
  type CommitFile,
  commitExplainKey,
  commitMaterial,
  EXPLAIN_COMMIT_INSTRUCTIONS,
  explainMaterial,
  MAX_FAILED_JOBS,
  PULL_DRAFT_INSTRUCTIONS,
  PULL_INSTRUCTIONS,
  parseCommitMessage,
  parseFindings,
  pullMaterial,
  REVIEW_INSTRUCTIONS,
  RUN_INSTRUCTIONS,
  runMaterial,
  STANDUP_INSTRUCTIONS,
  stepMaterial,
  summarise,
  summaryKey,
  withUserInstructions,
} from "./summaries.ts";
import { tailscaleServe, tailscaleStatus, tailscaleUnserve } from "./tailscale.ts";
import { jobReport, runReports } from "./testview.ts";

/**
 * `local` is set by the listener on loopback and by nothing else, so a request is trusted because
 * of the port it came in on, never because of a header. `plain` is set by the listener for remote
 * devices when the connection came straight from the network, unencrypted, and not through
 * Tailscale Serve: such a request may read but not change anything, since its token can be overheard.
 */
export type AppEnv = { Bindings: { local?: boolean; plain?: boolean }; Variables: { device?: Device } };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Commits per repo in a search across every repo. */
const SEARCH_PER_REPO = 5;
const MERGE_METHODS: readonly MergeMethod[] = ["merge", "squash", "rebase"];

/** True for a Host header that names this machine. */
function isLocalHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    return LOCAL_HOSTS.has(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

/** The host and port of an Origin header, or null when it is not an address. */
function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

async function readBody(c: Context): Promise<Record<string, unknown>> {
  const value: unknown = await c.req.json().catch(() => null);
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/**
 * Build the API. Requests from this machine are served as they are; requests that come in on the
 * port for remote devices need the token of a paired device. Both kinds are checked so that other
 * web pages cannot call in. `ai` picks the summary provider for the current settings; tests pass
 * their own.
 */
export function createApp(
  board: Board,
  cache: Cache,
  ci: CiProvider,
  remote: Remote,
  ai: (choice: AiChoice) => AiProvider | null = aiProvider,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  /** The worktree a request names, if the board knows it. Requests never reach any other folder. */
  const findWorktree = (dir: unknown): { repo: LocalRepo; worktree: WorktreeState } | null => {
    for (const repo of board.snapshot.local) {
      const worktree = repo.worktrees.find((candidate) => candidate.path === dir);
      if (worktree) return { repo, worktree };
    }
    return null;
  };

  /** A repo's slug as GitHub spells it, if the repo is on the board. Requests never reach any other repo. */
  const trackedSlug = (slug: unknown): string | null =>
    isSlug(slug) ? (board.snapshot.remote[slug.toLowerCase()]?.slug ?? null) : null;

  const unknownWorktree = (c: Context) => c.json({ error: "path is not a worktree on the board" }, 400);
  const unknownRepo = (c: Context) => c.json({ error: "slug is not a repository on the board" }, 400);

  /** Answer with the action's result, or with its error under the given status. */
  const attempt = async (c: Context, status: 500 | 502, action: () => Promise<unknown>) => {
    try {
      return c.json((await action()) ?? { ok: true });
    } catch (error) {
      return c.json({ error: message(error) }, status);
    }
  };

  /**
   * Answer with the bytes of a picture or a rich text file, or 404 when the file does not exist on
   * that side. An SVG opened on its own cannot run scripts or load anything.
   */
  const blob = async (c: Context, file: string, immutable: boolean, read: () => Promise<Buffer>) => {
    try {
      const bytes = await read();
      return c.body(new Uint8Array(bytes), 200, {
        "Content-Type": blobType(file) ?? "application/octet-stream",
        "Cache-Control": immutable ? "private, max-age=86400" : "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      });
    } catch (error) {
      return c.json({ error: message(error) }, error instanceof MissingFile ? 404 : 500);
    }
  };
  const sideOf = (value: unknown): "before" | "after" | null =>
    value === "before" || value === "after" ? value : null;

  app.use("/api/*", async (c, next) => {
    const host = c.req.header("host");
    const origin = c.req.header("origin");
    const local = c.env?.local === true;
    // On the local port the Host must be loopback, which blocks DNS rebinding.
    if (local && !isLocalHost(host)) return c.json({ error: "Only local requests are allowed" }, 403);
    // Only this app's own pages may call. A page served from anywhere else, another port of this
    // machine included, has another Origin, and a browser that says where a request comes from
    // (Sec-Fetch-Site) says "same-origin", or "none" for an address the user typed. The device
    // cookie is SameSite=Strict as well.
    const site = c.req.header("sec-fetch-site");
    if ((site && site !== "same-origin" && site !== "none") || (origin && hostOf(origin) !== host)) {
      return c.json({ error: "Cross-site requests are not allowed" }, 403);
    }
    // A change must be sent as JSON, which a browser lets no other page send without asking first.
    const changes = c.req.method !== "GET" && c.req.method !== "HEAD";
    if (changes && !/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? "")) {
      return c.json({ error: "The body must be sent as application/json" }, 415);
    }
    if (local) return next();
    // A remote device.
    if (c.req.path === "/api/session" || c.req.path === "/api/pair") return next();
    const device = remote.verify(getCookie(c, DEVICE_COOKIE));
    if (!device) return c.json({ error: "This device is not paired" }, 401);
    if (c.req.path === "/api/remote" || c.req.path.startsWith("/api/remote/")) {
      return c.json({ error: "Remote access is managed on the computer that runs the server" }, 403);
    }
    if (changes && c.env?.plain === true) {
      return c.json(
        { error: "This connection is not encrypted, so it can only read. Use Tailscale to make changes." },
        403,
      );
    }
    c.set("device", device);
    await next();
  });

  /**
   * For the tray app (ADR 0015): tells a redpaw server on the port apart from another program, and
   * whether remote access is on, for its status line.
   */
  app.get("/api/health", (c) => c.json({ app: APP_NAME, remote: remote.lan || remote.tailscale }));

  // ---- remote access ----

  /** Tells the web app whether to show the board or the pairing screen. */
  app.get("/api/session", (c) => {
    const local = c.env?.local === true;
    const session: Session = {
      local,
      paired: !local && remote.verify(getCookie(c, DEVICE_COOKIE)) !== null,
      readOnly: c.env?.plain === true,
    };
    return c.json(session);
  });

  /** Trade a one-time pairing code for a device token, kept in a cookie scripts cannot read. */
  app.post("/api/pair", async (c) => {
    const { code } = await readBody(c);
    const token = typeof code === "string" ? remote.pair(code, deviceName(c.req.header("user-agent") ?? "")) : null;
    if (!token) {
      return c.json({ error: "This pairing code is not valid any more. Make a new one on your computer." }, 400);
    }
    setCookie(c, DEVICE_COOKIE, token, {
      path: "/",
      httpOnly: true,
      sameSite: "Strict",
      maxAge: 400 * 86_400, // the longest browsers keep a cookie
      secure: c.req.header("x-forwarded-proto") === "https", // set by Tailscale Serve; the LAN is plain HTTP
    });
    return c.json({ ok: true });
  });

  app.get("/api/remote", async (c) => {
    const status: RemoteStatus = {
      lan: remote.lan,
      lanUrls: lanUrls(remote.port),
      tailscale: await tailscaleStatus(remote.port),
      doorError: remote.doorError,
      devices: remote.devices,
    };
    return c.json(status);
  });

  app.post("/api/remote/lan", async (c) => {
    remote.setAccess({ lan: (await readBody(c)).on === true });
    return c.json({ ok: true });
  });

  /** Turn Tailscale Serve on or off for the port remote devices use. */
  app.post("/api/remote/tailscale", async (c) => {
    const on = (await readBody(c)).on === true;
    return attempt(c, 500, async () => {
      if (!on) {
        remote.setAccess({ tailscale: false }); // first, so the door closes whatever Tailscale answers
        // Serve is left alone only when port 443 is known to serve something else by now. When
        // Tailscale cannot say, it is taken down: better than staying reachable while shown as off.
        if (!(await tailscaleStatus(remote.port)).busy) await tailscaleUnserve();
        return;
      }
      const status = await tailscaleStatus(remote.port);
      if (status.busy) throw new Error("Tailscale Serve already uses port 443 on this machine for something else");
      remote.setAccess({ tailscale: true }); // opens the port Serve forwards to
      try {
        await tailscaleServe(remote.port);
      } catch (error) {
        remote.setAccess({ tailscale: false });
        throw error;
      }
    });
  });

  app.post("/api/remote/pairing", (c) => c.json(remote.startPairing()));

  app.post("/api/remote/revoke", async (c) => {
    const { id } = await readBody(c);
    if (typeof id === "string") remote.revoke(id);
    return c.json({ ok: true });
  });

  // ---- board ----

  /** Open event streams, told when the settings change. */
  const configWatchers = new Set<(config: Config) => void>();

  app.get("/api/snapshot", (c) => c.json(board.snapshot));

  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      const device = c.get("device");
      let unwatch: (() => void) | undefined;
      // watched before the first write: a browser that leaves during it would otherwise never be noticed
      const closed = new Promise<void>((resolve) => {
        stream.onAbort(resolve);
        // a revoked device stops getting updates at once, not when it next reconnects
        if (device) unwatch = remote.onChange(() => !remote.has(device.id) && resolve());
      });
      // subscribed before the snapshot is sent, so no update falls between the two
      const unsubscribe = board.subscribe((patch) => {
        void stream.writeSSE({ event: "patch", data: JSON.stringify(patch) });
      });
      const sendConfig = (config: Config) => void stream.writeSSE({ event: "config", data: JSON.stringify(config) });
      configWatchers.add(sendConfig);
      try {
        await stream.writeSSE({ event: "snapshot", data: JSON.stringify(board.snapshot) });
        // also on every reconnect, so a page that slept never keeps settings older than the server's
        sendConfig(board.config);
        await closed;
      } finally {
        unwatch?.();
        unsubscribe();
        configWatchers.delete(sendConfig);
      }
    }),
  );

  app.get("/api/config", (c) => c.json(board.config));

  /**
   * Change the settings the body names and keep the rest, so a page with an old copy of the
   * settings cannot undo what was changed elsewhere since. Every open page hears the result.
   */
  app.put("/api/config", async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: "The body must be a JSON object" }, 400);
    const config = normaliseConfig({ ...board.config, ...body });
    board.setConfig(config);
    for (const watcher of configWatchers) watcher(config);
    return c.json(config);
  });

  app.post("/api/refresh", async (c) => {
    await board.refresh();
    return c.json({ ok: true });
  });

  // ---- local git ----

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

  /** The user's commits, pull requests, reviews and issues between two dates, newest first. */
  const activity = async (from: string, to: string): Promise<Activity> => {
    const viewer = board.snapshot.viewer;
    const problems = viewer ? [] : ["GitHub: not signed in, so only local commits are shown"];
    const [commits, github] = await Promise.all([
      allMyCommits(board.snapshot.local, from, to),
      viewer
        ? myGitHubActivity(cache, viewer, from, to).catch((error: unknown) => {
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

  /** A standup written by the summary provider from the activity between two dates. */
  app.post("/api/activity/standup", async (c) => {
    const body = await readBody(c);
    if (!validRange(body.from, body.to)) return badRange(c);
    const provider = ai(board.config.summaryAi);
    if (!provider) return c.json({ error: "AI summaries are turned off in the settings" }, 400);
    const [from, to] = [body.from as string, body.to as string];
    return attempt(c, 502, async () => {
      const { items } = await activity(from, to);
      if (items.length === 0) throw new Error("There is no activity to write about");
      const instructions = withUserInstructions(STANDUP_INSTRUCTIONS, board.config.writingInstructions);
      const summary = await provider.complete(instructions, standupMaterial(items, from, to));
      return { summary: summary.trim(), provider: provider.label };
    });
  });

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
      const results = await Promise.allSettled(clones.map((row) => fetchRepo(row.local?.path ?? "")));
      await board.refreshLocal(
        clones.map((row) => row.local?.path ?? ""),
        "clone",
      );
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

  /** Forgotten work in every clone on the board that is not hidden, of the kinds chosen in the settings. */
  app.get("/api/forgotten", async (c) => {
    const { forgottenDays, forgottenKinds } = board.config;
    const kinds = new Set(forgottenKinds);
    const hidden = new Set(board.config.hidden);
    const shown = board.snapshot.local.filter((repo) => !hidden.has(localKey(repo)));
    const repos = await Promise.all(shown.map((repo) => forgottenWork(repo, forgottenDays, kinds).catch(() => null)));
    return c.json(repos.filter((repo) => repo !== null));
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

  const fullSha = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);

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

  // ---- CI ----

  /** Workflows and branches of one repo, for the pin picker. */
  app.get("/api/workflows", async (c) => {
    const slug = c.req.query("slug");
    if (!isSlug(slug)) return c.json({ error: "slug must be owner/name" }, 400);
    return attempt(c, 502, async () => {
      const [workflows, branches] = await Promise.all([ci.listWorkflows(slug), listBranches(cache, slug)]);
      return { workflows, branches };
    });
  });

  /** Check state and pull requests of commits of a repo on the board, by full sha (comma separated). */
  app.get("/api/commit-info", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c);
    const shas = (c.req.query("shas") ?? "").split(",").filter(Boolean);
    if (shas.length > MAX_COMMITS || shas.some((sha) => !/^[0-9a-f]{40}$/.test(sha))) {
      return c.json({ error: `shas must be up to ${MAX_COMMITS} full commit shas` }, 400);
    }
    return attempt(c, 502, () => commitInfo(slug, shas));
  });

  /** Recent runs of every workflow of a repo on the board, for its page. */
  app.get("/api/runs", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c);
    return attempt(c, 502, () => ci.listRepoRuns(slug));
  });

  const runActions: Record<RunAction, (slug: string, runId: number) => Promise<void>> = {
    rerun: (slug, runId) => ci.rerun(slug, runId, false),
    "rerun-failed": (slug, runId) => ci.rerun(slug, runId, true),
    cancel: (slug, runId) => ci.cancel(slug, runId),
  };
  for (const [name, run] of Object.entries(runActions)) {
    app.post(`/api/runs/${name}`, async (c) => {
      const body = await readBody(c);
      const slug = trackedSlug(body.slug);
      if (!slug) return unknownRepo(c);
      const runId = body.runId;
      if (typeof runId !== "number" || !Number.isSafeInteger(runId)) {
        return c.json({ error: "runId must be a number" }, 400);
      }
      return attempt(c, 502, async () => {
        await run(slug, runId);
        await board.run("pins");
      });
    });
  }

  // ---- test view ----

  /** A repo on the board and a positive number, the shape of every run and job request. */
  const numbered = (slug: unknown, id: unknown): { slug: string; id: number } | null => {
    const tracked = trackedSlug(slug);
    const parsed = typeof id === "string" ? Number(id) : id;
    if (!tracked || typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed <= 0) return null;
    return { slug: tracked, id: parsed };
  };
  const unknownNumbered = (c: Context) =>
    c.json({ error: "slug must be a repository on the board and the id a number" }, 400);

  /** One run with its jobs and steps. */
  app.get("/api/run", async (c) => {
    const target = numbered(c.req.query("slug"), c.req.query("runId"));
    if (!target) return unknownNumbered(c);
    return attempt(c, 502, () => ci.getRun(target.slug, target.id));
  });

  /** Test results from the report files of a finished run. */
  app.get("/api/run/reports", async (c) => {
    const target = numbered(c.req.query("slug"), c.req.query("runId"));
    const tries = Number(c.req.query("attempt"));
    if (!target || !Number.isSafeInteger(tries) || tries <= 0) return unknownNumbered(c);
    return attempt(c, 502, () => runReports(ci, cache, target.slug, target.id, tries));
  });

  /** Log tail, annotations and parsed test results of one job. */
  app.get("/api/job", async (c) => {
    const target = numbered(c.req.query("slug"), c.req.query("jobId"));
    if (!target) return unknownNumbered(c);
    return attempt(c, 502, () => jobReport(ci, cache, target.slug, target.id));
  });

  // ---- AI summaries ----

  app.get("/api/ai", (c) => attempt(c, 500, aiStatus));

  /** The summary made earlier from the given commit, run attempt or job step, if any. Never calls a provider. */
  app.get("/api/summary", (c) => {
    const kind = c.req.query("kind");
    const slug = trackedSlug(c.req.query("slug"));
    const ref = c.req.query("ref") ?? "";
    if ((kind !== "pull" && kind !== "run" && kind !== "step") || !slug || !/^[\w:.-]{1,80}$/.test(ref)) {
      return c.json({ error: "kind, slug and ref are required" }, 400);
    }
    return c.json({ summary: cache.get<Summary>(summaryKey(kind, slug, ref)) });
  });

  /**
   * Write a summary of a pull request, a failed run, or one failed step of a job (`id` the job,
   * `step` its number) with the provider from the settings.
   */
  app.post("/api/summary", async (c) => {
    const body = await readBody(c);
    const target = numbered(body.slug, body.id);
    if (!target || (body.kind !== "pull" && body.kind !== "run" && body.kind !== "step")) return unknownNumbered(c);
    const step = body.step;
    if (body.kind === "step" && !(typeof step === "number" && Number.isInteger(step) && step > 0)) {
      return c.json({ error: "step must be the number of a step" }, 400);
    }
    const provider = ai(board.config.summaryAi);
    if (!provider) return c.json({ error: "AI summaries are turned off in the settings" }, 400);
    const { slug, id } = target;
    const pullInstructions = withUserInstructions(PULL_INSTRUCTIONS, board.config.pullInstructions);
    const runInstructions = withUserInstructions(RUN_INSTRUCTIONS, board.config.runInstructions);
    return attempt(c, 502, async () => {
      if (body.kind === "pull") {
        const pull = await fetchPull(slug, id);
        const key = summaryKey("pull", slug, pull.headSha);
        return { summary: await summarise(cache, key, provider, pullInstructions, pullMaterial(pull)) };
      }
      if (body.kind === "step") {
        const report = await jobReport(ci, cache, slug, id);
        if (report.job.status !== "completed") throw new Error("This job is still running");
        if (!report.job.steps.some((entry) => entry.number === step)) throw new Error("This job has no such step");
        const key = summaryKey("step", slug, `${id}:${step}`);
        const material = stepMaterial(report, step as number);
        return { summary: await summarise(cache, key, provider, runInstructions, material) };
      }
      const run = await ci.getRun(slug, id);
      const failed = run.jobs.filter((job) => job.conclusion === "failure").slice(0, MAX_FAILED_JOBS);
      if (failed.length === 0) throw new Error("This run has no failed jobs to explain");
      const reports = await Promise.all(failed.map((job) => jobReport(ci, cache, slug, job.id)));
      const key = summaryKey("run", slug, `${id}:${run.attempt}`);
      return { summary: await summarise(cache, key, provider, runInstructions, runMaterial(run, reports)) };
    });
  });

  // ---- issues ----

  /** Labels and assignable people of one repo, for the new-issue dialog. */
  app.get("/api/issue-options", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c);
    return attempt(c, 502, () => issueOptions(cache, slug));
  });

  /**
   * A page of the issue browser: issues of the given repos (`repo`, repeated) matching the filters,
   * from GitHub search.
   */
  app.get("/api/issues/search", async (c) => {
    const slugs = (c.req.queries("repo") ?? []).map(trackedSlug);
    if (slugs.length === 0 || slugs.some((slug) => slug === null)) return unknownRepo(c);
    const state = c.req.query("state") ?? "open";
    if (state !== "open" && state !== "closed" && state !== "all") {
      return c.json({ error: "state must be open, closed or all" }, 400);
    }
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
    const filters: IssueFilters = {
      repos: slugs as string[],
      state,
      text,
      label: c.req.query("label") ?? "",
      assignee,
      author,
    };
    return attempt(c, 502, () => searchIssues(filters, page));
  });

  /** Recently updated issues and pull requests of a repo, for the "#" list of a text box. */
  app.get("/api/mentions", async (c) => {
    const slug = trackedSlug(c.req.query("slug"));
    if (!slug) return unknownRepo(c);
    return attempt(c, 502, () => listMentions(cache, slug));
  });

  app.post("/api/issues", async (c) => {
    const body = await readBody(c);
    const slug = trackedSlug(body.slug);
    if (!slug) return unknownRepo(c);
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) return c.json({ error: "The issue needs a title" }, 400);
    return attempt(c, 502, async () => {
      const created = await createIssue({
        slug,
        title,
        body: typeof body.body === "string" ? body.body : "",
        labels: strings(body.labels),
        assignees: strings(body.assignees),
      });
      void board.run("remote").catch(() => undefined);
      return created;
    });
  });

  // ---- new pull requests (ADR 0013) ----

  /** A worktree on the board whose repo is on GitHub and on the board, for opening a pull request. */
  const pullSource = (dir: unknown): { path: string; slug: string } | null => {
    const found = findWorktree(dir);
    const slug = trackedSlug(found?.repo.slug);
    return found && slug ? { path: found.worktree.path, slug } : null;
  };
  const unknownSource = (c: Context) =>
    c.json({ error: "path must be a worktree on the board of a repository on GitHub" }, 400);
  const wanted = (target: unknown, base: unknown) => ({
    target: typeof target === "string" && target ? target : undefined,
    base: typeof base === "string" && base ? base : undefined,
  });

  /** What a pull request from a worktree's branch would contain, with its warnings. */
  app.get("/api/pull/plan", async (c) => {
    const source = pullSource(c.req.query("path"));
    if (!source) return unknownSource(c);
    const { target, base } = c.req.query();
    return attempt(c, 502, () => planPull(cache, source.path, source.slug, wanted(target, base)));
  });

  /** A title and description for a new pull request, written by the summary provider. */
  app.post("/api/pull/draft", async (c) => {
    const body = await readBody(c);
    const source = pullSource(body.path);
    if (!source) return unknownSource(c);
    const provider = ai(board.config.summaryAi);
    if (!provider) return c.json({ error: "AI summaries are turned off in the settings" }, 400);
    return attempt(c, 502, async () => {
      const plan = await planPull(cache, source.path, source.slug, wanted(body.target, body.base));
      const material = await pullDraftMaterial(source.path, plan);
      const instructions = withUserInstructions(PULL_DRAFT_INSTRUCTIONS, board.config.pullInstructions);
      const draft = parseCommitMessage(await provider.complete(instructions, material));
      if (!draft.title) throw new Error(`${provider.label} did not answer with a title`);
      return { ...draft, provider: provider.label };
    });
  });

  /** Push the worktree's branch if needed and open a pull request from it. */
  app.post("/api/pull/create", async (c) => {
    const body = await readBody(c);
    const source = pullSource(body.path);
    if (!source) return unknownSource(c);
    const { target, base } = wanted(body.target, body.base);
    if (!base || typeof body.title !== "string" || !body.title.trim()) {
      return c.json({ error: "A base branch and a title are needed" }, 400);
    }
    return attempt(c, 502, async () => {
      const created = await createPull(cache, source.path, source.slug, {
        path: source.path,
        target: target ?? source.slug,
        base,
        title: body.title as string,
        body: typeof body.body === "string" ? body.body : "",
        draft: body.draft === true,
        reviewers: strings(body.reviewers),
        labels: strings(body.labels),
        assignees: strings(body.assignees),
      });
      void board.refreshLocal([source.path], "clone").catch(() => undefined);
      void board.run("remote").catch(() => undefined);
      return created;
    });
  });

  // ---- pull requests ----

  const pullTarget = (slug: unknown, number: unknown): { slug: string; number: number } | null => {
    const tracked = trackedSlug(slug);
    const parsed = typeof number === "string" ? Number(number) : number;
    if (!tracked || typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed <= 0) return null;
    return { slug: tracked, number: parsed };
  };
  const unknownPull = (c: Context) =>
    c.json({ error: "slug must be a repository on the board and number a pull request number" }, 400);

  app.get("/api/pull", async (c) => {
    const target = pullTarget(c.req.query("slug"), c.req.query("number"));
    if (!target) return unknownPull(c);
    return attempt(c, 502, () => fetchPull(target.slug, target.number));
  });

  // Pictures uploaded to GitHub need a login in private repos. The browser has none, so it asks
  // here and is sent on to the signed address GitHub gives the token. Only upload addresses pass.
  app.get("/api/image", async (c) => {
    const url = c.req.query("url");
    if (!isAttachmentUrl(url)) return c.json({ error: "url must be a file uploaded to GitHub" }, 400);
    try {
      const location = await attachmentLocation(url);
      return location ? c.redirect(location, 302) : c.json({ error: "GitHub did not return the file" }, 404);
    } catch (error) {
      return c.json({ error: message(error) }, 502);
    }
  });

  /** A picture or rich text file a pull request changed, before or after, for a diff. */
  app.get("/api/pull/blob", async (c) => {
    const target = pullTarget(c.req.query("slug"), c.req.query("number"));
    if (!target) return unknownPull(c);
    const side = sideOf(c.req.query("side"));
    if (!side) return c.json({ error: "side must be before or after" }, 400);
    const { file = "", from, head } = c.req.query();
    // kept by the browser only when the address names the head it was read at
    const known = head !== undefined && /^[0-9a-f]{40}$/.test(head) ? head : null;
    return blob(c, side === "before" && from ? from : file, known !== null, () =>
      pullBlob(target.slug, target.number, file, from || null, side, known),
    );
  });

  type PullBody = Record<string, unknown>;
  const pullActions: Record<string, (slug: string, number: number, body: PullBody) => Promise<void>> = {
    comment: (slug, number, body) => {
      const text = typeof body.body === "string" ? body.body.trim() : "";
      if (!text) throw new Error("The comment is empty");
      return commentOnPull(slug, number, text);
    },
    approve: (slug, number, body) =>
      reviewPull(slug, number, "APPROVE", typeof body.body === "string" ? body.body : ""),
    "request-changes": (slug, number, body) => {
      const text = typeof body.body === "string" ? body.body.trim() : "";
      if (!text) throw new Error("Say what should change");
      return reviewPull(slug, number, "REQUEST_CHANGES", text);
    },
    merge: (slug, number, body) => {
      const method = MERGE_METHODS.find((candidate) => candidate === body.method);
      if (!method) throw new Error("method must be merge, squash or rebase");
      if (typeof body.headSha !== "string" || !body.headSha) throw new Error("headSha is missing");
      return mergePull(slug, number, method, body.headSha);
    },
    checkout: async (slug, number) => {
      const clone = board.snapshot.local.find((repo) => repo.slug?.toLowerCase() === slug.toLowerCase());
      if (!clone) throw new Error("This repository has no clone on this machine");
      await checkoutPull(clone.path, number);
      await board.refreshLocal([clone.path], "layout");
    },
  };
  for (const [name, run] of Object.entries(pullActions)) {
    app.post(`/api/pull/${name}`, async (c) => {
      const body = await readBody(c);
      const target = pullTarget(body.slug, body.number);
      if (!target) return unknownPull(c);
      return attempt(c, 502, async () => {
        await run(target.slug, target.number, body);
        if (name !== "checkout") void board.run("remote").catch(() => undefined);
      });
    });
  }

  // ---- one issue (ADR 0014) ----

  const unknownIssue = (c: Context) =>
    c.json({ error: "slug must be a repository on the board and number an issue number" }, 400);

  app.get("/api/issue", async (c) => {
    const target = pullTarget(c.req.query("slug"), c.req.query("number"));
    if (!target) return unknownIssue(c);
    return attempt(c, 502, () => fetchIssue(target.slug, target.number));
  });

  type IssueBody = Record<string, unknown>;
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  const issueActions: Record<string, (slug: string, number: number, body: IssueBody) => Promise<void>> = {
    comment: (slug, number, body) => {
      if (!text(body.body).trim()) throw new Error("The comment is empty");
      return commentOnIssue(slug, number, text(body.body));
    },
    close: (slug, number, body) => {
      const reason = body.reason === "not_planned" ? "not_planned" : body.reason === "completed" ? "completed" : null;
      if (!reason) throw new Error("reason must be completed or not_planned");
      return closeIssue(slug, number, reason, text(body.body));
    },
    reopen: (slug, number, body) => reopenIssue(slug, number, text(body.body)),
    labels: (slug, number, body) => changeLabels(slug, number, strings(body.add), strings(body.remove)),
    assignees: (slug, number, body) => changeAssignees(slug, number, strings(body.add), strings(body.remove)),
    edit: (slug, number, body) => {
      const field = body.field === "title" || body.field === "body" ? body.field : null;
      if (!field) throw new Error("field must be title or body");
      if (field === "title" && !text(body.value).trim()) throw new Error("The issue needs a title");
      return editIssue(
        slug,
        number,
        field,
        field === "title" ? text(body.value).trim() : text(body.value),
        text(body.was),
      );
    },
  };
  for (const [name, run] of Object.entries(issueActions)) {
    app.post(`/api/issue/${name}`, async (c) => {
      const body = await readBody(c);
      const target = pullTarget(body.slug, body.number);
      if (!target) return unknownIssue(c);
      try {
        await run(target.slug, target.number, body);
      } catch (error) {
        return c.json({ error: message(error) }, error instanceof EditConflict ? 409 : 502);
      }
      void board.run("remote").catch(() => undefined);
      return c.json({ ok: true });
    });
  }

  /**
   * Start work on an issue (ADR 0017): a new branch from origin's default branch, checked out in a
   * clean worktree of a clone of the issue's repo or in a new worktree next to the clone, then
   * linked to the issue on GitHub and opened in the editor when asked. Once the branch exists, a
   * failed link or editor is reported as a warning and the branch stays.
   */
  app.post("/api/issue/start", async (c) => {
    const body = await readBody(c);
    const target = pullTarget(body.slug, body.number);
    if (!target) return unknownIssue(c);
    if (typeof body.branch !== "string" || !body.branch) return c.json({ error: "branch must be a name" }, 400);
    const branch = body.branch;
    const ofRepo = (repo: LocalRepo) => repo.slug?.toLowerCase() === target.slug.toLowerCase();
    let clone: string;
    let worktree: string | null = null;
    if (body.worktree === null || body.worktree === undefined) {
      // the first clone, as the board's row of the repo (buildRows), whose path the dialog shows
      const found = board.snapshot.local.find(ofRepo);
      if (!found) return c.json({ error: "This repository has no clone on this machine" }, 400);
      clone = found.path;
    } else {
      const found = findWorktree(body.worktree);
      if (!found || !ofRepo(found.repo)) {
        return c.json({ error: "worktree must be a worktree of this repository" }, 400);
      }
      clone = found.repo.path;
      worktree = found.worktree.path;
    }
    const base = board.snapshot.remote[target.slug.toLowerCase()]?.defaultBranch;
    if (!base) return c.json({ error: "The default branch of this repository is not known yet" }, 400);
    let started: { path: string; sha: string };
    try {
      started = await startBranch(clone, worktree, branch, base);
    } catch (error) {
      return c.json({ error: message(error) }, 500);
    } finally {
      await board.refreshLocal([clone], "layout").catch(() => undefined);
    }
    const warnings: string[] = [];
    if (body.link === true) {
      try {
        await linkBranch(target.slug, target.number, branch, started.sha);
        void board.run("remote").catch(() => undefined);
      } catch (error) {
        warnings.push(`The branch was made, but GitHub did not link it to the issue: ${message(error)}`);
      }
    }
    if (body.open === true) {
      await openIn(started.path, board.config.editor).catch((error) =>
        warnings.push(`Could not open the editor: ${message(error)}`),
      );
    }
    const answer: StartedWork = { path: started.path, branch, warnings };
    return c.json(answer);
  });

  return app;
}
