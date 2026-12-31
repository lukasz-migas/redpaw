/** GitHub access: token from the gh CLI, GraphQL and REST helpers, repo overviews and issues. */

import { execFile } from "node:child_process";
import { isAttachmentUrl } from "../shared/markdown.ts";
import type {
  CheckState,
  CommitRemote,
  FoundIssue,
  FoundPull,
  GitHubUsage,
  InboxItem,
  InboxReason,
  IssueFilters,
  IssueNotification,
  IssueOptions,
  IssueSearchPage,
  IssueSummary,
  Mention,
  Mergeable,
  NewIssue,
  PullFilters,
  PullSearchPage,
  PullSummary,
  RateLimitPause,
  RateLimitRefusal,
  RateLimitStatus,
  RemoteRepo,
  RequestTally,
  SearchFilters,
  SearchPage,
  StackPlace,
} from "../shared/types.ts";
import { APP_NAME, INBOX_REASONS, ISSUE_PAGE_SIZE } from "../shared/types.ts";
import type { Cache } from "./config.ts";
import { isSlug } from "./config.ts";
import { noteCommand } from "./history.ts";

const API = "https://api.github.com";
const REPOS_PER_QUERY = 8;
const ITEMS_PER_REPO = 20;
/**
 * Repos per fingerprint query, which costs one point. GitHub takes about as long as for a full
 * query of 8 repos (2 s); 50 repos took 7 s and more, close to GitHub's 10 s timeout.
 */
const FINGERPRINTS_PER_QUERY = 10;
/** A repo whose fingerprint has not changed is still read in full this often, for what the fingerprint misses. */
const FULL_READ_EVERY_MS = 30 * 60_000;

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

/** GitHub requests sent at once; more wait their turn. GitHub asks clients not to send many in parallel. */
const MAX_REQUESTS = 6;
const GITHUB_REQUEST_TIMEOUT_MS = 30_000;

let requestsRunning = 0;
const requestsWaiting: (() => void)[] = [];

/**
 * Run a request once fewer than MAX_REQUESTS are running. A finished request hands its slot
 * straight to the next one waiting, so a new call cannot take the slot before the waiter resumes.
 */
async function limited<T>(run: () => Promise<T>): Promise<T> {
  if (requestsRunning >= MAX_REQUESTS) await new Promise<void>((resolve) => requestsWaiting.push(resolve));
  else requestsRunning += 1;
  try {
    return await run();
  } finally {
    const next = requestsWaiting.shift();
    if (next) next();
    else requestsRunning -= 1;
  }
}

/** Identical reads in flight, by key. A second caller gets the first caller's parsed answer. */
const inFlight = new Map<string, Promise<unknown>>();

/**
 * Share one read between callers that ask the same thing at the same time, such as pin polling
 * and an open run page. Only for reads: the parsed answer is shared, never a Response, whose body
 * can be read once.
 */
function shared<T>(key: string, load: () => Promise<T>): Promise<T> {
  const running = inFlight.get(key);
  if (running) return running as Promise<T>;
  const promise = load().finally(() => inFlight.delete(key));
  inFlight.set(key, promise);
  return promise;
}

/** "GitHub secondary rate limit reached": which limit of `resource` was used up. */
const reachedOf = (resource: string): string => `GitHub ${LIMIT_NAMES[resource] ?? resource} rate limit reached`;

/** How a rate limit resource is named in messages. "all" is a secondary limit. */
const LIMIT_NAMES: Record<string, string> = {
  core: "REST",
  graphql: "GraphQL",
  search: "search",
  code_search: "code search",
  all: "secondary",
};

/**
 * A request not sent, or refused, because the GitHub rate limit `resource` is used up until
 * `until` (ms since epoch).
 */
export class RateLimitError extends Error {
  readonly until: number;
  readonly resource: string;
  /** Which limit was reached, without the time: "GitHub secondary rate limit reached". */
  readonly reached: string;
  constructor(until: number, resource: string) {
    const time = new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const reached = reachedOf(resource);
    super(`${reached}; trying again after ${time}`);
    this.until = until;
    this.resource = resource;
    this.reached = reached;
  }
}

/** How long requests are remembered for the usage overview. */
const USAGE_WINDOW_MS = 3_600_000;
/** Requests remembered at most, whatever their age, so a burst cannot grow the list without end. */
const MAX_USAGE_RECORDS = 20_000;
/** Rate limit refusals remembered for the usage overview. */
const MAX_REFUSALS = 20;

/** One request sent to the API, for the usage overview. */
interface UsageRecord {
  at: number;
  resource: string;
  kind: string;
  /** What it counted against its limit: 0 for a 304, the query cost for GraphQL, else 1. */
  points: number;
}

const usageRecords: UsageRecord[] = [];
/** The record of each answer, so GraphQL can name its query and add its cost once the body is read. */
const recordOf = new WeakMap<Response, UsageRecord>();
/** The last state GitHub reported of each rate limit resource. */
const limitStatus = new Map<string, RateLimitStatus>();
const refusals: RateLimitRefusal[] = [];

/**
 * The kind of an API request, with what varies between calls left out, so requests can be
 * counted by what asks for them: `GET /repos/:repo/actions/runs/:n/jobs`.
 */
export function requestKind(method: string, url: string): string {
  const pathname = new URL(url).pathname
    .replace(/^\/repos\/[^/]+\/[^/]+/, "/repos/:repo")
    .replace(/\/compare\/[^/]+/, "/compare/:range")
    .replace(/\/[0-9a-f]{40}(?=\/|$)/g, "/:sha")
    .replace(/\/\d+(?=\/|$)/g, "/:n");
  return `${method} ${pathname}`;
}

/** Count a request in the usage overview and keep the limit state its answer reports. */
function noteUsage(response: Response, url: string, method: string): void {
  const now = Date.now();
  const { headers } = response;
  const resource = headers.get("x-ratelimit-resource") ?? resourceOf(url);
  const limit = Number(headers.get("x-ratelimit-limit"));
  if (limit > 0) {
    limitStatus.set(resource, {
      resource,
      limit,
      remaining: Number(headers.get("x-ratelimit-remaining")) || 0,
      used: Number(headers.get("x-ratelimit-used")) || 0,
      resetAt: new Date(Number(headers.get("x-ratelimit-reset")) * 1000 || now).toISOString(),
    });
  }
  const record = { at: now, resource, kind: requestKind(method, url), points: response.status === 304 ? 0 : 1 };
  usageRecords.push(record);
  recordOf.set(response, record);
  while (usageRecords.length > MAX_USAGE_RECORDS || (usageRecords[0] && usageRecords[0].at < now - USAGE_WINDOW_MS)) {
    usageRecords.shift();
  }
}

