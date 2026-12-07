/** GitHub access: token from the gh CLI, GraphQL and REST helpers, repo overviews and issues. */

import { execFile } from "node:child_process";
import { isAttachmentUrl } from "../shared/markdown.ts";
import type {
  CheckState,
  CommitRemote,
  IssueOptions,
  IssueSummary,
  Mention,
  NewIssue,
  PullSummary,
  RemoteRepo,
} from "../shared/types.ts";
import { APP_NAME } from "../shared/types.ts";
import type { Cache } from "./config.ts";
import { isSlug } from "./config.ts";

const API = "https://api.github.com";
const REPOS_PER_QUERY = 8;
const ITEMS_PER_REPO = 20;

let cachedToken: string | null = null;

/** The token of the account gh is logged into. Kept in memory only, never written to disk. */
async function token(): Promise<string> {
  if (cachedToken) return cachedToken;
  cachedToken = await new Promise<string>((resolve, reject) => {
    execFile("gh", ["auth", "token"], { timeout: 10_000 }, (error, stdout) => {
      const value = stdout.trim();
      if (error || !value) {
        reject(new Error("Could not get a GitHub token. Install the gh CLI and run `gh auth login`."));
      } else resolve(value);
    });
  });
  return cachedToken;
}

async function request(url: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${await token()}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": APP_NAME,
      ...init.headers,
    },
    signal: init.signal ?? AbortSignal.timeout(30_000),
  });
  if (response.status === 401) cachedToken = null; // token was revoked or rotated; ask gh again next time
  return response;
}

/**
 * Ask GitHub for a file uploaded to an issue or pull request and return the short-lived signed
 * address it forwards to, which a browser can load without a login. Null if GitHub does not
 * forward (the file is gone, or the token may not see it).
 */
export async function attachmentLocation(url: string): Promise<string | null> {
  // the token must never go to any other address
  if (!isAttachmentUrl(url)) throw new Error("Not the address of a GitHub upload");
  const response = await request(url, { redirect: "manual", headers: { Accept: "*/*" } });
  const location = response.headers.get("location");
  return response.status >= 300 && response.status < 400 && location?.startsWith("https://") ? location : null;
}

const REPO_FIELDS = `
  nameWithOwner url isPrivate isArchived
  defaultBranchRef { name target { ... on Commit { statusCheckRollup { state } } } }
  pullRequests(states: OPEN, first: ${ITEMS_PER_REPO}, orderBy: { field: UPDATED_AT, direction: DESC }) {
    totalCount
    nodes {
      number title url isDraft updatedAt headRefName baseRefName reviewDecision
      author { login }
      reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { login } } } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    }
  }
  issues(states: OPEN, first: ${ITEMS_PER_REPO}, orderBy: { field: UPDATED_AT, direction: DESC }) {
    totalCount
    nodes {
      number title url updatedAt
      author { login }
      assignees(first: 5) { nodes { login } }
      labels(first: 5) { nodes { name color } }
    }
  }`;

// GitHub responses are loosely typed on purpose; each is read by exactly one mapping function.
// biome-ignore lint/suspicious/noExplicitAny: see the comment above
export type Json = any;

