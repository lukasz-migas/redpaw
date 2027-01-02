/**
 * Merge when green (ADR 0025): pull requests the user set to merge once their checks pass. Where
 * GitHub's own auto-merge can wait for them (the repo allows it and branch protection is waiting),
 * GitHub is asked to; otherwise redpaw keeps the pull request and merges it itself, at the head the
 * user saw, from the board's polling, so only while a page is open.
 */

import { remoteKey } from "../shared/board.ts";
import type { CheckState, GreenMerge, MergeMethod } from "../shared/types.ts";
import { afterMergeInBackground } from "./afterMerge.ts";
import type { Board } from "./board.ts";
import type { Cache } from "./config.ts";
import { checkState, graphql, type Json, RateLimitError } from "./github.ts";
import { type ActionHistory, Refusal } from "./history.ts";
import {
  enablePullAutoMerge,
  lowestBelow,
  MergeNotDone,
  mergeMethodsOf,
  mergePull,
  STACK_FIELD,
  stackedAbove,
} from "./pulls.ts";

/** How often the waiting pull requests are read while a page is shown, and while every page is hidden. */
const CHECK_EVERY_MS = 60_000;
const HIDDEN_CHECK_EVERY_MS = 180_000;
/** How long a merged or stopped one stays in the snapshot, so pages can say what happened. */
const ENDED_KEEP_MS = 60 * 60_000;
/** How long one GitHub took but had not merged yet is left alone before it is tried again. */
const NOT_DONE_HOLD_MS = 10 * 60_000;
const CACHE_KEY = "greenMerges";
/**
 * How long a head with no checks at all must stay that way, across reads, before it counts as
 * having none. GitHub has no rollup in the moments after a push, and a repo whose workflows run only
 * on pull requests, or whose default branch tip skipped CI, gives no hint that checks are coming.
 * The tradeoff: a repo with no CI merges this much later; one whose checks take longer than this to
 * register can still merge early.
 */
export const NO_CHECKS_GRACE_MS = 2 * 60_000;

const PULL_QUERY = `
query GreenMergePull($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed viewerDefaultMergeMethod
    viewerPermission
    defaultBranchRef { target { ... on Commit { statusCheckRollup { state } } } }
    pullRequest(number: $number) {
      title state isDraft headRefOid baseRefName mergeable mergeStateStatus reviewDecision
      autoMergeRequest { enabledAt }
      ${STACK_FIELD}
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    }
  }
}`;

/** A pull request as GitHub has it now, with what deciding needs. */
export interface PullRead {
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  headSha: string;
  baseRef: string;
  /** GitHub's `mergeStateStatus`, such as CLEAN, BLOCKED or BEHIND. */
  mergeState: string;
  reviewDecision: string | null;
  /**
   * A head with no checks in a repo whose default branch has some is EXPECTED: they have not
   * registered yet. Null means none were found; the merger waits NO_CHECKS_GRACE_MS before trusting it.
   */
  checks: CheckState;
  autoMerge: boolean;
  autoMergeAllowed: boolean;
  /** Allowed merge methods, the viewer's default first. */
  methods: MergeMethod[];
  canMerge: boolean;
  /** The lowest open pull request of its GitHub stack, when that is another one, which must merge first. */
  stackedOn: number | null;
}

/** Read one pull request now; null when GitHub has no such pull request. */
export async function readPull(slug: string, number: number): Promise<PullRead | null> {
  const [owner, name] = slug.split("/");
  const payload = await graphql(PULL_QUERY, { owner, name, number });
  const repository = payload.data?.repository;
  const pull: Json = repository?.pullRequest;
  if (!pull) {
    if (payload.errors?.length && !/could not resolve/i.test(String(payload.errors[0]?.message))) {
      throw new Error(payload.errors[0].message);
    }
    return null;
  }
  const rollup = pull.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? null;
  const hasChecks = Boolean(repository.defaultBranchRef?.target?.statusCheckRollup);
  return {
    title: String(pull.title ?? ""),
    state: pull.state,
    isDraft: Boolean(pull.isDraft),
    headSha: String(pull.headRefOid ?? ""),
    baseRef: String(pull.baseRefName ?? ""),
    mergeState: String(pull.mergeStateStatus ?? "UNKNOWN"),
    reviewDecision: pull.reviewDecision ?? null,
    checks: rollup || !hasChecks ? checkState(rollup?.state) : "EXPECTED",
    autoMerge: Boolean(pull.autoMergeRequest),
    autoMergeAllowed: repository.autoMergeAllowed === true,
    methods: mergeMethodsOf(repository),
    canMerge: ["ADMIN", "MAINTAIN", "WRITE"].includes(String(repository.viewerPermission)),
    stackedOn: lowestBelow(pull, number),
  };
}

