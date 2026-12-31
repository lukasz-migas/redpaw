/**
 * Action history (ADR 0019): the record of what redpaw did to repos and GitHub on the user's
 * behalf, and the filters the history dialog offers.
 */

/** The groups the history dialog filters by. */
export const ACTION_CATEGORIES = {
  git: "Git",
  pull: "Pull requests",
  issue: "Issues",
  ci: "CI",
  remote: "Remote access",
  ai: "AI",
} as const;
export type ActionCategory = keyof typeof ACTION_CATEGORIES;

/** Every kind of action that is recorded. The part before the dot is its category. */
export const ACTION_TYPES = [
  "git.commit",
  "git.pre-commit",
  "git.push",
  "git.pull",
  "git.fetch",
  "git.switch",
  "git.branch",
  "git.worktree",
  "git.merge",
  "git.stash-apply",
  "git.prune",
  "git.prune-remote",
  "git.start-work",
  "git.tag",
  "git.release-draft",
  "git.release-run",
  "pull.create",
  "pull.revert",
  "pull.backport",
  "pull.comment",
  "pull.approve",
  "pull.request-changes",
  "pull.merge",
  "pull.auto-merge",
  "pull.checkout",
  "pull.edit",
  "pull.base",
  "pull.stack",
  "pull.unstack",
  "pull.close",
  "pull.reopen",
  "pull.ready",
  "pull.convert-to-draft",
  "pull.delete-branch",
  "pull.auto-delete-branches",
  "pull.disable-auto-merge",
  "pull.cancel-retry",
  "pull.reviewers",
  "pull.re-request-review",
  "pull.update-branch",
  "pull.labels",
  "pull.assignees",
  "issue.create",
  "issue.comment",
  "issue.close",
  "issue.reopen",
  "issue.labels",
  "issue.assignees",
  "issue.edit",
  "issue.link",
  "ci.dispatch",
  "ci.rerun",
  "ci.rerun-failed",
  "ci.rerun-job",
  "ci.cancel",
  "remote.lan",
  "remote.tailscale",
  "remote.pair",
  "remote.revoke",
  "ai.pull-summary",
  "ai.run-summary",
  "ai.pull-draft",
  "ai.commit-message",
  "ai.commit-review",
  "ai.commit-explain",
  "ai.changelog",
  "ai.standup",
] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

/** An action type of the AI category. */
export type AiActionType = Extract<ActionType, `ai.${string}`>;

/** The AI features, which the history dialog can also filter by one at a time. */
export const AI_ACTION_LABELS: Record<AiActionType, string> = {
  "ai.pull-summary": "Pull request summaries",
  "ai.run-summary": "CI failure summaries",
  "ai.pull-draft": "Pull request titles and descriptions",
  "ai.commit-message": "Commit messages",
  "ai.commit-review": "Commit reviews",
  "ai.commit-explain": "Commit explanations",
  "ai.changelog": "Release notes",
  "ai.standup": "Standups",
};

/** True for the name of an action type, as a request may send one. */
export function isActionType(value: unknown): value is ActionType {
  return typeof value === "string" && (ACTION_TYPES as readonly string[]).includes(value);
}

/** The category of an action type. */
export function actionCategory(type: ActionType): ActionCategory {
  return type.slice(0, type.indexOf(".")) as ActionCategory;
}

/** True for a category name, as a request may send one. */
export function isActionCategory(value: unknown): value is ActionCategory {
  return typeof value === "string" && Object.hasOwn(ACTION_CATEGORIES, value);
}

/** The in-app page an action is about: a pull request, an issue or a workflow run. */
export interface ActionLink {
  page: "pull" | "issue" | "run";
  slug: string;
  number: number;
}

/** One command an action ran: a git, gh or AI CLI command line, a GitHub API write, or a call to Ollama. */
export interface ActionCommand {
  text: string;
  ok: boolean;
  durationMs: number;
  /** Still running when the action ended, so how it went is not known; `ok` is then false. */
  running?: boolean;
  /** The full instructions of an AI call, which `text` shows cut short; never the material. */
  instructions?: string;
  /** Bounded terminal output from a Git commit, push or hook run. */
  output?: string;
}

/** One recorded action, as the history list shows it. */
export interface ActionEntry {
  id: number;
  /** When it finished, in milliseconds since the epoch. */
  at: number;
  type: ActionType;
  /** One line saying what happened, such as "Merged #42 (squash)". */
  summary: string;
  /** The repo's slug, or the folder name of a clone that is not on GitHub. */
  repo: string | null;
  branch: string | null;
  /** The worktree or clone it ran in. */
  path: string | null;
  /** What it acted on, such as "#42" or a short commit sha. */
  target: string | null;
  link: ActionLink | null;
  status: "ok" | "failed";
  durationMs: number;
  /** The paired device that asked for it; null for this machine. */
  device: string | null;
  /** Shared by the entries of one "Pull all", "Fetch all", prune or multi-repo commit. */
  batchId: string | null;
  /** What the batch was, such as "Pull all". */
  batchLabel: string | null;
  /** Shared by a write the retry queue took (ADR 0028) and each of its retries. */
  retryId: string | null;
}

/** An entry with what the list leaves out: the full error and the commands that ran. */
export interface ActionDetail extends ActionEntry {
  error: string | null;
  commands: ActionCommand[];
}

/** A page of the history list, newest first. */
export interface ActionPage {
  entries: ActionEntry[];
  /** True when older entries match too; ask again with `before` set to the last entry's id. */
  more: boolean;
  /** Every repo the history names, for the repo filter. */
  repos: string[];
}

/**
 * A bulk run as the operations panel shows it (issue #186): how many steps it has and whether it
 * is still running. Its steps are the entries that share its id.
 */
export interface ActionBatch {
  id: string;
  label: string;
  /** How many steps it was started with. */
  total: number;
  /** In milliseconds since the epoch. */
  startedAt: number;
  /** Null while it runs. */
  endedAt: number | null;
  /** redpaw stopped while it ran, so the steps it never recorded have no known outcome. */
  interrupted: boolean;
}

/** What the operations panel lists: recent bulk runs and recent entries, AI calls left out. */
export interface OperationsPage {
  /** Running, or started or ended since the time asked for; newest first. */
  batches: ActionBatch[];
  /**
   * Entries since the time asked for, at most ACTION_PAGE_SIZE of them, and every entry of the
   * batches listed; newest first.
   */
  entries: ActionEntry[];
  /** True when older entries of that time were left out; the action history lists them. */
  more: boolean;
}

/** How far back the operations panel looks. */
export const OPERATIONS_WINDOW_MS = 86_400_000;

/** Entries in one page of the history list. */
export const ACTION_PAGE_SIZE = 200;

/** The time presets of the history dialog. */
export const ACTION_PERIODS = {
  hour: "Last hour",
  today: "Today",
  week: "7 days",
  month: "30 days",
  all: "All",
} as const;
export type ActionPeriod = keyof typeof ACTION_PERIODS;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The start of a time preset, in milliseconds since the epoch, or null for all of the history. */
export function periodStart(period: ActionPeriod, now: Date = new Date()): number | null {
  switch (period) {
    case "hour":
      return now.getTime() - HOUR;
    case "today":
      return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    case "week":
      return now.getTime() - 7 * DAY;
    case "month":
      return now.getTime() - 30 * DAY;
    case "all":
      return null;
  }
}