/** Run a GraphQL query. Returns the whole payload, because `errors` can accompany partial `data`. */
export async function graphql(query: string, variables: Record<string, unknown> = {}): Promise<Json> {
  const response = await request(`${API}/graphql`, {
    method: "POST",
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new Error(`GitHub responded ${response.status} ${response.statusText}`);
  const payload = (await response.json()) as Json;
  if (!payload.data) throw new Error(payload.errors?.[0]?.message ?? "GitHub query failed");
  return payload;
}

/** Convert one GraphQL repository node into a RemoteRepo. */
export function mapRepository(node: Json): RemoteRepo {
  const pulls: PullSummary[] = (node.pullRequests?.nodes ?? []).map(
    (pull: Json): PullSummary => ({
      number: pull.number,
      title: pull.title,
      url: pull.url,
      isDraft: pull.isDraft,
      updatedAt: pull.updatedAt,
      author: pull.author?.login ?? null,
      headRef: pull.headRefName,
      baseRef: pull.baseRefName ?? "",
      reviewDecision: pull.reviewDecision ?? null,
      checks: (pull.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null) as CheckState,
      reviewRequested: (pull.reviewRequests?.nodes ?? [])
        .map((request: Json) => request.requestedReviewer?.login)
        .filter((login: unknown): login is string => typeof login === "string"),
    }),
  );
  const issues: IssueSummary[] = (node.issues?.nodes ?? []).map(
    (issue: Json): IssueSummary => ({
      number: issue.number,
      title: issue.title,
      url: issue.url,
      updatedAt: issue.updatedAt,
      author: issue.author?.login ?? null,
      assignees: (issue.assignees?.nodes ?? []).map((user: Json) => user.login),
      labels: (issue.labels?.nodes ?? []).map((label: Json) => ({
        name: label.name,
        color: label.color,
      })),
    }),
  );
  return {
    slug: node.nameWithOwner,
    url: node.url,
    isPrivate: node.isPrivate,
    isArchived: node.isArchived,
    defaultBranch: node.defaultBranchRef?.name ?? null,
    defaultBranchChecks: (node.defaultBranchRef?.target?.statusCheckRollup?.state ?? null) as CheckState,
    pulls,
    pullCount: node.pullRequests?.totalCount ?? pulls.length,
    issues,
    issueCount: node.issues?.totalCount ?? issues.length,
  };
}

function failedRepo(slug: string, error: string): RemoteRepo {
  return {
    slug,
    url: `https://github.com/${slug}`,
    isPrivate: false,
    isArchived: false,
    defaultBranch: null,
    defaultBranchChecks: null,
    pulls: [],
    pullCount: 0,
    issues: [],
    issueCount: 0,
    error,
  };
}

/**
 * Fetch PRs, issues and default-branch check status for many repos, a few repos per query.
 * Returns the viewer login and the repos keyed by lower-cased slug. Repos that cannot be
 * read (renamed, deleted, no access) come back with `error` set instead of failing the batch.
 */
export async function fetchRepos(slugs: string[]): Promise<{ viewer: string; repos: Record<string, RemoteRepo> }> {
  const valid = slugs.filter(isSlug);
  const batches: string[][] = [];
  for (let i = 0; i < valid.length; i += REPOS_PER_QUERY) {
    batches.push(valid.slice(i, i + REPOS_PER_QUERY));
  }
  if (batches.length === 0) batches.push([]); // still ask who the viewer is
  let viewer = "";
  const repos: Record<string, RemoteRepo> = {};
  await Promise.all(
    batches.map(async (batch) => {
      const parts = batch.map((slug, index) => {
        const [owner, name] = slug.split("/");
        return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {${REPO_FIELDS}}`;
      });
      const payload = await graphql(`query { viewer { login } ${parts.join("\n")} }`);
      viewer = payload.data.viewer.login;
      batch.forEach((slug, index) => {
        const node = payload.data[`r${index}`];
        const error = (payload.errors ?? []).find((e: Json) => e.path?.[0] === `r${index}`);
        repos[slug.toLowerCase()] = node
          ? mapRepository(node)
          : failedRepo(slug, error?.message ?? "Repository not found");
      });
    }),
  );
  return { viewer, repos };
}

/** Commits asked about in one query. */
const COMMITS_PER_QUERY = 100;

/** Pull requests listed per commit. */
const PULLS_PER_COMMIT = 5;

const COMMIT_FIELDS = `
  oid
  statusCheckRollup { state }
  associatedPullRequests(first: ${PULLS_PER_COMMIT}, orderBy: { field: CREATED_AT, direction: DESC }) {
    nodes { number title state isDraft }
  }`;

/**
 * The combined check state and the pull requests of each given commit (full 40-character shas)
 * of a repo, keyed by sha. A commit GitHub does not know, such as one never pushed, is left out.
 */
export async function commitInfo(slug: string, shas: string[]): Promise<Record<string, CommitRemote>> {
  const valid = shas.filter((sha) => /^[0-9a-f]{40}$/.test(sha));
  const [owner, name] = slug.split("/");
  const result: Record<string, CommitRemote> = {};
  const batches: string[][] = [];
  for (let i = 0; i < valid.length; i += COMMITS_PER_QUERY) batches.push(valid.slice(i, i + COMMITS_PER_QUERY));
  await Promise.all(
    batches.map(async (batch) => {
      const parts = batch.map(
        (sha, index) => `c${index}: object(oid: "${sha}") { ... on Commit { ${COMMIT_FIELDS} } }`,
      );
      const payload = await graphql(
        `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${parts.join("\n")} } }`,
        { owner, name },
      );
      for (const node of Object.values<Json>(payload.data.repository ?? {})) {
        if (!node?.oid) continue;
        result[node.oid] = {
          checks: (node.statusCheckRollup?.state ?? null) as CheckState,
          pulls: (node.associatedPullRequests?.nodes ?? []).map((pull: Json) => ({
            number: pull.number,
            title: pull.title,
            state: pull.state,
            isDraft: pull.isDraft,
          })),
        };
      }
    }),
  );
  return result;
}

/**
 * REST GET with ETag revalidation; a 304 answer does not count against the rate limit.
 * Pass null instead of a cache for responses that are not worth keeping.
 */
export async function restGet(cache: Cache | null, pathname: string): Promise<Json> {
  const key = `etag:${pathname}`;
  const cached = cache?.get<{ etag: string; body: Json }>(key) ?? null;
  const response = await request(`${API}${pathname}`, {
    headers: cached ? { "If-None-Match": cached.etag } : {},
  });
  if (response.status === 304 && cached) return cached.body;
  if (!response.ok) throw new Error(`GitHub responded ${response.status} ${response.statusText}`);
  const body = (await response.json()) as Json;
  const etag = response.headers.get("etag");
  if (etag) cache?.set(key, { etag, body });
  return body;
}

/** A GitHub answer that was not a success, with its status. */
export class GitHubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Download a file GitHub serves through a redirect to its storage (a job log, an artifact).
 * Reading stops at `maxBytes`: with `keepTail` the end of the file is kept and the start dropped,
 * otherwise the download fails. `accept` asks for another media type, such as a file's raw bytes.
 */
export async function restDownload(
  pathname: string,
  maxBytes: number,
  keepTail = false,
  accept?: string,
): Promise<Buffer> {
  const response = await request(`${API}${pathname}`, {
    signal: AbortSignal.timeout(120_000),
    headers: accept ? { Accept: accept } : {},
  });
  if (!response.ok || !response.body) {
    throw new GitHubError(response.status, `GitHub responded ${response.status} ${response.statusText}`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    chunks.push(Buffer.from(chunk));
    size += chunk.byteLength;
    if (size <= maxBytes) continue;
    if (!keepTail) throw new Error(`The file is larger than ${Math.round(maxBytes / 1e6)} MB`);
    while (chunks.length > 1 && size - (chunks[0] as Buffer).byteLength >= maxBytes) {
      size -= (chunks.shift() as Buffer).byteLength;
    }
  }
  return Buffer.concat(chunks);
}

/** REST call that changes something. A failure carries GitHub's own explanation. */
export async function restSend(
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  pathname: string,
  body?: unknown,
): Promise<Json> {
  const response = await request(`${API}${pathname}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => null)) as Json;
  if (!response.ok) {
    throw new Error(payload?.message ?? `GitHub responded ${response.status} ${response.statusText}`);
  }
  return payload;
}

/** Pages of 100 branches read at most: a thousand branches. */
const MAX_BRANCH_PAGES = 10;

/** Branch names of a repo (up to a thousand), for the pin picker and the base of a pull request. */
export async function listBranches(cache: Cache, slug: string): Promise<string[]> {
  const names: string[] = [];
  for (let page = 1; page <= MAX_BRANCH_PAGES; page += 1) {
    const body = (await restGet(cache, `/repos/${slug}/branches?per_page=100&page=${page}`)) as Json[];
    names.push(...body.map((branch) => branch.name));
    if (body.length < 100) break;
  }
  return names;
}

/** Labels and assignable people of a repo (first 100 of each), for the new-issue dialog. */
export async function issueOptions(cache: Cache, slug: string): Promise<IssueOptions> {
  const [labels, assignees] = await Promise.all([
    restGet(cache, `/repos/${slug}/labels?per_page=100`),
    restGet(cache, `/repos/${slug}/assignees?per_page=100`),
  ]);
  return {
    labels: (labels as Json[]).map((label) => ({ name: label.name, color: label.color })),
    assignees: (assignees as Json[]).map((user) => user.login),
  };
}

/** Pages of 100 open issues and pull requests read when every open issue is asked for. */
const OPEN_ISSUE_PAGES = 10;

/**
 * Every open issue of a repo, most recently updated first, beyond the few the board polls for.
 * GitHub lists pull requests among issues, so the thousand items read may hold fewer issues.
 */
export async function listOpenIssues(cache: Cache, slug: string): Promise<IssueSummary[]> {
  const issues: IssueSummary[] = [];
  for (let page = 1; page <= OPEN_ISSUE_PAGES; page += 1) {
    const body = (await restGet(
      cache,
      `/repos/${slug}/issues?state=open&sort=updated&direction=desc&per_page=100&page=${page}`,
    )) as Json[];
    for (const item of body) {
      if (item.pull_request) continue;
      issues.push({
        number: item.number,
        title: item.title,
        url: item.html_url,
        updatedAt: item.updated_at,
        author: item.user?.login ?? null,
        assignees: (item.assignees ?? []).map((user: Json) => user.login),
        labels: (item.labels ?? []).map((label: Json) => ({ name: label.name, color: label.color })),
      });
    }
    if (body.length < 100) break;
  }
  return issues;
}

/** Pages of 100 issues and pull requests read for "#" mentions: the newest 300 at most. */
const MENTION_PAGES = 3;

/**
 * The most recently updated issues and pull requests of a repo, open or closed, newest first, for
 * the "#" list of a text box. Pages are revalidated by ETag, so asking again is cheap.
 */
export async function listMentions(cache: Cache, slug: string): Promise<Mention[]> {
  const mentions: Mention[] = [];
  for (let page = 1; page <= MENTION_PAGES; page += 1) {
    const body = (await restGet(
      cache,
      `/repos/${slug}/issues?state=all&sort=updated&direction=desc&per_page=100&page=${page}`,
    )) as Json[];
    for (const item of body) {
      const pull = item.pull_request;
      mentions.push({
        number: item.number,
        title: item.title,
        kind: pull ? "pull" : "issue",
        state: pull?.merged_at ? "merged" : item.state === "open" ? "open" : "closed",
      });
    }
    if (body.length < 100) break;
  }
  return mentions;
}

/** Create an issue and return where it lives. */
export async function createIssue(issue: NewIssue): Promise<{ number: number; url: string }> {
  const created = await restSend("POST", `/repos/${issue.slug}/issues`, {
    title: issue.title,
    body: issue.body,
    labels: issue.labels,
    assignees: issue.assignees,
  });
  return { number: created.number, url: created.html_url };
}
