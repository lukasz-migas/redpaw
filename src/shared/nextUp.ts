/**
 * The "Next up" queue behind Needs attention (ADR 0032): one ranked list of what waits for the
 * viewer, each with its next action. Pure functions, so the page and the tests share them.
 */

import { type Attention, type AttentionScope, isFailing, isUnseen, namesOf, type RepoRow } from "./board.ts";
import type { Collision, CollisionSide, GreenMerge, InboxItem, PullSummary, QueueMark } from "./types.ts";

/** What to do about an item, most pressing first: the order of the queue. */
export const QUEUE_ACTIONS = {
  "fix-main": "Fix CI",
  review: "Review",
  "address-review": "Address review",
  "fix-pull": "Fix checks",
  resolve: "Resolve conflicts",
  merge: "Merge",
  collision: "Check overlap",
  mention: "Read mention",
  assigned: "Pick up",
} as const;
export type QueueAction = keyof typeof QUEUE_ACTIONS;
const ORDER = Object.keys(QUEUE_ACTIONS) as QueueAction[];

/** The other side of a collision, as one side sees it. */
export interface Overlap {
  with: CollisionSide;
  files: string[];
}

/** One thing that waits for the viewer. */
export interface QueueItem {
  /** The action and what it is about; the key its mark is kept under. */
  id: string;
  action: QueueAction;
  row: RepoRow;
  kind: "repo" | "pull" | "issue" | "worktree";
  /** Its page on GitHub; "" for a worktree. */
  url: string;
  /** The number of a pull request or issue. */
  number: number | null;
  title: string;
  author: string | null;
  /** When it last changed, ISO 8601; "" when that is not known. */
  updatedAt: string;
  /** What "Done" was said about; when it changes, the item comes back. */
  version: string;
  /** The inbox item it covers, if any. */
  inbox: InboxItem | null;
  /** Work in progress that conflicts with it. */
  overlaps: Overlap[];
}

/** The parts of an item that its source does not have to give. */
type Draft = Pick<QueueItem, "action" | "row" | "kind" | "url" | "title" | "version"> &
  Partial<Omit<QueueItem, "id">> & { key?: string };

/** What one of the viewer's own pull requests wants from them, or null while it waits for others. */
function ownPullAction(
  pull: PullSummary,
  merging: boolean,
): "address-review" | "fix-pull" | "resolve" | "merge" | null {
  if (pull.reviewDecision === "CHANGES_REQUESTED") return "address-review";
  if (isFailing(pull.checks)) return "fix-pull";
  if (pull.mergeable === "CONFLICTING") return "resolve";
  if (merging || pull.autoMerge || (pull.checks !== "SUCCESS" && pull.checks !== null)) return null;
  // without a required review, one the viewer asked for is still worth waiting for
  const reviewed = pull.reviewDecision === "APPROVED" || (!pull.reviewDecision && pull.reviewRequested.length === 0);
  return reviewed ? "merge" : null;
}

/**
 * The collisions that concern the viewer, by the side they can act on: one of their pull requests,
 * or a worktree branch without one. When both sides are theirs, the pair is listed once, under the
 * one furthest from landing: a branch without a pull request, else the newer pull request.
 */
function ownCollisions(
  collisions: Collision[],
  viewer: string | null,
): { side: CollisionSide; of: Collision; overlap: Overlap }[] {
  const me = viewer?.toLowerCase();
  const mine = ({ pull }: CollisionSide) => !pull || (me !== undefined && pull.author?.toLowerCase() === me);
  return collisions.flatMap((pair) => {
    const sides = [pair.a, pair.b].filter(mine);
    const age = (side: CollisionSide) => side.pull?.number ?? Number.POSITIVE_INFINITY;
    const side = sides.length === 2 && age(pair.a) > age(pair.b) ? pair.a : sides.at(-1);
    if (!side) return [];
    return [{ side, of: pair, overlap: { with: side === pair.a ? pair.b : pair.a, files: pair.files } }];
  });
}

/**
 * Everything that waits for the viewer, most pressing action first, then what they have not seen,
 * then the newest change. Something that waits for several reasons is listed once, under the first.
 */
