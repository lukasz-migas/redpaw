/**
 * Dependency updates (ADR 0022): what a Renovate or Dependabot pull request updates, read from its
 * title, the groups of pull requests that make the same update, and which of them a batch may act on.
 */

import { DEP_BOTS, type DepGroup, type DepPull, type FoundPull, type MergePreview } from "./types.ts";

/** A conventional-commit prefix, such as `chore(deps): ` or `build(deps-dev): `. */
const PREFIX = /^[\w-]+(?:\([^)]*\))?!?:\s*/;

/** Notes Renovate adds at the end of a title: `[SECURITY]`, `(major)`, ` - autoclosed`. */
const SUFFIX = /\s*(?:\[[^\]]*\]|\((?:major|minor|patch)\)|- autoclosed)$/i;

/** Dependabot: `Bump hono from 4.13.23 to 4.13.24`, optionally `in /web`. */
const DEPENDABOT = /^bump (\S+) from \S+ to (\S+?)(?: in \S+)?$/i;

/** Renovate: `Update dependency hono to v4.13.24`, `update actions/checkout action to v5`. */
const RENOVATE = /^update (.+?) to (v?\d\S*)$/i;

/** The kind of package Renovate names before the package itself. */
const RENOVATE_KIND =
  /^(?:dependency|dependencies|rust crate|module|docker image|docker tag|helm release|github action|npm package|python package)\s+/i;

/** Dependabot's directory note on a title it names no single package in: `across 1 directory`. */
const DIRECTORY = /\s+(?:in \S+|across \d+ director(?:y|ies))/gi;

/** The package and target version a bot's pull request title names; `to` is null when it names none. */
export function parseUpdate(title: string): { name: string; to: string | null } {
  let text = title.trim().replace(PREFIX, "");
  for (let before = ""; before !== text; ) {
    before = text;
    text = text.replace(SUFFIX, "");
  }
  const bump = DEPENDABOT.exec(text);
  if (bump) return { name: bump[1] as string, to: (bump[2] as string).replace(/^v/, "") };
  const update = RENOVATE.exec(text);
  if (update) {
    const name = (update[1] as string).replace(RENOVATE_KIND, "").replace(/\s+action$/i, "");
    return { name, to: (update[2] as string).replace(/^v/, "") };
  }
  return { name: text.replace(DIRECTORY, ""), to: null };
}

/**
 * Bot pull requests grouped by the update they make, the group with the most pull requests first,
 * then by name. Names are matched ignoring case; a group takes the spelling of its first pull request.
 */
export function groupUpdates(pulls: DepPull[]): DepGroup[] {
  const groups = new Map<string, DepGroup>();
  for (const pull of pulls) {
    const { name, to } = parseUpdate(pull.title);
    const key = `${name.toLowerCase()}\n${to ?? ""}`;
    const group = groups.get(key);
    if (group) group.pulls.push(pull);
    else groups.set(key, { name, to, pulls: [pull] });
  }
  for (const group of groups.values()) {
    group.pulls.sort((a, b) => a.slug.localeCompare(b.slug) || a.number - b.number);
  }
  return [...groups.values()].sort((a, b) => b.pulls.length - a.pulls.length || a.name.localeCompare(b.name));
}

/** Where a bot pull request stands, for the tab and for picking what a batch may act on. */
export type DepState = "ready" | "pending" | "failing" | "conflict" | "draft";

/** Where a bot pull request stands. No checks at all counts as ready, as GitHub would merge it. */
export function depState(pull: Pick<DepPull, "isDraft" | "mergeable" | "checks">): DepState {
  if (pull.isDraft) return "draft";
  if (pull.mergeable === "CONFLICTING") return "conflict";
  if (pull.checks === "FAILURE" || pull.checks === "ERROR") return "failing";
  if (pull.checks === "PENDING" || pull.checks === "EXPECTED") return "pending";
  return "ready";
}

/** The pull requests of a group that a batch merge may take: green, and in a repo that allows some merge method. */
export function mergeable(group: DepGroup): DepPull[] {
  return group.pulls.filter((pull) => depState(pull) === "ready" && pull.mergeMethod !== null);
}

/**
 * The pull requests of a group that auto-merge can be turned on for: checks still running, in a
 * repo that allows auto-merge, and not on already. GitHub refuses auto-merge on one it could merge now.
 */
export function autoMergeable(group: DepGroup): DepPull[] {
  return group.pulls.filter(
    (pull) => depState(pull) === "pending" && pull.autoMergeAllowed && !pull.autoMerge && pull.mergeMethod !== null,
  );
}

/**
 * Whether a login is Renovate's or Dependabot's, for picking their pull requests in a list. It goes
 * by the name alone; the server asks GitHub whether the author is a bot before it approves one.
 */
export function isDepBot(login: string | null): boolean {
  return DEP_BOTS.some((bot) => bot === login?.replace(/\[bot\]$/, ""));
}

/**
 * Whether a listed pull request is a dependency update a batch merge would take: open, a bot's, and
 * green as far as the list knows. `checks` missing means they were not read, and none at all counts
 * as green only in a repo that runs none (`hasChecks` false).
 */
export function isGreenUpdate(pull: FoundPull, hasChecks: boolean): boolean {
  const { checks, mergeable = "UNKNOWN", isDraft } = pull;
  if (pull.state !== "open" || !isDepBot(pull.author) || checks === undefined) return false;
  return depState({ isDraft, mergeable, checks: checks === null && hasChecks ? "EXPECTED" : checks }) === "ready";
}

/** Why a batch merge leaves out a pull request picked for it, or null when it is ready to merge. */
export function notReady(pull: MergePreview): string | null {
  if (!pull.open) return "no longer open";
  if (pull.mergeMethod === null) return "the repository allows no merge method";
  if (pull.changesRequested && !pull.bot) return "a review asks for changes";
  const reasons: Record<DepState, string | null> = {
    ready: null,
    pending: pull.checks === "EXPECTED" ? "checks have not registered yet" : "checks still running",
    failing: "checks failing",
    conflict: "conflicts with its base branch",
    draft: "a draft",
  };
  const why = reasons[depState(pull)];
  if (why) return why;
  if (pull.mergeState === "BEHIND") return "behind its base branch, which must be up to date to merge";
  if (pull.mergeState === "UNSTABLE") return "some checks are not green";
  // the approval a batch gives a bot's may lift it
  if (pull.mergeState === "BLOCKED" && (!pull.bot || pull.approved)) {
    return "branch protection blocks it (a required review or check is missing)";
  }
  return null;
}