/** What to do with a waiting pull request, from how GitHub has it now. */
export type Verdict =
  | { kind: "merge" }
  | { kind: "wait"; note: string }
  | { kind: "stop"; note: string }
  | { kind: "merged"; note: string };

/**
 * What to do with a waiting pull request. It is merged only at the head it was set at, with every
 * check passed, and when GitHub reports it CLEAN or HAS_HOOKS: BLOCKED is never merged, as an
 * admin's merge through the API would go past branch protection. A push past the head, or another
 * base branch, stops it, so nothing is merged that, or where, the user did not see; failed checks
 * only make it wait, for a rerun.
 */
export function decide(merge: Pick<GreenMerge, "headSha" | "baseRef">, now: PullRead | null): Verdict {
  if (!now) return { kind: "stop", note: "GitHub no longer has it" };
  if (now.state === "MERGED") return { kind: "merged", note: "Merged on GitHub" };
  if (now.state === "CLOSED") return { kind: "stop", note: "It was closed" };
  if (now.headSha !== merge.headSha)
    return { kind: "stop", note: "New commits were pushed; set it again to merge them" };
  if (merge.baseRef !== undefined && now.baseRef !== merge.baseRef)
    return { kind: "stop", note: `It now goes into ${now.baseRef}; set it again to merge it there` };
  // GitHub rebases it once the one below is merged, and the new head would stop it anyway
  if (now.stackedOn !== null) return { kind: "stop", note: stackedAbove(now.stackedOn) };
  if (now.isDraft) return { kind: "wait", note: "It is a draft" };
  if (now.checks === "FAILURE" || now.checks === "ERROR") {
    return { kind: "wait", note: "Its checks failed; a rerun that passes merges it" };
  }
  if (now.checks === "PENDING" || now.checks === "EXPECTED") return { kind: "wait", note: "Waiting for its checks" };
  if (now.reviewDecision === "CHANGES_REQUESTED") return { kind: "wait", note: "Changes were requested" };
  switch (now.mergeState) {
    case "CLEAN":
    case "HAS_HOOKS":
      return { kind: "merge" };
    // both need a new head, which stops it anyway
    case "DIRTY":
      return { kind: "stop", note: "It has conflicts with its base branch; fix them, then set it again" };
    case "BEHIND":
      return { kind: "stop", note: "It must be up to date with its base branch; update it, then set it again" };
    case "BLOCKED":
      return { kind: "wait", note: "Branch protection still wants a review or a check" };
    case "UNSTABLE":
      return { kind: "wait", note: "Some of its checks are not green" };
    default:
      return { kind: "wait", note: "Waiting for GitHub to work out whether it can be merged" };
  }
}

/** How a pull request was set to merge: by GitHub's auto-merge, or kept by redpaw. */
export type SetResult = { via: "github" | "redpaw"; method: MergeMethod; summary: string };

/** The GitHub calls the merger makes; tests pass their own. */
export interface GreenMergeGitHub {
  read: (slug: string, number: number) => Promise<PullRead | null>;
  merge: (slug: string, number: number, method: MergeMethod, headSha: string) => Promise<void>;
  autoMerge: (slug: string, number: number, method: MergeMethod, headSha: string) => Promise<void>;
}

