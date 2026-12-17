/**
 * Alerts: what changed on the board while the page was open (ADR 0012), the steps of a release
 * run that need the user (ADR 0021), and pull requests merged or stopped by merge when green (ADR 0025). They are worked out in the browser from two looks at the
 * board, so nothing is sent while the page is closed. Retries of rate-limited writes (ADR 0028) are
 * the exception: they run with every page closed, so those that ended since this browser last
 * looked alert when a page opens. Issue assignments and mentions come from unread GitHub notifications.
 * New commits to pull show once a fetch, often the background one (ADR 0030), puts a branch behind.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { type Attention, localKey } from "../shared/board.ts";
import { waitingForYou } from "../shared/releaseRun.ts";
import {
  APP_NAME,
  DONE_BY_HAND,
  describeRetry,
  type GreenMerge,
  type IssueNotification,
  type IssueNotificationFeed,
  type LocalRepo,
  type PinState,
  type ReleaseRun,
  type RetryItem,
  type RunRepo,
  type RunSummary,
} from "../shared/types.ts";
import { runTone, type Tone } from "./components/status.tsx";
import { issueHref, lastTabHref, pullHref, repoHref, runHref, tabHref } from "./route.ts";

type IssueAlertKind = IssueNotification["reason"];
export type IssueAlertPreferences = Record<IssueAlertKind, boolean>;

/** What an alert is about, for its icon. */
export type AlertMark = Tone | "review" | "release" | "commits" | IssueAlertKind;

export interface Alert {
  /** Also stops the browser from showing the same notification twice. */
  id: string;
  mark: AlertMark;
  title: string;
  body: string;
  /** The page of this app that shows what happened. */
  href: string;
}

/** Alerts shown as toasts at once; the oldest goes when another comes. */
export const MAX_ALERT_TOASTS = 3;
/** How long an alert stays as a toast; it stays in the list behind the bell. */
export const ALERT_TOAST_MS = 8_000;

/** The parts of the board that are watched; null while a part has not loaded yet. */
export interface Watched {
  pins: PinState[] | null;
  reviews: Attention["reviewRequested"] | null;
  /** The release run; null when there is none, undefined while the board has not loaded. */
  run?: ReleaseRun | null;
  /** Pull requests set to merge when green; null or left out while the board has not loaded. */
  merges?: GreenMerge[] | null;
  /** The retry queue (ADR 0028); null or left out while the board has not loaded. */
  retries?: RetryItem[] | null;
  /** Unread issue notifications, absent until GitHub has answered. */
  issueNotifications?: IssueNotificationFeed;
  /** The clones of the repos shown; null or left out until the first local scan. */
  local?: LocalRepo[] | null;
}

/** What a repo of a run waits for the user to do, so the same wait alerts only once. */
function waitKey(repo: RunRepo): string {
  if (repo.problem) return `problem:${repo.problem.message}`;
  if (repo.phase === "bump") {
    const todo = repo.bumps.filter((bump) => bump.state === "todo").map((bump) => bump.upstream);
    return `bump:${todo.join(",")}`;
  }
  return "manual";
}

/** The alert of a repo of a run that waits for the user. */
function runAlert(run: ReleaseRun, repo: RunRepo): Alert {
  const base = { id: `release:${run.id}:${repo.key}:${waitKey(repo)}`, href: lastTabHref("releases") };
  if (repo.problem) {
    return {
      ...base,
      mark: "bad",
      title: `${repo.name}: ${repo.problem.kind === "failed" ? "a release step failed" : "check its tag push"}`,
      body: repo.problem.message,
    };
  }
  if (repo.phase === "bump") {
    const todo = repo.bumps.filter((bump) => bump.state === "todo");
    return {
      ...base,
      mark: "release",
      title: `Raise ${repo.name}'s requirements`,
      body: todo.map((bump) => `${bump.package}>=${bump.version} in ${bump.file}`).join(", "),
    };
  }
  return {
    ...base,
    mark: "release",
    title: `Release ${repo.name} ${repo.tag} on GitHub`,
    body: "Then say it is released in the release run",
  };
}

