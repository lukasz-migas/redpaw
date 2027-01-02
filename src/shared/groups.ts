/**
 * Repo groups (#112): named sets of repos that the board can be narrowed to. Shared by the page,
 * which filters every tab, and the server, which narrows bulk actions and standups to a group.
 */

import { remoteKey } from "./board.ts";
import type { ActivityItem, RemoteRepo, RepoGroup } from "./types.ts";

/** Longest name of a group. */
export const MAX_GROUP_NAME = 40;

/** An entry of a group that takes every repo of an owner, such as "acme/*". */
const OWNER_ENTRY = /^[\w.-]+\/\*$/;

/** True for an "owner/*" entry, which takes every repo of that owner. */
export function isOwnerEntry(entry: string): boolean {
  return OWNER_ENTRY.test(entry);
}

/** The group entry that takes every repo of `owner`, now and later. */
export function ownerEntry(owner: string): string {
  return `${owner.toLowerCase()}/*`;
}

/**
 * The "owner/*" entry of `group` that takes the repo `key`, or null. Keys of clones without GitHub
 * are absolute paths, which never start with an owner name.
 */
export function ownerEntryFor(group: RepoGroup, key: string): string | null {
  const slash = key.indexOf("/");
  if (slash <= 0 || key.indexOf("/", slash + 1) >= 0) return null;
  const entry = `${key.slice(0, slash).toLowerCase()}/*`;
  return group.repos.includes(entry) ? entry : null;
}

/** True when the repo with row key `key` is in `group`, by name or through its owner. */
export function inGroup(group: RepoGroup, key: string): boolean {
  return group.repos.includes(key) || ownerEntryFor(group, key) !== null;
}

/** The group called `name`, or null when there is none or no name is given. */
export function findGroup(groups: readonly RepoGroup[], name: string | null | undefined): RepoGroup | null {
  if (!name) return null;
  return groups.find((group) => group.name === name) ?? null;
}

/** The rows in `group`, or every row when there is no group. */
export function groupRows<T extends { key: string }>(rows: T[], group: RepoGroup | null): T[] {
  return group ? rows.filter((row) => inGroup(group, row.key)) : rows;
}

/** The groups the repo `key` is in. */
export function groupsOf(groups: readonly RepoGroup[], key: string): RepoGroup[] {
  return groups.filter((group) => inGroup(group, key));
}

/** `group` with the repo `key` named in it, or no longer named. An owner entry is left alone. */
export function withMember(group: RepoGroup, key: string, member: boolean): RepoGroup {
  const others = group.repos.filter((entry) => entry !== key);
  return { ...group, repos: member ? [...others, key] : others };
}

/** `groups` with the group called `name` replaced by `next`; null removes it. */
export function replaceGroup(groups: readonly RepoGroup[], name: string, next: RepoGroup | null): RepoGroup[] {
  return groups.flatMap((group) => (group.name !== name ? [group] : next ? [next] : []));
}

/** Why `name` cannot name a new or renamed group, or null when it can. `current` is the group's own name. */
export function groupNameProblem(groups: readonly RepoGroup[], name: string, current?: string): string | null {
  const clean = name.trim();
  if (!clean) return "Give the group a name";
  if (clean.length > MAX_GROUP_NAME) return `At most ${MAX_GROUP_NAME} characters`;
  const lower = clean.toLowerCase();
  if (groups.some((group) => group.name !== current && group.name.toLowerCase() === lower)) {
    return "A group has that name";
  }
  return null;
}

/** The board row key of the repo an activity item belongs to: its clone for a commit, else its slug in `remote`. */
export function activityKey(item: Pick<ActivityItem, "key" | "repo">, remote: Record<string, RemoteRepo> = {}): string {
  return item.key ?? remoteKey(remote, item.repo);
}

/** The activity items of the repos in `group`, or every item when there is no group. */
export function activityInGroup<T extends Pick<ActivityItem, "key" | "repo">>(
  items: T[],
  group: RepoGroup | null,
  remote?: Record<string, RemoteRepo>,
): T[] {
  return group ? items.filter((item) => inGroup(group, activityKey(item, remote))) : items;
}
