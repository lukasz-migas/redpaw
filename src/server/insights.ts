/**
 * What the Insights tab of a repo counts: the commits of its default branch, read with git from the
 * clone, and its pull requests, issues and comments, read from GitHub. Read only.
 */

import type {
  CommitHistory,
  GitHubHistory,
  InsightAccount,
  InsightComment,
  InsightIssue,
  InsightPull,
} from "../shared/insights.ts";
import { git } from "./git.ts";
import { GitHubError, graphql, type Json, restGet } from "./github.ts";
import { defaultRef } from "./releases.ts";

/** Commits read, at most. */
const MAX_COMMITS = 10_000;
/** Reading every file of that many commits can take longer than the usual git timeout. */
const LOG_TIMEOUT_MS = 60_000;
/** Tags listed, at most. */
const MAX_RELEASES = 200;

/** Separators git puts between fields and between records; they never occur in names or subjects. */
const FIELD = "\x1f";
const RECORD = "\x1e";

/**
 * Parse `git log -z --numstat -M` written with a RECORD before each commit and FIELDs between its
 * sha, author, email, date and subject. Paths and authors are listed once and named by index.
 */
export function parseHistory(output: string): Pick<CommitHistory, "authors" | "paths" | "commits"> {
  const authors: CommitHistory["authors"] = [];
  const paths: string[] = [];
  const authorIndex = new Map<string, number>();
  const pathIndex = new Map<string, number>();
  const indexOf = <T>(map: Map<string, number>, list: T[], key: string, value: T): number => {
    const known = map.get(key);
    if (known !== undefined) return known;
    map.set(key, list.length);
    return list.push(value) - 1;
  };
  const commits = output
    .split(RECORD)
    .slice(1)
    .map((record): CommitHistory["commits"][number] => {
      const [header = "", ...stats] = record.split("\0");
      const [sha = "", name = "", email = "", date = "", ...subject] = header.split(FIELD);
      const files: CommitHistory["commits"][number]["files"] = [];
      for (let i = 0; i < stats.length; i += 1) {
        const [added = "", deleted, path] = (stats[i] ?? "").trimStart().split("\t");
        if (deleted === undefined || path === undefined) continue;
        // a rename leaves the path empty: the old and the new one follow as records of their own
        const target = path || (stats[i + 2] ?? "");
        if (!path) i += 2;
        // a binary file has "-" for both
        files.push([indexOf(pathIndex, paths, target, target), Number(added) || 0, Number(deleted) || 0]);
      }
      const author = indexOf(authorIndex, authors, `${name}${FIELD}${email.toLowerCase()}`, { name, email });
      return { sha, subject: subject.join(FIELD), date, author, files };
    });
  return { authors, paths, commits };
}

/** Whether a clone was made without the contents of old files (`--filter`), which git then downloads when asked. */
export function isPartial(cwd: string): Promise<boolean> {
  const names = "^(remote\\..*\\.promisor|extensions\\.partialclone)$";
  // git fails when no setting has such a name
  return git(cwd, ["config", "--get-regexp", names]).then(
    () => true,
    () => false,
  );
}

/**
 * Where the first `max` commits of `ref` stop short of its whole history: the moment from which none
 * is missing, and the commits whose parents a shallow clone lacks. Goes by when commits were made, as
 * git lists them by that: a rebased one can have been written years before.
 */
async function readCut(
  cwd: string,
  ref: string,
  max: number,
  { more, shallow }: { more: boolean; shallow: boolean },
): Promise<{ since: string | null; orphans: Set<string> }> {
  const log = await git(cwd, ["log", "--no-merges", `--max-count=${max}`, "--format=%H%x1f%cI%x1f%P", ref, "--"]);
  const commits = log
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha = "", date = "", parents = ""] = line.split(FIELD);
      return { sha, date, parents };
    });
  const orphans = shallow ? commits.filter(({ parents }) => parents === "") : [];
  const ends = [...orphans, ...(more ? commits.slice(-1) : [])].map(({ date }) => date);
  // each branch of a shallow clone can end at another moment: all are whole only from the latest on
  ends.sort((a, b) => Date.parse(a) - Date.parse(b));
  return { since: ends.at(-1) ?? null, orphans: new Set(orphans.map(({ sha }) => sha)) };
}