const OUTCOMES: Record<string, string> = { running: "started", success: "passed", failure: "failed" };

function runState(run: RunSummary): string {
  return run.status === "completed" ? (run.conclusion ?? "completed") : "running";
}

/**
 * What is worth telling the user between two looks at the board: the latest run of a pinned
 * workflow started or finished, or a review was newly requested. A part that had not loaded
 * before gives no alerts, so opening the page is quiet.
 */
export function diffAlerts(before: Watched, after: Watched): Alert[] {
  const alerts: Alert[] = [];
  if (before.pins && after.pins) {
    const known = new Map(before.pins.map((state) => [state.pin.id, state.runs[0]]));
    for (const { pin, runs } of after.pins) {
      const run = runs[0];
      if (!run || !known.has(pin.id)) continue; // a pin that was just added has nothing to compare
      const was = known.get(pin.id);
      const state = runState(run);
      if (was && was.id === run.id && runState(was) === state) continue;
      alerts.push({
        id: `run:${pin.id}:${run.id}:${state}`,
        mark: runTone(run),
        title: `${pin.workflowName} ${OUTCOMES[state] ?? state}`,
        body: `${pin.slug} on ${pin.branch}`,
        href: runHref(pin.slug, run.id),
      });
    }
  }
  if (before.reviews && after.reviews) {
    const known = new Set(before.reviews.map(({ row, pull }) => `${row.key}#${pull.number}`));
    for (const { row, pull } of after.reviews) {
      if (known.has(`${row.key}#${pull.number}`) || !row.remote) continue;
      alerts.push({
        id: `review:${row.key}#${pull.number}`,
        mark: "review",
        title: "Review requested",
        body: `${row.remote.slug} #${pull.number}: ${pull.title}`,
        href: pullHref(row.remote.slug, pull.number),
      });
    }
  }
  // a run that was just started alerts too, but not one already there when the page opened
  if (before.run !== undefined && after.run) {
    const run = after.run;
    const same = before.run?.id === run.id ? before.run : null;
    const was = new Map(waitingForYou(same).map((repo) => [repo.key, waitKey(repo)]));
    for (const repo of waitingForYou(run)) {
      if (was.get(repo.key) !== waitKey(repo)) alerts.push(runAlert(run, repo));
    }
    if (same?.state === "running" && run.state === "finished") {
      alerts.push({
        id: `release:${run.id}:finished`,
        mark: "ok",
        title: "Release run finished",
        body: run.repos.map((repo) => repo.name).join(", "),
        href: lastTabHref("releases"),
      });
    }
  }
  // one that was waiting at the last look and has merged or stopped since
  if (before.merges && after.merges) {
    const waiting = new Set(
      before.merges.filter((merge) => merge.state === "waiting").map((merge) => `${merge.slug}#${merge.number}`),
    );
    for (const merge of after.merges) {
      if (merge.state === "waiting" || !waiting.has(`${merge.slug}#${merge.number}`)) continue;
      alerts.push({
        id: `merge:${merge.slug}#${merge.number}:${merge.headSha}:${merge.state}`,
        mark: merge.state === "merged" ? "ok" : "bad",
        title: merge.state === "merged" ? `Merged #${merge.number}` : `#${merge.number} will not merge when green`,
        body: `${merge.slug}: ${merge.note ?? merge.title}`,
        href: pullHref(merge.slug, merge.number),
      });
    }
  }
  return alerts;
}

/** Repos with new commits in one look from which their alerts are put together as one. */
const GROUP_COMMIT_ALERTS = 4;

/** Each branch of a clone that tracks an upstream, by worktree, branch and upstream, with its head and how far behind it is. */
function trackedBranches(repo: LocalRepo): Map<string, { branch: string; head: string | null; behind: number }> {
  const branches = new Map<string, { branch: string; head: string | null; behind: number }>();
  for (const tree of repo.worktrees) {
    if (tree.error || !tree.branch || !tree.upstream) continue;
    branches.set(`${tree.path}\0${tree.branch}\0${tree.upstream}`, { ...tree, branch: tree.branch });
  }
  const idle = repo.idleDefault;
  if (idle?.upstream) branches.set(`\0${idle.name}\0${idle.upstream}`, { ...idle, branch: idle.name });
  return branches;
}

