import type { FoundPull, GreenMerge } from "./types.ts";

/** The groups of the PR queue, in the order shown on the board. */
export const PULL_QUEUE_GROUPS = {
  review: "Review now",
  respond: "Respond to review",
  checks: "Fix CI",
  conflicts: "Resolve conflicts",
  update: "Update branch",
  merge: "Ready to merge",
  draft: "Finish draft",
  waiting: "Waiting on others",
} as const;

type Group = keyof typeof PULL_QUEUE_GROUPS;

interface Entry {
  pull: FoundPull;
  reason: string;
}

function nextAction(pull: FoundPull, requestedReview: boolean, merge: GreenMerge | undefined): [Group, string] {
  if (requestedReview) {
    return pull.isDraft
      ? ["waiting", "The author is still working on a draft"]
      : ["review", "Your review was requested"];
  }
  if (pull.isDraft) return ["draft", "Mark ready when the changes are ready for review"];
  const detail = pull.queue;
  if (!detail || pull.checks === undefined) return ["waiting", "GitHub details are unavailable"];
  if (detail.reviewDecision === "CHANGES_REQUESTED") return ["respond", "A reviewer requested changes"];
  if (pull.checks === "FAILURE" || pull.checks === "ERROR") return ["checks", "One or more checks failed"];
  if (pull.mergeable === "CONFLICTING" || detail.mergeState === "DIRTY") {
    return ["conflicts", `Conflicts with ${detail.baseRef}`];
  }
  if (detail.mergeState === "BEHIND") return ["update", `GitHub requires an update from ${detail.baseRef}`];
  if (pull.stack && pull.stack.position > 1) return ["waiting", "A pull request lower in the stack must merge first"];
  if (detail.autoMerge) return ["waiting", "GitHub auto-merge is on"];
  if (
    merge?.state === "waiting" &&
    merge.headSha === detail.headSha &&
    (merge.baseRef === undefined || merge.baseRef === detail.baseRef)
  ) {
    return ["waiting", "Merge when green is on"];
  }
  if (detail.reviewDecision === "REVIEW_REQUIRED") return ["waiting", "GitHub requires a review"];
  if ((detail.reviewRequests ?? 0) > 0 && detail.reviewDecision !== "APPROVED")
    return ["waiting", "Waiting for requested reviews"];
  if (pull.checks === "PENDING") return ["waiting", "Checks are running"];
  if (pull.checks === "EXPECTED") return ["waiting", "Waiting for checks to report"];
  if (detail.mergeState === "BLOCKED") return ["waiting", "GitHub branch rules are blocking the merge"];
  if (detail.mergeState === "UNSTABLE") return ["waiting", "GitHub reports that some checks are still outstanding"];
  if (pull.mergeable === "MERGEABLE" && (detail.mergeState === "CLEAN" || detail.mergeState === "HAS_HOOKS")) {
    return detail.canMerge
      ? ["merge", `GitHub reports it can merge into ${detail.baseRef}`]
      : ["waiting", "Merging is unavailable with your repository access or settings"];
  }
  return ["waiting", "Waiting for GitHub to determine merge readiness"];
}

/** Group authored PRs and review requests once each, excluding PRs GitHub has since closed. */
export function groupPullQueue(
  authored: FoundPull[],
  reviews: FoundPull[],
  merges: ReadonlyMap<string, GreenMerge>,
): Map<Group, Entry[]> {
  const groups = new Map<Group, Entry[]>();
  const seen = new Set<string>();
  for (const [pulls, requestedReview] of [
    [authored, false],
    [reviews, true],
  ] as const) {
    for (const pull of pulls) {
      const key = `${pull.slug.toLowerCase()}#${pull.number}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (pull.state !== "open" || (requestedReview && pull.queue?.reviewRequests === 0)) continue;
      const [group, reason] = nextAction(pull, requestedReview, merges.get(key));
      const list = groups.get(group) ?? [];
      list.push({ pull, reason });
      groups.set(group, list);
    }
  }
  for (const entries of groups.values()) entries.sort((a, b) => b.pull.updatedAt.localeCompare(a.pull.updatedAt));
  return groups;
}