/**
 * The commits of a clone's default branch (`known` as GitHub names it) as last fetched, with the
 * files each changed, and the tags on it. Merges are left out: what they bring in is counted already.
 * A partial clone gives no files, as git would download the contents of each to count its lines.
 */
export async function readHistory(cwd: string, known: string | null, max = MAX_COMMITS): Promise<CommitHistory> {
  const { ref, branch } = await defaultRef(cwd, known);
  const exists = await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).catch(() => null);
  const lines = !(await isPartial(cwd));
  if (exists === null) {
    return { branch, authors: [], paths: [], commits: [], lines, releases: [], completeSince: null };
  }
  const [log, tags, isShallow] = await Promise.all([
    git(
      cwd,
      [
        "log",
        "-z",
        "--no-merges",
        ...(lines ? ["--numstat", "-M"] : []),
        `--max-count=${max + 1}`,
        "--format=%x1e%H%x1f%aN%x1f%aE%x1f%aI%x1f%s",
        ref,
        "--",
      ],
      { timeout: LOG_TIMEOUT_MS },
    ),
    git(cwd, [
      "for-each-ref",
      `--merged=${ref}`,
      "--sort=-creatordate",
      `--count=${MAX_RELEASES}`,
      "--format=%(refname:lstrip=2)%00%(creatordate:iso-strict)",
      "refs/tags",
    ]),
    git(cwd, ["rev-parse", "--is-shallow-repository"]),
  ]);
  const history = parseHistory(log);
  const more = history.commits.length > max;
  const shallow = isShallow.trim() === "true";
  const cut = more || shallow ? await readCut(cwd, ref, max, { more, shallow }) : null;
  const commits = history.commits
    .slice(0, max)
    // without its parent, a commit seems to add every file there is
    .map((commit) => (cut?.orphans.has(commit.sha) ? { ...commit, files: [] } : commit));
  return {
    branch,
    ...history,
    commits,
    lines,
    releases: tags
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [tag = "", date = ""] = line.split("\0");
        return { tag, date };
      })
      // a tag of something other than a commit has no date
      .filter(({ date }) => date !== ""),
    completeSince: cut?.since ?? null,
  };
}

/** Pages read of each part, at most: 100 pull requests, issues or comments a page. */
const PULL_PAGES = 20;
const ISSUE_PAGES = 10;
const COMMENT_PAGES = 20;
/** Commit authors matched to accounts, at most, in one query. */
const MAX_AUTHORS = 100;

/** An account as GraphQL (`__typename`, `avatarUrl`) or REST (`type`, `avatar_url`) gives it; a deleted one is "ghost". */
function accountOf(node: Json): InsightAccount {
  if (!node) return { login: "ghost", avatar: null, bot: false };
  const bot = (node.__typename ?? node.type) === "Bot";
  // REST ends an app's login in "[bot]", GraphQL does not
  const login = bot && !node.login.endsWith("[bot]") ? `${node.login}[bot]` : node.login;
  return { login, avatar: node.avatarUrl ?? node.avatar_url ?? null, bot };
}

const ACTOR = "__typename login avatarUrl(size: 80)";

const LISTS = {
  pullRequests: `number title isDraft createdAt updatedAt closedAt mergedAt author { ${ACTOR} }
    reviews(first: 30) { nodes { submittedAt author { ${ACTOR} } } }`,
  issues: `number title createdAt updatedAt closedAt author { ${ACTOR} }`,
} as const;

/**
 * The pull requests or issues of a repo touched since `since`, last touched first, and, when
 * `pages` pages did not reach it, the moment from which none is missing.
 */