export function buildQueue(
  { failingCi, reviewRequested, myPulls, inbox }: Attention,
  rows: RepoRow[],
  {
    viewer,
    collisions = [],
    greenMerges = [],
    seen = {},
  }: {
    viewer: string | null;
    collisions?: Collision[];
    greenMerges?: GreenMerge[];
    seen?: Record<string, string>;
  },
): QueueItem[] {
  const drafts: Draft[] = [];
  for (const row of failingCi) {
    drafts.push({
      action: "fix-main",
      row,
      kind: "repo",
      url: row.remote?.url ?? "",
      title: `${row.owner}/${row.name}`,
      version: row.remote?.defaultBranchSha ?? "",
    });
  }
  const ofPull = (row: RepoRow, pull: PullSummary, action: QueueAction, version: string): Draft => ({
    action,
    row,
    kind: "pull",
    url: pull.url,
    number: pull.number,
    title: pull.title,
    author: pull.author,
    updatedAt: pull.updatedAt,
    version,
  });
  for (const { row, pull } of reviewRequested) drafts.push(ofPull(row, pull, "review", pull.updatedAt));
  const merging = new Set(
    greenMerges.filter(({ state }) => state === "waiting").map(({ slug, number }) => `${slug.toLowerCase()}#${number}`),
  );
  for (const { row, pull } of myPulls) {
    // a merge keeps the name its repo had when it was set, perhaps before a rename
    const waiting = namesOf(row).some((name) => merging.has(`${name}#${pull.number}`));
    const action = ownPullAction(pull, waiting);
    if (action) drafts.push(ofPull(row, pull, action, action === "address-review" ? pull.updatedAt : pull.headSha));
  }
  for (const { row, item } of inbox) {
    const action = item.reasons.includes("review-requested")
      ? "review"
      : item.reasons.includes("mentioned")
        ? "mention"
        : "assigned";
    const { kind, url, number, title, author, updatedAt } = item;
    drafts.push({ action, row, kind, url, number, title, author, updatedAt, version: updatedAt, inbox: item });
  }
  const byKey = new Map(rows.map((row) => [row.key, row]));
  for (const { side, of, overlap } of ownCollisions(collisions, viewer)) {
    const row = byKey.get(of.slug?.toLowerCase() ?? of.clone);
    if (!row) continue;
    drafts.push({
      action: "collision",
      row,
      kind: side.pull ? "pull" : "worktree",
      url: side.pull?.url ?? "",
      number: side.pull?.number ?? null,
      title: side.pull?.title ?? side.branch,
      author: side.pull?.author ?? null,
      version: `${side.sha} ${overlap.with.sha}`,
      overlaps: [overlap],
      key: side.pull?.url ?? `${of.clone}:${side.branch}`,
    });
  }

  const items = new Map<string, QueueItem>();
  drafts.sort((a, b) => ORDER.indexOf(a.action) - ORDER.indexOf(b.action));
  for (const { key: named, ...draft } of drafts) {
    const key = named ?? draft.url;
    const held = items.get(key);
    if (held) {
      held.inbox ??= draft.inbox ?? null;
      held.overlaps.push(...(draft.overlaps ?? []));
      if (held.action === "collision" && draft.action === "collision") held.version += ` ${draft.version}`;
      continue;
    }
    items.set(key, {
      number: null,
      author: null,
      updatedAt: "",
      inbox: null,
      ...draft,
      overlaps: [...(draft.overlaps ?? [])],
      id: `${draft.action}:${key}`,
    });
  }
  const unseen = ({ inbox: item }: QueueItem) => Number(item !== null && isUnseen(item, seen));
  return [...items.values()].sort(
    (a, b) =>
      ORDER.indexOf(a.action) - ORDER.indexOf(b.action) ||
      unseen(b) - unseen(a) ||
      b.updatedAt.localeCompare(a.updatedAt),
  );
}

/** Whether an item counts on the tab: a review, mention or issue only does until it is seen. */
export function isWaiting({ action, inbox }: QueueItem, seen: Record<string, string>): boolean {
  const settled = action === "review" || action === "mention" || action === "assigned";
  return !(settled && inbox && !isUnseen(inbox, seen));
}

/** Whether an item is snoozed for now, or was done and has not changed since. */
export function isPutAway(item: QueueItem, marks: Record<string, QueueMark>, now: number): boolean {
  const mark = marks[item.id];
  if (!mark) return false;
  return mark.until ? now < Date.parse(mark.until) : mark.version === item.version;
}

/**
 * The items a filter of the tab shows. Reasons are those of the inbox, so only items in it match
 * one. An item that is not in the inbox cannot be marked seen, and always counts as unseen.
 */
export function scopeQueue(queue: QueueItem[], scope: AttentionScope, seen: Record<string, string>): QueueItem[] {
  const repos = new Set(scope.repos.map((slug) => slug.toLowerCase()));
  return queue.filter(
    ({ row, inbox }) =>
      (repos.size === 0 || namesOf(row).some((name) => repos.has(name))) &&
      (scope.reasons.length === 0 || inbox?.reasons.some((reason) => scope.reasons.includes(reason))) &&
      (!scope.unseen || !inbox || isUnseen(inbox, seen)),
  );
}

/** The times an item can be snoozed until, from `now`: later today, tomorrow and next week at 9:00. */
export function snoozeTimes(now: Date): { label: string; until: Date }[] {
  const morning = (days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9);
  return [
    { label: "For 3 hours", until: new Date(now.getTime() + 3 * 3_600_000) },
    { label: "Until tomorrow", until: morning(1) },
    // Monday, a week from now on a Monday itself
    { label: "Until next week", until: morning((8 - now.getDay()) % 7 || 7) },
  ];
}