/**
 * Branches that were up to date with their upstream at the last look and are behind it now: a
 * fetch brought commits pushed from elsewhere. One alert per repo, or one for all of them when
 * GROUP_COMMIT_ALERTS or more repos have some at once. A clone or branch not there at the last
 * look gives none, and neither does one that was behind already.
 */
export function commitAlerts(before: LocalRepo[], after: LocalRepo[]): Alert[] {
  const was = new Map(before.map((repo) => [repo.path, repo]));
  const alerts: Alert[] = [];
  for (const repo of after) {
    const old = was.get(repo.path);
    if (!old || repo.error) continue;
    const oldBranches = trackedBranches(old);
    const behind = [...trackedBranches(repo)]
      .filter(([key, branch]) => branch.behind > 0 && oldBranches.get(key)?.behind === 0)
      .map(([, branch]) => branch);
    if (behind.length === 0) continue;
    alerts.push({
      // the head too: after a pull, the same count behind again is a new alert
      id: `commits:${repo.path}:${behind.map((branch) => `${branch.branch}@${branch.head}+${branch.behind}`).join(",")}`,
      mark: "commits",
      title: `${repo.name}: new commits to pull`,
      body: behind
        .map((branch) => `${branch.branch} is ${branch.behind} commit${branch.behind === 1 ? "" : "s"} behind`)
        .join(", "),
      href: repoHref(localKey(repo)),
    });
  }
  if (alerts.length < GROUP_COMMIT_ALERTS) return alerts;
  return [
    {
      id: alerts.map((alert) => alert.id).join(";"),
      mark: "commits",
      title: `New commits to pull in ${alerts.length} repos`,
      body: alerts.map((alert) => alert.title.slice(0, alert.title.lastIndexOf(":"))).join(", "),
      href: tabHref("repos"),
    },
  ];
}

/**
 * Remember every observed issue notification, including muted ones. The first read of each repo is a quiet baseline.
 * GitHub can retain a thread's reason across unrelated updates, so alert again for that reason only
 * after its read marker changes.
 */
export function issueAlerts(
  feed: IssueNotificationFeed,
  previousRepos: string[] | undefined,
  seen: Set<string>,
  enabled: IssueAlertPreferences,
): Alert[] {
  const knownRepos = new Set(previousRepos);
  const alerts: Alert[] = [];
  for (const { threadId, reason, lastReadAt, slug, number, title } of feed.items) {
    const id = `issue:${threadId}:${reason}:${lastReadAt ?? ""}`;
    if (seen.has(id)) continue;
    seen.add(id);
    if (!knownRepos.has(slug.toLowerCase()) || !enabled[reason]) continue;
    alerts.push({
      id,
      mark: reason,
      title: reason === "assign" ? "Issue assigned to you" : "You were mentioned in an issue",
      body: `${slug} #${number}: ${title}`,
      href: issueHref(slug, number),
    });
  }
  return alerts;
}

/**
 * Retries (ADR 0028) that ended by themselves and are not in `seen`: how each went. One the user
 * cancelled or did by hand gives none, as the user did that.
 */
export function retryAlerts(retries: RetryItem[], seen: ReadonlySet<string>): Alert[] {
  const alerts: Alert[] = [];
  for (const item of retries) {
    if (!item.endedAt || seen.has(item.id) || item.state === "cancelled" || item.note === DONE_BY_HAND) continue;
    const what = describeRetry(item);
    const title =
      item.state === "done"
        ? `Retried ${what}`
        : item.state === "not-needed"
          ? `Did not retry ${what}`
          : `Could not retry ${what}`;
    alerts.push({
      id: `retry:${item.id}:${item.state}`,
      mark: item.state === "done" ? "ok" : item.state === "not-needed" ? "off" : "bad",
      title,
      body: `${item.slug}: ${item.note}`,
      href: pullHref(item.slug, item.number),
    });
  }
  return alerts;
}