/** GitHub's explanation in an error answer, cut short. */
function errorMessage(text: string): string {
  try {
    const message = (JSON.parse(text) as Json)?.message;
    if (typeof message === "string") return message.slice(0, 300);
  } catch {
    // not JSON: the text itself
  }
  return text.slice(0, 300);
}

/**
 * The rate limits as GitHub last reported them, what this server sent in the last hour by kind
 * (most points first), and the latest refusals (newest first).
 */
export function githubUsage(): GitHubUsage {
  const since = Date.now() - USAGE_WINDOW_MS;
  const tallies = new Map<string, RequestTally>();
  for (const record of usageRecords) {
    if (record.at < since) continue;
    const key = `${record.resource} ${record.kind}`;
    const tally = tallies.get(key) ?? { resource: record.resource, kind: record.kind, sent: 0, free: 0, points: 0 };
    tally.sent += 1;
    if (record.points === 0) tally.free += 1;
    tally.points += record.points;
    tallies.set(key, tally);
  }
  return {
    limits: [...limitStatus.values()].sort((a, b) => a.resource.localeCompare(b.resource)),
    requests: [...tallies.values()].sort((a, b) => b.points - a.points || b.sent - a.sent),
    refusals: [...refusals].reverse(),
  };
}

/** Without a reset time, GitHub asks to wait at least a minute after a rate limit refusal. */
const DEFAULT_PAUSE_MS = 60_000;
/** A rate limit window is an hour at most; a later reset is a clock problem, not a reason to stop longer. */
const MAX_PAUSE_MS = 3_600_000;
/** The longest wait after a secondary limit that names no time, however often it repeats. */
const MAX_SECONDARY_PAUSE_MS = 16 * 60_000;
/** A secondary refusal this long after the last pause ended starts the backoff from a minute again. */
const SECONDARY_FORGET_MS = 3_600_000;

/**
 * The last pause for a secondary limit that named no time, and how many such pauses came one
 * after another: GitHub asks to wait exponentially longer while they keep coming.
 */
let secondaryPause = { until: 0, strikes: 0 };

/**
 * How long to wait after a secondary limit that names no time: a minute, doubled for each refusal
 * that comes within SECONDARY_FORGET_MS of the last pause ending. Refusals of requests that were
 * already on their way during a pause do not count again.
 */
function secondaryWait(now: number): number {
  if (now < secondaryPause.until) return secondaryPause.until - now;
  const strikes = now - secondaryPause.until < SECONDARY_FORGET_MS ? secondaryPause.strikes + 1 : 0;
  const wait = Math.min(DEFAULT_PAUSE_MS * 2 ** strikes, MAX_SECONDARY_PAUSE_MS);
  secondaryPause = { until: now + wait, strikes };
  return wait;
}

/**
 * Until when (ms since epoch) each rate limit resource ("core", "graphql", "search", ...) is used
 * up. "all" is a secondary limit, which holds back every request.
 */
const pausedUntil = new Map<string, number>();

/** The rate limit resource a request to the API counts against, as GitHub names it. */
function resourceOf(url: string): string {
  const pathname = url.slice(API.length);
  if (pathname.startsWith("/graphql")) return "graphql";
  if (pathname.startsWith("/search/code")) return "code_search";
  if (pathname.startsWith("/search/")) return "search";
  return "core";
}

/**
 * The used-up limit a request to `url` would count against, as the RateLimitError to throw, or
 * null when it may be sent now.
 */
function pausedFor(url: string): RateLimitError | null {
  const now = Date.now();
  for (const resource of [resourceOf(url), "all"]) {
    const until = pausedUntil.get(resource) ?? 0;
    if (until > now) return new RateLimitError(until, resource);
  }
  return null;
}

const pauseListeners = new Set<(pauses: RateLimitPause[]) => void>();

/** The rate limits used up now, each with when it resets. */
export function rateLimitPauses(now = Date.now()): RateLimitPause[] {
  return [...pausedUntil]
    .filter(([, until]) => until > now)
    .map(([resource, until]) => ({ resource, reached: reachedOf(resource), until: new Date(until).toISOString() }));
}

/** Call `listener` with the rate limits used up each time one is set or moved later. Returns how to stop. */
export function onRateLimitPause(listener: (pauses: RateLimitPause[]) => void): () => void {
  pauseListeners.add(listener);
  return () => pauseListeners.delete(listener);
}

function pause(resource: string, until: number): number {
  const capped = Math.min(until, Date.now() + MAX_PAUSE_MS);
  const before = pausedUntil.get(resource) ?? 0;
  pausedUntil.set(resource, Math.max(before, capped));
  if (capped > before) {
    for (const listener of pauseListeners) {
      // a listener that fails must not turn the request's rate-limit refusal into its own error
      try {
        listener(rateLimitPauses());
      } catch (error) {
        console.error("Could not report a GitHub rate limit:", error);
      }
    }
  }
  return capped;
}

/**
 * Remember a used-up rate limit from GitHub's answer, so later requests wait for the reset instead
 * of being refused one by one. Returns the error to throw if GitHub refused this request because
 * of a rate limit, else null. A refusal is also logged and kept for the usage overview.
 */
async function noteRateLimit(response: Response, url: string, method: string): Promise<RateLimitError | null> {
  const { headers, status } = response;
  const now = Date.now();
  const resource = headers.get("x-ratelimit-resource") ?? resourceOf(url);
  const usedUp = headers.get("x-ratelimit-remaining") === "0";
  const reset = Number(headers.get("x-ratelimit-reset")) * 1000;
  const retryAfter = headers.get("retry-after");
  const text =
    status === 403 || status === 429
      ? await response
          .clone()
          .text()
          .catch(() => "")
      : "";
  // a secondary limit can come without either header; only its message tells
  const refused = status === 429 || (status === 403 && (usedUp || retryAfter !== null || /rate limit/i.test(text)));
  if (!refused) {
    if (usedUp && reset > now) pause(resource, reset); // this answer was the last one allowed
    return null;
  }
  // retry-after marks a secondary limit, which counts every request, whatever its resource
  const [key, wanted] =
    retryAfter !== null
      ? ["all", now + Number(retryAfter) * 1000]
      : usedUp
        ? [resource, reset]
        : ["all", now + secondaryWait(now)];
  const until = pause(key, wanted > now ? wanted : now + DEFAULT_PAUSE_MS); // also when a header was not a number
  const refusal: RateLimitRefusal = {
    at: new Date(now).toISOString(),
    until: new Date(until).toISOString(),
    resource,
    secondary: key === "all",
    kind: requestKind(method, url),
    status,
    message: errorMessage(text),
  };
  refusals.push(refusal);
  if (refusals.length > MAX_REFUSALS) refusals.shift();
  console.error(
    `GitHub ${LIMIT_NAMES[key] ?? key} rate limit refused ${refusal.kind} (${resource}, ${status}) until ${refusal.until}: ${refusal.message}`,
  );
  return new RateLimitError(until, key);
}

