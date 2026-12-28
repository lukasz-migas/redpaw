/**
 * The mark on the browser tab: a dot on its icon and in its title while the board has changes that
 * came in since the user last looked at the page (ADR 0012). Browsers differ in what they show, so
 * both are set: a pinned tab shows only its icon, and Safari may keep the first icon it loaded but
 * follows the title.
 */

import { useEffect, useRef, useState } from "react";
import type { RepoRow } from "../shared/board.ts";
import { APP_NAME, type CheckState, type RemoteRepo } from "../shared/types.ts";
import type { Alert } from "./alerts.ts";

/** The tab icons, by whether there are changes not looked at yet; built by scripts/build-icons.sh. */
const TAB_ICONS = { seen: "/favicon-tab.svg", changed: "/favicon-tab-changed.svg" } as const;

/** Whether checks ended since `before`. Those that only started, or are read as missing, do not count. */
function checksEnded(before: CheckState, after: CheckState): boolean {
  return after !== before && (after === "SUCCESS" || after === "FAILURE" || after === "ERROR");
}

/** Whether an issue or pull request opened, closed or changed, or checks ended, in one repo. */
function remoteChanged(before: RemoteRepo, after: RemoteRepo): boolean {
  if (before.pullCount !== after.pullCount || before.issueCount !== after.issueCount) return true;
  if (checksEnded(before.defaultBranchChecks, after.defaultBranchChecks)) return true;
  const issues = new Map(before.issues.map((issue) => [issue.number, issue.updatedAt]));
  if (after.issues.some((issue) => issues.get(issue.number) !== issue.updatedAt)) return true;
  const pulls = new Map(before.pulls.map((pull) => [pull.number, pull]));
  return after.pulls.some((pull) => {
    const was = pulls.get(pull.number);
    return !was || was.updatedAt !== pull.updatedAt || checksEnded(was.checks, pull.checks);
  });
}

/**
 * Whether something on GitHub changed between two looks at the board. Local edits do not count, as
 * they are mostly the user's own and would keep the mark on. Neither does a repo that was just added
 * or shown, nor one that could not be read at either look.
 */
export function boardChanged(before: RepoRow[], after: RepoRow[]): boolean {
  const known = new Map(before.map((row) => [row.key, row]));
  return after.some((row) => {
    const was = known.get(row.key);
    if (!was || was === row || !was.remote || !row.remote || was.remote.error || row.remote.error) return false;
    return remoteChanged(was.remote, row.remote);
  });
}

/** The page title: a dot while there are changes not looked at yet, then the number of alerts behind the bell. */
export function tabTitle(changed: boolean, alerts: number): string {
  return `${changed ? "• " : ""}${alerts > 0 ? `(${alerts}) ` : ""}${APP_NAME}`;
}

/** Whether the user is not looking at the page: another tab or another window is in front. */
function isAway(): boolean {
  return document.hidden || !document.hasFocus();
}

/**
 * Mark the browser tab when the board changes or an alert comes in while the user is away, until
 * they are back. `rows` is null until GitHub has been read, so opening the page is quiet.
 */
export function useTabMark(rows: RepoRow[] | null, alerts: Alert[]): void {
  const [changed, setChanged] = useState(false);
  const previous = useRef<{ rows: RepoRow[] | null; newest: Alert | undefined }>({ rows: null, newest: undefined });
  const newest = alerts[0];

  useEffect(() => {
    const before = previous.current;
    previous.current = { rows, newest };
    const alerted = newest !== undefined && newest !== before.newest;
    if (!alerted && !(before.rows && rows && boardChanged(before.rows, rows))) return;
    if (isAway()) setChanged(true);
  }, [rows, newest]);

  useEffect(() => {
    // shown again is enough: the focus may still be in the address bar
    const look = () => {
      if (!document.hidden) setChanged(false);
    };
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, []);

  useEffect(() => {
    document.title = tabTitle(changed, alerts.length);
  }, [changed, alerts.length]);

  useEffect(() => {
    const icon = document.querySelector('link[rel="icon"][type="image/svg+xml"]');
    icon?.setAttribute("href", changed ? TAB_ICONS.changed : TAB_ICONS.seen);
  }, [changed]);
}