async function listTouched(
  slug: string,
  list: keyof typeof LISTS,
  since: number,
  pages: number,
): Promise<{ nodes: Json[]; completeSince: string | null }> {
  const [owner, name] = slug.split("/");
  const nodes: Json[] = [];
  let after: string | null = null;
  for (let page = 0; page < pages; page += 1) {
    const payload = await graphql(
      `query Insights($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) {
        list: ${list}(first: 100, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
          pageInfo { hasNextPage endCursor } nodes { ${LISTS[list]} } } } }`,
      { owner, name, after },
    );
    const found: Json = payload.data.repository?.list;
    // half an answer would be counted as if it were all of it
    if (!found?.nodes || payload.errors?.length) {
      throw new Error(payload.errors?.[0]?.message ?? `GitHub did not list the ${list} of ${slug}`);
    }
    nodes.push(...found.nodes.filter(Boolean));
    // what was opened, closed or merged since then was touched since then
    if (!found.pageInfo.hasNextPage || Date.parse(nodes.at(-1)?.updatedAt) < since) {
      return { nodes, completeSince: null };
    }
    after = found.pageInfo.endCursor;
  }
  return { nodes, completeSince: nodes.at(-1)?.updatedAt ?? null };
}

/** The pull requests of a repo open the longest, which listTouched misses when nobody touches them. */
async function listOldestOpen(slug: string): Promise<Json[]> {
  const [owner, name] = slug.split("/");
  const payload = await graphql(
    `query InsightOpen($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
      pullRequests(states: OPEN, first: 50, orderBy: { field: CREATED_AT, direction: ASC }) {
        nodes { number title isDraft createdAt author { ${ACTOR} } } } } }`,
    { owner, name },
  );
  return (payload.data.repository?.pullRequests?.nodes ?? []).filter(Boolean);
}

/** The comments of a repo made since `since`, newest first, from its conversations or its diffs. */
async function listComments(
  slug: string,
  kind: "issues" | "pulls",
  since: number,
): Promise<{ nodes: Json[]; completeSince: string | null }> {
  const nodes: Json[] = [];
  const from = Number.isFinite(since) ? `&since=${new Date(since).toISOString()}` : "";
  for (let page = 1; page <= COMMENT_PAGES; page += 1) {
    const found = (await restGet(
      null,
      `/repos/${slug}/${kind}/comments?sort=created&direction=desc&per_page=100&page=${page}${from}`,
    )) as Json[];
    nodes.push(...found);
    if (found.length < 100) return { nodes, completeSince: null };
  }
  return { nodes, completeSince: nodes.at(-1)?.created_at ?? null };
}

/** The newest commit of each author email of a clone's default branch, those that hide their email left out. */
async function authorCommits(cwd: string, known: string | null): Promise<Map<string, string>> {
  const { ref } = await defaultRef(cwd, known);
  const log = await git(cwd, ["log", "--no-merges", `--max-count=${MAX_COMMITS}`, "--format=%aE%x1f%H", ref, "--"]);
  const commits = new Map<string, string>();
  for (const line of log.split("\n")) {
    const [email = "", sha = ""] = line.toLowerCase().split(FIELD);
    if (!sha || commits.has(email) || email.endsWith("@users.noreply.github.com")) continue;
    commits.set(email, sha);
    if (commits.size >= MAX_AUTHORS) break;
  }
  return commits;
}

/** The account behind each email that wrote a commit, by lower-cased email; unknown ones are left out. */
async function authorAccounts(slug: string, commits: Map<string, string>): Promise<Map<string, InsightAccount>> {
  const accounts = new Map<string, InsightAccount>();
  if (commits.size === 0) return accounts;
  const [owner, name] = slug.split("/");
  const emails = [...commits.keys()];
  const parts = emails.map(
    (email, index) =>
      `c${index}: object(oid: "${commits.get(email)}") { ... on Commit { author { user { ${ACTOR} } } } }`,
  );
  const payload = await graphql(
    `query InsightAuthors($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${parts.join("\n")} } }`,
    { owner, name },
  );
  emails.forEach((email, index) => {
    const user = payload.data.repository?.[`c${index}`]?.author?.user;
    if (user) accounts.set(email, accountOf(user));
  });
  return accounts;
}

/**
 * The pull requests, issues and comments of a repo from `since` (ms, or -Infinity for all) on, and
 * the accounts behind the commit authors of its clone, when there is one.
 */