/** The search sent last, or waiting to be; the next one starts after it has been answered. */
let lastSearch: Promise<unknown> = Promise.resolve();

/**
 * Run a search once the one before it has been answered. GitHub's search has secondary limits of
 * its own, and refused four inbox searches sent at once although few of the 30 a minute were used.
 * REST searches are queued here by `request`; a GraphQL search is queued by its caller.
 */
export function oneSearchAtATime<T>(send: () => Promise<T>): Promise<T> {
  const next = lastSearch.then(send);
  lastSearch = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * The least time between the starts of two writes. GitHub asks for writes to be sent one at a time,
 * at least a second apart, and answers a burst of them with a secondary rate limit (ADR 0028).
 */
let writeSpacingMs =
  Number(process.env.REDPAW_WRITE_SPACING_MS) >= 0 ? Number(process.env.REDPAW_WRITE_SPACING_MS) : 1_000;
let lastWrite: Promise<unknown> = Promise.resolve();
let lastWriteAt = 0;

/** Set the spacing of writes. The tests run with none (REDPAW_WRITE_SPACING_MS=0, vite.config.ts) but this one's own. */
export function setWriteSpacing(ms: number): void {
  writeSpacingMs = ms;
}

/** Send a write once the one before it has been answered, and at least `writeSpacingMs` after it started. */
function oneWriteAtATime<T>(send: () => Promise<T>): Promise<T> {
  const next = lastWrite.then(async () => {
    const wait = lastWriteAt + writeSpacingMs - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    lastWriteAt = Date.now();
    return send();
  });
  lastWrite = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * A fetch that never got an answer fails with just "fetch failed"; the reason (the name lookup,
 * the connection, the certificate) is in its `cause`. Put that reason in the message, so the
 * board's "GitHub data is not updating" line says why. Other errors are returned as they are.
 */
function withCause(error: unknown): unknown {
  if (!(error instanceof TypeError) || !(error.cause instanceof Error)) return error;
  const cause = error.cause as Error & { code?: unknown };
  // a refused connection to every address of a host is an AggregateError with no message of its own
  const reason = cause.message || (typeof cause.code === "string" ? cause.code : "");
  return reason ? new Error(`${error.message}: ${reason}`, { cause: error }) : error;
}

/**
 * Send a request to GitHub, at most MAX_REQUESTS at once, one search at a time, and one write at a
 * time, spaced. While a rate limit is used up, requests that count against it fail at once with a
 * RateLimitError instead of reaching GitHub. `onSlot` runs once the request may go, so a caller
 * timing it leaves out the wait for a free slot. `write` is true for a change: a REST request
 * other than GET, or a GraphQL mutation.
 */
async function request(
  url: string,
  { timeoutMs = GITHUB_REQUEST_TIMEOUT_MS, ...init }: RequestInit & { timeoutMs?: number } = {},
  onSlot?: () => void,
  write = !["GET", "HEAD"].includes(init.method ?? "GET") && url !== `${API}/graphql`,
): Promise<Response> {
  const resource = url.startsWith(`${API}/`) ? resourceOf(url) : null;
  const send = () =>
    limited(async () => {
      init.signal?.throwIfAborted();
      onSlot?.();
      const api = resource !== null;
      const paused = api ? pausedFor(url) : null;
      if (paused) throw paused;
      const method = init.method ?? "GET";
      const authorization = `Bearer ${await token()}`;
      init.signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await fetch(url, {
        ...init,
        headers: {
          Authorization: authorization,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": APP_NAME,
          ...init.headers,
        },
        signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      }).catch((error: unknown) => {
        throw withCause(error);
      });
      if (response.status === 401) cachedToken = null; // token was revoked or rotated; ask gh again next time
      if (!api) return response;
      noteUsage(response, url, method);
      const refused = await noteRateLimit(response, url, method);
      if (refused) {
        await response.body?.cancel().catch(() => undefined);
        throw refused;
      }
      return response;
    });
  // a search or a write waits for the one before it outside the request slots, so it holds none while waiting
  if (resource === "search" || resource === "code_search") return oneSearchAtATime(send);
  return write && resource !== null ? oneWriteAtATime(send) : send();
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

/** The fields of a pull request that `stackPlace` reads; they cost nothing, being no connections. */
const STACK_PLACE_FIELDS = "stack { size } stackEntry { position }";

/** Where a GraphQL pull request is in its stack, or undefined when it is in none. */
function stackPlace(pull: Json): StackPlace | undefined {
  const [position, size] = [pull.stackEntry?.position, pull.stack?.size];
  return typeof position === "number" && typeof size === "number" ? { position, size } : undefined;
}

const REPO_FIELDS = `
  nameWithOwner url isPrivate isArchived deleteBranchOnMerge viewerCanAdminister
  defaultBranchRef { name target { ... on Commit { oid statusCheckRollup { state } } } }
  pullRequests(states: OPEN, first: ${ITEMS_PER_REPO}, orderBy: { field: UPDATED_AT, direction: DESC }) {
    totalCount
    nodes {
      number title url isDraft updatedAt createdAt headRefName headRefOid baseRefName reviewDecision mergeable
      autoMergeRequest { enabledAt }
      ${STACK_PLACE_FIELDS}
      headRef { target { ... on Commit { oid statusCheckRollup { state } } } }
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

/**
 * What changes when anything REPO_FIELDS shows changes, at a fraction of its cost: no nested
 * connections. An open item that changes becomes the newest, so the newest `updatedAt` and the
 * counts catch edits, new and closed items. Checks finishing do not touch a pull request's
 * `updatedAt`, so the listed pull requests give the checks of their head branch (an object, which
 * costs nothing, where `commits(last: 1)` would cost a request per pull request). A pull request
 * without a readable head branch (its fork deleted) has no such checks, so its repo is read in full.
 */
const FINGERPRINT_FIELDS = `
  nameWithOwner url isPrivate isArchived deleteBranchOnMerge viewerCanAdminister
  defaultBranchRef { name target { ... on Commit { oid statusCheckRollup { state } } } }
  pullRequests(states: OPEN, first: ${ITEMS_PER_REPO}, orderBy: { field: UPDATED_AT, direction: DESC }) {
    totalCount
    nodes {
      updatedAt mergeable headRef { target { ... on Commit { oid statusCheckRollup { state } } } }
      ${STACK_PLACE_FIELDS}
    }
  }
  issues(states: OPEN, first: 1, orderBy: { field: UPDATED_AT, direction: DESC }) {
    totalCount
    nodes { updatedAt }
  }`;

/**
 * The fingerprint of a repo node of either query: the part of it FINGERPRINT_FIELDS asks for, in the
 * same form from both, so a full read also gives the fingerprint its data was read at.
 */
function fingerprintOf(node: Json): string {
  const {
    nameWithOwner,
    url,
    isPrivate,
    isArchived,
    deleteBranchOnMerge,
    viewerCanAdminister,
    defaultBranchRef,
    pullRequests,
    issues,
  } = node;
  const pulls = (pullRequests?.nodes ?? []).map((pull: Json) => [
    pull.updatedAt,
    pull.mergeable,
    pull.headRef ?? null,
    stackPlace(pull) ?? null,
  ]);
  return JSON.stringify([
    nameWithOwner,
    url,
    isPrivate,
    isArchived,
    deleteBranchOnMerge ?? null,
    viewerCanAdminister ?? null,
    defaultBranchRef ?? null,
    pullRequests?.totalCount,
    pulls,
    issues?.totalCount,
    issues?.nodes?.[0]?.updatedAt ?? null,
  ]);
}

/**
 * The fingerprint of each repo when it was last read in full, and when (`performance.now()`, which
 * a change of the system clock does not move), by lower-cased slug. Kept in memory only, so after a
 * restart every repo is read in full once.
 */
const lastFullRead = new Map<string, { fingerprint: string; at: number }>();

// GitHub responses are loosely typed on purpose; each is read by exactly one mapping function.
// biome-ignore lint/suspicious/noExplicitAny: see the comment above
export type Json = any;

/**
 * Run a GraphQL query. Returns the whole payload, because `errors` can accompany partial `data`.
 * An identical query already in flight is shared; a mutation is always sent.
 */
export async function graphql(query: string, variables: Record<string, unknown> = {}): Promise<Json> {
  const mutation = /^\s*mutation\b/.test(query);
  const field = /^\s*mutation\b[^{]*\{\s*(\w+)/.exec(query)?.[1] ?? "";
  const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? (mutation ? field : "query");
  // a query also asks what it cost, for the usage overview; the field itself costs nothing
  const sent = mutation ? query : query.replace(/\}\s*$/, " rateLimit { cost } }");
  const load = async (onSlot?: () => void): Promise<Json> => {
    const response = await request(
      `${API}/graphql`,
      { method: "POST", body: JSON.stringify({ query: sent, variables }) },
      onSlot,
      mutation,
    );
    const record = recordOf.get(response);
    if (record) record.kind = `graphql ${name}`;
    if (!response.ok) throw new Error(`GitHub responded ${response.status} ${response.statusText}`);
    const payload = (await response.json()) as Json;
    const cost = payload.data?.rateLimit?.cost;
    if (record && typeof cost === "number") record.points = cost;
    if (payload.data) delete payload.data.rateLimit;
    if (!payload.data) throw new Error(payload.errors?.[0]?.message ?? "GitHub query failed");
    return payload;
  };
  if (mutation) {
    // noted once a request slot is free, so its time is GitHub's and not the queue's
    let done: (ok: boolean) => void = () => undefined;
    return load(() => {
      done = noteCommand(() => `POST /graphql mutation ${field}`.trim());
    }).then(
      (payload) => {
        done(true);
        return payload;
      },
      (error) => {
        done(false);
        throw error;
      },
    );
  }
  return shared(`POST /graphql ${JSON.stringify([query, variables])}`, load);
}

/** The states of a check rollup GitHub documents (StatusState). */
const CHECK_STATES: ReadonlySet<string> = new Set(["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"]);

/**
 * A check rollup state read from GitHub: null when there are no checks, and PENDING for a state
 * this code does not know, so an unexpected answer never counts as passing (it decides whether a
 * release is ready).
 */
export function checkState(value: unknown): CheckState {
  if (value === null || value === undefined) return null;
  return typeof value === "string" && CHECK_STATES.has(value) ? (value as CheckState) : "PENDING";
}

/** A mergeable state read from GitHub; anything it does not document is UNKNOWN, never MERGEABLE. */
export function mergeableOf(value: unknown): Mergeable {
  return value === "MERGEABLE" || value === "CONFLICTING" ? value : "UNKNOWN";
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
      createdAt: pull.createdAt ?? pull.updatedAt,
      author: pull.author?.login ?? null,
      headRef: pull.headRefName,
      baseRef: pull.baseRefName ?? "",
      reviewDecision: pull.reviewDecision ?? null,
      checks: checkState(pull.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state),
      reviewRequested: (pull.reviewRequests?.nodes ?? [])
        .map((request: Json) => request.requestedReviewer?.login)
        .filter((login: unknown): login is string => typeof login === "string"),
      mergeable: mergeableOf(pull.mergeable),
      headSha: pull.headRefOid ?? "",
      autoMerge: Boolean(pull.autoMergeRequest),
      stack: stackPlace(pull),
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
    defaultBranchSha: node.defaultBranchRef?.target?.oid ?? null,
    defaultBranchChecks: checkState(node.defaultBranchRef?.target?.statusCheckRollup?.state),
    pulls,
    pullCount: node.pullRequests?.totalCount ?? pulls.length,
    issues,
    issueCount: node.issues?.totalCount ?? issues.length,
    ...(typeof node.deleteBranchOnMerge === "boolean" ? { deleteBranchOnMerge: node.deleteBranchOnMerge } : {}),
    ...(typeof node.viewerCanAdminister === "boolean" ? { viewerCanAdminister: node.viewerCanAdminister } : {}),
  };
}

function failedRepo(slug: string, error: string): RemoteRepo {
  return {
    slug,
    url: `https://github.com/${slug}`,
    isPrivate: false,
    isArchived: false,
    defaultBranch: null,
    defaultBranchSha: null,
    defaultBranchChecks: null,
    pulls: [],
    pullCount: 0,
    issues: [],
    issueCount: 0,
    error,
  };
}

/** `items` cut into batches of `size`; at least one batch, so a query still asks who the viewer is. */
function batchesOf<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches.length > 0 ? batches : [[]];
}