const GITHUB: GreenMergeGitHub = { read: readPull, merge: mergePull, autoMerge: enablePullAutoMerge };

const keyOf = (slug: string, number: number) => `${slug.toLowerCase()}#${number}`;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logCheckFailure(error: unknown): void {
  console.error(`Checking merges waiting for checks failed: ${message(error)}`);
}

/**
 * The pull requests set to merge when green. Waiting ones are kept in `cache.db`, so a restart
 * keeps them; they are read on the board's polling (`tick`), which runs only while a page is open.
 */
export class GreenMerger {
  private readonly board: Board;
  private readonly cache: Cache;
  private readonly history: ActionHistory;
  private readonly github: GreenMergeGitHub;
  /** By lower-cased `slug#number`, waiting first-come, then those that ended recently. */
  private readonly merges = new Map<string, GreenMerge>();
  /** `slug#number` of the one being merged right now. */
  private merging: string | null = null;
  private checkedAt = 0;
  private checking: Promise<void> | null = null;
  /** Another check was asked for while one ran. */
  private again = false;
  /** By `slug#number`, the head last read with no checks and when it was first read so; memory only. */
  private readonly noChecksSince = new Map<string, { headSha: string; at: number }>();
  /**
   * By `slug#number`, until when (ms since epoch) its merge is not tried again, and recorded as
   * failed, on each read: a rate limit refused it (ADR 0028), or GitHub is still making it (ADR
   * 0034). Memory only.
   */
  private readonly heldUntil = new Map<string, number>();

  constructor(board: Board, cache: Cache, history: ActionHistory, github: GreenMergeGitHub = GITHUB) {
    this.board = board;
    this.cache = cache;
    this.history = history;
    this.github = github;
    for (const merge of cache.get<GreenMerge[]>(CACHE_KEY) ?? []) {
      if (merge.state === "waiting") this.merges.set(keyOf(merge.slug, merge.number), merge);
    }
    board.greenMerger = this;
    if (this.merges.size > 0) this.publish();
  }

  /** The waiting ones and those that ended in the last hour. */
  list(): GreenMerge[] {
    return [...this.merges.values()];
  }

  /**
   * Set a pull request to merge once its checks pass, at `headSha`, the head the user saw. GitHub's
   * auto-merge is used when the repo allows it and branch protection is waiting for something;
   * otherwise redpaw keeps it, when the settings allow. Throws a Refusal, before any write, on one
   * that moved, is not open, is a draft, already has auto-merge, that the viewer cannot merge, or that
   * redpaw would stop at once (conflicts, or behind a base it must be up to date with).
   */
  async set(
    slug: string,
    number: number,
    headSha: string,
    asked: MergeMethod | null,
    beforeSet?: () => Promise<void>,
  ): Promise<SetResult> {
    const now = await this.github.read(slug, number);
    if (!now) throw new Refusal("Pull request not found");
    if (now.state !== "OPEN") throw new Refusal(`It is already ${now.state.toLowerCase()}`);
    if (now.headSha !== headSha) throw new Refusal("It has new commits since you looked; look again");
    if (now.isDraft) throw new Refusal("It is a draft; mark it ready for review first");
    if (now.autoMerge) throw new Refusal("GitHub's auto-merge is already on");
    if (!now.canMerge) throw new Refusal("You cannot merge pull requests in this repository");
    const method = asked && now.methods.includes(asked) ? asked : now.methods[0];
    if (!method) throw new Refusal("The repository allows no merge method");
    const useGitHub = now.autoMergeAllowed && now.mergeState === "BLOCKED";
    if (!useGitHub && !this.board.config.mergeWhenGreen) {
      throw new Refusal("GitHub cannot wait for its checks here; turn on merge when green in the settings");
    }
    if (!useGitHub) {
      const verdict = decide({ headSha }, now);
      if (verdict.kind === "stop") throw new Refusal(verdict.note);
    }
    if (beforeSet) {
      if (now.checks !== "FAILURE")
        throw new Refusal(
          "The checks are not failing. Try again with 'Rerun failed GitHub Actions workflows' unchecked.",
        );
      await beforeSet();
    }
    if (useGitHub) {
      await this.github.autoMerge(slug, number, method, headSha);
      return { via: "github", method, summary: `Turned on auto-merge for #${number} (${method})` };
    }
    const verdict = decide({ headSha }, now);
    const key = keyOf(slug, number);
    this.merges.delete(key); // one that ended before goes to the end, as a new one
    this.merges.set(key, {
      slug,
      number,
      title: now.title,
      headSha,
      baseRef: now.baseRef,
      method,
      state: "waiting",
      note: verdict.kind === "merge" ? "Its checks passed" : null,
      since: new Date().toISOString(),
      endedAt: null,
    });
    this.save();
    this.publish();
    void this.checkSoon().catch(logCheckFailure);
    return { via: "redpaw", method, summary: `Set #${number} to merge when its checks pass (${method})` };
  }