/**
 * The alerts of retries that ended since the page's previous look at the queue (`before`). On the
 * page's first look (`before` null), those that ended since this browser last looked, also while no
 * page was open: all but the ids in `stored`, the list the browser keeps, which is not a list on the
 * browser's very first look, so that one only remembers. Later looks leave `stored` out, as another
 * open page of the browser may have stored the same ones already, and each open page alerts.
 */
export function endedRetryAlerts(
  before: RetryItem[] | null | undefined,
  retries: RetryItem[],
  stored: unknown,
): Alert[] {
  if (before) return retryAlerts(retries, new Set(before.filter((item) => item.endedAt).map((item) => item.id)));
  return Array.isArray(stored) ? retryAlerts(retries, new Set(stored.map(String))) : [];
}

const RETRIES_SEEN_KEY = `${APP_NAME}.retriesSeen`;

/** The alerts of retries that ended since `before` (endedRetryAlerts); they are then remembered as seen. */
function unseenRetryAlerts(before: RetryItem[] | null | undefined, retries: RetryItem[]): Alert[] {
  let stored: unknown = null;
  try {
    if (!before) stored = JSON.parse(localStorage.getItem(RETRIES_SEEN_KEY) ?? "null");
  } catch {
    // not readable: as on a first look
  }
  const alerts = endedRetryAlerts(before, retries, stored);
  const ended = retries.filter((item) => item.endedAt);
  try {
    // only those the server still keeps, so the list stays short
    localStorage.setItem(RETRIES_SEEN_KEY, JSON.stringify(ended.map((item) => item.id)));
  } catch {
    // private browsing: they alert again in the next page
  }
  return alerts;
}

const NOTIFY_KEY = `${APP_NAME}.notify`;
const ISSUE_ALERTS_KEY = `${APP_NAME}.issueAlerts`;
const COMMIT_ALERTS_KEY = `${APP_NAME}.commitAlerts`;

function readCommitAlerts(): boolean {
  try {
    return localStorage.getItem(COMMIT_ALERTS_KEY) !== "0";
  } catch {
    return true;
  }
}

function readIssueAlertPreferences(): IssueAlertPreferences {
  try {
    return {
      assign: localStorage.getItem(`${ISSUE_ALERTS_KEY}.assign`) !== "0",
      mention: localStorage.getItem(`${ISSUE_ALERTS_KEY}.mention`) !== "0",
    };
  } catch {
    return { assign: true, mention: true };
  }
}

/** Whether this browser can show notifications from a page at all. Phones mostly cannot. */
export function canNotify(): boolean {
  return typeof Notification !== "undefined";
}

function wantsNotifications(): boolean {
  try {
    return canNotify() && Notification.permission === "granted" && localStorage.getItem(NOTIFY_KEY) === "1";
  } catch {
    return false;
  }
}

function show(alert: Alert): void {
  try {
    const notification = new Notification(alert.title, { body: alert.body, tag: alert.id });
    notification.onclick = () => {
      window.focus();
      window.location.hash = alert.href;
      notification.close();
    };
  } catch {
    // Chrome on Android has the API but refuses it outside a service worker; the badge still shows
  }
}

/**
 * Collect alerts as the board changes, newest first, and show them as browser notifications when
 * the user turned those on. The count is also put in the page title.
 */