/** A query asking for `fields` of each repo of `batch`, as `r0`, `r1`, ..., and for the viewer. */
function reposQuery(name: string, batch: string[], fields: string): string {
  const parts = batch.map((slug, index) => {
    const [owner, repo] = slug.split("/");
    return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) {${fields}}`;
  });
  return `query ${name} { viewer { login } ${parts.join("\n")} }`;
}

/** Why repo `r${index}` of a query's payload came back empty. */
function repoError(payload: Json, index: number): string {
  const error = (payload.errors ?? []).find((e: Json) => e.path?.[0] === `r${index}`);
  return error?.message ?? "Repository not found";
}

/**
 * Fetch PRs, issues and default-branch check status for many repos. Returns the viewer login and
 * the repos keyed by lower-cased slug, in the order of `slugs`. Unless `fingerprint` is false (a
 * caller expecting a change), a cheap fingerprint query runs first; a repo whose fingerprint is the
 * one of its last full read keeps its data from `previous` (the last snapshot), and only the others
 * are read in full, a few repos per query. Every repo is read in full at least every
 * FULL_READ_EVERY_MS. Repos that cannot be read (renamed, deleted, no access) come back with
 * `error` set instead of failing the batch. When a whole full query fails, its repos keep their
 * data from `previous` with `stale` set to the reason; when a full query fails and no repo is known
 * to be current (neither unchanged nor read in full), the error is thrown.
 */
export async function fetchRepos(
  slugs: string[],
  previous: Record<string, RemoteRepo> = {},
  fingerprint = true,
): Promise<{ viewer: string; repos: Record<string, RemoteRepo> }> {
  const valid = slugs.filter(isSlug);
  let viewer = "";
  const found = new Map<string, RemoteRepo>();
  const changed = fingerprint ? [] : [...valid];
  /** Repos whose data is known to be current: unchanged since their last full read, or read in full now. */
  let upToDate = 0;
  const now = performance.now();
  for (const [key, last] of lastFullRead) if (now - last.at >= FULL_READ_EVERY_MS) lastFullRead.delete(key);
  await Promise.all(
    (fingerprint ? batchesOf(valid, FINGERPRINTS_PER_QUERY) : []).map(async (batch) => {
      try {
        const payload = await graphql(reposQuery("RepoFingerprint", batch, FINGERPRINT_FIELDS));
        viewer = payload.data.viewer.login;
        batch.forEach((slug, index) => {
          const key = slug.toLowerCase();
          const node = payload.data[`r${index}`];
          if (!node) {
            found.set(key, failedRepo(slug, repoError(payload, index)));
            return;
          }
          const kept = previous[key];
          const headless = (node.pullRequests?.nodes ?? []).some((pull: Json) => !pull.headRef?.target);
          if (
            !headless &&
            lastFullRead.get(key)?.fingerprint === fingerprintOf(node) &&
            kept &&
            !kept.error &&
            !kept.stale
          ) {
            found.set(key, kept);
            upToDate += 1;
          } else {
            changed.push(slug);
          }
        });
      } catch {
        changed.push(...batch); // read them in full, which says what is wrong if it fails too
      }
    }),
  );
  // with no fingerprint query through, a full query still asks who the viewer is
  const fullBatches = changed.length > 0 || !viewer ? batchesOf(changed, REPOS_PER_QUERY) : [];
  const results = await Promise.allSettled(
    fullBatches.map(async (batch) => {
      try {
        const payload = await graphql(reposQuery("RepoOverview", batch, REPO_FIELDS));
        viewer = payload.data.viewer.login;
        upToDate += batch.length;
        batch.forEach((slug, index) => {
          const key = slug.toLowerCase();
          const node = payload.data[`r${index}`];
          // the fingerprint of the data just read, also when no fingerprint query ran (a caller
          // expecting a change), so the next poll can skip the repo if nothing changed since
          if (node) lastFullRead.set(key, { fingerprint: fingerprintOf(node), at: now });
          else lastFullRead.delete(key);
          found.set(key, node ? mapRepository(node) : failedRepo(slug, repoError(payload, index)));
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        for (const slug of batch) {
          const last = previous[slug.toLowerCase()];
          found.set(slug.toLowerCase(), last && !last.error ? { ...last, stale: reason } : failedRepo(slug, reason));
        }
        throw error;
      }
    }),
  );
  // a full query failed and no repo is known to be current: nothing new to show
  const failed = results.find((result) => result.status === "rejected");
  if (failed && upToDate === 0) throw failed.reason;
  const repos: Record<string, RemoteRepo> = {};
  for (const slug of valid) {
    const repo = found.get(slug.toLowerCase());
    if (repo) repos[slug.toLowerCase()] = repo;
  }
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
        `query CommitInfo($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${parts.join("\n")} } }`,
        { owner, name },
      );
      for (const node of Object.values<Json>(payload.data.repository ?? {})) {
        if (!node?.oid) continue;
        result[node.oid] = {
          checks: checkState(node.statusCheckRollup?.state),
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
 * For each given commit (full shas) of a repo, the number of a merged pull request into `base`
 * whose head was exactly that commit. This is how a squash- or rebase-merged branch is known to
 * have landed, as its own commits never reach the default branch. Commits without one are left out.
 */
export async function mergedPullHeads(slug: string, shas: string[], base: string): Promise<Record<string, number>> {
  const valid = shas.filter((sha) => /^[0-9a-f]{40}$/.test(sha));
  const [owner, name] = slug.split("/");
  const result: Record<string, number> = {};
  for (let i = 0; i < valid.length; i += COMMITS_PER_QUERY) {
    const parts = valid
      .slice(i, i + COMMITS_PER_QUERY)
      .map(
        (sha, index) =>
          `c${index}: object(oid: "${sha}") { ... on Commit { oid associatedPullRequests(first: ${PULLS_PER_COMMIT}) { nodes { number state baseRefName headRefOid } } } }`,
      );
    const payload = await graphql(
      `query MergedPullHeads($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${parts.join("\n")} } }`,
      { owner, name },
    );
    for (const node of Object.values<Json>(payload.data.repository ?? {})) {
      const pull = (node?.associatedPullRequests?.nodes ?? []).find(
        (candidate: Json) =>
          candidate.state === "MERGED" && candidate.baseRefName === base && candidate.headRefOid === node.oid,
      );
      if (pull) result[node.oid] = pull.number;
    }
  }
  return result;
}

/** Size of the answers kept in memory for revalidation, in characters of their JSON. */
const MEMORY_ETAG_SIZE = 20_000_000;
/** One answer larger than this is not kept in memory, so it cannot push out all the others. */
const MAX_MEMORY_ETAG_ENTRY = 2_000_000;

/**
 * Answers of reads not worth keeping on disk (`restGet(null, ...)`), by path, least recently used
 * first, so polling them again is revalidated by ETag too. Lost when the server stops.
 */
const memoryEtags = new Map<string, { etag: string; body: Json; size: number }>();
let memoryEtagSize = 0;

function forgetEtag(pathname: string): void {
  const entry = memoryEtags.get(pathname);
  if (!entry) return;
  memoryEtags.delete(pathname);
  memoryEtagSize -= entry.size;
}

/** Keep an answer in memory as the newest, dropping the least recently used beyond MEMORY_ETAG_SIZE. */
function rememberEtag(pathname: string, entry: { etag: string; body: Json; size: number }): void {
  forgetEtag(pathname);
  if (entry.size > MAX_MEMORY_ETAG_ENTRY) return;
  memoryEtags.set(pathname, entry);
  memoryEtagSize += entry.size;
  for (const oldest of memoryEtags.keys()) {
    if (memoryEtagSize <= MEMORY_ETAG_SIZE) break;
    forgetEtag(oldest);
  }
}

/**
 * REST GET with ETag revalidation; a 304 answer does not count against the rate limit.
 * Pass null instead of a cache for responses that are not worth keeping on disk; those are kept
 * in memory for a while instead. A GET of the same path already in flight is shared, and its
 * answer must not be changed by the caller. Reads with a signal have independent cancellation.
 */
export async function restGet(cache: Cache | null, pathname: string, signal?: AbortSignal): Promise<Json> {
  const load = async () => {
    const key = `etag:${pathname}`;
    const cached = cache ? cache.get<{ etag: string; body: Json }>(key) : (memoryEtags.get(pathname) ?? null);
    const response = await request(`${API}${pathname}`, {
      headers: cached ? { "If-None-Match": cached.etag } : {},
      signal,
    });
    if (response.status === 304 && cached) {
      // still in use, so not pruned as old
      if (cache) cache.touch(key);
      else rememberEtag(pathname, cached as { etag: string; body: Json; size: number });
      return cached.body;
    }
    if (!response.ok) {
      throw new GitHubError(response.status, `GitHub responded ${response.status} ${response.statusText}`);
    }
    const text = await response.text();
    const body = JSON.parse(text) as Json;
    const etag = response.headers.get("etag");
    if (etag && cache) cache.set(key, { etag, body });
    else if (etag) rememberEtag(pathname, { etag, body, size: text.length });
    return body;
  };
  return signal ? load() : shared(`GET ${pathname}`, load);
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
    timeoutMs: 120_000,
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
    if (!keepTail) {
      const limit = maxBytes < 1e6 ? `${Math.round(maxBytes / 1024)} KB` : `${Math.round(maxBytes / 1e6)} MB`;
      throw new Error(`The file is larger than ${limit}`);
    }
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
  headers: Record<string, string> = {},
): Promise<Json> {
  // noted once a request slot is free, so its time is GitHub's and not the queue's
  let done: (ok: boolean) => void = () => undefined;
  let response: Response;
  try {
    response = await request(
      `${API}${pathname}`,
      { method, headers, body: body === undefined ? undefined : JSON.stringify(body) },
      () => {
        done = noteCommand(() => `${method} ${pathname}`);
      },
    );
  } catch (error) {
    done(false);
    throw error;
  }
  done(response.ok);
  const payload = (await response.json().catch(() => null)) as Json;
  // a merge already under way is answered 409, with the one to wait for
  if (!response.ok && payload?.status !== "pending") {
    // an asynchronous merge puts its explanation in `details`
    const why = payload?.message ?? payload?.details?.message;
    // "Validation Failed" alone says nothing; the reasons GitHub words are in `errors`
    const reasons = (Array.isArray(payload?.errors) ? (payload.errors as Json[]) : [])
      .map((error) => error?.message)
      .filter((reason) => typeof reason === "string" && reason);
    if (why && reasons.length > 0) throw new Error(`${why}: ${reasons.join("; ")}`);
    throw new Error(why ?? `GitHub responded ${response.status} ${response.statusText}`);
  }
  return payload;
}

/** Default number of pages of 100 branches to read. */
const MAX_BRANCH_PAGES = 10;

/** Branch names of a repo. The default cap suits pickers, and Infinity reads all pages. */
export async function listBranches(cache: Cache, slug: string, maxPages = MAX_BRANCH_PAGES): Promise<string[]> {
  const names: string[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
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

/** GitHub search hands out the first 1000 results of a search and no more. */
const SEARCH_LIMIT = 1000;

/**
 * GitHub refuses a request address longer than about 8 KB, which a board of some 250 repos
 * reaches. A search stops short of that with an error that says what to do.
 */
const MAX_SEARCH_PATH = 7000;

/** Free text that asks for one issue or pull request by number: `12` or `#12`. */
const ISSUE_NUMBER = /^#?(\d{1,9})$/;