  /** Whether it is being merged right now, which `stop` no longer prevents. */
  isMerging(slug: string, number: number): boolean {
    return this.merging === keyOf(slug, number);
  }

  /** Stop a waiting one; false when it was not waiting. */
  stop(slug: string, number: number): boolean {
    const merge = this.merges.get(keyOf(slug, number));
    if (merge?.state !== "waiting") return false;
    this.merges.delete(keyOf(slug, number));
    this.noChecksSince.delete(keyOf(slug, number));
    this.heldUntil.delete(keyOf(slug, number));
    this.save();
    this.publish();
    return true;
  }

  /**
   * Called on each tick of the board's polling. Reads the waiting ones when due, and stops every one
   * when merge when green was turned off in the settings.
   */
  tick(seen: boolean, now = Date.now()): void {
    const waiting = this.list().filter((merge) => merge.state === "waiting");
    if (!this.board.config.mergeWhenGreen && waiting.length > 0) {
      for (const merge of waiting) this.end(merge, "stopped", "Merge when green was turned off in the settings");
      this.save();
      this.publish();
      return;
    }
    if (this.dropEnded(now)) this.publish();
    if (waiting.length === 0 || this.checking) return;
    if (now - this.checkedAt >= (seen ? CHECK_EVERY_MS : HIDDEN_CHECK_EVERY_MS))
      void this.checkSoon().catch(logCheckFailure);
  }

  /** Read the waiting ones now, or once the check under way ends. Resolves when the check is done. */
  checkSoon(): Promise<void> {
    if (this.checking) {
      this.again = true;
      return this.checking;
    }
    this.checking = (async () => {
      try {
        do {
          this.again = false;
          this.checkedAt = Date.now();
          await this.checkAll();
        } while (this.again);
      } finally {
        this.checking = null;
      }
    })();
    return this.checking;
  }

  /** Each waiting one in turn: read, then merge, wait or stop. A read that fails leaves it waiting. */
  private async checkAll(): Promise<void> {
    const merged: string[] = [];
    for (const merge of this.list()) {
      if (merge.state !== "waiting") continue;
      const { remote } = this.board.snapshot;
      if (!remote[remoteKey(remote, merge.slug)]) {
        this.end(merge, "stopped", "Its repository is no longer on the board");
        continue;
      }
      let verdict: Verdict;
      try {
        verdict = decide(merge, this.withGrace(merge, await this.github.read(merge.slug, merge.number)));
      } catch (error) {
        merge.note = `Could not read it from GitHub: ${message(error)}`;
        continue;
      }
      // stopped meanwhile, by the user or by the setting turned off
      const stopped = this.merges.get(keyOf(merge.slug, merge.number)) !== merge || merge.state !== "waiting";
      if (stopped || !this.board.config.mergeWhenGreen) continue;
      if (verdict.kind === "wait") merge.note = verdict.note;
      else if (verdict.kind === "stop") this.end(merge, "stopped", verdict.note);
      else if (verdict.kind === "merged") {
        this.end(merge, "merged", verdict.note);
        if (merge.accepted) {
          afterMergeInBackground(this.board, this.history, merge);
          merged.push(merge.slug);
        }
      }
      // its note already says what holds it back
      else if ((this.heldUntil.get(keyOf(merge.slug, merge.number)) ?? 0) > Date.now()) continue;
      else if (await this.mergeNow(merge)) merged.push(merge.slug);
    }
    this.save();
    this.publish();
    if (merged.length > 0) void this.board.refreshRemote(merged, { inbox: true }).catch(() => undefined);
  }