export function useAlerts(watched: Watched): {
  alerts: Alert[];
  /** The newest alerts, shown as toasts for a few seconds. */
  toasts: Alert[];
  dismissToast: (id: string) => void;
  clear: () => void;
  notify: boolean;
  /** Turn notifications on or off; resolves to false when the browser refused permission. */
  setNotify: (on: boolean) => Promise<boolean>;
  issueAlertPreferences: IssueAlertPreferences;
  /** Turn one kind of issue alert on or off for this browser. */
  setIssueAlert: (kind: IssueAlertKind, on: boolean) => void;
  /** Alerts for new commits to pull are on in this browser. */
  commitAlertsOn: boolean;
  setCommitAlerts: (on: boolean) => void;
} {
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [toasts, setToasts] = useState<Alert[]>([]);
  const [notify, setNotifyState] = useState(wantsNotifications);
  const [issueAlertPreferences, setIssueAlertPreferences] = useState(readIssueAlertPreferences);
  const [commitAlertsOn, setCommitAlertsState] = useState(readCommitAlerts);
  const previous = useRef<Watched>({ pins: null, reviews: null, run: undefined, merges: null });
  const seenIssues = useRef(new Set<string>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const { pins, reviews, run, merges, retries, issueNotifications, local } = watched;

  const dismissToast = useCallback((id: string) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setToasts((old) => old.filter((toast) => toast.id !== id));
  }, []);

  useEffect(() => {
    const fresh = [
      ...diffAlerts(previous.current, { pins, reviews, run, merges }),
      ...(retries && retries !== previous.current.retries ? unseenRetryAlerts(previous.current.retries, retries) : []),
    ];
    if (issueNotifications && issueNotifications !== previous.current.issueNotifications) {
      fresh.push(
        ...issueAlerts(
          issueNotifications,
          previous.current.issueNotifications?.repos,
          seenIssues.current,
          issueAlertPreferences,
        ),
      );
    }
    const before = previous.current.local;
    if (commitAlertsOn && before && local && local !== before) fresh.push(...commitAlerts(before, local));
    previous.current = { pins, reviews, run, merges, retries, issueNotifications, local };
    if (fresh.length === 0) return;
    setAlerts((old) => [...fresh, ...old].slice(0, 50));
    setToasts((old) =>
      [...fresh, ...old.filter((toast) => !fresh.some((other) => other.id === toast.id))].slice(0, MAX_ALERT_TOASTS),
    );
    for (const alert of fresh) {
      clearTimeout(timers.current.get(alert.id));
      timers.current.set(
        alert.id,
        setTimeout(() => dismissToast(alert.id), ALERT_TOAST_MS),
      );
    }
    if (notify) fresh.forEach(show);
  }, [
    pins,
    reviews,
    run,
    merges,
    retries,
    issueNotifications,
    local,
    issueAlertPreferences,
    commitAlertsOn,
    notify,
    dismissToast,
  ]);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    document.title = alerts.length > 0 ? `(${alerts.length}) ${APP_NAME}` : APP_NAME;
  }, [alerts.length]);

  useEffect(() => {
    const sync = (event: StorageEvent): void => {
      if (
        event.storageArea === localStorage &&
        (event.key === null ||
          event.key === `${ISSUE_ALERTS_KEY}.assign` ||
          event.key === `${ISSUE_ALERTS_KEY}.mention`)
      ) {
        setIssueAlertPreferences(readIssueAlertPreferences());
      }
      if (event.storageArea === localStorage && (event.key === null || event.key === COMMIT_ALERTS_KEY)) {
        setCommitAlertsState(readCommitAlerts());
      }
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  const setNotify = async (on: boolean): Promise<boolean> => {
    const granted = on && canNotify() && (await Notification.requestPermission()) === "granted";
    try {
      localStorage.setItem(NOTIFY_KEY, granted ? "1" : "0");
    } catch {
      // private browsing: the choice lasts until the page is closed
    }
    setNotifyState(granted);
    return granted || !on;
  };

  const setIssueAlert = (kind: IssueAlertKind, on: boolean): void => {
    try {
      localStorage.setItem(`${ISSUE_ALERTS_KEY}.${kind}`, on ? "1" : "0");
    } catch {
      // private browsing: the choice lasts until the page is closed
    }
    setIssueAlertPreferences((old) => ({ ...old, [kind]: on }));
  };

  const setCommitAlerts = (on: boolean): void => {
    try {
      localStorage.setItem(COMMIT_ALERTS_KEY, on ? "1" : "0");
    } catch {
      // private browsing: the choice lasts until the page is closed
    }
    setCommitAlertsState(on);
  };

  return {
    alerts,
    toasts,
    dismissToast,
    clear: () => setAlerts([]),
    notify,
    setNotify,
    issueAlertPreferences,
    setIssueAlert,
    commitAlertsOn,
    setCommitAlerts,
  };
}