/**
 * A GitHub search query: `type` (`is:issue` or `is:pr`, so the other kind takes no room in a page),
 * the repos, `state` and the filters. Logins are expected to match LOGIN_FILTER and the text not to
 * hold SCOPE_QUALIFIER.
 */
function searchQuery(type: string, state: string[], filters: SearchFilters<string>): string {
  const parts = [type, ...filters.repos.map((slug) => `repo:${slug}`), ...state];
  const label = filters.label.trim().replaceAll('"', "");
  if (label) parts.push(`label:"${label}"`);
  if (filters.assignee.trim()) parts.push(`assignee:${filters.assignee.trim()}`);
  if (filters.author.trim()) parts.push(`author:${filters.author.trim()}`);
  if (filters.noLabel) parts.push("no:label");
  if (filters.noAssignee) parts.push("no:assignee");
  if (filters.text.trim()) parts.push(filters.text.trim());
  return parts.join(" ");
}

/** The GitHub search query behind the issue browser. */
export function issueSearchQuery(filters: IssueFilters): string {
  return searchQuery("is:issue", filters.state === "all" ? [] : [`state:${filters.state}`], filters);
}

/** The GitHub search query behind the pull request browser; "closed" means closed without merging. */
export function pullSearchQuery(filters: PullFilters): string {
  const state = { open: ["state:open"], merged: ["is:merged"], closed: ["state:closed", "is:unmerged"], all: [] };
  return searchQuery("is:pr", state[filters.state], filters);
}