  /**
   * The read, with a head that has had no checks for less than NO_CHECKS_GRACE_MS (counted from the
   * first read that found none, so a restart starts it again) still waiting for them, as EXPECTED.
   */
  private withGrace(merge: GreenMerge, read: PullRead | null, now = Date.now()): PullRead | null {
    const key = keyOf(merge.slug, merge.number);
    if (!read || read.checks !== null) {
      this.noChecksSince.delete(key);
      return read;
    }
    const seen = this.noChecksSince.get(key);
    if (!seen || seen.headSha !== read.headSha) this.noChecksSince.set(key, { headSha: read.headSha, at: now });
    const since = this.noChecksSince.get(key)?.at ?? now;
    return now - since >= NO_CHECKS_GRACE_MS ? read : { ...read, checks: "EXPECTED" };
  }

  /**
   * Merge a waiting one, recorded in the action history; one GitHub refuses stops with GitHub's
   * reason. A rate limit only makes it wait (ADR 0028): GitHub changed nothing, and the next read
   * tries it again. So does a merge GitHub took but has not made yet: a later read finds it merged.
   */
  private async mergeNow(merge: GreenMerge): Promise<boolean> {
    this.merging = keyOf(merge.slug, merge.number);
    try {
      await this.history.record(
        {
          type: "pull.merge",
          summary: `Merge #${merge.number} (${merge.method}) once its checks passed`,
          repo: merge.slug,
          target: `#${merge.number}`,
          link: { page: "pull", slug: merge.slug, number: merge.number },
        },
        async (fields) => {
          await this.github.merge(merge.slug, merge.number, merge.method, merge.headSha);
          fields.summary = `Merged #${merge.number} (${merge.method}) once its checks passed`;
        },
      );
      afterMergeInBackground(this.board, this.history, merge);
      this.end(merge, "merged", `Merged (${merge.method}) once its checks passed`);
      return true;
    } catch (error) {
      if (error instanceof RateLimitError) {
        merge.note = `${error.message}; it stays waiting`;
        this.heldUntil.set(keyOf(merge.slug, merge.number), error.until);
      } else if (error instanceof MergeNotDone) {
        merge.note = error.message;
        merge.accepted = true;
        this.heldUntil.set(keyOf(merge.slug, merge.number), Date.now() + NOT_DONE_HOLD_MS);
      } else this.end(merge, "stopped", `GitHub refused the merge: ${message(error)}`);
      return false;
    } finally {
      this.merging = null;
    }
  }

  private end(merge: GreenMerge, state: "merged" | "stopped", note: string): void {
    merge.state = state;
    merge.note = note;
    merge.endedAt = new Date().toISOString();
    this.noChecksSince.delete(keyOf(merge.slug, merge.number));
    this.heldUntil.delete(keyOf(merge.slug, merge.number));
  }

  /** Drop those that ended over ENDED_KEEP_MS ago; true when any went. */
  private dropEnded(now: number): boolean {
    let dropped = false;
    for (const [key, merge] of this.merges) {
      if (merge.endedAt && now - Date.parse(merge.endedAt) > ENDED_KEEP_MS) {
        this.merges.delete(key);
        dropped = true;
      }
    }
    return dropped;
  }

  /** Keep the waiting ones; those that ended live only in memory. */
  private save(): void {
    this.cache.set(
      CACHE_KEY,
      this.list().filter((merge) => merge.state === "waiting"),
    );
  }

  /** Send the list to the board's snapshot, as copies, since a snapshot value is never changed in place. */
  private publish(): void {
    this.board.setGreenMerges(this.list().map((merge) => ({ ...merge })));
  }
}