export async function readGitHubHistory(
  slug: string,
  since: number,
  clone: { path: string; branch: string | null } | null,
): Promise<GitHubHistory> {
  const [pulls, issues, open, conversation, diffs, authors] = await Promise.all([
    listTouched(slug, "pullRequests", since, PULL_PAGES),
    listTouched(slug, "issues", since, ISSUE_PAGES),
    listOldestOpen(slug),
    // GitHub has no such list for a repo with both issues and pull requests turned off
    listComments(slug, "issues", since).catch((error: unknown) => {
      if (error instanceof GitHubError && error.status === 404) return { nodes: [], completeSince: null };
      throw error;
    }),
    listComments(slug, "pulls", since),
    // only names and pictures: without them the commits are counted by the names git has
    clone
      ? authorCommits(clone.path, clone.branch)
          .then((commits) => authorAccounts(slug, commits))
          .catch(() => new Map<string, InsightAccount>())
      : new Map<string, InsightAccount>(),
  ]);
  const accounts: GitHubHistory["accounts"] = {};
  const login = (node: Json): string => keep(accountOf(node));
  const keep = (account: InsightAccount): string => {
    accounts[account.login.toLowerCase()] ??= account;
    return account.login;
  };
  const latest = [conversation.completeSince, diffs.completeSince].filter((date) => date !== null).sort();
  return {
    open: open.map((node) => ({
      number: node.number,
      title: node.title,
      author: login(node.author),
      isDraft: node.isDraft,
      createdAt: node.createdAt,
    })),
    pulls: pulls.nodes.map(
      (node): InsightPull => ({
        number: node.number,
        title: node.title,
        author: login(node.author),
        isDraft: node.isDraft,
        createdAt: node.createdAt,
        closedAt: node.closedAt,
        mergedAt: node.mergedAt,
        reviews: (node.reviews?.nodes ?? [])
          // one not handed in yet has no date
          .filter((review: Json) => review?.submittedAt)
          .map((review: Json) => ({ author: login(review.author), at: review.submittedAt })),
      }),
    ),
    issues: issues.nodes.map(
      (node): InsightIssue => ({
        number: node.number,
        title: node.title,
        author: login(node.author),
        createdAt: node.createdAt,
        closedAt: node.closedAt,
      }),
    ),
    comments: [
      ...conversation.nodes.map((node) => commentOf(node, node.issue_url, login)),
      ...diffs.nodes.map((node) => commentOf(node, node.pull_request_url, login)),
    ],
    logins: Object.fromEntries([...authors].map(([email, account]) => [email, keep(account)])),
    accounts,
    completeSince: {
      pulls: pulls.completeSince,
      issues: issues.completeSince,
      // both lists are whole only from the later of the two
      comments: latest.at(-1) ?? null,
    },
  };
}

/** A comment GitHub's REST API lists, on the issue or pull request whose API address is `on`. */
function commentOf(node: Json, on: string, login: (node: Json) => string): InsightComment {
  return {
    number: Number(on.split("/").at(-1)),
    on: node.pull_request_url ? "review" : node.html_url.includes("/pull/") ? "pull" : "issue",
    author: login(node.user),
    at: node.created_at,
  };
}

/** How long what GitHub said of a repo is reused, as reading a year of a busy one takes many requests. */
export const INSIGHTS_REUSE_MS = 10 * 60_000;

/** The last read of each repo, by lower-cased slug, from `since` on. */
const recent = new Map<string, { at: number; since: number; history: Promise<GitHubHistory> }>();

/**
 * readGitHubHistory, reused for INSIGHTS_REUSE_MS, also for a later `since`: what is older is
 * then in the answer too. A failed read is not kept.
 */
export function recentGitHubHistory(
  slug: string,
  since: number,
  clone: { path: string; branch: string | null } | null,
  now = Date.now(),
): Promise<GitHubHistory> {
  for (const [key, entry] of recent) if (now - entry.at >= INSIGHTS_REUSE_MS) recent.delete(key);
  const key = slug.toLowerCase();
  const known = recent.get(key);
  if (known && known.since <= since) return known.history;
  const entry = { at: now, since, history: readGitHubHistory(slug, since, clone) };
  recent.set(key, entry);
  entry.history.catch(() => {
    if (recent.get(key) === entry) recent.delete(key);
  });
  return entry.history;
}

/** Forget what GitHub said of a repo, so it is read again when next asked for. */
export function forgetGitHubHistory(slug: string): void {
  recent.delete(slug.toLowerCase());
}