/** The fields an issue and a pull request share, from a REST issue (from search or read by number). */
function foundItem(item: Json): Omit<FoundIssue, "state"> {
  return {
    slug: String(item.repository_url).replace(/^https:\/\/api\.github\.com\/repos\//, ""),
    number: item.number,
    title: item.title,
    url: item.html_url,
    updatedAt: item.updated_at,
    author: item.user?.login ?? null,
    assignees: (item.assignees ?? []).map((user: Json) => user.login),
    labels: (item.labels ?? []).map((label: Json) => ({ name: label.name, color: label.color })),
  };
}

/** A REST issue as the issue browser lists it, or null when it is a pull request. */
function foundIssue(item: Json): FoundIssue | null {
  if (item.pull_request) return null;
  return { ...foundItem(item), state: item.state === "closed" ? "closed" : "open" };
}

/** A REST issue that is a pull request as the pull request browser lists it, or null when it is not one. */
function foundPull(item: Json): FoundPull | null {
  if (!item.pull_request) return null;
  const state = item.pull_request.merged_at ? "merged" : item.state === "closed" ? "closed" : "open";
  return { ...foundItem(item), state, isDraft: Boolean(item.draft) };
}

/**
 * One page (from 1) of the issues matching `filters`, in the order of `filters.sort`. Text that is
 * an issue number reads that issue of each repo instead, whatever the other filters say, since
 * GitHub search does not match numbers. Search results are not cached: nearly every search is a
 * new address, so they would only fill the cache.
 */
export function searchIssues(filters: IssueFilters, page: number): Promise<IssueSearchPage> {
  return search(issueSearchQuery(filters), filters, page, foundIssue);
}

/**
 * One page of the pull requests matching `filters`, as `searchIssues` reads issues, with whether
 * each open one merges without conflicts and how its checks stand. Search does not say, so GitHub is
 * asked once more for the page; when that fails the page comes without them.
 */
export async function searchPulls(filters: PullFilters, page: number, queue = false): Promise<PullSearchPage> {
  const ids = new Map<string, string>();
  const result = await search(pullSearchQuery(filters), filters, page, (item) => {
    const pull = foundPull(item);
    if (pull?.state === "open" && typeof item.node_id === "string") ids.set(pull.url, item.node_id);
    return pull;
  });
  const inScope = result.items.flatMap((pull) => ids.get(pull.url) ?? []);
  const states = await openStates(inScope, queue).catch(() => new Map<string, OpenState>());
  return {
    ...result,
    ...(queue ? { readAt: Date.now() } : {}),
    items: result.items.map((pull) => {
      const state = states.get(ids.get(pull.url) ?? "");
      return state ? { ...pull, ...state } : pull;
    }),
  };
}

/** What GitHub search does not say of an open pull request. */
type OpenState = Pick<FoundPull, "mergeable" | "checks" | "stack" | "queue"> &
  Partial<Pick<FoundPull, "state" | "isDraft">>;

/**
 * Whether pull requests, by GraphQL node id, merge without conflicts, their checks and their place in
 * a stack; one query for them all.
 */
async function openStates(ids: string[], queue: boolean): Promise<Map<string, OpenState>> {
  if (ids.length === 0) return new Map();
  const queueFields = queue
    ? `state isDraft headRefOid baseRefName mergeStateStatus reviewDecision
       reviewRequests(first: 1) { totalCount }
       autoMergeRequest { enabledAt }
       repository {
         viewerPermission isArchived mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed
         defaultBranchRef { target { ... on Commit { statusCheckRollup { state } } } }
       }`
    : "";
  const payload = await graphql(
    `query PullMergeable($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on PullRequest {
          id mergeable ${STACK_PLACE_FIELDS}
          ${queueFields}
          commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        }
      }
    }`,
    { ids },
  );
  const nodes = (payload.data?.nodes ?? []) as (Json | null)[];
  return new Map(
    nodes.flatMap((node): [string, OpenState][] => {
      if (typeof node?.id !== "string") return [];
      const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup;
      const open: OpenState = {
        mergeable: mergeableOf(node.mergeable),
        checks: checkState(rollup?.state),
        stack: stackPlace(node),
      };
      if (!queue) return [[node.id, open]];
      if (node.state === "CLOSED" || node.state === "MERGED") {
        return [[node.id, { state: node.state === "CLOSED" ? "closed" : "merged" }]];
      }
      const repo = node.repository;
      if (node.state === "OPEN" && typeof node.mergeStateStatus === "string" && repo) {
        open.isDraft = node.isDraft === true;
        if (!rollup && repo.defaultBranchRef?.target?.statusCheckRollup) open.checks = "EXPECTED";
        open.queue = {
          headSha: node.headRefOid,
          baseRef: node.baseRefName,
          mergeState: node.mergeStateStatus,
          reviewDecision: node.reviewDecision ?? null,
          reviewRequests: node.reviewRequests?.totalCount ?? null,
          autoMerge: Boolean(node.autoMergeRequest),
          canMerge:
            !repo.isArchived &&
            ["ADMIN", "MAINTAIN", "WRITE"].includes(repo.viewerPermission) &&
            Boolean(repo.mergeCommitAllowed || repo.squashMergeAllowed || repo.rebaseMergeAllowed),
        };
      }
      return [[node.id, open]];
    }),
  );
}

/** A page of the search `query`, keeping what `read` turns into an item of the repos of `filters`. */
async function search<Item extends { slug: string }>(
  query: string,
  filters: SearchFilters<string>,
  page: number,
  read: (item: Json) => Item | null,
): Promise<SearchPage<Item>> {
  const number = ISSUE_NUMBER.exec(filters.text.trim())?.[1];
  if (number) {
    if (page > 1) return { total: 0, items: [], hasMore: false, incomplete: false };
    const found = await Promise.all(filters.repos.map((slug) => itemByNumber(slug, Number(number), read)));
    const items = found.filter((item) => item !== null);
    return { total: items.length, items, hasMore: false, incomplete: false };
  }
  const q = encodeURIComponent(query);
  const [field, order] = (filters.sort ?? "updated").split("-");
  const sort = `sort=${field}&order=${order === "asc" ? "asc" : "desc"}`;
  const path = `/search/issues?q=${q}&${sort}&per_page=${ISSUE_PAGE_SIZE}&page=${page}`;
  if (path.length > MAX_SEARCH_PATH) throw new Error("Too many repositories for one search; pick a repository");
  const body = await restGet(null, path);
  const asked = new Set(filters.repos.map((slug) => slug.toLowerCase()));
  const items = ((body.items ?? []) as Json[])
    .map(read)
    // whatever the text holds, only items of the asked kind and repos are handed out
    .filter((item): item is Item => item !== null && asked.has(item.slug.toLowerCase()));
  const total: number = body.total_count ?? 0;
  return {
    total,
    items,
    // counted from what GitHub matched, so items left out above never hide a page
    hasMore: page * ISSUE_PAGE_SIZE < Math.min(total, SEARCH_LIMIT),
    incomplete: Boolean(body.incomplete_results),
  };
}

/** Issue `number` of the repo `slug` as `read` takes it, or null when there is none or `read` refuses it. */
async function itemByNumber<Item>(
  slug: string,
  number: number,
  read: (item: Json) => Item | null,
): Promise<Item | null> {
  const response = await request(`${API}/repos/${slug}/issues/${number}`);
  if (response.status === 404 || response.status === 410) return null;
  if (!response.ok) throw new Error(`GitHub responded ${response.status} ${response.statusText}`);
  return read((await response.json()) as Json);
}

/**
 * The GitHub searches behind the inbox, each with the reason it finds. `@me` is the account of the
 * token, so items are found among all of a repo's, not only among the newest the overview reads.
 * Review requests are those made of the viewer by name, as on the Reviews tab; team requests are
 * left out. Search wants `is:issue` or `is:pr` in every query, so mentions take one of each.
 */
const INBOX_SEARCHES: { reason: InboxReason; q: string }[] = [
  { reason: "assigned", q: "is:issue is:open archived:false assignee:@me" },
  { reason: "review-requested", q: "is:pr is:open archived:false user-review-requested:@me" },
  { reason: "mentioned", q: "is:issue is:open archived:false mentions:@me" },
  { reason: "mentioned", q: "is:pr is:open archived:false mentions:@me" },
];

/** Items read per inbox search, the most recently updated: one page, as large as GitHub allows. */
const INBOX_PER_SEARCH = 100;

/**
 * The search addresses behind the inbox: each of INBOX_SEARCHES over all of GitHub, without the
 * board's repos (see ADR 0006); fetchInbox drops the items of other repos.
 */
export function inboxPaths(): { reason: InboxReason; path: string }[] {
  return INBOX_SEARCHES.map(({ reason, q }) => ({
    reason,
    path: `/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${INBOX_PER_SEARCH}`,
  }));
}

/**
 * The viewer's inbox in the repos `slugs`: open issues assigned to them, pull requests waiting for
 * their review, and open items that mention them, newest first, each once with all its reasons.
 * Each search reads the newest items of all of GitHub, so items of repos not on the board take room
 * in its page too. `leftOut` counts the matches past the page each search reads, in any repo (an
 * item two searches match past their pages counts twice). A search GitHub did not finish fails the
 * whole read, so no item seems to have left. Searches are revalidated by ETag, so a poll that finds
 * nothing new costs little.
 */
export async function fetchInbox(cache: Cache, slugs: string[]): Promise<{ items: InboxItem[]; leftOut: number }> {
  const valid = slugs.filter(isSlug);
  if (valid.length === 0) return { items: [], leftOut: 0 };
  const asked = new Set(valid.map((slug) => slug.toLowerCase()));
  // one after another, as searches are sent anyway, so a failure stops the rest
  const answers: { reason: InboxReason; body: Json }[] = [];
  for (const { reason, path } of inboxPaths()) answers.push({ reason, body: await restGet(cache, path) });
  const found = new Map<string, InboxItem>();
  let leftOut = 0;
  for (const { reason, body } of answers) {
    if (body?.incomplete_results) throw new Error("GitHub ran out of time searching your inbox");
    const items = (body?.items ?? []) as Json[];
    leftOut += Math.max(0, (body?.total_count ?? 0) - items.length);
    for (const item of items) {
      const { slug, number, title, url, updatedAt, author } = foundItem(item);
      // whatever GitHub answers, only items of the repos asked about are handed out
      if (!asked.has(slug.toLowerCase())) continue;
      const known = found.get(url);
      if (known) {
        if (!known.reasons.includes(reason)) known.reasons.push(reason);
        continue;
      }
      const kind = item.pull_request ? "pull" : "issue";
      found.set(url, { slug, number, kind, title, url, updatedAt, author, reasons: [reason] });
    }
  }
  const order = Object.keys(INBOX_REASONS);
  const items = [...found.values()]
    .map((item) => ({ ...item, reasons: item.reasons.sort((a, b) => order.indexOf(a) - order.indexOf(b)) }))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return { items, leftOut };
}

/** The last complete notifications read, for Last-Modified revalidation and GitHub's poll interval. */
let notificationPoll: { token: string; modified: string | null; nextAt: number; issues: IssueNotification[] } | null =
  null;

/** Issue targeted by an unread assignment or mention. The subject points to the issue even for comment mentions. */
function issueNotification(thread: Json): IssueNotification | null {
  const reason = thread?.reason;
  const subject = thread?.subject;
  if (thread?.unread !== true || (reason !== "assign" && reason !== "mention") || subject?.type !== "Issue")
    return null;
  const slug = thread.repository?.full_name;
  const match =
    typeof subject.url === "string" &&
    /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)$/i.exec(subject.url);
  if (!isSlug(slug) || !match || match[1]?.toLowerCase() !== slug.toLowerCase()) return null;
  const number = Number(match[2]);
  if (!Number.isSafeInteger(number) || typeof thread.id !== "string" || !thread.id || typeof subject.title !== "string")
    return null;
  return {
    threadId: thread.id,
    reason,
    lastReadAt: typeof thread.last_read_at === "string" ? thread.last_read_at : null,
    slug,
    number,
    title: subject.title,
  };
}

/** Read the complete unread notifications feed into memory, following GitHub's pagination and polling headers. */
async function readIssueNotifications(): Promise<IssueNotification[]> {
  const auth = await token();
  const previous = notificationPoll?.token === auth ? notificationPoll : null;
  if (previous && Date.now() < previous.nextAt) return previous.issues;
  const path = `${API}/notifications?is_done=false&per_page=50`;
  let response = await request(`${path}&page=1`, {
    headers: previous?.modified ? { "If-Modified-Since": previous.modified } : {},
  });
  const nextAt = Date.now() + (Number(response.headers.get("x-poll-interval")) || 0) * 1000;
  if (response.status === 304 && previous) {
    previous.nextAt = nextAt;
    return previous.issues;
  }
  const modified = response.headers.get("last-modified");
  const issues: IssueNotification[] = [];
  for (let page = 1; ; page += 1) {
    if (!response.ok)
      throw new GitHubError(response.status, `GitHub responded ${response.status} ${response.statusText}`);
    const threads: unknown = await response.json();
    if (!Array.isArray(threads)) throw new Error("GitHub returned an invalid notifications list");
    for (const thread of threads) {
      const issue = issueNotification(thread);
      if (issue) issues.push(issue);
    }
    if (!response.headers.get("link")?.includes('rel="next"')) break;
    response = await request(`${path}&page=${page + 1}`);
  }
  notificationPoll = { token: auth, modified, nextAt, issues };
  return issues;
}

/** Unread issue assignments and mentions for the authenticated user, limited to the requested board repos. */
export async function fetchIssueNotifications(slugs: string[]): Promise<IssueNotification[]> {
  const asked = new Set(slugs.filter(isSlug).map((slug) => slug.toLowerCase()));
  if (asked.size === 0) return [];
  const issues = await shared("issue notifications", readIssueNotifications);
  return issues.filter((item) => asked.has(item.slug.toLowerCase()));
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
